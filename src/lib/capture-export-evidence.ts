/**
 * Evidence ownership. Indexes bounded source asset references before
 * localization, builds semantic shards, then, after rendering, projects
 * geometry, source profiles, state summaries, cleanup coverage, diagnostics and
 * the receipt into the private generation. Report and receipt decisions share
 * this one owner.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mergeConsentLayouts } from './consent-banner-layout.js';
import { normalizedUrl } from './url/route-key.js';
import { ROUTE_OMITTED_BY_BUDGET, ROUTE_OMITTED_BY_TEMPLATE_SAMPLING } from './route-budget.js';
import { scopedRouteKey, routeInScope } from './url/route-scope.js';
import { join, resolve } from 'node:path';
import type { MediaStubStore } from './resume-state/index.js';
import type { CapturedResourceManifest } from './screenshot/resource-capture.js';
import type { ManifestEntry } from './screenshot/manifest-queue.js';
import type { ScriptedButtonAction } from './screenshot/scripted-links.js';
import { buildLayoutGeometryProof, type GeometryCapture } from './screenshot/layout-geometry-proof.js';
import type { SourceInteractivityPage } from './source-interactivity.js';
import type { InteractionStatesReport } from './screenshot/interaction-capture.js';
import { routeComponents } from './screenshot/component-states.js';
import { bindStateBoxTrees, serializeInteractionStates } from './export-state-box-trees.js';
import type { BoxTreeUrlLocalizer } from './export-box-trees.js';
import { shareInteractionComponents } from './captured-interactions.js';
import type { ScrollStatesReport } from './screenshot/scroll-state-capture.js';
import { DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS, type ResponsiveVariantEvidence } from './responsive-assembly.js';
import { pathWithin } from './portable-assets.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import { hasUncapturedProfiles, isExportTimeOmission, withExportDroppedRoutes } from './capture-usability.js';
import { dependencyReferences, type PortableDependency } from './portable-references.js';
import { exportPublicationBoundary, EXPORT_PUBLICATION_BOUNDARIES, EXPORT_PUBLICATION_OWNED } from './export-publication.js';
import { SITE_ANALYSIS_FILES } from './screenshot/aggregator.js';
import { sourceGenerator } from './source-generator.js';
import { extractTitle } from './html-extract/html-extract.js';
import { declaredSiteName, siteNameFromRouteTitles } from './site-name.js';
import { extractSiteMetadata } from '../adapters/site-metadata.js';
import { captureProducer, type CaptureProvenance } from './capture-provenance.js';
import { ASSET_EVIDENCE_SCHEMA, CAPTURED_INTERACTIONS_SCHEMA, CAPTURED_SCROLL_STATES_SCHEMA, CAPTURE_DIAGNOSTICS_SCHEMA, CAPTURE_RECEIPT_SCHEMA, INDEXED_SEMANTIC_EVIDENCE_SCHEMA, LAYOUT_GEOMETRY_CAPTURE_SCHEMA, NATIVE_VIEW_TIMELINES_SCHEMA, SOURCE_INTERACTIVITY_SCHEMA, SOURCE_PROFILE_SCHEMA } from './diagnostics/schemas.js';
import type { DiagnosticCode } from './diagnostics/codes.js';

export interface CaptureFluidEvidence {
	applied: number;
	unmodelled: number;
	breakpoints: number[];
	canvasFloor?: number | null;
	byKind: Record< string, number >;
	/** Widths the sweep sampled, ascending; empty when it never resized. */
	sampledWidths?: number[];
	/** Learning threw; the document stayed frozen. */
	diagnostic?: string;
}
export interface CaptureDocumentFluidEvidence {
	desktop?: CaptureFluidEvidence;
	mobile?: CaptureFluidEvidence;
}
interface AssetEvidenceEntry {
	url: string;
	evidenceDocuments: Array< { state: 'desktop' | 'mobile'; html: string } >;
}
export interface CaptureEvidenceInput {
	inventory?: import('./website-inventory.js').WebsiteInventory;
	locations: { captureRoot: string; stageRoot: string };
	source: {
		sourceUrl: string;
		routeScope?: import('../platform/types.js').SiteRouteScope;
		platform: string;
		title?: string;
		summary: Record< string, unknown >;
		failures: ReadonlyArray< { url: unknown; error: unknown } >;
		discoveryDiagnostics?: ReadonlyArray< RouteDiagnostic >;
		provenance?: CaptureProvenance;
	};
	capture: {
		entries: Readonly< Record< string, Pick< ManifestEntry, 'cleanup' | 'redirectedTo' | 'externalRedirect' | 'sourceOutcomes' | 'nativeViewTimelines' | 'dismissed' | 'scriptedLinks' | 'sourceDeadFragments' | 'profiles' > > >;
		absentRoutes: ReadonlySet< string >;
		interactivity: ReadonlyArray< SourceInteractivityPage >;
		http?: { acquisition: unknown; diagnostics: ReadonlyArray< { code: DiagnosticCode; url: string; reason: string } > };
		embedded?: { evidence: unknown };
	};
	pages: ReadonlyArray< {
		slug: string;
		url: string;
		routePath: string;
		identityHtmlPath: string;
		hasMobileDocument?: boolean;
	} >;
	routes: {
		retained: ReadonlyArray< { url: string; path: string; responsiveVariants?: ResponsiveVariantEvidence; fluidGeometry?: CaptureDocumentFluidEvidence; accessGate?: import( './access-gate.js' ).AccessGateEvidence } >;
		/** The same allocated, root-relative destinations used by page links. */
		links?: ReadonlyMap< string, string >;
		excluded: ReadonlyArray< string >;
		duplicates: ReadonlyArray< { url: string; canonicalUrl: string; path: string; renderedContent?: true } >;
	};
	states: { interactions: ReadonlyArray< InteractionStatesReport >; scroll: ReadonlyArray< ScrollStatesReport >; localizeBoxTreeUrl?: BoxTreeUrlLocalizer };
	layout: {
		fluidReports: ReadonlyArray< CaptureFluidEvidence >;
		switchWidths: ReadonlyArray< number >;
		deviceSelections?: ReadonlyArray< { url: string; id: string; documents: string[]; missing: string[]; evidence: string } >;
		widthSelections?: ReadonlyArray< { url: string; kind: 'width'; switchWidth: number; evidence: string } >;
	};
	assets: {
		references: AssetEvidenceReferences;
		stubs: MediaStubStore;
		manifest: CapturedResourceManifest;
		portablePaths: ReadonlyMap< string, string >;
		files: ReadonlyArray< { sourceUrl: string; path: string } >;
		media: {
			selected_count: number;
			selected_bytes: number;
			retained_external_count: number;
			blanked_count: number;
			max_bytes: number;
			reserved_bytes: number;
		};
	};
	diagnostics: {
		capture: ReadonlyArray< RouteDiagnostic >;
		dependencies: ReadonlyArray< { url: string; sourceUrl: string; error: string } >;
		media: ReadonlyArray< { url: string; error: string } >;
		anchors: ReadonlyArray< { sourceUrl: string; reason: string; fragment?: string; targetCount?: number; url?: string } >;
		rejectedKeys: ReadonlySet< string >;
		styles: {
			hoistedStylesheets: number;
			diagnostics: ReadonlyArray< { sourceUrl: string; reason: string } >;
			diagnosticCounts: Partial< Record< string, number > >;
			diagnosticsTruncated: boolean;
		};
	};
}
/** Below Static Site Importer's 10 MiB max_file_bytes, including JSON encoding and newline. */
export const MAX_ASSET_EVIDENCE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ASSET_EVIDENCE_ASSETS = 10_000;
const MAX_ASSET_EVIDENCE_REFERENCES = 100;
const MAX_ASSET_EVIDENCE_CSS_RESOURCES_PER_ROUTE = 10_000;

