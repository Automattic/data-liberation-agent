import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { learnAndApplyFluidGeometry } from './screenshot/fluid-capture.js';
import {
	assembleResponsiveCapture,
	blockPreludes,
	combineMediaQueries,
	DESKTOP_DOCUMENT_CLASS,
	documentsDiffer,
	identitySubsetMerge,
	MIDDLE_DOCUMENT_CLASS,
	MOBILE_DOCUMENT_CLASS,
	projectResponsiveIdentityCss,
	type ResponsiveAssembly,
	routePhoneDocumentFragments,
} from './responsive-assembly.js';
import { readDocument, withParsedDocuments } from './parsed-documents.js';
import { scopeCss } from './css-scope.js';
import { middleLayoutSampleWidth } from './screenshot/device-mode.js';
import { projectViewportClassRules, VIEWPORT_CLASS_RULES_ATTRIBUTE } from './screenshot/viewport-class-states.js';

const dirs: string[] = [];

it.each( [
	[ 'separate parents', ( id: string ) => `<p><label for="${ id }">City</label></p><p><input id="${ id }"></p>` ],
	[ 'a select', ( id: string ) => `<label for="${ id }">City</label><select id="${ id }"><option>Paris</option></select>` ],
	[ 'overlapping ids', ( id: string ) => `<div><label for="${ id }">City</label><input id="${ id }"></div><div><label for="${ id }x">Country</label><input id="${ id }x"></div>` ],
	[ 'a new caption', ( id: string ) => `<label for="city">${ id === 'x' ? 'City' : 'Town' }</label><input id="city">` ],
	[ 'a nested hint', ( id: string ) => `<label for="city">City</label><input id="city"><small>${ id === 'x' ? 'Optional' : 'Required' }</small>` ],
	[ 'an instruction', ( id: string ) => `${ id === 'x' ? '' : 'Required' }<div><label for="city">City</label><input id="city"></div>` ],
] as const )( 'preserves phone field associations and text with %s', ( _, fields ) => {
	const form = ( id: string ) => page( `<main id="page"><form>${ fields( id ) }</form></main>` );
	const desktop = form( 'x' );
	const phone = form( 'xx' );
	const result = assembleResponsiveCapture( {
		rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
	} );
	const $ = cheerio.load( routePhoneDocumentFragments( result.html, '/index.html' ) );
	$( `.${ DESKTOP_DOCUMENT_CLASS }, .data-blocks-engine-capture-desktop-only` ).remove();
	expect( $( 'form' ).text() ).toBe( cheerio.load( phone )( 'form' ).text() );
	expect( $( 'label' ).map( ( _, label ) => label.attribs.for ).get() ).toEqual(
		$( 'input,select' ).map( ( _, field ) => field.attribs.id ).get()
	);
} );

it( 'preserves phone field instructions beside the form', () => {
	const layout = ( verb: string ) => page( `<main id="page"><form><label for="city">City</label><input id="city"></form><p>${ verb } to send</p></main>` );
	const desktop = layout( 'Click' );
	const phone = layout( 'Tap' );
	const result = assembleResponsiveCapture( {
		rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
	} );
	const $ = cheerio.load( result.html );
	$( `.${ DESKTOP_DOCUMENT_CLASS }, .data-blocks-engine-capture-desktop-only` ).remove();
	expect( $( 'p' ).text() ).toBe( 'Tap to send' );
} );

it.each( [
	{ name: 'a desktop search form', prefix: '<form id="search"><label for="s">Search</label><input id="s"></form>' },
	{ name: 'a wrapped search label', prefix: '<form id="search"><label>Search <input id="s"></label></form>' },
	{ name: 'a line break', hint: [ '<p>By sending you agree</p>', '<p>By sending<br>you agree</p>' ] },
	{ name: 'separate menus', suffix: [ '<nav id="links">Links</nav>', '<nav id="menu">Menu</nav>' ] },
] )( 'shares stable fields across two widths with $name', ( { prefix, hint, suffix } ) => {
	const layout = ( index: number ) => page( `<main id="page">${ index === 0 ? prefix ?? '' : '' }<form><label for="city">City</label><input id="city">${ hint?.[ index ] ?? '' }</form>${ suffix?.[ index ] ?? '' }</main>` );
	const desktop = layout( 0 );
	const phone = layout( 1 );
	const result = assembleResponsiveCapture( {
		rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
	} );
	expect( cheerio.load( result.html )( 'main' ) ).toHaveLength( 1 );
} );

it( 'shows one labelled city field when its form id changes', () => {
	const layout = ( id: string ) => page( `<main id="page"><h1 id="title">Contact</h1><form id="${ id }"><div>Required${ id === 'wide' ? '' : ' ' }<label for="city">City</label><input id="city"></div></form></main>` );
	const desktop = layout( 'wide' );
	const phone = layout( 'narrow' );
	const result = assembleResponsiveCapture( {
		rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
	} );
	const $ = cheerio.load( routePhoneDocumentFragments( result.html, '/index.html' ) );
	$( `.${ DESKTOP_DOCUMENT_CLASS }, .data-blocks-engine-capture-desktop-only` ).remove();
	expect( $( 'input' ) ).toHaveLength( 1 );
	expect( $( 'label' ).attr( 'for' ) ).toBe( $( 'input' ).attr( 'id' ) );
} );

it( 'keeps the desktop search form available to later export stages', () => {
	const desktop = page( '<main id="page"><form id="search"><label for="s">Search</label><input id="s"></form><h1>Contact</h1></main>' );
	const phone = page( '<main id="page"><h1>Contact</h1></main>' );
	withParsedDocuments( () => {
		const source = readDocument( desktop );
		assembleResponsiveCapture( {
			rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
		} );
		expect( source( '#search label' ).text() ).toBe( 'Search' );
	} );
} );

it.each( [
	{
		name: 'the desktop also has a search form',
		wide: '<form id="search"><label for="s">Search</label><input id="s"></form><form id="contact-wide"><label for="fielda">City</label><input id="fielda"><button>Send</button></form>',
		narrow: '<form id="contact-narrow"><label for="fieldb">City</label><input id="fieldb"><button>Send</button></form>',
	},
	{
		name: 'a generated form id changes',
		wide: '<form id=":r1:"><label>City <input name="city"></label><p>Optional</p></form>',
		narrow: '<form id=":r2:"><label>Town <input name="city"></label><p>Required</p></form>',
	},
] )( 'keeps the phone form intact when $name', ( { wide, narrow } ) => {
	const desktop = page( `<main id="page">${ wide }</main>` );
	const phone = page( `<main id="page">${ narrow }</main>` );
	const result = assembleResponsiveCapture( {
		rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
	} );
	const $ = cheerio.load( routePhoneDocumentFragments( result.html, '/index.html' ) );
	$( `.${ DESKTOP_DOCUMENT_CLASS }, .data-blocks-engine-capture-desktop-only` ).remove();
	expect( $( 'form' ).text() ).toBe( cheerio.load( phone )( 'form' ).text() );
	expect( $( 'input' ) ).toHaveLength( 1 );
} );

