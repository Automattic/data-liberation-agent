import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent } from 'undici';
import { assertPublicHttpUrl, currentSourceResolver, isTrustedSourceOrigin, sourceLookup, SsrfBlockedError, type SourceResolver } from '../source-address.js';
import '../source-network.js';

// Trusted and public sockets never share a pool. Fetch can follow redirects,
// so choose the pool for each dispatch, not just the initial request.
const agents = new WeakMap<SourceResolver, { public: Agent; trusted: Agent }>();

function sourcePools() {
  const resolve = currentSourceResolver();
  let pools = agents.get(resolve);
  if (!pools) {
    pools = {
      public: new Agent({ connect: { lookup: sourceLookup(false, resolve) } }),
      trusted: new Agent({ connect: { lookup: sourceLookup(true, resolve) } }),
    };
    agents.set(resolve, pools);
  }
  return pools;
}

export async function fetchSourceHttp(input: string | URL, init?: RequestInit): Promise<Response> {
  assertPublicHttpUrl(String(input));
  const { public: publicPool, trusted: trustedPool } = sourcePools();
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
