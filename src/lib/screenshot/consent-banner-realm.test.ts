import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { dismissOverlays } from './page-helpers.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// A titled bottom card with an inline policy link, a reject and an accept-all
// control inside a transparent wrapper, so every consent collector runs. Page
// copy keeps the banner from holding the page's whole text, which the overlay
// detector would drop.
const fixture = `<!doctype html><main style="min-height:1400px"><h1>Page</h1>
<p>This page explains what the site offers and how visitors can find their way around.</p></main>
<div id="cookie-consent" style="position:fixed;left:0;right:0;bottom:0">
  <div class="panel" style="margin:16px;padding:20px;background:#fff;box-shadow:0 2px 8px #0003;border-radius:8px">
    <h2 style="font-size:18px">Cookies</h2>
    <p>We use cookies to improve this site. Read our <a href="https://example.test/privacy">privacy policy</a>.</p>
    <div style="display:flex;gap:8px"><button onclick="this.closest('#cookie-consent').remove()">Reject</button>
    <button onclick="this.closest('#cookie-consent').remove()">Accept all</button></div>
  </div>
</div>`;

// Capture evaluates through the probe realm, which passes a handle only as the
// receiver or a top-level argument. The consent banner probe is the receiver
// of every consent collector, so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('reads a consent banner identically through the capture probe realm', async ({ newContext }) => {
  const viewport = { width: 1440, height: 900 };
  const plain = await (await newContext({ viewport })).newPage();
  const realmContext = await newContext({ viewport });
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const banners = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    const dismissed = await dismissOverlays(page, { consentViewports: [{ width: 390, height: 844 }] });
    banners.push(dismissed.find(item => item.consentBanner)?.consentBanner);
  }
  expect(banners[0]).toMatchObject({
    text: 'We use cookies to improve this site. Read our privacy policy.',
    title: 'Cookies', accept_label: 'Accept all', reject_label: 'Reject',
    policy_link: { label: 'privacy policy' }, position: 'bottom',
  });
  expect(banners[0]!.presentation!.layout!.length).toBeGreaterThan(0);
  expect(banners[1]).toEqual(banners[0]);
}, 30_000);
