/**
 * Outcome phase: what the capture produced, before export.
 *
 *   summarizeCapture   one diagnostic list over discovery, the browser pass,
 *                      the linked frontier and derivation, and the counters
 *   checkpointCapture  with `checkpoint`, a resumable receipt instead of an
 *                      export when routes or the export reserve are missing
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CaptureResult } from '../capture.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import { budgetOmittedRoutes, missingRoutes, ROUTE_CAPTURE_SKIPPED_BUDGET } from '../capture-usability.js';
import { pathWithin } from '../portable-assets.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from '../route-budget.js';
import { NON_DOCUMENT_URL } from '../screenshot/linked-frontier.js';
import { ROUTE_IMAGE_VIEW } from '../template-grouping/image-views.js';
import type { ManifestEntry } from '../screenshot/manifest-queue.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { ROUTE_EXCLUDED_ACTION_URL } from '../url/action-url.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';
import { routeInScope } from '../url/route-scope.js';
import type { BrowserPass } from './browser-pass.js';
import type { CompletionConfig } from './config.js';
import type { EntrySource } from './entry-source.js';
import type { CaptureProgressClock } from './progress.js';
import type { RoutePlan } from './route-plan.js';
import type { TemplateDerivation } from './template-derivation.js';

export interface CaptureOutcome {
	failures: CaptureResult['failures'];
	/** Linked-frontier rows not already refused by initial selection. */
	linkedDiagnostics: RouteDiagnostic[];
	captureDiagnostics: RouteDiagnostic[];
	/** Routes shipped by derivation or HTTP acquisition rather than the browser pass. */
	derivedUrls: Set< string >;
	summary: ReturnType< typeof captureSummary >;
	blockedClient: ReturnType< SourceRequestGovernors['forOrigin'] >['blockedClient'];
}

