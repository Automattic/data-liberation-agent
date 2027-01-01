/**
 * Shared page helpers, including `dismissOverlays`. Consent banners are read
 * before dismissal, split into page facts and Node decisions.
 * `consent-banner-facts.ts` builds one in-page probe
 * (`createConsentBannerProbe`) that settles a parked panel's entrance (each
 * frame re-reads the box the last one moved, so that wait stays in-page) and
 * holds the root and its elements; collectors on it as the receiver read
 * element facts (structure, visibility, own text, labels, paint), the clone
 * text with the removals Node chose, and the chosen elements' boxes and
 * computed styles. `consent-banner-decisions.ts` classifies links, controls,
 * reject/accept/policy, chooses heading, prose, removals, painted surface and
 * content container, and builds the `ConsentBanner` presentation, covered by a
 * browser-free table test; `consent-banner-realm.test.ts` runs it through the
 * probe realm.
 *
 * The traffic ledger holds quiet for open media only until the matching
 * element has current data or an error. Finishing before readiness is proven
 * still starts a quiet window so the element has time to decode.
 *
 * Compare runs the same `dismissOverlays` primitive on the live source, and
 * `compare/overlay-evidence.json` records what came off each side.
 */
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { Frame, JSHandle, Page, Request } from 'playwright';
import { collectConsentElementFacts, collectConsentGeometry, collectConsentText, createConsentBannerProbe, type ConsentBannerProbe } from './consent-banner-facts.js';
import { chooseConsentControls, chooseConsentProse, consentBannerFromFacts, consentGeometryRequest } from './consent-banner-decisions.js';
import { fluidConsentShapes, mergeConsentLayouts, sameConsentLayout } from '../consent-banner-layout.js';
import { expandCollapsedContent, waitForAppWidgets } from './dynamic-content.js';
import { isSourcePromotion } from '../source-cleanup.js';
import { CONSENT_VENDOR_RE, isConsentNotice } from '../consent-overlay.js';
import { VIEWPORT_WORK_KEY, type ViewportWork } from './viewport-work.js';
import { orElse } from '../failure-class.js';
import { sourceGovernorFor, sourceRequestHeld, sourceRequestHeldMs, sourceRequestReleasedAt } from '../browser-kit/source-traffic.js';
import { watchClosedWorkerRequests, type ClosedWorkerRequests } from './closed-worker-requests.js';
import { HELD_REQUESTS_KEPT, type HeldRequest } from './phase-ledger.js';
import { SETTLE_WINDOWS, SOURCE_DEADLINES } from './settle-windows.js';

/** Slack given to an in-page step beyond its own budget before Node gives up on it. */
const EVALUATE_GRACE_MS = 5_000;

/** Default bound of one quiet wait, and the longest a pending data request may hold quiet. */
const READINESS_BOUND_MS = 5_000;

/**
 * Longest one readiness wait may stretch beyond its own bound while this
 * capture's origin limiter holds requests the page has already issued.
 */
const LIMITER_HOLD_BOUND_MS = 30_000;

export interface SettleOutcome {
  /** `quiet`: the document met every requested condition; `deadline`: the bound fired first. */
  reason: 'quiet' | 'deadline';
  ms: number;
  /** Proven recurring, layout-neutral scripted motion ignored by this wait. */
  excludedMotion?: string[];
  /** Selectors of media still awaiting a mounted frame or source at the bound. */
  pendingMedia?: string[];
  /**
   * What held a network wait, longest first: at a deadline the requests still
   * blocking quiet, after a quiet wait the last request that kept it open.
   * Absent when no request did.
   */
  held?: HeldRequest[];
}

/** Receives a page's readiness outcomes and, when it splits its steps, the parts of the work between them. */
export interface ReadinessSink {
  (wait: string, outcome: SettleOutcome): void;
  /** A named part of the page's current step begins; the previous part ends. */
  part?: (name: string) => void;
  /** A readiness boundary was reached, without starting a timed part. */
  milestone?: (name: string) => void;
}

const readinessSinks = new WeakMap<Page, ReadinessSink>();

/** Tell the page's readiness sink which part of its current step begins here. No-op for a sink without parts. */
export function reportReadinessPart(page: Page, name: string): void {
  readinessSinks.get(page)?.part?.(name);
}

/** Notify readiness observers without changing the timing ledger. */
export function reportReadinessMilestone(page: Page, name: string): void {
  readinessSinks.get(page)?.milestone?.(name);
}

/**
 * Recognizes a request as source telemetry: traffic whose response never
 * reaches the rendered document. A platform adapter declares it from what it
 * knows about its own endpoints; core never guesses it.
 */
export type TelemetryRequest = ( url: string ) => boolean;

/** Route every readiness outcome on `page` to `sink` (the capture's phase ledger). */
export function reportReadiness(page: Page, sink: ReadinessSink, telemetry?: TelemetryRequest): void {
  readinessSinks.set(page, sink);
  observePageTraffic( page, telemetry );
}

/**
 * Watch the page's traffic from creation onward so [[waitForNetworkQuiet]] can
 * take the render-affecting quiet path. Playwright only emits `request` once,
 * so the ledger must exist before the page's first navigation for the whole
 * navigation to count; a page that was never watched falls back to the raw
 * bounded `networkidle` wait. No-op on reduced browser implementations without
 * request events.
 *
 * Requests `telemetry` recognizes are never entered in the ledger, so a
 * beacon held open by its endpoint cannot hold the quiet window. The first
 * call installs the ledger and fixes its telemetry predicate for the page.
 */
export function observePageTraffic( page: Page, telemetry?: TelemetryRequest ): void {
  trafficLedger( page, telemetry );
}

/**
 * The one document readiness primitive: resolve once the document is quiet.
 *
 * Quiet means no DOM mutation (except proven recurring transform/opacity/will-change
 * motion on elements with stable layout boxes) for `quietMs` within `selector` (default: the
 * whole document; the window starts at the call, so
 * an already-idle page costs one window) and, with `animations`, no in-flight
 * finite animation on the document timeline. Scroll- and view-timeline effects
 * advance with position and infinite effects never finish, so neither can be
 * awaited. A met condition is confirmed after two animation frames so a
 * completion handler that chains the next effect is still observed. The wait
 * is bounded by `timeoutMs` in the page and from Node, so a page that mutates
 * or animates forever, blocks scripts, or stops answering cannot hang capture.
 *
 * Deliberately generic: it asks only whether the document is still changing,
 * which is what any client-rendered stack reduces to. The outcome is reported
 * to the page's readiness sink and returned.
 */
export async function settleDocument(
  page: Page | Frame,
  wait: string,
  { quietMs, timeoutMs, animations = false, selector, media = false, timerOnly = false }: { quietMs: number; timeoutMs: number; animations?: boolean; selector?: string; media?: boolean; timerOnly?: boolean },
): Promise<SettleOutcome> {
  const started = Date.now();
  let result: Pick<SettleOutcome, 'reason' | 'excludedMotion' | 'pendingMedia'> = { reason: 'deadline' };
  try {
    await withEvaluateTimeout(ensurePageHelpers(page), timeoutMs);
    result = await withEvaluateTimeout(
      page.evaluate(
        ({ quietMs, timeoutMs, animations, selector, media, timerOnly }) =>
          new Promise<Pick<SettleOutcome, 'reason' | 'excludedMotion' | 'pendingMedia'>>((resolve) => {
            const started = performance.now();
            const deadline = started + timeoutMs;
            let lastMutation = started;
            let finished = false;
            // Transform, opacity and compositor hints never move a layout box; the
            // box check below still rejects any candidate whose geometry changes.
            const candidates = new Map<HTMLElement, { start: number; last: number; firstFrame: number; lastFrame: number; frames: number; box: string; excluded: boolean }>();
            // The page's own frames, counted once a candidate exists. A page that
            // is slow to paint, or a busy machine, stretches every frame alike.
            let frame = 0, counting = false;
            const countFrames = () => {
              if (finished) return;
              frame++;
              requestAnimationFrame(countFrames);
            };
            // Offset geometry only: client rects and scroll extents also move
            // with a transform, the element's own or a swinging ancestor's.
            const layoutBox = (element: HTMLElement) => {
              let left = 0, top = 0;
              for (let node: Element | null = element; node instanceof HTMLElement; node = node.offsetParent) {
                left += node.offsetLeft;
                top += node.offsetTop;
              }
              return [left, top, ...[element, element.parentElement, document.body, document.documentElement]
                .flatMap((node) => [node?.offsetWidth, node?.offsetHeight])].join(',');
            };
            const withoutMotion = (css: string) => {
              const style = document.createElement('span').style;
              style.cssText = css;
              style.removeProperty('transform');
              style.removeProperty('opacity');
              style.removeProperty('will-change');
              return style.cssText;
            };
            // A resource hint fetches for a later navigation and paints nothing.
            // Platform runtimes stream them for minutes (Shopify's checkout
            // prefetcher appends one `<link rel=prefetch>` every ~40 ms, slower
            // still behind the capture's origin limiter), which would hold
            // the quiet window open on an otherwise settled document.
            const RESOURCE_HINTS = new Set(['prefetch', 'preload', 'modulepreload', 'preconnect', 'dns-prefetch', 'prerender']);
            const isResourceHint = (node: Node) => node instanceof HTMLLinkElement && node.relList.length > 0 &&
              [...node.relList].every((rel) => RESOURCE_HINTS.has(rel.toLowerCase()));
            const onlyResourceHints = (record: MutationRecord) => record.type === 'childList'
              ? [...record.addedNodes, ...record.removedNodes].every(isResourceHint) && record.addedNodes.length + record.removedNodes.length > 0
              : record.type === 'attributes' && isResourceHint(record.target);
            const observer = new MutationObserver((records) => {
              const now = performance.now();
              for (const record of records) {
                const element = record.target;
                if (onlyResourceHints(record)) continue;
                if (record.type !== 'attributes' || record.attributeName !== 'style' ||
                  !(element instanceof HTMLElement) ||
                  withoutMotion(record.oldValue ?? '') !== withoutMotion(element.style.cssText)) {
                  // Unrelated work still holds the window; only the changed
                  // element loses its standing as decorative motion.
                  if (element instanceof HTMLElement) candidates.delete(element);
                  lastMutation = now;
                  continue;
                }
                const box = layoutBox(element);
                let candidate = candidates.get(element);
                // A proven loop keeps its standing through main-thread stalls; an
                // unproven one must show an unbroken second of frame cadence.
                if (!candidate || candidate.box !== box ||
                  (!candidate.excluded && now - candidate.last > 100 && frame - candidate.lastFrame > 2)) {
                  if (candidates.size >= 64) candidates.clear();
                  candidate = { start: now, last: now, firstFrame: frame, lastFrame: frame, frames: 0, box, excluded: false };
                  candidates.set(element, candidate);
                  if (!counting) requestAnimationFrame(countFrames);
                  counting = true;
                }
                if (now > candidate.last) candidate.frames++;
                candidate.last = now;
                candidate.lastFrame = frame;
                // Observe a full second of frame-cadence changes before allowing
                // a normal quiet window. Sparse timers and hydration do not qualify.
                // Below 20 frames a second, cadence is a change in nearly every frame.
                candidate.excluded ||= now - candidate.start >= 1_000 && (candidate.frames >= 20 ||
                  (candidate.frames >= 5 && candidate.frames >= 0.8 * (frame - candidate.firstFrame)));
                if (!candidate.excluded) lastMutation = now;
              }
            });
            const root = (selector ? document.querySelector(selector) : null) ?? document.documentElement;
            observer.observe(root, { childList: true, subtree: true, attributes: true, attributeOldValue: true, characterData: true });
            const animating = () => animations && document.getAnimations().some((animation) =>
              animation.playState === 'running' && animation.timeline === document.timeline &&
              animation.effect?.getComputedTiming().iterations !== Infinity &&
              (!selector || (animation.effect instanceof KeyframeEffect && !!animation.effect.target && root.contains(animation.effect.target))));
            const pendingMedia = () => {
              if (!media) return [];
              const pending: Element[] = [];
              // Custom iframe hosts declare their purpose before mounting a
              // frame; arbitrary empty divs are not evidence of pending media.
              for (const host of document.querySelectorAll('*')) {
                if (host.localName.endsWith('-iframe') && !host.querySelector('iframe')) pending.push(host);
              }
              for (const image of document.images) {
                // A <picture> can select a source without any src on its img.
                // Readiness concerns mounting, not decoding an authored source
                // (including data: URLs).
                if (image.currentSrc || image.getAttribute('src')?.trim() || image.getAttribute('srcset')?.trim() || !image.checkVisibility()) continue;
                if (image.parentElement?.matches('picture') && [...image.parentElement.children].some(child =>
                  child.matches('source[srcset]') && child.getAttribute('srcset')?.trim() &&
                  (!child.getAttribute('media') || matchMedia(child.getAttribute('media')!).matches))) continue;
                // Intersection-driven images belong to the later lazy-load sweep,
                // not this stationary readiness wait (or its pending findings).
                const box = image.getBoundingClientRect();
                if (box.bottom <= 0 || box.top >= innerHeight || box.right <= 0 || box.left >= innerWidth ||
                  image.loading === 'lazy' || image.closest('[loading="lazy"], [data-src], [data-srcset], [data-lazy-src], [data-lazy-srcset], [data-image-info]')) continue;
                const variants = [...(image.parentElement?.children ?? [])].some(sibling =>
                  sibling !== image && sibling.matches('img, source') && (sibling.getAttribute('src')?.trim() || sibling.getAttribute('srcset')?.trim()));
                if (variants) pending.push(image);
              }
              return pending.map(element => window.__dlaPage.selectorPath(element, { id: 'target', tag: 'localName', index: 'child', detachedIndex: 1 }));
            };
            const settled = () => performance.now() - lastMutation >= quietMs && !animating() && pendingMedia().length === 0;
            let deadlineTimer: ReturnType<typeof setTimeout>;
            const finish = (reason: 'quiet' | 'deadline') => {
              if (finished) return;
              finished = true;
              clearTimeout(deadlineTimer);
              observer.disconnect();
              const excludedMotion = [...candidates].filter(([, candidate]) => candidate.excluded).map(([element]) =>
                window.__dlaPage.selectorPath(element, { tag: 'localName', index: 'child', detachedIndex: 1 }));
              const pending = reason === 'deadline' ? pendingMedia() : [];
              resolve({ reason, ...(excludedMotion.length ? { excludedMotion } : {}), ...(pending.length ? { pendingMedia: pending } : {}) });
            };
            const check = () => {
              if (finished) return;
              for (const [element, candidate] of candidates) {
                if (!element.isConnected || layoutBox(element) !== candidate.box) {
                  candidates.delete(element);
                  lastMutation = performance.now();
                }
              }
              if (performance.now() >= deadline) return finish('deadline');
              if (!settled()) return void setTimeout(check, 25);
              if (timerOnly) return finish('quiet');
              requestAnimationFrame(() => requestAnimationFrame(() => {
                if (finished) return;
                if (settled()) finish('quiet');
                else if (performance.now() >= deadline) finish('deadline');
                else setTimeout(check, 25);
              }));
            };
            // Chromium may suspend animation frames for background/occluded
            // pages. The bound must not depend on either confirmation frame:
            // otherwise the in-page promise and observer survive Node's timeout.
            deadlineTimer = setTimeout(() => finish('deadline'), timeoutMs);
            check();
          }),
        { quietMs, timeoutMs, animations, selector, ...(media ? { media } : {}), ...(timerOnly ? { timerOnly } : {}) },
      ),
      timeoutMs + 1_000,
    );
  } catch {
    /* best-effort: a blocked or crashed page falls through as a spent bound */
  }
  const outcome = { ...result, ms: Date.now() - started };
  if ('mainFrame' in page) readinessSinks.get(page)?.(wait, outcome);
  return outcome;
}

