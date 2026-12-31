import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CAPTURE_TIME_BUDGET_MS } from './route-budget.js';
import { CAPTURE_BUDGET_DRAIN_MS, CAPTURE_BUDGET_MAX_GRACE_MS, captureTimeBudgetWindow, deriveRouteDeadlineMs, ROUTE_DEADLINE_MIN_MS, RouteDeadlines, RouteTimeBudget, routeProfileTimeoutDiagnostic, routeTimeoutDiagnostic, validateRouteDeadlineMs, validateTimeBudgetMs, type RouteDeadlineAbandonment } from './capture-time-budget.js';
import { isUsableCapture, missingRoutes } from './capture-usability.js';
import { planRouteInventory } from './screenshot/route-inventory.js';

describe( 'capture time budget window', () => {
	it( 'closes admission a grace window before the budget: 25% of it, at most 60s', () => {
		expect( captureTimeBudgetWindow( 1_000, 40_000 ) ).toEqual( { timeBudgetMs: 40_000, admitUntil: 31_000, abandonAt: 41_000 } );
		expect( captureTimeBudgetWindow( 0, 900_000 ) ).toEqual( { timeBudgetMs: 900_000, admitUntil: 900_000 - CAPTURE_BUDGET_MAX_GRACE_MS, abandonAt: 900_000 } );
		expect( captureTimeBudgetWindow( 0, 1 ) ).toEqual( { timeBudgetMs: 1, admitUntil: 1, abandonAt: 1 } );
	} );

	it( 'accepts only a positive integer number of milliseconds', () => {
		expect( () => validateTimeBudgetMs( undefined ) ).not.toThrow();
		expect( () => validateTimeBudgetMs( 1 ) ).not.toThrow();
		for ( const invalid of [ 0, -5, 1.5, Number.POSITIVE_INFINITY, '60000' ] ) expect( () => validateTimeBudgetMs( invalid ) ).toThrow( RangeError );
	} );
} );

