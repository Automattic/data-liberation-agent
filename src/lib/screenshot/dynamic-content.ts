/**
 * Disclosure hydration (`hydrateDisclosureContent`) as a sequence of in-page
 * collectors and Node decisions. `dynamic-content-facts.ts` holds
 * self-contained collectors that drive and read the live document (activations,
 * mutation observation, restores, write-backs) and keep live element references
 * on one in-page probe object passed back as a `JSHandle`. Each collector runs
 * as `probe.evaluate(collector, args)`, never with the handle nested in an
 * argument object: capture's probe realm (`browser-kit/probe-intrinsics.ts`)
 * resolves handles only at the top level. `dynamic-content-decisions.ts` owns
 * candidate selection, eligibility, verdicts, normalization and swap plans, and
 * record folding, covered by a browser-free fixture test. A decision that feeds
 * a later mutation runs in Node between two evaluates.
 *
 * Collapsed-content expansion (`expandCollapsedContent`) follows the same
 * split: one expansion probe (`createExpandProbe`) holds the registered
 * controls and the navigation guard, collectors read control and panel facts
 * and activate one control, and `dynamic-content-decisions.ts` decides safety,
 * toggle and load-more labels, which populated regions rest, and which control
 * is next; each pass re-reads its remaining controls after every activation.
 */
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { orElse } from '../failure-class.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { JSHandle, Page } from 'playwright';
import type { CapturedDialogInteraction } from './interaction-capture.js';
import {
  clickActivationVerdict,
  clickDisclosurePlan,
  disclosureInteraction,
  eligiblePopulatedDisclosures,
  exclusiveClusterPairs,
  exclusiveGroup,
  mountedGroupsToProbe,
  normalizationPlan,
  orderRemainderControls,
  populatedToRest,
  populatedVerdict,
  remainderVerdicts,
  retryRemainderControl,
  selectDisclosureCandidates,
  EXPAND_LABEL_PREFIX,
  LOAD_MORE_LABELS,
  expandControlSafe,
  expandPanelCandidates,
  nextExpandActivation,
  populatedRestingControls,
  type RawDisclosureRecord,
} from './dynamic-content-decisions.js';
import {
  applyClickDisclosures,
  applyPopulatedNormalization,
  applyRemainderVerdicts,
  clickBudgetExpired,
  collectClickCandidates,
  collectDisclosureCandidates,
  collectMountedGroups,
  collectPopulatedClusters,
  collectPopulatedDisclosures,
  createDisclosureProbe,
  finishClickGroup,
  finishRemainder,
  markInertControls,
  orderClickGroups,
  probeClickMember,
  probeDisclosureCandidates,
  probeExclusiveClusters,
  probeMountedGroups,
  probePopulatedDisclosures,
  probeRemainderWindow,
  releaseClickNavigation,
  retryClickMember,
  settleClickMember,
  startClickGroup,
  writeBackMountedPanels,
  activateExpandControl,
  createExpandProbe,
  finishExpand,
  primeCollapsedImages,
  readExpandControls,
  readExpandPanels,
  registerExpandControls,
  type DisclosureProbe,
  type ExpandProbe,
} from './dynamic-content-facts.js';

// ---------------------------------------------------------------------------
// Dynamic / JS-app content handling for the capture phase.
//
// Some pages render their BODY from a third-party JS app AFTER load (reviews
// widgets like Loox/Yotpo, FAQ/help widgets, etc.). If we snapshot before they
// populate, the captured HTML is an empty placeholder — the carry then renders a
// blank body (see DISCOVERIES 2026-06-04, getsnooz reviews/FAQ at 0.24). These
// helpers (1) expand statically-collapsed content, (2) wait for known widgets to
// populate before snapshotting, and (3) assess whether a captured page ended up
// with a real body or an empty one (so the run can flag it instead of shipping it).
// ---------------------------------------------------------------------------

