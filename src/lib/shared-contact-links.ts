import type * as cheerio from 'cheerio';
import { Text, type AnyNode, type Element } from 'domhandler';
import { ownDocument, readDocument } from './parsed-documents.js';

const CONTACT_LINK = 'a[href^="tel:" i],a[href^="mailto:" i],a[href^="sms:" i]';
const CAPTURE_ATTRIBUTE = /^data-blocks-engine-/;
const PHONE_LINK = 'a[href^="tel:" i]';
const PHONE_DOCUMENTS = new Set( [ 'mobile', 'phone' ] );
const NODE_STAMPS = new Set( [ 'data-blocks-engine-node-id', 'data-blocks-engine-capture-initial-node', 'data-blocks-engine-capture-reconcile-node' ] );
const YEAR = '(?:19|20)\\d{2}';
const YEAR_RANGE = new RegExp( `^${ YEAR }\\s*[-–—/]\\s*(?:${ YEAR }|\\d{2})$` );
const MONTH = '(?:0?[1-9]|1[0-2])';
const DAY = '(?:0?[1-9]|[12][0-9]|3[01])';
const DATE = new RegExp( `^(?:${ YEAR }([-/.])${ MONTH }\\1${ DAY }|${ MONTH }([-/.])${ DAY }\\2${ YEAR }|${ DAY }([-/.])${ MONTH }\\3${ YEAR })$` );
const PRICE = /^(?:\p{Sc}\s*[\d.,]+|[\d.,]+\s*\p{Sc})$/u;
const digits = ( text: string ) => text.replace( /\D/g, '' );

function isDetectorLink( link: Element, text: string ): boolean {
	if ( Object.keys( link.attribs ).some( name => name !== 'href' && ! NODE_STAMPS.has( name ) ) ) return false;
	const dial = link.attribs.href!.slice( 4 );
	// An explicit dial string (country code, extension, or unrelated numeric
	// target) is not evidence that a detector copied the displayed digits.
	const displayedDigits = digits( text );
	if ( ! displayedDigits || digits( dial ) !== displayedDigits ) return false;
	if ( PRICE.test( text ) && ( dial === text || /^[\d\s.,]+$/.test( dial ) ) ) return true;
	const numeric = /^[\d\s.()/–—-]+$/;
	return numeric.test( dial ) && numeric.test( text ) && ( displayedDigits.length < 7 || YEAR_RANGE.test( text ) || DATE.test( text ) );
}

function overlapsAnchor( $: cheerio.CheerioAPI, element: cheerio.Cheerio<AnyNode>, start: number, end: number ): boolean {
	let offset = 0;
	return element.contents().toArray().some( node => {
		const child = $( node );
		const from = offset;
		offset += child.text().length;
		return from < end && offset > start && ( child.is( 'a' ) || overlapsAnchor( $, child.filter( '*' ), start - from, end - from ) );
	} );
}

/** Unwrap detector links before merging, including in documents that ship separately. */
export function withoutDetectedPhoneLinks( documents: Record<string, string> ): Record<string, string> {
	if ( ! documents.desktop ) return documents;
	const cleaned = { ...documents };
	for ( const key of PHONE_DOCUMENTS ) {
		const html = documents[ key ];
		if ( ! html || ! /tel:/i.test( html ) ) continue;
		const phone = ownDocument( html ), desktop = readDocument( documents.desktop );
		let changed = false;
		phone( PHONE_LINK ).each( ( _i, link ) => {
			const anchor = phone( link ), words = anchor.text();
			if ( ! isDetectorLink( link, words.trim() ) ) return;
			const position = place( phone, anchor.parent() );
			if ( ! position ) return;
			const matches = equals( desktop, position );
			if ( matches.length !== position.count ) return;
			const match = matches.eq( position.index );
			if ( match.closest( 'a' ).length ) return;
			// Compare this occurrence, not another copy of the same words elsewhere in the paragraph.
			const siblings = anchor.parent().contents().toArray();
			const start = phone( siblings.slice( 0, siblings.indexOf( link ) ) ).text().length;
			if ( overlapsAnchor( desktop, match, start, start + words.length ) ) return;
			anchor.replaceWith( anchor.contents() );
			changed = true;
		} );
		if ( changed ) cleaned[ key ] = phone.html();
	}
	return cleaned;
}

/**
 * A site can link a phone number or address it recognizes in plain text for
 * some devices only (tap-to-call on phones). The text is the same, so the
 * devices can share the link instead of shipping the surrounding component
 * twice. For phone-document differences in tel: links, preserve the source's
 * device-specific behavior unless detector evidence already removed the link.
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
	for ( const [ source, $ ] of parsed ) {
		$( CONTACT_LINK ).each( ( _i, link ) => {
			const words = $( link ).text();
			if ( ! words.trim() || $( link ).children().length || ! $( link ).parent().length ) return;
			const position = place( $, $( link ).parent() );
			if ( ! position ) return;
			for ( const [ key, $other ] of parsed ) {
				if ( $other === $ ) continue;
				if ( /^tel:/i.test( link.attribs.href! ) && ( PHONE_DOCUMENTS.has( source ) || PHONE_DOCUMENTS.has( key ) ) ) continue;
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

function equals( $: cheerio.CheerioAPI, { id, tag, words }: Pick< Position, 'id' | 'tag' | 'words' > ) {
	const scope = $( '[id]' ).filter( ( _i, node ) => node.attribs.id === id );
	return ( scope.length === 1 ? scope : $( [] ) ).find( tag ).addBack( tag ).filter( ( _i, node ) => $( node ).text() === words );
}

function place( $: cheerio.CheerioAPI, element: cheerio.Cheerio< Element > ): Position | undefined {
	const id = element.closest( '[id]' ).attr( 'id' );
	const node = element.get( 0 );
	if ( ! id || ! node ) return undefined;
	const key = { id, tag: node.tagName, words: element.text() };
	const all = equals( $, key );
	const index = all.index( node );
	return index < 0 ? undefined : { ...key, index, count: all.length };
}
