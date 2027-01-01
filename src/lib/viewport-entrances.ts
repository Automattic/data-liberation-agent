import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright';
import * as cheerio from 'cheerio';
import { withEvaluateTimeout } from './screenshot/page-helpers.js';

export const VIEWPORT_ENTRANCE_ATTRIBUTE = 'data-blocks-engine-capture-viewport-entrance';

/** Whether a saved document holds an entrance its capture never saw play. */
export function hasUnobservedViewportEntrance( html: string ): boolean {
	return cheerio.load( html )( `[${ VIEWPORT_ENTRANCE_ATTRIBUTE }-loss="CSS viewport lifecycle was not observed"]` ).length > 0;
}

/** Which CSS entrances one source load had started before any scroll, on its own canvas. */
export interface EntranceStartupSnapshot { width: number; height: number; states: Array<{ id: string; started: boolean }> }

interface EntranceState {
	attributes: Record<string, { before: string | null; after: string | null }>;
	rootMargin: string;
	threshold: number[];
	repeat: boolean;
	repeatSides?: Array<'above' | 'below'>;
	/** Exact CSS custom property names the entrance needs to retain inline. */
	customProperties?: string[];
	/** Native CSS owns frames/time; the witness owns only play and terminal attributes. */
	cssAnimations?: Array<{ name: string; timing: EffectTiming; frames: ComputedKeyframe[] }>;
	startupContexts?: Array<{ width: number; height: number; started: boolean }>;
	/** Device documents whose source plays the entrance; absent means every device. */
	devices?: string[];
}

/** Device documents on each side of a merge; a state without `devices` belongs to its side's. */
export interface EntranceDeviceScope { left: string[]; right: string[]; all: string[] }

/** What the entrance observer saw of script-written motion. */
export interface ScriptMotion {
	/** performance.now() of the last inline motion write, WAAPI motion start or viewport entry. */
	at: number;
	/** Milliseconds since then. */
	quietMs: number;
	/** Some motion started right after a scroll: the source has scroll-triggered entrances. */
	scrollTriggered: boolean;
	/** Viewport resizes since load; a runtime may remount and replay its entrances on each. */
	resizes: number;
}

/** One named finite CSS effect's phase for the controlled scroll probe. */
export interface AnimationFact { key: number; name: string; time: string; state: string; clock: boolean }

export interface CssAnimationSnapshot {
	live: AnimationFact[];
	names: Map<Element, Map<string, string>>;
}

