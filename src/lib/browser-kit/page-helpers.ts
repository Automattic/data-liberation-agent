import type { Frame, Page, BrowserContext } from 'playwright';

type EscapeFallback = 'punctuation' | 'raw' | 'native-only';
type TagSpelling = 'lowercase' | 'tagName' | 'localName';
type StepOptions = {
  tag?: TagSpelling | 'omit';
  index?: 'always' | 'if-repeated' | 'child';
  detachedIndex?: number;
  /** Tags written bare: Node's correspondence reconciler never indexes non-rendering elements. */
  unindexedTags?: readonly string[];
};
type PathOptions = StepOptions & {
  stop?: Element | null;
  prefix?: string;
  separator?: string;
  id?: 'target' | 'unique-target' | 'ancestor';
  escape?: EscapeFallback;
  maxIdLength?: number;
  maxDepth?: number;
  requireStop?: boolean;
};
type VisibilityOptions = {
  geometry?: 'box' | 'client-rects' | 'none' | 'viewport-overlap';
  minSize?: number;
  display?: boolean;
  visibility?: boolean | 'include-collapse';
  opacity?: 'own' | 'ancestors' | 'all-ancestors' | 'not-zero-string' | 'not-zero-number';
  /** Gallery surfaces reject an individually faded or hidden ancestor, not a product. */
  checkEachAncestor?: boolean;
  offsetParentOrFixed?: boolean;
  displayContents?: boolean;
};
type VisibilityFacts = { style?: CSSStyleDeclaration; rect?: DOMRect; opacityCache?: Map<Element, number> };

/** Self-contained browser bundle. No imported values or outer bindings: this
 * factory is serialized once, and both Playwright and DOM tests run that text. */
