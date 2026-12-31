import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { captureScreenshots } from './screenshotter.js';
import type { Viewport } from './types.js';

// A page whose own script takes over the main thread once it is scrolled: the
// renderer never answers another evaluate, and never crashes either.
const SPIN_ON_SCROLL = `<!doctype html><html><body>
  <h1>Heading</h1>
  <div style="height:4000px">tall content</div>
  <script>
    addEventListener('scroll', function () { for (;;) {} }, { once: true });
  </script>
</body></html>`;

// A page that keeps changing until the settle wait is under way, then takes
// over its main thread before the settled document is read.
const SPIN_WHILE_SETTLING = `<!doctype html><html><body>
  <h1>Heading</h1>
  <p id="status">loading</p>
  <script>
    addEventListener('load', function () {
      var ticks = 0;
      var timer = setInterval(function () {
        document.getElementById('status').textContent = 'tick ' + ++ticks;
        if (ticks < 20) return;
        clearInterval(timer);
        for (;;) {}
      }, 100);
    });
  </script>
</body></html>`;

const HEALTHY = '<!doctype html><html><body><h1>Healthy</h1></body></html>';

describe('captureScreenshots — page whose script never yields (real Chromium)', () => {
  it.skipIf(process.env.SKIP_BROWSER_TESTS)('records a bounded, accurate failure instead of hanging', async () => {
    await expectStoppedResponding(SPIN_ON_SCROLL, /stopped responding while settling \(overlay dismissal \/ lazy load\)/);
  }, 200_000);

  it.skipIf(process.env.SKIP_BROWSER_TESTS)('fails fast when the page stops answering before the settled document is read', async () => {
    await expectStoppedResponding(SPIN_WHILE_SETTLING, /stopped responding while settling \(source cleanup \/ access gate\)/, [{ id: 'desktop', width: 1440, height: 900 }]);
  }, 200_000);

  it.skipIf(process.env.SKIP_BROWSER_TESTS)('captures a page that stalls once and answers on a second load', async () => {
    let stalled = false;
    const { failures, html } = await capture(
      () => (stalled ? HEALTHY : SPIN_WHILE_SETTLING.replace('for (;;) {}', "var x = new XMLHttpRequest(); x.open('GET', '/stalled', false); x.send(); for (;;) {}")),
      [{ id: 'desktop', width: 1440, height: 900 }],
      () => { stalled = true; },
    );
    expect(stalled).toBe(true);
    expect(failures).toEqual([]);
    expect(html).toContain('Healthy');
  }, 200_000);
});

async function expectStoppedResponding(html: string, reason: RegExp, viewports: Viewport[] = [{ id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 390, height: 844 }]): Promise<void> {
  const started = Date.now();
  const { failures } = await capture(() => html, viewports);
  expect(Date.now() - started).toBeLessThan(150_000);
  expect(failures.map((f) => f.viewport).sort()).toEqual(viewports.map((v) => v.id));
  for (const f of failures) {
    expect(f.stage).toBe('evaluate');
    expect(f.error).toMatch(reason);
  }
}

async function capture(page: () => string, viewports: Viewport[], onStall = () => {}): Promise<{ failures: { viewport: string; stage: string; error: string }[]; html: string }> {
  const root = join(process.cwd(), '.tmp-test');
  mkdirSync(root, { recursive: true });
  const outputDir = mkdtempSync(join(root, 'unresponsive-'));
  const server = createServer((req, res) => {
    if (req.url === '/stalled') onStall();
    if (req.url !== '/') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(page());
  });
  await new Promise<void>((r) => server.listen(0, r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    await captureScreenshots({ urls: [url], outputDir, settleMs: 0, evaluateTimeoutMs: 100, viewports });
    const failures = join(outputDir, 'screenshots', 'failures.json');
    const html = join(outputDir, 'html');
    return {
      failures: existsSync(failures) ? JSON.parse(readFileSync(failures, 'utf8')) : [],
      html: existsSync(html) ? readdirSync(html).map((name) => readFileSync(join(html, name), 'utf8')).join('') : '',
    };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(outputDir, { recursive: true, force: true });
  }
}
