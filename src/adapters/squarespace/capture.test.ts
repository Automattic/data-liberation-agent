import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { learnAndApplyFluidGeometry } from '../../lib/screenshot/fluid-capture.js';
import { capture, squarespaceVideoPoster } from './capture.js';
import { squarespaceAdapter } from './index.js';
import { applySourceCleanup, cleanupPolicy, readSourceCleanup } from '../../lib/source-cleanup.js';

const TEMPLATE = 'https://video.squarespace-cdn.com/content/v1/lib-id/asset-id/{variant}';
const THUMBNAIL = 'https://video.squarespace-cdn.com/content/v1/lib-id/asset-id/thumbnail';

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Squarespace runtime error dialog', () => {
	it( 'removes the dialog a failed runtime request opens and records it, keeping the post and other dialogs (<1s)', async ({ newPage }) => {
		const page = await newPage();
		const dialog = '<div class="sqs-system-error"><p>This service is temporarily unavailable. Please try again later.</p><button>Reload Page</button></div><div class="dialog-screen-overlay sqs-system-error-overlay"></div>';
		await page.setContent( '<article>Get out there</article><div class="dialog-screen-overlay" id="newsletter">Subscribe</div>' );
		await applySourceCleanup( page, cleanupPolicy( squarespaceAdapter.liberation!.cleanupRules ) );
		await page.evaluate( html => { document.body.insertAdjacentHTML( 'beforeend', html ); }, dialog );
		const report = await readSourceCleanup( page );
		expect( await page.locator( '.sqs-system-error,.sqs-system-error-overlay' ).count() ).toBe( 0 );
		expect( await page.locator( 'article,#newsletter' ).allTextContents() ).toEqual( [ 'Get out there', 'Subscribe' ] );
		expect( report.records.map( record => record.rule ) ).toEqual( [ 'squarespace-system-error', 'squarespace-system-error' ] );
	} );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Squarespace header capture', () => {
	it( 'annotates runtime padding owned by the closed overlay menu', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent( '<div data-test="header-menu" style="padding-top:178px"></div><div style="padding-top:30px"></div>' );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( '[data-test="header-menu"]' ).getAttribute( 'data-blocks-engine-capture-fluid-ignore-padding' ) ).toBe( '' );
			expect( await page.locator( 'body > div:not([data-test])' ).getAttribute( 'data-blocks-engine-capture-fluid-ignore-padding' ) ).toBeNull();
		}
	}, 20_000 );

	it( 'keeps the top-of-page header visible when static tablet CSS hides it', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 768, height: 900 } } );
			await page.setContent( `<style>
				header { position:fixed; top:0; height:120px; }
				@media (min-width:768px) and (max-width:799px) { body #header { transform:translateY(-100%); } }
			</style><header id="header" data-test="header"><img alt="site logo" width="80" height="80"></header>` );
			expect( ( await page.locator( 'header' ).boundingBox() )?.y ).toBe( -120 );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( 'style[data-blocks-engine-capture-squarespace-header-style]' ).textContent() ).toContain( ':is(#data-blocks-engine-capture-squarespace-header-visible,header[data-test="header"]){transition:none!important;transform:none!important}' );
			expect( ( await page.locator( 'header' ).boundingBox() )?.y ).toBe( 0 );
		}
	}, 20_000 );

	it( 'normalizes the scroll-latched shrink class without resizing the capture viewport', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 768, height: 900 } } );
			await page.setContent( `<header data-test="header" class="bright-inverse header shrink"><img alt="site logo" width="80" height="80"></header><main><img id="hero" width="768" height="297" style="height:297px"></main><script>
				addEventListener('resize', () => { if ( innerWidth >= 1440 ) document.querySelector('#hero').style.height = '333px'; });
			</script>` );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			expect( await page.locator( 'header' ).getAttribute( 'class' ) ).toBe( 'bright-inverse header' );
			expect( ( await page.locator( '#hero' ).boundingBox() )?.height ).toBe( 297 );
		}
	}, 20_000 );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Squarespace autoplay galleries', () => {
	it( 'stops autoplay and returns to the first slide once the current one settles', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			// The gallery attribute contract the Squarespace runtime exposes:
			// autoplay advances on a timer; index changes are refused mid-motion.
			await page.setContent( `<script>
				const state = { autoplay: true, currentIndex: 3, inMotion: true };
				setTimeout( () => { state.inMotion = false; }, 300 );
				setInterval( () => { if ( state.autoplay ) state.currentIndex++; }, 100 );
				window.Y = { Squarespace: { GalleryManager: { _galleries: [ {
					get: name => state[ name ],
					set: ( name, value ) => { if ( name !== 'currentIndex' || ! state.inMotion ) state[ name ] = value; },
				} ] } } };
			</script>` );
			await capture.prepare!( page, { url: page.url(), viewport: 'desktop' } );
			await page.waitForTimeout( 300 );
			expect( await page.evaluate( () => [ 'autoplay', 'currentIndex' ].map( name => ( window as any ).Y.Squarespace.GalleryManager._galleries[ 0 ].get( name ) ) ) ).toEqual( [ false, 0 ] );
		}
	}, 20_000 );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Squarespace slideshow', () => {
	it( 'restates script-written caption and image geometry relative to its slide', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			// Inline px as the runtime writes them at 1440 (slide 576x288).
			await page.setContent( `<style>.slide,.content-fill{position:absolute;inset:0}.content-fill{overflow:hidden}.meta{position:absolute;bottom:0;overflow:auto}</style>
				<div class="sqs-gallery sqs-gallery-design-stacked" style="position:relative;width:40vw;height:20vw">
					<div class="slide sqs-active-slide">
						<a class="content-fill"><img data-image-dimensions="800x1000" width="800" height="1000" data-image-focal-point="0.5,0.5" style="position:relative;left:0px;top:-216px;width:576px;height:720px"></a>
						<div class="meta overflow" style="left:0px;width:576px;height:115.2px">${ 'caption '.repeat( 400 ) }</div>
					</div>
				</div>
				<div style="width:40vw"><div class="embed-block-wrapper" style="position:relative;padding-bottom:50%">
					<div class="sqs-video-overlay" style="position:absolute;inset:0;overflow:hidden"><img id="poster" data-image-dimensions="100x84" style="position:relative;left:0px;top:-197.92px;width:576px;height:483.84px"></div>
				</div></div>` );
			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
			// The runtime keeps replacing inline styles as slides cycle.
			await page.locator( 'img' ).first().evaluate( img => img.setAttribute( 'style', 'position:relative;left:0px;top:-216px;width:576px;height:720px' ) );
			await page.setContent( await page.content() );
			await page.setViewportSize( { width: 768, height: 900 } );
			// At 768 the slide is 307.2x153.6: the caption is 100% x 40% of it,
			// and the 4:5 image is cover-scaled to its width and centred, as the
			// loader would write it at 768 (top -115.2 = (153.6 - 384) / 2).
			expect( await page.locator( '.meta' ).boundingBox() ).toMatchObject( { width: 307.1875, height: 61.4375 } );
			const img = await page.locator( 'img' ).first().boundingBox();
			expect( img ).toMatchObject( { width: 307.1875 } );
			expect( img!.height ).toBeCloseTo( 384, 0 );
			expect( img!.y - 8 ).toBeCloseTo( -115.2, 0 );
			// The responsive sweep learns the loader's own `top` and outranks this rule.
			await page.addStyleTag( { content: 'img#learned{top:calc(10vw - 25vw)!important}' } );
			await page.locator( 'img' ).first().evaluate( img => { img.id = 'learned'; } );
			expect( ( await page.locator( '#learned' ).boundingBox() )!.y - 8 ).toBeCloseTo( -115.2, 0 );
			// A video poster in its aspect-locked embed wrapper follows the same fit.
			const wrapper = await page.locator( '.embed-block-wrapper' ).boundingBox();
			const poster = await page.locator( '#poster' ).boundingBox();
			expect( poster!.width ).toBeCloseTo( wrapper!.width, 0 );
			expect( poster!.y - wrapper!.y ).toBeCloseTo( ( wrapper!.height - poster!.height ) / 2, 0 );
		}
	}, 20_000 );
	it( 'keeps a slide that holds its height covered at phone width', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( `<style>body{margin:0}.slide,.content-fill{position:absolute;inset:0}.content-fill{overflow:hidden}</style>
			<div class="sqs-gallery sqs-gallery-design-stacked" style="position:relative;height:700px"><div class="slide sqs-active-slide">
				<a class="content-fill"><img data-image-dimensions="1280x853" data-image-focal-point="0.4126,0.5147" style="position:relative;left:0px;top:-143.9px;width:1440px;height:959.6px"></a>
			</div></div>` );
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
		await page.setContent( await page.content() );
		// 1440 covers the width. At 390 the 700px height is the covered axis.
		for ( const [ width, box ] of [ [ 1440, [ 0, -143.9, 1440, 959.6 ] ], [ 390, [ -238.4, 0, 1050.4, 700 ] ] ] as const ) {
			await page.setViewportSize( { width, height: 900 } );
			const image = ( await page.locator( 'img' ).boundingBox() )!;
			for ( const [ index, value ] of [ image.x, image.y, image.width, image.height ].entries() ) expect( Math.abs( value - box[ index ]! ), `${ width }px ${ index }` ).toBeLessThan( 0.6 );
		}
	}, 20_000 );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Squarespace banner', () => {
	it( 'keeps image text the script sizes from its width at the source size at every width', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const card = ( id: string, css: string ) => `<div id="${ id }" class="card" style="${ css }"><div class="wrapper"><div class="sqs-cdk-dynamic-text"><p>About</p></div></div></div>`;
		await page.setContent( `<style>body{margin:0}.card{width:32.5%}.wrapper{font-size:6vw}.sqs-cdk-dynamic-text{width:82%;font-size:max(.75rem,var(--sqs-dynamic-text-size,100%))}
			@media(max-width:700px){.card{width:90%}}</style>${ card( 'card', '' ) }${ card( 'shrunk', 'display:flex' ) }` );
		// The platform script's own arithmetic, run again after each resize.
		const size = () => page.evaluate( () => document.querySelectorAll< HTMLElement >( '.sqs-cdk-dynamic-text' ).forEach( text =>
			text.parentElement!.style.setProperty( '--sqs-dynamic-text-size', `${ Math.floor( text.offsetWidth / innerWidth * 1000 ) / 10 }%` ) ) );
		const font = () => page.locator( '#card p' ).evaluate( element => parseFloat( getComputedStyle( element ).fontSize ) );
		const source = new Map< number, number >();
		for ( const width of [ 390, 768, 1440 ] ) {
			await page.setViewportSize( { width, height: 900 } );
			await size();
			source.set( width, await font() );
		}
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
		for ( const [ width, expected ] of source ) {
			await page.setViewportSize( { width, height: 900 } );
			expect( Math.abs( await font() - expected ), `${ width }px` ).toBeLessThan( 0.15 );
		}
		// Text whose own width gives its parent a width cannot be measured from it.
		expect( await page.locator( '#shrunk .wrapper' ).evaluate( element => getComputedStyle( element ).containerType ) ).toBe( 'normal' );
	}, 20_000 );
	it( 'restates the script-written focal crop at widths where the other axis is covered', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const image = ( id: string, top: string ) => `<div class="banner"><figure class="content-fill"><img id="${ id }" data-image-dimensions="1280x853" data-image-focal-point="0.523936170212766,0.876"
			style="position:relative;left:0px;top:${ top };width:1440px;height:959.625px"></figure></div>`;
		await page.setContent( `<style>body{margin:0}.banner{position:relative;height:507px}@media(max-width:600px){.banner{height:449px}}
			.content-fill{position:absolute;inset:0;margin:0;overflow:hidden}</style>${ image( 'crop', '-452.625px' ) }${ image( 'other', '-100px' ) }` );
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );
		await page.setContent( await page.content() );
		// What the loader itself writes at each width on the live site.
		for ( const [ width, box ] of [ [ 1440, [ 0, -452.6, 1440 ] ], [ 768, [ 0, -4.8, 768 ] ], [ 390, [ -158, 0, 673.8 ] ] ] as const ) {
			await page.setViewportSize( { width, height: 900 } );
			const { x, y, width: rendered } = ( await page.locator( '#crop' ).boundingBox() )!;
			for ( const [ index, value ] of [ x, y, rendered ].entries() ) expect( value ).toBeCloseTo( box[ index ]!, 0 );
		}
		// An offset the loader's arithmetic does not explain stays as captured.
		expect( await page.locator( '#other' ).evaluate( img => [ ( img as HTMLElement ).offsetTop, img.clientWidth ] ) ).toEqual( [ -100, 1440 ] );
	}, 20_000 );
	it( 'keeps the restated crop when the loader refits to a passing banner height during the width sweep', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 844 } } );
		await page.setContent( `<style>body{margin:0}.banner{position:relative;height:449px}.content-fill{position:absolute;inset:0;margin:0;overflow:hidden}</style>
			<div class="banner"><figure class="content-fill"><img data-image-dimensions="1280x853" data-image-focal-point="0.5,0.5"></figure></div>
			<script>const load=frame=>{const w=Math.max(innerWidth,frame*1280/853),h=w*853/1280;
				document.querySelector('img').style.cssText='position:relative;width:'+w+'px;height:'+h+'px;left:'+(innerWidth-w)/2+'px;top:'+(frame-h)/2+'px'};
				addEventListener('resize',()=>load(194));load(449);</script>` );
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'mobile' } );
		await learnAndApplyFluidGeometry( page, { settleMs: 10 } );
		await page.setContent( ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' ) );
		for ( const [ width, box ] of [ [ 390, [ -141.9, 0 ] ], [ 768, [ 0, -31.4 ] ], [ 1440, [ 0, -255.3 ] ] ] as const ) {
			await page.setViewportSize( { width, height: 844 } );
			const { x, y } = ( await page.locator( 'img' ).boundingBox() )!;
			for ( const [ index, value ] of [ x, y ].entries() ) expect( Math.abs( value - box[ index ]! ), `${ width }px` ).toBeLessThan( 1 );
		}
	}, 60_000 );
} );

