import { createServer } from 'node:http';
import { SOURCE_USER_AGENT } from '../browser-kit/source-identity.js';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { allowLoopbackForTests, isInternalAddress, runWithSourceResolver, sourceLookup } from '../source-address.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { fetchSourceHttp } from './source-http.js';

import {
  assertPublicHttpUrl,
  safeFetch,
  runWithTrustedOrigins,
  SsrfBlockedError,
  BodyTooLargeError,
  MAX_DOWNLOAD_BYTES,
} from './safe-fetch.js';

allowLoopbackForTests(false);

/** Minimal Response-shaped mock for safeFetch's injected fetch. */
function mockResponse(opts: {
  status?: number;
  headers?: Record<string, string>;
  body?: Uint8Array;
}): Response {
  const headers = new Headers(opts.headers ?? {});
  const bytes = opts.body ?? new Uint8Array(0);
  return {
    status: opts.status ?? 200,
    headers,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

describe('assertPublicHttpUrl', () => {
  it('rejects an IPv4 link-local address', () => {
    expect(() => assertPublicHttpUrl('http://169.254.10.20/resource'))
      .toThrow(SsrfBlockedError);
  });
  it('rejects localhost', () => {
    expect(() => assertPublicHttpUrl('http://localhost/x.woff2')).toThrow(SsrfBlockedError);
  });
  it('rejects 127.0.0.1 loopback', () => {
    expect(() => assertPublicHttpUrl('http://127.0.0.1:8080/a')).toThrow(SsrfBlockedError);
  });
  it('rejects 10.0.0.0/8 private', () => {
    expect(() => assertPublicHttpUrl('http://10.0.0.1/x')).toThrow(SsrfBlockedError);
  });
  it('rejects 172.16/12 private', () => {
    expect(() => assertPublicHttpUrl('http://172.16.5.4/x')).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrl('http://172.31.255.255/x')).toThrow(SsrfBlockedError);
  });
  it('allows a 172.32 host (outside the private 172.16/12 block)', () => {
    expect(() => assertPublicHttpUrl('http://172.32.0.1/x')).not.toThrow();
  });
  it('rejects 192.168/16 private', () => {
    expect(() => assertPublicHttpUrl('http://192.168.1.1/x')).toThrow(SsrfBlockedError);
  });
  it('rejects 0.0.0.0', () => {
    expect(() => assertPublicHttpUrl('http://0.0.0.0/x')).toThrow(SsrfBlockedError);
  });
  it('rejects IPv6 loopback ::1', () => {
    expect(() => assertPublicHttpUrl('http://[::1]/x')).toThrow(SsrfBlockedError);
  });
  it('rejects IPv6 unique-local fc00::/7', () => {
    expect(() => assertPublicHttpUrl('http://[fc00::1]/x')).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrl('http://[fd12:3456::1]/x')).toThrow(SsrfBlockedError);
  });
  it('rejects IPv6 link-local fe80::/10', () => {
    expect(() => assertPublicHttpUrl('http://[fe80::1]/x')).toThrow(SsrfBlockedError);
  });
  it('rejects a .local mDNS hostname', () => {
    expect(() => assertPublicHttpUrl('http://printer.local/x')).toThrow(SsrfBlockedError);
  });
  it('rejects a bare single-label hostname (no dot)', () => {
    expect(() => assertPublicHttpUrl('http://metadata/x')).toThrow(SsrfBlockedError);
  });
  it('rejects non-http(s) schemes (file/ftp/data)', () => {
    expect(() => assertPublicHttpUrl('file:///etc/passwd')).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrl('ftp://example.com/x')).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrl('data:text/html,<script>1</script>')).toThrow(SsrfBlockedError);
  });
  it('allows a normal public https URL', () => {
    expect(() => assertPublicHttpUrl('https://static.example.com/font.woff2')).not.toThrow();
  });
});

