import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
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
