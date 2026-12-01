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
  type DisclosureProbe,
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
  try {
    await page.evaluate(async (toggleLabels: string[]) => {
      const isExpandToggle = (element: Element) => {
        const text = (element.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return toggleLabels.some((label) => text === label || text.startsWith(label));
      };
      // Site chrome (the page-level banner and contentinfo landmarks) holds
      // menus, not collapsed editorial content. A toggle there — a phone menu
      // button flipping `hidden` on a dropdown of links, for one — must keep its
      // resting state: every route serializes the same chrome, the interaction
      // probe records the opened form from a closed trigger, and shared chrome
      // parts are factored from those exact bytes. A header or footer inside a
      // sectioning element is local content and stays eligible.
      const inSiteChrome = (node: Element | null | undefined) => {
        for (let current = node ?? null; current; current = current.parentElement) {
          const role = current.getAttribute('role');
          if (role === 'banner' || role === 'contentinfo') return true;
          if (role || (current.tagName !== 'HEADER' && current.tagName !== 'FOOTER')) continue;
          if (!current.parentElement?.closest('article,aside,main,nav,section,[role="article"],[role="complementary"],[role="main"],[role="region"]')) return true;
        }
        return false;
      };
      const safeToActivate = (element: Element) => {
        // An authored chooser role overrides the native button's semantics.
        // Choices belong to post-baseline interaction capture, not hydration.
        if (element.matches('[role="listbox"],[role="combobox"],[role="menu"],[role="menuitem"],[role="option"]')) return false;
        if (element.hasAttribute('aria-haspopup')) return false;
        if (element.closest('nav,[role="navigation"]')) return false;
        if (inSiteChrome(element)) return false;
        const controlled = document.getElementById(element.getAttribute('aria-controls') || '');
        if (controlled?.closest('nav,[role="navigation"]') || controlled?.querySelector('nav,[role="navigation"]')) return false;
        if (inSiteChrome(controlled)) return false;
        // Dialogs are popup interaction state, not collapsed editorial content.
        const dialogSurface = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
        if (controlled?.matches(dialogSurface) || controlled?.querySelector(dialogSurface)) return false;
        // A submit control is never a disclosure: activating it submits its
        // form and unloads the page (a store's "View all" search button, for
        // one), which the route-revert below cannot undo.
        if ((element instanceof HTMLButtonElement || element instanceof HTMLInputElement)
          && element.type === 'submit' && element.form) return false;
        if (element.tagName !== 'A') return true;
        const rawHref = element.getAttribute('href');
        if (rawHref === null) return true;
        const href = rawHref.trim();
        return href === '#' || href.startsWith('#');
      };

      // safeToActivate is a STRUCTURAL pre-filter: it can tell an anchor with a
      // real destination from an in-page toggle, but a client-routed SPA's own
      // navigation controls are ordinary <button>s wired to the router via
      // onClick — nothing in the markup distinguishes that button from a
      // genuine "show more" disclosure before it is clicked. So the intent
      // ("only activate in-page disclosure affordances") is enforced by
      // OUTCOME as well: click, then check whether the document's route moved.
      // A control that navigates was never a disclosure — put the route back
      // (the SPA's own router intercepts history.pushState, which is how these
      // routers already observe programmatic navigation, so this is a generic
      // browser-API revert, not framework-specific) and stop touching anything
      // else on the page, since further probing on a page mid-navigation is
      // unsafe. This is generic and vendor-neutral: it only ever asks "did the
      // route change", never what framework produced it.
      const currentRoute = () => `${location.pathname}${location.search}`;
      // A route revert only works while this document survives. A plain
      // <button> whose handler loads another document (location.assign, a
      // scripted link click) would replace it outright, destroying this
      // evaluate and leaving capture on a different page. The Navigation API
      // announces every navigation this document starts, so cancel the ones
      // that would leave it; same-document ones (pushState) still run and
      // are reverted below.
      type NavigateEvent = Event & { destination?: { sameDocument?: boolean } };
      const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
      let blockedNavigation = false;
      const keepDocument = (event: Event) => {
        if (!event.cancelable || (event as NavigateEvent).destination?.sameDocument) return;
        event.preventDefault();
        blockedNavigation = true;
      };
      navigation?.addEventListener('navigate', keepDocument);
      const activate = async (element: Element): Promise<'ok' | 'navigated'> => {
        const before = currentRoute();
        const beforeState = history.state;
        try { (element as HTMLElement).click(); } catch { return 'ok'; }
        // Let a synchronous router (the common case) act before checking.
        await new Promise((r) => setTimeout(r, 60));
        if (blockedNavigation) return 'navigated';
        if (currentRoute() === before) return 'ok';
        try {
          history.pushState(beforeState, '', before);
          window.dispatchEvent(new PopStateEvent('popstate', { state: beforeState }));
        } catch { /* ignore */ }
        for (let attempt = 0; attempt < 20 && currentRoute() !== before; attempt++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return 'navigated';
      };

      // Prime lazy image requests without opening native disclosures (including
      // exclusive named groups). Retain the author's loading hint after decoding.
      await Promise.all(Array.from(document.querySelectorAll<HTMLImageElement>('details:not([open]) img[loading="lazy"]')).map(async (image) => {
        image.loading = 'eager';
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            image.decode().catch(() => undefined),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, 2000); }),
          ]);
        } finally {
          clearTimeout(timer);
          image.setAttribute('loading', 'lazy');
        }
      }));

      const populatedResting = new Set<HTMLElement>();
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('[aria-expanded][aria-controls]'))) {
        if (!safeToActivate(el) || isExpandToggle(el)) continue;
        // The panel is the nearest unique id match above the trigger: a card
        // heading's button and its region are often cousins, not siblings.
        const controls = el.getAttribute('aria-controls') || '';
        let panel: Element | undefined;
        for (let scope = el.parentElement; scope && !panel; scope = scope === document.body ? null : scope.parentElement) {
          const matches = Array.from(scope.querySelectorAll('[id]')).filter((node) => node.id === controls);
          if (matches.length > 1) break;
          panel = matches[0];
        }
        if (!panel || panel.getAttribute('role') !== 'region') continue;
        if (!((panel.textContent || '').trim() || panel.querySelector('img,video,audio,picture,svg,canvas'))) continue;
        populatedResting.add(el);
      }
      // Populated editorial regions already carry their content. Opening them
      // here used to restore only exclusive groups, leaving independent cards
      // expanded before baseline observation. The disclosure pass owns their
      // open → observe → restore proof and the local replay contract.
      let navigated = false;
      for (const el of Array.from(document.querySelectorAll('[aria-expanded="false"][aria-controls]'))) {
        if (navigated) break;
        if (!safeToActivate(el) || isExpandToggle(el) || populatedResting.has(el as HTMLElement)) continue;
        if ((await activate(el)) === 'navigated') navigated = true;
        // A panel the runtime mounts only on activation could not be checked
        // above. Once mounted, a navigation panel is a menu, not collapsed
        // content: close it so the resting chrome is what gets serialized.
        else if (!safeToActivate(el)) await activate(el);
      }

      if (!navigated) {
        // Content injection, not a reversible first-view toggle. "show more" /
        // "read more" stay collapsed; their opened form is a disclosure state.
        const labels = ['load more', 'show all', 'view all', 'see all', 'expand all'];
        for (const el of Array.from(document.querySelectorAll('button, [role="button"]'))) {
          if (navigated) break;
          const t = (el.textContent || '').trim().toLowerCase();
          if (!safeToActivate(el) || isExpandToggle(el) || !t || !labels.some((l) => t === l || t.startsWith(l))) continue;
          if ((await activate(el)) === 'navigated') navigated = true;
        }
      }

      await new Promise((r) => setTimeout(r, 400));
      navigation?.removeEventListener('navigate', keepDocument);
    }, EXPAND_TOGGLE_LABELS);
  } catch { /* page blocked our script — don't fail the capture */ }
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
