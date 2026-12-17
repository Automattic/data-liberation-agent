import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import { captureScreenshots } from './screenshotter.js';
import {
  scoreOverlay,
  OVERLAY_THRESHOLD,
  isConsentBanner,
  isProviderPromotion,
  selectOverlayTargets,
  dismissOverlays,
  type OverlayCandidate,
  type ScrollLockState,
  type OverlayDetection,
} from './page-helpers.js';

// A fully benign fixed/sticky element (e.g. a sticky site header).
const benign = (over: Partial<OverlayCandidate> = {}): OverlayCandidate => ({
  idx: 0,
  selector: 'header.site',
  role: null,
  ariaModal: false,
  zIndex: 100,
  coverageRatio: 0.08,
  hasBackdrop: false,
  vendorHint: false,
  text: 'home about contact',
  ariaLabel: null,
  hasCloseAffordance: false,
  ...over,
});
const noLock: ScrollLockState = { active: false };
const lock: ScrollLockState = { active: true };

describe('scoreOverlay', () => {
  it('scores a klaviyo-shaped modal above the takeover threshold', () => {
    const modal = benign({
      selector: 'div.klaviyo-form',
      role: 'dialog',
      ariaModal: true,
      zIndex: 10000001,
      coverageRatio: 0.7,
      vendorHint: true,
    });
    const { score, signals } = scoreOverlay(modal, lock);
    // dialog(3) + scroll-lock(3) + coverage>=50(2) + z>=1e5(2) + vendor(1) = 11
    expect(score).toBe(11);
    expect(score).toBeGreaterThanOrEqual(OVERLAY_THRESHOLD);
    expect(signals).toEqual(
      expect.arrayContaining(['dialog', 'scroll-lock', 'coverage>=50', 'z>=1e5', 'vendor']),
    );
  });

  it('keeps a benign sticky header below threshold even when scroll is locked elsewhere', () => {
    // scroll-lock alone (+3) must not push generic chrome over the line.
    expect(scoreOverlay(benign(), lock).score).toBe(3);
    expect(scoreOverlay(benign(), lock).score).toBeLessThan(OVERLAY_THRESHOLD);
  });

  it('keeps a bare role=dialog tooltip (no lock, small, low z) below threshold', () => {
    const tip = benign({ role: 'dialog', coverageRatio: 0.05, zIndex: 50 });
    expect(scoreOverlay(tip, noLock).score).toBe(3);
  });

  it('keeps a fixed full-screen parallax background below threshold without scroll-lock', () => {
    const bg = benign({ coverageRatio: 1, zIndex: 0 });
    expect(scoreOverlay(bg, noLock).score).toBe(3); // coverage>=90 only
  });
});

describe('isConsentBanner', () => {
  it('flags a banner by consent keyword in its text', () => {
    expect(isConsentBanner(benign({ text: 'we use cookies to improve your experience' }))).toBe(true);
  });

  it('flags a banner by a known consent vendor in its selector', () => {
    expect(isConsentBanner(benign({ selector: 'div#onetrust-banner-sdk', text: 'manage preferences' }))).toBe(true);
  });

  it('recognizes the generic cc-window / cc-banner shape without English consent text', () => {
    expect(isConsentBanner(benign({ selector: 'div.cc-window.cc-banner', text: 'deze website gebruikt gegevens', zIndex: 100000 }))).toBe(true);
  });

  it('does not flag a generic newsletter modal as a consent banner', () => {
    expect(isConsentBanner(benign({ text: 'join our list for 10 percent off', selector: 'div.popup' }))).toBe(false);
  });

  it('flags a banner by the singular cookie keyword', () => {
    expect(isConsentBanner(benign({ text: 'this site uses a cookie' }))).toBe(true);
  });

  it('does not flag a menu whose only consent-like words are link labels', () => {
    expect(isConsentBanner(benign({
      text: 'home about privacy policy contact', hasMenu: true, nonLinkText: '',
    }))).toBe(false);
  });

  it('still flags a consent notice that also lists policy links', () => {
    expect(isConsentBanner(benign({
      text: 'we use cookies. privacy policy cookie policy terms accept',
      hasMenu: true, nonLinkText: 'we use cookies. accept',
    }))).toBe(true);
  });
});