describe( 'RouteTimeBudget', () => {
	const window = { timeBudgetMs: 100, admitUntil: 75, abandonAt: 100 };

	it( 'always admits the entrypoint and closes once admission time has passed', () => {
		let now = 80;
		const budget = new RouteTimeBudget( window, 'https://example.test/', () => now );
		expect( budget.admits( 'https://example.test/about' ) ).toBe( false );
		expect( budget.admits( 'https://example.test/' ) ).toBe( true );
		// Not closed until the entrypoint has started, so it is never skipped.
		expect( budget.closed() ).toBe( false );
		budget.start( 'https://example.test/' );
		expect( budget.closed() ).toBe( true );
		now = 10;
		expect( budget.admits( 'https://example.test/about' ) ).toBe( true );
	} );

	it.each( [
		[ 'without a reserve', undefined, false, 44 ],
		[ 'with an explicit zero reserve', 0, false, 44 ],
		[ 'with a 5s reserve, clock-only admission', 5_000, false, 6 ],
		[ 'with a 5.5s reserve, clock-only admission', 5_500, false, 6 ],
		[ 'with a 5s reserve, projected admission', 5_000, true, 6 ],
		[ 'with a 5.5s reserve, projected admission', 5_500, true, 5 ],
		// Each route leaves 20s of asset downloads: the last route admitted still gets its images before the deadline.
		[ 'with an asset backlog, projected admission', undefined, true, 39, { queuedMs: 0, perRouteMs: 20_000 } ],
		[ 'with queued assets that drain while the route runs', undefined, true, 44, { queuedMs: 1_000, perRouteMs: 0 } ],
		[ 'with an asset backlog, clock-only admission', undefined, false, 44, { queuedMs: 0, perRouteMs: 20_000 } ],
	] as const )( 'closes admission once the per-route reserve no longer fits: %s', ( _name, reserve, projectAdmission, admitted, assets? ) => {
		let now = 0;
		const entrypoint = 'https://example.test/';
		const budget = new RouteTimeBudget( { timeBudgetMs: 60_000, ...( reserve !== undefined ? { routeReserveMs: reserve } : {} ), ...( assets ? { assetBacklog: () => assets } : {} ), admitUntil: 45_000, abandonAt: 60_000, projectAdmission }, entrypoint, () => now );
		// One route takes 1s; every route finishes before the next candidate is checked.
		const capture = ( url: string ): void => {
			budget.start( url );
			now += 1_000;
			budget.finish( url );
		};
		expect( budget.admits( entrypoint ) ).toBe( true );
		capture( entrypoint );
		let count = 0;
		while ( budget.admits( `https://example.test/${ count + 1 }` ) ) {
			count++;
			capture( `https://example.test/${ count }` );
			// The entrypoint stays admitted even while every other route is refused.
			expect( budget.admits( entrypoint ) ).toBe( true );
		}
		expect( count ).toBe( admitted );
		expect( budget.admits( entrypoint ) ).toBe( true );
	} );

	it( 'caps the reserve of a huge deferred cluster without ignoring it', () => {
		const entry = 'https://example.test/';
		let now = 1_000;
		const budget = new RouteTimeBudget( captureTimeBudgetWindow( 0, 60_000, 5_000 ), entry, () => now );
		budget.start( entry );
		for ( let i = 0; i < 500; i++ ) budget.holdDerived( `${ entry }member-${ i }` );
		const next = `${ entry }standalone`;
		expect( budget.admits( next ) ).toBe( true );
		now = 25_001;
		expect( budget.admits( next ) ).toBe( false );
	} );

	it( 'holds HTTP-acquirable frontier omissions during browser admission', () => {
		const entry = 'https://example.test/';
		const now = 31_000;
		const clock = vi.spyOn( Date, 'now' ).mockReturnValue( now );
		try {
			const { routeBudget, frontier } = planRouteInventory( {
				urls: [ entry ], primaryUrl: entry, timeBudget: captureTimeBudgetWindow( 0, 60_000, 5_000 ),
				linkedPages: { maxPages: 1 }, acquireFrontierOmissions: true,
			}, {}, 0 );
			routeBudget!.start( entry );
			const next = `${ entry }browser`;
			expect( routeBudget!.admits( next ) ).toBe( true );
			expect( frontier!.admit( `${ entry }http`, 1, now ) ).toBe( false );
			expect( routeBudget!.admits( next ) ).toBe( false );
		} finally {
			clock.mockRestore();
		}
	} );

	it( 'transfers a deferred member’s reserve when the browser starts it', () => {
		const entry = 'https://example.test/';
		const member = `${ entry }member/`;
		const next = `${ entry }standalone`;
		let now = 29_999;
		const budget = new RouteTimeBudget( captureTimeBudgetWindow( 0, 60_000, 5_000 ), entry, () => now );
		budget.start( entry );
		budget.holdDerived( member );
		budget.holdDerived( member.slice( 0, -1 ) );
		expect( budget.admits( member ) ).toBe( true );
		budget.start( member );
		expect( budget.admits( next ) ).toBe( true );
		now++;
		expect( budget.admits( next ) ).toBe( false );
		expect( budget.derivedDeadline() ).toBe( 50_000 );
	} );

	it( 'reserves only new checkpoint routes while retaining projection and asset-tail checks', () => {
		const entrypoint = 'https://example.test/';
		let assets = { queuedMs: 0, perRouteMs: 0 };
		const budget = new RouteTimeBudget( {
			...captureTimeBudgetWindow( 0, 600_000, 140_000 ), checkpoint: true,
			projectAdmission: true, assetBacklog: () => assets,
		}, entrypoint, () => 10_000 );
		for ( const url of [ entrypoint, 'https://example.test/one', 'https://example.test/two' ] ) budget.reuse( url );
		const last = 'https://example.test/last';
		expect( budget.admits( last ) ).toBe( true );
		assets = { queuedMs: 600_000, perRouteMs: 1_000 };
		expect( budget.admits( last ) ).toBe( false );
		expect( budget.diagnostics( [ last ] )[ 0 ].code ).toBe( 'route_capture_skipped_budget' );
	} );

	it( 'admits routes after a slow entrypoint: its one-time cost does not project onto later routes', () => {
		let now = 0;
		const entrypoint = 'https://example.test/';
		const budget = new RouteTimeBudget( { ...captureTimeBudgetWindow( 0, DEFAULT_CAPTURE_TIME_BUDGET_MS ), projectAdmission: true }, entrypoint, () => now );
		// The entrypoint runs alone and pays one-time work — shared chrome,
		// dialog and interaction probing, observation — finishing 8.65 minutes
		// into the 17 minute budget.
		budget.start( entrypoint );
		now = 519_000;
		budget.finish( entrypoint );
		// A typical route fits in what remains of the admission window (about
		// 16 minutes), and so does the next once the projection rests on
		// non-entrypoint evidence alone.
		expect( budget.admits( 'https://example.test/about' ) ).toBe( true );
		budget.start( 'https://example.test/about' );
		now += 195_000;
		budget.finish( 'https://example.test/about' );
		expect( budget.admits( 'https://example.test/next' ) ).toBe( true );
	} );

	it( 'does not project a timed-out optional probe onto later routes', () => {
		let now = 0;
		const entrypoint = 'https://example.test/';
		const budget = new RouteTimeBudget( { timeBudgetMs: 100, admitUntil: 75, abandonAt: 100, projectAdmission: true }, entrypoint, () => now );
		budget.start( entrypoint );
		budget.finish( entrypoint );
		budget.start( 'https://example.test/a' );
		now = 50;
		budget.finish( 'https://example.test/a', 45 );
		expect( budget.admits( 'https://example.test/b' ) ).toBe( true );
		now = 76;
		expect( budget.admits( 'https://example.test/b' ) ).toBe( false );
	} );

	it( 'reports reserve-skipped routes as budget skips naming the reserve, under clock-only and projected admission', () => {
		const entrypoint = 'https://example.test/';
		const window = { timeBudgetMs: 60_000, routeReserveMs: 5_000, admitUntil: 45_000, abandonAt: 60_000 };
		const budget = new RouteTimeBudget( window, entrypoint, () => 50_000 );
		budget.start( entrypoint );
		const reason = 'capture time budget 60000ms with 5000ms reserved per route: route admission closed 45000ms into the capture, before this route started';
		const expected = ( url: string ) => ( { code: 'route_capture_skipped_budget', url, reason, unit: 'route', severity: 'error', metrics: { timeBudgetMs: 60_000 } } );
		expect( budget.diagnostics( [ entrypoint, 'https://example.test/a', 'https://example.test/b' ] ) )
			.toEqual( [ expected( 'https://example.test/a' ), expected( 'https://example.test/b' ) ] );
		// A reserve bounds what capture hands downstream, so projected admission still reports a missing route, not scope omission.
		expect( new RouteTimeBudget( { ...window, projectAdmission: true }, entrypoint, () => 50_000 ).diagnostics( [ 'https://example.test/a' ] ) )
			.toEqual( [ expected( 'https://example.test/a' ) ] );
	} );

	it( 'abandons a stalled route when its deadline passes between the check and the next wait', async () => {
		// A timer can fire a millisecond before the clock reaches the deadline.
		let now = 99;
		const budget = new RouteTimeBudget( { timeBudgetMs: 100, admitUntil: 100, abandonAt: 100 }, '/', () => now );
		budget.start( '/slow' );
		const running = new Set( [ new Promise< void >( () => {} ) ] ), close = async () => { running.clear(); };
		expect( await budget.abandonIfDue( running, close ) ).toBe( false );
		now = 100;
		await budget.wait( running );
		expect( await budget.abandonIfDue( running, close ) ).toBe( true );
	}, 2_000 );

	it( 'abandons running routes at the deadline, but never while the entrypoint runs', async () => {
		let now = 50;
		const budget = new RouteTimeBudget( window, 'https://example.test/', () => now );
		for ( const url of [ 'https://example.test/', 'https://example.test/slow', 'https://example.test/recording' ] ) budget.start( url );
		expect( budget.commit( 'https://example.test/recording' ) ).toBe( true );
		const close = vi.fn( async () => {} );
		const running = new Set( [ new Promise< void >( () => {} ) ] );

		expect( await budget.abandonIfDue( running, close ) ).toBe( false );
		now = 100;
		expect( await budget.abandonIfDue( running, close ) ).toBe( false );
		expect( close ).not.toHaveBeenCalled();

		budget.finish( 'https://example.test/' );
		vi.useFakeTimers();
		try {
			const abandoning = budget.abandonIfDue( running, close );
			await vi.advanceTimersByTimeAsync( CAPTURE_BUDGET_DRAIN_MS );
			expect( await abandoning ).toBe( true );
		} finally {
			vi.useRealTimers();
		}
		expect( close ).toHaveBeenCalledTimes( 1 );
		expect( budget.abandoning ).toBe( true );
		// An abandoned route records nothing; one that already committed keeps its outcome.
		expect( budget.commit( 'https://example.test/slow' ) ).toBe( false );
		expect( budget.diagnostics( [ 'https://example.test/', 'https://example.test/slow', 'https://example.test/recording', 'https://example.test/never' ] ) ).toEqual( [
			{ code: 'route_capture_skipped_budget', url: 'https://example.test/slow', reason: 'capture time budget 100ms: abandoned in flight at the deadline', unit: 'route', severity: 'error', metrics: { timeBudgetMs: 100 } },
			{ code: 'route_capture_skipped_budget', url: 'https://example.test/never', reason: 'capture time budget 100ms: route admission closed 75ms into the capture, before this route started', unit: 'route', severity: 'error', metrics: { timeBudgetMs: 100 } },
		] );
	} );

	it( 'reports skipped routes as missing without counting them against usability', () => {
		const budget = new RouteTimeBudget( window, 'https://example.test/', () => 90 );
		budget.start( 'https://example.test/' );
		const routes = [ 'https://example.test/', ...Array.from( { length: 19 }, ( _, index ) => `https://example.test/${ index }` ) ];
		const missing = missingRoutes( budget.diagnostics( routes ) );
		expect( missing ).toHaveLength( 19 );
		expect( missing[ 0 ] ).toEqual( { url: 'https://example.test/0', code: 'route_capture_skipped_budget', reason: expect.stringContaining( 'capture time budget 100ms' ) } );
		// A deadline that left only the entrypoint is a usable, incomplete capture.
		expect( isUsableCapture( { complete: false, entrypointCaptured: true, missingRoutes: missing, summary: { routesDiscovered: 20 } } ) ).toBe( true );

	} );
} );

