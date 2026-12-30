import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { mergeConsentLayouts } from '../consent-banner-layout.js';
import { dismissOverlays } from './page-helpers.js';

it('opens outer bounds and merges only adjacent identical observations in viewport order', () => {
  expect(mergeConsentLayouts([
    { min_width: 1440, max_width: 1440, direction: 'row', button_align: 'end' },
    { min_width: 402, max_width: 402, direction: 'column', button_align: 'end' },
    { min_width: 768, max_width: 768, direction: 'row', button_align: 'end' },
  ])).toEqual([
    { max_width: 402, direction: 'column', button_align: 'end' },
    { min_width: 768, direction: 'row', button_align: 'end' },
  ]);
  expect(mergeConsentLayouts([
    { min_width: 402, max_width: 402, direction: 'row' },
    { min_width: 768, max_width: 768, direction: 'column' },
    { min_width: 1440, max_width: 1440, direction: 'row' },
  ])).toEqual([
    { max_width: 402, direction: 'row' },
    { min_width: 768, max_width: 768, direction: 'column' },
    { min_width: 1440, direction: 'row' },
  ]);
  expect(mergeConsentLayouts([{ min_width: 1440, max_width: 1440, direction: 'row' }]))
    .toEqual([{ direction: 'row' }]);
  expect(mergeConsentLayouts([
    { max_width: 414, direction: 'column' },
    { min_width: 415, direction: 'row' },
    { min_width: 1440, max_width: 1440, direction: 'row' },
  ])).toEqual([{ max_width: 414, direction: 'column' }, { min_width: 415, direction: 'row' }]);
});

it('keeps otherwise identical layouts distinct when message margins differ', () => {
  expect(mergeConsentLayouts([
    { min_width: 390, max_width: 390, direction: 'row', text_margin: '0px 0px 15px' },
    { min_width: 414, max_width: 414, direction: 'row', text_margin: '0px 0px 15px' },
    { min_width: 415, max_width: 415, direction: 'row', text_margin: '0px 15px 0px 0px' },
    { min_width: 1440, max_width: 1440, direction: 'row', text_margin: '0px 15px 0px 0px' },
  ])).toEqual([
    { max_width: 414, direction: 'row', text_margin: '0px 0px 15px' },
    { min_width: 415, direction: 'row', text_margin: '0px 15px 0px 0px' },
  ]);
});

it('keeps fixed panel widths per breakpoint but merges a panel that follows the viewport', () => {
  // A centered card that is 350px wide up to a breakpoint and 406px beyond it.
  expect(mergeConsentLayouts([
    { min_width: 1440, max_width: 1440, direction: 'column', span: 'inset', inline: 'center', width: 406 },
    { min_width: 768, max_width: 768, direction: 'column', span: 'inset', inline: 'center', width: 350 },
    { min_width: 1023, max_width: 1023, direction: 'column', span: 'inset', inline: 'center', width: 350 },
    { min_width: 1024, max_width: 1024, direction: 'column', span: 'inset', inline: 'center', width: 406 },
  ])).toEqual([
    { max_width: 1023, direction: 'column', span: 'inset', inline: 'center', width: 350 },
    { min_width: 1024, direction: 'column', span: 'inset', inline: 'center', width: 406 },
  ]);
  // Widths on one line across viewports (constant gutters, a share of the
  // viewport) are one fluid layout.
  for (const widths of [[342, 867, 1392], [351, 824, 1296]]) {
    expect(mergeConsentLayouts([390, 915, 1440].map((viewport, i) => (
      { min_width: viewport, max_width: viewport, direction: 'row' as const, span: 'inset' as const, inline: 'center' as const, width: widths[i] }
    )))).toEqual([{ direction: 'row', span: 'inset', inline: 'center' }]);
  }
});

