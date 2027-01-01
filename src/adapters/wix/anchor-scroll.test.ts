import { afterEach, expect, it, vi } from 'vitest';
import { waitForWixAnchorScroll } from './capture.js';

afterEach( () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
} );

it.each( [ 1500, 750 ] )( 'ends a stable no-movement wait at %ims rather than the full scroll bound', async ( noMoveMs ) => {
	vi.useFakeTimers( { toFake: [ 'setTimeout', 'performance' ] } );
	vi.stubGlobal( 'scrollY', 0 );
	vi.stubGlobal( 'document', { documentElement: { scrollHeight: 2400 } } );
	const settled = vi.fn();
	const result = waitForWixAnchorScroll( { initialScroll: 0, maxWait: 3000, noMoveMs } ).then( settled );
	await vi.advanceTimersByTimeAsync( noMoveMs - 1 );
	expect( settled ).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync( 1 );
	await result;
	expect( settled ).toHaveBeenCalledWith( false );
} );

it( 'keeps the full bound when document height changes without movement', async () => {
	vi.useFakeTimers( { toFake: [ 'setTimeout', 'performance' ] } );
	vi.stubGlobal( 'scrollY', 0 );
	const root = { scrollHeight: 2400 };
	vi.stubGlobal( 'document', { documentElement: root } );
	const settled = vi.fn();
	const result = waitForWixAnchorScroll( { initialScroll: 0, maxWait: 3000, noMoveMs: 1500 } ).then( settled );
	await vi.advanceTimersByTimeAsync( 500 );
	root.scrollHeight = 3000;
	await vi.advanceTimersByTimeAsync( 2499 );
	expect( settled ).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync( 1 );
	await result;
	expect( settled ).toHaveBeenCalledWith( false );
} );

it( 'keeps observing a delayed landing until its position is stable', async () => {
	vi.useFakeTimers( { toFake: [ 'setTimeout', 'performance' ] } );
	vi.stubGlobal( 'scrollY', 0 );
	vi.stubGlobal( 'document', { documentElement: { scrollHeight: 2400 } } );
	const settled = vi.fn();
	const result = waitForWixAnchorScroll( { initialScroll: 0, maxWait: 3000, noMoveMs: 1500 } ).then( settled );
	await vi.advanceTimersByTimeAsync( 1000 );
	vi.stubGlobal( 'scrollY', 1000 );
	await vi.advanceTimersByTimeAsync( 200 );
	expect( settled ).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync( 50 );
	await result;
	expect( settled ).toHaveBeenCalledWith( true );
} );

it.each( [ [ 4_000, 4_200 ], [ 60_000, 9_000 ] ] )( 'waits for a scroll of %i ms to come to rest, for at most three times the bound', async ( duration, ends ) => {
	vi.useFakeTimers( { toFake: [ 'setTimeout', 'performance' ] } );
	vi.stubGlobal( 'scrollY', 0 );
	vi.stubGlobal( 'document', { documentElement: { scrollHeight: 90_000 } } );
	const settled = vi.fn();
	const result = waitForWixAnchorScroll( { initialScroll: 0, maxWait: 3000, noMoveMs: 1500 } ).then( settled );
	for ( let elapsed = 0; elapsed < ends; elapsed += 50 ) {
		expect( settled ).not.toHaveBeenCalled();
		vi.stubGlobal( 'scrollY', Math.min( elapsed + 50, duration ) );
		await vi.advanceTimersByTimeAsync( 50 );
	}
	await result;
	expect( settled ).toHaveBeenCalledWith( true );
} );

it( 'does not take a pause without drawn frames for the end of a scroll', async () => {
	vi.useFakeTimers( { toFake: [ 'setTimeout', 'performance' ] } );
	vi.stubGlobal( 'scrollY', 0 );
	vi.stubGlobal( 'document', { documentElement: { scrollHeight: 9_000 } } );
	let frame: ( () => void ) | undefined;
	vi.stubGlobal( 'requestAnimationFrame', ( callback: () => void ) => { frame = callback; return 1; } );
	const draw = ( position: number ) => { vi.stubGlobal( 'scrollY', position ); const callback = frame; frame = undefined; callback?.(); };
	const settled = vi.fn();
	const result = waitForWixAnchorScroll( { initialScroll: 0, maxWait: 3000, noMoveMs: 1500 } ).then( settled );
	draw( 600 );
	await vi.advanceTimersByTimeAsync( 900 );
	expect( settled ).not.toHaveBeenCalled();
	draw( 3299 );
	for ( let sample = 0; sample < 5; sample++ ) {
		expect( settled ).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync( 50 );
		draw( 3299 );
	}
	await vi.advanceTimersByTimeAsync( 50 );
	await result;
	expect( settled ).toHaveBeenCalledWith( true );
} );
