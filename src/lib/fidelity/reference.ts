import { emptyEngagementStats, type EngagementStats } from '../engagement-stats.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { BrowserContext, CDPSession, Page, Request, Response } from 'playwright';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { SOURCE_CONTEXT_POLICY } from '../browser-kit/source-identity.js';
import { PNG } from 'pngjs';
import { load } from 'cheerio';
import { COMPARED_OVERLAY_KINDS, observePage, routeSourceMap } from './check.js';
import { spreadSample } from '../route-budget.js';
import { TimeoutError, withTimeout } from '../concurrency.js';
import { orElse } from '../failure-class.js';
import { applySourceCleanup, cleanupPolicy, cleanupPolicyForResponse, readSourceCleanup, type CleanupReport } from '../source-cleanup.js';
import { openAccessGateShell, placeAccessGatePlaceholder, reassertAccessGatePlaceholder, type AccessGateEvidence } from '../access-gate.js';
import type { LayoutObservation } from './score.js';
import { isRouteDrift, navigationDocumentUrl, matchClientErrorShell } from '../screenshot/document-integrity.js';
import { readPageWithContentFrames } from '../screenshot/content-frames.js';
import type { ProfileDiagnostic } from '../screenshot/manifest-queue.js';
import { applyCaptureRemovals } from '../screenshot/apply-removals.js';
import { dismissOverlays, installImageReachability, pendingScripts, stalledEmbeds, triggerLazyLoad, waitForLateLoad, reportReadiness, reportReadinessMilestone, reportReadinessPart, settleDocument, waitForImages, withEvaluateTimeout, type TelemetryRequest } from '../screenshot/page-helpers.js';
import { closeOpenedFixedSurfaces, closePassingSurfaceParts, INITIAL_SCROLL_CLASS_ATTRIBUTE, markInitialScrollClasses, observeAuthoredClasses, reopenFixedSurfaces } from '../screenshot/initial-document.js';
import { createPhaseLedger, routePhaseBreakdown, type PhaseLedger } from '../screenshot/phase-ledger.js';
import { observeViewportWork } from '../screenshot/viewport-work.js';
import { shareResourceReplay } from '../screenshot/resource-capture.js';
import type { CleanupPolicy } from '../source-cleanup.js';
import { releaseScriptedFocus } from './scripted-focus.js';
import { captureFullPageRaster, captureViewportScreenshot, setObservationViewport } from './viewport-screenshot.js';
import { holdVideoFrames, startAutoplayVideos } from './video-hold.js';
import { attributeSourceDocuments, requireFreshSourceDocument, shareSourceTraffic } from '../browser-kit/source-traffic.js';
import { navigateSlowSourceDocument, reuseSourceDocument, routeSourceDocuments, storeExternalBoundary, SOURCE_NAVIGATION_SLOW, boundaryIdentity, type ExternalBoundary } from '../source-navigation.js';
import { lockMainFrameNavigation } from '../screenshot/probe-guards.js';
import { publicCaptureProfile, REFERENCE_WIDTHS, replayBrowserIdentity, resolveReferenceWidths, type CaptureProfile } from '../screenshot/capture-profiles.js';
import { observeViewportEntrances, collectViewportEntranceStartup, hasUnobservedViewportEntrance, playsNoCssEntrance, unwatchedCssEntrances } from '../viewport-entrances.js';
import { clearEntranceStartup, missesEntranceStartup, recordEntranceStartup } from '../entrance-startup.js';
import { observeStylesheetLoadErrors, trackStylesheetLoads, unappliedStylesheets } from '../screenshot/stylesheet-load.js';
import { watchSourceRuntimeErrors } from '../source-readiness.js';
import { finishDocumentAnimations } from '../screenshot/capture-state.js';
import { observeFramedStills, restoreFramedStills } from '../screenshot/player-swap.js';
import { alignSourceMotion, applyPinnedPoses, MOTION_ALIGN_LIMIT_MS, MOTION_ALIGN_TIMEOUT_MS, observeMotionHold, pinCapturedPoses, readPaintedTokens, readScriptedMotion, recordedSourceMotion, settleTransitions, type SourceMotion } from '../screenshot/motion-hold.js';
import { FIDELITY_REFERENCE_SCHEMA, REFERENCE_STAGE_SCHEMA } from '../diagnostics/schemas.js';
import { isSecurityServiceRejection, rejectedNavigationReason } from '../screenshot/navigation-rejection.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import { SOURCE_DEADLINES } from '../screenshot/settle-windows.js';

/** Upper bound for the document's linked stylesheets to load before the reference is observed. */
const STYLESHEET_READY_TIMEOUT_MS = 15_000;
/** Readiness reason for a reference frozen while a linked stylesheet was unapplied. */
const SOURCE_STYLESHEETS_UNAPPLIED = 'source stylesheets pending or failed';
/** Fresh attempts a cell gets after its frozen render lost a linked stylesheet. */
const STYLESHEET_CELL_RETRIES = 2;
/** Upper bound for faces painted text uses to finish loading; loaded or failed faces end the wait at once. */
const FONT_READY_TIMEOUT_MS = 10_000;
/** Readiness reason for a cell whose painted text is missing a web font the source can serve. */
const SOURCE_FONTS_UNREADY = 'source fonts pending or failed';
/** Fresh attempts a cell gets when a face its text uses did not load. */
const FONT_CELL_RETRIES = 2;
const REFERENCE_BUDGET_EXCEEDED = 'reference observation exceeded its budget';
/** Upper bound for one route profile observed again after the browser pass. */
const LATE_REFERENCE_BUDGET_MS = 120_000;
/** A script never arrived in this load, and text the capture page shows is missing. */
const SOURCE_SCRIPT_STALLED = 'source script still loading';
const SOURCE_EMBED_STALLED = 'source embed still loading';
const SOURCE_ENTRANCES_UNWATCHED = 'source entrances held and nothing plays them';
const SOURCE_WIDGET_UNFINISHED = 'source widget still loading';
const SOURCE_TEXT_ABSENT = 'source view lacks most of the captured text';
/** The page never finished building itself in this load: its scripts still ran, or a picture capture shows or a frame's font was still coming. */
const SOURCE_PAGE_UNFINISHED = 'source page still loading';
/** An autoplay video the source shows never began in this load, or its first frame never came. */
const SOURCE_VIDEO_UNREADY = 'source video still loading';
const SOURCE_UNSETTLED = 'source document did not settle';
const SOURCE_IMAGES_UNREADY = 'source images pending or failed';
const SOURCE_MOTION_DISAGREES = 'source motion disagrees with capture';
/** A reference cell whose navigation the source's security service refused; diagnostics.json names it. */
const REFERENCE_SOURCE_REFUSED = 'reference_source_refused' as const satisfies DiagnosticCode;
// Inline observation shares the sandbox with the capture page and other routes.
const SERIAL_INLINE_REFERENCE_LIMIT = 4 * 1024 ** 3;

/** A font URL the browser can never load: a non-retryable 4xx, or a body it may not read cross-origin. */
export interface SourceBrokenFont { url: string; status: number; reason?: 'cors' }

const settledClientError = ( status: number ) => status >= 400 && status < 500 && status !== 408 && status !== 429;

/**
 * Cross-origin font loads require a CORS grant. Chromium fails one without it
 * before Playwright sees a response, so only the raw CDP network events carry
 * the status: a settled 4xx, or a 2xx body the page was not allowed to read.
 * Images are the same when Opaque Response Blocking drops a cross-origin error
 * page (a 404 with an HTML body): the `<img>` is broken and only CDP has the
 * status, so a settled 4xx joins `images` like any other HTTP-broken image.
 * The maps are this session's alone: page-level request events arrive on another
 * session and could otherwise discard a failure recorded here first. Chromium
 * may deliver a request's `responseReceivedExtraInfo` after its `loadingFailed`
 * (routinely under load), so a blocked request waits for its status either way.
 */
