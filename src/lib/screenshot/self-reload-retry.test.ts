import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';

const PROFILES = [ [ 'desktop', 'html' ], [ 'mobile', 'mobileHtml' ] ] as const;

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'a pass whose page reloaded itself', () => {
	it.for( [
		{ outcome: 'is retried from the reloaded document when it saved none', passes: 2, interrupt: ( page: Page ) => page.close() },
		// Held as drift: the pass records a failure and still saves its document.
		{ outcome: 'keeps the document it saved when something else fails', passes: 1, interrupt: ( page: Page ) => page.evaluate( () => { location.assign( '/elsewhere' ); } ) },
	] )( '$outcome', { timeout: 60_000 }, async ( { passes, interrupt }, { serve } ) => {
		let served = 0;
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<h1>Response ${ ++served }.</h1>` );
		} );
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'self-reload-' ) );
		const url = `${ origin }/`;
		const reloaded: Record< string, string > = {};
		const counts: Record< string, number > = {};
		try {
			const result = await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir, concurrency: 1, settleMs: 0, learnFluid: false, beforeSerialize: async ( page, { viewport } ) => {
				counts[ viewport ] = ( counts[ viewport ] ?? 0 ) + 1;
				if ( counts[ viewport ] > 1 ) return;
				const before = await page.locator( 'h1' ).innerText();
				await page.evaluate( () => { location.reload(); } );
				await page.waitForFunction( text => document.querySelector( 'h1' ) && document.querySelector( 'h1' )!.textContent !== text, before );
				reloaded[ viewport ] = await page.locator( 'h1' ).innerText();
				await interrupt( page );
			} } );
			expect( result.failed ).toBe( 0 );
			expect( counts ).toEqual( { desktop: passes, mobile: passes } );
			const entry = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ).entries[ url ];
			for ( const [ viewport, key ] of PROFILES ) expect( readFileSync( join( outputDir, entry[ key ] ), 'utf8' ) ).toContain( reloaded[ viewport ] );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );
