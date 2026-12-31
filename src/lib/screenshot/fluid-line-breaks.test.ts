import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';

// The script measures its own text: every resize replaces each paragraph with
// one whose wraps are `<br>`s standing where a space was (or after a hyphen),
// some in a wrapper of their own, in a box it sizes from the viewport.
const fixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
	<style>body{margin:0;font:20px/30px monospace}.box p{margin:0 0 10px;white-space:nowrap}</style></head><body>
	<main><div class="box" id="story"></div><div class="box" id="years"></div><div class="box" id="verse"></div><h2 id="after">After</h2><div class="box" id="notice"></div></main>
	<script>
	const copy = {
		story: 'Oversaw all operations of the company, successfully managing the day to day activities of a small team',
		years: 'Mural artist at a workshop in the northern valley (2019-2022)',
	};
	const layout = () => {
		const viewport = document.documentElement.clientWidth, width = viewport * ( viewport < 768 ? .8 : .5 );
		const canvas = document.createElement( 'canvas' ).getContext( '2d' );
		canvas.font = '20px monospace';
		for ( const [ id, text ] of Object.entries( copy ) ) {
			const box = document.getElementById( id );
			box.style.width = width + 'px';
			const lines = [ '' ];
			for ( const word of text.split( /(?<=[ -])/ ) ) {
				if ( canvas.measureText( ( lines.at( -1 ) + word ).trimEnd() ).width > width ) lines.push( '' );
				lines[ lines.length - 1 ] += word;
			}
			const p = document.createElement( 'p' );
			lines.forEach( ( line, index ) => {
				if ( index && id === 'story' ) p.append( Object.assign( document.createElement( 'span' ), { innerHTML: '<br>' } ) );
				else if ( index ) p.append( document.createElement( 'br' ) );
				const words = line.trimEnd();
				p.append( id === 'story' ? Object.assign( document.createElement( 'span' ), { textContent: words } ) : words );
			} );
			box.replaceChildren( p );
		}
		// Authored at every width.
		verse.innerHTML = '<p>Roses are red<br>violets are blue</p>';
		// A composed break with room to spare: not wrapping.
		notice.innerHTML = '<p>Save the' + ( viewport < 768 ? '<br>' : ' ' ) + 'date</p>';
	};
	addEventListener( 'resize', layout ); layout();
	</script></body></html>`;
const plain = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main><h1>Plain</h1><p>First line<br>second line</p><p>Ordinary text that wraps by itself wherever the viewport needs it to.</p></main></body></html>';

// Real captures and exports, including the production adaptive sweep.
it( 'exports script-wrapped text so it wraps as the source does at every width', { timeout: 120_000 }, async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'fluid-line-breaks-' ) );
	const copies: Record< string, string > = {};
	const { origin } = await serve( ( request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( copies[ request.url! ] ?? ( request.url === '/plain/' ? plain : fixture ) );
	} );
	try {
		const capture = await captureScreenshots( { urls: [ `${ origin }/`, `${ origin }/plain/` ], outputDir, concurrency: 1, settleMs: 0, deviceMode: 'dual', learnFluid: true } );
		expect( capture.failed ).toBe( 0 );
		exportWebsiteCapture( { outputDir, sourceUrl: `${ origin }/`, platform: 'generic', summary: {}, failures: [] } );
		copies[ '/copy/' ] = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const still = readFileSync( join( outputDir, 'website', 'plain', 'index.html' ), 'utf8' );
		const live = await newPage(), copy = await newPage();
		await live.goto( `${ origin }/` );
		await copy.goto( `${ origin }/copy/` );
		// Each line's visible text, and where the content below ends up.
		const read = ( ids: string[] ) => ( {
			lines: ids.map( id => {
				const lines: string[] = [];
				let top: number | undefined;
				const walker = document.createTreeWalker( document.getElementById( id )!, NodeFilter.SHOW_TEXT );
				for ( let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null ) for ( let index = 0; index < node.data.length; index++ ) {
					const range = document.createRange();
					range.setStart( node, index );
					range.setEnd( node, index + 1 );
					const rect = range.getBoundingClientRect();
					if ( rect.width === 0 || ! node.data[ index ]!.trim() && lines.length === 0 ) continue;
					if ( top === undefined || node.data[ index ]!.trim() && Math.abs( rect.top - top ) > 5 ) { lines.push( '' ); top = rect.top; }
					lines[ lines.length - 1 ] += node.data[ index ];
				}
				return lines.map( line => line.trim() );
			} ),
			after: Math.round( document.getElementById( 'after' )!.getBoundingClientRect().top ),
			copies: document.querySelectorAll( '#story p' ).length,
		} );
		// 440, 470, 530, 560, 640, 700, 950 and 1100 are not sweep widths.
		for ( const width of [ 390, 414, 440, 470, 500, 530, 560, 600, 640, 700, 767, 768, 950, 1024, 1100, 1440 ] ) {
			for ( const page of [ live, copy ] ) await page.setViewportSize( { width, height: 900 } );
			await live.waitForTimeout( 50 );
			// The phone document serves up to its own switch, so a phone-only break is compared at the two capture classes.
			const ids = [ 'story', 'years', 'verse', ...( [ 390, 1440 ].includes( width ) ? [ 'notice' ] : [] ) ];
			expect( await copy.evaluate( read, ids ), `${ width }px` ).toEqual( await live.evaluate( read, ids ) );
		}
		expect( await copy.locator( '#story br, #years br' ).count() ).toBe( 0 );
		expect( await copy.locator( '#verse' ).evaluate( element => [ element.querySelectorAll( 'br' ).length, element.querySelector( 'br' )!.className, element.querySelector( 'p' )!.getAttribute( 'style' ) ] ) ).toEqual( [ 1, '', null ] );
		expect( await copy.locator( '#notice br' ).getAttribute( 'class' ) ).toBe( 'data-blocks-engine-capture-mobile-only' );
		// Text that already wraps, or breaks everywhere, gains nothing.
		expect( still ).not.toContain( 'white-space' );
		expect( still.match( /<br\b[^>]*>/g )!.filter( tag => /class=/.test( tag ) ) ).toEqual( [] );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
