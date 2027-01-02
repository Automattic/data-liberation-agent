// src/ui/liberate.ts
//
// URL -> complete, portable HTML site. This is the product's primary path:
// liberate every retained route into a self-contained site directory and hand
// back a runnable local copy. No WordPress, Studio, or destination-specific
// step participates here — the HTML on disk is the contract.
//
import { join } from 'node:path';
import { captureWebsite } from '../lib/capture.js';
import type { CaptureOptions, CaptureProgress, UnresolvedAnchor } from '../lib/capture.js';
import { isUsableCapture, type MissingRoute } from '../lib/capture-usability.js';
import { siteOutputDir } from '../lib/paths.js';
import { enforceWebsiteBudget, readMediaQueue, runMediaQueue, type MediaJobReport } from '../lib/media-queue.js';
import { startStaticServer } from '../lib/static-server.js';
import type { StaticServer } from '../lib/static-server.js';
import { authorPortableMotion, type PortableMotionRecipe } from '../lib/portable-motion.js';

export interface LiberateOptions {
	acquisition?: CaptureOptions['acquisition'];
	/** Origins the caller vouches for (a local dev site on this machine); see `CaptureOptions.trustedOrigins`. */
	trustedOrigins?: CaptureOptions['trustedOrigins'];
	staticFiles?: CaptureOptions['staticFiles'];
	http?: CaptureOptions['http'];
	/** Route budget shared by browser and HTTP capture. Browser default: 17-minute time window; explicit limits override it. */
	routeLimit?: CaptureOptions['routeLimit'];
	/** How the route budget picks routes; see `CaptureOptions.routeSelection`. Default: 'discovery-order'. */
	routeSelection?: CaptureOptions['routeSelection'];
	/** Template-clustered capture; defaults on for structured-content adapters. See `CaptureOptions.templateClusters`. */
	templateClusters?: boolean;
	url: string;
	/** Base directory; the site lands in a per-source subdirectory. */
	outputBase: string;
	resume?: boolean;
	/** Leave queued media (media-queue.json) for a later `media` run instead of downloading it after export. */
	deferMedia?: boolean;
	/** Defer export while time-budget-skipped routes remain. */
	checkpoint?: boolean;
	/** Capture PNG screenshots alongside the HTML. Default: false. */
	screenshots?: boolean;
	/** Serve the liberated site over HTTP. Default: true. */
	serve?: boolean;
	/** Learn responsive sizing across widths rather than freezing one. Default: true. */
	learnFluid?: boolean;
	/**
	 * Freeze baseline reference evidence during capture for at most this many
	 * routes (homepage plus an even sample of the initial routes), or 'all'.
	 * Unsampled routes skip reference navigation; frozen comparison reports
	 * them as uncompared scope. Default: deferred; `compare` freezes the
	 * homepage reference on demand.
	 */
	referenceSample?: number | 'all';
	deferReference?: boolean;
	/** Release package or asset URL recorded as the receipt's `producer.package`; see `CaptureOptions.producerPackage`. */
	producerPackage?: string;
	/** Capture time budget in ms until export must begin; see `CaptureOptions.timeBudgetMs`. Default: 17 minutes unless routeLimit is explicit. */
	timeBudgetMs?: number;
	exportBudgetMs?: number;
	/** Milliseconds of the time budget reserved per started route for downstream work; see `CaptureOptions.routeReserveMs`. No effect without a time budget. Default: 0. */
	routeReserveMs?: number;
	/** Per-route browser deadline; see `CaptureOptions.routeDeadlineMs`. */
	routeDeadlineMs?: number;
	/** Per-file export cap in bytes; see `CaptureOptions.maxFileBytes`. Default: 50 MiB. */
	maxFileBytes?: number;
	/** Total export budget in bytes; see `CaptureOptions.maxTotalBytes`. Default: 250 MiB. */
	maxTotalBytes?: number;
	/** Total export budget in files; see `CaptureOptions.maxFiles`. Default: 5000. */
	maxFiles?: number;
	/** Capture the phone profile per route (`dual`), skip it when the phone view is CSS reflow (`reflow-only`), or decide on the entrypoint (`auto`, default); see `CaptureOptions.deviceMode`. */
	deviceMode?: CaptureOptions['deviceMode'];
	/** Optional authored runtime; installed only after live source/portable behavior comparison passes. */
	portableMotion?: PortableMotionRecipe;
	log?: ( message: string ) => void;
	/** Receives every capture progress event. When set, `log` no longer receives the per-event progress lines. */
	onProgress?: ( progress: CaptureProgress ) => void;
}