/** Install before hydration. Observe native CSS playback and the source's own viewport triggers. */
export function observeViewportEntrances(): void {
	const named = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	named.__name ??= fn => fn;
	const scope = window as typeof window & { __dlaEntrances?: {
		stamp(): void;
		withoutCutShortMarks(): () => void;
		restoredScrollClasses( element: Element ): string | null | undefined;
		strayed: Element[];
		visitPendingCss( budgetMs: number, recordReplayLoss: boolean ): Promise<boolean>;
		awaitsCssEntry( element: Element ): boolean;
		classTokens( element: Element ): Set<string>;
		transitions: string[];
		cssAnimationSnapshot(beforeProbe?: CssAnimationSnapshot): CssAnimationSnapshot;
		startup: Array<{ id: string; started: boolean }>;
		losses: Array<{ id: string; reason: string }>;
		startupContexts?: Record<string, EntranceState['startupContexts']>;
		motion: ScriptMotion;
		unwatched: string[];
	} };
	if ( scope.__dlaEntrances || ! window.IntersectionObserver ) return;
	const native = window.IntersectionObserver;
	// The same element can replay an entrance on scroll with a new Animation
	// object. Count its name once per element and pseudo-element, not per play.
	const played = new Map<Element, Map<string, string>>();
	const identities = new WeakMap<Animation, number>();
	let nextIdentity = 0;
	const animationKey = ( pseudo: string, name: string ) => JSON.stringify( [ pseudo, name ] );
	const finiteCss = ( animation: Animation ): animation is CSSAnimation => animation instanceof CSSAnimation &&
		!! animation.animationName && animation.animationName !== 'none' && animation.effect instanceof KeyframeEffect &&
		Number.isFinite( animation.effect.getComputedTiming().iterations );
	const recordPlayback = ( event: AnimationEvent ) => {
		const element = event.target;
		if ( ! event.isTrusted || ! ( element instanceof Element ) || ! event.animationName || event.animationName === 'none' ) return;
		if ( event.type === 'animationstart' && ! element.getAnimations().some( animation => finiteCss( animation ) &&
			animation.animationName === event.animationName && ( ( animation.effect as KeyframeEffect ).pseudoElement ?? '' ) === event.pseudoElement &&
			// Chromium also dispatches animationstart for a held first frame.
			! ( animation.playState === 'paused' && animation.currentTime === 0 ) ) ) return;
		// A no-fill effect can be absent by the time either event is delivered.
		// An end with positive elapsed time proves finite playback; for a zero
		// elapsed time, exclude infinite zero-duration effects via computed CSS.
		if ( event.type === 'animationend' && event.elapsedTime === 0 ) {
			const style = getComputedStyle( element, event.pseudoElement || null );
			const iterations = style.animationIterationCount.split( ', ' );
			if ( ! style.animationName.split( ', ' ).some( ( name, index ) =>
				( name === event.animationName || name === JSON.stringify( event.animationName ) ) && iterations[ index % iterations.length ] !== 'infinite' ) ) return;
		}
		const names = played.get( element ) ?? new Map<string, string>();
		names.set( animationKey( event.pseudoElement, event.animationName ), event.animationName );
		played.set( element, names );
	};
	document.addEventListener( 'animationstart', recordPlayback, true );
	document.addEventListener( 'animationend', recordPlayback, true );
	const targets = new Map<Element, {
		before: Record<string, string>;
		state: EntranceState;
		entered: boolean;
		ratio: number;
		qualified: boolean;
		cssStarted: boolean;
		cssComplete: boolean;
		cssCandidate: boolean;
		effects: Set<Animation>;
		finished: Set<Animation>;
		startup: boolean;
		loss?: string;
		confirmed: boolean;
		supported: boolean;
		scrollDriven?: boolean;
		/** A scroll-driven target seen fixed to the viewport. */
		fixed?: boolean;
		/** A scroll-promoted target that returned to its before pose with no scroll: autonomous motion (a carousel slide), not an entrance. */
		timeDriven?: boolean;
		/** The last visit could not bring it on screen: it lies beyond a side the page cannot scroll to. */
		beyondSide?: boolean;
		/** The entrance was running when its element was taken off the page with whatever holds it. */
		cutShort?: boolean;
	}>();
	// Attribute delivery precedes transitionrun. Keep candidates separate from
	// entrance state: an exit or unrelated mutation must never acquire an after pose.
	const scrollCandidates = new WeakMap<Element, { before: Record<string, string>; at: number }>();
	// A scroll that hides a visible element (a hide-on-scroll header) proves it
	// was shown before any scroll: its reveal on a later scroll is a return to
	// that pose, not an entrance, and capture keeps its at-rest pose (#2518).
	const concealed = new WeakSet<Element>();
	// A fixed reveal may move the node instead of transitioning it out of its
	// load pose. Keep the original parent and class until the source moves it back.
	const scrollMoves = new WeakMap<Element, { parent: Node; classes: string | null; revealed: boolean }>();
	const restoredMoves = new Map<Element, { classes: string | null }>();
	// Every node a script moved to another parent since the first scroll, with its first
	// parent. Unlike `scrollMoves` it has no time window: a throttled handler moves it late.
	const homes = new Map<Element, Node>();
	const transitions = new Map<Element, Map<string, string>>();
	// Entrances the source cancelled before they started. Runtimes that play an
	// entrance once per session do this on a later page load: the element stays
	// in its resting pose and no entrance ever comes.
	const withdrawn = new Set<Element>();
	// Scroll-scrubbed inline styles (#1158): a style written in the frame after a
	// scroll, which later returns to a value it held before, is a function of scroll
	// position. Its settled pose is the last one written while its centre was in view.
	// A style that keeps moving after one scroll or resize — written in three
	// separate batches since the last one, or once both have stopped — is
	// time-driven motion such as an entrance spring (#1466). It reaches its own
	// rest pose, so it is no scrub and keeps that pose.
	const scrubbed = new Map<Element, { seen: Set<string>; reverted: boolean; settled?: string; timeDriven: boolean; input: number; batch: number; batches: number }>();
	let scrolledAt = -Infinity;
	let resizedAt = -Infinity;
	let inputs = 0, batches = 0;
	// A scroll counts only when it moved its scroller. Capture dispatches bare
	// `scroll` events to make headers recompute (restoreTopScrollState); on a
	// page that cannot scroll they bring nothing into view, and a carousel
	// slide changing next to one is rotation, not an entrance (#2073).
	const offsets = new WeakMap<EventTarget, string>();
	addEventListener( 'scroll', event => {
		const scroller = event.target instanceof Element ? event.target : null;
		const target = scroller ?? window;
		const offset = scroller ? `${ scroller.scrollLeft },${ scroller.scrollTop }` : `${ scrollX },${ scrollY }`;
		if ( ( offsets.get( target ) ?? '0,0' ) === offset ) return;
		offsets.set( target, offset );
		scrolledAt = performance.now(); inputs++;
	}, true );
	// Script motion (#1466): inline motion properties a runtime writes frame by
	// frame (rAF springs) or keyframes it plays through WAAPI. The copy never runs
	// that script, so capture lets this motion come to rest before reading it.
	const motion = { at: -Infinity, scrollTriggered: false, resizes: 0 };
	addEventListener( 'resize', () => { resizedAt = performance.now(); motion.resizes++; inputs++; } );
	const noteMotion = () => {
		motion.at = performance.now();
		if ( motion.at - scrolledAt <= 150 ) motion.scrollTriggered = true;
	};
	const motionValue = ( style: string, name: string ) => new RegExp( `(?:^|;)\\s*${ name }\\s*:([^;]*)` ).exec( style )?.[ 1 ].trim() ?? '';
	const movesInline = ( before: string, after: string ) => [ 'opacity', 'transform', 'translate', 'scale', 'rotate' ]
		.some( name => motionValue( before, name ) !== motionValue( after, name ) );
	const animate = Element.prototype.animate;
	Element.prototype.animate = function( this: Element, ...args: Parameters< Element['animate'] > ): Animation {
		try {
			if ( /"(?:opacity|transform|translate|scale|rotate)"/.test( JSON.stringify( args[ 0 ] ) ?? '' ) ) noteMotion();
		} catch { /* Observing never changes the source operation. */ }
		return animate.apply( this, args );
	};
	new MutationObserver( mutations => {
		const batch = ++batches;
		const read = new Set<Element>();
		for ( const mutation of mutations ) {
			const element = mutation.target;
			if ( ! ( element instanceof HTMLElement ) ) continue;
			if ( movesInline( mutation.oldValue ?? '', element.getAttribute( 'style' ) ?? '' ) ) noteMotion();
			// One tick that writes opacity and then transform delivers two records,
			// and both read the final style. The batch is one pose change, from the
			// first record's old value: reading the second record too would find that
			// style already seen and take an entrance's every frame for a return to
			// an earlier pose.
			if ( read.has( element ) ) continue;
			read.add( element );
			let record = scrubbed.get( element );
			if ( ! record ) {
				if ( performance.now() - scrolledAt > 100 ) continue;
				record = { seen: new Set( [ mutation.oldValue ?? '' ] ), reverted: false, timeDriven: false, input: inputs, batch: 0, batches: 0 };
				scrubbed.set( element, record );
			}
			const value = element.getAttribute( 'style' ) ?? '';
			// A return to an earlier pose is scroll evidence only when a scroll caused
			// it. A runtime that remounts on resize resets its entrance to the start
			// pose; that reset is not a function of scroll position (#1466).
			const now = performance.now();
			if ( value !== ( mutation.oldValue ?? '' ) && record.seen.has( value ) && now - scrolledAt <= 100 && now - resizedAt > 300 ) record.reverted = true;
			record.seen.add( value );
			if ( now - scrolledAt > 100 && now - resizedAt > 300 ) record.timeDriven = true;
			if ( record.batch !== batch ) {
				if ( record.input !== inputs ) { record.input = inputs; record.batches = 0; }
				record.batch = batch;
				if ( ++record.batches >= 3 ) record.timeDriven = true;
			}
			const box = element.getBoundingClientRect();
			const centre = ( box.top + box.bottom ) / 2;
			if ( box.height && centre >= 0 && centre <= innerHeight ) record.settled = value;
		}
	} ).observe( document, { subtree: true, attributeFilter: [ 'style' ], attributeOldValue: true } );
	let navigationalPose = true;
	addEventListener( 'scroll', () => { if ( scrollX !== 0 || scrollY !== 0 ) navigationalPose = false; } );
	// Ignore hydration's layout-viewport changes: only requested viewport changes
	// end startup. The source can transiently qualify before its viewport settles.
	const initialOuter = { width: outerWidth, height: outerHeight };
	addEventListener( 'resize', () => { if ( outerWidth !== initialOuter.width || outerHeight !== initialOuter.height ) navigationalPose = false; } );
	const attributes = ( element: Element ) => Object.fromEntries(
		Array.from( element.attributes ).filter( attribute =>
			/^(class|style|data-.+)$/.test( attribute.name ) && ! attribute.name.startsWith( 'data-blocks-engine-capture-' ) && attribute.name !== 'data-blocks-engine-node-id'
		).map( attribute => [ attribute.name, attribute.value ] )
	);
	// A virtualized gallery fades a slide in where it reuses the element. Both of
	// its resting styles show it, so the switch moves it and reveals nothing.
	const onlyMoves = ( { attributes: { style, ...switched } }: EntranceState ) => {
		if ( ! style || Object.keys( switched ).length ) return false;
		const [ before, after ] = [ style.before, style.after ].map( value => {
			const { style: inline } = document.createElement( 'div' );
			inline.cssText = value ?? '';
			return inline;
		} );
		return [ ...before, ...after ].every( name => /^(?:top|right|bottom|left|width|height)$/.test( name ) ||
			before.getPropertyValue( name ) === after.getPropertyValue( name ) );
	};
	window.IntersectionObserver = class extends native {
		constructor( callback: IntersectionObserverCallback, options?: IntersectionObserverInit ) {
			super( ( entries, observer ) => {
				for ( const entry of entries ) {
					const target = targets.get( entry.target );
					if ( target ) {
						target.entered = entry.isIntersecting;
						target.ratio = entry.intersectionRatio;
						// A callback may schedule play asynchronously; a later nonmatching
						// hydration entry must not erase the actual qualifying witness.
						if ( entry.isIntersecting && entry.intersectionRatio >= this.thresholds[ 0 ] ) target.qualified = true;
					}
				}
				// An entrance the callback starts may wait out a delay before its first
				// write; settling counts its quiet period from here.
				if ( entries.some( entry => entry.isIntersecting ) ) motion.at = performance.now();
				callback( entries, observer );
			}, options );
		}
		observe( element: Element ): void {
			const style = getComputedStyle( element );
			const cssPending = element.getAnimations().some( animation => animation instanceof CSSAnimation &&
				animation.timeline === document.timeline && animation.playState === 'paused' && animation.currentTime === 0 &&
				animation.effect?.getComputedTiming().iterations !== Infinity );
			const existing = targets.get( element );
			if ( existing && ( existing.state.rootMargin !== this.rootMargin || JSON.stringify( existing.state.threshold ) !== JSON.stringify( this.thresholds ) || existing.supported !== ( this.root === null ) ) ) {
				existing.loss = 'Multiple viewport observers have ambiguous lifecycle ownership';
			}
			if ( cssPending ) withdrawn.delete( element );
			// An initially transparent target is an entrance candidate; only an actual
			// viewport-triggered transition confirms it. The transition may be declared
			// on the shown state alone, so the hidden pose need not carry one.
			if ( ! targets.has( element ) && ( cssPending || Number( style.opacity ) === 0 ) ) {
				targets.set( element, { before: attributes( element ), entered: false, ratio: 0, qualified: false, cssStarted: false, cssComplete: false, cssCandidate: cssPending, effects: new Set(), finished: new Set(), startup: false, confirmed: false, supported: this.root === null,
					state: { attributes: {}, rootMargin: this.rootMargin, threshold: [ ...this.thresholds ], repeat: false } } );
			}
			super.observe( element );
		}
	};
	const recordRepeat = ( element: Element, state: EntranceState ) => {
		state.repeat = true;
		const side = element.getBoundingClientRect().bottom <= 0 ? 'above' : 'below';
		state.repeatSides = [ ...new Set( [ ...( state.repeatSides ?? [] ), side ] as Array<'above' | 'below'> ) ].sort();
	};
	const play = Animation.prototype.play;
	Animation.prototype.play = function(): void {
		try {
			const effect = this.effect;
			const element = effect instanceof KeyframeEffect ? effect.target : null;
			const target = element ? targets.get( element ) : undefined;
			if ( this instanceof CSSAnimation && target && this.playState === 'paused' && effect?.getComputedTiming().iterations !== Infinity ) {
				if ( ! target.qualified || ! target.supported || target.state.threshold.length !== 1 || this.timeline !== document.timeline ||
					( effect as KeyframeEffect ).pseudoElement || this.currentTime !== 0 || this.playbackRate !== 1 ) {
					target.loss = 'CSS play lacks a supported viewport witness or starts from an unproven phase';
				} else {
					if ( target.cssComplete ) { recordRepeat( element!, target.state ); target.cssComplete = false; target.cssStarted = false; target.state.cssAnimations = []; target.effects.clear(); target.finished.clear(); }
					if ( ! target.cssStarted ) { target.before = attributes( element! ); target.startup = navigationalPose; }
					target.cssStarted = true;
					const frames = ( effect as KeyframeEffect ).getKeyframes();
					if ( frames.some( frame => Object.entries( frame ).some( ([ key, value ]) => ! [ 'offset', 'computedOffset', 'easing', 'composite' ].includes( key ) &&
						( typeof value !== 'string' || /url\(|var\(/i.test( value ) ) ) ) ) target.loss = 'CSS keyframes contain unresolved or resource-dependent values';
					if ( ! target.effects.has( this ) ) {
						target.effects.add( this );
						( target.state.cssAnimations ??= [] ).push( { name: this.animationName, timing: effect!.getTiming(), frames } );
						void this.finished.then( () => {
							target.finished.add( this ); queueMicrotask( () => captureState( element! ) );
						}, () => {
							// Hiding an element, or anything around it, cancels its CSS animations.
							if ( ! target.loss && ! element!.getClientRects().length ) target.cutShort = true;
							target.loss = 'Source CSS animation was cancelled before completion';
						} );
					}
				}
			}
		} catch { /* Observing never changes the source operation. */ }
		return play.call( this );
	};
	const cancel = Animation.prototype.cancel;
	Animation.prototype.cancel = function(): void {
		const effect = this.effect;
		const element = effect instanceof KeyframeEffect && ! effect.pseudoElement ? effect.target : null;
		const target = element ? targets.get( element ) : undefined;
		const pending = this instanceof CSSAnimation && target?.cssCandidate && ! target.cssStarted && ! target.loss &&
			this.playState === 'paused' && this.currentTime === 0;
		cancel.call( this );
		if ( pending && ! element!.getAnimations().some( animation => animation instanceof CSSAnimation ) ) {
			targets.delete( element! );
			withdrawn.add( element! );
		}
	};
	const captureState = ( element: Element ) => {
		const target = targets.get( element );
		if ( ! target ) return;
		const after = attributes( element );
		if ( target.cssStarted ) {
			const changed = Object.fromEntries( [ ...new Set( [ ...Object.keys( target.before ), ...Object.keys( after ) ] ) ]
				.filter( name => ( target.before[ name ] ?? null ) !== ( after[ name ] ?? null ) )
				.map( name => [ name, { before: target.before[ name ] ?? null, after: after[ name ] ?? null } ] ) );
			const unfinished = target.finished.size !== target.effects.size;
			if ( target.cssComplete && ! target.entered && Object.keys( target.state.attributes ).every( name =>
				( after[ name ] ?? null ) === target.state.attributes[ name ].before ) ) recordRepeat( element, target.state );
			if ( ! unfinished && Object.keys( changed ).length ) { target.state.attributes = changed; target.cssComplete = true; target.confirmed = true; }
			return;
		}
		if ( ! target.entered || target.scrollDriven && target.confirmed ) {
			if ( target.confirmed && Object.keys( target.state.attributes ).every( key =>
				( after[ key ] ?? null ) === target.state.attributes[ key ].before
			) ) recordRepeat( element, target.state );
			return;
		}
		if ( target.confirmed ) return;
		for ( const name of new Set( [ ...Object.keys( target.before ), ...Object.keys( after ) ] ) ) {
			if ( ( target.before[ name ] ?? null ) !== ( after[ name ] ?? null ) ) {
				target.state.attributes[ name ] = { before: target.before[ name ] ?? null, after: after[ name ] ?? null };
			}
		}
	};
	new MutationObserver( mutations => {
		const before = new Map<Element, Record<string, string>>();
		for ( const mutation of mutations ) {
			if ( mutation.type !== 'attributes' ) continue;
			const element = mutation.target;
			const name = mutation.attributeName;
			if ( ! ( element instanceof Element ) || ! name || ! /^(class|style|data-.+)$/.test( name ) || name.startsWith( 'data-blocks-engine-capture-' ) ) continue;
			const target = targets.get( element );
			if ( target ) {
				// An entrance reverts only when scrolled out. A slide that left the
				// pose it entered with on its own clock is rotation (#2007).
				if ( target.scrollDriven && target.confirmed && performance.now() - scrolledAt > 150 ) {
					const now = attributes( element );
					if ( Object.keys( target.state.attributes ).every( key => ( now[ key ] ?? null ) === target.state.attributes[ key ].before ) ) target.timeDriven = true;
				}
				if ( target.scrollDriven && ! target.fixed ) target.fixed = getComputedStyle( element ).position === 'fixed';
				captureState( element );
				continue;
			}
			if ( performance.now() - scrolledAt > 150 ) continue;
			if ( ! before.has( element ) ) before.set( element, attributes( element ) );
		}
		// Reconstruct the first old value, including attributes written more than
		// once in a callback. No layout reads for unrelated scroll-time mutations.
		for ( const mutation of [ ...mutations ].reverse() ) {
			const pose = before.get( mutation.target as Element );
			if ( ! pose || ! mutation.attributeName || ! /^(class|style|data-.+)$/.test( mutation.attributeName ) || mutation.attributeName.startsWith( 'data-blocks-engine-capture-' ) ) continue;
			if ( mutation.oldValue === null ) delete pose[ mutation.attributeName ];
			else pose[ mutation.attributeName ] = mutation.oldValue;
		}
		for ( const [ element, pose ] of before ) scrollCandidates.set( element, { before: pose, at: performance.now() } );
		const moved = new Set<Element>();
		for ( const mutation of mutations ) {
			if ( mutation.type !== 'childList' ) continue;
			for ( const node of mutation.removedNodes ) {
				if ( ! ( node instanceof Element ) || ! node.isConnected || moved.has( node ) ) continue;
				moved.add( node );
				if ( node.parentNode === mutation.target ) continue;
				if ( homes.get( node ) === node.parentNode ) homes.delete( node );
				else if ( ! homes.has( node ) && scrolledAt > -Infinity ) homes.set( node, mutation.target );
				const move = scrollMoves.get( node );
				if ( move && node.parentNode === move.parent ) {
					scrollMoves.delete( node );
					if ( ! move.revealed ) continue;
					// The source restored its own tree and ancestor state. Replaying
					// the displaced fixed pose would undo that restore (#2660).
					targets.delete( node );
					transitions.delete( node );
					concealed.add( node );
					restoredMoves.set( node, { classes: move.classes } );
				} else if ( ! move && performance.now() - scrolledAt <= 150 ) {
					const pose = before.get( node );
					const restored = restoredMoves.get( node );
					const classes = restored ? restored.classes : pose ? pose.class ?? null : node.getAttribute( 'class' );
					scrollMoves.set( node, { parent: mutation.target, classes, revealed: false } );
				}
			}
		}
	} ).observe( document, { subtree: true, childList: true, attributes: true, attributeOldValue: true } );
	document.addEventListener( 'animationend', event => {
		if ( event.target instanceof Element && ! event.pseudoElement ) queueMicrotask( () => captureState( event.target as Element ) );
	} );
	document.addEventListener( 'transitionrun', event => {
		const element = event.target;
		if ( ! ( element instanceof Element ) || event.pseudoElement ) return;
		let target = targets.get( element );
		if ( ! target ) {
			// The source's own keyframes, not class names or the scroll alone,
			// must prove a hidden-to-visible transition. In particular, never
			// promote a visible-at-load element's scroll-out exit into an entrance.
			// `none` is too narrow: perspective and z-only terms can also leave
			// every point in the element's z=0 plane unchanged. Keyframes keep
			// box-relative lengths (`translateY(-100%)`) DOMMatrix cannot parse: those
			// prove nothing (undefined) rather than throw into the source document.
			const planeUnchanged = ( transform: string ) => {
				let m: DOMMatrixReadOnly;
				try { m = new DOMMatrixReadOnly( transform ); } catch { return undefined; }
				return [ m.m11 - 1, m.m12, m.m14, m.m21, m.m22 - 1, m.m24, m.m41, m.m42, m.m44 - 1 ]
					.every( term => Math.abs( term ) < 1e-6 );
			};
			const shows = ( from: Keyframe | undefined, to: Keyframe | undefined, property: string ) =>
				property === 'opacity' && Number( from?.opacity ) === 0 && Number( to?.opacity ) === 1 ||
				property === 'transform' && typeof from?.transform === 'string' && typeof to?.transform === 'string' &&
				planeUnchanged( from.transform ) === false && planeUnchanged( to.transform ) === true;
			const moves = element.getAnimations().flatMap( effect => effect instanceof CSSTransition && effect.effect instanceof KeyframeEffect
				? [ { property: effect.transitionProperty, frames: effect.effect.getKeyframes() } ] : [] );
			// Any hide once the page has scrolled counts: a busy main thread can
			// deliver the hide outside the window that admits a reveal.
			if ( scrolledAt > -Infinity && moves.some( ( { property, frames } ) => shows( frames[ frames.length - 1 ], frames[ 0 ], property ) ) ) concealed.add( element );
			const reveal = moves.some( ( { property, frames } ) => shows( frames[ 0 ], frames[ frames.length - 1 ], property ) );
			const move = scrollMoves.get( element );
			if ( move && reveal && getComputedStyle( element ).position === 'fixed' ) move.revealed = true;
			const candidate = scrollCandidates.get( element );
			if ( ! candidate || performance.now() - candidate.at > 150 || performance.now() - scrolledAt > 150 ) return;
			if ( ! reveal || concealed.has( element ) ) { scrollCandidates.delete( element ); return; }
			const box = element.getBoundingClientRect();
			if ( ! ( box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth ) ) { scrollCandidates.delete( element ); return; }
			target = { before: candidate.before, entered: true, ratio: 0, qualified: true, cssStarted: false, cssComplete: false, cssCandidate: false,
				effects: new Set(), finished: new Set(), startup: false, confirmed: false, supported: true, scrollDriven: true, fixed: getComputedStyle( element ).position === 'fixed',
				state: { attributes: {}, rootMargin: '0px', threshold: [ 0 ], repeat: false } };
			targets.set( element, target );
			scrollCandidates.delete( element );
			noteMotion();
		}
		if ( ! target.entered || target.cssStarted ) return;
		captureState( element );
		if ( Object.keys( target.state.attributes ).length === 0 ) return;
		// The event proves the entrance ran. A frame later than the transition's end
		// delivers it once the finished effect has left getAnimations().
		if ( event.isTrusted ) target.confirmed = true;
		for ( const effect of element.getAnimations() ) {
			if ( ! ( effect instanceof CSSTransition ) || effect.transitionProperty !== event.propertyName ) continue;
			const timing = effect.effect?.getTiming();
			if ( ! timing ) continue;
			target.confirmed = true;
			// Identity, not presentation: whitespace between source elements is
			// serialization (a block copy drops it), and markup that is not rendered
			// (a provider's display:none success state) is no part of what entered.
			const text = ( element instanceof HTMLElement ? element.innerText : element.textContent ?? '' ).replace( /\s+/g, '' ).slice( 0, 120 );
			const observed = transitions.get( element ) ?? new Map<string, string>();
			if ( ! observed.has( effect.transitionProperty ) ) observed.set( effect.transitionProperty,
				JSON.stringify( [ text, effect.transitionProperty, timing.duration, timing.delay, timing.easing,
					( effect.effect as KeyframeEffect | null )?.getKeyframes().map( frame => frame[ effect.transitionProperty ] ) ] ) );
			transitions.set( element, observed );
		}
	} );
	// An element fixed to the viewport is on screen at every offset, so one that
	// a scroll showed (a back-to-top button) follows the scroll position. Nothing
	// entered the viewport, and a replayed entrance would show it at the top.
	// Its script may dock it (`absolute`) above the footer or at the top. A section
	// pinned only while it scrolls is back in the flow at rest, and does enter.
	const followsScroll = ( element: Element ) => {
		const target = targets.get( element );
		if ( ! target?.scrollDriven ) return false;
		const { position } = getComputedStyle( element );
		return position === 'fixed' || position === 'absolute' && Boolean( target.fixed );
	};
	scope.__dlaEntrances = {
		// A fixed-step lazy-load sweep can pass a target without ever satisfying
		// its observer's threshold. Visit the remaining native CSS candidates
		// directly while their owner is still present. A frozen loss marker alone
		// is not a binding and cannot authorize playing or finishing an effect.
		async visitPendingCss( budgetMs, recordReplayLoss ) {
			const deadline = performance.now() + budgetMs;
			const pending = Array.from( targets ).filter( ([ element, target ]) =>
				target.cssCandidate && target.supported && ! target.cssStarted && ! target.loss && element.isConnected && element.getClientRects().length );
			if ( ! pending.length ) return false;
			const origin = { left: scrollX, top: scrollY };
			const scrollers = new Map<Element, { left: number; top: number }>();
			try {
				for ( const [ element, target ] of pending ) {
					if ( performance.now() >= deadline ) break;
					// The source may cancel one entrance while another is visited, which
					// settles it. Waiting for a play that cannot come would spend the
					// budget of the entrances still pending.
					// So would a replay that lost its lifecycle: it already settled on
					// the after pose, leaving no animation to play.
					const settledLoss = () => element.hasAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) && ! element.getAnimations().length;
					const awaiting = () => targets.get( element ) === target && ! target.cssStarted && element.isConnected && ! settledLoss();
					if ( ! awaiting() ) continue;
					for ( let parent = element.parentElement; parent; parent = parent.parentElement ) {
						if ( parent !== document.scrollingElement && ! scrollers.has( parent ) &&
							( parent.scrollHeight > parent.clientHeight || parent.scrollWidth > parent.clientWidth ) ) {
							scrollers.set( parent, { left: parent.scrollLeft, top: parent.scrollTop } );
						}
					}
					element.scrollIntoView( { block: 'center', inline: 'center', behavior: 'instant' } );
					// No visitor at this width can reach it, so its observer never fires.
					const box = element.getBoundingClientRect();
					target.beyondSide = box.width > 0 && ( box.right <= 0 || box.left >= innerWidth );
					if ( target.beyondSide ) continue;
					// The entrance starts from observer and animation events, which a page
					// delivers with its frames. A copy rendering slowly can spend 500ms on
					// one frame, so a replay is also owed enough frames to deliver them.
					const visitDeadline = Math.min( deadline, performance.now() + 500 );
					let frames = 0;
					const countFrame = () => { frames++; if ( awaiting() ) requestAnimationFrame( countFrame ); };
					requestAnimationFrame( countFrame );
					while ( awaiting() && ( performance.now() < visitDeadline || recordReplayLoss && frames < 10 && performance.now() < deadline ) ) {
						await new Promise( resolve => setTimeout( resolve, 16 ) );
					}
				}
				if ( recordReplayLoss ) for ( const [ element, target ] of pending ) {
					if ( ! target.cssStarted && element.isConnected && element.hasAttribute( 'data-blocks-engine-capture-viewport-entrance' ) &&
						! element.hasAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ) {
						element.setAttribute( 'data-blocks-engine-capture-viewport-entrance-loss', 'CSS entrance did not start within the viewport visit budget' );
					}
				}
			} finally {
				for ( const [ scroller, offset ] of scrollers ) scroller.scrollTo( { ...offset, behavior: 'instant' } );
				window.scrollTo( { ...origin, behavior: 'instant' } );
			}
			return true;
		},
		// Entrances held paused at their first frame while no observer was ever
		// attached to one: the script that plays them has not run on this load.
		get unwatched() {
			if ( withdrawn.size || Array.from( targets.values() ).some( target => target.cssCandidate || target.cssStarted ) ) return [];
			const held = new Set<Element>();
			for ( const animation of document.getAnimations() ) {
				const effect = animation.effect;
				if ( ! ( animation instanceof CSSAnimation && effect instanceof KeyframeEffect ) || effect.pseudoElement || ! effect.target ) continue;
				if ( animation.timeline !== document.timeline || animation.playState !== 'paused' || animation.currentTime !== 0 || effect.getComputedTiming().iterations === Infinity ) continue;
				if ( effect.target.isConnected && effect.target.getClientRects().length ) held.add( effect.target );
			}
			return Array.from( held, element => element.id ? `#${ element.id }` : element.localName );
		},
		awaitsCssEntry( element ) {
			const target = targets.get( element );
			return !! target?.cssCandidate && ! target.cssStarted;
		},
		get motion() { return { at: motion.at, quietMs: performance.now() - motion.at, scrollTriggered: motion.scrollTriggered, resizes: motion.resizes }; },
		get transitions() { return Array.from( transitions ).flatMap( ( [ element, observed ] ) => followsScroll( element ) ? [] : Array.from( observed.values() ) ).sort(); },
		get startup() { return Array.from( targets ).filter( ([ element, target ]) => element.isConnected && element.id && target.cssCandidate &&
			Array.from( document.querySelectorAll( '[id]' ) ).filter( node => node.id === element.id ).length === 1 )
			.map( ([ element, target ]) => ( { id: element.id, started: target.cssStarted && target.startup } ) ); },
		get losses() { return Array.from( targets ).filter( ([ element, target ]) => element.isConnected && ( target.loss || target.cssStarted && ! target.cssComplete ) )
			.map( ([ element, target ]) => ( { id: element.id, reason: target.loss ?? 'CSS entrance has no observed terminal attribute switch' } ) ); },
		classTokens( element ) {
			const target = targets.get( element );
			const poses = target?.confirmed ? target.state.attributes.class : undefined;
			const before = new Set( ( poses?.before ?? '' ).split( /\s+/ ).filter( Boolean ) );
			const after = new Set( ( poses?.after ?? '' ).split( /\s+/ ).filter( Boolean ) );
			return new Set( [ ...before, ...after ].filter( token => before.has( token ) !== after.has( token ) ) );
		},
		/** Nodes a script moved out of their parent after a scroll and left unpainted. */
		get strayed() {
			return Array.from( homes ).flatMap( ( [ element, home ] ) => element.isConnected && home.isConnected &&
				! element.checkVisibility( { opacityProperty: true, visibilityProperty: true } ) ? [ element ] : [] );
		},
		cssAnimationSnapshot( beforeProbe ) {
			const names: CssAnimationSnapshot['names'] = new Map();
			// Keep what was present before the probe even if scrolling removes it.
			for ( const [ element, effects ] of beforeProbe?.names ?? [] ) names.set( element, new Map( effects ) );
			for ( const [ element, effects ] of played ) {
				// Discard dismantled startup surfaces at the first snapshot, not
				// entrances that played and disappeared during the probe.
				if ( ! beforeProbe && ! element.isConnected ) {
					played.delete( element );
					continue;
				}
				const observed = names.get( element ) ?? new Map<string, string>();
				for ( const [ key, name ] of effects ) observed.set( key, name );
				names.set( element, observed );
			}
			const live: AnimationFact[] = [];
			for ( const animation of document.getAnimations() ) {
				if ( ! finiteCss( animation ) ) continue;
				const effect = animation.effect as KeyframeEffect;
				if ( ! effect.target ) continue;
				const name = animation.animationName;
				const effects = names.get( effect.target ) ?? new Map<string, string>();
				effects.set( animationKey( effect.pseudoElement ?? '', name ), name );
				names.set( effect.target, effects );
				// Scroll responsiveness still compares actual effect instances:
				// replacing a same-name effect must not alias a paused sibling.
				if ( ! identities.has( animation ) ) identities.set( animation, nextIdentity++ );
				live.push( { key: identities.get( animation )!, name, time: animation.currentTime?.toString() ?? 'null', state: animation.playState, clock: animation.timeline === document.timeline } );
			}
			return { live, names };
		},
		restoredScrollClasses( element ) {
			return scrollMoves.has( element ) ? undefined : restoredMoves.get( element )?.classes;
		},
		withoutCutShortMarks() {
			// While what holds it is closed it has not entered: without the marks its entrance
			// left, it matches the same element where nothing was opened. The live page needs
			// them back, because the source plays the entrance only once and shows a reopened
			// menu by those marks.
			const removed: Array<{ element: Element; name: string; value: string }> = [];
			for ( const [ element, target ] of targets ) {
				if ( ! target.cutShort || ! element.isConnected || element.getClientRects().length ) continue;
				for ( const { name, value } of Array.from( element.attributes ) ) {
					if ( ! name.startsWith( 'data-' ) || name.startsWith( 'data-blocks-engine-' ) || name in target.before ) continue;
					removed.push( { element, name, value } );
					element.removeAttribute( name );
				}
			}
			return () => {
				for ( const { element, name, value } of removed ) if ( ! element.hasAttribute( name ) ) element.setAttribute( name, value );
			};
		},
		stamp() {
			for ( const element of restoredMoves.keys() ) {
				if ( element.isConnected ) element.removeAttribute( 'data-blocks-engine-capture-viewport-entrance' );
			}
			// Only content below the fold at serialization: what is in view at the top
			// pose (headers, hero) is already what a visitor sees first.
			for ( const [ element, record ] of scrubbed ) {
				if ( ! element.isConnected || ! record.reverted || record.timeDriven || record.settled === undefined || element.getBoundingClientRect().top < innerHeight ) continue;
				if ( element.getAttribute( 'style' ) !== record.settled ) element.setAttribute( 'style', record.settled );
			}
			for ( const element of withdrawn ) {
				if ( ! element.isConnected || ! ( element instanceof HTMLElement || element instanceof SVGElement ) || getComputedStyle( element ).animationName === 'none' ) continue;
				if ( element.getAnimations().some( animation => animation instanceof CSSAnimation ) ) {
					// Authored CSS started over after the cancel: pending again, unwitnessed.
					element.setAttribute( 'data-blocks-engine-capture-viewport-entrance-loss', 'CSS viewport lifecycle was not observed' );
					continue;
				}
				// Cancelling left the authored rule in place, so a copy would restart
				// it, paused on its hidden first frame. Keep the pose the source shows.
				element.style.setProperty( 'animation-name', 'none', 'important' );
				if ( element.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) === 'CSS viewport lifecycle was not observed' ) element.removeAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' );
			}
			for ( const [ element, target ] of targets ) {
				if ( ! element.isConnected || target.timeDriven || followsScroll( element ) ) continue;
				captureState( element );
				if ( target.scrollDriven && onlyMoves( target.state ) ) continue;
				if ( target.beyondSide && target.cssCandidate && ! target.cssStarted && ! target.loss && ( element instanceof HTMLElement || element instanceof SVGElement ) ) {
					// There is no entrance to witness. Export it shown rather than paused
					// on its hidden first frame, in case a wider copy does reach it.
					element.style.setProperty( 'animation-name', 'none', 'important' );
					if ( element.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) === 'CSS viewport lifecycle was not observed' ) element.removeAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' );
					continue;
				}
				if ( target.cutShort ) {
					// It started when a menu or dialog around it opened, and closing that took it
					// off the page. Nothing was lost: it is at rest whether that is open or closed.
					element.removeAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' );
					continue;
				}
				// A transparent target that never showed an entrance has none to lose.
				if ( ! target.cssCandidate && ! target.cssStarted && ! target.confirmed ) continue;
				if ( target.loss || target.cssCandidate && ! target.cssComplete ) {
					element.setAttribute( 'data-blocks-engine-capture-viewport-entrance-loss', target.loss ?? ( target.cssStarted ? 'CSS entrance has no observed terminal attribute switch' : 'CSS viewport lifecycle was not observed' ) );
					continue;
				}
				const previousLoss = element.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' );
				if ( previousLoss === 'CSS viewport lifecycle was not observed' || previousLoss === 'CSS entrance has no observed terminal attribute switch' ) element.removeAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' );
				else if ( previousLoss ) continue;
				if ( target.state.cssAnimations ) target.state.startupContexts = scope.__dlaEntrances?.startupContexts?.[ element.id ] ?? [ { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight, started: target.startup } ];
				// Custom scroll roots remain measured losses until their identity is portable.
				if ( element.isConnected && target.confirmed && target.supported ) element.setAttribute( 'data-blocks-engine-capture-viewport-entrance', JSON.stringify( target.state ) );
			}
		},
	};
}

