import { describe, expect } from 'vitest';
import { it, type BrowserFixtures } from '../../../test/browser.js';
import { type Browser, type Page } from 'playwright';
import { learnAndApplyFluidGeometry } from './fluid-capture.js';
import { observeRuntimeStyleWrites } from './runtime-style-writes.js';

const ORIGIN = 'https://runtime-style.test';

async function served( { newPage }: Pick<BrowserFixtures, 'newPage'>, browser: Browser, body: string ): Promise< Page > {
	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	await page.addInitScript( observeRuntimeStyleWrites );
	await page.route( `${ ORIGIN }/**`, route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><html><body style="margin:0">${ body }
		</body></html>` } ) );
	await page.goto( `${ ORIGIN }/` );
	return page;
}

const sweep = { widths: [ 390, 768, 1440 ], settleMs: 800 };

/** Count viewport changes from outside the page, without registering a source listener. */
function countResizes( page: Page ): () => number {
	let count = 0;
	const resize = page.setViewportSize.bind( page );
	page.setViewportSize = async size => { count++; return resize( size ); };
	return () => count;
}

describe( 'runtime style writes gate the responsive sweep', () => {

	it( 'skips the sweep when every inline pixel declaration was served in the markup', async ({ browser, newPage }) => {
		const page = await served({ newPage },  browser, '<div id="box" style="padding-top:18px;width:720px;height:40px">Neutral text</div>' );
		try {
			const resizes = countResizes( page );
			const result = await learnAndApplyFluidGeometry( page, sweep );
			expect( result ).toMatchObject( { applied: 0, unmodelled: 0 } );
			expect( resizes() ).toBe( 0 );
			expect( await page.locator( '#box' ).getAttribute( 'style' ) ).toBe( 'padding-top:18px;width:720px;height:40px' );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'learns a served declaration that a resize handler rewrites', async ({ browser, newPage }) => {
		// Hydration writes the served value again, which is no mutation; only the
		// registered resize handler shows the declaration is width-dependent.
		const page = await served({ newPage },  browser, `<div id="box" style="width:720px;height:40px">Neutral text</div>
			<script>const box = document.querySelector('#box'); function resize() { box.style.width = innerWidth / 2 + 'px'; } addEventListener('resize', resize); resize();</script>` );
		try {
			const resizes = countResizes( page );
			const result = await learnAndApplyFluidGeometry( page, sweep );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( resizes() ).toBeGreaterThan( 0 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'learns geometry on elements script inserted after parsing', async ({ browser, newPage }) => {
		const page = await served({ newPage },  browser, `<main></main>
			<script>addEventListener('DOMContentLoaded', () => { const box = document.createElement('div'); box.id = 'box'; box.style.cssText = 'width:' + innerWidth / 2 + 'px;height:40px'; document.querySelector('main').append(box);
				addEventListener('resize', () => { box.style.width = innerWidth / 2 + 'px'; }); });</script>` );
		try {
			await page.waitForSelector( '#box' );
			const resizes = countResizes( page );
			const result = await learnAndApplyFluidGeometry( page, sweep );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( resizes() ).toBeGreaterThan( 0 );
		} finally { await page.close(); }
	}, 30_000 );
	it.for( [
		[ 'ResizeObserver', 'new ResizeObserver(() => { box.style.width = box.parentElement.clientWidth / 2 + "px"; }).observe(document.body);' ],
		[ 'media query listener', 'matchMedia("(max-width: 800px)").addEventListener("change", event => { box.style.width = event.matches ? "200px" : "720px"; });' ],
		[ 'onresize handler', 'window.onresize = () => { box.style.width = innerWidth / 2 + "px"; };' ],
	] )( 'keeps the sweep when a %s can react to viewport changes', { timeout: 30_000 }, async ( [ _, script ], { browser, newPage } ) => {
		const page = await served({ newPage },  browser, `<div id="box" style="width:720px;height:40px">Neutral text</div><script>const box = document.querySelector('#box'); ${ script }</script>` );
		try {
			const resizes = countResizes( page );
			await learnAndApplyFluidGeometry( page, sweep );
			expect( resizes() ).toBeGreaterThan( 0 );
		} finally { await page.close(); }
	} );
	it( 'probes the width extremes and skips the rest when viewport listeners never write geometry', async ({ browser, newPage }) => {
		const page = await served({ newPage },  browser, `<div id="box" style="width:720px;height:40px">Neutral text</div>
			<script>window.seen = 0; addEventListener('resize', () => { window.seen = innerWidth; });</script>` );
		try {
			const resizes = countResizes( page );
			const result = await learnAndApplyFluidGeometry( page, sweep );
			expect( result ).toMatchObject( { applied: 0, unmodelled: 0 } );
			// Narrowest, widest, and the return to the capture width.
			expect( resizes() ).toBe( 3 );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
		} finally { await page.close(); }
	}, 30_000 );
	it( 'keeps the sweep when a debounced resize handler writes geometry late', async ({ browser, newPage }) => {
		const page = await served({ newPage },  browser, `<div id="box" style="width:720px;height:40px">Neutral text</div>
			<script>const box = document.querySelector('#box'); let timer; addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(() => { box.style.width = innerWidth / 2 + 'px'; }, 400); });</script>` );
		try {
			const result = await learnAndApplyFluidGeometry( page, sweep );
			expect( result.applied ).toBeGreaterThan( 0 );
		} finally { await page.close(); }
	}, 60_000 );

	it( 'learns a layer corrected while the page loads, but not a slide that advances afterwards', async ({ browser, newPage }) => {
		// The layout runs again once a late font or image has changed its measurements.
		const page = await served({ newPage },  browser, `<div id="layer" style="width:200px;height:40px">Neutral text</div><div id="slide" style="width:200px;height:40px">Slide</div>
			<script>const move = (id, x, y) => { document.getElementById(id).style.transform = 'translate(' + x + 'px, ' + y + 'px)'; };
				const place = y => { move('layer', innerWidth / 4, y); move('slide', innerWidth / 4, 0); };
				addEventListener('resize', () => place(20)); place(25);
				setTimeout(() => move('layer', innerWidth / 4, 20), 300);
				addEventListener('load', () => setTimeout(() => { move('slide', innerWidth / 2, 0); document.title = 'advanced'; }, 1500));</script>` );
		try {
			await page.waitForFunction( () => document.title === 'advanced' );
			await learnAndApplyFluidGeometry( page, sweep );
			const transformRule = ( id: string ) => page.evaluate( id => {
				const segment = document.getElementById( id )!.getAttribute( 'data-blocks-engine-capture-fluid-segment' );
				const css = [ ...document.querySelectorAll( 'style[data-blocks-engine-capture-fluid-rules]' ) ].map( style => style.textContent ).join( '' );
				return segment !== null && css.split( '}' ).some( rule => rule.includes( `"${ segment }"` ) && rule.includes( 'transform:' ) );
			}, id );
			expect( await transformRule( 'layer' ) ).toBe( true );
			expect( await transformRule( 'slide' ) ).toBe( false );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'probes without the sampling sweep readiness', async ({ browser, newPage }) => {
		const page = await served({ newPage },  browser, `<div id="box" style="width:720px;height:40px">Neutral text</div>
			<script>addEventListener('resize', () => {});</script>` );
		try {
			const started = performance.now();
			await learnAndApplyFluidGeometry( page, { ...sweep, settleMs: 1200 } );
			// Three quiet windows; the sampling readiness needed at least settleMs each.
			expect( performance.now() - started ).toBeLessThan( 3 * 1200 );
		} finally { await page.close(); }
	}, 30_000 );
} );
