// src/lib/screenshot/consent-banner-facts.ts
//
// In-page collectors for reading a consent banner before it is dismissed.
// Each exported function is serialized into the page by page.evaluateHandle /
// JSHandle.evaluate, so it must stay self-contained: no imported values or
// outer bindings. Collectors read the banner's elements, its rendered text
// and computed styles, and return plain facts. Every decision (which control
// accepts or rejects, which element is the prose, the painted surface, the
// presentation) lives in consent-banner-decisions.ts and runs in Node between
// two evaluates.
//
// The banner root and its element list stay in the page, on the probe object
// `createConsentBannerProbe` returns as a JSHandle; collectors receive that
// handle as their receiver, never nested in an argument object, because the
// capture's probe realm resolves handles only at the top level.

/** The banner root and its elements, held in the page between collectors. */
export interface ConsentBannerProbe {
	/** The overlay root, or null when it is gone or not rendered. */
	root: HTMLElement | null;
	/** The root, then its descendants in document order. */
	elements: HTMLElement[];
}

/** One element of the banner, as read before any decision. Index 0 is the root. */
export interface ConsentElementFacts {
	/** Index of the parent element in the list; -1 for the root. */
	parent: number;
	visible: boolean;
	/** A 1px clipped box (screen-reader-only text); only read for visible elements. */
	visuallyHidden: boolean;
	/** Trimmed length of the element's own text nodes. */
	ownText: number;
	display: string;
	paint: { backgroundColor: string; borderStyle: string; borderWidth: string; boxShadow: string };
	/** Resolved `href` of an `a[href]`, else null. */
	href: string | null;
	/** Matches `button, [role="button"], input[type="button"], input[type="submit"], a`. */
	control: boolean;
	/**
	 * Generic markup that sets a pointer cursor of its own and holds no other
	 * control: a widget's action drawn as a bare `<div>` with a click listener.
	 */
	clickable: boolean;
	/** A heading element or `[role="heading"]`. */
	heading: boolean;
	/** Inside `button, [role="button"], a`. */
	inControl: boolean;
	/** Inside `button, [role="button"], input, label, a, script, style`. */
	proseExcluded: boolean;
	/** Matches `input, label, script, style`. */
	nonProse: boolean;
	/** Matches `button, [role="button"]`. */
	button: boolean;
	/** Matches `a`. */
	anchor: boolean;
	/** An image or form field: it paints without text of its own. */
	media: boolean;
	/** Rendered text, aria-label and string value; read for controls, clickables, links and headings only. */
	innerText: string;
	ariaLabel: string;
	value: string;
}

/**
 * Find the overlay root, wait for a parked panel's entrance to start, finish
 * its finite animations, and hold its elements for the collectors that follow.
 *
 * The settle stays in-page: each frame re-reads the box the previous frame
 * moved. The banner is dismissed after it is read, so jumping its entrance
 * and resize transitions to their end state is safe and keeps probes fast.
 */
export async function createConsentBannerProbe( idx: number ): Promise< ConsentBannerProbe > {
	// tsx instruments nested functions with __name(); the built bundle does not.
	const globalWithName = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	if ( typeof globalWithName.__name === 'undefined' ) globalWithName.__name = ( fn ) => fn;
	const root = document.querySelector< HTMLElement >( `[data-lib-overlay="${ idx }"]` );
	if ( ! root ) return { root: null, elements: [] };
	// Read the resting panel, not a frame of its slide-in. A panel parked
	// off-screen may still be waiting for its entrance to start. A root with
	// no area (a shadow host whose banner renders in its shadow tree) is not
	// a parked panel.
	const settleBy = performance.now() + 1500;
	const offscreen = () => {
		const box = root.getBoundingClientRect();
		if ( ! box.width || ! box.height ) return false;
		return box.bottom <= 0 || box.top >= innerHeight || box.right <= 0 || box.left >= innerWidth;
	};
	while ( offscreen() && ! root.getAnimations( { subtree: true } ).length && performance.now() < settleBy ) {
		await new Promise( resolve => requestAnimationFrame( resolve ) );
	}
	for ( const animation of root.getAnimations( { subtree: true } ) ) {
		try { animation.finish(); } catch { /* Infinite animations have no end state. */ }
	}
	if ( ! window.__dlaPage.visible( root, { geometry: 'client-rects', display: false } ) ) return { root: null, elements: [] };
	return { root, elements: [ root, ...Array.from( root.querySelectorAll< HTMLElement >( '*' ) ) ] };
}

/** Read every banner element's structure, visibility, text and paint; null without a root. */
export function collectConsentElementFacts( probe: ConsentBannerProbe ): { documentHref: string; elements: ConsentElementFacts[] } | null {
	if ( ! probe.root ) return null;
	const positions = new Map< Element, number >( probe.elements.map( ( node, index ) => [ node, index ] ) );
	const elements = probe.elements.map( ( node, index ): ConsentElementFacts => {
		// The probe already proved the root visible; it is never prose or a control.
		const visible = index === 0 || window.__dlaPage.visible( node, { geometry: 'client-rects', display: false } );
		let visuallyHidden = false;
		if ( visible && index > 0 ) {
			const box = node.getBoundingClientRect();
			visuallyHidden = box.width <= 1 && box.height <= 1 && getComputedStyle( node ).overflow !== 'visible';
		}
		const style = getComputedStyle( node );
		const control = node.matches( 'button, [role="button"], input[type="button"], input[type="submit"], a' );
		const heading = node.matches( 'h1, h2, h3, h4, h5, h6, [role="heading"]' );
		// An SVG anchor's href is not a URL string; it never navigates as a link here.
		const resolved: unknown = node.matches( 'a[href]' ) ? ( node as HTMLAnchorElement ).href : null;
		const href = typeof resolved === 'string' ? resolved : null;
		const interactive = 'button, [role="button"], input, select, textarea, label, a, summary';
		const clickable = index > 0 && style.cursor === 'pointer' && getComputedStyle( node.parentElement! ).cursor !== 'pointer'
			&& ! node.closest( interactive ) && ! node.querySelector( interactive );
		const labelled = control || clickable || heading || href !== null;
		const value = ( node as HTMLInputElement ).value;
		return {
			parent: index === 0 ? -1 : positions.get( node.parentElement! ) ?? 0,
			visible, visuallyHidden,
			ownText: Array.from( node.childNodes ).filter( child => child.nodeType === Node.TEXT_NODE )
				.map( child => child.textContent ?? '' ).join( '' ).trim().length,
			display: style.display,
			paint: { backgroundColor: style.backgroundColor, borderStyle: style.borderStyle, borderWidth: style.borderWidth, boxShadow: style.boxShadow },
			href, control, clickable, heading,
			inControl: !! node.closest( 'button, [role="button"], a' ),
			proseExcluded: !! node.closest( 'button, [role="button"], input, label, a, script, style' ),
			nonProse: node.matches( 'input, label, script, style' ),
			button: node.matches( 'button, [role="button"]' ),
			anchor: node.matches( 'a' ),
			media: node.matches( 'img, svg, video, canvas, input, select, textarea' ),
			innerText: labelled ? node.innerText ?? '' : '',
			ariaLabel: labelled ? node.getAttribute( 'aria-label' ) ?? '' : '',
			value: labelled && typeof value === 'string' ? value : '',
		};
	} );
	return { documentHref: location.href, elements };
}

/**
 * Read rendered prose without mutating live DOM: clone the root, drop the
 * elements Node chose, and pad rendered block boundaries with whitespace,
 * which textContent would otherwise drop. Returns the clone's raw text.
 */