describe( 'squarespaceVideoPoster', () => {
	it( 'resolves the thumbnail rendition of a hosted video record', () => {
		expect( squarespaceVideoPoster( JSON.stringify( { alexandriaUrl: TEMPLATE } ) ) ).toBe( THUMBNAIL );
		// As serialized in an HTML attribute.
		expect( squarespaceVideoPoster( `{&quot;alexandriaUrl&quot;: &quot;${ TEMPLATE }&quot;}` ) ).toBe( THUMBNAIL );
	} );

	it( 'ignores anything that is not a Squarespace rendition template', () => {
		expect( squarespaceVideoPoster( '{}' ) ).toBeUndefined();
		expect( squarespaceVideoPoster( JSON.stringify( { alexandriaUrl: THUMBNAIL } ) ) ).toBeUndefined();
		expect(
			squarespaceVideoPoster( JSON.stringify( { alexandriaUrl: 'https://cdn.example.test/v/{variant}' } ) )
		).toBeUndefined();
	} );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Squarespace video capture', () => {
	it( 'gives a stream-backed hosted video its published poster', async ({ newPage }) => {

		{
			const page = await newPage();
			const config = JSON.stringify( { structuredContent: { alexandriaUrl: TEMPLATE } } ).replace( /"/g, '&quot;' );
			await page.route( 'https://squarespace-video.test/**', ( route ) =>
				route.fulfill( {
					contentType: 'text/html',
					body: `<div class="sqs-video-background-native" data-config-native-video="${ config }">
						<div><video id="streamed" muted autoplay loop></video></div>
						<div><video id="declared" data-poster="/own.jpg"></video></div>
					</div>
					<video id="unrelated"></video>`,
				} )
			);
			await page.goto( 'https://squarespace-video.test/' );
			await page.evaluate( () => {
				for ( const id of [ 'streamed', 'declared', 'unrelated' ] )
					( document.getElementById( id ) as HTMLVideoElement ).src = URL.createObjectURL( new MediaSource() );
			} );

			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );

			const posters = await page.evaluate( () =>
				[ ...document.querySelectorAll( 'video' ) ].map( ( video ) => [
					video.id,
					video.getAttribute( 'poster' ),
					[ ...video.attributes ].some( ( attribute ) => attribute.name.startsWith( 'data-blocks-engine-capture-' ) ),
				] )
			);
			expect( posters ).toEqual( [
				[ 'streamed', THUMBNAIL, false ],
				[ 'declared', null, false ],
				[ 'unrelated', null, false ],
			] );
		}
	}, 20_000 );
} );
