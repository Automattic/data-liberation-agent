import type * as cheerio from 'cheerio';
import { Text, type Element } from 'domhandler';
import { ownDocument, readDocument } from './parsed-documents.js';

const CONTACT_LINK = 'a[href^="tel:" i],a[href^="mailto:" i],a[href^="sms:" i]';
const CAPTURE_ATTRIBUTE = /^data-blocks-engine-/;

/**
 * A site can link a phone number or address it recognizes in plain text for
 * some devices only (tap-to-call on phones). The text is the same, so the
 * devices share the link: read as different content, the whole component
 * around it would ship once per device and its owner would edit it twice.
 *
 * A text element matches the one with the same tag and words in the component
 * of the same id, by its position among equals.
 */
export function shareContactLinks( documents: Readonly< Record< string, string > > ): Record< string, string > {
	const present = Object.keys( documents ).filter( key => documents[ key ] );
	const links = present.map( key => readDocument( documents[ key ]! )( CONTACT_LINK ).toArray().map( link => link.attribs.href ).join( ' ' ) );
	if ( new Set( links ).size < 2 ) return documents;
	const parsed = new Map( present.map( key => [ key, ownDocument( documents[ key ]! ) ] ) );
	const linked = new Set< string >();
	for ( const $ of parsed.values() ) {
		$( CONTACT_LINK ).each( ( _i, link ) => {
			const words = $( link ).text();
			if ( ! words.trim() || $( link ).children().length || ! $( link ).parent().length ) return;
			const position = place( $, $( link ).parent() );
			if ( ! position ) return;
			for ( const [ key, $other ] of parsed ) {
				if ( $other === $ ) continue;
				const matches = equals( $other, position );
				if ( matches.length !== position.count ) continue;
				// A rendering that already links the words has no bare text to link.
				const text = matches.eq( position.index ).contents().toArray().filter( ( node ): node is Text => node.type === 'text' && node.data.includes( words ) );
				if ( text.length !== 1 || text[ 0 ]!.data.split( words ).length !== 2 ) continue;
				const [ before, after ] = text[ 0 ]!.data.split( words ) as [ string, string ];
				const copy = $other( '<a>' ).attr( Object.fromEntries( Object.entries( link.attribs ).filter( ( [ name ] ) => name !== 'id' && ! CAPTURE_ATTRIBUTE.test( name ) ) ) ).text( words );
				$other( text[ 0 ]! ).replaceWith( $other( '<i>' ).append( new Text( before ), copy, new Text( after ) ).contents() );
				linked.add( key );
			}
		} );
	}
	return { ...documents, ...Object.fromEntries( [ ...linked ].map( key => [ key, parsed.get( key )!.html() ] ) ) };
}

interface Position { id: string; tag: string; words: string; index: number; count: number }

const equals = ( $: cheerio.CheerioAPI, { id, tag, words }: Pick< Position, 'id' | 'tag' | 'words' > ) =>
	$( '[id]' ).filter( ( _i, node ) => node.attribs.id === id ).first().find( tag ).addBack( tag ).filter( ( _i, node ) => $( node ).text() === words );

function place( $: cheerio.CheerioAPI, element: cheerio.Cheerio< Element > ): Position | undefined {
	const id = element.closest( '[id]' ).attr( 'id' );
	const node = element.get( 0 );
	if ( ! id || ! node ) return undefined;
	const key = { id, tag: node.tagName, words: element.text() };
	const all = equals( $, key );
	return { ...key, index: all.index( node ), count: all.length };
}
