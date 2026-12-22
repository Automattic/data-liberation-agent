import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { load } from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { componentReplayStates, routeComponents, snapshotComponents } from './component-states.js';
import { mergeInteractionReports } from './interaction-report-merge.js';
import { captureTriggeredDialogs } from './interaction-capture.js';
import { routePhoneDocumentFragments } from '../responsive-assembly.js';
import { wireCapturedDialogs } from '../static-dialogs.js';

const browserTest = it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) );

browserTest( 'keeps the styled picker triggers focusable and wires the right sibling menu', async ( { context } ) => {
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	const html = `<style>form > span[role=button]{display:inline-block;width:165px;height:42px}</style>
		<form><input type="text"><span role="button" aria-haspopup="menu">+</span>
		<span role="button" aria-haspopup="menu">Add document</span>
		<span role="button" aria-haspopup="menu">Menu</span><span>Other</span><span>Last</span>
		<input type="file"><div hidden><input type="file" multiple></div>
		<div role="menu" hidden><a href="#item">Item</a></div><p>Info</p><p>Footer</p></form>`;
	await page.setContent( html + `<script>
		const [icon, add, menu] = document.querySelectorAll('span');
		icon.onclick = add.onclick = () => document.querySelector('[multiple]').click();
		const panel = document.querySelector('[role=menu]');
		menu.onclick = () => panel.hidden = false;
		document.onkeydown = e => { if (e.key === 'Escape') panel.hidden = true; };
	</script>` );
	await ensurePageHelpers( page );
	const baseline = await snapshotComponents( page );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	const components = routeComponents( mergeInteractionReports( { ...report, components: baseline.components }, { ...report, states: [] } ) );
	expect( components.slice( 0, 2 ).map( component => component.kind ) ).toEqual( [ 'file-chooser', 'file-chooser' ] );
	const add = page.locator( 'form > span[role=button]' ).filter( { hasText: 'Add document' } );
	const box = await add.boundingBox();
	await page.setContent( wireCapturedDialogs( html, componentReplayStates( components ) ) );
	expect( await add.boundingBox( { timeout: 1000 } ) ).toEqual( box );
	expect.soft( await page.locator( '[data-blocks-engine-capture-dialog-trigger]' ).allTextContents() ).toEqual( [ 'Menu' ] );
	expect.soft( await page.locator( 'form > p + p:last-child' ).allTextContents() ).toEqual( [ 'Footer' ] );
	expect.soft( await page.locator( 'input[multiple]' ).evaluate( input => Array.from( ( input as HTMLInputElement ).labels!, label => label.textContent ) ) ).toEqual( [ 'Add document' ] );
	await page.locator( 'input[type=text]' ).focus();
	await page.keyboard.press( 'Tab' );
	await page.keyboard.press( 'Tab' );
	expect( await page.evaluate( () => document.activeElement?.textContent ) ).toBe( 'Add document' );
	for ( const activate of [ () => add.press( 'Enter' ), () => add.press( 'Space' ), () => page.getByText( '+', { exact: true } ).click() ] ) {
		const [ chooser ] = await Promise.all( [ page.waitForEvent( 'filechooser', { timeout: 2000 } ), activate() ] );
		expect( chooser.isMultiple() ).toBe( true );
	}
}, 30_000 );

browserTest( 'keeps a native button operable when the transparent picker is outside the tab order', async ( { newPage } ) => {
	const page = await newPage();
	const html = '<form><button type="button" aria-haspopup="menu">Attach file</button><input type="file" tabindex="-1" style="opacity:0"></form>';
	await page.setContent( html + '<script>document.querySelector("button").onclick = () => document.querySelector("input").click()</script>' );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	await page.setContent( wireCapturedDialogs( html, report.states ) );
	await page.keyboard.press( 'Tab' );
	expect( await page.evaluate( () => document.activeElement?.tagName ) ).toBe( 'BUTTON' );
	const [ chooser ] = await Promise.all( [ page.waitForEvent( 'filechooser', { timeout: 2000 } ), page.keyboard.press( 'Space' ) ] );
	expect( await chooser.element().getAttribute( 'type' ) ).toBe( 'file' );
} );

