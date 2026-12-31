import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultAdapter } from '../../adapters/default/index.js';
import * as fetching from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { RouteSpellings } from '../url/route-scope.js';
import { captureRunConfig } from './config.js';
import { selectRoutes } from './route-plan.js';
import { deriveTemplateRoutes } from './template-derivation.js';

describe( 'post-capture route discovery', () => {
	it( 'does not regroup a confirmed platform omission rediscovered in captured links', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'late-platform-' ) );
		const at = ( path: string ) => `https://example-bakery.test${ path }`;
		const urls = [ at( '/' ), at( '/recipes/' ) ];
		const generated = at( '/people/generated/' );
		const authored = at( '/people/staff/' );
		const html = '<main><h1>Bakery</h1><p>Fresh bread and cakes.</p></main>';
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
			body: Buffer.from( String( url ) === authored ? '<aside><p>Meet our bakers.</p></aside>'
				: String( url ) === generated ? '<section><form><input name="display-name"></form></section>' : html ),
			status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
		} ) );
		try {
			const sourceUrl = urls[ 0 ]!;
			const { routes, derivation } = await captureRunConfig( { url: sourceUrl, outputDir, routeLimit: 'templates' } );
			const source = {
				sourceUrl, entryHtml: '<nav><a href="/recipes/">Recipes</a></nav>', scopeDiagnostics: [],
				detection: { platform: 'unknown', confidence: 'low' as const, signals: [] }, adapter: defaultAdapter,
			};
			const governors = new SourceRequestGovernors();
			const plan = await selectRoutes( routes, source, {
				inventoryUrls: urls, prunedInventoryUrls: urls, aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [],
			}, governors );
			const omission = { code: 'route_omitted_platform_page' as const, url: generated, reason: 'confirmed generated account page' };
			plan.discoveryDiagnostics.push( omission );
			mkdirSync( join( outputDir, 'screenshots' ), { recursive: true } );
			writeFileSync( join( outputDir, 'screenshots/page.html' ), `${ html }<nav><a href="${ generated }">Account</a><a href="${ authored }">Staff</a></nav>` );
			const entries = Object.fromEntries( urls.map( ( url, i ) => [ url, { slug: `page-${ i }`, html: 'screenshots/page.html', capturedAt: new Date().toISOString() } ] ) );
			writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			fetch.mockClear();

			const result = await deriveTemplateRoutes( derivation, source, plan, {
				screenshotResult: { urls }, derivationContract: {},
			}, governors, Date.now() );
			expect( plan.discoveryDiagnostics.filter( row => row.url === generated ) ).toEqual( [ omission ] );
			expect( result.derived?.diagnostics.filter( row => row.code === 'route_omitted_by_budget' ).map( row => row.url ) ).toEqual( [ authored ] );
			const requests = fetch.mock.calls.map( ( [ url ] ) => String( url ) );
			expect( requests ).not.toContain( generated );
			expect( requests ).toContain( authored );
		} finally {
			fetch.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );
