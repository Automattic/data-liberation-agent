/**
 * The one place `CaptureOptions` becomes per-phase config.
 *
 * Callers (the CLI, the MCP server, the runtime API, tests) pass one flat
 * `CaptureOptions`. `captureRunConfig` validates it before discovery or any
 * browser starts, resolves the defaults the run used to resolve inline (route
 * limit, reference sample, time budget, template clusters), and splits it into
 * the object each phase of `runCaptureWebsite` receives, so a phase reads only
 * its own config.
 */
import type { CaptureOptions } from '../capture.js';
import type { HttpCaptureConfig } from '../capture-http.js';
import { captureTimeBudgetWindow, validateRouteDeadlineMs, validateRouteReserveMs, validateTimeBudgetMs, type CaptureTimeBudgetWindow } from '../capture-time-budget.js';
import { validateProducerPackage, type CaptureProvenanceOptions } from '../capture-provenance.js';
import { validateMaxFileBytes } from '../export-file-limit.js';
import { captureExportLimits, resolvePortableMediaTotalBytes, validateMaxFiles, validateMaxTotalBytes } from '../export-total-budget.js';
import { DEFAULT_CAPTURE_TIME_BUDGET_MS, validateRouteLimit, validateRouteSelection, type RouteSelection } from '../route-budget.js';

/**
 * Routes the deferred reference stage freezes by default: the entrypoint.
 * Reference navigations are the largest per-route capture cost (#634, #2416),
 * so capture defers them to `compare` / `data-liberation reference` unless the
 * caller passes `referenceSample`, which freezes that sample inline.
 */
export const DEFAULT_REFERENCE_SAMPLE = 1;

/** The capture time budget as browser capture admits against it. */
export interface CaptureTimeBudget extends CaptureTimeBudgetWindow {
	/** Admission projects observed route durations (no explicit route limit). */
	projectAdmission: boolean;
	checkpoint?: boolean;
}

/** Fetching the entry document, detecting its platform and scoping its routes. */
export interface EntrySourceConfig {
	url: string;
	staticFiles?: boolean;
	acquisition: 'browser' | 'http';
	/** The caller asked for template clusters explicitly. */
	templateClustersRequested?: boolean;
}

/** Discovery, inventory pruning, template grouping and route-budget selection. */
export interface RoutePlanConfig {
	outputDir: string;
	acquisition: 'browser' | 'http';
	resume: boolean;
	/** The caller's route selection; the plan defaults it from the adapter. */
	routeSelection?: RouteSelection;
	templateClusters: boolean;
	/** Numeric or template-sample admission; undefined when there is no fixed selection. */
	routeLimit?: number | 'templates';
	/** Group the whole inventory rather than a bounded sample. */
	wholeInventory: boolean;
	timeBudgetMs?: number;
	/** Budget selection projects time admission instead of a fixed count. */
	projectAdmission: boolean;
	referenceSample?: number;
	/** The reference is frozen later, by `compare` or the reference stage. */
	deferReference: boolean;
	provenance: CaptureProvenanceOptions;
}

/** The browser pass: reference collection, the asset queue, deferral and `captureScreenshots`. */
export interface BrowserPassConfig {
	outputDir: string;
	startedAt: number;
	resume?: boolean;
	deferReference: boolean;
	trustedOrigins?: string[];
	referenceSample?: number;
	linkedPages: NonNullable< CaptureOptions['linkedPages'] >;
	deviceMode: NonNullable< CaptureOptions['deviceMode'] >;
	captureImages: boolean;
	learnFluid: boolean;
	maxTotalBytes?: number;
	portableMediaTotalBytes: number;
	routeLimit?: number | 'templates';
	templateClusters: boolean;
	timeBudgetMs?: number;
	timeBudget?: CaptureTimeBudget;
	routeDeadlineMs?: number;
}

export interface SectionMediaConfig {
	outputDir: string;
	timeBudget?: CaptureTimeBudget;
}

/** Template-cluster derivation and the governed HTTP fallback for budget omissions. */
export interface DerivationConfig {
	outputDir: string;
	templateClusters: boolean;
	routeLimit?: number | 'templates';
	/** An explicit `routeLimit: 'all'` or `'templates'`: post-capture linked derivation takes no round or route cap. */
	allRoutes: boolean;
	/** The caller's explicit time budget, not the browser default. */
	requestedTimeBudgetMs?: number;
	maxTotalBytes?: number;
	timeBudget?: CaptureTimeBudget;
}

