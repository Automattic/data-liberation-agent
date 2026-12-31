/**
 * Finalize phase: the run's result, after export.
 *
 * Reads unresolved anchors, runs behavior discovery while the time budget
 * allows, decides `complete`, writes `source-findings.json`, holds `website/` to
 * the export budget and records its final size, and finalizes the frozen fidelity reference.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CaptureResult, UnresolvedAnchor } from '../capture.js';
import { hasUncapturedProfiles, missingRoutes, withExportDroppedRoutes } from '../capture-usability.js';
import { enforceWebsiteBudget } from '../media-queue.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from '../route-budget.js';
import { NON_DOCUMENT_URL } from '../screenshot/linked-frontier.js';
import { ROUTE_IMAGE_VIEW } from '../template-grouping/image-views.js';
import { writeSourceFindings } from '../source-findings.js';
import { sourceRequestContext } from '../source-request-governor.js';
import { ROUTE_EXCLUDED_ACTION_URL } from '../url/action-url.js';
import type { BrowserPass } from './browser-pass.js';
import { capturedPagesDeadline } from './captured-routes.js';
import type { CompletionConfig } from './config.js';
import type { EntrySource } from './entry-source.js';
import type { ExportedSite } from './export-site.js';
import type { CaptureOutcome } from './outcome.js';
import type { CaptureProgressClock } from './progress.js';
import type { RoutePlan } from './route-plan.js';

function readUnresolvedAnchors( outputDir: string ): UnresolvedAnchor[] {
	const diagnosticsPath = join( outputDir, 'diagnostics.json' );
	if ( ! existsSync( diagnosticsPath ) ) return [];
	try {
		const diagnostics = JSON.parse( readFileSync( diagnosticsPath, 'utf8' ) ) as {
			unresolvedAnchors?: UnresolvedAnchor[];
		};
		return Array.isArray( diagnostics.unresolvedAnchors ) ? diagnostics.unresolvedAnchors : [];
	} catch {
		return [];
	}
}

/**
 * Diagnosed dynamic pages need causal evidence, not an author-authored site
 * recipe. Discovery remains explicit untranslated evidence until a portable
 * implementation passes the independent source fidelity gate. It revisits the
 * live source, so once the time budget is spent it is skipped: the caller's
 * remaining headroom belongs to finishing the artifact.
 */
async function discoverBehavior( config: CompletionConfig ): Promise< void > {
	const behaviorStartedAt = Date.now();
	const deadline = capturedPagesDeadline( config );
	if ( deadline !== undefined && behaviorStartedAt >= deadline ) process.stderr.write( '[budget] behavior discovery skipped: capture time budget spent\n' );
	else await ( await import( '../behavior-discovery.js' ) ).discoverCapturedBehavior( config.outputDir, undefined, config.timeBudget?.routeReserveMs ? deadline : undefined );
	process.stderr.write( `[timing] behavior-discovery ${ Date.now() - behaviorStartedAt }ms\n` );
}

export async function finalizeCapture( config: CompletionConfig, source: EntrySource, plan: RoutePlan, pass: BrowserPass, outcome: CaptureOutcome, exported: ExportedSite, progress: CaptureProgressClock ): Promise< CaptureResult > {
	const { outputDir } = config;
	const { screenshotResult, reference } = pass;
	const { captureReceiptPath, receipt } = exported;
	const { blockedClient, linkedDiagnostics } = outcome;
	const unresolvedAnchors = readUnresolvedAnchors( outputDir );
	await discoverBehavior( config );
	const loads = sourceRequestContext.getStore()?.documentLoads;
	// Behavior discovery loaded documents after the receipt's summary was taken.
	const summary = loads ? { ...outcome.summary, documentLoads: loads.summary( screenshotResult.urls ) } : outcome.summary;
	const finalSummary = withExportDroppedRoutes( summary, receipt.discoveryDiagnostics );
	const complete =
		! blockedClient &&
		finalSummary.routesFailed === 0 &&
		! hasUncapturedProfiles( receipt.discoveryDiagnostics ) &&
		! ( receipt.sourceProfile?.documentSelection?.routes ?? [] ).some( ( route: { missing?: string[] } ) => ( route.missing?.length ?? 0 ) > 0 ) &&
		// Budget and template-sample omission are the caller's scope choice, and no action URL,
		// non-document resource or image view is a page (see `budgetOmittedRoutes`,
		// `actionUrlExclusion`, `NON_DOCUMENT_URL`); links to them carry their own reason.
		! linkedDiagnostics.some( row => row.code !== ROUTE_OMITTED_BY_BUDGET && row.code !== ROUTE_OMITTED_BY_TEMPLATE_SAMPLING && row.code !== ROUTE_EXCLUDED_ACTION_URL && row.code !== NON_DOCUMENT_URL && row.code !== ROUTE_IMAGE_VIEW ) &&
		unresolvedAnchors.every( ( anchor ) => anchor.reason !== 'target route was not captured' );
	const result: CaptureResult = {
		captureReceiptPath,
		reference: { status: config.deferReference ? 'pending' : 'complete' },
		outputDir,
		...(blockedClient ? { resumable: true } : {}),
		summary: { ...finalSummary, complete, entrypointCaptured: true },
		complete,
		entrypointCaptured: true,
		missingRoutes: missingRoutes( receipt.discoveryDiagnostics ),
		failures: outcome.failures,
		discoveryDiagnostics: outcome.captureDiagnostics,
		unresolvedAnchors,
		provenance: { provider: 'data-liberation/browser-capture', platform: source.detection.platform },
		...( screenshotResult.deviceMode ? { deviceMode: screenshotResult.deviceMode } : {} ),
		...( screenshotResult.sharedChrome ? { sharedChrome: screenshotResult.sharedChrome } : {} ),
	};
	// Inside website/, so the findings travel with the artifact and the
	// fidelity reference hashes them with the rest of the capture.
	writeSourceFindings( outputDir, { ...result, discoveryDiagnostics: receipt.discoveryDiagnostics ?? [] } );
	// Last writer before the reference pins the website: hold the budget on what ships.
	enforceWebsiteBudget( outputDir, captureReceiptPath );
	const referenceStartedAt = Date.now();
	reference.requireUrls( screenshotResult.linkedPageCoverage?.requiredUrls ?? screenshotResult.urls );
	reference.finalize( captureReceiptPath );
	process.stderr.write( `[timing] reference-finalize ${ Date.now() - referenceStartedAt }ms\n` );
	progress.emit( { phase: 'complete', current: plan.urls.length, total: plan.urls.length } );
	return result;
}
