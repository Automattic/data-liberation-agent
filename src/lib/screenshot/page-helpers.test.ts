import { EventEmitter } from 'node:events';
import { PNG } from 'pngjs';
import { describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';

import { captureFullPageScreenshot, captureViewportScreenshot } from '../fidelity/viewport-screenshot.js';
import { observeViewportWork } from './viewport-work.js';
import {
  installImageReachability,
  waitForStable,
  triggerLazyLoad,
  lazyLoadScrollPose,
  restoreTopScrollState,
  withEvaluateTimeout,
  waitForFonts,
  waitForImages,
  waitForRenderIdle,
  settleDocument,
  reportReadiness,
  waitForDeclaredLoadingState,
  waitForEmbeddedLoadingState,
  waitForNetworkQuiet,
  type SettleOutcome,
} from './page-helpers.js';

type MockPage = {
  context: () => { addInitScript: () => Promise<void> };
  waitForLoadState: ReturnType<typeof vi.fn>;
  frames: ReturnType<typeof vi.fn>;
  evaluate: ReturnType<typeof vi.fn>;
};

function makePage(): MockPage {
  return {
    context: () => ({ addInitScript: async () => {} }),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    frames: vi.fn(() => []),
    evaluate: vi.fn().mockResolvedValue(undefined),
  };
}

describe('waitForStable', () => {
  it('waits for load (bounded) then settles', async () => {
    const page = makePage();
    await waitForStable(page as never);
    expect(page.waitForLoadState).toHaveBeenCalledWith('load', { timeout: 5_000 });
  });

  it('settles a delivered document whose load never fires', async () => {
    const page = makePage();
    page.waitForLoadState = vi.fn()
      .mockRejectedValueOnce(new Error('load timeout'))
      .mockResolvedValueOnce(undefined);
    await expect(waitForStable(page as never)).resolves.toBeUndefined();
    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', { timeout: 5_000 });
  });

  it('swallows networkidle failures (chatty analytics)', async () => {
    const page = makePage();
    page.waitForLoadState = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('networkidle timeout'));
    await expect(waitForStable(page as never)).resolves.toBeUndefined();
  });

  it('waits for fonts to resolve FOIT before returning', async () => {
    const page = makePage();
    await waitForStable(page as never);
    // the fonts wait evaluates document.fonts.ready in the page
    expect(page.evaluate).toHaveBeenCalled();
  });

  it('waits for DOM mutations to quiesce after fonts settle, bounded by domTimeoutMs', async () => {
    // Regression for a truncated SPA capture: a page whose deferred content
    // (e.g. an async data-driven section) mounts well after 'load' and after
    // networkidle has given up must still be waited for — see
    // waitForDomQuiescence below for the actual mechanism.
    const page = makePage();
    await waitForStable(page as never, 250);
    const quiescenceCall = page.evaluate.mock.calls.find(
      (call) => typeof call[1] === 'object' && call[1] !== null && 'quietMs' in call[1],
    );
    expect(quiescenceCall).toBeTruthy();
    expect(quiescenceCall?.[1]).toMatchObject({ timeoutMs: 250 });
  });

  it('does not hang when the page never stops mutating (bounded readiness, not a fixed sleep)', async () => {
    const page = makePage();
    page.evaluate = vi.fn().mockImplementation((_fn: unknown, args?: { quietMs?: number }) => {
      // Only the quiescence call ever hangs; fonts.ready resolves normally.
      if (args && 'quietMs' in args) return new Promise(() => {});
      return Promise.resolve(true);
    });
    await expect(waitForStable(page as never, 30)).resolves.toBeUndefined();
  });
});

describe('waitForFonts', () => {
  it('awaits document.fonts.ready via page.evaluate', async () => {
    const page = makePage();
    await waitForFonts(page as never);
    expect(page.evaluate).toHaveBeenCalled();
  });

  it('does not throw when the font wait rejects (blocked CDN)', async () => {
    const page = makePage();
    page.evaluate = vi.fn().mockRejectedValue(new Error('font load failed'));
    await expect(waitForFonts(page as never)).resolves.toBeUndefined();
  });

  it('does not throw when the font wait exceeds its timeout', async () => {
    const page = makePage();
    page.evaluate = vi.fn().mockImplementation(() => new Promise(() => {}));
    await expect(waitForFonts(page as never, 30)).resolves.toBeUndefined();
  });
});

