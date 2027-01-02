import type { Page } from 'playwright';
import { exploreAccordions } from './accordion-components.js';
import { isIntegrityError } from '../failure-class.js';
import { choiceGroupInteractionLosses, popupInteractionLosses, repeatedMenu, sharedPopup, type AnnouncedTrigger } from '../static-dialogs.js';
import { SkipSet, type CaptureStep } from './capture-steps.js';
import { PROBE_WINDOW_MS } from './phase-budget.js';
import { chromeOpensElsewhere, clearChromeMarks, learnSharedChrome, probeUnmatchedChrome, reuseSharedChrome, SHARED_CHROME_PROBE_MS, withoutChromeMarks, type ChromeReuse, type ChromeLandmark, type SharedChromeProbe } from './chrome-reuse.js';
import { captureCollections } from './collection-capture.js';
import { COMPONENT_EXPLORATION_MS, exploreComponents, popupComponents, type ComponentBaseline, type CapturedComponent } from './component-states.js';
import { probePhoneOnlyChrome } from './device-mode-probe.js';
import { captureGalleries } from './gallery-capture.js';
import { captureTriggeredDialogs, type CapturedDialogInteraction, type InteractionStatesReport } from './interaction-capture.js';
import type { ManifestEntry, ProfileDiagnostic } from './manifest-queue.js';
import { dismissOverlays, isEvaluateTimeout, restoreTopScrollState } from './page-helpers.js';
import { resolveProbeExclusions, type ProbeExclusion } from './probe-exclusions.js';
import { withReadOnlyProbes } from './probe-guards.js';
import type { CapturedResourceStore } from './resource-capture.js';
import { captureScrollStates } from './scroll-state-capture.js';
import { probeScriptedLinks, SCRIPTED_LINK_BUDGET_MS } from './scripted-links.js';
import { hasCoveredMediaCandidate, MEDIA_COVER_STAMP, MEDIA_PLAYER_STAMP } from './scripted-media.js';
import { capturePhoneSelectableSets, captureSelectableSetStates } from './selectable-set-capture.js';
import { captureSteppedFlows, steppedFlowControls, steppedFlowLoss } from './stepped-flow-capture.js';
import { exploreTransformToggles } from './transform-toggles.js';
import { captureTypedSearchStates } from './typed-search-capture.js';
import type { Viewport } from './types.js';
import { INTERACTION_STATES_SCHEMA } from '../diagnostics/schemas.js';

export interface PostBaselineState {
	chrome?: ChromeReuse;
	excluded: Awaited<ReturnType<typeof resolveProbeExclusions>>;
	collections: CapturedComponent[];
	steppedFlows: CapturedComponent[];
	components: CapturedComponent[];
	/** Component outcomes, kept as each finishes; one not reached yet is recorded as partial. */
	exploredComponents: CapturedComponent[];
	galleryStates: CapturedDialogInteraction[];
	interactions?: InteractionStatesReport;
	selectableStates: CapturedDialogInteraction[];
	selectableFailed?: boolean;
	/** Chrome probes that completed on this route; only complete probes teach later routes. */
	chromeProbed: { chrome?: boolean; dialogs?: boolean; phoneOnly?: boolean };
	/** Outcomes of this route's unmatched-chrome probe and dialog probe, kept as they complete. */
	chromeStates: CapturedDialogInteraction[];
	dialogStates: CapturedDialogInteraction[];
	/** The popup triggers the dialog probe set out to activate. */
	popupTriggers: AnnouncedTrigger[];
	/** Set once the report has been merged into the route; expiry never merges it twice. */
	promoted?: boolean;
	skip: SkipSet;
}

export interface PostBaselineContext {
	page: Page;
	url: string;
	navigationUrl: string;
	viewport: Viewport;
	isDesktop: boolean;
	entry: ManifestEntry;
	resourceStore: CapturedResourceStore;
	componentBaseline: ComponentBaseline;
	sharedChrome?: SharedChromeProbe;
	/** This route's chrome read before any width probe (`readRestingChrome`). */
	restingChrome?: readonly ChromeLandmark[];
	probeExclusions?: readonly ProbeExclusion[];
	consentViewports?: ReadonlyArray<{ id?: string; width: number; height: number }>;
	reflowPhoneViewport?: { width: number; height: number };
	diagnostics?: ProfileDiagnostic[];
	scriptedLinkSignatures: Parameters<typeof probeScriptedLinks>[1];
	routeRemainingMs(): number;
	/** Time left in the running probe-budget step. */
	probeRemainingMs?(): number;
	promote( report: InteractionStatesReport ): void;
	state: PostBaselineState;
}

