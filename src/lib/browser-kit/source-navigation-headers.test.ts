import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { registerPlatform } from '../../platform/registry.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { navigateSourceDocument } from '../source-navigation.js';
import { desktopContextOptions } from './browser-kit.js';
import { createSourceContext } from './source-identity.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// An artifact host that serves its documents only to its viewer's iframe: a
// top-level navigation (Sec-Fetch-Dest: document) is redirected to the viewer.
let frameOrigin = '';
// Typed against the public contract so this file fails to compile without it.
registerPlatform({
  id: 'navigation-headers-fixture',
  discover: async () => ({}),
  navigationRequestHeaders: (url: URL) => url.origin === frameOrigin ? { 'Sec-Fetch-Dest': 'iframe' } : undefined,
});

it.skipIf(skipBrowser)('requests platform-declared navigations with the headers the platform requires', async ({ browser, serve }) => {
  const viewer = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<title>Viewer</title><p>Content is user-generated</p><iframe src="${frameOrigin}/site/"></iframe>`);
  });
  const frame = await serve((req, res) => {
    if (req.headers['sec-fetch-dest'] === 'document') {
      res.writeHead(302, { location: `${viewer.origin}/frame` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url === '/site/about.html' ? '<title>About</title><h1>About the artist</h1>' : '<title>Artifact</title><h1>Artifact site</h1><a href="about.html">About</a>');
  });
  frameOrigin = frame.origin;
  const governors = new SourceRequestGovernors();
  const context = await createSourceContext(browser, await desktopContextOptions(browser), { governors, sourceUrl: `${frameOrigin}/site/` });
  try {
    const page = await context.newPage();
    // A native navigation (session harvests, compare, probes) and a click.
    await page.goto(`${frameOrigin}/site/`, { waitUntil: 'domcontentloaded' });
    expect([page.url(), await page.title()]).toEqual([`${frameOrigin}/site/`, 'Artifact']);
    await Promise.all([page.waitForURL(`${frameOrigin}/site/about.html`), page.click('a')]);
    expect(await page.title()).toBe('About');
    // Capture's guarded document navigation.
    await navigateSourceDocument(page, `${frameOrigin}/site/about.html`);
    expect([page.url(), await page.title()]).toEqual([`${frameOrigin}/site/about.html`, 'About']);
    // An ordinary origin keeps Chromium's own navigation headers.
    await page.goto(`${viewer.origin}/`, { waitUntil: 'domcontentloaded' });
    expect(await page.title()).toBe('Viewer');
  } finally {
    await context.close();
  }
}, 30_000);
