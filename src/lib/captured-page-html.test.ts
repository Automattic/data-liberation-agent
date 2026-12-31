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

	it( 'keeps the empty boxes of a footer landmark whatever they are named, except overlay mounts', () => {
		const footer = ( name: string ) => `<footer><div class="${ name }-outer"><div class="${ name }-inner"><section id="${ name }-1"></section></div></div></footer>`;
		for ( const name of [ 'band', 'footer' ] ) {
			expect( renderedHtml( `<html><body><main><p>Body</p></main>${ footer( name ) }</body></html>` ) ).toContain( footer( name ) );
		}
		expect( renderedHtml( '<html><body><footer><p>End</p><div class="toast-root"></div></footer></body></html>' ) ).not.toContain( 'toast-root' );
	} );
} );

it( 'drops runtime residue that renders nothing so shared chrome stays identical across pages', () => {
	const footer = ( stamp: string, style = '', residue = '' ) => safeCapturedPageHtml( `<html><body><footer><form class="form" action="https://store.example/subscribe.php" method="post" siq_id="autopick_${ stamp }"><input type="hidden" name="check" value="1"${ style }><input name="nl_email"></form></footer>${ residue }<div class="tip" style="visibility: hidden">Help</div><div id="mount" style="visibility:hidden"></div></body></html>`, new Set(), 'https://store.example/' ).html;
	// One page's runtime also left the hidden input an emptied style attribute
	// and parked an empty challenge host off screen.
	expect( footer( 'bmly4jprr3' ) ).toBe( footer( 'jtu5dk8v5n', ' style=""', '<div style="border: 1px solid #ccc; position: absolute; visibility: hidden; top: -10000px"><div style="position: relative"></div></div>' ) );
	expect( footer( 'bmly4jprr3' ) ).toContain( '<form class="form"' );
	// Hidden content and a script mount point stay.
	expect( footer( 'bmly4jprr3' ) ).toContain( '>Help</div>' );
	expect( footer( 'bmly4jprr3' ) ).toContain( 'id="mount"' );
} );