const MAX_SEMANTIC_EVIDENCE_FILE_BYTES = 10 * 1024 * 1024;

export type SemanticEvidencePage = {
	path: string;
	url: string;
	viewports: Record< string, Record< string, unknown >[] >;
};

/** Receipt code for a route whose semantic evidence alone exceeds one sidecar file. */
export const SEMANTIC_EVIDENCE_OMITTED = 'semantic_evidence_omitted' as const satisfies DiagnosticCode;

/**
 * Write indexed semantic evidence as pages arrive. Shards are packed exactly as
 * one `JSON.stringify` of their pages would be, but only the open shard's page
 * serializations are held, so memory is bounded by one shard, not the site.
 *
 * A page that cannot fit one shard is left out of the sidecar rather than
 * failing the export: its route still ships, the index lists it under
 * `omitted_pages`, and the returned diagnostic records the loss in the receipt.
 */
export function writeSemanticEvidence( stageDir: string, pages: Iterable< SemanticEvidencePage > ): RouteDiagnostic[] {
	const prefix = `{"schema":${ JSON.stringify( INDEXED_SEMANTIC_EVIDENCE_SCHEMA ) },"pages":[`;
	const suffix = ']}\n';
	const envelopeBytes = Buffer.byteLength( prefix ) + Buffer.byteLength( suffix );
	const shards: Array< { path: string; page_count: number } > = [];
	const omitted: Array< { path: string; url: string; bytes: number } > = [];
	let shardPages: string[] = [];
	let shardBytes = 0;
	let pageCount = 0;
	const flush = () => {
		const path = `semantic-evidence/shard-${ String( shards.length + 1 ).padStart( 4, '0' ) }.json`;
		mkdirSync( join( stageDir, 'semantic-evidence' ), { recursive: true } );
		writeFileSync( join( stageDir, path ), `${ prefix }${ shardPages.join( ',' ) }${ suffix }` );
		shards.push( { path, page_count: shardPages.length } );
		shardPages = [];
		shardBytes = 0;
	};
	for ( const page of pages ) {
		const serialized = JSON.stringify( page );
		const bytes = Buffer.byteLength( serialized );
		if ( envelopeBytes + bytes > MAX_SEMANTIC_EVIDENCE_FILE_BYTES ) {
			omitted.push( { path: page.path, url: page.url, bytes: envelopeBytes + bytes } );
			continue;
		}
		// Joined pages are separated by one comma each.
		if ( shardPages.length > 0 && envelopeBytes + shardBytes + shardPages.length + bytes > MAX_SEMANTIC_EVIDENCE_FILE_BYTES ) flush();
		shardPages.push( serialized );
		shardBytes += bytes;
		pageCount++;
	}
	const diagnostics = omitted.map( ( page ): RouteDiagnostic => ( {
		code: SEMANTIC_EVIDENCE_OMITTED,
		url: page.url,
		path: page.path,
		severity: 'warning',
		reason: `Semantic evidence for ${ page.path } was omitted: ${ page.bytes } bytes exceeds the ${ MAX_SEMANTIC_EVIDENCE_FILE_BYTES }-byte sidecar file limit. The route itself is exported.`,
		metrics: { bytes: page.bytes, limitBytes: MAX_SEMANTIC_EVIDENCE_FILE_BYTES },
	} ) );
	if ( pageCount === 0 && omitted.length === 0 ) return diagnostics;
	if ( shardPages.length > 0 ) flush();
	const index = `${ JSON.stringify( {
		schema: INDEXED_SEMANTIC_EVIDENCE_SCHEMA,
		page_count: pageCount,
		shards,
		...( omitted.length ? { omitted_pages: omitted.map( page => ( { path: page.path, url: page.url, bytes: page.bytes, reason: 'exceeds_file_limit' } ) ) } : {} ),
	} ) }\n`;
	if ( Buffer.byteLength( index ) > MAX_SEMANTIC_EVIDENCE_FILE_BYTES )
		throw new Error( `Semantic evidence index exceeds sidecar file limit: ${ Buffer.byteLength( index ) } bytes.` );
	writeFileSync( join( stageDir, 'semantic-evidence.index.json' ), index );
	return diagnostics;
}

interface AssetEvidenceReference {
	route: string;
	path: string;
	document: 'desktop' | 'mobile' | 'css' | 'component';
	reference: string;
}