/**
 * Wait for a page to reach a stable state after load.
 *
 *   load (best-effort, 5s) ─▶ network quiet + DOM quiescence concurrently ─▶ fonts.ready (4s)
 *     ─▶ declared loading state, if any ─▶ done
 *
 * The network step is [[waitForNetworkQuiet]]: quiet means no render-affecting
 * request (scripts, stylesheets, fonts, images, media, same-origin fetch/xhr —
 * the predicate [[waitForRenderIdle]] trusts) has started or finished, and no
 * fetch/xhr response of any origin younger than the readiness bound is still
 * pending, for 500ms, bounded at 5s.
 * Raw Playwright networkidle counts every request, so a source whose
 * cross-origin analytics chatter never stops (GA, Intercom, Wix BI beacons)
 * never satisfies it and every capture load, device comparison and fidelity
 * reference cell paid the full bound — measured at ~58s across 14 calls on a
 * single ketatov route. A hydration response still holds the wait until it
 * lands, and whatever a completed response then renders is the concurrent
 * DOM-quiescence step's job (unchanged below), so the hydration-safety
 * guarantees in the rest of this comment still hold.
 *
 * The trailing font wait resolves FOIT (flash-of-invisible-text) BEFORE we
 * screenshot. Text styled with a custom @font-face — e.g. a Wix nav menu built
 * from an uploaded webfont — renders fully INVISIBLE during the font's block
 * period; capturing in that window drops the text from the screenshot (this is
 * exactly why source captures of Wix navs came back blank). It runs last, after
 * the network wait, so any font request issued by late hydration JS is already
 * in flight and document.fonts.ready waits for it to actually apply.
 *
 * The DOM-quiescence step runs after fonts because a client-rendered app can still be
 * assembling its own content well after 'load' fires and after the network wait
 * has either resolved or spent its bound. 'load' only covers the document's own
 * script/stylesheet bundle, not whatever that bundle goes on to fetch and
 * render — a SPA that loads its data via its own async call (a server
 * function, a client-side data fetch) mounts a whole section of the page on
 * that response, at a moment 'load' knows nothing about. And a page embedding
 * a chatty third-party widget (e.g. a media player polling its own endpoints)
 * can keep its network busy forever without that hydration ever finishing
 * — see [[waitForRenderIdle]] for why network-quiet and render-complete are
 * different questions. Watching the DOM directly sidesteps both problems: a
 * MutationObserver on the whole document resolves once no mutation has landed
 * for `quietMs`, bounded by `domTimeoutMs` so a page that never stops mutating
 * (a live-updating ticker, a looping carousel re-render) cannot hang the
 * capture — it simply falls back to whatever the DOM looked like at the
 * deadline, same as every other best-effort wait in this file. A declared
 * loading state additionally keeps finite timer sequences from being frozen
 * during a quiet gap between text updates. Empty custom iframe hosts and visible
 * in-viewport source-less images with sibling-variant evidence hold that same
 * DOM bound; intersection-driven images are owned by the lazy-load sweep.
 */
export async function waitForStable(
  page: Page,
  domTimeoutMs: number = 5_000,
  onPendingMedia?: (selectors: string[]) => void,
): Promise<void> {
  // Navigation already awaited `load` within its own budget; a subresource
  // that is still pending must not fail the route here either.
  await page.waitForLoadState('load', { timeout: SOURCE_DEADLINES.loadMs }).catch(orElse( undefined ));
  const [, outcome] = await Promise.all([
    waitForNetworkQuiet(page, 'network-quiet', { timeoutMs: SOURCE_DEADLINES.loadMs }),
    settleDocument(page, 'stable', { quietMs: 500, timeoutMs: domTimeoutMs, media: true }),
  ]);
  if (outcome.pendingMedia?.length) onPendingMedia?.(outcome.pendingMedia);
  await waitForFonts(page);
  await waitForDeclaredLoadingState(page);
}

/**
 * A quiet gap between timers does not mean that an authored loading sequence is
 * finished. Only wait when the document says it is still loading, and bound the
 * wait for pages whose loading state never clears.
 *
 * The document says so in one of two ways. It may declare itself busy
 * (`.loading` / `aria-busy` on the root or body). Or it may still be covered by
 * its loading screen: a fixed layer that spans the whole viewport, is what the
 * visitor hits at every sampled point, and carries no text. Such a layer hides
 * the page rather than being part of it, and the page removes it itself once
 * ready; measuring or serializing before then freezes the splash instead of the
 * page. Textual full-viewport layers (consent walls, menus, dialogs) are not
 * loading screens and are left to overlay handling.
 */
export async function waitForDeclaredLoadingState(page: Page, timeoutMs: number = 15_000): Promise<void> {
  try {
    const wasBusy = await withEvaluateTimeout(page.evaluate(({ timeoutMs }) => {
      // Name-preserving transpilers wrap these helpers in `__name`, which the page lacks.
      const named = globalThis as typeof globalThis & { __name?: (fn: unknown) => unknown };
      named.__name ??= (fn) => fn;
      const declared = () => [document.documentElement, document.body].some(
        (element) => element?.classList.contains('loading') || element?.getAttribute('aria-busy') === 'true'
      );
      // Walk the composed tree: an open shadow host (a consent or chat widget)
      // is retargeted by hit testing, while its fixed box lives inside.
      const composedParent = (element: Element): Element | null =>
        element.parentElement ?? ((element.getRootNode() as ShadowRoot).host ?? null);
      const fixedRoot = (element: Element, x: number, y: number): Element | null => {
        let current: Element | null = element;
        for (let inner = current.shadowRoot?.elementFromPoint(x, y); inner && inner !== current; inner = current.shadowRoot?.elementFromPoint(x, y)) current = inner;
        for (; current && current !== document.body && current !== document.documentElement; current = composedParent(current))
          if (getComputedStyle(current).position === 'fixed') return current;
        return null;
      };
      const spansViewport = (element: Element) => {
        const box = element.getBoundingClientRect();
        return box.left <= 0 && box.top <= 0 && box.right >= innerWidth && box.bottom >= innerHeight &&
          !(element as HTMLElement).innerText?.trim() && !element.querySelector('iframe');
      };
      // At every sampled point, the first thing the visitor reaches below any
      // small fixed widgets (a floating chat or privacy button) is the same
      // textless viewport-spanning fixed layer that embeds no document, not page content.
      const covered = () => {
        let layer: Element | null = null;
        for (const [fx, fy] of [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]]) {
          const x = innerWidth * fx, y = innerHeight * fy;
          let reached: Element | null = null;
          for (const hit of document.elementsFromPoint(x, y)) {
            const root = fixedRoot(hit, x, y);
            if (!root) return false;
            if (spansViewport(root)) { reached = root; break; }
          }
          if (!reached || (layer && reached !== layer)) return false;
          layer = reached;
        }
        return layer !== null;
      };
      const busy = () => declared() || covered();
      if (!busy()) return false;
      return new Promise<boolean>((resolve) => {
        const deadline = Date.now() + timeoutMs;
        const poll = () => {
          if (!busy() || Date.now() >= deadline) resolve(true);
          else setTimeout(poll, 100);
        };
        poll();
      });
    }, { timeoutMs }), timeoutMs + 1_000);
    if (wasBusy) await settleDocument(page, 'declared-loading', { quietMs: 500, timeoutMs: 2_000 });
  } catch {
    /* best-effort — never hang a capture on an orphaned loading state */
  }
}

/** In-page: whether this document shows a loading notice that is still worth waiting for. */
const showsLoadingNotice = (expired: boolean | null): boolean => {
  const scope = window as Window & { __dlaLoadingWaited?: boolean };
  // `null` asks after the wait: does the notice it gave up on still show?
  if (expired === null ? !scope.__dlaLoadingWaited : scope.__dlaLoadingWaited) return false;
  if (innerWidth < 50 || innerHeight < 50) return false;
  // A row of small empty siblings that repeat one animation without end.
  const pulsingDots = () => {
    const rows = new Map<Element, Map<string, Set<Element>>>();
    for (const animation of document.getAnimations()) {
      const effect = animation.effect;
      if (!(animation instanceof CSSAnimation) || !(effect instanceof KeyframeEffect) || effect.pseudoElement || effect.getTiming().iterations !== Infinity) continue;
      const dot = effect.target, row = dot?.parentElement;
      if (!dot || !row || dot.childElementCount || dot.textContent?.trim()) continue;
      const box = dot.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0 && box.width <= 24 && box.height <= 24)) continue;
      const names = rows.get(row) ?? new Map<string, Set<Element>>();
      rows.set(row, names.set(animation.animationName, (names.get(animation.animationName) ?? new Set()).add(dot)));
    }
    return [...rows].some(([row, names]) => [...names.values()].some((dots) => dots.size >= 3) && row.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  };
  const loading = [...document.querySelectorAll<HTMLElement>('[aria-busy="true"], .loading')].some((element) => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      (element.getAttribute('aria-busy') === 'true' || !!element.innerText.trim());
  }) || pulsingDots();
  if (loading && expired) scope.__dlaLoadingWaited = true;
  return loading && !expired;
};

/** Embedded documents whose loading notice outlasted {@link waitForEmbeddedLoadingState} and still shows. */
export async function stalledEmbeds(page: Page): Promise<string[]> {
  const stalled = await Promise.all(page.frames().filter((frame) => frame !== page.mainFrame()).map(async (frame) =>
    await withEvaluateTimeout(frame.evaluate(showsLoadingNotice, null), 2_000).catch(orElse( false )) ? [frame.url()] : []));
  return stalled.flat();
}

/**
 * Wait while a visible embedded document says it is still loading.
 *
 * A widget in its own frame (a 3D viewer, a configurator) can spend seconds
 * preparing after its files arrived, so network quiet does not cover it. It
 * shows its notice inside itself, on any element: `aria-busy`, a `loading`
 * class on an element with text, or a row of dots that pulse without end. A document whose notice never goes away is
 * waited for only once.
 */
export async function waitForEmbeddedLoadingState(page: Page, timeoutMs: number = SOURCE_DEADLINES.embedMs): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const waited = await Promise.all(page.frames().filter((frame) => frame !== page.mainFrame()).map(async (frame) => {
    let wasLoading = false;
    try {
      // Each read is bounded on its own, so a frame that stops answering costs one read.
      while (await withEvaluateTimeout(frame.evaluate(showsLoadingNotice, Date.now() >= deadline), 2_000)) {
        wasLoading = true;
        await page.waitForTimeout(100);
      }
    } catch {
      // A frame detached or unresponsive mid-read says nothing about loading.
    }
    return wasLoading;
  }));
  // Let the finished widget draw, and let the page answer a new frame height.
  if (waited.includes(true)) await settleDocument(page, 'embedded-loading', { quietMs: 500, timeoutMs: 2_000 });
}

/**
 * Settle the declared stacks of painted text, not only the faces layout chose.
 * fonts.ready alone leaves unused @font-face fallbacks unloaded, while the
 * observation's fonts.check asks about the whole computed stack. Explicitly
 * load those stacks so a usable local fallback is not mistaken for a failure.
 * Re-read computed styles on every call (including after viewport changes).
 * Failed/pending faces remain detectable by fonts.check; this best-effort wait
 * does not decide readiness or let a blocked font hang capture.
 */
export async function waitForFonts(page: Page | Frame, timeoutMs: number = 4_000): Promise<void> {
  try {
    await withEvaluateTimeout(
      page.evaluate(async (budget) => {
        const deadline = Date.now() + budget;
        const stacks = new Map<string, Set<string>>();
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while (Date.now() < deadline && (node = walker.nextNode())) {
          const parent = node.parentElement;
          const text = node.textContent?.replace(/\s+/g, ' ').trim();
          if (!parent || !text || parent.closest('script,style,noscript,template')) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const rect = range.getBoundingClientRect();
          const style = getComputedStyle(parent);
          if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') continue;
          const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const characters = stacks.get(font) ?? new Set<string>();
          for (const character of text) characters.add(character);
          stacks.set(font, characters);
        }
        // One load per stack with all observed codepoints preserves unicode-range
        // matching without issuing a separate load for every repeated text node.
        const loading = Promise.all([...stacks].map(([font, characters]) =>
          document.fonts.load(font, [...characters].join('')).catch(() => undefined)
        )).then(() => document.fonts.ready);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            loading,
            new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
          ]);
        } finally { clearTimeout(timer); }
        return true;
      }, timeoutMs),
      timeoutMs + 1_000,
    );
  } catch {
    /* best-effort — never block capture on a slow/blocked webfont */
  }
}

const UNREACHABLE_LAZY_IMAGE = 'data-liberation.unreachable-lazy-image';

/**
 * Install the page's `unreachableLazyImage( image )` readiness predicate and
 * return its global symbol key.
 *
 * A pending native-lazy image whose box lies outside the scrollable area the
 * sweep walks (the document's, or its primary inner scroller's) or an
 * ancestor's overflow clip (a horizontal rail, for example) is never fetched
 * by that vertical sweep. It therefore cannot change the geometry being waited for, and waiting on it can only spend the deadline.
 * Images the sweep can reach still gate readiness, and revealing one later
 * changes its intersection, so it gates the next wait again.
 *
 * Installed through `evaluate` rather than rebuilt from source so pages whose
 * CSP forbids `eval` still get the same single definition.
 */
