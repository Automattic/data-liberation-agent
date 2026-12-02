// src/lib/screenshot/dynamic-content-facts.ts
//
// In-page collectors for disclosure hydration. Each exported function is
// serialized into the page by page.evaluate / page.evaluateHandle, so it must
// stay self-contained: no imported values or outer bindings. Collectors drive
// and read the live document — activations, mutation observation, restores
// and the write-backs that have to land in the DOM — and return plain facts.
// Every decision over those facts is in dynamic-content-decisions.ts and runs
// in Node between two evaluates. Live element references stay in the page,
// on the probe object `createDisclosureProbe` returns as a JSHandle.
//
import type {
  ClickActivationVerdict,
  ClipStateFact,
  DisclosureCandidateFact,
  ExclusivityFact,
  NormalizationStep,
  PopulatedPairFact,
  PopulatedProbeFact,
  PresentationFact,
  ClickDisclosurePlan,
  RawDisclosureRecord,
  RemainderEntryFact,
  RemainderVerdict,
  ClickActivationFact,
  ExpandControlFact,
  ExpandPanelFact,
} from './dynamic-content-decisions.js';

export interface DisclosureProbeOptions { settleMs: number; labels: string[]; rootSelector: string; escapeBinding: string }

type Candidate = { trigger: HTMLElement; target: HTMLElement; snapshot?: boolean; mounted?: boolean };
type ResolvedPair = { trigger: HTMLElement; panel: HTMLElement };
type PopulatedSnap = {
  expanded: boolean;
  hidden: boolean;
  ariaHidden: string | null;
  inert: boolean;
  text: string | null;
  controls: string;
  parent: HTMLElement | null;
  nodes: Array<{ style: string | null; className: string | null }>;
};
type PreparedEntry = ResolvedPair & { snap: PopulatedSnap };
type RemainderEntry = { member: HTMLElement; component: HTMLElement; baseline: string; geometry: string; effect: boolean };
type OpenedItem = { member: HTMLElement; panel: HTMLElement; open: PresentationFact[] };
type ClickGroup = {
  parent: HTMLElement;
  remainder: boolean;
  members: HTMLElement[];
  initial: string[];
  resting: HTMLElement[];
  retries: Map<HTMLElement, number>;
  startRoute: string;
  startState: unknown;
  opened: OpenedItem[];
  candidate?: OpenedItem | { member: HTMLElement; panel?: undefined; open?: undefined };
};

/**
 * The shared in-page helpers and the live state every disclosure collector
 * works on. Null when the root selector matches nothing.
 */
