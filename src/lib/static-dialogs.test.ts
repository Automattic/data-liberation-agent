import { describe, expect } from 'vitest';
import { it } from '../../test/browser.js';

import * as cheerio from 'cheerio';
import { wireCapturedDialogs, wireCapturedRouteNavigation } from './static-dialogs.js';
import type { CapturedDialogInteraction } from './screenshot/interaction-capture.js';
import { captureTriggeredDialogs } from './screenshot/interaction-capture.js';

const captured: CapturedDialogInteraction = {
	status: 'captured',
	trigger: {
		selector: 'body > button',
		tag: 'button',
		ariaHaspopup: '',
		label: 'Open Menu',
		dataBindings: {},
	},
	dialog: {
		selector: '#menu',
		tag: 'div',
		ariaModal: true,
		ariaLabel: 'Menu',
		html: '<nav><a href="/about">About</a></nav>',
		htmlBytes: 32,
		htmlTruncated: false,
	},
};

/** Generated panel ids name their control; number them in order of appearance for literal assertions. */
function ordinalDialogIds( html: string ): string {
	const seen = new Map< string, string >();
	return html.replace( /data-blocks-engine-capture-dialog-[0-9a-f]{10}(?:-\d+)?/g, id => {
		if ( ! seen.has( id ) ) seen.set( id, `data-blocks-engine-capture-dialog-${ seen.size }` );
		return seen.get( id )!;
	} );
}

describe( 'wireCapturedDialogs', () => {
	// #1261: identical chrome must serialize identically on every route.
	it( 'gives the same control the same panel id whatever else the route wires first', () => {
		const cart: CapturedDialogInteraction = {
			...captured,
			trigger: { ...captured.trigger, selector: 'header > a.cart', tag: 'a', label: 'Cart with 0 items' },
			dialog: { ...captured.dialog!, selector: '#side-cart', ariaLabel: 'Side cart', presentation: 'modal', html: '<div id="side-cart"><h2>Cart</h2></div>' },
		};
		const share: CapturedDialogInteraction = {
			...captured,
			trigger: { ...captured.trigger, selector: 'main > button.share', label: 'Share' },
			dialog: { ...captured.dialog!, selector: '#share', ariaLabel: 'Share', presentation: 'modal', html: '<div id="share"><p>Share this</p></div>' },
		};
		const header = '<header><a class="cart" role="button" aria-label="Cart with 0 items" href="/cart">Cart</a></header>';
		const plain = wireCapturedDialogs( `<html><head></head><body>${ header }<main><p>About</p></main></body></html>`, [ cart ] );
		const withPageDialog = wireCapturedDialogs( `<html><head></head><body>${ header }<main><button class="share">Share</button></main></body></html>`, [ share, cart ] );
		const headerOf = ( html: string ) => cheerio.load( html )( 'header' ).toString();
		expect( headerOf( plain ) ).toContain( 'data-blocks-engine-capture-dialog-trigger=' );
		expect( headerOf( withPageDialog ) ).toBe( headerOf( plain ) );
	} );

	it( 'keeps generated panel ids distinct for same-labelled controls and responsive documents', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><div class="data-blocks-engine-capture-desktop-document"><button>Open Menu</button><button>Open Menu</button></div><div class="data-blocks-engine-capture-mobile-document"><button>Open Menu</button></div></body></html>',
			[ captured ]
		);
		const $ = cheerio.load( html );
		const ids = $( '[data-blocks-engine-capture-dialog-trigger]' ).toArray().map( element => $( element ).attr( 'aria-controls' ) );
		expect( ids ).toHaveLength( 3 );
		expect( new Set( ids ).size ).toBe( 3 );
		for ( const id of ids ) expect( $( `[id="${ id }"]` ) ).toHaveLength( 1 );
	} );

	it( 'gives a desktop document control the panel id the same control gets in a single document', () => {
		const panelId = ( body: string ) => cheerio.load( wireCapturedDialogs( `<html><head></head><body>${ body }</body></html>`, [ captured ] ) )( '[data-blocks-engine-capture-dialog-trigger]' ).first().attr( 'aria-controls' );
		const single = panelId( '<header><button>Open Menu</button></header>' );
		const desktop = panelId( '<div class="data-blocks-engine-capture-desktop-document"><header><button>Open Menu</button></header></div><div class="data-blocks-engine-capture-mobile-document"><header><button>Open Menu</button></header></div>' );
		expect( single ).toBeTruthy();
		expect( desktop ).toBe( single );
	} );

	it( 'consumes retained source selectors before removing them from adopted panels', () => {
		const html = '<html><body><button>Open Menu</button><nav data-blocks-engine-capture-source-selector="body > nav:nth-of-type(2)"><a href="/about">About</a></nav></body></html>';
		const portable = wireCapturedDialogs( html, [ {
			...captured,
			dialog: { ...captured.dialog!, selector: 'body > nav:nth-of-type(2)', tag: 'nav', presentation: 'dropdown', html: '<nav><a href="/about">About</a></nav>' },
		} ] );
		const $ = cheerio.load( portable );
		expect( $( 'nav' ) ).toHaveLength( 1 );
		expect( $( 'nav' ).attr( 'data-blocks-engine-capture-dialog-panel' ) ).toBeTruthy();
		expect( $( 'button' ).attr( 'aria-controls' ) ).toBe( $( 'nav' ).attr( 'id' ) );
		expect( portable ).not.toContain( 'data-blocks-engine-capture-source-selector' );
	} );
	it( 'adopts the renamed resting panel of a reconciled device instead of duplicating it', () => {
		const menu = ( id: string, gate = '' ) => `<button id="open" ${ gate }>Open Menu</button><section><div id="${ id }" ${ gate } role="dialog" aria-modal="true" tabindex="-1" hidden><p>Closed menu</p></div></section>`;
		const state: CapturedDialogInteraction = {
			...captured,
			trigger: { ...captured.trigger, id: 'open', selector: '#open' },
			dialog: { ...captured.dialog!, id: 'menu', device: 'mobile', presentation: 'modal', html: '<div id="menu" role="dialog" aria-modal="true" tabindex="-1"><p>Opened menu</p></div>' },
		};
		const $ = cheerio.load( wireCapturedDialogs( menu( 'menu--data-blocks-engine-capture-mobile', 'data-blocks-engine-capture-device-only="mobile"' ), [ state ] ) );
		const separate = cheerio.load( wireCapturedDialogs( `<div class="data-blocks-engine-capture-mobile-document">${ menu( 'menu' ) }</div>`, [ state ] ) );
		expect( $( '#open' ).attr( 'aria-controls' ) ).toBe( separate( '#open' ).attr( 'aria-controls' ) );
		const panel = $( '[data-blocks-engine-capture-dialog-panel]' );
		expect( panel.children( '[role="dialog"]' ) ).toHaveLength( 1 );
		expect( panel.text() ).toBe( 'Closed menu' );
		expect( $( '#menu--data-blocks-engine-capture-mobile' ) ).toHaveLength( 1 );
		expect( $( 'section' ).children() ).toHaveLength( 0 );
		expect( JSON.parse( $( '#open' ).attr( 'data-blocks-engine-capture-dialog-panel-state' )! ).html ).toContain( 'Opened menu' );
	} );

	it( 'removes unused source selectors when no dialogs were captured', () => {
		const portable = wireCapturedDialogs( '<html><body><nav data-blocks-engine-capture-source-selector="body > nav">Menu</nav></body></html>', [] );
		expect( portable ).not.toContain( 'data-blocks-engine-capture-source-selector' );
		expect( cheerio.load( portable )( 'nav' ).text() ).toBe( 'Menu' );
	} );
	it.each( [ 'modal', 'dropdown' ] as const )( 'hoists a fallback %s panel out of a mid-sentence paragraph', presentation => {
		const paragraph = '<p id="artists">Artists: <a href="#first">First</a>, <span><em><a id="open" href="#elise">Elise Barnett</a></em></span>, <a href="#last">Last</a>.</p>';
		const html = wireCapturedDialogs( `<html><body><main>${ paragraph }</main></body></html>`, [ {
			...captured,
			trigger: { ...captured.trigger, selector: '#open', tag: 'a', label: 'Elise Barnett' },
			dialog: { ...captured.dialog!, presentation },
		} ] );
		const $ = cheerio.load( html );
		const assertStructure = ( document: cheerio.CheerioAPI ) => {
			expect( document( 'main > p' ) ).toHaveLength( 1 );
			expect( document( '#artists' ).text() ).toBe( 'Artists: First, Elise Barnett, Last.' );
			expect( document( '#artists a' ).map( ( _, node ) => [ [ document( node ).attr( 'href' ), document( node ).text() ] ] ).get() )
				.toEqual( [ [ '#first', 'First' ], [ '#elise', 'Elise Barnett' ], [ '#last', 'Last' ] ] );
			expect( document( '#artists > span > em > #open' ) ).toHaveLength( 1 );
			expect( document( '#artists' ).next().is( 'main > [data-blocks-engine-capture-dialog-panel]' ) ).toBe( true );
			expect( document( '#artists [data-blocks-engine-capture-dialog-panel]' ) ).toHaveLength( 0 );
		};
		assertStructure( $ );
		const reparsed = cheerio.load( $.html() );
		assertStructure( reparsed );
		// Detect repairs on the first parse too, not merely stability after repair.
		expect( $.html() ).toBe( html );
		expect( reparsed.html() ).toBe( html );
	} );
	it( 'wires only the labelled control when responsive documents repeat a trigger ID', () => {
		const html = '<html><body><div class="desktop"><a id="1" href="/projects">Projects</a></div>'
			+ '<div class="mobile"><a id="1" role="button" aria-label="Open menu"></a><div id="menu" hidden><a href="/about">About</a></div></div></body></html>';
		const $ = cheerio.load( wireCapturedDialogs( html, [ {
			...captured,
			trigger: { ...captured.trigger, selector: '#\\31 ', id: '1', tag: 'a', label: 'Open menu' },
		} ] ) );
		expect( $( '[data-blocks-engine-capture-dialog-trigger]' ).toArray().map( node => $( node ).attr( 'aria-label' ) ) ).toEqual( [ 'Open menu' ] );
		expect( $( '.desktop a' ).attr( 'href' ) ).toBe( '/projects' );
	} );
	it( 'wires the labelled control when a phone-observed trigger ID names another control in the shipped document', () => {
		// The phone runtime gave the menu toggle ID 1; the shipped (desktop-identity) document gave it 6 and ID 1 to an unrelated control.
		const html = '<html><body><header><a id="1" role="button" aria-haspopup="menu" href="#">More</a>'
			+ '<a id="6" role="button" aria-haspopup="menu" aria-label="Open menu" href="#"></a></header><div id="menu" hidden><a href="/about">About</a></div></body></html>';
		const $ = cheerio.load( wireCapturedDialogs( html, [ {
			...captured,
			trigger: { ...captured.trigger, selector: '#\\31 ', id: '1', tag: 'a', ariaHaspopup: 'menu', label: 'Open menu' },
		} ] ) );
		expect( $( '[data-blocks-engine-capture-dialog-trigger]' ).toArray().map( node => $( node ).attr( 'id' ) ) ).toEqual( [ '6' ] );
	} );
	// ~1 second: a "More" submenu whose closed state is authored CSS (#2545).
	it( 'exports an adopted dropdown closed without its runtime, and still opens it with one', async ({ newPage }) => {
		const portable = wireCapturedDialogs( `<html><head><style>.drop{visibility:hidden;position:absolute}.drop.shown{visibility:visible}</style></head><body>
			<nav><div id="more" role="button" tabindex="0" aria-haspopup="menu">More</div><div id="drop" class="drop"></div></nav></body></html>`, [ {
			...captured,
			trigger: { ...captured.trigger, selector: '#more', id: 'more', tag: 'div', ariaHaspopup: 'menu', label: 'More' },
			dialog: { ...captured.dialog!, selector: '#drop', id: 'drop', presentation: 'dropdown',
				html: '<div id="drop" class="drop shown" style="inset: 30px auto auto 10px; display: block !important; visibility: visible !important;"><a href="/contact/">Contact</a></div>' },
		} ] );
		const panel = cheerio.load( portable )( '#drop' );
		expect( panel.hasClass( 'shown' ) ).toBe( false );
		expect( panel.attr( 'style' ) ).toBeUndefined();

		const page = await newPage();
		const link = page.locator( '#drop a' );
		await page.setContent( portable.replace( /<script[\s\S]*?<\/script>/g, '' ) );
		expect( await link.isVisible(), 'closed when scripts are inert' ).toBe( false );
		await page.setContent( portable );
		for ( let repeat = 0; repeat < 2; repeat++ ) {
			expect( await link.isVisible() ).toBe( false );
			await page.locator( '#more' ).click();
			expect( await link.isVisible() ).toBe( true );
			await page.keyboard.press( 'Escape' );
		}
	} );
	// ~1 second: reduced mebenedetto.com /jujuy-2022/ dual-document tree.
	it( 'restores duplicate source panel IDs inside synthesized responsive menus', async ({ newPage }) => {
		const document = ( device: string ) => `<div class="${ device }"><header><nav>
			<button aria-label="Open menu">Open menu</button>
			<div id="modal-2" class="wp-block-navigation__responsive-container"><a href="#${ device }">${ device }</a></div>
		</nav></header></div>`;
		const html = `<html><head><style>.desktop{display:none}.wp-block-navigation__responsive-container{display:none}.is-menu-open{display:flex}</style></head><body>${ document( 'desktop' ) }${ document( 'mobile' ) }</body></html>`;
		const state: CapturedDialogInteraction = {
			...captured,
			trigger: { ...captured.trigger, selector: 'body > div > header > nav > button', label: 'Open menu' },
			dialog: { ...captured.dialog!, selector: '#modal-2', id: 'modal-2', tag: 'div', restingInline: true,
				html: '<div id="modal-2" class="wp-block-navigation__responsive-container has-modal-open is-menu-open" style="display: flex !important; visibility: visible !important;"><a href="#opened">Opened menu</a></div>' },
		};
		const portable = wireCapturedDialogs( html, [ state ] );
		const $ = cheerio.load( portable );
		const panels = $( '.wp-block-navigation__responsive-container' );
		expect( panels ).toHaveLength( 2 );
		expect( $( '.is-menu-open,.has-modal-open' ) ).toHaveLength( 0 );
		panels.each( ( _, panel ) => expect( $( panel ).attr( 'style' ) ?? '' ).not.toMatch( /display|visibility/ ) );
		expect( $( '.desktop [data-blocks-engine-capture-existing-panel]' ).text() ).toBe( 'desktop' );
		expect( $( '.mobile [data-blocks-engine-capture-existing-panel]' ).text() ).toBe( 'mobile' );

		{
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( portable );
			const trigger = page.locator( '.mobile button' ).first();
			for ( let repeat = 0; repeat < 2; repeat++ ) {
				expect( await page.locator( '.mobile [data-blocks-engine-capture-existing-panel] a' ).isVisible() ).toBe( false );
				await trigger.click();
				expect( await page.locator( '.mobile [data-blocks-engine-capture-existing-panel] a' ).isVisible() ).toBe( true );
				expect( await page.locator( '.mobile [data-blocks-engine-capture-existing-panel]' ).textContent() ).toBe( 'Opened menu' );
				await page.keyboard.press( 'Escape' );
				expect( await page.locator( '.mobile [data-blocks-engine-capture-existing-panel]' ).textContent() ).toBe( 'mobile' );
				expect( await page.locator( '.is-menu-open,.has-modal-open' ).count() ).toBe( 0 );
			}
		}
	} );
	it.each( [
		{ wrapper: '<div id="shell"><x-modal id="m1"> \n<!-- resting host -->PANEL\n </x-modal></div>', retained: [] },
		{ wrapper: '<x-modal id="m1">PANEL<span>Other content</span></x-modal>', retained: [ 'm1' ] },
		{ wrapper: '<x-modal id="m1">PANEL Other text</x-modal>', retained: [ 'm1' ] },
		{ wrapper: '<main id="landmark"><x-modal id="m1">PANEL</x-modal></main>', retained: [ 'landmark' ] },
		{ wrapper: '<div role="navigation" id="landmark"><x-modal id="m1">PANEL</x-modal></div>', retained: [ 'landmark' ] },
	] )( 'removes only vacated dialog ancestors: $wrapper', ( { wrapper, retained } ) => {
		const panel = '<div role="dialog">Size guide content</div>';
		const html = wireCapturedDialogs(
			`<html><body><x-opener data-target="#m1"><button aria-haspopup="dialog">Size guide</button></x-opener>${ wrapper.replace( 'PANEL', panel ) }</body></html>`,
			[ {
				...captured,
				trigger: { ...captured.trigger, selector: 'x-opener > button', label: 'Size guide' },
				dialog: { ...captured.dialog!, selector: '#m1 > div:nth-of-type(1)', html: panel },
			} ]
		);
		const $ = cheerio.load( html );
		expect( $( 'x-opener > button' ).next( '[data-blocks-engine-capture-dialog-panel]' ).text() ).toBe( 'Size guide content' );
		expect( $( '#m1, #shell, #landmark' ).map( ( _, node ) => $( node ).attr( 'id' ) ).get() ).toEqual( retained );
		expect( $( 'body' ) ).toHaveLength( 1 );
		if ( retained.includes( 'm1' ) ) expect( $( '#m1' ).text() ).toContain( 'Other' );
	} );

	it( 'wires observed source controls rather than matching IDs copied into earlier popup snapshots', async ({ newPage }) => {
		const controls = '<button id="first" aria-haspopup="dialog">First gallery</button><button id="second" aria-haspopup="dialog">Second gallery</button>';
		let nested = controls;
		for ( let depth = 0; depth < 72; ++depth ) nested = `<div>${ nested }</div>`;
		const source = `<!doctype html><html><head><style>body{margin:0}.panel{position:absolute;top:50px;left:0;width:260px;height:180px;background:white;z-index:100}button{min-height:30px}</style></head><body><main><h1>Unrelated heading</h1>${ nested }</main><footer>Unrelated footer</footer><script>
		for(const id of ['first','second'])document.getElementById(id).addEventListener('click',()=>{
			const old=document.getElementById('panel-'+id);if(old){old.remove();return;}
			const panel=document.createElement('div');panel.id='panel-'+id;panel.className='panel';panel.setAttribute('role','dialog');
			panel.innerHTML='<h2>'+id+' snapshot</h2>'+(id==='first'?'<div id="second" role="img" aria-label="Copied presentation"></div>':'')+'<button aria-label="Close">Close</button>';
			document.getElementById(id).parentElement.append(panel);panel.querySelector('button').onclick=()=>panel.remove();
		});</script></body></html>`;

		{
			const page = await newPage();
			await page.setContent( source );
			const report = await captureTriggeredDialogs( page, 'https://fixture.test/gallery' );
			const states = report.states.filter( state => state.status === 'captured' );
			expect( states ).toHaveLength( 2 );
			expect( states[ 0 ]!.dialog!.html ).toContain( 'id="second"' );
			expect( states[ 1 ]!.dialog!.ancestorState ).toMatchObject( { status: 'unverified', reason: 'ancestor-limit' } );
			const baseline = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
			const portable = wireCapturedDialogs( baseline, states );
			await page.setContent( portable );
			expect( await page.locator( '[data-blocks-engine-capture-dialog-panel] [data-blocks-engine-capture-dialog-trigger]' ).count() ).toBe( 0 );
			expect( await page.locator( 'main [data-blocks-engine-capture-dialog-trigger]' ).count() ).toBe( 2 );
			expect( await page.locator( 'main button#second' ).getAttribute( 'data-blocks-engine-capture-dialog-ancestor-unverified' ) ).toBe( 'ancestor-limit' );
			for ( const id of [ 'first', 'second' ] ) {
				const trigger = page.locator( `main button#${ id }` );
				await trigger.click();
				const key = await trigger.getAttribute( 'aria-controls' );
				const panel = page.locator( `[data-blocks-engine-capture-dialog-panel="${ key }"]` );
				expect( await panel.evaluate( node => ( node as HTMLElement ).hidden ) ).toBe( false );
				expect( await panel.textContent() ).toContain( `${ id } snapshot` );
				await page.keyboard.press( 'Escape' );
				expect( await panel.evaluate( node => ( node as HTMLElement ).hidden ) ).toBe( true );
			}
			expect( await page.locator( 'main h1' ).textContent() ).toBe( 'Unrelated heading' );
			expect( await page.locator( 'footer' ).textContent() ).toBe( 'Unrelated footer' );
		}
	}, 30_000 );

	it.for( [ 'button', 'div' ] )( 'preserves direct-child grid ownership for a %s trigger through resize', { timeout: 30_000 }, async ( tag, { newPage } ) => {
		const trigger = tag === 'button'
			? '<button id="toggle" class="menu" aria-label="Open Menu">Menu</button>'
			: '<div id="toggle" class="menu" role="button" tabindex="0" aria-label="Open Menu">Menu</div>';
		const source = `<html><head><style>
			*{box-sizing:border-box}body{margin:0}header{display:grid;grid-template-columns:1fr 36px;align-items:center;height:63px;padding:6px 12px}
			header>#toggle{grid-column:2;grid-row:1;margin:0;width:36px;height:37px;padding:0}
			.logo{grid-column:1}@media(min-width:700px){header{height:72px;grid-template-columns:1fr 36px}}
		</style></head><body><header><span class="logo">Logo</span>${trigger}</header><main style="height:2800px">Content</main></body></html>`;
		const state: CapturedDialogInteraction = {
			...captured,
			trigger: { ...captured.trigger, selector: 'header > #toggle', tag },
		};

		{
			const page = await newPage();
			const measure = async () => page.evaluate( () => {
				const rect = ( selector: string ) => {
					const r = document.querySelector( selector )!.getBoundingClientRect();
					return { x: r.x, y: r.y, width: r.width, height: r.height };
				};
				return { trigger: rect( '#toggle' ), header: rect( 'header' ), contentTop: rect( 'main' ).y, height: document.documentElement.scrollHeight };
			} );
			const originals = new Map<number, Awaited<ReturnType<typeof measure>>>();
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( source );
				originals.set( width, await measure() );
			}
			await page.setContent( wireCapturedDialogs( source, [ state ] ) );
			for ( const width of [ 390, 768, 1440, 390, 1440, 768, 390 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				expect( await measure() ).toEqual( originals.get( width ) );
				if ( width === 390 ) {
					const trigger = page.locator( '#toggle' );
					await trigger.focus();
					await page.keyboard.press( 'Enter' );
					expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
					await page.keyboard.press( 'Escape' );
					expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
					expect( await trigger.evaluate( el => document.activeElement === el ) ).toBe( true );
					await page.keyboard.press( ' ' );
					expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
					await page.locator( '[data-blocks-engine-capture-dialog-close]' ).click();
					expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
					expect( await trigger.evaluate( el => document.activeElement === el ) ).toBe( true );
				}
			}
			expect( await page.locator( '#toggle' ).count() ).toBe( 1 );
			expect( await page.locator( '#toggle' ).evaluate( el => el.tagName.toLowerCase() ) ).toBe( tag );
			expect( await page.locator( 'summary#toggle, details' ).count() ).toBe( 0 );
		}
	} );

	it.for( [ 'modal', 'dropdown' ] )( 'preserves responsive flex participation of a %s trigger across resizing', { timeout: 30_000 }, async ( presentation, { newPage } ) => {
		const source = '<html><head><style>body{margin:0}header{display:flex;align-items:center;justify-content:space-between;max-width:672px;margin:auto;padding:24px;box-sizing:border-box}.desktop{display:none}.menu{display:inline-flex;padding:8px;font:16px sans-serif;border:0;background:none;box-sizing:border-box;width:60px;height:36px}@media(min-width:640px){.desktop{display:flex;gap:20px}.menu{display:none}}</style></head><body><header><a href="/">Site title</a><nav class="desktop"><a href="/about">About</a><a href="/writing">Writing</a></nav><button class="menu" aria-label="Open menu">Menu</button></header></body></html>';

		{
			const page = await newPage();
			const widths = [ 390, 768, 1440, 390, 1440, 390 ];
			const rectangles = new Map<number, { nav: { x: number; y: number; width: number; height: number } | null; trigger: { x: number; y: number; width: number; height: number } | null }>();
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( source );
				rectangles.set( width, { nav: await page.locator( '.desktop' ).boundingBox(), trigger: await page.locator( '.menu' ).boundingBox() } );
			}
			const state: CapturedDialogInteraction = {
				...captured,
				trigger: { ...captured.trigger, selector: 'header > button' },
				dialog: { ...captured.dialog!, ...( presentation === 'dropdown' ? { presentation: 'dropdown' as const } : {} ) },
			};
			await page.setContent( wireCapturedDialogs( source, [ state ] ) );
			for ( const width of widths ) {
				await page.setViewportSize( { width, height: 900 } );
				const trigger = page.locator( 'header > button.menu' );
				expect( await trigger.evaluate( element => getComputedStyle( element ).display === 'none' ) ).toBe( width >= 640 );
				expect( await page.locator( '.desktop' ).boundingBox() ).toEqual( rectangles.get( width )!.nav );
				expect( await trigger.boundingBox() ).toEqual( rectangles.get( width )!.trigger );
				if ( width === 390 ) {
					await trigger.focus();
					await page.keyboard.press( 'Enter' );
					const panel = page.locator( '[data-blocks-engine-capture-dialog-panel]' );
					expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( false );
					expect( await panel.evaluate( element => getComputedStyle( element ).position ) ).toBe( presentation === 'dropdown' ? 'absolute' : 'fixed' );
					await page.keyboard.press( 'Escape' );
					expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( true );
					expect( await trigger.evaluate( element => document.activeElement === element ) ).toBe( true );
				}
			}
		}
	} );

	it( 'preserves painted children, tag-qualified placement, and dropdown positioning', async ({ newPage }) => {
		const fixtures = [
			{
				name: 'class-owned-paint',
				css: '.bar{display:grid;grid-template-columns:1fr 52px;height:63px}.bar>.toggle{grid-column:2;grid-row:1}.toggle{width:36px;height:37px;padding:8px;border:0;margin:6px 0 20px;transform:translateX(3px);background:red;box-sizing:content-box}.glyph{display:inline-block;width:12px;height:14px;background:blue}',
				at390: {
					trigger: { x: 341, y: 6, width: 52, height: 53 },
					glyph: { x: 361, y: 25.5, width: 12, height: 14 },
				},
			},
			{
				name: 'tag-owned-layout',
				css: '.bar{display:grid;grid-template-columns:1fr 36px;min-height:63px}.bar>button.toggle{grid-column:2;grid-row:1;width:36px;height:37px;margin:6px 0 20px;padding:0;border:0}.glyph{display:inline-block;width:12px;height:14px;background:blue}',
				at390: {
					trigger: { x: 354, y: 6, width: 36, height: 37 },
					glyph: { x: 366, y: 17.5, width: 12, height: 14 },
				},
			},
			{
				name: 'dropdown-marker',
				css: '.bar{position:relative;height:63px}.toggle{padding:0;border:0}.glyph{display:inline-block;width:12px;height:14px;background:blue}',
				presentation: 'dropdown' as const,
			},
		];

		{
			const page = await newPage();
			for ( const fixture of fixtures ) {
				const source = `<html><head><style>body{margin:0}${ fixture.css }</style></head><body><header class="bar"><span>Logo</span><button id="toggle" class="toggle" aria-label="Open Menu"><span class="glyph">M</span></button></header><main style="height:400px">Content</main></body></html>`;
				const state: CapturedDialogInteraction = {
					...captured,
					trigger: { ...captured.trigger, selector: '#toggle', id: 'toggle' },
					dialog: { ...captured.dialog!, ...( fixture.presentation ? { presentation: fixture.presentation } : {} ) },
				};
				const measure = () => page.evaluate( () => {
					const box = ( selector: string ) => {
						const element = document.querySelector( selector );
						if ( ! element ) return null;
						const rect = element.getBoundingClientRect();
						return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
					};
					return { trigger: box( '#toggle' ), glyph: box( '.glyph' ), header: box( 'header' ), height: document.documentElement.scrollHeight };
				} );
				const wired = wireCapturedDialogs( source, [ state ] );
				expect( wired ).toContain( '<button id="toggle" class="toggle"' );
				expect( wired ).not.toContain( '<details' );
				expect( wired ).not.toContain( '<summary' );
				if ( fixture.presentation === 'dropdown' ) {
					expect( wired ).toContain( 'class="data-blocks-engine-capture-dialog data-blocks-engine-capture-dropdown"' );
					expect( wired ).not.toContain( 'class="toggle data-blocks-engine-capture-disclosure"' );
				}
				for ( const width of [ 390, 768, 1440, 390, 1440, 768 ] ) {
					await page.setViewportSize( { width, height: 900 } );
					await page.setContent( source );
					const before = await measure();
					await page.setContent( wired );
					expect( await measure() ).toEqual( before );
					if ( width === 390 && fixture.at390 ) {
						expect( before.trigger ).toEqual( fixture.at390.trigger );
						expect( before.glyph ).toEqual( fixture.at390.glyph );
					}
				}
				const closed = await measure();
				const trigger = page.locator( '#toggle' );
				await trigger.focus();
				await page.keyboard.press( 'Enter' );
				const panel = page.locator( '[data-blocks-engine-capture-dialog-panel]' );
				expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( false );
				expect( await panel.evaluate( element => getComputedStyle( element ).position ) ).toBe(
					fixture.presentation === 'dropdown' ? 'absolute' : 'fixed'
				);
				expect( await measure() ).toMatchObject( { trigger: closed.trigger, glyph: closed.glyph } );
				if ( fixture.presentation === 'dropdown' ) await trigger.click();
				else await page.locator( '[data-blocks-engine-capture-dialog-close]' ).click();
				expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( true );
				expect( await trigger.evaluate( element => document.activeElement === element ) ).toBe( true );
				await page.keyboard.press( ' ' );
				expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( false );
				await page.keyboard.press( 'Escape' );
				expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( true );
				expect( await trigger.evaluate( element => document.activeElement === element ) ).toBe( true );
			}
		}
	}, 60_000 );

	it( 'emits zero-specificity base disclosure rules so author utilities win', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button class="burger">Open Menu</button></body></html>',
			[ captured ]
		);
		const base = html.match( /<style data-blocks-engine-capture-disclosure-base="true">([\s\S]*?)<\/style>/ )?.[ 1 ] ?? '';
		expect( base ).toContain(
			':where(details.data-blocks-engine-capture-disclosure>summary){list-style:none;cursor:pointer;display:inline-block}'
		);
		expect( base ).toContain(
			':where(details.data-blocks-engine-capture-disclosure>summary)::-webkit-details-marker{display:none}'
		);
		// In its own cascade layer, declared before anything else in <head>.
		expect( base.startsWith( '@layer data-blocks-engine-capture-disclosure-base{' ) ).toBe( true );
		expect( html ).toMatch( /<head><style data-blocks-engine-capture-disclosure-base="true">/ );
		const css = html.match( /<style data-blocks-engine-capture-disclosure="true">([\s\S]*?)<\/style>/ )?.[ 1 ] ?? '';
		expect( css ).not.toContain( ':where(details.data-blocks-engine-capture-disclosure>summary)' );
		expect( css ).not.toMatch( /(^|;)details\.data-blocks-engine-capture-disclosure>summary(::-webkit-details-marker)?\{/ );
	} );

	it( 'keeps layered responsive summary visibility while retaining native disclosure behavior', async ({ newPage }) => {
		const source = '<html><head><style>@layer utilities{@media(min-width:40rem){.sm\\:hidden{display:none}}.sm\\:hidden{width:36px;height:43px}}body{margin:0}header{height:104px} @media(max-width:39.999rem){header{height:96px}}</style></head><body><header><details class="data-blocks-engine-capture-disclosure"><summary class="sm:hidden">Menu</summary><nav>Links</nav></details></header><button id="helper">Helper</button></body></html>';
		const portable = wireCapturedDialogs( source, [ {
			...captured,
			trigger: { ...captured.trigger, selector: '#helper' },
		} ] );

		{
			const page = await newPage();
			await page.setContent( portable );
			for ( const width of [ 1280, 390 ] ) {
				await page.setViewportSize( { width, height: 844 } );
				const summary = page.locator( 'header details.data-blocks-engine-capture-disclosure > summary' );
				expect( await page.locator( 'header' ).evaluate( element => element.getBoundingClientRect().height ) ).toBe( width === 1280 ? 104 : 96 );
				expect( await summary.evaluate( element => getComputedStyle( element ).display === 'none' ) ).toBe( width === 1280 );
				if ( width === 390 ) {
					expect( await summary.boundingBox() ).toMatchObject( { width: 36, height: 43 } );
					await summary.click();
					expect( await page.locator( 'header details' ).evaluate( element => ( element as HTMLDetailsElement ).open ) ).toBe( true );
					await summary.click();
					expect( await page.locator( 'header details' ).evaluate( element => ( element as HTMLDetailsElement ).open ) ).toBe( false );
				}
			}
		}
	}, 30_000 );

	it( 'lets layered author CSS keep a trigger\'s display (Substack restack button)', async ({ newPage }) => {
		// derekthompson.org: Substack ships its CSS in cascade layers. Replacing the
		// restack button lost `.post-ufi-button{display:flex}` and wrapped the icon
		// and count onto two lines. The authored button must remain the trigger.
		const html = wireCapturedDialogs(
			'<html><head><style>@layer legacy,pencraft;@layer legacy{.post-ufi .post-ufi-button{display:flex;align-items:center;height:40px}}</style></head>' +
			'<body><div class="post-ufi"><button class="post-ufi-button" aria-haspopup="menu"><svg width="20" height="20"></svg><div class="label">68</div></button></div></body></html>',
			[
				{
					status: 'captured',
					trigger: { selector: '.post-ufi > button', tag: 'button', ariaHaspopup: 'menu', label: '68', dataBindings: {} },
					dialog: { selector: '#menu', tag: 'div', ariaModal: false, ariaLabel: 'Restack', html: '<div>Copy link</div>', htmlBytes: 20, htmlTruncated: false },
				},
			]
		);

		{
			const page = await newPage( { viewport: { width: 1600, height: 900 } } );
			await page.setContent( html );
			const button = page.locator( '.post-ufi > button.post-ufi-button' );
			expect( await button.count() ).toBe( 1 );
			expect( await button.evaluate( ( el ) => getComputedStyle( el ).display ) ).toBe( 'flex' );
			expect( ( await button.boundingBox() )?.height ).toBe( 40 );
			await page.setContent( wireCapturedDialogs(
				'<html><head></head><body><button class="burger">Open Menu</button></body></html>',
				[ captured ]
			) );
			expect( await page.locator( 'button.burger' ).evaluate( ( el ) => getComputedStyle( el ).display ) ).toBe( 'inline-block' );
		}
	} );

	it( 'lets an author md:hidden utility hide the toggle at 1600px while it still opens and closes the dialog at 390px', async ({ newPage }) => {
		const html = wireCapturedDialogs(
			'<html><head><style>.burger{display:inline-flex}@media(min-width:768px){.md\\:hidden{display:none}}</style></head><body><header><a href="/">Logo</a><button class="burger md:hidden" aria-label="Toggle menu">Menu</button></header></body></html>',
			[
				{
					status: 'captured',
					trigger: {
						selector: 'header > button',
						tag: 'button',
						ariaHaspopup: '',
						label: 'Toggle menu',
						dataBindings: {},
					},
					dialog: {
						selector: '#menu',
						tag: 'div',
						ariaModal: true,
						ariaLabel: 'Menu',
						html: '<nav><a href="/about">About</a></nav>',
						htmlBytes: 32,
						htmlTruncated: false,
					},
				},
			]
		);

		{
			const page = await newPage( { viewport: { width: 1600, height: 900 } } );
			await page.setContent( html );
			const trigger = page.locator( 'header > button.burger' );
			expect(
				await trigger.evaluate( ( element ) => getComputedStyle( element ).display )
			).toBe( 'none' );
			await page.setViewportSize( { width: 390, height: 844 } );
			expect(
				await trigger.evaluate( ( element ) => getComputedStyle( element ).display )
			).toBe( 'inline-flex' );
			await trigger.click();
			const panel = page.locator( '[data-blocks-engine-capture-dialog-panel]' );
			expect( await panel.evaluate( ( element ) => ( element as HTMLElement ).hidden ) ).toBe( false );
			expect( await panel.locator( 'a' ).getAttribute( 'href' ) ).toBe( '/about' );
			await page.setViewportSize( { width: 1600, height: 900 } );
			await expect.poll( () => panel.evaluate( ( element ) => ( element as HTMLElement ).hidden ) ).toBe( true );
			await page.setViewportSize( { width: 390, height: 844 } );
			await expect.poll( () => panel.evaluate( ( element ) => ( element as HTMLElement ).hidden ) ).toBe( false );
			await page.locator( '[data-blocks-engine-capture-dialog-close]' ).click();
			expect( await panel.evaluate( ( element ) => ( element as HTMLElement ).hidden ) ).toBe( true );
			expect( await trigger.evaluate( ( element ) => document.activeElement === element ) ).toBe( true );
		}
	}, 30_000 );

	it( 'closes an open panel when a parent media query removes the trigger from layout', async ({ newPage }) => {
		const html = wireCapturedDialogs(
			'<html><head><style>@media(min-width:768px){header{display:none}}</style></head><body><header><button class="burger" aria-label="Open Menu">Menu</button></header></body></html>',
			[ { ...captured, trigger: { ...captured.trigger, selector: 'header > button' } } ]
		);

		{
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( html );
			const trigger = page.locator( 'header > button.burger' );
			await trigger.click();
			const panel = page.locator( '[data-blocks-engine-capture-dialog-panel]' );
			expect( await panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( false );
			await page.setViewportSize( { width: 1440, height: 900 } );
			await expect.poll( () => panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( true );
			await page.setViewportSize( { width: 390, height: 844 } );
			await expect.poll( () => panel.evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( false );
			expect( await trigger.boundingBox() ).toMatchObject( { width: expect.any( Number ), height: expect.any( Number ) } );
		}
	}, 30_000 );

	it( 'names a trigger by its rendered text, not by template, style or script text inside it', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button class="burger"><span>Open Menu</span><template><div class="popup"><style>.popup{position:fixed}</style><p>Caption</p></div></template><script>void 0</script></button></body></html>',
			[ captured ]
		);
		expect( html ).toContain( 'data-blocks-engine-capture-disclosure-label="Open Menu"' );
	} );

	it( 'keeps the authored menu button and attaches a hidden panel', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button class="burger">Open Menu</button></body></html>',
			[ captured ]
		);
		expect( ordinalDialogIds( html ) ).toContain( '<button class="burger" data-blocks-engine-capture-disclosure-label="Open Menu" data-blocks-engine-capture-dialog-trigger="data-blocks-engine-capture-dialog-0" aria-controls="data-blocks-engine-capture-dialog-0" aria-expanded="false" aria-haspopup="dialog">Open Menu</button>' );
		expect( html ).toContain( 'class="data-blocks-engine-capture-dialog" role="dialog"' );
		expect( ordinalDialogIds( html ) ).toContain( 'data-blocks-engine-capture-dialog-close="data-blocks-engine-capture-dialog-0"' );
		expect( html ).toContain( 'href="/about"' );
		expect( html ).toContain( 'data-blocks-engine-capture-disclosure-runtime' );
		expect( html ).not.toContain( '<details' );
		expect( html ).not.toContain( '<summary' );
	} );

	it( 'derives aria-modal from the observed presentation', () => {
		const page = '<html><head></head><body><button class="burger">Open Menu</button></body></html>';
		const modal = wireCapturedDialogs( page, [ { ...captured, dialog: { ...captured.dialog!, presentation: 'modal' } } ] );
		expect( modal ).toContain( '<div class="data-blocks-engine-capture-dialog" role="dialog" aria-modal="true" hidden=""' );
		const unobserved = wireCapturedDialogs( page, [ captured ] );
		expect( unobserved ).toContain( 'aria-modal="true"' );
		const dropdown = wireCapturedDialogs( page, [ { ...captured, dialog: { ...captured.dialog!, presentation: 'dropdown' } } ] );
		expect( ordinalDialogIds( dropdown ) ).toContain( 'data-blocks-engine-capture-dialog-panel="data-blocks-engine-capture-dialog-0"' );
		expect( dropdown ).toMatch( /<div class="data-blocks-engine-capture-dialog( data-blocks-engine-capture-dropdown)?" role="dialog" hidden=""/ );
		expect( dropdown ).not.toContain( 'aria-modal' );
	} );

	it( 'wires every copy of the trigger, not just the first', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button>Open Menu</button><button>Open Menu</button></body></html>',
			[ captured ]
		);
		expect( html.match( /data-blocks-engine-capture-dialog-trigger=/g ) ).toHaveLength( 2 );
		expect( html.match( /Open Menu<\/button>/g ) ).toHaveLength( 2 );
	} );

	it( 'keeps the portal resting tree and stores opened content only as replay evidence', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button>Open Menu</button><div id="menu" data-visible="false"><nav><a href="/stale">Stale menu</a></nav></div><div id="other-dialog">Keep me</div></body></html>',
			[ captured ]
		);
		const $ = cheerio.load( html );
		expect( $( '[data-blocks-engine-capture-dialog-panel] #menu' ).text() ).toBe( 'Stale menu' );
		expect( $( '[data-blocks-engine-capture-dialog-panel] a' ).attr( 'href' ) ).toBe( '/stale' );
		expect( $( '[data-blocks-engine-capture-dialog-panel-state]' ).attr( 'data-blocks-engine-capture-dialog-panel-state' ) ).toContain( '/about' );
		expect( ordinalDialogIds( html ) ).toContain( 'data-blocks-engine-capture-dialog-panel="data-blocks-engine-capture-dialog-0"' );
		expect( html ).toContain( '<div id="other-dialog">Keep me</div>' );
	} );

	it( 'does not turn an unlabeled logo control into the menu trigger', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><a class="logo" role="button"><img alt="Homepage"></a><button>Open Menu</button></body></html>',
			[ captured ]
		);
		expect( html.match( /data-blocks-engine-capture-dialog-trigger=/g ) ).toHaveLength( 1 );
		expect( html ).toContain( '<a class="logo" role="button"><img alt="Homepage"></a>' );
	} );

	it( 'keeps the authored trigger, including element-specific attributes, without nesting another control', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button class="menu" aria-label="Open Menu" data-menu="primary" type="submit" name="menu">Menu</button></body></html>',
			[ captured ]
		);
		expect( ordinalDialogIds( html ) ).toContain(
			'<button class="menu" aria-label="Open Menu" data-menu="primary" type="submit" name="menu" data-blocks-engine-capture-disclosure-label="Open Menu" data-blocks-engine-capture-dialog-trigger="data-blocks-engine-capture-dialog-0" aria-controls="data-blocks-engine-capture-dialog-0" aria-expanded="false" aria-haspopup="dialog">Menu</button>'
		);
		expect( ordinalDialogIds( html ) ).toContain( '<button type="button" class="data-blocks-engine-capture-generated-close" hidden="" data-blocks-engine-capture-dialog-close="data-blocks-engine-capture-dialog-0" aria-label="Close Open Menu">Close</button>' );
		expect( html ).not.toContain( '<summary' );
	} );

	it( 'replays a captured button trigger onto that button, not a sibling nav link sharing its label', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><header><nav><a href="/#menu">Menu</a><a href="/#concept">Concept</a></nav><button aria-label="Menu"><svg></svg></button></header></body></html>',
			[
				{
					status: 'captured',
					trigger: {
						selector: 'body > header > button',
						tag: 'button',
						ariaHaspopup: '',
						label: 'Menu',
						dataBindings: {},
					},
					dialog: {
						selector: 'nav.md\\:hidden',
						tag: 'nav',
						ariaModal: false,
						html: '<nav class="md:hidden"><a href="/#concept">Concept</a><a href="/#menu">Menu</a></nav>',
						htmlBytes: 78,
						htmlTruncated: false,
					},
				},
			]
		);
		expect( html.match( /data-blocks-engine-capture-dialog-trigger=/g ) ).toHaveLength( 1 );
		expect( html ).toContain( '<a href="/#menu">Menu</a>' );
		expect( html ).toMatch( /<nav><a href="\/#menu">Menu<\/a><a href="\/#concept">Concept<\/a><\/nav>/ );
		expect( ordinalDialogIds( html ) ).toContain( '<button aria-label="Menu" data-blocks-engine-capture-disclosure-label="Menu" data-blocks-engine-capture-dialog-trigger="data-blocks-engine-capture-dialog-0"' );
		expect( html ).toContain( '<svg></svg></button>' );
	} );

	it( 'still converts the captured button when its selector no longer matches, without touching a navigating Menu link', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><nav><a href="/#menu">Menu</a></nav><div><button>Menu</button></div></body></html>',
			[
				{
					status: 'captured',
					trigger: {
						selector: 'body > header > button',
						tag: 'button',
						ariaHaspopup: '',
						label: 'Menu',
						dataBindings: {},
					},
					dialog: {
						selector: '#drawer',
						tag: 'nav',
						ariaModal: false,
						html: '<nav id="drawer"><a href="/about">About</a></nav>',
						htmlBytes: 48,
						htmlTruncated: false,
					},
				},
			]
		);
		expect( html.match( /data-blocks-engine-capture-dialog-trigger=/g ) ).toHaveLength( 1 );
		expect( html ).toContain( '<a href="/#menu">Menu</a>' );
		expect( ordinalDialogIds( html ) ).toContain( '<button data-blocks-engine-capture-disclosure-label="Menu" data-blocks-engine-capture-dialog-trigger="data-blocks-engine-capture-dialog-0"' );
		expect( html ).not.toContain( '<summary' );
	} );

	it( 'does not convert a navigating link that only shares the captured trigger label', () => {
		const input =
			'<html><head></head><body><nav><a href="/#menu">Menu</a></nav></body></html>';
		const html = wireCapturedDialogs( input, [
			{
				status: 'captured',
				trigger: {
					selector: 'body > header > button',
					tag: 'button',
					ariaHaspopup: '',
					label: 'Menu',
					dataBindings: {},
				},
				dialog: {
					selector: '#drawer',
					tag: 'nav',
					ariaModal: false,
					html: '<nav id="drawer"><a href="/about">About</a></nav>',
					htmlBytes: 48,
					htmlTruncated: false,
				},
			},
		] );
		expect( html ).toContain( '<a href="/#menu">Menu</a>' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-disclosure' );
	} );

	it( 'leaves the page alone when nothing was captured', () => {
		const input = '<html><body><button>Open Menu</button></body></html>';
		expect( wireCapturedDialogs( input, [] ) ).toBe( input );
	} );

	it( 'leaves a disclosure/accordion state alone — its content is already inline, not a popup to wire', () => {
		// hydrateDisclosureContent restores disclosure panels into the live DOM
		// BEFORE the page is serialized, so `html` here already contains the
		// answer. A `kind: 'disclosure'` state must not ALSO be wrapped into a
		// synthetic full-screen `<details>` dialog overlay — that would
		// duplicate the content and misrepresent an inline accordion as a modal.
		const input =
			'<html><head></head><body><button aria-expanded="false" id="t1">Question?</button><div id="p1" hidden role="region" aria-labelledby="t1"><p>Answer text.</p></div></body></html>';
		const html = wireCapturedDialogs( input, [
			{
				status: 'captured',
				kind: 'disclosure',
				trigger: {
					selector: '#t1',
					id: 't1',
					tag: 'button',
					ariaHaspopup: '',
					ariaControls: 'p1',
					label: 'Question?',
					dataBindings: {},
				},
				dialog: {
					selector: '#p1',
					tag: 'div',
					id: 'p1',
					role: 'region',
					ariaModal: false,
					html: '<div id="p1" hidden role="region" aria-labelledby="t1"><p>Answer text.</p></div>',
					htmlBytes: 60,
					htmlTruncated: false,
				},
			},
		] );
		expect( html ).toBe( input );
		expect( html ).not.toContain( 'data-blocks-engine-capture-disclosure' );
	} );

	it( 'leaves a selectable-set state alone — it is shared-region evidence, not a popup to wire', () => {
		const input =
			'<html><head></head><body><div id="z1">Zone 1</div><div id="panel">Placeholder</div></body></html>';
		const html = wireCapturedDialogs( input, [
			{
				status: 'captured',
				kind: 'selectable-set',
				trigger: {
					selector: '#z1',
					id: 'z1',
					tag: 'div',
					ariaHaspopup: '',
					label: 'Zone 1',
					dataBindings: {},
				},
				dialog: {
					selector: '#panel',
					tag: 'div',
					id: 'panel',
					ariaModal: false,
					html: '<div id="panel">Zone 1 details</div>',
					htmlBytes: 36,
					htmlTruncated: false,
				},
				set: { selector: 'body > div:nth-of-type(1)', size: 1, index: 0 },
			},
		] );
		expect( html ).toBe( input );
		expect( html ).not.toContain( 'data-blocks-engine-capture-disclosure' );
	} );

	it( 'replays observed choice-group transitions offline, including keyboard activation', async ({ newPage }) => {
		const choice = ( index: number, selected: number ) =>
			`<div id="rating"><label id="rating-label">Rating</label><div class="choices">${ [ 0, 1, 2 ]
				.map( ( choiceIndex ) => `<button type="button" data-blocks-engine-capture-choice-index="${ choiceIndex }"><svg class="${ choiceIndex <= selected ? 'filled' : 'empty' }"></svg></button>` )
				.join( '' ) }</div></div>`;
		const states: CapturedDialogInteraction[] = [ 0, 1, 2 ].map( ( index ) => ( {
			status: 'captured',
			kind: 'choice-group',
			trigger: {
				selector: `#rating button:nth-of-type(${ index + 1 })`,
				tag: 'button',
				ariaHaspopup: '',
				dataBindings: {},
			},
			set: { selector: '#choices', size: 3, index },
			choiceGroup: {
				group: {
					selector: '#rating',
					tag: 'div',
					id: 'rating',
					label: 'Rating',
					labelSelector: '#rating-label',
				},
				choices: [ 0, 1, 2 ].map( ( choiceIndex ) => ( {
					index: choiceIndex,
					selector: `#rating button:nth-of-type(${ choiceIndex + 1 })`,
					tag: 'button',
					value: null,
				} ) ),
				transition: {
					selectedIndex: index,
					selected: [ null, null, null ],
					html: choice( index, index ),
					htmlBytes: choice( index, index ).length,
					htmlTruncated: false,
				},
				replay: 'activation-determined',
				restoration: 'verified',
				coverage: 'complete',
			},
		} ) );
		const html = wireCapturedDialogs(
			'<html><head></head><body><div id="rating"><label id="rating-label">Rating</label><div class="choices"><button type="button"><svg class="filled"></svg></button><button type="button"><svg class="filled"></svg></button><button type="button"><svg class="filled"></svg></button></div></div></body></html>',
			states
		);
		expect( html ).toContain( 'data-blocks-engine-capture-choice-runtime' );
		expect( html ).toContain( 'data-blocks-engine-capture-choice-group="0"' );
		expect( html ).toContain( 'Rating' );

		{
			const page = await newPage();
			await page.setContent( html );
			const buttons = page.locator( '#rating button' );
			await buttons.nth( 0 ).click();
			expect( await page.locator( '#rating svg' ).evaluateAll( ( svgs ) => svgs.map( ( svg ) => svg.getAttribute( 'class' ) ) ) ).toEqual( [ 'filled', 'empty', 'empty' ] );
			await buttons.nth( 2 ).focus();
			await page.keyboard.press( 'Enter' );
			expect( await page.locator( '#rating svg' ).evaluateAll( ( svgs ) => svgs.map( ( svg ) => svg.getAttribute( 'class' ) ) ) ).toEqual( [ 'filled', 'filled', 'filled' ] );
		}
	}, 30_000 );

	it( 'does not wire a choice group whose repeated activation is history-dependent', () => {
		const input = '<html><head></head><body><div id="history"><button>A</button><button>B</button></div></body></html>';
		const state: CapturedDialogInteraction = {
			status: 'captured',
			kind: 'choice-group',
			trigger: { selector: '#history button', tag: 'button', ariaHaspopup: '', dataBindings: {} },
			choiceGroup: {
				group: { selector: '#history', tag: 'div', id: 'history' },
				choices: [ 0, 1 ].map( ( index ) => ( { index, selector: `#history button:nth-of-type(${ index + 1 })`, tag: 'button', value: null } ) ),
				transition: { selectedIndex: 0, selected: [ null, null ], html: '<div id="history"><button data-blocks-engine-capture-choice-index="0">A</button><button data-blocks-engine-capture-choice-index="1">B</button></div>', htmlBytes: 115, htmlTruncated: false },
				replay: 'unsupported',
				replayReason: 'repeated activation was history-dependent',
				restoration: 'verified',
				coverage: 'complete',
			},
		};
		expect( wireCapturedDialogs( input, [ state ] ) ).toBe( input );
	} );

	it( 'wires a listbox popup onto every matching country-code trigger', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><button aria-label="Phone. Phone. Select a country code" aria-haspopup="listbox">CA</button><button aria-label="Phone. Phone. Select a country code">CA</button></body></html>',
			[
				{
					status: 'captured',
					trigger: {
						selector: 'body > button',
						tag: 'button',
						ariaHaspopup: 'listbox',
						label: 'Phone. Phone. Select a country code',
						dataBindings: {},
					},
					dialog: {
						selector: '[role="listbox"]',
						tag: 'div',
						role: 'listbox',
						ariaModal: false,
						html: '<div role="listbox"><div role="option">Canada +1</div></div>',
						htmlBytes: 64,
						htmlTruncated: false,
					},
				},
			]
		);
		expect( html.match( /data-blocks-engine-capture-listbox-trigger=/g ) ).toHaveLength( 2 );
		expect( html ).toContain( 'role="option"' );
		expect( html ).toContain( 'Canada +1' );
		expect( html ).toContain( 'data-blocks-engine-capture-listbox-runtime' );
	} );

	it( 'keeps a combobox input a text field when wiring its listbox', () => {
		const html = wireCapturedDialogs(
			'<html><head></head><body><input id="country" type="text" role="combobox" aria-haspopup="listbox" aria-label="Country"></body></html>',
			[ {
				status: 'captured',
				trigger: { selector: '#country', tag: 'input', ariaHaspopup: 'listbox', label: 'Country', dataBindings: {} },
				dialog: { selector: '[role="listbox"]', tag: 'div', role: 'listbox', ariaModal: false, html: '<div role="listbox"><div role="option">Canada</div></div>', htmlBytes: 55, htmlTruncated: false },
			} ]
		);
		const input = html.match( /<input[^>]*>/ )![ 0 ];
		expect( input ).toContain( 'data-blocks-engine-capture-listbox-trigger' );
		expect( input ).toContain( 'type="text"' );
	} );
} );

