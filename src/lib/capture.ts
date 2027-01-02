/**
 * `captureWebsite`: one capture run, as an explicit phase sequence.
 *
 *   config          `captureRunConfig` validates `CaptureOptions` and splits it
 *                   into per-phase config (capture/config.ts)
 *   entry source    entry document, platform detection, adapter, route scope
 *                   (capture/entry-source.ts)
 *   route plan      discovery and inventory pruning, then template grouping and
 *                   the route budget (capture/route-plan.ts)
 *   HTTP branch     `acquisition: 'http'` hands the plan to capture-http.ts
 *   browser pass    `captureScreenshots` with reference collection, the asset
 *                   queue, deferral and linked-route hooks (capture/browser-pass.ts)
 *   section media   asset verification and section media (capture/section-media.ts)
 *   derivation      template-cluster derivation and the HTTP fallback for
 *                   budget omissions (capture/template-derivation.ts)
 *   box-tree widths widths a page's script denied the live capture, observed on
 *                   the saved document (capture/rearranged-widths.ts)
 *   outcome         diagnostics and counters; with `checkpoint`, a resumable
 *                   receipt instead of an export (capture/outcome.ts)
 *   export          `website/` and the amended receipt (capture/export-site.ts)
 *   finalize        completeness, source findings, the fidelity reference
 *                   (capture/finalize.ts)
 *
 * Each phase takes its own config plus the typed outputs of the phases before
 * it. The route plan is the one shared, mutable record: the browser pass adds
 * linked canonical aliases, navigation targets and frontier cluster groups to it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findAdapter } from '../adapters/index.js';
import type { PlatformAdapter } from '../types.js';
import { normalizeTrustedOrigins, runWithTrustedOrigins } from './media-fetch/safe-fetch.js';
import type { MissingRoute } from './capture-usability.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import { DEFAULT_CAPTURE_TIME_BUDGET_MS, type RouteLimit } from './route-budget.js';
import { LightSourceRenderer } from './browser-kit/light-source-render.js';
import { staticContentFacts } from './capture/static-content-facts.js';
import { StaticFileAliases } from './route-aliases.js';
import { TEMPLATE_DEFERRAL_LIMITS } from './template-grouping/decisions.js';
import { sourceRequestContext, SourceRequestGovernors } from './source-request-governor.js';
import { withInPlaceViews } from './screenshot/in-place-views.js';
import { assertEntrypointHasContent } from './source-content.js';
import { runBrowserPass } from './capture/browser-pass.js';
import { capturedPagesDeadline } from './capture/captured-routes.js';
import { captureRunConfig, type CaptureRunConfig } from './capture/config.js';
import { resolveEntrySource, type EntrySource } from './capture/entry-source.js';
import { exportSite } from './capture/export-site.js';
import { finalizeCapture } from './capture/finalize.js';
import { checkpointCapture, summarizeCapture } from './capture/outcome.js';
import { CaptureProgressClock } from './capture/progress.js';
import { discoverRoutes, selectRoutes, type RoutePlan } from './capture/route-plan.js';
import { collectSectionMedia } from './capture/section-media.js';
import { deriveTemplateRoutes } from './capture/template-derivation.js';
import { observeRearrangedWidths } from './capture/rearranged-widths.js';

export interface CaptureProgress {
	unit?: 'routes' | 'documents';
	phase: 'discovering' | 'capturing' | 'media' | 'finalizing' | 'complete';
	current?: number;
	total?: number;
	url?: string;
	/**
	 * The routes selected for capture, in capture order. Sent once, on the first
	 * `capturing` event (`current: 0`). Linked pages admitted while capturing can
	 * raise `total` and arrive later as `url` without being listed here.
	 */
	urls?: string[];
	elapsedMs?: number;
	phaseElapsedMs?: number;
}

