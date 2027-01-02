import { load } from 'cheerio';
import { isEmptyDocumentRender } from './absent-document.js';
import { bindBoxTreeEvidence, captureBoxTree, describeBoxTreeMismatch, stampNodeIds, writeBoxTree, type BoxTree, type BoxTreeMismatch, type BoxTreeObservation } from './box-tree.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { CHROME_AUDIT_PROPERTIES } from './chrome-audit-types.js';
import { extractFull } from '../replicate/section-extract.js';
import { SectionSpecsStore } from '../replicate/section-specs-store.js';
import { reassertAccessGatePlaceholder } from '../access-gate.js';
import { accessGateRemoval, readSourceCleanup, sweepSourceCleanup, type CleanupPolicy } from '../source-cleanup.js';
import { slugify } from '../url/index.js';
import { SiteAnalysisAggregator } from './aggregator.js';
import { captureChromeFidelity } from './capture-chrome-fidelity.js';
import { CHROME_HYDRATION_LANDMARKS, CHROME_HYDRATION_TIMEOUT_MS, waitForChromePlaceholderLinks } from './chrome-hydration.js';
import { normalizeCaptureState, normalizeGeneratedIds, CSS_ENTRANCE_SETTLE_TIMEOUT_MS, SCRIPT_FADE_EXTENSION_MS, SCRIPT_MOTION_BUDGET_MS, settleScriptMotion } from './capture-state.js';
import { snapshotComponents, type ComponentBaseline } from './component-states.js';
import { captureContentFrames, inlineContentFrames } from './content-frames.js';
import { ContentFrameWidths } from './content-frame-widths.js';
import {
	countBodyTags,
	isRouteDrift,
	isStackingArtifact,
	matchClientErrorShell
} from './document-integrity.js';
import { withDocumentTitle } from './document-title.js';
import { decideResponsiveStrategy } from '../responsive-strategy/decisions.js';
import { COARSE_SWEEP_WIDTHS, fluidSweepLogLine, learnAndApplyFluidGeometry, visitWidths, type FluidSeriesMemo, type FluidSweepStats, type FluidWidthRange } from './fluid-capture.js';
import { sanitizeFrozenHtml } from './freeze.js';
import { markGalleryRoots } from './gallery-capture.js';
import { GlyphColorCache, recordGlyphColors } from './glyph-color.js';
import { markInitialDocument, projectInitialDocument, releaseCopiedInitialMarks } from './initial-document.js';
import { releasableBreakRuns, releaseLineBreaks } from './line-break-decisions.js';
import { collectLineBreakRuns, verifyReleasedBreaks, type LineBreakRunFacts, type ReleasedBreakRun } from './line-break-facts.js';
import { observeLoadControlState, projectLoadControlState } from './load-control-state.js';
import { projectLoadGeometry, type LoadGeometryMeasurement, type LoadGeometryRules } from './load-geometry.js';
import type { LoadGeometryRule } from './load-geometry-decisions.js';
import { loadSourceBaseline } from './load-baseline.js';
import { type FailureEntry, type ManifestEntry, type ProfileDiagnostic } from './manifest-queue.js';
import { captureNativeViewTimelines } from './native-view-timelines.js';
import { collectContentFrameFacts } from './content-frame-facts.js';
import { sourceHostedContentFrame, sourceHostedContentFrameMessage } from './content-frame-decisions.js';
import { type ArtifactPlan } from './output-layout.js';
import { dismissOverlays, pageResponds, settleDocument, withEvaluateTimeout } from './page-helpers.js';
import { type PhaseLedger } from './phase-ledger.js';
import { CapturedResourceStore } from './resource-capture.js';
import { projectRootClassContracts, rootClassContracts, RootClassEvidence, sampleLoadRootClasses, sampleRootClassLadder, type RootClassContract, type RootClassSample } from './root-class-contracts.js';
import { removeRuntimeWidgets } from './runtime-widgets.js';
import { alignSourceMotion, PaintRotation, readPaintedTokens, recordSourceMotion, type RouteMotionEvidence, type SerializedMotion } from './motion-hold.js';
import { analyzePage } from './site-analysis.js';
import { preserveStreamedVideoPosters } from './streamed-video.js';
import { preserveSessionImages } from './session-images.js';
import { captureViewportClassStates, viewportClassSweepBudgetMs, type ViewportClassMemo } from './viewport-class-states.js';
import { collectImageRenditionFacts } from './image-rendition-facts.js';
import { loadingSlotPaths } from '../loading-region-recovery.js';
import type { ObservedImageRendition } from '../observed-image-renditions.js';
import { referenceObservationBudgetMs } from '../route-budget.js';

import type { Page } from 'playwright';
import { readRestingChrome, type ChromeLandmark, type SharedChromeProbe } from './chrome-reuse.js';
import { externalScriptSources, inlineRuntimeHash, MIDDLE_PROFILE_ID } from './device-mode.js';
import type { GeometryCapture } from './layout-geometry-proof.js';
import { captureLayoutGeometry } from './layout-geometry-capture.js';
import { markInertFooterButtons, stampScriptedLinkCandidates } from './scripted-links.js';
import {
	type ScreenshotOpts,
	type Viewport
} from './types.js';

import type { CaptureStep } from './capture-steps.js';
import { readPlayerSwaps, restoreFramedStills, waitForPlayers, type ExpectedPlayers, type PlayerSwaps } from './player-swap.js';
import { orElse } from '../failure-class.js';
import { LAYOUT_GEOMETRY_CAPTURE_SCHEMA } from '../diagnostics/schemas.js';

