import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import type { ImageRenditionDocument } from './observed-image-renditions.js';
import { mediaFamily } from './capture-export-collection.js';

const spinner = ':is([role="progressbar"], .animate-spin)';

// A frozen baseline can retain an in-flow loader whose async content is
// present in every ready reference. Recover only that slot, not the entire
// reference document (which lacks the baseline's capture-time annotations).
export function recoverLoadingRegions(
	html: string,
	url: string,
	documents: readonly ImageRenditionDocument[],
	capturedWidth: ( url: string ) => number | undefined,
	sanitize: ( html: string ) => string,
): string {
	if ( new Set( documents.map( document => document.viewport ) ).size < 2 || ! /animate-spin|progressbar/.test( html ) ) return html;
	const $ = load( html );
	const references = [ ...documents ].sort( ( a, b ) => b.viewport - a.viewport ).map( document => load( sanitize( document.html ) ) );
	const identity = ( node: Cheerio<Element> ) => JSON.stringify( [ node[0]?.name, node.attr( 'id' ), node.attr( 'class' ) ] );
	const resolve = ( root: CheerioAPI, slot: Cheerio<Element> ) => {
		const path: number[] = [];
		let current = slot;
		while ( current.length && ! current.is( 'body' ) ) {
			path.unshift( current.parent().children().index( current ) );
			current = current.parent();
		}
		let source = $( 'body' );
		let target = root( 'body' );
		for ( const index of path ) {
			const children = target.children();
			if ( children.length !== source.children().length ) return undefined;
			source = source.children().eq( index );
			target = children.eq( index );
			if ( source[0] !== slot[0] && identity( source ) !== identity( target ) ) return undefined;
		}
		for ( const side of [ 'prev', 'next' ] as const ) {
			const anchor = slot[side]();
			if ( ! anchor.length || identity( anchor ) !== identity( target[side]() ) || anchor.text().trim() !== target[side]().text().trim() ) return undefined;
		}
		return target[0]?.name === slot[0]?.name ? target : undefined;
	};
	const signature = ( root: CheerioAPI, region: Cheerio<Element> ) => {
		const copy = region.clone();
		const images = copy.find( 'img' );
		if ( ! images.length || copy.is( spinner ) || copy.find( spinner ).length ) return undefined;
		for ( const node of images ) {
			const image = root( node );
			const src = image.attr( 'src' );
			if ( ! src || ! URL.canParse( src, url ) ) return undefined;
			const absolute = new URL( src, url ).href;
			if ( ! capturedWidth( absolute ) ) return undefined;
			// Compare the image identity, not its viewport-specific crop.
			image.attr( 'src', mediaFamily( absolute ) ).removeAttr( 'srcset' );
		}
		return root.html( copy );
	};
	let changed = false;
	for ( const node of $( `main ${ spinner }` ) ) {
		const slot = $( node ).parent();
		if ( ! slot.is( 'div,section' ) || slot.children().length !== 1 || slot.text().trim() ) continue;
		const regions = references.map( root => resolve( root, slot ) );
		const first = regions[0];
		if ( ! first ) continue;
		const expected = signature( references[0]!, first );
		if ( ! expected || ! regions.every( ( region, index ) => region && signature( references[index]!, region ) === expected ) ) continue;
		slot.replaceWith( references[0]!.html( first ) );
		changed = true;
	}
	return changed ? $.html() : html;
}
