import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { expandCollapsedContent, hydrateDisclosureContent } from './dynamic-content.js';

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

const expandFixture = `<!doctype html><main>
  <button id="empty" aria-expanded="false" aria-controls="answer">Question</button><div id="answer" role="region" hidden></div>
  <button id="populated" aria-expanded="false" aria-controls="filled">Filled</button><div id="filled" role="region" hidden>Already here.</div>
  <button id="toggle" aria-expanded="false" aria-controls="clamp">Read more</button><div id="clamp" hidden></div>
  <button id="more">Load more</button><ul id="list"><li>One</li></ul>
</main><script>
for (const button of document.querySelectorAll('[aria-controls]')) button.onclick = () => {
  const panel = document.getElementById(button.getAttribute('aria-controls'));
  panel.hidden = !panel.hidden;
  button.setAttribute('aria-expanded', String(!panel.hidden));
  if (panel.id === 'answer') panel.textContent = 'Hydrated answer';
};
document.getElementById('more').onclick = () => document.getElementById('list').insertAdjacentHTML('beforeend', '<li>Two</li>');
</script>`;

// Expansion's collectors receive its probe as the receiver, so the realm and
// plain Playwright activate the same controls.
it.skipIf(skipBrowser)('expands collapsed content identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext()).newPage();
  const realmContext = await newContext();
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(expandFixture);
    await expandCollapsedContent(page);
    results.push(await page.evaluate(() => ({
      expanded: [...document.querySelectorAll('[aria-controls]')].map(button => button.getAttribute('aria-expanded')),
      items: document.querySelectorAll('#list li').length,
    })));
  }
  expect(results[0]).toEqual({ expanded: ['true', 'false', 'false'], items: 2 });
  expect(results[1]).toEqual(results[0]);
}, 30_000);