export interface CapturePerViewportArgs {
	page: Page;
	sourceContextOptions?: Parameters<CapturedResourceStore['captureSelectedSrcsets']>[1];
	sourceTraffic?: Parameters<CapturedResourceStore['captureSelectedSrcsets']>[2];
	absentDocument?: ( html: string ) => Promise<boolean>;
	/** Linked desktop routes must have rendered content before they can be saved. */
	requireNonEmptyDocument?: boolean;
	/** Refuse an entry document that renders only a sign-in prompt. */
	refuseSignInGate?: ( html: string, documentUrl: string ) => boolean;
	/** Decides whether a load that never played its entrances is worth another one. */
	reloadUnwatchedEntrances?: () => boolean;
	/** Decides whether a load that left a platform widget unfinished is worth another one. */
	reloadUnfinishedWidgets?: () => boolean;
	/** Decides whether a load that lost a script its page needs is worth another one. */
	reloadLostScripts?: () => boolean;
	rootClassEvidence: RootClassEvidence;
	rootClassLoad?: Pick<LoadGeometryMeasurement, 'open' | 'release' | 'stylesheetBoundaries'>;
	/** The route moment shared by every profile's serialization (#2007). */
	routeMotion?: RouteMotionEvidence;
	/** The player state another pass over this route showed; waited for before the baseline (`player-swap.ts`). */
	expectedPlayers?: ExpectedPlayers;
	/** Receives this document's player swaps, taken before any interaction. */
	onPlayerSwaps?: ( swaps: PlayerSwaps ) => void;
	routeDeadlineMs: number;
	routeRemainingMs: () => number;
	/** Profiles of this route still to capture, this one included. */
	routeProfilesLeft?: () => number;
	serverLinks: Set<string>;
	probeOverrun: ( ms: number ) => void;
	/** Wall-clock accounting for this profile; see phase-ledger.ts. */
	phases?: PhaseLedger;
	/** Stop best-effort stages after a crash or page-error storm. */
	rendererCrashed: () => boolean;
	learnFluid?: boolean;
	/** Swept fluid series shared across this capture's routes. */
	fluidMemo?: FluidSeriesMemo;
	/** Class-state breakpoints located on earlier routes of this capture. */
	classBreakpoints?: Set<number>;
	classMemo?: ViewportClassMemo;
	fluidWidths?: number[];
	/** Measured load-width geometry this desktop document may carry, and the first width it is served at. */
	loadGeometry?: { rules?: readonly LoadGeometryRule[]; checked: boolean; covering: LoadGeometryRules; from: number | null };
	/** Widths to observe image renditions at when the fluid sweep learned nothing (`capture-profiles.ts`). */
	renditionWidths?: readonly number[];
	/** Widths where export serves this profile's document; bounds its fluid sweep. */
	fluidWidthRange?: FluidWidthRange;
	collectResponsiveImages?: (
		page: import( 'playwright' ).Page,
		ctx: import( '../../adapters/page-actions.js' ).LiberationContext
	) => Promise<Record<string, string>>;
	removeSelectors?: string[];
	clientErrorShellSelectors?: string[];
	cleanupPolicy?: CleanupPolicy;
	prepareCapture?: (
		page: import( 'playwright' ).Page,
		ctx: import( '../../adapters/page-actions.js' ).LiberationContext
	) => Promise<void>;
	resolveClientRedirect?: ( page: Page, url: string, destination?: string ) => Promise<string | undefined>;
	/** Resolve a query rendition whose rendered rel=canonical is its query-less route to that route. */
	canonicalQueryAlias?: boolean;
	initScript?: ScreenshotOpts['initScript'];
	beforeFluid?: ScreenshotOpts['beforeFluid'];
	contentFrameSelectors?: ScreenshotOpts['contentFrameSelectors'];
	isEmbeddedDocument?: ScreenshotOpts['isEmbeddedDocument'];
	beforeSerialize?: (
		page: import( 'playwright' ).Page,
		ctx: import( '../../adapters/page-actions.js' ).LiberationContext
	) => Promise<void>;
	restoreRuntimeEmoji?: ScreenshotOpts['restoreRuntimeEmoji'];
	observeSource?: ScreenshotOpts['observeSource'];
	deferSourceObservation?: boolean;
	/**
	 * Receives the rendered initial document once source observation is done,
	 * so the pool can expand the entrypoint's links before its later phases (#2240).
	 */
	publishRenderedLinks?: ( document: { html: string; url: string; baseUrl: string } ) => void;
	browserProfile: Readonly<{ isMobile: boolean; hasTouch: boolean }>;
	canonicalizeHtml?: ( html: string, document?: string ) => string;
	probeExclusions?: ScreenshotOpts['probeExclusions'];
	/** The entrypoint's one-time chrome probe for this profile; see chrome-reuse.ts. */
	sharedChrome?: SharedChromeProbe;
	/**
	 * Set on the desktop pass of a reflow-only route: its document also serves
	 * phones, so chrome with no reusable entrypoint evidence has its phone-only
	 * controls probed in place at this size (see `probePhoneOnlyChrome`).
	 */
	reflowPhoneViewport?: { width: number; height: number };
	viewport: Viewport;
	consentViewports?: ReadonlyArray<{ id?: string; width: number; height: number }>;
	plan: ArtifactPlan;
	url: string;
	slug: string;
	settleMs: number;
	/** Additional bounded rendering time for a content-incomplete device retry. */
	recoverIncompleteDocument?: boolean;
	screenshotTimeoutMs: number;
	evaluateTimeoutMs: number;
	failures: FailureEntry[];
	/** Non-fatal observations about this profile's capture, recorded on its manifest profile. */
	diagnostics?: ProfileDiagnostic[];
	entry: ManifestEntry;
	aggregator: SiteAnalysisAggregator;
	shouldAnalyze: boolean;
	outputDir: string;
	/** Accumulates {media id → mobile-variant URL} from the mobile viewport, for
	 *  responsive-image carry. Mutated in place; written once after all captures. */
	responsiveImages: Record<string, string>;
	/** Accumulates {slug → mobile-DOM scrollHeight} from the mobile viewport, for the
	 *  alt path's iframe mobile-DOM carry. Mutated in place; written once at run end. */
	mobileHeights: Record<string, number>;
	resourceStore: CapturedResourceStore;
	/** Run-scoped glyph colours, shared by every route and profile (#924). */
	glyphColors?: GlyphColorCache;
	publicUrlsOnly: boolean;
	routeScope?: ScreenshotOpts['routeScope'];
}

const SCROLL_OFFSET_RATIO = 1.5;
/** Failure reason for a route whose source app crashed into its client error shell. */
export const CLIENT_ERROR_SHELL_FAILURE = 'client error shell';
async function withScreenshotTimeout<T>( p: Promise<T>, ms: number ): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>( ( _, reject ) => {
		timer = setTimeout( () => reject( new Error( `screenshot timeout after ${ ms }ms` ) ), ms );
	} );
	try {
		return await Promise.race( [p, timeout] );
	} finally {
		if ( timer ) clearTimeout( timer );
	}
}

export interface BaselineState {
	componentBaseline: ComponentBaseline;
	initialDocument: string;
	boxTree?: Awaited<ReturnType<typeof captureBoxTree>>;
	/** Why the baseline observation produced no tree, when it did not. */
	boxTreeMismatch?: BoxTreeMismatch;
	initialTitle?: string;
	documentUrl?: { url: string; baseUrl: string };
	documentHeight?: number;
	rootClassWidths: RootClassContract[];
	/** Text runs whose width-dependent breaks export as ordinary wrapping. */
	releasedBreaks: ReleasedBreakRun[];
	rawDocument?: string;
	scriptedLinkSignatures: Awaited<ReturnType<typeof stampScriptedLinkCandidates>>;
	/** The route's chrome before any width probe, for shared-chrome reuse. */
	restingChrome?: ChromeLandmark[];
	stopped: boolean;
	scrolledReady: boolean;
}
export function createBaselineState(): BaselineState {
	return { componentBaseline: { components: [], controls: [] }, initialDocument: '', rootClassWidths: [], releasedBreaks: [], scriptedLinkSignatures: [], stopped: false, scrolledReady: false };
}

