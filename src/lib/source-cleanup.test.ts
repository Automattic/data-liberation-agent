import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type Page } from 'playwright';
import { describe, expect, afterEach } from 'vitest';
import { it, test, type BrowserFixtures } from '../../test/browser.js';
import { cleanupPolicy, cleanupPolicyForResponse, applySourceCleanup, readSourceCleanup, sweepSourceCleanup } from './source-cleanup.js';
import { registerHost, unregisterHost } from '../platform/host.js';
import { capture as wixCapture } from '../adapters/wix/capture.js';
import { bloggerAdapter } from '../adapters/blogger/index.js';
import { captureScreenshots } from './screenshot/screenshotter.js';
import { exportWebsiteCapture } from './capture-export.js';
import { checkFidelity as checkLiveFidelity } from './fidelity/check.js';
const checkFidelity = ( options: Parameters<typeof checkLiveFidelity>[0] ) => checkLiveFidelity( { ...options, stage: 'drift' } );

it('treats unavailable response headers as no host evidence while retaining source detection', async ({ serve }) => {
  const id = 'cleanup-response-test';
  registerHost({ id, detection: {
    httpSignals: [{ header: 'x-cleanup-host', signal: 'response header' }],
    sourceSignals: [{ pattern: /cleanup-host-marker/, signal: 'source marker' }],
  }, residue: [{ selector: '#host-badge', evidence: 'host badge' }] });
  try {
    const base = cleanupPolicy();
    for (const response of [undefined, null, {}, { headers: () => undefined },
      { headers: () => null }, { headers: () => [['invalid']] },
      { headers: () => { throw new Error('headers unavailable'); } }]) {
      expect(cleanupPolicyForResponse(base, response, '').rules).toEqual(base.rules);
      expect(cleanupPolicyForResponse(base, response, 'cleanup-host-marker').rules)
        .toContainEqual(expect.objectContaining({ host: id, selector: '#host-badge' }));
    }
    expect(cleanupPolicyForResponse(base, { headers: () => ({ 'x-cleanup-host': 'yes' }) }, '').rules)
      .toContainEqual(expect.objectContaining({ host: id, selector: '#host-badge' }));
  } finally {
    unregisterHost(id);
  }
});

let server: Server | undefined;
let directory: string | undefined;
const policy = cleanupPolicy(wixCapture.cleanupRules);
const html = `<!doctype html><html><head><meta charset="utf-8"><title>Owner site</title><style>
:root{--wix-ads-height:50px;--wix-ads-top-height:50px;--sticky-offset:50px}
body{margin:0;font:16px Arial;padding-top:50px}#WIX_ADS{position:fixed;top:0;height:50px}
main{padding:20px} .ad-slot{height:200px}footer{padding:20px}
</style></head><body><div id="WIX_ADS">Free website by Wix</div>
<main><h1>Owner business</h1><p>${'Real owner content to retain. '.repeat(30)}</p>
<article>Powered by renewable energy. Read <a href="https://wix.com/blog">our platform article</a>.</article></main>
<div><iframe id="google_ads_iframe_1" srcdoc="Ad creative"></iframe></div>
<div class="ad-slot">${'Buy advertising now. '.repeat(50)}</div>
<footer><p>© Owner business. All rights reserved. <span>Powered&nbsp;and  secured\nby </span><span><a href="https://www.wix.com">Wix</a></span></p><p>Powered by <a href="https://www.wix.com">Wix</a></p><p>© 2035 by Owner. Powered and secured by <span style="text-decoration:underline"><a href="https://www.wix.com" target="_blank">Wix</a></span></p></footer>
<script>setTimeout(()=>{const ad=document.createElement('div');ad.className='ad-slot';ad.textContent='Late advertisement';document.body.prepend(ad)},80)</script>
</body></html>`;

async function source(serve: BrowserFixtures['serve']) {
  ({ server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(html); }));

  return `http://localtest.me:${(server.address() as { port: number }).port}/`;
}

it('removes source credits and late ads, reclaims space, and preserves owner content at both viewports', async ({ serve, newPage }) => {
  const url = await source(serve);

  {
    for (const width of [1440, 390]) {
      const page = await newPage({ viewport: { width, height: 900 } });
      await page.goto(url);
      await applySourceCleanup(page, policy);
      await page.waitForTimeout(150);
      const report = await readSourceCleanup(page);
      expect(await page.locator('#WIX_ADS,.ad-slot,iframe').count()).toBe(0);
      expect(await page.locator('footer').innerText()).toBe('© Owner business. All rights reserved.\n\n© 2035 by Owner.');
      expect(await page.locator('article a').count()).toBe(1);
      expect(await page.evaluate(() => getComputedStyle(document.body).paddingTop)).toBe('0px');
      expect(report.removed).toBeGreaterThanOrEqual(6);
      expect(report.failures).toEqual([]);
      expect(report.records.some((record) => record.reclaimedBodyPadding)).toBe(true);
      await page.close();
    }
  }
}, 20_000);

it('captures clean artifacts and compares intentional removals while rejecting deleted owner content', async ({ serve }) => {
  const url = await source(serve);
  mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
  directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-'));
  const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir: directory,
    cleanupPolicy: policy, captureImages: true, learnFluid: false, settleMs: 100 });
  expect(result.failed).toBe(0);
  expect(result.captured).toBe(1);
  exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'wix', summary: {}, failures: [] });
  const receipt = JSON.parse(readFileSync(join(directory, 'capture-receipt.json'), 'utf8'));
  expect(receipt.cleanup.complete).toBe(true);
  const output = readFileSync(join(directory, 'website', 'index.html'), 'utf8');
  expect(output).not.toContain('Buy advertising now.');
  expect(output).not.toContain('Free website by Wix');
  expect(output).not.toContain('#WIX_ADS{');
  expect(output).not.toContain('https://www.wix.com');
  expect(output).toContain('Powered by renewable energy');
  expect(output).toContain('Owner business');
  // The value has to reach the export: this is what a destination theme ships.
  const siteDir = join(directory, 'website');
  const site = readdirSync(siteDir, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(?:html|css)$/.test(name))
    .map((name) => readFileSync(join(siteDir, name), 'utf8')).join('\n').replace(/\s+/g, '');
  // The provider's own declaration stays where it was; the reclaim overrides it.
  expect(site.indexOf('--wix-ads-height:0px!important')).toBeGreaterThan(site.indexOf('--wix-ads-height:50px'));
  const comparison = await checkFidelity({ directory, widths: [1440], settleMs: 200 });
  expect(comparison.scores.flatMap((score) => score.failures)).toEqual([]);
  expect(comparison.pass).toBe(true);
  expect(comparison.cleanup!.source[0].removed).toBeGreaterThan(0);
  writeFileSync(join(directory, 'website', 'index.html'), output.replaceAll('Real owner content to retain.', ''));
  const broken = await checkFidelity({ directory, widths: [1440], settleMs: 200 });
  expect(broken.pass).toBe(false);
  writeFileSync(join(directory, 'website', 'index.html'), output.replace('</body>', '<div class="ad-slot">Unexpected ad</div></body>'));
  await expect(checkFidelity({ directory, widths: [1440], settleMs: 200 })).rejects.toThrow('retains advertising');
  expect(JSON.parse(readFileSync(join(directory, 'compare', 'cleanup-evidence.json'), 'utf8')).completed).toBe(false);
}, 90_000);

