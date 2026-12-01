import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { extractFull } from './section-extract.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

const fixture = `<!doctype html><html><body style="margin:0;font-family:Georgia">
  <header style="height:80px"><nav><a href="/">Home</a></nav></header>
  <main>
    <section style="min-height:420px;background:linear-gradient(#123, #456);color:#fff;padding:40px">
      <h1>Bring your website with you</h1>
      <p>A long enough paragraph of hero body copy that the walk reads as body text.</p>
      <a class="btn" href="/start" style="background:#f60;color:#fff">Get started</a>
    </section>
    <section style="min-height:420px;padding:40px">
      <h2>Plans</h2>
      <div style="display:flex;gap:24px">
        <div style="width:300px;background:#eee"><h3>Basic</h3><p>$9 per month for the basics.</p><button>Choose</button></div>
        <div style="width:300px;background:#eee"><h3>Plus</h3><p>$19 per month for more room.</p><button>Choose</button></div>
        <div style="width:300px;background:#eee"><h3>Pro</h3><p>$29 per month for everything.</p><button>Choose</button></div>
      </div>
      <form><label for="e">Email</label><input id="e" name="email" type="email" required><button type="submit">Join</button></form>
    </section>
  </main>
  <footer style="height:120px">Footer text</footer>
</body></html>`;

// Capture evaluates through the probe realm, which passes a handle only as a
// top-level argument. Every section collector receives the live probe there,
// so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('extracts sections identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const realmContext = await newContext({ viewport: { width: 1440, height: 900 } });
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    results.push(await extractFull(page, {}));
  }
  const specs = results[0]!.specs;
  expect(specs.length).toBeGreaterThanOrEqual(2);
  expect(specs.some(spec => (spec.buttons ?? []).some(button => button.label === 'Get started'))).toBe(true);
  expect(specs.some(spec => (spec.forms ?? []).length > 0)).toBe(true);
  expect(results[1]).toEqual(results[0]);
}, 30_000);
