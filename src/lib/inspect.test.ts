import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectSource as inspect, InspectError, type InspectOptions } from './inspect.js';
import { INSPECT_DOCUMENT_MAX_BYTES } from './inspect-rendered.js';
const inspectSource = (url: string, options: InspectOptions = {}) => inspect(url, { rendered: false, ...options });

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
let server: Server | undefined;

async function fixture(handler?: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  server = createServer(handler ?? ((request, response) => {
    const path = new URL(request.url ?? '/', 'http://fixture').pathname;
    if (path === '/sitemap.xml') {
      response.setHeader('content-type', 'application/xml');
      response.end(`<urlset><url><loc>http://localtest.me:${(server!.address() as { port: number }).port}/post/one</loc></url><url><loc>http://localtest.me:${(server!.address() as { port: number }).port}/products/two</loc></url><url><loc>http://localtest.me:${(server!.address() as { port: number }).port}/about</loc></url></urlset>`);
      return;
    }
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><title>${path}</title><nav><a href="/about">About</a></nav><form action="/submit"><input name="q"></form><img src="https://cdn.example.test/image.jpg"><script src="/app.js">const fake = '<form><img>';</script><!-- <form> -->`);
  }));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://localtest.me:${(server.address() as { port: number }).port}/`;
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
  server = undefined;
});

function runCli(url: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, 'inspect', url, '--trusted-origin', url, '--http-only', '--discovery-limit', '3', '--sample-limit', '2'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('inspectSource', () => {
  it('refuses a redirected sign-in screen before discovery', async () => {
    const paths: string[] = [];
    const url = await fixture((req, res) => {
      paths.push(req.url!);
      if (req.url === '/') { res.writeHead(302, { location: '/login' }).end(); return; }
      res.writeHead(200, { 'content-type': 'text/html' }).end('<main><form><input type="password"></form></main><a href="/other">Other</a>');
    });
    await expect(inspectSource(url)).rejects.toMatchObject({ code: 'source_login_required' });
    expect(paths).toEqual(['/', '/login']);
  });

  it('still inspects a language-folder redirect and a public page with a small sign-in form', async () => {
    const url = await fixture((req, res) => {
      const { port } = server!.address() as { port: number };
      if (req.url === '/') { res.writeHead(302, { location: `http://www.localtest.me:${port}/en/` }).end(); return; }
      if (req.url === '/en/') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Public</title><header><form><input type="password"></form></header><main><h1>Welcome</h1></main>');
      } else res.writeHead(404).end();
    });
    const inspection = await inspectSource(url);
    expect(inspection.source.finalUrl).toBe(url.replace('localtest.me', 'www.localtest.me') + 'en/');
    expect(inspection.samples[0]).toMatchObject({ observations: { title: 'Public', forms: 1 } });
  });

  it('uses safe HTTP discovery and representative bounded samples without writing a site', async () => {
    const url = await fixture();
    const result = await inspectSource(url, { discoveryLimit: 3, sampleLimit: 2 });

    expect(result.schemaVersion).toBe('2.0');
    expect(result.coverage.discovery).toEqual({ routes: 3, limit: 3, truncated: true });
    expect(result.coverage.sampling).toEqual({ routes: 2, attempted: 2, succeeded: 2, failed: 0, limit: 2, truncated: true, complete: false });
    expect(result.routes.types).toEqual({ homepage: 1, post: 1, product: 1 });
    expect(result.samples.map((sample) => sample.type)).toEqual(['homepage', 'post']);
    expect(result.samples[0].observations).toMatchObject({ forms: 1, images: 1, scripts: 1, externalResourceOrigins: ['https://cdn.example.test'] });
    expect(result.unknowns).toContain('Rendered layout and responsive reflow were not measured; inspection does not run the full browser capture pipeline.');
  });

  it('does not sample linked media, while still counting it', async () => {
    // A gallery links straight to its own image files. Sampled as pages they
    // spend the budget, come back as image/jpeg, and leave complexity uncertain
    // for a source that measured cleanly. Counted rather than dropped, so the
    // exclusion is visible in `coverage.media` instead of silent.
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (path === '/sitemap.xml') {
        response.statusCode = 404;
        response.end('missing');
        return;
      }
      if (path.endsWith('.jpg')) {
        response.setHeader('content-type', 'image/jpeg');
        response.end(Buffer.from([0xff, 0xd8, 0xff]));
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>Gallery</title><nav><a href="/about">About</a>'
        + '<a href="/uploads/one.jpg">One</a><a href="/uploads/two.jpg">Two</a>'
        + '<a href="/uploads/three.JPG">Three</a></nav>');
    });

    const result = await inspectSource(url, { discoveryLimit: 50, sampleLimit: 10 });

    // Media is counted beside the route inventory, so the report still shows
    // what was linked -- it is simply never a route and never sampled.
    expect(result.routes.types).toEqual({ homepage: 1, page: 1 });
    expect(result.coverage.discovery.routes).toBe(2);
    expect(result.coverage.media).toEqual({ discovered: 3, limit: 1000, truncated: false, renderedLinks: 0 });
    expect(result.coverage.sampling.attempted).toBe(2);
    expect(result.samples.every((sample) => sample.outcome === 'html')).toBe(true);
    expect(result.issues.some((issue) => issue.code === 'sample-non-html')).toBe(false);
  });

  it('samples a page whose slug ends in a media extension, and never samples real media', async () => {
    // Two things the helper-level test could not show, because it checks the
    // predicate rather than the pipeline. routeKey() preserves a trailing
    // slash, so `/tag/node.js/` stays a page; and a media URL the sitemap
    // declared must not be selected even when budget is left over.
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      const port = (server!.address() as { port: number }).port;
      if (path === '/sitemap.xml') {
        response.setHeader('content-type', 'application/xml');
        response.end(`<urlset><url><loc>http://localtest.me:${port}/tag/node.js/</loc></url><url><loc>http://localtest.me:${port}/brochure.pdf</loc></url></urlset>`);
        return;
      }
      if (path.endsWith('.pdf')) {
        response.setHeader('content-type', 'application/pdf');
        response.end('%PDF-1.4');
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>Tagged</title><main><p>Body.</p></main>');
    });

    const result = await inspectSource(url, { discoveryLimit: 50, sampleLimit: 10 });

    expect(result.samples.some((sample) => sample.url.endsWith('/tag/node.js/'))).toBe(true);
    expect(result.routes.types).toEqual({ homepage: 1, page: 1 });
    expect(result.coverage.media.discovered).toBe(1);
    expect(result.coverage.sampling.attempted).toBe(2);
    expect(result.samples.some((sample) => sample.url.endsWith('.pdf'))).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'sample-non-html')).toBe(false);
  });

  it('keeps the menu discoverable when the sitemap declares more media than the discovery limit', async () => {
    // Sitemap entries are added before navigation links, so media that spent the
    // discovery limit would hide the whole menu. Media is counted on its own
    // bound instead.
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      const port = (server!.address() as { port: number }).port;
      if (path === '/sitemap.xml') {
        const locs = Array.from({ length: 60 }, (unused, index) => `<url><loc>http://localtest.me:${port}/uploads/${index}.jpg</loc></url>`).join('');
        response.setHeader('content-type', 'application/xml');
        response.end(`<urlset>${locs}</urlset>`);
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>Gallery</title><nav><a href="/about">About</a><a href="/contact">Contact</a></nav>');
    });

    const result = await inspectSource(url, { discoveryLimit: 50, sampleLimit: 5 });

    expect(result.samples.some((sample) => sample.url.endsWith('/about'))).toBe(true);
    expect(result.samples.some((sample) => sample.url.endsWith('/contact'))).toBe(true);
    expect(result.coverage.discovery).toEqual({ routes: 3, limit: 50, truncated: false });
    expect(result.routes.types).toEqual({ homepage: 1, page: 2 });
    expect(result.coverage.media).toEqual({ discovered: 60, limit: 1000, truncated: false, renderedLinks: 0 });
  });

  it('bounds the media count and says when it saturated', async () => {
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      const port = (server!.address() as { port: number }).port;
      if (path === '/sitemap.xml') {
        const locs = Array.from({ length: 1005 }, (unused, index) => `<url><loc>http://localtest.me:${port}/uploads/${index}.png</loc></url>`).join('');
        response.setHeader('content-type', 'application/xml');
        response.end(`<urlset>${locs}</urlset>`);
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end('<!doctype html><title>Gallery</title><nav><a href="/about">About</a></nav>');
    });

    const result = await inspectSource(url, { discoveryLimit: 50, sampleLimit: 5 });

    expect(result.coverage.media).toMatchObject({ discovered: 1000, limit: 1000, truncated: true });
    expect(result.coverage.discovery).toEqual({ routes: 2, limit: 50, truncated: false });
  });

  it('validates bounded options', async () => {
    await expect(inspectSource('https://example.com', { sampleLimit: 0 })).rejects.toThrow('sampleLimit must be an integer between 1 and 10');
  });

  it('prints only versioned JSON on stdout through the actual CLI', async () => {
    const url = await fixture();
    const result = await runCli(url);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Inspecting entry route');
    expect(JSON.parse(result.stdout)).toMatchObject({ schemaVersion: '2.0', complexity: { band: 'unknown' }, coverage: { discovery: { limit: 3 }, sampling: { limit: 2 } } });
  }, 30_000);

  it('follows nested sitemap documents without sampling them and preserves distinct route URLs', async () => {
    const url = await fixture((request, response) => {
      const port = (server!.address() as { port: number }).port;
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (path === '/sitemap.xml') {
        response.setHeader('content-type', 'application/xml');
        response.end(`<sitemapindex><sitemap><loc>http://localtest.me:${port}/child.xml?x=one&amp;y=two</loc></sitemap></sitemapindex>`);
        return;
      }
      response.setHeader('content-type', 'text/html');
      response.end('<nav><a href="/page/?variant=one">One</a><a href="/page/?variant=two">Two</a></nav>');
    });
    const result = await inspectSource(url, { discoveryLimit: 5, sampleLimit: 5 });

    expect(result.coverage.discovery).toMatchObject({ routes: 3, truncated: false });
    expect(result.samples.map((sample) => sample.url)).toContain(`${url}page/?variant=one`);
    expect(result.samples.map((sample) => sample.url)).toContain(`${url}page/?variant=two`);
    expect(result.issues).not.toContainEqual(expect.objectContaining({ code: 'nested-sitemap-unvisited' }));
  });

  it('reports non-HTML and failed HTTP samples without invented observations or resource links', async () => {
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (path === '/sitemap.xml') { response.end('<urlset/>'); return; }
      if (path === '/json') { response.setHeader('content-type', 'application/json'); response.end('{"form":"<form>"}'); return; }
      if (path === '/denied') { response.statusCode = 403; response.setHeader('content-type', 'text/html'); response.end('<form>denied</form>'); return; }
      if (path === '/missing') { response.statusCode = 404; response.setHeader('content-type', 'text/html'); response.end('<form>missing</form>'); return; }
      response.setHeader('content-type', 'text/html');
      response.end('<nav><a href="/json">JSON</a><a href="/denied">Denied</a><a href="/missing">Missing</a></nav><a href="https://outside.example.test/">external link</a><a href="mailto:a@example.test">mail</a><img src="https://cdn.example.test/a.jpg"><script src="https://scripts.example.test/a.js"></script>');
    });
    const result = await inspectSource(url, { discoveryLimit: 5, sampleLimit: 5 });
    const json = result.samples.find((sample) => sample.url.endsWith('/json'))!;
    const denied = result.samples.find((sample) => sample.url.endsWith('/denied'))!;
    const missing = result.samples.find((sample) => sample.url.endsWith('/missing'))!;

    expect(result.samples[0].observations.externalResourceOrigins).toEqual(['https://cdn.example.test', 'https://scripts.example.test']);
    expect(json).toMatchObject({ outcome: 'non-html', observations: { html: false, forms: null } });
    expect(denied).toMatchObject({ status: 403, outcome: 'http-error', observations: { html: false, forms: null } });
    expect(missing).toMatchObject({ status: 404, outcome: 'http-error', observations: { html: false, forms: null } });
    expect(result.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(['sample-non-html', 'sample-http-status']));
  });

  it('counts failed requests separately and cancels a shared deadline through redirects and body reads', async () => {
    let connectionClosed = false;
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      request.on('close', () => { connectionClosed = true; });
      if (path === '/') { setTimeout(() => { response.statusCode = 302; response.setHeader('location', '/entry'); response.end(); }, 550); return; }
      if (path === '/entry') { response.setHeader('content-type', 'text/html'); response.write('<title>slow'); setTimeout(() => response.end('</title>'), 700); return; }
      response.end();
    });
    const started = Date.now();
    await expect(inspectSource(url, { overallTimeoutMs: 1_000, requestTimeoutMs: 30_000 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1_400);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connectionClosed).toBe(true);
  }, 10_000);

  it('reports a timed-out selected sample as failed rather than complete', async () => {
    const url = await fixture((request, response) => {
      const path = new URL(request.url ?? '/', 'http://fixture').pathname;
      if (path === '/sitemap.xml') { response.end(`<urlset><url><loc>http://localtest.me:${(server!.address() as { port: number }).port}/post/slow</loc></url></urlset>`); return; }
      if (path === '/post/slow') { setTimeout(() => response.end('late'), 1_500); return; }
      response.setHeader('content-type', 'text/html'); response.end('<title>entry</title>');
    });
    const result = await inspectSource(url, { sampleLimit: 2, requestTimeoutMs: 1_000, overallTimeoutMs: 5_000 });
    expect(result.coverage.sampling).toMatchObject({ attempted: 2, succeeded: 1, failed: 1, complete: false });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: 'sample-failed', url: expect.stringContaining('/post/slow') }));
  }, 10_000);

  it('inspects HTML documents larger than the old 2 MB asset cap', async () => {
    const prefix = '<!doctype html><title>big</title>';
    const oversized = 2 * 1024 * 1024 + 1024;
    const url = await fixture((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(prefix + 'x'.repeat(oversized - prefix.length));
    });
    const result = await inspectSource(url, { sampleLimit: 1 });
    expect(result.samples[0].observations.title).toBe('big');
  }, 15_000);

  it('names the page document when HTML exceeds the inspect document ceiling', async () => {
    const tooLarge = INSPECT_DOCUMENT_MAX_BYTES + 1;
    const url = await fixture((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.setHeader('content-length', String(tooLarge));
      response.end('x');
    });
    await expect(inspectSource(url, { sampleLimit: 1 })).rejects.toBeInstanceOf(InspectError);
    await expect(inspectSource(url, { sampleLimit: 1 })).rejects.toThrow(
      `page document ${tooLarge} bytes exceeds inspect document limit ${INSPECT_DOCUMENT_MAX_BYTES}`
    );
  });
});