it('keeps hidden data and blob placeholders while removing a hidden network tracking image', async ({ serve, newPage }) => {
  const image = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';

  {
    const page = await newPage();
    await page.route('https://images.example/pixel.gif', route => route.fulfill({
      contentType: 'image/gif', body: Buffer.from(image.split(',')[1], 'base64'),
    }));
    await page.setContent(`<img id="data-placeholder" src="${image}" width="1" height="1" hidden>
      <img id="blob-placeholder" width="1" height="1" hidden>
      <img id="network-beacon" src="https://images.example/pixel.gif" width="1" height="1" hidden>`);
    await page.evaluate(async (source) => {
      const blob = await (await fetch(source)).blob();
      const image = document.querySelector<HTMLImageElement>('#blob-placeholder')!;
      image.src = URL.createObjectURL(blob);
      await image.decode();
    }, image);
    expect(await page.locator('img').evaluateAll(images => images.every(image => (image as HTMLImageElement).naturalWidth === 1))).toBe(true);
    const report = await applySourceCleanup(page, cleanupPolicy());
    expect(await page.locator('#data-placeholder,#blob-placeholder').count()).toBe(2);
    expect(await page.locator('#network-beacon').count()).toBe(0);
    expect(report.records.filter(record => record.rule === 'tracking-image').map(record => record.selector))
      .toEqual(['#network-beacon']);
    expect(report.failures).toEqual([]);
    expect(report.residual).toBe(0);
  }
});

it('removes a rendered 1×1 SDK frame while keeping hidden and real-size frames', async ({ newPage }) => {
  const page = await newPage();
  await page.route('https://sdk.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Blank</title>' }));
  await page.setContent(`<style>.offscreen{position:absolute;width:1px;height:1px;top:-9999px}</style>
    <iframe id="sdk-frame" class="offscreen" title="Blank" src="https://sdk.example/sdk.html" width="1" height="1"></iframe>
    <div hidden><iframe id="tab-video" src="https://sdk.example/video.html" width="560" height="315"></iframe></div>
    <iframe id="map" src="https://sdk.example/map.html" width="400" height="300"></iframe>`);
  const report = await applySourceCleanup(page, cleanupPolicy());
  expect(await page.locator('iframe').evaluateAll(frames => frames.map(frame => frame.id))).toEqual(['tab-video', 'map']);
  expect(report.records.filter(record => record.rule === 'tracking-frame').map(record => record.selector)).toEqual(['#sdk-frame']);
  expect(report.failures).toEqual([]);
});

it('keeps script-injected inert image placeholders in processed and exported HTML without cleanup removals', async ({ serve }) => {
  const image = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAKUlEQVR4nO3NoQ0AAAwCMP5/ensBh2lS31wysVnFYrFYLBaLxWKxWFx5Pp2rjeB5c/4AAAAASUVORK5CYII=';
  const statsPixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAYAAAAFCAIAAADpOgqxAAAAEklEQVR4nGP4z8CAhtD5lAgBAKn7HeOzBEccAAAAAElFTkSuQmCC';
  ({ server } = await serve((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><head><title>Images</title></head><body>
      <main><h1>Owner content</h1><img id="content-image" src="${photo}" width="120" height="80" alt="Owner landscape">
      <img id="hidden-slide" src="${photo}" width="120" height="80" style="display:none">
      <img id="lazy-placeholder" src="${image}" data-src="${photo}" width="1" height="1">
      <a href="#content-image"><img id="linked-image" src="${image}" width="1" height="1"></a>
      <img id="labelled-image" src="${image}" width="1" height="1" alt="Meaningful label"></main>
      <script>
        const beacon = new Image(1, 1); beacon.id = 'runtime-beacon'; beacon.src = '${image}'; document.body.append(beacon);
        const hidden = new Image(6, 5); hidden.id = 'hidden-beacon'; hidden.style.display = 'none'; hidden.src = '${statsPixel}'; document.body.append(hidden);
      </script></body></html>`);
  }));

  const url = `http://localtest.me:${(server.address() as { port: number }).port}/`;
  mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
  directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-images-'));
  const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir: directory,
    captureImages: true, learnFluid: false, settleMs: 100 });
  expect(result.failed).toBe(0);
  exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'default', summary: {}, failures: [] });
  const manifest = JSON.parse(readFileSync(join(directory, 'screenshots', 'manifest.json'), 'utf8'));
  for (const path of [manifest.entries[url].html, 'website/index.html']) {
    const document = readFileSync(join(directory, path), 'utf8');
    expect(document).toContain('id="content-image"');
    expect(document).toContain('id="linked-image"');
    expect(document).toContain('id="labelled-image"');
    expect(document).toContain('id="hidden-slide"');
    expect(document).toContain('id="lazy-placeholder"');
    expect(document).toContain('id="runtime-beacon"');
    expect(document).toContain('id="hidden-beacon"');
  }
  const ledger = JSON.parse(readFileSync(join(directory, 'cleanup-evidence.json'), 'utf8'));
  const records = ledger.pages[0].reports.flatMap((report: { records: unknown[] }) => report.records);
  expect(records).toEqual([]);
}, 60_000);

it('captures detected host residue as attribution cleanup but keeps the same frame without detection', async ({ serve }) => {
  registerHost({ id: 'fixture-host', detection: { httpSignals: [{ header: 'x-fixture-host', signal: 'fixture header' }] },
    residue: [{ selector: 'iframe#hud-badge', evidence: 'fixture host badge frame' }] });
  try {
    ({ server } = await serve((req, res) => {
      if (req.url?.includes('liberation-absent-')) { res.writeHead(404); res.end(); return; }
      res.setHeader('content-type', 'text/html');
      if (req.url === '/') res.setHeader('x-fixture-host', 'yes');
      res.end(`<!doctype html><html><head><title>Owner</title></head><body><main>Owner content</main><script>
        const frame = document.createElement('iframe'); frame.id = 'hud-badge'; frame.srcdoc = 'Powered by fixture host';
        frame.style.cssText = 'position:fixed;bottom:0;right:0;width:150px;height:30px'; document.body.append(frame);
      </script></body></html>`);
    }));

    const url = `http://localtest.me:${(server.address() as { port: number }).port}/`;
    mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
    directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-host-'));
    const result = await captureScreenshots({ urls: [url, `${url}authored`], primaryUrl: url, outputDir: directory,
      captureImages: true, learnFluid: false, settleMs: 100 });
    expect(result.failed).toBe(0);
    exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'default', summary: {}, failures: [] });
    const manifest = JSON.parse(readFileSync(join(directory, 'screenshots', 'manifest.json'), 'utf8'));
    for (const [route, file, detected] of [['', 'index.html', true], ['authored', 'authored/index.html', false]] as const) {
      if (detected) expect(readFileSync(join(directory, 'website', file), 'utf8')).not.toContain('<iframe');
      expect(readFileSync(join(directory, manifest.entries[`${url}${route}`].html), 'utf8').includes('<iframe')).toBe(!detected);
      const records = manifest.entries[`${url}${route}`].cleanup.reports.flatMap((report: { records: unknown[] }) => report.records);
      expect(records).toEqual(detected ? expect.arrayContaining([expect.objectContaining({ category: 'source-attribution',
        selector: '#hud-badge', host: 'fixture-host', evidence: 'fixture host badge frame', action: 'remove' })]) : []);
    }
  } finally { unregisterHost('fixture-host'); }
}, 60_000);

// A builder runtime that re-initializes its document shortly after load (a
// same-URL reload the route-drift guard never sees) takes window.__dlaCleanup
// with it: every step after the reload runs on a document no cleanup policy
// was ever installed on, and the authoritative read used to fail the route.
const reinitHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Owner site</title><style>
:root{--wix-ads-height:50px}
body{margin:0;font:16px Arial;padding-top:50px}#WIX_ADS{position:fixed;top:0;height:50px}
</style></head><body><div id="WIX_ADS">Free website by Wix</div>
<main><h1>Owner business</h1><p>${'Real owner content to retain. '.repeat(30)}</p></main>
<script>
if (!sessionStorage.getItem('reinit')) {
  sessionStorage.setItem('reinit', '1');
  setTimeout(function () { location.reload(); }, 500);
}
</script></body></html>`;

async function reinitSource(serve: BrowserFixtures['serve']) {
  ({ server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(reinitHtml); }));

  return `http://localtest.me:${(server.address() as { port: number }).port}/`;
}

it('reinstalls cleanup when the source re-initializes its document after install', async ({ serve, newPage }) => {
  const url = await reinitSource(serve);

  {
    // The disappearance itself: install, let the source reload, and the
    // evidence is gone — a policy-less read still reports it missing.
    const page = await newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(url);
    await applySourceCleanup(page, policy);
    await page.waitForTimeout(700);
    await expect(readSourceCleanup(page)).rejects.toThrow('Source cleanup evidence is missing');
    // With the policy in hand the read reinstalls on the re-initialized
    // document and its report says so — the chrome really is removed.
    const recovered = await readSourceCleanup(page, policy);
    expect(recovered.recovered).toBe(true);
    expect(recovered.removed).toBeGreaterThanOrEqual(1);
    expect(await page.locator('#WIX_ADS').count()).toBe(0);
    await page.close();

    // Same for the pre-serialization sweep: without a policy it leaves the
    // fresh document dirty; with the policy it re-cleans what got serialized.
    const swept = await newPage({ viewport: { width: 1440, height: 900 } });
    await swept.goto(url);
    await applySourceCleanup(swept, policy);
    await swept.waitForTimeout(700);
    await sweepSourceCleanup(swept);
    expect(await swept.locator('#WIX_ADS').count()).toBe(1);
    await sweepSourceCleanup(swept, policy);
    expect(await swept.locator('#WIX_ADS').count()).toBe(0);
    expect((await readSourceCleanup(swept)).recovered).toBe(true);
    await swept.close();
  }
}, 20_000);

it('installs cleanup on the document that a same-document reload commits during install', async ({ serve, newPage }) => {
  let served = 0;
  ({ server } = await serve((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Owner site</title><div id="WIX_ADS">Free website by Wix</div><main><h1>Owner document ${++served}</h1></main>`);
  }));

  {
    const page = await newPage();
    await page.goto(`http://localtest.me:${(server.address() as { port: number }).port}/`);
    // The source reloads itself and keeps its main thread busy, so the reloaded
    // document commits while the install evaluate is still queued behind it.
    await page.evaluate(() => { setTimeout(() => { location.reload(); const start = performance.now(); while (performance.now() - start < 600) { /* busy */ } }, 0); });
    await page.waitForTimeout(200);
    const report = await applySourceCleanup(page, policy);
    expect(report.removed).toBe(1);
    expect(await page.locator('h1').innerText()).toBe('Owner document 2');
    expect(await page.locator('#WIX_ADS').count()).toBe(0);
    expect((await readSourceCleanup(page)).recovered).toBeUndefined();
  }
}, 20_000);

it('keeps a route whose source re-initializes mid-capture, recording the recovery in the evidence', async ({ serve }) => {
  const url = await reinitSource(serve);
  mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
  directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-reinit-'));
  const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir: directory,
    cleanupPolicy: policy, captureImages: true, learnFluid: false, settleMs: 100 });
  expect(result.failed).toBe(0);
  expect(result.captured).toBe(1);
  const manifest = JSON.parse(readFileSync(join(directory, 'screenshots', 'manifest.json'), 'utf8'));
  const reports = manifest.entries[url].cleanup.reports as Array<{ recovered?: boolean; removed: number; failures: string[]; residual: number }>;
  expect(reports.length).toBe(2);
  expect(reports.every((report) => report.recovered)).toBe(true);
  expect(reports.every((report) => report.failures.length === 0 && report.residual === 0 && report.removed > 0)).toBe(true);
  // The re-initialized document is what got saved, and the recovery cleaned it
  // before serialization — the attribution chrome never reaches the copy.
  for (const name of readdirSync(join(directory, 'html'))) {
    expect(readFileSync(join(directory, 'html', name), 'utf8')).not.toContain('Free website by Wix');
  }
  exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'wix', summary: {}, failures: [] });
  const receipt = JSON.parse(readFileSync(join(directory, 'capture-receipt.json'), 'utf8'));
  expect(receipt.cleanup.complete).toBe(true);
  const comparison = await checkFidelity({ directory, widths: [1440], settleMs: 200 });
  expect(comparison.pass).toBe(true);
}, 90_000);

it('compares the source against a separately served candidate copy, reporting its retained attribution', async ({ serve }) => {
  const url = await source(serve);
  mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
  directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-candidate-'));
  const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir: directory,
    cleanupPolicy: policy, captureImages: true, learnFluid: false, settleMs: 100 });
  expect(result.captured).toBe(1);
  exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'wix', summary: {}, failures: [] });
  // Stands in for a site another tool built from the capture, on its own origin.
  let candidateHtml = readFileSync(join(directory, 'website', 'index.html'), 'utf8');
  const requested: string[] = [];
  const { server: candidate } = await serve((req, res) => {
    requested.push(req.url ?? '');
    res.setHeader('content-type', 'text/html');
    res.end(candidateHtml);
  });

  const candidateUrl = `http://127.0.0.1:${(candidate.address() as { port: number }).port}`;
  {
    const clean = await checkFidelity({ directory, widths: [1440], settleMs: 200, candidateUrl });
    expect(requested).toContain('/');
    expect(clean.scores.flatMap((score) => score.failures)).toEqual([]);
    expect(clean.pass).toBe(true);

    candidateHtml = candidateHtml.replace('</body>', '<footer><p>Powered by <a href="https://www.wix.com">Wix</a></p></footer></body>');
    const credited = await checkFidelity({ directory, widths: [1440], settleMs: 200, candidateUrl });
    expect(credited.pass).toBe(false);
    expect(credited.scores.flatMap((score) => score.failures).some((failure) => failure.startsWith('candidate retains advertising or source attribution'))).toBe(true);
  }
}, 90_000);

it('treats mutation-budget exhaustion as a diagnostic, not a cleanup failure, when nothing dirty is left behind', async ({ serve }) => {
  // Mirrors an animated homepage (sliders, entrance transitions): each tick runs in its
  // own macrotask, so the observer fires once per tick and exhausts the 100-round budget
  // well before the loop finishes. None of the churn matches a cleanup rule.
  const churnHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Animated owner site</title></head><body>
<main><h1>Owner business</h1><p>${'Real owner content to retain. '.repeat(30)}</p></main>
<script>
(function tick(n){
  const span = document.createElement('span');
  span.className = 'churn';
  span.textContent = String(n);
  document.body.appendChild(span);
  span.remove();
  if (n < 160) setTimeout(tick, 0, n + 1);
})(0);
</script>
</body></html>`;
  ({ server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(churnHtml); }));

  const url = `http://localtest.me:${(server.address() as { port: number }).port}/`;
  mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
  directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-churn-'));
  const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir: directory,
    cleanupPolicy: cleanupPolicy(), captureImages: true, learnFluid: false, settleMs: 1000 });
  expect(result.failed).toBe(0);
  expect(result.captured).toBe(1);
  const manifest = JSON.parse(readFileSync(join(directory, 'screenshots', 'manifest.json'), 'utf8'));
  const reports = manifest.entries[url].cleanup.reports as Array<{ truncated: boolean; failures: string[]; residual: number }>;
  expect(reports.some((report) => report.truncated)).toBe(true);
  expect(reports.every((report) => report.failures.length === 0 && report.residual === 0)).toBe(true);
  exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'default', summary: {}, failures: [] });
  const receipt = JSON.parse(readFileSync(join(directory, 'capture-receipt.json'), 'utf8'));
  expect(receipt.cleanup.complete).toBe(true);
  const comparison = await checkFidelity({ directory, widths: [1440], settleMs: 200 });
  expect(comparison.pass).toBe(true);
}, 90_000);

it('keeps a credit the page re-renders after the observer budget is spent out of the saved HTML', async ({ serve }) => {
  // A hydrating builder page animates past the 100-round observer budget, then
  // re-renders its footer, putting the credit back. Nothing watches the DOM any
  // more, so the saved HTML must come from a swept document, not the live one.
  const rerenderHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Rehydrating owner site</title></head><body>
<main><h1>Owner business</h1><p>${'Real owner content to retain. '.repeat(30)}</p></main>
<footer id="site-footer"><p>© 2035 by Owner. Powered and secured by <span><a href="https://www.wix.com">Wix</a></span></p></footer>
<script>
(function tick(n){
  const span = document.createElement('span');
  span.className = 'churn';
  span.textContent = String(n);
  document.body.appendChild(span);
  span.remove();
  if (n < 160) { setTimeout(tick, 0, n + 1); return; }
  setTimeout(() => {
    // Assembled at runtime so the credit phrase is not in the page source.
    const phrase = ['Powered', 'and', 'secured', 'by'].join(' ');
    document.getElementById('site-footer').innerHTML = '<p>© 2035 by Owner. ' + phrase + ' <span><a href="https://www.wix.com">Wix</a></span></p>';
  }, 150);
})(0);
</script>
</body></html>`;
  ({ server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(rerenderHtml); }));

  const url = `http://localtest.me:${(server.address() as { port: number }).port}/`;
  mkdirSync(join(process.cwd(), '.tmp-test'), { recursive: true });
  directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'cleanup-rerender-'));
  const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir: directory,
    cleanupPolicy: policy, captureImages: true, learnFluid: false, settleMs: 1000 });
  expect(result.failed).toBe(0);
  const manifest = JSON.parse(readFileSync(join(directory, 'screenshots', 'manifest.json'), 'utf8'));
  const reports = manifest.entries[url].cleanup.reports as Array<{ truncated: boolean }>;
  expect(reports.some((report) => report.truncated)).toBe(true);
  for (const name of readdirSync(join(directory, 'html'))) {
    expect(readFileSync(join(directory, 'html', name), 'utf8')).not.toContain('Powered and secured by');
  }
  exportWebsiteCapture({ outputDir: directory, sourceUrl: url, platform: 'wix', summary: {}, failures: [] });
  const output = readFileSync(join(directory, 'website', 'index.html'), 'utf8');
  expect(output).not.toContain('Powered and secured by');
  expect(output).toContain('© 2035 by Owner.');
  // The comparison measures instead of refusing the artifact.
  const comparison = await checkFidelity({ directory, widths: [1440], settleMs: 200 });
  expect(comparison.cleanup!.source.length).toBeGreaterThan(0);
}, 90_000);

it('still reports genuine residual distinctly from budget exhaustion', async ({ serve, newPage }) => {
  // Crosses the 1000-removal safety cap on a single rule, so the sweep's own guard
  // (not the observer budget) leaves matches unremoved and reports them as residual.
  const adHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<main><h1>Owner business</h1></main>
${'<div class="ad-slot">ad</div>'.repeat(1001)}
</body></html>`;

  {
    const page = await newPage();
    await page.setContent(adHtml);
    await applySourceCleanup(page, policy);
    const report = await readSourceCleanup(page);
    expect(report.failures).toEqual([]);
    expect(report.residual).toBeGreaterThan(0);
  }
});

it('removes the Lovable attribution badge with its orphaned stylesheet rules, keeping owner CSS', async ({ serve, newPage }) => {
  const { lovableAdapter } = await import('../adapters/lovable/index.js');
  const lovablePolicy = cleanupPolicy(lovableAdapter.liberation?.cleanupRules);

  {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
      body{margin:0;font:16px Arial}
      #lovable-badge{position:fixed;height:24px}
      #lovable-badge-cta:hover{opacity:.8}
      @media (max-width:768px){#lovable-badge{display:none}.owner-note{color:red}}
      #owner-section{color:blue}
      a[href="#lovable-badge"]{font-weight:700}
    </style></head><body>
      <main><h1>Owner business</h1><p>Real owner content to retain.</p></main>
      <aside id="lovable-badge" role="complementary" aria-label="Made with Lovable">
        <span id="lovable-badge-text">Made with</span>
        <a id="lovable-badge-cta" href="https://lovable.dev/projects/abc?utm_source=lovable-badge">Made with Lovable</a>
      </aside>
    </body></html>`);
    const report = await applySourceCleanup(page, lovablePolicy);
    expect(await page.locator('#lovable-badge').count()).toBe(0);
    expect(await page.locator('main').innerText()).toContain('Owner business');
    const css = await page.evaluate(() => document.querySelector('style')?.textContent ?? '');
    expect(css).not.toContain('#lovable-badge{');
    expect(css).not.toContain('#lovable-badge-cta');
    expect(css).not.toContain('#lovable-badge-text');
    expect(css).toContain('body{margin:0');
    expect(css).toContain('#owner-section{color:blue}');
    expect(css).toContain('.owner-note{color:red}');
    expect(css).toContain('@media');
    expect(css).toContain('a[href="#lovable-badge"]');
    expect(report.removed).toBeGreaterThanOrEqual(1);
    expect(report.strippedCssRules).toBeGreaterThanOrEqual(3);
    expect(report.failures).toEqual([]);
    expect(report.records.some((record) => record.rule === 'lovable-badge')).toBe(true);
  }
}, 20_000);

// A builder badge from a platform this repo has never heard of, beside the
// floating chrome a site owner legitimately authors. Nothing here names the
// vendor to the cleanup policy: the badge has to be recognised structurally.
const builderChromeHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:16px Arial}
main{padding:20px}
.floating{position:fixed;bottom:16px;padding:8px 12px;background:#000;color:#fff}
</style></head><body>
<div id="root" style="position:fixed;inset:0;overflow:auto"><main><h1>Owner business</h1>
  <img src="https://media.base44.com/images/public/site/logo.png" alt="Owner business logo">
  <p>We built with Base44 before moving here. ${'Real owner content to retain. '.repeat(10)}</p></main></div>
<div id="platform-badge" class="floating" style="right:16px;z-index:999999">
  <img src="https://media.base44.com/images/public/builder-assets/symbol-orange.png" alt="base44" style="width:20px;height:20px">
  <span>Edit with </span><img src="data:image/png;base64,iVBORw0KGgo=" alt="Base44" height="18" width="56">
  <button aria-label="Close badge">x</button>
</div>
<div id="owner-cta" class="floating" style="left:16px">
  <a href="https://calendly.com/owner/consult">Book a consultation</a>
</div>
<div id="owner-credit" class="floating" style="left:200px">
  <img src="https://images.unsplash.com/heart.png" alt="heart"> Made with love in Brooklyn
</div>
<div id="owner-consent" class="floating" style="left:400px">
  We use cookies. <a href="https://cookiebot.com/policy">Accept all</a>
</div>
<div id="owner-tool" class="floating" style="left:600px">
  <a href="https://app.localtest.me/editor"><img src="https://app.localtest.me/mark.png" alt="Localtest"> Edit with Localtest</a>
</div>
<div id="owner-partner">Built with Base44 <img src="https://media.base44.com/mark.png" alt="Base44"></div>
</body></html>`;

it('removes an unknown builder badge from its authoring offer and vendor provenance, keeping authored floating chrome', async ({ serve, newPage }) => {
  ({ server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(builderChromeHtml); }));

  const url = `http://localtest.me:${(server.address() as { port: number }).port}/`;

  {
    for (const width of [1440, 390]) {
      const page = await newPage({ viewport: { width, height: 900 } });
      await page.goto(url);
      const report = await applySourceCleanup(page, cleanupPolicy());
      expect(await page.locator('#platform-badge').count()).toBe(0);
      // Everything else survives: a fixed app shell whose own prose credits the
      // platform and loads its logo, an in-flow partner credit, a floating CTA,
      // a geographic credit, a consent banner and the owner's own tooling.
      for (const id of ['#root', '#owner-partner', '#owner-cta', '#owner-credit', '#owner-consent', '#owner-tool'])
        expect(await page.locator(id).count()).toBe(1);
      expect(await page.locator('main').innerText()).toContain('We built with Base44');
      expect(report.failures).toEqual([]);
      const record = report.records.find((entry) => entry.rule === 'builder-chrome');
      expect(record).toMatchObject({ category: 'source-attribution', selector: '#platform-badge', action: 'remove' });
      expect(record!.text).toContain('Edit with');
      await page.close();
    }
  }
}, 30_000);

// The wordmark CDN is unrelated to the brand; the promotional link proves provenance.
const builderBarHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Owner travel journal</title><style>
body{margin:0;font:16px Arial}
main{padding:20px}
</style></head><body>
<div id="owner-shell" style="position:fixed;inset:0;overflow:auto;z-index:99990">
  <p>We built it ourselves. I built my app for free using
  <a href="https://www.framecraft.example/editor">Framecraft</a>
  <img src="https://cdn.example/mark.png" alt="Framecraft">
  ${'Real owner content to retain. '.repeat(12)}</p>
</div>
<main id="content"><h1>Owner travel journal</h1>
  <p>Plan your next journey.</p>
  <p>${'Real owner content to retain. '.repeat(30)}</p>
</main>
<footer><p>© Owner travel journal. All rights reserved.</p></footer>
<div id="platform-bar" style="position:fixed;left:0;right:0;bottom:0;height:64px;display:flex;align-items:center;background:#0583F2;color:#fff;z-index:999999">
  <button type="button" aria-label="Close"><svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 2.5l7 7m0-7l-7 7"/></svg></button>
  <a rel="nofollow" target="_blank" href="https://www.framecraft.example/?utm_source=user-app&amp;utm_medium=powered-by-ad">
    <span>I BUILT MY APP FOR FREE USING</span>
    <img src="https://cdn.example/wordmark.png" alt="Framecraft" style="height:21px;width:auto;vertical-align:middle;">
    <span>CREATE YOUR APP</span>
  </a>
  <button type="button" aria-label="Report Abuse"><span>Report Abuse</span><span aria-hidden="true">Report Abuse</span></button>
</div>
<div id="owner-cta" style="position:fixed;left:16px;bottom:80px;background:#000;color:#fff;padding:8px 12px">
  <a href="https://calendly.com/owner/consult">Book a consultation</a>
</div>
<div id="owner-tool" style="position:fixed;left:200px;bottom:80px;background:#000;color:#fff;padding:8px 12px">
  <a href="https://app.localtest.me/editor"><img src="https://app.localtest.me/mark.png" alt="Localtest"> Edit with Localtest</a>
</div>
<div id="owner-partner">Built with Framecraft <img src="https://cdn.example/partner-mark.png" alt="Framecraft"></div>
</body></html>`;

it('removes the split-wordmark acquisition bar at every viewport, keeping owner sections and authored chrome', async ({ serve, newPage }) => {
  ({ server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(builderBarHtml); }));

  const url = `http://localtest.me:${(server.address() as { port: number }).port}/`;

  {
    for (const width of [390, 768, 1440]) {
      const page = await newPage({ viewport: { width, height: 900 } });
      await page.goto(url);
      const report = await applySourceCleanup(page, cleanupPolicy());
      expect(await page.locator('#platform-bar').count()).toBe(0);
      const body = await page.locator('body').innerText();
      expect(body).not.toContain('I BUILT MY APP FOR FREE USING');
      expect(body).not.toContain('CREATE YOUR APP');
      expect(body).not.toContain('Report Abuse');
      const content = await page.locator('main').innerText();
      expect(content).toContain('Owner travel journal');
      expect(content).toContain('Plan your next journey.');
      expect(await page.locator('footer').innerText()).toContain('© Owner travel journal');
      for (const id of ['#owner-shell', '#owner-cta', '#owner-tool', '#owner-partner'])
        expect(await page.locator(id).count()).toBe(1);
      expect(report.failures).toEqual([]);
      expect(report.removed).toBe(1);
      const record = report.records.find((entry) => entry.rule === 'builder-chrome');
      expect(record).toMatchObject({ category: 'source-attribution', selector: '#platform-bar', action: 'remove' });
      expect(record!.text).toContain('I BUILT MY APP FOR FREE USING');
      await page.close();
    }
  }
}, 30_000);

it('removes a builder badge nested in the app tree, keeping owner chrome and content around it', async ({ newPage }) => {
  const page = await newPage({ viewport: { width: 390, height: 900 } });
  await page.setContent(`<!doctype html><html><body><div id="app"><div id="shell" style="position:fixed;inset:0;overflow:auto">
    <main><h1>Owner portfolio</h1><p id="prose">Made with <a href="https://framecraft.example/">Framecraft</a>, and a lot of patience. ${'Real owner content. '.repeat(12)}</p></main>
    <div id="partner">Built with <a href="https://framecraft.example/partners">Framecraft</a></div>
    <div id="cta" style="position:fixed;left:0;bottom:0"><a href="https://calendly.example/owner">Book a site made with care</a></div>
    <div><div id="badge" style="position:fixed;right:0;bottom:0"><div><a href="https://framecraft.example/?ref=badge"><span>Made with</span> <span>Framecraft</span></a></div></div></div>
  </div></div></body></html>`);
  const report = await applySourceCleanup(page, cleanupPolicy());
  expect(await page.locator('#badge').count()).toBe(0);
  for (const id of ['#shell', '#prose a', '#partner a', '#cta a']) expect(await page.locator(id).count()).toBe(1);
  expect(report.records).toMatchObject([{ rule: 'builder-chrome', selector: '#badge', action: 'remove' }]);
}, 20_000);

it('removes a fixed trial badge and provider credit text without removing owner content', async ({ serve, newPage }) => {

  {
    const page = await newPage({ viewport: { width: 390, height: 900 } });
    await page.setContent(`<!doctype html><html><head><style>
      #trial{position:fixed;right:0;bottom:0;width:220px;height:52px}
    </style></head><body>
      <main><h1>Owner portfolio</h1><p>Contact owner@example.com</p></main>
      <p>Made with Squarespace</p>
      <a id="trial" href="https://www.squarespace.com/templates/example"><img alt="Squarespace"><span>Create A Site Like This</span><span>Free trial. Instant access.</span></a>
    </body></html>`);
    const report = await applySourceCleanup(page, cleanupPolicy([
      { id: 'squarespace-credit-text', category: 'source-attribution', selector: 'body', creditText: 'Squarespace' },
    ]));
    expect(await page.locator('#trial').count()).toBe(0);
    expect(await page.locator('main').innerText()).toContain('Owner portfolio');
    expect(await page.locator('body').innerText()).not.toContain('Made with Squarespace');
    expect(report.failures).toEqual([]);
    expect(report.records.some((record) => record.rule === 'builder-chrome')).toBe(true);
    expect(report.records.some((record) => record.rule === 'squarespace-credit-text')).toBe(true);
  }
}, 20_000);

it('keeps credit-like phrasing in article prose while removing footer credit text', async ({ serve, newPage }) => {

  {
    const page = await newPage();
    // The article sentence is real (demo.ghost.io/design/). Before the fix the
    // body-scoped rule turned it into "new sites are 's friendly publication theme".
    await page.setContent(`<!doctype html><html><body>
      <main><article>
        <p id="prose">By default, new sites are created with Ghost's friendly publication theme, called Casper.</p>
        <footer id="post-footer">Powered by Ghost</footer>
      </article>
      <p id="main-prose">This newsletter was built with Ghost from day one.</p></main>
      <footer id="site-footer">© 2026 Owner. Powered by Ghost</footer>
    </body></html>`);
    const report = await applySourceCleanup(page, cleanupPolicy([
      { id: 'ghost-credit-text', category: 'source-attribution', selector: 'footer,[role="contentinfo"],body', creditText: 'Ghost' },
    ]));
    expect(await page.locator('#prose').innerText()).toBe("By default, new sites are created with Ghost's friendly publication theme, called Casper.");
    expect(await page.locator('#main-prose').innerText()).toBe('This newsletter was built with Ghost from day one.');
    expect(await page.locator('#site-footer').innerText()).toBe('© 2026 Owner.');
    expect(await page.locator('#post-footer').innerText()).toBe('');
    expect(report.failures).toEqual([]);
  }
}, 20_000);

it('reclaims a custom-element host a removed service widget left empty, keeping mixed hosts', async ({ serve, newPage }) => {

  {
    const page = await newPage();
    await page.setContent(`<main><section id="info">
<x-row id="vacated" class="accordion"><details><summary>Estimate delivery</summary><x-estimator></x-estimator></details></x-row>
<x-row id="mixed" class="accordion"><details><summary>Estimate delivery</summary><x-estimator></x-estimator></details><p>Care instructions</p></x-row>
</section></main>`);
    const report = await applySourceCleanup(page, cleanupPolicy([{ id: 'estimator', category: 'provider-service', selector: 'details:has(> summary + x-estimator:last-child)' }]));
    expect(report.failures).toEqual([]);
    expect(await page.locator('#vacated').count()).toBe(0);
    expect(await page.locator('#mixed').count()).toBe(1);
    expect(await page.locator('#mixed p').innerText()).toBe('Care instructions');
    expect(await page.locator('#info').count()).toBe(1);
  }
});

it('reports invalid rules rather than silently certifying cleanup', async ({ serve, newPage }) => {

  {
    const page = await newPage();
    await page.setContent('<p>Owner</p>');
    const report = await applySourceCleanup(page, cleanupPolicy([{ id: 'invalid', category: 'advertisement', selector: '[' }]));
    expect(report.failures).toContain('invalid');
  }
});

it('removes the Wix mobile app invitation its script inserts after load, as a bar or a drawer', async ({ newPage }) => {
  const bar = '<div style="position:fixed;top:0;width:100%;height:60px" data-hook="wix-app-banner"><button>X</button><strong>Join us on the App</strong><span>Go to App</span></div>';
  const drawer = '<div id="drawerBackdrop" style="position:fixed;width:100%;height:100%"><div id="drawerMain" data-hook="wix-app-banner"><strong>Open in the app</strong><button>Open</button></div></div>';
  for (const invitation of [bar, drawer]) {
    const page = await newPage({ viewport: { width: 390, height: 660 } });
    await page.setContent('<!doctype html><style>body{margin:0}</style><div id="SITE_CONTAINER"><header><a id="logo" href="/">Owner logo</a></header><main><h1>Owner page</h1></main></div>');
    await applySourceCleanup(page, policy);
    // The script renders once the page's own runtime is ready, after cleanup is installed.
    await page.evaluate((html) => document.body.insertAdjacentHTML('afterbegin', html), invitation);
    await page.waitForTimeout(100);
    const report = await readSourceCleanup(page);
    expect(await page.evaluate(() => [...document.body.children].map((element) => element.id))).toEqual(['SITE_CONTAINER']);
    expect(await page.evaluate(() => document.elementFromPoint(5, 5)?.id)).toBe('logo');
    expect(report.records.map((record) => record.rule)).toEqual(['wix-app-banner']);
    await page.close();
  }
}, 20_000);

it('reclaims the space a removed provider bar reserved in custom properties, at every viewport', async ({ serve, newPage }) => {
  // The provider's own runtime measures its bar and publishes the height as
  // custom properties the site's layout reads. Removing the bar leaves that
  // reservation behind at whatever the live session measured, and one stale
  // value moves every element that reads it: a sticky header, the page root,
  // and a pinned menu layer each shift by the height of a bar that is gone.
  const wixHtml = (height: string) => `<!doctype html><html><head><meta charset="utf-8"><style>
:root{--wix-ads-height:${height};--wix-ads-top-height:${height};--sticky-offset:${height};--owner-gap:24px}
body{margin:0;font:16px Arial}
#WIX_ADS{position:fixed;top:0;left:0;right:0;height:${height}}
#site-root{position:relative;top:var(--wix-ads-height)}
#SITE_HEADER{position:sticky;top:var(--wix-ads-height);height:60px}
.pinned-layer{position:fixed;top:0;margin-top:var(--wix-ads-height)}
main{padding-top:var(--owner-gap)}
</style></head><body>
<div id="WIX_ADS">This site was created with Wix. Create your own website today.</div>
<div id="site-root"><header id="SITE_HEADER">Logo</header><div class="pinned-layer">Menu</div>
<main><h1>Owner business</h1></main></div>
</body></html>`;

  {
    for (const [width, height] of [[1440, '50px'], [390, '38px']] as const) {
      const page = await newPage({ viewport: { width, height: 900 } });
      await page.setContent(wixHtml(height));
      await applySourceCleanup(page, policy);
      const report = await readSourceCleanup(page);
      expect(await page.locator('#WIX_ADS').count()).toBe(0);
      const layout = await page.evaluate(() => ({
        variable: getComputedStyle(document.documentElement).getPropertyValue('--wix-ads-height').trim(),
        siteRoot: document.querySelector('#site-root')!.getBoundingClientRect().top,
        header: getComputedStyle(document.querySelector('#SITE_HEADER')!).top,
        pinned: getComputedStyle(document.querySelector('.pinned-layer')!).marginTop,
        ownerGap: getComputedStyle(document.querySelector('main')!).paddingTop,
      }));
      expect(layout.variable).toBe('0px');
      expect(layout.siteRoot).toBe(0);
      expect(layout.header).toBe('0px');
      expect(layout.pinned).toBe('0px');
      // Only the properties the rule names are reclaimed; owner tokens stand.
      expect(layout.ownerGap).toBe('24px');
      expect(report.records.find((record) => record.rule === 'wix-free-banner')?.reclaimedVariables)
        .toEqual(['--wix-ads-height', '--wix-ads-top-height', '--sticky-offset']);
      // The reclaimed value has to travel with the captured document, not just
      // exist in this session: the export reads serialized HTML.
      expect(await page.evaluate(() => document.documentElement.outerHTML)).toContain('--wix-ads-height:0px');
      await page.close();
    }
    // A bar that publishes nothing reserves nothing through a property: declaring
    // one on its behalf would override the fallback its readers were relying on.
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head><style>
#WIX_ADS{position:fixed;top:0;height:50px}main{padding-top:var(--wix-ads-height,12px)}
</style></head><body><div id="WIX_ADS">Wix</div><main>Owner business</main></body></html>`);
    await applySourceCleanup(page, policy);
    const report = await readSourceCleanup(page);
    expect(await page.locator('style[data-blocks-engine-capture-reclaimed-space]').count()).toBe(0);
    expect(report.records.some((record) => record.reclaimedVariables)).toBe(false);
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('main')!).paddingTop)).toBe('12px');
    await page.close();
  }
}, 20_000);

it('removes Wix account identifiers mirrored into http-equiv meta tags, keeping owner metadata', async ({ serve, newPage }) => {

  {
    const page = await newPage();
    await page.setContent(`<!doctype html><html><head>
<meta charset="utf-8">
<meta http-equiv="X-Wix-Meta-Site-Id" content="83afeb95-b781-4368-b098-cdba2c774dd5">
<meta http-equiv="X-Wix-Application-Instance-Id" content="67c011b9-61ac-4654-834f-967ce6c27439">
<meta http-equiv="x-wix-published-version" content="155">
<meta http-equiv="content-language" content="en">
<meta name="description" content="Owner description">
<title>Owner</title></head><body><main><h1>Owner business</h1></main></body></html>`);
    await applySourceCleanup(page, policy);
    const report = await readSourceCleanup(page);
    const html = await page.evaluate(() => document.documentElement.outerHTML);
    expect(html).not.toMatch(/X-Wix-/i);
    expect(html).not.toContain('83afeb95-b781-4368-b098-cdba2c774dd5');
    // Only Wix's own identifiers go: the owner's metadata stays.
    expect(await page.locator('meta[http-equiv="content-language"]').count()).toBe(1);
    expect(await page.locator('meta[name="description"]').count()).toBe(1);
    expect(report.records.filter((record) => record.rule === 'wix-site-identifiers')).toHaveLength(3);
    expect(report.failures).toEqual([]);
  }
}, 20_000);

// Captcha providers render a status widget into the page's own forms at
// runtime. Serialized, it is dead markup beside the submit control, and form
// importers decline the form over the extra item. The shared default rule
// removes each provider's widget root only; the sibling fields and the submit
// control must come through byte-identical.
describe('captcha widget cleanup', () => {

  const contactFormHtml = (widget: string) => `<!doctype html><html><head><meta charset="utf-8"><title>Owner contact</title></head><body>
<form id="contact" method="post" action="/send">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" placeholder="you@example.com">
  <label for="message">Message</label>
  <textarea id="message" name="message">Say hello</textarea>
  ${widget}
  <div class="submit-row"><button type="submit">Send</button></div>
</form>
</body></html>`;

  /** The form's surviving children, exactly as the browser serializes them. */
  const keptFormHtml = (page: Page) => page.evaluate(() =>
    [...document.querySelectorAll('#contact > *')]
      .filter((el) => !el.matches('.frc-captcha,#frcFieldContainer,.g-recaptcha,.grecaptcha-badge,.h-captcha,.cf-turnstile'))
      .map((el) => el.outerHTML).join('\n'));

  const widgetRoots = '.frc-captcha,#frcFieldContainer,.g-recaptcha,.grecaptcha-badge,.h-captcha,.cf-turnstile';
  const widgets: Array<[string, string]> = [
    ['Friendly Captcha widget', '<div class="frc-captcha" data-sitekey="00000000-0000-0000-0000-000000000000"><div class="frc-container"><svg aria-hidden="true"></svg><span class="frc-caption">Friendly Captcha</span></div><input type="hidden" name="frc-captcha-solution"></div>'],
    ['One.com Friendly Captcha wrapper', '<div id="frcFieldContainer"><div class="captcha_frcCaptchaStatusCtn__2Yovi"><svg aria-hidden="true"></svg>Friendly Captcha</div></div>'],
    ['reCAPTCHA widget', '<div class="g-recaptcha" data-sitekey="6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI"><div class="grecaptcha-logo"><iframe title="reCAPTCHA"></iframe></div><textarea id="g-recaptcha-response" name="g-recaptcha-response"></textarea></div>'],
    ['reCAPTCHA badge', '<div class="grecaptcha-badge" style="position:fixed;bottom:14px;right:14px;width:256px;height:60px"><div class="grecaptcha-logo"><iframe title="reCAPTCHA"></iframe></div></div>'],
    ['hCaptcha widget', '<div class="h-captcha" data-sitekey="10000000-ffff-ffff-ffff-000000000001"><iframe title="hCaptcha challenge"></iframe><textarea id="h-captcha-response" name="h-captcha-response"></textarea></div>'],
    ['Cloudflare Turnstile widget', '<div class="cf-turnstile" data-sitekey="0x4AAAAAAA"><input type="hidden" name="cf-turnstile-response"></div>'],
  ];

  for (const [label, widget] of widgets) {
    it(`removes the ${label} root and keeps fields and submit byte-identical`, async ({ serve, newPage }) => {
      const page = await newPage();
      try {
        await page.setContent(contactFormHtml(widget));
        const before = await keptFormHtml(page);
        const report = await applySourceCleanup(page, cleanupPolicy());
        expect(await page.locator(widgetRoots).count()).toBe(0);
        expect(await keptFormHtml(page)).toBe(before);
        expect(report.records.filter((record) => record.rule === 'captcha-widget')).toHaveLength(1);
        expect(report.failures).toEqual([]);
      } finally { await page.close(); }
    }, 20_000);
  }

  it('removes Wix CAPTCHA controls and keeps the authored form fields', async ({ newPage }) => {
    const page = await newPage();
    await page.setContent(contactFormHtml(`
  <div id="captcha" class="wixui-captcha">
    <div><textarea name="g-recaptcha-response" style="display: none"></textarea></div>
    <input type="checkbox" aria-hidden="true" tabindex="-1">
  </div>
  <label><input type="checkbox" name="consent" required> I agree</label>
  <textarea name="details" hidden></textarea>
  <input type="hidden" name="form-id" value="contact">
    `));
    const fields = page.locator('#contact > :not(#captcha)');
    const before = await fields.evaluateAll(nodes => nodes.map(node => node.outerHTML));

    const report = await applySourceCleanup(page, policy);

    expect(await page.locator('#captcha').count()).toBe(0);
    expect(await fields.evaluateAll(nodes => nodes.map(node => node.outerHTML))).toEqual(before);
    expect(report.records).toContainEqual(expect.objectContaining({
      rule: 'wix-captcha', category: 'provider-service', action: 'remove',
    }));
    expect(report.failures).toEqual([]);
  });

  it('removes Blogger hosted runtime elements with provider-service evidence, retaining content and other frames', async ({ serve, newPage }) => {
    const page = await newPage();
    try {
      await page.route('**/*', (route) => route.abort());
      await page.setContent(`<!doctype html><html><body>
        <section id="comments"><h4>Comments</h4>
          <iframe id="comment-frame" src="https://www.blogger.com/comment/frame/123?po=456"></iframe>
          <a id="comment-editor-src" href="https://www.blogger.com/comment/frame/123?po=456">Comment</a>
          <p>Lovely recipe</p><a class="comment-reply" target="_self" data-comment-id="7" href="#">Reply</a>
        </section>
        <iframe id="followers-frame" src="https://www.blogger.com/followers/frame/123#rpctoken=random"></iframe>
        <iframe id="youtube" src="https://www.youtube.com/embed/video"></iframe>
        <iframe id="other-blogger" src="https://www.blogger.com/other/frame/123"></iframe>
        <iframe id="other-host" src="https://example.com/comment/frame/123"></iframe>
      </body></html>`);
      const report = await applySourceCleanup(page, cleanupPolicy(bloggerAdapter.liberation?.cleanupRules));
      expect(await page.locator('#comment-frame,#comment-editor-src,#followers-frame,.comment-reply').count()).toBe(0);
      expect(report.records).toHaveLength(4);
      expect(report.records.every((record) => record.category === 'provider-service' && record.action === 'remove')).toBe(true);
      expect(await page.locator('#comments > h4').textContent()).toBe('Comments');
      expect(await page.locator('#comments > p').textContent()).toBe('Lovely recipe');
      expect(await page.locator('#youtube,#other-blogger,#other-host').count()).toBe(3);
      expect(report.failures).toEqual([]);
    } finally { await page.close(); }
  }, 20_000);

  it('leaves a page without captcha byte-identical', async ({ serve, newPage }) => {
    const page = await newPage();
    try {
      await page.setContent(contactFormHtml(''));
      const before = await page.evaluate(() => document.body.innerHTML);
      const report = await applySourceCleanup(page, cleanupPolicy());
      expect(await page.evaluate(() => document.body.innerHTML)).toBe(before);
      expect(report.removed).toBe(0);
      expect(report.failures).toEqual([]);
    } finally { await page.close(); }
  }, 20_000);
});

it('records an access gate removal even after the record cap is reached', async ({ newPage }) => {
  const page = await newPage();
  const credits = Array.from({ length: 220 }, (_, index) => `<div id="WIX_ADS" data-n="${index}">ad</div>`).join('');
  await page.setContent(`<body>${credits}<div data-testid="siteMembersDialogBlockingLayer"><input type="password"></div></body>`);
  const policy = cleanupPolicy(wixCapture.cleanupRules);
  await applySourceCleanup(page, policy);
  const report = await readSourceCleanup(page, policy);
  expect(report.truncated).toBe(true);
  expect(report.records.some((record) => record.rule === 'wix-members-gate')).toBe(true);
}, 30_000);
