import { JSDOM } from 'jsdom';
import type { BrowserContext, Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensurePageHelpers, PAGE_HELPERS_SCRIPT } from './page-helpers.js';

const documents: JSDOM[] = [];
afterEach(() => { for (const dom of documents.splice(0)) dom.window.close(); });

function fixture(html = '') {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  documents.push(dom);
  dom.window.eval(PAGE_HELPERS_SCRIPT);
  return { window: dom.window, document: dom.window.document, helpers: dom.window.__dlaPage };
}

function box(element: Element, width = 20, height = 10, left = 0, top = 0) {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({ width, height, left, top, right: left + width, bottom: top + height } as DOMRect);
}

describe('serialized in-page helpers', () => {
  it('registers one init script per context and bootstraps an already-loaded document once', async () => {
    const { window, helpers } = fixture();
    const addInitScript = vi.fn(async ({ content }: { content: string }) => { window.eval(content); });
    const context = { addInitScript } as unknown as BrowserContext;
    const evaluate = vi.fn(async (script: string) => window.eval(script));
    const page = { context: () => context, evaluate } as unknown as Page;
    await Promise.all([ensurePageHelpers(page), ensurePageHelpers(page)]);
    expect(addInitScript).toHaveBeenCalledExactlyOnceWith({ content: PAGE_HELPERS_SCRIPT });
    expect(evaluate).toHaveBeenCalledExactlyOnceWith(PAGE_HELPERS_SCRIPT);
    expect(window.__dlaPage).toBe(helpers);
    expect(Object.isFrozen(helpers)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(window, '__dlaPage')?.enumerable).toBe(false);
  });

  it('preserves native escaping and the two distinct missing-CSS fallbacks', () => {
    const { window, helpers } = fixture();
    expect(helpers.cssEscape('1 a:b', 'punctuation')).toBe('1\\ a\\:b');
    expect(helpers.cssEscape('1 a:b', 'raw')).toBe('1 a:b');
    expect(() => helpers.cssEscape('a')).toThrow();
    const escape = vi.fn(() => '\\31 \\ a\\:b');
    Object.defineProperty(window, 'CSS', { value: { escape } });
    expect(helpers.cssEscape('1 a:b', 'punctuation')).toBe('\\31 \\ a\\:b');
    expect(helpers.cssEscape('1 a:b', 'raw')).toBe('\\31 \\ a\\:b');
    expect(escape).toHaveBeenCalledWith('1 a:b');
  });

  it('preserves selector roots, casing, sibling indexing and ID rules', () => {
    const { window, document, helpers } = fixture('<main id="a:b"><span id="dup"></span> text <p></p><span id="dup"></span></main>');
    Object.defineProperty(window, 'CSS', { value: { escape: (id: string) => id.replace(':', '\\:') } });
    const scope = document.querySelector('main')!;
    const target = document.querySelectorAll('span')[1]!;
    const body = { stop: document.body, prefix: 'body > ' };
    expect(helpers.nthOfType(target)).toBe(2);
    expect(helpers.selectorPath(target, body)).toBe('body > main:nth-of-type(1) > span:nth-of-type(2)');
    expect(helpers.selectorPath(target, { ...body, index: 'if-repeated', id: 'unique-target' })).toBe('body > main > span:nth-of-type(2)');
    expect(helpers.selectorPath(target, { ...body, id: 'target' })).toBe('#dup');
    target.removeAttribute('id');
    expect(helpers.selectorPath(target, { ...body, id: 'ancestor' })).toBe('#a\\:b > span:nth-of-type(2)');
    expect(helpers.selectorPath(target, { stop: scope, prefix: ':scope > ', index: 'child', tag: 'omit' })).toBe(':scope > :nth-child(3)');
    const root = { stop: document.documentElement, prefix: 'html>', separator: '>', tag: 'localName', requireStop: true } as const;
    expect(helpers.selectorPath(target, { ...root, maxDepth: 3 })).toBe('html>body:nth-of-type(1)>main:nth-of-type(1)>span:nth-of-type(2)');
    expect(helpers.selectorPath(target, { ...root, maxDepth: 2 })).toBe('');
    expect(helpers.selectorPath(document.createElement('div'), root)).toBe('');
    expect(helpers.selectorPath(document.documentElement, { index: 'child', tag: 'localName', detachedIndex: 1 })).toBe('html:nth-child(1)');
    expect(helpers.selectorPath(document.documentElement, { index: 'child' })).toBe('html:nth-child(0)');
    expect(helpers.selectorPath(target, { id: 'ancestor', maxIdLength: 1 })).toBe('#a > span:nth-of-type(2)');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'linearGradient');
    expect(helpers.selectorStep(svg, { tag: 'localName', index: 'if-repeated' })).toBe('linearGradient');
    expect(helpers.selectorStep(svg, { index: 'if-repeated' })).toBe('lineargradient');
  });

  it('keeps visibility policies distinct using stubbed geometry and real style resolution', () => {
    const { document, helpers } = fixture('<main style="opacity: .1"><div style="opacity: .5"></div></main>');
    const element = document.querySelector('div')!;
    box(element);
    expect(helpers.visible(element, { opacity: 'own' })).toBe(true);
    expect(helpers.visible(element, { opacity: 'ancestors' })).toBe(false);
    expect(helpers.visible(element, { opacity: 'all-ancestors' })).toBe(false);
    expect(helpers.visible(element, {}, { opacityCache: new Map() })).toBe(false);
    element.style.opacity = '0.1';
    expect(helpers.visible(element)).toBe(true);
    expect(helpers.visible(element, { opacity: 'own' })).toBe(false);
    expect(helpers.visible(element, { geometry: 'client-rects' })).toBe(false);
    element.style.visibility = 'collapse';
    expect(helpers.visible(element)).toBe(true);
    expect(helpers.visible(element, { visibility: 'include-collapse' })).toBe(false);
    element.style.visibility = 'hidden';
    expect(helpers.visible(element)).toBe(false);
    expect(helpers.visible(element, { offsetParentOrFixed: true, display: false, visibility: false })).toBe(false);
    element.style.position = 'fixed';
    expect(helpers.visible(element, { offsetParentOrFixed: true, display: false, visibility: false })).toBe(true);
    element.style.visibility = 'visible';
    box(element, 20, 10, -12);
    expect(helpers.visible(element, { geometry: 'viewport-overlap', minSize: 8 })).toBe(false);
    expect(helpers.visible(element, { geometry: 'viewport-overlap', minSize: 7 })).toBe(true);
    box(element, 0, 0);
    expect(helpers.visible(element, { geometry: 'none' })).toBe(true);
    expect(helpers.visible(element, { geometry: 'none', opacity: 'not-zero-string' })).toBe(true);
    element.style.opacity = '0';
    expect(helpers.visible(element, { geometry: 'none', opacity: 'not-zero-number' })).toBe(false);
    expect(helpers.visible(element, { geometry: 'none', opacity: 'not-zero-string' })).toBe(false);
  });

  it('checks each gallery ancestor independently, including the exact threshold', () => {
    const { document, helpers } = fixture('<main style="opacity: .1"><img style="opacity: .5"></main>');
    const image = document.querySelector('img')!;
    // jsdom does not supply the browser's computed default opacity of 1.
    document.body.style.opacity = document.documentElement.style.opacity = '1';
    box(image);
    const options = { checkEachAncestor: true };
    expect(helpers.visible(image, options)).toBe(true);
    expect(helpers.visible(image, { opacity: 'ancestors' })).toBe(false);
    image.parentElement!.style.opacity = '.09';
    expect(helpers.visible(image, options)).toBe(false);
  });

  it('filters only tiny or hidden images and frames directly under body', () => {
    const { document, helpers } = fixture('<img><section><img></section><iframe></iframe>');
    const [pixel, nested] = document.querySelectorAll('img');
    const frame = document.querySelector('iframe')!;
    box(pixel!, 1, 10);
    box(nested!, 1, 10);
    box(frame);
    expect(helpers.hiddenBodyFrame(pixel!)).toBe(true);
    expect(helpers.hiddenBodyFrame(nested!)).toBe(false);
    expect(helpers.hiddenBodyFrame(frame)).toBe(false);
    frame.style.visibility = 'hidden';
    expect(helpers.hiddenBodyFrame(frame)).toBe(true);
  });

  it('only considers painted descendants of display:contents when requested', () => {
    const { document, helpers } = fixture('<a style="display: contents"><mark>Tab</mark></a>');
    const link = document.querySelector('a')!;
    box(document.querySelector('mark')!);
    expect(helpers.visible(link)).toBe(false);
    expect(helpers.visible(link, { displayContents: true })).toBe(true);
    link.style.visibility = 'hidden';
    expect(helpers.visible(link, { displayContents: true })).toBe(false);
  });
});
