import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
// src/lib/fidelity/check.ts
//
// Compare a liberated copy against its live source at viewports the capture
// sweep never sampled. Measuring only at the capture width would certify the
// freeze we already shipped once.
//
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Frame, Page, Request } from 'playwright';
import { mapPool } from '../concurrency.js';
import { resolveLiberatedRun } from '../liberated-run.js';
import { resolveInteractionComponents, type ComponentPage } from '../captured-interactions.js';
import * as cheerio from 'cheerio';
import { declaredRuntimeEmoji, findAdapter } from '../../adapters/index.js';
import type { RuntimeEmojiHooks } from '../../adapters/page-actions.js';
import { REFERENCE_WIDTHS, replayBrowserIdentity } from '../screenshot/capture-profiles.js';
import { createSourcePage, launchChromium, sourceContextOptions } from '../browser-kit/browser-kit.js';
import { load } from 'cheerio';
import { documentRequestUrl, normalizedUrl as sourceRouteKey } from '../url/route-key.js';
import { platformOmittedRoutes } from '../capture-usability.js';
import { spreadSample } from '../route-budget.js';
import { boundaryIdentity, validateExternalBoundary, type ExternalBoundary } from '../source-navigation.js';
import type { CapturedRouteNavigation } from '../screenshot/interaction-capture.js';
import { alignSourceMotion, observeMotionHold } from '../screenshot/motion-hold.js';
import { startStaticServer } from '../static-server.js';
import {
	dismissOverlays,
	settleDocument,
	reportReadinessPart,
	triggerLazyLoad,
	lazyLoadScrollPose,
	restoreTopScrollState,
	waitForStable,
	type DismissedOverlay,
	type OverlayTarget,
} from '../screenshot/page-helpers.js';
import { applySourceCleanup, cleanupPolicyForResponse, readSourceCleanup, validateCleanupPolicy, type CleanupPolicy, type CleanupReport } from '../source-cleanup.js';
import { runFidelityChecks } from './checks.js';
import { readPortableMotion } from '../portable-motion.js';
import { observeViewportEntrances, visitPendingCssEntrances } from '../viewport-entrances.js';
import { validateMotionContract, verifyCandidateMotion, type MotionContract, type MotionEvidence } from './candidate-motion.js';
import { probeDialogs } from './dialog-probe.js';
import { collectDocumentFacts, collectPageFacts, followFragments, hashImageSources } from './page-facts.js';
import { completeMeasurement, decidePageFacts, imageHashRequests, MAX_FRAGMENT_CLICKS, observedImages, unresolvedFragments } from './measure-decisions.js';
import { openSourceObservations, type SourceObservations } from './source-observations.js';
import { checkInternalRoute, InternalRouteChecks, type InternalRouteOutcome } from './internal-route.js';
import { attributedPixelRegionFailures, writePixelEvidence } from './evidence.js';
import { captureFullPageRaster, captureViewportScreenshot, mayBePartlyUnpainted, setObservationViewport } from './viewport-screenshot.js';
import { holdVideoFrames } from './video-hold.js';
import { settleSameFileDensities } from './same-file-densities.js';
import { checkSelfConsistency, type SelfConsistencyReport } from './self-consistency.js';
import { applyPhoneOrder } from './reordered-lists.js';
import type { ReorderedList } from '../reordered-lists.js';
import { breakRefusedImages, refusedImages } from './refused-images.js';
import { restoreObservedScrollOffsets } from './replay-scroll-offsets.js';
import { readFrozenObservation, readReferenceArtifact, type FidelityReference, type FidelityStage } from './reference.js';
import {
	scoreReport,
	scoreViewport,
	ambiguousRenderedImages,
	imageGeometry,
	missingOnlyUnread,
	type LayoutObservation,
	type ViewportScore,
	normalizeImageKey,
} from './score.js';
import { CANDIDATE_MOTION_SCHEMA, COMPARE_OVERLAYS_SCHEMA, FIDELITY_REFERENCE_SCHEMA, SOURCE_INTERACTIVITY_SCHEMA } from '../diagnostics/schemas.js';

const MAX_ROUTE_CHECKS = 32;

/** Failed cells loaded a second time. More than this is a systematic difference, not one bad load. */
const MAX_RECHECKED_CELLS = 12;

/** Routes compared against the live source by default. Each costs a browser round trip. */
const BROWSER_ROUTE_SAMPLE = 4;
/** Sampled drift routes compared at once; each owns one source/copy page. */
const DRIFT_ROUTE_CONCURRENCY = 3;

/**
 * Widths the learning sweep does not visit. 1600 and 1728 sit above the
 * capture width and are what exposed the freeze. 900 is omitted on purpose:
 * per-device sources switch documents by CSS at the detected floor, while a
 * desktop-UA load of the live source does not, so that width compares two
 * different designs.
 */
export const DEFAULT_CHECK_WIDTHS = [ 1600, 1728 ];

// Keep the gate's unsampled-width baseline stable when the capture sweep gains
// extra learning points; those points must remain independently verified.
const DEFAULT_CAPTURE_WIDTHS_FOR_CHECK = [ 390, 600, 768, 1024, 1280, 1440, 1920 ];

/**
 * Overlay kinds this comparison dismisses on both sides before measuring.
 *
 * Capture dismisses takeover modals and consent banners before it serializes a
 * page, so a copy never carries one. Measuring the live source with its banner
 * still up compares two different documents: a source whose consent strip is
 * 355 characters fails every route by exactly 355, and the copy is faultless.
 * The same primitive therefore runs on both sides here.
 *
 * `provider-promotion` is deliberately not in this list. The cleanup policy
 * already removes hosting-platform chrome on both sides, and what a candidate
 * still retains is counted by running that policy over it — dismissing the
 * same chrome first would eat the evidence that check exists to report.
 */
export const COMPARED_OVERLAY_KINDS: ReadonlyArray< OverlayTarget[ 'kind' ] > = [ 'takeover', 'consent' ];

/** What one side dismissed before it was measured, for the compare evidence. */
export interface OverlayRecord {
	route: string;
	viewport: number;
	side: 'source' | 'copy';
	url: string;
	dismissed: DismissedOverlay[];
}

/** `kind selector`, once each, in the order they were dismissed. */
function overlayLabels( dismissed: DismissedOverlay[] ): string[] {
	return [ ...new Set( dismissed.map( ( overlay ) => `${ overlay.kind } ${ overlay.selector }` ) ) ];
}

export type ObservePair = (
	sourceUrl: string,
	localUrl: string,
	viewport: number,
	/** A learned source startup duration; the source is observed only once it has settled. */
	sourceSettleMs?: number
) => Promise< {
	source: LayoutObservation;
	liberated: LayoutObservation;
	sourcePng?: Buffer;
	liberatedPng?: Buffer;
	/** Source-cleanup matches found on a `candidateUrl` copy, reported rather than rejected. */
	candidateRetained?: number;
} >;

export interface FidelityCheckOptions {
	directory: string;
	/** Frozen capture by default; candidateUrl defaults to materialization. Live origin is visited only in drift mode. */
	stage?: FidelityStage;
	/** Required states. Unsupported or absent states are pending, never silently skipped. Default: baseline. */
	states?: string[];
	widths?: number[];
	/** Named document identities in frozen evidence. Default: all declared profile cells. */
	profiles?: string[];
	/** Portable pathnames to check. Frozen default: all declared routes; drift default: spread sample. */
	routes?: string[];
	settleMs?: number;
	/** Frozen comparison cells in flight. Default: 3; integer from 1 to 4. Drift remains serial. */
	concurrency?: number;
	/** How many routes to compare against the live source. */
	sampleSize?: number;
	/** Write source/liberated/diff PNGs. Never used as pass/fail. */
	screenshots?: boolean;
	log?: ( ( message: string ) => void ) | undefined;
	observe?: ObservePair;
	/**
	 * Base URL of another rendered copy. Defaults to portable capture → candidate
	 * at each required route/viewport/state. Explicit stage:'drift' instead compares
	 * the live source to the candidate. Offline checks always describe the capture.
	 */
	candidateUrl?: string;
	/**
	 * Source route → absolute URL that serves it on the candidate, for routes the
	 * candidate cannot serve at `candidateUrl` + route. Unmapped routes keep that default.
	 */
	candidateRoutes?: Record< string, string >;
	/**
	 * Directory of source observations shared by materialization comparisons of the
	 * same frozen capture. A stored cell is reused instead of rendering the
	 * portable capture; a missing one is rendered and stored. See `source-observations.ts`.
	 */
	sourceObservations?: string;
	/** Explicit observable source/candidate interactions; never changes the static capture's diagnosis. */
	motionContract?: MotionContract;
}

function candidateBase( candidateUrl: string ): string {
	let url: URL;
	try {
		url = new URL( candidateUrl );
	} catch {
		throw new Error( `candidateUrl is not a URL: ${ candidateUrl }` );
	}
	if ( ! [ 'http:', 'https:' ].includes( url.protocol ) || url.username || url.password || url.search || url.hash ) {
		throw new Error( `candidateUrl must be an http(s) base URL without credentials, query or fragment: ${ candidateUrl }` );
	}
	return url.href.replace( /\/+$/, '' );
}

/** Validated `candidateRoutes`, keyed by the captured route each one substitutes. */
function candidateRouteMap( options: FidelityCheckOptions, sources: Map< string, string > ): Map< string, string > {
	const mapped = new Map< string, string >();
	if ( ! options.candidateRoutes ) return mapped;
	if ( ! options.candidateUrl ) throw new Error( 'candidateRoutes requires candidateUrl' );
	const { origin } = new URL( candidateBase( options.candidateUrl ) );
	for ( const [ key, value ] of Object.entries( options.candidateRoutes ) ) {
		const route = canonicalRoutePath( key );
		if ( ! sources.has( route ) ) throw new Error( `candidateRoutes: route ${ key } was not captured` );
		if ( mapped.has( route ) ) throw new Error( `candidateRoutes: route ${ route } is mapped more than once` );
		const url = typeof value === 'string' ? URL.parse( value ) : null;
		if ( ! url || url.origin !== origin || url.username || url.password || url.hash ) {
			throw new Error( `candidateRoutes: ${ key } must map to an absolute URL on the candidate origin ${ origin } without credentials or fragment: ${ String( value ) }` );
		}
		mapped.set( route, url.href );
	}
	return mapped;
}

/** The substitutions that applied to the compared routes; absent when there were none. */
function recordedCandidateRoutes( mapped: Map< string, string >, routes: string[] ): Pick< FidelityReport, 'candidateRoutes' > {
	const applied = [ ...mapped ].filter( ( [ route ] ) => routes.includes( route ) );
	return applied.length ? { candidateRoutes: Object.fromEntries( applied ) } : {};
}

