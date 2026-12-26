import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { defaultAdapter } from '../../adapters/default/index.js';
import { runWithTrustedOrigins } from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { RouteSpellings } from '../url/route-scope.js';
import { captureRunConfig } from './config.js';
import { linkedRouteHooks } from './linked-routes.js';
import { selectRoutes } from './route-plan.js';

it( 'admits a new template after three small batches of rendered links', async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		const tag = request.url === '/schedule' ? 'article' : 'section';
		response.writeHead( 200, { 'Content-Type': 'text/html' } );
		response.end( `<html><body><main><${ tag }><h1>Page</h1></${ tag }></main></body></html>` );
	} );
	const sourceUrl = origin + '/';
	const outputDir = mkdtempSync( join( tmpdir(), 'linked-routes-' ) );
	try {
		await runWithTrustedOrigins( [ origin ], async () => {
			const config = await captureRunConfig( { url: sourceUrl, outputDir, routeLimit: 'templates', templateClusters: true } );
			const source = { sourceUrl, adapter: defaultAdapter, entryHtml: '', detection: { platform: 'unknown', confidence: 'low' as const, signals: [] }, scopeDiagnostics: [] };
			const governors = new SourceRequestGovernors();
			const plan = await selectRoutes( config.routes, source, {
				inventoryUrls: [ sourceUrl ], prunedInventoryUrls: [ sourceUrl ], aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [],
			}, governors );
			const hooks = linkedRouteHooks( config.browser, source, plan, governors );
			for ( const path of [ 'one', 'two', 'three', 'schedule' ] ) await hooks.groupLinkedRoutes!( [ sourceUrl + path ] );
			expect( hooks.templateSample!( sourceUrl + 'schedule' ) ).toBeUndefined();
		} );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