const CSS_ENTRANCE_VISIT_BUDGET_MS = 3_000;
// A replay reports what it did not see start as a loss, so running out of time
// must not decide that for a page whose entrances are merely slow to visit.
const CSS_ENTRANCE_REPLAY_BUDGET_MS = 20_000;
export const CSS_ENTRANCE_VISIT_TIMEOUT_MS = CSS_ENTRANCE_VISIT_BUDGET_MS + 2_000;

/** Recover candidates that the coarse scroll sweep missed. Returns whether to settle the restored pose. */
export async function visitPendingCssEntrances( page: Page, recordReplayLoss = false ): Promise<boolean> {
	return withEvaluateTimeout( page.evaluate( ( { budget, recordReplayLoss } ) => {
		const observer = ( window as typeof window & { __dlaEntrances?: { visitPendingCss( ms: number, report: boolean ): Promise<boolean> } } ).__dlaEntrances;
		return observer?.visitPendingCss( budget, recordReplayLoss ) ?? false;
	}, { budget: recordReplayLoss ? CSS_ENTRANCE_REPLAY_BUDGET_MS : CSS_ENTRANCE_VISIT_BUDGET_MS, recordReplayLoss } ), recordReplayLoss ? CSS_ENTRANCE_REPLAY_BUDGET_MS + 2_000 : CSS_ENTRANCE_VISIT_TIMEOUT_MS );
}

