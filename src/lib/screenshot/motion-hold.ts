import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
/**
 * Holds source motion so a serialized document and a reference screenshot
 * describe one moment (#2007).
 *
 * An autoplaying carousel advances on its own timers. Capture serializes the
 * document that becomes `website/` on one page load; the frozen fidelity
 * reference is taken on another. Without a shared moment the two can show
 * different slides, and parity reports the difference as a pixel region no
 * export change can fix.
 *
 * `observeMotionHold` is installed with `addInitScript` before source scripts.
 * While held, callbacks of timeouts, intervals and animation frames the page
 * registered before the hold do not run: timeouts and frames are deferred until
 * release, interval ticks are skipped. Callbacks the source's own scripts
 * register during the hold (a component re-arming its autoplay interval after a
 * re-render or a mouseleave) are held too: a registration whose outermost call
 * stack frame carries a page script URL is source work. The full, unbounded
 * stack is read; probe evaluations and init scripts have anonymous outermost
 * frames and run normally, even through page-script pass-through wrappers.
 * Its clock is paused, and its state is rewritten in one case only: an autoplaying
 * slider rests on its first slide (`restSliders`). Which slide a load happens to be
 * on is chance, and a full turn can outlast any wait, so both observers rest on the
 * one slide every visitor is shown first. A slider qualifies when it was seen to open
 * on its first slide and has since moved without input; a slider configured to open
 * elsewhere, or led by loop clones, is left alone. The slide on view is known by
 * `aria-hidden`, by a class while the other slides are not displayed, or by how
 * far a carousel was told to scroll; a scrolling one also has to be told so by a
 * repeating timer of the source every time. Taking the hold drains work the source queued just
 * before it (a timer that already posted its render message): message and
 * timer round trips run until one changes no DOM, so the held document is the
 * one that stays held. In-flight CSS transitions are settled before a held
 * document is read or screenshotted, so a slide fading in paints its end state.
 *
 * Capture holds around its baseline serialization and records which text and
 * images are painted in that document. The first profile of a route to reach
 * serialization owns the route's moment; concurrent profiles wait for it and
 * align to it (`RouteMotionEvidence`). Capture also records which tokens
 * reversed visibility while the capture page was alive, on its own: readings
 * are not compared across capture's own probes (wrapper removal, resizes),
 * since a runtime replays its entrances after them (#2462). A late entrance occurring during a slide
 * change is not itself rotation. The reference holds before it reads its document and
 * screenshots; when a rotating token disagrees with capture, it releases and
 * re-holds until the source reaches the captured state or the bound ends. At
 * any width a painted/hidden swap is only a candidate: an unrelated entrance
 * can finish at the same time as a slide disappears. A held width round trip
 * first excludes responsive swaps; unexplained swaps are watched unheld for
 * reversals within a bounded window.
 */
import type { Frame, Page } from 'playwright';
import { orElse } from '../failure-class.js';

export const MOTION_HOLD_KEY = 'data-liberation.motion-hold';
/** Upper bound for a reference cell to wait for the captured rotation state. */
export const MOTION_ALIGN_TIMEOUT_MS = 30_000;
/**
 * A slideshow can take longer than that to come back to one slide. While it
 * keeps bringing up captured slides not seen before, the wait goes on, up to this.
 */
export const MOTION_ALIGN_LIMIT_MS = 120_000;
const MOTION_ALIGN_POLL_MS = 100;
/** In-flight CSS transitions settle within this bound before tokens are read. */
const TRANSITION_SETTLE_MS = 1_000;

export interface SourceMotion {
	/** Painted text/image tokens of the serialized capture document. */
	painted: string[];
	/** Tokens observed rotating (one appeared while another disappeared) on the capture page. */
	rotating: string[];
	/** Tokens present in the serialized document but not painted (hidden slides). */
	latent?: string[];
	/** Viewport width the capture document was read at. */
	width?: number;
	/** Inline poses of the serialized document. */
	poses?: ScriptedPoses;
	/** Selector paths of the elements a script was moving every frame when it was serialized. */
	moving?: string[];
	/** Addresses of the images in the serialized document. */
	stills?: string[];
}

/** What capture reads from the held document it serializes. */
export type SerializedMotion = PaintReading & Required<Pick<SourceMotion, 'poses' | 'moving' | 'stills'>>;

/** Inline `transform` and `opacity` by selector path. */
export type ScriptedPoses = Record<string, { transform: string; opacity: string }>;

/** One reading of a page: what paints, what is present but hidden, at which width. */
export interface PaintReading {
	painted: string[];
	latent: string[];
	width: number;
}

