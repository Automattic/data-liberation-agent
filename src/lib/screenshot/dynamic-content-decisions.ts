// src/lib/screenshot/dynamic-content-decisions.ts
//
// Node-side decisions for disclosure hydration. The in-page collectors in
// dynamic-content-facts.ts drive the live document and return plain facts;
// every selection, threshold, comparison, ranking and aggregation over those
// facts lives here, where a fixture test covers it without a browser. A
// decision that feeds a later in-page mutation runs between two evaluates.
//
import type { CapturedDialogInteraction } from './interaction-capture.js';

/** Raw, plain-object record returned across the `page.evaluate` boundary — see
 *  `hydrateDisclosureContent` for how this is folded into a `CapturedDialogInteraction`. */
export interface RawDisclosureRecord {
  status: 'captured' | 'no-dialog' | 'click-failed';
  trigger: { selector: string; tag: string; id?: string; label?: string };
  target: { selector: string; tag: string; id?: string };
  html?: string;
  error?: string;
}

export type DisclosureDescriptor = RawDisclosureRecord['target'];
export type TriggerDescriptor = RawDisclosureRecord['trigger'];

export const MAX_DISCLOSURE_HTML_BYTES = 512 * 1024;

// ---------------------------------------------------------------------------
// ARIA disclosure candidates
// ---------------------------------------------------------------------------

/** One discovered disclosure candidate, as read at discovery time. */
export interface DisclosureCandidateFact {
  /** A visible "show more" / "read more" toggle recorded by snapshot. */
  snapshot: boolean;
  /** An unassociated control whose panel only mounts on activation. */
  mounted: boolean;
  /** Whether the candidate's target already holds text or media. */
  hasContent: boolean;
}

/**
 * Pick the candidates one pass probes, in probe order: panels to hydrate
 * (lazy mounts and empty targets) within the hydration budget, then expand
 * toggles within the toggle budget. Returns indexes into `found`.
 */
export function selectDisclosureCandidates(
  found: DisclosureCandidateFact[],
  budget: { limit: number; hydrated: number; toggleLimit: number; togglesDone: number },
): number[] {
  const indexed = found.map((fact, index) => ({ fact, index }));
  return [
    ...indexed.filter(({ fact }) => !fact.snapshot && (fact.mounted || !fact.hasContent)).slice(0, budget.limit - budget.hydrated),
    ...indexed.filter(({ fact }) => fact.snapshot).slice(0, budget.toggleLimit - budget.togglesDone),
  ].map(({ index }) => index);
}

// ---------------------------------------------------------------------------
// Exclusive groups
// ---------------------------------------------------------------------------

/** Mounted-panel groups (siblings under one grandparent) worth an exclusivity proof. */
export function mountedGroupsToProbe(sizes: number[]): number[] {
  return sizes.flatMap((size, index) => (size < 2 ? [] : [index]));
}

/** Open-first, open-second observation of one group of disclosures. */
export interface ExclusivityFact {
  /** The first trigger opened (and, where checked, the route held). */
  firstOpened: boolean;
  /** The route was unchanged after the second activation. */
  routeStable: boolean;
  /** The second trigger reported itself expanded. */
  secondOpened: boolean;
  /** The first trigger reported itself collapsed after the second opened. */
  firstClosed: boolean;
}

/** A group is exclusive when opening its second item closed the first. */
export function exclusiveGroup(fact: ExclusivityFact): boolean {
  return fact.firstOpened && fact.routeStable && fact.secondOpened && fact.firstClosed;
}

// ---------------------------------------------------------------------------
// Populated disclosures
// ---------------------------------------------------------------------------

/** A populated region and whether it is concealed at rest. */
export interface PopulatedPairFact {
  clipped: boolean;
  /** Other pairs whose trigger sits in this trigger's disclosure cluster; null without a cluster. */
  peers: number[] | null;
}

