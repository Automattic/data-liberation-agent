/**
 * Browser-pass phase: every planned route rendered through `captureScreenshots`.
 *
 * Opens the frozen reference collector, the asset acquisition queue and (with
 * template clusters) the deferral that takes verified cluster members out of
 * the browser pass, then runs the pass with the adapter's page hooks and the
 * linked-route hooks (`linked-routes.ts`). Captured routes feed the asset
 * queue and the deferral as they finish; the queue drains before the phase
 * returns.
 */
import { join } from 'node:path';
import type { ImageAcquisition } from '../../platform/types.js';
import type { PlatformAdapter } from '../../types.js';
import { AssetAcquisitionQueue } from '../asset-acquisition-queue.js';
import { dequeueMedia, enqueueMedia } from '../media-queue.js';
import { catalogImageSources } from '../product-row.js';
import type { ScreenshotOpts, ScreenshotResult } from '../screenshot/types.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { DEFAULT_CAPTURE_TIME_BUDGET_MS } from '../route-budget.js';
import { extractNavigationLandmarkLinks } from '../html-extract/index.js';
import { sourceAbsentStatus } from '../template-grouping/decisions.js';
import { cleanupPolicy, withoutCleanedElements } from '../source-cleanup.js';
import { normalizedUrl } from '../url/route-key.js';
import type { BrowserPassConfig } from './config.js';
import type { ImageViews } from '../template-grouping/image-views.js';
import type { EntrySource } from './entry-source.js';
import { capturedRouteUrls } from './captured-routes.js';
import { linkedRouteHooks } from './linked-routes.js';
import type { CaptureProgressClock } from './progress.js';
import type { RoutePlan } from './route-plan.js';

export type ReferenceCollector = ReturnType< typeof import('../fidelity/reference.js').createReferenceCollector >;
export type TemplateClusterDeferral = import('../template-grouping/deferral.js').TemplateClusterDeferral;

/** The adapter knowledge deferral and post-capture derivation share. */
export type DerivationContract = ReturnType< typeof derivationContract >;

export interface BrowserPass {
	screenshotResult: ScreenshotResult;
	reference: ReferenceCollector;
	deferral?: TemplateClusterDeferral;
	/** Structured-content product images, verified with page images. */
	catalogImages: string[];
	imageAcquisition?: ImageAcquisition;
	catalogImagesOmitted: ReadonlySet< string >;
	derivationContract: DerivationContract;
	/** Desktop source responses from this pass, never re-fetched as proof of a match. */
	suppliedChromeSources?: ReadonlyMap< string, string >;
}

/**
 * Deferral and post-capture derivation derive members under one contract:
 * a member the deferral check accepts must derive after capture too.
 */
export function derivationContract( adapter: PlatformAdapter ) {
	const { liberation } = adapter;
	const policy = cleanupPolicy( liberation?.cleanupRules );
	return {
		templateIdentity: adapter.templateIdentity,
		styleNormalization: adapter.templateStyleNormalization,
		rewriteDerivedMedia: adapter.liberation?.rewriteDerivedMedia?.bind( adapter.liberation ),
		runtimeWidgetSelectors: adapter.liberation?.runtimeWidgetSelectors,
		// The captured documents were cleaned; the server documents were not.
		canonicalizeHtml: ( html: string ): string => {
			const cleaned = withoutCleanedElements( html, policy );
			return liberation?.canonicalizeHtml ? liberation.canonicalizeHtml( cleaned ) : cleaned;
		},
		runtimeStateClasses: adapter.runtimeStateClasses,
	};
}

/** Runs the adapter's document loader and init script on every source page. */
function sourcePageInitializer( adapter: PlatformAdapter ): ScreenshotOpts['initScript'] {
	const liberation = adapter.liberation;
	if ( ! liberation?.loadDocument && ! liberation?.initScript ) return undefined;
	return async ( page: import('playwright').Page ): Promise<void> => {
		if ( liberation.loadDocument ) {
			const { installSourceDocumentLoader } = await import( '../source-navigation.js' );
			installSourceDocumentLoader( page, async ( url, timeout ) => {
				const document = await liberation.loadDocument!( page, url, timeout );
				return document && { url, status: 200, headers: document.headers, body: Buffer.from( document.html ) };
			} );
		}
		await liberation.initScript?.( page );
	};
}

/** The adapter's source-page behaviour, as both the pass and the reference collector take it. */
async function adapterPageOptions( adapter: PlatformAdapter ) {
	const liberation = adapter.liberation;
	return {
		cleanupPolicy: ( await import( '../source-cleanup.js' ) ).cleanupPolicy( liberation?.cleanupRules ),
		telemetryRequest: liberation?.telemetryRequest?.bind( liberation ),
		removeSelectors: liberation?.removeSelectors,
		prepareCapture: liberation?.prepare,
		readPreparation: liberation?.readPreparation?.bind( liberation ),
		engagementStats: liberation?.engagementStats,
		contentFrameSelectors: liberation?.contentFrameSelectors,
		initializePage: sourcePageInitializer( adapter ),
		clientErrorShellSelectors: liberation?.clientErrorShellSelectors,
	};
}

