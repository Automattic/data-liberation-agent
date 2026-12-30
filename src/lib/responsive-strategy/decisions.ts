/**
 * The one responsive-strategy model. `RESPONSIVE_DECISION_TABLE` holds the
 * ordered first-match rules that choose how a route's responsive documents are
 * captured and shipped: whether the phone identity gets its own document
 * (`dual`) or the desktop document reflows (`reflow-only`), where the phone
 * document ends and whether a middle document is captured and shipped, which
 * widths each document's fluid sweep learns from, and how export assembles the
 * captured pair (raw collapse, identity-subset collapse, structural dual,
 * middle width ranges).
 *
 * Every rule names its strategy and the reason it records: the receipt's
 * `deviceMode` / `responsiveVariants` reason, or the diagnostic `code` and
 * reason a finding carries. The modules that act on a verdict
 * (`screenshot/device-mode.ts`, `screenshot/device-mode-probe.ts`,
 * `screenshot/route-plan.ts`, `screenshot/profile-capture.ts`,
 * `capture-export-collection.ts`, `responsive-assembly.ts`) gather the facts
 * and execute the chosen strategy; they never decide it inline. Facts an
 * expensive analysis produces (structural signatures, reconciliation, rendered
 * document equivalence) may be lazy getters: first match means a fact is only
 * computed once every earlier rule has declined. `decisions.test.ts` has one
 * row per rule. `docs/document-selection.md` describes the table.
 */
import type { DiagnosticCode } from '../diagnostics/codes.js';
import type { DeviceMode, DeviceModeDecision, DeviceModeRequest, MiddleLayout, StructureComparison, SwitchProbeRendering } from '../screenshot/device-mode.js';
import type { ViewportTreeReconciliation } from '../viewport-correspondence.js';

/** One row: when `when` holds for the facts (and no earlier row matched), `strategy` is the verdict. */
export interface ResponsiveRule< Facts, Strategy extends string > {
	/** Stable id: logs and tests name the rule that decided. */
	id: string;
	when: ( facts: Facts ) => boolean;
	strategy: Strategy;
	/** What the receipt or diagnostic records when this rule decides. */
	reason: string | ( ( facts: Facts ) => string );
	/** Diagnostic code the decision emits, when it emits a finding. */
	code?: DiagnosticCode;
}

export interface ResponsiveDecision< Strategy extends string > {
	rule: string;
	strategy: Strategy;
	reason: string;
	code?: DiagnosticCode;
}

const always = () => true;

type ServerHtml = DeviceModeDecision['serverHtml'];
const comparableHtml = ( serverHtml: ServerHtml ) => serverHtml === 'identical' || serverHtml === 'identical-after-normalization';

// ---------------------------------------------------------------------------
// Facts.
// ---------------------------------------------------------------------------

/** Device mode: the site gate, decided once on the entrypoint. */
export interface SiteModeFacts {
	requested: DeviceModeRequest;
	/** The adapter's per-device document identities, comma-joined; empty when none. */
	deviceDocuments?: string;
	serverHtml?: ServerHtml;
	probeError?: string;
}

/** Device mode: one route under a `reflow-only` site. */
export interface RouteModeFacts {
	/** A rendered route check this capture already passed covers this route's server HTML and scripts. */
	inheritedFrom?: string;
	/** Neither identity produced a document, for the same reason. */
	unavailableAlike?: string;
	error?: string;
	/** A retry attempt threw, even if the thrown value stringifies to an empty string. */
	threw?: boolean;
	serverHtml?: ServerHtml;
	structure?: StructureComparison;
	/** Body class tokens only one identity rendered, as `-desktop` / `+phone` tokens. */
	bodyClassChanges: readonly string[];
	/** Keyed runtime `<style>` text differs between the settled identities. */
	runtimeStylesDiffer: boolean;
	/** Export's own equivalence rule (`documentsDiffer`) holds for the settled documents; undefined when they were not read. */
	renderedEquivalent?: boolean;
}

