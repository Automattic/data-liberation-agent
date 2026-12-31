import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { INTERACTION_STATES_SCHEMA } from './diagnostics/schemas.js';
import { readResolvedPage } from './site-includes.js';
import type { CapturedComponent } from './screenshot/component-states.js';

it( 'replays a device-only disclosure after its island moves in a reconciled document', () => {
	const outputDir = mkdtempSync( join( tmpdir(), 'reconciled-disclosures-' ) );
	try {
		for ( const dir of [ 'html', 'html-mobile', 'screenshots' ] ) mkdirSync( join( outputDir, dir ) );
		const url = 'https://example-bakery.test/';
		const mobileUrl = url + 'pickup/';
		const viewport = { id: 'mobile', width: 402, height: 681 };
		const trigger = '<button aria-label="Pickup options">+</button>';
		const closed = '<div id="pickup-options" data-blocks-engine-node-id="n8" style="display:none"><p>Collect at the counter</p></div>';
		const island = `<div id="pickup-dock" class="collapsed" style="position:fixed">${ trigger.replace( '<button', '<button data-blocks-engine-node-id="n7"' ) }${ closed }</div>`;
		const selector = 'body > div > div > button';
		const component: CapturedComponent = {
			selector, viewport, panel: '#pickup-options', kind: 'disclosure', status: 'captured', initial: 'closed',
			container: { add: [], remove: [ 'collapsed' ] },
			states: [
				{ id: 'closed', html: trigger.replace( '<button', '<button aria-expanded="false"' ) + closed },
				{ id: 'open', html: trigger.replace( '<button', '<button aria-expanded="true"' ) + closed.replace( 'display:none', 'display:block' ) },
			],
			transitions: [
				{ from: 'closed', to: 'open', trigger: { selector, action: 'click' } },
				{ from: 'open', to: 'closed', trigger: { selector, action: 'click' } },
			],
		};
		const heading = '<h1 id="heading">Bakery</h1>';
		const wide = '<div id="wide-note"><button data-blocks-engine-node-id="n7" aria-label="Pickup options">+</button></div>';
		const orders = '<p id="orders">Order ahead</p>';
		const document = ( body: string ) => `<html><head><meta name="viewport" content="width=device-width"></head><body><div id="shell">${ body }</div></body></html>`;
		writeFileSync( join( outputDir, 'html/home.html' ), document( heading + orders + island ) );
		writeFileSync( join( outputDir, 'html/pickup.html' ), document( heading + orders + wide ) );
		writeFileSync( join( outputDir, 'html-mobile/pickup.html' ), document( heading + orders + island ) );
		const interactions = ( sourceUrl: string, components: CapturedComponent[] ) => ( {
			schema: INTERACTION_STATES_SCHEMA, sourceUrl, viewport, capturedAt: '', states: [], components,
		} );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: {
			[ url ]: { slug: 'home', html: 'html/home.html', interactions: interactions( url, [ { ...component, viewport: { ...viewport, id: 'desktop' } } ] ) },
			[ mobileUrl ]: { slug: 'pickup', html: 'html/pickup.html', mobileHtml: 'html-mobile/pickup.html', interactions: interactions( mobileUrl, [ component ] ) },
		} } ) );
		exportWebsiteCapture( { outputDir, sourceUrl: url, platform: 'generic', summary: {}, failures: [], resolveDocumentSelection: documents => documents.mobile ? {
			kind: 'device', id: 'request-device', evidence: 'Synthetic device documents', defaultDocument: 'desktop', documents: [ 'desktop', 'mobile' ], rules: [ { userAgent: 'Phone', document: 'mobile' } ],
		} : undefined } );
		const website = join( outputDir, 'website' );
		for ( const route of [ '', 'pickup' ] ) {
			const { window } = new JSDOM( readResolvedPage( website, join( website, route, 'index.html' ) ), { runScripts: 'outside-only', url } );
			try {
				const doc = window.document;
				const dock = doc.getElementById( 'pickup-dock' )!;
				const button = dock.querySelector( 'button' )!;
				if ( route ) {
					expect( dock.getAttribute( 'data-blocks-engine-capture-device-only' ) ).toBe( 'mobile' );
					expect( dock.parentElement?.querySelectorAll( ':scope > div > button' ) ).toHaveLength( 2 );
					expect( doc.querySelector( '#wide-note button' )?.hasAttribute( 'aria-controls' ) ).toBe( false );
				}
				expect( button.getAttribute( 'aria-controls' ) ).toBe( 'pickup-options' );
				expect( button.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				window.eval( doc.querySelector( 'script[data-blocks-engine-capture-component-disclosure-runtime]' )!.textContent! );
				button.click();
				expect( button.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
				expect( doc.getElementById( 'pickup-options' )?.style.display ).toBe( 'block' );
				expect( dock.classList.contains( 'collapsed' ) ).toBe( false );
				button.click();
				expect( button.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				expect( doc.getElementById( 'pickup-options' )?.style.display ).toBe( 'none' );
				expect( dock.classList.contains( 'collapsed' ) ).toBe( true );
			} finally {
				window.close();
			}
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
