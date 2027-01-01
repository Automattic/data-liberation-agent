import type { APIResponse, BrowserContext, Page } from 'playwright';
import { isInternalAddress, isTrustedSourceOrigin, SsrfBlockedError } from '../source-address.js';
import { hasSourceProxy, SOURCE_PROXY_DENIAL } from './source-proxy.js';

/** Defense in depth for request helpers used with a caller-owned, direct context. */
export async function checkSourceResponse(response: APIResponse, context: BrowserContext): Promise<APIResponse> {
  // Proxied connections have already been checked before dialing. serverAddr()
  // can report the local proxy, not the address of the origin.
  if (hasSourceProxy(context)) {
    const url = new URL(response.url());
    // HTTPS is opaque to the proxy, so its headers cannot signal proxy denial.
    if (url.protocol !== 'http:' || response.headers()[SOURCE_PROXY_DENIAL] !== '1') return response;
    await response.dispose().catch(() => {});
    throw new SsrfBlockedError(`internal destination not allowed: ${url.host}`); // failure-class: operational
  }
  const url = new URL(response.url());
  if (isTrustedSourceOrigin(url)) return response;
  const address = await response.serverAddr();
  if (address && isInternalAddress(address.ipAddress)) {
    await response.dispose().catch(() => {});
    throw new SsrfBlockedError(`internal response address not allowed: ${url.host} (${address.ipAddress})`); // failure-class: operational
  }
  return response;
}

export function refuseSourcePage(page: Page): void {
  void page.close().catch(() => {});
}
