import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureEnrichmentDeadline, type CaptureTimeBudgetWindow } from '../capture-time-budget.js';
import type { ScreenshotManifest } from '../capture-export-collection.js';

/** The URL inventory includes omissions and aliases; only saved documents count here. */
export function capturedRouteUrls( outputDir: string ): string[] {
	let manifest: ScreenshotManifest;
	try {
		manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
	} catch { return []; }
	return Object.entries( manifest.entries ?? {} )
		.filter( ( [ , entry ] ) => entry.html && ! entry.redirectedTo && ! entry.externalRedirect && ! entry.sourceAbsentStatus )
		.map( ( [ url ] ) => url );
}

export function capturedPagesDeadline( { outputDir, timeBudget }: { outputDir: string; timeBudget?: CaptureTimeBudgetWindow } ): number | undefined {
	return captureEnrichmentDeadline( timeBudget, timeBudget?.routeReserveMs ? capturedRouteUrls( outputDir ).length : 0 );
}
