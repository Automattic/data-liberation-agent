import { AsyncLocalStorage } from 'node:async_hooks';
import type { APIResponse, BrowserContext, Page, Response } from 'playwright';
import { isInternalAddress, isTrustedSourceOrigin, SsrfBlockedError } from '../source-address.js';

/** Check Playwright responses before passing them to readers. */
export async function checkSourceResponse(response: APIResponse): Promise<APIResponse> {
  const url = new URL(response.url());
  if (isTrustedSourceOrigin(url)) return response;
  const address = await response.serverAddr();
  if (address && isInternalAddress(address.ipAddress)) {
    await response.dispose().catch(() => {});
    throw new SsrfBlockedError(`internal response address not allowed: ${url.host} (${address.ipAddress})`); // failure-class: operational
  }
  return response;
}

const documentChecks = new WeakMap<Response, Promise<SsrfBlockedError | undefined>>();
const pageRefusals = new WeakMap<Page, SsrfBlockedError>();

export function sourceDocumentRefusal(response: Response) {
  return documentChecks.get(response);
}

export function refuseSourcePage(page: Page, error: SsrfBlockedError): void {
  if (pageRefusals.has(page)) return;
  pageRefusals.set(page, error);
  void page.close().catch(() => {});
}

/** Check Chromium's document responses, including redirect hops and navigations initiated by the page. */
export function checkSourceDocumentAddresses(context: BrowserContext): void {
  const inSourceScope = AsyncLocalStorage.snapshot();
  const pageChecks = new WeakMap<Page, Set<Promise<SsrfBlockedError | undefined>>>();
  context.on('response', response => {
    const request = response.request();
    if (!request.isNavigationRequest()) return;
    let page: Page;
    try {
      const frame = request.frame();
      if (frame.parentFrame()) return;
      page = frame.page();
    } catch { return; /* A popup's initial request can precede its frame. */ }
    const url = new URL(response.url());
    if (inSourceScope(() => isTrustedSourceOrigin(url))) return;
    const task = response.serverAddr().then(address => {
      if (!address || !isInternalAddress(address.ipAddress)) return;
      const error = new SsrfBlockedError(`internal document address not allowed: ${url.host} (${address.ipAddress})`);
      refuseSourcePage(page, error);
      return error;
    }, () => undefined); // Closing the page can cancel the address check.
    documentChecks.set(response, task);
    let pending = pageChecks.get(page);
    if (!pending) pageChecks.set(page, pending = new Set());
    pending.add(task);
    const checks = pending;
    void task.finally(() => checks.delete(task));
  });
  context.on('page', page => {
    async function checked() {
      const pending = pageChecks.get(page);
      while (pending?.size) await Promise.all(pending);
      const blocked = pageRefusals.get(page);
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