export function observeMotionHold(): void {
	const named = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	named.__name ??= fn => fn;
	const key = Symbol.for( 'data-liberation.motion-hold' );
	if ( key in window ) return;
	type Schedule = ( handler: unknown, delay?: number, ...args: unknown[] ) => number;
	type Cancel = ( id?: number ) => void;
	type Frame = ( callback: FrameRequestCallback ) => number;
	const scope = window as unknown as { setTimeout: Schedule; setInterval: Schedule; clearTimeout: Cancel; clearInterval: Cancel; requestAnimationFrame: Frame; cancelAnimationFrame: Cancel };
	const nativeSet = scope.setTimeout;
	const nativeInterval = scope.setInterval;
	const nativeClear = scope.clearTimeout;
	const nativeClearInterval = scope.clearInterval;
	const nativeFrame = scope.requestAnimationFrame;
	const nativeCancelFrame = scope.cancelAnimationFrame;
	const NativeError = Error;
	const NativeChannel = MessageChannel;
	const NativeObserver = MutationObserver;
	let sequence = 0;
	// 0 while running; otherwise callbacks registered before this sequence are held.
	let heldFrom = 0;
	const held = ( registered: number ) => heldFrom !== 0 && registered < heldFrom;
	// Only the outermost frame identifies the caller: page-script wrappers may
	// sit between our wrapper and an anonymous DevTools evaluation or init script.
	const sourceFrame = /^\s*at .*\b(?:https?|file):\/\//;
	const fromSource = ( anywhere = false ): boolean => {
		const previousLimit = NativeError.stackTraceLimit;
		try {
			NativeError.stackTraceLimit = Infinity;
			const stack: unknown = new NativeError().stack;
			if ( typeof stack !== 'string' ) return false;
			const lines = stack.trimEnd().split( '\n' );
			return anywhere ? lines.some( line => sourceFrame.test( line ) ) : sourceFrame.test( lines.at( -1 ) ?? '' );
		} catch { return false; }
		finally { NativeError.stackTraceLimit = previousLimit; }
	};
	// A source registration during a hold is stamped as pre-existing, so it is held.
	const stamp = () => heldFrom !== 0 && fromSource() ? 0 : ++sequence;
	const timeouts = new Map<number, () => void>();
	const frames = new Map<number, FrameRequestCallback>();
	// The source's timers of a second or more: when one last ran, and when it was last
	// set to run again. A slider that plays by itself moves by one that repeats: an
	// interval, or timeouts of one delay that follow each other.
	type SlowTimer = { ran: number; set: number };
	const slowTimeouts = new Map<number, SlowTimer>();
	const intervals = new Set<number>();
	// Set from a source callback, the outermost frame is this file's own wrapper.
	const slow = ( delay: unknown ) => Number( delay ) >= 1_000 && fromSource( true );
	// The slow timer whose callback is running, also in the frames and timeouts it sets.
	let running: SlowTimer | undefined;
	const runFor = <T>( timer: SlowTimer | undefined, run: () => T ): T => {
		const outer = running;
		running = timer;
		try { return run(); } finally { running = outer; }
	};
	scope.setTimeout = function ( handler, delay, ...args ) {
		if ( typeof handler !== 'function' ) return nativeSet.call( window, handler, delay, ...args );
		const registered = stamp();
		const timer = slow( delay ) ? slowTimeouts.get( Number( delay ) ) ?? { ran: -Infinity, set: 0 } : undefined;
		if ( timer ) {
			slowTimeouts.set( Number( delay ), timer );
			timer.set = performance.now();
		}
		const cause = timer ?? running;
		const run = () => {
			if ( timer ) timer.ran = performance.now();
			return runFor( cause, () => ( handler as ( ...values: unknown[] ) => unknown ).apply( window, args ) );
		};
		const id: number = nativeSet.call( window, () => {
			if ( held( registered ) ) { timeouts.set( id, run ); return; }
			run();
		}, delay );
		return id;
	};
	scope.setInterval = function ( handler, delay, ...args ) {
		if ( typeof handler !== 'function' ) return nativeInterval.call( window, handler, delay, ...args );
		const registered = stamp();
		const timer = slow( delay ) ? { ran: -Infinity, set: 0 } : undefined;
		const id: number = nativeInterval.call( window, () => {
			if ( held( registered ) ) return;
			if ( timer ) timer.ran = performance.now();
			try { runFor( timer, () => ( handler as ( ...values: unknown[] ) => unknown ).apply( window, args ) ); }
			finally { if ( timer && intervals.has( id ) ) timer.set = performance.now(); }
		}, delay );
		if ( timer ) intervals.add( id );
		return id;
	};
	// Timeout and interval ids share one pool; either clear cancels a deferred timeout.
	scope.clearTimeout = function ( id ) {
		if ( id !== undefined ) { timeouts.delete( id ); intervals.delete( id ); }
		return nativeClear.call( window, id );
	};
	scope.clearInterval = function ( id ) {
		if ( id !== undefined ) { timeouts.delete( id ); intervals.delete( id ); }
		return nativeClearInterval.call( window, id );
	};
	if ( typeof nativeFrame === 'function' ) {
		scope.requestAnimationFrame = function ( callback ) {
			if ( typeof callback !== 'function' ) return nativeFrame.call( window, callback );
			const registered = stamp();
			const cause = running;
			const run = ( time: number ) => runFor( cause, () => callback( time ) );
			const id: number = nativeFrame.call( window, time => {
				if ( held( registered ) ) { frames.set( id, run ); return; }
				run( time );
			} );
			return id;
		};
		scope.cancelAnimationFrame = function ( id ) {
			if ( id !== undefined ) frames.delete( id );
			return nativeCancelFrame.call( window, id );
		};
	}
	// Slide lists seen with their first slide on view and others hidden.
	const openedOnFirst = new WeakSet<Element>();
	// A slider can keep its status announcer among its slides.
	const slidesIn = ( list: Element ) => [ ...list.children ].filter( child => ! child.hasAttribute( 'aria-live' ) );
	const hiddenSlide = ( slide: Element | undefined ) => slide?.getAttribute( 'aria-hidden' ) === 'true';
	new NativeObserver( records => {
		const before = new Map<Node, string | null>();
		for ( const record of records ) if ( ! before.has( record.target ) ) before.set( record.target, record.oldValue );
		for ( const list of new Set( [ ...before.keys() ].map( slide => slide.parentElement ) ) ) {
			if ( ! list || openedOnFirst.has( list ) ) continue;
			const slides = slidesIn( list );
			const opened = ( hidden: boolean[] ) => ! hidden[ 0 ] && hidden.includes( true );
			if ( opened( slides.map( slide => before.has( slide ) ? before.get( slide ) === 'true' : hiddenSlide( slide ) ) ) || opened( slides.map( hiddenSlide ) ) ) openedOnFirst.add( list );
		}
	} ).observe( document, { subtree: true, attributes: true, attributeFilter: [ 'aria-hidden' ], attributeOldValue: true } );
	const STATE_ATTRIBUTES = [ 'aria-hidden', 'aria-selected', 'aria-current', 'aria-pressed', 'tabindex' ];
	const STATE_CLASS = /(?:^|[-_])(?:active|current|selected)$/;
	const marked = ( classes: string ) => classes.split( /\s+/ ).some( name => STATE_CLASS.test( name ) );
	const only = ( marks: boolean[], at: number ) => marks[ at ] === true && marks.filter( Boolean ).length === 1;
	// Lists that mark one member with a class, by whether they advance by themselves:
	// decided by their first change. A script choosing a tab does so as the page
	// loads, or jumps; a slider shows its first slide, then the one after it.
	const advancing = new Map<Element, boolean>();
	let loadedAt = Infinity;
	window.addEventListener( 'load', () => { loadedAt = performance.now(); }, { once: true } );
	new NativeObserver( records => {
		const before = new Map<Element, string>();
		for ( const { target, oldValue } of records ) if ( target instanceof HTMLElement && ! before.has( target ) && ( marked( oldValue ?? '' ) || marked( target.className ) ) ) before.set( target, oldValue ?? '' );
		for ( const list of new Set( [ ...before.keys() ].map( member => member.parentElement ) ) ) {
			if ( ! list || advancing.has( list ) ) continue;
			const members = slidesIn( list );
			const was = members.map( member => marked( before.get( member ) ?? member.className ) );
			const is = members.map( member => marked( member.className ) );
			if ( was.filter( Boolean ).length !== 1 || is.filter( Boolean ).length !== 1 || was.indexOf( true ) === is.indexOf( true ) ) continue;
			advancing.set( list, only( was, 0 ) && only( is, 1 ) && performance.now() - loadedAt >= 1_000 );
		}
	} ).observe( document, { subtree: true, attributes: true, attributeFilter: [ 'class' ], attributeOldValue: true } );
	// Carousels whose slides the source scrolls, with the slide it asked for last and the
	// slow timer that asked for each step. Read as the source asks, not from the scroll
	// events: how late those come depends on how busy the machine is.
	const scrolling = new Map<Element, { at: number; stepsFromFirst: boolean; steps: ( SlowTimer | undefined )[] }>();
	const underWay = new Set<Element>();
	const scrolledSlides = ( scroller: Element ) => {
		let list = scroller;
		while ( list.childElementCount === 1 ) list = list.children[ 0 ];
		return { list, slides: slidesIn( list ) };
	};
	const noteStep = ( scroller: Element, at: number ) => {
		const track = scrolling.get( scroller ) ?? { at: 0, stepsFromFirst: scroller.scrollLeft === 0, steps: [] };
		if ( at === track.at ) return;
		// It opens on its first slide and goes to the next one, or back to the first.
		track.stepsFromFirst &&= at === track.at + 1 || at === 0;
		track.steps.push( running );
		track.at = at;
		scrolling.set( scroller, track );
		underWay.add( scroller );
	};
	const inCarousel = ( element: unknown ): element is Element => element instanceof Element && !! element.closest( '[aria-roledescription="carousel"]' ) && fromSource( true );
	const noteScroll = ( scroller: unknown, left: unknown ) => {
		if ( ! Number.isFinite( Number( left ?? NaN ) ) || ! inCarousel( scroller ) ) return;
		const { slides } = scrolledSlides( scroller );
		const first = slides[ 0 ]?.getBoundingClientRect().left ?? 0;
		const slideAt = ( offset: number ) => slides.findIndex( slide => Math.abs( slide.getBoundingClientRect().left - first - offset ) <= 2 );
		const limit = scroller.scrollWidth - scroller.clientWidth;
		const at = slideAt( Number( left ) );
		noteStep( scroller, at < 0 ? slideAt( Math.max( -limit, Math.min( limit, Number( left ) ) ) ) : at );
	};
	const noteReveal = ( element: unknown ) => {
		if ( ! inCarousel( element ) ) return;
		for ( let scroller = element.parentElement; scroller?.closest( '[aria-roledescription="carousel"]' ); scroller = scroller.parentElement ) {
			if ( scroller.scrollWidth <= scroller.clientWidth || getComputedStyle( scroller ).overflowX === 'visible' ) continue;
			noteStep( scroller, scrolledSlides( scroller ).slides.findIndex( slide => slide.contains( element ) ) );
			return;
		}
	};
	const elements = Element.prototype as unknown as Record<string, ( ...args: unknown[] ) => unknown>;
	const nativeScrollTo = Element.prototype.scrollTo as ( this: Element, options: ScrollToOptions ) => void;
	const observeCall = ( name: string, note: ( element: unknown, args: unknown[] ) => void ) => {
		const native = elements[ name ];
		if ( typeof native !== 'function' ) return;
		elements[ name ] = function ( this: unknown, ...args ) {
			try { note( this, args ); } catch { /* the source scrolls all the same */ }
			return native.apply( this, args );
		};
	};
	const leftOf = ( [ target ]: unknown[] ) => target !== null && typeof target === 'object' ? ( target as ScrollToOptions ).left : target;
	for ( const name of [ 'scrollTo', 'scroll' ] ) observeCall( name, ( element, args ) => noteScroll( element, leftOf( args ) ) );
	observeCall( 'scrollBy', ( element, args ) => noteScroll( element, ( element as Element ).scrollLeft + Number( leftOf( args ) ?? 0 ) ) );
	observeCall( 'scrollIntoView', noteReveal );
	const scrollLeft = Object.getOwnPropertyDescriptor( Element.prototype, 'scrollLeft' );
	if ( scrollLeft?.set ) Object.defineProperty( Element.prototype, 'scrollLeft', { ...scrollLeft, set( this: Element, left: unknown ) {
		try { noteScroll( this, left ); } catch { /* the source scrolls all the same */ }
		scrollLeft.set!.call( this, left );
	} } );
	window.addEventListener( 'scrollend', event => { underWay.delete( event.target as Element ); }, { capture: true, passive: true } );
	/** A slide change that is not undone ends before the page is read. */
	const scrollsSettled = async () => {
		for ( let waited = 0; underWay.size && waited < 5_000; waited += 50 ) await new Promise( resolve => nativeSet.call( window, resolve, 50 ) );
		underWay.clear();
	};
	const restScrolledSliders = () => {
		for ( const [ scroller, { at, stepsFromFirst, steps } ] of scrolling ) {
			// A script that puts the slider on a slide, however late, does so once: its
			// timer does not repeat, or it is not a timer at all.
			const plays = steps.length > 0 && steps.every( timer => timer && timer.set >= timer.ran );
			if ( ! stepsFromFirst || ! plays || ! scroller.isConnected ) continue;
			// This also ends a slide change under way.
			nativeScrollTo.call( scroller, { left: 0, behavior: 'instant' } );
			underWay.delete( scroller );
			const { list, slides } = scrolledSlides( scroller );
			if ( at > 0 ) rotatePager( list, slides.length, at );
		}
	};
	/** Give every member the state of the one `by` places after it. */
	const rotateState = ( members: Element[], by: number ) => {
		const states = members.map( member => ( {
			attributes: STATE_ATTRIBUTES.map( name => member.getAttribute( name ) ),
			classes: [ ...member.classList ].filter( name => STATE_CLASS.test( name ) ),
			inner: [ ...member.querySelectorAll( '*' ) ],
		} ) );
		const innerHidden = states.map( state => state.inner.length > 0 && state.inner.every( hiddenSlide ) );
		members.forEach( ( member, index ) => {
			const from = ( index + by ) % members.length;
			STATE_ATTRIBUTES.forEach( ( name, at ) => {
				const value = states[ from ].attributes[ at ];
				if ( value === null ) member.removeAttribute( name ); else member.setAttribute( name, value );
			} );
			if ( states[ index ].classes.length || states[ from ].classes.length ) {
				member.classList.remove( ...states[ index ].classes );
				member.classList.add( ...states[ from ].classes );
			}
			// Some sliders also hide everything inside a slide that is off view.
			if ( innerHidden[ index ] && ! innerHidden[ from ] ) for ( const node of states[ index ].inner ) node.removeAttribute( 'aria-hidden' );
			if ( ! innerHidden[ index ] && innerHidden[ from ] ) for ( const node of states[ index ].inner ) node.setAttribute( 'aria-hidden', 'true' );
		} );
	};
	/** A pager has one member per slide and marks the slide on view. */
	const rotatePager = ( list: Element, count: number, at: number ) => {
		const root = list.closest( '[role="region"],[aria-roledescription="carousel"]' ) ?? list.parentElement;
		for ( const pager of root?.querySelectorAll( '*' ) ?? [] ) {
			if ( pager.childElementCount !== count || list.contains( pager ) ) continue;
			const marks = [ ...pager.children ].map( member => marked( member.className.toString() ) || [ 'aria-selected', 'aria-current', 'aria-pressed' ].some( name => ! [ null, 'false' ].includes( member.getAttribute( name ) ) ) );
			if ( only( marks, at ) ) rotateState( [ ...pager.children ], at );
		}
	};
	/** A slider that shows the marked slide and takes the others out of the layout. */
	const restMarkedSliders = () => {
		for ( const [ list, advances ] of advancing ) {
			if ( ! advances || ! list.isConnected ) continue;
			const slides = slidesIn( list );
			const at = slides.findIndex( slide => marked( slide.className.toString() ) );
			const shown = () => slides.map( slide => getComputedStyle( slide ).display !== 'none' );
			if ( at < 1 || ! only( shown(), at ) ) continue;
			rotateState( slides, at );
			if ( only( shown(), 0 ) ) rotatePager( list, slides.length, at );
			else rotateState( slides, slides.length - at );
		}
	};
	/** A slide change under way ends by itself, through its own transition events. */
	const slidesSettled = () => {
		const moving = document.getAnimations().filter( animation => animation instanceof CSSTransition && animation.effect instanceof KeyframeEffect && advancing.get( animation.effect.target?.parentElement as Element ) === true );
		return Promise.race( [ Promise.allSettled( moving.map( animation => animation.finished ) ).then( () => new Promise( resolve => nativeSet.call( window, resolve, moving.length ? 50 : 0 ) ) ), new Promise( resolve => nativeSet.call( window, resolve, 1_000 ) ) ] );
	};
	const restSliders = () => {
		const OFFSET = /^(translate(?:X|3d)?\(\s*)-\d+(?:\.\d+)?(px|%)/i;
		for ( const list of new Set( Array.from( document.querySelectorAll( '[aria-hidden="true"]' ), slide => slide.parentElement ) ) ) {
			if ( ! list || ! openedOnFirst.has( list ) ) continue;
			const slides = slidesIn( list ).filter( slide => slide instanceof HTMLElement );
			const at = slides.findIndex( slide => ! hiddenSlide( slide ) );
			if ( at < 1 ) continue;
			// The offset is on the list, or repeated on every slide.
			const movers = list instanceof HTMLElement && OFFSET.test( list.style.transform ) ? [ list ]
				: slides.every( slide => OFFSET.test( slide.style.transform ) && slide.style.transform === slides[ 0 ].style.transform ) ? slides : [];
			if ( ! movers.length ) continue;
			const saved = movers.map( mover => ( { transform: mover.style.transform, inline: mover.getAttribute( 'style' )! } ) );
			// Without transitions, a slide still moving is measured where it is going.
			for ( const mover of movers ) mover.style.setProperty( 'transition', 'none', 'important' );
			const place = slides[ at ].getBoundingClientRect().left;
			for ( const mover of movers ) mover.style.transform = mover.style.transform.replace( OFFSET, '$10$2' );
			// The first slide must take exactly the place of the slide on view.
			const rests = Math.abs( slides[ 0 ].getBoundingClientRect().left - place ) <= 2;
			if ( ! rests ) movers.forEach( ( mover, index ) => { mover.style.transform = saved[ index ].transform; } );
			// Lay out at the final offset before transitions return, so nothing animates.
			list.getBoundingClientRect();
			movers.forEach( ( mover, index ) => {
				const { transform } = mover.style;
				mover.setAttribute( 'style', saved[ index ].inline );
				mover.style.transform = transform;
			} );
			if ( ! rests ) continue;
			rotateState( slides, at );
			rotatePager( list, slides.length, at );
		}
	};
	Object.defineProperty( window, key, { configurable: true, value: {
		hold(): Promise<boolean> {
			if ( heldFrom === 0 ) heldFrom = ++sequence;
			// A timer that fired just before the hold may already have queued the
			// render it schedules (a framework posts a message, then commits). Let
			// queued work run before anything reads the held document: one message
			// and one timer round trip at a time, until one changes nothing (bounded).
			return new Promise( resolve => {
				let changed = false;
				const observer = new NativeObserver( () => { changed = true; } );
				observer.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
				const channel = new NativeChannel();
				let rounds = 0;
				const done = () => {
					observer.disconnect();
					channel.port1.close();
					nativeClear.call( window, bound );
					try { restSliders(); } catch { /* the slide on view stays */ }
					slidesSettled().then( restMarkedSliders ).then( restScrolledSliders ).then( scrollsSettled ).then( () => resolve( true ), () => resolve( true ) );
				};
				const bound: number = nativeSet.call( window, done, 500 );
				channel.port1.onmessage = () => nativeSet.call( window, () => {
					if ( observer.takeRecords().length ) changed = true;
					if ( changed && ++rounds < 20 ) { changed = false; channel.port2.postMessage( 0 ); return; }
					done();
				}, 0 );
				channel.port2.postMessage( 0 );
			} );
		},
		release(): void {
			if ( heldFrom === 0 ) return;
			heldFrom = 0;
			// One task or frame per deferred callback, so a throwing callback cannot
			// starve the others; a clear issued before it runs still cancels it.
			for ( const [ id, run ] of [ ...timeouts ] ) nativeSet.call( window, () => {
				if ( timeouts.get( id ) !== run ) return;
				timeouts.delete( id );
				run();
			}, 0 );
			for ( const [ id, callback ] of [ ...frames ] ) nativeFrame.call( window, time => {
				if ( frames.get( id ) !== callback ) return;
				frames.delete( id );
				callback( time );
			} );
		},
	} } );
}

type MotionHold = { hold(): Promise<boolean>; release(): void };

/** Pause the source's own timers. False when the page has no hold installed. */
export async function holdSourceMotion( page: Page | Frame ): Promise<boolean> {
	return await page.evaluate( key => ( window as unknown as Record<symbol, MotionHold | undefined> )[ Symbol.for( key ) ]?.hold() ?? false, MOTION_HOLD_KEY ).catch( orElse( false ) ) === true;
}

export async function releaseSourceMotion( page: Page | Frame ): Promise<void> {
	await page.evaluate( key => { ( window as unknown as Record<symbol, MotionHold | undefined> )[ Symbol.for( key ) ]?.release(); }, MOTION_HOLD_KEY ).catch( orElse( undefined ) );
}

/**
 * Let in-flight CSS transitions finish, then complete any still running at the
 * bound. A transition only animates towards styles the document already has, so
 * finishing it never changes the document; it makes the paint match it.
 */
export async function settleTransitions( page: Page | Frame ): Promise<void> {
	const deadline = Date.now() + TRANSITION_SETTLE_MS;
	const running = () => page.evaluate( () => document.getAnimations().some( animation => typeof CSSTransition !== 'undefined' && animation instanceof CSSTransition && animation.playState === 'running' ) ).catch( orElse( false ) );
	while ( await running() === true ) {
		if ( Date.now() >= deadline ) {
			await page.evaluate( () => {
				for ( const animation of document.getAnimations() ) {
					if ( typeof CSSTransition !== 'undefined' && animation instanceof CSSTransition && animation.playState === 'running' ) {
						try { animation.finish(); } catch { /* an unfinishable transition keeps painting as is */ }
					}
				}
			} ).catch( orElse( undefined ) );
			return;
		}
		await new Promise( resolve => setTimeout( resolve, 50 ) );
	}
}

/**
 * Text and image tokens that paint: visible, not fully transparent (on the
 * element or any ancestor), and inside every clipping ancestor. Off-screen
 * content still paints; a slide parked outside its carousel's clip, hidden,
 * `visibility: hidden` or at opacity 0 does not. In-flight CSS transitions are
 * settled first.
 */
export async function readPaintedTokens( page: Page ): Promise<string[]> {
	return ( await readPaintState( page ) ).painted;
}

/** Painted tokens plus the tokens present in the document that do not paint. */
export async function readPaintState( page: Page | Frame ): Promise<PaintReading> {
	await ensurePageHelpers( page );
	await settleTransitions( page );
	const reading: unknown = await page.evaluate( () => {
		type Box = { left: number; top: number; right: number; bottom: number };
		const unbounded: Box = { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity };
		const clips = new Map<Element, Box>();
		const clipOf = ( element: Element | null ): Box => {
			if ( ! element || element === document.documentElement ) return unbounded;
			const known = clips.get( element );
			if ( known ) return known;
			const parent = clipOf( element.parentElement );
			const style = getComputedStyle( element );
			let clip = parent;
			if ( style.overflowX !== 'visible' || style.overflowY !== 'visible' ) {
				const rect = element.getBoundingClientRect();
				clip = { left: Math.max( parent.left, rect.left ), top: Math.max( parent.top, rect.top ), right: Math.min( parent.right, rect.right ), bottom: Math.min( parent.bottom, rect.bottom ) };
			}
			clips.set( element, clip );
			return clip;
		};
		const visible = new Map<Element, boolean>();
		// Opacity is inherited by paint, not by computed style: an opacity-0
		// ancestor hides its whole subtree (checkVisibility already walks them).
		const transparent = ( element: Element | null ): boolean => {
			for ( let current = element; current; current = current.parentElement ) if ( Number.parseFloat( getComputedStyle( current ).opacity ) === 0 ) return true;
			return false;
		};
		const shows = ( element: Element ): boolean => {
			const known = visible.get( element );
			if ( known !== undefined ) return known;
			const result = typeof element.checkVisibility === 'function'
				? element.checkVisibility( { checkOpacity: true, checkVisibilityCSS: true } )
				: window.__dlaPage.visible( element, { geometry: 'client-rects', display: false } ) && ! transparent( element );
			visible.set( element, result );
			return result;
		};
		const paints = ( rect: DOMRect, clip: Box ) => rect.width > 0 && rect.height > 0 &&
			Math.min( rect.right, clip.right ) - Math.max( rect.left, clip.left ) > 0.5 &&
			Math.min( rect.bottom, clip.bottom ) - Math.max( rect.top, clip.top ) > 0.5;
		const tokens = new Set<string>();
		const latent = new Set<string>();
		const width = window.innerWidth;
		if ( ! document.body ) return { painted: [], latent: [], width };
		const walker = document.createTreeWalker( document.body, NodeFilter.SHOW_TEXT );
		const range = document.createRange();
		for ( let node = walker.nextNode(); node && tokens.size < 20_000; node = walker.nextNode() ) {
			const parent = node.parentElement;
			const text = node.textContent?.replace( /\s+/g, ' ' ).trim().slice( 0, 160 );
			if ( ! parent || ! text || parent.closest( 'script,style,noscript,template' ) ) continue;
			const token = `text:${ text }`;
			if ( ! shows( parent ) ) { latent.add( token ); continue; }
			range.selectNodeContents( node );
			( paints( range.getBoundingClientRect(), clipOf( parent ) ) ? tokens : latent ).add( token );
		}
		for ( const image of Array.from( document.images ) ) {
			const source = image.currentSrc || image.getAttribute( 'src' ) || '';
			if ( ! source || source.startsWith( 'data:' ) ) continue;
			const token = `image:${ source.replace( /[?#].*$/, '' ).split( '/' ).pop() }`;
			( shows( image ) && paints( image.getBoundingClientRect(), clipOf( image.parentElement ) ) ? tokens : latent ).add( token );
		}
		return { painted: [ ...tokens ].sort(), latent: [ ...latent ].filter( token => ! tokens.has( token ) ).sort(), width };
	} ).catch( orElse( undefined ) );
	const strings = ( value: unknown ) => Array.isArray( value ) ? value.filter( ( token ): token is string => typeof token === 'string' ) : [];
	const record = reading && typeof reading === 'object' ? reading as Record<string, unknown> : {};
	return { painted: strings( record.painted ), latent: strings( record.latent ), width: typeof record.width === 'number' ? record.width : 0 };
}

/**
 * Track reversals per token, not simultaneous changes in unrelated regions.
 * `interrupt()` marks a change capture caused itself (a probe that detached
 * and restored wrappers, or resized the page): a runtime can replay its
 * entrances in response, so the next reading starts a new run instead of being
 * compared with the one before the probe (#2462).
 */
export class PaintRotation {
	private previous?: Set<string>;
	private readonly appeared = new Set<string>();
	private readonly disappeared = new Set<string>();
	readonly rotating: Set<string>;

	constructor( known: Iterable<string> = [] ) { this.rotating = new Set( known ); }

	/** The page was perturbed by capture, not by the source: do not compare across it. */
	interrupt(): void { this.previous = undefined; }

	observe( painted: readonly string[] ): void {
		const current = new Set( painted );
		if ( this.previous ) {
			for ( const token of current ) if ( ! this.previous.has( token ) ) {
				this.appeared.add( token );
				if ( this.disappeared.has( token ) ) this.rotating.add( token );
			}
			for ( const token of this.previous ) if ( ! current.has( token ) ) {
				this.disappeared.add( token );
				if ( this.appeared.has( token ) ) this.rotating.add( token );
			}
		}
		this.previous = current;
	}
}

/**
 * Tokens that swapped between capture and an observation at the same width:
 * something capture painted is only present hidden now, while something hidden
 * at capture paints now. Static content does not swap at one width; a slide does.
 */
export function capturedSwaps( captured: SourceMotion, observed: PaintReading ): string[] {
	if ( ! captured.width || captured.width !== observed.width ) return [];
	return swaps( captured, observed );
}

/**
 * The same swap observed at a width other than capture's. Responsive content
 * can swap that way too, so it is a candidate: rotation only once the observed
 * page changes those tokens on its own.
 */
export function swapCandidates( captured: SourceMotion, observed: PaintReading ): string[] {
	if ( ! captured.width || ! observed.width || captured.width === observed.width ) return [];
	return swaps( captured, observed );
}

function swaps( captured: SourceMotion, observed: PaintReading ): string[] {
	if ( ! captured.latent ) return [];
	const wasPainted = new Set( captured.painted );
	const wasLatent = new Set( captured.latent );
	const shown = observed.painted.filter( token => wasLatent.has( token ) );
	const hidden = observed.latent.filter( token => wasPainted.has( token ) );
	return shown.length && hidden.length ? [ ...shown, ...hidden ].sort() : [];
}

const MAX_POSES = 500;
const PINNED_POSE_ATTRIBUTE = 'data-lib-pinned-pose';
const PINNED_POSE_SHEET = 'data-liberation.pinned-pose';

/** The inline pose of every element that has one. */
export async function readScriptedPoses( page: Page | Frame ): Promise<ScriptedPoses> {
	await ensurePageHelpers( page );
	return await page.evaluate( max => Object.fromEntries( [ ...document.querySelectorAll<HTMLElement>( '[style*="transform"],[style*="opacity"]' ) ]
		.filter( element => element.style?.transform || element.style?.opacity ).slice( 0, max )
		.map( element => [ window.__dlaPage.selectorPath( element, { tag: 'localName', index: 'child', detachedIndex: 1 } ), { transform: element.style.transform, opacity: element.style.opacity } ] ) ), MAX_POSES ).catch( orElse( {} ) ) ?? {};
}

/** Pose readings that follow the first change, and how many of all of them must differ for motion. */
const MOTION_READINGS = 5;
const MOTION_CHANGES = 3;

/**
 * Elements whose inline pose a script keeps changing. A page that lays out in
 * passes also writes a pose twice, once: that is its layout, and pinning it to
 * the captured pose would put the element where another width has it. So an
 * element seen changing must change again and again. A still page is read twice.
 */
export async function readScriptedMotion( page: Page | Frame ): Promise<string[]> {
	let before = await readScriptedPoses( page );
	if ( ! Object.keys( before ).length ) return [];
	const changes = new Map<string, number>();
	for ( let reading = 1; reading <= MOTION_READINGS; reading++ ) {
		await page.waitForTimeout( 100 );
		// A busy machine paints less often than that: compare across real frames.
		await page.evaluate( () => new Promise<void>( resolve => {
			setTimeout( resolve, 1_000 );
			requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) );
		} ) ).catch( orElse( undefined ) );
		const after = await readScriptedPoses( page );
		for ( const [ path, pose ] of Object.entries( after ) ) {
			if ( before[ path ] && ( before[ path ].transform !== pose.transform || before[ path ].opacity !== pose.opacity ) ) changes.set( path, ( changes.get( path ) ?? 0 ) + 1 );
		}
		before = after;
		// Done once no further reading can change a verdict.
		if ( [ ...changes.values() ].every( count => count >= MOTION_CHANGES || count + MOTION_READINGS - reading < MOTION_CHANGES ) ) break;
	}
	return [ ...changes ].filter( ( [ , count ] ) => count >= MOTION_CHANGES ).map( ( [ path ] ) => path );
}

