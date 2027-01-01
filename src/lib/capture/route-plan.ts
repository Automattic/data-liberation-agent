/**
 * Route-plan phase: which routes the run captures, in which order.
 *
 *   discoverRoutes  adapter discovery, structured content, scope and action
 *                   exclusions, canonical-alias pruning
 *   selectRoutes    template grouping and its source cooldown, entry navigation
 *                   priority, numeric or template-sample admission, and omission diagnostics
 *
 * The plan is shared state for the rest of the run: the browser pass adds
 * navigation targets, canonical aliases, discovery diagnostics and frontier
 * cluster groups to it as linked pages are admitted.
 */
import type { PlatformAdapter } from '../../types.js';
import type { CaptureProvenance } from '../capture-provenance.js';
import { captureProvenance } from '../capture-provenance.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import { structuredTermArchiveUrls } from '../content-index.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import { isNonDocumentUrl, normalizeDiscoveredRoutes } from '../extraction/sitemap.js';
import { extractNavigationLandmarkLinks } from '../html-extract/index.js';
import { probeCanonicalRouteAliases, ROUTE_ALIAS_CANONICAL, ROUTE_ALIAS_IDENTICAL_DOCUMENT, type CanonicalRouteAlias } from '../route-aliases.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, routeBudgetReason, selectRouteBudget } from '../route-budget.js';
import { SOURCE_REQUEST_GOVERNOR_DEFAULTS, type SourceRequestGovernors } from '../source-request-governor.js';
import { rankTemplateClusterRoutes, selectTemplateSample, sourceNonDocument, templateClusterRankingGroups, TEMPLATE_SAMPLE_OMISSION, type CatalogRouteSignals, type UnfingerprintedReason } from '../template-grouping/decisions.js';
import { ImageViews } from '../template-grouping/image-views.js';
import { groupInventoryTemplates, recordTemplateSelection, structuredMemberShape } from '../template-grouping/derivation.js';
import { actionUrlExclusion, platformRuntimeExclusion } from '../url/action-url.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import { isSourceCaptureUrl } from '../screenshot/absent-document.js';
import { declaresDocument } from '../screenshot/absent-document.js';
import { NON_DOCUMENT_URL } from '../screenshot/linked-frontier.js';
import { RouteSpellings, routeInScope } from '../url/route-scope.js';
import type { RoutePlanConfig } from './config.js';
import type { EntrySource } from './entry-source.js';
import { routeOmissionProbe } from './route-omissions.js';
import type { CaptureProgressClock } from './progress.js';

type StructuredContentSource = NonNullable< PlatformAdapter['structuredContent'] >;
type StructuredContent = Awaited< ReturnType< StructuredContentSource['enumerate'] > >;
type TemplateGrouping = Awaited< ReturnType< typeof groupInventoryTemplates > >;

interface CaptureInventory {
	siteMeta?: { title?: string };
	urls?: Array< { url: string } >;
	diagnostics?: Array< { code: DiagnosticCode; url: string; reason: string } >;
}

/** The discovered inventory, before the budget selects from it. */
export interface DiscoveredRoutes {
	title?: string;
	/** Adapter, scope and structured-content diagnostics, then action and scope exclusions. */
	diagnostics: Array< { code: DiagnosticCode; url: string; reason: string } >;
	contentSource?: StructuredContentSource;
	structuredContent?: StructuredContent;
	contentEntries: StructuredContent['entries'];
	/** Every in-scope route, entrypoint first, canonical aliases included. */
	inventoryUrls: string[];
	/** `inventoryUrls` without the routes proven aliases of another inventory route. */
	prunedInventoryUrls: string[];
	aliases: CanonicalRouteAlias[];
	/** The published address each route is requested at; later phases add the links they find. */
	spellings: RouteSpellings;
	probeOmissions?: ReturnType< typeof routeOmissionProbe >;
}

