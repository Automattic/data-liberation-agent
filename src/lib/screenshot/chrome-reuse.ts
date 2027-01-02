/**
 * Shared chrome is probed once per capture. Before any route, the entrypoint's
 * outermost landmarks (`header`, `nav`, `footer` and the banner, navigation and
 * contentinfo roles) are probed for popup controls, on the device-mode probe's
 * pages when it loaded them. A menu mounted outside the landmark follows
 * its launcher. On a route, a landmark whose signature (relative paths, identity
 * attributes, text) matches the entrypoint's reuses those states: selectors are
 * rebased from the entrypoint root's prefix to the route's, kept only when
 * every one names the corresponding node, recorded with `reusedFrom`, and their
 * triggers are not clicked. Unmatched chrome is probed in place.
 *
 * A control that opened nothing is reused as such, so a dead button is not
 * clicked on every route. The exception is a control that opened a menu or
 * dialog on another page of the profile (`openedElsewhere`): its `no-dialog` is
 * one page's failure, so it is neither taught nor reused, and the page that saw
 * it activates the control once more. Pages captured before the first one that
 * opened it keep the outcome they recorded.
 *
 * Reflow-only phone-only states join the desktop evidence, so every matching
 * route keeps its phone menu. A reflow-only route whose chrome matches no
 * entrypoint landmark (an interior template whose links differ) has no such
 * evidence, so its desktop pass resizes the page to the phone profile, probes
 * the unmatched roots' controls not visible at desktop, and restores the size;
 * nothing is resized when those roots hold no concealed control. A dropdown's
 * serialized opened markup (`dialog-panel-state`) is link-rewritten like the
 * panel itself, so identical chrome stays byte-identical across route depths.
 * Each manifest entry and profile records `sharedChrome: { chromeReused, reason
 * }`; the receipt's `sharedChrome` summarizes the probe and the routes that
 * probed in place.
 *
 * Page work and decisions are split. `chrome-reuse-facts.ts` builds one in-page
 * landmark probe (`createChromeLandmarkProbe`) holding the chrome roots and
 * their elements, and runs collectors on it as the receiver: structure and
 * text, computed styles for the roots Node chose, root marks; plus selector
 * anchoring and reuse marks. `chrome-reuse-decisions.ts` owns signatures and
 * positional id labels, style hashes, matching, evidence choice, state
 * rewriting, anchoring verdicts and route decisions, covered by a browser-free
 * table test; `chrome-reuse-realm.test.ts` runs it through the probe realm.
 */
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { BrowserContext, BrowserContextOptions } from 'playwright';
import { captureTriggeredDialogs } from './interaction-capture.js';
import { canonicalizeInteractionReport } from './canonicalize-interaction-report.js';
import { probeInertFooterButtons } from './scripted-links.js';
import { captureSelectableSetStates } from './selectable-set-capture.js';
import { restoreTopScrollState, dismissOverlays, withEvaluateTimeout } from './page-helpers.js';
import { CHROME_HYDRATION_LANDMARKS, CHROME_HYDRATION_TIMEOUT_MS, waitForChromePlaceholderLinks } from './chrome-hydration.js';
import { withReadOnlyProbes, lockMainFrameNavigation } from './probe-guards.js';
import { loadForComparison, type DeviceComparisonArgs } from './device-mode-probe.js';
import type { JSHandle, Page } from 'playwright';
import { normalizeCaptureState, normalizeGeneratedIds } from './capture-state.js';
import type { CapturedDialogInteraction } from './interaction-capture.js';
import { orElse } from '../failure-class.js';
import {
	anchoredChromeStates,
	bestChromeMatch,
	CHROME_STYLE_PROPERTIES,
	chromeBuilderIdentities,
	chromeLandmark,
	chromeReuseCandidates,
	chromeReuseMarks,
	chromeRootIdentity,
	chromeStyleHash,
	knownChromeVariant,
	MAX_LEARNED_CHROME,
	needsChromeStyles,
	nestedChromeMatches,
	chromeTriggerIdentities,
	declaresPopup,
	distrustedUnopened,
	openedElsewhere,
	phoneProbeRoots,
	replayableChromeStates,
	replayedChromeStates,
	reusedChromeDecision,
	selectorFields,
	shouldLearnChrome,
	SIGNATURE_ATTRIBUTES,
	unmatchedChromeRoots,
	unreusedChromeDecision,
	verifiedChromeCandidates,
	withMissingChromeRules,
	type ChromeAnchor,
	type ChromeLandmark,
	type ChromeState,
	type SharedChromeEvidence,
	type SharedChromeProbe,
	type SharedChromeRouteDecision,
} from './chrome-reuse-decisions.js';
import {
	clearChromeAttributes,
	createChromeLandmarkProbe,
	markChromeRoots,
	markReusedChrome,
	readBuilderChromeRoots,
	readChromeAnchors,
	readChromeRootFacts,
	readChromeRootStyles,
	readStylesheetRules,
	type ChromeLandmarkProbe,
} from './chrome-reuse-facts.js';