describe('isProviderPromotion', () => {
  it('flags fixed hosting acquisition chrome', () => {
    expect(isProviderPromotion(benign({
      selector: 'div#provider-footer-signup',
      text: 'powered by provider create your own unique website get started',
      coverageRatio: 0.03,
    }))).toBe(true);
  });

  it('keeps authored calls to action and provider credits without signup intent', () => {
    expect(isProviderPromotion(benign({ text: 'get started with our photography packages' }))).toBe(false);
    expect(isProviderPromotion(benign({ text: 'powered by renewable energy' }))).toBe(false);
  });
});

describe('selectOverlayTargets', () => {
  it('returns takeovers (highest score first) then consent banners, dropping benign chrome', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: true },
      candidates: [
        benign({ idx: 0, selector: 'header.site' }),                       // benign → dropped
        benign({ idx: 1, selector: 'div.klaviyo', role: 'dialog', ariaModal: true, coverageRatio: 0.7, zIndex: 10000001, vendorHint: true }), // strong takeover
        benign({ idx: 2, selector: 'div.cookie-bar', text: 'we use cookies', coverageRatio: 0.09, zIndex: 50 }), // consent (score 3, below threshold)
        benign({ idx: 3, selector: 'div.modal', role: 'dialog', coverageRatio: 0.6 }), // weaker takeover (3+3+2=8 with lock)
      ],
    };
    const targets = selectOverlayTargets(detection);
    expect(targets.map((t) => t.idx)).toEqual([1, 3, 2]); // takeovers by score desc, then consent
    expect(targets[0].kind).toBe('takeover');
    expect(targets[2].kind).toBe('consent');
    expect(targets[2].signals).toContain('consent');
  });

  it('returns nothing for a page of only benign fixed chrome', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: false },
      candidates: [benign({ idx: 0 }), benign({ idx: 1, selector: 'footer.site' })],
    };
    expect(selectOverlayTargets(detection)).toEqual([]);
  });

  it('removes hosting provider self-promotion without treating site chrome as a takeover', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: false },
      candidates: [
        benign({ idx: 0, selector: 'header.site' }),
        benign({ idx: 1, selector: 'div#provider-footer-signup', text: 'powered by provider create your own website get started', coverageRatio: 0.03 }),
      ],
    };
    expect(selectOverlayTargets(detection)).toEqual([
      expect.objectContaining({ idx: 1, kind: 'provider-promotion', signals: expect.arrayContaining(['provider-promotion']) }),
    ]);
  });

  it('classifies consent independently of the takeover score', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: true },
      candidates: [
        benign({ idx: 0, selector: 'div.gdpr-wall', text: 'we use cookies', role: 'dialog', coverageRatio: 0.95 }),
      ],
    };
    const targets = selectOverlayTargets(detection);
    expect(targets).toHaveLength(1);
    expect(targets[0].kind).toBe('consent');
  });

  it('drops thin sticky chrome that only reaches threshold via scroll-lock + a sibling backdrop', () => {
    // score = scroll-lock(3) + backdrop(1) = 4 (== threshold), but no modal role and
    // tiny coverage → NOT a takeover. (This is the false-positive the gate guards.)
    const detection: OverlayDetection = {
      scrollLock: { active: true },
      candidates: [benign({ idx: 0, selector: 'header.site', hasBackdrop: true, coverageRatio: 0.08 })],
    };
    expect(selectOverlayTargets(detection)).toEqual([]);
  });

  it('does not treat a sticky header close/menu descendant as takeover evidence', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: true },
      candidates: [benign({
        idx: 0, selector: 'header#header', zIndex: 1000, hasCloseAffordance: true,
      })],
    };
    expect(selectOverlayTargets(detection)).toEqual([]);
  });

  it('preserves a semantic header whose text includes a nested cookie banner', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: false },
      candidates: [benign({
        idx: 0, selector: 'header.site-header', isLandmark: true,
        text: 'By using this website, you agree to our use of cookies. Accept Services Team Contact Us',
        coverageRatio: 0.24,
      })],
    };
    expect(selectOverlayTargets(detection)).toEqual([]);
  });

  it('keeps a small scroll-locking modal that carries its own dialog semantics', () => {
    // score = dialog(3) + scroll-lock(3) = 6; coverage only 0.09 but aria-modal → takeover.
    const detection: OverlayDetection = {
      scrollLock: { active: true },
      candidates: [benign({ idx: 0, selector: 'div.age-gate', ariaModal: true, coverageRatio: 0.09 })],
    };
    const targets = selectOverlayTargets(detection);
    expect(targets).toHaveLength(1);
    expect(targets[0].kind).toBe('takeover');
  });

  it('keeps a full-screen application canvas when the page intentionally disables scrolling', () => {
    const detection: OverlayDetection = {
      scrollLock: { active: true },
      candidates: [benign({ idx: 0, selector: 'canvas#canvas', coverageRatio: 1 })],
    };
    expect(selectOverlayTargets(detection)).toEqual([]);
  });

  it('keeps a full-viewport, high-z layer that holds the document\'s text: it is the page', () => {
    const root = benign({
      idx: 0, selector: 'div#app', coverageRatio: 1, zIndex: 100000, hasCloseAffordance: true,
    });
    expect(selectOverlayTargets({ scrollLock: noLock, candidates: [{ ...root, textShare: 0.2 }] })).toHaveLength(1);
    expect(selectOverlayTargets({ scrollLock: noLock, candidates: [{ ...root, textShare: 1 }] })).toEqual([]);
  });
});