// On phones the text column gives up its own box (`display: contents`) so its
// title and body join the banner's grid.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads the layout whose text wrapper is display: contents', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<style>
    #cookie-banner{position:fixed;left:12px;right:12px;bottom:12px;padding:20px;background:#fff;border-radius:14px}
    .inner{display:flex;align-items:center;gap:14px}.copy{flex:1}
    p{margin:0}button{height:40px}
    @media(max-width:600px){.inner{display:grid;grid-template-columns:1fr}.copy{display:contents}}
  </style><main><h1>Page title</h1><p>${'Page copy. '.repeat(40)}</p></main>
  <div id="cookie-banner" role="dialog" aria-label="Cookie consent"><div class="inner">
    <div class="copy"><p>We value your privacy</p><p>We use cookies to improve your experience and measure traffic.</p></div>
    <div><button onclick="this.closest('#cookie-banner').remove()">Reject</button><button onclick="this.closest('#cookie-banner').remove()">Accept</button></div>
  </div></div>`);
  const [dismissed] = await dismissOverlays(page, { consentViewports: [{ width: 1440, height: 900 }, { width: 768, height: 900 }, { width: 390, height: 844 }] });
  expect(dismissed?.consentBanner?.position).toBe('bottom');
  expect(dismissed?.consentBanner?.presentation?.layout).toMatchObject([
    { max_width: 600, direction: 'column', inline_offset: 12 },
    { min_width: 601, direction: 'row', inline_offset: 12 },
  ]);
});

it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads a bottom banner taller than the viewport as a bottom banner', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<main><h1>Page title</h1><p>${'Page copy. '.repeat(40)}</p></main>
  <div id="cookie-banner" role="dialog" aria-label="Cookie consent" style="position:fixed;left:12px;right:12px;bottom:12px;height:1100px;background:#fff">
    <p>We use cookies to improve your experience and measure traffic.</p><button onclick="this.parentNode.remove()">Accept</button>
  </div>`);
  const [dismissed] = await dismissOverlays(page);
  expect(dismissed?.consentBanner).toMatchObject({ position: 'bottom', presentation: { edge_offset: '12px' } });
});

// A consent platform (Usercentrics) renders its banner in the shadow tree of
// an empty host placed after the page content: nothing is parked off-screen.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads a shadow-hosted banner without waiting for an entrance', async ({ newPage }) => {
  const { chromium } = await import('playwright');

  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<main style="min-height:1200px"><h1>Page title</h1></main><aside id="usercentrics-cmp-ui"></aside><script>document.querySelector('aside').attachShadow({ mode: 'open' }).innerHTML = '<div style="position:fixed;left:0;right:0;bottom:0;height:240px;padding:24px;background:#fff"><p>This site uses cookies to analyse traffic.</p><button onclick="this.getRootNode().host.remove()">Accept All</button></div>'</script>`);
    // Count entrance-loop checks in the browser instead of timing protocol
    // round trips, which also include unrelated worker/Chromium scheduling.
    await page.evaluate(() => {
      const host = document.querySelector('aside')!;
      const bounds = host.getBoundingClientRect.bind(host);
      const state = window as typeof window & { entranceChecks: number };
      state.entranceChecks = 0;
      host.getBoundingClientRect = () => { state.entranceChecks++; return bounds(); };
    });
    const dismissed = await dismissOverlays(page);
    expect(dismissed.map(item => [item.kind, item.selector])).toEqual([['consent', 'aside#usercentrics-cmp-ui']]);
    // A zero-area host must not enter the requestAnimationFrame settle loop.
    expect(await page.evaluate(() => (window as typeof window & { entranceChecks: number }).entranceChecks)).toBe(1);
  }
});

// Accepting replaces the banner with a floating settings button in the same host,
// which export drops; a source screenshot must not show it either.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('leaves no settings button behind after a shadow-hosted banner is accepted', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<main><h1>Page title</h1></main><aside id="usercentrics-cmp-ui"></aside><script>const root = document.querySelector('aside').attachShadow({ mode: 'open' }); root.innerHTML = '<div style="position:fixed;left:0;right:0;bottom:0;height:240px;background:#fff"><p>This site uses cookies to analyse traffic.</p><button>Accept All</button></div>'; root.querySelector('button').onclick = () => { root.innerHTML = '<button aria-label="Privacy Settings" style="position:fixed;left:40px;bottom:40px;width:64px;height:64px"></button>'; }</script>`);
  expect((await dismissOverlays(page)).map(item => item.method)).toEqual(['close-click']);
  expect(await page.getByRole('button', { name: 'Privacy Settings' }).isVisible()).toBe(false);
  // The next page remembers the consent: it opens with the button and no banner.
  await page.setContent(`<main><h1>Next page</h1></main><aside id="usercentrics-cmp-ui"></aside><script>document.querySelector('aside').attachShadow({ mode: 'open' }).innerHTML = '<button aria-label="Privacy Settings" style="position:fixed;left:40px;bottom:40px;width:64px;height:64px"></button>'</script>`);
  expect(await dismissOverlays(page)).toEqual([]);
  expect(await page.getByRole('button', { name: 'Privacy Settings' }).isVisible()).toBe(false);
});

