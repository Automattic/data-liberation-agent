/**
 * Template-derivation phase: routes the browser pass did not render.
 *
 * Phase 1 of #784: derive every ungated member of a verified multi-member
 * cluster from its representative's captured document. Enabled by
 * (`templateClusters`), bounded by TEMPLATE_CLUSTER_LIMITS, and recorded in
 * `template-clusters.json` next to `website/`. Derived entries become
 * ordinary manifest entries before export, so export needs no second input
 * kind. HTTP fallback skips aliases of already held pages. Remaining aliases
 * are resolved against successful acquisitions before export.
 * Any failure degrades to the pre-derivation state: the member keeps
 * its budget or template-sampling omission diagnostic. Confirmed platform
 * omissions are excluded when derivation rescans captured links.
 *
 * Escalated members and browser-budget omissions go through the governed HTTP
 * fallback (`template-grouping/fallback.ts`); without template grouping there
 * are still browser-budget omissions to acquire.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import { platformOmittedRoutes } from '../capture-usability.js';
import { withTimeout } from '../concurrency.js';
import { dedupeRouteInventory, ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from '../route-budget.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { decide, heldCaptureRoutes, rankTemplateClusterRoutes, runtimeRenderBudgetMs, TEMPLATE_DECISION_TABLE } from '../template-grouping/decisions.js';
import { deriveTemplateClusterMembers, recordTemplateSelection, ROUTE_TEMPLATE_ESCALATED } from '../template-grouping/derivation.js';
import type { EscalatedMember } from '../template-grouping/fallback.js';
import { normalizedUrl } from '../url/route-key.js';
import { scopedRouteKey } from '../url/route-scope.js';
import type { BrowserPass } from './browser-pass.js';
import type { DerivationConfig } from './config.js';
import type { EntrySource } from './entry-source.js';
import { canonicalAliasDiagnostic, entryIsDocument, type RoutePlan } from './route-plan.js';

/** Budget-omitted routes the HTTP fallback acquired outside any cluster. */
export interface BudgetHttpAcquisition {
	acquired: string[];
	diagnostics: RouteDiagnostic[];
}

export interface TemplateDerivation {
	derived?: Awaited< ReturnType< typeof deriveTemplateClusterMembers > >;
	budgetHttp: BudgetHttpAcquisition;
	/** Receipt counts from template grouping, re-recorded when the frontier extended it. */
	templateGroups: RoutePlan['templateGroups'];
}

interface DerivationPass {
	screenshotResult: Pick< BrowserPass['screenshotResult'], 'urls' | 'linkedPageCoverage' | 'routeDiagnostics' >;
	derivationContract: Partial< BrowserPass['derivationContract'] >;
	deferral?: BrowserPass['deferral'];
	routeBudget?: BrowserPass['routeBudget'];
}

interface FallbackInput {
	config: DerivationConfig;
	source: EntrySource;
	plan: RoutePlan;
	pass: DerivationPass;
	governors: SourceRequestGovernors;
	budgetHttp: BudgetHttpAcquisition;
}

/**
 * Acquire escalated cluster members plus browser-budget omissions over HTTP.
 * Return all acquired documents for alias resolution. Budget omissions also
 * land in `budgetHttp` so cluster receipts can count escalations separately.
 */