describe('settleDocument', () => {
  it('asks the page to observe mutations with the given quiet/timeout budget', async () => {
    const page = makePage();
    page.evaluate = vi.fn().mockResolvedValue({ reason: 'quiet' });
    await expect(settleDocument(page as never, 'dom', { quietMs: 250, timeoutMs: 2_000 })).resolves.toMatchObject({ reason: 'quiet' });
    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), { quietMs: 250, timeoutMs: 2_000, animations: false });
  });

  it('reports a blocked observer script or a page that never settles as a spent bound', async () => {
    const page = makePage();
    page.evaluate = vi.fn().mockRejectedValue(new Error('evaluate blocked'));
    await expect(settleDocument(page as never, 'dom', { quietMs: 10, timeoutMs: 30 })).resolves.toMatchObject({ reason: 'deadline' });
    page.evaluate = vi.fn().mockImplementation(() => new Promise(() => {}));
    await expect(settleDocument(page as never, 'dom', { quietMs: 10, timeoutMs: 30 })).resolves.toMatchObject({ reason: 'deadline' });
  });

  describe('in a browser', () => {

    it('resolves quiet after one window on an idle page and reports the outcome', async ({ newPage }) => {
      const page = await newPage();
      try {
        await page.setContent('<main>Idle</main>');
        const seen: Array<[string, string]> = [];
        reportReadiness(page, (wait, outcome) => seen.push([wait, outcome.reason]));
        const outcome = await settleDocument(page, 'idle', { quietMs: 100, timeoutMs: 2_000 });
        expect(outcome.reason).toBe('quiet');
        expect(outcome.ms).toBeGreaterThanOrEqual(100);
        expect(outcome.ms).toBeLessThan(800);
        expect(seen).toEqual([['idle', 'quiet']]);
      } finally { await page.close(); }
    });

    it('extends the window while the document mutates and reports a page that never stops', async ({ newPage }) => {
      const page = await newPage();
      try {
        await page.setContent(`<main id="m"></main><script>let n = 0; const t = setInterval(() => { m.textContent = String(++n); if (n === 6) clearInterval(t); }, 60);</script>`);
        const finite = await settleDocument(page, 'finite', { quietMs: 150, timeoutMs: 3_000 });
        expect(finite.reason).toBe('quiet');
        expect(await page.locator('#m').textContent()).toBe('6');
      } finally { await page.close(); }
      const forever = await newPage();
      try {
        await forever.setContent(`<main id="m"></main><script>let n = 0; setInterval(() => { m.textContent = String(++n); }, 40);</script>`);
        expect((await settleDocument(forever, 'forever', { quietMs: 150, timeoutMs: 600 })).reason).toBe('deadline');
      } finally { await forever.close(); }
    });

    it('settles while a runtime streams resource hints into the head, but not while it streams stylesheets', async ({ newPage }) => {
      const page = await newPage();
      try {
        // Shopify's checkout prefetcher: one `<link rel=prefetch>` every ~40 ms, for longer than any bound.
        await page.setContent(`<main>Settled storefront</main><script>let n = 0; setInterval(() => { const link = document.createElement('link');
          link.rel = n % 2 ? 'prefetch' : 'dns-prefetch preconnect'; link.href = '/cdn/checkout-web/asset-' + (n++) + '.js'; document.head.append(link); }, 40);</script>`);
        const hints = await settleDocument(page, 'hints', { quietMs: 150, timeoutMs: 2_000, animations: true });
        expect(hints.reason).toBe('quiet');
        expect(await page.locator('head link').count()).toBeGreaterThan(0);
      } finally { await page.close(); }
      const restyling = await newPage();
      try {
        await restyling.setContent(`<main>Restyling</main><script>let n = 0; setInterval(() => { const link = document.createElement('link');
          link.rel = 'stylesheet'; link.href = 'data:text/css,main{order:' + (n++) + '}'; document.head.append(link); }, 40);</script>`);
        expect((await settleDocument(restyling, 'stylesheets', { quietMs: 150, timeoutMs: 800 })).reason).toBe('deadline');
      } finally { await restyling.close(); }
    });

    it('does not excuse layout changes or hydration alongside frame-cadence decorative motion', async ({ newPage }) => {
      const page = await newPage();
      try {
        await page.setContent(`<div id="dot" style="width:12px;height:12px"></div><main id="content"></main>
          <script>let n=0; (function f(){dot.style.transform='scale('+(1+Math.abs(Math.sin(n++/20)))+')';
          dot.style.width=(12+n%5)+'px'; requestAnimationFrame(f)})();</script>`);
        const layout = await settleDocument(page, 'layout', { quietMs: 150, timeoutMs: 1_800 });
        expect(layout.reason).toBe('deadline');
        expect(layout.excludedMotion).toBeUndefined();
        await page.setContent(`<div id="dot" style="width:12px;height:12px"></div><main></main>
          <script>(function f(t){dot.style.transform='scale('+(1+Math.abs(Math.sin(t/400)))+')';requestAnimationFrame(f)})(0);
          setInterval(() => document.querySelector('main').append(document.createElement('span')), 50);</script>`);
        expect((await settleDocument(page, 'hydration', { quietMs: 150, timeoutMs: 1_800 })).reason).toBe('deadline');
      } finally { await page.close(); }
    });

    it('keeps proven decorative motion excluded through main-thread stalls', async ({ newPage }) => {
      const page = await newPage();
      try {
        // An unbroken second of frame-cadence motion, then the loop keeps
        // running with 300 ms pauses, like a busy main thread.
        await page.setContent(`<div id="dot" style="width:12px;height:12px"></div>
          <script>const s=performance.now();(function f(t){if(t-s<1200||(t-s)%700<400)dot.style.transform='scale('+(1+Math.abs(Math.sin(t/400)))+')';requestAnimationFrame(f)})(s);</script>`);
        const outcome = await settleDocument(page, 'stalls', { quietMs: 500, timeoutMs: 3_000 });
        expect(outcome.reason).toBe('quiet');
        expect(outcome.excludedMotion).toHaveLength(1);
      } finally { await page.close(); }
    });

    it('scopes quiet to a selector so unrelated document churn does not hold the wait', async ({ newPage }) => {
      const page = await newPage();
      try {
        await page.setContent(`<div id="dialog">Static</div><div id="ticker"></div><script>let n = 0; setInterval(() => { ticker.textContent = String(++n); }, 40);</script>`);
        const scoped = await settleDocument(page, 'dialog-content', { selector: '#dialog', quietMs: 150, timeoutMs: 1_500 });
        expect(scoped.reason).toBe('quiet');
        expect(scoped.ms).toBeLessThan(800);
        expect((await settleDocument(page, 'document', { quietMs: 150, timeoutMs: 600 })).reason).toBe('deadline');
      } finally { await page.close(); }
    });

    it('waits for finite and chained animations but not paused or infinite ones', async ({ newPage }) => {
      const page = await newPage();
      try {
        await page.setContent(`<style>@keyframes fade{from{opacity:0}to{opacity:1}}
          #paused{animation:fade 1s both paused}#spin{animation:fade 1s infinite}#first{animation:fade 300ms both}#second.go{animation:fade 300ms both}</style>
          <div id="paused">P</div><div id="spin">S</div><div id="first">F</div><div id="second">2</div>
          <script>first.addEventListener('animationend', () => second.classList.add('go'))</script>`);
        const outcome = await settleDocument(page, 'animations', { quietMs: 0, timeoutMs: 4_000, animations: true });
        expect(outcome.reason).toBe('quiet');
        expect(await page.locator('#second').evaluate((element) => element.getAnimations().map((animation) => animation.playState))).toEqual(['finished']);
        expect(outcome.ms).toBeLessThan(2_500);
      } finally { await page.close(); }
    });
  });
});

