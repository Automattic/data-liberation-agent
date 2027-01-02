/**
 * The browser pass's linked-route hooks: what happens when the rendered
 * frontier admits routes the plan never listed.
 *
 *   filterLinkedRouteOmissions  confirm and remove generated pages before admission
 *   probeLinkedRouteAliases  server-HTML canonical probes for linked candidates
 *   groupLinkedRoutes        bounded frontier template grouping (template clusters)
 *   prioritizePendingRoutes  pending-route order under time admission or clusters
 *   templateSample           template-sample browser admission (routeLimit 'templates')
 *
 * Each hook records into the shared route plan: canonical aliases and their
 * diagnostics, and the cluster ranking groups a frontier round admitted.
 * In template sampling, grouping shares work limits across batches so a late
 * link can still seed its template while those limits allow.
 */
import { platformOmittedRoutes } from '../capture-usability.js';
import { scopedRouteKey } from '../url/route-scope.js';
import { actionUrlExclusion, platformRuntimeExclusion } from '../url/action-url.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import { safeFetch } from '../media-fetch/safe-fetch.js';
import { probeCanonicalRouteAliases } from '../route-aliases.js';
import { NON_DOCUMENT_URL } from '../screenshot/linked-frontier.js';
import type { ScreenshotOpts } from '../screenshot/types.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { decide, frontierGroupingLimits as templateFrontierLimits, frontierRoundLimits, frontierRouteAllowance, rankTemplateClusterRoutes, templateClusterRankingGroups, templateSampleRefusal, TEMPLATE_DECISION_TABLE } from '../template-grouping/decisions.js';
import { structuredMemberShape } from '../template-grouping/derivation.js';
import type { BrowserPassConfig } from './config.js';
import type { EntrySource } from './entry-source.js';
import { canonicalAliasDiagnostic, entryIsDocument, provenNonDocument, type RoutePlan } from './route-plan.js';

type LinkedRouteHooks = Pick< ScreenshotOpts, 'filterLinkedRouteOmissions' | 'probeLinkedRouteAliases' | 'linkedCanonicalAliases' | 'limit' | 'templateSample' | 'nonPage' | 'groupLinkedRoutes' | 'prioritizePendingRoutes' >;

export function linkedRouteHooks( config: BrowserPassConfig, source: EntrySource, plan: RoutePlan, governors: SourceRequestGovernors ): LinkedRouteHooks {
	const { sourceUrl, adapter, routeScope } = source;
	const aliasInventory = new Set( plan.inventoryUrls );
	// Aliases the inventory probe proved are already recorded; a link to one adds no second record.
	const aliasOffered = new Set< string >( plan.aliases.map( ( { url } ) => documentRequestUrl( url ) ) );
	const routeKey = ( url: string ) => scopedRouteKey( url, routeScope );
	const omitted = new Set( platformOmittedRoutes( plan.discoveryDiagnostics ).map( routeKey ) );
	const probeOmissions = plan.probeOmissions;
	return {
		...( probeOmissions ? {
			filterLinkedRouteOmissions: async ( urls: string[] ) => {
				const remaining = urls.filter( url => ! omitted.has( routeKey( url ) ) );
				const rows = await probeOmissions( remaining.filter( url => ! actionUrlExclusion( url ) && ! platformRuntimeExclusion( url, sourceUrl, adapter.runtimePaths ) ) );
				for ( const row of rows ) {
					const key = routeKey( row.url );
					if ( ! omitted.has( key ) ) plan.discoveryDiagnostics.push( row );
					omitted.add( key );
				}
				return remaining.filter( url => ! omitted.has( routeKey( url ) ) );
			},
		} : {} ),
		probeLinkedRouteAliases: async ( candidates: string[] ) => {
			for ( const url of candidates ) aliasInventory.add( url );
			const candidateUrls = candidates.filter( url => ! aliasOffered.has( documentRequestUrl( url ) ) && ! actionUrlExclusion( url ) && ! platformRuntimeExclusion( url, sourceUrl, adapter.runtimePaths ) );
			for ( const url of candidateUrls ) aliasOffered.add( documentRequestUrl( url ) );
			const aliases = source.staticFileAliases
				? await source.staticFileAliases.aliases( candidateUrls, routeScope )
				: ( await probeCanonicalRouteAliases( {
					sourceUrl, urls: [ ...aliasInventory ], candidateUrls, routeScope,
				}, { fetch: ( url, opts ) => safeFetch( url, { ...opts, governors } ) } ) ).aliases;
			plan.aliases.push( ...aliases );
			for ( const alias of aliases ) plan.discoveryDiagnostics.push( canonicalAliasDiagnostic( alias ) );
			return aliases;
		},
		...( plan.aliases.length ? { linkedCanonicalAliases: plan.aliases } : {} ),
		// The same budget bounds linked-page admissions, so the frontier cannot
		// push the total past it. A template sample has no count: a linked route
		// enters the browser only when it seeds a group frontier grouping admitted.
		...( config.routeLimit === 'templates' ? { templateSample: templateSampleAdmission( plan, config.templateClusters ) }
			: config.routeLimit !== undefined ? { limit: config.routeLimit } : {} ),
		...frontierGrouping( config, source, plan, governors ),
		// Grouping (inventory or frontier) proved these files (#2598) or image views, not pages.
		...( plan.templateGrouping?.report ? { nonPage: ( url: string ) => provenNonDocument( plan.templateGrouping?.report, source )?.( url )
			? { code: NON_DOCUMENT_URL, reason: 'source response is not an HTML document' } : plan.imageViews?.diagnostic( url ) } : {} ),
		...( config.timeBudget?.projectAdmission || config.templateClusters ? {
			prioritizePendingRoutes: ( pending: string[] ) => {
				if ( config.templateClusters ) return rankTemplateClusterRoutes( pending, sourceUrl, plan.clusterRankingGroups, plan.navigationTargets, plan.contentSource?.termName.bind( plan.contentSource ), plan.catalog );
				const pendingRoutes = new Set( pending );
				const promoted = [ ...plan.prunedInventoryUrls.filter( url => plan.navigationTargets.has( normalizedUrl( url ) ) ), ...( plan.templateGrouping?.representatives ?? [] ) ].filter( url => pendingRoutes.has( url ) );
				const promotedRoutes = new Set( promoted );
				return [ ...promotedRoutes, ...pending.filter( url => ! promotedRoutes.has( url ) ) ];
			},
		} : {} ),
	};
}