async function watchBlockedResources( page: Page, broken: Map<string, SourceBrokenFont>, images: Map<string, number>, awaitingFontStatus: Map<string, string> ): Promise<() => void> {
	let session: CDPSession;
	try {
		session = await page.context().newCDPSession( page );
		// Status lines only: never retain bodies for this session.
		await session.send( 'Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 } );
	} catch { return () => {}; /* Non-Chromium pages expose no CDP; such resources stay pending. */ }
	const requests = new Map<string, { url: string; image: boolean }>();
	const statuses = new Map<string, number>();
	// Blocked requests whose status has not arrived yet.
	const failed = new Map<string, { url: string; image: boolean; cors?: boolean }>();
	const settle = ( { url, image, cors }: { url: string; image: boolean; cors?: boolean }, status: number ) => {
		if ( image ) { if ( settledClientError( status ) ) images.set( url, status ); }
		else if ( settledClientError( status ) ) broken.set( url, { url, status } );
		else if ( cors && status >= 200 && status < 300 ) broken.set( url, { url, status, reason: 'cors' } );
	};
	session.on( 'Network.requestWillBeSent', event => {
		if ( event.type !== 'Font' && event.type !== 'Image' ) return;
		const image = event.type === 'Image';
		requests.set( event.requestId, { url: event.request.url, image } );
		( image ? images : broken ).delete( event.request.url );
	} );
	session.on( 'Network.responseReceivedExtraInfo', event => {
		const request = failed.get( event.requestId );
		if ( request ) { failed.delete( event.requestId ); awaitingFontStatus.delete( event.requestId ); settle( request, event.statusCode ); }
		// May precede the request's own `requestWillBeSent`.
		else statuses.set( event.requestId, event.statusCode );
	} );
	session.on( 'Network.loadingFailed', event => {
		const request = requests.get( event.requestId );
		const status = statuses.get( event.requestId );
		requests.delete( event.requestId ); statuses.delete( event.requestId );
		if ( ! request ) return;
		const cors = Boolean( event.corsErrorStatus );
		// Chromium aborts the body of an HTTP-broken font; Playwright need not
		// have delivered its response by the time the renderer reports `error`.
		if ( request.image ? event.errorText !== 'net::ERR_BLOCKED_BY_ORB' : ! cors && event.errorText !== 'net::ERR_ABORTED' && status === undefined ) return;
		if ( status === undefined ) {
			failed.set( event.requestId, { ...request, cors } );
			if ( ! request.image ) awaitingFontStatus.set( event.requestId, request.url );
		} else settle( { ...request, cors }, status );
	} );
	session.on( 'Network.loadingFinished', event => { requests.delete( event.requestId ); statuses.delete( event.requestId ); } );
	return () => { session.detach().catch( () => {} ); };
}

/**
 * Wait, bounded, while any requested face is still in flight. Reads face
 * statuses rather than `document.fonts.ready`, which stays pending until the
 * document's own load event and would spend the bound on a page whose fonts
 * are ready but whose hidden image never finishes.
 */
async function fontsFinishLoading( page: Page ): Promise<void> {
	await withEvaluateTimeout( page.evaluate( async timeoutMs => {
		const deadline = Date.now() + timeoutMs;
		while ( Date.now() < deadline && [ ...document.fonts ].some( face => face.status === 'loading' ) ) await new Promise( resolve => setTimeout( resolve, 50 ) );
	}, FONT_READY_TIMEOUT_MS ), FONT_READY_TIMEOUT_MS + 1_000 ).catch( orElse( undefined ) );
}

/**
 * The same wait for the frames the page shows: a frame's fonts are its own
 * document's, so the page never reports them, and the pictures would hold the
 * frame's fallback text. Returns a font still loading at the bound. A page
 * without a shown frame costs nothing.
 */
async function frameFontsFinishLoading( page: Page, timeoutMs: number ): Promise<string | undefined> {
	const deadline = Date.now() + timeoutMs;
	const pending = await Promise.all( page.frames().filter( frame => frame !== page.mainFrame() ).map( async frame => {
		// A frame that leaves or never answers has no font to wait for.
		const read = <T>( value: Promise<T> ) => withEvaluateTimeout( value, 5_000 ).catch( orElse( undefined ) );
		const element = await read( frame.frameElement() );
		const shown = element && await read( element.evaluate( node => {
			const { width, height } = ( node as Element ).getBoundingClientRect();
			return width > 50 && height > 50 && ( node as Element ).checkVisibility( { checkVisibilityCSS: true, checkOpacity: true } );
		} ) );
		await element?.dispose().catch( orElse( undefined ) );
		if ( ! shown ) return undefined;
		const loading = () => read( frame.evaluate( () => [ ...document.fonts ].find( face => face.status === 'loading' )?.family ) );
		let face = await loading();
		if ( ! face ) return undefined;
		while ( ( face = await loading() ) && Date.now() < deadline ) await page.waitForTimeout( 100 );
		// The frame can lay itself out again for the font that arrived.
		if ( ! face ) await settleDocument( frame, 'frame-fonts', { quietMs: 500, timeoutMs: 2_000 } );
		return face;
	} ) );
	return pending.find( face => face );
}

/** A painted face that did not load. `key` names its declaration (stylesheet and descriptors), whatever file it points at. */
interface FailedFace { key?: string; label: string; urls: string[]; broken: boolean; loading: boolean }
interface FontLimits { settled: boolean; broken: SourceBrokenFont[]; failed: FailedFace[]; loaded: string[]; unattributed: boolean; unreadable: string[] }

/**
 * In-page: whether every unloaded run's stack is settled only by source-broken
 * faces, i.e. `error` faces whose every url() source settled as a non-retryable
 * 4xx or a CORS-blocked body. Loading, timed-out, network- or 5xx-failed faces
 * leave the run unready. A cross-origin sheet's rules are unreadable in the
 * page; `sheets` carries the text the browser received for it, by href.
 * `unreadable` lists such sheets that had no text, and `unattributed` says a
 * requested face matched no readable rule. `loaded` names the declarations
 * whose face loaded: evidence for the capture's other cells. A face no text
 * uses stays `unloaded` and is never considered.
 */
function sourceFontLimits( { families, broken, sheets }: { families: string[]; broken: SourceBrokenFont[]; sheets: Record<string, { text: string; base: string }> } ): FontLimits {
	const statuses = new Map( broken.map( font => [ font.url, font ] ) );
	const unquote = ( family: string ) => family.trim().replace( /^(["'])(.*)\1$/s, '$2' ).replace( /\\(.)/g, '$1' );
	const describe = ( face: FontFace ) => JSON.stringify( [ unquote( face.family ), face.weight, face.style, face.stretch, face.unicodeRange ] );
	const requested = [ ...document.fonts ].filter( face => face.status !== 'unloaded' );
	const requestedFamilies = new Set( requested.map( face => unquote( face.family ) ) );
	const rules = new Map<string, Array<{ key: string; urls: string[] }>>();
	const visit = ( list: CSSRuleList, base: string, sheet: string ) => {
		for ( const rule of list ) {
			if ( rule instanceof CSSFontFaceRule ) {
				const family = rule.style.getPropertyValue( 'font-family' );
				if ( ! requestedFamilies.has( unquote( family ) ) ) continue;
				const urls = [ ...rule.style.getPropertyValue( 'src' ).matchAll( /url\(\s*(["']?)(.*?)\1\s*\)/g ) ].map( match => { try { return new URL( match[ 2 ], base ).href; } catch { return ''; } } );
				// Normalize descriptors exactly as the browser serializes its faces.
				try {
					const descriptor = ( name: string ) => rule.style.getPropertyValue( name ) || undefined;
					const description = describe( new FontFace( family, 'local("probe")', { weight: descriptor( 'font-weight' ), style: descriptor( 'font-style' ), stretch: descriptor( 'font-stretch' ), unicodeRange: descriptor( 'unicode-range' ) } ) );
					rules.set( description, [ ...rules.get( description ) ?? [], { key: `${ sheet } ${ description }`, urls } ] );
				} catch { /* An invalid descriptor names no face. */ }
			} else if ( 'cssRules' in rule ) visit( ( rule as CSSGroupingRule ).cssRules, base, sheet );
		}
	};
	const unreadable: string[] = [];
	if ( requested.length ) for ( const sheet of document.styleSheets ) {
		const name = sheet.href ?? document.URL;
		try { visit( sheet.cssRules, sheet.href ?? document.baseURI, name ); } catch {
			// Parsed apart from the document, so its faces join no font set.
			const source = sheet.href ? sheets[ sheet.href ] : undefined;
			if ( ! source ) { if ( sheet.href ) unreadable.push( sheet.href ); continue; }
			const copy = new CSSStyleSheet();
			try { copy.replaceSync( source.text ); visit( copy.cssRules, source.base, name ); } catch { /* Unparsable text proves nothing. */ }
		}
	}
	const rulesOf = ( face: FontFace ) => rules.get( describe( face ) ) ?? [];
	const brokenRule = ( face: FontFace ) => face.status === 'error' ? rulesOf( face ).find( rule => rule.urls.length && rule.urls.every( url => statuses.has( url ) ) ) : undefined;
	const used = new Map<string, SourceBrokenFont>();
	const failed = new Map<FontFace, FailedFace>();
	let settled = true;
	for ( const fontFamily of families ) {
		const stack = ( fontFamily.match( /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,])+/g ) ?? [] ).map( unquote );
		// An `unloaded` face matched no painted text: font checks loaded every matched face.
		const unloaded = requested.filter( face => face.status !== 'loaded' && stack.includes( unquote( face.family ) ) );
		if ( ! unloaded.length ) settled = false;
		for ( const face of unloaded ) {
			const limit = brokenRule( face );
			const rule = limit ?? rulesOf( face )[ 0 ];
			if ( limit ) for ( const url of limit.urls ) used.set( url, statuses.get( url )! );
			else settled = false;
			failed.set( face, { key: rule?.key, label: `${ unquote( face.family ) } ${ face.weight } ${ face.style }`, urls: rule?.urls ?? [], broken: Boolean( limit ), loading: face.status === 'loading' } );
		}
	}
	// Two declarations can share descriptors: a face proves its own only when no twin failed.
	const unfinished = new Set( requested.filter( face => face.status !== 'loaded' ).map( describe ) );
	return {
		settled, broken: [ ...used.values() ], failed: [ ...failed.values() ],
		loaded: requested.filter( face => ! unfinished.has( describe( face ) ) ).flatMap( face => rulesOf( face ).map( rule => rule.key ) ),
		unattributed: requested.some( face => ! rulesOf( face ).length ), unreadable,
	};
}

/** Wall-clock steps of one reference view, all its attempts included. Log-only: never part of a {@link ReferenceEntry}. */
interface ViewTiming { ledger: PhaseLedger; startedAt: number; endedAt?: number; retries: string[]; capturedTextWaits?: CapturedTextWait[] }

interface MissingTextSample {
	path: string;
	length: number;
	/** First sweep whose poll saw this text; omitted if the wait stopped before a verdict. */
	appearedAfterSweep?: number | 'never';
}
interface CapturedTextWait { attempt: number; missingBefore: number; missingAfterSweeps: number[]; samples: MissingTextSample[] }

/** Print where one profile's views spent their time. A view stopped by its budget reports the step it was in. */
function logReferenceViews( url: string, profile: string, timings: ReadonlyMap<ReferenceCell, ViewTiming>, finished: ReadonlyMap<ReferenceCell, ReferenceEntry> ): void {
	if ( ! timings.size ) return;
	const views = [ ...timings ].map( ( [ cell, { ledger, startedAt, endedAt, retries, capturedTextWaits } ] ) => {
		const phases = ledger.finish();
		const ms = ( endedAt ?? Date.now() ) - startedAt;
		const held = ledger.held();
		const waits = Object.fromEntries( Object.entries( ledger.readiness() ).map( ( [ name, tally ] ) => [ name, held[ name ] ? { ...tally, held: held[ name ] } : tally ] ) );
		return { width: cell.viewport, ready: finished.get( cell )?.readiness.ready ?? false, ms, steps: routePhaseBreakdown( [ phases ], ms ), parts: ledger.parts(), waits, retries, capturedTextWaits };
	} );
	process.stderr.write( `[timing] reference-views ${ JSON.stringify( { url, profile, views } ) }\n` );
}

function motionMismatch( entry: ReferenceEntry ): boolean {
	// Older captures recorded this as a diagnostic and still admitted the cell.
	return entry.readiness.reasons.includes( SOURCE_MOTION_DISAGREES ) ||
		Boolean( entry.readiness.diagnostics?.some( diagnostic => diagnostic.startsWith( `${ SOURCE_MOTION_DISAGREES } after ` ) ) );
}

/**
 * A cell whose source document never arrived within the navigation budget
 * holds no source evidence at all: the timeout says nothing about the source
 * document. A resumed capture re-observes it rather than keep it frozen.
 */
function navigationTimedOut( entry: ReferenceEntry ): boolean {
	return ! entry.readiness.ready && entry.readiness.reasons.some( reason => /\bTimeout \d+ms exceeded\b|Source navigation time budget exhausted/.test( reason ) );
}

/** The page answered too late, usually on a loaded machine: a fresh load may answer in time. */
function evaluateTimedOut( entry: ReferenceEntry ): boolean {
	return entry.readiness.reasons.some( reason => /^Error: evaluate timeout after \d+ms/.test( reason ) );
}

/**
 * A reason a busy machine alone can produce: the page never got the time to
 * answer, arrive or go quiet. A source fault gives the same reason again when
 * the cell is observed with the machine to itself.
 */
function loadDependent( entry: ReferenceEntry ): boolean {
	return ! entry.readiness.ready && ( evaluateTimedOut( entry ) || navigationTimedOut( entry ) ||
		entry.readiness.reasons.some( reason => reason === REFERENCE_BUDGET_EXCEEDED || reason === SOURCE_UNSETTLED || reason.startsWith( SOURCE_VIDEO_UNREADY ) ||
			reason.startsWith( `Error: ${ SOURCE_PAGE_UNFINISHED }` ) || reason === `Error: ${ SOURCE_TEXT_ABSENT }` ) );
}

/** One profile's observation of one route, replayable without the page capture used. */
export interface ReferenceJob { url: string; device: string; errors: string[]; browserProfile?: ReferenceEntry['browserProfile']; profile: CaptureProfile; boundary?: ExternalBoundary; motion?: SourceMotion; accessGate?: AccessGateEvidence }

export interface ReferenceHandoff {
	schema: typeof REFERENCE_STAGE_SCHEMA;
	status: 'pending' | 'complete';
	captureId: string;
	sourceUrl: string;
	sourceUrls: string[];
	adapterId?: string;
	/** Origins the capture's caller vouched for; the deferred stage of that capture inherits them. */
	trustedOrigins?: string[];
	options: Pick<ReferenceCollectorOptions, 'routeScope' | 'publicUrlsOnly' | 'cleanupPolicy' | 'removeSelectors' | 'clientErrorShellSelectors' | 'referenceSample'>;
	sampledUrls: string[];
	cells: ReferenceCell[];
	jobs: ReferenceJob[];
	entries: ReferenceEntry[];
	receipt?: ReferenceArtifact;
}

export interface ReferenceCollectorOptions {
	defer?: boolean;
	adapterId?: string;
	trustedOrigins?: string[];
	handoff?: ReferenceHandoff;
	/**
	 * The fidelity reference a resumed capture already froze. Its ready cells
	 * stand for the reused routes, which are never navigated again, and only the
	 * cells a resumed route re-observes are replaced.
	 */
	resume?: FidelityReference;
	initializePage?: (page: Page) => Promise<void>;
	routeScope?: import('../../platform/types.js').SiteRouteScope;
	publicUrlsOnly?: boolean;
	cleanupPolicy?: CleanupPolicy;
	removeSelectors?: string[];
	clientErrorShellSelectors?: string[];
	prepareCapture?: ( page: Page, ctx: import('../../adapters/page-actions.js').LiberationContext ) => Promise<void>;
	/** The adapter's `readPreparation`: read once from the prepared capture page, reused by every cell's `prepareCapture`. */
	readPreparation?: ( page: Page ) => Promise<unknown>;
	/** The adapter's post counters, emptied in every cell as capture empties them. */
	engagementStats?: EngagementStats;
	/** The adapter's declared content frames. Capture inlines them, so each cell's document does too, from its own live page. */
	contentFrameSelectors?: readonly string[];
	/** The adapter's telemetry declaration; reference cells wait on the same quiet as capture. */
	telemetryRequest?: TelemetryRequest;
	/**
	 * Freeze baseline reference evidence for at most this many routes;
	 * every other route skips reference navigations entirely and is reported as
	 * uncompared scope instead of being fabricated. Default: every route.
	 */
	referenceSample?: number;
}

export type FidelityStage = 'capture' | 'materialization' | 'drift';
export interface ReferenceArtifact { path: string; sha256: string }
export interface ReferenceEntry {
	/** An observed boundary is not a rendered local-document cell. */
	outcome?: ExternalBoundary;
	/** Named source document/profile identity; absent on older width-only evidence. */
	profile?: string;
	context?: CaptureProfile['context'];
	viewportMeta?: string;
	deviceScaleFactor?: number;
	browserProfile?: Readonly<{ isMobile: boolean; hasTouch: boolean }>;
	/** Assigned from the exported receipt; absent when no portable route was retained. */
	route?: string;
	sourceUrl: string;
	viewport: number;
	viewportHeight: number;
	device: string;
	userAgent?: string;
	state: string;
	readiness: { ready: boolean; reasons: string[]; diagnostics?: string[]; cleanup?: CleanupReport; mediaReady?: boolean; fontsReady?: boolean; sourceBrokenImages?: Array<{ url: string; status: number }>; sourceBrokenFonts?: SourceBrokenFont[] };
	observation?: ReferenceArtifact;
	screenshot?: ReferenceArtifact;
	fullPageScreenshot?: ReferenceArtifact;
	/** The full-page screenshot kept the phone's own layout. Absent on older references, whose phone screenshots lost it. */
	fullPageDeviceLayout?: true;
	/** What the full-page raster's density was divided by; the candidate uses the same. Absent on older references, whose tall pages can be partly unpainted. */
	fullPageReduction?: number;
	document?: ReferenceArtifact;
}
export interface FidelityReference {
	schema: typeof FIDELITY_REFERENCE_SCHEMA;
	captureId: string;
	sourceUrl: string;
	createdAt: string;
	receipt: ReferenceArtifact;
	capture: ReferenceArtifact[];
	scope: { sourceUrls: string[]; widths: number[]; states: string[]; unknowns: string[]; cells?: ReferenceCell[]; referenceSample?: number };
	entries: ReferenceEntry[];
	/** Set on a reference read back from a run that stopped before it was finished. */
	interrupted?: true;
}
export interface ReferenceCell {
	sourceUrl: string;
	profile: string;
	viewport: number;
	state: string;
}
export function digest( bytes: string | Buffer ): string {
	return createHash( 'sha256' ).update( bytes ).digest( 'hex' );
}

/** Paths in evidence are relative, confined to the run, and verified before use. */
/** What a run has frozen so far. Only a run that stopped early leaves this file behind. */
const REFERENCE_PROGRESS = 'reference-progress.json';

/**
 * The fidelity reference a previous run froze in `directory` for `sourceUrl`,
 * if any. A run that stopped early kept what it had frozen up to then, which
 * includes everything it had resumed from.
 */
export function priorFidelityReference( directory: string, sourceUrl: string ): FidelityReference | undefined {
	for ( const name of [ REFERENCE_PROGRESS, 'fidelity-reference.json' ] ) {
		const path = join( directory, name );
		if ( ! existsSync( path ) ) continue;
		try {
			const manifest = JSON.parse( readFileSync( path, 'utf8' ) ) as FidelityReference;
			if ( manifest.schema === FIDELITY_REFERENCE_SCHEMA && manifest.sourceUrl === sourceUrl && Array.isArray( manifest.entries ) ) return manifest;
		} catch { /* An unreadable file is no evidence; an older one may be. */ }
	}
	return undefined;
}
export function readReferenceArtifact( directory: string, artifact: ReferenceArtifact ): Buffer {
	const root = resolve( directory );
	const path = resolve( root, artifact.path );
	if ( ! path.startsWith( `${ root }${ sep }` ) ) throw new Error( 'Reference path escapes run directory' );
	const bytes = readFileSync( path );
	if ( digest( bytes ) !== artifact.sha256 ) throw new Error( `Reference digest mismatch: ${ artifact.path }` );
	return bytes;
}

/**
 * A later stage (media) rewrote a pinned run file from `before` to `after`.
 * Carry each pin forward only where it held exactly the bytes replaced, so a
 * file changed by anything else still fails its digest check.
 */
export function repinReferenceArtifact( directory: string, path: string, before: string | Buffer, after: string | Buffer ): void {
	const previous = digest( before );
	const next = digest( after );
	if ( previous === next ) return;
	rewritePinnedManifests( directory, manifest => [ manifest.receipt, ...( manifest.capture ?? [] ) ].map( artifact => {
		if ( artifact?.path !== path || artifact.sha256 !== previous ) return false;
		artifact.sha256 = next;
		return true;
	} ).some( Boolean ) );
}

/**
 * A later stage is about to remove these run files (paths relative to
 * `directory`), for example to meet the export budget. Release their capture
 * pins, or every frozen comparison fails on the missing file. Call it while the
 * files still exist: a pin is released only where it holds the file's current
 * bytes, so a file changed by anything else still fails its check.
 */
export function releaseReferenceArtifacts( directory: string, paths: readonly string[] ): void {
	if ( ! paths.length ) return;
	const removed = new Set( paths );
	rewritePinnedManifests( directory, manifest => {
		const kept = manifest.capture?.filter( artifact => ! removed.has( artifact.path ) || digest( readFileSync( join( directory, artifact.path ) ) ) !== artifact.sha256 );
		if ( ! kept || kept.length === manifest.capture!.length ) return false;
		manifest.capture = kept;
		return true;
	} );
}

/** Apply `update` to each manifest that pins run files, and rewrite the ones it changed. */
function rewritePinnedManifests( directory: string, update: ( manifest: { receipt?: ReferenceArtifact; capture?: ReferenceArtifact[] } ) => boolean ): void {
	for ( const name of [ 'reference-stage.json', 'fidelity-reference.json' ] ) {
		const manifestPath = join( directory, name );
		if ( ! existsSync( manifestPath ) ) continue;
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as { receipt?: ReferenceArtifact; capture?: ReferenceArtifact[] };
		if ( ! update( manifest ) ) continue;
		writeFileSync( `${ manifestPath }.tmp`, `${ JSON.stringify( manifest, null, 2 ) }\n` );
		renameSync( `${ manifestPath }.tmp`, manifestPath );
	}
}

function formSelectCount( html: string ): number {
	const $ = load( html );
	const formIds = new Set( $( 'form[id]' ).map( ( _, form ) => $( form ).attr( 'id' ) ).get() );
	return $( 'select' ).filter( ( _, select ) => {
		const owner = $( select ).attr( 'form' );
		return owner === undefined ? $( select ).closest( 'form' ).length > 0 : formIds.has( owner );
	} ).length;
}

/** Extra scroll-throughs a view gets to load text the capture page has. */
const LATE_TEXT_SWEEPS = 2;
const LATE_TEXT_TIMEOUT_MS = 3_000;
const MISSING_TEXT_SAMPLES_PER_VIEW = 3;

/** In-page: the URLs of the pictures that loaded, by default leaving out icons and tracking pixels. */
function paintedImageUrls( minimum = 50 ): string[] {
	return [ ...document.images ].filter( image => {
		const rect = image.getBoundingClientRect();
		return image.complete && image.naturalWidth > 0 && rect.width > minimum && rect.height > minimum;
	} ).map( image => image.currentSrc );
}

/** In-page: the texts in the document, whether or not this width shows them. One with a digit is a count, a date or a clock. */
function documentTexts( capturePaths: boolean ): { texts: string[]; paths: string[] } {
	const texts = new Set< string >();
	const paths: string[] = [];
	// First occurrence of each distinct text. Keep only a few bounded steps and
	// never include labels, URLs or text content in the path sent to the log.
	const pathOf = ( element: Element | null ): string => {
		const steps: string[] = [];
		const token = ( value: string | null ) => value && /^[\w-]+$/.test( value ) ? value.slice( 0, 32 ) : '';
		for ( let el = element; el && steps.length < 4; el = el.parentElement ) {
			const tag = el.localName.slice( 0, 32 );
			const id = token( el.id );
			const testId = token( el.getAttribute( 'data-testid' ) );
			const firstClass = token( el.classList.item( 0 ) );
			const hint = id ? `#${ id }` : testId ? `[data-testid=${ testId }]` : firstClass ? `.${ firstClass }` : '';
			steps.unshift( tag + hint );
		}
		return steps.join( ' > ' );
	};
	const walker = document.createTreeWalker( document.body, NodeFilter.SHOW_TEXT );
	while ( walker.nextNode() ) {
		const text = walker.currentNode.textContent!.replace( /\s+/g, ' ' ).trim();
		const parent = walker.currentNode.parentElement;
		if ( text.length >= 3 && ! /\d/.test( text ) && ! parent?.closest( 'script,style,noscript,template' ) ) {
			if ( capturePaths && ! texts.has( text ) ) paths.push( pathOf( parent ) );
			texts.add( text );
		}
	}
	return { texts: [ ...texts ], paths };
}

/**
 * A section that mounts once it is scrolled into view (a comment thread) can
 * still be missing after the sweep on a busy machine. The capture page shows
 * what the document holds, so scroll through again while some of it is absent.
 * Text that never comes differs between loads and is not expected again, unless
 * a script of the page is still in flight: then this load is not the whole
 * page, and with `refuseStalled` it is refused.
 *
 * Returns the missing text when this load is short of most of it: an application
 * can answer one load with its own error page, at the right address and with a
 * 200. That text stays expected until another load, whose missing text is
 * `absentBefore`, lacked it too.
 */
async function loadCapturedText( page: Page, expected: Set< string >, paths: ReadonlyMap< string, string >, refuseStalled: boolean, absentBefore: ReadonlySet< string > | undefined, timing: ViewTiming ): Promise< string[] | undefined > {
	const length = ( texts: Iterable< string > ) => [ ...texts ].reduce( ( total, text ) => total + text.length, 0 );
	const sampled = new Map< string, MissingTextSample >();
	const absent = async ( afterSweep?: number ) => {
		const present = new Set( ( await page.evaluate( documentTexts, false ) ).texts );
		if ( afterSweep !== undefined ) for ( const [ text, sample ] of sampled ) {
			if ( sample.appearedAfterSweep === undefined && present.has( text ) ) sample.appearedAfterSweep = afterSweep;
		}
		return [ ...expected ].filter( text => ! present.has( text ) );
	};
	let missing = await absent();
	if ( missing.length ) {
		const waits = timing.capturedTextWaits ??= [];
		const remaining = MISSING_TEXT_SAMPLES_PER_VIEW - waits.reduce( ( total, wait ) => total + wait.samples.length, 0 );
		for ( const text of missing.slice( 0, remaining ) ) sampled.set( text, { path: paths.get( text ) ?? '', length: text.length } );
		const wait: CapturedTextWait = { attempt: timing.retries.length + 1, missingBefore: missing.length, missingAfterSweeps: [], samples: [ ...sampled.values() ] };
		waits.push( wait );
		for ( let sweep = 0; sweep < LATE_TEXT_SWEEPS && missing.length; sweep++ ) {
			await triggerLazyLoad( page, false, { expandContent: false } );
			timing.ledger.part( 'captured-text-poll' );
			const deadline = Date.now() + LATE_TEXT_TIMEOUT_MS;
			while ( ( missing = await absent( sweep + 1 ) ).length && Date.now() < deadline ) await page.waitForTimeout( 200 );
			wait.missingAfterSweeps.push( missing.length );
		}
		// An interrupted wait has no verdict for unseen samples, rather than 'never'.
		for ( const sample of wait.samples ) sample.appearedAfterSweep ??= 'never';
	}
	const stalled = missing.length && refuseStalled ? pendingScripts( page ) : [];
	if ( stalled.length ) throw new Error( `${ SOURCE_SCRIPT_STALLED }: ${ stalled.join( ', ' ) }` );
	const mostlyAbsent = length( missing ) * 2 > length( expected );
	for ( const text of missing ) if ( ! mostlyAbsent || absentBefore?.has( text ) ) expected.delete( text );
	return mostlyAbsent ? missing : undefined;
}

/** A single capture invocation owns this collector. Resume never invents evidence for skipped sessions. */
export function createReferenceCollector( directory: string, sourceUrl: string, sourceUrls: string[], options: ReferenceCollectorOptions = {} ) {
	const captureId = options.handoff?.captureId ?? options.resume?.captureId ?? randomUUID();
	const entries: ReferenceEntry[] = options.handoff?.entries ?? options.resume?.entries ?? [];
	const cells = new Map<string, ReferenceCell>( ( options.handoff?.cells ?? options.resume?.scope.cells ?? [] ).map( cell => [ JSON.stringify( cell ), cell ] ) );
	const jobs: ReferenceHandoff['jobs'] = options.handoff?.jobs ?? [];
	/** Parts of fixed surfaces the source was seen to close by itself (true) or keep shown (false), shared by every cell. */
	const passingParts = new Map<string, boolean>();
	/** Saved profiles this resumed run captures and observes again at every width. */
	const recapturedProfiles = new Set<string>();
	/** The earlier run stopped short of something only another load of the source can show. */
	const observationLost = ( url: string, profile: CaptureProfile, htmlPath: string ): boolean => {
		// The earlier run was stopped after it saved this profile's document and
		// before it froze its reference, which a reused profile never gets.
		// A cell the earlier run stopped observing when its budget ran out says
		// nothing about the source, only about that run. Reusing the saved
		// profile would carry the gap into every later resume, since a reused
		// profile is never observed again; recapture it so the cell is measured.
		// A width the profile no longer declares is not measured again.
		if ( options.resume?.interrupted && inSample( url ) && ! options.resume.entries.some( entry => entry.sourceUrl === url && entry.profile === profile.id ) ) return true;
		if ( options.resume?.entries.some( entry => entry.sourceUrl === url && entry.profile === profile.id &&
			( ! profile.referenceWidths || profile.referenceWidths.includes( entry.viewport ) ) &&
			( motionMismatch( entry ) || navigationTimedOut( entry ) || ( ! entry.readiness.ready && entry.readiness.reasons.includes( REFERENCE_BUDGET_EXCEEDED ) ) ) ) ) return true;
		// An entrance the saved document never saw play is that run's gap too:
		// the frozen cells cannot supply it, only another load can.
		try {
			const html = readFileSync( htmlPath, 'utf8' );
			if ( hasUnobservedViewportEntrance( html ) ) return true;
			// So is a ready cell whose startup pose never reached the document,
			// which would replay that width without one.
			const readyWidths = ( options.resume?.entries ?? [] ).filter( entry => entry.sourceUrl === url && entry.profile === profile.id && entry.state === 'baseline' &&
				entry.readiness.ready && entry.document && ( ! profile.referenceWidths || profile.referenceWidths.includes( entry.viewport ) ) ).map( entry => entry.viewport );
			if ( missesEntranceStartup( directory, url, profile.id, html, readyWidths ) ) return true;
		} catch {
			// A missing document is planned for capture already.
		}
		return false;
	};
	/** The saved DOM lacks form selects its own verified reference holds. */
	const missesFormSelects = ( url: string, profile: CaptureProfile, htmlPath: string ): boolean => {
		// Compare at the snapshot's own width, not a different responsive
		// layout. Keep the frozen evidence; recapture the incomplete input.
		const entry = options.resume?.entries.find( candidate => candidate.sourceUrl === url &&
			candidate.profile === profile.id && candidate.viewport === profile.width &&
			candidate.state === 'baseline' && candidate.readiness.ready && candidate.document );
		if ( ! entry?.document ) return false;
		try {
			const expected = formSelectCount( readReferenceArtifact( directory, entry.document ).toString() );
			return expected > 0 && formSelectCount( readFileSync( htmlPath, 'utf8' ) ) < expected;
		} catch {
			// Unavailable evidence cannot establish that the saved DOM is incomplete.
			return false;
		}
	};
	/** Inline observations with a load-dependent failure or a stalled image, for `reobserveUnready`. */
	const unready = new Map<string, ReferenceJob>();
	let reobserving = false;
	const checkpoint = ( receipt?: ReferenceArtifact ): void => {
		const state: ReferenceHandoff = {
			schema: REFERENCE_STAGE_SCHEMA, status: 'pending', captureId, sourceUrl, sourceUrls,
			adapterId: options.adapterId, trustedOrigins: options.trustedOrigins, options: { routeScope: options.routeScope, publicUrlsOnly: options.publicUrlsOnly,
				cleanupPolicy: options.cleanupPolicy, removeSelectors: options.removeSelectors, clientErrorShellSelectors: options.clientErrorShellSelectors, referenceSample: sampleLimit },
			sampledUrls: [ ...sampledUrls ], cells: [ ...cells.values() ], jobs, entries, receipt: receipt ?? options.handoff?.receipt,
		};
		writeFileSync( join( directory, 'reference-stage.json.tmp' ), `${ JSON.stringify( state, null, 2 ) }\n` );
		renameSync( join( directory, 'reference-stage.json.tmp' ), join( directory, 'reference-stage.json' ) );
	};
	// A run can be stopped at any time, and its saved routes are not captured
	// again. Keep their frozen cells as they come, not only when all are done.
	const saveProgress = (): void => {
		if ( options.defer || options.handoff ) return;
		const progress: Pick<FidelityReference, 'schema' | 'captureId' | 'sourceUrl' | 'entries' | 'interrupted'> & { scope: { cells: ReferenceCell[] } } = {
			schema: FIDELITY_REFERENCE_SCHEMA, captureId, sourceUrl, interrupted: true, scope: { cells: [ ...cells.values() ] }, entries,
		};
		const path = join( directory, REFERENCE_PROGRESS );
		mkdirSync( directory, { recursive: true } );
		writeFileSync( `${ path }.tmp`, `${ JSON.stringify( progress ) }\n` );
		renameSync( `${ path }.tmp`, path );
	};
	saveProgress();
	// Bounded sample: the entrypoint plus an even spread over the remaining
	// initial routes (spreadSample, entrypoint first), decided once here so the
	// choice is deterministic and holds whenever a route's capture runs. Routes
	// discovered later through linked-page expansion are outside the sample.
	// Unbounded (default) admits every route, including later discoveries.
	const sampleLimit = options.referenceSample;
	if ( sampleLimit !== undefined && ( ! Number.isInteger( sampleLimit ) || sampleLimit < 1 ) ) throw new Error( 'referenceSample must be a positive integer' );
	const sampledUrls = new Set( options.handoff?.sampledUrls ?? ( sampleLimit === undefined ? [] : spreadSample( [ ...new Set( [ sourceUrl, ...sourceUrls ] ) ], sampleLimit ) ) );
	const inSample = ( url: string ): boolean => sampleLimit === undefined || sampledUrls.has( url );
	const declare = ( url: string, profile: CaptureProfile ): void => {
		if ( ! inSample( url ) ) return;
		const widths = resolveReferenceWidths( profile );
		// An earlier run may have declared widths this profile no longer freezes.
		// Left in place, an unready one would stay pending on every resume.
		if ( options.resume ) {
			const dropped = ( item: { sourceUrl: string; profile?: string; viewport: number } ) => item.sourceUrl === url && item.profile === profile.id && ! widths.includes( item.viewport );
			for ( const [ key, cell ] of cells ) if ( dropped( cell ) ) cells.delete( key );
			for ( let index = entries.length - 1; index >= 0; index-- ) if ( dropped( entries[ index ]! ) ) entries.splice( index, 1 );
		}
		for ( const viewport of widths ) {
			const cell = { sourceUrl: url, profile: profile.id, viewport, state: 'baseline' };
			cells.set( JSON.stringify( cell ), cell );
		}
	};
	// A source can answer one stylesheet URL with different font files, only some
	// of which exist, or refuse a font once. A 4xx is therefore the source's own
	// limit only while no other page load of this capture rendered that face.
	const loadedFaces = new Set<string>();
	const servedFonts = new Set<string>();
	const loadsElsewhere = ( face: FailedFace ): boolean => ( face.key !== undefined && loadedFaces.has( face.key ) ) || face.urls.some( url => servedFonts.has( url ) );
	const faceId = ( face: FailedFace ): string => JSON.stringify( [ face.key ?? face.label, face.urls ] );
	/** Broken faces one page load has shown; a second load showing them too confirms the limit. */
	const suspectedFaces = new Set<string>();
	/** Faces that stayed unloaded through every retry; later cells do not repeat them. */
	const exhaustedFaces = new Set<string>();
	/** Unloaded faces of each cell, including cells accepted with a source limit. */
	const failedFaces = new WeakMap<ReferenceEntry, FailedFace[]>();
	/** Pictures some page load of this capture painted, by URL. A view without one lost it; the source did not. */
	const paintedImages = new Set<string>();
	/** Cells whose images only waited on requests the source never answered, or lost a picture of this capture: a fresh connection may get them. */
	const stalledImages = new WeakSet<ReferenceEntry>();
	/** Embeds that kept their loading notice in a second load too: that is what the source shows. */
	const alwaysLoadingEmbeds = new Set<string>();
	/** Cells already loaded once more for a stalled embed. */
	const embedRetried = new WeakSet<ReferenceCell>();
	/** Cells already loaded again because nothing played their entrances. */
	const entrancesRetried = new WeakSet<ReferenceCell>();
	/** Platform widgets a second load did not finish either: that is what the source shows. */
	const alwaysUnfinishedWidgets = new Set<string>();
	/** Cells already loaded once more for an unfinished platform widget. */
	const widgetRetried = new WeakSet<ReferenceCell>();
	/** Cells loaded once more because most of the captured text was absent, with the text every load so far lacked. */
	const absentText = new WeakMap<ReferenceCell, Set<string>>();
	/** Cells whose second load lacked text the first one had. */
	const textLost = new WeakSet<ReferenceCell>();
	const videoRetried = new WeakSet<ReferenceCell>();
	const describeFailedFace = ( face: FailedFace ): string =>
		`source font did not load${ loadsElsewhere( face ) ? ' although this capture loaded it elsewhere' : '' }: ${ face.label }${ face.urls.length ? ` (${ face.urls.join( ', ' ) })` : '' }`;
	const rejectFonts = ( entry: ReferenceEntry, faces: FailedFace[] ): void => {
		entry.readiness.ready = false;
		entry.readiness.fontsReady = false;
		delete entry.readiness.sourceBrokenFonts;
		entry.readiness.reasons.push( SOURCE_FONTS_UNREADY );
		entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...new Set( faces.slice( 0, 10 ).map( describeFailedFace ) ) ];
	};
	/** A cell accepted a broken face before another cell loaded it: withdraw its fallback-font evidence. */
	const withdrawContradictedFonts = (): void => {
		for ( const entry of entries ) {
			const faces = entry.readiness.fontsReady ? ( failedFaces.get( entry ) ?? [] ).filter( loadsElsewhere ) : [];
			if ( ! faces.length ) continue;
			rejectFonts( entry, faces );
			for ( const name of [ 'observation', 'screenshot', 'fullPageScreenshot', 'document' ] as const ) {
				if ( entry[ name ] ) rmSync( join( directory, entry[ name ].path ), { force: true } );
				delete entry[ name ];
			}
		}
	};
	/** Runtime faults capture itself met on a route, on any device. */
	const capturedFaults = new Map<string, Set<string>>();
	const recordCapturedFaults = ( url: string, errors: readonly string[] ): void => {
		const faults = capturedFaults.get( url ) ?? new Set<string>();
		for ( const error of errors ) if ( error.startsWith( 'source runtime error: ' ) ) faults.add( error );
		capturedFaults.set( url, faults );
	};
	for ( const job of jobs ) recordCapturedFaults( job.url, job.errors );
	// A source can throw on one load and not on the next. A reference view that
	// failed only on faults capture met on the same route, on another device, is
	// as complete as the views that inherit them. Devices finish in any order, so
	// this is settled once all of them have been observed.
	const admitCapturedFaults = (): void => {
		for ( const { sourceUrl: url, readiness, observation, document } of entries ) {
			const faults = capturedFaults.get( url );
			if ( readiness.ready || ! observation || ! document || ! readiness.reasons.length || ! readiness.reasons.every( reason => faults?.has( reason ) ) ) continue;
			readiness.diagnostics = [ ...new Set( [ ...readiness.diagnostics ?? [], ...readiness.reasons ] ) ];
			readiness.reasons = [];
			readiness.ready = true;
		}
	};
	const store = ( name: string, bytes: string | Buffer ): ReferenceArtifact => {
		const path = `reference/${ captureId }/${ name }`;
		mkdirSync( dirname( join( directory, path ) ), { recursive: true } );
		writeFileSync( join( directory, path ), bytes );
		return { path, sha256: digest( bytes ) };
	};
	return {
		declare,
		/** Routes outside this set were never navigated for reference evidence. */
		sampledSourceUrls: sampleLimit === undefined ? undefined : [ ...sampledUrls ] as readonly string[],
		requireUrls( urls: string[] ): void { sourceUrls = [ ...new Set( [ ...sourceUrls, ...urls ] ) ]; },
		/**
		 * `url` turned out to be a redirect alias of `target`: it has no document,
		 * so its declared cells are withdrawn and its sample slot moves to the
		 * route the receipt exports for it. An entrypoint that redirects still
		 * freezes the homepage.
		 */
		/** `url` has no document for `profile`; its declared cells for that profile are withdrawn. */
		withdraw( url: string, profile: string ): void {
			for ( const [ key, cell ] of cells ) if ( cell.sourceUrl === url && cell.profile === profile ) cells.delete( key );
		},
		alias( url: string, target: string ): void {
			for ( const [ key, cell ] of cells ) if ( cell.sourceUrl === url ) cells.delete( key );
			if ( sampleLimit !== undefined && sampledUrls.delete( url ) ) sampledUrls.add( target );
		},
		async observe( page: Page, url: string, device: string, errors: readonly string[] = [], browserProfile?: ReferenceEntry['browserProfile'], profile?: CaptureProfile, expectedBoundary?: ExternalBoundary, budgetMs?: number, accessGate?: AccessGateEvidence ): Promise<void> {
			// A bounded sample leaves unsampled routes without reference evidence:
			// no cells, no entries, and no reference page or context is opened.
			if ( ! options.resume && ! options.handoff && ! reobserving ) clearEntranceStartup( directory, url, device );
			if ( ! inSample( url ) ) return;
			const recipe = profile ?? { id: device, width: page.viewportSize()?.width ?? 1440, height: 900 };
			declare( url, recipe );
			// A recaptured document can freeze another slide. Replace every cell
			// for this profile rather than mixing references from two moments.
			const recapturedMotion = options.resume?.entries.some( entry => entry.sourceUrl === url && entry.profile === device && motionMismatch( entry ) );
			// The recaptured document learns its entrances' startup pose at each
			// width from these cells (collectViewportEntranceStartup), so a width
			// that is not observed again would replay without one.
			// An interrupted run can have frozen a page without saving its document.
			// Only a page captured again gets here, so its cells are replaced too.
			const recaptured = recapturedMotion || options.resume?.interrupted === true || recapturedProfiles.has( JSON.stringify( [ url, device ] ) );
			// Otherwise a resumed stage keeps its ready cells and replaces only the rest.
			const sameCell = ( entry: ReferenceEntry, cell: ReferenceCell ) => entry.sourceUrl === cell.sourceUrl && entry.profile === cell.profile && entry.viewport === cell.viewport;
			const referenceCells = [ ...cells.values() ].filter( cell => cell.sourceUrl === url && cell.profile === device && ! ( ( options.handoff || options.resume || reobserving ) && ! recaptured && entries.some( entry => entry.readiness.ready && ! motionMismatch( entry ) && sameCell( entry, cell ) ) ) );
			// Verified evidence outlives a second observation that comes back unready.
			// The new cell writes to the same paths, so hold the bytes its digests name.
			const verified: { entry: ReferenceEntry; files: { path: string; bytes: Buffer }[] }[] = [];
			for ( let index = entries.length - 1; index >= 0; index-- ) {
				if ( ! referenceCells.some( cell => sameCell( entries[ index ], cell ) ) ) continue;
				const [ replaced ] = entries.splice( index, 1 );
				if ( recapturedMotion || ! replaced.readiness.ready || motionMismatch( replaced ) ) continue;
				const artifacts = [ replaced.observation, replaced.document, replaced.screenshot, replaced.fullPageScreenshot ].filter( artifact => artifact !== undefined );
				try {
					verified.push( { entry: replaced, files: artifacts.map( artifact => ( { path: artifact.path, bytes: readReferenceArtifact( directory, artifact ) } ) ) } );
				} catch {
					// Evidence that no longer matches its digest is not worth keeping.
				}
			}
			recordCapturedFaults( url, errors );
			const job: ReferenceJob = { url, device, errors: [ ...errors ], browserProfile, profile: publicCaptureProfile( recipe ), boundary: expectedBoundary, motion: recordedSourceMotion( page ), accessGate };
			if ( options.defer ) {
				for ( let index = jobs.length - 1; index >= 0; index-- ) {
					if ( jobs[ index ].url === url && jobs[ index ].device === device ) jobs.splice( index, 1 );
				}
				jobs.push( job );
				checkpoint();
				return;
			}
			if ( referenceCells.length === 0 ) return;
			const finished = new Map<ReferenceCell, ReferenceEntry>();
			const timings = new Map<ReferenceCell, ViewTiming>();
			const resources = new Map<BrowserContext | Page, Promise<void> | undefined>();
			let stopped = false;
			// A long slideshow may take what is left of the observation budget,
			// less what the document and screenshots still need afterwards.
			const observedFrom = Date.now();
			const motionLimit = (): number => Math.max( MOTION_ALIGN_TIMEOUT_MS, Math.min( MOTION_ALIGN_LIMIT_MS, observedFrom + ( budgetMs ?? Infinity ) - MOTION_ALIGN_TIMEOUT_MS - Date.now() ) );
			const close = ( resource: BrowserContext | Page ): Promise<void> => {
				const closing = resources.get( resource ) ?? resource.close().catch( () => {} ).finally( () => { resources.delete( resource ); } );
				resources.set( resource, closing );
				return closing;
			};
			// Register each acquisition immediately. If it arrives after expiry,
			// the probe or the cell's finally block closes it instead.
			const own = <T extends BrowserContext | Page>( resource: T ): T => {
				resources.set( resource, undefined );
				return resource;
			};
			const publish = ( reason: string ) => {
				const published = referenceCells.map( ( cell ): ReferenceEntry => {
					const observed: ReferenceEntry = finished.get( cell ) ?? { ...cell, device, viewportHeight: 900, readiness: { ready: false, reasons: [ reason ] } };
					const kept = observed.readiness.ready ? undefined : verified.find( ( { entry } ) => sameCell( entry, cell ) );
					for ( const file of kept?.files ?? [] ) writeFileSync( join( directory, file.path ), file.bytes );
					return kept?.entry ?? observed;
				} );
				entries.push( ...published );
				if ( published.some( entry => loadDependent( entry ) || stalledImages.has( entry ) ) ) unready.set( JSON.stringify( [ url, device ] ), job );
				else unready.delete( JSON.stringify( [ url, device ] ) );
				saveProgress();
			};
			if ( budgetMs !== undefined && budgetMs < 1 ) {
				publish( REFERENCE_BUDGET_EXCEEDED );
				return;
			}
			let unfinishedReason = 'reference observation requires an independent page';
			const observeCells = async () => {
				const sourceContext = page.context();
				const browser = sourceContext.browser();
				// Capture resolves the preset before applying explicit context overrides.
				// References must use that same identity: mobile viewport metadata changes
				// clientWidth/clientHeight, which key the observed entrance startup poses.
				const preset = profile?.device ? ( await import( 'playwright' ) ).devices[ profile.device ] : undefined;
				const identity = preset || profile?.context ? replayBrowserIdentity( { ...preset, ...profile?.context } ) : undefined;
				if ( stopped ) return;
				// Bounded observation must never borrow (and potentially strand) the capture page.
				const independentContexts = budgetMs !== undefined && browser && profile;
				let supportsSiblingPages = Boolean( independentContexts );
				// Playwright exposes convenience ownership by rejecting newPage().
				if ( ! independentContexts ) {
					try {
						const probe = own( await sourceContext.newPage() );
						await close( probe );
						supportsSiblingPages = true;
					} catch { /* Convenience-owned contexts can only use the caller's page. */ }
				}
				if ( stopped || ( budgetMs !== undefined && ! supportsSiblingPages ) ) return;
				// Capture already prepared this document under this profile. Read
				// what that established before any cell can borrow (and navigate)
				// the capture page, so each width confirms it instead of redoing it.
				const { texts, paths } = await withEvaluateTimeout( page.evaluate( documentTexts, true ), 5_000 ).catch( orElse( { texts: [], paths: [] } ) );
				const capturedText = new Set( texts );
				for ( const image of await withEvaluateTimeout( page.evaluate( paintedImageUrls, undefined ), 5_000 ).catch( orElse( [] ) ) ) paintedImages.add( image );
				// Whether this source finishes loading at all, and every picture it then shows, icons too.
				const sourceFinishes = await withEvaluateTimeout( page.evaluate( () => document.readyState === 'complete' ), 5_000 ).catch( orElse( false ) );
				const shownImages = new Set( await withEvaluateTimeout( page.evaluate( paintedImageUrls, 1 ), 5_000 ).catch( orElse( [] ) ) );
				const capturedTextPaths = new Map( texts.map( ( text, index ) => [ text, paths[ index ]! ] ) );
				const preparation = options.readPreparation ? await options.readPreparation( page ).catch( orElse( undefined ) ) : undefined;
				if ( stopped ) return;
				const observeCell = async ( cell: ReferenceCell, timing: ViewTiming, retry = false ): Promise<ReferenceEntry> => {
					const steps = timing.ledger;
					steps.enter( 'context' );
					// Waits that keep their own bound; settleDocument and its siblings report through the page.
					const timedWait = async <T>( name: string, boundMs: number, wait: Promise<T> ): Promise<T> => {
						const from = Date.now();
						const result = await wait;
						const ms = Date.now() - from;
						steps.wait( name, { reason: ms >= boundMs ? 'deadline' : 'quiet', ms } );
						return result;
					};
					const readiness = Object.assign( steps.wait, { part: steps.part } );
					const viewport = cell.viewport;
					const entry: ReferenceEntry = { sourceUrl: url, viewport, viewportHeight: 900, device, profile: device, context: identity, state: 'baseline', readiness: { ready: false, reasons: [] } };
					let referencePage: Page | undefined;
					let ownedResource: BrowserContext | Page | undefined;
					let stopImageRequests: (() => void) | undefined;
					let runtimeErrors: Awaited< ReturnType< typeof watchSourceRuntimeErrors > > | undefined;
					// A fault observed by capture is inherited source behaviour, even
					// when another readiness check rejects this cell. Only the same
					// main-frame message may inherit; reference-only faults still block.
					const recordRuntimeErrors = (): void => {
						const settled = runtimeErrors?.settle();
						runtimeErrors?.dispose(); runtimeErrors = undefined;
						const diagnostics = new Set( entry.readiness.diagnostics );
						for ( const diagnostic of settled?.diagnostics ?? [] ) diagnostics.add( diagnostic );
						for ( const reason of [ ...( settled?.reasons ?? [] ), ...errors ] ) {
							if ( reason.startsWith( 'source runtime error: ' ) && errors.includes( reason ) ) diagnostics.add( reason );
							else if ( ! entry.readiness.reasons.includes( reason ) ) entry.readiness.reasons.push( reason );
						}
						if ( diagnostics.size ) entry.readiness.diagnostics = [ ...diagnostics ];
					};
					const rendererCrash = () => entry.readiness.reasons.push( 'source renderer crashed' );
					// Capture's navigation rejection, applied to every main-frame document
					// this cell loads: a challenge reached by redirect or by a later script
					// navigation is never frozen as the route's reference.
					let rejectedDocument: string | undefined;
					const documentResponse = ( response: Response ) => {
						if ( response.status() >= 400 && response.request().isNavigationRequest() && response.frame() === referencePage?.mainFrame() )
							rejectedDocument ??= `Reference navigation ${ rejectedNavigationReason( response.status(), response.headers() ) }`;
					};
					const freeze = ( name: string, bytes: string | Buffer ): ReferenceArtifact => {
						if ( rejectedDocument ) throw new Error( rejectedDocument );
						return store( name, bytes );
					};
					let releaseNavigation: (() => Promise<void>) | undefined;
					let releaseMotion: (() => Promise<void>) | undefined;
					let releaseSurfaces: (() => Promise<void>) | undefined;
					let navigationUrl = url;
					let placingAccessGate = Boolean( accessGate );
					const checkAccessGate = async () => {
						if ( ! await withEvaluateTimeout( reassertAccessGatePlaceholder( referencePage! ), 5_000 ).catch( () => false ) ) throw new Error( 'source access-gate placeholder lost' ); // failure-class: operational
					};
					try {
						if ( identity?.screen && ! browser ) throw new Error( 'Preset screen replay requires a source browser context' );
						if ( browser && supportsSiblingPages && profile ) {
							// Page.setViewportSize resets screen even on an explicitly screened
							// device context. Give every reference cell its own context at the
							// target viewport; session state stays runtime-only, never in entry.
							const storageState = await sourceContext.storageState();
							if ( stopped ) return entry;
							const referenceContext = own( await browser.newContext( { ...identity, viewport: { width: viewport, height: 900 },
								storageState, ignoreHTTPSErrors: true, ...SOURCE_CONTEXT_POLICY,
							} ) );
							ownedResource = referenceContext;
							if ( stopped ) return entry;
							await installProbeIntrinsics( referenceContext );
							await shareSourceTraffic( sourceContext, referenceContext );
							await referenceContext.addInitScript( "if(typeof globalThis.__name==='undefined')globalThis.__name=function(fn){return fn;};" );
							referencePage = await referenceContext.newPage();
							reportReadiness( referencePage, readiness, options.telemetryRequest );
						} else {
							// Fresh siblings avoid resize/scroll history. Convenience-owned
							// contexts borrow serially; after sibling support is proven,
							// acquisition failures stay per-cell rather than borrowing concurrently.
							referencePage = supportsSiblingPages ? await sourceContext.newPage() : page;
							if ( supportsSiblingPages ) {
								ownedResource = own( referencePage );
								if ( stopped ) return entry;
								reportReadiness( referencePage, readiness, options.telemetryRequest );
							}
							await setObservationViewport( referencePage, { width: viewport, height: 900 } );
						}
						steps.enter( 'navigate' );
						attributeSourceDocuments( referencePage, retry ? 'retry' : `reference-${ viewport }`, url );
						referencePage.on( 'response', documentResponse );
						if ( retry || expectedBoundary ) requireFreshSourceDocument( referencePage.context(), accessGate?.shell ?? url );
						if (expectedBoundary) {
							const navigation = await navigateSlowSourceDocument(referencePage, url, {publicUrlsOnly: options.publicUrlsOnly, routeScope: options.routeScope ?? expectedBoundary.routeScope});
							if ( stopped ) return entry;
							if (!navigation.boundary || !browserProfile) throw new Error('Reference external boundary or browser profile unproven');
							entry.outcome = storeExternalBoundary(directory, navigation.boundary, viewport, browserProfile);
							if (boundaryIdentity(entry.outcome) !== boundaryIdentity(expectedBoundary)) throw new Error('Reference external outcome disagrees with capture');
							entry.browserProfile = browserProfile;
							entry.readiness.reasons.push(...errors);
							entry.readiness.ready = entry.readiness.reasons.length === 0;
							return entry;
						}
						// Only completed browser image requests prove settled HTTP breakage.
						// A response alone is insufficient: its body may still fail in transit.
						const imageStatuses = new WeakMap<Request, number>();
						const brokenImages = new Map<string, number>();
						// A successful response whose body is still arriving is progress,
						// not failure: large images on slow origins outlast the base window.
						const streamingImages = new Set<string>();
						const downloadedImages = new Set<string>();
						// Requests the source has not answered at all, not even with an error.
						const unansweredImages = new Set<string>();
						// A font face fails on its HTTP status alone (Chromium aborts the
						// body), so a non-retryable 4xx response is settled breakage: the
						// source paints the fallback too, a source limit rather than pending.
						const brokenFonts = new Map<string, SourceBrokenFont>();
						const fontResponses = new WeakMap<Request, string>();
						const unansweredFonts = new Set<Request>();
						const imageRequested = ( request: Request ) => { if ( request.resourceType() === 'image' ) { brokenImages.delete( request.url() ); downloadedImages.delete( request.url() ); unansweredImages.add( request.url() ); } else if ( request.resourceType() === 'font' ) { brokenFonts.delete( request.url() ); unansweredFonts.add( request ); } };
						// Stylesheet responses by requested URL: a cross-origin sheet's
						// font faces are read from its text (sourceFontLimits).
						const stylesheets = new Map<string, Response>();
						const imageResponse = ( response: Response ) => {
							const status = response.status();
							unansweredFonts.delete( response.request() );
							if ( response.request().resourceType() === 'stylesheet' ) {
								let request: Request | null = response.request();
								while ( request ) { stylesheets.set( request.url(), response ); request = request.redirectedFrom(); }
							}
							if ( response.request().resourceType() === 'font' && settledClientError( status ) ) brokenFonts.set( response.url(), { url: response.url(), status } );
							if ( response.request().resourceType() === 'font' && response.ok() ) fontResponses.set( response.request(), response.url() );
							if ( response.request().resourceType() !== 'image' ) return;
							unansweredImages.delete( response.request().url() );
							imageStatuses.set( response.request(), response.status() );
							if ( response.status() < 400 ) streamingImages.add( response.request().url() );
						};
						const imageFinished = ( request: Request ) => {
							const font = fontResponses.get( request );
							if ( font ) servedFonts.add( font );
							if ( request.resourceType() === 'image' && streamingImages.delete( request.url() ) ) downloadedImages.add( request.url() );
							const status = imageStatuses.get( request );
							if ( status !== undefined && settledClientError( status ) ) brokenImages.set( request.url(), status );
						};
						const imageFailed = ( request: Request ) => { unansweredFonts.delete( request ); if ( request.resourceType() === 'image' ) { streamingImages.delete( request.url() ); unansweredImages.delete( request.url() ); } };
						referencePage.on( 'request', imageRequested );
						referencePage.on( 'response', imageResponse );
						referencePage.on( 'requestfinished', imageFinished );
						referencePage.on( 'requestfailed', imageFailed );
						const corsBlockedFonts = new Map<string, SourceBrokenFont>();
						const orbBlockedImages = new Map<string, number>();
						const awaitingFontStatus = new Map<string, string>();
						const stopBlockedResources = await watchBlockedResources( referencePage, corsBlockedFonts, orbBlockedImages, awaitingFontStatus );
						stopImageRequests = () => {
							stopBlockedResources();
							referencePage!.off( 'request', imageRequested );
							referencePage!.off( 'response', imageResponse );
							referencePage!.off( 'requestfinished', imageFinished );
							referencePage!.off( 'requestfailed', imageFailed );
						};
						// A borrowed capture page already tracks its own stylesheet loads.
						if ( referencePage !== page ) {
							await referencePage.addInitScript( observeStylesheetLoadErrors );
							trackStylesheetLoads( referencePage );
						}
						await options.initializePage?.(referencePage);
						if ( stopped ) return entry;
						runtimeErrors = await watchSourceRuntimeErrors( referencePage );
						referencePage.on( 'crash', rendererCrash );
						await referencePage.addInitScript( observeViewportEntrances );
						await referencePage.addInitScript( observeMotionHold );
						await referencePage.addInitScript( observeFramedStills );
						await referencePage.addInitScript( observeViewportWork );
						await referencePage.addInitScript( observeAuthoredClasses );
						let referencePolicy = options.cleanupPolicy ?? cleanupPolicy();
						if ( url !== 'about:blank' ) {
							// Capture's own load of this route already carries the document
							// this cell observes, and the still-fresh scripts, styles and
							// fonts it renders from. A retry, and an external boundary (above), exist to
							// question that load, so they ask the source.
							if ( ! retry ) {
								reuseSourceDocument( page, referencePage );
								await shareResourceReplay( page, referencePage );
							}
							const shell = accessGate?.shell ? await openAccessGateShell( referencePage, url, { shell: accessGate.shell, publicUrlsOnly: options.publicUrlsOnly } ) : undefined;
							const navigation = ! shell && ( options.routeScope || options.initializePage ) ? await navigateSlowSourceDocument( referencePage, url, { publicUrlsOnly: options.publicUrlsOnly, routeScope: options.routeScope } ) : undefined;
							if ( navigation?.slow ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], `${ SOURCE_NAVIGATION_SLOW }: document did not arrive within the ${ navigation.slow.budgetMs }ms navigation budget (${ navigation.slow.error }); delivered on the single slow-source retry with a ${ navigation.slow.retryBudgetMs }ms budget` ];
							if ( navigation?.boundary || navigation?.redirectedTo ) throw new Error( 'Reference document changed its route ownership or identity' );
							// Match capture navigation: bounded layout, media and font checks
							// below own readiness, not the load event of every resource.
							const releaseDocuments = navigation || shell ? undefined : await routeSourceDocuments( referencePage );
							const response = shell?.response ?? ( navigation ? navigation.response : await referencePage.goto( url, { waitUntil: 'domcontentloaded', timeout: 60_000 } ).finally( releaseDocuments ) );
							if ( response && ! response.ok() ) throw new Error( `Reference navigation ${ rejectedNavigationReason( response.status(), response.headers() ) }` );
							if ( ! shell ) navigationUrl = navigationDocumentUrl( url, response?.url() ?? url, Boolean( response?.request().redirectedFrom() ) );
							// Same host residue capture removed from this response, so the
							// frozen screenshot and the captured DOM agree.
							const served = await Promise.resolve().then( () => response?.text() ).catch( () => undefined );
							referencePolicy = cleanupPolicyForResponse( referencePolicy, response, served ?? '' );
						}
						releaseNavigation = await lockMainFrameNavigation(referencePage, () => { entry.readiness.reasons.push('source route drift'); }, true);
						if ( accessGate ) {
							await withEvaluateTimeout( applySourceCleanup( referencePage, referencePolicy ), 5_000 );
							await placeAccessGatePlaceholder( referencePage, url, accessGate, 5_000 );
							await checkAccessGate();
							placingAccessGate = false;
						}
						entry.userAgent = await referencePage.evaluate( () => navigator.userAgent );
						entry.deviceScaleFactor = await referencePage.evaluate( () => window.devicePixelRatio );
						entry.browserProfile = browserProfile;
						if ( ! browserProfile ) entry.readiness.reasons.push( 'source browser profile unproven' );
						// Observation measures computed styles: a sheet still loading (or one
						// whose request failed) would freeze the unstyled document as the source.
						steps.enter( 'stylesheets' );
						await timedWait( 'stylesheets', STYLESHEET_READY_TIMEOUT_MS, unappliedStylesheets( referencePage, STYLESHEET_READY_TIMEOUT_MS ) );
						const closedSurfaces = new Set<string>();
						const closeOpenedSurfaces = async ( held = false ) => {
							const surfaces = [ ...await closeOpenedFixedSurfaces( referencePage! ), ...await closePassingSurfaceParts( referencePage!, passingParts, ! held ) ];
							for ( const surface of surfaces ) closedSurfaces.add( surface );
							return surfaces.length > 0;
						};
						releaseSurfaces = () => reopenFixedSurfaces( referencePage! ).catch( () => {} );
						steps.enter( 'stable' );
						const pinnedPoses = new Set<string>();
						const capturedStills = recordedSourceMotion( page )?.stills ?? [];
						const unfinished = new Set<string>();
						let fontDeadline = 0;
						const observation = await observePage( referencePage, url, viewport, 0, null, referencePolicy, async () => {
							steps.enter( 'late-content' );
							const absentBefore = absentText.get( cell );
							const absent = referencePage === page ? undefined : await loadCapturedText( referencePage!, capturedText, capturedTextPaths, ! retry, absentBefore, timing );
							if ( absent ) {
								absentText.set( cell, new Set( absent.filter( text => ! absentBefore || absentBefore.has( text ) ) ) );
								if ( ! absentBefore ) throw new Error( SOURCE_TEXT_ABSENT );
								// This width shows that text: an earlier load had it. The page was not there yet.
								if ( absent.some( text => ! absentBefore.has( text ) ) ) {
									textLost.add( cell );
									throw new Error( SOURCE_TEXT_ABSENT );
								}
								entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], SOURCE_TEXT_ABSENT ];
							}
							steps.enter( 'prepare' );
							await applyCaptureRemovals( referencePage!, { removeSelectors: options.removeSelectors, prepare: options.prepareCapture, ctx: { url, viewport: device, preparation, unfinished: widget => { unfinished.add( widget ); } } } );
							// Scrolling and adapter preparation can swap a decoded image's
							// rendition. Settle that request before measuring the baseline;
							// the strict check below still rejects failures/timeouts.
							steps.enter( 'images' );
							await timedWait( 'swapped-images', SOURCE_DEADLINES.swappedMs, waitForImages( referencePage!, SOURCE_DEADLINES.swappedMs ) );
							reportReadinessMilestone( referencePage!, 'after-swapped-images' );
							steps.enter( 'videos' );
							const lateVideos = await startAutoplayVideos( referencePage! );
							if ( lateVideos.length ) {
								const reason = `${ SOURCE_VIDEO_UNREADY }: ${ lateVideos.join( ', ' ) }`;
								if ( ! videoRetried.has( cell ) ) {
									videoRetried.add( cell );
									throw new Error( reason );
								}
								entry.readiness.reasons.push( reason );
							}
							// Stability bounds its font wait tightly; a face still in
							// flight for painted text gets longer before it is measured.
							steps.enter( 'fonts' );
							fontDeadline = Date.now() + FONT_READY_TIMEOUT_MS;
							await timedWait( 'fonts', FONT_READY_TIMEOUT_MS, fontsFinishLoading( referencePage! ) );
							const frameFont = await timedWait( 'frame-fonts', SOURCE_DEADLINES.frameFontMs, frameFontsFinishLoading( referencePage!, SOURCE_DEADLINES.frameFontMs ) );
							if ( frameFont && referencePage !== page ) throw new Error( `${ SOURCE_PAGE_UNFINISHED }: font ${ frameFont } of an embedded frame` );
							steps.enter( 'measure' );
							if ( await restoreFramedStills( referencePage!, capturedStills ) ) await waitForImages( referencePage!, SOURCE_DEADLINES.swappedMs );
							// A consent banner can mount after the last dismissal.
							await dismissOverlays( referencePage!, { kinds: COMPARED_OVERLAY_KINDS } );
							if ( await closeOpenedSurfaces() ) await settleTransitions( referencePage! );
							await releaseScriptedFocus( referencePage! );
							if ( options.engagementStats ) await emptyEngagementStats( referencePage!, options.engagementStats );
							// Scripted motion is measured at the pose capture exported.
							const { poses, moving = [] } = recordedSourceMotion( page ) ?? {};
							if ( poses ) for ( const path of await pinCapturedPoses( referencePage!, poses, [ ...moving, ...await readScriptedMotion( referencePage! ) ] ) ) pinnedPoses.add( path );
							if ( accessGate ) await checkAccessGate();
						}, true, referencePage === page, {
							visitCssEntrances: referencePage !== page ? 'source' : undefined,
							// Mark the initial pose where capture marks it, once the document
							// is stable, so a surface the page opens later freezes as export
							// restores it. A borrowed capture page keeps capture's own mark.
							onStable: async () => {
								if ( referencePage !== page ) {
									steps.enter( 'late-load' );
									const outstanding = await waitForLateLoad( referencePage!, sourceFinishes, shownImages );
									if ( outstanding ) throw new Error( `${ SOURCE_PAGE_UNFINISHED }: ${ outstanding }` );
								}
								steps.enter( 'clean' ); reportReadinessPart( referencePage!, 'scroll-classes' ); await markInitialScrollClasses( referencePage! );
							},
						} );
						if ( referencePage !== page && ! widgetRetried.has( cell ) && [ ...unfinished ].some( widget => ! alwaysUnfinishedWidgets.has( widget ) ) ) {
							widgetRetried.add( cell );
							throw new Error( `${ SOURCE_WIDGET_UNFINISHED }: ${ [ ...unfinished ].join( ', ' ) }` );
						}
						for ( const widget of unfinished ) alwaysUnfinishedWidgets.add( widget );
						if ( unfinished.size ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...[ ...unfinished ].map( widget => `${ SOURCE_WIDGET_UNFINISHED }: ${ widget }` ) ];
						// A widget whose load stalled shows its spinner, not the source. Only
						// another load can tell that from a notice that never goes away.
						const stalled = await stalledEmbeds( referencePage );
						if ( ! embedRetried.has( cell ) && stalled.some( embed => ! alwaysLoadingEmbeds.has( embed ) ) ) {
							embedRetried.add( cell );
							throw new Error( `${ SOURCE_EMBED_STALLED }: ${ stalled.join( ', ' ) }` );
						}
						for ( const embed of stalled ) alwaysLoadingEmbeds.add( embed );
						if ( stalled.length ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...stalled.map( embed => `${ SOURCE_EMBED_STALLED }: ${ embed }` ) ];
						// The script that plays the entrances can fail to start on one load.
						// The frozen page then lacks every pose the copy replays. When the
						// capture page never played one either, the source holds them itself.
						if ( referencePage !== page && ! await playsNoCssEntrance( page ) ) {
							const unwatched = await unwatchedCssEntrances( referencePage );
							const held = `${ SOURCE_ENTRANCES_UNWATCHED }: ${ unwatched.slice( 0, 5 ).join( ', ' ) }`;
							if ( unwatched.length && ! entrancesRetried.has( cell ) ) {
								entrancesRetried.add( cell );
								throw new Error( held );
							}
							if ( unwatched.length ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], held ];
						}
						steps.enter( 'images' );
						// What paints now; rotation between here and the frozen moment counts too.
						const capturedMotion = recordedSourceMotion( page );
						const paintedEarlier: string[][] = capturedMotion ? [ await readPaintedTokens( referencePage ) ] : [];
						const cleanup = await readSourceCleanup( referencePage );
						entry.readiness.cleanup = cleanup;
						if ( cleanup.failures.length || cleanup.residual ) entry.readiness.reasons.push( 'source cleanup incomplete' );
						// Freeze the same route identity capture accepts: query/hash
						// renditions do not become different origin/path documents.
						if ( isRouteDrift( referencePage.url(), navigationUrl ) ) entry.readiness.reasons.push( 'source route drift' );
						const reachabilityKey = await installImageReachability( referencePage );
						// Poll rather than sample once: under load an in-flight image can
						// finish moments after the cleanup pass, and app re-renders can
						// replace an already-loaded <img> with a fresh, still-decoding one.
						// Network failures and never-loading images still time out as unready. Polls
						// through page.evaluate so the probe realm protects it from source
						// globals; waitForFunction would run against the page's own realm.
						// An <img> with no src or srcset has no resource to settle; it renders
						// its alt box. Lazy loaders may still assign one, so it gets the whole
						// deadline, but alone it does not make the source unready.
						// A failed image shrinks to its alt text, so its box does not say how much
						// it left out: a picture this capture painted elsewhere is lost at any size.
						const unsettledImages = () => referencePage!.evaluate( ( { key, broken, painted } ) => {
							const unreachable = ( window as unknown as Record<symbol, ( image: HTMLImageElement ) => boolean> )[ Symbol.for( key ) ];
							const isLost = ( image: HTMLImageElement ) => image.complete && ! image.naturalWidth && image.checkVisibility() && painted.includes( image.currentSrc || image.src );
							return [ ...document.images ].filter( image => {
								const rect = image.getBoundingClientRect();
								return ! ( ( ( rect.width <= 50 || rect.height <= 50 ) && ! isLost( image ) ) || unreachable( image ) || ( image.complete && ( image.naturalWidth > 0 || broken.some( item => item.url === ( image.currentSrc || image.src ) ) ) ) );
							} ).map( image => ( { complete: image.complete, lost: isLost( image ), url: image.currentSrc || image.getAttribute( 'src' )?.trim() || image.getAttribute( 'srcset' )?.trim() || '', alt: image.alt,
								// currentSrc stays empty until bytes arrive, so list every URL this image may have requested.
								requests: image.currentSrc ? [ image.currentSrc ] : [ ...image.getAttribute( 'src' )?.trim() ? [ image.src ] : [],
									...[ image, ...image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ].flatMap( element => [ ...element.srcset.matchAll( /(?:^|,)\s*([^\s,]\S*[^\s,]|[^\s,])/g ) ].map( match => URL.parse( match[ 1 ], document.baseURI )?.href ?? '' ) ) ],
							} ) );
						}, { key: reachabilityKey, broken: [ ...brokenImages, ...orbBlockedImages ].map( ( [ url, status ] ) => ( { url, status } ) ), painted: [ ...paintedImages ] } );
						// Only images whose download is visibly progressing earn the
						// longer bound; unstarted, failed and stalled ones keep the base window.
						const mediaStart = Date.now();
						const isStreaming = ( image: { requests: string[] } ) => image.requests.some( request => streamingImages.has( request ) );
						const isUnanswered = ( image: { requests: string[] } ) => image.requests.some( request => unansweredImages.has( request ) );
						// Network completion can overtake the renderer's pending snapshot.
						// Keep the stream window through decode, but not for a broken element.
						const progressing = ( images: { complete: boolean; url: string; requests: string[] }[] ) => images.some( image => image.url ) && images.every( image => ! image.url || ( ! image.complete && ( isStreaming( image ) || image.requests.some( request => downloadedImages.has( request ) ) ) ) );
						let unsettled = await unsettledImages();
						// A lazy image mounted since the last wait has not been requested yet.
						if ( unsettled.length ) {
							await timedWait( 'swapped-images', SOURCE_DEADLINES.swappedMs, waitForImages( referencePage, SOURCE_DEADLINES.swappedMs ) );
							unsettled = await unsettledImages();
						}
						let basePassed = false;
						while ( unsettled.length ) {
							const elapsed = Date.now() - mediaStart;
							if ( elapsed >= SOURCE_DEADLINES.readyMs ) {
								if ( elapsed >= SOURCE_DEADLINES.streamMs || ! progressing( unsettled ) ) break;
								if ( ! basePassed ) {
									basePassed = true;
									reportReadinessMilestone( referencePage, 'stream-images' );
								}
							}
							await referencePage.waitForTimeout( 250 );
							unsettled = await unsettledImages();
						}
						steps.wait( 'images', { reason: unsettled.length ? 'deadline' : 'quiet', ms: Date.now() - mediaStart } );
						const pending = unsettled.filter( image => image.url );
						const mediaReady = ! pending.length;
						if ( ! mediaReady ) {
							const waited = `${ Math.round( ( Date.now() - mediaStart ) / 1000 ) }s`;
							// A failed, refused or never requested image would leave a
							// fresh load just as unready, so any of those rules it out,
							// unless another load of this capture got that very picture.
							if ( pending.some( image => image.lost || isUnanswered( image ) ) && pending.every( image => image.lost || isUnanswered( image ) || isStreaming( image ) ) ) stalledImages.add( entry );
							entry.readiness.reasons.push( SOURCE_IMAGES_UNREADY );
							entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...pending.slice( 0, 10 ).map( image => image.lost ? `source image did not load although this capture loaded it elsewhere: ${ image.url }` : isStreaming( image )
								? `source image still downloading after ${ waited }: ${ image.url }`
								: isUnanswered( image ) ? `source image unanswered after ${ waited }: ${ image.url }` : `source image pending or failed: ${ image.url }` ) ];
						}
						entry.readiness.mediaReady = mediaReady;
						for ( const image of await referencePage.evaluate( paintedImageUrls, undefined ) ) paintedImages.add( image );
						if ( capturedMotion ) paintedEarlier.push( await readPaintedTokens( referencePage ) );
						const sourceBrokenImages = await referencePage.evaluate( broken => broken.filter( item => [ ...document.images ].some( image => image.complete && image.naturalWidth === 0 && ( image.currentSrc || image.src ) === item.url ) ), [ ...brokenImages, ...orbBlockedImages ].map( ( [ url, status ] ) => ( { url, status } ) ) );
						if ( sourceBrokenImages.length ) entry.readiness.sourceBrokenImages = sourceBrokenImages;
						steps.enter( 'fonts' );
						const unloadedFamilies = [ ...new Set( observation.typography?.filter( text => ! text.loaded ).map( text => text.fontFamily ) ) ];
						const sheets: Record<string, { text: string; base: string }> = {};
						let unanswered: Set<string>;
						let awaitingStatus: Set<string>;
						const readFontLimits = () => {
							unanswered = new Set( [ ...unansweredFonts ].map( request => request.url() ) );
							awaitingStatus = new Set( awaitingFontStatus.values() );
							const broken = [ ...brokenFonts.values(), ...corsBlockedFonts.values() ].filter( font => ! unanswered.has( font.url ) );
							return referencePage!.evaluate( sourceFontLimits, { families: unloadedFamilies, broken, sheets } );
						};
						let fontLimits = await readFontLimits();
						if ( ( ! fontLimits.settled || fontLimits.unattributed ) && fontLimits.unreadable.length ) {
							for ( const href of fontLimits.unreadable ) {
								const response = stylesheets.get( href );
								const text = response?.ok() ? await response.text().catch( () => undefined ) : undefined;
								if ( text !== undefined ) sheets[ href ] = { text, base: response!.url() };
							}
							if ( Object.keys( sheets ).length ) fontLimits = await readFontLimits();
						}
						// A renderer sample and its HTTP evidence can cross in transit. Use the
						// same font deadline, and refresh both until the face and its sources settle.
						while ( ! fontLimits.settled && Date.now() < fontDeadline && fontLimits.failed.some( face => ! face.broken && ( face.loading || face.urls.some( url => unanswered.has( url ) || awaitingStatus.has( url ) ) ) ) ) {
							await referencePage.waitForTimeout( Math.min( 50, Math.max( 0, fontDeadline - Date.now() ) ) );
							const next = await withEvaluateTimeout( readFontLimits(), Math.max( 1, fontDeadline - Date.now() ) ).catch( orElse( undefined ) );
							if ( ! next ) break;
							fontLimits = next;
						}
						for ( const key of fontLimits.loaded ) loadedFaces.add( key );
						failedFaces.set( entry, fontLimits.failed );
						const unconfirmed = fontLimits.failed.filter( face => face.broken && ( loadsElsewhere( face ) || ! suspectedFaces.has( faceId( face ) ) ) );
						for ( const face of unconfirmed ) suspectedFaces.add( faceId( face ) );
						if ( ! fontLimits.settled || unconfirmed.length ) {
							// Fallback-font pixels are not the source: freeze none of them.
							rejectFonts( entry, fontLimits.settled ? unconfirmed : fontLimits.failed );
							return entry;
						}
						if ( fontLimits.broken.length ) entry.readiness.sourceBrokenFonts = fontLimits.broken;
						entry.readiness.fontsReady = true;
						const stem = `${ digest( url ).slice( 0, 24 ) }-${ digest( device ).slice( 0, 12 ) }-${ viewport }`;
						entry.viewportMeta = await referencePage.evaluate( () => document.querySelector( 'meta[name="viewport"]' )?.getAttribute( 'content' ) ?? undefined );
						if ( stopped ) return entry;
						entry.observation = freeze( `${ stem }.json`, JSON.stringify( observation ) );
						steps.enter( 'settle' );
						// The screenshots hold every video at its first frame. Hold it before
						// admission too: a player redrawing its progress UI from playback
						// would otherwise keep the document changing for the whole clip, and
						// the frozen document would describe a moment the screenshots never show.
						await holdVideoFrames( referencePage );
						// A counter whose response arrived after the measurement is back.
						if ( options.engagementStats ) await emptyEngagementStats( referencePage, options.engagementStats );
						// Match capture's finite end pose without masking perpetual motion.
						await referencePage.evaluate( finishDocumentAnimations, false );
						const admission = { quietMs: 500, timeoutMs: 5_000, animations: true };
						let stability = await settleDocument( referencePage, 'reference-admission', admission );
						// A consent banner can also mount after the measurement, while the page settles.
						if ( ( await dismissOverlays( referencePage, { kinds: COMPARED_OVERLAY_KINDS } ) ).length ) stability = await settleDocument( referencePage, 'reference-admission', admission );
						if ( stability.reason !== 'quiet' ) entry.readiness.reasons.push( SOURCE_UNSETTLED );
						for ( const path of await pinCapturedPoses( referencePage, capturedMotion?.poses, stability.excludedMotion ?? [] ) ) pinnedPoses.add( path );
						// Motion with no pose to share is left out of the rasters instead.
						const excludedMotion = stability.excludedMotion?.filter( selector => ! pinnedPoses.has( selector ) ) ?? [];
						if ( pinnedPoses.size || excludedMotion.length ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [],
							...[ ...pinnedPoses ].map( selector => `source scripted motion held at its captured pose: ${ selector }` ),
							...excludedMotion.map( selector => `source perpetual motion excluded: ${ selector }` ) ];
						// Document and screenshots describe one held moment, the one capture
						// serialized: an autoplaying carousel shows the captured slide (#2007).
						steps.enter( 'motion' );
						// Learn now whether a part shown since the measurement passes: held timers cannot say.
						await closeOpenedSurfaces();
						const alignedFrom = Date.now();
						const motion = await alignSourceMotion( referencePage, capturedMotion, paintedEarlier, MOTION_ALIGN_TIMEOUT_MS, MOTION_ALIGN_TIMEOUT_MS, { limitMs: motionLimit() } );
						releaseMotion = motion.release;
						await applyPinnedPoses( referencePage );
						// A player can replace its still after the measurement too.
						await restoreFramedStills( referencePage, capturedStills );
						if ( capturedMotion ) steps.wait( 'motion', { reason: motion.held && motion.disagreement.length ? 'deadline' : 'quiet', ms: Date.now() - alignedFrom } );
						// The held page cannot reopen what closes now.
						// A surface closed at the measurement can have reopened since, and one
						// the page closed itself can still be fading, so always let the fade end.
						await closeOpenedSurfaces( true );
						// A script can also have set focus again since the measurement.
						await releaseScriptedFocus( referencePage );
						await settleTransitions( referencePage );
						if ( closedSurfaces.size ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...[ ...closedSurfaces ].map( surface => `source surface opened after load closed as exported: ${ surface }` ) ];
						// The mark's attributes are capture bookkeeping, not source markup.
						if ( referencePage !== page ) await referencePage.evaluate( attribute => { for ( const node of document.querySelectorAll( `[${ attribute }]` ) ) node.removeAttribute( attribute ); }, INITIAL_SCROLL_CLASS_ATTRIBUTE );
						if ( motion.disagreement.length ) {
							entry.readiness.reasons.push( SOURCE_MOTION_DISAGREES );
							entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], `${ SOURCE_MOTION_DISAGREES } after ${ Math.round( ( Date.now() - alignedFrom ) / 1000 ) }s: ${ motion.disagreement.slice( 0, 5 ).join( ', ' ) }` ];
						}
						steps.enter( 'document' );
						const unapplied = await unappliedStylesheets( referencePage, 0 );
						if ( unapplied.length ) {
							entry.readiness.reasons.push( SOURCE_STYLESHEETS_UNAPPLIED );
							entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...unapplied.slice( 0, 10 ).map( href => `source stylesheet pending or failed: ${ href }` ) ];
						}
						if ( accessGate ) await checkAccessGate();
						const frameFindings: ProfileDiagnostic[] = [];
						const html = await readPageWithContentFrames( referencePage, options.contentFrameSelectors ?? [], {
							readPageStylesheet: async ( _page, href ) => {
								const response = stylesheets.get( href );
								return response?.ok() ? response.text().catch( orElse( undefined ) ) : undefined;
							},
						}, frameFindings );
						if ( frameFindings.length ) entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...frameFindings.map( ( { code, reason } ) => `${ code }: ${ reason }` ) ];
						const shell = matchClientErrorShell( html, options.clientErrorShellSelectors );
						if ( shell ) entry.readiness.reasons.push( `source client error shell: ${ shell }` );
						if ( isRouteDrift( referencePage.url(), navigationUrl ) && ! entry.readiness.reasons.includes( 'source route drift' ) ) entry.readiness.reasons.push( 'source route drift' );
						steps.enter( 'screenshot' );
						if ( accessGate ) await checkAccessGate();
						const screenshot = await captureViewportScreenshot( referencePage );
						if ( stopped ) return entry;
						entry.document = freeze( `${ stem }.html`, html );
						entry.screenshot = freeze( `${ stem }.png`, screenshot );
						steps.enter( 'entrances' );
						// CDP's beyond-viewport capture can temporarily change the mobile
						// layout viewport. Bind startup evidence to the measured baseline,
						// not the screenshot compositor's transient canvas.
						recordEntranceStartup( directory, url, device, viewport, await collectViewportEntranceStartup( referencePage, page ) );
						steps.enter( 'full-page-screenshot' );
						if ( accessGate ) await checkAccessGate();
						const fullPage = await captureFullPageRaster( referencePage, excludedMotion, browserProfile?.isMobile );
						if ( stopped ) return entry;
						entry.fullPageScreenshot = freeze( `${ stem }-full.png`, fullPage.png );
						entry.fullPageDeviceLayout = true;
						entry.fullPageReduction = fullPage.reduction;
						if ( fullPage.lateVideos.length && ! entry.readiness.reasons.some( reason => reason.startsWith( SOURCE_VIDEO_UNREADY ) ) ) entry.readiness.reasons.push( `${ SOURCE_VIDEO_UNREADY }: ${ fullPage.lateVideos.join( ', ' ) }` );
						if ( fullPage.lostImages.length ) {
							stalledImages.add( entry );
							entry.readiness.mediaReady = false;
							entry.readiness.reasons.push( SOURCE_IMAGES_UNREADY );
							entry.readiness.diagnostics = [ ...entry.readiness.diagnostics ?? [], ...fullPage.lostImages.slice( 0, 10 ).map( url => `source image lost while preparing the full-page screenshot: ${ url }` ) ];
						}
						recordRuntimeErrors();
						entry.readiness.ready = entry.readiness.reasons.length === 0;
					} catch ( error ) {
						entry.readiness.reasons.push( placingAccessGate ? `source access-gate placeholder could not be installed: ${ error }` : String( error ) );
					} finally {
						steps.enter( 'close' );
						// Idempotent: a failed cell still reports its runtime errors.
						recordRuntimeErrors();
						stopImageRequests?.();
						try {
							await releaseSurfaces?.();
							// A cell that failed early can leave the capture page pinned.
							if ( referencePage ) await applyPinnedPoses( referencePage ).catch( () => {} );
							await releaseMotion?.();
							await releaseNavigation?.();
						} finally {
							referencePage?.off( 'crash', rendererCrash );
							referencePage?.off( 'response', documentResponse );
							if ( ownedResource ) await close( ownedResource );
						}
					}
					return entry;
				};
				// A transient stylesheet or font failure, a late answer or stalled
				// autoplay can be specific to one page load. Retry in a fresh document against the same capture
				// moment, within the existing observation budget.
				// A local()-only face names a font this host lacks: no load provides it.
				const retryableFace = ( face: FailedFace ): boolean => loadsElsewhere( face ) || ( ( face.key === undefined || face.urls.length > 0 ) && ! exhaustedFaces.has( faceId( face ) ) );
				const observeWithRetries = async ( cell: ReferenceCell ): Promise<void> => {
					const timing: ViewTiming = { ledger: createPhaseLedger(), startedAt: Date.now(), retries: [] };
					timings.set( cell, timing );
					let stylesheetRetries = STYLESHEET_CELL_RETRIES;
					let fontRetries = FONT_CELL_RETRIES;
					let evaluateRetry = true;
					let motionRetry = true;
					let scriptRetry = true;
					let unfinishedRetry = true;
					let lostTextRetry = true;
					for ( let retry = false; ! stopped; retry = true ) {
						const entry = await observeCell( cell, timing, retry );
						if ( stopped ) return;
						const { reasons } = entry.readiness;
						if ( reasons.includes( SOURCE_STYLESHEETS_UNAPPLIED ) && stylesheetRetries > 0 ) {
							stylesheetRetries--;
							timing.retries.push( SOURCE_STYLESHEETS_UNAPPLIED );
						} else if ( reasons.includes( SOURCE_FONTS_UNREADY ) && fontRetries > 0 && ( failedFaces.get( entry ) ?? [] ).some( retryableFace ) ) {
							fontRetries--;
							timing.retries.push( SOURCE_FONTS_UNREADY );
						} else if ( evaluateRetry && evaluateTimedOut( entry ) ) {
							evaluateRetry = false;
							timing.retries.push( 'evaluate timeout' );
						} else if ( scriptRetry && reasons.some( reason => reason.startsWith( `Error: ${ SOURCE_SCRIPT_STALLED }` ) ) ) {
							scriptRetry = false;
							timing.retries.push( SOURCE_SCRIPT_STALLED );
						} else if ( reasons.some( reason => reason.startsWith( `Error: ${ SOURCE_EMBED_STALLED }` ) ) ) {
							timing.retries.push( SOURCE_EMBED_STALLED );
						} else if ( reasons.some( reason => reason.startsWith( `Error: ${ SOURCE_ENTRANCES_UNWATCHED }` ) ) ) {
							timing.retries.push( SOURCE_ENTRANCES_UNWATCHED );
						} else if ( reasons.some( reason => reason.startsWith( `Error: ${ SOURCE_WIDGET_UNFINISHED }` ) ) ) {
							timing.retries.push( SOURCE_WIDGET_UNFINISHED );
						} else if ( reasons.some( reason => reason.startsWith( `Error: ${ SOURCE_VIDEO_UNREADY }` ) ) ) {
							timing.retries.push( SOURCE_VIDEO_UNREADY );
						} else if ( unfinishedRetry && reasons.some( reason => reason.startsWith( `Error: ${ SOURCE_PAGE_UNFINISHED }` ) ) ) {
							unfinishedRetry = false;
							timing.retries.push( SOURCE_PAGE_UNFINISHED );
						} else if ( reasons.includes( `Error: ${ SOURCE_TEXT_ABSENT }` ) && ( ! textLost.has( cell ) || lostTextRetry ) ) {
							if ( textLost.has( cell ) ) lostTextRetry = false;
							timing.retries.push( SOURCE_TEXT_ABSENT );
						} else if ( motionRetry && reasons.length === 1 && reasons[ 0 ] === SOURCE_MOTION_DISAGREES ) {
							motionRetry = false;
							timing.retries.push( SOURCE_MOTION_DISAGREES );
							// If the retry exhausts the budget, preserve the reason for
							// resume without linking artifacts the retry can overwrite.
							finished.set( cell, { ...cell, device, viewportHeight: entry.viewportHeight, readiness: entry.readiness } );
						} else {
							if ( reasons.includes( SOURCE_FONTS_UNREADY ) ) for ( const face of failedFaces.get( entry ) ?? [] ) exhaustedFaces.add( faceId( face ) );
							finished.set( cell, entry );
							timing.ledger.finish();
							timing.endedAt = Date.now();
							return;
						}
					}
				};
				// Each width needs a fresh renderer, including for retries. In a
				// small sandbox close it before opening the next width so this
				// profile's reference renderers don't peak together.
				const limit = process.constrainedMemory();
				const serial = budgetMs !== undefined && limit > 0 && limit <= SERIAL_INLINE_REFERENCE_LIMIT;
				if ( supportsSiblingPages && ! serial ) await Promise.all( referenceCells.map( observeWithRetries ) );
				else for ( const cell of referenceCells ) await observeWithRetries( cell );
			};
			if ( budgetMs === undefined ) {
				await observeCells();
			} else {
				// Reserve a small slice for closing Chromium resources. A wedged close
				// must not hold the route either, but the close requests stay in flight.
				const closeMs = Math.min( 500, budgetMs / 4 );
				try {
					await withTimeout( observeCells(), budgetMs - closeMs, 'reference observation' );
				} catch ( error ) {
					stopped = true;
					unfinishedReason = error instanceof TimeoutError && error.label === 'reference observation' ? REFERENCE_BUDGET_EXCEEDED : String( error );
					await withTimeout( Promise.all( [ ...resources.keys() ].map( close ) ), closeMs, 'reference resource close' ).catch( () => {} );
				}
			}
			logReferenceViews( url, device, timings, finished );
			publish( unfinishedReason );
		},
		/**
		 * Observe once more, one at a time, the inline cells a busy machine may
		 * have failed. Call it when the rest of the capture's browser work is
		 * done: during the pass, observations compete with every other route.
		 * Ready cells are kept, and a cell that fails again stays unready.
		 */
		async reobserveUnready( abandonAt = Infinity ): Promise<void> {
			const retries = [ ...unready.values() ].filter( job => [ ...cells.values() ].some( cell => cell.sourceUrl === job.url && cell.profile === job.device ) );
			if ( ! retries.length || Date.now() >= abandonAt ) return;
			const { replayReferenceJobs } = await import( './reference-stage.js' );
			reobserving = true;
			try {
				await replayReferenceJobs( retries, ( page, job ) => {
					const budgetMs = Math.min( LATE_REFERENCE_BUDGET_MS, abandonAt - Date.now() );
					// An earlier failure outlives a retry the capture has no time for.
					return budgetMs < 1 ? Promise.resolve() : this.observe( page, job.url, job.device, job.errors, job.browserProfile, job.profile, job.boundary, budgetMs, job.accessGate );
				} );
			} finally { reobserving = false; }
		},
		checkpoint(): void {
			admitCapturedFaults();
			withdrawContradictedFonts();
			checkpoint();
		},
		incompleteSavedProfile( url: string, profile: CaptureProfile, htmlPath: string ): boolean {
			if ( ! observationLost( url, profile, htmlPath ) ) return missesFormSelects( url, profile, htmlPath );
			recapturedProfiles.add( JSON.stringify( [ url, profile.id ] ) );
			return true;
		},
		finalize( receiptPath: string ): string {
			admitCapturedFaults();
			withdrawContradictedFonts();
			if ( options.defer ) {
				checkpoint( { path: relative( directory, receiptPath ), sha256: digest( readFileSync( receiptPath ) ) } );
				rmSync( join( directory, 'fidelity-reference.json' ), { force: true } );
				return join( directory, 'reference-stage.json' );
			}
			const coveragePath = join(directory, 'linked-page-coverage.json');
			if (existsSync(coveragePath)) {
				const coverage = JSON.parse(readFileSync(coveragePath, 'utf8')) as {requiredUrls: string[]};
				sourceUrls = [...new Set([...sourceUrls, ...coverage.requiredUrls])];
			}
			const receiptBytes = readFileSync( receiptPath );
			const receipt = JSON.parse( receiptBytes.toString() );
			const files: ReferenceArtifact[] = [];
			const walk = ( path: string ): void => {
				for ( const item of readdirSync( path, { withFileTypes: true } ) ) {
					const file = join( path, item.name );
					if ( item.isDirectory() ) walk( file );
					else if ( item.isFile() ) files.push( { path: relative( directory, file ), sha256: digest( readFileSync( file ) ) } );
				}
			};
			if ( existsSync( join( directory, 'website' ) ) ) walk( join( directory, 'website' ) );
			const routes = routeSourceMap( receipt );
			const capturedUrls = [ ...routes.values() ];
			for ( const entry of entries ) entry.route = [ ...routes ].find( ( [ , url ] ) => url === entry.sourceUrl )?.[0];
			const scopeSourceUrls = [ ...new Set( [ ...sourceUrls, ...capturedUrls ] ) ];
			const unknowns = [ 'Interaction states are not frozen; baseline scope excludes dialogs, zoom, and motion.', 'Readiness is bounded to settled layout, cleanup and decoded images; asynchronous application work may remain.' ];
			// Scope stays truthful: skipped routes are named as unknowns, never fabricated.
			const unfrozenRoutes = scopeSourceUrls.filter( url => ! sampledUrls.has( url ) ).length;
			if ( sampleLimit !== undefined && unfrozenRoutes > 0 ) unknowns.push( `${ unfrozenRoutes } of ${ scopeSourceUrls.length } routes have no frozen reference because the caller bounded the reference sample.` );
			const manifest: FidelityReference = {
				schema: FIDELITY_REFERENCE_SCHEMA, captureId, sourceUrl, createdAt: new Date().toISOString(),
				receipt: { path: relative( directory, receiptPath ), sha256: digest( receiptBytes ) }, capture: files,
				scope: { sourceUrls: scopeSourceUrls, widths: cells.size ? [ ...new Set( [ ...cells.values() ].map( cell => cell.viewport ) ) ].sort( ( a, b ) => a - b ) : [ ...REFERENCE_WIDTHS ], states: [ 'baseline' ], cells: [ ...cells.values() ],
					...( sampleLimit !== undefined ? { referenceSample: sampleLimit } : {} ), unknowns },
				entries,
			};
			const path = join( directory, 'fidelity-reference.json' );
			writeFileSync( path, `${ JSON.stringify( manifest, null, 2 ) }\n` );
			rmSync( join( directory, REFERENCE_PROGRESS ), { force: true } );
			recordRefusedReferences( directory, entries );
			return path;
		},
	};
}

