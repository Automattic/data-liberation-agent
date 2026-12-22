import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
import { probeChromeOnPage, reuseSharedChrome } from './chrome-reuse.js';
import { selectorFields } from './chrome-reuse-decisions.js';
import { captureTriggeredDialogs } from './interaction-capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || !existsSync( chromium.executablePath() );
const fixture = `<!doctype html><style>[aria-hidden=true]{opacity:0;pointer-events:none} [role=dialog],[role=menu]{position:fixed;top:80px;background:white}</style>
<button id="hub" aria-controls="choices" aria-expanded="false">Contact</button>
<div role="menu" id="choices" aria-hidden="true"><button type="button" role="menuitem" id="open-help">Ask</button><a role="menuitem" href="https://example.org/">More</a></div>
<section id="panel" role="dialog" aria-modal="true" aria-hidden="true"><button id="dismiss" aria-label="Close">Close</button><input id="question"></section>
<script>
function menu(open){hub.setAttribute('aria-expanded',open);choices.setAttribute('aria-hidden',!open)}
hub.onclick=()=>menu(hub.getAttribute('aria-expanded')==='false')
document.getElementById('open-help').onclick=()=>{menu(false);panel.setAttribute('aria-hidden',false)}
dismiss.onclick=()=>panel.setAttribute('aria-hidden',true)
</script>`;

it.skipIf( skipBrowser )( 'reuses a header launcher with a menu outside the header and returns focus on close', async ({ newPage }) => {
	const page = await newPage();
	await page.setViewportSize( { width: 1000, height: 800 } );
	const source = fixture.replace( '<button id="hub"', '<header><button id="hub"' )
		.replace( '</style>', '@media(min-width:1200px){#account,#phone{display:none}}</style>' )
		.replace( 'Contact</button>', `Contact</button>
			<button id="phone" aria-controls="choices" aria-expanded="false">Help</button>
			<button id="account" aria-label="Account" aria-controls="links" aria-expanded="false"></button>
			</header><div role="menu" id="links" aria-hidden="true"><button type="button" role="menuitem" id="open-app">App</button><a href="/">Home</a></div>` )
		.replace( 'hub.onclick=', `account.onclick=()=>{
			const open=account.getAttribute('aria-expanded')==='false';
			account.setAttribute('aria-expanded',open);
			links.setAttribute('aria-hidden',!open)
		};
		document.getElementById('open-app').onclick=account.onclick;
		phone.onclick=hub.onclick=` )
		.replace( 'hub.setAttribute', "phone.setAttribute('aria-expanded',open);hub.setAttribute" );
	await page.setContent( source );
	const probe = await probeChromeOnPage( page, 'https://example.test/', {} );
	await page.setContent( source );
	const report = await reuseSharedChrome( page, { ...probe, durationMs: 0 } );
	expect( report.states.some( state => state.trigger.id === 'open-help' ) ).toBe( true );
	// Phone evidence may precede the desktop launcher that captured the item.
	const phoneFirst = [ ...report.states ].sort( ( a, b ) => Number( b.trigger.id === 'phone' ) - Number( a.trigger.id === 'phone' ) );
	const portable = wireCapturedDialogs( source.split( '<script>' )[ 0 ]!, phoneFirst );
	await page.setViewportSize( { width: 1440, height: 800 } );
	await page.setContent( portable );
	expect( await page.locator( '#links' ).evaluate( el => el.checkVisibility( { checkOpacity: true } ) ) ).toBe( false );
	const menu = page.locator( '#choices' );
	const item = page.locator( '#open-help' );
	const field = page.locator( '#question' );
	expect( await menu.isVisible() ).toBe( false );
	await page.click( '#hub' );
	expect( await menu.evaluate( el => getComputedStyle( el ).opacity ) ).toBe( '1' );
	expect( await menu.locator( 'a' ).getAttribute( 'href' ) ).toBe( 'https://example.org/' );
	await item.click( { timeout: 2_000 } );
	expect( await menu.isVisible() ).toBe( false );
	expect( await field.isVisible() ).toBe( true );
	expect( await field.evaluate( el => el.closest( '[role="dialog"]' )?.contains( document.querySelector( '#dismiss' ) ) ) ).toBe( true );
	await page.click( '#dismiss', { timeout: 2_000 } );
	expect( await field.isVisible() ).toBe( false );
	expect( await page.evaluate( () => document.activeElement?.id ) ).toBe( 'hub' );
}, 45_000 );

it.skipIf( skipBrowser )( 'keeps a full-screen menu clickable and its dialog open across resize', async ({ newPage }) => {
	const page = await newPage();
	const source = fixture.replace( 'id="hub"', 'id="hub" aria-haspopup="menu"' )
		.replace( 'opacity:0', 'display:none;visibility:hidden' )
		.replace( '</style>', '[role=menu]{inset:0}</style>' );
	await page.setContent( source );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	await page.setContent( wireCapturedDialogs( source.split( '<script>' )[ 0 ]!, report.states ) );
	for ( const action of [ 'Escape', 'Close' ] ) {
		await page.click( '#hub' );
		await page.locator( '#choices a' ).click( { trial: true, timeout: 2_000 } );
		await page.click( '#open-help', { timeout: 2_000 } );
		const field = page.locator( '#question' );
		await field.fill( 'draft', { timeout: 2_000 } );
		await page.evaluate( () => window.dispatchEvent( new Event( 'resize' ) ) );
		expect( await field.isVisible() ).toBe( true );
		expect( await field.inputValue() ).toBe( 'draft' );
		if ( action === 'Escape' ) await page.keyboard.press( 'Escape' );
		else await page.click( '#dismiss', { timeout: 2_000 } );
		expect( await field.isVisible() ).toBe( false );
		expect( await page.evaluate( () => document.activeElement?.id ) ).toBe( 'hub' );
	}
}, 45_000 );

