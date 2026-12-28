import { totalmem } from 'node:os';
import { availableRuntimeMemory } from './runtime-memory.js';

export type RouteKind = 'reference' | 'plain';

/** Uncalibrated per-route reservation: this share of the memory limit, or the floor when larger. */
const PROVISIONAL_ROUTE_SHARE = 1 / 8;
const PROVISIONAL_ROUTE_FLOOR_BYTES = 2 * 1024 ** 3;
/** A ramping route whose memory has grown and then not risen for this long has peaked. */
const RAMP_QUIET_MS = 2000;

/** The memory this process group may use: its cgroup limit, or the machine's when it has none. */
export function runtimeMemoryLimit(): number {
	const constrained = process.constrainedMemory();
	const machine = totalmem();
	return Number.isSafeInteger( constrained ) && constrained > 0 ? Math.min( constrained, machine ) : machine;
}

/** Per-capture memory calibration and reservation; explicit concurrency disables it. */
export function createRouteAdmission( {
	memoryLimit,
	referenceRoutes,
	availableMemory = availableRuntimeMemory,
	isolated = memoryLimit < totalmem(),
}: {
	memoryLimit: number;
	referenceRoutes?: Set<string>;
	availableMemory?: ( limit: number ) => number;
	/** The limit is this capture's own cgroup, so no other program's memory is in the samples. */
	isolated?: boolean;
} ) {
	const enabled = memoryLimit > 0 && typeof process.availableMemory === 'function';
	// Admission reserves memory per route, so it needs a per-route estimate:
	// group growth above the idle floor (Node, Chromium and retained resources
	// with no route running), divided across the routes active when sampled.
	// The whole-group peak would count that floor and every concurrent route
	// against each new route, throttling harder the more routes overlap.
	// A route opens fresh reference pages only when it is in the reference
	// sample, so routes are estimated per kind: a sample taken while any
	// reference route runs is attributed to reference routes, one taken while
	// only routes without reference pages run is attributed to those. Until a
	// route without reference pages has been measured, it reserves the
	// reference estimate.
	//
	// The idle floor is the group sampled with no route running, lowered by
	// any later sample while routes run: running routes only add memory, so
	// the floor they run on is never above what the group uses. A sample at
	// an idle moment can still hold memory being released — the shared-chrome
	// probe's pages before the first route, a finished route's context after
	// it — and growth measured from that stale floor undershoots the route's
	// real peak (#2422).
	//
	// Without a cgroup the group is the whole machine, so host growth while a
	// route runs is indistinguishable from the route. An estimate is therefore
	// the larger of two windows per kind: the peak since that kind's last
	// calibration, and the peak of the window before it. A spike of host load
	// inflates the estimate only until the next route of its kind completes;
	// memory the host keeps moves into the idle floor at the next idle sample.
	// A run-long maximum would ratchet upward with every bit of host noise
	// (#2532).
	//
	// In its own cgroup the group has no host noise, and forgetting that fast
	// is what hurts: a few light pages dropped the estimate from 1.2 GB to
	// 380 MB, admission let five routes into 4 GB, and the kernel killed their
	// renderers (#2397). There the estimate also never falls below the average
	// of the run's calibrations.
	//
	// Concurrency ramps: after each admission the next waits until a sample
	// shows the group has grown by the admitted route's measured working set
	// since it started, its growth has peaked (risen, then not risen for
	// RAMP_QUIET_MS), or that route has finished. A route lighter than the
	// estimate, such as a 404 page, never reaches the growth target, and
	// waiting for it to finish serialized capture (#2532). A new route allocates
	// nothing at admission, so admissions against one reading would each see
	// memory the others are about to take (#2422: four plain routes admitted
	// in one tick against 2.7 GB, each reserving 583 MB, into a 4 GB limit).
	const routeKind = ( url: string ): RouteKind => ! referenceRoutes || referenceRoutes.has( url ) ? 'reference' : 'plain';
	let observedWorkingSet = 0;
	let idleFloor: number | undefined;
	const committedWorkingSet: Record< RouteKind, number > = { reference: 0, plain: 0 };
	const windowWorkingSet: Record< RouteKind, number > = { reference: 0, plain: 0 };
	const calibrations: Record< RouteKind, { total: number; count: number } > = { reference: { total: 0, count: 0 }, plain: { total: 0, count: 0 } };
	const averageWorkingSet = ( kind: RouteKind ): number => isolated && calibrations[ kind ].count ? calibrations[ kind ].total / calibrations[ kind ].count : 0;
	const workingSet = ( kind: RouteKind ): number => Math.max( committedWorkingSet[ kind ], windowWorkingSet[ kind ], averageWorkingSet( kind ) );
	const activeRoutes: Record< RouteKind, number > = { reference: 0, plain: 0 };
	const calibrated: Record< RouteKind, boolean > = { reference: false, plain: false };
	let ramp: { url: string; startUsed: number; growth: number; peakUsed: number; peakAt: number; settled: Promise< void >; settle: () => void } | undefined;
	const settleRamp = () => {
		ramp?.settle();
		ramp = undefined;
	};
	const sampleMemory = (): number => {
		const available = availableMemory( memoryLimit );
		if ( ! Number.isFinite( available ) || available < 0 ) throw new Error( 'Capture memory admission: runtime available memory is invalid' );
		const used = memoryLimit - available;
		observedWorkingSet = Math.max( observedWorkingSet, used );
		const active = activeRoutes.reference + activeRoutes.plain;
		if ( active === 0 ) idleFloor = used;
		else if ( idleFloor !== undefined ) {
			idleFloor = Math.min( idleFloor, used );
			const kind: RouteKind = activeRoutes.reference ? 'reference' : 'plain';
			windowWorkingSet[ kind ] = Math.max( windowWorkingSet[ kind ], ( used - idleFloor ) / active );
		}
		if ( ramp ) {
			const now = Date.now();
			if ( used > ramp.peakUsed ) {
				ramp.peakUsed = used;
				ramp.peakAt = now;
			}
			const peaked = ramp.peakUsed > ramp.startUsed && now - ramp.peakAt >= RAMP_QUIET_MS;
			if ( peaked || used - ramp.startUsed >= ramp.growth ) settleRamp();
		}
		return available;
	};
	// Before a reference route has completed, reserve a provisional
	// per-route share: the largest growth sampled so far, but never less than
	// a conservative fraction of the limit. Routes overlap during calibration
	// when that share fits, instead of every route waiting on the first one.
	// A plain route measured from plain-only samples reserves that measurement
	// whether or not a reference route has completed: a capture whose sample
	// is empty (deferred reference) never completes one, and the provisional
	// share would otherwise bound every route of the run.
	const provisional = Math.max( memoryLimit * PROVISIONAL_ROUTE_SHARE, PROVISIONAL_ROUTE_FLOOR_BYTES );
	const measuredRoute = ( kind: RouteKind ): number => {
		if ( kind === 'plain' && calibrated.plain ) return workingSet( 'plain' );
		return calibrated.reference ? workingSet( 'reference' ) : Math.max( workingSet( 'reference' ), workingSet( 'plain' ) );
	};
	const routeEstimate = ( kind: RouteKind ): number =>
		( kind === 'plain' && calibrated.plain ) || calibrated.reference ? measuredRoute( kind ) : Math.max( measuredRoute( kind ), provisional );
	// Reserve one observed per-route working set of its kind for every
	// running route whose peak may still be ahead, plus the route being
	// admitted. Even one unseen route can exceed the budget; this admits
	// overlap, rather than enforcing a per-source byte cap. Nothing is
	// admitted while the last admitted route is still ramping.
	const admit = ( kind: RouteKind, runningKinds: Iterable<RouteKind> ): boolean => {
		const kinds = [ ...runningKinds ];
		if ( ! enabled ) return true;
		const available = sampleMemory();
		if ( kinds.length === 0 ) {
			if ( available === 0 ) throw new Error( `Capture memory admission: no available memory at the one-route floor (limit=${ memoryLimit }, observedWorkingSet=${ observedWorkingSet })` );
			return true;
		}
		if ( ramp ) return false;
		let reserved = routeEstimate( kind );
		for ( const runningKind of kinds ) reserved += routeEstimate( runningKind );
		return available >= reserved;
	};
	// A route's built-in profiles run concurrently only when the memory now
	// available covers every running route's reservation plus one more
	// route-sized share for the second profile.
	const roomForParallelProfiles = ( kind: RouteKind ): boolean => {
		const available = sampleMemory();
		return available >= activeRoutes.reference * routeEstimate( 'reference' ) + activeRoutes.plain * routeEstimate( 'plain' ) + routeEstimate( kind );
	};

	return {
		enabled,
		kind: routeKind,
		sample: sampleMemory,
		estimate: routeEstimate,
		admit,
		roomForParallelProfiles,
		/** Settles once the ramping route has shown its memory; undefined when none is ramping. */
		ramped: (): Promise< void > | undefined => ramp?.settled,
		start( kind: RouteKind, url: string ) {
			if ( enabled ) {
				settleRamp();
				const growth = measuredRoute( kind );
				const startUsed = memoryLimit - sampleMemory();
				let settle!: () => void;
				const settled = new Promise< void >( resolve => { settle = resolve; } );
				ramp = { url, startUsed, growth, peakUsed: startUsed, peakAt: Date.now(), settled, settle };
			}
			activeRoutes[ kind ]++;
		},
		release( kind: RouteKind, url: string ) {
			activeRoutes[ kind ]--;
			if ( ramp?.url === url ) settleRamp();
		},
		calibrate( kind: RouteKind ) {
			sampleMemory();
			// A route that completed without a sample attributed to its kind leaves the last window in place.
			if ( windowWorkingSet[ kind ] > 0 ) {
				committedWorkingSet[ kind ] = windowWorkingSet[ kind ];
				calibrations[ kind ].total += windowWorkingSet[ kind ];
				calibrations[ kind ].count++;
				windowWorkingSet[ kind ] = 0;
			}
			if ( kind === 'reference' || committedWorkingSet.plain > 0 ) calibrated[ kind ] = true;
		},
		diagnostic( kind: RouteKind, active: number, url: string ) {
			return { limitBytes: memoryLimit, availableBytes: sampleMemory(), observedWorkingSetBytes: observedWorkingSet, idleFloorBytes: idleFloor, routeWorkingSetBytes: { reference: Math.round( workingSet( 'reference' ) ), plain: Math.round( workingSet( 'plain' ) ) }, reservedBytes: routeEstimate( kind ), activeRoutes: active, calibrated, kind, url };
		},
	};
}
