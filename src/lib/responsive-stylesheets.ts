import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { cssUrlTokens, decodeCssUrl } from './css-url-escapes.js';
import { readDocument } from './parsed-documents.js';

/** Reads a linked stylesheet's captured text by its href; undefined when it was not captured. */
export type LinkedStylesheetReader = ( href: string ) => string | undefined;

/**
 * A split component can project inline selectors, but a shared field must
 * keep both the input id and the label's for attribute safe in every sheet.
 * Unknown sheets and selectors cannot prove a rename safe.
 */
export function stylesheetsReferenceIds(
	documents: string[],
	ids: ReadonlySet<string>,
	read: LinkedStylesheetReader | undefined,
	scope: 'linked' | 'all'
): boolean {
	const links = new Set<string>();
	const inline = new Set<string>();
	for ( const html of documents ) {
		const $ = readDocument( html );
		for ( const link of $( 'link[rel~="stylesheet" i][href]' ).toArray() ) links.add( link.attribs.href );
		if ( scope === 'all' ) for ( const style of $( 'style' ).toArray() ) inline.add( $( style ).text() );
	}
	const references = ( css: string, linked: boolean ): boolean => {
		// An unrelated inline block (even an unfinished one) cannot name
		// an id, an attribute selector or an import without these tokens.
		if ( ! linked && ! /[#\[\\@]/.test( css ) ) return false;
		let selects = false;
		postcss.parse( css ).walk( node => {
			if ( node.type === 'atrule' && decodeCssUrl( node.name ).toLowerCase() === 'import' ) {
				// The reader resolves against the document, not an external sheet.
				const token = cssUrlTokens( `@import ${ node.params }` ).next().value;
				if ( linked || ! token?.stylesheet ) selects = true;
				else if ( token.url ) links.add( token.url );
			}
			// A scope boundary selects elements, unlike a media or feature query.
			if ( node.type === 'atrule' && decodeCssUrl( node.name ).toLowerCase() === 'scope' && /[#\[\\]/.test( node.params ) ) selects = true;
			if ( node.type === 'decl' && /url/i.test( node.value ) ) {
				for ( const { url } of cssUrlTokens( node.value ) ) {
					if ( url.startsWith( '#' ) && ids.has( url.slice( 1 ) ) ) selects = true;
				}
			}
			if ( node.type !== 'rule' || ( ! linked && ! /[#\[\\]/.test( node.selector ) ) ) return;
			selectorParser( selectors => {
				selectors.walkIds( id => { if ( ids.has( id.value ) ) selects = true; } );
				selectors.walkAttributes( attribute => {
					const name = attribute.attribute.toLowerCase();
					if ( name !== 'id' && ( scope !== 'all' || name !== 'for' ) ) return;
					// A prefix no listed id starts with selects none of them.
					if ( attribute.operator === '^=' && ! attribute.insensitive && attribute.value && ! [ ...ids ].some( id => id.startsWith( attribute.value! ) ) ) return;
					if ( attribute.operator !== '=' || attribute.insensitive || ids.has( attribute.value ?? '' ) ) selects = true;
				} );
			} ).processSync( node.selector );
		} );
		return selects;
	};
	try {
		for ( const css of inline ) if ( references( css, false ) ) return true;
		for ( const href of links ) {
			const css = read?.( href );
			if ( css === undefined || references( css, true ) ) return true;
		}
	} catch {
		return true;
	}
	return false;
}
