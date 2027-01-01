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
import { capturedRouteUrls } from './captured-routes.js';
import * as browserKit from '../browser-kit/index.js';
import * as cleanup from '../source-cleanup.js';
import { templateFingerprint, TEMPLATE_GROUPING_LIMITS } from '../template-grouping/index.js';
import { TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';

it.each( [
	{ timeBudgetMs: 40_000, omissionsAcquired: 2, membersAcquired: 0 },
	{ timeBudgetMs: 60_000, omissionsAcquired: 3, membersAcquired: 1 },
] )( 'stops HTTP fallback at the page reserve with a $timeBudgetMs ms budget', async ( { timeBudgetMs, omissionsAcquired, membersAcquired } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'http-page-reserve-' ) );
	const sourceUrl = 'https://fixture.example/';
	const escalations = Array.from( { length: 8 }, ( _, i ) => `${ sourceUrl }member-${ i }/` );
	const navigation = `${ sourceUrl }navigation/`;
	const omitted = `${ sourceUrl }omitted/`;
	const omittedLater = `${ sourceUrl }omitted-later/`;
	const html = '<main><h1>Fixture</h1><p>Article content.</p></main>';
	const clock = vi.spyOn( Date, 'now' ).mockReturnValue( 1_000_000 );
	const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => ( {
		body: Buffer.from( html ), status: 200, finalUrl: String( url ), headers: new Headers( { 'content-type': 'text/html' } ),
	} ) );
	const browser = vi.spyOn( browserKit, 'connectBrowser' ).mockResolvedValue( { close: async () => {} } as Awaited< ReturnType< typeof browserKit.connectBrowser > > );
	const clean = vi.spyOn( cleanup, 'cleanAcquiredDocument' ).mockImplementation( async ( _, input ) => ( {
		html: input.html,
		report: { url: input.url, viewport: 1440, removed: 0, records: [], truncated: false, failures: [], residual: 0 },
	} ) );
	try {
		const { routes, derivation } = await captureRunConfig( { url: sourceUrl, outputDir, timeBudgetMs, routeReserveMs: 10_000 } );
		const source = {
			sourceUrl, entryHtml: html, scopeDiagnostics: [],
			detection: { platform: 'unknown', confidence: 'low' as const, signals: [] },
			adapter: { ...defaultAdapter, acquisition: { id: 'fixture', variants: [ { id: 'desktop' } ], prepare: ( html: string ) => ( { html } ) } },
		};
		const governors = new SourceRequestGovernors();
		const urls = [ sourceUrl ];
		const plan = await selectRoutes( routes, source, {
			inventoryUrls: urls, prunedInventoryUrls: urls, aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [],
		}, governors );
		const members = [ sourceUrl, ...escalations ];
		// Only the representative was captured, so the other cluster members escalate.
		plan.templateGrouping = { report: {
			schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl, fingerprint: { version: 1, maxSkeletonDepth: 8 },
			limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
			coverage: { routes: members.length, fingerprinted: members.length, unfingerprinted: 0, groups: 1, singletons: 0 },
			groups: [ { id: 't1', ...templateFingerprint( html, sourceUrl ), representative: sourceUrl, size: members.length, members } ],
		} };
		plan.navigationTargets = new Set( [ navigation ] );
		mkdirSync( join( outputDir, 'screenshots' ) );
		writeFileSync( join( outputDir, 'screenshots/index.html' ), html );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( {
			version: 1, entries: { [ sourceUrl ]: { slug: 'index', html: 'screenshots/index.html', capturedAt: new Date().toISOString() } },
		} ) );
		clock.mockReturnValue( 1_015_000 );
		const omissions = [ navigation, omitted, omittedLater ];
		const result = await deriveTemplateRoutes( derivation, source, plan, {
			screenshotResult: { urls, routeDiagnostics: omissions.map( url => ( { code: 'route_omitted_by_budget' as const, url, reason: 'browser admission closed' } ) ) },
			derivationContract: {},
		}, governors, Date.now() );
		const expectedOmissions = omissions.slice( 0, omissionsAcquired );
		const expectedMembers = escalations.slice( 0, membersAcquired );
		expect( result.budgetHttp.acquired ).toEqual( expectedOmissions );
		expect( result.derived?.summary.httpAcquiredUrls ).toEqual( expectedMembers );
		expect( capturedRouteUrls( outputDir ) ).toEqual( [ sourceUrl, ...expectedOmissions, ...expectedMembers ] );
		expect( result.budgetHttp.diagnostics.filter( row => row.code === 'route_capture_skipped_budget' ).map( row => row.url ).sort() )
			.toEqual( [ ...escalations.slice( membersAcquired ), ...omissions.slice( omissionsAcquired ) ].sort() );
		expect( fetch.mock.calls.map( ( [ url ] ) => url ) ).not.toContain( escalations[ 4 ] );
		expect( clean ).toHaveBeenCalledTimes( omissionsAcquired + membersAcquired );
	} finally {
		clean.mockRestore();
		browser.mockRestore();
		fetch.mockRestore();
		clock.mockRestore();
		rmSync( outputDir, { recursive: true, force: true } );
	}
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
