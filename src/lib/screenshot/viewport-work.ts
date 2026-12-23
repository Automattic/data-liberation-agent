/**
 * Records the delayed work a viewport change scheduled, so readiness can end
 * on evidence instead of a fixed window.
 *
 * The caller arms the tracker immediately before it changes the viewport
 * (resizes or scrolls) and releases it once the rendering update that
 * dispatched the resulting events, with the media-query, ResizeObserver and
 * animation-frame callbacks it runs, has finished. A starved renderer can
 * deliver that update late: `release` stops waiting for it, but the update
 * itself stays pending, and what it schedules is still attributed. Every
 * timeout scheduled in between is pending viewport work: a debounced resize handler is a timeout
 * set from a resize listener. A pending timeout's own callback may schedule
 * further timeouts (a debounce rescheduling its trailing call), which stay
 * pending for a bounded number of generations so a poller caught in the
 * window cannot hold readiness for long. Long timeouts are not readiness work.
 * Arming from outside the dispatch keeps listener registration order
 * irrelevant: no listener is added to the page.
 *
 * Install with `addInitScript` before the source runs, so sources that keep
 * their own reference to `setTimeout` are observed too. Read it through
 * `window[Symbol.for(VIEWPORT_WORK_KEY)]`. The function is self-contained and
 * idempotent, so a page without the init script can install it late; it then
 * observes timeouts scheduled through the global `setTimeout` only.
 */
export const VIEWPORT_WORK_KEY = 'data-liberation.viewport-work';

export interface ViewportWork {
	/** Timeouts scheduled from now until `release` are viewport work. */
	arm(): void;
	/** Stop attributing timeouts once the next rendering update has finished; waits a bounded time for it. */
	release(): Promise< void >;
	/** Viewport-work timeouts that have neither run nor been cleared, and a released rendering update still to come. */
	pending(): number;
	/** Sleep without being counted as viewport work. */
	sleep( ms: number ): Promise< void >;
	/**
	 * Wait, at most `maxMs`, for the short timeouts the document scheduled
	 * outside viewport work (load work such as a loader hiding itself) and the
	 * ones they schedule in turn. Resolves whether they all ran.
	 */
	settleDocumentWork( maxMs: number ): Promise< boolean >;
}