browserTest( 'does not probe a scripted submit button outside a form', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( `<div><input type="email"><p><button type="submit" onclick="this.textContent='Sent'">Subscribe</button></p></div>` );
	await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( await page.locator( 'button' ).textContent() ).toBe( 'Subscribe' );
} );

browserTest( 'probes menu controls without activating native or scripted form actions', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( `<button type="submit" aria-haspopup="menu">Outside</button>
		<form id="contact"><a href="#products" aria-haspopup="menu">Product</a>
		<a href="#" aria-haspopup="dialog">Newsletter</a><a tabindex="0" aria-haspopup="listbox">Options</a><a href="#" aria-haspopup="menu">Send</a><button type="button" aria-haspopup="menu">Solutions</button>
		<button type="button" aria-haspopup="menu" aria-expanded="false">Order online</button><button aria-haspopup="menu" aria-controls="options">Menu</button>
		<button aria-haspopup="menu">Send</button><button type="reset" aria-haspopup="menu">Reset</button>
		<span role="button" aria-haspopup="menu">Send</span><input type="file" hidden>
		<span role="button" aria-haspopup="dialog">Add to cart</span></form>
		<button form="contact" type="submit" aria-haspopup="menu">External</button>
		<div id="options" role="menu" hidden><a href="#info">Information</a></div>
		<script>
			document.querySelectorAll('button,[role=button],a[aria-haspopup]').forEach(el => el.onclick = () => {
				el.dataset.clicked = 'true';
				if (el.hasAttribute('aria-expanded')) el.ariaExpanded = 'true';
				if (['Outside', 'Product', 'Newsletter', 'Options', 'Solutions', 'Order online', 'Menu'].includes(el.textContent)) options.hidden = false;
			});
			document.onkeydown = e => { if (e.key === 'Escape') {
				options.hidden = true;
				document.querySelector('[aria-expanded]').ariaExpanded = 'false';
			} };
			document.onsubmit = document.onreset = e => { e.preventDefault(); document.body.dataset.action = e.type; };
		</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect.soft( await page.locator( '[data-clicked]' ).allTextContents() ).toEqual( [ 'Outside', 'Product', 'Newsletter', 'Options', 'Solutions', 'Order online', 'Menu' ] );
	expect.soft( await page.locator( 'body' ).getAttribute( 'data-action' ) ).toBeNull();
	expect( report.states.filter( state => state.dialog ).map( state => state.trigger.label ) ).toEqual( [ 'Outside', 'Product', 'Newsletter', 'Options', 'Solutions', 'Order online', 'Menu' ] );
}, 30_000 );

browserTest( 'captures and closes a panel even when activation also opens a picker', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( `<button aria-haspopup="dialog">Choose</button><input type="file" hidden>
		<div role="dialog" hidden>Choose a file</div>
		<script>
			const panel = document.querySelector('[role=dialog]');
			document.querySelector('button').onclick = () => { panel.hidden = false; document.querySelector('input').click(); };
			document.onkeydown = e => { if (e.key === 'Escape') panel.hidden = true; };
		</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect.soft( await page.locator( '[role=dialog]' ).isVisible() ).toBe( false );
	expect( report.states.map( state => state.dialog?.role ) ).toEqual( [ 'dialog' ] );
} );

