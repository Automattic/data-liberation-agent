import { preserveProxyBrowserCache, sourceProxyPorts, startSourceProxy } from './source-proxy.js';
import { createSourceContext } from './source-identity.js';
import { attributeSourceDocuments } from './source-traffic.js';
export { createSourceContext, createSourcePage } from './source-identity.js';
import { withTimeout } from '../concurrency.js';
import { trackCaptureBrowser } from '../capture-memory.js';
import { assertPublicHttpUrl } from '../media-fetch/safe-fetch.js';

type PwPage = { close(): Promise<void> };

const CLOSE_TIMEOUT_MS = 3_000;
const CREATE_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 60_000;
const IDENTITY_TIMEOUT_MS = 5_000;

type PwBrowser = {
  contexts(): Array<{ newPage(): Promise<PwPage> }>;
  newContext(opts?: Record<string, unknown>): Promise<{ newPage(): Promise<PwPage> }>;
  close(): Promise<void>;
  isConnected(): boolean;
};

export async function getPlaywright(): Promise<typeof import('playwright')> {
  try {
    return await import('playwright');
  } catch {
    throw new Error(
      'Playwright is required but is not installed. ' +
        'Run `npm install playwright` and `npx playwright install chromium` to set it up.'
    );
  }
}

type PwBrowserRaw = Awaited<ReturnType<(typeof import('playwright'))['chromium']['launch']>>;
type ChromiumLaunchOptions = NonNullable<Parameters<(typeof import('playwright'))['chromium']['launch']>[0]>;

// Keep capture traffic on the forward proxy, including loopback requests.
const CHROMIUM_ARGS = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
  '--proxy-bypass-list=<-loopback>',
];
// Keep the proxy pool as wide as the direct connection pool.
const PROXY_POOL = 'TcpSocketPoolProxyLimit:TcpSocketPoolProxyLimitNormal/256/TcpSocketPoolProxyLimitWebSocket/256';

/** Launch Chromium with the capture browser policy. Every launch goes through here. */
export async function launchChromium(options: ChromiumLaunchOptions = {}): Promise<PwBrowserRaw> {
  const pw = await getPlaywright();
  const proxy = await startSourceProxy();
  try {
    const args = options.args ?? [];
    const features = args.filter(arg => arg.startsWith('--enable-features=')).map(arg => arg.slice('--enable-features='.length));
    const extraArgs = args.filter(arg => !/^--(?:enable-features=|proxy-|no-proxy-server)/.test(arg));
    const browser = await pw.chromium.launch({
      ...options,
      proxy: proxy.proxy,
      args: [...extraArgs, ...CHROMIUM_ARGS, `--proxy-server=${proxy.proxy.server}`, `--enable-features=${[...features, PROXY_POOL].join(',')}`],
    });
    sourceProxyPorts.set(browser, proxy.port);
    preserveProxyBrowserCache(browser);
    browser.once?.('disconnected', proxy.close);
    trackCaptureBrowser(browser);
    return browser;
  } catch (error) {
    proxy.close();
    throw error; // failure-class: operational
  }
}

export interface ConnectBrowserOpts {
  headed?: boolean;
}

/**
 * Open a fresh Playwright Chromium browser. Caller owns context/page creation and cleanup. Use launchBrowser()
 * instead if you just want a page to scrape one-off.
 */
export async function connectBrowser(opts: ConnectBrowserOpts): Promise<PwBrowserRaw> {
  return await launchChromium({ headless: !opts.headed });
}

/**
 * The desktop browser identity a source page is loaded with: the browser's own
 * user agent, with the headless marker removed. Playwright's headless Chromium
 * announces itself as `HeadlessChrome/<version>`, and anti-bot challenges
 * (Cloudflare `cf-mitigated: challenge`) refuse it outright, so a page that
 * serves real visitors returns a 403 to capture. Mobile capture already loads as
 * a real device (iPhone 17); this is the desktop counterpart.
 *
 * The version and platform stay the bundled browser's own, so the identity never
 * goes stale. A user agent without the marker (a real Chrome over CDP) is left
 * alone, and a browser that cannot report its user agent gets no override.
 */
export function desktopUserAgent(nativeUserAgent: string): string | undefined {
  return nativeUserAgent.includes('HeadlessChrome/')
    ? nativeUserAgent.replace('HeadlessChrome/', 'Chrome/')
    : undefined;
}

type CdpCapableBrowser = {
  newBrowserCDPSession?(): Promise<{
    send(method: 'Browser.getVersion'): Promise<{ userAgent: string }>;
    detach(): Promise<void>;
  }>;
};

