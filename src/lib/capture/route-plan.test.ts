import { RouteSpellings } from '../url/route-scope.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { defaultAdapter } from '../../adapters/default/index.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from '../route-budget.js';
import { createLinkedFrontier } from '../screenshot/route-inventory.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';
import { TEMPLATE_GROUPING_LIMITS, TEMPLATE_SAMPLE_OMISSION, templateClusterRankingGroups } from '../template-grouping/decisions.js';
import { groupInventoryTemplates } from '../template-grouping/derivation.js';
import { extendTemplateGroups } from '../template-grouping/fingerprint.js';
import { captureRunConfig } from './config.js';
import { linkedRouteHooks } from './linked-routes.js';
import { selectRoutes } from './route-plan.js';

vi.mock( '../template-grouping/derivation.js', async importOriginal => ( {
	...await importOriginal< typeof import('../template-grouping/derivation.js') >(),
	groupInventoryTemplates: vi.fn(),
} ) );
vi.mock( '../template-grouping/fingerprint.js', async importOriginal => ( {
	...await importOriginal< typeof import('../template-grouping/fingerprint.js') >(),
	extendTemplateGroups: vi.fn(),
} ) );

const sourceUrl = 'https://example.com/';
const urls = ( ...paths: string[] ) => paths.map( path => sourceUrl + path );
const group = ( members: string[], index: number ) => ( {
	id: `group-${ index }`, key: `${ index }`, representative: members[ 0 ]!, members, size: members.length, skeleton: '',
	divergence: { pageStyles: null, stylesheets: '', scripts: '', inlineScripts: false, forms: [], controls: [], embeds: [] },
} );