/** Name each cell the source's security service refused in diagnostics.json, so it reads as unmeasured, not missing by accident. */
function recordRefusedReferences( directory: string, entries: readonly ReferenceEntry[] ): void {
	const path = join( directory, 'diagnostics.json' );
	if ( ! existsSync( path ) ) return;
	const diagnostics = JSON.parse( readFileSync( path, 'utf8' ) ) as { referenceDiagnostics?: unknown[] };
	const refused = entries.flatMap( entry => {
		const reason = entry.readiness.reasons.find( isSecurityServiceRejection );
		return reason ? [ { code: REFERENCE_SOURCE_REFUSED, url: entry.sourceUrl, profile: entry.profile ?? entry.device, viewport: entry.viewport, reason } ] : [];
	} );
	if ( ! refused.length && ! diagnostics.referenceDiagnostics ) return;
	diagnostics.referenceDiagnostics = refused;
	writeFileSync( `${ path }.tmp`, `${ JSON.stringify( diagnostics, null, 2 ) }\n` );
	renameSync( `${ path }.tmp`, path );
}

export function readFrozenObservation( directory: string, entry: ReferenceEntry ): { observation: LayoutObservation; png: Buffer; fullPagePng?: Buffer } {
	const readiness = entry.readiness;
	if ( ! readiness.ready || readiness.reasons.length || ! readiness.mediaReady || ! readiness.fontsReady || ! readiness.cleanup || readiness.cleanup.failures.length || readiness.cleanup.residual || ! entry.observation || ! entry.screenshot || ! entry.document ) throw new Error( `Source evidence unready: ${ readiness.reasons.join( ', ' ) }` );
	readReferenceArtifact( directory, entry.document );
	const observation = JSON.parse( readReferenceArtifact( directory, entry.observation ).toString() ) as LayoutObservation;
	if ( observation.viewport !== entry.viewport ) throw new Error( 'Source observation viewport mismatch' );
	const png = readReferenceArtifact( directory, entry.screenshot );
	const dimensions = PNG.sync.read( png );
	if ( entry.viewportHeight !== 900 || dimensions.width !== entry.viewport || dimensions.height !== entry.viewportHeight ) throw new Error( 'Source screenshot viewport mismatch' );
	const fullPagePng = entry.fullPageScreenshot ? readReferenceArtifact( directory, entry.fullPageScreenshot ) : undefined;
	if ( fullPagePng && PNG.sync.read( fullPagePng ).width !== entry.viewport ) throw new Error( 'Source full-page screenshot viewport mismatch' );
	return { observation, png, fullPagePng };
}
