import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { SOURCE_USER_AGENT } from '../browser-kit/source-identity.js';
import { TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';
import { deriveTemplateClusterMembers } from './derivation.js';
import { TemplateClusterDeferral, templateFingerprint, TEMPLATE_GROUPING_LIMITS, type CapturedProfiles } from './index.js';

/**
 * A source that starts answering page requests with a redirect loop through
 * another host (an anti-bot wall) after the deferral verified a cluster.
 * Derivation works from the documents the run already holds.
 */
const PHONE = 'Mozilla/5.0 (iPhone) Phone';
const desktop = ( title: string ) => `<!doctype html><html><head><title>${ title }</title></head><body><main class="entry"><h1>${ title }</h1><p>Shared desktop copy.</p></main></body></html>`;
const phone = ( title: string ) => `<!doctype html><html><head><title>${ title }</title></head><body><div class="phone"><h2>${ title }</h2><p>Shared phone copy.</p></div></body></html>`;

let server: Server;
let origin = '';
let walled: ( userAgent: string ) => boolean;

beforeAll( async () => {
	server = createServer( ( request, response ) => {
		const { port } = server.address() as { port: number };
		const url = new URL( request.url!, origin );
		if ( request.headers.host!.startsWith( 'wall.' ) ) return void response.writeHead( 302, { Location: url.searchParams.get( 'continue' )! } ).end();
		const userAgent = request.headers[ 'user-agent' ] ?? '';
		if ( walled( userAgent ) ) return void response.writeHead( 302, { Location: `http://wall.localtest.me:${ port }/?continue=${ url.href }` } ).end();
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( userAgent === PHONE ? phone( url.pathname ) : desktop( url.pathname ) );
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	origin = `http://localtest.me:${ ( server.address() as { port: number } ).port }`;
} );

afterAll( () => new Promise< void >( resolve => server.close( () => resolve() ) ) );

it.each( [
	// The deferral read every server document; then the wall went up for everyone.
	{ verifiedFrom: 'server', during: () => false },
	// The wall refuses Node requests throughout, so the deferral verified from light renders (one Chromium, ~2s).
	{ verifiedFrom: 'rendered', during: ( userAgent: string ) => userAgent === SOURCE_USER_AGENT },
] )( 'derives members verified from $verifiedFrom documents after the source starts redirecting', async ( { verifiedFrom, during } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'derivation-reuse-' ) );
	mkdirSync( join( outputDir, 'screenshots' ) );
	const urls = [ '/post/rep/', '/post/a/', '/post/member/' ].map( path => origin + path );
	const group = { id: 't1', ...templateFingerprint( desktop( '/post/rep/' ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 3, members: urls };
	const governors = new SourceRequestGovernors();
	const deferral = new TemplateClusterDeferral( { sourceUrl: urls[ 0 ]!, outputDir, governors }, () => [ group ] );
	try {
		walled = during;
		const entries: Record< string, unknown > = {};
		for ( const [ index, url ] of urls.slice( 0, 2 ).entries() ) {
			const path = new URL( url ).pathname;
			const [ html, mobileHtml ] = [ `screenshots/${ index }.html`, `screenshots/${ index }.mobile.html` ];
			writeFileSync( join( outputDir, html ), desktop( path ) );
			writeFileSync( join( outputDir, mobileHtml ), phone( path ) );
			// Light renders are desktop documents, so only the server pair carries a phone document.
			const profiles = { desktop: { html, viewport: { width: 1440, height: 900 } }, ...( verifiedFrom === 'server' ? { mobile: { html: mobileHtml, userAgent: PHONE, viewport: { width: 402, height: 681 } } } : {} ) } as unknown as CapturedProfiles;
			entries[ url ] = { slug: `post-${ index }`, html, ...( verifiedFrom === 'server' ? { mobileHtml } : {} ), capturedAt: new Date().toISOString(), profiles };
			deferral.routeCaptured( url, html, undefined, profiles );
		}
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		await deferral.waitForCheck();
		expect( deferral.defers( urls[ 2 ]! ) ).toBe( true );

		walled = () => true;
		const result = await deriveTemplateClusterMembers( {
			sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors, deferral,
			report: {
				schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
				limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
				coverage: { routes: 3, fingerprinted: 3, unfingerprinted: 0, groups: 1, singletons: 0 }, groups: [ group ],
			},
		} );
		expect( result.receipt.clusters[ 0 ]!.unavailable ).toEqual( [] );
		expect( result.summary.derivedUrls ).toEqual( [ urls[ 2 ] ] );
		const member = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries[ urls[ 2 ]! ];
		expect( readFileSync( join( outputDir, member.html ), 'utf8' ) ).toContain( '<h1>/post/member/</h1>' );
		if ( verifiedFrom === 'server' ) expect( readFileSync( join( outputDir, member.mobileHtml ), 'utf8' ) ).toContain( '<h2>/post/member/</h2>' );
	} finally {
		await deferral.close();
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