it( 'keeps different labelled inputs attached despite a shared attribute', () => {
	const document = ( id: string, placeholder: string ) => `<html><body><main id="application" data-testid="page"><form><input data-testid="email" id="${ id }" placeholder="${ placeholder }"><label for="${ id }">Email</label></form></main></body></html>`;
	const result = identitySubsetMerge( document( 'input3', 'Full address' ), document( 'input6', 'Address' ) );
	const $ = cheerio.load( result?.body ?? '' );
	expect( $( 'input' ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( [ 'input3', 'input6' ] );
	expect( $( 'label' ).map( ( _, node ) => node.attribs.for ).get().sort() ).toEqual( [ 'input3', 'input6' ] );
} );

it( 'shows only the desktop fields when two phone forms wrap their email rows', () => {
	const row = ( id: string, caption = 'Email' ) => `<div><label for="${ id }">${ caption }</label><input id="${ id }"></div>`;
	const form = ( fields: string ) => `<form>${ fields }<button>Send</button></form>`;
	const desktop = page( `<main id="page">${ form( row( 'input3' ) + row( 'input4', 'City' ) ) }${ form( row( 'input6' ) ) }</main>` );
	const phone = page( `<main id="page">${ form( `<section>${ row( 'input9' ) }</section>` + row( 'input10', 'City' ) ) }${ form( `<section>${ row( 'input12' ) }</section>` ) }</main>` );
	const result = assembleResponsiveCapture( {
		rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
	} );
	const $ = cheerio.load( result.html );
	$( `.${ MOBILE_DOCUMENT_CLASS }, .data-blocks-engine-capture-mobile-only` ).remove();
	expect( $( 'form input' ).toArray().map( input => input.attribs.id ) ).toEqual( [ 'input3', 'input4', 'input6' ] );
} );

it( 'keeps matching fields distinct when the form destinations differ', () => {
	const document = ( id: string, action: string ) => `<html><body><main id="page"><form action="${ action }"><input id="${ id }"><label for="${ id }">Email</label></form></main></body></html>`;
	const result = identitySubsetMerge( document( 'field1', '/subscribe' ), document( 'field2', '/contact' ), 1023, 'mobile' );
	const $ = cheerio.load( result?.body ?? '' );
	expect( $( 'form input' ).map( ( _index, node ) => $( node ).attr( 'id' ) ).get().sort() ).toEqual( [ 'field1', 'field2' ] );
} );

it.each( [
	{ name: 'truncated prefixes', desktop: 'The same excerpt continues with more words…', mobile: 'The same excerpt…', clamped: true },
	{ name: 'different content', desktop: 'Desktop news and events…', mobile: 'Mobile offers and updates…', clamped: false },
	{ name: 'different line counts', desktop: 'The same excerpt continues…', mobile: 'The same excerpt…', clamped: false, mobileHeight: 75 },
	{ name: 'missing geometry', desktop: 'The same excerpt continues…', mobile: 'The same excerpt…', clamped: false, missing: true },
] )( 'assembles $name using captured line evidence', async ( { desktop, mobile, clamped, ...options } ) => {
	const document = ( text: string, height: number ) => `<html><head></head><body><main><h1>Shared title</h1><article><a href="/post" ${ 'missing' in options ? '' : `data-blocks-engine-capture-text-lines='[${ height },25]'` }>${ text }</a></article></main></body></html>`;
	const d = document( desktop, 50 );
	const m = document( mobile, 'mobileHeight' in options ? options.mobileHeight! : 50 ).replace( '<main>', '<main><button>Phone menu</button>' );
	const result = assembleResponsiveCapture( { rawDesktopHtml: d, rawMobileHtml: m, portableDesktopHtml: d, portableMobileHtml: m } );
	const $ = cheerio.load( result.html );
	expect( $( 'a[href="/post"]' ) ).toHaveLength( clamped ? 1 : 2 );
	if ( clamped ) {
		const excerpt = $( 'a[href="/post"]' );
		expect( excerpt.text() ).toBe( desktop.replace( /…$/, '' ) );
		expect( excerpt.attr( 'class' ) ?? '' ).not.toMatch( /capture-(?:desktop|mobile)-only/ );
		for ( const declaration of [ 'display:-webkit-box', '-webkit-box-orient:vertical', '-webkit-line-clamp:2', 'overflow:hidden' ] ) {
			expect( excerpt.attr( 'style' ) ).toContain( declaration );
		}
		const browser = await chromium.launch( { headless: true } );
		try {
			const page = await browser.newPage();
			await page.setContent( result.html );
			await page.addStyleTag( { content: 'a{width:40vw;max-width:200px;font:20px/25px monospace}' } );
			for ( const width of [ 1440, 768, 390 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				expect( await page.locator( 'a[href="/post"]' ).evaluate( node => node.getBoundingClientRect().height ) ).toBe( 50 );
			}
		} finally { await browser.close(); }
	} else {
		expect( $( '.data-blocks-engine-capture-desktop-only' ) ).toHaveLength( 1 );
		expect( $( 'a.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
	}
} );

const mediaCases = [
	[ '(min-width:768px)', 'all', '(min-width:768px)' ],
	[ 'all', '(min-width:768px)', '(min-width:768px)' ],
	[ '', '(min-width:768px)', '(min-width:768px)' ],
	[ '(min-width:768px)', '', '(min-width:768px)' ],
	[ '(min-width:768px)', 'ALL', '(min-width:768px)' ],
	[ '(min-width:768px)', 'screen', 'screen and (min-width:768px)' ],
	[ '(min-width:768px)', 'print', 'print and (min-width:768px)' ],
	[ 'screen', '(min-width:768px)', 'screen and (min-width:768px)' ],
	[ '(min-width:768px)', '(orientation:landscape)', '(min-width:768px) and (orientation:landscape)' ],
	[ '(min-width:768px)', 'orientation:landscape', '(min-width:768px) and (orientation:landscape)' ],
	[ '(a)', 'screen, print', 'screen and (a), print and (a)' ],
	[ '(a), (b)', 'screen, print', 'screen and (a), print and (a), screen and (b), print and (b)' ],
	[ '(a)', 'only screen', 'only screen and (a)' ],
	[ '(a)', 'screen and (color)', 'screen and (a) and (color)' ],
	[ '(a)', '(color) or (monochrome)', '(a) and ((color) or (monochrome))' ],
] as const;

describe( 'media query intersection (#1780)', () => {
	it.each( mediaCases )( 'combines %s with %s', ( left, right, expected ) => {
		expect( combineMediaQueries( left, right ) ).toBe( expected );
	} );

	it.each( [ [ '(a)', 'not print' ], [ 'not screen', '(a)' ], [ '(a)', 'screen, not print' ], [ 'screen', 'print' ] ] )( 'requests independent gates for %s with %s', ( left, right ) => {
		expect( combineMediaQueries( left!, right! ) ).toBeUndefined();
	} );

	it.each( [ 'all', 'screen', 'print', '(orientation:landscape)', 'screen, print', 'only screen', 'not print' ] )( 'retains source stylesheet media %s during assembly', sourceMedia => {
		const desktop = page( `<style media="${ sourceMedia }">.frame{width:1440px}</style><main>Desktop</main><nav>Wide</nav>` );
		const mobile = page( '<main>Phone</main><button>Menu</button>' );
		const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( assembled.html );
		const style = $( 'style' ).filter( ( _, node ) => $( node ).text().includes( 'width:1440px' ) );
		const combined = combineMediaQueries( '(min-width:768px)', sourceMedia );
		expect( style.attr( 'media' ) ).toBe( combined ?? sourceMedia );
		if ( combined === undefined ) expect( style.text() ).toContain( '@media (min-width:768px){' );
	} );

	it( 'emits queries that Chromium does not parse as not all', async () => {
		const browser = await chromium.launch( { headless: true } );
		try {
			const tab = await browser.newPage();
			const parsed = await tab.evaluate( queries => queries.map( query => window.matchMedia( query ).media ), mediaCases.map( ( [ , , expected ] ) => expected ) );
			expect( parsed.every( query => query !== 'not all' ) ).toBe( true );
		} finally { await browser.close(); }
	} );
} );

it( 'projects viewport-dependent pagination classes through equivalent and correspondence trees', async () => {
	const page = ( hiddenFrom: number, extra = '' ) => `<html><head><style>.cell{display:inline-block;width:80px;height:40px}.is-hidden{display:none}</style></head><body><h1>Gallery</h1>${ extra }<div class="grid">${ [ 1, 2, 3, 4 ].map( n => `<div class="cell${ n >= hiddenFrom ? ' is-hidden' : '' }"><img src="cover-${ n }.png" alt="Cover ${ n }"></div>` ).join( '' ) }</div><p>More covers</p></body></html>`;
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		// Exercise anonymous correspondence and stable-id reconciliation, with
		// and without the sweep's already-projected phone state. A phone-only
		// sibling before matched content must never duplicate that content.
		const alias = 'data-blocks-engine-capture-width-class-0123456789ab';
		for ( const identified of [ false, true ] ) for ( const widthAlias of [ false, true ] ) for ( const extra of [ '', '<aside>Phone pagination</aside>', '<button class="menu-toggle">Menu</button>' ] ) {
			const aliasCss = `<style>@media(max-width:767px){.cell:is(.is-hidden,.${ alias }){display:none}}</style>`;
			const identify = ( html: string ) => identified ? html.replace( '<body>', '<body><main id="gallery">' ).replace( '</body>', '</main></body>' ) : html;
			const desktop = identify( widthAlias ? page( 3 ).replace( 'class="cell"><img src="cover-2', `class="cell ${ alias }"><img src="cover-2` ).replace( '</head>', `${ aliasCss }</head>` ) : page( 3 ) );
			const mobile = identify( widthAlias ? page( 2, extra ).replace( '</head>', `${ aliasCss }</head>` ) : page( 2, extra ) );
			expect( documentsDiffer( desktop, mobile ) ).toBe( true );
			const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
			expect( assembly.evidence?.variants ).toBe( 1 );
			const $ = cheerio.load( assembly.html );
			expect( $( '.grid' ) ).toHaveLength( 1 );
			expect( $( '.cell' ) ).toHaveLength( 4 );
			expect( $( '.grid,p' ).toArray().some( node => ( $( node ).attr( 'class' ) ?? '' ).includes( 'responsive-class-' ) ) ).toBe( false );
			if ( widthAlias ) expect( $( `.cell.${ alias }` ) ).toHaveLength( 1 );
			for ( const [ width, visible ] of [ [ 1440, [ 'Cover 1', 'Cover 2' ] ], [ 390, [ 'Cover 1' ] ] ] as const ) {
				await tab.setViewportSize( { width, height: 800 } );
				await tab.setContent( assembly.html );
				expect( await tab.$$eval( 'img', images => images.filter( image => image.getClientRects().length > 0 ).map( image => image.alt ) ), `${ extra }: ${ width }px` ).toEqual( visible );
				if ( extra ) expect( await tab.locator( 'button,aside' ).isVisible() ).toBe( width === 390 );
			}
		}
	} finally {
		await browser.close();
	}
} );

it( 'keeps swept pagination sheets active with inline or linked phone sheets (#1825)', async () => {
	const alias = 'data-blocks-engine-capture-width-class-0123456789ab';
	const base = '.cell{display:inline-block;width:80px;height:40px}.cell.is-hidden{display:none}';
	const sheets = {
		inline: `<style>${ base }</style>`,
		linked: `<link rel="stylesheet" href="data:text/css,${ encodeURIComponent( base ) }">`,
	};
	const cells = ( classes: string[] ) => `<h1>Gallery</h1><div class="grid">${ classes.map( ( token, index ) => `<div class="cell ${ token }"><img src="cover-${ index }.png" alt="Cover ${ index + 1 }"></div>` ).join( '' ) }</div><p>More covers</p>`;
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		for ( const desktopSheet of Object.values( sheets ) ) {
			const $ = cheerio.load( `<html><head>${ desktopSheet }</head><body>${ cells( [ '', alias, 'is-hidden', 'is-hidden' ] ) }</body></html>` );
			$( 'body' ).attr( 'data-blocks-engine-capture-width-class-contracts', JSON.stringify( [ { token: 'is-hidden', alias, media: '(max-width:767px)' } ] ) );
			const desktop = projectViewportClassRules( $.html(), () => ( { css: base, url: 'https://example.test/site.css' } ) );
			expect( cheerio.load( desktop )( `style[${ VIEWPORT_CLASS_RULES_ATTRIBUTE }]` ) ).toHaveLength( 1 );
			for ( const [ kind, phoneSheet ] of Object.entries( sheets ) ) {
				const mobile = `<html><head>${ phoneSheet }</head><body>${ cells( [ '', 'is-hidden', 'is-hidden', 'is-hidden' ] ) }</body></html>`;
				const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
				expect( cheerio.load( assembly.html )( '.cell' ) ).toHaveLength( 4 );
				for ( const [ width, visible ] of [ [ 1440, [ 'Cover 1', 'Cover 2' ] ], [ 390, [ 'Cover 1' ] ] ] as const ) {
					await tab.setViewportSize( { width, height: 800 } );
					await tab.setContent( assembly.html );
					expect( await tab.$$eval( 'img', images => images.filter( image => image.getClientRects().length > 0 ).map( image => image.alt ) ), `${ kind } at ${ width }px` ).toEqual( visible );
				}
			}
		}
	} finally { await browser.close(); }
} );

it( 'treats a width-projected copy of a linked sheet as that sheet for the phone document', () => {
	const alias = 'data-blocks-engine-capture-width-class-0123456789ab';
	const css = '.cell{display:inline-block}.cell.is-hidden{display:none}';
	const link = '<link rel="stylesheet" href="https://example.test/theme.css">';
	const cells = ( classes: string[] ) => `<div class="grid">${ classes.map( token => `<div class="cell ${ token }"><img src="c.png" alt="Cover"></div>` ).join( '' ) }</div>`;
	const $ = cheerio.load( `<html><head>${ link }</head><body>${ cells( [ '', alias, 'is-hidden' ] ) }</body></html>` );
	$( 'body' ).attr( 'data-blocks-engine-capture-width-class-contracts', JSON.stringify( [ { token: 'is-hidden', alias, media: '(max-width:767px)' } ] ) );
	const desktop = projectViewportClassRules( $.html(), () => ( { css, url: 'https://example.test/theme.css' } ) );
	const mobile = `<html><head>${ link }</head><body><nav>Phone menu</nav>${ cells( [ '', 'is-hidden', 'is-hidden' ] ) }</body></html>`;
	const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembly.hasMobileDocument ).toBe( true );
	expect( assembly.html ).not.toContain( '@import' );
} );

it( 'retains native roots for profile-specific root classes with disclosure state', () => {
	const desktop = '<html><head></head><body class="wide"><h1>Gallery</h1><button aria-expanded="false">Menu</button></body></html>';
	const mobile = desktop.replace( 'class="wide"', 'class="phone"' ).replace( '</h1>', '</h1><aside>Phone navigation</aside>' );
	const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembly.evidence ).toMatchObject( { variants: 2, outcome: 'dual-structural' } );
} );

it( 'reconciles profile-specific root classes when the only expanded state is a listbox trigger', () => {
	const desktop = '<html><head></head><body class="site"><main id="contact"><h1>Contact</h1><form id="form"><input id="name" name="name"><button id="code" type="button" aria-haspopup="listbox" aria-expanded="false">Country code</button><input id="phone" name="phone" type="tel"></form></main></body></html>';
	const mobile = desktop.replace( 'class="site"', 'class="site phone"' ).replace( '</h1>', '</h1><p id="call">Tap to call</p>' );
	const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset', mobileOnlyElements: 1 } );
	expect( cheerio.load( assembly.html )( 'form' ) ).toHaveLength( 1 );
} );

it.each( [ 'phone', 'desktop' ] )( 'ships a form once when the %s layout splits a field row the other viewport shares', async ( split ) => {
	const cell = ( column: string, inner: string ) => `<div style="grid-column:${ column }">${ inner }</div>`;
	const row = ( cells: string ) => `<div class="row" style="display:grid;grid-template-columns:repeat(12,1fr)">${ cells }</div>`;
	const field = ( id: string, column: string ) => cell( column, `<label id="${ id }-label" for="${ id }">${ id }</label><input id="${ id }" name="${ id }">` );
	const form = ( rows: string ) => `<html><head><style>.rows{display:flex;flex-direction:column;gap:10px}label{display:block}</style></head><body><main id="contact"><form id="order"><div class="rows">${ rows }</div></form></main></body></html>`;
	const message = row( cell( '1 / span 12', '<textarea id="message" name="message"></textarea>' ) );
	const shared = form( row( field( 'first', '1 / span 6' ) + field( 'last', '7 / span 6' ) ) + message );
	const stacked = form( row( field( 'first', '1 / span 12' ) ) + row( field( 'last', '1 / span 12' ) ) + message );
	const [ desktop, mobile ] = split === 'phone' ? [ shared, stacked ] : [ stacked, shared ];
	const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
	expect( assembly.evidence?.divergedComponents ?? 0 ).toBe( 0 );
	const $ = cheerio.load( assembly.html );
	expect( $( 'form' ) ).toHaveLength( 1 );
	expect( $( 'input, textarea' ).toArray().map( node => $( node ).attr( 'name' ) ) ).toEqual( [ 'first', 'last', 'message' ] );
	// Moved desktop nodes keep the capture address interactions resolve; the
	// phone split moves none, its cells stay in the desktop row.
	const source = cheerio.load( desktop );
	const addressed = $( '[data-blocks-engine-capture-source-selector]' ).toArray();
	expect( addressed.length > 0 ).toBe( split === 'desktop' );
	for ( const node of addressed ) {
		expect( source( $( node ).attr( 'data-blocks-engine-capture-source-selector' )! ).text() ).toBe( $( node ).text() );
	}
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.setContent( assembly.html );
		const boxes = () => tab.evaluate( () => [ 'first', 'last', 'message' ].map( id => {
			const box = document.getElementById( id )!.getBoundingClientRect();
			return { left: Math.round( box.left ), top: Math.round( box.top ) };
		} ) );
		for ( const [ width, sideBySide ] of [ [ 1440, split === 'phone' ], [ 390, split === 'desktop' ] ] as const ) {
			await tab.setViewportSize( { width, height: 900 } );
			const [ first, last, text ] = await boxes();
			if ( sideBySide ) expect( [ last.top, last.left > first.left ] ).toEqual( [ first.top, true ] );
			else expect( [ last.left, last.top > first.top ] ).toEqual( [ first.left, true ] );
			expect( text.top ).toBeGreaterThan( last.top );
		}
	} finally {
		await browser.close();
	}
} );

it.each( [ 'desktop', 'phone' ] )( 'ships a control once when only the %s layout wraps it in an extra element', async ( wrapped ) => {
	// One viewport anchors a country-code popover next to its trigger; the other renders the trigger bare.
	const trigger = '<button class="code" type="button">+1</button>';
	const bare = `<span class="prefix">${ trigger }</span>`;
	const anchored = `<span class="prefix"><span class="anchor" style="display:flex;align-items:center;padding-left:24px">${ trigger }<div class="panel" hidden><div role="listbox"><div role="option">Canada</div></div></div></span></span>`;
	const form = ( prefix: string ) => `<html><head><style>.prefix{display:flex}</style></head><body><main id="contact"><form id="order"><div class="field"><label for="phone">Phone</label>${ prefix }<input id="phone" name="phone" type="tel"></div></form></main></body></html>`;
	const [ desktop, mobile ] = wrapped === 'desktop' ? [ form( anchored ), form( bare ) ] : [ form( bare ), form( anchored ) ];
	const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
	const $ = cheerio.load( assembly.html );
	expect( $( 'button' ) ).toHaveLength( 1 );
	expect( $( 'button' ).closest( '[class*="-only"]' ) ).toHaveLength( 0 );
	expect( $( '[role="listbox"]' ) ).toHaveLength( 1 );
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		const box = () => tab.evaluate( () => {
			const rect = document.querySelector( 'button' )!.getBoundingClientRect();
			return [ rect.left, rect.top, rect.width, rect.height ].map( Math.round );
		} );
		for ( const [ width, source ] of [ [ 1440, desktop ], [ 390, mobile ] ] as const ) {
			await tab.setViewportSize( { width, height: 900 } );
			await tab.setContent( source );
			const expected = await box();
			await tab.setContent( assembly.html );
			expect( await box() ).toEqual( expected );
		}
	} finally {
		await browser.close();
	}
} );

it.each( [ 'phone', 'desktop' ] )( 'keeps each regrouped field cell under one row wrapper when the %s layout splits rows', async ( split ) => {
	// A builder form: each row is a grid with a label track and a field track,
	// rows stack in a flex column, and the finer layout gives each field its own row.
	const cell = ( id: string, row: number, column: string, inner: string ) => `<div class="cell ${ id }-cell" style="grid-row:${ row } / span 1;grid-column:${ column }">${ inner }</div>`;
	const field = ( id: string, column: string, control = `<input id="${ id }" name="${ id }">` ) =>
		cell( `${ id }-label`, 1, column, `<label for="${ id }">${ id }</label>` ) + cell( id, 2, column, control );
	const row = ( cells: string ) => `<div class="row" style="display:grid;grid-auto-rows:minmax(min-content, max-content) 1fr;width:100%">${ cells }</div>`;
	const form = ( rows: string ) => `<!doctype html><html><head><style>body,div{margin:0}#page :where(.other)-layer{display:block}.cols{display:flex;flex-direction:column;gap:var(--row-spacing,24px)}.row{grid-template-columns:repeat(12,minmax(0,1fr));column-gap:16px}input,textarea{display:block;width:100%;box-sizing:border-box}textarea{height:120px}</style></head><body><form id="order"><div class="cols">${ rows }</div></form></body></html>`;
	const note = '<textarea id="note" name="note"></textarea>';
	const shared = form( row( field( 'first', '1 / span 6' ) + field( 'note', '7 / span 6', note ) ) + row( field( 'email', '1 / span 12' ) ) );
	const stacked = form( row( field( 'first', '1 / span 12' ) ) + row( field( 'note', '1 / span 12', note ) ) + row( field( 'email', '1 / span 12' ) ) );
	const [ desktop, mobile ] = split === 'phone' ? [ shared, stacked ] : [ stacked, shared ];
	const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
	const $ = cheerio.load( assembly.html );
	expect( $( 'input, textarea' ).toArray().map( node => $( node ).attr( 'name' ) ) ).toEqual( [ 'first', 'note', 'email' ] );
	// Both captures hold every cell one row wrapper below the column stack.
	expect( $( '.cell' ).toArray().map( node => $( node ).parent().parent().hasClass( 'cols' ) ) ).toEqual( Array( 6 ).fill( true ) );
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		const boxes = ( html: string ) => tab.setContent( html ).then( () => tab.evaluate( () => Array.from( document.querySelectorAll( '.cell' ), node => {
			const box = node.getBoundingClientRect();
			return [ node.classList[ 1 ], Math.round( box.left ), Math.round( box.top ), Math.round( box.width ), Math.round( box.height ) ].join( ' ' );
		} ) ) );
		for ( const [ width, source ] of [ [ 1440, desktop ], [ 390, mobile ] ] as const ) {
			await tab.setViewportSize( { width, height: 900 } );
			expect( await boxes( assembly.html ), `${ width }px` ).toEqual( await boxes( source ) );
		}
	} finally {
		await browser.close();
	}
} );

