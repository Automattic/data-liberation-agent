import { existsSync } from 'node:fs';
import { chromium, type Page } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { capturePageHtml } from './page-serialization.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

// Every trial write the serializing task makes: a dropped empty runtime hook
// and a kept painting one, a lazy image, a rendered picture source, a CSS
// aspect ratio, a lazy background revealed by a loaded peer's class, adjacent
// text nodes and a script-built paragraph descendant.
const fixture = `<!doctype html><html><head><style>
  .lazy { opacity: 0; width: 40px; height: 40px } .lazy.loaded { opacity: 1 }
  .ratio { aspect-ratio: auto 16 / 9; width: 160px } painted-hook { display: block; height: 4px; background: red }
</style></head><body><main>
  <empty-hook></empty-hook><painted-hook></painted-hook>
  <img id="lazy" src="${GIF}" data-src="/lazy.png" alt="">
  <picture><source srcset="/wide.png" media="(min-width: 1px)"><img id="art" src="/narrow.png" alt=""></picture>
  <img class="ratio" src="/ratio.png" alt="">
  <div class="lazy loaded" data-ll-status="loaded" data-bg="/peer.png" style="background-image:url(/peer.png)"></div>
  <div class="lazy" data-bg="/bg.png"></div>
  <p id="text"></p><p id="para"></p>
</main><script>
  const text = document.querySelector('#text');
  text.append('Hello', ' world');
  const block = document.createElement('div');
  block.textContent = 'Inside';
  document.querySelector('#para').append(block);
</script></body></html>`;

async function load(page: Page): Promise<void> {
  await page.route('https://realm.test/**', route => route.request().url().endsWith('/')
    ? route.fulfill({ contentType: 'text/html', body: fixture })
    : route.fulfill({ contentType: 'image/png', body: PNG }));
  await page.goto('https://realm.test/');
  await page.waitForFunction(() => [...document.images].every(image => image.complete));
}

// Capture evaluates through the probe realm, which passes a handle only as the
// receiver or a top-level argument. The serialization probe is created by one
// evaluate, extended by two installers and serialized by one in-page task on
// the same handle; the realm and plain Playwright must agree on the bytes, the
// box tree and the restored live page.
it.skipIf(skipBrowser)('serializes a document identically through the capture probe realm', async ({ newContext }) => {
  const viewport = { width: 800, height: 600 };
  const plain = await (await newContext({ viewport })).newPage();
  const realmContext = await newContext({ viewport });
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await load(page);
    const live = await page.evaluate(() => document.body.innerHTML);
    let boxes: unknown;
    const html = await capturePageHtml(page, [], undefined, observation => { boxes = observation && 'nodes' in observation ? Object.keys(observation.nodes).length : observation; });
    // The trial writes are restored; only the node identities and the emptied
    // style attribute a removed aspect-ratio leaves stay on the live page.
    const after = await page.evaluate(() => document.body.innerHTML.replace(/ data-blocks-engine-node-id="[^"]*"| style=""/g, ''));
    results.push({ html, boxes, restored: after === live ? true : [live, after] });
  }
  const html = results[0]!.html;
  expect(html).not.toContain('<empty-hook>');
  expect(html).toContain('<painted-hook');
  expect(html).toMatch(/id="lazy" src="https:\/\/realm\.test\/lazy\.png"/);
  expect(html).toContain('data-blocks-engine-capture-current-src="/wide.png"');
  expect(html).toContain('aspect-ratio: 160 / 160');
  expect(html).toMatch(/class="lazy loaded" data-bg="\/bg\.png"[^>]*data-ll-status="loaded"[^>]*background-image: url\(&quot;https:\/\/realm\.test\/bg\.png&quot;\)/);
  expect(html).toContain('Hello<!---->');
  expect(html).toMatch(/<span[^>]*>Inside<\/span>/);
  expect(results[0]!.boxes).toBeGreaterThan(0);
  expect(results[0]!.restored).toBe(true);
  expect(results[1]).toEqual(results[0]);
}, 30_000);
