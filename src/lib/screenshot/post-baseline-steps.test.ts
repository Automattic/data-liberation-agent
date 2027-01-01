import { describe, expect, it, vi } from 'vitest';
import type { Page } from 'playwright';
import type { CapturedDialogInteraction, InteractionStatesReport } from './interaction-capture.js';

const menu: CapturedDialogInteraction = {
	status: 'captured',
	kind: 'dialog',
	trigger: { selector: 'header button', tag: 'button', ariaHaspopup: 'dialog', dataBindings: {} },
	reusedFrom: 'https://example.test/',
} as CapturedDialogInteraction;

// Preparing a route's own probes never returns, as on a renderer starved by host load.
vi.mock( './page-helpers.js', async original => ( {
	...await original<typeof import( './page-helpers.js' )>(),
	restoreTopScrollState: vi.fn( async () => {} ),
	dismissOverlays: vi.fn( () => new Promise( () => {} ) ),
} ) );
vi.mock( './probe-guards.js', () => ( { withReadOnlyProbes: ( _page: Page, run: () => Promise<unknown> ) => run() } ) );
vi.mock( './chrome-reuse.js', async original => ( {
	...await original<typeof import( './chrome-reuse.js' )>(),
	reuseSharedChrome: vi.fn( async () => ( { decision: { chromeReused: true, reason: 'matched' }, states: [ menu ], skip: '[data-reused]' } ) ),
} ) );

vi.mock( './component-states.js', async original => ( {
	...await original<typeof import( './component-states.js' )>(),
	exploreComponents: vi.fn(),
} ) );

const { runSteps } = await import( './capture-steps.js' );
const { createPhaseBudget } = await import( './phase-budget.js' );
const { createPostBaselineState, postBaselineSteps, retainPartialPostBaseline } = await import( './post-baseline-steps.js' );

describe( 'post-baseline steps', () => {
	it( 'keeps only the top package-relative frame in the unexpected route failure reason', async () => {
		const { unexpectedRouteFailureReason } = await import( './profile-capture.js' );
		const error = new TypeError( 'Missing box\nAdditional details' );
		const location = new URL( './box-tree.ts', import.meta.url );
		error.stack = `${ error }\n    at captureBoxTree (${ location }:395:76)\n    at runSteps (${ location }:402:9)`;
		expect( unexpectedRouteFailureReason( error ) ).toBe( 'Missing box (at captureBoxTree (src/lib/screenshot/box-tree.ts:395:76))\nAdditional details' );
	} );

	it( 'retain reused shared chrome when the route\'s own probes exhaust the budget', async () => {
		const page = { close: async () => {} } as unknown as Page;
		const promoted: InteractionStatesReport[] = [];
		const diagnostics: Array< { code: string } > = [];
		const context = {
			page, url: 'https://example.test/detail', navigationUrl: 'https://example.test/detail',
			viewport: { id: 'mobile', width: 402, height: 681 }, isDesktop: false,
			entry: {} as never, resourceStore: {} as never, componentBaseline: {} as never,
			sharedChrome: { status: 'captured', durationMs: 0, evidence: { url: 'https://example.test/', landmarks: [], states: [], unanchored: 0 } },
			diagnostics, scriptedLinkSignatures: [], routeRemainingMs: () => 1_000,
			state: createPostBaselineState(),
			promote: ( report: InteractionStatesReport ) => { promoted.push( report ); },
		} as unknown as Parameters< typeof retainPartialPostBaseline >[ 0 ];
		const budget = createPhaseBudget( page, 500, diagnostic => diagnostics.push( diagnostic ) );
		await runSteps( postBaselineSteps, context, { budget, rendererCrashed: () => false } );
		expect( budget.expired() ).toBe( true );
		retainPartialPostBaseline( context );
		expect( diagnostics.map( item => item.code ) ).toContain( 'interaction_phase_budget_exceeded' );
		expect( promoted ).toHaveLength( 1 );
		expect( promoted[ 0 ]!.coverage ).toBe( 'partial' );
		expect( promoted[ 0 ]!.states ).toContainEqual( menu );
	} );

	it( 'keep the components finished before the budget expired', async () => {
		const { exploreComponents } = await import( './component-states.js' );
		const outcome = ( selector: string, status: 'captured' | 'partial' ) => ( { selector, kind: 'disclosure', initial: 'closed', states: [], transitions: [], status } as const );
		vi.mocked( exploreComponents ).mockImplementationOnce( async ( _page, _baseline, _skip, _viewports, options ) => {
			options!.components!.push( outcome( '#first', 'captured' ) as never, outcome( '#second', 'partial' ) as never );
			return new Promise( () => {} );
		} );
		const page = { close: async () => {} } as unknown as Page;
		const context = {
			page, url: 'https://example.test/', viewport: { id: 'mobile', width: 402, height: 681 }, entry: {}, componentBaseline: {},
			state: createPostBaselineState(), promote: vi.fn(),
		} as unknown as Parameters< typeof retainPartialPostBaseline >[ 0 ];
		const budget = createPhaseBudget( page, 500, () => {} );
		await runSteps( postBaselineSteps.filter( step => step.id === 'components' ), context, { budget, rendererCrashed: () => false } );
		expect( budget.expired() ).toBe( true );
		retainPartialPostBaseline( context );
		expect( context.promote ).toHaveBeenCalledWith( expect.objectContaining( { coverage: 'partial', components: [
			expect.objectContaining( { selector: '#first', status: 'captured' } ), expect.objectContaining( { selector: '#second', status: 'partial' } ),
		] } ) );
	} );

	it.each( [
		[ 'a scroll reset the driver stopped waiting for', 'evaluate timeout after 5000ms', [ menu ] ],
		[ 'not after a scroll reset that failed', 'Execution context was destroyed', [] ],
	] )( 'match shared chrome: %s', async ( _name, message, states ) => {
		const { restoreTopScrollState } = await import( './page-helpers.js' );
		vi.mocked( restoreTopScrollState ).mockRejectedValueOnce( new Error( message ) );
		const context = {
			page: {}, url: 'https://example.test/about', viewport: { id: 'mobile', width: 402, height: 681 }, entry: {},
			sharedChrome: { status: 'captured', durationMs: 0 }, state: createPostBaselineState(),
		} as unknown as Parameters< typeof retainPartialPostBaseline >[ 0 ];
		await runSteps( postBaselineSteps.slice( 0, 1 ), context, { rendererCrashed: () => false } );
		expect( context.state.chrome?.states ).toEqual( states );
	} );
} );