/** How long a source gets to attach the observer its paused entrances wait for. */
const ENTRANCE_WATCH_TIMEOUT_MS = 5_000;

/** Whether an observed page has played no CSS entrance; false when the page was not observed. */
export async function playsNoCssEntrance( page: Page, evaluateTimeoutMs = 5_000 ): Promise<boolean> {
	return withEvaluateTimeout( page.evaluate( () =>
		( window as typeof window & { __dlaEntrances?: { startup: unknown[] } } ).__dlaEntrances?.startup.length === 0 ), evaluateTimeoutMs );
}

/** The paused entrances nothing watches once a bounded wait ends; empty when the source plays its own, or has none. */
export async function unwatchedCssEntrances( page: Page, evaluateTimeoutMs = 5_000 ): Promise<string[]> {
	return withEvaluateTimeout( page.evaluate( async timeoutMs => {
		const read = () => ( window as typeof window & { __dlaEntrances?: { unwatched: string[] } } ).__dlaEntrances?.unwatched ?? [];
		const deadline = performance.now() + timeoutMs;
		let unwatched = read();
		while ( unwatched.length && performance.now() < deadline ) {
			await new Promise( resolve => setTimeout( resolve, 100 ) );
			unwatched = read();
		}
		return unwatched;
	}, ENTRANCE_WATCH_TIMEOUT_MS ), ENTRANCE_WATCH_TIMEOUT_MS + evaluateTimeoutMs );
}

