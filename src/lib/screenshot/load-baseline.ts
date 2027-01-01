import type { Page } from 'playwright';
import type { LiberationContext } from '../../adapters/page-actions.js';
import type { ScreenshotOpts, Viewport } from './types.js';
import type { FailureEntry, ManifestEntry, ProfileDiagnostic } from './manifest-queue.js';
import type { PhaseLedger } from './phase-ledger.js';
import { lockMainFrameNavigation } from './probe-guards.js';
import { sourceGovernorFor, sourcePacingDelayMs } from '../browser-kit/source-traffic.js';
import { isSourceTransportThrottle } from '../source-request-governor.js';
import { SsrfBlockedError } from '../source-address.js';
import { onSiteOrigin, sameHttpSite } from './same-origin.js';
import { externalNavigationMessage, navigateSourceDocument, reuseSourceDocument, storeExternalBoundary, isNavigationTimeout, maxSourceNavigationBudgetMs, SOURCE_LOAD_INCOMPLETE, SOURCE_SCRIPT_NAVIGATION, SOURCE_SCRIPT_REDIRECT, SOURCE_NAVIGATION_LIMITS, SOURCE_NAVIGATION_SLOW, SOURCE_NAVIGATION_PACED, SourceNavigationError } from '../source-navigation.js';
import { resolveDocumentReferences } from '../document-resource-base.js';
import { applyCaptureRemovals } from './apply-removals.js';
import { accessGateRemoval, cleanupPolicyForResponse, applySourceCleanup, readSourceCleanup, cleanupPolicy, type CleanupPolicy } from '../source-cleanup.js';
import { ACCESS_GATE_SETTLE_MS, awaitAccessGateOrContent, openAccessGateShell, placeAccessGatePlaceholder, routeKeptContent, isSignInGateRender, SIGN_IN_GATE_FAILURE, type AccessGateEvidence } from '../access-gate.js';
import { navigationDocumentUrl, serverRedirectTarget } from './document-integrity.js';
import { waitForHiddenEmbeds } from './embed-readiness.js';
import { nonHtmlDocumentError } from './absent-document.js';
import { rejectedNavigationReason } from './navigation-rejection.js';
import { waitForStable, waitForFormChoices, triggerLazyLoad, dismissOverlays, pageResponds, withEvaluateTimeout, isEvaluateTimeout } from './page-helpers.js';
import { markInitialScrollClasses } from './initial-document.js';
import { sameOriginPageAnchors } from './unscheduled-anchors.js';
import { ROUTE_ALIAS_CANONICAL, ROUTE_ALIAS_CLIENT_REDIRECT, queryOnlyCanonicalTarget } from '../route-aliases.js';
import { routeInScope } from '../url/route-scope.js';
import { orElse } from '../failure-class.js';
import { unwatchedCssEntrances } from '../viewport-entrances.js';
import { scriptLoadFailure } from './script-load.js';
import { stylesheetLoadFailure } from './stylesheet-load.js';

/** Failure reason for a route whose page gave no answer while it settled. */
export const PAGE_STALLED_FAILURE = 'page stopped responding while settling';

/** Failure reason for a load on which a widget the platform renders itself stayed a placeholder. */
export const WIDGET_UNFINISHED_FAILURE = 'a platform widget did not finish loading';
/** Failure reason for a load on which the script that plays the page's entrances never ran. */
export const ENTRANCES_UNWATCHED_FAILURE = 'entrance animations are held but nothing on the page plays them';

export async function renderedQueryAlias( page: Page, url: string, scope: ScreenshotOpts['routeScope'] ): Promise< string | undefined > {
	const canonical = await page.evaluate( () => ( document.querySelector( 'link[rel~="canonical" i][href]' ) as HTMLLinkElement | null )?.href ).catch( orElse( undefined ) );
	return queryOnlyCanonicalTarget( url, canonical, scope );
}
/** Pause before retrying a navigation that failed for a reason the origin governor does not pace. */
function navBackoff( attempt: number ): Promise< void > {
	return new Promise( resolve => setTimeout( resolve, Math.min( 1000 * 2 ** ( attempt - 1 ), 15_000 ) ) );
}