/**
 * Shared site chrome — the header, navigation and footer every route repeats —
 * is probed once per capture, on the entrypoint, and its interaction evidence
 * is reused on every route whose chrome is the same subtree.
 *
 * Chrome roots include nested landmarks, so a shared nav can match even when
 * its enclosing header holds page-specific content. Two roots match when
 * their signatures match: relative element paths, a few identity attributes
 * and the normalized text. Route-current state (classes, `aria-current`) is
 * not part of it. Ids, and classes built from an id, count by position, not by
 * value: builders give each page its own copy of the header under renamed ids.
 * Two roots must also render alike: each element's computed style (custom
 * properties aside, as they paint only through other properties; a font family
 * on an element with no text of its own; the root's grid slot) matches,
 * outside the current-route item (`aria-current`) on either page. A reused
 * state is translated to the route's ids and classes. A root may sit at a different place in each template, so a
 * reused state's selectors are rebased from the entrypoint root's prefix to the
 * route root's, and the state is kept only when every rebased selector names
 * the corresponding node on the route. Anything else is probed in place.
 *
 * Chrome the entrypoint does not render (a home page's hero header, say) is
 * probed in place by the first route that renders it, and that route's
 * outcomes are kept as a learned variant: later routes rendering the same
 * chrome reuse its recorded triggers' outcomes and probe only the rest.
 *
 * Builder navbars are often plain elements with no landmark. A probed control
 * outside every landmark then names its own root: its outermost ancestor that
 * holds no page heading or main content (see `builderChromeRoots`). Templates
 * place that root at different depths, so routes find it by its tag and classes
 * and, like any root, reuse it only when its signature matches.
 */
export const CHROME_LANDMARK_SELECTOR = 'header,nav,footer,[role="banner"],[role="navigation"],[role="contentinfo"]';
/** Marks entrypoint chrome roots while the one-time chrome probe runs. */
export const CHROME_ROOT_ATTRIBUTE = 'data-lib-chrome-root';
/** Marks route controls whose entrypoint evidence was reused, for the route probe to skip. */
export const CHROME_REUSED_ATTRIBUTE = 'data-lib-chrome-reused';
/** The trigger selector for the one-time probe: everything outside chrome roots is skipped. */
export const OUTSIDE_CHROME = `:not([${ CHROME_ROOT_ATTRIBUTE }] *)`;

export {
	rebaseChromeState,
	retargetCurrentRoute,
	sameChrome,
	selectorFields,
	summarizeSharedChrome,
	translateChromeNames,
} from './chrome-reuse-decisions.js';
export type {
	ChromeAnchor,
	ChromeLandmark,
	ChromeState,
	SharedChromeEvidence,
	SharedChromeProbe,
	SharedChromeRouteDecision,
	SharedChromeSummary,
} from './chrome-reuse-decisions.js';

/**
 * The page's chrome landmarks, including nested fallbacks, in document order.
 * With `mark`, each root also gets `CHROME_ROOT_ATTRIBUTE` (cleared by
 * `clearChromeMarks`). With candidates, styles are read only for structurally
 * matching roots, once per root, so nested roots need no additional reads.
 * Without candidates, the complete entrypoint rendering evidence is read.
 */