export function createDisclosureProbe({ settleMs, labels, rootSelector, escapeBinding }: DisclosureProbeOptions) {
  const root = document.querySelector(rootSelector);
  if (!root) return null;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const hasContent = (element: Element) =>
    Boolean((element.textContent || '').trim()) ||
    Boolean(element.querySelector('img,video,audio,picture,svg,canvas'));
  const describe = (element: Element) => ({
    selector: window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ', id: 'target', index: 'if-repeated', escape: 'punctuation' }),
    tag: element.tagName.toLowerCase(),
    ...(element.id ? { id: element.id } : {}),
  });
  const labelOf = (element: Element) => (element.textContent || '').replace(/\s+/g, ' ').trim();
  const describeTrigger = (element: HTMLElement) => {
    const label = (element.getAttribute('aria-label') || labelOf(element)).slice(0, 40);
    return { ...describe(element), ...(label ? { label } : {}) };
  };
  const isCollapseLabel = (text: string) => /^(?:show|read) less\b/.test(text);
  const isExpandToggle = (element: Element) => {
    const text = labelOf(element).toLowerCase();
    return labels.some((label) => text === label || text.startsWith(label));
  };
  const visible = (element: Element) => window.__dlaPage.visible(element);
  const safeToActivate = (element: Element) => {
    if (element.matches('[role="listbox"],[role="combobox"],[role="menu"],[role="menuitem"],[role="option"]')) return false;
    if (element.hasAttribute('aria-haspopup')) return false;
    if (element.closest('nav,[role="navigation"]')) return false;
    const controlled = document.getElementById(element.getAttribute('aria-controls') || '');
    if (controlled?.closest('nav,[role="navigation"]') || controlled?.querySelector('nav,[role="navigation"]')) return false;
    // Keep dialog open states owned by interaction capture in this pass too.
    const dialogSurface = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
    if (controlled?.matches(dialogSurface) || controlled?.querySelector(dialogSurface)) return false;
    if ((element instanceof HTMLButtonElement || element instanceof HTMLInputElement)
      && element.type === 'submit' && element.form) return false;
    if (element.tagName !== 'A') return true;
    const href = (element.getAttribute('href') ?? '').trim();
    return href === '' || href === '#' || href.startsWith('#');
  };
  const scopeOf = (trigger: HTMLElement): HTMLElement => {
    const parent = trigger.parentElement;
    if (parent && parent !== document.body && parent !== document.documentElement) return parent;
    const controlled = document.getElementById(trigger.getAttribute('aria-controls') || '');
    if (controlled) return controlled;
    const previous = trigger.previousElementSibling;
    return previous instanceof HTMLElement ? previous : trigger;
  };
  const currentRoute = () => `${location.pathname}${location.search}`;
  const collapsedToggle = (button: HTMLElement, initial: string) => {
    if (!button.isConnected || button.getAttribute('aria-expanded') === 'true') return false;
    const text = labelOf(button).toLowerCase();
    return !isCollapseLabel(text) && (text === initial || text.startsWith(initial));
  };
  /** Same-document route revert: put the route and history state back with the browser API. */
  const revertRoute = (state: unknown, route: string) => {
    history.pushState(state, '', route);
    window.dispatchEvent(new PopStateEvent('popstate', { state }));
  };
  const allocatePanelId = () => {
    let index = 0;
    while (document.getElementById(`data-blocks-engine-capture-disclosure-panel-${index}`)) index++;
    return `data-blocks-engine-capture-disclosure-panel-${index}`;
  };

  // Populated disclosures: duplicate ids resolve inside the trigger's own parent.
  const matchesIn = (scope: ParentNode, id: string) => Array.from(scope.querySelectorAll<HTMLElement>('[id]')).filter((element) => element.id === id);
  const panelForTrigger = (trigger: HTMLElement): HTMLElement | null => {
    const id = trigger.getAttribute('aria-controls') || '';
    if (!id) return null;
    let scope: HTMLElement | null = trigger.parentElement;
    while (scope) {
      const matches = matchesIn(scope, id);
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) return null;
      if (scope === root || scope === document.body) break;
      scope = scope.parentElement;
    }
    return null;
  };
  const clipped = (element: HTMLElement) => {
    for (let node: HTMLElement | null = element; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0 || node.hasAttribute('hidden')) return true;
      const overflow = style.overflowY || style.overflow;
      if ((overflow === 'hidden' || overflow === 'clip') && node.getBoundingClientRect().height < 1) return true;
    }
    return element.getBoundingClientRect().height < 1;
  };
  const concealmentNodes = (panel: HTMLElement, trigger: HTMLElement) => {
    const nodes = [panel];
    for (let node = panel.parentElement; node && !node.contains(trigger); node = node.parentElement) nodes.push(node);
    return nodes;
  };
  const clipState = (node: HTMLElement): ClipStateFact => {
    const style = getComputedStyle(node);
    return {
      display: style.display,
      opacity: style.opacity,
      // A zero-row grid can clip through an overflow-hidden child rather
      // than the panel itself. The open/close proof still must show that
      // this zero geometry reverses before it is normalized.
      heightZero: node.getBoundingClientRect().height < 1,
      className: node.getAttribute('class') || '',
      inlineDisplay: node.style.display,
      inlineOpacity: node.style.opacity,
    };
  };
  const clusterOf = (trigger: HTMLElement) => {
    let node = trigger.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const triggers = Array.from(node.querySelectorAll<HTMLElement>('[aria-expanded][aria-controls]:not([aria-haspopup])'));
      if (triggers.length >= 2 && triggers.includes(trigger)) return node;
      node = node.parentElement;
    }
    return null;
  };
  const snapshotOf = (trigger: HTMLElement, panel: HTMLElement): PopulatedSnap => ({
    expanded: trigger.getAttribute('aria-expanded') === 'true',
    hidden: panel.hasAttribute('hidden'),
    ariaHidden: panel.getAttribute('aria-hidden'),
    inert: panel.hasAttribute('inert'),
    text: panel.textContent,
    controls: trigger.getAttribute('aria-controls') || '',
    parent: trigger.parentElement,
    nodes: concealmentNodes(panel, trigger).map((node) => ({ style: node.getAttribute('style'), className: node.getAttribute('class') })),
  });
  const resolveLive = (entry: PreparedEntry): ResolvedPair => {
    const controls = entry.snap.controls;
    const parent = entry.snap.parent;
    const trigger = entry.trigger.isConnected
      ? entry.trigger
      : (parent?.isConnected
        ? Array.from(parent.querySelectorAll<HTMLElement>('[aria-controls]')).find((item) => item.getAttribute('aria-controls') === controls)
        : undefined) || entry.trigger;
    const panel = trigger.isConnected ? panelForTrigger(trigger) : null;
    return { trigger, panel: panel || entry.panel };
  };
  const applySnap = (trigger: HTMLElement, panel: HTMLElement, snap: PopulatedSnap) => {
    if (!trigger.isConnected || !panel.isConnected) return;
    trigger.setAttribute('aria-expanded', snap.expanded ? 'true' : 'false');
    if (snap.hidden) panel.setAttribute('hidden', '');
    else panel.removeAttribute('hidden');
    if (snap.ariaHidden === null) panel.removeAttribute('aria-hidden');
    else panel.setAttribute('aria-hidden', snap.ariaHidden);
    panel.toggleAttribute('inert', snap.inert);
    concealmentNodes(panel, trigger).forEach((node, index) => {
      const item = snap.nodes[index];
      if (!item || !node.isConnected) return;
      if (item.style === null) node.removeAttribute('style');
      else node.setAttribute('style', item.style);
      if (item.className === null) node.removeAttribute('class');
      else node.setAttribute('class', item.className);
    });
  };
  const waitExpanded = async (trigger: HTMLElement, want: boolean) => {
    for (let attempt = 0; attempt < 20; attempt++) {
      if ((trigger.getAttribute('aria-expanded') === 'true') === want) return true;
      await wait(50);
    }
    return (trigger.getAttribute('aria-expanded') === 'true') === want;
  };
  const waitClip = async (panel: HTMLElement, wantClipped: boolean) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (panel.isConnected && clipped(panel) === wantClipped) return true;
      await wait(50);
    }
    return panel.isConnected && clipped(panel) === wantClipped;
  };
  const prepared: PreparedEntry[] = [];
  const forceResting = async (entry: PreparedEntry) => {
    const live = resolveLive(entry);
    if (live.trigger.isConnected && (live.trigger.getAttribute('aria-expanded') === 'true') !== entry.snap.expanded) {
      try { live.trigger.click(); } catch { /* the attribute restore below still returns the serialized control */ }
      for (let attempt = 0; attempt < 8 && (live.trigger.getAttribute('aria-expanded') === 'true') !== entry.snap.expanded; attempt++) await wait(50);
    }
    applySnap(live.trigger, live.panel, entry.snap);
    entry.trigger = live.trigger;
    entry.panel = live.panel;
  };
  const restorePrepared = async () => { for (const entry of prepared) await forceResting(entry); };

  // Click disclosures: probe clicks stay in this document.
  type NavigateEventLike = Event & { destination?: { sameDocument?: boolean } };
  const clickNavigation = (window as unknown as { navigation?: EventTarget }).navigation;
  const click = { blocked: false, deadline: 0 };
  const keepClickDocument = (event: Event) => {
    if (!event.cancelable || (event as NavigateEventLike).destination?.sameDocument) return;
    event.preventDefault();
    click.blocked = true;
  };
  // Trap window.open/alert/confirm/prompt during a probe click. A page may
  // freeze one of them (Wix makes `open` non-configurable and non-writable);
  // that method stays untrapped and the navigate/history guards still apply.
  // The returned restore puts back exactly what was replaced.
  const trapBrowserMethods = (onCall: () => void) => {
    const replaced: Array<() => void> = [];
    for (const name of ['open', 'alert', 'confirm', 'prompt'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(window, name);
      const stub = () => { onCall(); return null; };
      try {
        if (!descriptor || descriptor.configurable) {
          Object.defineProperty(window, name, { configurable: true, writable: true, value: stub });
          replaced.push(() => {
            if (descriptor) Object.defineProperty(window, name, descriptor);
            else Reflect.deleteProperty(window, name);
          });
        } else if (descriptor.writable) {
          (window as unknown as Record<string, unknown>)[name] = stub;
          replaced.push(() => { (window as unknown as Record<string, unknown>)[name] = descriptor.value; });
        }
      } catch { /* left untrapped */ }
    }
    return () => { for (const restore of replaced) restore(); };
  };
  const trapHistory = (onCall: () => void) => {
    const pushDescriptor = Object.getOwnPropertyDescriptor(history, 'pushState');
    const replaceDescriptor = Object.getOwnPropertyDescriptor(history, 'replaceState');
    const originalPush = history.pushState;
    const originalReplace = history.replaceState;
    history.pushState = function(...args) { onCall(); return originalPush.apply(this, args); };
    history.replaceState = function(...args) { onCall(); return originalReplace.apply(this, args); };
    return () => {
      if (pushDescriptor) Object.defineProperty(history, 'pushState', pushDescriptor);
      else Reflect.deleteProperty(history, 'pushState');
      if (replaceDescriptor) Object.defineProperty(history, 'replaceState', replaceDescriptor);
      else Reflect.deleteProperty(history, 'replaceState');
    };
  };
  const hookSelector = '[data-action],[data-toggle],[data-target]';
  const nativeSelector = 'a,button,input,select,textarea';
  const interactive = 'a,button,input,select,textarea,summary,details,label,option,[aria-expanded],[aria-haspopup],[role="tab"],[role="option"],[role="radio"],[role="menuitem"],[role="button"]';
  const clickable = (element: HTMLElement) => {
    if (element.closest(`${interactive},nav,[role="navigation"],[data-blocks-engine-capture-local-disclosure],[data-blocks-engine-capture-hydrated-disclosure]`)) return false;
    if (element.querySelector('[aria-expanded],[data-blocks-engine-capture-local-disclosure],details')) return false;
    return element.hasAttribute('onclick') || element.matches(hookSelector) || getComputedStyle(element).cursor === 'pointer';
  };
  const concealed = (member: HTMLElement) => Array.from(member.querySelectorAll<HTMLElement>('*'))
    .filter((node) => hasContent(node) && clipped(node));
  const outermost = (nodes: HTMLElement[]) => nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  const geometry = (component: HTMLElement) => JSON.stringify([component, ...Array.from(component.querySelectorAll('*'))].map(node => {
    const style = getComputedStyle(node);
    return [node.getBoundingClientRect().toJSON(), style.display, style.visibility, style.opacity];
  }));
  // Structure of an item apart from what the export can toggle (class and
  // style) and apart from leaf labels outside the panel: an icon whose glyph
  // flips (`+` to `×`) keeps its closed glyph in the copy.
  const childPath = (ancestor: Element, node: Element) => {
    const path: number[] = [];
    for (let current: Element = node; current !== ancestor && current.parentElement; current = current.parentElement) {
      path.unshift(Array.prototype.indexOf.call(current.parentElement.children, current));
    }
    return path;
  };
  const shape = (element: Element, panelPath: number[]) => {
    const clone = element.cloneNode(true) as Element;
    let panel: Element | undefined = clone;
    for (const index of panelPath) panel = panel?.children[index];
    for (const node of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
      node.removeAttribute('class');
      node.removeAttribute('style');
      if (node.childElementCount === 0 && panel && !panel.contains(node)) node.textContent = '';
    }
    return clone.outerHTML;
  };
  const presentation = (element: HTMLElement): PresentationFact[] => [element, ...Array.from(element.querySelectorAll<HTMLElement>('*'))]
    .map((node) => ({ className: node.getAttribute('class'), style: node.getAttribute('style') }));
  // A runtime that removes and re-adds a class token moves it to the end of
  // the attribute; token order and style spacing are not state.
  const canonical = (element: HTMLElement) => {
    const clone = element.cloneNode(true) as HTMLElement;
    for (const node of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
      const className = node.getAttribute('class');
      if (className !== null) node.setAttribute('class', [...new Set(className.split(/\s+/).filter(Boolean))].sort().join(' '));
      const style = node.getAttribute('style');
      if (style !== null) node.setAttribute('style', style.replace(/\s*([:;,])\s*/g, '$1').replace(/;$/, '').trim());
    }
    return clone.outerHTML;
  };
  const restoreGroup = async (members: HTMLElement[], initial: string[]) => {
    for (const [index, member] of members.entries()) {
      if (canonical(member) === initial[index]) continue;
      try { member.click(); } catch { /* verified below */ }
      for (let attempt = 0; attempt < 40 && canonical(member) !== initial[index]; attempt++) await wait(25);
    }
    if (members.some((member, index) => canonical(member) !== initial[index])) {
      // failure-class: representability:block
      throw new Error(`${describe(members[0]!.parentElement!).selector}: click disclosure group did not return to its baseline`);
    }
  };

  return {
    root, settleMs, escapeBinding,
    wait, hasContent, describe, describeTrigger, labelOf, isCollapseLabel, isExpandToggle, visible, safeToActivate, scopeOf,
    currentRoute, collapsedToggle, revertRoute, allocatePanelId,
    panelForTrigger, clipped, concealmentNodes, clipState, clusterOf, snapshotOf, resolveLive, waitExpanded, waitClip,
    forceResting, restorePrepared,
    clickNavigation, click, keepClickDocument, trapBrowserMethods, trapHistory, hookSelector, nativeSelector,
    clickable, concealed, outermost, geometry, childPath, shape, presentation, canonical, restoreGroup,
    handledToggles: new Set<string>(),
    found: [] as Candidate[],
    mountedPanels: [] as Array<{ trigger: HTMLElement; parent: HTMLElement; panel: HTMLElement }>,
    mountedGroups: [] as Array<[HTMLElement, Array<{ trigger: HTMLElement; parent: HTMLElement; panel: HTMLElement }>]>,
    populated: [] as ResolvedPair[],
    prepared,
    settled: [] as Array<PreparedEntry | undefined>,
    clusters: [] as HTMLElement[],
    pointerGroups: [] as Array<[HTMLElement, HTMLElement[]]>,
    ungrouped: [] as HTMLElement[],
    pending: [] as HTMLElement[],
    solo: [] as HTMLElement[],
    batch: [] as RemainderEntry[],
    inertControls: new Set<HTMLElement>(),
    group: undefined as ClickGroup | undefined,
  };
}

