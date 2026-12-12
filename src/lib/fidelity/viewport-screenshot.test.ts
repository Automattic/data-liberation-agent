import { existsSync } from 'node:fs';
import { chromium, devices } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureFullPageScreenshot, captureViewportScreenshot } from './viewport-screenshot.js';

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'compositor viewport evidence', () => {
	it( 'captures the complete fixed-width mobile frame without changing its viewport or raster', async ({ newContext }) => {

		{
			const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
			const context = await newContext( iphone );
			const page = await context.newPage();
			await page.setViewportSize( { width: 390, height: 900 } );
			await page.setContent( '<meta name="viewport" content="width=320,user-scalable=yes"><style>body{margin:0;background:rgb(11,22,33)}main{height:2000px}</style><main>Neutral mobile frame</main>' );
			const before = await page.evaluate( () => ( { width: innerWidth, height: innerHeight, scale: visualViewport!.scale } ) );
			const clipped = PNG.sync.read( await page.screenshot( { scale: 'css' } ) );
			expect( [ clipped.width, clipped.height ] ).toEqual( [ 390, 899 ] );
			const complete = PNG.sync.read( await captureViewportScreenshot( page ) );
			expect( [ complete.width, complete.height ] ).toEqual( [ 390, 900 ] );
			expect( [ ...complete.data.subarray( ( 899 * 390 ) * 4, ( 899 * 390 ) * 4 + 4 ) ] ).toEqual( [ 11, 22, 33, 255 ] );
			expect( await page.evaluate( () => ( { width: innerWidth, height: innerHeight, scale: visualViewport!.scale } ) ) ).toEqual( before );
			expect( before.width ).toBe( 320 );
			expect( before.scale ).toBe( 1.21875 );
		}
	}, 30_000 );
	it( 'paints every image synchronously in the full-page frame and restores authored decoding', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 400, height: 300 } } );
		const pixel = new PNG( { width: 4, height: 4 } );
		for ( let i = 0; i < pixel.data.length; i += 4 ) pixel.data.set( [ 200, 40, 90, 255 ], i );
		const src = `data:image/png;base64,${ PNG.sync.write( pixel ).toString( 'base64' ) }`;
		await page.setContent( `<style>body{margin:0;background:rgb(11,22,33)}img{display:block;width:400px;height:300px}</style>
			<img id="async" decoding="async" src="${ src }"><img id="authored-auto" decoding="auto" src="${ src }"><img id="unset" src="${ src }">` );
		await page.evaluate( () => Promise.all( [ ...document.images ].map( image => image.decode() ) ) );
		// Chromium can leave an async-decoding image whose decode was evicted out of
		// the full-surface frame (a real page reproduced this only after a lazy-load
		// sweep). Pin the frame contract at the moment CDP captures it.
		const context = page.context();
		const newCDPSession = context.newCDPSession.bind( context );
		const atCapture: Array<Array<string | null>> = [];
		context.newCDPSession = async target => {
			const session = await newCDPSession( target );
			const send = session.send.bind( session ) as ( method: string, params?: object ) => Promise<unknown>;
			( session as unknown as { send: typeof send } ).send = async ( method, params ) => {
				if ( method === 'Page.captureScreenshot' ) atCapture.push( await page.evaluate( () => [ ...document.images ].map( image => image.decoding ) ) );
				return send( method, params );
			};
			return session;
		};
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( atCapture.length ).toBeGreaterThan( 0 );
		for ( const decodings of atCapture ) expect( decodings ).toEqual( [ 'sync', 'sync', 'sync' ] );
		expect( [ ...raster.data.subarray( ( 150 * 400 + 200 ) * 4, ( 150 * 400 + 200 ) * 4 + 4 ) ] ).toEqual( [ 200, 40, 90, 255 ] );
		expect( await page.evaluate( () => [ ...document.images ].map( image => image.getAttribute( 'decoding' ) ) ) ).toEqual( [ 'async', 'auto', null ] );
	}, 30_000 );
	it( 'keeps each responsive image on its selected candidate while the full-page frame resizes', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 300 } } );
		const solid = ( rgb: number[] ) => {
			const png = new PNG( { width: 4, height: 4 } );
			for ( let i = 0; i < png.data.length; i += 4 ) png.data.set( [ ...rgb, 255 ], i );
			return PNG.sync.write( png );
		};
		// Served over HTTP: Chromium treats data: candidates as already cached and
		// prefers the denser one, which would hide the selection under test.
		const srcset = 'http://fixture.test/narrow.png 4w, http://fixture.test/wide.png 8w';
		const files: Record<string, { body: Buffer | string; contentType: string }> = {
			'/': { contentType: 'text/html', body: `<style>body{margin:0}img{display:block;width:390px;height:300px}main{height:2000px}</style>
				<img sizes="(width: 390px) 4px, 8px" srcset="${ srcset }"><main></main>` },
			'/narrow.png': { contentType: 'image/png', body: solid( [ 200, 40, 90 ] ) },
			'/wide.png': { contentType: 'image/png', body: solid( [ 20, 160, 60 ] ) },
		};
		await page.route( 'http://fixture.test/**', route => route.fulfill( files[ new URL( route.request().url() ).pathname ]! ) );
		await page.goto( 'http://fixture.test/' );
		await page.evaluate( () => document.images[ 0 ]!.decode() );
		// An exact-width size condition (a reference-width rendition) holds for the
		// visitor's viewport but not while CDP lays the page out beyond it.
		expect( await page.evaluate( () => document.images[ 0 ]!.currentSrc ) ).toBe( 'http://fixture.test/narrow.png' );
		// A visitor's cache usually already holds the other rendition, so the
		// reselection can paint in the captured frame instead of losing the race.
		await page.evaluate( () => { const wide = new Image(); wide.src = 'http://fixture.test/wide.png'; return wide.decode(); } );
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( [ ...raster.data.subarray( ( 150 * 390 + 195 ) * 4, ( 150 * 390 + 195 ) * 4 + 4 ) ] ).toEqual( [ 200, 40, 90, 255 ] );
		expect( await page.evaluate( () => [ document.images[ 0 ]!.getAttribute( 'sizes' ), document.images[ 0 ]!.getAttribute( 'srcset' ) ] ) ).toEqual( [ '(width: 390px) 4px, 8px', srcset ] );
	}, 30_000 );
	it( 'returns the full-page raster that reproduces, not a one-off transient one', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 400, height: 300 } } );
		await page.setContent( '<style>body{margin:0}main{height:2000px;background:rgb(20,160,60)}</style><main></main>' );
		await page.evaluate( () => new Promise<void>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) );
		// Under load Chromium's beyond-viewport capture can return a raster painted
		// from its transient relayout once, while the unchanged document captures
		// identically every other time. Stand in for that one-off frame at the CDP
		// boundary: the first full-page capture comes back in a different colour.
		const context = page.context();
		const newCDPSession = context.newCDPSession.bind( context );
		let captures = 0;
		context.newCDPSession = async target => {
			const session = await newCDPSession( target );
			const send = session.send.bind( session ) as ( method: string, params?: object ) => Promise<unknown>;
			( session as unknown as { send: typeof send } ).send = async ( method, params ) => {
				const result = await send( method, params );
				if ( method !== 'Page.captureScreenshot' || captures++ ) return result;
				const transient = PNG.sync.read( Buffer.from( ( result as { data: string } ).data, 'base64' ) );
				for ( let i = 0; i < transient.data.length; i += 4 ) transient.data.set( [ 200, 40, 90, 255 ], i );
				return { data: PNG.sync.write( transient ).toString( 'base64' ) };
			};
			return session;
		};
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( [ raster.width, raster.height ] ).toEqual( [ 400, 2000 ] );
		expect( [ ...raster.data.subarray( ( 1000 * 400 + 200 ) * 4, ( 1000 * 400 + 200 ) * 4 + 4 ) ] ).toEqual( [ 20, 160, 60, 255 ] );
	}, 30_000 );
	it( 'captures desktop CSS dimensions with the fractional capture DPR', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 0.7 } );
			await page.setContent( '<main>Neutral desktop frame</main>' );
			// Raw CDP capture does not wait for the initial compositor frame like
			// Playwright's screenshot API does. Let the new page paint first.
			await page.evaluate( () => new Promise<void>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) );
			const raster = PNG.sync.read( await captureViewportScreenshot( page ) );
			expect( [ raster.width, raster.height ] ).toEqual( [ 1440, 900 ] );
		}
	}, 30_000 );
} );