// Regression for builder card banners (GoDaddy): a heading title above block-flow
// prose, a stretched control, and a card that slides in by transform to rest at
// one edge on desktop but spans the viewport on mobile.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads a titled card banner with its resting edge, width and stretched control', async ({ newPage }) => {
  const { chromium } = await import('playwright');

  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>.banner{position:fixed;right:0;bottom:-500px;width:400px;margin:24px;box-sizing:border-box;padding:24px;background:#898989;border-radius:7px;box-shadow:0 2px 6px rgba(0,0,0,.3);color:#000;transition:transform .3s}.banner.in{transform:translateY(-500px)}.banner h4{margin:0;padding-bottom:8px;font-size:22px;line-height:27.5px}.banner p{margin:0 0 16px;font-size:16px}.banner button{display:block;width:100%;min-height:40px;margin:24px 0 4px;font-weight:700;letter-spacing:1px}@media (max-width:767px){.banner{left:0;width:auto;margin:0;border-radius:0}}</style><main style="min-height:1200px"><h1>Page title</h1></main><div class="banner" id="cookie-banner"><h4>This website uses cookies.</h4><p>We use cookies to analyze website traffic.</p><button onclick="this.parentNode.remove()">ACCEPT</button></div><script>requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector('.banner').classList.add('in')))</script>`);
    const dismissed = await dismissOverlays(page, { consentViewports: [{ width: 390, height: 844 }] });
    const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
    expect(banner?.title).toBe('This website uses cookies.');
    expect(banner?.text).toBe('We use cookies to analyze website traffic.');
    expect(banner?.presentation).toMatchObject({ edge_offset: '24px', font_size: '16px', box_shadow: 'rgba(0, 0, 0, 0.3) 0px 2px 6px 0px', title: { font_size: '22px', line_height: '27.5px', margin: '0px', padding: '0px 0px 8px' },
      button: { font_weight: '700', letter_spacing: '1px', min_height: '40px', margin: '24px 0px 4px' } });
    expect(banner?.presentation?.layout).toEqual([
      expect.objectContaining({ direction: 'column', button_align: 'stretch', span: 'full', edge_offset: '0px' }),
      expect.objectContaining({ direction: 'column', button_align: 'stretch', span: 'inset', inline: 'end', width: 400, inline_offset: 24, edge_offset: '24px', border_radius: '7px' }),
    ]);
  }
});