interface AssetEvidenceRecord {
	id: string;
	sourceUrl: string;
	outcome: 'successful' | 'failed' | 'unknown';
	retrieval: 'retrieved' | 'failed' | 'unknown';
	portable: 'included' | 'excluded' | 'not-included';
	path?: string;
	portableAssetId?: string;
	error?: string;
	referenceCount: number;
	referencesTruncated: boolean;
	references: AssetEvidenceReference[];
}

type AssetEvidenceReport = ReturnType< typeof assetEvidence > & {
	schema: string;
	referenceLimit: number;
	coverage: Record< string, string | number | boolean >;
};

/** Trim reference tails uniformly first, then retain an asset prefix in the existing sorted order.
 * Counts still describe the source evidence, not just the emitted sample. No outcome fields change.
 */
export function serializeAssetEvidence( report: AssetEvidenceReport ): string {
	const encode = ( referenceLimit: number, assetLimit: number, byteBudgetTruncated: boolean ) => {
		const assets = report.assets.slice( 0, assetLimit ).map( asset => ( {
			...asset,
			referencesTruncated: asset.referencesTruncated || asset.references.length > referenceLimit,
			references: asset.references.slice( 0, referenceLimit ),
		} ) );
		return `${ JSON.stringify( {
			...report,
			assetsTruncated: report.assetsTruncated || assetLimit < report.assets.length,
			referencesTruncated: report.assets.some( asset => asset.referencesTruncated || asset.references.length > referenceLimit ),
			byteBudget: MAX_ASSET_EVIDENCE_FILE_BYTES,
			byteBudgetTruncated,
			assets,
		} ) }\n`;
	};
	const fits = ( content: string ) => Buffer.byteLength( content, 'utf8' ) <= MAX_ASSET_EVIDENCE_FILE_BYTES;
	const full = encode( MAX_ASSET_EVIDENCE_REFERENCES, report.assets.length, false );
	if ( fits( full ) ) return full;

	// Binary search the largest uniform reference cap that fits. If even empty lists
	// exceed the budget, drop later assets instead (including any oversized single asset).
	const referencesFit = fits( encode( 0, report.assets.length, true ) );
	let low = 0;
	let high = referencesFit ? MAX_ASSET_EVIDENCE_REFERENCES : report.assets.length;
	while ( low < high ) {
		const middle = Math.ceil( ( low + high ) / 2 );
		const candidate = referencesFit ? encode( middle, report.assets.length, true ) : encode( 0, middle, true );
		if ( fits( candidate ) ) low = middle;
		else high = middle - 1;
	}
	return referencesFit ? encode( low, report.assets.length, true ) : encode( 0, low, true );
}

export interface AssetEvidenceReferences {
	locations: Map< string, { count: number; references: AssetEvidenceReference[] } >;
	assetCount: number;
	assetCountExact: boolean;
	totalReferenceCount: number;
	documentCount: number;
	cssResourcesTruncated: boolean;
}

export function collectAssetEvidenceReferences(
	entries: ReadonlyArray< AssetEvidenceEntry >,
	routePathOf: ( url: string ) => string,
	resourceManifest: CapturedResourceManifest,
	outputDir: string
): AssetEvidenceReferences {
	const locations = new Map< string, { count: number; references: AssetEvidenceReference[] } >();
	let assetCount = 0;
	let assetCountExact = true;
	let totalReferenceCount = 0;
	let documentCount = 0;
	let cssResourcesTruncated = false;
	const add = ( dependency: PortableDependency, location: AssetEvidenceReference ) => {
		totalReferenceCount++;
		let indexed = locations.get( dependency.url );
		if ( !indexed ) {
			if ( locations.size >= MAX_ASSET_EVIDENCE_ASSETS ) {
				// Further URLs are deliberately not indexed: their identity would require an unbounded set.
				assetCountExact = false;
				assetCount = MAX_ASSET_EVIDENCE_ASSETS + 1;
				return;
			}
			indexed = { count: 0, references: [] };
			locations.set( dependency.url, indexed );
			assetCount++;
		}
		indexed.count++;
		// A reference is a slice of its whole route document: copy the ones the
		// index keeps, so it does not hold every captured page until export ends.
		if ( indexed.references.length < MAX_ASSET_EVIDENCE_REFERENCES )
			indexed.references.push( { ...location, reference: structuredClone( location.reference ) } );
	};
	for ( const entry of entries ) {
		const path = `website/${ routePathOf( entry.url ) }`;
		const visitedCss = new Set< string >();
		const visit = ( dependency: PortableDependency, document: AssetEvidenceReference[ 'document' ] ) => {
			add( dependency, { route: entry.url, path, document, reference: dependency.reference } );
			if ( visitedCss.size >= MAX_ASSET_EVIDENCE_CSS_RESOURCES_PER_ROUTE ) {
				cssResourcesTruncated = true;
				return;
			}
			if ( visitedCss.has( dependency.url ) ) return;
			const resource = resourceManifest.resources[ dependency.url ];
			if ( !resource || !/text\/css/i.test( resource.contentType ) ) return;
			const resourcePath = resolve( outputDir, resource.path );
			if ( !pathWithin( outputDir, resourcePath ) || !existsSync( resourcePath ) ) return;
			visitedCss.add( dependency.url );
			for ( const nested of dependencyReferences( readFileSync( resourcePath, 'utf8' ), dependency.url, true ) )
				visit( nested, 'css' );
		};
		for ( const source of entry.evidenceDocuments ) {
			documentCount++;
			for ( const dependency of dependencyReferences( source.html, entry.url ) ) visit( dependency, source.state );
		}
	}
	return { locations, assetCount, assetCountExact, totalReferenceCount, documentCount, cssResourcesTruncated };
}

