/**
 * Export: turns captured routes into the portable `website/` tree — route
 * paths, link rewriting, media localization, diagnostics. It consumes one
 * responsive assembly result (`responsive-assembly.ts`) rather than classifying
 * and assembling separately, and localizes one portable media plan
 * (`portable-media-plan.ts`) rather than re-selecting families while copying.
 *
 * Publication of that tree and the export-owned root sidecars is one
 * same-filesystem transaction (`export-publication.ts`). Pre-commit failures
 * restore the previous public generation; post-commit cleanup failures keep the
 * new generation. A stale recoverer is not stolen, and a malformed journal
 * fails closed. See docs/export-publication.md.
 */
import { safeCapturedPageHtml } from './captured-page-html.js';
import { captureCanonicalHost, capturedDocumentReferences, collectCapturedRoutes, collectMediaCandidates, collectRouteLinks, coversNamedRendition, mediaFamily, type CollectedRoute, type FailedRouteCollection, type RouteCollectionContext, type ScreenshotManifest } from './capture-export-collection.js';
import { deferredMediaReferences, linkDeferredMedia, recordMediaLedger } from './media-queue.js';
import { withParsedDocuments } from './parsed-documents.js';
import { respellCapturedUrls } from './captured-url-spelling.js';
import { resolveFallbackSources } from './fallback-sources.js';
import { readAssets } from './image-assets.js';
import { type DocumentSelection } from './document-selection.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { imageSize } from 'image-size';
import { retainObservedImageRenditions, retainObservedPictureRenditions } from './observed-image-renditions.js';
import { recoverLoadingRegions } from './loading-region-recovery.js';
import * as cheerio from 'cheerio';
import type { WebsiteInventory } from './website-inventory.js';
import { renderRoutePages, projectPortableWebsite } from './capture-export-render.js';
import { materializeSharedStylesheets } from './shared-stylesheets.js';
import { allocateCaptureRoutes, type RouteDiagnostic } from './capture-export-routes.js';
import { renderSourceData, type SourceDataScript } from './source-data.js';
import { platformOmittedRoutes } from './capture-usability.js';
import { routeInScope, scopedRouteKey, validateRouteScope } from './url/route-scope.js';
import type { SiteRouteScope } from '../platform/types.js';
import { planPortableMediaFamilies } from './portable-media-plan.js';
import { catalogImageSources } from './product-row.js';
import { SectionSpecsStore } from './replicate/section-specs-store.js';
import { MediaStubStore } from './resume-state/index.js';
import { COARSE_SWEEP_WIDTHS } from './screenshot/fluid-capture.js';
import {
	type CapturedResourceManifest,
} from './screenshot/resource-capture.js';
import { interactionMediaUrls } from './screenshot/gallery-capture.js';
import { materializePortableMedia } from './portable-media.js';
import { omitDegenerateReplacements, preparePortableReplacements, preparePortableUrlResolver, rewriteAroundText } from './portable-references.js';
import { pathWithin, portableAssetUrl } from './portable-assets.js';
import { materializePortableResources } from './portable-resources.js';
import { projectWidthGatedFontFaces } from './width-gated-font-faces.js';
import { assetExceedsFileLimit, DEFAULT_MAX_FILE_BYTES, validateMaxFileBytes } from './export-file-limit.js';
import { assetExceedsTotalBudget, emptyExportBudgetExclusions, planExportBudget, redundantRenditionDropped, resolveExportTotalBudget, resolvePortableMediaTotalBytes, type DroppableAsset, type ExportBudgetExclusions, type ExportTotalBudget } from './export-total-budget.js';
import { collectAssetEvidenceReferences, writeCaptureEvidence, writeSemanticEvidence, type SemanticEvidencePage } from './capture-export-evidence.js';
import { loadHttpExportInput, type HttpExportInput } from './http-export-input.js';
import { loadEmbeddedDocuments, projectEmbeddedRegions } from './embedded-documents.js';
import { writeEmbeddedDocumentAssets, type EmbeddedDocumentAssets } from './embedded-document-assets.js';
import {
	EXPORT_PUBLICATION_BOUNDARIES,
	EXPORT_PUBLICATION_SCRATCH,
	exportPublicationBoundary,
	publishExportGeneration,
} from './export-publication.js';
import { extractSharedChrome } from './shared-chrome.js';
import { writeExportBoxTrees } from './export-box-trees.js';
import { shownContentDigest } from './painted-box-evidence.js';
import type { DiagnosticCode } from './diagnostics/codes.js';
import type { ExportTimeBudget } from './capture-export-time-budget.js';

export interface ExportLimits {
	/** Overrides the portable media byte budget. */
	portableMediaTotalBytes?: number;
	/** Largest file written into `website/`; default `DEFAULT_MAX_FILE_BYTES`. See export-file-limit.ts. */
	maxFileBytes?: number;
	/** Most bytes written into `website/`; default `DEFAULT_MAX_TOTAL_BYTES`. See export-total-budget.ts. */
	maxTotalBytes?: number;
	/** Most files written into `website/`; default `DEFAULT_MAX_FILES`. See export-total-budget.ts. */
	maxFiles?: number;
	/**
	 * Keep `POST_EXPORT_RESERVE` of the budget free for files the caller writes
	 * into `website/` after export (homepage preview, source findings, motion).
	 */
	reservePostExport?: boolean;
}

/** What one build of the export generation produced, for the total budget. */
interface ExportBuild {
	inventory: WebsiteInventory;
	entrypointPath: string;
	routes: Array< { url: string; path: string } >;
	assets: DroppableAsset[];
}