it.skipIf( skipBrowser )( 'shares one item probe across launchers and binds each device copy once', async ({ newPage }) => {
	const page = await newPage();
	const source = fixture.replace( 'aria-modal="true"', '' )
		.replace( '</style>', '[role=menu]{inset:0}.bar>:not(:first-child){margin-left:40px}</style>' )
		.replace( '<button id="hub"', '<div class="bar"><button id="hub" aria-haspopup="menu"' )
		.replace( '<div role="menu"', '</div><div><button id="second" aria-haspopup="menu" aria-controls="choices" aria-expanded="false">Help</button></div><div role="menu"' )
		.replace( 'hub.onclick=', 'second.onclick=hub.onclick=' )
		.replace( 'hub.setAttribute', "second.setAttribute('aria-expanded',open);hub.setAttribute" );
	await page.setContent( source );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	const items = report.states.filter( state => state.trigger.id === 'open-help' );
	expect( items ).toHaveLength( 1 );
	expect( selectorFields( items[ 0 ] ) ).toContainEqual( { path: 'trigger.menuTriggerSelector', selector: '#hub' } );
	const body = source.split( '</style>' )[ 1 ]!.split( '<script>' )[ 0 ]!;
	const devices = [ 'desktop', 'mobile' ];
	const html = source.split( '</style>' )[ 0 ] + '</style>' + devices.map( device =>
		`<div class="data-blocks-engine-capture-${ device }-document">${ body }</div>`
	).join( '' );
	await page.setContent( wireCapturedDialogs( html, report.states ) );
	for ( const device of devices ) {
		const scope = page.locator( '.data-blocks-engine-capture-' + device + '-document' );
		await scope.evaluate( node => {
			for ( const sibling of node.parentElement!.children ) ( sibling as HTMLElement ).hidden = sibling !== node;
		} );
		expect( await scope.locator( '#question' ).count() ).toBe( 1 );
		for ( const id of [ 'hub', 'second' ] ) {
			const launcher = scope.locator( '#' + id );
			await launcher.evaluate( button => {
				const bar = button.closest( '[class$="-document"]' )!;
				for ( const control of bar.querySelectorAll( '#hub,#second' ) ) control.parentElement!.hidden = control !== button;
			} );
			if ( id === 'hub' ) expect( await launcher.evaluate( el => getComputedStyle( el ).marginLeft ) ).toBe( '0px' );
			await launcher.click( { timeout: 2_000 } );
			await scope.locator( '#open-help:visible' ).click( { timeout: 2_000 } );
			expect( await scope.locator( '#question' ).isVisible() ).toBe( true );
			expect( await scope.locator( '#question' ).evaluate( el => getComputedStyle( el.closest( '[role="dialog"]' )! ).opacity ) ).toBe( '1' );
			if ( id === 'hub' ) {
				await scope.evaluate( node => {
					node.querySelector( '#hub' )!.parentElement!.style.visibility = 'hidden';
					node.querySelector( '#second' )!.parentElement!.hidden = false;
				} );
				await page.keyboard.press( 'Escape' );
			} else {
				await launcher.press( 'Enter' );
				await scope.locator( '#open-help:visible' ).press( 'Enter', { timeout: 2_000 } );
				expect( await scope.locator( '#question' ).isVisible() ).toBe( true );
				await scope.locator( '#dismiss' ).click( { timeout: 2_000 } );
			}
			expect( await scope.locator( '#question' ).isVisible() ).toBe( false );
			expect( await page.evaluate( () => document.activeElement?.id ) ).toBe( 'second' );
		}
	}
}, 45_000 );

it.skipIf( skipBrowser )( 'keeps only the visibly inline menu when the phone launchers disappear', async ({ newPage }) => {
	const page = await newPage();
	await page.setViewportSize( { width: 390, height: 800 } );
	const source = `<!doctype html><style>
		[aria-hidden=true]{opacity:0;pointer-events:none}
		@media(min-width:768px){button:not(#toggle-wide){display:none} #nav{opacity:1;pointer-events:auto}}
		@media(min-width:1600px){#toggle-wide{display:none} #wide{opacity:1;pointer-events:auto}}
	</style>` + [ 'nav', 'account', 'wide' ].map( id => `
		<button id="toggle-${ id }" aria-haspopup="menu" aria-controls="${ id }" aria-expanded="false">Toggle ${ id }</button>
		<div id="${ id }" role="menu" aria-hidden="true"><a role="menuitem" href="/">Home</a></div>
	` ).join( '' );
	await page.setContent( source + `<script>
		for(const button of document.querySelectorAll('button'))button.onclick=()=>{
			const open=button.getAttribute('aria-expanded')==='false';
			button.setAttribute('aria-expanded',open);
			document.getElementById(button.getAttribute('aria-controls')).setAttribute('aria-hidden',!open);
		}
	</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( report.states.filter( state => state.status === 'captured' ) ).toHaveLength( 3 );
	await page.setViewportSize( { width: 1700, height: 800 } );
	await page.setContent( wireCapturedDialogs( source, report.states ) );
	expect( await page.locator( '[role=menu]' ).evaluateAll( menus =>
		menus.map( menu => menu.checkVisibility( { checkOpacity: true } ) ) ) ).toEqual( [ true, false, true ] );
}, 45_000 );
