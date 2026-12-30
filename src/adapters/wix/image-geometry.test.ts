import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { learnAndApplyFluidGeometry } from '../../lib/screenshot/fluid-capture.js';
import { wixAdapter } from './index.js';
import { wixImageGeometry } from './image-geometry.js';

const info = ( displayMode: string, alignType = 'center' ) =>
	JSON.stringify( { containerId: 'comp-a', alignType, displayMode, targetWidth: 980, targetHeight: 715, imageData: { width: 3658, height: 1446, uri: 'a.jpg', displayMode } } );

describe( 'wixImageGeometry', () => {
	it( 'maps the display modes whose image fills its container', () => {
		expect( wixImageGeometry( info( 'fill' ) ) ).toEqual( { objectFit: 'cover', objectPosition: '50% 50%' } );
		expect( wixImageGeometry( info( 'fit', 'top_left' ) ) ).toEqual( { objectFit: 'contain', objectPosition: '0% 0%' } );
	} );

	it( 'declines modes, alignments and declarations it cannot prove', () => {
		expect( wixImageGeometry( info( 'tile' ) ) ).toBeNull();
		expect( wixImageGeometry( info( 'fill', 'custom' ) ) ).toBeNull();
		expect( wixImageGeometry( JSON.stringify( { alignType: 'center', displayMode: 'fill', imageData: { displayMode: 'fit' } } ) ) ).toBeNull();
		expect( wixImageGeometry( 'not json' ) ).toBeNull();
		expect( wixImageGeometry( null ) ).toBeNull();
	} );
} );

/**
 * The runtime as measured on a live Wix page: a `<wow-image>` host whose
 * resize observer writes its box onto the `<img>` in whole pixels, with the
 * fit and position its declaration stands for, until `unobserveResize()`.
 */
const page = ( displayMode: string ) => `<style>body{margin:0}section{width:100%}wow-image{display:block;width:100%;height:40vw}</style>
	<section id="comp-a"><wow-image id="img_comp-a" data-image-info='${ info( displayMode ) }'><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></wow-image></section>
	<script>
		const fit = { fill: 'cover', fit: 'contain', tile: 'none' };
		customElements.define( 'wow-image', class extends HTMLElement {
			connectedCallback() { this.observer = new ResizeObserver( () => this.reLayout() ); this.observer.observe( this ); this.reLayout(); }
			unobserveResize() { this.observer.disconnect(); }
			reLayout() {
				const box = this.getBoundingClientRect();
				const mode = JSON.parse( this.dataset.imageInfo ).displayMode;
				this.querySelector( 'img' ).setAttribute( 'style', 'width:' + Math.round( box.width ) + 'px;height:' + Math.round( box.height ) + 'px;object-fit:' + fit[ mode ] + ';object-position:50% 50%' );
			}
		} );
	</script>`;