export interface CaptureOptions {
	/** Opt-in source-only review capture; browser rendering remains the default. */
	acquisition?: 'browser' | 'http';
	/**
	 * Origins the caller vouches for — typically its own machine: a local
	 * development site (WordPress Studio, wp-env, Local) served at e.g.
	 * `http://localhost:8884/`. Each entry is an absolute http(s) URL; its
	 * exact `URL.origin` (scheme, host, port) bypasses the SSRF guard's
	 * loopback/private-host rejection for the entry URL, discovered routes,
	 * subresources, media and every redirect hop. A trusted origin that
	 * redirects to another internal host stays blocked, and with no entry
	 * named the guard behaves exactly as before. Default: nothing vouched.
	 */
	trustedOrigins?: string[];
	/** The explicitly trusted source serves static files; fold queries only on rendered-content proof. */
	staticFiles?: boolean;
	http?: import('./capture-http.js').HttpCaptureOptions;
	/**
	 * Route budget shared by browser and HTTP acquisition: capture at most this
	 * many routes, counting the entrypoint and linked-page admissions. The
	 * entrypoint is always kept; the rest is an even, deterministic spread over
	 * the discovered inventory. Each omitted route is a `route_omitted_by_budget`
	 * discovery diagnostic and counts in `summary.routesOmitted`, never in
	 * `routesFailed`. Browser default: observed-time admission within
	 * `DEFAULT_CAPTURE_TIME_BUDGET_MS` (17 minutes), with no fixed count. HTTP
	 * default: 'all'. An explicit number or 'all' overrides default time admission;
	 * an explicit `timeBudgetMs` still bounds the capture. Browser-only `'templates'`
	 * selects the entrypoint, its navigation destinations, template representatives
	 * and cluster verifiers, plus inventory routes that cannot be fingerprinted;
	 * linked routes enter only as new group seeds. It has no global time budget.
	 */
	routeLimit?: RouteLimit;
	/**
	 * How the route budget picks routes when it truncates the inventory.
	 * `'discovery-order'` (default): the entrypoint plus an even spread.
	 * `'template-coverage'`: fetch each discovered route's server HTML (bounded
	 * by `TEMPLATE_GROUPING_LIMITS`), group routes by template fingerprint, keep
	 * one representative per group after the entrypoint, then fill the rest with
	 * the even spread. It writes `template-groups.json` next to `website/` and
	 * adds `templateGroups` counts to the receipt. Grouping problems never fail
	 * the capture: the selection falls back to `'discovery-order'` with one
	 * `template_grouping_unavailable` discovery diagnostic.
	 */
	routeSelection?: import('./route-budget.js').RouteSelection;
	url: string;
	outputDir: string;
	resume?: boolean;
	captureImages?: boolean;
	/** Learn responsive sizing by sweeping widths instead of freezing one. */
	learnFluid?: boolean;
	/** Bounded rendered-link coverage, layered on adapter discovery. */
	linkedPages?: import('./screenshot/linked-frontier.js').LinkedPageLimits;
	/**
	 * Fail closed when the capture is incomplete. Default is false: a partial
	 * site is still written and returned with `complete: false`. Programmatic
	 * callers that used to guard on `routesFailed > 0` should check `complete`
	 * instead, or pass `strict: true` to reject.
	 */
	strict?: boolean;
	/**
	 * Freeze baseline reference evidence during capture for at most this many
	 * routes (browser capture only): the entrypoint plus an even spread of the
	 * remaining initial routes, or `'all'` for every route. Unsampled routes
	 * skip reference navigations entirely and are reported as uncompared scope
	 * by frozen comparison instead of failing it.
	 *
	 * Omitted (the default), capture defers the reference: it records the
	 * entrypoint's alignment evidence in `reference-stage.json`, opens no
	 * reference pages, and `compare` (or `data-liberation reference`) freezes
	 * it on demand. The receipt records `captureOptions.deferReference`.
	 */
	referenceSample?: number | 'all';
	/** Defer the reference even with `referenceSample` set; the default without one. */
	deferReference?: boolean;
	/**
	 * The release package or asset URL this tool was installed from, when the
	 * caller knows it. Recorded verbatim as the receipt's `producer.package`;
	 * `producer.name` and `producer.version` always come from this tool's own
	 * package metadata. Default: omitted.
	 */
	producerPackage?: string;
	/**
	 * Capture time budget in milliseconds, measured from the start of this call
	 * until export must begin (browser acquisition only). Route admission
	 * closes at the budget minus a grace window (25% of the budget, at most
	 * 60s); routes still running at the budget are abandoned. Enrichment stops
	 * at the budget, or earlier with a per-route reserve. The entrypoint
	 * is always captured first and never skipped. Default: 17 minutes unless
	 * `routeLimit` is explicit. Without an explicit route limit, admission uses
	 * observed route durations and actual overlap; unadmitted routes are
	 * `route_omitted_by_budget` diagnostics, not failures. Abandoned routes (and
	 * unadmitted routes with an explicit route limit) are missing routes:
	 * `route_capture_skipped_budget`, counted in `routesFailed`, making
	 * `complete` false. Recommended: the caller's deadline
	 * minus the post-capture headroom (README, "Capture time budget").
	 */
	timeBudgetMs?: number;
	/** Extra milliseconds after the capture deadline to collect and publish routes. */
	exportBudgetMs?: number;
	/** Save resumable state without exporting when the time budget leaves missing routes. */
	checkpoint?: boolean;
	/**
	 * Milliseconds of the capture time budget reserved per started route for
	 * downstream work (browser acquisition only). Every route that starts —
	 * the entrypoint included — holds this much of the budget unspent, and
	 * admission closes once the remaining window can no longer cover all
	 * reserves plus the candidate's; routes left out this way are
	 * `route_capture_skipped_budget` findings whose reason names the reserve.
	 * Use it when what follows capture costs a fixed amount per captured route
	 * (e.g. a site build): pass the measured per-route downstream cost and
	 * capture admits only as many routes as the reserved budget covers.
	 * Enrichment stops when the captured pages' reserve begins. `abandonAt`
	 * is unchanged: routes already running finish or are abandoned
	 * as before. Has no effect when no time budget governs the capture.
	 * Default: 0 (no per-route reserve).
	 */
	routeReserveMs?: number;
	/**
	 * Per-route capture deadline in milliseconds (browser acquisition only). A
	 * route that exceeds it is abandoned: its context closes, its slot frees
	 * for the next route, and nothing from its in-flight profile is recorded.
	 * With no completed profile it records a `route_capture_timeout` missing
	 * route naming the phase it entered last; otherwise it keeps its completed
	 * profiles and each lost profile is a `route_profile_capture_timeout` (and,
	 * at export, `route_profile_uncaptured`) row. Default: derived from
	 * `timeBudgetMs` and the admitted concurrency, never below
	 * `ROUTE_DEADLINE_MIN_MS` (15 min); without `timeBudgetMs`, that floor
	 * applies on its own. `0` disables the deadline.
	 */
	routeDeadlineMs?: number;
	/**
	 * Largest file export writes into `website/`, in bytes. A captured asset over
	 * it is not written; its references resolve like any missing asset and it is
	 * reported as `asset_exceeds_file_limit`. A page document over it fails that
	 * route (`route_export_failed`). Default: `DEFAULT_MAX_FILE_BYTES` (50 MiB),
	 * matching Static Site Importer's per-file intake limit.
	 */
	maxFileBytes?: number;
	/**
	 * Most bytes export writes into `website/`, every file counted, including the
	 * homepage preview and `source-findings.json`. When the site would exceed it,
	 * export drops units least-valuable first: assets the entrypoint does not
	 * need (largest first, fonts last), then non-entry routes (last in route
	 * order first). The entrypoint and the files it needs are never dropped.
	 * Dropped assets resolve like any missing asset (`asset_exceeds_total_budget`);
	 * dropped routes are missing routes (`route_exceeds_total_budget`).
	 * Default: `DEFAULT_MAX_TOTAL_BYTES` (250 MiB), Static Site Importer's
	 * staged-archive `max_total_uncompressed_bytes`.
	 */
	maxTotalBytes?: number;
	/**
	 * Most files export writes into `website/`, enforced like `maxTotalBytes`.
	 * Default: `DEFAULT_MAX_FILES` (5000), Static Site Importer's staged-archive
	 * `max_entries`.
	 */
	maxFiles?: number;
	/**
	 * Whether routes are also captured in the phone profile (browser
	 * acquisition only). `'auto'` (default) gates the site on the entrypoint:
	 * `'reflow-only'` when the adapter declares no per-device documents and the
	 * desktop and phone identities receive the same server HTML (per-request
	 * nonces, CSRF tokens and timestamps ignored); `'dual'` otherwise. Under a
	 * reflow-only site each route first gets a cheap phone check (images, media
	 * and fonts blocked, bounded settle). A route whose server HTML, element
	 * structure or body classes differ between the identities is captured in
	 * both profiles; every other route in the desktop profile alone, and the
	 * copied CSS produces its phone layout. Pass `'dual'` or `'reflow-only'` to
	 * force a mode for every route. The decisions are `summary.deviceMode`,
	 * `summary.dualRoutes` and the receipt's `deviceMode` record.
	 */
	deviceMode?: import('./screenshot/device-mode.js').DeviceModeRequest;
	/**
	 * Template-clustered capture, phase 1 of #784 (browser acquisition only).
	 * Defaults on when the adapter declares structuredContent; false opts out.
	 * Implies `routeSelection: 'template-coverage'`, adds one verification
	 * member per multi-member cluster to the budget, and derives every other
	 * member of a verified cluster from the representative's captured document
	 * by transplanting its HTTP-acquired content (`template-grouping/transplant.ts`).
	 * Members that fail a gate escalate to the browser pipeline or stay omitted
	 * by budget; derived routes count in `summary.routesDerived`, carry
	 * `route_template_derived` loss rows, and frozen comparison reports them as
	 * uncompared scope (they have no reference evidence). No changes to the
	 * screenshotter itself.
	 */
	templateClusters?: boolean;
	onProgress?: ( progress: CaptureProgress ) => void;
}

