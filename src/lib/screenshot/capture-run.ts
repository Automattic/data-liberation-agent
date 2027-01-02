/**
 * The state one `captureScreenshots` run shares across its routes, and the
 * phases that open and close it:
 *
 *   openCaptureRun   output layout, manifest, resume sidecars, stores, admission, browser
 *   closeCaptureRun  flush stores and sidecars, close the browser
 *   summarizeCaptureRun  the ScreenshotResult
 *
 * Every mutable field is an object or class, so a phase can hold the run (or
 * a spread of it) without copying state another phase changes.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeBoxTreeHashes } from './box-tree.js';
import { deriveRouteDeadlineMs } from '../capture-time-budget.js';
import { AbsentDocumentProbes } from './absent-document.js';
import { SiteAnalysisAggregator } from './aggregator.js';
import { CaptureBrowser } from './capture-browser.js';
import { sendLog } from './capture-log.js';
import { type FluidSeriesMemo } from './fluid-capture.js';
import { LoadGeometryRules } from './load-geometry.js';
import { GlyphColorCache } from './glyph-color.js';
import { ManifestQueue } from './manifest-queue.js';
import { RouteMotionEvidence } from './motion-hold.js';
import { CapturedResourceStore } from './resource-capture.js';
import { RootClassEvidence } from './root-class-contracts.js';
import { createRouteAdmission, runtimeMemoryLimit } from './route-admission.js';
import { ANALYSIS_SAMPLE_LIMIT, type RouteInventory } from './route-inventory.js';
import { RouteLifecycle } from './route-lifecycle.js';
import { RouteQueue } from './route-queue.js';
import type { ScreenshotPhaseConfig } from './screenshot-config.js';
import type { SiteDecisions } from './site-probe.js';
import type { SourceProfiles } from './source-profiles.js';
import type { ScreenshotResult } from './types.js';
import type { ViewportClassMemo } from './viewport-class-states.js';
import { summarizeRouteDecisions } from './device-mode.js';
import { summarizeSharedChrome } from './chrome-reuse.js';
import { reserveInPlaceViewRoutes } from './in-place-views.js';

/** The entrypoint's rendered desktop document, as successor ordering reads it. */
export type RenderedDocument = { html: string; url: string; baseUrl: string };

/**
 * The entrypoint's rendered desktop document, published once source
 * observation finishes. Its links and navigation targets are what successor
 * ordering needs, so admission does not wait for the rest of the route (#2240).
 */
export class EntryRenderedLinks {
	document: RenderedDocument | undefined;
	readonly ready: Promise< void >;
	private signal: () => void = () => {};

	constructor() {
		this.ready = new Promise< void >( resolve => { this.signal = resolve; } );
	}

	readonly publish = ( document: RenderedDocument ): void => {
		if ( this.document ) return;
		this.document = document;
		this.signal();
	};
}

/** Route outcome counts and sets the summary reports. */
export interface CaptureTally {
	captured: number;
	skipped: number;
	completed: number;
	// Routes, not failure records: failures.json keeps one record per
	// viewport × stage × attempt, the summary counts each failed URL once.
	failedRoutes: Set< string >;
	// Failed routes the source only answered 401/403, until forbidden-routes.ts settles them.
	forbiddenRoutes: Map< string, 401 | 403 >;
	// Failed routes only evaluate timeouts cost, until route-pool.ts tries each once more.
	timedOutRoutes: Set< string >;
	retriedRoutes: Set< string >;
	reusedRoutes: Set< string >;
	// Asked once, at admission: a deferred route never starts in this pass.
	deferredRoutes: Set< string >;
	// Recorded absent at admission (`sourceAbsentStatus`): never started, never failed.
	absentRoutes: Set< string >;
}

/** Evidence each route adds to and later routes read. */
export interface CaptureEvidence {
	fluidMemo: FluidSeriesMemo;
	/** Load-width geometry measured in this run, reused by matching routes. */
	loadGeometry: LoadGeometryRules;
	classBreakpoints: Set< number >;
	classMemo: ViewportClassMemo;
	absentDocumentProbes: AbsentDocumentProbes;
	rootClassEvidence: RootClassEvidence;
	routeMotion: RouteMotionEvidence;
	serverLinks: Map< string, Set< string > >;
	probeOverruns: Map< string, number >;
	/** Second loads that found the same entrances still held: the source, not the load, holds them. */
	heldEntrances: { confirmed: number };
	/** Second loads that left a platform widget unfinished too: the source never finishes it. */
	unfinishedWidgets: { confirmed: number };
	lostScripts: { confirmed: number };
}

