import type { Page } from 'playwright';

/**
 * Records whether the source can produce width-dependent inline geometry.
 *
 * An inline declaration served in the markup only changes when script
 * rewrites it; media queries never touch the `style` attribute. Script can
 * rewrite it at load (observed as a `style` mutation, or as a node inserted
 * after DOMContentLoaded) or later, in response to a viewport change. The
 * second case is detected by observing every registration that can react to a
 * viewport change: window and visualViewport `resize`/`orientationchange`
 * listeners and handlers, `ResizeObserver`, and media query change listeners.
 *
 * It also keeps each source `<style>`'s text as the runtime left it at load,
 * read at the first viewport change before any page handler runs, and notes
 * every `<style>` inserted while the viewport was away from the load width.
 * A runtime whose output depends on resize history (a fitter that only ever
 * shrinks) cannot reproduce its load-time sheets once capture probes have
 * resized the page.
 *
 * Install with `addInitScript` before the source runs and read it through
 * `window[Symbol.for(RUNTIME_STYLE_WRITES_KEY)]`. When the tracker is absent,
 * callers must assume every inline style is runtime-written.
 */
export const RUNTIME_STYLE_WRITES_KEY = 'data-liberation.runtime-style-writes';

export interface RuntimeStyleWrites {
	/** Script wrote this element's inline style or created the element. */
	written( element: Element ): boolean;
	/** Script registered something that can react to a viewport change. */
	viewportReactive(): boolean;
	/** Distinct inline transforms written after layout settled, without an intervening viewport resize or scroll. Corrections made while the page loads are layout. A finished fade-in entrance is not motion. */
	movingTransform( element: Element ): boolean;
	/** Drain and begin/end style-mutation evidence for a height-only probe. */
	heightProbe( active: boolean ): Element[];
	/**
	 * Source sheet text at load and the width it was written for; null before
	 * the first resize. A sheet inserted at another width reads as empty.
	 */
	loadSheets(): { width: number; sheets: Array< [ HTMLStyleElement, string ] > } | null;
	/**
	 * Capture copied a sheet's applied rules into its text. If that text was
	 * still the load-time text, the copy becomes the load-time record: the old
	 * text never held rules the source added with `insertRule`.
	 */
	sheetTextSynced( style: HTMLStyleElement, before: string, after: string ): void;
}

