import { expect, it } from 'vitest';
import { decideResponsiveStrategy, RESPONSIVE_DECISION_TABLE, type ResponsiveFacts, type ResponsiveStage, type ResponsiveStrategyOf } from './decisions.js';

// Exercise the public decision function, not the predicates. Overlapping
// facts in the earlier rows (e.g. both width signals) protect precedence.
function row< S extends ResponsiveStage >( stage: S, facts: ResponsiveFacts< S >, rule: string, strategy: ResponsiveStrategyOf< S >, reason: string, code?: 'responsive_layout_uncaptured' ) {
	return { stage, rule, check: () => expect( decideResponsiveStrategy( stage, facts ) ).toEqual( { rule, strategy, reason, ...( code ? { code } : {} ) } ) };
}

const structure = { desktopElements: 7, phoneElements: 8, differingPaths: 1, firstDifference: 'body > p' };
const route = { serverHtml: 'identical' as const, structure, bodyClassChanges: [], runtimeStylesDiffer: false };
const retry = { mode: 'dual' as const, identityConfirmed: false, attempt: 1, attempts: 2 };
const probe = { mode: 'dual' as const, serverHtml: 'identical' as const, boundaries: 2 };
const capture = { mode: 'dual' as const, sampleWidth: 1024, desktopProfile: true, mobileProfile: true };
const learn = { capturingHtml: true, enabled: true, profileEnabled: true, desktop: true };
const middleLayout = { minWidth: 768, maxWidth: 1100 };
const width = { probedSwitch: false, dualDifferentHtml: false, canvasFloor: false };
const middleExport = { layout: middleLayout, deviceSelected: false, mobileCaptured: true, documentCaptured: true };
const assembly = { mobileCaptured: true, sourceDual: false, middleRanges: 0, rangesReconcile: false };
const pair = { missingBody: false, nativeEffects: false, rootStateInteractions: false, nativeInlineCascade: false, equivalent: false };
const render = { missingBody: false, middleRanges: 0, middleDocuments: 0, dual: false, reconciled: false, pairReason: 'analysis reason' };
const gateReason = 'a phone-only body class gates desktop CSS (body:not(.phone)); both variants shipped';
const missingBody = 'a captured document is missing its body, so assembly shipped the desktop document alone';
const structuralDual = 'mobile document differs structurally from desktop; both variants shipped';

