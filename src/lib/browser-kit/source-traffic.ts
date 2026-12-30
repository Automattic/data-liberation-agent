import type { APIResponse, BrowserContext, Page, Request, Route } from 'playwright';
import { checkSourceResponse, sourceDocumentRefusal } from './source-document-address.js';
import { isSourceTransportThrottle } from '../source-request-governor.js';
import type { SourceRequestAttribution, SourceReplayOutcome, SourceRequestCategory, SourceRequestGovernors } from '../source-request-governor.js';
import { platformNavigationHeaders } from '../../platform/registry.js';

/** The step that needs a document, and the route it needs it for (default: the document's own URL). */
interface SourceDocumentPurpose { purpose: string; route?: string }

const traffic = new WeakMap<BrowserContext, { governors: SourceRequestGovernors; origin: string; category?: SourceRequestCategory; phase?: string; device?: string; documents?: SourceDocumentPurpose }>();

/** Device checks precede capture. Keep a bounded response handoff for this capture. */
const documents = new WeakMap<SourceRequestGovernors, Map<string, { url: string; status: number; headers: Record<string, string>; body: Buffer }>>();

export function categorizeSourceContext(context: BrowserContext, category: SourceRequestCategory): void {
  const state = traffic.get(context);
  if (state) { state.category = category; state.phase = category; }
}

const pagePhases = new WeakMap<Page, string>();
const replayOutcomes = new WeakMap<Request, SourceReplayOutcome>();
const pageDocuments = new WeakMap<Page, SourceDocumentPurpose>();
const loadedDocuments = new WeakMap<Page, Set<string>>();

/** Name the step every page document `target` loads belongs to; a page's own name wins over its context's. */
export function attributeSourceDocuments(target: BrowserContext | Page, purpose: string, route?: string): void {
  if ('context' in target) pageDocuments.set(target as Page, { purpose, route });
  else { const state = traffic.get(target); if (state) state.documents = { purpose, route }; }
}

function requestPage(request: Request): Page | undefined {
  try { return request.frame().page(); } catch { return undefined; /* No page for service workers. */ }
}

/** `false` for a browser request that is not a page document; undefined leaves a Node request to its category. */
function documentLoad(context: BrowserContext, request?: Request): SourceRequestAttribution['document'] {
  if (request && !isTopLevelNavigation(request)) return false;
  const state = traffic.get(context);
  const page = request && requestPage(request);
  const owner = page && pageDocuments.get(page) || state?.documents;
  if (!request) return owner && { purpose: owner.purpose, route: owner.route };
  return { purpose: owner?.purpose ?? state?.phase ?? 'unattributed', route: owner?.route ?? request.url() };
}

/** A page asking the source again for a document it already loaded is retrying, whatever step it serves. */
function countedDocumentLoad(context: BrowserContext, request?: Request, url = request?.url()): SourceRequestAttribution['document'] {
  const load = documentLoad(context, request);
  const page = request && requestPage(request);
  if (!load || !page || !url) return load;
  let loaded = loadedDocuments.get(page);
  if (!loaded) loadedDocuments.set(page, loaded = new Set());
  if (loaded.has(url)) return { ...load, purpose: 'retry' };
  loaded.add(url);
  return load;
}

/** Count a page document served from a response this capture already holds. */
export function recordSourceDocumentReuse(request: Request): void {
  const context = requestPage(request)?.context();
  const load = context && documentLoad(context, request);
  if (load) traffic.get(context!)?.governors.documentLoads.record('reused', load.purpose, load.route);
}

/** Give `context` the governor, origin and device of the capture context it observes alongside. */
export async function shareSourceTraffic(from: BrowserContext, context: BrowserContext): Promise<void> {
  const state = traffic.get(from);
  if (!state || from === context) return;
  await governSourceContext(context, state.governors, state.origin);
  Object.assign(traffic.get(context)!, { device: state.device, phase: state.phase });
}

export function attributeSourcePhase(target: BrowserContext | Page, phase: string): void {
  if ('context' in target) pagePhases.set(target as Page, phase);
  else { const state = traffic.get(target); if (state) state.phase = phase; }
}

