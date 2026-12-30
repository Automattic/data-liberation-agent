/**
 * The one template-grouping model. `TEMPLATE_DECISION_TABLE` holds ordered
 * first-match rules for route fingerprinting, frontier passes, in-pass
 * deferral, cluster verification, derived-member interactions and the governed
 * HTTP fallback, plus the pure limits, units, ranking and verifier choice.
 * `fingerprint.ts`, `deferral.ts`, `transplant.ts`, `derivation.ts` and
 * `fallback.ts` gather facts and act on its verdicts. `decisions.test.ts` has
 * one row per table rule, including the #2162/#2183/#2241/#2243/#2245/#2246
 * invariants.
 */
import { dedupeRouteInventory } from '../route-budget.js';
import { SOURCE_DOCUMENT_MAX_BYTES } from '../source-document-policy.js';
import { SOURCE_REQUEST_GOVERNOR_DEFAULTS } from '../source-request-governor.js';
import { normalizedUrl } from '../url/route-key.js';
import type { DiagnosticCode, TemplateGateCode } from '../diagnostics/codes.js';

/**
 * The template-grouping model (#784): how routes become groups, when a
 * cluster's members are deferred from the browser pass, and when escalated
 * members fall back to governed HTTP acquisition.
 *
 * Every verdict the stages take is a row of `TEMPLATE_DECISION_TABLE`: an
 * ordered rule list over typed facts, first match wins. The I/O modules
 * (`fingerprint.ts`, `deferral.ts`, `derivation.ts`, `fallback.ts`) gather
 * facts and act on the outcome; they never decide inline. Cardinality and
 * ordering decisions that are not verdicts (units, ranking, limits) are pure
 * functions below, covered by the same table test.
 */

// ---------------------------------------------------------------------------
// Limits: one place for every bound the stages share.
// ---------------------------------------------------------------------------

/** One governed source document request (grouping, derivation, deferral). */
const MEMBER_REQUEST_TIMEOUT_MS = 15_000;

export const TEMPLATE_GROUPING_LIMITS = {
	/**
	 * Routes fetched at most; a larger inventory is fetched as an even spread.
	 * `'all'` makes every inventory route a candidate (whole-site capture).
	 */
	maxRoutes: 1000 as number | 'all',
	/**
	 * Requests in flight at once. All routes share the entry origin, so this is
	 * a per-origin limit, as in rendered inspection (#746); the source request
	 * governor lowers it after a throttle.
	 */
	concurrency: SOURCE_REQUEST_GOVERNOR_DEFAULTS.concurrency as number,
	requestTimeoutMs: MEMBER_REQUEST_TIMEOUT_MS,
	/** Wall time for the whole pass; routes not fetched by then are left unfingerprinted. */
	timeBudgetMs: 120_000,
	maxDocumentBytes: SOURCE_DOCUMENT_MAX_BYTES,
	/** Response bytes for the whole pass; no new fetch starts past it. */
	maxTotalBytes: 256 * 1024 * 1024,
	/** After this many completed fetches in the progressively spread sample, check its fingerprint yield. */
	minFetchesBeforeYieldCheck: 500,
	/** Do not start another fetch while fewer than this share of completed fetches yielded fingerprints. */
	minFingerprintShare: 0.05,
} as const;

export type TemplateGroupingLimits = { -readonly [ K in keyof typeof TEMPLATE_GROUPING_LIMITS ]: K extends 'maxRoutes' ? number | 'all' : number };

export const TEMPLATE_CLUSTER_LIMITS = {
	/** Members derived at most per cluster; HTTP throughput bounds the rest. */
	maxDerivedRoutes: 2000,
	/** Per-member document fetch timeout, as in template grouping. */
	requestTimeoutMs: MEMBER_REQUEST_TIMEOUT_MS,
	/** Feed posts sampled across the archive to choose the provisional post cohort (#1701). */
	feedCohortSamples: 6,
	/** Late frontier grouping rounds, in the browser pass and after it. */
	frontierRounds: 3,
	/** Route cap of a frontier pass whose limits say `'all'`. */
	frontierRouteCap: 1000,
} as const;

export const TEMPLATE_DEFERRAL_LIMITS = {
	/** One member document fetch, as in template derivation. */
	requestTimeoutMs: MEMBER_REQUEST_TIMEOUT_MS,
	/** One light render: navigation, short settle, bounded hydration, one DOM read. */
	renderMs: 45_000,
	settleMs: 2_000,
	/** Light renders run alongside the browser pass. */
	renderConcurrency: 3,
} as const;

/** Offline measurement of derived pages: optional evidence, so every bound leaves pages as derived. */
export const DERIVED_MEASUREMENT_LIMITS = {
	/** Sidecar bytes written at most: they share the export's total byte budget with pages and media. */
	maxBytes: 64 * 1024 * 1024,
	/** Wall time for the whole stage. */
	budgetMs: 60_000,
	/** One page, all its documents. */
	pageMs: 15_000,
	concurrency: 3,
} as const;

/** HTTP work owns a separate window; browser admission never gates it. */
export const HTTP_FALLBACK_BUDGET_MS = 600_000;

/** Runtime renders: their own budget, bounded concurrency, one browser. */
export const RUNTIME_RENDER_LIMITS = { budgetMs: 300_000, perMemberMs: 15_000, concurrency: 3 };

// ---------------------------------------------------------------------------
// The decision table.
// ---------------------------------------------------------------------------

