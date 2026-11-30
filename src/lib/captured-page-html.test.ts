import { describe, expect, it } from 'vitest';
import * as cheerio from 'cheerio';
import { renderedHtml, safeCapturedPageHtml } from './captured-page-html.js';

describe( 'renderedHtml scaffolding removal', () => {
	it.each( [
		[ 'keeps a footer-named row of inline SVG icons', '<div class="footer-payment-icons"><span><svg class="icon"><use href="#visa"></use></svg></span></div>', 1 ],
		[ 'still removes an empty footer-named box', '<div class="footer-payment-icons"><span></span></div>', 0 ],
	] )( '%s', ( _name, markup, kept ) => {
		const $ = cheerio.load( renderedHtml( `<html><body><main><p>Body</p></main>${ markup }</body></html>` ) );
		expect( $( '.footer-payment-icons' ) ).toHaveLength( kept );
	} );
} );

it( 'drops runtime residue that renders nothing so shared chrome stays identical across pages', () => {
	const footer = ( stamp: string, style = '' ) => safeCapturedPageHtml( `<html><body><footer><form class="form" action="https://store.example/subscribe.php" method="post" siq_id="autopick_${ stamp }"><input type="hidden" name="check" value="1"${ style }><input name="nl_email"></form></footer></body></html>`, new Set(), 'https://store.example/' ).html;
	// One page's runtime also left the hidden input an emptied style attribute.
	expect( footer( 'bmly4jprr3' ) ).toBe( footer( 'jtu5dk8v5n', ' style=""' ) );
	expect( footer( 'bmly4jprr3' ) ).toContain( '<form class="form"' );
} );