// Multi-level consent dialogs (Cookiebot shape): a display-font heading over
// body copy, a screen-reader legend, category toggles, a logo link and several
// opt-in buttons. The message is the heading and body, set in the body's type;
// "Accept all" is the accept control and the logo is not a policy link.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads a multi-level consent dialog as its message and accept-all control', async ({ newPage }) => {
  const { chromium } = await import('playwright');

  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>#CookieDialog{position:fixed;top:200px;left:220px;width:1000px;z-index:1000;background:#fff;font:15px Arial,sans-serif;border-radius:16px}
      h2{font:23px Georgia,serif;margin:0}.body{font-size:14px}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}</style>
      <main><h1>Page title</h1><p>${'Ordinary page copy. '.repeat(60)}</p></main>
      <div id="CookieDialog" role="dialog"><a href="https://vendor.example/about-consent" aria-label="Vendor - opens in a new window"><svg width="80" height="20"></svg></a>
      <h2>This website uses cookies</h2><span class="body">We use cookies to personalise content and ads and to analyse our traffic.</span>
      <fieldset><span class="sr">Consent Selection</span><label><input type="checkbox" checked> Necessary</label><label><input type="checkbox"> Marketing</label></fieldset>
      <button>Decline</button><button>Allow selection</button><button>Accept all</button></div>`);
    const dismissed = await dismissOverlays(page);
    const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
    expect(banner?.title).toBe('This website uses cookies');
    expect(banner?.text).toBe('We use cookies to personalise content and ads and to analyse our traffic.');
    expect(banner?.presentation?.font_size).toBe('14px');
    expect(banner?.presentation?.font_family).toBe('Arial, sans-serif');
    expect(banner?.accept_label).toBe('Accept all');
    expect(banner?.reject_label).toBe('Decline');
    expect(banner?.policy_link).toBeUndefined();
    expect(banner?.colors).not.toHaveProperty('link');
  }
});

// One Chromium session (~1 second): a transparent full-viewport wrapper must not
// obscure the painted panel, and inline links must remain part of the prose.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads a painted panel inside a transparent wrapper and preserves inline link labels', async ({ newPage }) => {
  const { chromium } = await import('playwright');

  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    const fixture = readFileSync(new URL('./fixtures/consent-panel.html', import.meta.url), 'utf8');
    await page.setContent(fixture.replace('</style>', '#cs-banner .cs-panel{background:rgb(3,26,78)}#cs-banner .cs-text{color:#f8f8f8}#cs-banner a{color:#fff}</style>'));
    const dismissed = await dismissOverlays(page);
    const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
    expect(banner?.text).toBe('We collect personal information as specified in the privacy policy and use cookies as specified in the cookie policy. You can change your choice in the preferences panel.');
    expect(banner?.position).toBe('bottom');
    expect(banner?.presentation?.span).toBe('inset');
    expect(banner?.presentation?.edge_offset).toBe('16px');
    expect(banner?.presentation?.padding).toBe('24px');
    expect(banner?.colors?.background).toBe('rgb(3, 26, 78)');
    expect(banner?.colors?.text).toBe('rgb(248, 248, 248)');
    expect(banner?.policy_link).toBeDefined();
    expect(banner?.colors?.link).toBe('rgb(255, 255, 255)');
    expect(banner?.accept_label).toBe('Accept');
    expect(banner?.reject_label).toBe('Reject');
  }
});

// One browser pass (~1 second): Termly uses inline role=button spans as links.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('keeps inline controls in consent prose but excludes standalone actions', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<style>
    #termly-cookie-banner { position:fixed;bottom:0;left:0;right:0;padding:20px;background:white }
  </style><main><h1>Page title</h1><p>${'Ordinary page copy. '.repeat(60)}</p></main>
  <div id="termly-cookie-banner">
    <div data-termly-part="banner-message">We use cookies as described in our <span role="button" tabindex="0" aria-haspopup="dialog" data-testid="cookie-policy-link">Cookie Policy</span>. You can change your cookie settings at any time by clicking “<span role="button" tabindex="0" aria-haspopup="dialog" data-testid="preferences-link">Preferences</span>.”
      <span role="button" style="display:block">Manage cookies</span>
    </div>
    <p>Read <button style="display:inline">more details</button>.</p>
    <div data-termly-part="banner-actions"><button data-tid="banner-accept" onclick="this.closest('#termly-cookie-banner').remove()">Accept</button><button onclick="this.closest('#termly-cookie-banner').remove()">Reject</button><span role="button">Standalone settings</span></div>
  </div>`);
  const dismissed = await dismissOverlays(page);
  const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
  expect(banner?.text).toBe('We use cookies as described in our Cookie Policy. You can change your cookie settings at any time by clicking “Preferences.” Read more details.');
  expect(banner?.accept_label).toBe('Accept');
  expect(banner?.reject_label).toBe('Reject');
});