/** One row: when `when` holds for the facts (and no earlier row matched), `outcome` is the verdict. */
export interface DecisionRule< Facts, Outcome > {
	/** Stable id: receipts, logs and tests name the rule that decided. */
	id: string;
	when: ( facts: Facts ) => boolean;
	outcome: Outcome;
	/** The follow-up whose invariant this row protects. */
	protects?: string;
}

export interface Decision< Outcome > { rule: string; outcome: Outcome }

/** Evaluate an ordered rule list; the last row of every list matches unconditionally. */
export function decide< Facts, Outcome >( rules: readonly DecisionRule< Facts, Outcome >[], facts: Facts ): Decision< Outcome > {
	const rule = rules.find( row => row.when( facts ) );
	// failure-class: programmer
	if ( ! rule ) throw new Error( 'template decision table has no default row' );
	return { rule: rule.id, outcome: rule.outcome };
}

const always = () => true;

/** Why a route has no fingerprint. */
export type UnfingerprintedReason =
	| 'canonical_alias' // server canonical names a surviving inventory route
	| 'image_view' // the document only shows one image of the page that links to it (image-views.ts)
	| 'not_sampled' // over `maxRoutes`
	| 'throttled' // optional fetch never started because grouping encountered source throttling
	| 'time_budget' // the pass ran out of time before or while fetching it, throttle waits included
	| 'byte_budget' // the pass ran out of response bytes before fetching it
	| 'low_yield' // too few completed fetches yielded fingerprints
	| 'http_status' // non-2xx response
	| 'not_document' // response is no page: a non-HTML content type, or none and a body that is not markup
	| 'html_fragment' // response is a piece of a page the site's scripts load, not a page (isHtmlFragment)
	| 'not_html' // response is a page but not text/html (XHTML, or no content type and a markup body)
	| 'redirected' // the response is another route's document
	| 'too_large' // over `maxDocumentBytes`
	| 'fetch_failed'; // network, SSRF or scope refusal, decode error

/** Grouping: may a route's document fetch start? */
export interface RouteFetchFacts {
	stopped: boolean;
	deadlinePassed: boolean;
	bytesSpent: number;
	maxTotalBytes: number;
	completedFetches: number;
	completedFingerprints: number;
	minFetchesBeforeYieldCheck: number;
	minFingerprintShare: number;
}
/** Grouping: a fetch that threw. */
export interface RouteFetchErrorFacts { stoppedBeforeStart: boolean; deadlinePassed: boolean; tooLarge: boolean }
/** Grouping: a fetched response. */
export interface RouteResponseFacts {
	status: number;
	contentType: string;
	/** `nonHtmlDocumentError` found no page in the response (its type, or with none its body). */
	notDocument: boolean;
	/** `isHtmlFragment`, on a site whose entry page is a document. */
	fragment: boolean;
	drifted: boolean;
}

/** Frontier grouping: may another bounded pass fingerprint late candidates? */
export interface FrontierRoundFacts {
	candidates: number;
	round: number;
	now: number;
	deadline: number;
	/** Post-capture rounds extend only multi-member groups; false when the round may admit new groups. */
	requiresCluster: boolean;
	hasCluster: boolean;
	/** Rounds allowed; defaults to `TEMPLATE_CLUSTER_LIMITS.frontierRounds`. */
	maxRounds?: number;
}

/** Deferral: may a cluster's in-pass verification check start? */
export interface ClusterCheckFacts {
	size: number;
	started: boolean;
	/** The ranked verification member (`templateVerificationMember`), if any. */
	verifier?: string;
	representativeCaptured: boolean;
	verifierCaptured: boolean;
}

/** Deferral: does the browser pass hold a member back until its cluster check settles? */
export interface MemberPendingFacts {
	captured: boolean;
	/** The route is a member of an unsettled multi-member cluster and is neither of its seeds. */
	unsettledTailMember: boolean;
}

/** Deferral: the cluster check's verdict once both seeds are on disk. */
export interface DeferralVerdictFacts {
	/** Which slot documents verified the cluster, if any (server first, then light renders). */
	verifiedFrom?: 'server' | 'rendered';
	/** `interactionReportMismatch` of the projected report against the verifier's, if any. */
	interactionMismatch?: string;
	/** The adapter rewrites derived media from a light render. */
	rewritesMedia: boolean;
}

/** Deferral: one pending member of a verified cluster, facts gathered in order. */
export interface MemberDeferralFacts {
	document?: 'available' | 'unavailable';
	/** Desktop derivation under the shared derivation contract. */
	desktopDerives?: boolean;
	/** Every captured non-desktop profile derives too (its own server pair where it has one). */
	profilesDerive?: boolean;
}

/** Deferral: may a light render start? */
export interface LightRenderFacts {
	/** The governor was pacing the source and the wait for an unpaced window ran out (checked only while not closing). */
	throttled: boolean;
	closing: boolean;
	deadlinePassed: boolean;
}

/** Post-capture derivation: the cluster's verification verdict. */
export interface ClusterVerificationFacts {
	verificationCaptured: boolean;
	/** Server-document derivation of the verification member: gate failure, or the comparison result. */
	server?: { gate: TemplateGateCode } | { equal: boolean; failing: string[] };
	/** Light-render pair derivation equal to the real capture. */
	renderedEqual?: boolean;
}

/** Post-capture derivation: how a derived member gets an interaction, by whether the verification member proved that one. */
export interface MemberInteractionFacts { projectionVerified: boolean }

/** Fallback: an escalated or budget-omitted member's acquisition priority. */
export interface FallbackPriorityFacts { navigationTarget: boolean; budgetOmission: boolean; clusterMember: boolean }

/** Fallback: does a member need a bounded runtime render before its HTTP document ships? */
export interface RuntimeRenderFacts { gate: DiagnosticCode; acquired: boolean }

