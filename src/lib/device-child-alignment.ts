import type { AnyNode, Element } from 'domhandler';
import { isElementNode } from './html-nodes.js';

/** Ordered alignment. One identity outweighs all weaker matches in this list. */
export function alignDeviceChildren( left: AnyNode[], right: AnyNode[] ): Array<[AnyNode | undefined, AnyNode | undefined]> {
	const stride = right.length + 1;
	const weight = left.length + right.length + 1;
	const shapes = new Map<Element, string>();
	const textWeights = new Map<AnyNode, number>();
	const textWeight = ( node: AnyNode ): number => {
		const prior = textWeights.get( node );
		if ( prior !== undefined ) return prior;
		const size = node.type === 'text' ? node.data.trim().length : isElementNode( node ) ? node.children.reduce( ( n, child ) => n + textWeight( child ), 0 ) : 0;
		textWeights.set( node, size );
		return size;
	};
	const shape = ( node: Element ): string => {
		const cached = shapes.get( node );
		if ( cached !== undefined ) return cached;
		const signature = node.children.filter( isElementNode ).map( child => `${ child.tagName }/${ child.attribs.id ?? child.attribs[ 'data-hook' ] ?? '' }` ).join( ' ' );
		shapes.set( node, signature );
		return signature;
	};
	const score = ( a: AnyNode, b: AnyNode ) => {
		if ( isElementNode( a ) && isElementNode( b ) ) {
			const wrapped = ( outer: Element, inner: Element ) => outer.tagName === 'div' && inner.attribs.id && outer.children.length === 1 && isElementNode( outer.children[ 0 ]! ) && outer.children[ 0 ]!.attribs.id === inner.attribs.id;
			if ( a.attribs.id && a.attribs.id === b.attribs.id ) {
				// Prefer the heaviest ordered run when identities cross, without
				// letting the tie-break outweigh an additional identity match.
				const text = Math.min( textWeight( a ), textWeight( b ) );
				return 8 * weight * weight + weight * text / ( text + 1 );
			}
			if ( wrapped( a, b ) || wrapped( b, a ) ) return 4 * weight * weight;
			if ( a.attribs.id || b.attribs.id ) return 0;
			if ( a.tagName !== b.tagName ) return 0;
			const hook = a.attribs[ 'data-hook' ], otherHook = b.attribs[ 'data-hook' ];
			if ( hook && hook === otherHook ) return 4 * weight;
			// Prefer matching text leaves over pairing an inserted leaf by position.
			const text = ( node: Element ) => node.children.map( child => child.type === 'text' ? child.data : '' ).join( '' );
			return 1 + Number( text( a ) === text( b ) ) + ( shape( a ) === shape( b ) ? 2 : 0 );
		}
		return ( a.type === 'text' || a.type === 'comment' ) && b.type === a.type && a.data === b.data ? 2 : 0;
	};
	// Bound the work on exceptionally wide, generated lists. No correspondence
	// is safer than a positional guess when we cannot align the whole list.
	if ( ( left.length + 1 ) * stride > 250_000 ) return [ ...left.map( a => [ a, undefined ] as const ), ...right.map( b => [ undefined, b ] as const ) ].map( pair => [ ...pair ] );
	const scores = new Float64Array( ( left.length + 1 ) * stride );
	for ( let i = left.length - 1; i >= 0; i-- ) for ( let j = right.length - 1; j >= 0; j-- ) {
		const at = i * stride + j;
		const match = score( left[ i ]!, right[ j ]! );
		scores[ at ] = Math.max( scores[ at + stride ]!, scores[ at + 1 ]!, match ? match + scores[ at + stride + 1 ]! : 0 );
	}
	const pairs: Array<[AnyNode | undefined, AnyNode | undefined]> = [];
	for ( let i = 0, j = 0; i < left.length || j < right.length; ) {
		const a = left[ i ], b = right[ j ];
		const at = i * stride + j;
		const match = a && b ? score( a, b ) : 0;
		if ( match && scores[ at ] === match + scores[ at + stride + 1 ]! ) { pairs.push( [ a, b ] ); i++; j++; }
		else if ( a && ( ! b || scores[ at ] === scores[ at + stride ] ) ) { pairs.push( [ a, undefined ] ); i++; }
		else { pairs.push( [ undefined, b ] ); j++; }
	}
	return pairs;
}