describe( 'wix beforeFluid image geometry', () => {

	it( 'carries a declared fill image as container-relative CSS the width sweep has nothing to learn from', async ({ newPage }) => {
		const tab = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await tab.setContent( page( 'fill' ) );
			await tab.waitForFunction( () => document.querySelector( 'img' )?.style.width === `${ innerWidth }px` );
			await wixAdapter.liberation!.beforeFluid!( tab, { url: 'https://example.com/', viewport: 'desktop' } );
			const learned = await learnAndApplyFluidGeometry( tab, { settleMs: 10 } );
			expect( learned.sampledWidths ).toEqual( [] );
			expect( await tab.locator( 'img' ).getAttribute( 'style' ) ).toBe( 'width: 100%; height: 100%; object-fit: cover; object-position: 50% 50%;' );
			for ( const width of [ 390, 768, 1440 ] ) {
				await tab.setViewportSize( { width, height: 900 } );
				const [ image, host ] = await tab.evaluate( () => [ 'img', 'wow-image' ].map( selector => {
					const box = document.querySelector( selector )!.getBoundingClientRect();
					return [ box.x, box.y, box.width, box.height ];
				} ) );
				image!.forEach( ( value, index ) => expect( Math.abs( value - host![ index ]! ) ).toBeLessThanOrEqual( 1 ) );
			}
			expect( await tab.locator( 'img' ).getAttribute( 'style' ) ).toContain( 'width: 100%' );
		} finally {
			await tab.close();
		}
	}, 30_000 );

	it( 'carries a phone page background at the viewport height it follows, not the captured pixels', async ({ newPage }) => {
		// The page is taller than the screen; the runtime sizes the background to the viewport plus 80px.
		const html = `<!doctype html>${ page( 'fill' ) }`
			.replace( '<section id="comp-a">', '<main style="height:2300px"></main><section id="comp-a" data-media-height-override-type="viewport" style="position:absolute;top:0;height:2300px">' )
			.replace( 'height:40vw', 'height:100%' )
			.replace( 'Math.round( box.height )', '( document.documentElement.clientHeight + 80 )' );
		const tab = await newPage( { viewport: { width: 390, height: 660 } } );
		await tab.setContent( html );
		await tab.waitForFunction( () => document.querySelector( 'img' )?.style.height === '740px' );
		await wixAdapter.liberation!.beforeFluid!( tab, { url: 'https://example.com/', viewport: 'mobile' } );
		await learnAndApplyFluidGeometry( tab, { settleMs: 10 } );
		for ( const [ width, height ] of [ [ 390, 900 ], [ 768, 500 ], [ 390, 660 ] ] as const ) {
			await tab.setViewportSize( { width, height } );
			expect( await tab.locator( 'img' ).evaluate( image => [ image.clientWidth, image.clientHeight ] ) ).toEqual( [ width, height + 80 ] );
		}
	} );

	it( 'keeps the container-relative box when the runtime rewrites pixels from a timer queued before it', async ({ newPage }) => {
		const tab = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await tab.setContent( page( 'fill' ) );
			await tab.waitForFunction( () => document.querySelector( 'img' )?.style.width === `${ innerWidth }px` );
			// As measured live: each layout is written again 250ms after the last resize.
			await tab.evaluate( () => {
				const host = document.querySelector( 'wow-image' ) as HTMLElement & { reLayout(): void };
				setTimeout( () => { host.reLayout(); document.body.dataset.rewritten = ''; }, 250 );
			} );
			await wixAdapter.liberation!.beforeFluid!( tab, { url: 'https://example.com/', viewport: 'desktop' } );
			expect( await tab.evaluate( () => 'rewritten' in document.body.dataset ) ).toBe( false );
			await tab.waitForFunction( () => 'rewritten' in document.body.dataset );
			expect( await tab.locator( 'img' ).getAttribute( 'style' ) ).toBe( 'width: 100%; height: 100%; object-fit: cover; object-position: 50% 50%;' );
		} finally {
			await tab.close();
		}
	}, 30_000 );

	it( 'restores missing Wix image sources without changing hydrated images', async ({ newPage }) => {
		const tab = await newPage();
		try {
			await tab.setContent('<!doctype html><html><body><main><a href="/post/"><div><wow-image data-image-info="{&quot;displayMode&quot;:&quot;fill&quot;,&quot;targetWidth&quot;:450,&quot;targetHeight&quot;:253,&quot;imageData&quot;:{&quot;width&quot;:1200,&quot;height&quot;:750,&quot;uri&quot;:&quot;9820c7_ead8a9bee4d04fc7bd3ef3a50ff53949~mv2.png&quot;,&quot;displayMode&quot;:&quot;fill&quot;}}"><img alt="Thumb"></wow-image></div></a><wow-image data-image-info="{}"><img src="kept.png"></wow-image></main></body></html>');
			await wixAdapter.liberation!.beforeFluid!( tab, { url: 'https://example.com/', viewport: 'desktop' } );
			expect( await tab.locator( 'wow-image img' ).first().getAttribute( 'src' ) ).toMatch( /^https:\/\/static\.wixstatic\.com\/media\/9820c7_ead8a9bee4d04fc7bd3ef3a50ff53949~mv2\.png/ );
			expect( await tab.locator( 'wow-image img' ).first().getAttribute( 'width' ) ).toBe( '450' );
			expect( await tab.locator( 'wow-image img' ).nth( 1 ).getAttribute( 'src' ) ).toBe( 'kept.png' );
		} finally { await tab.close(); }
	}, 30_000 );

	it( 'replaces a slide still on its blurred placeholder with its declared source before serialization', async ({ newPage }) => {
		const tab = await newPage();
		try {
			const media = 'a1b2c3_0123456789abcdef0123456789abcdef~mv2.jpg';
			const blur = `https://static.wixstatic.com/media/${ media }/v1/fill/w_78,h_52,al_c,q_80,usm_0.66_1.00_0.01,blur_2,enc_avif,quality_auto/${ media }`;
			const sharp = `https://static.wixstatic.com/media/${ media }/v1/fill/w_1440,h_348,al_c,q_85,enc_avif,quality_auto/${ media }`;
			const declared = JSON.stringify( { containerId: 'comp-a', alignType: 'center', displayMode: 'fill', targetWidth: 1189, targetHeight: 348, isLQIP: true, imageData: { width: 6000, height: 4000, uri: media, displayMode: 'fill' } } ).replace( /"/g, '&quot;' );
			await tab.setContent( `<!doctype html><html><body><main><div data-blocks-engine-capture-captured-slide="1"><wow-image data-image-info="${ declared }"><img src="${ blur }" width="1189" height="348" alt="Slide"></wow-image></div><wow-image data-image-info="${ declared }"><img src="${ sharp }" alt="Hydrated"></wow-image><wow-image data-image-info="${ declared }" style="visibility: hidden"><picture><img src="${ blur }" alt="Hidden"></picture></wow-image></main></body></html>` );
			await wixAdapter.liberation!.beforeSerialize!( tab, { url: 'https://example.com/', viewport: 'desktop', serverHtml: '<html></html>' } );
			expect( await tab.locator( 'img[alt="Slide"]' ).getAttribute( 'src' ) ).toBe( `https://static.wixstatic.com/media/${ media }/v1/fill/w_1189,h_348,al_c,q_85,enc_avif,quality_auto/${ media }` );
			expect( await tab.locator( 'img[alt="Hidden"]' ).getAttribute( 'src' ) ).toBe( await tab.locator( 'img[alt="Slide"]' ).getAttribute( 'src' ) );
			expect( await tab.locator( 'img[alt="Hydrated"]' ).getAttribute( 'src' ) ).toBe( sharp );
			const original = 'data-blocks-engine-capture-original-src';
			expect( await tab.locator( 'img[alt="Slide"]' ).getAttribute( original ) ).toBe( `https://static.wixstatic.com/media/${ media }` );
			expect( await tab.locator( 'img[alt="Hydrated"]' ).getAttribute( original ) ).toBeNull();
		} finally { await tab.close(); }
	}, 30_000 );

	it( 'leaves an image whose declared mode is not provably container-relative to the sweep', async ({ newPage }) => {
		const tab = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await tab.setContent( page( 'tile' ) );
			await tab.waitForFunction( () => document.querySelector( 'img' )?.style.width === `${ innerWidth }px` );
			const before = await tab.locator( 'img' ).getAttribute( 'style' );
			await wixAdapter.liberation!.beforeFluid!( tab, { url: 'https://example.com/', viewport: 'desktop' } );
			expect( await tab.locator( 'img' ).getAttribute( 'style' ) ).toBe( before );
		} finally {
			await tab.close();
		}
	}, 30_000 );
} );

