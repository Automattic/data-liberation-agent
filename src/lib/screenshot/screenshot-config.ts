/**
 * The one place `ScreenshotOpts` becomes per-phase config.
 *
 * Callers (the CLI through `captureWebsite`, the runtime API, tests) pass one
 * flat `ScreenshotOpts`. `screenshotPhaseConfig` splits it into the objects
 * each capture phase receives and resolves the defaults those phases used to
 * resolve inline, so a phase reads only its own config.
 */
import { SourceRequestGovernors } from '../source-request-governor.js';
import type {
	CaptureRunConfig, ProfileCaptureConfig, RouteEvidenceConfig, RouteInventoryConfig, RoutePoolConfig,
	ScreenshotOpts, SiteProbeConfig, SourceAccessConfig, SourcePageConfig,
} from './types.js';

/** Source access with its governor set always present. */
export interface ResolvedSourceAccess extends SourceAccessConfig {
	governors: SourceRequestGovernors;
	publicUrlsOnly: boolean;
}

/** Run config with its worker, restart and resume defaults resolved. */
export interface ResolvedRunConfig extends Omit< CaptureRunConfig, 'concurrency' | 'browserRestartEvery' | 'force' > {
	/** The caller's explicit worker count, if any; it disables memory admission. */
	explicitConcurrency?: number;
	/** Route workers, clamped to 1–10. */
	concurrency: number;
	browserRestartEvery: number;
	force: boolean;
}

/** Profile config with its timing defaults resolved. */
export interface ResolvedProfileConfig extends Omit< ProfileCaptureConfig, 'screenshotTimeoutMs' | 'evaluateTimeoutMs' | 'settleMs' > {
	screenshotTimeoutMs: number;
	evaluateTimeoutMs: number;
	settleMs: number;
}

export interface ScreenshotPhaseConfig {
	source: ResolvedSourceAccess;
	inventory: RouteInventoryConfig;
	run: ResolvedRunConfig;
	site: SiteProbeConfig;
	page: SourcePageConfig;
	profile: ResolvedProfileConfig;
	evidence: RouteEvidenceConfig;
	pool: RoutePoolConfig;
}

export function screenshotPhaseConfig( opts: ScreenshotOpts ): ScreenshotPhaseConfig {
	const rawConcurrency = opts.concurrency ?? 6;
	return {
		source: {
			governors: opts.governors ?? new SourceRequestGovernors({ captureDeadline: opts.timeBudget?.abandonAt }),
			sourceTelemetry: opts.sourceTelemetry,
			publicUrlsOnly: opts.publicUrlsOnly ?? false,
			routeScope: opts.routeScope,
			routeSpellings: opts.routeSpellings,
		},
		inventory: {
			urls: opts.urls, primaryUrl: opts.primaryUrl, runtimePaths: opts.runtimePaths, types: opts.types, limit: opts.limit, templateSample: opts.templateSample, nonPage: opts.nonPage,
			linkedPages: opts.linkedPages, linkedCanonicalAliases: opts.linkedCanonicalAliases, timeBudget: opts.timeBudget, routeDeadlineMs: opts.routeDeadlineMs,
			onRouteBudget: opts.onRouteBudget, acquireFrontierOmissions: opts.acquireFrontierOmissions,
		},
		run: {
			outputDir: opts.outputDir, maxTotalBytes: opts.maxTotalBytes, server: opts.server, verbose: opts.verbose, referenceSampleUrls: opts.referenceSampleUrls,
			explicitConcurrency: opts.concurrency,
			concurrency: Math.max( 1, Math.floor( Math.min( 10, rawConcurrency ) ) || 1 ),
			browserRestartEvery: opts.browserRestartEvery ?? 100,
			force: opts.force ?? false,
		},
		site: {
			viewports: opts.viewports, deviceMode: opts.deviceMode, deviceDocumentSelection: opts.deviceDocumentSelection,
			sharedChrome: opts.sharedChrome, additionalProfiles: opts.additionalProfiles, referenceWidths: opts.referenceWidths,
		},
		page: {
			removeSelectors: opts.removeSelectors, initScript: opts.initScript, clientErrorShellSelectors: opts.clientErrorShellSelectors,
			cleanupPolicy: opts.cleanupPolicy, prepareCapture: opts.prepareCapture, resolveClientRedirect: opts.resolveClientRedirect,
			telemetryRequest: opts.telemetryRequest, canonicalizeHtml: opts.canonicalizeHtml, probeExclusions: opts.probeExclusions,
			collectResponsiveImages: opts.collectResponsiveImages, beforeFluid: opts.beforeFluid, beforeSerialize: opts.beforeSerialize, 
			contentFrameSelectors: opts.contentFrameSelectors, isEmbeddedDocument: opts.isEmbeddedDocument,
			restoreRuntimeEmoji: opts.restoreRuntimeEmoji, observeSource: opts.observeSource, deferSourceObservation: opts.deferSourceObservation,
		},
		profile: {
			captureImages: opts.captureImages, maxPageErrorsPerSecond: opts.maxPageErrorsPerSecond,
			learnFluid: opts.learnFluid, fluidWidths: opts.fluidWidths, incompleteSavedProfile: opts.incompleteSavedProfile,
			screenshotTimeoutMs: opts.screenshotTimeoutMs ?? 30_000,
			evaluateTimeoutMs: opts.evaluateTimeoutMs ?? 5_000,
			settleMs: opts.settleMs ?? 1_000,
		},
		evidence: {
			declareSourceProfile: opts.declareSourceProfile, withdrawSourceProfile: opts.withdrawSourceProfile,
			onRouteAlias: opts.onRouteAlias, onProgress: opts.onProgress, onRouteCaptured: opts.onRouteCaptured,
		},
		pool: {
			prioritizePendingRoutes: opts.prioritizePendingRoutes, deferRoute: opts.deferRoute, deferredDocument: opts.deferredDocument, pendingRoute: opts.pendingRoute, sourceAbsentStatus: opts.sourceAbsentStatus,
			waitForPendingRoute: opts.waitForPendingRoute, groupLinkedRoutes: opts.groupLinkedRoutes, probeLinkedRouteAliases: opts.probeLinkedRouteAliases, filterLinkedRouteOmissions: opts.filterLinkedRouteOmissions,
		},
	};
}
