/**
 * Export phase: the captured routes become `website/` and its receipt.
 *
 * Writes the portable site (`capture-export.ts`), proves the entrypoint has
 * content, then amends the receipt with what only the run knows: platform
 * detection, the homepage preview, reference status, template grouping and
 * clustering, device mode, shared chrome and engagement stats.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExportTimeBudget } from '../capture-export-time-budget.js';
import type { ExportCaptureOptions } from '../capture-export.js';
import { isExportTimeOmission } from '../capture-usability.js';
import { scopedRouteKey } from '../url/route-scope.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import type { CaptureManifestEntry, ScreenshotManifest } from '../capture-export-collection.js';
import { assertEntrypointHasContent } from '../source-content.js';
import type { BrowserPass } from './browser-pass.js';
import { capturedPagesDeadline } from './captured-routes.js';
import type { CompletionConfig, TemplateClustersDecision } from './config.js';
import type { EntrySource } from './entry-source.js';
import type { CaptureOutcome } from './outcome.js';
import type { RoutePlan } from './route-plan.js';
import type { TemplateDerivation } from './template-derivation.js';

export interface ExportedSite {
	captureReceiptPath: string;
	/** The fields of the amended receipt that finalization reads. */
	receipt: {
		discoveryDiagnostics?: RouteDiagnostic[];
		sourceProfile?: { documentSelection?: { routes?: { missing?: string[] }[] } };
	};
}

async function writeWebsite( config: CompletionConfig, source: EntrySource, plan: RoutePlan, pass: BrowserPass, outcome: CaptureOutcome, exportStartedAt: number ): Promise< string > {
	const { adapter, sourceUrl } = source;
	const { screenshotResult } = pass;
	const { contentSource, contentEntries, structuredContent } = plan;
	const { exportWebsiteCapture } = await import( '../capture-export.js' );
	const { precollectCapturedRoutes } = await import( '../capture-export-parallel.js' );
	const recognizeDocument = adapter.liberation?.isEmbeddedDocument?.bind( adapter.liberation );
	const embeddedDocumentAssets = recognizeDocument && ! outcome.blockedClient
		? await ( await import( '../embedded-document-assets.js' ) ).acquireEmbeddedDocumentAssets( config.outputDir, recognizeDocument, config.limits, capturedPagesDeadline( config ) )
		: undefined;
	const exportOptions: ExportCaptureOptions = {
		embeddedDocumentAssets,
		catalogImagesOmitted: pass.catalogImagesOmitted,
		...( contentSource && contentEntries.length ? { structuredContent: { source: contentSource, entries: contentEntries, categories: structuredContent?.categories, brands: structuredContent?.brands } } : {} ),
		outputDir: config.outputDir,
		sourceUrl,
		platform: source.detection.platform,
		nonContentAttributes: adapter.nonContentAttributes,
		canonicalizeHtml: adapter.liberation?.canonicalizeHtml?.bind( adapter.liberation ),
		linkImages: plan.imageViews?.linkImages.bind( plan.imageViews ),
		routeScope: source.routeScope,
		resolveDocumentSelection: adapter.liberation?.documentSelection,
		normalizeExportDocument: adapter.liberation?.normalizeExportDocument,
		...( screenshotResult.deviceMode ? { deviceMode: screenshotResult.deviceMode.mode } : {} ),
		title: plan.title,
		summary: outcome.summary,
		canonicalAliases: plan.aliases,
		failures: outcome.failures,
		discoveryDiagnostics: outcome.captureDiagnostics,
		limits: config.limits,
		exportTimeBudget: config.exportDeadline === undefined ? undefined : new ExportTimeBudget( { deadline: config.exportDeadline, startedAt: exportStartedAt } ),
		provenance: plan.provenance,
	};
	const precollected = await precollectCapturedRoutes( exportOptions );
	try {
		return exportWebsiteCapture( { ...exportOptions, ...( precollected ? { precollectedRoutes: precollected.routes } : {} ) } );
	} finally {
		precollected?.release();
	}
}

/** A portable homepage preview is a deliverable, not optional capture evidence. */
async function homepagePreview( outputDir: string ) {
	// Its failure must not turn an otherwise usable website into a failed capture.
	const { captureSitePreview } = await import( '../site-preview.js' );
	try {
		return { status: 'captured', ...await captureSitePreview( join( outputDir, 'website' ) ) };
	} catch ( error ) {
		return { status: 'failed', reason: error instanceof Error ? error.message : String( error ) };
	}
}

/** Engagement stats for every shipped route, unless the time budget is spent. */
async function engagementStats( config: CompletionConfig, source: EntrySource, pass: BrowserPass, outcome: CaptureOutcome, kept: ( url: string ) => boolean ) {
	const { adapter } = source;
	if ( ! adapter.engagementStats || outcome.blockedClient ) return undefined;
	const engagementStartedAt = Date.now();
	const deadline = capturedPagesDeadline( config );
	if ( deadline !== undefined && engagementStartedAt >= deadline ) {
		process.stderr.write( '[budget] engagement stats skipped: capture time budget spent\n' );
		return undefined;
	}
	const reading = await adapter.engagementStats( [ ...pass.screenshotResult.urls, ...outcome.derivedUrls ].filter( kept ), { deadline } ).catch( () => undefined );
	const record = reading && ( reading.pages.length || reading.unavailable.length )
		? ( await import( '../engagement-stats.js' ) ).engagementStatsRecord( reading, new Date( engagementStartedAt ).toISOString() )
		: undefined;
	process.stderr.write( `[timing] engagement-stats ${ Date.now() - engagementStartedAt }ms (${ reading?.pages.length ?? 0 } read)\n` );
	return record;
}