/** Run-level artifacts and the sidecars written once at the end. */
export interface CaptureArtifacts {
	manifestPath: string;
	manifest: ManifestQueue;
	// Site-wide {media id → mobile-variant URL}, accumulated from each page's
	// mobile pass, written once at the end for the alt reconstruct to consume.
	responsiveImages: Record< string, string >;
	// {slug → mobile-DOM scrollHeight} for the alt path's iframe mobile-DOM carry.
	// Resume merges with a prior run (like responsiveImages); written at run end.
	mobileHeights: Record< string, number >;
	aggregator: SiteAnalysisAggregator;
	aggregateAlreadyFresh: boolean;
	resourceStore: CapturedResourceStore;
	// One glyph colour per distinct glyph across the run, so a shared footer
	// serializes the same evidence on every route (#924).
	glyphColors: GlyphColorCache;
}

export interface OpenCaptureRun {
	config: ScreenshotPhaseConfig;
	startTime: number;
	profiles: SourceProfiles;
	inventory: RouteInventory;
	queue: RouteQueue;
	lifecycle: RouteLifecycle;
	browser: CaptureBrowser;
	admission: ReturnType< typeof createRouteAdmission >;
	// A sampled route that resolves to a redirect alias hands its sample slot to
	// the route holding its document (see `onRouteAlias`).
	referenceRoutes: Set< string > | undefined;
	artifacts: CaptureArtifacts;
	evidence: CaptureEvidence;
	tally: CaptureTally;
	entryLinks: EntryRenderedLinks;
	// URL spelling only selects candidates. Successful, byte-identical response
	// bodies prove equivalence before device checks and browser capture. Sharing
	// the proof also prevents parallel workers from observing different pairs.
	documentAliases: { proofs: Map< string, Promise< string | undefined > >; notified: Set< string > };
}

/** An open run with its site-level decisions. */
export interface CaptureRun extends OpenCaptureRun {
	site: SiteDecisions;
}

export async function openCaptureRun( config: ScreenshotPhaseConfig, profiles: SourceProfiles, inventory: RouteInventory, startTime: number ): Promise< OpenCaptureRun > {
	const { run, source } = config;
	// Node reports the process group's memory constraint, including Chromium's
	// children. RSS of this Node process alone misses the dominant capture owner.
	// Explicit concurrency remains caller-owned. Otherwise every runtime is
	// bounded: a process group without a cgroup limit (zero, or the unlimited
	// uint64 sentinel) is still bounded by the machine, as in a microVM sized to
	// the capture. Calibrate on one complete route (including its fresh
	// reference pages) before admitting parallel routes.
	const memoryLimit = run.explicitConcurrency === undefined ? runtimeMemoryLimit() : 0;
	const referenceRoutes = run.referenceSampleUrls ? new Set( run.referenceSampleUrls ) : undefined;
	const admission = createRouteAdmission( { memoryLimit, referenceRoutes } );
	// Per-route deadline (#817): a stalled route holds its slot for a bounded
	// duration, not until some outer deadline ends the whole capture. Derived
	// from the capture time budget and the admitted concurrency, floored, and
	// configurable; 0 disables it.
	const routeDeadlineMs = deriveRouteDeadlineMs( config.inventory.routeDeadlineMs, config.inventory.timeBudget?.timeBudgetMs, run.concurrency );
	const lifecycle = new RouteLifecycle( routeDeadlineMs, inventory.routeBudget, run.server, inventory.entrypoint, source.governors );
	const artifacts = await openCaptureArtifacts( config, inventory );
	const browser = await CaptureBrowser.launch( run.server, () => lifecycle.stopping(), config.inventory.timeBudget?.abandonAt ).catch( error => {
		artifacts.manifest.dispose();
		// failure-class: operational
		throw error;
	} );
	reserveInPlaceViewRoutes( inventory.urls );
	return {
		config, startTime, profiles, inventory, lifecycle, browser, admission, referenceRoutes, artifacts,
		queue: new RouteQueue( inventory.urls, inventory.frontier, source.routeScope, inventory.spellings ),
		evidence: {
			fluidMemo: new Map(), loadGeometry: new LoadGeometryRules(), classBreakpoints: new Set(), classMemo: new Map(), absentDocumentProbes: new AbsentDocumentProbes(),
			rootClassEvidence: new RootClassEvidence(), routeMotion: new RouteMotionEvidence(), serverLinks: new Map(), probeOverruns: new Map(), heldEntrances: { confirmed: 0 }, unfinishedWidgets: { confirmed: 0 }, lostScripts: { confirmed: 0 },
		},
		tally: { captured: 0, skipped: 0, completed: 0, failedRoutes: new Set(), forbiddenRoutes: new Map(), timedOutRoutes: new Set(), retriedRoutes: new Set(), reusedRoutes: new Set(), deferredRoutes: new Set(), absentRoutes: new Set() },
		entryLinks: new EntryRenderedLinks(),
		documentAliases: { proofs: new Map(), notified: new Set() },
	};
}