export function createPostBaselineState(): PostBaselineState {
	return { excluded: { diagnostics: [] }, collections: [], steppedFlows: [], components: [], exploredComponents: [], galleryStates: [], selectableStates: [], chromeProbed: {}, chromeStates: [], dialogStates: [], popupTriggers: [], skip: SkipSet.of() };
}

/**
 * A speculative press can permanently remove a player's poster. A visitor can
 * only reach the cover, but a scripted click also reaches the video and the
 * player's own controls under it, and starting those removes the poster too. The
 * selectable probe leaves the stamped covers and players, and everything in them,
 * for the final scripted press (the dialog probe skips their buttons the same way).
 */
const coveredPlayerSkip = `[${ MEDIA_PLAYER_STAMP }], [${ MEDIA_PLAYER_STAMP }] *`;
const mediaCoverSkip = ( c: PostBaselineContext ) => hasCoveredMediaCandidate( c.scriptedLinkSignatures ) ? `[${ MEDIA_COVER_STAMP }], [${ MEDIA_COVER_STAMP }] *, ${ coveredPlayerSkip }` : undefined;

const phoneOnlyChrome = ( c: PostBaselineContext ) => Boolean( c.isDesktop && c.reflowPhoneViewport && c.state.chrome?.phoneRoots?.length );
const collectionSkip = ( s: PostBaselineState ) => s.collections.flatMap( component => component.collection?.controls ?? [] ).join( ',' ) || undefined;
/** Flows this route's passes have recorded: a later pass does not walk them again. */
const steppedFlowsOf = ( c: PostBaselineContext ) => [ ...c.state.steppedFlows, ...( c.entry.interactions?.components ?? [] ).filter( component => component.steppedFlow ) ];
const steppedFlowSkip = ( c: PostBaselineContext ) => steppedFlowControls( steppedFlowsOf( c ) ).join( ',' ) || undefined;
/** Routes already searched for flows: another viewport asks the same questions, so none searches again. */
const searchedForFlows = new WeakSet<ManifestEntry>();
const step = ( value: Omit<CaptureStep<PostBaselineContext>, 'onFailure'> ): CaptureStep<PostBaselineContext> => ( { onFailure: 'best-effort', ...value } );
/** Hand the finished report to the route, with a loss for every popup it lacks. */
function promoteInteractions( c: PostBaselineContext, report: InteractionStatesReport ): void {
	c.state.promoted = true;
	for ( const loss of popupInteractionLosses( report.states ) ) ( c.entry.blockLosses ??= [] ).push( { ...loss, unit: 'block', profile: c.viewport.id } );
	c.promote( report );
}
/** Expiry stops browser work but retains the non-browser partial projection. */
export function retainPartialPostBaseline( c: PostBaselineContext ): void {
	const s = c.state;
	if ( s.promoted ) return;
	if ( ! s.interactions ) {
		s.interactions = { schema: INTERACTION_STATES_SCHEMA, sourceUrl: c.url, viewport: { width: c.viewport.width, height: c.viewport.height }, capturedAt: new Date().toISOString(), states: [ ...( s.chrome?.states ?? [] ) ] };
	}
	if ( ! s.interactions.components ) {
		s.interactions.components = popupComponents( s.interactions.states, s.components.length ? s.components : [ ...s.collections, ...s.steppedFlows ] );
		s.interactions.states = [ ...s.galleryStates, ...s.interactions.states ];
	}
	s.interactions.coverage = 'partial';
	promoteInteractions( c, s.interactions );
}

/** Baseline artifacts are complete before any of these probes may mutate the page.
 * Cheap whole-page probes run before per-control ones, which can exhaust the
 * shared budget. Scripted links remain last: a client-routed link can
 * re-render the document.
 *
 * Shared chrome is matched first, on the resting baseline page: its states are
 * evidence already recorded on another route, so no later probe (nor the
 * preparation for one) may spend the budget it needs. A route whose probes
 * expire still retains the chrome every other route of its template carries. */