/**
 * Paint `moving` elements at their captured pose, whatever the source keeps
 * writing to them. A pendulum or marquee is at another point of its path on
 * every load, and waiting cannot bring back a swing that decays. Returns the
 * paths that were pinned: an element without a captured pose is left alone.
 */
export async function pinCapturedPoses( page: Page, poses: ScriptedPoses | undefined, moving: Iterable<string> ): Promise<string[]> {
	const wanted = [ ...new Set( moving ) ].flatMap( path => poses?.[ path ] ? [ { path, ...poses[ path ] } ] : [] );
	if ( ! wanted.length ) return [];
	return await page.evaluate( ( { wanted, attribute, key } ) => {
		const scope = window as unknown as Record<symbol, CSSStyleSheet | undefined>;
		const sheet = scope[ Symbol.for( key ) ] ??= new CSSStyleSheet();
		if ( ! document.adoptedStyleSheets.includes( sheet ) ) document.adoptedStyleSheets = [ ...document.adoptedStyleSheets, sheet ];
		return wanted.flatMap( ( { path, transform, opacity } ) => {
			const element = document.querySelector<HTMLElement>( path );
			if ( ! element ) return [];
			if ( ! element.hasAttribute( attribute ) ) {
				const id = String( sheet.cssRules.length );
				const rule = sheet.cssRules[ sheet.insertRule( `[${ attribute }="${ id }"]{transition:none!important}`, sheet.cssRules.length ) ] as CSSStyleRule;
				if ( transform ) rule.style.setProperty( 'transform', transform, 'important' );
				if ( opacity ) rule.style.setProperty( 'opacity', opacity, 'important' );
				element.setAttribute( attribute, id );
			}
			return [ path ];
		} );
	}, { wanted, attribute: PINNED_POSE_ATTRIBUTE, key: PINNED_POSE_SHEET } );
}

