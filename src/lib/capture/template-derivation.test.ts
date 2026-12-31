import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { captureTimeBudgetWindow, RouteTimeBudget } from '../capture-time-budget.js';
import * as httpAcquisition from '../http-acquisition.js';
import type { BrowserPass } from './browser-pass.js';
import { summarizeCapture } from './outcome.js';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defaultAdapter } from '../../adapters/default/index.js';
import * as fetching from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { RouteSpellings } from '../url/route-scope.js';
import { captureRunConfig } from './config.js';
import { selectRoutes } from './route-plan.js';
import { deriveTemplateRoutes } from './template-derivation.js';

describe( 'HTTP acquisition reserve', () => {
	it( 'requests only the highest-priority omission and leaves its reserve intact', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'http-reserve-' ) );
		const sourceUrl = 'https://example.test/';
		const member = `${ sourceUrl }member`;
		const navigation = `${ sourceUrl }navigation`;
		const startedAt = Date.now();
		const budget = new RouteTimeBudget( captureTimeBudgetWindow( startedAt, 60_000, 5_000 ), sourceUrl, () => startedAt + 49_000 );
		budget.start( sourceUrl );
		const acquire = vi.spyOn( httpAcquisition, 'acquireHttpDocuments' ).mockRejectedValue( new Error( 'fixture transport failure' ) );
		try {
			const governors = new SourceRequestGovernors();
			const { routes, derivation } = await captureRunConfig( { url: sourceUrl, outputDir, timeBudgetMs: 60_000, routeReserveMs: 5_000, templateClusters: false } );
			const source = {
				sourceUrl, entryHtml: `<nav><a href="${ navigation }">Navigation</a></nav>`, scopeDiagnostics: [],
				detection: { platform: 'unknown', confidence: 'low' as const, signals: [] },
				adapter: { ...defaultAdapter, acquisition: { id: 'fixture', variants: [ { id: 'desktop' } ], prepare: ( html: string ) => ( { html } ) } },
			};
			const urls = [ sourceUrl ];
			const plan = await selectRoutes( routes, source, { inventoryUrls: urls, prunedInventoryUrls: urls, aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [] }, governors );
			const pass = {
				routeBudget: budget, derivationContract: {},
				screenshotResult: { urls, captured: 1, skipped: 0, failed: 0, durationMs: 0, routeDiagnostics: [ member, navigation ].map( url => ( {
					url, code: 'route_omitted_by_budget' as const, reason: 'browser omission',
				} ) ) },
			};
			const result = await deriveTemplateRoutes( derivation, source, plan, pass, governors, startedAt );
			const outcome = summarizeCapture( { outputDir }, source, plan, pass as BrowserPass, result, governors );
			expect( acquire ).toHaveBeenCalledOnce();
			expect( acquire ).toHaveBeenCalledWith( expect.objectContaining( { urls: [ navigation ], deadline: startedAt + 50_000 } ) );
			expect( outcome.captureDiagnostics.filter( row => row.url === member ) ).toEqual( [ expect.objectContaining( { code: 'route_capture_skipped_budget', url: member, unit: 'route' } ) ] );
			expect( outcome.summary ).toMatchObject( { routesDiscovered: 2, routesFailed: 1, routesOmitted: 1 } );
		} finally {
			acquire.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );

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