describe( 'wireCapturedRouteNavigation', () => {
	it( 'links a lone router button by its label and sibling group, never a same-label popup trigger', () => {
		// Reduced ponte-bonita018 header (#2450): the desktop pill is alone in its
		// wrapper; the phone copy is an icon toggle with the same accessible name.
		const html = '<header><div><button type="button" class="pill">Quiénes somos</button></div>' +
			'<div><button type="button" aria-label="Quiénes somos" aria-expanded="false">i</button></div>' +
			'<div><button type="button">Quiénes somos</button><button type="button">Carrito</button></div></header>';
		const $ = cheerio.load( wireCapturedRouteNavigation( html, [ { selector: 'body > header > div > button', label: 'Quiénes somos', siblings: [ 'Quiénes somos' ], url: 'https://shop.test/about' } ] ) );
		expect( $( 'a.pill' ).attr( 'href' ) ).toBe( 'https://shop.test/about' );
		expect( $( 'a.pill' ).attr( 'type' ) ).toBeUndefined();
		expect( $( 'button[aria-expanded]' ).length ).toBe( 1 );
		expect( $( 'header a' ).length ).toBe( 1 );
	} );
	it( 'points a router-driven nav anchor with an empty href at its observed destination in place', () => {
		// Reduced Canva nav (#2673): each menu anchor sits in its own <li>, so the
		// sibling group is the anchor labels of the nearest list, in both device copies.
		const nav = '<nav><ul><li><a role="menuitem" class="item" href="">Home</a></li><li><a role="menuitem" class="item" href="">About us</a></li>' +
			'<li><a href="https://shop.test/blog">About us</a></li></ul></nav>';
		const html = `<header>${ nav }</header><div class="drawer">${ nav }</div>` +
			'<nav><ul><li><a href="">About us</a></li><li><a href="">Cart</a></li></ul></nav>' +
			'<nav><a href="" aria-expanded="false">About us</a><a href="">Home</a></nav>';
		const routes = [ { selector: 'body > header > nav > ul > li:nth-child(2) > a', label: 'About us', siblings: [ 'Home', 'About us', 'About us' ], url: 'https://shop.test/about' } ];
		const $ = cheerio.load( wireCapturedRouteNavigation( html, routes, 'https://shop.test/' ) );
		const wired = $( 'a[href="https://shop.test/about"]' );
		expect( wired.length ).toBe( 2 );
		wired.each( ( _, element ) => {
			expect( $( element ).attr( 'role' ) ).toBe( 'menuitem' );
			expect( $( element ).attr( 'class' ) ).toBe( 'item' );
		} );
		expect( $( 'a[href="https://shop.test/blog"]' ).length ).toBe( 2 );
		expect( $( 'a[href=""]' ).length ).toBe( 6 );
		// An anchor naming the current document is a candidate; one naming another is not.
		const self = cheerio.load( wireCapturedRouteNavigation( '<nav><ul><li><a href="/">Home</a></li><li><a href="/">About us</a></li></ul></nav>',
			[ { ...routes[ 0 ], siblings: [ 'Home', 'About us' ] } ], 'https://shop.test/' ) );
		expect( self( 'a' ).last().attr( 'href' ) ).toBe( 'https://shop.test/about' );
		const other = wireCapturedRouteNavigation( '<nav><ul><li><a href="/">Home</a></li><li><a href="/">About us</a></li></ul></nav>',
			[ { ...routes[ 0 ], siblings: [ 'Home', 'About us' ] } ], 'https://shop.test/contact' );
		expect( other ).not.toContain( 'https://shop.test/about' );
	} );
	it( 'points every anchor carrying an observed target-less fragment href at its destination', () => {
		// Reduced Canva page links (#2679): desktop and mobile copies share one href.
		const routes = [ { selector: 'body > main > a', label: 'Murals', siblings: [], href: '#page-murals', url: 'https://art.test/murals' } ];
		const html = '<main><a href="#page-murals" class="d">Murals</a><a href="#page-murals" class="m"><img alt=""></a><a href="#page-other">Other</a><a href="#content">Skip</a></main>';
		const $ = cheerio.load( wireCapturedRouteNavigation( html, routes, 'https://art.test/studio' ) );
		expect( $( 'a[href="https://art.test/murals"]' ).map( ( _, element ) => $( element ).attr( 'class' ) ).get() ).toEqual( [ 'd', 'm' ] );
		expect( $( 'a[href="#page-other"]' ).length ).toBe( 1 );
		expect( $( 'a[href="#content"]' ).length ).toBe( 1 );
		// The base-resolved spelling export writes off the entrypoint is the same anchor.
		const resolved = wireCapturedRouteNavigation( '<main><a href="https://art.test/#page-murals">Murals</a></main>', [ { ...routes[ 0 ], resolvedHref: 'https://art.test/#page-murals' } ], 'https://art.test/studio' );
		expect( cheerio.load( resolved )( 'a' ).attr( 'href' ) ).toBe( 'https://art.test/murals' );
		// In a document where the fragment names an element, the anchor scrolls there.
		const named = '<main><a href="#page-murals">Murals</a><section id="page-murals"></section></main>';
		expect( wireCapturedRouteNavigation( named, routes, 'https://art.test/studio' ) ).toBe( named );
	} );
} );
