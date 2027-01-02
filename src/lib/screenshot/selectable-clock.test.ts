import type { Page } from 'playwright';
import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
import { captureSelectableSetStates } from './selectable-set-capture.js';

it.each( [ 'running', 'fixed' ] )( 'captures a shared-region picker with a %s page date', async clock => {
	vi.useFakeTimers( { toFake: [ 'Date', 'setTimeout', 'clearTimeout', 'performance' ] } );
	const dom = new JSDOM( `<!doctype html><main><section>
		<div id="categories"><button id="bread" aria-pressed="true">Bread</button><button id="cakes" aria-pressed="false">Cakes</button></div>
		<div id="results">Fresh rolls</div>
	</section></main>`, { url: 'https://example-bakery.test/', runScripts: 'outside-only' } );
	try {
		const win = dom.window;
		// Supply the parts of a browser that the DOM emulator does not have:
		// rendered boxes and an advancing clock under test control.
		Object.defineProperty( win.performance, 'now', { value: () => performance.now() } );
		win.Date.now = clock === 'fixed' ? () => 1_800_000_000_000 : () => Date.now();
		win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect( 0, 0, 100, 20 );
		win.HTMLElement.prototype.scrollIntoView = () => {};
		win.setTimeout = ( ( ...args: Parameters<typeof setTimeout> ) => setTimeout( ...args ) ) as unknown as typeof win.setTimeout;
		win.eval( `for (const button of document.querySelectorAll('button')) button.onclick = () => {
			for (const peer of document.querySelectorAll('button')) peer.setAttribute('aria-pressed', String(peer === button));
			document.querySelector('#results').textContent = button.id === 'bread' ? 'Fresh rolls' : 'Chocolate cake with candied orange and hazelnut praline';
		};` );
		// Execute the real serialized page collectors in the DOM's own realm.
		function run( code: string | Function, ...args: unknown[] ) {
			if ( typeof code === 'string' ) return win.eval( code );
			const collector = win.eval( `(${ code.toString() })` ) as ( ...args: unknown[] ) => unknown;
			return collector( ...args );
		}
		function handle( value: unknown ) {
			return {
				evaluate: async ( code: Function, arg: unknown ) => run( code, value, arg ),
				evaluateHandle: async ( code: Function, arg: unknown ) => handle( run( code, value, arg ) ),
				dispose: async () => {},
			};
		}
		const page = {
			context: () => ( { addInitScript: async () => {} } ),
			exposeBinding: async () => {},
			evaluate: async ( code: string ) => run( code ),
			evaluateHandle: async ( code: Function, arg: unknown ) => handle( run( code, arg ) ),
		} as unknown as Page;
		const capture = captureSelectableSetStates( page, { settleMs: 25, maxDriveMs: 4_000 } );
		let states: Awaited<typeof capture> | undefined;
		void capture.then( result => { states = result; } );
		await vi.advanceTimersByTimeAsync( 5_000 );
		expect( states?.filter( state => state.status === 'captured' ).map( state => state.trigger.id ) ).toEqual( [ 'bread', 'cakes' ] );
		expect( win.document.querySelector( '#bread' )?.getAttribute( 'aria-pressed' ) ).toBe( 'true' );
	} finally {
		dom.window.close();
		vi.useRealTimers();
	}
} );