export interface SourceLoad {
	serverHtml: string | undefined;
	navigationUrl: string;
	sourcePolicy: CleanupPolicy;
	/** Read after load too: the navigation lock can report later drift. */
	readonly externalNavigation: string | undefined;
	releaseBaselineNavigation: () => Promise<void>;
}

interface SourceLoadInput {
	entryRedirectTarget?: boolean;
	page: Page;
	url: string;
	viewport: Viewport;
	outputDir: string;
	entry: ManifestEntry;
	diagnostics?: ProfileDiagnostic[];
	phases?: PhaseLedger;
	routeScope?: ScreenshotOpts['routeScope'];
	browserProfile: Readonly<{ isMobile: boolean; hasTouch: boolean }>;
	publicUrlsOnly: boolean;
	serverLinks: Set<string>;
	rendererCrashed: () => boolean;
	sourceErrors: () => string[];
	fail: ( stage: FailureEntry['stage'], error: unknown, attempt?: number ) => void;
	cleanupPolicy?: CleanupPolicy;
	resolveClientRedirect?: ( page: Page, url: string, destination?: string ) => Promise<string | undefined>;
	canonicalQueryAlias?: boolean;
	observeSource?: ScreenshotOpts['observeSource'];
	recoverIncompleteDocument?: boolean;
	settleMs: number;
	evaluateTimeoutMs: number;
	consentViewports?: ReadonlyArray<{ id?: string; width: number; height: number }>;
	learnFluid?: boolean;
	removeSelectors?: string[];
	prepareCapture?: ( page: Page, ctx: LiberationContext ) => Promise<void>;
	/** Called when this load never played its entrances; true asks for another load. */
	reloadUnwatchedEntrances?: () => boolean;
	/** Called when the adapter reported a widget this load never finished; true asks for another load. */
	reloadUnfinishedWidgets?: () => boolean;
	/** Called when this load lost a script its page needs; true asks for another load. */
	reloadLostScripts?: () => boolean;
}

/** Load and prepare the source document before baseline observation. */
export async function loadSourceBaseline( args: SourceLoadInput ): Promise<SourceLoad | undefined> {
	let resized = false;
	const loaded = await loadSource( args, () => { resized = true; } );
	if ( ! loaded || ! resized ) return loaded;
	// Consent layout must be measured before its dismissal removes the banner.
	// Keep those facts, but load a fresh document before taking the baseline:
	// a source can irreversibly mutate on resize, even after the pose is restored.
	// The fresh document renders from the response this page already received.
	await loaded.releaseBaselineNavigation();
	const { width, height } = args.viewport;
	const size = args.page.viewportSize();
	if ( size?.width !== width || size.height !== height ) await args.page.setViewportSize( { width, height } );
	const measured = args.entry.dismissed;
	await forgetSession( args.page, args.evaluateTimeoutMs );
	reuseSourceDocument( args.page, args.page );
	const fresh = await loadSource( { ...args, consentViewports: undefined } );
	// The fresh pass still dismisses any remounted banner, but its single-width
	// reading must not replace or be merged into an already measured ladder.
	if ( measured && args.entry.dismissed ) {
		args.entry.dismissed = [ ...measured, ...args.entry.dismissed.slice( measured.length ).filter( next =>
			!measured.some( prior => prior.kind === next.kind && prior.selector === next.selector && prior.consentBanner?.text === next.consentBanner?.text ) ) ];
	}
	return fresh;
}

/**
 * Make the next load of this tab a first visit. A source can remember in
 * sessionStorage what this visitor has already seen, such as entrances that
 * play once, and leave it out of the next load. The page is about to be left,
 * so it must not write that memory back either.
 */