export function baselineSteps(
	args: CapturePerViewportArgs,
	sourceLoad: NonNullable<Awaited<ReturnType<typeof loadSourceBaseline>>>,
	state: BaselineState,
	fail: ( stage: FailureEntry['stage'], error: unknown, attempt?: number ) => void,
	sourceErrors: () => string[],
	capturePageHtml: ( page: Page, diagnostics?: ProfileDiagnostic[], serverHtml?: string, onBoxTree?: (observation: BoxTreeObservation | undefined) => void, onPainted?: ( reading: SerializedMotion ) => void ) => Promise<string>,
): CaptureStep<{ page: Page }>[] {
	const { page, viewport, plan, url, slug, evaluateTimeoutMs, screenshotTimeoutMs, outputDir, entry, responsiveImages, resourceStore, mobileHeights, shouldAnalyze, aggregator } = args;
	const { serverHtml, navigationUrl, sourcePolicy } = sourceLoad;
	// Runtime layout rewrites need mid-width evidence; the box-tree contract allows up to 8 viewports.
	// An additional device's document is observed at the sizes every other document of the route
	// is, so its evidence can join theirs; its own size may differ from the one its name has here.
	const boxViewports = () => Object.fromEntries( [
		{ id: 'desktop', width: 1440, height: 900 },
		{ id: 'tablet', width: 768, height: 1024 },
		{ id: 'mobile', width: 390, height: 844 },
		...( args.consentViewports ?? [] ), viewport,
	].filter( item => ( item.id === 'desktop' || item.id === 'tablet' || item.id === 'mobile' ) && ( item !== viewport || isDesktop || isMobile ) ).map( item => [ item.id!, { width: item.width, height: item.height } ] ) );
	const isDesktop = viewport.id === 'desktop';
	const fluidStrategy = () => decideResponsiveStrategy( 'fluidLearning', {
		capturingHtml: plan.captureHtml || plan.captureMobileHtml,
		enabled: Boolean( args.learnFluid ),
		profileEnabled: viewport.learnFluid !== false,
		desktop: isDesktop,
	} ).strategy;
	const isMobile = viewport.id === 'mobile';
	// The middle document is only ever served whole at its own widths, where export keeps it unobserved.
	const observesBoxes = viewport.id !== MIDDLE_PROFILE_ID;
	const canonicalize = ( html: string ) => args.canonicalizeHtml ? args.canonicalizeHtml( html ) : html;
	let contentFrames: ReadonlyMap<string, string> | undefined;
	const documentId = isDesktop ? 'desktop' : viewport.id === MIDDLE_PROFILE_ID ? 'middle' : 'mobile';
	const frameWidths = new ContentFrameWidths( documentId );
	const settleScriptEntrances = async () => {
		const outcome = await settleScriptMotion( page );
		if ( outcome?.swept || outcome?.fading ) process.stderr.write( `[timing] script-motion ${JSON.stringify( { url, viewport: viewport.id, ...outcome } )}\n` );
		if ( outcome?.fading ) args.diagnostics?.push( {
			code: 'script_entrance_pending',
			reason: `${ url } (${ viewport.id }): ${ outcome.fading.length } element(s) were still fading in when the script-motion wait ended, so the document may hold them near-invisible: ${ outcome.fading.slice( 0, 5 ).join( ', ' ) }`,
		} );
	};

	// The source adapter owns which runtime replaces emoji text with images.
	const restoreRuntimeEmoji = async (): Promise<ProfileDiagnostic[]> => args.restoreRuntimeEmoji ? args.restoreRuntimeEmoji( page ) : [];

	const recordLateConsent = async () => {
		const consent = await dismissOverlays( page, { kinds: [ 'consent' ] } );
		if ( consent.length ) args.entry.dismissed = [ ...( args.entry.dismissed ?? [] ), ...consent ];
	};

	const waitForMountedMedia = async () => {
		// Lazy-load scrolling can unmount an already-ready component.
		// No animation frames: occluded browser pages must finish at the bound.
		const outcome = await settleDocument( page, 'serialize-media', { quietMs: 0, timeoutMs: 1_000, media: true, timerOnly: true } );
		for ( const selector of outcome.pendingMedia ?? [] ) {
			const reason = `${ url } (${ viewport.id }): media component ${ selector } remained unmounted at serialization`;
			if ( !args.diagnostics?.some( diagnostic => diagnostic.reason === reason ) ) args.diagnostics?.push( { code: 'media_mount_pending', reason } );
		}
	};

	const linkedStylesheet = ( href: string ) => {
		const absolute = new URL( href, state.documentUrl!.baseUrl ).href;
		const resource = resourceStore.getReplayableResponse( absolute, 'stylesheet' );
		return resource ? { css: readFileSync( resource.path, 'utf8' ), url: absolute } : undefined;
	};
	let loadControlState: Awaited<ReturnType<typeof observeLoadControlState>>;
	const serializeDocument = async ( frozen: boolean ): Promise<{ html: string; documentUrl: { url: string; baseUrl: string } }> => {
		// The live page has been probed. Use it only for capture-owned evidence;
		// projectInitialDocument keeps the pre-probe content and visibility.
		const documentUrl = state.documentUrl!;
		let laterNodes: BoxTree['nodes'] | undefined;
		// Runtimes that re-clone elements during the sweep copy correspondence marks.
		await releaseCopiedInitialMarks( page );
		const learned = await capturePageHtml( page, args.diagnostics, undefined, observation => { laterNodes = observation && 'nodes' in observation ? observation.nodes : undefined; } );
		if (state.boxTree && laterNodes) {
			// Learning adds inert evidence sheets after the initial snapshot. Observe
			// those new nodes synchronously too, without replacing baseline geometry.
			// A <style> renders no box, so its one observation holds at every
			// recorded width without discarding the tree's phone geometry.
			const $ = load(learned);
			for (const element of $('style[data-blocks-engine-capture-fluid-rules],style[data-blocks-engine-capture-fluid-sheet-rules]').toArray()) {
				const id = $(element).attr('data-blocks-engine-node-id');
				const parent = $(element).parent().attr('data-blocks-engine-node-id');
				if (!id || !parent || state.boxTree.nodes[id] || !laterNodes[id] || !state.boxTree.nodes[parent]) continue;
				const observed = laterNodes[id].viewports.capture;
				state.boxTree.nodes[id] = { children: [], viewports: Object.fromEntries(Object.keys(state.boxTree.viewports).map(name => [name, observed])) };
				state.boxTree.nodes[parent].children.push(id);
			}
		}
		const { baseUrl } = documentUrl;
		const projected = await resourceStore.withProfileStylesheets( page, projectRootClassContracts( releaseLineBreaks( projectInitialDocument( state.initialDocument, learned, linkedStylesheet ), state.releasedBreaks ), state.rootClassWidths, linkedStylesheet ), baseUrl );
		let responsive = projected;
		if ( loadControlState ) {
			const $ = load( projected );
			const stylesheets = new Map( await Promise.all( $( 'link[rel~="stylesheet"][href]' ).toArray().map( async link => {
				const href = $( link ).attr( 'href' )!;
				const url = new URL( href, baseUrl ).href;
				const css = await resourceStore.readPageStylesheet( page, url );
				return [ href, css === undefined ? undefined : { css, url } ] as const;
			} ) ) );
			responsive = projectLoadControlState( projected, loadControlState, href => stylesheets.get( href ) );
		}
		const inlined = contentFrames ? inlineContentFrames( responsive, frameWidths.project( contentFrames ) ) : responsive;
		const captured = typeof state.initialTitle === 'string' ? withDocumentTitle( inlined, state.initialTitle ) : inlined;
		const isAuthoredFrame = args.isEmbeddedDocument && ( ( src: string ) => {
			let url: URL;
			try { url = new URL( src, baseUrl ); } catch { return false; }
			return /^https?:$/.test( url.protocol ) && ! url.username && ! url.password && args.isEmbeddedDocument!( url, new URL( documentUrl.url ) );
		} );
		state.rawDocument = frozen ? sanitizeFrozenHtml( captured, isAuthoredFrame ) : captured;
		const html = canonicalize( state.rawDocument );
		await resourceStore.captureDomDependencies( html, documentUrl.baseUrl );
		return { html, documentUrl };
	};
	// Painted readings of this page before the baseline serialization: tokens
	// that rotate between readings are what the reference must agree on (#2007).
	let boxNodes: BoxTreeObservation | undefined;
	let paintedLast: string[] | undefined;
	const rotation = new PaintRotation();
	// A saved document whose main content is still a source-hosted frame is a
	// page loss (#2414, content-frame-decisions.ts). Evidence only: an
	// unreadable frame tree reports nothing.
	const recordSourceHostedFrame = async ( html: string ) => {
		const size = { width: viewport.width, height: viewport.height };
		const frames = await withEvaluateTimeout( collectContentFrameFacts( page ), evaluateTimeoutMs ).catch( orElse( [] ) );
		const frame = sourceHostedContentFrame( { pageUrl: page.url(), viewport: size, frames, savedHtml: html } );
		if ( ! frame ) return;
		( entry.blockLosses ??= [] ).push( {
			code: 'source_hosted_content_frame', unit: 'page', severity: 'warning', profile: viewport.id,
			reason: sourceHostedContentFrameMessage( frame ), metrics: { viewportShare: Math.round( frame.share * 100 ) / 100 },
		} );
	};
	const samplePainted = ( painted: string[] ) => {
		rotation.observe( painted );
		paintedLast = painted;
	};
	const sampleMotion = async () => { if ( args.observeSource ) samplePainted( await readPaintedTokens( page ) ); };
	// Image renditions at each width the class and fluid sweeps visit: export
	// recovers picture sources and single-document routes' srcset/sizes from them.
	const renditions = new Map< number, ObservedImageRendition >();
	let loaderSlotPaths: number[][] | undefined;
	const observeRenditions = async ( width: number ) => {
		if ( renditions.has( width ) || ! ( isDesktop || isMobile ) ) return;
		loaderSlotPaths ??= loadingSlotPaths( state.initialDocument );
		const facts = await withEvaluateTimeout( page.evaluate( collectImageRenditionFacts, { slotPaths: loaderSlotPaths } ), evaluateTimeoutMs );
		renditions.set( width, { viewport: width, ...facts } );
	};
	// Text runs at each of those widths: a script that wraps text itself
	// rewrites its `<br>`s there (see line-break-decisions.ts).
	const lineBreaks = new Map< number, LineBreakRunFacts[] >();
	const observeWidth = async ( width: number ) => {
		lineBreaks.set( width, await withEvaluateTimeout( page.evaluate( collectLineBreakRuns, {} ), evaluateTimeoutMs ).catch( orElse( [] ) ) );
		await observeRenditions( width );
		await frameWidths.observe( width );
	};
	const bindSavedBoxTree = ( html: string, document: string, report: boolean ) => {
		const bound = bindBoxTreeEvidence( html, state.boxTree );
		if ( 'tree' in bound ) return bound.tree;
		const mismatch = bound.mismatch ?? state.boxTreeMismatch;
		const stage = bound.mismatch ? 'saved bytes' : 'capture observation';
		if ( report ) args.diagnostics?.push( { code: 'box_tree_unproven', reason: `${ document } could not be bound to a stable live tree at its capture viewport${ mismatch ? `: ${ stage }: ${ describeBoxTreeMismatch( mismatch ) }` : '.' }` } );
		return undefined;
	};
	let playerSwaps: PlayerSwaps | undefined;
	return [
		{
			id: 'player-mount', when: () => Boolean( args.expectedPlayers ), onFailure: 'best-effort', run: async () => {
				if ( await waitForPlayers( page, args.expectedPlayers! ) ) return;
				args.diagnostics?.push( {
					code: 'player_video_unmounted',
					reason: `${ url } (${ viewport.id }): a player replaced its still with a video in another capture of this route but not in this one, so this document may hold the still where another holds the video`,
				} );
			}
		},
		{
			id: 'responsive-images', continuePhase: true, when: () => isMobile && Boolean( args.collectResponsiveImages ), onFailure: 'best-effort', run: async () => {
				Object.assign( responsiveImages, await args.collectResponsiveImages!( page, { url, viewport: 'mobile' } ) );
			}
		},
		{
			id: 'baseline-reset', continuePhase: true, onFailure: 'drop-profile', partial: ( _ctx, error ) => { fail( 'evaluate', `source baseline reset unproven: ${ String( error ) }` ); }, run: async () => {
				await sampleMotion();
				await withEvaluateTimeout( normalizeCaptureState( page ), CSS_ENTRANCE_SETTLE_TIMEOUT_MS + evaluateTimeoutMs );
				await withEvaluateTimeout( normalizeGeneratedIds( page ), evaluateTimeoutMs );
			}
		},
		{
			id: 'layout-geometry', when: () => plan.captureGeometry, onFailure: 'throw', run: async () => {

				let capture: GeometryCapture;
				try {
					// Detaching and restoring wrappers can make a runtime replay its
					// entrances; that is capture's doing, not source motion (#2462).
					rotation.interrupt();
					capture = await captureLayoutGeometry( page, viewport );
				} catch {
					// Evidence-producing omission, not a step failure policy.
					capture = {
						schema: LAYOUT_GEOMETRY_CAPTURE_SCHEMA,
						observations: [],
						omissions: { capture_failed: 1 },
					};
				}
				mkdirSync( dirname( plan.paths.geometry ), { recursive: true } );
				writeFileSync( plan.paths.geometry, `${ JSON.stringify( capture, null, 2 ) }\n` );
			}
		},
		{
			id: 'script-motion', bound: { evaluateMs: CSS_ENTRANCE_SETTLE_TIMEOUT_MS + SCRIPT_MOTION_BUDGET_MS + SCRIPT_FADE_EXTENSION_MS + evaluateTimeoutMs }, onFailure: 'best-effort', run: async () => {
				await sampleMotion();
				await settleScriptEntrances();
			}
		},
		{
			// Chrome controls a runtime fills in after load (a header cart widget)
			// must be hydrated in every document of every route, or identical chrome
			// serializes differently per route (see chrome-hydration.ts).
			id: 'chrome-hydration', bound: { evaluateMs: CHROME_HYDRATION_TIMEOUT_MS + evaluateTimeoutMs }, onFailure: 'best-effort', run: async () => {
				const outcome = await page.evaluate( waitForChromePlaceholderLinks, { timeoutMs: CHROME_HYDRATION_TIMEOUT_MS, landmarks: CHROME_HYDRATION_LANDMARKS } );
				if ( ! outcome?.placeholders ) return;
				process.stderr.write( `[timing] chrome-hydration ${ JSON.stringify( { url, viewport: viewport.id, ...outcome } ) }\n` );
				if ( outcome.pending > 0 ) args.diagnostics?.push( {
					code: 'chrome_hydration_pending',
					reason: `${ url } (${ viewport.id }): ${ outcome.pending } chrome placeholder link(s) still had no destination or name after ${ outcome.waitedMs }ms: ${ outcome.pendingLinks.join( ', ' ) }`,
				} );
			}
		},
		{
			id: 'baseline-snapshot', onFailure: 'throw', run: async () => {
				// Take document bytes and capture-width geometry before any width or
				// height probe. A restored viewport cannot undo a one-way DOM change.
				await sampleMotion();
				args.diagnostics?.push( ...await removeRuntimeWidgets( page ) );
				await sweepSourceCleanup( page, sourcePolicy );
				// A gated route ships its placeholder note or nothing (see access-gate.ts).
				if ( args.entry.accessGate && ! ( await reassertAccessGatePlaceholder( page ) ) ) {
					throw new Error( `Access-gate placeholder for ${ url } is missing at serialization; refusing to ship the shell's own content under the route` ); // failure-class: representability:route
				}
				await preserveStreamedVideoPosters( page, resourceStore, url ).catch ( orElse( undefined ) );
				await preserveSessionImages( page, resourceStore, url ).catch ( orElse( undefined ) );
				args.diagnostics?.push( ...await restoreRuntimeEmoji() );
				if ( args.beforeSerialize ) await args.beforeSerialize( page, { url, viewport: viewport.id, serverHtml } ).catch( orElse( undefined ) );
				// Consent managers can mount (or remount) after the load-time checks.
				// Keep route-local facts even when their copy differs from the entrypoint.
				await recordLateConsent();
				await restoreFramedStills( page ).catch( orElse( undefined ) );
				await waitForMountedMedia();
				const snapshot = await snapshotComponents( page ).catch ( orElse( undefined ) );
				state.componentBaseline = snapshot && Array.isArray( snapshot.components ) ? snapshot : { components: [], controls: [] };
				await markGalleryRoots( page ).catch ( orElse( undefined ) );
				// Scripted links are numbered in the serialized document; their destinations
				// are observed after the baseline, with the other interaction probes.
				state.scriptedLinkSignatures = plan.captureHtml || plan.captureMobileHtml ? await stampScriptedLinkCandidates( page, evaluateTimeoutMs ) : [];
				if ( args.sharedChrome?.inertFooterButtons ) await markInertFooterButtons( page, args.sharedChrome.inertFooterButtons, evaluateTimeoutMs ).catch( orElse( undefined ) );
				await markInitialDocument( page );
				await stampNodeIds( page );
				// Another profile of this route owns its moment: wait for it, then wait
				// (held) for the source to show it, so every document of the route agrees.
				const route = args.observeSource ? await args.routeMotion?.enter( url ) : undefined;
				const routeMoment = route?.moment;
				let aligned: Awaited<ReturnType<typeof alignSourceMotion>> | undefined;
				try {
					aligned = routeMoment ? await alignSourceMotion( page, routeMoment, paintedLast ? [ paintedLast ] : [], undefined, undefined, { probeWidth: false } ) : undefined;
					state.initialDocument = await capturePageHtml( page, args.diagnostics, serverHtml,
						observesBoxes && (plan.captureHtml || plan.captureMobileHtml) ? observation => { boxNodes = observation; } : undefined,
						args.observeSource ? ( { painted, latent, width, poses, moving, stills } ) => {
							samplePainted( painted );
							const motion = { painted, latent, width, poses, moving, stills, rotating: [ ...new Set( [ ...rotation.rotating, ...routeMoment?.rotating ?? [] ] ) ].sort() };
							recordSourceMotion( page, motion );
							route?.claim( motion );
						} : undefined );
				} finally {
					route?.leave();
					await aligned?.release();
				}
				playerSwaps = await readPlayerSwaps( page, state.initialDocument ).catch( orElse( undefined ) );
				if ( args.contentFrameSelectors?.length && ( plan.captureHtml || plan.captureMobileHtml ) ) {
					contentFrames = await captureContentFrames( page, args.contentFrameSelectors, resourceStore, args.diagnostics, fluidStrategy() === 'skip' ? undefined : frameWidths );
				}
				if ( await args.absentDocument?.( state.initialDocument ) ) {
					fail( 'goto', 'HTTP 404 (render matches absent nonce sibling)' );
					state.stopped = true;
					return;
				}
				// The serialized head is the initial one, so it is named by the title the
				// browser reported for it, before exploration could retitle the page.
				state.initialTitle = await page.evaluate( () => document.title ).catch ( orElse( undefined ) );
				state.documentUrl = await page.evaluate( () => ( { url: document.URL, baseUrl: document.baseURI } ) );
				if ( plan.captureMobileHtml ) state.documentHeight = await page.evaluate( () => document.documentElement.scrollHeight );
				const sourceDeadFragments = await page.evaluate( () => {
					const dead = new Set< string >();
					const documentUrl = new URL( document.URL );
					documentUrl.hash = '';
					for ( const link of document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) ) {
						try {
							const target = new URL( link.href );
							const fragment = decodeURIComponent( target.hash.slice( 1 ) );
							target.hash = '';
							if ( ! fragment || target.href !== documentUrl.href ) continue;
							if ( ! document.getElementById( fragment ) && ! Array.from( document.querySelectorAll( 'a[name]' ) ).some( anchor => anchor.getAttribute( 'name' ) === fragment ) ) dead.add( fragment );
						} catch {
							// Invalid URLs/fragments cannot supply evidence.
						}
					}
					return [ ...dead ];
				} );
				entry.sourceDeadFragments = { ...entry.sourceDeadFragments, [ viewport.id ]: sourceDeadFragments };
				state.restingChrome = await withEvaluateTimeout( readRestingChrome( page, args.sharedChrome ), CSS_ENTRANCE_SETTLE_TIMEOUT_MS + evaluateTimeoutMs ).catch( orElse( undefined ) );
			}
		},
		{
			id: 'root-class', when: () => isDesktop && plan.captureHtml, onFailure: 'drop-profile', partial: ( _ctx, error ) => { fail( 'evaluate', `root class source probe unproven: evaluate timeout or failure: ${ String( error ) }` ); }, run: async () => {
				const startedAt = Date.now();
				const onUnproven = ( reason: string ) => args.diagnostics?.push( {
					code: 'root_class_source_probe_unproven', reason: `${ url }: ${ reason }`,
				} );
				const initial = await withEvaluateTimeout( page.evaluate( () => ( {
					width: innerWidth,
					html: [...document.documentElement.classList].sort(),
					body: [...document.body.classList].sort(),
				} ) ), evaluateTimeoutMs );
				// Only the server document separates authored root classes from
				// runtime-added ones; without it, sample this route and prove nothing.
				const ladder = () => sampleRootClassLadder( page, undefined, onUnproven );
				const loadProbe = args.rootClassLoad;
				const fresh = loadProbe && args.sourceContextOptions && ! sourceLoad.externalNavigation && ! args.browserProfile.isMobile && ! entry.accessGate
					? ( samples: RootClassSample[], known: readonly RootClassContract[] ) => sampleLoadRootClasses( samples, known,
						width => loadProbe.open( { ...args.sourceContextOptions, viewport: { width, height: viewport.height } }, 'desktop' ),
						loadProbe.release, loadProbe.stylesheetBoundaries, () => {
							const $ = load( state.initialDocument );
							return [ ...$( 'style' ).map( ( _, style ) => $( style ).text() ).get(),
								...$( 'link[rel~="stylesheet"]:not([rel~="alternate"]):not([disabled])[href]' ).map( ( _, link ) => linkedStylesheet( $( link ).attr( 'href' )! )?.css ).get() ];
						} ).catch( error => {
							onUnproven( `fresh root class load unproven: ${ String( error ) }` );
							return orElse( [] )( error );
						} )
					: undefined;
				const result = serverHtml
					? await args.rootClassEvidence.contracts( url, serverHtml, initial, ladder, fresh )
					: { contracts: rootClassContracts( await ladder() ?? [] ), inheritedFrom: undefined };
				state.rootClassWidths = result.contracts;
				process.stderr.write( `[timing] root-class ${JSON.stringify( { url, durationMs: Date.now() - startedAt, inheritedFrom: result.inheritedFrom } )}\n` );
			}
		},
		{
			id: 'load-control-state', when: () => isDesktop && plan.captureHtml && Boolean( args.reflowPhoneViewport && args.rootClassLoad && args.sourceContextOptions ) && ! sourceLoad.externalNavigation && ! entry.accessGate,
			onFailure: 'best-effort', run: async () => {
				const probe = args.rootClassLoad!;
				loadControlState = await observeLoadControlState( state.initialDocument, args.reflowPhoneViewport!.width, viewport.width,
					await probe.stylesheetBoundaries( page ), async width => {
						try {
							const fresh = await probe.open( { ...args.sourceContextOptions, viewport: { width, height: viewport.height } }, 'desktop' );
							return await fresh.content();
						} finally { await probe.release(); }
					} );
			}
		},
		{
			id: 'box-tree', when: () => Boolean( boxNodes ), onFailure: 'throw', run: async () => {
				const observed: BoxTreeObservation | undefined = boxNodes;
				if (observed && 'mismatch' in observed) state.boxTreeMismatch = observed.mismatch;
				else if (observed) state.boxTree = await captureBoxTree(page, state.initialDocument, boxViewports(), { name: isDesktop || isMobile ? viewport.id! : `${ viewport.id }-document`, nodes: observed.nodes, rules: observed.rules }, mismatch => { state.boxTreeMismatch = mismatch; }, (name, mismatch) => {
					args.diagnostics?.push({ code: 'box_tree_viewport_dropped', reason: `${name}: ${describeBoxTreeMismatch(mismatch)}` });
				});
			}
		},
		{
			// Deferred captures checkpoint the existing page's alignment evidence;
			// only inline observation opens and measures reference pages.
			id: args.deferSourceObservation ? 'reference-handoff' : 'observe-source', onFailure: 'throw', run: async () => {
				await args.observeSource?.( page, url, viewport.id, sourceErrors(), args.browserProfile, viewport, undefined,
					referenceObservationBudgetMs( Math.min( args.routeDeadlineMs || 600_000, args.routeRemainingMs() ), args.routeProfilesLeft?.() ?? 1 ), args.entry.accessGate );
				if ( args.publishRenderedLinks && state.initialDocument ) {
					const location = state.documentUrl;
					if ( location && ! sourceLoad.externalNavigation && ! isRouteDrift( location.url, navigationUrl ) ) args.publishRenderedLinks( { html: state.initialDocument, ...location } );
				}
			}
		},
		{
			id: 'native-timelines', when: () => plan.captureHtml || plan.captureMobileHtml, onFailure: 'throw', run: async () => {
				// Evidence-producing catch: loseBlock retains the native timeline loss.
				const captureViewport = page.viewportSize();
				const loseBlock = async ( stage: FailureEntry['stage'], loss: Omit<NonNullable<ManifestEntry['blockLosses']>[number], 'unit' | 'profile'> ): Promise<boolean> => {
					try {
						if ( !( await pageResponds( page, evaluateTimeoutMs ) ) ) throw new Error( `no answer to an evaluate within ${ evaluateTimeoutMs }ms` );
						if ( captureViewport ) await withEvaluateTimeout( page.setViewportSize( captureViewport ), evaluateTimeoutMs );
						await withEvaluateTimeout( page.evaluate( () => window.scrollTo( { top: 0, left: 0, behavior: 'instant' } ) ), evaluateTimeoutMs );
					} catch ( error ) {
						fail( stage, `${ loss.reason }; the page did not return to its capture pose: ${ error instanceof Error ? error.message : String( error ) }` );
						return false;
					}
					( entry.blockLosses ??= [] ).push( { ...loss, unit: 'block', profile: viewport.id } );
					return true;
				};
				let unproven: string | undefined;
				try {
					const native = await captureNativeViewTimelines( page, viewport.id, evaluateTimeoutMs );
					if ( native.samples.length || native.status === 'unproven' ) {
						const path = join( outputDir, 'native-view-timelines', viewport.id, `${ slug }.json` );
						mkdirSync( dirname( path ), { recursive: true } );
						writeFileSync( path, JSON.stringify( native, null, 2 ) );
						entry.nativeViewTimelines ??= {};
						entry.nativeViewTimelines[viewport.id] = { path: `native-view-timelines/${ viewport.id }/${ slug }.json`, preserved: native.preserved, losses: native.losses, status: native.status, failures: native.failures };
					}
					if ( native.status === 'unproven' ) unproven = `native timeline source capture unproven: ${ native.failures.join( '; ' ) }`;
				} catch ( error ) {
					unproven = `native timeline capture failed: ${ String( error ) }`;
				}
				// Unproven timelines carry no effects into the page; the evidence record above keeps the loss.
				if ( unproven !== undefined && !( await loseBlock( 'evaluate', { code: 'native_timeline_unproven', reason: unproven, severity: 'warning' } ) ) ) state.stopped = true;
			}
		},
		{
			id: 'fluid', when: () => fluidStrategy() !== 'skip', onFailure: 'throw', run: async () => {

				// Keep the capture-width selection inputs before any sweep resizes the page.
				const capturePictures = ( isDesktop || isMobile ) && /<picture\b/i.test( state.initialDocument )
					? ( await withEvaluateTimeout( page.evaluate( collectImageRenditionFacts, { slotPaths: [] } ), evaluateTimeoutMs ).catch( orElse( undefined ) ) )?.pictures
					: undefined;
				// Sweep classes before learning: resize-driven ancestor state changes can
				// suspend fluid authority and remove segment markers. Learn from the
				// settled post-sweep state, with no class-probe resizes left to undo it.
				const classes = fluidStrategy() === 'classes-and-geometry' ? await captureViewportClassStates( page, {
					...( args.fluidWidths ? { widths: args.fluidWidths } : {} ),
					settleMs: Math.max( args.settleMs, 800 ),
					...( args.classBreakpoints ? { breakpoints: args.classBreakpoints } : {} ),
					...( args.classMemo ? { memo: args.classMemo } : {} ),
					// An optional optimization: never more than a quarter of this
					// profile's share of the route, so later profiles still fit.
					budgetMs: viewportClassSweepBudgetMs( Math.min( args.routeDeadlineMs || 600_000, args.routeRemainingMs() ), args.routeProfilesLeft?.() ?? 1 ),
					onWidth: observeWidth,
				} ).catch ( orElse( undefined ) ) : undefined;
				if ( classes?.budgetExhausted ) args.diagnostics?.push( { code: 'viewport_class_sweep_budget_exhausted', reason: `viewport class sweep stopped at its probe or time budget after ${ classes.sampledWidths.length } widths; unproven class toggles stay at the capture width` } );
				let sweep: FluidSweepStats | undefined;
				try {
					await args.beforeFluid?.( page, { url, viewport: viewport.id, serverHtml } ).catch ( orElse( undefined ) );
					const learned = await learnAndApplyFluidGeometry( page, {
						// The middle layout's learned rules name its own geometry ids, never the phone document's.
						document: documentId,
						...( args.fluidWidths ? { widths: args.fluidWidths } : {} ),
						...( args.fluidWidthRange ? { widthRange: args.fluidWidthRange } : {} ),
						settleMs: Math.max( args.settleMs, 800 ),
						...( args.fluidMemo ? { memo: args.fluidMemo } : {} ),
						coarse: frameWidths.size > 0,
						onSweep: stats => { sweep = stats; },
						onWidth: observeWidth,
					} );
					sweep ??= { sampled: learned.sampledWidths.length, reused: 0, waitedMs: 0 };
					entry[isDesktop ? 'fluid' : 'fluidMobile'] = {
						applied: learned.applied,
						unmodelled: learned.unmodelled,
						breakpoints: learned.breakpoints,
						canvasFloor: learned.canvasFloor,
						byKind: learned.byKind,
						sampledWidths: learned.sampledWidths,
					};
					const unproven = [
						learned.lostWidths ? `no measurement at ${ learned.lostWidths.join( ', ' ) }px after a retry` : '',
						learned.unstableWidths ? `readings at ${ learned.unstableWidths.join( ', ' ) }px could not be confirmed by a second visit` : '',
					].filter( Boolean ).join( '; ' );
					if ( unproven ) args.diagnostics?.push( { code: 'fluid_geometry_unproven', reason: `${ documentId }: ${ unproven }; responsive geometry there follows the neighbouring widths` } );
					if ( learned.undecided ) args.diagnostics?.push( { code: 'fluid_geometry_unproven', reason: `${ documentId }: resize work did not finish in time to tell whether the page responds to width; script-written geometry stays at the capture width` } );
				} catch ( error ) {
					// Evidence-producing diagnostic stays in-step.
					// Never fail a capture over the optimization: a frozen copy still
					// beats no copy, and the diagnostics record that it stayed frozen.
					entry[isDesktop ? 'fluid' : 'fluidMobile'] = {
						applied: 0, unmodelled: 0, breakpoints: [], canvasFloor: null, byKind: {},
						diagnostic: `fluid learning failed: ${ error instanceof Error ? error.message : String( error ) }`,
					};
					args.diagnostics?.push( { code: 'fluid_geometry_unproven', reason: `${ documentId }: ${ entry[isDesktop ? 'fluid' : 'fluidMobile']!.diagnostic }; script-written geometry stays at the capture width` } );
				}
				// Whether this document shared another route's sweep (see FluidSeriesMemo).
				process.stderr.write( `${ fluidSweepLogLine( url, documentId, sweep ) }\n` );
				if ( classes && classes.aliased > 0 && entry.fluid ) entry.fluid.byKind['viewport-class'] = classes.aliased;
				// A sweep that learned nothing may have skipped the profile's
				// rendition widths; with nothing applied, visiting them cannot disturb the copy.
				const pose = page.viewportSize();
				const fluidRecord = entry[isDesktop ? 'fluid' : 'fluidMobile'];
				if ( pose && fluidRecord && ! fluidRecord.diagnostic && fluidRecord.applied === 0 && ! classes?.aliased && ( isDesktop || isMobile ) ) {
					// Only a document export could recover something from pays for the visit.
					const recoverable = /<picture\b/i.test( state.initialDocument ) || loadingSlotPaths( state.initialDocument ).length > 0 || ( state.initialDocument.match( /<img\b[^>]*>/gi ) ?? [] ).some( tag => /\ssrcset=["'][^"']*\d(?:\.\d+)?x\b/i.test( tag ) && ! /\ssizes=/i.test( tag ) );
					const missing = recoverable ? ( args.renditionWidths ?? [] ).filter( width => width !== pose.width && ! renditions.has( width ) ) : [];
					await visitWidths( page, missing, pose, Math.max( args.settleMs, 800 ), observeRenditions ).catch ( orElse( undefined ) );
				}
				// The same holds for what the page embeds: it can follow a width the page's own geometry ignores.
				if ( pose && fluidRecord && ! fluidRecord.diagnostic && fluidRecord.applied === 0 && ! classes?.aliased && frameWidths.size > 0 )
					await visitWidths( page, frameWidths.missing( args.fluidWidths ?? COARSE_SWEEP_WIDTHS ), pose, Math.max( args.settleMs, 800 ), width => frameWidths.observe( width ) ).catch( orElse( undefined ) );
				const releasable = releasableBreakRuns( lineBreaks.values() );
				if ( releasable.length > 0 ) {
					state.releasedBreaks = await withEvaluateTimeout( page.evaluate( verifyReleasedBreaks, releasable ), evaluateTimeoutMs ).catch( orElse( [] ) );
					process.stderr.write( `[fluid] ${ url } line-breaks=${ state.releasedBreaks.length }/${ releasable.length } document=${ documentId }\n` );
				}
				if ( capturePictures?.length ) {
					const original = renditions.get( viewport.width ) ?? { viewport: viewport.width, images: [] };
					renditions.set( viewport.width, { ...original, pictures: capturePictures } );
				}
				if ( renditions.size ) entry.imageRenditions = { ...entry.imageRenditions, [ viewport.id ]: [ ...renditions.values() ] };
			}
		},
		{
			id: 'srcset-selection', continuePhase: true, when: () => plan.captureHtml || plan.captureMobileHtml, onFailure: 'best-effort', run: async () => {
				await resourceStore.captureSelectedSrcsets( page, args.sourceContextOptions, args.sourceTraffic );
			}
		},
		{
			id: 'before-serialize-cleanup', continuePhase: true, onFailure: 'throw', run: async () => {
				// Remove attributed non-content islands before interaction evidence and HTML.
				args.diagnostics?.push( ...await removeRuntimeWidgets( page ) );
				// Restore runtime emoji replacement images to their authored text (#954),
				// so screenshots, interaction evidence and HTML all record text where the
				// source's emoji script had swapped in Twemoji images.
				args.diagnostics?.push( ...await restoreRuntimeEmoji() );

			}
		},
		{
			id: 'before-serialize', bound: { evaluateMs: CSS_ENTRANCE_SETTLE_TIMEOUT_MS + SCRIPT_MOTION_BUDGET_MS + SCRIPT_FADE_EXTENSION_MS + evaluateTimeoutMs }, onFailure: 'best-effort', run: async () => {
				await settleScriptEntrances();
			}
		},
		{
			id: 'glyph-colors', when: () => plan.captureHtml || plan.captureMobileHtml, onFailure: 'best-effort', run: async () => {
				await recordGlyphColors( page, {}, args.glyphColors );
			}
		},
		{
			// After every sweep, so only what fluid learning left alone is carried.
			id: 'load-geometry', when: () => isDesktop && plan.captureHtml && Boolean( args.loadGeometry ), onFailure: 'best-effort', run: async () => {
				const { rules: own, checked, covering, from } = args.loadGeometry!;
				const rules = own ?? ( serverHtml ? await covering.covering( { scripts: externalScriptSources( serverHtml, url ), inlineHash: inlineRuntimeHash( serverHtml, url ) } ) : [] );
				const { html, evidence } = await projectLoadGeometry( page, state.initialDocument, { rules, checked: Boolean( own ) && checked, from } );
				if ( ! evidence ) return;
				state.initialDocument = html;
				entry.loadGeometry = evidence;
				process.stderr.write( `[load-geometry] ${ url } carried=${ evidence.carried.length }\n` );
			}
		},
		{
			id: 'serialize', when: () => plan.captureHtml, onFailure: 'best-effort', partial: ( _ctx, error ) => { fail( 'content', error ); }, run: async () => {
				const { html, documentUrl } = await serializeDocument( false );
				const shellSelector = matchClientErrorShell( html, args.clientErrorShellSelectors );
				// Even though the HTML comes from the baseline, do not publish it
				// alongside evidence gathered from a different route.
				const capturedUrl = isRouteDrift( documentUrl.url, navigationUrl ) ? documentUrl.url : page.url();
				if ( sourceLoad.externalNavigation ) {
					// A blocked external request leaves the loader DOM intact, not a public
					// route; the failure was recorded when the lock blocked it.
				} else if ( isRouteDrift( capturedUrl, navigationUrl ) ) {
					fail( 'content', `route drift: captured ${ capturedUrl } while attempting to capture ${ url } (a control navigated the page mid-capture); HTML not persisted` );
				} else if ( isStackingArtifact( html ) ) {
					fail( 'content', `nested document capture (${ countBodyTags( html ) } <body> in one page); HTML not persisted` );
				} else if ( isDesktop && args.requireNonEmptyDocument && isEmptyDocumentRender( html ) ) {
					fail( 'content', 'rendered document is empty' );
				} else if ( ! args.entry.accessGate && args.refuseSignInGate?.( html, capturedUrl ) ) {
					state.stopped = true;
				} else if ( shellSelector !== undefined ) {
					// The source's client runtime crashed under capture and replaced the
					// document with its framework error shell. It is never page content:
					// refuse it and let the route fail by name (route_capture_failed).
					fail( 'content', `${ CLIENT_ERROR_SHELL_FAILURE }: the page's client runtime replaced the document with its framework error shell (matched ${ shellSelector }); HTML not persisted` );
				} else {
					mkdirSync( dirname( plan.paths.html ), { recursive: true } );
					const tree = bindSavedBoxTree( html, isDesktop || isMobile ? 'Saved document' : `Saved ${ viewport.id } document`, observesBoxes );
					writeFileSync( plan.paths.html, html );
					writeBoxTree( outputDir, plan.paths.html, tree );
					await recordSourceHostedFrame( html );
					args.glyphColors?.defer( plan.paths.html, html );
					entry.html = relative( outputDir, plan.paths.html );
					entry.documents = { ...entry.documents, [viewport.id]: documentUrl };
				}
			}
		},
		{
			id: 'serialize', when: () => isMobile && plan.captureMobileHtml, onFailure: 'best-effort', partial: ( _ctx, error ) => { fail( 'content', error ); }, run: async () => {
				const { html: mhtml, documentUrl } = await serializeDocument( true );
				// Same route-identity guard as the desktop HTML write above — best-effort
				// here too, so a drifted mobile capture just leaves the page
				// desktop-only rather than recording a failure of its own.
				if ( !sourceLoad.externalNavigation && !isRouteDrift( documentUrl.url, navigationUrl ) && !isRouteDrift( page.url(), navigationUrl ) && !isStackingArtifact( mhtml ) && matchClientErrorShell( mhtml, args.clientErrorShellSelectors ) === undefined ) {
					mkdirSync( dirname( plan.paths.htmlMobile ), { recursive: true } );
					const tree = bindSavedBoxTree( mhtml, 'Saved mobile document', true );
					writeFileSync( plan.paths.htmlMobile, mhtml );
					writeBoxTree( outputDir, plan.paths.htmlMobile, tree );
					await recordSourceHostedFrame( mhtml );
					args.glyphColors?.defer( plan.paths.htmlMobile, mhtml );
					entry.mobileHtml = relative( outputDir, plan.paths.htmlMobile );
					entry.documents = { ...entry.documents, mobile: documentUrl };
					if ( state.documentHeight !== undefined ) mobileHeights[slug] = state.documentHeight;
				}
			}
		},
		{
			id: 'screenshot', when: () => plan.captureFullpage, onFailure: 'best-effort', partial: ( _ctx, error ) => { const msg = error instanceof Error ? error.message : String( error ); fail( /screenshot timeout/.test( msg ) ? 'screenshot-timeout' : 'screenshot-fullpage', msg ); }, run: async () => {

				const buf = await withScreenshotTimeout(
					page.screenshot( { fullPage: true, type: 'png' } ),
					screenshotTimeoutMs
				);
				mkdirSync( dirname( plan.paths.fullpage ), { recursive: true } );
				writeFileSync( plan.paths.fullpage, buf );
				const rel = `screenshots/${ viewport.id }/${ slug }.png`;
				if ( isDesktop ) entry.desktop = rel;
				else if ( isMobile ) entry.mobile = rel;
			}
		},
		{
			id: 'sections', when: () => isDesktop && plan.captureSections, onFailure: 'best-effort', run: async () => {

				SectionSpecsStore.load( outputDir ).set( url, await extractFull( page, evaluateTimeoutMs ) );
				// Point at the store's ACTUAL path (keyed by slugify(url)); the screenshot
				// `slug` may be a collision-deduped variant (`-2`), which the store doesn't use.
				entry.sections = `sections/${ slugify( url ) }.json`;
			}
		},
		{
			id: 'sections', when: () => isMobile && plan.captureMobileSections, onFailure: 'best-effort', run: async () => {

				SectionSpecsStore.loadMobile( outputDir ).set( url, await extractFull( page, evaluateTimeoutMs ) );
			}
		},
		{
			id: 'scroll-pose', continuePhase: true, when: () => plan.captureScrolled, onFailure: 'best-effort', partial: ( _ctx, error ) => { const msg = error instanceof Error ? error.message : String( error ); fail( /screenshot timeout/.test( msg ) ? 'screenshot-timeout' : 'screenshot-scrolled', msg ); }, run: async () => {
				const docHeight = await page.evaluate( () => document.documentElement.scrollHeight );
				const scrollY = viewport.height * SCROLL_OFFSET_RATIO;
				if ( docHeight < scrollY + viewport.height ) {
					// Page is shorter than scroll-offset + viewport. No distinct scrolled
					// state to capture. Skip silently (not a failure).
				} else {
					// Explicit-instant: css scroll-behavior:smooth would GLIDE here and
					// the snap would clip mid-glide at the wrong scroll origin (see
					// page-helpers triggerLazyLoad for the full smooth-scroll rationale).
					await page.evaluate(
						( y: number ) => window.scrollTo( { top: y, left: 0, behavior: 'instant' } ),
						scrollY
					);
					state.scrolledReady = true;
					// Plain viewport-sized screenshot of the now-scrolled page.
					// fullPage:false captures the current viewport — no clip needed.
					// (A clip would have to be inside the 0..viewport.height image, not at
					// the page's absolute scroll position.)

				}
			}
		},
		{
			id: 'screenshot', when: () => state.scrolledReady, onFailure: 'best-effort', partial: ( _ctx, error ) => { const msg = error instanceof Error ? error.message : String( error ); fail( /screenshot timeout/.test( msg ) ? 'screenshot-timeout' : 'screenshot-scrolled', msg ); }, run: async () => {

				const buf = await withScreenshotTimeout(
					page.screenshot( { fullPage: false, type: 'png' } ),
					screenshotTimeoutMs
				);
				mkdirSync( dirname( plan.paths.scrolled ), { recursive: true } );
				writeFileSync( plan.paths.scrolled, buf );
				const rel = `screenshots/${ viewport.id }/${ slug }.scrolled.png`;
				if ( isDesktop ) entry.desktopScrolled = rel;
				else if ( isMobile ) entry.mobileScrolled = rel;
			}
		},
		{
			id: 'analysis', when: () => isDesktop && shouldAnalyze, onFailure: 'best-effort', partial: ( _ctx, error ) => { fail( 'evaluate', error ); }, run: async () => {

				const analysis = await analyzePage( page, evaluateTimeoutMs );
				entry.metadata = analysis.metadata;
				aggregator.add( url, analysis );
			}
		},
		{
			id: 'chrome', when: () => isDesktop && shouldAnalyze, onFailure: 'best-effort', partial: ( _ctx, error ) => { console.error( `[chrome-fidelity] skipped ${ url }: ${ error instanceof Error ? error.message : String( error ) }` ); }, run: async () => {
				// Write into the screenshots dir — where the audit driver reads it from
				// (readChromeFidelity(join(outputDir, 'screenshots'))). Must stay in sync.
				const n = await captureChromeFidelity(
					page,
					url,
					join( outputDir, 'screenshots' ),
					CHROME_AUDIT_PROPERTIES
				);
				console.error( `[chrome-fidelity] ${ url } -> ${ n } elements` );
			}
		},
		{
			// Swaps already in the document come from the baseline reading: the width
			// probes since can make a responsive player swap back and forth.
			id: 'player-swaps', continuePhase: true, when: () => Boolean( playerSwaps && args.onPlayerSwaps ), onFailure: 'best-effort', run: async () => {
				const { late } = await readPlayerSwaps( page, state.initialDocument );
				args.onPlayerSwaps!( { ...playerSwaps!, late } );
			}
		},
		{
			id: 'cleanup-audit', onFailure: 'throw', run: async () => {

				const cleanup = await readSourceCleanup( page, sourcePolicy );
				entry.cleanup = { policy: sourcePolicy, reports: [...( entry.cleanup?.reports ?? [] ), cleanup] };
				if ( cleanup.failures.length || cleanup.residual ) throw new Error('Source cleanup incomplete; see cleanup evidence');
				// Fail closed: a provider gate stripped from a route that kept no
				// content, without the placeholder note, would ship an empty page.
				const strippedGate = entry.accessGate ? undefined : accessGateRemoval( cleanup, sourcePolicy );
				if ( strippedGate && ! ( await page.evaluate( () => Boolean( document.querySelector( 'main,[role="main"]' ) ) ) ) ) {
					throw new Error( `Access gate ${ strippedGate.rule } was removed after the placeholder step; the route would ship without its members-only note` ); // failure-class: representability:route
				}

			}
		},
	];
}
