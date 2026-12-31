import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import type { PlatformAdapter } from '../../types.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { createSourceContext } from './source-identity.js';
import { attributeSourcePhase } from './source-traffic.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

it.skipIf(skipBrowser)('blocks adapter-declared telemetry without source admission or rendering loss', async ({ serve, browser }) => {
  const received: string[] = [];
  const { server } = await serve((req, res) => {
    received.push(req.url!);
    res.setHeader('content-type', 'text/html');
    if (req.url !== '/') return res.end('ok');
    res.end(`<h1>Rendered fixture</h1><script>
      window.done = Promise.all([
        fetch('/metrics/fetch?event=view', { method: 'POST', body: 'visit' }).catch(() => {}),
        fetch('/events/collect?event=view', { method: 'POST' }).catch(() => {}),
        fetch('/events/collect?event=again', { method: 'POST' }).catch(() => {}),
        fetch('/content', { method: 'POST' }),
        fetch('/content?next=/metrics/'),
        fetch('http://localhost:' + location.port + '/metrics/external', { mode: 'no-cors', method: 'POST' })
      ]);
      navigator.sendBeacon('/metrics/beacon', 'visit');
    </script>`);
  });

  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const adapter: PlatformAdapter = {
    id: 'fixture', discover: async () => ({}),
    sourceTelemetry: ['/metrics/', /^\/events\/collect$/g],
  };
  const governors = new SourceRequestGovernors();

  {
    const context = await createSourceContext(browser, { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0' }, {
      governors, sourceUrl: origin, sourceTelemetry: adapter.sourceTelemetry,
    });
    attributeSourcePhase(context, 'baseline');
    const page = await context.newPage();
    const blocked: string[] = [];
    page.on('requestfailed', request => blocked.push(new URL(request.url()).pathname));
    await page.goto(origin);
    await page.evaluate(() => (window as unknown as { done: Promise<unknown> }).done);
    await expect.poll(() => blocked.length).toBe(4);
    expect(await page.locator('h1').textContent()).toBe('Rendered fixture');
    expect(received.sort()).toEqual(['/', '/content', '/content?next=/metrics/', '/metrics/external'].sort());
    await expect.poll(() => governors.forOrigin(origin).stats().requests).toBe(3);
    expect(governors.attribution().origins[0].totals['desktop/baseline blocked:telemetry']).toBe(4);
  }
}, 30_000);

it.skipIf(skipBrowser)('blocks a session recorder and leaves the queue its page calls', async ({ serve, browser }) => {
  const { server } = await serve((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<script>window.clarity = (...args) => (window.clarity.q ??= []).push(args);</script>
      <script async src="https://www.clarity.ms/tag/fixture"></script>
      <script>clarity('set', 'page', 'home'); document.write('<h1>Rendered fixture</h1>');</script>`);
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const context = await createSourceContext(browser, {}, { governors: new SourceRequestGovernors(), sourceUrl: origin });
  const page = await context.newPage();
  const failed: string[] = [];
  page.on('requestfailed', request => failed.push(request.failure()!.errorText));
  await page.goto(origin);
  expect(await page.locator('h1').textContent()).toBe('Rendered fixture');
  await expect.poll(() => failed).toEqual([expect.stringContaining('ERR_BLOCKED_BY_CLIENT')]);
}, 30_000);