// A scroll-locking newsletter modal with a working close button, a backdrop, and
// — crucially — a benign sticky header that must survive dismissal untouched.
const MODAL_CLOSE_FIXTURE = `<!doctype html><html><head><style>
  body.locked { overflow: hidden; }
  #hdr { position: sticky; top: 0; height: 60px; z-index: 100; background: #eee; }
  #bg  { position: fixed; inset: 0; z-index: 2147482000; background: rgba(0,0,0,.5); }
  #m   { position: fixed; inset: 0; z-index: 2147483000; background: #fff; }
</style></head><body class="locked">
  <header id="hdr">site nav</header>
  <div id="bg"></div>
  <div id="m" role="dialog" aria-modal="true">
    <button aria-label="Close" id="x">×</button>
    <p>Join our fictional newsletter</p>
  </div>
  <main style="height:3000px">content</main>
  <script>
    document.getElementById('x').addEventListener('click', function () {
      document.getElementById('m').remove();
      document.getElementById('bg').remove();
      document.body.classList.remove('locked');
    });
  </script>
</body></html>`;

describe('dismissOverlays — Tier 1 graceful close (Playwright)', () => {
  it('clicks the modal close button, restoring scroll and leaving chrome + no stamps', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(MODAL_CLOSE_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page);

      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].method).toBe('close-click');
      expect(dismissed[0].kind).toBe('takeover');

      // modal + backdrop gone, scroll restored
      expect(await page.locator('#m').count()).toBe(0);
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
      // benign sticky header untouched
      expect(await page.locator('#hdr').count()).toBe(1);
      // no detection stamps leaked into the DOM (would otherwise be captured)
      expect(await page.evaluate(() =>
        document.querySelectorAll('[data-lib-overlay],[data-lib-overlay-close]').length)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('returns [] (never throws) on a page with no overlays', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent('<!doctype html><body><main style="height:2000px">plain</main></body>');
    try {
      expect(await dismissOverlays(page)).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('preserves pointer-inert decorative fixed layers instead of dismissing them', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
      body { margin: 0; overflow: hidden; }
      #wall, #shade { position: fixed; inset: 0; pointer-events: none; }
      #wall { opacity: .3; background: repeating-linear-gradient(45deg, #f0f 0 20px, #0ff 20px 40px); }
      #shade { background: radial-gradient(ellipse, transparent 30%, rgba(0,0,0,.85)); }
    </style></head><body><div id="wall"></div><div id="shade"></div><main>content</main></body></html>`);
    try {
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('#wall').evaluate((el) => getComputedStyle(el).display)).not.toBe('none');
      expect(await page.locator('#shade').evaluate((el) => getComputedStyle(el).display)).not.toBe('none');
    } finally { await page.close(); }
  });

  it('preserves a full-viewport application canvas on a scroll-locked page', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
      body { margin: 0; overflow: hidden; }
      #canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; }
    </style></head><body><canvas id="canvas"></canvas><main>Application</main></body></html>`);
    try {
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('#canvas').count()).toBe(1);
    } finally {
      await page.close();
    }
  });

  it('preserves a sticky in-flow gallery whose only close control sits in a closed nested dialog', async ({ newPage }) => {
    // A product media column stays sticky beside the product details and
    // carries its zoom lightbox, closed, inside it. The lightbox close button is
    // not rendered, so it is no evidence that the gallery is a dismissible layer.
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<!doctype html><html><head><style>
      html, body { margin: 0; overflow: hidden; }
      .product { display: grid; grid-template-columns: 2fr 1fr; }
      .gallery { position: sticky; top: 0; z-index: 1; display: grid; grid-template-columns: 1fr 1fr; }
      .gallery figure { margin: 0; height: 800px; background: #c63; }
    </style></head><body><div class="product">
      <div class="gallery">
        <figure>Artwork view 1</figure><figure>Artwork view 2</figure>
        <dialog><button class="close-button" aria-label="Close">×</button></dialog>
      </div>
      <div class="details"><h1>Artwork</h1><p>Price</p></div>
    </div></body></html>`);
    try {
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('.gallery').evaluate((el) => getComputedStyle(el).display)).toBe('grid');
    } finally {
      await page.close();
    }
  });
});

// A cart drawer (ponte-bonita018, #2468): fixed role=alertdialog, ~60% of the
// viewport, parked off-screen by translate-x-full until the cart opens. It is
// not blocking anything, so neither capture nor compare may hide it.
const drawerPage = (drawerStyle: string, attrs = '') => `<!doctype html><html><head><style>
  body { margin: 0; }
  .drawer { position: fixed; top: 0; right: 0; width: 60vw; height: 100vh; z-index: 1000;
    background: #fff; ${drawerStyle} }
</style></head><body>
  <div class="drawer" role="alertdialog" ${attrs}>
    <p>Su pedido</p><button aria-label="Close">×</button><a href="/shop">CONTINUAR COMPRANDO</a>
  </div>
  <main style="height:2000px">Page content stays.</main>
</body></html>`;

describe('dismissOverlays — off-viewport and aria-hidden layers are not takeovers (Playwright)', () => {
  it.for([
    { name: 'drawer translated fully off-viewport', html: drawerPage('transform: translateX(100%);'), dismissed: false },
    { name: 'drawer positioned past the left edge', html: drawerPage('right: auto; left: -60vw;'), dismissed: false },
    { name: 'on-screen drawer marked aria-hidden', html: drawerPage('', 'aria-hidden="true"'), dismissed: false },
    { name: 'visible full-viewport modal', html: drawerPage('width: 100vw;', 'aria-modal="true"'), dismissed: true },
  ])('$name → dismissed: $dismissed', async ({ html, dismissed }, { newPage }) => {
    const page = await newPage({ viewport: { width: 768, height: 1024 } });
    await page.setContent(html);
    try {
      const result = await dismissOverlays(page);
      expect(result.length > 0).toBe(dismissed);
      const drawerText = await page.locator('.drawer').evaluate((el) =>
        getComputedStyle(el).display === 'none' || !el.isConnected ? '' : (el.textContent || '').replace(/\s+/g, ' ').trim());
      if (dismissed) expect(drawerText).toBe('');
      else expect(drawerText).toBe('Su pedido×CONTINUAR COMPRANDO');
    } finally {
      await page.close();
    }
  });
});

describe('dismissOverlays — a layer holding the page content (Playwright)', () => {
  it('leaves a full-viewport, high-z root that contains the page content in place', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
      body { margin: 0; }
      #root { position: fixed; inset: 0; z-index: 100000; background: #fff; }
    </style></head><body><div id="root">
      <button aria-label="Close">×</button>
      <h1>Members area</h1><p>Please enter the password below.</p>
      <form><input type="password"><button>Go</button></form>
    </div></body></html>`);
    try {
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('#root h1').count()).toBe(1);
    } finally {
      await page.close();
    }
  });
});