function readJson< T >( path: string, fallback: T ): T {
	return existsSync( path ) ? JSON.parse( readFileSync( path, 'utf8' ) ) as T : fallback;
}

async function openCaptureArtifacts( config: ScreenshotPhaseConfig, inventory: RouteInventory ): Promise< CaptureArtifacts > {
	const { outputDir, force, maxTotalBytes } = config.run;
	mkdirSync( join( outputDir, 'screenshots', 'desktop' ), { recursive: true } );
	mkdirSync( join( outputDir, 'screenshots', 'mobile' ), { recursive: true } );
	mkdirSync( join( outputDir, 'html' ), { recursive: true } );
	const manifestPath = join( outputDir, 'screenshots', 'manifest.json' );
	const manifest = new ManifestQueue( manifestPath, true );
	try {
		await manifest.init();
		if ( force ) await manifest.resetFailures();
	} catch ( error ) {
		manifest.dispose();
		// failure-class: operational
		throw error;
	}
	return {
		manifestPath, manifest,
		responsiveImages: readJson( join( outputDir, 'responsive-images.json' ), {} ),
		mobileHeights: readJson( join( outputDir, 'html-mobile', 'heights.json' ), {} ),
		// Collects palette/typography/breakpoints for one representative URL
		// (homepage when present). The design-foundation fast path uses this as
		// directional evidence; full-page screenshots still get captured for
		// later per-page/template work.
		aggregator: new SiteAnalysisAggregator(),
		aggregateAlreadyFresh: ! force && hasSingleUrlAggregate( outputDir ),
		resourceStore: new CapturedResourceStore( outputDir, inventory.baseUrl, undefined, maxTotalBytes ),
		glyphColors: new GlyphColorCache(),
	};
}

function hasSingleUrlAggregate( outputDir: string ): boolean {
	const files = [ 'palette.json', 'typography.json', 'breakpoints.json' ];
	for ( const file of files ) {
		try {
			const path = join( outputDir, file );
			if ( ! existsSync( path ) ) return false;
			const parsed = JSON.parse( readFileSync( path, 'utf8' ) ) as { sampledUrls?: unknown };
			if ( parsed.sampledUrls !== ANALYSIS_SAMPLE_LIMIT ) return false;
		} catch {
			return false;
		}
	}
	return true;
}

/** Best-effort sidecar write: a failure is logged, never thrown. */
function writeSidecar( run: OpenCaptureRun, label: string, write: () => void ): void {
	try {
		write();
	} catch ( err ) {
		sendLog( run.config.run.server, `[warn] ${ label } serialize failed: ${ err instanceof Error ? err.message : String( err ) }` );
	}
}

/** Flush every store and sidecar the run accumulated, then close the browser. */
export async function closeCaptureRun( run: OpenCaptureRun ): Promise< void > {
	const { outputDir } = run.config.run;
	const { glyphColors, resourceStore, manifest, responsiveImages, mobileHeights, aggregator } = run.artifacts;
	run.lifecycle.closing = true;
	// Settle glyphs deferred on earlier routes with colours learned later.
	glyphColors.resolveDeferred();
	finalizeBoxTreeHashes( outputDir );
	await resourceStore.flush();
	await Promise.allSettled( run.lifecycle.partialCommitWrites );
	await manifest.flush();
	if (run.inventory.frontier) writeFileSync(join(outputDir, 'linked-page-coverage.json'), JSON.stringify(run.inventory.frontier.coverage(), null, 2));
	// Persist the accumulated responsive-image map (mobile variants) for the
	// alt reconstruct. Best-effort; merge-on-resume already loaded any prior map.
	if ( Object.keys( responsiveImages ).length > 0 ) {
		writeSidecar( run, 'responsive-images', () => writeFileSync( join( outputDir, 'responsive-images.json' ), JSON.stringify( responsiveImages, null, 2 ) ) );
	}
	// Persist mobile-DOM heights (alt iframe carry). The html-mobile/<slug>.html
	// documents are written per-page during capture; this is their size sidecar.
	if ( Object.keys( mobileHeights ).length > 0 ) {
		writeSidecar( run, 'mobile-heights', () => {
			mkdirSync( join( outputDir, 'html-mobile' ), { recursive: true } );
			writeFileSync( join( outputDir, 'html-mobile', 'heights.json' ), JSON.stringify( mobileHeights, null, 2 ) );
		} );
	}
	if ( aggregator.hasSamples() ) writeSidecar( run, 'aggregator', () => aggregator.serialize( outputDir ) );
	try {
		await run.browser.current.close();
	} catch {
		/* best-effort */
	}
}

