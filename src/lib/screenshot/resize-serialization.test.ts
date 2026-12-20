import { load } from 'cheerio';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || !existsSync( chromium.executablePath() ) )( 'serializes the loaded desktop list even when a resize probe collapses it permanently', async ( { serve } ) => {
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html; charset=utf-8' );
		response.end( `<!doctype html><title>Overflow list</title><main>
			<ul><li class="item">Home</li><li class="item">About</li><li id="more" hidden>More…</li></ul>
			<script>
				addEventListener('resize', () => {
					if (innerWidth >= 1000) return;
					for (const item of document.querySelectorAll('.item')) item.style.display = 'none';
					document.querySelector('#more').hidden = false;
				});
			</script></main>` );
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( '.tmp-test/resize-serialization-' );
	try {
		const url = `${ origin }/`;
		const result = await captureScreenshots( {
			urls: [ url ], outputDir, concurrency: 1, settleMs: 0,
			viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
		} );
		expect( result.captured ).toBe( 1 );
		const entry = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) ).entries[ url ];
		const $ = load( readFileSync( join( outputDir, entry.html ), 'utf8' ) );
		expect( $( '.item' ).map( ( _, item ) => $( item ).css( 'display' ) ?? '' ).get() ).toEqual( [ '', '' ] );
		expect( $( '#more[hidden]' ).text() ).toBe( 'More…' );
		// The same stamped items were observed by the actual box-tree resize probe.
		const sidecar = entry.html.replace( /^html\//, 'box-tree/' ).replace( /\.html$/, '.json' );
		const tree = JSON.parse( readFileSync( join( outputDir, sidecar ), 'utf8' ) );
		const itemId = $( '.item' ).first().attr( 'data-blocks-engine-node-id' );
		expect( tree.nodes[ itemId! ].viewports.desktop.used_styles.display ).toBe( 'list-item' );
		expect( tree.nodes[ itemId! ].viewports.mobile.used_styles.display ).toBe( 'none' );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 30_000 );
