import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { capturePageHtml } from './page-serialization.js';
import type { ProfileDiagnostic } from './manifest-queue.js';
import { INITIAL_SCROLL_CLASS_ATTRIBUTE, markInitialScrollClasses, markInitialDocument, observeAuthoredClasses } from './initial-document.js';
import { sanitizeFrozenHtml } from './freeze.js';
import { observeViewportWork } from './viewport-work.js';
import { load } from 'cheerio';
import { markMemberLoginControls, MEMBER_LOGIN_ATTRIBUTE, MEMBER_LOGIN_CLASS_PREFIX } from '../member-login.js';

describe('capturePageHtml stylesheet serialization', () => {

  it('rests a paged slider on one whole slide at every width', async ({ newPage }) => {
    const page = await newPage();
    await page.setViewportSize({ width: 1440, height: 600 });
    const slides = [1, 2, 3, 4, 5, 6, 7].map(n => `<div class="slide" id="s${n}" style="transition: transform 500ms; transform: translateX(0px)">${n}</div>`).join('');
    await page.setContent(`<style>body{margin:0}.mask{width:42.5%;overflow:hidden;white-space:nowrap;font-size:0}.slide{display:inline-block;width:100%;height:50px}@media(max-width:800px){.mask{width:auto;margin:0 20px}}</style><div class="mask">${slides}</div>`);
    await page.evaluate(() => { for (const slide of document.querySelectorAll<HTMLElement>('.slide')) slide.style.transform = `translateX(${-5 * slide.offsetWidth}px)`; });
    const live = await page.locator('#s1').getAttribute('style');
    const html = await capturePageHtml(page);
    expect(await page.locator('#s1').getAttribute('style')).toBe(live);
    const copy = await newPage();
    const shown: Record<number, string[]> = {};
    for (const width of [390, 768, 1440]) {
      await copy.setViewportSize({ width, height: 600 });
      await copy.setContent(html);
      shown[width] = await copy.evaluate(() => {
        const mask = document.querySelector('.mask')!.getBoundingClientRect();
        return [...document.querySelectorAll('.slide')].flatMap(slide => {
          const box = slide.getBoundingClientRect(), visible = Math.min(box.right, mask.right) - Math.max(box.left, mask.left);
          return visible > 1 ? [`${slide.id} ${Math.round(visible / mask.width * 100)}%`] : [];
        });
      });
    }
    expect(shown).toEqual({ 390: ['s6 100%'], 768: ['s6 100%'], 1440: ['s6 100%'] });
  });

  it('never records a capture marker class as runtime state, whenever it is added', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<header><button id="early" class="handle">Log In</button><button id="late" class="handle">Log In</button></header>
      <script>addEventListener('scroll', () => document.querySelector('#late').classList.add('is-scrolled'));</script>`);
    const mark = (selector: string) => page.evaluate(markMemberLoginControls, {
      provider: 'acme', controls: selector, attribute: MEMBER_LOGIN_ATTRIBUTE, classPrefix: MEMBER_LOGIN_CLASS_PREFIX,
    });
    // One control is marked before the initial snapshot, the other after it.
    await mark('#early');
    await markInitialScrollClasses(page);
    await page.evaluate(() => dispatchEvent(new Event('scroll')));
    await mark('#late');
    await markInitialDocument(page);
    const html = load(await capturePageHtml(page));
    const attribute = 'data-blocks-engine-capture-runtime-state-classes';
    expect(html('#early').attr('class')).toBe(`handle ${MEMBER_LOGIN_CLASS_PREFIX}acme`);
    expect(html('#late').attr('class')).toBe(`handle is-scrolled ${MEMBER_LOGIN_CLASS_PREFIX}acme`);
    expect(html('#early').attr(attribute)).toBeUndefined();
    expect(html('#late').attr(attribute)).toBe('is-scrolled');
  });

  // Two routes in one browser pass; expected wall time is about a second.
  it('records a class script added after load as runtime state whether it landed before or after the initial snapshot', async ({ newPage }) => {
    const page = await newPage();
    try {
      await page.addInitScript(observeAuthoredClasses);
      await page.route('https://account.test/**', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><style>
          .account .text { opacity: 0 }
          .account.loaded .text { opacity: 1 }
        </style><header><div class="account"><a class="text" href="#">Login</a></div></header><script>
          document.documentElement.classList.add('js');
          addEventListener('account-ready', () => document.querySelector('.account').classList.add('loaded'));
        </script>`,
      }));
      const attribute = 'data-blocks-engine-capture-runtime-state-classes';
      const captured: Array<{ class?: string; state?: string; root?: string }> = [];
      for (const route of ['before-snapshot', 'after-snapshot']) {
        await page.goto(`https://account.test/${route}`);
        const ready = () => page.evaluate(() => dispatchEvent(new Event('account-ready')));
        if (route === 'before-snapshot') await ready();
        await markInitialScrollClasses(page);
        if (route === 'after-snapshot') await ready();
        await markInitialDocument(page);
        const html = load(await capturePageHtml(page));
        captured.push({ class: html('.account').attr('class'), state: html('.account').attr(attribute), root: html('html').attr(attribute) });
      }
      // The same script-added token is marked on both routes; a class a parse-time
      // script wrote before the document finished parsing stays authored.
      expect(captured).toEqual([
        { class: 'account loaded', state: 'loaded', root: undefined },
        { class: 'account loaded', state: 'loaded', root: undefined },
      ]);
    } finally {
      await page.close();
    }
  });

  // Two routes in one browser pass; expected wall time is about a second.
  it('serializes the same initial classes for fixed chrome after a route was scrolled', async ({ newPage }) => {
    const page = await newPage();
    try {
      await page.route('https://scroll.test/**', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><style>
          body { min-height: 3000px }
          .totop { position: fixed; right: 10px; bottom: 10px }
          .totop.hide { right: -100px !important }
        </style><a class="totop hide" href="#">Top</a><script>
          let timer;
          addEventListener('scroll', () => {
            clearTimeout(timer);
            timer = setTimeout(() => { if (scrollY > 0) document.querySelector('.totop').classList.remove('hide'); }, 80);
          });
        </script>`,
      }));
      const classes: string[] = [];
      for (const route of ['initial', 'scrolled']) {
        await page.goto(`https://scroll.test/${route}`);
        await markInitialDocument(page);
        if (route === 'scrolled') {
          await page.evaluate(() => window.scrollTo({ top: 600, behavior: 'instant' }));
          await page.waitForFunction(() => !document.querySelector('.totop')!.classList.contains('hide'));
          await page.screenshot();
        }
        const html = load(await capturePageHtml(page));
        classes.push(html('.totop').attr('class')!);
      }
      expect(classes).toEqual(['totop hide', 'totop hide']);
      expect(await page.evaluate(() => scrollY)).toBe(0);
      // Serialization restores only the clone, not the theme's one-way live state.
      expect(await page.locator('.totop').getAttribute('class')).toBe('totop');
    } finally {
      await page.close();
    }
  });

  // One browser pass; expected wall time is about a second.
  it('keeps a fixed overlay class set by a pending load timer that fires during scrolling', async ({ newPage }) => {
    const page = await newPage();
    try {
      await page.addInitScript(observeViewportWork);
      await page.route('https://load-timer.test/**', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><style>
          body { min-height: 3000px }
          #loading { position: fixed; inset: 0 }
          #loading.is-hidden { visibility: hidden }
        </style><div id="loading">Please wait</div><script>
          document.addEventListener('DOMContentLoaded', () => {
            setTimeout(() => document.querySelector('#loading').classList.add('is-hidden'), 300);
          });
        </script>`,
      }));
      await page.goto('https://load-timer.test/');
      // The load's own timer is still pending when the initial pose is marked.
      expect(await page.locator('#loading').getAttribute('class')).toBeNull();
      await markInitialDocument(page);
      await page.evaluate(() => window.scrollTo({ top: 600, behavior: 'instant' }));
      await page.waitForFunction(() => document.querySelector('#loading')!.classList.contains('is-hidden'));
      const html = load(await capturePageHtml(page));
      expect(html('#loading').attr('class')).toBe('is-hidden');
    } finally {
      await page.close();
    }
  });

  it('records only added runtime class tokens without resetting an unpositioned Squarespace layer', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<div class="sqs-slide-layer-content Scroll initial"><span id="unchanged" class="authored"></span><span id="unclassed"></span></div>
      <script>addEventListener('scroll', () => {
        const layer = document.querySelector('.sqs-slide-layer-content');
        layer.classList.remove('initial');
        layer.classList.add('scroll');
        document.querySelector('#unclassed').classList.add('Visible');
      });</script>`);
    await markInitialScrollClasses(page);
    await page.evaluate(() => dispatchEvent(new Event('scroll')));
    await markInitialDocument(page);
    const html = load(await capturePageHtml(page));
    const attribute = 'data-blocks-engine-capture-runtime-state-classes';
    expect(html('.sqs-slide-layer-content').attr(attribute)).toBe('scroll');
    expect(html('.sqs-slide-layer-content').attr('class')).toBe('sqs-slide-layer-content Scroll scroll');
    expect(html('#unclassed').attr(attribute)).toBe('Visible');
    expect(html('#unchanged').attr(attribute)).toBeUndefined();
    expect(await page.locator(`[${attribute}]`).count()).toBe(0);
  });

  // Two routes in one browser pass; expected wall time is about a second.
  it('restores top after media settling before serializing each route', async ({ newPage }) => {
    const page = await newPage();
    try {
      await page.route('https://media-scroll.test/**', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><style>
          html { scroll-behavior: smooth }
          body { min-height: 3000px }
          .totop { position: fixed; right: 10px; bottom: 10px }
          .totop.hide { right: -100px !important }
        </style><a class="totop hide" href="#">Top</a><video></video><script>
          addEventListener('scroll', () => {
            document.querySelector('.totop').classList.toggle('hide', scrollY === 0);
          });
          // A player settling during serialization can move the source after
          // capturePageHtml starts, just as earlier screenshot/lazy-load work can.
          Object.defineProperty(document.querySelector('video'), 'currentSrc', {
            get() {
              if (location.pathname === '/scrolled') {
                window.scrollTo({ top: 600, behavior: 'instant' });
                dispatchEvent(new Event('scroll'));
              }
              return 'https://media-scroll.test/movie.mp4';
            }
          });
        </script>`,
      }));
      const classes: string[] = [];
      for (const route of ['initial', 'scrolled']) {
        await page.goto(`https://media-scroll.test/${route}`);
        // Do not mark initial classes: this checks the actual serialized pose,
        // not the independent clone-only restoration of one-way class changes.
        const html = load(await capturePageHtml(page));
        classes.push(html('.totop').attr('class')!);
        expect(await page.evaluate(() => scrollY)).toBe(0);
      }
      expect(classes).toEqual(['totop hide', 'totop hide']);
    } finally {
      await page.close();
    }
  });

  // One browser pass, no settling waits; expected wall time is under a second.
  it('marks scroll classes once per document without mutating unpositioned markup', async ({ newPage }) => {
    const page = await newPage();
    try {
      for (const positioned of [false, true]) {
        await page.setContent(`<body><div style="position:${positioned ? 'fixed' : 'static'}" class="initial">Content</div></body>`);
        const before = await page.content();
        await page.evaluate(() => {
          const original = window.getComputedStyle;
          (window as unknown as { styleReads: number }).styleReads = 0;
          window.getComputedStyle = (...args) => {
            (window as unknown as { styleReads: number }).styleReads++;
            return original(...args);
          };
        });
        await markInitialScrollClasses(page);
        const reads = await page.evaluate(() => (window as unknown as { styleReads: number }).styleReads);
        expect(reads).toBeGreaterThan(0);
        if (!positioned) expect(await page.content()).toBe(before);
        await page.locator('div').evaluate(node => node.setAttribute('class', 'scrolled'));
        await markInitialDocument(page);
        expect(await page.evaluate(() => (window as unknown as { styleReads: number }).styleReads)).toBe(reads);
        expect(await page.locator('div').getAttribute(INITIAL_SCROLL_CLASS_ATTRIBUTE)).toBe(positioned ? '"initial"' : null);
      }
    } finally {
      await page.close();
    }
  });

  // One browser pass, two serializations; expected wall time is a few seconds.
  it('keeps unchanged font sheets intact and settles runtime measurements after CSSOM rewrites', async ({ newPage }) => {
    const page = await newPage();
    try {
      await page.route('https://fonts.example.test/fixture.woff2', route => route.fulfill({
        path: 'test/fixtures/resource-assets/roboto-latin-400-normal.woff2',
        contentType: 'font/woff2',
      }));
      await page.setContent(`<!doctype html><style id="font-sheet">
        /* Authored formatting must survive an unchanged CSSOM. */
        @font-face { font-family: Fixture; src: url(https://fonts.example.test/fixture.woff2); }
        #label { font: 40px Fixture, monospace; display: inline-block; white-space: nowrap; }
      </style><span id="label">Measured navigation</span><script>
        const label = document.querySelector('#label');
        const measure = () => {
          const range = document.createRange();
          range.selectNodeContents(label);
          label.style.width = range.getBoundingClientRect().width + 'px';
        };
        document.fonts.addEventListener('loading', measure);
        document.fonts.addEventListener('loadingdone', () => setTimeout(measure, 100));
        document.fonts.ready.then(measure);
        const sheet = document.querySelector('#font-sheet');
        new MutationObserver(records => {
          sheet.dataset.writes = String(Number(sheet.dataset.writes || 0) + records.length);
        }).observe(sheet, { childList: true, characterData: true, subtree: true });
      </script>`);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(200);
      const webfontWidth = await page.locator('#label').evaluate(element => (element as HTMLElement).style.width);
      const authored = await page.locator('#font-sheet').textContent();
      const unchanged = load(await capturePageHtml(page));
      expect.soft(unchanged('#label').css('width')).toBe(webfontWidth);
      expect.soft(await page.locator('#font-sheet').getAttribute('data-writes')).toBeNull();
      expect.soft(unchanged('#font-sheet').text()).toBe(authored);

      await page.evaluate(() => {
        (document.querySelector('#font-sheet') as HTMLStyleElement).sheet!.insertRule('#label { color: rgb(1, 2, 3); }');
        const sheet = new CSSStyleSheet();
        sheet.replaceSync('#label { background-color: rgb(4, 5, 6); }');
        document.adoptedStyleSheets = [sheet];
        // Model a runtime that updates geometry on a later task after font readiness.
        document.fonts.addEventListener('loadingdone', () => {
          document.querySelector<HTMLElement>('#label')!.style.width = '1px';
        });
      });
      const mutated = load(await capturePageHtml(page));
      expect(mutated('#font-sheet').text()).toContain('color: rgb(1, 2, 3)');
      expect(mutated('[data-blocks-engine-capture-constructed-stylesheet]').text()).toContain('background-color: rgb(4, 5, 6)');
      expect(mutated('#label').css('width')).toBe(webfontWidth);
    } finally { await page.close(); }
  });

  it('omits runtime styles with no matching selectors and records byte and rule evidence', async ({ newPage }) => {
    const page = await newPage();
    try {
      const server = '<!doctype html><html><head></head><body><main><p>Body</p></main></body></html>';
      await page.setContent(server);
      await page.evaluate(() => {
        const prefix = `W_${Date.now()}_`;
        const style = document.createElement('style');
        style.textContent = `span.${prefix}grid{width:100%}span.${prefix}grid .${prefix}hd{height:55px}`;
        document.head.append(style);
      });
      const diagnostics: ProfileDiagnostic[] = [];
      const html = await capturePageHtml(page, diagnostics, server);
      expect(html).not.toContain('W_');
      expect(diagnostics).toContainEqual(expect.objectContaining({code:'runtime_stylesheet_omitted', reason:expect.stringMatching(/bytes, 2 rules/)}));
      await page.setContent(server.replace('<main>', '<main><span class="W_placeholder_grid">'));
      await page.evaluate(() => {
        const style = document.createElement('style');
        style.textContent = 'span.W_placeholder_grid{width:100%}';
        document.head.append(style);
      });
      expect(await capturePageHtml(page, [], server)).toContain('W_placeholder_grid');
    } finally { await page.close(); }
  });

  it('preserves adjacent runtime text-node shaping through HTML and frozen serialization without mutating the source', async ({ newPage }) => {
    const source = await newPage({ viewport: { width: 1440, height: 900 } });
    const copy = await newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await source.setContent(`<!doctype html><style>
        p { font: 12px/16px ui-sans-serif, system-ui, sans-serif; margin: 0; }
      </style><p></p><textarea></textarea><script type="application/json"></script>`);
      await source.evaluate(() => {
        document.querySelector('p')!.append('© ', '2026', ' Example Behavioral Consulting Group. All rights reserved.');
        document.querySelector('textarea')!.append('editable ', 'value');
        document.querySelector('script')!.append('{"value":', '1}');
      });
      const nodes = await source.locator('p').evaluate(element => Array.from(element.childNodes).map(node => ({ type: node.nodeType, text: node.textContent })));
      const html = await capturePageHtml(source);
      for (const width of [390, 768, 1440]) {
        await source.setViewportSize({ width, height: 900 });
        await copy.setViewportSize({ width, height: 900 });
        const expected = await source.locator('p').screenshot();
        for (const serialized of [html, sanitizeFrozenHtml(html)]) {
          await copy.setContent(serialized);
          expect((await copy.locator('p').screenshot()).equals(expected), `${width}px serialized text paints exactly like the independent live DOM`).toBe(true);
          expect(await copy.locator('p').evaluate(element => Array.from(element.childNodes).filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent)))
            .toEqual(['© ', '2026', ' Example Behavioral Consulting Group. All rights reserved.']);
          expect(await copy.locator('textarea').inputValue()).toBe('editable value');
        }
      }
      expect(await source.locator('p').evaluate(element => Array.from(element.childNodes).map(node => ({ type: node.nodeType, text: node.textContent })))).toEqual(nodes);
      expect(html).toContain('<script type="application/json">{"value":1}</script>');
      expect(html).toMatch(/<textarea[^>]*>editable value<\/textarea>/);
    } finally {
      await source.close();
      await copy.close();
    }
  });

  it('keeps the layout rules of a quirks-mode source and records it on the captured root', async ({ newPage }) => {
    const page = await newPage();
    const copy = await newPage();
    try {
      for (const [doctype, expected] of [['<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">', 'BackCompat'], ['', 'BackCompat'], ['<!DOCTYPE html>', null]] as const) {
        await page.setContent(`${doctype}<html><head><style>.stat{font-size:28px}.stat span{font-size:13px}</style></head><body><div class="stat"><span>Label</span></div></body></html>`);
        const html = await capturePageHtml(page);
        expect(load(html)('html').attr('data-blocks-engine-capture-compat-mode') ?? null, doctype || 'no DOCTYPE').toBe(expected);
        // A small label in a larger block sets a shorter line under quirks rules.
        const height = () => document.querySelector('.stat')!.getBoundingClientRect().height;
        for (const saved of [html, sanitizeFrozenHtml(html)]) {
          await copy.setContent(saved);
          expect(await copy.evaluate(height), doctype || 'no DOCTYPE').toBe(await page.evaluate(height));
        }
      }
    } finally {
      await page.close();
      await copy.close();
    }
  });

  it('keeps script-built paragraph letters parser-stable and restores the live elements', async ({ newPage }) => {
    const source = await newPage();
    const copy = await newPage({ javaScriptEnabled: false });
    try {
      await source.setContent(`<!doctype html><style>
        .lead { font: 700 64px/1 serif; }
      </style><p class="lead"></p><script>
        for (const letter of 'Hello') {
          const element = document.createElement('div');
          element.style.display = 'inline-block';
          element.dataset.letter = letter;
          element.textContent = letter;
          document.querySelector('.lead').append(element);
        }
        const block = document.createElement('div');
        block.id = 'block';
        const nested = document.createElement('section');
        nested.textContent = 'Text';
        block.append(nested);
        document.querySelector('.lead').append(block);
      </script>`);
      const originals = await source.locator('p.lead').evaluateHandle(element => Array.from(element.querySelectorAll('*')));
      const before = await source.locator('p.lead').innerHTML();
      const html = await capturePageHtml(source);
      await copy.setContent(html);
      expect(await copy.locator('[data-letter]').count()).toBe(5);
      expect(await copy.locator('[data-letter]').evaluateAll(elements => elements.map(element => ({
        inside: element.parentElement?.matches('p.lead'),
        fontSize: getComputedStyle(element).fontSize,
        display: getComputedStyle(element).display,
        tag: element.localName,
        letter: element.textContent,
      })))).toEqual(Array.from('Hello', letter => ({ inside: true, fontSize: '64px', display: 'inline-block', tag: 'span', letter })));
      expect(await copy.locator('p.lead > #block > span').textContent()).toBe('Text');
      expect(await copy.locator('#block').evaluate(element => getComputedStyle(element).display)).toBe('block');
      expect(await copy.locator('#block > span').evaluate(element => getComputedStyle(element).display)).toBe('block');
      expect(await source.locator('p.lead').innerHTML()).toBe(before);
      expect(await source.locator('p.lead').evaluate((element, nodes) =>
        Array.from(element.querySelectorAll('*')).every((node, index) => node === nodes[index]), originals)).toBe(true);
      await originals.dispose();
    } finally {
      await source.close();
      await copy.close();
    }
  });

  // One browser page for all cases; expected wall time is a few seconds.
  it('freezes only authored auto image ratios, not width/height attribute hints', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    const cases = [
      { name: 'attribute hint', rule: '', expected: undefined },
      { name: 'authored auto ratio via custom property', rule: '--ratio: auto 4 / 3; aspect-ratio: var(--ratio);', expected: 'rendered' },
      { name: 'authored fixed ratio', rule: 'aspect-ratio: 16 / 9;', expected: undefined },
    ] as const;
    try {
      for (const { name, rule, expected } of cases) {
        await page.setContent(`<!doctype html><style>
          .grid{display:grid;grid-template-columns:1.1fr .9fr;grid-template-rows:repeat(2,minmax(150px,1fr));gap:18px}
          .card{position:relative;display:block;overflow:hidden;min-height:250px}
          .card:first-child{grid-row:span 2}
          .card img{width:100%;height:100%;min-height:310px;object-fit:cover;display:block;${rule}}
          @media (max-width:700px){.grid{grid-template-columns:1fr;grid-template-rows:auto}.card:first-child{grid-row:auto}.card,.card img{min-height:280px}}
        </style><div class="grid">
          <a class="card" href="/a/"><img width="960" height="600" alt=""></a>
          <a class="card" href="/b/"><img width="960" height="600" alt=""></a>
          <a class="card" href="/c/"><img width="960" height="600" alt=""></a>
        </div>`);
        const before = await page.locator('img').evaluateAll(images => images.map(image => ({
          inline: image.style.getPropertyValue('aspect-ratio'),
          width: image.getBoundingClientRect().width,
          height: image.getBoundingClientRect().height,
        })));
        const captured = load(await capturePageHtml(page));
        captured('img').each((index, image) => {
          const ratio = captured(image).css('aspect-ratio');
          if (expected === 'rendered') {
            expect.soft(ratio, name).toMatch(/^\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?$/);
            const [width, height] = (ratio ?? '').split('/').map(Number);
            expect.soft(width / height, name).toBeCloseTo(before[index].width / before[index].height, 5);
          } else {
            expect.soft(ratio, name).toBe(expected);
          }
        });
        expect(await page.locator('img').evaluateAll(images => images.map(image => image.style.getPropertyValue('aspect-ratio'))), `${name}: live styles restored`)
          .toEqual(before.map(image => image.inline));
      }
    } finally {
      await page.close();
    }
  });

  it('preserves rendered image geometry when localization changes intrinsic dimensions', async ({ newPage }) => {
    const source = await newPage({ viewport: { width: 1440, height: 900 } });
    const copy = await newPage({ viewport: { width: 1440, height: 900 } });
    const svg = (width: number, height: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="red"/></svg>`;
    await source.route('https://source.example.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(900, 581) }),
    );
    await copy.route('https://local.example.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(1000, 581) }),
    );
    try {
      await source.setContent(`<!doctype html><style>
        .owner { width: 554px; }
        .owner img { display: block; width: 100%; aspect-ratio: auto 900 / 581; }
      </style><div class="owner"><img src="https://source.example.test/a.svg"></div>`);
      await source.locator('img').evaluate((image) => (image as HTMLImageElement).decode());
      const sourceHeight = await source.locator('img').evaluate((image) => image.getBoundingClientRect().height);
      const html = await capturePageHtml(source);
      expect(html).toMatch(/<img[^>]+style="[^"]*aspect-ratio:\s*\d+(?:\.\d+)?\s*\/\s*\d+/);
      expect(html).not.toMatch(/<img[^>]+style="[^"]*aspect-ratio:\s*auto/);

      await copy.setContent(html.replaceAll('https://source.example.test/a.svg', 'https://local.example.test/a.svg'));
      await copy.locator('img').evaluate((image) => (image as HTMLImageElement).decode());
      const copyHeight = await copy.locator('img').evaluate((image) => image.getBoundingClientRect().height);
      expect(copyHeight).toBeCloseTo(sourceHeight, 1);
    } finally {
      await source.close();
      await copy.close();
    }
  });

  it('keeps an authored fixed image ratio responsive when its owner grows beyond capture width', async ({ newPage }) => {
    const source = await newPage({ viewport: { width: 1440, height: 900 } });
    const copy = await newPage({ viewport: { width: 1440, height: 900 } });
    const image = '<svg xmlns="http://www.w3.org/2000/svg" width="542" height="104"><rect width="542" height="104" fill="red"/></svg>';
    for (const page of [source, copy]) {
      await page.route('https://cdn.example.test/logo.svg', (route) =>
        route.fulfill({ status: 200, contentType: 'image/svg+xml', body: image })
      );
    }
    try {
      await source.setContent(`<!doctype html><style>
        .owner { width: calc((100vw - 96px) / 3); }
        .owner img { width: auto; height: 104px; max-width: 100%; aspect-ratio: 542 / 104; }
      </style><div class="owner"><img src="https://cdn.example.test/logo.svg"></div>`);
      await source.locator('img').evaluate((element) => (element as HTMLImageElement).decode());
      const html = await capturePageHtml(source);
      await copy.setContent(html);
      await copy.locator('img').evaluate((element) => (element as HTMLImageElement).decode());

      for (const width of [1440, 1600, 1728]) {
        await source.setViewportSize({ width, height: 900 });
        await copy.setViewportSize({ width, height: 900 });
        const expected = await source.locator('img').evaluate((element) => element.getBoundingClientRect().width);
        const actual = await copy.locator('img').evaluate((element) => element.getBoundingClientRect().width);
        expect(actual, `${width}px preserves the authored ratio under a fluid owner`).toBeCloseTo(expected, 0);
      }
    } finally {
      await source.close();
      await copy.close();
    }
  });

  it('lets media queries change a fixed image ratio after capture', async ({ newContext }) => {
    const context = await newContext({ viewport: { width: 1440, height: 900 } });
    await context.route('https://cdn.example.test/photo.svg', (route) => route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="1024"><rect width="100%" height="100%" fill="#7a9"/></svg>',
    }));
    const source = await context.newPage();
    const copy = await context.newPage();
    await source.setContent(`<!doctype html><style>
      body{margin:0}.wrap{display:grid;grid-template-columns:1fr 1fr;gap:24px;padding:24px}
      .photo{display:block;width:100%;height:auto;aspect-ratio:1.065;object-fit:cover}
      @media (max-width:900px){.photo{aspect-ratio:.84}}
      @media (max-width:600px){.wrap{grid-template-columns:1fr}.photo{aspect-ratio:1.35}}
    </style><main class="wrap"><div>Text</div><img class="photo" src="https://cdn.example.test/photo.svg" alt="" width="1536" height="1024"></main>`);
    await source.locator('img').evaluate((image) => (image as HTMLImageElement).decode());
    const html = await capturePageHtml(source);
    await copy.setContent(html);
    await copy.locator('img').evaluate((image) => (image as HTMLImageElement).decode());

    const box = (page: typeof source) => page.locator('img').evaluate((image) => {
      const rect = image.getBoundingClientRect();
      return `${Math.round(rect.width)}x${Math.round(rect.height)}`;
    });
    for (const width of [1440, 800, 390]) {
      await source.setViewportSize({ width, height: 900 });
      await copy.setViewportSize({ width, height: 900 });
      expect.soft(await box(copy), `${width}px`).toBe(await box(source));
    }
    expect(load(html)('img.photo').css('aspect-ratio')).toBeUndefined();
  });

  it('keeps a var() animation shorthand whose re-spaced selector collapsed to empty longhands', async ({ newPage }) => {
    const source = await newPage({ viewport: { width: 1440, height: 900 } });
    const copy = await newPage({ viewport: { width: 1440, height: 900 } });
    try {
      // Chromium serializes this selector as `.a :is(#x, [id^="x__"])` and the shorthand,
      // followed by its own animation-composition / animation-timeline longhands, as empty longhands.
      await source.setContent(`<!doctype html><style>@keyframes enter{from{opacity:0}to{opacity:1}}
.a{--anim:enter 1s linear 0s 1 paused both}
.a :is(#x,[id^="x__"]){animation:var(--anim);animation-composition:replace;animation-timeline:auto}</style>
<div class="a"><p id="x">Hero</p></div>`);
      expect(await source.evaluate(() => Array.from(document.styleSheets[0].cssRules).map(rule => rule.cssText).join('\n'))).toContain('animation-name: ;');
      const html = await capturePageHtml(source);
      expect(html).toContain('animation:var(--anim)');
      expect(html).not.toContain('animation-name: ;');
      await copy.setContent(html);
      expect(await copy.locator('#x').evaluate(element => getComputedStyle(element).animationName)).toBe('enter');
    } finally {
      await source.close();
      await copy.close();
    }
  });

  it('preserves linked stylesheet source text and responsive layout', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 390, height: 900 } });
    await page.setContent(`
      <style data-href="https://cdn.example.test/forms.css">.grid{display:grid;grid-template-columns:repeat(12,1fr)}@media(max-width:500px){.field{grid-column:1 / span 12;width:100%}}</style>
      <form class="grid"><input class="field"></form>
    `);
    const before = await page.locator('.field').evaluate((element) => element.getBoundingClientRect().width);
    const html = await capturePageHtml(page);
    const after = await page.locator('.field').evaluate((element) => element.getBoundingClientRect().width);
    expect(after).toBe(before);
    expect(html).toContain('.grid{display:grid;grid-template-columns:repeat(12,1fr)}@media(max-width:500px){.field{grid-column:1 / span 12;width:100%}}');
    await page.close();
  });

  it('omits a hidden overlay a script appended to body when the server document does not declare it', async ({ newPage }) => {
    const page = await newPage();
    try {
      const server = `<!doctype html><html><head><style>
        .overlay{display:none;position:fixed;inset:0}.overlay.open{display:block}
        .faded{position:fixed;inset:0;opacity:0}
      </style></head><body><main><p>Body</p></main>
      <div class="overlay" id="declared"><p>Declared</p></div></body></html>`;
      await page.setContent(server);
      await page.evaluate(() => {
        // A gallery library mounts its closed viewer once, at startup.
        document.body.insertAdjacentHTML('beforeend',
          '<div class="overlay" id="viewer-1" role="dialog"><div class="stage"></div><button aria-label="Close">x</button></div>' +
          '<div class="faded" id="backdrop-1"><p>Faded</p></div>' +
          '<div id="toast" style="position:fixed;top:0">Shown</div>' +
          '<img id="pixel" style="display:none" alt="">');
      });
      const liveBefore = await page.evaluate(() => document.body.innerHTML);
      const diagnostics: ProfileDiagnostic[] = [];
      const html = load(await capturePageHtml(page, diagnostics, server));
      expect(html('#viewer-1, #backdrop-1')).toHaveLength(0);
      // Declared by the server, or rendered now: content, kept.
      expect(html('#declared')).toHaveLength(1);
      expect(html('#toast').text()).toBe('Shown');
      // A childless hidden node is no overlay shell; source cleanup owns it.
      expect(html('#pixel')).toHaveLength(1);
      expect(html('main p').text()).toBe('Body');
      expect(diagnostics.filter(entry => entry.code === 'runtime_hidden_overlay_omitted').map(entry => entry.reason)).toEqual([
        expect.stringContaining('div#viewer-1'),
        expect.stringContaining('div#backdrop-1'),
      ]);
      expect(await page.evaluate(() => document.body.innerHTML)).toBe(liveBefore);
      // Without the server document there is no evidence the node is runtime-only.
      expect(load(await capturePageHtml(page))('#viewer-1')).toHaveLength(1);
    } finally { await page.close(); }
  });
  it('omits empty custom elements that neither paint nor shape layout, and keeps the live page intact', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 390, height: 900 } });
    await page.setContent(`
      <style>cookie-manager{display:block;width:100px;height:100px}.slot{display:flex;width:100px;height:100px}</style>
      <main><p>a</p><cookie-manager ready="1"></cookie-manager><p>b</p>
      <div class="slot"><cookie-manager ready="2"></cookie-manager></div>
      <text-widget>Hello</text-widget>
      <spacer-box style="display:block;height:40px"></spacer-box><p>c</p>
      <painted-box style="display:block;width:10px;height:10px;background:red;position:absolute"></painted-box>
      <shadow-card style="position:absolute"></shadow-card>
      <svg><font-face></font-face></svg></main>
    `);
    await page.evaluate(() => {
      document.querySelector('shadow-card')!.attachShadow({ mode: 'open' }).innerHTML = '<p style="margin:0">Card</p>';
    });
    const liveBefore = await page.evaluate(() => document.querySelector('main')!.innerHTML);

    const html = await capturePageHtml(page);

    // The first cookie-manager pushes <p>b</p> down, so it shapes layout and stays;
    // the second sits in a parent that keeps its own size, so it is left out.
    expect(html.match(/<cookie-manager/g)).toHaveLength(1);
    expect(html).toContain('<cookie-manager ready="1">');
    expect(html).toContain('<div class="slot"></div>');
    expect(html).toContain('<text-widget>Hello</text-widget>');
    expect(html).toContain('<spacer-box');
    expect(html).toContain('<painted-box');
    expect(html).toContain('<shadow-card');
    expect(html).toContain('<font-face>');
    expect(await page.evaluate(() => document.querySelector('main')!.innerHTML)).toBe(liveBefore);
    await page.close();
  });

  it('writes the loaded image onto a placeholder or density-list src after hydration', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 400 } });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    await page.route('https://cdn.example.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: png })
    );
    const placeholder = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
    await page.setContent(`<!doctype html><html><body style="height:2400px">
      <picture>
        <source media="(min-width: 0px)" srcset="https://cdn.example.test/item-1.jpg 1x, https://cdn.example.test/item-1-2x.jpg 2x">
        <img id="gallery" alt="Item 1" src="https://cdn.example.test/item-1.jpg 1x, https://cdn.example.test/item-1-2x.jpg 2x">
      </picture>
      <img id="kept" alt="Item 3" src="https://cdn.example.test/kept.jpg">
      <img id="lazy" alt="Item 2" style="margin-top:1800px" src="${placeholder}" data-src="https://cdn.example.test/item-2.jpg">
      <script>
        addEventListener('scroll', () => {
          const image = document.getElementById('lazy');
          if (!image || image.dataset.hydrated) return;
          const picture = document.createElement('picture');
          const source = document.createElement('source');
          source.srcset = image.getAttribute('data-src');
          image.replaceWith(picture);
          picture.append(source, image);
          image.dataset.hydrated = 'true';
        }, { once: true });
      </script>
    </body></html>`);
    await page.evaluate(() => window.scrollTo(0, 2000));
    await page.waitForFunction(() => document.getElementById('lazy')?.dataset.hydrated === 'true');
    await page.locator('#gallery').evaluate((image) => (image instanceof HTMLImageElement ? image.decode().catch(() => undefined) : undefined));

    const html = await capturePageHtml(page);

    expect(html).toMatch(/<img id="gallery"[^>]*src="https:\/\/cdn\.example\.test\/item-1\.jpg"/);
    expect(html).not.toMatch(/<img id="gallery"[^>]*\ssrc="[^"]*\s1x/);
    expect(html).toContain('srcset="https://cdn.example.test/item-1.jpg 1x, https://cdn.example.test/item-1-2x.jpg 2x"');
    expect(html).toContain('src="https://cdn.example.test/item-2.jpg"');
    expect(html).not.toContain('R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=');
    expect(html).toContain('src="https://cdn.example.test/kept.jpg"');
    expect(await page.locator('#gallery').getAttribute('src')).toContain('1x,');
    await page.close();
  });

  it('reveals restored lazy backgrounds using loaded peer state without changing the live DOM', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><base href="https://site.example.test/">
      <style>.lazy{opacity:0;transition:opacity 1000ms}.lazy.load{opacity:1}.banner{position:absolute;width:300px}</style></head><body>
      <div id="loaded" class="banner lazy entered loaded load" data-ll-status="loaded" data-bg="/media/banner.jpg" style="background-image:url(/media/banner.jpg)"></div>
      <div id="unentered" class="img lazy" data-bg="/media/card.jpg"></div>
    </body></html>`);
    const liveBefore = await page.content();
    expect(await page.locator('#unentered').evaluate(element => getComputedStyle(element).opacity)).toBe('0');

    const html = await capturePageHtml(page);

    expect(await page.content()).toBe(liveBefore);
    const doc = load(html);
    // Only the token that reveals the element is adopted; the peer's component class is not.
    expect(doc('#unentered').attr('class')?.split(/\s+/).sort()).toEqual(['img', 'lazy', 'load']);
    expect(doc('#unentered').attr('data-ll-status')).toBe('loaded');
    await page.setContent(html);
    expect(await page.locator('#unentered').evaluate(element => getComputedStyle(element).opacity)).toBe('1');
    expect(await page.locator('#unentered').evaluate(element => getComputedStyle(element).backgroundImage)).toContain('https://site.example.test/media/card.jpg');
    await page.close();
  });

  it('fades in a waiting lazy image like its loaded peers without changing the live DOM', async ({ newPage }) => {
    const page = await newPage();
    const gif = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    const loaded = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%2240%22%20height=%2220%22/%3E';
    const slide = 'data-srcset="https://cdn.example.test/b-480.webp 480w, https://cdn.example.test/b-1920.webp 1920w"';
    await page.setContent(`<!doctype html><html><head><style>.fade{opacity:0;transition:opacity 1s}.fade.done{opacity:1}.zoom{width:300px}</style></head><body>
      <img id="a" class="slide lazy fade done zoom" src="${gif}" srcset="${loaded}">
      <img id="b" class="slide lazy fade" data-src="${gif}" ${slide}>
      <img id="hover" class="alternate fade" data-src="${gif}" ${slide}>
    </body></html>`);
    await page.locator('#a').evaluate((image: HTMLImageElement) => image.decode());
    const liveBefore = await page.content();

    const doc = load(await capturePageHtml(page));

    expect(await page.content()).toBe(liveBefore);
    expect(doc('#b').attr('class')).toBe('slide lazy fade done');
    // No loaded image carries its classes, so nothing shows how it is revealed.
    expect(doc('#hover').attr('class')).toBe('alternate fade');
    await page.close();
  });

  it('paints the data-bg image of a lazy background the source never loaded', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 400 } });
    const gif = 'data:image/gif;id=1;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    await page.setContent(`<!doctype html><html><head><base href="https://site.example.test/"></head><body>
      <div id="placeholder" class="lazy" data-bg="/media/card.jpg" style="background-image:url(&quot;${gif}&quot;);background-size:cover"></div>
      <div id="unentered" class="lazy" data-bg="https://cdn.example.test/tile.webp"></div>
      <div id="loaded" class="lazy" data-bg="/media/other.jpg" style="background-image:url(/media/loaded.jpg)"></div>
    </body></html>`);
    const liveBefore = await page.evaluate(() => document.body.innerHTML);

    const doc = load(await capturePageHtml(page));

    expect(doc('#placeholder').attr('style')).toContain('background-image: url("https://site.example.test/media/card.jpg")');
    expect(doc('#placeholder').attr('style')).toContain('background-size: cover');
    expect(doc('#unentered').attr('style')).toContain('background-image: url("https://cdn.example.test/tile.webp")');
    expect(doc('#loaded').attr('style')).toContain('/media/loaded.jpg');
    expect(await page.evaluate(() => document.body.innerHTML)).toBe(liveBefore);
    await page.close();
  });
});
