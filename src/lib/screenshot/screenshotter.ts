/**
 * Capture per-viewport HTML, screenshots and site metadata for a list of URLs.
 *
 * The run is a fixed phase sequence; each phase owns its module:
 *
 *   config        screenshot-config.ts   split ScreenshotOpts into per-phase config
 *   profiles      source-profiles.ts     browser identities each route loads as
 *   inventory     route-inventory.ts     same-origin, scope, sampling, frontier, budget order
 *   open run      capture-run.ts         output layout, manifest, stores, admission, browser
 *   site probe    site-probe.ts          entrypoint device mode and shared chrome
 *   route pool    route-pool.ts          admit routes; per route, route-capture.ts:
 *                   claim → alias → device → plan profiles → reuse
 *                   → profiles (profile-capture.ts → profile-pass.ts) → merge → commit → record → report
 *   forbidden     forbidden-routes.ts    401/403 only some routes answer: absent, not failed
 *   close run     capture-run.ts         flush stores and sidecars, close the browser
 *   summary       capture-run.ts         the ScreenshotResult
 *
 * Resumable via manifest.json / failures.json; same-origin enforced; output
 * directory validated against path traversal. Browser restart runs at batch
 * boundaries only — never mid-batch.
 */
import { closeCaptureRun, openCaptureRun, summarizeCaptureRun } from './capture-run.js';
import { settleForbiddenRoutes } from './forbidden-routes.js';
import { validateOutputDir } from './output-layout.js';
import { planRouteInventory } from './route-inventory.js';
import { runRoutePool } from './route-pool.js';
import { screenshotPhaseConfig } from './screenshot-config.js';
import { probeSite } from './site-probe.js';
import { resolveSourceProfiles } from './source-profiles.js';
import type { ScreenshotOpts, ScreenshotResult } from './types.js';

export async function captureScreenshots( opts: ScreenshotOpts ): Promise< ScreenshotResult > {
	const config = screenshotPhaseConfig( opts );
	const startTime = Date.now();
	validateOutputDir( config.run.outputDir );
	const profiles = await resolveSourceProfiles( config.site );
	const inventory = planRouteInventory( config.inventory, config.source, startTime );
	const opened = await openCaptureRun( config, profiles, inventory, startTime );
	try {
		const run = { ...opened, site: await probeSite( opened ) };
		try {
			await runRoutePool( run );
			await settleForbiddenRoutes( run );
		} finally {
			await closeCaptureRun( run );
		}
		return summarizeCaptureRun( run );
	} finally {
		opened.artifacts.manifest.dispose();
	}
}
