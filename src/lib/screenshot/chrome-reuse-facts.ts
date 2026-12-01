// src/lib/screenshot/chrome-reuse-facts.ts
//
// In-page collectors for shared-chrome reuse. Each exported function is
// serialized into the page by page.evaluate / JSHandle.evaluate, so it must
// stay self-contained: no imported values or outer bindings. Collectors read
// chrome roots, their elements and computed styles, resolve selectors, and
// write the marks Node decided on; they return plain facts. Every decision
// (signatures, id labels, style hashes, matching, anchoring verdicts) is in
// chrome-reuse-decisions.ts and runs in Node between two evaluates.
// The chrome roots and their element lists stay in the page, on the probe
// object `createChromeLandmarkProbe` returns as a JSHandle; collectors
// receive that handle as their receiver, never nested in an argument object,
// because the capture's probe realm resolves handles only at the top level.

import type { ChromeAnchor } from './chrome-reuse-decisions.js';

export interface ChromeLandmarkProbe {
	/** Landmarks, then builder chrome roots, in that order. */
	roots: Element[];
	/** A builder chrome root's tag-and-class selector. */
	identities: Map< Element, string >;
	/** Each root's kept elements, root first, in document order: filled by `readChromeRootFacts`. */
	elements: Element[][];
}

/** One kept element of a chrome root. */
export interface ChromeElementFact {
	/** Lowercase tag name. */
	tag: string;
	/** Position path below the root (`/0/2`); empty for the root itself. */
	path: string;
	/** Each signature attribute's value, in the order requested; empty when absent. */
	attributes: string[];
	classes: string[];
}

/** What one chrome root holds, read before any decision. */
export interface ChromeRootFact {
	elements: ChromeElementFact[];
	/** Normalized text node values, in document order. */
	text: string[];
	/** Positions in `elements` inside the current-route item. */
	current: number[];
	prefixes: [ string, string, string ];
	label: string;
	identity?: string;
	/** Index of the containing landmark among the roots, or -1. */
	parent: number;
}

/** One element's computed style: the values of each requested property, per painted pseudo. */
export interface ChromeStyleFact {
	rendersText: boolean;
	/** Absolutely positioned against a containing block outside the root. */
	insetsFromPage: boolean;
	/** `''` for the element, then `::before`/`::after` when they paint content. */
	pseudos: Array< { pseudo: '' | '::before' | '::after'; values: string[] } >;
}