export interface UnresolvedAnchor {
	sourceUrl: string;
	reason: string;
	fragment?: string;
	targetCount?: number;
	url?: string;
}

export interface CaptureResult {
	reference?: { status: 'pending' | 'complete' };
	/** True only when export was deferred; resume into the same output directory. */
	checkpoint?: boolean;
	resumable?: boolean;
	/** Captured pages still need a run with enough remaining export reserve. */
	exportPending?: boolean;
	captureReceiptPath: string;
	outputDir: string;
	summary: {
		routesDiscovered: number;
		routesCaptured: number;
		routesSkipped: number;
		routesFailed: number;
		/** Discovered routes the route budget left out; not attempted, not failed. */
		routesOmitted: number;
		/** Opt-in template-clustered capture: routes exported from a verified template (`route_template_derived`). */
		routesDerived?: number;
		durationMs: number;
		complete: boolean;
		entrypointCaptured: boolean;
		/** Browser capture: the site-level device mode. */
		deviceMode?: import('./screenshot/device-mode.js').DeviceMode;
		/** Reflow-only site: routes whose phone check kept them in both profiles. */
		dualRoutes?: number;
	};
	complete: boolean;
	/**
	 * The entrypoint route is in the capture. Always true on a resolved result:
	 * export rejects with the recorded cause when the entrypoint was not rendered.
	 */
	entrypointCaptured: boolean;
	/** Routes that failed to capture, by URL with cause. Excludes source-absent and external-redirect routes. */
	missingRoutes: MissingRoute[];
	failures: Array< { url: unknown; error: unknown } >;
	/** Discovery and capture findings; loss rows carry `unit`, `severity`, `path`, `profile` and `metrics`. */
	discoveryDiagnostics: RouteDiagnostic[];
	unresolvedAnchors: UnresolvedAnchor[];
	provenance: { provider: string; platform: string };
	/** Browser capture: the device-mode decision and the evidence behind it. */
	deviceMode?: import('./screenshot/device-mode.js').DeviceModeDecision;
	/** Browser capture: the entrypoint's one-time chrome probe and the routes that reused it. */
	sharedChrome?: import('./screenshot/chrome-reuse.js').SharedChromeSummary;
}

