import type { Page } from 'playwright';

export type LoadStyleSample = Array< { selector: string; identity: string; declarations: string[] } >;

/** Read only declarations changed by script, not width-dependent server styles. */
export async function readLoadStyleSample( page: Page ): Promise< LoadStyleSample > {
	return page.evaluate( key => {
		const writes = ( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( key ) ];
		if ( ! writes ) return [];
		const before = document.createElement( 'div' ).style;
		const result: LoadStyleSample = [];
		for ( const element of document.querySelectorAll< HTMLElement >( 'body[style],body [style]' ) ) {
			const original = writes.originalStyle( element );
			if ( original === undefined || ! element.style ) continue;
			before.cssText = original ?? '';
			const declarations = Array.from( element.style ).flatMap( property => {
				const value = element.style.getPropertyValue( property );
				const priority = element.style.getPropertyPriority( property );
				if ( value === before.getPropertyValue( property ) && priority === before.getPropertyPriority( property ) ) return [];
				if ( property === 'transform' && writes.movingTransform( element ) ) return [];
				return [ `${ property }:${ value }${ priority ? '!important' : '' }` ];
			} );
			if ( ! declarations.length ) continue;
			const parts: string[] = [];
			for ( let node: Element | null = element; node && node !== document.body; node = node.parentElement ) {
				let position = 1;
				for ( let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling ) {
					if ( sibling.localName === node.localName ) position++;
				}
				parts.unshift( `${ CSS.escape( node.localName ) }:nth-of-type(${ position })` );
			}
			result.push( {
				selector: [ 'body', ...parts ].join( ' > ' ),
				identity: JSON.stringify( [ element.id, [ ...element.classList ].sort().join( ' ' ), ( element.textContent ?? '' ).trim().slice( 0, 160 ) ] ),
				declarations,
			} );
		}
		return result;
	}, RUNTIME_STYLE_WRITES_KEY );
}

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
	/** Inline attribute before the first observed write, or undefined if untouched. */
	originalStyle( element: Element ): string | null | undefined;
	/** Script registered something that can react to a viewport change. */
	viewportReactive(): boolean;
	/** Distinct inline transforms written without an intervening viewport resize or scroll. */
	movingTransform( element: Element ): boolean;
	/** Drain and begin/end style-mutation evidence for a height-only probe. */
	heightProbe( active: boolean ): Element[];
	/**
	 * Source sheet text at load and the width it was written for; null before
	 * the first resize. A sheet inserted at another width reads as empty.
	 */
	loadSheets(): { width: number; sheets: Array< [ HTMLStyleElement, string ] > } | null;
}

export function observeRuntimeStyleWrites(): void {
	const key = Symbol.for( 'data-liberation.runtime-style-writes' );
	if ( key in window ) return;
	const styled = new WeakMap< Node, string | null >();
	const inserted = new WeakSet< Node >();
	const movingTransforms = new WeakSet< Element >();
	let transforms = new WeakMap< Element, string >();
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
		loadSheets ??= [ ...document.querySelectorAll( 'style' ) ].map( style => [ style, style.textContent ?? '' ] );
	}, { once: true } );
	const record = ( mutations: MutationRecord[] ) => {
		// Start a new observation window on resize, before its delayed handlers
		// write geometry. The first write is layout; another distinct transform
		// at this same viewport is motion, not a width sample. A scroll-linked
		// transform (parallax) is a function of the scroll offset, so capture's
		// own lazy-load sweep starts a new window too: only a rewrite at the same
		// viewport and offset is time-driven motion.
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
				if ( ! styled.has( mutation.target ) ) styled.set( mutation.target, mutation.oldValue );
				if ( mutation.target instanceof HTMLElement ) {
					// A batch can contain several writes to one style attribute.
					const next = mutations.slice( index + 1 ).find( entry => entry.type === 'attributes' && entry.target === mutation.target );
					declaration.cssText = next ? next.oldValue ?? '' : mutation.target.getAttribute( 'style' ) ?? '';
					const value = declaration.transform;
					declaration.cssText = mutation.oldValue ?? '';
					if ( declaration.transform !== value ) {
						const previous = transforms.get( mutation.target );
						if ( previous !== undefined && previous !== value ) movingTransforms.add( mutation.target );
						transforms.set( mutation.target, value );
					}
				}
				if ( mutation.target instanceof Element ) heightProbe?.add( mutation.target );
			}
			else if ( ready ) mutation.addedNodes.forEach( node => inserted.add( node ) );
		}
	};
	const observer = new MutationObserver( record );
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
		originalStyle( element ) {
			record( observer.takeRecords() );
			return styled.get( element );
		},
		movingTransform( element ) {
			record( observer.takeRecords() );
			return movingTransforms.has( element );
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
