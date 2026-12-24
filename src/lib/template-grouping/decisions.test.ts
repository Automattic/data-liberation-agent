import { describe, expect, it } from 'vitest';
import { interactionReportMismatch } from '../interaction-projection.js';
import { selectRouteBudget } from '../route-budget.js';
import { normalizedUrl } from '../url/route-key.js';
import type { InteractionStatesReport } from '../screenshot/interaction-capture.js';
import {
	catalogRouteReserves, clusterRepresentative, decide, deferralConcurrency, fallbackDesktopVariant, feedCohort, feedPostSamples, frontierGroupingLimits, frontierRoundLimits,
	frontierRouteAllowance, heldCaptureRoutes, HTTP_FALLBACK_BUDGET_MS, postCaptureFrontierBounds, maxDerivedMembers, progressiveOrder, rankTemplateClusterRoutes, runtimeRenderBudgetMs,
	TEMPLATE_CLUSTER_LIMITS, TEMPLATE_DECISION_TABLE, TEMPLATE_DEFERRAL_LIMITS, TEMPLATE_GROUPING_LIMITS, templateClusterUnits, templateGroupingLimits,
	templateRepresentatives, templateSelectionCoverage, templateVerificationMember, type DecisionRule,
} from './decisions.js';

/*
 * One row per distinct behaviour of the decision table: `rule` is the row that
 * must decide, `outcome` its verdict. Rows tagged with a follow-up protect
 * that follow-up's invariant. A coverage check below fails when a table row
 * has no case.
 */
const T = TEMPLATE_DECISION_TABLE;
type Row = { stage: string; name: string; rules: readonly DecisionRule< never, unknown >[]; facts: unknown; rule: string; outcome: unknown };
const row = < F, O >( stage: string, name: string, rules: readonly DecisionRule< F, O >[], facts: F, rule: string, outcome: O ): Row =>
	( { stage, name, rules: rules as unknown as Row['rules'], facts, rule, outcome } );

const fetchFacts = {
	stopped: false, deadlinePassed: false, bytesSpent: 0, maxTotalBytes: 10,
	completedFetches: 0, completedFingerprints: 0, minFetchesBeforeYieldCheck: 500, minFingerprintShare: 0.05,
};
const lowYield = { ...fetchFacts, completedFetches: 500, completedFingerprints: 24 };
const fetchErrorFacts = { stoppedBeforeStart: false, deadlinePassed: false, tooLarge: false };
const response = { status: 200, contentType: 'text/html; charset=utf-8', notDocument: false, drifted: false, fragment: false };
const frontier = { candidates: 4, round: 0, now: 0, deadline: 10, requiresCluster: false, hasCluster: false };
const check = { size: 4, started: false, verifier: 'https://a.example/b', representativeCaptured: true, verifierCaptured: true };
const stage = { blockedClient: false, acquisition: true, escalations: 0, sharedPass: false, derivationRan: true, acquireBrowserOmissions: false };

// #2245: a projected report whose panels differ from the capture only in byte
// counts (capture numbering) still matches, so the cluster defers.
const panelReport = ( htmlBytes: number ): InteractionStatesReport => ( {
	schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: 'https://a.example/post', viewport: { width: 1440, height: 900 }, capturedAt: '',
	states: [ { status: 'captured', trigger: { selector: '#more', tag: 'button', id: 'more', ariaHaspopup: 'menu', label: 'More', dataBindings: {} },
		dialog: { selector: '[data-lib-interaction-dialog="captured"]', tag: 'div', ariaModal: false, html: '<div role="menu">Share</div>', htmlBytes, htmlTruncated: false } } ],
} as InteractionStatesReport );
const byteOnlyMismatch = interactionReportMismatch( panelReport( 128 ), panelReport( 157 ) );

