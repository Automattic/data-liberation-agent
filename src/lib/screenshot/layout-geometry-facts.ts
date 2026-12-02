// src/lib/screenshot/layout-geometry-facts.ts
//
// In-page collectors for layout-geometry capture. Each exported function is
// serialized into the page by page.evaluate / JSHandle.evaluate, so it must
// stay self-contained: no imported values or outer bindings. Collectors read
// wrapper structure, perform and undo the real wrapper removal, and write
// identity marks Node decided on; they return plain facts. Every decision is
// in layout-geometry-decisions.ts and runs in Node between two evaluates.
// The wrapper list and live element references stay in the page, on the
// probe object `createLayoutGeometryProbe` returns as a JSHandle; collectors
// receive that handle as their top-level receiver, never nested in an
// argument object, because the capture's probe realm resolves handles only at
// the top level.

import type { GeometryRect, GeometrySimulationFact, GeometryWrapperFact } from './layout-geometry-decisions.js';

export interface LayoutGeometryProbe {
	wrappers: Element[];
	/** Wrapper-list index of each wrapper element. */
	indexes: Map<Element, number>;
	/** Targets of simulated wrappers, by wrapper index, for identity marks. */
	targets: Map<number, Element>;
}

/** The page's wrappers, in document order, as one probe the other collectors receive. */
export function createLayoutGeometryProbe(): LayoutGeometryProbe {
	// tsx instruments nested functions with __name(); the built bundle does not.
	const globalWithName = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	if ( typeof globalWithName.__name === 'undefined' ) globalWithName.__name = ( fn ) => fn;
	const wrappers = Array.from( document.body.querySelectorAll( 'div,section,article,main' ) );
	return { wrappers, indexes: new Map( wrappers.map( ( wrapper, index ) => [ wrapper, index ] ) ), targets: new Map() };
}

/** How many wrappers the probe holds, the page's inline script sources, and whether moves are atomic. */
export function readLayoutGeometryContext( probe: LayoutGeometryProbe ): { wrapperCount: number; runtimeSources: string[]; atomicMove: boolean } {
	return {
		wrapperCount: probe.wrappers.length,
		runtimeSources: Array.from( document.scripts, ( script ) => script.textContent ?? '' ),
		atomicMove: typeof ( Element.prototype as unknown as { moveBefore?: unknown } ).moveBefore === 'function',
	};
}

/** Structural facts for wrappers `[from, from + count)`. */
export function readLayoutGeometryWrappers(
	probe: LayoutGeometryProbe,
	range: { from: number; count: number }
): GeometryWrapperFact[] {
	const facts: GeometryWrapperFact[] = [];
	for ( const wrapper of probe.wrappers.slice( range.from, range.from + range.count ) ) {
		const target = wrapper.firstElementChild;
		const ownsStylesheet = Boolean( wrapper.querySelector( 'style,link[rel~="stylesheet" i]' ) );
		const hasText = Array.from( wrapper.childNodes ).some(
			( node ) => node.nodeType === Node.TEXT_NODE && Boolean( node.textContent?.trim() )
		);
		const fact: GeometryWrapperFact = {
			tag: wrapper.tagName,
			attributes: Object.fromEntries( Array.from( wrapper.attributes, ( attribute ) => [ attribute.name, attribute.value ] ) ),
			ownsStylesheet,
			hasTarget: Boolean( target ),
			childCount: wrapper.children.length,
			hasText,
			hasParent: Boolean( wrapper.parentNode ),
			targetIndex: target ? probe.indexes.get( target ) ?? -1 : -1,
		};
		// Subtree scans and computed styles are read only where they can still decide.
		if ( target && ! ownsStylesheet && ! hasText && wrapper.children.length === 1 ) {
			const descendants = Array.from( target.querySelectorAll( '*' ) );
			fact.structure = {
				hasInlineHandler: [ ...wrapper.querySelectorAll( '*' ), wrapper ].some( ( node ) =>
					Array.from( node.attributes ).some( ( attribute ) => /^on/i.test( attribute.name ) )
				),
				wrapperDisplay: getComputedStyle( wrapper ).display,
				targetDisplay: getComputedStyle( target ).display,
				descendantCount: descendants.length,
				hasReloadableMedia: [ target, ...descendants ].some( ( node ) =>
					/^(?:iframe|frame|object|embed|video|audio)$/i.test( node.tagName )
				),
			};
		}
		facts.push( fact );
	}
	return facts;
}

