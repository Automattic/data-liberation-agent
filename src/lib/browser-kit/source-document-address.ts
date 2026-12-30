import { AsyncLocalStorage } from 'node:async_hooks';
import type { APIResponse, BrowserContext, Response } from 'playwright';
import { SOURCE_ADDRESS_BLOCKED, sourceProxyPort } from './source-proxy.js';
import { isInternalAddress, isTrustedSourceOrigin, SsrfBlockedError } from '../source-address.js';

/** Check Playwright responses before passing them to readers. */
export async function checkSourceResponse(response: APIResponse, context: BrowserContext): Promise<APIResponse> {
  const url = new URL(response.url());
  if (isTrustedSourceOrigin(url)) return response;
  const address = await response.serverAddr();
  const viaProxy = address?.ipAddress === '127.0.0.1' && address.port === sourceProxyPort(context.browser());
  if (address && (viaProxy ? response.headers()[SOURCE_ADDRESS_BLOCKED] : isInternalAddress(address.ipAddress))) {
    await response.dispose().catch(() => {});
    throw new SsrfBlockedError(`internal response address not allowed: ${url.host} (${address.ipAddress})`); // failure-class: operational
  }
  return response;
}

/** Check Chromium's document responses, including redirect hops and navigations initiated by the page. */
export function checkSourceDocumentAddresses(context: BrowserContext): void {
  const inSourceScope = AsyncLocalStorage.snapshot();
  context.on('page', page => {
    let blocked: SsrfBlockedError | undefined;
    const pending = new Set<Promise<void>>();
    const proxyPort = sourceProxyPort(context.browser());
    function refuse(url: URL, address: string) {
      if (blocked) return;
      blocked = new SsrfBlockedError(`internal document address not allowed: ${url.host} (${address})`);
      void page.close().catch(() => {});
    }
    function check(response: Response) {
      const request = response.request();
      if (!request.isNavigationRequest()) return;
      try { if (request.frame() !== page.mainFrame()) return; }
      catch { return; /* A popup may not have a frame yet. */ }
      const url = new URL(response.url());
      if (inSourceScope(() => isTrustedSourceOrigin(url))) return;
      const task = response.serverAddr().then(address => {
        if (!address) return;
        if (proxyPort === address.port && address.ipAddress === '127.0.0.1') {
          if (response.headers()[SOURCE_ADDRESS_BLOCKED]) refuse(url, address.ipAddress);
          return;
        }
        if (isInternalAddress(address.ipAddress)) refuse(url, address.ipAddress);
      }, () => { /* Closing the page can cancel the address check. */ });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }
    page.on('response', check);

    async function checked() {
      while (pending.size) await Promise.all(pending);
      if (blocked) throw blocked; // failure-class: operational
    }

    const goto = page.goto.bind(page);
    page.goto = async (...args) => {
      await checked();
      try { return await goto(...args); }
      finally { await checked(); }
    };
  });
}
