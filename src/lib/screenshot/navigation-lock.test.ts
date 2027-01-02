import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { captureResized, navigateSourceDocument, reuseReloadedDocument, SOURCE_NAVIGATION_LIMITS, sourceReloaded, trackCaptureResizes } from '../source-navigation.js';
import { lockMainFrameNavigation } from './probe-guards.js';

// A probe can trigger a script-driven navigation (a swatch assigning
// `location`) that no click handler can cancel. While locked, the document and
// its in-page capture evidence must survive; once released, navigation works.
describe('lockMainFrameNavigation', () => {

  it('keeps the current document when a script navigates away', async ({ newPage }) => {
    const page = await newPage();
    await page.route('https://shop.test/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<p>Product page</p>' }));
    await page.goto('https://shop.test/');
    await page.evaluate(() => { (window as unknown as { evidence: boolean }).evidence = true; });

    const release = await lockMainFrameNavigation(page);
    await page.evaluate(() => { location.assign('/products/cat?variant=1'); });
    await page.waitForTimeout(300);

    expect(page.url()).toBe('https://shop.test/');
    expect(await page.evaluate(() => (window as unknown as { evidence?: boolean }).evidence)).toBe(true);

    await release();
    await page.evaluate(() => { location.assign('/products/cat'); });
    await page.waitForURL('https://shop.test/products/cat');
    await page.close();
  });

  it('replays a reload the page starts by itself and hands its document to a fresh page once', async ({ newPage, serve }) => {
    let served = 0;
    const { origin } = await serve((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.setHeader('set-cookie', `served=${++served}`);
      response.end(`<h1>Response ${served}</h1>`);
    });
    const page = await newPage();
    const drift: string[] = [];
    await navigateSourceDocument(page, origin);
    expect(sourceReloaded(page)).toBe(false);
    const release = await lockMainFrameNavigation(page, destination => { drift.push(destination); }, true);
    await page.evaluate(() => { location.reload(); });
    await page.getByText('Response 2').waitFor();
    await release();
    expect(sourceReloaded(page)).toBe(true);
    expect(drift).toEqual([]);

    const fresh = await newPage();
    reuseReloadedDocument(page, fresh);
    await navigateSourceDocument(fresh, origin);
    expect(await fresh.locator('h1').innerText()).toBe('Response 2');
    expect(await fresh.context().cookies()).toEqual([]);
    expect(served).toBe(2);
    await navigateSourceDocument(fresh, origin);
    expect(await fresh.locator('h1').innerText()).toBe('Response 3');
  });

  it('holds a reload that follows a capture resize without reporting drift', async ({ newPage, serve }) => {
    let served = 0;
    const { origin } = await serve((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(`<h1>Response ${++served}</h1>`);
    });
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    trackCaptureResizes(page);
    await navigateSourceDocument(page, origin);
    const drift: string[] = [];
    const release = await lockMainFrameNavigation(page, destination => { drift.push(destination); }, true);

    await page.setViewportSize({ width: 1440, height: 900 });
    // Spend the whole replay budget: the hold must outlast it.
    const last = SOURCE_NAVIGATION_LIMITS.hops + 1;
    for (let next = 2; next <= last; next++) {
      await page.evaluate(() => { location.reload(); });
      await page.getByText(`Response ${next}`).waitFor();
    }

    await page.setViewportSize({ width: 768, height: 900 });
    const aborted = page.waitForEvent('requestfailed');
    await page.evaluate(() => { location.reload(); });
    await aborted;
    expect(await page.locator('h1').innerText()).toBe(`Response ${last}`);
    expect(served).toBe(last);
    expect(drift).toEqual([]);

    await release();
    await navigateSourceDocument(page, origin);
    expect(captureResized(page)).toBe(false);
  });
});
