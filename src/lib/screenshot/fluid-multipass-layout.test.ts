import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';

// Two authored compositions, each placed by script. The narrow one stacks and
// centres its layers and scales with the viewport; the wide one sits side by
// side. Every resize lays out more than once in the same task and the next
// frame: a rough placement, a measuring pass at a wrong size, then the result.
// The wide composition is centred, so its offsets shrink to a negative intercept.
const fixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
	<style>body{margin:0}#stage{position:relative;overflow:hidden}.layer{position:absolute;left:0;top:0}</style></head><body>
	<div id="stage"><div id="title" class="layer">Title</div><div id="note" class="layer">Note</div><div id="tilted" class="layer">Tilted</div></div>
	<script>
	const place = factor => {
		const width = innerWidth * factor, wide = innerWidth >= 1100;
		const set = ( id, x, y, w, turn = '' ) => {
			const style = document.getElementById( id ).style;
			style.width = w + 'px'; style.height = '80px';
			style.transform = 'translate(' + x + 'px, ' + y + 'px)' + turn;
		};
		if ( wide ) { set( 'title', width * .1, 120, width * .3 ); set( 'note', width * .5 - 450, 240, width * .25 ); set( 'tilted', width * .6, 300, 200, ' rotate(4deg)' ); }
		else { set( 'title', width * .25, width * .2, width * .5 ); set( 'note', width * .35, width * .2 + 200, width * .3 ); set( 'tilted', width * .3, width * .2 + 400, 200, ' rotate(4deg)' ); }
		document.getElementById( 'stage' ).style.height = '1200px';
	};
	const layout = () => { place( 1 ); void document.body.offsetWidth; queueMicrotask( () => { place( .4 ); requestAnimationFrame( () => place( 1 ) ); } ); };
	addEventListener( 'resize', layout ); layout();
	// A load entrance ends in place; it is not motion.
	const rise = ( id, step ) => {
		const style = document.getElementById( id ).style, to = 120;
		style.transform = 'translate(' + innerWidth * .1 + 'px, ' + ( to - 80 + step * 8 ) + 'px)';
		style.opacity = step < 10 ? String( step / 10 ) : '';
		if ( step < 10 ) setTimeout( rise, 40, id, step + 1 );
		else document.title = 'risen';
	};
	if ( innerWidth >= 1100 ) setTimeout( rise, 60, 'title', 0 );
	</script></body></html>`;

// Real capture and export (~15s), including the production adaptive sweep.
it( 'carries each composition of a multi-pass script layout across widths', { timeout: 90_000 }, async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'fluid-multipass-' ) );
	let portable = '';
	const { server } = await serve( ( request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( request.url === '/copy/' ? portable : fixture );
	} );
	const sourceUrl = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		const capture = await captureScreenshots( { urls: [ sourceUrl ], outputDir, concurrency: 1, settleMs: 0, deviceMode: 'auto', learnFluid: true } );
		expect( capture.failed ).toBe( 0 );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		portable = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const live = await newPage();
		await live.goto( sourceUrl );
		// The entrance must end before the live page is resized, or covered by
		// another page, which throttles its timers.
		await live.waitForFunction( () => document.title === 'risen' );
		const copy = await newPage();
		await copy.goto( `${ sourceUrl }copy/` );
		const rects = () => [ 'title', 'note', 'tilted' ].map( id => {
			const rect = document.getElementById( id )!.getBoundingClientRect();
			return { id, left: rect.left, top: rect.top, width: rect.width };
		} );
		// 500, 950, 1300 and 1700 are not sweep widths.
		for ( const width of [ 390, 500, 768, 950, 1024, 1200, 1300, 1440, 1700 ] ) {
			for ( const page of [ live, copy ] ) await page.setViewportSize( { width, height: 900 } );
			await live.waitForTimeout( 100 );
			const actual = await copy.evaluate( rects );
			( await live.evaluate( rects ) ).forEach( ( expected, index ) => {
				for ( const edge of [ 'left', 'top', 'width' ] as const ) {
					expect( Math.abs( actual[ index ]![ edge ] - expected[ edge ] ), `${ expected.id } ${ edge } at ${ width }px` ).toBeLessThanOrEqual( 2 );
				}
			} );
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
