import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { analyzePage } from './site-analysis.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// Root tokens, a media rule, JSON-LD and Open Graph metadata, so both the
// facts collector and the token resolver run.
const fixture = `<!doctype html><html><head><title>Realm</title>
<meta name="description" content="A page"><meta property="og:title" content="Realm">
<script type="application/ld+json">{"@type":"WebPage"}</script>
<style>:root{--brand:#1d6f42;--gap:8px}@media (min-width: 768px){main{padding:2px}}
body{background:rgb(250, 250, 250);font:16px serif}section{background:#123456}</style></head>
<body><main><h1>Title</h1><section>One</section><section>Two</section><button>Go</button></main></body></html>`;

// Capture evaluates through the probe realm. The analysis collectors take no
// handles, and must read the same facts there as through plain Playwright.
it.skipIf(skipBrowser)('analyzes a page identically through the capture probe realm', async ({ newContext }) => {
  const plain = await (await newContext()).newPage();
  const realmContext = await newContext();
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    results.push(await analyzePage(page));
  }
  expect(results[0]).toMatchObject({
    palette: [{ hex: '#123456', count: 2 }, { hex: '#fafafa', count: 1 }],
    metadata: { title: 'Realm', metaDescription: 'A page', openGraph: { 'og:title': 'Realm' }, jsonLdTypes: ['WebPage'] },
    breakpoints: { minWidth: [768], maxWidth: [] },
    cssVariables: [{ name: '--brand', value: '#1d6f42', isColor: true }, { name: '--gap', value: '8px', isColor: false }],
  });
  expect(results[1]).toEqual(results[0]);
}, 30_000);
