import type { Page, Request } from 'playwright';
import { setTimeout as delay } from 'node:timers/promises';
import { orElse } from '../failure-class.js';

// Installed before navigation, only on supplied-file captures. Nothing is
// canceled or accelerated: the wrappers only account for queued callbacks.
function observePageWork() {
	const browser: Window = window;
	const timeout = browser.setTimeout.bind( browser );
	const interval = browser.setInterval.bind( browser );
	const clearTimeout = browser.clearTimeout.bind( browser );
	const clearInterval = browser.clearInterval.bind( browser );
	const frame = window.requestAnimationFrame.bind( window );
	const cancelFrame = window.cancelAnimationFrame.bind( window );
	const timers = new Set<number>();
	const frames = new Set<number>();
	let activity = 0;

	browser.setTimeout = ( handler, ms, ...args ) => {
		// A string timer must still execute in the global scope, under the
		// browser's normal CSP. Keep it pending rather than wrapping its code.
		const id = typeof handler !== 'function' ? timeout( handler, ms, ...args ) : timeout( ( ...values: unknown[] ) => {
			timers.delete( id );
			activity++;
			handler.apply( window, values );
		}, ms, ...args );
		timers.add( id );
		return id;
	};
	browser.setInterval = ( handler, ms, ...args ) => {
		const id = interval( handler, ms, ...args );
		timers.add( id );
		return id;
	};
	browser.clearTimeout = id => { timers.delete( id ?? 0 ); clearTimeout( id ); };
	browser.clearInterval = id => { timers.delete( id ?? 0 ); clearInterval( id ); };
	window.requestAnimationFrame = callback => {
		const id = frame( time => { frames.delete( id ); activity++; callback.call( window, time ); } );
		frames.add( id );
		return id;
	};
	window.cancelAnimationFrame = id => { frames.delete( id ); cancelFrame( id ); };

	Object.defineProperty( window, '__dlaWaitForQuietFrames', { value: ( limit: number ) => new Promise<boolean>( resolve => {
		let previous: string | undefined;
		let scheduled: number;
		const mutations = new MutationObserver( () => { activity++; } );
		const deadline = timeout( () => { cancelFrame( scheduled ); mutations.disconnect(); resolve( false ); }, limit );
		mutations.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
		const sample = () => {
			const root = document.documentElement;
			const quiet = root && !timers.size && !frames.size && document.fonts.status === 'loaded' &&
				!document.getAnimations().some( animation => animation.pending || animation.playState === 'running' );
			const current = quiet ? [ activity, scrollX, scrollY, innerWidth, innerHeight, root.scrollWidth, root.scrollHeight ].join( ',' ) : undefined;
			if ( current !== undefined && current === previous ) {
				clearTimeout( deadline );
				mutations.disconnect();
				resolve( true );
			} else {
				previous = current;
				scheduled = frame( sample );
			}
		};
		scheduled = frame( sample );
	} ) } );
}

type QuietWindow = Window & { __dlaWaitForQuietFrames?: ( limit: number ) => Promise<boolean> };
const traffic = new WeakMap<Page, { open: Set<Request>; revision: number }>();

export async function observeStaticPageQuiet( page: Page ): Promise<void> {
	await page.addInitScript( observePageWork );
	const state = { open: new Set<Request>(), revision: 0 };
	traffic.set( page, state );
	page.on( 'request', request => { state.open.add( request ); state.revision++; } );
	const finish = ( request: Request ) => { if ( state.open.delete( request ) ) state.revision++; };
	page.on( 'requestfinished', finish );
	page.on( 'requestfailed', finish );
}

/** Undefined means this page is not opted in; callers should use their legacy wait. */
export async function waitForStaticPageQuiet( page: Page, limit: number ): Promise<'quiet' | 'deadline' | undefined> {
	const state = traffic.get( page );
	if ( !state ) return undefined;
	const end = performance.now() + limit;
	// Each frame (including child documents) needs its own quiet proof. Any
	// request starting or finishing during that proof invalidates the sample.
	const sample = async () => {
		while ( performance.now() < end ) {
			if ( state.open.size ) {
				await delay( Math.min( 25, Math.max( 0, end - performance.now() ) ) );
				continue;
			}
			const revision = state.revision;
			const frames = page.frames();
			const quiet = await Promise.all( frames.map( frame => frame.evaluate( ms =>
				( window as QuietWindow ).__dlaWaitForQuietFrames?.( ms ) ?? false, Math.max( 0, end - performance.now() ) ).catch( orElse( false ) ) ) );
			const currentFrames = page.frames();
			if ( quiet.every( Boolean ) && state.revision === revision && frames.length === currentFrames.length && frames.every( frame => currentFrames.includes( frame ) ) ) return 'quiet' as const;
			await delay( Math.min( 25, Math.max( 0, end - performance.now() ) ) );
		}
	};
	const controller = new AbortController();
	try {
		return await Promise.race( [ sample(), delay( limit, undefined, { signal: controller.signal } ) ] ) ?? 'deadline';
	} finally {
		controller.abort();
	}
}
