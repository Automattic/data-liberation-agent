import { normalizedUrl } from './url/route-key.js';
import { ROUTE_OMITTED_BY_BUDGET } from './route-budget.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import { ROUTE_CAPTURE_SKIPPED_BUDGET, ROUTE_CAPTURE_TIMEOUT, ROUTE_PROFILE_CAPTURE_TIMEOUT } from './capture-usability.js';

/**
 * Capture time budget (`CaptureOptions.timeBudgetMs`).
 *
 * The budget is the time from the start of `captureWebsite` until export must
 * begin. Inside it:
 *
 * 1. Route admission closes at `admitUntil` (budget minus grace). No new route
 *    starts after that, except the entrypoint, which is always admitted first.
 *    With `routeReserveMs`, every started route (entrypoint included) also
 *    holds that much of the budget for downstream work, alongside a bounded
 *    share for pending template derivatives and HTTP acquisitions — export, or a
 *    caller's build whose cost scales with captured routes — so admission
 *    closes once the remaining window can no longer cover all reserves plus
 *    the candidate's. Routes left out this way are reported like other budget
 *    skips (`route_capture_skipped_budget`), with the reserve named in the
 *    reason. Routes already running are unaffected: `abandonAt` stays where
 *    it is.
 * 2. Routes already running get the grace window to finish. At `abandonAt` (the
 *    end of the budget) the browser is closed and every route still running is
 *    abandoned, bounded by `CAPTURE_BUDGET_DRAIN_MS`. The entrypoint is never
 *    abandoned: if it is still running, the capture waits for it (its own
 *    navigation and stage timeouts bound it).
 * 3. Section media downloads stop starting at `abandonAt`.
 *
 * Export, the homepage preview and the fidelity reference then run on what was
 * captured. Every route left uncaptured is a `route_capture_skipped_budget`
 * finding (unit `route`, a missing route).
 */
export interface CaptureTimeBudgetWindow {
	timeBudgetMs: number;
	/** Incomplete runs retain capture state without exporting it. */
	checkpoint?: boolean;
	/** Project admission from observed route cost rather than only the clock. */
	projectAdmission?: boolean;
	/**
	 * Milliseconds of the budget held per started route for downstream work
	 * (`CaptureOptions.routeReserveMs`), so admission closes early enough that
	 * every route started still leaves its reserve unspent. Undefined: no
	 * per-route reserve.
	 */
	routeReserveMs?: number;
	/**
	 * Asset downloads that captured routes still owe (the capture's asset
	 * queue). Under projected admission a route starts only if, once it and
	 * the routes running now finish, their assets can still be fetched before
	 * `abandonAt`: a captured page's images come before another page.
	 */
	assetBacklog?: () => { queuedMs: number; perRouteMs: number };
	/** Epoch ms after which no route other than the entrypoint starts. */
	admitUntil: number;
	/** Epoch ms at which routes still running are abandoned. */
	abandonAt: number;
}

/** Longest window in-flight routes get to finish after admission closes. */
export const CAPTURE_BUDGET_MAX_GRACE_MS = 60_000;
/** Share of the budget reserved as that grace window, up to the maximum. */
export const CAPTURE_BUDGET_GRACE_FRACTION = 0.25;
/** How long abandoned routes get to unwind after the browser is closed. */
export const CAPTURE_BUDGET_DRAIN_MS = 5_000;

/**
 * Sane per-route deadline floor (ms). One route's bounded duration never
 * drops below this, however small the time budget or large the concurrency:
 * the deadline exists to bound a stalled route, not to cap a slow but
 * progressing one. Routes with three device documents have needed more than 10
 * minutes on a busy machine, so the floor sits above that.
 */
export const ROUTE_DEADLINE_MIN_MS = 900_000;

export function validateRouteDeadlineMs( routeDeadlineMs: unknown ): void {
	if ( routeDeadlineMs !== undefined && ( typeof routeDeadlineMs !== 'number' || ! Number.isSafeInteger( routeDeadlineMs ) || routeDeadlineMs < 0 ) )
		throw new RangeError( 'routeDeadlineMs must be a non-negative integer number of milliseconds (0 disables the deadline)' );
}

export function validateTimeBudgetMs( timeBudgetMs: unknown ): void {
	if ( timeBudgetMs !== undefined && ( typeof timeBudgetMs !== 'number' || ! Number.isSafeInteger( timeBudgetMs ) || timeBudgetMs < 1 ) )
		throw new RangeError( 'timeBudgetMs must be a positive integer number of milliseconds' );
}