/**
 * Third-party content widgets whose body is injected by JS after page load. Container
 * selectors are valid CSS (usable in both cheerio and `querySelectorAll`). Extend freely
 * as new apps are encountered — this registry is the single source for Phase 2 + Phase 0.
 */
export interface KnownWidget {
  name: string;
  selector: string;
}
export const KNOWN_WIDGETS: KnownWidget[] = [
  { name: 'loox', selector: '#looxReviews, .loox-reviews, [id^="looxReviews"], [data-loox]' },
  { name: 'yotpo', selector: '.yotpo, [class*="yotpo-"]' },
  { name: 'judgeme', selector: '.jdgm-widget, .jdgm-rev-widg, [data-jdgm-widget]' },
  { name: 'okendo', selector: '[data-oke-widget], .okeReviews' },
  { name: 'stamped', selector: '#stamped-main-widget, .stamped-main-widget' },
  { name: 'reviews-io', selector: '#reviewsio-carousel-widget, .ruk_rating_snippet' },
  { name: 'zendesk', selector: 'iframe[src*="zendesk"], [id*="zendesk"]' },
  { name: 'gorgias', selector: 'iframe[src*="gorgias"]' },
  { name: 'elfsight', selector: '[class*="elfsight-app"]' },
];

const WIDGET_SELECTOR = KNOWN_WIDGETS.map((w) => w.selector).join(', ');

/**
 * Labels of an in-page expand toggle. Clicking one changes the author's first
 * view — the label flips, a clamp comes off — rather than injecting content
 * that the initial document does not already carry. The base document keeps
 * the collapsed state; `hydrateDisclosureContent` records the opened form.
 */
const EXPAND_TOGGLE_LABELS = ['show more', 'read more'];

/**
 * Phase 1 — hydrate statically-collapsed content. Native `<details>` retain their
 * resting state; their children are already authored HTML. Expands disclosure
 * panels without authored content (`[aria-expanded="false"][aria-controls]`),
 * and clicks "load more / view all" controls. Popup controls and
 * anchors with navigable hrefs are excluded so probing cannot leave the source document.
 * "Show more" / "read more" toggles are not activated here: leaving them open
 * serializes the expanded first view, and compare measures the source through
 * this same helper. Best-effort; never throws into the capture loop.
 */
export async function expandCollapsedContent(page: Page): Promise<void> {
  let probe: JSHandle<ExpandProbe> | undefined;
  try {
    probe = await page.evaluateHandle(createExpandProbe);
    await probe.evaluate(primeCollapsedImages);
    const read = (refs: number[]) => probe!.evaluate(readExpandControls, { refs, prefix: EXPAND_LABEL_PREFIX });
    const activate = (ref: number) => probe!.evaluate(activateExpandControl, ref);
    // Populated editorial regions already carry their content. Opening them
    // here used to restore only exclusive groups, leaving independent cards
    // expanded before baseline observation. The disclosure pass owns their
    // open → observe → restore proof and the local replay contract.
    const disclosures = await read(await probe.evaluate(registerExpandControls, '[aria-expanded][aria-controls]'));
    const panels = await probe.evaluate(readExpandPanels, expandPanelCandidates(disclosures, EXPAND_TOGGLE_LABELS));
    const resting = populatedRestingControls(panels);
    // Each pass reads its remaining controls as they are after the previous
    // activation, and activates the first one that qualifies.
    const pass = async (selector: string, options: { resting?: ReadonlySet<number>; loadMoreLabels?: readonly string[]; recheck?: boolean }) => {
      let remaining = await probe!.evaluate(registerExpandControls, selector);
      while (remaining.length > 0) {
        const facts = await read(remaining);
        const next = nextExpandActivation(facts, { toggleLabels: EXPAND_TOGGLE_LABELS, ...options });
        if (next < 0) return false;
        const ref = facts[next]!.ref;
        remaining = remaining.slice(next + 1);
        if ((await activate(ref)) === 'navigated') return true;
        // A panel the runtime mounts only on activation could not be checked
        // before. Once mounted, a navigation panel is a menu, not collapsed
        // content: close it so the resting chrome is what gets serialized.
        if (options.recheck && !expandControlSafe((await read([ref]))[0]!)) await activate(ref);
      }
      return false;
    };
    // Content injection, not a reversible first-view toggle. "show more" /
    // "read more" stay collapsed; their opened form is a disclosure state.
    if (!await pass('[aria-expanded="false"][aria-controls]', { resting, recheck: true })) {
      await pass('button, [role="button"]', { loadMoreLabels: LOAD_MORE_LABELS });
    }
    await probe.evaluate(finishExpand);
  } catch { /* page blocked our script — don't fail the capture */ } finally {
    await probe?.dispose().catch(orElse(undefined));
  }
}

