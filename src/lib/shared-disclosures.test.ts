import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'cheerio';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { INTERACTION_STATES_SCHEMA } from './diagnostics/schemas.js';
import { readResolvedPage } from './site-includes.js';
import type { ScreenshotManifest } from './capture-export-collection.js';
import type { CapturedComponent } from './screenshot/component-states.js';

// The probe reads the live page, the document is serialized for storage: the
// same element can come with its attributes in another order and its style
// declarations spaced differently.
it.each( [
	[ 'as the probe spelled it', 'id="contact-options" style="display:none"', 'id="contact-options" style="display:none"' ],
	[ 'spelled by another serializer', 'style="display:none;color:red" id="contact-options"', 'id="contact-options" style="display: none; color: red;"' ],
] )( 'exports an observed sibling disclosure on matching phone routes without borrowing it for different content: %s', ( _case, stored, probed ) => {
	const outputDir = mkdtempSync( join( tmpdir(), 'shared-disclosures-' ) );
	try {
		for ( const dir of [ 'html', 'html-mobile', 'screenshots' ] ) mkdirSync( join( outputDir, dir ) );
		const sourceUrl = 'https://example-bakery.test/';
		const viewport = { id: 'mobile', width: 402, height: 681 };
		const selector = 'body > div > div > button';
		const button = '<button aria-label="Contact options"><span>+</span></button>';
		const panel = ( attributes: string, label: string, marker = '' ) => `<div ${ attributes }><a ${ marker }href="tel:+15550101000">${ label }</a></div>`;
		const component: CapturedComponent = {
			selector, viewport, panel: '#contact-options', kind: 'disclosure', status: 'captured', initial: 'closed',
			container: { add: [], remove: [ 'collapsed' ] },
			states: [
				{ id: 'closed', html: button.replace( '<button', '<button aria-expanded="false"' ) + panel( probed, 'Call the shop' ) },
				{ id: 'open', html: button.replace( '<button', '<button aria-expanded="true"' ) + panel( 'id="contact-options" style="display:block"', 'Call the shop' ) },
			],
			transitions: [
				{ from: 'closed', to: 'open', trigger: { selector, action: 'click' } },
				{ from: 'open', to: 'closed', trigger: { selector, action: 'click' } },
			],
		};
		const entries: ScreenshotManifest['entries'] = {};
		for ( const [ slug, suffix, label ] of [ [ 'home', '', 'Call the shop' ], [ 'orders', 'orders/', 'Call the shop' ], [ 'events', 'events/', 'Call catering' ], [ 'menu', 'menu/', 'Call the shop' ] ] ) {
			const url = sourceUrl + suffix;
			const html = `html/${ slug }.html`;
			const mobileHtml = `html-mobile/${ slug }.html`;
			const main = `<main><h1>${ slug }</h1></main>`;
			writeFileSync( join( outputDir, html ), `<html><body>${ main }</body></html>` );
			writeFileSync( join( outputDir, mobileHtml ), `<html><body>${ main }<div>${ suffix ? '<div>Page-specific notice</div>' : '' }<div id="contact-dock" class="collapsed" style="position:fixed">${ button }${ panel( slug === 'menu' ? stored.replace( 'none', 'none;top:1px' ) : stored, label, 'data-blocks-engine-node-id="n15" ' ) }</div></div></body></html>` );
			entries[ url ] = { slug, html, mobileHtml, interactions: { schema: INTERACTION_STATES_SCHEMA, sourceUrl: url, viewport, capturedAt: '', states: [], components: suffix ? [] : [ component ] } };
		}
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const exported = ( path: string ) => readResolvedPage( website, join( website, path, 'index.html' ) );
		const control = '#contact-dock > button';
		expect( load( exported( '' ) )( control ).attr( 'aria-controls' ) ).toBe( 'contact-options' );
		const { window } = new JSDOM( exported( 'orders' ), { runScripts: 'outside-only' } );
		try {
			const trigger = window.document.querySelector<HTMLButtonElement>( control )!;
			const currentPanel = () => window.document.getElementById( 'contact-options' )!;
			expect( trigger.getAttribute( 'aria-controls' ) ).toBe( 'contact-options' );
			expect( trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
			window.eval( window.document.querySelector( 'script[data-blocks-engine-capture-component-disclosure-runtime]' )!.textContent! );
			trigger.click();
			expect( trigger.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
			expect( currentPanel().style.display ).toBe( 'block' );
			expect( currentPanel().parentElement?.classList.contains( 'collapsed' ) ).toBe( false );
			expect( currentPanel().querySelector( 'a' )?.getAttribute( 'href' ) ).toBe( 'tel:+15550101000' );
			trigger.click();
			expect( trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
			expect( currentPanel().style.display ).toBe( 'none' );
			expect( currentPanel().parentElement?.classList.contains( 'collapsed' ) ).toBe( true );
		} finally {
			window.close();
		}
		const different = load( exported( 'events' ) );
		expect( different( control ).attr( 'aria-controls' ) ).toBeUndefined();
		expect( different( '#contact-options' ).text() ).toBe( 'Call catering' );
		expect( load( exported( 'menu' ) )( control ).attr( 'aria-controls' ) ).toBeUndefined();
		const report = JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) );
		expect( report.pages.find( ( page: { sourceUrl: string } ) => page.sourceUrl === sourceUrl + 'orders/' )?.components ).toHaveLength( 1 );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