// One Chromium session (~1 second), through the real readConsentBanner path.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('reads consent controls independently of their language and anchor fragments', async ({ newPage }) => {
  const { chromium } = await import('playwright');

  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    // A real document URL matters: on about:blank, fragment anchors do not
    // resolve to HTTP(S), so the original misclassification would go unnoticed.
    await page.route('https://example.com/page', route => route.fulfill({ body: '<main>Page title</main>', contentType: 'text/html' }));
    await page.goto('https://example.com/page');
    const policy = { label: 'Privacy', href: 'https://example.com/privacy' };
    for (const fixture of [
      {
        controls: `<a href="https://www.dgti.uerj.br/politica-de-privacidade/" id="CONSTANT_OPEN_URL" target="_blank" class="medium cli-plugin-button cli-plugin-main-link">Política de Privacidade</a>
          <a id="wt-cli-accept-all-btn" tabindex="0" role="button" data-cli_action="accept_all" class="wt-cli-element medium cli-plugin-button wt-cli-accept-all-btn cookie_action_close_header cli_action_button">Aceitar Cookies</a>`,
        accept: 'Aceitar Cookies',
        policy: { label: 'Política de Privacidade', href: 'https://www.dgti.uerj.br/politica-de-privacidade/' },
      },
      // cookieinfo draws its accept action as a bare element; on the policy
      // page itself its "more info" anchor links to the page being read.
      ...['https://example.com/privacy', 'https://example.com/page'].map(href => ({
        controls: `<div style="cursor:pointer;float:right">Aceptar</div><span>Si sigues asumiremos que estás de acuerdo. <a href="${href}">Más información</a></span>`,
        accept: 'Aceptar',
        policy: href.endsWith('/page') ? undefined : { label: 'Más información', href },
      })),
      ...['#', '#accept', 'https://example.com/page#accept', 'javascript:void(0)', 'https://example.com/accept'].map(href => ({
        controls: `<a href="${href}">Got it</a><a href="https://example.com/privacy">Privacy</a>`,
        accept: 'Got it', policy,
      })),
    ]) {
      await page.setContent(`<style>
        #cookie-law-info-bar { position:fixed;bottom:0;left:0;width:100%;padding:20px;background:white }
      </style><main><h1>Page title</h1><p>${'Ordinary page copy. '.repeat(60)}</p></main>
      <div id="cookie-law-info-bar"><span><div class="cli-bar-container cli-style-v2">
        <div class="cli-bar-message">Usamos cookies … Ao clicar em “Aceitar Cookies” …</div>
        <div class="cli-bar-btn_container">${fixture.controls}</div>
      </div></span></div>`);
      const dismissed = await dismissOverlays(page);
      const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
      expect(banner?.accept_label).toBe(fixture.accept);
      expect(banner?.policy_link).toEqual(fixture.policy);
    }
  }
});

// One Chromium session (~1 second) covers border omission, gaps and margin-only bisection.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('omits invisible borders and bisects margin-only layout changes', async ({ newPage }) => {
  const { chromium } = await import('playwright');

  {
    const page = await newPage({ viewport: { width: 768, height: 900 } });
    const fixture = readFileSync(new URL('./fixtures/consent-banner.html', import.meta.url), 'utf8');
    for (const [border, gap, expectedGap] of [
      ['none', 'normal', '0px'],
      ['0px solid red', '8px', '8px'],
      ['none', 'normal 8px', '0px 8px'],
    ]) {
      await page.setContent(fixture.replace('</style>', `
        .cc-window { flex-direction:row; align-items:center; gap:${gap} }
        .cc-window button { border:${border}; align-self:auto !important }
      </style>`));
      const dismissed = await dismissOverlays(page, { consentViewports: [{ width: 390, height: 844 }] });
      const presentation = dismissed.find(item => item.consentBanner)?.consentBanner?.presentation;
      // The inset stays near zero even while the slide-in transform moves the box.
      expect(presentation?.edge_offset).toBe('0px');
      expect(presentation?.padding).toBe('12px');
      expect(presentation?.button?.padding).toBe('8px 40px');
      expect(presentation?.gap).toBe(expectedGap);
      expect(presentation?.button).toBeDefined();
      for (const field of ['border_width', 'border_style', 'border_color']) {
        expect(presentation?.button).not.toHaveProperty(field);
      }
      expect(presentation?.layout).toEqual([
        { max_width: 414, direction: 'row', align_items: 'center', button_align: 'end', text_margin: '0px 0px 15px', edge_offset: '0px', span: 'full' },
        { min_width: 415, direction: 'row', align_items: 'center', button_align: 'end', text_margin: '0px 15px 0px 0px', edge_offset: '0px', span: 'full' },
      ]);
    }
  }
});