/** On a held page, make the pinned poses the elements' own inline styles and drop the pins. */
export async function applyPinnedPoses( page: Page ): Promise<void> {
	await page.evaluate( ( { attribute, key } ) => {
		const scope = window as unknown as Record<symbol, CSSStyleSheet | undefined>;
		const sheet = scope[ Symbol.for( key ) ];
		if ( ! sheet ) return;
		for ( const element of document.querySelectorAll<HTMLElement>( `[${ attribute }]` ) ) {
			const { style } = sheet.cssRules[ Number( element.getAttribute( attribute ) ) ] as CSSStyleRule;
			if ( style.transform ) element.style.transform = style.transform;
			if ( style.opacity ) element.style.opacity = style.opacity;
			// Rest at the new inline pose before a source transition can animate to it.
			getComputedStyle( element ).transform;
			element.removeAttribute( attribute );
		}
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter( adopted => adopted !== sheet );
		delete scope[ Symbol.for( key ) ];
	}, { attribute: PINNED_POSE_ATTRIBUTE, key: PINNED_POSE_SHEET } );
}

/** Rotating tokens whose painted state differs between capture and the observed page. */
export function motionDisagreement( captured: readonly string[], observed: readonly string[], rotating: Iterable<string> ): string[] {
	const expected = new Set( captured );
	const actual = new Set( observed );
	return [ ...new Set( rotating ) ].filter( token => expected.has( token ) !== actual.has( token ) ).sort();
}