export interface RoutePlan extends DiscoveredRoutes {
	provenance: CaptureProvenance;
	templateGrouping?: TemplateGrouping;
	/** Routes proven to show one image of a linking page; later grouping passes add to it. Absent when nothing is grouped. */
	imageViews?: ImageViews;
	/** Entry navigation targets, normalized; the browser pass adds rendered ones. */
	navigationTargets: Set< string >;
	/** Catalog page types cluster ranking reserves budget for (#2482); absent without product routes. */
	catalog?: CatalogRouteSignals;
	/** Template-cluster ranking groups; frontier grouping replaces them. */
	clusterRankingGroups: ReturnType< typeof templateClusterRankingGroups >;
	/** The routes the budget selected, entrypoint first. */
	urls: string[];
	/** Receipt counts from template grouping, as the initial selection recorded them. */
	templateGroups?: Awaited< ReturnType< typeof recordTemplateSelection > >;
	/** Discovery diagnostics; the browser pass appends linked canonical aliases. */
	discoveryDiagnostics: RouteDiagnostic[];
}

/** Catalog page types from structured content: present only when entries carry product rows. */
function catalogSignals( sourceUrl: string, contentSource: StructuredContentSource | undefined, structuredContent: StructuredContent | undefined, entries: StructuredContent['entries'] ): CatalogRouteSignals | undefined {
	const products = entries.filter( entry => entry.product ).map( entry => entry.permalink );
	if ( ! contentSource || ! products.length ) return undefined;
	const absolute = ( route: string ) => new URL( route, sourceUrl ).href;
	const cart = contentSource.storePages?.find( page => page.role === 'cart' )?.route;
	return {
		products,
		listings: ( structuredContent?.categories ?? [] ).map( category => absolute( category.source_route ) ),
		termName: contentSource.termName.bind( contentSource ),
		...( cart ? { cart: absolute( cart ) } : {} ),
	};
}

export function canonicalAliasDiagnostic( { url, canonicalUrl, identicalDocument, staticFiles }: CanonicalRouteAlias ): RouteDiagnostic {
	return identicalDocument ? {
		code: ROUTE_ALIAS_IDENTICAL_DOCUMENT, url: documentRequestUrl( url ),
		reason: `Route skipped before capture: its server HTML is byte-identical to ${ documentRequestUrl( canonicalUrl ) }, another inventory route`,
	} : {
		code: staticFiles ? 'route_alias_static_query' : ROUTE_ALIAS_CANONICAL, url: documentRequestUrl( url ),
		reason: staticFiles
			? `Route skipped before capture: the query does not select a different static file from ${ canonicalUrl }`
			: `Route skipped before capture: its server-HTML rel=canonical resolves to ${ documentRequestUrl( canonicalUrl ) }, another inventory route`,
	};
}