// Includes populated panels as well as lazy mounts; keep typical card lists
// (including lists longer than 32 items) on the same bounded restore contract.
const MAX_DISCLOSURE_CANDIDATES = 64;
const MAX_EXPAND_TOGGLES = 8;
/** How long the restore step will wait for a runtime's own close-unmount to land
 *  before giving up (see `hydrateDisclosureContent` — the Radix Presence exit case). */
const MAX_DISCLOSURE_SETTLE_MS = 1000;

// One page-owned bridge: DOM-dispatched keyboard events do not reproduce a real
// Escape press (including legacy keyCode handlers). Reuse it across root probes.
const disclosureEscapeBindings = new WeakMap<Page, Promise<string>>();
async function disclosureEscapeBinding(page: Page): Promise<string> {
  let binding = disclosureEscapeBindings.get(page);
  if (!binding) {
    binding = (async () => {
      const name = `__disclosureEscape_${randomUUID().replaceAll('-', '')}`;
      await page.exposeBinding(name, () => page.keyboard.press('Escape'));
      return name;
    })();
    disclosureEscapeBindings.set(page, binding);
  }
  return binding;
}

/**
 * Preserve content that a disclosure runtime only mounts while one item is open —
 * FAQ/accordion panels being the common case. A runtime like Radix (shadcn/ui)
 * UNMOUNTS a collapsed panel's children entirely, so the served static markup is
 * an empty `<div role="region" hidden>`: the answer text exists only inside the
 * JS bundle and is otherwise silently lost from the captured page.
 *
 * Detection is purely ARIA-based — `aria-expanded` on the trigger plus either
 * `aria-controls` (the forward relationship) or, when a runtime never writes
 * `aria-controls` at all, the reverse relationship of a `role="region"` panel's
 * `aria-labelledby` pointing back at the trigger's id. No vendor/framework
 * attribute (e.g. `data-radix-*`) is used, so this generalizes to any ARIA
 * disclosure widget built the same way.
 *
 * Each candidate is expanded independently, its revealed content captured,
 * then RECLOSED before the next candidate runs — required for single-open
 * ("accordion") widgets, where opening item N can auto-collapse item N-1: by
 * capturing-then-restoring one at a time, an already-captured sibling being
 * auto-collapsed is harmless. Restoring a still-empty region back to its
 * observed content means the panel keeps its original `hidden`/`aria-expanded`
 * state (collapsed items stay visually collapsed) while its content is now
 * physically present in the DOM rather than lost to the `hidden` attribute.
 *
 * A panel that is already populated can still be invisible because an ancestor
 * clips it (height 0 and overflow hidden) or an inner node uses display none.
 * Those controls are observed and restored. Only concealment that reverses is
 * normalized onto the local `hidden` contract. Layout that does not reverse,
 * including header and tablet geometry, stays untouched. Exclusive groups are
 * assigned only after a source open/close proof. Duplicate ids resolve inside
 * the trigger's own parent, not document-wide.
 *
 * The restore deliberately WAITS (bounded — see `MAX_DISCLOSURE_SETTLE_MS`) for
 * a runtime that unmounts closed panels to finish its exit animation first:
 * such a runtime (Radix Presence) keeps the panel's children mounted ~200ms
 * after the close, so restoring immediately would misread the transient mount
 * as "content survived" and skip the write-back, letting the pending unmount
 * delete the panel's only copy of its content.
 *
 * Runs in the baseline serialization transaction so the captured static HTML
 * contains the restored panels directly. Authored chooser roles belong to the
 * later interaction pass; they do not need editorial-content hydration. An
 * unassociated local mount must restore the observed baseline before its copy
 * is retained. An unverified mutation throws to the viewport's baseline reload
 * recovery instead of letting the screenshot/HTML transaction save the altered page.
 *
 * The same candidate pass also includes visible "show more" / "read more"
 * toggles. Those are not left open by `expandCollapsedContent`: the opened
 * form is recorded here and the collapsed label is put back. A second click
 * is the restore; a one-way handler is put back from the pre-click snapshot.
 *
 * Non-ARIA click accordions (#901) — repeated sibling items whose own click
 * reveals a hidden descendant, independently and reversibly — are proven the
 * same way and emitted on the same local-disclosure contract.
 *
 * Returns per-candidate diagnostics folded into `interaction-states.json`
 * alongside dialog/menu captures (`kind: 'disclosure'`) so this work is
 * observable with the same `candidate_count`/`captured_count` conventions.
 */