// A scroll-locking modal with NO close control that closes on Escape.
const MODAL_ESCAPE_FIXTURE = `<!doctype html><html><head><style>
  body.locked { overflow: hidden; }
  #m { position: fixed; inset: 0; z-index: 999999; background: #fff; }
</style></head><body class="locked">
  <div id="m" role="dialog" aria-modal="true"><p>No close button here</p></div>
  <main style="height:3000px">content</main>
  <script>
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        document.getElementById('m').remove();
        document.body.classList.remove('locked');
      }
    });
  </script>
</body></html>`;

describe('dismissOverlays — Tier 2 Escape (Playwright)', () => {
  it('falls back to Escape when there is no close control', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(MODAL_ESCAPE_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].method).toBe('escape');
      expect(await page.locator('#m').count()).toBe(0);
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
    } finally {
      await page.close();
    }
  });
});

// A bottom cookie strip (no scroll-lock) with Reject + Accept; each records the
// choice so we can assert reject is preferred, and removes the strip.
const CONSENT_FIXTURE = `<!doctype html><html><head><style>
  #c { position: fixed; left: 0; right: 0; bottom: 0; height: 90px; z-index: 5000; background: #222; color: #fff; }
</style></head><body>
  <div id="c">
    <span>We use cookies to improve your experience.</span>
    <button id="acc">Accept</button>
    <button id="rej">Reject</button>
  </div>
  <main style="height:3000px">content</main>
  <script>
    function done(which){ window.__consent = which; document.getElementById('c').remove(); }
    document.getElementById('acc').addEventListener('click', function(){ done('accept'); });
    document.getElementById('rej').addEventListener('click', function(){ done('reject'); });
  </script>
</body></html>`;