browserTest( 'keeps the observed file picker when a controlled menu replaces its contents', async ( { newPage } ) => {
	const page = await newPage();
	const html = `<style>[aria-hidden=true]{display:none}</style>
		<button id="hub" aria-controls="choices" aria-haspopup="menu" aria-expanded="false">Options</button>
		<div role="menu" id="choices" aria-hidden="true"><button type="button" role="menuitem" id="open-file">Attach</button></div>
		<input type="file" id="document-file" accept=".pdf" hidden>`;
	await page.setContent( html + `<script>
		hub.onclick = () => {
			const open = hub.getAttribute('aria-expanded') === 'false';
			hub.setAttribute('aria-expanded', open);
			choices.setAttribute('aria-hidden', !open);
		};
		document.getElementById('open-file').onclick = () => document.getElementById('document-file').click();
	</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( report.states.find( state => state.fileChooser )?.trigger.menuTriggerSelector ).toBe( '#hub' );
	const changed = structuredClone( report.states );
	const panel = changed.find( state => state.dialog?.role === 'menu' )!.dialog!;
	panel.html = panel.html.replace( 'open-file', 'other-item' );
	const losses: string[] = [];
	wireCapturedDialogs( html, changed, [], reason => losses.push( reason ) );
	expect.soft( losses ).toHaveLength( 1 );
	await page.setContent( wireCapturedDialogs( html, report.states ) );
	for ( let attempt = 0; attempt < 2; attempt++ ) {
		await page.click( '#hub', { timeout: 2000 } );
		const [ chooser ] = await Promise.all( [
			page.waitForEvent( 'filechooser', { timeout: 2000 } ),
			page.click( '#open-file', { timeout: 2000 } ),
		] );
		expect( await chooser.element().getAttribute( 'id' ) ).toBe( 'document-file' );
		await page.keyboard.press( 'Escape' );
	}
}, 30_000 );

browserTest( 'restores dialogs with native or scripted submit closers', async ( { newPage } ) => {
	const page = await newPage();
	for ( const attrs of [ 'method="dialog"', `onclick="this.closest('dialog').close()"` ] ) {
		await page.setContent( `<button aria-haspopup="dialog" onclick="document.querySelector('dialog').show()">Open</button>
			<dialog>Details<form ${ attrs }><button type="submit">Close</button></form></dialog>` );
		const report = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect.soft( report.states[ 0 ]?.dialog?.tag ).toBe( 'dialog' );
		expect.soft( await page.locator( 'dialog' ).isVisible() ).toBe( false );
	}
}, 30_000 );

it.each( [ '', 'id="cv"' ] )( 'binds the chooser to its own responsive input with %s', id => {
	const html = [ 'desktop', 'mobile', 'middle' ].map( profile => `<div class="data-blocks-engine-capture-${ profile }-document">
		<form><span role="button">Attach</span><input type="file" name="resume" ${ id }></form></div>` ).join( '' );
	const $ = load( routePhoneDocumentFragments( wireCapturedDialogs( html, [ {
		kind: 'file-chooser', status: 'captured',
		trigger: { selector: 'body > form > span', tag: 'span', label: 'Attach', ariaHaspopup: 'menu', dataBindings: {} },
		fileChooser: { selector: 'body > form > input', multiple: false, name: 'resume', accept: '' },
	} ] ), '/index.html' ) );
	const ids = $( 'input' ).map( ( _, input ) => input.attribs.id ).get();
	expect( new Set( ids ).size ).toBe( 3 );
	expect( $( 'span' ).map( ( _, span ) => span.attribs[ 'data-blocks-engine-capture-upload' ] ).get() ).toEqual( ids );
} );

it( 'leaves an unrelated upload at a reused selector alone', () => {
	const losses: string[] = [];
	const result = wireCapturedDialogs( '<form><span role="button">Attach</span><input type="file" name="photo"></form>', [ {
		kind: 'file-chooser', status: 'captured',
		trigger: { selector: 'body > form > span', tag: 'span', label: 'Attach', ariaHaspopup: 'menu', dataBindings: {} },
		fileChooser: { selector: 'body > form > input', multiple: false, name: 'resume', accept: '' },
	} ], [], reason => losses.push( reason ) );
	expect( losses ).toHaveLength( 1 );
	expect( result ).toContain( '<span role="button">Attach</span>' );
} );