export type DisclosureProbe = NonNullable<ReturnType<typeof createDisclosureProbe>>;

/**
 * Generic ARIA disclosure candidates: aria-expanded + either aria-controls
 * (forward) or a role="region" panel's aria-labelledby back to the trigger
 * (reverse — the pattern a runtime that unmounts closed panels leaves behind,
 * since it never writes aria-controls on the trigger at all), lazily mounted
 * local panels, and visible expand toggles. Null without a root.
 */
export function collectDisclosureCandidates(probe: DisclosureProbe | null): DisclosureCandidateFact[] | null {
  if (!probe) return null;
  const { root, describe, visible, safeToActivate, scopeOf, hasContent, isExpandToggle, handledToggles } = probe;
  const seen = new Set<HTMLElement>();
  const out: Candidate[] = [];
  root
    .querySelectorAll<HTMLElement>('[aria-expanded="false"][aria-controls]:not([aria-haspopup])')
    .forEach((trigger) => {
      const id = trigger.getAttribute('aria-controls') || '';
      const target = id ? document.getElementById(id) : null;
      if (target && target.getAttribute('role') === 'region' && !seen.has(trigger) && safeToActivate(trigger)) {
        seen.add(trigger);
        out.push({ trigger, target });
      }
    });
  root.querySelectorAll<HTMLElement>('[role="region"][aria-labelledby]').forEach((target) => {
    const id = target.getAttribute('aria-labelledby') || '';
    const trigger = id ? (document.getElementById(id) as HTMLElement | null) : null;
    if (
      trigger &&
      !seen.has(trigger) &&
      trigger.getAttribute('aria-expanded') === 'false' &&
      safeToActivate(trigger)
    ) {
      seen.add(trigger);
      out.push({ trigger, target });
    }
  });
  // An aria-expanded control can mount its entire panel on activation,
  // leaving neither a controlled ID nor a region in the resting DOM. Only
  // probe a bounded local item with exactly one disclosure control; an
  // observed new sibling, rather than its label/class, identifies it.
  root.querySelectorAll<HTMLElement>('button[aria-expanded="false"]:not([aria-haspopup]),[role="button"][aria-expanded="false"]:not([aria-haspopup])').forEach(trigger => {
    if (seen.has(trigger) || handledToggles.has(describe(trigger).selector) || !visible(trigger) || !safeToActivate(trigger)) return;
    if (document.getElementById(trigger.getAttribute('aria-controls') || '')) return;
    const target = scopeOf(trigger);
    if (target === trigger || target.querySelectorAll('[aria-expanded]').length !== 1) return;
    seen.add(trigger);
    out.push({ trigger, target, mounted: true });
  });
  const hydrating = new Set(out.filter((candidate) => candidate.mounted || !hasContent(candidate.target)).map((candidate) => candidate.trigger));
  for (const node of root.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    if (hydrating.has(node) || handledToggles.has(describe(node).selector)) continue;
    if (!visible(node) || !safeToActivate(node) || !isExpandToggle(node)) continue;
    out.push({ trigger: node, target: scopeOf(node), snapshot: true });
  }
  probe.found = out;
  return out.map((candidate) => ({ snapshot: Boolean(candidate.snapshot), mounted: Boolean(candidate.mounted), hasContent: hasContent(candidate.target) }));
}

/**
 * Expand each selected candidate independently, capture what it revealed and
 * reclose it before the next one runs. Restores observed content once a
 * runtime's own close-unmount has had `settleMs` to land.
 */