/** Fallback: does the governed HTTP fallback stage run? */
export interface FallbackStageFacts {
	blockedClient: boolean;
	acquisition: boolean;
	escalations: number;
	/** Capture supplied its shared pass for escalations and browser-budget omissions. */
	sharedPass: boolean;
	/** Post-capture derivation ran (and therefore owned the fallback). */
	derivationRan: boolean;
	acquireBrowserOmissions: boolean;
}

export type ClusterVerdict =
	| { verified: 'server' | 'rendered' }
	| { escalate: 'cluster_verification_missing' | 'gate' | 'cluster_verification_mismatch' };

/**
 * The decision table: every verdict of grouping, deferral, derivation and
 * fallback, one ordered rule list each.
 */
export const TEMPLATE_DECISION_TABLE = {
	grouping: {
		routeFetch: [
			{ id: 'fetch-throttled', when: f => f.stopped, outcome: 'throttled' },
			{ id: 'fetch-deadline', when: f => f.deadlinePassed, outcome: 'time_budget' },
			{ id: 'fetch-bytes', when: f => f.bytesSpent >= f.maxTotalBytes, outcome: 'byte_budget' },
			{ id: 'fetch-low-yield', when: f => f.completedFetches >= f.minFetchesBeforeYieldCheck && f.completedFingerprints < f.completedFetches * f.minFingerprintShare, outcome: 'low_yield' },
			{ id: 'fetch-start', when: always, outcome: 'fetch' },
		] as DecisionRule< RouteFetchFacts, 'fetch' | UnfingerprintedReason >[],
		routeFetchError: [
			{ id: 'error-throttled', when: f => f.stoppedBeforeStart, outcome: 'throttled' },
			{ id: 'error-deadline', when: f => f.deadlinePassed, outcome: 'time_budget' },
			{ id: 'error-too-large', when: f => f.tooLarge, outcome: 'too_large' },
			{ id: 'error-fetch', when: always, outcome: 'fetch_failed' },
		] as DecisionRule< RouteFetchErrorFacts, UnfingerprintedReason >[],
		routeResponse: [
			{ id: 'response-status', when: f => f.status < 200 || f.status >= 300, outcome: 'http_status' },
			{ id: 'response-not-document', when: f => f.notDocument, outcome: 'not_document' },
			{ id: 'response-not-html', when: f => ! /^text\/html(?:;|$)/i.test( f.contentType ), outcome: 'not_html' },
			{ id: 'response-redirected', when: f => f.drifted, outcome: 'redirected' },
			{ id: 'response-fragment', when: f => f.fragment, outcome: 'html_fragment' },
			{ id: 'response-fingerprint', when: always, outcome: 'fingerprint' },
		] as DecisionRule< RouteResponseFacts, 'fingerprint' | UnfingerprintedReason >[],
		// A definitive missing status proves the route absent at the source, and a
		// response with no page proves it a file or a fragment, so no browser route starts for
		// either; transient outcomes keep the browser path.
		unfingerprintedRoute: [
			{ id: 'route-absent', when: f => f.reason === 'http_status' && ( f.httpStatus === 404 || f.httpStatus === 410 ), outcome: 'absent', protects: '#2531' },
			{ id: 'route-not-document', when: f => f.reason === 'not_document' || f.reason === 'html_fragment', outcome: 'not_document', protects: '#2598' },
			{ id: 'route-browser', when: always, outcome: 'browser' },
		] as DecisionRule< { reason: UnfingerprintedReason; httpStatus?: number }, 'absent' | 'not_document' | 'browser' >[],
		frontierRound: [
			{ id: 'frontier-no-candidates', when: f => f.candidates === 0, outcome: 'stop' },
			{ id: 'frontier-rounds', when: f => f.round >= ( f.maxRounds ?? TEMPLATE_CLUSTER_LIMITS.frontierRounds ), outcome: 'stop' },
			{ id: 'frontier-deadline', when: f => f.now >= f.deadline, outcome: 'stop' },
			{ id: 'frontier-no-cluster', when: f => f.requiresCluster && ! f.hasCluster, outcome: 'stop' },
			{ id: 'frontier-extend', when: always, outcome: 'extend' },
		] as DecisionRule< FrontierRoundFacts, 'extend' | 'stop' >[],
	},
	deferral: {
		clusterCheck: [
			{ id: 'check-singleton', when: f => f.size < 2, outcome: 'skip' },
			{ id: 'check-started', when: f => f.started, outcome: 'skip' },
			{ id: 'check-no-verifier', when: f => ! f.verifier, outcome: 'wait' },
			// The ranked verifier, never another member: only it is admitted next
			// to the representative, so only it is on disk in time.
			{ id: 'check-seeds-uncaptured', when: f => ! f.representativeCaptured || ! f.verifierCaptured, outcome: 'wait', protects: '#2183' },
			{ id: 'check-start', when: always, outcome: 'start' },
		] as DecisionRule< ClusterCheckFacts, 'skip' | 'wait' | 'start' >[],
		memberPending: [
			{ id: 'pending-captured', when: f => f.captured, outcome: false },
			{ id: 'pending-tail', when: f => f.unsettledTailMember, outcome: true },
			{ id: 'pending-none', when: always, outcome: false },
		] as DecisionRule< MemberPendingFacts, boolean >[],
		verdict: [
			// Interactive seeds never cancel verification: an unverified cluster
			// is one whose documents (server, then rendered) did not derive equal.
			{ id: 'verdict-unverified', when: f => ! f.verifiedFrom, outcome: 'browser', protects: '#2243' },
			{ id: 'verdict-interactions-prefetch', when: f => f.interactionMismatch !== undefined && ( f.verifiedFrom === 'rendered' || f.rewritesMedia ), outcome: 'browser-prefetch-renders', protects: '#2243' },
			{ id: 'verdict-interactions', when: f => f.interactionMismatch !== undefined, outcome: 'browser', protects: '#2241' },
			{ id: 'verdict-defer', when: always, outcome: 'defer-members', protects: '#2245' },
		] as DecisionRule< DeferralVerdictFacts, 'browser' | 'browser-prefetch-renders' | 'defer-members' >[],
		member: [
			{ id: 'member-unavailable', when: f => f.document === 'unavailable', outcome: 'browser' },
			// The same contract post-capture derivation applies (islands,
			// canonicalization, runtime state classes): a deferred member has no
			// browser capture to fall back on.
			{ id: 'member-desktop-gate', when: f => f.desktopDerives === false, outcome: 'browser', protects: '#2246' },
			{ id: 'member-profile-gate', when: f => f.profilesDerive === false, outcome: 'browser', protects: '#2246' },
			{ id: 'member-defer', when: f => f.document === 'available' && f.desktopDerives === true && f.profilesDerive === true, outcome: 'defer' },
			{ id: 'member-continue', when: always, outcome: 'continue' },
		] as DecisionRule< MemberDeferralFacts, 'browser' | 'defer' | 'continue' >[],
		lightRender: [
			{ id: 'render-throttled', when: f => f.throttled, outcome: 'source throttled; light renders yield to the browser pass', protects: '#2183' },
			{ id: 'render-budget', when: f => f.closing || f.deadlinePassed, outcome: 'light render budget exhausted' },
			{ id: 'render-start', when: always, outcome: 'render' },
		] as DecisionRule< LightRenderFacts, string >[],
	},
	derivation: {
		clusterVerification: [
			{ id: 'verify-missing', when: f => ! f.verificationCaptured, outcome: { escalate: 'cluster_verification_missing' } },
			{ id: 'verify-server', when: f => Boolean( f.server && 'equal' in f.server && f.server.equal ), outcome: { verified: 'server' } },
			// A runtime that rewrites server content per member verifies from
			// light renders of both seeds instead (#2183, #2243).
			{ id: 'verify-rendered', when: f => f.renderedEqual === true, outcome: { verified: 'rendered' }, protects: '#2243' },
			{ id: 'verify-gate', when: f => Boolean( f.server && 'gate' in f.server ), outcome: { escalate: 'gate' } },
			{ id: 'verify-mismatch', when: always, outcome: { escalate: 'cluster_verification_mismatch' } },
		] as DecisionRule< ClusterVerificationFacts, ClusterVerdict >[],
		memberInteractions: [
			{ id: 'interactions-projected', when: f => f.projectionVerified, outcome: 'projected', protects: '#2241' },
			{ id: 'interactions-chrome', when: always, outcome: 'site-chrome', protects: '#2162' },
		] as DecisionRule< MemberInteractionFacts, 'projected' | 'site-chrome' >[],
	},
	fallback: {
		stage: [
			{ id: 'stage-blocked', when: f => f.blockedClient, outcome: 'skip' },
			{ id: 'stage-no-profile', when: f => ! f.acquisition, outcome: 'skip' },
			{ id: 'stage-derivation', when: f => f.derivationRan && ( f.escalations > 0 || f.sharedPass ), outcome: 'run' },
			{ id: 'stage-budget-only', when: f => ! f.derivationRan && f.acquireBrowserOmissions, outcome: 'run-budget-omissions' },
			{ id: 'stage-nothing', when: always, outcome: 'skip' },
		] as DecisionRule< FallbackStageFacts, 'skip' | 'run' | 'run-budget-omissions' >[],
		priority: [
			{ id: 'priority-navigation', when: f => f.navigationTarget, outcome: 0 },
			{ id: 'priority-budget-singleton', when: f => f.budgetOmission && ! f.clusterMember, outcome: 1 },
			{ id: 'priority-member', when: always, outcome: 2 },
		] as DecisionRule< FallbackPriorityFacts, number >[],
		runtimeRender: [
			{ id: 'runtime-render', when: f => f.gate === 'runtime_mount_member_keyed' && f.acquired, outcome: true },
			{ id: 'runtime-http', when: always, outcome: false },
		] as DecisionRule< RuntimeRenderFacts, boolean >[],
	},
} as const;

