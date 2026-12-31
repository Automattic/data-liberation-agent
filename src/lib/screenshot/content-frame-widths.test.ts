import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { captureScreenshots } from './screenshotter.js';

// The page sizes the frame in CSS alone, so nothing of its own follows the width.
const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>
	body { margin:0 } #embed { display:block; border:0; width:80%; height:50vw }</style>
	<h1>Page</h1><iframe id="embed" src="/widget"></iframe><p id="after">After</p>`;
// The widget lays its content out 400px wide and scales it to the frame.
const widget = `<!doctype html><style>body { margin:0; overflow:hidden }</style>
	<div id="stage" style="width:400px;height:200px;transform-origin:0px 0px"><p style="margin:0">Choose one</p></div><div id="bar" style="height:10px;width:0px"></div>
	<script>
	const fit = () => {
		document.getElementById( 'stage' ).style.transform = 'scale(' + innerWidth / 400 + ')';
		document.getElementById( 'bar' ).style.width = innerWidth / 2 + 'px';
	};
	addEventListener( 'resize', () => setTimeout( fit, 50 ) ); fit();
	</script>`;

it( 'scales the content of an inlined frame with the page width', { timeout: 90_000 }, async ( { serve, newPage } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/content-frame-widths-' ) );
	let copy = '';
	const { origin } = await serve( ( request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( request.url === '/copy/' ? copy : request.url === '/widget' ? widget : page );
	} );
	const sourceUrl = `${ origin }/`;
	try {
		const capture = await captureScreenshots( { urls: [ sourceUrl ], outputDir, concurrency: 1, settleMs: 0, deviceMode: 'dual', learnFluid: true, contentFrameSelectors: [ '#embed' ] } );
		expect( capture.failed ).toBe( 0 );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		copy = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( copy ).not.toContain( 'data-blocks-engine-capture-fluid-id' );
		const view = await newPage();
		await view.goto( `${ sourceUrl }copy/` );
		// 390, 700 and 1100 lie between the captured widths; the source fills 80% of each.
		for ( const width of [ 390, 700, 768, 1100, 1440 ] ) {
			await view.setViewportSize( { width, height: 900 } );
			const shown = await view.evaluate( () => {
				const text = [ ...document.querySelectorAll( 'p' ) ].find( element => element.textContent === 'Choose one' && element.getClientRects().length )!;
				const stage = text.parentElement!;
				return { stage: stage.getBoundingClientRect().width, bar: stage.nextElementSibling!.getBoundingClientRect().width,
					after: document.querySelector( '#after' )!.getBoundingClientRect().top - stage.getBoundingClientRect().top };
			} );
			expect( Math.abs( shown.stage - width * .8 ), `stage at ${ width }px: ${ shown.stage }` ).toBeLessThanOrEqual( 2 );
			expect( Math.abs( shown.bar - width * .4 ), `bar at ${ width }px: ${ shown.bar }` ).toBeLessThanOrEqual( 2 );
			// The frame is half as high as the page is wide; the paragraph's margin is 16px.
			expect( Math.abs( shown.after - width * .5 - 16 ), `text after the frame at ${ width }px: ${ shown.after }` ).toBeLessThanOrEqual( 2 );
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