export function summarizeCapture( { outputDir }: Pick< CompletionConfig, 'outputDir' >, source: EntrySource, plan: RoutePlan, pass: BrowserPass, derivation: TemplateDerivation, governors: SourceRequestGovernors ): CaptureOutcome {
	const { screenshotResult } = pass;
	const { derived, budgetHttp } = derivation;
	const failuresPath = join( outputDir, 'screenshots', 'failures.json' );
	const failures = existsSync( failuresPath )
		? ( JSON.parse( readFileSync( failuresPath, 'utf8' ) ) as CaptureResult['failures'] )
		: [];
	// One diagnostic per budget-omitted, action-excluded, non-document or image-view route:
	// initial inventory selection refused it, or the linked frontier did.
	const initialRefusals = new Set( plan.discoveryDiagnostics
		.filter( row => row.code === ROUTE_OMITTED_BY_BUDGET || row.code === ROUTE_EXCLUDED_ACTION_URL || row.code === NON_DOCUMENT_URL || row.code === ROUTE_IMAGE_VIEW )
		.map( row => `${ row.code } ${ row.url }` ) );
	// Template-sample refusals, by initial selection or by the linked frontier.
	const sampledOut = new Set( [ ...plan.discoveryDiagnostics, ...screenshotResult.linkedPageCoverage?.diagnostics ?? [] ]
		.filter( row => row.code === ROUTE_OMITTED_BY_TEMPLATE_SAMPLING ).map( row => normalizedUrl( row.url ) ) );
	const linkedDiagnostics = ( screenshotResult.linkedPageCoverage?.diagnostics ?? [] ).filter( row =>
		! initialRefusals.has( `${ row.code } ${ row.url }` ) &&
		! ( ( row.code === ROUTE_OMITTED_BY_BUDGET || row.code === 'linked_page_budget_exhausted' ) && sampledOut.has( normalizedUrl( row.url ) ) ) );
	// A derived route is no longer omitted by budget: it shipped as a
	// template-cluster derivative, so its omission row is replaced by the
	// derivation's own loss row (`route_template_derived`).
	const derivedUrls = new Set( [ ...derived?.summary.derivedUrls ?? [], ...derived?.summary.httpAcquiredUrls ?? [], ...budgetHttp.acquired ] );
	const derivedIdentities = new Set( [ ...derivedUrls ].map( normalizedUrl ) );
	// A confirmed canonical alias is held by its canonical route, never omitted. An image view derivation proved is no page to omit.
	const aliasIdentities = new Set( plan.aliases.map( alias => normalizedUrl( alias.url ) ) );
	const blockedClient = governors.forOrigin( source.sourceUrl ).blockedClient;
	// Frontier timeouts and late-pass refusals are capture-budget omissions too.
	// Keep the first explanation per document, regardless of which stage found
	// it or which slash spelling it used; derived documents keep no omission.
	const budgetRows = new Set< string >();
	// A deferred route derivation did not produce stays a missing route.
	const underived = ( screenshotResult.deferredUrls ?? [] ).filter( url => ! derivedIdentities.has( normalizedUrl( url ) ) ).map( url => ( {
		code: ROUTE_OMITTED_BY_BUDGET, url: documentRequestUrl( url ),
		reason: 'deferred from browser capture to template-cluster derivation, which did not produce it (see template-clusters.json)',
	} ) );
	const diagnostics = [
		...plan.discoveryDiagnostics, ...( screenshotResult.routeDiagnostics ?? [] ), ...linkedDiagnostics,
		...( derived?.diagnostics ?? [] ), ...underived, ...budgetHttp.diagnostics,
	];
	const absentSampledRoutes = new Set( diagnostics.filter( row => row.code === 'route_not_found' && sampledOut.has( normalizedUrl( row.url ) ) ).map( row => normalizedUrl( row.url ) ) );
	const budgetSkips = pass.routeBudget?.reservesDerived ? new Set( diagnostics.filter( row => row.code === ROUTE_CAPTURE_SKIPPED_BUDGET ).map( row => normalizedUrl( row.url ) ) ) : undefined;
	const reportedSkips = new Set< string >();
	const captureDiagnostics = diagnostics.map( row => row.code === 'linked_page_budget_exhausted' ? { ...row, code: ROUTE_OMITTED_BY_BUDGET } : row )
		.filter( row => {
			if ( budgetSkips && row.code === ROUTE_CAPTURE_SKIPPED_BUDGET ) {
				const key = normalizedUrl( row.url );
				if ( derivedIdentities.has( key ) || aliasIdentities.has( key ) || reportedSkips.has( key ) ) return false;
				reportedSkips.add( key );
			}
			if ( row.code !== ROUTE_OMITTED_BY_BUDGET && row.code !== ROUTE_OMITTED_BY_TEMPLATE_SAMPLING ) return true;
			const identity = normalizedUrl( row.url );
			if ( derivedIdentities.has( identity ) || aliasIdentities.has( identity ) || plan.imageViews?.get( row.url ) || absentSampledRoutes.has( identity ) || budgetRows.has( identity ) || budgetSkips?.has( identity ) ) return false;
			budgetRows.add( identity );
			return true;
		} );
	const summary = captureSummary( pass, derivation, captureDiagnostics, governors, blockedClient );
	return { failures, linkedDiagnostics, captureDiagnostics, derivedUrls, summary, blockedClient };
}

/** The run's counters, over the same route set `captured`, `skipped` and `failed` count. */
function captureSummary( { screenshotResult, routeBudget }: BrowserPass, { derived, budgetHttp }: TemplateDerivation, captureDiagnostics: RouteDiagnostic[], governors: SourceRequestGovernors, blockedClient: CaptureOutcome['blockedClient'] ) {
	const browserSkips = routeBudget?.reservesDerived ? ( screenshotResult.routeDiagnostics ?? [] ).filter( row => row.code === ROUTE_CAPTURE_SKIPPED_BUDGET ) : [];
	const budgetSkips = routeBudget?.reservesDerived ? captureDiagnostics.filter( row => row.code === ROUTE_CAPTURE_SKIPPED_BUDGET ) : [];
	const inventory = new Set( routeBudget?.reservesDerived ? screenshotResult.urls.map( normalizedUrl ) : [] );
	const recovered = new Set( [ ...derived?.summary.derivedUrls ?? [], ...derived?.summary.httpAcquiredUrls ?? [], ...budgetHttp.acquired ].map( normalizedUrl ) );
	const lateRoutes = routeBudget?.reservesDerived ? new Set( [ ...recovered, ...budgetSkips.map( row => normalizedUrl( row.url ) ) ].filter( key => ! inventory.has( key ) ) ) : new Set();
	return {
		// Same route set `captured`, `skipped` and `failed` are counted over.
		routesDiscovered: screenshotResult.urls.length - ( screenshotResult.routeDiagnostics ?? [] ).filter( row => row.code === ROUTE_OMITTED_BY_BUDGET && ( ! routeBudget?.reservesDerived || ! recovered.has( normalizedUrl( row.url ) ) ) ).length + lateRoutes.size,
		routesCaptured: screenshotResult.captured + ( derived?.summary.derived ?? 0 ) + ( derived?.summary.httpAcquired ?? 0 ) + budgetHttp.acquired.length,
		routesSkipped: screenshotResult.skipped,
		routesPending: captureDiagnostics.filter(row => row.code === 'route_capture_pending').length,
		sourceRequests: governors.stats(),
		documentLoads: governors.documentLoads.summary( screenshotResult.urls ),
		...(blockedClient ? { resumable: true, stopReason: blockedClient.code } : {}),
		routesFailed: screenshotResult.failed + budgetSkips.length - browserSkips.length,
		routesOmitted: budgetOmittedRoutes( captureDiagnostics ).length,
		...( derived ? { routesDerived: derived.summary.derived } : {} ),
		durationMs: screenshotResult.durationMs,
		...( screenshotResult.deviceMode ? { deviceMode: screenshotResult.deviceMode.mode } : {} ),
		...( screenshotResult.deviceMode?.routes ? { dualRoutes: screenshotResult.deviceMode.routes.dual.length } : {} ),
	};
}