describe( 'blockPreludes', () => {
	it( 'matches the block-prelude regular expression in one linear pass', () => {
		const samples = [ '', '{', 'a{', ';a{b}c;d{', '@media (x){.a,#b{c:d}}', 'a\n{b{c}}', '}}{{;;', `.a{background:url(data:image/png;base64,${ 'Q'.repeat( 4096 ) })}.b{` ];
		for ( const css of samples ) expect( blockPreludes( css ) ).toBe( css.match( /[^{};]+\{/g )?.join( '\n' ) ?? '' );
		// A long run that opens no block made the expression rescan every start position.
		const started = performance.now();
		expect( blockPreludes( `a:${ 'x'.repeat( 200_000 ) };b{` ) ).toBe( 'b{' );
		expect( performance.now() - started ).toBeLessThan( 200 );
	} );
} );

describe( 'responsive identity CSS recovery', () => {
	it( 'aliases exact attribute id selectors to the renamed phone copy', () => {
		const renamed = new Map( [ [ 'target', 'target--data-blocks-engine-capture-mobile' ] ] );
		const css = '[data-mesh-id=g] > [id="target"] { position: relative } [id^="target"] { top: 0 } [id="target" i] { left: 0 }';
		const projected = projectResponsiveIdentityCss( css, renamed, false );
		expect( projected ).toContain( '[data-mesh-id=g] > :is([id="target"],[id="target--data-blocks-engine-capture-mobile"])' );
		expect( projected ).toContain( '[id^="target"]' );
		expect( projected ).toContain( '[id="target" i]' );
	} );

	it( 'preserves browser-recovered declarations and priorities through projection and scoping', async () => {
		const css = '#target { display: none; !important } #next { color: red; !important; opacity: .5; color: green !important; content: "!important" } #next { color: blue }';
		const browser = await chromium.launch();
		try {
			const source = await browser.newPage();
			await source.setContent( page( '<div id="target"></div><div id="next"></div>', `<style>${ css }</style>` ) );
			const styles = async ( browserPage: typeof source, ids: string[] ) => browserPage.evaluate( ( targets ) => targets.map( id => {
				const style = getComputedStyle( document.getElementById( id )! );
				return { display: style.display, color: style.color, opacity: style.opacity, content: style.content };
			} ), ids );
			const expected = await styles( source, [ 'target', 'next' ] );
			expect( expected[ 0 ].display ).toBe( 'none' );
			expect( expected[ 1 ] ).toMatchObject( { color: 'rgb(0, 128, 0)', opacity: '0.5', content: '"!important"' } );
			const projected = projectResponsiveIdentityCss( css, new Map( [ [ 'target', 'phone-target' ], [ 'next', 'phone-next' ] ] ), false );
			const scoped = scopeCss( projected, { scope: '.copy' } );
			const copy = await browser.newPage();
			await copy.setContent( page( '<div class="copy"><div id="phone-target"></div><div id="phone-next"></div></div><div id="next"></div>', `<style>${ scoped }</style>` ) );
			expect( await styles( copy, [ 'phone-target', 'phone-next' ] ) ).toEqual( expected );
			expect( ( await styles( copy, [ 'next' ] ) )[ 0 ].opacity ).toBe( '1' );
		} finally {
			await browser.close();
		}
	} );

	// An invalid selector list makes the browser drop the whole rule. Projection
	// leaves that rule inert as authored and still projects every other rule.
	it( 'leaves a browser-dropped rule with an invalid selector list as authored', async () => {
		const invalid = '.form input:not:[type="submit"], .form textarea { color: red }';
		const css = `#target { color: green } ${ invalid }`;
		const projected = projectResponsiveIdentityCss( css, new Map( [ [ 'target', 'phone-target' ] ] ), false );
		expect( projected ).toContain( ':is(#target,#phone-target)' );
		expect( projected ).toContain( invalid );
		const browser = await chromium.launch();
		try {
			const color = async ( styles: string, body: string ) => {
				const browserPage = await browser.newPage();
				await browserPage.setContent( page( body, `<style>${ styles }</style>` ) );
				return browserPage.evaluate( () => [ 'phone-target', 'field' ].map( id => getComputedStyle( document.getElementById( id )! ).color ) );
			};
			const markup = '<div id="phone-target"></div><form class="form"><textarea id="field"></textarea></form>';
			const source = await color( css.replace( '#target', '#phone-target' ), markup );
			expect( source[ 1 ] ).not.toBe( 'rgb(255, 0, 0)' );
			expect( await color( projected, markup ) ).toEqual( source );
		} finally {
			await browser.close();
		}
	} );

	it( 'uses the shared stray delimiter recovery during identity projection', () => {
		const projected = projectResponsiveIdentityCss( '#target { --shadow: 0px;); --width: 1px; ]; color: red }', new Map( [ [ 'target', 'phone-target' ] ] ), false );
		expect( projected ).toContain( ':is(#target,#phone-target)' );
		expect( projected ).toContain( '--width: 1px' );
		expect( projected ).toContain( 'color: red' );
	} );

	it( 'preserves identity-free CSS and rejects unsupported syntax requiring identity projection', () => {
		const css = '.x { color: red !important; content: "!important" }';
		expect( projectResponsiveIdentityCss( css, new Map(), false ) ).toBe( css );
		const unrelated = '.x { color: red; broken; opacity: .5 }';
		expect( projectResponsiveIdentityCss( unrelated, new Map(), false ) ).toBe( unrelated );
		expect( () => projectResponsiveIdentityCss( '#target { color: red; broken; opacity: .5 }', new Map( [ [ 'target', 'phone-target' ] ] ), false ) ).toThrow();
	} );
} );

afterEach( () => {
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

function page( body: string, head = '', bodyAttributes = '' ): string {
	return `<html><head>${ head }</head><body${ bodyAttributes }>${ body }</body></html>`;
}

async function expectStylesheetParity( desktop: string, mobile: string, assembled: string, properties: string[], expectedPhone?: string[], selector = 'main' ): Promise<void> {
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.route( 'https://fixture.test/**', route => route.fulfill( { contentType: 'text/css', body: '.target{font-size:18px}' } ) );
		for ( const width of [ 390, 768, 1440 ] ) {
			await tab.setViewportSize( { width, height: 900 } );
			const measure = async ( html: string ) => {
				await tab.setContent( html );
				return tab.locator( selector ).evaluate( ( node, names ) => {
					const css = getComputedStyle( node );
					return names.map( name => css.getPropertyValue( name ) );
				}, properties );
			};
			const expected = await measure( width < 1200 ? mobile : desktop );
			if ( width < 1200 && expectedPhone ) expect( expected ).toEqual( expectedPhone );
			expect( await measure( assembled ), `computed styles at ${ width }px` ).toEqual( expected );
		}
	} finally { await browser.close(); }
}

it( 'preserves author html and body box styles in dual assembly (#1554)', async () => {
	const styles = 'html{margin:3px}body{max-width:1200px;margin:0 auto;padding:1.5rem 1rem 4rem}';
	const desktop = page( '<main>Desktop</main>', `<style>${ styles }</style>` );
	const mobile = page( '<main>Phone</main><aside>Phone-only</aside>', `<style>${ styles }</style>` );
	const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembled.evidence?.outcome ).toBe( 'dual-structural' );
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.setContent( assembled.html );
		for ( const width of [ 390, 768, 1440 ] ) {
			await tab.setViewportSize( { width, height: 900 } );
			expect( await tab.locator( 'body' ).evaluate( node => {
				const css = getComputedStyle( node );
				return [ css.paddingTop, css.paddingRight, css.paddingBottom, css.maxWidth ];
			} ) ).toEqual( [ '24px', '16px', '64px', '1200px' ] );
		}
	} finally { await browser.close(); }
} );

it( 'keeps body styles single-owned and width-local in dual assembly (#1312)', async () => {
	const desktop = page( '<style>.frame{width:1440px}</style><div class="frame"><p>Desktop</p><nav>a</nav></div>' );
	const mobile = page( '<style>.frame{width:402px}</style><div class="frame"><p>Phone</p><button>menu</button></div>' );
	const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembled.evidence?.outcome ).toBe( 'dual-structural' );
	const $ = cheerio.load( assembled.html );
	expect( $( 'style' ).filter( ( _, node ) => $( node ).text().includes( 'width:1440px' ) ) ).toHaveLength( 1 );
	expect( $( 'style' ).filter( ( _, node ) => $( node ).text().includes( 'width:402px' ) ) ).toHaveLength( 1 );
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.setContent( assembled.html );
		for ( const [ width, expected ] of [ [ 1440, '1440px' ], [ 390, '402px' ] ] as const ) {
			await tab.setViewportSize( { width, height: 900 } );
			expect( await tab.locator( '.frame:visible' ).evaluate( node => getComputedStyle( node ).width ) ).toBe( expected );
		}
	} finally { await browser.close(); }
} );

it( 'keeps body-linked stylesheets width-local in dual assembly (#1602)', async () => {
	// Duda links each device's stylesheet from the body; the later phone sheet must not win on desktop.
	const sheet = ( css: string ) => `<link rel="stylesheet" href="data:text/css,${ encodeURIComponent( css ) }">`;
	// Its desktop sheet also hides phone rows through the body id it shares with the phone document.
	const desktop = page( `${ sheet( '.frame{width:1200px}#root.site .phone-row{display:none}' ) }<div class="frame"><p>Desktop</p><nav>a</nav></div><p class="phone-row">Phone row</p>`, '', ' id="root" class="site wide"' );
	const mobile = page( `${ sheet( '.frame{width:291px}' ) }<div class="frame"><p>Phone</p><button>menu</button></div>`, '', ' id="root" class="site narrow"' );
	const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembled.evidence?.outcome ).toBe( 'dual-structural' );
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		await tab.setContent( assembled.html );
		for ( const [ width, expected ] of [ [ 1440, '1200px' ], [ 390, '291px' ] ] as const ) {
			await tab.setViewportSize( { width, height: 900 } );
			expect( await tab.locator( '.frame:visible' ).evaluate( node => getComputedStyle( node ).width ), `${ width }px` ).toBe( expected );
			expect( await tab.locator( '.phone-row:visible' ).count(), `${ width }px` ).toBe( 0 );
		}
	} finally { await browser.close(); }
} );

it( 'keeps body stylesheets shared by every document once and unconditional (#1687)', () => {
	const links = '<link rel="stylesheet" href="/shared.css" data-original="kept"><link rel="stylesheet" href="/print.css" media="print">';
	const desktop = page( `<p>Before</p>${ links }<main>Desktop</main><nav>Wide</nav><link rel="stylesheet" href="/partial.css"><link rel="stylesheet" href="/media.css" media="screen">` );
	const mobile = page( `${ links }<main>Phone</main><button>Menu</button><link rel="stylesheet" href="/partial.css"><link rel="stylesheet" href="/media.css" media="print">` );
	const middle = page( `${ links }<main>Tablet</main><aside>Middle</aside><link rel="stylesheet" href="/media.css" media="screen">` );
	for ( const middles of [ [], [ { html: middle, minWidth: 768, maxWidth: 1199 } ] ] ) {
		const assembled = assembleResponsiveCapture( {
			rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile,
			portableMiddleHtml: middles,
		} );
		const $ = cheerio.load( assembled.html );
		for ( const href of [ '/shared.css', '/print.css' ] ) {
			const link = $( `link[href="${ href }"]` );
			expect( link ).toHaveLength( 1 );
			expect( link.closest( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 1 );
			expect( $( 'style' ).text() ).not.toContain( href );
		}
		expect( $( 'link[href="/shared.css"]' ).attr( 'data-original' ) ).toBe( 'kept' );
		expect( $( 'link[href="/shared.css"]' ).prev().text() ).toBe( 'Before' );
		expect( $( 'link[href="/shared.css"]' ).attr( 'media' ) ).toBeUndefined();
		expect( $( 'link[href="/print.css"]' ).attr( 'media' ) ).toBe( 'print' );
		expect( $( 'link[href="/media.css"]' ) ).toHaveLength( 0 );
		expect( $( 'style' ).text() ).toContain( '@import url("/media.css")' );
		expect( $( 'link[href="/partial.css"]' ) ).toHaveLength( middles.length ? 0 : 1 );
	}
} );

it.each( [ false, true ] )( 'scopes body styles after single-document projection (subset=%s)', subset => {
	const desktop = page( '<style>.frame{width:1440px}</style><main id="frame" class="frame" style="height:40px">Content</main>' );
	const mobile = page( `<style>.frame{width:402px}</style><main id="frame" class="frame" style="height:20px">Content</main>${ subset ? '<aside id="phone">Phone</aside>' : '' }` );
	const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	expect( assembled.evidence?.outcome ).toBe( subset ? 'collapsed-identity-subset' : 'collapsed-equivalent' );
	const $ = cheerio.load( assembled.html );
	const desktopStyles = $( 'style' ).filter( ( _, node ) => $( node ).text().includes( 'width:1440px' ) );
	expect( desktopStyles ).toHaveLength( 1 );
	expect( desktopStyles.attr( 'media' ) ).toBe( '(min-width:768px)' );
} );

describe( 'counterpart stylesheet deltas (#1286)', () => {
	it( 'replays only alias-changed nodes from byte-identical Framer SSR sheets', async () => {
		const common = '.framer-84zrh{display:flex;gap:40px;width:900px;height:90px}.framer-1vf3dh3{width:1px}';
		const variant = '.framer-84zrh.framer-v-13gjlia{gap:24px;width:390px;height:76px}' +
			'.framer-84zrh.framer-v-13gjlia .framer-1vf3dh3{flex:0 0 auto;width:100%}' +
			'@supports (display:flex){.framer-84zrh.framer-v-13gjlia{align-items:center}}' +
			'.framer-84zrh.framer-v-13gjlia .logo{height:20px}';
		// Common nodes after the aliased rules must not inflate the replay.
		const tail = '@media (min-width:300px){.unrelated{color:green}}.unrelated{padding:4px}';
		const head = `<style data-framer-css-ssr-minified>${ common + variant + tail }</style>`;
		const markup = ( classes: string ) => `<main id="header" class="framer-84zrh ${ classes }"><a id="logo" class="framer-1vf3dh3 logo">Logo</a></main>`;
		const desktop = page( markup( 'framer-v-desktop' ), head );
		const mobile = page( markup( 'framer-v-13gjlia' ).replace( '</main>', '<span id="phone-only">Phone menu</span></main>' ), head );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile, switchWidth: 1199 } );
		expect( result.hasMobileDocument ).toBe( false );
		const $ = cheerio.load( result.html );
		const alias = $( '#header' ).attr( 'class' )!.split( /\s+/ ).find( token => token.startsWith( 'data-blocks-engine-capture-responsive-class-' ) );
		expect( alias ).toBeDefined();
		expect( $( 'style[media="(max-width:1199px)"]' ).text() ).toBe( variant.replaceAll( 'framer-v-13gjlia', alias! ) );
		expect( $( 'style:not([media])' ).text() ).toContain( common + variant + tail );
		await expectStylesheetParity( desktop, mobile, result.html, [ 'gap', 'width', 'height' ], [ '24px', '390px', '76px' ] );
		await expectStylesheetParity( desktop, mobile, result.html, [ 'width' ], [ '390px' ], '#logo' );
	} );
	it.each( [
		{ name: 'desktop duplicate keys', desktop: '.a{margin:0}.a{margin:0}', mobile: '.a{margin:0}', attributes: '' },
		{ name: 'phone duplicate keys', desktop: '.a{margin:0}', mobile: '.a{margin:0}.a{margin:0}', attributes: '' },
		{ name: 'reordered common nodes', desktop: '.a{margin:0}@media (min-width:300px){.b{padding:0}}', mobile: '@media (min-width:300px){.b{padding:0}}.a{margin:0}', attributes: '' },
		{ name: 'unaligned sheet layout', desktop: '.a{margin:0}', mobile: '.a{margin:0}', attributes: ' data-other' },
		... [ '@import "a.css";', '@layer base;', '@layer base{.b{padding:0}}', '@charset "UTF-8";' ].map( rule => ( {
			name: rule, desktop: `${ rule }.a{margin:0}`, mobile: `${ rule }.a{margin:0}`, attributes: '',
		} ) ),
	] )( 'retains full replay for $name', ( { desktop: base, mobile: phone, attributes } ) => {
		const desktop = page( '<main>Hello</main>', `<style>${ base }.target{color:red}</style>` );
		const mobileCss = `${ phone }.target{color:blue}`;
		const mobile = page( '<main>Hello</main>', `<style${ attributes }>${ mobileCss }</style>` );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( result.html );
		expect( $( 'style[media="(max-width:767px)"]' ).text() ).toBe( mobileCss );
	} );

	it( 'keeps later common rules after a mobile delta, including overlapping selectors', () => {
		const desktopCss = '.common{margin:0}.target{color:red}.target.special{color:green}';
		const mobileCss = '.common{margin:0}.target{color:blue}.target.special{color:green}';
		const desktop = page( '<main class="target special common">Hello</main>', `<style>${ desktopCss }</style>` );
		const mobile = page( '<main class="target special common">Hello</main>', `<style>${ mobileCss }</style>` );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( result.html );
		expect( $( 'style[media="(max-width:767px)"]' ).text() ).toBe( '.target{color:blue}.target.special{color:green}' );
	} );

	it( 'measures the Framer SSR replay and preserves computed styles', async () => {
		const common = Array.from( { length: 9 }, ( _, i ) => [
			`.rule-${ i }{margin-left:${ i }px}`,
			`@supports not (color:color(display-p3 1 1 1)){.rule-${ i }{color:rgb(1,2,3)}}`,
			`@media (min-width:${ 200 + i * 10 }px){.rule-${ i }{border-left-width:${ i }px}}`,
		].join( '' ) ).join( '' ) + '@font-face{font-family:fixture;src:local(Arial)}@keyframes fixture{from{opacity:0}to{opacity:1}}';
		const desktopCss = `${ common }.target{color:red}.added{padding:3px}@media (min-width:300px){.target{letter-spacing:1px}}`;
		const delta = '.target{color:blue}.added{padding:7px}@media (min-width:300px){.target{letter-spacing:2px}}';
		const mobileCss = common + delta;
		const links = '<link rel="stylesheet" href="https://fixture.test/a.css"><link rel="stylesheet" href="https://fixture.test/b.css">';
		const markup = '<main class="target added rule-4">Hello</main>';
		const desktop = page( markup, `${ links }<style data-framer-css-ssr-minified>${ desktopCss }</style>` );
		const mobile = page( markup, `${ links }<style data-framer-css-ssr-minified>${ mobileCss }</style>` );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile, switchWidth: 1199 } );
		const $ = cheerio.load( result.html );
		const phoneCss = $( 'style[media="(max-width:1199px)"]' ).text();
		// Only the two changed flat rules and changed media block replay;
		// identical conditional blocks, font faces and keyframes stay common.
		expect( phoneCss ).toBe( delta );
		expect( Buffer.byteLength( phoneCss ) ).toBeLessThan( Buffer.byteLength( mobileCss ) / 10 );
		expect( $( 'link' ) ).toHaveLength( 2 );
		await expectStylesheetParity( desktop, mobile, result.html, [ 'color', 'padding', 'margin-left', 'font-size', 'letter-spacing' ], [ 'rgb(0, 0, 255)', '7px', '4px', '18px', '2px' ] );
	} );
} );