export async function installImageReachability(page: Page): Promise<string> {
  await withEvaluateTimeout(page.evaluate((key) => {
    const symbol = Symbol.for(key);
    if (symbol in window) return;
    Object.defineProperty(window, symbol, {
      configurable: true,
      value: (image: HTMLImageElement | SVGImageElement): boolean => {
        // An SVG image declares no loading mode; the caller asks about pending ones.
        if ('complete' in image && (image.complete || image.loading !== 'lazy')) return false;
        const box = image.getBoundingClientRect();
        const root = document.scrollingElement ?? document.documentElement;
        // The sweep walks an inner scroller when the document itself cannot
        // scroll. That scroller's content is then what the sweep reaches, and
        // its own clip is only the current scroll position.
        const scroller = (window as LazyScrollWindow).__dlaLazyScroller?.element;
        const swept = scroller?.contains(image) ? scroller : null;
        const origin = swept?.getBoundingClientRect();
        const x = origin ? swept!.scrollLeft - origin.left : scrollX;
        const y = origin ? swept!.scrollTop - origin.top : scrollY;
        const extent = swept ?? root;
        // Scrolled coordinates, not the current viewport: below-fold images
        // still gate readiness after the vertical lazy-load sweep.
        if (box.right + x <= 0 || box.left + x >= extent.scrollWidth ||
            box.bottom + y <= 0 || box.top + y >= extent.scrollHeight) return true;
        for (let node = image.parentElement; node && node !== swept && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
          const clip = node.getBoundingClientRect();
          if (style.overflowX !== 'visible' && (box.right <= clip.left || box.left >= clip.right)) return true;
          if (style.overflowY !== 'visible' && (box.bottom <= clip.top || box.top >= clip.bottom)) return true;
        }
        return false;
      },
    });
  }, UNREACHABLE_LAZY_IMAGE), EVALUATE_GRACE_MS);
  return UNREACHABLE_LAZY_IMAGE;
}

/** Chromium decodes an SVG `<image>` too; the DOM types do not declare it. */
type LoadableImage = HTMLImageElement | (SVGImageElement & Pick<HTMLImageElement, 'decode'>);

/**
 * Wait for images reached by the lazy-load sweep to decode before measuring.
 * Image load can complete before layout has incorporated the decoded intrinsic
 * size, so waiting for the request alone is not enough for responsive pages.
 *
 * Inactive alternatives without layout boxes need not delay this viewport.
 * Visibility-hidden layout participants still settle; resource localization
 * remains independent of rendering readiness.
 *
 * An SVG `<image>` settles the same way, except that nothing marks its load
 * as pending: one that still holds a loader's 1x1 GIF waits for the script to
 * set the real href. A placeholder that never changes costs the document that
 * wait once, not on every call.
 */
