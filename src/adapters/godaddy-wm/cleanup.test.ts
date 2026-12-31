
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { applySourceCleanup, cleanupPolicy } from '../../lib/source-cleanup.js';
import { godaddyWmAdapter } from './index.js';

it('removes a nested GoDaddy acquisition overlay without discarding its spacer or owner content', async ({ newPage }) => {

  {
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<!doctype html><html><head><style>body{margin:0}</style></head><body>
      <div class="site-root"><div id="freemium-ad-12345">
        <div data-freemium-ad="true" style="position:fixed;height:50px">Start for free on GoDaddy</div>
        <div style="height:50px"></div>
      </div><main style="display:flow-root"><h1>Owner site</h1></main></div></body></html>`);
    await applySourceCleanup(page, cleanupPolicy(godaddyWmAdapter.liberation?.cleanupRules));
    expect(await page.locator('[data-freemium-ad]').count()).toBe(0);
    expect(await page.locator('#freemium-ad-12345 > div').count()).toBe(1);
    expect(await page.locator('main').innerText()).toBe('Owner site');
    expect(await page.locator('main').evaluate((element) => element.getBoundingClientRect().top)).toBe(50);
  }
});

it('removes the Website Builder badge from an absolutely positioned footer canvas, keeping owner elements in place', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1280, height: 600 } });
  await page.setContent(`<!doctype html><html><head><style>body{margin:0}.footer{position:relative;height:102px;width:960px}.footer-container{position:absolute}[id^=wsb-element-]{position:absolute}</style></head><body>
    <div class="wsb-canvas-page-footer footer"><div class="footer-container">
      <div id="wsb-element-badge" class="wsb-element-image" style="top:40px;left:20px"><div class="wsb-image-inner"><div class="img">
        <a href="https://www.secureserver.net/websites/website-builder?pl_id=1&amp;cvosrc=assets.wsb_badge.wsb_badge"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="width:98px;height:35px"></a>
      </div></div></div>
      <div id="wsb-element-logo" class="wsb-element-image" style="top:10px;left:300px"><div class="wsb-image-inner"><div class="img">
        <a href="https://example.com/partner"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Partner" style="width:60px;height:30px"></a>
      </div></div></div>
      <div id="wsb-element-text" class="wsb-element-text" style="top:40px;left:400px"><div class="txt"><h6>© Example Org</h6></div></div>
    </div></div></body></html>`);
  const before = await page.locator('#wsb-element-text').boundingBox();
  await applySourceCleanup(page, cleanupPolicy(godaddyWmAdapter.liberation?.cleanupRules));
  expect(await page.locator('a[href*="wsb_badge"]').count()).toBe(0);
  expect(await page.locator('#wsb-element-badge').count()).toBe(0);
  expect(await page.locator('#wsb-element-logo img[alt="Partner"]').count()).toBe(1);
  expect(await page.locator('#wsb-element-text').innerText()).toBe('© Example Org');
  expect(await page.locator('#wsb-element-text').boundingBox()).toEqual(before);
  expect(await page.locator('.footer').evaluate((element) => element.getBoundingClientRect().height)).toBe(102);
});

it('removes the "Powered by GoDaddy Airo" footer badge, keeping the owner copyright', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 1280, height: 600 } });
  await page.setContent(`<!doctype html><html><body><footer>
    <p data-ux="FooterText" id="copyright">Copyright © 2025 Quadz Photo - All Rights Reserved.</p>
    <p data-ux="FooterDetails" data-aid="FOOTER_POWERED_BY_AIRO_RENDERED"><span>Powered by </span></p>
    <a rel="nofollow noopener" aria-label="GoDaddy Airo" data-ux="Link" target="_blank" data-aid="FOOTER_POWERED_BY_AIRO_RENDERED_LINK" href="https://www.null/websites/website-builder?isc=pwugc&amp;utm_source=wsb&amp;utm_medium=applications&amp;utm_campaign=en-us_corp_applications_base"><svg width="60" height="20"><rect width="60" height="20"></rect></svg></a>
  </footer></body></html>`);
  await applySourceCleanup(page, cleanupPolicy(godaddyWmAdapter.liberation?.cleanupRules));
  expect(await page.locator('[data-aid^="FOOTER_POWERED_BY_AIRO"]').count()).toBe(0);
  expect(await page.locator('a[aria-label="GoDaddy Airo"]').count()).toBe(0);
  expect(await page.locator('footer').innerText()).not.toContain('Powered by');
  expect(await page.locator('#copyright').innerText()).toBe('Copyright © 2025 Quadz Photo - All Rights Reserved.');
});