async function acquireRemaining( { config, source, plan, pass, governors, budgetHttp }: FallbackInput, escalations: readonly EscalatedMember[], lateSampled: readonly RouteDiagnostic[] = [], aliasUrls?: ReadonlySet< string > ) {
	const { outputDir, timeBudget } = config;
	const { screenshotResult } = pass;
	const { adapter } = source;
	const { ManifestQueue } = await import( '../screenshot/manifest-queue.js' );
	const { acquireEscalatedMembers } = await import( '../template-grouping/fallback.js' );
	const { cleanupPolicy } = await import( '../source-cleanup.js' );
	const queue = new ManifestQueue( join( outputDir, 'screenshots', 'manifest.json' ) );
	await queue.init();
	const escalationIdentities = new Set( escalations.map( member => normalizedUrl( member.url ) ) );
	const sampled = [ ...plan.discoveryDiagnostics, ...screenshotResult.linkedPageCoverage?.diagnostics ?? [], ...lateSampled ]
		.filter( row => row.code === ROUTE_OMITTED_BY_TEMPLATE_SAMPLING ).map( row => row.url );
	const timed = timeBudget ? [
		...( screenshotResult.routeDiagnostics ?? [] ),
		...( screenshotResult.linkedPageCoverage?.diagnostics ?? [] ),
	].filter( row => row.code === ROUTE_OMITTED_BY_BUDGET || row.code === 'linked_page_budget_exhausted' ).map( row => row.url ) : [];
	const documents = new Set( queue.urls().filter( url => queue.getEntry( url )?.html ).map( normalizedUrl ) );
	const heldAliases = pass.routeBudget?.reservesDerived ? new Set( plan.aliases.map( alias => normalizedUrl( alias.url ) ) ) : undefined;
	const omissions = dedupeRouteInventory( [ ...sampled, ...timed ] )
		.filter( url => ! escalationIdentities.has( normalizedUrl( url ) ) && ! documents.has( normalizedUrl( url ) ) && ! aliasUrls?.has( normalizedUrl( url ) ) && ! plan.imageViews?.get( url )
			&& ! heldAliases?.has( normalizedUrl( url ) ) );
	const omissionReason = config.routeLimit === 'templates' ? 'not selected by template sampling' : 'browser admission closed';
	try {
		const fallback = await acquireEscalatedMembers( {
			outputDir, sourceUrl: source.sourceUrl, routeScope: source.routeScope, profile: adapter.acquisition!, governors, queue,
			members: [ ...escalations, ...omissions.map( url => ( { url, gate: ROUTE_OMITTED_BY_BUDGET, reason: omissionReason } ) ) ],
			navigationTargets: plan.navigationTargets,
			clusterMemberUrls: new Set( plan.clusterRankingGroups.filter( group => group.size > 2 ).flatMap( group => group.members.map( normalizedUrl ) ) ),
			maxTotalBytes: config.maxTotalBytes,
			routeBudget: pass.routeBudget,
			runtimeRenderBudgetMs: runtimeRenderBudgetMs( config.requestedTimeBudgetMs ),
			// The same policy the browser pass installs on every rendered route.
			cleanupPolicy: cleanupPolicy( adapter.liberation?.cleanupRules ),
		} );
		budgetHttp.acquired.push( ...fallback.acquired.filter( url => ! escalationIdentities.has( normalizedUrl( url ) ) ) );
		budgetHttp.diagnostics.push( ...budgetHttp.acquired.map( url => ( {
			code: ROUTE_TEMPLATE_ESCALATED, url, reason: `${ omissionReason }; captured through governed HTTP acquisition (${ adapter.acquisition!.id })`,
			unit: 'route' as const, severity: 'warning' as const,
		} ) ) );
		budgetHttp.diagnostics.push( ...fallback.diagnostics );
		return { ...fallback, diagnostics: [] };
	} finally {
		await queue.flush();
	}
}

/**
 * Routes the manifest holds after derivation and HTTP acquisition, aliases
 * resolved to their canonical documents, spelled as the groups list them.
 */
function heldRoutes( outputDir: string, plan: RoutePlan, members: readonly string[] ): string[] {
	const read = < T >( path: string, fallback: T ): T => existsSync( path ) ? JSON.parse( readFileSync( path, 'utf8' ) ) as T : fallback;
	const manifest = read< { entries?: Parameters< typeof heldCaptureRoutes >[ 0 ] } >( join( outputDir, 'screenshots', 'manifest.json' ), {} );
	const failures = read< { url: string }[] >( join( outputDir, 'screenshots', 'failures.json' ), [] );
	const spelling = new Map( members.map( url => [ normalizedUrl( url ), url ] ) );
	return heldCaptureRoutes( manifest.entries ?? {}, plan.aliases, new Set( failures.map( failure => failure.url ) ) )
		.map( url => spelling.get( normalizedUrl( url ) ) ?? url );
}

/** Optional evidence: any failure leaves the pages as derived. */
async function measureDerived( outputDir: string, urls: readonly string[], deadline?: number ): Promise< void > {
	const startedAt = Date.now();
	try {
		const { measureDerivedPages } = await import( '../template-grouping/measure.js' );
		const { measured, unmeasured } = await measureDerivedPages( { outputDir, urls, deadline } );
		const reasons = [ ...new Set( unmeasured.map( row => row.reason ) ) ].slice( 0, 3 ).join( '; ' );
		process.stderr.write( `[template-clusters] ${ measured.length } derived pages measured offline, ${ unmeasured.length } left unmeasured${ reasons && ` (${ reasons })` }, ${ Date.now() - startedAt }ms\n` );
	} catch ( error ) {
		process.stderr.write( `[template-clusters] derived pages left unmeasured: ${ error instanceof Error ? error.message : String( error ) }\n` );
	}
}

