import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from '../../lib/screenshot/screenshotter.js';
import { capture } from './capture.js';
import { revealWixGalleryProducts } from './product-gallery.js';

const item = ( name: string ) => `<li data-hook="product-list-grid-item" style="height:700px"><div class="card shown"><p>${ name }</p></div></li>`;

/**
 * A Wix Stores gallery as the server renders it, and what its runtime does on
 * hydration: hide each card its observer reports off screen, and show it for
 * good the first time it is on screen.
 */
const gallery = ( hydrateWhen: string ) => `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title>
	<style>.card{opacity:0;transition:all .4s ease-out}.card.shown{opacity:1}</style></head><body>
	<script type="application/json" id="wix-viewer-model">{}</script>
	<div id="SITE_CONTAINER"><div><main><h1>Shop</h1><p>${ 'Everything in the shop is made here. '.repeat( 12 ) }</p><div style="height:1200px"></div>
	<ul data-hook="product-list-wrapper">${ item( 'Mug' ) }${ item( 'Bowl' ) }</ul></main></div></div>
	<script>const hydrate=()=>{
		document.getElementById('SITE_CONTAINER').__reactContainer$a1={};
		for(const card of document.querySelectorAll('.card')){
			card.__reactFiber$a1={};
			let seen=false;
			new IntersectionObserver(([entry])=>{seen||=entry.isIntersecting;card.classList.toggle('shown',seen)},{threshold:.1}).observe(card);
		}
	};${ hydrateWhen }</script></body></html>`;

describe( 'Wix Stores gallery', () => {
	it( 'keeps the products of a gallery that hydrates after the page was scrolled', async ( { serve } ) => {
		// The runtime takes over once capture's scroll through the page is back at the top.
		const late = `let moved=false,done=false,waiting;addEventListener('scroll',()=>{clearTimeout(waiting);if(scrollY>0)moved=true;else if(moved&&!done)waiting=setTimeout(()=>{done=true;hydrate()},700)})`;
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( gallery( late ) );
		} );
		mkdirSync( '.tmp-test', { recursive: true } );
		const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/wix-gallery-' ) );
		try {
			const url = origin + '/shop';
			const result = await captureScreenshots( {
				urls: [ url ], outputDir, concurrency: 1, settleMs: 0, learnFluid: false, captureImages: false,
				viewports: [ { id: 'desktop', width: 1440, height: 900 } ], prepareCapture: capture.prepare,
			} );
			expect( result.failed ).toBe( 0 );
			const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
			const $ = load( readFileSync( join( outputDir, entries[ url ].html ), 'utf8' ) );
			expect( $( '.card' ).toArray().map( card => $( card ).attr( 'class' ) ) ).toEqual( [ 'card shown', 'card shown' ] );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 120_000 );

	it( 'shows each hidden product, and scrolls nothing when all were seen', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( gallery( 'hydrate()' ) );
		expect( await revealWixGalleryProducts( page ) ).toBe( 'shown' );
		await page.evaluate( () => window.scrollTo( 0, 0 ) );
		expect( await revealWixGalleryProducts( page ) ).toBe( 'none' );
		expect( await page.evaluate( () => [ scrollY, ...[ ...document.querySelectorAll( '.card' ) ].map( card => getComputedStyle( card ).opacity ) ] ) ).toEqual( [ 0, '1', '1' ] );
	} );

	it( 'reports a gallery its runtime never reached', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( gallery( `document.getElementById('SITE_CONTAINER').__reactContainer$a1={}` ) );
		expect( await revealWixGalleryProducts( page, 200 ) ).toBe( 'pending' );
	} );
} );