// A modal card (a custom HTML embed) with a fixed width that steps at a breakpoint.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('bisects the breakpoint where a fixed-width card changes width', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  const popup = (card: string) => `<style>body{margin:0}#cookiePopup{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;z-index:2147483647}.backdrop{position:absolute;inset:0;background:rgba(0,0,0,.75)}
    .card{position:relative;width:336px;padding:50px 35px 30px;border-radius:40px;background:#fff;display:flex;flex-direction:column;align-items:center}
    ${card}</style>
    <main style="min-height:1200px"><h1>Page title</h1><p>${'Page content that is not part of the popup. '.repeat(8)}</p></main>
    <div id="cookiePopup"><div class="backdrop"></div><div class="card"><h2>These are no cookie settings.</h2><p>This is our attitude towards cookies.</p><button onclick="document.getElementById('cookiePopup').remove()">Accept all</button></div></div>`;
  await page.setContent(popup('@media (max-width:1023px){.card{width:280px}}'));
  const dismissed = await dismissOverlays(page, { consentViewports: [{ width: 768, height: 900 }] });
  const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
  expect(banner?.position).toBe('center');
  expect(banner?.presentation?.layout?.map(({ min_width, max_width, span, inline, width }) => ({ min_width, max_width, span, inline, width }))).toEqual([
    { min_width: undefined, max_width: 1023, span: 'inset', inline: 'center', width: 350 },
    { min_width: 1024, max_width: undefined, span: 'inset', inline: 'center', width: 406 },
  ]);
  // A card sized by the viewport stays one fluid layout.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.setContent(popup('.card{width:calc(80% - 70px)}'));
  const fluid = (await dismissOverlays(page, { consentViewports: [{ width: 768, height: 900 }] })).find(item => item.consentBanner)?.consentBanner;
  expect(fluid?.presentation?.layout?.map(({ min_width, max_width, width }) => ({ min_width, max_width, width }))).toEqual([
    { min_width: undefined, max_width: undefined, width: undefined },
  ]);
});

// One real capture/export pass (~15 seconds), no mocked browser or export seams.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('exports consent facts but removes late, differing consent regions and their backdrops', async ({ serve }) => {
  const fixture = readFileSync(new URL('./fixtures/consent-banner.html', import.meta.url), 'utf8');
  const { server } = await serve((req, res) => {
    if (req.url?.includes('liberation-absent-')) { res.writeHead(404); res.end(); return; }
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/other' ? fixture.replace('This website uses cookies for analytics.', 'This website uses cookies for preferences.') : fixture);
  });

  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  mkdirSync('.tmp-test', { recursive: true });
  const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test/consent-'));
  try {
    const result = await captureScreenshots({ urls: [url, `${url}other`, `${url}privacy`], primaryUrl: url, outputDir, concurrency: 1, deviceMode: 'dual',
      // Mount after load-time dismissal, immediately before serialization. The
      // accept handler hides the region without removing its authored DOM.
      beforeSerialize: async (page, ctx) => {
        if (ctx.url !== `${url}other`) return;
        await page.evaluate(() => {
          document.body.insertAdjacentHTML('beforeend', `<div id="late-backdrop" class="overlay-mask" style="position:fixed;inset:0;background:#0004"></div>
            <section id="late-notice" role="region" style="position:fixed;bottom:0;left:0;right:0;background:white;padding:12px">
              <p>This page uses cookies for preferences.</p><a href="/privacy">Privacy policy</a>
              <button onclick="this.parentElement.style.display='none';document.getElementById('late-backdrop').style.display='none'">Accept</button>
            </section>`);
        });
      }, viewports: [
      { id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 390, height: 844 },
    ] });
    expect(result.failed).toBe(0);
    const exportSite = () => exportWebsiteCapture({ outputDir, sourceUrl: url, platform: 'default', summary: {
      routesDiscovered: 3, routesCaptured: result.captured, routesSkipped: result.skipped,
      routesFailed: result.failed, durationMs: result.durationMs,
    }, failures: [] });
    exportSite();
    const fact = JSON.parse(readFileSync(join(outputDir, 'website/consent-banner.json'), 'utf8'));
    expect(fact).toEqual({ schema: 'static-site-importer/consent-banner/v1',
      text: 'This website uses cookies for analytics.', accept_label: 'Accept', reject_label: 'Reject',
      policy_link: { label: 'Privacy policy', href: '/privacy/index.html' }, position: 'bottom',
      colors: { background: 'rgb(34, 34, 34)', text: 'rgb(255, 255, 255)', button_background: 'rgb(153, 153, 153)', button_text: 'rgb(255, 255, 255)', link: 'rgb(0, 0, 238)' },
      presentation: {
        span: 'full', edge_offset: '0px', padding: '12px', gap: '8px',
        font_family: 'Calibri, sans-serif', font_size: '15px', line_height: '18px', text_margin: '0px 15px 0px 0px',
        layout: [
          { max_width: 414, direction: 'column', align_items: 'stretch', button_align: 'end', text_margin: '0px 0px 15px', edge_offset: '0px', span: 'full' },
          { min_width: 415, direction: 'row', align_items: 'center', button_align: 'end', text_margin: '0px 15px 0px 0px', edge_offset: '0px', span: 'full' },
        ],
        button: { border_radius: '5px', border_width: '2px', border_style: 'solid', border_color: 'rgb(255, 255, 255)', padding: '8px 40px', font_size: '13.5px', font_family: 'Calibri, sans-serif', line_height: '16.2px', font_weight: '400' },
      },
      source_selector: 'div.cc-window.cc-banner',
    });
    for (const route of ['index.html', 'other/index.html', 'privacy/index.html']) {
      const html = readFileSync(join(outputDir, 'website', route), 'utf8');
      expect(html).not.toContain('This website uses cookies');
      expect(html).not.toContain('This page uses cookies');
      expect(html).not.toContain('id="late-backdrop"');
      expect(html).toContain('Community garden');
    }
    const receipt = JSON.parse(readFileSync(join(outputDir, 'capture-receipt.json'), 'utf8'));
    expect(receipt.discoveryDiagnostics).toContainEqual(expect.objectContaining({ code: 'consent_banner_differs', url: `${url}other` }));
    // Republishing without consent evidence must not retain a stale site-level fact.
    const manifestPath = join(outputDir, 'screenshots/manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    expect(manifest.entries[url].dismissed[0].kind).toBe('consent');
    expect(manifest.entries[`${url}other`].dismissed).toContainEqual(expect.objectContaining({
      selector: 'section#late-notice', kind: 'consent',
      consentBanner: expect.objectContaining({ text: expect.stringContaining('This page uses cookies for preferences.'), accept_label: 'Accept' }),
    }));
    const evidence = JSON.stringify(manifest.entries[`${url}other`]);
    expect(evidence).toContain('dismissed_overlay_removed');
    expect(evidence).toContain('consent dismissed by close-click (section#late-notice)');
    // The same export keeps an uncaptured policy URL absolute.
    const uncapturedPolicyUrl = `${url}uncaptured-policy`;
    for (const entry of Object.values(manifest.entries) as Array<{ dismissed: Array<{ consentBanner?: { policy_link?: { href: string } } }> }>) {
      for (const overlay of entry.dismissed) {
        if (overlay.consentBanner?.policy_link) overlay.consentBanner.policy_link.href = uncapturedPolicyUrl;
      }
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));
    exportSite();
    expect(JSON.parse(readFileSync(join(outputDir, 'website/consent-banner.json'), 'utf8')).policy_link.href).toBe(uncapturedPolicyUrl);
    for (const entry of Object.values(manifest.entries) as Array<{ dismissed: unknown[] }>) entry.dismissed = [];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    exportSite();
    expect(existsSync(join(outputDir, 'website/consent-banner.json'))).toBe(false);
  } finally {

    rmSync(outputDir, { recursive: true, force: true });
  }
}, 60_000);

it.skipIf(process.env.SKIP_BROWSER_TESTS)('records nested insets, the fixed button height, and the close and settings controls', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<!doctype html><style>
    body{margin:0;font:14px/18px Arial} #cookie-consent{position:fixed;left:0;right:0;bottom:0;background:#fff;padding:0 0 0 20px}
    .container{display:flex;align-items:center;justify-content:space-between;padding:16px 0}
    .content{display:flex;flex:1;gap:16px 24px;justify-content:space-between}
    .text{display:flex;align-items:center} .actions{display:flex;align-items:center;margin-right:-6px}
    .actions button{box-sizing:border-box;height:32px;margin:0 6px;padding:0 16px;border:1px solid #000}
    .close{margin:0 12px;padding:0;border:0;background:none;color:#123456} .close svg{display:block}
    @media(max-width:750px){#cookie-consent{padding:20px 14px 14px}.container{padding:0}.content{flex-direction:column;gap:0}
      .text{padding:0 18px 0 6px;margin-bottom:16px}.actions{padding-top:6px;width:100%;box-sizing:border-box}.actions button{flex:1}
      }
    /* A framework that switches its own layout class a few frames after the resize. */
    .narrow .close{position:absolute;top:4px;right:4px;margin:0}
    </style><main style="min-height:1400px"><h1>Page</h1><p>This page explains what the site offers and how visitors can find their way around.</p></main>
    <div id="cookie-consent"><div class="container"><div class="content"><div class="text"><span>This example uses cookies to measure how visitors use its pages.</span></div>
    <div class="actions"><button>Settings</button><button>Accept</button></div></div>
    <button class="close" aria-label="Close" onclick="this.closest('#cookie-consent').remove()"><svg width="24" height="24"><path d="M6 6l12 12"/></svg></button></div></div>
    <script>
      const banner = document.querySelector('#cookie-consent');
      const relayout = () => banner.classList.toggle('narrow', innerWidth <= 750);
      addEventListener('resize', () => setTimeout(relayout, 25));
    </script>`);
  const dismissed = await dismissOverlays(page, { consentViewports: [{ width: 390, height: 844 }, { width: 768, height: 1024 }] });
  const banner = dismissed.find(item => item.consentBanner)?.consentBanner;
  expect(banner).toMatchObject({
    text: 'This example uses cookies to measure how visitors use its pages.',
    accept_label: 'Accept', settings_label: 'Settings', close_label: 'Close', colors: { close: 'rgb(18, 52, 86)' },
    presentation: { button: { min_height: '32px' } },
  });
  const layout = banner!.presentation!.layout!;
  expect(layout).toHaveLength(2);
  expect(layout[0]).toMatchObject({
    max_width: 750, direction: 'column', button_align: 'stretch', padding: '20px 20px 14px 20px', gap: '22px', close: { width: 24, height: 24, top: 4, right: 4 },
  });
  expect(layout.at(-1)).toMatchObject({ direction: 'row', padding: '16px 48px 16px 20px', gap: '30px', close: { width: 24, height: 24, right: 12 } });
  expect(layout.at(-1)!.close).not.toHaveProperty('top');
}, 30_000);