/** Device mode: does a route check run once more, in fresh contexts? */
export interface RouteRetryFacts { mode: DeviceMode; identityConfirmed: boolean; attempt: number; attempts: number }

/** Switch probe: does a route's phone identity get probed at stylesheet boundaries? */
export interface SwitchProbeFacts { mode: DeviceMode; serverHtml?: ServerHtml; boundaries: number }

/** Switch probe: what the phone identity rendered just above one boundary. */
export interface SwitchBoundaryFacts { rendered: SwitchProbeRendering }

/** Switch probe: a later boundary above a middle rendering. */
export interface MiddleRangeFacts { rendered: SwitchProbeRendering; sameAsMiddle: boolean }

/** Capture: does a dual route capture its middle layout as its own profile? */
export interface MiddleCaptureFacts { mode?: DeviceMode; sampleWidth?: number; desktopProfile: boolean; mobileProfile: boolean }

/** Fluid learning: is there a new document to learn from, and does its profile enable learning? */
export interface FluidLearningFacts { capturingHtml: boolean; enabled: boolean; profileEnabled: boolean; desktop: boolean }

/** Fluid learning: which widths a captured document's sweep samples. */
export interface FluidSweepFacts { mode?: DeviceMode; switchWidth?: number; profile: string; middleLayout?: MiddleLayout }

/** Fluid learning: does the caller prescribe the ladder or let observations refine it? */
export interface FluidLadderFacts { explicitWidths: boolean }

/** Export: which observation sets the width the documents switch at. */
export interface SwitchWidthFacts {
	selection?: 'device' | 'width';
	probedSwitch: boolean;
	/** The route is dual because its server HTML differs per identity. */
	dualDifferentHtml: boolean;
	canvasFloor: boolean;
}

/** Export: does the route ship its middle layout? */
export interface MiddleExportFacts {
	layout?: MiddleLayout;
	deviceSelected: boolean;
	mobileCaptured: boolean;
	documentCaptured: boolean;
}

/** Export: which pair a route's responsive assembly renders, and from which analysis. */
export interface AssemblyFacts {
	mobileCaptured: boolean;
	/** The device whose document lacks the other's substantive content. */
	incompleteDevice?: 'mobile' | 'desktop';
	/** Source-pair analysis: a phone-only body class gates desktop CSS. */
	sourceGate?: string;
	/** Source-pair analysis keeps two documents. */
	sourceDual: boolean;
	/** Middle width ranges the route carries. */
	middleRanges: number;
	/** Every width range reconciles into one document. Read only when there is a middle range. */
	rangesReconcile: boolean;
}

/** Export: one analysis of a desktop/mobile pair. */
export interface PairFacts {
	/** First phone-only body class that gates desktop CSS (`body:not(.flag)`). */
	gate?: string;
	missingBody: boolean;
	/** Native view-timeline effects bind target and subject within one profile document. */
	nativeEffects: boolean;
	/** Root classes differ and interactions captured ancestor or expanded state against them. */
	rootStateInteractions: boolean;
	/** Normal inline state conflicts with authored `!important` rules. */
	nativeInlineCascade: boolean;
	/** The structural signatures match. */
	equivalent: boolean;
	/** Identity (or, for the emitted pair, node-correspondence) reconciliation, when the pair reconciles. */
	reconciled?: Pick< ViewportTreeReconciliation, 'identityBasis' | 'matchedNodes' | 'mobileOnlyElements' | 'desktopOnlyElements' | 'divergedComponents' >;
}

/** Export: how one analyzed pair renders into the shipped file. */
export interface RenderFacts {
	missingBody: boolean;
	/** Middle width ranges requested. */
	middleRanges: number;
	/** Middle ranges whose document has a body. */
	middleDocuments: number;
	gate?: string;
	dual: boolean;
	reconciled: boolean;
	/** The analyzed pair's recorded reason. */
	pairReason: string;
}

// ---------------------------------------------------------------------------
// Strategies.
// ---------------------------------------------------------------------------