/**
 * Export writes reused pages too. Decide only after capture so even the last
 * new route can progress without holding reserve for earlier runs' pages.
 */
function exportReservePending( config: CompletionConfig, source: EntrySource, pass: BrowserPass ): boolean {
	const { timeBudget, outputDir } = config;
	if ( ! config.checkpoint || ! timeBudget || ( timeBudget.routeReserveMs ?? 0 ) <= 0 ) return false;
	// Read the export's manifest, including retained entries from earlier runs.
	const manifest = JSON.parse( readFileSync( pass.screenshotResult.manifestPath, 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
	const exportRoutes = Object.entries( manifest.entries ).filter( ( [ url, entry ] ) => {
		if ( new URL( url ).origin !== new URL( source.sourceUrl ).origin || ! routeInScope( url, source.routeScope ) ||
			! entry.html || entry.redirectedTo || entry.externalRedirect || entry.sourceAbsentStatus ) return false;
		const htmlPath = resolve( outputDir, entry.html );
		return pathWithin( outputDir, htmlPath ) && existsSync( htmlPath );
	} ).length;
	return exportRoutes * timeBudget.routeReserveMs! > timeBudget.abandonAt - Date.now();
}

/** The checkpoint result, or undefined when the run should export now. */
export function checkpointCapture( config: CompletionConfig, source: EntrySource, pass: BrowserPass, outcome: CaptureOutcome, progress: CaptureProgressClock ): CaptureResult | undefined {
	const exportPending = exportReservePending( config, source, pass );
	const { screenshotResult } = pass;
	const { captureDiagnostics, blockedClient } = outcome;
	if ( ! config.checkpoint || ! ( exportPending || captureDiagnostics.some( row => row.code === 'route_capture_skipped_budget' ) ) ) return undefined;
	const entrypointCaptured = screenshotResult.captured + screenshotResult.skipped > 0 &&
		! missingRoutes( captureDiagnostics ).some( row => normalizedUrl( row.url ) === normalizedUrl( source.sourceUrl ) );
	const captureReceiptPath = join( config.outputDir, 'capture-checkpoint.json' );
	const result: CaptureResult = {
		captureReceiptPath, outputDir: config.outputDir, checkpoint: true, resumable: true, exportPending,
		summary: { ...outcome.summary, complete: false, entrypointCaptured },
		complete: false, entrypointCaptured,
		missingRoutes: missingRoutes( captureDiagnostics ), failures: outcome.failures,
		discoveryDiagnostics: captureDiagnostics, unresolvedAnchors: [],
		provenance: { provider: 'data-liberation/browser-capture', platform: source.detection.platform },
		...( screenshotResult.deviceMode ? { deviceMode: screenshotResult.deviceMode } : {} ),
		...( screenshotResult.sharedChrome ? { sharedChrome: screenshotResult.sharedChrome } : {} ),
	};
	writeFileSync( captureReceiptPath, `${ JSON.stringify( result, null, 2 ) }\n` );
	progress.emit( { phase: 'complete', current: screenshotResult.captured + screenshotResult.skipped, total: screenshotResult.urls.length } );
	// A refusal after the entrypoint truncates the capture like a spent
	// budget: the receipt carries the evidence and the partial site ships.
	if ( blockedClient && ! entrypointCaptured ) throw blockedClient; // failure-class: operational
	return result;
}