for (const { name, margin, phone, desktop } of [
  // The strip's own side padding stays visible beside the container only on narrower screens.
  { name: 'centred', margin: '0 auto', phone: '24px 26px 24px 26px', desktop: { padding: '24px 26px 24px 26px', content_max_width: 1168 } },
  { name: 'left-aligned', margin: '0', phone: '24px 26px 24px 26px', desktop: {} },
]) it.skipIf(process.env.SKIP_BROWSER_TESTS)(`records a ${name} width-capped container`, async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<!doctype html><style>body{margin:0}</style><main style="min-height:1400px"><h1>Page</h1><p>This page explains what the site offers and how visitors can find their way around.</p></main>
    <div id="cookie-consent" style="position:fixed;left:0;right:0;bottom:0;background:#fff;padding:0 10px"><div style="box-sizing:border-box;display:flex;justify-content:space-between;max-width:1200px;margin:${margin};padding:24px 16px">
    <span>This example uses cookies to measure how visitors use its pages.</span><button onclick="this.closest('#cookie-consent').remove()">Accept</button></div></div>`);
  const banner = (await dismissOverlays(page, { consentViewports: [{ width: 390, height: 844 }] })).find(item => item.consentBanner)?.consentBanner;
  const layout = banner!.presentation!.layout!;
  expect(layout[0]).toMatchObject({ padding: phone });
  expect(layout[0]).not.toHaveProperty('content_max_width');
  const { padding, content_max_width } = layout.at(-1)!;
  expect({ padding, content_max_width }).toEqual({ padding: undefined, content_max_width: undefined, ...desktop });
}, 30_000);
