// src/lib/reordered-lists.ts
//
// A source can order one shared list differently on phones. The export ships one
// list in desktop order (viewport-correspondence.ts) and records the phone order
// here, so compare can tell that choice from a list that came out wrong.
//
// Rules:
// - The record names items by a digest of their text, never by position: a list
//   with a missing, extra, duplicated or reworded item does not match it.
// - Only the export writes a record. Compare never infers one from the page.
//
import { createHash } from 'node:crypto';

/** One list the export kept in desktop order. */
export interface ReorderedList {
	/** The phone order applies up to this width. */
	maxWidth: number;
	/** Digest of each item the phone showed, in the phone's order. */
	phoneOrder: string[];
}

/** Elements whose text is not content. */
export const LIST_ITEM_SKIPPED_TAGS = [ 'script', 'style', 'noscript', 'template' ];

/** Whitespace is left out: export may reflow the markup between an item's elements. */
export const listItemDigest = ( text: string ): string => createHash( 'sha256' ).update( text.replace( /\s+/g, '' ) ).digest( 'hex' ).slice( 0, 16 );
