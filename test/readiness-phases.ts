import { onTestFinished, vi } from 'vitest';
import * as pageHelpers from '../src/lib/screenshot/page-helpers.js';

export function readinessGate(): { promise: Promise<void>; release: () => void } {
	let release!: () => void;
	const promise = new Promise<void>( resolve => { release = resolve; } );
	return { promise, release };
}

/** Observe readiness milestones without replacing the collector's readiness/traffic ledger. */
export function onReadinessMilestone( reached: ( milestone: string ) => void ): void {
	const report = pageHelpers.reportReadiness;
	const spy = vi.spyOn( pageHelpers, 'reportReadiness' ).mockImplementation( ( page, sink, telemetry ) => {
		report( page, Object.assign( ( ...args: Parameters<typeof sink> ) => sink( ...args ), {
			part: sink.part,
			milestone: ( name: string ) => { sink.milestone?.( name ); reached( name ); },
		} ), telemetry );
	} );
	onTestFinished( () => spy.mockRestore() );
}
