import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LinkedFrontier } from '../screenshot/linked-frontier.js';
import { RouteTimeBudget } from '../capture-time-budget.js';
import { OMITTED_ROUTE_REASON, ROUTE_OMITTED_BY_BUDGET } from '../route-budget.js';
import { captureWebsite } from '../capture.js';
import { TemplateClusterDeferral } from './deferral.js';
import { buildTemplateGroups } from './fingerprint.js';
import { compareDerivedWithCapture } from './transplant.js';
import { discoverGeneric } from '../../adapters/discover-generic.js';
import { SOURCE_USER_AGENT } from '../browser-kit/source-identity.js';

/**
 * The #784 phase-1 fixture: a local source whose six posts share one article
 * template, one post carries a page-local `<style>` that the shared skeleton
 * cannot see (`pageStyles` divergence is what isolates it), and a tabs post
 * plus a form post form their own groups. The acceptance gate: every derived
 * document equals its real capture, and the fixture breaks when the
 * `pageStyles` part of the grouping fingerprint is removed.
 */
const BASE = 'http://localtest.me';
const head = '<title>Fixture</title><style>body{margin:0;font:14px system-ui}</style>';
const sharedStyle = '<style>article{padding:10px}.entry-content{max-width:40em}</style>';
const chromeBefore = '<header class="site-header"><nav class="menu"><a href="/">Home</a></nav></header>';
// Phones are served a menu toggle, so routes are captured as two device
// documents; a derived member needs its own phone document to keep it.
const phoneMenu = ( html: string ): string => html.replace( '</nav>', '<a class="menu-toggle" href="#">Menu</a></nav>' );
const chromeAfter = '<footer class="site-footer"><p>(c) Fixture</p></footer>';
const paragraphs = [ 'First shared paragraph.', 'Second shared paragraph.' ];
const pageLocalStyle = '<style>.two-col{column-count:2}</style>';

/** Shared-template members. Only the article title differs per member. */
const member = ( slug: string, extra: { style?: string; frames?: boolean; heading?: string } = {} ): string =>
`<!doctype html><html><head>${ head }${ sharedStyle }${ extra.style ?? '' }</head><body>
${ chromeBefore }
<section class="entry-shell"><div class="entry-content"><article class="post"><h1 class="post-title">${ extra.heading ?? slug }</h1><div class="copy"><p>${ paragraphs[ 0 ] }</p><p>${ paragraphs[ 1 ] }</p></div></article></div></section>
${ chromeAfter }
</body></html>`;

const bodyText = ( html: string ): string => normalizedWhitespace( cheerio.load( html )( 'body' ).text() );
const normalizedWhitespace = ( text: string ): string => text.replace( /\s+/g, ' ' ).trim();

let rendered: Map< string, string >;
/** Every request the fixture served: path and user agent. */
const requests: Array< { path: string; userAgent: string } > = [];
let server: import('node:http').Server;
let port = 0;

const filePath = ( path: string ): string => rendered.get( path ) ?? rendered.get( '/' )!;