/**
 * Populated disclosures to prove: a concealed panel, or any panel whose
 * cluster holds another concealed panel. Bounded by the remaining budget.
 */
export function eligiblePopulatedDisclosures(pairs: PopulatedPairFact[], budget: number): number[] {
  return pairs
    .flatMap((pair, index) => (pair.clipped || (pair.peers?.some((peer) => pairs[peer]?.clipped) ?? false) ? [index] : []))
    .slice(0, budget);
}

/** Concealment-relevant computed state of one node between panel and trigger. */
export interface ClipStateFact {
  display: string;
  opacity: string;
  heightZero: boolean;
  className: string;
  inlineDisplay: string;
  inlineOpacity: string;
}

export interface PopulatedProbeFact {
  outcome: 'click-threw' | 'not-revealed' | 'close-threw' | 'settled';
  trigger?: TriggerDescriptor;
  target?: DisclosureDescriptor;
  routeStable?: boolean;
  /** The panel's concealment flipped with the first activation. */
  revealed?: boolean;
  /** The second activation restored the resting expansion, concealment and text. */
  reversed?: boolean;
  /** The trigger's resting `aria-expanded`. */
  expanded: boolean;
  controls: string;
  text: string | null;
  /** Clip states before and after the first activation. */
  first?: ClipStateFact[];
  second?: ClipStateFact[];
}

export type PopulatedVerdict = { observed: true } | { observed: false; record?: RawDisclosureRecord };

/** Whether one populated disclosure proved reversible concealment. */
export function populatedVerdict(fact: PopulatedProbeFact): PopulatedVerdict {
  const failed = (error: string): PopulatedVerdict => ({
    observed: false,
    record: { status: 'no-dialog', trigger: fact.trigger!, target: fact.target!, error },
  });
  if (fact.outcome === 'click-threw' || fact.outcome === 'close-threw') return { observed: false };
  if (fact.outcome === 'not-revealed') return failed('Populated disclosure did not reveal.');
  if (!fact.routeStable || !fact.revealed || !fact.reversed) return failed('Populated disclosure concealment did not reverse.');
  return { observed: true };
}

/** One node's normalization onto the local hidden contract; `''` removes the inline property. */
export interface NormalizationStep {
  display?: string;
  opacity?: string;
  reveal?: { remove: string[]; add: string[] };
}

/**
 * Concealment that the open/close proof showed reversing, per concealment
 * node (panel first): an inline display/opacity reset, or for zero height the
 * open class tokens plus auto height. Anything else is left alone.
 */
export function normalizationPlan(fact: PopulatedProbeFact): Array<NormalizationStep | null> {
  const closedClips = (fact.expanded ? fact.second : fact.first) ?? [];
  const openClips = (fact.expanded ? fact.first : fact.second) ?? [];
  return closedClips.map((closed, index) => {
    const opened = openClips[index];
    if (!opened) return null;
    const step: NormalizationStep = {};
    if (closed.display === 'none' && opened.display !== 'none') step.display = opened.inlineDisplay;
    if (closed.opacity === '0' && opened.opacity !== '0') step.opacity = opened.inlineOpacity;
    if (closed.heightZero && !opened.heightZero) {
      const closedTokens = closed.className.split(/\s+/).filter(Boolean);
      const openTokens = opened.className.split(/\s+/).filter(Boolean);
      step.reveal = {
        remove: closedTokens.filter((token) => !openTokens.includes(token)),
        add: openTokens.filter((token) => !closedTokens.includes(token)),
      };
    }
    return step;
  });
}

/** Prepared disclosures that were not kept and must be forced back to rest, in order. */
export function populatedToRest(facts: PopulatedProbeFact[], observed: number[]): number[] {
  return facts.flatMap((fact, index) =>
    observed.some((kept) => facts[kept]!.controls === fact.controls && facts[kept]!.text === fact.text) ? [] : [index]);
}

/**
 * The pair each multi-member cluster is proven with: a collapsed member
 * first, then any other. `clusters[i]` is the cluster of `observed[i]`.
 */
