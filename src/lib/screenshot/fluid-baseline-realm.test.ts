import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureFluidBaseline } from './fluid-baseline.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

const fixture = `<!doctype html><div class="active"><nav id="duplicate" class="menu" style="width:400px;left:5px">Active</nav></div>
<div class="spacer"><nav id="duplicate" class="menu" style="width:80px;left:13px">Clone</nav></div><p id="fitted" style="font-size:20px">Text</p>`;

// The baseline is created by one evaluate and extended by two installers on
// the same handle; capture runs them through the probe realm, which passes the
// handle only as the receiver. Projection, restore and activated authority
// must behave identically there and in plain Playwright.
it.skipIf(skipBrowser)('projects, restores and enforces the fluid baseline identically through the capture probe realm', async ({ newContext }) => {
  const viewport = { width: 402, height: 900 };
  const plain = await (await newContext({ viewport })).newPage();
  const realmContext = await newContext({ viewport });
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    const baseline = await captureFluidBaseline(page, 'data-blocks-engine-capture-fluid-id');
    await page.evaluate(() => {
      document.querySelector('.active .menu')!.setAttribute('data-blocks-engine-capture-fluid-id', 'mobile-0');
      document.querySelector('.spacer .menu')!.setAttribute('data-blocks-engine-capture-fluid-id', 'mobile-1');
      document.querySelector('#fitted')!.setAttribute('data-blocks-engine-capture-fluid-id', 'mobile-2');
    });
    await baseline.evaluate(state => state.bind());
    await page.evaluate(() => {
      document.querySelector('.spacer .menu')!.replaceWith(document.querySelector('.active .menu')!.cloneNode(true));
      (document.querySelector('#fitted') as HTMLElement).style.fontSize = '31px';
    });
    await baseline.evaluate(state => state.reconcile());
    const missing = await baseline.evaluate(state => state.missing());
    const replaced = await baseline.evaluate(state => state.replaced());
    await baseline.evaluate(state => state.restore());
    await baseline.evaluate(state => state.activate([{ id: 'mobile-2', property: 'font-size', css: '24px', segmented: false }], 'data-blocks-engine-capture-fluid-segment', 402));
    await page.evaluate(() => { (document.querySelector('#fitted') as HTMLElement).style.fontSize = '40px'; });
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    const styles = await page.evaluate(() => [...document.querySelectorAll('nav, p')].map(element => [element.getAttribute('style'), element.getAttribute('data-blocks-engine-capture-fluid-id')]));
    await baseline.evaluate(state => state.cleanup());
    const tagged = await page.locator('[data-blocks-engine-capture-fluid-id]').count();
    await baseline.dispose();
    results.push({ missing, replaced, styles, tagged });
  }
  expect(results[0]).toMatchObject({ replaced: true, tagged: 0 });
  expect(results[0]!.styles).toContainEqual(['font-size: 24px;', 'mobile-2']);
  expect(results[1]).toEqual(results[0]);
}, 30_000);
