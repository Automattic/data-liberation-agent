/**
 * One profile pass over a loaded source page:
 *
 *   load (load-baseline.ts) → baseline steps (baseline-steps.ts: settle, observe,
 *   learn, serialize) → release navigation → post-baseline probes
 *   (post-baseline-steps.ts) under the route's phase budget
 */
import { baselineSteps, createBaselineState, type CapturePerViewportArgs } from './baseline-steps.js';
import { loadSourceBaseline } from './load-baseline.js';
import { runSteps } from './capture-steps.js';
import { createPostBaselineState, postBaselineSteps, retainPartialPostBaseline } from './post-baseline-steps.js';
import { installReadOnlyProbeGuard, lockMainFrameNavigation, suppressProbeWindows } from './probe-guards.js';
import { canonicalizeInteractionReport } from './canonicalize-interaction-report.js';
import { SOURCE_SUBFRAME_RUNTIME_ERROR, watchSourceRuntimeErrors } from '../source-readiness.js';
import { type InteractionStatesReport } from './interaction-capture.js';
import { createPhaseBudget } from './phase-budget.js';
import { type FailureEntry } from './manifest-queue.js';
import { installResourceReplay } from './resource-capture.js';
import { hasPromotableInteractionEvidence, mergeInteractionReports } from './interaction-report-merge.js';
import { storePanelBoxTrees } from './panel-box-trees.js';
import { capturePageHtml } from './page-serialization.js';
import { referenceObservationBudgetMs } from '../route-budget.js';