/** The page's chrome landmarks and builder roots, as one probe the other collectors receive. */
export function createChromeLandmarkProbe( args: { selector: string; builderRoots: string[] } ): ChromeLandmarkProbe {
	// tsx instruments nested functions with __name(); the built bundle does not.
	const globalWithName = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	if ( typeof globalWithName.__name === 'undefined' ) globalWithName.__name = ( fn ) => fn;
	const skipped = new Set( [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE' ] );
	const landmarks = Array.from( document.querySelectorAll( args.selector ) )
		.filter( element => ! element.closest( 'script,style,noscript,template' ) && ! skipped.has( element.tagName ) );
	const identities = new Map< Element, string >();
	for ( const identity of args.builderRoots ) {
		const found = Array.from( document.querySelectorAll( identity ) ).filter( element => ! element.closest( args.selector ) && ! element.querySelector( args.selector ) );
		for ( const element of found ) if ( ! found.some( other => other !== element && other.contains( element ) ) && ! identities.has( element ) ) identities.set( element, identity );
	}
	return { roots: [ ...landmarks, ...identities.keys() ], identities, elements: [] };
}

/** Each root's structure, text and current-route item, and the page URL without its fragment. */
export function readChromeRootFacts( probe: ChromeLandmarkProbe, args: { selector: string; attributes: string[] } ): { page: string; roots: ChromeRootFact[] } {
	const skipped = new Set( [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE' ] );
	const kept = ( element: Element ) => ! skipped.has( element.tagName );
	const roots = probe.roots.map( ( root, rootIndex ) => {
		const elements: Element[] = [];
		const facts: ChromeElementFact[] = [];
		const text: string[] = [];
		const collect = ( element: Element, path: string ) => {
			elements.push( element );
			facts.push( {
				tag: element.tagName.toLowerCase(),
				path,
				attributes: args.attributes.map( name => element.getAttribute( name ) ?? '' ),
				classes: Array.from( element.classList ),
			} );
			let position = 0;
			for ( const child of Array.from( element.childNodes ) ) {
				if ( child.nodeType === Node.TEXT_NODE ) {
					const value = ( child.textContent ?? '' ).replace( /\s+/g, ' ' ).trim();
					if ( value ) text.push( value );
				} else if ( child instanceof Element && kept( child ) ) collect( child, `${ path }/${ position++ }` );
			}
		};
		collect( root, '' );
		probe.elements[ rootIndex ] = elements;
		const currentItems = Array.from( root.querySelectorAll( '[aria-current]:not([aria-current="false"])' ) );
		if ( root.matches( '[aria-current]:not([aria-current="false"])' ) ) currentItems.push( root );
		const current = elements.flatMap( ( element, index ) => currentItems.some( item => item.contains( element ) ) ? [ index ] : [] );
		const role = root.getAttribute( 'role' );
		return {
			elements: facts,
			text,
			current,
			prefixes: [
				window.__dlaPage.selectorPath( root, { stop: document.body, prefix: 'body > ', index: 'if-repeated' } ),
				window.__dlaPage.selectorPath( root, { stop: document.body, prefix: 'body > ' } ),
				window.__dlaPage.selectorPath( root, { stop: document.body, prefix: 'body > ', id: 'ancestor' } ),
			] as [ string, string, string ],
			label: `${ root.tagName.toLowerCase() }${ role ? `[role=${ role }]` : '' }${ root.classList[ 0 ] ? `.${ root.classList[ 0 ] }` : '' }`,
			identity: probe.identities.get( root ),
			parent: probe.roots.indexOf( root.parentElement?.closest( args.selector )! ),
		};
	} );
	return { page: location.href.split( '#' )[ 0 ]!, roots };
}

/**
 * Computed style of every element of the requested roots, read once per root
 * in document order: the element, the page-relative inset check, then its
 * painted pseudo elements.
 */
export function readChromeRootStyles( probe: ChromeLandmarkProbe, args: { roots: number[]; properties: string[] } ): ChromeStyleFact[][] {
	return args.roots.map( rootIndex => {
		const root = probe.roots[ rootIndex ]!;
		// A font family paints only text: whether an element renders text of its own.
		const rendersText = ( element: Element ) => /^(INPUT|TEXTAREA|SELECT|LI)$/.test( element.tagName )
			|| Array.from( element.childNodes ).some( child => child.nodeType === Node.TEXT_NODE && ( child.textContent ?? '' ).trim() );
		// An absolutely positioned element whose containing block lies outside
		// the root (a visually hidden label at its static position) resolves its
		// insets against the page around the chrome, not the chrome itself.
		const insetsFromPage = ( element: Element, own: CSSStyleDeclaration ) => {
			if ( element === root || own.position !== 'absolute' ) return false;
			for ( let node = element.parentElement; node; node = node.parentElement ) {
				const style = getComputedStyle( node );
				if ( style.position !== 'static' || style.transform !== 'none' || style.translate !== 'none' || style.rotate !== 'none' || style.scale !== 'none'
					|| style.perspective !== 'none' || style.filter !== 'none' || style.backdropFilter !== 'none' || style.containerType !== 'normal'
					|| /layout|paint|strict|content/.test( style.contain ) || /transform|perspective|filter/.test( style.willChange ) ) return false;
				if ( node === root ) return true;
			}
			return true;
		};
		return ( probe.elements[ rootIndex ] ?? [] ).map( element => {
			const own = getComputedStyle( element );
			const fact: ChromeStyleFact = { rendersText: rendersText( element ), insetsFromPage: insetsFromPage( element, own ), pseudos: [] };
			for ( const pseudo of [ '', '::before', '::after' ] as const ) {
				const style = pseudo ? getComputedStyle( element, pseudo ) : own;
				if ( pseudo && [ 'none', 'normal' ].includes( style.content ) ) continue;
				fact.pseudos.push( { pseudo, values: args.properties.map( name => style.getPropertyValue( name ) ) } );
			}
			return fact;
		} );
	} );
}

/** Mark every probed root with the chrome-root attribute (cleared by `clearChromeAttributes`). */
export function markChromeRoots( probe: ChromeLandmarkProbe, attribute: string ): void {
	for ( const root of probe.roots ) root.setAttribute( attribute, '' );
}

/**
 * For each trigger outside every landmark and outside page content, its
 * outermost ancestor below `body` that holds no page heading or main content,
 * named by tag and classes when that name is unique on this page.
 */
export function readBuilderChromeRoots( args: { selector: string; triggers: string[] } ): string[] {
	const content = 'h1,main,[role="main"]';
	const roots = new Set< string >();
	for ( const trigger of args.triggers ) {
		let element: Element | null = null;
		try { element = document.querySelector( trigger ); } catch { continue; }
		if ( ! element || element.closest( args.selector ) || element.closest( content ) ) continue;
		let root = element;
		while ( root.parentElement && root.parentElement !== document.body && ! root.parentElement.querySelector( content ) ) root = root.parentElement;
		if ( root.querySelector( args.selector ) || ! root.classList.length ) continue;
		const identity = root.tagName.toLowerCase() + Array.from( root.classList ).map( name => `.${ window.__dlaPage.cssEscape( name ) }` ).join( '' );
		if ( document.querySelectorAll( identity ).length === 1 ) roots.add( identity );
	}
	return [ ...roots ];
}

/** Where each selector resolves, relative to the chrome roots named by their positional selectors. */
export function readChromeAnchors( args: { roots: string[]; selectors: string[][] } ): ChromeAnchor[][] {
	const skipped = new Set( [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE' ] );
	type OutsideAnchorInPage = { id: string } | { path: number[] };
	type ChromeAnchorInPage = { root: number; path: number[] } | { outside: OutsideAnchorInPage } | 'document' | 'absent' | 'invalid';
	const kept = ( element: Element ) => ! skipped.has( element.tagName );
	const elements = args.roots.map( root => document.querySelector( root ) );
	const bodyPath = ( element: Element ): number[] => {
		const path: number[] = [];
		for ( let node: Element | null = element; node && node !== document.body; node = node.parentElement ) {
			if ( ! node.parentElement ) return path;
			path.unshift( Array.from( node.parentElement.children ).filter( kept ).indexOf( node ) );
		}
		return path;
	};
	const outside = ( element: Element ): { outside: OutsideAnchorInPage } => (
		{ outside: element.id ? { id: element.id } : { path: bodyPath( element ) } }
	);
	const anchor = ( selector: string ): ChromeAnchorInPage => {
		let element: Element | null;
		try {
			element = document.querySelector( selector );
		} catch {
			return 'invalid';
		}
		if ( ! element ) return 'absent';
		if ( element === document.body || element === document.documentElement ) return 'document';
		// Prefer the innermost landmark so nested fallback evidence has its own prefix.
		const root = elements.reduce( ( found, candidate, index ) => candidate?.contains( element ) ? index : found, -1 );
		if ( root < 0 ) return outside( element );
		const path: number[] = [];
		for ( let node: Element = element; node !== elements[ root ]; node = node.parentElement! ) {
			if ( ! kept( node ) ) return outside( element );
			path.unshift( Array.from( node.parentElement!.children ).filter( kept ).indexOf( node ) );
		}
		return { root, path };
	};
	return args.selectors.map( list => list.map( anchor ) );
}

/** Mark every element of the given roots as reused, then unmark the rejected triggers. */
export function markReusedChrome( args: { roots: string[]; rejected: string[]; attribute: string } ): void {
	for ( const selector of args.roots ) {
		const root = document.querySelector( selector );
		if ( ! root ) continue;
		for ( const element of [ root, ...Array.from( root.querySelectorAll( '*' ) ) ] ) element.setAttribute( args.attribute, '' );
	}
	// Invalid replay evidence still gets a fresh probe, as before.
	for ( const selector of args.rejected ) document.querySelector( selector )?.removeAttribute( args.attribute );
}

/** Remove the named attributes from every element. */
export function clearChromeAttributes( names: string[] ): void {
	for ( const name of names ) for ( const element of Array.from( document.querySelectorAll( `[${ name }]` ) ) ) element.removeAttribute( name );
}

/** The text of every readable stylesheet rule on the page. */
export function readStylesheetRules(): string[] {
	return Array.from( document.styleSheets ).flatMap( sheet => {
		try {
			return Array.from( sheet.cssRules ).map( rule => rule.cssText );
		} catch {
			return [];
		}
	} );
}
