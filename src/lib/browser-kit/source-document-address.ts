import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, Page, Response } from 'playwright';
import { isInternalAddress, isTrustedSourceOrigin, SsrfBlockedError } from '../source-address.js';

/** Check Chromium's document responses, including redirect hops and navigations initiated by the page. */
export function checkSourceDocumentAddresses(context: BrowserContext): void {
  const inSourceScope = AsyncLocalStorage.snapshot();
  context.on('page', page => {
    let blocked: SsrfBlockedError | undefined;
    const pending = new Set<Promise<void>>();
    function check(response: Response) {
      const request = response.request();
      if (!request.isNavigationRequest()) return;
      try { if (request.frame() !== page.mainFrame()) return; }
      catch { return; /* A popup may not have a frame yet. */ }
      const url = new URL(response.url());
      if (inSourceScope(() => isTrustedSourceOrigin(url))) return;
      const task = response.serverAddr().then(address => {
        if (!address || !isInternalAddress(address.ipAddress)) return;
        blocked ??= new SsrfBlockedError(`internal document address not allowed: ${url.host} (${address.ipAddress})`);
        void page.close().catch(() => {});
      }, () => { /* Closing the page can cancel the address check. */ });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    }
    page.on('response', check);

    async function checked() {
      while (pending.size) await Promise.all(pending);
      if (blocked) throw blocked; // failure-class: operational
    }

    // A response check and the corresponding navigation or capture operation
    // can finish in either order. Report the address decision before returning.
    function guard<Args extends unknown[], Result>(action: (...args: Args) => Promise<Result>) {
      return async (...args: Args): Promise<Result> => {
        await checked();
        try {
          return await action.apply(page, args);
        } finally {
          await checked();
        }
      };
    }
    page.goto = guard(page.goto);
    page.reload = guard(page.reload);
    page.waitForNavigation = guard(page.waitForNavigation);
    page.waitForURL = guard(page.waitForURL);
    page.waitForLoadState = guard(page.waitForLoadState);
    page.content = guard(page.content);
    page.evaluate = guard(page.evaluate) as Page['evaluate'];
    page.evaluateHandle = guard(page.evaluateHandle as (...args: unknown[]) => Promise<unknown>) as Page['evaluateHandle'];
    page.screenshot = guard(page.screenshot);
  });
}