async function templatePlan( run: ( plan: Awaited< ReturnType< typeof selectRoutes > >, config: Awaited< ReturnType< typeof captureRunConfig > > ) => void | Promise< void > ) {
	const inventory = urls( '', 'nav', 'a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'single', 'unknown' );
	vi.mocked( groupInventoryTemplates ).mockResolvedValue( {
		report: {
			schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl, limits: TEMPLATE_GROUPING_LIMITS,
			fingerprint: { version: 1, maxSkeletonDepth: 6 }, throttle: { events: 0 },
			coverage: { routes: 10, fingerprinted: 9, unfingerprinted: 1, groups: 4, singletons: 2 },
			groups: [ urls( 'a1', 'a2', 'a3', 'nav' ), urls( 'b1', 'b2', 'b3' ), urls( 'single' ), urls( '' ) ].map( group ),
			unfingerprinted: [ { url: sourceUrl + 'unknown', reason: 'redirected' } ],
		},
	} );
	const outputDir = mkdtempSync( join( tmpdir(), 'template-plan-' ) );
	try {
		const config = await captureRunConfig( { url: sourceUrl, outputDir, routeLimit: 'templates' } );
		const plan = await selectRoutes( config.routes, {
			sourceUrl, adapter: defaultAdapter, entryHtml: '<nav><a href="/nav">Navigation</a></nav>',
			detection: { platform: 'unknown', confidence: 'low', signals: [] }, scopeDiagnostics: [],
		}, {
			inventoryUrls: inventory, prunedInventoryUrls: inventory, aliases: [], spellings: new RouteSpellings(), contentEntries: [], diagnostics: [],
		}, new SourceRequestGovernors() );
		expect( groupInventoryTemplates ).toHaveBeenCalledWith( expect.objectContaining( { urls: inventory, wholeInventory: true } ) );
		await run( plan, config );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}

it( 'samples every template without filling unused browser slots or dropping unknown routes', async () => {
	await templatePlan( ( plan, config ) => {
		expect( config.browser.timeBudget ).toBeUndefined();
		expect( plan.urls ).toEqual( urls( '', 'nav', 'a1', 'a2', 'b1', 'b2', 'single', 'unknown' ) );
		const omitted = urls( 'a3', 'b3' );
		expect( plan.templateGroups?.selection ).toEqual( { mode: 'templates', groupsRepresented: 4, groupsOmitted: 0, browserOmittedUrls: omitted } );
		expect( plan.discoveryDiagnostics.map( ( { code, url, reason } ) => [ code, url, reason ] ) ).toEqual( omitted.map( url => [ ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, url, TEMPLATE_SAMPLE_OMISSION.member ] ) );
		expect( plan.provenance.captureOptions?.routeLimit ).toBe( 'templates' );
	} );
} );

it( 'admits linked routes only as new template seeds, collapsing scheme-only duplicates', async () => {
	await templatePlan( ( plan, config ) => {
		const hooks = linkedRouteHooks( config.browser, {
			sourceUrl, adapter: defaultAdapter, entryHtml: '', detection: { platform: 'unknown', confidence: 'low', signals: [] }, scopeDiagnostics: [],
		}, plan, new SourceRequestGovernors() );
		// No route count: the sample, not a slot total, decides linked admission.
		expect( hooks.limit ).toBeUndefined();
		const frontier = createLinkedFrontier( { linkedPages: config.browser.linkedPages, limit: hooks.limit, templateSample: hooks.templateSample, primaryUrl: sourceUrl }, Date.now() )!;
		for ( const url of plan.urls ) expect( frontier.admit( url, 0, Date.now(), 'inventory' ) ).toBe( true );
		// Frontier grouping found a new template while the browser pass ran.
		const report = plan.templateGrouping!.report!;
		report.groups.push( group( urls( 'c1', 'c2', 'c3' ), report.groups.length ) );
		plan.clusterRankingGroups = templateClusterRankingGroups( report.groups );
		const admitted = [ 'a3', 'c1', 'c2', 'c3', 'elsewhere' ].filter( path => frontier.admit( sourceUrl + path, 1 ) );
		// The new group renders its representative and verification member only.
		expect( admitted ).toEqual( [ 'c1', 'c2' ] );
		// An http:// copy of a captured or sampled-out route is that route, not a new page.
		expect( frontier.admit( 'http://example.com/', 1 ) ).toBe( false );
		expect( frontier.admit( 'http://example.com/b3', 1 ) ).toBe( false );
		const { diagnostics, requiredUrls } = frontier.coverage();
		expect( requiredUrls.filter( url => url.startsWith( 'http:' ) ) ).toEqual( [] );
		expect( diagnostics.map( ( { code, url, reason } ) => [ code, url, reason ] ) ).toEqual( [
			[ ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, sourceUrl + 'a3', TEMPLATE_SAMPLE_OMISSION.member ],
			[ ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, sourceUrl + 'c3', TEMPLATE_SAMPLE_OMISSION.member ],
			[ ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, sourceUrl + 'elsewhere', TEMPLATE_SAMPLE_OMISSION.ungrouped ],
			[ ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, sourceUrl + 'b3', TEMPLATE_SAMPLE_OMISSION.member ],
		] );
		expect( diagnostics.some( row => row.code === ROUTE_OMITTED_BY_BUDGET ) ).toBe( false );
	} );
} );

it( 'admits seeds for a new template found after three linked grouping batches', async () => {
	await templatePlan( async ( plan, config ) => {
		const hooks = linkedRouteHooks( config.browser, {
			sourceUrl, adapter: defaultAdapter, entryHtml: '', detection: { platform: 'unknown', confidence: 'low', signals: [] }, scopeDiagnostics: [],
		}, plan, new SourceRequestGovernors() );
		const frontier = createLinkedFrontier( { linkedPages: config.browser.linkedPages, templateSample: hooks.templateSample, primaryUrl: sourceUrl }, Date.now() )!;
		for ( const url of plan.urls ) frontier.admit( url, 0, Date.now(), 'inventory' );
		const grouping = vi.mocked( extendTemplateGroups ).mockImplementation( async ( report, input, admitNewGroups ) => {
			if ( admitNewGroups ) report.groups.push( group( [ ...input.urls ], report.groups.length ) );
		} );
		try {
			for ( const url of urls( 'recipes', 'bakery', 'classes' ) ) {
				await hooks.groupLinkedRoutes!( [ url ] );
				expect( frontier.admit( url, 1 ) ).toBe( true );
			}
			const collection = urls( 'lessons/bread', 'lessons/pastry', 'lessons/cakes' );
			await hooks.groupLinkedRoutes!( collection );
			expect( collection.filter( url => frontier.admit( url, 2 ) ) ).toEqual( collection.slice( 0, 2 ) );
			expect( frontier.coverage().diagnostics ).toEqual( [ {
				code: ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, url: collection[ 2 ], reason: TEMPLATE_SAMPLE_OMISSION.member,
			} ] );
		} finally {
			grouping.mockReset();
		}
	} );
} );

it( 'groups links found late in a slow capture, and stops once grouping itself used its time', async () => {
	await templatePlan( async ( plan, config ) => {
		const hooks = linkedRouteHooks( { ...config.browser, templateClusters: true }, {
			sourceUrl, adapter: defaultAdapter, entryHtml: '', detection: { platform: 'unknown', confidence: 'low', signals: [] }, scopeDiagnostics: [],
		}, plan, new SourceRequestGovernors() );
		let now = 0;
		const clock = vi.spyOn( Date, 'now' ).mockImplementation( () => now );
		// Each round takes just over half of the grouping time.
		vi.mocked( extendTemplateGroups ).mockImplementation( async ( report, { urls } ) => {
			now += TEMPLATE_GROUPING_LIMITS.timeBudgetMs / 2 + 1;
			report.groups.push( group( [ ...urls ], report.groups.length ) );
		} );
		try {
			const [ early, late, spent ] = urls( 'early', 'late', 'spent' ) as [ string, string, string ];
			await hooks.groupLinkedRoutes!( [ early ] );
			now += 10 * TEMPLATE_GROUPING_LIMITS.timeBudgetMs; // Pages render; nothing is grouped.
			await hooks.groupLinkedRoutes!( [ late ] );
			await hooks.groupLinkedRoutes!( [ spent ] );
			expect( [ early, late, spent ].map( url => hooks.templateSample!( url ) ) ).toEqual( [ undefined, undefined, TEMPLATE_SAMPLE_OMISSION.ungrouped ] );
		} finally {
			clock.mockRestore();
		}
	} );
} );
