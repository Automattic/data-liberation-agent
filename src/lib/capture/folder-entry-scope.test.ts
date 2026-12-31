import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { captureWebsite } from '../capture.js';
import { runWithTrustedOrigins } from '../media-fetch/safe-fetch.js';
import { disallowingRule, folderEntryRouteScope } from './folder-entry-scope.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

describe( 'robots.txt folder rules', () => {
	it.each( [
		[ 'User-agent: *\nDisallow: /drafts/', '/drafts/client/', '/drafts/' ],
		[ 'User-agent: *\nDisallow: /drafts', '/drafts/client/', '/drafts' ],
		[ 'User-agent: *\nDisallow: /drafts/client/ # hidden', '/drafts/client/', '/drafts/client/' ],
		[ 'User-agent: Other\nUser-agent: *\nDisallow: /drafts/', '/drafts/client/', '/drafts/' ],
		[ 'User-agent: *\nDisallow: /', '/drafts/client/', undefined ],
		[ 'User-agent: *\nDisallow:', '/drafts/client/', undefined ],
		[ 'User-agent: *\nDisallow: /private/', '/drafts/client/', undefined ],
		[ 'User-agent: Bot\nDisallow: /drafts/', '/drafts/client/', undefined ],
		[ 'User-agent: *\nDisallow: /drafts/\nAllow: /drafts/client/', '/drafts/client/', undefined ],
		[ 'User-agent: *\nDisallow: /*/client/', '/drafts/client/', undefined ],
	] )( '%j covers %s: %s', ( robots, path, expected ) => {
		expect( disallowingRule( robots, path ) ).toBe( expected );
	} );
} );

/**
 * A one-page site served from a drafts folder of a larger site. The origin's
 * robots.txt closes the drafts folder and its sitemap lists only the origin's
 * own pages. The one-page site links back to the origin root and uses a root
 * font file.
 */
function serveFolderSite( robots: string ) {
	const requests: string[] = [];
	const agencyPages = [ '/', '/services', '/about', '/work', '/blog', '/contact' ];
	const page = ( body: string ) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page</title><link rel="stylesheet" href="/shared/fonts.css"></head><body>${ body }</body></html>`;
	const server = createServer( ( request, response ) => {
		const path = ( request.url ?? '/' ).split( '?' )[ 0 ];
		requests.push( path );
		const origin = `http://${ request.headers.host }`;
		if ( path === '/robots.txt' ) { response.setHeader( 'Content-Type', 'text/plain' ); response.end( `${ robots }\nSitemap: ${ origin }/sitemap.xml\n` ); return; }
		if ( path === '/sitemap.xml' ) {
			response.setHeader( 'Content-Type', 'application/xml' );
			response.end( `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${ agencyPages.map( route => `<url><loc>${ origin }${ route }</loc></url>` ).join( '' ) }</urlset>` );
			return;
		}
		if ( path === '/shared/fonts.css' ) { response.setHeader( 'Content-Type', 'text/css' ); response.end( 'body{font:16px Arial}' ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		if ( path === '/drafts/client/' ) {
			response.end( page( `<div class="banner">Draft by <a href="${ origin }">Agency</a></div><nav><a href="#rooms">Rooms</a><a href="#contact">Contact</a></nav><main><h1>Lake house</h1><section id="rooms"><p>Two rooms by the water.</p></section><section id="contact"><a href="tel:+10000000000">Call</a></section></main>` ) );
			return;
		}
		if ( agencyPages.includes( path ) ) { response.end( page( `<main><h1>Agency page ${ path }</h1></main>` ) ); return; }
		response.statusCode = 404;
		response.end( 'not found' );
	} );
	return { server, requests };
}

it.skipIf( skipBrowser )( 'scopes a folder entry closed by robots.txt to its own folder', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'folder-entry-scope-' ) );
	const { server, requests } = serveFolderSite( 'User-agent: *\nDisallow: /drafts/' );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	const origin = `http://localtest.me:${ ( server.address() as { port: number } ).port }`;
	const url = `${ origin }/drafts/client/`;
	try {
		const outputDir = join( root, 'capture' );
		const captured = await captureWebsite( { url, outputDir, routeLimit: 'all' } );
		const receipt = JSON.parse( readFileSync( captured.captureReceiptPath, 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ url ] );
		expect( captured.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'route_scope_folder_entry', url } ) );
		for ( const page of [ '/services', '/about', '/work', '/blog', '/contact' ] ) expect( requests ).not.toContain( page );
		expect( requests ).toContain( '/shared/fonts.css' );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( `<a href="${ origin }" data-blocks-engine-node-id="n8">Agency</a>` );
	} finally {
		server.closeAllConnections();
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 240_000 );

it( 'keeps whole-origin scope when robots.txt leaves the entry folder open', async () => {
	const { server } = serveFolderSite( 'User-agent: *\nDisallow: /private/' );
	await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	try {
		const diagnostics: Parameters< typeof folderEntryRouteScope >[ 2 ] = [];
		for ( const entry of [ '/drafts/client/', '/docs/start' ] ) {
			expect( await runWithTrustedOrigins( [ origin ], () => folderEntryRouteScope( `${ origin }${ entry }`, null, diagnostics ) ) ).toBeUndefined();
		}
		expect( diagnostics ).toEqual( [] );
	} finally {
		server.closeAllConnections();
		await new Promise< void >( resolve => server.close( () => resolve() ) );
	}
} );