export function validateRouteReserveMs( routeReserveMs: unknown ): void {
	if ( routeReserveMs !== undefined && ( typeof routeReserveMs !== 'number' || ! Number.isSafeInteger( routeReserveMs ) || routeReserveMs < 0 ) )
		throw new RangeError( 'routeReserveMs must be a non-negative integer number of milliseconds' );
}

export function captureTimeBudgetWindow( startedAt: number, timeBudgetMs: number, routeReserveMs?: number ): CaptureTimeBudgetWindow {
	const grace = Math.min( CAPTURE_BUDGET_MAX_GRACE_MS, Math.floor( timeBudgetMs * CAPTURE_BUDGET_GRACE_FRACTION ) );
	return {
		timeBudgetMs,
		...( routeReserveMs !== undefined ? { routeReserveMs } : {} ),
		admitUntil: startedAt + timeBudgetMs - grace,
		abandonAt: startedAt + timeBudgetMs,
	};
}

/**
 * Derive the per-route capture deadline (`CaptureOptions.routeDeadlineMs`).
 * An explicit non-zero deadline wins; zero disables the deadline. Otherwise
 * the deadline is the capture time budget divided by the admitted
 * concurrency — the share of the budget one stalled route is allowed to
 * consume — never below `ROUTE_DEADLINE_MIN_MS`. Without a budget the floor
 * still bounds a stalled route, which otherwise holds its slot until some
 * outer (host) deadline ends the whole capture.
 */
export function deriveRouteDeadlineMs( routeDeadlineMs: number | undefined, timeBudgetMs: number | undefined, concurrency: number ): number {
	if ( routeDeadlineMs !== undefined ) return routeDeadlineMs;
	if ( timeBudgetMs === undefined ) return ROUTE_DEADLINE_MIN_MS;
	return Math.max( ROUTE_DEADLINE_MIN_MS, Math.floor( timeBudgetMs / Math.max( 1, concurrency ) ) );
}

/** Wait for `promise`, at most `ms`. */
async function bounded( promise: Promise< unknown >, ms: number ): Promise< void > {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race( [ promise, new Promise< void >( resolve => { timer = setTimeout( resolve, ms ); } ) ] );
	} finally {
		if ( timer ) clearTimeout( timer );
	}
}

/**
 * Route admission under a capture time budget, for one browser capture run.
 * The route pool asks it whether the next route may start, waits through it,
 * and lets it abandon the routes still running at the deadline.
 */
export class RouteTimeBudget {
	private readonly started = new Set< string >();
	private readonly pendingDerived = new Set< string >();
	private readonly browserReserves = new Set< string >();
	private readonly deliveredDerived = new Set< string >();
	private readonly running = new Set< string >();
	private readonly startTimes = new Map< string, number >();
	/** Finished non-entrypoint routes: the evidence for what an ordinary route costs. */
	private elapsedTotal = 0;
	private finishedCount = 0;
	/** The entrypoint's own duration, which includes one-time work later routes reuse. */
	private entrypointElapsed: number | undefined;
	private admissionClosed = false;
	private readonly committed = new Set< string >();
	private readonly abandoned = new Set< string >();
	/** The browser was closed at the deadline; nothing may relaunch it. */
	abandoning = false;

	constructor( readonly window: CaptureTimeBudgetWindow, readonly entrypoint: string, private readonly now: () => number = Date.now ) {}

	/** The entrypoint is always admitted; any other route only before admission closes. */
	admits( url: string, admittedConcurrency = this.running.size + 1 ): boolean {
		if ( url === this.entrypoint ) return true;
		if ( this.abandoning || this.now() >= this.admitDeadline( 1, url ) ) return false;
		if ( ! this.window.projectAdmission ) return true;
		if ( this.projectedFit( 1, admittedConcurrency, url ) ) return true;
		// Running routes can still revise the estimate; only close permanently
		// when the pool is idle, avoiding both premature truncation and a spin.
		if ( ! this.running.size ) this.admissionClosed = true;
		return false;
	}

	/**
	 * Whether `routes` more routes, run `concurrency` at a time alongside the
	 * routes running now, are projected to finish inside the admission window:
	 * the same projection `admits` applies to one candidate.
	 */
	fits( routes: number, concurrency: number ): boolean {
		if ( this.abandoning || this.now() >= this.admitDeadline( routes ) ) return false;
		return ! this.window.projectAdmission || this.projectedFit( routes, concurrency );
	}