export async function stampViewportEntrances( page: Page, evaluateTimeoutMs = 5_000 ): Promise<void> {
	await withEvaluateTimeout( page.evaluate( () => {
		( window as typeof window & { __dlaEntrances?: { stamp(): void } } ).__dlaEntrances?.stamp();
	} ), evaluateTimeoutMs );
}

/** Independent source navigations prove startup at each actual profile/canvas.
 * Stable source IDs are a bounded binding; ambiguous/unidentified targets do not
 * gain startup evidence. Session credentials never enter the portable payload.
 */
export async function collectViewportEntranceStartup( source: Page, capture: Page, evaluateTimeoutMs = 5_000 ): Promise<EntranceStartupSnapshot> {
	const snapshot = await withEvaluateTimeout( source.evaluate( () => ( { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight,
		states: ( window as typeof window & { __dlaEntrances?: { startup: Array<{ id: string; started: boolean }> } } ).__dlaEntrances?.startup ?? [],
	} ) ), evaluateTimeoutMs );
	await withEvaluateTimeout( capture.evaluate( snapshot => {
		const observer = ( window as typeof window & { __dlaEntrances?: { startupContexts?: Record<string, Array<{ width: number; height: number; started: boolean }>> } } ).__dlaEntrances;
		if ( ! observer ) return;
		const contexts = observer.startupContexts ??= {};
		for ( const state of snapshot.states ) {
			if ( Array.from( document.querySelectorAll( '[id]' ) ).filter( node => node.id === state.id ).length !== 1 ) continue;
			const poses = contexts[ state.id ] ??= [];
			const previous = poses.find( pose => pose.width === snapshot.width && pose.height === snapshot.height );
			if ( previous && previous.started !== state.started ) {
				document.getElementById( state.id )?.setAttribute( 'data-blocks-engine-capture-viewport-entrance-loss', 'Source startup context has conflicting observations' );
				continue;
			}
			if ( ! previous ) poses.push( { width: snapshot.width, height: snapshot.height, started: state.started } );
		}
	}, snapshot ), evaluateTimeoutMs );
	return snapshot;
}