describe( 'serialized Wix image sources', () => {
	const media = 'a1b2c3_0123456789abcdef0123456789abcdef~mv2.jpg';
	const blur = `https://static.wixstatic.com/media/${ media }/v1/fill/w_147,h_82,al_c,q_80,usm_0.66_1.00_0.01,blur_2,enc_avif,quality_auto/${ media }`;
	const sharp = `https://static.wixstatic.com/media/${ media }/v1/fill/w_700,h_391,al_c,q_80,enc_avif,quality_auto/${ media }`;
	const attr = ( value: object ) => JSON.stringify( value ).replace( /"/g, '&quot;' );
	// A gallery widget re-rendered after the live normalization: its images are
	// back on their placeholders when the document is serialized.
	const remounted = attr( { displayMode: 'fit', isLQIP: true, encoding: 'AVIF', imageData: { width: 2752, height: 1536, uri: media, name: '', displayMode: 'fit' } } );
	const targeted = attr( { displayMode: 'fill', alignType: 'center', targetWidth: 700, targetHeight: 391, isLQIP: true, imageData: { width: 2752, height: 1536, uri: media, displayMode: 'fill' } } );
	const canonicalize = ( html: string ) => wixAdapter.liberation!.canonicalizeHtml!( html );

	it( 'points a declared image still on its blurred placeholder at its declared source', () => {
		const html = `<main><wow-image class="image" data-image-info="${ remounted }" data-has-ssr-src=""><img src="${ blur }" alt="Item" style="width: 700px; height: 391px; object-fit: contain;"></wow-image>`
			+ `<wow-image data-image-info="${ targeted }"><img src="${ blur.replace( /&/g, '&amp;' ) }" alt="Cover"></wow-image>`
			+ `<wow-image data-image-info="${ targeted }"><picture><img src="${ blur }" alt="Wrapped"></picture></wow-image></main>`;
		const out = canonicalize( html );
		expect( out ).not.toContain( 'blur_2' );
		expect( out ).toContain( `<picture><img src="https://static.wixstatic.com/media/${ media }/v1/fill/w_700,h_391,al_c,q_85,enc_avif,quality_auto/${ media }" data-blocks-engine-capture-original-src="https://static.wixstatic.com/media/${ media }" alt="Wrapped"></picture>` );
		expect( out ).toContain( `<img src="https://static.wixstatic.com/media/${ media }" alt="Item" style="width: 700px; height: 391px; object-fit: contain;">` );
		expect( out ).toContain( `<img src="https://static.wixstatic.com/media/${ media }/v1/fill/w_700,h_391,al_c,q_85,enc_avif,quality_auto/${ media }" data-blocks-engine-capture-original-src="https://static.wixstatic.com/media/${ media }" alt="Cover">` );
	} );

	// Wix's CSS blurs these until `data-load-done`, and the copy has no runtime to add it.
	it( 'reveals a stored image whose fade-in had not finished', () => {
		const host = ( image: string, blurred = ' data-animate-blur=""' ) => `<wow-image data-image-info="${ targeted }"${ blurred }>${ image }</wow-image>`;
		const out = canonicalize( `<main>${ host( `<img src="${ blur }" alt="Placeholder">` ) }${ host( `<picture><img src="${ sharp }" alt="Fading"></picture>` ) }</main>` );
		expect( out.match( /<img data-load-done=""/g ) ).toHaveLength( 2 );
		const settled = `<main>${ host( `<img src="${ sharp }" alt="Done" data-load-done="">` ) }${ host( `<img src="${ sharp }" alt="Plain">`, '' ) }</main>`;
		expect( canonicalize( settled ) ).toBe( settled );
	} );

	it( 'leaves hydrated, undeclared and unnamed images unchanged', () => {
		const unnamed = attr( { displayMode: 'fill', imageData: { width: 10, height: 10 } } );
		const html = `<main><wow-image data-image-info="${ remounted }"><img src="${ sharp }" alt="Hydrated"></wow-image>`
			+ `<div><img src="${ blur }" alt="Undeclared"></div>`
			+ `<wow-image data-image-info="${ unnamed }"><img src="${ blur }" alt="Unnamed"></wow-image></main>`;
		expect( canonicalize( html ) ).toBe( html );
	} );

	// A container background (`displayMode` on the host) is a centred cover of
	// the original that Wix re-crops per box. The crop served at 390 lacks the
	// sides a 768 box of another aspect shows, so it is replaced by the
	// original's whole frame (#2488).
	it( 'carries a background fill crop as the original\'s whole frame', () => {
		const background = attr( { containerId: 'comp-a', displayMode: 'fill', isSEOBot: false, imageData: { width: 1920, height: 1280, uri: media, name: 'hero.png', displayMode: 'fill', quality: {}, focalPoint: { x: 50, y: 50 } } } );
		const crop = ( width: number, height: number ) => `https://static.wixstatic.com/media/${ media }/v1/fill/w_${ width },h_${ height },fp_0.50_0.50,q_90,enc_auto/hero.png`;
		const host = ( src: string, style = 'object-fit: cover;width: 100%;height: 100%' ) =>
			`<wow-image id="bgImg_comp-a" data-image-info="${ background }"><img alt="hero" style="${ style }" src="${ src }" width="738" height="658"></wow-image>`;
		const out = canonicalize( `<main>${ host( crop( 738, 658 ) ) }</main>` );
		const frame = `https://static.wixstatic.com/media/${ media }/v1/fit/w_1920,h_1920,fp_0.50_0.50,q_90/hero.avif`;
		expect( out ).toBe( `<main><wow-image id="bgImg_comp-a" data-image-info="${ background }"><img alt="hero" style="object-fit: cover;width: 100%;height: 100%" src="${ frame }" data-blocks-engine-capture-fallback-src="${ crop( 738, 658 ) }"></wow-image></main>` );
		expect( canonicalize( out ) ).toBe( out );
		// Not a centred cover of the whole box: left as captured.
		const contained = `<main>${ host( crop( 738, 658 ), 'object-fit: contain;width: 100%;height: 100%' ) }</main>`;
		expect( canonicalize( contained ) ).toBe( contained );
		const offCentre = `<main>${ host( crop( 738, 658 ) ).replace( background, attr( { displayMode: 'fill', imageData: { width: 1920, height: 1280, uri: media, focalPoint: { x: 20, y: 50 } } } ) ) }</main>`;
		expect( canonicalize( offCentre ) ).toBe( offCentre );
	} );

	// The same background aligned to an edge: Wix crops from that edge at every
	// width, and the image's `object-position` names it.
	it( 'carries an aligned background fill crop as the original\'s whole frame', () => {
		const crop = ( token: string ) => `https://static.wixstatic.com/media/${ media }/v1/fill/w_1440,h_702,${ token },q_85,enc_avif,quality_auto/hero.jpg`;
		const page = ( alignType: string, position: string, token: string ) => {
			const background = attr( { containerId: 'comp-a', alignType, displayMode: 'fill', targetWidth: 980, targetHeight: 702, imageData: { width: 2615, height: 1549, uri: media, name: '', displayMode: 'fill' } } );
			return `<main><wow-image data-image-info="${ background }"><img alt="" style="width: 100%; height: 100%; object-fit: cover; object-position: ${ position };" src="${ crop( token ) }"></wow-image></main>`;
		};
		for ( const [ alignType, position, token ] of [ [ 'top', '50% 0%', 'al_t' ], [ 'top_left', '0% 0%', 'al_tl' ] ] as const ) {
			const out = canonicalize( page( alignType, position, token ) );
			expect( out ).toContain( `data-blocks-engine-capture-fallback-src="${ crop( token ) }"` );
			expect( out ).not.toContain( ` src="${ crop( token ) }"` );
			expect( out ).toContain( `object-position: ${ position };` );
		}
		// The position on the page is not the declared alignment, or the alignment is unknown: left as captured.
		for ( const html of [ page( 'top', '50% 50%', 'al_t' ), page( 'custom', '50% 0%', 'al_t' ) ] ) expect( canonicalize( html ) ).toBe( html );
	} );

	// A strip background sizes its image to the viewport (`height: max(455px,
	// 50vw)`) rather than to the host, so its box changes aspect with the width
	// just the same: 701x793 served at 390, 720x720 at 1440, 768x455 at 768.
	// Either crop covered again at 768 shows a band of a band (#2526).
	it( 'carries a viewport-sized background fill crop as the original\'s whole frame', () => {
		const background = attr( { containerId: 'comp-s', displayMode: 'fill', isSEOBot: false, imageData: { width: 1024, height: 793, uri: media, name: '', displayMode: 'fill', quality: {}, focalPoint: { x: 50, y: 50 } } } );
		const crop = `https://static.wixstatic.com/media/${ media }/v1/fill/w_701,h_793,fp_0.50_0.50,q_85,enc_auto/hero.jpg`;
		const host = ( height: string ) =>
			`<main><wow-image id="bgImg_comp-s" data-image-info="${ background }"><img alt="" style="object-fit: cover;width: 100%;height: ${ height }" src="${ crop }"></wow-image></main>`;
		const out = canonicalize( host( 'max(455px, 50vw)' ) );
		const frame = `https://static.wixstatic.com/media/${ media }/v1/fit/w_1920,h_1920,fp_0.50_0.50,q_85/hero.avif`;
		expect( out ).toBe( `<main><wow-image id="bgImg_comp-s" data-image-info="${ background }"><img alt="" style="object-fit: cover;width: 100%;height: max(455px, 50vw)" src="${ frame }" data-blocks-engine-capture-fallback-src="${ crop }"></wow-image></main>` );
		expect( canonicalize( out ) ).toBe( out );
		expect( canonicalize( host( '480px' ) ) ).toContain( `src="${ frame }"` );
		// A height that follows the image's own aspect would change with the file: left as captured.
		for ( const height of [ 'auto', 'fit-content', 'inherit' ] ) expect( canonicalize( host( height ) ) ).toBe( host( height ) );
	} );

	// A photo swapped into a template keeps the size of the picture it replaced,
	// so a `fill` of the declared size crops the file once more. A `fit` never
	// crops, whatever the declaration says.
	it( 'asks for the whole frame without relying on the declared size', () => {
		const frameOf = ( width: number, height: number ) => {
			const background = attr( { containerId: 'comp-a', alignType: 'center', displayMode: 'fill', imageData: { width, height, uri: media, name: '', displayMode: 'fill' } } );
			const out = canonicalize( `<main><wow-image data-image-info="${ background }"><img alt="" style="width: 100%; height: 100%; object-fit: cover; object-position: 50% 50%;" src="https://static.wixstatic.com/media/${ media }/v1/fill/w_1100,h_536,al_c,q_85,enc_avif,quality_auto/hero.jpg"></wow-image></main>` );
			return / src="[^"]*\/v1\/([^"]*)\/hero\.avif"/.exec( out )?.[ 1 ];
		};
		expect( frameOf( 1100, 702 ) ).toBe( 'fit/w_1920,h_1920,al_c,q_85' );
		// A portrait keeps its full width.
		expect( frameOf( 1100, 2304 ) ).toBe( 'fit/w_1920,h_4022,al_c,q_85' );
	} );

	// A responsive image component declares `fill` only on its image data and
	// takes its box from the component layout. The crop captured at 1440
	// (`w_324,h_361` of a square original) zoomed into the 390 and 768 boxes of
	// another aspect, where Wix serves another centred crop (#2488).
	it( 'carries a responsive image component\'s fill crop as the original\'s whole frame', () => {
		const component = attr( { alignType: 'center', containerId: 'comp-b', encoding: 'AVIF', imageData: { name: 'Group.png', uri: media, width: 2560, height: 2560, type: 'Builder.Image', displayMode: 'fill' } } );
		const crop = `https://static.wixstatic.com/media/${ media }/v1/fill/w_324,h_361,al_c,q_85,usm_0.66_1.00_0.01,enc_avif,quality_auto/Group%20A.png`;
		const host = ( attributes: string ) =>
			`<main><wow-image id="img-comp-b" data-image-info="${ component }"${ attributes } class="_wowImage"><picture><img role="presentation" alt="" style="object-fit: cover;width: 100%" src="${ crop }"></picture></wow-image></main>`;
		const out = canonicalize( host( ' data-is-responsive="true"' ) );
		const frame = `https://static.wixstatic.com/media/${ media }/v1/fit/w_1920,h_1920,al_c,q_85,usm_0.66_1.00_0.01/Group%20A.avif`;
		expect( out ).toContain( `<picture><img role="presentation" alt="" style="object-fit: cover;width: 100%" src="${ frame }" data-blocks-engine-capture-fallback-src="${ crop }"></picture>` );
		expect( canonicalize( out ) ).toBe( out );
		// Without the responsive component layout the box may follow the image: left as captured.
		const fixed = host( '' );
		expect( canonicalize( fixed ) ).toBe( fixed );
	} );
} );
