import { fetchSourceHttp } from './source-http.js';
import { sourceRequestContext, type SourceRequestCategory } from '../source-request-governor.js';
import { sourceUserAgent } from '../browser-kit/source-identity.js';

/** Native HTTP callers share capture accounting and the origin's source identity without changing inspection. */
export async function sourceFetch(input: string | URL, init?: RequestInit, category: SourceRequestCategory = 'document'): Promise<Response> {
  const request = () => {
    const headers = new Headers(init?.headers);
    if (!headers.has('user-agent')) headers.set('user-agent', sourceUserAgent());
    return fetchSourceHttp(input, { ...init, headers });
  };
  const governors = sourceRequestContext.getStore();
  if (!governors) return request();
  return (await governors.forOrigin(String(input)).run(request, { category, signal: init?.signal ?? undefined })).response;
}
