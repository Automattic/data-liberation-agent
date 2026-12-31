import type { UrlType } from '../extraction/sitemap.js';
import type { CaptureProfile } from './capture-profiles.js';

export interface CaptureLogSink {
	sendLoggingMessage( message: { level: 'info'; data: string } ): void | Promise< void >;
}

export interface Viewport extends CaptureProfile {}

// Desktop stays at 1440×900 with a native device pixel ratio. DPR is
// observable by source runtimes and can change geometry, not just PNG size.
export function defaultViewports(mobile: { width: number; height: number }): Viewport[] {
	return [
		{ id: 'desktop', width: 1440, height: 900 },
		{ id: 'mobile', width: mobile.width, height: mobile.height },
	];
}

/** Native desktop DPR: fractional downscaling changes source runtime layout
 * (e.g. Canva's frame sizing), even at an unchanged CSS viewport. */
export const SCREENSHOT_DEVICE_SCALE_FACTOR = 1;

/**
 * Source access shared by every phase that touches the source: one governor
 * per origin, the platform's telemetry, request publicity and the adapter's
 * route scope.
 */
export interface SourceAccessConfig {
	governors?: import('../source-request-governor.js').SourceRequestGovernors;
	sourceTelemetry?: import('../../platform/types.js').Platform['sourceTelemetry'];
	/** Reject non-public requests and redirect targets during browser capture. */
	publicUrlsOnly?: boolean;
	routeScope?: import('../../platform/types.js').SiteRouteScope;
	/** The capture's published route addresses; a capture given none starts its own from `urls`. */
	routeSpellings?: import('../url/route-scope.js').RouteSpellings;
}

/** Inventory phase: which routes the capture starts with and how the linked frontier admits more. */
export interface RouteInventoryConfig {
	urls: string[];
	primaryUrl?: string; // reference for same-origin enforcement
	/** Platform runtime namespaces on the primary source origin, excluded from route admission. */
	runtimePaths?: string[];
	types?: UrlType[];
	/** Route budget for the whole capture: initial routes and linked admissions together. */
	limit?: number;
	/**
	 * Template-sample admission for linked routes (`routeLimit: 'templates'`):
	 * the omission reason for a route that does not seed its template group, or
	 * undefined to capture it. Refusals record `route_omitted_by_template_sampling`.
	 */
	templateSample?: ( url: string ) => string | undefined;
	/** A route whose server response already proved it no page: a file, refused as `non_document_url` like a link with a file extension, or an image view (`route_image_view`). */
	nonPage?: ( url: string ) => import('./linked-frontier.js').NonPage | undefined;
	/** Expand rendered same-origin links through the normal capture queue. */
	linkedPages?: import('./linked-frontier.js').LinkedPageLimits;
	/** Routes whose rel=canonical is another inventory route; links to them count as links to that route. */
	linkedCanonicalAliases?: readonly import('../route-aliases.js').CanonicalRouteAlias[];
	/**
	 * Capture time budget window (see `capture-time-budget.ts`). The entrypoint
	 * starts first; no other route starts after `admitUntil`; routes still
	 * running at `abandonAt` are abandoned. Uncaptured routes are reported as
	 * `route_capture_skipped_budget` and counted in `failed`. Default: none.
	 */
	timeBudget?: import('../capture-time-budget.js').CaptureTimeBudgetWindow;
	/** Share the browser's admission ledger with post-capture stages. */
	onRouteBudget?: ( budget: import('../capture-time-budget.js').RouteTimeBudget ) => void;
	/** The adapter will try to acquire frontier omissions over HTTP. */
	acquireFrontierOmissions?: boolean;
	/**
	 * Per-route deadline in milliseconds: a route that exceeds it is abandoned,
	 * its contexts closed, and it records `route_capture_timeout` -- or, when a
	 * profile completed before the deadline, keeps that profile and records
	 * `route_profile_capture_timeout` per lost profile. 0 disables it.
	 * Default: derived from the capture time budget and the admitted
	 * concurrency (budget/concurrency, never below `ROUTE_DEADLINE_MIN_MS`), or
	 * `ROUTE_DEADLINE_MIN_MS` without a budget.
	 */
	routeDeadlineMs?: number;
}

/** Run phase: output directory, resource limits, browser lifetime and route workers. */
export interface CaptureRunConfig {
	outputDir: string;
	maxTotalBytes?: number;
	/** Maximum route workers. Explicit values override runtime-memory admission;
	 * defaults to 6 on unconstrained hosts, measured admission under a Node memory constraint. */
	concurrency?: number;
	browserRestartEvery?: number; // default: 100
	force?: boolean;
	server?: CaptureLogSink;
	verbose?: boolean;
	/**
	 * Routes that produce fresh reference pages. When given, memory admission
	 * estimates these routes and the routes outside the bounded reference
	 * sample separately, so a route without reference pages reserves its own
	 * smaller working set. Default: every route opens reference pages.
	 */
	referenceSampleUrls?: readonly string[];
}