type SourceBrowserIdentity = { locale: string; userAgent?: string };
const desktopContexts = new WeakMap<object, Promise<SourceBrowserIdentity>>();

/**
 * Context options that give a desktop page a real desktop-browser identity.
 * Pass to createSourceContext/createSourcePage for every source load, so
 * discovery, capture and comparison all present the same browser. Resolved
 * once per browser and never throws. An explicit locale keeps Accept-Language
 * and navigator.language consistent even when the user agent is overridden.
 */
export function desktopContextOptions(browser: object): Promise<SourceBrowserIdentity> {
  let pending = desktopContexts.get(browser);
  if (!pending) {
    pending = (async () => {
      const defaults = { locale: 'en-US' };
      try {
        const cdp = browser as CdpCapableBrowser;
        if (typeof cdp.newBrowserCDPSession !== 'function') return defaults;
        const session = await withTimeout(
          cdp.newBrowserCDPSession(),
          IDENTITY_TIMEOUT_MS,
          'cdp session',
          (late) => void late.detach().catch(() => {})
        );
        try {
          const { userAgent } = await withTimeout(
            session.send('Browser.getVersion'),
            IDENTITY_TIMEOUT_MS,
            'browser version'
          );
          const desktop = desktopUserAgent(userAgent) ?? userAgent;
          return desktop ? { ...defaults, userAgent: desktop } : defaults;
        } finally {
          await session.detach().catch(() => {});
        }
      } catch {
        return defaults;
      }
    })();
    desktopContexts.set(browser, pending);
  }
  return pending;
}

/**
 * The subset of `context.storageState()`'s return value we carry between
 * contexts. Matches Playwright's own shape so it can be spread straight into
 * `newContext({ storageState })`.
 */
export interface SourceStorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

type SessionCapableBrowser = {
  newContext(opts?: Record<string, unknown>): Promise<{
    newPage(): Promise<{
      goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
      route?: import('playwright').Page['route'];
    }>;
    storageState(): Promise<SourceStorageState>;
    close(): Promise<void>;
  }>;
};

const HARVEST_TIMEOUT_MS = 30_000;
const STORAGE_STATE_TIMEOUT_MS = 10_000;

/**
 * One harvested session per origin, for the life of this process. Some
 * sources establish an authenticated session at the ENTRY URL only — the URL
 * carries a token, the server answers with `Set-Cookie`, and every other
 * route/asset on the origin requires it. Keyed by origin (not by the exact
 * URL) so every context this run creates — parallel capture workers,
 * discovery, comparison, a browser restarted mid-run — reuses ONE harvest
 * instead of each re-navigating the entry URL cold.
 */
const sourceSessions = new Map<string, Promise<SourceStorageState | null>>();

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function harvestSourceSession(
  browser: SessionCapableBrowser,
  entryUrl: string,
  origin: string,
  publicUrlsOnly: boolean,
  governors?: import('../source-request-governor.js').SourceRequestGovernors
): Promise<SourceStorageState | null> {
  let pending = sourceSessions.get(origin);
  if (!pending) {
    pending = (async () => {
      let context: Awaited<ReturnType<SessionCapableBrowser['newContext']>> | undefined;
      try {
        if (publicUrlsOnly) assertPublicHttpUrl(entryUrl);
        context = await createSourceContext(browser as unknown as import('playwright').Browser, await desktopContextOptions(browser), { governors, sourceUrl: entryUrl });
        attributeSourceDocuments(context as import('playwright').BrowserContext, 'session');
        const page = await context.newPage();
        if (publicUrlsOnly) {
          if (!page.route) throw new Error('Public source harvest requires request routing');
          await page.route('**/*', async route => {
            try { assertPublicHttpUrl(route.request().url()); }
            catch { await route.abort(); return; }
            await route.fallback();
          });
        }
        await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: HARVEST_TIMEOUT_MS });
        // Reading localStorage evaluates in the page, which never returns
        // while the page blocks its own main thread.
        const state = await withTimeout(context.storageState(), STORAGE_STATE_TIMEOUT_MS, 'session storage state');
        const hasSession =
          state.cookies.length > 0 || state.origins.some((o) => o.localStorage.length > 0);
        return hasSession ? state : null;
      } catch {
        return null;
      } finally {
        if (context) await withTimeout(context.close(), CLOSE_TIMEOUT_MS, 'session context close').catch(() => {});
      }
    })();
    sourceSessions.set(origin, pending);
  }
  return pending;
}