export async function readChromeLandmarks( page: Page, mark = false, builderRoots: readonly string[] = [], candidates?: readonly ChromeLandmark[] ): Promise< ChromeLandmark[] > {
	await ensurePageHelpers(page);
	await normalizeCaptureState( page );
	await normalizeGeneratedIds( page );
	const probe = ( await page.evaluateHandle( createChromeLandmarkProbe, { selector: CHROME_LANDMARK_SELECTOR, builderRoots: [ ...builderRoots ] } ) ) as JSHandle< ChromeLandmarkProbe >;
	try {
		const facts = await probe.evaluate( readChromeRootFacts, { selector: CHROME_LANDMARK_SELECTOR, attributes: SIGNATURE_ATTRIBUTES } );
		const identities = facts.roots.map( root => chromeRootIdentity( root, SIGNATURE_ATTRIBUTES ) );
		const signatures = candidates ? candidates.map( root => root.signature ) : null;
		const styled = identities.flatMap( ( identity, index ) => needsChromeStyles( identity.signature, signatures ) ? [ index ] : [] );
		const styles = styled.length ? await probe.evaluate( readChromeRootStyles, { roots: styled, properties: [ ...CHROME_STYLE_PROPERTIES ] } ) : [];
		if ( mark ) await probe.evaluate( markChromeRoots, CHROME_ROOT_ATTRIBUTE );
		return facts.roots.map( ( root, index ) => {
			const read = styles[ styled.indexOf( index ) ];
			const hashes = read ? read.map( ( fact, position ) => chromeStyleHash( fact, { root: position === 0, ids: identities[ index ]!.ids, page: facts.page } ) ) : [];
			return chromeLandmark( root, identities[ index ]!, hashes );
		} );
	} finally {
		await probe.dispose().catch( orElse( undefined ) );
	}
}

/**
 * Tag-and-class selectors of the builder chrome roots that hold these states'
 * triggers: for a trigger outside every landmark, its outermost ancestor below
 * `body` that holds no page heading or main content. A root is named only when
 * its classes identify it uniquely on this page.
 */
export async function builderChromeRoots( page: Page, states: readonly CapturedDialogInteraction[] ): Promise< string[] > {
	return page.evaluate( readBuilderChromeRoots, { selector: CHROME_LANDMARK_SELECTOR, triggers: states.map( state => state.trigger.selector ) } );
}

/** Resolve selectors on the page and anchor each to the given chrome roots. */
async function anchorSelectors( page: Page, roots: readonly ChromeLandmark[], selectors: readonly string[][] ): Promise< ChromeAnchor[][] > {
	return page.evaluate( readChromeAnchors, { roots: roots.map( root => root.prefixes[ 1 ] ), selectors: selectors.map( list => [ ...list ] ) } );
}

/**
 * Anchor the states probed on the entrypoint. A state is chrome evidence when
 * its trigger is inside a chrome root and every other selector it records
 * resolves — in any chrome root, the document itself, nowhere, or a node
 * outside chrome: builders often render a chrome control's panel at body
 * level. Where each selector resolved — and its path inside a root — is
 * recorded, and `reuseSharedChrome` verifies all of it again on every route
 * before the state is reused there.
 */
export async function anchorChromeStates( page: Page, landmarks: readonly ChromeLandmark[], states: readonly CapturedDialogInteraction[] ): Promise< { states: ChromeState[]; unanchored: number } > {
	const fields = states.map( state => selectorFields( state ) );
	const anchors = await anchorSelectors( page, landmarks, fields.map( list => list.map( field => field.selector ) ) );
	return anchoredChromeStates( states, fields, anchors );
}

const CHROME_MARKS = new RegExp( `\\s(?:${ CHROME_ROOT_ATTRIBUTE }|${ CHROME_REUSED_ATTRIBUTE })(?:="")?`, 'g' );

/**
 * Drop the chrome-probe marks from serialized evidence. They sit on the page
 * only while a probe runs, so a panel recorded then (a phone drawer holding
 * the site nav) would carry them on one route and not on another.
 */
export function withoutChromeMarks< T >( report: T ): T {
	return canonicalizeInteractionReport( report, html => html.replace( CHROME_MARKS, '' ) );
}

export async function clearChromeMarks( page: Page ): Promise< void > {
	await page.evaluate( clearChromeAttributes, [ CHROME_ROOT_ATTRIBUTE, CHROME_REUSED_ATTRIBUTE ] ).catch( orElse( undefined ) );
}

