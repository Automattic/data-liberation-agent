import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { hydrateDisclosureContent } from './dynamic-content.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

const fixture = `<!doctype html><main>
  <section><button id="t1" aria-expanded="false" aria-controls="p1">Shipping</button><div id="p1" role="region" hidden>Ships in two days.</div></section>
  <section><button id="t2" aria-expanded="false" aria-controls="p2">Returns</button><div id="p2" role="region" hidden>Returns within thirty days.</div></section>
</main><script>
for (const button of document.querySelectorAll('button')) button.onclick = () => {
  const open = button.getAttribute('aria-expanded') === 'false';
  button.setAttribute('aria-expanded', String(open));
  document.getElementById(button.getAttribute('aria-controls')).hidden = !open;
};
</script>`;

// Capture evaluates through the probe realm, which passes a handle only as a
// top-level argument. Every disclosure collector must receive the live probe
// there, so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('hydrates disclosures identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext()).newPage();
  const realmContext = await newContext();
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    results.push(await hydrateDisclosureContent(page, 'main'));
    expect(await hydrateDisclosureContent(page, '#absent')).toEqual([]);
  }
  expect(results[0]!.some(state => state.status === 'captured')).toBe(true);
  expect(results[1]).toEqual(results[0]);
}, 30_000);
