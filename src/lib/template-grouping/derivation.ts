import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { StructuredContentEntry, StructuredContentSource, SiteRouteScope, Platform } from '../../platform/types.js';
import type { HttpAcquisitionProfile } from '../../platform/acquisition.js';
import type { LiberationHooks } from '../../adapters/page-actions.js';
import type { CanonicalRouteAlias } from '../route-aliases.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import type { RouteTimeBudget } from '../capture-time-budget.js';
import { withTimeout } from '../concurrency.js';
import { fetchTemplateDocument } from './fetch.js';
import { pathWithin } from '../portable-assets.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from '../route-budget.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import { RouteSpellings, routeInScope, scopedRouteKey } from '../url/route-scope.js';
import { onSiteOrigin } from '../screenshot/same-origin.js';
import {
	decide, feedCohort, feedPostSamples, frontierGroupingLimits, frontierRoundLimits, maxDerivedMembers, postCaptureFrontierBounds, rankTemplateClusterRoutes,
	TEMPLATE_DECISION_TABLE, TEMPLATE_DEFERRAL_LIMITS, TEMPLATE_CLUSTER_LIMITS, templateGroupingLimits, templateVerificationMember, clusterRepresentative, runtimeRenderBudgetMs, sourceNonDocument, templateClusterUnits, templateRepresentatives, templateSelectionCoverage, TEMPLATE_SAMPLE_OMISSION,
} from './decisions.js';
import type { ImageViews } from './image-views.js';
import type { TemplateGroupsReport, TemplateIdentity, TemplateStyleNormalization } from './fingerprint.js';
import type { EscalatedMember, EscalationFallback } from './fallback.js';
import type { RenderProfile, TemplateClusterDeferral } from './deferral.js';
import type { SlotAnchor, TemplateClusterRecord, TemplateClustersReceipt } from './transplant.js';
import { TEMPLATE_CLUSTERS_SCHEMA } from '../diagnostics/schemas.js';
import type { DiagnosticCode, TemplateGateCode } from '../diagnostics/codes.js';

/*
 * Template grouping as capture runs it: inventory grouping for
 * `template-coverage` selection, and post-capture derivation of verified
 * clusters' members with the governed HTTP fallback for what does not derive.
 * Every verdict comes from `TEMPLATE_DECISION_TABLE` (decisions.ts).
 */
/**
 * Template grouping for `routeSelection: 'template-coverage'`. Advisory: any
 * failure yields one `template_grouping_unavailable` discovery diagnostic and
 * no representatives, so the budget falls back to discovery order.
 */
export async function groupInventoryTemplates( input: { contentEntries?: StructuredContentEntry[]; sourceUrl: string; urls: string[]; routeScope?: SiteRouteScope; styleNormalization?: TemplateStyleNormalization; templateIdentity?: TemplateIdentity; runtimeStateClasses?: readonly RegExp[]; outputDir: string; timeBudgetMs?: number; wholeInventory: boolean; entryIsDocument?: boolean; imageViews?: ImageViews; governors: SourceRequestGovernors } ): Promise< {
	report?: TemplateGroupsReport;
	representatives?: string[];
	diagnostic?: { code: DiagnosticCode; url: string; reason: string };
} > {
	const startedAt = Date.now();
	try {
		const { buildTemplateGroups } = await import( './fingerprint.js' );
		// Feed cohorts are provisional until the ordinary cluster verification
		// compares their transplanted documents with real browser captures.
		// Sample entries spread across the archive, so one recent variant cannot
		// decide the cohort; the cohort is the group holding most samples.
		const feedPosts = new Set( ( input.contentEntries ?? [] ).filter( entry => entry.kind === 'post' ).map( entry => entry.permalink ) );
		const feedUrls = input.urls.filter( url => feedPosts.has( url ) );
		const postSamples = feedPostSamples( feedUrls );
		const groupingUrls = input.urls.filter( url => ! feedPosts.has( url ) || postSamples.includes( url ) );
		let report = await buildTemplateGroups( { sourceUrl: input.sourceUrl, urls: groupingUrls, routeScope: input.routeScope, limits: templateGroupingLimits( input ), governors: input.governors, entryIsDocument: input.entryIsDocument, imageViews: input.imageViews, templateIdentity: input.templateIdentity, runtimeStateClasses: input.runtimeStateClasses, ...( input.styleNormalization ? { styleNormalization: input.styleNormalization } : {} ) } );
		const sampled = ( group: { members: string[] } ) => postSamples.filter( url => group.members.includes( url ) ).length;
		const stopped = report.throttle.events > 0;
		const cohort = stopped ? undefined : feedCohort( report.groups, postSamples );
		const stopReason = stopped ? 'throttled' : report.unfingerprinted.some( row => row.reason === 'low_yield' ) ? 'low_yield' : undefined;
		const cohortStatus = cohort ? `${ cohort.id } (${ sampled( cohort ) } samples)` : stopped ? 'not inferred after throttle' : stopReason ? 'not found before low-yield stop' : 'not found; grouping every route';
		if ( feedPosts.size ) process.stderr.write( `[template-groups] structured content: ${ feedUrls.length } of ${ feedPosts.size } entries in inventory, ${ postSamples.length } samples, cohort ${ cohortStatus }\n` );
		if ( stopReason && ! cohort && groupingUrls.length !== input.urls.length ) {
			// A feed sample must not trigger a second pass after a source stop.
			const sampledUrls = new Set( groupingUrls );
			const unfingerprinted = new Map( report.unfingerprinted.map( row => [ row.url, row ] ) );
			for ( const url of input.urls ) {
				if ( sampledUrls.has( url ) ) continue;
				unfingerprinted.set( url, { url, reason: stopReason } );
				report.coverage.routes++;
				report.coverage.unfingerprinted++;
			}
			report.unfingerprinted = input.urls.flatMap( url => unfingerprinted.get( url ) ?? [] );
		} else if ( ! cohort && groupingUrls.length !== input.urls.length ) {
			report = await buildTemplateGroups( { sourceUrl: input.sourceUrl, urls: input.urls, routeScope: input.routeScope, limits: templateGroupingLimits( input ), governors: input.governors, entryIsDocument: input.entryIsDocument, imageViews: input.imageViews, templateIdentity: input.templateIdentity, runtimeStateClasses: input.runtimeStateClasses, styleNormalization: input.styleNormalization } );
		}
		if ( cohort ) {
			cohort.representative = postSamples.find( url => cohort.members.includes( url ) )!;
			for ( const url of input.urls ) {
				if ( feedPosts.has( url ) && ! cohort.members.includes( url ) ) {
					cohort.members.push( url );
					cohort.size++;
					report.coverage.routes++;
					report.coverage.fingerprinted++;
				}
			}
		}
		const { coverage } = report;
		const stopMessage = report.throttle.events ? `; fingerprinting stopped after throttle: ${ coverage.unfingerprinted } routes unfingerprinted` : '';
		process.stderr.write( `[template-groups] ${ coverage.routes } routes: ${ coverage.fingerprinted } fingerprinted into ${ coverage.groups } groups (${ coverage.singletons } singletons), ${ coverage.unfingerprinted } unfingerprinted, ${ report.throttle.events } throttle events, ${ Date.now() - startedAt }ms${ stopMessage }\n` );
		const lowYield = report.unfingerprinted.filter( row => row.reason === 'low_yield' ).length;
		if ( lowYield ) process.stderr.write( `[template-groups] stopped early: too few fetched routes were fingerprinted; ${ lowYield } routes not fetched\n` );
		const source = input.governors.forOrigin( input.sourceUrl ).stats();
		process.stderr.write( `[timing] template-groups source ${ source.origin }: ${ source.requests } requests (${ JSON.stringify(source.requestCounts) }), ${ source.throttleEvents } throttled, sustained ${ source.sustainedRate.toFixed( 2 ) } req/s, ${ source.concurrency } in flight\n` );
		return { report, representatives: templateRepresentatives( report ) };
	} catch ( error ) {
		const reason = `Template grouping unavailable; routes were selected in discovery order: ${ error instanceof Error ? error.message : String( error ) }`;
		process.stderr.write( `[template-groups] ${ reason }\n` );
		return { diagnostic: { code: 'template_grouping_unavailable', url: documentRequestUrl( input.sourceUrl ), reason } };
	}
}

