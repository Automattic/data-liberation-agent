import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { observePage } from './check.js';
import { checkMenuButton } from './rendered-contract-checks.js';

const STYLE = '<style>button{position:absolute;left:342px;top:10px;width:44px;height:36px;padding:0;border:0}[hidden]{display:none}</style>';
const icon = '<svg viewBox="0 0 24 24"><path d="M4 7h16v2H4z"/></svg>';
const english = `<button aria-label="Open menu">${ icon }</button>`;
const core = `<button aria-haspopup="dialog" aria-label="Ouvrir le menu" class="wp-block-navigation__responsive-container-open">${ icon }</button>`;
const panel = '<div id="panel" hidden><nav><a href="/a">A</a></nav></div>';
const translated = `<button aria-label="Ouvrir le menu" aria-controls="panel" aria-expanded="false">${ icon }</button>${ panel }`;
const missing = [ 'menu button missing: source shows one at (342,10)' ];

const skipped = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );
describe.skipIf( skipped )( 'menu button in any language', () => {
	it( 'recognises an opener by what it is or opens, and still reports a missing one', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 844 } } );
		const observe = async ( html: string ) => {
			await page.setContent( `<!doctype html>${ STYLE }${ html }` );
			return observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		};
		for ( const [ label, source, candidate, failures ] of [
			[ 'translated core opener', english, core, [] ],
			[ 'translated source, translated copy', translated, core, [] ],
			[ 'translated source, button lost', translated, panel, missing ],
			[ 'core opener hidden', english, `${ core }<style>button{display:none}</style>`, missing ],
			[ 'only a core close button', english, core.replace( 'Ouvrir', 'Fermer' ).replace( 'container-open', 'container-close' ), missing ],
			[ 'only a submenu toggle', english, `<nav>${ translated }</nav>`, missing ],
			[ 'only a close button in its panel', english, translated.replace( ' hidden', '' ).replace( /^(<button.*<\/button>)(<div[^>]*>)/, '$2$1' ), missing ],
			[ 'only a toggle of an open panel', english, translated.replace( '"false"', '"true"' ), missing ],
			[ 'only a labelled dropdown', english, translated.replace( icon, 'Produits' ), missing ],
			[ 'only a drawer without a navigation', english, translated.replaceAll( 'nav>', 'form>' ), missing ],
		] as const ) {
			expect( checkMenuButton( await observe( source ), await observe( candidate ) ).failures, label ).toEqual( failures );
		}
	}, 60_000 );
} );