function createPageHelpers() {
  // Capture the intrinsics used by probes before source scripts can replace them.
  const parseOpacity = Number.parseFloat;
  const toNumber = Number;
  const { min, max } = Math;

  function cssEscape(value: string, fallback: EscapeFallback = 'native-only'): string {
    if (fallback === 'native-only' || globalThis.CSS?.escape) return globalThis.CSS.escape(value);
    return fallback === 'raw' ? value : value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }

  function tagOf(element: Element, spelling: TagSpelling = 'lowercase'): string {
    return spelling === 'localName' ? element.localName : spelling === 'tagName' ? element.tagName : element.tagName.toLowerCase();
  }

  // `parentElement` through `parentNode`, so parsed (domhandler) trees walk the same way in Node.
  function parentElementOf(node: Node): Element | null {
    const parent = node.parentNode;
    return parent && parent.nodeType === 1 ? parent as Element : null;
  }

  function siblingPosition(element: Element, match: TagSpelling | 'all', detachedIndex: number, includeFragment = false) {
    const parent = includeFragment ? element.parentNode : parentElementOf(element);
    if (!parent) return { index: detachedIndex, count: 0 };
    const tag = match === 'all' ? '' : tagOf(element, match);
    let index = 0, count = 0;
    for (let sibling = parent.firstChild; sibling; sibling = sibling.nextSibling) {
      if (sibling.nodeType !== 1 || (match !== 'all' && tagOf(sibling as Element, match) !== tag)) continue;
      ++count;
      if (sibling === element) index = count;
    }
    return { index, count };
  }

  function nthOfType(element: Element, match: TagSpelling = 'tagName'): number {
    return siblingPosition(element, match, 1, true).index;
  }

  function selectorStep(element: Element, options: StepOptions = {}): string {
    const child = options.index === 'child';
    const tag = options.tag === 'omit' ? '' : tagOf(element, options.tag);
    if (options.unindexedTags?.includes(tag)) return tag;
    const { index, count } = siblingPosition(element, child ? 'all' : options.tag === 'localName' ? 'localName' : 'tagName', options.detachedIndex ?? 0);
    return options.index === 'if-repeated' && count <= 1 ? tag : `${tag}:nth-${child ? 'child' : 'of-type'}(${index})`;
  }

  function selectorPath(element: Element, options: PathOptions = {}): string {
    const { stop, prefix = '', separator = ' > ', id, escape, maxIdLength, maxDepth = Infinity, requireStop } = options;
    const parts: string[] = [];
    let node: Element | null = element;
    for (; node && parts.length < maxDepth; node = parentElementOf(node)) {
      const useId = id === 'ancestor' ? node !== stop : node === element && id;
      if (node.id && useId) {
        const selector = '#' + cssEscape(maxIdLength === undefined ? node.id : node.id.slice(0, maxIdLength), escape);
        if (id !== 'unique-target' || document.querySelectorAll(selector).length === 1) {
          parts.unshift(selector);
          return parts.join(separator);
        }
      }
      if (node === stop) break;
      parts.unshift(selectorStep(node, options));
    }
    return requireStop && node !== stop ? '' : prefix + parts.join(separator);
  }

  // The baseline sweep shares this right-associated product across elements.
  function cachedOpacity(element: Element, cache: Map<Element, number>): number {
    const known = cache.get(element);
    if (known !== undefined) return known;
    const own = parseOpacity(getComputedStyle(element).opacity || '1');
    const result = own * (element.parentElement ? cachedOpacity(element.parentElement, cache) : 1);
    cache.set(element, result);
    return result;
  }

  function visible(element: Element | null, options: VisibilityOptions = {}, facts: VisibilityFacts = {}): boolean {
    if (!element || element.nodeType !== 1) return false;
    if (options.offsetParentOrFixed && (element as HTMLElement).offsetParent === null && getComputedStyle(element).position !== 'fixed') return false;
    const checkStyle = options.display !== false || options.visibility !== false || options.opacity || options.displayContents;
    const style = facts.style ?? (checkStyle ? getComputedStyle(element) : undefined);
    if ((options.display !== false && style?.display === 'none') || (options.visibility !== false && style?.visibility === 'hidden')) return false;
    if (options.visibility === 'include-collapse' && style?.visibility === 'collapse') return false;
    if (options.checkEachAncestor) {
      for (let node: Element | null = element; node; node = node.parentElement) {
        const ancestorStyle = getComputedStyle(node);
        if (ancestorStyle.visibility === 'hidden' || toNumber(ancestorStyle.opacity) < 0.1) return false;
      }
    }
    if (facts.opacityCache) {
      if (!(cachedOpacity(element, facts.opacityCache) > 0.1)) return false;
    } else if (options.opacity === 'not-zero-string') {
      if (style!.opacity === '0') return false;
    } else if (options.opacity === 'not-zero-number') {
      if (toNumber(style!.opacity) === 0) return false;
    } else if (options.opacity) {
      let opacity = parseOpacity(style!.opacity || '1');
      if (options.opacity === 'ancestors' || options.opacity === 'all-ancestors') {
        for (let ancestor = element.parentElement; ancestor && (options.opacity === 'all-ancestors' || opacity > 0.1); ancestor = ancestor.parentElement) {
          opacity *= parseOpacity(getComputedStyle(ancestor).opacity || '1');
        }
      }
      if (!(opacity > 0.1)) return false;
    }
    if (options.geometry === 'none') return true;
    if (options.geometry === 'client-rects') return element.getClientRects().length > 0;
    const rect = facts.rect ?? element.getBoundingClientRect();
    const size = options.minSize ?? 0;
    if (options.geometry === 'viewport-overlap') {
      return min(rect.right, innerWidth) - max(rect.left, 0) > size && min(rect.bottom, innerHeight) - max(rect.top, 0) > size;
    }
    if (rect.width > size && rect.height > size) return true;
    if (!options.displayContents || style?.display !== 'contents') return false;
    for (const child of element.children) if (visible(child, options)) return true;
    for (const node of element.childNodes) {
      if (node.nodeType !== 3 || !node.textContent?.trim()) continue;
      const range = document.createRange();
      range.selectNode(node);
      const textRect = range.getBoundingClientRect();
      if (textRect.width > size && textRect.height > size) return true;
    }
    return false;
  }

  // Device comparison excludes tracking frames/pixels, not hidden layout containers.
  function hiddenBodyFrame(element: Element): boolean {
    if ((element.tagName !== 'IFRAME' && element.tagName !== 'IMG') || element.parentElement !== document.body) return false;
    const rect = element.getBoundingClientRect();
    return rect.width <= 1 || rect.height <= 1 || !visible(element, { geometry: 'none', display: false });
  }

  // A repeated id is meaningful only where the trigger has one unambiguous
  // local target. Do not guess between peers at the same ancestor level.
  function controlledPanel(trigger: Element, id: string): Element | null {
    if (!id) return null;
    const selector = '#' + cssEscape(id);
    for (let root = trigger.parentElement; root; root = root.parentElement) {
      const matches = root.querySelectorAll(selector);
      if (matches.length) return matches.length === 1 && !matches[0]!.contains(trigger) && !trigger.contains(matches[0]!) ? matches[0]! : null;
    }
    return null;
  }

  /**
   * Leaves a detached copy with replay content only, and returns its elements.
   * Baseline serialization numbers the page's elements for the box tree, and
   * capture probes can leave empty presentation attributes behind.
   */
  function replayContent(copy: Element): Element[] {
    for (const unsafe of Array.from(copy.querySelectorAll('script,style,noscript,iframe'))) unsafe.remove();
    const retained = [copy, ...Array.from(copy.querySelectorAll('*'))];
    for (const element of retained) {
      element.removeAttribute('data-blocks-engine-node-id');
      for (const attribute of Array.from(element.attributes)) {
        if (/^on/i.test(attribute.name) || (['style', 'class'].includes(attribute.name) && !attribute.value.trim())) element.removeAttribute(attribute.name);
      }
    }
    return retained;
  }

  return { cssEscape, nthOfType, selectorStep, selectorPath, visible, hiddenBodyFrame, controlledPanel, replayContent };
}