export function observeViewportWork(): void {
	const key = Symbol.for( 'data-liberation.viewport-work' );
	if ( key in window ) return;
	// Debounces outlast 250–500 ms. A longer timeout is runtime bookkeeping
	// (a gallery's two-second "load more" guard set from its scroll handler),
	// not resize work; waiting for it costs every sampled width its delay.
	const MAX_DELAY_MS = 1000;
	const MAX_GENERATIONS = 4;
	type Schedule = ( handler: unknown, delay?: number, ...args: unknown[] ) => number;
	type Cancel = ( id?: number ) => void;
	const scope = window as unknown as { setTimeout: Schedule; setInterval: Schedule; clearTimeout: Cancel; clearInterval: Cancel };
	const nativeSet = scope.setTimeout;
	const nativeInterval = scope.setInterval;
	const nativeClear = scope.clearTimeout;
	const nativeClearInterval = scope.clearInterval;
	const pending = new Set< number >();
	const intervals = new Map<number, number>();
	// 0 outside viewport work; otherwise the generation of what is running.
	let generation = 0;
	// Identifies the latest arm, so an update that arrives after the next arm
	// neither ends that arm's attribution nor stands for its own update.
	let armed = 0;
	let undelivered = false;
	// Short timeouts scheduled outside viewport work: the document's own work.
	// Only a settle waits for them, and only for those pending when it began
	// and their descendants, so a poller started later cannot hold it.
	const documentPending = new Set< number >();
	let documentGeneration = 0;
	let settling: Set< number > | null = null;
	let runningSettled = false;
	scope.setTimeout = function ( handler, delay, ...args ) {
		if ( typeof handler !== 'function' || ! ( ( Number( delay ) || 0 ) <= MAX_DELAY_MS ) ) {
			return nativeSet.call( window, handler, delay, ...args );
		}
		if ( generation === 0 ) {
			if ( documentGeneration >= MAX_GENERATIONS ) return nativeSet.call( window, handler, delay, ...args );
			const next = documentGeneration + 1;
			const id: number = nativeSet.call( window, function ( this: unknown, ...callArgs: unknown[] ) {
				documentPending.delete( id );
				const settled = settling?.delete( id ) ?? false;
				const previous = [ documentGeneration, runningSettled ] as const;
				documentGeneration = next;
				runningSettled = settled;
				try {
					return ( handler as ( ...values: unknown[] ) => unknown ).apply( this, callArgs );
				} finally {
					[ documentGeneration, runningSettled ] = previous;
				}
			}, delay, ...args );
			documentPending.add( id );
			if ( runningSettled ) settling?.add( id );
			return id;
		}
		const next = generation >= MAX_GENERATIONS ? 0 : generation + 1;
		const id: number = nativeSet.call( window, function ( this: unknown, ...callArgs: unknown[] ) {
			pending.delete( id );
			const previous = generation;
			generation = next;
			try {
				return ( handler as ( ...values: unknown[] ) => unknown ).apply( this, callArgs );
			} finally {
				generation = previous;
			}
		}, delay, ...args );
		pending.add( id );
		return id;
	};
	// Finite resize-driven stepping uses intervals too. Perpetual intervals
	// remain bounded rather than holding readiness forever.
	scope.setInterval = function ( handler, delay, ...args ) {
		const id = nativeInterval.call( window, handler, delay, ...args );
		if ( generation !== 0 && typeof handler === 'function' && ( Number( delay ) || 0 ) <= MAX_DELAY_MS ) intervals.set( id, performance.now() + 2000 );
		return id;
	};
	scope.clearTimeout = function ( id ) {
		if ( id !== undefined ) { pending.delete( id ); intervals.delete( id ); documentPending.delete( id ); settling?.delete( id ); }
		return nativeClear.call( window, id );
	};
	// Timeout and interval ids share one pool; either clear cancels a timeout.
	scope.clearInterval = function ( id ) {
		if ( id !== undefined ) { pending.delete( id ); intervals.delete( id ); documentPending.delete( id ); settling?.delete( id ); }
		return nativeClearInterval.call( window, id );
	};
	const sleep = ( ms: number ) => new Promise< void >( resolve => { nativeSet.call( window, resolve, ms ); } );
	const work: ViewportWork = {
		arm() {
			armed++;
			undelivered = false;
			if ( generation === 0 ) generation = 1;
		},
		async release() {
			// Resize and scroll events are dispatched before animation-frame
			// callbacks, and ResizeObserver callbacks after them in the same update.
			// The bound covers a page that renders no frames; until one comes, the
			// viewport change may not have reached the page and stays pending.
			const frame = () => new Promise< void >( resolve => requestAnimationFrame( () => resolve() ) );
			const releasing = armed;
			undelivered = true;
			const delivered = frame().then( frame ).then( () => sleep( 0 ) ).then( () => {
				if ( releasing !== armed ) return;
				undelivered = false;
				generation = 0;
			} );
			await Promise.race( [ delivered, sleep( 200 ) ] );
		},
		pending: () => {
			for ( const [ id, deadline ] of intervals ) if ( performance.now() >= deadline ) intervals.delete( id );
			return pending.size + intervals.size + ( undelivered ? 1 : 0 );
		},
		sleep,
		async settleDocumentWork( maxMs ) {
			const waiting = settling = new Set( documentPending );
			const deadline = performance.now() + maxMs;
			while ( waiting.size && performance.now() < deadline ) await sleep( Math.min( 20, deadline - performance.now() ) );
			if ( settling === waiting ) settling = null;
			return waiting.size === 0;
		},
	};
	Object.defineProperty( window, key, { configurable: true, value: work } );
}
