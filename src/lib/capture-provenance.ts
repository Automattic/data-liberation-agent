import { packageMetadata } from '../package-metadata.js';
import type { CaptureOptions } from './capture.js';
import { DEFAULT_MAX_FILE_BYTES } from './export-file-limit.js';
import { DEFAULT_MAX_FILES, DEFAULT_MAX_TOTAL_BYTES } from './export-total-budget.js';
import { DEFAULT_ROUTE_SELECTION, type RouteLimit, type RouteSelection } from './route-budget.js';

/** The release that wrote a capture receipt. */
export interface CaptureProducer {
	/** This tool's package name, from its own package metadata. */
	name: string;
	/** This tool's package version, from its own package metadata. */
	version: string;
	/** The release package or asset URL, only when the caller supplied it. */
	package?: string;
}

/**
 * The capture options that decide which routes were captured and which
 * reference evidence exists, as this capture resolved them. A caller that
 * re-captures or compares with the same client reads them from the receipt.
 */
export interface CaptureOptionsRecord {
	acquisition: 'browser' | 'http';
	staticFiles?: true;
	/** Routes with frozen baseline reference evidence: a count (entrypoint first) or every route. */
	referenceSample: number | 'all';
	/** True when reference cells were left for `data-liberation reference <dir>`. */
	deferReference: boolean;
	/** The route budget; `'time-budget'` is browser default admission within `timeBudgetMs`. */
	routeLimit: RouteLimit | 'time-budget';
	routeSelection: RouteSelection;
	templateClusters: boolean;
	/** Capture time budget in milliseconds, when one governed the capture. */
	timeBudgetMs?: number;
	routeReserveMs?: number;
	routeDeadlineMs?: number;
	/** Requested device mode (browser acquisition only). */
	deviceMode?: NonNullable< CaptureOptions['deviceMode'] >;
	learnFluid: boolean;
	captureImages: boolean;
	resume: boolean;
	linkedPages?: CaptureOptions['linkedPages'];
	/** Observed HTTP runtime routes (HTTP acquisition only). */
	runtimeRouteLimit?: number;
	maxFileBytes: number;
	maxTotalBytes: number;
	maxFiles: number;
}

export interface CaptureProvenance {
	producer?: CaptureProducer;
	captureOptions?: CaptureOptionsRecord;
}

/** Reject a malformed caller-supplied package before any work starts. */
export function validateProducerPackage( value: unknown ): void {
	if ( value !== undefined && ( typeof value !== 'string' || value.trim() === '' ) ) throw new TypeError( 'producerPackage must be a non-empty string' );
}

/** Undefined in a bundle copied away from the package, which cannot name its release. */
export function captureProducer( packageUrl?: string ): CaptureProducer | undefined {
	const metadata = packageMetadata();
	return metadata ? { name: metadata.name, version: metadata.version, ...( packageUrl ? { package: packageUrl } : {} ) } : undefined;
}

export type CaptureProvenanceOptions = Pick< CaptureOptions,
	'acquisition' | 'staticFiles' | 'producerPackage' | 'routeLimit' | 'routeReserveMs' | 'routeDeadlineMs' |
	'deviceMode' | 'learnFluid' | 'captureImages' | 'resume' | 'linkedPages' | 'http' | 'maxFileBytes' | 'maxTotalBytes' | 'maxFiles'
>;

/** The receipt's `producer` and `captureOptions` for one capture, after its defaults are resolved. */
export function captureProvenance(
	options: CaptureProvenanceOptions,
	resolved: { referenceSample?: number; deferReference: boolean; routeSelection?: RouteSelection; templateClusters: boolean; timeBudgetMs?: number },
): CaptureProvenance & { captureOptions: CaptureOptionsRecord } {
	const http = options.acquisition === 'http';
	return {
		producer: captureProducer( options.producerPackage ),
		captureOptions: {
			acquisition: http ? 'http' : 'browser',
			...( options.staticFiles ? { staticFiles: true as const } : {} ),
			referenceSample: resolved.referenceSample ?? 'all',
			deferReference: resolved.deferReference,
			routeLimit: options.routeLimit ?? ( resolved.timeBudgetMs !== undefined ? 'time-budget' : 'all' ),
			routeSelection: resolved.routeSelection ?? DEFAULT_ROUTE_SELECTION,
			templateClusters: resolved.templateClusters,
			...( resolved.timeBudgetMs !== undefined ? { timeBudgetMs: resolved.timeBudgetMs } : {} ),
			...( options.routeReserveMs !== undefined ? { routeReserveMs: options.routeReserveMs } : {} ),
			...( options.routeDeadlineMs !== undefined ? { routeDeadlineMs: options.routeDeadlineMs } : {} ),
			...( http ? {} : { deviceMode: options.deviceMode ?? 'auto' } ),
			learnFluid: options.learnFluid !== false,
			captureImages: options.captureImages === true,
			resume: options.resume === true,
			...( options.linkedPages ? { linkedPages: options.linkedPages } : {} ),
			...( http ? { runtimeRouteLimit: options.http?.runtimeRouteLimit ?? 0 } : {} ),
			maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
			maxTotalBytes: options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
			maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
		},
	};
}
