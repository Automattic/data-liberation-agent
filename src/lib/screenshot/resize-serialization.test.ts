import { load } from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureBoxTree, stampNodeIds, type BoxTree } from './box-tree.js';
import { capturePageHtml } from './page-serialization.js';

// One Chromium pass through the baseline snapshot, box-tree sweep and next serialization.
it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'serializes the settled wide list after a narrower box-tree probe', async ( { newPage, serve } ) => {
	const fixture = `<!doctype html><html><head><meta charset="utf-8"></head><body>
		<ul><li class="item">Home</li><li class="item">About</li><li id="more" hidden>More…</li></ul>
		<script>
			let timer;
			window.addEventListener('resize', () => {
				clearTimeout(timer);
				timer = setTimeout(() => {
					const narrow = innerWidth < 1000;
					for (const item of document.querySelectorAll('.item')) item.style.display = narrow ? 'none' : '';
					document.querySelector('#more').hidden = !narrow;
				}, 200);
			});
		</script></body></html>`;
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html; charset=utf-8' );
		response.end( fixture );
	} );
	const desktop = { width: 1440, height: 900 };
	const page = await newPage( { viewport: desktop } );
	await page.goto( origin );
	await stampNodeIds( page );
	let nodes: BoxTree['nodes'] | undefined;
	const initial = await capturePageHtml( page, undefined, undefined, observation => {
		if ( observation && 'nodes' in observation ) nodes = observation.nodes;
	} );
	expect( nodes ).toBeDefined();
	const tree = await captureBoxTree( page, initial, { desktop, mobile: { width: 390, height: 844 } }, { name: 'desktop', nodes: nodes! } );
	const $ = load( await capturePageHtml( page ) );
	const itemId = $( '.item' ).first().attr( 'data-blocks-engine-node-id' )!;
	expect( tree?.nodes[itemId]?.viewports.mobile?.used_styles.display ).toBe( 'none' );
	expect( $( '.item' ).map( ( _, item ) => $( item ).css( 'display' ) ?? '' ).get() ).toEqual( [ '', '' ] );
	expect( $( '#more[hidden]' ).text() ).toBe( 'More…' );
}, 15_000 );