export async function deriveTemplateRoutes( config: DerivationConfig, source: EntrySource, plan: RoutePlan, pass: DerivationPass, governors: SourceRequestGovernors, mediaStartedAt: number ): Promise< TemplateDerivation > {
	const { outputDir } = config;
	const { sourceUrl, adapter } = source;
	const { screenshotResult, deferral } = pass;
	const budgetHttp: BudgetHttpAcquisition = { acquired: [], diagnostics: [] };
	const fallback: FallbackInput = { config, source, plan, pass, governors, budgetHttp };
	const report = plan.templateGrouping?.report;
	// The template sample's browser routes: initial selection plus frontier-admitted seeds.
	const browserSample = config.routeLimit === 'templates' ? new Set( [ ...plan.urls, ...screenshotResult.urls ].map( normalizedUrl ) ) : undefined;
	const derived = ! governors.forOrigin( sourceUrl ).blockedClient && config.templateClusters && report
		? await deriveTemplateClusterMembers( {
				contentEntries: plan.contentEntries,
				contentSource: plan.contentSource,
				sourceUrl,
				outputDir,
				report,
				...pass.derivationContract,
				routeScope: source.routeScope,
				routeSpellings: plan.spellings,
				timeBudgetMs: config.requestedTimeBudgetMs,
				allRoutes: config.allRoutes,
				deadline: config.timeBudget?.abandonAt,
				routeBudget: pass.routeBudget,
				rankRoutes: urls => rankTemplateClusterRoutes( urls, sourceUrl, plan.clusterRankingGroups, plan.navigationTargets, plan.contentSource?.termName.bind( plan.contentSource ), plan.catalog ),
				frontierUrls: screenshotResult.linkedPageCoverage?.requiredUrls ?? [],
				...( browserSample ? { browserSample } : {} ),
				aliasUrls: new Set( plan.aliases.map( alias => normalizedUrl( alias.url ) ) ),
				platformOmissions: new Set( platformOmittedRoutes( plan.discoveryDiagnostics ).map( url => scopedRouteKey( url, source.routeScope ) ) ),
				entryIsDocument: entryIsDocument( source ),
				imageViews: plan.imageViews,
				governors,
				maxTotalBytes: config.maxTotalBytes,
				resolveImageOriginal: adapter.resolveImageOriginal?.bind( adapter ),
				acquisition: adapter.acquisition,
				deferral,
				acquireRemaining: ( escalations, lateSampled, aliases ) => acquireRemaining( fallback, escalations, lateSampled, aliases ),
			} )
		: undefined;
	if ( deferral ) {
		const closing = deferral.close();
		if ( ! pass.routeBudget?.reservesDerived ) await closing;
		else await withTimeout( closing, Math.max( 1, pass.routeBudget.derivedTimeLeft() ), 'template deferral close' ).catch( () => {} );
	}
	if ( derived ) {
		for ( const alias of derived.canonicalAliases ) {
			plan.aliases.push( alias );
			plan.discoveryDiagnostics.push( canonicalAliasDiagnostic( alias ) );
		}
		process.stderr.write(
			`[template-clusters] ${ derived.summary.derived } derived, ${ derived.summary.escalated } escalated (${ derived.summary.httpAcquired } HTTP-acquired), ${ derived.summary.unavailable } unavailable, ${ Date.now() - mediaStartedAt }ms\n`
		);
	}
	if ( decide( TEMPLATE_DECISION_TABLE.fallback.stage, {
		blockedClient: Boolean( governors.forOrigin( sourceUrl ).blockedClient ), acquisition: Boolean( adapter.acquisition ),
		escalations: 0, sharedPass: true, derivationRan: Boolean( derived ), acquireBrowserOmissions: Boolean( config.timeBudget || config.routeLimit === 'templates' ),
	} ).outcome === 'run-budget-omissions' ) {
		await acquireRemaining( fallback, [] );
	}
	if ( derived?.summary.derivedUrls.length && ( ! pass.routeBudget?.reservesDerived || pass.routeBudget.derivedTimeLeft() > 0 ) ) await measureDerived( outputDir, derived.summary.derivedUrls,
		pass.routeBudget?.reservesDerived ? pass.routeBudget.derivedDeadline() : config.timeBudget?.abandonAt );
	// Frontier grouping can add groups and members after initial selection, so
	// template coverage is recorded over the routes the capture now holds (#2464).
	const members = report?.groups.flatMap( group => group.members ) ?? [];
	const templateGroups = report && ( report.frontier || browserSample )
		? await recordTemplateSelection( outputDir, report,
			browserSample ? dedupeRouteInventory( [ ...plan.urls, ...members.filter( url => browserSample.has( normalizedUrl( url ) ) ) ] ) : heldRoutes( outputDir, plan, members ), config.routeLimit,
			browserSample ? dedupeRouteInventory( members.filter( url => ! browserSample.has( normalizedUrl( url ) ) ) ) : undefined )
		: plan.templateGroups;
	return { derived, budgetHttp, templateGroups };
}
