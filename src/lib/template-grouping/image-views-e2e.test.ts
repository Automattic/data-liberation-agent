import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { load } from 'cheerio';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { captureWebsite } from '../capture.js';
import { enqueueMedia, readMediaQueue } from '../media-queue.js';

/**
 * A script-free gallery: each thumbnail links to a document of its own, the
 * site's shell around the larger photo. One photo carries a caption the
 * gallery does not show.
 */
const PHOTOS = [ 'a', 'b', 'c', 'captioned' ];
const shell = ( main: string ) => `<!doctype html><html><head><title>Album</title><style>body{margin:0;font:14px system-ui}img{display:block}</style></head><body>
<header><nav><a href="/">Home</a> <a href="/album.html">Album</a></nav></header><main>${ main }</main><footer>Studio</footer></body></html>`;
const documents: Record< string, string > = {
	'/': shell( '<h1>Welcome</h1><p>A small studio.</p>' ),
	'/album.html': shell( `<h1>Our photos</h1><ul>${ PHOTOS.map( name => `<li><a href="/${ name }.html"><img src="/thumbs/${ name }.png" width="60" height="40"></a></li>` ).join( '' ) }</ul>` ),
	...Object.fromEntries( PHOTOS.map( name => [ `/${ name }.html`, shell( `<div><img src="/photos/${ name }.png"></div>${ name === 'captioned' ? '<p>The old harbour</p>' : '' }` ) ] ) ),
};
const image = ( path: string ) => {
	const width = path.startsWith( '/photos/' ) ? 600 : 60;
	const png = new PNG( { width, height: width * 2 / 3 } );
	for ( let i = 0; i < png.data.length; i += 4 ) png.data.set( [ 40 * PHOTOS.indexOf( path.split( /[/.]/ )[ 2 ]! ), i % 251, 120, 255 ], i );
	return PNG.sync.write( png );
};

let server: Server;
let origin = '';
beforeAll( async () => {
	server = createServer( ( request, response ) => {
		const path = request.url ?? '/';
		const html = documents[ path ];
		if ( html ) return void response.setHeader( 'Content-Type', 'text/html' ).end( html );
		if ( /^\/(?:photos|thumbs)\/\w+\.png$/.test( path ) ) return void response.setHeader( 'Content-Type', 'image/png' ).end( image( path ) );
		response.statusCode = 404;
		response.end();
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	origin = `http://localtest.me:${ ( server.address() as AddressInfo ).port }`;
} );
afterAll( () => new Promise< void >( resolve => server.close( () => resolve() ) ) );

it( 'ships a gallery\'s photos behind its thumbnails instead of one page per photo', async () => {
	const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'image-views-' ) );
	try {
		// The inventory lists one view, as a generated sitemap would; the others are found through links.
		const capture = ( resume: boolean ) => captureWebsite( { url: `${ origin }/`, outputDir, learnFluid: false, resume }, {
			findAdapter: () => ( { id: 'neutral-gallery', detect: () => true, discover: async () => ( { urls: [ '/', '/album.html', '/c.html' ].map( path => ( { url: origin + path } ) ) } ) } ),
		} );
		const captured = await capture( false );
		const receipt = JSON.parse( readFileSync( captured.captureReceiptPath, 'utf8' ) );
		const routes = ( { routes }: { routes: { url: string }[] } ) => routes.map( route => new URL( route.url ).pathname ).sort();
		expect( routes( receipt ) ).toEqual( [ '/', '/album.html', '/captioned.html' ] );
		const views = receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'route_image_view' );
		expect( views.map( ( row: { url: string } ) => new URL( row.url ).pathname ).sort() ).toEqual( [ '/a.html', '/b.html', '/c.html' ] );
		expect( captured.summary ).toMatchObject( { complete: true, routesFailed: 0, routesOmitted: 0 } );
		expect( captured.unresolvedAnchors ).toEqual( [] );

		const $ = load( readFileSync( join( outputDir, 'website', 'album.html' ), 'utf8' ) );
		const links = $( 'main li a' ).toArray();
		expect( $( links[ 3 ] ).attr( 'href' ) ).toBe( '/captioned.html' );
		for ( const link of links.slice( 0, 3 ) ) {
			expect( PNG.sync.read( readFileSync( join( outputDir, 'website', $( link ).attr( 'href' )! ) ) ).width ).toBe( 600 );
		}

		// An earlier release stored a view as a route and queued its image.
		const manifestPath = join( outputDir, 'screenshots', 'manifest.json' );
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) );
		manifest.entries[ `${ origin }/a.html` ] = { ...manifest.entries[ `${ origin }/captioned.html` ], slug: 'a' };
		writeFileSync( manifestPath, JSON.stringify( manifest ) );
		enqueueMedia( outputDir, [ `${ origin }/photos/a.png` ] );
		const resumed = await capture( true );
		expect( routes( JSON.parse( readFileSync( resumed.captureReceiptPath, 'utf8' ) ) ) ).toEqual( routes( receipt ) );
		expect( readMediaQueue( outputDir ).entries ).toEqual( [] );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 240_000 );