/** Export, the receipt amendments and the final result. */
export interface CompletionConfig {
	outputDir: string;
	entryUrl: string;
	checkpoint?: boolean;
	deferReference: boolean;
	timeBudget?: CaptureTimeBudget;
	exportDeadline?: number;
	limits: ReturnType< typeof captureExportLimits >;
}

/** Whether template clusters ran, and whether the caller chose it; recorded on the receipt. */
export interface TemplateClustersDecision {
	enabled: boolean;
	source: 'explicit' | 'default';
}

export interface CaptureRunConfig {
	startedAt: number;
	templateClustersDecision: TemplateClustersDecision;
	acquisition: 'browser' | 'http';
	strict: boolean;
	onProgress: CaptureOptions['onProgress'];
	http: HttpCaptureConfig;
	media: SectionMediaConfig;
	entry: EntrySourceConfig;
	routes: RoutePlanConfig;
	browser: BrowserPassConfig;
	derivation: DerivationConfig;
	completion: CompletionConfig;
}

/** Reject malformed options before discovery or any browser starts. */
async function validateCaptureOptions( options: CaptureOptions ): Promise< void > {
	if ( options.acquisition !== undefined && ! [ 'browser', 'http' ].includes( options.acquisition ) ) throw new Error( 'Unknown capture acquisition mode' ); // failure-class: programmer
	if ( options.acquisition === 'http' ) ( await import( '../capture-http.js' ) ).validateHttpCaptureOptions( options );
	else if ( options.http !== undefined ) throw new Error( 'HTTP capture options require HTTP acquisition' ); // failure-class: programmer
	if ( options.referenceSample !== undefined && options.referenceSample !== 'all' && ( ! Number.isInteger( options.referenceSample ) || options.referenceSample < 1 ) ) throw new Error( "referenceSample must be a positive integer or 'all'" ); // failure-class: programmer
	validateRouteLimit( options.routeLimit );
	validateRouteSelection( options.routeSelection );
	if ( options.routeLimit === 'templates' ) {
		if ( options.acquisition === 'http' ) throw new RangeError( 'Template route sampling requires browser acquisition' );
		if ( options.timeBudgetMs !== undefined ) throw new RangeError( 'Template route sampling does not support a capture time budget' );
		if ( options.routeSelection === 'discovery-order' ) throw new RangeError( 'Template route sampling requires template-coverage route selection' );
	}
	validateProducerPackage( options.producerPackage );
	validateTimeBudgetMs( options.timeBudgetMs );
	validateTimeBudgetMs( options.exportBudgetMs, 'exportBudgetMs' );
	validateRouteReserveMs( options.routeReserveMs );
	validateRouteDeadlineMs( options.routeDeadlineMs );
	if ( options.timeBudgetMs !== undefined && options.acquisition === 'http' ) throw new RangeError( 'timeBudgetMs applies to browser acquisition only' );
	if ( options.routeReserveMs !== undefined && options.acquisition === 'http' ) throw new RangeError( 'routeReserveMs applies to browser acquisition only' );
	validateMaxFileBytes( options.maxFileBytes );
	validateMaxTotalBytes( options.maxTotalBytes );
	validateMaxFiles( options.maxFiles );
	if ( options.deviceMode !== undefined ) {
		const { DEVICE_MODE_REQUESTS } = await import( '../screenshot/device-mode.js' );
		if ( ! DEVICE_MODE_REQUESTS.includes( options.deviceMode ) ) throw new RangeError( `deviceMode must be one of ${ DEVICE_MODE_REQUESTS.join( ', ' ) }` );
		if ( options.acquisition === 'http' ) throw new RangeError( 'deviceMode applies to browser acquisition only' );
	}
}