async function forgetSession( page: Page, evaluateTimeoutMs: number ): Promise<void> {
	await withEvaluateTimeout( page.evaluate( () => {
		const session = window.sessionStorage;
		const setItem = Storage.prototype.setItem;
		Storage.prototype.setItem = function( key, value ) {
			if ( this !== session ) setItem.call( this, key, value );
		};
		session.clear();
	} ), evaluateTimeoutMs ).catch( orElse( undefined ) );
}

async function loadSource( args: SourceLoadInput, onConsentResize?: () => void ): Promise<SourceLoad | undefined> {
	const { page, url, viewport, outputDir, entry, publicUrlsOnly, sourceErrors, fail, settleMs, evaluateTimeoutMs } = args;
	const isMobile = viewport.id === 'mobile';
	let serverHtml: string | undefined;
	let navigationUrl = url;
	let releaseBaselineNavigation: () => Promise<void> = async () => {};
	let externalNavigation: string | undefined;
	let sourcePolicy = args.cleanupPolicy ?? cleanupPolicy();
	// --- navigation (with 429/503 backoff) ------------------------------------
	// Shopify and other CDNs rate-limit aggressive concurrent capture with HTTP 429
	// (and transient 503s). Without backoff one throttle cascades into wholesale
	// failure (see DISCOVERIES 2026-06-04 — getsnooz's 168-op cascade). Retry the
	// retryable statuses + transient nav errors, honoring Retry-After, before
	// recording the failure. Non-retryable 4xx fail immediately. A timeout is
	// different: repeating the same budget against a slow origin only repeats
	// the same timeout, so it gets exactly one retry with a longer budget, and
	// that slow retry is the last attempt whatever its outcome.
	const RETRYABLE_STATUS = new Set( [ 429, 503 ] );
	const MAX_NAV_ATTEMPTS = 4;
	let budgetMs: number = SOURCE_NAVIGATION_LIMITS.timeoutMs;
	let timedOut: { budgetMs: number; error: string } | undefined;
	let navigated = false;
	let attempt = 0;
	// The origin governor owns Retry-After pauses, refusal confirmation and
	// the blocked-client verdict; this loop adds backoff only below.
	const governor = sourceGovernorFor( page.context?.(), url );
	const mayRetry = () => attempt < MAX_NAV_ATTEMPTS && ! timedOut && ! governor?.blockedClient;
	let redirectedTo: string | undefined;
	let pacedBefore = 0;
	const throttleWaitUntil = Date.now() + maxSourceNavigationBudgetMs();
	while ( ++attempt <= MAX_NAV_ATTEMPTS ) {
		try {
			// Refusal confirmation waits here, outside the navigation budget.
			await governor?.admitSourceRequest();
			pacedBefore = sourcePacingDelayMs( page );
			args.phases?.enter( 'navigate' );
			const started = Date.now();
			const navigation = await navigateSourceDocument(page, url, {publicUrlsOnly, routeScope: args.routeScope, timeoutMs: budgetMs});
			const answeredMs = Date.now() - started;
			if (navigation.boundary) {
				const boundary = storeExternalBoundary(outputDir, navigation.boundary, viewport.width, args.browserProfile ?? {isMobile: false, hasTouch: false});
				entry.sourceOutcomes = [...(entry.sourceOutcomes ?? []), boundary];
				await args.observeSource?.(page, url, viewport.id, sourceErrors(), args.browserProfile, viewport, boundary);
				return undefined;
			}
			const response = navigation.response;
			// Manual acquisition retains the same-site redirect provenance even
			// though the fulfilled browser response has no redirectedFrom chain.
			navigationUrl = navigation.navigationUrl ?? navigationDocumentUrl( url, response?.url?.() ?? url, Boolean( response?.request?.().redirectedFrom() ) );
			redirectedTo = navigation.redirectedTo ?? (response?.request?.().redirectedFrom()
				? serverRedirectTarget( url, response.url() )
				: undefined);
			const status = response ? response.status() : 0;
			if ( status >= 400 ) {
				if ( RETRYABLE_STATUS.has( status ) && mayRetry() ) {
					// The source said slow down. Ask again only after this
					// capture's throttle episode has ended, so retries one
					// Retry-After apart do not meet the same pause and end the
					// capture as a blocked client. Bounded like the paced
					// timeout below; persistent pacing is not waited out.
					await governor?.awaitUnpaced( throttleWaitUntil );
					continue;
				}
				// Evidence only: a body that cannot be read leaves the plain status.
				const rejectedBody = status === 403 ? await Promise.resolve().then( () => response?.text() ).catch( orElse( undefined ) ) : undefined;
				fail( 'goto', rejectedNavigationReason( status, response?.headers?.(), rejectedBody ), attempt );
				return undefined;
			}
			const notHtml = nonHtmlDocumentError( response?.headers?.()?.[ 'content-type' ] );
			if ( notHtml ) {
				fail( 'goto', notHtml, attempt );
				return undefined;
			}
			// The document arrived; capture's own bounded readiness takes over
			// from here, so a pending subresource is evidence, not a failure.
			for ( const redirect of navigation.mobileRedirects ?? [] ) args.diagnostics?.push( { code: 'source_mobile_redirect', reason: `Classified inline-script mobile redirect from ${ redirect.source } at ${ redirect.viewport.width }px to ${ redirect.target } (${ redirect.trigger.condition }); navigation held to retain source HTML and box-tree`, mobileRedirect: redirect } );
			if ( navigation.scriptRedirectUrl ) args.diagnostics?.push( { code: SOURCE_SCRIPT_REDIRECT, reason: `content-less source document's script navigated to ${ navigation.scriptRedirectUrl }; followed as a redirect to ${ navigation.redirectedTo ?? 'an external boundary' }` } );
			if ( navigation.scriptNavigationUrl ) args.diagnostics?.push( { code: SOURCE_SCRIPT_NAVIGATION, reason: `source script navigated the delivered document to ${ navigation.scriptNavigationUrl }; replayed as the same route's reload` } );
			if ( navigation.loadIncomplete ) args.diagnostics?.push( { code: SOURCE_LOAD_INCOMPLETE, reason: `load event did not fire within the ${ budgetMs }ms navigation budget; subresources were still pending` } );
			if ( navigation.subresourceLoss ) args.diagnostics?.push( { code: 'source_subresource_loss', reason: 'Reset or throttled subresource loads remained after bounded document recovery' } );
			if ( timedOut ) args.diagnostics?.push( { code: SOURCE_NAVIGATION_SLOW, reason: `document did not arrive within the ${ timedOut.budgetMs }ms navigation budget (${ timedOut.error }); the single slow-source retry, attempt ${ attempt }, used a ${ budgetMs }ms budget and delivered it in ${ answeredMs }ms` } );
			// Evidence only: a body that cannot be read leaves adapters on their live-DOM path.
			serverHtml = await Promise.resolve().then( () => response?.text() ).catch( orElse( undefined ) );
			sourcePolicy = cleanupPolicyForResponse(args.cleanupPolicy ?? cleanupPolicy(), response, serverHtml ?? '');
			// Links resolve against the delivered document but are keyed on the requested
			// route's origin: a scheme-only redirect must not mint http:// copies of routes.
			if ( serverHtml ) for ( const link of sameOriginPageAnchors( resolveDocumentReferences( serverHtml, navigationUrl ), navigationUrl ) ) args.serverLinks.add( onSiteOrigin( link, url )?.href ?? link );
			navigated = true;
			break;
		} catch ( err ) {
			if ( args.rendererCrashed() ) return undefined;
			if ( isNavigationTimeout( err ) ) {
				// Our own rate ceiling held this page's loads back during a
				// transient throttle episode: the timeout says nothing about the
				// source. Wait the episode out and retry at the normal budget,
				// keeping the single slow-source retry. Persistent pacing (the
				// source throttled again after recovering) is not waited out.
				if ( governor && attempt < MAX_NAV_ATTEMPTS && ! governor.blockedClient && sourcePacingDelayMs( page ) > pacedBefore
					&& await governor.awaitUnpaced( Date.now() + maxSourceNavigationBudgetMs() ) ) {
					args.diagnostics?.push( { code: SOURCE_NAVIGATION_PACED, reason: `navigation attempt ${ attempt } timed out while this capture's source rate ceiling paced the page's loads; retried after the throttle episode ended` } );
					continue;
				}
				if ( mayRetry() ) {
					timedOut = { budgetMs, error: err instanceof Error ? err.message.split( '\n' )[ 0 ]! : String( err ) };
					budgetMs = maxSourceNavigationBudgetMs();
					await navBackoff( attempt );
					continue;
				}
				fail( 'goto', err, attempt );
				return undefined;
			}
			if ( mayRetry() && !(err instanceof SourceNavigationError) && !(err instanceof SsrfBlockedError) ) {
				// The governor paces one refusal; a sustained one also needs this
				// backoff so the route outlasts a burst of resets. Answers to other
				// routes clear the governor's count, so this route's own second
				// refusal counts as sustained too.
				if ( ! governor || ! isSourceTransportThrottle( err ) || attempt > 1 || governor.hasSustainedRefusal ) await navBackoff( attempt );
				continue;
			}
			fail( 'goto', err, attempt );
			return undefined;
		}
	}
	if ( ! navigated ) return undefined;
	// The server answered this URL with a redirect to another route, so it is
	// an alias of that route rather than a page of its own; the caller
	// captures the target once, under its own URL.
	if ( redirectedTo ) {
		entry.redirectedTo = redirectedTo;
		return undefined;
	}
	// Some platforms answer 200 before their client router replaces an unavailable
	// child route with its parent. Only an adapter-confirmed target is an alias;
	// all other post-load navigation remains a route-drift failure.
	if ( args.resolveClientRedirect ) {
		const target = await args.resolveClientRedirect( page, url ).catch( orElse( undefined ) );
		if ( target && serverRedirectTarget( url, target ) === target ) {
			entry.redirectedTo = target;
			return undefined;
		}
	}
	// A query rendition (a tracking or source parameter on a link) whose
	// rendered rel=canonical is the same path is that route's document, as
	// export's duplicate detection would conclude after a full capture. Read
	// from the rendered document because server HTML can be withheld from
	// plain HTTP probes (#835). It continues as an alias, so the canonical
	// route is captured once and no rendition spends a full browser pass.
	if ( args.canonicalQueryAlias && new URL( url ).search ) {
		const target = await renderedQueryAlias( page, url, args.routeScope );
		if ( target ) {
			args.diagnostics?.push( { code: ROUTE_ALIAS_CANONICAL, reason: `rendered rel=canonical resolves to ${ target }; captured once under that route` } );
			entry.redirectedTo = target;
			return undefined;
		}
	}
	// Initial declarations have been classified. Any later main-document
	// request during baseline preparation is drift, even if aborting leaves the
	// old DOM intact. Keep the network boundary without hiding the failure.
	let documentDrift = false;
	// The one exception is a redirect the adapter recognises that started after
	// its own wait ended (a slow page): the destination is the alias target.
	let loading = true;
	let lateRedirect: string | undefined;
	const baselineDrift = async ( destination: string ) => {
		documentDrift = true;
		const target = loading ? await args.resolveClientRedirect?.( page, url, destination ).catch( orElse( undefined ) ) : undefined;
		if ( target && serverRedirectTarget( url, target ) === target ) {
			lateRedirect = target;
			return;
		}
		if ( ! sameHttpSite( destination, url ) ) {
			externalNavigation = externalNavigationMessage( destination );
			fail( 'content', externalNavigation );
		} else {
			fail( 'content', 'route drift: unexplained navigation during source baseline capture' );
		}
	};
	releaseBaselineNavigation = await lockMainFrameNavigation(page, baselineDrift, true);
	await applySourceCleanup(page, sourcePolicy);

	// --- settle, dismiss overlays, lazy load ----------------------------------
	args.phases?.enter( 'settle' );
	if ( args.recoverIncompleteDocument ) await page.waitForTimeout( Math.max( settleMs, 3_000 ) );
	await waitForStable( page, 5_000, selectors => {
		for ( const selector of selectors ) args.diagnostics?.push( {
			code: 'media_mount_pending',
			reason: `${ url }: media component ${ selector } remained unmounted at the readiness deadline`,
		} );
	} );
	const followLateRedirect = async () => {
		if ( ! lateRedirect ) return false;
		entry.redirectedTo = lateRedirect;
		await releaseBaselineNavigation();
		return true;
	};
	if ( await followLateRedirect() ) return undefined;
	// The page's own script moved it to another same-site route through the
	// History API while it loaded (a client router redirecting `/` to
	// `/products`). No document request was made and no probe or interaction
	// has run yet, so this is the client-side form of a server redirect: an
	// alias of the target, captured once under its own URL. Any later change
	// of route remains drift.
	const clientTarget = documentDrift ? undefined : serverRedirectTarget( navigationUrl, page.url() );
	if ( clientTarget && routeInScope( clientTarget, args.routeScope ) ) {
		args.diagnostics?.push( { code: ROUTE_ALIAS_CLIENT_REDIRECT, reason: `source script moved the loaded route to ${ clientTarget } before capture began; captured once under that route` } );
		entry.redirectedTo = clientTarget;
		await releaseBaselineNavigation();
		return undefined;
	}
	// The pre-probe snapshot can freeze a load-delayed iframe reveal on any
	// profile. No hidden frames means no timer or observer; waits are bounded.
	await withEvaluateTimeout( page.evaluate( waitForHiddenEmbeds, 5_000 ), evaluateTimeoutMs ).catch( orElse( undefined ) );
	// A provider login withholding the whole route (a members-only page) was
	// removed by the policy, leaving nothing of the page. Capture it as a
	// placeholder inside the site's public shell instead (see access-gate.ts).
	// Read before any probe clicks, so a login pop-up a control opens later is
	// never mistaken for a gated route.
	// The settle waits are bounded and best-effort, so a page that stopped
	// answering during them arrives here; bound these reads too.
	const stoppedResponding = ( error: unknown, during: string ): undefined => {
		if ( ! isEvaluateTimeout( error ) ) throw error; // failure-class: operational
		fail( 'evaluate', `${ PAGE_STALLED_FAILURE } (${ during }): no answer to an evaluate within ${ evaluateTimeoutMs }ms` );
		return undefined;
	};
	// Detection and placement are one step: a recorded gate removal on a route
	// left without content always ends in the placeholder (or a failure), never
	// in a stripped, empty page. Returns 'placed', 'none', or undefined after `fail`.
	const placeAccessGate = async ( settle: boolean ): Promise< 'placed' | 'none' | undefined > => {
		// The settle read doubles as the first bounded evaluate on the settled
		// page; only the late re-check is skipped for a policy without gate rules.
		const gateRules = sourcePolicy.rules.some( ( rule ) => rule.accessGate );
		if ( ! settle && ! gateRules ) return 'none';
		let gate: ReturnType< typeof accessGateRemoval >;
		let gateTitle = '';
		try {
			// Network and DOM quiet say nothing about a gate a runtime mounts later
			// on an otherwise empty route: wait for the gate or the content.
			if ( settle && gateRules && ! ( await withEvaluateTimeout( routeKeptContent( page ), evaluateTimeoutMs ) ) ) {
				const settled = await withEvaluateTimeout( awaitAccessGateOrContent( page, sourcePolicy ), ACCESS_GATE_SETTLE_MS + evaluateTimeoutMs );
				if ( settled === 'timeout' ) args.diagnostics?.push( { code: 'access_gate_unsettled', reason: `${ url }: no content root and no access gate within ${ ACCESS_GATE_SETTLE_MS }ms` } );
			}
			const gateRemoval = accessGateRemoval( await withEvaluateTimeout( readSourceCleanup( page, sourcePolicy ), evaluateTimeoutMs ), sourcePolicy );
			gate = gateRemoval && ! ( await withEvaluateTimeout( routeKeptContent( page ), evaluateTimeoutMs ) ) ? gateRemoval : undefined;
			if ( gate ) gateTitle = ( await withEvaluateTimeout( page.title().catch( orElse( '' ) ), evaluateTimeoutMs ) ).trim();
		} catch ( error ) {
			return stoppedResponding( error, 'source cleanup / access gate' );
		}
		if ( ! gate ) return 'none';
		// Loading the public shell is this capture's own explained navigation.
		await releaseBaselineNavigation();
		let shell: string | undefined;
		try {
			shell = ( await openAccessGateShell( page, url ) )?.shell;
		} finally {
			releaseBaselineNavigation = await lockMainFrameNavigation( page, baselineDrift, true );
		}
		try {
			if ( shell ) {
				await withEvaluateTimeout( applySourceCleanup( page, sourcePolicy ), evaluateTimeoutMs );
				await waitForStable( page );
			}
			const accessGate: AccessGateEvidence = { ...gate, gateTitle, ...( shell ? { shell } : {} ) };
			const placed = await placeAccessGatePlaceholder( page, url, accessGate, evaluateTimeoutMs, () => {
				args.diagnostics?.push( { code: 'access_gate_shell_incomplete', reason: `${ url }: public shell ${ shell } showed no content root within ${ ACCESS_GATE_SETTLE_MS }ms` } );
			} );
			accessGate.label = placed.label;
			entry.accessGate = accessGate;
			return 'placed';
		} catch ( error ) {
			return stoppedResponding( error, 'access-gate shell' );
		}
	};
	const gated = await placeAccessGate( true );
	if ( ! gated ) return undefined;
	// Read a redirected entry before overlay dismissal can remove its form.
	if ( args.entryRedirectTarget && viewport.id === 'desktop' && gated === 'none' ) {
		try {
			const html = await withEvaluateTimeout( page.content(), evaluateTimeoutMs );
			if ( isSignInGateRender( html, navigationUrl, true ) ) {
				fail( 'content', SIGN_IN_GATE_FAILURE );
				return undefined;
			}
		} catch ( error ) {
			return stoppedResponding( error, 'entry sign-in gate' );
		}
	}
	// Preserve one-way scroll-driven classes before overlays, probes or lazy-load scroll.
	await withEvaluateTimeout( markInitialScrollClasses( page ), evaluateTimeoutMs );
	// Dismiss takeover modals / consent banners BEFORE lazy-load (a modal's
	// scroll-lock would defeat the scroll-through) and again AFTER (scrolling can
	// trigger exit-intent / scroll-depth popups). Best-effort: never fails capture.
	args.phases?.enter( 'lazy-load' );
	const overlayOptions = { consentViewports: args.consentViewports, onConsentResize };
	let dismissedEarly = await dismissOverlays( page, overlayOptions );
	await triggerLazyLoad( page, args.learnFluid === true, { expandContent: false } );
	// A gate the runtime mounted later still (during lazy load, or over content
	// it then unmounted) is placed now, on the same terms, before baseline.
	if ( gated === 'none' ) {
		const late = await placeAccessGate( false );
		if ( ! late ) return undefined;
		if ( late === 'placed' ) {
			await withEvaluateTimeout( markInitialScrollClasses( page ), evaluateTimeoutMs );
			dismissedEarly = await dismissOverlays( page, overlayOptions );
			await triggerLazyLoad( page, args.learnFluid === true, { expandContent: false } );
		}
	}
	const dismissedLate = await dismissOverlays( page, overlayOptions );
	args.phases?.enter( 'baseline' );
	const dismissedHere = [ ...dismissedEarly, ...dismissedLate ];
	if ( dismissedHere.length > 0 ) {
		// Accumulates within one run (desktop + mobile both append); on a resumed
		// re-capture, updateEntry's shallow spread REPLACES the prior dismissed[] with
		// this run's — intended (we want the most-recent capture's dismissals, not a union).
		entry.dismissed = [ ...( entry.dismissed ?? [] ), ...dismissedHere ];
	}
	// Every step above is bounded and best-effort, so a page whose script has
	// taken over its main thread still arrives here. Nothing after this can make
	// progress on it, so stop now with the real reason instead of letting the
	// next unbounded evaluate wait for the renderer to die.
	if ( ! ( await pageResponds( page, evaluateTimeoutMs ) ) ) {
		fail( 'evaluate', `${ PAGE_STALLED_FAILURE } (overlay dismissal / lazy load): no answer to an evaluate within ${ evaluateTimeoutMs }ms` );
		return undefined;
	}

	// Seam 1: deterministic adapter-declared removals on the settled page, so they
	// pollute neither screenshot, carried HTML, mobile carry, nor SectionSpec.
	const unfinished = new Set<string>();
	await applyCaptureRemovals( page, {
		removeSelectors: args.removeSelectors,
		prepare: args.prepareCapture,
		ctx: { url, viewport: viewport.id, serverHtml, unfinished: widget => { unfinished.add( widget ); } },
	} );

	// Navigation and lazy-load readiness may have spent their bounds while a
	// data read was still pending. Observe deferred form choices before
	// baseline geometry, node IDs and HTML are sampled.
	await waitForFormChoices( page );

	if ( await followLateRedirect() ) return undefined;
	loading = false;

	const stylesheetFailure = await stylesheetLoadFailure( page );
	if ( stylesheetFailure ) {
		fail( 'content', stylesheetFailure );
		await releaseBaselineNavigation();
		return undefined;
	}

	const scriptFailure = args.reloadLostScripts && scriptLoadFailure( page );
	if ( scriptFailure ) {
		if ( args.reloadLostScripts!() ) {
			fail( 'content', scriptFailure );
			await releaseBaselineNavigation();
			return undefined;
		}
		args.diagnostics?.push( { code: 'source_script_lost', reason: `${ url } (${ viewport.id }): ${ scriptFailure }` } );
	}

	if ( unfinished.size && args.reloadUnfinishedWidgets ) {
		const reason = `${ WIDGET_UNFINISHED_FAILURE }: ${ [ ...unfinished ].join( ', ' ) }`;
		if ( args.reloadUnfinishedWidgets() ) {
			fail( 'content', reason );
			await releaseBaselineNavigation();
			return undefined;
		}
		args.diagnostics?.push( { code: 'platform_widget_unfinished', reason: `${ url } (${ viewport.id }): ${ reason }` } );
	}

	// A page can settle and hydrate without the script that plays its entrances
	// ever starting. It looks finished, so only the held entrances show it.
	if ( args.reloadUnwatchedEntrances ) {
		const unwatched = await unwatchedCssEntrances( page, evaluateTimeoutMs ).catch( orElse( [] as string[] ) );
		if ( unwatched.length ) {
			const reason = `${ ENTRANCES_UNWATCHED_FAILURE }: ${ unwatched.length } element(s), first ${ unwatched.slice( 0, 5 ).join( ', ' ) }`;
			if ( args.reloadUnwatchedEntrances() ) {
				fail( 'content', reason );
				await releaseBaselineNavigation();
				return undefined;
			}
			args.diagnostics?.push( { code: 'viewport_entrances_unwatched', reason: `${ url } (${ viewport.id }): ${ reason }` } );
		}
	}

	return { serverHtml, navigationUrl, sourcePolicy, get externalNavigation() { return externalNavigation; }, releaseBaselineNavigation };
}
