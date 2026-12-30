import * as cheerio from 'cheerio';

import { listItemDigest } from './reordered-lists.js';
import { wireCapturedDialogs } from './static-dialogs.js';
import { describe, expect } from 'vitest';
import { it } from '../../test/browser.js';
import { resolveDocumentReferences } from './document-resource-base.js';
import { assembleResponsiveCapture } from './responsive-assembly.js';
import { withViewportEntrances } from './viewport-entrances.js';
import { correspondenceMerge, RESPONSIVE_DESKTOP_ONLY_CLASS, RESPONSIVE_MOBILE_ONLY_CLASS } from './viewport-correspondence.js';

describe( 'viewport URL correspondence', () => {
	it( 'projects shared chrome identically regardless of preceding content without sharing different rules', () => {
		const page = ( sections: number, ratio: string, phone: boolean ) =>
			`<html><head></head><body>${ phone ? '<button class="menu-toggle">Menu</button>' : '' }${ Array.from( { length: sections }, ( _, i ) => `<section><h2>Topic ${ i }</h2><p>Body copy ${ i }</p></section>` ).join( '' ) }<div class="wrap"><footer class="site-footer"><img class="logo" src="logo.png" alt="Logo" style="aspect-ratio: ${ ratio }"><p>Copyright Example</p></footer></div></body></html>`;
		const merge = ( sections: number, ratio = '272.156 / 41.375' ) => {
			const merged = correspondenceMerge( page( sections, '880 / 133.812', false ), page( sections, ratio, true ), 767 );
			expect( merged ).toBeDefined();
			const $ = cheerio.load( merged!.body );
			return { footer: $.html( $( 'footer' ) ), hook: $( 'footer img' ).attr( 'class' ), css: merged!.css };
		};
		const one = merge( 1 );
		const three = merge( 3 );
		expect( one.css ).toContain( '272.156' );
		expect( three.footer ).toBe( one.footer );
		expect( three.css ).toBe( one.css );
		expect( merge( 1, '2 / 1' ).hook ).not.toBe( one.hook );
	} );

	it( 'does not let stable ids collapse different browser-base destinations', () => {
		const html = '<html><head></head><body><main id="main"><h1>Shared</h1><a id="next" href="next">Next</a></main></body></html>';
		const desktop = resolveDocumentReferences( html, 'https://source.test/albums/', 'https://source.test/assets/' );
		const mobile = resolveDocumentReferences( html, 'https://source.test/albums/', 'https://source.test/phone-assets/' );
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: desktop, rawMobileHtml: mobile,
			portableDesktopHtml: desktop, portableMobileHtml: mobile,
		} );
		const $ = cheerio.load( assembly.html );
		expect( $( 'a' ).map( ( _, node ) => $( node ).attr( 'href' ) ).get() ).toEqual( [
			'https://source.test/assets/next', 'https://source.test/phone-assets/next',
		] );
		// Only the component that differs ships per viewport; the page stays one document.
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( assembly.evidence ).toMatchObject( { outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
	} );

	it( 'ships a component once when each viewport renders its own image file and line breaks', () => {
		// A builder that rasterizes (or crops) an image per viewport serves a
		// different file at each width, and bakes each width's wrapping into
		// `<br>`s, inside otherwise identical content; the phone layout adds its
		// own menu, so the pair reconciles by identity.
		const page = ( image: string, offset: string, copy: string, menu = '' ) => `<html><head></head><body><div id="page"><main><section><h2>About us</h2><p><span style="white-space:nowrap">${ copy }</span></p><div class="frame" style="transform: translate(${ offset })"><img class="picture" src="https://source.test/media/${ image }.png"></div></section>${ menu }</main></div></body></html>`;
		const desktop = page( 'wide', '10px, 0px', 'Where data meets design, and strategy<br>becomes art &amp; craft.' );
		const mobile = page( 'narrow', '0px, 4px', 'Where data meets design,<br>and strategy becomes art &amp; craft.', '<nav id="phone-menu">Menu</nav>' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( assembly.evidence ).toMatchObject( { outcome: 'collapsed-identity-subset' } );
		expect( assembly.evidence?.divergedComponents ?? 0 ).toBe( 0 );
		const $ = cheerio.load( assembly.html );
		// Every word ships once; the one image serves each viewport its own file.
		expect( $( 'h2' ).length ).toBe( 1 );
		expect( $( 'p' ).length ).toBe( 1 );
		expect( $( '.frame' ).length ).toBe( 1 );
		expect( $( 'nav' ).length ).toBe( 1 );
		// Each width keeps its own line breaks in the one copy of the text.
		expect( $( 'p span' ).html() ).toBe( `Where data meets design, <br class="${ RESPONSIVE_MOBILE_ONLY_CLASS }">and strategy <br class="${ RESPONSIVE_DESKTOP_ONLY_CLASS }">becomes art &amp; craft.` );
		expect( $( '.frame img' ).length ).toBe( 1 );
		expect( $( '.frame > picture > img.picture' ).attr( 'src' ) ).toBe( 'https://source.test/media/wide.png' );
		expect( $( '.frame > picture > source' ).attr( 'srcset' ) ).toBe( 'https://source.test/media/narrow.png' );
		expect( $( '.frame > picture > source' ).attr( 'media' ) ).toMatch( /^\(max-width:\d+px\)$/ );
	} );

	it( 'ships text once when each viewport wraps it into its own per-line wrappers', () => {
		const line = ( content: string ) => `<span class="run">${ content }</span>`;
		const copy = ( lines: string[] ) => lines.map( line ).join( line( '<br>' ) );
		const page = ( lines: string[], menu = '' ) => `<html><head></head><body><div id="page"><main><p class="copy">${ copy( lines ) }</p>${ menu }</main></div></body></html>`;
		const desktop = page( [ 'Our philosophy is simple: creativity without strategy is just', 'decoration, and data without creativity is forgettable.' ] );
		const mobile = page( [ 'Our philosophy is simple: creativity without', 'strategy is just decoration, and data without', 'creativity is forgettable.' ], '<nav id="phone-menu">Menu</nav>' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.evidence ).toMatchObject( { outcome: 'collapsed-identity-subset' } );
		const $ = cheerio.load( assembly.html );
		expect( $( 'p.copy' ).html() ).toBe( line( `Our philosophy is simple: creativity without <br class="${ RESPONSIVE_MOBILE_ONLY_CLASS }">strategy is just <br class="${ RESPONSIVE_DESKTOP_ONLY_CLASS }">decoration, and data without <br class="${ RESPONSIVE_MOBILE_ONLY_CLASS }">creativity is forgettable.` ) );
	} );

	it.each( [ '#', 'https://source.test/#' ] )( 'pairs a javascript:void(0) trigger with its %s phone spelling', ( phoneHref ) => {
		const page = ( href: string ) => `<html><body><main id="main"><h1>Shared</h1><a id="menu" href="${ href }">Menu</a></main></body></html>`;
		const assembly = assembleResponsiveCapture( {
			rawDesktopHtml: page( 'javascript:void(0)' ), rawMobileHtml: page( phoneHref ),
			portableDesktopHtml: page( 'javascript:void(0)' ), portableMobileHtml: page( phoneHref ),
		} );
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( cheerio.load( assembly.html )( 'a' ).length ).toBe( 1 );
	} );

	it( 'keeps destinations resolved against distinct browser bases unique, even when children match', () => {
		const html = '<html><body><h1>Shared</h1><a href="next"><span>Next</span></a></body></html>';
		const desktop = resolveDocumentReferences( html, 'https://source.test/albums/', 'https://source.test/assets/' );
		const mobile = resolveDocumentReferences( html, 'https://source.test/albums/', 'https://source.test/phone-assets/' );
		// A wrapper holding matched content cannot safely merge different destinations.
		expect( correspondenceMerge( desktop, mobile, 767 ) ).toBeUndefined();
	} );

	it( 'does not positionally pair links with different resolved destinations', () => {
		const html = '<html><body><h1>Shared</h1><a href="next">Next</a></body></html>';
		const desktop = resolveDocumentReferences( html, 'https://source.test/albums/', 'https://source.test/assets/' );
		const mobile = resolveDocumentReferences( html, 'https://source.test/albums/', 'https://source.test/phone-assets/' );
		const merged = correspondenceMerge( desktop, mobile, 767 );
		expect( merged ).toBeDefined();
		const $ = cheerio.load( merged!.body );
		expect( $( 'a' ).map( ( _, node ) => $( node ).attr( 'href' ) ).get() ).toEqual( [
			'https://source.test/assets/next', 'https://source.test/phone-assets/next',
		] );
		expect( $( `a.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length ).toBe( 1 );
	} );

	it( 'collapses repeated source ids and phone body state while adopting a phone-only captured panel', async ({ newPage }) => {
		const css = '<style>body{margin:0}body.wide .toggle,body.wide .clone{display:none!important}body.closed .clone{display:none!important}body.phone .toggle{display:block}.clone{position:fixed;top:0;transform:translateY(-200px);display:none}body.open .clone{transform:translateY(0)}body.phone main{padding-top:40px}</style>';
		const content = '<header><nav><ul id="links"><li>Desktop menu</li></ul></nav><button id="toggle" class="toggle">Open Menu</button></header><main><h1>Home</h1><ul id="links"><li>Content</li></ul></main>';
		const desktop = `<html><head>${ css }</head><body class="wide"><div>${ content }</div><script>/* inert */</script><footer>Footer</footer></body></html>`;
		const mobile = `<html><head>${ css }</head><body class="phone closed"><div>${ content }</div><div><nav class="clone"><ul id="links"><li><a href="#home">Home</a></li><li><a href="#services">Services</a></li></ul></nav></div><footer>Footer</footer></body></html>`;
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
		const html = wireCapturedDialogs( assembly.html, [ {
			status: 'captured',
			trigger: { selector: '#toggle', tag: 'button', ariaHaspopup: '', label: 'Open Menu', dataBindings: {} },
			dialog: { selector: 'body > div:nth-of-type(3) > nav', tag: 'nav', presentation: 'dropdown', ariaModal: false,
				html: '<nav class="clone" style="display:block !important"><ul id="links"><li><a href="#home">Home</a></li><li><a href="#services">Services</a></li></ul></nav>',
				htmlBytes: 200, htmlTruncated: false, rootClassState: [ { root: 'body', removed: [ 'closed' ], added: [ 'open' ] } ] },
		} ] );
		const $ = cheerio.load( html );
		expect( $( 'nav.clone' ).length ).toBe( 1 );
		expect( $( 'nav.clone' ).attr( 'data-blocks-engine-capture-existing-panel' ) ).toBeDefined();

		{
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( html );
			expect( await page.locator( 'main' ).evaluate( node => getComputedStyle( node ).paddingTop ) ).toBe( '40px' );
			await page.locator( '#toggle' ).click();
			expect( await page.locator( 'nav.clone' ).evaluate( node => node.getBoundingClientRect().top ) ).toBe( 0 );
			expect( await page.locator( 'nav.clone a:visible' ).allTextContents() ).toEqual( [ 'Home', 'Services' ] );
			await page.locator( '#toggle' ).evaluate( node => ( node as HTMLButtonElement ).click() );
			expect( await page.locator( 'nav.clone' ).isVisible() ).toBe( false );
			await page.locator( '#toggle' ).click();
			expect( await page.locator( 'nav.clone' ).evaluate( node => node.getBoundingClientRect().top ) ).toBe( 0 );
			await page.setViewportSize( { width: 1440, height: 844 } );
			expect( await page.locator( 'main' ).evaluate( node => getComputedStyle( node ).paddingTop ) ).toBe( '0px' );
		}
	} );

	it( 'exports closed trigger and ancestor bindings after correspondence retains desktop opened classes', async ({ newPage }) => {
		const page = ( open: boolean ) => `<html><head><style>.icon{display:inline-block;width:20px;height:20px;background:green}.icon.expanded{background:red}</style></head><body><header id="chrome" class="chrome ${ open ? 'expanded' : 'collapsed' }"><button id="toggle" class="control ${ open ? 'active' : 'idle' }" aria-label="Menu"><span class="icon ${ open ? 'expanded' : '' }"></span></button></header><main><h1>Home</h1></main>${ open ? '' : '<nav id="panel">Menu links</nav>' }</body></html>`;
		const desktop = page( true ), mobile = page( false );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
		expect( cheerio.load( assembly.html )( '#toggle span' ).hasClass( 'expanded' ) ).toBe( true );
		const html = wireCapturedDialogs( assembly.html, [ {
			status: 'captured',
			trigger: { selector: '#toggle', tag: 'button', ariaHaspopup: '', label: 'Menu', dataBindings: {} },
			dialog: { selector: '#panel', tag: 'nav', ariaModal: false,
				html: '<nav id="panel">Menu links</nav>', htmlBytes: 37, htmlTruncated: false,
				ancestorState: { status: 'verified', ancestors: [ {
					selector: '#chrome', tag: 'header', depth: 1,
					closed: { class: 'collapsed' }, opened: { class: 'expanded' }, classTokensOnly: true,
				} ], trigger: [
					{ selector: '', tag: 'button', closed: { class: 'idle' }, opened: { class: 'active' }, classTokensOnly: true },
					{ selector: ':scope > :nth-child(1)', tag: 'span', closed: { class: '' }, opened: { class: 'expanded' }, classTokensOnly: true },
				] },
			},
		} ] );
		// Parse bytes without executing the load-time normalizer.
		const $ = cheerio.load( html );
		expect( $( '#chrome' ).attr( 'class' )?.split( /\s+/ ) ).toEqual( expect.arrayContaining( [ 'chrome', 'collapsed' ] ) );
		expect( $( '#chrome' ).hasClass( 'expanded' ) ).toBe( false );
		expect( $( '#toggle' ).hasClass( 'idle' ) ).toBe( true );
		expect( $( '#toggle' ).hasClass( 'active' ) ).toBe( false );
		expect( $( '#toggle span' ).hasClass( 'icon' ) ).toBe( true );
		expect( $( '#toggle span' ).hasClass( 'expanded' ) ).toBe( false );

		{
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( html );
			await page.locator( '#toggle' ).click();
			expect( await page.locator( '#toggle span' ).getAttribute( 'class' ) ).toContain( 'expanded' );
			expect( await page.locator( '#chrome' ).getAttribute( 'class' ) ).toContain( 'expanded' );
			await page.locator( '#toggle' ).evaluate( node => ( node as HTMLButtonElement ).click() );
			expect( await page.locator( '#toggle span' ).getAttribute( 'class' ) ).not.toContain( 'expanded' );
			expect( await page.locator( '#chrome' ).getAttribute( 'class' ) ).toContain( 'collapsed' );
		}
	} );

	// A widget that has not hydrated yet renders its control as a placeholder
	// link (no href, no live text); the other capture holds the hydrated link.
	it.each( [ 'mobile', 'desktop' ] as const )( 'ships the linked rendering at both widths when the %s capture holds a placeholder link', ( placeholderSide ) => {
		const control = ( linked: boolean ) => linked
			? '<a class="control" role="button" href="/basket/" aria-label="Basket, 0 items" data-blocks-engine-node-id="n7"><span class="frame" style="padding-bottom:120%"><svg viewBox="0 0 10 12"><path d="M0 0h10v12H0z"></path><text x="5" y="8">0</text></svg></span></a>'
			: '<a class="control" role="button"><span class="frame" style="padding-bottom:120%"><svg viewBox="0 0 10 12"><path d="M0 0h10v12H0z"></path></svg></span></a>';
		const page = ( linked: boolean ) => `<html><head></head><body><header id="chrome"><div id="basket"><div class="widget">${ control( linked ) }</div></div></header><main id="main"><h1>Shared</h1></main></body></html>`;
		const desktop = page( placeholderSide !== 'desktop' ), mobile = page( placeholderSide !== 'mobile' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.hasMobileDocument ).toBe( false );
		expect( assembly.evidence ).toMatchObject( { outcome: 'collapsed-identity-subset' } );
		expect( assembly.evidence?.divergedComponents ).toBeUndefined();
		const $ = cheerio.load( assembly.html );
		expect( $( 'a.control' ).map( ( _, node ) => $( node ).attr( 'href' ) ).get() ).toEqual( [ '/basket/' ] );
		expect( $( 'a.control' ).attr( 'aria-label' ) ).toBe( 'Basket, 0 items' );
		// The live count renders at both widths, not only beside the linked side.
		expect( $( 'a.control text' ).length ).toBe( 1 );
		expect( $( 'a.control [class*="-only"], a.control[class*="-only"]' ).length ).toBe( 0 );
		// Capture ids keep naming the capture that observed the element.
		expect( $( 'a.control' ).attr( 'data-blocks-engine-node-id' ) ).toBe( placeholderSide === 'desktop' ? 'mobile:n7' : 'n7' );
	} );

	it( 'keeps a placeholder link whose text the linked rendering does not carry per viewport', () => {
		const page = ( control: string ) => `<html><head></head><body><div id="promo"><div class="widget">${ control }</div></div><main id="main"><h1>Shared</h1></main></body></html>`;
		const desktop = page( '<a class="control" href="/sale/">Shop the sale</a>' );
		const mobile = page( '<a class="control">Sold out</a>' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		const $ = cheerio.load( assembly.html );
		expect( $( 'a.control' ).map( ( _, node ) => $( node ).text() ).get() ).toEqual( [ 'Shop the sale', 'Sold out' ] );
	} );

	it( 'pairs an image whose srcset renditions differ per viewport', () => {
		const page = ( rendition: string ) => `<html><body><main><h1>Post</h1></main><aside><div id="Image3"><h2>Ad</h2><img id="Image3_img" src="https://cdn.test/a=s300" srcset="https://cdn.test/a=${ rendition } 1600w"></div></aside></body></html>`;
		const merged = correspondenceMerge( page( 'w1600' ), page( 's1600' ), 767 );
		expect( merged ).toBeDefined();
		expect( cheerio.load( merged!.body )( '#Image3_img' ).length ).toBe( 1 );
	} );

	// A phone menu script wraps the list it slides in a track and adds a back
	// link; the desktop load leaves the same markup alone.
	it( 'ships a page once when a phone script wraps shared content in its own element', async ( { newPage } ) => {
		const css = '<style>body{margin:0}.menu{padding:10px;display:flex;gap:7px}.track{padding:30px;background:#eee}ul{margin:0}</style>';
		const list = ( back = '' ) => `<ul class="links">${ back }<li><a href="/one">First link</a></li><li><a href="/two">Second link</a></li></ul>`;
		const page = ( menu: string ) => `<html><head>${ css }</head><body><nav id="menu" class="menu">${ menu }</nav><main><h1>Terms</h1><p>Shared paragraph.</p></main></body></html>`;
		const desktop = page( `${ list() }<div class="note">Call us</div>` );
		const mobile = page( `<div class="track">${ list( '<li><a data-action="back">Back</a></li>' ) }</div><div class="note">Call us</div>` );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset', mobileOnlyElements: 1, desktopOnlyElements: 0 } );
		const $ = cheerio.load( assembly.html );
		expect( [ 'p', 'ul', 'a[href]', '.note' ].map( selector => $( selector ).length ) ).toEqual( [ 1, 1, 2, 1 ] );
		// Captured interactions still find the desktop nodes by their old position.
		const source = cheerio.load( desktop );
		for ( const node of $( '#menu a[href], .note' ).toArray() ) {
			expect( source( $( node ).attr( 'data-blocks-engine-capture-source-selector' )! ).text() ).toBe( $( node ).text() );
		}
		const tab = await newPage();
		const boxes = ( html: string ) => tab.setContent( html ).then( () => tab.evaluate( () => Array.from( document.querySelectorAll( 'ul,a,.note,h1,p' ), node => {
			const box = node.getBoundingClientRect();
			return [ node.textContent, box.left, box.top, box.width, box.height ].join( ' ' );
		} ).filter( box => ! box.endsWith( ' 0 0 0 0' ) ) ) );
		const withoutBack = ( values: string[] ) => values.map( value => value.replace( /^Back(?=First)/, '' ) );
		for ( const [ width, original ] of [ [ 1440, desktop ], [ 768, desktop ], [ 390, mobile ] ] as const ) {
			await tab.setViewportSize( { width, height: 844 } );
			expect( withoutBack( await boxes( assembly.html ) ), `${ width }px` ).toEqual( withoutBack( await boxes( original ) ) );
		}
	} );

	it( 'keeps a scroll entrance only one capture recorded on that viewport alone', () => {
		const entrance = JSON.stringify( { attributes: { class: { before: 'top', after: 'top shown' } }, rootMargin: '0px', threshold: [ 0 ], repeat: false } ).replace( /"/g, '&quot;' );
		const page = ( recorded: boolean, menu = '' ) => `<html><head></head><body>${ menu }<main><h1>Shared</h1><p>Shared paragraph.</p></main><div class="top"${ recorded ? ` data-blocks-engine-capture-viewport-entrance="${ entrance }"` : '' }><b>Up</b></div></body></html>`;
		for ( const onPhone of [ true, false ] ) {
			const desktop = page( ! onPhone ), mobile = page( onPhone, '<nav>Phone menu</nav>' );
			const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
			expect( assembly.evidence ).toMatchObject( { variants: 1 } );
			const $ = cheerio.load( assembly.html );
			const only = ( viewport: string ) => $( `.top.data-blocks-engine-capture-${ viewport }-only` ).toArray().map( node => node.attribs[ 'data-blocks-engine-capture-viewport-entrance' ] !== undefined );
			expect( { desktop: only( 'desktop' ), mobile: only( 'mobile' ) } ).toEqual( { desktop: [ ! onPhone ], mobile: [ onPhone ] } );
		}
	} );

	// The source removes its reveal classes after the entrance, so both captures
	// save the element at rest, whatever each of them saw of the switch.
	it.each( [
		[ 'only the phone capture recorded the entrance', undefined, 'card rv in' ],
		[ 'only the desktop capture recorded the entrance', 'card rv in', undefined ],
		[ 'one capture read the entrance after its cleanup', 'card rv in', 'card' ],
	] )( 'ships an element that rests alike on both devices once when %s', async ( _, desktopAfter, mobileAfter ) => {
		const page = ( after: string | undefined, menu = '' ) => {
			const entrance = JSON.stringify( { attributes: { class: { before: 'card rv', after } }, rootMargin: '0px', threshold: [ 0 ], repeat: false } ).replace( /"/g, '&quot;' );
			return `<html><head></head><body>${ menu }<main><h1>Shared</h1><p>Shared paragraph.</p></main><div class="card"${ after ? ` data-blocks-engine-capture-viewport-entrance="${ entrance }"` : '' }><b>Card</b></div></body></html>`;
		};
		const desktop = page( desktopAfter ), mobile = page( mobileAfter, '<nav>Phone menu</nav>' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.evidence ).toMatchObject( { variants: 1, desktopOnlyElements: 0, mobileOnlyElements: 1 } );
		const $ = cheerio.load( withViewportEntrances( assembly.html ) );
		expect( $( '.card' ).map( ( _index, node ) => $( node ).attr( 'class' ) ).get() ).toEqual( [ 'card rv in' ] );
		expect( JSON.parse( $( '.card' ).attr( 'data-blocks-engine-capture-viewport-entrance' )! ).attributes.class ).toEqual( { before: 'card rv', after: 'card rv in' } );
	} );

	it( 'ships an element once per viewport when each switches different classes on scroll', async ( { newPage } ) => {
		const css = '<style>body{margin:0}.top{position:fixed;bottom:0;width:40px;height:20px;visibility:hidden}.top.shown{visibility:visible}.top.detached{position:absolute;bottom:auto;top:3000px}</style>';
		const page = ( before: string, after: string, menu = '' ) => {
			const entrance = JSON.stringify( { attributes: { class: { before, after } }, rootMargin: '0px', threshold: [ 0 ], repeat: false } ).replace( /"/g, '&quot;' );
			return `<html><head>${ css }</head><body>${ menu }<main><h1>Shared</h1><p>Shared paragraph.</p></main><div class="top" data-blocks-engine-capture-viewport-entrance="${ entrance }"><b>Up</b></div></body></html>`;
		};
		const desktop = page( 'top detached', 'top shown' );
		const mobile = page( 'top', 'top shown', '<nav>Phone menu</nav>' );
		const assembly = assembleResponsiveCapture( { rawDesktopHtml: desktop, rawMobileHtml: mobile, portableDesktopHtml: desktop, portableMobileHtml: mobile } );
		expect( assembly.evidence ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
		const html = withViewportEntrances( assembly.html );
		const $ = cheerio.load( html );
		expect( [ $( 'p' ).length, $( '.top' ).length ] ).toEqual( [ 1, 2 ] );
		const tab = await newPage();
		for ( const [ width, shown ] of [ [ 1440, 0 ], [ 390, 1 ] ] as const ) {
			await tab.setViewportSize( { width, height: 844 } );
			await tab.setContent( html );
			await expect.poll( () => tab.locator( '.top:visible' ).count(), { message: `${ width }px` } ).toBe( shown );
		}
	} );

	it( 'keeps both documents when a phone wrapper gathers content from several parents', () => {
		const page = ( content: string ) => `<html><body><main><h1>Shared</h1>${ content }</main></body></html>`;
		const desktop = page( '<section><p>First</p></section><section><p>Second</p></section>' );
		expect( correspondenceMerge( desktop, page( '<div><p>First</p><p>Second</p></div>' ), 767 ) ).toBeUndefined();
	} );

	it( 'keeps one page when a reordered list also swaps an item', () => {
		const page = ( list: string ) => `<html><body><main><h1>Shared</h1><ul>${ list }</ul></main></body></html>`;
		const merged = correspondenceMerge( page( '<li>Amber</li><li>Birch</li><li>Cedar</li>' ), page( '<li>Phone only</li><li>Birch</li><li>Amber</li>' ), 767 );
		const items = cheerio.load( merged?.body ?? '' )( 'li' ).toArray().map( item => [ cheerio.load( item ).text(), item.attribs.class ] );
		expect( items ).toEqual( [ [ 'Amber', undefined ], [ 'Birch', undefined ], [ 'Phone only', RESPONSIVE_MOBILE_ONLY_CLASS ], [ 'Cedar', RESPONSIVE_DESKTOP_ONLY_CLASS ] ] );
		// Compare reads the phone order from here; nothing is recorded for a list both captures order alike.
		expect( merged?.reorderedLists ).toEqual( [ { maxWidth: 767, phoneOrder: [ 'Phone only', 'Birch', 'Amber' ].map( listItemDigest ) } ] );
		expect( correspondenceMerge( page( '<li>Amber</li><li>Birch</li>' ), page( '<li>Amber</li><li>Birch</li><li>Phone only</li>' ), 767 )?.reorderedLists ).toBeUndefined();
	} );

	// Each server response lists other cards around the shared one.
	it.each( [
		[ 'between shared cards', [ 'Amber', 'Cedar', 'Dogwood' ], [ 'Amber', 'Birch', 'Cedar' ] ],
		[ 'before the shared card', [ 'Cedar', 'Dogwood' ], [ 'Birch', 'Cedar' ] ],
	] )( 'keeps a phone-only card %s apart from a desktop-only card after them', ( _place, desktop, phone ) => {
		const page = ( names: string[] ) => `<html><body><main><h1>Shared</h1><div>${ names.map( name => `<article><h3><a href="/${ name }/">${ name }</a></h3><div><p>About ${ name }</p></div></article>` ).join( '' ) }</div></main></body></html>`;
		const merged = correspondenceMerge( page( desktop ), page( phone ), 767 );
		const shown = ( hidden: string ) => {
			const $ = cheerio.load( merged?.body ?? '' );
			$( `.${ hidden }` ).remove();
			return $( 'article' ).toArray().map( card => $( card ).text() );
		};
		const texts = ( names: string[] ) => names.map( name => `${ name }About ${ name }` );
		expect( shown( RESPONSIVE_MOBILE_ONLY_CLASS ) ).toEqual( texts( desktop ) );
		expect( shown( RESPONSIVE_DESKTOP_ONLY_CLASS ) ).toEqual( texts( phone ) );
	} );

	it( 'keeps sibling spacing rules on the cards each viewport shows', () => {
		const page = ( names: string[], css: string ) => `<html><head><style>${ css }</style></head><body><main class="feed"><h1>Shared</h1><div>${ names.map( name => `<article class="card"><h3><a href="/${ name }/">${ name }</a></h3><div><p>About ${ name }</p></div></article>` ).join( '' ) }</div></main></body></html>`;
		const spaced = ( css: string, hidden: string ) => {
			const $ = cheerio.load( correspondenceMerge( page( [ 'Cedar', 'Dogwood' ], css ), page( [ 'Birch', 'Cedar' ], css ), 767 )?.body ?? '' );
			return { copies: $( 'h3:contains(Cedar)' ).length, spaced: $( '.card + .card' ).filter( ( _i, card ) => $( card ).closest( `.${ hidden }` ).length === 0 ).find( 'h3' ).toArray().map( title => $( title ).text() ) };
		};
		// A hidden phone card before the shared one would push it down on desktop.
		expect( spaced( '.feed .card + .card { padding-top: 1em }', RESPONSIVE_MOBILE_ONLY_CLASS ) ).toEqual( { copies: 2, spaced: [ 'Dogwood' ] } );
		expect( spaced( '.feed .card + .card { padding-top: 1em }', RESPONSIVE_DESKTOP_ONLY_CLASS ) ).toEqual( { copies: 2, spaced: [ 'Cedar' ] } );
		// Without such a rule the shared card still ships once.
		expect( spaced( '.card { padding-top: 1em }', RESPONSIVE_MOBILE_ONLY_CLASS ).copies ).toBe( 1 );
	} );

	it( 'declines a permutation involving a reparented sibling', () => {
		const page = ( list: string ) => `<html><body><main><h1>Shared</h1>${ list }</main></body></html>`;
		const desktop = page( '<ul><li>Amber</li><li>Birch</li><li>Cedar</li></ul>' );
		expect( correspondenceMerge( desktop, page( '<ul><li>Birch</li><li>Amber</li></ul><ul><li>Cedar</li></ul>' ), 767 ) ).toBeUndefined();
	} );

	it( 'refuses a mobile-only insertion that introduces a unique source id conflict', () => {
		const desktop = '<body><h1>Home</h1><div id="unique">Desktop</div></body>';
		const mobile = '<body><h1>Home</h1><nav id="unique">Phone</nav></body>';
		expect( correspondenceMerge( desktop, mobile, 767 ) ).toBeUndefined();
	} );

	it( 'places phone-only siblings after matching chrome, ignoring inert source scripts', () => {
		const desktop = '<body><h1>Home</h1><a href="/second/">Second</a><script>/* source runtime */</script><footer><a href="/footer/">Footer</a></footer></body>';
		const mobile = desktop.replace( '</body>', '<a href="/phone/">Phone</a></body>' );
		const merged = correspondenceMerge( desktop, mobile, 767 );
		expect( merged ).toBeDefined();
		const $ = cheerio.load( merged!.body );
		expect( $( 'body' ).children().map( ( _, node ) => node.tagName ).get() ).toEqual( [ 'h1', 'a', 'script', 'footer', 'a' ] );
		expect( $( 'footer' ).next().attr( 'href' ) ).toBe( '/phone/' );
	} );
} );
