import { captureTimeBudgetWindow, RouteTimeBudget } from '../capture-time-budget.js';
import { RouteSpellings } from '../url/route-scope.js';
import { readMediaQueue } from '../media-queue.js';
import { summarizeCapture } from '../capture/outcome.js';
import type { BrowserPass } from '../capture/browser-pass.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { connectBrowser, createSourceContext } from '../browser-kit/index.js';
import { describe, expect, it, vi } from 'vitest';
import { defaultAdapter } from '../../adapters/default/index.js';
import { selectRoutes } from '../capture/route-plan.js';
import { deriveTemplateRoutes } from '../capture/template-derivation.js';
import { deriveTemplateClusterMembers } from './derivation.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { deferredMediaReferences } from '../media-queue.js';
import * as fetching from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { normalizedUrl } from '../url/route-key.js';
import { TemplateClusterDeferral, templateFingerprint, TEMPLATE_GROUPING_LIMITS } from './index.js';
import { rankTemplateClusterRoutes } from './decisions.js';
import { INTERACTION_STATES_SCHEMA, TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';
import { captureRunConfig } from '../capture/config.js';
import type { InteractionStatesReport } from '../screenshot/interaction-capture.js';
import { popupComponents } from '../screenshot/component-states.js';

describe( 'template derivation reserve', () => {
	it.each( [
		{ label: 'keeps all pages when they fit', reserve: 5_000, now: 30_000, kept: [ 'member-a', 'member-b', 'member-z' ], skipped: [] },
		{ label: 'requests member documents in parallel with a reserve', reserve: 5_000, now: 30_000, kept: [ 'member-a', 'member-b', 'member-z' ], skipped: [], parallel: true },
		{ label: 'lets a started member finish but skips the rest when time runs out', reserve: 5_000, now: 30_000, kept: [ 'member-a' ], skipped: [ 'member-b', 'member-z' ], overrun: true },
		{ label: 'keeps only the highest-ranked page when one fits', reserve: 5_000, now: 44_000, kept: [ 'member-z' ], skipped: [ 'member-a', 'member-b' ] },
		{ label: 'skips all members when no reserve remains', reserve: 5_000, now: 60_000, kept: [], skipped: [ 'member-a', 'member-b', 'member-z' ] },
		{ label: 'keeps all pages without a reserve', reserve: undefined, now: 44_000, kept: [ 'member-a', 'member-b', 'member-z' ], skipped: [] },
	] )( '$label', async ( { reserve, now, kept, skipped, parallel, overrun } ) => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'derived-reserve-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const at = ( id: string ) => `https://fixture.example/${ id }`;
		const [ representative, verification ] = [ at( 'rep' ), at( 'verification' ) ];
		const members = [ representative, verification, ...[ 'member-a', 'member-b', 'member-z' ].map( at ) ];
		const page = ( url: string ) => `<html><head><title>Fixture</title></head><body><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></article></body></html>`;
		const startedAt = Date.now() - now;
		let elapsed = now;
		const routeBudget = new RouteTimeBudget( captureTimeBudgetWindow( startedAt, 60_000, reserve ), representative, () => startedAt + elapsed );
		const entries = Object.fromEntries( [ representative, verification ].map( ( url, i ) => {
			routeBudget.start( url );
			routeBudget.finish( url );
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( url ) );
			return [ url, { slug: `post-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => {
			if ( overrun && url === at( 'member-a' ) ) elapsed = 51_000;
			return { body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) };
		} );
		let inFlight = 0;
		let peak = 0;
		const memberDocument = async ( _: string, _rep: unknown, member: { permalink: string } ) => {
			inFlight++;
			peak = Math.max( peak, inFlight );
			await Promise.resolve();
			inFlight--;
			return page( member.permalink );
		};
		const group = { id: 't1', ...templateFingerprint( page( representative ), representative ), representative, size: 5, members };
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: representative, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(), routeBudget,
				...( parallel ? {
					contentEntries: members.map( permalink => ( { permalink, slug: new URL( permalink ).pathname.slice( 1 ), kind: 'post' as const, title: '', contentHtml: '', published: '', updated: '', author: '', terms: [] } ) ),
					contentSource: { memberDocument, bodyEquivalent: () => true, enumerate: async () => ( { entries: [], diagnostics: [] } ), termArchiveUrl: () => '', termName: () => undefined },
				} : {} ),
				rankRoutes: urls => rankTemplateClusterRoutes( urls, representative, [ group ], new Set( [ at( 'member-z' ) ] ) ),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: representative, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 5, fingerprinted: 5, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ group ],
				},
			} );
			expect( result.summary.derivedUrls ).toEqual( kept.map( at ) );
			if ( parallel ) expect( peak ).toBeGreaterThan( 1 );
			const skips = result.diagnostics.filter( row => row.code === 'route_capture_skipped_budget' );
			expect( skips.map( row => row.url ).sort() ).toEqual( skipped.map( at ) );
			expect( skips.every( row => row.unit === 'route' ) ).toBe( true );
			const requests = fetch.mock.calls.map( ( [ url ] ) => String( url ) );
			for ( const id of skipped ) expect( requests ).not.toContain( at( id ) );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );

describe( 'failed template cluster HTTP fallback', () => {
	// One Chromium pass, no full route capture/fluid sweep (~3s).
	it( 'renders runtime-gated members with their own fill, but acquires structural failures over HTTP', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'runtime-escalation-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const requests: string[] = [];
		const page = ( id: string ) => `<!doctype html><html><head><title>Product</title><script>
		addEventListener('DOMContentLoaded', async () => {
		 const mount = document.querySelector('x-recs');
		 mount.innerHTML = await (await fetch('/recs?id=' + mount.dataset.productId)).text();
		});</script></head><body><article id="product"><h1>${ id }</h1><x-recs data-product-id="${ id === 'verification' ? 'representative' : id }"></x-recs></article></body></html>`;
		const server = createServer( ( req, res ) => {
			requests.push( req.url! );
			const url = new URL( req.url!, 'http://localhost' );
			res.setHeader( 'content-type', url.pathname === '/recs' ? 'text/plain' : 'text/html' );
			res.end( url.pathname === '/recs' ? `<p>Recommendations for ${ url.searchParams.get( 'id' ) }</p>` : url.pathname === '/structural' ? '<html><body><aside>Structural HTTP content</aside></body></html>' : page( url.pathname.slice( 1 ) ) );
		} );
		await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
		const origin = `http://localtest.me:${ ( server.address() as import('node:net').AddressInfo ).port }`;
		const urls = [ 'representative', 'verification', 'member-a', 'member-b', 'structural' ].map( id => `${ origin }/${ id }` );
		// The profile's preparation must survive: the live DOM never carries this marker.
		const prepared = ( id: string ) => page( id ).replace( '<title>Product</title>', '<title>Product</title><meta name="prepared">' );
		const browser = await connectBrowser( {} );
		try {
			const governors = new SourceRequestGovernors();
			const context = await createSourceContext( browser, {}, { governors, sourceUrl: origin } );
			const tab = await context.newPage();
			const entries: Record< string, unknown > = {};
			for ( const [ i, url ] of urls.slice( 0, 2 ).entries() ) {
				await tab.goto( url );
				await tab.waitForSelector( 'x-recs p' );
				writeFileSync( join( outputDir, `screenshots/${ i }.html` ), await tab.content() );
				entries[ url ] = { slug: `product-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() };
			}
			await context.close();
			writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			const input: Parameters< typeof deriveTemplateClusterMembers >[ 0 ] = {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors,
				acquisition: { id: 'neutral-server', variants: [ { id: 'desktop' } ], prepare: ( html: string ) => ( { html: html.replace( '<title>Product</title>', '<title>Product</title><meta name="prepared">' ) } ) },
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 5, fingerprinted: 5, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( 'representative' ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 5, members: urls } ],
				},
			};
			// The late derivation rounds spend their whole 1ms budget; renders keep their own.
			const result = await deriveTemplateClusterMembers( { ...input, timeBudgetMs: 1, runtimeRenderBudgetMs: 20_000 } );
			expect( result.summary.httpAcquired ).toBe( 3 );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) );
			for ( const url of urls.slice( 2, 4 ) ) {
				const id = new URL( url ).pathname.slice( 1 );
				// Only the mount carries the live render; the rest is the prepared HTTP document.
				const shipped = readFileSync( join( outputDir, manifest.entries[ url ].html ), 'utf8' );
				expect( shipped ).toBe( prepared( id ).replace( `<x-recs data-product-id="${ id }"></x-recs>`, `<x-recs data-product-id="${ id }"><p>Recommendations for ${ id }</p></x-recs>` ) );
				expect( requests ).toContain( `/recs?id=${ id }` );
				expect( result.receipt.clusters[ 0 ]!.escalated ).toContainEqual( expect.objectContaining( { url, gate: 'runtime_mount_member_keyed', fallback: { acquired: true, reason: 'runtime mount observed through bounded browser render' } } ) );
			}
			expect( readFileSync( join( outputDir, manifest.entries[ urls[ 4 ]! ].html ), 'utf8' ) ).toContain( 'Structural HTTP content' );
			expect( requests ).not.toContain( '/recs?id=structural' );
			expect( result.receipt.clusters[ 0 ]!.escalated ).toContainEqual( expect.objectContaining( { url: urls[ 4 ], gate: 'cluster_key_mismatch', fallback: { acquired: true } } ) );

			// A spent budget preserves HTTP, but explicitly names the unobserved mount.
			writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			const exhausted = await deriveTemplateClusterMembers( { ...input, timeBudgetMs: 1, runtimeRenderBudgetMs: 1 } );
			const row = exhausted.receipt.clusters[ 0 ]!.escalated.find( member => member.url === urls[ 2 ] )!;
			expect( row.fallback?.reason ).toContain( 'unobserved runtime mount: runtime-filled mount at' );
			expect( exhausted.diagnostics ).toContainEqual( expect.objectContaining( { url: urls[ 2 ], reason: expect.stringContaining( row.fallback!.reason! ) } ) );
		} finally {
			await browser.close();
			await new Promise< void >( done => server.close( () => done() ) );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 30_000 );

	it( 'queues the member\'s own file named in a script-owned attribute', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-references-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'one', 'two', 'three' ].map( slug => `https://fixture.example/${ slug }` );
		const page = ( url: string ) => `<html><head><title>Photo</title></head><body><main id="photo"><a data-full="img${ new URL( url ).pathname }-large.jpg"><img src="img${ new URL( url ).pathname }.jpg"></a></main></body></html>`;
		const entries = Object.fromEntries( urls.slice( 0, 2 ).map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( url ) );
			return [ url, { slug: `photo-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
			body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls } ],
				},
			} );
			expect( result.summary.derivedUrls ).toEqual( [ urls[ 2 ] ] );
			expect( [ ...deferredMediaReferences( outputDir ).keys() ].sort() ).toEqual( [ 'https://fixture.example/img/three-large.jpg', 'https://fixture.example/img/three.jpg' ] );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	it.each( [ 'gate', 'comparison', 'missing', 'representative' ] )( 'acquires every uncaptured member after %s verification failure', async failure => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-escalation-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'member-a', 'member-b' ].map( slug => `https://fixture.example/${ slug }/` );
		const page = ( url: string ) => `<html><head><title>Fixture</title></head><body><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></article></body></html>`;
		// `representative`: its capture failed, so the captured member stands in (#1868).
		const captured = failure === 'missing' ? urls.slice( 0, 1 ) : failure === 'representative' ? urls.slice( 1, 2 ) : urls.slice( 0, 2 );
		const entries = Object.fromEntries( captured.map( ( url, i ) => {
			// No mapped article anchor is left in the representative, or the
			// verification capture has different text from its server document.
			const html = failure === 'gate' && i === 0 ? '<html><body><aside>Runtime replaced the article</aside></body></html>'
				: failure === 'comparison' && i === 1 ? page( url ).replace( 'Complete post content.', 'Changed during capture.' ) : page( url );
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), html );
			return [ url, { slug: `post-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
			body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				acquisition: { id: 'neutral-server', variants: [ { id: 'desktop' } ], prepare: html => ( { html } ) },
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 4, fingerprinted: 4, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 4, members: urls } ],
				},
			} );
			const omitted = urls.filter( url => ! captured.includes( url ) ).sort( ( a, b ) => a.localeCompare( b ) );
			expect( result.summary ).toMatchObject( { derived: 0, escalated: omitted.length, httpAcquired: omitted.length, unavailable: 0 } );
			expect( result.summary.httpAcquiredUrls ).toEqual( omitted );
			const gate = failure === 'missing' || failure === 'representative' ? 'cluster_verification_missing' : failure === 'comparison' ? 'cluster_verification_mismatch' : 'slot_anchor_unmapped';
			expect( result.receipt.clusters[ 0 ]!.escalated ).toEqual( omitted.map( url => expect.objectContaining( { url, gate, fallback: { acquired: true } } ) ) );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) );
			for ( const url of omitted ) {
				expect( manifest.entries[ url ].html ).toMatch( /^screenshots\/http\// );
				expect( readFileSync( join( outputDir, manifest.entries[ url ].html ), 'utf8' ) ).toContain( 'Complete post content.' );
			}
			expect( JSON.parse( readFileSync( join( outputDir, 'template-fallback/http-acquisition.json' ), 'utf8' ) ) ).toBeTruthy();
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	it( 'derives each member from every document the representative ships (#1814)', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-documents-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'member' ].map( slug => `https://fixture.example/${ slug }/` );
		const page = ( url: string, layout = '' ) => `<html><head><title>Fixture</title></head><body><nav>${ layout }</nav><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></article></body></html>`;
		const layouts = { desktop: '', mobile: 'phone', middle: 'tablet' } as const;
		const document = ( i: number, key: keyof typeof layouts ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.${ key }.html` ), page( urls[ i ]!, layouts[ key ] ) );
			return `screenshots/${ i }.${ key }.html`;
		};
		const profile = { viewport: { width: 1440, height: 900 } };
		const entries = {
			[ urls[ 0 ]! ]: { slug: 'post-0', html: document( 0, 'desktop' ), mobileHtml: document( 0, 'mobile' ), capturedAt: new Date().toISOString(), profiles: Object.fromEntries( ( [ 'desktop', 'mobile', 'middle' ] as const ).map( key => [ key, { ...profile, html: document( 0, key ) } ] ) ) },
			[ urls[ 1 ]! ]: { slug: 'post-1', html: document( 1, 'desktop' ), capturedAt: new Date().toISOString() },
		};
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
			body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls } ],
				},
			} );
			expect( result.summary ).toMatchObject( { derived: 1, escalated: 0 } );
			const member = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries[ urls[ 2 ]! ];
			const shipped = Object.fromEntries( Object.entries( member.profiles as Record< string, { html: string } > ).map( ( [ key, { html } ] ) => [ key, readFileSync( join( outputDir, html ), 'utf8' ) ] ) );
			expect( member.documents ).toEqual( Object.fromEntries( Object.keys( layouts ).map( key => [ key, { url: urls[ 2 ], baseUrl: urls[ 2 ] } ] ) ) );
			expect( shipped ).toEqual( { desktop: page( urls[ 2 ]!, layouts.desktop ), mobile: page( urls[ 2 ]!, layouts.mobile ), middle: page( urls[ 2 ]!, layouts.middle ) } );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	// Export resolves a document's references against its recorded base. A member
	// without one kept `//cdn` relative, so its copy of a shared style stayed inline.
	it( 'shares a protocol-relative style between captured and derived routes', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-shared-style-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'member' ].map( slug => `https://fixture.example/${ slug }/` );
		const page = ( url: string ) => `<html><head><title>Fixture</title><style id="chrome">nav{background:url('//cdn.example/bar.png')}</style></head><body><nav>Menu</nav><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></article></body></html>`;
		const entries = Object.fromEntries( urls.slice( 0, 2 ).map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( url ) );
			return [ url, { slug: `post-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString(), documents: { desktop: { url, baseUrl: url } } } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( String( url ).startsWith( 'https://fixture.example/' )
			? { body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) }
			: { body: Buffer.from( '' ), status: 404, finalUrl: String( url ), headers: new Headers() } ) );
		try {
			await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls } ],
				},
			} );
			exportWebsiteCapture( { outputDir, sourceUrl: urls[ 0 ]!, platform: 'fake', summary: {}, failures: [] } );
			const sheets = [ 'representative', 'verification', 'member' ].map( slug => {
				const file = [ `website/${ slug }/index.html`, 'website/index.html' ].map( path => join( outputDir, path ) ).find( path => existsSync( path ) )!;
				const html = readFileSync( file, 'utf8' );
				expect( html ).not.toContain( '<style id="chrome"' );
				return /assets\/css\/capture-\w+\.css/.exec( html )?.[ 0 ];
			} );
			expect( sheets[ 2 ] ).toBeDefined();
			expect( new Set( sheets ).size ).toBe( 1 );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	// Consumers key interaction reports by `sourceUrl`: a member carrying the
	// representative's stacks every member's drawer onto the representative (#2481).
	it.each( [
		{ path: 'projected', verifierStates: [ 'Cart' ] },
		{ path: 'site-chrome', verifierStates: [ 'Cart', 'Share' ] },
	] )( 'gives each derived member its own interaction sourceUrl on the $path path (#2481)', async ( { verifierStates } ) => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-interaction-url-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'alpha', 'beta' ].map( slug => `https://fixture.example/${ slug }/` );
		const page = ( url: string ) => `<html><head><title>Fixture</title></head><body><nav><button id="cart" aria-haspopup="dialog">Cart</button></nav><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></article></body></html>`;
		const interactions = ( url: string, labels: string[] ): InteractionStatesReport => ( {
			schema: INTERACTION_STATES_SCHEMA, sourceUrl: url, viewport: { width: 1440, height: 900 }, capturedAt: new Date().toISOString(),
			states: labels.map( label => ( { status: 'captured' as const, trigger: { selector: label === 'Cart' ? 'nav #cart' : 'article .share', tag: 'button', label, ariaHaspopup: 'dialog', dataBindings: {} } } ) ),
		} );
		const write = ( i: number ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( urls[ i ]! ) );
			return `screenshots/${ i }.html`;
		};
		const entries = {
			[ urls[ 0 ]! ]: { slug: 'post-0', html: write( 0 ), capturedAt: new Date().toISOString(), interactions: interactions( urls[ 0 ]!, [ 'Cart' ] ) },
			[ urls[ 1 ]! ]: { slug: 'post-1', html: write( 1 ), capturedAt: new Date().toISOString(), interactions: interactions( urls[ 1 ]!, verifierStates ) },
		};
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
			body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 4, fingerprinted: 4, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 4, members: urls } ],
				},
			} );
			expect( result.summary ).toMatchObject( { derived: 2, escalated: 0 } );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries as Record< string, { interactions?: InteractionStatesReport } >;
			const reports = urls.map( url => manifest[ url ]?.interactions );
			expect( reports.map( report => report?.sourceUrl ) ).toEqual( urls );
			// The derived members still carry the representative's cart drawer.
			expect( reports.slice( 2 ).map( report => report?.states.map( state => state.trigger.label ) ) ).toEqual( [ [ 'Cart' ], [ 'Cart' ] ] );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	// One popup the verification page does not confirm took every popup of the
	// derived pages; the share menus that agree are proved one by one (#3313).
	it( 'ships a derived page its own share menu and reports the popup it cannot prove', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-own-popups-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'post-101', 'post-102', 'post-103' ].map( slug => `https://fixture.example/${ slug }/` );
		const id = ( url: string ) => /\d+/.exec( url )![ 0 ];
		const menu = ( url: string, attributes: string ) => `<ul id="share-${ id( url ) }" role="menu" ${ attributes }><li><a href="https://share.example/?post=${ id( url ) }">Mail</a></li></ul>`;
		const page = ( url: string, numbered = false ) => {
			const node = ( name: string ) => numbered ? ` data-blocks-engine-node-id="${ name }"` : '';
			return `<html><head><title>Fixture</title></head><body><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p><div><button id="button-${ id( url ) }" aria-haspopup="menu" aria-controls="share-${ id( url ) }"${ node( 'n1' ) }>Share</button>${ menu( url, `hidden=""${ node( 'n2' ) }` ) }</div><button id="related" aria-haspopup="dialog">Related</button></article></body></html>`;
		};
		const popup = ( trigger: { id: string; label: string; selector: string }, html: string, panel?: string ): InteractionStatesReport[ 'states' ][ number ] => ( {
			status: 'captured', trigger: { ...trigger, tag: 'button', ariaHaspopup: 'menu', dataBindings: {} },
			dialog: { selector: panel ? `#${ panel }` : '#mounted', tag: panel ? 'ul' : 'div', ...( panel ? { id: panel } : {} ), role: 'menu', ariaModal: false, presentation: 'dropdown', html, htmlBytes: html.length, htmlTruncated: false },
		} );
		const entries = Object.fromEntries( urls.slice( 0, 2 ).map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( url, true ) );
			const states = [
				popup( { id: `button-${ id( url ) }`, label: 'Share', selector: 'body > article > div > button' }, menu( url, 'class="open"' ), `share-${ id( url ) }` ),
				popup( { id: 'related', label: 'Related', selector: 'body > article > button' }, `<div role="menu"><a href="https://fixture.example/post-${ id( url ) }/related">Related to ${ id( url ) }</a></div>` ),
			];
			return [ url, { slug: `post-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString(), interactions: { schema: INTERACTION_STATES_SCHEMA, sourceUrl: url, viewport: { width: 1440, height: 900 }, capturedAt: '', states, components: popupComponents( states ) } } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
			body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls } ],
				},
			} );
			expect( result.summary.derivedUrls ).toEqual( [ urls[ 2 ] ] );
			expect( result.diagnostics.filter( diagnostic => diagnostic.code === 'interaction_unreplayable' ) ).toEqual( [ expect.objectContaining( { url: urls[ 2 ], reason: expect.stringContaining( 'popup "Related"' ) } ) ] );
			exportWebsiteCapture( { outputDir, sourceUrl: urls[ 0 ]!, platform: 'fake', summary: {}, failures: [] } );
			const shipped = readFileSync( join( outputDir, 'website/post-103/index.html' ), 'utf8' );
			expect( shipped ).toContain( 'data-blocks-engine-capture-dialog-trigger="share-103"' );
			expect( new Set( [ ...shipped.matchAll( /share\.example\/\?post=(\d+)/g ) ].map( match => match[ 1 ] ) ) ).toEqual( new Set( [ '103' ] ) );
			expect( shipped ).not.toMatch( /post-101|share-101/ );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	it( 'derives a phone document from the phone server pair when the source serves one (#2152)', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-phone-server-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'member' ].map( slug => `https://fixture.example/${ slug }/` );
		const phoneAgent = 'Fixture Phone';
		// The phone identity gets its own server document: a phone-only bar and
		// phone layout classes, so desktop-pair anchors miss the phone capture.
		const page = ( url: string, device: 'desktop' | 'mobile' ) => device === 'desktop'
			? `<html><head><title>Fixture</title></head><body><div id="wrapper"><main class="desktop-layout"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></main></div></body></html>`
			: `<html><head><title>Fixture</title></head><body><div id="wrapper"><nav class="phone-bar"><span>Menu</span></nav><main class="phone-layout"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></main></div></body></html>`;
		const write = ( i: number, device: 'desktop' | 'mobile' ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.${ device }.html` ), page( urls[ i ]!, device ) );
			return `screenshots/${ i }.${ device }.html`;
		};
		const profile = ( device: 'desktop' | 'mobile' ) => ( { viewport: device === 'desktop' ? { width: 1440, height: 900 } : { width: 402, height: 681 }, html: write( 0, device ), ...( device === 'mobile' ? { userAgent: phoneAgent, identity: { userAgent: phoneAgent, isMobile: true } } : {} ) } );
		const entries = {
			[ urls[ 0 ]! ]: { slug: 'post-0', html: write( 0, 'desktop' ), mobileHtml: write( 0, 'mobile' ), capturedAt: new Date().toISOString(), profiles: { desktop: profile( 'desktop' ), mobile: profile( 'mobile' ) } },
			[ urls[ 1 ]! ]: { slug: 'post-1', html: write( 1, 'desktop' ), capturedAt: new Date().toISOString() },
		};
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async ( url, options ) => ( {
			body: Buffer.from( page( String( url ), ( options?.headers as Record< string, string > | undefined )?.[ 'User-Agent' ] === phoneAgent ? 'mobile' : 'desktop' ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		// Runtime media resolve from a light render as the document's own profile.
		const renders: string[] = [];
		const deferral = {
			document: async ( url: string, source: string, render?: { id: string; identity?: { userAgent?: string } } ) => ( { html: source === 'rendered' ? `<!-- ${ render?.identity?.userAgent ?? 'desktop' } --> ${ page( url, render ? 'mobile' : 'desktop' ) }` : page( url, 'desktop' ) } ),
			held: () => undefined,
			release: () => {},
		} as unknown as NonNullable< Parameters< typeof deriveTemplateClusterMembers >[ 0 ][ 'deferral' ] >;
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(), deferral,
				rewriteDerivedMedia: ( { derivedHtml, memberRenderedHtml } ) => { renders.push( `${ derivedHtml.includes( 'phone-bar' ) ? 'phone' : 'desktop' } document: ${ memberRenderedHtml?.match( /<!-- (.*?) -->/ )?.[ 1 ] }` ); return derivedHtml; },
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( urls[ 0 ]!, 'desktop' ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls } ],
				},
			} );
			expect( result.summary ).toMatchObject( { derived: 1, escalated: 0 } );
			const member = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries[ urls[ 2 ]! ];
			expect( readFileSync( join( outputDir, member.mobileHtml ), 'utf8' ) ).toBe( page( urls[ 2 ]!, 'mobile' ) );
			expect( readFileSync( join( outputDir, member.html ), 'utf8' ) ).toBe( page( urls[ 2 ]!, 'desktop' ) );
			// Verification and the member's desktop document use the desktop render; its phone document the phone render.
			expect( new Set( renders ) ).toEqual( new Set( [ 'desktop document: desktop', `phone document: ${ phoneAgent }` ] ) );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	it( 'derives rendered members whose tracker URL carries its own per-load token (#2712)', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-script-token-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'member', 'other-script' ].map( slug => `https://fixture.example/${ slug }/` );
		const part = ( value: unknown ) => Buffer.from( JSON.stringify( value ) ).toString( 'base64url' );
		const token = ( load: string ) => `${ part( { alg: 'HS256' } ) }.${ part( { load } ) }.${ part( 'synthetic signature' ) }`;
		// Every route serves one shell; the runtime fills it and adds the tracker.
		const shell = '<html><head><title>Fixture</title></head><body><main id="app"></main></body></html>';
		const page = ( url: string, load: string ) => `<html><head><title>Fixture</title></head><body><main id="app"><h1>${ new URL( url ).pathname }</h1><p>Post content.</p></main><script src="/${ url === urls[ 3 ] ? 'other' : 'tracker' }.js?session=${ token( `${ load } ${ url }` ) }"></script></body></html>`;
		const entries = Object.fromEntries( urls.slice( 0, 2 ).map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( url, 'capture' ) );
			return [ url, { slug: `post-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( { body: Buffer.from( shell ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) } ) );
		const deferral = {
			document: async ( url: string ) => ( { html: page( url, 'light render' ) } ),
			held: () => undefined,
			release: () => {},
		} as unknown as NonNullable< Parameters< typeof deriveTemplateClusterMembers >[ 0 ][ 'deferral' ] >;
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(), deferral,
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 4, fingerprinted: 4, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( shell, urls[ 0 ]! ), representative: urls[ 0 ]!, size: 4, members: urls } ],
				},
			} );
			const [ cluster ] = result.receipt.clusters;
			expect( cluster!.verification ).toMatchObject( { documents: 'rendered', equal: true } );
			expect( result.summary.derivedUrls ).toEqual( [ urls[ 2 ] ] );
			const member = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries[ urls[ 2 ]! ];
			expect( readFileSync( join( outputDir, member.html ), 'utf8' ) ).toBe( page( urls[ 2 ]!, 'light render' ) );
			expect( cluster!.escalated ).toEqual( [ { url: urls[ 3 ], gate: 'cluster_key_mismatch', reason: 'the member rendered document no longer matches its cluster fingerprint' } ] );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	// A source whose server HTML varies per request can fail the browser pass's
	// server check and pass this one. The deferral then holds only the members'
	// light renders, and its own fetches end with the capture window.
	it( 'fetches a server-verified member the deferral holds no server document for after the capture window', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-deferral-closed-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const urls = [ 'representative', 'verification', 'member' ].map( slug => `https://fixture.example/${ slug }/` );
		const page = ( url: string ) => `<html><head><title>Fixture</title></head><body><nav></nav><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p></article></body></html>`;
		const write = ( i: number ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( urls[ i ]! ) );
			return `screenshots/${ i }.html`;
		};
		const entries = {
			[ urls[ 0 ]! ]: { slug: 'post-0', html: write( 0 ), capturedAt: new Date().toISOString() },
			[ urls[ 1 ]! ]: { slug: 'post-1', html: write( 1 ), capturedAt: new Date().toISOString() },
		};
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		// A network request answers after its signal had a chance to abort it.
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async ( url, options ) => {
			await new Promise( resolve => setTimeout( resolve, 5 ) );
			options?.signal?.throwIfAborted();
			return { body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) };
		} );
		const governors = new SourceRequestGovernors();
		const group = { id: 't1', ...templateFingerprint( page( urls[ 0 ]! ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls };
		const deferral = new TemplateClusterDeferral( { sourceUrl: urls[ 0 ]!, outputDir, governors, deadline: Date.now() - 1 }, () => [ group ] );
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors, deferral,
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ group ],
				},
			} );
			expect( result.summary ).toMatchObject( { derived: 1, unavailable: 0 } );
		} finally {
			await deferral.close();
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );

describe( 'post-capture linked route derivation', () => {
	it( 'keeps post-capture aliases through HTTP fallback and hands them to export once', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'late-alias-' ) );
		const html = '<main><a href="/?view=list">List</a><a href="/later">Later</a><a href="/later?view=list">Later list</a><a href="/other">Other</a><a href="/other?view=list">Other list</a><a href="/gone">Gone</a><a href="/gone?view=list">Working list</a></main>';
		const requests: string[] = [];
		const server = createServer( ( req, res ) => {
			requests.push( req.url! );
			res.setHeader( 'content-type', 'text/html' );
			const { pathname, search } = new URL( req.url!, 'http://localhost' );
			if ( req.url === '/gone' ) res.statusCode = 404;
			const canonical = search ? `<link rel="canonical" href="${ pathname }">` : '';
			res.end( canonical + ( pathname === '/other' || pathname === '/later' ? '<aside>Other</aside>' : html ) );
		} );
		await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
		const origin = `http://127.0.0.1:${ ( server.address() as import('node:net').AddressInfo ).port }`;
		const sourceUrl = origin + '/';
		const urls = [ sourceUrl, origin + '/second' ];
		const governors = new SourceRequestGovernors();
		try {
			await fetching.runWithTrustedOrigins( [ origin ], async () => {
				const config = await captureRunConfig( { url: sourceUrl, outputDir, routeLimit: 'templates' } );
				const source = {
					sourceUrl, entryHtml: '<nav><a href="/second">Second</a></nav>', scopeDiagnostics: [],
					detection: { platform: 'unknown', confidence: 'low' as const, signals: [] },
					adapter: { ...defaultAdapter, acquisition: { id: 'fixture', variants: [ { id: 'desktop' } ], prepare: ( html: string ) => ( { html } ) } },
				};
				const plan = await selectRoutes( config.routes, source, {
					inventoryUrls: urls, prunedInventoryUrls: urls, aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [],
				}, governors );
				const later = origin + '/later';
				const gone = origin + '/gone';
				const working = gone + '?view=list';
				for ( const url of [ sourceUrl + '?view=list', later, gone, working ] ) {
					plan.discoveryDiagnostics.push( { code: 'route_omitted_by_template_sampling', url, reason: 'sampled out' } );
				}
				mkdirSync( join( outputDir, 'screenshots' ) );
				writeFileSync( join( outputDir, 'screenshots/page.html' ), html );
				const entries = Object.fromEntries( urls.map( ( url, i ) => [ url, { slug: `page-${ i }`, html: 'screenshots/page.html', capturedAt: new Date().toISOString() } ] ) );
				writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
				const result = await deriveTemplateRoutes( config.derivation, source, plan, {
					screenshotResult: { urls }, derivationContract: {},
				}, governors, Date.now() );
				expect( result.budgetHttp.acquired ).toEqual( [ later, working ] );
				expect( requests.filter( path => path === '/?view=list' ) ).toHaveLength( 1 );
				expect( plan.aliases ).toEqual( [ sourceUrl, later ].map( canonicalUrl => ( { url: canonicalUrl + '?view=list', canonicalUrl } ) ) );
				expect( plan.discoveryDiagnostics.filter( row => row.code === 'route_alias_canonical' ).map( row => row.url ) ).toEqual( plan.aliases.map( alias => alias.url ) );
				expect( result.derived?.diagnostics.filter( row => row.code === 'route_omitted_by_budget' ).map( row => row.url ) ).toEqual( [ origin + '/other', origin + '/other?view=list', gone ] );
			} );
		} finally {
			server.closeAllConnections();
			await new Promise< void >( done => server.close( () => done() ) );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	// A paginated listing past the browser frontier: each page links only to the
	// next, so every derived page discovers one more uncaptured route. A route the
	// browser already settled (a failure, a redirect) is never a budget omission.
	const pages = 12;
	const pageUrl = ( n: number ) => `https://fixture.example/page/${ n }/`;
	const failedUrl = 'https://fixture.example/failed/';
	const redirectUrl = 'https://fixture.example/old.html';
	const page = ( url: string ) => {
		const n = Number( new URL( url ).pathname.split( '/' )[ 2 ] );
		const next = n < pages ? `<a href="/page/${ n + 1 }/">Next</a>` : '';
		const extra = n === 1 ? `<a href="/failed/">Failed</a><a href="/old.html">Old</a>` : '';
		return `<html><head><title>Fixture</title></head><body><article id="post"><h1>${ new URL( url ).pathname }</h1><p>Complete post content.</p>${ next }${ extra }</article></body></html>`;
	};

	it.each( [
		{ routeLimit: 'all' as const, derived: pages - 2, omitted: [] as number[] },
		{ routeLimit: 5, derived: 3, omitted: [ 6 ] },
		{ routeLimit: undefined, derived: 3, omitted: [ 6 ] },
	] )( 'routeLimit=$routeLimit derives $derived linked pages and omits only never-attempted routes', async ( { routeLimit, derived, omitted } ) => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'late-frontier-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const captured = [ pageUrl( 1 ), pageUrl( 2 ) ];
		const entries: Record< string, unknown > = Object.fromEntries( captured.map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( url ) );
			return [ url, { slug: `page-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		// The browser attempted both: one failed, one redirected to a captured route.
		entries[ failedUrl ] = { slug: 'failed', capturedAt: new Date().toISOString() };
		entries[ redirectUrl ] = { slug: 'old', capturedAt: new Date().toISOString(), redirectedTo: pageUrl( 1 ) };
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => String( url ).includes( '/page/' )
			? { body: Buffer.from( page( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) }
			: { body: Buffer.from( 'gone' ), status: 500, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/plain' } ) } );
		try {
			const { derivation } = await captureRunConfig( { url: pageUrl( 1 ), outputDir, routeLimit } );
			const result = await deriveTemplateClusterMembers( {
				...derivation, timeBudgetMs: derivation.requestedTimeBudgetMs,
				sourceUrl: pageUrl( 1 ), outputDir, frontierUrls: [], governors: new SourceRequestGovernors(),
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: pageUrl( 1 ), fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 2, fingerprinted: 2, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( pageUrl( 1 ) ), pageUrl( 1 ) ), representative: pageUrl( 1 ), size: 2, members: [ ...captured ] } ],
				},
			} );
			expect( result.summary.derivedUrls ).toEqual( Array.from( { length: derived }, ( _, i ) => pageUrl( i + 3 ) ) );
			expect( result.diagnostics.filter( row => row.code === 'route_omitted_by_budget' ).map( row => row.url ) ).toEqual( omitted.map( pageUrl ) );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	// A derived page is the first to link two archives: one shares the template
	// of the only archive the browser captured, the other matches no group.
	it( 'counts a late route matching a captured singleton as a sampled group member', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'late-singleton-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const at = ( path: string ) => `https://example-bakery.test${ path }`;
		const posts = [ '/post/1/', '/post/2/', '/post/3/' ].map( at );
		const [ held, late, unmatched ] = [ '/topic/bread/', '/topic/cake/', '/gallery/' ].map( at );
		const document = ( url: string ) => {
			const { pathname } = new URL( url );
			const body = pathname.startsWith( '/post/' )
				? `<article id="post"><h1>${ pathname }</h1><p>Post text.</p><a href="${ url === posts[ 2 ] ? late : held }">Topic</a><a href="${ url === posts[ 2 ] ? unmatched : held }">More</a></article>`
				: pathname.startsWith( '/topic/' ) ? `<section class="topic"><h2>${ pathname }</h2><ul><li>Entry</li></ul></section>`
				: '<div class="gallery"><figure><img src="/a.png" alt=""></figure></div>';
			return `<html><head><title>Fixture</title></head><body>${ body }</body></html>`;
		};
		const captured = [ posts[ 0 ]!, posts[ 1 ]!, held! ];
		const entries = Object.fromEntries( captured.map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), document( url ) );
			return [ url, { slug: `page-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( { body: Buffer.from( document( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) } ) );
		const report: Parameters< typeof deriveTemplateClusterMembers >[ 0 ][ 'report' ] = {
			schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: posts[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
			limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
			coverage: { routes: 4, fingerprinted: 4, unfingerprinted: 0, groups: 2, singletons: 1 },
			groups: [
				{ id: 't1', ...templateFingerprint( document( posts[ 0 ]! ), posts[ 0 ]! ), representative: posts[ 0 ]!, size: 3, members: [ ...posts ] },
				{ id: 't2', ...templateFingerprint( document( held! ), held! ), representative: held!, size: 1, members: [ held! ] },
			],
		};
		try {
			const result = await deriveTemplateClusterMembers( {
				sourceUrl: posts[ 0 ]!, outputDir, frontierUrls: [], governors: new SourceRequestGovernors(), report,
				browserSample: new Set( captured.map( url => normalizedUrl( url ) ) ),
			} );
			expect( result.summary.derivedUrls ).toEqual( [ posts[ 2 ] ] );
			expect( report.groups[ 1 ]!.members ).toEqual( [ held, late ] );
			const omitted = ( code: string ) => result.diagnostics.filter( row => row.code === code ).map( row => row.url );
			expect( omitted( 'route_omitted_by_template_sampling' ) ).toEqual( [ late ] );
			expect( omitted( 'route_omitted_by_budget' ) ).toEqual( [ unmatched ] );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );

	it( 'queues the image of a late image view and neither derives, acquires nor omits the route', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'late-image-view-' ) );
		const at = ( path: string ) => `https://fixture.example${ path }`;
		const urls = [ '/', '/second/' ].map( at );
		const photo = at( '/photo/' );
		const document = ( url: string ) => `<html><head><title>Fixture</title></head><body>${ url === photo ? '<div><img src="/full.jpg"></div>'
			: `<article id="post"><h1>${ url }</h1><a href="/photo/"><img src="/thumb.jpg"></a></article>` }</body></html>`;
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( { body: Buffer.from( document( String( url ) ) ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ) } ) );
		const governors = new SourceRequestGovernors();
		try {
			const config = await captureRunConfig( { url: urls[ 0 ]!, outputDir, routeLimit: 'templates' } );
			const source = {
				sourceUrl: urls[ 0 ]!, entryHtml: '<nav><a href="/second/">Second</a></nav>', scopeDiagnostics: [],
				detection: { platform: 'unknown', confidence: 'low' as const, signals: [] },
				adapter: { ...defaultAdapter, acquisition: { id: 'fixture', variants: [ { id: 'desktop' } ], prepare: ( html: string ) => ( { html } ) } },
			};
			const plan = await selectRoutes( config.routes, source, { inventoryUrls: urls, prunedInventoryUrls: urls, aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [] }, governors );
			mkdirSync( join( outputDir, 'screenshots' ), { recursive: true } );
			const entries = Object.fromEntries( urls.map( ( url, i ) => {
				writeFileSync( join( outputDir, `screenshots/${ i }.html` ), document( url ) );
				return [ url, { slug: `page-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
			} ) );
			writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			// The browser frontier sampled the route out before anything read its document.
			const linkedPageCoverage = { limits: { maxPages: 1, maxDepth: 1, timeoutMs: 1 }, requiredUrls: [ photo ], scheduled: 2, diagnostics: [ { code: 'route_omitted_by_template_sampling' as const, url: photo, reason: 'sampled out' } ] };
			const pass = { screenshotResult: { urls, captured: 2, skipped: 0, failed: 0, durationMs: 0, linkedPageCoverage }, derivationContract: {} };
			const derivation = await deriveTemplateRoutes( config.derivation, source, plan, pass, governors, Date.now() );
			const outcome = summarizeCapture( { outputDir }, source, plan, pass as unknown as BrowserPass, derivation, governors );
			expect( JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries ).not.toHaveProperty( [ photo ] );
			expect( outcome.captureDiagnostics.filter( row => row.url === photo ).map( row => row.code ) ).toEqual( [ 'route_image_view' ] );
			expect( outcome.summary ).toMatchObject( { routesCaptured: 2, routesOmitted: 0 } );
			expect( readMediaQueue( outputDir ).entries.map( entry => entry.url ) ).toEqual( [ at( '/full.jpg' ) ] );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );
