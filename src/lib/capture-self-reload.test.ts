import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { useShippedSettleWindows } from '../../test/settle-windows.js';
import { captureWebsite } from './capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

// The server picks the desktop or phone document from the viewport width it
// remembers for the visitor. A document rendered for the other side of the
// breakpoint stores the real width, then reloads itself: after `load`, while
// capture already reads the page.
const BREAKPOINT = 961;
const document = ( name: string, phone: boolean ) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${ name }</title></head><body>
<header><a href="/">Home</a> <a href="/about.html">About</a> <a href="/news.html">News</a></header>
<main><h1>${ name }</h1><p>${ phone ? 'Phone' : 'Desktop' } layout of ${ name }.</p></main>
<script>
  var reloading = false;
  function check() {
    if ((innerWidth <= ${ BREAKPOINT }) === ${ phone } || reloading) return;
    reloading = true;
    document.cookie = 'width=' + innerWidth + ';path=/';
    setTimeout(function () { location.reload(); }, 600);
  }
  check();
  addEventListener('resize', function () { setTimeout(check, 200); });
</script></body></html>`;

it.skipIf( skipBrowser )( 'captures routes whose document reloads itself once the server knows the viewport width', async () => {
	useShippedSettleWindows();
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'viewport-reload-' ) );
	const names: Record< string, string > = { '/': 'Home', '/about.html': 'About', '/news.html': 'News' };
	const server = createServer( ( request, response ) => {
		const name = names[ request.url ?? '/' ];
		if ( ! name ) { response.statusCode = 404; response.end( 'not found' ); return; }
		const width = Number( /width=(\d+)/.exec( request.headers.cookie ?? '' )?.[ 1 ] ?? 0 );
		response.setHeader( 'Content-Type', 'text/html' );
		response.setHeader( 'Cache-Control', 'no-store' );
		response.end( document( name, width <= BREAKPOINT ) );
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	const url = `http://localtest.me:${ ( server.address() as { port: number } ).port }/`;
	try {
		const outputDir = join( root, 'capture' );
		const captured = await captureWebsite( { url, outputDir } );
		expect( captured.failures ).toEqual( [] );
		expect( captured.summary.routesFailed ).toBe( 0 );
		const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) );
		for ( const [ path, name ] of Object.entries( names ) ) {
			const entry = entries[ new URL( path, url ).href ];
			expect( readFileSync( join( outputDir, entry.html ), 'utf8' ) ).toContain( `Desktop layout of ${ name }.` );
			expect( readFileSync( join( outputDir, entry.mobileHtml ), 'utf8' ) ).toContain( `Phone layout of ${ name }.` );
		}
	} finally {
		await new Promise< void >( resolve => { server.close( () => resolve() ); server.closeAllConnections(); } );
		rmSync( root, { recursive: true, force: true } );
	}
}, 240_000 );
