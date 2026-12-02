import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { PAGE_HELPERS_SCRIPT } from './browser-kit/page-helpers.js';
import { positionalChainResolver, positionalSelectorPath } from './positional-selector.js';

const HTML = '<html><head></head><body><main><p>a</p><script></script><svg><linearGradient></linearGradient></svg><p><span>x</span></p><script></script></main></body></html>';

describe('positional selector paths over parsed documents', () => {
	it('match the in-page selectorPath for the same document and round-trip through the resolver', () => {
		const $ = cheerio.load( HTML );
		const dom = new JSDOM( HTML, { runScripts: 'outside-only' } );
		dom.window.eval( PAGE_HELPERS_SCRIPT );
		const page = dom.window.__dlaPage;
		const body = $( 'body' ).get( 0 ) as Element;
		const resolve = positionalChainResolver( $ );
		for ( const [ index, node ] of $( 'body p, body span, body script' ).toArray().entries() ) {
			const live = dom.window.document.querySelectorAll( 'body p, body span, body script' )[ index ]!;
			for ( const indexing of [ 'always', 'if-repeated' ] as const ) {
				expect( positionalSelectorPath( node as Element, { stop: body, prefix: 'body > ', index: indexing } ) )
					.toBe( page.selectorPath( live, { stop: dom.window.document.body, prefix: 'body > ', index: indexing } ) );
			}
			const path = positionalSelectorPath( node as Element, { stop: body } );
			expect( resolve( path ) ).toBe( node );
		}
		dom.window.close();
	} );

	it('keeps parsed tag spelling, writes unindexed tags bare and treats a parentless element as first of its type', () => {
		const $ = cheerio.load( HTML );
		const body = $( 'body' ).get( 0 ) as Element;
		expect( positionalSelectorPath( $( 'svg' ).children().get( 0 ) as Element, { stop: body } ) )
			.toBe( 'main:nth-of-type(1) > svg:nth-of-type(1) > linearGradient:nth-of-type(1)' );
		expect( positionalSelectorPath( $( 'script' ).get( 1 ) as Element, { stop: body, index: 'if-repeated', unindexedTags: [ 'script' ] } ) )
			.toBe( 'main > script' );
		expect( positionalSelectorPath( $( 'head' ).get( 0 ) as Element ) ).toBe( 'html:nth-of-type(1) > head:nth-of-type(1)' );
	} );
} );
