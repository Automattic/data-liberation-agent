import { expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { governSourceContext } from './source-traffic.js';

// A telemetry route Playwright already handled (its handler was removed or its
// page went away mid-request) rejects the block; inside a route callback that
// rejection is uncaught and ended a production Shopify capture. ~1s.
it('blocks source telemetry without an unhandled rejection when the route was already handled', async ({ context, serve }) => {
  const { origin } = await serve((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(req.url === '/' ? '<script>fetch("/.well-known/shopify/monorail/v1/produce").catch(() => {})</script>' : '');
  });
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  try {
    const governors = new SourceRequestGovernors({ fallbackRetryAfterMs: 0 });
    await governSourceContext(context, governors, origin, ['/.well-known/shopify/monorail/']);
    const blocked = new Promise<void>(resolve => {
      // Removing the handler while its telemetry request is in flight makes
      // Playwright finish the route before the handler's abort reaches it.
      vi.spyOn(governors.forOrigin(origin), 'attributeRequest').mockImplementation(() => { void context.unrouteAll(); resolve(); });
    });
    const page = await context.newPage();
    await page.goto(origin);
    await blocked;
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(rejections).toEqual([]);
  } finally { process.off('unhandledRejection', onRejection); }
});