export function collectConsentText( probe: ConsentBannerProbe, { remove, pad }: { remove: number[]; pad: number[] } ): string {
	if ( ! probe.root ) return '';
	const clone = probe.root.cloneNode( true ) as HTMLElement;
	// Index 0 is the root itself; the clone's descendants follow it in document order.
	const copies: HTMLElement[] = [ clone, ...Array.from( clone.querySelectorAll< HTMLElement >( '*' ) ) ];
	const removed = new Set( remove );
	const padded = new Set( pad );
	for ( let i = copies.length - 1; i > 0; i-- ) if ( removed.has( i ) ) copies[ i ]!.remove();
	for ( let i = copies.length - 1; i > 0; i-- ) {
		if ( ! padded.has( i ) ) continue;
		copies[ i ]!.prepend( document.createTextNode( ' ' ) );
		copies[ i ]!.append( document.createTextNode( ' ' ) );
	}
	return clone.textContent ?? '';
}

/** A box in viewport coordinates. */
export interface ConsentBox { top: number; bottom: number; left: number; right: number; width: number; height: number }

/** Computed styles and boxes of the elements Node chose to describe the banner. */
export interface ConsentGeometryFacts {
	/** Document client width, or the window's inner width. */
	viewport: number;
	innerHeight: number;
	surface: { box: ConsentBox; style: Record< string, string > };
	button: { box: ConsentBox; style: Record< string, string >; /** Rendered height of its label. */ textHeight: number };
	typography: Record< string, string >;
	content: { box: ConsentBox; style: Record< string, string > };
	prose: ConsentBox | null;
	title: Record< string, string > | null;
	link: string | null;
	/** Boxes of everything the panel shows except its close control. */
	leaves: ConsentBox[];
	/** Boxes of the accept, reject and settings controls, accept first. */
	actions: ConsentBox[];
	close: { box: ConsentBox; color: string } | null;
	/** Boxes and computed `max-width` of the containers between the surface and the controls, innermost first. */
	containers: { box: ConsentBox; maxWidth: string }[];
}

/** Which banner elements (by index) to measure, and the computed properties to read from each. */
export interface ConsentGeometryRequest {
	surface: number;
	accept: number;
	typography: number;
	content: number;
	prose: number | null;
	title: number | null;
	policy: number | null;
	leaves: number[];
	actions: number[];
	/** The close control, and the element that draws it. */
	close: { control: number; mark: number } | null;
	containers: number[];
	properties: { surface: string[]; button: string[]; typography: string[]; content: string[]; title: string[] };
}

/** Read the chosen elements' boxes and computed styles. */
export function collectConsentGeometry( probe: ConsentBannerProbe, request: ConsentGeometryRequest ): ConsentGeometryFacts {
	const elements = probe.elements;
	const box = ( index: number ): ConsentBox => {
		const rect = elements[ index ]!.getBoundingClientRect();
		return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height };
	};
	const read = ( index: number, properties: string[] ) => {
		const style = getComputedStyle( elements[ index ]! ) as unknown as Record< string, string >;
		return Object.fromEntries( properties.map( property => [ property, String( style[ property ] ) ] ) );
	};
	const { properties } = request;
	const label = document.createRange();
	label.selectNodeContents( elements[ request.accept ]! );
	return {
		viewport: document.documentElement.clientWidth || innerWidth,
		innerHeight,
		surface: { box: box( request.surface ), style: read( request.surface, properties.surface ) },
		button: { box: box( request.accept ), style: read( request.accept, properties.button ), textHeight: label.getBoundingClientRect().height },
		typography: read( request.typography, properties.typography ),
		content: { box: box( request.content ), style: read( request.content, properties.content ) },
		prose: request.prose === null ? null : box( request.prose ),
		title: request.title === null ? null : read( request.title, properties.title ),
		link: request.policy === null ? null : getComputedStyle( elements[ request.policy ]! ).color,
		leaves: request.leaves.map( box ),
		actions: request.actions.map( box ),
		close: request.close && { box: box( request.close.mark ), color: getComputedStyle( elements[ request.close.control ]! ).color },
		containers: request.containers.map( index => ( { box: box( index ), maxWidth: getComputedStyle( elements[ index ]! ).maxWidth } ) ),
	};
}