export function exclusiveClusterPairs(
  observed: number[],
  clusters: Array<number | null>,
  expanded: boolean[],
): Array<{ cluster: number; first: number; second: number }> {
  const grouped = new Map<number, number[]>();
  observed.forEach((entry, index) => {
    const cluster = clusters[index];
    if (cluster === null || cluster === undefined) return;
    grouped.set(cluster, [...(grouped.get(cluster) ?? []), entry]);
  });
  const pairs: Array<{ cluster: number; first: number; second: number }> = [];
  for (const [cluster, entries] of grouped) {
    if (entries.length < 2) continue;
    const first = entries.find((entry) => !expanded[entry]) ?? entries[0]!;
    const second = entries.find((entry) => entry !== first);
    if (second === undefined) continue;
    pairs.push({ cluster, first, second });
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// Non-ARIA click disclosures (#901)
// ---------------------------------------------------------------------------

/** Explicit hooks precede inherited pointer decoration; stable otherwise. */
export function orderRemainderControls(hooks: boolean[]): number[] {
  return hooks.map((_, index) => index).sort((a, b) => Number(hooks[b]) - Number(hooks[a]));
}

/** One remainder control after a shared activation window. */
export interface RemainderEntryFact {
  effect: boolean;
  native: boolean;
  hook: boolean;
  pointer: boolean;
}

export type RemainderVerdict = 'solo' | 'inert' | 'none';

/**
 * A global or unattributable effect sends every member to the solo proof; it
 * is never evidence of inertness. Otherwise a non-native, hooked or pointer
 * control with no local effect is inert.
 */
export function remainderVerdicts(window: { inconclusive: boolean; entries: RemainderEntryFact[] }): RemainderVerdict[] {
  return window.entries.map((entry) => {
    if (window.inconclusive) return 'solo';
    return !entry.effect && !entry.native && (entry.hook || entry.pointer) ? 'inert' : 'none';
  });
}

/** One member's activation in a click disclosure group. */
export interface ClickActivationFact {
  threw: boolean;
  mutated: boolean;
  componentMutated: boolean;
  browserEffect: boolean;
  navigationBlocked: boolean;
  geometryChanged: boolean;
  urlChanged: boolean;
  historyChanged: boolean;
  native: boolean;
  hook: boolean;
  pointer: boolean;
  routeChanged: boolean;
  concealedBefore: number;
  foreign: number;
  revealed: number;
  openedClipped: boolean;
  shapeMatches: boolean;
  retries: number;
}

export type ClickActivationVerdict =
  | { kind: 'inert' }
  | { kind: 'remainder' }
  | { kind: 'opened' }
  | { kind: 'failure'; reason: string };

/** Classify one activation, in the order the group proof requires. */
export function clickActivationVerdict(fact: ClickActivationFact, remainder: boolean): ClickActivationVerdict {
  const failure = (reason: string): ClickActivationVerdict => ({ kind: 'failure', reason });
  if (!fact.threw && !fact.mutated && !fact.browserEffect && !fact.navigationBlocked && !fact.geometryChanged
    && !fact.urlChanged && !fact.historyChanged && !fact.native && (fact.hook || fact.pointer)) return { kind: 'inert' };
  if (fact.threw) return failure('activation threw');
  if (fact.navigationBlocked || fact.routeChanged) return failure('activation navigated');
  // A remainder control with an effect is not an inert claim or a disclosure.
  if (remainder && !fact.concealedBefore) return { kind: 'remainder' };
  if (fact.foreign) return failure('activation changed content outside its own item');
  if (fact.revealed !== 1) return failure(fact.revealed ? 'activation revealed more than one region' : 'activation revealed nothing');
  if (fact.openedClipped) return failure('opening one item closed another');
  if (!fact.shapeMatches) return failure('activation changed more than presentation');
  return { kind: 'opened' };
}

/**
 * A periodic unrelated mutation (for example a clock) makes a remainder
 * window inconclusive, not inert: retry the restored control, at most twice.
 */
export function retryRemainderControl(fact: ClickActivationFact, restored: boolean): boolean {
  return fact.mutated && !fact.componentMutated && !fact.browserEffect && !fact.geometryChanged && restored && fact.retries < 2;
}

export interface PresentationFact { className: string | null; style: string | null }

/** Class tokens as a set: a runtime that re-adds a token moves it to the end. */
export function classTokens(value: string | null): string {
  return [...new Set((value ?? '').split(/\s+/).filter(Boolean))].sort().join(' ');
}

/** Style declarations without insignificant spacing or trailing semicolon. */
export function styleDeclarations(value: string | null): string {
  return (value ?? '').replace(/\s*([:;,])\s*/g, '$1').replace(/;$/, '').trim();
}

export interface PresentationSwap { index: number; name: 'class' | 'style'; open: string; closed: string }

export type ClickDisclosurePlan = { restyles: true } | { restyles: false; swaps: PresentationSwap[] };

/**
 * The open/closed attribute swaps a click disclosure item needs, from its
 * closed and open presentation (item first, then descendants). An item that
 * restyles itself is not representable.
 */
export function clickDisclosurePlan(closed: PresentationFact[], open: PresentationFact[]): ClickDisclosurePlan {
  if (classTokens(closed[0]!.className) !== classTokens(open[0]!.className) || styleDeclarations(closed[0]!.style) !== styleDeclarations(open[0]!.style)) {
    return { restyles: true };
  }
  const swaps: PresentationSwap[] = [];
  closed.forEach((before, index) => {
    if (index === 0) return;
    const after = open[index]!;
    if (classTokens(before.className) !== classTokens(after.className)) swaps.push({ index, name: 'class', open: after.className ?? '', closed: before.className ?? '' });
    if (styleDeclarations(before.style) !== styleDeclarations(after.style)) swaps.push({ index, name: 'style', open: after.style ?? '', closed: before.style ?? '' });
  });
  return { restyles: false, swaps };
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export function boundDisclosureHtml(html: string): { html: string; bytes: number; truncated: boolean } {
  const bytes = Buffer.byteLength(html);
  if (bytes <= MAX_DISCLOSURE_HTML_BYTES) return { html, bytes, truncated: false };
  return { html: Buffer.from(html).subarray(0, MAX_DISCLOSURE_HTML_BYTES).toString(), bytes, truncated: true };
}

/** Fold one raw record into the interaction-states shape (`kind: 'disclosure'`). */
export function disclosureInteraction(record: RawDisclosureRecord): CapturedDialogInteraction {
  const bounded = record.html !== undefined ? boundDisclosureHtml(record.html) : undefined;
  return {
    status: record.status,
    kind: 'disclosure',
    trigger: {
      selector: record.trigger.selector,
      tag: record.trigger.tag,
      ...(record.trigger.id ? { id: record.trigger.id } : {}),
      ariaHaspopup: '',
      ...(record.target.id ? { ariaControls: record.target.id } : {}),
      ...(record.trigger.label ? { label: record.trigger.label } : {}),
      dataBindings: {},
    },
    ...(bounded
      ? {
          dialog: {
            selector: record.target.selector,
            tag: record.target.tag,
            ...(record.target.id ? { id: record.target.id } : {}),
            role: 'region',
            ariaModal: false,
            html: bounded.html,
            htmlBytes: bounded.bytes,
            htmlTruncated: bounded.truncated,
          },
        }
      : {}),
    ...(record.error ? { error: record.error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Collapsed-content expansion (`expandCollapsedContent`)
// ---------------------------------------------------------------------------

/**
 * Labels of a control that injects more content ("load more", "view all")
 * rather than toggling a reversible first view.
 */
export const LOAD_MORE_LABELS = ['load more', 'show all', 'view all', 'see all', 'expand all'];

/** Length of the label prefixes a control fact carries: longer than any label. */
export const EXPAND_LABEL_PREFIX = 64;

/** One activation candidate for collapsed-content expansion, read just before it is considered. */
export interface ExpandControlFact {
  ref: number;
  /** Text content, whitespace collapsed, trimmed, lower-cased; first `EXPAND_LABEL_PREFIX` characters. */
  label: string;
  /** Text content, trimmed and lower-cased; first `EXPAND_LABEL_PREFIX` characters. */
  text: string;
  /** An authored chooser role (listbox, combobox, menu, menuitem, option). */
  chooserRole: boolean;
  hasPopup: boolean;
  /** Inside `nav` / `[role=navigation]`. */
  inNavigation: boolean;
  /** Inside page-level banner or contentinfo chrome. */
  inSiteChrome: boolean;
  /** The `aria-controls` target is in or holds navigation. */
  controlsNavigation: boolean;
  /** The `aria-controls` target is in page-level chrome. */
  controlsSiteChrome: boolean;
  /** The `aria-controls` target is, or holds, a dialog surface. */
  controlsDialog: boolean;
  /** A submit button or input that belongs to a form. */
  submitsForm: boolean;
  anchor: boolean;
  /** The authored `href`, or null without one. */
  href: string | null;
}

/** The panel an `aria-controls` points at, found as the nearest unique id match. */
export interface ExpandPanelFact {
  ref: number;
  panel: { role: string | null; hasContent: boolean } | null;
}

/**
 * Structural pre-filter: whether activating a control can stay inside this
 * document and away from popups, site chrome and form submission.
 */
export function expandControlSafe(fact: ExpandControlFact): boolean {
  if (fact.chooserRole || fact.hasPopup || fact.inNavigation || fact.inSiteChrome) return false;
  if (fact.controlsNavigation || fact.controlsSiteChrome || fact.controlsDialog || fact.submitsForm) return false;
  if (!fact.anchor || fact.href === null) return true;
  const href = fact.href.trim();
  return href === '#' || href.startsWith('#');
}

/** A "show more" / "read more" toggle: its opened form is a disclosure state. */
export function isExpandToggleLabel(label: string, toggleLabels: readonly string[]): boolean {
  return toggleLabels.some((toggle) => label === toggle || label.startsWith(toggle));
}

/** The controls whose panels are worth resolving: safe, and not first-view toggles. */
export function expandPanelCandidates(facts: ExpandControlFact[], toggleLabels: readonly string[]): number[] {
  return facts.filter((fact) => expandControlSafe(fact) && !isExpandToggleLabel(fact.label, toggleLabels)).map((fact) => fact.ref);
}

/**
 * Controls whose panel is an editorial region already carrying content. The
 * disclosure pass owns their open → observe → restore proof, so expansion
 * leaves them resting.
 */
export function populatedRestingControls(panels: ExpandPanelFact[]): Set<number> {
  return new Set(panels.filter(({ panel }) => panel?.role === 'region' && panel.hasContent).map(({ ref }) => ref));
}

/**
 * The index of the first control expansion activates, or -1. An ARIA
 * disclosure pass skips resting populated controls; a load-more pass needs a
 * load-more label on the control's trimmed text.
 */
export function nextExpandActivation(
  facts: ExpandControlFact[],
  { toggleLabels, resting = new Set<number>(), loadMoreLabels }: { toggleLabels: readonly string[]; resting?: ReadonlySet<number>; loadMoreLabels?: readonly string[] },
): number {
  return facts.findIndex((fact) => {
    if (!expandControlSafe(fact) || isExpandToggleLabel(fact.label, toggleLabels) || resting.has(fact.ref)) return false;
    if (!loadMoreLabels) return true;
    return Boolean(fact.text) && loadMoreLabels.some((label) => fact.text === label || fact.text.startsWith(label));
  });
}