export async function waitForImages(page: Page, timeoutMs: number = 4_000): Promise<void> {
  try {
    const reachabilityKey = await installImageReachability(page);
    await withEvaluateTimeout(
      page.evaluate(async ({ reachabilityKey, timeoutMs }) => {
        const unreachable = (window as unknown as Record<symbol, (image: LoadableImage) => boolean>)[Symbol.for(reachabilityKey)];
        const deadline = Date.now() + timeoutMs;
        const waited = (window as Window & { __dlaSvgPlaceholders?: WeakSet<Element> }).__dlaSvgPlaceholders ??= new WeakSet();
        const holdsPlaceholder = (image: SVGImageElement) => /^\s*data:image\/gif;base64,R0lGODlhAQAB/i.test(image.href.baseVal);
        const active = (image: LoadableImage): boolean => {
          if (unreachable(image)) return false;
          if (image.checkVisibility()) return true;
          const box = image.getBoundingClientRect();
          return box.width > 0 && box.height > 0;
        };
        const images: LoadableImage[] = [ ...document.images, ...document.querySelectorAll<LoadableImage>('svg image') ].filter(active);
        await Promise.all(
          images.map(async (image) => {
            if (!('complete' in image)) {
              const first = !waited.has(image);
              waited.add(image);
              while (first && image.isConnected && holdsPlaceholder(image) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
            } else if (!image.complete) {
              // A section mounted after the sweep passed holds lazy images no
              // scroll will reach again. Leaving lazy mode starts the load at
              // once; the document keeps the loading mode the source declared.
              if (image.loading === 'lazy') {
                const declared = image.getAttribute('loading')!;
                image.loading = 'eager';
                image.setAttribute('loading', declared);
              }
              await new Promise<void>((resolve) => {
                image.addEventListener('load', () => resolve(), { once: true });
                image.addEventListener('error', () => resolve(), { once: true });
                if (image.complete) resolve();
              });
            }
            await image.decode().catch(() => undefined);
          })
        );
      }, { reachabilityKey, timeoutMs }),
      timeoutMs,
    );
  } catch {
    /* best-effort — never block capture on a slow/blocked image */
  }
}


const RENDER_RESOURCE_TYPES = new Set( [ 'script', 'stylesheet', 'font', 'image' ] );

function requestAffectsRenderedContent( page: Page, request: Request ): boolean {
  const resourceType = request.resourceType();
  if ( RENDER_RESOURCE_TYPES.has( resourceType ) ) return true;
  if ( ! [ 'fetch', 'xhr' ].includes( resourceType ) ) return false;
  try {
    const pageOrigin = new URL( page.url() ).origin;
    // An opaque page origin (about:blank, an uncommitted navigation) cannot
    // vouch for the request's origin; a data response landing there may still
    // hydrate the document, so classify it conservatively as render-affecting.
    if ( pageOrigin === 'null' ) return true;
    const url = new URL( request.url() );
    // A worker that runs a site's code fetches it from the platform's CDN. That
    // is a script by another route: what it renders or redirects is still to come.
    return url.origin === pageOrigin || ( request.method() === 'GET' && /\.m?js$/i.test( url.pathname ) );
  } catch {
    return false;
  }
}

/** A finished request, or one whose web worker closed on it: its lifetime, and until when it could hold quiet. */
interface SettledRequest { request: Request; issued: number; settled: number; until: number; workerClosed?: boolean }

/** What the page's traffic ledger tracks: what is still outstanding, what last moved. */
interface PageTrafficLedger {
  activeTime(): number;
  /** Render-affecting requests seen but not yet finished, with when each started. */
  renderActive: Map< Request, number >;
  /** When a render-affecting request last started or finished. */
  lastRenderActivity: number;
  /** Open media requests not yet proven ready by their element. */
  pendingMedia: Map< Request, number >;
  /** When a render-affecting data (fetch/xhr) request last started or finished. */
  lastRenderData?: number;
  /** When a script or a data read, of any origin, last finished: code that may only now react to scrolling. */
  lastArrival?: number;
  /** Data (fetch/xhr) responses seen but not yet landed, any origin, with when each started. */
  pendingData: Map< Request, number >;
  /** The render-affecting request that finished last. Evidence only: no wait reads it. */
  lastRender?: SettledRequest;
  /** The finished data request that could hold quiet the longest. Evidence only. */
  lastData?: SettledRequest;
  /** Whether the last render-readiness wait ran out of time. */
  renderDeadline?: boolean;
  isTelemetry( request: Request ): boolean;
  workerEvidence: ClosedWorkerRequests[ 'evidence' ];
}

const trafficLedgers = new WeakMap< Page, PageTrafficLedger >();

/**
 * The page's live traffic ledger, installed on first use and kept for the
 * page's lifetime. Quiet is provable only against traffic seen from the
 * start: Playwright emits `request` once, so a request already in flight when
 * the ledger is installed is invisible to it until it finishes — install at
 * page creation ([[reportReadiness]] and [[observePageTraffic]]) and the whole
 * navigation counts. [[waitForNetworkQuiet]] takes the ledger path only for
 * pages that already have one, for exactly that reason; everything else —
 * including pages without request events — falls back to raw `networkidle`,
 * whose in-flight tracking Playwright owns from navigation.
 */
function trafficLedger( page: Page, telemetry?: TelemetryRequest ): PageTrafficLedger | null {
  if ( ! page.on || ! page.off ) return null;
  const existing = trafficLedgers.get( page );
  if ( existing ) return existing;
  const affectsRender = ( request: Request ) => requestAffectsRenderedContent( page, request );
  const isDataRequest = ( request: Request ) => [ 'fetch', 'xhr' ].includes( request.resourceType() );
  const isTelemetry = ( request: Request ) => {
    try { return telemetry?.( request.url() ) === true; } catch { return false; }
  };
  const ledger: PageTrafficLedger = {
    activeTime: () => sourceGovernorFor( page.context(), page.url() )?.activeTime() ?? Date.now(),
    renderActive: new Map(), lastRenderActivity: Date.now(), pendingMedia: new Map(), pendingData: new Map(), isTelemetry,
    workerEvidence: request => closedWorkers.evidence( request ),
  };
  const onRequest = ( request: Request ) => {
    if ( isTelemetry( request ) ) return;
    if ( request.resourceType() === 'media' ) ledger.pendingMedia.set( request, Date.now() );
    if ( affectsRender( request ) ) { ledger.lastRenderActivity = Date.now(); ledger.renderActive.set( request, ledger.lastRenderActivity ); if ( isDataRequest( request ) ) ledger.lastRenderData = ledger.lastRenderActivity; }
    if ( isDataRequest( request ) ) ledger.pendingData.set( request, Date.now() );
  };
  const settle = ( request: Request, workerClosed = false ) => {
    if ( isTelemetry( request ) ) return;
    const mediaIssued = ledger.pendingMedia.get( request );
    ledger.pendingMedia.delete( request );
    const settled = Date.now();
    if ( request.resourceType() === 'script' || ( isDataRequest( request ) && request.method() === 'GET' ) ) ledger.lastArrival = settled;
    const closed = workerClosed ? { workerClosed } : {};
    // A worker can close because the page left its origin, so ask the ledger, not the page's current URL.
    if ( mediaIssued !== undefined || ( workerClosed ? ledger.renderActive.has( request ) : affectsRender( request ) ) ) {
      ledger.lastRender = { request, issued: mediaIssued ?? ledger.renderActive.get( request ) ?? settled, settled, until: settled, ...closed };
      ledger.renderActive.delete( request );
      ledger.lastRenderActivity = settled;
      if ( isDataRequest( request ) ) ledger.lastRenderData = settled;
    }
    const issued = ledger.pendingData.get( request );
    if ( issued === undefined ) return;
    ledger.pendingData.delete( request );
    const until = Math.min( settled, dataHoldExpiry( request, issued ) );
    if ( ! ledger.lastData || until >= ledger.lastData.until ) ledger.lastData = { request, issued, settled, until, ...closed };
  };
  // Playwright never settles what a closed worker left open, so the worker's end settles it here.
  const settleClosedWorkers = () => {
    for ( const request of closedWorkers.take( new Map( [ ...ledger.pendingData, ...ledger.renderActive, ...ledger.pendingMedia ] ) ) ) settle( request, true );
  };
  const closedWorkers = watchClosedWorkerRequests( page, settleClosedWorkers );
  const onSettled = ( request: Request ) => { settle( request ); settleClosedWorkers(); };
  page.on( 'request', onRequest );
  page.on( 'requestfinished', onSettled );
  page.on( 'requestfailed', onSettled );
  trafficLedgers.set( page, ledger );
  return ledger;
}

/**
 * A readiness bound whose clock stops while `held()` is true: the page is
 * waiting on this capture's own origin limiter, not on the source, so that
 * time is not the source's to spend. Bounded by [[LIMITER_HOLD_BOUND_MS]].
 */
function readinessClock( timeoutMs: number, held: () => boolean, activeTime: () => number ): { expired(): boolean; remaining(): number } {
  const started = activeTime();
  let spent = 0;
  let last = started;
  const tick = () => {
    const now = activeTime();
    if ( ! held() ) spent += now - last;
    last = now;
    return now;
  };
  return {
    expired: () => {
      const now = tick();
      return spent >= timeoutMs || now - started >= timeoutMs + LIMITER_HOLD_BOUND_MS;
    },
    remaining: () => {
      const now = tick();
      return Math.max( 0, Math.min( timeoutMs - spent, started + timeoutMs + LIMITER_HOLD_BOUND_MS - now ) );
    },
  };
}

/** Requests the page issued that can mount content and that the capture's limiter still holds. */
function ledgerHeldByLimiter( ledger: PageTrafficLedger ): boolean {
  for ( const request of ledger.pendingData.keys() ) if ( sourceRequestHeld( request ) ) return true;
  for ( const request of ledger.renderActive.keys() ) {
    if ( request.resourceType() === 'script' && sourceRequestHeld( request ) ) return true;
  }
  return false;
}

/**
 * Poll the ledger until quiet holds or the bound is spent. Time the
 * capture's own limiter holds the page's data or script requests does not
 * spend the bound (see [[readinessClock]]).
 */
async function awaitQuiet( ledger: PageTrafficLedger, quietMs: number, timeoutMs: number ): Promise< 'quiet' | 'deadline' > {
  const clock = readinessClock( timeoutMs, () => ledgerHeldByLimiter( ledger ), ledger.activeTime );
  while ( ! clock.expired() ) {
    if ( ledger.pendingMedia.size ) {
      await probeMediaReadiness( ledger, Math.max( 1, Math.min( 50, clock.remaining() ) ) );
      if ( clock.expired() ) break;
    }
    if ( networkQuiet( ledger, quietMs ) ) return 'quiet';
    await new Promise( resolve => setTimeout( resolve, Math.min( 50, Math.max( 1, clock.remaining() ) ) ) );
  }
  return 'deadline';
}

/** Check only frames with open media, within the remaining wait budget. */
async function probeMediaReadiness( ledger: PageTrafficLedger, timeoutMs: number ): Promise<void> {
  const byFrame = new Map< Frame, Request[] >();
  for ( const request of ledger.pendingMedia.keys() ) {
    let frame: Frame;
    try { frame = request.frame(); } catch { continue; }
    const requests = byFrame.get( frame ) ?? [];
    requests.push( request );
    byFrame.set( frame, requests );
  }
  await Promise.all( [ ...byFrame ].map( async ( [ frame, requests ] ) => {
    // Use the player-swap first-frame criterion. If the element cannot be
    // matched (e.g. an inaccessible frame or detached element), keep the
    // request holding until it settles or the wait reaches its usual bound.
    const ready = await withEvaluateTimeout( frame.evaluate( () => {
      const sources = new Map<string, boolean>();
      for ( const media of document.querySelectorAll<HTMLMediaElement>( 'video, audio' ) ) {
        if ( ! media.currentSrc ) continue;
        const url = media.currentSrc.split( '#' )[ 0 ];
        // A buffering range can lower readyState after playback already showed a frame.
        const hasFrame = media.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA || media.played.length > 0;
        sources.set( url, ( sources.get( url ) ?? true ) && ( !! media.error || hasFrame ) );
      }
      return [ ...sources ].filter( ( [ , ready ] ) => ready ).map( ( [ url ] ) => url );
    } ), timeoutMs ).catch( orElse<string[]>( [] ) );
    const sources = new Set( ready );
    for ( const request of requests ) {
      for ( let hop: Request | null = request; hop; hop = hop.redirectedFrom() ) {
        if ( sources.has( hop.url().split( '#' )[ 0 ] ) ) { ledger.pendingMedia.delete( request ); break; }
      }
    }
  } ) );
}

/**
 * Open media holds only until its element can render (or has failed). A media
 * request that settles while still holding starts a quiet window for decoding;
 * one already released by its element does not.
 *
 * Otherwise quiet needs two things. No render-affecting request event for the quiet
 * window — that includes same-origin fetch/xhr, so a hydration fetch from the
 * page's own origin holds the wait from its start to its landing. And no
 * `fetch`/`xhr` response of any origin still pending, so a hydration response
 * from an embedded widget's origin is never raced either. A pending response
 * holds only for the readiness bound from its own start: a request whose
 * lifecycle events are lost (under request interception, a continued
 * cross-origin conversion POST can emit no response, finished or failed
 * event) would otherwise hold every later wait on the page for its lifetime.
 * A request whose web worker is proven gone stops holding when the worker goes
 * (see closed-worker-requests.ts).
 * What may pass unnoticed is cross-origin chatter that is merely frequent
 * (analytics beacons): only its pending responses hold, its completed ones do
 * not reopen the window — the concurrent DOM-quiescence step is what catches
 * whatever a completed or late response renders. Declared telemetry (see
 * [[observePageTraffic]]) is outside the ledger entirely: its endpoint may
 * hold a beacon open past any bound, and nothing renders from it.
 */
function networkQuiet( ledger: PageTrafficLedger, quietMs: number ): boolean {
  if ( ledger.renderActive.size !== 0 || ledger.pendingMedia.size !== 0 ) return false;
  const now = Date.now();
  for ( const [ request, issued ] of ledger.pendingData ) if ( now < dataHoldExpiry( request, issued ) ) return false;
  return now - ledger.lastRenderActivity >= quietMs;
}

/**
 * When a pending data request stops holding quiet. One still queued in the
 * capture's own limiter has not reached the source; its bound starts when the
 * limiter releases it.
 */
function dataHoldExpiry( request: Request, issued: number ): number {
  return sourceRequestHeld( request ) ? Infinity : ( sourceRequestReleasedAt( request ) ?? issued ) + READINESS_BOUND_MS;
}

/** A request's URL as evidence: no credentials, query or fragment, and bounded. */
function recordedRequestUrl( value: string ): string {
  try {
    const url = new URL( value );
    if ( url.protocol === 'data:' ) return 'data:';
    url.username = url.password = url.search = url.hash = '';
    return url.href.slice( 0, 200 );
  } catch {
    return '';
  }
}

/**
 * Name what held a wait that just ended (see [[SettleOutcome.held]]). Reads
 * the ledger the wait itself polled, after it resolved, so it cannot change it.
 */
function heldRequests( ledger: PageTrafficLedger, reason: SettleOutcome[ 'reason' ], started: number, quietMs: number ): HeldRequest[] {
  const now = Date.now();
  const describe = ( { request, issued, settled, workerClosed }: { request: Request; issued: number; settled?: number; workerClosed?: boolean } ): HeldRequest => {
    const limiterMs = sourceRequestHeldMs( request );
    const worker = settled === undefined ? ledger.workerEvidence( request ) : undefined;
    // existingResponse() reads Playwright's local state, without waiting or sending a command.
    const responseReceived = settled === undefined ? ( worker?.responseReceived || !! request.existingResponse() ) : undefined;
    return {
      ...worker, ...( responseReceived !== undefined ? { responseReceived } : {} ),
      method: request.method(), type: request.resourceType(), url: recordedRequestUrl( request.url() ),
      ms: ( settled ?? now ) - issued, pending: settled === undefined, ...( limiterMs > 0 ? { limiterMs } : {} ), ...( workerClosed ? { workerClosed } : {} ),
    };
  };
  if ( reason === 'deadline' ) {
    const blocking = new Map( [ ...ledger.renderActive, ...ledger.pendingMedia ] );
    for ( const [ request, issued ] of ledger.pendingData ) if ( now < dataHoldExpiry( request, issued ) ) blocking.set( request, issued );
    if ( blocking.size ) {
      return [ ...blocking ].sort( ( [ , a ], [ , b ] ) => a - b ).slice( 0, HELD_REQUESTS_KEPT ).map( ( [ request, issued ] ) => describe( { request, issued } ) );
    }
  }
  // Nothing in flight blocks quiet: what kept the wait open last is a finished
  // request, or a data request that outlived its bound.
  const last: Array< Omit< SettledRequest, 'settled' > & { settled?: number } > = [];
  if ( ledger.lastRender ) last.push( { ...ledger.lastRender, until: ledger.lastRender.settled + quietMs } );
  if ( ledger.lastData ) last.push( ledger.lastData );
  for ( const [ request, issued ] of ledger.pendingData ) last.push( { request, issued, until: dataHoldExpiry( request, issued ) } );
  const held = last.filter( ( { until } ) => until > started ).sort( ( a, b ) => b.until - a.until )[ 0 ];
  return held ? [ describe( held ) ] : [];
}

/** Whether the page's adapter declared this request telemetry (see [[observePageTraffic]]). */
export function isTelemetryRequest( page: Page, request: Request ): boolean {
  return trafficLedgers.get( page )?.isTelemetry( request ) ?? false;
}

/** The page's scripts still in flight. Code behind one has not run, so what it renders is not on the page. */
export function pendingScripts( page: Page ): string[] {
  return [ ...trafficLedgers.get( page )?.renderActive.keys() ?? [] ].filter( request => request.resourceType() === 'script' ).map( request => recordedRequestUrl( request.url() ) );
}

/** Idle time a page needs, with nothing of its own in flight, before an unfinished load stops counting. */
const IDLE_LOAD_MS = 1_500;

/**
 * Wait for a page that is still building itself after [[waitForStable]] spent
 * its bounds: a script that runs late can place the content, correct it and
 * only then ask for a picture, with gaps between those steps that look quiet.
 *
 * `finishes` says another load of this source reached its `load` event, and
 * `shown` holds the pictures that load displayed. Only then is an unfinished
 * load worth waiting for, and only while the page itself is why: one of its
 * scripts, styles, fonts or script-made pictures is in flight, or its main
 * thread is too busy to sit idle. Media, images in the document and frames have
 * their own checks, so a page they keep loading does not wait here. A picture in
 * `shown` that is requested but not in the document yet is waited for always.
 *
 * Returns what is still outstanding at the bound, or undefined once the page is
 * done. A page that had already loaded costs one read.
 */
export async function waitForLateLoad( page: Page, finishes: boolean, shown: ReadonlySet< string >, timeoutMs: number = SOURCE_DEADLINES.lateLoadMs ): Promise< string | undefined > {
  const ledger = trafficLedgers.get( page );
  if ( ! ledger ) return undefined;
  const started = Date.now();
  const clock = readinessClock( timeoutMs, () => [ ...ledger.renderActive.keys() ].some( sourceRequestHeld ), ledger.activeTime );
  let waited = false;
  let idleMs = 0;
  let busyMs = 0;
  // The page's own clock at the previous read.
  let since = Infinity;
  let outstanding: string | undefined;
  for ( ;; ) {
    const sampled = Date.now();
    // Long tasks, not late timers: a busy host delays timers of an idle page too.
    const state = await withEvaluateTimeout( page.evaluate( async ( { sampleMs, since } ) => {
      let busy = false;
      if ( sampleMs ) {
        const observer = new PerformanceObserver( list => { busy ||= list.getEntries().some( task => task.startTime + task.duration > since ); } );
        observer.observe( { type: 'longtask', buffered: true } );
        await new Promise( resolve => setTimeout( resolve, sampleMs ) );
        observer.disconnect();
      }
      const [ navigation ] = performance.getEntriesByType( 'navigation' ) as PerformanceNavigationTiming[];
      return {
        loaded: document.readyState === 'complete',
        // Its reactions to `load` had no quiet period of their own yet.
        justLoaded: Boolean( navigation?.loadEventEnd ) && performance.now() - navigation.loadEventEnd < 500,
        busy, now: performance.now(),
        media: [ ...document.querySelectorAll( 'video,audio' ) ].some( media => ( media as HTMLMediaElement ).networkState === 2 && ( media as HTMLMediaElement ).readyState < 2 ),
        // currentSrc stays empty until bytes arrive, so list every URL such an image may have requested.
        images: [ ...document.images ].flatMap( image => image.complete ? [] : [ image.currentSrc, image.src,
          ...[ image, ...image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ].flatMap( element => [ ...element.srcset.matchAll( /(?:^|,)\s*([^\s,]\S*[^\s,]|[^\s,])/g ) ].map( match => URL.parse( match[ 1 ], document.baseURI )?.href ?? '' ) ) ] ),
      };
    }, { sampleMs: waited ? 100 : 0, since } ), Math.max( 1_000, clock.remaining() ) ).catch( orElse( null ) );
    const inDocument = new Set( state?.images );
    const own = [ ...ledger.renderActive.keys() ].filter( request => {
      if ( ! [ 'script', 'stylesheet', 'font', 'image' ].includes( request.resourceType() ) || inDocument.has( request.url() ) ) return false;
      try { return request.frame() === page.mainFrame(); } catch { return false; }
    } );
    const missing = own.find( request => shown.has( request.url() ) );
    // Nothing answered: the main thread was busy for the whole read.
    const busy = ! state || state.busy;
    since = state?.now ?? since;
    if ( busy ) busyMs += Date.now() - sampled;
    else if ( ! own.length ) idleMs += Date.now() - sampled;
    const building = finishes && ! state?.loaded && ! state?.media &&
      ( own.length > 0 || ( ! ledger.renderActive.size && ! ledger.pendingMedia.size && idleMs < IDLE_LOAD_MS ) );
    if ( ! missing && ! building ) {
      waited ||= state?.justLoaded === true;
      break;
    }
    if ( ! waited ) reportReadinessMilestone( page, 'late-load-pending' );
    waited = true;
    if ( clock.expired() ) {
      // A script or picture another load did not show can be a tracker that never answers.
      outstanding = missing ? recordedRequestUrl( missing.url() ) : own.length || busyMs <= idleMs ? undefined : 'scripts still running';
      break;
    }
  }
  if ( ! waited ) return undefined;
  if ( ! outstanding ) await settleDocument( page, 'late-layout', { quietMs: 500, timeoutMs: 5_000 } );
  readinessSinks.get( page )?.( 'late-load', { reason: outstanding ? 'deadline' : 'quiet', ms: Date.now() - started } );
  return outstanding;
}

/** Give in-flight data reads one last bounded chance to populate form choices. */
export async function waitForFormChoices( page: Page ): Promise<void> {
  const ledger = trafficLedgers.get( page );
  if ( ! ledger?.renderDeadline ) return;
  // A quiet render needs no extra wait. After a deadline, only same-origin
  // reads already in flight at baseline admission count; new polling, writes
  // and late media must not extend this wait.
  const origin = new URL( page.url() ).origin;
  const reads = [ ...ledger.pendingData.keys() ].filter( request =>
    request.method() === 'GET' && new URL( request.url() ).origin === origin );
  if ( ! reads.length ) return;
  const started = Date.now();
  const clock = readinessClock( READINESS_BOUND_MS, () => reads.some( sourceRequestHeld ), ledger.activeTime );
  // Only recover a missing choice control. Do not move the snapshot of a
  // page that already rendered its choices just because another read is open.
  // Browser form ownership includes controls with a form attribute.
  const formChoiceState = () => !document.forms.length ? 'no-form' :
    [ ...document.querySelectorAll( 'select' ) ].some( select => select.form && select.options.length ) ? 'ready' : 'missing';
  const initial = await withEvaluateTimeout( page.evaluate( formChoiceState ), READINESS_BOUND_MS ).catch( orElse( null ) );
  if ( initial !== 'missing' ) return;
  let lastReadSettled: number | undefined;
  let reason: SettleOutcome['reason'] = 'deadline';
  while ( ! clock.expired() ) {
    const current = await withEvaluateTimeout( page.evaluate( formChoiceState ), Math.max( 1, clock.remaining() ) ).catch( orElse( null ) );
    if ( current === null || current === 'no-form' ) break;
    // Stop when choices change, not at the end of unrelated reads or
    // a second page-wide quiet period. Keep a short grace window when the
    // response handlers schedule a render after requestfinished.
    if ( reads.every( request => !ledger.pendingData.has( request ) ) ) lastReadSettled ??= Date.now();
    if ( current === 'ready' || ( lastReadSettled !== undefined && Date.now() - lastReadSettled >= 500 ) ) {
      reason = 'quiet';
      break;
    }
    await new Promise( resolve => setTimeout( resolve, 50 ) );
  }
  readinessSinks.get( page )?.( 'form-hydration', { reason, ms: Date.now() - started } );
}

/** Run lazy-load work and wait until render-affecting requests become quiet. */
export async function waitForRenderIdle(
  page: Page,
  action: () => Promise< unknown >,
  quietMs: number = 500,
  timeoutMs: number = READINESS_BOUND_MS,
): Promise<void> {
  // The ledger must see the requests `action` starts.
  trafficLedger( page );
  await action();
  await waitForNetworkQuiet( page, 'render-quiet', { quietMs, timeoutMs } );
}

/**
 * Wait until the page's network is provably quiet for `quietMs`, bounded by
 * `timeoutMs`, and report the outcome, with the requests that held it, to the
 * page's readiness sink.
 *
 * This is the bounded network half of [[waitForStable]]. Unlike raw
 * `networkidle`, only requests that can change the rendered document open or
 * hold the quiet window (see [[networkQuiet]]), so a source whose analytics
 * beacons never stop still resolves at its first quiet gap instead of paying
 * the full bound. That predicate is only sound for traffic the page's ledger
 * has seen from before its first navigation, so watched pages
 * ([[reportReadiness]], [[observePageTraffic]]) take it; any other page — and
 * any page without request events — falls back to the raw bounded
 * `networkidle` wait, whose in-flight tracking covers the whole navigation.
 */
export async function waitForNetworkQuiet(
  page: Page,
  wait: string,
  { quietMs = 500, timeoutMs = READINESS_BOUND_MS }: { quietMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const started = Date.now();
  let reason: SettleOutcome['reason'] = 'deadline';
  const ledger = trafficLedgers.has( page ) ? trafficLedger( page ) : null;
  if ( ! ledger ) {
    try {
      await page.waitForLoadState( 'networkidle', { timeout: timeoutMs } );
      reason = 'quiet';
    } catch {
      /* best-effort: without a creation-time ledger quiet cannot be proven —
         spend the bound rather than race a hydration fetch */
    }
  } else {
    reason = await awaitQuiet( ledger, quietMs, timeoutMs );
  }
  if ( ledger && wait === 'render-quiet' ) ledger.renderDeadline = reason === 'deadline';
  const sink = readinessSinks.get( page );
  if ( ! sink ) return;
  const ms = Date.now() - started;
  const held = ledger ? heldRequests( ledger, reason, started, quietMs ) : [];
  sink( wait, { reason, ms, ...( held.length ? { held } : {} ) } );
}

/** How long a landed response gets to render before the sweep measures what it added. */
const DATA_RENDER_MS = 200;

/**
 * Wait for the data the page requested since `since` to land and render, and
 * resolve whether it requested any. Scrolling to the end of a feed asks for its
 * next page, which no height or image shows until the response arrives.
 */
async function waitForRequestedData( page: Page, since: number, timeoutMs: number ): Promise< boolean > {
  const ledger = trafficLedgers.get( page );
  const requested = () => ledger?.lastRenderData !== undefined && ledger.lastRenderData >= since;
  if ( ! ledger || ! requested() ) return false;
  reportReadinessPart( page, 'sweep-data' );
  const landing = () => [ ...ledger.renderActive ].some( ( [ request, issued ] ) => issued >= since && [ 'fetch', 'xhr' ].includes( request.resourceType() ) );
  const clock = readinessClock( Math.min( timeoutMs, READINESS_BOUND_MS ), () => ledgerHeldByLimiter( ledger ), ledger.activeTime );
  while ( ! clock.expired() && ( landing() || Date.now() - ledger.lastRenderData! < DATA_RENDER_MS ) ) await new Promise( resolve => setTimeout( resolve, 50 ) );
  return true;
}

/** Page global counting sweeps and restores; only the latest may move the document. */
const SCROLL_POSE_GENERATION = '__dlaScrollPoseGeneration';

type LazyScrollWindow = Window & {
  __dlaLazyScroller?: { element: HTMLElement; top: number };
  /** When the document or its inner scroller last scrolled; watched from the first restore on. */
  __dlaLastScroll?: { at: number; note: (event: Event) => void };
};

/** A delayed scroll handler reacts within this long of the last scroll. */
const SCROLL_REACTION_MS = 500;

/** Include the swept inner container when proving the observation's top pose. */
export function lazyLoadScrollPose(): { x: number; y: number; innerY: number } {
  const state = (window as LazyScrollWindow).__dlaLazyScroller;
  // innerY is the offset from the scroller's own starting pose, which the sweep restores.
  // On a phone the screen can also be moved within a larger layout viewport: scrollY is 0 there.
  return { x: Math.round(window.scrollX), y: Math.round(window.scrollY + (window.visualViewport?.offsetTop ?? 0)), innerY: Math.round(state ? state.element.scrollTop - state.top : 0) };
}

/** Whether the document has physical overflow in either viewport dimension. */
export async function documentCanScroll(page: Page): Promise<boolean> {
  try {
    const canScroll = await withEvaluateTimeout(page.evaluate(() =>
      document.documentElement.scrollHeight > window.innerHeight ||
      document.documentElement.scrollWidth > window.innerWidth
    ), EVALUATE_GRACE_MS);
    return typeof canScroll === 'boolean' ? canScroll : true;
  } catch {
    // When the document cannot be inspected, preserve scroll-dependent waits.
    return true;
  }
}

/**
 * Sweep the document (or its primary viewport-sized inner scroller when the
 * document cannot scroll), restoring the inner scroller's starting scrollTop.
 * Scroll in 500px increments with 200ms between steps,
 * repeating the sweep until the page stops growing, wait for render-affecting
 * requests to become quiet, then RESTORE the top scroll state and let the
 * resulting transitions settle. Triggers lazy-loaded images so the subsequent
 * screenshot captures actual content instead of placeholders.
 *
 * Restoring the top state matters for scroll-reactive sticky headers: the
 * scroll-through above fades/hides them, and a bare `scrollTo(0, 0)` does NOT
 * un-hide them — the builder's scroll handler only recomputes the at-top state
 * on a real scroll EVENT. So we scroll to top AND dispatch a `scroll` event,
 * then [[settleDocument]] for the restore (and any viewport-entry reveals) to
 * finish. Without this the header is captured faded — the root cause of "blank"
 * Wix nav captures (verified: header section opacity 1 at load → 0 after a bare
 * lazy scroll → back to 1 after scrollTo(0,0)+scroll-event).
 *
 * EVERY scrollTo here is explicit-instant (`behavior: 'instant'` overrides css
 * `html{scroll-behavior:smooth}` per spec). A smooth-scroll site turns a bare
 * scrollTo into a GLIDE that races the capture: the walrus probe measured the
 * restore at scrollY 4 with the is-scrolled header still compressed (h:52)
 * 400ms after scrollTo(0,0)+dispatch — the glide finished DURING the
 * screenshot (after-snap: y 0, h:84), so scroll-reactive chrome captured
 * nondeterministically (32 css px header ghost on the replica side).
 *
 * The sweep re-reads `scrollHeight` on every step rather than sampling it once
 * up front. A page with `loading="lazy"` images or an IntersectionObserver
 * reveal (fade/slide-in sections) GROWS as the sweep passes it — a height
 * sampled before the first step is stale by the last one, so a single pass to
 * a fixed target leaves the newly-added tail off-screen, its reveal never
 * fires, and it serializes in whatever hidden/placeholder state it started in.
 * Worse, that tail differs run to run with exactly when the growth lands
 * relative to the steps, so the SAME document produced a different reveal
 * count on different runs. Reaching the bottom is also not enough on its own:
 * `waitForImages` below can decode an image that is itself what a reveal
 * observer at the tail was waiting on, growing the page again with nothing
 * left to scroll it into view. `settleScroll` alternates a sweep with an image
 * wait and repeats until a round changes nothing, bounded by round count and
 * wall-clock time so a page that grows forever (true infinite scroll) still
 * terminates rather than capturing forever.
 *
 * Resolves with the error that cut preparation short (or null), so a caller
 * that refuses an unproven pose can say why the sweep did not finish.
 */
export async function triggerLazyLoad(page: Page, requireNetworkIdle: boolean = false, options: { expandContent?: boolean } = {}): Promise<string | null> {
  let interruption: string | null = null;
  try {
    reportReadinessPart(page, 'sweep');
    await withEvaluateTimeout(page.evaluate(rememberHiddenAtTop, HIDDEN_AT_TOP_KEY), EVALUATE_GRACE_MS).catch(orElse( undefined ));
    const canScroll = await documentCanScroll(page);
    const hasInnerScroller = await withEvaluateTimeout(page.evaluate((documentScrolls) => {
      const owner = window as LazyScrollWindow;
      delete owner.__dlaLazyScroller;
      if (documentScrolls) return false;
      let primary: HTMLElement | undefined;
      let largestOverflow = 0;
      // The body is a candidate too: with overflow set on both html and body,
      // only html's reaches the viewport and the body scrolls the page itself.
      for (const element of document.querySelectorAll<HTMLElement>('body, body *')) {
        if (!['auto', 'scroll'].includes(getComputedStyle(element).overflowY)) continue;
        const box = element.getBoundingClientRect();
        const visibleWidth = Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0));
        const visibleHeight = Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0));
        if (element.clientWidth < innerWidth * 0.75 || element.clientHeight < innerHeight * 0.75 ||
            visibleWidth < innerWidth * 0.75 || visibleHeight < innerHeight * 0.75) continue;
        const overflow = element.scrollHeight - element.clientHeight;
        if (overflow > largestOverflow) {
          primary = element;
          largestOverflow = overflow;
        }
      }
      if (!primary) return false;
      owner.__dlaLazyScroller = { element: primary, top: primary.scrollTop };
      return true;
    }, canScroll), EVALUATE_GRACE_MS);
    // One page.evaluate call per sweep, given the time it's still allowed to
    // run: `maxMs` here is the REMAINING settle budget, not a fixed per-sweep
    // allowance, so a page that never stops growing can't spend the full
    // per-sweep cap on every one of `settleScroll`'s rounds and blow past the
    // overall budget by a multiple of it.
    // Every in-page step is also bounded from Node: a renderer whose main
    // thread is spinning never answers, so its own budget never fires.
    const sweepToBottom = (maxMs: number, from: number) =>
      withEvaluateTimeout(page.evaluate(
        async ({ step, pauseMs, maxMs, from, poseKey, workKey }) => {
          const started = Date.now();
          // Each step waits for what its scroll scheduled, never longer than
          // `pauseMs`: the rendering update that delivers scroll and
          // IntersectionObserver callbacks, then any short timeout those
          // callbacks set (a debounced reveal). A page without the
          // viewport-work tracker keeps the fixed pause.
          const work = (window as unknown as Record<symbol, ViewportWork | undefined>)[Symbol.for(workKey)];
          const scrollAndSettle = async (top: number) => {
            const stepStarted = Date.now();
            work?.arm();
            target.scrollTo({ top, left: 0, behavior: 'instant' });
            if (!work) {
              await new Promise((r) => setTimeout(r, pauseMs));
              return;
            }
            await work.release();
            while (work.pending() > 0 && Date.now() - stepStarted < pauseMs) await work.sleep(16);
          };
          // A later sweep or a pose restore supersedes this one. The driver can
          // stop waiting for this evaluate while the page keeps running it.
          const owner = window as unknown as Record<string, number>;
          const generation = owner[poseKey] = (owner[poseKey] ?? 0) + 1;
          const target = (window as LazyScrollWindow).__dlaLazyScroller?.element ?? window;
          const height = () => target === window ? window.innerHeight : (target as HTMLElement).clientHeight;
          const scrollHeight = () => target === window ? document.documentElement.scrollHeight : (target as HTMLElement).scrollHeight;
          // Scroll anchoring moves the page past content that arrived since the
          // last sweep; that sweep's own end is where the unseen part begins.
          let y = Math.min(from, target === window ? window.scrollY : (target as HTMLElement).scrollTop);
          let total = scrollHeight();
          const initial = total;
          // The viewport already covers the final innerHeight pixels. Walking
          // toward scrollHeight overscrolls a clamped page and sleeps despite
          // revealing nothing, again on every image-settling round.
          let bottom = Math.max(0, total - height());
          while (y < bottom && Date.now() - started < maxMs && owner[poseKey] === generation) {
            // A step taller than the layout viewport (a phone document scaled
            // into a wide window) jumps over content that never intersects, so
            // its viewport-gated loads and entrances never run.
            y = Math.min(y + Math.max(1, Math.min(step, height())), bottom);
            await scrollAndSettle(y);
            total = scrollHeight();
            bottom = Math.max(0, total - height());
          }
          // The natural bottom leaves the last band outside an observer with
          // a negative rootMargin. Give it one extra viewport of scroll space
          // and move the original bottom to mid-viewport, letting the source's
          // own observer reveal it (no guessed classes or synthetic callbacks).
          // Absolute positioning avoids reflowing flex/grid body children.
          if (target === window && Date.now() - started < maxMs && owner[poseKey] === generation) {
            const tail = document.createElement('div');
            tail.style.cssText = `position:absolute!important;top:${total}px!important;left:0!important;width:1px!important;height:${height()}px!important;pointer-events:none!important;visibility:hidden!important;`;
            document.documentElement.appendChild(tail);
            try {
              await scrollAndSettle(Math.max(0, Math.min(total - height() / 2, scrollHeight() - height())));
            } finally {
              tail.remove();
            }
            total = scrollHeight();
          }
          return { initial, total, y };
        },
        { step: 500, pauseMs: 200, maxMs, from, poseKey: SCROLL_POSE_GENERATION, workKey: VIEWPORT_WORK_KEY },
      ), maxMs + EVALUATE_GRACE_MS);
    const deadline = Date.now() + 20_000;
    const settleScroll = async (from: number) => {
      let previousHeight = -1;
      for (let round = 0; round < 10; round++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        reportReadinessPart(page, 'sweep');
        const swept = Date.now();
        const sweep = await sweepToBottom(remaining, from);
        from = sweep?.y ?? from;
        const fed = await waitForRequestedData(page, swept, Math.max(0, deadline - Date.now()));
        reportReadinessPart(page, 'sweep-images');
        await waitForImages(page);
        const stable = sweep?.total === previousHeight;
        if (stable && !fed) break;
        // A sweep the document never outgrew, still at that height once its
        // data and images settled, revealed no tail for another round to reach.
        if (sweep && (stable || sweep.initial === sweep.total) && await withEvaluateTimeout(page.evaluate(
          (expected) => ((window as LazyScrollWindow).__dlaLazyScroller?.element.scrollHeight ?? document.documentElement.scrollHeight) === expected,
          sweep.total,
        ), EVALUATE_GRACE_MS)) break;
        previousHeight = sweep?.total;
      }
    };
    // Best-effort hydration window: the same render-affecting quiet
    // [[waitForStable]] waits on, so perpetual analytics chatter resolves at
    // its first quiet gap instead of always spending the raw-networkidle bound.
    const scrolls = canScroll || hasInnerScroller;
    for ( let pass = 0; pass < 2 && ( scrolls || requireNetworkIdle ); pass++ ) {
      let swept = 0;
      const sweep = async () => {
        if ( scrolls ) await settleScroll( pass === 0 ? Number.MAX_SAFE_INTEGER : 0 );
        swept = Date.now();
        reportReadinessPart(page, 'render-quiet');
      };
      if ( requireNetworkIdle ) {
        await sweep();
        await waitForNetworkQuiet( page, 'render-quiet' );
      } else await waitForRenderIdle( page, sweep );
      // Code that arrived behind the sweep has not seen the page scroll, so a
      // feed it drives never asked for more: pass it once again from the top.
      if ( ! scrolls || ( trafficLedgers.get( page )?.lastArrival ?? 0 ) < swept || Date.now() >= deadline ) break;
    }
    // Dynamic / JS-app content: expand statically-collapsed sections, then wait for known
    // content widgets (reviews / FAQ apps) to populate — so the snapshot captures real
    // content, not an empty placeholder. Both are no-ops on ordinary pages. (See
    // dynamic-content.ts; DISCOVERIES 2026-06-04.)
    if (options.expandContent !== false) {
      reportReadinessPart(page, 'expand-content');
      await withEvaluateTimeout(expandCollapsedContent(page), 30_000);
    }
    reportReadinessPart(page, 'app-widgets');
    await withEvaluateTimeout(waitForAppWidgets(page), 8_000 + EVALUATE_GRACE_MS);
    reportReadinessPart(page, 'late-images');
    await waitForImages(page);
    reportReadinessPart(page, 'embedded-loading');
    await waitForEmbeddedLoadingState(page);
  } catch (error) {
    /* if the page crashes or blocks our script, don't fail the capture */
    interruption = error instanceof Error ? error.message : String(error);
  }
  // The sweep moved the document, so it owes the top pose back even when a
  // step above was interrupted: callers measure and serialize right after
  // this, and a skipped restore left them describing the page parked
  // mid-sweep or at the bottom. An evaluate timeout is not a dead renderer:
  // under load the page answers late and can still be running the sweep
  // the driver stopped waiting for. The restore supersedes that sweep, so it
  // cannot walk the document back down after this returns. Fire a scroll
  // event so scroll-reactive headers recompute their at-top state —
  // scrollTo alone doesn't trigger it.
  try {
    reportReadinessPart(page, 'scroll-restore');
    await restoreTopScrollState(page);
  } catch (error) {
    // An unresponsive page is reported by the caller's pose check.
    const restore = `pose restore failed: ${error instanceof Error ? error.message : String(error)}`;
    interruption = interruption ? `${interruption}; ${restore}` : restore;
  }
  return interruption;
}