export interface ChromeReuse {
	decision: SharedChromeRouteDecision;
	/** Rebased entrypoint states, tagged `reusedFrom`. */
	states: CapturedDialogInteraction[];
	/** Selector of route controls whose evidence was reused; the route probe skips them. */
	skip?: string;
	/**
	 * Positional selectors of route chrome roots that match no entrypoint
	 * landmark. Their controls have no reusable evidence.
	 */
	unmatchedRoots?: string[];
	/** Roots whose phone-only controls a reflow-only route probes in place (see `phoneProbeRoots`). */
	phoneRoots?: string[];
	/**
	 * This route's resting chrome, read in full before any probe, when some of
	 * it matches no evidence: its probe results can then be learned for later
	 * routes (`learnSharedChrome`).
	 */
	learn?: ChromeLandmark[];
	/** This route's chrome as matched; `chromeOpensElsewhere` places its controls in it. */
	landmarks?: readonly ChromeLandmark[];
}

/** Answers whether a control of a route's chrome opened on another page. */
export type ChromeOpensElsewhere = ( trigger: CapturedDialogInteraction[ 'trigger' ] ) => Promise< boolean >;

/** Every page's chrome evidence recorded so far in this profile. */
const chromeSources = ( probe: SharedChromeProbe ): SharedChromeEvidence[] => [ ...( probe.evidence ? [ probe.evidence ] : [] ), ...( probe.learned ?? [] ) ];

/** Reused panels gain the baseline rules this route lacks (see `withMissingChromeRules`). */
async function withRouteMissingRules< T extends CapturedDialogInteraction >( page: Page, states: T[] ): Promise< T[] > {
	if ( ! states.some( state => state.dialog?.baselineRules?.length ) ) return states;
	const present = new Set( await page.evaluate( readStylesheetRules ).catch( orElse( [] as string[] ) ) );
	return withMissingChromeRules( states, present );
}

/**
 * The route's chrome before any width probe. A page that crosses its own
 * breakpoint while capture sweeps widths can change chrome one way (a script
 * that tears its phone menu down at desktop width and never rebuilds it), and
 * a restored viewport does not undo that. The entrypoint's evidence was read
 * on a page nothing resized, so that is the state to compare it with.
 */
export async function readRestingChrome( page: Page, probe: SharedChromeProbe | undefined ): Promise< ChromeLandmark[] | undefined > {
	if ( probe?.status !== 'captured' || ! probe.evidence?.landmarks.length ) return undefined;
	const sources = [ probe.evidence, ...( probe.learned ?? [] ) ];
	return readChromeLandmarks( page, false, chromeBuilderIdentities( sources ), sources.flatMap( source => source.landmarks ) );
}

/**
 * Match this route's chrome to the entrypoint's (or a learned variant's),
 * rebase and validate that evidence's states, and mark the reused triggers on
 * the page. With `learn`, chrome no evidence matches is read in full for
 * `learnSharedChrome`. `resting` is the route's chrome read before capture
 * resized the page (`readRestingChrome`); it is matched instead when it
 * identifies more of the evidence. The states' own nodes are still verified
 * on the current page.
 */