export const postBaselineSteps: CaptureStep<PostBaselineContext>[] = [
	step( { id: 'shared-chrome', bound: 'probe-budget', when: c => Boolean( c.sharedChrome ), run: async c => {
		// The baseline can end on its scrolled screenshot pose.
		// A reset the driver stopped waiting for on a busy page still runs there
		// before the match reads anything, so it must not cost the route its chrome.
		await restoreTopScrollState( c.page ).catch( error => {
			if ( ! isEvaluateTimeout( error ) ) throw error; // failure-class: operational
		} );
		c.state.chrome = await reuseSharedChrome( c.page, c.sharedChrome!, { learn: true, resting: c.restingChrome } );
		c.entry.sharedChrome = c.state.chrome?.decision;
	}, partial: ( c, error ) => {
		if ( error !== undefined ) {
			c.state.chrome = { decision: { chromeReused: false, reason: `chrome reuse failed: ${ error instanceof Error ? error.message : String( error ) }` }, states: [] };
			c.entry.sharedChrome = c.state.chrome.decision;
		}
	} } ),
	// Chrome no evidence covers is still shared: it is probed next, with the
	// one-time chrome allotment, and taught to later routes, so a route whose
	// own controls exhaust their budget still records it.
	step( { id: 'chrome-dialogs', bound: { probeBudgetMs: SHARED_CHROME_PROBE_MS }, guard: 'read-only', when: c => Boolean( c.state.chrome?.unmatchedRoots?.length ), run: async c => {
		await withReadOnlyProbes( c.page, () => dismissOverlays( c.page ) );
		c.state.chrome = await probeUnmatchedChrome( c.page, c.url, c.state.chrome!, c.state.chromeStates, chromeOpensElsewhere( c.page, c.sharedChrome, c.state.chrome ) );
		c.state.chromeProbed.chrome = true;
		if ( c.sharedChrome && c.state.chrome.learn && ! phoneOnlyChrome( c ) ) {
			await learnSharedChrome( c.page, c.sharedChrome, c.page.url(), c.state.chrome.learn, c.state.chrome.states );
		}
	}, partial: c => {
		if ( c.state.chromeProbed.chrome || ! c.state.chrome ) return;
		c.state.chrome = { ...c.state.chrome, states: [ ...c.state.chrome.states, ...withoutChromeMarks( c.state.chromeStates ) ] };
	} } ),
	step( { id: 'dialogs', bound: 'probe-budget', run: async c => {
		if ( ! c.sharedChrome ) await restoreTopScrollState( c.page );
		await withReadOnlyProbes( c.page, () => dismissOverlays( c.page ) );
	} } ),
	// Scroll states are one bounded probe of the page chrome; the per-trigger
	// probes below can spend the whole shared budget on a control-heavy page.
	step( { id: 'scroll-states', bound: 'probe-budget', guard: 'read-only', when: c => ! c.entry.scrollStates?.toggles.length, run: async c => {
		const states = await captureScrollStates( c.page, c.url );
		if ( states?.toggles.length ) c.entry.scrollStates = states;
	} } ),
	step( { id: 'exclusions', bound: 'probe-budget', run: async c => {
		c.state.excluded = await resolveProbeExclusions( c.page, c.probeExclusions );
		c.diagnostics?.push( ...c.state.excluded.diagnostics );
	} } ),
	step( { id: 'collections', bound: 'probe-budget', guard: 'read-only', run: async c => {
		const captured = await captureCollections( c.page, c.state.excluded.skip, diagnostic => c.diagnostics?.push( diagnostic ), c.resourceStore );
		for ( const collection of captured ) {
			( c.entry.blockLosses ??= [] ).push( { code: 'interaction_unreplayable', reason: collection.reason ?? 'Collection control replay unsupported', unit: 'block', profile: c.viewport.id } );
			for ( const member of collection.collection?.members ?? [] ) await c.resourceStore.captureDomDependencies( member.html, c.navigationUrl );
		}
		c.state.collections = captured;
	} } ),
	step( { id: 'stepped-flows', bound: 'probe-budget', when: c => ! searchedForFlows.has( c.entry ) && ! steppedFlowsOf( c ).length, run: async c => {
		searchedForFlows.add( c.entry );
		const flows = await captureSteppedFlows( c.page, {
			skip: SkipSet.of( c.state.excluded.skip, c.state.chrome?.skip ).with( collectionSkip( c.state ) ).selector(), record: diagnostic => c.diagnostics?.push( diagnostic ), resourceStore: c.resourceStore,
			// Expiry would close the route's page and end every later step.
			maxDriveMs: ( c.probeRemainingMs?.() ?? Number.POSITIVE_INFINITY ) * 0.95,
		} );
		c.state.steppedFlows = flows;
		for ( const flow of flows ) {
			( c.entry.blockLosses ??= [] ).push( { ...steppedFlowLoss( flow ), unit: 'block', profile: c.viewport.id } );
			for ( const state of flow.states ) await c.resourceStore.captureDomDependencies( state.html, c.navigationUrl );
		}
	} } ),
	step( { id: 'components', bound: 'probe-budget', guard: 'read-only', run: async c => {
		// Stop early enough to capture what the states reference: running into
		// the budget closes the page and ends every later step.
		const deadline = Date.now() + ( c.probeRemainingMs?.() ?? COMPONENT_EXPLORATION_MS ) * 0.9;
		const captured = await exploreComponents( c.page, c.componentBaseline, SkipSet.of( c.state.excluded.skip, c.state.chrome?.skip ).selector(), [
			{ id: c.viewport.id, width: c.viewport.width, height: c.viewport.height },
			...( c.consentViewports ?? [] ).filter( candidate => candidate.id !== c.viewport.id ).map( candidate => ( { id: candidate.id, width: candidate.width, height: candidate.height } ) ),
		], {
			deadline,
			components: c.state.exploredComponents,
			neighbourSkip: SkipSet.of( collectionSkip( c.state ), steppedFlowSkip( c ) ).selector(),
		} );
		// Successful neighbour proofs own their trigger before the shape-based probes run.
		const neighbours = captured.filter( component => component.kind === 'disclosure' && component.panel && !component.states.some( state => state.evidence ) );
		if ( neighbours.length ) c.componentBaseline.skip = SkipSet.of( c.componentBaseline.skip, ...neighbours.flatMap( component => [ component.selector, `${ component.selector } *` ] ) ).selector();
		captured.push( ...await exploreAccordions( c.page, {
			skip: SkipSet.of( c.state.excluded.skip, c.state.chrome?.skip, c.componentBaseline.skip ).selector(), deadline, components: c.state.exploredComponents,
		} ) );
		// Last: a card still swinging from its entrance is waited for.
		captured.push( ...await exploreTransformToggles( c.page, {
			skip: SkipSet.of( c.state.excluded.skip, c.state.chrome?.skip, c.componentBaseline.skip ).selector(), deadline, components: c.state.exploredComponents,
		} ) );
		for ( const component of captured ) for ( const state of component.states ) await c.resourceStore.captureDomDependencies( state.html, c.navigationUrl );
		// A disclosure's proven control, proven accordion or proven card is as owned as a declared trigger.
		const controls = captured.map( component => component.control?.selector ?? ( component.accordion ? component.selector : component.transformToggle && component.transitions[ 0 ]?.trigger.selector ) ).flatMap( owned => owned ? [ owned, `${ owned } *` ] : [] );
		if ( controls.length ) c.componentBaseline.skip = SkipSet.of( c.componentBaseline.skip, ...controls ).selector();
		c.state.components = [ ...captured, ...c.state.collections, ...c.state.steppedFlows ];
	}, partial: c => {
		// Outcomes finished before the budget expired are kept.
		c.state.components = [ ...c.state.exploredComponents, ...c.state.collections, ...c.state.steppedFlows ];
	} } ),
	step( { id: 'galleries', bound: 'probe-budget', guard: 'read-only', run: async c => {
		c.state.galleryStates = await captureGalleries( c.page, c.state.components.filter( component => component.slideshow ).map( component => component.selector ) );
	} } ),
	// Running out here ends every later probe too, so this phase may use all the
	// time that is left: a form can hold many popups, each slow on a busy page.
	step( { id: 'dialogs', bound: { probeBudgetMs: PROBE_WINDOW_MS }, guard: 'read-only', run: async c => {
		c.state.skip = SkipSet.of( c.state.chrome?.skip, c.state.excluded.skip ).with( c.componentBaseline.skip );
		const skip = c.state.skip.selector(), disclosedSkip = SkipSet.of( c.state.chrome?.skip, c.state.excluded.skip ).selector() ?? '';
		// Reused chrome stays marked while this route probes: a panel holding it
		// (a phone drawer around the matched nav) must not record the marks.
		const states = c.state.dialogStates, popupTriggers = c.state.popupTriggers, opensElsewhere = chromeOpensElsewhere( c.page, c.sharedChrome, c.state.chrome );
		const onRoutesIncomplete = ( diagnostic: ProfileDiagnostic ) => c.diagnostics?.push( diagnostic );
		// Leave cover buttons and the player under them for the final scripted press, see `mediaCoverSkip`.
		const mediaButtons = hasCoveredMediaCandidate( c.scriptedLinkSignatures ) ? `button[${ MEDIA_COVER_STAMP }], ${ coveredPlayerSkip }` : undefined;
		c.state.interactions = withoutChromeMarks( await captureTriggeredDialogs( c.page, c.url, {
			states, popupTriggers, opensElsewhere, onRoutesIncomplete,
			...( skip ? { skip, disclosedSkip } : {} ),
			...( mediaButtons ? { launcherSkip: mediaButtons } : {} ),
			...( skip || mediaButtons ? { navigationSkip: SkipSet.of( c.state.excluded.skip, c.componentBaseline.skip, mediaButtons ).selector() ?? '' } : {} ),
		} ) );
		if ( c.state.chrome?.states.length ) c.state.interactions.states.push( ...c.state.chrome.states );
		c.state.chromeProbed.dialogs = true;
	}, partial: c => {
		// Outcomes this probe completed before the budget expired are kept. A
		// trigger it did not get to takes the popup another trigger of the same
		// name opened, and one of a listing's repeated menus opens as an observed
		// copy did; every other one is named rather than missing.
		for ( const announced of c.state.popupTriggers ) {
			const { closedMenu: _closedMenu, ...trigger } = announced;
			if ( c.state.dialogStates.some( state => [ state.trigger, ...state.sharedTriggers ?? [] ].some( known => known.selector === trigger.selector ) ) ) continue;
			const dialog = sharedPopup( trigger, c.state.dialogStates ) ?? repeatedMenu( announced, c.state.popupTriggers, c.state.dialogStates );
			c.state.dialogStates.push( dialog ? { status: 'captured', trigger, dialog } : { status: 'click-failed', trigger, error: 'The probe budget ended before its popup was recorded.' } );
		}
		c.state.interactions = { schema: INTERACTION_STATES_SCHEMA, sourceUrl: c.url, viewport: { width: c.viewport.width, height: c.viewport.height }, capturedAt: new Date().toISOString(), states: withoutChromeMarks( [ ...c.state.dialogStates ] ) };
		if ( c.state.chrome?.states.length ) c.state.interactions.states.push( ...c.state.chrome.states );
	} } ),
	// Like `chrome-dialogs`, this is shared chrome and has the one-time allotment.
	step( { id: 'shared-chrome', bound: { probeBudgetMs: SHARED_CHROME_PROBE_MS }, guard: 'read-only', when: phoneOnlyChrome, run: async c => {
		const states = await probePhoneOnlyChrome( c.page, c.url, c.state.chrome!.phoneRoots!, c.reflowPhoneViewport!, chromeOpensElsewhere( c.page, c.sharedChrome, c.state.chrome ) );
		c.state.interactions?.states.push( ...states );
		c.state.chromeProbed.phoneOnly = true;
	} } ),
	// Chrome no earlier evidence covered was just probed in place: later routes
	// that render the same chrome reuse those outcomes instead of probing it again.
	step( { id: 'shared-chrome', bound: 'probe-budget', guard: 'read-only', when: c => Boolean(
		c.sharedChrome && c.state.chrome?.learn && c.state.interactions && c.state.chromeProbed.dialogs && ( c.state.chromeProbed.phoneOnly || ! phoneOnlyChrome( c ) )
	), run: async c => {
		await learnSharedChrome( c.page, c.sharedChrome!, c.page.url(), c.state.chrome!.learn!, c.state.interactions!.states );
	} } ),
	step( { id: 'dialogs', continuePhase: true, run: async c => {
		const s = c.state;
		if ( ! s.interactions ) return;
		s.interactions.components = popupComponents( s.interactions.states, s.components );
		s.interactions.states = [ ...s.galleryStates, ...s.interactions.states ];
	} } ),
	step( { id: 'selectable', bound: 'probe-budget', guard: 'read-only', run: async c => {
		const s = c.state;
		if ( ! s.interactions ) return;
		try {
			const skip = SkipSet.of( s.excluded.skip, c.componentBaseline.skip ).with( collectionSkip( s ), steppedFlowSkip( c ), s.chrome?.skip, mediaCoverSkip( c ) ).selector();
			s.selectableStates = await captureSelectableSetStates( c.page, { skip } );
			s.interactions.states.push( ...s.selectableStates );
			if ( c.isDesktop && c.reflowPhoneViewport ) {
				s.interactions.states.push( ...await capturePhoneSelectableSets( c.page, c.reflowPhoneViewport, { skip, resourceStore: c.resourceStore } ) );
			}
			for ( const loss of choiceGroupInteractionLosses( s.selectableStates ) ) ( c.entry.blockLosses ??= [] ).push( { ...loss, unit: 'block', profile: c.viewport.id } );
		} catch ( error ) {
			if ( isIntegrityError( error ) ) throw error; // failure-class: integrity
			// This catch retains evidence, not a failure-containment policy.
			s.selectableFailed = true;
			s.interactions.states.push( { status: 'click-failed', kind: 'selectable-set', trigger: { selector: 'html', tag: 'html', ariaHaspopup: '', dataBindings: {} }, error: ( error instanceof Error ? error.message : String( error ) ).slice( 0, 500 ) } );
		}
	} } ),
	step( { id: 'typed-search', when: c => ! c.state.selectableFailed, bound: 'probe-budget', guard: 'read-only', run: async c => {
		await dismissOverlays( c.page );
		c.state.interactions?.states.push( ...await captureTypedSearchStates( c.page, c.state.selectableStates, { skip: SkipSet.of( c.state.excluded.skip, collectionSkip( c.state ), steppedFlowSkip( c ), c.state.chrome?.skip ).selector() } ) );
	} } ),
	step( { id: 'shared-chrome', bound: 'probe-budget', when: c => Boolean( c.state.chrome?.skip ), run: async c => {
		await clearChromeMarks( c.page );
		if ( c.state.interactions ) c.state.interactions = withoutChromeMarks( c.state.interactions );
	} } ),
	step( { id: 'shared-chrome', continuePhase: true, when: c => Boolean( c.state.interactions ), run: async c => promoteInteractions( c, c.state.interactions! ) } ),
	step( { id: 'scripted-links', guard: 'read-only', when: c => Boolean( c.scriptedLinkSignatures.length ), run: async c => {
		const startedAt = Date.now();
		const s = c.state;
		const owned = s.interactions?.states.filter( state => state.status === 'captured' ).flatMap( state => [ state.trigger, ...state.sharedTriggers ?? [] ].map( trigger => trigger.selector ) ) ?? [];
		const routes = s.interactions?.routeNavigation?.map( route => route.selector ) ?? [];
		const uploads = s.interactions?.uploads?.map( upload => upload.trigger ) ?? [];
		const scrollActions = c.entry.scrollStates?.toggles.filter( toggle => toggle.activate ).map( toggle => toggle.target.selector ) ?? [];
		const skip = SkipSet.of( s.skip.selector(), s.excluded.skip, c.componentBaseline.skip, collectionSkip( s ), steppedFlowSkip( c ), ...owned, ...routes, ...uploads, ...scrollActions ).selector();
		const evidence = await probeScriptedLinks( c.page, c.scriptedLinkSignatures, Math.min( SCRIPTED_LINK_BUDGET_MS, c.routeRemainingMs() / 4 ), skip );
		( c.entry.scriptedLinks ??= {} )[ c.viewport.id ] = evidence;
		process.stderr.write( `[timing] scripted-links ${ JSON.stringify( { url: c.url, profile: c.viewport.id, durationMs: Date.now() - startedAt, candidates: evidence.candidates, resolved: evidence.resolved, reasons: evidence.reasons } ) }\n` );
	} } ),
];
