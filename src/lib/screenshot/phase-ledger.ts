/**
 * Wall-clock accounting for one capture profile.
 *
 * `enter( phase )` closes the running phase and opens the next, so a profile's
 * phases tile its whole duration with no gaps: time spent between named steps
 * is attributed to the step that preceded it rather than lost. Repeated phases
 * accumulate. The result is recorded on the profile's manifest entry, making
 * every capture its own performance evidence.
 *
 * Pre-observation phases in capture order:
 * - `lazy-load`: overlay dismissal around the lazy-load scroll only.
 * - `baseline`: post-scroll responsiveness, adapter preparation, responsive
 *   image collection and baseline pose / generated-ID reset.
 * - `layout-geometry`: optional layout geometry capture and sidecar write.
 * - `script-motion`: entrance settling at the capture viewport.
 * - `chrome-hydration`: bounded wait for nameless placeholder links in site
 *   chrome to hydrate (#1261).
 * - `baseline-snapshot`: initial component / document evidence and serialization.
 * - `root-class` and `box-tree`: viewport probes against the stamped source.
 * These end at `observe-source`; optional steps only enter when performed.
 *
 * `onEnter`, when given, observes every phase as it opens, so a stalled route
 * names the step it is in while it is still running (in-progress phase
 * evidence, #817).
 *
 * Each source reference view (`fidelity/reference.ts`) keeps a ledger of its
 * own, because a profile's views run at the same time. It is printed on the
 * `[timing] reference-views` line and never written to a reference artifact.
 *
 * `part( name )` splits the open phase the same way `enter` splits the profile:
 * parts tile the phase, and time before its first part is reported as `other`.
 * Parts and the requests that held a wait are read through `parts()` and
 * `held()` only, so `finish()` and `readiness()` — what the capture manifest
 * records — keep their shape.
 */
export interface CapturePhase {
	phase: string;
	ms: number;
	/** Times the phase was entered, when more than once. */
	count?: number;
	/** Best-effort steps that failed in this phase. */
	failed?: number;
}

/** How a named readiness wait ended across one profile; see settleDocument. */
export interface ReadinessTally {
	count: number;
	ms: number;
	/** Waits that spent their bound instead of observing quiet. */
	deadline: number;
}

/** Most requests named for one wait, longest first. */
export const HELD_REQUESTS_KEPT = 3;

/** A request that held a network wait open. */
export interface HeldRequest {
	method: string;
	/** Playwright resource type. */
	type: string;
	/** Without credentials, query or fragment. */
	url: string;
	/** How long it had been pending when the wait ended, or until it landed. */
	ms: number;
	/** Still open in the traffic ledger when the wait ended. */
	pending: boolean;
	/** Whether Playwright or the matched worker session had observed headers when the wait ended. */
	responseReceived?: boolean;
	/** Attributed to a web worker by the existing CDP session. */
	worker?: true;
	/** Whether the attributed worker's target was still attached. */
	workerAlive?: boolean;
	/** Whether the worker session saw a successful finish while Playwright still had it open. */
	workerFinished?: boolean;
	/** Part of `ms` this capture's own origin limiter held it for, when it did. */
	limiterMs?: number;
	/** Its web worker closed with it unanswered; `ms` ends there. */
	workerClosed?: boolean;
}

/** One request's holds of one named wait, summed across a ledger. */
export interface HeldRequestTally extends Pick< HeldRequest, 'method' | 'type' | 'url' | 'ms' | 'limiterMs' > {
	/** Waits it held. */
	count: number;
	/** Of those, waits that spent their bound. */
	deadline: number;
	/** Of those, waits it stopped holding because its web worker closed, when any. */
	workerClosed?: number;
	/** Positive observations among deadline holds; omitted if never known. */
	responseReceived?: number;
	worker?: number;
	workerAlive?: number;
	workerFinished?: number;
}

export interface PhaseLedger {
	enter( phase: string ): void;
	/** Open a named part of the running phase, closing the previous part. */
	part( name: string ): void;
	fail( phase: string ): void;
	wait( name: string, outcome: { reason: 'quiet' | 'deadline'; ms: number; held?: HeldRequest[] } ): void;
	finish(): CapturePhase[];
	readiness(): Record< string, ReadinessTally >;
	/** Each split phase's parts, adding up to its `ms`. Read after `finish()`. */
	parts(): Record< string, Record< string, number > >;
	/** The requests that held each named wait longest in total. */
	held(): Record< string, HeldRequestTally[] >;
}

/**
 * One route's stage timings, summed across its capture profiles and expressed
 * in its wall-clock duration. Profiles of a route can overlap, so when their
 * sum exceeds the route's duration each stage is scaled down to its share of
 * it. Time outside every profile's ledger is reported as `other`, so the
 * values always sum to `totalMs`.
 */