function assetEvidence(
	references: AssetEvidenceReferences,
	mediaStubs: MediaStubStore,
	resourceManifest: CapturedResourceManifest,
	portablePaths: ReadonlyMap< string, string >,
	outputDir: string,
	portableRoot: string = outputDir,
): {
	assetCount: number;
	assetCountExact: boolean;
	totalReferenceCount: number;
	assetsTruncated: boolean;
	assets: AssetEvidenceRecord[];
} {
	const sortedUrls = [ ...references.locations.keys() ].sort( ( left, right ) => left.localeCompare( right ) );
	const records = sortedUrls.map( ( url ) => {
		const stub = mediaStubs.get( url );
		const resource = resourceManifest.resources[ url ];
		const path = portablePaths.get( url );
		const included = path !== undefined && existsSync( resolve( portableRoot, path ) );
		const resourcePath = resource ? resolve( outputDir, resource.path ) : undefined;
		const retrieved = resourcePath
			? pathWithin( outputDir, resourcePath ) && existsSync( resourcePath )
			: stub?.status === 'success' && stub.localPath !== undefined && existsSync( stub.localPath );
		const reportedSuccess = resource !== undefined || stub?.status === 'success';
		const failure =
			resourceManifest.failures.find( ( candidate ) => candidate.url === url )?.error ??
			( stub?.status === 'error' ? stub.error : undefined ) ??
			( reportedSuccess && !retrieved
				? 'captured asset file is unavailable'
				: retrieved && !included
				? 'retrieved asset was not included in the portable website'
				: undefined );
		const retrieval: AssetEvidenceRecord[ 'retrieval' ] = retrieved
			? 'retrieved'
			: resourceManifest.failures.some( ( candidate ) => candidate.url === url ) || stub?.status === 'error'
			? 'failed'
			: 'unknown';
		const outcome: AssetEvidenceRecord[ 'outcome' ] = included ? 'successful' : failure ? 'failed' : 'unknown';
		const portable: AssetEvidenceRecord[ 'portable' ] = included
			? 'included'
			: retrieval === 'retrieved'
			? 'excluded'
			: 'not-included';
		const indexed = references.locations.get( url )!;
		const locations = indexed.references.sort(
			( left, right ) =>
				left.route.localeCompare( right.route ) ||
				left.document.localeCompare( right.document ) ||
				left.reference.localeCompare( right.reference )
		);
		return {
			id: url,
			sourceUrl: url,
			outcome,
			retrieval,
			portable,
			...( included && path ? { path, portableAssetId: path } : {} ),
			...( outcome === 'failed' ? { error: failure } : {} ),
			referenceCount: indexed.count,
			referencesTruncated: indexed.count > MAX_ASSET_EVIDENCE_REFERENCES,
			references: locations,
		};
	} );
	return {
		assetCount: references.assetCount,
		assetCountExact: references.assetCountExact,
		totalReferenceCount: references.totalReferenceCount,
		assetsTruncated: !references.assetCountExact,
		assets: records,
	};
}

/**
 * Capture-root-relative JSON sidecars an importer receives beside `website/`.
 * Derived from the publication-owned files (required ones are always written
 * into this generation; optional ones only when staged) and the site analysis
 * files capture serialized into the capture root. Directories are excluded.
 * Raw `box-tree/` sidecars are not listed: they bind `html/` capture documents,
 * which an importer never receives, so each would be rejected as stale. The
 * importer's box-tree evidence is `website/box-tree/`, bound to the delivered pages.
 */
export function importerReports( stageDir: string, captureRoot: string ): string[] {
	const owned = EXPORT_PUBLICATION_OWNED
		.filter( item => item.kind === 'file' && ( item.required || existsSync( join( stageDir, item.path ) ) ) )
		.map( item => item.path as string );
	const analysis = SITE_ANALYSIS_FILES.filter( file => existsSync( join( captureRoot, file ) ) );
	return [ ...owned, ...analysis ].sort();
}

export const UNCAPTURED_ROUTE_REASON = 'target route was not captured';