export async function probeDisclosureCandidates(probe: DisclosureProbe, { selected }: { selected: number[] }): Promise<{ records: RawDisclosureRecord[]; hydrated: number; toggles: number }> {
  const { wait, hasContent, describe, describeTrigger, labelOf, isCollapseLabel, visible, currentRoute, collapsedToggle, revertRoute, handledToggles, settleMs, escapeBinding } = probe;
  const records: RawDisclosureRecord[] = [];
  let hydrated = 0;
  let toggles = 0;
  const observed: Array<{ target: HTMLElement; content: string; trigger: HTMLElement }> = [];
  for (const candidate of selected.map((index) => probe.found[index]!)) {
    const { trigger, target } = candidate;
    if (candidate.mounted) {
      handledToggles.add(describe(trigger).selector);
      // This unassociated button is admitted by a local mount/close proof.
      // A closed trigger alone does not prove its siblings survived. Read
      // the resting state before activation and verify it before retaining
      // a hidden panel; never manufacture a replacement baseline DOM.
      const restingState = () => JSON.stringify({
        text: document.body.innerText,
        route: currentRoute(),
        x: scrollX, y: scrollY,
        trigger: trigger.getBoundingClientRect().toJSON(),
        owner: target.getBoundingClientRect().toJSON(),
        controls: Array.from(document.querySelectorAll('input,select,textarea'), node => ({
          value: (node as HTMLInputElement).value,
          checked: node instanceof HTMLInputElement ? node.checked : undefined,
        })),
      });
      const resting = restingState();
      const before = new Set(Array.from(target.children));
      const closedIcons = Array.from(trigger.querySelectorAll('svg')).map(icon => ({ className: icon.getAttribute('class') ?? '', style: icon.getAttribute('style') ?? '' }));
      const route = currentRoute();
      trigger.click();
      let panels: HTMLElement[] = [];
      for (let attempt = 0; attempt < 20; attempt++) {
        panels = Array.from(target.children).filter((child): child is HTMLElement => child instanceof HTMLElement && !before.has(child) && !child.contains(trigger) && hasContent(child) && visible(child));
        if (trigger.getAttribute('aria-expanded') === 'true' && panels.length === 1) break;
        await wait(50);
      }
      const panel = panels.length === 1 && currentRoute() === route && trigger.getAttribute('aria-expanded') === 'true' ? panels[0] : undefined;
      // An observed popup is interaction evidence, even when its opener
      // omitted aria-haspopup. Do not relabel a menu as an editorial region.
      const popup = panel?.matches('[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],[popover]');
      const copy = !popup ? panel?.cloneNode(true) as HTMLElement | undefined : undefined;
      const openIcons = Array.from(trigger.querySelectorAll('svg')).map(icon => ({ className: icon.getAttribute('class') ?? '', style: icon.getAttribute('style') ?? '' }));
      if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
      const deadline = Date.now() + settleMs;
      while (Date.now() < deadline && (trigger.getAttribute('aria-expanded') !== 'false' || panel?.isConnected)) await wait(25);
      if (copy && trigger.getAttribute('aria-expanded') === 'false' && !panel?.isConnected && restingState() === resting) {
        const icons = Array.from(trigger.querySelectorAll('svg'));
        if (icons.length === closedIcons.length && icons.length === openIcons.length) icons.forEach((icon, index) => {
          const closed = closedIcons[index]!, open = openIcons[index]!;
          if ((icon.getAttribute('class') ?? '') !== closed.className || (icon.getAttribute('style') ?? '') !== closed.style) return;
          if (closed.className !== open.className) {
            icon.setAttribute('data-blocks-engine-capture-disclosure-open-class', open.className);
            icon.setAttribute('data-blocks-engine-capture-disclosure-closed-class', closed.className);
          }
          if (closed.style !== open.style) {
            icon.setAttribute('data-blocks-engine-capture-disclosure-open-style', open.style);
            icon.setAttribute('data-blocks-engine-capture-disclosure-closed-style', closed.style);
          }
        });
        probe.mountedPanels.push({ trigger, parent: target, panel: copy });
        hydrated++;
      } else {
        // Serialization cannot treat an unsuccessful live probe as an
        // unchanged baseline. The caller owns the existing viewport failure
        // lifecycle; abort before later probes or write-back.
        if (trigger.getAttribute('aria-expanded') !== 'false' || restingState() !== resting) {
          await (window as unknown as Record<string, () => Promise<void>>)[escapeBinding]();
          const deadline = Date.now() + settleMs;
          while (Date.now() < deadline && (trigger.getAttribute('aria-expanded') !== 'false' || restingState() !== resting)) await wait(25);
        }
        if (trigger.getAttribute('aria-expanded') !== 'false' || restingState() !== resting) {
          // failure-class: representability:profile
          throw new Error(`${describe(trigger).selector}: no unique locally mounted panel with verified baseline restoration`);
        }
        records.push({ status: 'no-dialog', trigger: describeTrigger(trigger), target: describe(target), error: 'No unique locally mounted panel; baseline restoration verified.' });
      }
      continue;
    }
    if (candidate.snapshot) {
      const described = describeTrigger(trigger);
      const describedTarget = describe(target);
      handledToggles.add(described.selector);
      toggles++;
      const beforeHtml = target.outerHTML;
      const initial = labelOf(trigger).toLowerCase();
      const beforeRoute = currentRoute();
      const beforeState = history.state;
      try {
        trigger.click();
      } catch (error) {
        records.push({ status: 'click-failed', trigger: described, target: describedTarget, error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
        continue;
      }
      await wait(60);
      if (currentRoute() !== beforeRoute) {
        try { revertRoute(beforeState, beforeRoute); } catch { /* ignore */ }
        for (let attempt = 0; attempt < 20 && currentRoute() !== beforeRoute; attempt++) await wait(25);
        records.push({ status: 'no-dialog', trigger: described, target: describedTarget });
        break;
      }
      let openedHtml = '';
      for (let attempt = 0; attempt < 20 && !openedHtml; attempt++) {
        const text = labelOf(trigger).toLowerCase();
        if (trigger.getAttribute('aria-expanded') === 'true' || isCollapseLabel(text) || (target.isConnected && target.outerHTML !== beforeHtml)) {
          openedHtml = target.isConnected ? target.outerHTML : beforeHtml;
        } else await wait(50);
      }
      if (!openedHtml) {
        if (target.isConnected && target.outerHTML !== beforeHtml) target.outerHTML = beforeHtml;
        records.push({ status: 'no-dialog', trigger: described, target: describedTarget });
        continue;
      }
      try { trigger.click(); } catch { /* one-way handler: snapshot restore below */ }
      for (let attempt = 0; attempt < 10 && trigger.isConnected && !collapsedToggle(trigger, initial); attempt++) await wait(50);
      if (target.isConnected && !collapsedToggle(trigger, initial)) target.outerHTML = beforeHtml;
      records.push({ status: 'captured', trigger: described, target: describedTarget, html: openedHtml });
      continue;
    }
    try {
      trigger.click();
    } catch (error) {
      records.push({ status: 'click-failed', trigger: describeTrigger(trigger), target: describe(target), error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
      continue;
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      if (trigger.getAttribute('aria-expanded') === 'true' && hasContent(target)) break;
      await wait(50);
    }
    if (trigger.getAttribute('aria-expanded') !== 'true' || !hasContent(target)) {
      records.push({ status: 'no-dialog', trigger: describeTrigger(trigger), target: describe(target) });
      continue;
    }
    const content = target.innerHTML;
    trigger.click();
    for (let attempt = 0; attempt < 10; attempt++) {
      if (trigger.getAttribute('aria-expanded') === 'false') break;
      await wait(50);
    }
    await wait(50);
    observed.push({ target, content, trigger });
  }
  // A runtime like Radix keeps a just-closed panel's children mounted through
  // its exit animation (Presence) and unmounts them only ~200ms LATER. The
  // restore guard below reads a still-mounted panel as "already has content"
  // and skips the write-back — and the pending unmount then deletes the
  // panel's only copy of its content. The most recently closed item always
  // loses this race, which is why the LAST accordion item shipped empty while
  // the rest survived. So wait — bounded, concurrently for all observed panels
  // — for a transient exit mount to clear before restoring. A runtime that
  // never unmounts closed panels runs out the deadline and is left untouched.
  const settleDeadline = Date.now() + settleMs;
  const pending = observed.filter((entry) => hasContent(entry.target));
  while (pending.length > 0 && Date.now() < settleDeadline) {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (!hasContent(pending[i]!.target)) pending.splice(i, 1);
    }
    if (pending.length > 0) await wait(25);
  }
  for (const { target, content, trigger } of observed) {
    if (!hasContent(target)) target.innerHTML = content;
    target.dataset.blocksEngineCaptureHydratedDisclosure = 'true';
    records.push({ status: 'captured', trigger: describeTrigger(trigger), target: describe(target), html: target.outerHTML });
  }
  hydrated += observed.length;
  await wait(100);
  return { records, hydrated, toggles };
}

/** Group retained mounted panels by their item's parent; returns each group's size. */
export function collectMountedGroups(probe: DisclosureProbe): number[] {
  const groups = new Map<HTMLElement, DisclosureProbe['mountedPanels']>();
  for (const entry of probe.mountedPanels) {
    const group = entry.parent.parentElement;
    if (group) groups.set(group, [...(groups.get(group) ?? []), entry]);
  }
  probe.mountedGroups = Array.from(groups);
  return probe.mountedGroups.map(([, entries]) => entries.length);
}

/** Open a group's first item, then its second, and read whether the first closed. */
export async function probeMountedGroups(probe: DisclosureProbe, { groups }: { groups: number[] }): Promise<ExclusivityFact[]> {
  const { wait, settleMs } = probe;
  const facts: ExclusivityFact[] = [];
  for (const index of groups) {
    const entries = probe.mountedGroups[index]![1];
    const first = entries[0]!.trigger;
    const second = entries[1]!.trigger;
    const before = new Set(entries.flatMap(entry => Array.from(entry.parent.children)));
    first.click();
    await wait(60);
    if (first.getAttribute('aria-expanded') !== 'true') {
      facts.push({ firstOpened: false, routeStable: true, secondOpened: false, firstClosed: false });
      continue;
    }
    second.click();
    await wait(60);
    const secondOpened = second.getAttribute('aria-expanded') === 'true';
    facts.push({ firstOpened: true, routeStable: true, secondOpened, firstClosed: secondOpened && first.getAttribute('aria-expanded') === 'false' });
    for (const trigger of [first, second]) if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
    const deadline = Date.now() + settleMs;
    while (Date.now() < deadline && entries.some(entry => Array.from(entry.parent.children).some(child => !before.has(child)))) await wait(25);
  }
  return facts;
}

/**
 * Write mounted panels back only after all source interactions: a
 * single-open runtime can unmount siblings when the next item opens,
 * including DOM we added.
 */
export function writeBackMountedPanels(probe: DisclosureProbe, { exclusive }: { exclusive: number[] }): RawDisclosureRecord[] {
  const { describe, describeTrigger, allocatePanelId } = probe;
  const exclusiveGroups = new Set(exclusive.map((index) => probe.mountedGroups[index]![0]));
  const records: RawDisclosureRecord[] = [];
  for (const { trigger, parent, panel } of probe.mountedPanels) {
    if (!trigger.isConnected || !parent.isConnected) continue;
    panel.id = allocatePanelId();
    panel.hidden = true;
    panel.setAttribute('role', 'region');
    panel.dataset.blocksEngineCaptureHydratedDisclosure = 'true';
    panel.dataset.blocksEngineCaptureLocalDisclosure = 'true';
    const group = parent.parentElement;
    if (group && exclusiveGroups.has(group)) group.dataset.blocksEngineCaptureExclusiveDisclosures = 'true';
    trigger.setAttribute('aria-controls', panel.id);
    parent.append(panel);
    records.push({ status: 'captured', trigger: describeTrigger(trigger), target: describe(panel), html: panel.outerHTML });
  }
  return records;
}

/** Populated region disclosures, their resting concealment and cluster peers. */
export function collectPopulatedDisclosures(probe: DisclosureProbe, { budget }: { budget: number }): PopulatedPairFact[] {
  const { root, visible, safeToActivate, isExpandToggle, panelForTrigger, hasContent, clipped, clusterOf } = probe;
  const populated: ResolvedPair[] = [];
  for (const trigger of Array.from(root.querySelectorAll<HTMLElement>('[aria-expanded][aria-controls]:not([aria-haspopup])'))) {
    if (populated.length >= budget || !visible(trigger) || !safeToActivate(trigger) || isExpandToggle(trigger)) continue;
    const panel = panelForTrigger(trigger);
    if (!panel || panel.getAttribute('role') !== 'region' || !hasContent(panel)) continue;
    if (panel.dataset.blocksEngineCaptureLocalDisclosure || panel.dataset.blocksEngineCaptureHydratedDisclosure) continue;
    populated.push({ trigger, panel });
  }
  probe.populated = populated;
  return populated.map((pair) => {
    const cluster = clusterOf(pair.trigger);
    return {
      clipped: clipped(pair.panel),
      peers: cluster ? populated.flatMap((other, index) => (other !== pair && cluster.contains(other.trigger) ? [index] : [])) : null,
    };
  });
}

/**
 * Open and close each eligible populated disclosure, restoring every
 * prepared disclosure after each step, and read whether its concealment
 * reversed.
 */
export async function probePopulatedDisclosures(probe: DisclosureProbe, { eligible }: { eligible: number[] }): Promise<PopulatedProbeFact[]> {
  const { describe, describeTrigger, currentRoute, resolveLive, concealmentNodes, clipState, clipped, waitExpanded, waitClip, restorePrepared, snapshotOf, prepared } = probe;
  prepared.push(...eligible.map((index) => {
    const { trigger, panel } = probe.populated[index]!;
    return { trigger, panel, snap: snapshotOf(trigger, panel) };
  }));
  const facts: PopulatedProbeFact[] = [];
  for (const entry of prepared) {
    const live = resolveLive(entry);
    entry.trigger = live.trigger;
    entry.panel = live.panel;
    const { trigger, panel, snap } = entry;
    const resting = { expanded: snap.expanded, controls: snap.controls, text: snap.text };
    const first = concealmentNodes(panel, trigger).map(clipState);
    const beforeRoute = currentRoute();
    let opened = false;
    try { trigger.click(); opened = true; } catch { await restorePrepared(); facts.push({ outcome: 'click-threw', ...resting }); continue; }
    if (!opened || currentRoute() !== beforeRoute || !(await waitExpanded(trigger, !snap.expanded)) || !(await waitClip(panel, snap.expanded))) {
      facts.push({ outcome: 'not-revealed', trigger: describeTrigger(resolveLive(entry).trigger), target: describe(resolveLive(entry).panel), ...resting });
      await restorePrepared();
      continue;
    }
    const second = concealmentNodes(panel, trigger).map(clipState);
    const revealed = !clipped(panel) === !snap.expanded;
    try { trigger.click(); } catch { await restorePrepared(); facts.push({ outcome: 'close-threw', ...resting }); continue; }
    const reversed = await waitExpanded(trigger, snap.expanded) && await waitClip(panel, !snap.expanded) && panel.textContent === snap.text;
    await restorePrepared();
    probe.settled[facts.length] = { trigger: entry.trigger, panel: entry.panel, snap };
    facts.push({
      outcome: 'settled', trigger: describeTrigger(entry.trigger), target: describe(entry.panel),
      routeStable: currentRoute() === beforeRoute, revealed, reversed, first, second, ...resting,
    });
  }
  return facts;
}

/** The disclosure cluster of each observed populated disclosure, as an index into `probe.clusters`. */
export function collectPopulatedClusters(probe: DisclosureProbe, { observed }: { observed: number[] }): Array<number | null> {
  return observed.map((index) => {
    const cluster = probe.clusterOf(probe.settled[index]!.trigger);
    if (!cluster) return null;
    if (!probe.clusters.includes(cluster)) probe.clusters.push(cluster);
    return probe.clusters.indexOf(cluster);
  });
}

/** Open one cluster member, then another, and read whether the first closed. */
export async function probeExclusiveClusters(probe: DisclosureProbe, { pairs }: { pairs: Array<{ first: number; second: number }> }): Promise<ExclusivityFact[]> {
  const { currentRoute, resolveLive, waitExpanded, restorePrepared } = probe;
  const facts: ExclusivityFact[] = [];
  const unproven: ExclusivityFact = { firstOpened: false, routeStable: false, secondOpened: false, firstClosed: false };
  for (const pair of pairs) {
    const beforeRoute = currentRoute();
    const firstLive = resolveLive(probe.settled[pair.first]!);
    const secondLive = resolveLive(probe.settled[pair.second]!);
    try { firstLive.trigger.click(); } catch { await restorePrepared(); facts.push(unproven); continue; }
    if (currentRoute() !== beforeRoute || !(await waitExpanded(firstLive.trigger, true))) {
      await restorePrepared();
      facts.push(unproven);
      continue;
    }
    try { secondLive.trigger.click(); } catch { await restorePrepared(); facts.push(unproven); continue; }
    const routeStable = currentRoute() === beforeRoute;
    const secondOpened = routeStable && await waitExpanded(secondLive.trigger, true);
    facts.push({ firstOpened: true, routeStable, secondOpened, firstClosed: secondOpened && firstLive.trigger.getAttribute('aria-expanded') === 'false' });
    await restorePrepared();
  }
  return facts;
}

/**
 * Normalize proven reversible concealment onto the local `hidden` contract,
 * twice around a transition window, force every other prepared disclosure
 * back to rest, and return the captured records.
 */
export async function applyPopulatedNormalization(probe: DisclosureProbe, { observed, plans, exclusive, toRest }: {
  observed: number[];
  plans: Array<Array<NormalizationStep | null>>;
  exclusive: number[];
  toRest: number[];
}): Promise<RawDisclosureRecord[]> {
  const { wait, describe, describeTrigger, resolveLive, concealmentNodes, clusterOf, forceResting } = probe;
  const exclusiveClusters = new Set(exclusive.map((index) => probe.clusters[index]!));
  const entries = observed.map((index) => probe.settled[index]!);
  const applyNormalized = (entry: PreparedEntry, plan: Array<NormalizationStep | null>) => {
    const live = resolveLive(entry);
    entry.trigger = live.trigger;
    entry.panel = live.panel;
    concealmentNodes(entry.panel, entry.trigger).forEach((node, index) => {
      if (node.contains(entry.trigger)) return;
      const step = plan[index];
      if (!step) return;
      if (step.display !== undefined) {
        if (step.display) node.style.display = step.display;
        else node.style.removeProperty('display');
      }
      if (step.opacity !== undefined) {
        if (step.opacity) node.style.opacity = step.opacity;
        else node.style.removeProperty('opacity');
      }
      if (step.reveal) {
        node.style.height = 'auto';
        node.style.overflow = 'visible';
        for (const token of step.reveal.remove) node.classList.remove(token);
        for (const token of step.reveal.add) node.classList.add(token);
      }
    });
    entry.trigger.setAttribute('aria-expanded', entry.snap.expanded ? 'true' : 'false');
    entry.panel.hidden = !entry.snap.expanded;
    if (entry.snap.ariaHidden !== null) entry.panel.setAttribute('aria-hidden', entry.snap.expanded ? 'false' : 'true');
    entry.panel.dataset.blocksEngineCaptureLocalDisclosure = 'true';
    entry.panel.dataset.blocksEngineCaptureHydratedDisclosure = 'true';
    const cluster = clusterOf(entry.trigger);
    if (cluster && exclusiveClusters.has(cluster)) cluster.dataset.blocksEngineCaptureExclusiveDisclosures = 'true';
  };
  if (entries.length && !document.querySelector('style[data-blocks-engine-capture-local-disclosure]')) {
    const style = document.createElement('style');
    style.dataset.blocksEngineCaptureLocalDisclosure = 'true';
    style.textContent = '[data-blocks-engine-capture-local-disclosure][hidden]{display:none!important}';
    document.head.append(style);
  }
  entries.forEach((entry, index) => applyNormalized(entry, plans[index]!));
  await wait(450);
  entries.forEach((entry, index) => applyNormalized(entry, plans[index]!));
  for (const index of toRest) await forceResting(probe.prepared[index]!);
  return entries.map((entry) => ({ status: 'captured', trigger: describeTrigger(entry.trigger), target: describe(entry.panel), html: entry.panel.outerHTML }));
}

/**
 * Non-ARIA click disclosure candidates (#901): visible outermost pointer
 * controls, grouped by parent when they hold concealed content. Installs the
 * navigation guard the click probes run under. Returns each ungrouped
 * remainder control's explicit-hook flag for ordering.
 */
export function collectClickCandidates(probe: DisclosureProbe): boolean[] {
  const { root, click, clickNavigation, keepClickDocument, visible, clickable, concealed, outermost, hookSelector } = probe;
  clickNavigation?.addEventListener('navigate', keepClickDocument);
  click.deadline = Date.now() + 15_000;
  const scanned = Array.from(root.querySelectorAll<HTMLElement>('*')).slice(0, 4000);
  const pointer = outermost(scanned.filter((element) => visible(element) && clickable(element)));
  const byParent = new Map<HTMLElement, HTMLElement[]>();
  for (const element of pointer) {
    const parent = element.parentElement;
    if (!parent || !concealed(element).length) continue;
    byParent.set(parent, [...(byParent.get(parent) ?? []), element]);
  }
  // Controls without a concealed descendant cannot prove a disclosure, but
  // the same activation can prove them inert. They form one remainder group.
  const groupedPointers = new Set(Array.from(byParent.values()).flat());
  probe.ungrouped = pointer.filter(element => !groupedPointers.has(element));
  probe.pointerGroups = Array.from(byParent);
  return probe.ungrouped.map((element) => element.matches(hookSelector));
}

/** Apply the remainder order and list the groups to probe; true marks the remainder group. */
export function orderClickGroups(probe: DisclosureProbe, { order }: { order: number[] }): boolean[] {
  const root = probe.root as HTMLElement;
  probe.ungrouped = order.map((index) => probe.ungrouped[index]!);
  const byParent = new Map(probe.pointerGroups);
  if (probe.ungrouped.length) byParent.set(root, probe.ungrouped);
  probe.pointerGroups = Array.from(byParent);
  probe.pending = probe.ungrouped;
  probe.solo = [];
  return probe.pointerGroups.map(([parent]) => parent === root);
}

export function clickBudgetExpired(probe: DisclosureProbe): boolean {
  return Date.now() >= probe.click.deadline;
}

/**
 * One shared activation window for remainder controls. Controls share a
 * window only when their components (immediate parents) are disjoint, so a
 * local effect has one owner. Null when nothing is pending or the budget ran out.
 */
export async function probeRemainderWindow(probe: DisclosureProbe): Promise<{ inconclusive: boolean; entries: RemainderEntryFact[] } | null> {
  const { wait, click, clickNavigation, concealed, canonical, geometry, trapBrowserMethods, trapHistory, revertRoute, hookSelector, nativeSelector } = probe;
  if (!probe.pending.length || Date.now() >= click.deadline) return null;
  const batch: RemainderEntry[] = [];
  const next: HTMLElement[] = [];
  for (const member of probe.pending) {
    const component = member.parentElement ?? member;
    if (component === document.body || component === document.documentElement || concealed(member).length) {
      probe.solo.push(member);
    } else if (batch.some(entry => entry.component.contains(component) || component.contains(entry.component))) {
      next.push(member);
    } else {
      batch.push({ member, component, baseline: canonical(component), geometry: geometry(component), effect: false });
    }
  }
  probe.pending = next;
  probe.batch = batch;
  if (!batch.length) return { inconclusive: false, entries: [] };
  // A global/unattributable effect invalidates the entire shared window.
  let inconclusive = false;
  const beforeUrl = location.href;
  const beforeHistoryLength = history.length;
  const beforeHistoryState = JSON.stringify(history.state);
  const beforeState = history.state;
  const observe = (mutations: MutationRecord[]) => {
    for (const [index, mutation] of mutations.entries()) {
      if (mutation.type === 'attributes' && mutation.target instanceof Element) {
        const next = mutations.slice(index + 1).find(record => record.target === mutation.target && record.attributeName === mutation.attributeName);
        const value = next ? next.oldValue : mutation.target.getAttribute(mutation.attributeName!);
        if (mutation.oldValue === value) continue;
      }
      const owner = batch.find(entry => entry.component.contains(mutation.target));
      if (owner && mutation.target !== document.body && mutation.target !== document.documentElement) owner.effect = true;
      else inconclusive = true;
    }
  };
  const observer = new MutationObserver(observe);
  let restoreBrowserMethods = () => {};
  let restoreHistory = () => {};
  const onNavigate = () => { inconclusive = true; };
  click.blocked = false;
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  try {
    restoreBrowserMethods = trapBrowserMethods(() => { inconclusive = true; });
    restoreHistory = trapHistory(() => { inconclusive = true; });
    clickNavigation?.addEventListener('navigate', onNavigate);
    for (const entry of batch) {
      try { entry.member.click(); } catch { inconclusive = true; }
    }
    const activatedAt = Date.now();
    do {
      await wait(25);
      for (const entry of batch) if (geometry(entry.component) !== entry.geometry) entry.effect = true;
    } while (Date.now() - activatedAt < 400);
    observe(observer.takeRecords());
  } finally {
    observer.disconnect();
    clickNavigation?.removeEventListener('navigate', onNavigate);
    restoreBrowserMethods();
    restoreHistory();
  }
  inconclusive ||= click.blocked || location.href !== beforeUrl || history.length !== beforeHistoryLength || JSON.stringify(history.state) !== beforeHistoryState;
  if (location.href !== beforeUrl) {
    try { revertRoute(beforeState, beforeUrl); } catch { /* same best-effort route restoration as the solo probe */ }
  }
  const entries: RemainderEntryFact[] = [];
  for (const entry of batch) {
    // Restore the component, not just the trigger: a local handler can change
    // a sibling or its parent without changing the control itself.
    if (canonical(entry.component) !== entry.baseline) {
      try { entry.member.click(); } catch { /* verified below */ }
      for (let attempt = 0; attempt < 40 && canonical(entry.component) !== entry.baseline; attempt++) await wait(25);
      // A component that keeps changing on its own (a rotating carousel, a
      // clock) cannot return to a fixed baseline. Its control already has an
      // effect, so it is never marked inert; the capture goes on.
    }
    entries.push({
      effect: entry.effect,
      native: entry.member.matches(nativeSelector),
      hook: entry.member.matches(hookSelector),
      pointer: getComputedStyle(entry.member).cursor === 'pointer',
    });
  }
  return { inconclusive, entries };
}

/** Send the last window's members to the solo proof or the inert set. */
export function applyRemainderVerdicts(probe: DisclosureProbe, { verdicts }: { verdicts: RemainderVerdict[] }): void {
  probe.batch.forEach((entry, index) => {
    if (verdicts[index] === 'solo') probe.solo.push(entry.member);
    else if (verdicts[index] === 'inert') probe.inertControls.add(entry.member);
  });
}

/** Ambiguous shared windows use the solo proof; do not let the 24-member cap truncate them. */
export function finishRemainder(probe: DisclosureProbe): void {
  probe.solo.push(...probe.pending);
}

/** Begin one group: its members (same tag, bounded), their canonical baseline and resting clones. */
export function startClickGroup(probe: DisclosureProbe, { index }: { index: number }): number {
  const { root, canonical, currentRoute } = probe;
  const [parent, groupMembers] = probe.pointerGroups[index]!;
  const remainder = parent === root;
  const candidates = remainder ? probe.solo : groupMembers;
  if (!candidates.length) return 0;
  const tag = candidates[0]!.tagName;
  const members = candidates.filter((member) => remainder || member.tagName === tag).slice(0, remainder ? 4000 : 24);
  probe.group = {
    parent, remainder, members,
    initial: members.map(canonical),
    resting: members.map((member) => member.cloneNode(true) as HTMLElement),
    retries: new Map(),
    startRoute: currentRoute(),
    startState: history.state,
    opened: [],
  };
  return members.length;
}

/**
 * Activate one member without closing earlier ones, observe what changed
 * and read the facts its verdict needs. Null past the last member.
 */
export async function probeClickMember(probe: DisclosureProbe, { memberIndex }: { memberIndex: number }): Promise<ClickActivationFact | 'expired' | null> {
  const { wait, click, clickNavigation, concealed, clipped, outermost, trapBrowserMethods, trapHistory, geometry, childPath, shape, presentation, currentRoute, hookSelector, nativeSelector } = probe;
  const group = probe.group!;
  const { members, parent } = group;
  const member = members[memberIndex];
  if (!member) return null;
  if (Date.now() >= click.deadline) return 'expired';
  click.blocked = false;
  const hiddenBefore = concealed(member);
  const foreign: Node[] = [];
  let threw = false;
  let mutated = false;
  let componentMutated = false;
  let browserEffect = false;
  const beforeUrl = location.href;
  const beforeHistoryLength = history.length;
  const beforeHistoryState = JSON.stringify(history.state);
  const component = member.parentElement ?? member;
  const beforeGeometry = geometry(component);
  let geometryChanged = false;
  const restoreBrowserMethods = trapBrowserMethods(() => { browserEffect = true; });
  const onNavigate = () => { browserEffect = true; };
  clickNavigation?.addEventListener('navigate', onNavigate);
  const restoreHistory = trapHistory(() => { browserEffect = true; });
  // Inside the group, anything outside this item is foreign. Elsewhere, only
  // a newly mounted element or a root/body change (a modal, a scroll lock)
  // is: unrelated runtimes keep animating the page.
  const observeMutations = (mutations: MutationRecord[]) => {
    for (const [index, mutation] of mutations.entries()) {
      // Setting an attribute to its existing value queues a record too; it is
      // not an observable change. Compare successive old values as well, so a
      // transient change followed by a revert still counts.
      if (mutation.type === 'attributes' && mutation.target instanceof Element) {
        const next = mutations.slice(index + 1).find(record => record.target === mutation.target && record.attributeName === mutation.attributeName);
        const value = next ? next.oldValue : mutation.target.getAttribute(mutation.attributeName!);
        if (mutation.oldValue === value) continue;
      }
      mutated = true;
      if (component.contains(mutation.target)) componentMutated = true;
      if (member.contains(mutation.target)) continue;
      if (parent.contains(mutation.target)) foreign.push(mutation.target);
      else if (mutation.target === document.body || mutation.target === document.documentElement) foreign.push(mutation.target);
      else if (Array.from(mutation.addedNodes).some((node) => node instanceof Element)) foreign.push(mutation.target);
    }
  };
  const observer = new MutationObserver(observeMutations);
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  let revealed: HTMLElement[] = [];
  try {
    const activatedAt = Date.now();
    try { member.click(); } catch { threw = true; }
    for (let attempt = 0; attempt < 40 && !threw; attempt++) {
      await wait(25);
      if (geometry(component) !== beforeGeometry) geometryChanged = true;
      revealed = outermost(hiddenBefore.filter((node) => node.isConnected && !clipped(node)));
      if (Date.now() - activatedAt >= 400 && (revealed.length || !hiddenBefore.length)) break;
    }
    // Let a transition finish before the open state is read.
    let previous = member.outerHTML;
    for (let attempt = 0; attempt < 20 && revealed.length; attempt++) {
      await wait(50);
      if (member.outerHTML === previous) break;
      previous = member.outerHTML;
    }
    observeMutations(observer.takeRecords());
  } finally {
    observer.disconnect();
    clickNavigation?.removeEventListener('navigate', onNavigate);
    restoreBrowserMethods();
    restoreHistory();
  }
  const single = revealed.length === 1;
  const panelPath = single ? childPath(member, revealed[0]!) : [];
  group.candidate = single ? { member, panel: revealed[0]!, open: presentation(member) } : { member };
  return {
    threw, mutated, componentMutated, browserEffect, geometryChanged,
    navigationBlocked: click.blocked,
    urlChanged: location.href !== beforeUrl,
    historyChanged: history.length !== beforeHistoryLength || JSON.stringify(history.state) !== beforeHistoryState,
    native: member.matches(nativeSelector),
    hook: member.matches(hookSelector),
    pointer: getComputedStyle(member).cursor === 'pointer',
    routeChanged: currentRoute() !== group.startRoute,
    concealedBefore: hiddenBefore.length,
    foreign: foreign.length,
    revealed: revealed.length,
    openedClipped: group.opened.some((entry) => clipped(entry.panel)),
    shapeMatches: single && shape(member, panelPath) === shape(group.resting[members.indexOf(member)]!, panelPath),
    retries: group.retries.get(member) ?? 0,
  };
}

/**
 * Act on a member's verdict: mark it inert, keep it opened, or restore a
 * remainder control and report whether it returned to its baseline.
 */
export async function settleClickMember(probe: DisclosureProbe, { memberIndex, verdict }: { memberIndex: number; verdict: ClickActivationVerdict['kind'] }): Promise<boolean> {
  const { restoreGroup, canonical } = probe;
  const group = probe.group!;
  const member = group.members[memberIndex]!;
  if (verdict === 'inert') probe.inertControls.add(member);
  if (verdict === 'opened' && group.candidate?.panel) group.opened.push(group.candidate as OpenedItem);
  if (verdict !== 'remainder') return false;
  const baseline = group.initial[group.members.indexOf(member)]!;
  await restoreGroup([member], [baseline]);
  return canonical(member) === baseline;
}

/** Reuse this bounded pass for another full clean window of a remainder control. */
export function retryClickMember(probe: DisclosureProbe, { memberIndex }: { memberIndex: number }): void {
  const group = probe.group!;
  const { members, initial } = group;
  const member = members[memberIndex]!;
  group.retries.set(member, (group.retries.get(member) ?? 0) + 1);
  members.splice(memberIndex + 1, 0, member);
  initial.splice(memberIndex + 1, 0, initial[memberIndex]!);
  members.splice(group.remainder ? 12_000 : 24);
  initial.splice(group.remainder ? 12_000 : 24);
}

/**
 * Close each opened item with a second activation and verify its exact
 * markup, then restore the group (or its route). Returns the failure, or the
 * closed and open presentation of each opened item.
 */
export async function finishClickGroup(probe: DisclosureProbe, { failure: initialFailure }: { failure?: string }): Promise<
  | { failure: string; trigger: RawDisclosureRecord['trigger']; target: RawDisclosureRecord['target'] }
  | { failure?: undefined; opened: Array<{ closed: PresentationFact[]; open: PresentationFact[] }> }
> {
  const { wait, click, canonical, clipped, currentRoute, revertRoute, restoreGroup, presentation, describe, describeTrigger } = probe;
  const { members, initial, opened, startRoute, startState, parent } = probe.group!;
  let failure = initialFailure;
  if (!failure) {
    for (const [index, entry] of opened.entries()) {
      try { entry.member.click(); } catch { failure = 'second activation threw'; break; }
      for (let attempt = 0; attempt < 40 && canonical(entry.member) !== initial[index]; attempt++) await wait(25);
      if (click.blocked || currentRoute() !== startRoute) { failure = 'activation navigated'; break; }
      if (canonical(entry.member) !== initial[index] || !clipped(entry.panel)) { failure = 'second activation did not close the item'; break; }
    }
  }
  // A member whose activation navigated (a same-document pushState, a
  // commerce lightbox that opens on `shop/?itemId=…`) leaves the document on
  // another route, and re-clicking members to restore their markup would
  // navigate again. Put the route and history state back with the browser
  // API instead and give up on the group: it is recorded as not representable.
  if (currentRoute() !== startRoute) {
    try { revertRoute(startState, startRoute); } catch { /* ignore */ }
    for (let attempt = 0; attempt < 20 && currentRoute() !== startRoute; attempt++) await wait(25);
  } else {
    await restoreGroup(members, initial);
  }
  if (failure) return { failure, trigger: describeTrigger(members[0]!), target: describe(parent) };
  return { opened: opened.map((entry) => ({ closed: presentation(entry.member), open: entry.open })) };
}

/**
 * Emit each opened item on the local-disclosure contract with its decided
 * class/style swaps, and prove the exported runtime's two states before
 * keeping them.
 */
export function applyClickDisclosures(probe: DisclosureProbe, { plans }: { plans: ClickDisclosurePlan[] }): RawDisclosureRecord[] {
  const { clipped, describe, describeTrigger, allocatePanelId } = probe;
  const records: RawDisclosureRecord[] = [];
  probe.group!.opened.forEach(({ member, panel }, index) => {
    const plan = plans[index]!;
    if (plan.restyles) {
      records.push({ status: 'no-dialog', trigger: describeTrigger(member), target: describe(panel), error: 'Click disclosure not representable: the item restyles itself.' });
      return;
    }
    const nodes = [member, ...Array.from(member.querySelectorAll<HTMLElement>('*'))];
    const undo = nodes.map((node) => Array.from(node.attributes).map((attribute) => [attribute.name, attribute.value] as const));
    const revert = () => nodes.forEach((node, nodeIndex) => {
      for (const attribute of Array.from(node.attributes)) node.removeAttribute(attribute.name);
      for (const [name, value] of undo[nodeIndex]!) node.setAttribute(name, value);
    });
    const swaps = plan.swaps.map((swap) => ({ ...swap, node: nodes[swap.index]! }));
    for (const swap of swaps) {
      swap.node.setAttribute(`data-blocks-engine-capture-disclosure-open-${swap.name}`, swap.open);
      swap.node.setAttribute(`data-blocks-engine-capture-disclosure-closed-${swap.name}`, swap.closed);
    }
    if (!panel.id || document.querySelectorAll(`#${window.__dlaPage.cssEscape(panel.id, 'punctuation')}`).length !== 1) {
      panel.id = allocatePanelId();
    }
    if (!panel.hasAttribute('role')) panel.setAttribute('role', 'region');
    panel.dataset.blocksEngineCaptureLocalDisclosure = 'true';
    panel.dataset.blocksEngineCaptureHydratedDisclosure = 'true';
    member.setAttribute('aria-controls', panel.id);
    member.setAttribute('aria-expanded', 'false');
    if (member.tabIndex < 0 && !member.hasAttribute('tabindex')) member.setAttribute('tabindex', '0');
    const apply = (open: boolean) => {
      panel.hidden = !open;
      for (const swap of swaps) swap.node.setAttribute(swap.name, open ? swap.open : swap.closed);
    };
    apply(true);
    const opens = !clipped(panel);
    apply(false);
    if (!opens || !clipped(panel)) {
      revert();
      records.push({ status: 'no-dialog', trigger: describeTrigger(member), target: describe(panel), error: 'Click disclosure not representable: the normalized panel did not toggle.' });
      return;
    }
    records.push({ status: 'captured', trigger: describeTrigger(member), target: describe(panel), html: panel.outerHTML });
  });
  return records;
}

/** Evidence writes come last so they cannot contaminate a later control's mutation proof. */
export function markInertControls(probe: DisclosureProbe): void {
  for (const control of probe.inertControls) control.setAttribute('data-blocks-engine-capture-inert-control', 'true');
}

export function releaseClickNavigation(probe: DisclosureProbe): void {
  probe.clickNavigation?.removeEventListener('navigate', probe.keepClickDocument);
}

// ---------------------------------------------------------------------------
// Collapsed-content expansion (`expandCollapsedContent`)
// ---------------------------------------------------------------------------

/** The live state collapsed-content expansion works on. */
export interface ExpandProbe {
  /** Registered controls; facts name them by index. */
  elements: Element[];
  refs: Map<Element, number>;
  navigation?: EventTarget;
  /** A cross-document navigation an activation started was cancelled. */
  blockedNavigation: boolean;
  keepDocument: (event: Event) => void;
}

/**
 * Create the expansion probe and start cancelling navigations that would
 * replace this document. A route revert only works while this document
 * survives: a plain <button> whose handler loads another document
 * (location.assign, a scripted link click) would replace it outright. The
 * Navigation API announces every navigation this document starts;
 * same-document ones (pushState) still run and are reverted on activation.
 */
export function createExpandProbe(): ExpandProbe {
  type NavigateEvent = Event & { destination?: { sameDocument?: boolean } };
  const probe: ExpandProbe = {
    elements: [], refs: new Map(), blockedNavigation: false,
    navigation: (window as unknown as { navigation?: EventTarget }).navigation,
    keepDocument: (event: Event) => {
      if (!event.cancelable || (event as NavigateEvent).destination?.sameDocument) return;
      event.preventDefault();
      probe.blockedNavigation = true;
    },
  };
  probe.navigation?.addEventListener('navigate', probe.keepDocument);
  return probe;
}

/**
 * Prime lazy image requests without opening native disclosures (including
 * exclusive named groups). Retain the author's loading hint after decoding.
 */
export async function primeCollapsedImages(_probe: ExpandProbe): Promise<void> {
  await Promise.all(Array.from(document.querySelectorAll<HTMLImageElement>('details:not([open]) img[loading="lazy"]')).map(async (image) => {
    image.loading = 'eager';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        // Serialized into the page, where Node's orElse does not exist; a failed decode just ends the wait.
        image.decode().then(undefined, (_error: unknown) => undefined),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 2000); }),
      ]);
    } finally {
      clearTimeout(timer);
      image.setAttribute('loading', 'lazy');
    }
  }));
}