// ---------------------------------------------------------------------------
// Pure grouping functions.
// ---------------------------------------------------------------------------

/** The fields of a template group the model's decisions read. */
export interface GroupShape { id: string; key: string; representative: string; size: number; members: string[] }

/** One derivation unit: a whole template group, or one member-shape sub-cluster of it. */
export interface TemplateClusterUnit extends GroupShape {
	/** Template group id, when this unit is a member-shape sub-cluster of it. */
	parent?: string;
	/** Adapter-declared member shape shared by every member of the sub-cluster. */
	shape?: string;
}

/**
 * Fetch order in which every prefix is an even spread: the entrypoint, then
 * the midpoints of ever smaller intervals of the rest, breadth first. A pass cut short by
 * its time budget still fingerprints routes from across the inventory.
 */
export function progressiveOrder( length: number ): number[] {
	if ( length <= 0 ) return [];
	const order = [ 0 ];
	const intervals: Array< [ number, number ] > = [ [ 1, length - 1 ] ];
	for ( let index = 0; index < intervals.length; index++ ) {
		const [ low, high ] = intervals[ index ]!;
		if ( low > high ) continue;
		const middle = ( low + high ) >> 1;
		order.push( middle );
		intervals.push( [ low, middle - 1 ], [ middle + 1, high ] );
	}
	return order;
}

