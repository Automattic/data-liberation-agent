import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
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

it.skipIf( skipBrowser )( 'opens a dialog from a controlled menu and returns focus on close', async ({ newPage }) => {
	const page = await newPage();
	await page.setContent( fixture );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	const portable = wireCapturedDialogs( fixture.split( '<script>' )[ 0 ]!, report.states );
	await page.setContent( portable );
	const menu = page.locator( '#choices' );
	const item = page.locator( '#open-help' );
	const field = page.locator( '#question' );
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
		.replace( '<div role="menu"', '<button id="second" aria-controls="choices" aria-expanded="false">Help</button><div role="menu"' )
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
			await scope.locator( '#' + id ).click( { timeout: 2_000 } );
			await scope.locator( '#open-help' ).click( { timeout: 2_000 } );
			expect( await scope.locator( '#question' ).isVisible() ).toBe( true );
			expect( await scope.locator( '#question' ).evaluate( el => getComputedStyle( el.closest( '[role="dialog"]' )! ).opacity ) ).toBe( '1' );
			if ( id === 'hub' ) await page.keyboard.press( 'Escape' );
			else await scope.locator( '#dismiss' ).click( { timeout: 2_000 } );
			expect( await scope.locator( '#question' ).isVisible() ).toBe( false );
			expect( await page.evaluate( () => document.activeElement?.id ) ).toBe( id );
		}
	}
}, 45_000 );
