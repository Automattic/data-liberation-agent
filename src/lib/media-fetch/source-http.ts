import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent, interceptors, type Dispatcher } from 'undici';
import { assertPublicHttpUrl, currentSourceResolver, isTrustedSourceOrigin, sourceLookup, SsrfBlockedError, type SourceResolver } from '../source-address.js';
import '../source-network.js';

// Trusted and public sockets never share a pool. Fetch can follow redirects,
// so choose the pool for each dispatch, not just the initial request.
const verifiedAgents = new WeakMap<SourceResolver, { public: Agent; trusted: Agent }>();
const unverifiedAgents = new WeakMap<SourceResolver, { public: Agent; trusted: Agent }>();

function sourcePools(ignoreHTTPSErrors: boolean) {
  const agents = ignoreHTTPSErrors ? unverifiedAgents : verifiedAgents;
  const resolve = currentSourceResolver();
  let pools = agents.get(resolve);
  if (!pools) {
    pools = {
      public: new Agent({ connect: { lookup: sourceLookup(false, resolve), rejectUnauthorized: !ignoreHTTPSErrors } }),
      trusted: new Agent({ connect: { lookup: sourceLookup(true, resolve), rejectUnauthorized: !ignoreHTTPSErrors } }),
    };
    agents.set(resolve, pools);
  }
  return pools;
}

const documentDispatchers = new WeakMap<Agent, Dispatcher>();

/** Send an explicitly headed request without Fetch's browser header defaults. */
export function requestSourceHttp(input: URL, options: Omit<Dispatcher.RequestOptions, 'path' | 'origin'>, ignoreHTTPSErrors = false) {
  const url = assertPublicHttpUrl(input.href);
  const pools = sourcePools(ignoreHTTPSErrors);
  const agent = isTrustedSourceOrigin(url) ? pools.trusted : pools.public;
  let dispatcher = documentDispatchers.get(agent);
  if (!dispatcher) {
    dispatcher = agent.compose(interceptors.decompress({ skipErrorResponses: false }));
    documentDispatchers.set(agent, dispatcher);
  }
  return dispatcher.request({ ...options, origin: url.origin, path: url.pathname + url.search });
}

export async function fetchSourceHttp(input: string | URL, init?: RequestInit): Promise<Response> {
  assertPublicHttpUrl(String(input));
  const { public: publicPool, trusted: trustedPool } = sourcePools(false);
  const scope = AsyncLocalStorage.snapshot();
  const dispatcher: Pick<Agent, 'dispatch'> = {
    dispatch(options, handler) {
      return scope(() => {
        const url = assertPublicHttpUrl(String(options.origin));
        return (isTrustedSourceOrigin(url) ? trustedPool : publicPool).dispatch(options, handler);
      });
    },
  };
  const options = { ...init, dispatcher };
  try {
    return await fetch(input, options);
  } catch (error) {
    if (error instanceof TypeError && error.cause instanceof SsrfBlockedError) throw error.cause; // failure-class: operational
    throw error; // failure-class: operational
  }
}