export async function discoverRoutes( config: RoutePlanConfig, source: EntrySource, governors: SourceRequestGovernors, progress: CaptureProgressClock ): Promise< DiscoveredRoutes > {
	const { sourceUrl, adapter, routeScope } = source;
	progress.emit( { phase: 'discovering', url: sourceUrl } );
	const inventory = ( await adapter.discover( sourceUrl, {
		outputDir: config.outputDir,
		entryHtml: source.entryHtml,
		resume: config.resume,
	} ) ) as CaptureInventory;
	process.stderr.write( `[timing] discovery ${ Date.now() - progress.phaseStartedAt }ms\n` );
	// Route discovery and portable content export need this even without clustering.
	const contentSource = adapter.structuredContent;
	const structuredContent = contentSource ? await contentSource.enumerate( sourceUrl, { governors, inventory } ) : undefined;
	const contentEntries = structuredContent?.entries ?? [];
	if ( structuredContent ) process.stderr.write( `[timing] structured content ${ adapter.id }: ${ contentEntries.length } entries, ${ structuredContent.diagnostics.length } diagnostics, ${ Date.now() - progress.phaseStartedAt }ms\n` );
	inventory.diagnostics = [ ...source.scopeDiagnostics, ...( inventory.diagnostics ?? [] ), ...( structuredContent?.diagnostics ?? [] ) ];
	const sourceRoute = documentRequestUrl( sourceUrl );
	// Action URLs and declared runtime paths leave before the budget sees them, so they never
	// spend, and never appear as omitted, failed or missing routes.
	const excludedActions = new Map< string, { code: DiagnosticCode; url: string; reason: string } >();
	// Term archives are addresses the adapter composes, so a spelling the
	// source published for the same route comes first.
	const spellings = new RouteSpellings( routeScope, [
		sourceUrl, ...contentEntries.map( entry => entry.permalink ), ...( inventory.urls ?? [] ).map( entry => entry.url ),
	] );
	const candidates = await normalizeDiscoveredRoutes( [
		sourceUrl,
		...contentEntries.map( entry => entry.permalink ),
		...( contentSource ? structuredTermArchiveUrls( contentEntries, contentSource ) : [] ),
		...( inventory.urls ?? [] )
			.map( ( entry ) => entry.url )
			.filter( ( url ) => {
				if ( ! routeInScope( url, routeScope ) ) {
					excludedActions.set( url, { code: 'route_outside_adapter_scope', url, reason: 'Route is outside the adapter-owned site route scope' } );
					return false;
				}
				if ( documentRequestUrl( url ) === sourceRoute ) return false;
				const action = platformRuntimeExclusion( url, sourceUrl, adapter.runtimePaths ) ?? actionUrlExclusion( url );
				if ( action ) excludedActions.set( action.url, action );
				if ( action ) return false;
				// A sitemap can list files. Their address already says so, as it
				// does for a link: do not wait for a response that may fail.
				if ( isNonDocumentUrl( url ) ) {
					const file = documentRequestUrl( url );
					excludedActions.set( file, { code: NON_DOCUMENT_URL, url: file, reason: 'URL identifies a non-document resource' } );
					return false;
				}
				return true;
			} ),
	].map( url => spellings.of( url ) ) );
	const probeOmissions = routeOmissionProbe( source, governors );
	const omissions = await probeOmissions?.( candidates ) ?? [];
	const omitted = new Set( omissions.map( row => documentRequestUrl( row.url ) ) );
	const inventoryUrls = candidates.filter( url => ! omitted.has( documentRequestUrl( url ) ) );
	// Structured content already declares each entry's canonical permalink. Do
	// not fetch every entry merely to rediscover that identity before derivation.
	const feedPermalinks = new Set( contentEntries.map( entry => entry.permalink ) );
	let aliases: CanonicalRouteAlias[];
	let prunedInventoryUrls: string[];
	if ( source.staticFileAliases ) {
		const discovered = await source.staticFileAliases.aliases( inventoryUrls.filter( url => url !== sourceUrl ), routeScope );
		const byUrl = new Map( [ ...( source.entryAliases ?? [] ), ...discovered ].map( alias => [ alias.url, alias ] ) );
		aliases = [ ...byUrl.values() ];
		prunedInventoryUrls = await normalizeDiscoveredRoutes( inventoryUrls.map( url => byUrl.get( url )?.canonicalUrl ?? url ) );
	} else {
		const aliasProbe = await probeCanonicalRouteAliases( { sourceUrl, urls: inventoryUrls.filter( url => ! feedPermalinks.has( url ) ), routeScope } );
		aliases = aliasProbe.aliases;
		const aliasKeys = new Set( aliases.map( ( { url } ) => documentRequestUrl( url ) ) );
		prunedInventoryUrls = inventoryUrls.filter( url => ! aliasKeys.has( documentRequestUrl( url ) ) );
		if ( aliases.length ) {
			process.stderr.write( `[capture] canonical route aliases: ${ aliases.length } of ${ inventoryUrls.length } inventory routes skipped before capture; their rel=canonical or identical server HTML is another inventory route (${ aliasProbe.probes } server-HTML probes)\n` );
		}
	}
	return {
		title: inventory.siteMeta?.title,
		diagnostics: [ ...inventory.diagnostics, ...excludedActions.values(), ...omissions ],
		probeOmissions,
		contentSource, structuredContent, contentEntries, inventoryUrls,
		prunedInventoryUrls, aliases, spellings,
	};
}

