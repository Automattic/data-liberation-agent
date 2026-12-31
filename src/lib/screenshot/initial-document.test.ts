import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { LEARNED_GEOMETRY_ATTRIBUTE } from './fluid-baseline.js';
import { learnAndApplyFluidGeometry } from './fluid-capture.js';
import { markInitialDocument, markInitialScrollClasses, projectInitialDocument, releaseCopiedInitialMarks } from './initial-document.js';
import { capturePageHtml } from './page-serialization.js';
import { observeRuntimeStyleWrites } from './runtime-style-writes.js';

const NODE = 'data-blocks-engine-capture-initial-node';
const transforms = ( html: string ) => [ ...html.matchAll( /<li class="slide( clone)?"[^>]*?style="transform: translateX\((-?\d+)px\)/g ) ].map( match => `${ match[1] ? 'c' : 'o' }${ match[2] }` );

describe( 'projectInitialDocument', () => {
	it( 'transfers no learned geometry through a correspondence mark that several later elements share', () => {
		const initial = `<html><head></head><body><ul><li class="slide" ${ NODE }="0" style="transform: translateX(0px)">A</li><li class="slide clone" ${ NODE }="1" style="transform: translateX(300px)">A</li></ul></body></html>`;
		// The runtime rebuilt its clone from the original with cloneNode(), which copied the mark.
		const later = `<html><head></head><body><ul><li class="slide" ${ NODE }="0" ${ LEARNED_GEOMETRY_ATTRIBUTE }="transform" style="transform: translateX(0px)">A</li><li class="slide clone" ${ NODE }="0" ${ LEARNED_GEOMETRY_ATTRIBUTE }="transform" style="transform: translateX(300px)">A</li></ul></body></html>`;
		expect( transforms( projectInitialDocument( initial, later ) ) ).toEqual( [ 'o0', 'c300' ] );
	} );

	it( 'keeps each original element\'s geometry when a runtime re-clones it after marking', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1200, height: 600 } } );
		// An infinite track appends clones of its slides and rebuilds them on every resize.
		await page.setContent( `<ul class="track">
			<li class="slide" style="transform: translateX(0px)">A</li>
			<li class="slide" style="transform: translateX(100px)">B</li>
			<li class="slide" style="transform: translateX(200px)">C</li>
		</ul>
		<script>
			const track = document.querySelector( '.track' );
			const originals = [ ...track.children ];
			const reclone = () => {
				track.querySelectorAll( '.clone' ).forEach( clone => clone.remove() );
				originals.forEach( ( slide, index ) => {
					const clone = slide.cloneNode( true );
					clone.classList.add( 'clone' );
					clone.style.transform = 'translateX(' + ( 300 + index * 100 ) + 'px)';
					track.append( clone );
				} );
			};
			reclone();
			addEventListener( 'resize', reclone );
		</script>` );
		await markInitialDocument( page );
		const initial = await page.content();
		await page.setViewportSize( { width: 1199, height: 600 } );
		await page.waitForFunction( () => document.querySelectorAll( '.clone' ).length === 3 );
		// The sweep records which properties it learned on every slide it fitted.
		await page.evaluate( name => document.querySelectorAll( '.slide' ).forEach( slide => slide.setAttribute( name, 'transform' ) ), LEARNED_GEOMETRY_ATTRIBUTE );
		await releaseCopiedInitialMarks( page );
		const learned = await page.content();
		expect( transforms( projectInitialDocument( initial, learned ) ) ).toEqual( [ 'o0', 'o100', 'o200', 'c300', 'c400', 'c500' ] );
	} );
} );

// The server cannot measure, so it writes an invalid translate. The script writes
// the real one from the slides' width, which it also styles through `insertRule`.
const CAROUSEL = `<!doctype html><html><head><style>
	body { margin:0 } .view { overflow:hidden } .track { display:flex; margin:0; padding:0; list-style:none; width:max-content } .slide b { display:block; width:80px }
</style><style id="runtime"></style></head><body>
	<div class="view"><ul class="track" style="transform:translateX(NaNpx);transition:none">
		<li class="slide" data-index="-2"><b>C</b></li><li class="slide" data-index="-1"><b>D</b></li>
		<li class="slide" data-index="0"><b>A</b></li><li class="slide" data-index="1"><b>B</b></li><li class="slide" data-index="2"><b>C</b></li><li class="slide" data-index="3"><b>D</b></li>
	</ul></div>
	<script>
		document.querySelector( '#runtime' ).sheet.insertRule( '.slide { padding: 0 24px }' );
		const track = document.querySelector( '.track' );
		const place = () => {
			const width = track.children[ 0 ].offsetWidth;
			track.style.transform = 'translateX(' + ( ( innerWidth - width ) / 2 - 2 * width ) + 'px)';
		};
		place();
		addEventListener( 'resize', place );
	</script></body></html>`;

describe( 'a script-positioned track whose served transform is invalid', () => {
	it( 'rests on the first real slide at every captured width', { timeout: 60_000 }, async ( { newPage, serve } ) => {
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'Content-Type', 'text/html' ); response.end( CAROUSEL ); } );
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.addInitScript( observeRuntimeStyleWrites );
		await page.goto( origin );
		// Capture's own probes resize the page before it serializes the document.
		await page.setViewportSize( { width: 768, height: 900 } );
		await page.setViewportSize( { width: 1440, height: 900 } );
		await markInitialDocument( page );
		const initial = await capturePageHtml( page, undefined, CAROUSEL );
		await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 800 } );
		const html = projectInitialDocument( initial, await capturePageHtml( page, undefined, CAROUSEL ) );

		const copy = await newPage( { javaScriptEnabled: false } );
		await copy.setContent( html );
		for ( const width of [ 390, 768, 1440 ] ) {
			await copy.setViewportSize( { width, height: 900 } );
			const slide = ( await copy.locator( '.slide[data-index="0"]' ).boundingBox() )!;
			expect( slide.width, `slide width at ${ width }px` ).toBe( 128 );
			expect( Math.abs( slide.x + slide.width / 2 - width / 2 ), `centre offset at ${ width }px` ).toBeLessThanOrEqual( 1 );
		}
	} );
} );

describe( 'a fixed element the source replaces after load', () => {
	it( 'is saved with its load classes, and an unrelated or restyled replacement with its own', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 844 } } );
		await page.setContent( `<style>#top,#chat { position:fixed; right:0; bottom:0; width:44px; height:44px; visibility:hidden } #top.on { visibility:visible }</style>
			<body style="height:3000px"><div id="top" class="button">Up</div><div id="chat" class="placeholder"></div></body>` );
		await markInitialScrollClasses( page );
		// The lazy-load sweep scrolls; the source then renders its scrolled state into new elements.
		await page.evaluate( () => {
			document.getElementById( 'top' )!.outerHTML = '<div id="top" class="button on">Up</div>';
			document.getElementById( 'chat' )!.outerHTML = '<div id="chat" class="widget">Chat</div>';
			document.body.insertAdjacentHTML( 'beforeend', '<div id="late" class="button on" style="position:fixed"></div>' );
		} );
		await markInitialDocument( page );
		const html = await capturePageHtml( page );
		const saved = Object.fromEntries( [ ...html.matchAll( /<div [^>]*>/g ) ].map( ( [ tag ] ) => [ tag.match( /id="(.*?)"/ )?.[ 1 ], tag.match( /class="(.*?)"/ )?.[ 1 ] ] ) );
		expect( saved ).toEqual( { top: 'button', chat: 'widget', late: 'button on' } );
	} );
} );