export interface ExportCaptureOptions {
	/** Shared across worker collection and the synchronous export for one run. */
	exportTimeBudget?: ExportTimeBudget;
	/** Adapter structured content (#1701): entry slugs, term archives, content index and redirects. */
	structuredContent?: { source: import('../platform/types.js').StructuredContentSource; entries: import('../platform/types.js').StructuredContentEntry[]; categories?: import('../platform/types.js').CatalogCategory[]; brands?: import('../platform/types.js').CatalogBrand[] };
	/** Catalog-only references skipped during byte acquisition. */
	catalogImagesOmitted?: ReadonlySet< string >;
	routeScope?: SiteRouteScope;
	/** Adapter-declared non-content attributes for route alias proofs only. */
	nonContentAttributes?: readonly string[];
	resolveDocumentSelection?: ( documents: Readonly<Record<string, string>> ) => DocumentSelection | undefined;
	normalizeExportDocument?: ( html: string ) => string;
	input?: HttpExportInput;
	embeddedDocuments?: boolean;
	/** Site-authored frame documents acquired before synchronous export. */
	embeddedDocumentAssets?: EmbeddedDocumentAssets;
	/**
	 * `reflow-only`: the site's phone view is CSS reflow of the desktop document
	 * (see `screenshot/device-mode.ts`). Only routes whose own phone check kept
	 * them dual have a phone document, named by their manifest `mobileHtml`;
	 * every other route ships its desktop document alone, and no `html-mobile/`
	 * fallback path is read.
	 */
	deviceMode?: import( './screenshot/device-mode.js' ).DeviceMode;
	outputDir: string;
	sourceUrl: string;
	platform: string;
	/** Idempotent platform projection, also applied after interaction wiring. */
	canonicalizeHtml?: ( html: string ) => string;
	/** Points a page's links to image views at the images they show (`ImageViews.linkImages`). */
	linkImages?: ( html: string, documentUrl: string ) => string;
	title?: string;
	summary: Record< string, unknown >;
	failures: Array< { url: unknown; error: unknown } >;
	discoveryDiagnostics?: Array< { code: DiagnosticCode; url: string; reason: string } >;
	/** Routes skipped before capture because their rel=canonical is another inventory route; reported exactly as collapsed duplicates (#835). */
	canonicalAliases?: ReadonlyArray< import( './route-aliases.js' ).CanonicalRouteAlias >;
	limits?: ExportLimits;
	/** The receipt's `producer` and resolved `captureOptions`; without it, `producer` alone from package metadata. */
	provenance?: import( './capture-provenance.js' ).CaptureProvenance;
	/** Routes collected ahead of export from these same options (see capture-export-parallel.ts). */
	precollectedRoutes?: ReadonlyMap< string, CollectedRoute | FailedRouteCollection >;
}

/** Options a route collection reads; all plain data except the adapter's document selection. */
export type RouteCollectionOptions = Pick< ExportCaptureOptions, 'outputDir' | 'sourceUrl' | 'routeScope' | 'failures' | 'structuredContent' | 'deviceMode' | 'resolveDocumentSelection' | 'normalizeExportDocument' | 'limits' >;

/**
 * The manifest and shared context a browser capture's routes are collected
 * with: the same values `exportWebsiteCapture` derives for them.
 */
export function browserRouteCollectionContext( options: RouteCollectionOptions ): { entries: ScreenshotManifest['entries']; context: RouteCollectionContext } {
	const outputDir = resolve( options.outputDir );
	const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as ScreenshotManifest;
	return { entries, context: {
		sourceUrl: options.sourceUrl, routeScope: options.routeScope, failures: options.failures, structuredEntries: options.structuredContent?.entries,
		deviceMode: options.deviceMode, resolveDocumentSelection: options.resolveDocumentSelection, normalizeExportDocument: options.normalizeExportDocument, outputDir, embedded: undefined, embeddedSources: new Set(), hasHttpInput: false,
		siteSwitchWidth: fallbackResponsiveSwitchWidth( outputDir ), phoneSwitchWidth: fallbackResponsiveSwitchWidth( outputDir, COARSE_SWEEP_WIDTHS[ 2 ] ),
		resourceManifest: capturedResources( outputDir ), routeFailureReasons: groupFailureReasonsByUrl( options.failures ),
		maxFileBytes: options.limits?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES, canonicalHost: captureCanonicalHost( entries, options.sourceUrl, outputDir ), documentReferences: capturedDocumentReferences( entries, outputDir ),
	} };
}

function isUsableSectionEvidence( sections: unknown ): sections is Record< string, unknown >[] {
	return (
		Array.isArray( sections ) &&
		sections.length > 0 &&
		sections.every(
			( section ) =>
				section !== null &&
				typeof section === 'object' &&
				typeof ( section as Record< string, unknown > ).selector === 'string' &&
				( section as Record< string, unknown > ).selector !== ''
		)
	);
}

/** One route's section evidence at a time, read from its section specs as it is written. */
function* semanticEvidencePages( outputDir: string, entries: ReadonlyArray< { url: string } >, routePathOf: ( url: string ) => string ): Generator< SemanticEvidencePage > {
	const desktopSections = SectionSpecsStore.load( outputDir );
	const mobileSections = SectionSpecsStore.loadMobile( outputDir );
	for ( const entry of entries ) {
		const desktop = desktopSections.get( entry.url );
		if ( ! isUsableSectionEvidence( desktop ) ) continue;
		const mobile = mobileSections.get( entry.url );
		yield {
			path: `website/${ routePathOf( entry.url ) }`,
			url: entry.url,
			viewports: {
				desktop,
				...( isUsableSectionEvidence( mobile )
					? { mobile }
					: {} ),
			},
		};
	}
}

const DESKTOP_CAPTURE_WIDTH = 1440;

/**
 * Legacy width-only export fallback. These are stylesheet geometry boundaries,
 * not evidence of a device switch. A source-owned device or observed width
 * contract, or a route check's probed switch, bypasses this guess. The phone
 * document's own geometry evidence further bounds this fallback below.
 */
function fallbackResponsiveSwitchWidth( outputDir: string, belowWidth = DESKTOP_CAPTURE_WIDTH ): number | undefined {
	const path = join( outputDir, 'breakpoints.json' );
	if ( ! existsSync( path ) ) return undefined;
	try {
		const data = JSON.parse( readFileSync( path, 'utf8' ) ) as { maxWidth?: unknown };
		if ( ! Array.isArray( data.maxWidth ) ) return undefined;
		const candidates = data.maxWidth.filter(
			( width ): width is number =>
				typeof width === 'number' && Number.isInteger( width ) && width > 0 && width < belowWidth
		);
		return candidates.length > 0 ? Math.max( ...candidates ) : undefined;
	} catch {
		return undefined;
	}
}