const rows = [
	row( 'site', { requested: 'dual', deviceDocuments: 'tablet' }, 'site-dual-requested', 'dual', 'dual capture was requested' ),
	row( 'site', { requested: 'reflow-only', deviceDocuments: 'tablet', probeError: 'timeout' }, 'site-reflow-requested', 'reflow-only', 'reflow-only capture was requested; routes are not checked' ),
	row( 'site', { requested: 'auto', deviceDocuments: 'tablet', probeError: 'timeout' }, 'site-device-documents', 'dual', 'the adapter declares per-device documents (tablet)' ),
	row( 'site', { requested: 'auto', probeError: 'timeout', serverHtml: 'different' }, 'site-probe-failed', 'dual', 'the entrypoint probe failed: timeout' ),
	row( 'site', { requested: 'auto', serverHtml: 'different' }, 'site-html-differs', 'dual', 'the entrypoint serves different HTML to the desktop and phone identities' ),
	row( 'site', { requested: 'auto', serverHtml: 'unavailable' }, 'site-html-unavailable', 'dual', 'the entrypoint server HTML could not be compared' ),
	row( 'site', { requested: 'auto', serverHtml: 'identical-after-normalization' }, 'site-reflow-only', 'reflow-only', 'the entrypoint serves the same HTML to the desktop and phone identities; each route is captured at desktop only unless its phone check finds a different document' ),
	row( 'route', { ...route, inheritedFrom: 'https://example.com/' }, 'route-inherited', 'reflow-only', 'same server HTML and external scripts covered by a rendered route check' ),
	row( 'route', { ...route, unavailableAlike: '404' }, 'route-unavailable-alike', 'reflow-only', 'no document in either identity: 404' ),
	row( 'route', { ...route, error: 'timeout' }, 'route-check-failed', 'dual', 'the phone check failed: timeout' ),
	row( 'route', { ...route, serverHtml: 'different', renderedEquivalent: true }, 'route-html-differs', 'dual', 'the route serves different HTML to the desktop and phone identities' ),
	row( 'route', { ...route, serverHtml: undefined }, 'route-html-unavailable', 'dual', 'the route server HTML could not be compared' ),
	row( 'route', { ...route, structure: undefined }, 'route-structure-unavailable', 'dual', 'the rendered structure could not be compared' ),
	row( 'route', { ...route, bodyClassChanges: [ '-desktop', '+phone' ], runtimeStylesDiffer: true }, 'route-body-classes', 'dual', 'the phone identity renders different body classes (-desktop +phone)' ),
	row( 'route', { ...route, runtimeStylesDiffer: true, renderedEquivalent: true }, 'route-runtime-styles', 'dual', 'the phone profile has different runtime-injected style rules' ),
	row( 'route', { ...route, renderedEquivalent: true }, 'route-export-equivalent', 'reflow-only', 'the phone DOM differs only in runtime-injected nodes or other differences that export treats as equivalent' ),
	row( 'route', route, 'route-dom-differs', 'dual', 'the phone profile renders a different DOM (1 differing element paths; first: body > p)' ),
	row( 'route', { ...route, structure: { ...structure, differingPaths: 0, headDifferingPaths: 1 } }, 'route-same-dom', 'reflow-only', 'same HTML and the same 7-element DOM at phone width' ),
	row( 'routeRetry', { ...retry, mode: 'reflow-only', identityConfirmed: true, attempt: 2 }, 'retry-reflow-only', 'accept', 'the route reflows' ),
	row( 'routeRetry', { ...retry, identityConfirmed: true }, 'retry-identity-confirmed', 'accept', 'the recheck already confirmed the phone identity renders its own body classes' ),
	row( 'routeRetry', { ...retry, attempt: 2 }, 'retry-exhausted', 'accept', 'every attempt kept the route dual' ),
	row( 'routeRetry', retry, 'retry-again', 'retry', 'a dual or failed check retries once in fresh contexts' ),
	row( 'switchProbe', { ...probe, mode: 'reflow-only' }, 'switch-not-dual', 'skip', 'a reflow-only route has no phone document' ),
	row( 'switchProbe', { ...probe, serverHtml: 'different' }, 'switch-html-differs', 'skip', 'the identities are served different HTML, so width cannot select between them' ),
	row( 'switchProbe', { ...probe, boundaries: 0 }, 'switch-no-boundaries', 'skip', 'the source stylesheets declare no width boundary' ),
	row( 'switchProbe', probe, 'switch-probe', 'probe', 'the same HTML renders differently per identity; find the width where the phone document stops' ),
	row( 'switchBoundary', { rendered: 'phone' }, 'boundary-phone', 'next-boundary', 'the phone document still renders above this boundary' ),
	row( 'switchBoundary', { rendered: 'desktop' }, 'boundary-desktop', 'switch', 'the desktop document renders above this boundary' ),
	row( 'switchBoundary', { rendered: 'other' }, 'boundary-middle', 'middle-document', 'neither the phone nor the desktop document renders above this boundary: a middle layout starts' ),
	row( 'middleRange', { rendered: 'desktop', sameAsMiddle: false }, 'middle-ends-desktop', 'bounded', 'the desktop document renders above this boundary' ),
	row( 'middleRange', { rendered: 'other', sameAsMiddle: false }, 'middle-ends-changed', 'bounded', 'the phone identity stops rendering the middle layout above this boundary' ),
	row( 'middleRange', { rendered: 'other', sameAsMiddle: true }, 'middle-continues', 'extend', 'the middle layout still renders above this boundary' ),
	row( 'middleCapture', { ...capture, mode: 'reflow-only' }, 'middle-capture-not-dual', 'none', 'only a dual route has a middle layout' ),
	row( 'middleCapture', { ...capture, sampleWidth: undefined }, 'middle-capture-unbounded', 'none', 'no bounded middle range to sample' ),
	row( 'middleCapture', { ...capture, mobileProfile: false }, 'middle-capture-no-pair', 'none', 'the route captures no desktop and phone pair' ),
	row( 'middleCapture', capture, 'middle-capture', 'middle-document', 'one desktop-identity viewport inside the range is captured as the middle profile' ),
	row( 'fluidLearning', { ...learn, profileEnabled: false }, 'learn-skip', 'skip', 'learning requires a new document capture with fluid learning enabled' ),
	row( 'fluidLearning', learn, 'learn-classes-and-geometry', 'classes-and-geometry', 'learn desktop geometry after projecting resize-driven class states' ),
	row( 'fluidLearning', { ...learn, desktop: false }, 'learn-geometry', 'geometry', 'learn this profile’s geometry without a viewport class sweep' ),
	row( 'fluidSweep', { mode: 'reflow-only', profile: 'mobile', switchWidth: 767 }, 'sweep-reflow', 'full-ladder', 'a reflow-only route uses the full width ladder' ),
	row( 'fluidSweep', { profile: 'mobile' }, 'sweep-no-switch', 'full-ladder', 'no observed switch: the document is served at every width' ),
	row( 'fluidSweep', { profile: 'mobile', switchWidth: 767 }, 'sweep-phone', 'phone-band', 'the phone document is served at or below the switch width' ),
	row( 'fluidSweep', { profile: 'middle', switchWidth: 767, middleLayout }, 'sweep-middle', 'middle-band', 'the middle document is served across its bounded range' ),
	row( 'fluidSweep', { profile: 'desktop', switchWidth: 767, middleLayout }, 'sweep-full', 'full-ladder', 'an export collapse can ship the desktop document at every width' ),
	row( 'fluidLadder', { explicitWidths: true }, 'ladder-explicit', 'explicit', 'sample the caller’s widths as given' ),
	row( 'fluidLadder', { explicitWidths: false }, 'ladder-adaptive', 'adaptive', 'sample coarse widths within the served band and refine on evidence' ),
	row( 'switchWidth', { ...width, selection: 'device', probedSwitch: true }, 'width-device-selection', 'device-selection', 'the source selects documents by device identity, not width' ),
	row( 'switchWidth', { ...width, selection: 'width', probedSwitch: true, canvasFloor: true }, 'width-observed-selection', 'observed-selection', 'the adapter declares an observed width transition' ),
	row( 'switchWidth', { ...width, probedSwitch: true, dualDifferentHtml: true }, 'width-probed-switch', 'probed-switch', 'the phone check observed the stylesheet boundary where the phone document ends' ),
	row( 'switchWidth', { ...width, dualDifferentHtml: true, canvasFloor: true }, 'width-phone-document', 'phone-document', 'the phone identity is served its own HTML; it switches at the phone document width' ),
	row( 'switchWidth', { ...width, canvasFloor: true }, 'width-canvas-floor', 'canvas-floor', 'the fluid sweep measured a canvas floor' ),
	row( 'switchWidth', width, 'width-phone-responsive', 'phone-responsive', 'the phone capture and stylesheet boundaries decide' ),
	row( 'middleExport', { ...middleExport, layout: undefined }, 'middle-export-none', 'none', 'the source renders no middle layout' ),
	row( 'middleExport', middleExport, 'middle-export-ship', 'middle-document', 'the bounded middle layout ships as its own width range' ),
	row( 'middleExport', { ...middleExport, documentCaptured: false }, 'middle-export-uncaptured', 'desktop-document', 'source renders a third layout, neither the phone nor the desktop document, from 768px to 1100px; the copy serves the desktop document there', 'responsive_layout_uncaptured' ),
	row( 'assembly', { ...assembly, mobileCaptured: false }, 'assembly-desktop-only', 'desktop-only', 'no phone document was captured' ),
	row( 'assembly', { ...assembly, incompleteDevice: 'mobile', sourceGate: 'phone' }, 'assembly-incomplete', 'substantive-document', 'one captured document is a shell; only the substantive document ships' ),
	row( 'assembly', { ...assembly, sourceGate: 'phone', middleRanges: 1, rangesReconcile: true }, 'assembly-binding-gate', 'binding-gate-dual', gateReason ),
	row( 'assembly', { ...assembly, sourceDual: true, middleRanges: 1, rangesReconcile: true }, 'assembly-middle-collapse', 'width-range-collapse', 'the source selects a middle layout by width and every layout reconciles; one document ships' ),
	row( 'assembly', { ...assembly, sourceDual: true, middleRanges: 1 }, 'assembly-middle', 'middle-document', 'the source selects a middle layout by width; the portable pair renders every document' ),
	row( 'assembly', { ...assembly, sourceDual: true }, 'assembly-source-dual', 'structural-dual', 'the source pair keeps two documents; the portable pair is analyzed again and rendered' ),
	row( 'assembly', assembly, 'assembly-raw-collapse', 'raw-collapse', 'the source pair collapses; it renders from its own analysis before portable normalization' ),
	row( 'pair', { ...pair, gate: 'phone', missingBody: true }, 'pair-binding-gate', 'structural-dual', gateReason ),
	row( 'pair', { ...pair, missingBody: true, nativeEffects: true }, 'pair-missing-body', 'missing-body', missingBody ),
	row( 'pair', { ...pair, nativeEffects: true, rootStateInteractions: true }, 'pair-native-effects', 'structural-dual', 'Native view timelines retain profile-scoped target and subject identities.' ),
	row( 'pair', { ...pair, rootStateInteractions: true, nativeInlineCascade: true }, 'pair-root-state', 'structural-dual', 'Profile-specific root classes with ancestor-state interactions retain native document roots.' ),
	row( 'pair', { ...pair, nativeInlineCascade: true, equivalent: true }, 'pair-native-cascade', 'structural-dual', 'Normal inline state conflicts with authored important CSS; both variants retain their native cascade without priority promotion.' ),
	row( 'pair', { ...pair, equivalent: true }, 'pair-equivalent', 'raw-collapse', 'mobile document is structurally equivalent to desktop once capture-infrastructure attributes are normalized; shipped one document' ),
	row( 'pair', { ...pair, reconciled: { identityBasis: 'ids', matchedNodes: 4, mobileOnlyElements: 2, desktopOnlyElements: 3, divergedComponents: 1 } }, 'pair-identity-subset', 'identity-subset', 'mobile document reconciles with desktop by element identity (4 matched nodes; 2 mobile-only, 3 desktop-only elements, 1 re-parented component shipped per viewport); shipped one document' ),
	row( 'pair', pair, 'pair-structural-dual', 'structural-dual', structuralDual ),
	row( 'render', { ...render, missingBody: true, gate: 'phone', middleRanges: 1, middleDocuments: 1 }, 'render-missing-body', 'desktop-only', missingBody ),
	row( 'render', render, 'render-raw-collapse', 'raw-collapse', 'analysis reason' ),
	row( 'render', { ...render, reconciled: true }, 'render-identity-subset', 'identity-subset', 'analysis reason' ),
	row( 'render', { ...render, middleRanges: 1, middleDocuments: 1, reconciled: true, gate: 'phone' }, 'render-middle-document', 'middle-document', "the source selects 3 layouts by width and a phone-only body class gates desktop CSS (body:not(.phone)); every layout shipped and is selected at the source's own boundaries" ),
	row( 'render', { ...render, middleRanges: 1 }, 'render-structural-dual', 'structural-dual', structuralDual ),
];

it( 'has exactly one case for every responsive decision rule', () => {
	expect( rows.map( ( { stage, rule } ) => `${ stage }/${ rule }` ).sort() ).toEqual(
		Object.entries( RESPONSIVE_DECISION_TABLE ).flatMap( ( [ stage, rules ] ) => rules.map( ( { id } ) => `${ stage }/${ id }` ) ).sort(),
	);
} );

it.each( rows )( '$stage: $rule', ( { check } ) => check() );
