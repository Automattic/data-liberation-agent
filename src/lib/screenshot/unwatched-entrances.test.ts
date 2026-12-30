import { describe, expect } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';

/** The device check loads the page, then the capture does. */
const HEALTHY_LOADS = 2;

const ENTRANCE = 'data-blocks-engine-capture-viewport-entrance=';

const page = (script: string) => `<!doctype html><html><head><style>
  @keyframes rise { from { opacity: 0 } to { opacity: 1 } }
  #card:not([data-entered]) { animation: rise 50ms linear backwards paused }
</style></head><body>
  <h1>Heading</h1><div style="height:1500px">tall content</div>
  <div id="card" style="height:200px">Card</div>
  ${script}
</body></html>`;

// The source's own runtime: starts the held entrance once it is in view.
const RUNTIME = `addEventListener('load', function () {
  new IntersectionObserver(function (entries, observer) {
    entries.forEach(function (entry) {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      entry.target.getAnimations().forEach(function (animation) {
        animation.play();
        animation.finished.then(function () { entry.target.setAttribute('data-entered', ''); });
      });
    });
  }, { threshold: [0.15] }).observe(document.getElementById('card'));
});`;

describe('captureScreenshots: entrances whose runtime never started', () => {
  it('loads the page again when its entrance script failed once', async () => {
    let scripts = 0;
    const { failures, html } = await capture(page('<script src="/runtime.js"></script>'), () => (++scripts <= HEALTHY_LOADS ? '' : RUNTIME));
    expect(scripts).toBe(HEALTHY_LOADS + 1);
    expect(failures).toEqual([]);
    expect(html).toContain(ENTRANCE);
  }, 120_000);

  it('captures a page that holds an animation paused on every load', async () => {
    const { failures, html, diagnostics } = await capture(page(''), () => '');
    expect(failures).toEqual([]);
    expect(html).toContain('Card');
    expect(diagnostics).toContain('viewport_entrances_unwatched');
  }, 120_000);

  it('does not load a page again when its entrance plays', async () => {
    let scripts = 0;
    const { failures, html } = await capture(page('<script src="/runtime.js"></script>'), () => { scripts++; return RUNTIME; });
    expect(scripts).toBe(HEALTHY_LOADS);
    expect(failures).toEqual([]);
    expect(html).toContain(ENTRANCE);
  }, 120_000);
});

async function capture(html: string, runtime: () => string): Promise<{ failures: unknown[]; html: string; diagnostics: string }> {
  const root = join(process.cwd(), '.tmp-test');
  mkdirSync(root, { recursive: true });
  const outputDir = mkdtempSync(join(root, 'unwatched-'));
  const server = createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return; }
    if (req.url === '/runtime.js') { res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }); res.end(runtime()); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    await captureScreenshots({ urls: [url], outputDir, settleMs: 0, viewports: [{ id: 'desktop', width: 1440, height: 900 }] });
    const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
    const documents = join(outputDir, 'html');
    return {
      failures: JSON.parse(read(join(outputDir, 'screenshots', 'failures.json')) || '[]') as unknown[],
      html: existsSync(documents) ? readdirSync(documents).map((name) => readFileSync(join(documents, name), 'utf8')).join('') : '',
      diagnostics: read(join(outputDir, 'screenshots', 'manifest.json')),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(outputDir, { recursive: true, force: true });
  }
}