/**
 * The same helpers for Node callers. Only realm-neutral calls belong here: Node
 * has no `CSS` (so `cssEscape` needs the `'punctuation'` fallback), no
 * `document` and no layout. Selector paths over parsed trees go through
 * `src/lib/positional-selector.ts`.
 */
export const nodePageHelpers = createPageHelpers();

declare global {
  interface Window { readonly __dlaPage: ReturnType<typeof createPageHelpers> }
}

// tsx's keepNames transform may emit __name inside serialized functions.
export const PAGE_HELPERS_SCRIPT = `(() => {
  if (Object.getOwnPropertyDescriptor(globalThis, '__dlaPage')?.configurable === false) return;
  const __name = (fn) => fn;
  Object.defineProperty(globalThis, '__dlaPage', { value: Object.freeze((${createPageHelpers.toString()})()) });
})()`;

const registrations = new WeakMap<BrowserContext, Promise<void>>();
const ready = new WeakMap<Page | Frame, Promise<void>>();

/** Register once per context for future documents, including frames. */
export function installPageHelpers(context: BrowserContext): Promise<void> {
  let registration = registrations.get(context);
  if (!registration) {
    registration = (async () => { await context.addInitScript({ content: PAGE_HELPERS_SCRIPT }); })().catch(error => {
      registrations.delete(context);
      // failure-class: operational
      throw error;
    });
    registrations.set(context, registration);
  }
  return registration;
}

/** Also bootstrap the current document for consumers given an already-loaded page or frame. */
export async function ensurePageHelpers(page: Page | Frame): Promise<void> {
  await installPageHelpers(('context' in page ? page : page.page()).context());
  let current = ready.get(page);
  if (!current) {
    current = page.evaluate(PAGE_HELPERS_SCRIPT).then(() => {}).catch(error => {
      ready.delete(page);
      // A replacement document already receives the registered init script.
      // failure-class: operational
      if (!/Execution context was destroyed|Cannot find context with specified id/i.test(String(error))) throw error;
    });
    ready.set(page, current);
  }
  await current;
}