/** Site-probe phase: which profiles exist and what the entrypoint decides once for every route. */
export interface SiteProbeConfig {
	viewports?: Viewport[];
	/**
	 * Whether the default phone profile is captured as its own document (see
	 * `device-mode.ts`). `auto` decides once on the entrypoint before route
	 * capture. Ignored when `viewports` is given. Default: `dual`.
	 */
	deviceMode?: import('./device-mode.js').DeviceModeRequest;
	/** The adapter selects among per-device documents at export, so `auto` keeps both profiles. */
	deviceDocumentSelection?: boolean;
	/**
	 * Probe the entrypoint's shared chrome (header, navigation, footer) once per
	 * profile and reuse that evidence on every route whose chrome matches (see
	 * `chrome-reuse.ts`). Default: on unless `viewports` is given.
	 */
	sharedChrome?: boolean;
	additionalProfiles?: import('../../adapters/page-actions.js').LiberationHooks['additionalProfiles'];
	referenceWidths?: import('./capture-profiles.js').ReferenceWidths;
}

/** Source-page hooks: adapter behaviour run on every source page the capture opens. */
export interface SourcePageConfig {
	/** Adapter-declared selectors removed from each page before capture (seam 1). */
	removeSelectors?: string[];
	initScript?: (page: import('playwright').Page) => Promise<void>;
	/** Adapter-declared selectors recognizing a client-error shell document; a page whose
	 *  serialized HTML matches one is refused instead of saved (#917). */
	clientErrorShellSelectors?: string[];
	cleanupPolicy?: import('../source-cleanup.js').CleanupPolicy;
	/** Adapter imperative capture hook, run after removeSelectors. Best-effort. */
	prepareCapture?: (
		page: import('playwright').Page,
		ctx: import('../../adapters/page-actions.js').LiberationContext
	) => Promise< void >;
	resolveClientRedirect?: ( page: import('playwright').Page, url: string, destination?: string ) => Promise< string | undefined >;
	/** Adapter-declared telemetry: pending requests it recognizes never hold a readiness wait. */
	telemetryRequest?: import('./page-helpers.js').TelemetryRequest;
	/** Adapter rewrite applied to every serialized HTML artifact before it is stored. */
	canonicalizeHtml?: ( html: string, document?: string ) => string;
	/** Adapter-declared platform-runtime regions interaction probing never drives. */
	probeExclusions?: readonly import('./probe-exclusions.js').ProbeExclusion[];
	/**
	 * Adapter hook returning the viewport-specific image variants a platform's
	 * runtime swapped in (seam 2). The capture path stays CDN-agnostic.
	 */
	collectResponsiveImages?: (
		page: import('playwright').Page,
		ctx: import('../../adapters/page-actions.js').LiberationContext
	) => Promise< Record< string, string > >;
	/** Adapter hook run immediately before fluid learning. Best-effort. */
	beforeFluid?: (
		page: import('playwright').Page,
		ctx: import('../../adapters/page-actions.js').LiberationContext
	) => Promise< void >;
	/** Adapter-declared iframes containing authored page content. */
	contentFrameSelectors?: readonly string[];
	/** Preserve adapter-declared frame surfaces when freezing mobile HTML. */
	isEmbeddedDocument?: import('../../adapters/page-actions.js').LiberationHooks['isEmbeddedDocument'];
	/** Adapter hook run before the baseline snapshot, without resizing. Best-effort. */
	beforeSerialize?: (
		page: import('playwright').Page,
		ctx: import('../../adapters/page-actions.js').LiberationContext
	) => Promise< void >;
	/** Adapter-owned runtime emoji restoration (`LiberationHooks.runtimeEmoji`), before every serialization. */
	restoreRuntimeEmoji?: ( page: import('playwright').Page ) => Promise< import('./manifest-queue.js').ProfileDiagnostic[] >;
	/** Product-owned evidence observer, after source cleanup and before geometry rewriting. */
	/** The source callback only checkpoints alignment evidence; it opens no reference pages. */
	deferSourceObservation?: boolean;
	observeSource?: ( page: import('playwright').Page, url: string, device: string, errors: readonly string[], browserProfile?: Readonly<{ isMobile: boolean; hasTouch: boolean }>, profile?: import('./capture-profiles.js').CaptureProfile, boundary?: import('../source-navigation.js').ExternalBoundary, budgetMs?: number, accessGate?: import('../access-gate.js').AccessGateEvidence ) => Promise<void>;
}

/** Profile phase: how one profile pass renders, learns and saves its document. */
export interface ProfileCaptureConfig {
	screenshotTimeoutMs?: number; // default: 30_000
	/** Capture full-page and scrolled PNGs. Default: false; HTML/CSS and sidecars remain enabled. */
	captureImages?: boolean;
	evaluateTimeoutMs?: number; // default: 5_000
	/** Per-profile uncaught-error ceiling in a one-second bucket (default 2,000). */
	maxPageErrorsPerSecond?: number;
	settleMs?: number; // default: 1_000
	/**
	 * Learn how the source sizes itself by sweeping viewport widths with its
	 * runtime alive, then emit the learned CSS instead of the pixels that
	 * runtime happened to compute at the capture width. Costs one sweep per
	 * captured responsive document, with the same ladder spanning phone,
	 * tablet and desktop widths so each document can reflow wherever it is served.
	 */
	learnFluid?: boolean;
	/** Exact widths to observe when learning. Defaults to an adaptive sample of DEFAULT_SWEEP_WIDTHS. */
	fluidWidths?: number[];
	/** A reused profile may need a fresh browser snapshot when frozen evidence proves it incomplete. */
	incompleteSavedProfile?: ( url: string, profile: Viewport, htmlPath: string ) => boolean;
}

