import { existsSync } from 'node:fs';
import { chromium, type Page } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureTriggeredDialogs } from '../../lib/screenshot/interaction-capture.js';
import { restoreInteractionAttributes, snapshotInteractionAttributes } from './capture.js';

/** The page's style elements after the capture opened and closed a menu, during which `written` ran. */
async function stylesAfter( page: Page, written: string, head = '' ): Promise< string[] > {
	await page.setContent( `<head>${ head }</head><header id="bar"><button>Menu</button></header><div role="dialog" id="drawer"><nav id="links"></nav></div>` );
	await page.evaluate( snapshotInteractionAttributes );
	await page.evaluate( written );
	await page.evaluate( restoreInteractionAttributes );
	return await page.evaluate( () => [ ...document.querySelectorAll( 'style' ) ].map( ( style ) => style.textContent ?? '' ) );
}
const add = ( css: string ) => `document.head.appendChild( document.createElement( 'style' ) ).textContent = ${ JSON.stringify( css ) }`;

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix opened menu styles', () => {
	it( 'drops the rule an opened menu wrote for its own dialog', async ( { newPage } ) => {
		const page = await newPage();
		expect( await stylesAfter( page, add( '#drawer{--menu-height:calc(542px/var(--zoom-factor, 1));}' ) ) ).toEqual( [ '' ] );
	} );

	it( 'returns a style element the menu extended to the text it had', async ( { newPage } ) => {
		const page = await newPage();
		const head = '<style>#bar{color:red}</style>';
		expect( await stylesAfter( page, `document.querySelector( 'style' ).textContent += '#links{height:542px}'`, head ) ).toEqual( [ '#bar{color:red}' ] );
	} );

	it( 'keeps rules that arrived meanwhile for the page itself, or match nothing yet', async ( { newPage } ) => {
		const page = await newPage();
		expect( await stylesAfter( page, add( '#bar{color:red}' ) ) ).toEqual( [ '#bar{color:red}' ] );
		expect( await stylesAfter( page, add( '.late{color:red}' ) ) ).toEqual( [ '.late{color:red}' ] );
		expect( await stylesAfter( page, add( '@media (max-width:9px){#drawer{color:red}}' ) ) ).toEqual( [ '@media (max-width:9px){#drawer{color:red}}' ] );
		expect( await stylesAfter( page, add( '#drawer{height:1px}#bar{color:red}' ) ) ).toEqual( [ '#bar { color: red; }' ] );
		expect( await stylesAfter( page, `document.body.insertAdjacentHTML( 'beforeend', '<div role="dialog" id="late"></div>' );${ add( '#late{color:red}' ) }` ) ).toEqual( [ '#late{color:red}' ] );
	} );

	// The runtime writes the rule on the first opening alone.
	it.for( [ false, true ] )( 'records the rule with the menu it belongs to, not another popup (menu opened before the baseline: %s)', { timeout: 60_000 }, async ( opened, { newPage } ) => {
		const page = await newPage();
		await page.setContent( `<style>[role=dialog]{display:none;position:fixed;inset:40px;background:#fff}[role=dialog].open{display:block}</style>
			<header><button id="search-open" aria-haspopup="dialog" aria-label="Search">Search</button><button id="menu-open" aria-haspopup="dialog" aria-label="Menu">Menu</button></header>
			<main><h1>Page</h1></main>
			<div role="dialog" aria-modal="true" aria-label="Search" id="search"><button aria-label="Close">x</button><p>Search this site for a page</p></div>
			<div role="dialog" aria-modal="true" aria-label="Menu" id="drawer"><button aria-label="Close">x</button><nav><a href="#a">First page</a><a href="#b">Second page</a></nav></div>
			<script>
			let written = false;
			for ( const [ opener, id ] of [ [ 'search-open', 'search' ], [ 'menu-open', 'drawer' ] ] ) {
				const dialog = document.getElementById( id );
				document.getElementById( opener ).addEventListener( 'click', () => {
					dialog.classList.add( 'open' );
					if ( id !== 'drawer' || written ) return;
					written = true;
					document.head.appendChild( document.createElement( 'style' ) ).textContent = '#drawer{--menu-height:542px;}';
				} );
				dialog.querySelector( 'button' ).addEventListener( 'click', () => dialog.classList.remove( 'open' ) );
			}
			</script>` );
		if ( opened ) {
			await page.evaluate( snapshotInteractionAttributes );
			await page.click( '#menu-open' );
			await page.click( '#drawer button' );
			await page.evaluate( restoreInteractionAttributes );
			expect( await page.locator( 'style' ).last().textContent() ).toBe( '' );
		}
		const { states } = await captureTriggeredDialogs( page, 'https://fixture.test/' );
		const css = Object.fromEntries( states.map( ( state ) => [ state.dialog?.id, state.dialog?.css ?? '' ] ) );
		expect( css.search ).toBe( '' );
		expect( css.drawer ).toContain( '--menu-height: 542px' );
	} );
} );
