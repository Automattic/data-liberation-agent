import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { runWithTrustedOrigins } from '../source-address.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { getSourceResponse, governSourceContext } from './source-traffic.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// Hosted builders set several cookies; Playwright joins repeated set-cookie values with a newline.
it.skipIf(skipBrowser)('governs a source response that sets several cookies', async ({ serve, newContext }) => {
  const { server } = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['edge=miss; Max-Age=20', 'origin=hit; Path=/'] });
    res.end('<h1>Repeated headers</h1>');
  });

  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  {
    const context = await newContext();
    governSourceContext(context, new SourceRequestGovernors(), origin);
    const response = await runWithTrustedOrigins([origin], () => getSourceResponse(context, `${origin}/`));
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain('Repeated headers');
    expect(await context.cookies(origin)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'edge', value: 'miss' }),
      expect.objectContaining({ name: 'origin', value: 'hit' }),
    ]));
  }
}, 30_000);