/**
 * With timers held, width alone must reproduce capture's visibility and then
 * restore the cell's visibility. A slide at the wrong moment stays wrong at
 * capture's width, so it still needs the unheld rotation-confirmation window.
 * Probe readings never enter temporal motion evidence: resizing is not rotation.
 */
async function responsiveSwaps( page: Page, captured: SourceMotion, cell: PaintReading, candidates: Iterable<string> ): Promise<string[]> {
	const viewport = page.viewportSize();
	if ( ! viewport || ! captured.width || viewport.width === captured.width ) return [];
	let atCapture: PaintReading;
	try {
		await page.setViewportSize( { ...viewport, width: captured.width } );
		atCapture = await readPaintState( page );
	} finally {
		await page.setViewportSize( viewport );
	}
	// A second cell reading proves the swap persists after restoring the width.
	const restored = await readPaintState( page );
	const visibility = ( reading: { painted: string[]; latent?: string[] }, token: string ) => reading.painted.includes( token ) ? 'painted' : reading.latent?.includes( token ) ? 'latent' : 'absent';
	return [ ...candidates ].filter( token => visibility( atCapture, token ) === visibility( captured, token ) && visibility( restored, token ) === visibility( cell, token ) );
}

/** A profile's place in its route's moment: the moment to align to, or the duty to set it. */
export interface RouteMoment {
	/** The moment an earlier profile serialized; undefined when this profile sets it. */
	moment?: SourceMotion;
	/** Record the moment this profile serialized. A no-op unless this profile owns the route. */
	claim( motion: SourceMotion ): void;
	/** Leave the route. An owner that never claimed hands the moment to the next profile. */
	leave(): void;
}