export async function captureRunConfig( options: CaptureOptions ): Promise< CaptureRunConfig > {
	await validateCaptureOptions( options );
	const startedAt = Date.now();
	const acquisition = options.acquisition ?? 'browser';
	const referenceSample = options.referenceSample === 'all' ? undefined : options.referenceSample ?? DEFAULT_REFERENCE_SAMPLE;
	// An explicit reference sample is the opt-in to freeze it during capture;
	// HTTP acquisition has no reference to defer.
	const deferReference = acquisition === 'browser' && ( options.deferReference === true || options.referenceSample === undefined );
	const routeLimit = options.routeLimit === 'all' ? undefined : options.routeLimit;
	const timeBudgetMs = options.timeBudgetMs ?? ( acquisition !== 'http' && options.routeLimit === undefined ? DEFAULT_CAPTURE_TIME_BUDGET_MS : undefined );
	const timeBudget: CaptureTimeBudget | undefined = timeBudgetMs === undefined ? undefined : { ...captureTimeBudgetWindow( startedAt, timeBudgetMs, options.routeReserveMs ), projectAdmission: options.routeLimit === undefined, checkpoint: options.checkpoint, suppliedFiles: options.staticFiles };
	let exportDeadline: number | undefined;
	if ( options.exportBudgetMs !== undefined ) {
		if ( ! timeBudget ) throw new RangeError( 'exportBudgetMs requires a capture time budget' );
		exportDeadline = timeBudget.abandonAt + options.exportBudgetMs;
	}
	const templateClusters = options.templateClusters ?? acquisition !== 'http';
	const { outputDir } = options;
	const limits = captureExportLimits( options );
	return {
		startedAt,
		templateClustersDecision: { enabled: templateClusters, source: options.templateClusters !== undefined ? 'explicit' : 'default' },
		acquisition,
		strict: Boolean( options.strict ),
		onProgress: options.onProgress,
		http: { outputDir, http: options.http, maxFileBytes: options.maxFileBytes, maxTotalBytes: options.maxTotalBytes, maxFiles: options.maxFiles },
		media: { outputDir, timeBudget },
		entry: { url: options.url, staticFiles: options.staticFiles, acquisition, templateClustersRequested: options.templateClusters },
		routes: {
			outputDir, acquisition, resume: options.resume === true, routeSelection: options.routeSelection, templateClusters, routeLimit,
			wholeInventory: options.routeLimit === 'all' || routeLimit === 'templates' || templateClusters, timeBudgetMs,
			projectAdmission: Boolean( timeBudget?.projectAdmission && ! options.checkpoint ), referenceSample, deferReference,
			provenance: {
				acquisition, staticFiles: options.staticFiles, producerPackage: options.producerPackage, routeLimit: options.routeLimit,
				routeReserveMs: options.routeReserveMs, routeDeadlineMs: options.routeDeadlineMs, deviceMode: options.deviceMode,
				learnFluid: options.learnFluid, captureImages: options.captureImages, resume: options.resume, linkedPages: options.linkedPages,
				http: options.http, maxFileBytes: options.maxFileBytes, maxTotalBytes: options.maxTotalBytes, maxFiles: options.maxFiles,
			},
		},
		browser: {
			outputDir, startedAt, resume: options.resume,
			deferReference, trustedOrigins: options.trustedOrigins,
			// An explicit 'all' route limit leaves linked discovery uncapped too:
			// no page cap and, unless a time budget applies, no wall-clock deadline.
			referenceSample, linkedPages: options.routeLimit === 'all' ? { maxPages: Number.MAX_SAFE_INTEGER, ...( timeBudget ? {} : { timeoutMs: Number.MAX_SAFE_INTEGER } ), ...options.linkedPages } : options.linkedPages ?? {}, deviceMode: options.deviceMode ?? 'auto',
			captureImages: options.captureImages === true, learnFluid: options.learnFluid !== false, maxTotalBytes: options.maxTotalBytes,
			portableMediaTotalBytes: resolvePortableMediaTotalBytes( limits ),
			routeLimit, templateClusters, timeBudgetMs, timeBudget, routeDeadlineMs: options.routeDeadlineMs,
		},
		derivation: { outputDir, templateClusters, routeLimit, allRoutes: options.routeLimit === 'all' || options.routeLimit === 'templates', requestedTimeBudgetMs: options.timeBudgetMs, maxTotalBytes: options.maxTotalBytes, timeBudget },
		completion: {
			outputDir, entryUrl: options.url, checkpoint: options.checkpoint, deferReference,
			timeBudget, exportDeadline, limits,
		},
	};
}