	private projectedFit( routes: number, concurrency: number, url?: string ): boolean {
		// 127 seconds was the worst observed per-route duration behind the
		// former count cap. Until a non-entrypoint route finishes, a faster
		// entrypoint may lower it, but a slower one never raises it: the
		// entrypoint pays one-time work (shared chrome, dialog and interaction
		// probing) that the routes after it reuse.
		const duration = this.finishedCount ? this.elapsedTotal / this.finishedCount : Math.min( 127_000, this.entrypointElapsed ?? 127_000 );
		const now = this.now();
		let work = duration * routes;
		for ( const startedAt of this.startTimes.values() ) work += Math.max( 0, duration - ( now - startedAt ) );
		const projected = Math.max( duration, work / Math.max( 1, concurrency ) );
		// What is queued, and the assets of routes running now (they finish
		// first), download while the candidates run; the last one's assets follow it.
		const assets = this.window.assetBacklog?.();
		const assetTail = assets ? Math.max( 0, assets.queuedMs + ( this.running.size + routes - 1 ) * assets.perRouteMs - projected ) + assets.perRouteMs : 0;
		return now + projected <= this.admitDeadline( routes, url ) && now + projected + assetTail <= this.window.abandonAt;
	}

	/**
	 * Admission deadline for `candidates` more routes: `admitUntil` less each
	 * started route's downstream reserve, counting the candidates (`routeReserveMs`).
	 * The entrypoint holds its reserve too, so capture hands the next stage no
	 * more routes than the reserved budget covers. Without a reserve this is
	 * `admitUntil`.
	 */
	private admitDeadline( candidates: number, url?: string ): number {
		return this.window.admitUntil - this.admissionReserve( candidates, url );
	}

	/** Deferral checks run during capture but must not spend the reserve either. */
	deferralDeadline(): number {
		return this.window.abandonAt - this.admissionReserve( 0 );
	}

	private admissionReserve( candidates: number, url?: string ): number {
		const reserve = this.window.routeReserveMs;
		if ( ! reserve ) return 0;
		const key = url === undefined ? undefined : normalizedUrl( url );
		const pending = this.pendingDerived.size - Number( key !== undefined && this.pendingDerived.has( key ) );
		// Limit pending pages to a quarter of the admission window's reserve slots,
		// leaving at least three quarters for browser work even with a huge cluster.
		const cap = Math.floor( ( this.window.timeBudgetMs - ( this.window.abandonAt - this.window.admitUntil ) ) / reserve / 4 );
		return reserve * ( this.browserReserves.size + Math.min( pending, cap )
			+ ( key !== undefined && this.browserReserves.has( key ) ? 0 : candidates ) );
	}

	get reservesDerived(): boolean { return ( this.window.routeReserveMs ?? 0 ) > 0; }

	holdDerived( url: string ): void {
		if ( ! this.reservesDerived ) return;
		const key = normalizedUrl( url );
		if ( ! this.browserReserves.has( key ) ) this.pendingDerived.add( key );
	}

	/** Latest work can finish while leaving the downstream reserve intact. */
	derivedDeadline( candidates: readonly string[] = [] ): number {
		if ( ! this.reservesDerived ) return Infinity;
		const extra = new Set( candidates.map( normalizedUrl ).filter( key => ! this.browserReserves.has( key ) && ! this.deliveredDerived.has( key ) ) );
		return this.window.abandonAt - this.window.routeReserveMs! * ( this.browserReserves.size + this.deliveredDerived.size + extra.size );
	}

	/** Take the ranked prefix that leaves time for work as well as downstream reserve. */
	selectDerived( ranked: readonly string[] ): string[] {
		if ( ! this.reservesDerived ) return [ ...ranked ];
		const remaining = this.derivedDeadline() - this.now();
		let slots = Math.ceil( remaining / this.window.routeReserveMs! ) - 1;
		const seen = new Set< string >();
		return ranked.filter( url => {
			const key = normalizedUrl( url );
			if ( remaining <= 0 || seen.has( key ) ) return false;
			seen.add( key );
			return this.browserReserves.has( key ) || this.deliveredDerived.has( key ) || slots-- > 0;
		} );
	}

