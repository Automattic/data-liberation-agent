// src/lib/screenshot/dialog-surface-facts.ts
//
// In-page collectors for finding the panel a trigger activation revealed
// (`firstNewVisibleDialog` in interaction-capture.ts). Each function is
// serialized into the page, so it stays self-contained: no imported values or
// outer bindings. `createDialogSurfaceProbe` returns one probe as a JSHandle;
// every collector receives it as the receiver and names elements by their
// index in `probe.elements`. Collectors only read the live document, except
// the capture collector, which marks and serializes the panel Node chose.
// Every choice and threshold is in dialog-surface-decisions.ts.
//
import type {
	DialogCaptureFacts,
	DialogCandidateFact,
	DialogControlledFact,
	DialogOffscreenFact,
	DialogRevealedFact,
	DialogRevealFact,
	DialogSurfaceFacts,
} from './dialog-surface-decisions.js';

export interface DialogSurfaceProbeOptions {
	/** Source of the portable-widget ownership predicate. */
	runtimeRoots: string;
	surfaceSelector: string;
	semanticSelector: string;
	triggerSelector: string;
	controlledDisclosure?: boolean;
}

export interface DialogSurfaceProbe {
	elements: Element[];
	ref( element: Element ): number;
	/** Visible and not owned by a portable runtime widget. */
	visible( element: Element ): boolean;
	/**
	 * The element that draws a popup: itself, or, when its own box is empty
	 * because its content is out of flow, its first visible fixed descendant.
	 */
	drawn( element: Element ): Element | undefined;
	/** Climb through wrappers the activation revealed: visible, not visible before, below body. */
	revealedRoot( element: Element ): Element;
	semanticSelector: string;
	surfaceSelector: string;
	triggerSelector: string;
	controlledDisclosure?: boolean;
}

export function createDialogSurfaceProbe( { runtimeRoots, surfaceSelector, semanticSelector, triggerSelector, controlledDisclosure }: DialogSurfaceProbeOptions ): DialogSurfaceProbe {
	const runtimeOwned = new Function( 'return (' + runtimeRoots + ')' )() as ( element: Element ) => boolean;
	const elements: Element[] = [];
	const refs = new Map< Element, number >();
	const visible = ( element: Element ) => ! runtimeOwned( element ) && window.__dlaPage.visible( element, { opacity: 'ancestors' } );
	return {
		elements, visible, semanticSelector, surfaceSelector, triggerSelector, controlledDisclosure,
		drawn: element => visible( element ) ? element : Array.from( element.querySelectorAll( '*' ) )
			.find( node => getComputedStyle( node ).position === 'fixed' && visible( node ) ),
		ref: element => {
			let ref = refs.get( element );
			if ( ref === undefined ) {
				ref = elements.push( element ) - 1;
				refs.set( element, ref );
			}
			return ref;
		},
		// Climb only through wrappers the activation revealed: a box that stays
		// zero-sized around fixed children (a Google Sites header) was never hidden.
		revealedRoot: element => {
			let root = element;
			while ( root.parentElement && root.parentElement !== document.body &&
				! root.parentElement.hasAttribute( 'data-lib-visible-before' ) && visible( root.parentElement ) ) root = root.parentElement;
			return root;
		},
	};
}