describe('caller-vouched trusted origins', () => {
  // One run vouches for exactly one local origin, like a caller capturing its
  // own machine's dev site (data-liberation-agent#1003).
  const vouched = ['http://localhost:8884'];

  it.each([
    {
      name: 'without vouching, the loopback origin keeps today\'s rejection',
      url: 'http://localhost:8884/wp-json/',
      vouched: false,
      allowed: false,
    },
    {
      name: 'the vouched origin itself is allowed',
      url: 'http://localhost:8884/wp-json/',
      vouched: true,
      allowed: true,
    },
    {
      name: 'another port on the same loopback host stays blocked',
      url: 'http://localhost:8885/wp-admin/',
      vouched: true,
      allowed: false,
    },
    {
      name: 'the same host on its default port stays blocked',
      url: 'http://localhost/',
      vouched: true,
      allowed: false,
    },
    {
      name: 'a different loopback hostname (literal IP) stays blocked',
      url: 'http://127.0.0.1:8884/',
      vouched: true,
      allowed: false,
    },
    {
      name: 'the cloud metadata address stays blocked',
      url: 'http://169.254.169.254/latest/meta-data/',
      vouched: true,
      allowed: false,
    },
  ])('$name', ({ url, vouched: trust, allowed }) => {
    const attempt = () => runWithTrustedOrigins(trust ? vouched : undefined, () => assertPublicHttpUrl(url));
    if (allowed) expect(attempt).not.toThrow();
    else expect(attempt).toThrow(SsrfBlockedError);
  });

  it('follows a redirect that stays on the vouched origin', async () => {
    const fakeFetch = (async (url: string) => {
      if (new URL(url).pathname === '/start') {
        return mockResponse({ status: 302, headers: { location: '/final' } });
      }
      return mockResponse({ status: 200, body: new TextEncoder().encode('LOCAL') });
    }) as unknown as typeof fetch;
    const res = await runWithTrustedOrigins(vouched, () =>
      safeFetch('http://localhost:8884/start', { fetchImpl: fakeFetch })
    );
    expect(res.body.toString()).toBe('LOCAL');
    expect(res.finalUrl).toBe('http://localhost:8884/final');
  });

  it('blocks a vouched origin that redirects to an untrusted internal host', async () => {
    let internalFetch = false;
    const fakeFetch = (async (url: string) => {
      if (new URL(url).origin === 'http://localhost:8884') {
        return mockResponse({ status: 302, headers: { location: 'http://169.254.169.254/latest/' } });
      }
      internalFetch = true;
      return mockResponse({ status: 200, body: new TextEncoder().encode('SECRET') });
    }) as unknown as typeof fetch;
    await expect(
      runWithTrustedOrigins(vouched, () => safeFetch('http://localhost:8884/start', { fetchImpl: fakeFetch }))
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(internalFetch).toBe(false);
  });

  it('rejects a malformed vouched origin before any request', () => {
    expect(() => runWithTrustedOrigins(['not a url'], () => undefined)).toThrow(/not a valid URL/);
    expect(() => runWithTrustedOrigins(['localhost:8884'], () => undefined)).toThrow(/http\(s\) URL/);
    expect(() => runWithTrustedOrigins(['file:///etc/passwd'], () => undefined)).toThrow(/http\(s\) URL/);
  });
});

describe('safeFetch', () => {
  it('fetches a normal public URL and returns the body', async () => {
    const fakeFetch = (async () => mockResponse({ status: 200, body: new TextEncoder().encode('OK-BYTES') })) as unknown as typeof fetch;
    const res = await safeFetch('https://cdn.example.com/font.woff2', { fetchImpl: fakeFetch });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('OK-BYTES');
  });

  it('rejects an internal-host URL before fetching', async () => {
    let called = false;
    const fakeFetch = (async () => { called = true; return mockResponse({}); }) as unknown as typeof fetch;
    await expect(safeFetch('http://169.254.169.254/x.woff2', { fetchImpl: fakeFetch }))
      .rejects.toBeInstanceOf(SsrfBlockedError);
    expect(called).toBe(false);
  });

  it('rejects a public URL that 302-redirects to an internal host', async () => {
    const fakeFetch = (async (url: string) => {
      if (url.startsWith('https://public.example.com')) {
        return mockResponse({ status: 302, headers: { location: 'http://169.254.169.254/latest/' } });
      }
      return mockResponse({ status: 200, body: new TextEncoder().encode('SECRET') });
    }) as unknown as typeof fetch;
    await expect(safeFetch('https://public.example.com/start', { fetchImpl: fakeFetch }))
      .rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it('follows a redirect to another public host', async () => {
    const fakeFetch = (async (url: string) => {
      if (new URL(url).origin === 'https://a.example.com') {
        return mockResponse({ status: 301, headers: { location: 'https://b.example.com/final' } });
      }
      return mockResponse({ status: 200, body: new TextEncoder().encode('FINAL') });
    }) as unknown as typeof fetch;
    const res = await safeFetch('https://a.example.com/start', { fetchImpl: fakeFetch });
    expect(res.body.toString()).toBe('FINAL');
    expect(res.finalUrl).toBe('https://b.example.com/final');
  });

  it('aborts an over-size body via Content-Length pre-check', async () => {
    const fakeFetch = (async () => mockResponse({
      status: 200,
      headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
      body: new TextEncoder().encode('small'),
    })) as unknown as typeof fetch;
    await expect(safeFetch('https://cdn.example.com/huge.woff2', { fetchImpl: fakeFetch }))
      .rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it('aborts an over-size body via the streaming byte counter (no Content-Length)', async () => {
    const fakeFetch = (async () => mockResponse({
      status: 200,
      body: new Uint8Array(64), // larger than the tiny maxBytes below
    })) as unknown as typeof fetch;
    await expect(safeFetch('https://cdn.example.com/x.woff2', { fetchImpl: fakeFetch, maxBytes: 16 }))
      .rejects.toBeInstanceOf(BodyTooLargeError);
  });

  it('caps the number of redirects and names the hosts, never their query', async () => {
    const fakeFetch = (async (url: string) => mockResponse({
      status: 302,
      headers: { location: url.startsWith('https://example.com') ? 'https://wall.example.net/?token=secret' : 'https://example.com/start' },
    })) as unknown as typeof fetch;
    await expect(safeFetch('https://example.com/start', { fetchImpl: fakeFetch, maxRedirects: 3 }))
      .rejects.toThrow(/^too many redirects \(> 3\), to wall\.example\.net, example\.com$/);
  });
});

describe('headersForOrigin', () => {
  it('merges per-hop headers over the static ones, recomputed for each origin', async () => {
    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      seenHeaders.push(init?.headers as Record<string, string> | undefined);
      if (new URL(url).origin === 'https://a.example.com') {
        return mockResponse({ status: 302, headers: { location: 'https://b.example.com/final' } });
      }
      return mockResponse({ status: 200, body: new TextEncoder().encode('FINAL') });
    }) as unknown as typeof fetch;

    await safeFetch('https://a.example.com/start', {
      fetchImpl: fakeFetch,
      headers: { accept: 'image/*' },
      headersForOrigin: async (origin) =>
        origin === 'https://a.example.com' ? { cookie: 'session=abc' } : undefined,
    });

    expect(seenHeaders).toHaveLength(2);
    // First hop (the credentialed origin): both the static and origin headers.
    expect(seenHeaders[0]).toEqual({ 'User-Agent': SOURCE_USER_AGENT, accept: 'image/*', cookie: 'session=abc' });
    // Second hop (a DIFFERENT origin after the redirect): the static header
    // survives, but the cookie meant only for a.example.com does not.
    expect(seenHeaders[1]).toEqual({ 'User-Agent': SOURCE_USER_AGENT, accept: 'image/*' });
  });

  it('never sends the origin-scoped header to a host that never earned it', async () => {
    const seenHeaders: Array<Record<string, string> | undefined> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      seenHeaders.push(init?.headers as Record<string, string> | undefined);
      return mockResponse({ status: 200, body: new TextEncoder().encode('OK') });
    }) as unknown as typeof fetch;

    await safeFetch('https://untouched.example.com/asset', {
      fetchImpl: fakeFetch,
      headersForOrigin: async (origin) =>
        origin === 'https://a.example.com' ? { cookie: 'session=abc' } : undefined,
    });

    expect(seenHeaders[0]?.cookie).toBeUndefined();
  });
});

describe('network failures', () => {
  it('names the network cause that Node fetch keeps off its message', async () => {
    // A server that resets the connection, like a source refusing a client.
    const server = createServer((req) => { req.socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const error = await runWithTrustedOrigins([url], () => safeFetch(url, { timeoutMs: 5_000 })).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe('fetch failed: other side closed (UND_ERR_SOCKET)');
      // The original cause stays attached for callers that inspect it.
      expect(((error as Error).cause as { code?: string }).code).toBe('UND_ERR_SOCKET');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('names the cause when the connection drops while the body is read', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '1000' });
      res.write('<!doctype html><p>partial', () => setTimeout(() => req.socket.destroy(), 20));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const error = await runWithTrustedOrigins([url], () => safeFetch(url, { timeoutMs: 5_000 })).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe('terminated: other side closed (UND_ERR_SOCKET)');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('lets a body that keeps arriving outlast the request timeout, and ends one that stalls', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '8' });
      let sent = 0;
      const timer = setInterval(() => {
        if (req.url === '/stalled' && sent === 2) return;
        res.write('x');
        if (++sent === 8) { clearInterval(timer); res.end(); }
      }, 100);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = `http://localtest.me:${(server.address() as AddressInfo).port}`;
      const fetchBody = (path: string, body?: { idleMs: number; maxMs: number }) =>
        runWithTrustedOrigins([origin], () => safeFetch(`${origin}${path}`, { timeoutMs: 400, body }))
          .then((result) => result.body.toString(), (error: Error) => error.name);
      expect(await fetchBody('/slow', { idleMs: 300, maxMs: 5_000 })).toBe('xxxxxxxx');
      expect(await fetchBody('/stalled', { idleMs: 300, maxMs: 5_000 })).toBe('TimeoutError');
      // The hard limit still ends a body that never stops trickling.
      expect(await fetchBody('/slow', { idleMs: 300, maxMs: 500 })).toBe('TimeoutError');
      expect(await fetchBody('/slow')).toBe('TimeoutError');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not repeat a code the cause message already names', async () => {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const fakeFetch = (async () => { throw new TypeError('fetch failed', { cause }); }) as unknown as typeof fetch;
    await expect(safeFetch('https://source.example.com/', { fetchImpl: fakeFetch }))
      .rejects.toThrow(/^fetch failed: read ECONNRESET$/);
  });

  it('keeps only the code of a long TLS reason', async () => {
    const cause = Object.assign(
      new Error('80BF77ED01000000:error:0A000438:SSL routines:ssl3_read_bytes:tlsv1 alert internal error:../deps/openssl/openssl/ssl/record/rec_layer_s3.c:918:SSL alert number 80\n'),
      { code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' }
    );
    const fakeFetch = (async () => { throw new TypeError('fetch failed', { cause }); }) as unknown as typeof fetch;
    await expect(safeFetch('https://source.example.com/', { fetchImpl: fakeFetch }))
      .rejects.toThrow(/^fetch failed: ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR$/);
  });

  it('leaves timeouts and other errors unchanged', async () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const fakeFetch = (async () => { throw timeout; }) as unknown as typeof fetch;
    await expect(safeFetch('https://source.example.com/', { fetchImpl: fakeFetch })).rejects.toBe(timeout);
  });
});


it.each([
  '0.1.2.3', '10.1.2.3', '100.127.1.2', '127.1.2.3', '169.254.1.2', '172.31.1.2',
  '192.0.0.1', '192.0.2.1', '192.88.99.1', '192.168.1.2', '198.19.1.2', '198.51.100.1',
  '203.0.113.1', '224.1.2.3', '240.1.2.3', '::', '0:0:0:0:0:0:0:1', 'fd00::1', 'febf::1',
  'ff02::1', '::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '::127.0.0.1', '64:ff9b::7f00:1',
  '2002:7f00:1::1', '64:ff9b::127.0.0.1',
])('classifies %s as internal', address => {
  expect(isInternalAddress(address)).toBe(true);
  expect(() => assertPublicHttpUrl(`http://${address.includes(':') ? `[${address}]` : address}`)).toThrow(SsrfBlockedError);
});

it.each(['100.128.0.1', '172.32.0.1', '2600::1', '::ffff:172.32.0.1', '::ac20:1', '64:ff9b::ac20:1', '2002:ac20:1::'])('classifies %s as public', address => {
  expect(isInternalAddress(address)).toBe(false);
});

it('passes only public addresses to the connector', async () => {
  const addresses = [{ address: '172.32.0.1', family: 4 }, { address: '2600::1', family: 6 }];
  const lookup = sourceLookup(false, async () => [{ address: '127.0.0.1', family: 4 }, ...addresses]);
  await expect(new Promise((resolve, reject) => lookup('source.test', { all: true }, (error, found) => error ? reject(error) : resolve(found)))).resolves.toEqual(addresses);
});

it('checks the origin again when native fetch follows a redirect', async () => {
  let hits = 0;
  const other = createServer((_req, res) => { hits++; res.end('other'); });
  await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
  const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  const source = createServer((_req, res) => res.writeHead(302, { location }).end());
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
  try {
    await expect(runWithTrustedOrigins([origin], () => fetchSourceHttp(origin))).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(hits).toBe(0);
  } finally {
    for (const server of [source, other]) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

it('checks each new fetch connection and stops on an internal address', async () => {
  let hits = 0;
  const server = createServer((_req, res) => { hits++; res.end('local'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://lookup.localtest.me:${(server.address() as AddressInfo).port}`;
    let lookups = 0;
    const governors = new SourceRequestGovernors();
    await runWithSourceResolver(async () => ++lookups === 1
      ? [{ address: '2001:db8::1', family: 6 }]
      : [{ address: '127.0.0.1', family: 4 }], async () => {
      await expect(safeFetch(url, { timeoutMs: 300, governors: null })).rejects.not.toBeInstanceOf(SsrfBlockedError);
      expect(lookups).toBe(1);
      await expect(safeFetch(url, { timeoutMs: 3_000, governors })).rejects.toBeInstanceOf(SsrfBlockedError);
      expect(lookups).toBe(2);
      expect(hits).toBe(0);
      expect((await runWithTrustedOrigins([url], () => safeFetch(url))).body.toString()).toBe('local');
      await expect(safeFetch(url)).rejects.toBeInstanceOf(SsrfBlockedError);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