/**
 * Grouping bounds for a capture. Whole-inventory capture (`routeLimit: 'all'`,
 * or `templateClusters`, which can derive only fingerprinted members) makes
 * every inventory route a candidate and, with a capture time budget,
 * spends up to a quarter of it. Otherwise: the default spread sample, and at
 * most a tenth of a capture time budget, never over the default pass time.
 */
export function templateGroupingLimits( input: { timeBudgetMs?: number; wholeInventory: boolean } ): Partial< TemplateGroupingLimits > {
	if ( input.wholeInventory ) {
		return { maxRoutes: 'all', timeBudgetMs: input.timeBudgetMs === undefined ? TEMPLATE_GROUPING_LIMITS.timeBudgetMs : Math.max( 1, Math.floor( input.timeBudgetMs / 4 ) ) };
	}
	return { timeBudgetMs: input.timeBudgetMs === undefined ? TEMPLATE_GROUPING_LIMITS.timeBudgetMs : Math.min( TEMPLATE_GROUPING_LIMITS.timeBudgetMs, Math.max( 1, Math.floor( input.timeBudgetMs / 10 ) ) ) };
}

/** Bounds of the late frontier passes: never the whole-inventory override. */
export function frontierGroupingLimits( timeBudgetMs: number | undefined ): TemplateGroupingLimits {
	return { ...TEMPLATE_GROUPING_LIMITS, ...templateGroupingLimits( { timeBudgetMs, wholeInventory: false } ) };
}

/** Routes the frontier passes may still fingerprint in total. */
export function frontierRouteAllowance( limits: TemplateGroupingLimits ): number {
	return limits.maxRoutes === 'all' ? TEMPLATE_CLUSTER_LIMITS.frontierRouteCap : limits.maxRoutes;
}

/**
 * Post-capture frontier bounds. An explicit `routeLimit: 'all'` lifts the round
 * count and the route cap: rounds continue until no new linked route remains,
 * bounded by the stage deadline, as linked discovery keeps its own timeout.
 */
export function postCaptureFrontierBounds( limits: TemplateGroupingLimits, allRoutes: boolean ): { maxRounds: number; maxRoutes: number } {
	return allRoutes
		? { maxRounds: Number.POSITIVE_INFINITY, maxRoutes: Number.POSITIVE_INFINITY }
		: { maxRounds: TEMPLATE_CLUSTER_LIMITS.frontierRounds, maxRoutes: frontierRouteAllowance( limits ) };
}

/** One frontier pass's limits: its own candidates, a third of the bytes, the time left. */
export function frontierRoundLimits( limits: TemplateGroupingLimits, candidates: number, deadline: number, now: number ): TemplateGroupingLimits {
	return { ...limits, maxRoutes: candidates, maxTotalBytes: Math.floor( limits.maxTotalBytes / TEMPLATE_CLUSTER_LIMITS.frontierRounds ), timeBudgetMs: Math.max( 1, deadline - now ) };
}

/**
 * Feed posts sampled evenly across the archive (#1701): one recent variant
 * cannot decide the provisional cohort.
 */
export function feedPostSamples( feedUrls: readonly string[] ): string[] {
	const count = Math.min( TEMPLATE_CLUSTER_LIMITS.feedCohortSamples, feedUrls.length );
	return [ ...new Set( Array.from( { length: count }, ( _, i ) => feedUrls[ Math.floor( i * ( feedUrls.length - 1 ) / Math.max( 1, count - 1 ) ) ]! ) ) ];
}

/** The provisional feed cohort: the group holding most (at least two) samples. */
export function feedCohort< G extends { members: string[] } >( groups: readonly G[], samples: readonly string[] ): G | undefined {
	const sampled = ( group: G ) => samples.filter( url => group.members.includes( url ) ).length;
	return samples.length >= 2 ? groups.filter( group => sampled( group ) >= 2 ).sort( ( a, b ) => sampled( b ) - sampled( a ) )[ 0 ] : undefined;
}

/**
 * Partition a template group by adapter-declared member shape (#1805). A
 * group whose shaped members span two or more shapes becomes one unit per
 * shape with at least two members, largest first (then first inventory
 * position); each keeps the group's representative when it has that shape,
 * else its first member in inventory order. Members of a singleton shape, and
 * members without a shape, are `unclustered`: no unit can derive them. A
 * group with at most one shape, or no `shapeOf`, is returned unchanged.
 */
export function templateClusterUnits( group: GroupShape, shapeOf?: ( url: string ) => string | undefined ): { units: TemplateClusterUnit[]; unclustered: string[] } {
	const whole = { units: [ { id: group.id, key: group.key, representative: group.representative, size: group.size, members: group.members } ], unclustered: [] };
	if ( ! shapeOf || group.size < 2 ) return whole;
	const buckets = new Map< string, string[] >();
	for ( const url of group.members ) {
		const shape = shapeOf( url );
		if ( shape !== undefined ) buckets.set( shape, [ ...buckets.get( shape ) ?? [], url ] );
	}
	if ( buckets.size < 2 ) return whole;
	const position = new Map( group.members.map( ( url, index ) => [ url, index ] ) );
	const ordered = [ ...buckets ].sort( ( [ , a ], [ , b ] ) => b.length - a.length || position.get( a[ 0 ]! )! - position.get( b[ 0 ]! )! );
	const units = ordered.filter( ( [ , members ] ) => members.length >= 2 ).map( ( [ shape, members ], index ) => ( {
		id: `${ group.id }.${ index + 1 }`, key: group.key, parent: group.id, shape,
		representative: members.includes( group.representative ) ? group.representative : members[ 0 ]!,
		size: members.length, members,
	} ) );
	const clustered = new Set( units.flatMap( unit => unit.members ) );
	return { units, unclustered: group.members.filter( url => ! clustered.has( url ) ) };
}

