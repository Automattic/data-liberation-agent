import { continueSourceRoute, fetchSourceRoute, hasSourceTraffic, recordSourceDocumentReuse, sourceGovernorFor, sourceLoadInterruptions, takeSourceDocument, rememberSourceDocument } from './browser-kit/source-traffic.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import type { Page, Route, Response } from 'playwright';
import { assertPublicHttpUrl } from './media-fetch/safe-fetch.js';
import { serverRedirectTarget, navigationDocumentUrl } from './screenshot/document-integrity.js';
import { sameHttpSite } from './screenshot/same-origin.js';
import { nonHtmlDocumentError } from './screenshot/absent-document.js';
import { inPlaceView, inPlaceViewDocument } from './screenshot/in-place-views.js';
import { documentRequestUrl, sameDocumentPath } from './url/route-key.js';
import type { SiteRouteScope } from '../platform/types.js';
import { routeInScope, validateRouteScope } from './url/route-scope.js';
import { SOURCE_DOCUMENT_MAX_TOTAL_BYTES, sourceDocumentBudgetExceeded } from './source-document-policy.js';

import { holdMobileRedirects, type MobileRedirect } from './mobile-redirect.js';
import { SOURCE_OUTCOME_SCHEMA } from './diagnostics/schemas.js';
import type { DiagnosticCode } from './diagnostics/codes.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const SOURCE_NAVIGATION_LIMITS = { hops: 4, timeoutMs: 30_000, refreshDelayMs: 5_000 } as const;
/**
 * Per-request bound for the serial unscheduled-link probe (up to 32 links, one
 * after another). Navigation hops are bounded by the navigation budget alone;
 * this keeps one unresponsive candidate from stalling the whole probe pass.
 */
export const SOURCE_LINK_PROBE_REQUEST_MS = 5_000;
/**
 * A navigation that timed out before its document arrived is retried once with
 * this multiple of the navigation budget. A slow but healthy origin (a cold
 * server-rendered cache can take 15 to 30 s per document under parallel
 * capture) then gets one patient request instead of several identical ones that
 * all time out the same way; a dead origin costs two requests, not four.
 */
export const SLOW_SOURCE_BUDGET_FACTOR = 2;
/** The longest budget any single source navigation may use. */
export function maxSourceNavigationBudgetMs(): number { return SOURCE_NAVIGATION_LIMITS.timeoutMs * SLOW_SOURCE_BUDGET_FACTOR; }
/** Diagnostic code for a document that only arrived on the single slow-source retry. */
export const SOURCE_NAVIGATION_SLOW = 'source_navigation_slow' as const satisfies DiagnosticCode;
/** Diagnostic code for a navigation retried because this capture's own rate ceiling, not the source, made it time out. */
export const SOURCE_NAVIGATION_PACED = 'source_navigation_paced' as const satisfies DiagnosticCode;
/**
 * True for a navigation that ran out of time, as opposed to a policy or
 * transport failure. The redirect chain's own "time budget exhausted" is a
 * timeout too, although it is raised as a `SourceNavigationError`.
 */
export function isNavigationTimeout(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	if (error instanceof SourceNavigationError) return error.message === 'Source navigation time budget exhausted';
	return error.name === 'TimeoutError' || /\bTimeout \d+ms exceeded\b/.test(error.message);
}
/** Pause before asking again: the browser shows its error page first, which would interrupt an immediate navigation. */
const CONNECTION_RETRY_DELAY_MS = 1_000;
/**
 * True when the operating system gave up on the connection itself (`read
 * ETIMEDOUT`): the peer stopped acknowledging before the navigation budget ran
 * out. Only the message's own line counts; the call log below it names URLs.
 */
function isConnectionTimeout(error: unknown): boolean {
	return error instanceof Error && /\b(?:read|connect) ETIMEDOUT\b/.test(error.message.split('\n')[0]!);
}
/** Diagnostic code for a delivered source document whose `load` event did not fire within the navigation budget. */
export const SOURCE_LOAD_INCOMPLETE = 'source_load_incomplete' as const satisfies DiagnosticCode;
/** Diagnostic code for a delivered document whose script re-navigated to its own route with a different query. */
export const SOURCE_SCRIPT_NAVIGATION = 'source_script_navigation' as const satisfies DiagnosticCode;
/**
 * True when a script navigation from the delivered document `executed` to
 * `address` stays on the same route: same origin and path, differing at most
 * in its query (a browser-language redirect appending a marker parameter, or an
 * exact reload). Path, origin and scheme changes remain unexplained.
 */
export function sameRouteScriptNavigation(address: string, executed: string): boolean {
	return sameDocumentPath(address, executed);
}
/** Diagnostic code for a content-less delivered document whose script sent the route to another same-site page. */
export const SOURCE_SCRIPT_REDIRECT = 'source_script_redirect' as const satisfies DiagnosticCode;
const RENDERABLE_ELEMENTS = 'img, picture, video, audio, iframe, embed, object, svg, canvas, input, select, textarea, button';
/**
 * True when a delivered document renders nothing of its own: no text and no
 * media or form control outside its head, scripts, styles, templates and
 * `noscript`. A script navigation away from such a document (an entry or
 * language stub) is a redirect hop; a document with content keeps the
 * unexplained-navigation failure.
 */