describe('declared loading state', () => {

  it('settles a static page without the former one-second floor', async ({ newPage }) => {
    const page = await newPage();
    try {
      await page.setContent('<main>Static page</main>');
      const started = Date.now();
      await waitForStable(page);
      expect(Date.now() - started).toBeLessThan(900);
    } finally {
      await page.close();
    }
  });

  it('captures content rendered by a delayed fetch', async ({ newPage }) => {
    const page = await newPage();
    await page.route('https://fixture.test/late-content', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.fulfill({ body: 'Fetched content' });
    });
    try {
      await page.setContent(`<base href="https://fixture.test/"><main id="content">Initial</main><script>
        fetch('/late-content').then(response => response.text()).then(text => {
          document.querySelector('#content').textContent = text;
        });
      </script>`);
      await waitForStable(page);
      expect(await page.locator('#content').textContent()).toBe('Fetched content');
    } finally {
      await page.close();
    }
  });

  it('captures the final authored text after a sequence with quiet gaps between timers', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<body class="loading"><p id="status">Starting</p><script>
      setTimeout(() => document.querySelector('#status').textContent = 'Halfway', 900);
      setTimeout(() => { document.querySelector('#status').textContent = 'Complete'; document.body.classList.remove('loading'); }, 1800);
    </script></body>`);
    await waitForStable(page, 1_000);
    expect(await page.locator('#status').textContent()).toBe('Complete');
    await page.close();
  });

  // A fixed, textless layer spanning the viewport hides the page until the
  // page removes it. A small fixed widget painted inside an open shadow root
  // (a privacy button) may sit above it without making the page visible.
  const coverFixture = (removeAfterMs: number | null, coverText = '') => `<!doctype html><style>
      body { margin: 0; } main { height: 3000px; }
      #cover { position: fixed; inset: 0; width: 100%; height: 100%; z-index: 9; background: rgb(240, 238, 230); display: flex; align-items: center; justify-content: center; }
      #cover img { width: 120px; height: 120px; }
    </style><main><h1>Article</h1><p>Body copy.</p></main>
    <div id="cover"><img alt="" src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2212%22 height=%2212%22/%3E">${ coverText }</div>
    <widget-host></widget-host>
    <script>
      const shadow = document.querySelector('widget-host').attachShadow({ mode: 'open' });
      shadow.innerHTML = '<button style="position:fixed;left:0;bottom:0;width:30vw;height:30vh;z-index:10">i</button>';
      ${ removeAfterMs === null ? '' : `setTimeout(() => document.querySelector('#cover').remove(), ${ removeAfterMs });` }
    </script>`;

  it('waits for a textless full-viewport loading cover to leave', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(coverFixture(1_200));
      await waitForDeclaredLoadingState(page, 5_000);
      expect(await page.locator('#cover').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.for([
    ['textual content', '<p>We use cookies. Accept or reject.</p>'],
    ['an embedded document', '<iframe srcdoc="<p>Join our newsletter</p><button>Sign up</button>"></iframe>'],
  ])('does not treat a full-viewport layer with %s as a loading cover', async ([ _description, coverContent ], { newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(coverFixture(3_000, coverContent));
      const started = Date.now();
      await waitForDeclaredLoadingState(page, 5_000);
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(await page.locator('#cover').count()).toBe(1);
    } finally {
      await page.close();
    }
  });

  it('bounds a loading cover that never leaves', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(coverFixture(null));
      const started = Date.now();
      await waitForDeclaredLoadingState(page, 300);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await page.close();
    }
  });

  it('bounds a loading state that never clears', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent('<body class="loading"><p>Static content</p></body>');
    const started = Date.now();
    await waitForDeclaredLoadingState(page, 50);
    expect(Date.now() - started).toBeLessThan(2_000);
    await page.close();
  });
});

describe('waitForEmbeddedLoadingState', () => {
  const embed = (body: string) => `<iframe width="600" height="400" srcdoc="${ body.replaceAll('"', '&quot;') }"></iframe>`;

  it('waits for a widget that says it is loading inside its own frame', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(embed('<div class="loading">Loading 3D models</div><script>setTimeout(() => { document.querySelector(".loading").style.display = "none"; document.body.insertAdjacentHTML("beforeend", "<p>Model</p>"); }, 1200)</script>'));
    await waitForEmbeddedLoadingState(page, 5_000);
    expect(await page.frameLocator('iframe').locator('p').count()).toBe(1);
  });

  // A member page's widget: three dots pulse until its list arrives and the frame grows.
  const dots = (iterations: string, count = 3) => `<style>@keyframes pulse{0%,to{opacity:0}60%{opacity:1}}i{display:inline-block;width:10px;height:10px;background:#000;animation:pulse 1s ${ iterations }}i+i{animation-delay:.33s}</style><div class="row">${ '<i></i>'.repeat(count) }</div>`;

  it('waits for a widget whose spinner is a row of dots that pulse without end', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(embed(`${ dots('infinite') }<script>setTimeout(() => { document.querySelector(".row").outerHTML = "<p>List</p>"; }, 1200)</script>`));
    await waitForEmbeddedLoadingState(page, 5_000);
    expect(await page.frameLocator('iframe').locator('p').count()).toBe(1);
  });

  it('does not take dots that stop, or a single one, for a spinner', async ({ newPage }) => {
    const page = await newPage();
    for (const body of [dots('2'), dots('infinite', 1)]) {
      await page.setContent(embed(body));
      const started = Date.now();
      await waitForEmbeddedLoadingState(page, 10_000);
      expect(Date.now() - started).toBeLessThan(1_500);
    }
  });

  it('waits only once for a notice that never leaves', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(embed('<div aria-busy="true">Loading</div>'));
    await waitForEmbeddedLoadingState(page, 1_500);
    const started = Date.now();
    await waitForEmbeddedLoadingState(page, 10_000);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('does not wait for a hidden notice or an empty element with a loading class', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(embed('<div class="loading" style="display:none">Loading</div><div class="loading" style="height:20px"></div>'));
    const started = Date.now();
    await waitForEmbeddedLoadingState(page, 10_000);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe('triggerLazyLoad', () => {

  it('scrolls and waits, does not throw', async () => {
    const page = makePage();
    await triggerLazyLoad(page as never);
    expect(page.evaluate).toHaveBeenCalled();
  });

  it('skips scroll-only waits for a document that fits the viewport', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent('<style>html,body{margin:0}</style><main>Short content</main>');
      const started = Date.now();
      await triggerLazyLoad(page);
      await restoreTopScrollState(page);
      // Leave a little scheduling headroom under a busy browser-test worker;
      // the old quiet-window + restore pause alone required at least 900ms.
      expect(Date.now() - started).toBeLessThan(800);
    } finally {
      await page.close();
    }
  });

  it('waits for a back-to-top button that answers the return to the top late', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<!doctype html><style>
        body { margin:0; height:3000px; }
        #top { position:fixed; right:0; bottom:0; width:40px; height:40px; visibility:hidden; opacity:0; transition:opacity .5s, visibility .5s; }
        #top.on { visibility:visible; opacity:1; }
      </style><div id="top">Up</div><script>
        let timer;
        addEventListener('scroll', () => { clearTimeout(timer); const on = scrollY > 300; timer = setTimeout(() => document.getElementById('top').classList.toggle('on', on), on ? 0 : 1400); });
      </script>`);
      const revealed = page.waitForFunction(() => document.querySelector('#top.on'));
      await triggerLazyLoad(page);
      await revealed;
      expect(await page.evaluate(() => getComputedStyle(document.getElementById('top')!).visibility)).toBe('hidden');
    } finally {
      await page.close();
    }
  });

  it('loads lazy images in a primary inner scroller and restores its starting pose', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.route('https://assets.test/image.svg', route => route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      }));
      await page.setContent(`<!doctype html><style>
        html,body { position:fixed; overflow:hidden; height:100%; width:100%; margin:0; }
        main { width:100%; height:100%; overflow:auto; scroll-behavior:smooth; }
      </style><main><div style="height:6000px"></div>
        <img loading="lazy" width="10" height="10" src="https://assets.test/image.svg">
      </main>`);
      expect(await page.locator('img').evaluate((image: HTMLImageElement) => image.complete)).toBe(false);
      await triggerLazyLoad(page);
      await waitForImages(page);
      expect(await page.locator('img').evaluate((image: HTMLImageElement) => ({
        complete: image.complete, naturalWidth: image.naturalWidth,
      }))).toEqual({ complete: true, naturalWidth: 10 });
      expect(await page.locator('main').evaluate(element => element.scrollTop)).toBe(0);
      expect(await page.evaluate(lazyLoadScrollPose)).toEqual({ x: 0, y: 0, innerY: 0 });
      await page.locator('main').evaluate(element => element.scrollTo({ top: 700, behavior: 'instant' }));
      expect((await page.evaluate(lazyLoadScrollPose)).innerY).toBe(700);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('returns a phone screen to the top of a page laid out wider than the screen', async ({ newPage }) => {
    // The wide row gives a 532x1228 layout viewport, which the 390x900 screen can move within.
    const page = await newPage({ viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true });
    try {
      await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>
        body { margin:0; background:white; } main { height:2500px; } div { width:532px; height:1px; }
        header { position:fixed; top:0; left:0; width:150px; height:40px; background:blue; }
      </style><header></header><main></main><div></div>`);
      await triggerLazyLoad(page);
      expect(await page.evaluate(lazyLoadScrollPose)).toEqual({ x: 0, y: 0, innerY: 0 });
      expect(await page.evaluate(() => window.visualViewport!.pageTop)).toBe(0);
      for (const png of [await captureViewportScreenshot(page), await captureFullPageScreenshot(page, [], true)]) {
        const { data, width } = PNG.sync.read(png);
        const blue = (y: number) => data[(y * width + 20) * 4] === 0;
        expect([0, 20, 38, 42, 300, 600].map(blue)).toEqual([true, true, true, false, false, false]);
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it('loads and waits for lazy images when the body scrolls instead of the document', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 390, height: 600 } });
    try {
      // Answered late: the images settle only if readiness waits for them.
      await page.route('https://assets.test/*.svg', async route => {
        await new Promise(resolve => setTimeout(resolve, 700));
        await route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"/>',
        });
      });
      await page.setContent(`<!doctype html><style>
        html,body { height:100%; margin:0; overflow:auto; }
        img { display:block; width:100%; height:auto; }
      </style><div style="height:3000px"></div>
        <img loading="lazy" src="https://assets.test/middle.svg">
        <h2>After the image</h2><div style="height:3000px"></div>
        <img loading="lazy" src="https://assets.test/end.svg">`);
      const headingTop = () => page.locator('h2').evaluate(element => element.getBoundingClientRect().top);
      const collapsed = await headingTop();
      await triggerLazyLoad(page);
      expect(await page.locator('img').evaluateAll(images => images.map(image => (image as HTMLImageElement).naturalWidth))).toEqual([300, 300]);
      expect(await headingTop() - collapsed).toBe(260);
      expect(await page.locator('body').evaluate(element => element.scrollTop)).toBe(0);
      expect(await page.evaluate(lazyLoadScrollPose)).toEqual({ x: 0, y: 0, innerY: 0 });
    } finally {
      await page.close();
    }
  }, 30_000);

  it('gates readiness on pending lazy images the inner-scroller sweep reaches', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 390, height: 600 } });
    try {
      await page.route('https://assets.test/**', () => { /* never answered */ });
      await page.setContent(`<!doctype html><style>
        html,body { height:100%; margin:0; overflow:auto; }
        .rail { width:300px; overflow:hidden; } .rail img { margin-left:4000px; }
      </style><div style="height:5000px"></div>
        <img id="reached" loading="lazy" width="100" height="100" src="https://assets.test/a.svg">
        <div class="rail"><img id="clipped" loading="lazy" width="100" height="100" src="https://assets.test/b.svg"></div>`);
      await triggerLazyLoad(page);
      const key = await installImageReachability(page);
      const unreachable = (id: string) => page.locator(id).evaluate((image, key) =>
        (window as unknown as Record<symbol, (image: Element) => boolean>)[Symbol.for(key)](image), key);
      expect(await unreachable('#reached')).toBe(false);
      expect(await unreachable('#clipped')).toBe(true);
    } finally {
      await page.close();
    }
  }, 60_000);

  it('preserves asynchronous body state and content revealed during lazy-load scrolling', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><style>
      body { height:3000px; }
      body.loaded main { min-height: 120px; background: rgb(1, 2, 3); }
      header { position:fixed; top:0; height:40px; padding-top:24px; }
      header.shrink { padding-top:4px; }
    </style><header id="header">Navigation</header><main style="height:3000px">Content</main>
    <script>
      setTimeout(() => document.body.classList.add('loaded'), 300);
      let scrolled = false;
      addEventListener('scroll', () => {
        if (scrollY > 0) { scrolled = true; document.body.classList.add('scrolling'); document.querySelector('#header').classList.add('compact'); }
        else if (scrolled) { document.body.classList.remove('scrolling'); document.querySelector('#header').classList.remove('compact'); }
      });
    </script>`);
    try {
      await triggerLazyLoad(page);
      expect(await page.evaluate(() => scrollY)).toBe(0);
      expect(await page.locator('body').getAttribute('class')).toContain('loaded');
      expect(await page.locator('main').evaluate((element) => getComputedStyle(element).backgroundColor)).toBe('rgb(1, 2, 3)');
    } finally {
      await page.close();
    }
  }, 30_000);

  it('waits each step only for the work its scroll scheduled, and still reveals debounced and lazy tails', async ({ newPage }) => {
    // Before #1630 every 500px step slept a fixed 200ms and a confirmation
    // sweep always followed: about 3.4 s here, against about 1.5 s now.
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.addInitScript(observeViewportWork);
      await page.route('https://assets.test/lazy.svg', route => route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      }));
      await page.route('https://fixture.test/', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><style>html,body{margin:0}</style>
        <div style="height:5600px"></div><section id="reveal">Reveal</section>
        <img loading="lazy" width="10" height="10" src="https://assets.test/lazy.svg">
        <script>
          new IntersectionObserver(entries => {
            if (entries.some(entry => entry.isIntersecting)) setTimeout(() => reveal.classList.add('shown'), 100);
          }).observe(reveal);
        </script>` }));
      // A navigation, unlike setContent, runs the init script before the source.
      await page.goto('https://fixture.test/');
      const started = Date.now();
      await triggerLazyLoad(page);
      const elapsed = Date.now() - started;
      await waitForImages(page);
      expect(await page.locator('#reveal').getAttribute('class')).toBe('shown');
      expect(await page.locator('img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth)).toBe(10);
      expect(await page.evaluate(() => scrollY)).toBe(0);
      expect(elapsed).toBeLessThan(2_500);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('all in-page scrollTo calls are explicit-instant (smooth-scroll glide immunity)', async () => {
    // html{scroll-behavior:smooth} makes a bare scrollTo GLIDE: the restore
    // scrollTo(0,0) was still mid-glide (y=4, is-scrolled on) when the snap
    // fired — scroll-reactive chrome captured compressed. Explicit
    // behavior:'instant' overrides the css per spec. Lock all three call
    // sites (step loop, bottom jump, top restore) via the evaluate-arg source.
    const page = makePage();
    await triggerLazyLoad(page as never);
    const sources = page.evaluate.mock.calls.map((c) => String(c[0])).join('\n');
    const instants = sources.match(/behavior:\s*['"]instant['"]/g) ?? [];
    expect(instants.length).toBeGreaterThanOrEqual(3);
    // No bare two-arg form may remain — it would re-inherit the css behavior.
    expect(sources).not.toContain('scrollTo(0,');
  });

  it('does not throw on networkidle hang', async () => {
    const page = makePage();
    page.waitForLoadState = vi.fn().mockRejectedValue(new Error('timeout'));
    await expect(triggerLazyLoad(page as never)).resolves.toBeNull();
  });

  it('does not throw on page.evaluate failure', async () => {
    const page = makePage();
    page.evaluate = vi.fn().mockRejectedValue(new Error('page crashed'));
    await expect(triggerLazyLoad(page as never)).resolves.toBe('page crashed; pose restore failed: page crashed');
  });

  it('preserves network idle before responsive geometry learning', async () => {
    const page = makePage();
    await triggerLazyLoad(page as never, true);
    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', { timeout: 5_000 });
  });

  it('waits for decoded images before the capture continues', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent('<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2210%22 height=%2210%22/%3E">');
    await waitForImages(page);
    expect(await page.locator('img').count()).toBe(1);
    const image = await page.locator('img').evaluate((element) => ({
      complete: (element as HTMLImageElement).complete,
      naturalWidth: (element as HTMLImageElement).naturalWidth,
    }));
    expect(image).toEqual({ complete: true, naturalWidth: 10 });
    await page.close();
  });

  it('does not let a layout-inactive alternative exhaust the image timer', async ({ newPage }) => {
    // Issue #656: display:none removes an img from layout; its pending bytes
    // are an inactive responsive alternative that cannot affect the captured
    // state. A never-resolving request (an unfulfilled route) must not consume
    // the readiness budget — and it must not be pruned from the document
    // either, since resource capture localizes it independently.
    const page = await newPage();
    await page.route('**/stalled.svg', () => undefined);
    await page.setContent('<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2210%22 height=%2210%22/%3E">');
    await page.evaluate(() => {
      const image = document.createElement('img');
      image.src = 'https://stalled.invalid/stalled.svg';
      image.style.display = 'none';
      image.width = 10;
      image.height = 10;
      document.body.appendChild(image);
    });
    const started = Date.now();
    await waitForImages(page);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await page.locator('img').count()).toBe(2);
    await page.close();
  });

  it('stops an abandoned in-page sweep before it moves the restored pose', async ({ newPage }) => {
    // An overloaded driver can stop waiting for a sweep (its evaluate timeout
    // fires) while the page keeps running the scroll loop. The observation
    // read right after must find the top pose, not a sweep still walking down.
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent('<style>body{margin:0}</style><main style="height:20000px">Content</main>');
      let abandoned = 0;
      const stalled = new Proxy(page, {
        get(target, property, receiver) {
          if (property !== 'evaluate') return Reflect.get(target, property, receiver);
          return (fn: unknown, arg?: unknown) => {
            if (String(fn).includes('pauseMs') && ++abandoned === 1) {
              // The page receives the sweep and keeps running it; the driver hears nothing back.
              void target.evaluate(fn as never, { ...(arg as object), maxMs: 60_000 } as never).catch(() => undefined);
              return Promise.reject(new Error('evaluate timeout after 25000ms'));
            }
            return target.evaluate(fn as never, arg as never);
          };
        },
      });
      const interruption = await triggerLazyLoad(stalled);
      expect(interruption).toBe('evaluate timeout after 25000ms');
      expect(await page.evaluate(() => scrollY)).toBe(0);
      // The abandoned loop takes another step every 200ms unless the restore superseded it.
      await page.waitForTimeout(700);
      expect(await page.evaluate(() => scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('restores the top pose when a sweep step is interrupted after reaching the bottom', async ({ newPage }) => {
    // The first sweep reaches the bottom and the document grows once, so a
    // second settle round runs; that sweep is interrupted (as a stalled
    // renderer or destroyed context would). The caller measures right after
    // this and must not see the parked page.
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent(`<style>body{margin:0}</style><main id="main" style="height:4000px">Content</main>
        <script>addEventListener('scroll', () => { if (scrollY > 3000) main.style.height = '5000px'; });</script>`);
      let sweeps = 0;
      const interrupted = new Proxy(page, {
        get(target, property, receiver) {
          if (property !== 'evaluate') return Reflect.get(target, property, receiver);
          return (fn: unknown, arg?: unknown) => {
            if (String(fn).includes('pauseMs') && ++sweeps > 1) return Promise.reject(new Error('Execution context was destroyed'));
            return target.evaluate(fn as never, arg as never);
          };
        },
      });
      await triggerLazyLoad(interrupted);
      expect(sweeps).toBeGreaterThan(1);
      expect(await page.evaluate(() => scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('waits for a header whose delayed scroll handler restores its height at the top', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<style>body{margin:0}header{position:fixed;top:0;width:100%;height:120px;transition:height 300ms linear}header.scrolled{height:60px}</style>
      <header>Menu</header><main style="height:3000px">Content</main>
      <script>
        const header = document.querySelector('header');
        window.shrinks = 0;
        let timer;
        addEventListener('scroll', () => {
          clearTimeout(timer);
          if (scrollY > 0) { if (!header.classList.contains('scrolled')) shrinks++; header.classList.add('scrolled'); }
          else timer = setTimeout(() => header.classList.remove('scrolled'), 370);
        });
      </script>`);
    const header = () => page.evaluate(() => ({
      height: document.querySelector('header')!.getBoundingClientRect().height,
      shrinks: (window as unknown as { shrinks: number }).shrinks,
    }));
    await triggerLazyLoad(page);
    expect(await header()).toEqual({ height: 120, shrinks: 1 });

    // A caller that parked the page at the top itself, like the fidelity scroll probe.
    await page.evaluate(async () => {
      scrollTo(0, 900);
      await new Promise((resolve) => setTimeout(resolve, 600));
      scrollTo(0, 0);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(await header()).toEqual({ height: 60, shrinks: 2 });
    await restoreTopScrollState(page);
    expect(await header()).toEqual({ height: 120, shrinks: 2 });
  });

  it('waits for a page at rest to drop the scrolling class our own event made it add', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<style>body{margin:0}</style><main style="height:3000px">Content</main><script>
      let timer;
      addEventListener('scroll', () => {
        clearTimeout(timer);
        document.body.classList.add('disable-hover');
        timer = setTimeout(() => document.body.classList.remove('disable-hover'), 450);
      });
    </script>`);
    await restoreTopScrollState(page);
    await page.waitForTimeout(600);
    await restoreTopScrollState(page);
    expect(await page.evaluate(() => document.body.className)).toBe('');
  });

  it('stops scroll preparation at the reachable viewport bottom without overscroll waits', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 800, height: 900 } });
    try {
      await page.setContent('<style>body{margin:0}</style><main style="height:2100px">Content</main>');
      await page.evaluate(() => {
        const original = window.scrollTo.bind(window);
        (window as unknown as { overshoots: number }).overshoots = 0;
        window.scrollTo = ((options: ScrollToOptions) => {
          if ((options.top ?? 0) > Math.max(0, document.documentElement.scrollHeight - innerHeight))
            (window as unknown as { overshoots: number }).overshoots++;
          original(options);
        }) as typeof window.scrollTo;
      });
      await triggerLazyLoad(page);
      expect(await page.evaluate(() => (window as unknown as { overshoots: number }).overshoots)).toBe(0);
      expect(await page.evaluate(() => scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  });

  // Regression coverage for the stale-`total` scroll-reveal bug: a document
  // whose height grows as it is scrolled (lazy images, an IntersectionObserver
  // reveal that adds an "in" class) must have every element revealed, the same
  // way, every time — not whatever fraction the sweep happened to reach before
  // it fell behind the growing page. Fictional content only (no source-site
  // data): plain `<figure>` stubs that grow from a small placeholder to full
  // size and gain the "in" class once an IntersectionObserver reports them
  // entering the viewport, after a short async delay standing in for a real
  // image fetch.
  function growingRevealFixture(count: number, delayMs: number): string {
    const figures = Array.from(
      { length: count },
      (_, i) => `<figure class="reveal" data-idx="${i}"></figure>`,
    ).join('\n');
    return `<!doctype html><html><head><style>
      body { margin: 0; }
      figure.reveal { height: 30px; margin: 0; opacity: 0; transform: translateY(22px); }
      figure.reveal.in { height: 300px; opacity: 1; transform: none; }
    </style></head><body>
      ${figures}
      <script>
        const io = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            io.unobserve(entry.target);
            // Stand-in for an async image fetch: the reveal (and the height
            // growth it carries) lands some time AFTER the element enters the
            // viewport, not synchronously with the scroll step that found it.
            setTimeout(() => entry.target.classList.add('in'), ${delayMs});
          }
        }, { threshold: 0.01 });
        document.querySelectorAll('figure.reveal').forEach((el) => io.observe(el));
      </script>
    </body></html>`;
  }

  const countRevealed = (page: import('playwright').Page) =>
    page.locator('figure.reveal.in').count();
  const countFigures = (page: import('playwright').Page) =>
    page.locator('figure.reveal').count();

  it('reveals every element even though the document grows as it scrolls', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(growingRevealFixture(50, 60));
    await triggerLazyLoad(page as never);
    expect(await countFigures(page)).toBe(50);
    expect(await countRevealed(page)).toBe(50);
    await page.close();
  });

  it('is stable across repeated captures of the same growing document', async ({ newPage }) => {
    // Same fixture, captured fresh three times with a different (jittered)
    // per-element delay each run — standing in for real network variance
    // between two captures of the same source. Every run must reveal
    // everything; a stale-height sweep would reveal a different, timing-
    // dependent subset each time.
    for (let run = 0; run < 3; run++) {
      const page = await newPage();
      const jitter = 40 + run * 35;
      await page.setContent(growingRevealFixture(40, jitter));
      await triggerLazyLoad(page as never);
      expect(await countFigures(page)).toBe(40);
      expect(await countRevealed(page)).toBe(40);
      await page.close();
    }
  }, 30_000);

  for (const [when, codeMs] of [['is ready', 0], ['arrives behind the sweep', 1200]] as const) it(`loads every page of a feed whose code ${when}`, async ({ newPage, serve }) => {
    const { origin } = await serve((req, res) => {
      if (req.url === '/feed') return void setTimeout(() => res.end('[]'), 500);
      if (req.url === '/feed.js') {
        res.setHeader('Content-Type', 'text/javascript');
        return void setTimeout(() => res.end(`
          let pages = 1, loading = false;
          new IntersectionObserver(async ([entry]) => {
            if (!entry.isIntersecting || loading || pages === 6) return;
            loading = true;
            await fetch('/feed');
            append();
            pages++;
            loading = false;
          }).observe(document.getElementById('end'));`), codeMs);
      }
      res.setHeader('Content-Type', 'text/html');
      res.end(`<style>body{margin:0}article{height:330px}#end{height:40px}footer{height:1200px}</style>
        <main></main><div id="end"></div><footer>Footer</footer>
        <script>
          const append = () => { for (let i = 0; i < 5; i++) document.querySelector('main').append(document.createElement('article')); };
          append();
          document.head.append(Object.assign(document.createElement('script'), { src: '/feed.js' }));
        </script>`);
    });
    const page = await newPage({ viewport: { width: 402, height: 874 } });
    await page.addInitScript(observeViewportWork);
    reportReadiness(page, () => {});
    await page.goto(origin, { waitUntil: codeMs ? 'commit' : 'load' });
    await page.locator('footer').waitFor();
    await triggerLazyLoad(page);
    expect(await page.locator('article').count()).toBe(30);
  }, 30_000);

  it('terminates on a page that grows without bound (infinite scroll)', async ({ newPage }) => {
    // A sentinel at the bottom that appends more content every time it is
    // observed never lets the document finish growing. triggerLazyLoad must
    // still return — bounded by its internal settle budget — rather than
    // scrolling forever.
    const page = await newPage();
    await page.setContent(`<!doctype html><html><body>
      <div id="container"></div>
      <div id="sentinel" style="height:1px"></div>
      <script>
        let n = 0;
        const container = document.getElementById('container');
        const sentinel = document.getElementById('sentinel');
        function addBatch(count) {
          for (let i = 0; i < count; i++) {
            const el = document.createElement('div');
            el.style.height = '40px';
            el.textContent = 'item ' + (n++);
            container.appendChild(el);
          }
        }
        addBatch(20);
        const io = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) addBatch(10);
          }
        });
        io.observe(sentinel);
      </script>
    </body></html>`);

    const started = Date.now();
    await expect(triggerLazyLoad(page as never)).resolves.toBeNull();
    const elapsed = Date.now() - started;
    // Internal settle budget is ~20s; give generous headroom above that
    // without allowing it to degrade into an unbounded wait.
    expect(elapsed).toBeLessThan(28_000);
    await page.close();
  }, 30_000);
});

describe('waitForRenderIdle', () => {
  it('waits for render resources but not background fetches', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime( new Date( '2026-08-29T00:00:00Z' ) );
    const context = {};
    const page = Object.assign( new EventEmitter(), {
      context: () => context,
      url: () => 'https://example.com/page',
    } );
    const request = (type: string, url: string) => ({
      resourceType: () => type, url: () => url, method: () => 'GET', headers: () => ({}), existingResponse: () => null,
    });
    const image = request('image', 'https://example.com/image.png');
    const analytics = request('fetch', 'https://analytics.example/collect');
    const waiting = waitForRenderIdle(
      page as never,
      async () => {
        page.emit( 'request', analytics );
        page.emit( 'request', image );
        page.emit( 'requestfinished', analytics );
        setTimeout( () => page.emit( 'requestfinished', image ), 100 );
      },
      500,
      5_000,
    );

    await vi.advanceTimersByTimeAsync( 599 );
    expect( vi.isFakeTimers() ).toBe( true );
    await vi.advanceTimersByTimeAsync( 1 );
    await expect( waiting ).resolves.toBeUndefined();
    // The page's traffic ledger persists for the page's lifetime; a second
    // wait must reuse it, not install another set of listeners.
    const listeners = () => page.listenerCount( 'request' ) + page.listenerCount( 'requestfinished' ) + page.listenerCount( 'requestfailed' );
    const before = listeners();
    await expect( waitForRenderIdle( page as never, async () => {}, 500, 5_000 ) ).resolves.toBeUndefined();
    expect( listeners() ).toBe( before );
  });
});

describe('requests of web workers', () => {
  // `leaves` is the open request the wait is about.
  it.for([
    { name: 'terminated with a request open', worker: `onmessage = () => fetch('/never')`, leaves: '/never', terminate: true, workerClosed: true },
    { name: 'closed right after the response headers', worker: `onmessage = () => fetch('/headers-only').then(() => close())`, leaves: '/headers-only', terminate: false, workerClosed: true },
    { name: 'alive with a slow request', worker: `onmessage = () => fetch('/slow')`, leaves: '/slow', terminate: false, workerClosed: false },
  ])('holds the network wait only while its worker lives: $name', { timeout: 30_000 }, async ({ worker, leaves, terminate, workerClosed }, { newPage, serve }) => {
    const slowMs = 2_000;
    const { origin } = await serve((request, response) => {
      switch (request.url) {
        case '/':
          response.setHeader('content-type', 'text/html');
          response.end('<!doctype html><link rel="icon" href="data:,"><h1>Worker</h1>');
          return;
        case '/worker.js':
          response.setHeader('content-type', 'text/javascript');
          response.end(worker);
          return;
        case '/never': return;
        case '/headers-only': response.write('x'); return;
        case '/slow': setTimeout(() => response.end('ok'), slowMs); return;
        default: response.statusCode = 404; response.end();
      }
    });
    const page = await newPage();
    const waits: SettleOutcome[] = [];
    reportReadiness(page, (wait, outcome) => { if (wait === 'network-quiet') waits.push(outcome); });
    await page.goto(origin, { waitUntil: 'load' });
    const opened = page.waitForEvent('request', request => request.url() === origin + leaves);
    const started = page.waitForEvent('worker');
    const handle = await page.evaluateHandle(() => new Worker('/worker.js'));
    // Attribution attaches as the worker starts and cannot pause it. Two round trips to
    // the worker put its request after that, whatever the machine's load.
    const target = await started;
    for (let trip = 0; trip < 2; trip++) await target.evaluate(() => 0);
    await handle.evaluate(target => target.postMessage('start'));
    await opened;
    if (terminate) await handle.evaluate(target => target.terminate());
    await waitForNetworkQuiet(page, 'network-quiet');

    expect(waits).toMatchObject([{ reason: 'quiet', held: [{ url: origin + leaves, pending: false }] }]);
    expect(waits[0]!.held![0]!.workerClosed).toBe(workerClosed || undefined);
    if (workerClosed) expect(waits[0]!.ms).toBeLessThan(3_000);
    else expect(waits[0]!.held![0]!.ms).toBeGreaterThanOrEqual(slowMs - 50);
  });
});

describe('withEvaluateTimeout', () => {
  it('resolves normal evaluates', async () => {
    const result = await withEvaluateTimeout(Promise.resolve(42), 1000);
    expect(result).toBe(42);
  });

  it('rejects with timeout on slow promise', async () => {
    const slow = new Promise((resolve) => setTimeout(resolve, 5_000));
    await expect(withEvaluateTimeout(slow, 50)).rejects.toThrow(/timeout/i);
  });

  it('propagates non-timeout rejections unchanged', async () => {
    const failing = Promise.reject(new Error('custom error'));
    await expect(withEvaluateTimeout(failing, 1000)).rejects.toThrow('custom error');
  });
});