/**
 * `commerce-catalog.json` beside the receipt, from the captured documents and
 * the source's public catalog endpoints. Never fails the capture.
 */
async function commerceCatalog( config: CompletionConfig, source: EntrySource, kept: ( url: string ) => boolean ) {
	const startedAt = Date.now();
	const { writeCommerceCatalog, commerceCatalogTiming } = await import( '../commerce-catalog/index.js' );
	let entries: Record< string, CaptureManifestEntry > = {};
	try {
		entries = ( JSON.parse( readFileSync( join( config.outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as ScreenshotManifest ).entries ?? {};
	} catch { /* No captured documents: network extractors may still find the catalog. */ }
	const pages = Object.entries( entries )
		.filter( ( [ url, entry ] ) => kept( url ) && entry.html && ! entry.redirectedTo && ! entry.sourceAbsentStatus )
		.map( ( [ url, entry ] ) => ( { url, html: () => readFileSync( join( config.outputDir, entry.html! ), 'utf8' ) } ) );
	const record = await writeCommerceCatalog( config.outputDir, {
		sourceUrl: source.sourceUrl, detectedPlatform: source.detection.platform, pages, deadline: capturedPagesDeadline( config ), cancelAtDeadline: Boolean( config.timeBudget?.routeReserveMs ),
	} );
	process.stderr.write( commerceCatalogTiming( startedAt, record ) );
	return record;
}

export async function exportSite( config: CompletionConfig, source: EntrySource, plan: RoutePlan, pass: BrowserPass, derivation: TemplateDerivation, outcome: CaptureOutcome, templateClustersDecision: TemplateClustersDecision, exportStartedAt: number ): Promise< ExportedSite > {
	const { outputDir } = config;
	const { screenshotResult } = pass;
	const captureReceiptPath = await writeWebsite( config, source, plan, pass, outcome, exportStartedAt );
	process.stderr.write( `[timing] export ${ Date.now() - exportStartedAt }ms\n` );
	const receipt = JSON.parse( readFileSync( captureReceiptPath, 'utf8' ) );
	if ( ! receipt.routes.some( ( route: { path: string; source?: string } ) => route.path === 'website/index.html' && route.source === 'supplied_file' ) ) {
		assertEntrypointHasContent( outputDir, config.entryUrl, source.sourceUrl );
	}
	const previewStartedAt = Date.now();
	const preview = await homepagePreview( outputDir );
	receipt.source.detection = source.detection;
	receipt.preview = preview;
	receipt.reference = { status: config.deferReference ? 'pending' : 'complete' };
	receipt.templateClustersDecision = templateClustersDecision;
	if ( derivation.templateGroups ) receipt.templateGroups = derivation.templateGroups;
	if ( derivation.derived ) {
		receipt.templateClusters = derivation.derived.receiptSummary;
		// Next to `website/`, like template-groups.json: evidence of what was
		// derived and on what cluster verdict, hashed into the fidelity reference.
		( await import( '../template-grouping/transplant.js' ) ).writeTemplateClusters( outputDir, derivation.derived.receipt );
	}
	const omitted = new Set( ( receipt.discoveryDiagnostics as RouteDiagnostic[] | undefined )?.filter( isExportTimeOmission ).map( row => scopedRouteKey( row.url, source.routeScope ) ) );
	const kept = ( url: string ) => ! omitted.size || ! omitted.has( scopedRouteKey( url, source.routeScope ) );
	const { deviceMode, sharedChrome } = screenshotResult;
	if ( deviceMode ) receipt.deviceMode = omitted.size && deviceMode.routes ? {
		...deviceMode, routes: { ...deviceMode.routes, dual: deviceMode.routes.dual.filter( row => kept( row.url ) ) },
	} : deviceMode;
	if ( sharedChrome ) receipt.sharedChrome = omitted.size ? {
		...sharedChrome, routes: { ...sharedChrome.routes, probedInPlace: sharedChrome.routes.probedInPlace.filter( row => kept( row.url ) ) },
	} : sharedChrome;
	const engagement = await engagementStats( config, source, pass, outcome, kept );
	if ( engagement ) receipt.engagementStats = engagement;
	( await import( '../commerce-catalog/index.js' ) ).recordCommerceCatalog( receipt, await commerceCatalog( config, source, kept ) );
	writeFileSync( captureReceiptPath, `${ JSON.stringify( receipt, null, 2 ) }\n` );
	process.stderr.write( `[timing] homepage-preview ${ Date.now() - previewStartedAt }ms\n` );
	return { captureReceiptPath, receipt };
}