/** A score, told which route produced it. */
export type RouteScore = ViewportScore & { route: string; stage?: FidelityStage; state?: string; profile?: string };

export interface FidelityReport {
	/** Settled terminal HTTP image failures observed in the frozen source. */
	sourceBrokenImages?: Array<{ sourceUrl: string; profile?: string; viewport: number; state: string; url: string; status: number }>;
	stage?: FidelityStage;
	status?: 'proven' | 'failed' | 'unproven';
	pending?: Array<{ stage: FidelityStage; route: string; viewport: number; state: string; profile?: string; reason: string; affectedViewports?: number[];
		/** Only this evidence of the view is unmeasured; its score holds the rest. */
		evidence?: 'pixels' }>;
	coverage?: { required: number; measured: number; observedOutcomes?: number; unknowns: string[]; profiles?: Record<string, { required: number; measured: number; pending: number }> };
	/** Boundary proof is distinct from local document geometry/raster scores. */
	outcomes?: Array<{ sourceUrl: string; viewport: number; state: string; profile?: string; kind: 'external-redirect' }>;
	/** Authored portable runtime was verified during this comparison, not inferred from source scripts. */
	portableMotion?: { verified: boolean; routes: string[]; origin: 'authored' | 'learned' };
	cleanup?: { policy: CleanupPolicy; source: CleanupReport[] };
	/** Overlays dismissed per side before measuring. Evidence, never a gate. */
	overlays: OverlayRecord[];
	sourceUrl: string;
	websiteDir: string;
	widths: number[];
	profiles?: string[];
	/** Routes actually measured. */
	routes: string[];
	/** Compared source routes visited at a mapped candidate URL instead of `candidateUrl` + route. */
	candidateRoutes?: Record< string, string >;
	/** Routes the capture retained. */
	routesAvailable: number;
	/**
	 * Captured routes left out of source comparison because their capture-time
	 * cleanup is not proven (no evidence, a failure, or residual content), so a
	 * difference there could be leftover provider chrome rather than a copy defect.
	 */
	routesCleanupUnproven: string[];
	/** Offline checks over every route. */
	selfConsistency: SelfConsistencyReport;
	scores: RouteScore[];
	/** Independent live source/candidate behavior evidence. The HTML capture remains motion-incomplete. */
	motionEvidence?: MotionEvidence[];
	pass: boolean;
	failed: number;
	passed: number;
}

interface CaptureReceipt {
	sourceOutcomes?: ExternalBoundary[];
	discoveryDiagnostics?: Array< { code?: unknown; url?: unknown } >;
	cleanup?: { policy: CleanupPolicy; complete: boolean; evidencePath?: string };
	sourceInteractivity?: { schema: string; path: string; unreproduced_route_count: number };
	source?: { url?: string; platform?: string };
	websiteRoot?: string;
	routes?: Array< { url?: string; path?: string; documentSelection?: { kind: string }; accessGate?: unknown; responsiveVariants?: { reorderedLists?: ReorderedList[] } } >;
	duplicateRoutes?: Array< { url?: string; canonicalUrl?: string; path?: string } >;
	assets?: Array< { kind?: string; path?: string; source_urls?: string[] } >;
}

/**
 * The export saves images with equal bytes once, under one of their names.
 * Path in the copy → every normalized source name of that file, for the files
 * that have more than one.
 */
export function mergedImageNames( receipt: CaptureReceipt ): Map< string, string[] > {
	const websiteRoot = `${ ( receipt.websiteRoot ?? 'website' ).replace( /\\/g, '/' ).replace( /\/*$/, '' ) }/`;
	const merged = new Map< string, string[] >();
	for ( const asset of receipt.assets ?? [] ) {
		if ( asset?.kind !== 'image' || ! asset.path?.startsWith( websiteRoot ) ) continue;
		const names = [ ...new Set( ( asset.source_urls ?? [] ).map( normalizeImageKey ).filter( name => name && ! /^(?:data|blob):/.test( name ) ) ) ];
		if ( names.length > 1 ) merged.set( new URL( `/${ asset.path.slice( websiteRoot.length ) }`, 'http://copy.invalid' ).pathname, names );
	}
	return merged;
}

/**
 * One spelling for a route in the copy, so `/about`, `/about/`, and
 * `/about/index.html` are the same place. Extensions other than a directory
 * index are left alone, because `/feed.xml` is a file rather than a directory.
 */