export async function hydrateDisclosureContent(page: Page, rootSelector = 'body'): Promise<CapturedDialogInteraction[]> {
  await ensurePageHelpers(page);
  let raw: RawDisclosureRecord[];
  try {
    const escapeBinding = await disclosureEscapeBinding(page);
    // Every collector receives the probe as its handle's receiver, never nested
    // in an argument object: the capture's probe realm passes handles only at the
    // top level, so a nested handle would arrive as a plain serialized value.
    // A missing root comes back as a null handle (Playwright) or plain null.
    const handle = await page.evaluateHandle(createDisclosureProbe, { settleMs: MAX_DISCLOSURE_SETTLE_MS, labels: EXPAND_TOGGLE_LABELS, rootSelector, escapeBinding }) as JSHandle<DisclosureProbe | null> | null;
    if (!handle) return [];
    try {
      raw = await probeDisclosures(handle);
    } finally {
      await handle.dispose().catch(orElse(undefined));
    }
  } catch (error) {
    throw new Error(`Disclosure baseline restoration unproven: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return raw.map(disclosureInteraction);
}

/** Run the disclosure collectors in order, deciding between them in Node. */
async function probeDisclosures(handle: JSHandle<DisclosureProbe | null>): Promise<RawDisclosureRecord[]> {
  let found = await handle.evaluate(collectDisclosureCandidates);
  if (!found) return [];
  const probe = handle as JSHandle<DisclosureProbe>;
  const records: RawDisclosureRecord[] = [];
  const limit = MAX_DISCLOSURE_CANDIDATES;

  // ARIA disclosures and expand toggles: up to three discovery passes.
  let hydrated = 0;
  let togglesDone = 0;
  for (let pass = 0; pass < 3 && hydrated < limit; pass++) {
    if (pass > 0) found = await probe.evaluate(collectDisclosureCandidates);
    const selected = selectDisclosureCandidates(found ?? [], { limit, hydrated, toggleLimit: MAX_EXPAND_TOGGLES, togglesDone });
    if (selected.length === 0) break;
    const outcome = await probe.evaluate(probeDisclosureCandidates, { selected });
    records.push(...outcome.records);
    hydrated += outcome.hydrated;
    togglesDone += outcome.toggles;
  }

  // Lazily mounted panels: prove exclusivity, then write back.
  const groups = mountedGroupsToProbe(await probe.evaluate(collectMountedGroups));
  const groupFacts = await probe.evaluate(probeMountedGroups, { groups });
  const exclusiveGroups = groups.filter((_, index) => exclusiveGroup(groupFacts[index]!));
  records.push(...await probe.evaluate(writeBackMountedPanels, { exclusive: exclusiveGroups }));

  // Populated panels concealed by layout.
  const budget = limit - hydrated;
  const pairs = await probe.evaluate(collectPopulatedDisclosures, { budget });
  const eligible = eligiblePopulatedDisclosures(pairs, budget);
  const populated = await probe.evaluate(probePopulatedDisclosures, { eligible });
  const observed: number[] = [];
  populated.forEach((fact, index) => {
    const verdict = populatedVerdict(fact);
    if (verdict.observed) observed.push(index);
    else if (verdict.record) records.push(verdict.record);
  });
  const clusters = await probe.evaluate(collectPopulatedClusters, { observed });
  const clusterPairs = exclusiveClusterPairs(observed, clusters, populated.map((fact) => fact.expanded));
  const clusterFacts = await probe.evaluate(probeExclusiveClusters, { pairs: clusterPairs });
  records.push(...await probe.evaluate(applyPopulatedNormalization, {
    observed,
    plans: observed.map((index) => normalizationPlan(populated[index]!)),
    exclusive: clusterPairs.filter((_, index) => exclusiveGroup(clusterFacts[index]!)).map((pair) => pair.cluster),
    toRest: populatedToRest(populated, observed),
  }));

  // Non-ARIA click disclosures (#901): repeated sibling items whose own
  // activation reveals a previously hidden descendant of that item only. The
  // source proves each toggle is local (no mutation elsewhere in the group),
  // independent (an open item stays open while another opens) and reversible
  // (a second activation restores the item's markup, class token order aside).
  // Class/style differences become the contract's open/closed swaps; a flipped
  // leaf glyph outside the panel keeps its closed text. Any other difference
  // stays untouched and falls through to later probes.
  try {
    const hooks = await probe.evaluate(collectClickCandidates);
    const remainderGroups = await probe.evaluate(orderClickGroups, { order: orderRemainderControls(hooks) });
    let groupsProbed = 0;
    for (const [index, remainder] of remainderGroups.entries()) {
      if (groupsProbed >= 8 || await probe.evaluate(clickBudgetExpired)) continue;
      if (remainder) await proveRemainder(probe);
      if (!(await probe.evaluate(startClickGroup, { index }))) continue;
      groupsProbed++;
      records.push(...await probeClickGroup(probe, remainder));
    }
    await probe.evaluate(markInertControls);
  } finally {
    await probe.evaluate(releaseClickNavigation).catch(orElse(undefined));
  }
  return records;
}

/**
 * Remainder controls (no concealed descendant) cannot prove a disclosure, but
 * a shared activation window can prove them inert. Ambiguous windows go to
 * the solo proof. The 4000-node scan bounds the remainder candidates.
 */
async function proveRemainder(probe: JSHandle<DisclosureProbe>): Promise<void> {
  for (;;) {
    const shared = await probe.evaluate(probeRemainderWindow);
    if (!shared) break;
    await probe.evaluate(applyRemainderVerdicts, { verdicts: remainderVerdicts(shared) });
  }
  await probe.evaluate(finishRemainder);
}

/** Open every member in turn without closing earlier ones, then close, verify and emit. */
async function probeClickGroup(probe: JSHandle<DisclosureProbe>, remainder: boolean): Promise<RawDisclosureRecord[]> {
  let failure: string | undefined;
  for (let memberIndex = 0; ; memberIndex++) {
    const fact = await probe.evaluate(probeClickMember, { memberIndex });
    if (fact === null) break;
    if (fact === 'expired') { failure = 'probe budget exhausted'; break; }
    const verdict = clickActivationVerdict(fact, remainder);
    if (verdict.kind === 'failure') { failure = verdict.reason; break; }
    const restored = await probe.evaluate(settleClickMember, { memberIndex, verdict: verdict.kind });
    if (verdict.kind === 'remainder' && retryRemainderControl(fact, restored)) await probe.evaluate(retryClickMember, { memberIndex });
  }
  const finished = await probe.evaluate(finishClickGroup, { failure });
  if (finished.failure !== undefined) {
    return [{ status: 'no-dialog', trigger: finished.trigger, target: finished.target, error: `Click disclosure not representable: ${finished.failure}.` }];
  }
  const plans = finished.opened.map((item) => clickDisclosurePlan(item.closed, item.open));
  return probe.evaluate(applyClickDisclosures, { plans });
}

/**
 * Phase 2 — when a known third-party content widget is on the page, wait until it has
 * actually populated (its container gains child content / text) before we snapshot, so we
 * don't capture an empty placeholder. Polls up to `timeoutMs`; no-op when no known widget
 * is present (so it costs nothing on ordinary pages). Best-effort.
 */
export async function waitForAppWidgets(page: Page, timeoutMs = 8000): Promise<void> {
  try {
    await page.evaluate(
      async ({ sel, timeout }) => {
        const containers = Array.from(document.querySelectorAll(sel));
        if (containers.length === 0) return;
        const populated = (el: Element) =>
          el.childElementCount > 0 || (el.textContent || '').trim().length > 40;
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
          if (containers.every(populated)) return;
          await new Promise((r) => setTimeout(r, 250));
        }
      },
      { sel: WIDGET_SELECTOR, timeout: timeoutMs },
    );
  } catch { /* best-effort */ }
}

export interface BodyAssessment {
  /** Text-based emptiness — a fallback signal only. Static HTML can't see that a JS app's
   *  DOM is present-but-renders-blank, so prefer the rendered-height signal (see
   *  `classifyEmptyReason` + readPngHeight) when a screenshot is available. */
  empty: boolean;
  reason: 'ok' | 'iframe' | 'app-widget' | 'thin';
  detail?: string;
  /** Raw signals, exposed so callers can classify the REASON independently of the
   *  (unreliable) text-emptiness threshold. */
  widget: string | null;
  crossOriginIframe: boolean;
  mainTextLen: number;
}

/**
 * Phase 0 — classify a CAPTURED page's body. Pure (operates on the HTML string).
 *
 * IMPORTANT: text length is a weak emptiness signal — a JS app (reviews/FAQ widget)
 * leaves a populated-looking DOM that renders BLANK without its script, and Shopify
 * pages carry ~300 chars of cart/skip-link boilerplate even when "empty". So the
 * `empty` flag here is only a fallback; the reliable emptiness signal is the rendered
 * height (`readPngHeight`, compared to the page-set median). The widget / cross-origin
 * iframe / text-length signals are exposed for the caller to name the REASON.
 */
export function assessBody(html: string, siteOrigin?: string): BodyAssessment {
  const $ = cheerio.load(html);
  $('script, style, noscript, template, svg').remove();
  const body = $('body'); // cheerio.load always synthesizes a <body>, even for fragments

  const widget = KNOWN_WIDGETS.find((w) => body.find(w.selector).length > 0)?.name ?? null;
  const crossOriginIframe = body
    .find('iframe[src]')
    .toArray()
    .some((el) => {
      const src = $(el).attr('src') || '';
      if (!/^https?:\/\//i.test(src)) return false;
      try {
        return !siteOrigin || new URL(src).origin !== siteOrigin;
      } catch {
        return true;
      }
    });

  const main = body.clone();
  main.find('header, nav, footer, [role="banner"], [role="contentinfo"], [role="navigation"]').remove();
  const mainTextLen = main.text().replace(/\s+/g, ' ').trim().length;

  const EMPTY_THRESHOLD = 200;
  const empty = mainTextLen < EMPTY_THRESHOLD;
  const reason: BodyAssessment['reason'] = crossOriginIframe
    ? 'iframe'
    : widget
      ? 'app-widget'
      : empty
        ? 'thin'
        : 'ok';
  const detail = crossOriginIframe
    ? 'cross-origin <iframe> body'
    : widget
      ? widget
      : `${mainTextLen} chars of body text`;
  return { empty, reason, detail, widget, crossOriginIframe, mainTextLen };
}

/**
 * Read a PNG's pixel height straight from its IHDR (no decode, no deps): the height is a
 * big-endian uint32 at byte offset 20 (8-byte signature + 4 length + "IHDR" = 16, then
 * width@16, height@20). The rendered full-page height is the reliable "is this body
 * empty?" signal — a chrome-only page renders dramatically shorter than a content page.
 * Returns null if the file is missing or not a PNG.
 */
export function readPngHeight(path: string): number | null {
  try {
    const buf = readFileSync(path);
    // 8-byte signature, then the first chunk MUST be IHDR (length@8, type@12). Verify the
    // type bytes too — not just the signature — so a corrupt/non-PNG file can't yield a
    // garbage height that would poison the page-set median in classifyEmptyBodies.
    if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    if (buf.toString('latin1', 12, 16) !== 'IHDR') return null;
    const height = buf.readUInt32BE(20);
    // Reject implausible heights (0 / corrupt huge value) rather than skew the median.
    return height > 0 && height <= 200_000 ? height : null;
  } catch {
    return null;
  }
}

export interface PageStat {
  slug: string;
  /** Rendered desktop capture height in px (from `readPngHeight`), or null if unavailable. */
  height: number | null;
  assess: BodyAssessment;
}
export interface EmptyBody {
  slug: string;
  reason: 'iframe' | 'app-widget' | 'short-render' | 'thin';
  detail?: string;
}

/** A page carrying at least this much real body text is never flagged on height alone —
 *  it rescues genuinely-short-but-real pages (long policy copy, an unstyled doc) that
 *  render compact without being empty. Sits well above Shopify's ~300-char cart
 *  boilerplate and well below a real content page. */
const TEXT_RICH_THRESHOLD = 1000;
/** A page rendering shorter than this fraction of the page-set median is "chrome-only". */
const SHORT_RENDER_FRACTION = 0.5;

/**
 * Phase 0 decision over a full page set: which captures came out effectively EMPTY (a
 * JS app that never rendered — reviews/FAQ widgets, cross-origin iframes — leaving just
 * site chrome). The reliable signal is RENDERED HEIGHT: a chrome-only page is dramatically
 * shorter than the page-set median, whereas DOM text is fooled by the app's present-but-
 * blank markup plus ~300 chars of cart boilerplate. A page is flagged when it renders
 * short AND isn't text-rich (the rescue keeps compact-but-real pages). Falls back to the
 * pure-text `assess.empty` signal for any page without a usable screenshot height.
 */
export function classifyEmptyBodies(stats: PageStat[]): EmptyBody[] {
  const heights = stats
    .map((s) => s.height)
    .filter((h): h is number => h !== null)
    .sort((a, b) => a - b);
  const median = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
  const out: EmptyBody[] = [];
  for (const s of stats) {
    const shortRender = median > 0 && s.height !== null && s.height < median * SHORT_RENDER_FRACTION;
    const empty =
      s.height !== null ? shortRender && s.assess.mainTextLen < TEXT_RICH_THRESHOLD : s.assess.empty;
    if (!empty) continue;
    const reason: EmptyBody['reason'] = s.assess.crossOriginIframe
      ? 'iframe'
      : s.assess.widget
        ? 'app-widget'
        : s.height !== null
          ? 'short-render'
          : 'thin';
    const detail = s.assess.crossOriginIframe
      ? s.assess.detail
      : s.assess.widget
        ? s.assess.widget
        : s.height !== null
          ? `rendered ${s.height}px vs median ${median}px`
          : s.assess.detail;
    out.push({ slug: s.slug, reason, detail });
  }
  return out;
}