describe('dismissOverlays — consent banner (Playwright)', () => {
  it('preserves ordinary in-flow cookie preference content with an action control', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><body><main>
      <section class="cookie-preferences"><h2>Cookie preferences</h2><p>Edit cookie preferences for this account.</p><button>Save preferences</button></section>
      <p>${'Useful account content. '.repeat(50)}</p>
    </main></body>`);
    try {
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('.cookie-preferences').count()).toBe(1);
    } finally {
      await page.close();
    }
  });

  it('preserves business chrome when a static consent notice is nested inside its header', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
      body { margin: 0; }
      header { position: fixed; top: 0; width: 100%; height: 180px; z-index: 1000; }
    </style></head><body>
      <header id="business-header">
        <section>We use cookies to improve your experience.</section>
        <a id="brand" href="/">Example Brand</a><nav><a href="/services">Services</a></nav>
      </header>
      <main style="height:3000px">${'Useful business content. '.repeat(50)}</main>
    </body></html>`);
    try {
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('#business-header').count()).toBe(1);
      expect(await page.locator('#brand').textContent()).toBe('Example Brand');
      expect(await page.locator('nav a').getAttribute('href')).toBe('/services');
    } finally {
      await page.close();
    }
  });

  it('keeps a script-pinned header inside a placeholder wrapper with its menu links', async ({ newPage }) => {
    const page = await newPage({ viewport: { width: 1280, height: 800 } });
    // A jQuery-sticky style plugin: wraps the header in a placeholder that keeps
    // its height, then pins the header (fixed) even at the top of the page. The
    // menu links to a privacy policy page, which is navigation, not consent.
    await page.setContent(`<!doctype html><html><head><style>
      body { margin: 0; }
      #site-header { height: 56px; background: #fff; width: 100%; z-index: 10; }
      #site-header.pinned { position: fixed; top: 0; left: 0; }
      #site-header li { display: inline-block; margin-right: 12px; }
    </style></head><body>
      <div id="page">
        <div id="site-header">
          <a id="logo" href="/">Example Mission</a>
          <ul class="menu">
            <li><a href="/">Home</a></li>
            <li><a href="/story">Our Story</a></li>
            <li><a href="/news">News</a></li>
            <li><a href="/contact">Contact</a></li>
            <li><a href="/privacy-policy">Privacy Policy</a></li>
          </ul>
        </div>
        <main style="height:3000px">${'Useful mission content. '.repeat(50)}</main>
      </div>
      <script>
        const header = document.querySelector('#site-header');
        const placeholder = document.createElement('div');
        placeholder.className = 'sticky-wrapper';
        placeholder.style.height = header.offsetHeight + 'px';
        header.parentNode.insertBefore(placeholder, header);
        placeholder.appendChild(header);
        header.classList.add('pinned');
      </script>
    </body></html>`);
    try {
      expect(await page.locator('.sticky-wrapper > #site-header').count()).toBe(1);
      expect(await dismissOverlays(page)).toEqual([]);
      expect(await page.locator('.sticky-wrapper > #site-header').count()).toBe(1);
      expect(await page.locator('#site-header .menu a').evaluateAll((links) => links.map((a) => a.getAttribute('href'))))
        .toEqual(['/', '/story', '/news', '/contact', '/privacy-policy']);
      expect(await page.locator('[data-lib-overlay]').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('dismisses a shadow consent host by its action control', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><body><aside id="usercentrics-cmp-ui"></aside><main style="height:2000px">Page content stays.</main>
      <script>
        const host = document.querySelector('#usercentrics-cmp-ui');
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<div style="position:fixed;inset:auto 0 0;height:160px;background:#111;color:#fff"><p>We use cookies.</p><button>Deny</button><button>Accept All</button></div>';
        root.querySelector('button').addEventListener('click', () => host.remove());
      </script></body>`);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].kind).toBe('consent');
      expect(dismissed[0].method).toBe('close-click');
      expect(await page.locator('#usercentrics-cmp-ui').count()).toBe(0);
      expect(await page.locator('main').textContent()).toContain('Page content stays.');
    } finally {
      await page.close();
    }
  });

  it('dismisses a cookie banner, preferring reject', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(CONSENT_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].kind).toBe('consent');
      expect(dismissed[0].method).toBe('close-click');
      expect(await page.locator('#c').count()).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { __consent?: string }).__consent)).toBe('reject');
    } finally {
      await page.close();
    }
  });

  it('dismisses consent nested in a semantic header without removing logo or navigation', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
      header { position: fixed; inset: 0 0 auto; height: 150px; background: #111; color: white; }
      #nested-cookie { height: 80px; background: #222; }
    </style></head><body>
      <header id="site-header">
        <img id="logo" alt="Example logo" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">
        <nav><a href="/services">Services</a><a href="/team">Team</a></nav>
        <section id="nested-cookie" aria-label="Cookie banner">
          <span>By using this website, you agree to our use of cookies.</span>
          <button id="accept">Accept</button>
        </section>
      </header>
      <main style="height:3000px">Page content keeps the header from owning all text.</main>
      <script>document.querySelector('#accept').addEventListener('click', () => document.querySelector('#nested-cookie').remove())</script>
    </body></html>`);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].kind).toBe('consent');
      expect(await page.locator('#nested-cookie').count()).toBe(0);
      expect(await page.locator('#site-header').count()).toBe(1);
      expect(await page.locator('#logo').count()).toBe(1);
      expect(await page.locator('header nav a').allTextContents()).toEqual(['Services', 'Team']);
      expect(await page.locator('[data-lib-overlay]').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('still dismisses an explicit modal dialog landmark', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><body>
      <header id="modal-header" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white">
        <button aria-label="Close">×</button><p>Welcome to this site</p>
      </header><main>Page content</main>
    </body></html>`);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].kind).toBe('takeover');
      // Hidden in place (#917), never deleted from a live framework document.
      expect(await page.locator('#modal-header').count()).toBe(1);
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('#modal-header')!).display)).toBe('none');
    } finally {
      await page.close();
    }
  });
});

// Closing modal A injects modal B (a second scroll-locking dialog). Only a
// re-detect round can catch B — a single pass would leave it captured.
const STACKED_FIXTURE = `<!doctype html><html><head><style>
  body.locked { overflow: hidden; }
  .ov { position: fixed; inset: 0; z-index: 999999; background: #fff; }
</style></head><body class="locked">
  <div id="a" class="ov" role="dialog" aria-modal="true">
    <button aria-label="Close" id="ax">×</button>A
  </div>
  <main style="height:3000px">content</main>
  <script>
    document.getElementById('ax').addEventListener('click', function () {
      document.getElementById('a').remove();
      var b = document.createElement('div');
      b.id = 'b'; b.className = 'ov'; b.setAttribute('role', 'dialog'); b.setAttribute('aria-modal', 'true');
      b.innerHTML = '<button aria-label="Close" id="bx">×</button>B';
      document.body.appendChild(b);
      document.getElementById('bx').addEventListener('click', function () {
        document.getElementById('b').remove();
        document.body.classList.remove('locked');
      });
    });
  </script>
</body></html>`;

describe('dismissOverlays — stacked overlays (Playwright)', () => {
  it('clears a second overlay that only appears after the first is dismissed', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(STACKED_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed.length).toBe(2);
      expect(await page.locator('.ov').count()).toBe(0);
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
    } finally {
      await page.close();
    }
  });

  it('respects maxRounds: a single round leaves the late overlay', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(STACKED_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page, { maxRounds: 1 });
      expect(dismissed.length).toBe(1); // only A; B surfaced after round 1 ended
      expect(await page.locator('#b').count()).toBe(1);
    } finally {
      await page.close();
    }
  });
});

// An un-closeable scroll-locking modal: no close control, no Escape handler.
const MODAL_STUBBORN_FIXTURE = `<!doctype html><html><head><style>
  body.locked { overflow: hidden; }
  #bg { position: fixed; inset: 0; z-index: 999998; background: rgba(0,0,0,.6); }
  #m  { position: fixed; inset: 0; z-index: 999999; background: #fff; }
</style></head><body class="locked">
  <div id="bg"></div>
  <div id="m" role="dialog" aria-modal="true"><p>You cannot close me</p></div>
  <main style="height:3000px">content</main>
</body></html>`;

describe('dismissOverlays — Tier 3 hide in place (Playwright)', () => {
  it('hides the overlay + backdrop and force-unlocks scroll as a last resort', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(MODAL_STUBBORN_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].method).toBe('hide');
      // Hidden in place, never deleted: the nodes stay children of the node
      // their runtime put them under, so a framework commit that touches them
      // later cannot crash for finding them gone (#917).
      expect(await page.locator('#m').count()).toBe(1);
      expect(await page.locator('#bg').count()).toBe(1); // backdrop hidden too
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('#m')!).display)).toBe('none');
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('#bg')!).display)).toBe('none');
      // The `body.locked` class is NOT a recognized scroll-lock name, so it
      // legitimately survives — we force scroll open via an important inline
      // override instead of removing site classes. Assert the real contract:
      // scroll is restored.
      expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
    } finally {
      await page.close();
    }
  });
});

// A cookie banner whose Accept button has NO dismiss handler (so it falls
// through to Tier 3 force-remove), sharing <body> with a real full-viewport
// fixed element that must NOT be deleted as a "backdrop".
const CONSENT_STUBBORN_FIXTURE = `<!doctype html><html><head><style>
  #hero { position: fixed; inset: 0; z-index: 1; background: #ddd; }
  #c { position: fixed; left: 0; right: 0; bottom: 0; height: 80px; z-index: 5000; background: #222; color: #fff; }
</style></head><body>
  <div id="hero">full-screen background content</div>
  <div id="c"><span>We use cookies.</span><button id="acc">Accept</button></div>
  <main style="height:3000px">content</main>
</body></html>`;

describe('dismissOverlays — consent reaching Tier 3 does not neutralize a full-screen sibling (Playwright)', () => {
  it('hides only the consent strip, preserving an unrelated full-viewport fixed element', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(CONSENT_STUBBORN_FIXTURE);
    try {
      const dismissed = await dismissOverlays(page);
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0].kind).toBe('consent');
      expect(dismissed[0].method).toBe('hide'); // dead Accept button → fell through to Tier 3
      expect(await page.locator('#c').count()).toBe(1);    // strip hidden in place
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('#c')!).display)).toBe('none');
      expect(await page.locator('#hero').count()).toBe(1); // full-screen sibling PRESERVED
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('#hero')!).display)).not.toBe('none');
    } finally {
      await page.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Integration: captureScreenshots dismisses overlays before capture
// ---------------------------------------------------------------------------

const TMP_ROOT = join(process.cwd(), '.tmp-test');

const MODAL_PAGE = `<!doctype html><html><head><style>
  body.locked { overflow: hidden; }
  #m { position: fixed; inset: 0; z-index: 2147483000; background: #fff; }
</style></head><body class="locked">
  <div id="m" role="dialog" aria-modal="true">
    <button aria-label="Close" id="x">×</button>
    <p data-modal-marker>FICTIONAL POPUP TEXT</p>
  </div>
  <h1>Real Page Heading</h1>
  <div style="height:3000px;background:linear-gradient(#fff,#000)">tall content</div>
  <script>
    document.getElementById('x').addEventListener('click', function () {
      document.getElementById('m').remove();
      document.body.classList.remove('locked');
    });
  </script>
</body></html>`;

describe('captureScreenshots integration — overlay dismissed before capture (real Chromium)', () => {
  it.skipIf(process.env.SKIP_BROWSER_TESTS)('captures the page without the modal markup', async ({ serve }) => {
    mkdirSync(TMP_ROOT, { recursive: true });
    const outputDir = mkdtempSync(join(TMP_ROOT, 'overlay-int-'));
    const { server } = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(MODAL_PAGE);
    });

    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/`;
    try {
      await captureScreenshots({ urls: [url], outputDir });

      // Desktop HTML was captured (html/<slug>.html) and is modal-free.
      const htmlPath = join(outputDir, 'html', 'homepage.html');
      expect(existsSync(htmlPath)).toBe(true);
      const html = readFileSync(htmlPath, 'utf8');
      expect(html).toContain('Real Page Heading');
      expect(html).not.toContain('data-modal-marker');
      expect(html).not.toContain('data-lib-overlay');

      // Manifest recorded the dismissal.
      const manifest = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(manifest.entries[url].dismissed?.[0]?.method).toBe('close-click');
    } finally {

      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 60_000);
});