/** Route in the copy → its file, relative to the website directory. */
export function routeFiles( receipt: CaptureReceipt ): Map< string, string > {
	const websiteRoot = ( receipt.websiteRoot ?? 'website' ).replace( /\\/g, '/' ).replace( /\/*$/, '' );
	const files = new Map< string, string >();
	for ( const route of receipt.routes ?? [] ) {
		if ( ! route?.url || ! route?.path ) continue;
		const path = route.path.replace( /\\/g, '/' );
		const relative =
			websiteRoot && path.startsWith( `${ websiteRoot }/` )
				? path.slice( websiteRoot.length + 1 )
				: path;
		files.set( canonicalRoutePath( `/${ relative.replace( /^\/*/, '' ) }` ), relative );
	}
	return files;
}

/** Filesystem-safe stem for a route, so per-route evidence cannot collide. */
export function evidenceSlug( route: string ): string {
	const slug = route.replace( /[^a-z0-9]+/gi, '-' ).replace( /^-|-$/g, '' );
	return slug || 'index';
}

export function canonicalRoutePath( route: string ): string {
	const path = route.replace( /\\/g, '/' ).replace( /^\/*/, '/' ).split( /[?#]/ )[ 0 ] ?? '/';
	if ( path === '/index.html' ) return '/';
	if ( path.endsWith( '/index.html' ) ) return path.slice( 0, -'index.html'.length );
	if ( /\.[a-z0-9]+$/i.test( path ) ) return path;
	return path.endsWith( '/' ) ? path : `${ path }/`;
}

/**
 * Route in the copy → the source URL it was captured from.
 *
 * Only the receipt knows this mapping. A source captured at a subpath serves
 * its entrypoint as the copy's `/`, so resolving a route against the source
 * origin asks the live site for a page that was never captured — and a live
 * site is entitled to answer that with a 404 the comparison then treats as
 * the source of truth.
 */
export function routeSourceMap( receipt: CaptureReceipt ): Map< string, string > {
	const websiteRoot = ( receipt.websiteRoot ?? 'website' ).replace( /\\/g, '/' ).replace( /\/*$/, '' );
	const map = new Map< string, string >();
	for ( const route of receipt.routes ?? [] ) {
		if ( ! route?.url || ! route?.path ) continue;
		const path = route.path.replace( /\\/g, '/' );
		const relative =
			websiteRoot && path.startsWith( `${ websiteRoot }/` )
				? path.slice( websiteRoot.length + 1 )
				: path;
		map.set( canonicalRoutePath( `/${ relative.replace( /^\/*/, '' ) }` ), route.url );
	}
	return map;
}

/** True when this exact URL was captured or the receipt proves it shares a
 * portable file with a retained canonical route. URL normalization alone is
 * deliberately insufficient: aliases must be explicit in duplicateRoutes. */
export function receiptCoversSourceUrl( receipt: CaptureReceipt, url: string ): boolean {
	if ( receipt.routes?.some( route => route.url === url && route.path ) ) return true;
	return ( receipt.duplicateRoutes ?? [] ).some( alias =>
		alias.url === url && !!alias.canonicalUrl && !!alias.path &&
		receipt.routes?.some( route => route.url === alias.canonicalUrl && route.path === alias.path )
	);
}

export function checkWidthsFor( sampled: number[] = DEFAULT_CAPTURE_WIDTHS_FOR_CHECK ): number[] {
	return DEFAULT_CHECK_WIDTHS.filter( ( width ) => ! sampled.includes( width ) );
}

/** Return a real network host requested by a local copy, or null for browser-local schemes. */
export function externalRequestHost( href: string, localOrigin: string | null ): string | null {
	if ( ! localOrigin || href.startsWith( 'data:' ) || href.startsWith( 'blob:' ) ) return null;
	try {
		const url = new URL( href );
		if ( url.origin === localOrigin || ! [ 'http:', 'https:', 'ws:', 'wss:' ].includes( url.protocol ) ) return null;
		return url.host || null;
	} catch {
		return null;
	}
}

/** Quiet window that proves an observed document settled before its settle budget. */
const OBSERVATION_QUIET_MS = 500;

export async function observePage(
	page: Page,
	url: string,
	viewport: number,
	settleMs: number,
	localOrigin: string | null,
	cleanup?: CleanupPolicy,
	onBaseline?: () => Promise<void>,
	/** Observe the already-cleaned capture session without navigation or interaction probes. */
	captureSession = false,
	/** Skip scroll probes for frozen baseline observations; drift observations keep them enabled. */
	skipScrollProbe = false,
	measurement: {
		runtimeEmoji?: RuntimeEmojiHooks;
		navigate?: boolean;
		visitCssEntrances?: 'source' | 'replay';
		/** Route checks shared by the comparison's pages. Absent, every link is requested. */
		routeChecks?: { checks: InternalRouteChecks; identity: string };
		/** Runs once the document is stable, before cleanup and overlay dismissal: where capture marks the initial pose. */
		onStable?: () => Promise<void>;
		/** Source names of the copy's merged image files; see {@link mergedImageNames}. */
		mergedImageNames?: ReadonlyMap<string, readonly string[]>;
	} = {}
): Promise< LayoutObservation > {
	const requests: Array<{ url: string; image: boolean }> = [];
	// A cross-origin <iframe> (a map or video embed) is the embedding page's
	// dependency only as a document: what that document loads is the
	// provider's own traffic, identical whichever page embeds it.
	const documentOrigin = ( () => { try { return new URL( url ).origin; } catch { return null; } } )();
	const embeddedFrames = new Set<string>();
	const onRequest = ( request: Request ): void => {
		let frame: Frame | null = null;
		try { frame = request.frame(); } catch { /* service-worker request: the page's own */ }
		if ( frame && frame !== page.mainFrame() ) {
			const frameUrl = request.isNavigationRequest() ? request.url() : frame.url();
			let frameOrigin: string | null = null;
			try { frameOrigin = new URL( frameUrl ).origin; } catch { /* about:blank, srcdoc */ }
			if ( frameOrigin && frameOrigin !== 'null' && frameOrigin !== documentOrigin ) {
				if ( ! request.isNavigationRequest() ) return;
				embeddedFrames.add( new URL( frameUrl ).host );
			}
		}
		requests.push( { url: request.url(), image: request.resourceType() === 'image' } );
	};
	page.on( 'request', onRequest );
	try {
		if ( measurement.navigate ?? ! captureSession ) {
			await page.addInitScript( observeViewportEntrances );
			const response = await page.goto( url, { waitUntil: 'domcontentloaded', timeout: 60_000 } );
			if ( response && ! response.ok() ) throw new Error( `Observation HTTP ${ response.status() }: ${ url }` );
			// Residue of the host serving this response, as capture removed it.
			if ( cleanup && ! localOrigin ) cleanup = cleanupPolicyForResponse( cleanup, response, await Promise.resolve().then( () => response?.text() ).catch( () => undefined ) ?? '' );
		} else {
			// A caller observing its own navigation should install this before load.
			// If it hasn't, still measure effects the document currently holds.
			await page.evaluate( observeViewportEntrances );
		}
		await waitForStable( page );
		await measurement.onStable?.();
		// settleMs bounds readiness rather than fixing a sleep: a document whose
		// DOM and finite animations are already quiet is observed immediately,
		// while a source still mutating keeps the full budget.
		if ( settleMs > 0 ) await settleDocument( page, 'observation', { quietMs: OBSERVATION_QUIET_MS, timeoutMs: settleMs, animations: true } );
		// A borrowed capture page is serialized later, so its markup stays as authored.
		if ( ! skipScrollProbe ) await settleSameFileDensities( page );
		if (cleanup) {
			reportReadinessPart( page, 'source-cleanup' );
			const report = await applySourceCleanup(page, cleanup);
			if (localOrigin && report.removed) throw new Error('Liberated artifact retains advertising or source attribution');
		}
		// Dismiss takeover modals and consent banners exactly as capture does
		// (screenshotter.ts), with the same primitive and in the same order:
		// before lazy-load, because a modal's scroll-lock defeats the
		// scroll-through, and again after, because scrolling is what triggers
		// exit-intent popups. Both sides of the comparison run this, so what
		// disappears is only what capture had already decided is not page
		// content — a section the copy actually lost is neither fixed nor
		// sticky, is never a dismissal target, and still fails.
		reportReadinessPart( page, 'overlays' );
		const dismissedOverlays = await dismissOverlays( page, { kinds: COMPARED_OVERLAY_KINDS } );
		// Baseline capture already completed its lazy-load sweep. Repeating it
		// while collecting frozen evidence can relatch scroll-driven page state;
		// candidate baseline observation likewise preserves the visitor's pose.
		// Drift observations keep the controlled sweep for lazy content/motion.
		const sweepInterruption = skipScrollProbe ? null : await triggerLazyLoad( page, false, { expandContent: !captureSession } );
		if ( measurement.visitCssEntrances ) reportReadinessPart( page, 'entrances' );
		if ( measurement.visitCssEntrances && await visitPendingCssEntrances( page, measurement.visitCssEntrances === 'replay' ) ) await restoreTopScrollState( page );
		reportReadinessPart( page, 'overlays' );
		dismissedOverlays.push( ...( await dismissOverlays( page, { kinds: COMPARED_OVERLAY_KINDS } ) ) );
		// Capture serializes runtime emoji replacements as text. Measure the same
		// canonical DOM here or a faithful emoji runtime loses textChars and
		// gains an external host solely by restoring the source's emoji images.
		// Only the source declaration authorizes canonicalization. A candidate
		// cannot exempt its own network traffic by declaring runtime support.
		const emojiUrls = new Set<string>();
		if ( measurement.runtimeEmoji ) {
			for ( const url of await measurement.runtimeEmoji.replacementImageUrls( page ) ) emojiUrls.add( url );
			await measurement.runtimeEmoji.restore( page );
		}
		// The sweep owes the top pose back. Image and text geometry are
		// viewport-relative, so a page still parked where an interrupted sweep
		// left it would be scored as every image having moved.
		if ( ! skipScrollProbe ) {
			let pose = await page.evaluate( lazyLoadScrollPose );
			// A page can scroll itself once, late (a member page brings its panel
			// into view when it mounts). Only one that keeps doing so is refused.
			if ( pose.x || pose.y || pose.innerY ) {
				await restoreTopScrollState( page );
				pose = await page.evaluate( lazyLoadScrollPose );
			}
			if ( pose.x || pose.y || pose.innerY ) throw new Error( `Observation pose unproven: lazy-load sweep left the document scrolled to (${ pose.x }, ${ pose.y }), inner scroller at ${ pose.innerY }${ sweepInterruption ? ` after it was interrupted: ${ sweepInterruption }` : '' }` );
		}
		if ( onBaseline ) {
			// Baseline consumers can scroll (e.g. fragment probes). Own their
			// restore here, after proving the sweep, and before measuring geometry.
			try {
				await onBaseline();
			} finally {
				const pose = await page.evaluate( lazyLoadScrollPose );
				if ( pose.x || pose.y || pose.innerY ) await restoreTopScrollState( page );
			}
			if ( ! skipScrollProbe ) {
				const pose = await page.evaluate( lazyLoadScrollPose );
				if ( pose.x || pose.y || pose.innerY ) throw new Error( `Observation pose unproven: baseline callback left the document scrolled to (${ pose.x }, ${ pose.y }), inner scroller at ${ pose.innerY }` );
			}
		}
		const clickUnresolved = ! localOrigin && ! captureSession;
		// The page reports facts; every decision over them is made here.
		const decisions = decidePageFacts( await page.evaluate( collectPageFacts, { skipScrollProbe } ) );
		const imageRequests = imageHashRequests( decisions.images );
		const imageHashes = imageRequests.length ? await page.evaluate( hashImageSources, imageRequests ) : [];
		// Every request passes through this process when the page is routed, so a
		// busy moment here can time out all of a page's reads at once. It is over
		// by the time the page answers: read those once more.
		const unread = imageRequests.filter( ( _request, index ) => imageHashes[ index ]?.unread );
		if ( unread.length ) {
			const reread = await page.evaluate( hashImageSources, unread );
			unread.forEach( ( request, index ) => { imageHashes[ imageRequests.indexOf( request ) ] = reread[ index ]!; } );
		}
		const fragments = clickUnresolved ? unresolvedFragments( decisions.hashTargets ) : [];
		const clicked = fragments.length ? await page.evaluate( followFragments, { fragments, maxClicks: MAX_FRAGMENT_CLICKS } ) : [];
		const measured = completeMeasurement( decisions, { sources: imageRequests.map( request => request.src ), hashes: imageHashes }, clicked, await page.evaluate( collectDocumentFacts ) );
		// The in-page scroll and fragment probes park the document back at its
		// pose with a bare scrollTo: no settle, and a throttled or debounced
		// scroll handler may still hold its scrolled state (a sticky header in
		// its scrolled look). Restore the rest pose the same way the sweep does,
		// so anything rendered after observation — the frozen screenshot, the
		// dialog probes — sees the document as a visitor at the top does.
		if ( ! skipScrollProbe || clickUnresolved ) await restoreTopScrollState( page );

		const internalRoutes: InternalRouteOutcome[] = [];
		if ( localOrigin ) {
			for ( const path of measured.internalPaths.slice( 0, MAX_ROUTE_CHECKS ) ) {
				const check = () => checkInternalRoute( page.request, localOrigin, path );
				const shared = measurement.routeChecks;
				internalRoutes.push( await ( shared ? shared.checks.check( `${ shared.identity } ${ localOrigin }`, path, check ) : check() ) );
			}
		}

		const dialogs = captureSession ? [] : await probeDialogs( page );

		return {
			viewport,
			title: measured.title,
			textChars: measured.textChars,
			drawnTextChars: decisions.drawnTextChars,
			widestImage: measured.widestImage,
			layoutWidestImage: decisions.layoutWidestImage,
			images: observedImages( measured.images, measurement.mergedImageNames ),
			socialIcons: decisions.socialIcons,
			menuButtons: decisions.menuButtons,
			backgrounds: measured.backgrounds,
			typography: measured.typography,
			animations: measured.animations,
			responsiveAnimations: measured.responsiveAnimations,
			entranceTransitions: measured.entranceTransitions,
			entranceLosses: measured.entranceLosses,
			entranceUnrevealed: measured.entranceUnrevealed,
			docWidth: measured.docWidth,
			docHeight: measured.docHeight,
			quirks: measured.quirks,
			overflow: measured.overflow,
			externalHosts: [ ...new Set( requests.filter( request => ! ( request.image && emojiUrls.has( request.url ) ) )
				.map( request => externalRequestHost( request.url, localOrigin ) ).filter( ( host ): host is string => host !== null ) ) ].sort(),
			embeddedFrames: [ ...embeddedFrames ].sort(),
			hashTargets: measured.hashTargets,
			tabPanels: measured.tabPanels,
			internalRoutes,
			dialogs,
			dismissedOverlays,
		};
	} finally {
		page.off( 'request', onRequest );
	}
}

/**
 * Routes whose capture-time cleanup is not proven by the per-page evidence the
 * capture recorded. The receipt's `complete` flag is their conjunction, so the
 * routes behind a `false` are found by reading the evidence itself. Evidence
 * that cannot be read proves nothing, so every route counts as unproven.
 */
function cleanupUnprovenRoutes( receipt: CaptureReceipt, captureDir: string, sources: Map< string, string > ): Set< string > {
	const all = new Set( sources.keys() );
	const cleanup = receipt.cleanup;
	if ( ! cleanup ) return new Set();
	let pages: Array< { url?: string; policy?: unknown; reports?: Array< { failures?: unknown[]; residual?: number } > } >;
	try {
		pages = JSON.parse( readFileSync( join( captureDir, cleanup.evidencePath ?? 'cleanup-evidence.json' ), 'utf8' ) ).pages;
		if ( ! Array.isArray( pages ) ) return all;
	} catch {
		return all;
	}
	const policy = JSON.stringify( cleanup.policy );
	const proven = new Set(
		pages
			.filter( ( page ) => JSON.stringify( page.policy ) === policy && page.reports?.length &&
				page.reports.every( ( report ) => ( report.failures?.length ?? 0 ) === 0 && ( report.residual ?? 0 ) === 0 ) )
			.map( ( page ) => normalizedUrl( page.url ?? '' ) )
	);
	return new Set( [ ...sources ].filter( ( [ , url ] ) => ! proven.has( normalizedUrl( url ) ) ).map( ( [ route ] ) => route ) );
}

function normalizedUrl( value: string ): string {
	try {
		const url = new URL( value );
		return `${ url.origin }${ url.pathname.replace( /\/+$/, '' ) || '/' }${ url.search }`;
	} catch {
		return value;
	}
}

async function verifyCapturedRouteTabs(
	page: Page,
	localHref: string,
	width: number,
	observations: CapturedRouteNavigation[],
	sources: Map< string, string >,
	candidateRoutes: Map< string, string >
): Promise< string[] > {
	await ensurePageHelpers(page);
	const sourceRoutes = new Map( [ ...sources ].map( ( [ route, url ] ) => [ normalizedUrl( url ), route ] ) );
	const tabs = new Map< string, { route: string; siblings: string[] } >();
	for ( const observation of observations ) {
		const route = sourceRoutes.get( normalizedUrl( observation.url ) );
		if ( route && observation.siblings.length >= 2 && ! tabs.has( observation.label ) )
			tabs.set( observation.label, { route, siblings: observation.siblings } );
	}
	if ( ! tabs.size ) return [];
	const failures: string[] = [];
	const origin = new URL( localHref ).origin;
	await setObservationViewport( page, { width, height: 900 } );
	for ( const [ label, target ] of [ ...tabs ].slice( 0, 4 ) ) {
		await page.goto( localHref );
		// Editable-block destination conversions nest each observed tab inside
		// arbitrary wrappers and may split it into an icon link plus a
		// paragraph-wrapped labeled link, so direct anchor/button siblings no
		// longer exist. The group is identified by the labels the source was
		// observed to show — every one of them must still be present among the
		// navigation's bounded descendants — and the verified link is the
		// visible labeled one, wherever the conversion nested it.
		const matched = await page.evaluate( `(() => {
			const { label, siblings } = ${ JSON.stringify( { label, siblings: target.siblings } ) };
			function name(element) { return (element.getAttribute('aria-label') || element.textContent || '').replace(/\\s+/g, ' ').trim(); }
			// The same rule a real click applies: a display:contents anchor
			// generates no box of its own, so it is visible when a child
			// element or text node paints in its place (WordPress import
			// lowering wraps each bottom-tab label as a > mark this way).
			// Children of a display:none or visibility:hidden link never
			// paint, so hidden links stay rejected.

			for ( const nav of Array.from(document.querySelectorAll('nav,[role="navigation"]')).slice(0, 4) ) {
				const members = Array.from(nav.querySelectorAll('a,button')).slice(0, 64);
				const names = members.map(name);
				if (!siblings.every(sibling => names.includes(sibling))) continue;
				const link = members.find(member => member.tagName === 'A' && member.hasAttribute('href') && name(member) === label && window.__dlaPage.visible(member, { displayContents: true }));
				if (!link) continue;
				link.setAttribute('data-blocks-engine-capture-check-route-tab', '');
				return link.href;
			}
			return null;
		})()` ) as string | null;
		if ( matched === null ) {
			failures.push( `route tab ${ label } @ ${ width }px missing native link` );
			continue;
		}
		// Destination checking: the matched link must point at the copy's own
		// file for the route the source click produced, before any click.
		let destination: URL;
		try {
			destination = new URL( matched );
		} catch {
			failures.push( `route tab ${ label } @ ${ width }px links to ${ matched }, expected ${ target.route }` );
			continue;
		}
		// A mapped route lives at its candidate URL, whose query can be its identity.
		const mapped = candidateRoutes.get( target.route );
		const expected = mapped ? normalizedUrl( mapped ) : target.route;
		const reached = ( url: URL ): string => mapped ? normalizedUrl( url.href ) : canonicalRoutePath( url.pathname );
		const linkedRoute = destination.origin === origin ? reached( destination ) : destination.href;
		if ( linkedRoute !== expected ) {
			failures.push( `route tab ${ label } @ ${ width }px links to ${ linkedRoute }, expected ${ expected }` );
			continue;
		}
		try {
			await page.locator( '[data-blocks-engine-capture-check-route-tab]' ).click( { timeout: 2_000 } );
			if ( reached( new URL( page.url() ) ) !== expected )
				failures.push( `route tab ${ label } @ ${ width }px landed on ${ new URL( page.url() ).pathname }, expected ${ expected }` );
		} catch {
			failures.push( `route tab ${ label } @ ${ width }px click blocked` );
		}
	}
	return failures;
}

export async function checkFidelity( options: FidelityCheckOptions ): Promise< FidelityReport > {
	const stage = options.stage ?? ( options.candidateUrl ? 'materialization' : 'capture' );
	if ( options.profiles && ( ! options.profiles.length || options.profiles.some( profile => ! /^[a-z][a-z0-9-]*$/.test( profile ) ) ) ) throw new Error( 'profiles requires valid source document identities' );
	if ( stage === 'drift' && options.profiles ) throw new Error( 'Named source profile replay requires frozen evidence' );
	if ( ! [ 'capture', 'materialization', 'drift' ].includes( stage ) ) throw new Error( 'Unknown fidelity stage' );
	if ( options.sourceObservations && stage !== 'materialization' ) throw new Error( 'sourceObservations requires a materialization comparison (candidateUrl)' );
	if ( stage !== 'drift' ) return checkFrozenFidelity( options, stage );
	const log = options.log ?? ( () => {} );
	const { runDir, websiteDir, receiptPath } = resolveLiberatedRun( options.directory );
	const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) ) as CaptureReceipt;
	const motionPages = receipt.sourceInteractivity?.schema === SOURCE_INTERACTIVITY_SCHEMA
		&& receipt.sourceInteractivity.path === 'source-interactivity.json'
		? JSON.parse( readFileSync( join( runDir, receipt.sourceInteractivity.path ), 'utf8' ) ) as { pages?: Array< { url: string; status: string; signals: string[] } > }
		: undefined;
	const unreproducedMotion = new Map( ( motionPages?.pages ?? [] )
		.filter( ( page ) => page.status === 'unreproduced' )
		.map( ( page ) => [ page.url, page.signals ] ) );
	if (receipt.cleanup) validateCleanupPolicy(receipt.cleanup.policy);
	const cleanupReports: CleanupReport[] = [];
	const sourceUrl = receipt.source?.url;
	if ( ! sourceUrl ) throw new Error( `capture-receipt.json has no source.url: ${ receiptPath }` );

	const widths = options.widths ?? checkWidthsFor();
	const settleMs = options.settleMs ?? 4000;

	const sources = routeSourceMap( receipt );
	const interactionPath = join( runDir, 'interaction-states.json' );
	const interactionReport = resolveInteractionComponents( existsSync( interactionPath )
		? JSON.parse( readFileSync( interactionPath, 'utf8' ) ) as { pages?: Array<ComponentPage & { routeNavigation?: CapturedRouteNavigation[] }> }
		: {} );
	for ( const diagnostic of interactionReport.diagnostics ) log( `[compare] ${ JSON.stringify( diagnostic ) }` );
	const observedRoutes = interactionReport.pages.flatMap( page => page.routeNavigation ?? [] );
	if ( ! sources.has( '/' ) ) sources.set( '/', sourceUrl );
	const candidateRoutes = candidateRouteMap( options, sources );

	// One route whose cleanup could not be proven must not block comparing the
	// rest: set it aside, compare every route whose cleanup is proven, and
	// report the difference. Only a capture with no proven route is refused.
	const unproven = receipt.cleanup && ! receipt.cleanup.complete
		? cleanupUnprovenRoutes( receipt, runDir, sources )
		: new Set< string >();
	for ( const route of unproven ) sources.delete( route );
	if ( receipt.cleanup && ! receipt.cleanup.complete && sources.size === 0 ) {
		throw new Error( 'Capture cleanup was incomplete for every route; recapture before comparison' );
	}
	if ( unproven.size > 0 ) {
		log( `[compare] cleanup unproven for ${ unproven.size } route(s), excluded from source comparison: ${ [ ...unproven ].sort().join( ', ' ) }` );
	}

	// A provider-gated route was captured as a placeholder over the site shell
	// (see access-gate.ts). The live source only ever shows its login there, so
	// replaying it would report the placeholder itself as drift.
	const gatedUrls = new Set( ( receipt.routes ?? [] ).filter( ( route ) => route?.accessGate && route.url ).map( ( route ) => route.url! ) );
	const gated = [ ...sources ].filter( ( [ , url ] ) => gatedUrls.has( url ) ).map( ( [ route ] ) => route );
	for ( const route of gated ) sources.delete( route );
	if ( gated.length > 0 ) {
		log( `[compare] ${ gated.length } access-gated route(s) were captured as placeholders and are not compared against the live source: ${ gated.sort().join( ', ' ) }` );
	}

	const captured = [ ...sources.keys() ].sort( ( left, right ) =>
		left === '/' ? -1 : right === '/' ? 1 : left.localeCompare( right )
	);
	const requested = options.routes?.map( canonicalRoutePath );
	for ( const route of requested ?? [] ) {
		if ( sources.has( route ) ) continue;
		if ( gated.includes( route ) ) throw new Error( `Route ${ route } was captured as an access-gate placeholder; the live source cannot be compared` );
		throw new Error(
			`Route ${ route } was not captured. Captured routes: ${ captured.join( ', ' ) }`
		);
	}

	// Tier one: every route, offline. Anchors, internal links and stray remote
	// assets are pure functions of what is on disk, so there is no reason to
	// sample them.
	const selfConsistency = checkSelfConsistency( websiteDir, routeFiles( receipt ) );
	log(
		`[compare] self-consistency: ${ selfConsistency.routes } route(s), ${ selfConsistency.findings.length } finding(s)`
	);

	// Tier two: the live source, which costs a browser round trip per check, so
	// it runs on a bounded sample. The entrypoint always leads; the rest are
	// spread across the route list rather than taken in order, since ordered
	// selection on a blog spends the whole budget inside /blog/.
	const routes = requested ?? spreadSample( captured, options.sampleSize ?? BROWSER_ROUTE_SAMPLE );
	if ( ! requested && routes.length < captured.length ) {
		log( `[compare] source fidelity: sampling ${ routes.length } of ${ captured.length } route(s)` );
	}

	const candidate = options.candidateUrl === undefined ? null : candidateBase( options.candidateUrl );
	const portable = candidate || options.motionContract ? null : readPortableMotion( runDir, websiteDir );
	const motionContract = options.motionContract ?? portable?.contract;
	if ( motionContract ) {
		if ( ( ! candidate && ! portable ) || options.observe ) throw new Error( 'Motion contract requires a live --candidate browser comparison or a portable runtime receipt' );
		validateMotionContract( motionContract );
	}
	const browser = options.observe ? null : await launchChromium();
	let server: Awaited<ReturnType<typeof startStaticServer>> | null = null;
	try {
		server = options.observe || candidate ? null : await startStaticServer( websiteDir );
	} catch (error) {
		await browser?.close();
		throw error;
	}
	// Each sampled route owns one page, so routes compare concurrently without
	// sharing navigation, viewport or request listeners. Widths within a route
	// stay sequential on that page. An injected observer keeps one sequential lane.
	const routeConcurrency = options.observe ? 1 : DRIFT_ROUTE_CONCURRENCY;
	const observeFor = ( page: Page | null, cleanupSink: CleanupReport[] ): ObservePair => options.observe ?? (
		async ( sourceHref, localHref, viewport, sourceSettleMs = 0 ) => {
			if ( ! page ) throw new Error( 'browser page missing' );
			await setObservationViewport( page, { width: viewport, height: 900 } );
			let sourcePng: Buffer | undefined;
			let liberatedPng: Buffer | undefined;
			const source = await observePage( page, sourceHref, viewport, Math.max( settleMs, sourceSettleMs ), null, receipt.cleanup?.policy,
				options.screenshots ? async () => { await holdVideoFrames( page! ); sourcePng = await page!.screenshot(); } : undefined );
			const runtimeEmoji = declaredRuntimeEmoji( await page.evaluate( () => document.documentElement.getAttribute( 'data-blocks-engine-capture-runtime-emoji' ) ) );
			if (receipt.cleanup) {
				const report = await readSourceCleanup(page);
				cleanupSink.push(report);
				if (report.failures.length || report.residual) throw new Error('Comparison source cleanup incomplete');
			}
			// Leave the source before observing the copy in this same tab. Sources
			// send analytics beacons as they are left (beforeunload, in-flight
			// batches — Substack's /api/v1/firehose/batch); navigating straight to
			// the copy fires them after the copy's request listener is attached, so
			// a clean copy was reported as requesting the source's hosts.
			await page.goto( 'about:blank' ).catch( () => {} );
			if ( candidate ) {
				// Measure the candidate as a visitor sees it, then ask the cleanup
				// policy what it would still remove. Removing it first would hide
				// exactly what is being measured.
				const liberated = await observePage( page, localHref, viewport, settleMs, new URL( localHref ).origin, undefined,
					options.screenshots ? async () => { await holdVideoFrames( page! ); liberatedPng = await page!.screenshot(); } : undefined, false, false, { runtimeEmoji } );
				const candidateRetained = receipt.cleanup
					? ( await applySourceCleanup( page, receipt.cleanup.policy ) ).removed
					: 0;
				return { source, liberated, sourcePng, liberatedPng, candidateRetained };
			}
			const liberated = await observePage(
				page,
				localHref,
				viewport,
				settleMs,
				new URL( localHref ).origin,
				receipt.cleanup?.policy,
				options.screenshots ? async () => { await holdVideoFrames( page! ); liberatedPng = await page!.screenshot(); } : undefined,
				false, false, { runtimeEmoji }
			);
			if (receipt.cleanup) {
				const candidateCleanup = await readSourceCleanup(page);
				if (candidateCleanup.removed || candidateCleanup.failures.length || candidateCleanup.residual) {
					throw new Error('Liberated artifact retains advertising/source attribution or its cleanup audit failed');
				}
			}
			return { source, liberated, sourcePng, liberatedPng };
		} );

	const scores: RouteScore[] = [];
	const motionEvidence: MotionEvidence[] = [];
	const overlays: OverlayRecord[] = [];
	// Why the two sides can legitimately differ, recorded per side and per
	// viewport. A reader comparing a shorter copy to a longer source needs to
	// see whether a banner came off the source here, or nothing did.
	const recordOverlays = (
		sink: OverlayRecord[],
		route: string,
		viewport: number,
		sourceHref: string,
		localHref: string,
		pair: { source: LayoutObservation; liberated: LayoutObservation }
	): void => {
		for ( const [ side, url, observation ] of [
			[ 'source', sourceHref, pair.source ],
			[ 'copy', localHref, pair.liberated ],
		] as const ) {
			const dismissed = observation.dismissedOverlays ?? [];
			if ( dismissed.length ) sink.push( { route, viewport, side, url, dismissed } );
		}
	};
	let comparisonCompleted = false;
	// Per-route evidence buffers, merged in route order even when a route fails,
	// so partial-run evidence keeps every observation that completed.
	const perRoute = routes.map( () => ( { routeScores: [] as RouteScore[], routeOverlays: [] as OverlayRecord[], routeMotion: [] as MotionEvidence[], routeCleanup: [] as CleanupReport[] } ) );
	try {
		await mapPool( routes, routeConcurrency, async ( route, index ) => {
			const { routeScores, routeOverlays, routeMotion, routeCleanup } = perRoute[ index ];
			const page = browser ? await createSourcePage( browser, await sourceContextOptions( browser, sourceUrl ) ) : null;
			const observe = observeFor( page, routeCleanup );
			try {
			const sourceHref = sources.get( route )!;
			const localHref = candidateRoutes.get( route ) ?? `${ candidate ?? server?.url ?? 'http://liberated.invalid' }${ route }`;
			const signals = unreproducedMotion.get( sourceHref );
			const contract = signals && motionContract?.routes[ route ];
			if ( signals && contract && browser ) {
				for ( const width of motionContract!.widths ) {
					log( `[compare] ${ route } @ ${ width }px source/candidate motion` );
					routeMotion.push( await verifyCandidateMotion( browser, route, width, sourceHref, localHref, contract, signals ) );
				}
			}
			const candidateMotionVerified = !! signals && !! contract && [ 390, 768, 1440 ].every( ( width ) =>
				routeMotion.some( ( evidence ) => evidence.route === route && evidence.viewport === width && evidence.pass )
			);
			for ( const width of widths ) {
				log( `[compare] ${ route } @ ${ width }px` );
				const pair = await observe( sourceHref, localHref, width, contract ? contract.ready.sourceSettleMs : undefined );
				recordOverlays( routeOverlays, route, width, sourceHref, localHref, pair );
				const evidenceDir = join(
					runDir,
					'compare',
					evidenceSlug( route ),
					String( width )
				);
				// Every check, built-in and contributed, runs through the registry.
				const checked = await runFidelityChecks( {
					stage: 'drift',
					state: 'baseline',
					route,
					viewport: width,
					sourceUrl: sourceHref,
					candidateUrl: localHref,
					source: pair.source,
					candidate: pair.liberated,
					evidenceDir,
				} );
				if ( pair.candidateRetained ) {
					checked.failures.push( `candidate retains advertising or source attribution (${ pair.candidateRetained } removable)` );
				}
				if ( signals && ! candidateMotionVerified ) checked.failures.push( `source motion not reproduced by capture: ${ signals.join( ', ' ) }; candidate behavior unverified` );
				for ( const residual of portable?.unsupported?.[ route ] ?? [] ) checked.failures.push( `source behavior not translated${ residual.selector ? ` (${ residual.selector })` : '' }: ${ residual.reason }` );
				if ( candidateMotionVerified ) checked.notes.push( portable ? `raw source/capture motion unreproduced; ${ portable.origin ?? 'authored' } portable runtime independently verified at 390/768/1440px` : 'source/capture motion unreproduced; independent source/candidate interaction verified at 390/768/1440px' );
				const score: RouteScore = {
					stage: 'drift',
					state: 'baseline',
					route,
					viewport: width,
					pass: checked.failures.length === 0,
					failures: checked.failures,
					notes: checked.notes,
					source: pair.source,
					liberated: pair.liberated,
				};
				const dismissedSource = pair.source.dismissedOverlays ?? [];
				const dismissedCopy = pair.liberated.dismissedOverlays ?? [];
				if ( dismissedSource.length || dismissedCopy.length ) {
					score.notes.push(
						`overlays dismissed — source: ${
							overlayLabels( dismissedSource ).join( ', ' ) || 'none'
						}; copy: ${ overlayLabels( dismissedCopy ).join( ', ' ) || 'none' }`
					);
				}
				for ( const artifact of checked.artifacts ) score.notes.push( `evidence → ${ artifact }` );
				if ( pair.sourcePng && pair.liberatedPng ) {
					const evidence = writePixelEvidence( evidenceDir, pair.sourcePng, pair.liberatedPng );
					if ( 'score' in evidence ) {
						score.notes.push(
							`pixel ${ evidence.score.toFixed( 4 ) } (evidence, not a gate) → ${ evidence.diffPath }`
						);
					} else {
						score.notes.push( evidence.error );
					}
				}
				routeScores.push( score );
			}
			// The interactivity pass deliberately does not run the check registry.
			// It blanks every field except dialogs so that one narrow question can
			// be asked at a width the layout comparison does not cover, and handing
			// a contributed check a synthetic observation would invite it to draw
			// conclusions from values that were zeroed rather than measured.
			if ( ! widths.includes( 390 ) ) {
				log( `[compare] ${ route } @ 390px interactivity` );
				const pair = await observe( sourceHref, localHref, 390, contract ? contract.ready.sourceSettleMs : undefined );
				recordOverlays( routeOverlays, route, 390, sourceHref, localHref, pair );
				const dialogOnly = ( observation: LayoutObservation ): LayoutObservation => ( {
					...observation,
					title: 'x',
					textChars: 0,
					drawnTextChars: 0,
					widestImage: null,
					layoutWidestImage: null,
					images: [],
					overflow: false,
					docWidth: 390,
					externalHosts: [],
					hashTargets: [],
					internalRoutes: [],
				} );
				const score = {
					stage: 'drift' as const,
					state: 'dialogs',
					...scoreViewport( dialogOnly( pair.source ), dialogOnly( pair.liberated ) ),
					route,
				};
				if ( page && observedRoutes.length ) {
					// Route-tab evidence was observed on the source during capture. Verify
					// the visitor's real click on the portable counterpart, not just href.
					for ( const width of [ 390, 768 ] ) {
						const failures = await verifyCapturedRouteTabs( page, localHref, width, observedRoutes, sources, candidateRoutes );
						if ( failures.length ) {
							score.failures.push( ...failures );
							score.pass = false;
						}
						score.notes.push( `route tabs @ ${ width }px: ${ failures.length ? 'failed' : 'clicks verified' }` );
					}
				}
				if ( signals && ! candidateMotionVerified ) {
					score.failures.push( `source motion not reproduced by capture: ${ signals.join( ', ' ) }; candidate behavior unverified` );
					score.pass = false;
				}
				if ( candidateMotionVerified ) score.notes.push( portable ? `raw capture motion unreproduced; ${ portable.origin ?? 'authored' } portable runtime verified` : 'source/capture motion unreproduced; independent candidate interaction verified' );
				score.notes.push( 'interactivity' );
				routeScores.push( score );
			}
			} finally {
				await page?.close().catch( () => {} );
			}
		} );
		comparisonCompleted = true;
	} finally {
		// Merge in route order so reports and evidence stay deterministic.
		for ( const result of perRoute ) {
			scores.push( ...result.routeScores );
			overlays.push( ...result.routeOverlays );
			motionEvidence.push( ...result.routeMotion );
			cleanupReports.push( ...result.routeCleanup );
		}
		await browser?.close();
		await server?.close();
		const evidenceDir = join(runDir, 'compare');
		mkdirSync(evidenceDir, { recursive: true });
		if (receipt.cleanup) {
			writeFileSync(join(evidenceDir, 'cleanup-evidence.json'), JSON.stringify({ completed: comparisonCompleted, policy: receipt.cleanup.policy, source: cleanupReports }, null, 2));
		}
		// Written whether or not anything was dismissed: "we looked and the two
		// sides carried the same overlays" is the reading a zero-length list has
		// to support, and a missing file cannot say that.
		writeFileSync(
			join(evidenceDir, 'overlay-evidence.json'),
			JSON.stringify({ schema: COMPARE_OVERLAYS_SCHEMA, completed: comparisonCompleted, kinds: COMPARED_OVERLAY_KINDS, observations: overlays }, null, 2)
		);
		if ( motionContract ) writeFileSync( join( evidenceDir, 'candidate-motion-evidence.json' ),
			JSON.stringify( { schema: CANDIDATE_MOTION_SCHEMA, completed: comparisonCompleted, observations: motionEvidence }, null, 2 ) );
	}

	const summary = scoreReport( scores );
	if (receipt.cleanup) {
		const evidenceDir = join(runDir, 'compare');
		log(`[compare] cleanup: ${cleanupReports.reduce((total, report) => total + report.removed, 0)} source removals; evidence: ${join(evidenceDir, 'cleanup-evidence.json')}`);
	} else log('[compare] legacy capture: no cleanup policy was recorded; comparing the unnormalized source');
	const dismissedBySide = ( side: OverlayRecord[ 'side' ] ): number =>
		overlays.filter( ( record ) => record.side === side ).reduce( ( total, record ) => total + record.dismissed.length, 0 );
	log(
		`[compare] overlays: ${ dismissedBySide( 'source' ) } dismissed on the source, ${ dismissedBySide(
			'copy'
		) } on the copy; evidence: ${ join( runDir, 'compare', 'overlay-evidence.json' ) }`
	);
	summary.pass = summary.pass && selfConsistency.pass;
	return {
		stage: 'drift',
		sourceUrl,
		...(receipt.cleanup ? { cleanup: { policy: receipt.cleanup.policy, source: cleanupReports } } : {}),
		overlays,
		websiteDir,
		widths,
		routes,
		...recordedCandidateRoutes( candidateRoutes, routes ),
		routesAvailable: captured.length,
		routesCleanupUnproven: [ ...unproven ].sort(),
		selfConsistency,
		scores,
		...( motionContract ? { motionEvidence } : {} ),
		...( portable ? { portableMotion: { verified: motionEvidence.length > 0 && motionEvidence.every( ( evidence ) => evidence.pass ), routes: Object.keys( portable.routes ), origin: portable.origin ?? 'authored' } } : {} ),
		...summary,
	};
}