/** How many canvases the document's best-observed CSS entrance knows; undefined without one. */
export function viewportEntranceStartupCanvases( $: cheerio.CheerioAPI ): number | undefined {
	const counts = $( `[${ VIEWPORT_ENTRANCE_ATTRIBUTE }]` ).toArray().flatMap( element => {
		const state = parseViewportEntranceState( $( element ).attr( VIEWPORT_ENTRANCE_ATTRIBUTE ) );
		return state?.cssAnimations ? [ state.startupContexts?.length ?? 0 ] : [];
	} );
	return counts.length ? Math.max( ...counts ) : undefined;
}

/**
 * Add observed startup poses to a captured document's CSS entrances. A snapshot
 * replaces the pose the document holds for the same canvas: without snapshots,
 * capture stamps its own page's pose, which the reference cell supersedes.
 */
export function withStartupContexts( html: string, snapshots: readonly EntranceStartupSnapshot[] ): string {
	if ( ! snapshots.length ) return html;
	const $ = cheerio.load( html );
	const ids = new Map<string, number>();
	$( '[id]' ).each( ( _, element ) => { const id = $( element ).attr( 'id' )!; ids.set( id, ( ids.get( id ) ?? 0 ) + 1 ); } );
	let changed = false;
	$( `[${ VIEWPORT_ENTRANCE_ATTRIBUTE }]` ).each( ( _, element ) => {
		const id = $( element ).attr( 'id' );
		const state = parseViewportEntranceState( $( element ).attr( VIEWPORT_ENTRANCE_ATTRIBUTE ) );
		if ( ! id || ids.get( id ) !== 1 || ! state?.cssAnimations ) return;
		const contexts = [ ...state.startupContexts ?? [] ];
		for ( const { width, height, states } of snapshots ) {
			const observed = states.find( candidate => candidate.id === id );
			if ( ! observed ) continue;
			const known = contexts.findIndex( pose => pose.width === width && pose.height === height );
			if ( known !== -1 && contexts[ known ].started === observed.started ) continue;
			contexts.splice( known === -1 ? contexts.length : known, known === -1 ? 0 : 1, { width, height, started: observed.started } );
			changed = true;
		}
		if ( ! contexts.length ) return;
		state.startupContexts = contexts;
		$( element ).attr( VIEWPORT_ENTRANCE_ATTRIBUTE, JSON.stringify( state ) );
	} );
	return changed ? $.html() : html;
}

