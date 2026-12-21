import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { exportWebsiteCapture } from '../../lib/capture-export.js';
import { captureScreenshots } from '../../lib/screenshot/screenshotter.js';
import { routeInScope } from '../../lib/url/route-scope.js';
import { squarespaceAdapter } from './index.js';

const sourceUrl = 'https://site.test/';
const scope = squarespaceAdapter.routeScope!( sourceUrl );

it( 'keeps authored pages and excludes the platform commerce, account and admin routes', () => {
	for ( const path of [ '', 'services', 'cartography', 'shop/p/candle', 'accounting', 'new-page' ] ) expect( routeInScope( sourceUrl + path, scope ) ).toBe( true );
	for ( const path of [ 'cart', 'cart/', 'checkout', 'commerce/orders', 'account', 'account/orders', 'config', 'api/census/RecordHit' ] ) expect( routeInScope( sourceUrl + path, scope ) ).toBe( false );
} );

it( 'reports the cart as an excluded route and keeps the cart icon link external', () => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/squarespace-' ) );
	try {
		for ( const directory of [ 'html', 'screenshots' ] ) mkdirSync( join( outputDir, directory ), { recursive: true } );
		writeFileSync( join( outputDir, 'html/home.html' ), '<html><body><div class="floating-cart hidden"><a href="/cart">Cart</a></div><main><h1>Salon</h1><a href="/services">Services</a></main></body></html>' );
		writeFileSync( join( outputDir, 'html/services.html' ), '<html><body><main><h1>Services</h1></main></body></html>' );
		writeFileSync( join( outputDir, 'html/cart.html' ), '<html><body><main><h2>Shopping Cart</h2><p>You have nothing in your shopping cart.</p></main></body></html>' );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: {
			[ sourceUrl ]: { html: 'html/home.html' },
			[ `${sourceUrl}services` ]: { html: 'html/services.html' },
			[ `${sourceUrl}cart` ]: { html: 'html/cart.html' },
		} } ) );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl, platform: 'squarespace', routeScope: scope, summary: {}, failures: [] } ), 'utf8' ) );
		expect( receipt.excludedRoutes ).toEqual( [ `${sourceUrl}cart` ] );
		expect( receipt.routes ).toHaveLength( 2 );
		const home = receipt.routes.find( ( route: { url: string } ) => route.url === sourceUrl );
		const html = readFileSync( join( outputDir, home.path ), 'utf8' );
		expect( html ).toContain( 'href="https://site.test/cart"' );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );

it( 'captures a term archive once across its + and %20 spellings and links both to it', async () => {
	const requests: string[] = [];
	// The platform serves one archive at both spellings of a space: listings
	// link the `+` form, post pages the `%20` form.
	const docs: Partial< Record< string, string > > = {
		'/': '<h1>Home</h1><a href="/journal">Journal</a>',
		'/journal': '<h1>Journal</h1><a href="/journal/post-a">Post A</a><a href="/journal/tag/gift+idea">gift idea</a><a href="/journal/category/Brand+News">Brand News</a>',
		'/journal/post-a': '<h1>Post A</h1><a rel="tag" href="/journal/tag/gift%20idea">gift idea</a><a href="/journal/category/Brand%20News">Brand News</a>',
		'/journal/tag/gift idea': '<h1>Journal</h1><a href="/journal/post-a">Post A</a>',
		'/journal/category/Brand News': '<h1>Journal</h1><a href="/journal/post-a">Post A</a>',
	};
	const source = createServer( ( request, response ) => {
		requests.push( request.url! );
		const doc = docs[ decodeURIComponent( new URL( request.url!, 'http://x' ).pathname.replace( /\+/g, ' ' ) ) ];
		response.writeHead( doc ? 200 : 404, { 'content-type': 'text/html' } );
		response.end( doc ?? '<h1>Absent</h1>' );
	} );
	await new Promise< void >( resolve => source.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }`;
	const routeScope = squarespaceAdapter.routeScope!( origin );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/squarespace-terms-' ) );
	try {
		const url = `${ origin }/`;
		const capture = await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir, routeScope, linkedPages: { maxPages: 20, maxDepth: 3, timeoutMs: 60_000 }, concurrency: 1, settleMs: 0, learnFluid: false, viewports: [ { id: 'desktop', width: 390, height: 844 } ] } );
		expect( capture.failed ).toBe( 0 );
		expect( requests.some( path => path.includes( '%20' ) ) ).toBe( false );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: url, platform: 'squarespace', routeScope, summary: {}, failures: [] } ), 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url.slice( origin.length ) ).sort() ).toEqual( [ '/', '/journal', '/journal/category/Brand+News', '/journal/post-a', '/journal/tag/gift+idea' ] );
		const archivePath = ( suffix: string ) => receipt.routes.find( ( route: { url: string } ) => route.url === origin + suffix ).path as string;
		const href = ( html: string, text: string ) => html.match( new RegExp( `href="([^"]*)"[^>]*>${ text }<` ) )?.[ 1 ];
		const listing = readFileSync( join( outputDir, archivePath( '/journal' ) ), 'utf8' );
		const post = readFileSync( join( outputDir, archivePath( '/journal/post-a' ) ), 'utf8' );
		for ( const [ text, suffix ] of [ [ 'gift idea', '/journal/tag/gift+idea' ], [ 'Brand News', '/journal/category/Brand+News' ] ] ) {
			expect( href( post, text ) ).toBe( href( listing, text ) );
			expect( href( post, text ) ).toBe( `/${ archivePath( suffix ).slice( 'website/'.length ) }` );
		}
	} finally {
		source.closeAllConnections(); await new Promise< void >( resolve => source.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
