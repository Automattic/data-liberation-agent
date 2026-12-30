import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { Agent, createServer, request, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { pipeline } from 'node:stream';
import type { Browser } from 'playwright';
import { assertPublicHttpUrl, isTrustedSourceOrigin, sourceConnection, SsrfBlockedError } from '../source-address.js';

export const SOURCE_ADDRESS_BLOCKED = 'x-capture-address-blocked';
export const sourceProxyPorts = new WeakMap<Browser, number>();

export function sourceProxyPort(browser: Browser | null): number | undefined {
  return browser ? sourceProxyPorts.get(browser) : undefined;
}

// Playwright 1.66 couples proxy authentication to request interception and
// disables Chromium's cache on its own CDP session. Keep authentication and
// restore caching when there is no user routing or site authentication.
export function preserveProxyBrowserCache(browser: Browser): void {
  type CacheSession = { session: { send(method: string, params: { cacheDisabled: boolean }): Promise<unknown> } };
  type NetworkManager = {
    _userRequestInterceptionEnabled: boolean;
    _credentials?: unknown;
    _updateProtocolRequestInterception(): Promise<void>;
    _updateProtocolRequestInterceptionForSession(info: CacheSession, initial?: boolean): Promise<void>;
    _forEachSession(update: (info: CacheSession) => Promise<void>): Promise<void>;
  };
  type Implementation = { delegate?: { _networkManager?: NetworkManager } };
  const local = (browser as Browser & { _connection?: { toImpl(page: unknown): Implementation } })._connection;
  if (!local?.toImpl) return;
  browser.on('context', context => context.on('page', page => {
    const network = local.toImpl(page).delegate?._networkManager;
    if (!network) return;
    const update = network._updateProtocolRequestInterception.bind(network);
    const updateSession = network._updateProtocolRequestInterceptionForSession.bind(network);
    const setCache = async ({ session }: CacheSession) => {
      await session.send('Network.setCacheDisabled', { cacheDisabled: network._userRequestInterceptionEnabled || !!network._credentials });
    };
    network._updateProtocolRequestInterceptionForSession = async (info, initial) => {
      await updateSession(info, initial);
      await setCache(info);
    };
    network._updateProtocolRequestInterception = async () => {
      await update();
      await network._forEachSession(setCache);
    };
    void network._forEachSession(setCache).catch(() => {});
  }));
}

const realm = 'Basic realm="Capture browser"';
const challenge = { 'Proxy-Authenticate': realm };
const hopHeaders = ['connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade'];

function forwarded(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result = { ...headers };
  for (const name of [...hopHeaders, ...(headers.connection ?? '').toLowerCase().split(',')]) delete result[name.trim()];
  return result;
}

function requestTarget(raw: string, tunnelScheme?: 'http' | 'https'): URL {
  if (tunnelScheme && !/^(?:\[[\da-f:.]+\]|[^:/?#@\s\\]+):\d+$/i.test(raw)) {
    throw new TypeError('Invalid CONNECT authority');
  }
  return assertPublicHttpUrl(tunnelScheme ? `${tunnelScheme}://${raw}` : raw);
}

export async function startSourceProxy() {
  const username = 'capture';
  const password = randomBytes(24).toString('hex');
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
  const scope = AsyncLocalStorage.snapshot();
  const publicAgent = new Agent({ keepAlive: true });
  const trustedAgent = new Agent({ keepAlive: true });
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => scope(() => {
    if (req.headers['proxy-authorization'] !== auth) {
      res.writeHead(407, challenge).end();
      return;
    }
    try {
      const target = requestTarget(req.url ?? '');
      if (target.protocol !== 'http:') throw new TypeError('HTTPS requires CONNECT');
      const upstream = request({
        ...sourceConnection(target), port: target.port || 80, path: target.pathname + target.search,
        method: req.method, headers: { ...forwarded(req.headers), host: target.host },
        agent: isTrustedSourceOrigin(target) ? trustedAgent : publicAgent,
      }, response => {
        const headers = forwarded(response.headers);
        delete headers[SOURCE_ADDRESS_BLOCKED];
        res.writeHead(response.statusCode ?? 502, headers);
        pipeline(response, res, () => {});
      });
      upstream.on('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET' && res.socket) res.socket.resetAndDestroy();
        else refuse(res, error);
      });
      res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
      req.pipe(upstream);
    } catch (error) { refuse(res, error); }
  }));

  // CONNECT has only a host and port. Select the origin using the first
  // protocol byte, then relay the stream unchanged.
  server.on('connect', (req, client, head) => {
    if (req.headers['proxy-authorization'] !== auth) {
      client.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${realm}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    const socket = client as Socket;
    const forward = (first: Buffer) => scope(() => {
      socket.setTimeout(0);
      socket.pause();
      try {
        const scheme = first[0] === 0x16 ? 'https' : 'http';
        const target = requestTarget(req.url ?? '', scheme);
        const upstream = connect({ ...sourceConnection(target), port: Number(target.port || (scheme === 'https' ? 443 : 80)) });
        socket.once('close', () => upstream.destroy());
        upstream.on('error', error => {
          if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') socket.resetAndDestroy();
          else socket.destroy();
        });
        upstream.once('close', () => socket.end());
        upstream.once('connect', () => {
          upstream.write(first);
          socket.pipe(upstream).pipe(socket);
        });
      } catch { socket.destroy(); }
    });
    socket.setTimeout(10_000, () => socket.destroy());
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) forward(head);
    else socket.once('data', forward);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject); // failure-class: operational
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  server.unref();
  const { port } = server.address() as { port: number };
  return {
    port,
    proxy: { server: `http://127.0.0.1:${port}`, username, password, bypass: '<-loopback>' },
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
      publicAgent.destroy();
      trustedAgent.destroy();
    },
  };
}

function refuse(res: ServerResponse, error: unknown): void {
  if (res.headersSent) res.destroy();
  else if (error instanceof SsrfBlockedError) res.writeHead(403, { [SOURCE_ADDRESS_BLOCKED]: '1' }).end();
  else res.writeHead(502).end();
}