/**
 * Context options carrying the source's desktop identity and, when its
 * origin gates itself behind an entry-URL session (a tokenized share link, a
 * preview-protected host), that session. The first call for an origin
 * navigates `entryUrl` once to harvest whatever the origin set; every later
 * call — a different context, a different browser instance after a restart,
 * any of this run's parallel workers — reuses that harvest rather than
 * navigating again. Best-effort and never throws: a source that never gates
 * itself, or a harvest that fails, resolves to plain desktop identity, so
 * behavior is unchanged from before this existed.
 *
 * Pass to createSourceContext/createSourcePage for every source load,
 * alongside (or in place of) {@link desktopContextOptions}.
 * Public-source callers pass `publicUrlsOnly` so a new session harvest applies
 * the same request guard before its first navigation, not only on later pages.
 */
export async function sourceContextOptions(
  browser: object,
  entryUrl: string,
  options: { publicUrlsOnly?: boolean; governors?: import('../source-request-governor.js').SourceRequestGovernors } = {}
): Promise<SourceBrowserIdentity & { storageState?: SourceStorageState }> {
  const origin = originOf(entryUrl);
  const [identity, session] = await Promise.all([
    desktopContextOptions(browser),
    origin ? harvestSourceSession(browser as SessionCapableBrowser, entryUrl, origin, options.publicUrlsOnly === true, options.governors) : null,
  ]);
  return session ? { ...identity, storageState: session } : identity;
}

/**
 * Harvest the session for `entryUrl` itself before anything else requests it.
 * A tokenized link can set its session on a redirect that drops the token, so
 * a harvest started later from the redirected URL never sees the token. The
 * browser follows that redirect with its own cookie handling, and later calls
 * for the same origin reuse the result. Best-effort and never throws.
 */
export async function establishSourceSession(
  entryUrl: string,
  options: { publicUrlsOnly?: boolean; governors?: import('../source-request-governor.js').SourceRequestGovernors } = {}
): Promise<void> {
  const origin = originOf(entryUrl);
  if (!origin || sourceSessions.has(origin)) return;
  let browser: PwBrowserRaw | undefined;
  try {
    browser = await connectBrowser({});
    await sourceContextOptions(browser, entryUrl, options);
  } catch {
    // A failed harvest leaves capture on its existing path.
  } finally {
    await browser?.close().catch(() => {});
  }
}

/**
 * The `Cookie` header value already harvested for `origin`, or undefined
 * when nothing has been harvested for it (yet, or ever). Read-only — unlike
 * {@link sourceContextOptions}, this never triggers a harvest itself, so a
 * caller with no browser to drive (the media downloader) can ask "do we
 * already hold credentials for this exact origin" without launching one.
 *
 * Origin-EXACT by construction: a caller must look this up again for each
 * redirect hop's own origin rather than reusing one lookup across hops, or a
 * cookie meant for the source origin would follow a redirect off it.
 */
export async function sourceSessionCookieHeader(origin: string): Promise<string | undefined> {
  const pending = sourceSessions.get(origin);
  if (!pending) return undefined;
  const state = await pending.catch(() => null);
  if (!state || state.cookies.length === 0) return undefined;
  return state.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

/** Test-only: clear the harvested-session cache between isolated test runs. */
export function __resetSourceSessionsForTests(): void {
  sourceSessions.clear();
}

export async function launchBrowser(opts: { headed?: boolean }): Promise<{
  browser: PwBrowser;
  page: unknown;
  close: () => Promise<void>;
}> {
  const raw = await withTimeout(
    connectBrowser(opts),
    CONNECT_TIMEOUT_MS,
    'browser connect',
    (late) => {
      void withTimeout(late.close(), CLOSE_TIMEOUT_MS, 'late browser close').catch(() => {});
    }
  );
  const browser = raw as unknown as PwBrowser;

  const newContext = async () =>
    withTimeout(
      createSourceContext(raw, await desktopContextOptions(raw)),
      CREATE_TIMEOUT_MS,
      'context create'
    );
  let page: PwPage;
  try {
    const ctx = await newContext();
    // Close a page that materializes after the deadline.
    const pending = ctx.newPage();
    page = await withTimeout(pending, CREATE_TIMEOUT_MS, 'page create', (late) => {
      void late.close().catch(() => {});
    });
  } catch (err) {
    await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, 'browser close').catch(() => {});
    throw err;
  }

  return {
    browser,
    page,
    close: async () => {
      await withTimeout(page.close(), CLOSE_TIMEOUT_MS, 'page close').catch(() => {});
      await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, 'browser close').catch(() => {});
    },
  };
}