export function contentlessDocument(html: string): boolean {
	const $ = load(html);
	$('head, script, style, template, noscript').remove();
	return !$.root().text().trim() && !$(RENDERABLE_ELEMENTS).length;
}
/** Proven policy/identity failures are permanent; transport failures retain normal navigation retry. */
export class SourceNavigationError extends Error {}

/** Explain an observed cross-site navigation without guessing why access is withheld. */
export function externalNavigationMessage(destination: string): string {
	return `This page sends visitors to another site (${new URL(destination).host}), so there is no public page to copy. If this is an editor, preview, or sign-in-protected link, publish the site and import its public address.`;
}
export type RedirectMechanism = 'http' | 'refresh-header' | 'meta-refresh';
interface DocumentResponse { url: string; status: number; headers: Record<string, string>; body: string }
interface RenderedResponse { url: string; status: number; headers: Record<string, string>; body: Buffer }
interface RedirectDeclaration { mechanism: RedirectMechanism; target: string; delayMs: number; reload?: true }
export interface ExternalBoundary {
	schema: typeof SOURCE_OUTCOME_SCHEMA;
	kind: 'external-redirect';
	requestedUrl: string;
	/** Shared-origin ownership boundary, when narrower than the HTTP site. */
	routeScope?: SiteRouteScope;
	initialStatus: number;
	mechanism: RedirectMechanism;
	target: { origin: string; sha256: string; fetched: false };
	evidence: { path: string; sha256: string };
	viewport: number;
	browserProfile: { isMobile: boolean; hasTouch: boolean };
}
export interface BoundaryObservation { requestedUrl: string; responses: DocumentResponse[]; declaration: RedirectDeclaration; elapsedMs: number; routeScope?: SiteRouteScope }
export function navigationDigest(bytes: string | Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function safeTarget(url: string, publicUrlsOnly: boolean): URL {
	const target = new URL(url);
	if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new SourceNavigationError('Source redirect has an unsafe scheme or credentials');
	if (publicUrlsOnly) assertPublicHttpUrl(target.href);
	return target;
}

/** Adapter-owned virtual documents, installed through the page's init hook.
 * The loader must preserve the requested route identity and return undefined
 * for documents it does not own. Ordinary acquisition remains unchanged. */
const documentLoaders = new WeakMap<Page, (url: string, timeout: number) => Promise<RenderedResponse | undefined>>();
export function installSourceDocumentLoader(page: Page, loader: (url: string, timeout: number) => Promise<RenderedResponse | undefined>): void {
	documentLoaders.set(page, loader);
}

/** The responses each page's current document was rendered from, by URL, redirect hops included. */
const pageResponses = new WeakMap<Page, Map<string, RenderedResponse>>();
/** Responses handed to a page for its next navigation; each serves once. */
const handedResponses = new WeakMap<Page, Map<string, RenderedResponse>>();
/** Hints that let a source answer each viewport of one identity differently. */
const VIEWPORT_VARIANCE = /\b(?:sec-ch-)?(?:viewport-width|viewport-height|width|dpr)\b|\*/i;

/** A handed response sets no cookies: the session it belongs to already moved on. */
function withoutSetCookie(response: RenderedResponse): RenderedResponse {
	return { ...response, headers: Object.fromEntries(Object.entries(response.headers).filter(([name]) => name !== 'set-cookie')) };
}

/**
 * Let `target`'s next navigation render the source responses `source` was
 * rendered from, instead of asking the source for the same route again. Both
 * pages must have one browser identity and session (the same page, a sibling,
 * or a context opened from its storage state). Only the next load is served:
 * any retry asks the source. Nothing is handed on when the responses do not
 * stand for the document `source` shows: a script reload replaced it, or the
 * source declares it varies by viewport.
 */
export function reuseSourceDocument(source: Page, target: Page): void {
	const responses = [...pageResponses.get(source) ?? []];
	if (!responses.length || responses.some(([, response]) => VIEWPORT_VARIANCE.test(response.headers.vary ?? ''))) return;
	handedResponses.set(target, new Map(responses.map(([url, response]) => [url, withoutSetCookie(response)])));
}

/** The document each page's own late reload fetched: what the source serves once it knows this viewport. */
const reloadedDocuments = new WeakMap<Page, RenderedResponse>();

/** Whether the page's own script replaced its document while capture prepared or observed it. */
export function sourceReloaded(page: Page): boolean { return reloadedDocuments.has(page); }

/**
 * Let `target`'s next navigation render the document `source` reloaded itself
 * to. The source chose that document for this profile's viewport, so its
 * script has no reason to reload again, even when parallel pages keep changing
 * what the source remembers about their shared session.
 */
export function reuseReloadedDocument(source: Page, target: Page): void {
	const response = reloadedDocuments.get(source);
	if (response) handedResponses.set(target, new Map([[response.url, withoutSetCookie(response)]]));
}

/** Pages whose current document capture has shown at another size. */
const resizedDocuments = new WeakSet<Page>();
/** Record capture's own resizes of `page`; a new navigation starts unresized. */
export function trackCaptureResizes(page: Page): void {
	if (!page.setViewportSize) return;
	const setViewportSize = page.setViewportSize.bind(page);
	page.setViewportSize = async size => {
		const current = page.viewportSize();
		if (current?.width !== size.width || current.height !== size.height) resizedDocuments.add(page);
		await setViewportSize(size);
	};
}
export function captureResized(page: Page): boolean { return resizedDocuments.has(page); }

function takeHandedResponse(route: Route, url: string): RenderedResponse | undefined {
	const handed = handedResponses.get(route.request().frame().page());
	const response = handed?.get(url);
	if (!response) return undefined;
	handed!.delete(url);
	recordSourceDocumentReuse(route.request());
	return response;
}

/**
 * Serve or account for the document navigations of a page that navigates with
 * a plain `goto`: a handed response renders, anything else goes to the source
 * through its origin governor. Returns the release.
 */
export async function routeSourceDocuments(page: Page): Promise<() => Promise<void>> {
	// Turning interception on and off mid-load costs a page the statuses of its
	// failed fonts, so a page with nothing to serve or govern is left alone.
	if (!handedResponses.has(page) && !hasSourceTraffic(page.context())) return async () => {};
	const handler = async (route: Route) => {
		const request = route.request();
		if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return route.fallback();
		// A plain `goto` cannot be handed a redirect hop: Chromium does not route its target.
		const handed = request.method() === 'GET' && handedResponses.get(page)?.get(request.url())?.status === 200 ? takeHandedResponse(route, request.url()) : undefined;
		if (handed) return route.fulfill({ status: handed.status, headers: decodedHeaders(handed.headers), body: handed.body });
		return sourceGovernorFor(page.context(), request.url()) ? continueSourceRoute(route, page.context(), {}) : route.fallback();
	};
	await page.route('**/*', handler);
	return () => page.unroute('**/*', handler);
}

async function readSourceResponse(route: Route, url: string, timeout: number, reuse = true): Promise<{response: DocumentResponse; rendered: RenderedResponse}> {
	// An observed in-place view has no server document: serve the document it
	// is rendered in, which `selectInPlaceView` then switches to the view.
	const view = inPlaceView(url);
	if (view) {
		const { rendered } = await readSourceResponse(route, view.documentUrl, timeout, reuse);
		const body = Buffer.from(inPlaceViewDocument(rendered.body.toString('utf8'), view.documentUrl));
		return { rendered: { ...rendered, url, body }, response: { url, status: rendered.status, headers: rendered.headers, body: body.toString('utf8') } };
	}
	const page = route.request().frame().page();
	const handed = reuse ? takeHandedResponse(route, url) : undefined;
	const acquired = handed ? { rendered: handed, response: { ...handed, body: handed.body.toString('utf8') } } : await acquireSourceResponse(route, url, timeout, reuse);
	let responses = pageResponses.get(page);
	if (!responses) pageResponses.set(page, responses = new Map());
	if (acquired.rendered.status < 400) responses.set(url, acquired.rendered);
	return acquired;
}

async function acquireSourceResponse(route: Route, url: string, timeout: number, reuse: boolean): Promise<{response: DocumentResponse; rendered: RenderedResponse}> {
	const supplied = await documentLoaders.get(route.request().frame().page())?.(url, timeout);
	if (supplied) {
		const exceeded = sourceDocumentBudgetExceeded(supplied.body);
		if (exceeded) throw new SourceNavigationError(exceeded); // failure-class: operational
		return { rendered: supplied, response: { ...supplied, body: supplied.body.toString('utf8') } };
	}
	const cached = reuse && await takeSourceDocument(route.request().frame().page().context(), url, await route.request().allHeaders());
	if (cached) recordSourceDocumentReuse(route.request());
	if (cached) return { rendered: cached, response: { ...cached, body: cached.body.toString('utf8') } };
	const acquired = await fetchSourceRoute(route, {url, maxRedirects: 0, maxRetries: 0, timeout}, 1);
	try {
		const headers = acquired.headers();
		const status = acquired.status();
		const declared = Object.fromEntries(['location', 'refresh', 'content-type'].filter(key => headers[key] !== undefined).map(key => [key, headers[key]!]));
		// A successful non-HTML response is an absent page (nonHtmlDocumentError):
		// its bytes are never parsed or rendered, so the document byte budget does
		// not apply. Binary bytes decoded as UTF-8 would also grow up to 3x.
		if (status >= 200 && status < 300 && nonHtmlDocumentError(headers['content-type'])) return {rendered: {url, status, headers, body: Buffer.alloc(0)}, response: {url, status, headers: declared, body: ''}};
		// Content-Length cannot tell markup from inline media, so it is held to the total ceiling only.
		const declaredLength = Number(headers['content-length'] ?? 0);
		if (declaredLength > SOURCE_DOCUMENT_MAX_TOTAL_BYTES) throw new SourceNavigationError(`Source document exceeds total byte ceiling (${declaredLength} bytes; Content-Length; limit ${SOURCE_DOCUMENT_MAX_TOTAL_BYTES})`); // failure-class: operational
		const body = await acquired.body();
		const exceeded = sourceDocumentBudgetExceeded(body);
		if (exceeded) throw new SourceNavigationError(exceeded); // failure-class: operational
		if (reuse) await rememberSourceDocument(route.request().frame().page().context(), url, await route.request().allHeaders(), { url, status, headers, body });
		return {rendered: {url, status, headers, body}, response: {url, status, headers: declared, body: body.toString('utf8')}};
	} finally { await acquired.dispose(); }
}

function decodedHeaders(headers: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(headers).filter(([key]) => !['content-encoding', 'content-length', 'transfer-encoding'].includes(key)));
}

