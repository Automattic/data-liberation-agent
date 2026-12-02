import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureSelectableSetStates } from './selectable-set-capture.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// One tab set driving an outside panel and one segmented choice group whose
// own markup is the state, so both drive paths run.
const fixture = `<!doctype html><main>
  <section>
    <div role="tablist"><button role="tab" aria-selected="true">Shipping</button><button role="tab" aria-selected="false">Returns</button></div>
    <div id="panel">Orders ship from the warehouse within two business days of purchase.</div>
  </section>
  <section>
    <div id="sizes"><span tabindex="0" aria-pressed="true">Small</span><span tabindex="0" aria-pressed="false">Large</span></div>
  </section>
</main><script>
const copy = ['Orders ship from the warehouse within two business days of purchase.', 'Returns are accepted for thirty days after delivery, and refunds post to the original payment method within a week.'];
document.querySelectorAll('[role=tab]').forEach((tab, index, tabs) => tab.onclick = () => {
  tabs.forEach(other => other.setAttribute('aria-selected', String(other === tab)));
  document.getElementById('panel').textContent = copy[index];
});
document.querySelectorAll('#sizes span').forEach((size, index, sizes) => size.onclick = () => {
  sizes.forEach(other => other.setAttribute('aria-pressed', String(other === size)));
});
</script>`;

// Capture evaluates through the probe realm, which passes a handle only as a
// top-level argument. Every selectable-set collector must receive the live
// probe there, so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('captures selectable sets identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext()).newPage();
  const realmContext = await newContext();
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    results.push(await captureSelectableSetStates(page, { settleMs: 10 }));
  }
  const captured = results[0]!.filter(state => state.status === 'captured');
  expect(captured.some(state => state.kind === 'selectable-set')).toBe(true);
  expect(captured.some(state => state.kind === 'choice-group')).toBe(true);
  expect(results[1]).toEqual(results[0]);
}, 30_000);