export async function reuseSharedChrome( page: Page, probe: SharedChromeProbe, { learn: learning = false, resting }: { learn?: boolean; resting?: readonly ChromeLandmark[] } = {} ): Promise< ChromeReuse > {
	const entrypoint = probe.evidence;
	if ( probe.status !== 'captured' || ! entrypoint || ! entrypoint.landmarks.length ) return { decision: unreusedChromeDecision( probe ), states: [] };
	const sources = [ entrypoint, ...( probe.learned ?? [] ) ];
	const builderRoots = chromeBuilderIdentities( sources );
	let landmarks: readonly ChromeLandmark[] = await readChromeLandmarks( page, false, builderRoots, sources.flatMap( source => source.landmarks ) );
	let best = bestChromeMatch( sources, landmarks );
	const restingBest = resting?.length ? bestChromeMatch( sources, resting ) : undefined;
	if ( restingBest && restingBest.matched.size > best.matched.size ) {
		landmarks = resting!;
		best = restingBest;
	}
	const evidence = sources[ best.index ]!, { matched, used } = best;
	if ( ! landmarks.length ) return { decision: unreusedChromeDecision( probe, landmarks ), states: [] };
	const unmatchedRoots = unmatchedChromeRoots( landmarks, used );
	// Chrome no evidence covers is probed in place here; this route's resting
	// chrome is read in full now, before any probe, so that probe can teach
	// later routes (see `learnSharedChrome`).
	const learn = shouldLearnChrome( learning, unmatchedRoots, probe.learned?.length ?? 0 ) ? await readChromeLandmarks( page, false, builderRoots ) : undefined;
	const nestedMatches = nestedChromeMatches( landmarks, used );
	if ( ! matched.size ) return { unmatchedRoots, phoneRoots: unmatchedRoots, landmarks, ...( learn ? { learn } : {} ), decision: unreusedChromeDecision( probe, landmarks ), states: [] };
	const eligible = chromeReuseCandidates( evidence, landmarks, matched, page.url() );
	const candidates = eligible.filter( ( candidate ): candidate is NonNullable< typeof candidate > => candidate !== undefined );
	const resolved = await anchorSelectors( page, landmarks, candidates.map( candidate => selectorFields( candidate.state ).map( field => field.selector ) ) );
	const verified = verifiedChromeCandidates( candidates, resolved );
	const others = sources.filter( source => source !== evidence );
	const reused = verified.filter( candidate => ! distrustedUnopened( candidate.state, candidate.expected, landmarks, others ) );
	await page.evaluate( markReusedChrome, { ...chromeReuseMarks( { evidence, landmarks, used, eligible: eligible.length, candidates, reused } ), attribute: CHROME_REUSED_ATTRIBUTE } );
	const rejected = eligible.length - reused.length;
	const phoneRoots = phoneProbeRoots( { evidence, landmarks, used, unmatchedRoots, rejected } );
	const states = await withRouteMissingRules( page, replayedChromeStates( reused, evidence.url ) );
	return {
		decision: reusedChromeDecision( { entrypoint, evidence, landmarks: landmarks.length, matched: matched.size, states: states.length, nestedMatches, reused: reused.length, rejected, distrusted: verified.length - reused.length } ),
		states,
		landmarks,
		...( matched.size ? { skip: `[${ CHROME_REUSED_ATTRIBUTE }]` } : {} ),
		...( unmatchedRoots.length ? { unmatchedRoots } : {} ),
		...( phoneRoots.length ? { phoneRoots } : {} ),
		...( learn ? { learn } : {} ),
	};
}

/**
 * The check that earns a control of this route's chrome a second activation
 * when it opened nothing here (`openedElsewhere`). The evidence is read when
 * asked: another route may have opened the control meanwhile.
 */
export function chromeOpensElsewhere( page: Page, probe: SharedChromeProbe | undefined, chrome: ChromeReuse | undefined ): ChromeOpensElsewhere | undefined {
	const landmarks = chrome?.landmarks;
	if ( ! probe || ! landmarks ) return undefined;
	return async trigger => {
		const [ anchors ] = await anchorSelectors( page, landmarks, [ [ trigger.selector ] ] );
		return openedElsewhere( chromeTriggerIdentities( trigger, anchors![ 0 ], landmarks ), chromeSources( probe ) );
	};
}

/**
 * Keep what a route probed in its own chrome — chrome no earlier evidence
 * matched — for later routes. `landmarks` are the route's resting chrome,
 * read before any probe (`ChromeReuse.learn`); `states` are the route's
 * completed dialog probe results, including any it reused. Only outcomes a
 * later route can replay are kept: dialog states whose trigger is inside a
 * chrome root, and neither a failed click, nor a declared popup that did not
 * open (another route may well open it), nor any control that did not open here
 * but did on another page. A later route reuses each recorded
 * trigger, and still probes every other control. Nothing is learned when the
 * route's chrome already matches a learned variant.
 */
export async function learnSharedChrome( page: Page, probe: SharedChromeProbe, url: string, landmarks: readonly ChromeLandmark[], states: readonly CapturedDialogInteraction[] ): Promise< SharedChromeEvidence | undefined > {
	const learned = ( probe.learned ??= [] );
	if ( learned.length >= MAX_LEARNED_CHROME || ! landmarks.length ) return undefined;
	const known = ( evidence: SharedChromeEvidence ) => knownChromeVariant( evidence, landmarks );
	if ( learned.some( known ) ) return undefined;
	// One route's failure to open a declared popup is not taught to the others.
	const teachable = replayableChromeStates( states ).filter( state => state.status !== 'no-dialog' || ! declaresPopup( state.trigger ) );
	const anchored = await anchorChromeStates( page, landmarks, teachable );
	anchored.states = anchored.states.filter( item => ! distrustedUnopened( item.state, item.anchors, landmarks, chromeSources( probe ) ) );
	if ( ! anchored.states.length ) return undefined;
	// Another route of this variant may have finished first.
	if ( learned.length >= MAX_LEARNED_CHROME || learned.some( known ) ) return undefined;
	const evidence: SharedChromeEvidence = { url, landmarks: [ ...landmarks ], states: anchored.states, unanchored: 0, learned: true };
	learned.push( evidence );
	return evidence;
}