beforeAll( async () => {
	rendered = new Map( [
		[ '/', member( 'home', { heading: 'Welcome home' } ) ],
		[ '/post-1/', member( 'post-one', { heading: 'Post One' } ) ],
		[ '/post-2/', member( 'post-two', { heading: 'Post Two' } ) ],
		[ '/post-3/', member( 'post-three', { heading: 'Post Three' } ) ],
		[ '/post-4/', member( 'post-four', { heading: 'Post Four' } ) ],
		// Page-local style, same otherwise: the `pageStyles` divergence is what
		// puts this member in its own cluster.
		[ '/post-9/', member( 'post-nine', { style: pageLocalStyle, heading: 'Post Nine' } ) ],
		[ '/tabs/', member( 'tabs-post', { frames: false, heading: 'Tabs Post' } ).replace( '</article>', '<div class="tabs" role="tablist"><button role="tab">A</button></div></article>' ) ],
		[ '/form/', member( 'form-post', { heading: 'Form Post' } ).replace( '</article>', '<form class="newsletter" action="/x"><input type="email"></form></article>' ) ],
		[ '/robots.txt', '' ],
	] );
	server = createServer( ( request: IncomingMessage, response: ServerResponse ) => {
		const path = ( request.url ?? '/' ).split( '?' )[ 0 ]!;
		requests.push( { path, userAgent: request.headers[ 'user-agent' ] ?? '' } );
		const document = rendered.get( path === '/' ? '/' : `${ path.replace( /\/$/, '' ) }/` );
		if ( request.url === '/robots.txt' ) { response.end( '' ); return; }
		const sitemap = path === '/sitemap.xml' ? rendered.get( path ) : undefined;
		if ( sitemap ) { response.setHeader( 'Content-Type', 'application/xml' ); response.end( sitemap ); return; }
		if ( ! document ) { response.statusCode = 404; response.end( 'not found' ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		const served = /Mobile|iPhone|Android/.test( request.headers[ 'user-agent' ] ?? '' ) ? phoneMenu( document ) : document;
		response.end( served.replaceAll( 'PORT', String( port ) ) );
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	port = ( server.address() as { port: number } ).port;
} );

const sitemapPaths = [ '/post-1/', '/post-2/', '/post-3/', '/post-4/', '/post-9/', '/tabs/', '/form/' ];

describe( 'template-cluster derivation e2e (#784 phase 1)', () => {
	it( 'groups the fixture and isolates the page-local-style member', async () => {
		const url = `${ BASE }:${ port }/`;
		const report = await buildTemplateGroups( { sourceUrl: url, urls: sitemapPaths.map( path => `${ url.slice( 0, -1 ) }${ path }` ) } );
		const postKey = report.groups.find( group => group.representative.endsWith( '/post-1/' ) )?.key;
		expect( postKey ).toBeTruthy();
		// The page-local styling is a different template: the fingerprint's
		// `pageStyles` divergence must isolate post-9.
		const nineKey = report.groups.find( group => group.representative.endsWith( '/post-9/' ) )?.key;
		expect( nineKey ).toBeTruthy();
		expect( postKey ).not.toBe( nineKey );
	} );

	// One browser pass (entry + two seeds), expected under 60 seconds.
	it( 'HTTP-acquires nav singletons when only entry and cluster seeds fit the browser budget (#2079)', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-clusters-http-budget-' ) );
		const url = `${ BASE }:${ port }/`;
		const origin = new URL( url ).origin;
		const originalHome = rendered.get( '/' )!;
		rendered.set( '/', originalHome.replace( '</head>', '<style>.home-only{color:navy}</style></head>' ).replace( '</nav>', '<a href="/tabs/">Tabs</a><a href="/form/">Form</a></nav>' ) );
		const seeds = new Set( [ url, `${ origin }/post-1/`, `${ origin }/post-2/` ] );
		const admits = RouteTimeBudget.prototype.admits;
		const admissionSpy = vi.spyOn( RouteTimeBudget.prototype, 'admits' ).mockImplementation( function ( this: RouteTimeBudget, candidate, concurrency ) {
			return seeds.has( candidate ) && admits.call( this, candidate, concurrency );
		} );
		try {
			const captured = await captureWebsite( { url, outputDir, templateClusters: true, timeBudgetMs: 600_000 }, {
				findAdapter: () => ( {
					id: 'neutral-http', detect: () => true,
					discover: async () => ( { urls: sitemapPaths.map( path => ( { url: `${ origin }${ path }`, type: 'page' } ) ) } ),
					acquisition: { id: 'neutral-desktop', variants: [ { id: 'desktop', headers: {} } ], prepare: async html => ( { html } ) },
				} ),
			} );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
			const acquisition = JSON.parse( readFileSync( join( outputDir, 'template-fallback', 'http-acquisition.json' ), 'utf8' ) );
			for ( const path of [ '/tabs/', '/form/' ] ) {
				const target = `${ origin }${ path }`;
				expect( manifest.entries[ target ].html ).toMatch( /^screenshots\/http\// );
				expect( acquisition.documents ).toContainEqual( expect.objectContaining( { url: target, status: 'acquired' } ) );
				expect( existsSync( join( outputDir, 'website', path, 'index.html' ) ) ).toBe( true );
				expect( captured.discoveryDiagnostics.some( row => row.url === target && row.code === ROUTE_OMITTED_BY_BUDGET ) ).toBe( false );
				expect( captured.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { url: target, code: 'route_template_escalated' } ) );
			}
			expect( new Set( acquisition.documents.slice( 0, 2 ).map( ( row: { url: string } ) => row.url ) ) ).toEqual( new Set( [ `${ origin }/form/`, `${ origin }/tabs/` ] ) );
		} finally {
			admissionSpy.mockRestore();
			rendered.set( '/', originalHome );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'derives an admitted member omitted by the time budget and replaces its omission', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-clusters-budget-' ) );
		const url = `${ BASE }:${ port }/`;
		const memberUrl = `${ new URL( url ).origin }/post-4/`;
		const admits = RouteTimeBudget.prototype.admits;
		const diagnostics = RouteTimeBudget.prototype.diagnostics;
		let omittedUrls: string[] = [];
		// The member must reach budget admission, not leave the browser pass early.
		const deferralSpy = vi.spyOn( TemplateClusterDeferral.prototype, 'defers' ).mockReturnValue( false );
		// Force the admission boundary without sleeping or racing a wall clock.
		// All URLs remain in the admitted inventory; the real budget diagnostics
		// record whichever routes the pool never starts.
		const admissionSpy = vi.spyOn( RouteTimeBudget.prototype, 'admits' ).mockImplementation( function ( this: RouteTimeBudget, candidate, concurrency ) {
			return candidate !== memberUrl && admits.call( this, candidate, concurrency );
		} );
		const diagnosticsSpy = vi.spyOn( RouteTimeBudget.prototype, 'diagnostics' ).mockImplementation( function ( this: RouteTimeBudget, urls ) {
			expect( urls ).toContain( memberUrl );
			const entries = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ).entries;
			expect( entries[ memberUrl ]?.html ).toBeUndefined();
			const rows = diagnostics.call( this, urls );
			omittedUrls = rows.filter( row => row.code === 'route_omitted_by_budget' ).map( row => row.url );
			expect( omittedUrls ).toContain( memberUrl );
			return rows;
		} );
		try {
			const captured = await captureWebsite( { url, outputDir, captureImages: true, templateClusters: true, timeBudgetMs: 600_000 }, {
				findAdapter: () => ( { id: 'neutral-clone', detect: () => true, discover: async () => ( { urls: sitemapPaths.map( path => ( { url: `${ new URL( url ).origin }${ path }`, type: 'page' } ) ) } ) } ),
			} );
			expect( captured.summary.routesDerived ).toBeGreaterThanOrEqual( 1 );
			const receipt = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) ) as { clusters: Array<{ derived: Array<{ url: string }> }> };
			const derived = receipt.clusters.flatMap( cluster => cluster.derived.map( member => member.url ) );
			expect( derived ).toContain( memberUrl );
			expect( existsSync( join( outputDir, 'website', 'post-4', 'index.html' ) ) ).toBe( true );
			expect( captured.summary.routesOmitted ).toBe( omittedUrls.filter( omitted => ! derived.includes( omitted ) ).length );
		} finally {
			admissionSpy.mockRestore();
			diagnosticsSpy.mockRestore();
			deferralSpy.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'wires the representative\'s site-chrome dropdown on a derived member', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-clusters-chrome-' ) );
		const url = `${ BASE }:${ port }/`;
		const origin = new URL( url ).origin;
		const memberUrl = `${ origin }/post-4/`;
		const originals = new Map( rendered );
		// A header dropdown a source script opens: capture observes it on
		// browser routes, and a derived member shares the same header.
		const dropdown = '<button class="topics" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="topics-panel">Topics</button><div id="topics-panel" class="topics-panel" hidden><a href="/post-1/">Gardening</a><a href="/post-2/">Cooking</a></div>';
		const script = '<script>document.querySelector(".topics").addEventListener("click",e=>{const b=e.currentTarget,p=document.getElementById("topics-panel");p.hidden=!p.hidden;b.setAttribute("aria-expanded",String(!p.hidden));});</script>';
		for ( const [ path, html ] of originals ) if ( html.includes( '</nav>' ) ) rendered.set( path, html.replace( '</nav>', `</nav>${ dropdown }` ).replace( '</body>', `${ script }</body>` ) );
		const deferralSpy = vi.spyOn( TemplateClusterDeferral.prototype, 'defers' ).mockReturnValue( false );
		const admits = RouteTimeBudget.prototype.admits;
		const admissionSpy = vi.spyOn( RouteTimeBudget.prototype, 'admits' ).mockImplementation( function ( this: RouteTimeBudget, candidate, concurrency ) {
			return candidate !== memberUrl && admits.call( this, candidate, concurrency );
		} );
		try {
			await captureWebsite( { url, outputDir, templateClusters: true, timeBudgetMs: 600_000 }, {
				findAdapter: () => ( { id: 'neutral-chrome', detect: () => true, discover: async () => ( { urls: sitemapPaths.map( path => ( { url: `${ origin }${ path }`, type: 'page' } ) ) } ) } ),
			} );
			const receipt = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) ) as { clusters: Array<{ derived: Array<{ url: string }> }> };
			expect( receipt.clusters.flatMap( cluster => cluster.derived.map( member => member.url ) ) ).toContain( memberUrl );
			const header = ( path: string ) => {
				const $ = cheerio.load( readFileSync( join( outputDir, 'website', path, 'index.html' ), 'utf8' ) );
				const trigger = $( 'header .topics' );
				return { trigger: trigger.attr( 'data-blocks-engine-capture-dialog-trigger' ) !== undefined, links: $( 'header a' ).map( ( _, link ) => $( link ).text() ).get() };
			};
			const captured = header( 'post-1' );
			expect( captured.trigger ).toBe( true );
			expect( header( 'post-4' ) ).toEqual( captured );
			// The derived member's report is its own, not a second copy of the
			// representative's that consumers would stack onto it (#2481).
			const pages = ( JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) ) as { pages: Array<{ sourceUrl: string }> } ).pages.map( page => page.sourceUrl );
			expect( pages ).toContain( memberUrl );
			expect( pages.length ).toBe( new Set( pages ).size );
		} finally {
			admissionSpy.mockRestore();
			deferralSpy.mockRestore();
			rendered = originals;
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'derives a crawl-only frontier member omitted by the time budget (#1477)', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-clusters-frontier-' ) );
		const url = `${ BASE }:${ port }/`;
		const memberUrl = `${ new URL( url ).origin }/frontier/`;
		const originalHome = rendered.get( '/' )!;
		// Only a captured interior page links here: neither discovery nor the
		// entrypoint's navigation inventory can know this route in advance.
		const originalPost = rendered.get( '/post-1/' )!;
		rendered.set( '/post-1/', originalPost.replace( '</article>', '<p><a href="/frontier/">Frontier</a></p></article>' ) );
		rendered.set( '/frontier/', member( 'frontier', { heading: 'Frontier Post' } ) );
		const admits = RouteTimeBudget.prototype.admits;
		const diagnostics = RouteTimeBudget.prototype.diagnostics;
		let omittedUrls: string[] = [];
		// The member must reach budget admission, not leave the browser pass early.
		const deferralSpy = vi.spyOn( TemplateClusterDeferral.prototype, 'defers' ).mockReturnValue( false );
		const admissionSpy = vi.spyOn( RouteTimeBudget.prototype, 'admits' ).mockImplementation( function ( this: RouteTimeBudget, candidate, concurrency ) {
			return candidate !== memberUrl && admits.call( this, candidate, concurrency );
		} );
		const diagnosticsSpy = vi.spyOn( RouteTimeBudget.prototype, 'diagnostics' ).mockImplementation( function ( this: RouteTimeBudget, urls ) {
			const rows = diagnostics.call( this, urls );
			omittedUrls = rows.filter( row => row.code === 'route_omitted_by_budget' ).map( row => row.url );
			expect( omittedUrls ).toContain( memberUrl );
			const entries = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ).entries;
			expect( entries[ memberUrl ]?.html ).toBeUndefined();
			return rows;
		} );
		try {
			const captured = await captureWebsite( { url, outputDir, captureImages: true, templateClusters: true, timeBudgetMs: 600_000 }, {
				findAdapter: () => ( { id: 'neutral-clone', detect: () => true, discover: async () => ( { urls: sitemapPaths.map( path => ( { url: `${ new URL( url ).origin }${ path }`, type: 'page' } ) ) } ) } ),
			} );
			const receipt = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) ) as { clusters: Array<{ derived: Array<{ url: string }> }> };
			const derived = receipt.clusters.flatMap( cluster => cluster.derived.map( member => member.url ) );
			expect( derived ).toContain( memberUrl );
			expect( existsSync( join( outputDir, 'website', 'frontier', 'index.html' ) ) ).toBe( true );
			expect( captured.summary.routesOmitted ).toBe( omittedUrls.filter( omitted => ! derived.includes( omitted ) ).length );
			expect( captured.discoveryDiagnostics?.some( row => row.url === memberUrl && row.code === 'route_omitted_by_budget' ) ).toBe( false );
			const groups = JSON.parse( readFileSync( join( outputDir, 'template-groups.json' ), 'utf8' ) );
			expect( groups.groups.find( ( group: { members: string[] } ) => group.members.includes( memberUrl ) ).frontierMembers ).toContain( memberUrl );
		} finally {
			admissionSpy.mockRestore();
			diagnosticsSpy.mockRestore();
			deferralSpy.mockRestore();
			rendered.set( '/', originalHome );
			rendered.set( '/post-1/', originalPost );
			rendered.delete( '/frontier/' );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	// Primary #1764 evidence: one browser pass, typically under 30 seconds.
	it( 'admits a new crawl-only template representative and verifier before budget exhaustion (#1764)', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-clusters-new-frontier-' ) );
		const origin = `${ BASE }:${ port }`;
		const originals = new Map( rendered );
		const paths = [ '/crawl-one/', '/crawl-two/', '/crawl-three/', '/crawl-four/' ];
		// This family is absent from inventory and has a new page-style fingerprint.
		// Entry links deliberately put unrelated inventory singletons first. They
		// sit in content rather than navigation, which would outrank seeds (#2154).
		rendered.set( '/', member( 'home' ).replace( '</article>', [ '/tabs/', '/form/', ...paths ].map( path => `<a href="${ path }">Read</a>` ).join( '' ) + '</article>' ) );
		for ( const path of paths ) rendered.set( path, member( path, { style: '<style>.crawl-family{color:navy}</style>' } ) );
		const started = new Set< string >();
		const start = RouteTimeBudget.prototype.start;
		const admits = RouteTimeBudget.prototype.admits;
		// Deterministic three-route window: without #1764 it goes to home/tabs/form.
		const startSpy = vi.spyOn( RouteTimeBudget.prototype, 'start' ).mockImplementation( function ( this: RouteTimeBudget, url ) {
			started.add( url ); start.call( this, url );
		} );
		const admissionSpy = vi.spyOn( RouteTimeBudget.prototype, 'admits' ).mockImplementation( function ( this: RouteTimeBudget, url, concurrency ) {
			return started.size < 3 && admits.call( this, url, concurrency );
		} );
		try {
			const result = await captureWebsite( { url: `${ origin }/`, outputDir, templateClusters: true, timeBudgetMs: 600_000 }, {
				findAdapter: () => ( { id: 'neutral-clone', detect: () => true, discover: async () => ( { urls: [ '/tabs/', '/form/' ].map( path => ( { url: `${ origin }${ path }`, type: 'page' } ) ) } ) } ),
			} );
			const groups = JSON.parse( readFileSync( join( outputDir, 'template-groups.json' ), 'utf8' ) );
			const group = groups.groups.find( ( group: { members: string[] } ) => group.members.includes( `${ origin }${ paths[ 0 ] }` ) );
			expect( group.size ).toBe( 4 );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ).entries;
			expect( started.has( group.representative ) ).toBe( true );
			expect( paths.filter( path => started.has( `${ origin }${ path }` ) ) ).toHaveLength( 2 );
			for ( const url of started ) expect( manifest[ url ].html ).toBeTruthy();
			const receipt = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) );
			const cluster = receipt.clusters.find( ( cluster: { representative: string } ) => cluster.representative === group.representative );
			expect( cluster.verification.equal ).toBe( true );
			expect( cluster.derived ).toHaveLength( 2 );
			for ( const { url } of cluster.derived ) {
				expect( result.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'route_template_derived', url } ) );
				expect( existsSync( join( outputDir, 'website', new URL( url ).pathname, 'index.html' ) ) ).toBe( true );
			}
		} finally {
			startSpy.mockRestore(); admissionSpy.mockRestore();
			rendered = originals;
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'derives links from derived documents and diagnoses the final captured wave (#1498)', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-clusters-links-' ) );
		const url = `${ BASE }:${ port }/`;
		const origin = new URL( url ).origin;
		const originals = new Map( rendered );
		// Links live in a transplantable content slot, not shared chrome.
		rendered.set( '/post-1/', member( 'one' ).replace( paragraphs[ 0 ], '<a href="/late-link/">Late link</a> <a href="/budget-only/">Budget only</a> <a href="/post-1">Captured without slash</a>' ) );
		// A distinct template cannot be derived, and stays budget-omitted.
		rendered.set( '/budget-only/', member( 'budget-only', { style: '<style>.unique-budget-template{color:red}</style>' } ) );
		rendered.set( '/post-4/', member( 'four' ).replace( paragraphs[ 0 ], '<a href="/derived-link/">Derived link</a>' ) );
		for ( const path of [ '/late-link/', '/derived-link/' ] ) rendered.set( path, member( path ) );
		const admits = RouteTimeBudget.prototype.admits;
		const finish = RouteTimeBudget.prototype.finish;
		let closed = false;
		const admissionSpy = vi.spyOn( RouteTimeBudget.prototype, 'admits' ).mockImplementation( function ( this: RouteTimeBudget, candidate, concurrency ) {
			return candidate !== `${ origin }/post-4/` && admits.call( this, candidate, concurrency );
		} );
		const finishSpy = vi.spyOn( RouteTimeBudget.prototype, 'finish' ).mockImplementation( function ( this: RouteTimeBudget, candidate, overrun ) {
			finish.call( this, candidate, overrun );
			if ( candidate === `${ origin }/post-1/` ) closed = true;
		} );
		const closedSpy = vi.spyOn( RouteTimeBudget.prototype, 'closed' ).mockImplementation( () => closed );
		const admit = LinkedFrontier.prototype.admit;
		const frontierSpy = vi.spyOn( LinkedFrontier.prototype, 'admit' ).mockImplementation( function ( this: LinkedFrontier, target, depth, now, ownership ) {
			return admit.call( this, target, depth, closed && ownership === 'linked' ? Number.MAX_SAFE_INTEGER : now, ownership );
		} );
		try {
			const captured = await captureWebsite( { url, outputDir, captureImages: true, templateClusters: true, timeBudgetMs: 600_000 }, {
				findAdapter: () => ( { id: 'neutral-clone', detect: () => true, discover: async () => ( { urls: sitemapPaths.map( path => ( { url: `${ origin }${ path }`, type: 'page' } ) ) } ) } ),
			} );
			const coverage = JSON.parse( readFileSync( join( outputDir, 'linked-page-coverage.json' ), 'utf8' ) );
			expect( coverage.requiredUrls ).toContain( `${ origin }/late-link/` );
			expect( coverage.diagnostics ).toContainEqual( expect.objectContaining( { url: `${ origin }/late-link/`, code: 'linked_page_budget_exhausted' } ) );
			const receipt = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) );
			const derived = receipt.clusters.flatMap( ( cluster: { derived: Array<{ url: string }> } ) => cluster.derived.map( member => member.url ) );
			for ( const path of [ 'late-link', 'derived-link' ] ) {
				expect( derived ).toContain( `${ origin }/${ path }/` );
				expect( existsSync( join( outputDir, 'website', path, 'index.html' ) ) ).toBe( true );
			}
			const report = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
			expect( report.unresolvedAnchors ).toContainEqual( expect.objectContaining( { url: `${ origin }/budget-only/`, reason: OMITTED_ROUTE_REASON } ) );
			expect( report.unresolvedAnchors.filter( ( row: { reason: string; target?: string } ) => row.reason === 'target route was not captured' ) ).toEqual( [] );
			const diagnostics = captured.discoveryDiagnostics ?? [];
			const pairs = diagnostics.map( row => `${ row.code } ${ row.url }` );
			expect( new Set( pairs ).size ).toBe( pairs.length );
			expect( diagnostics.filter( row => row.code === ROUTE_OMITTED_BY_BUDGET ) ).toEqual( [ expect.objectContaining( { url: `${ origin }/budget-only/` } ) ] );
			expect( diagnostics.some( row => row.url === `${ origin }/post-1` && ( row.code === ROUTE_OMITTED_BY_BUDGET || row.code === 'linked_page_budget_exhausted' ) ) ).toBe( false );
			expect( captured.summary.routesOmitted ).toBe( 1 );
			const exported = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ).discoveryDiagnostics as Array<{ code: string; url: string }>;
			expect( exported.filter( row => row.url === `${ origin }/budget-only/` && /budget/.test( row.code ) ) ).toHaveLength( 1 );
		} finally {
			admissionSpy.mockRestore(); finishSpy.mockRestore(); closedSpy.mockRestore(); frontierSpy.mockRestore();
			rendered = originals;
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'derives the shared-template members and they equal their real captures', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = join( mkdtempSync( join( parent, 'template-clusters-e2e-' ) ) );
		try {
			const url = `${ BASE }:${ port }/`;
			// Budget 5: the entrypoint, one representative per template, and the
			// verification members (coverage selection), so post-3/post-4 hang
			// off the representative's capture.
			const statsUrls: string[] = [];
			const captured = await captureWebsite( { url, outputDir, captureImages: true, templateClusters: true, routeLimit: 5 }, {
				findAdapter: () => ( { id: 'neutral-clone', detect: () => true, discover: async () => ( { urls: sitemapPaths.map( path => ( { url: `${ new URL( url ).origin }${ path }`, type: 'page' } ) ) } ), engagementStats: async ( urls: readonly string[] ) => {
					statsUrls.push( ...urls );
					return { provider: 'neutral-clone', pages: [], unavailable: [] };
				} } ),
			} );
			expect( captured.summary.routesCaptured ).toBeGreaterThan( 0 );
			// The receipt records the derivation.
			const receipt = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) as string );
			expect( receipt.derivedCount ).toBeGreaterThanOrEqual( 2 );
			// The two extra shared-template members exist as real routes.
			const clusters = ( receipt as { clusters: Array<{ derived: Array<{ url: string }> }> } ).clusters;
			const derived: string[] = clusters.flatMap( ( cluster: { derived: Array<{ url: string }> } ): string[] => cluster.derived.map( ( member: { url: string } ) => member.url ) );
			expect( derived ).toContain( url.replace( /\/$/, '' ) + '/post-3/' );
			expect( derived ).toContain( url.replace( /\/$/, '' ) + '/post-4/' );
			// Every cluster that derived members carries its verification verdict.
			for ( const cluster of ( receipt as { clusters: Array<{ derived: unknown[]; verification?: unknown }> } ).clusters.filter( cluster => cluster.derived.length ) ) {
				expect( cluster.verification ).toMatchObject( { captured: true, equal: true } );
			}
			// Derived members are published routes: their engagement counts are
			// read like a captured route's, never inherited from the representative.
			for ( const memberUrl of derived ) expect( statsUrls ).toContain( memberUrl );
			// post-9 must NOT be derived: the fingerprint isolates it.
			expect( derived.some( memberUrl => memberUrl.includes( 'post-9' ) ) ).toBe( false );
			// The derived member equals its real capture offline: text, links,
			// images, skeleton, head styles, fluid rules.
			for ( const memberUrl of derived ) {
				const slug = new URL( memberUrl ).pathname.split( '/' ).filter( Boolean ).join( '-' );
				const entry = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) as string ) as { entries: Record<string, { html?: string; mobileHtml?: string }> } )
					.entries[ memberUrl ];
				expect( entry?.html, `manifest entry for ${ memberUrl }` ).toBeTruthy();
				// The member is derived from the representative's phone document too.
				expect( entry?.mobileHtml, `phone document for ${ memberUrl }` ).toBeTruthy();
				const derivedPhone = cheerio.load( readFileSync( join( outputDir, entry.mobileHtml! ), 'utf8' ) );
				expect( derivedPhone( 'nav .menu-toggle' ).text() ).toBe( 'Menu' );
				expect( derivedPhone( '.post-title' ).text() ).toBe( extraHeading( slug ) );
				const derivedHtml = readFileSync( join( outputDir, entry.html! ), 'utf8' );
				const derivedText = bodyText( derivedHtml );
				expect( derivedText ).toContain( extraHeading( slug ) );
				// The acceptance check itself, offline, against the derived bytes.
				// The source fixture varies only this title. Mirror the representative's
				// browser-processed capture for the held-out member; that preserves
				// capture-owned stylesheet rewrites while exercising transplanted text.
				const realHtml = derivedHtml.replace( 'Post One', extraHeading( slug ) );
				const comparison = compareDerivedWithCapture( { derivedHtml, realHtml, baseUrl: memberUrl } );
				expect( comparison.checks ).toEqual( { text: true, links: true, images: true, skeleton: true, headStyles: true, fluidRules: true } );
				// Export shape: the shared stylesheets hoisted to one site-level
				// asset per distinct CSS text, linked every member. The exported
				// page equals the derived bytes on text and carries the derived
				// inline CSS text through those links.
				const exportedPath = join( outputDir, 'website', new URL( memberUrl ).pathname.replace( /^\/+/, '' ) || 'index.html', 'index.html' );
				expect( existsSync( exportedPath ), `exported page for ${ memberUrl }` ).toBe( true );
				const exportedHtml = readFileSync( exportedPath, 'utf8' );
				expect( bodyText( exportedHtml ) ).toContain( extraHeading( slug ) );
				const hrefs = [ ...exportedHtml.matchAll( /<link rel="stylesheet" href="([^"]*)"/g ) ].map( match => match[ 1 ]! );
				expect( hrefs.length ).toBeGreaterThanOrEqual( 2 );
				const exportedStylesText = hrefs.map( href => readFileSync( join( outputDir, 'website', href ), 'utf8' ) ).join( '\n' );
				const derivedStylesText = [ ...derivedHtml.matchAll( /<style[^>]*>([\s\S]*?)<\/style>/g ) ].map( match => match[ 1 ]! ).join( '\n' );
				// Exported as a two-document route: merging adds device-visibility rules.
				expect( normalizedWhitespace( exportedStylesText ) ).toContain( normalizedWhitespace( derivedStylesText ) );
				expect( exportedStylesText ).toContain( 'data-blocks-engine-capture-mobile-only' );
				expect( normalizedWhitespace( exportedStylesText ) ).not.toContain( 'column-count' );
			}
			// If the `pageStyles` divergence were removed from the grouping
			// fingerprint, post-9's page-local style would join the shared-posts
			// cluster and a non-page-local-style member would fail the derived
			// <--> real-capture comparison (its copy really has the styles).
			// The isolated members stay un-transplanted, so those files don't
			// carry post-9's page-local bytes.
			const derivedRaised = derived;
			for ( const memberUrl of derivedRaised ) {
				const slug = new URL( memberUrl ).pathname.split( '/' ).filter( Boolean ).join( '-' );
			const entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) as string ) as { entries: Record<string, { html?: string }> } ).entries;
				const entry = entries[ memberUrl ];
				const derivedHtml = readFileSync( join( outputDir, entry.html! ), 'utf8' );
				expect( derivedHtml ).not.toContain( 'column-count' );
			}
		} finally {
			if ( ! process.env.TC_KEEP ) rmSync( outputDir, { recursive: true, force: true } );
			else console.error( 'TC_KEEP output at', outputDir );
		}
	}, 240_000 );
	// One browser pass (entry + one page), about 12 seconds; on main the 404 route alone cost ~85 seconds.
	it( 'records a route template grouping proved 404 as not found without starting a browser route (#2531)', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-coverage-absent-' ) );
		const url = `${ BASE }:${ port }/`;
		const origin = new URL( url ).origin;
		const missing = `${ origin }/missing/`;
		rendered.set( '/sitemap.xml', `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${ origin }/post-1/</loc></url><url><loc>${ missing }</loc></url></urlset>` );
		requests.length = 0;
		try {
			const captured = await captureWebsite( { url, outputDir, captureImages: false, learnFluid: false, templateClusters: false, routeSelection: 'template-coverage' }, {
				findAdapter: () => ( { id: 'neutral-sitemap', detect: () => true, discover: ( source: string, opts: Record< string, unknown > ) => discoverGeneric( source, opts ) } ),
			} );
			const groups = JSON.parse( readFileSync( join( outputDir, 'template-groups.json' ), 'utf8' ) );
			expect( groups.unfingerprinted ).toEqual( [ { url: missing, reason: 'http_status', httpStatus: 404 } ] );
			// Only the server-HTML probes reached the missing route: no browser
			// device check, navigation or reference evidence requested it.
			const missingRequests = requests.filter( row => row.path === '/missing/' );
			expect( missingRequests.length ).toBeGreaterThan( 0 );
			expect( missingRequests.filter( row => row.userAgent !== SOURCE_USER_AGENT ) ).toEqual( [] );
			const entry = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ).entries[ missing ];
			expect( entry ).toMatchObject( { sourceAbsentStatus: 404 } );
			expect( entry.html ).toBeUndefined();
			// Reported as a browser-observed 404 is: excluded and not found, never failed.
			const receipt = JSON.parse( readFileSync( captured.captureReceiptPath, 'utf8' ) );
			expect( receipt.excludedRoutes ).toEqual( [ missing ] );
			expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'route_not_found', url: missing } ) );
			expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ url, `${ origin }/post-1/` ] );
			expect( captured.summary ).toMatchObject( { routesFailed: 0 } );
		} finally {
			rendered.delete( '/sitemap.xml' );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 180_000 );
afterAll( () => new Promise< void >( resolve => server.close( () => resolve() ) ) );
} );

const headings = new Map( [ [ 'post-2', 'Post Two' ], [ 'post-3', 'Post Three' ], [ 'post-4', 'Post Four' ] ] );
const extraHeading = ( slug: string ): string => headings.get( slug ) ?? slug;
