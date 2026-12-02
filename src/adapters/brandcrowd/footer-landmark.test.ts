import * as cheerio from 'cheerio';
import { describe, expect, it } from 'vitest';
import { resolvePlatform } from '../../index.js';
import { defaultAdapter } from '../default/index.js';

// A BrandCrowd-like page: `<header>` copies, then one footer component per
// responsive copy, marked only by its component attribute.
const footer = ( id: string ) => `<div data-component="page-footer" style="container-type:inline-size;background-color:var(--palette-0)" class="tw-pb-4" data-v-1="" data-blocks-engine-node-id="${ id }"><div class="tw-flex tw-flex-col c-page-footer__container"><div>© Acme Studio</div><ul data-component="social-links-items"><li><a href="https://example.com/acme">Social</a></li></ul></div></div>`;
const page = `<!doctype html><html><head><style>div[data-component="page-footer"]>div{padding:1rem}</style></head><body><div id="__nuxt">
	<div data-component="css-desktop-only" class="tw-hidden sm:tw-block"><header data-component="header-layout" class="root"><a href="/acme-studio">Acme Studio</a></header></div>
	<main><section><p>Welcome.</p></section></main>
	<div data-component="css-desktop-only" class="tw-hidden sm:tw-block">${ footer( 'n1' ) }</div>
	<div data-component="css-mobile-only" class="sm:tw-hidden">${ footer( 'n2' ) }</div>
</div></body></html>`;

describe( 'BrandCrowd footer landmark', () => {
	const canonicalize = ( html: string ) => resolvePlatform( 'brandcrowd' )?.liberation?.canonicalizeHtml?.( html ) ?? html;

	it( 'names each page-footer component as the contentinfo landmark and keeps its element, classes and styles', () => {
		const $ = cheerio.load( canonicalize( page ) );
		const footers = $( '[data-component="page-footer"]' ).toArray().map( node => $( node ) );
		expect( footers.map( node => [ node.prop( 'tagName' ), node.attr( 'role' ), node.attr( 'class' ), node.attr( 'style' ) ] ) ).toEqual( [
			[ 'DIV', 'contentinfo', 'tw-pb-4', 'container-type:inline-size;background-color:var(--palette-0)' ],
			[ 'DIV', 'contentinfo', 'tw-pb-4', 'container-type:inline-size;background-color:var(--palette-0)' ],
		] );
		expect( $( '[role]' ).length ).toBe( 2 );
		expect( $( 'header' ).attr( 'role' ) ).toBeUndefined();
	} );

	it( 'retains the default liberation hooks alongside footer canonicalization', () => {
		expect( resolvePlatform( 'brandcrowd' )?.liberation ).toMatchObject( defaultAdapter.liberation! );
	} );

	it( 'ignores tag-shaped text in comments, scripts and attribute values', () => {
		const inert = `<!-- <div data-component="page-footer"></div> -->
<script>const example = '<div data-component="page-footer"></div>';</script>
<div title='example data-component="page-footer"'></div>`;
		const footer = `<div DATA-COMPONENT=page-footer title='literal > and role="example"'></div>`;
		expect( canonicalize( inert + footer ) ).toBe( inert + footer.replace( 'page-footer', 'page-footer role="contentinfo"' ) );
	} );

	it( 'changes nothing else and is idempotent', () => {
		const once = canonicalize( page );
		expect( once.replaceAll( ' role="contentinfo"', '' ) ).toBe( page );
		expect( canonicalize( once ) ).toBe( once );
		expect( canonicalize( '<footer data-component="page-footer"></footer><div data-component="page-footer" role="region"></div>' ) )
			.toBe( '<footer data-component="page-footer"></footer><div data-component="page-footer" role="region"></div>' );
	} );
} );