/** Route-evidence callbacks: what the caller is told about each route as it settles. */
export interface RouteEvidenceConfig {
	/** Declare required cells before navigating, so failed profiles stay pending. */
	declareSourceProfile?: (url: string, profile: import('./capture-profiles.js').CaptureProfile) => void;
	/**
	 * A route's `profile` rendered no document of the route (see
	 * `ManifestEntry.phoneSentTo`): its declared reference cells are withdrawn.
	 */
	withdrawSourceProfile?: ( url: string, profile: string ) => void;
	/**
	 * A route resolved to a server redirect alias of `target`, the queued route
	 * that captures its document. Evidence owed to the alias follows the target.
	 */
	onRouteAlias?: ( url: string, target: string ) => void;
	/**
	 * Per-URL progress callback. Fired after each URL finishes (success,
	 * fail, or skip). `current` is the count of completed URLs (1-indexed),
	 * `total` is the total to capture. Used by the watch TUI so the
	 * "discovery → extraction" gap stops looking like a hang.
	 */
	onProgress?: ( current: number, total: number, url: string ) => void;
	/**
	 * Fired once per route whose documents were saved, with their paths
	 * relative to `outputDir`, whether the capture already stored a URL's bytes,
	 * and the separate interaction states export wires onto its documents.
	 */
	onRouteCaptured?: ( url: string, documents: string[], stored: ( resourceUrl: string ) => boolean, interactions: import('./interaction-capture.js').InteractionStatesReport | undefined, profiles?: import('./manifest-queue.js').ManifestEntry['profiles'] ) => void;
}

/** Pool phase: caller-owned ordering, deferral and grouping of pending routes. */
export interface RoutePoolConfig {
	/** Reorder only unstarted inventory routes after the entrypoint has rendered. */
	prioritizePendingRoutes?: ( urls: string[] ) => string[];
	/** Asked when a route comes up for admission: true leaves it to the caller (template-cluster derivation). */
	deferRoute?: ( url: string ) => boolean;
	/** A deferred route's document: its links are expanded as a finished route's would be. */
	deferredDocument?: ( url: string ) => Promise< import('./capture-run.js').RenderedDocument | undefined >;
	/** A route whose server response already proved missing (404/410) and that browser capture would request from that server: recorded absent at admission, with no browser work. */
	sourceAbsentStatus?: ( url: string ) => 404 | 410 | undefined;
	/** Keep undecided template members outside the pool while seeds/checks run. */
	pendingRoute?: ( url: string ) => boolean;
	/** Next outstanding deferral check; undefined when none can currently progress. */
	waitForPendingRoute?: () => Promise< void > | undefined;
	/** Group newly discovered links before frontier admission, then rank pending work. */
	groupLinkedRoutes?: ( urls: string[] ) => Promise< readonly import('../route-aliases.js').CanonicalRouteAlias[] | void >;
	/** Filter proven platform-generated pages before linked-route admission. */
	filterLinkedRouteOmissions?: ( urls: string[] ) => Promise< string[] >;
	/** Prove frontier aliases before budget admission, independently of grouping. */
	probeLinkedRouteAliases?: ( urls: string[] ) => Promise< readonly import('../route-aliases.js').CanonicalRouteAlias[] >;
}

/**
 * The caller-facing options of `captureScreenshots`: every phase's config in
 * one flat record. `screenshotPhaseConfig` (screenshot-config.ts) splits it,
 * once, into the per-phase objects the phases receive.
 */
export interface ScreenshotOpts extends SourceAccessConfig, RouteInventoryConfig, CaptureRunConfig, SiteProbeConfig, SourcePageConfig, ProfileCaptureConfig, RouteEvidenceConfig, RoutePoolConfig {}

export interface ScreenshotResult {
	captured: number;
	skipped: number;
	failed: number;
	browserRestarts: number;
	durationMs: number;
	manifestPath: string;
	/** Every URL processed, including redirect targets queued during capture. */
	urls: string[];
	linkedPageCoverage?: import('./linked-frontier.js').LinkedPageCoverage;
	/** Routes `deferRoute` took out of the browser pass. */
	deferredUrls?: string[];
	/** Findings about input routes dropped before capture (`route_off_origin`) or left by the time budget (`route_capture_skipped_budget`). */
	routeDiagnostics?: import('../capture-export-routes.js').RouteDiagnostic[];
	/** The device-mode decision, when `deviceMode` applied (no explicit `viewports`). */
	deviceMode?: import('./device-mode.js').DeviceModeDecision;
	/** The entrypoint's one-time chrome probe per profile and which routes reused it. */
	sharedChrome?: import('./chrome-reuse.js').SharedChromeSummary;
}