const ROWS: Row[] = [
	// Grouping: one route's fetch and response.
	row( 'grouping', 'no fetch starts after a throttle', T.grouping.routeFetch, { ...lowYield, stopped: true }, 'fetch-throttled', 'throttled' ),
	row( 'grouping', 'no fetch starts past the pass deadline', T.grouping.routeFetch, { ...lowYield, deadlinePassed: true }, 'fetch-deadline', 'time_budget' ),
	row( 'grouping', 'no fetch starts past the byte budget', T.grouping.routeFetch, { ...lowYield, bytesSpent: 10 }, 'fetch-bytes', 'byte_budget' ),
	row( 'grouping', 'low yield stops fetches at the sample minimum', T.grouping.routeFetch, lowYield, 'fetch-low-yield', 'low_yield' ),
	row( 'grouping', 'low yield cannot stop fetches before the sample minimum', T.grouping.routeFetch, { ...lowYield, completedFetches: 499 }, 'fetch-start', 'fetch' ),
	row( 'grouping', 'yield exactly at the threshold still admits fetches', T.grouping.routeFetch, { ...lowYield, completedFingerprints: 25 }, 'fetch-start', 'fetch' ),
	row( 'grouping', 'a queued fetch cancelled on throttle stays unfingerprinted', T.grouping.routeFetchError, { ...fetchErrorFacts, stoppedBeforeStart: true }, 'error-throttled', 'throttled' ),
	row( 'grouping', 'a fetch aborted by the deadline is a time-budget miss', T.grouping.routeFetchError, { ...fetchErrorFacts, deadlinePassed: true, tooLarge: true }, 'error-deadline', 'time_budget' ),
	row( 'grouping', 'an oversized document is too large', T.grouping.routeFetchError, { ...fetchErrorFacts, tooLarge: true }, 'error-too-large', 'too_large' ),
	row( 'grouping', 'any other fetch error fails the route', T.grouping.routeFetchError, fetchErrorFacts, 'error-fetch', 'fetch_failed' ),
	row( 'grouping', 'a non-2xx response is not fingerprinted', T.grouping.routeResponse, { ...response, status: 404 }, 'response-status', 'http_status' ),
	row( 'grouping', 'a response with no page is not a document', T.grouping.routeResponse, { ...response, contentType: '', notDocument: true }, 'response-not-document', 'not_document' ),
	row( 'grouping', 'an XHTML page is not fingerprinted', T.grouping.routeResponse, { ...response, contentType: 'application/xhtml+xml' }, 'response-not-html', 'not_html' ),
	row( 'grouping', 'a markup body with no content type is not fingerprinted', T.grouping.routeResponse, { ...response, contentType: '' }, 'response-not-html', 'not_html' ),
	row( 'grouping', 'a response for another route is not fingerprinted', T.grouping.routeResponse, { ...response, drifted: true }, 'response-redirected', 'redirected' ),
	row( 'grouping', 'a piece of a page is not fingerprinted', T.grouping.routeResponse, { ...response, fragment: true }, 'response-fragment', 'html_fragment' ),
	row( 'grouping', 'a 2xx HTML response for the route is fingerprinted', T.grouping.routeResponse, response, 'response-fingerprint', 'fingerprint' ),
	row( 'grouping', 'a 404 response proves the route absent at the source', T.grouping.unfingerprintedRoute, { reason: 'http_status', httpStatus: 404 }, 'route-absent', 'absent' ),
	row( 'grouping', 'a 410 response proves the route absent at the source', T.grouping.unfingerprintedRoute, { reason: 'http_status', httpStatus: 410 }, 'route-absent', 'absent' ),
	row( 'grouping', 'a response with no page proves the route a file', T.grouping.unfingerprintedRoute, { reason: 'not_document' }, 'route-not-document', 'not_document' ),
	row( 'grouping', 'a piece of a page proves the route no page', T.grouping.unfingerprintedRoute, { reason: 'html_fragment' }, 'route-not-document', 'not_document' ),
	row( 'grouping', 'a page that is not text/html keeps the browser path', T.grouping.unfingerprintedRoute, { reason: 'not_html' }, 'route-browser', 'browser' ),
	row( 'grouping', 'a 5xx response keeps the browser path', T.grouping.unfingerprintedRoute, { reason: 'http_status', httpStatus: 503 }, 'route-browser', 'browser' ),
	row( 'grouping', 'a 429 response keeps the browser path', T.grouping.unfingerprintedRoute, { reason: 'http_status', httpStatus: 429 }, 'route-browser', 'browser' ),
	row( 'grouping', 'a failed or throttled fetch keeps the browser path', T.grouping.unfingerprintedRoute, { reason: 'fetch_failed' }, 'route-browser', 'browser' ),
	// Grouping: late frontier passes, in the browser pass and after it.
	row( 'grouping', 'no frontier pass without candidates', T.grouping.frontierRound, { ...frontier, candidates: 0 }, 'frontier-no-candidates', 'stop' ),
	row( 'grouping', 'at most three frontier passes', T.grouping.frontierRound, { ...frontier, round: 3 }, 'frontier-rounds', 'stop' ),
	row( 'grouping', 'an uncapped post-capture frontier keeps extending', T.grouping.frontierRound, { ...frontier, round: 3, maxRounds: Number.POSITIVE_INFINITY, requiresCluster: true, hasCluster: true }, 'frontier-extend', 'extend' ),
	row( 'grouping', 'no frontier pass past its deadline', T.grouping.frontierRound, { ...frontier, now: 10 }, 'frontier-deadline', 'stop' ),
	row( 'grouping', 'post-capture frontier passes need a multi-member group', T.grouping.frontierRound, { ...frontier, requiresCluster: true }, 'frontier-no-cluster', 'stop' ),
	row( 'grouping', 'a bounded frontier pass extends the groups', T.grouping.frontierRound, { ...frontier, requiresCluster: true, hasCluster: true }, 'frontier-extend', 'extend' ),
	// Deferral: when a cluster's in-pass check starts.
	row( 'deferral', 'a singleton never starts a check', T.deferral.clusterCheck, { ...check, size: 1 }, 'check-singleton', 'skip' ),
	row( 'deferral', 'a check starts once per cluster', T.deferral.clusterCheck, { ...check, started: true }, 'check-started', 'skip' ),
	row( 'deferral', 'a cluster without a query-free verifier waits', T.deferral.clusterCheck, { ...check, verifier: undefined }, 'check-no-verifier', 'wait' ),
	row( 'deferral', '#2183: the check waits for the ranked verifier, not any captured member', T.deferral.clusterCheck, { ...check, verifierCaptured: false }, 'check-seeds-uncaptured', 'wait' ),
	row( 'deferral', '#2183: both ranked seeds on disk start the check', T.deferral.clusterCheck, check, 'check-start', 'start' ),
	row( 'deferral', 'a captured route is never pending', T.deferral.memberPending, { captured: true, unsettledTailMember: true }, 'pending-captured', false ),
	row( 'deferral', 'a tail member waits for its cluster check', T.deferral.memberPending, { captured: false, unsettledTailMember: true }, 'pending-tail', true ),
	row( 'deferral', 'seeds and unclustered routes never wait', T.deferral.memberPending, { captured: false, unsettledTailMember: false }, 'pending-none', false ),
	// Deferral: the cluster verdict.
	row( 'deferral', '#2243: an unverified cluster keeps browser capture', T.deferral.verdict, { rewritesMedia: false }, 'verdict-unverified', 'browser' ),
	row( 'deferral', '#2243: rendered verification with interactive seeds keeps prefetching light renders', T.deferral.verdict, { verifiedFrom: 'rendered', interactionMismatch: 'states: 1 projected, 2 captured', rewritesMedia: false }, 'verdict-interactions-prefetch', 'browser-prefetch-renders' ),
	row( 'deferral', '#2243: runtime media rewrites prefetch renders after an interaction mismatch', T.deferral.verdict, { verifiedFrom: 'server', interactionMismatch: 'states', rewritesMedia: true }, 'verdict-interactions-prefetch', 'browser-prefetch-renders' ),
	row( 'deferral', '#2241: projected interactions that do not reproduce the verifier keep browser capture', T.deferral.verdict, { verifiedFrom: 'server', interactionMismatch: 'states', rewritesMedia: false }, 'verdict-interactions', 'browser' ),
	row( 'deferral', '#2245: panel byte counts alone do not block deferral', T.deferral.verdict, { verifiedFrom: 'server', interactionMismatch: byteOnlyMismatch, rewritesMedia: false }, 'verdict-defer', 'defer-members' ),
	// Deferral: one pending member of a verified cluster.
	row( 'deferral', 'an unavailable member document keeps browser capture', T.deferral.member, { document: 'unavailable' }, 'member-unavailable', 'browser' ),
	row( 'deferral', '#2246: a member failing the shared derivation contract keeps browser capture', T.deferral.member, { document: 'available', desktopDerives: false }, 'member-desktop-gate', 'browser' ),
	row( 'deferral', '#2246: every captured profile must derive before a member is deferred', T.deferral.member, { document: 'available', desktopDerives: true, profilesDerive: false }, 'member-profile-gate', 'browser' ),
	row( 'deferral', 'a member whose every document derives is deferred', T.deferral.member, { document: 'available', desktopDerives: true, profilesDerive: true }, 'member-defer', 'defer' ),
	row( 'deferral', 'a member with checks outstanding continues', T.deferral.member, { document: 'available', desktopDerives: true }, 'member-continue', 'continue' ),
	row( 'deferral', '#2183: light renders yield to the browser pass while the source is throttled', T.deferral.lightRender, { throttled: true, closing: true, deadlinePassed: true }, 'render-throttled', 'source throttled; light renders yield to the browser pass' ),
	row( 'deferral', 'no light render starts after close or the deadline', T.deferral.lightRender, { throttled: false, closing: false, deadlinePassed: true }, 'render-budget', 'light render budget exhausted' ),
	row( 'deferral', 'a light render starts inside its budget', T.deferral.lightRender, { throttled: false, closing: false, deadlinePassed: false }, 'render-start', 'render' ),
	// Post-capture derivation.
	row( 'derivation', 'a cluster without a captured verifier escalates', T.derivation.clusterVerification, { verificationCaptured: false, server: { equal: true, failing: [] } }, 'verify-missing', { escalate: 'cluster_verification_missing' } ),
	row( 'derivation', 'a server-document derivation equal to the capture verifies', T.derivation.clusterVerification, { verificationCaptured: true, server: { equal: true, failing: [] } }, 'verify-server', { verified: 'server' } ),
	row( 'derivation', '#2243: light renders verify a runtime-rewritten cluster', T.derivation.clusterVerification, { verificationCaptured: true, server: { gate: 'slot_anchor_unmapped' }, renderedEqual: true }, 'verify-rendered', { verified: 'rendered' } ),
	row( 'derivation', 'a gated verifier escalates with its gate', T.derivation.clusterVerification, { verificationCaptured: true, server: { gate: 'slot_anchor_unmapped' } }, 'verify-gate', { escalate: 'gate' } ),
	row( 'derivation', 'a derived-vs-real mismatch escalates the cluster', T.derivation.clusterVerification, { verificationCaptured: true, server: { equal: false, failing: [ 'text' ] } }, 'verify-mismatch', { escalate: 'cluster_verification_mismatch' } ),
	row( 'derivation', '#2241: a verified projection carries every observed state to derived members', T.derivation.memberInteractions, { projectionVerified: true }, 'interactions-projected', 'projected' ),
	row( 'derivation', '#2162: otherwise derived members keep the representative\'s site-chrome dropdowns', T.derivation.memberInteractions, { projectionVerified: false }, 'interactions-chrome', 'site-chrome' ),
	// HTTP fallback.
	row( 'fallback', 'a blocked client never runs the fallback', T.fallback.stage, { ...stage, blockedClient: true, escalations: 3 }, 'stage-blocked', 'skip' ),
	row( 'fallback', 'no acquisition profile, no fallback', T.fallback.stage, { ...stage, acquisition: false, escalations: 3 }, 'stage-no-profile', 'skip' ),
	row( 'fallback', 'derivation runs the fallback for escalations', T.fallback.stage, { ...stage, escalations: 3 }, 'stage-derivation', 'run' ),
	row( 'fallback', 'derivation runs the shared pass for budget omissions too', T.fallback.stage, { ...stage, sharedPass: true }, 'stage-derivation', 'run' ),
	row( 'fallback', 'without derivation eligible browser-budget omissions are still acquired', T.fallback.stage, { ...stage, derivationRan: false, sharedPass: true, acquireBrowserOmissions: true }, 'stage-budget-only', 'run-budget-omissions' ),
	row( 'fallback', 'nothing escalated and no budget: no fallback', T.fallback.stage, stage, 'stage-nothing', 'skip' ),
	row( 'fallback', 'navigation targets are acquired first', T.fallback.priority, { navigationTarget: true, budgetOmission: true, clusterMember: false }, 'priority-navigation', 0 ),
	row( 'fallback', 'budget-omitted templates precede cluster members', T.fallback.priority, { navigationTarget: false, budgetOmission: true, clusterMember: false }, 'priority-budget-singleton', 1 ),
	row( 'fallback', 'cluster members and escalations come last', T.fallback.priority, { navigationTarget: false, budgetOmission: true, clusterMember: true }, 'priority-member', 2 ),
	row( 'fallback', 'an acquired member keyed by a runtime mount gets a bounded render', T.fallback.runtimeRender, { gate: 'runtime_mount_member_keyed', acquired: true }, 'runtime-render', true ),
	row( 'fallback', 'other members ship their HTTP document', T.fallback.runtimeRender, { gate: 'runtime_mount_member_keyed', acquired: false }, 'runtime-http', false ),
];

