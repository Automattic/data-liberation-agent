import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { loadingSlotPaths, recoverLoadingRegions } from '../loading-region-recovery.js';
import { collectImageRenditionFacts } from './image-rendition-facts.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

// One page load, two widths (~1s): the collector keeps image slots and the
// loader skeleton, and that skeleton is enough for loading-region recovery.
it.skipIf( skipBrowser )( 'collects image slots and a loader skeleton recovery accepts', async ( { newPage } ) => {
	const page = await newPage();
	await page.route( '**/*', route => route.abort() );
	const baseline = '<!doctype html><html><head></head><body><main><h1>Catalog</h1><div><span role="progressbar"></span></div><p>Contact us</p></main><footer>Long footer text</footer></body></html>';
	await page.setContent( `<!doctype html><html><head></head><body><main><h1>Catalog</h1><div data-blocks-engine-node="7"><h2>Products</h2><img src="https://example.com/a.png" srcset="https://example.com/a.png 1x, https://example.com/a2.png 2x" alt="A" class="cover"></div><p>Contact us</p></main><footer>Long footer text</footer></body></html>`, { waitUntil: 'domcontentloaded' } );
	const facts = [];
	for ( const width of [ 390, 1440 ] ) {
		await page.setViewportSize( { width, height: 900 } );
		facts.push( { viewport: width, ...await page.evaluate( collectImageRenditionFacts, { slotPaths: loadingSlotPaths( baseline ) } ) } );
	}
	expect( facts[ 0 ].images ).toEqual( [ { src: 'https://example.com/a.png', srcset: 'https://example.com/a.png 1x, https://example.com/a2.png 2x', alt: 'A', class: 'cover' } ] );
	// Shells off the slot's ancestry carry no text; capture markers are stripped.
	expect( facts[ 0 ].loaders ).not.toContain( 'Long footer text' );
	expect( facts[ 0 ].loaders ).not.toContain( 'data-blocks-engine' );
	const recovered = recoverLoadingRegions( baseline, 'https://example.com/', facts.map( fact => ( { viewport: fact.viewport, html: fact.loaders! } ) ), () => 2, html => html );
	expect( recovered ).toContain( '<h2>Products</h2>' );
	expect( recovered ).not.toContain( 'progressbar' );
} );
