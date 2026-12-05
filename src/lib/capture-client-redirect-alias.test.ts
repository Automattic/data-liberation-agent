import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from './capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

// Issue #2445: a client-rendered homepage answers `/` with the same empty shell
// as `/products`, then its router moves the URL to `/products` through the
// History API shortly after load. No document request is made, so this is the
// client-side form of a server redirect: `/` is an alias of `/products`, and
// the captured `/products` is the homepage.
const shell = `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title></head><body><div id="app"></div>
<script>
  setTimeout(() => {
    if (location.pathname === '/') history.replaceState(null, '', '/products');
    document.getElementById('app').innerHTML = '<main><h1>Products</h1><p>Every product we sell.</p></main>';
  }, 300);
</script></body></html>`;

it.skipIf( skipBrowser )( 'captures a homepage whose client router redirects on load as its target route', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'issue-2445-' ) );
	const server = createServer( ( request, response ) => {
		const path = ( request.url ?? '/' ).split( '?' )[ 0 ];
		if ( path === '/' || path === '/products' ) { response.setHeader( 'Content-Type', 'text/html' ); response.end( shell ); return; }
		response.statusCode = 404;
		response.end( 'not found' );
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	const url = `http://localtest.me:${ ( server.address() as { port: number } ).port }/`;
	try {
		const outputDir = join( root, 'capture' );
		const captured = await captureWebsite( { url, outputDir } );
		expect( captured.entrypointCaptured ).toBe( true );
		expect( captured.summary.routesFailed ).toBe( 0 );
		expect( JSON.stringify( captured.failures ) ).not.toContain( 'route drift' );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( 'Every product we sell.' );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ) as {
			source: { url: string }; routes: Array< { url: string; path: string } >; duplicateRoutes: Array< { url: string; canonicalUrl: string; path: string } >;
		};
		expect( receipt.source.url ).toBe( url );
		expect( receipt.routes ).toEqual( [ expect.objectContaining( { url: `${ url }products`, path: 'website/index.html' } ) ] );
		expect( receipt.duplicateRoutes ).toEqual( [ { url, canonicalUrl: `${ url }products`, path: 'website/index.html' } ] );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
		expect( manifest.entries[ url ] ).toMatchObject( { redirectedTo: `${ url }products` } );
	} finally {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 240_000 );