async function openTemplateDeferral( config: BrowserPassConfig, source: EntrySource, plan: RoutePlan, governors: SourceRequestGovernors, contract: DerivationContract ): Promise< TemplateClusterDeferral | undefined > {
	if ( ! config.templateClusters || ! plan.templateGrouping?.report ) return undefined;
	const { TemplateClusterDeferral } = await import( '../template-grouping/deferral.js' );
	return new TemplateClusterDeferral( {
		sourceUrl: source.sourceUrl, outputDir: config.outputDir, routeScope: source.routeScope, governors,
		...contract,
		// Light renders stop with the capture window, or the default one without a time budget.
		deadline: config.timeBudget?.abandonAt ?? config.startedAt + DEFAULT_CAPTURE_TIME_BUDGET_MS,
	}, () => source.staticFileAliases
		// A distinct static query needs its own capture, not a template projection.
		? plan.clusterRankingGroups.filter( group => ! group.members.some( url => new URL( url ).search ) )
		: plan.clusterRankingGroups );
}

/**
 * A capture resumed from a release that captured image views holds them as
 * routes, and may hold their images in the media queue. Export ships every
 * stored route, and section media now acquires the images with their thumbnails.
 */
async function forgetStoredImageViews( outputDir: string, imageViews: ImageViews ): Promise< void > {
	const { ManifestQueue } = await import( '../screenshot/manifest-queue.js' );
	const manifest = new ManifestQueue( join( outputDir, 'screenshots', 'manifest.json' ) );
	await manifest.init();
	const stored = manifest.urls().filter( url => imageViews.get( url ) );
	if ( ! stored.length ) return;
	for ( const url of stored ) await manifest.removeEntry( url );
	await manifest.flush();
	dequeueMedia( outputDir, new Set( stored.map( url => imageViews.get( url )!.imageUrl ) ) );
}

