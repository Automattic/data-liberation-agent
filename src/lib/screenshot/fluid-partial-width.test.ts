import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';

// In-flow boxes sized by script. `cover` keeps a photo covering its section: it
// fills the parent only where the parent is wide enough, and follows no single
// formula below that. `slide` is a third of a stepped container except on
// phones. `hugged` is sized like `cover` in a parent that shrinks to fit it.
// The other boxes hold one relationship at every width.
const fixture = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
	body { margin:0 } #section { overflow:hidden } #section div, #row div { height:60px }
	#row { width:540px; margin:0 auto } @media (min-width:768px) { #row { width:720px } }
	@media (min-width:992px) { #row { width:960px } } @media (min-width:1200px) { #row { width:1140px } }
	#fluid { width:80% } #wrap { width:max-content }
	</style></head><body>
	<div id="section"><div id="cover">Cover</div></div><div id="row"><div id="slide">Slide</div></div>
	<div id="frame" style="overflow:hidden"><div id="wrap"><div id="hugged">Hugged</div></div></div><div id="wide"><div id="full">Full</div></div><div id="fluid"><div id="half">Half</div></div><div id="fixed">Fixed</div>
	<script>
	const points = [[320,1445],[360,1509],[390,1489],[414,1436],[500,1456],[600,1433],[768,1334],[900,1379],[1024,1320],[1199,1330]];
	const fit = () => {
		const set = ( id, width ) => { document.getElementById( id ).style.width = width + 'px'; };
		const parent = id => document.getElementById( id ).parentElement.clientWidth;
		const last = points.findLast( point => point[0] <= innerWidth ) ?? points[0];
		set( 'cover', innerWidth < 1200 ? last[1] : innerWidth );
		set( 'hugged', innerWidth < 1200 ? last[1] : innerWidth );
		set( 'slide', innerWidth < 600 ? 300 + innerWidth * 7 % 90 : parent( 'slide' ) / 3 );
		set( 'full', parent( 'full' ) ); set( 'half', parent( 'half' ) / 2 ); set( 'fixed', 240 );
	};
	addEventListener( 'resize', fit ); fit();
	</script></body></html>`;

it( 'follows a script-sized width where it stops filling its parent', { timeout: 90_000 }, async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'fluid-partial-width-' ) );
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
		const copy = await newPage();
		await copy.goto( `${ sourceUrl }copy/` );
		const ids = [ 'cover', 'hugged', 'slide', 'full', 'half', 'fixed' ];
		const widths = ( names: string[] ) => names.map( id => document.getElementById( id )!.getBoundingClientRect().width );
		// 1000, 1300 and 1700 are not sweep widths; `row` steps at 992, between two of them.
		for ( const width of [ 390, 414, 600, 768, 900, 1000, 1024, 1200, 1300, 1440, 1700 ] ) {
			for ( const page of [ live, copy ] ) await page.setViewportSize( { width, height: 900 } );
			await live.waitForTimeout( 100 );
			const actual = await copy.evaluate( widths, ids );
			( await live.evaluate( widths, ids ) ).forEach( ( expected, index ) => {
				if ( index < 2 && width === 1000 ) return;
				expect( Math.abs( actual[ index ]! - expected ), `${ ids[ index ] } at ${ width }px: ${ actual[ index ] } for ${ expected }` ).toBeLessThanOrEqual( 2 );
			} );
		}
		// One relationship at every width stays one editable declaration.
		expect( await copy.evaluate( names => names.map( id => document.getElementById( id )!.style.width ), [ 'full', 'half', 'fixed' ] ) ).toEqual( [ '100%', '50%', '240px' ] );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