function capturedResources( outputDir: string ): CapturedResourceManifest {
	const manifestPath = join( outputDir, 'resources', 'manifest.json' );
	if ( ! existsSync( manifestPath ) ) return { version: 1, resources: {}, failures: [] };
	try {
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as CapturedResourceManifest;
		return manifest.version === 1 && manifest.resources && Array.isArray( manifest.failures )
			? manifest
			: { version: 1, resources: {}, failures: [] };
	} catch {
		return {
			version: 1,
			resources: {},
			failures: [ { url: manifestPath, error: 'captured resource manifest is invalid' } ],
		};
	}
}

function appendSourceData( html: string, sourceData: SourceDataScript[] ): string {
	if ( sourceData.length === 0 ) return html;
	const $ = cheerio.load( html );
	$( 'head' ).append( renderSourceData( sourceData ) );
	return $.html();
}

/**
 * Group screenshot-stage failures (goto timeouts, nested-document rejections,
 * etc.) by URL so a route that never produced HTML can report every viewport
 * failure that led there, instead of the receipt just losing the route. Each
 * reason keeps the capture profile (viewport) it failed in.
 */
function groupFailureReasonsByUrl(
	failures: Array< { url: unknown; error: unknown } >
): Map< string, Array< { profile: string; reason: string } > > {
	const byUrl = new Map< string, Array< { profile: string; reason: string } > >();
	for ( const failure of failures ) {
		if ( typeof failure.url !== 'string' ) continue;
		const record = failure as Record< string, unknown >;
		const viewport = typeof record.viewport === 'string' ? record.viewport : 'unknown';
		const stage = typeof record.stage === 'string' ? record.stage : 'unknown';
		const error =
			typeof failure.error === 'string'
				? failure.error
				: failure.error === undefined
					? 'unknown error'
					: JSON.stringify( failure.error );
		const list = byUrl.get( failure.url ) ?? [];
		list.push( { profile: viewport, reason: `${ viewport }/${ stage }: ${ error.split( '\n' )[ 0 ] }` } );
		byUrl.set( failure.url, list );
	}
	return byUrl;
}

export function exportWebsiteCapture( options: ExportCaptureOptions ): string {
	if ( options.routeScope ) {
		validateRouteScope( options.routeScope );
		if ( !routeInScope( options.sourceUrl, options.routeScope ) ) throw new Error( 'Source URL is outside its adapter route scope' );
	}
	const outputDir = resolve( options.outputDir );
	const screenshotManifestPath = join( outputDir, 'screenshots', 'manifest.json' );
	const httpInput = options.input ? loadHttpExportInput( outputDir, options.sourceUrl, options.input ) : undefined;
	const embedded = options.embeddedDocuments ? loadEmbeddedDocuments( outputDir ) : undefined;
	if ( embedded && ! httpInput ) throw new Error( 'Runtime attachments require explicit HTTP input' );
	const embeddedSources = new Set( Object.keys( embedded?.resources ?? {} ) );
	if ( embedded && httpInput && options.input ) {
		httpInput.diagnostics = httpInput.diagnostics.filter( diagnostic => {
			if ( diagnostic.code !== 'http_browser_region_unobserved' ) return true;
			return ! embedded.receipt.coverage?.some( coverage =>
				coverage.url === diagnostic.url &&
				diagnostic.reason.startsWith( `${ coverage.variant }: ${ coverage.selector }:` ) &&
				coverage.expectedNodes > 0 &&
				coverage.projectedIndices.length === coverage.expectedNodes
			);
		} );
		const projected = new Set<string>();
		for (const region of embedded.receipt.regions) {
			const key = JSON.stringify([region.url, region.variant, region.selector]);
			if (!projected.has(key)) httpInput.diagnostics.push({ code: 'http_runtime_region_projected', url: region.url, reason: `${region.variant}: ${region.selector}: observed at ${region.viewport?.width}px; rendering and interactions remain unverified` });
			projected.add(key);
		}
		for (const unresolved of embedded.receipt.unresolved ?? []) httpInput.diagnostics.push({ code: 'http_runtime_projection_unresolved', url: unresolved.url, reason: `${unresolved.variant}: ${unresolved.reason}` });
		const checked = new Set<string>();
		for ( const region of embedded.receipt.regions ) {
			const key = JSON.stringify( [ region.url, region.variant ] );
			if ( checked.has( key ) ) continue;
			checked.add( key );
			const entry = httpInput.entries[ region.url ];
			const path = region.variant === options.input.desktopVariant ? entry?.html : region.variant === options.input.mobileVariant ? entry?.mobileHtml : undefined;
			if ( ! path ) throw new Error( 'Runtime attachment has no corresponding acquired variant' );
			const html = readFileSync( join( outputDir, path ), 'utf8' );
			projectEmbeddedRegions( html, region.url, region.variant, createHash( 'sha256' ).update( html ).digest( 'hex' ), embedded.receipt.regions );
		}
	}
	if ( ! httpInput && ! existsSync( screenshotManifestPath ) ) {
		throw new Error( `Screenshot manifest not found: ${ screenshotManifestPath }` );
	}

	// Build mutates manifest entries in place; a rebuild reloads them from the source.
	const loadCapture = (): ScreenshotManifest => httpInput
		? { version: 1, entries: loadHttpExportInput( outputDir, options.sourceUrl, options.input! ).entries }
		: JSON.parse( readFileSync( screenshotManifestPath, 'utf8' ) ) as ScreenshotManifest;
	const capture: ScreenshotManifest = httpInput ? { version: 1, entries: httpInput.entries } : loadCapture();
	if ( capture.version !== 1 || ! capture.entries || typeof capture.entries !== 'object' ) {
		throw new Error( `Invalid screenshot manifest: ${ screenshotManifestPath }` );
	}
	const siteSwitchWidth = httpInput ? undefined : fallbackResponsiveSwitchWidth( outputDir );
	// The third coarse sample is tablet. UA-selected phone documents must not
	// inherit desktop stylesheet boundaries, even when their geometry is fluid.
	const phoneSwitchWidth = httpInput ? undefined : fallbackResponsiveSwitchWidth( outputDir, COARSE_SWEEP_WIDTHS[ 2 ] );
	const budget = resolveExportTotalBudget( options.limits );
	const receiptPath = publishExportGeneration( outputDir, ( stageDir ) => {
		const websiteDir = join( stageDir, 'website' );
		// The publication owns the scratch directory on success and on failure.
		const scratchDir = join( stageDir, EXPORT_PUBLICATION_SCRATCH );
		const collectionCacheDir = join( scratchDir, 'collected' );
		const stagedHtmlDir = join( scratchDir, 'build' );
		mkdirSync( collectionCacheDir, { recursive: true } );
		let exclusions = emptyExportBudgetExclusions();
		let passes = 0;
		let built: ExportBuild | undefined;
		for ( ; ; ) {
			if ( ! built ) {
				if ( passes ) {
					for ( const name of readdirSync( stageDir ) ) {
						if ( name !== EXPORT_PUBLICATION_SCRATCH ) rmSync( join( stageDir, name ), { recursive: true, force: true } );
					}
					rmSync( stagedHtmlDir, { recursive: true, force: true } );
					capture.entries = loadCapture().entries;
					if ( httpInput ) httpInput.entries = capture.entries as typeof httpInput.entries;
				}
				built = withParsedDocuments( () => buildExportCapture( options, outputDir, capture, httpInput, embedded, embeddedSources, siteSwitchWidth, phoneSwitchWidth, stageDir, stagedHtmlDir, collectionCacheDir, budget, exclusions ) );
				passes++;
			}
			const plan = planExportBudget( { websiteDir, budget, ...built, exclusions } );
			if ( ! plan.next ) {
				recordExportBudget( stageDir, budget, plan, exclusions, passes );
				break;
			}
			if ( plan.boxTreesOnly ) {
				// Nothing in the staged website or reports depends on these files.
				for ( const path of plan.next.boxTrees.keys() ) {
					if ( exclusions.boxTrees.has( path ) ) continue;
					const file = join( websiteDir, path );
					unlinkSync( file );
					built.inventory.remove( path );
					for ( let dir = dirname( file ); dir !== websiteDir && readdirSync( dir ).length === 0; dir = dirname( dir ) ) rmdirSync( dir );
				}
			} else {
				built = undefined;
			}
			exclusions = plan.next;
		}
	} );
	// Queued media lives outside the generation; relink what has landed (#1701).
	linkDeferredMedia( outputDir );
	recordMediaLedger( outputDir );
	return receiptPath;
}