export interface CaptureDependencies {
	findAdapter( platform: string ): PlatformAdapter | null;
}

export class IncompleteCaptureError extends Error {
	readonly result: CaptureResult;

	constructor( result: CaptureResult ) {
		super( 'Capture is incomplete' );
		this.name = 'IncompleteCaptureError';
		this.result = result;
	}
}

const defaultDependencies: CaptureDependencies = { findAdapter };

export async function captureWebsite(
	options: CaptureOptions,
	dependencies: CaptureDependencies = defaultDependencies
): Promise< CaptureResult > {
	// One vouching decision for the whole run: the caller names the origins it
	// owns (a local dev site on its own machine), and every guard check on
	// this path — discovery, browser request routing, media, sitemap, HTTP
	// acquisition and each redirect hop — sees exactly that set through the
	// capture context. Malformed entries reject here, before any work starts.
	const trusted = normalizeTrustedOrigins( options.trustedOrigins );
	if ( options.staticFiles && ! trusted.has( new URL( options.url ).origin ) ) {
		throw new TypeError( '--static-files requires --trusted-origin for the source origin (staticFiles requires matching trustedOrigins)' );
	}
	const config = await captureRunConfig( options );
	const governors = new SourceRequestGovernors({ captureDeadline: config.browser.timeBudget?.abandonAt });
	return sourceRequestContext.run(governors, async () => {
		try { return await runWithTrustedOrigins( options.trustedOrigins, () => withInPlaceViews( () => runCaptureWebsite( config, dependencies, governors ) ) ); }
		finally {
			const attribution = governors.attribution();
			const stats = governors.stats();
			const waits = stats.flatMap(({ origin, throttleWaitMs }) => throttleWaitMs === undefined ? [] : [{ origin, throttleWaitMs }]);
			if (waits.length) process.stderr.write(`[timing] source throttle recovery ${JSON.stringify(waits)}\n`);
			process.stderr.write(`[source-requests] ${JSON.stringify(stats)} attribution=${JSON.stringify(attribution.origins.map(({ origin, totals }) => ({ origin, totals })))}\n`);
			// Diagnostics must never turn an otherwise successful capture into a failure.
			try {
				mkdirSync(options.outputDir, { recursive: true });
				writeFileSync(join(options.outputDir, 'source-request-attribution.json'), `${JSON.stringify(attribution, null, 2)}\n`);
			} catch { /* Output may be unavailable after a failed capture. */ }
		}
	});
}

