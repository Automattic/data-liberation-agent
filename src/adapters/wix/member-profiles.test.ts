import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { expect, it, vi } from 'vitest';
import { captureRunConfig } from '../../lib/capture/config.js';
import { CaptureProgressClock } from '../../lib/capture/progress.js';
import type { EntrySource } from '../../lib/capture/entry-source.js';
import { linkedRouteHooks } from '../../lib/capture/linked-routes.js';
import { discoverRoutes, selectRoutes } from '../../lib/capture/route-plan.js';
import { exportWebsiteCapture } from '../../lib/capture-export.js';
import { missingRoutes } from '../../lib/capture-usability.js';
import { checkFidelity } from '../../lib/fidelity/check.js';
import { createReferenceCollector } from '../../lib/fidelity/reference.js';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../../lib/source-request-governor.js';
import { wixAdapter } from './index.js';

vi.mock( '../../lib/media-fetch/safe-fetch.js', async importOriginal => ( {
	...await importOriginal< typeof import('../../lib/media-fetch/safe-fetch.js') >(), safeFetch: vi.fn(),
} ) );

const home = 'https://fixture.test/';
const profile = `${ home }profile/sage/profile`;
const replies = `${ home }profile/sage/replies`;
const reactions = `${ home }profile/sage/reactions`;
const linkedTab = `${ home }profile/sage/bookmarks?disableScrollToTop=true`;
const authored = `${ home }profile/editorial/`;
const entryHtml = '<!doctype html><main><h1>Botany notebook</h1></main>';
const generated = `<!doctype html><script type="application/json" id="wix-warmup-data">${ JSON.stringify( {
	appsWarmupData: { '14ce28f7-7eb0-3745-22f8-074b0e2401fb': { initialData: { viewedMember: { uid: 'fixture-member', slug: 'sage' } } } },
} ) }</script><main></main>`;

it( 'uses app data to omit inventory and late-linked profile views without spending a route slot', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'member-inventory-' ) );
	const source: EntrySource = {
		sourceUrl: home, entryHtml, scopeDiagnostics: [], detection: { platform: 'wix', confidence: 'high', signals: [] },
		adapter: { ...wixAdapter, discover: async () => ( { urls: [ profile, replies, authored ].map( url => ( { url } ) ) } ) },
	};
	const pages = new Map( [
		[ profile, generated ], [ replies, generated ], [ linkedTab, generated ],
		[ reactions, `${ generated }<nav><a href="${ linkedTab }">Another tab</a><a href="${ authored }">Editorial</a></nav>` ],
	] );
	const fetch = vi.mocked( safeFetch ).mockImplementation( async url => ( {
		finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( pages.get( url ) ?? entryHtml ),
	} ) );
	try {
		const config = await captureRunConfig( { url: home, outputDir, routeLimit: 2 } );
		const governors = new SourceRequestGovernors();
		const inventory = await discoverRoutes( config.routes, source, governors, new CaptureProgressClock( config.startedAt ) );
		expect( inventory.inventoryUrls ).toEqual( [ home, authored ] );
		const plan = await selectRoutes( config.routes, source, inventory, governors );
		expect( plan.urls ).toEqual( [ home, authored ] );
		const hooks = linkedRouteHooks( config.browser, source, plan, governors );
		expect( await hooks.filterLinkedRouteOmissions?.( [ profile, reactions, `${ home }garden` ] ) ).toEqual( [ `${ home }garden` ] );
		expect( plan.discoveryDiagnostics ).toEqual( [ profile, replies, reactions, linkedTab ].map( url => ( {
			code: 'route_omitted_platform_page', url, reason: 'Wix Members generated profile',
		} ) ) );
		expect( fetch.mock.calls.filter( ( [ url ] ) => url === profile ) ).toHaveLength( 1 );
	} finally {
		fetch.mockReset();
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );

it( 'marks the author name and avatar on a Wix post and card but leaves unrelated links and memberless pages alone', () => {
	const plain = '<main><a href="/profile/editorial">Editorial</a></main>';
	const markup = [ 'post-page-root', 'post-list-item' ].map( hook => `<article data-hook="${ hook }"><a data-hook="profile-link" href="${ profile }" rel="nofollow"><span data-hook="user-name">Sage Reed</span></a><a data-hook="profile-link" href="${ profile }"><img src="portrait.png" alt="Sage Reed"></a></article>` ).join( '' ) + plain;
	const canonicalize = wixAdapter.liberation!.canonicalizeHtml!;
	const output = canonicalize( markup );
	const $ = load( output );
	expect( $( 'a[data-blocks-engine-capture-author-profile="true"]' ) ).toHaveLength( 4 );
	expect( $( 'a[rel="nofollow author"]' ).map( ( _, node ) => $( node ).text() ).get() ).toEqual( [ 'Sage Reed', 'Sage Reed' ] );
	expect( $( 'a[data-blocks-engine-capture-author-profile]:not([rel]) > img[src="portrait.png"][alt="Sage Reed"]' ) ).toHaveLength( 2 );
	expect( $( 'main a' ).attr() ).toEqual( { href: '/profile/editorial' } );
	expect( canonicalize( plain ) ).toBe( plain );
	expect( canonicalize( output ) ).toBe( output );
} );

it( 'exports no stale profile document and accepts the receipted omission in frozen scope', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'member-export-' ) );
	try {
		mkdirSync( join( outputDir, 'screenshots' ) );
		writeFileSync( join( outputDir, 'home.html' ), `${ entryHtml }<a href="${ profile }">Sage Reed</a>` );
		writeFileSync( join( outputDir, 'profile.html' ), generated );
		writeFileSync( join( outputDir, 'phone.html' ), generated );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: {
			[home]: { slug: 'home', html: 'home.html' }, [profile]: { slug: 'profile', html: 'profile.html', mobileHtml: 'phone.html' },
		} } ) );
		const discoveryDiagnostics = [ { code: 'route_omitted_platform_page' as const, url: profile, reason: 'Wix Members generated profile' } ];
		const receiptPath = exportWebsiteCapture( { outputDir, sourceUrl: home, platform: 'wix', failures: [], discoveryDiagnostics, summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0 } } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ home ] );
		expect( receipt.excludedRoutes ).toContain( profile );
		expect( JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors ).toContainEqual( expect.objectContaining( { url: profile, reason: 'target route is a platform-generated page omitted from capture' } ) );
		expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( [] );
		const unrelated = `${ home }profile/missing/`;
		createReferenceCollector( outputDir, home, [ profile, unrelated ] ).finalize( receiptPath );
		const report = await checkFidelity( { directory: outputDir, widths: [ 390 ] } );
		expect( report.pending?.map( row => row.route ) ).toContain( unrelated );
		expect( report.pending?.map( row => row.route ) ).not.toContain( profile );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