/**
 * Every group as the clusters route ranking should seed: shape sub-clusters
 * replace a partitioned group, and its unclustered members stand alone.
 */
export function templateClusterRankingGroups< G extends GroupShape >( groups: readonly G[], shapeOf?: ( url: string ) => string | undefined ): Array< Pick< GroupShape, 'size' | 'representative' | 'members' > > {
	return groups.flatMap( group => {
		const { units, unclustered } = templateClusterUnits( group, shapeOf );
		return [ ...units, ...unclustered.map( url => ( { size: 1, representative: url, members: [ url ] } ) ) ];
	} );
}

/**
 * Representatives in the order the route budget should prefer them: larger
 * groups first (they stand for more routes), then inventory order.
 */
export function templateRepresentatives( report: { groups: readonly Pick< GroupShape, 'size' | 'representative' >[] } ): string[] {
	return report.groups
		.map( ( group, index ) => ( { group, index } ) )
		.sort( ( a, b ) => b.group.size - a.group.size || a.index - b.index )
		.map( ( { group } ) => group.representative );
}

/** Exhaustive over groups, not members. Ungrouped routes still need an ordinary capture. */
export function selectTemplateSample(
	urls: readonly string[],
	groups: readonly Pick< GroupShape, 'representative' | 'members' >[],
	clusters: readonly Pick< GroupShape, 'representative' | 'members' >[],
	navigationTargets: ReadonlySet< string >,
): { selected: string[]; omitted: string[] } {
	const grouped = new Set( groups.flatMap( group => group.members.map( normalizedUrl ) ) );
	const seeds = new Set( groups.map( group => normalizedUrl( group.representative ) ) );
	for ( const cluster of clusters ) {
		seeds.add( normalizedUrl( cluster.representative ) );
		const verifier = templateVerificationMember( cluster.members, cluster.representative );
		if ( verifier ) seeds.add( normalizedUrl( verifier ) );
	}
	const selected: string[] = [];
	const omitted: string[] = [];
	for ( const url of dedupeRouteInventory( urls ) ) {
		const key = normalizedUrl( url );
		( ! selected.length || seeds.has( key ) || navigationTargets.has( key ) || ! grouped.has( key ) ? selected : omitted ).push( url );
	}
	return { selected, omitted };
}

/** Reasons a template sample records with `route_omitted_by_template_sampling`. */
export const TEMPLATE_SAMPLE_OMISSION = {
	member: 'Template group member not selected for browser capture by the template sample',
	ungrouped: 'Linked route was not template-grouped during browser capture; post-capture grouping, derivation or governed HTTP acquisition owns it',
} as const;

/**
 * Browser admission of a linked route under template sampling: the omission
 * reason, or undefined to render it. A route enters the browser only as the
 * representative of its group or sub-cluster, or as the verification member of
 * a cluster no other browser member verifies yet. `browser` holds the
 * normalized identities already rendered or admitted.
 */
export function templateSampleRefusal(
	url: string,
	groups: readonly Pick< GroupShape, 'representative' | 'members' >[],
	clusters: readonly Pick< GroupShape, 'representative' | 'members' >[],
	browser: ReadonlySet< string >,
): string | undefined {
	const key = normalizedUrl( url );
	if ( browser.has( key ) ) return undefined;
	const holds = ( unit: Pick< GroupShape, 'members' > ) => unit.members.some( member => normalizedUrl( member ) === key );
	const owner = groups.find( holds );
	if ( ! owner ) return TEMPLATE_SAMPLE_OMISSION.ungrouped;
	if ( normalizedUrl( owner.representative ) === key ) return undefined;
	for ( const cluster of clusters.filter( holds ) ) {
		const representative = normalizedUrl( cluster.representative );
		if ( representative === key ) return undefined;
		const verified = cluster.members.some( member => normalizedUrl( member ) !== representative && browser.has( normalizedUrl( member ) ) );
		const verifier = templateVerificationMember( cluster.members, cluster.representative );
		if ( ! verified && verifier && normalizedUrl( verifier ) === key ) return undefined;
	}
	return TEMPLATE_SAMPLE_OMISSION.member;
}

/** Whether grouping's response proved a route is a file, not a page (#2598). */
export function sourceNonDocument( report: { unfingerprinted: readonly { url: string; reason: UnfingerprintedReason; httpStatus?: number }[] } | undefined, url: string ): boolean {
	const row = report?.unfingerprinted.find( candidate => candidate.url === url );
	return row !== undefined && decide( TEMPLATE_DECISION_TABLE.grouping.unfingerprintedRoute, row ).outcome === 'not_document';
}

/** The missing status grouping proved for a route (#2531); undefined keeps the browser path. */
export function sourceAbsentStatus( report: { unfingerprinted: readonly { url: string; reason: UnfingerprintedReason; httpStatus?: number }[] } | undefined, url: string ): 404 | 410 | undefined {
	const row = report?.unfingerprinted.find( candidate => candidate.url === url );
	return row && decide( TEMPLATE_DECISION_TABLE.grouping.unfingerprintedRoute, row ).outcome === 'absent' ? row.httpStatus as 404 | 410 : undefined;
}

