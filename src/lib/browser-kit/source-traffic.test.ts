import { createServer, get, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createSourcePage, launchChromium } from './browser-kit.js';
import { allowLoopbackForTests, runWithSourceResolver, SsrfBlockedError } from '../source-address.js';
import { startSourceProxy } from './source-proxy.js';
import { getSourceResponse } from './source-traffic.js';
import { startStaticServer } from '../static-server.js';
import { expect, it, describe, beforeAll, afterAll } from 'vitest';
import { captureScreenshots } from '../screenshot/screenshotter.js';
import { sourceRequestContext } from '../source-request-governor.js';
import { downloadMedia } from '../media-fetch/media.js';
import { runWithTrustedOrigins } from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// One browser capture per behavior, approximately 15 seconds total on a warm machine.
// Valid uncompressed 1024² BMP: 3 MiB per image, no fixture generator needed.
const image = Buffer.alloc(54 + 1024 * 1024 * 3, 80);
image.write('BM');
image.writeUInt32LE(image.length, 2);
image.fill(0, 6, 54);
image.writeUInt32LE(54, 10);
image.writeUInt32LE(40, 14);
image.writeInt32LE(1024, 18);
image.writeInt32LE(1024, 22);
image.writeUInt16LE(1, 26);
image.writeUInt16LE(24, 28);
const video = readFileSync(new URL('./fixtures/source-traffic.webm', import.meta.url));
it.skipIf(skipBrowser)('captures all routes through a resetting origin and leaves healthy fan-out uncapped', async () => {
  const modes = process.env.SOURCE_TRAFFIC_HEALTHY === undefined ? [true, false] : [process.env.SOURCE_TRAFFIC_HEALTHY === '1'];
  for (const healthy of modes) {
    let active = 0;
    let peak = 0;
    let resets = 0;
    let navigationReset = false;
    let rangeRequests = 0;
    let imageBytes = 0;
    const server = createServer((req, res) => {
      if (req.url?.includes('liberation-absent-')) {res.writeHead(404); res.end(); return;}
      peak = Math.max(peak, ++active);
      res.once('close', () => active--);
      const resetNavigation = !navigationReset && req.url === '/page-2';
      if (!healthy && (active > 6 || resetNavigation)) {
        if (resetNavigation) navigationReset = true;
        resets++;
        req.socket.resetAndDestroy();
        return;
      }
      setTimeout(() => {
        if (req.url?.startsWith('/image')) {
          imageBytes += image.length;
          res.writeHead(200, { 'content-type': 'image/bmp', 'content-length': image.length });
          res.end(image);
        } else if (req.url === '/video.webm') {
          const start = Number(req.headers.range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
          if (req.headers.range) rangeRequests++;
          res.writeHead(req.headers.range ? 206 : 200, {
            'content-type': 'video/webm', 'accept-ranges': 'bytes',
            'content-length': video.length - start,
            ...(req.headers.range ? { 'content-range': `bytes ${start}-${video.length - 1}/${video.length}` } : {}),
          });
          res.end(video.subarray(start));
        } else if (req.url?.startsWith('/asset')) {
          res.writeHead(200, { 'content-type': 'text/css' });
          res.end('h1 { color: rgb(0, 70, 0) }');
        } else {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<!doctype html><title>Local fixture</title>${Array.from({ length: 12 }, (_, i) => `<link rel="stylesheet" href="/asset-${i}.css">`).join('')}<h1>Local fixture</h1><p>Portable content</p>${healthy ? '<img src="/image-1.bmp" width="40" height="40"><img src="/image-2.bmp" width="40" height="40"><video preload="auto" src="/video.webm" width="160" height="90"></video>' : ''}`);
        }
      }, 40);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    mkdirSync('.tmp-test', { recursive: true });
    const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test', 'source-traffic-'));
    const governors = new SourceRequestGovernors();
    const started = Date.now();
    const loadedStyles: number[] = [];
    try {
      const result = await runWithTrustedOrigins([origin], () => captureScreenshots({
        urls: Array.from({ length: 3 }, (_, i) => `${origin}/page-${i}`),
        outputDir, governors, force: true, settleMs: 0, learnFluid: false,
        deviceMode: 'dual', concurrency: 3,
        viewports: [{ id: 'desktop', width: 1440, height: 900 }],
        observeSource: async page => {
          expect(await page.locator('h1').textContent()).toContain('Local fixture');
          loadedStyles.push(await page.evaluate(() => [...document.styleSheets].filter(sheet => { try { return sheet.cssRules.length > 0; } catch { return false; } }).length));
        },
      }));
      process.stderr.write(JSON.stringify({ peakRssKiB: process.resourceUsage().maxRSS, rangeRequests, imageBytes, healthy, wallMs: Date.now() - started, captured: result.captured, failed: result.failed, resets, peak, loadedStyles, throttles: governors.forOrigin(origin).throttleEvents }) + '\n');
      expect(result).toMatchObject({ captured: 3, failed: 0 });
      expect(loadedStyles).toEqual([12, 12, 12]);
      if (healthy) {
        expect(imageBytes).toBeGreaterThanOrEqual(6 * 1024 * 1024);
        expect(rangeRequests).toBeGreaterThan(0);
        expect(resets).toBe(0);
        expect(peak).toBeGreaterThan(6);
        expect(governors.forOrigin(origin).throttleEvents).toBe(0);
      } else {
        expect(resets).toBeGreaterThan(0);
        expect(governors.forOrigin(origin).throttleEvents).toBeGreaterThan(0);
      }
    } finally {
      rmSync(outputDir, { recursive: true, force: true });
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}, 90_000);

// Roughly 10 seconds: one small capture, with the existing local server pattern.
it.skipIf(skipBrowser)('accounts for a reflow capture and reuses document and original requests', async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.url?.includes('liberation-absent-')) {res.writeHead(404); res.end(); return;}
    res.setHeader('content-type', req.url === '/original.bmp' ? 'image/bmp' : 'text/html');
    res.end(req.url === '/original.bmp' ? image : '<!doctype html><title>Fixture</title><h1>Reflow fixture</h1><p>Same document at every width.</p>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  mkdirSync('.tmp-test', { recursive: true });
  const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test', 'request-counts-'));
  const governors = new SourceRequestGovernors();
  try {
    await sourceRequestContext.run(governors, () => runWithTrustedOrigins([origin], async () => {
      const result = await captureScreenshots({
        urls: [`${origin}/`, `${origin}/second`], outputDir, governors,
        force: true, settleMs: 0, learnFluid: false, deviceMode: 'auto', concurrency: 1,
      });
      expect(result).toMatchObject({ captured: 2, failed: 0 });
      const names = new Map<string, number>();
      const results = await Promise.all([1, 2].map(() => downloadMedia(`${origin}/original.bmp`, join(outputDir, 'media'), names, undefined, { preserveOriginal: true })));
      expect(results[0].localPath).toBeTruthy();
      expect(results[1].localPath).toBeTruthy();
    }));
    const stats = governors.forOrigin(origin).stats();
    process.stderr.write(`fixture counts ${JSON.stringify({requests, stats})}\n`);
    expect(stats.requests).toBe(requests);
    expect(stats.requestCounts).toEqual({ document: 2, 'device-check': 4, 'asset-original': 1, subresource: 0, 'refusal-probe': 0, retry: 0 });
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 60_000);

async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

it.skipIf(skipBrowser)('reuses cached images on a second document load', async () => {
  let images = 0;
  const site = createServer((req, res) => {
    if (req.url?.startsWith('/image/')) {
      images++;
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    } else {
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      res.end(Array.from({ length: 16 }, (_, index) => `<img src="/image/${index}">`).join(''));
    }
  });
  const origin = await listen(site);
  try {
    const browser = await launchChromium();
    try {
      const page = await createSourcePage(browser, {});
      await page.goto(`${origin}/first`);
      expect(images).toBe(16);
      await page.goto(`${origin}/second`);
      expect(images).toBe(16);
    } finally { await browser.close(); }
  } finally { await close(site); }
}, 15_000);

it('requires the browser credentials on the loopback proxy', async () => {
  const proxy = await startSourceProxy();
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(proxy.proxy.server, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    expect(status).toBe(407);
  } finally { proxy.close(); }
});

describe.skipIf(skipBrowser)('source address policy', () => {
beforeAll(() => allowLoopbackForTests(false));
afterAll(() => allowLoopbackForTests(true));

it('checks the address used by fetches, frames, redirects and WebSockets', async () => {
  let hits = 0;
  const local = createServer((_req, res) => { hits++; res.end('local'); });
  local.on('upgrade', (_req, socket) => { hits++; socket.destroy(); });
  await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve));
  const { port } = local.address() as { port: number };
  const urlFor = (kind: string) => `http://${kind}.localtest.me:${port}/`;
  const kinds = ['fetch', 'frame', 'redirect', 'socket'];
  const site = createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: urlFor('redirect') }).end();
    else res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Fixture</title>');
  });
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const lookedUp: string[] = [];
  const resolve = async (host: string) => {
    const address = lookedUp.includes(host) ? '127.0.0.1' : '172.32.0.1';
    lookedUp.push(host);
    return [{ address, family: 4 }];
  };
  try {
    // Each fixture name has already returned one address before the browser connects.
    for (const kind of kinds) await resolve(new URL(urlFor(kind)).hostname);
    const browser = await runWithTrustedOrigins([origin], () => runWithSourceResolver(resolve, () => launchChromium()));
    try {
      const page = await browser.newPage();
      expect((await page.goto(origin))?.ok()).toBe(true);
      expect(await page.evaluate(url => fetch(url).then(() => 'response', () => 'refused'), urlFor('fetch'))).toBe('refused');
      const appendFrame = (url: string) => page.evaluate(src => {
        const frame = document.createElement('iframe');
        frame.src = src;
        document.body.append(frame);
      }, url);
      for (const [url, finalUrl] of [[urlFor('frame'), urlFor('frame')], [`${origin}/redirect`, urlFor('redirect')]]) {
        const response = page.waitForResponse(item => item.url() === finalUrl, { timeout: 5_000 });
        await appendFrame(url);
        expect((await response).status()).toBe(403);
      }
      const socketUrl = urlFor('socket').replace('http:', 'ws:');
      expect(await page.evaluate(url => new Promise(resolve => {
        const socket = new WebSocket(url);
        socket.onerror = () => resolve('refused');
        socket.onopen = () => { socket.close(); resolve('opened'); };
      }), socketUrl)).toBe('refused');
      expect(lookedUp.slice(4).sort()).toEqual(kinds.map(kind => new URL(urlFor(kind)).hostname).sort());
      expect(hits).toBe(0);
      const untrusted = `http://127.0.0.1:${port}/`;
      const [refusal] = await Promise.all([
        page.waitForResponse(response => response.url() === untrusted, { timeout: 5_000 }),
        page.goto(untrusted, { timeout: 5_000 }).catch(() => undefined),
      ]);
      expect(refusal.status()).toBe(403);
      expect(hits).toBe(0);
      const sourcePage = await createSourcePage(browser, {});
      await expect(sourcePage.goto(untrusted, { timeout: 5_000 })).rejects.toBeInstanceOf(SsrfBlockedError);
    } finally { await browser.close(); }
  } finally {
    for (const server of [site, local]) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}, 20_000);

it('checks direct Playwright responses before returning document content', async () => {
  const site = createServer((_req, res) => res.end('local document'));
  const origin = await listen(site);
  mkdirSync('.tmp-test', { recursive: true });
  const root = mkdtempSync(join('.tmp-test', 'address-preview-'));
  writeFileSync(join(root, 'index.html'), '<h1>Served copy</h1>');
  try {
    const browser = await chromium.launch();
    try {
      const page = await createSourcePage(browser, {});
      await expect(getSourceResponse(page.context(), origin)).rejects.toBeInstanceOf(SsrfBlockedError);
      const response = await runWithTrustedOrigins([origin], () => getSourceResponse(page.context(), origin));
      expect(await response.text()).toBe('local document');
      await response.dispose();
      await expect(page.goto(origin, { timeout: 5_000 })).rejects.toBeInstanceOf(SsrfBlockedError);
      await expect(page.goto(origin, { timeout: 5_000 })).rejects.toBeInstanceOf(SsrfBlockedError);
    } finally { await browser.close(); }

    const preview = await startStaticServer(root);
    try {
      const capture = await launchChromium();
      try {
        const page = await createSourcePage(capture, {});
        expect((await page.goto(preview.url, { timeout: 5_000 }))?.ok()).toBe(true);
        expect(await page.content()).toContain('Served copy');
      } finally { await capture.close(); }
    } finally { await preview.close(); }
  } finally {
    rmSync(root, { recursive: true, force: true });
    await close(site);
  }
}, 20_000);
});