export type AssemblyStrategy = 'desktop-only' | 'substantive-document' | 'binding-gate-dual' | 'structural-dual' | 'width-range-collapse' | 'middle-document' | 'raw-collapse';
export type PairStrategy = 'structural-dual' | 'missing-body' | 'raw-collapse' | 'identity-subset';
export type RenderStrategy = 'desktop-only' | 'raw-collapse' | 'identity-subset' | 'middle-document' | 'structural-dual';
export type FluidSweepStrategy = 'full-ladder' | 'phone-band' | 'middle-band';
export type SwitchWidthStrategy = 'device-selection' | 'observed-selection' | 'probed-switch' | 'phone-document' | 'canvas-floor' | 'phone-responsive';

const dualReason = ( gate: string | undefined ) => gate
	? `a phone-only body class gates desktop CSS (body:not(.${ gate })); both variants shipped`
	: 'mobile document differs structurally from desktop; both variants shipped';

const MISSING_BODY_REASON = 'a captured document is missing its body, so assembly shipped the desktop document alone';

/**
 * The decision table: every responsive-strategy verdict of capture and
 * export, one ordered rule list per stage.
 */
export const RESPONSIVE_DECISION_TABLE = {
	/** `screenshot/device-mode-probe.ts` `probeDeviceMode`: may any route be captured at desktop only? */
	site: [
		{ id: 'site-dual-requested', when: f => f.requested === 'dual', strategy: 'dual', reason: 'dual capture was requested' },
		{ id: 'site-reflow-requested', when: f => f.requested === 'reflow-only', strategy: 'reflow-only', reason: 'reflow-only capture was requested; routes are not checked' },
		{ id: 'site-device-documents', when: f => Boolean( f.deviceDocuments ), strategy: 'dual', reason: f => `the adapter declares per-device documents (${ f.deviceDocuments })` },
		{ id: 'site-probe-failed', when: f => Boolean( f.probeError ), strategy: 'dual', reason: f => `the entrypoint probe failed: ${ f.probeError }` },
		{ id: 'site-html-differs', when: f => f.serverHtml === 'different', strategy: 'dual', reason: 'the entrypoint serves different HTML to the desktop and phone identities' },
		{ id: 'site-html-unavailable', when: f => ! comparableHtml( f.serverHtml ), strategy: 'dual', reason: 'the entrypoint server HTML could not be compared' },
		{ id: 'site-reflow-only', when: always, strategy: 'reflow-only', reason: 'the entrypoint serves the same HTML to the desktop and phone identities; each route is captured at desktop only unless its phone check finds a different document' },
	] as ResponsiveRule< SiteModeFacts, DeviceMode >[],
	/** `screenshot/device-mode.ts` `decideRouteMode`: one route's phone check under a reflow-only site. */
	route: [
		{ id: 'route-inherited', when: f => Boolean( f.inheritedFrom ), strategy: 'reflow-only', reason: 'same server HTML and external scripts covered by a rendered route check' },
		{ id: 'route-unavailable-alike', when: f => f.unavailableAlike !== undefined, strategy: 'reflow-only', reason: f => `no document in either identity: ${ f.unavailableAlike }` },
		{ id: 'route-check-failed', when: f => f.threw === true || Boolean( f.error ), strategy: 'dual', reason: f => `the phone check failed: ${ f.error }` },
		{ id: 'route-html-differs', when: f => f.serverHtml === 'different', strategy: 'dual', reason: 'the route serves different HTML to the desktop and phone identities' },
		{ id: 'route-html-unavailable', when: f => ! comparableHtml( f.serverHtml ), strategy: 'dual', reason: 'the route server HTML could not be compared' },
		{ id: 'route-structure-unavailable', when: f => ! f.structure, strategy: 'dual', reason: 'the rendered structure could not be compared' },
		{ id: 'route-body-classes', when: f => f.bodyClassChanges.length > 0, strategy: 'dual', reason: f => `the phone identity renders different body classes (${ f.bodyClassChanges.join( ' ' ) })` },
		{ id: 'route-runtime-styles', when: f => f.runtimeStylesDiffer, strategy: 'dual', reason: 'the phone profile has different runtime-injected style rules' },
		{ id: 'route-export-equivalent', when: f => f.structure!.differingPaths > 0 && f.renderedEquivalent === true, strategy: 'reflow-only', reason: 'the phone DOM differs only in runtime-injected nodes or other differences that export treats as equivalent' },
		{ id: 'route-dom-differs', when: f => f.structure!.differingPaths > 0, strategy: 'dual', reason: f => `the phone profile renders a different DOM (${ f.structure!.differingPaths } differing element paths${ f.structure!.firstDifference ? `; first: ${ f.structure!.firstDifference }` : '' })` },
		{ id: 'route-same-dom', when: always, strategy: 'reflow-only', reason: f => `same HTML and the same ${ f.structure!.desktopElements }-element DOM at phone width` },
	] as ResponsiveRule< RouteModeFacts, DeviceMode >[],
	/** `retryRouteDeviceCheck`: a retry can only turn `dual` into `reflow-only`. */
	routeRetry: [
		{ id: 'retry-reflow-only', when: f => f.mode === 'reflow-only', strategy: 'accept', reason: 'the route reflows' },
		{ id: 'retry-identity-confirmed', when: f => f.identityConfirmed, strategy: 'accept', reason: 'the recheck already confirmed the phone identity renders its own body classes' },
		{ id: 'retry-exhausted', when: f => f.attempt >= f.attempts, strategy: 'accept', reason: 'every attempt kept the route dual' },
		{ id: 'retry-again', when: always, strategy: 'retry', reason: 'a dual or failed check retries once in fresh contexts' },
	] as ResponsiveRule< RouteRetryFacts, 'accept' | 'retry' >[],
	/** `checkRouteDeviceMode`: does a dual route look for the width its phone document ends at? */
	switchProbe: [
		{ id: 'switch-not-dual', when: f => f.mode !== 'dual', strategy: 'skip', reason: 'a reflow-only route has no phone document' },
		{ id: 'switch-html-differs', when: f => ! comparableHtml( f.serverHtml ), strategy: 'skip', reason: 'the identities are served different HTML, so width cannot select between them' },
		{ id: 'switch-no-boundaries', when: f => f.boundaries === 0, strategy: 'skip', reason: 'the source stylesheets declare no width boundary' },
		{ id: 'switch-probe', when: always, strategy: 'probe', reason: 'the same HTML renders differently per identity; find the width where the phone document stops' },
	] as ResponsiveRule< SwitchProbeFacts, 'skip' | 'probe' >[],
	/** `observeSwitchWidth`: the phone identity just above one boundary, nearest the phone first. */
	switchBoundary: [
		{ id: 'boundary-phone', when: f => f.rendered === 'phone', strategy: 'next-boundary', reason: 'the phone document still renders above this boundary' },
		{ id: 'boundary-desktop', when: f => f.rendered === 'desktop', strategy: 'switch', reason: 'the desktop document renders above this boundary' },
		{ id: 'boundary-middle', when: always, strategy: 'middle-document', reason: 'neither the phone nor the desktop document renders above this boundary: a middle layout starts' },
	] as ResponsiveRule< SwitchBoundaryFacts, 'next-boundary' | 'switch' | 'middle-document' >[],
	/** `observeSwitchWidth`: where a middle layout ends. */
	middleRange: [
		{ id: 'middle-ends-desktop', when: f => f.rendered === 'desktop', strategy: 'bounded', reason: 'the desktop document renders above this boundary' },
		{ id: 'middle-ends-changed', when: f => ! f.sameAsMiddle, strategy: 'bounded', reason: 'the phone identity stops rendering the middle layout above this boundary' },
		{ id: 'middle-continues', when: always, strategy: 'extend', reason: 'the middle layout still renders above this boundary' },
	] as ResponsiveRule< MiddleRangeFacts, 'bounded' | 'extend' >[],
	/** `screenshot/route-plan.ts` `planRouteProfiles`: is the middle layout captured? */
	middleCapture: [
		{ id: 'middle-capture-not-dual', when: f => f.mode !== 'dual', strategy: 'none', reason: 'only a dual route has a middle layout' },
		{ id: 'middle-capture-unbounded', when: f => f.sampleWidth === undefined, strategy: 'none', reason: 'no bounded middle range to sample' },
		{ id: 'middle-capture-no-pair', when: f => ! f.desktopProfile || ! f.mobileProfile, strategy: 'none', reason: 'the route captures no desktop and phone pair' },
		{ id: 'middle-capture', when: always, strategy: 'middle-document', reason: 'one desktop-identity viewport inside the range is captured as the middle profile' },
	] as ResponsiveRule< MiddleCaptureFacts, 'none' | 'middle-document' >[],
	/** `baseline-steps.ts`: resize-driven class state precedes geometry on desktop only. */
	fluidLearning: [
		{ id: 'learn-skip', when: f => ! f.capturingHtml || ! f.enabled || ! f.profileEnabled, strategy: 'skip', reason: 'learning requires a new document capture with fluid learning enabled' },
		{ id: 'learn-classes-and-geometry', when: f => f.desktop, strategy: 'classes-and-geometry', reason: 'learn desktop geometry after projecting resize-driven class states' },
		{ id: 'learn-geometry', when: always, strategy: 'geometry', reason: 'learn this profile’s geometry without a viewport class sweep' },
	] as ResponsiveRule< FluidLearningFacts, 'skip' | 'classes-and-geometry' | 'geometry' >[],
	/** `servedWidthRange`: which widths a captured document's fluid sweep learns from. */
	fluidSweep: [
		{ id: 'sweep-reflow', when: f => f.mode === 'reflow-only', strategy: 'full-ladder', reason: 'a reflow-only route uses the full width ladder' },
		{ id: 'sweep-no-switch', when: f => f.switchWidth === undefined, strategy: 'full-ladder', reason: 'no observed switch: the document is served at every width' },
		{ id: 'sweep-phone', when: f => f.profile === 'mobile', strategy: 'phone-band', reason: 'the phone document is served at or below the switch width' },
		{ id: 'sweep-middle', when: f => f.profile === 'middle' && f.middleLayout?.maxWidth !== undefined && f.middleLayout.minWidth <= f.middleLayout.maxWidth, strategy: 'middle-band', reason: 'the middle document is served across its bounded range' },
		{ id: 'sweep-full', when: always, strategy: 'full-ladder', reason: 'an export collapse can ship the desktop document at every width' },
	] as ResponsiveRule< FluidSweepFacts, FluidSweepStrategy >[],
	/** `learnAndApplyFluidGeometry`: explicit widths are sampled as given. */
	fluidLadder: [
		{ id: 'ladder-explicit', when: f => f.explicitWidths, strategy: 'explicit', reason: 'sample the caller’s widths as given' },
		{ id: 'ladder-adaptive', when: always, strategy: 'adaptive', reason: 'sample coarse widths within the served band and refine on evidence' },
	] as ResponsiveRule< FluidLadderFacts, 'explicit' | 'adaptive' >[],
	/** `capture-export-collection.ts`: which observation sets the export switch width. */
	switchWidth: [
		{ id: 'width-device-selection', when: f => f.selection === 'device', strategy: 'device-selection', reason: 'the source selects documents by device identity, not width' },
		{ id: 'width-observed-selection', when: f => f.selection === 'width', strategy: 'observed-selection', reason: 'the adapter declares an observed width transition' },
		{ id: 'width-probed-switch', when: f => f.probedSwitch, strategy: 'probed-switch', reason: 'the phone check observed the stylesheet boundary where the phone document ends' },
		{ id: 'width-phone-document', when: f => f.dualDifferentHtml, strategy: 'phone-document', reason: 'the phone identity is served its own HTML; it switches at the phone document width' },
		{ id: 'width-canvas-floor', when: f => f.canvasFloor, strategy: 'canvas-floor', reason: 'the fluid sweep measured a canvas floor' },
		{ id: 'width-phone-responsive', when: always, strategy: 'phone-responsive', reason: 'the phone capture and stylesheet boundaries decide' },
	] as ResponsiveRule< SwitchWidthFacts, SwitchWidthStrategy >[],
	/** `capture-export-collection.ts`: does the route ship its middle layout? */
	middleExport: [
		{ id: 'middle-export-none', when: f => ! f.layout, strategy: 'none', reason: 'the source renders no middle layout' },
		{ id: 'middle-export-ship', when: f => f.layout!.maxWidth !== undefined && ! f.deviceSelected && f.mobileCaptured && f.documentCaptured, strategy: 'middle-document', reason: 'the bounded middle layout ships as its own width range' },
		{
			id: 'middle-export-uncaptured', when: always, strategy: 'desktop-document', code: 'responsive_layout_uncaptured',
			reason: f => `source renders a third layout, neither the phone nor the desktop document, from ${ f.layout!.minWidth }px${ f.layout!.maxWidth === undefined ? '' : ` to ${ f.layout!.maxWidth }px` }; the copy serves the desktop document there`,
		},
	] as ResponsiveRule< MiddleExportFacts, 'none' | 'middle-document' | 'desktop-document' >[],
	/** `assembleResponsiveCapture`: which pair renders, from which analysis. */
	assembly: [
		{ id: 'assembly-desktop-only', when: f => ! f.mobileCaptured, strategy: 'desktop-only', reason: 'no phone document was captured' },
		{ id: 'assembly-incomplete', when: f => f.incompleteDevice !== undefined, strategy: 'substantive-document', reason: 'one captured document is a shell; only the substantive document ships' },
		{ id: 'assembly-binding-gate', when: f => f.sourceGate !== undefined, strategy: 'binding-gate-dual', reason: f => dualReason( f.sourceGate ) },
		{ id: 'assembly-middle-collapse', when: f => f.middleRanges > 0 && f.rangesReconcile, strategy: 'width-range-collapse', reason: 'the source selects a middle layout by width and every layout reconciles; one document ships' },
		{ id: 'assembly-middle', when: f => f.middleRanges > 0, strategy: 'middle-document', reason: 'the source selects a middle layout by width; the portable pair renders every document' },
		{ id: 'assembly-source-dual', when: f => f.sourceDual, strategy: 'structural-dual', reason: 'the source pair keeps two documents; the portable pair is analyzed again and rendered' },
		{ id: 'assembly-raw-collapse', when: always, strategy: 'raw-collapse', reason: 'the source pair collapses; it renders from its own analysis before portable normalization' },
	] as ResponsiveRule< AssemblyFacts, AssemblyStrategy >[],
	/** `resolveResponsivePair`: one analysis of a pair. */
	pair: [
		{ id: 'pair-binding-gate', when: f => f.gate !== undefined, strategy: 'structural-dual', reason: f => dualReason( f.gate ) },
		{ id: 'pair-missing-body', when: f => f.missingBody, strategy: 'missing-body', reason: MISSING_BODY_REASON },
		{ id: 'pair-native-effects', when: f => f.nativeEffects, strategy: 'structural-dual', reason: 'Native view timelines retain profile-scoped target and subject identities.' },
		{ id: 'pair-root-state', when: f => f.rootStateInteractions, strategy: 'structural-dual', reason: 'Profile-specific root classes with ancestor-state interactions retain native document roots.' },
		{ id: 'pair-native-cascade', when: f => f.nativeInlineCascade, strategy: 'structural-dual', reason: 'Normal inline state conflicts with authored important CSS; both variants retain their native cascade without priority promotion.' },
		{ id: 'pair-equivalent', when: f => f.equivalent, strategy: 'raw-collapse', reason: 'mobile document is structurally equivalent to desktop once capture-infrastructure attributes are normalized; shipped one document' },
		{
			id: 'pair-identity-subset', when: f => f.reconciled !== undefined, strategy: 'identity-subset',
			reason: ( { reconciled: merge } ) => `mobile document reconciles with desktop by ${ merge!.identityBasis === 'ids' ? 'element identity' : 'node correspondence (text and media identity)' } (${ merge!.matchedNodes } matched nodes; ${ merge!.mobileOnlyElements } mobile-only, ${ merge!.desktopOnlyElements } desktop-only elements${
				merge!.divergedComponents > 0 ? `, ${ merge!.divergedComponents } re-parented component${ merge!.divergedComponents === 1 ? '' : 's' } shipped per viewport` : ''
			}); shipped one document`,
		},
		{ id: 'pair-structural-dual', when: always, strategy: 'structural-dual', reason: dualReason( undefined ) },
	] as ResponsiveRule< PairFacts, PairStrategy >[],
	/** `assembleResponsiveHtml`: how an analyzed pair renders. Middle ranges reaching this stage did not reconcile, so they never collapse here. */
	render: [
		{ id: 'render-missing-body', when: f => f.missingBody, strategy: 'desktop-only', reason: MISSING_BODY_REASON },
		{ id: 'render-raw-collapse', when: f => f.middleRanges === 0 && f.gate === undefined && ! f.dual && ! f.reconciled, strategy: 'raw-collapse', reason: f => f.pairReason },
		{ id: 'render-identity-subset', when: f => f.middleRanges === 0 && f.gate === undefined && f.reconciled, strategy: 'identity-subset', reason: f => f.pairReason },
		{
			id: 'render-middle-document', when: f => f.middleDocuments > 0, strategy: 'middle-document',
			reason: f => `the source selects ${ 2 + f.middleDocuments } layouts by width${ f.gate ? ` and a phone-only body class gates desktop CSS (body:not(.${ f.gate }))` : '' }; every layout shipped and is selected at the source's own boundaries`,
		},
		{ id: 'render-structural-dual', when: always, strategy: 'structural-dual', reason: f => dualReason( f.gate ) },
	] as ResponsiveRule< RenderFacts, RenderStrategy >[],
} as const;

