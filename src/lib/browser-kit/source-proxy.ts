// Chromium and Playwright's context request client share this forward proxy.
// Resolve at the socket, not in a preflight; HTTPS stays end-to-end (TLS and ALPN).
// Forward HTTP response headers immediately, even when the body has not arrived.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent, createServer, request, type IncomingMessage } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Browser, BrowserContext } from 'playwright';
import { sourceConnection, SsrfBlockedError } from '../source-address.js';

export const SOURCE_PROXY_DENIAL = 'x-dla-source-proxy-denial';

function headersOf(message: IncomingMessage, upgrade = false) {
  const headers = { ...message.headers };
  for (const name of (headers.connection ?? '').toLowerCase().split(',')) {
    if (!upgrade || name.trim() !== 'upgrade') delete headers[name.trim()];
  }
  for (const name of ['proxy-authorization', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', SOURCE_PROXY_DENIAL]) delete headers[name];
  if (!upgrade) {
    delete headers.connection;
    delete headers.upgrade;
  }
  return headers;
}

export const proxiedBrowsers = new WeakSet<Browser>();
export const proxiedContexts = new WeakSet<BrowserContext>();

export function hasSourceProxy(context: BrowserContext): boolean {
  const browser = context.browser?.();
  return proxiedContexts.has(context) || (browser != null && proxiedBrowsers.has(browser));
}

export async function startSourceProxy() {
  const inScope = AsyncLocalStorage.snapshot();
  // The origin, not the resolved IP, is the pool key. No pool is shared across scopes.
  const agent = new Agent({ keepAlive: true });
  const clients = new Set<Socket>();
  const tunnels = new WeakMap<Duplex, URL>();
  const target = (incoming: IncomingMessage) => {
    const tunnel = tunnels.get(incoming.socket);
    const raw = incoming.url ?? '';
    const url = tunnel && raw.startsWith('/') ? new URL(tunnel.origin + raw) : new URL(raw.replace(/^ws:/, 'http:'));
    if (url.protocol !== 'http:' || (tunnel && tunnel.origin !== url.origin)) throw new TypeError('Invalid HTTP proxy target');
    return url;
  };
  const pipe = (client: Duplex, upstream: Duplex) => {
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
    upstream.pipe(client);
    client.pipe(upstream);
  };
  const forward = () => {
    const server = createServer((incoming, response) => inScope(() => {
      const fail = (error: unknown) => {
        // For Playwright's cleartext API requests, distinguish policy denial
        // from an upstream socket failure so it doesn't trigger pacing/retry.
        if (error instanceof SsrfBlockedError && tunnels.has(incoming.socket)) {
          response.writeHead(403, { [SOURCE_PROXY_DENIAL]: '1', connection: 'close' }).end();
        } else if (!(error instanceof SsrfBlockedError) && response.socket && !response.socket.destroyed) {
          // Preserve upstream transport failures for the source governor; a
          // policy refusal is deliberately not an upstream reset.
          response.socket.resetAndDestroy();
        } else response.destroy();
      };
      try {
        const url = target(incoming);
        const upstream = request(url, {
          ...sourceConnection(url), agent, method: incoming.method,
          headers: { ...headersOf(incoming), host: url.host },
        }, result => {
          response.writeHead(result.statusCode!, result.statusMessage, headersOf(result));
          response.flushHeaders();
          result.on('error', () => response.destroy());
          result.pipe(response);
        });
        response.once('close', () => { if (!response.writableFinished) upstream.destroy(); });
        upstream.on('error', fail);
        incoming.on('error', () => upstream.destroy());
        incoming.pipe(upstream);
      } catch (error) { fail(error); }
    }));
    server.on('upgrade', (incoming, client, head) => inScope(() => {
      try {
        const url = target(incoming);
        const upstream = request(url, {
          ...sourceConnection(url), agent, method: incoming.method,
          headers: { ...headersOf(incoming, true), host: url.host, connection: 'Upgrade' },
        });
        upstream.on('upgrade', (result, socket, initial) => {
          const headers = Object.entries(headersOf(result, true)).flatMap(([name, values]) =>
            values === undefined ? [] : [values].flat().map(value => `${name}: ${value}\r\n`));
          client.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('')}\r\n`);
          if (initial.length) client.write(initial);
          if (head.length) socket.write(head);
          pipe(client, socket);
        });
        client.once('close', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        upstream.on('response', result => { result.resume(); client.destroy(); });
        upstream.end();
      } catch { client.destroy(); }
    }));
    return server;
  };
  const proxy = forward();
  const plaintext = forward();
  proxy.on('connection', socket => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
  });
  proxy.on('connect', (incoming, _stream, head) => {
    const client = incoming.socket;
    const authority = incoming.url ?? '';
    if (!/^(?:\[[0-9a-f:.]+\]|[^\s:/\\?#@%\[\]]+):\d+$/i.test(authority)) { client.destroy(); return; }
    // Playwright uses CONNECT even for http:, as can Chromium for ws:. The
    // authority alone does not identify the scheme (ports are arbitrary).
    // Do not open an upstream socket until we know which origin to admit.
    client.on('error', () => client.destroy());
    client.setTimeout(10_000, () => client.destroy());
    const onData = (data: Buffer) => inScope(() => {
      client.pause();
      client.setTimeout(0);
      try {
        if (data[0] === 0x16) { // TLS handshake record (ClientHello).
          const url = new URL(`https://${authority}`);
          const upstream = connect({ ...sourceConnection(url), port: Number(url.port || 443), noDelay: true });
          upstream.write(data);
          pipe(client, upstream);
        } else {
          const url = new URL(`http://${authority}`);
          tunnels.set(client, url);
          client.unshift(data);
          plaintext.emit('connection', client);
          client.resume();
        }
      } catch { client.destroy(); }
    });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) queueMicrotask(() => onData(head));
    else client.once('data', onData);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject); // failure-class: operational
    proxy.listen(0, '127.0.0.1', () => { proxy.off('error', reject); resolve(); });
  });
  proxy.unref();
  const { port } = proxy.address() as { port: number };
  let closed = false;
  return {
    server: `http://127.0.0.1:${port}`,
    bypass: '<-loopback>',
    close() {
      if (closed) return;
      closed = true;
      proxy.close();
      agent.destroy();
      for (const socket of clients) socket.destroy();
    },
  };
}
