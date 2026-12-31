import type { Page } from 'playwright';
import type { ProfileDiagnostic } from './manifest-queue.js';
import { orElse } from '../failure-class.js';

/** The window all post-baseline probes of one profile share. */
export const PROBE_WINDOW_MS = 90_000;

/** All post-baseline probes share this allocation; most route time remains for
 * baseline capture, other profiles, recording and resource cleanup. Each phase
 * may spend its own allotment (by default a tenth of the route deadline, at
 * most 30s; a step may claim a larger one) within the shared window. A timeout
 * closes the probe page: racing alone would leave browser evaluations driving
 * the source and mutating evidence after the phase returned. */
export function createPhaseBudget( page: Page, routeDeadlineMs: number, diagnostic: ( value: ProfileDiagnostic ) => void, overrun: ( ms: number ) => void = () => {} ) {
	const ms = Math.max( 1, Math.min( 30_000, ( routeDeadlineMs || 600_000 ) / 10 ) );
	const end = Date.now() + Math.min( PROBE_WINDOW_MS, ( routeDeadlineMs || 600_000 ) / 4 );
	const spent = new Map<string, number>();
	let expired = false;
	let phaseEnd = 0;
	return {
		expired: () => expired,
		/** Time left to the phase now running, so its driver can stop before the page is closed. */
		remainingMs: () => Math.max( 0, phaseEnd - Date.now() ),
		async run<T>( phase: string, drive: () => Promise<T>, partial: T, allotmentMs = ms ): Promise<T> {
			if ( expired ) return partial;
			const started = Date.now();
			const remaining = Math.max( 0, Math.min( allotmentMs - ( spent.get( phase ) ?? 0 ), end - started ) );
			phaseEnd = started + remaining;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<T>( resolve => {
				timer = setTimeout( () => {
					expired = true;
					overrun( Date.now() - started );
					diagnostic( { code: 'interaction_phase_budget_exceeded', reason: `${ phase } exceeded ${ allotmentMs }ms; partial interaction evidence retained; remaining probes skipped` } );
					void page.close( { runBeforeUnload: false } ).catch( orElse( undefined ) );
					resolve( partial );
				}, remaining );
			} );
			try { return await Promise.race( [ drive(), timeout ] ); }
			finally {
				if ( timer ) clearTimeout( timer );
				spent.set( phase, ( spent.get( phase ) ?? 0 ) + Date.now() - started );
			}
		},
	};
}
