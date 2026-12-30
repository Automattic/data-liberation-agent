import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrowserContext, BrowserContextOptions } from 'playwright';
import { parseCookie } from 'undici';
import { assertPublicHttpUrl } from '../source-address.js';
import { requestSourceHttp } from '../media-fetch/source-http.js';

const sessions = new WeakMap<BrowserContext, {
  run: ReturnType<typeof AsyncLocalStorage.snapshot>;
  options: BrowserContextOptions;
}>();

export function rememberSourceSession(context: BrowserContext, options: BrowserContextOptions): void {
  sessions.set(context, { run: AsyncLocalStorage.snapshot(), options });
}

type RequestOptions = { method?: string; headers?: Record<string, string>; timeout?: number; body?: Buffer | null };

/** Fetch with the browser's session, using the checked Node transport. */
export function requestSourceDocument(context: BrowserContext, url: string, options: RequestOptions) {
  const session = sessions.get(context);
  return session ? session.run(acquire, context, url, options) : acquire(context, url, options);
}

async function acquire(context: BrowserContext, url: string, options: RequestOptions) {
  const target = assertPublicHttpUrl(url);
  const headers = new Headers(options.headers);
  for (const name of ['host', 'connection', 'content-length', 'accept-encoding']) headers.delete(name);
  if (!headers.has('cookie')) {
    const cookies = await context.cookies(url);
    if (cookies.length) headers.set('cookie', cookies.map(({ name, value }) => `${name}=${value}`).join('; '));
  }
  const contextOptions = sessions.get(context)?.options;
  const userAgent = contextOptions?.userAgent;
  if (userAgent && !headers.has('user-agent')) headers.set('user-agent', userAgent);
  const signal = options.timeout === 0 ? undefined : AbortSignal.timeout(Math.ceil(options.timeout ?? 30_000));
  headers.set('accept-encoding', 'gzip, deflate, br');
  const response = await requestSourceHttp(target, {
    method: options.method ?? 'GET', headers: Object.fromEntries(headers), signal,
    body: options.body,
  }, contextOptions?.ignoreHTTPSErrors);
  // A response can fail while its cookies are installed, before a body reader
  // attaches. The body methods still observe the stream error.
  response.body.on('error', () => {});
  const entries = Object.entries(response.headers).flatMap(([name, value]) =>
    value === undefined ? [] : (Array.isArray(value) ? value : [value]).map(item => ({ name, value: item })),
  );
  for (const { name, value } of entries) {
    if (name !== 'set-cookie') continue;
    const cookie = parseCookie(value);
    if (!cookie) continue;
    const domain = cookie.domain?.replace(/^\./, '').toLowerCase();
    if (domain && target.hostname !== domain && !target.hostname.endsWith(`.${domain}`)) continue;
    const path = cookie.path?.startsWith('/') ? cookie.path : target.pathname.slice(0, target.pathname.lastIndexOf('/')) || '/';
    const expires = cookie.maxAge !== undefined ? Math.max(1, Date.now() / 1000 + cookie.maxAge) :
      cookie.expires instanceof Date ? cookie.expires.getTime() / 1000 : cookie.expires;
    await context.addCookies([{
      name: cookie.name, value: cookie.value,
      domain: domain ? `.${domain}` : target.hostname, path,
      expires, httpOnly: cookie.httpOnly, secure: cookie.secure, sameSite: cookie.sameSite,
    }]).catch(() => { /* Chromium can reject a cookie outside its cookie policy. */ });
  }
  let body: Promise<Buffer> | undefined;
  const bytes = () => body ??= response.body.arrayBuffer().then(Buffer.from);
  return {
    ok: () => response.statusCode >= 200 && response.statusCode < 300,
    status: () => response.statusCode,
    headers: () => Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [
      name, Array.isArray(value) ? value.join(name === 'set-cookie' ? '\n' : ', ') : value ?? '',
    ])),
    headersArray: () => entries,
    body: bytes, text: async () => (await bytes()).toString('utf8'),
    dispose: async () => { if (!body) await response.body.dump({ limit: 64 * 1024 }).catch(() => {}); },
  };
}
