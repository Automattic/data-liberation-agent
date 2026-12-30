// src/lib/fidelity/reordered-lists.ts
//
// Puts a list the export kept in desktop order into the phone order the export
// recorded for it, in the replayed capture, so everything else on the page is
// measured as on the source. A list that does not hold exactly the recorded
// items, or that two places on the page match, stays as it is and is measured so.
//
import type { Page } from 'playwright';
import { LIST_ITEM_SKIPPED_TAGS, listItemDigest, type ReorderedList } from '../reordered-lists.js';
import { RESPONSIVE_DESKTOP_ONLY_CLASS } from '../viewport-correspondence.js';

/** Returns one note per list it reordered. */
export async function applyPhoneOrder( page: Page, lists: ReorderedList[] ): Promise< string[] > {
	const parents = await page.evaluate( ( { sizes, skipped, desktopOnly } ) => {
		const read = { text( node: Node ): string {
			if ( node instanceof Text ) return node.data;
			return node instanceof Element && ! skipped.includes( node.localName ) ? [ ...node.childNodes ].map( child => read.text( child ) ).join( '' ) : '';
		} };
		return [ ...document.querySelectorAll( 'body, body *' ) ].flatMap( ( parent, index ) => {
			const items = [ ...parent.children ].flatMap( ( child, at ) => skipped.includes( child.localName ) || child.classList.contains( desktopOnly ) ? [] : [ { at, child } ] );
			return sizes.includes( items.length ) ? [ { index, items: items.map( ( { at, child } ) => ( { at, text: read.text( child ) } ) ) } ] : [];
		} );
	}, { sizes: lists.map( list => list.phoneOrder.length ), skipped: LIST_ITEM_SKIPPED_TAGS, desktopOnly: RESPONSIVE_DESKTOP_ONLY_CLASS } );
	const shown = parents.map( ( { index, items } ) => ( { index, items: new Map( items.map( ( { at, text } ) => [ listItemDigest( text ), at ] ) ), size: items.length } ) );
	const moves = lists.flatMap( ( { phoneOrder } ) => {
		const found = shown.filter( ( { items, size } ) => items.size === size && size === phoneOrder.length && phoneOrder.every( item => items.has( item ) ) );
		return found.length === 1 ? [ { index: found[ 0 ]!.index, order: phoneOrder.map( item => found[ 0 ]!.items.get( item )! ) } ] : [];
	} );
	await page.evaluate( moves => {
		const elements = [ ...document.querySelectorAll( 'body, body *' ) ];
		for ( const { index, order } of moves ) {
			const children = [ ...elements[ index ]!.children ];
			// Each item takes the place of another one; hidden desktop items stay.
			const places = [ ...order ].sort( ( a, b ) => a - b ).map( at => {
				const place = document.createComment( '' );
				children[ at ]!.replaceWith( place );
				return place;
			} );
			places.forEach( ( place, at ) => place.replaceWith( children[ order[ at ]! ]! ) );
		}
	}, moves );
	return moves.map( ( { order } ) => `list of ${ order.length } kept in desktop order by the export, compared in the phone order it recorded` );
}