/** Fixed controls hidden at the top of the page before it was first scrolled, such as a "back to top" button. */
const HIDDEN_AT_TOP_KEY = '__dlaHiddenAtTop';
const HIDDEN_AT_TOP_TIMEOUT_MS = 4_000;

/** In-page: note the fixed elements that do not paint while the page rests at its top. */
function rememberHiddenAtTop(key: string): void {
  const owner = window as unknown as Record<string, Element[] | undefined>;
  if (owner[key] || window.scrollY !== 0) return;
  owner[key] = [...document.body.querySelectorAll('*')].filter((element) => {
    const style = getComputedStyle(element);
    return style.position === 'fixed' && (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0);
  });
}

/**
 * In-page: wait until those elements are hidden again. Such a control can
 * answer the return to the top most of a second late and then fade, longer
 * than the quiet window. One that stays shown opened for another reason, so
 * it is waited for only once.
 */
async function untilHiddenAtTop({ key, timeoutMs }: { key: string; timeoutMs: number }): Promise<void> {
  const owner = window as unknown as Record<string, Element[] | undefined>;
  const shown = () => (owner[key] ?? []).filter((element) => element.isConnected && element.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  const deadline = performance.now() + timeoutMs;
  while (window.scrollY === 0 && shown().length > 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  const stuck = new Set(shown());
  if (stuck.size > 0) owner[key] = owner[key]!.filter((element) => !stuck.has(element));
}

/**
 * Restore the same top-of-document state used by baseline artifacts and probes.
 *
 * A compact header that a script moves into <body> goes home when its fade ends.
 * On a busy page the top is reached before the header was painted, so no fade
 * runs and it stays there, hidden, until the visitor scrolls again. Scroll once
 * more at a pace its script can follow (down, a step up, back to the top).
 */
export async function restoreTopScrollState(page: Page | Frame): Promise<void> {
  await returnToTop(page);
  for (const pose of ['down', 'up'] as const) {
    if (!await page.evaluate(scrollForStrayed, { pose }).catch(orElse(false))) return;
    await settleDocument(page, 'scroll-restore', { quietMs: SCROLL_REACTION_MS, timeoutMs: 2_000, animations: true });
  }
  await returnToTop(page);
  await page.evaluate(scrollForStrayed, { pose: 'done' as const }).catch(orElse(false));
}

/**
 * In-page: scroll for the elements a script left hidden outside their parent.
 * Those a scroll did not bring home (`done`) rest there and are not tried again.
 */
function scrollForStrayed({ pose }: { pose: 'down' | 'up' | 'done' }): boolean {
  const scope = window as typeof window & { __dlaEntrances?: { strayed: Element[] }; __dlaRestsAway?: WeakSet<Element> };
  const restsAway = scope.__dlaRestsAway ??= new WeakSet();
  const strayed = pose === 'up' ? [] : (scope.__dlaEntrances?.strayed ?? []).filter((element) => !restsAway.has(element));
  if (pose === 'done') for (const element of strayed) restsAway.add(element);
  const bottom = document.documentElement.scrollHeight - window.innerHeight;
  if (pose === 'done' || bottom <= 0 || (pose === 'down' && strayed.length === 0)) return false;
  window.scrollTo({ top: pose === 'down' ? bottom : Math.max(bottom - window.innerHeight / 2, bottom / 2), behavior: 'instant' });
  return true;
}

/** Scroll to the top and wait for what the page's scroll handlers do about it. */
async function returnToTop(page: Page | Frame): Promise<void> {
  // One evaluate, issued first: if the driver stops waiting for it, the page
  // still runs it, in order, before any later measurement.
  const quietMs = await withEvaluateTimeout(page.evaluate(({ poseKey, reactionMs }) => {
    // Supersede any sweep still running in the page before taking the pose.
    const owner = window as unknown as Record<string, number>;
    owner[poseKey] = (owner[poseKey] ?? 0) + 1;
    const overflow = document.documentElement.scrollHeight > window.innerHeight ||
      document.documentElement.scrollWidth > window.innerWidth;
    const scope = window as LazyScrollWindow;
    const inner = scope.__dlaLazyScroller;
    const last = scope.__dlaLastScroll ??= {
      // Scrolls before the first restore went unwatched: assume a recent one.
      at: performance.now(),
      note: (event) => {
        // Not the bare events dispatched below, nor a carousel's own scrolling.
        if (event.isTrusted && (event.target === document || event.target === scope.__dlaLazyScroller?.element)) last.at = performance.now();
      },
    };
    window.addEventListener('scroll', last.note, { capture: true, passive: true });
    // A phone page wider than its screen has a layout viewport larger than the
    // screen. When the page shrinks while parked at its bottom (as the sweep's own
    // tail does), Chromium moves the screen down within that viewport, and
    // window.scrollTo never moves it back: only scrolling to an element does.
    const panned = Math.round(window.visualViewport?.offsetTop ?? 0) !== 0;
    const moved = panned || window.scrollX !== 0 || window.scrollY !== 0 || (!!inner && inner.element.scrollTop !== inner.top) ||
      performance.now() - last.at < reactionMs;
    if (panned) document.documentElement.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    // Source libraries (e.g. MooTools) replace window.Event; use the native factory.
    const scrolled = document.createEvent('Event');
    scrolled.initEvent('scroll', false, false);
    // A handler can mark the page as scrolling and take the mark off once
    // scrolling stops (a hover guard on the body): the bare event is enough.
    const pageClasses = () => `${document.documentElement.className}\n${document.body?.className ?? ''}`;
    const before = pageClasses();
    window.dispatchEvent(scrolled);
    const reacted = pageClasses() !== before;
    if (inner) {
      inner.element.scrollTo({ top: inner.top, behavior: 'instant' });
      const event = document.createEvent('Event');
      event.initEvent('scroll', false, false);
      inner.element.dispatchEvent(event);
    }
    if (reacted) return reactionMs;
    if (!overflow && !inner) return 0;
    return moved ? reactionMs : 200;
  }, { poseKey: SCROLL_POSE_GENERATION, reactionMs: SCROLL_REACTION_MS }), EVALUATE_GRACE_MS);
  // Scroll handlers react within a quiet window after the event; the
  // transitions they start are then settled. A sticky header can drop its
  // scrolled class 250-400 ms after the page reaches the top, so a document
  // that scrolled within SCROLL_REACTION_MS (moved by this restore, or parked
  // at the top by the caller just before it) gets a window that outlasts such
  // a handler. So does one whose handler answered the bare event by changing
  // the page's classes. One already at rest only has that event to answer, and
  // one that cannot scroll gave its handlers nothing new to react to.
  await settleDocument(page, 'scroll-restore', { quietMs, timeoutMs: 2_000, animations: true });
  await withEvaluateTimeout(page.evaluate(untilHiddenAtTop, { key: HIDDEN_AT_TOP_KEY, timeoutMs: HIDDEN_AT_TOP_TIMEOUT_MS }), HIDDEN_AT_TOP_TIMEOUT_MS + EVALUATE_GRACE_MS).catch(orElse( undefined ));
  await waitForFonts(page);
}

/**
 * Whether the page's main thread still answers a trivial evaluate. A renderer
 * stuck in a script loop never does, and every later step would hang with it.
 */
export async function pageResponds(page: Page, ms: number = EVALUATE_GRACE_MS): Promise<boolean> {
  try {
    await withEvaluateTimeout(page.evaluate(() => true), ms);
    return true;
  } catch {
    return false;
  }
}

const EVALUATE_TIMEOUT = 'evaluate timeout after';

/** True when `withEvaluateTimeout` gave up waiting, not when the evaluate itself failed. */
export function isEvaluateTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(EVALUATE_TIMEOUT);
}

/** `isEvaluateTimeout` for a recorded failure, whose text may name the step before the error. */
export function namesEvaluateTimeout(failure: { error: string }): boolean {
  return failure.error.includes(EVALUATE_TIMEOUT);
}

/**
 * Race a page.evaluate promise against a hard timeout. Chatty scripts or
 * hostile origins shouldn't hang the capture indefinitely.
 */
export async function withEvaluateTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`evaluate timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run a probe that resizes the page and restores its viewport. A source script
 * may add a root class at a narrow width and never remove it on widening, so
 * the restored width would otherwise keep a class that a fresh load at that
 * width never has. Hand the capture-width root classes back unchanged.
 */
export async function withRootClassesRestored<T>(page: Page, probe: () => Promise<T>): Promise<T> {
  const before = await withEvaluateTimeout(page.evaluate(() => [[...document.documentElement.classList], [...document.body.classList]]), 1500).catch(orElse( undefined ));
  try {
    return await probe();
  } finally {
    if (before) await withEvaluateTimeout(page.evaluate(([html, body]) => {
      for (const [element, tokens] of [[document.documentElement, html], [document.body, body]] as const) {
        if ([...element.classList].sort().join(' ') !== [...tokens].sort().join(' ')) element.className = tokens.join(' ');
      }
    }, before), 1500).catch(orElse( undefined ));
  }
}

// ---------------------------------------------------------------------------
// Overlay dismissal (takeover modals + cookie/consent banners)
// ===========================================================================
// A source site's takeover modal (ad/newsletter popup) or consent banner gets
// captured as part of the "true" page unless we dismiss it before capture.
// Detection runs in the browser and returns serializable descriptors; the
// scoring/selection below is pure Node so it is unit-testable without a browser.
// ---------------------------------------------------------------------------

/** One fixed/sticky candidate element, as measured in the page. */
export interface OverlayCandidate {
  idx: number;               // matches the in-page data-lib-overlay stamp
  selector: string;          // best-effort CSS path, for logging
  role: string | null;       // role attribute
  ariaModal: boolean;        // aria-modal="true"
  zIndex: number;            // computed z-index, non-numeric → 0
  coverageRatio: number;     // boundingBox area / viewport area, clamped 0..1
  hasBackdrop: boolean;      // a sibling fixed, ≥90%-coverage, semi-opaque layer exists
  vendorHint: boolean;       // id/class matches a popup-vendor pattern
  text: string;              // lowercased textContent, truncated
  ariaLabel: string | null;  // lowercased aria-label
  hasCloseAffordance: boolean; // a visible close control exists in the subtree
  textShare?: number;        // share of the document's rendered text inside it, 0..1
  isLandmark?: boolean;      // semantic site chrome must not be dismissed as a nested overlay
  hasMenu?: boolean;         // holds a navigation menu (nav landmark or a list of ≥3 links)
  nonLinkText?: string;      // lowercased text outside links, truncated (set with hasMenu)
  inViewport?: boolean;      // its box intersects the viewport (false: parked off-screen)
  ariaHidden?: boolean;      // it or an ancestor carries aria-hidden="true"
}

/** Page-global scroll-lock state (one modal locking scroll affects the page). */
export interface ScrollLockState {
  active: boolean;
}

/** What detectOverlays returns: candidates + the page scroll-lock state. */
export interface OverlayDetection {
  candidates: OverlayCandidate[];
  scrollLock: ScrollLockState;
}

/** A candidate that selection decided IS an overlay, with how it scored. */
export interface OverlayTarget {
  idx: number;
  kind: 'takeover' | 'consent' | 'provider-promotion';
  score: number;
  signals: string[];
  selector: string;
  hasCloseAffordance: boolean;
}

/** A record of one overlay we dismissed (returned + logged for observability). */
export interface DismissedOverlay {
  consentBanner?: import('../consent-banner.js').ConsentBanner;
  selector: string;
  method: 'close-click' | 'escape' | 'hide';
  kind: 'takeover' | 'consent' | 'provider-promotion';
  score: number;
  signals: string[];
}

export interface DismissOverlaysOpts {
  /** Max detect→dismiss rounds (stacked overlays). Default 3. */
  maxRounds?: number;
  /** Additional capture viewports to sample before a consent click removes it. */
  consentViewports?: ReadonlyArray<{ width: number; height: number }>;
  /** Called before sampling a different viewport, even if that sample fails. */
  onConsentResize?: () => void;
  /**
   * Which kinds to dismiss. Default: all of them, which is what capture wants.
   * A caller that measures source attribution separately narrows this so the
   * two mechanisms do not consume each other's evidence.
   */
  kinds?: ReadonlyArray<OverlayTarget['kind']>;
}

/** A candidate scoring this or higher is treated as a takeover modal. */
export const OVERLAY_THRESHOLD = 4;

/**
 * Score a candidate from its signals. Pure — the browser supplies the measured
 * descriptor + page scroll-lock state. scroll-lock is applied as a flat +3 to
 * every candidate (page-global evidence that something locked scroll); benign
 * chrome stays ≤3 because it lacks the other signals, so the threshold of 4
 * keeps it. Documented risk: a legitimately full-screen scroll-locking
 * experience (coverage≥90 + lock = 6) would be dismissed.
 */
export function scoreOverlay(
  c: OverlayCandidate,
  scrollLock: ScrollLockState,
): { score: number; signals: string[] } {
  let score = 0;
  const signals: string[] = [];
  if (c.ariaModal || c.role === 'dialog' || c.role === 'alertdialog') {
    score += 3;
    signals.push('dialog');
  }
  if (scrollLock.active) {
    score += 3;
    signals.push('scroll-lock');
  }
  if (c.coverageRatio >= 0.9) {
    score += 3;
    signals.push('coverage>=90');
  } else if (c.coverageRatio >= 0.5) {
    score += 2;
    signals.push('coverage>=50');
  }
  if (c.zIndex >= 100000) {
    score += 2;
    signals.push('z>=1e5');
  } else if (c.zIndex >= 1000) {
    score += 1;
    signals.push('z>=1000');
  }
  if (c.hasBackdrop) {
    score += 1;
    signals.push('backdrop');
  }
  if (c.vendorHint) {
    score += 1;
    signals.push('vendor');
  }
  return { score, signals };
}

/**
 * A looser, separate classifier for cookie/consent banners. They frequently do
 * NOT lock scroll and are thin strips, so they won't clear the takeover score;
 * we flag them by consent keywords / known vendors in their text/aria/selector.
 */
export function isConsentBanner(c: OverlayCandidate): boolean {
  return isConsentNotice(c);
}

/** Hosting-platform acquisition chrome is not authored site content. */
export function isProviderPromotion(c: OverlayCandidate): boolean {
  const hay = `${c.text} ${c.ariaLabel ?? ''} ${c.selector}`;
  return c.coverageRatio < 0.25 && isSourcePromotion(hay);
}

/** A candidate holding at least this share of the document's text is the page itself. */
const PAGE_TEXT_SHARE = 0.9;

/**
 * Decide which candidates are overlays and in what order to dismiss them.
 * Pure. Takeovers (score ≥ threshold) first, highest score first; then consent
 * banners (classified independently of takeover score). Benign chrome is dropped.
 */
export function selectOverlayTargets(d: OverlayDetection): OverlayTarget[] {
  const takeovers: OverlayTarget[] = [];
  const consents: OverlayTarget[] = [];
  const providerPromotions: OverlayTarget[] = [];
  // `?? []` keeps this pure fn total: a partial detection result can't throw
  // (lets the mocked-browser path be a true no-op, and removes a hidden
  // dependency on dismissOverlays' try/catch).
  for (const c of d.candidates ?? []) {
    // Nothing is behind a layer that holds the document's text: it is the page
    // (a password or access gate, say), and removing it leaves an empty document.
    if ((c.textShare ?? 0) >= PAGE_TEXT_SHARE) continue;
    const { score, signals } = scoreOverlay(c, d.scrollLock);
    // Ambient signals alone (page-global scroll-lock + a SIBLING modal's backdrop)
    // can lift benign sticky chrome to the threshold. Require a takeover to either
    // carry its own modal semantics (aria-modal / role=dialog) OR cover a real slice
    // of the viewport — so a small age-gate dialog is still caught while a thin
    // sticky header (no modal role, tiny coverage) is not.
    const hasModalRole = c.ariaModal || c.role === 'dialog' || c.role === 'alertdialog';
    // Consent banners are sometimes rendered inside a site's semantic header.
    // Its combined text then contains the cookie copy, but removing the header
    // also removes the site's logo and navigation. Leave implicit overlay
    // classifications to positioned descendants; explicit dialog semantics
    // still allow a genuine modal landmark to be handled.
    if (c.isLandmark && !hasModalRole) continue;
    // A close control can be an ordinary header/menu descendant (Squarespace
    // headers commonly contain a mobile menu toggle). It is useful after an
    // overlay has been identified, but by itself must not turn the global
    // scroll-lock signal into evidence that this candidate is a takeover.
    // A layer parked wholly outside the viewport (a cart drawer moved off by
    // translate-x-full) or hidden from assistive tech is closed UI, not a layer
    // over the content (#2468). Its full box still scores dialog + coverage, so
    // without this capture and compare would hide authored drawer text.
    const blocksContent = c.inViewport !== false && !c.ariaHidden;
    const hasOverlayEvidence = blocksContent && (
      hasModalRole || c.vendorHint || (c.hasCloseAffordance && c.coverageRatio >= 0.15) ||
      (c.hasBackdrop && c.coverageRatio >= 0.15));
    if (isConsentBanner(c)) {
      consents.push({
        idx: c.idx, kind: 'consent', score, signals: [...signals, 'consent'],
        selector: c.selector, hasCloseAffordance: c.hasCloseAffordance,
      });
    } else if (score >= OVERLAY_THRESHOLD && hasOverlayEvidence) {
      takeovers.push({
        idx: c.idx, kind: 'takeover', score, signals,
        selector: c.selector, hasCloseAffordance: c.hasCloseAffordance,
      });
    } else if (isProviderPromotion(c)) {
      providerPromotions.push({
        idx: c.idx, kind: 'provider-promotion', score, signals: [...signals, 'provider-promotion'],
        selector: c.selector, hasCloseAffordance: c.hasCloseAffordance,
      });
    }
  }
  takeovers.sort((a, b) => b.score - a.score);
  return [...takeovers, ...consents, ...providerPromotions];
}

/**
 * Measure all fixed/sticky candidates in the page, stamp each with
 * data-lib-overlay="<idx>" (and its close control with data-lib-overlay-close)
 * so Node can target them, and return descriptors + the page scroll-lock state.
 */
async function detectOverlays(page: Page): Promise<OverlayDetection> {
  await ensurePageHelpers(page);
  return page.evaluate(() => {
    const globalWithName = globalThis as typeof globalThis & { __name?: (fn: unknown) => unknown };
    if (typeof globalWithName.__name === 'undefined') globalWithName.__name = (fn) => fn;
    const VENDOR = /klaviyo|privy|optinmonster|justuno|sumo|mailchimp|popup|newsletter|subscribe|interstitial/i;
    const SCROLL_LOCK = /(prevent|disable|no)[-_]?(body[-_]?)?scroll|modal[-_]?open|scroll[-_]?lock/i;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const vpArea = vw * vh || 1;
    const cls = (el: Element) => (typeof el.className === 'string' ? el.className : '');
    const visible = (el: Element, style: CSSStyleDeclaration) =>
      window.__dlaPage.visible(el, { geometry: 'none', opacity: 'own' }, { style });

    const lockActive = [document.body, document.documentElement].some((el) => {
      if (!el) return false;
      const cs = getComputedStyle(el);
      if (cs.overflow === 'hidden' || cs.overflow === 'clip' ||
          cs.overflowY === 'hidden' || cs.overflowY === 'clip') return true;
      return SCROLL_LOCK.test(cls(el));
    });

    const inViewport = (r: DOMRect) =>
      Math.min(r.right, vw) - Math.max(r.left, 0) > 0 && Math.min(r.bottom, vh) - Math.max(r.top, 0) > 0;
    const ariaHidden = (el: Element) => !!el.closest('[aria-hidden="true"]');

    const cssPath = (el: Element) => {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : '';
      const c = cls(el).trim() ? '.' + cls(el).trim().split(/\s+/).slice(0, 2).join('.') : '';
      return `${tag}${id}${c}`;
    };

    const CLOSE_SEL =
      '[aria-label*="close" i],[title*="close" i],button[class*="close" i],[data-dismiss],[data-testid*="close" i]';
    // Only a rendered control can close the layer. A close button inside a
    // closed nested dialog (a product gallery's zoom lightbox) is not evidence
    // that its sticky host is a dismissible overlay.
    const findClose = (el: Element): Element | null => {
      const rendered = (b: Element) => window.__dlaPage.visible(b);
      const explicit = Array.from(el.querySelectorAll(CLOSE_SEL)).find(rendered);
      if (explicit) return explicit;
      const btns = Array.from(el.querySelectorAll('button,a,[role="button"]')).filter(rendered);
      return btns.find((b) => {
        const t = (b.textContent || '').trim().toLowerCase();
        return t === '×' || t === '✕' || t === 'x' || t === 'close';
      }) || null;
    };

    const pointerInert = (el: Element): boolean => {
      if (getComputedStyle(el).pointerEvents !== 'none') return false;
      return Array.from(el.querySelectorAll('*')).every((child) =>
        getComputedStyle(child).pointerEvents === 'none');
    };
    const hasBackdrop = (el: Element): boolean => {
      const sibs = el.parentElement ? Array.from(el.parentElement.children) : [];
      return sibs.some((s) => {
        if (s === el) return false;
        const cs = getComputedStyle(s);
        if (cs.position !== 'fixed' || pointerInert(s)) return false;
        const r = s.getBoundingClientRect();
        const cover = (r.width * r.height) / vpArea;
        const op = parseFloat(cs.opacity || '1');
        const bg = cs.backgroundColor || '';
        return cover >= 0.9 && (op < 1 || /rgba?\([^)]*0?\.\d+\s*\)/.test(bg));
      });
    };

    // Site chrome that holds a navigation menu: a nav landmark, or a list whose
    // items carry at least three links (Weebly/jQuery-sticky style headers use a
    // plain <ul> menu inside a positioned div, with no semantic landmark).
    const menuOf = (el: Element): { hasMenu: boolean; nonLinkText?: string } => {
      const hasMenu = !!el.querySelector('nav,[role="navigation"]') ||
        Array.from(el.querySelectorAll('ul,ol')).some((list) =>
          Array.from(list.children).filter((li) => li.tagName === 'LI' && li.querySelector('a[href]')).length >= 3);
      if (!hasMenu) return { hasMenu };
      const clone = el.cloneNode(true) as Element;
      for (const node of Array.from(clone.querySelectorAll('a,script,style,template'))) node.remove();
      return { hasMenu, nonLinkText: (clone.textContent || '').replace(/\s+/g, ' ').toLowerCase().slice(0, 400) };
    };

    const pageTextLength = (document.body?.innerText || '').trim().length;
    const candidates: Array<Record<string, unknown>> = [];
    let idx = 0;
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const cs = getComputedStyle(el);
      if ((cs.position !== 'fixed' && cs.position !== 'sticky') || !visible(el, cs) || pointerInert(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < vw * 0.1 && r.height < vh * 0.1) continue; // drop trackers/badges
      el.setAttribute('data-lib-overlay', String(idx));
      const close = findClose(el);
      if (close) close.setAttribute('data-lib-overlay-close', String(idx));
      candidates.push({
        idx,
        selector: cssPath(el),
        role: el.getAttribute('role'),
        ariaModal: el.getAttribute('aria-modal') === 'true',
        zIndex: parseInt(cs.zIndex, 10) || 0,
        coverageRatio: Math.min(1, (r.width * r.height) / vpArea),
        hasBackdrop: hasBackdrop(el),
        vendorHint: VENDOR.test(`${el.id} ${cls(el)}`),
        text: (el.textContent || '').toLowerCase().slice(0, 400),
        ariaLabel: ((el.getAttribute('aria-label') || '').toLowerCase()) || null,
        hasCloseAffordance: !!close,
        inViewport: inViewport(r),
        ariaHidden: ariaHidden(el),
        ...menuOf(el),
        isLandmark: /^(HEADER|NAV)$/.test(el.tagName) ||
          ['banner', 'navigation', 'contentinfo'].includes((el.getAttribute('role') || '').toLowerCase()),
        textShare: pageTextLength
          ? ((el as HTMLElement).innerText || '').trim().length / pageTextLength
          : 0,
      });
      idx++;
    }
    // Some platforms (including Squarespace) put their cookie notice in normal
    // flow inside a fixed semantic header. The header is overlay-positioned,
    // but the notice itself is static, so the positioned-element scan above
    // cannot safely target it. Add only explicitly labelled/identified consent
    // descendants with a real action control; selection still uses the shared
    // consent classifier and dismissal policy.
    const consentHint = /cookie|consent|gdpr/i;
    for (const el of Array.from(document.querySelectorAll('[aria-label],[class]'))) {
      if (el.hasAttribute('data-lib-overlay')) continue;
      const identity = `${el.getAttribute('aria-label') || ''} ${cls(el)}`;
      if (!consentHint.test(identity) || !el.querySelector('button,[role="button"],input[type="button"],input[type="submit"]')) continue;
      let positionedHost = el.parentElement;
      while (positionedHost && !['fixed', 'sticky'].includes(getComputedStyle(positionedHost).position)) {
        positionedHost = positionedHost.parentElement;
      }
      if (!positionedHost) continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (!visible(el, cs) || r.width < vw * 0.1 || r.height < 24 || r.height > vh * 0.5) continue;
      el.setAttribute('data-lib-overlay', String(idx));
      const close = findClose(el);
      if (close) close.setAttribute('data-lib-overlay-close', String(idx));
      candidates.push({
        idx,
        selector: cssPath(el),
        role: el.getAttribute('role'),
        ariaModal: el.getAttribute('aria-modal') === 'true',
        zIndex: parseInt(cs.zIndex, 10) || 0,
        coverageRatio: Math.min(1, (r.width * r.height) / vpArea),
        hasBackdrop: hasBackdrop(el),
        vendorHint: VENDOR.test(`${el.id} ${cls(el)}`),
        text: (el.textContent || '').toLowerCase().slice(0, 400),
        ariaLabel: ((el.getAttribute('aria-label') || '').toLowerCase()) || null,
        hasCloseAffordance: !!close,
        isLandmark: /^(HEADER|NAV)$/.test(el.tagName) ||
          ['banner', 'navigation', 'contentinfo'].includes((el.getAttribute('role') || '').toLowerCase()),
        textShare: pageTextLength
          ? ((el as HTMLElement).innerText || '').trim().length / pageTextLength
          : 0,
      });
      idx++;
    }
    const consentVendor = /onetrust|cookiebot|usercentrics|termly|osano|trustarc|cookieyes/i;
    for (const host of Array.from(document.querySelectorAll('*'))) {
      if (!host.shadowRoot || host.hasAttribute('data-lib-overlay')) continue;
      if (!consentVendor.test(`${host.id} ${cls(host)}`)) continue;
      const action = Array.from(host.shadowRoot.querySelectorAll('button,[role="button"]')).find((button) => {
        const rect = button.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (!action) continue;
      host.setAttribute('data-lib-overlay', String(idx));
      candidates.push({
        idx,
        selector: cssPath(host),
        role: host.getAttribute('role'),
        ariaModal: false,
        zIndex: parseInt(getComputedStyle(host).zIndex, 10) || 0,
        coverageRatio: 0.2,
        hasBackdrop: false,
        vendorHint: true,
        text: (host.shadowRoot.textContent || '').toLowerCase().slice(0, 400),
        ariaLabel: null,
        hasCloseAffordance: false,
        isLandmark: false,
        textShare: 0,
      });
      idx++;
    }
    return { candidates, scrollLock: { active: lockActive } } as unknown as OverlayDetection;
  });
}

/** Is the stamped overlay still present + visible? */
function overlayPresent(page: Page, idx: number): Promise<boolean> {
  return page.evaluate((i: number) => {
    const el = document.querySelector(`[data-lib-overlay="${i}"]`);
    if (!el) return false;
    const shown = (node: Element) => window.__dlaPage.visible(node, { opacity: 'own' });
    if (el.shadowRoot) {
      const viewport = (window.innerWidth || 1) * (window.innerHeight || 1) || 1;
      return Array.from(el.shadowRoot.querySelectorAll('*')).some((node) => {
        if (!shown(node)) return false;
        const rect = node.getBoundingClientRect();
        return (rect.width * rect.height) / viewport >= 0.12;
      });
    }
    return window.__dlaPage.visible(el, { geometry: 'none', opacity: 'own' });
  }, idx);
}

/** If body/html scroll is still locked, force-unlock it (best-effort). */
function ensureScrollUnlocked(page: Page): Promise<void> {
  return page.evaluate(() => {
    const SCROLL_LOCK = /(prevent|disable|no)[-_]?(body[-_]?)?scroll|modal[-_]?open|scroll[-_]?lock/i;
    const isLocked = (el: HTMLElement) => {
      const cs = getComputedStyle(el);
      return cs.overflow === 'hidden' || cs.overflow === 'clip' ||
             cs.overflowY === 'hidden' || cs.overflowY === 'clip';
    };
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      (el as HTMLElement).style.overflow = '';
      // Strip only KNOWN single-purpose scroll-lock classes (safe to remove).
      if (typeof el.className === 'string') {
        el.className = el.className.split(/\s+/).filter((c) => c && !SCROLL_LOCK.test(c)).join(' ');
      }
      // If a lock survives (inline !important, or an unrecognized lock class), force it
      // open via an important inline override rather than brute-force-removing site
      // classes — removing a class that also drives styling would corrupt carried HTML.
      if (isLocked(el as HTMLElement)) {
        (el as HTMLElement).style.setProperty('overflow', 'visible', 'important');
      }
    }
  });
}

/** Remove every detection stamp so the captured HTML is clean. */
function cleanupStamps(page: Page): Promise<void> {
  return page.evaluate(() => {
    for (const a of ['data-lib-overlay', 'data-lib-overlay-close', 'data-lib-overlay-consent', 'data-lib-overlay-backdrop']) {
      for (const el of Array.from(document.querySelectorAll(`[${a}]`))) el.removeAttribute(a);
    }
  });
}

/**
 * Last resort: take the stamped overlay out of rendering, and (for takeovers
 * only) a full-viewport sibling backdrop. Scroll-unlock is NOT done here — the
 * orchestrator calls ensureScrollUnlocked after any round that acted (a
 * successful force-hide always sets a method), so duplicating the unlock
 * probe here would be redundant.
 *
 * The overlay is hidden in place (inline important display:none + aria-hidden),
 * never `remove()`d: the element stays a child of the node its runtime put it
 * under, with its subtree intact. Pages built by client frameworks (React,
 * Vue, their builders) keep references to the nodes they rendered; deleting
 * one makes the next framework commit that touches it throw ("Failed to
 * execute 'removeChild' on 'Node'"), which unmounts the whole app — Next.js
 * then replaces the document with its client-error shell and capture saves
 * that shell as the page (#917). Hiding keeps every reference valid.
 *
 * `removeBackdrop` is gated to takeover modals: a consent strip reaching Tier 3
 * could share a parent with a real full-viewport fixed element (hero bg / app
 * shell), and hiding that would leave a hidden copy of it in the carried page.
 */
function forceHideOverlay(page: Page, idx: number, removeBackdrop: boolean, reclaimBottomSpace: boolean): Promise<void> {
  return page.evaluate(({ i, removeBackdrop, reclaimBottomSpace }: { i: number; removeBackdrop: boolean; reclaimBottomSpace: boolean }) => {
    const el = document.querySelector(`[data-lib-overlay="${i}"]`);
    if (el) {
      const reservedHeight = el.getBoundingClientRect().height;
      const hide = (node: Element) => {
        const style = (node as HTMLElement).style;
        style.setProperty('display', 'none', 'important');
        node.setAttribute('aria-hidden', 'true');
      };
      if (removeBackdrop) {
        const vpArea = (window.innerWidth || 1) * (window.innerHeight || 1) || 1;
        const parent = el.parentElement;
        if (parent) {
          for (const s of Array.from(parent.children)) {
            if (s === el) continue;
            const cs = getComputedStyle(s);
            const r = s.getBoundingClientRect();
            if (cs.position === 'fixed' && (r.width * r.height) / vpArea >= 0.9) hide(s);
          }
        }
      }
      hide(el);
      if (reclaimBottomSpace && document.body.style.paddingBottom && Math.abs(parseFloat(getComputedStyle(document.body).paddingBottom) - reservedHeight) < 1) {
        document.body.style.removeProperty('padding-bottom');
      }
    }
  }, { i: idx, removeBackdrop, reclaimBottomSpace });
}

/**
 * Click a consent banner's accept/reject control (preferring reject/decline).
 * Stamps the chosen control so Node can issue a real, trusted click. Returns
 * whether a control was found + clicked.
 */
async function clickConsentControl(page: Page, idx: number): Promise<boolean> {
  const found = await page.evaluate((i: number) => {
    const root = document.querySelector(`[data-lib-overlay="${i}"]`);
    if (!root) return false;
    const ACCEPT = /^(reject|decline|deny|accept|agree|got it|allow|ok)\b/i;
    const ctrls = Array.from((root.shadowRoot || root).querySelectorAll('button,a,[role="button"]'));
    const prefer = ctrls.find((b) => /^(reject|decline|deny)\b/i.test((b.textContent || '').trim()));
    const chosen = prefer || ctrls.find((b) => ACCEPT.test((b.textContent || '').trim()));
    if (!chosen) return false;
    chosen.setAttribute('data-lib-overlay-consent', String(i));
    return true;
  }, idx);
  if (!found) return false;
  try {
    const host = page.locator(`[data-lib-overlay="${idx}"]`);
    const reject = host.getByRole('button', { name: /^(deny|reject|decline)\b/i });
    const accept = host.getByRole('button', { name: /^(accept all|accept|agree|allow|got it|ok)\b/i });
    if (await reject.count()) await reject.first().click({ timeout: 1500 });
    else if (await accept.count()) await accept.first().click({ timeout: 1500 });
    else await host.locator('[data-lib-overlay-consent]').click({ timeout: 1500 });
    if (await overlayPresent(page, idx) && await accept.count()) await accept.first().click({ timeout: 1500 });
    for (let attempt = 0; attempt < 15; attempt++) {
      if (!(await overlayPresent(page, idx))) return true;
      await page.waitForTimeout(100);
    }
    return !(await overlayPresent(page, idx));
  } catch {
    return false;
  }
}

/** Attempt to dismiss one target; returns the method that worked, or null. */
async function dismissOne(
  page: Page,
  t: OverlayTarget,
): Promise<DismissedOverlay['method'] | null> {
  // Skip if already gone (e.g. removed by a sibling's close handler).
  if (!(await overlayPresent(page, t.idx))) return null;
  // Associate explicit sibling backdrops before a handler hides them. Do not
  // infer a backdrop from a full-screen box alone (it could be a real hero).
  await page.evaluate((idx: number) => {
    const node = document.querySelector(`[data-lib-overlay="${idx}"]`);
    for (const sibling of Array.from(node?.parentElement?.children ?? [])) {
      if (sibling !== node && /backdrop|overlay-mask/i.test(`${sibling.id} ${sibling.className}`) && !sibling.textContent?.trim() && !sibling.querySelector('img,video,a,button,input')) {
        sibling.setAttribute('data-lib-overlay-backdrop', String(idx));
      }
    }
  }, t.idx);
  // Consent banners: their accept/reject control IS the dismissal (and rarely a
  // close ×), so try it before the generic close affordance.
  if (t.kind === 'consent') {
    if (await clickConsentControl(page, t.idx)) {
      if (!(await overlayPresent(page, t.idx))) return 'close-click';
    }
  }
  // Tier 1 — graceful close: a real click fires the site's handler, which
  // releases its own scroll-lock.
  if (t.hasCloseAffordance) {
    try {
      await page.click(`[data-lib-overlay-close="${t.idx}"]`, { timeout: 1500 });
      if (!(await overlayPresent(page, t.idx))) return 'close-click';
    } catch {
      /* fall through to the next tier */
    }
  }
  // Tier 2 — Escape (many modal libraries close on it).
  try {
    await page.keyboard.press('Escape');
    if (!(await overlayPresent(page, t.idx))) return 'escape';
  } catch {
    /* fall through to the next tier */
  }
  // Tier 3 — hide in place + unlock (last resort). Backdrop hiding is gated to
  // takeovers: a consent strip could share a parent with a real full-screen
  // fixed element we must not neutralize.
  try {
  await forceHideOverlay(page, t.idx, t.kind === 'takeover', t.kind === 'provider-promotion');
    if (!(await overlayPresent(page, t.idx))) return 'hide';
  } catch {
    /* give up on this overlay */
  }
  return null;
}

/**
 * Read intent while the banner and its rendered controls are still visible.
 *
 * The banner's elements stay on one in-page probe (`consent-banner-facts.ts`);
 * Node chooses its controls, prose, surface and presentation between evaluates
 * (`consent-banner-decisions.ts`).
 */
async function readConsentBanner(page: Page, target: OverlayTarget): Promise<import('../consent-banner.js').ConsentBanner | undefined> {
  const viewportWidth = page.viewportSize()?.width;
  const probe = await page.evaluateHandle(createConsentBannerProbe, target.idx) as JSHandle<ConsentBannerProbe>;
  try {
    const facts = await probe.evaluate(collectConsentElementFacts);
    if (!facts) return;
    const controls = chooseConsentControls(facts.elements, facts.documentHref);
    if (!controls) return;
    const prose = chooseConsentProse(facts.elements, controls);
    const text = (await probe.evaluate(collectConsentText, { remove: prose.remove, pad: prose.pad })).replace(/\s+/g, ' ').trim();
    if (!text) return;
    const geometry = await probe.evaluate(collectConsentGeometry, consentGeometryRequest(facts.elements, controls, prose));
    return consentBannerFromFacts({ elements: facts.elements, controls, prose, text, geometry, viewportWidth, selector: target.selector });
  } finally {
    await probe.dispose().catch(orElse(undefined));
  }
}

/**
 * Once consent is given, on this page or an earlier one, a consent platform shows
 * a floating settings button in its shadow host instead of the banner. Export
 * drops that host, so the rendered source must not show it either. A host that
 * draws nothing yet, or anything larger, may still be bringing up its banner.
 */
async function hideConsentSettingsButton(page: Page): Promise<void> {
  await page.evaluate(({ source, flags }) => {
    const vendor = new RegExp(source, flags);
    for (const host of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      if (!host.shadowRoot || !vendor.test(`${host.id} ${host.className}`)) continue;
      const boxes = Array.from(host.shadowRoot.querySelectorAll('*'), (node) => node.getBoundingClientRect()).filter((box) => box.width > 0 && box.height > 0);
      if (boxes.length > 0 && boxes.every((box) => box.width <= 100 && box.height <= 100)) host.style.setProperty('display', 'none', 'important');
    }
  }, { source: CONSENT_VENDOR_RE.source, flags: CONSENT_VENDOR_RE.flags });
}

/**
 * Best-effort: detect and dismiss takeover modals + consent banners before
 * capture. NEVER throws — a dismissal failure must not fail a capture. Bounded
 * by maxRounds; re-detects each round to clear stacked/late overlays.
 */
export async function dismissOverlays(
  page: Page,
  opts: DismissOverlaysOpts = {},
): Promise<DismissedOverlay[]> {
  const maxRounds = opts.maxRounds ?? 3;
  const dismissed: DismissedOverlay[] = [];
  try {
    for (let round = 0; round < maxRounds; round++) {
      const detection = await withEvaluateTimeout(detectOverlays(page), 4000);
      const kinds = opts.kinds;
      const targets = selectOverlayTargets(detection).filter((t) => !kinds || kinds.includes(t.kind));
      if (targets.length === 0) break;
      let acted = 0;
      for (const t of targets) {
        const consentBanner = t.kind === 'consent'
          ? await withEvaluateTimeout(readConsentBanner(page, t), 4000).catch(orElse( undefined )) : undefined;
        const presentation = consentBanner?.presentation;
        const consentViewports = opts.consentViewports;
        if (presentation && consentViewports?.length) await withRootClassesRestored(page, async () => {
          const original = page.viewportSize();
          // Node owns both bounds: hostile source timers cannot extend the probe.
          const deadline = Date.now() + 4000;
          let resizes = 0;
          const layouts = presentation.layout ?? [];
          const sampleAt = async (viewport: { width: number; height: number }) => {
            if (resizes >= 32 || Date.now() >= deadline) return undefined;
            resizes++;
            opts.onConsentResize?.();
            await withEvaluateTimeout(page.setViewportSize(viewport), Math.max(1, deadline - Date.now()));
            // A framework can move the banner to its new layout a few frames after
            // the resize event, which is dispatched with the next frame: a sample
            // counts once a later read agrees with it.
            await withEvaluateTimeout(page.evaluate(() => new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            })), Math.max(1, deadline - Date.now()));
            const read = () => withEvaluateTimeout(readConsentBanner(page, t), Math.max(1, deadline - Date.now()));
            let sample = await read();
            for (let settled = false; !settled && Date.now() < deadline;) {
              await page.waitForTimeout(SETTLE_WINDOWS.consentLayoutQuietMs);
              const next = await read();
              settled = JSON.stringify(next) === JSON.stringify(sample);
              sample = next;
            }
            const layout = sample?.presentation?.layout?.[0];
            if (layout) layouts.push(layout);
            return layout;
          };
          try {
            for (const viewport of consentViewports) {
              if (viewport.width !== original?.width) await sampleAt(viewport);
            }
            while (resizes < 32 && Date.now() < deadline) {
              const ordered = [...layouts].sort((a, b) => a.min_width! - b.min_width!);
              const fluid = fluidConsentShapes(layouts);
              const index = ordered.findIndex((high, i) => i > 0
                && !sameConsentLayout(ordered[i - 1], high, fluid) && high.min_width! - ordered[i - 1].max_width! > 1);
              if (index < 0) break;
              // Keep actual observations on both sides, never a guessed midpoint.
              // Re-sort each time: an intermediate sample may reveal a third layout.
              const width = Math.floor((ordered[index - 1].max_width! + ordered[index].min_width!) / 2);
              if (!await sampleAt({ width, height: original?.height ?? consentViewports[0].height })) break;
            }
          } catch {
            // A bounded, best-effort probe keeps the observations already made.
          } finally {
            if (original && resizes > 0) await withEvaluateTimeout(page.setViewportSize(original), 1000);
          }
        });
        if (consentBanner?.presentation?.layout) consentBanner.presentation.layout = mergeConsentLayouts(consentBanner.presentation.layout);
        const method = await withEvaluateTimeout(dismissOne(page, t), 10_000);
        if (method) {
          // Retain node identity across re-detection rounds. Never remove live
          // framework-owned nodes: the serializer consumes this evidence on a clone.
          await page.evaluate(({ idx, kind, selector, method }) => {
            const node = document.querySelector(`[data-lib-overlay="${idx}"]`);
            const evidence = JSON.stringify({ kind, selector, method, removable: kind !== 'takeover' });
            node?.setAttribute('data-lib-dismissed-overlay', evidence);
            for (const backdrop of document.querySelectorAll(`[data-lib-overlay-backdrop="${idx}"]`)) backdrop.setAttribute('data-lib-dismissed-overlay', evidence);
          }, { idx: t.idx, kind: t.kind, selector: t.selector, method });
          dismissed.push({ selector: t.selector, method, kind: t.kind, score: t.score, signals: t.signals, ...(consentBanner ? { consentBanner } : {}) });
          acted++;
        }
      }
      if (acted > 0) await withEvaluateTimeout(ensureScrollUnlocked(page), EVALUATE_GRACE_MS);
      await withEvaluateTimeout(cleanupStamps(page), EVALUATE_GRACE_MS);
      if (acted === 0) break; // nothing dismissable left; stop early
    }
    if (!opts.kinds || opts.kinds.includes('consent')) await withEvaluateTimeout(hideConsentSettingsButton(page), EVALUATE_GRACE_MS);
  } catch {
    /* best-effort — never fail a capture on overlay dismissal */
  } finally {
    try { await withEvaluateTimeout(cleanupStamps(page), EVALUATE_GRACE_MS); } catch { /* ignore */ }
  }
  return dismissed;
}