/** An adapter's member shape keyed by route, when it declares one (#1805). */
export function structuredMemberShape( contentSource: StructuredContentSource | undefined, entries: readonly StructuredContentEntry[] | undefined ): ( ( url: string ) => string | undefined ) | undefined {
	if ( ! contentSource?.memberShape || ! entries?.length ) return undefined;
	const byUrl = new Map( entries.map( entry => [ normalizedUrl( entry.permalink ), entry ] ) );
	return url => {
		const entry = byUrl.get( normalizedUrl( url ) );
		return entry ? contentSource.memberShape!( entry ) : undefined;
	};
}

/** Record the budget's selection in the report, write it, and return the receipt summary. */
export async function recordTemplateSelection( outputDir: string, report: TemplateGroupsReport, selected: string[], limit: number | 'templates' | undefined, omitted = report.selection?.browserOmittedUrls ?? [] ) {
	const { templateGroupsSummary, writeTemplateGroups } = await import( './fingerprint.js' );
	const mode = limit === 'templates' ? limit : 'template-coverage';
	report.selection = templateSelectionCoverage( report, selected, mode, typeof limit === 'number' ? limit : undefined );
	if ( mode === 'templates' ) report.selection.browserOmittedUrls = omitted;
	try {
		mkdirSync( outputDir, { recursive: true } );
		writeTemplateGroups( outputDir, report );
	} catch ( error ) {
		process.stderr.write( `[template-groups] report not written: ${ error instanceof Error ? error.message : String( error ) }\n` );
	}
	process.stderr.write( `[template-groups] route selection ${ mode }: ${ report.selection.groupsRepresented } of ${ report.groups.length } groups represented in ${ selected.length } routes\n` );
	return templateGroupsSummary( report );
}

/** Loss-ledger codes for template-clustered capture (docs/contracts/loss-ledger.md, #784 §3.4). */
export const ROUTE_TEMPLATE_DERIVED = 'route_template_derived' as const satisfies DiagnosticCode;
export const ROUTE_TEMPLATE_ESCALATED = 'route_template_escalated' as const satisfies DiagnosticCode;
export const TEMPLATE_SLOT_RUNTIME_UNOBSERVED = 'template_slot_runtime_unobserved' as const satisfies DiagnosticCode;

/** Where derived documents are written; a manifest entry held here is a derivative, not a capture. */
const DERIVED_DOCUMENT_DIRECTORY = 'screenshots/derived/';

/** The clusters an earlier run recorded in this directory; none when its receipt is missing or unreadable. */
function priorTemplateClusters( path: string ): TemplateClusterRecord[] {
	try { return ( JSON.parse( readFileSync( path, 'utf8' ) ) as TemplateClustersReceipt ).clusters; } catch { return []; }
}

export interface TemplateClusterDerivation {
	canonicalAliases: CanonicalRouteAlias[];
	summary: { derived: number; derivedUrls: string[]; escalated: number; unavailable: number; httpAcquired: number; httpAcquiredUrls: string[] };
	/** Findings projected into `capture-findings.json` and the receipt. */
	diagnostics: RouteDiagnostic[];
	/** The `template-clusters.json` receipt. */
	receipt: TemplateClustersReceipt;
	/** Compact counts for the capture receipt. */
	receiptSummary: Record< string, unknown >;
}

/**
 * Derive members for verified clusters after the browser capture (opt-in
 * `templateClusters`). Each cluster with a captured representative first
 * derives its verification member and compares it, offline, with the real
 * capture on the six acceptance checks; a mismatch fails the cluster and
 * escalates every member. Remaining members pass the per-member gates and
 * become ordinary manifest entries, so export needs no second input kind.
 * One cluster's failure degrades only that cluster (#761); a terminated
 * stage leaves the pre-derivation state (members stay budget-omitted).
 *
 * A member derives every document the representative ships: desktop, phone
 * and any middle width range, each from its representative counterpart, so
 * export assembles members exactly as it assembles the representative. A
 * failed derivation of any of them escalates the member. Where the source
 * serves a profile's identity (phone, tablet) a different server document, that
 * profile's document derives from its own server pair, with runtime media from
 * a light render as that profile; the desktop pair decides cluster identity.
 */
