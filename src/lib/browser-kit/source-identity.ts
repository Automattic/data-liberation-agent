import type { Browser, BrowserContext, BrowserContextOptions, Page, Route } from 'playwright';
import { refuseSourcePage } from './source-document-address.js';
import { proxiedContexts, startSourceProxy } from './source-proxy.js';
import { SsrfBlockedError } from '../source-address.js';
import { attributeSourceDevice, continueSourceRoute, fetchSourceRoute, governSourceContext, sourceGovernorFor, sourceNavigationHeaders } from './source-traffic.js';
import { SourceBlockedClientError, declaredIdentityRefused, isSourceTransportThrottle, type SourceRequestGovernors } from '../source-request-governor.js';
import { installProbeIntrinsics } from './probe-intrinsics.js';

/** Shared identity for Node-side HTTP requests to source sites (not browser device profiles). */
export const SOURCE_USER_AGENT = 'Mozilla/5.0 (compatible; DataLiberation/1.0)';

/**
 * Desktop browser identity for Node-side fetches that stand in for a browser
 * load: a render dependency the crawler fetches because the browser did not.
 * Font services (Google Fonts) choose a stylesheet's face formats from the
 * user agent and hand an unknown client legacy TTF faces; the stored sheet
 * must be the one a visitor's browser receives.
 */
export const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36';

/**
 * The User-Agent of a Node-side request to a source origin: the declared
 * identity, or the browser identity inside a governed request to an origin
 * that refused the declared one (`SourceRequestGovernor.declaredIdentityRefused`).
 */
export function sourceUserAgent(): string {
  return declaredIdentityRefused() ? BROWSER_USER_AGENT : SOURCE_USER_AGENT;
}

/**
 * DLA's Accept header for image requests, independent of Chromium's codecs.
 * Format-negotiating CDNs (Wix, Squarespace, Cloudinary f_auto, imgix
 * auto=format, Photon) choose the served encoding from it; without it they
 * fall back to the legacy/original format, which can be 100x larger.
 * Exclude JPEG XL: portable image verification does not support that format.
 */
export const BROWSER_IMAGE_ACCEPT =
  'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8';

/**
 * Context policy for every browser context that loads a source page. Capture
 * evaluates its own code inside the page (DOMParser, eval-based probes), and a
 * source CSP such as `require-trusted-types-for 'script'` would block those
 * sinks. Bypassing CSP keeps the page's policy from blocking capture-side
 * evaluation; the page still loads the markup and resources it authored.
 * Service workers are blocked so every source pass (capture, reference,
 * inspection) loads the same network-served document: a registration that
 * fails (for example a 404 `/sw.js`) must not reject in only one of them.
 */
export const SOURCE_CONTEXT_POLICY = { bypassCSP: true, serviceWorkers: 'block' } as const satisfies BrowserContextOptions;

/** Configure Chromium itself, not just context headers (Chromium adds hints later).
 * Every page is configured before its first request, including popups. Routing is
 * also a barrier for pages created by the browser rather than context.newPage().
 */
export async function installSourceIdentity(context: BrowserContext, options: BrowserContextOptions): Promise<void> {
  const userAgent = options.userAgent;
  if (!userAgent) return;
  const chrome = userAgent.match(/(?:Chrome|Chromium)\/([\d.]+)/);
  const mobile = /Mobile|Android|iPhone|iPad/.test(userAgent);
  const platform = /iPhone|iPad/.test(userAgent) ? 'iOS' : /Android/.test(userAgent) ? 'Android' : /Windows/.test(userAgent) ? 'Windows' : /Macintosh/.test(userAgent) ? 'macOS' : 'Linux';
  const brands = chrome ? [
    { brand: 'Not_A Brand', version: '99' },
    { brand: 'Chromium', version: chrome[1].split('.')[0] },
    { brand: 'Google Chrome', version: chrome[1].split('.')[0] },
  ] : [];
  const metadata = {
    brands,
    fullVersionList: brands.map(entry => ({ ...entry, version: entry.brand === 'Not_A Brand' ? '99.0.0.0' : chrome![1] })),
    fullVersion: chrome?.[1] ?? '', platform, mobile,
    architecture: /Android|iPhone|iPad/.test(userAgent) ? 'arm' : 'x86',
    bitness: '64', model: userAgent.match(/Android[^;]*;\s*([^;)]+?)(?: Build\/[^;)]+)?\)/)?.[1] ?? '',
    platformVersion: platform === 'Windows' ? '10.0.0' : (userAgent.match(/(?:Android |Mac OS X |(?:iPhone )?OS )([\d_\.]+)/)?.[1] ?? '').replaceAll('_', '.'),
    wow64: false,
  };
  // After a navigation Chromium applies the overrides of the session attached
  // last, so every session on this context declares the identity. One that did
  // not would return the page to the browser's own platform (#3137).
  const { newCDPSession } = context;
  context.newCDPSession = async target => {
    const session = await newCDPSession.call(context, target);
    await session.send('Network.setUserAgentOverride', {
      userAgent,
      acceptLanguage: options.locale ?? 'en-US',
      platform: platform === 'iOS' ? 'iPhone' : platform === 'macOS' ? 'MacIntel' : platform === 'Windows' ? 'Win32' : platform === 'Android' ? 'Linux armv8l' : 'Linux x86_64',
      // Omitting metadata disables Chromium's UA hints for WebKit identities.
      ...(chrome ? { userAgentMetadata: metadata } : {}),
    });
    return session;
  };
  const configured = new WeakMap<Page, Promise<void>>();
  const configure = (page: Page): Promise<void> => {
    let pending = configured.get(page);
    if (!pending) {
      pending = (async () => {
        // Keep the session alive for the target's lifetime.
        await context.newCDPSession(page);
      })();
      configured.set(page, pending);
    }
    return pending;
  };
  const ownedPages = new WeakSet<Page>();
  context.on('page', page => {
    page.once('domcontentloaded', () => { void configure(page).catch(() => {}); });
  });
  const newPage = context.newPage.bind(context);
  context.newPage = async () => {
    const page = await newPage();
    ownedPages.add(page);
    await configure(page);
    return page;
  };
  await context.route('**/*', async route => {
    try { await applyIdentity(route); }
    catch (error) {
      if (error instanceof SsrfBlockedError && route.request().isNavigationRequest()) {
        let frame;
        try { frame = route.request().frame(); } catch { /* A popup may not have a frame yet. */ }
        if (frame && !frame.parentFrame()) refuseSourcePage(frame.page());
      }
      if (error instanceof SourceBlockedClientError || error instanceof SsrfBlockedError) {
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      // Closing the page or context mid-request already handled this route;
      // for any other failure the request proceeds rather than stalling.
      await route.fallback().catch(() => {});
    }
  });
  async function applyIdentity(route: Route): Promise<void> {
    let page: Page | undefined;
    try { page = route.request().frame().page(); } catch { /* Popup navigation precedes its frame. */ }
    if (page) await configure(page);
    const headers = await route.request().allHeaders();
    if (!chrome) {
      for (const name of Object.keys(headers)) if (name.toLowerCase().startsWith('sec-ch-ua')) delete headers[name];
    } else {
      // The initial request of a popup may have been assembled before the CDP
      // override. Supply the same metadata-derived headers for that request.
      const serialize = (entries: typeof brands) => entries.map(entry => `"${entry.brand}";v="${entry.version}"`).join(', ');
      const highHints: Record<string, string> = {
        'sec-ch-ua-full-version-list': serialize(metadata.fullVersionList),
        'sec-ch-ua-full-version': JSON.stringify(metadata.fullVersion),
        'sec-ch-ua-platform-version': JSON.stringify(metadata.platformVersion),
        'sec-ch-ua-arch': JSON.stringify(metadata.architecture),
        'sec-ch-ua-bitness': JSON.stringify(metadata.bitness),
        'sec-ch-ua-model': JSON.stringify(metadata.model),
        'sec-ch-ua-wow64': '?0',
        'sec-ch-ua-form-factors': mobile ? '"Mobile"' : '"Desktop"',
      };
      for (const name of Object.keys(headers)) if (name.startsWith('sec-ch-ua')) {
        delete headers[name];
        if (highHints[name]) headers[name] = highHints[name];
      }
      headers['sec-ch-ua'] = brands.map(entry => `"${entry.brand}";v="${entry.version}"`).join(', ');
      headers['sec-ch-ua-mobile'] = mobile ? '?1' : '?0';
      headers['sec-ch-ua-platform'] = JSON.stringify(platform);
    }
    if (route.request().resourceType() === 'image') headers.accept = BROWSER_IMAGE_ACCEPT;
    // A platform-declared navigation needs headers Chromium owns (Sec-Fetch-*),
    // which a continued request cannot override.
    if (!page || !ownedPages.has(page) || sourceNavigationHeaders(route.request())) {
      // Popup main requests have no target yet. Fetch with the context's cookies
      // and explicit identity instead of allowing Chromium to add native hints.
      const response = await fetchSourceRoute(route, { headers, maxRedirects: 0 }, 4, context).catch(async error => {
        if (!sourceGovernorFor(context, route.request().url()) || !isSourceTransportThrottle(error)) throw error; // failure-class: operational
        await route.abort('connectionreset').catch(() => {});
        return undefined;
      });
      if (!response) return;
      try { await route.fulfill({ response }); }
      finally { await response.dispose(); }
    } else await continueSourceRoute(route, context, { headers });
  }
  if (!chrome) await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'userAgentData', { configurable: true, get: () => undefined });
    Object.defineProperty(Navigator.prototype, 'vendor', { configurable: true, get: () => 'Apple Computer, Inc.' });
  });
}

/**
 * Playwright leaves calls in flight on a killed renderer (out of memory, say)
 * pending forever. Closing the page rejects them, so the caller can retry.
 */
export function closeCrashedPages(context: BrowserContext): void {
  context.on('page', page => page.once('crash', () => { void page.close().catch(() => {}); }));
}

/** Source contexts must use this factory, not just spread identity options. */
export async function createSourceContext(browser: Browser, options: BrowserContextOptions = {}, traffic?: { governors?: SourceRequestGovernors; sourceUrl: string; sourceTelemetry?: import('../../platform/types.js').Platform['sourceTelemetry'] }): Promise<BrowserContext> {
  // A shared browser can outlive the caller's trusted-origin scope. Bind
  // the policy to this context rather than inheriting a different run's scope.
  const { close, ...proxy } = await startSourceProxy();
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ ...options, ...SOURCE_CONTEXT_POLICY, proxy });
    proxiedContexts.add(context);
    context.once('close', close);
    closeCrashedPages(context);
    const governors = traffic?.governors;
    const sourceUrl = traffic?.sourceUrl ?? options.baseURL;
    await installProbeIntrinsics(context);
    await installSourceIdentity(context, options);
    // Last registered runs first: block telemetry before identity routing can continue it.
    if (governors && sourceUrl) {
      await governSourceContext(context, governors, sourceUrl, traffic?.sourceTelemetry);
      attributeSourceDevice(context, options.isMobile ? 'mobile' : 'desktop');
    }
    return context;
  } catch (error) {
    close();
    await context?.close().catch(() => {});
    throw error; // failure-class: operational
  }
}

/** Like browser.newPage, but with context-wide source identity and page-owned cleanup. */
export async function createSourcePage(browser: Browser, options: BrowserContextOptions): Promise<Page> {
  const context = await createSourceContext(browser, options);
  try {
    const page = await context.newPage();
    page.once('close', () => { void context.close().catch(() => {}); });
    return page;
  } catch (error) {
    await context.close().catch(() => {});
    throw error; // failure-class: operational
  }
}