export interface TemplateGroupsSelection {
	mode: 'template-coverage' | 'discovery-order' | 'templates';
	/** Numeric route budget, entrypoint included; null when there is no fixed count. */
	limit: number | null;
	selected: number;
	groupsRepresented: number;
	/** Ids of groups with no selected member. */
	groupsOmitted: string[];
	/** Inventory members deliberately not selected for a browser render, even when shipped. */
	browserOmittedUrls?: string[];
}

/** Which groups a route selection covers. */
export function templateSelectionCoverage( report: { groups: readonly Pick< GroupShape, 'id' | 'members' >[] }, selected: readonly string[], mode: TemplateGroupsSelection['mode'], limit: number | undefined ): TemplateGroupsSelection {
	const kept = new Set( selected );
	const omitted = report.groups.filter( group => ! group.members.some( url => kept.has( url ) ) ).map( group => group.id );
	return { mode, limit: limit ?? null, selected: selected.length, groupsRepresented: report.groups.length - omitted.length, groupsOmitted: omitted };
}

/**
 * Routes a finished capture holds, for template selection coverage (#2464):
 * each manifest document, plus each redirect or confirmed canonical alias
 * whose target is held, as export's `duplicateRoutes` resolves them. A
 * failed, omitted, absent or deferred-but-underived route holds no document,
 * so its group stays omitted. Derived and HTTP-acquired members are manifest
 * documents, but their representative already holds their group.
 */
export function heldCaptureRoutes(
	entries: Readonly< Record< string, { html?: string; redirectedTo?: string; externalRedirect?: boolean; sourceAbsentStatus?: number } > >,
	aliases: readonly { url: string; canonicalUrl: string }[],
	failed: ReadonlySet< string > = new Set(),
): string[] {
	const held = new Map< string, string >();
	for ( const [ url, entry ] of Object.entries( entries ) ) {
		if ( entry.html && ! entry.redirectedTo && ! entry.externalRedirect && ! entry.sourceAbsentStatus ) held.set( normalizedUrl( url ), url );
	}
	const pending = [
		...Object.entries( entries ).filter( ( [ url, entry ] ) => entry.redirectedTo && ! entry.externalRedirect && ! failed.has( url ) ).map( ( [ url, entry ] ) => ( { url, target: entry.redirectedTo! } ) ),
		...aliases.map( alias => ( { url: alias.url, target: alias.canonicalUrl } ) ),
	];
	// Chains (an alias of a redirect) resolve over repeated passes.
	for ( let grew = true; grew; ) {
		grew = false;
		for ( const alias of pending ) {
			const key = normalizedUrl( alias.url );
			if ( held.has( key ) || ! held.has( normalizedUrl( alias.target ) ) ) continue;
			held.set( key, alias.url );
			grew = true;
		}
	}
	return [ ...held.values() ];
}

/**
 * The cluster's verification member: the first member in discovery order
 * other than the representative, without a query. Discovery order keeps the
 * verifier seed stable when frontier members append. Ranking admits it next
 * to the representative, and both the in-pass deferral and post-capture
 * derivation verify against it (#2183).
 */
export function templateVerificationMember( members: readonly string[], representative: string, eligible: ( url: string ) => boolean = () => true ): string | undefined {
	return members.find( url => url !== representative && ! new URL( url ).search && eligible( url ) );
}

/**
 * A unit whose representative failed capture (a timeout under throttling, a
 * redirect) must not drop its cluster: the first usable member stands in.
 */
export function clusterRepresentative( unit: Pick< GroupShape, 'representative' | 'members' >, usable: ( url: string ) => boolean ): string | undefined {
	return usable( unit.representative ) ? unit.representative
		: unit.members.filter( url => url !== unit.representative && usable( url ) ).sort( ( a, b ) => a.localeCompare( b ) )[ 0 ];
}

/** Cluster admission order, shared by initial selection and rendered-nav promotion. */
export function rankTemplateClusterRoutes(
	routes: readonly string[],
	entrypoint: string,
	groups: readonly Pick< GroupShape, 'size' | 'representative' | 'members' >[],
	navigationTargets: ReadonlySet< string >,
	termName?: ( url: string ) => string | undefined,
	catalog?: CatalogRouteSignals,
): string[] {
	const reserves = new Map( ( catalog ? catalogRouteReserves( routes, entrypoint, groups, navigationTargets, catalog ) : [] ).map( ( url, index ) => [ normalizedUrl( url ), index ] ) );
	const clustered = new Set< string >();
	const seeds = new Map< string, number >();
	const singletons = new Set( groups.filter( group => group.size <= 2 ).flatMap( group => group.members.map( normalizedUrl ) ) );
	for ( const group of [ ...groups ].filter( group => group.size > 2 ).sort( ( a, b ) => b.size - a.size ) ) {
		for ( const member of group.members ) clustered.add( normalizedUrl( member ) );
		const verifier = templateVerificationMember( group.members, group.representative );
		for ( const url of [ group.representative, ...( verifier ? [ verifier ] : [] ) ] ) seeds.set( normalizedUrl( url ), seeds.size );
	}
	const entryKey = normalizedUrl( entrypoint );
	const ranked = routes.map( url => {
		const key = normalizedUrl( url );
		// Entry, then a catalog's reserved page types (`catalogRouteReserves`),
		// then the seeds of every multi-page template, largest first: each
		// stands for its whole cluster, so a spent budget never leaves a template
		// without a document. Then canonical navigation targets (the set HTTP
		// acquisition also prioritizes), those a seed already stands for (a
		// mega-menu's category links), singletons nothing can derive, the rest,
		// then cluster members their seeds derive.
		const tier = key === entryKey ? 0
			// A catalog's page types come before group size spends the budget (#2482).
			: reserves.has( key ) ? 0.5
			: seeds.has( key ) ? 1
			: navigationTargets.has( key ) ? ( clustered.has( key ) ? 3 : 2 )
			: clustered.has( key ) ? 6
			: singletons.has( key ) ? 4 : 5;
		const archive = termName?.( url ) !== undefined || /\/(?:tag|category)(?:\/|$)/.test( new URL( url ).pathname );
		return { url, tier, archive: Number( archive && ! reserves.has( key ) ), seed: reserves.get( key ) ?? seeds.get( key ) ?? 0 };
	} );
	return ranked.sort( ( a, b ) => a.tier - b.tier || a.archive - b.archive || a.seed - b.seed ).map( route => route.url );
}