export type ResponsiveStage = keyof typeof RESPONSIVE_DECISION_TABLE;
type StageRules< S extends ResponsiveStage > = ( typeof RESPONSIVE_DECISION_TABLE )[ S ];
export type ResponsiveFacts< S extends ResponsiveStage > = StageRules< S > extends ReadonlyArray< ResponsiveRule< infer F, string > > ? F : never;
export type ResponsiveStrategyOf< S extends ResponsiveStage > = StageRules< S >[ number ][ 'strategy' ];

/** Evaluate an ordered rule list; the last row of every list matches unconditionally. */
function decideResponsive< Facts, Strategy extends string >( rules: readonly ResponsiveRule< Facts, Strategy >[], facts: Facts ): ResponsiveDecision< Strategy > {
	const rule = rules.find( row => row.when( facts ) );
	// failure-class: programmer
	if ( ! rule ) throw new Error( 'responsive decision table has no default row' );
	return {
		rule: rule.id,
		strategy: rule.strategy,
		reason: typeof rule.reason === 'function' ? rule.reason( facts ) : rule.reason,
		...( rule.code ? { code: rule.code } : {} ),
	};
}

/** The public decision function: one stage of `RESPONSIVE_DECISION_TABLE` over its facts. */
export function decideResponsiveStrategy< S extends ResponsiveStage >( stage: S, facts: ResponsiveFacts< S > ): ResponsiveDecision< ResponsiveStrategyOf< S > > {
	return decideResponsive( RESPONSIVE_DECISION_TABLE[ stage ] as unknown as readonly ResponsiveRule< ResponsiveFacts< S >, ResponsiveStrategyOf< S > >[], facts );
}