/** Replay the observed state switch; authored CSS owns time, easing and reduced motion. */
function replayViewportEntrances(): void {
	const named = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	named.__name ??= fn => fn;
	const reduced = matchMedia( '(prefers-reduced-motion: reduce)' );
	// Engines enumerate a keyframe's properties in different orders (Chromium
	// changed it between releases), so the binding compares values, not order.
	// Lengths serialize at engine precision (177.140625px reads back as 177.141px,
	// a compiled 177.14px as 177.14px), so numbers compare at two decimals.
	const precise = ( number: number ) => Math.round( number * 100 ) / 100;
	const signature = ( value: unknown ) => JSON.stringify( value, ( _key, field: unknown ) => field && typeof field === 'object' && ! Array.isArray( field )
		? Object.fromEntries( Object.entries( field ).sort( ( [ left ], [ right ] ) => left < right ? -1 : left > right ? 1 : 0 ) )
		: typeof field === 'number' ? precise( field ) : typeof field === 'string' ? field.replace( /\d*\.\d+/g, number => String( precise( Number( number ) ) ) ) : field );
	const replay = () => {
		for ( const element of document.querySelectorAll( '[data-blocks-engine-capture-viewport-entrance]' ) ) {
			const state = JSON.parse( element.getAttribute( 'data-blocks-engine-capture-viewport-entrance' )! ) as EntranceState;
			if ( element.closest( '[data-blocks-engine-capture-device-document]' ) && ! element.getClientRects().length ) continue;
			const apply = ( pose: 'before' | 'after' ) => {
				for ( const [ name, values ] of Object.entries( state.attributes ) ) {
					const value = values[ pose ];
					if ( value === null ) element.removeAttribute( name );
					else element.setAttribute( name, value );
				}
			};
			// An entrance the source plays only on some devices settles on the others.
			const selected = document.documentElement.getAttribute( 'data-blocks-engine-capture-selected-document' );
			const offDevice = Array.isArray( state.devices ) && selected !== null && ! state.devices.includes( selected );
			if ( reduced.matches || ! window.IntersectionObserver || offDevice ) { apply( 'after' ); continue; }
			apply( 'before' );
			const inline = ( element as HTMLElement ).style;
			// The shorthand reads empty when only a longhand is inline, and removing it
			// clears them all: a staggered card keeps its `transition-delay` this way.
			const authored = element.getAttribute( 'style' );
			if ( ! state.cssAnimations ) inline.setProperty( 'transition', 'none', 'important' );
			// Establish the pending pose before the observer can switch it; this creates
			// real CSS transitions even for entrances already in the initial viewport.
			getComputedStyle( element ).opacity;
			if ( ! state.cssAnimations ) {
				if ( authored === null ) element.removeAttribute( 'style' );
				else element.setAttribute( 'style', authored );
			}
			let running = false, complete = false;
			// A lost lifecycle settles on the after pose: the before pose is a
			// hidden pending state, and nothing will ever play it to completion.
			const lose = ( reason: string ) => {
				element.setAttribute( 'data-blocks-engine-capture-viewport-entrance-loss', reason );
				observer.disconnect(); running = false; complete = true; apply( 'after' );
			};
			// Keyframes that read a property the source measured (an edge slide's
			// `100vw - var(--motion-left)`) resolve to other lengths at each canvas.
			const bound = ( value: unknown ) => state.customProperties?.length ? signature( value ).replace( /-?\d+(?:\.\d+)?px/g, 'px' ) : signature( value );
			const start = () => {
				if ( running || complete ) return;
				const effects = element.getAnimations().filter( ( animation ): animation is CSSAnimation => animation instanceof CSSAnimation &&
					animation.timeline === document.timeline && state.cssAnimations!.some( binding => binding.name === animation.animationName ) );
				const signatures = effects.map( effect => bound( { name: effect.animationName, timing: effect.effect?.getTiming(), frames: ( effect.effect as KeyframeEffect ).getKeyframes() } ) ).sort();
				if ( JSON.stringify( signatures ) !== JSON.stringify( state.cssAnimations!.map( binding => bound( binding ) ).sort() ) ||
					effects.some( effect => effect.playState !== 'paused' || effect.currentTime !== 0 ) ) {
					lose( 'authored paused CSS animation binding changed' ); return;
				}
				running = true;
				effects.forEach( effect => effect.play() );
				void Promise.all( effects.map( effect => effect.finished ) ).then( () => {
					apply( 'after' ); complete = true; running = false;
					if ( ! state.repeat ) observer.unobserve( element );
				}, () => lose( 'CSS entrance completion was interrupted' ) );
			};
			const observer = new IntersectionObserver( entries => {
				for ( const entry of entries ) {
					if ( entry.isIntersecting && ( ! state.cssAnimations || entry.intersectionRatio >= state.threshold[ 0 ] ) ) {
						if ( state.cssAnimations ) start();
						else { apply( 'after' ); if ( ! state.repeat ) observer.unobserve( element ); }
					} else if ( ! entry.isIntersecting && state.repeat && ! running &&
						( ! state.repeatSides || state.repeatSides.includes( entry.boundingClientRect.top >= ( entry.rootBounds?.top ?? 0 ) ? 'below' : 'above' ) ) ) { apply( 'before' ); complete = false; }
				}
			}, { rootMargin: state.rootMargin, threshold: state.threshold } );
			observer.observe( element );
			if ( state.repeat ) {
				// A scroll jump can cross the entire viewport with ratio zero at both
				// ends. IO then emits no entry; re-arm it when the outside side changes.
				const side = () => {
					const box = element.getBoundingClientRect();
					return box.bottom <= 0 ? 'above' : box.top >= innerHeight ? 'below' : undefined;
				};
				let previousSide = side();
				addEventListener( 'scroll', () => {
					const currentSide = side();
					if ( previousSide && currentSide && previousSide !== currentSide ) {
						observer.unobserve( element ); observer.observe( element );
					}
					previousSide = currentSide;
				}, { passive: true } );
			}
			if ( state.cssAnimations && state.startupContexts ) {
				const startup = state.startupContexts.find( pose => pose.width === document.documentElement.clientWidth && pose.height === document.documentElement.clientHeight );
				if ( startup?.started ) start();
				else if ( ! startup ) element.setAttribute( 'data-blocks-engine-capture-viewport-entrance-loss', 'CSS startup context was not observed' );
			}
			reduced.addEventListener( 'change', event => {
				if ( event.matches ) { observer.disconnect(); apply( 'after' ); }
			} );
		}
	};
	// A stylesheet whose media a script switches on does not hold this script
	// back. Until it applies there is no animation to bind and no final layout to
	// observe, and an entrance started now would be lost for good.
	const loading = document.readyState === 'complete' ? [] : Array.from( document.querySelectorAll<HTMLLinkElement>( 'link[rel~="stylesheet"][href]' ) )
		.filter( link => ! link.sheet && ! link.disabled && matchMedia( link.media || 'all' ).matches );
	if ( ! loading.length ) { replay(); return; }
	void Promise.race( [
		Promise.all( loading.map( link => new Promise( resolve => { link.addEventListener( 'load', resolve ); link.addEventListener( 'error', resolve ); } ) ) ),
		// A sheet that failed before this script ran sends no further event.
		new Promise( resolve => addEventListener( 'load', resolve ) ),
		new Promise( resolve => setTimeout( resolve, 3_000 ) ),
	] ).then( replay );
}

/**
 * One device's lifecycle without what its own canvas measured. A runtime that
 * measures an entrance into inline custom properties (a glide's distance to the
 * edge) resolves the same keyframes to other lengths on each device, and the
 * replay binds those frames whatever their lengths. A `style` whose two poses
 * differ only in serialized precision switches nothing: it is each device's
 * inline style, which the assembly keeps per device.
 */
function deviceIndependentLifecycle( { attributes, cssAnimations, ...state }: EntranceState, measured: boolean ) {
	const { style, ...switched } = attributes;
	const precise = ( value: string | null ) => ( value ?? '' ).replace( /\d*\.\d+/g, number => String( Math.round( Number( number ) * 100 ) / 100 ) );
	const constant = style && precise( style.before ) === precise( style.after ) && Object.keys( switched ).length > 0;
	return { ...state, attributes: constant ? switched : attributes,
		cssAnimations: measured ? JSON.stringify( cssAnimations ).replace( /-?\d+(?:\.\d+)?px/g, 'px' ) : cssAnimations };
}

/**
 * Combine only equivalent lifecycles with nonconflicting observed canvas sizes.
 * With a device scope, an entrance one side's devices never play keeps
 * playing only on the devices that do, instead of conflicting, and one whose
 * devices differ only in what each canvas measured stays one entrance.
 */
export function mergeViewportEntranceStates( left: string | undefined, right: string | undefined, scope?: EntranceDeviceScope ): string | undefined {
	const a = parseViewportEntranceState( left ), b = parseViewportEntranceState( right );
	const scoped = ( state: EntranceState, devices: string[] ) => {
		const { devices: _devices, ...rest } = state;
		return JSON.stringify( scope!.all.every( device => devices.includes( device ) ) ? rest : { ...rest, devices: scope!.all.filter( device => devices.includes( device ) ) } );
	};
	if ( scope && left === undefined && a === undefined && b ) return scoped( b, b.devices ?? scope.right );
	if ( scope && right === undefined && b === undefined && a ) return scoped( a, a.devices ?? scope.left );
	if ( ! a || ! b ) return undefined;
	const { startupContexts: aContexts, devices: aDevices, repeatSides: aSides, customProperties: aProperties, ...aLifecycle } = a;
	const { startupContexts: bContexts, devices: bDevices, repeatSides: bSides, customProperties: bProperties, ...bLifecycle } = b;
	// Devices can start one entrance at slightly different shares of the element
	// in view. Within its first quarter that start looks the same, and the lower
	// share reaches the content on both.
	const starts = [ aLifecycle, bLifecycle ].flatMap( state => state.threshold.length === 1 && ! state.repeat ? state.threshold : [] );
	if ( scope && starts.length === 2 && Math.max( ...starts ) <= 0.25 ) aLifecycle.threshold = bLifecycle.threshold = [ Math.min( ...starts ) ];
	let lifecycle = aLifecycle;
	if ( ! isDeepStrictEqual( aLifecycle, bLifecycle ) ) {
		if ( ! scope || ! aLifecycle.cssAnimations || ! bLifecycle.cssAnimations ) return undefined;
		const measured = Boolean( aProperties?.length && bProperties?.length );
		const shared = deviceIndependentLifecycle( aLifecycle, measured );
		if ( ! isDeepStrictEqual( shared, deviceIndependentLifecycle( bLifecycle, measured ) ) ) return undefined;
		lifecycle = { ...aLifecycle, attributes: shared.attributes };
	}
	if ( ! scope && ! isDeepStrictEqual( aDevices, bDevices ) ) return undefined;
	const contexts: NonNullable<EntranceState['startupContexts']> = [];
	for ( const context of [ ...( aContexts ?? [] ), ...( bContexts ?? [] ) ] ) {
		const previous = contexts.find( pose => pose.width === context.width && pose.height === context.height );
		if ( previous && previous.started !== context.started ) return undefined;
		if ( ! previous ) contexts.push( context );
	}
	// Missing side evidence retains the legacy two-sided lifecycle.
	const repeatSides = aSides && bSides ? [ ...new Set( [ ...aSides, ...bSides ] ) ].sort() : undefined;
	const customProperties = [ ...new Set( [ ...( aProperties ?? [] ), ...( bProperties ?? [] ) ] ) ].sort();
	const merged = { ...lifecycle, ...( repeatSides ? { repeatSides } : {} ), ...( aContexts || bContexts ? { startupContexts: contexts } : {} ),
		...( customProperties.length ? { customProperties } : {} ) };
	return scope ? scoped( merged, [ ...( aDevices ?? scope.left ), ...( bDevices ?? scope.right ) ] ) : JSON.stringify( { ...merged, ...( aDevices ? { devices: aDevices } : {} ) } );
}

