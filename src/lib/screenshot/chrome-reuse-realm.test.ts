import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { anchorChromeStates, builderChromeRoots, probeChromeOnPage, readChromeLandmarks, reuseSharedChrome } from './chrome-reuse.js';
import type { CapturedDialogInteraction } from './interaction-capture.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// A header under renamed ids with a current-route item, a nested nav, a
// footer with a painted pseudo element and a page-relative hidden label, and
// a builder navbar outside every landmark, so every collector runs.
const fixture = (id: string) => `<!doctype html><html><head><style>
footer::before{content:"©"}.sr{position:absolute;width:1px;height:1px;overflow:hidden}[aria-current]{color:green}
</style></head><body>
<div class="navbar"><button class="burger">Menu</button></div>
<header id="${id}"><nav><a href="/a" aria-current="page">A</a><a href="/b">B</a></nav>
<button id="${id}_open" aria-controls="${id}_panel">Open</button><div id="${id}_panel" class="${id}-box">Panel</div></header>
<main><h1>Title</h1></main><footer><label class="sr">Email</label><input></footer></body></html>`;

const state = (id: string): CapturedDialogInteraction => ({
  status: 'captured',
  trigger: { selector: `#${id}_open`, tag: 'button', ariaHaspopup: '', dataBindings: {} },
  dialog: { selector: `#${id}_panel`, tag: 'div', ariaModal: false, html: `<div id="${id}_panel">Panel</div>`, htmlBytes: 1, htmlTruncated: false },
});

// Capture evaluates through the probe realm, which passes a handle only as the
// receiver or a top-level argument. The landmark probe is the receiver of
// every chrome collector, so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('reads and reuses shared chrome identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext()).newPage();
  const realmContext = await newContext();
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture('top-a1'));
    await ensurePageHelpers(page);
    const builder = await builderChromeRoots(page, [{ status: 'captured', trigger: { selector: '.burger', tag: 'button', ariaHaspopup: '', dataBindings: {} } }]);
    const landmarks = await readChromeLandmarks(page, true, builder);
    const marked = await page.evaluate(() => document.querySelectorAll('[data-lib-chrome-root]').length);
    const evidence = { url: 'https://fixture/', landmarks, ...await anchorChromeStates(page, landmarks, [state('top-a1')]) };
    await page.setContent(fixture('top-b2'));
    const reuse = await reuseSharedChrome(page, { status: 'captured', durationMs: 0, evidence });
    const reusedMarks = await page.evaluate(() => document.querySelectorAll('[data-lib-chrome-reused]').length);
    results.push({ builder, landmarks, marked, evidence, reuse, reusedMarks });
  }
  const { builder, landmarks, marked, reuse, reusedMarks } = results[0]!;
  expect(builder).toEqual(['div.navbar']);
  expect(landmarks.map(landmark => landmark.label)).toEqual(['header', 'nav', 'footer', 'div.navbar']);
  expect(landmarks.every(landmark => landmark.styles.length > 0)).toBe(true);
  expect(marked).toBe(4);
  expect(reuse.decision).toMatchObject({ chromeReused: true, reusedStates: 1 });
  expect(reuse.states[0]!.trigger.selector).toBe('#top-b2_open');
  expect(reusedMarks).toBeGreaterThan(0);
  expect(results[1]).toEqual(results[0]);
}, 30_000);

// A phone drawer that wraps the site nav: the nav is itself a chrome root, so
// the entrypoint probe opens the drawer while that root is marked. The marker
// must not reach the recorded panel, or the entry route's drawer differs from
// the one every other route records.
it.skipIf(skipBrowser)('records entrypoint chrome panels without the probe\'s root marker', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 390, height: 768 } });
  await page.route('https://chrome.test/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><html><body><header><button aria-label="Open navigation menu" aria-haspopup="dialog" aria-controls="drawer">Menu</button>
<div id="drawer" role="dialog" aria-modal="true" hidden><nav aria-label="Site"><a href="/">Home</a><a href="/blog">Blog</a></nav></div></header>
<main><h1>Home</h1></main><script>
document.querySelector('header button').addEventListener('click', () => { document.getElementById('drawer').hidden = false; });
addEventListener('keydown', event => { if (event.key === 'Escape') document.getElementById('drawer').hidden = true; });
</script></body></html>`,
  }));
  await page.goto('https://chrome.test/');
  const probe = await probeChromeOnPage(page, page.url(), {});
  const drawer = probe.evidence!.states.map(anchored => anchored.state).find(state => state.dialog?.html.includes('aria-label="Site"'));
  expect(drawer?.status).toBe('captured');
  expect(drawer!.dialog!.html).not.toContain('data-lib-chrome-root');
  expect(await page.locator('[data-lib-chrome-root]').count()).toBe(0);
}, 30_000);