/**
 * Bound on the one-time chrome probe of one profile, and on a route's probe of
 * chrome no evidence covers (`probeUnmatchedChrome`).
 */
export const SHARED_CHROME_PROBE_MS = 120_000;
/** Upper bound on that probe's presses of plain footer buttons. */
const FOOTER_BUTTONS_MS = 20_000;

/**
 * Probe, on a route, the chrome no evidence covers before the route's own
 * controls, as the entrypoint probe does: only controls inside the unmatched
 * roots are clicked (reused triggers stay skipped). That chrome is shared, so
 * its panels belong on every route that renders it; probed among the route's
 * own controls it competes for their budget, and a control-heavy page could
 * expire before reaching it. Outcomes are appended to `states` as they are
 * recorded, and the replayable ones' triggers are marked reused, so the
 * route's dialog probe does not click them again.
 */
export async function probeUnmatchedChrome( page: Page, url: string, chrome: ChromeReuse, states: CapturedDialogInteraction[], opensElsewhere?: ChromeOpensElsewhere, remainingMs?: () => number ): Promise< ChromeReuse > {
	const roots = chrome.unmatchedRoots ?? [];
	if ( ! roots.length ) return chrome;
	await page.evaluate( markReusedChrome, { roots, rejected: [], attribute: CHROME_ROOT_ATTRIBUTE } );
	try {
		await captureTriggeredDialogs( page, url, { launcherSkip: OUTSIDE_CHROME, skip: chrome.skip, navigationSkip: '*', states, retryUnopened: true, opensElsewhere, remainingMs } );
	} finally {
		await page.evaluate( clearChromeAttributes, [ CHROME_ROOT_ATTRIBUTE ] ).catch( orElse( undefined ) );
	}
	const probed = withoutChromeMarks( states );
	const triggers = replayableChromeStates( probed ).map( state => state.trigger.selector );
	if ( triggers.length ) await page.evaluate( markReusedChrome, { roots: triggers, rejected: [], attribute: CHROME_REUSED_ATTRIBUTE } );
	return { ...chrome, states: [ ...chrome.states, ...probed ], ...( chrome.skip || triggers.length ? { skip: `[${ CHROME_REUSED_ATTRIBUTE }]` } : {} ) };
}

/**
 * Probe the shared chrome of a loaded, prepared entrypoint page: only controls
 * inside chrome landmarks are clicked, and each recorded state is anchored to
 * its chrome root so routes can rebase and verify it (see chrome-reuse.ts).
 * `additionalStates` were recorded by another probe of a structurally
 * identical page (the reflow-only phone-only probe) and are anchored here too.
 * States stay as the entrypoint named them: a route translates them into its
 * own names, and they are canonicalized with that route's document. Last, the
 * footer's plain buttons no state explains are pressed to find the inert ones.
 */
