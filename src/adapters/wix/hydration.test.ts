import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { boxTreePath, type BoxTree } from '../../lib/screenshot/box-tree.js';
import { captureScreenshots } from '../../lib/screenshot/screenshotter.js';
import { capture } from './capture.js';
import { waitForWixHydration } from './hydration.js';
import { loadWixPlaceholderImages } from './image-geometry.js';

const header = ( link: string, hydrated: boolean ) => `<header id="SITE_HEADER"><nav id="menu"${ hydrated ? '' : ' data-prehydration=""' }>`
	+ `<ul><li><a href="/">Home</a></li><li><a href="/${ link }">${ link }</a></li></ul>`
	+ `<button aria-hidden="true" tabindex="-1" style="display:${ hydrated ? 'block' : 'none' }">&gt;</button></nav></header>`;

const content = ( name: string ) => `<main><h1>${ name }</h1><p>${ `The ${ name } page has its own text. `.repeat( 12 ) }</p></main>`;

// Hydration replaces the server-rendered tree, as a client re-render does. The
// slow route's runtime arrives well after the document has settled.
const route = ( { name, link = 'about', delayMs = 0 }: { name: string; link?: string; delayMs?: number } ) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${ name }</title></head>
<body><div id="SITE_CONTAINER"><div id="app">${ header( link, false ) }${ content( name ) }</div></div>
<script>addEventListener('load',()=>setTimeout(()=>{
	document.getElementById('SITE_CONTAINER').innerHTML=${ JSON.stringify( `<div id="app">${ header( link, true ) }${ content( name ) }</div>` ) };
},${ delayMs }));</script></body></html>`;

describe( 'Wix hydration', () => {
	it( 'waits for the marker to clear and the effects after it, and not at all without a marker', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( `<nav data-prehydration=""></nav><script>setTimeout(()=>{
			const nav=document.querySelector('nav');nav.removeAttribute('data-prehydration');
			setTimeout(()=>nav.setAttribute('data-arrow','shown'),250);
		},300)</script>` );
		expect( await waitForWixHydration( page, 5_000 ) ).toBe( 'hydrated' );
		expect( await page.locator( 'nav' ).getAttribute( 'data-arrow' ) ).toBe( 'shown' );
		expect( await waitForWixHydration( page, 5_000 ) ).toBe( 'ready' );
	} );

	// A phone document has no marker, and its sections hydrate after the root.
	it( 'waits for React to take over a page without the marker, and for its sections', async ( { newPage } ) => {
		const page = await newPage();
		const store = ( script: string ) => `<script type="application/json" id="wix-viewer-model">{}</script>
			<div id="SITE_CONTAINER"><div><!--$--><nav><a href="/"></a></nav><!--/$--></div></div><script>${ script }</script>`;
		await page.setContent( store( `setTimeout(()=>{
			document.getElementById('SITE_CONTAINER').__reactContainer$a1={};
			setTimeout(()=>{document.querySelector('nav').__reactFiber$a1={};
				setTimeout(()=>{document.querySelector('a').textContent='Back to Home'},400)},400);
		},300)` ) );
		expect( await waitForWixHydration( page, 5_000 ) ).toBe( 'hydrated' );
		expect( await page.locator( 'a' ).textContent() ).toBe( 'Back to Home' );
		await page.setContent( store( '' ) );
		expect( await waitForWixHydration( page, 300 ) ).toBe( 'pending' );
	} );

	it( 'loads a page again when it did not hydrate the first time', async ( { serve } ) => {
		let loads = 0;
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			// The runtime does not arrive for the device check and the first capture.
			const runtime = ++loads <= 2 ? '' : `<script>document.getElementById('SITE_CONTAINER').__reactContainer$a1={};document.querySelector('nav a').textContent='Back to Home'</script>`;
			response.end( `<!doctype html><html><head><meta charset="utf-8"><title>Mug</title></head><body><script type="application/json" id="wix-viewer-model">{}</script>
				<div id="SITE_CONTAINER"><div><nav><a href="/"></a></nav>${ content( 'mug' ) }</div></div>${ runtime }</body></html>` );
		} );
		mkdirSync( '.tmp-test', { recursive: true } );
		const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/wix-hydration-' ) );
		try {
			const url = origin + '/mug';
			const result = await captureScreenshots( {
				urls: [ url ], outputDir, concurrency: 1, settleMs: 0, learnFluid: false, captureImages: false,
				viewports: [ { id: 'mobile', width: 390, height: 844 } ], prepareCapture: capture.prepare,
			} );
			expect( result.failed ).toBe( 0 );
			const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
			expect( readFileSync( join( outputDir, entries[ url ].mobileHtml ), 'utf8' ) ).toContain( 'Back to Home' );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 120_000 );

	it( 'shows an image still holding its blurred placeholder to the runtime', async ( { newPage } ) => {
		const page = await newPage();
		const media = 'https://static.wixstatic.com/media/a1b2c3_photo.jpg/v1/fill';
		await page.route( 'https://static.wixstatic.com/**', ( request ) => request.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' } ) );
		await page.setContent( `<div style="height:4000px"></div><wow-image><img width="200" height="100" src="${ media }/w_49,h_27,al_c,q_80,blur_2,enc_avif,quality_auto/a1b2c3_photo.jpg"></wow-image>
			<script>new IntersectionObserver(([entry])=>{if(entry.isIntersecting)setTimeout(()=>{entry.target.src=${ JSON.stringify( `${ media }/w_700,h_391,al_c,q_85,enc_avif,quality_auto/a1b2c3_photo.jpg` ) }},300)}).observe(document.querySelector('img'))</script>` );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 1 );
		expect( await page.locator( 'img' ).getAttribute( 'src' ) ).toContain( 'w_700,h_391' );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 0 );
	} );

	it( 'shows an image without a source to the runtime', async ( { newPage } ) => {
		const page = await newPage();
		const file = 'https://static.wixstatic.com/media/a1b2c3_cover.jpg/v1/fill/w_640,h_426,al_c,q_85,enc_avif,quality_auto/a1b2c3_cover.jpg';
		await page.route( 'https://static.wixstatic.com/**', ( request ) => request.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' } ) );
		await page.setContent( `<div style="height:4000px"></div><wow-image><img alt="Cover" style="visibility:hidden"></wow-image>
			<script>new IntersectionObserver(([entry])=>{if(entry.isIntersecting)setTimeout(()=>{entry.target.src=${ JSON.stringify( file ) };entry.target.style.visibility=''},300)}).observe(document.querySelector('img'))</script>` );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 1 );
		expect( await page.locator( 'img' ).getAttribute( 'src' ) ).toBe( file );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 0 );
	} );

	it( 'shows an image still at the size the server guessed to the runtime', async ( { newPage } ) => {
		const page = await newPage();
		const file = ( size: string ) => `https://static.wixstatic.com/media/a1b2c3_photo.jpg/v1/fill/${ size },fp_0.50_0.50,q_85,enc_auto/a1b2c3_photo.jpg`;
		await page.route( 'https://static.wixstatic.com/**', ( request ) => request.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' } ) );
		const image = ( id: string, width: number ) => `<wow-image style="display:block;width:280px;height:185px;overflow:hidden"><img id="${ id }" src="${ file( 'w_600,h_395' ) }"
			srcset="${ file( 'w_600,h_395' ) } 1x, ${ file( 'w_1200,h_790' ) } 2x" style="width:${ width }px;max-width:100%;height:185px"></wow-image>`;
		await page.setContent( `<div style="height:4000px"></div>${ image( 'misfit', 600 ) }${ image( 'fits', 280 ) }
			<script>new IntersectionObserver(([entry])=>{if(!entry.isIntersecting)return;const image=entry.target;
				setTimeout(()=>{image.style.width='280px';setTimeout(()=>{image.src=image.srcset=${ JSON.stringify( file( 'w_560,h_370' ) ) }},250)},200);
			}).observe(document.getElementById('misfit'))</script>` );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 1 );
		expect( await page.locator( '#misfit' ).getAttribute( 'srcset' ) ).toBe( file( 'w_560,h_370' ) );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 0 );
	} );

	it( 'leaves the slider around a placeholder image where it was', async ( { newPage } ) => {
		const page = await newPage();
		const media = 'https://static.wixstatic.com/media/a1b2c3_photo.jpg/v1/fill';
		await page.route( 'https://static.wixstatic.com/**', ( request ) => request.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' } ) );
		await page.setContent( `<div style="height:3000px"></div><div id="track" style="display:flex;width:300px;overflow-x:auto;scroll-behavior:smooth"><div style="flex:none;width:900px"></div>
			<wow-image style="flex:none"><img width="200" height="100" src="${ media }/w_49,h_27,al_c,q_80,blur_2,enc_avif,quality_auto/a1b2c3_photo.jpg"></wow-image></div>
			<script>const track=document.getElementById('track');track.scrollTo({left:40,behavior:'instant'});
			new IntersectionObserver(([entry])=>{if(entry.isIntersecting){window.shownAt=track.scrollLeft;setTimeout(()=>{entry.target.src=${ JSON.stringify( `${ media }/w_700,h_391,al_c,q_85,enc_avif,quality_auto/a1b2c3_photo.jpg` ) }},100)}}).observe(document.querySelector('img'))</script>` );
		expect( await loadWixPlaceholderImages( page ) ).toBe( 1 );
		expect( await page.locator( 'img' ).getAttribute( 'src' ) ).toContain( 'w_700,h_391' );
		expect( await page.evaluate( () => ( window as unknown as { shownAt: number } ).shownAt ) ).toBeGreaterThan( 40 );
		expect( await page.locator( '#track' ).evaluate( ( track ) => track.scrollLeft ) ).toBe( 40 );
	} );

	it( 'stops at the bound on a page that never hydrates', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( '<nav data-prehydration=""></nav>' );
		const started = Date.now();
		expect( await waitForWixHydration( page, 300 ) ).toBe( 'pending' );
		expect( Date.now() - started ).toBeLessThan( 3_000 );
	} );

	// Three phone routes with Chromium.
	it( 'captures a late-hydrating route like the others, and keeps a header that differs', async ( { serve } ) => {
		const { origin } = await serve( ( request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( route( { name: request.url!.slice( 1 ), ...( request.url === '/slow' ? { delayMs: 9_000 } : request.url === '/other' ? { link: 'contact' } : {} ) } ) );
		} );
		mkdirSync( '.tmp-test', { recursive: true } );
		const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/wix-hydration-' ) );
		try {
			const urls = [ '/fast', '/slow', '/other' ].map( path => origin + path );
			const result = await captureScreenshots( {
				urls, outputDir, concurrency: 1, settleMs: 0, learnFluid: false, captureImages: false,
				viewports: [ { id: 'mobile', width: 390, height: 844 } ], prepareCapture: capture.prepare,
			} );
			expect( result.failed ).toBe( 0 );
			const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
			const [ fast, slow, other ] = urls.map( url => {
				const path = entries[ url ].mobileHtml as string;
				const tree = JSON.parse( readFileSync( boxTreePath( outputDir, path ), 'utf8' ) ) as BoxTree;
				return { header: load( readFileSync( join( outputDir, path ), 'utf8' ) ).html( 'header' ), widths: Object.keys( tree.viewports ).sort(), rearranged: tree.rearranged_viewports };
			} );
			expect( fast!.widths.length ).toBeGreaterThan( 1 );
			expect( slow ).toEqual( fast );
			expect( slow!.rearranged ).toBeUndefined();
			expect( other!.header ).not.toBe( fast!.header );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 120_000 );
} );
