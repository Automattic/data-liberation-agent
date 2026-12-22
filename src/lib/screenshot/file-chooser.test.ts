import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { componentReplayStates, routeComponents } from './component-states.js';
import { mergeInteractionReports } from './interaction-report-merge.js';
import { captureTriggeredDialogs } from './interaction-capture.js';
import { wireCapturedDialogs } from '../static-dialogs.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'links a scripted upload trigger to the observed file input without the source script', async ( { context } ) => {
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	const html = '<form><span role="button" aria-haspopup="menu">+</span><span role="button" aria-haspopup="menu">Add document</span><input type="file"><input type="file" style="display:none" multiple></form>';
	await page.setContent( html + '<script>document.querySelectorAll("span").forEach(el => el.onclick = () => document.querySelector("[multiple]").click())</script>' );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( report.states.some( state => state.kind === 'file-chooser' ) ).toBe( true );
	await page.setContent( wireCapturedDialogs( html, componentReplayStates( routeComponents( mergeInteractionReports( report, { ...report, states: [] } ) ) ) ) );
	const [ chooser ] = await Promise.all( [
		page.waitForEvent( 'filechooser', { timeout: 2000 } ),
		page.getByText( 'Add document' ).click(),
	] );
	expect( chooser.isMultiple() ).toBe( true );
} );