	derivedTimeLeft( candidates: readonly string[] = [] ): number {
		return Math.max( 0, this.derivedDeadline( candidates ) - this.now() );
	}

	derivedFits( url: string ): boolean { return this.derivedTimeLeft( [ url ] ) > 0; }

	deliverDerived( url: string ): void {
		const key = normalizedUrl( url );
		if ( ! this.browserReserves.has( key ) ) this.deliveredDerived.add( key );
	}

	derivedSkip( url: string ): RouteDiagnostic {
		return { code: ROUTE_CAPTURE_SKIPPED_BUDGET, url, unit: 'route', severity: 'error', metrics: { timeBudgetMs: this.window.timeBudgetMs },
			reason: `capture time budget ${ this.window.timeBudgetMs }ms: no time left for this page with ${ this.window.routeReserveMs }ms reserved per route` };
	}

	/** Admission has closed and the entrypoint has started: start no more work. */
	closed(): boolean {
		return this.started.has( this.entrypoint ) && ( this.abandoning || this.admissionClosed || this.now() >= this.window.admitUntil );
	}

	start( url: string ): void {
		this.started.add( url );
		if ( this.reservesDerived ) {
			const key = normalizedUrl( url );
			this.browserReserves.add( key );
			this.pendingDerived.delete( key );
		}
		this.running.add( url );
		// A second attempt has its own outcome to commit.
		this.committed.delete( url );
		this.startTimes.set( url, this.now() );
	}

	/** Reused artifacts need no capture time or checkpoint downstream reserve. */
	reuse( url: string ): void {
		this.started.add( url );
		if ( this.reservesDerived ) {
			const key = normalizedUrl( url );
			if ( ! this.window.checkpoint ) this.browserReserves.add( key );
			this.pendingDerived.delete( key );
		}
		this.committed.add( url );
	}

	finish( url: string, probeOverrunMs = 0 ): void {
		this.running.delete( url );
		const startedAt = this.startTimes.get( url );
		if ( startedAt !== undefined ) {
			const elapsed = Math.max( 0, this.now() - startedAt - probeOverrunMs );
			if ( url === this.entrypoint ) this.entrypointElapsed = elapsed;
			else {
				// Optional probe overruns must not inflate subsequent route estimates.
				this.elapsedTotal += elapsed;
				this.finishedCount++;
			}
			this.startTimes.delete( url );
		}
	}

	/**
	 * Called once a route is about to record its outcome. False when the route
	 * was abandoned: it must record nothing, so a late finish can't race export.
	 */
	commit( url: string ): boolean {
		if ( this.abandoned.has( url ) ) return false;
		this.committed.add( url );
		return true;
	}

	/** Running routes the deadline abandons now; none while the entrypoint still runs. */
	private due(): string[] {
		if ( this.abandoning || this.now() < this.window.abandonAt || this.running.has( this.entrypoint ) ) return [];
		return [ ...this.running ].filter( url => ! this.committed.has( url ) );
	}

	/**
	 * Wait for a running route to settle, waking at the deadline if one is due.
	 * The deadline can pass between `abandonIfDue` and this call (a timer may
	 * also fire just before the clock reaches it), so a route already due
	 * returns at once: it may never settle.
	 */
	async wait( running: ReadonlySet< Promise< void > > ): Promise< void > {
		const remaining = this.window.abandonAt - this.now();
		if ( remaining > 0 ) await bounded( Promise.race( running ), remaining );
		else if ( ! this.due().length ) await Promise.race( running );
	}

	/**
	 * At the deadline, abandon every running route that has not committed its
	 * outcome, unless the entrypoint is still running. `close` stops the
	 * browser so abandoned routes fail fast; their settlement is awaited for at
	 * most `CAPTURE_BUDGET_DRAIN_MS`. Returns whether routes were abandoned.
	 */
	async abandonIfDue( running: ReadonlySet< Promise< void > >, close: () => Promise< void > ): Promise< boolean > {
		const abandoned = this.due();
		if ( ! abandoned.length ) return false;
		for ( const url of abandoned ) this.abandoned.add( url );
		this.abandoning = true;
		await close();
		await this.drain( running );
		return true;
	}

	/** Await settlement of running routes, bounded once routes were abandoned. */
	async drain( running: ReadonlySet< Promise< void > > ): Promise< void > {
		const settled = Promise.allSettled( running );
		if ( this.abandoning ) await bounded( settled, CAPTURE_BUDGET_DRAIN_MS );
		else await settled;
	}