/** Register the controls a selector matches now, in document order. */
export function registerExpandControls(probe: ExpandProbe, selector: string): number[] {
  return Array.from(document.querySelectorAll(selector)).map((element) => {
    let ref = probe.refs.get(element);
    if (ref === undefined) {
      ref = probe.elements.push(element) - 1;
      probe.refs.set(element, ref);
    }
    return ref;
  });
}

/** Read registered controls as they are now. */
export function readExpandControls(probe: ExpandProbe, { refs, prefix }: { refs: number[]; prefix: number }): ExpandControlFact[] {
  const navigation = 'nav,[role="navigation"]';
  const dialogSurface = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  // Site chrome is the page-level banner and contentinfo landmarks. A header
  // or footer inside a sectioning element is local content.
  const inSiteChrome = (node: Element | null | undefined) => {
    for (let current = node ?? null; current; current = current.parentElement) {
      const role = current.getAttribute('role');
      if (role === 'banner' || role === 'contentinfo') return true;
      if (role || (current.tagName !== 'HEADER' && current.tagName !== 'FOOTER')) continue;
      if (!current.parentElement?.closest('article,aside,main,nav,section,[role="article"],[role="complementary"],[role="main"],[role="region"]')) return true;
    }
    return false;
  };
  return refs.map((ref) => {
    const element = probe.elements[ref]!;
    const content = element.textContent || '';
    const controlled = document.getElementById(element.getAttribute('aria-controls') || '');
    return {
      ref,
      label: content.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, prefix),
      text: content.trim().toLowerCase().slice(0, prefix),
      chooserRole: element.matches('[role="listbox"],[role="combobox"],[role="menu"],[role="menuitem"],[role="option"]'),
      hasPopup: element.hasAttribute('aria-haspopup'),
      inNavigation: element.closest(navigation) !== null,
      inSiteChrome: inSiteChrome(element),
      controlsNavigation: Boolean(controlled?.closest(navigation) || controlled?.querySelector(navigation)),
      controlsSiteChrome: inSiteChrome(controlled),
      controlsDialog: Boolean(controlled?.matches(dialogSurface) || controlled?.querySelector(dialogSurface)),
      submitsForm: (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) && element.type === 'submit' && element.form !== null,
      anchor: element.tagName === 'A',
      href: element.getAttribute('href'),
    };
  });
}