export async function probeChromeOnPage(
	page: Page,
	url: string,
	options: { additionalStates?: CapturedDialogInteraction[] }
): Promise< Omit< SharedChromeProbe, 'durationMs' > > {
	const startedAt = Date.now();
	// Read the resting landmark identity before any exploration, once its
	// runtime controls have hydrated: an unhydrated control (a cart link with no
	// href yet) would give the entrypoint a signature no hydrated route matches,
	// and a panel probed then is the unhydrated one (#1261).
	await withEvaluateTimeout( page.evaluate( waitForChromePlaceholderLinks, { timeoutMs: CHROME_HYDRATION_TIMEOUT_MS, landmarks: CHROME_HYDRATION_LANDMARKS } ), CHROME_HYDRATION_TIMEOUT_MS + 5_000 ).catch( orElse( undefined ) );
	await restoreTopScrollState( page );
	await withReadOnlyProbes( page, () => dismissOverlays( page ) );
	let landmarks = await readChromeLandmarks( page, true );
	let states: CapturedDialogInteraction[] = [];
	if ( landmarks.length ) {
		const release = await lockMainFrameNavigation( page );
		try {
			states = ( await withReadOnlyProbes( page, () => captureTriggeredDialogs( page, url, { launcherSkip: OUTSIDE_CHROME, retryUnopened: true, remainingMs: () => SHARED_CHROME_PROBE_MS - ( Date.now() - startedAt ) } ) ) ).states;
			states.push( ...await withReadOnlyProbes( page, () => captureSelectableSetStates( page, { skip: OUTSIDE_CHROME } ) ) );
		} finally {
			await release();
			await clearChromeMarks( page );
		}
		// The probe ran with the entrypoint's roots marked, so a panel that holds
		// a root (a phone drawer around the site nav) serialized the marker.
		states = withoutChromeMarks( states );
	}
	// Phone-only controls of a builder navbar with no landmark name their own root.
	const builderRoots = await builderChromeRoots( page, options.additionalStates ?? [] );
	if ( builderRoots.length ) landmarks = await readChromeLandmarks( page, false, builderRoots );
	const anchored = await anchorChromeStates( page, landmarks, [ ...states, ...( options.additionalStates ?? [] ) ] );
	const inertFooterButtons = landmarks.length ? await inertFooter( page, [ ...states, ...( options.additionalStates ?? [] ) ], startedAt ) : [];
	return { status: 'captured', evidence: { url, landmarks, unanchored: anchored.unanchored, states: anchored.states }, ...( inertFooterButtons.length ? { inertFooterButtons } : {} ) };
}

/** Runs within the time the chrome probe has left, so it cannot cost the evidence already read. */
async function inertFooter( page: Page, states: readonly CapturedDialogInteraction[], startedAt: number ): Promise< string[] > {
	const acting = states.filter( state => state.status !== 'no-dialog' ).flatMap( state => [ state.trigger, ...state.sharedTriggers ?? [] ].map( trigger => trigger.selector ) );
	const budgetMs = Math.min( FOOTER_BUTTONS_MS, ( SHARED_CHROME_PROBE_MS - ( Date.now() - startedAt ) ) / 4 );
	const release = await lockMainFrameNavigation( page );
	try {
		return await withReadOnlyProbes( page, () => probeInertFooterButtons( page, budgetMs, acting.join( ',' ) || undefined ) );
	} catch ( error ) {
		return orElse< string[] >( [] )( error );
	} finally {
		await release();
		await restoreTopScrollState( page ).catch( orElse( undefined ) );
	}
}

export async function boundSharedChromeProbe( startedAt: number, probe: () => Promise< Omit< SharedChromeProbe, 'durationMs' > > ): Promise< SharedChromeProbe > {
	let timer: ReturnType< typeof setTimeout > | undefined;
	try {
		const result = await Promise.race( [ probe(), new Promise< never >( ( _, reject ) => {
			// failure-class: operational
			timer = setTimeout( () => reject( new Error( `timed out after ${ SHARED_CHROME_PROBE_MS }ms` ) ), SHARED_CHROME_PROBE_MS );
		} ) ] );
		return { ...result, durationMs: Date.now() - startedAt };
	} catch ( error ) {
		return { status: 'failed', reason: error instanceof Error ? error.message : String( error ), durationMs: Date.now() - startedAt };
	} finally {
		clearTimeout( timer );
	}
}

/** Load the entrypoint in one capture profile, as the device-mode probe does, and probe its shared chrome. */
export async function probeSharedChrome( args: Omit< DeviceComparisonArgs, 'desktop' | 'phone' > & { options: BrowserContextOptions; viewport: 'desktop' | 'mobile'; additionalStates?: CapturedDialogInteraction[] } ): Promise< SharedChromeProbe > {
	const contexts: BrowserContext[] = [];
	try {
		return await boundSharedChromeProbe( Date.now(), async () => {
			const { page, target } = await loadForComparison( { ...args, desktop: args.options, phone: args.options }, args.options, args.viewport, 'probe', contexts );
			return probeChromeOnPage( page, target, { additionalStates: args.additionalStates } );
		} );
	} finally {
		await Promise.all( contexts.map( context => context.close().catch( orElse( undefined ) ) ) );
	}
}
