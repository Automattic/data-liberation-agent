import { describe, expect, it } from 'vitest';
import { createPhaseLedger, routePhaseBreakdown } from './phase-ledger.js';

describe( 'createPhaseLedger', () => {
	it( 'accounts for route wall time across profile phases with an other residual', () => {
		const breakdown = routePhaseBreakdown( [
			[ { phase: 'navigate', ms: 40 }, { phase: 'settle', ms: 30 } ],
			[ { phase: 'navigate', ms: 40 }, { phase: 'serialize', ms: 20 } ],
		], 100 );
		expect( breakdown ).toEqual( { navigate: 61, settle: 23, serialize: 15, other: 1 } );
		expect( Object.values( breakdown ).reduce( ( total, ms ) => total + ms, 0 ) ).toBe( 100 );
	} );

	it( 'bounds overlapping profile measurements to route wall time', () => {
		const breakdown = routePhaseBreakdown( [ [ { phase: 'navigate', ms: 80 }, { phase: 'settle', ms: 80 } ] ], 100 );
		expect( Object.values( breakdown ).reduce( ( total, ms ) => total + ms, 0 ) ).toBe( 100 );
		expect( breakdown.other ).toBe( 0 );
	} );

	it( 'tiles elapsed time across entered phases and accumulates repeats in first-entry order', () => {
		let now = 0;
		const ledger = createPhaseLedger( () => now );
		ledger.enter( 'navigate' ); now = 100;
		ledger.enter( 'serialize' ); now = 130;
		ledger.enter( 'screenshot' ); now = 200;
		ledger.enter( 'serialize' ); now = 250;
		expect( ledger.finish() ).toEqual( [
			{ phase: 'navigate', ms: 100 },
			{ phase: 'serialize', ms: 80, count: 2 },
			{ phase: 'screenshot', ms: 70 },
		] );
	} );

	it( 'records nothing before the first phase and closes the open phase once', () => {
		let now = 5;
		const ledger = createPhaseLedger( () => now );
		expect( ledger.finish() ).toEqual( [] );
		ledger.enter( 'context' ); now = 15;
		expect( ledger.finish() ).toEqual( [ { phase: 'context', ms: 10 } ] );
		now = 50;
		expect( ledger.finish() ).toEqual( [ { phase: 'context', ms: 10 } ] );
	} );
	it( 'tallies readiness outcomes by wait name', () => {
		const ledger = createPhaseLedger( () => 0 );
		ledger.wait( 'stable', { reason: 'quiet', ms: 600 } );
		ledger.wait( 'stable', { reason: 'deadline', ms: 5000 } );
		ledger.wait( 'scroll-restore', { reason: 'quiet', ms: 210 } );
		expect( ledger.readiness() ).toEqual( {
			stable: { count: 2, ms: 5600, deadline: 1 },
			'scroll-restore': { count: 1, ms: 210, deadline: 0 },
		} );
	} );

	it( 'tiles a phase with its parts across re-entries, with unnamed time as other', () => {
		let now = 0;
		const ledger = createPhaseLedger( () => now );
		ledger.part( 'before any phase' );
		ledger.enter( 'clean' ); now = 5;
		ledger.part( 'sweep' ); now = 25;
		ledger.part( 'overlays' ); now = 30;
		ledger.part( 'sweep' ); now = 40;
		ledger.enter( 'measure' ); now = 90;
		ledger.enter( 'clean' ); ledger.part( 'overlays' ); now = 100;
		expect( ledger.finish() ).toEqual( [ { phase: 'clean', ms: 50, count: 2 }, { phase: 'measure', ms: 50 } ] );
		expect( ledger.parts() ).toEqual( { clean: { sweep: 30, overlays: 15, other: 5 } } );
	} );

	it( 'sums what held each wait, keeps the longest, and leaves the readiness tallies alone', () => {
		const ledger = createPhaseLedger( () => 0 );
		const request = ( url: string, ms: number, limiterMs?: number ) => ( { method: 'GET', type: 'fetch', url, ms, pending: true, ...( limiterMs ? { limiterMs } : {} ) } );
		ledger.wait( 'network-quiet', { reason: 'deadline', ms: 5000, held: [ request( '/a', 5000 ),
			{ ...request( '/b', 400 ), responseReceived: true, worker: true, workerAlive: true, workerFinished: true }, request( '/c', 300 ),
		] } );
		ledger.wait( 'network-quiet', { reason: 'deadline', ms: 500, held: [
			{ ...request( '/b', 200 ), responseReceived: true, worker: true, workerAlive: false, workerFinished: false },
		] } );
		ledger.wait( 'network-quiet', { reason: 'quiet', ms: 900, held: [
			{ ...request( '/b', 700, 200 ), workerClosed: true },
			{ ...request( '/c', 50 ), responseReceived: true },
		] } );
		ledger.wait( 'network-quiet', { reason: 'quiet', ms: 900, held: [ request( '/d', 10 ) ] } );
		ledger.wait( 'stable', { reason: 'quiet', ms: 500 } );
		expect( ledger.held() ).toEqual( { 'network-quiet': [
			{ method: 'GET', type: 'fetch', url: '/a', count: 1, ms: 5000, deadline: 1 },
			{ method: 'GET', type: 'fetch', url: '/b', count: 3, ms: 1300, deadline: 2, limiterMs: 200, workerClosed: 1, responseReceived: 2, worker: 2, workerAlive: 1, workerFinished: 1 },
			{ method: 'GET', type: 'fetch', url: '/c', count: 2, ms: 350, deadline: 1 },
		] } );
		expect( ledger.readiness() ).toEqual( {
			'network-quiet': { count: 4, ms: 7300, deadline: 2 },
			stable: { count: 1, ms: 500, deadline: 0 },
		} );
	} );
} );