/**
 * Really remove each listed wrapper in turn, so author selectors through it
 * stop matching exactly as they would in the reduced document; measure the
 * target and its descendants; then restore the wrapper and target in place.
 */
export function simulateLayoutGeometryRemovals( probe: LayoutGeometryProbe, indexes: number[] ): GeometrySimulationFact[] {
	type AtomicMove = ( node: Node, child: Node | null ) => void;
	const move = ( into: Node, node: Node, before: Node | null ) => {
		const moveBefore = ( into as unknown as { moveBefore?: AtomicMove } ).moveBefore;
		if ( typeof moveBefore === 'function' ) {
			try {
				moveBefore.call( into, node, before );
				return;
			} catch {
				// Fall back to a plain insertion when an atomic move is refused.
			}
		}
		into.insertBefore( node, before );
	};
	const rect = ( node: Element ): GeometryRect => {
		const box = node.getBoundingClientRect();
		return { x: box.x, y: box.y, width: box.width, height: box.height };
	};
	const results: GeometrySimulationFact[] = [];
	for ( const index of indexes ) {
		const wrapper = probe.wrappers[ index ];
		const target = wrapper?.firstElementChild;
		const parent = wrapper?.parentNode;
		if ( ! wrapper || ! target || ! parent || wrapper.children.length !== 1 ) {
			results.push( { stale: true } );
			continue;
		}
		const descendants = Array.from( target.querySelectorAll( '*' ) );
		const targetStyle = getComputedStyle( target );
		const sourceWrapper = rect( wrapper );
		const sourceTarget = rect( target );
		const sourceDescendants = descendants.map( rect );
		const targetNext = target.nextSibling;
		let simulated: GeometryRect;
		let simulatedDescendants: GeometryRect[];
		move( parent, target, wrapper );
		parent.removeChild( wrapper );
		try {
			simulated = rect( target );
			simulatedDescendants = descendants.map( rect );
		} finally {
			parent.insertBefore( wrapper, target );
			move( wrapper, target, targetNext );
		}
		probe.targets.set( index, target );
		results.push( {
			wrapper: sourceWrapper,
			target: sourceTarget,
			simulated,
			descendants: sourceDescendants,
			simulatedDescendants,
			display: targetStyle.display,
			position: targetStyle.position,
			visibility: targetStyle.visibility,
			childCount: wrapper.children.length,
		} );
	}
	return results;
}

/** Append each kept reduction's identities to its wrapper and target. */
export function markLayoutGeometryIdentities(
	probe: LayoutGeometryProbe,
	marks: Array<{ index: number; wrapperIdentity: string; targetIdentity: string }>
): void {
	const mark = ( node: Element | undefined, identity: string ) => {
		if ( ! node ) return;
		const identities = node.getAttribute( 'data-blocks-engine-capture-geometry-id' )?.split( /\s+/ ) ?? [];
		if ( ! identities.includes( identity ) ) {
			identities.push( identity );
			node.setAttribute( 'data-blocks-engine-capture-geometry-id', identities.join( ' ' ) );
		}
	};
	for ( const { index, wrapperIdentity, targetIdentity } of marks ) {
		mark( probe.wrappers[ index ], wrapperIdentity );
		mark( probe.targets.get( index ), targetIdentity );
	}
}

/** Two animation frames, so the restored layout is painted before capture continues. */
export async function settleLayoutGeometryFrames(): Promise<void> {
	await new Promise<void>( ( resolve ) => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) );
}