async function runCaptureWebsite(
	config: CaptureRunConfig,
	dependencies: CaptureDependencies,
	governors: SourceRequestGovernors
): Promise< CaptureResult > {
	const progress = new CaptureProgressClock( config.startedAt, config.onProgress );
	const renderer = config.entry.staticFiles && config.acquisition !== 'http' ? new LightSourceRenderer( config.entry.url, governors ) : undefined;
	const deadline = config.browser.timeBudget?.admitUntil ?? config.startedAt + DEFAULT_CAPTURE_TIME_BUDGET_MS;
	const staticAliases = config.entry.staticFiles ? new StaticFileAliases( new URL( config.entry.url ).origin, undefined, renderer && ( async ( url, routeScope ) => {
		if ( governors.forOrigin( url ).isPaced ) return undefined;
		const proof = await renderer.read( url, {
			deadline: Math.min( deadline, Date.now() + TEMPLATE_DEFERRAL_LIMITS.renderMs ), routeScope,
			settleMs: TEMPLATE_DEFERRAL_LIMITS.settleMs, requireIdle: true,
		}, staticContentFacts );
		return 'value' in proof ? createHash( 'sha256' ).update( JSON.stringify( proof.value ) ).digest( 'hex' ) : undefined;
	} ), deadline ) : undefined;
	try {
		const source = await resolveEntrySource( config.entry, dependencies, governors, staticAliases );
		const discovered = await discoverRoutes( config.routes, source, governors, progress );
		const plan = await selectRoutes( config.routes, source, discovered, governors );
		progress.emit( { phase: 'capturing', current: 0, total: plan.urls.length, urls: [ ...plan.urls ] } );
		if ( config.acquisition === 'http' ) return await captureOverHttp( config, source, plan, governors, progress );
		const pass = await runBrowserPass( config.browser, source, plan, governors, progress );
		return await finishBrowserCapture( config, source, plan, pass, governors, progress );
	} finally {
		await renderer?.close( deadline );
	}
}