/** Project matching receipt and evidence into the private generation after rendering. */
export function writeCaptureEvidence( input: CaptureEvidenceInput ): string {
	const outputDir = input.locations.captureRoot;
	const stageDir = input.locations.stageRoot;
	const websiteDir = join( stageDir, 'website' );
	const options = input.source;
	const capture = { entries: input.capture.entries };
	const absentRoutes = input.capture.absentRoutes;
	const httpInput = input.capture.http;
	const embedded = input.capture.embedded;
	const capturedInteractivity = input.capture.interactivity;
	const retainedEntries = input.pages;
	const routes = input.routes.retained;
	// Read one page at a time: holding every rendered page scales with the site.
	const routeHtml = ( route: { path: string } | undefined ) => {
		const path = route && join( stageDir, route.path );
		return path && existsSync( path ) ? readFileSync( path, 'utf8' ) : '';
	};
	// The entrypoint's own declaration of its name outranks a discovered title.
	const entrypointHtml = routeHtml( routes.find( route => route.path === 'website/index.html' ) );
	// Discovery titles the site from the source URL's own document. When that
	// document only sent visitors on (a script stub captured as an alias), the
	// document that became the homepage names the site instead.
	const entrypointAliased = input.routes.duplicates.some( route => normalizedUrl( route.url ) === normalizedUrl( options.sourceUrl ) );
	const discoveredTitle = entrypointAliased ? extractSiteMetadata( entrypointHtml ).title : options.title;
	const siteTitle = declaredSiteName( entrypointHtml ) ?? siteNameFromRouteTitles( discoveredTitle, routes.map( route => {
		const html = routeHtml( route );
		return html ? extractTitle( html ) : '';
	} ) );
	const excludedRoutes = input.routes.excluded;
	const duplicateRoutes = input.routes.duplicates;
	const interactionPages = input.states.interactions;
	const scrollStatesPages = input.states.scroll;
	const { fluidReports, switchWidths } = input.layout;
	const assetReferenceLocations = input.assets.references;
	const mediaStubs = input.assets.stubs;
	const resourceManifest = input.assets.manifest;
	const portablePathsBySource = input.assets.portablePaths;
	const assets = input.assets.files;
	const portableMedia = input.assets.media;
	const routeCaptureDiagnostics = input.diagnostics.capture;
	const unresolvedDependencies = input.diagnostics.dependencies;
	const unresolvedMedia = input.diagnostics.media;
	const unresolvedAnchors = input.diagnostics.anchors;
	const rejectedReplacementKeys = input.diagnostics.rejectedKeys;
	const styleHoistDiagnostics = input.diagnostics.styles;
	const geometryCaptureOmissions: Record< string, number > = {};
	const geometryInputs = function* () {
		for ( const entry of [ ...retainedEntries ].sort( ( left, right ) =>
			left.url.localeCompare( right.url )
		) ) {
			const observations: GeometryCapture[ 'observations' ] = [];
			for ( const viewport of [ 'desktop', 'mobile' ] ) {
				const path = join( outputDir, 'layout-geometry', `${ entry.slug }.${ viewport }.json` );
				if ( httpInput || ! existsSync( path ) ) {
					geometryCaptureOmissions[ 'capture_missing' ] =
						( geometryCaptureOmissions[ 'capture_missing' ] ?? 0 ) + 1;
					continue;
				}
				try {
					const capture = JSON.parse( readFileSync( path, 'utf8' ) ) as GeometryCapture;
					if (
						capture.schema !== LAYOUT_GEOMETRY_CAPTURE_SCHEMA ||
						! Array.isArray( capture.observations )
					) {
						throw new Error( 'schema_invalid' );
					}
					observations.push( ...capture.observations );
					for ( const [ code, count ] of Object.entries( capture.omissions ?? {} ) )
						geometryCaptureOmissions[ code ] = ( geometryCaptureOmissions[ code ] ?? 0 ) + count;
				} catch {
					geometryCaptureOmissions[ 'capture_invalid' ] =
						( geometryCaptureOmissions[ 'capture_invalid' ] ?? 0 ) + 1;
				}
			}
			const routePath = entry.routePath;
			const html = readFileSync( join( websiteDir, routePath ), 'utf8' );
			yield {
				sourcePath: `website/${ routePath }`,
				html,
				identityHtml: readFileSync( entry.identityHtmlPath, 'utf8' ),
				observations,
			};
		}
	};
	const geometry = buildLayoutGeometryProof( geometryInputs );
	const geometryReport = {
		...geometry.report,
		capture_omissions: geometryCaptureOmissions,
	};
	writeFileSync(
		join( stageDir, 'layout-geometry-report.json' ),
		`${ JSON.stringify( geometryReport, null, 2 ) }\n`
	);
	exportPublicationBoundary( EXPORT_PUBLICATION_BOUNDARIES.sidecarWrite );
	if ( geometry.proof )
		writeFileSync(
			join( stageDir, 'layout-geometry-proof.json' ),
			`${ JSON.stringify( geometry.proof, null, 2 ) }\n`
		);

	const componentPages = interactionPages.map( ( { states, initialDialogs, ...page } ) => ( { ...page, components: routeComponents( { ...page, states, initialDialogs } ) } ) );
	const boundStates = bindStateBoxTrees( outputDir, componentPages, input.states.localizeBoxTreeUrl );
	const stateBoxTreeDiagnostics: RouteDiagnostic[] = [ ...boundStates.diagnostics ];
	const components = componentPages.flatMap( page => page.components );
	const interactionStates = interactionPages.flatMap( ( page ) => page.states );
	const initialDialogs = interactionPages.flatMap( ( page ) => page.initialDialogs ?? [] );
	const interactionSummary = {
		component_count: components.length,
		component_captured_count: components.filter( node => node.status === 'captured' ).length,
		component_unsupported_count: components.filter( node => node.status === 'unsupported' ).length,
		component_partial_count: components.filter( node => node.status === 'partial' ).length,
		candidate_count: interactionStates.length,
		captured_count: interactionStates.filter( ( state ) => state.status === 'captured' ).length,
		no_dialog_count: interactionStates.filter( ( state ) => state.status === 'no-dialog' ).length,
		click_failed_count: interactionStates.filter( ( state ) => state.status === 'click-failed' )
			.length,
		truncated_count: interactionStates.filter(
			( state ) =>
				state.status === 'captured' &&
				( state.dialog?.htmlTruncated || state.choiceGroup?.transition.htmlTruncated )
		).length,
		ancestor_state_unverified_count: interactionStates.filter( state => state.dialog?.ancestorState?.status === 'unverified' ).length,
		initial_dialog_count: initialDialogs.length,
		initial_captured_count: initialDialogs.filter( ( state ) => state.status === 'captured' ).length,
		initial_dismissal_verified_count: initialDialogs.filter(
			( state ) => state.dismissal?.verified
		).length,
	};
	const unreproducedMotion = capturedInteractivity
		.filter( ( page ) => page.status === 'unreproduced' );
	const sourceInteractivity = unreproducedMotion.length ? {
		schema: SOURCE_INTERACTIVITY_SCHEMA,
		path: 'source-interactivity.json',
		unreproduced_route_count: unreproducedMotion.length,
	} : undefined;
	if ( sourceInteractivity ) writeFileSync(
		join( stageDir, sourceInteractivity.path ),
		`${ JSON.stringify( { schema: SOURCE_INTERACTIVITY_SCHEMA, pages: unreproducedMotion }, null, 2 ) }\n`
	);
	if ( interactionPages.length > 0 ) {
		const written = serializeInteractionStates( boundStates, pages => ( {
			schema: CAPTURED_INTERACTIONS_SCHEMA,
			...shareInteractionComponents( pages ),
			totals: interactionSummary,
		} ) );
		stateBoxTreeDiagnostics.push( ...written.diagnostics );
		writeFileSync( join( stageDir, 'interaction-states.json' ), written.content );
	}
	const scrollStatesSummary = {
		page_count: scrollStatesPages.length,
		toggle_count: scrollStatesPages.reduce( ( total, page ) => total + page.toggles.length, 0 ),
	};
	if ( scrollStatesPages.length > 0 ) {
		writeFileSync(
			join( stageDir, 'scroll-states.json' ),
			`${ JSON.stringify(
				{
					schema: CAPTURED_SCROLL_STATES_SCHEMA,
					pages: scrollStatesPages,
					totals: scrollStatesSummary,
				},
				null,
				2
			) }\n`
		);
	}

	// --- source profile -------------------------------------------------------
	// What the source actually does, measured rather than assumed: whether it
	// serves one document or one per device, whether its geometry is authored or
	// written by a runtime, and where it changes behavior. Downstream stages
	// consume this instead of hardcoding viewports and breakpoints.
	const routesWithMobile = retainedEntries.filter( ( entry ) => entry.hasMobileDocument ).length;
	const { deviceSelections = [], widthSelections = [] } = input.layout;
	const learnedApplied = fluidReports.reduce( ( total, report ) => total + report.applied, 0 );
	const learnedFrozen = fluidReports.reduce( ( total, report ) => total + report.unmodelled, 0 );
	const observedBreakpoints = [
		...new Set( fluidReports.flatMap( ( report ) => report.breakpoints ) ),
	].sort( ( a, b ) => a - b );
	const sourceProfile = {
		schema: SOURCE_PROFILE_SCHEMA,
		variants: routesWithMobile > 0 ? 'per-device' : 'single',
		documentsPerRoute: Math.max( routesWithMobile > 0 ? 2 : 1, ...deviceSelections.map( row => row.documents.length - row.missing.length ) ),
		documentSelection: deviceSelections.length || widthSelections.length ? {
			kind: deviceSelections.length ? widthSelections.length ? 'mixed' : 'device' : 'width',
			routes: [ ...deviceSelections.map( row => ( { kind: 'device', ...row } ) ), ...widthSelections ],
		} : undefined,
		geometry:
			httpInput ? 'unverified' : learnedApplied > 0 && learnedFrozen > 0
				? 'mixed'
				: learnedApplied > 0
				? 'runtime-written'
				: 'declarative',
		switchWidth: switchWidths.length > 0 ? Math.max( ...switchWidths ) : null,
		switchWidthSource: deviceSelections.length && ! switchWidths.length ? 'not-applicable' : widthSelections.length === switchWidths.length && widthSelections.length > 0 ? 'observed' : switchWidths.length > 0 ? 'detected' : 'default',
		breakpoints: observedBreakpoints,
		learned: { applied: learnedApplied, frozen: learnedFrozen, routes: routes.filter( entry => entry.fluidGeometry ).length, documents: fluidReports.length },
		mobileRedirects: routes.flatMap( route => Object.values( capture.entries[ route.url ]?.profiles ?? {} ).flatMap( profile => ( profile.diagnostics ?? [] ).flatMap( diagnostic => diagnostic.mobileRedirect ? [ diagnostic.mobileRedirect ] : [] ) ) ),
		// Keyed by exported file, so offline callers need no source URL mapping.
		sourceDeadFragments: routes.map( route => ( {
			path: route.path.replace( /^website\//, '' ),
			fragments: [ ...new Set( Object.values( capture.entries[ route.url ]?.sourceDeadFragments ?? {} ).flat() ) ],
		} ) ),
	};
	writeFileSync(
		join( stageDir, 'source-profile.json' ),
		`${ JSON.stringify( sourceProfile, null, 2 ) }\n`
	);
	const assetEvidenceReport = assetEvidence(
		assetReferenceLocations,
		mediaStubs,
		resourceManifest,
		portablePathsBySource,
		outputDir,
		stageDir,
	);
	writeFileSync(
		join( stageDir, 'asset-evidence.json' ),
		serializeAssetEvidence(
			{
				schema: ASSET_EVIDENCE_SCHEMA,
				assetCount: assetEvidenceReport.assetCount,
				assetCountExact: assetEvidenceReport.assetCountExact,
				totalReferenceCount: assetEvidenceReport.totalReferenceCount,
				assetsTruncated: assetEvidenceReport.assetsTruncated,
				referenceLimit: MAX_ASSET_EVIDENCE_REFERENCES,
				coverage: {
					retainedRouteCount: retainedEntries.length,
					documentCount: assetReferenceLocations.documentCount,
					assetLimit: MAX_ASSET_EVIDENCE_ASSETS,
					assetSelection: 'first reachable source URLs in retained route traversal',
					cssTraversal: 'reachable captured CSS resources only',
					cssResourcesPerRouteLimit: MAX_ASSET_EVIDENCE_CSS_RESOURCES_PER_ROUTE,
					cssResourcesTruncated: assetReferenceLocations.cssResourcesTruncated,
				},
				assets: assetEvidenceReport.assets,
			},
		)
	);

	// Merge capture-time route diagnostics (this route never produced HTML) with
	// discovery-time diagnostics (this route was rejected before capture even
	// started, e.g. a same-origin sitemap leaf) into one reported list — every
	// route the source advertised is now either in `routes` or named here with
	// a reason, never just missing.
	const linkedPageCoveragePath = join( outputDir, 'linked-page-coverage.json' );
	const rawLinkedPageCoverage = existsSync( linkedPageCoveragePath ) ? JSON.parse( readFileSync( linkedPageCoveragePath, 'utf8' ) ) as import( './screenshot/types.js' ).ScreenshotResult['linkedPageCoverage'] : undefined;
	const templateSample = options.provenance?.captureOptions?.routeLimit === 'templates';
	const resolvedSampleRefusals = new Set( templateSample ? [
		...routes.map( route => normalizedUrl( route.url ) ),
		...( options.discoveryDiagnostics ?? [] ).filter( row => row.code === ROUTE_OMITTED_BY_TEMPLATE_SAMPLING || row.code === 'route_not_found' ).map( row => normalizedUrl( row.url ) ),
	] : [] );
	const omission = ( code: unknown ) => code === ROUTE_OMITTED_BY_BUDGET || code === ROUTE_OMITTED_BY_TEMPLATE_SAMPLING || code === 'linked_page_budget_exhausted';
	// Under a template sample a frontier refusal of a route that shipped (derived
	// or HTTP-acquired) or was proven absent is resolved: it is not also omitted.
	const exportOmissions = new Set( routeCaptureDiagnostics.filter( isExportTimeOmission ).map( row => scopedRouteKey( row.url, options.routeScope ) ) );
	const kept = ( url: string ) => ! exportOmissions.has( scopedRouteKey( url, options.routeScope ) );
	const linkedPageCoverage = rawLinkedPageCoverage && ( templateSample || exportOmissions.size ) ? {
		...rawLinkedPageCoverage,
		...( exportOmissions.size ? {
			requiredUrls: rawLinkedPageCoverage.requiredUrls.filter( kept ),
			aliasedTo: rawLinkedPageCoverage.aliasedTo?.filter( row => kept( row.url ) && kept( row.canonicalUrl ) ),
		} : {} ),
		diagnostics: rawLinkedPageCoverage.diagnostics.filter( row => kept( row.url ) && ! ( omission( row.code ) && resolvedSampleRefusals.has( normalizedUrl( row.url ) ) ) ),
	} : rawLinkedPageCoverage;
	const discoveryDiagnostics = [
		...( options.discoveryDiagnostics ?? [] ),
		// Capture reclassifies frontier budget refusals as route budget omissions;
		// one budget explanation per document is enough.
		...( linkedPageCoverage?.diagnostics ?? [] ).filter( row =>
			! options.discoveryDiagnostics?.some( prior =>
				( prior.code === row.code && prior.url === row.url && prior.reason === row.reason ) ||
				( row.code === 'linked_page_budget_exhausted' && prior.code === ROUTE_OMITTED_BY_BUDGET && normalizedUrl( prior.url ) === normalizedUrl( row.url ) ) ||
				( row.code === ROUTE_OMITTED_BY_TEMPLATE_SAMPLING && omission( prior.code ) && normalizedUrl( prior.url ) === normalizedUrl( row.url ) ) ) ),
		...( httpInput?.diagnostics ?? [] ),
		...routeCaptureDiagnostics,
		...stateBoxTreeDiagnostics,
	];

	// Manifest order is capture order; keep the first site's intent, not builder DOM.
	let consentBanner: import('./consent-banner.js').ConsentBanner | undefined;
	let consentUrl: string | undefined;
	for (const [url, entry] of Object.entries(capture.entries)) {
		for (const overlay of entry.dismissed ?? []) {
			const banner = overlay.consentBanner;
			if (!banner) continue;
			if (!consentBanner) {
				consentBanner = structuredClone(banner);
				consentUrl = url;
			} else if (url === consentUrl && JSON.stringify({ ...banner, presentation: undefined, source_selector: undefined }) === JSON.stringify({ ...consentBanner, presentation: undefined, source_selector: undefined })) {
				if (consentBanner.presentation && banner.presentation?.layout) {
					consentBanner.presentation.layout = mergeConsentLayouts([...(consentBanner.presentation.layout ?? []), ...banner.presentation.layout]);
				}
			} else if (JSON.stringify({ ...banner, source_selector: undefined }) !== JSON.stringify({ ...consentBanner, source_selector: undefined })) {
				if (!discoveryDiagnostics.some(row => row.code === 'consent_banner_differs' && row.url === url)) discoveryDiagnostics.push({
					code: 'consent_banner_differs', url, reason: 'A different consent banner was observed; the first captured banner was retained.',
				});
			}
		}
	}

	// Localize only after comparing source observations, so the projected href
	// cannot make otherwise identical banners appear different.
	if (consentBanner?.policy_link && input.routes.links) {
		const policy = consentBanner.policy_link;
		try {
			const resolved = new URL(policy.href, consentUrl);
			if (routeInScope(resolved.href, options.routeScope)) {
				const exact = input.routes.links.get(scopedRouteKey(resolved.href, options.routeScope));
				const route = exact ?? [...input.routes.links].find(([url]) => normalizedUrl(url) === normalizedUrl(resolved.href))?.[1];
				if (route) policy.href = route.includes('#') ? route : `${route}${resolved.hash}`;
			}
		} catch { /* An invalid policy URL remains source evidence. */ }
	}
	if (consentBanner) {
		writeFileSync(join(stageDir, 'website', 'consent-banner.json'), `${JSON.stringify(consentBanner, null, 2)}\n`);
		input.inventory?.add( 'consent-banner.json' );
	}

	const receiptPath = join( stageDir, 'capture-receipt.json' );
	// The entrypoint's self-declared generator: source evidence kept apart from the capturing platform.
	const entrypointPage = retainedEntries.find( ( page ) => page.routePath === 'index.html' );
	const generator = entrypointPage && existsSync( entrypointPage.identityHtmlPath ) ? sourceGenerator( readFileSync( entrypointPage.identityHtmlPath, 'utf8' ) ) : undefined;
	// Only proven source-absent routes lack a document requiring cleanup.
	// Keep every other attempted route in the audit, even if it lost its HTML.
	const cleanupPages = Object.entries(capture.entries)
		.filter(([url, entry]) => !absentRoutes.has(url) && !entry.redirectedTo && !entry.externalRedirect)
		.map(([url, entry]) => ({ url, ...entry.cleanup }));
	const recordedPolicy = cleanupPages.find((page) => page.policy)?.policy;
	const cleanup = recordedPolicy ? {
		policy: recordedPolicy,
		evidencePath: 'cleanup-evidence.json',
		complete: cleanupPages.every((page) => page.policy && JSON.stringify(page.policy) === JSON.stringify(recordedPolicy) &&
			page.reports?.length && page.reports.every((report) => report.failures.length === 0 && report.residual === 0)),
	} : undefined;
	if (cleanup) writeFileSync(join(stageDir, 'cleanup-evidence.json'), JSON.stringify({ schema: recordedPolicy!.schema, pages: cleanupPages }, null, 2));
	const summary = withExportDroppedRoutes( options.summary, routeCaptureDiagnostics );
	const complete =
		! httpInput && summary.stopReason !== 'source_blocked_client' && Number( summary.routesPending ?? 0 ) === 0 && Number( summary.routesFailed ?? 0 ) === 0 && ! hasUncapturedProfiles( routeCaptureDiagnostics ) &&
		! discoveryDiagnostics.some( diagnostic => diagnostic.code === 'linked_page_budget_exhausted' || diagnostic.code === 'linked_page_outcome_unproven' ) &&
		! unresolvedAnchors.some( ( anchor ) => anchor.reason === UNCAPTURED_ROUTE_REASON );
	const nativePages = Object.entries( capture.entries ).filter( ([ , entry ]) => entry.nativeViewTimelines ).map( ([ url, entry ]) => ({ url, profiles: entry.nativeViewTimelines }) );
	const nativeViewTimelines = nativePages.length ? {
		schema: NATIVE_VIEW_TIMELINES_SCHEMA,
		pages: nativePages,
		binding: { targetEffectsAttribute: 'data-blocks-engine-capture-native-effects', nodeIdentityAttribute: 'data-blocks-engine-capture-native-node', profileAttribute: 'data-blocks-engine-capture-native-profile', documentScopeAttribute: 'data-blocks-engine-capture-document-scope' },
		verification: 'source-observed; portable motion parity requires browser verification',
	} : undefined;

	// Scripted links and button actions resolved per route profile. Report
	// action counts, not clipboard contents, in the receipt.
	const scriptedLinkPages = Object.entries( capture.entries ).flatMap( ( [ url, entry ] ) => {
		const profiles = Object.entries( entry.scriptedLinks ?? {} ).filter( ( [ , row ] ) => row.candidates > 0 );
		return profiles.length ? [ { url, profiles: Object.fromEntries( profiles.map( ( [ id, row ] ) => {
			const actions: Partial< Record< ScriptedButtonAction['kind'], number > > = {};
			for ( const { kind } of Object.values( row.actions ?? {} ) ) actions[ kind ] = ( actions[ kind ] ?? 0 ) + 1;
			return [ id, {
				candidates: row.candidates, resolved: row.resolved, unresolved: row.unresolved,
				...( Object.keys( actions ).length ? { actions } : {} ), ...( row.reasons ? { reasons: row.reasons } : {} ),
			} ];
		} ) ) } ] : [];
	} );
	const scriptedLinkTotal = ( key: 'candidates' | 'resolved' | 'unresolved' ) => scriptedLinkPages.reduce( ( sum, page ) => sum + Object.values( page.profiles ).reduce( ( total, row ) => total + row[ key ], 0 ), 0 );
	const scriptedLinks = scriptedLinkPages.length ? {
		candidates: scriptedLinkTotal( 'candidates' ), resolved: scriptedLinkTotal( 'resolved' ), unresolved: scriptedLinkTotal( 'unresolved' ),
		pages: scriptedLinkPages,
	} : undefined;

	writeFileSync(
		receiptPath,
		`${ JSON.stringify(
			{
				schema: CAPTURE_RECEIPT_SCHEMA,
				// Which release wrote this capture and with which resolved options (#2346);
				// undefined (omitted) in a bundle copied away from its package.
				producer: options.provenance?.producer ?? captureProducer(),
				...( options.provenance?.captureOptions ? { captureOptions: options.provenance.captureOptions } : {} ),
				...( httpInput ? { acquisition: httpInput.acquisition } : {} ),
				...( embedded ? { embeddedDocuments: embedded.evidence } : {} ),
				...(cleanup ? { cleanup } : {}),
				websiteRoot: 'website',
				entrypoint: 'website/index.html',
				source: { url: options.sourceUrl, platform: options.platform, ...( generator ? { generator } : {} ), ...(options.routeScope ? { routeScope: options.routeScope } : {}) },
				...( siteTitle ? { title: siteTitle } : {} ),
				// Declares the class tokens this capture tool uses to mark one side
				// of a desktop/mobile document pair inside one exported page, so a
				// generic consumer can recognize them as a document-scope boundary
				// without hardcoding this tool's naming convention.
				document_scope_classes: [ ...new Set( [ DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS,
					// Middle width-range documents (#1379), in width order.
					...routes.flatMap( route => route.responsiveVariants?.widthRanges ?? [] )
						.filter( range => range.document !== 'desktop' && range.document !== 'mobile' )
						.map( range => `data-blocks-engine-capture-${ range.document }-document` ),
					...deviceSelections.flatMap( row => row.documents.filter( key => ! row.missing.includes( key ) ).map( key => `data-blocks-engine-capture-${ key }-document` ) ),
				] ) ],
				routes,
				assets: assets.map( asset => ( { ...asset, source_url: asset.sourceUrl } ) ),
				assetEvidence: { path: 'asset-evidence.json', schema: ASSET_EVIDENCE_SCHEMA },
				portableMedia,
				interactions: interactionSummary,
				...(sourceInteractivity ? { sourceInteractivity } : {}),
				scrollStates: scrollStatesSummary,
				layoutGeometry: geometryReport,
				...( nativeViewTimelines ? { nativeViewTimelines } : {} ),
				...( scriptedLinks ? { scriptedLinks } : {} ),
				sourceProfile,
				excludedRoutes,
				sourceOutcomes: Object.values( capture.entries ).filter( entry => entry.externalRedirect ).flatMap( entry => entry.sourceOutcomes ?? [] ),
				duplicateRoutes,
				...( linkedPageCoverage ? { linkedPageCoverage } : {} ),
				discoveryDiagnostics,
				summary: { ...summary, complete },
				reports: importerReports( stageDir, outputDir ),
			},
			null,
			2
		) }\n`
	);
	writeFileSync(
		join( stageDir, 'diagnostics.json' ),
		`${ JSON.stringify(
			{
				schema: CAPTURE_DIAGNOSTICS_SCHEMA,
				complete,
				...( linkedPageCoverage ? { linkedPageCoverage } : {} ),
				failures: options.failures,
				discoveryDiagnostics,
				resourceFailures: resourceManifest.failures,
				unresolvedDependencies,
				unresolvedMedia: [
					...unresolvedMedia,
					...[ ...rejectedReplacementKeys ].map( ( source ) => ( {
						url: source,
						error: 'skipped degenerate replacement key',
					} ) ),
				],
				unresolvedAnchors,
				portableMedia,
				interactions: interactionSummary,
				...(sourceInteractivity ? { sourceInteractivity } : {}),
				scrollStates: scrollStatesSummary,
				interactionFailures: interactionStates.filter( ( state ) => state.status !== 'captured' ),
				...( nativeViewTimelines ? { nativeViewTimelines } : {} ),
				excludedRoutes,
				duplicateRoutes,
				styleHoist: {
					hoistedStylesheets: input.diagnostics.styles.hoistedStylesheets,
					diagnostics: styleHoistDiagnostics.diagnostics,
					diagnosticCounts: styleHoistDiagnostics.diagnosticCounts,
					diagnosticsTruncated: styleHoistDiagnostics.diagnosticsTruncated,
				},
			},
			null,
			2
		) }\n`
	);
	return receiptPath;
}