export async function deriveTemplateClusterMembers( input: {
	contentEntries?: StructuredContentEntry[];
	contentSource?: StructuredContentSource;
	sourceUrl: string;
	outputDir: string;
	report: TemplateGroupsReport;
	routeScope?: SiteRouteScope;
	/** The capture's published route addresses; a derivation given none starts its own. */
	routeSpellings?: RouteSpellings;
	timeBudgetMs?: number;
	/** The caller asked for every route (`routeLimit: 'all'`): late frontier rounds run until no new linked route remains. */
	allRoutes?: boolean;
	runtimeWidgetSelectors?: readonly string[];
	canonicalizeHtml?: ( html: string ) => string;
	/** Absolute capture deadline, including source throttle waits. */
	deadline?: number;
	routeBudget?: RouteTimeBudget;
	/** Route priority from the browser pass, for a derivation that cannot keep every member. */
	rankRoutes?: ( urls: string[] ) => string[];
	/** Runtime-render stage budget; defaults to `runtimeRenderBudgetMs( timeBudgetMs )`. */
	runtimeRenderBudgetMs?: number;
	frontierUrls: string[];
	/** Template-sample admissions remain browser work even if their render fails. */
	browserSample?: ReadonlySet< string >;
	/** Normalized identities of confirmed canonical aliases; their canonical route holds the document. */
	aliasUrls?: ReadonlySet< string >;
	/** Scoped route keys already confirmed to be platform-generated omissions. */
	platformOmissions?: ReadonlySet< string >;
	/** `TemplateGroupingInput.entryIsDocument`. */
	entryIsDocument?: boolean;
	/** The run's image views; routes proven here are neither derived nor omitted, and their images are queued. */
	imageViews?: ImageViews;
	governors: SourceRequestGovernors;
	styleNormalization?: TemplateStyleNormalization;
	templateIdentity?: TemplateIdentity;
	runtimeStateClasses?: readonly RegExp[];
	/** The run byte budget (`--max-total-bytes`); each cluster's resource store spends it like the capture's. */
	maxTotalBytes?: number;
	/** Platform original-rendition resolver for queued member media (#1701). */
	resolveImageOriginal?: Platform['resolveImageOriginal'];
	/** Capture supplies one shared pass for escalations and browser-budget omissions. */
	/** `lateSampled`: template-sample omissions the post-capture frontier found and did not derive. */
	acquireRemaining?: ( members: readonly EscalatedMember[], lateSampled: readonly RouteDiagnostic[], aliasUrls: ReadonlySet< string > ) => Promise< EscalationFallback >;
	/** The adapter's HTTP acquisition profile: escalated members fall back to it instead of being omitted. */
	acquisition?: HttpAcquisitionProfile;
	/** The adapter's source cleanup policy, applied to every HTTP-acquired member document. */
	cleanupPolicy?: import('../source-cleanup.js').CleanupPolicy;
	rewriteDerivedMedia?: LiberationHooks['rewriteDerivedMedia'];
	/** The browser pass's deferral: its light renders verify and supply clusters whose runtime rewrites server content. */
	deferral?: TemplateClusterDeferral;
} ): Promise< TemplateClusterDerivation > {
	const { deriveMemberDocument: derive, compareDerivedWithCapture: compare, writeTemplateClusters, TEMPLATE_CLUSTERS_FILE } =
		await import( './transplant.js' );
	const deriveMemberDocument: typeof derive = options => derive( { ...options, runtimeWidgetSelectors: input.runtimeWidgetSelectors, canonicalizeHtml: input.canonicalizeHtml } );
	const compareDerivedWithCapture: typeof compare = options => compare( { ...options, runtimeWidgetSelectors: input.runtimeWidgetSelectors } );
	const { chromeInteractionStates, INTERACTION_UNREPLAYABLE_CODE } = await import( '../static-dialogs.js' );
	const { partitionInteractions, projectInteractionReport, omittedPopups, openedPopups } = await import( '../interaction-projection.js' );
	const { compareServerHtml } = await import( '../screenshot/device-mode.js' );
	const memberShape = structuredMemberShape( input.contentSource, input.contentEntries );
	const budget = input.routeBudget?.reservesDerived ? input.routeBudget : undefined;
	let workRoutes: string[] = [];
	const workDeadline = () => Math.min( input.deadline ?? Infinity, budget?.derivedDeadline( workRoutes ) ?? Infinity );
	const timeLeft = () => budget?.derivedTimeLeft( workRoutes ) ?? Infinity;
	const withinWorkWindow = < T >( pending: Promise< T > | undefined ) => budget && pending
		? withTimeout( pending, Math.max( 1, timeLeft() ), 'template document' ).catch( () => undefined ) : pending;
	const renderDocument = ( url: string, profile?: RenderProfile ) => withinWorkWindow( input.deferral?.document( url, 'rendered', profile, budget ? workDeadline() : undefined ) );
	// Derivation documents go through the run's source governors, as grouping
	// does: throttles wait out Retry-After and retry (#1685). A failed or non-2xx
	// answer is the source's unavailability, never template evidence.
	const sourceDocument = async ( url: string, userAgent?: string ): Promise< { html: string } | { unavailable: string } > => {
		try {
			const response = await fetchTemplateDocument( url, { governors: input.governors, deadline: budget ? workDeadline() : input.deadline, timeoutMs: TEMPLATE_CLUSTER_LIMITS.requestTimeoutMs, userAgent } );
			if ( response.status < 200 || response.status >= 300 ) return { unavailable: `HTTP ${ response.status }` };
			return { html: response.body.toString( 'utf8' ) };
		} catch ( error ) {
			return { unavailable: error instanceof Error ? error.message : String( error ) };
		}
	};
	// The deferral's check already read most cluster documents. Those are the ones
	// it verified, so they are used before asking the source for them again.
	const serverDocument = async ( url: string, userAgent?: string ) => {
		const held = await withinWorkWindow( input.deferral?.held( url, 'server', userAgent ) );
		if ( budget && ! timeLeft() ) return { unavailable: 'template work window exhausted' };
		return held && 'html' in held ? held : sourceDocument( url, userAgent );
	};
	const { CapturedResourceStore } = await import( '../screenshot/resource-capture.js' );
	const { ManifestQueue } = await import( '../screenshot/manifest-queue.js' );
	const { slugify } = await import( '../url/index.js' );

	const contentSource = input.contentSource;
	const feedEntries = new Map( ( contentSource ? input.contentEntries ?? [] : [] ).map( entry => [ normalizedUrl( entry.permalink ), entry ] ) );
	const feedBodyEquivalent = ( html: string, entry: StructuredContentEntry ) => contentSource!.bodyEquivalent( html, entry );
	const contentSlotSelector = contentSource?.contentSlotSelector;
	const feedMemberDocument = ( html: string, representative: StructuredContentEntry, member: StructuredContentEntry ) => {
		const document = contentSource!.memberDocument( html, representative, member, { governors: input.governors } );
		return budget ? withinWorkWindow( Promise.resolve( document ) ) : document;
	};
	const { enqueueMedia } = await import( '../media-queue.js' );
	const deferredMedia = new Set< string >();
	const deferMedia = ( url: string ) => { deferredMedia.add( url ); };
	const diagnostics: RouteDiagnostic[] = [];
	const budgetSkips = new Map< string, RouteDiagnostic >();
	const skip = ( url: string ) => budgetSkips.set( normalizedUrl( url ), budget!.derivedSkip( url ) );
	const clusters: TemplateClusterRecord[] = [];
	const derivedUrls: string[] = [];
	let escalated = 0;
	let unavailableCount = 0;
	const escalations: Array< { url: string; gate: DiagnosticCode; reason: string; runtimeAnchor?: SlotAnchor; slug?: string; clusterSize: number; record: TemplateClusterRecord } > = [];

	// The capture released the manifest queue, so this stage is its single
	// writer; a fresh queue loads the flushed file.
	const manifestPath = join( input.outputDir, 'screenshots', 'manifest.json' );
	const queue = new ManifestQueue( manifestPath );
	await queue.init();
	// The admitted URL inventory includes budget omissions; only a manifest
	// entry with HTML proves that capture produced a document.
	const documentUrls = new Set< string >( queue.urls() );
	const documentIdentities = new Map( [ ...documentUrls ].map( url => [ normalizedUrl( url ), url ] ) );
	const capturedEntry = ( url: string ) => queue.getEntry( documentIdentities.get( normalizedUrl( url ) ) ?? documentRequestUrl( url ) );
	const isCaptured = ( url: string ) => Boolean( capturedEntry( url )?.html );
	// A resumed capture keeps the members an earlier run derived. They are still
	// derivatives: never evidence for their own template, and reported as derived
	// again, or consumers read them as captured routes with no frozen reference.
	const reusedUrls = [ ...documentUrls ].filter( url => queue.getEntry( url )?.html?.startsWith( DERIVED_DOCUMENT_DIRECTORY ) );
	const reusedClusters = reusedUrls.length ? priorTemplateClusters( join( input.outputDir, TEMPLATE_CLUSTERS_FILE ) ) : [];
	for ( const url of reusedUrls ) {
		const cluster = reusedClusters.find( record => record.derived.some( member => member.url === url ) );
		diagnostics.push( {
			code: ROUTE_TEMPLATE_DERIVED, url, unit: 'route', severity: 'warning',
			reason: cluster ? `derived from cluster ${ cluster.id } representative ${ cluster.representative } by an earlier run` : 'derived from its template cluster by an earlier run',
		} );
		derivedUrls.push( url );
	}
	const isPlatformOmission = ( url: string ) => input.platformOmissions?.has( scopedRouteKey( url, input.routeScope ) );
	const canDerive = ( url: string ) => ! isPlatformOmission( url ) && ! isCaptured( url ) && ! input.browserSample?.has( normalizedUrl( url ) )
		&& ( ! budget || ! input.aliasUrls?.has( normalizedUrl( url ) ) );
	const { sameOriginPageAnchors } = await import( '../screenshot/unscheduled-anchors.js' );
	const { stateChangingAction } = await import( '../url/action-url.js' );
	const { isNonDocumentUrl } = await import( '../extraction/sitemap.js' );
	const { resolveDocumentReferences, authoredBaseUrl } = await import( '../document-resource-base.js' );
	const offered = new Set< string >();
	const spellings = input.routeSpellings ?? new RouteSpellings( input.routeScope, documentUrls );
	const frontierAliases = new Map< string, CanonicalRouteAlias >();
	// Every in-scope linked route the rounds saw; omissions are decided once they end.
	const linkedTargets = new Map< string, string >();
	const lateLimits = frontierGroupingLimits( input.timeBudgetMs );
	const lateDeadline = Date.now() + lateLimits.timeBudgetMs;
	const { maxRounds, maxRoutes } = postCaptureFrontierBounds( lateLimits, input.allRoutes === true );
	let remainingRoutes = maxRoutes;
	// The final scan only explains links from the last derived wave; it
	// cannot start another grouping or derivation round.
	for ( let round = 0; round <= maxRounds; round++ ) {
	const derivedBefore = derivedUrls.length;
	// The crawl can discover routes absent from initial grouping. Fingerprint
	// only uncaptured, ungrouped routes, using the same bounded HTTP pass and
	// governors. A failed advisory pass must not prevent ordinary derivation.
	try {
		const { extendTemplateGroups } = await import( './fingerprint.js' );
		const grouped = new Set( input.report.groups.flatMap( group => group.members ) );
		// Scheme-only variants of a route are the route itself, never a new template.
		const targets = new Set( input.frontierUrls.map( url => onSiteOrigin( url, input.sourceUrl )?.href ?? url ) );
		for ( const url of documentUrls ) {
			const entry = capturedEntry( url );
			if ( ! entry?.html ) continue;
			for ( const path of [ entry.html, entry.mobileHtml ].filter( ( path ): path is string => Boolean( path ) ) ) {
				const file = resolve( input.outputDir, path );
				if ( ! pathWithin( input.outputDir, file ) || ! existsSync( file ) ) continue;
				const document = path === entry.html ? entry.documents?.desktop : entry.documents?.mobile;
				const html = resolveDocumentReferences( readFileSync( file, 'utf8' ), document?.url ?? url, document?.baseUrl );
				for ( const anchor of sameOriginPageAnchors( html, url ) ) {
					if ( routeInScope( anchor, input.routeScope ) && ! stateChangingAction( anchor ) && ! isNonDocumentUrl( anchor ) ) targets.add( spellings.of( anchor ) );
				}
			}
		}
		const candidates = [ ...targets ].filter( url => canDerive( url ) && ! input.imageViews?.get( url ) && ! input.aliasUrls?.has( normalizedUrl( url ) ) && ! grouped.has( url ) && ! offered.has( url ) ).slice( 0, remainingRoutes );
		// Rescanning stored HTML can rediscover links that route planning excluded.
		for ( const url of targets ) if ( ! isPlatformOmission( url ) && ! linkedTargets.has( normalizedUrl( url ) ) ) linkedTargets.set( normalizedUrl( url ), url );
		for ( const url of candidates ) offered.add( url );
		remainingRoutes -= candidates.length;
		const frontierDeadline = budget ? Math.min( lateDeadline, workDeadline() ) : lateDeadline;
		if ( decide( TEMPLATE_DECISION_TABLE.grouping.frontierRound, { candidates: candidates.length, round, maxRounds, now: Date.now(), deadline: frontierDeadline, requiresCluster: true, hasCluster: input.report.groups.some( group => group.size >= 2 ) } ).outcome === 'extend' ) {
			await extendTemplateGroups( input.report, {
				sourceUrl: input.sourceUrl, urls: candidates, routeScope: input.routeScope, entryIsDocument: input.entryIsDocument, imageViews: input.imageViews,
				templateIdentity: input.templateIdentity, runtimeStateClasses: input.runtimeStateClasses, styleNormalization: input.styleNormalization, governors: input.governors,
				// Never use the whole-inventory override for extra frontier work:
				// retain the default route/byte caps and the capture-budget fraction.
				limits: frontierRoundLimits( lateLimits, candidates.length, frontierDeadline, Date.now() ),
			} );
			// Section media ran before these views were known: the media stage fetches their images.
			for ( const url of candidates ) {
				const view = input.imageViews?.get( url );
				if ( ! view ) continue;
				deferMedia( view.imageUrl );
				diagnostics.push( input.imageViews!.diagnostic( url )! );
			}
			// Each round replaces report.frontier. Keep its proofs for export.
			for ( const alias of input.report.frontier?.canonicalAliases ?? [] ) frontierAliases.set( normalizedUrl( alias.url ), alias );
		}
	} catch ( error ) {
		process.stderr.write( `[template-groups] frontier grouping unavailable: ${ error instanceof Error ? error.message : String( error ) }\n` );
	}
	if ( round === maxRounds ) break;
	try {
		// A group whose members span several adapter-declared shapes derives
		// one sub-cluster per shape (#1805): an outlier representative must not
		// fail members its synthesized documents can never match.
		const units = input.report.groups.flatMap( group => {
			if ( group.size < 2 ) return [];
			const { units, unclustered } = templateClusterUnits( group, memberShape );
			if ( units.length === 1 && units[ 0 ]!.id === group.id ) return units;
			let record = clusters.find( cluster => cluster.id === group.id );
			if ( ! record ) {
				record = { id: group.id, key: group.key, representative: group.representative, subClusters: units.map( unit => ( { id: unit.id, shape: unit.shape!, representative: unit.representative, size: unit.size } ) ), derived: [], escalated: [], unavailable: [] };
				clusters.push( record );
			}
			// No sub-cluster can derive a singleton-shape or unshaped member: it
			// takes ordinary acquisition (browser capture, else the HTTP fallback).
			const attempted = new Set( record.escalated.map( member => member.url ) );
			for ( const url of unclustered ) {
				if ( ! canDerive( url ) || attempted.has( url ) ) continue;
				const gate = 'member_shape_unclustered';
				const reason = 'member shape has no other member to derive it from';
				record.escalated.push( { url, gate, reason } );
				escalations.push( { url, gate, reason, slug: feedEntries.get( normalizedUrl( url ) )?.slug, clusterSize: group.size, record } );
				escalated++;
			}
			return units;
		} );
		const usable = ( url: string ) => { const entry = capturedEntry( url ); return Boolean( entry?.html && ! entry.redirectedTo ) && ! derivedUrls.includes( url ); };
		let selected: Set< string > | undefined;
		let rank: Map< string, number > | undefined;
		if ( budget ) {
			const candidates = units.flatMap( unit => {
				if ( ! clusterRepresentative( unit, usable ) ) return [];
				const record = clusters.find( cluster => cluster.id === unit.id );
				if ( record?.verification?.equal === false ) return [];
				const attempted = new Set( [ ...record?.escalated ?? [], ...record?.unavailable ?? [] ].map( member => member.url ) );
				return unit.members.filter( url => canDerive( url ) && ! attempted.has( url ) ).sort( ( a, b ) => a.localeCompare( b ) );
			} );
			const ranked = input.rankRoutes?.( candidates ) ?? rankTemplateClusterRoutes( candidates, input.sourceUrl, units, new Set() );
			selected = new Set( budget.selectDerived( ranked ) );
			for ( const url of ranked ) if ( ! selected.has( url ) ) skip( url );
			if ( selected.size < ranked.length ) {
				rank = new Map( ranked.map( ( url, index ) => [ url, index ] ) );
				const unitRanks = new Map( units.map( unit => [ unit.id,
					unit.members.reduce( ( min, url ) => Math.min( min, rank!.get( url ) ?? Infinity ), Infinity ),
				] ) );
				units.sort( ( a, b ) => unitRanks.get( a.id )! - unitRanks.get( b.id )! );
			}
		}
		for ( const unit of units ) {
			// A representative that failed capture (a timeout under throttling, a
			// redirect) must not drop its cluster: a captured member stands in.
			const representative = clusterRepresentative( unit, usable );
			if ( ! representative ) continue;
			const group = { ...unit, representative };
			const repEntry = capturedEntry( representative )!;
			const repHtmlPath = resolve( input.outputDir, repEntry.html! );
			if ( ! pathWithin( input.outputDir, repHtmlPath ) || ! existsSync( repHtmlPath ) ) continue;
			let record = clusters.find( cluster => cluster.id === group.id );
			if ( record?.verification && ! record.verification.equal ) continue;
			if ( ! record ) {
				record = { id: group.id, key: group.key, representative: group.representative, ...( group.parent ? { parent: group.parent, shape: group.shape } : {} ), derived: [], escalated: [], unavailable: [] };
				clusters.push( record );
			}
			const startedAt = Date.now();
			try {
				const attempted = new Set( [ ...record.escalated, ...record.unavailable ].map( member => member.url ) );
				const members = group.members
					.filter( url => canDerive( url ) && ! attempted.has( url ) && ( ! selected || selected.has( url ) ) )
					.sort( ( a, b ) => rank ? rank.get( a )! - rank.get( b )! : a.localeCompare( b ) );
				if ( budget && ! members.length ) continue;
				workRoutes = members.slice( 0, 1 );
				const skipMembers = () => { for ( const url of members ) skip( url ); };
				if ( budget && ! timeLeft() ) { skipMembers(); continue; }
				const sourceUnavailable = ( url: string, reason: string ) => {
					if ( budget && ! timeLeft() ) { skipMembers(); return; }
					const why = `source unavailable: ${ reason }`;
					for ( const member of members ) record.unavailable.push( { url: member, reason: why } );
					unavailableCount += members.length;
					diagnostics.push( { code: ROUTE_TEMPLATE_ESCALATED, url, reason: `cluster ${ group.id } derivation ${ why }`, metrics: { clusterSize: group.size } } );
				};
				const repFetch = await serverDocument( group.representative );
				// A missing server document ends the cluster unless light renders the
				// run already holds verify it below.
				let missing = 'unavailable' in repFetch ? { url: group.representative, reason: `representative ${ repFetch.unavailable }` } : undefined;
				let repServerHtml = 'html' in repFetch ? repFetch.html : '';
				// Where members' documents come from: server HTML, or light renders
				// once the cluster verified only from rendered documents.
				let rendered = false;
				const repProcessedHtml = readFileSync( repHtmlPath, 'utf8' );
				const repFeed = feedEntries.get( normalizedUrl( group.representative ) );
				let feedVerified = Boolean( repFeed && feedBodyEquivalent( repProcessedHtml, repFeed ) );
				// A dual-device representative has a phone document too; export merges
				// the two, so each member is derived from both.
				const repMobilePath = repEntry.mobileHtml ? resolve( input.outputDir, repEntry.mobileHtml ) : undefined;
				const repProcessedMobileHtml = repMobilePath && pathWithin( input.outputDir, repMobilePath ) && existsSync( repMobilePath ) ? readFileSync( repMobilePath, 'utf8' ) : undefined;
				// Further width-range documents (a middle layout, #1379) assemble
				// with the other two at export; members derive them the same way, or
				// the member's chrome assembles differently from the representative's.
				const repWidthDocuments = repProcessedMobileHtml === undefined ? [] : Object.entries( repEntry.profiles ?? {} ).flatMap( ( [ key, profile ] ) => {
					if ( key === 'desktop' || key === 'mobile' || ! profile.html ) return [];
					const path = resolve( input.outputDir, profile.html );
					return pathWithin( input.outputDir, path ) && existsSync( path ) ? [ { key, profile, html: readFileSync( path, 'utf8' ) } ] : [];
				} );
				// A source that serves a profile's identity its own server document
				// (Wix's mobile and tablet sites) builds that capture from it, so
				// anchors of the desktop pair do not exist there. Such a profile
				// derives from its own server pair, fetched with the capture's user
				// agent; the desktop pair still decides cluster identity.
				const profileServers = new Map< string, { userAgent: string; html: string; render: RenderProfile } >();
				const byUserAgent = new Map< string, string | undefined >();
				for ( const key of missing || repProcessedMobileHtml === undefined ? [] : [ 'mobile', ...repWidthDocuments.map( document => document.key ) ] ) {
					const userAgent = repEntry.profiles?.[ key ]?.userAgent;
					if ( ! userAgent ) continue;
					if ( ! byUserAgent.has( userAgent ) ) {
						const fetched = await serverDocument( group.representative, userAgent );
						byUserAgent.set( userAgent, 'html' in fetched && compareServerHtml( repServerHtml, fetched.html ) === 'different' ? fetched.html : undefined );
					}
					const html = byUserAgent.get( userAgent );
					const profile = repEntry.profiles![ key ]!;
					// Runtime media of such a document come from a light render as that profile.
					if ( html !== undefined ) profileServers.set( key, { userAgent, html, render: { id: key, identity: profile.identity, viewport: profile.viewport } } );
				}
				const profileRenders = ( url: string ) => input.rewriteDerivedMedia && ! rendered ? [ ...profileServers.values() ].map( server => server.render ) : [];
				const store = new CapturedResourceStore( input.outputDir, input.sourceUrl, undefined, input.maxTotalBytes,
					budget ? () => AbortSignal.timeout( timeLeft() ) : undefined );
				let derivedInCluster = record.derived.length;
				let clusterFailure: { code: DiagnosticCode; reason: string } = { code: 'cluster_verification_missing', reason: 'cluster has no captured verification member' };

				// Verification first (#784 §4.2): one member derived, then compared
				// with its real capture, offline, on the six acceptance checks. A
				// mismatch (or a missing verification capture) fails the cluster: no
				// member of it is ever derived (§3.5).
				// A captured member is the stronger verification: its real capture
				// exists on disk, so the derived-vs-real comparison is actually
				// scored. Preferred verification members are already in the budget.
				const verificationUrl = templateVerificationMember( group.members, group.representative, url => isCaptured( url ) && ! derivedUrls.includes( url ) );
				const verificationCaptured = verificationUrl !== undefined &&
					isCaptured( verificationUrl );
				let verified = false;
				// The server-document check and the light-render check the verdict reads.
				let serverCheck: { gate: TemplateGateCode } | { equal: boolean; failing: string[] } | undefined;
				let renderedEqual = false;
				// The representative's interactions that the verification member's
				// capture reproduces on its derived document, and the others.
				let interactions: Omit< ReturnType< typeof partitionInteractions >, 'mismatch' > = { unverified: repEntry.interactions };
				let failureReason: string | undefined;
				let verificationRecord: TemplateClusterRecord['verification'] =
					{ url: verificationUrl ?? group.representative, captured: verificationCaptured };

				if ( verificationCaptured ) {
					const realEntry = capturedEntry( verificationUrl )!;
					let verifiedHtml = '';
					const realHtml = readFileSync( resolve( input.outputDir, realEntry.html! ), 'utf8' );
					const verificationFeed = feedEntries.get( normalizedUrl( verificationUrl ) );
					feedVerified = feedVerified && ! missing && Boolean( verificationFeed && feedBodyEquivalent( realHtml, verificationFeed ) );
					const feedHtml = feedVerified && repFeed && verificationFeed ? await feedMemberDocument( repServerHtml, repFeed, verificationFeed ) : undefined;
					const verificationFetch = feedHtml !== undefined ? { html: feedHtml } : missing ? undefined : await serverDocument( verificationUrl );
					if ( verificationFetch && 'unavailable' in verificationFetch ) missing = { url: verificationUrl, reason: `verification member ${ verificationFetch.unavailable }` };
					const media = input.rewriteDerivedMedia && ! missing ? await renderDocument( verificationUrl ) : undefined;
					const mediaContext = { rewriteDerivedMedia: input.rewriteDerivedMedia, memberRenderedHtml: media && 'html' in media ? media.html : undefined };
					let memberHtml = verificationFetch && 'html' in verificationFetch ? verificationFetch.html : '';
					let derivation = missing ? undefined : deriveMemberDocument( { ...mediaContext, repServerHtml, repProcessedHtml, memberServerHtml: memberHtml, baseUrl: group.representative, templateIdentity: input.templateIdentity, styleNormalization: input.styleNormalization, featuredImages: { representative: repFeed?.image, member: verificationFeed?.image }, ...( feedHtml ? { contentSlotSelector, memberHeadSlotSelector: contentSource?.memberHeadSlotSelector } : {} ) } );
					if ( feedHtml && derivation && ( ! derivation.ok || ! compareDerivedWithCapture( { derivedHtml: derivation.html, realHtml, repServerHtml, memberServerHtml: memberHtml, styleNormalization: input.styleNormalization, runtimeStateClasses: input.runtimeStateClasses, baseUrl: group.representative } ).equal ) ) {
						feedVerified = false;
						diagnostics.push( { code: ROUTE_TEMPLATE_ESCALATED, url: verificationUrl, reason: 'feed template verification mismatch; using governed page acquisition for this cluster' } );
						const fallback = await serverDocument( verificationUrl );
						if ( 'unavailable' in fallback ) {
							sourceUnavailable( verificationUrl, `verification member ${ fallback.unavailable }` );
							continue;
						}
						memberHtml = fallback.html;
						derivation = deriveMemberDocument( { ...mediaContext, repServerHtml, repProcessedHtml, memberServerHtml: memberHtml, baseUrl: group.representative, templateIdentity: input.templateIdentity, styleNormalization: input.styleNormalization, featuredImages: { representative: repFeed?.image, member: verificationFeed?.image } } );
					}
					if ( derivation?.ok ) {
						const comparison = compareDerivedWithCapture( { derivedHtml: derivation.html, realHtml, repServerHtml, memberServerHtml: memberHtml, styleNormalization: input.styleNormalization, runtimeStateClasses: input.runtimeStateClasses, baseUrl: group.representative } );
						verificationRecord = { url: verificationUrl, captured: true, checks: { ...comparison.checks, ...( repFeed ? { feedBody: feedVerified } : {} ) }, equal: comparison.equal };
						serverCheck = { equal: comparison.equal, failing: Object.entries( comparison.checks ).filter( ( [ , ok ] ) => ! ok ).map( ( [ name ] ) => name ) };
						verified = comparison.equal;
						verifiedHtml = derivation.html;
						if ( ! comparison.equal ) {
							const failing = serverCheck.failing.join( ', ' );
							clusterFailure = { code: 'cluster_verification_mismatch', reason: `derived-vs-real comparison failed (${ failing })` };
							failureReason = `cluster verification failed its derived-vs-real comparison (${ failing })`;
						}
					} else if ( derivation ) {
						verificationRecord = { url: verificationUrl, captured: true };
						serverCheck = { gate: derivation.gate.code };
						clusterFailure = derivation.gate;
						failureReason = `cluster verification member failed the ${ derivation.gate.code } gate`;
					}
					// A runtime that rewrites server content per member fails the
					// server-document check. Light renders of the representative and
					// the verification member are then the slot pair: when the member
					// derived from them equals its real capture, every member derives
					// from its own light render.
					if ( ! verified ) {
						// A source that stopped answering gets no new renders.
						const render = ( url: string ) => missing ? withinWorkWindow( input.deferral?.held( url, 'rendered' ) ) : renderDocument( url );
						const [ repRender, memberRender ] = await Promise.all( [ render( group.representative ), render( verificationUrl ) ] );
						if ( repRender && memberRender && 'html' in repRender && 'html' in memberRender ) {
							const renderedDerivation = deriveMemberDocument( { ...mediaContext, documents: 'rendered', repServerHtml: repRender.html, repProcessedHtml, memberServerHtml: memberRender.html, baseUrl: group.representative, templateIdentity: input.templateIdentity, styleNormalization: input.styleNormalization } );
							const comparison = renderedDerivation.ok ? compareDerivedWithCapture( { derivedHtml: renderedDerivation.html, realHtml, repServerHtml: repRender.html, memberServerHtml: memberRender.html, styleNormalization: input.styleNormalization, baseUrl: group.representative } ) : undefined;
							if ( comparison?.equal && renderedDerivation.ok ) {
								verified = rendered = renderedEqual = true;
								verifiedHtml = renderedDerivation.html;
								repServerHtml = repRender.html;
								verificationRecord = { url: verificationUrl, captured: true, documents: 'rendered', checks: comparison.checks, equal: true };
							}
						}
					}
					if ( ! verified && failureReason ) diagnostics.push( { code: ROUTE_TEMPLATE_ESCALATED, url: verificationUrl, reason: failureReason, metrics: { clusterSize: group.size } } );
					if ( verified ) {
						const { mismatch, ...parts } = partitionInteractions( repProcessedHtml, verifiedHtml, repEntry.interactions, realEntry.interactions );
						interactions = parts;
						if ( mismatch ) process.stderr.write( `[template-clusters] ${ group.representative } interaction states differ (${ mismatch }); derived members keep those that verify on their own${ omittedPopups( interactions.unverified, new Set() ).map( popup => `, not ${ popup }` ).join( '' ) }\n` );
					}
				}
				if ( budget && ! timeLeft() ) { skipMembers(); continue; }
				if ( missing && ! verified ) {
					sourceUnavailable( missing.url, missing.reason );
					continue;
				}
				// The verdict is final here: record it so a failed cluster is visible
				// in the receipt, not only in the diagnostics.
				record.verification = verificationRecord;
				const verdict = decide( TEMPLATE_DECISION_TABLE.derivation.clusterVerification, { verificationCaptured, server: serverCheck, renderedEqual } );
				if ( ! ( 'verified' in verdict.outcome ) ) {
					for ( const url of members ) {
						const { code: gate, reason } = clusterFailure;
						record.escalated.push( { url, gate, reason } );
						escalations.push( { url, gate, reason, runtimeAnchor: 'runtimeAnchor' in clusterFailure ? clusterFailure.runtimeAnchor as SlotAnchor : undefined, slug: feedEntries.get( normalizedUrl( url ) )?.slug, clusterSize: group.size, record } );
						escalated++;
					}
					continue;
				}

				// Member documents are governed HTTP work; keep the governor's
				// concurrency busy ahead of the CPU-bound derivation.
				const phases: Record< string, number > = {};
				let phaseStart = 0;
				const lap = ( name: string ) => { phases[ name ] = ( phases[ name ] ?? 0 ) + Date.now() - phaseStart; phaseStart = Date.now(); };
				const memberDocuments = new Map< string, Promise< string | undefined > >();
				const memberDocument = ( index: number ): Promise< string | undefined > | undefined => {
					for ( let ahead = index; ahead < Math.min( members.length, index + ( budget ? 1 : input.governors.forOrigin( input.sourceUrl ).concurrency ) ); ahead++ ) {
						const next = members[ ahead ]!;
						const nextFeed = feedEntries.get( normalizedUrl( next ) );
						const synthesized = feedVerified && repFeed && nextFeed;
						if ( rendered ) void renderDocument( next );
						else if ( ! memberDocuments.has( next ) ) memberDocuments.set( next, synthesized ? Promise.resolve( feedMemberDocument( repServerHtml, repFeed, nextFeed ) ).catch( () => undefined ) : Promise.resolve( undefined ) );
						// Profile light renders are browser work: a narrower, memoized window.
						if ( ! synthesized && ahead < index + TEMPLATE_DEFERRAL_LIMITS.renderConcurrency ) for ( const render of profileRenders( next ) ) void renderDocument( next, render );
					}
					return memberDocuments.get( members[ index ]! );
				};
				for ( const [ index, url ] of members.entries() ) {
					if ( derivedInCluster >= maxDerivedMembers( feedEntries.size ) ) break;
					workRoutes = [ url ];
					if ( budget && ! timeLeft() ) { skip( url ); continue; }
					const memberFeed = feedEntries.get( normalizedUrl( url ) );
					phaseStart = Date.now();
					// A prefetched governed request can time out while derivation holds
					// the event loop; retry it once inline before the raw-page fallback.
					const feedHtml = await memberDocument( index ) ?? ( feedVerified && repFeed && memberFeed ? await Promise.resolve( feedMemberDocument( repServerHtml, repFeed, memberFeed ) ).catch( () => undefined ) : undefined );
					memberDocuments.delete( url );
					lap( 'memberDocument' );
					// The browser pass's deferral check already holds most member documents.
					const memberSource = rendered ? 'rendered' : 'server';
					// The deferral may have verified from the other source (a source whose
					// server HTML varies per request), so it need not hold this one.
					const response = feedHtml ? { html: feedHtml } : rendered ? await renderDocument( url ) ?? { unavailable: 'template work window exhausted' } : await serverDocument( url );
					const media = input.rewriteDerivedMedia ? await renderDocument( url ) : undefined;
					const mediaContext = { rewriteDerivedMedia: input.rewriteDerivedMedia, memberRenderedHtml: media && 'html' in media ? media.html : undefined };
					input.deferral?.release( url, memberSource );
					input.deferral?.release( url, 'rendered' );
					if ( budget && ! timeLeft() ) { skip( url ); continue; }
					if ( 'unavailable' in response ) {
						if ( input.browserSample && /^HTTP (404|410)$/.test( response.unavailable ) ) {
							diagnostics.push( { code: 'route_not_found', url, reason: response.unavailable } );
						}
						record.unavailable.push( { url, reason: response.unavailable } );
						unavailableCount++;
						continue;
					}
					const memberServerHtml = response.html;
					// A synthesized member is the representative's template by
					// construction: its key is compared outside the content slot.
					const slotSelector = feedHtml ? { contentSlotSelector, memberHeadSlotSelector: contentSource?.memberHeadSlotSelector } : {};
					const desktopDerivation = deriveMemberDocument( { ...mediaContext, documents: memberSource, repServerHtml, repProcessedHtml, memberServerHtml, baseUrl: group.representative, templateIdentity: input.templateIdentity, styleNormalization: input.styleNormalization, featuredImages: { representative: repFeed?.image, member: memberFeed?.image }, ...slotSelector } );
					// Profile server pairs apply to server-sourced members only:
					// synthesized and light-rendered documents are desktop documents.
					const memberProfileServers = new Map< string, { repServerHtml: string; memberServerHtml: string; clusterKeyDocuments: { repServerHtml: string; memberServerHtml: string } } >();
					let profileUnavailable: string | undefined;
					const profileMedia = new Map< string, string | undefined >();
					if ( desktopDerivation.ok && ! feedHtml && ! rendered ) {
						const fetched = new Map< string, Promise< { html: string } | { unavailable: string } > >();
						for ( const [ key, server ] of profileServers ) {
							if ( ! fetched.has( server.userAgent ) ) fetched.set( server.userAgent, serverDocument( url, server.userAgent ) );
							const document = await fetched.get( server.userAgent )!;
							if ( 'unavailable' in document ) { profileUnavailable = `${ key } server document ${ document.unavailable }`; break; }
							memberProfileServers.set( key, { repServerHtml: server.html, memberServerHtml: document.html, clusterKeyDocuments: { repServerHtml, memberServerHtml } } );
							if ( input.rewriteDerivedMedia ) {
								const media = await renderDocument( url, server.render );
								profileMedia.set( key, media && 'html' in media ? media.html : undefined );
							}
						}
					}
					for ( const render of profileRenders( url ) ) input.deferral?.release( url, 'rendered', render.id );
					for ( const { userAgent } of profileServers.values() ) input.deferral?.release( url, 'server', userAgent );
					if ( budget && ! timeLeft() ) { skip( url ); continue; }
					if ( profileUnavailable ) {
						record.unavailable.push( { url, reason: profileUnavailable } );
						unavailableCount++;
						continue;
					}
					const serverPair = ( key: string ) => {
						const pair = memberProfileServers.get( key );
						return pair ? { ...pair, ...( profileMedia.has( key ) ? { memberRenderedHtml: profileMedia.get( key ) } : {} ) } : { repServerHtml, memberServerHtml };
					};
					const mobileDerivation = desktopDerivation.ok && repProcessedMobileHtml !== undefined
						? deriveMemberDocument( { ...mediaContext, documents: memberSource, ...serverPair( 'mobile' ), repProcessedHtml: repProcessedMobileHtml, baseUrl: group.representative, templateIdentity: input.templateIdentity, styleNormalization: input.styleNormalization, featuredImages: { representative: repFeed?.image, member: memberFeed?.image }, ...slotSelector } )
						: undefined;
					const widthDerivations = mobileDerivation?.ok
						? repWidthDocuments.map( document => ( { ...document, derivation: deriveMemberDocument( { ...mediaContext, documents: memberSource, ...serverPair( document.key ), repProcessedHtml: document.html, baseUrl: group.representative, templateIdentity: input.templateIdentity, styleNormalization: input.styleNormalization, featuredImages: { representative: repFeed?.image, member: memberFeed?.image }, ...slotSelector } ) } ) )
						: [];
					const derivation = [ mobileDerivation, ...widthDerivations.map( width => width.derivation ) ].find( candidate => candidate && ! candidate.ok ) ?? desktopDerivation;
					lap( 'derive' );
					if ( ! derivation.ok ) {
						// A gate failure is an escalation, not a loss: the member falls
						// back to HTTP acquisition after derivation, or keeps its
						// budget-omission row with the gate named for the next run.
						record.escalated.push( { url, gate: derivation.gate.code, reason: derivation.gate.reason } );
						escalations.push( { url, gate: derivation.gate.code, reason: derivation.gate.reason, runtimeAnchor: derivation.gate.runtimeAnchor, slug: memberFeed?.slug, clusterSize: group.size, record } );
						escalated++;
						continue;
					}
					// Template dependencies take the captured-resource stage over the
					// same store (§3.1 step 3). Slot media is queued for the media
					// stage instead of downloaded inline (#1701).
					// The derived document keeps the source's `<base href>`; its slot
					// media resolves against that base, as the browser's baseURI does.
					const dependencyBase = authoredBaseUrl( derivation.html, url );
					const dependencies = ( html: string, references: readonly string[] ) => store.captureDomDependencies( html, dependencyBase, { deferMedia, references } );
					if ( budget && ! timeLeft() ) { skip( url ); continue; }
					await dependencies( derivation.html, derivation.references );
					const memberPath = `${ DERIVED_DOCUMENT_DIRECTORY }${ slugify( url ) }.html`;
					const memberFile = resolve( input.outputDir, memberPath );
					mkdirSync( dirname( memberFile ), { recursive: true } );
					writeFileSync( memberFile, derivation.html );
					let memberMobilePath: string | undefined;
					if ( mobileDerivation?.ok ) {
						await dependencies( mobileDerivation.html, mobileDerivation.references );
						memberMobilePath = `${ DERIVED_DOCUMENT_DIRECTORY }${ slugify( url ) }.mobile.html`;
						writeFileSync( resolve( input.outputDir, memberMobilePath ), mobileDerivation.html );
					}
					const widthProfiles: NonNullable< import('../screenshot/manifest-queue.js').ManifestEntry[ 'profiles' ] > = {};
					for ( const { key, profile, derivation: widthDerivation } of widthDerivations ) {
						if ( ! widthDerivation.ok ) continue;
						await dependencies( widthDerivation.html, widthDerivation.references );
						const widthPath = `${ DERIVED_DOCUMENT_DIRECTORY }${ slugify( url ) }.${ key }.html`;
						writeFileSync( resolve( input.outputDir, widthPath ), widthDerivation.html );
						widthProfiles[ key ] = { ...profile, html: widthPath };
					}
					lap( 'dependencies' );
					if ( budget && ! timeLeft() ) { skip( url ); continue; }
					const slug = await queue.claimSlug( memberFeed?.slug ?? slugify( url ) );
					const capturedAtNow = new Date().toISOString();
					const repProfile = repEntry.profiles?.desktop;
					// Each menu and dialog the verification member confirmed carries over
					// to the member; of the others, only site chrome identical to the
					// representative's keeps its dropdowns and menus. The report is
					// the member's own: consumers key reports by `sourceUrl`, so the
					// representative's would stack every member's states onto it (#2481).
					const carried = new Set< string >();
					const kept = [ { report: interactions.verified, projectionVerified: true }, { report: interactions.unverified, projectionVerified: false } ].flatMap( ( { report, projectionVerified } ) => {
						if ( decide( TEMPLATE_DECISION_TABLE.derivation.memberInteractions, { projectionVerified } ).outcome === 'projected' ) return projectInteractionReport( repProcessedHtml, derivation.html, report, carried ) ?? [];
						const chrome = chromeInteractionStates( repProcessedHtml, derivation.html, report );
						for ( const { trigger } of chrome ? openedPopups( chrome ) : [] ) carried.add( trigger.selector );
						return chrome ?? [];
					} );
					const projectedInteractions = kept.length ? { ...kept[ 0 ]!, states: kept.flatMap( report => report.states ) } : undefined;
					for ( const popup of omittedPopups( repEntry.interactions, carried ) ) diagnostics.push( { code: INTERACTION_UNREPLAYABLE_CODE, url, unit: 'block', severity: 'warning', reason: `${ popup } of the template page is left out: nothing proves what it holds on this page` } );
					const memberInteractions = projectedInteractions && { ...projectedInteractions, sourceUrl: url };
					const repMobileProfile = memberMobilePath ? repEntry.profiles?.mobile : undefined;
					if ( budget && ! timeLeft() ) { skip( url ); continue; }
					await queue.updateEntry( url, {
						slug,
						html: memberPath,
						...( memberMobilePath ? { mobileHtml: memberMobilePath } : {} ),
						capturedAt: capturedAtNow,
						// As for a captured document: export resolves references against
						// this base. Without it `//host/font.woff2` stays relative, and a
						// style every other route shares ships inline in this one.
						documents: Object.fromEntries( [ 'desktop', ...( memberMobilePath ? [ 'mobile' ] : [] ), ...Object.keys( widthProfiles ) ].map( key => [ key, { url, baseUrl: dependencyBase } ] ) ),
						...( repProfile ? { profiles: { desktop: { ...repProfile, html: memberPath }, ...( repMobileProfile ? { mobile: { ...repMobileProfile, html: memberMobilePath } } : {} ), ...widthProfiles } } : {} ),
						...( memberMobilePath && repEntry.deviceMode ? { deviceMode: repEntry.deviceMode } : {} ),
						...( memberMobilePath && repEntry.fluidMobile ? { fluidMobile: repEntry.fluidMobile } : {} ),
						...( repEntry.fluid ? { fluid: repEntry.fluid } : {} ),
						...( memberInteractions ? { interactions: memberInteractions } : {} ),
					} as import('../screenshot/manifest-queue.js').ManifestEntry );
					lap( 'manifest' );
					diagnostics.push( {
						code: ROUTE_TEMPLATE_DERIVED, url, reason: `derived from cluster ${ group.id } representative ${ group.representative }`,
						unit: 'route', severity: 'warning',
						metrics: {
							clusterSize: group.size,
							verifiedSamples: verificationCaptured ? 1 : 0,
							slots: derivation.stats.slots,
							subtreeSlots: derivation.stats.subtreeSlots,
							...( derivation.unobservedSlots > 0 ? { unobservedSlots: derivation.unobservedSlots } : {} ),
						},
					} );
					if ( derivation.unobservedSlots > 0 ) diagnostics.push( { code: TEMPLATE_SLOT_RUNTIME_UNOBSERVED, url, reason: `${ derivation.unobservedSlots } slot(s) hold data-* swapped media whose rendered URL capture never observed`, unit: 'block', severity: 'warning' } );
					record.derived.push( { url, slots: derivation.stats.slots, subtreeSlots: derivation.stats.subtreeSlots } );
					budget?.deliverDerived( url );
					derivedUrls.push( url );
					documentUrls.add( url );
					documentIdentities.set( normalizedUrl( url ), url );
					derivedInCluster++;
				}
				await store.flush();
				const queued = enqueueMedia( input.outputDir, deferredMedia, input.resolveImageOriginal );
				if ( Object.keys( phases ).length ) process.stderr.write( `[timing] template-cluster ${ group.id } members ${ JSON.stringify( phases ) }\n` );
				deferredMedia.clear();
				process.stderr.write( `[template-clusters] cluster ${ group.id }: ${ queued } media queued, derived ${ record.derived.length }, escalated ${ record.escalated.length }, ${ Date.now() - startedAt }ms\n` );
			} catch ( error ) {
				// One cluster's derivation failure degrades only that cluster: the
				// members keep their budget-omission rows (#761).
				diagnostics.push( { code: ROUTE_TEMPLATE_ESCALATED, url: group.representative, reason: `cluster derivation unavailable: ${ error instanceof Error ? error.message : String( error ) }` } );
			}
		}
	} finally {
		workRoutes = [];
		await queue.flush().catch( () => {} );
	}

	if ( derivedUrls.length === derivedBefore ) break;
	}
	// Omitted means never attempted: a manifest entry (a document, a failure,
	// a redirect, a 404) carries its own explanation, and a derived route has one.
	// Under a template sample, a grouped member is a sampling omission, not a budget one.
	const sampleMembers = new Set( input.browserSample ? input.report.groups.flatMap( group => group.members.map( normalizedUrl ) ) : [] );
	const lateSampled: RouteDiagnostic[] = [];
	const budgetOmissions = new Map< string, string >();
	for ( const [ identity, url ] of linkedTargets ) {
		// A route grouping proved a file (#2598) or an image view is a link to a resource, never a page.
		if ( ! capturedEntry( url ) && ! input.aliasUrls?.has( identity ) && ! sourceNonDocument( input.report, url ) && ! input.imageViews?.get( url ) ) {
			if ( sampleMembers.has( identity ) ) lateSampled.push( { code: ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, url: documentRequestUrl( url ), reason: TEMPLATE_SAMPLE_OMISSION.member } );
			else budgetOmissions.set( identity, url );
		}
	}
	diagnostics.push( ...lateSampled );
	enqueueMedia( input.outputDir, deferredMedia, input.resolveImageOriginal );

	// Escalated members fall back to the adapter's governed HTTP acquisition
	// and ship as HTTP-captured routes; only a failed fallback stays omitted.
	const acquiredSet = new Set< string >();
	const fallbackFailures = new Map< string, string >();
	const runtimeResults = new Map< string, { observed: boolean; reason?: string } >();
	const fallbackStage = decide( TEMPLATE_DECISION_TABLE.fallback.stage, {
		blockedClient: Boolean( input.governors.forOrigin( input.sourceUrl ).blockedClient ), acquisition: Boolean( input.acquisition ),
		escalations: escalations.length, sharedPass: Boolean( input.acquireRemaining ), derivationRan: true, acquireBrowserOmissions: false,
	} ).outcome;
	if ( fallbackStage === 'run' && input.acquisition ) {
		const { acquireEscalatedMembers } = await import( './fallback.js' );
		const fallbackQueue = new ManifestQueue( manifestPath );
		await fallbackQueue.init();
		try {
			// A canonical target queued for this same HTTP pass can still fail.
			// Only skip a fallback request when its destination is already held.
			const heldAliases = new Set< string >();
			for ( const [ identity, alias ] of frontierAliases ) {
				if ( isCaptured( alias.canonicalUrl ) ) heldAliases.add( identity );
			}
			const fallback = input.acquireRemaining ? await input.acquireRemaining( escalations, lateSampled, heldAliases ) : await acquireEscalatedMembers( {
				outputDir: input.outputDir, sourceUrl: input.sourceUrl, routeScope: input.routeScope, profile: input.acquisition,
				governors: input.governors, members: escalations, queue: fallbackQueue, maxTotalBytes: input.maxTotalBytes, routeBudget: budget,
				runtimeRenderBudgetMs: input.runtimeRenderBudgetMs ?? runtimeRenderBudgetMs( input.timeBudgetMs ),
				cleanupPolicy: input.cleanupPolicy,
			} );
			for ( const url of fallback.acquired ) acquiredSet.add( url );
			for ( const [ url, result ] of fallback.runtime ) runtimeResults.set( url, result );
			for ( const [ url, reason ] of fallback.failed ) fallbackFailures.set( url, reason );
			diagnostics.push( ...fallback.diagnostics );
		} catch ( error ) {
			for ( const member of escalations ) fallbackFailures.set( member.url, error instanceof Error ? error.message : String( error ) );
		} finally {
			if ( ! input.acquireRemaining ) await fallbackQueue.flush().catch( () => {} );
		}
	}
	// HTTP fallback writes to a separate manifest queue. Its successful writes
	// can supply a canonical target or settle a link in their own right.
	const acquiredIdentities = new Set( [ ...acquiredSet ].map( normalizedUrl ) );
	const canonicalAliases: CanonicalRouteAlias[] = [];
	for ( const [ identity, url ] of budgetOmissions ) {
		if ( acquiredIdentities.has( identity ) ) continue;
		const alias = frontierAliases.get( identity );
		if ( alias && ( isCaptured( alias.canonicalUrl ) || acquiredIdentities.has( normalizedUrl( alias.canonicalUrl ) ) ) ) {
			canonicalAliases.push( alias );
			continue;
		}
		diagnostics.push( { code: ROUTE_OMITTED_BY_BUDGET, url: documentRequestUrl( url ), reason: input.browserSample
			? 'post-capture linked route was not grouped within the frontier grouping limits'
			: 'post-capture linked route exceeds the browser capture budget' } );
	}
	diagnostics.push( ...[ ...budgetSkips ].filter( ( [ key, row ] ) => ! isCaptured( row.url ) && ! acquiredIdentities.has( key ) ).map( ( [ , row ] ) => row ) );
	const httpAcquiredUrls: string[] = [];
	for ( const member of escalations ) {
		const isRuntimeGate = member.gate === 'runtime_mount_member_keyed';
		const runtime = runtimeResults.get( member.url ) ?? ( isRuntimeGate ? { observed: false, reason: `unobserved runtime mount: ${ member.reason }; runtime render unavailable` } : undefined );
		const gate = `failed the ${ member.gate } gate: ${ member.reason }${ runtime && ! runtime.observed ? `; ${ runtime.reason }` : '' }`;
		const entry = member.record.escalated.find( row => row.url === member.url );
		if ( acquiredSet.has( member.url ) ) {
			httpAcquiredUrls.push( member.url );
			if ( entry ) entry.fallback = { acquired: true, ...( runtime ? { reason: runtime.observed ? 'runtime mount observed through bounded browser render' : runtime.reason } : {} ) };
			diagnostics.push( { code: ROUTE_TEMPLATE_ESCALATED, url: member.url, reason: `${ gate }; ${ runtime ? runtime.observed ? 'runtime mount observed through bounded browser render' : runtime.reason : `captured through governed HTTP acquisition (${ input.acquisition!.id })` }`, unit: 'route', severity: 'warning', metrics: { clusterSize: member.clusterSize } } );
			continue;
		}
		const failure = input.acquisition ? fallbackFailures.get( member.url ) ?? 'source client blocked' : undefined;
		if ( entry && ( failure || runtime ) ) entry.fallback = { acquired: false, reason: [ failure, runtime?.reason ].filter( Boolean ).join( '; ' ) };
		diagnostics.push( { code: ROUTE_TEMPLATE_ESCALATED, url: member.url, reason: failure ? `${ gate }; HTTP fallback failed: ${ failure }` : gate, metrics: { clusterSize: member.clusterSize } } );
	}

	// The receipt this run writes replaces the one that listed reused members.
	for ( const prior of reusedClusters ) {
		const reused = prior.derived.filter( member => reusedUrls.includes( member.url ) );
		if ( ! reused.length ) continue;
		const record = clusters.find( cluster => cluster.key === prior.key && cluster.shape === prior.shape );
		if ( record ) record.derived.unshift( ...reused );
		else clusters.push( { ...prior, derived: reused, escalated: [], unavailable: [] } );
	}

	const receipt: TemplateClustersReceipt = {
		schema: TEMPLATE_CLUSTERS_SCHEMA,
		fingerprint: { version: ( await import( './fingerprint.js' ) ).TEMPLATE_FINGERPRINT_VERSION },
		sourceUrl: input.sourceUrl,
		derivedCount: derivedUrls.length,
		escalatedCount: escalated,
		...( input.acquisition ? { httpAcquiredCount: httpAcquiredUrls.length } : {} ),
		unavailableCount,
		clusters,
	};
	writeTemplateClusters( input.outputDir, receipt );
	return {
		summary: { derived: derivedUrls.length, derivedUrls, escalated, unavailable: unavailableCount, httpAcquired: httpAcquiredUrls.length, httpAcquiredUrls },
		canonicalAliases,
		diagnostics,
		receipt,
		receiptSummary: { report: TEMPLATE_CLUSTERS_FILE, derived: derivedUrls.length, escalated, httpAcquired: httpAcquiredUrls.length, unavailable: unavailableCount, clusters: clusters.length },
	};
}
