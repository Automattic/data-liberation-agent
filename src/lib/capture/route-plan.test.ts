import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { defaultAdapter } from '../../adapters/default/index.js';
import { ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from '../route-budget.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';
import { TEMPLATE_GROUPING_LIMITS } from '../template-grouping/decisions.js';
import { groupInventoryTemplates } from '../template-grouping/derivation.js';
import { captureRunConfig } from './config.js';
import { selectRoutes } from './route-plan.js';

vi.mock( '../template-grouping/derivation.js', async importOriginal => ( {
	...await importOriginal< typeof import('../template-grouping/derivation.js') >(),
	groupInventoryTemplates: vi.fn(),
} ) );

it( 'samples every template without filling unused browser slots or dropping unknown routes', async () => {
	const sourceUrl = 'https://example.com/';
	const urls = ( ...paths: string[] ) => paths.map( path => sourceUrl + path );
	const inventory = urls( '', 'nav', 'a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'single', 'unknown' );
	const groups = [ urls( 'a1', 'a2', 'a3', 'nav' ), urls( 'b1', 'b2', 'b3' ), urls( 'single' ), urls( '' ) ].map( ( members, index ) => ( {
		id: `group-${ index }`, key: `${ index }`, representative: members[ 0 ]!, members, size: members.length, skeleton: '',
		divergence: { pageStyles: null, stylesheets: '', scripts: '', inlineScripts: false, forms: [], controls: [], embeds: [] },
	} ) );
	vi.mocked( groupInventoryTemplates ).mockResolvedValue( {
		report: {
			schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl, limits: TEMPLATE_GROUPING_LIMITS,
			fingerprint: { version: 1, maxSkeletonDepth: 6 }, throttle: { events: 0 },
			coverage: { routes: 10, fingerprinted: 9, unfingerprinted: 1, groups: 4, singletons: 2 },
			groups,
			unfingerprinted: [ { url: sourceUrl + 'unknown', reason: 'redirected' } ],
		},
	} );
	const outputDir = mkdtempSync( join( tmpdir(), 'dla-template-plan-' ) );
	try {
		const config = await captureRunConfig( { url: sourceUrl, outputDir, routeLimit: 'templates' } );
		const plan = await selectRoutes( config.routes, {
			sourceUrl, adapter: defaultAdapter, entryHtml: '<nav><a href="/nav">Navigation</a></nav>',
			detection: { platform: 'unknown', confidence: 'low', signals: [] }, scopeDiagnostics: [],
		}, {
			inventoryUrls: inventory, prunedInventoryUrls: inventory, aliases: [], contentEntries: [], diagnostics: [],
		}, new SourceRequestGovernors() );
		expect( config.browser.timeBudget ).toBeUndefined();
		expect( groupInventoryTemplates ).toHaveBeenCalledWith( expect.objectContaining( { urls: inventory, wholeInventory: true } ) );
		expect( plan.urls ).toEqual( urls( '', 'nav', 'a1', 'a2', 'b1', 'b2', 'single', 'unknown' ) );
		const omitted = urls( 'a3', 'b3' );
		expect( plan.templateGroups?.selection ).toEqual( { mode: 'templates', groupsRepresented: 4, groupsOmitted: 0, browserOmittedUrls: omitted } );
		expect( plan.discoveryDiagnostics.map( ( { code, url } ) => [ code, url ] ) ).toEqual( omitted.map( url => [ ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, url ] ) );
		expect( plan.provenance.captureOptions.routeLimit ).toBe( 'templates' );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