/**
 * Resolve each control's panel: the nearest unique id match above the
 * trigger, since a card heading's button and its region are often cousins.
 */
export function readExpandPanels(probe: ExpandProbe, refs: number[]): ExpandPanelFact[] {
  return refs.map((ref) => {
    const element = probe.elements[ref]!;
    const controls = element.getAttribute('aria-controls') || '';
    let panel: Element | undefined;
    for (let scope = element.parentElement; scope && !panel; scope = scope === document.body ? null : scope.parentElement) {
      const matches = Array.from(scope.querySelectorAll('[id]')).filter((node) => node.id === controls);
      if (matches.length > 1) break;
      panel = matches[0];
    }
    return {
      ref,
      panel: panel ? {
        role: panel.getAttribute('role'),
        hasContent: Boolean((panel.textContent || '').trim() || panel.querySelector('img,video,audio,picture,svg,canvas')),
      } : null,
    };
  });
}

/**
 * Click one control and check its outcome. A client-routed SPA's navigation
 * controls are ordinary buttons, so a control that moved the route was never
 * a disclosure: put the route back (routers observe history.pushState and
 * popstate) and report it, so nothing else on the page is touched.
 */
export async function activateExpandControl(probe: ExpandProbe, ref: number): Promise<'ok' | 'navigated'> {
  const element = probe.elements[ref]!;
  const currentRoute = () => `${location.pathname}${location.search}`;
  const before = currentRoute();
  const beforeState = history.state;
  try { (element as HTMLElement).click(); } catch { return 'ok'; }
  // Let a synchronous router (the common case) act before checking.
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (probe.blockedNavigation) return 'navigated';
  if (currentRoute() === before) return 'ok';
  try {
    history.pushState(beforeState, '', before);
    window.dispatchEvent(new PopStateEvent('popstate', { state: beforeState }));
  } catch { /* ignore */ }
  for (let attempt = 0; attempt < 20 && currentRoute() !== before; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return 'navigated';
}

/** Let the last activation settle, then stop cancelling navigations. */
export async function finishExpand(probe: ExpandProbe): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 400));
  probe.navigation?.removeEventListener('navigate', probe.keepDocument);
}