/**
 * Routes whose grouping response proved them files, not pages (#2598): a
 * non-HTML content type, none and a body that is not markup, or a fragment
 * the site's scripts load into a page. They start no
 * browser work, and links to them stay links. Never the entrypoint, and not
 * when the adapter's document loader may serve a page the server lacks.
 */
export function provenNonDocument( report: { unfingerprinted: readonly { url: string; reason: UnfingerprintedReason; httpStatus?: number }[] } | undefined, source: Pick< EntrySource, 'sourceUrl' | 'adapter' > ): ( ( url: string ) => boolean ) | undefined {
	if ( ! report?.unfingerprinted.some( row => row.reason === 'not_document' || row.reason === 'html_fragment' ) || source.adapter.liberation?.loadDocument ) return undefined;
	return url => ! isSourceCaptureUrl( url, source.sourceUrl ) && sourceNonDocument( report, url );
}

/** Whether the entry page declares a document, so a response that does not is a fragment. */
export function entryIsDocument( source: Pick< EntrySource, 'entryHtml' > ): boolean {
	return declaresDocument( source.entryHtml );
}

export async function selectRoutes( config: RoutePlanConfig, source: EntrySource, discovered: DiscoveredRoutes, governors: SourceRequestGovernors ): Promise< RoutePlan > {
	const { sourceUrl, adapter, routeScope } = source;
	const { routeLimit, templateClusters, outputDir } = config;
	const { contentSource, contentEntries } = discovered;
	const routeSelection = config.routeSelection ?? ( routeLimit === 'templates' || templateClusters || adapter.templateIdentity ? 'template-coverage' : undefined );
	const provenance = captureProvenance( config.provenance, { referenceSample: config.referenceSample, deferReference: config.deferReference, routeSelection, templateClusters, timeBudgetMs: config.timeBudgetMs } );
	// Template-coverage selection can run without clusters, but feed cohorts
	// rely on cluster verification. Fingerprint routes normally in that mode.
	// A document loader can serve a page the server HTML does not show.
	const imageViews = routeSelection === 'template-coverage' && ! adapter.liberation?.loadDocument
		? new ImageViews( [ sourceUrl, ...contentEntries.map( entry => entry.permalink ) ] ) : undefined;
	const templateGrouping = routeSelection === 'template-coverage'
		? await groupInventoryTemplates( { contentEntries: templateClusters ? contentEntries : undefined, sourceUrl, urls: discovered.prunedInventoryUrls, routeScope, styleNormalization: adapter.templateStyleNormalization, templateIdentity: adapter.templateIdentity, runtimeStateClasses: adapter.runtimeStateClasses, outputDir, timeBudgetMs: config.timeBudgetMs, wholeInventory: config.wholeInventory, entryIsDocument: entryIsDocument( source ), imageViews, governors } )
		: undefined;
	const nonDocument = provenNonDocument( templateGrouping?.report, source );
	const nonDocuments = new Set( nonDocument ? discovered.prunedInventoryUrls.filter( nonDocument ) : [] );
	const imageViewUrls = discovered.prunedInventoryUrls.filter( url => imageViews?.get( url ) );
	const prunedInventoryUrls = discovered.prunedInventoryUrls.filter( url => ! nonDocuments.has( url ) && ! imageViews?.get( url ) );
	if ( config.acquisition !== 'http' && templateGrouping?.report?.throttle.events ) {
		// The entry navigation probe below can be the first browser document,
		// even before the browser pass. Give a transient episode its full cooldown.
		const { maxRetryAfterMs, recoveryWindowMs } = SOURCE_REQUEST_GOVERNOR_DEFAULTS;
		await governors.forOrigin( sourceUrl ).awaitUnpaced( Date.now() + maxRetryAfterMs + recoveryWindowMs );
	}
	const navigationTargets = new Set( extractNavigationLandmarkLinks( source.entryHtml, sourceUrl ).map( link => normalizedUrl( discovered.spellings.of( link.href ) ) ) );
	// Shape sub-clusters (#1805) seed their own representative and verifier.
	const clusterRankingGroups = templateClusters && templateGrouping?.report
		? templateClusterRankingGroups( templateGrouping.report.groups, structuredMemberShape( contentSource, contentEntries ) )
		: [];
	// Explicit sampling budgets select before capture observes the entry DOM. Only
	// pay for an early render when server chrome cannot supply that priority.
	if ( ( routeLimit === 'templates' || ( routeLimit !== undefined && prunedInventoryUrls.length > routeLimit ) ) && navigationTargets.size === 0 && config.acquisition !== 'http' ) {
		const { renderedEntryNavigation } = await import( '../entry-navigation.js' );
		for ( const href of await renderedEntryNavigation( sourceUrl, governors, adapter.sourceTelemetry ) ) navigationTargets.add( normalizedUrl( discovered.spellings.of( href ) ) );
	}
	if ( routeLimit === 'templates' || source.staticFileAliases ) {
		for ( const { url, canonicalUrl } of discovered.aliases ) {
			if ( navigationTargets.has( normalizedUrl( url ) ) ) navigationTargets.add( normalizedUrl( canonicalUrl ) );
		}
	}
	const entryNavigationRoutes = prunedInventoryUrls.filter( url => navigationTargets.has( normalizedUrl( url ) ) );
	const report = templateGrouping?.report;
	const catalog = templateClusters && routeSelection === 'template-coverage' ? catalogSignals( sourceUrl, contentSource, discovered.structuredContent, contentEntries ) : undefined;
	const { selected: urls, omitted } = routeLimit === 'templates'
		? selectTemplateSample( prunedInventoryUrls, report?.groups ?? [], templateClusters ? clusterRankingGroups : [], navigationTargets )
		: selectRouteBudget( prunedInventoryUrls, routeLimit, templateClusters
			? rankTemplateClusterRoutes( prunedInventoryUrls, sourceUrl, clusterRankingGroups, navigationTargets, contentSource?.termName.bind( contentSource ), catalog )
			: [ ...entryNavigationRoutes, ...( templateGrouping?.representatives ?? [] ) ], config.projectAdmission );
	const templateGroups = report ? await recordTemplateSelection( outputDir, report, urls, routeLimit, omitted ) : undefined;
	const discoveryDiagnostics: RouteDiagnostic[] = [
		...discovered.diagnostics,
		...( templateGrouping?.diagnostic ? [ templateGrouping.diagnostic ] : [] ),
		...discovered.aliases.map( alias => ( { ...canonicalAliasDiagnostic( alias ), unit: 'route' as const } ) ),
		...[ ...nonDocuments ].map( url => ( { code: NON_DOCUMENT_URL, url: documentRequestUrl( url ), reason: 'source response is not an HTML document' } ) ),
		...imageViewUrls.map( url => imageViews!.diagnostic( url )! ),
		// Request identity, as the linked frontier records it, so a link to an
		// omitted route is the same diagnostic rather than a second one.
		...omitted.map( url => routeLimit === 'templates'
			? { code: ROUTE_OMITTED_BY_TEMPLATE_SAMPLING, url: documentRequestUrl( url ), reason: TEMPLATE_SAMPLE_OMISSION.member }
			: { code: ROUTE_OMITTED_BY_BUDGET, url: documentRequestUrl( url ), reason: routeBudgetReason( routeLimit! ) } ),
	];
	if ( omitted.length ) process.stderr.write( `[capture] route budget ${ routeLimit }: capturing ${ urls.length } of ${ urls.length + omitted.length } routes\n` );
	return {
		...discovered, provenance, templateGrouping, imageViews, navigationTargets, clusterRankingGroups, urls, ...( catalog ? { catalog } : {} ),
		templateGroups, discoveryDiagnostics,
	};
}
