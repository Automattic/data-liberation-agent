import { sourceRequestContext, type SourceRequestGovernors, type SourceRequestCategory } from '../source-request-governor.js';
import { isIP } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { sourceUserAgent } from '../browser-kit/source-identity.js';
import { assertPublicHttpUrl, sourceConnection, SsrfBlockedError } from '../source-address.js';
import { fetchSourceHttp } from './source-http.js';

export { assertPublicHttpUrl, normalizeTrustedOrigins, runWithTrustedOrigins, SsrfBlockedError } from '../source-address.js';

/** Max bytes any single download may produce. Bounds OOM (buffered) + disk-fill (streamed). */
export const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MB
/** Max redirects to follow before giving up. */
export const MAX_REDIRECTS = 5;
/** Default per-request timeout. */
const DEFAULT_TIMEOUT_MS = 30_000;

export class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BodyTooLargeError';
  }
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
  /** Injected fetch (for tests). Defaults to the checked source transport. */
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
  /** A redirect hop set a cookie which this stateless fetch did not carry forward. */
  redirectSetCookie?: boolean;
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
  const doFetch = opts.fetchImpl && opts.fetchImpl !== fetch ? opts.fetchImpl : fetchSourceHttp;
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
  let redirectSetCookie = false;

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
        const expired = doFetch === fetchSourceHttp && error instanceof TypeError && (error.cause as TlsFailureCause | undefined)?.code === 'CERT_HAS_EXPIRED';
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
        redirectSetCookie ||= header('set-cookie') !== null;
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
      return { finalUrl: currentUrl, status: res.status, headers: res.headers, body, ...(redirectSetCookie ? { redirectSetCookie } : {}) };
    }

    // Unreachable: the loop returns or throws on every path.
    throw new Error(`too many redirects (> ${maxRedirects})`);
  } finally {
    clearTimeout(waiting);
    cancel?.();
  }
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
  const target = new URL(url);
  const { host, lookup } = sourceConnection(target);
  const { port } = target;
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, lookup, port: Number(port || 443), servername: isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: 5000 });
    const finish = (found?: TlsFailureCause) => {
      signal.removeEventListener('abort', abort);
      socket.destroy();
      resolve(found);
    };
    const abort = () => finish();
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', error => {
      if (error instanceof SsrfBlockedError) reject(error); // failure-class: operational
      abort();
    }).once('timeout', abort);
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