function insideTemplate(element: import('domhandler').AnyNode): boolean {
	// Template contents have a document-fragment parent; selector .parents()
	// stops there, while raw ancestry retains the owning template element.
	for (let parent = element.parent; parent; parent = parent.parent) if ('name' in parent && parent.name === 'template') return true;
	return false;
}

/** Same-document reload is a supported cleanup lifecycle, not an alias or drift exemption. */
export async function replaySourceReload(route: Route, url: string, timeoutMs: number = SOURCE_NAVIGATION_LIMITS.timeoutMs): Promise<void> {
	let rendered: RenderedResponse | undefined;
	const governor = sourceGovernorFor(route.request().frame().page().context(), url);
	const inspected = await inspectSourceDocument(url, async (current, timeout) => {
		const acquired = await readSourceResponse(route, current, timeout, false); rendered = acquired.rendered; return acquired.response;
	}, false, timeoutMs, undefined, () => governor?.activeTime() ?? Date.now());
	if (inspected.boundary || inspected.finalUrl !== url || inspected.status >= 400 || nonHtmlDocumentError(inspected.response?.headers['content-type'], inspected.response?.body)) throw new Error('Source reload changed its document identity or response outcome');
	await route.fulfill({status: rendered!.status, headers: decodedHeaders(rendered!.headers), body: rendered!.body});
	// What the page shows now came from its reload, which a fresh page may not repeat.
	const page = route.request().frame().page();
	pageResponses.delete(page);
	reloadedDocuments.set(page, rendered!);
}

/** Interpret only explicit response declarations. A script changing location is not an alias. */
export function documentRedirect(response: DocumentResponse): RedirectDeclaration | undefined {
	if (REDIRECT_STATUSES.has(response.status)) {
		if (!response.headers.location) throw new SourceNavigationError('Source HTTP redirect has no Location');
		return { mechanism: 'http', target: new URL(response.headers.location, response.url).href, delayMs: 0 };
	}
	if (response.status < 200 || response.status >= 300) return;
	const declarations: Array<{mechanism: RedirectMechanism; value: string; baseUrl: string}> = [];
	if (response.headers.refresh) declarations.push({mechanism: 'refresh-header', value: response.headers.refresh, baseUrl: response.url});
	if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(response.headers['content-type'] ?? '')) {
		const $ = load(response.body);
		$('meta[http-equiv]').each((_index, element) => {
			if ($(element).attr('http-equiv')?.trim().toLowerCase() === 'refresh' && !insideTemplate(element)) {
				const baseUrl = new URL($('base[href]').filter((_index, base) => !insideTemplate(base)).first().attr('href') ?? response.url, response.url).href;
				declarations.push({mechanism: 'meta-refresh', value: $(element).attr('content') ?? '', baseUrl});
			}
		});
	}
	if (!declarations.length) return;
	if (declarations.length !== 1) throw new SourceNavigationError('Source redirect declarations are ambiguous');
	const {mechanism, value, baseUrl} = declarations[0]!;
	const reload = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*;?\s*$/.exec(value);
	if (reload) {
		const delayMs = Number(reload[1]) * 1000;
		if (!Number.isFinite(delayMs)) throw new SourceNavigationError('Source refresh delay is unsupported');
		// An omitted destination reloads the response document, not its authored
		// resource base. Long reload timers do not delay ordinary baseline capture.
		return {mechanism, target: response.url, delayMs, reload: true};
	}
	const match = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*;\s*url\s*=\s*(.*?)\s*$/i.exec(value);
	if (!match) throw new SourceNavigationError('Source refresh declaration is unsupported');
	const delayMs = Number(match[1]) * 1000;
	if (delayMs > SOURCE_NAVIGATION_LIMITS.refreshDelayMs) throw new SourceNavigationError('Source refresh exceeds initial navigation delay budget');
	const address = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
	if (!address) throw new SourceNavigationError('Source refresh has no destination');
	return {mechanism, target: new URL(address, baseUrl).href, delayMs};
}

/**
 * Confined raw source evidence retains complete declarations: at most the
 * navigation hop limit of document-policy-bounded responses. Terminal documents
 * are not retained here. Public records expose no destination query/path.
 */
export function storeExternalBoundary(directory: string, observation: BoundaryObservation, viewport: number, browserProfile: ExternalBoundary['browserProfile']): ExternalBoundary {
	const bytes = JSON.stringify(observation);
	const path = `source-outcomes/${randomUUID()}.json`;
	mkdirSync(join(directory, 'source-outcomes'), {recursive: true});
	writeFileSync(join(directory, path), bytes);
	return {schema: SOURCE_OUTCOME_SCHEMA, kind: 'external-redirect', requestedUrl: observation.requestedUrl,
		...(observation.routeScope ? {routeScope: observation.routeScope} : {}),
		initialStatus: observation.responses[0]!.status, mechanism: observation.declaration.mechanism,
		target: {origin: new URL(observation.declaration.target).origin, sha256: navigationDigest(observation.declaration.target), fetched: false},
		evidence: {path, sha256: navigationDigest(bytes)}, viewport, browserProfile};
}

export function boundaryIdentity(outcome: ExternalBoundary): string {
	return JSON.stringify([outcome.requestedUrl, outcome.initialStatus, outcome.mechanism, outcome.target.origin, outcome.target.sha256, outcome.target.fetched, outcome.routeScope]);
}

/** Re-derive the frozen boundary from hashed raw responses, never from the current source. */
export function validateExternalBoundary(outcome: ExternalBoundary, bytes: Buffer): void {
	if (outcome.schema !== SOURCE_OUTCOME_SCHEMA || outcome.kind !== 'external-redirect' || outcome.target?.fetched !== false ||
		!Number.isFinite(outcome.viewport) || outcome.viewport <= 0 || typeof outcome.browserProfile?.isMobile !== 'boolean' || typeof outcome.browserProfile?.hasTouch !== 'boolean') throw new Error('Invalid external source outcome');
	const evidence = JSON.parse(bytes.toString()) as BoundaryObservation;
	if (evidence.routeScope) validateRouteScope(evidence.routeScope);
	if (JSON.stringify(evidence.routeScope) !== JSON.stringify(outcome.routeScope) || !routeInScope(outcome.requestedUrl, evidence.routeScope)) throw new Error('Source outcome route ownership mismatch');
	if (evidence.requestedUrl !== outcome.requestedUrl || !evidence.responses?.length || evidence.responses.length > SOURCE_NAVIGATION_LIMITS.hops || !Number.isFinite(evidence.elapsedMs) || evidence.elapsedMs < 0 || evidence.elapsedMs > maxSourceNavigationBudgetMs()) throw new Error('Source outcome identity or navigation budget mismatch');
	safeTarget(evidence.requestedUrl, false);
	let expected = documentRequestUrl(evidence.requestedUrl);
	const visited = new Set<string>();
	let declaration: RedirectDeclaration | undefined;
	for (const response of evidence.responses) {
		if (response.url !== expected || visited.has(expected) || !sameHttpSite(safeTarget(response.url, false).href, evidence.requestedUrl) || !routeInScope(response.url, evidence.routeScope) || sourceDocumentBudgetExceeded(response.body)) throw new Error('Invalid source redirect response chain');
		visited.add(expected);
		declaration = documentRedirect(response);
		if (!declaration) throw new Error('Source outcome lacks a redirect declaration');
		expected = documentRequestUrl(safeTarget(declaration.target, false).href);
		if ((!sameHttpSite(expected, evidence.requestedUrl) || !routeInScope(expected, evidence.routeScope)) && response !== evidence.responses.at(-1)) throw new Error('Source evidence followed an external boundary');
	}
	if (!declaration || (sameHttpSite(declaration.target, evidence.requestedUrl) && routeInScope(declaration.target, evidence.routeScope)) || outcome.initialStatus !== evidence.responses[0]!.status ||
		outcome.mechanism !== declaration.mechanism || outcome.target.origin !== new URL(declaration.target).origin ||
		outcome.target.sha256 !== navigationDigest(declaration.target) || JSON.stringify(evidence.declaration) !== JSON.stringify(declaration)) throw new Error('Source external boundary provenance mismatch');
}

/** The bounded unscheduled-link inspector uses the same response declarations and boundary policy. */
export async function inspectSourceDocument(requestedUrl: string, acquire: (url: string, timeoutMs: number) => Promise<DocumentResponse>, publicUrlsOnly = false, timeoutMs: number = SOURCE_NAVIGATION_LIMITS.timeoutMs, routeScope?: SiteRouteScope, now = Date.now): Promise<{status: number; response?: DocumentResponse; finalUrl?: string; boundary?: BoundaryObservation; reload?: RedirectDeclaration}> {
	const deadline = now() + timeoutMs;
	safeTarget(requestedUrl, publicUrlsOnly);
	if (routeScope) validateRouteScope(routeScope);
	if (!routeInScope(requestedUrl, routeScope)) throw new SourceNavigationError('Source document is outside its adapter route scope');
	let current = documentRequestUrl(requestedUrl);
	let finalUrl = requestedUrl;
	const visited = new Set<string>();
	const responses: DocumentResponse[] = [];
	for (let hop = 0; hop < SOURCE_NAVIGATION_LIMITS.hops; hop++) {
		if (visited.has(current)) throw new SourceNavigationError('Source redirect loop');
		visited.add(current);
		const remaining = deadline - now();
		if (remaining <= 0) throw new SourceNavigationError('Source navigation time budget exhausted');
		// Each hop may use what remains of the chain budget: a slow but healthy
		// document must not fail under a tighter per-response cap. Callers that
		// need a per-request bound (the link probe) apply it in `acquire`.
		const response = await acquire(current, remaining);
		if (now() > deadline) throw new SourceNavigationError('Source navigation time budget exhausted');
		if (response.url !== current) throw new SourceNavigationError('Source response identity mismatch');
		const exceeded = sourceDocumentBudgetExceeded(response.body);
		if (exceeded) throw new SourceNavigationError(exceeded); // failure-class: operational
		const declaration = documentRedirect(response);
		if (!declaration || declaration.reload) return {status: response.status, response, finalUrl, ...(declaration?.reload ? {reload: declaration} : {})};
		responses.push(response);
		const target = safeTarget(declaration.target, publicUrlsOnly);
		if (!sameHttpSite(target.href, requestedUrl) || !routeInScope(target.href, routeScope)) return {status: responses[0]!.status, boundary: {requestedUrl, responses, declaration, elapsedMs: now() - (deadline - timeoutMs), ...(routeScope ? {routeScope} : {})}};
		current = documentRequestUrl(target.href);
		finalUrl = target.href;
	}
	throw new SourceNavigationError('Source redirect hop budget exhausted');
}

/**
 * Inspect the actual main-document response before it executes. Same-origin
 * redirects retain browser URL identity; declarations are acquired through
 * one bounded manual chain (browser HTTP follow-ups bypass route handlers).
 * External declarations end at an inert
 * document, before any destination request, and are returned as evidence rather
 * than as portable HTML. Unknown script navigation is never classified as a redirect.
 * A script reload of the delivered document is its own lifecycle, replayed through
 * the bounded reload acquisition that baseline capture also accepts. That
 * includes a script navigation to the same origin and path with a different
 * query: the route keeps its requested identity and the delivered address is
 * returned as `scriptNavigationUrl` evidence.
 *
 * The time budget bounds document arrival (`domcontentloaded`); a document that
 * never arrives fails with a (retryable) timeout. The `load` event is awaited
 * within what remains of the same budget, and `loadIncomplete` reports a
 * delivered document whose subresources were still pending when it ran out.
 */
type SourceNavigationOptions = {timeoutMs?: number; publicUrlsOnly?: boolean; routeScope?: SiteRouteScope; /** Cap on the best-effort `load` wait after the document is parsed. */ loadWaitMs?: number; /** An advisory light render must not reload to recover a lost subresource. */ singleAttempt?: boolean};
type SourceNavigationResult = {response: Response | null; loadIncomplete?: true; subresourceLoss?: true; navigationUrl?: string; redirectedTo?: string; boundary?: BoundaryObservation; /** Same-route query the delivered document's script navigated to, replayed as its reload. */ scriptNavigationUrl?: string; /** Same-site address a content-less delivered document's script sent the route to; `redirectedTo` holds where that chain ended. */ scriptRedirectUrl?: string; mobileRedirects?: MobileRedirect[]};

/**
 * Navigation for callers without their own retry loop (frozen source
 * evidence): a document that did not arrive within the budget gets the single
 * slow-source retry capture navigation also gives it, at
 * `SLOW_SOURCE_BUDGET_FACTOR` times the budget. A cold server-rendered origin
 * that capture accepted on its slow retry must not leave the reference of the
 * same route unready. A connection that died under the request says nothing
 * about the source's speed: it is asked once more, on a new connection, at the
 * same budget. Policy failures do not retry, and the origin governor already
 * retries refused and reset connections.
 * `slow` reports the timed-out first attempt as evidence.
 */
export async function navigateSlowSourceDocument(page: Page, requestedUrl: string, options: SourceNavigationOptions = {}): Promise<SourceNavigationResult & {slow?: {budgetMs: number; retryBudgetMs: number; error: string}}> {
	const budgetMs = options.timeoutMs ?? SOURCE_NAVIGATION_LIMITS.timeoutMs;
	try {
		return await navigateSourceDocument(page, requestedUrl, {...options, timeoutMs: budgetMs});
	} catch (error) {
		if (isConnectionTimeout(error)) {
			await new Promise(resolve => setTimeout(resolve, CONNECTION_RETRY_DELAY_MS));
			return navigateSourceDocument(page, requestedUrl, {...options, timeoutMs: budgetMs});
		}
		if (!isNavigationTimeout(error)) throw error; // failure-class: operational
		const retryBudgetMs = budgetMs * SLOW_SOURCE_BUDGET_FACTOR;
		const result = await navigateSourceDocument(page, requestedUrl, {...options, timeoutMs: retryBudgetMs});
		return {...result, slow: {budgetMs, retryBudgetMs, error: (error as Error).message.split('\n')[0]!}};
	}
}

export async function navigateSourceDocument(page: Page, requestedUrl: string, options: SourceNavigationOptions = {}): Promise<SourceNavigationResult> {
	const governor = sourceGovernorFor(page.context(), requestedUrl);
	const now = () => governor?.activeTime() ?? Date.now();
	const deadline = now() + (options.timeoutMs ?? SOURCE_NAVIGATION_LIMITS.timeoutMs);
	for (let attempt = 1; ; attempt++) {
		const before = sourceLoadInterruptions(page);
		const result = await navigateSourceDocumentAttempt(page, requestedUrl, {...options, timeoutMs: Math.max(1, deadline - now())});
		if (sourceLoadInterruptions(page) === before || result.boundary || result.redirectedTo) return result;
		// A reset/429/503 can finish the browser's load event without delivering
		// the resource. Replay the document, not individual scripts/styles, so
		// native streaming and execution order survive. Admission honors backoff.
		if (options.singleAttempt || attempt >= 4 || now() >= deadline) return {...result, subresourceLoss: true};
	}
}

/** `goto` rejections caused by another main-frame navigation taking over. */
const INTERRUPTED_NAVIGATION = /interrupted by another navigation|net::ERR_ABORTED|frame was detached/i;
/** Longest wait for the guard to receive the navigation that interrupted `goto`. */
const INTERRUPTED_NAVIGATION_GRACE_MS = 1_000;

async function navigateSourceDocumentAttempt(page: Page, requestedUrl: string, options: {timeoutMs?: number; publicUrlsOnly?: boolean; routeScope?: SiteRouteScope; loadWaitMs?: number}): Promise<{response: Response | null; loadIncomplete?: true; navigationUrl?: string; redirectedTo?: string; boundary?: BoundaryObservation; scriptNavigationUrl?: string; scriptRedirectUrl?: string; mobileRedirects?: MobileRedirect[]}> {
	const governor = sourceGovernorFor(page.context(), requestedUrl);
	const now = () => governor?.activeTime() ?? Date.now();
	const deadline = now() + (options.timeoutMs ?? SOURCE_NAVIGATION_LIMITS.timeoutMs);
	const publicOnly = options.publicUrlsOnly ?? false;
	safeTarget(requestedUrl, publicOnly);
	pageResponses.delete(page);
	reloadedDocuments.delete(page);
	resizedDocuments.delete(page);
	let expected = documentRequestUrl(requestedUrl);
	let boundary: BoundaryObservation | undefined;
	let redirectedTo: string | undefined;
	let finalUrl = requestedUrl;
	let failure: Error | undefined;
	let rendered: RenderedResponse | undefined;
	let acquired = false;
	let delivered = false;
	let executedDocument: string | undefined;
	let scriptReloads = 0;
	let scriptNavigationUrl: string | undefined;
	let scriptRedirectUrl: string | undefined;
	let mobileRedirects: MobileRedirect[] = [];
	const guard = async (route: Route) => {
		const request = route.request();
		if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) { await route.fallback(); return; }
		try {
			const address = documentRequestUrl(request.url());
			if (delivered && executedDocument && request.method() === 'GET' && sameRouteScriptNavigation(address, executedDocument) && routeInScope(address, options.routeScope)) {
				// The route keeps its requested identity; a differing query is
				// recorded as evidence, never adopted as the captured route.
				if (scriptReloads++ >= SOURCE_NAVIGATION_LIMITS.hops) throw new SourceNavigationError('Source reload budget exhausted');
				safeTarget(address, publicOnly);
				await replaySourceReload(route, address, Math.max(1, deadline - now()));
				scriptNavigationUrl = address === executedDocument ? undefined : address;
				return;
			}
			const acquireResponse = async (current: string, timeout: number) => {
				const acquired = await readSourceResponse(route, current, timeout); rendered = acquired.rendered; return acquired.response;
			};
			if (delivered && executedDocument && !scriptRedirectUrl && request.method() === 'GET' && sameHttpSite(address, requestedUrl) && routeInScope(address, options.routeScope) && contentlessDocument(rendered!.body.toString('latin1'))) {
				// A document with nothing of its own that sends the visitor on is a
				// redirect hop: the destination is acquired through the same bounded
				// chain and the route becomes its alias, as with a declared redirect.
				// Its scripts never run under the requested URL.
				safeTarget(address, publicOnly);
				scriptRedirectUrl = address;
				const inspected = await inspectSourceDocument(address, acquireResponse, publicOnly, Math.max(1, deadline - now()), options.routeScope, now);
				boundary = inspected.boundary;
				finalUrl = inspected.finalUrl ?? address;
				redirectedTo = boundary ? undefined : options.routeScope && !sameDocumentPath(finalUrl, requestedUrl) ? finalUrl : serverRedirectTarget(requestedUrl, finalUrl);
				// failure-class: representability:route
				if (!boundary && !redirectedTo) throw new SourceNavigationError('Unexplained source main-frame navigation');
				if (boundary) await route.fulfill({status: 200, contentType: 'text/html', body: '<!doctype html><title>Observed external boundary</title>'});
				else await route.fulfill({status: rendered!.status, contentType: rendered!.headers['content-type'] ?? 'text/html', body: ''});
				return;
			}
			if (address !== expected || delivered) {
				// failure-class: representability:route
				throw new SourceNavigationError(sameHttpSite(address, requestedUrl) ? 'Unexplained source main-frame navigation' : externalNavigationMessage(address));
			}
			if (!acquired) {
				let inspected = await inspectSourceDocument(requestedUrl, acquireResponse, publicOnly, Math.max(1, deadline - now()), options.routeScope, now);
				// Settle imminent declared reloads before serialization. This uses
				// the same bounded acquisition as reload recovery; it cannot turn a
				// refreshed response into a redirect alias or an external outcome.
				let reloads = 0;
				while (inspected.reload && inspected.reload.delayMs <= SOURCE_NAVIGATION_LIMITS.refreshDelayMs) {
					if (reloads++ >= SOURCE_NAVIGATION_LIMITS.hops || now() + inspected.reload.delayMs >= deadline) throw new SourceNavigationError('Source reload budget exhausted');
					if (inspected.reload.delayMs) await new Promise(resolve => setTimeout(resolve, inspected.reload!.delayMs));
					const refreshed = await inspectSourceDocument(inspected.finalUrl!, acquireResponse, publicOnly, Math.max(1, deadline - now()), options.routeScope, now);
					if (refreshed.boundary || refreshed.finalUrl !== inspected.finalUrl) throw new SourceNavigationError('Source reload changed its document identity or response outcome');
					inspected = refreshed;
				}
				acquired = true;
				boundary = inspected.boundary;
				finalUrl = inspected.finalUrl ?? requestedUrl;
				const notHtml = inspected.response && inspected.status < 400 ? nonHtmlDocumentError(inspected.response.headers['content-type'], inspected.response.body) : undefined;
				if (notHtml) throw new SourceNavigationError(notHtml);
				if (inspected.response) {
					// Ordinary captures retain the requested route while final URL/base
					// remain resource facts. An adapter-owned namespace additionally
					// dedupes exact addresses when the chain proves an alias. A query-only
					// redirect serves a rendition, not an alias even in an adapter scope.
					redirectedTo = options.routeScope && !sameDocumentPath(finalUrl, requestedUrl)
						? finalUrl : serverRedirectTarget(requestedUrl, finalUrl);
				}
			}
			delivered = true;
			if (boundary) await route.fulfill({status: 200, contentType: 'text/html', body: '<!doctype html><title>Observed external boundary</title>'});
			else if (redirectedTo || address !== rendered!.url) {
				// No scripts from a different document execute under the requested URL.
				await route.fulfill({status: rendered!.status, contentType: rendered!.headers['content-type'] ?? 'text/html', body: ''});
			} else {
				executedDocument = address;
				const viewport = page.viewportSize();
				// Use a byte-preserving view: the recognized declarations and the
				// replacement are ASCII, but the rest of the response need not be
				// UTF-8. In particular, never re-encode an untouched document.
				const held = viewport ? holdMobileRedirects(rendered!.body.toString('latin1'), requestedUrl, viewport) : undefined;
				mobileRedirects = held?.redirects ?? [];
				const body = held?.redirects.length ? Buffer.from(held.html, 'latin1') : rendered!.body;
				await route.fulfill({status: rendered!.status, headers: decodedHeaders(rendered!.headers), body});
			}
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
			await route.abort('blockedbyclient').catch(() => {});
		}
	};
	// Removing a route handler while it still holds an intercepted request makes
	// Playwright fall the request through to the network, and for a navigation
	// that `goto` already abandoned that fallback never settles, so `unroute`
	// hangs. Every guard await is bounded by the navigation deadline, so waiting
	// for in-flight invocations before unrouting is itself bounded.
	const inFlight = new Set<Promise<void>>();
	const tracked = (route: Route): Promise<void> => {
		const invocation = guard(route).finally(() => { inFlight.delete(invocation); });
		inFlight.add(invocation);
		return invocation;
	};
	const settled = async () => { while (inFlight.size) await Promise.allSettled([...inFlight]); };
	await page.route('**/*', tracked);
	// Navigation is complete once the document has been parsed; capture reads
	// the DOM next and runs its own bounded readiness (settle, lazy-load sweep,
	// image decode, fonts). The full `load` event additionally waits for every
	// subresource, so a slow image or script on a healthy origin must not fail
	// the route: it is awaited best-effort within the remaining budget only.
	async function withinBudget<T>(ms: number, operation: (timeout: number) => Promise<T>): Promise<T> {
		if (!governor?.hasCaptureDeadline) return operation(ms);
		// Playwright's wall clock cannot see a pause that begins mid-navigation.
		// The guard's own acquisition uses the same active clock.
		let cancel: (() => void) | undefined;
		try {
			return await Promise.race([operation(0), new Promise<never>((_, reject) => {
				cancel = governor.scheduleTimeout(() => reject(new DOMException(`Timeout ${ms}ms exceeded`, 'TimeoutError')), ms); // failure-class: operational
			})]);
		} finally { cancel?.(); }
	}
	const open = (address: string) => withinBudget(Math.max(1, deadline - now()), timeout => page.goto(address, {waitUntil: 'domcontentloaded', timeout}));
	try {
		let response = await open(requestedUrl);
		if (failure) throw failure;
		if (!boundary && !redirectedTo && rendered && finalUrl !== requestedUrl) {
			expected = rendered.url;
			delivered = false;
			response = await open(finalUrl);
			if (failure) throw failure;
		}
		// A same-document reload the source starts before `load` settles here,
		// through the guard, exactly as it did while navigation awaited `load`.
		const loaded = await withinBudget(Math.max(1, Math.min(deadline - now(), options.loadWaitMs ?? Infinity)), timeout => page.waitForLoadState('load', {timeout})).then(() => true, () => false);
		if (failure) throw failure;
		// Reloads that settled here interrupted nothing.
		reloadedDocuments.delete(page);
		return {response, ...(mobileRedirects.length ? {mobileRedirects} : {}), ...(loaded ? {} : {loadIncomplete: true as const}), ...(rendered && !boundary ? {navigationUrl: navigationDocumentUrl(requestedUrl, finalUrl, finalUrl !== requestedUrl)} : {}), ...(boundary ? {boundary} : {}), ...(redirectedTo ? {redirectedTo} : {}), ...(scriptNavigationUrl ? {scriptNavigationUrl} : {}), ...(scriptRedirectUrl ? {scriptRedirectUrl} : {})};
	} catch (error) {
		// A `goto` timeout can precede the guard's own bounded outcome; report
		// the guard's failure (policy or acquisition timeout) once it settles.
		await settled();
		// A source navigation that interrupts `goto` can reject it before the
		// guard has even received that navigation's request (the two arrive as
		// separate browser events). Give the guard a short, bounded moment to
		// classify it, so an external destination is reported as such rather
		// than as a transient abort.
		if (!failure && error instanceof Error && INTERRUPTED_NAVIGATION.test(error.message)) {
			const graceEnd = Date.now() + Math.max(0, Math.min(INTERRUPTED_NAVIGATION_GRACE_MS, deadline - now()));
			while (!failure && Date.now() < graceEnd) {
				await new Promise(resolve => setTimeout(resolve, 25));
				await settled();
			}
		}
		throw failure ?? error;
	} finally {
		await settled();
		await page.unroute('**/*', tracked);
	}
}