describe( 'template decision table', () => {
	it.each( ROWS )( '$stage: $name', ( { rules, facts, rule, outcome } ) => {
		expect( decide( rules, facts as never ) ).toEqual( { rule, outcome } );
	} );

	it( 'has a case for every row and a default row in every rule list', () => {
		const tested = new Set( ROWS.map( row => row.rule ) );
		for ( const stage of Object.values( T ) ) {
			for ( const rules of Object.values( stage ) as DecisionRule< never, unknown >[][] ) {
				for ( const rule of rules ) expect( tested, rule.id ).toContain( rule.id );
				expect( rules.at( -1 )!.when( {} as never ) ).toBe( true );
			}
		}
		const protectedBy = new Set( Object.values( T ).flatMap( stage => Object.values( stage ).flat() as DecisionRule< never, unknown >[] ).map( rule => rule.protects ).filter( Boolean ) );
		expect( [ ...protectedBy ].sort() ).toEqual( [ '#2162', '#2183', '#2241', '#2243', '#2245', '#2246', '#2531', '#2598' ] );
	} );
} );

const url = ( path: string ) => `https://example.com${ path }`;

describe( 'template grouping functions', () => {
	it.each( [
		{ name: 'every prefix of the fetch order is an even spread', run: () => progressiveOrder( 9 ), expected: [ 0, 4, 2, 6, 1, 3, 5, 7, 8 ] },
		{ name: 'a one-route inventory fetches the entrypoint', run: () => progressiveOrder( 1 ), expected: [ 0 ] },
		{ name: 'an empty inventory fetches nothing', run: () => progressiveOrder( 0 ), expected: [] },
		{ name: 'every index is fetched once', run: () => [ ...progressiveOrder( 1000 ) ].sort( ( a, b ) => a - b ), expected: Array.from( { length: 1000 }, ( _, index ) => index ) },
		{ name: 'default grouping time without a capture budget', run: () => templateGroupingLimits( { wholeInventory: false } ), expected: { timeBudgetMs: 120_000 } },
		{ name: 'a tenth of a capture budget', run: () => templateGroupingLimits( { wholeInventory: false, timeBudgetMs: 600_000 } ), expected: { timeBudgetMs: 60_000 } },
		{ name: 'never over the default pass time', run: () => templateGroupingLimits( { wholeInventory: false, timeBudgetMs: 7_200_000 } ), expected: { timeBudgetMs: 120_000 } },
		{ name: 'whole inventory without a capture budget', run: () => templateGroupingLimits( { wholeInventory: true } ), expected: { maxRoutes: 'all', timeBudgetMs: 120_000 } },
		{ name: 'whole inventory spends up to a quarter of the budget', run: () => templateGroupingLimits( { wholeInventory: true, timeBudgetMs: 7_200_000 } ), expected: { maxRoutes: 'all', timeBudgetMs: 1_800_000 } },
		{ name: 'frontier passes never take whole-inventory limits', run: () => frontierGroupingLimits( 600_000 ), expected: { ...TEMPLATE_GROUPING_LIMITS, timeBudgetMs: 60_000 } },
		{ name: 'only routeLimit all lifts the post-capture round and route caps', run: () => [ postCaptureFrontierBounds( TEMPLATE_GROUPING_LIMITS, true ), postCaptureFrontierBounds( TEMPLATE_GROUPING_LIMITS, false ) ], expected: [ { maxRounds: Number.POSITIVE_INFINITY, maxRoutes: Number.POSITIVE_INFINITY }, { maxRounds: 3, maxRoutes: 1000 } ] },
		{ name: 'frontier passes fingerprint a bounded number of routes', run: () => [ frontierRouteAllowance( { ...TEMPLATE_GROUPING_LIMITS, maxRoutes: 'all' } ), frontierRouteAllowance( TEMPLATE_GROUPING_LIMITS ) ], expected: [ 1000, 1000 ] },
		{ name: 'one frontier pass spends a third of the bytes and the time left', run: () => frontierRoundLimits( TEMPLATE_GROUPING_LIMITS, 7, 5_000, 1_000 ), expected: { ...TEMPLATE_GROUPING_LIMITS, maxRoutes: 7, maxTotalBytes: Math.floor( TEMPLATE_GROUPING_LIMITS.maxTotalBytes / 3 ), timeBudgetMs: 4_000 } },
		{ name: 'feed samples spread across the archive', run: () => feedPostSamples( Array.from( { length: 11 }, ( _, index ) => `p${ index }` ) ), expected: [ 'p0', 'p2', 'p4', 'p6', 'p8', 'p10' ] },
		{ name: 'the feed cohort is the group holding most samples', run: () => feedCohort( [ { id: 'a', members: [ 'p0', 'x' ] }, { id: 'b', members: [ 'p2', 'p4', 'p6' ] } ], [ 'p0', 'p2', 'p4', 'p6' ] )?.id, expected: 'b' },
		{ name: 'one sample decides no cohort', run: () => feedCohort( [ { id: 'a', members: [ 'p0' ] } ], [ 'p0' ] ), expected: undefined },
		{ name: 'larger groups are preferred representatives', run: () => templateRepresentatives( { groups: [ { size: 1, representative: 'a' }, { size: 3, representative: 'b' }, { size: 3, representative: 'c' } ] } ), expected: [ 'b', 'c', 'a' ] },
		{ name: 'selection coverage names omitted groups', run: () => templateSelectionCoverage( { groups: [ { id: 't1', members: [ 'a' ] }, { id: 't2', members: [ 'b' ] } ] }, [ 'a' ], 'template-coverage', 5 ), expected: { mode: 'template-coverage', limit: 5, selected: 1, groupsRepresented: 1, groupsOmitted: [ 't2' ] } },
		{ name: 'held routes: documents, plus redirects and aliases whose target is held (#2464)', run: () => heldCaptureRoutes( {
			[ url( '/' ) ]: { redirectedTo: url( '/products' ) }, [ url( '/products' ) ]: { html: 'p.html' }, [ url( '/about' ) ]: { html: 'a.html' },
			[ url( '/gone' ) ]: { redirectedTo: url( '/missing' ) }, [ url( '/failed' ) ]: { redirectedTo: url( '/about' ) }, [ url( '/absent' ) ]: { html: 'x.html', sourceAbsentStatus: 404 },
			[ url( '/away' ) ]: { redirectedTo: 'https://other.example/', externalRedirect: true },
		}, [ { url: url( '/alias' ), canonicalUrl: url( '/' ) }, { url: url( '/orphan' ), canonicalUrl: url( '/never' ) } ], new Set( [ url( '/failed' ) ] ) ), expected: [ url( '/products' ), url( '/about' ), url( '/' ), url( '/alias' ) ] },
		{ name: 'the verifier is the first query-free non-representative member', run: () => templateVerificationMember( [ url( '/a' ), url( '/b?x=1' ), url( '/c' ) ], url( '/a' ) ), expected: url( '/c' ) },
		{ name: 'an ineligible verifier is skipped, never replaced by a query rendition', run: () => templateVerificationMember( [ url( '/a' ), url( '/b?x=1' ), url( '/c' ) ], url( '/a' ), member => member.includes( '?' ) ), expected: undefined },
		{ name: 'a usable representative keeps its role', run: () => clusterRepresentative( { representative: 'r', members: [ 'r', 'b', 'a' ] }, () => true ), expected: 'r' },
		{ name: 'a failed representative is replaced by the first usable member', run: () => clusterRepresentative( { representative: 'r', members: [ 'r', 'c', 'b', 'a' ] }, member => member !== 'r' && member !== 'a' ), expected: 'b' },
		{ name: 'derivation caps members unless the feed has more entries', run: () => [ maxDerivedMembers( 10 ), maxDerivedMembers( 5000 ) ], expected: [ TEMPLATE_CLUSTER_LIMITS.maxDerivedRoutes, 5000 ] },
		{ name: 'rendered clusters derive at light-render concurrency', run: () => [ deferralConcurrency( { rendered: true, rewritesMedia: false, governorConcurrency: 8 } ), deferralConcurrency( { rendered: false, rewritesMedia: true, governorConcurrency: 8 } ), deferralConcurrency( { rendered: false, rewritesMedia: false, governorConcurrency: 8 } ) ], expected: [ TEMPLATE_DEFERRAL_LIMITS.renderConcurrency, TEMPLATE_DEFERRAL_LIMITS.renderConcurrency, 8 ] },
		{ name: 'the runtime render budget scales with a capture budget', run: () => [ runtimeRenderBudgetMs( undefined ), runtimeRenderBudgetMs( 600_000 ), runtimeRenderBudgetMs( 7_200_000 ) ], expected: [ 300_000, 120_000, 300_000 ] },
		{ name: 'the HTTP fallback owns a ten-minute window', run: () => HTTP_FALLBACK_BUDGET_MS, expected: 600_000 },
		{ name: 'the fallback takes the declared desktop variant, or the only one', run: () => [ fallbackDesktopVariant( { exportVariants: { desktop: 'd' }, variants: [ { id: 'd' }, { id: 'm' } ] } ), fallbackDesktopVariant( { variants: [ { id: 'only' } ] } ), fallbackDesktopVariant( { variants: [ { id: 'd' }, { id: 'm' } ] } ) ], expected: [ 'd', 'only', undefined ] },
	] )( '$name', ( { run, expected } ) => {
		expect( run() ).toEqual( expected );
	} );

	describe( 'member-shape units (#1805)', () => {
		const urls = [ 'outlier', 'a1', 'b1', 'a2', 'b2', 'a3', 'b3', 'odd', 'frontier' ].map( slug => `https://shop.example/products/${ slug }` );
		const shapes: Record< string, string > = { outlier: 'many', odd: 'odd', a1: 'a', a2: 'a', a3: 'a', b1: 'b', b2: 'b', b3: 'b' };
		const shapeOf = ( member: string ) => shapes[ member.split( '/' ).pop()! ];
		const group = { id: 't2', key: 'k', representative: urls[ 0 ]!, size: urls.length, members: urls };
		it.each( [
			{ name: 'no declared shape keeps the group', shape: undefined, representative: urls[ 0 ]!, expected: { units: [ group ], unclustered: [] } },
			{ name: 'one shape keeps the group', shape: ( member: string ) => member.includes( 'frontier' ) ? undefined : 'same', representative: urls[ 0 ]!, expected: { units: [ group ], unclustered: [] } },
			{ name: 'several shapes split, largest first, with a representative of each shape', shape: shapeOf, representative: urls[ 0 ]!, expected: { units: [
				{ id: 't2.1', key: 'k', parent: 't2', shape: 'a', representative: urls[ 1 ], size: 3, members: [ urls[ 1 ], urls[ 3 ], urls[ 5 ] ] },
				{ id: 't2.2', key: 'k', parent: 't2', shape: 'b', representative: urls[ 2 ], size: 3, members: [ urls[ 2 ], urls[ 4 ], urls[ 6 ] ] },
			], unclustered: [ urls[ 0 ], urls[ 7 ], urls[ 8 ] ] } },
		] )( '$name', ( { shape, representative, expected } ) => {
			expect( templateClusterUnits( { ...group, representative }, shape ) ).toEqual( expected );
		} );
		it( 'keeps the group representative inside its own shape', () => {
			expect( templateClusterUnits( { ...group, representative: urls[ 5 ]! }, shapeOf ).units[ 0 ]!.representative ).toBe( urls[ 5 ] );
		} );
	} );

	describe( 'catalog route reserves (#2482)', () => {
		// A store as template-coverage selected it: blog, page and news templates
		// outrank the shop by size, and member shapes leave every product unclustered.
		const blog = Array.from( { length: 49 }, ( _, index ) => url( `/blogs/resources/post-${ index }` ) );
		const pages = Array.from( { length: 7 }, ( _, index ) => url( `/pages/policy-${ index }` ) );
		const news = Array.from( { length: 7 }, ( _, index ) => url( `/blogs/news/story-${ index }` ) );
		const products = Array.from( { length: 4 }, ( _, index ) => url( `/products/cookie-${ index }` ) );
		const tags = [ url( '/collections/all/gluten-free' ), url( '/collections/all/vegan' ), url( '/collections/all/nut-free' ) ];
		const collections = [ 'crunchy-cookies', 'grahams', 'minis', 'snack-packs', 'holiday' ].map( handle => url( `/collections/${ handle }` ) );
		const inventory = [ url( '/' ), ...tags, ...products, ...pages, ...blog, ...news, ...collections, url( '/cart' ) ];
		const groups = [
			{ size: 1, representative: url( '/' ), members: [ url( '/' ) ] },
			{ size: 49, representative: blog[ 0 ]!, members: blog },
			{ size: 7, representative: pages[ 0 ]!, members: pages },
			{ size: 7, representative: news[ 0 ]!, members: news },
			{ size: 3, representative: tags[ 0 ]!, members: tags },
			...products.map( product => ( { size: 1, representative: product, members: [ product ] } ) ),
			{ size: 2, representative: collections[ 0 ]!, members: collections.slice( 0, 2 ) },
		];
		const termName = ( route: string ) => /\/collections\/(?!all\/?$)/.test( new URL( route ).pathname ) ? new URL( route ).pathname : undefined;
		const budget = ( catalog?: Parameters< typeof catalogRouteReserves >[ 4 ] ) =>
			selectRouteBudget( inventory, 8, rankTemplateClusterRoutes( inventory, url( '/' ), groups, new Set(), termName, catalog ) ).selected;
		const isProduct = ( route: string ) => route.includes( '/products/' );
		const isCollection = ( route: string ) => /^\/collections\/[^/]+$/.test( new URL( route ).pathname );

		it( 'group size alone spends a small budget without a product or collection page', () => {
			expect( budget().some( isProduct ) ).toBe( false );
			expect( budget().some( isCollection ) ).toBe( false );
		} );
		it( 'reserves a product and a collection page before group size fills the budget', () => {
			const selected = budget( { products, termName } );
			expect( selected.slice( 0, 3 ) ).toEqual( [ url( '/' ), products[ 0 ], collections[ 0 ] ] );
			expect( selected ).toHaveLength( 8 );
			expect( selected ).toContain( blog[ 0 ] );
		} );
		it.each( [
			{ name: 'nothing without product routes', catalog: { products: [ url( '/elsewhere' ) ], termName }, expected: [] },
			{ name: 'the product representing the largest unit', catalog: { products, termName }, groups: [ { size: 3, representative: products[ 2 ]! } ], expected: [ products[ 2 ], collections[ 0 ] ] },
			{ name: 'a declared category over term archives', catalog: { products, termName, listings: [ url( '/category/biscuits' ) ] }, routes: [ ...inventory, url( '/category/biscuits' ) ], expected: [ products[ 0 ], url( '/category/biscuits' ) ] },
			{ name: 'a navigation-linked listing first', catalog: { products, termName }, navigation: [ tags[ 1 ]! ], expected: [ products[ 0 ], tags[ 1 ] ] },
			{ name: 'then the shallowest listing', catalog: { products, termName }, groups: [ { size: 3, representative: tags[ 2 ]! } ], expected: [ products[ 0 ], collections[ 0 ] ] },
			{ name: 'then the listing representing the largest unit', catalog: { products, termName }, groups: [ { size: 3, representative: collections[ 3 ]! } ], expected: [ products[ 0 ], collections[ 3 ] ] },
			{ name: 'the declared cart when in inventory', catalog: { products, termName, cart: url( '/cart' ) }, expected: [ products[ 0 ], collections[ 0 ], url( '/cart' ) ] },
		] )( 'reserves $name', ( { catalog, groups: unitGroups, routes, navigation, expected } ) => {
			expect( catalogRouteReserves( routes ?? inventory, url( '/' ), unitGroups ?? groups, new Set( ( navigation ?? [] ).map( normalizedUrl ) ), catalog ) ).toEqual( expected );
		} );
	} );

	it.each( [ 'initial inventory', 'rendered navigation' ] )( 'ranks cluster admission tiers for %s', phase => {
		const members = Array.from( { length: 400 }, ( _, index ) => url( `/post/${ String( index ).padStart( 3, '0' ) }` ) );
		const groups = [
			{ size: 2, representative: url( '/small/rep' ), members: [ url( '/small/rep' ), url( '/small/verify' ) ] },
			{ size: 400, representative: members[ 0 ]!, members },
			{ size: 1, representative: url( '/about' ), members: [ url( '/about' ) ] },
			{ size: 1, representative: url( '/form' ), members: [ url( '/form' ) ] },
			{ size: 2, representative: url( '/tag/seed' ), members: [ url( '/tag/seed' ), url( '/category/verify' ) ] },
		];
		const expected = [
			'/',
			// The cluster's seeds stand for all of it, its navigation members included.
			'/post/000', '/post/001',
			'/about', '/contact', '/blog/tag/nav', '/blog/category/nav', '/custom-archive',
			'/post/002', '/post/003',
			'/form', '/small/rep', '/small/verify', '/tag/seed', '/category/verify',
			'/other', '/tag/other', '/post/004',
		].map( url );
		const navigation = new Set( [ '/about', '/contact', '/blog/tag/nav', '/blog/category/nav', '/custom-archive', '/post/002', '/post/003' ].map( url ) );
		// Scramble tiers while retaining inventory order within each tier.
		const inventory = [
			'/tag/other', '/blog/tag/nav', '/blog/category/nav', '/custom-archive', '/tag/seed', '/category/verify',
			'/other', '/post/004', '/about', '/contact', '/form', '/post/002', '/post/003',
			'/small/rep', '/small/verify', '/post/001', '/post/000', '/',
		].map( url );
		const pending = phase === 'rendered navigation' ? inventory.filter( route => route !== url( '/' ) ) : inventory;
		const original = [ ...pending ];
		expect( rankTemplateClusterRoutes( pending, url( '/' ), groups, navigation, route => route === url( '/custom-archive' ) ? '' : undefined ) )
			.toEqual( phase === 'rendered navigation' ? expected.slice( 1 ) : expected );
		expect( pending ).toEqual( original );
	} );
} );
