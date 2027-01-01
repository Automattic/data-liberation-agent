import { existsSync } from 'node:fs';
import { chromium, devices } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureFullPageRaster, captureFullPageScreenshot, captureViewportScreenshot } from './viewport-screenshot.js';

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'compositor viewport evidence', () => {
	it( 'captures the complete fixed-width mobile frame without changing its viewport or raster', async ({ newContext }) => {

		{
			const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
			const context = await newContext( iphone );
			const page = await context.newPage();
			await page.setViewportSize( { width: 390, height: 900 } );
			await page.setContent( '<meta name="viewport" content="width=320,user-scalable=yes"><style>body{margin:0;background:rgb(11,22,33)}main{height:2000px}</style><main>Neutral mobile frame</main>' );
			const before = await page.evaluate( () => ( { width: innerWidth, height: innerHeight, scale: visualViewport!.scale } ) );
			const complete = PNG.sync.read( await captureViewportScreenshot( page ) );
			expect( [ complete.width, complete.height ] ).toEqual( [ 390, 900 ] );
			expect( [ ...complete.data.subarray( ( 899 * 390 ) * 4, ( 899 * 390 ) * 4 + 4 ) ] ).toEqual( [ 11, 22, 33, 255 ] );
			expect( await page.evaluate( () => ( { width: innerWidth, height: innerHeight, scale: visualViewport!.scale } ) ) ).toEqual( before );
			expect( before.width ).toBe( 320 );
			expect( before.scale ).toBe( 1.21875 );
		}
	}, 30_000 );
	it( 'keeps a phone page\'s own layout in the full-page frame and after it', async ({ newContext }) => {
		const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
		for ( const [ content, scale, contentWidth ] of [ [ 'width=320,user-scalable=yes', 390 / 320, 320 ], [ 'width=device-width,initial-scale=1', 1, 390 ], [ 'width=980', 390 / 980, 980 ] ] as const ) {
			const context = await newContext( { ...iphone, viewport: { width: 390, height: 900 } } );
			const page = await context.newPage();
			// Red shows a layout at any other width; white, a page moved off the edge.
			await page.setContent( `<meta name="viewport" content="${ content }"><style>body{margin:0;background:white}
				main{width:${ contentWidth }px;height:4000px;margin:0 auto;background:red}@media(width:${ contentWidth }px){main{background:blue}}</style><main></main>` );
			const layout = () => page.evaluate( () => [ innerWidth, innerHeight, visualViewport!.scale, document.documentElement.clientWidth, screen.width, devicePixelRatio ] );
			const before = await layout();
			const full = PNG.sync.read( await captureFullPageScreenshot( page, [], true ) );
			expect( full.width ).toBe( 390 );
			expect( Math.abs( full.height - 4000 * scale ) ).toBeLessThanOrEqual( 1 );
			for ( const x of [ 1, 195, 388 ] ) for ( const y of [ 10, Math.round( full.height / 2 ) ] ) {
				expect( [ content, x, y, ...full.data.subarray( ( y * 390 + x ) * 4, ( y * 390 + x ) * 4 + 3 ) ] ).toEqual( [ content, x, y, 0, 0, 255 ] );
			}
			expect( await layout() ).toEqual( before );
		}
	}, 30_000 );
	it( 'frames the whole width of a phone page left zoomed in', async ({ newContext }) => {
		const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
		const context = await newContext( { ...iphone, viewport: { width: 390, height: 900 } } );
		const page = await context.newPage();
		await page.setContent( `<meta name="viewport" content="width=320, user-scalable=yes"><style>body{margin:0;background:white}
			main{width:300px;height:2000px;background:blue;border-right:20px solid lime}</style><main></main>` );
		await page.evaluate( async () => {
			const meta = document.querySelector( 'meta' )!, authored = meta.content;
			meta.content = `${ authored }, initial-scale=${ screen.width / 320 }`;
			await new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( resolve ) ) );
			meta.content = authored;
		} );
		const zoom = () => page.evaluate( () => visualViewport!.scale );
		expect( await zoom() ).toBeCloseTo( 402 / 320, 3 );
		const full = PNG.sync.read( await captureFullPageScreenshot( page, [], true ) );
		expect( full.width ).toBe( 390 );
		expect( Math.abs( full.height - 2000 * 390 / 320 ) ).toBeLessThanOrEqual( 1 );
		const pixel = ( x: number, y: number ) => [ ...full.data.subarray( ( y * 390 + x ) * 4, ( y * 390 + x ) * 4 + 3 ) ];
		for ( const y of [ 10, full.height - 10 ] ) expect( [ pixel( 5, y ), pixel( 360, y ), pixel( 372, y ), pixel( 387, y ) ] ).toEqual( [ [ 0, 0, 255 ], [ 0, 0, 255 ], [ 0, 255, 0 ], [ 0, 255, 0 ] ] );
	}, 30_000 );
	it( 'paints every part of a phone page too tall to raster at once', async ({ newContext }) => {
		const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
		const context = await newContext( { ...iphone, viewport: { width: 768, height: 900 } } );
		const page = await context.newPage();
		// Every 40px cell has its own colour and text: one flat fill would hide
		// missing tiles. At the density asked for in the second frame the page is
		// joined from parts; the fixed box must stay in the first viewport only.
		const color = ( row: number, column: number ) => [ row % 200, ( row * 7 + column * 23 ) % 200, column * 25 ];
		const rows = Array.from( { length: 230 }, ( _, row ) => `<p>${ Array.from( { length: 8 }, ( _, column ) => `<i style="background:rgb(${ color( row, column ) })">${ row }.${ column }</i>` ).join( '' ) }</p>` );
		await page.setContent( `<meta name="viewport" content="width=320"><style>body{margin:0;font:9px sans-serif}p{margin:0;display:flex}i{flex:none;width:32px;height:28px;padding:12px 0 0 8px}
			aside{position:fixed;left:280px;bottom:0;width:40px;height:15px;background:white}</style>${ rows.join( '' ) }<aside></aside>` );
		for ( const requested of [ undefined, 2 ] ) {
			const { png, reduction } = await captureFullPageRaster( page, [], true, requested );
			const full = PNG.sync.read( png );
			expect( [ full.width, full.height, reduction ] ).toEqual( [ 768, 9200 * 768 / 320, requested ?? 3 ] );
			const unpainted: string[] = [];
			for ( let row = 0; row < 230; row++ ) for ( let column = 0; column < 8; column++ ) {
				const at = ( ( row * 96 + 7 ) * 768 + column * 96 + 7 ) * 4;
				if ( color( row, column ).some( ( value, channel ) => Math.abs( value - full.data[ at + channel ]! ) > 1 ) ) unpainted.push( `${ row }.${ column }` );
			}
			expect( unpainted ).toEqual( [ '9.7' ] );
		}
	}, 60_000 );
	it( 'gives up density, then waits, before giving up a page the host refuses to raster', async ({ newContext }) => {
		const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
		const context = await newContext( { ...iphone, viewport: { width: 390, height: 600 } } );
		const page = await context.newPage();
		await page.setContent( `<meta name="viewport" content="width=device-width"><style>body{margin:0}main{height:1960px;background:blue}footer{height:40px;background:lime}</style><main></main><footer></footer>` );
		const scales: number[] = [];
		const open = context.newCDPSession.bind( context );
		context.newCDPSession = async target => {
			const session = await open( target );
			const send = session.send.bind( session ) as ( method: string, params?: unknown ) => Promise<unknown>;
			( session as unknown as { send: typeof send } ).send = async ( method, params ) => {
				if ( method === 'Page.captureScreenshot' ) {
					const { scale } = ( params as { clip: { scale: number } } ).clip;
					scales.push( scale );
					if ( scale > 0.4 || scales.length === 3 ) throw new Error( 'Protocol error (Page.captureScreenshot): Unable to capture screenshot' );
				}
				return send( method, params );
			};
			return session;
		};
		const full = PNG.sync.read( await captureFullPageScreenshot( page, [], true ) );
		expect( scales.slice( 0, 4 ).map( scale => Math.round( scale * 100 ) / 100 ) ).toEqual( [ 1, 0.5, 0.33, 0.33 ] );
		expect( [ full.width, full.height ] ).toEqual( [ 390, 2000 ] );
		const pixel = ( y: number ) => [ ...full.data.subarray( ( y * 390 + 195 ) * 4, ( y * 390 + 195 ) * 4 + 3 ) ];
		expect( [ 10, 1950, 1970 ].map( pixel ) ).toEqual( [ [ 0, 0, 255 ], [ 0, 0, 255 ], [ 0, 255, 0 ] ] );
	}, 30_000 );
	it( 'keeps overflow tabs in the visitor pose during full-page capture', async ({ newContext }) => {
		const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
		const context = await newContext( { ...iphone, viewport: { width: 390, height: 300 } } );
		const page = await context.newPage();
		await page.setContent( `<meta name="viewport" content="width=device-width, initial-scale=1">
			<style>body{margin:0} header{background:navy;color:transparent} nav,aside{height:60px} span{display:inline-block;width:60px;height:20px;background:white} main{height:900px;background:lime}</style>
			<header><aside>MORE…</aside><nav><span>HOME</span> <span>ABOUT</span></nav></header><main></main>
			<script>
				const nav = document.querySelector('nav'), menu = document.querySelector('aside');
				const tabs = [...nav.children];
				document.addEventListener('arm-overflow', () => window.addEventListener('resize', () => {
					for (const tab of tabs) menu.append(tab);
					nav.hidden = true;
				}));
			</script>` );
		// The tabs are boxes: text is smoothed differently in the two rasters.
		const viewport = PNG.sync.read( await captureViewportScreenshot( page ) );
		// Arm after the initial compositor frame so navigation's resize events do not collapse the fixture.
		await page.evaluate( () => document.dispatchEvent( new Event( 'arm-overflow' ) ) );
		const full = PNG.sync.read( await captureFullPageScreenshot( page, [], true ) );
		expect( full.height ).toBe( 1020 );
		expect( full.data.subarray( 0, viewport.data.length ).equals( viewport.data ) ).toBe( true );
		expect( await page.locator( 'nav span' ).count() ).toBe( 2 );
		await page.evaluate( () => window.dispatchEvent( new Event( 'resize' ) ) );
		expect( await page.locator( 'aside span' ).allTextContents() ).toEqual( [ 'HOME', 'ABOUT' ] );
	}, 30_000 );
	it( 'paints <noscript> in the full-page frame only when the page itself runs without scripts', async ({ newPage }) => {
		// A width query re-evaluated while CDP lays the page out beyond the viewport
		// restyles the document with scripting disabled for the frame.
		const html = `<style>@media (min-width:300px){.wide{max-width:300px}}
			body{margin:0;background:rgb(11,22,33)}noscript{display:block;height:100px;background:rgb(200,40,90)}main{height:2000px}</style>
			<body><noscript>Enable scripting to continue.</noscript><main class="wide">Neutral content</main></body>`;
		const topPixel = ( raster: PNG ) => [ ...raster.data.subarray( ( 50 * 400 + 200 ) * 4, ( 50 * 400 + 200 ) * 4 + 4 ) ];
		const scripted = await newPage( { viewport: { width: 400, height: 300 } } );
		await scripted.setContent( html );
		expect( topPixel( PNG.sync.read( await captureFullPageScreenshot( scripted ) ) ) ).toEqual( [ 11, 22, 33, 255 ] );
		// The live page keeps its scripted rendering after the raster.
		expect( await scripted.evaluate( () => [ document.querySelector( 'noscript' )!.style.cssText, document.querySelector( 'noscript' )!.getClientRects().length ] ) ).toEqual( [ '', 0 ] );
		const scriptless = await newPage( { viewport: { width: 400, height: 300 }, javaScriptEnabled: false } );
		await scriptless.setContent( html );
		expect( topPixel( PNG.sync.read( await captureFullPageScreenshot( scriptless ) ) ) ).toEqual( [ 200, 40, 90, 255 ] );
	}, 30_000 );
	it( 'keeps a transitioned header at rest while the full-page frame crosses a width query', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `<style>body{margin:0}header{height:20px;background:rgb(200,40,90)}
			@media (min-width:992px){header{height:60px;transition:height 10s}}main{height:4000px}</style><header></header><main></main>` );
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( [ ...raster.data.subarray( 50 * 1440 * 4, 50 * 1440 * 4 + 4 ) ] ).toEqual( [ 200, 40, 90, 255 ] );
		expect( await page.evaluate( () => ( { height: document.querySelector( 'header' )!.offsetHeight,
			duration: getComputedStyle( document.querySelector( 'header' )! ).transitionDuration, sheets: document.adoptedStyleSheets.length } ) ) )
			.toEqual( { height: 60, duration: '10s', sheets: 0 } );
	}, 30_000 );
	it( 'keeps an ended entrance animation at its end while the full-page frame crosses a width query', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `<style>body{margin:0}main{height:4000px}@keyframes in{0%,72%{opacity:0}}
			header,div::before{display:block;content:"";height:60px;background:rgb(200,40,90);animation:in .2s}@media (max-width:991px){header,div{display:none}}</style><header></header><div></div><main></main>` );
		await page.waitForTimeout( 500 );
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		for ( const y of [ 30, 90 ] ) expect( [ ...raster.data.subarray( y * 1440 * 4, y * 1440 * 4 + 3 ) ] ).toEqual( [ 200, 40, 90 ] );
		expect( await page.evaluate( () => [ getComputedStyle( document.querySelector( 'header' )! ).animationDelay, document.querySelector( 'header' )!.attributes.length ] ) ).toEqual( [ '0s', 0 ] );
	}, 30_000 );
	it( 'keeps the declared desktop screen in the full-page frame and after it', async ({ newContext }) => {
		const page = await ( await newContext( { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 } ) ).newPage();
		await page.setContent( '<style>body{margin:0;height:3000px;background:rgb(20,90,40)}@media(max-device-height:768px){body{background:rgb(200,40,90)}}</style>' );
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( [ raster.width, raster.height, ...raster.data.subarray( 0, 3 ) ] ).toEqual( [ 1440, 3000, 20, 90, 40 ] );
		expect( await page.evaluate( () => [ innerWidth, innerHeight, screen.width, screen.height, devicePixelRatio ] ) ).toEqual( [ 1440, 900, 1440, 900, 2 ] );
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
	it( 'keeps a shared-file w-descriptor image at its visitor size when a density probe cannot decode', async ({ newPage }) => {
		const file = new PNG( { width: 224, height: 50 } );
		for ( let i = 0; i < file.data.length; i += 4 ) file.data.set( [ 200, 40, 90, 255 ], i );
		// Blogger's header logo: src plus w candidates that are all the same 224px
		// file. The 800w candidate paints it at density 800/width: about 109px at
		// 390 (DPR 3, density above 1) and 403px at 1440 (DPR 1, density below 1,
		// where src is an implicit 1x candidate that must not win).
		const srcset = 'http://fixture.test/logo.png?w=120 120w, http://fixture.test/logo.png?w=480 480w, http://fixture.test/logo.png?w=800 800w';
		for ( const [ width, deviceScaleFactor ] of [ [ 390, 3 ], [ 1440, 1 ] ] as const ) {
			const page = await newPage( { viewport: { width, height: 300 }, deviceScaleFactor } );
			const requests: string[] = [];
			await page.route( 'http://fixture.test/**', route => {
				if ( new URL( route.request().url() ).pathname === '/' ) return route.fulfill( { contentType: 'text/html', body: `<style>body{margin:0;background:#fff}img{display:block}main{height:2000px}</style><img src="http://fixture.test/logo.png?s=224" srcset="${ srcset }"><main></main>` } );
				requests.push( route.request().url() );
				return route.fulfill( { contentType: 'image/png', body: PNG.sync.write( file ) } );
			} );
			await page.goto( 'http://fixture.test/' );
			await page.evaluate( () => document.images[ 0 ]!.decode() );
			const box = await page.evaluate( () => document.images[ 0 ]!.getBoundingClientRect().width );
			expect( box ).toBeCloseTo( 224 * width / 800, 0 );
			// A second image the probe would load never decodes (in reference capture
			// its uncached re-request goes back to the source); density must not need it.
			await page.evaluate( () => {
				const Native = window.Image;
				window.Image = function () {
					const image = new Native();
					image.decode = () => Promise.reject( new Error( 'probe blocked' ) );
					return image;
				} as unknown as typeof Image;
			} );
			requests.length = 0;
			const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
			const row = 10 * Math.round( raster.width / width );
			let painted = 0;
			for ( let x = 0; x < raster.width; x++ ) if ( raster.data[ ( row * raster.width + x ) * 4 + 1 ]! < 128 ) painted++;
			expect( Math.abs( painted * width / raster.width - box ) ).toBeLessThanOrEqual( 2 );
			// Routing bypasses the HTTP cache, so pinning and restoring each reload
			// the selected candidate; the density itself costs no request.
			expect( requests.length ).toBeLessThanOrEqual( 2 );
			expect( await page.evaluate( () => [ document.images[ 0 ]!.getAttribute( 'src' ), document.images[ 0 ]!.getAttribute( 'srcset' ) ] ) ).toEqual( [ 'http://fixture.test/logo.png?s=224', srcset ] );
		}
	}, 30_000 );
	it.each( [ 1, 2 ] )( 'paints responsive images a site hides while they have no src (device ratio %i)', async deviceScaleFactor => {
		// Wix ships `img:not([src])` as its not-yet-loaded state.
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage( { viewport: { width: 200, height: 100 }, deviceScaleFactor } );
			const solid = ( size: number, color: number[] ) => {
				const png = new PNG( { width: size, height: size } );
				for ( let i = 0; i < size * size; i++ ) png.data.set( [ ...color, 255 ], i * 4 );
				return PNG.sync.write( png );
			};
			const small = solid( 40, [ 0, 0, 255 ] ), large = solid( 80, [ 0, 0, 255 ] );
			await page.route( '**/*', route => {
				const path = new URL( route.request().url() ).pathname;
				if ( path === '/' ) return route.fulfill( { contentType: 'text/html', body: '<!doctype html><style>body{margin:0;background:#fff}img{display:block}img:not([src]){visibility:hidden}main{height:400px}</style><img src="/small.png" srcset="/small.png 1x, /large.png 2x"><main></main>' } );
				return route.fulfill( { contentType: 'image/png', body: path === '/large.png' ? large : small } );
			} );
			await page.goto( 'http://fixture.test/' );
			const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
			const at = ( x: number, y: number ) => [ ...raster.data.subarray( ( y * raster.width + x ) * 4, ( y * raster.width + x ) * 4 + 3 ) ];
			expect( [ raster.width, raster.height ] ).toEqual( [ 200, 440 ] );
			expect( [ at( 2, 2 ), at( 37, 37 ), at( 43, 20 ), at( 20, 43 ) ] ).toEqual( [ [ 0, 0, 255 ], [ 0, 0, 255 ], [ 255, 255, 255 ], [ 255, 255, 255 ] ] );
			expect( await page.evaluate( () => [ 'src', 'srcset', 'sizes' ].map( name => document.images[ 0 ]!.getAttribute( name ) ) ) ).toEqual( [ '/small.png', '/small.png 1x, /large.png 2x', null ] );
		} finally { await browser.close(); }
	}, 30_000 );
	it( 'keeps an image another host refused broken while the full-page frame resizes', async ({ serve, newPage }) => {
		// Answers the page's own request at once and holds any later one.
		let requests = 0;
		const photos = await serve( ( _request, response ) => { setTimeout( () => { response.writeHead( 403, { 'content-type': 'image/jpeg' } ); response.end( 'Refused' ); }, requests++ ? 1_000 : 0 ); } );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( `<!doctype html><body style="margin:0;background:#123"><img alt="Spread" width="678" height="508" style="background:#fff" sizes="(max-width:678px) 100vw, 678px" srcset="${ photos.origin }/wide.jpg 678w, ${ photos.origin }/tiny.jpg 66w" src="${ photos.origin }/wide.jpg"><p style="height:1500px">Text</p>` );
		} );
		const page = await newPage( { viewport: { width: 768, height: 600 } } );
		await page.goto( origin );
		const srcset = await page.locator( 'img' ).getAttribute( 'srcset' );
		// Chromium lays the page out at another size on its way to the frame. Whether
		// that layout reaches the images is a race, so make it.
		const context = page.context(), open = context.newCDPSession.bind( context );
		context.newCDPSession = async target => {
			const session = await open( target ), send = session.send.bind( session ) as ( method: string, params?: object ) => Promise< never >;
			let metrics: object | undefined;
			session.send = ( async ( method: string, params?: object ) => {
				if ( method === 'Emulation.setDeviceMetricsOverride' ) metrics = params;
				if ( method === 'Page.captureScreenshot' ) for ( const size of [ { width: 60 }, {} ] ) {
					await send( 'Emulation.setDeviceMetricsOverride', { ...metrics, ...size } );
					await new Promise( resolve => setTimeout( resolve, 100 ) );
				}
				return send( method, params );
			} ) as typeof session.send;
			return session;
		};
		const { png } = await captureFullPageRaster( page );
		const { data, width } = PNG.sync.read( png );
		// Inside the box the working picture would take, below the broken one.
		expect( [ ...data.subarray( ( 300 * width + 300 ) * 4, ( 300 * width + 300 ) * 4 + 3 ) ] ).toEqual( [ 17, 34, 51 ] );
		expect( await page.locator( 'img' ).getAttribute( 'srcset' ) ).toBe( srcset );
	} );
	it( 'undoes a pin whose reload fails instead of rastering a broken image', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 300 }, deviceScaleFactor: 3 } );
		const file = new PNG( { width: 224, height: 50 } );
		for ( let i = 0; i < file.data.length; i += 4 ) file.data.set( [ 200, 40, 90, 255 ], i );
		let pinnedReloads = 0;
		await page.route( 'http://fixture.test/**', route => {
			if ( new URL( route.request().url() ).pathname === '/' ) return route.fulfill( { contentType: 'text/html', body: '<style>body{margin:0;background:#fff}img{display:block}</style><img srcset="http://fixture.test/logo.png?w=800 800w">' } );
			// The first reload (the pin's) fails; the restore's reload succeeds.
			if ( pinnedReloads++ === 1 ) return route.abort( 'connectionreset' );
			return route.fulfill( { contentType: 'image/png', body: PNG.sync.write( file ) } );
		} );
		await page.goto( 'http://fixture.test/' );
		await page.evaluate( () => document.images[ 0 ]!.decode() );
		const raster = PNG.sync.read( await captureFullPageScreenshot( page ) );
		const row = 10 * Math.round( raster.width / 390 );
		let painted = 0;
		for ( let x = 0; x < raster.width; x++ ) if ( raster.data[ ( row * raster.width + x ) * 4 + 1 ]! < 128 ) painted++;
		expect( Math.abs( painted * 390 / raster.width - 224 * 390 / 800 ) ).toBeLessThanOrEqual( 2 );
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
	it( 'keeps a scrolled carousel on its slide in the full-page frame and after it', async ({ newContext }) => {
		// Slides sized by the page, as a copied slider has them: red, then blue.
		for ( const [ mobile, slide, box ] of [ [ false, '50%', '' ], [ true, '100%', '' ], [ false, '50vw', '' ], [ false, '50%', 'scroll-snap-type:x mandatory' ], [ false, '50%', 'direction:rtl' ] ] as const ) {
			const width = mobile ? 390 : 768;
			const context = await newContext( { viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile } );
			const page = await context.newPage();
			await page.setContent( `<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}main{height:2000px}.view{overflow:hidden;${ box }}
				.track{display:grid;grid-auto-flow:column;grid-auto-columns:${ slide }}.track>*{height:100px;background:blue;scroll-snap-align:start}.track>:first-child{background:red}</style>
				<div class="view"><div class="track">${ '<p style="margin:0"></p>'.repeat( 5 ) }</div></div><main></main>` );
			const offset = () => page.evaluate( () => document.querySelector( '.view' )!.scrollLeft );
			await page.evaluate( () => { const view = document.querySelector( '.view' )!; view.scrollLeft = document.querySelector<HTMLElement>( '.track>*' )!.offsetWidth * ( getComputedStyle( view ).direction === 'rtl' ? -1 : 1 ); } );
			const before = await offset(), markup = await page.content();
			expect( before ).not.toBe( 0 );
			const raster = PNG.sync.read( await captureFullPageScreenshot( page, [], mobile ) );
			const label = `${ width } ${ slide } ${ box }`;
			for ( const x of [ 10, width - 10 ] ) expect( [ ...raster.data.subarray( ( 50 * width + x ) * 4, ( 50 * width + x ) * 4 + 3 ) ], label ).toEqual( [ 0, 0, 255 ] );
			expect( await offset(), label ).toBe( before );
			expect( await page.content() ).toBe( markup );
			await context.close();
		}
	}, 30_000 );
	// Chromium stops rendering another site's frame outside the viewport, and the
	// raster starts at 1x1px. Which rasters lose the frame is a race, so ask where
	// the frame is at that size.
	it( 'keeps an embedded frame inside the 1x1px viewport a beyond-viewport raster starts at', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.route( 'http://embed.test/', route => route.fulfill( { contentType: 'text/html', body: '<body style="margin:0;background:blue">' } ) );
		await page.setContent( `<body style="margin:0"><div style="transform:translate(300px,80px);overflow:hidden;will-change:transform">
			<iframe src="http://embed.test/" style="border:0;width:600px;height:400px"></iframe></div>` );
		const markup = await page.content();
		const frameAt = () => page.evaluate( () => { const { x, y } = document.querySelector( 'iframe' )!.getBoundingClientRect(); return [ innerWidth, x, y ]; } );
		const context = page.context();
		const open = context.newCDPSession.bind( context );
		let atStart: number[] | undefined;
		context.newCDPSession = async target => {
			const session = await open( target );
			const send = session.send.bind( session ) as ( method: string, params?: object ) => Promise<unknown>;
			session.send = ( async ( method: string, params?: { width?: number } ) => {
				const result = await send( method, params );
				if ( method === 'Emulation.setDeviceMetricsOverride' ) {
					await send( method, { ...params, width: 1, height: 1 } );
					atStart = await frameAt();
					await send( method, params );
				}
				return result;
			} ) as typeof session.send;
			return session;
		};
		const full = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( atStart ).toEqual( [ 1, 0, 0 ] );
		expect( [ ...full.data.subarray( ( 200 * 1440 + 400 ) * 4, ( 200 * 1440 + 400 ) * 4 + 3 ) ] ).toEqual( [ 0, 0, 255 ] );
		expect( await frameAt() ).toEqual( [ 1440, 300, 80 ] );
		expect( await page.content() ).toBe( markup );
	}, 30_000 );
	it( 'paints a composited section from its final layout, however the page reached it', async ({ newContext }) => {
		const lines = [ 10.1, 40.35, 70.6, 100.86, 130.99 ].map( top => `<p style="top:${ top }px">Neutral line</p>` ).join( '' );
		const frames = async ( loadedAt: number, settledAt: number, firstLine = 10.1 ) => {
			const context = await newContext( { viewport: { width: 768, height: 900 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } );
			const page = await context.newPage();
			await page.setContent( `<!doctype html><meta name="viewport" content="width=320"><style>body{margin:0;font:16px/22px Arial}header{height:${ loadedAt }px}
				section{position:relative;height:1500px;transform:translateZ(0)}p{margin:0;position:absolute;left:20px}</style><header></header><section>${ lines }</section>` );
			await captureViewportScreenshot( page );
			await page.evaluate( ( { height, top } ) => {
				document.querySelector( 'header' )!.style.height = `${ height }px`;
				document.querySelector( 'p' )!.style.top = `${ top }px`;
			}, { height: settledAt, top: firstLine } );
			const evidence = { viewport: await captureViewportScreenshot( page ), full: ( await captureFullPageRaster( page, [], true, 3 ) ).png };
			expect( await page.evaluate( () => [ document.adoptedStyleSheets.length, getComputedStyle( document.querySelector( 'p' )! ).paintOrder ] ) ).toEqual( [ 0, 'normal' ] );
			return evidence;
		};
		const direct = await frames( 50.56, 50.56 );
		const moved = await frames( 50.9, 50.56 );
		expect( { viewport: moved.viewport.equals( direct.viewport ), full: moved.full.equals( direct.full ) } ).toEqual( { viewport: true, full: true } );
		// One line really placed a pixel lower is still a different frame.
		const lower = await frames( 50.9, 50.56, 11.1 );
		expect( { viewport: lower.viewport.equals( direct.viewport ), full: lower.full.equals( direct.full ) } ).toEqual( { viewport: false, full: false } );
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