/** Read the trigger, its controlled elements, popup candidates and revealed or moved elements. */
export function collectDialogSurfaceFacts( probe: DialogSurfaceProbe ): DialogSurfaceFacts {
	const { visible, ref, semanticSelector } = probe;
	const trigger = document.querySelector( probe.triggerSelector );
	const marked = document.querySelector( '[data-lib-visible-before]' ) !== null;
	const facts: DialogSurfaceFacts = { triggerCollapsed: trigger?.getAttribute( 'aria-expanded' ) === 'false', marked, controlled: [], candidates: [], revealed: [], offscreen: [] };
	if ( facts.triggerCollapsed ) return facts;
	const spontaneous = ( globalThis as typeof globalThis & { __dlaSpontaneousPanels?: WeakSet< Element > } ).__dlaSpontaneousPanels;
	// Recorded by markInitialScrollClasses at load (initial-document.ts).
	const anchored = ( globalThis as typeof globalThis & { __dlaInitialAnchoredChrome?: { width: number; elements: WeakSet< Element > } } ).__dlaInitialAnchoredChrome;
	const restingChrome = anchored?.width === window.innerWidth ? anchored.elements : undefined;
	// A slide is revealed by its carousel, whenever autoplay advances, not by
	// an unrelated trigger. Evidence is ARIA carousel ancestry or a peer swap:
	// the item became visible while a like sibling visible before is now hidden.
	// Sibling inert/aria-hidden alone is not evidence: modals set it on open.
	const reveal = ( element: Element ): DialogRevealFact => {
		let changed = false, slideSet = false;
		for ( let node: Element | null = element; node && ! changed; node = node.parentElement ) changed = spontaneous?.has( node ) ?? false;
		for ( let node: Element | null = element; node && node !== document.body && ! slideSet; node = node.parentElement ) {
			if ( node.matches( '[aria-roledescription="carousel" i],[aria-roledescription="slide" i]' ) ) slideSet = true;
			else if ( marked && ! node.hasAttribute( 'data-lib-visible-before' ) ) {
				const current = node;
				slideSet = Array.from( current.parentElement?.children ?? [] ).some( sibling => sibling !== current &&
					sibling.tagName === current.tagName && sibling.hasAttribute( 'data-lib-visible-before' ) && ! visible( sibling ) );
			}
		}
		return { spontaneous: changed, slideSet, restingChrome: restingChrome?.has( element ) ?? false, containsTrigger: trigger !== null && element.contains( trigger ) };
	};
	const ids = trigger?.getAttribute( 'aria-controls' ) ?? '';
	const controlled = ( probe.controlledDisclosure && trigger ? [ window.__dlaPage.controlledPanel( trigger, ids ) ]
		: ids.split( /\s+/ ).map( id => document.getElementById( id ) ) )
		.filter( ( element ): element is Element => element !== null );
	facts.controlled = controlled.map( ( element ): DialogControlledFact => {
		const semantic = element.matches( semanticSelector ) ? element : element.querySelector( semanticSelector );
		return {
			ref: ref( element ), visibleBefore: element.hasAttribute( 'data-lib-visible-before' ), root: ref( probe.revealedRoot( element ) ),
			containsTrigger: trigger !== null && element.contains( trigger ),
			shown: visible( element ) || Array.from( element.querySelectorAll( '*' ) ).some( visible ),
			semantic: semantic ? { ref: ref( semantic ), visible: visible( semantic ) } : null,
		};
	} );
	facts.candidates = Array.from( document.querySelectorAll( probe.surfaceSelector ) ).map( ( element ): DialogCandidateFact => {
		const semantic = element.matches( semanticSelector );
		// Only a semantic popup is known to own what its descendants draw.
		const drawn = ( semantic ? probe.drawn( element ) : undefined ) ?? element;
		const rect = drawn.getBoundingClientRect();
		return {
			ref: ref( element ), escapedId: element.id ? window.__dlaPage.cssEscape( element.id, 'punctuation' ) : null,
			visible: visible( drawn ), visibleBefore: drawn.hasAttribute( 'data-lib-visible-before' ), semantic,
			inCarousel: element.closest( '[aria-roledescription="carousel" i]' ) !== null, width: rect.width, height: rect.height, ...reveal( element ),
		};
	} );
	if ( ! marked ) return facts;
	for ( const element of Array.from( document.body.querySelectorAll( '*' ) ) ) {
		if ( element.hasAttribute( 'data-lib-visible-before' ) || ! ( element.parentElement === null || element.parentElement.hasAttribute( 'data-lib-visible-before' ) ) || ! visible( element ) ) continue;
		facts.revealed.push( { ref: ref( element ), interactive: element.querySelector( 'a[href],button' ) !== null, ...reveal( element ) } satisfies DialogRevealedFact );
	}
	const offscreen = Array.from( document.querySelectorAll( '[data-lib-offscreen-pos]' ) );
	facts.offscreen = offscreen.map( ( element ): DialogOffscreenFact => {
		const rect = element.getBoundingClientRect();
		const style = getComputedStyle( element );
		const width = Math.min( rect.right, window.innerWidth ) - Math.max( rect.left, 0 );
		const height = Math.min( rect.bottom, window.innerHeight ) - Math.max( rect.top, 0 );
		return {
			ref: ref( element ), parent: element.parentElement ? offscreen.indexOf( element.parentElement ) : -1,
			controlled: controlled.includes( element ), semantic: element.matches( semanticSelector ),
			pos: element.getAttribute( 'data-lib-offscreen-pos' ) ?? '', inTrigger: element.closest( '[data-lib-interaction-trigger]' ) !== null,
			visible: visible( element ), viewportArea: Math.max( 0, width ) * Math.max( 0, height ),
			position: style.position, transformed: style.transform !== 'none',
			left: rect.left + window.scrollX, top: rect.top + window.scrollY,
			interactive: element.querySelector( 'a[href],button,[role="button"]' ) !== null, ...reveal( element ),
		};
	} );
	return facts;
}

/**
 * Mark and serialize the panel Node chose. A motion-only find is marked
 * before climbing revealed wrappers, so its clone shows it in place.
 */
