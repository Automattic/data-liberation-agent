import { describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { IntegrityError } from '../failure-class.js';
import { runSteps, SkipSet, type CaptureStep } from './capture-steps.js';
import { combineSkips } from './probe-exclusions.js';
import { createPhaseLedger } from './phase-ledger.js';

describe( 'runSteps', () => {
	it.each( [ 'when', 'expiry', 'failure', 'integrity', 'crash', 'drop-profile', 'evaluate', 'evaluate-timeout', 'drop-integrity' ] as const )( '%s', async scenario => {
		const ctx = { page: {} as Page, values: [] as string[] };
		let expired = false;
		const ledger = createPhaseLedger();
		const steps: CaptureStep<typeof ctx>[] = [ {
			id: 'first',
			onFailure: scenario === 'drop-profile' || scenario === 'drop-integrity' ? 'drop-profile' : 'best-effort',
			bound: scenario.startsWith( 'evaluate' ) ? { evaluateMs: 5 } : 'probe-budget',
			when: () => scenario !== 'when',
			partial: c => c.values.push( 'partial' ),
			run: async c => {
				if ( scenario.includes( 'integrity' ) ) throw new IntegrityError( 'test' );
				if ( scenario === 'failure' || scenario === 'drop-profile' ) throw new Error( 'test' );
				if ( scenario === 'evaluate-timeout' ) await new Promise<void>( () => {} );
				c.values.push( 'first' );
			},
		}, {
			id: 'later', onFailure: 'best-effort', run: async c => { c.values.push( 'later' ); },
		} ];
		const run = runSteps( steps, ctx, { ledger, rendererCrashed: () => scenario === 'crash', budget: {
			expired: () => expired,
			remainingMs: () => 0,
			run: async ( _phase, drive, partial ) => {
				if ( scenario === 'expiry' ) { expired = true; return partial; }
				return drive();
			},
		} } );
		if ( scenario.includes( 'integrity' ) ) await expect( run ).rejects.toBeInstanceOf( IntegrityError );
		else expect( await run ).toBe( ! [ 'crash', 'expiry', 'drop-profile' ].includes( scenario ) );
		expect( ctx.values ).toEqual( {
			when: [ 'later' ], expiry: [ 'partial' ], failure: [ 'partial', 'later' ], integrity: [], crash: [],
			'drop-profile': [ 'partial' ], evaluate: [ 'first', 'later' ], 'evaluate-timeout': [ 'partial', 'later' ], 'drop-integrity': [],
		}[ scenario ] );
		const phases = ledger.finish();
		expect( phases.find( p => p.phase === 'first' )?.failed ).toBe( [ 'failure', 'drop-profile', 'evaluate-timeout' ].includes( scenario ) ? 1 : undefined );
		if ( scenario === 'crash' ) expect( phases ).toEqual( [] );
	} );
} );

it( 'reports a timed-out step that has nothing of its own to record it', async () => {
	const lost: string[] = [];
	const slow = { onFailure: 'best-effort' as const, bound: { evaluateMs: 5 }, run: () => new Promise<void>( () => {} ) };
	const steps: CaptureStep<{ page: Page }>[] = [
		{ ...slow, id: 'silent' },
		{ ...slow, id: 'recorded', partial: () => {} },
		{ id: 'broken', onFailure: 'best-effort', run: async () => { throw new Error( 'test' ); } },
	];
	expect( await runSteps( steps, { page: {} as Page }, { rendererCrashed: () => false, onTimeout: ( step, error ) => lost.push( `${ step }: ${ String( error ) }` ) } ) ).toBe( true );
	expect( lost ).toEqual( [ 'silent: Error: evaluate timeout after 5ms' ] );
} );

it( 'SkipSet preserves every post-baseline selector combination', () => {
	for ( const excluded of [ undefined, '', '.excluded' ] ) for ( const chrome of [ undefined, '.chrome' ] ) {
		const baseline = '.baseline';
		const collection = '.collection';
		for ( const [ actual, expected ] of [
			[ SkipSet.of( excluded, chrome ).selector(), combineSkips( excluded, chrome ) ],
			[ SkipSet.of( chrome, excluded ).with( baseline ).selector(), combineSkips( combineSkips( chrome, excluded ), baseline ) ],
			[ SkipSet.of( excluded, baseline ).selector(), combineSkips( excluded, baseline ) ],
			[ SkipSet.of( excluded, baseline ).with( collection, chrome ).selector(), combineSkips( combineSkips( combineSkips( excluded, baseline ), collection ), chrome ) ],
			[ SkipSet.of( excluded, collection, chrome ).selector(), combineSkips( combineSkips( excluded, collection ), chrome ) ],
		] ) expect( actual ).toBe( expected );
	}
} );