/** Add the total budget outcome to the staged receipt and the log. */
function recordExportBudget( stageDir: string, budget: ExportTotalBudget, plan: { totalBytes: number; files: number; withinBudget: boolean }, exclusions: ExportBudgetExclusions, passes: number ): void {
	const exportBudget = {
		maxTotalBytes: budget.maxTotalBytes, maxFiles: budget.maxFiles,
		reservedBytes: budget.reservedBytes, reservedFiles: budget.reservedFiles,
		totalBytes: plan.totalBytes, files: plan.files, withinBudget: plan.withinBudget,
		droppedAssets: exclusions.assets.size, droppedRenditions: exclusions.renditions.size, droppedBoxTrees: exclusions.boxTrees.size, droppedRoutes: exclusions.routes.size, passes,
	};
	const receiptPath = join( stageDir, 'capture-receipt.json' );
	const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) ) as Record< string, unknown >;
	receipt.exportBudget = exportBudget;
	writeFileSync( receiptPath, `${ JSON.stringify( receipt, null, 2 ) }\n` );
	if ( exclusions.assets.size || exclusions.renditions.size || exclusions.boxTrees.size || exclusions.routes.size || ! plan.withinBudget )
		process.stderr.write( `[budget] export website ${ plan.totalBytes } bytes in ${ plan.files } files (budget ${ budget.maxTotalBytes } bytes, ${ budget.maxFiles } files, ${ budget.reservedBytes } bytes reserved): dropped ${ exclusions.assets.size } assets, ${ exclusions.renditions.size } redundant renditions, ${ exclusions.boxTrees.size } box-tree sidecars and ${ exclusions.routes.size } routes${ plan.withinBudget ? '' : '; entrypoint and its dependencies alone exceed the budget' }\n` );
}