	/** One `route_capture_skipped_budget` finding per route the budget left uncaptured. */
	diagnostics( urls: readonly string[] ): RouteDiagnostic[] {
		const rows: RouteDiagnostic[] = [];
		const seen = new Set< string >();
		const { timeBudgetMs, routeReserveMs, admitUntil, abandonAt } = this.window;
		const budget = routeReserveMs === undefined
			? `capture time budget ${ timeBudgetMs }ms`
			: `capture time budget ${ timeBudgetMs }ms with ${ routeReserveMs }ms reserved per route`;
		for ( const url of urls ) {
			if ( seen.has( url ) ) continue;
			seen.add( url );
			const reason = ! this.started.has( url )
				? `${ budget }: route admission closed ${ timeBudgetMs - ( abandonAt - admitUntil ) }ms into the capture, before this route started`
				: this.abandoned.has( url ) ? `${ budget }: abandoned in flight at the deadline` : undefined;
			if ( reason ) {
				// A reserve bounds what capture hands downstream, so a route it
				// leaves out is a missing route like any other budget skip, not
				// scope omission.
				if ( this.window.projectAdmission && ! this.window.checkpoint && routeReserveMs === undefined && ! this.started.has( url ) ) rows.push( { code: ROUTE_OMITTED_BY_BUDGET, url, reason: `${ budget }: projected route cost exceeds remaining admission window` } );
				else rows.push( { code: ROUTE_CAPTURE_SKIPPED_BUDGET, url, reason, unit: 'route', severity: 'error', metrics: { timeBudgetMs } } );
			}
		}
		return rows;
	}
}

/** Consecutive non-entry routes abandoned while navigating that prove the source stopped answering. */
const STALLED_NAVIGATIONS = 3;

/** What a route abandoned at its per-route deadline was doing when it stalled. */
export interface RouteDeadlineAbandonment {
	phase: string;
	profile?: string;
	/** The phase each profile of the route entered last; profiles run concurrently. */
	profilePhases?: Record< string, string >;
}

/**
 * Per-route capture deadline. Each route started with the monitor gets one
 * bounded duration; a route that exceeds it is abandoned — its browser
 * contexts are closed so its in-flight waits fail instead of running on, its
 * slot is freed for the next route, and nothing from its in-flight profile is
 * recorded. A route with no completed profile records one
 * `route_capture_timeout` missing-route diagnostic naming the phase it
 * entered last; a route whose earlier profiles completed keeps them and
 * records one `route_profile_capture_timeout` per abandoned profile
 * (`routeProfileTimeoutDiagnostic`). Routes that finish in time are unaffected.
 */
export class RouteDeadlines {
	private readonly timers = new Map< string, () => void >();
	private readonly current = new Map< string, RouteDeadlineAbandonment >();
	private readonly profilePhases = new Map< string, Record< string, string > >();
	private readonly abandoned = new Map< string, RouteDeadlineAbandonment >();
	private readonly expiryResolvers = new Map< string, () => void >();

	private readonly started = new Set< string >();
	private navigationAbandonments = 0;
	private stall = false;

	constructor( readonly deadlineMs: number, private readonly abandon: ( url: string, abandonment: RouteDeadlineAbandonment ) => void, private readonly entrypoint?: string, private readonly scheduleTimeout?: ( url: string, callback: () => void, ms: number ) => () => void ) {}

	/** Admission stays closed once repeated navigation abandonments prove a stall. */
	get stalled(): boolean {
		return this.stall;
	}

	/** Missing routes that never started because the source stopped answering. */
	diagnostics( urls: readonly string[] ): RouteDiagnostic[] {
		if ( ! this.stall ) return [];
		return [ ...new Set( urls ) ].filter( url => ! this.started.has( url ) ).map( url => ( {
			code: 'route_capture_failed', url, unit: 'route', severity: 'error',
			reason: `source stalled: skipped before starting after ${ STALLED_NAVIGATIONS } consecutive non-entry routes were abandoned during navigation`,
		} ) );
	}

	/** Whether the deadline applies at all (zero disables it). */
	get enabled(): boolean {
		return this.deadlineMs > 0;
	}

