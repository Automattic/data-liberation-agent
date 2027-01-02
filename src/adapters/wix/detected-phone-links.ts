import { ownDocument } from '../../lib/parsed-documents.js';

const DETECTOR_LINK = 'a[data-auto-recognition="true"][href^="tel:" i]';
const YEAR = '(?:19|20)\\d{2}';
const YEAR_RANGE = new RegExp( `^${ YEAR }\\s*[-–—/]\\s*(?:${ YEAR }|\\d{2})$` );
const MONTH = '(?:0?[1-9]|1[0-2])';
const DAY = '(?:0?[1-9]|[12][0-9]|3[01])';
const DATE = new RegExp( `^(?:${ YEAR }([-/.])${ MONTH }\\1${ DAY }|${ MONTH }([-/.])${ DAY }\\2${ YEAR }|${ DAY }([-/.])${ MONTH }\\3${ YEAR })$` );
const PRICE = /^(?:\p{Sc}\s*[\d.,]+|[\d.,]+\s*\p{Sc})$/u;
const NUMERIC = /^[\d\s.,()/–—-]+$/;

function isFalsePhoneNumber( text: string, dial: string ): boolean {
	const digits = text.replace( /\D/g, '' );
	// Only classify copied numeric text. Leave explicit country codes,
	// extensions, and other differently spelled dial targets alone.
	if ( ! digits || dial.replace( /\D/g, '' ) !== digits ) return false;
	if ( PRICE.test( text ) ) return dial === text || NUMERIC.test( dial );
	return NUMERIC.test( dial ) && NUMERIC.test( text ) && (
		digits.length < 7 || /^\d{9}$/.test( text ) || YEAR_RANGE.test( text ) || DATE.test( text )
	);
}

/** Wix explicitly marks its own links. Unwrap false positives without altering authored links or child markup. */
export function withoutWixFalsePhoneLinks( html: string ): string {
	if ( ! /data-auto-recognition/i.test( html ) || ! /tel:/i.test( html ) ) return html;
	const $ = ownDocument( html );
	let changed = false;
	$( DETECTOR_LINK ).each( ( _index, link ) => {
		const anchor = $( link );
		if ( ! isFalsePhoneNumber( anchor.text().trim(), link.attribs.href!.slice( 4 ).trim() ) ) return;
		anchor.replaceWith( anchor.contents() );
		changed = true;
	} );
	return changed ? $.html() : html;
}
