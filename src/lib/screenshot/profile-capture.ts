/**
 * Profile phase: capture one route profile in its own browser context.
 *
 *   attempt: open context → profile pass (profile-pass.ts) → record profile → settle and close context
 *   retry:   a crashed renderer, client error shell, stalled page, page that
 *            never played its entrances, failed stylesheet, empty linked render, phone document lost to an
 *            evaluate timeout or pass that saved no document after its page reloaded
 *            itself gets one fresh context (after a browser relaunch when the
 *            browser itself disconnected)
 */
import { observeWindowOpens } from './probe-guards.js';
import { rmSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright';
import { isSignInGateRender, SourceLoginRequiredError } from '../access-gate.js';
import { createSourceContext, sourceContextOptions } from '../browser-kit/index.js';
import { attributeSourceDocuments, attributeSourcePhase, forgetSourceDocument } from '../browser-kit/source-traffic.js';
import { isIntegrityError, orElse } from '../failure-class.js';
import { navigateSourceDocument, reuseReloadedDocument, SOURCE_NAVIGATION_LIMITS, sourceReloaded, trackCaptureResizes } from '../source-navigation.js';
import { documentRequestUrl } from '../url/route-key.js';
import { observeViewportEntrances } from '../viewport-entrances.js';
import { isSourceCaptureUrl } from './absent-document.js';
import { CLIENT_ERROR_SHELL_FAILURE, type CapturePerViewportArgs } from './baseline-steps.js';
import { isRouteDrift } from './document-integrity.js';
import { sendLog } from './capture-log.js';
import { ENTRANCES_UNWATCHED_FAILURE, PAGE_STALLED_FAILURE, WIDGET_UNFINISHED_FAILURE } from './load-baseline.js';
import { renditionWidths, replayBrowserIdentity } from './capture-profiles.js';
import type { CaptureRun } from './capture-run.js';
import { desktopDocumentFrom, servedWidthRange } from './device-mode.js';
import { freshLoadMeasurement } from './device-mode-probe.js';
import type { FailureEntry, ManifestEntry, ProfileDiagnostic } from './manifest-queue.js';
import { observeMotionHold } from './motion-hold.js';
import { planArtifacts, type ArtifactPlan } from './output-layout.js';
import { dismissOverlays, namesEvaluateTimeout, reportReadiness, waitForStable } from './page-helpers.js';
import { guardPageErrors, PAGE_ERROR_STORM } from './page-error-guard.js';
import { createPhaseLedger, type PhaseLedger } from './phase-ledger.js';
import { capturePerViewport } from './profile-pass.js';
import { capturedAt, type RouteCapture } from './route-plan.js';
import { observeRuntimeStyleWrites } from './runtime-style-writes.js';
import { observeAuthoredClasses } from './initial-document.js';
import { installRuntimeWidgetAttribution } from './runtime-widgets.js';
import { SCRIPT_LOAD_FAILURE, trackScriptLoads } from './script-load.js';
import { STYLESHEET_LOAD_FAILURE, observeStylesheetLoadErrors, stylesheetLoadFailure, trackStylesheetLoads } from './stylesheet-load.js';
import type { Viewport } from './types.js';
import { observeFramedStills, observePlayerSwaps, type PlayerSwaps } from './player-swap.js';
import { observeViewportWork } from './viewport-work.js';

export interface ProfileResult {
	profileEntry: ManifestEntry;
	failures: FailureEntry[];
	/** A profile beyond the built-in desktop and phone ones. */
	additional: boolean;
	/** Stills this profile's page swapped for videos (`player-swap.ts`). */
	playerSwaps?: PlayerSwaps;
}

/** One profile's evidence, kept across its attempts. */
interface ProfileState {
	viewport: Viewport;
	plan: ArtifactPlan;
	recovery: boolean;
	additional: boolean;
	profileEntry: ManifestEntry;
	failures: FailureEntry[];
	/** The previous attempt's page, when it reloaded itself during the pass. */
	reloadedPage?: Page;
	identity?: ReturnType< typeof replayBrowserIdentity >;
	contextOptions?: BrowserContextOptions;
	playerSwaps?: PlayerSwaps;
}

/** One attempt's browser, context and guards. */
interface ProfileAttempt {
	browser: Browser;
	failuresBefore: number;
	retry: boolean;
	context?: BrowserContext;
	rendererCrashed: boolean;
	errorGuard?: ReturnType< typeof guardPageErrors >;
	phases: PhaseLedger;
	diagnostics: ProfileDiagnostic[];
}

export async function captureProfile( run: CaptureRun, route: RouteCapture, viewport: Viewport, recovery = false ): Promise< ProfileResult | undefined > {
	const { url, slug } = route.claim;
	const { lifecycle } = run;
	// A route abandoned at its deadline captures no further profiles.
	if ( lifecycle.retired( url ) ) return undefined;
	const plan = recovery
		? planArtifacts( { outputDir: run.config.run.outputDir, slug, force: true, captureImages: run.config.profile.captureImages } )[ viewport.id as 'desktop' | 'mobile' ]
		: route.profiles.planFor( viewport );
	if ( ! plan.needsLoad ) return undefined;
	const state: ProfileState = {
		viewport, plan, recovery, additional: ! [ 'desktop', 'mobile' ].includes( viewport.id ),
		profileEntry: { slug, capturedAt: capturedAt() }, failures: [],
	};
	for ( let retry = false; ; retry = true ) {
		if ( lifecycle.retired( url ) ) return undefined;
		if ( retry ) forgetSourceDocument( run.config.source.governors, url );
		const attempt = startAttempt( run, route, state, retry );
		await runAttempt( run, route, state, attempt );
		markAttemptFailures( url, state, attempt );
		// Deadline/teardown disconnects are intentional, not crashes. A late
		// observer must never resurrect the browser after capture returned.
		if ( lifecycle.retired( url ) ) return undefined;
		if ( attemptFailures( state, attempt ).some( failure => failure.error.startsWith( STYLESHEET_LOAD_FAILURE ) ) ) discardProfileArtifacts( state, slug );
		if ( ! await retryProfile( run, route, state, attempt ) ) break;
		// The first pass may have recorded both documents. Its files stay: the
		// retry overwrites its own, and the route's other profile writes beside them.
		if ( state.reloadedPage && ! savedDocument( state ) ) resetProfileEntry( state, slug );
		state.failures.length = attempt.failuresBefore;
		state.profileEntry.blockLosses = undefined;
		state.playerSwaps = undefined;
	}
	return { profileEntry: state.profileEntry, failures: state.failures, additional: state.additional, playerSwaps: state.playerSwaps };
}

function startAttempt( run: CaptureRun, route: RouteCapture, state: ProfileState, retry: boolean ): ProfileAttempt {
	const { url } = route.claim;
	const attempt: ProfileAttempt = {
		browser: run.browser.current, failuresBefore: state.failures.length, retry, rendererCrashed: false, diagnostics: [],
		// A stalled route names the step it entered last (#817) through the
		// per-route deadline's abandonment reason; `route-phases` times the rest.
		phases: createPhaseLedger( Date.now, ( phase ) => {
			run.lifecycle.note( url, state.viewport.id, phase );
			if ( attempt.context ) attributeSourcePhase( attempt.context, phase );
		} ),
	};
	return attempt;
}

const attemptFailures = ( state: ProfileState, attempt: ProfileAttempt ): FailureEntry[] => state.failures.slice( attempt.failuresBefore );

const packageRoot = fileURLToPath( new URL( '../../../', import.meta.url ) );

/** Keep the throw site, not the whole stack, in a route's public failure record. */
export function unexpectedRouteFailureReason( error: unknown ): string {
	if ( ! ( error instanceof Error ) ) return String( error );
	const frame = error.stack?.split( '\n' ).find( line => /^\s+at /.test( line ) )?.trim();
	if ( ! frame ) return error.message;
	const portable = frame.replace( /(^at (?:async )?|\()(file:\/\/\/.*|\/.*|[a-z]:[\\/].*)(:\d+:\d+\)?)$/i, ( _, prefix: string, path: string, suffix: string ) => {
		const absolute = path.startsWith( 'file:' ) ? fileURLToPath( path ) : path;
		return `${ prefix }${ relative( packageRoot, absolute ).split( sep ).join( '/' ) }${ suffix }`;
	} );
	// Route summaries keep only the first line; preserve any details after it.
	const [ reason, ...details ] = error.message.split( '\n' );
	return [ `${ reason } (${ portable })`, ...details ].join( '\n' );
}

async function runAttempt( run: CaptureRun, route: RouteCapture, state: ProfileState, attempt: ProfileAttempt ): Promise< void > {
	const { url } = route.claim;
	const { viewport } = state;
	attempt.phases.enter( 'context' );
	try {
		const page = await openProfilePage( run, url, state, attempt );
		try {
			try {
				await capturePerViewport( profilePassArgs( run, route, state, attempt, page ) );
			} finally {
				state.reloadedPage = sourceReloaded( page ) ? page : undefined;
			}
			const stylesheetFailure = await stylesheetLoadFailure( page );
			if ( stylesheetFailure && ! state.failures.some( failure => failure.error === stylesheetFailure ) ) {
				state.failures.push( { url, viewport: viewport.id, stage: 'content', error: stylesheetFailure, timestamp: capturedAt(), attempt: 1 } );
			}
		} finally {
			recordProfile( run, route, state, attempt );
		}
	} catch ( err ) {
		state.failures.push( {
			url,
			viewport: viewport.id,
			stage: 'goto',
			error: unexpectedRouteFailureReason( err ),
			timestamp: new Date().toISOString(),
			attempt: 1,
		} );
	} finally {
		await closeProfileContext( run, route, state, attempt );
	}
}

async function openProfilePage( run: CaptureRun, url: string, state: ProfileState, attempt: ProfileAttempt ): Promise< Page > {
	const { source, page: pageConfig, profile } = run.config;
	const { entryUrl } = run.inventory;
	const { viewport } = state;
	// entryUrl (not `url`) is what gets navigated to harvest a session:
	// some sources gate every route/asset behind a session only the
	// tokenized ENTRY url establishes. Keyed by origin, so this navigates
	// once per run — every worker and viewport for every route reuses it.
	state.contextOptions = run.profiles.contextOptions( viewport, await sourceContextOptions( attempt.browser, entryUrl, { publicUrlsOnly: source.publicUrlsOnly, governors: source.governors } ) );
	state.identity = replayBrowserIdentity( state.contextOptions );
	const context = attempt.context = await createSourceContext( attempt.browser, state.contextOptions, { governors: source.governors, sourceUrl: entryUrl, sourceTelemetry: source.sourceTelemetry } );
	attributeSourceDocuments( context, attempt.retry || state.recovery ? 'retry' : `capture-${ viewport.id }`, url );
	run.lifecycle.track( url, context );
	// tsx/esbuild's keepNames transform wraps named const arrows with
	// `__name(fn, 'name')` calls; that helper doesn't exist in the browser
	// context. Polyfill as a no-op so our evaluate() closures can run.
	// String-form init script bypasses tsx transformation entirely.
	await context.addInitScript( `
	          if (typeof globalThis.__name === 'undefined') {
	            globalThis.__name = function (fn) { return fn; };
	          }
	        ` );
	await installRuntimeWidgetAttribution( context );
	await context.addInitScript( observeViewportEntrances );
	await context.addInitScript( observeRuntimeStyleWrites );
	await context.addInitScript( observeAuthoredClasses );
	await context.addInitScript( observeWindowOpens );
	await context.addInitScript( observeViewportWork );
	await context.addInitScript( observeMotionHold );
	await context.addInitScript( observePlayerSwaps );
	await context.addInitScript( observeFramedStills );
	await context.addInitScript( observeStylesheetLoadErrors );
	const page = await context.newPage();
	trackStylesheetLoads( page );
	trackScriptLoads( page );
	trackCaptureResizes( page );
	if ( state.reloadedPage ) reuseReloadedDocument( state.reloadedPage, page );
	await pageConfig.initScript?.( page ).catch( orElse( undefined ) );
	attempt.errorGuard = guardPageErrors( page, reason => {
		attempt.diagnostics.push( { code: PAGE_ERROR_STORM, reason } );
		state.failures.push( { url, viewport: viewport.id, stage: 'evaluate', error: `${ PAGE_ERROR_STORM }: ${ reason }`, timestamp: new Date().toISOString(), attempt: 1 } );
	}, profile.maxPageErrorsPerSecond );
	reportReadiness( page, ( name, outcome ) => attempt.phases.wait( name, outcome ), pageConfig.telemetryRequest );
	page.once( 'crash', () => { attempt.rendererCrashed = true; } );
	return page;
}

/**
 * Same identity and source-governed context, but never navigate the
 * candidate itself or add the nonce to the discovery frontier.
 */
function absentDocumentProbe( run: CaptureRun, url: string, attempt: ProfileAttempt ): CapturePerViewportArgs['absentDocument'] {
	const { source } = run.config;
	return html => run.evidence.absentDocumentProbes.matches( url, html, async sibling => {
		let probe: Page | undefined;
		try {
			probe = await attempt.context!.newPage();
			attributeSourceDocuments( probe, 'absent-probe', url );
			const navigation = await navigateSourceDocument( probe, sibling, { publicUrlsOnly: source.publicUrlsOnly, routeScope: source.routeScope, timeoutMs: SOURCE_NAVIGATION_LIMITS.timeoutMs } );
			const status = navigation.response?.status() ?? 0;
			if ( status !== 200 || navigation.boundary || navigation.redirectedTo || navigation.scriptNavigationUrl ) return undefined;
			await waitForStable( probe );
			// A client router that moved the sibling to another route (History API,
			// no document request) rendered that route, not an unknown path: no
			// more evidence than the server redirect refused above.
			if ( isRouteDrift( probe.url(), sibling ) ) return undefined;
			await dismissOverlays( probe );
			return { status, html: await probe.content() };
		} catch ( error ) {
			if ( isIntegrityError( error ) ) throw error; // failure-class: integrity
			return undefined;
		} finally {
			await probe?.close().catch( orElse( undefined ) );
		}
	} );
}

/** Everything one profile pass reads: run evidence, the route's profile config, and this attempt. */
function profilePassArgs( run: CaptureRun, route: RouteCapture, state: ProfileState, attempt: ProfileAttempt, page: Page ): CapturePerViewportArgs {
	const { source, page: pageConfig, profile } = run.config;
	const { primaryUrl } = run.config.inventory;
	const { entryUrl, urls, primaryRef } = run.inventory;
	const { url, slug, startedAt, shouldAnalyze } = route.claim;
	const { viewport, contextOptions, identity } = state;
	const routeDevice = route.device.decision;
	const routeDeadlineMs = run.lifecycle.deadlineMs;
	const linked = ! isSourceCaptureUrl( url, primaryUrl ?? urls[ 0 ] );
	const { phoneProfile } = run.profiles;
	const { evidence, artifacts } = run;
	return {
		page,
		sourceContextOptions: contextOptions,
		sourceTraffic: { governors: source.governors, sourceUrl: entryUrl, sourceTelemetry: source.sourceTelemetry },
		rootClassEvidence: evidence.rootClassEvidence,
		rootClassLoad: viewport.id === 'desktop' && state.plan.captureHtml ? freshLoadMeasurement( {
			browser: attempt.browser, url, resourceStore: artifacts.resourceStore,
			publicUrlsOnly: source.publicUrlsOnly, routeScope: source.routeScope, governors: source.governors, sourceTelemetry: source.sourceTelemetry,
			cleanupPolicy: pageConfig.cleanupPolicy, removeSelectors: pageConfig.removeSelectors, prepareCapture: pageConfig.prepareCapture,
			initScript: pageConfig.initScript, telemetryRequest: pageConfig.telemetryRequest,
		} ) : undefined,
		routeMotion: evidence.routeMotion,
		expectedPlayers: route.expectedPlayers,
		onPlayerSwaps: swaps => { state.playerSwaps = swaps; },
		requireNonEmptyDocument: linked,
		get refuseSignInGate() {
			const sourceUrl = run.inventory.entrypoint;
			if ( ! sourceUrl || ( url !== sourceUrl && url !== run.queue.entryTarget ) ) return undefined;
			return ( html: string, documentUrl: string ) => {
				if ( run.lifecycle.retired( url ) || ! isSignInGateRender( html, documentUrl, true ) ) return false;
				run.lifecycle.refuseLogin( new SourceLoginRequiredError( { sourceUrl, targetUrl: documentUrl } ) );
				return true;
			};
		},
		absentDocument: linked ? absentDocumentProbe( run, url, attempt ) : undefined,
		routeDeadlineMs,
		routeRemainingMs: () => routeDeadlineMs ? Math.max( 1, routeDeadlineMs - ( Date.now() - startedAt ) ) : 600_000,
		// This profile and the ones still to load share what the route has left.
		routeProfilesLeft: () => Math.max( 1, route.profiles.profiles.filter( other => ! route.merged.has( other.id ) && route.profiles.planFor( other ).needsLoad ).length ),
		probeOverrun: ms => evidence.probeOverruns.set( url, ( evidence.probeOverruns.get( url ) ?? 0 ) + ms ),
		serverLinks: evidence.serverLinks.get( url ) ?? ( evidence.serverLinks.set( url, new Set() ), evidence.serverLinks.get( url )! ),
		phases: attempt.phases,
		rendererCrashed: () => attempt.rendererCrashed || Boolean( attempt.errorGuard?.stopped() ),
		browserProfile: { isMobile: contextOptions!.isMobile ?? false, hasTouch: contextOptions!.hasTouch ?? false },
		viewport: { ...viewport, context: identity },
		renditionWidths: renditionWidths( viewport, run.config.site.referenceWidths, routeDevice?.mode === 'reflow-only' ),
		plan: state.plan,
		url,
		slug,
		settleMs: profile.settleMs,
		recoverIncompleteDocument: state.recovery,
		screenshotTimeoutMs: profile.screenshotTimeoutMs,
		evaluateTimeoutMs: profile.evaluateTimeoutMs,
		failures: state.failures,
		diagnostics: attempt.diagnostics,
		entry: state.profileEntry,
		aggregator: artifacts.aggregator,
		shouldAnalyze: viewport.id === 'desktop' && shouldAnalyze,
		outputDir: run.config.run.outputDir,
		responsiveImages: artifacts.responsiveImages,
		mobileHeights: artifacts.mobileHeights,
		resourceStore: artifacts.resourceStore,
		glyphColors: artifacts.glyphColors,
		publicUrlsOnly: source.publicUrlsOnly,
		routeScope: source.routeScope,
		removeSelectors: pageConfig.removeSelectors,
		clientErrorShellSelectors: pageConfig.clientErrorShellSelectors,
		cleanupPolicy: pageConfig.cleanupPolicy,
		...( pageConfig.collectResponsiveImages
			? { collectResponsiveImages: pageConfig.collectResponsiveImages }
			: {} ),
		...( profile.learnFluid ? { learnFluid: true, fluidMemo: evidence.fluidMemo, classBreakpoints: evidence.classBreakpoints, classMemo: evidence.classMemo } : {} ),
		...( profile.fluidWidths ? { fluidWidths: profile.fluidWidths } : {} ),
		// #2210: each dual document sweeps only the widths export serves it at.
		fluidWidthRange: servedWidthRange( routeDevice ?? {}, viewport.id ),
		// Without a per-route check, a route can only repeat what the entrypoint showed.
		...( viewport.id === 'desktop' && ( routeDevice?.loadGeometry?.rules.length || run.site.deviceMode?.loadGeometry?.rules.length )
			? { loadGeometry: { rules: routeDevice?.loadGeometry?.rules, checked: ! routeDevice?.inheritedFrom, covering: evidence.loadGeometry, from: desktopDocumentFrom( routeDevice ?? run.site.deviceMode ?? { mode: 'dual' }, phoneProfile?.width ) } }
			: {} ),
		prepareCapture: pageConfig.prepareCapture,
		reloadUnwatchedEntrances: () => {
			if ( ! attempt.retry ) return evidence.heldEntrances.confirmed < HELD_ENTRANCE_CONFIRMATIONS;
			evidence.heldEntrances.confirmed++;
			return false;
		},
		reloadUnfinishedWidgets: () => {
			if ( ! attempt.retry ) return evidence.unfinishedWidgets.confirmed < UNFINISHED_WIDGET_CONFIRMATIONS;
			evidence.unfinishedWidgets.confirmed++;
			return false;
		},
		reloadLostScripts: () => {
			if ( ! attempt.retry ) return evidence.lostScripts.confirmed < LOST_SCRIPT_CONFIRMATIONS;
			evidence.lostScripts.confirmed++;
			return false;
		},
		sharedChrome: run.site.sharedChrome.for( viewport ),
		consentViewports: run.profiles.viewports,
		...( routeDevice?.mode === 'reflow-only' && viewport.id === 'desktop' && phoneProfile
			? { reflowPhoneViewport: { width: phoneProfile.width, height: phoneProfile.height } }
			: {} ),
		resolveClientRedirect: pageConfig.resolveClientRedirect,
		// The entrypoint is the capture's own identity, never an alias.
		canonicalQueryAlias: ! pageConfig.preserveQueryRoutes && ( ! primaryRef || documentRequestUrl( url ) !== documentRequestUrl( primaryRef ) ),
		beforeFluid: pageConfig.beforeFluid,
		beforeSerialize: pageConfig.beforeSerialize,
		contentFrameSelectors: pageConfig.contentFrameSelectors,
		isEmbeddedDocument: pageConfig.isEmbeddedDocument,
		restoreRuntimeEmoji: pageConfig.restoreRuntimeEmoji,
		observeSource: pageConfig.observeSource,
		deferSourceObservation: pageConfig.deferSourceObservation,
		...( url === urls[ 0 ] && viewport.id === 'desktop' ? { publishRenderedLinks: run.entryLinks.publish } : {} ),
		...( pageConfig.canonicalizeHtml ? { canonicalizeHtml: pageConfig.canonicalizeHtml } : {} ),
		...( pageConfig.probeExclusions ? { probeExclusions: pageConfig.probeExclusions } : {} ),
	};
}

/**
 * HTML and successful interaction evidence precede the final cleanup audit.
 * A late audit failure must record a failure, not erase those artifacts.
 */
function recordProfile( run: CaptureRun, route: RouteCapture, state: ProfileState, attempt: ProfileAttempt ): void {
	const { url } = route.claim;
	const { viewport, identity, contextOptions, profileEntry } = state;
	attempt.phases.enter( 'record' );
	if ( identity && contextOptions ) {
		const documentUrl = profileEntry.documents?.[ viewport.id ];
		profileEntry.profiles = { [ viewport.id ]: {
			recipe: viewport, viewport: { width: viewport.width, height: viewport.height }, identity,
			userAgent: contextOptions.userAgent, browserProfile: { isMobile: contextOptions.isMobile ?? false, hasTouch: contextOptions.hasTouch ?? false },
			deviceScaleFactor: contextOptions.deviceScaleFactor ?? 1, html: viewport.id === 'mobile' ? profileEntry.mobileHtml : profileEntry.html,
			...( documentUrl ? { documentUrl } : {} ),
			fluid: viewport.id === 'desktop' ? profileEntry.fluid : profileEntry.fluidMobile,
			nativeViewTimelines: profileEntry.nativeViewTimelines,
			...( profileEntry.loadGeometry ? { loadGeometry: profileEntry.loadGeometry } : {} ),
			interactions: profileEntry.interactions, scrollStates: profileEntry.scrollStates,
			...( profileEntry.sharedChrome ? { sharedChrome: profileEntry.sharedChrome } : {} ),
			...( attempt.diagnostics.length ? { diagnostics: attempt.diagnostics } : {} ),
		} };
		for ( const diagnostic of attempt.diagnostics ) sendLog( run.config.run.server, `[${ diagnostic.code }] ${ url } (${ viewport.id }): ${ diagnostic.reason }` );
	}
	// Additional profiles run after the built-in ones merge. Following
	// the route's agreed alias is that alias, not a lost identity.
	// failure-class: representability:profile
	if ( state.additional && profileEntry.redirectedTo && profileEntry.redirectedTo !== route.entry.redirectedTo ) throw new Error( `Source profile ${ viewport.id } redirected to another document; identity was not captured` );
}

async function closeProfileContext( run: CaptureRun, route: RouteCapture, state: ProfileState, attempt: ProfileAttempt ): Promise< void > {
	const { context, phases } = attempt;
	const { viewport } = state;
	attempt.errorGuard?.dispose();
	if ( context ) {
		phases.enter( 'resource-settle' );
		try {
			const pages = context.pages();
			await Promise.all( pages.map( ( page ) => run.artifacts.resourceStore.settle( page ) ) );
		} catch {
			/* best-effort; failures are retained in the resource manifest */
		}
		phases.enter( 'context-close' );
		try {
			await context.close();
		} catch {
			/* best-effort */
		}
		run.lifecycle.untrack( route.claim.url, context );
	}
	const profileRecord = state.profileEntry.profiles?.[ viewport.id ];
	if ( profileRecord ) {
		profileRecord.phases = phases.finish();
		const deviceCheckMs = route.device.checkMs;
		if ( viewport.id === 'desktop' && deviceCheckMs !== undefined && ! profileRecord.phases.some( phase => phase.phase === 'device-check' ) ) profileRecord.phases.unshift( { phase: 'device-check', ms: deviceCheckMs } );
		profileRecord.readiness = phases.readiness();
	}
}

function markAttemptFailures( url: string, state: ProfileState, attempt: ProfileAttempt ): void {
	if ( attempt.rendererCrashed && state.failures.length === attempt.failuresBefore ) {
		state.failures.push( {
			url,
			viewport: state.viewport.id,
			stage: 'evaluate',
			error: 'source renderer crashed',
			timestamp: new Date().toISOString(),
			attempt: attempt.retry ? 2 : 1,
		} );
	}
	for ( const failure of attemptFailures( state, attempt ) ) {
		failure.attempt = attempt.retry ? 2 : failure.attempt;
	}
}

/** A stylesheet failure leaves nothing of this attempt behind: no artifact and no partial entry. */
function discardProfileArtifacts( state: ProfileState, slug: string ): void {
	for ( const path of Object.values( state.plan.paths ) ) rmSync( path, { force: true } );
	resetProfileEntry( state, slug );
}

/** Forget everything this profile recorded. */
function resetProfileEntry( state: ProfileState, slug: string ): void {
	for ( const key of Object.keys( state.profileEntry ) ) delete ( state.profileEntry as unknown as Record<string, unknown> )[ key ];
	Object.assign( state.profileEntry, { slug, capturedAt: capturedAt() } );
}

/** A pass that saved its document outlived the reload: a later failure must not cost the route that document. */
const savedDocument = ( { profileEntry }: ProfileState ): boolean => Boolean( profileEntry.html || profileEntry.mobileHtml );

const EMPTY_RENDER_FAILURE = 'rendered document is empty';
/** Failures a second load can clear. A busy machine or a slow widget can stall one page for a few seconds. */
const RETRIED_FAILURES = [ EMPTY_RENDER_FAILURE, STYLESHEET_LOAD_FAILURE, SCRIPT_LOAD_FAILURE, CLIENT_ERROR_SHELL_FAILURE, PAGE_STALLED_FAILURE, ENTRANCES_UNWATCHED_FAILURE, WIDGET_UNFINISHED_FAILURE ];
/** Second loads that change nothing before a run accepts that its source holds animations paused. */
const HELD_ENTRANCE_CONFIRMATIONS = 2;
/** Second loads that change nothing before a run accepts that its source never finishes a widget. */
const UNFINISHED_WIDGET_CONFIRMATIONS = 2;
/** Second loads that change nothing before a run accepts that its source never delivers a script. */
const LOST_SCRIPT_CONFIRMATIONS = 2;

/** Whether the failed attempt gets one fresh context; relaunches a disconnected browser first. */
async function retryProfile( run: CaptureRun, route: RouteCapture, state: ProfileState, attempt: ProfileAttempt ): Promise< boolean > {
	const failed = state.failures.length > attempt.failuresBefore;
	if ( ! failed || attempt.retry || attempt.errorGuard?.stopped() ) return false;
	if ( ! attempt.browser.isConnected() ) return run.browser.replaceCrashed( attempt.browser );
	const failures = attemptFailures( state, attempt );
	// A lost main document fails the route, and route-pool.ts captures that again.
	const lostDocument = state.plan.captureMobileHtml && ! state.profileEntry.mobileHtml;
	const reason = attempt.rendererCrashed ? 'renderer crashed'
		: RETRIED_FAILURES.find( prefix => failures.some( failure => failure.error.startsWith( prefix ) ) ) ??
			( lostDocument ? failures.find( namesEvaluateTimeout )?.error : undefined ) ??
			( state.reloadedPage && ! savedDocument( state ) ? 'source reloaded its document' : undefined );
	if ( ! reason ) return false;
	// The source governor retains Retry-After admission deadlines. Add
	// the normal first-attempt backoff for failures it does not pace.
	if ( reason === STYLESHEET_LOAD_FAILURE || reason === SCRIPT_LOAD_FAILURE || reason === EMPTY_RENDER_FAILURE ) await new Promise( resolve => setTimeout( resolve, 1000 ) );
	sendLog( run.config.run.server, `[retry] ${ reason } for ${ route.claim.url } (${ state.viewport.id }); using a fresh context` );
	return true;
}