export function attributeSourceDevice(context: BrowserContext, device: string): void {
  const state = traffic.get(context);
  if (state) state.device = device;
}

function attribution(context: BrowserContext, request?: Request): SourceRequestAttribution {
  const state = traffic.get(context);
  let phase = state?.phase;
  try { if (request) phase = pagePhases.get(request.frame().page()) ?? phase; } catch { /* No page for service workers. */ }
  return { phase, device: state?.device, outcome: request && replayOutcomes.get(request) || 'not_routed', url: request?.url() };
}

/** Misses are counted by the normal source ledger; hits never reach the source. */
export function attributeSourceReplay(context: BrowserContext, request: Request, outcome: SourceReplayOutcome): void {
  replayOutcomes.set(request, outcome);
  if (outcome === 'hit') sourceGovernorFor(context, request.url())?.attributeRequest(attribution(context, request));
}

async function documentIdentity(context: BrowserContext, url: string, headers: Record<string, string>): Promise<string> {
  const cookies = (await context.cookies(url)).map(({ name, value }) => `${name}=${value}`).join('; ');
  // Transport headers do not select a representation. All other headers, including
  // client hints and authorization, must agree; never equate desktop and phone UAs.
  const identity = Object.entries({ ...headers, cookie: headers.cookie ?? cookies })
    .filter(([name]) => !['accept-encoding', 'host', 'connection', 'content-length'].includes(name) && !name.startsWith(':'))
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([url, identity]);
}

export function forgetSourceDocument(governors: SourceRequestGovernors | undefined, url: string): void {
  const cache = governors && documents.get(governors);
  if (cache) for (const [key, response] of cache) if (response.url === url) cache.delete(key);
}

export async function takeSourceDocument(context: BrowserContext, url: string, headers: Record<string, string>) {
  const state = traffic.get(context);
  const cache = state && documents.get(state.governors);
  const key = await documentIdentity(context, url, headers);
  return cache?.get(key);
}

/** Make `context`'s next load of `url` ask the source rather than a response this capture kept. */
export function requireFreshSourceDocument(context: BrowserContext, url: string): void {
  forgetSourceDocument(traffic.get(context)?.governors, url);
}

/**
 * Session recorders. They draw nothing on the page, but re-serialize it after
 * every resize and mutation from a debounced timeout, which readiness cannot
 * tell from the source's own resize work: Clarity's 500 ms debounce was waited
 * out at every sampled width.
 */
const SESSION_RECORDER = /^https:\/\/(?:[\w-]+\.)*clarity\.ms\//;

/** Capture-owned state; contexts outside capture and third-party origins stay unchanged. */
export async function governSourceContext(context: BrowserContext, governors: SourceRequestGovernors, sourceUrl: string, sourceTelemetry?: import('../../platform/types.js').Platform['sourceTelemetry']): Promise<void> {
  traffic.set(context, { governors, origin: new URL(sourceUrl).origin });
  context.on('response', response => {
    const entry = nativeRequests.get(response.request());
    if (!entry) return;
    const observe = () => {
      entry.status = response.status();
      if (entry.status === 429 || entry.status === 503) {
        entry.throttled = true;
        recordInterruptedLoad(response.request());
        entry.governor.observeBrowserOutcome(entry.status, response.headers()['retry-after'], undefined, entry.routeUrl, entry.refusalAdmission, entry.category, entry.attribution);
      } else entry.governor.observeSourceResponse(entry.status, entry.category);
    };
    const check = sourceDocumentRefusal(response);
    if (check) entry.responseChecked = check.then(refusal => { if (!refusal) observe(); return refusal; });
    else observe();
  });
  const finish = async (request: Request, failed: boolean) => {
    const entry = nativeRequests.get(request);
    if (!entry) return;
    nativeRequests.delete(request);
    if (entry.responseChecked && await entry.responseChecked) return;
    if (failed && !entry.throttled && isSourceTransportThrottle(new Error(request.failure()?.errorText ?? ''))) recordInterruptedLoad(request);
    if (!entry.throttled) entry.governor.observeBrowserOutcome(failed ? undefined : entry.status, undefined,
      failed ? new Error(request.failure()?.errorText ?? '') : undefined, entry.routeUrl, entry.refusalAdmission, entry.category, entry.attribution);
  };
  context.on('requestfinished', request => finish(request, false));
  context.on('requestfailed', request => finish(request, true));
  await context.route(SESSION_RECORDER, async route => {
    governors.forOrigin(sourceUrl).attributeRequest({ ...attribution(context, route.request()), outcome: 'blocked:telemetry' });
    await route.abort('blockedbyclient').catch(() => {});
  });
  if (sourceTelemetry?.length) await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const matches = url.origin === new URL(sourceUrl).origin && sourceTelemetry.some(pattern => {
      if (typeof pattern === 'string') return url.pathname.startsWith(pattern);
      // Stateful flags must not make alternate requests escape the policy.
      return new RegExp(pattern.source, pattern.flags).test(url.pathname);
    });
    // Closing the page or context mid-request already handled this route.
    if (!matches) return route.fallback().catch(() => {});
    governors.forOrigin(sourceUrl).attributeRequest({ ...attribution(context, request), outcome: 'blocked:telemetry' });
    await route.abort('blockedbyclient').catch(() => {});
  });
}

/** Whether `context` is governed, and so already routes its requests. */
export function hasSourceTraffic(context: BrowserContext): boolean {
  return traffic.has(context);
}

export function sourceGovernorFor(context: BrowserContext, url: string) {
  const state = traffic.get(context);
  return state && new URL(url).origin === state.origin ? state.governors.forOrigin(url) : undefined;
}

const interruptedLoads = new WeakMap<Page, number>();

/** Monotonic per-page generation: a later healthy request cannot erase an earlier loss. */
export function sourceLoadInterruptions(page: Page): number {
  return interruptedLoads.get(page) ?? 0;
}

function recordInterruptedLoad(request: Request): void {
  if (request.isNavigationRequest() || request.method() !== 'GET') return;
  try {
    const page = request.frame().page();
    interruptedLoads.set(page, sourceLoadInterruptions(page) + 1);
  } catch { /* Service workers have no owning page. */ }
}

const pacedLoads = new WeakMap<Page, number>();

/**
 * Monotonic per-page milliseconds this capture's own rate ceiling held the
 * page's source loads back. A navigation that times out while it grew was
 * slowed by our pacing, not by the source.
 */
export function sourcePacingDelayMs(page: Page): number {
  return pacedLoads.get(page) ?? 0;
}

function recordPacedLoad(request: Request, ms: number): void {
  if (ms <= 0) return;
  try {
    const page = request.frame().page();
    pacedLoads.set(page, sourcePacingDelayMs(page) + ms);
  } catch { /* Service workers have no owning page. */ }
}

/** When the limiter took each request it is holding. */
const heldRequests = new WeakMap<Request, number>();
const releasedRequests = new WeakMap<Request, { at: number; heldMs: number }>();

/**
 * Whether this capture's own origin limiter is still holding a request the
 * page has issued. The page has asked for it, but the source has not: page
 * readiness must count it as in flight, and its clock has not started.
 */
export function sourceRequestHeld(request: Request): boolean {
  return heldRequests.has(request);
}

/** When the origin limiter released a request it held to the source, if it held it. */
export function sourceRequestReleasedAt(request: Request): number | undefined {
  return releasedRequests.get(request)?.at;
}

/** Milliseconds the origin limiter has held a request, or held it before release; 0 when it passed straight through. */
export function sourceRequestHeldMs(request: Request): number {
  const since = heldRequests.get(request);
  return since === undefined ? releasedRequests.get(request)?.heldMs ?? 0 : Date.now() - since;
}

const nativeRequests = new WeakMap<Request, {
  governor: ReturnType<SourceRequestGovernors['forOrigin']>;
  category: SourceRequestCategory;
  refusalAdmission?: number;
  responseChecked?: Promise<Error | undefined>;
  routeUrl?: string;
  status?: number;
  throttled?: boolean;
  attribution: SourceRequestAttribution;
}>();

/**
 * Preserve native streaming, multiplexing and range requests, even during
 * recovery. Native loads wait out the origin's pause and learned rate ceiling
 * by time and never hold a concurrency slot: Chromium's HTTP cache makes
 * same-URL loads wait for the first loader, so slot-holding loads could wait
 * forever on a load still queued for a slot.
 */
export async function continueSourceRoute(route: Route, context: BrowserContext, options: Parameters<Route['continue']>[0]): Promise<void> {
  const request = route.request();
  const governor = sourceGovernorFor(context, request.url());
  if (!governor) return route.continue(options);
  const requestAttribution = { ...attribution(context, request), document: countedDocumentLoad(context, request) };
  const heldFrom = Date.now();
  heldRequests.set(request, heldFrom);
  const abort = new AbortController();
  const close = () => abort.abort();
  context.once('close', close);
  let pacingStartedAt: number | undefined;
  try {
    await governor.admitSourceRequest(abort.signal);
    pacingStartedAt = Date.now();
    await governor.pace(abort.signal, isTopLevelNavigation(request));
  } finally {
    context.off('close', close);
    heldRequests.delete(request);
    const releasedAt = Date.now();
    releasedRequests.set(request, { at: releasedAt, heldMs: releasedAt - heldFrom });
    if (pacingStartedAt !== undefined) recordPacedLoad(request, Date.now() - pacingStartedAt);
  }
  nativeRequests.set(request, { governor, attribution: requestAttribution, category: request.resourceType() === 'document' ? traffic.get(context)?.category ?? 'document' : 'subresource', routeUrl: owningDocumentUrl(request), refusalAdmission: governor.refusalAdmission() });
  try { await route.continue(options); }
  catch (error) {
    nativeRequests.delete(request);
    throw error; // failure-class: operational
  }
}

function owningDocumentUrl(request: Request): string | undefined {
  try { return request.isNavigationRequest() ? request.url() : request.frame().url(); }
  catch { return undefined; /* Service-worker requests may have no frame. */ }
}

export async function rememberSourceDocument(context: BrowserContext, url: string, headers: Record<string, string>, response: { url: string; status: number; headers: Record<string, string>; body: Buffer }): Promise<void> {
  const state = traffic.get(context);
  if (!state || response.status !== 200 || response.headers['set-cookie']) return;
  let cache = documents.get(state.governors);
  if (!cache) documents.set(state.governors, cache = new Map());
  cache.set(await documentIdentity(context, url, headers), response);
  while (cache.size > 8) cache.delete(cache.keys().next().value!);
}

export async function sourceDocumentHtml(context: BrowserContext, url: string, headers: Record<string, string>): Promise<string | undefined> {
  const cached = await takeSourceDocument(context, url, headers);
  if (cached) return cached.body.toString('utf8');
  const response = await getSourceResponse(context, url, { headers, maxRedirects: 0, maxRetries: 0, timeout: 30_000 });
  try { return response.ok() ? await response.text() : undefined; }
  finally { await response.dispose(); }
}

/**
 * The Fetch Metadata headers Chromium sends with a typed top-level navigation.
 * Chromium adds them in its network stack, after routing, so neither
 * `headers()` nor `allHeaders()` holds them in a route handler. A Node-side
 * document request that stands in for a navigation must send them itself: an
 * origin may refuse a Chrome identity that arrives without them.
 */
const NAVIGATION_FETCH_METADATA: Readonly<Record<string, string>> = {
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
};

/** Add the navigation's Fetch Metadata to `headers`; a header the caller set wins. */
function withNavigationFetchMetadata(headers: Record<string, string> = {}): Record<string, string> {
  const own = new Set(Object.keys(headers).map(name => name.toLowerCase()));
  const metadata = Object.entries(NAVIGATION_FETCH_METADATA).filter(([name]) => !own.has(name));
  return { ...headers, ...Object.fromEntries(metadata) };
}

/** Document-only re-sampling uses the same context identity and origin admission. */
export async function getSourceResponse(context: BrowserContext, url: string, options: NonNullable<Parameters<BrowserContext['request']['get']>[1]> = {}): Promise<APIResponse> {
  const response = await governedResponse(context, url, timeout => context.request.get(url, { ...options, headers: withNavigationFetchMetadata(options.headers), timeout, maxRedirects: 0, maxRetries: 0 }), 4, url, 'device-check', options.timeout);
  if (options.headers && response.ok()) await rememberSourceDocument(context, url, options.headers, {
    url, status: response.status(), headers: response.headers(), body: await response.body(),
  });
  return response;
}

/**
 * A caller's `timeout` includes ordinary origin admission, but not the shared
 * throttle cooldown. The task receives the active budget left after admission.
 */
async function governedResponse(context: BrowserContext, url: string, task: (timeout: number | undefined) => Promise<APIResponse>, maxAttempts: number, routeUrl: string | undefined = url, category: SourceRequestCategory = traffic.get(context)?.category ?? 'document', timeout?: number, request?: Request): Promise<APIResponse> {
  const governor = sourceGovernorFor(context, url);
  if (!governor) return task(timeout).then(checkSourceResponse);
  const requestAttribution = { ...attribution(context, request), url, document: countedDocumentLoad(context, request, url) };
  const bounded = timeout !== undefined && timeout > 0;
  const deadline = bounded ? governor.activeTime() + timeout : undefined;
  const abort = new AbortController();
  const close = () => abort.abort();
  context.once('close', close);
  const cancel = bounded ? governor.scheduleTimeout(() => abort.abort(new DOMException('Source request timed out', 'TimeoutError')), timeout) : undefined;
  try {
    const result = await governor.run(async () => {
      const response = await task(deadline === undefined ? timeout : Math.max(1, deadline - governor.activeTime())).then(checkSourceResponse);
      const headers = new Headers(response.headersArray().map(({ name, value }): [string, string] => [name, value]));
      return { status: response.status(), headers, response, body: { cancel: () => response.dispose() } };
    }, { browser: true, maxAttempts, routeUrl, category, signal: abort.signal, attribution: requestAttribution });
    return result.response.response;
  } finally {
    cancel?.();
    context.off('close', close);
  }
}

function isTopLevelNavigation(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try { return request.frame().parentFrame() === null; }
  catch { return true; /* A popup's first navigation precedes its frame. */ }
}

/**
 * The headers a registered platform declares for this top-level navigation
 * (`Platform.navigationRequestHeaders`), or undefined. Chromium ignores
 * overrides of the headers it owns on a continued request, so such a request
 * must be fetched through `fetchSourceRoute` and fulfilled.
 */
export function sourceNavigationHeaders(request: Request, url = request.url()): Record<string, string> | undefined {
  const declared = platformNavigationHeaders(url);
  return declared && isTopLevelNavigation(request) ? declared : undefined;
}

function withNavigationHeaders(request: Request, url: string, headers: Record<string, string>): Record<string, string> {
  const declared = sourceNavigationHeaders(request, url);
  if (!declared) return headers;
  const merged = Object.fromEntries(Object.entries(headers).filter(([name]) => !Object.keys(declared).some(key => key.toLowerCase() === name.toLowerCase())));
  for (const [name, value] of Object.entries(declared)) merged[name.toLowerCase()] = value;
  return merged;
}

/** Also used by page-level document interception, which precedes context routing. */
export async function fetchSourceRoute(route: Route, options: NonNullable<Parameters<Route['fetch']>[0]> = {}, maxAttempts = 4, context = route.request().frame().page().context()): Promise<APIResponse> {
  const state = traffic.get(context);
  const url = options.url ?? route.request().url();
  const requested = options.headers ?? route.request().headers();
  const headers = isTopLevelNavigation(route.request()) ? withNavigationFetchMetadata(requested) : requested;
  const fetchOptions = { ...options, headers: withNavigationHeaders(route.request(), url, headers), maxRedirects: 0, maxRetries: 0 };
  if (!state || new URL(url).origin !== state.origin) return route.fetch(fetchOptions).then(checkSourceResponse);
  return governedResponse(context, url, timeout => route.fetch({ ...fetchOptions, timeout }), maxAttempts, owningDocumentUrl(route.request()), route.request().resourceType() === 'document' ? state.category ?? 'document' : 'subresource', options.timeout, route.request());
}