export interface LiberateResult {
	checkpoint?: boolean;
	resumable?: boolean;
	outputDir: string;
	websiteDir: string;
	/** Path of `capture-receipt.json` (`capture-checkpoint.json` for a checkpoint). */
	receipt: string;
	routesDiscovered: number;
	routesCaptured: number;
	/** Routes already on disk and reused instead of recaptured. */
	routesSkipped: number;
	routesFailed: number;
	/** Discovered routes the route budget left out on purpose; never counted as failed. */
	routesOmitted: number;
	complete: boolean;
	entrypointCaptured: boolean;
	missingRoutes: MissingRoute[];
	/** Recommended policy (README "Usable partial captures"): entrypoint captured, regardless of missing routes. */
	usable: boolean;
	unresolvedAnchors: UnresolvedAnchor[];
	/** Media queue totals when the media stage ran after export. */
	media?: Pick< MediaJobReport, 'total' | 'done' | 'failed' | 'pending' | 'dropped' >;
	/** Running local server, or null when serving is disabled. */
	server: StaticServer | null;
}

export async function liberateSite( options: LiberateOptions ): Promise< LiberateResult > {
	const log = options.log ?? ( () => {} );
	const outputDir = siteOutputDir( options.outputBase, options.url );

	const capture = await captureWebsite( {
		acquisition: options.acquisition, trustedOrigins: options.trustedOrigins, staticFiles: options.staticFiles, http: options.http, routeLimit: options.routeLimit,
		...( options.routeSelection !== undefined ? { routeSelection: options.routeSelection } : {} ),
		...( options.templateClusters !== undefined ? { templateClusters: options.templateClusters } : {} ),
		url: options.url,
		outputDir,
		resume: options.resume,
		checkpoint: options.checkpoint,
		captureImages: options.screenshots,
		learnFluid: options.learnFluid !== false,
		referenceSample: options.referenceSample,
		deferReference: options.deferReference,
		...( options.producerPackage !== undefined ? { producerPackage: options.producerPackage } : {} ),
		timeBudgetMs: options.timeBudgetMs,
		exportBudgetMs: options.exportBudgetMs,
		routeReserveMs: options.routeReserveMs,
		routeDeadlineMs: options.routeDeadlineMs,
		maxFileBytes: options.maxFileBytes,
		maxTotalBytes: options.maxTotalBytes,
		maxFiles: options.maxFiles,
		...( options.deviceMode !== undefined ? { deviceMode: options.deviceMode } : {} ),
		onProgress: ( progress ) => {
			if ( options.onProgress ) {
				options.onProgress( progress );
				return;
			}
			if ( progress.phase === 'capturing' && progress.total ) {
				log(
					`[liberate] ${ progress.current ?? 0 }/${ progress.total } ${ progress.unit ? `${ progress.unit } ` : '' }${ progress.url ?? '' }`.trim()
				);
				return;
			}
			log( `[liberate] ${ progress.phase }` );
		},
	} );

	const websiteDir = join( outputDir, 'website' );
	// Media is its own stage (#1701): the export above is already complete.
	let media: LiberateResult['media'];
	if ( ! capture.checkpoint && ! options.deferMedia && readMediaQueue( outputDir ).entries.length ) {
		log( '[liberate] media' );
		const { total, done, failed, pending, dropped } = await runMediaQueue( outputDir, { log } );
		media = { total, done, failed, pending, dropped };
	}
	if ( options.portableMotion && capture.complete ) {
		log( '[liberate] verifying authored portable motion against the live source' );
		await authorPortableMotion( outputDir, options.portableMotion );
	}
	// Every writer into website/ has run: the artifact the importer stages stays within the export budget.
	if ( ! capture.checkpoint ) enforceWebsiteBudget( outputDir, capture.captureReceiptPath );
	return {
		outputDir,
		websiteDir,
		receipt: capture.captureReceiptPath,
		...( capture.checkpoint ? { checkpoint: true, resumable: true } : {} ),
		routesDiscovered: capture.summary.routesDiscovered,
		routesCaptured: capture.summary.routesCaptured,
		routesSkipped: capture.summary.routesSkipped,
		routesFailed: capture.summary.routesFailed,
		routesOmitted: capture.summary.routesOmitted,
		complete: capture.complete,
		entrypointCaptured: capture.entrypointCaptured,
		missingRoutes: capture.missingRoutes,
		usable: ! capture.checkpoint && isUsableCapture( capture ),
		unresolvedAnchors: capture.unresolvedAnchors,
		...( media ? { media } : {} ),
		server: options.serve === false || capture.checkpoint ? null : await startStaticServer( websiteDir ),
	};
}