interface OwnedMoment { motion?: SourceMotion; settled: Promise<void>; settle(): void }

/**
 * One moment per route: the first profile to reach baseline serialization owns
 * it, and later profiles of that route wait for the owner's moment, then wait
 * for the source to reach it before they serialize, so an export that ships
 * one document for every width still agrees with every reference cell.
 *
 * Profiles of a route run concurrently. Ownership is taken synchronously on
 * entry, not when a moment is recorded: otherwise two profiles can both find
 * no moment, serialize different slides, and ship them side by side (#2073).
 * A waiter is bounded; past the bound it serializes unaligned.
 */
export class RouteMotionEvidence {
	private readonly routes = new Map<string, OwnedMoment>();

	async enter( url: string, waitMs = MOTION_ALIGN_TIMEOUT_MS ): Promise<RouteMoment> {
		const deadline = Date.now() + waitMs;
		const detached: RouteMoment = { claim: () => undefined, leave: () => undefined };
		for ( ;; ) {
			const route = this.routes.get( url );
			if ( ! route ) {
				let settle!: () => void;
				const settled = new Promise<void>( resolve => { settle = resolve; } );
				const owned: OwnedMoment = { settled, settle };
				this.routes.set( url, owned );
				return {
					claim: motion => {
						if ( this.routes.get( url ) !== owned || owned.motion ) return;
						owned.motion = motion;
						settle();
					},
					leave: () => {
						if ( this.routes.get( url ) !== owned || owned.motion ) return;
						this.routes.delete( url );
						settle();
					},
				};
			}
			if ( route.motion ) return { ...detached, moment: route.motion };
			const remaining = deadline - Date.now();
			if ( remaining <= 0 ) return detached;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settled = await Promise.race( [
				route.settled.then( () => true ),
				new Promise<false>( resolve => { timer = setTimeout( () => resolve( false ), remaining ); } ),
			] );
			clearTimeout( timer );
			if ( ! settled ) return detached;
		}
	}
}