describe( 'RouteDeadlines', () => {
	it( 'derives the deadline from the time budget and concurrency, never below the floor; explicit and zero win', () => {
		expect( deriveRouteDeadlineMs( undefined, 60 * 60_000, 3 ) ).toBe( 20 * 60_000 );
		expect( deriveRouteDeadlineMs( undefined, 60_000, 6 ) ).toBe( ROUTE_DEADLINE_MIN_MS );
		expect( deriveRouteDeadlineMs( undefined, undefined, 6 ) ).toBe( ROUTE_DEADLINE_MIN_MS );
		expect( deriveRouteDeadlineMs( 1_500, undefined, 6 ) ).toBe( 1_500 );
		expect( deriveRouteDeadlineMs( 0, 42 * 60_000, 3 ) ).toBe( 0 );
	} );

	it( 'accepts a non-negative integer route deadline (zero disabled)', () => {
		expect( () => validateRouteDeadlineMs( undefined ) ).not.toThrow();
		expect( () => validateRouteDeadlineMs( 0 ) ).not.toThrow();
		for ( const invalid of [ -5, 1.5, Number.POSITIVE_INFINITY, '60000' ] ) expect( () => validateRouteDeadlineMs( invalid ) ).toThrow( RangeError );
	} );

	it( 'abandons a route at its deadline and frees its slot; a finished route is unaffected', async () => {
		vi.useFakeTimers();
		try {
			const abandonedUrls: string[] = [];
			const deadlines = new RouteDeadlines( 1_000, url => abandonedUrls.push( url ) );
			const route = new Promise< void >( () => {} );
			const expiry = deadlines.start( 'https://example.test/slow' );
			deadlines.finish( 'https://example.test/fast' );
			// No abandonment before the deadline.
			expect( deadlines.commit( 'https://example.test/slow' ) ).toBe( true );
			let freed = false;
			void expiry.then( () => { freed = true; } );
			await vi.advanceTimersByTimeAsync( 999 );
			expect( freed ).toBe( false );
			await vi.advanceTimersByTimeAsync( 1 );
			expect( abandonedUrls ).toEqual( [ 'https://example.test/slow' ] );
			expect( freed ).toBe( true );
			// Expired while running the recorded phase: the diagnostic names it.
			deadlines.note( 'https://example.test/slow', 'settle', 'desktop' );
			expect( routeTimeoutDiagnostic( 'https://example.test/slow', 1_000, { phase: 'settle', profile: 'desktop' } ) ).toEqual( {
				code: 'route_capture_timeout', url: 'https://example.test/slow',
				reason: 'route capture deadline 1000ms: abandoned during the "settle" phase in the desktop profile',
				unit: 'route', severity: 'error', metrics: { routeDeadlineMs: 1_000 },
			} );
		} finally {
			vi.useRealTimers();
		}
	} );

	it( 'records nothing for an abandoned route and ignores later phase notes', async () => {
		vi.useFakeTimers();
		try {
			const deadlines = new RouteDeadlines( 500, () => {} );
			const expiry = deadlines.start( 'https://example.test/slow' );
			await vi.advanceTimersByTimeAsync( 500 );
			expect( deadlines.commit( 'https://example.test/slow' ) ).toBe( false );
			// Phases after abandonment belong to nothing.
			deadlines.note( 'https://example.test/slow', 'context', 'desktop' );
			expect( expiry ).toBeInstanceOf( Promise );
		} finally {
			vi.useRealTimers();
		}
	} );
	it( 'names each concurrent profile by the phase it entered last, for profile-scoped rows', async () => {
		vi.useFakeTimers();
		try {
			const abandonments: RouteDeadlineAbandonment[] = [];
			const deadlines = new RouteDeadlines( 500, ( _url, abandonment ) => abandonments.push( abandonment ) );
			void deadlines.start( 'https://example.test/' );
			deadlines.note( 'https://example.test/', 'galleries', 'mobile' );
			// The completed desktop profile noted last; the stalled profile keeps its phase.
			deadlines.note( 'https://example.test/', 'context-close', 'desktop' );
			await vi.advanceTimersByTimeAsync( 500 );
			const [ abandonment ] = abandonments;
			expect( abandonment ).toEqual( { phase: 'context-close', profile: 'desktop', profilePhases: { mobile: 'galleries', desktop: 'context-close' } } );
			expect( routeProfileTimeoutDiagnostic( 'https://example.test/', 500, abandonment!, 'mobile' ) ).toEqual( {
				code: 'route_profile_capture_timeout', url: 'https://example.test/', profile: 'mobile',
				reason: 'route capture deadline 500ms: abandoned during the "galleries" phase in the mobile profile',
				unit: 'profile', severity: 'error', metrics: { routeDeadlineMs: 500 },
			} );
			expect( routeProfileTimeoutDiagnostic( 'https://example.test/', 500, abandonment!, 'print' ).reason )
				.toBe( 'route capture deadline 500ms: abandoned before the print profile started' );
		} finally {
			vi.useRealTimers();
		}
	} );
	it( 'holds the slot until the route finishes when the deadline is disabled', async () => {
		const deadlines = new RouteDeadlines( 0, () => { throw new Error( 'a disabled deadline never abandons' ); } );
		let settled = false;
		const slot = deadlines.start( 'https://example.com/a' ).then( () => { settled = true; } );
		await new Promise( resolve => setTimeout( resolve, 20 ) );
		// The capture loop races this promise against the route to free its
		// slot; settling before the route ends would admit routes past the
		// concurrency limit.
		expect( settled ).toBe( false );
		deadlines.finish( 'https://example.com/a' );
		await slot;
		expect( settled ).toBe( true );
	} );
} );