/** A capture exported with deferReference freezes its declared reference cells before its first comparison. */
async function finishDeferredReference( directory: string, log?: ( message: string ) => void ): Promise< void > {
	const statePath = join( directory, 'reference-stage.json' );
	if ( ! existsSync( statePath ) || ( JSON.parse( readFileSync( statePath, 'utf8' ) ) as { status?: string } ).status !== 'pending' ) return;
	log?.( '[compare] freezing deferred reference cells' );
	const { runReferenceStage } = await import( './reference-stage.js' );
	await runReferenceStage( directory );
}

/** Frozen stages share the live observer and registered scoring path; no source browser is created. */
async function checkFrozenFidelity( options: FidelityCheckOptions, stage: 'capture' | 'materialization' ): Promise<FidelityReport> {
	const concurrency = options.concurrency ?? 3;
	if ( ! Number.isInteger( concurrency ) || concurrency < 1 || concurrency > 4 ) throw new Error( 'Frozen comparison concurrency must be an integer from 1 to 4' );
	if ( options.observe || options.motionContract ) throw new Error( 'Frozen comparison requires real browser baseline evidence; observe/motionContract are drift-only' );
	if ( options.sampleSize !== undefined ) throw new Error( 'sampleSize is drift-only; select explicit routes for bounded frozen comparison' );
	if ( stage === 'materialization' && ! options.candidateUrl ) throw new Error( 'Materialization stage requires candidateUrl' );
	if ( stage === 'capture' && options.candidateUrl ) throw new Error( 'candidateUrl requires materialization or drift stage' );
	const { runDir: directory, websiteDir, receiptPath } = resolveLiberatedRun( options.directory );
	await finishDeferredReference( directory, options.log );
	const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) ) as CaptureReceipt;
	const sources = routeSourceMap( receipt );
	const candidateRoutes = candidateRouteMap( options, sources );
	// The source adapter names the components pixel regions are attributed to.
	const regionLabel = findAdapter( receipt.source?.platform ?? '' )?.liberation?.regionLabel;
	const mergedNames = mergedImageNames( receipt );
	let widths = options.widths ?? [ ...REFERENCE_WIDTHS ];
	const states = options.states ?? [ 'baseline' ];
	const selfConsistency = checkSelfConsistency( websiteDir, routeFiles( receipt ) );
	const scores: RouteScore[] = [];
	const pending: NonNullable<FidelityReport['pending']> = [];
	const blockedEntranceCells: Array<{ profile?: string }> = [];
	const outcomes: NonNullable<FidelityReport['outcomes']> = [];
	let manifest: FidelityReference | undefined;
	let invalid: string | undefined;
	try {
		manifest = JSON.parse( readFileSync( join( directory, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		if ( manifest.schema !== FIDELITY_REFERENCE_SCHEMA || manifest.sourceUrl !== receipt.source?.url || ! manifest.captureId ) throw new Error( 'Invalid reference schema or source identity' );
		if ( manifest.scope.cells ) {
			const keys = new Set<string>();
			for ( const cell of manifest.scope.cells ) {
				const key = JSON.stringify( [ cell.sourceUrl, cell.profile, cell.viewport, cell.state ] );
				if ( keys.has( key ) || ! /^[a-z][a-z0-9-]*$/.test( cell.profile ) || ! Number.isInteger( cell.viewport ) || cell.viewport <= 0 ) throw new Error( 'Invalid or duplicate reference profile cell' );
				keys.add( key );
			}
		}
		if ( manifest.receipt.path !== 'capture-receipt.json' ) throw new Error( 'Invalid reference receipt identity' );
		readReferenceArtifact( directory, manifest.receipt );
		if ( stage === 'materialization' ) {
			if ( ! manifest.capture.length ) throw new Error( 'Portable capture hashes missing' );
			for ( const artifact of manifest.capture ) readReferenceArtifact( directory, artifact );
		}
	} catch ( error ) { invalid = `Frozen reference unproven: ${ String( error ) }`; }
	if ( ! options.widths && manifest?.scope.cells ) widths = manifest.scope.widths;
	// Declared cells decide the default comparison scope. A capture that bounded
	// its reference sample freezes evidence for a subset of routes: the default
	// compares only routes that have frozen evidence and names the rest as
	// uncompared scope, instead of failing them for evidence the caller chose
	// not to freeze. Explicit routes keep the loud out-of-scope failure, and
	// manifests without declared cells keep comparing every retained route.
	const requestedRoutes = options.routes?.map( canonicalRoutePath );
	const declaredSources = manifest?.scope.cells ? new Set( manifest.scope.cells.map( cell => cell.sourceUrl ) ) : undefined;
	const routes = requestedRoutes ?? ( declaredSources ? [ ...sources.keys() ].filter( route => declaredSources.has( sources.get( route )! ) ) : [ ...sources.keys() ] );
	const required: Array<{ route: string; viewport: number; state: string; profile?: string }> = [];
	for ( const route of routes ) {
		const declared = manifest?.scope.cells?.filter( cell => cell.sourceUrl === sources.get( route ) );
		if ( declared ) {
			for ( const cell of declared ) {
				if ( ! widths.includes( cell.viewport ) || ! states.includes( cell.state ) || options.profiles && ! options.profiles.includes( cell.profile ) ) continue;
				required.push( { route, viewport: cell.viewport, state: cell.state, profile: cell.profile } );
			}
			// Explicit caller requirements outside declared cells stay pending.
			for ( const viewport of widths ) for ( const state of states ) {
				const profiles = options.profiles ?? [ undefined ];
				for ( const profile of profiles ) {
					if ( required.some( cell => cell.route === route && cell.viewport === viewport && cell.state === state && ( profile === undefined || cell.profile === profile ) ) ) continue;
					if ( ! options.widths && ! options.profiles && state === 'baseline' && declared.length ) continue;
					if ( ! options.widths && profile !== undefined && declared.some( cell => cell.profile === profile && cell.state === state ) ) continue;
					required.push( { route, viewport, state, ...( profile ? { profile } : {} ) } );
				}
			}
		} else for ( const viewport of widths ) for ( const state of states ) for ( const profile of options.profiles ?? [ undefined ] ) required.push( { route, viewport, state, ...( profile ? { profile } : {} ) } );
	}
	const unknowns = manifest?.scope?.unknowns ?? [ 'Capture has no valid frozen source evidence.' ];
	// A bounded reference sample leaves unreferenced routes explicitly unknown
	// in the report: not failures, not silent passes.
	if ( declaredSources && ! requestedRoutes ) {
		const uncompared = [ ...sources.keys() ].filter( route => ! declaredSources.has( sources.get( route )! ) );
		if ( uncompared.length ) unknowns.push( `${ uncompared.length } of ${ sources.size } captured routes are not compared: no frozen reference evidence because the caller bounded the reference sample (${ uncompared.join( ', ' ) })` );
	}
	// Discovery failures cannot disappear simply because no portable route was written.
	let missingRequired = 0;
	const omitted = new Set( invalid ? [] : platformOmittedRoutes( receipt.discoveryDiagnostics ).map( sourceRouteKey ) );
	for ( const url of options.routes ? [] : manifest?.scope?.sourceUrls ?? [] ) {
		if ( [ ...sources.values() ].includes( url ) || receiptCoversSourceUrl( receipt, url ) || omitted.has( sourceRouteKey( url ) ) ) continue;
		// A bounded reference sample deliberately leaves unsampled source URLs
		// without frozen evidence; they are uncompared scope, not unproven failures.
		if ( manifest?.scope.referenceSample !== undefined && ! manifest.scope.cells?.some( cell => cell.sourceUrl === url ) ) continue;
		const declared = manifest?.scope.cells?.filter( cell => cell.sourceUrl === url && widths.includes( cell.viewport ) && states.includes( cell.state ) && ( ! options.profiles || options.profiles.includes( cell.profile ) ) );
		const missingCells: Array<{ viewport: number; state: string; profile?: string }> = declared?.length
			? declared.map( cell => ( { viewport: cell.viewport, state: cell.state, profile: cell.profile } ) )
			: widths.flatMap( viewport => states.flatMap( state => ( options.profiles ?? [ undefined ] ).map( profile => ( { viewport, state, ...( profile ? { profile } : {} ) } ) ) ) );
		// One capture profile observes each initial document; legacy width-only
		// evidence used the desktop and mobile capture devices.
		const outcomeProfiles = new Set( manifest?.scope.cells?.filter( cell => cell.sourceUrl === url ).map( cell => cell.profile ) );
		for ( const { viewport, state, profile } of missingCells ) {
			missingRequired++;
			try {
				if (invalid) throw new Error(invalid);
				const captured = (receipt.sourceOutcomes ?? []).filter(outcome => outcome.requestedUrl === url);
				if (!captured.length) throw new Error('Declared source route has no portable capture or frozen boundary');
				if (state !== 'baseline' || !manifest!.scope.states.includes(state) || !manifest!.scope.widths.includes(viewport)) throw new Error('Required outcome viewport/state is outside frozen scope');
				for (const boundary of captured) validateExternalBoundary(boundary, readReferenceArtifact(directory, boundary.evidence));
				const deviceCount = outcomeProfiles.size || 2;
				if (new Set(captured.map(boundaryIdentity)).size !== 1 || captured.length !== deviceCount || new Set(captured.map(boundary => JSON.stringify(boundary.browserProfile))).size !== deviceCount) throw new Error('Captured external boundaries disagree or have incomplete device coverage');
				const entries = manifest!.entries.filter(entry => entry.sourceUrl === url && entry.viewport === viewport && entry.state === state && (!profile || (entry.profile ?? entry.device) === profile));
				if (entries.length !== 1 || !entries[0]!.outcome || !entries[0]!.readiness.ready || entries[0]!.readiness.reasons.length) throw new Error('Source boundary observation missing, ambiguous or unready');
				const entry = entries[0]!;
				validateExternalBoundary(entry.outcome!, readReferenceArtifact(directory, entry.outcome!.evidence));
				const deviceBoundary = captured.find(boundary => JSON.stringify(boundary.browserProfile) === JSON.stringify(entry.outcome!.browserProfile));
				if (entry.outcome!.viewport !== viewport || entry.outcome!.requestedUrl !== url || boundaryIdentity(entry.outcome!) !== boundaryIdentity(captured[0]!) ||
					!deviceBoundary || JSON.stringify(entry.browserProfile) !== JSON.stringify(entry.outcome!.browserProfile) || entry.route || entry.observation || entry.screenshot || entry.document) throw new Error('Frozen external boundary identity mismatch');
				outcomes.push({sourceUrl: url, viewport, state, ...(profile ? {profile} : {}), kind: 'external-redirect'});
			} catch (error) { pending.push({stage, route: url, viewport, state, ...(profile ? {profile} : {}), reason: String(error)}); }
		}
	}
	let server: Awaited<ReturnType<typeof startStaticServer>> | undefined;
	let browser: Awaited<ReturnType<typeof import('playwright')['chromium']['launch']>> | undefined;
	// Cache the promise before yielding: parallel cells must not launch competing
	// servers/browsers. Keep startup lazy so wholly unproven scope needs neither.
	let resources: Promise<void> | undefined;
	let observations: SourceObservations | undefined;
	const routeChecks = new InternalRouteChecks();
	const startResources = () => resources ??= ( async () => {
		server = await startStaticServer( websiteDir );
		browser = await launchChromium();
		if ( options.sourceObservations ) observations = await openSourceObservations( options.sourceObservations, { websiteDir, serverUrl: server.url, browserVersion: browser.version(), log: options.log } );
	} )();
	// Keep legacy evidence paths, including their last-writer semantics. Duplicate
	// caller selections or slug aliases are not independent evidence writers.
	const evidenceKeys = required.map( cell => JSON.stringify( [ evidenceSlug( cell.route ), cell.profile ? evidenceSlug( cell.profile ) : null, cell.viewport, cell.state ] ) );
	const poolSize = new Set( evidenceKeys ).size === evidenceKeys.length ? concurrency : 1;
	try {
		const checkCell = async ( cell: typeof required[number] ) => {
			const { route, viewport, state, profile } = cell;
			const attribution = { stage, ...cell };
			let score: RouteScore | undefined;
			try {
				options.log?.( `[compare] ${ stage } ${ route } ${ profile ?? '' } @ ${ viewport }px ${ state }` );
				if ( invalid ) throw new Error( invalid );
				if ( ! manifest || ! sources.has( route ) ) throw new Error( 'Required route was not captured' );
				// An explicitly requested route outside the frozen reference sample
				// fails loudly rather than degrading to a generic missing-observation.
				if ( manifest.scope.cells && ! manifest.scope.cells.some( cell => cell.sourceUrl === sources.get( route ) ) ) throw new Error( `Requested route ${ route } has no frozen reference evidence; the capture bounded its reference sample` );
				if ( state !== 'baseline' || ! manifest.scope.states.includes( state ) || ! manifest.scope.widths.includes( viewport ) ) throw new Error( 'Required viewport/state is outside frozen scope' );
				const entries = manifest.entries.filter( entry => entry.route === route && entry.sourceUrl === sources.get( route ) && entry.viewport === viewport && entry.state === state && ( profile === undefined || ( entry.profile ?? entry.device ) === profile ) );
				if ( entries.length !== 1 ) throw new Error( 'Source observation missing or ambiguous' );
				const frozen = readFrozenObservation( directory, entries[0]! );
				// Validate all source evidence even for materialization: stale evidence cannot certify a chain.
				await startResources();
				const entry = entries[ 0 ]!;
				if ( typeof entry.browserProfile?.isMobile !== 'boolean' || typeof entry.browserProfile?.hasTouch !== 'boolean' ) throw new Error( 'Source browser profile unproven' );
				const contextOptions = {
					...replayBrowserIdentity( entry.context ?? {} ),
					viewport: { width: viewport, height: entry.viewportHeight },
					deviceScaleFactor: entry.deviceScaleFactor ?? 1,
					...( entry.userAgent ? { userAgent: entry.userAgent } : {} ),
					isMobile: entry.browserProfile.isMobile,
					hasTouch: entry.browserProfile.hasTouch,
					serviceWorkers: 'block' as const,
				};
				const openPage = async (): Promise<Page> => {
					const page = await browser!.newPage( contextOptions );
					try {
						await page.addInitScript( observeViewportEntrances );
						await page.addInitScript( observeMotionHold );
						// Portable replay cannot reach the origin, including redirects and media requests.
						await page.context().route( '**/*', async request => {
							const origin = new URL( request.request().url() ).origin;
							if ( origin === new URL( server!.url ).origin || ( stage === 'materialization' && origin !== new URL( manifest!.sourceUrl ).origin ) ) await request.continue();
							else await request.abort();
						} );
						return page;
					} catch ( error ) { await page.context().close(); throw error; }
				};
				const page = await openPage();
				try {
					const local = `${ server!.url }${ route }`;
					const candidate = stage === 'materialization' ? candidateRoutes.get( route ) ?? `${ candidateBase( options.candidateUrl! ) }${ route }` : local;
					let source = frozen.observation;
					// An older client could freeze a tall page with tiles missing. Its
					// pixels prove nothing about the copy; everything else it froze does.
					const unpainted = frozen.fullPagePng && entry.fullPageReduction === undefined && mayBePartlyUnpainted( frozen.fullPagePng, entry.deviceScaleFactor ?? 1 );
					const sourceFullPage = unpainted ? undefined : frozen.fullPagePng;
					const sourcePng = sourceFullPage ?? frozen.png;
					const deviceSelected = receipt.routes?.some( row => row.url === sources.get( route ) && row.documentSelection?.kind === 'device' );
					const sourceDocument = cheerio.load( readReferenceArtifact( directory, entry.document! ).toString() );
					// The captured website owns runtime authorization (the importer reads
					// this same declaration). Legacy frozen references are raw source HTML
					// and need not carry it; neither they nor the candidate may authorize it.
					const capturedPath = routeFiles( receipt ).get( route );
					if ( ! capturedPath ) throw new Error( 'Captured route document missing' );
					// Read the route itself, not its includes: authorization lives on <html>.
					const capturedDocument = cheerio.load( readFileSync( resolve( websiteDir, capturedPath ), 'utf8' ) );
					const runtimeEmoji = declaredRuntimeEmoji( capturedDocument( 'html' ).attr( 'data-blocks-engine-capture-runtime-emoji' ) );
					let sourceViewport = entry.viewportMeta ?? sourceDocument?.( 'meta[name="viewport"]' ).attr( 'content' );
					const readViewport = ( target = page ) => target.evaluate( () => document.querySelector( 'meta[name="viewport"]' )?.getAttribute( 'content' ) ?? undefined );
					const settleMs = options.settleMs ?? 800;
					const excludedMotion = ( entry.readiness.diagnostics ?? [] ).filter( diagnostic => diagnostic.startsWith( 'source perpetual motion excluded: ' ) ).map( diagnostic => diagnostic.slice( 'source perpetual motion excluded: '.length ) );
					const measure = async ( url: string, target = page, onBaseline?: () => Promise<void> ): Promise<LayoutObservation> => {
						return observePage( target, url, viewport, settleMs, new URL( url ).origin, undefined, onBaseline, true, false, { runtimeEmoji, navigate: true, visitCssEntrances: 'replay', routeChecks: { checks: routeChecks, identity: JSON.stringify( [ entry.context, entry.userAgent, entry.browserProfile ] ) }, ...( stage === 'capture' ? { mergedImageNames: mergedNames } : {} ) } );
					};
					const refusals = refusedImages( entry.readiness.sourceBrokenImages, receipt.assets, receipt.websiteRoot );
					const reordered = receipt.routes?.find( row => row.url === sources.get( route ) )?.responsiveVariants?.reorderedLists?.filter( list => viewport <= list.maxWidth ) ?? [];
					const accepted: { notes: string[]; failures: string[] } = { notes: [], failures: [] };
					// Puts the replayed capture in the state its source was in.
					const alignCapture = refusals.length || reordered.length ? async ( target: Page ) => {
						if ( reordered.length ) accepted.notes.push( ...await applyPhoneOrder( target, reordered ) );
						const { notes, failures } = await breakRefusedImages( target, refusals );
						accepted.notes.push( ...notes );
						accepted.failures.push( ...failures );
					} : undefined;
					const reduction = entry.fullPageReduction ?? 1;
					// Take the candidate the way its reference was taken, so an older
					// reference is still compared with a raster of the same layout, and
					// text of both sides is drawn at one density.
					const raster = ( target: Page ) => captureFullPageRaster( target, excludedMotion, entry.browserProfile!.isMobile && entry.fullPageDeviceLayout, reduction );
					let expectedPng = sourcePng;
					if ( stage === 'materialization' ) {
						// An aligned cell needs the capture's own page, so it is never reused.
						const cellKey = alignCapture ? undefined : observations?.key( { route, sourceUrl: entry.sourceUrl, profile: entry.profile ?? entry.device, state, viewport, contextOptions, settleMs, runtimeEmoji } );
						const stored = cellKey && observations!.read( cellKey );
						if ( stored ) ( { source, sourceViewport } = stored );
						else {
							// The candidate is measured in a page that never loaded the source, so
							// a cell that stores its source and one that reuses it measure alike:
							// cookies, storage and unload requests of the source stay behind.
							const sourcePage = cellKey || alignCapture ? await openPage() : page;
							try {
								source = await measure( local, sourcePage, () => sourcePage.evaluate( restoreObservedScrollOffsets, frozen.observation.typography ) );
								if ( ! source.entranceUnrevealed?.length ) sourceViewport = await readViewport( sourcePage );
								// The reference shows the aligned capture; the candidate must show the
								// capture as shipped. Prove the first here and compare with the second.
								if ( alignCapture && sourceFullPage && ! unpainted ) {
									const shipped = await raster( sourcePage );
									await alignCapture( sourcePage );
									if ( accepted.notes.length && shipped.reduction === reduction ) {
										accepted.failures.push( ...( await attributedPixelRegionFailures( sourcePage, sourcePng, ( await raster( sourcePage ) ).png, regionLabel ) ).map( failure => `portable capture: ${ failure }` ) );
										expectedPng = shipped.png;
									}
								}
							} finally { if ( sourcePage !== page ) await sourcePage.context().close(); }
							if ( cellKey ) observations!.write( cellKey, { source, sourceViewport } );
						}
						// The frozen replay is the source here. If it left an entrance in its
						// pending pose, the copy would be scored against content no visitor sees.
						if ( source.entranceUnrevealed?.length ) return { entranceLosses: source.entranceUnrevealed };
					}
					const liberated = await measure( candidate, page, stage === 'capture' && alignCapture ? () => alignCapture( page ) : undefined );
					if ( ambiguousRenderedImages( imageGeometry( source, liberated ).images, imageGeometry( liberated, source ).images ).length ) throw new Error( 'Repeated image correspondence ambiguous: structural role/state does not uniquely identify occurrences' );
					const unreadImages = missingOnlyUnread( source, liberated );
					if ( unreadImages ) throw new Error( `Images unmeasured: ${ unreadImages } image file(s) could not be read in time, so the images without a match cannot be called missing` );
					// The reference rests a slider that plays by itself on its first slide.
					await alignSourceMotion( page, undefined );
					const evidenceDir = join( directory, 'compare', stage, evidenceSlug( route ), ...( profile ? [ evidenceSlug( profile ) ] : [] ), String( viewport ), state );
					const candidateFullPage = sourceFullPage ? await raster( page ) : undefined;
					const candidatePng = candidateFullPage?.png ?? ( options.screenshots ? await captureViewportScreenshot( page ) : undefined );
					const pixelsUnmeasured = unpainted ? 'Full-page pixels unmeasured: this older reference may be missing parts of a page this tall; capture the source again to compare them'
						: candidateFullPage && candidateFullPage.reduction !== reduction ? `Full-page pixels unmeasured: the candidate could not be rastered at the reference's density (reduced ${ candidateFullPage.reduction }x, reference ${ reduction }x)`
						: candidateFullPage?.lateVideos.length ? `Full-page pixels unmeasured: video still loading: ${ candidateFullPage.lateVideos.join( ', ' ) }` : undefined;
					const pixelFailures = candidateFullPage && ! pixelsUnmeasured ? await attributedPixelRegionFailures( page, expectedPng, candidateFullPage.png, regionLabel ) : [];
					const checked = await runFidelityChecks( { ...attribution, sourceUrl: stage === 'capture' ? `frozen:${ entries[0]!.observation!.path }` : local, candidateUrl: candidate, source, candidate: liberated, evidenceDir } );
					// The foreign document is outside scope, but authored links to the
					// requested source route must retain their query/hash meaning in both stages.
					const boundaryUrls = new Set((receipt.sourceOutcomes ?? []).map(outcome => documentRequestUrl(outcome.requestedUrl)));
					if (boundaryUrls.size) {
						const html = readReferenceArtifact(directory, entry.document!).toString();
						const $ = load(html);
						const documentUrl = new URL($('base[href]').first().attr('href') ?? entry.sourceUrl, entry.sourceUrl).href;
						const requiredLinks: string[] = [];
						$('a[href],area[href]').each((_index, element) => {
							try { const href = new URL($(element).attr('href')!, documentUrl); if (boundaryUrls.has(documentRequestUrl(href.href))) requiredLinks.push(href.href); } catch { /* Non-network authored links have no boundary identity. */ }
						});
						const actual = await page.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement | HTMLAreaElement>('a[href],area[href]')].map(link => link.href));
						for (const href of requiredLinks) { const index = actual.indexOf(href); if (index < 0) checked.failures.push('Authored external-boundary source link meaning was lost'); else actual.splice(index, 1); }
					}
					if ( deviceSelected ) {
						const actualViewport = await readViewport();
						const directives = ( value: string | undefined ) => value?.split( ',' ).map( directive => directive.trim().toLowerCase() ).sort().join( ',' );
						if ( ! sourceViewport || directives( actualViewport ) !== directives( sourceViewport ) ) checked.failures.push( `source-selected viewport metadata differs: ${ actualViewport ?? 'absent' } !== ${ sourceViewport ?? 'unproven' }` );
					}
					if ( receipt.cleanup ) {
						const retained = await applySourceCleanup( page, receipt.cleanup.policy );
						if ( retained.removed || retained.residual || retained.failures.length ) checked.failures.push( 'Rendered artifact retains source attribution/advertising or cleanup audit failed' );
					}
					checked.failures.push( ...pixelFailures, ...accepted.failures );
					checked.notes.push( ...accepted.notes );
					if ( candidatePng && ( options.screenshots || checked.failures.length ) ) {
						const pixels = writePixelEvidence( evidenceDir, expectedPng, candidatePng );
						checked.notes.push( 'score' in pixels ? `pixel evidence → ${ pixels.diffPath }` : pixels.error );
					}
					score = { ...attribution, source, liberated, pass: ! checked.failures.length, failures: checked.failures, notes: checked.notes };
					return { score, ...( pixelsUnmeasured ? { pending: { ...attribution, reason: pixelsUnmeasured, evidence: 'pixels' as const } } : {} ), ...( candidateFullPage?.lateVideos.length ? { lateVideo: true } : {} ) };
				} finally { await page.context().close(); }
			} catch ( error ) { return { score, pending: { ...attribution, reason: String( error ) } }; }
		};
		const cellResults = await mapPool( required, poolSize, checkCell );
		// A busy machine can leave an image undecoded or part of a page unpainted
		// in one load. Check failed cells again, alone: only what a second load
		// shows too is a difference. Many failures are no accident of one load.
		const failed = cellResults.flatMap( ( result, index ) => result.score?.pass === false || 'lateVideo' in result ? [ index ] : [] );
		if ( failed.length <= MAX_RECHECKED_CELLS ) for ( const index of failed ) {
			const first = cellResults[ index ]!.score!;
			options.log?.( `[compare] ${ stage } ${ first.route } @ ${ first.viewport }px failed; checking it again` );
			const again = await checkCell( required[ index ]! );
			if ( ! again.score || again.pending ) continue;
			if ( again.score.pass ) again.score.notes.push( `failed once, not on a second load: ${ first.failures.join( '; ' ) || cellResults[ index ]!.pending!.reason }` );
			cellResults[ index ] = again;
		}
		// Publication is input-ordered, never completion-ordered. Every cell catches
		// its own failure, so the pool drains before shared resources are closed.
		const entrances = new Map<string, NonNullable<FidelityReport['pending']>[number]>();
		for ( const [ index, result ] of cellResults.entries() ) {
			if ( result.score ) scores.push( result.score );
			if ( result.pending ) pending.push( result.pending );
			if ( ! result.entranceLosses ) continue;
			const cell = required[ index ]!;
			blockedEntranceCells.push( cell );
			for ( const loss of result.entranceLosses ) {
				const key = JSON.stringify( [ cell.route, cell.profile, cell.state, loss ] );
				const previous = entrances.get( key );
				if ( previous ) {
					if ( ! previous.affectedViewports!.includes( cell.viewport ) ) previous.affectedViewports!.push( cell.viewport );
				} else {
					const diagnostic = { stage, ...cell, reason: `Source evidence unready: frozen viewport entrance never played: ${ loss }`, affectedViewports: [ cell.viewport ] };
					entrances.set( key, diagnostic );
					pending.push( diagnostic );
				}
			}
		}
	} finally { try { await browser?.close(); } finally { await server?.close(); } }
	observations?.summarize();
	if ( ! routes.length || ! widths.length || ! states.length ) pending.push( { stage, route: '/', viewport: 0, state: 'baseline', reason: 'Empty required scope' } );
	const summary = scoreReport( scores );
	const pass = summary.pass && selfConsistency.pass && pending.length === 0;
	const profileCoverage = Object.fromEntries( [ ...new Set( [ ...required, ...pending, ...outcomes ].flatMap( cell => cell.profile ? [ cell.profile ] : [] ) ) ].map( profile => {
		const unmeasured = pending.filter( cell => cell.profile === profile && ! cell.affectedViewports && ! cell.evidence ).length +
			blockedEntranceCells.filter( cell => cell.profile === profile ).length;
		const measured = scores.filter( cell => cell.profile === profile ).length;
		return [ profile, { required: measured + unmeasured + outcomes.filter( cell => cell.profile === profile ).length, measured, pending: unmeasured } ];
	} ) );
	const report: FidelityReport = { ...summary, pass, stage, status: pending.length ? 'unproven' : pass ? 'proven' : 'failed', pending,
		sourceBrokenImages: required.flatMap( cell => manifest?.entries.filter( entry => entry.sourceUrl === sources.get( cell.route ) && entry.viewport === cell.viewport && entry.state === cell.state && ( ! cell.profile || entry.profile === cell.profile ) ).flatMap( entry => ( entry.readiness.sourceBrokenImages ?? [] ).map( image => ( { sourceUrl: entry.sourceUrl, profile: entry.profile, viewport: entry.viewport, state: entry.state, ...image } ) ) ) ?? [] ),
		coverage: { required: required.length + missingRequired, measured: scores.length, observedOutcomes: outcomes.length, unknowns, profiles: profileCoverage }, outcomes,
		profiles: [ ...new Set( required.flatMap( cell => cell.profile ? [ cell.profile ] : [] ) ) ],
		sourceUrl: receipt.source?.url ?? '', websiteDir, widths, routes, ...recordedCandidateRoutes( candidateRoutes, routes ), routesAvailable: sources.size, routesCleanupUnproven: [], selfConsistency, scores, overlays: [] };
	mkdirSync( join( directory, 'compare', stage ), { recursive: true } );
	writeFileSync( join( directory, 'compare', stage, 'report.json' ), `${ JSON.stringify( report, null, 2 ) }\n` );
	return report;
}
