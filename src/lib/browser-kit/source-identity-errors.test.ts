import { EventEmitter } from 'node:events';
import type { BrowserContext, Route } from 'playwright';
import { expect, it, vi } from 'vitest';
import { installSourceIdentity } from './source-identity.js';
import { governSourceContext } from './source-traffic.js';
import { SourceRequestGovernors } from '../source-request-governor.js';

it('aborts address and governed transport refusals, falling back for other handler errors', async () => {
  for (const kind of ['headers', 'fetch-other', 'fetch-reset', 'fetch-local', 'fulfill-reset']) {
    let handler!: (route: Route) => Promise<void>;
    const context = Object.assign(new EventEmitter(), {
      newPage: vi.fn(),
      route: vi.fn(async (_pattern, callback) => { handler = callback; }),
    }) as unknown as BrowserContext;
    governSourceContext(context, new SourceRequestGovernors({ fallbackRetryAfterMs: 0 }), 'https://source.test');
    await installSourceIdentity(context, { userAgent: 'Chrome/130.0.0.0' });
    const response = {
      url: () => 'https://source.test/', serverAddr: async () => ({ ipAddress: kind === 'fetch-local' ? '10.0.0.1' : '93.184.216.34', port: 443 }),
      status: () => 200, headers: () => ({}), headersArray: () => [], dispose: vi.fn().mockResolvedValue(undefined),
    };
    const route = {
      request: () => ({
        url: () => 'https://source.test/', resourceType: () => 'document', isNavigationRequest: () => true, frame: () => { throw new Error('no popup frame'); },
        allHeaders: async () => { if (kind === 'headers') throw new Error('ECONNRESET'); return {}; },
      }),
      fetch: vi.fn(async () => {
        if (kind === 'fetch-reset') throw new Error('ECONNRESET');
        if (kind === 'fetch-other') throw new Error('handler failure');
        return response;
      }),
      fulfill: vi.fn(async () => { if (kind === 'fulfill-reset') throw new Error('ECONNRESET'); }),
      abort: vi.fn().mockResolvedValue(undefined), fallback: vi.fn().mockResolvedValue(undefined),
    };
    await handler(route as unknown as Route);
    if (kind === 'fetch-reset') {
      expect(route.abort).toHaveBeenCalledWith('connectionreset');
      expect(route.fallback).not.toHaveBeenCalled();
    } else if (kind === 'fetch-local') {
      expect(route.abort).toHaveBeenCalledWith('blockedbyclient');
      expect(route.fetch).toHaveBeenCalledOnce();
      expect(response.dispose).toHaveBeenCalledOnce();
      expect(route.fulfill).not.toHaveBeenCalled();
      expect(route.fallback).not.toHaveBeenCalled();
    } else {
      expect(route.abort).not.toHaveBeenCalled();
      expect(route.fallback).toHaveBeenCalledOnce();
    }
  }
});
