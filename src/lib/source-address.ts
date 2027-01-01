// Source URL admission and the lookup shared by source connections.
// Exact-origin trust is scoped to the caller; comparison proxies may extend it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as dns, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

const internal = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) internal.addSubnet(address, prefix, 'ipv4');
internal.addAddress('::', 'ipv6');
internal.addAddress('::1', 'ipv6');
internal.addSubnet('fc00::', 7, 'ipv6');
internal.addSubnet('fe80::', 10, 'ipv6');
internal.addSubnet('ff00::', 8, 'ipv6');

export function connectionHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
let fixtureLoopback = false;

/** Used only by the test setup and policy tests. */
export function allowLoopbackForTests(allow: boolean): void {
  fixtureLoopback = allow;
}

function isInternalIpv4(address: string): boolean {
  return internal.check(address, 'ipv4') && !(fixtureLoopback && loopback.check(address, 'ipv4'));
}

export function isInternalAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isInternalIpv4(address);
  if (family !== 6) return true;
  const ip = address.split('%')[0];
  if (fixtureLoopback && loopback.check(ip, 'ipv6')) return false;
  if (internal.check(ip, 'ipv6')) return true;
  // Parse the canonical IPv6 representation into eight 16-bit words.
  const canonical = connectionHost(new URL(`http://[${ip}]`));
  const [left, right] = canonical.split('::').map(part => part.split(':').filter(Boolean));
  const words = [...left, ...Array<string>(8 - left.length - (right?.length ?? 0)).fill('0'), ...(right ?? [])]
    .map(word => Number.parseInt(word, 16));
  const embedded = (words.slice(0, 5).every(word => word === 0) && (words[5] === 0 || words[5] === 0xffff))
    || (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every(word => word === 0));
  const offset = words[0] === 0x2002 ? 1 : embedded ? 6 : -1;
  return offset >= 0 && isInternalIpv4([
    words[offset] >> 8, words[offset] & 255, words[offset + 1] >> 8, words[offset + 1] & 255,
  ].join('.'));
}

const trustedOrigins = new AsyncLocalStorage<ReadonlySet<string>>();
const servedOrigins = new Set<string>();
const empty: ReadonlySet<string> = new Set();

export function normalizeTrustedOrigins(origins?: readonly string[]): ReadonlySet<string> {
  if (!origins?.length) return empty;
  return new Set(origins.map(raw => {
    let url: URL;
    try { url = new URL(raw); }
    catch { throw new TypeError(`trustedOrigins entry is not a valid URL: ${JSON.stringify(raw)}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new TypeError(`trustedOrigins entry must be an http(s) URL: ${JSON.stringify(raw)}`);
    }
    return url.origin;
  }));
}

export function runWithTrustedOrigins<T>(origins: readonly string[] | undefined, fn: () => T): T {
  const trusted = normalizeTrustedOrigins(origins);
  return trusted.size ? trustedOrigins.run(trusted, fn) : fn();
}

/** Add an explicitly authorized origin without dropping the caller's scope. */
export function runWithAdditionalTrustedOrigin<T>(origin: string | null, fn: () => T): T {
  return origin === null ? fn() : runWithTrustedOrigins([...(trustedOrigins.getStore() ?? []), origin], fn);
}

export function isTrustedSourceOrigin(url: URL): boolean {
  return servedOrigins.has(url.origin) || trustedOrigins.getStore()?.has(url.origin) === true;
}

/** Register an HTTP server owned and served on loopback by this process. */
export function registerServedPort(port: number): () => void {
  const origin = `http://127.0.0.1:${port}`;
  servedOrigins.add(origin);
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    servedOrigins.delete(origin);
  };
}

export function assertPublicHttpUrl(rawUrl: string): URL {
  let url: URL;
  try { url = new URL(rawUrl); }
  catch { throw new SsrfBlockedError(`unparseable URL: ${String(rawUrl).slice(0, 200)}`); } // failure-class: operational
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlockedError(`disallowed URL scheme "${url.protocol}" (only http/https)`); // failure-class: operational
  }
  if (isTrustedSourceOrigin(url)) return url;
  const host = connectionHost(url).replace(/\.$/, '');
  if (isIP(host)) {
    if (isInternalAddress(host)) throw new SsrfBlockedError(`internal/loopback IP address not allowed: ${host}`); // failure-class: operational
  } else if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!fixtureLoopback) throw new SsrfBlockedError(`loopback hostname not allowed: ${host}`); // failure-class: operational
  } else if (host.endsWith('.local')) {
    throw new SsrfBlockedError(`mDNS/.local hostname not allowed: ${host}`); // failure-class: operational
  } else if (!host.includes('.')) {
    throw new SsrfBlockedError(`bare single-label hostname not allowed: ${host}`); // failure-class: operational
  }
  return url;
}

export type SourceResolver = (host: string) => Promise<LookupAddress[]>;
const resolvers = new AsyncLocalStorage<SourceResolver>();
const systemResolver: SourceResolver = host => dns.lookup(host, { all: true });

export function runWithSourceResolver<T>(resolve: SourceResolver, fn: () => T): T {
  return resolvers.run(resolve, fn);
}

export function currentSourceResolver(): SourceResolver {
  return resolvers.getStore() ?? systemResolver;
}

/** Filter the exact list handed to Node's connector, preserving its order. */
export function sourceLookup(trusted: boolean, resolve = currentSourceResolver()): LookupFunction {
  return (host, options, callback) => {
    void Promise.resolve().then(() => resolve(host)).then(addresses => {
      const usable = addresses.filter(({ address, family }) => isIP(address) === family && (trusted || !isInternalAddress(address)));
      if (!usable.length) {
        callback(new SsrfBlockedError(`no usable address for ${host}`), '', 0);
        return;
      }
      const selected = options.family ? usable.filter(entry => entry.family === options.family) : usable;
      if (!selected.length) {
        callback(Object.assign(new Error(`no matching address family for ${host}`), { code: 'ENOTFOUND' }), '', 0);
      } else if (options.all) callback(null, selected);
      else callback(null, selected[0].address, selected[0].family);
    }, error => callback(error, '', 0));
  };
}

export function sourceConnection(url: URL) {
  assertPublicHttpUrl(url.href); // Literal addresses do not call lookup.
  return { host: connectionHost(url), lookup: sourceLookup(isTrustedSourceOrigin(url)) };
}
