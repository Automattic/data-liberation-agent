import { describe, expect, it, vi } from 'vitest';
import { createRouteAdmission, type RouteKind } from './route-admission.js';

const GiB = 1024 ** 3;

describe( 'route admission calibration', () => {
	it.each( [
		{ name: 'reference fallback before plain calibration', mixed: false, plain: false, expected: 200 },
		{ name: 'mixed samples belong to reference routes', mixed: true, plain: false, expected: 300 },
		{ name: 'plain-only samples calibrate independently', mixed: false, plain: true, expected: 50 },
	] )( '$name', ( { mixed, plain, expected } ) => {
		vi.spyOn( process, 'availableMemory' ).mockReturnValue( 900 );
		try {
			let available = 900;
			const references = new Set( [ 'reference' ] );
			const admission = createRouteAdmission( { memoryLimit: 1000, referenceRoutes: references, availableMemory: () => available } );
			expect( admission.kind( 'reference' ) ).toBe( 'reference' );
			expect( admission.kind( 'plain' ) ).toBe( 'plain' );
			references.add( 'alias-target' );
			expect( admission.kind( 'alias-target' ) ).toBe( 'reference' );
			admission.sample(); // 100-byte idle floor is not charged per route.
			expect( admission.estimate( 'reference' ) ).toBe( 2 * GiB ); // Provisional floor.
			admission.start( 'reference', 'reference' );
			available = 700;
			admission.sample();
			expect( admission.estimate( 'plain' ) ).toBe( 2 * GiB );
			expect( admission.admit( 'plain', [ 'reference' ] ) ).toBe( false ); // The provisional share cannot fit.
			admission.calibrate( 'reference' );
			expect( admission.estimate( 'plain' ) ).toBe( 200 );
			if ( mixed ) {
				admission.start( 'plain', 'plain' );
				available = 300; // (700 used - 100 idle) / 2 active = 300 reference.
				admission.sample();
				admission.calibrate( 'plain' ); // No plain-only sample yet.
				admission.release( 'plain', 'plain' );
			}
			admission.release( 'reference', 'reference' );
			available = 850;
			admission.sample(); // Retained resources move the idle floor to 150.
			if ( plain ) {
				admission.start( 'plain', 'plain' );
				available = 800;
				admission.calibrate( 'plain' );
				admission.release( 'plain', 'plain' );
			}
			expect( admission.estimate( 'plain' ) ).toBe( expected );
			expect( admission.diagnostic( 'plain', 1, 'plain' ) ).toMatchObject( {
				limitBytes: 1000,
				availableBytes: available,
				idleFloorBytes: 1000 - available,
				reservedBytes: expected,
				activeRoutes: 1,
				kind: 'plain',
				url: 'plain',
			} );
			const running: RouteKind[] = [ 'reference', 'plain' ];
			const reserved = admission.estimate( 'reference' )! + 2 * expected;
			available = reserved - 1;
			expect( admission.admit( 'plain', running ) ).toBe( false );
			available = reserved;
			expect( admission.admit( 'plain', running ) ).toBe( true );
		} finally {
			vi.restoreAllMocks();
		}
	} );

	it( 'admits a second route while the first reference route is still calibrating, ramping one route at a time', () => {
		const limit = 48 * GiB;
		let available = 26 * GiB;
		const admission = createRouteAdmission( { memoryLimit: limit, availableMemory: () => available } );
		expect( admission.admit( 'reference', [] ) ).toBe( true );
		admission.start( 'reference', 'r1' );
		available = 25 * GiB; // The uncalibrated route has grown 1 GiB so far.
		// Each route reserves the provisional 6 GiB (1/8 of the limit): 25 GiB fits a second.
		expect( admission.admit( 'reference', [ 'reference' ] ) ).toBe( true );
		admission.start( 'reference', 'r2' );
		// The second route has not yet taken the 1 GiB a route was measured at.
		expect( admission.admit( 'reference', [ 'reference', 'reference' ] ) ).toBe( false );
		available = 24 * GiB;
		admission.sample();
		expect( admission.ramped() ).toBeUndefined();
		expect( admission.admit( 'reference', [ 'reference', 'reference' ] ) ).toBe( true );
		admission.start( 'reference', 'r3' );
		available = 23 * GiB;
		admission.sample();
		// A fourth route's 24 GiB reservation does not fit in 23 GiB.
		expect( admission.admit( 'reference', [ 'reference', 'reference', 'reference' ] ) ).toBe( false );
		// Sampled growth above the provisional share raises the reservation.
		available = 6 * GiB; // (42 used - 22 idle) / 3 active = 6.67 GiB exceeds the provisional share.
		admission.sample();
		expect( admission.estimate( 'reference' ) ).toBeCloseTo( 20 / 3 * GiB );
	} );

	it( 'admits by the measured plain working set when no route is in the reference sample', () => {
		// A deferred reference samples no route, so no reference route ever
		// completes. 13 GiB available on a 48 GiB machine (provisional 6 GiB).
		const limit = 48 * GiB;
		let available = 13 * GiB;
		const admission = createRouteAdmission( { memoryLimit: limit, referenceRoutes: new Set(), availableMemory: () => available } );
		expect( admission.kind( 'https://example.test/' ) ).toBe( 'plain' );
		admission.sample(); // 35 GiB idle floor.
		expect( admission.admit( 'plain', [] ) ).toBe( true );
		admission.start( 'plain', 'plain' );
		available = 11.5 * GiB; // The entrypoint peaks 1.5 GiB above the floor.
		admission.sample();
		admission.calibrate( 'plain' );
		admission.release( 'plain', 'plain' );
		available = 13 * GiB;
		admission.sample();
		expect( admission.estimate( 'plain' ) ).toBe( 1.5 * GiB );
		// Five running plain routes plus the admitted one reserve 9 GiB, not 36 GiB.
		const running: RouteKind[] = [ 'plain', 'plain', 'plain', 'plain', 'plain' ];
		expect( admission.admit( 'plain', running ) ).toBe( true );
		expect( admission.diagnostic( 'plain', 6, 'https://example.test/next' ) ).toMatchObject( { reservedBytes: 1.5 * GiB, calibrated: { reference: false, plain: true } } );
	} );

	it( 'measures the first route from the floor it ran on (#2422)', () => {
		// The 4 GB unit from #2422. The first admission samples the group while
		// the shared-chrome probe's pages are still being released (1.5 GB);
		// the group then drops to its real 0.88 GB floor before the entrypoint
		// peaks at 2.17 GB. Measured from the stale sample, the route reads
		// 668 MB — the issue's estimate.
		const limit = 3_996_811_264;
		const idleAfterEntrypoint = 1_146_060_800;
		let used = 1_500_000_000;
		const admission = createRouteAdmission( { memoryLimit: limit, availableMemory: () => limit - used } );
		expect( admission.admit( 'reference', [] ) ).toBe( true );
		admission.start( 'reference', 'reference' );
		used = 880_000_000;
		admission.sample();
		used = 1_500_000_000 + 667_623_424;
		admission.sample();
		admission.calibrate( 'reference' );
		admission.release( 'reference', 'reference' );
		used = idleAfterEntrypoint;
		admission.sample();
		expect( admission.estimate( 'plain' ) ).toBe( 1_287_623_424 ); // 2.17 GB peak above the 0.88 GB floor.
	} );

	it( 'ramps plain routes one at a time after a light plain route calibrates alone (#2422)', () => {
		// The 3,130 s run from #2422 on a 4 GB unit: plain calibrated at 583 MB
		// from one light route; three more were then admitted against one
		// 2.71 GB reading, and Wix routes peaking at 1.23 GB exceeded the limit.
		const limit = 3_996_811_264;
		const floor = 1_290_997_760;
		const plainAlone = 583_266_304;
		const peak = 1_230_000_000;
		let used = floor;
		const admission = createRouteAdmission( { memoryLimit: limit, referenceRoutes: new Set( [ 'entry' ] ), availableMemory: () => Math.max( 0, limit - used ) } );
		const run = ( kind: RouteKind, url: string, growth: number ) => {
			admission.start( kind, url );
			used = floor + growth;
			admission.sample();
			admission.calibrate( kind );
			admission.release( kind, url );
			used = floor;
			admission.sample();
		};
		run( 'reference', 'entry', 1_800_000_000 );
		run( 'plain', 'categories/vrouwen', plainAlone );
		expect( admission.diagnostic( 'plain', 1, 'next' ) ).toMatchObject( { availableBytes: 2_705_813_504, idleFloorBytes: floor, reservedBytes: plainAlone } );
		// Each plain route grows 100 MB per 100 ms sample to its 1.23 GB peak and finishes after 20 samples.
		const running = new Map< string, { age: number; bytes: number } >();
		let next = 0;
		let peakUsed = used;
		let peakActive = 0;
		for ( let tick = 0; tick < 200; tick++ ) {
			// One admitRoutes loop.
			while ( running.size < 8 && admission.admit( 'plain', [ ...running.keys() ].map( (): RouteKind => 'plain' ) ) ) {
				const url = `route-${ next++ }`;
				admission.start( 'plain', url );
				running.set( url, { age: 0, bytes: 0 } );
			}
			peakActive = Math.max( peakActive, running.size );
			for ( const [ url, route ] of running ) {
				route.age++;
				route.bytes = Math.min( peak, route.bytes + 100_000_000 );
				if ( route.age > 20 ) {
					running.delete( url );
					used = floor + [ ...running.values() ].reduce( ( sum, other ) => sum + other.bytes, 0 );
					admission.calibrate( 'plain' );
					admission.release( 'plain', url );
				}
			}
			used = floor + [ ...running.values() ].reduce( ( sum, other ) => sum + other.bytes, 0 );
			peakUsed = Math.max( peakUsed, used );
			admission.sample();
		}
		expect( peakUsed ).toBeLessThanOrEqual( limit );
		expect( peakActive ).toBe( 2 );
	} );

	it.each( [
		{ name: 'plateaus below the estimate', growth: ( tick: number ) => Math.min( tick, 4 ) * 0.25 * GiB, admitted: true },
		{ name: 'reaches the estimate', growth: ( tick: number ) => Math.min( tick, 8 ) * 0.5 * GiB, admitted: true },
		{ name: 'is still growing below the estimate', growth: ( tick: number ) => tick * 0.1 * GiB, admitted: false },
		{ name: 'has not grown yet (#2422)', growth: () => 0, admitted: false },
	] )( 'admits the next route before the first releases only once it $name (#2532)', ( { growth, admitted } ) => {
		vi.useFakeTimers();
		try {
			const floor = 20 * GiB;
			let used = floor;
			const admission = createRouteAdmission( { memoryLimit: 48 * GiB, availableMemory: limit => limit - used } );
			admission.start( 'reference', 'entry' );
			used = floor + 4 * GiB; // Host load inflates the entrypoint's estimate.
			admission.calibrate( 'reference' );
			admission.release( 'reference', 'entry' );
			used = floor;
			admission.start( 'reference', 'light' );
			for ( let tick = 1; tick <= 30; tick++ ) {
				vi.advanceTimersByTime( 100 );
				used = floor + growth( tick );
				admission.sample();
			}
			expect( admission.ramped() === undefined ).toBe( admitted );
			expect( admission.admit( 'reference', [ 'reference' ] ) ).toBe( admitted );
		} finally {
			vi.useRealTimers();
		}
	} );

	it.each( [
		// 3 GiB of host load came and went while b ran: forget it (#2532).
		{ name: 'forgets a heavy route on a shared host', isolated: false, expected: 1 * GiB },
		// Only this capture's own pages are in the samples: b really was that heavy.
		{ name: 'keeps the average route in its own cgroup', isolated: true, expected: 2 * GiB },
	] )( '$name once a light one calibrates', ( { isolated, expected } ) => {
		const floor = 20 * GiB;
		let used = floor;
		const admission = createRouteAdmission( { memoryLimit: 48 * GiB, availableMemory: limit => limit - used, isolated } );
		const run = ( url: string, peak: number ) => {
			admission.start( 'reference', url );
			used = floor + peak;
			admission.calibrate( 'reference' );
			admission.release( 'reference', url );
			used = floor;
		};
		run( 'a', 1 * GiB );
		run( 'b', 4 * GiB );
		expect( admission.estimate( 'reference' ) ).toBe( 4 * GiB );
		run( 'c', 1 * GiB );
		expect( admission.estimate( 'reference' ) ).toBe( expected );
	} );

	it( 'runs a route\'s profiles concurrently only with room for another share', () => {
		let available = 900;
		const admission = createRouteAdmission( { memoryLimit: 1000, availableMemory: () => available } );
		admission.sample(); // 100-byte idle floor.
		admission.start( 'reference', 'reference' );
		available = 700; // The running route uses 200 bytes above the idle floor.
		// Uncalibrated: the 2 GiB provisional share cannot fit twice in 700 bytes.
		expect( admission.roomForParallelProfiles( 'reference' ) ).toBe( false );
		admission.calibrate( 'reference' );
		// 700 free covers this route's 200 and another 200-byte share.
		expect( admission.roomForParallelProfiles( 'reference' ) ).toBe( true );
		available = 399; // The route grew to 501 bytes; 399 cannot cover 2 × 501.
		expect( admission.roomForParallelProfiles( 'reference' ) ).toBe( false );
	} );

	it( 'runs the first route\'s profiles concurrently under the provisional estimate', () => {
		let available = 25 * GiB;
		const admission = createRouteAdmission( { memoryLimit: 48 * GiB, availableMemory: () => available } );
		admission.sample();
		admission.start( 'reference', 'reference' );
		expect( admission.roomForParallelProfiles( 'reference' ) ).toBe( true ); // 25 GiB ≥ 2 × 6 GiB.
		available = 11 * GiB;
		expect( admission.roomForParallelProfiles( 'reference' ) ).toBe( false );
	} );
} );
