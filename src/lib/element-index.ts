import type { Element } from 'domhandler';

/** Group elements in traversal order without dropping duplicate attribute values. */
export function indexElements( elements: Iterable<Element>, key: ( element: Element ) => string | undefined ): Map<string, Element[]> {
	const index = new Map<string, Element[]>();
	for ( const element of elements ) {
		const value = key( element );
		if ( value === undefined ) continue;
		const group = index.get( value );
		if ( group ) group.push( element );
		else index.set( value, [ element ] );
	}
	return index;
}
