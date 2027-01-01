import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { cascadedValue, restoredCascade } from './device-cascade.js';
import type { DeviceSource } from './device-copy-merge.js';
import { isElementNode } from './html-nodes.js';

/**
 * One order for the items of a list that a device reads in another order than
 * the default (a desktop fills one column after the other, a phone shows the
 * same cards row by row). A flex container or a grid lays its items out by
 * `order` before their place in the document. So the device's items can stand in the
 * default's order and each state the place it had: every box, and what is
 * painted over what, stays the same.
 */

const elements = ( node: Element ): Element[] => node.children.filter( isElementNode );
const isText = ( node: AnyNode ): boolean => node.type === 'text' && node.data.trim() !== '';
const MARK = 'data-item-order';

/**
 * The device's document with the items of `component`'s flex containers and grids in
 * the order the default's component `own` has them; undefined when none stands in
 * another order, or when a rule reads the order.
 */
export function inDefaultOrder( own: Element, source: DeviceSource, component: Element ): DeviceSource | undefined {
	const { $, styles } = source;
	const places = new Map< string, number >();
	[ own, ...cheerio.load( '' )( own ).find( '*' ).toArray() ].forEach( ( node, index ) => { if ( node.attribs.id ) places.set( node.attribs.id, index ); } );
	/** The place in the default of the first identified element an item holds. */
	const placeOf = ( item: Element ) => [ item, ...$( item ).find( '[id]' ).toArray() ].map( node => places.get( node.attribs.id ?? '' ) ).find( place => place !== undefined );
	const lists = ( [ component, ...$( component ).find( '*' ).toArray() ] as Element[] ).flatMap( list => {
		const items = elements( list ).map( item => ( { item, place: placeOf( item ) } ) );
		if ( items.every( ( { place }, index ) => index === 0 || place! > items[ index - 1 ]!.place! ) || items.some( ( { place } ) => place === undefined ) || list.children.some( isText ) ) return [];
		if ( ! /^(?:inline-)?(?:flex|grid)$/.test( cascadedValue( styles, $, list, 'display' ) ?? '' ) || items.some( ( { item } ) => cascadedValue( styles, $, item, 'order' ) !== undefined ) ) return [];
		return [ { list, items } ];
	} );
	if ( ! lists.length ) return undefined;
	const nodes = [ component, ...$( component ).find( '*' ).toArray() ] as Element[];
	nodes.forEach( ( node, index ) => { node.attribs[ MARK ] = String( index ); } );
	const view = cheerio.load( $.html() );
	nodes.forEach( node => { delete node.attribs[ MARK ]; } );
	const copies = view( `[${ MARK }]` ).toArray().sort( ( a, b ) => Number( a.attribs[ MARK ] ) - Number( b.attribs[ MARK ] ) );
	copies.forEach( node => { delete node.attribs[ MARK ]; } );
	const copyOf = ( node: Element ) => copies[ nodes.indexOf( node ) ]!;
	for ( const { list, items } of lists ) {
		items.forEach( ( { item }, index ) => {
			const copy = copyOf( item );
			copy.attribs.style = [ ( copy.attribs.style ?? '' ).trim().replace( /;+$/, '' ), `order:${ index }` ].filter( Boolean ).join( ';' );
		} );
		view( copyOf( list ) ).append( [ ...items ].sort( ( a, b ) => a.place! - b.place! ).map( ( { item } ) => copyOf( item ) ) );
	}
	const restored = restoredCascade( styles, $, view, nodes.map( ( node, index ) => ( { own: node, merged: copies[ index ]!, style: copies[ index ]!.attribs.style ?? '' } ) ) );
	return restored instanceof Map && restored.size === 0 ? { ...source, $: view } : undefined;
}
