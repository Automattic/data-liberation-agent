import { captureResized, replaySourceReload, SOURCE_NAVIGATION_LIMITS } from '../source-navigation.js';
import { type ProfileDiagnostic } from './manifest-queue.js';
import type { Page, Route } from 'playwright';
import { orElse } from '../failure-class.js';

const READ_ONLY_METHODS = new Set( [ 'GET', 'HEAD', 'OPTIONS' ] );
const readOnlyProbePages = new WeakMap< Page, { active: number } >();

/** One page-owned handler; baseline and lazy-load requests pass through unchanged. */
export async function installReadOnlyProbeGuard( page: Page, record: ( diagnostic: ProfileDiagnostic ) => void ): Promise< void > {
	if ( ! page.route ) return;
	if ( readOnlyProbePages.has( page ) ) return;
	const state = { active: 0 };
	readOnlyProbePages.set( page, state );
	await page.route( '**/*', async route => {
		const request = route.request();
		if ( ! state.active || READ_ONLY_METHODS.has( request.method() ) ) { await route.fallback(); return; }
		record( { code: 'interaction_request_blocked', reason: `${ request.method() } ${ new URL( request.url() ).pathname } blocked during interaction probing` } );
		await route.fulfill( { status: 204, body: '' } );
	} );
}

/** Scope protection to an interaction drive, including nested probes and failure paths. */
export async function withReadOnlyProbes< T >( page: Page, probe: () => Promise< T > ): Promise< T > {
	const state = readOnlyProbePages.get( page );
	if ( ! state ) return probe();
	state.active++;
	try { return await probe(); }
	finally { state.active--; }
}

/** Set by `observeWindowOpens`: while a handler is present it answers `window.open()` instead of the browser. */
export interface WindowOpenSeam { handler?: ( ...args: unknown[] ) => unknown }

/**
 * Page-side. Install with `addInitScript` before the source runs: some runtimes
 * freeze `window.open` while they start, after which no probe can replace it.
 */
export function observeWindowOpens(): void {
	const native = window.open;
	const seam: WindowOpenSeam = {};
	Object.defineProperty( window, '__dlaWindowOpen', { value: seam } );
	window.open = function open( this: unknown, ...args: unknown[] ) {
		return seam.handler ? seam.handler( ...args ) : Reflect.apply( native, window, args );
	} as typeof window.open;
}

/** Suppress popups during general interaction discovery. Scripted-link probing
 * temporarily replaces this stub with a recorder when it owns the click. */
export async function suppressProbeWindows( page: Page ): Promise< () => Promise< void > > {
	const guard = await page.evaluateHandle( () => {
		const seam = ( window as unknown as { __dlaWindowOpen?: WindowOpenSeam } ).__dlaWindowOpen;
		const previous = seam?.handler;
		if ( seam ) seam.handler = () => null;
		const release = () => { if ( seam ) seam.handler = previous; };
		const descriptor = Object.getOwnPropertyDescriptor( window, 'open' );
		try {
			Object.defineProperty( window, 'open', descriptor && ! descriptor.configurable
				? { value: () => null } : { configurable: true, writable: true, value: () => null } );
			return () => {
				release();
				if ( descriptor ) Object.defineProperty( window, 'open', descriptor );
				else Reflect.deleteProperty( window, 'open' );
			};
		} catch { return release; }
	} );
	return async () => {
		await guard.evaluate( restore => restore?.() ).catch( orElse( undefined ) );
		await guard.dispose();
	};
}

/**
 * Drive the page without letting a link leave it. Only a navigation the page's
 * own handlers leave uncancelled is stopped, so a link the page operates as a
 * control still works; same-page fragments are not navigations. Returns whether
 * a link would have left the page.
 */
export async function cancelUnhandledLinks( page: Page, drive: () => Promise< void > ): Promise< boolean > {
	await page.evaluate( () => {
		const global = globalThis as typeof globalThis & { __dlaLinkGuard?: { listener: EventListener; left: boolean } };
		const guard = { left: false, listener: ( event: Event ) => {
			const link = event.composedPath().find( ( node ): node is HTMLAnchorElement => node instanceof HTMLAnchorElement && node.hasAttribute( 'href' ) );
			if ( event.defaultPrevented || ! link || link.href.split( '#' )[ 0 ] === location.href.split( '#' )[ 0 ] ) return;
			event.preventDefault();
			guard.left = true;
		} };
		window.addEventListener( 'click', guard.listener );
		global.__dlaLinkGuard = guard;
	} );
	let left = false;
	try { await drive(); }
	finally {
		// A navigation can have destroyed this document along with its guard.
		left = await page.evaluate( () => {
			const global = globalThis as typeof globalThis & { __dlaLinkGuard?: { listener: EventListener; left: boolean } };
			const guard = global.__dlaLinkGuard;
			if ( guard ) window.removeEventListener( 'click', guard.listener );
			delete global.__dlaLinkGuard;
			return guard?.left ?? true;
		} ).catch( orElse( true ) );
	}
	return left;
}

/**
 * Keep the page on its route while post-baseline probes drive it. A probe can
 * trigger a navigation no click handler can cancel -- a script assigning
 * `location` after a swatch or card is activated -- and a committed navigation
 * replaces the document, taking the capture's in-page evidence with it, so a
 * route whose baseline was already captured would fail. Aborting main-frame
 * document requests leaves the current document in place; every other request
 * falls through to the capture's existing routing.
 *
 * `allowReload` replays a reload the source starts by itself. On a page passed
 * to `trackCaptureResizes`, one that follows capture's own resize is held like
 * any other navigation, without drift.
 */
export async function lockMainFrameNavigation( page: Page, onAttempt?: ( destination: string ) => void | Promise< void >, allowReload = false ): Promise< () => Promise< void > > {
	if ( ! page.route ) return async () => {};
	let reloads = 0;
	const deadline = Date.now() + SOURCE_NAVIGATION_LIMITS.timeoutMs;
	const guard = async ( route: Route ) => {
		const request = route.request();
		// Let the read-only guard record and block unsafe form submissions too.
		if ( readOnlyProbePages.get( page )?.active && ! READ_ONLY_METHODS.has( request.method() ) ) { await route.fallback(); return; }
		if ( request.isNavigationRequest() && request.frame() === page.mainFrame() ) {
			if (allowReload && request.method() === 'GET') {
				const current = new URL(page.url()); current.hash = '';
				if (request.url() === current.href) {
					// A page that reloads itself at a breakpoint answers capture's own
					// resize: its replacement would be the document of another width.
					if ( captureResized( page ) ) { await route.abort( 'aborted' ); return; }
					if ( reloads < SOURCE_NAVIGATION_LIMITS.hops && Date.now() < deadline ) {
						reloads++;
						try { await replaySourceReload(route, current.href, deadline - Date.now()); return; }
						catch { /* A reload changing identity/outcome remains unexplained drift. */ }
					}
				}
			}
			await onAttempt?.( request.url() );
			await route.abort( 'aborted' );
			return;
		}
		await route.fallback();
	};
	await page.route( '**/*', guard );
	return async () => {
		await page.unroute( '**/*', guard ).catch( orElse( undefined ) );
	};
}

