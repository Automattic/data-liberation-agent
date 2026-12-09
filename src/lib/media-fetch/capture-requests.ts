import { sourceRequestContext, type SourceRequestCategory } from '../source-request-governor.js';
import { sourceUserAgent } from '../browser-kit/source-identity.js';

/** Native HTTP callers share capture accounting and the origin's source identity without changing inspection. */
export async function sourceFetch(input: string | URL, init?: RequestInit, category: SourceRequestCategory = 'document'): Promise<Response> {
  const governor = sourceRequestContext.getStore()?.forOrigin(String(input));
  const request = () => {
    const headers = new Headers(init?.headers);
    if (!headers.has('user-agent')) headers.set('user-agent', sourceUserAgent(governor));
    return fetch(input, { ...init, headers });
  };
  if (!governor) return request();
  return (await governor.run(request, { category, signal: init?.signal ?? undefined })).response;
}