async function finishBrowserCapture( config: CaptureRunConfig, source: EntrySource, plan: RoutePlan, pass: Awaited< ReturnType< typeof runBrowserPass > >, governors: SourceRequestGovernors, progress: CaptureProgressClock ): Promise< CaptureResult > {
	const mediaStartedAt = await collectSectionMedia( config.media, source, plan, pass, governors, progress );
	const derivation = await deriveTemplateRoutes( config.derivation, source, plan, pass, governors, mediaStartedAt );
	const suppliedUrls = source.staticFileAliases
		? await ( await import( './capture/supplied-files.js' ) ).fillSuppliedFiles( config.browser, source, plan, pass, governors )
		: undefined;
	await observeRearrangedWidths( { outputDir: config.media.outputDir, deadline: capturedPagesDeadline( config.media ) } );
	const exportStartedAt = Date.now();
	progress.emit( { phase: 'finalizing', current: pass.screenshotResult.captured, total: pass.screenshotResult.urls.length } );
	const outcome = summarizeCapture( config.completion, source, plan, pass, derivation, governors, suppliedUrls );
	const checkpoint = checkpointCapture( config.completion, source, pass, outcome, progress );
	if ( checkpoint ) return checkpoint;
	const exported = await exportSite( config.completion, source, plan, pass, derivation, outcome, config.templateClustersDecision, exportStartedAt );
	const result = await finalizeCapture( config.completion, source, plan, pass, outcome, exported, progress );
	if ( config.strict && ! result.complete ) throw new IncompleteCaptureError( result ); // failure-class: operational
	return result;
}

/** `acquisition: 'http'`: the plan's routes acquired as server HTML, no browser. */
async function captureOverHttp( config: CaptureRunConfig, source: EntrySource, plan: RoutePlan, governors: SourceRequestGovernors, progress: CaptureProgressClock ): Promise< CaptureResult > {
	const { captureHttpWebsite } = await import( './capture-http.js' );
	const result = await captureHttpWebsite( {
		options: config.http, sourceUrl: source.sourceUrl, platform: source.adapter, detection: source.detection, routeScope: source.routeScope,
		urls: plan.urls, startedAt: config.startedAt, progress: progress.emit, title: plan.title, discoveryDiagnostics: plan.discoveryDiagnostics,
		templateGroups: plan.templateGroups, templateClustersDecision: config.templateClustersDecision, canonicalAliases: plan.aliases, governors, provenance: plan.provenance,
	} );
	assertEntrypointHasContent( config.completion.outputDir, config.completion.entryUrl, source.sourceUrl );
	if ( config.strict && ! result.complete ) throw new IncompleteCaptureError( result ); // failure-class: operational
	return result;
}
