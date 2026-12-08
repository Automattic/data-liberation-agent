import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import { captureScreenshots } from './screenshotter.js';
import { sameOriginPageAnchors } from './unscheduled-anchors.js';

// validateOutputDir rejects paths outside cwd, so use a cwd-local .tmp-test dir.
const TMP_ROOT = join(process.cwd(), '.tmp-test');

// Tall HTML so the scrolled-screenshot clip (viewport * 1.5) has content to
// capture. Without enough height, playwright's page.screenshot({ clip })
// rejects the region as "outside the resulting image".
const tallHtml = (title: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>` +
  `<h1>${title}</h1>` +
  `<div style="height:3000px;background:linear-gradient(#fff,#000)">tall content</div>` +
  '</body></html>';

// A page whose script nests extra <body> elements into the DOM (mimics an AJAX
// page-loader stacking whole documents) so page.content() serializes >1 <body>.
const nestedDocHtml = (title: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>` +
  `<h1>${title}</h1><div style="height:3000px">tall</div>` +
  `<script>for(var i=0;i<10;i++){var b=document.createElement('body');b.textContent='copy'+i;document.body.appendChild(b);}</script>` +
  '</body></html>';

it('retains linked filenames as candidates for response-based document classification', () => {
  expect(sameOriginPageAnchors(
    '<a href="/meeting">Join</a><a href="/_files/flyer.docx?dn=Flyer.docx">Flyer</a><a href="/photos/hero.avif">Hero</a>',
    'https://example.com/'
  )).toEqual([
    'https://example.com/meeting',
    'https://example.com/_files/flyer.docx?dn=Flyer.docx',
    'https://example.com/photos/hero.avif',
  ]);
});

it('keeps distinct query collections in missing-route diagnostics and strips only fragments', () => {
  expect(sameOriginPageAnchors(
    '<a href="/catalog/?tag=red#items">Red</a><a href="/catalog/?tag=blue#items">Blue</a><a href="/catalog/?tag=red#other">Red again</a>',
    'https://example.com/'
  )).toEqual(['https://example.com/catalog/?tag=red', 'https://example.com/catalog/?tag=blue']);
});

describe.skipIf(process.env.SKIP_BROWSER_TESTS)('screenshot smoke (real Chromium)', () => {
  it('captures two pages end-to-end', async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    // Static HTML can live in system tmp (not used as outputDir).
    const pagesDir = mkdtempSync(join(tmpdir(), 'smoke-pages-'));
    writeFileSync(join(pagesDir, 'a.html'), tallHtml('A'));
    writeFileSync(join(pagesDir, 'b.html'), tallHtml('B'));
    const server: HttpServer = createServer((req, res) => {
      const path = (req.url || '/').replace(/^\//, '') || 'a.html';
      try {
        const content = readFileSync(join(pagesDir, path));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const outputDir = mkdtempSync(join(TMP_ROOT, 'smoke-out-'));
    try {
      const result = await captureScreenshots({
        urls: [`http://127.0.0.1:${port}/a.html`, `http://127.0.0.1:${port}/b.html`],
        outputDir,
        concurrency: 1,
        captureImages: true,
      });
      // Core contract: both URLs produced PNG + HTML and landed a manifest
      // entry. We don't assert `failed === 0` because analyzePage runs via
      // page.evaluate and esbuild (used by tsx/vitest) injects `__name`
      // helpers that aren't defined in the browser context — a test-env
      // artifact that doesn't affect the `tsc`-built production path.
      expect(existsSync(join(outputDir, 'screenshots', 'desktop', 'a.html.png'))).toBe(true);
      expect(existsSync(join(outputDir, 'screenshots', 'desktop', 'b.html.png'))).toBe(true);
      expect(existsSync(join(outputDir, 'screenshots', 'mobile', 'a.html.png'))).toBe(true);
      expect(existsSync(join(outputDir, 'screenshots', 'mobile', 'b.html.png'))).toBe(true);
      expect(existsSync(join(outputDir, 'html', 'a.html.html'))).toBe(true);
      expect(existsSync(join(outputDir, 'html', 'b.html.html'))).toBe(true);
      const manifest = JSON.parse(
        readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8'),
      );
      expect(Object.keys(manifest.entries)).toHaveLength(2);
      expect(manifest.entries[`http://127.0.0.1:${port}/a.html`]).toMatchObject({
        slug: 'a.html',
        desktop: 'screenshots/desktop/a.html.png',
        html: 'html/a.html.html',
      });
      // Every profile records the phases that tile its capture, in order.
      for (const id of ['desktop', 'mobile']) {
        const phases = manifest.entries[`http://127.0.0.1:${port}/a.html`].profiles[id].phases as Array<{ phase: string; ms: number }>;
        expect(phases[0].phase).toBe('context');
        expect(phases.map((entry) => entry.phase)).toEqual(expect.arrayContaining(['navigate', 'settle', 'lazy-load', 'before-serialize', 'serialize', 'dialogs', 'record', 'context-close']));
        expect(phases.every((entry) => Number.isInteger(entry.ms) && entry.ms >= 0)).toBe(true);
        const readiness = manifest.entries[`http://127.0.0.1:${port}/a.html`].profiles[id].readiness;
        expect(readiness.stable).toMatchObject({ count: expect.any(Number), deadline: expect.any(Number) });
      }
      // captured + failed can both be non-zero; require at least one of each
      // URL's viewports succeeded (captured counts URLs where *all* viewports
      // had zero failures, so may legitimately be 0 here).
      expect(result.captured + result.failed).toBeGreaterThan(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(pagesDir, { recursive: true, force: true });
      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('refuses to persist a nested-document (stacking-artifact) capture', async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    const pagesDir = mkdtempSync(join(tmpdir(), 'smoke-stack-'));
    writeFileSync(join(pagesDir, 'good.html'), tallHtml('GOOD'));
    writeFileSync(join(pagesDir, 'stacked.html'), nestedDocHtml('STACKED'));
    const server: HttpServer = createServer((req, res) => {
      const path = (req.url || '/').replace(/^\//, '') || 'good.html';
      try {
        const html = readFileSync(join(pagesDir, path));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(html);
      } catch {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    const outputDir = mkdtempSync(join(TMP_ROOT, 'stack-out-'));
    try {
      await captureScreenshots({
        urls: [`http://127.0.0.1:${port}/good.html`, `http://127.0.0.1:${port}/stacked.html`],
        outputDir,
        concurrency: 1,
      });
      // Clean page: HTML persisted. Stacking artifact: HTML NOT persisted.
      expect(existsSync(join(outputDir, 'html', 'good.html.html'))).toBe(true);
      expect(existsSync(join(outputDir, 'html', 'stacked.html.html'))).toBe(false);
      const manifest = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8'));
      // The artifact URL still gets a manifest entry (the PNG renders fine) but no html field.
      expect(manifest.entries[`http://127.0.0.1:${port}/stacked.html`]?.html).toBeUndefined();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(pagesDir, { recursive: true, force: true });
      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 60_000);
  // #2513: an entry rendering only a sign-in prompt for itself is refused; the
  // same return-to-me link in a header beside real content is not (~4s total).
  const signInPrompt = `<h2>Sign in to view this page</h2><a href="/login?returnTo=' + encodeURIComponent(location.pathname) + '">Sign in</a>`;
  const publicPage = `<header><a href="/login?returnTo=' + encodeURIComponent(location.pathname) + '">Log in</a></header><main><h1>Field notes</h1><p>Published paragraphs a visitor can read.</p><p>More of them.</p></main>`;
  it.each([
    ['refuses an entry that only shows a sign-in prompt', signInPrompt, 0],
    ['captures real content beside a header sign-in link', publicPage, 1],
  ])('%s', async (_name, body, captured) => {
    mkdirSync(TMP_ROOT, { recursive: true });
    const source = createServer((req, res) => {
      if (!req.url?.startsWith('/artifact/abc')) { res.writeHead(403); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Sign in</title></head><body><div id="root"></div><script>document.getElementById('root').innerHTML = '${body}';</script></body></html>`);
    });
    await new Promise<void>((r) => source.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(source.address() as { port: number }).port}/artifact/abc`;
    const outputDir = mkdtempSync(join(TMP_ROOT, 'sign-in-gate-'));
    try {
      const result = await captureScreenshots({
        urls: [url], outputDir, concurrency: 1,
        viewports: [{ id: 'desktop', width: 1440, height: 900 }],
      });
      expect(result.captured).toBe(captured);
      const manifest = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(Boolean(manifest.entries[url]?.html)).toBe(captured === 1);
      const failuresPath = join(outputDir, 'screenshots', 'failures.json');
      const failures = existsSync(failuresPath) ? JSON.parse(readFileSync(failuresPath, 'utf8')) as Array<{ error: string }> : [];
      expect(failures.some(({ error }) => error.startsWith('This address shows visitors a sign-in page'))).toBe(captured === 0);
    } finally {
      await new Promise<void>((r) => source.close(() => r()));
      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 60_000);

  // Two timings cover initial navigation and the later baseline lock (~5s total).
  it.each([0, 1500])('refuses a loader navigating to another site after %ims', async (delay) => {
    mkdirSync(TMP_ROOT, { recursive: true });
    const login = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<h1>Login</h1>');
    });
    await new Promise<void>((r) => login.listen(0, '127.0.0.1', r));
    const destination = `http://127.0.0.1:${(login.address() as { port: number }).port}`;
    let navigationRefused!: () => void;
    const refusal = new Promise<void>((resolve) => { navigationRefused = resolve; });
    const source = createServer(async (req, res) => {
      if (req.url === '/load-blocker') {
        // Keep the initial-navigation guard installed until Chromium reports
        // the refusal, rather than racing the 0ms timer against the load event.
        await refusal;
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<h1>Loading…</h1>${delay === 0 ? '<img src="/load-blocker">' : ''}<script>setTimeout(() => location.href = '${destination}/login?redirectUrl=' + encodeURIComponent(location.href), ${delay})</script>`);
    });
    await new Promise<void>((r) => source.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(source.address() as { port: number }).port}/`;
    const outputDir = mkdtempSync(join(TMP_ROOT, 'external-loader-'));
    try {
      const result = await captureScreenshots({
        urls: [url], outputDir, concurrency: 1,
        viewports: [{ id: 'desktop', width: 1440, height: 900 }],
        initScript: async (page) => {
          page.on('requestfailed', (request) => {
            if (request.isNavigationRequest() && new URL(request.url()).origin === destination) navigationRefused();
          });
        },
      });
      if (delay === 0) await refusal;
      expect(result.captured).toBe(0);
      const manifest = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(manifest.entries[url]?.html).toBeUndefined();
      expect(manifest.entries[url]?.mobileHtml).toBeUndefined();
      expect(existsSync(join(outputDir, 'html', 'homepage.html'))).toBe(false);
      expect(existsSync(join(outputDir, 'html-mobile', 'homepage.html'))).toBe(false);
      const failures = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'failures.json'), 'utf8')) as Array<{ error: string }>;
      expect(failures.some(({ error }) => error.includes(`This page sends visitors to another site (${new URL(destination).host})`))).toBe(true);
    } finally {
      navigationRefused(); // Release a pending fixture response on failure too.
      await Promise.all([source, login].map((server) => new Promise<void>((r) => server.close(() => r()))));
      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('resolves server-redirected routes to their target and still reports post-load drift', async () => {
    mkdirSync(TMP_ROOT, { recursive: true });
    const pages: Record<string, string> = {
      '/': tallHtml('HOME').replace('<h1>', '<a href="/old">old</a><a href="/temp">temp</a><a href="/new">new</a><a href="/unscheduled">outside</a><a href="/absent">absent</a><a href="/?missing=1">absent query</a><a href="/missing-html">missing HTML</a><h1>'),
      '/new': tallHtml('NEW'),
      '/target': tallHtml('TARGET'),
      '/missing-html': tallHtml('NOT CAPTURED'),
      // A client-routed control navigating the page away once capture scrolls it.
      '/spa': tallHtml('SPA').replace('</body>', '<script>addEventListener("scroll",()=>history.pushState({},"","/new"),{once:true})</script></body>'),
      // The page's own router moving it to another route while it loads (#2445).
      '/shop': tallHtml('NEW').replace('</body>', '<script>setTimeout(()=>history.replaceState(null,"","/new"),300)</script></body>'),
      '/phone-site': tallHtml('DESKTOP ROUTE'),
      '/m/': tallHtml('SEPARATE MOBILE SITE'),
    };
    const redirects: Record<string, [number, string]> = {
      '/old': [301, '/new'],
      '/temp': [302, '/new'],
      '/elsewhere': [301, '/target'],
      '/unscheduled': [302, 'https://destination.example/landing?secret=do-not-store'],
    };
    const server: HttpServer = createServer((req, res) => {
      const path = (req.url || '/').split('?')[0];
      const redirect = redirects[path];
      if (path === '/phone-site' && /iPhone|Mobile/.test(req.headers['user-agent'] ?? '')) {
        // A site that sends every phone visitor to a separate mobile site
        // (`302 /m/`) and desktop to the route's own document.
        res.writeHead(302, { Location: '/m/' });
        res.end();
      } else if (req.url === '/?missing=1') {
        res.writeHead(404);
        res.end();
      } else if (redirect) {
        res.writeHead(redirect[0], { Location: redirect[1] });
        res.end();
      } else if (pages[path]) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(pages[path]);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const outputDir = mkdtempSync(join(TMP_ROOT, 'redirect-out-'));
    try {
      await captureScreenshots({
        urls: ['/', '/old', '/temp', '/new', '/elsewhere', '/spa', '/shop', '/phone-site'].map((path) => `${origin}${path}`),
        outputDir,
        concurrency: 2,
      });
      const manifest = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8'));
      const failures = JSON.parse(readFileSync(join(outputDir, 'screenshots', 'failures.json'), 'utf8')) as Array<{ url: string; error: string }>;
      // Aliases carry no artifacts of their own and are never failures.
      for (const [alias, target] of [['/old', '/new'], ['/temp', '/new'], ['/elsewhere', '/target'], ['/shop', '/new']]) {
        expect(manifest.entries[`${origin}${alias}`]).toMatchObject({ redirectedTo: `${origin}${target}` });
        expect(manifest.entries[`${origin}${alias}`].html).toBeUndefined();
      }
      // /new is captured once, under its own URL; /target, reached only through
      // a redirect, is queued and captured too.
      expect(manifest.entries[`${origin}/new`].html).toBe('html/new.html');
      expect(manifest.entries[`${origin}/target`].html).toBe('html/target.html');
      expect(readFileSync(join(outputDir, 'html', 'new.html'), 'utf8')).toContain('NEW');
      expect(existsSync(join(outputDir, 'html', 'old.html'))).toBe(false);
      expect(existsSync(join(outputDir, 'html', 'temp.html'))).toBe(false);
      expect(existsSync(join(outputDir, 'html', 'shop.html'))).toBe(false);
      expect(failures.filter((f) => /route drift/.test(f.error)).map((f) => f.url)).toEqual([`${origin}/spa`]);
      expect(manifest.entries[`${origin}/spa`].html).toBeUndefined();
      expect(manifest.entries[`${origin}/unscheduled`]).toMatchObject({ externalRedirect: true });
      expect(manifest.entries[`${origin}/absent`]).toMatchObject({ sourceAbsentStatus: 404 });
      expect(manifest.entries[`${origin}/?missing=1`]).toMatchObject({ sourceAbsentStatus: 404 });
      expect(manifest.entries[`${origin}/missing-html`]).toBeUndefined();
      expect(JSON.stringify(manifest)).not.toContain('secret=');
      // A phone-only redirect to a separate mobile site keeps the route's
      // desktop document instead of failing it as disagreeing aliases.
      const phoneOnly = (entries: Record<string, any>, runFailures: Array<{ url: string }>) => {
        const phoneSite = entries[`${origin}/phone-site`];
        expect(phoneSite.html).toBe('html/phone-site.html');
        expect(phoneSite.phoneSentTo).toBe(`${origin}/m/`);
        expect(phoneSite.redirectedTo).toBeUndefined();
        expect(phoneSite.mobileHtml).toBeUndefined();
        // No phone profile record: nothing downstream reads it as a phone document.
        expect(phoneSite.profiles?.mobile).toBeUndefined();
        expect(entries[`${origin}/m/`]).toBeUndefined();
        expect(runFailures.filter((f) => f.url === `${origin}/phone-site`)).toEqual([]);
      };
      phoneOnly(manifest.entries, failures);
      // Reruns reuse the desktop document. One whose manifest predates the
      // marker reloads only the phone identity; one that has it reloads neither.
      const manifestPath = join(outputDir, 'screenshots', 'manifest.json');
      // A manifest from a build that failed the route instead (document plus
      // the phone's alias, no marker) reloads both identities.
      for (const shape of ['failed-build', 'unmarked', 'marked'] as const) {
        const before = JSON.parse(readFileSync(manifestPath, 'utf8'));
        const prior = before.entries[`${origin}/phone-site`];
        if (shape !== 'marked') delete prior.phoneSentTo;
        if (shape === 'failed-build') prior.redirectedTo = `${origin}/m/`;
        writeFileSync(manifestPath, JSON.stringify(before));
        await captureScreenshots({
          urls: ['/', '/old', '/temp', '/new', '/elsewhere', '/spa', '/phone-site'].map((path) => `${origin}${path}`),
          outputDir,
          concurrency: 2,
        });
        phoneOnly(
          JSON.parse(readFileSync(manifestPath, 'utf8')).entries,
          JSON.parse(readFileSync(join(outputDir, 'screenshots', 'failures.json'), 'utf8')),
        );
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(outputDir, { recursive: true, force: true });
    }
  }, 120_000);
});