/** Linked-route admission for `routeLimit: 'templates'`, against the groups as they grow. */
function templateSampleAdmission( plan: RoutePlan, clusters: boolean ): ( url: string ) => string | undefined {
	const browser = new Set( plan.urls.map( normalizedUrl ) );
	return url => {
		const refusal = templateSampleRefusal( url, plan.templateGrouping?.report?.groups ?? [], clusters ? plan.clusterRankingGroups : [], browser );
		if ( refusal === undefined ) browser.add( normalizedUrl( url ) );
		return refusal;
	};
}

/**
 * Source evidence already renders the entrypoint. Promote its client-only menu
 * before subsequent admissions, without opening another browser page. Frontier
 * grouping shares the bounded HTTP fingerprint implementation and source
 * governors with inventory grouping. Never use whole-inventory limits.
 */
function frontierGrouping( config: BrowserPassConfig, source: EntrySource, plan: RoutePlan, governors: SourceRequestGovernors ): Pick< ScreenshotOpts, 'groupLinkedRoutes' > {
	const limits = config.templateClusters ? templateFrontierLimits( config.timeBudgetMs ) : undefined;
	const report = plan.templateGrouping?.report;
	if ( ! config.templateClusters || ! report || ! limits ) return {};
	const { sourceUrl, adapter, routeScope } = source;
	const offered = new Set< string >();
	let rounds = 0;
	let remaining = frontierRouteAllowance( limits );
	// In a template sample each new fingerprint can require a browser seed.
	// Bound grouping by the work it spends, not by how many batches the browser
	// happens to deliver: a fourth batch can contain the first links to a template.
	const sampleBytes = config.routeLimit === 'templates' ? { spent: 0 } : undefined;
	// Time spent grouping. Pages render between rounds, so elapsed time would
	// refuse a link only because the capture was slow to reach it.
	let spentMs = 0;
	return {
		groupLinkedRoutes: async ( candidates: string[] ) => {
			const grouped = new Set( report.groups.flatMap( group => group.members ) );
			const staticTargets = source.staticFileAliases ? new Map( plan.aliases.filter( alias => alias.staticFiles ).map( alias => [ alias.url, alias.canonicalUrl ] ) ) : undefined;
			const targets = staticTargets ? [ ...new Set( candidates.map( url => staticTargets.get( url ) ?? url ) ) ] : candidates;
			const urls = targets.filter( url => ! plan.aliases.some( alias => alias.url === url ) && ! grouped.has( url ) && ! offered.has( url ) && ! actionUrlExclusion( url ) && ! platformRuntimeExclusion( url, sourceUrl, adapter.runtimePaths ) ).slice( 0, remaining );
			const startedAt = Date.now();
			const deadline = startedAt + limits.timeBudgetMs - spentMs;
			if ( sampleBytes && sampleBytes.spent >= limits.maxTotalBytes ) return;
			if ( decide( TEMPLATE_DECISION_TABLE.grouping.frontierRound, {
				candidates: urls.length, round: rounds, maxRounds: sampleBytes ? Number.POSITIVE_INFINITY : undefined,
				now: startedAt, deadline, requiresCluster: false, hasCluster: true,
			} ).outcome !== 'extend' ) return;
			rounds++;
			remaining -= urls.length;
			for ( const url of urls ) offered.add( url );
			try {
				const { extendTemplateGroups } = await import( '../template-grouping/fingerprint.js' );
				await extendTemplateGroups( report, {
					sourceUrl, urls, routeScope, governors, entryIsDocument: entryIsDocument( source ), imageViews: plan.imageViews,
					preserveStaticRoutes: Boolean( source.staticFileAliases ),
					styleNormalization: adapter.templateStyleNormalization, templateIdentity: adapter.templateIdentity, runtimeStateClasses: adapter.runtimeStateClasses,
					limits: {
						...frontierRoundLimits( limits, urls.length, deadline, Date.now() ),
						...( sampleBytes ? { maxTotalBytes: limits.maxTotalBytes } : {} ),
					},
					byteUsage: sampleBytes,
				}, true );
				const aliases = report.frontier?.canonicalAliases ?? [];
				plan.aliases.push( ...aliases );
				for ( const alias of aliases ) plan.discoveryDiagnostics.push( canonicalAliasDiagnostic( alias ) );
				// Rank pending work against the groups this frontier pass admitted.
				plan.clusterRankingGroups = templateClusterRankingGroups( report.groups, structuredMemberShape( plan.contentSource, plan.contentEntries ) );
				return aliases;
			} catch ( error ) {
				process.stderr.write( `[template-groups] frontier grouping unavailable: ${ error instanceof Error ? error.message : String( error ) }\n` );
			} finally {
				spentMs += Date.now() - startedAt;
			}
		},
	};
}
