import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { runWithTrustedOrigins } from '../source-address.js';
import { navigateSourceDocument } from '../source-navigation.js';
import { desktopContextOptions } from './browser-kit.js';
import { createSourceContext } from './source-identity.js';
import { getSourceResponse } from './source-traffic.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// Some hosts refuse a document request that claims to be Chrome but lacks the
// Fetch Metadata headers every Chrome navigation sends.
it.skipIf(skipBrowser)('sends Fetch Metadata with Node-side document requests', async ({ browser, serve }) => {
  const seen: Record<string, string | undefined>[] = [];
  const source = await serve((req, res) => {
    const metadata = { dest: req.headers['sec-fetch-dest'] as string | undefined, mode: req.headers['sec-fetch-mode'] as string | undefined };
    seen.push(metadata);
    if (/\bChrome\//.test(req.headers['user-agent'] ?? '') && !metadata.mode) {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end('<title>Forbidden</title>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Home</title><h1>Home</h1>');
  });
  const options = await desktopContextOptions(browser);
  expect(options.userAgent).toMatch(/\bChrome\//);
  const context = await runWithTrustedOrigins([source.origin], () =>
    createSourceContext(browser, options, { governors: new SourceRequestGovernors(), sourceUrl: `${source.origin}/` }));
  try {
    const page = await context.newPage();
    // Capture's guarded document navigation fetches the document in Node.
    await navigateSourceDocument(page, `${source.origin}/`);
    expect(await page.title()).toBe('Home');
    // Device-mode re-sampling and adapter probes use getSourceResponse.
    const response = await getSourceResponse(context, `${source.origin}/`);
    expect(response.status()).toBe(200);
    await response.dispose();
    // A header the caller sets is kept.
    const declared = await getSourceResponse(context, `${source.origin}/`, { headers: { 'sec-fetch-dest': 'iframe' } });
    await declared.dispose();
    expect(seen.at(-1)).toEqual({ dest: 'iframe', mode: 'navigate' });
  } finally {
    await context.close();
  }
}, 30_000);