/** A catalog's page types as structured content declares them at selection time (#2482). */
export interface CatalogRouteSignals {
	/** Product-detail routes: permalinks of entries that carry a product row. */
	products: readonly string[];
	/** Catalog listing routes the source declares (product categories). */
	listings?: readonly string[];
	/** Term-archive recognizer: the listing candidates when no category route is in inventory. */
	termName?: ( url: string ) => string | undefined;
	/** The storefront cart route the source declares. */
	cart?: string;
}

/**
 * Routes a catalog's page types reserve in a route budget before group size
 * fills it (#2482). Ranking by group size alone lets a store's blog and page
 * templates spend a small budget and leaves no product or listing document.
 * Without product routes nothing is reserved. Otherwise, each when in
 * inventory and not the entrypoint, in this order:
 *
 * - one product-detail route: the representative of the largest unit
 *   standing for one, so the reserve is also that template's seed; else the
 *   first product route in inventory order.
 * - one listing route: a declared category route, or a term archive when the
 *   inventory holds none; a navigation target first, then the shallowest
 *   path (a nested archive is a filtered view of its parent listing), then
 *   the representative of the largest unit, then inventory order.
 * - the declared cart route.
 */
export function catalogRouteReserves(
	routes: readonly string[],
	entrypoint: string,
	groups: readonly Pick< GroupShape, 'size' | 'representative' >[],
	navigationTargets: ReadonlySet< string >,
	catalog: CatalogRouteSignals,
): string[] {
	const entryKey = normalizedUrl( entrypoint );
	const inventory = dedupeRouteInventory( routes ).filter( url => normalizedUrl( url ) !== entryKey );
	const products = new Set( catalog.products.map( normalizedUrl ) );
	const productRoutes = inventory.filter( url => products.has( normalizedUrl( url ) ) );
	if ( ! productRoutes.length ) return [];
	const unitSize = new Map< string, number >();
	for ( const group of groups ) {
		const key = normalizedUrl( group.representative );
		unitSize.set( key, Math.max( unitSize.get( key ) ?? 0, group.size ) );
	}
	const depth = ( url: string ) => new URL( url ).pathname.split( '/' ).filter( Boolean ).length;
	const best = ( candidates: string[], ...keys: Array< ( url: string ) => number > ) => candidates
		.map( ( url, index ) => ( { url, index, scores: keys.map( key => key( url ) ) } ) )
		.sort( ( a, b ) => a.scores.reduce( ( order, score, at ) => order || b.scores[ at ]! - score, 0 ) || a.index - b.index )[ 0 ]?.url;
	const size = ( url: string ) => unitSize.get( normalizedUrl( url ) ) ?? 0;
	const product = best( productRoutes, size )!;
	const declared = new Set( ( catalog.listings ?? [] ).map( normalizedUrl ) );
	const categories = inventory.filter( url => declared.has( normalizedUrl( url ) ) && ! products.has( normalizedUrl( url ) ) );
	const listings = categories.length ? categories : inventory.filter( url => ! products.has( normalizedUrl( url ) ) && catalog.termName?.( url ) !== undefined );
	const listing = best( listings, url => Number( navigationTargets.has( normalizedUrl( url ) ) ), url => -depth( url ), size );
	const cartKey = catalog.cart ? normalizedUrl( catalog.cart ) : undefined;
	const cart = inventory.find( url => normalizedUrl( url ) === cartKey );
	return [ product, ...( listing ? [ listing ] : [] ), ...( cart ? [ cart ] : [] ) ];
}

/** Members derived at most per cluster: the cap, or every structured-content entry. */
export function maxDerivedMembers( feedEntries: number ): number {
	return Math.max( TEMPLATE_CLUSTER_LIMITS.maxDerivedRoutes, feedEntries );
}

/** Pending members of a verified cluster derive at render concurrency when renders feed them, else at the governor's. */
export function deferralConcurrency( input: { rendered: boolean; rewritesMedia: boolean; governorConcurrency: number } ): number {
	return input.rendered || input.rewritesMedia ? TEMPLATE_DEFERRAL_LIMITS.renderConcurrency : input.governorConcurrency;
}

/** The render budget scales with an explicit capture budget, like the other stage limits. */
export function runtimeRenderBudgetMs( timeBudgetMs: number | undefined ): number {
	return timeBudgetMs === undefined ? RUNTIME_RENDER_LIMITS.budgetMs : Math.min( RUNTIME_RENDER_LIMITS.budgetMs, Math.max( 1, Math.floor( timeBudgetMs / 5 ) ) );
}

/** The acquisition profile's desktop variant id, when it declares one. */
export function fallbackDesktopVariant( profile: { exportVariants?: { desktop?: string }; variants: readonly { id: string }[] } ): string | undefined {
	return profile.exportVariants?.desktop ?? ( profile.variants.length === 1 ? profile.variants[ 0 ]!.id : undefined );
}