export async function runBrowserPass( config: BrowserPassConfig, source: EntrySource, plan: RoutePlan, governors: SourceRequestGovernors, progress: CaptureProgressClock ): Promise< BrowserPass > {
	const { sourceUrl, adapter, routeScope } = source;
	const { outputDir, timeBudget } = config;
	const liberation = adapter.liberation;
	const { captureScreenshots } = await import( '../screenshot/screenshotter.js' );
	const { createReferenceCollector, priorFidelityReference } = await import( '../fidelity/reference.js' );
	const page = await adapterPageOptions( adapter );
	const reference = createReferenceCollector( outputDir, sourceUrl, plan.urls, {
		defer: config.deferReference,
		// Reused routes are not navigated again: their frozen reference carries over.
		resume: config.resume === true ? priorFidelityReference( outputDir, sourceUrl ) : undefined,
		adapterId: adapter.id,
		trustedOrigins: config.trustedOrigins,
		routeScope,
		publicUrlsOnly: true,
		...page,
		referenceSample: config.referenceSample,
	} );
	const imageAcquisition = plan.structuredContent?.imageAcquisition;
	const resolveOriginal = imageAcquisition?.resolveOriginal ?? adapter.resolveImageOriginal?.bind( adapter );
	const assetQueue = new AssetAcquisitionQueue( outputDir, timeBudget, resolveOriginal, undefined, timeBudget?.admitUntil, config.portableMediaTotalBytes, imageAcquisition?.preferredUrl, sourceUrl );
	if ( config.resume && timeBudget?.routeReserveMs ) assetQueue.includeCapturedRoutes( capturedRouteUrls( outputDir ).filter( url => ! plan.imageViews?.get( url ) ) );
	const catalogImages = catalogImageSources( plan.contentEntries.map( entry => entry.product ) ).sources;
	assetQueue.enqueueCatalog( sourceUrl, catalogImages );
	const contract = derivationContract( adapter );
	// Verified clusters' members leave the browser pass for derivation (#784).
	const deferral = await openTemplateDeferral( config, source, plan, governors, contract );
	const suppliedChromeSources = source.staticFileAliases ? new Map< string, string >() : undefined;
	const screenshotResult = await captureScreenshots( {
		governors, maxTotalBytes: config.maxTotalBytes, urls: plan.urls, routeScope, routeSpellings: plan.spellings, outputDir, primaryUrl: sourceUrl,
		runtimePaths: adapter.runtimePaths, sourceTelemetry: adapter.sourceTelemetry,
		linkedPages: config.linkedPages,
		...linkedRouteHooks( config, source, plan, governors ),
		additionalProfiles: liberation?.additionalProfiles,
		deviceMode: config.deviceMode,
		deviceDocumentSelection: Boolean( liberation?.documentSelection ),
		referenceWidths: liberation?.referenceWidths,
		declareSourceProfile: reference.declare,
		incompleteSavedProfile: config.resume ? reference.incompleteSavedProfile : undefined,
		captureImages: config.captureImages,
		learnFluid: config.learnFluid,
		force: config.resume !== true,
		removeSelectors: page.removeSelectors,
		initScript: page.initializePage,
		clientErrorShellSelectors: page.clientErrorShellSelectors,
		probeExclusions: liberation?.probeExclusions,
		cleanupPolicy: ( await import( '../source-cleanup.js' ) ).cleanupPolicy( liberation?.cleanupRules ),
		prepareCapture: page.prepareCapture,
		telemetryRequest: page.telemetryRequest,
		resolveClientRedirect: liberation?.resolveClientRedirect,
		preserveQueryRoutes: Boolean( source.staticFileAliases ),
		beforeFluid: liberation?.beforeFluid,
		beforeSerialize: suppliedChromeSources ? async ( page, context ) => {
			if ( context.viewport === 'desktop' && context.serverHtml ) suppliedChromeSources.set( context.url, context.serverHtml );
			await liberation?.beforeSerialize?.( page, context );
		} : liberation?.beforeSerialize,
		contentFrameSelectors: page.contentFrameSelectors,
		isEmbeddedDocument: liberation?.isEmbeddedDocument?.bind( liberation ),
		restoreRuntimeEmoji: liberation?.runtimeEmoji?.restore,
		deferSourceObservation: config.deferReference,
		observeSource: async ( ...args ) => {
			const [ sourcePage, url ] = args;
			if ( normalizedUrl( url ) === normalizedUrl( sourceUrl ) ) {
				for ( const link of extractNavigationLandmarkLinks( await sourcePage.content(), url ) ) plan.navigationTargets.add( normalizedUrl( plan.spellings.of( link.href ) ) );
			}
			await reference.observe( ...args );
		},
		// Memory admission reserves for what a route opens: bounded samples
		// leave most routes without fresh reference pages.
		...( config.deferReference ? { referenceSampleUrls: [] } : reference.sampledSourceUrls ? { referenceSampleUrls: reference.sampledSourceUrls } : {} ),
		// A menu link the source redirects lands on its target: that page is the
		// navigation destination, so it keeps the navigation link's priority.
		onRouteAlias: ( url: string, target: string ) => {
			if ( plan.navigationTargets.has( normalizedUrl( url ) ) ) plan.navigationTargets.add( normalizedUrl( target ) );
			reference.alias( url, target );
		},
		withdrawSourceProfile: reference.withdraw,
		...( liberation?.canonicalizeHtml ? { canonicalizeHtml: liberation.canonicalizeHtml.bind( liberation ) } : {} ),
		...( liberation?.responsiveImages ? { collectResponsiveImages: liberation.responsiveImages.bind( liberation ) } : {} ),
		publicUrlsOnly: true,
		...( timeBudget ? { timeBudget: { ...timeBudget, assetBacklog: () => assetQueue.backlog() } } : {} ),
		...( config.routeDeadlineMs !== undefined ? { routeDeadlineMs: config.routeDeadlineMs } : {} ),
		onProgress: ( current, total, url ) => progress.emit( { phase: 'capturing', current, total, url } ),
		onRouteCaptured: ( url, documents, stored, interactions, profiles ) => {
			assetQueue.enqueueRoute( url, documents, stored );
			deferral?.routeCaptured( url, documents[ 0 ], interactions, profiles );
		},
		// Template grouping's server response already proved these routes missing (#2531),
		// unless the adapter's document loader may serve a virtual route the server lacks.
		...( plan.templateGrouping?.report && ! liberation?.loadDocument ? { sourceAbsentStatus: ( url: string ) => sourceAbsentStatus( plan.templateGrouping?.report, url ) } : {} ),
		...( deferral && config.routeLimit !== 'templates' ? {
			deferRoute: ( url: string ) => deferral.defers( url ),
			deferredDocument: ( url: string ) => deferral.deferredDocument( url ),
			pendingRoute: ( url: string ) => deferral.pending( url ),
			waitForPendingRoute: () => deferral.waitForCheck(),
		} : {} ),
	} );
	const catalogImagesOmitted = await assetQueue.drain();
	if ( config.resume && plan.imageViews ) await forgetStoredImageViews( outputDir, plan.imageViews );
	enqueueMedia( outputDir, plan.imageViews?.unnamedImages() ?? [], adapter.resolveImageOriginal?.bind( adapter ) );
	// Finish reference cells attempted in the route pass; this does not add to the exported pages.
	if ( ! config.deferReference ) await reference.reobserveUnready( timeBudget?.abandonAt );
	process.stderr.write(
		`[timing] browser-capture ${ screenshotResult.durationMs }ms (${ screenshotResult.captured } captured, ${ screenshotResult.failed } failed)\n`
	);
	return { screenshotResult, reference, deferral, catalogImages, catalogImagesOmitted, imageAcquisition, derivationContract: contract, suppliedChromeSources };
}