/** Origin-level findings: a learned rate ceiling, and a client the source blocked. */
function originDiagnostics( run: CaptureRun ): void {
	const { urls, routeDiagnostics } = run.inventory;
	const { governors } = run.config.source;
	const { reusedRoutes, failedRoutes, absentRoutes } = run.tally;
	for (const origin of new Set(urls.map(url => new URL(url).origin))) {
		const blocked = governors?.forOrigin(origin).blockedClient;
		const stats = governors?.forOrigin(origin).stats();
		if (stats?.learnedRateCeiling !== undefined) routeDiagnostics.push({ code: 'source_rate_ceiling_learned', url: origin, scope: 'origin', reason: ((stats.throttleEpisodes ?? 1) > 1 || stats.throttleWaitMs) ? `Source requests paced at ${stats.learnedRateCeiling} req/s for the rest of this capture after sustained throttling` : `Source requests paced at ${stats.learnedRateCeiling} req/s during one throttle episode${stats.rateCeilingActive ? ' (still open when browser capture ended)' : ', then recovered'}`, ...stats });
		if (blocked) {
			routeDiagnostics.push({ code: blocked.code, url: origin, scope: 'origin', reason: blocked.message, ...blocked.evidence, stopReason: blocked.code });
			for (const url of urls.filter(url => new URL(url).origin === origin && !reusedRoutes.has(url) && !absentRoutes.has(url) && !run.artifacts.manifest.getEntry(url)?.html && !failedRoutes.has(url))) {
				routeDiagnostics.push({ code: 'route_capture_pending', url, reason: 'Source blocked this client; pending capture with --resume' });
			}
		}
	}
}

export function summarizeCaptureRun( run: CaptureRun ): ScreenshotResult {
	const { urls, frontier, routeBudget, routeDiagnostics, entrypoint } = run.inventory;
	const { reusedRoutes, deferredRoutes, failedRoutes, absentRoutes } = run.tally;
	const { deadlines, deadlineRows, profileDeadlineRows } = run.lifecycle;
	const { deviceMode, reflowViewports, routeDecisions, sharedChrome } = run.site;
	// Routes the time budget left uncaptured are missing routes: counted as failed.
	const stallDiagnostics = deadlines.diagnostics( urls.filter( url => ! reusedRoutes.has( url ) && ! deferredRoutes.has( url ) && ! absentRoutes.has( url ) ) );
	const stalledUrls = new Set( stallDiagnostics.map( row => row.url ) );
	const budgetDiagnostics = routeBudget?.diagnostics( urls.filter( url => ! stalledUrls.has( url ) && ! deferredRoutes.has( url ) && ! absentRoutes.has( url ) ) ) ?? [];
	if ( budgetDiagnostics.length ) sendLog( run.config.run.server, `[budget] ${ budgetDiagnostics.length } of ${ urls.length } routes left uncaptured by the ${ run.config.inventory.timeBudget!.timeBudgetMs }ms capture time budget` );
	originDiagnostics( run );
	routeDiagnostics.push( ...budgetDiagnostics, ...deadlineRows, ...profileDeadlineRows, ...stallDiagnostics );
	return {
		captured: run.tally.captured,
		skipped: run.tally.skipped,
		failed: failedRoutes.size + budgetDiagnostics.filter( row => row.code !== 'route_omitted_by_budget' ).length + deadlineRows.length + stallDiagnostics.length,
		browserRestarts: run.browser.restarts,
		durationMs: Date.now() - run.startTime,
		manifestPath: run.artifacts.manifestPath,
		urls,
		...(frontier ? {linkedPageCoverage: frontier.coverage()} : {}),
		...(deferredRoutes.size ? {deferredUrls: [...deferredRoutes]} : {}),
		...(routeDiagnostics.length ? {routeDiagnostics} : {}),
		...(deviceMode ? {deviceMode: reflowViewports ? {...deviceMode, routes: summarizeRouteDecisions(routeDecisions)} : deviceMode} : {}),
		...(entrypoint && sharedChrome.results.size ? {sharedChrome: summarizeSharedChrome(entrypoint, sharedChrome.results, sharedChrome.decisions)} : {}),
	};
}