const recorded = new WeakMap<Page, SourceMotion>();

/** Capture records the motion state of the document it serialized on this page. */
export function recordSourceMotion( page: Page, motion: SourceMotion ): void {
	recorded.set( page, motion );
}

export function recordedSourceMotion( page: Page ): SourceMotion | undefined {
	return recorded.get( page );
}

export interface MotionAlignment {
	/** Whether the page's timers are actually held. */
	held: boolean;
	/** Rotating tokens still disagreeing with capture when the bound ended. */
	disagreement: string[];
	release(): Promise<void>;
}

/**
 * Hold the page at a moment that agrees with `captured` on every rotating token.
 * `earlier` are previous readings of this page, oldest first; rotation between
 * them, and since the last of them, counts too. The page is left held: the caller reads its document and
 * screenshots, then releases. Each captured slide that has its first turn
 * renews `timeoutMs` and `confirmMs`, up to `limitMs` in all: a slideshow
 * shows every other slide before the captured one returns.
 */
export async function alignSourceMotion( page: Page, captured: SourceMotion | undefined, earlier: readonly ( readonly string[] )[] = [], timeoutMs = MOTION_ALIGN_TIMEOUT_MS, confirmMs = timeoutMs, { probeWidth = true, limitMs = Math.max( timeoutMs, MOTION_ALIGN_LIMIT_MS ) } = {} ): Promise<MotionAlignment> {
	const rotation = new PaintRotation( captured?.rotating );
	const { rotating } = rotation;
	for ( const painted of earlier ) rotation.observe( painted );
	const start = Date.now();
	const limit = start + limitMs;
	let deadline = Math.min( limit, start + timeoutMs );
	let confirmDeadline = Math.min( limit, start + Math.min( confirmMs, timeoutMs ) );
	// Captured slides, hidden at capture, that already had their turn here.
	const turns = new Set<string>();
	// Swaps against capture: rotation once a token reverses on its own.
	const candidates = new Set<string>();
	// Candidates the width probe settled: responsive swaps and one-sided leftovers.
	const explained = new Set<string>();
	let widthProbed = false;
	const expected = new Set( captured?.painted );
	// Seeing a different slide disappear proves nothing about whether the
	// captured slide is back. Keep watching until a missing expected token
	// reverses, or until the current reading no longer has a swap.
	let currentSwap: string[] = [];
	const unconfirmed = () => currentSwap.some( token => candidates.has( token ) && expected.has( token ) && ! rotating.has( token ) );
	const observe = async ( held = false ): Promise<string[]> => {
		const reading = await readPaintState( page );
		rotation.observe( reading.painted );
		for ( const token of captured?.latent ?? [] ) if ( rotating.has( token ) && ! turns.has( token ) ) {
			turns.add( token );
			deadline = Math.max( deadline, Math.min( limit, Date.now() + timeoutMs ) );
			confirmDeadline = Math.max( confirmDeadline, Math.min( limit, Date.now() + Math.min( confirmMs, timeoutMs ) ) );
		}
		currentSwap = captured ? swaps( captured, reading ) : [];
		for ( const token of currentSwap ) if ( ! explained.has( token ) ) candidates.add( token );
		if ( probeWidth && held && captured && unconfirmed() && ! widthProbed && captured.width !== reading.width ) {
			widthProbed = true;
			const probed = await responsiveSwaps( page, captured, reading, candidates ).catch( orElse( [] ) );
			// The probe resized the page; a remount it caused is not rotation.
			rotation.interrupt();
			for ( const token of probed ) {
				explained.add( token );
				candidates.delete( token );
			}
			const wasPainted = new Set( captured.painted );
			const leftover = [ ...candidates ];
			if ( ! leftover.some( token => wasPainted.has( token ) ) || leftover.every( token => wasPainted.has( token ) ) ) {
				for ( const token of leftover ) explained.add( token );
				candidates.clear();
			}
		}
		return reading.painted;
	};
	for ( ;; ) {
		const held = await holdSourceMotion( page );
		// Without capture evidence there is nothing to agree with: hold and let
		// in-flight transitions reach the state the document already has.
		if ( ! captured ) {
			await settleTransitions( page );
			return { held, disagreement: [], release: () => releaseSourceMotion( page ) };
		}
		const disagreement = motionDisagreement( captured.painted, await observe( held ), rotating );
		if ( ! disagreement.length && held && unconfirmed() && Date.now() < confirmDeadline ) {
			// Watch the candidates, unheld: rotation changes them on its own,
			// responsive content never does and stays as this width renders it.
			await releaseSourceMotion( page );
			while ( Date.now() < confirmDeadline && unconfirmed() ) {
				await new Promise( resolve => setTimeout( resolve, MOTION_ALIGN_POLL_MS ) );
				await observe();
			}
			continue;
		}
		if ( ! disagreement.length || ! held || Date.now() >= deadline ) return { held, disagreement, release: () => releaseSourceMotion( page ) };
		// Let the source run, unheld, until it shows the captured state: a held
		// page skips its interval ticks, so polling under a hold never advances.
		await releaseSourceMotion( page );
		while ( Date.now() < deadline ) {
			await new Promise( resolve => setTimeout( resolve, MOTION_ALIGN_POLL_MS ) );
			if ( ! motionDisagreement( captured.painted, await observe(), rotating ).length ) break;
		}
	}
}