type ElementAttributes = Record<string, string | undefined>;
const poseValue = ( name: string, value: string | null | undefined ) => name === 'class' ? ( value ?? '' ).split( /\s+/ ).filter( Boolean ).sort().join( ' ' ) : value ?? null;

/** Whether evidence switches classes or data attributes only, so it holds nothing one canvas measured. */
function switchesTokensOnly( state: EntranceState | undefined ): boolean {
	return ! state || ! state.cssAnimations && ! state.attributes.style;
}

/**
 * Whether two captures of one element switch different classes or data
 * attributes on entry, or only one of them switches any. Inline styles are left
 * out: they carry each viewport's own measurements.
 *
 * Captures that rest alike, past the hidden pose, do not differ: one of them
 * only missed the switch, or read it after the source had cleaned it up.
 */
export function entrancePosesDiffer( left: ElementAttributes, right: ElementAttributes ): boolean {
	const rawA = left[ VIEWPORT_ENTRANCE_ATTRIBUTE ], rawB = right[ VIEWPORT_ENTRANCE_ATTRIBUTE ];
	const a = parseViewportEntranceState( rawA ), b = parseViewportEntranceState( rawB );
	// Evidence that does not parse says nothing about what the element switches.
	if ( ( rawA !== undefined && ! a ) || ( rawB !== undefined && ! b ) ) return false;
	const switched = ( state: EntranceState | undefined ) => Object.entries( state?.attributes ?? {} ).filter( ( [ name ] ) => name !== 'style' ).sort( ( [ x ], [ y ] ) => x < y ? -1 : 1 );
	const poses = ( state: EntranceState | undefined ) => switched( state ).map( ( [ name, { before, after } ] ) => [ name, poseValue( name, before ), poseValue( name, after ) ] );
	if ( isDeepStrictEqual( poses( a ), poses( b ) ) ) return false;
	if ( ! switchesTokensOnly( a ) || ! switchesTokensOnly( b ) ) return true;
	const restsAlike = [ 'style', ...switched( a ).map( ( [ name ] ) => name ), ...switched( b ).map( ( [ name ] ) => name ) ]
		.every( name => poseValue( name, left[ name ] ) === poseValue( name, right[ name ] ) );
	const hidden = [ a, b ].some( state => state && switched( state ).every( ( [ name, { before } ] ) => poseValue( name, left[ name ] ) === poseValue( name, before ) ) );
	return ! restsAlike || hidden;
}

/** The entrance one shared element replays when only `other` recorded it. */
export function adoptableEntrance( own: ElementAttributes, other: ElementAttributes ): string | undefined {
	if ( own[ VIEWPORT_ENTRANCE_ATTRIBUTE ] !== undefined ) return undefined;
	const raw = other[ VIEWPORT_ENTRANCE_ATTRIBUTE ];
	const state = parseViewportEntranceState( raw );
	return state && switchesTokensOnly( state ) ? raw : undefined;
}

/** The entrance replay sets the whole `class`, so a class the assembly adds has to be in both poses. */
export function entranceWithClass( raw: string, token: string ): string {
	const state = parseViewportEntranceState( raw );
	const poses = state?.attributes.class;
	if ( ! state || ! poses ) return raw;
	const add = ( value: string | null ) => `${ value ?? '' } ${ token }`.trim();
	return JSON.stringify( { ...state, attributes: { ...state.attributes, class: { before: add( poses.before ), after: add( poses.after ) } } } );
}

/** Whether an element's entrance evidence is absent or well formed. */
export function usableViewportEntrance( raw: string | undefined ): boolean {
	return raw === undefined || parseViewportEntranceState( raw ) !== undefined;
}

function parseViewportEntranceState( raw: string | undefined ): EntranceState | undefined {
	try {
		const state: EntranceState = JSON.parse( raw! );
		if ( ! state ) return undefined;
		return validViewportEntranceState( state ) ? state : undefined;
	} catch { return undefined; }
}

function validViewportEntranceState( state: EntranceState ): boolean {
	return ! ( typeof state.rootMargin !== 'string' || ! /^-?\d+(?:\.\d+)?(?:px|%)(?:\s+-?\d+(?:\.\d+)?(?:px|%)){0,3}$/.test( state.rootMargin ) || ! Array.isArray( state.threshold ) || ! state.threshold.length ||
		state.threshold.some( value => typeof value !== 'number' || value < 0 || value > 1 ) ||
		typeof state.repeat !== 'boolean' ||
		( state.customProperties !== undefined && ( ! Array.isArray( state.customProperties ) || state.customProperties.some( name => typeof name !== 'string' || ! name.startsWith( '--' ) || name.length < 3 ) ) ) ||
		( state.repeatSides !== undefined && ( ! state.repeat || ! Array.isArray( state.repeatSides ) || ! state.repeatSides.length ||
			new Set( state.repeatSides ).size !== state.repeatSides.length || state.repeatSides.some( side => side !== 'above' && side !== 'below' ) ) ) || ! state.attributes || Object.keys( state.attributes ).length === 0 ||
		( state.cssAnimations !== undefined && ( state.threshold.length !== 1 || ! Array.isArray( state.cssAnimations ) || ! state.cssAnimations.length || state.cssAnimations.length > 32 ||
			state.cssAnimations.some( binding => ! binding || typeof binding.name !== 'string' || ! binding.name || ! binding.timing || ! Array.isArray( binding.frames ) ) ) ) ||
		( state.devices !== undefined && ( ! Array.isArray( state.devices ) || ! state.devices.length || state.devices.some( device => typeof device !== 'string' || ! /^[a-z][a-z0-9_-]{0,63}$/.test( device ) ) ) ) ||
		( state.startupContexts !== undefined && ( ! Array.isArray( state.startupContexts ) || state.startupContexts.some( pose => ! pose || ! Number.isFinite( pose.width ) || ! Number.isFinite( pose.height ) || typeof pose.started !== 'boolean' ) ) ) ||
		Object.entries( state.attributes ).some( ( [ name, values ] ) =>
			! /^(class|style|data-[a-z0-9_.:-]+)$/.test( name ) || name.startsWith( 'data-blocks-engine-capture-' ) ||
			! values || [ values.before, values.after ].some( value => value !== null && ( typeof value !== 'string' ||
				( name === 'style' && /expression\s*\(|-moz-binding|url\s*\(\s*["']?\s*(?:javascript|vbscript|data:text\/html)/i.test( value ) ) ) )
		) );
}

export function withViewportEntrances( html: string ): string {
	if ( ! html.includes( VIEWPORT_ENTRANCE_ATTRIBUTE ) ) return html;
	const $ = cheerio.load( html );
	let count = 0;
	$( `[${ VIEWPORT_ENTRANCE_ATTRIBUTE }]` ).each( ( _, element ) => {
		const node = $( element );
		const state = parseViewportEntranceState( node.attr( VIEWPORT_ENTRANCE_ATTRIBUTE ) );
		if ( state ) {
			count++;
			for ( const [ name, values ] of Object.entries( state.attributes ) ) {
				if ( values.after === null ) node.removeAttr( name );
				else node.attr( name, values.after );
			}
		} else { node.removeAttr( VIEWPORT_ENTRANCE_ATTRIBUTE ); node.attr( 'data-blocks-engine-capture-viewport-entrance-loss', 'Invalid viewport entrance evidence' ); }
	} );
	$( 'script[data-blocks-engine-capture-viewport-entrances]' ).remove();
	if ( count ) $( 'body' ).append( `<script data-blocks-engine-capture-viewport-entrances>(${ replayViewportEntrances.toString() })();</script>` );
	return $.html();
}
