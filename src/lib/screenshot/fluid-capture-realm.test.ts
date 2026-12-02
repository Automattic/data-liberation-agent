import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { learnAndApplyFluidGeometry } from './fluid-capture.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// Runtime-written geometry covering each measured fact: a proportional width,
// a pure translation, a uniform scale with an authored origin, a custom
// property, a clip-path and a relative offset. A tall tail with a lazy image
// makes the rest wait's sweep scroll the document.
const fixture = `<!doctype html><main style="position:relative">
  <div id="box">Box</div><div id="move">Move</div><div id="scale">Scale</div>
  <div id="clip">Clip</div><div id="offset">Offset</div>
</main><section style="height:2400px"></section><img loading="lazy" width="10" height="10" alt=""
  src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/%3E"><script>
const fit = () => {
  const w = innerWidth;
  document.querySelector('#box').style.cssText = 'width:' + w / 2 + 'px;--gap:' + Math.round(w / 10) + 'px';
  document.querySelector('#move').style.cssText = 'transform:translate(' + Math.round(w / 8) + 'px, 4px)';
  document.querySelector('#scale').style.cssText = 'transform:scale(' + (w / 1000).toFixed(3) + ');transform-origin:0px 0px';
  document.querySelector('#clip').style.cssText = 'width:100px;height:40px;clip-path:inset(' + Math.round(w / 100) + 'px)';
  document.querySelector('#offset').style.cssText = 'position:relative;left:' + Math.round(w / 20) + 'px';
};
addEventListener('resize', fit);
fit();
</script>`;

// Capture evaluates through the probe realm, which passes a handle only as the
// receiver or a top-level argument. Every fluid collector, including the rest
// wait's helpers and loop, receives the live baseline state as the receiver,
// so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('learns fluid geometry identically through the capture probe realm', async ({ newContext }) => {
  const viewport = { width: 1440, height: 900 };
  const plain = await (await newContext({ viewport })).newPage();
  const realmContext = await newContext({ viewport });
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    const result = await learnAndApplyFluidGeometry(page, { settleMs: 10, widths: [390, 768, 1024, 1440], learnRelativeOffsets: true });
    const rules = await page.evaluate(() => [...document.querySelectorAll('style[data-blocks-engine-capture-fluid-rules]')].map(style => style.textContent));
    const styles = await page.evaluate(() => [...document.querySelectorAll('main > div')].map(element => element.getAttribute('style')));
    const scrolled = await page.evaluate(() => window.scrollY);
    results.push({ result, rules, styles, scrollY: scrolled });
  }
  expect(results[0]!.result.applied).toBeGreaterThan(0);
  // Every rest sweep returns to the top.
  expect(results[0]!.scrollY).toBe(0);
  expect(results[1]).toEqual(results[0]);
}, 60_000);
