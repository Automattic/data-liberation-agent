import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { watchSourceRuntimeErrors } from '../source-readiness.js';
import { SOURCE_CONTEXT_POLICY } from './source-identity.js';

// One page load (~1s). Reference contexts spread SOURCE_CONTEXT_POLICY rather than
// using createSourceContext, so the policy itself must block service workers: a
// failed registration otherwise rejects only in the reference pass (#2708).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'source context policy blocks service worker registration faults', async ( { serve, newContext } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/sw.js' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><h1>Hi</h1><script>navigator.serviceWorker.register("/sw.js")</script>' );
	} );
	const context = await newContext( { ...SOURCE_CONTEXT_POLICY } );
	const page = await context.newPage();
	const watcher = await watchSourceRuntimeErrors( page );
	try {
		await page.goto( `${ origin }/`, { waitUntil: 'load' } );
		await page.waitForTimeout( 500 );
		expect( watcher.settle() ).toEqual( { reasons: [], diagnostics: [] } );
	} finally {
		watcher.dispose();
	}
} );
