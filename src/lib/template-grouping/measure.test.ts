import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { captureWebsite } from '../capture.js';
import { NODE_ID_ATTRIBUTE, type BoxTree } from '../screenshot/box-tree.js';
import { measureDerivedPages } from './measure.js';

const slugs = [ 'one', 'two', 'three', 'four', 'five' ];
const copy = ( slug: string ) => 'A neutral sentence about this page. '.repeat( 4 * ( slugs.indexOf( slug ) + 1 ) );
// The last page shows an image nothing gives a size, and derivation leaves its download to the media stage.
const page = ( slug: string ) => `<!doctype html><html><head><title>${ slug }</title><link rel="stylesheet" href="/site.css"></head><body><header><nav><a href="/">Home</a></nav></header><main><div class="outer"><article class="post"><h1>${ slug }</h1><p>${ copy( slug ) }</p><img src="/${ slug }.png" alt=""${ slug === 'five' ? '' : ' width="40" height="30"' }></article></div></main><footer><p>Fixture</p></footer></body></html>`;
const pixel = Buffer.from( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64' );

let server: Server;
let origin: string;
beforeAll( async () => {
	server = createServer( ( request, response ) => {
		const path = request.url!.split( '?' )[ 0 ]!;
		const slug = path.replaceAll( '/', '' );
		if ( path === '/site.css' ) response.setHeader( 'Content-Type', 'text/css' ).end( 'body{margin:0;font:16px/20px monospace}.post{width:50%;padding:10px}' );
		else if ( path.endsWith( '.png' ) ) response.setHeader( 'Content-Type', 'image/png' ).end( pixel );
		else if ( path === '/' || slugs.includes( slug ) ) response.setHeader( 'Content-Type', 'text/html' ).end( path === '/' ? '<!doctype html><title>Home</title><h1>Home</h1>' : page( slug ) );
		else response.writeHead( 404 ).end();
	} );
	await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
	origin = `http://localtest.me:${ ( server.address() as AddressInfo ).port }`;
} );
afterAll( () => new Promise( done => server.close( done ) ) );

it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'exports the box tree a derived page has in a browser, and leaves one with an unknown image size unmeasured', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'derived-box-trees-' ) );
	const browser = await chromium.launch();
	try {
		await captureWebsite( { url: `${ origin }/`, outputDir, captureImages: true, templateClusters: true, routeLimit: 3 }, {
			findAdapter: () => ( { id: 'neutral-clone', detect: () => true, discover: async () => ( { urls: [ '', ...slugs.map( slug => `${ slug }/` ) ].map( path => ( { url: `${ origin }/${ path }`, type: 'page' } ) ) } ) } ),
		} );
		const { clusters } = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) ) as { clusters: Array< { derived: Array< { url: string } > } > };
		const derived = clusters.flatMap( cluster => cluster.derived.map( member => new URL( member.url ).pathname.replaceAll( '/', '' ) ) );
		expect( derived ).toEqual( expect.arrayContaining( [ 'four', 'five' ] ) );

		const exported = ( slug: string ) => readFileSync( join( outputDir, 'website', slug, 'index.html' ) );
		const sidecar = ( slug: string ) => join( outputDir, 'website', 'box-tree', slug, 'index.json' );
		const tree = JSON.parse( readFileSync( sidecar( 'four' ), 'utf8' ) ) as BoxTree;
		expect( tree.source_hash ).toBe( createHash( 'sha256' ).update( exported( 'four' ) ).digest( 'hex' ) );

		const source = await browser.newPage( { viewport: tree.viewports.desktop } );
		await source.goto( `${ origin }/four/` );
		const $ = cheerio.load( exported( 'four' ) );
		for ( const selector of [ '.outer', '.post', '.post p', '.post img' ] ) {
			const box = await source.locator( selector ).boundingBox();
			expect( tree.nodes[ $( selector ).attr( NODE_ID_ATTRIBUTE )! ]!.viewports.desktop, selector ).toMatchObject( { border_box: box } );
		}

		expect( cheerio.load( exported( 'five' ) )( '.post h1' ).text() ).toBe( 'five' );
		expect( existsSync( sidecar( 'five' ) ) ).toBe( false );

		// Boxes without the page's stylesheet are not the page's boxes.
		const manifestPath = join( outputDir, 'resources', 'manifest.json' );
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) );
		delete manifest.resources[ `${ origin }/site.css` ];
		writeFileSync( manifestPath, JSON.stringify( manifest ) );
		expect( await measureDerivedPages( { outputDir, urls: [ `${ origin }/four/` ] } ) ).toEqual( {
			measured: [], unmeasured: [ { url: `${ origin }/four/`, reason: `stylesheet not captured: ${ origin }/site.css` } ],
		} );
	} finally {
		await browser.close();
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
