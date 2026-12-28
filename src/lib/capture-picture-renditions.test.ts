import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { chromium, type Page } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import { CURRENT_SOURCE_ATTRIBUTE } from './srcset.js';
import { startStaticServer } from './static-server.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'replays runtime picture crops at the widths Chromium captured', async ( { serve, newPage } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/picture-renditions-' ) );
	const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Crop gallery</title></head><body>
		<main id="gallery"><h1>Crop gallery</h1>
		<picture><source srcset="/crop.svg?w=1440&amp;h=200"><img alt="Runtime crop" src="/crop.svg?w=1440&amp;h=200" width="400" height="200"></picture>
		<picture><source srcset="/constant.svg"><img alt="Constant crop" src="/constant.svg" width="400" height="200"></picture>
		<picture><source media="(max-width: 768px)" srcset="/authored.svg?w=768"><img alt="Authored crop" src="/authored.svg?w=1440" width="400" height="200"></picture>
		${ '<div id="duplicate"><picture><source srcset="/crop.svg?w=1440&amp;h=200"><img alt="Ambiguous crop" src="/crop.svg?w=1440&amp;h=200" width="400" height="200"></picture></div>'.repeat( 2 ) }</main>
		<script>function crop() {
			const url = '/crop.svg?w=' + innerWidth + '&h=200';
			for (const picture of document.querySelectorAll('picture:first-of-type')) {
				picture.querySelector('source').srcset = url;
				picture.querySelector('img').src = url;
			}
		} crop(); addEventListener('resize', crop);</script></body></html>`;
	const { server } = await serve( ( request, response ) => {
		const path = request.url ?? '/';
		if ( path === '/robots.txt' ) { response.end( '' ); return; }
		if ( path.includes( '.svg' ) ) {
			response.setHeader( 'Content-Type', 'image/svg+xml' );
			response.end( `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><desc>${ path.replace( /&/g, '&amp;' ) }</desc><rect width="400" height="200" fill="teal"/></svg>` );
			return;
		}
		if ( path !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( html );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		const capture = await captureWebsite( { url, outputDir, trustedOrigins: [ url ] }, {
			findAdapter: () => ( { id: 'crop-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		expect( capture.summary.routesFailed ).toBe( 0 );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		expect( $( 'picture' ) ).toHaveLength( 5 );
		expect( $( 'picture' ).eq( 0 ).find( 'img' ).attr( CURRENT_SOURCE_ATTRIBUTE ) ).toBeUndefined();
		for ( const index of [ 1, 2, 3, 4 ] ) {
			const picture = $( 'picture' ).eq( index );
			expect( picture.find( 'source' ) ).toHaveLength( 1 );
			expect( picture.find( 'img' ).attr( CURRENT_SOURCE_ATTRIBUTE ) ).toMatch( /^\/media\// );
		}
		const selected = ( page: Page ) => page.locator( 'picture img:not([alt="Ambiguous crop"])' ).evaluateAll( async nodes => Promise.all( nodes.map( async node => {
			const image = node as HTMLImageElement;
			await image.decode();
			return ( await fetch( image.currentSrc ) ).text();
		} ) ) );
		const portable = await startStaticServer( website );
		try {
			const page = await newPage();
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.goto( url );
				const original = await selected( page );
				expect( original[ 0 ] ).toContain( `/crop.svg?w=${ width }&amp;h=200` );
				await page.goto( portable.url );
				expect( await selected( page ) ).toEqual( original );
			}
		} finally {
			await portable.close();
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );
