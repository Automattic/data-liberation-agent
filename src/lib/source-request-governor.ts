/**
 * Per-origin source request governor (#907).
 *
 * Every HTTP request a capture makes to one source origin can go through one
 * governor: template grouping and HTTP acquisition share its throttle state.
 * Optional fingerprinting stops on a throttle rather than retrying.
 *
 * - At most `concurrency` HTTP requests are in flight at once. Browser
 *   fan-out never takes a slot: after a throttle it waits out the pause and
 *   the learned rate ceiling by time.
 * - A throttle response (429 or 503) pauses new requests for the source's
 *   `Retry-After` (delta-seconds or an HTTP date, capped at
 *   `maxRetryAfterMs`), drops the in-flight limit to 1 and retries the
 *   throttled request itself, in a loop bounded by the caller's AbortSignal
 *   and `maxAttempts`, so one route a source refuses for good cannot hold
 *   the origin at one request in flight indefinitely.
 * - Each `recoveryStep` consecutive successes raise the limit by one, back up
 *   to `concurrency`.
 *
 * The first throttle learns half the observed rate (minimum 0.1 req/s) and
 * opens a throttle episode. Admissions stay evenly paced at that ceiling
 * until the episode ends: the source's pause has passed and it has gone
 * `recoveryWindowMs` without another throttle. One transient throttle (a
 * single 429 or connection reset) therefore slows the capture for a bounded
 * window instead of for the rest of the run. A throttle in a later episode
 * shows the pressure is not transient: from then on every request stays
 * paced at the ceiling for the rest of the capture. While paced, a waiting page
 * document goes ahead of waiting subresources, whose loads would otherwise use
 * up its navigation budget; subresources keep at least one admission in
 * `DOCUMENT_ADMISSION_RUN + 1`. Otherwise admission is in arrival order. Order
 * never changes the rate. The ceiling, episode
 * count and stop reason are receipt evidence.
 * Documents still refused after slowing down trigger shared origin cooldowns
 * when an explicit throttle can be waited out within the capture budget.
 * One probe per cooldown tests recovery; an exhausted schedule or budget
 * ends with `source_blocked_client`. Ambiguous transport resets still use
 * their own shorter confirmation probes.
 *
 * The governor is owned by the capture. Light renders and navigations wait a
 * transient episode out instead of reporting members unavailable or routes
 * failed. A page request the governor still holds counts as in flight for
 * readiness: time it spends held does not spend a quiet or form-hydration bound
 * (capped at 30 s per wait), and a data read's own bound starts at release.
 * Reports record throttle counts only; rates go to `[timing]` logs.
 */

import { fetchSourceHttp } from './media-fetch/source-http.js';
import { SsrfBlockedError } from './source-address.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DiagnosticCode, Registered } from './diagnostics/codes.js';
import { SourceDocumentLoads } from './source-document-loads.js';

/** Discovery adapters include URL-only helpers without capture options. Keep their
 * capture ownership here; parameterized browser/acquisition paths pass it explicitly. */
export const sourceRequestContext = new AsyncLocalStorage<SourceRequestGovernors>();

/** Whether the governed request running now must not carry the declared crawler identity. */
const governedIdentityRefused = new AsyncLocalStorage<boolean>();

/**
 * True inside a governed request to an origin that refused the declared crawler
 * identity (`SourceRequestGovernor.declaredIdentityRefused`), whichever Node
 * fetch path the task takes.
 */
export function declaredIdentityRefused(): boolean {
	return governedIdentityRefused.getStore() ?? false;
}

export const SOURCE_REQUEST_GOVERNOR_DEFAULTS = {
	/** Requests in flight per origin, as in rendered inspection (#746). */
	concurrency: 6,
	/** Longest `Retry-After` honoured; a larger request waits this long. */
	maxRetryAfterMs: 60_000,
	/** Wait when a throttle response has no usable `Retry-After`. */
	fallbackRetryAfterMs: 1000,
	/** Consecutive successes before the in-flight limit grows by one. */
	recoveryStep: 4,
	/** Requests per governed call, the first included, before a throttle response is returned to the caller. */
	maxAttempts: 10,
	/** Throttle-free time, after the source's pause, that ends a throttle episode and its pacing. */
	recoveryWindowMs: 30_000,
} as const;

/** Statuses a source uses to say "slow down". */
export const THROTTLE_STATUSES: ReadonlySet< number > = new Set( [ 429, 503 ] );

/**
 * A `Retry-After` header as milliseconds: delta-seconds or an HTTP date,
 * clamped to `[0, maxMs]`. A missing or unparseable header is `fallbackMs`.
 */
export function parseRetryAfter( header: string | null | undefined, options: { fallbackMs?: number; maxMs?: number; now?: number } = {} ): number {
	const fallbackMs = options.fallbackMs ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.fallbackRetryAfterMs;
	const maxMs = options.maxMs ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.maxRetryAfterMs;
	const value = header?.trim() ?? '';
	let requested = Number.NaN;
	if ( /^\d+(?:\.\d+)?$/.test( value ) ) requested = Number( value ) * 1000;
	// An HTTP date names its weekday and month; `Date.parse` also reads bare numbers such as `-5` as years.
	else if ( /[a-z]/i.test( value ) ) requested = Date.parse( value ) - ( options.now ?? Date.now() );
	return Math.min( maxMs, Math.max( 0, Number.isFinite( requested ) ? requested : fallbackMs ) );
}

/** Earlier response, three consecutive document refusals, and at least two route paths are required. */
export const SOURCE_REFUSAL_DEFAULTS = { consecutive: 3, probeAtMs: [2000, 8000, 20000, 60000], probeTimeoutMs: 3000, throttlePausesMs: [60_000, 180_000, 300_000], homepageReserveMs: 60_000 } as const;

export type SourceRequestCategory = 'document' | 'device-check' | 'asset-original' | 'subresource' | 'refusal-probe' | 'retry';
export type SourceRequestCounts = Record<SourceRequestCategory, number>;
/** Page documents decide whether this client can still capture the source. */
const DOCUMENT_CATEGORIES: ReadonlySet<SourceRequestCategory> = new Set(['document', 'device-check']);
/** Consecutive page documents admitted ahead of a waiting subresource before that subresource takes a turn. */
const DOCUMENT_ADMISSION_RUN = 3;

/** A request waiting to start: for the pause and the rate ceiling, and for an in-flight slot when it takes one. */
interface PendingAdmission {
	document: boolean;
	/** The slot rule of an `acquire` caller; `pace` callers hold no slot. */
	slot?: { browser: boolean };
	admit: () => void;
	reject: ( reason: unknown ) => void;
}

export class SourceBlockedClientError extends Error {
	readonly code = 'source_blocked_client' satisfies DiagnosticCode;
	constructor(readonly evidence: { origin: string; requestsBeforeFirstRefusal: number; firstRefusalAt: string; refusal?: 'throttle' | 'transport'; requestCounts?: SourceRequestCounts; throttleWaitMs?: number }) {
		const waited = evidence.throttleWaitMs === undefined ? '' : ` The capture waited ${Math.round(evidence.throttleWaitMs / 1000)} seconds for the source.`;
		super(`source_blocked_client: The source ${evidence.origin} blocked this network; retry later or from another network.${waited}`);
	}
}

export interface SourceRequestGovernorOptions {
	/** Confirmation offsets, injectable for local fixtures; capped by maxRetryAfterMs. */
	refusalProbeAtMs?: readonly number[];
	/** The existing capture window's `abandonAt`, not an individual request timeout. */
	captureDeadline?: number;
	/** Escalating pauses before explicit-throttle probes, injectable for local fixtures. */
	throttlePausesMs?: readonly number[];
	concurrency?: number;
	maxRetryAfterMs?: number;
	fallbackRetryAfterMs?: number;
	recoveryStep?: number;
	recoveryWindowMs?: number;
}

/** Transport evidence shared by request pacing and recorded navigation failures. */
export function sourceTransportFailure(message: string): 'connection_refused' | 'connection_dropped' | 'socket_hang_up' | 'incomplete_response' | undefined {
	const match = /\b(?:(?<refused>ECONNREFUSED|ERR_CONNECTION_REFUSED|connection refused)|ECONNRESET|ERR_CONNECTION_RESET|connection reset|UND_ERR_SOCKET|other side closed|(?<hangup>socket hang up)|(?<incomplete>[A-Z_]*CONTENT_LENGTH_MISMATCH|content length mismatch|body length mismatch))\b/i.exec(message);
	if (!match) return undefined;
	if (match.groups?.refused) return 'connection_refused';
	if (match.groups?.hangup) return 'socket_hang_up';
	return match.groups?.incomplete ? 'incomplete_response' : 'connection_dropped';
}

/** Transport refusals are source pressure signals, including nested Node fetch causes. */
export function isSourceTransportThrottle(error: unknown, refusalOnly = false): boolean {
	if (!error || typeof error !== 'object' || error instanceof SsrfBlockedError) return false;
	const value = error as { message?: string; code?: string; cause?: unknown };
	const failure = sourceTransportFailure(`${value.code ?? ''} ${value.message ?? ''}`);
	return !!(failure && (!refusalOnly || failure === 'connection_refused' || failure === 'connection_dropped'))
		|| (value.cause !== error && isSourceTransportThrottle(value.cause, refusalOnly));
}

/** undici's close before any response: the source read the request and hung up without answering. */
function isClosedBeforeResponse(error: unknown): boolean {
	if (!(error instanceof TypeError) || error.message !== 'fetch failed') return false;
	return (error.cause as { code?: unknown } | undefined)?.code === 'UND_ERR_SOCKET';
}

export type SourceReplayOutcome = 'blocked:telemetry' | 'hit' | 'not_routed' | `miss:${'type_not_replayable' | 'no_entry' | 'vary_mismatch' | 'stale' | 'uncacheable'}`;
export interface SourceRequestAttribution {
	phase?: string; device?: string; outcome?: SourceReplayOutcome; url?: string;
	/**
	 * The page document this request loads and the step that needs it; `false` for
	 * a browser request that is not one. Node requests leave it unset: a
	 * document request is then counted under its `phase`, or as `discovery`.
	 */
	document?: { purpose: string; route?: string } | false;
}

export interface GovernedRequestOptions {
	attribution?: SourceRequestAttribution;
	category?: SourceRequestCategory;
	/** Owning document URL, never an asset URL, for cross-route refusal proof. */
	routeUrl?: string;
	/** Browser fan-out is unlimited while healthy; shares the reduced limit during recovery. */
	browser?: boolean;
	/** Rejects waits and stops retrying once aborted. */
	signal?: AbortSignal;
	/** Requests at most, the first included. Default `SOURCE_REQUEST_GOVERNOR_DEFAULTS.maxAttempts`. */
	maxAttempts?: number;
	/** Called for each throttle, before retrying. Transport throttles have no HTTP status. */
	onThrottle?: ( status: number | undefined ) => void;
}

export interface GovernedResponse< T > {
	/** The last response: a success, a non-throttle failure, or the final throttle once `maxAttempts` ran out. */
	response: T;
	attempts: number;
	/** Throttle responses this call received. */
	throttles: number;
}

export interface SourceRequestGovernorStats {
	requestCounts: SourceRequestCounts;
	origin: string;
	requests: number;
	throttleEvents: number;
	/** Current in-flight limit. */
	concurrency: number;
	/** Requests/second ceiling learned on the first throttle. */
	learnedRateCeiling?: number;
	/** Throttle episodes; a second one keeps the ceiling for the rest of the capture. */
	throttleEpisodes?: number;
	/** Whether the ceiling still paces requests when the stats were read. */
	rateCeilingActive?: boolean;
	stopReason?: Registered<'source_blocked_client'>;
	/** Wall time spent in shared throttle recovery, counted once per origin. */
	throttleWaitMs?: number;
	/** Requests per second since the first request; logs only. */
	sustainedRate: number;
}

function abortReason( signal: AbortSignal ): unknown {
	return signal.reason ?? new DOMException( 'The operation was aborted', 'AbortError' );
}

/**
 * A retried throttle response is never returned, so nothing will read its
 * body. An unread `fetch` body pauses undici's parser; if the source then
 * closes the socket, Node 22's undici fails `assert(!this.paused)` inside a
 * socket event handler and the whole process exits. Cancel it before retrying.
 * Buffered results (and browser responses, disposed by their task) have no
 * stream to cancel.
 */
async function discardThrottledBody( response: unknown ): Promise< void > {
	const body = ( response as { body?: unknown } ).body as { cancel?: unknown } | null | undefined;
	if ( typeof body?.cancel !== 'function' ) return;
	try { await ( body as ReadableStream ).cancel(); } catch { /* already consumed or errored */ }
}

export class SourceRequestGovernor {
	readonly origin: string;
	readonly maxConcurrency: number;
	private hadResponse = false;
	private responseGeneration = 0;
	private refusalCount = 0;
	private readonly refusalRoutes = new Set<string>();
	private firstRefusal?: { requestsBeforeFirstRefusal: number; firstRefusalAt: string };
	private confirmation?: Promise<void>;
	private responseWake?: () => void;
	private readonly probeAtMs: readonly number[];
	private readonly captureDeadline?: number;
	private readonly throttlePausesMs: readonly number[];
	private readonly throttlePause = new AbortController();
	private throttleWaitStartedAt?: number;
	private completedThrottleWaitMs = 0;
	private nextThrottlePause = 0;
	private throttleRetryAfterUntil = 0;
	/** Optional work should stop rather than join or resume after a cooldown. */
	get throttlePauseSignal(): AbortSignal { return this.throttlePause.signal; }
	get hasCaptureDeadline(): boolean { return this.captureDeadline !== undefined; }
	/** Clock for local timeouts only. The outer capture deadline stays on wall time. */
	activeTime(): number { return Date.now() - this.throttleWaitMs; }

	/** Schedule a local timeout without charging an origin-wide cooldown. */
	scheduleTimeout(callback: () => void, ms: number): () => void {
		const deadline = this.activeTime() + ms;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		const check = () => {
			if (cancelled) return;
			const remaining = deadline - this.activeTime();
			if (remaining <= 0) callback();
			else if (this.throttleWaitStartedAt !== undefined) void this.confirmation?.then(check);
			else timer = setTimeout(check, remaining).unref();
		};
		timer = setTimeout(check, ms).unref();
		return () => { cancelled = true; clearTimeout(timer); };
	}
	get throttleWaitMs(): number {
		return this.completedThrottleWaitMs + (this.throttleWaitStartedAt === undefined ? 0 : Date.now() - this.throttleWaitStartedAt);
	}
	blockedClient?: SourceBlockedClientError;
	/**
	 * The origin hung up on a Node request before any response while it carried
	 * the declared crawler identity. Some edges refuse unknown `compatible;`
	 * agents and serve browsers, so from then on Node requests to this origin
	 * present the browser identity (`sourceUserAgent`). Decided once, here,
	 * for every Node caller; an origin that hangs up on both is a transport
	 * refusal like a reset.
	 */
	declaredIdentityRefused = false;

	/** Persistent transport failures need navigation backoff as well as admission pacing. */
	get hasSustainedRefusal(): boolean { return this.refusalCount >= 2; }

	get isConfirmingRefusal(): boolean { return this.confirmation !== undefined; }

	async admitSourceRequest(signal?: AbortSignal): Promise<void> {
		await this.waitForConfirmation(signal);
		if (this.blockedClient) throw this.blockedClient; // failure-class: operational
	}

	private async waitForConfirmation(signal?: AbortSignal): Promise<void> {
		const confirmation = this.confirmation;
		if (!confirmation || !signal) return confirmation;
		if (signal.aborted) throw abortReason(signal); // failure-class: operational
		await new Promise<void>((resolve, reject) => {
			const abort = () => reject(abortReason(signal)); // failure-class: operational
			signal.addEventListener('abort', abort, { once: true });
			void confirmation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
		});
	}

	/** Response headers from the browser, ahead of its finished or failed body. */
	observeSourceResponse(status: number, category: SourceRequestCategory): void {
		this.observeAccess(status, undefined, category);
	}

	/**
	 * Any response proves the network reaches the source. Only a document the
	 * source serves proves this client can still capture it: a throttled
	 * document is refusal evidence, like a transport reset, and subresources
	 * neither prove nor disprove access to pages.
	 */
	private observeAccess(status: number | undefined, error: unknown, category: SourceRequestCategory, routeUrl?: string, admission?: number, retryAfter?: string | null): void {
		if (status !== undefined) this.hadResponse = true;
		if (this.hasCaptureDeadline && status !== undefined && THROTTLE_STATUSES.has(status)) {
			const delay = parseRetryAfter(retryAfter, { fallbackMs: 0, maxMs: Infinity });
			this.throttleRetryAfterUntil = Math.max(this.throttleRetryAfterUntil, Date.now() + delay);
		}
		// Late outcomes from the previous burst cannot decide a cooldown probe.
		if (!DOCUMENT_CATEGORIES.has(category) || this.throttleWaitStartedAt !== undefined) return;
		if (status === 403 && this.hadResponse && this.learnedRateCeiling !== undefined) {
			// A document denied after source pressure is a confirmed client block;
			// an ordinary first-load/authentication 403 is not.
			this.firstRefusal ??= { requestsBeforeFirstRefusal: this.requests - 1, firstRefusalAt: new Date().toISOString() };
			this.blockedClient ??= this.blockError({ origin: this.origin, ...this.firstRefusal, refusal: 'throttle' });
			this.wake();
		} else if (status !== undefined && !THROTTLE_STATUSES.has(status)) this.reachable();
		else if (status !== undefined) this.observeRefusal('throttle', routeUrl, admission, retryAfter);
		else if (isSourceTransportThrottle(error, true)) this.observeRefusal('transport', routeUrl, admission);
	}

	private reachable(): void {
		this.hadResponse = true;
		this.responseGeneration++;
		this.responseWake?.();
		this.refusalCount = 0;
		this.refusalRoutes.clear();
		this.firstRefusal = undefined;
	}

	/** Snapshot only admissions made at one in flight, after the latest pause. */
	refusalAdmission(): number | undefined {
		return this.browserThrottled && this.limit === 1 && Date.now() >= this.pausedUntil ? this.throttles : undefined;
	}

	private observeRefusal(refusal: 'throttle' | 'transport', routeUrl?: string, admission?: number, retryAfter?: string | null): void {
		if (!this.hadResponse || this.confirmation || this.blockedClient) return;
		this.firstRefusal ??= { requestsBeforeFirstRefusal: this.requests - 1, firstRefusalAt: new Date().toISOString() };
		// Failures from the original fan-out (or an older backoff) are pressure,
		// not proof that this client is still refused after slowing down.
		if (admission === undefined || admission !== this.throttles) return;
		this.refusalCount++;
		if (routeUrl) this.refusalRoutes.add(new URL(routeUrl).pathname);
		if (this.refusalCount < SOURCE_REFUSAL_DEFAULTS.consecutive || this.refusalRoutes.size < 2) return;
		const evidence = { origin: this.origin, ...this.firstRefusal, refusal };
		const url = routeUrl ?? this.origin;
		if (refusal === 'throttle' && this.captureDeadline === undefined) {
			this.blockedClient = this.blockError(evidence);
			this.wake();
			return;
		}
		const confirmation = refusal === 'throttle'
			? this.confirmThrottle(url, retryAfter, evidence)
			: this.confirmRefusal(url, this.responseGeneration, evidence);
		this.confirmation = confirmation.finally(() => {
			this.confirmation = undefined;
			this.wake();
		});
	}

	private blockError(evidence: SourceBlockedClientError['evidence']): SourceBlockedClientError {
		return new SourceBlockedClientError({ ...evidence, requestCounts: { ...this.requestCounts },
			...(evidence.refusal === 'throttle' && this.captureDeadline !== undefined ? { throttleWaitMs: this.throttleWaitMs } : {}) });
	}

	private async confirmThrottle(url: string, retryAfter: string | null | undefined, evidence: SourceBlockedClientError['evidence']): Promise<void> {
		const { homepageReserveMs, probeTimeoutMs } = SOURCE_REFUSAL_DEFAULTS;
		const latestProbe = this.captureDeadline! - homepageReserveMs - probeTimeoutMs;
		try {
			while (this.nextThrottlePause < this.throttlePausesMs.length) {
				const pause = this.throttlePausesMs[this.nextThrottlePause++]!;
				const delay = parseRetryAfter(retryAfter, { fallbackMs: this.fallbackRetryAfterMs, maxMs: Infinity });
				let probeAt = Math.max(Date.now() + Math.max(pause, delay), this.nextAdmissionAt(), this.throttleRetryAfterUntil);
				if (probeAt > latestProbe) break;
				this.throttleWaitStartedAt ??= Date.now();
				this.throttlePause.abort();
				this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + this.paceMs());
				do {
					await this.sleep(Math.max(0, probeAt - Date.now()));
					probeAt = Math.max(probeAt, this.nextAdmissionAt(), this.throttleRetryAfterUntil);
				} while (probeAt > Date.now() && probeAt <= latestProbe);
				if (Date.now() > latestProbe || probeAt > latestProbe) break;
				try {
					this.recordRequest('refusal-probe', { phase: 'refusal-probe', url });
					this.nextRequestAt = Date.now() + this.paceMs();
					const response = await fetchSourceHttp(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(probeTimeoutMs) });
					await response.body?.cancel();
					if (response.status >= 200 && response.status < 400) {
						this.reachable();
						return;
					}
					retryAfter = response.headers.get('retry-after');
				} catch (error) {
					if (error instanceof SsrfBlockedError) return;
					retryAfter = undefined;
				}
			}
			this.blockedClient = this.blockError(evidence);
		} finally {
			this.completedThrottleWaitMs = this.throttleWaitMs;
			this.throttleWaitStartedAt = undefined;
		}
	}

	private async confirmRefusal(url: string, generation: number, evidence: SourceBlockedClientError['evidence']): Promise<void> {
		const started = Date.now();
		for (const offset of this.probeAtMs) {
			// Reserve the probe timeout inside the total confirmation budget.
			const deadline = started + this.maxRetryAfterMs;
			await new Promise<void>(resolve => {
				const timer = setTimeout(done, Math.max(0, Math.min(started + offset, deadline - SOURCE_REFUSAL_DEFAULTS.probeTimeoutMs) - Date.now()));
				const governor = this;
				function done() { clearTimeout(timer); governor.responseWake = undefined; resolve(); }
				this.responseWake = done;
			});
			if (this.responseGeneration !== generation) return;
			try {
				this.recordRequest('refusal-probe', { phase: 'refusal-probe', url });
				const response = await fetchSourceHttp(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, Math.min(SOURCE_REFUSAL_DEFAULTS.probeTimeoutMs, deadline - Date.now()))) });
				await response.body?.cancel();
				this.reachable();
				return;
			} catch (error) {
				// A timeout or unrelated failure cannot prove a client refusal.
				if (!isSourceTransportThrottle(error, true)) return;
			}
		}
		if (this.responseGeneration === generation) this.blockedClient = new SourceBlockedClientError({ ...evidence, requestCounts: this.stats().requestCounts });
	}

	private readonly maxRetryAfterMs: number;
	private readonly fallbackRetryAfterMs: number;
	private readonly recoveryStep: number;
	private readonly recoveryWindowMs: number;
	private episodes = 0;
	private episodeEndsAt = 0;
	private limit: number;
	private active = 0;
	private successes = 0;
	private browserThrottled = false;
	private learnedRateCeiling?: number;
	private nextRequestAt = 0;
	private pausedUntil = 0;
	private requests = 0;
	private readonly requestCounts: SourceRequestCounts = { document: 0, 'device-check': 0, 'asset-original': 0, subresource: 0, 'refusal-probe': 0, retry: 0 };

	private readonly attributionTotals = new Map<string, number>();
	private readonly attributionUrls = new Map<string, Map<string, number>>();
	private droppedUrlRequests = 0;

	/** Replay hits are logical requests, not source network requests. */
	attributeRequest(attribution: SourceRequestAttribution = {}): void {
		const device = attribution.device === 'desktop' || attribution.device === 'mobile' ? attribution.device : 'unattributed';
		const label = attribution.phase && /^[a-z][a-z0-9-]{0,63}$/.test(attribution.phase) ? attribution.phase : 'unattributed';
		let phase = `${device}/${label}`;
		if (this.attributionTotals.size >= 512 && !this.attributionTotals.has(`${phase} ${attribution.outcome ?? 'not_routed'}`)) phase = 'unattributed/unattributed';
		const key = `${phase} ${attribution.outcome ?? 'not_routed'}`;
		this.attributionTotals.set(key, (this.attributionTotals.get(key) ?? 0) + 1);
		const url = attribution.url;
		if (!url || url.length > 2048) { this.droppedUrlRequests++; return; }
		let counts = this.attributionUrls.get(url);
		if (!counts) {
			if (this.attributionUrls.size >= 10000) { this.droppedUrlRequests++; return; }
			this.attributionUrls.set(url, counts = new Map());
		}
		counts.set(phase, (counts.get(phase) ?? 0) + 1);
	}

	attribution() {
		return {
			origin: this.origin, totals: Object.fromEntries(this.attributionTotals), droppedUrlRequests: this.droppedUrlRequests,
			repeatedUrls: [...this.attributionUrls].map(([url, phases]) => ({ url, count: [...phases.values()].reduce((a, b) => a + b, 0), phases: Object.fromEntries(phases) }))
				.filter(entry => entry.count > 1).sort((a, b) => b.count - a.count || a.url.localeCompare(b.url)).slice(0, 50),
		};
	}

	private recordRequest(category: SourceRequestCategory, attribution?: SourceRequestAttribution, retry = false): void {
		this.attributeRequest(attribution);
		const document = attribution?.document ?? (DOCUMENT_CATEGORIES.has(category) && { purpose: attribution?.phase ?? 'discovery', route: attribution?.url });
		if (document) this.documentLoads.record('loads', retry ? 'retry' : document.purpose, document.route ?? attribution?.url);
		if (retry) category = 'retry';
		this.requests++;
		this.requestCounts[category]++;
		this.firstRequestAt ??= Date.now();
	}
	private throttles = 0;
	private firstRequestAt: number | undefined;
	/** Waiting requests in arrival order. */
	private readonly pending: PendingAdmission[] = [];
	private admissionTimer?: ReturnType< typeof setTimeout >;
	/** Page documents admitted in a row while a subresource could have started. */
	private documentRun = 0;

	constructor( origin: string, options: SourceRequestGovernorOptions = {}, private readonly documentLoads = new SourceDocumentLoads() ) {
		this.origin = origin;
		this.maxConcurrency = Math.max( 1, Math.floor( options.concurrency ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.concurrency ) || 1 );
		this.maxRetryAfterMs = options.maxRetryAfterMs ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.maxRetryAfterMs;
		this.fallbackRetryAfterMs = options.fallbackRetryAfterMs ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.fallbackRetryAfterMs;
		this.recoveryStep = Math.max( 1, options.recoveryStep ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.recoveryStep );
		this.recoveryWindowMs = Math.max( 0, options.recoveryWindowMs ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.recoveryWindowMs );
		this.limit = this.maxConcurrency;
		this.probeAtMs = options.refusalProbeAtMs ?? SOURCE_REFUSAL_DEFAULTS.probeAtMs;
		this.captureDeadline = options.captureDeadline;
		this.throttlePausesMs = options.throttlePausesMs ?? SOURCE_REFUSAL_DEFAULTS.throttlePausesMs;
	}

	/** Throttle responses seen by every caller of this governor. */
	get throttleEvents(): number {
		return this.throttles;
	}

	/** In-flight limit right now: `maxConcurrency`, or less while recovering from a throttle. */
	get concurrency(): number {
		return this.limit;
	}

	stats(): SourceRequestGovernorStats {
		const elapsed = this.firstRequestAt === undefined ? 0 : ( Date.now() - this.firstRequestAt ) / 1000;
		return { ...(this.learnedRateCeiling !== undefined ? { learnedRateCeiling: this.learnedRateCeiling, throttleEpisodes: this.episodes, rateCeilingActive: this.isPaced } : {}), ...(this.blockedClient ? { stopReason: 'source_blocked_client' as const } : {}), ...(this.throttlePause.signal.aborted || this.blockedClient?.evidence.throttleWaitMs !== undefined ? { throttleWaitMs: this.throttleWaitMs } : {}), origin: this.origin, requests: this.requests, requestCounts: { ...this.requestCounts }, throttleEvents: this.throttles, concurrency: this.limit, sustainedRate: elapsed > 0 ? this.requests / elapsed : 0 };
	}

	/**
	 * Run `task` under the governor. A throttle response is retried after its
	 * `Retry-After` until it succeeds, `maxAttempts` runs out (the last throttle
	 * response is returned) or `signal` aborts; an abort rejects with the signal's reason. A task that throws
	 * releases its slot and rethrows, except transport refusals, which throttle
	 * and retry with the fallback delay under the same attempt bound. The first
	 * close before any response retries at once with the browser identity
	 * (`declaredIdentityRefused`), which the task's Node requests read from
	 * `declaredIdentityRefused()`.
	 */
	async run< T extends { status: number; headers: Headers } >( task: ( attempt: number ) => Promise< T >, options: GovernedRequestOptions = {} ): Promise< GovernedResponse< T > > {
		const maxAttempts = Math.max( 1, options.maxAttempts ?? SOURCE_REQUEST_GOVERNOR_DEFAULTS.maxAttempts );
		// An iframe's document has a document category but belongs to its page's subresources.
		const isDocument = DOCUMENT_CATEGORIES.has( options.category ?? 'document' ) && options.attribution?.document !== false;
		let throttles = 0;
		for ( let attempt = 1; ; attempt++ ) {
			await this.acquire( options.signal, options.browser, isDocument );
			// Admission and task start are separate turns; a queued caller may
			// have been cancelled in between.
			if (options.signal?.aborted) {
				this.release();
				throw abortReason(options.signal); // failure-class: operational
			}
			const refusalAdmission = this.refusalAdmission();
			// Requests already in flight when the identity switches carried the declared one.
			const declaredIdentity = !this.declaredIdentityRefused;
			const category = isDocument ? options.category ?? 'document' : 'subresource';
			let response: T;
			try {
				try {
					this.recordRequest(options.category ?? 'document', options.attribution ?? { url: options.routeUrl }, attempt > 1);
					response = await governedIdentityRefused.run( ! declaredIdentity, () => task( attempt ) );
				} catch (error) {
					if (error instanceof SsrfBlockedError) throw error; // failure-class: operational
					if (declaredIdentity && isClosedBeforeResponse(error)) {
						this.declaredIdentityRefused = true;
						continue;
					}
					if (!isSourceTransportThrottle(error)) throw error; // failure-class: operational
					this.observeAccess(undefined, error, category, options.routeUrl, refusalAdmission);
					throttles++;
					this.recordThrottle(this.fallbackRetryAfterMs);
					options.onThrottle?.(undefined);
					if (options.signal?.aborted) throw abortReason(options.signal); // failure-class: operational
					if (this.confirmation) await this.admitSourceRequest(options.signal);
					else if (attempt >= maxAttempts) throw error; // failure-class: operational
					continue;
				}
				// Process the response before releasing the slot, so a queued request
				// cannot slip through just as a cooldown begins.
				const retryAfter = response.headers?.get('retry-after');
				const routeUrl = options.routeUrl ?? (this.hasCaptureDeadline && THROTTLE_STATUSES.has(response.status) ? options.attribution?.url : undefined);
				this.observeAccess(response.status, undefined, category, routeUrl, refusalAdmission, retryAfter);
				if (!THROTTLE_STATUSES.has(response.status)) {
					this.recordSuccess();
					return { response, attempts: attempt, throttles };
				}
				throttles++;
				this.recordThrottle(parseRetryAfter(retryAfter, { fallbackMs: this.fallbackRetryAfterMs, maxMs: this.maxRetryAfterMs }));
				options.onThrottle?.(response.status);
			} finally { this.release(); }
			// The next acquire rejects once the signal has aborted.
			if ( attempt >= maxAttempts && (this.throttleWaitStartedAt === undefined || options.signal?.aborted) ) {
				if (this.captureDeadline !== undefined && this.blockedClient) {
					await discardThrottledBody(response);
					throw this.blockedClient; // failure-class: operational
				}
				return { response, attempts: attempt, throttles };
			}
			await discardThrottledBody( response );
		}
	}

	private recordThrottle( delayMs: number ) {
		// A one-second minimum observation window avoids an unbounded ceiling
		// when the first response arrives in the same millisecond as admission.
		this.learnedRateCeiling ??= Math.max(0.1, this.requests / Math.max(1, (Date.now() - (this.firstRequestAt ?? Date.now())) / 1000) / 2);
		// Throttles inside an open episode (the rest of one fan-out burst, or a
		// retry still refused) belong to it; one after it ended opens another.
		if ( Date.now() >= this.episodeEndsAt ) this.episodes++;
		this.nextRequestAt = Math.max(this.nextRequestAt, Date.now() + this.paceMs());
		this.throttles++;
		this.limit = 1;
		this.browserThrottled = true;
		this.successes = 0;
		this.pausedUntil = Math.max( this.pausedUntil, Date.now() + delayMs );
		this.episodeEndsAt = Math.max( this.episodeEndsAt, this.pausedUntil + this.recoveryWindowMs );
	}

	/** A second episode or a cooldown makes pacing last for the rest of capture. */
	get isRateCeilingPersistent(): boolean { return this.episodes > 1 || this.throttlePause.signal.aborted; }

	/** True while the learned ceiling paces admissions: during a throttle episode, or for good after a repeated one. */
	get isPaced(): boolean {
		return this.learnedRateCeiling !== undefined && ( this.isRateCeilingPersistent || Date.now() < this.episodeEndsAt );
	}

	/**
	 * Resolves `true` once a transient throttle episode has ended and admissions
	 * are no longer paced, or `false` when pacing is persistent or `untilMs`
	 * (an epoch time) comes first. Callers that would otherwise add load to a
	 * throttled source wait here instead of giving up on that work.
	 */
	async awaitUnpaced( untilMs: number, signal?: AbortSignal ): Promise< boolean > {
		for ( ;; ) {
			if ( ! this.isPaced ) return true;
			if ( this.isRateCeilingPersistent ) return false;
			const wait = Math.min( this.episodeEndsAt, untilMs ) - Date.now();
			if ( wait <= 0 ) return ! this.isPaced;
			await this.sleep( wait, signal );
		}
	}

	/** Earliest start for the next admission: the source's pause, and the ceiling's spacing while paced. */
	private nextAdmissionAt(): number {
		return this.isPaced ? Math.max( this.pausedUntil, this.nextRequestAt ) : this.pausedUntil;
	}

	/** Outcomes observed by the browser's native network stack. */
	observeBrowserOutcome(status?: number, retryAfter?: string | null, error?: unknown, routeUrl?: string, admission?: number, category: SourceRequestCategory = 'document', attribution?: SourceRequestAttribution): void {
		this.recordRequest(category, attribution);
		this.observeAccess(status, error, attribution?.document === false ? 'subresource' : category, routeUrl, admission, retryAfter);
		if ((status !== undefined && THROTTLE_STATUSES.has(status)) || isSourceTransportThrottle(error)) {
			this.recordThrottle(parseRetryAfter(retryAfter, { fallbackMs: this.fallbackRetryAfterMs, maxMs: this.maxRetryAfterMs }));
		} else if (status !== undefined) this.recordSuccess();
	}

	/** True from a throttle until concurrency recovers; governs browser-flagged `run()` callers. */
	get isBrowserThrottled(): boolean { return this.browserThrottled; }

	/** Spacing at the learned ceiling; legacy unbudgeted callers retain their wait cap. */
	private paceMs(): number {
		const spacing = 1000 / this.learnedRateCeiling!;
		return this.hasCaptureDeadline ? Math.ceil(spacing) : Math.min(this.maxRetryAfterMs, spacing);
	}

	/** Waits for the next request start allowed by the learned rate ceiling; `document` marks a top-level page document. */
	async pace(signal?: AbortSignal, document = false): Promise<void> {
		if (this.learnedRateCeiling === undefined) return;
		await this.enqueue( document, undefined, signal );
	}

	private recordSuccess() {
		if ( this.throttleWaitStartedAt !== undefined || (!this.browserThrottled && this.limit >= this.maxConcurrency) ) return;
		if ( ++this.successes < this.recoveryStep ) return;
		this.successes = 0;
		this.limit = Math.min(this.maxConcurrency, this.limit + 1);
		// Recovery restores parallelism; the rate ceiling ends with its
		// throttle episode (see `isPaced`), not with concurrency recovery.
		if (this.limit === this.maxConcurrency) this.browserThrottled = false;
		this.wake();
	}

	/** Waits for a free slot, any pause and the learned rate ceiling, then takes the slot. */
	async acquire( signal?: AbortSignal, browser = false, document = false ): Promise< void > {
		await this.enqueue( document, { browser }, signal );
	}

	release() {
		this.active--;
		this.wake();
	}

	private enqueue( document: boolean, slot: PendingAdmission[ 'slot' ], signal?: AbortSignal ): Promise< void > {
		return new Promise< void >( ( resolve, reject ) => {
			if ( signal?.aborted ) {
				reject( abortReason( signal ) ); // failure-class: operational
				return;
			}
			const settle = ( done: () => void ) => {
				signal?.removeEventListener( 'abort', onAbort );
				done();
			};
			const entry: PendingAdmission = {
				document,
				slot,
				admit: () => settle( resolve ),
				reject: reason => settle( () => reject( reason ) ), // failure-class: operational
			};
			const onAbort = () => {
				this.pending.splice( this.pending.indexOf( entry ), 1 );
				entry.reject( abortReason( signal! ) ); // failure-class: operational
				this.wake();
			};
			signal?.addEventListener( 'abort', onAbort, { once: true } );
			this.pending.push( entry );
			this.wake();
		} );
	}

	/** Whether only time keeps this request from starting. */
	private canStart( { slot }: PendingAdmission ): boolean {
		if ( this.throttleWaitStartedAt !== undefined || (slot && this.confirmation) ) return false;
		if ( ! slot ) return true;
		return ( slot.browser && ! this.browserThrottled ) || this.active < this.limit;
	}

	/** The next request to start: arrival order, except that a page document goes first while paced. */
	private nextPending(): PendingAdmission | undefined {
		const first = this.pending.find( entry => this.canStart( entry ) );
		if ( ! first || ! this.isPaced ) return first;
		const document = this.pending.find( entry => entry.document && this.canStart( entry ) );
		const subresource = this.pending.find( entry => ! entry.document && this.canStart( entry ) );
		if ( ! document || ! subresource ) {
			this.documentRun = 0;
			return first;
		}
		const next = this.documentRun < DOCUMENT_ADMISSION_RUN ? document : subresource;
		this.documentRun = next === document ? this.documentRun + 1 : 0;
		return next;
	}

	/**
	 * Start the next waiting request if time allows, and come back for the rest.
	 * One start per timer turn: a backlog released by the end of a throttle
	 * episode must not reach the source as one synchronous burst.
	 */
	private wake() {
		clearTimeout( this.admissionTimer );
		if ( this.blockedClient ) {
			// Loads that hold no slot are left to the browser, as before the block.
			for ( const entry of this.pending.filter( ( { slot } ) => slot || this.blockedClient?.evidence.throttleWaitMs !== undefined ) ) {
				this.pending.splice( this.pending.indexOf( entry ), 1 );
				entry.reject( this.blockedClient ); // failure-class: operational
			}
		}
		if ( this.nextAdmissionAt() <= Date.now() ) {
			const next = this.nextPending();
			if ( ! next ) return;
			this.pending.splice( this.pending.indexOf( next ), 1 );
			if ( this.isPaced ) this.nextRequestAt = Date.now() + this.paceMs();
			if ( next.slot ) this.active++;
			next.admit();
		}
		if ( this.pending.some( entry => this.canStart( entry ) ) ) this.admissionTimer = setTimeout( () => this.wake(), Math.max( 0, this.nextAdmissionAt() - Date.now() ) );
	}

	private sleep( ms: number, signal?: AbortSignal ): Promise< void > {
		return new Promise< void >( ( resolve, reject ) => {
			const onAbort = () => {
				clearTimeout( timer );
				reject( abortReason( signal! ) ); // failure-class: operational
			};
			const timer = setTimeout( () => {
				signal?.removeEventListener( 'abort', onAbort );
				resolve();
			}, ms );
			signal?.addEventListener( 'abort', onAbort, { once: true } );
		} );
	}
}

/**
 * One governor per source origin, owned by a capture. Every pass that
 * requests the same origin gets the same instance; the first request for an
 * origin fixes its options.
 */
export class SourceRequestGovernors {
	/** Capture-local file reuse, including concurrent originals; no byte cache. */
	readonly originals = new Map<string, Promise<import('./media-fetch/media.js').DownloadResult>>();
	/** Page documents this capture loaded, by route and the step that loaded them. */
	readonly documentLoads = new SourceDocumentLoads();
	private readonly byOrigin = new Map< string, SourceRequestGovernor >();

	constructor( private readonly defaults: SourceRequestGovernorOptions = {} ) {}

	attribution() {
		const origins = [...this.byOrigin.values()].map(governor => governor.attribution());
		return { schemaVersion: 1, origins: origins.map(({ repeatedUrls, ...summary }) => summary), repeatedUrls: origins.flatMap(origin => origin.repeatedUrls).sort((a, b) => b.count - a.count || a.url.localeCompare(b.url)).slice(0, 50) };
	}

	stats(): SourceRequestGovernorStats[] {
		return [...this.byOrigin.values()].map(governor => governor.stats());
	}

	forOrigin( url: string, options: SourceRequestGovernorOptions = {} ): SourceRequestGovernor {
		const origin = new URL( url ).origin;
		let governor = this.byOrigin.get( origin );
		if ( ! governor ) {
			governor = new SourceRequestGovernor( origin, { ...this.defaults, ...options }, this.documentLoads );
			this.byOrigin.set( origin, governor );
		}
		return governor;
	}
}