function buildExportCapture(
	options: ExportCaptureOptions,
	outputDir: string,
	capture: ScreenshotManifest,
	httpInput: ReturnType< typeof loadHttpExportInput > | undefined,
	embedded: ReturnType< typeof loadEmbeddedDocuments > | undefined,
	embeddedSources: Set< string >,
	siteSwitchWidth: number | undefined,
	phoneSwitchWidth: number | undefined,
	stageDir: string,
	stagedHtmlDir: string,
	collectionCacheDir: string,
	budget: ExportTotalBudget,
	exclusions: ExportBudgetExclusions,
): ExportBuild {
	const portableMediaTotalBytesLimit = Math.max( 0, Math.min( resolvePortableMediaTotalBytes( options.limits, budget ), exclusions.mediaBytes ?? Infinity ) );
	validateMaxFileBytes( options.limits?.maxFileBytes );
	const maxFileBytes = options.limits?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const websiteDir = join( stageDir, 'website' );
	mkdirSync( websiteDir, { recursive: true } );
	mkdirSync( stagedHtmlDir, { recursive: true } );

	const resourceManifest = capturedResources( outputDir );
	if ( embedded ) Object.assign( resourceManifest.resources, embedded.resources );
	// A route that was discovered and attempted must never disappear from the
	// receipt without a reason. Every screenshot-stage failure (goto timeouts,
	// nested-document rejections, etc.) is grouped by URL here so that a route
	// which never produced HTML gets its own named diagnostic below, extending
	// the same {code,url,reason} shape sitemap discovery already reports
	// rejected leaves through, rather than a parallel reporting mechanism.
	const routeFailureReasons = groupFailureReasonsByUrl( options.failures );
	const routeCaptureDiagnostics: RouteDiagnostic[] = [];
	const documentAssets = options.embeddedDocumentAssets;
	const embeddedDocumentLookup = documentAssets && new Map( [ ...documentAssets.byUrl ].map( ( [ url, value ] ) => [ url,
		exclusions.assets.has( url ) ? { reason: 'Embedded document dropped by the export budget' } : value,
	] ) );
	// Resume can retain files from an older run that captured these platform pages.
	const platformOmissions = platformOmittedRoutes( options.discoveryDiagnostics );
	if ( platformOmissions.length ) {
		const omittedKeys = new Set( platformOmissions.map( url => scopedRouteKey( url, options.routeScope ) ) );
		for ( const url of Object.keys( capture.entries ) ) {
			if ( omittedKeys.has( scopedRouteKey( url, options.routeScope ) ) ) delete capture.entries[ url ];
		}
	}
	const { capturedEntries, interactionPages, scrollStatesPages, excludedRoutes, redirectAliases, switchWidths, deviceSelections, widthSelections, fluidReports, responsiveBodyClassProjections, collapsedBodyClassProjections, diagnostics: capturedRouteDiagnostics } = collectCapturedRoutes( { entries: capture.entries, sourceUrl: options.sourceUrl, routeScope: options.routeScope, failures: options.failures, structuredEntries: options.structuredContent?.entries, deviceMode: options.deviceMode, input: options.input, resolveDocumentSelection: options.resolveDocumentSelection, normalizeExportDocument: options.normalizeExportDocument, outputDir, embedded, embeddedSources, hasHttpInput: Boolean( httpInput ), siteSwitchWidth, phoneSwitchWidth, stagedHtmlDir, resourceManifest, routeFailureReasons, maxFileBytes, budget, exclusions, precollected: options.precollectedRoutes, collectionCacheDir, embeddedDocumentLookup, exportTimeBudget: options.exportTimeBudget } );
	options.exportTimeBudget?.seal( Object.keys( capture.entries ).length );
	const leftOut = capturedRouteDiagnostics.filter( row => options.exportTimeBudget?.finding( row.url ) );
	const omitted = new Set( leftOut.map( row => scopedRouteKey( row.url, options.routeScope ) ) );
	const kept = ( url: unknown ) => typeof url !== 'string' || ! URL.canParse( url ) || ! omitted.has( scopedRouteKey( url, options.routeScope ) );
	if ( leftOut.length ) {
		for ( const { url } of leftOut ) delete capture.entries[ url ];
		if ( httpInput ) httpInput.diagnostics = httpInput.diagnostics.filter( row => kept( row.url ) );
		options = {
			...options,
			failures: options.failures.filter( row => kept( row.url ) ),
			discoveryDiagnostics: options.discoveryDiagnostics?.filter( row => kept( row.url ) ),
			canonicalAliases: options.canonicalAliases?.filter( row => kept( row.url ) && kept( row.canonicalUrl ) ),
			structuredContent: options.structuredContent && {
				...options.structuredContent,
				entries: options.structuredContent.entries.filter( row => kept( row.permalink ) ),
			},
		};
	}
	routeCaptureDiagnostics.push( ...capturedRouteDiagnostics );

	const {
		entrypointUrl, entrypointEntry, routePathOf, retainedEntries, duplicateRoutes,
		canonicalRouteAliases, portableRedirects, missingRedirectTargets, duplicateSourceData, pathDiagnostics,
	} = allocateCaptureRoutes(
		capturedEntries, options.sourceUrl, redirectAliases,
		// A homepage with no manifest entry (abandoned at its deadline, skipped by
		// the time budget) is explained only by the capture stage's rows.
		[ ...routeCaptureDiagnostics, ...( options.discoveryDiagnostics ?? [] ) ],
		options.canonicalAliases ?? [],
		options.nonContentAttributes,
		options.routeScope,
		url => capture.entries[ url ]?.html ? shownContentDigest( outputDir, resolve( outputDir, capture.entries[ url ].html ) ) : undefined,
		options.provenance?.captureOptions?.staticFiles,
	);
	// Like a route_export_failed route, a path-dropped route keeps only its allocation finding.
	const droppedUrls = new Set( pathDiagnostics.map( diagnostic => diagnostic.url ) );
	const keptDiagnostics = routeCaptureDiagnostics.filter( diagnostic => ! droppedUrls.has( diagnostic.url ) );
	routeCaptureDiagnostics.splice( 0, routeCaptureDiagnostics.length, ...keptDiagnostics, ...pathDiagnostics );
	for ( const { claimed, sourceData } of duplicateSourceData ) {
		writeFileSync( claimed.htmlPath, appendSourceData( readFileSync( claimed.htmlPath, 'utf8' ), sourceData ) );
	}
	routeCaptureDiagnostics.push( ...missingRedirectTargets );
	const widths = new Map<string, number | undefined>();
	const capturedWidth = ( url: string ) => {
		if ( widths.has( url ) ) return widths.get( url );
		if ( exclusions.assets.has( url ) || exclusions.renditions.has( url ) ) return undefined;
		const resource = resourceManifest.resources[ url ];
		const path = resource && resolve( outputDir, resource.path );
		let width: number | undefined;
		if ( path && resource.contentType.startsWith( 'image/' ) && pathWithin( outputDir, path ) ) {
			try { width = imageSize( readFileSync( path ) ).width; }
			catch { /* No verified raster dimensions: keep the original source list. */ }
		}
		widths.set( url, width );
		return width;
	};
	// Canonicalize before media is collected, so a source the adapter's
	// canonical form names (and section media acquired) is a media reference.
	// Repeated below once resources are localized: canonicalization is idempotent.
	if ( options.canonicalizeHtml ) for ( const entry of retainedEntries ) {
		const html = readFileSync( entry.htmlPath, 'utf8' );
		const canonical = options.canonicalizeHtml( html );
		if ( canonical !== html ) writeFileSync( entry.htmlPath, canonical );
	}
	// Before media is collected too: the image a link now names is a media reference.
	if ( options.linkImages ) for ( const entry of retainedEntries ) {
		const html = readFileSync( entry.htmlPath, 'utf8' );
		const linked = options.linkImages( html, entry.url );
		if ( linked !== html ) writeFileSync( entry.htmlPath, linked );
	}
	// An adapter's replacement source ships only when its bytes were verified;
	// otherwise the image keeps the source it was captured with.
	const verifiedSources = new Set( readAssets( outputDir ).flatMap( record => record.original ? record.source_urls : [] ) );
	const settleFallbackSources = ( entry: { url: string }, html: string ) =>
		resolveFallbackSources( html, entry.url, url => verifiedSources.has( url ) || Boolean( resourceManifest.resources[ url ] ) );
	for ( const entry of retainedEntries ) {
		const html = readFileSync( entry.htmlPath, 'utf8' );
		const settled = settleFallbackSources( entry, html );
		if ( settled !== html ) writeFileSync( entry.htmlPath, settled );
	}
	const isCapturedImage = ( url: string ) => {
		if ( exclusions.assets.has( url ) || exclusions.renditions.has( url ) ) return false;
		const resource = resourceManifest.resources[ url ];
		if ( ! resource?.contentType.startsWith( 'image/' ) ) return false;
		const path = resolve( outputDir, resource.path );
		return pathWithin( outputDir, path ) && existsSync( path );
	};
	for ( const entry of retainedEntries ) {
		const observed = entry.imageRenditions;
		if ( ! observed ) continue;
		const html = readFileSync( entry.htmlPath, 'utf8' );
		const singleDocument = ! entry.documentSelection && ! entry.hasMobileDocument;
		let recovered = html;
		if ( singleDocument ) {
			// A collapsed pair ships one document: both sweeps describe its slots.
			const merged = [ ...observed.desktop ?? [], ...observed.mobile ?? [] ];
			const loaders = merged.flatMap( ( { viewport, loaders } ) => loaders === undefined ? [] : [ { viewport, html: loaders } ] );
			if ( ! entry.responsiveVariants ) recovered = recoverLoadingRegions( recovered, entry.url, loaders, capturedWidth,
				document => safeCapturedPageHtml( document, embeddedSources, entry.url, embeddedDocumentLookup ).html );
			if ( merged.length ) recovered = retainObservedImageRenditions( recovered, entry.url, merged, capturedWidth );
		}
		const responsiveHtml = retainObservedPictureRenditions( recovered, entry.url, observed, entry.imageCaptureWidths ?? {}, singleDocument, isCapturedImage );
		if ( responsiveHtml !== html ) writeFileSync( entry.htmlPath, responsiveHtml );
	}
	if ( ! httpInput ) routeCaptureDiagnostics.push( ...writeSemanticEvidence( stageDir, semanticEvidencePages( outputDir, retainedEntries, routePathOf ) ) );
	const mediaStubs = MediaStubStore.load( outputDir );
	const deferredMedia = deferredMediaReferences( outputDir );
	// Every lookup below compares spellings, so a page first names each captured URL as capture stored it.
	const respell = respellCapturedUrls( new Set( [
		...mediaStubs.list().flatMap( ( [ url, stub ] ) => stub.status === 'success' ? [ url ] : [] ),
		...Object.entries( resourceManifest.resources ).flatMap( ( [ url, { contentType } ] ) => /^text\/html(?:;|$)/i.test( contentType ) ? [] : [ url ] ),
	] ), deferredMedia.keys() );
	for ( const entry of retainedEntries ) {
		const html = readFileSync( entry.htmlPath, 'utf8' );
		const respelled = rewriteAroundText( html, markup => respell( markup, entry.url ) );
		if ( respelled !== html ) writeFileSync( entry.htmlPath, respelled );
	}
	const assetReferenceLocations = collectAssetEvidenceReferences(
		retainedEntries,
		routePathOf,
		resourceManifest,
		outputDir
	);
	// Component-only lazy media is evidence even when absent from the initial route.
	for (const entry of retainedEntries) for (const reference of interactionMediaUrls(entry.interactions, entry.url)) {
		const indexed = assetReferenceLocations.locations.get(reference);
		if (indexed) continue;
		assetReferenceLocations.locations.set(reference, { count: 1, references: [{ route: entry.url, path: routePathOf(entry.url), document: 'component', reference }] });
		assetReferenceLocations.assetCount++;
		assetReferenceLocations.totalReferenceCount++;
	}
	// The bounded asset index is the last consumer of the normalized source
	// pair. Release every private pair, including unretained route aliases,
	// before rendering and building the portable/identity geometry indexes.
	for ( const entry of capturedEntries ) entry.evidenceDocuments.length = 0;
	const catalogImages = catalogImageSources( options.structuredContent?.entries.map( entry => entry.product ) ?? [] );
	const { mediaFamilies, failedMedia, mixedSrcsetReferences, interactionMediaReferences, retainedMediaFamilies, referencedImageAssets, imageByUrl, diagnostics: mediaCandidateDiagnostics } = collectMediaCandidates( { retainedEntries, outputDir, sourceUrl: options.sourceUrl, mediaStubs, resourceManifest, exclusions, maxFileBytes, keepAssetReference: leftOut.length ? kept : undefined, catalogImages: catalogImages.sources.filter( url => ! options.catalogImagesOmitted?.has( url ) ) } );
	routeCaptureDiagnostics.push( ...mediaCandidateDiagnostics );
	const portableMediaBudget = portableMediaTotalBytesLimit;
	const portableMediaPlan = planPortableMediaFamilies(
		// Each catalog row's primary image is reserved before any other family.
		[ ...mediaFamilies ].map( ( [ family, candidates ] ) => ( { family, candidates, ...( candidates.some( candidate =>
			catalogImages.primary.has( candidate.sourceUrl ) || candidate.imageAsset?.source_urls.some( url => catalogImages.primary.has( url ) ) ) ? { reserved: true } : {} ) } ) ),
		portableMediaBudget,
		entrypointEntry.htmlPath,
	);
	const retainedReferences = new Map( retainedMediaFamilies );
	for ( const [ family, references ] of interactionMediaReferences ) {
		retainedReferences.set( family, [ ...new Set( [ ...( retainedReferences.get( family ) ?? [] ), ...references ] ) ] );
	}
	const mediaStage = materializePortableMedia( {
		websiteDir, plan: portableMediaPlan, maxBytes: portableMediaBudget,
		retainedReferences, failedMedia,
	} );
	let { mediaReplacements, portablePathsBySource } = mediaStage;
	// `assets` below grows with resources and stylesheets; keep what media wrote.
	const mediaAssetPaths = mediaStage.assets.map( asset => asset.path );
	const { portableUrlByFamily, assetPathsByHash, assetHashesByPath, assets, unresolvedMedia, retainedSourceUrls, portableMedia } = mediaStage;

	const outsizedStandIns = new Map< string, boolean >();
	// A family fallback smaller than the queued file would be drawn scaled up, so
	// the queued reference keeps its own file. A URL capture fetched is no fallback.
	const queuedOutsizes = ( url: string, standIn: string ): boolean => {
		if ( ! deferredMedia.has( url ) || mediaStubs.get( url )?.status === 'success' || resourceManifest.resources[ url ] || ! portableUrlByFamily.has( mediaFamily( url ) ) ) return false;
		const key = `${ url } ${ standIn }`;
		if ( ! outsizedStandIns.has( key ) ) outsizedStandIns.set( key, ! coversNamedRendition( url, join( websiteDir, decodeURIComponent( standIn ) ) ) );
		return outsizedStandIns.get( key )!;
	};
	const resourceStage = materializePortableResources( {
		sourceRoot: outputDir,
		imageUrls: new Set( imageByUrl.keys() ),
		websiteDir,
		entries: retainedEntries,
		resourceManifest,
		mediaReplacements,
		assetPathsByHash,
		assetHashesByPath,
		portablePathsBySource,
		retainedSourceUrls,
		embeddedSources,
		maxFileBytes,
		excludedResources: exclusions.assets,
		excludedRenditions: exclusions.renditions,
		projectEmbeddedHtml: ( html ) => safeCapturedPageHtml( html ).html,
		deferredMedia,
		queuedOutsizes,
		respell,
	} );
	for ( const { url, bytes } of resourceStage.oversizedResources ) routeCaptureDiagnostics.push( assetExceedsFileLimit( url, bytes, maxFileBytes ) );
	// Every asset the budget dropped is reported, including one no retained page reaches any more.
	for ( const [ url, bytes ] of exclusions.assets ) routeCaptureDiagnostics.push( assetExceedsTotalBudget( url, bytes, budget ) );
	// Redundant renditions the budget retired are reported like other budget losses.
	for ( const [ url, bytes ] of exclusions.renditions ) routeCaptureDiagnostics.push( redundantRenditionDropped( url, bytes, budget ) );
	mediaReplacements = resourceStage.mediaReplacements;
	portablePathsBySource = resourceStage.portablePathsBySource;
	const unresolvedMediaReasons = new Map( unresolvedMedia.map( ( { url, error } ) => [ url, error ] ) );
	// Acquisition inventories every captured document, including discarded route
	// aliases. Only uses retained by candidate collection can be export failures.
	for ( const record of referencedImageAssets ) {
		if ( ! record.original || ! portablePathsBySource.has( record.original.source_url ) ) routeCaptureDiagnostics.push( { code: ! record.kind || record.kind === 'image' ? 'image_resource_unresolved' : 'asset_resource_unresolved', url: record.source_urls[ 0 ], reason: unresolvedMediaReasons.get( record.original?.source_url ?? record.resolved_original ) ?? record.source_urls.map( url => unresolvedMediaReasons.get( url ) ).find( Boolean ) ?? record.error ?? 'Verified resource original could not be exported within the portable limits', unit: 'asset', severity: 'error' } );
	}
	assets.push( ...resourceStage.assets );
	const { resourceReplacements, unresolvedDependencies, rejectedReplacementKeys } = resourceStage;
	// Canonicalize each complete route before styles leave its document. Linked
	// sheets are content-addressed and may be shared; never rewrite them in place.
	if ( options.canonicalizeHtml ) for ( const entry of retainedEntries ) {
		// Canonicalizing a restored fallback names the replacement again: settle it the same way.
		writeFileSync( entry.htmlPath, settleFallbackSources( entry, options.canonicalizeHtml( readFileSync( entry.htmlPath, 'utf8' ) ) ) );
	}
	const stylesheetStage = materializeSharedStylesheets( {
		entries: retainedEntries, websiteDir, sourceUrl: options.sourceUrl,
		mediaReplacements, resourceReplacements, rejectedReplacementKeys,
	} );
	assets.push( ...stylesheetStage.assets );
	const replaceMedia = preparePortableReplacements( mediaReplacements, rejectedReplacementKeys );
	const replaceResources = preparePortableReplacements( resourceReplacements, rejectedReplacementKeys );
	const portableMediaReplacements = omitDegenerateReplacements( mediaReplacements, rejectedReplacementKeys );

	const { routes, sourceRouteLinks, portableServedPaths, unresolvedAnchors, boundaryRoutes, capturedRouteKeys, absentRoutes, absentRouteKeys, omittedRouteKeys, resourceInputKeys, verifiedRouteObservations } = collectRouteLinks( { retainedEntries, routePathOf, structuredContent: options.structuredContent, sourceUrl: options.sourceUrl, routeScope: options.routeScope, canonicalRouteAliases, mediaReplacements, resourceReplacements, downloadedMedia: mediaStubs.list().flatMap( ( [ url, stub ] ) => stub.status === 'success' ? [ url ] : [] ), stylesheetServedPaths: stylesheetStage.servedPaths, entries: capture.entries, routeCaptureDiagnostics, outputDir, discoveryDiagnostics: options.discoveryDiagnostics, unresolvedDependencies, preCaptureAliases: options.canonicalAliases, staticFiles: options.provenance?.captureOptions?.staticFiles } );
	const rendered = renderRoutePages( { retainedEntries, capturedEntries, respell, websiteDir, resourceReplacements, portableUrlByFamily, queuedOutsizes, mixedSrcsetReferences, portableMediaReplacements, replaceResources, replaceMedia, mediaMetadataPathsBySource: mediaStage.metadataPathsBySource, portablePathsBySource, routePathOf, capturedRouteKeys, absentRouteKeys, omittedRouteKeys, resourceInputKeys, routeScope: options.routeScope, boundaryRoutes, verifiedRouteObservations, sourceRouteLinks, portableServedPaths, staticFileOrigin: options.provenance?.captureOptions?.staticFiles ? new URL( options.sourceUrl ).origin : undefined } );
	unresolvedAnchors.push( ...rendered.unresolvedAnchors );
	routeCaptureDiagnostics.push( ...rendered.diagnostics );
	// Variant face sets stay selectable by width once a consumer drops the import gate.
	projectWidthGatedFontFaces( websiteDir, routes.map( route => join( websiteDir, route.path.replace( /^website\//, '' ) ) ) );
	const { inventory, diagnostics: projectionDiagnostics } = projectPortableWebsite( { websiteDir, stageDir, sourceUrl: options.sourceUrl, responsiveIdentities: rendered.responsiveIdentities, responsiveBodyClassProjections, collapsedBodyClassProjections, sourceHashesByPortablePath: resourceStage.sourceHashesByPortablePath, retainedEntries, routePathOf, interactionPages, scrollStatesPages, structuredContent: options.structuredContent, routes, portableRedirects, productMediaPaths: portablePathsBySource, catalogImagesOmitted: options.catalogImagesOmitted, retainedSourceUrls } );
	routeCaptureDiagnostics.push( ...projectionDiagnostics );
	const framedAssets = documentAssets && embeddedDocumentLookup
		? writeEmbeddedDocumentAssets( inventory, retainedEntries.map( entry => routePathOf( entry.url ) ), embeddedDocumentLookup, documentAssets.bytesByPath )
		: [];
	exportPublicationBoundary( EXPORT_PUBLICATION_BOUNDARIES.afterHtml );

	// Box-tree evidence's computed `url(...)` values resolve through the same media and resource
	// maps as the pages, then the source-URL map that carries hash-alias collapse.
	const resolveMediaUrl = preparePortableUrlResolver( mediaReplacements );
	const resolveResourceUrl = preparePortableUrlResolver( resourceReplacements );
	const localizeBoxTreeUrl = ( url: string, documentUrl: string ): string => {
		const local = resolveMediaUrl( url, documentUrl ) ?? resolveResourceUrl( url, documentUrl );
		if ( local !== undefined ) return local;
		let absolute: string;
		try { absolute = new URL( url, documentUrl ).href; } catch { return url; }
		const path = portablePathsBySource.get( absolute );
		return path?.startsWith( 'website/' ) ? portableAssetUrl( path.slice( 'website/'.length ) ) : url;
	};
	writeCaptureEvidence( {
		inventory,
		locations: { captureRoot: outputDir, stageRoot: stageDir },
		source: options,
		capture: {
			entries: capture.entries, absentRoutes,
			interactivity: capturedEntries.map( ( entry ) => entry.sourceInteractivity ),
			http: httpInput, embedded,
		},
		pages: retainedEntries.map( ( entry ) => ( {
			slug: entry.slug, url: entry.url, routePath: routePathOf( entry.url ),
			identityHtmlPath: entry.identityHtmlPath!, hasMobileDocument: entry.hasMobileDocument,
		} ) ),
		routes: { retained: routes, links: sourceRouteLinks, excluded: [ ...new Set( [ ...excludedRoutes, ...platformOmissions ] ) ], duplicates: duplicateRoutes },
		states: { interactions: interactionPages, scroll: scrollStatesPages, localizeBoxTreeUrl },
		layout: { fluidReports, switchWidths, deviceSelections, widthSelections },
		assets: {
			references: assetReferenceLocations, stubs: mediaStubs, manifest: resourceManifest,
			portablePaths: portablePathsBySource, files: assets, media: portableMedia,
		},
		diagnostics: {
			capture: routeCaptureDiagnostics, dependencies: unresolvedDependencies,
			media: unresolvedMedia, anchors: unresolvedAnchors, rejectedKeys: rejectedReplacementKeys,
			styles: stylesheetStage.diagnostics,
		},
	} );
	// Evidence describes expanded bytes. Compact afterwards in the same publication.
	extractSharedChrome( websiteDir, routes.map( route => route.path.replace( /^website\//, '' ) ), inventory );
	// Box-tree evidence binds the final page bytes and the shared parts they include.
	// The sidecars are website files only; they are deliberately not receipt reports.
	writeExportBoxTrees( outputDir, websiteDir, retainedEntries.flatMap( entry => {
		const sourcePath = capture.entries[ entry.url ]?.html;
		return sourcePath ? [ { sourcePath, mobileSourcePath: capture.entries[ entry.url ]?.mobileHtml, path: routePathOf( entry.url ), url: entry.url } ] : [];
	} ), inventory, exclusions.boxTrees, undefined, localizeBoxTreeUrl );
	// Media and page resources are the assets export can leave out; generated
	// stylesheets only shrink with the routes that need them.
	const droppable = new Map< string, string[] >();
	const plannedMedia = new Set( mediaAssetPaths );
	const droppablePaths = new Set( [ ...mediaAssetPaths, ...resourceStage.assets.map( asset => asset.path ) ] );
	for ( const [ sourceUrl, path ] of portablePathsBySource ) {
		if ( droppablePaths.has( path ) ) droppable.set( path, [ ...( droppable.get( path ) ?? [] ), sourceUrl ] );
	}
	const websiteRelative = ( path: string ) => path.replace( /^website\//, '' );
	return {
		inventory,
		entrypointPath: routePathOf( entrypointUrl ).replace( /\\/g, '/' ),
		routes: routes.map( route => ( { url: route.url, path: websiteRelative( route.path ) } ) ),
		assets: framedAssets.concat( [ ...droppable ].map( ( [ path, sourceUrls ] ) => ( { path: websiteRelative( path ), sourceUrls: sourceUrls.sort(), ...( plannedMedia.has( path ) ? { media: true } : {} ) } ) ) ).sort( ( a, b ) => ( a.path < b.path ? -1 : a.path > b.path ? 1 : 0 ) ),
	};
}