describe( 'moved body class selectors', () => {
	it.each( [ true, false ] )( 'rewrites moved compounds with shared styles=%s', shared => {
		const css = 'body.desk .grid{display:flex} body.mob .grid{display:block} body.page{margin:0} body.desk > .grid{gap:2px} body.page.desk[data-layout]:hover > .grid{gap:3px}';
		const desktop = page( '<div class="grid"><div>a</div><div>b</div></div>', `<style>${ css }</style>`, ' class="page desk"' );
		const mobile = page( '<section class="grid">a</section>', `<style>${ css }${ shared ? '' : '.grid{color:red}' }</style>`, ' class="page mob"' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( assembly.html );
		const styles = $( 'style' ).map( ( _, node ) => $( node ).text() ).get().join( '\n' );
		expect( assembly.hasMobileDocument ).toBe( true );
		expect( styles ).toContain( `.${ DESKTOP_DOCUMENT_CLASS }.desk .grid` );
		expect( styles ).toContain( `.${ MOBILE_DOCUMENT_CLASS }.mob .grid` );
		expect( styles ).toContain( 'body.page{margin:0}' );
		expect( styles ).toContain( `.${ DESKTOP_DOCUMENT_CLASS }.desk > .grid` );
		expect( styles ).toContain( `.${ DESKTOP_DOCUMENT_CLASS }.page.desk[data-layout]:hover > .grid` );
		expect( styles ).not.toContain( 'body.desk' );
	} );
} );

function wrappers( html: string ): { desktop: number; mobile: number } {
	const $ = cheerio.load( html );
	return {
		desktop: $( `.${ DESKTOP_DOCUMENT_CLASS }` ).length,
		mobile: $( `.${ MOBILE_DOCUMENT_CLASS }` ).length,
	};
}

function evidenceMatchesTree( assembly: ResponsiveAssembly ): void {
	const shipped = wrappers( assembly.html );
	if ( assembly.evidence === undefined ) {
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( shipped.desktop + shipped.mobile ).toBe( 0 );
		return;
	}
	expect( assembly.hasMobileDocument ).toBe( assembly.evidence.outcome === 'dual-structural' );
	expect( assembly.evidence.variants ).toBe( assembly.hasMobileDocument ? 2 : 1 );
	if ( assembly.hasMobileDocument ) {
		expect( shipped.desktop ).toBe( 1 );
		expect( shipped.mobile ).toBe( 1 );
	} else {
		expect( shipped.desktop ).toBe( 0 );
		expect( shipped.mobile ).toBe( 0 );
	}
}

describe( 'assembleResponsiveCapture', () => {
	it.each( [
		[ 'label input', 'small label input' ],
		[ 'input label', 'input small label' ],
		[ 'input label small', 'input small label' ],
	] )( 'preserves phone hint order from %s to %s', ( desktop, phone ) => {
		const form = ( id: string, order: string ) => {
			const fields = order.split( ' ' ).map( tag => tag === 'small' ? '<small>Help</small>' :
				tag === 'input' ? `<input id="${ id }">` : `<label for="${ id }">Email</label>` );
			return page( `<main id="page"><form><div>${ fields.join( '' ) }</div></form></main>` );
		};
		const wide = form( 'wide1', desktop ), narrow = form( 'small1', phone );
		const result = assembleResponsiveCapture( {
			rawDesktopHtml: wide, portableDesktopHtml: wide, rawMobileHtml: narrow, portableMobileHtml: narrow, switchWidth: 767,
		} );
		const $ = cheerio.load( result.html );
		$( `.${ DESKTOP_DOCUMENT_CLASS }, .data-blocks-engine-capture-desktop-only` ).remove();
		expect( $( 'form div' ).children().toArray().map( node => node.tagName ) ).toEqual( phone.split( ' ' ) );
		expect( $( 'label' ).attr( 'for' ) ).toBe( $( 'input' ).attr( 'id' ) );
	} );

	it( 'ships one island when captures differ only in equivalent absolute link spellings (#968)', () => {
		// The provider evidence had identical island state, but hydration had
		// canonicalized links in only one viewport. Assembly created the hidden
		// second page; no duplicate existed in either source document.
		const body = ( href: string ) => `<astro-island uid="same" client="load" await-children><main class="page"><header>Header</header><a href="${ href }">Reference</a><details><summary>Menu</summary><a href="/contact">Contact</a></details><dialog id="dialog">Closed dialog</dialog><section hidden id="tab">Hidden tab</section><footer>Footer</footer></main></astro-island>`;
		const desktop = page( body( 'http://example.org/' ) );
		const mobile = page( body( 'http://EXAMPLE.org' ) );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( result.html );
		expect( result.evidence?.outcome ).toBe( 'collapsed-equivalent' );
		expect( $( 'astro-island' ) ).toHaveLength( 1 );
		expect( $( '.page' ) ).toHaveLength( 1 );
		expect( $( `.${ MOBILE_DOCUMENT_CLASS }` ) ).toHaveLength( 0 );
		// Hidden, reachable content is not a duplicate page and must survive.
		expect( $( 'details a' ).text() ).toBe( 'Contact' );
		expect( $( '#dialog' ).text() ).toBe( 'Closed dialog' );
		expect( $( '#tab[hidden]' ).text() ).toBe( 'Hidden tab' );
		expect( $( 'a' ).first().attr( 'href' ) ).toBe( 'http://example.org/' );
	} );

	it.each( [
		[ 'https://example.org/path', 'https://example.org/path/' ],
		[ 'https://example.org/Path', 'https://example.org/path' ],
		[ 'https://example.org/?a=1', 'https://example.org/?a=2' ],
		[ 'https://example.org/#one', 'https://example.org/#two' ],
		[ '/path', 'https://example.org/path' ],
		[ '//example.org/', 'https://example.org/' ],
	] )( 'keeps distinct navigation identities: %s vs %s', ( desktopHref, mobileHref ) => {
		expect( documentsDiffer( page( `<a href="${ desktopHref }">Link</a>` ), page( `<a href="${ mobileHref }">Link</a>` ) ) ).toBe( true );
	} );
	it( 'shares phone chrome across routes and resolves authored fragments to the visible device copy', async () => {
		const header = '<header id="phone-menu"><nav><a href="/index.html#section">Section</a><a data-blocks-engine-capture-anchor-fragment="section" href="/index.html#section">Captured section</a></nav></header>';
		const assemble = ( ownsTarget: boolean ) => {
			const target = ownsTarget ? '<section id="section">Destination</section>' : '<p>Other route</p>';
			const css = '<style>body:not(.phone){color:black}main{padding-top:1200px;padding-bottom:1200px}</style>';
			const desktop = page( `${ header }<main>${ target }</main>`, css );
			const mobile = page( `${ header }<main>${ target }</main>`, css, ' class="phone"' );
			return routePhoneDocumentFragments( assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } ).html, ownsTarget ? '/index.html' : '/other.html' );
		};
		const home = assemble( true ), other = assemble( false );
		const $home = cheerio.load( home ), $other = cheerio.load( other );
		expect( $home.html( $home( `.${ MOBILE_DOCUMENT_CLASS } header` ) ) ).toBe( $other.html( $other( `.${ MOBILE_DOCUMENT_CLASS } header` ) ) );
		expect( $home( `.${ MOBILE_DOCUMENT_CLASS } header a` ).map( ( _, link ) => $home( link ).attr( 'href' ) ).get() ).toEqual( [ '/index.html#section', '/index.html#section' ] );
		expect( $home( '[data-blocks-engine-capture-responsive-fragment="section"]' ) ).toHaveLength( 2 );
		const browser = await chromium.launch();
		try {
			const copy = await browser.newPage();
			await copy.route( 'https://copy.test/**', route => route.fulfill( { contentType: 'text/html', body: new URL( route.request().url() ).pathname === '/other.html' ? other : home } ) );
			for ( const width of [ 390, 1440 ] ) {
				await copy.setViewportSize( { width, height: 800 } );
				await copy.goto( 'https://copy.test/other.html' );
				await copy.locator( 'header:visible a' ).first().click();
				const target = copy.locator( '[data-blocks-engine-capture-responsive-fragment="section"]:visible' );
				await expect.poll( async () => Math.abs( ( await target.boundingBox() )!.y ) ).toBeLessThan( 2 );
			}
		} finally { await browser.close(); }
	} );

	// Ids starting with a digit must be escaped in source CSS (`#\31 2a`). The
	// phone copy's alias has to carry its own escape, not the source spelling.
	it( 'routes escaped digit-leading id selectors to the namespaced phone copy', () => {
		const html = routePhoneDocumentFragments( page( `<div class="data-blocks-engine-capture-desktop-document"><div id="9d047ce9"></div></div>
			<div class="data-blocks-engine-capture-mobile-document"><div id="9d047ce9"></div></div>`,
		'<style>#\\39 d047ce9{flex-direction:column}</style>' ), '/index.html' );
		expect( cheerio.load( html )( '.data-blocks-engine-capture-mobile-document > div' ).attr( 'id' ) ).toBe( '9d047ce9--data-blocks-engine-capture-mobile' );
		expect( html ).toContain( ':is(#\\39 d047ce9,#\\39 d047ce9--data-blocks-engine-capture-mobile)' );
	} );

	it( 'namespaces ids in every remaining device copy even without local links', () => {
		const html = routePhoneDocumentFragments( page( `<div class="data-blocks-engine-capture-desktop-document"><section id="about"></section></div>
			<div class="data-blocks-engine-capture-mobile-document"><section id="about"><label for="field">Email</label><input id="field"></section></div>
			<div class="data-blocks-engine-capture-middle-document"><section id="about"><label for="field">Email</label><input id="field"></section></div>` ), '/index.html' );
		const $ = cheerio.load( html );
		const ids = $( '[id]' ).toArray().map( element => $( element ).attr( 'id' )! );
		expect( new Set( ids ).size ).toBe( ids.length );
		$( 'label' ).each( ( _index, element ) => {
			const target = $( element ).attr( 'for' );
			expect( $( element ).parent().find( 'input' ).attr( 'id' ) ).toBe( target );
		} );
	} );

	it( 'collapses when an unchanged inline style conflicts with authored important CSS', () => {
		const css = '<style>.post a[imageanchor="1"]{margin-left:0!important}</style>';
		const post = '<main class="post"><a imageanchor="1" style="margin-left:1em">Post image</a></main>';
		const desktop = page( `${ post }<iframe style="display:none"></iframe>`, css );
		const mobile = page( post, css );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( result.hasMobileDocument ).toBe( false );
	} );

	it.each( [
		{ name: 'padding shorthand', important: 'padding:6px!important', desktop: 'padding-top:40px', mobile: 'padding-top:80px', padding: '6px', display: 'block' },
		{ name: 'all reset', important: 'all:initial!important', desktop: 'display:block;width:220px;padding:40px', mobile: 'display:block;width:160px;padding:80px', padding: '0px', display: 'inline' },
	] )( 'preserves source layout when $name overrides normal inline state', async fixture => {
		const css = `<style>body{margin:0}main{font:16px/20px Arial}#box{${ fixture.important }}</style>`;
		const desktop = page( `<main id="owner"><div id="box" style="${ fixture.desktop }">Source-owned caption</div></main>`, css );
		const mobile = page( `<main id="owner"><div id="box" style="${ fixture.mobile }">Source-owned caption</div></main>`, css );
		const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const html = routePhoneDocumentFragments( assembled.html, '/index.html' );
		const browser = await chromium.launch();
		try {
			const source = await browser.newPage();
			const copy = await browser.newPage();
			const measure = ( browserPage: typeof source ) => browserPage.locator( 'main:visible' ).evaluate( main => {
				const node = main.querySelector( 'div' )!, box = node.getBoundingClientRect(), style = getComputedStyle( node );
				return { x: box.x, y: box.y, width: box.width, height: box.height, mainHeight: main.getBoundingClientRect().height, padding: style.padding, display: style.display };
			} );
			for ( const width of [ 390, 768, 1440 ] ) {
				await source.setViewportSize( { width, height: 900 } );
				await copy.setViewportSize( { width, height: 900 } );
				await source.setContent( width < 768 ? mobile : desktop );
				const expected = await measure( source );
				expect( expected ).toMatchObject( { padding: fixture.padding, display: fixture.display } );
				await copy.setContent( html );
				expect( await measure( copy ), `native cascade at ${ width }px` ).toEqual( expected );
			}
			expect( assembled.hasMobileDocument ).toBe( true );
		} finally { await browser.close(); }
	} );
	it.each( [ false, true ] )( 'preserves authored important visibility over normal inline state (%s structural subset)', async subset => {
		const css = '<style>body{margin:0}h1,p{margin:0}#stage{height:80px}.adapt{display:none!important}@media(max-width:767px){.adapt{display:block!important}}</style>';
		const unrelatedCss = '<style>/* license: https://example.test/#license */@font-face{font-family:unused;src:url(data:font/woff2;base64,AA==);url(data:font/woff;base64,AA==)}.icon{font-style:normal;color:#fff;border:solid #f1f1f1}</style>';
		const desktop = page( '<main id="owner"><div id="stage"><h1>Actual active slide</h1></div><div class="adapt" style="display:block;padding:20px"><p>Responsive caption</p></div></main>', css + unrelatedCss );
		const mobile = page( `<main id="owner"><div id="stage"><h1>Actual active slide</h1></div><div class="adapt" style="padding:10px"><p>Responsive caption</p></div>${ subset ? '<aside id="phone">Phone content</aside>' : '' }</main>`, css + unrelatedCss );
		const result = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const reconciled = routePhoneDocumentFragments( result.html, '/index.html' );
		const browser = await chromium.launch();
		try {
			const source = await browser.newPage();
			const copy = await browser.newPage();
			for ( const width of [ 390, 768, 1440 ] ) {
				await source.setViewportSize( { width, height: 900 } );
				await copy.setViewportSize( { width, height: 900 } );
				await source.setContent( width < 768 ? mobile : desktop );
				await copy.setContent( reconciled );
				expect( await copy.locator( 'main:visible' ).innerText() ).toBe( await source.locator( 'main' ).innerText() );
				expect( ( await copy.locator( 'main:visible' ).boundingBox() )!.height ).toBe( ( await source.locator( 'main' ).boundingBox() )!.height );
			}
		} finally { await browser.close(); }
	} );
	it( 'keeps the learned runtime slide phase authoritative over mobile counterpart projection', async () => {
		const body = '<main><div id="track" style="position:relative;width:calc(100vw - 31px);height:180px;overflow:hidden"><div id="active" style="position:absolute;width:320px;height:150px">Active</div><div id="inactive" style="position:absolute;width:320px;height:150px;transform:translate3d(0px,0px,0px)">Inactive testimonial</div></div></main>';
		const runtime = `<script>const update=()=>{const w=innerWidth,x=w<768?w-16:w<800?w-11:w-38;document.querySelector('#inactive').style.transform='translate3d('+x+'px,0px,0px)'};addEventListener('resize',update);update()</script>`;
		const desktop = page( body + runtime, '<style>body{margin:0}</style>' );
		const mobile = page( body + runtime, '<style>body{margin:0}</style>' );
		const browser = await chromium.launch();
		try {
			const source = await browser.newPage( { viewport: { width: 402, height: 681 } } );
			await source.setContent( mobile );
			const waitForPhase = async ( target: typeof source, width: number ) => {
				await target.waitForFunction( expected => {
					const x = expected < 768 ? expected - 16 : expected < 800 ? expected - 11 : expected - 38;
					return document.querySelector( '#inactive' )!.getBoundingClientRect().x === x;
				}, width );
			};
			await waitForPhase( source, 402 );
			const sourcePhoneX = ( await source.locator( '#inactive' ).boundingBox() )!.x;
			await source.setViewportSize( { width: 768, height: 900 } );
			await waitForPhase( source, 768 );
			const sourceTabletX = ( await source.locator( '#inactive' ).boundingBox() )!.x;
			await source.setViewportSize( { width: 402, height: 681 } );
			await waitForPhase( source, 402 );
			const capturedMobile = await source.evaluate( () => { document.querySelectorAll( 'script' ).forEach( script => script.remove() ); return document.documentElement.outerHTML; } );
			const desktopSource = await browser.newPage( { viewport: { width: 1440, height: 900 } } );
			await desktopSource.setContent( desktop );
			const widths = [ 390, 402, 600, 767, 768, 799, 800, 1024, 1280, 1440 ];
			const sourcePhase = new Map<number, number>();
			for ( const width of [ 390, 402, 768, 1440 ] ) {
				await desktopSource.setViewportSize( { width, height: 900 } );
				await waitForPhase( desktopSource, width );
				sourcePhase.set( width, ( await desktopSource.locator( '#inactive' ).boundingBox() )!.x );
			}
			for ( const width of widths ) {
				await desktopSource.setViewportSize( { width, height: 900 } );
				await waitForPhase( desktopSource, width );
			}
			await learnAndApplyFluidGeometry( desktopSource, { widths, settleMs: 10 } );
			const capturedDesktop = await desktopSource.evaluate( () => { document.querySelectorAll( 'script' ).forEach( script => script.remove() ); return document.documentElement.outerHTML; } );
			const capturedAssembly = assembleResponsiveCapture( {
				rawDesktopHtml: capturedDesktop,
				rawMobileHtml: capturedMobile,
				portableDesktopHtml: capturedDesktop,
				portableMobileHtml: capturedMobile,
				switchWidth: 799,
			} );
			const copy = await browser.newPage( { viewport: { width: 768, height: 900 } } );
			await copy.setContent( capturedAssembly.html );
			expect( sourcePhoneX ).toBe( 386 );
			// The source's tablet pose is observed from the live responsive runtime,
			// not extrapolated from the phone and desktop endpoint snapshots.
			expect( sourceTabletX ).toBe( 757 );
			expect( capturedDesktop ).toContain( 'data-blocks-engine-capture-fluid-rules' );
			for ( const width of [ 390, 402, 768, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				const copyBox = ( await copy.locator( '#inactive' ).boundingBox() )!;
				const holder = ( await copy.locator( '#track' ).boundingBox() )!;
				expect( Math.abs( copyBox.x - sourcePhase.get( width )! ), `source/copy phase at ${ width }` ).toBeLessThanOrEqual( 2 );
				if ( width === 768 ) expect( copyBox.x ).toBeGreaterThanOrEqual( holder.x + holder.width );
			}
			await source.close();
			await desktopSource.close();
			await copy.close();
		} finally {
			await browser.close();
		}
	}, 30_000 );

	it( 'returns the portable desktop document when mobile was not captured', () => {
		const desktop = page( '<main><h1>Only</h1></main>' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: desktop,
			portableDesktopHtml: desktop.replace( 'Only', 'Portable' ),
		} );
		expect( assembly.html ).toContain( 'Portable' );
		expect( assembly.evidence ).toBeUndefined();
		expect( assembly.portableNormalization ).toBe( 'absent' );
		evidenceMatchesTree( assembly );
	} );

	it( 'collapses equivalent documents and projects inline presentation into the same result', () => {
		const head = '<style>.wrap{margin:0}</style>';
		const rawDesktop = page( '<main><div class="wrap" style="width:940px"><h1>About</h1></div></main>', head );
		const rawMobile = page( '<main><div class="wrap" style="width:100%"><h1>About</h1></div></main>', head, ' class="mobile"' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-equivalent',
			css: 'shared',
			projectedInlineStyles: 1,
		} );
		expect( assembly.html ).toContain( 'width:100%!important' );
		expect( assembly.html ).toContain( 'style="width:940px"' );
		expect( assembly.portableNormalization ).toBe( 'pending' );
	} );

	it( 'keeps the phone size of a box that holds only a picture when the documents are otherwise equivalent', () => {
		const box = ( width: string, pictures = 1 ) => page( `<main><h1>About</h1><div class="frame"><div class="crop" style="width:${ width }">${ '<img src="/a.jpg">'.repeat( pictures ) }</div></div></main>` );
		const assemble = ( rawDesktopHtml: string, rawMobileHtml: string ) =>
			assembleResponsiveCapture( { rawDesktopHtml, rawMobileHtml, portableDesktopHtml: rawDesktopHtml, portableMobileHtml: rawMobileHtml } );
		const assembly = assemble( box( '100%' ), box( '1517px' ) );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence ).toMatchObject( { outcome: 'collapsed-equivalent', projectedInlineStyles: 1 } );
		expect( assembly.html ).toContain( 'width:1517px!important' );
		expect( assembly.html ).toContain( 'style="width:100%"' );
		// A picture one capture never mounted leaves nothing to pair, and does not undo the collapse.
		const unmounted = assemble( box( '100%' ), box( '1517px', 0 ) );
		expect( unmounted.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-equivalent' } );
		expect( unmounted.html ).not.toContain( '1517px' );
	} );

	it( 'keeps the desktop size of a picture box under a learned scale, which was fitted to it', () => {
		const head = '<style data-blocks-engine-capture-fluid-rules="">@media (max-width:767px){[data-blocks-engine-capture-fluid-segment="desktop-0"]{transform:scale(.5)!important}}</style>';
		const box = ( size: number, device: string ) => page( `<main><h1>About</h1><div data-blocks-engine-capture-fluid-segment="${ device }-0" style="transform:scale(1)"><div style="width:${ size }px"><img src="/a.jpg"></div></div></main>`, head );
		const desktop = box( 500, 'desktop' ), mobile = box( 256, 'mobile' );
		const { html } = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( html ).toContain( 'style="width:500px"' );
		expect( html ).not.toContain( '256px' );
	} );

	it.each( [
		{ name: 'an equivalent tree', attribute: '', extra: '', outcome: 'collapsed-equivalent' },
		{ name: 'an identity subset', attribute: ' id="comp-photo"', extra: '<span id="comp-phone">Phone</span>', outcome: 'collapsed-identity-subset' },
		{ name: 'corresponding content', attribute: '', extra: '<button>Menu</button>', outcome: 'collapsed-identity-subset' },
	] )( 'keeps a size only the phone capture learned, in $name', async ( { attribute, extra, outcome } ) => {
		const rule = ( device: string, media: string, css: string ) => `@media ${ media }{:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="${ device }-0"]){${ css } !important}}`;
		const head = ( rules: string ) => `<style data-blocks-engine-capture-fluid-rules="">${ rules }</style>`;
		const box = ( device: string, style: string, rules: string, more = '' ) => page( `<main${ attribute && ' id="comp-root"' }><h1${ attribute && ' id="comp-title"' }>About the studio</h1><p>Paintings and murals</p><div${ attribute } data-blocks-engine-capture-fluid-segment="${ device }-0" style="${ style }"><img src="/a.jpg" alt="Tree"></div>${ more }</main>`, head( rules ) );
		const desktop = box( 'desktop', 'width:105%;height:137%', '' );
		const phone = rule( 'mobile', '(max-width:599px)', 'height: 26vw' ) + rule( 'mobile', '(min-width:600px) and (max-width:899px)', 'height: 27vw' ) + rule( 'mobile', '(min-width:900px)', 'height: 28vw' );
		const mobile = box( 'mobile', 'width:105%', phone, extra );
		const assemble = ( rawDesktopHtml: string ) => assembleResponsiveCapture( { rawDesktopHtml, rawMobileHtml: mobile, portableDesktopHtml: rawDesktopHtml, portableMobileHtml: mobile } );
		const { html, evidence } = assemble( desktop );
		expect( evidence?.outcome ).toBe( outcome );
		expect( html ).toMatch( /@media\(max-width:767px\) and \(max-width:599px\)\{[^{]+\{height:26vw!important\}\}/ );
		expect( html ).toMatch( /@media\(max-width:767px\) and \(min-width:600px\) and \(max-width:899px\)\{[^{]+\{height:27vw!important\}\}/ );
		// Regimes above the switch belong to the desktop rendering.
		expect( html ).not.toContain( 'height:28vw!important' );
		// A height the desktop learned too already covers phone widths.
		const both = assemble( box( 'desktop', 'width:105%;height:137%', rule( 'desktop', '(max-width:1439px)', 'height: 25vw' ) ) );
		expect( both.html ).not.toContain( 'height:26vw!important' );
	} );

	it.each( [
		{ name: 'keeps it when neither capture left an inline style', kept: [ '' ] },
		{ name: 'keeps it when both captures left the same inline style', desktopStyle: 'opacity:1', phoneStyle: 'opacity:1', kept: [ '' ] },
		{ name: 'keeps it when the desktop learned the property only above the switch', desktopMedia: [ '(min-width:1200px)' ], kept: [ '' ] },
		{ name: 'keeps it in a stretch of phone widths the desktop model skips', desktopMedia: [ '(max-width:499px)', '(min-width:900px)' ], phoneMedia: [ '(max-width:499px)', '(min-width:500px)' ], kept: [ ' and (min-width:500px)' ] },
		// Unchanged behavior.
		{ name: 'keeps it beside a desktop inline value', desktopStyle: 'transform:translate(9px, 0px)', kept: [ '' ] },
		{ name: 'leaves phone widths to a desktop model that covers them', desktopMedia: [ '(max-width:599px)', '(min-width:600px)' ], kept: [] },
		{ name: 'leaves widths above the switch to the desktop', phoneMedia: [ '(min-width:900px)' ], kept: [] },
		{ name: 'adds nothing when the phone learned nothing', phoneMedia: [], kept: [] },
	] as Array<{ name: string; desktopStyle?: string; phoneStyle?: string; desktopMedia?: string[]; phoneMedia?: string[]; kept: string[] }> )( 'phone-learned geometry on a shared element: $name', ( { desktopStyle = '', phoneStyle = '', desktopMedia = [], phoneMedia = [ '' ], kept } ) => {
		const rules = ( device: string, medias: string[], value: string ) => medias.map( media => {
			const css = `:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="${ device }-0"]) { transform: ${ value } !important; }`;
			return media ? `@media ${ media } {${ css }}` : css;
		} ).join( '' );
		for ( const { id, extra, outcome } of [
			{ id: '', extra: '', outcome: 'collapsed-equivalent' },
			{ id: 'comp-slide', extra: '<span id="comp-phone">Phone</span>', outcome: 'collapsed-identity-subset' },
			{ id: '', extra: '<button>Menu</button>', outcome: 'collapsed-identity-subset' },
		] ) {
			const slide = ( device: string, style: string, css: string, more = '' ) => page(
				`<main${ id && ' id="comp-root"' }><h1${ id && ' id="comp-title"' }>Partners</h1><p>Our partners</p><div${ id && ` id="${ id }"` } class="slide" style="${ style }" data-blocks-engine-capture-fluid-segment="${ device }-0"><p>First</p></div>${ more }</main>`,
				`<style>.slide{transform:translateX(-9999px)}</style><style data-blocks-engine-capture-fluid-rules="">${ css }</style>`
			);
			const desktop = slide( 'desktop', desktopStyle, rules( 'desktop', desktopMedia, 'translate(5px, 0px)' ) );
			const mobile = slide( 'mobile', phoneStyle, rules( 'mobile', phoneMedia, 'translate(0px, 0px)' ), extra );
			const { html, evidence } = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
			expect( evidence?.outcome ).toBe( outcome );
			const $ = cheerio.load( html );
			const element = $( '.slide' );
			expect( element ).toHaveLength( 1 );
			// The desktop's own segment still carries its geometry.
			expect( element.attr( 'data-blocks-engine-capture-fluid-segment' ) ).toBe( 'desktop-0' );
			const projected = [ ...html.matchAll( /@media\(max-width:767px\)([^{]*)\{([^{}]+)\{transform:translate\(0px, 0px\)!important\}\}/g ) ];
			expect( projected.map( match => match[ 1 ] ) ).toEqual( kept );
			for ( const match of projected ) expect( element.is( match[ 2 ] ) ).toBe( true );
			// Equal inline styles stay where they are: only the learned rules move.
			if ( desktopStyle === phoneStyle ) expect( element.attr( 'style' ) ).toBe( desktopStyle );
		}
	} );

	it( 'collapses an identity subset and records the inserted mobile-only element', () => {
		const rawDesktop = page( '<div id="comp-root"><p id="comp-copy">Desktop</p></div>' );
		const rawMobile = page( '<div id="comp-root"><p id="comp-copy">Desktop</p><span id="comp-phone">Phone</span></div>' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence ).toMatchObject( {
			outcome: 'collapsed-identity-subset',
			mobileOnlyElements: 1,
		} );
		const $ = cheerio.load( assembly.html );
		expect( $( '#comp-phone.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
		expect( assembly.portableNormalization ).toBe( 'pending' );
	} );

	it.each( [
		{ matching: true, outcome: 'collapsed-identity-subset' },
		{ matching: false, outcome: 'dual-structural' },
	] )( 'discovers position identities only when values overlap ($matching)', ( { matching, outcome } ) => {
		const rawDesktop = page( '<main data-position="0"><div class="wide"><h1 data-position="1">Shared heading</h1><p data-position="2">Shared paragraph</p></div></main>' );
		const rawMobile = page( `<main data-position="${ matching ? 0 : 10 }"><section class="narrow"><h1 data-position="${ matching ? 1 : 11 }">Shared heading</h1><p data-position="${ matching ? 2 : 12 }">Shared paragraph</p></section></main>` );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence?.outcome ).toBe( outcome );
		if ( matching ) {
			expect( assembly.evidence ).toMatchObject( { matchedNodes: 3, desktopOnlyElements: 0, mobileOnlyElements: 0 } );
			const $ = cheerio.load( assembly.html );
			expect( $( 'body' ).text().match( /Shared heading/g ) ).toHaveLength( 1 );
			expect( $( 'body' ).text().match( /Shared paragraph/g ) ).toHaveLength( 1 );
		}
	} );

	it( 'pairs components whose ids each render names afresh instead of shipping them twice', () => {
		// A client-rendered design names its tiles with ids generated per load:
		// the desktop and the phone load of one tile carry different ids that
		// nothing references. The phone-only menu keeps the pair an identity
		// subset; the tiles must ship once, with per-width geometry.
		const tile = ( id: string, src: string, x: number, y: number ) =>
			`<div id="${ id }" class="tile" style="transform: translate(${ x }px, ${ y }px)"><div class="frame"><img class="pic" src="${ src }" alt=""></div></div>`;
		const rawDesktop = page( `<main id="site"><section id="gallery"><h2>Gallery</h2>${ tile( 'rA1xK9', '/a.jpg', 10, 0 ) }${ tile( 'rB2yL8', '/b.jpg', 300, 0 ) }</section></main>` );
		const rawMobile = page( `<main id="site"><button id="menu">Menu</button><section id="gallery"><h2>Gallery</h2>${ tile( 'qZ9kM7', '/a.jpg', 0, 10 ) }${ tile( 'qW8jN6', '/b.jpg', 0, 200 ) }</section></main>` );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: rawDesktop, rawMobileHtml: rawMobile, portableDesktopHtml: rawDesktop, portableMobileHtml: rawMobile } );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence ).toMatchObject( { outcome: 'collapsed-identity-subset', desktopOnlyElements: 0, mobileOnlyElements: 1 } );
		const $ = cheerio.load( assembly.html );
		expect( $( 'img[src="/a.jpg"]' ) ).toHaveLength( 1 );
		expect( $( 'img[src="/b.jpg"]' ) ).toHaveLength( 1 );
		expect( $( '.tile.data-blocks-engine-capture-desktop-only, .tile.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 0 );
		expect( $( '#menu.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
		expect( assembly.html ).toContain( 'translate(0px, 200px)' );

		// A device-only tile with no counterpart keeps its identity.
		const extra = rawMobile.replace( '</section>', `${ tile( 'qV7hP5', '/c.jpg', 0, 400 ) }</section>` );
		const deviceOnly = assembleResponsiveCapture( { rawDesktopHtml: rawDesktop, rawMobileHtml: extra, portableDesktopHtml: rawDesktop, portableMobileHtml: extra } );
		expect( cheerio.load( deviceOnly.html )( '#qV7hP5.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
	} );

	it( 'swaps id-less chrome per device and pairs components by attribute when an id is one-sided', () => {
		const card = ( id: string, text: string, own = '' ) =>
			`<section data-card-id="${ id }"${ own }><div class="frame"><p data-pos="${ id }">${ text }</p></div></section>`;
		// Cards carry most of the text, so their attributes are discovered identities.
		const cards = 'bcdefghijk'.split( '' ).map( id => card( id, `Card ${ id }` ) ).join( '' );
		const rawDesktop = page(
			'<nav><img class="logo" src="/logo.png" alt=""><div class="links"><a href="#a">News</a></div></nav>' +
			card( 'a', 'First card', ' id="card-a"' ) + cards + '<div></div>'
		);
		const rawMobile = page(
			'<div><div class="doc-background"></div></div>' +
			'<nav><img class="logo" src="/logo.png" alt=""><button class="toggle" aria-label="Menu"></button></nav>' +
			card( 'a', 'First card' ) + cards + '<div></div>'
		);
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence?.outcome ).toBe( 'collapsed-identity-subset' );
		const $ = cheerio.load( assembly.html );
		expect( $( 'body' ).text().match( /First card/g ) ).toHaveLength( 1 );
		expect( $( 'nav' ) ).toHaveLength( 1 );
		expect( $( 'nav > .links.data-blocks-engine-capture-desktop-only' ) ).toHaveLength( 1 );
		expect( $( 'nav > .toggle.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
		// The phone's leading background stays ahead of the content, not at
		// the later desktop position that happens to share its shape.
		expect( $( 'body > .data-blocks-engine-capture-mobile-only:has(> .doc-background) + nav' ) ).toHaveLength( 1 );
	} );

	it( 'keeps UA-selected phone row/cell ancestry around shared components (#1407)', () => {
		const rawDesktop = page( '<main id="site"><div class="design-element" style="position:absolute;left:50%;width:900px"><h1 id="hero">Shared heading</h1></div></main>', '', ' class="pc-client"' );
		const rawMobile = page( '<main id="site"><div class="row-element" style="position:relative;width:340px;margin-left:25px"><div class="cell-element" style="width:100%"><h1 id="hero">Shared heading</h1></div></div></main>', '', ' class="mobile-client"' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence?.outcome ).toBe( 'dual-structural' );
		const $ = cheerio.load( assembly.html );
		expect( $( '.row-element > .cell-element > h1' ) ).toHaveLength( 1 );
	} );

	it( 'keeps class tokens only one rendering of a shared element carries width-local', async () => {
		// The phone rendering adds `shown`, which desktop also uses elsewhere;
		// only the desktop rendering carries the styled `wide`.
		const styles = '<style>.wide{width:300px}.shown{color:rgb(0, 128, 0)}</style>';
		const cards = 'bcdefghijk'.split( '' ).map( id => `<section data-card-id="${ id }"><p data-pos="${ id }" class="${ id === 'b' ? 'shown' : '' }">Card ${ id }</p></section>` ).join( '' );
		const target = ( classes: string ) => `<section data-card-id="a"><p data-pos="a" class="${ classes }">Target</p></section>`;
		const rawDesktop = page( '<nav class="links"></nav>' + target( 'copy wide' ) + cards, styles );
		const rawMobile = page( target( 'copy shown' ) + cards, styles );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		expect( assembly.evidence?.outcome ).toBe( 'collapsed-identity-subset' );
		const browser = await chromium.launch();
		try {
			const tab = await browser.newPage();
			for ( const [ width, source ] of [ [ 390, rawMobile ], [ 1440, rawDesktop ] ] as const ) {
				await tab.setViewportSize( { width, height: 900 } );
				const measure = async ( html: string ) => {
					await tab.setContent( html );
					return Promise.all( [ '[data-pos="a"]', '[data-pos="b"]' ].map( selector =>
						tab.locator( selector ).evaluate( node => [ getComputedStyle( node ).width, getComputedStyle( node ).color ] ) ) );
				};
				expect( await measure( assembly.html ), `computed styles at ${ width }px` ).toEqual( await measure( source ) );
			}
		} finally { await browser.close(); }
	} );

	it( 'ships both documents when the mobile tree does not reconcile', () => {
		const rawDesktop = page( '<main><h1>Desktop</h1></main>' );
		const rawMobile = page( '<main><h1>Phone</h1><aside>Menu</aside></main>', '', ' class="phone"' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: rawDesktop,
			portableMobileHtml: rawMobile,
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence ).toMatchObject( {
			variants: 2,
			outcome: 'dual-structural',
			reason: 'mobile document differs structurally from desktop; both variants shipped',
		} );
		expect( assembly.portableNormalization ).toBe( 'applied' );
	} );

	it( 'records a single desktop document when a binding gate has no portable body to wrap', () => {
		const css = '<style>body:not(.phone) main{width:980px}</style>';
		const rawDesktop = page( '<main><h1>Shared</h1></main>', css );
		const rawMobile = page( '<main><h1>Shared</h1></main>', css, ' class="phone"' );
		const portableDesktop = page( '<main><h1>Portable</h1></main>', css );
		const portableMobile = `<html><head>${ css }</head><body class="phone"><main><h1>Broken</h1></main>`;
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: portableDesktop,
			portableMobileHtml: portableMobile,
		} );
		expect( wrappers( assembly.html ) ).toEqual( { desktop: 0, mobile: 0 } );
		expect( assembly.html ).toContain( 'Portable' );
		expect( assembly.html ).not.toContain( DESKTOP_DOCUMENT_CLASS );
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( assembly.portableNormalization ).toBe( 'applied' );
		expect( assembly.evidence ).toEqual( {
			variants: 1,
			outcome: 'collapsed-equivalent',
			reason: 'a captured document is missing its body, so assembly shipped the desktop document alone',
		} );
		// Invalid input correction: the raw gate would previously have recorded
		// variants:2 / dual-structural while the emitted file had one document.
		expect( assembly.evidence?.variants ).not.toBe( 2 );
		expect( assembly.evidence?.outcome ).not.toBe( 'dual-structural' );
		evidenceMatchesTree( assembly );
	} );

	it( 'follows the portable collapse when raw documents differ only before normalization', () => {
		const rawDesktop = page( '<main><h1>Home</h1><aside><a href="/signup">Sign up</a></aside></main>' );
		const rawMobile = page( '<main><h1>Home</h1></main>' );
		const portable = page( '<main><h1>Home</h1></main>' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: portable,
			portableMobileHtml: portable,
		} );
		expect( documentsDiffer( rawDesktop, rawMobile ) ).toBe( true );
		expect( wrappers( assembly.html ) ).toEqual( { desktop: 0, mobile: 0 } );
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( assembly.portableNormalization ).toBe( 'applied' );
		expect( assembly.evidence ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-equivalent',
		} );
		// The source pair is structurally dual. The previous receipt classifier
		// recorded dual-structural for that raw pair while assembly of the
		// normalized pair emitted one document. The receipt now follows the tree.
		expect( assembly.evidence?.outcome ).not.toBe( 'dual-structural' );
		evidenceMatchesTree( assembly );
	} );

	it( 'keeps a phone-only body-class gate even when portable documents no longer show it', () => {
		const css = '<style>body:not(.phone) main{width:980px}</style>';
		const rawDesktop = page( '<main><h1>Shared</h1></main>', css );
		const rawMobile = page( '<main><h1>Shared</h1></main>', css, ' class="phone"' );
		const portable = page( '<main><h1>Shared</h1></main>' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: rawDesktop,
			rawMobileHtml: rawMobile,
			portableDesktopHtml: portable,
			portableMobileHtml: portable.replace( '<body>', '<body class="phone">' ),
		} );
		evidenceMatchesTree( assembly );
		expect( assembly.evidence?.reason ).toContain( 'body:not(.phone)' );
		expect( assembly.html ).toContain( DESKTOP_DOCUMENT_CLASS );
		expect( assembly.html ).toContain( MOBILE_DOCUMENT_CLASS );
		expect( assembly.portableNormalization ).toBe( 'applied' );
	} );
} );

describe( 'exportWebsiteCapture responsive assembly', () => {
	function exportPair( desktop: string, mobile?: string, linkedCss?: string ): { html: string; receipt: { routes: Array< { responsiveVariants?: { outcome: string; variants: number } } > }; profile: { variants: string; documentsPerRoute: number } } {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-responsive-assembly-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ), { recursive: true } );
		mkdirSync( join( outputDir, 'screenshots' ), { recursive: true } );
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), desktop );
		if ( mobile !== undefined ) {
			mkdirSync( join( outputDir, 'html-mobile' ), { recursive: true } );
			writeFileSync( join( outputDir, 'html-mobile', 'homepage.html' ), mobile );
		}
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } } } )
		);
		if ( linkedCss !== undefined ) {
			mkdirSync( join( outputDir, 'resources' ), { recursive: true } );
			writeFileSync( join( outputDir, 'resources', 'layout.css' ), linkedCss );
			writeFileSync( join( outputDir, 'resources', 'manifest.json' ), JSON.stringify( { version: 1, resources: { 'https://example.com/layout.css': { path: 'resources/layout.css', contentType: 'text/css' } }, failures: [] } ) );
		}
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		return {
			html: readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ),
			receipt: JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ),
			profile: JSON.parse( readFileSync( join( outputDir, 'source-profile.json' ), 'utf8' ) ),
		};
	}

	function receiptMatchesTree( html: string, outcome: string | undefined, profile: { documentsPerRoute: number } ): void {
		const shipped = wrappers( html );
		const dual = shipped.desktop === 1 && shipped.mobile === 1;
		expect( shipped.desktop ).toBe( dual ? 1 : 0 );
		expect( shipped.mobile ).toBe( dual ? 1 : 0 );
		expect( outcome === 'dual-structural' ).toBe( dual );
		expect( profile.documentsPerRoute ).toBe( dual ? 2 : 1 );
	}

	it.each( [
		{ name: 'class styling', css: '.field{color:red}', merged: true },
		{ name: 'a phone selector', css: '#input6{color:red}', merged: false },
		{ name: 'a desktop selector', css: '#input3{color:red}', merged: false },
		{ name: 'a scoped rule', css: '@scope (#input6) { :scope{color:red} }', merged: false },
		{ name: 'a missing sheet', css: undefined, merged: false },
		{ name: 'an unknown import', css: '@import "other.css";', merged: false },
	] )( 'preserves labelled inputs across widths with $name in the phone stylesheet', ( { css, merged } ) => {
		const form = ( id: string ) => `<main id="page"><form><input class="field" id="${ id }"><label for="${ id }">Email</label></form></main>`;
		const exported = exportPair( page( form( 'input3' ) ), page( form( 'input6' ), '<link rel="stylesheet" href="/layout.css">' ), css );
		const $ = cheerio.load( exported.html );
		expect( wrappers( exported.html ) ).toEqual( { desktop: 0, mobile: 0 } );
		const expected = merged ? [ 'input3' ] : [ 'input3', 'input6' ];
		expect( $( 'form input' ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( expected );
		expect( $( 'form label' ).map( ( _, node ) => node.attribs.for ).get().sort() ).toEqual( expected );
	} );

	it( 'keeps CSS-sensitive input IDs in the content fallback', () => {
		const form = ( id: string ) => `<main id="page"><h1>Application</h1><form><input id="${ id }"><label for="${ id }">Email</label></form></main>`;
		const exported = exportPair( page( form( 'input3' ) ), page( form( 'input6' ) + '<p>Phone only</p>', '<link rel="stylesheet" href="/layout.css">' ) );
		const $ = cheerio.load( exported.html );
		expect( $( 'h1' ).text() ).toBe( 'Application' );
		expect( $( 'input' ).map( ( _, node ) => node.attribs.id ).get().sort() ).toEqual( [ 'input3', 'input6' ] );
		expect( $( 'label' ).map( ( _, node ) => node.attribs.for ).get().sort() ).toEqual( [ 'input3', 'input6' ] );
	} );

	it( 'resolves inline and linked phone clips outside the hidden desktop document', async () => {
		const head = '<link rel="stylesheet" href="https://example.com/layout.css"><style>body:not(.phone){color:black}</style>';
		const content = '<svg width="0" height="0"><defs><clipPath id="c"><rect width="20" height="40"/></clipPath></defs></svg>' +
			'<div id="inline" class="tile" style="clip-path:url(#c)"></div><div id="linked" class="tile linked"></div>' +
			'<svg width="40" height="40"><rect id="presentation" width="40" height="40" fill="red" clip-path="url(#c)"/></svg>';
		const exported = exportPair(
			page( `<main>${ content }</main>`, head ),
			page( `<section>${ content }</section>`, head, ' class="phone"' ),
			'.tile{width:40px;height:40px;background:red}.linked{clip-path:url(#c)}'
		);
		expect( wrappers( exported.html ) ).toEqual( { desktop: 1, mobile: 1 } );
		const browser = await chromium.launch();
		try {
			const copy = await browser.newPage( { viewport: { width: 390, height: 800 } } );
			await copy.route( 'https://copy.test/**', route => {
				const path = new URL( route.request().url() ).pathname;
				return route.fulfill( { contentType: path.endsWith( '.css' ) ? 'text/css' : 'text/html', body: readFileSync( join( dirs[ dirs.length - 1 ], 'website', path === '/' ? 'index.html' : path.slice( 1 ) ) ) } );
			} );
			await copy.goto( 'https://copy.test/' );
			for ( const id of [ 'inline', 'linked', 'presentation' ] ) {
				const result = await copy.locator( `.${ MOBILE_DOCUMENT_CLASS } [id="${ id }--data-blocks-engine-capture-mobile"]` ).evaluate( node => {
					const clip = getComputedStyle( node ).clipPath;
					const targetId = clip.match( /#([^"')]+)/ )?.[ 1 ];
					const target = targetId ? document.getElementById( targetId ) : null;
					let visibleDefinition = target !== null;
					for ( let ancestor = target; ancestor; ancestor = ancestor.parentElement ) {
						if ( getComputedStyle( ancestor ).display === 'none' ) visibleDefinition = false;
					}
					const box = node.getBoundingClientRect();
					return { visibleDefinition, inside: document.elementFromPoint( box.x + 10, box.y + 10 ) === node, outside: document.elementFromPoint( box.x + 30, box.y + 10 ) === node };
				} );
				expect( result ).toEqual( { visibleDefinition: true, inside: true, outside: false } );
			}
			await copy.setViewportSize( { width: 1440, height: 900 } );
			expect( await copy.locator( `.${ DESKTOP_DOCUMENT_CLASS } clipPath` ).getAttribute( 'id' ) ).toBe( 'c' );
			expect( await copy.locator( `.${ DESKTOP_DOCUMENT_CLASS } #linked` ).evaluate( node => getComputedStyle( node ).clipPath ) ).toMatch( /#c["']?\)/ );
		} finally {
			await browser.close();
		}
	} );

	it( 'keeps phone navigation visible when body negates a relocated device class', async () => {
		const css = '.toggle{display:flex} body:not(.phone-nav) .toggle{display:none}' +
			'body.page:not(.phone-nav,.unused) .listed{display:none}' +
			'body.phone-nav:not(.desktop-nav) .mixed{color:rgb(0,128,0)} body.page{--shared:kept}';
		const markup = '<nav><button class="toggle listed mixed">Menu</button></nav>';
		const inlineHead = `<style>${ css }</style>`;
		const linkedHead = '<link rel="stylesheet" href="https://example.com/layout.css">';
		const exports = [
			exportPair( page( markup, inlineHead, ' class="page"' ), page( markup, inlineHead, ' class="page phone-nav"' ) ),
			exportPair( page( markup, linkedHead, ' class="page"' ), page( `<section>${ markup }</section>`, linkedHead, ' class="page phone-nav"' ), css ),
		];
		const browser = await chromium.launch();
		try {
			const copy = await browser.newPage();
			for ( const exported of exports ) {
				const $ = cheerio.load( exported.html );
				const href = $( 'link[rel="stylesheet"]' ).attr( 'href' );
				if ( href ) {
					const emittedCss = readFileSync( join( dirs[ dirs.length - 1 ], 'website', href.replace( /^\//, '' ) ), 'utf8' );
					$( 'link[rel="stylesheet"]' ).replaceWith( `<style>${ emittedCss }</style>` );
					expect( emittedCss ).toContain( 'body.page{--shared:kept}' );
				}
				await copy.setContent( $.html() );
				await copy.setViewportSize( { width: 390, height: 800 } );
				const phone = copy.locator( `.${ MOBILE_DOCUMENT_CLASS } .toggle` );
				expect( await phone.isVisible() ).toBe( true );
				expect( await phone.evaluate( node => ( { display: getComputedStyle( node ).display, color: getComputedStyle( node ).color } ) ) ).toEqual( { display: 'flex', color: 'rgb(0, 128, 0)' } );
				await copy.setViewportSize( { width: 1440, height: 900 } );
				expect( await copy.locator( `.${ DESKTOP_DOCUMENT_CLASS } .toggle` ).evaluate( node => getComputedStyle( node ).display ) ).toBe( 'none' );
			}
		} finally {
			await browser.close();
		}
	} );

	it( 'projects captured linked CSS through the export stylesheet path', () => {
		const link = '<link rel="stylesheet" href="https://example.com/layout.css">';
		const exported = exportPair(
			page( '<div class="grid">Desktop</div>', link, ' class="page desk"' ),
			page( '<section class="grid">Mobile</section>', link, ' class="page mob"' ),
			'body.desk > .grid{display:flex} body.page.mob:hover .grid{display:block} body.page{margin:0}'
		);
		const $ = cheerio.load( exported.html );
		const href = $( 'link[rel="stylesheet"]' ).attr( 'href' )!;
		const css = readFileSync( join( dirs[ dirs.length - 1 ], 'website', href.replace( /^\//, '' ) ), 'utf8' );
		expect( css ).toContain( `.${ DESKTOP_DOCUMENT_CLASS }.desk > .grid` );
		expect( css ).toContain( 'body.desk > .grid' );
		expect( css ).toContain( `.${ MOBILE_DOCUMENT_CLASS }.page.mob:hover .grid` );
		expect( css ).toContain( 'body.page{margin:0}' );
	} );

	it( 'records the same disposition the emitted tree shows for absent, equivalent, identity-subset, and gated pairs', () => {
		const absent = exportPair( page( '<main><h1>Only</h1></main>' ) );
		expect( absent.receipt.routes[ 0 ].responsiveVariants ).toBeUndefined();
		receiptMatchesTree( absent.html, undefined, absent.profile );

		const equivalent = exportPair(
			page( '<main><div style="width:940px"><h1>About</h1></div></main>', '<style>.a{color:red}</style>' ),
			page( '<main><div style="width:100%"><h1>About</h1></div></main>', '<style>.a{color:red}</style>' )
		);
		expect( equivalent.receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			outcome: 'collapsed-equivalent',
			projectedInlineStyles: 1,
		} );
		receiptMatchesTree( equivalent.html, equivalent.receipt.routes[ 0 ].responsiveVariants?.outcome, equivalent.profile );

		const subset = exportPair(
			page( '<div id="comp-root"><p id="comp-copy">Desktop</p></div>' ),
			page( '<div id="comp-root"><p id="comp-copy">Desktop</p><span id="comp-phone">Phone</span></div>' )
		);
		expect( subset.receipt.routes[ 0 ].responsiveVariants?.outcome ).toBe( 'collapsed-identity-subset' );
		receiptMatchesTree( subset.html, subset.receipt.routes[ 0 ].responsiveVariants?.outcome, subset.profile );
		expect( cheerio.load( subset.html )( '#comp-phone' ) ).toHaveLength( 1 );

		const gated = exportPair(
			page( '<main><h1>Shared</h1></main>', '<style>body:not(.phone) main{width:980px}</style>' ),
			page( '<main><h1>Shared</h1></main>', '<style>body:not(.phone) main{width:980px}</style>', ' class="phone"' )
		);
		expect( gated.receipt.routes[ 0 ].responsiveVariants ).toMatchObject( { variants: 2, outcome: 'dual-structural' } );
		receiptMatchesTree( gated.html, gated.receipt.routes[ 0 ].responsiveVariants?.outcome, gated.profile );
	} );

	it( 'exports one full page for a hydrated/unhydrated link pair instead of a hidden mobile duplicate (#968)', () => {
		const island = ( hydrated: boolean ) => `<astro-island uid="same" client="load" await-children><main class="page"><header>Header</header><a href="${ hydrated ? 'https://reference.test/' : 'https://reference.test' }">Reference</a><a href="${ hydrated ? 'http://example.org/' : 'http://EXAMPLE.org' }">Article</a><details><summary>Menu</summary>Reachable menu</details><dialog>Reachable dialog</dialog><footer>Footer</footer></main></astro-island>`;
		const exported = exportPair( page( island( true ) ), page( island( false ) ) );
		const $ = cheerio.load( exported.html );
		expect( $( 'astro-island:has(.page)' ) ).toHaveLength( 1 );
		expect( $( 'header' ) ).toHaveLength( 1 );
		expect( $( 'footer' ) ).toHaveLength( 1 );
		expect( $( 'details' ).text() ).toContain( 'Reachable menu' );
		expect( $( 'dialog' ).text() ).toBe( 'Reachable dialog' );
		expect( exported.receipt.routes[ 0 ].responsiveVariants?.outcome ).toBe( 'collapsed-equivalent' );
		receiptMatchesTree( exported.html, 'collapsed-equivalent', exported.profile );
	} );

	it( 'records the collapsed portable tree when rendering removes the only raw structural difference', () => {
		const promo = '<div style="position:fixed!important"><a href="/signup">Sign up</a> Create your own website</div>';
		const mobile = page( '<main><h1>Home</h1></main>' );
		const desktop = page( `<main><h1>Home</h1></main>${ promo }` );
		const exported = exportPair( desktop, mobile );
		expect( documentsDiffer( desktop, mobile ) ).toBe( true );
		expect( exported.html ).not.toContain( 'Create your own website' );
		expect( exported.html ).not.toContain( DESKTOP_DOCUMENT_CLASS );
		expect( exported.receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-equivalent',
		} );
		expect( exported.profile ).toMatchObject( { variants: 'single', documentsPerRoute: 1 } );
		receiptMatchesTree(
			exported.html,
			exported.receipt.routes[ 0 ].responsiveVariants?.outcome,
			exported.profile
		);
		// Before this slice the raw classifier recorded dual-structural and
		// documentsPerRoute 2 for this pair, while the normalized assembly
		// emitted one document. Metadata now matches that emitted tree.
		expect( exported.receipt.routes[ 0 ].responsiveVariants?.outcome ).not.toBe( 'dual-structural' );
		expect( exported.profile.documentsPerRoute ).not.toBe( 2 );
	} );
} );

describe( 'middle width ranges (#1379)', () => {
	const doc = ( body: string, css = '' ) => `<!DOCTYPE html><html><head><style>body{margin:0}${ css }</style></head><body>${ body }</body></html>`;
	it( 'ships a middle document selected only inside its own width range, with its own anchor identities', () => {
		const desktop = doc( '<nav><a href="#about" data-blocks-engine-capture-anchor-fragment="about">About</a></nav><div class="cols"><section id="about" data-blocks-engine-capture-anchor-target="about">Desktop</section></div>' );
		const mobile = doc( '<section class="stack"><p id="about" data-blocks-engine-capture-anchor-target="about">Phone</p></section>' );
		const middle = doc( '<nav><a href="#about" data-blocks-engine-capture-anchor-fragment="about">About</a></nav><div class="grid"><article id="about" data-blocks-engine-capture-anchor-target="about">Middle</article></div>', '.grid{display:grid}' );
		const result = assembleResponsiveCapture( {
			rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile, switchWidth: 799,
			portableMiddleHtml: [ { html: middle, minWidth: 800, maxWidth: 1279 } ],
		} );
		expect( result.hasMobileDocument ).toBe( true );
		expect( result.evidence ).toMatchObject( { variants: 3, outcome: 'dual-structural', widthRanges: [
			{ document: 'mobile', maxWidth: 799 }, { document: 'middle', minWidth: 800, maxWidth: 1279 }, { document: 'desktop', minWidth: 1280 },
		] } );
		const $ = cheerio.load( result.html );
		expect( $( 'body > div' ).toArray().map( node => $( node ).attr( 'class' ) ) ).toEqual( [ DESKTOP_DOCUMENT_CLASS, MIDDLE_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS ] );
		expect( $( `.${ MIDDLE_DOCUMENT_CLASS } article` ).attr( 'id' ) ).toBe( 'about--data-blocks-engine-capture-middle' );
		// Authored links stay route-independent (#1569); the visible copy is resolved at navigation.
		expect( $( `.${ MIDDLE_DOCUMENT_CLASS } a` ).attr( 'href' ) ).toBe( '#about' );
		expect( $( `.${ MOBILE_DOCUMENT_CLASS } p` ).attr( 'id' ) ).toBe( 'about--data-blocks-engine-capture-mobile' );
		expect( result.html ).toContain( `@media(min-width:800px) and (max-width:1279px){.${ DESKTOP_DOCUMENT_CLASS }{display:none!important}.${ MIDDLE_DOCUMENT_CLASS }{display:contents!important}}` );
		expect( result.html ).toMatch( /<style media="\(min-width:800px\) and \(max-width:1279px\)">[^<]*:where\(\.data-blocks-engine-capture-middle-document\) \.grid\{display:grid\}/ );
	} );

	const title = ( css: string, body = '<header><h1 id="title">Title</h1></header><main id="content"><p>Text</p></main>' ) => doc( body, css );
	const ranges = ( desktop: string, middle: string, mobile: string ) => assembleResponsiveCapture( {
		rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile, switchWidth: 767,
		portableMiddleHtml: [ { html: middle, minWidth: 768, maxWidth: 1023 } ],
	} );

	it( 'keeps phone labels attached when a tablet fold would reuse another field’s id', () => {
		const form = ( start: number ) => page( `<main id="page"><form>${ [ 'Email', 'City' ].map( ( caption, index ) => {
			const id = `input${ start + index }`;
			return `<div><label for="${ id }">${ caption }</label><input id="${ id }"></div>`;
		} ).join( '' ) }</form></main>` );
		const $ = cheerio.load( routePhoneDocumentFragments( ranges( form( 1 ), form( 3 ), form( 2 ) ).html, '/index.html' ) );
		const phone = $( `.${ MOBILE_DOCUMENT_CLASS }` );
		expect( phone.find( 'input' ).toArray().map( input =>
			$( input ).siblings( 'label' ).filter( ( _, label ) => label.attribs.for === input.attribs.id ).text()
		) ).toEqual( [ 'Email', 'City' ] );
	} );

	it.each( [
		[ '', 'Required|', 'Required|' ],
		[ '|Required', '', '' ],
		[ 'Required|', '|Required', 'Required|' ],
	] )( 'preserves plain field hints across widths (%s, %s, %s)', ( wide, middle, phone ) => {
		const form = ( id: string, hint: string ) => page( `<main id="page"><form><div>${ ( hint || '|' ).replace( '|', `<label for="${ id }">Email</label><input id="${ id }">` ) }</div></form></main>` );
		const $ = cheerio.load( ranges( form( 'wide1', wide ), form( 'medium1', middle ), form( 'small1', phone ) ).html );
		const text = [ DESKTOP_DOCUMENT_CLASS, MIDDLE_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS ].map( name => $( `.${ name } form` ).text() );
		expect( text ).toEqual( [ wide, middle, phone ].map( hint => ( hint || '|' ).replace( '|', 'Email' ) ) );
	} );

	it.each( [
		[ 'caption', 'Email *', '', '' ],
		[ 'outer hint', 'Email', 'Required', '' ],
		[ 'extra control', 'Email', '', '<select></select>' ],
	] )( 'keeps the phone field and its %s after a tablet fold', ( _, caption, hint, extra ) => {
		const form = ( id: string, text = 'Email', prefix = '', suffix = '' ) =>
			page( `<main id="page"><form><div>${ prefix }<p><label for="${ id }">${ text }</label><input id="${ id }"></p></div>${ suffix }</form></main>` );
		const result = ranges( form( 'g0x' ), form( 'g1x' ), form( 'g2x', caption, hint, extra ) );
		const $ = cheerio.load( routePhoneDocumentFragments( result.html, '/index.html' ) );
		const phone = $( `.${ MOBILE_DOCUMENT_CLASS } form` );
		expect( phone.text() ).toBe( hint + caption );
		expect( phone.find( 'label' ).attr( 'for' ) ).toBe( phone.find( 'input' ).attr( 'id' ) );
		expect( phone.find( 'select' ) ).toHaveLength( extra ? 1 : 0 );
	} );

	it.each( [
		[ 'repeated ids', '<input type="hidden" id="token"><input type="hidden" id="token">', '', '' ],
		[ 'a phone search box', '', '<div id="search">Search<input id="query"></div>', '' ],
		[ 'spacing in a hint', '', '', ' ' ],
	] )( 'keeps one document with %s', ( _, prefix, phoneOnly, space ) => {
		const form = ( phone: boolean ) => page( `<main id="page">${ phone ? phoneOnly : '' }<form>${ prefix }<div>Required${ phone ? space : '' }<label for="email">Email</label><input id="email"></div></form></main>` );
		const result = ranges( form( false ), form( false ), form( true ) );
		expect( cheerio.load( result.html )( 'main' ) ).toHaveLength( 1 );
	} );

	it( 'avoids hidden label targets when two forms reuse a stable input id', () => {
		const form = ( caption: string ) => `<form><div><label for="email">${ caption }</label><input id="email"></div></form>`;
		const layout = ( caption: string ) => page( `<main id="page">${ form( caption ) }${ form( 'Email' ) }</main>` );
		const result = ranges( layout( 'Email' ), layout( 'Email address' ), layout( 'Email' ) );
		const $ = cheerio.load( routePhoneDocumentFragments( result.html, '/index.html' ) );
		expect( $( 'main' ) ).toHaveLength( 1 );
		expect( $( 'form input' ) ).toHaveLength( 2 );
	} );

	it( 'keeps one document when only a line break changes outside a stable form', () => {
		const form = ( gap: string ) => page( `<main id="page"><p id="t">Plain${ gap }words here</p><form><label for="email">Email</label><input id="email"></form></main>` );
		const result = ranges( form( ' ' ), form( ' ' ), form( '<br>' ) );
		expect( cheerio.load( result.html )( 'main' ) ).toHaveLength( 1 );
	} );

	it( 'shows one form with a working label when its structure changes on phones', async () => {
		const form = ( id: string, wrapLabel = false ) => {
			const label = `<label for="${ id }">Email</label>`;
			return `<form><div>${ wrapLabel ? `<div>${ label }</div>` : label }<input id="${ id }"></div><button>Send</button></form>`;
		};
		const layout = ( content: string ) => page( `<main id="page">${ content }</main>` );
		const browser = await chromium.launch();
		try {
			const tab = await browser.newPage();
			for ( const change of [ 'form wrapper', 'sibling container', 'label wrapper' ] ) {
				const wide = ( id: string ) => layout( change === 'sibling container' ? `<div><p>Info</p>${ form( id ) }</div>` : form( id ) );
				const phone = change === 'sibling container' ? `<div><p>Info</p></div><div>${ form( 'g2x0' ) }</div>` :
					change === 'form wrapper' ? `<div>${ form( 'g2x0' ) }</div>` : form( 'g2x0', true );
				const result = ranges( wide( 'g0x0' ), wide( 'g1x0' ), layout( phone ) );
				await tab.setContent( routePhoneDocumentFragments( result.html, '/index.html' ) );
				for ( const width of [ 390, 768, 1280, 1440 ] ) {
					await tab.setViewportSize( { width, height: 800 } );
					const context = `${ change } at ${ width }px`;
					const visible = await tab.locator( 'label:visible,input:visible,button:visible' ).evaluateAll( nodes => nodes.map( node => node.tagName ) );
					expect.soft( visible, context ).toEqual( [ 'LABEL', 'INPUT', 'BUTTON' ] );
					if ( ! visible.includes( 'LABEL' ) ) continue;
					await tab.locator( 'label:visible' ).click();
					expect.soft( await tab.locator( 'input:visible:focus' ).count(), context ).toBe( 1 );
				}
			}
		} finally { await browser.close(); }
	} );

	it( 'keeps one labelled field across three ranges with a captured class stylesheet', () => {
		const form = ( id: string ) => page( `<main id="page"><form><input class="field" id="${ id }"><label for="${ id }">Name</label></form></main>`, '<link rel="stylesheet" href="/layout.css">' );
		const css = new Map( [ [ '/layout.css', '.field{color:red}' ] ] );
		const desktop = form( 'input3' ), phone = form( 'input9' );
		const result = assembleResponsiveCapture( {
			rawDesktopHtml: desktop, rawMobileHtml: phone, portableDesktopHtml: desktop, portableMobileHtml: phone, switchWidth: 767,
			portableMiddleHtml: [ { html: form( 'input6' ), minWidth: 768, maxWidth: 1023 } ],
			readLinkedStylesheet: href => css.get( href ),
		} );
		const $ = cheerio.load( result.html );
		expect( $( 'form input' ).map( ( _, node ) => node.attribs.id ).get() ).toEqual( [ 'input3' ] );
		expect( $( 'form label' ).map( ( _, node ) => node.attribs.for ).get() ).toEqual( [ 'input3' ] );
	} );

	it( 'keeps the tablet field visible when only the phone has a hint', async () => {
		const form = ( id: string, hint = '' ) => page( `<main id="page"><form><div><label for="${ id }">Email</label><input id="${ id }">${ hint }</div></form></main>` );
		const result = ranges( form( 'wide1' ), form( 'medium1' ), form( 'small1', '<small>Help</small>' ) );
		const browser = await chromium.launch();
		try {
			const tab = await browser.newPage( { viewport: { width: 768, height: 800 } } );
			await tab.setContent( result.html );
			expect( await tab.locator( 'label:visible' ).allTextContents() ).toEqual( [ 'Email' ] );
			await tab.locator( 'label:visible' ).click();
			expect( await tab.locator( 'input:visible:focus' ).count() ).toBe( 1 );
		} finally { await browser.close(); }
	} );

	it( 'keeps a shared label id attached when the phone field cannot be renamed', () => {
		const form = ( id: string, hint = '' ) => page( `<main id="page"><form><div><label id="lab" for="${ id }">Email</label><input id="${ id }">${ hint }</div></form></main>` );
		const result = ranges( form( 'wide1' ), form( 'medium1' ), form( 'small1', '<small>Help</small>' ) );
		const $ = cheerio.load( routePhoneDocumentFragments( result.html, '/index.html' ) );
		expect( $( 'label[for="small1"]' ).text() ).toBe( 'Email' );
		expect( $( '#lab' ) ).toHaveLength( 1 );
	} );

	it( 'hides a phone line break on desktop even when all other elements match', () => {
		const text = ( gap: string ) => page( `<main id="page"><p id="t">Plain${ gap }words here</p></main>` );
		const result = assembleResponsiveCapture( {
			rawDesktopHtml: text( ' ' ), portableDesktopHtml: text( ' ' ),
			rawMobileHtml: text( '<br>' ), portableMobileHtml: text( '<br>' ), switchWidth: 767,
		} );
		const $ = cheerio.load( result.html );
		expect( $( 'style' ).text() ).toContain( `@media(min-width:768px){.${ $( 'br' ).attr( 'class' ) }{display:none!important}}` );
	} );

	it( 'ships one document when every width range has the same structure, with each style in its own range (#2755)', () => {
		const result = ranges( title( '#title{font-size:62px}' ), title( '#title{font-size:48px}' ), title( '#title{font-size:24px}' ) );
		expect( result.hasMobileDocument ).toBe( false );
		expect( result.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-equivalent' } );
		expect( result.evidence?.reason ).toMatch( /^the source selects 3 layouts by width and all reconcile; / );
		const $ = cheerio.load( result.html );
		expect( $( 'h1' ) ).toHaveLength( 1 );
		expect( $( `.${ MIDDLE_DOCUMENT_CLASS }` ) ).toHaveLength( 0 );
		const media = ( size: string ) => $( 'style' ).toArray().filter( node => $( node ).text().includes( `font-size:${ size }` ) ).map( node => $( node ).attr( 'media' ) );
		expect( media( '62px' ) ).toEqual( [ '(min-width:768px) and (min-width:1024px)' ] );
		expect( media( '48px' ) ).toEqual( [ '(min-width:768px) and (max-width:1023px)' ] );
		expect( media( '24px' ) ).toEqual( [ '(max-width:767px)' ] );
	} );

	it( 'ships every document when one width range does not reconcile', () => {
		const desktop = title( '#title{font-size:62px}' );
		const result = ranges( desktop, title( '#title{font-size:48px}' ), doc( '<section class="stack"><ul><li>Phone only</li></ul></section>' ) );
		expect( result.evidence ).toMatchObject( { variants: 3, outcome: 'dual-structural' } );
	} );

	it( 'keeps one runtime class number apart in each width range', () => {
		// A CSS-in-JS runtime numbers classes per render: `.r1` is a different rule at every width.
		const page = ( css: string, a: string, b: string ) => title( css, `<main id="content"><p id="a" class="${ a }">A</p><p id="b" class="${ b }">B</p></main>` );
		const result = ranges(
			page( '.r1{color:red}.r2{color:orange}', 'r1', 'r2' ),
			page( '.r3{color:green}.r1{color:lime}', 'r3', 'r1' ),
			page( '.r3{color:blue}.r1{color:navy}', 'r1', 'r3' )
		);
		expect( result.evidence?.variants ).toBe( 1 );
		const $ = cheerio.load( result.html );
		// Every generated class on #b that a phone-only stylesheet styles must be the phone's own (.r3, blue).
		const phoneCss = $( 'style' ).toArray().filter( node => $( node ).attr( 'media' ) === '(max-width:767px)' ).map( node => $( node ).text() ).join( '' );
		const reached = ( id: string ) => ( $( id ).attr( 'class' ) ?? '' ).split( ' ' )
			.flatMap( token => [ ...phoneCss.matchAll( /([^{}]+)\{color:(\w+)\}/g ) ].filter( rule => new RegExp( `\\.${ token }(?![\\w-])` ).test( rule[ 1 ] ) ).map( rule => rule[ 2 ] ) );
		expect( new Set( reached( '#a' ) ) ).toEqual( new Set( [ 'navy' ] ) );
		expect( new Set( reached( '#b' ) ) ).toEqual( new Set( [ 'blue' ] ) );
	} );

	it( 'ships every document when only part of the middle layout matches desktop', () => {
		const desktop = title( '', '<main id="content"><p id="shared">Text</p><aside>Wide</aside></main>' );
		const middle = title( '', '<main id="content"><p id="shared">Text</p><ul><li>Middle only</li></ul></main>' );
		expect( ranges( desktop, middle, desktop ).evidence ).toMatchObject( { variants: 3, outcome: 'dual-structural' } );
	} );

	it( 'ships every document when the middle layout has its own body classes', () => {
		const desktop = title( '#title{font-size:62px}' );
		const middle = title( '#title{font-size:48px}' ).replace( '<body>', '<body class="tablet">' );
		expect( ranges( desktop, middle, title( '#title{font-size:24px}' ) ).evidence ).toMatchObject( { variants: 3, outcome: 'dual-structural' } );
	} );

	it( 'samples a common tablet width inside the range, else its midpoint', () => {
		expect( middleLayoutSampleWidth( { minWidth: 800, maxWidth: 1279 } ) ).toBe( 1024 );
		expect( middleLayoutSampleWidth( { minWidth: 1100, maxWidth: 1199 } ) ).toBe( 1149 );
		expect( middleLayoutSampleWidth( { minWidth: 800 } ) ).toBeUndefined();
	} );
} );

describe( 'phone stylesheet order in a collapsed document', () => {
	// The phone base sheet differs from desktop's; the narrow sheet after it is
	// shared and overrides the base at equal specificity.
	const page = ( base: string, extra = '' ) => `<!DOCTYPE html><html><head><style data-sheet="base">${ base }</style><style data-sheet="narrow">@media (max-width:767px){.pad{padding-top:40px}}</style>${ extra }</head><body><section id="band" class="pad"><p id="copy">Text</p></section></body></html>`;
	const collapse = ( desktop: string, mobile: string ) => assembleResponsiveCapture( {
		rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile, switchWidth: 767,
	} );

	it( 'replays a differing phone stylesheet before the shared one that overrides it', () => {
		const result = collapse( page( '.pad{padding-top:0;color:red}' ), page( '.pad{padding-top:0;color:blue}' ) );
		expect( result.evidence?.variants ).toBe( 1 );
		expect( result.html.indexOf( 'color:blue' ) ).toBeGreaterThan( result.html.indexOf( 'color:red' ) );
		expect( result.html.indexOf( 'color:blue' ) ).toBeLessThan( result.html.indexOf( 'padding-top:40px' ) );
		expect( result.html ).not.toContain( 'phone replay' );
	} );

	it( 'keeps the order around a shared linked stylesheet, and replays a later phone sheet last', () => {
		const tail = ( color: string ) => `<link rel="stylesheet" href="/shared.css"><style>#copy{color:${ color }}</style>`;
		const { html } = collapse( page( '.pad{padding-top:0;color:red}', tail( 'black' ) ), page( '.pad{padding-top:0;color:blue}', tail( 'green' ) ) );
		const at = [ 'color:blue', 'padding-top:40px', '/shared.css', 'color:green' ].map( text => html.indexOf( text ) );
		expect( at ).not.toContain( -1 );
		expect( at ).toEqual( [ ...at ].sort( ( a, b ) => a - b ) );
	} );
} );

describe( 'one route, two builds of a component', () => {
	const doc = ( body: string, css: string ) => `<!DOCTYPE html><html><head><style>body{margin:0}</style><style>${ css }</style></head><body>${ body }</body></html>`;
	// A rolling deploy served the phone document another build of the avatar's
	// stylesheet: other hashes and a renamed modifier, the same rules.
	const avatarCss = ( hash: string, modifier: string ) =>
		`._avatar_${ hash }_7{border-radius:50%;width:26px}._avatar_${ hash }_7.${ modifier }_${ hash }_20{fill:var(--accent, #123456)}._avatar_${ hash }_7 ._initials_${ hash }_23:before{color:#fff}`;
	const page = ( hash: string, modifier: string, { icon, phone }: { icon: string; phone: boolean } ) => doc(
		`<header id="site-header"><div id="bar" class="bar"><div class="avatar _avatar_${ hash }_7 ${ modifier }_${ hash }_20"><svg></svg></div>` +
		`<div class="icon" style="${ icon }"></div></div></header><main id="content">${ phone ? '<p id="phone-note">Phone</p>' : '<p id="wide-note">Wide</p>' }</main>`,
		avatarCss( hash, modifier ) + ( phone ? '.bar{gap:4px}' : '.bar{gap:8px}' )
	);

	it( 'keeps the desktop class names when the phone build\'s rules are the same rules', () => {
		const desktop = page( 'k3p7x', '_withThemeOverrides', { icon: 'padding-bottom:119.5260663507109%', phone: false } );
		const mobile = page( 'q9z2m', '_withColorWiring', { icon: 'padding-bottom:119.5260663507109%', phone: true } );
		const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( assembled.html );
		expect( $( '.avatar' ).toArray().map( node => $( node ).attr( 'class' ) ) ).toEqual( Array( $( '.avatar' ).length ).fill( 'avatar _avatar_k3p7x_7 _withThemeOverrides_k3p7x_20' ) );
		expect( assembled.html ).not.toContain( 'q9z2m' );
	} );

	it( 'keeps both class names when the builds\' rules differ', () => {
		const desktop = page( 'k3p7x', '_withThemeOverrides', { icon: '', phone: false } );
		const mobile = page( 'q9z2m', '_withColorWiring', { icon: '', phone: true } ).replace( '#123456', '#654321' );
		const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembled.html ).toContain( 'q9z2m' );
	} );

	it( 'keeps the authored inline style a client-rendered document rounded', () => {
		const desktop = page( 'k3p7x', '_withThemeOverrides', { icon: 'padding-bottom: 119.526%;', phone: false } );
		const mobile = page( 'k3p7x', '_withThemeOverrides', { icon: 'padding-bottom:119.5260663507109%', phone: true } );
		const assembled = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( assembled.html );
		expect( $( '.icon' ).toArray().map( node => $( node ).attr( 'style' ) ) ).toEqual( Array( $( '.icon' ).length ).fill( 'padding-bottom:119.5260663507109%' ) );
		expect( $( '.icon' ).attr( 'class' ) ).toBe( 'icon' );
	} );
} );

it( 'keeps a document body inline box on the real body at that document widths', async () => {
	// A Stencil theme writes the phone body's padding under its fixed banner and
	// header at load; author CSS says 55px. The wrapper carrying the style is
	// display:contents, so the real body must take the padding.
	const css = '<style>body{padding-top:55px;color:rgb(1,2,3)}</style>';
	const desktop = `<html><head>${ css }</head><body class="site"><main>Desktop</main><nav>Wide</nav></body></html>`;
	const mobile = `<html><head>${ css }</head><body class="site" style="padding-top: 103.98px; color: rgb(9, 9, 9)"><main>Phone</main><button>Menu</button></body></html>`;
	const { html } = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
	const browser = await chromium.launch();
	try {
		const tab = await browser.newPage();
		const read = async ( width: number ) => {
			await tab.setViewportSize( { width, height: 800 } );
			await tab.setContent( html );
			return tab.evaluate( () => [ getComputedStyle( document.body ).paddingTop, getComputedStyle( [ ...document.querySelectorAll( 'main' ) ].find( main => main.getClientRects().length )! ).color ] );
		};
		expect( { phone: await read( 390 ), desktop: await read( 1440 ) } ).toEqual( {
			phone: [ '103.98px', 'rgb(9, 9, 9)' ],
			desktop: [ '55px', 'rgb(1, 2, 3)' ],
		} );
	} finally { await browser.close(); }
} );
