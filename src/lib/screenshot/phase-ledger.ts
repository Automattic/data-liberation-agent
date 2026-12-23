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

export interface PhaseLedger {
	enter( phase: string ): void;
	fail( phase: string ): void;
	wait( name: string, outcome: { reason: 'quiet' | 'deadline'; ms: number } ): void;
	finish(): CapturePhase[];
	readiness(): Record< string, ReadinessTally >;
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
	let current: { phase: string; startedAt: number } | null = null;
	const close = ( at: number ) => {
		if ( ! current ) return;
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
		fail( phase ) {
			failures.set( phase, ( failures.get( phase ) ?? 0 ) + 1 );
		},
		wait( name, outcome ) {
			const tally = waits[ name ] ??= { count: 0, ms: 0, deadline: 0 };
			tally.count++;
			tally.ms += outcome.ms;
			if ( outcome.reason === 'deadline' ) tally.deadline++;
		},
		finish() {
			close( now() );
			return [ ...phases.values() ].map( entry => failures.has( entry.phase ) ? { ...entry, failed: failures.get( entry.phase ) } : entry );
		},
		readiness() {
			return { ...waits };
		},
	};
}