export function routePhaseBreakdown( profiles: Array< Array< CapturePhase > | undefined >, totalMs: number ): Record< string, number > {
	const phases: Record< string, number > = {};
	for ( const profile of profiles ) {
		for ( const { phase, ms } of profile ?? [] ) phases[ phase ] = ( phases[ phase ] ?? 0 ) + ms;
	}
	const measured = Object.values( phases ).reduce( ( total, ms ) => total + ms, 0 );
	if ( measured > totalMs && measured > 0 ) {
		const scale = totalMs / measured;
		for ( const phase of Object.keys( phases ) ) phases[ phase ] = Math.floor( phases[ phase ]! * scale );
	}
	const accounted = Object.values( phases ).reduce( ( total, ms ) => total + ms, 0 );
	phases.other = Math.max( 0, totalMs - accounted );
	return phases;
}

export function createPhaseLedger( now: () => number = Date.now, onEnter?: ( phase: string ) => void ): PhaseLedger {
	const phases = new Map< string, CapturePhase >();
	const waits: Record< string, ReadinessTally > = {};
	const failures = new Map<string, number>();
	const parts = new Map< string, Record< string, number > >();
	const holds = new Map< string, Map< string, HeldRequestTally > >();
	let current: { phase: string; startedAt: number; part?: { name: string; startedAt: number } } | null = null;
	const closePart = ( at: number ) => {
		if ( ! current?.part ) return;
		const split = parts.get( current.phase ) ?? {};
		split[ current.part.name ] = ( split[ current.part.name ] ?? 0 ) + at - current.part.startedAt;
		parts.set( current.phase, split );
	};
	const close = ( at: number ) => {
		if ( ! current ) return;
		closePart( at );
		const entry = phases.get( current.phase ) ?? { phase: current.phase, ms: 0 };
		entry.ms += at - current.startedAt;
		if ( phases.has( current.phase ) ) entry.count = ( entry.count ?? 1 ) + 1;
		phases.set( current.phase, entry );
		current = null;
	};
	return {
		enter( phase ) {
			const at = now();
			close( at );
			current = { phase, startedAt: at };
			onEnter?.( phase );
		},
		part( name ) {
			if ( ! current ) return;
			const at = now();
			closePart( at );
			current.part = { name, startedAt: at };
		},
		fail( phase ) {
			failures.set( phase, ( failures.get( phase ) ?? 0 ) + 1 );
		},
		wait( name, outcome ) {
			const tally = waits[ name ] ??= { count: 0, ms: 0, deadline: 0 };
			tally.count++;
			tally.ms += outcome.ms;
			if ( outcome.reason === 'deadline' ) tally.deadline++;
			for ( const hold of outcome.held ?? [] ) {
				const { method, type, url, ms, limiterMs, workerClosed } = hold;
				const requests = holds.get( name ) ?? new Map< string, HeldRequestTally >();
				holds.set( name, requests );
				const key = `${ method } ${ type } ${ url }`;
				const request = requests.get( key ) ?? { method, type, url, count: 0, ms: 0, deadline: 0 };
				requests.set( key, request );
				request.count++;
				request.ms += ms;
				if ( outcome.reason === 'deadline' ) {
					request.deadline++;
					for ( const fact of [ 'responseReceived', 'worker', 'workerAlive', 'workerFinished' ] as const ) {
						const observed = hold[ fact ];
						if ( observed !== undefined ) request[ fact ] = ( request[ fact ] ?? 0 ) + Number( observed );
					}
				}
				if ( limiterMs ) request.limiterMs = ( request.limiterMs ?? 0 ) + limiterMs;
				if ( workerClosed ) request.workerClosed = ( request.workerClosed ?? 0 ) + 1;
			}
		},
		finish() {
			close( now() );
			return [ ...phases.values() ].map( entry => failures.has( entry.phase ) ? { ...entry, failed: failures.get( entry.phase ) } : entry );
		},
		readiness() {
			return { ...waits };
		},
		parts() {
			return Object.fromEntries( [ ...parts ].map( ( [ phase, split ] ) => {
				const other = ( phases.get( phase )?.ms ?? 0 ) - Object.values( split ).reduce( ( total, ms ) => total + ms, 0 );
				return [ phase, other > 0 ? { ...split, other } : { ...split } ];
			} ) );
		},
		held() {
			return Object.fromEntries( [ ...holds ].map( ( [ name, requests ] ) =>
				[ name, [ ...requests.values() ].sort( ( a, b ) => b.ms - a.ms ).slice( 0, HELD_REQUESTS_KEPT ) ] ) );
		},
	};
}