export async function capturePerViewport( args: CapturePerViewportArgs ): Promise< void > {
	const {
		page,
		viewport,
		plan,
		url,
		settleMs,
		evaluateTimeoutMs,
		failures,
		entry,
		outputDir,
		resourceStore,
		publicUrlsOnly,
	} = args;
	const now = () => new Date().toISOString();
	/** Records one stage failure for this route and viewport. */
	const fail = ( stage: FailureEntry['stage'], error: unknown, attempt = 1 ): void => {
		failures.push( { url, viewport: viewport.id, stage, error: error instanceof Error ? error.message : String( error ), timestamp: now(), attempt } );
	};
	const onTimeout = ( step: string, error: unknown ): void => fail( 'evaluate', `${ step } step lost: ${ error instanceof Error ? error.message : String( error ) }` );
	const isDesktop = viewport.id === 'desktop';
	const isMobile = viewport.id === 'mobile';
	// The adapter's rewrite of platform-owned identifiers applies to every stored
	// HTML artifact alike, so page HTML and the captured dialogs that refer to it
	// keep naming the same elements.
	// Dialog markup holds only part of the page, so it is named after the raw
	// document it was captured from and keeps meeting the page CSS.
	const baseline = createBaselineState();
	const canonicalizeInteractions = < T, >( report: T ): T => {
		const canonicalizeHtml = args.canonicalizeHtml;
		return canonicalizeHtml ? canonicalizeInteractionReport( report, html => canonicalizeHtml( html, baseline.rawDocument ) ) : report;
	};

	resourceStore.observe( page, { profile: viewport.id } );
	const sourceCrashes: string[] = [];
	const sourceRuntime = args.observeSource ? await watchSourceRuntimeErrors( page ) : undefined;
	if ( args.observeSource ) page.on( 'crash', () => sourceCrashes.push( 'source renderer crashed' ) );
	/** Blocking source errors so far; subframe errors become capture diagnostics. */
	const sourceErrors = (): string[] => {
		const settled = sourceRuntime?.settle();
		for ( const reason of settled?.diagnostics ?? [] ) {
			if ( ! args.diagnostics?.some( item => item.code === SOURCE_SUBFRAME_RUNTIME_ERROR && item.reason === reason ) ) args.diagnostics?.push( { code: SOURCE_SUBFRAME_RUNTIME_ERROR, reason } );
		}
		return [ ...( settled?.reasons ?? [] ), ...sourceCrashes ];
	};
	await installResourceReplay( page, resourceStore, publicUrlsOnly );

	const { observeSource } = args;
	const sourceLoad = await loadSourceBaseline( {
		page, url, viewport, outputDir, entry, publicUrlsOnly, sourceErrors, fail, settleMs, evaluateTimeoutMs,
		diagnostics: args.diagnostics,
		phases: args.phases,
		routeScope: args.routeScope,
		browserProfile: args.browserProfile,
		serverLinks: args.serverLinks,
		rendererCrashed: args.rendererCrashed,
		cleanupPolicy: args.cleanupPolicy,
		resolveClientRedirect: args.resolveClientRedirect,
		canonicalQueryAlias: args.canonicalQueryAlias,
		get refuseSignInGate() { return args.refuseSignInGate; },
		// An external boundary exits during navigation, before the observe-source step.
		observeSource: observeSource && ( ( page, url, device, errors, browserProfile, profile, boundary ) =>
			observeSource( page, url, device, errors, browserProfile, profile, boundary,
				referenceObservationBudgetMs( Math.min( args.routeDeadlineMs || 600_000, args.routeRemainingMs() ), args.routeProfilesLeft?.() ?? 1 ) ) ),
		recoverIncompleteDocument: args.recoverIncompleteDocument,
		consentViewports: args.consentViewports,
		learnFluid: args.learnFluid,
		removeSelectors: args.removeSelectors,
		prepareCapture: args.prepareCapture,
		reloadUnwatchedEntrances: args.reloadUnwatchedEntrances,
		reloadUnfinishedWidgets: args.reloadUnfinishedWidgets,
		reloadLostScripts: args.reloadLostScripts,
	} );
	if ( ! sourceLoad ) return;
	const { navigationUrl, releaseBaselineNavigation } = sourceLoad;

	// Install once, inactive outside the scoped interaction drives below.
	await installReadOnlyProbeGuard( page, diagnostic => args.diagnostics?.push( diagnostic ) );

	if ( ! await runSteps( baselineSteps( args, sourceLoad, baseline, fail, sourceErrors, capturePageHtml ), { page }, {
		ledger: args.phases, rendererCrashed: () => args.rendererCrashed() || baseline.stopped, onTimeout,
	} ) || baseline.stopped ) return;
	let probesExpired = false;
	await releaseBaselineNavigation();
	if ( isDesktop || isMobile || baseline.scriptedLinkSignatures.length ) {
		const releaseNavigationLock = await lockMainFrameNavigation( page );
		try {
			const releaseWindows = baseline.scriptedLinkSignatures.length ? await suppressProbeWindows( page ) : undefined;
			try { await probeInteractions(); }
			finally { await releaseWindows?.(); }
		} finally {
			await releaseNavigationLock();
		}
	}
	if ( args.rendererCrashed() || probesExpired ) return;

	async function probeInteractions(): Promise< void > {
		const budget = createPhaseBudget( page, Math.min( args.routeDeadlineMs || 600_000, args.routeRemainingMs() ), diagnostic => {
			probesExpired = true;
			args.diagnostics?.push( diagnostic );
		}, args.probeOverrun );
		const state = createPostBaselineState();
		const promote = ( interactions: InteractionStatesReport ) => {
			if ( budget.expired() ) interactions.coverage = 'partial';
			storePanelBoxTrees( outputDir, interactions, [ viewport, ...( args.reflowPhoneViewport ? [ args.reflowPhoneViewport ] : [] ), ...( args.consentViewports ?? [] ) ] );
			if (
				( budget.expired() || interactions.states.length > 0 || ( interactions.components?.length ?? 0 ) > 0 || ( interactions.initialDialogs?.length ?? 0 ) > 0 || ( interactions.routeNavigation?.length ?? 0 ) > 0 ) &&
				hasPromotableInteractionEvidence( entry.interactions, interactions )
			) entry.interactions = mergeInteractionReports( entry.interactions, canonicalizeInteractions( interactions ) );
		};
		const context = {
			page, url, navigationUrl, viewport, isDesktop, entry, resourceStore, componentBaseline: baseline.componentBaseline,
			sharedChrome: args.sharedChrome, restingChrome: baseline.restingChrome, probeExclusions: args.probeExclusions,
			consentViewports: args.consentViewports, reflowPhoneViewport: args.reflowPhoneViewport,
			diagnostics: args.diagnostics, scriptedLinkSignatures: baseline.scriptedLinkSignatures, routeRemainingMs: args.routeRemainingMs,
			probeRemainingMs: budget.remainingMs, state, promote,
		};
		// Extra device documents need their own scripted-button evidence and
		// the same platform exclusions, but not full interaction discovery.
		const primary = isDesktop || isMobile;
		const steps = primary ? postBaselineSteps : postBaselineSteps.filter( step => step.id === 'exclusions' || step.id === 'scripted-links' );
		await runSteps( steps, context, { ledger: args.phases, budget, rendererCrashed: args.rendererCrashed, onTimeout } );
		if ( primary && budget.expired() && ! args.rendererCrashed() ) retainPartialPostBaseline( context );
	}

}

