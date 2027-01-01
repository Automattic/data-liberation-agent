import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureEnrichmentDeadline, type CaptureTimeBudgetWindow } from '../capture-time-budget.js';
import type { ScreenshotManifest } from '../capture-export-collection.js';
import type { ManifestEntry, ManifestQueue } from '../screenshot/manifest-queue.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import { ROUTE_CAPTURE_SKIPPED_BUDGET } from '../capture-usability.js';

function holdsPage( entry: Pick< ManifestEntry, 'html' | 'redirectedTo' | 'externalRedirect' | 'sourceAbsentStatus' > | undefined ): boolean {
	return Boolean( entry?.html && ! entry.redirectedTo && ! entry.externalRedirect && ! entry.sourceAbsentStatus );
}

/** A live queue sees pages before flush, but not staged HTML or light renders. */
export function pageAdmissionDeadline( queue: ManifestQueue, timeBudget: CaptureTimeBudgetWindow | undefined ): number {
	return timeBudget?.routeReserveMs
		? captureEnrichmentDeadline( timeBudget, queue.urls().filter( url => holdsPage( queue.getEntry( url ) ) ).length )!
		: Infinity;
}

export function pageReserveSkip( url: string, timeBudget: CaptureTimeBudgetWindow ): RouteDiagnostic {
	const reason = `capture time budget ${ timeBudget.timeBudgetMs }ms: downstream reserve of ${ timeBudget.routeReserveMs }ms per page leaves no time to add this page`;
	return { code: ROUTE_CAPTURE_SKIPPED_BUDGET, url, reason, unit: 'route', severity: 'error', metrics: { timeBudgetMs: timeBudget.timeBudgetMs } };
}

/** The URL inventory includes omissions and aliases; only saved documents count here. */
export function capturedRouteUrls( outputDir: string ): string[] {
	let manifest: ScreenshotManifest;
	try {
		manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
	} catch { return []; }
	return Object.entries( manifest.entries ?? {} )
		.filter( ( [ , entry ] ) => holdsPage( entry ) )
		.map( ( [ url ] ) => url );
}

export function capturedPagesDeadline( { outputDir, timeBudget }: { outputDir: string; timeBudget?: CaptureTimeBudgetWindow } ): number | undefined {
	return captureEnrichmentDeadline( timeBudget, timeBudget?.routeReserveMs ? capturedRouteUrls( outputDir ).length : 0 );
}
