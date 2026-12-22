import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { load } from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
import { captureTriggeredDialogs } from './interaction-capture.js';
import { mergeInteractionReports } from './interaction-report-merge.js';

const browserTest = it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) );

browserTest( 'links only observed form triggers to the original file field', async ( { context } ) => {
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	const html = `<form><input type="file" id="other">
		<span role="button" aria-haspopup="menu">+</span>
		<span role="button" aria-haspopup="menu">Attach document</span>
		<div hidden><input type="file" multiple accept=".pdf"></div>
		<span data-blocks-engine-capture-upload="other">Unrelated</span></form>`;
	await page.setContent( html + `<script>
		for (const trigger of document.querySelectorAll('[role=button]')) {
			trigger.onclick = () => document.querySelector('[multiple]').click();
		}
	</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	const snapshot = mergeInteractionReports( JSON.parse( JSON.stringify( report ) ), { ...report, uploads: [], states: [] } );
	const render = ( source: string ) => load( wireCapturedDialogs( source, [], [], snapshot.uploads ) );
	const $ = render( html );
	const marker = 'data-blocks-engine-capture-upload';
	const id = $( '[multiple][accept=".pdf"]' ).attr( 'id' );
	expect( id ).toBeTruthy();
	expect( $( '[' + marker + ']' ).map( ( _, el ) => $( el ).attr( marker ) ).get() ).toEqual( [ id, id ] );
	expect( $( 'label' ).attr( 'for' ) ).toBe( id );
	expect( $( 'label' ).text() ).toBe( 'Attach document' );
	expect( $( 'span' ).first().attr( 'aria-label' ) ).toBe( 'Attach document' );
	expect( $( '[aria-haspopup]' ) ).toHaveLength( 0 );
	const named = render( html.replace( 'multiple', 'multiple aria-label="Portfolio"' ) );
	expect( named( 'label' ) ).toHaveLength( 0 );
	expect( named( '[multiple]' ).attr( 'aria-label' ) ).toBe( 'Portfolio' );
	expect( render( html + `<div id="${ id }"></div>` )( '[' + marker + ']' ) ).toHaveLength( 0 );
	for ( const change of [ 'disabled', 'id="changed"', 'form="elsewhere"' ] ) {
		expect( render( html.replace( 'multiple', 'multiple ' + change ) )( '[' + marker + ']' ) ).toHaveLength( 0 );
	}
}, 30_000 );

browserTest( 'keeps each upload with its own field when a dialog is inserted before it', async ( { context } ) => {
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	const field = '<div><span role="button" aria-haspopup="menu">+</span><input type="file" hidden></div>';
	const html = `<form><span role="button" aria-haspopup="dialog">Help</span>${ field }${ field }</form>`;
	await page.setContent( html + `<script>
		document.querySelector('span').onclick = () => {
			const panel = document.createElement('div');
			panel.setAttribute('role', 'dialog');
			panel.textContent = 'Upload help';
			document.querySelector("span").after(panel);
			document.onkeydown = e => { if (e.key === 'Escape') panel.remove(); };
		};
		for (const button of document.querySelectorAll('div span')) button.onclick = () => button.nextElementSibling.click();
	</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	const $ = load( wireCapturedDialogs( html, report.states, [], report.uploads ) );
	expect( $( 'form [data-blocks-engine-capture-dialog-trigger]' ) ).toHaveLength( 1 );
	expect( $( 'form [data-blocks-engine-capture-upload]' ) ).toHaveLength( 2 );
	$( 'form input' ).each( ( _, input ) => {
		expect( $( input ).siblings( 'span' ).attr( 'data-blocks-engine-capture-upload' ) ).toBe( input.attribs.id );
	} );
}, 30_000 );

browserTest( 'ignores canceled file clicks and choosers outside the triggering click', async ( { context } ) => {
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	await page.setContent( `<form><span role="button" aria-haspopup="menu">Cancel</span>
		<span role="button" aria-haspopup="menu">Later</span><input type="file" hidden></form>
		<script>
			const input = document.querySelector('input');
			const [cancel, later] = document.querySelectorAll('span');
			cancel.onclick = () => {
				input.addEventListener('click', event => event.preventDefault(), { once: true });
				input.click();
			};
			later.onclick = () => setTimeout(() => input.click(), 0);
		</script>` );
	let opened = 0;
	page.on( 'filechooser', () => opened++ );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( opened ).toBe( 1 );
	expect( report.uploads ?? [] ).toEqual( [] );
}, 30_000 );