export function observeRuntimeStyleWrites(): void {
	const key = Symbol.for( 'data-liberation.runtime-style-writes' );
	if ( key in window ) return;
	const styled = new WeakSet< Node >();
	const inserted = new WeakSet< Node >();
	const movingTransforms = new WeakSet< Element >();
	// Moved only while partly transparent: an entrance, once it is fully opaque.
	const fadingTransforms = new WeakSet< Element >();
	const translucent = ( style: CSSStyleDeclaration ) => style.opacity !== '' && Number( style.opacity ) < 1;
	let transforms = new WeakMap< Element, { value: string; settled: boolean } >();
	// First writes whose layout has not settled yet, awaiting a timer.
	let settling: Array< { settled: boolean } > = [];
	// Native timer: sources and later capture trackers may replace the global.
	const later = window.setTimeout.bind( window );
	/** How long a relayout may keep correcting an element after its first write. */
	const layoutSettleMs = 100;
	/** How long after `load` a page may still correct its first layout for a font or image that just arrived. */
	const loadSettleMs = 1000;
	// Corrections made while the page loads are layout however far apart they
	// are. The first resize ends this too, for a page whose `load` never fires.
	let loading = document.readyState !== 'complete';
	let transformWidth = innerWidth;
	let transformHeight = innerHeight;
	let transformScrollX = scrollX;
	let transformScrollY = scrollY;
	const declaration = document.createElement( 'div' ).style;
	let heightProbe: Set< Element > | null = null;
	let reactive = false;
	let ready = document.readyState !== 'loading';
	// Registered before any page script, so it runs before their resize handlers.
	const loadWidth = innerWidth;
	let loadSheets: Array< [ HTMLStyleElement, string ] > | null = null;
	const bornElsewhere = new Set< HTMLStyleElement >();
	window.addEventListener( 'resize', () => {
		loading = false;
		loadSheets ??= [ ...document.querySelectorAll( 'style' ) ].map( style => [ style, style.textContent ?? '' ] );
	}, { once: true } );
	// A timer, not a timestamp: passes in one task or frame stay one layout
	// however long a busy main thread takes to run them.
	const settle = () => {
		if ( loading || ! settling.length ) return;
		const written = settling;
		settling = [];
		later( () => {
			record( observer.takeRecords() );
			for ( let index = 0; index < written.length; index++ ) written[ index ]!.settled = true;
		}, layoutSettleMs );
	};
	const record = ( mutations: MutationRecord[] ) => {
		// Start a new observation window on resize, before its delayed handlers
		// write geometry. The first write is layout, and so are the corrections
		// a multi-pass layout makes right after it (place, measure, place again)
		// or while the page is still loading;
		// a distinct transform at this same viewport once that has settled is
		// motion, not a width sample. A scroll-linked transform (parallax) is a
		// function of the scroll offset, so capture's own lazy-load sweep starts a
		// new window too: only a rewrite at the same viewport and offset is
		// time-driven motion.
		if ( innerWidth !== transformWidth || innerHeight !== transformHeight ||
			scrollX !== transformScrollX || scrollY !== transformScrollY ) {
			transforms = new WeakMap();
			transformWidth = innerWidth;
			transformHeight = innerHeight;
			transformScrollX = scrollX;
			transformScrollY = scrollY;
		}
		// Index loop: pages may patch Array.prototype.entries in the main world.
		for ( let index = 0; index < mutations.length; index++ ) {
			const mutation = mutations[ index ];
			if ( innerWidth !== loadWidth ) {
				mutation.addedNodes.forEach( node => { if ( node instanceof HTMLStyleElement ) bornElsewhere.add( node ); } );
			}
			if ( mutation.type === 'attributes' ) {
				styled.add( mutation.target );
				if ( mutation.target instanceof HTMLElement ) {
					// A batch can contain several writes to one style attribute.
					const next = mutations.slice( index + 1 ).find( entry => entry.type === 'attributes' && entry.target === mutation.target );
					declaration.cssText = next ? next.oldValue ?? '' : mutation.target.getAttribute( 'style' ) ?? '';
					const value = declaration.transform;
					const fading = translucent( declaration );
					declaration.cssText = mutation.oldValue ?? '';
					if ( declaration.transform !== value ) {
						const previous = transforms.get( mutation.target );
						if ( previous ) {
							if ( previous.settled && previous.value !== value ) ( fading ? fadingTransforms : movingTransforms ).add( mutation.target );
							previous.value = value;
						} else {
							const written = { value, settled: false };
							transforms.set( mutation.target, written );
							settling.push( written );
						}
					}
				}
				if ( mutation.target instanceof Element ) heightProbe?.add( mutation.target );
			}
			else if ( ready ) mutation.addedNodes.forEach( node => inserted.add( node ) );
		}
		settle();
	};
	const observer = new MutationObserver( record );
	window.addEventListener( 'load', () => later( () => { loading = false; record( observer.takeRecords() ); }, loadSettleMs ), { once: true } );
	observer.observe( document, { subtree: true, childList: true, attributes: true, attributeFilter: [ 'style' ], attributeOldValue: true } );
	document.addEventListener( 'DOMContentLoaded', () => { record( observer.takeRecords() ); ready = true; }, { once: true } );

	const watchListeners = ( target: EventTarget | null | undefined, types: RegExp ) => {
		if ( ! target ) return;
		const add = target.addEventListener;
		Object.defineProperty( target, 'addEventListener', {
			configurable: true,
			writable: true,
			value( this: EventTarget, type: string, ...rest: unknown[] ) {
				if ( types.test( type ) ) reactive = true;
				return ( add as ( ...args: unknown[] ) => void ).call( this, type, ...rest );
			},
		} );
	};
	watchListeners( window, /^(resize|orientationchange)$/ );
	watchListeners( window.visualViewport, /^resize$/ );
	watchListeners( MediaQueryList.prototype, /^change$/ );
	const addListener = MediaQueryList.prototype.addListener;
	MediaQueryList.prototype.addListener = function ( this: MediaQueryList, ...args ) {
		reactive = true;
		return addListener.apply( this, args );
	};
	if ( window.ResizeObserver ) {
		const Native = window.ResizeObserver;
		window.ResizeObserver = class extends Native {
			constructor( callback: ResizeObserverCallback ) {
				reactive = true;
				super( callback );
			}
		};
	}

	const tracker: RuntimeStyleWrites = {
		written( element ) {
			record( observer.takeRecords() );
			if ( styled.has( element ) ) return true;
			for ( let node: Node | null = element; node; node = node.parentNode ) if ( inserted.has( node ) ) return true;
			return false;
		},
		movingTransform( element ) {
			record( observer.takeRecords() );
			return movingTransforms.has( element ) ||
				( fadingTransforms.has( element ) && translucent( ( element as HTMLElement ).style ) );
		},
		viewportReactive() {
			// Handler properties read as null (or undefined where unsupported) until set.
			return reactive || window.onresize != null || window.onorientationchange != null ||
				window.visualViewport?.onresize != null;
		},
		heightProbe( active ) {
			record( observer.takeRecords() );
			const changed = [ ...heightProbe ?? [] ];
			heightProbe = active ? new Set() : null;
			return changed;
		},
		loadSheets() {
			record( observer.takeRecords() );
			return loadSheets && { width: loadWidth, sheets: [ ...loadSheets, ...[ ...bornElsewhere ].map( style => [ style, '' ] as [ HTMLStyleElement, string ] ) ] };
		},
		sheetTextSynced( style, before, after ) {
			const entry = loadSheets?.find( ( [ recorded ] ) => recorded === style );
			if ( entry && entry[ 1 ] === before ) entry[ 1 ] = after;
		},
	};
	Object.defineProperty( window, key, { configurable: true, value: tracker } );
}

/**
 * Put source sheets back to the text the runtime wrote for this width at load.
 *
 * Capture probes resize the page before the document is serialized. A runtime
 * that rewrites its sheet on resize may not return to its load-time text at
 * the capture width (a fitter that only shrinks stays at the narrowest size it
 * visited), or may have created a sheet for a probe width that a visitor at
 * this width never gets. Applies only at the load width and to source sheets;
 * returns how many were restored.
 */
export async function restoreLoadTimeSheets( page: Page ): Promise< number > {
	return page.evaluate( key => {
		const record = ( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( key ) ]?.loadSheets();
		if ( ! record || innerWidth !== record.width ) return 0;
		let restored = 0;
		for ( const [ style, text ] of record.sheets ) {
			if ( ! style.isConnected || style.textContent === text ) continue;
			// Capture's own sheets (constructed-sheet copies, learned rules) are not source state.
			if ( style.getAttributeNames().some( name => name.startsWith( 'data-blocks-engine-capture-' ) ) ) continue;
			style.textContent = text;
			restored++;
		}
		return restored;
	}, RUNTIME_STYLE_WRITES_KEY );
}
