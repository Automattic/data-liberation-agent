import { expect } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { LiberationContext } from '../../adapters/page-actions.js';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';

/** The device check loads the page, then the capture does. */
const HEALTHY_LOADS = 2;

/** An adapter that reports the platform's widget when it is still a placeholder. */
async function prepareCapture( page: Page, ctx: LiberationContext ): Promise< void > {
	if ( await page.locator( '#widget[data-loading]' ).count() ) ctx.unfinished?.( 'Example widget' );
}

for ( const { name, renders, loads, unfinished } of [
	{ name: 'loads the page again when a platform widget did not finish', renders: ( load: number ) => load > HEALTHY_LOADS, loads: HEALTHY_LOADS + 1, unfinished: false },
	{ name: 'accepts a widget that stays unfinished on a second load', renders: () => false, loads: HEALTHY_LOADS + 1, unfinished: true },
	{ name: 'does not load a page again when its widget finished', renders: () => true, loads: HEALTHY_LOADS, unfinished: false },
] ) it( name, async ( { serve } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/unfinished-' ) );
	let scripts = 0;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/widget.js' ) {
			response.writeHead( 200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' } );
			response.end( renders( ++scripts ) ? `document.getElementById( 'widget' ).outerHTML = '<p id="widget">Widget content</p>'` : '' );
			return;
		}
		response.writeHead( 200, { 'content-type': 'text/html' } );
		response.end( '<!doctype html><h1>Heading</h1><p id="widget" data-loading>&nbsp;</p><script src="/widget.js"></script>' );
	} );
	try {
		await captureScreenshots( { urls: [ `${ origin }/` ], outputDir, settleMs: 0, viewports: [ { id: 'desktop', width: 1440, height: 900 } ], prepareCapture } );
		const read = ( path: string ) => existsSync( path ) ? readFileSync( path, 'utf8' ) : '';
		const html = readdirSync( join( outputDir, 'html' ) ).map( ( file ) => read( join( outputDir, 'html', file ) ) ).join( '' );
		expect( JSON.parse( read( join( outputDir, 'screenshots/failures.json' ) ) || '[]' ) ).toEqual( [] );
		expect( scripts ).toBe( loads );
		expect( html.includes( 'Widget content' ) ).toBe( ! unfinished );
		expect( read( join( outputDir, 'screenshots/manifest.json' ) ).includes( 'platform_widget_unfinished' ) ).toBe( unfinished );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
