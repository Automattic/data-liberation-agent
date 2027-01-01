import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { createSecureServer } from 'node:http2';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchChromium } from './browser-kit.js';
import { createSourceContext } from './source-identity.js';
import { fetchSourceRoute, getSourceResponse } from './source-traffic.js';
import { allowLoopbackForTests, isTrustedSourceOrigin, SsrfBlockedError } from '../source-address.js';
import { checkFidelity } from '../fidelity/check.js';
import { createReferenceCollector } from '../fidelity/reference.js';
import { startStaticServer } from '../static-server.js';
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
      const result = await captureScreenshots({
        urls: Array.from({ length: 3 }, (_, i) => `${origin}/page-${i}`),
        outputDir, governors, force: true, settleMs: 0, learnFluid: false,
        deviceMode: 'dual', concurrency: 3,
        viewports: [{ id: 'desktop', width: 1440, height: 900 }],
        observeSource: async page => {
          expect(await page.locator('h1').textContent()).toContain('Local fixture');
          loadedStyles.push(await page.evaluate(() => [...document.styleSheets].filter(sheet => { try { return sheet.cssRules.length > 0; } catch { return false; } }).length));
        },
      });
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

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

describe.skipIf(skipBrowser)('source connection addresses', () => {
  let browser: Awaited<ReturnType<typeof chromium.launch>>;
  let source: Server;
  let local: Server;
  let origin: string;
  let destination: string;
  const hits: string[] = [];
  let connections = 0;
  const comparisonHtml = '<!doctype html><title>Local candidate</title><main><h1>Local candidate</h1><p>Content for fidelity comparison.</p></main>';

  beforeAll(async () => {
    allowLoopbackForTests(false);
    local = createServer((req, res) => {
      hits.push(req.url!);
      res.writeHead(req.url?.startsWith('/throttle-') ? 429 : 200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' }).end('<h1>Local document</h1>');
    });
    local.on('connection', () => connections++);
    local.on('upgrade', (req, socket) => { hits.push(req.url!); socket.destroy(); });
    destination = `http://local.localtest.me:${await listen(local)}`;
    source = createServer((req, res) => {
      if (req.url === '/comparison') res.writeHead(200, { 'content-type': 'text/html' }).end(comparisonHtml);
      else if (req.url === '/redirect') res.writeHead(302, { location: `${destination}/redirected` }).end();
      else if (req.url === '/asset.js') res.writeHead(200, { 'content-type': 'text/javascript' }).end('document.title = "Own script loaded"');
      else if (req.url === '/worker.js') res.writeHead(200, { 'content-type': 'text/javascript' }).end('onmessage = async ({data}) => { await fetch(data).catch(() => {}); postMessage("done"); };');
      else if (req.url === '/shared.js') res.writeHead(200, { 'content-type': 'text/javascript' }).end('onconnect = ({ports: [port]}) => { port.onmessage = async ({data}) => { await fetch(data).catch(() => {}); port.postMessage("done"); }; };');
      else if (req.url === '/sw.js') res.writeHead(200, { 'content-type': 'text/javascript' }).end('onmessage = event => event.waitUntil(fetch(event.data).catch(() => {}).then(() => event.ports[0].postMessage("done")));');
      else res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Fixture</title><script src="/asset.js"></script>');
    });
    source.on('upgrade', (req, socket) => {
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.once('data', () => socket.end());
    });
    const port = await listen(source);
    origin = `http://127.0.0.1:${port}`;
    browser = await runWithTrustedOrigins([origin], () => launchChromium({ args: ['--disable-features=LocalNetworkAccessChecks'] }));
  });

  afterAll(async () => {
    try {
      await browser?.close();
      await Promise.all([close(source), close(local)]);
    } finally { allowLoopbackForTests(true); }
  });

  it('blocks page traffic before connecting, without depending on request interception', async () => {
    // Use a raw context to cover browser paths that Playwright routing does not see.
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(origin);
      expect(await page.title()).toBe('Own script loaded');
      await page.evaluate(() => new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(`ws://${location.host}/own-socket`);
        socket.onopen = () => { socket.close(); resolve(); };
        socket.onerror = () => reject(new Error('Own WebSocket failed to open'));
      }));
      const literal = new URL(destination);
      literal.hostname = '127.0.0.1';
      const from = connections;
      await page.evaluate(async ({ named, loopback }) => {
        const load = (element: HTMLElement) => new Promise<void>(resolve => {
          element.onload = element.onerror = () => resolve();
          document.body.append(element);
        });
        const image = new Image();
        const imageDone = load(image);
        image.src = `${loopback}/image`;
        const frame = document.createElement('iframe');
        frame.src = `${named}/iframe`;
        const script = document.createElement('script');
        script.src = `${named}/script`;
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = `${named}/stylesheet`;
        const worker = new Worker('/worker.js');
        const workerDone = new Promise(resolve => { worker.onmessage = resolve; });
        worker.postMessage(`${named}/worker-fetch`);
        const shared = new SharedWorker('/shared.js');
        const sharedDone = new Promise(resolve => { shared.port.onmessage = resolve; });
        shared.port.postMessage(`${named}/shared-worker-fetch`);
        const service = await navigator.serviceWorker.register('/sw.js');
        await Promise.race([
          navigator.serviceWorker.ready,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Service worker did not activate')), 3_000)),
        ]);
        const channel = new MessageChannel();
        const serviceDone = new Promise(resolve => { channel.port1.onmessage = resolve; });
        service.active!.postMessage(`${named}/service-worker-fetch`, [channel.port2]);
        const socket = new WebSocket(`${loopback.replace('http:', 'ws:')}/socket`);
        const socketDone = new Promise<void>(resolve => {
          socket.onerror = () => resolve();
          socket.onopen = () => { socket.close(); resolve(); };
        });
        const xhrDone = new Promise<void>(resolve => {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', `${named}/xhr`);
          xhr.onloadend = () => resolve();
          xhr.send();
        });
        const events = new EventSource(`${named}/events`);
        const eventsDone = new Promise<void>(resolve => {
          events.onopen = events.onerror = () => { events.close(); resolve(); };
        });
        navigator.sendBeacon(`${named}/beacon`, 'fixture');
        await Promise.all(Object.entries({
          image: imageDone, iframe: load(frame), script: load(script), css: load(css),
          socketDone, workerDone, sharedDone, serviceDone, xhrDone, eventsDone,
          fetch: fetch(`${named}/fetch`, { mode: 'no-cors' }).catch(() => {}),
          redirect: fetch('/redirect').catch(() => {}),
        }).map(([kind, result]) => Promise.race([
          result,
          new Promise((_, reject) => setTimeout(() => reject(new Error(`${kind} did not finish`)), 4_000)),
        ])));
        worker.terminate();
        shared.port.close();
        channel.port1.close();
      }, { named: destination, loopback: literal.origin });
      const popup = context.waitForEvent('page', { timeout: 3_000 });
      await page.evaluate(url => { window.open(url); }, `${destination}/popup`);
      await (await popup).waitForLoadState('load', { timeout: 3_000 });
      // Server redirect, script location and direct navigation all fail closed.
      for (const url of [`${destination}/direct`, `${origin}/redirect`, `${new URL(origin).protocol}//${new URL(origin).hostname}:${new URL(destination).port}/other-port`]) {
        await expect(page.goto(url, { timeout: 5_000 })).rejects.toThrow(/net::ERR_/);
      }
      const formPage = await context.newPage();
      await formPage.goto(origin);
      const formFailed = formPage.waitForEvent('requestfailed', { predicate: request => request.url().endsWith('/form'), timeout: 3_000 });
      await formPage.evaluate(url => {
        const form = document.createElement('form');
        form.action = url;
        form.method = 'POST';
        document.body.append(form);
        form.submit();
      }, `${destination}/form`);
      await formFailed;
      const scripted = await context.newPage();
      await scripted.goto(origin);
      const failed = scripted.waitForEvent('requestfailed', { predicate: request => request.url().endsWith('/location'), timeout: 3_000 });
      await scripted.evaluate(url => { location.href = url; }, `${destination}/location`);
      await failed;
      expect(hits).toEqual([]);
      expect(connections).toBe(from);
    } finally { await context.close(); }
  });

  it('compares a caller-supplied loopback candidate without granting access to another port', async () => {
    mkdirSync('.tmp-test', { recursive: true });
    const directory = mkdtempSync(join('.tmp-test', 'loopback-candidate-'));
    const blocked = new URL(destination);
    blocked.hostname = '127.0.0.1';
    const witness = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/javascript' }).end('window.outerOriginLoaded = true;'));
    const witnessOrigin = `http://127.0.0.1:${await listen(witness)}`;
    const candidateHits: string[] = [];
    const candidate = createServer((req, res) => {
      candidateHits.push(req.url!);
      res.writeHead(200, { 'content-type': 'text/html' }).end(`${comparisonHtml}
        <script src="${witnessOrigin}/witness.js"></script><script>
          fetch(${JSON.stringify(`${blocked.origin}/candidate-fetch`)}, { mode: 'no-cors' })
            .then(() => 'allowed', () => 'blocked')
            .then(result => fetch('/probe-' + result + '-' + Boolean(window.outerOriginLoaded)));
        </script>`);
    });
    const candidateUrl = `http://127.0.0.1:${await listen(candidate)}`;
    const baselineUrl = `${origin}/comparison`;
    const before = connections;
    try {
      mkdirSync(join(directory, 'website'));
      writeFileSync(join(directory, 'website', 'index.html'), comparisonHtml);
      const receipt = join(directory, 'capture-receipt.json');
      writeFileSync(receipt, JSON.stringify({ source: { url: baselineUrl }, websiteRoot: 'website', routes: [{ url: baselineUrl, path: 'website/index.html' }] }));
      const collector = createReferenceCollector(directory, baselineUrl, [baselineUrl]);
      const page = await browser.newPage();
      try {
        await collector.observe(page, baselineUrl, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [1440] });
      } finally { await page.close(); }
      collector.finalize(receipt);

      const report = await runWithTrustedOrigins([witnessOrigin], () => checkFidelity({
        directory, candidateUrl, widths: [1440], settleMs: 0,
        log: () => expect(isTrustedSourceOrigin(new URL(candidateUrl))).toBe(false),
      }));
      expect(report.scores, JSON.stringify(report.pending)).toHaveLength(1);
      expect(report.status).not.toBe('unproven');
      expect(candidateHits).toContain('/probe-blocked-true');

      candidateHits.length = 0;
      const drift = await runWithTrustedOrigins([origin, witnessOrigin], () => checkFidelity({
        directory, candidateUrl, stage: 'drift', widths: [390], settleMs: 0,
      }));
      expect(drift.scores).toHaveLength(1);
      expect(candidateHits).toContain('/probe-blocked-true');
      expect(connections).toBe(before);
    } finally {
      await Promise.all([close(candidate), close(witness)]);
      rmSync(directory, { recursive: true, force: true });
    }
  }, 45_000);

  it('leaves TLS validation and HTTP/2 negotiation to Chromium', async () => {
    mkdirSync('.tmp-test', { recursive: true });
    const dir = mkdtempSync(join('.tmp-test', 'source-proxy-tls-'));
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'key.pem', '-out', 'cert.pem', '-subj', '/CN=127.0.0.1', '-days', '2'], { cwd: dir, stdio: 'pipe' });
      const tls = createSecureServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) });
      let tlsConnections = 0;
      tls.on('connection', () => tlsConnections++);
      tls.on('request', (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end('<title>Tunneled HTTP/2</title>');
      });
      await new Promise<void>(resolve => tls.listen(0, '127.0.0.1', resolve));
      const secure = `https://127.0.0.1:${(tls.address() as { port: number }).port}`;
      try {
        const blocked = await createSourceContext(browser, { ignoreHTTPSErrors: true });
        try {
          await expect((await blocked.newPage()).goto(secure)).rejects.toThrow(/net::ERR_/);
        } finally { await blocked.close(); }
        expect(tlsConnections).toBe(0);
        await runWithTrustedOrigins([secure], async () => {
          const strict = await createSourceContext(browser);
          const permissive = await createSourceContext(browser, { ignoreHTTPSErrors: true });
          try {
            await expect(getSourceResponse(strict, secure.replace('https:', 'http:'))).rejects.toBeInstanceOf(SsrfBlockedError);
            expect(tlsConnections).toBe(0);
            await expect((await strict.newPage()).goto(secure)).rejects.toThrow(/net::ERR_CERT_/);
            const page = await permissive.newPage();
            await page.goto(secure);
            expect(await page.title()).toBe('Tunneled HTTP/2');
          } finally { await Promise.all([strict.close(), permissive.close()]); }
        });
      } finally { await new Promise<void>(resolve => tls.close(() => resolve())); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses local Playwright responses before handing them to readers', async () => {
    const governors = new SourceRequestGovernors({ fallbackRetryAfterMs: 0 });
    const context = await createSourceContext(browser, {}, { governors, sourceUrl: destination });
    const from = hits.length;
    try {
      await expect(getSourceResponse(context, `${destination}/throttle-request`)).rejects.toBeInstanceOf(SsrfBlockedError);
      const page = await context.newPage();
      await page.route(`${destination}/throttle-route`, async route => {
        try {
          await expect(fetchSourceRoute(route)).rejects.toBeInstanceOf(SsrfBlockedError);
        } finally { await route.abort(); }
      });
      await expect(page.goto(`${destination}/throttle-route`, { timeout: 5_000 })).rejects.toThrow(/net::ERR_/);
      await expect(page.goto(`${destination}/throttle-document`, { timeout: 5_000 })).rejects.toThrow(/net::ERR_/);
      expect(hits.slice(from)).toEqual([]);
      const stats = governors.forOrigin(destination).stats();
      expect(stats.throttleEvents).toBe(0);
      expect(stats.requestCounts).toMatchObject({ retry: 0, 'refusal-probe': 0 });
    } finally { await context.close(); }
  });

  it('loads trusted local origins and copies served by this process', async () => {
    mkdirSync('.tmp-test', { recursive: true });
    const root = mkdtempSync(join('.tmp-test', 'address-preview-'));
    writeFileSync(join(root, 'index.html'), '<h1>Served copy</h1>');
    const preview = await startStaticServer(root);
    try {
      await runWithTrustedOrigins([destination], async () => {
        const context = await createSourceContext(browser);
        try {
          const page = await context.newPage();
          await page.goto(destination);
          expect(await page.locator('h1').textContent()).toBe('Local document');
          const response = await getSourceResponse(context, destination);
          expect(await response.text()).toContain('Local document');
          await response.dispose();
          await page.goto(preview.url);
          expect(await page.locator('h1').textContent()).toBe('Served copy');
        } finally { await context.close(); }
      });
    } finally {
      await preview.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