export function captureDialogSurface(
	probe: DialogSurfaceProbe,
	{ ref, motion, surfaceRef, ownedSurfaceRef }: { ref: number; motion: boolean; surfaceRef: number | null; ownedSurfaceRef: number | null }
): DialogCaptureFacts {
	const chosen = probe.elements[ ref ]!;
	if ( motion ) chosen.setAttribute( 'data-lib-motion-reveal', '' );
	// Semantic dialog roles can sit inside the responsive surface that was
	// actually revealed. Keep that outer surface: its closed-state CSS is
	// also what makes the same content inline when the trigger is concealed.
	const dialog = probe.revealedRoot( chosen );
	const surface = surfaceRef === null ? undefined : probe.elements[ surfaceRef ]!;
	const semanticSurface = ownedSurfaceRef !== null ? probe.elements[ ownedSurfaceRef ]
		: surface?.matches( probe.semanticSelector ) ? surface : surface?.querySelector( probe.semanticSelector );
	const trigger = document.querySelector( probe.triggerSelector );
	// The marker names this trigger's panel only: an earlier trigger's id-less
	// panel would otherwise be the first match and be recorded again.
	for ( const previous of Array.from( document.querySelectorAll( '[data-lib-interaction-dialog]' ) ) ) previous.removeAttribute( 'data-lib-interaction-dialog' );
	// A repeated id finds its first element, which can be another, closed panel.
	const addressable = dialog.id !== '' && document.querySelectorAll( '#' + window.__dlaPage.cssEscape( dialog.id ) ).length === 1;
	if ( ! addressable ) dialog.setAttribute( 'data-lib-interaction-dialog', 'captured' );
	const clone = dialog.cloneNode( true ) as HTMLElement;
	clone.removeAttribute( 'data-lib-interaction-dialog' );
	clone.removeAttribute( 'data-lib-motion-reveal' );
	clone.removeAttribute( 'data-lib-offscreen-pos' );
	clone.removeAttribute( 'data-lib-visible-before' );
	if ( dialog.hasAttribute( 'data-lib-motion-reveal' ) ) {
		const position = getComputedStyle( dialog ).position;
		clone.style.removeProperty( 'transform' );
		clone.style.setProperty( 'transform', 'translateX(0)', 'important' );
		clone.style.setProperty( 'visibility', 'visible', 'important' );
		clone.style.setProperty( 'opacity', '1', 'important' );
		if ( position === 'fixed' || position === 'absolute' ) {
			for ( const property of [ 'position', 'inset', 'left', 'right', 'top', 'bottom' ] ) {
				clone.style.setProperty( property, property === 'position' ? 'relative' : 'auto', 'important' );
			}
		}
	}
	for ( const marked of Array.from( clone.querySelectorAll( '[data-lib-visible-before],[data-lib-offscreen-pos],[data-lib-motion-reveal]' ) ) ) {
		marked.removeAttribute( 'data-lib-visible-before' );
		marked.removeAttribute( 'data-lib-offscreen-pos' );
		marked.removeAttribute( 'data-lib-motion-reveal' );
	}
	for ( const unsafe of Array.from( clone.querySelectorAll( 'script,style,noscript,iframe' ) ) ) unsafe.remove();
	for ( const element of [ clone, ...Array.from( clone.querySelectorAll( '*' ) ) ] ) {
		for ( const attribute of Array.from( element.attributes ) ) {
			if ( /^on/i.test( attribute.name ) ) element.removeAttribute( attribute.name );
		}
	}
	// Live regions stay readable beside a modal, so they are not page content.
	const outside: Element[] = [];
	for ( let node: Element | null = dialog; node && node !== document.body; node = node.parentElement ) {
		for ( const sibling of Array.from( node.parentElement?.children ?? [] ) ) {
			if ( sibling !== node && sibling.textContent?.trim() && ! sibling.matches( 'script,style,noscript,template,[aria-live]' ) && ! sibling.querySelector( ':scope > [aria-live]' ) ) outside.push( sibling );
		}
	}
	const drawn = probe.drawn( dialog ) ?? dialog;
	const rect = drawn.getBoundingClientRect();
	return {
		tagName: dialog.tagName, id: dialog.id, escapedId: addressable ? window.__dlaPage.cssEscape( dialog.id, 'punctuation' ) : null,
		semanticRole: semanticSurface?.getAttribute( 'role' ) ?? null, role: dialog.getAttribute( 'role' ),
		ariaModal: dialog.getAttribute( 'aria-modal' ), ariaLabel: dialog.getAttribute( 'aria-label' ),
		navigation: dialog.matches( 'nav,[role="navigation"]' ), links: dialog.querySelector( 'a[href]' ) !== null,
		trigger: trigger ? {
			chrome: trigger.closest( 'header,nav,[role="banner"],[role="navigation"]' ) !== null,
			label: trigger.getAttribute( 'aria-label' ) || trigger.textContent || '',
		} : null,
		modalOpen: dialog.matches( 'dialog[open]:modal' ),
		hidesPage: outside.length > 0 && outside.every( element => element.matches( '[aria-hidden="true"],[inert]' ) ),
		fixed: getComputedStyle( drawn ).position === 'fixed',
		width: rect.width, height: rect.height, viewport: { width: window.innerWidth, height: window.innerHeight },
		html: clone.outerHTML,
	};
}
