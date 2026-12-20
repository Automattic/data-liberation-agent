import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Platform } from '../platform/types.js';
import type { CaptureOptions, CaptureProgress, CaptureResult } from './capture.js';
import { budgetOmittedRoutes, missingRoutes } from './capture-usability.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import { writeSourceFindings } from './source-findings.js';
import { captureExportLimits } from './export-total-budget.js';
import { enforceWebsiteBudget } from './media-queue.js';
import { acquireHttpDocuments, type AcquiredHttpDocument } from './http-acquisition.js';
import { decodeHtml } from './decode-html.js';
import { materializeHttpDocuments } from './http-materialization.js';

export interface HttpCaptureOptions {
	/** Observe at most this many routes with declared runtime regions. Default 0; max 50. */
	runtimeRouteLimit?: number;
}

export function validateHttpCaptureOptions( options: CaptureOptions ): void {
	if ( options.resume ) throw new Error( 'HTTP review capture does not support resume yet' );
	if ( options.captureImages ) throw new Error( 'HTTP review capture does not produce source screenshots' );
	const runtimeLimit = options.http?.runtimeRouteLimit;
	if ( runtimeLimit !== undefined && ( ! Number.isSafeInteger( runtimeLimit ) || runtimeLimit < 0 || runtimeLimit > 50 ) ) throw new Error( 'Runtime route limit must be an integer from 0 to 50' );
}

/**
 * `commerce-catalog.json` from the server HTML each acquired route answered
 * with (the raw response, before the profile prepared it: preparation may drop
 * the scripts JSON-LD lives in) and the source's catalog endpoints, through the
 * same builder as browser capture. Never fails the capture.
 */
async function httpCommerceCatalog( outputDir: string, sourceUrl: string, detectedPlatform: string, documents: readonly AcquiredHttpDocument[], receipt: Record< string, unknown > ): Promise< void > {
	const startedAt = Date.now();
	const { writeCommerceCatalog, recordCommerceCatalog, commerceCatalogTiming } = await import( './commerce-catalog/index.js' );
	const pages = documents.filter( document => document.status === 'acquired' && ( document.rawPath ?? document.documentPath ) ).map( document => ( {
		url: document.url,
		html: () => document.rawPath ? decodeHtml( readFileSync( join( outputDir, document.rawPath ) ), document.rawContentType ?? '', { fatal: false } ) : readFileSync( join( outputDir, document.documentPath! ), 'utf8' ),
	} ) );
	const record = await writeCommerceCatalog( outputDir, { sourceUrl, detectedPlatform, pages } );
	recordCommerceCatalog( receipt, record );
	process.stderr.write( commerceCatalogTiming( startedAt, record ) );
}

export type HttpCaptureConfig = Pick< CaptureOptions, 'outputDir' | 'http' | 'maxFileBytes' | 'maxTotalBytes' | 'maxFiles' >;