	/**
	 * Start the deadline for one admitted route and return a promise that
	 * settles when the route either commits or hits its deadline, so the
	 * caller's slot frees at the deadline even if abandonment unwinds slowly.
	 */
	start( url: string ): Promise< void > {
		this.started.add( url );
		const expiry = new Promise< void >( resolve => this.expiryResolvers.set( url, resolve ) );
		// Disabled, the promise settles only when the route finishes: the caller
		// races it against the route to free the slot, so it must never settle first.
		if ( ! this.enabled ) return expiry;
		const fire = () => this.fire( url );
		const cancel = this.scheduleTimeout?.( url, fire, this.deadlineMs ) ?? (() => {
			const timer = setTimeout( fire, this.deadlineMs ).unref();
			return () => clearTimeout( timer );
		})();
		this.timers.set( url, cancel );
		return expiry;
	}

	/** Record the phase a still-running route entered last, and its profile. */
	note( url: string, phase: string, profile?: string ): void {
		if ( ! this.timers.has( url ) ) return;
		// Entering settle proves navigation completed; context-close after a
		// failed navigation does not. Successful profiles break the streak even
		// while other routes run.
		if ( phase === 'settle' ) this.navigationAbandonments = 0;
		this.current.set( url, { phase, profile } );
		if ( profile ) this.profilePhases.set( url, { ...this.profilePhases.get( url ), [ profile ]: phase } );
	}

	private fire( url: string ): void {
		const profilePhases = this.profilePhases.get( url );
		const abandonment = { ...( this.current.get( url ) ?? { phase: 'unknown' } ), ...( profilePhases ? { profilePhases } : {} ) };
		this.current.delete( url );
		this.profilePhases.delete( url );
		this.timers.delete( url );
		this.abandoned.set( url, abandonment );
		if ( url !== this.entrypoint && abandonment.phase === 'navigate' && ++this.navigationAbandonments >= STALLED_NAVIGATIONS ) this.stall = true;
		this.abandon( url, abandonment );
		this.expiryResolvers.get( url )?.();
	}

	/**
	 * Called once a route is about to record its outcome. False when the route
	 * was abandoned at its deadline: it must record nothing, so a late settle
	 * after its contexts were closed cannot record partial artifacts.
	 */
	commit( url: string ): boolean {
		return ! this.abandoned.has( url );
	}

	/** The timer for a route has ended. */
	finish( url: string ): void {
		const timer = this.timers.get( url );
		if ( timer ) {
			timer();
			this.timers.delete( url );
		}
		this.current.delete( url );
		this.profilePhases.delete( url );
		this.expiryResolvers.get( url )?.();
		this.expiryResolvers.delete( url );
	}
}

/** One `route_capture_timeout` finding per route the deadline abandoned. */
export function routeTimeoutDiagnostic( url: string, deadlineMs: number, abandonment: RouteDeadlineAbandonment ): RouteDiagnostic {
	const where = abandonment.profile ? ` in the ${ abandonment.profile } profile` : '';
	return {
		code: ROUTE_CAPTURE_TIMEOUT, url,
		reason: `route capture deadline ${ deadlineMs }ms: abandoned during the "${ abandonment.phase }" phase${ where }`,
		unit: 'route', severity: 'error', metrics: { routeDeadlineMs: deadlineMs },
	};
}

/**
 * Why one profile of a partially committed route has no document: a profile
 * in flight at the deadline names the phase it entered last; one that had
 * not started is named as such.
 */
export function routeProfileTimeoutReason( deadlineMs: number, abandonment: RouteDeadlineAbandonment, profile: string ): string {
	const phase = abandonment.profilePhases?.[ profile ] ?? ( abandonment.profile === profile ? abandonment.phase : undefined );
	return phase === undefined
		? `route capture deadline ${ deadlineMs }ms: abandoned before the ${ profile } profile started`
		: `route capture deadline ${ deadlineMs }ms: abandoned during the "${ phase }" phase in the ${ profile } profile`;
}

/**
 * One `route_profile_capture_timeout` finding per profile a partially
 * committed route lost at its deadline: the route kept the profiles that
 * completed before it, so it is not a missing route.
 */
export function routeProfileTimeoutDiagnostic( url: string, deadlineMs: number, abandonment: RouteDeadlineAbandonment, profile: string ): RouteDiagnostic {
	return {
		code: ROUTE_PROFILE_CAPTURE_TIMEOUT, url,
		reason: routeProfileTimeoutReason( deadlineMs, abandonment, profile ),
		unit: 'profile', severity: 'error', profile, metrics: { routeDeadlineMs: deadlineMs },
	};
}
