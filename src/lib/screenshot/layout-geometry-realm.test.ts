import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureLayoutGeometry } from './layout-geometry-capture.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// One reducible wrapper chain, one wrapper whose padding selector moves its
// target, one inline target and one stylesheet owner (whose <main> owns it too), so every collector runs
// and both kept and omitted verdicts are recorded.
const fixture = `<!doctype html><html><head><style>body{margin:0}.pad .c{padding:5px}</style></head><body><main>
  <div class="outer"><div class="inner"><p>Kept chain</p></div></div>
  <div class="pad"><div class="c">Padded</div></div>
  <div><span>Inline</span></div>
  <div><style>.q{}</style><div>Sheet</div></div>
</main></body></html>`;

// Capture evaluates through the probe realm, which passes a handle only as a
// top-level argument. Every layout-geometry collector must receive the live
// probe there, so the realm and plain Playwright agree, marks included.
it.skipIf(skipBrowser)('captures layout geometry identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext()).newPage();
  const realmContext = await newContext();
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    const capture = await captureLayoutGeometry(page, { id: 'desktop', width: 1440, height: 900 });
    results.push({ capture, html: await page.locator('main').innerHTML() });
  }
  const { capture, html } = results[0]!;
  expect(capture.observations.map(observation => observation.wrapperIdentity)).toEqual(['desktop-wrapper-0', 'desktop-wrapper-1']);
  expect(capture.omissions).toMatchObject({ geometry_unproven: 1, display_unproven: 1, stylesheet_owner: 2 });
  expect(html).toContain('class="inner" data-blocks-engine-capture-geometry-id="desktop-target-0 desktop-wrapper-1"');
  expect(results[1]).toEqual(results[0]);
}, 30_000);
