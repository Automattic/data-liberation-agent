//
// SSRF guard + size-bounded fetch
// ================================
// Every downloader in this project pulls URLs parsed out of arbitrary
// third-party source HTML/CSS (font `src`, logo `<img>`, `<img>`/`url()`
// media references). Those URLs are attacker-controlled: a malicious source
// site can point a font/logo/media URL at an internal address
// (`http://169.254.169.254/...`, `http://localhost/...`, `http://10.0.0.1/...`)
// to make our fetcher exfiltrate cloud metadata or probe an internal network
// (SSRF), or 302-redirect a public URL to an internal host, or return a
// multi-gigabyte body to OOM the process / fill the disk.
//
// `assertPublicHttpUrl(url)` rejects non-http(s) schemes and internal hosts.
// `safeFetch(url, opts)` re-checks on every redirect (manual follow, capped),
// and enforces a max body size via Content-Length pre-check AND a running
// byte counter while reading. Every source-derived download path routes
// through here.
//
// Caller-vouched origins (the capture context) are the one exception: the
// caller that owns the source — a local development site on its own machine —
// can name the origin(s) it vouches for, and exactly those origins bypass the
// internal-host checks. The decision lives here and nowhere else, keyed on
// exact `URL.origin` equality; every caller of the guard reaches it through
// the context set by {@link runWithTrustedOrigins}, not a global or an
// environment variable. Redirects re-run the same check per hop, so a trusted
// origin that redirects to another internal host is still blocked.
//
import { sourceRequestContext, type SourceRequestGovernors, type SourceRequestCategory } from '../source-request-governor.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { sourceUserAgent } from '../browser-kit/source-identity.js';

/** The empty trust set every run starts with. Never mutated. */
const NO_TRUSTED_ORIGINS: ReadonlySet<string> = new Set();

/**
 * The capture context: origins the current run's caller vouched for, visible
 * to every guard check made under {@link runWithTrustedOrigins} — capture,
 * media, screenshots, sitemap, HTTP acquisition, inspect, source navigation
 * and browser request routing alike. Scoped to the async execution of one
 * run, never a module global.
 */
const trustedOriginsStore = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Normalize caller-supplied vouched origins to exact `URL.origin` strings.
 * Each entry must be an absolute http(s) URL (`http://localhost:8884/`); its
 * origin (scheme, host, port) is what the guard compares against. Throws on a
 * malformed entry so a caller learns about it before any work starts.
 */
export function normalizeTrustedOrigins( origins: readonly string[] | undefined ): ReadonlySet<string> {
	if ( origins === undefined || origins.length === 0 ) return NO_TRUSTED_ORIGINS;
	const trusted = new Set<string>();
	for ( const raw of origins ) {
		let parsed: URL;
		try {
			parsed = new URL( raw );
		} catch {
			// A malformed entry is a caller input bug, rejected before any work starts.
			throw new Error( `trustedOrigins entry is not a valid URL: ${ JSON.stringify( String( raw ) ) }` ); // failure-class: programmer
		}
		if ( parsed.protocol !== 'http:' && parsed.protocol !== 'https:' ) {
			throw new Error( `trustedOrigins entry must be an http(s) URL: ${ JSON.stringify( String( raw ) ) }` ); // failure-class: programmer
		}
		trusted.add( parsed.origin );
	}
	return trusted;
}

/**
 * Run `fn` with `origins` vouched for by the caller. Every
 * {@link assertPublicHttpUrl} check inside `fn` — the entry URL, discovered
 * routes, subresources, media, sitemap, browser request routing and every
 * redirect hop — allows exactly these origins through the internal-host
 * checks and nothing else. An empty or undefined list runs `fn` unchanged,
 * so default behavior is byte-for-byte identical.
 */
export function runWithTrustedOrigins<T>( origins: readonly string[] | undefined, fn: () => T ): T {
	const trusted = normalizeTrustedOrigins( origins );
	if ( trusted.size === 0 ) return fn();
	return trustedOriginsStore.run( trusted, fn );
}

/** The origins vouched for in the current (async) capture context, if any. */
function currentTrustedOrigins(): ReadonlySet<string> {
	return trustedOriginsStore.getStore() ?? NO_TRUSTED_ORIGINS;
}

/** Max bytes any single download may produce. Bounds OOM (buffered) + disk-fill (streamed). */
export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
/** Max redirects to follow before giving up. */
export const MAX_REDIRECTS = 5;
/** Default per-request timeout. */
const DEFAULT_TIMEOUT_MS = 30_000;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

export class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Parse a host string into its literal-IP form when it is one, else null.
 * Strips IPv6 brackets. Returns the normalized string for range checks.
 */
function literalIp(host: string): { kind: 'ipv4' | 'ipv6'; value: string } | null {
  let h = host;
  // IPv6 in URL form is bracketed: [::1], [fe80::1]
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  // Strip a zone id (fe80::1%eth0)
  const pct = h.indexOf('%');
  if (pct >= 0) h = h.slice(0, pct);

  // IPv4: four dotted decimal octets.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map((p) => Number(p));
    if (parts.every((n) => n >= 0 && n <= 255)) return { kind: 'ipv4', value: h };
  }
  // IPv6: contains a colon and only hex/colon chars (best-effort literal detection).
  if (h.includes(':') && /^[0-9a-fA-F:]+$/.test(h)) {
    return { kind: 'ipv6', value: h.toLowerCase() };
  }
  return null;
}

/** Is a literal IPv4 address in a loopback / private / link-local / unspecified range? */
function isInternalIpv4(ip: string): boolean {
  const [a, b] = ip.split('.').map((p) => Number(p));
  if (a === 0) return true; // 0.0.0.0/8 "this network" (incl. 0.0.0.0)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (incl. 169.254.169.254 metadata)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 carrier-grade NAT
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240/4 reserved
  return false;
}

/** Is a literal IPv6 address loopback / unique-local / link-local / unspecified / IPv4-mapped-internal? */
function isInternalIpv6(ip: string): boolean {
  const v = ip.toLowerCase();
  if (v === '::1') return true; // loopback
  if (v === '::' || v === '0:0:0:0:0:0:0:0') return true; // unspecified
  if (v.startsWith('fc') || v.startsWith('fd')) return true; // fc00::/7 unique-local
  if (v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  // IPv4-mapped (::ffff:a.b.c.d) — check the embedded v4.
  const mapped = v.match(/::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return isInternalIpv4(mapped[1]);
  return false;
}

/**
 * Throw {@link SsrfBlockedError} when `rawUrl` is not a fetchable PUBLIC
 * http(s) URL. Rejects:
 *   - non-http(s) schemes (file:, ftp:, data:, gopher:, etc.)
 *   - literal loopback/private/link-local/unspecified IPs (v4 + v6)
 *   - `localhost`, `*.local`, and bare single-label hostnames (no dot)
 *
 * One exception: an origin the caller vouched for via
 * {@link runWithTrustedOrigins} (its own machine — a local development site)
 * bypasses the internal-host checks, keyed on exact `URL.origin` equality
 * (scheme, host, port). Every redirect hop re-runs this function, so a
 * trusted origin that redirects to an untrusted internal host stays blocked.
 *
 * Hostname (non-literal) resolution is best-effort by design — we block the
 * literal-IP and localhost/.local/bare-host cases without a DNS lookup so the
 * check stays synchronous and side-effect-free. Returns the parsed URL.
 */
export function assertPublicHttpUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`unparseable URL: ${String(rawUrl).slice(0, 200)}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlockedError(`disallowed URL scheme "${url.protocol}" (only http/https)`);
  }

  // Caller-vouched origin (the capture context): a source the caller owns on
  // this machine. Exact origin equality only — another port, another loopback
  // host or an internal IP is still untrusted. Redirects re-check here.
  if (currentTrustedOrigins().has(url.origin)) {
    return url;
  }

  const host = url.hostname.toLowerCase();
  if (!host) {
    throw new SsrfBlockedError('URL has no host');
  }

  // Literal IP? Check it against the internal ranges directly.
  const lit = literalIp(host);
  if (lit) {
    const internal = lit.kind === 'ipv4' ? isInternalIpv4(lit.value) : isInternalIpv6(lit.value);
    if (internal) {
      throw new SsrfBlockedError(`internal/loopback IP address not allowed: ${host}`);
    }
    return url;
  }

  // Hostname (not a literal IP).
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new SsrfBlockedError(`loopback hostname not allowed: ${host}`);
  }
  if (host.endsWith('.local')) {
    throw new SsrfBlockedError(`mDNS/.local hostname not allowed: ${host}`);
  }
  // Bare single-label hostnames (no dot) resolve to internal names on most
  // networks (e.g. `intranet`, `metadata`, a container/service name). A real
  // public site always has a dot. Best-effort block.
  if (!host.includes('.')) {
    throw new SsrfBlockedError(`bare single-label hostname not allowed: ${host}`);
  }

  return url;
}

export interface SafeFetchOpts {
  /** null when the caller already owns admission and accounting. */
  governors?: SourceRequestGovernors | null;
  category?: SourceRequestCategory;
  attribution?: import('../source-request-governor.js').SourceRequestAttribution;
  /** Optional caller-owned admission check, before the initial request and every redirect hop. */
  authorizeUrl?: ( url: string ) => void;
  /** Per-request timeout in ms. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /**
   * Judge a body by whether it is arriving instead of by `timeoutMs`, which
   * then bounds only the wait for the response: a body is given up when no
   * bytes arrive for `idleMs`, or `maxMs` after the request started.
   */
  body?: { idleMs: number; maxMs: number };
  /** Max body bytes. Defaults to {@link MAX_DOWNLOAD_BYTES}. */
  maxBytes?: number;
  /** Max redirects to follow. Defaults to {@link MAX_REDIRECTS}. */
  maxRedirects?: number;
  /** Injected fetch (for tests). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /**
   * Called with each hop's own (post-redirect) origin, for headers that must
   * NOT survive a redirect off that origin — a session cookie harvested for
   * the entry URL's origin, say. Re-evaluated on every hop and merged over
   * `headers`, so a redirect to a different origin gets a fresh (typically
   * empty) result instead of the first hop's credentials.
   */
  headersForOrigin?: (
    origin: string
  ) => Record<string, string> | undefined | Promise<Record<string, string> | undefined>;
  /** Shared cancellation signal, checked for every redirect hop and body read. */
  signal?: AbortSignal;
}

export interface SafeFetchResult {
  /** Final (post-redirect) URL that produced the body. */
  finalUrl: string;
  /** HTTP status of the final response. */
  status: number;
  /** Response headers of the final response. */
  headers: Headers;
  /** The fully-read body, size-capped. */
  body: Buffer;
}

/**
 * SSRF-safe, size-bounded fetch. Validates the URL (and every redirect target)
 * with {@link assertPublicHttpUrl}, follows redirects manually (capped), and
 * enforces a max body size via Content-Length pre-check AND a running byte
 * counter while streaming. Throws {@link SsrfBlockedError} or
 * {@link BodyTooLargeError} on violation; other failures throw normally.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOpts = {}): Promise<SafeFetchResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const doFetch = opts.fetchImpl ?? fetch;
  let currentUrl = assertPublicHttpUrl(rawUrl).toString();
  const governors = opts.governors === null ? undefined : opts.governors ?? sourceRequestContext.getStore();
  const initialUrl = currentUrl;
  const budgetGovernor = governors?.forOrigin(initialUrl);
  const startedAt = Date.now();
  // The body's own limits replace `timeoutMs` once the response is here.
  const bodyWait = opts.body && new AbortController();
  const expire = () => bodyWait!.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  // Unreferenced, like `AbortSignal.timeout`: one left over after the body ended aborts nothing.
  let waiting = bodyWait && setTimeout(expire, timeoutMs).unref();
  const activeWait = !bodyWait && budgetGovernor?.hasCaptureDeadline ? new AbortController() : undefined;
  const cancel = activeWait && budgetGovernor!.scheduleTimeout(() => activeWait.abort(new DOMException('Source request timed out', 'TimeoutError')), timeoutMs);
  const timeout = bodyWait?.signal ?? activeWait?.signal ?? AbortSignal.timeout(timeoutMs);
  const requestSignal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const arrived = opts.body && (() => {
    clearTimeout(waiting);
    waiting = setTimeout(expire, Math.max(0, Math.min(opts.body!.idleMs, startedAt + opts.body!.maxMs - Date.now()))).unref();
  });

  // Hosts only: a redirect target's query can carry tokens.
  const redirectHosts = new Set<string>();

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      opts.authorizeUrl?.(currentUrl);
      const originHeaders = opts.headersForOrigin
        ? await opts.headersForOrigin(new URL(currentUrl).origin)
        : undefined;
      let res: Response;
      try {
        // The identity is read per attempt: a governed retry may switch it.
        const request = () => doFetch(currentUrl, {
          signal: requestSignal,
          redirect: 'manual',
          headers: { 'User-Agent': sourceUserAgent(), ...opts.headers, ...originHeaders },
        });
        const governor = currentUrl === initialUrl ? budgetGovernor : governors?.forOrigin(currentUrl);
        res = governor ? (await governor.run(request, { category: opts.category ?? 'document', signal: requestSignal, attribution: { ...opts.attribution, url: currentUrl } })).response : await request();
      } catch (error) {
        const expired = !opts.fetchImpl && error instanceof TypeError && (error.cause as TlsFailureCause | undefined)?.code === 'CERT_HAS_EXPIRED';
        const failure = withNetworkCause(error, expired ? await otherHostCertificate(currentUrl, requestSignal) : undefined);
        throw failure; // failure-class: operational
      }

      // Defensive header accessor — real fetch always supplies `headers`, but
      // test mocks may omit it. A missing header reads as null.
      const header = (name: string): string | null => {
        try {
          return res.headers?.get?.(name) ?? null;
        } catch {
          return null;
        }
      };

      // Manual redirect handling: re-validate every Location so a public URL
      // can't 302 to an internal host.
      if (res.status >= 300 && res.status < 400) {
        const location = header('location');
        // Drain the redirect body so the connection can be reused/closed.
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (!location) {
          throw new Error(`redirect ${res.status} with no Location header`);
        }
        const next = new URL(location, currentUrl).toString();
        redirectHosts.add(new URL(next).host);
        if (hop === maxRedirects) {
          // failure-class: operational
          throw new Error(`too many redirects (> ${maxRedirects}), to ${[...redirectHosts].join(', ')}`);
        }
        currentUrl = assertPublicHttpUrl(next).toString();
        continue;
      }

      // Content-Length pre-check (cheap reject before reading the body).
      const contentLength = header('content-length');
      if (contentLength) {
        const declared = Number(contentLength);
        if (Number.isFinite(declared) && declared > maxBytes) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new BodyTooLargeError(
            `response body ${declared} bytes exceeds max ${maxBytes} (Content-Length)`,
          );
        }
      }

      let body: Buffer;
      try {
        arrived?.();
        body = await readCapped(res, maxBytes, requestSignal, arrived);
      } catch (error) {
        throw withNetworkCause(error);
      }
      return { finalUrl: currentUrl, status: res.status, headers: res.headers, body };
    }

    // Unreachable: the loop returns or throws on every path.
    throw new Error(`too many redirects (> ${maxRedirects})`);
  } finally { cancel?.(); }
}

/** What Node puts on `cause`; `host` and `cert` accompany a hostname mismatch only. */
interface TlsFailureCause {
  code?: unknown;
  message?: unknown;
  host?: unknown;
  cert?: { subjectaltname?: unknown; subject?: { CN?: unknown } };
}

/** Longest host shown in a message; keeps the whole mismatch message under 360 characters. */
const MAX_SHOWN_HOST = 48;

/**
 * A host name or IP address fit to show, else undefined. Certificate names are
 * whatever the server chose to send, so anything else is dropped. A long name
 * keeps its end, which identifies the domain.
 */
function shownHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 253) return undefined;
  const label = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
  if (!isIP(value) && !new RegExp(`^(?:\\*\\.)?(?:${label}\\.)+(?!\\d+$)${label}$`, 'i').test(value)) return undefined;
  return value.length > MAX_SHOWN_HOST ? `…${value.slice(1 - MAX_SHOWN_HOST)}` : value;
}

/**
 * Node checks a certificate's dates before its names, so an expired certificate
 * hides that it also belongs to another host. Read the served certificate on a
 * connection that sends no request, and return the mismatch Node would report.
 */
function otherHostCertificate(url: string, signal: AbortSignal): Promise<TlsFailureCause | undefined> {
  const { hostname, port } = new URL(url);
  const host = hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    const socket = tlsConnect({ host, port: Number(port || 443), servername: isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: 5000 });
    const finish = (found?: TlsFailureCause) => {
      signal.removeEventListener('abort', abort);
      socket.destroy();
      resolve(found);
    };
    const abort = () => finish();
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', abort).once('timeout', abort);
    socket.once('secureConnect', () => finish(checkServerIdentity(host, socket.getPeerCertificate())));
    if (signal.aborted) abort();
  });
}

/** Name both hosts of a mismatch, as far as they are fit to show. */
function certificateMismatch(cause: TlsFailureCause | undefined): { statement: string; requested: string } {
  const altNames = typeof cause?.cert?.subjectaltname === 'string' ? cause.cert.subjectaltname.split(', ') : [];
  const issuedTo = [...altNames.map((name) => name.replace(/^(?:DNS|IP Address):/, '')), cause?.cert?.subject?.CN]
    .map(shownHost)
    .find(Boolean);
  const requested = shownHost(cause?.host) ?? 'the requested host';
  return { statement: `The HTTPS certificate ${issuedTo ? `was issued to ${issuedTo}, not ${requested}` : `does not cover ${requested}`}`, requested };
}

/** Renewing a certificate that belongs to another host would not fix the site. */
function expiredForOtherHost(cause: TlsFailureCause): string {
  const { statement, requested } = certificateMismatch(cause);
  return `. ${statement}, so renewing it will not help; install a certificate for ${requested} or send an export.`;
}

/**
 * Node's fetch reports a network failure (reset, refused, DNS, TLS, connect
 * timeout) as `TypeError: fetch failed`, or `terminated` once the body is
 * being read, and keeps the reason on `cause`. Callers that keep only
 * `message` lose it, so name it there too. The error stays a TypeError with
 * the same cause; other errors pass through.
 */
function withNetworkCause(error: unknown, otherHost?: TlsFailureCause): unknown {
  if (!(error instanceof TypeError) || (error.message !== 'fetch failed' && error.message !== 'terminated')) return error;
  const cause = error.cause as TlsFailureCause | undefined;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  const mismatch = code === 'ERR_TLS_CERT_ALTNAME_INVALID';
  const message = typeof cause?.message === 'string' ? cause.message.trim() : '';
  // After its first colon, Node's mismatch message quotes the certificate's own text.
  const detail = mismatch ? message.split(':')[0] : message;
  // TLS failures carry a long OpenSSL dump; their code says the same thing.
  const readable = detail.length <= 100 && !detail.includes('\n') ? detail : '';
  const reason = readable && code && !readable.includes(code) ? `${readable} (${code})` : readable || code;
  const invalid = ". The site's HTTPS certificate is invalid (expired or self-signed); fix the certificate or send an export.";
  const guidance = mismatch
    // A certificate for another host often means the domain moved.
    ? `. ${certificateMismatch(cause).statement}; the domain may have moved to a new host, so send the site's address on its original platform or an export.`
    : code === 'CERT_HAS_EXPIRED'
      ? otherHost ? expiredForOtherHost(otherHost) : invalid
      : ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(code)
        ? `${invalid} A recent domain move to a new host can also cause this.`
        : '';
  return reason ? new TypeError(`${error.message}: ${reason}${guidance}`, { cause: error.cause }) : error;
}

/**
 * Read a response body into a Buffer, aborting (and throwing
 * {@link BodyTooLargeError}) if the running total exceeds `maxBytes`. Works on
 * a streaming body (web ReadableStream); falls back to arrayBuffer + post-check
 * for environments / mocks without a stream.
 */
async function readCapped(
  res: { body?: unknown; arrayBuffer: () => Promise<ArrayBuffer> },
  maxBytes: number,
  signal?: AbortSignal,
  onBytes?: () => void,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const stream = res.body as ReadableStream<Uint8Array> | null | undefined;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const cancel = () => { void reader.cancel(signal?.reason).catch(() => undefined); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          onBytes?.();
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new BodyTooLargeError(`response body exceeds max ${maxBytes} bytes (streamed)`);
          }
          chunks.push(value);
        }
      }
      // A cancelled read ends like a finished one; a cut-off body is not a body.
      signal?.throwIfAborted();
    } finally {
      signal?.removeEventListener('abort', cancel);
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  }

  // No stream available (test mock): read fully then post-check.
  const buf = Buffer.from(await res.arrayBuffer());
  signal?.throwIfAborted();
  if (buf.length > maxBytes) {
    throw new BodyTooLargeError(`response body ${buf.length} bytes exceeds max ${maxBytes}`);
  }
  return buf;
}