export async function captureHttpWebsite( input: {
	options: HttpCaptureConfig; sourceUrl: string; platform: Platform; startedAt: number;
	detection: import('./detect-platform/index.js').DetectionResult;
	routeScope?: import('../platform/types.js').SiteRouteScope;
	progress: ( progress: CaptureProgress ) => void; title?: string;
	/** Routes the shared route budget kept, entrypoint first. */
	urls: string[];
	/** Discovery diagnostics, including one `route_omitted_by_budget` row per omitted route. */
	discoveryDiagnostics: RouteDiagnostic[];
	/** Receipt counts from template grouping, when `routeSelection: 'template-coverage'` ran it. */
	templateGroups?: Record<string, unknown>;
	/** Effective template-cluster policy resolved by capture orchestration. */
	templateClustersDecision?: { enabled: boolean; source: string };
	/** Routes skipped before capture because their rel=canonical is another inventory route (#835). */
	canonicalAliases?: ReadonlyArray< import('./route-aliases.js').CanonicalRouteAlias >;
	/** The capture's per-origin source request governors, shared with template grouping. */
	governors?: import('./source-request-governor.js').SourceRequestGovernors;
	/** The receipt's `producer` and resolved `captureOptions`. */
	provenance?: import('./capture-provenance.js').CaptureProvenance;
} ): Promise<CaptureResult> {
	const { options, platform, progress } = input;
	const profile = platform.acquisition;
	if ( ! profile ) throw new Error( `Platform ${ platform.id } has no HTTP acquisition profile` );
	const roles = profile.exportVariants ?? ( profile.variants.length === 1 ? { desktop: profile.variants[ 0 ]!.id } : undefined );
	if ( ! roles || ! roles.desktop.trim() || ( roles.mobile !== undefined && ( ! roles.mobile.trim() || roles.mobile === roles.desktop ) ) || new Set( [ roles.desktop, roles.mobile ].filter( Boolean ) ).size !== profile.variants.length || profile.variants.some( variant => variant.id !== roles.desktop && variant.id !== roles.mobile ) ) throw new Error( 'HTTP orchestration requires explicit export roles for all profile variants' );
	const urls = input.urls;
	const acquisition = await acquireHttpDocuments( {
		url: input.sourceUrl, urls, routeScope: input.routeScope, outputDir: options.outputDir, profile, collectAssets: true, governors: input.governors,
		onProgress: ( current, total, document ) => progress( { phase: 'capturing', current, total, unit: 'documents', url: document.url } ),
	} );
	let runtime: { attachments: number; observations: number; failures: Array<{ url: string; error: string }> } | undefined;
	if ( ( options.http?.runtimeRouteLimit ?? 0 ) > 0 ) {
		try { runtime = await ( await import( './http-runtime-observation.js' ) ).observeHttpCaptureRegions( {
			outputDir: options.outputDir, acquisition, profile, roles, routeLimit: options.http!.runtimeRouteLimit!, progress,
		} ); } catch ( error ) { runtime = { attachments: 0, observations: 0, failures: [ { url: input.sourceUrl, error: `Runtime observation unavailable: ${ String( error ) }` } ] }; }
	}
	progress( { phase: 'finalizing', current: urls.length, total: urls.length, unit: 'routes' } );
	const captureReceiptPath = materializeHttpDocuments( { outputDir: options.outputDir, sourceUrl: input.sourceUrl, platform: platform.id, routeScope: input.routeScope, desktopVariant: roles.desktop, mobileVariant: roles.mobile, embeddedDocuments: ( runtime?.attachments ?? 0 ) > 0, canonicalAliases: input.canonicalAliases, title: input.title, limits: captureExportLimits( options ), provenance: input.provenance } );
	const receipt = JSON.parse( readFileSync( captureReceiptPath, 'utf8' ) );
	const failures = acquisition.documents.filter( document => document.status !== 'acquired' ).map( document => ( { url: document.url, error: `${ document.variant }: ${ document.error ?? document.status }` } ) );
	if ( runtime ) failures.push( ...runtime.failures );
	const diagnostics: RouteDiagnostic[] = [ ...input.discoveryDiagnostics, ...( receipt.discoveryDiagnostics ?? [] ) ];
	const failedRoutes = new Set( acquisition.documents.filter( document => document.status !== 'acquired' ).map( document => document.url ) );
	const summary = { routesDiscovered: urls.length, routesCaptured: receipt.routes.length, routesSkipped: 0, routesFailed: failedRoutes.size, routesOmitted: budgetOmittedRoutes( diagnostics ).length, durationMs: Date.now() - input.startedAt, complete: false, entrypointCaptured: true };
	receipt.source.detection = input.detection;
	receipt.summary = summary;
	receipt.discoveryDiagnostics = diagnostics;
	receipt.failures = failures;
	receipt.orchestration = { mode: 'http', requestedRoutes: urls.length, discoveredRoutes: urls.length + summary.routesOmitted, runtimeRouteLimit: options.http?.runtimeRouteLimit ?? 0, runtime, verification: 'unverified' };
	if ( input.templateGroups ) receipt.templateGroups = input.templateGroups;
	if ( input.templateClustersDecision ) receipt.templateClustersDecision = input.templateClustersDecision;
	await httpCommerceCatalog( options.outputDir, input.sourceUrl, input.detection.platform, acquisition.documents.filter( document => document.variant === roles.desktop ), receipt );
	writeFileSync( captureReceiptPath, JSON.stringify( receipt, null, 2 ) + '\n' );
	const diagnosticPath = join( options.outputDir, 'diagnostics.json' );
	const diagnostic = JSON.parse( readFileSync( diagnosticPath, 'utf8' ) );
	diagnostic.discoveryDiagnostics = diagnostics; diagnostic.failures = failures;
	writeFileSync( diagnosticPath, JSON.stringify( diagnostic, null, 2 ) + '\n' );
	const result: CaptureResult = { captureReceiptPath, outputDir: options.outputDir, summary, complete: false, entrypointCaptured: true, missingRoutes: missingRoutes( diagnostics ), failures, discoveryDiagnostics: diagnostics, unresolvedAnchors: diagnostic.unresolvedAnchors ?? [], provenance: { provider: 'data-liberation/http-capture', platform: platform.id } };
	writeSourceFindings( options.outputDir, result );
	enforceWebsiteBudget( options.outputDir, captureReceiptPath );
	progress( { phase: 'complete', current: urls.length, total: urls.length, unit: 'routes' } );
	return result;
}
