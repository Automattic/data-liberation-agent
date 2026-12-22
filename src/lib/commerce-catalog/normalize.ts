/**
 * Value normalisation shared by every commerce extractor: prices become
 * two-place decimal strings without a currency symbol, availability becomes a
 * boolean (null when the source does not say), descriptions become plain
 * text, and URLs resolve against the page that published them.
 */
import * as cheerio from 'cheerio';

/**
 * A price as a two-place decimal string, or null when it is not one number.
 * Accepts numbers and strings with a currency symbol or code, thousands
 * separators and a `.` or `,` decimal separator (`€ 1.234,50`, `$1,234.50`).
 */
export function decimalPrice( value: unknown ): string | null {
	if ( typeof value === 'number' ) return Number.isFinite( value ) && value >= 0 ? value.toFixed( 2 ) : null;
	if ( typeof value !== 'string' ) return null;
	let text = value.replace( /[\s\u00a0]/g, '' ).replace( /^[^\d]*?(?=\d)/, '' ).replace( /[^\d.,]+$/, '' );
	if ( ! /^\d[\d.,]*$/.test( text ) ) return null;
	const lastDot = text.lastIndexOf( '.' );
	const lastComma = text.lastIndexOf( ',' );
	if ( lastDot >= 0 && lastComma >= 0 ) {
		// The later separator is the decimal one.
		text = lastDot > lastComma ? text.replace( /,/g, '' ) : text.replace( /\./g, '' ).replace( ',', '.' );
	} else if ( lastComma >= 0 ) {
		// `1,234` and `1,234,567` group thousands; `15,00` and `15,5` are decimals.
		text = /^\d{1,3}(?:,\d{3})+$/.test( text ) ? text.replace( /,/g, '' ) : ( text.split( ',' ).length === 2 ? text.replace( ',', '.' ) : '' );
	} else if ( lastDot >= 0 && text.split( '.' ).length > 2 ) {
		text = /^\d{1,3}(?:\.\d{3})+$/.test( text ) ? text.replace( /\./g, '' ) : '';
	}
	const number = Number( text );
	return text !== '' && Number.isFinite( number ) ? number.toFixed( 2 ) : null;
}

const IN_STOCK = /(?:InStock|LimitedAvailability|PreOrder|PreSale|OnlineOnly|InStoreOnly|BackOrder|MadeToOrder)$/i;
const OUT_OF_STOCK = /(?:OutOfStock|SoldOut|Discontinued|Reserved)$/i;

/** schema.org `ItemAvailability` (full URL or short name) as a boolean. */
export function availability( value: unknown ): boolean | null {
	if ( typeof value === 'boolean' ) return value;
	if ( typeof value !== 'string' ) return null;
	const text = value.trim();
	if ( IN_STOCK.test( text ) ) return true;
	if ( OUT_OF_STOCK.test( text ) ) return false;
	return null;
}

/** HTML or text as collapsed plain text; null when empty. */
export function plainText( value: unknown ): string | null {
	if ( typeof value !== 'string' ) return null;
	const text = ( /<[a-z!/]/i.test( value ) ? cheerio.load( `<body>${ value }</body>` )( 'body' ).text() : cheerio.load( `<body>${ value.replace( /</g, '&lt;' ) }</body>` )( 'body' ).text() )
		.replace( /\s+/g, ' ' ).trim();
	return text || null;
}

/** An absolute http(s) URL resolved against `base`, or null. */
export function absoluteUrl( value: unknown, base: string ): string | null {
	if ( typeof value !== 'string' || ! value.trim() ) return null;
	try {
		const url = new URL( value.trim(), base );
		return /^https?:$/.test( url.protocol ) ? url.href : null;
	} catch {
		return null;
	}
}

/** The product's own URL: query and fragment dropped (`?variant=` names a variant, not a product). */
export function productUrl( value: string ): string {
	const url = new URL( value );
	url.search = '';
	url.hash = '';
	return url.href;
}

/** The last non-empty path segment, decoded. */
export function slugFromUrl( value: string ): string | null {
	try {
		const segment = new URL( value ).pathname.split( '/' ).filter( Boolean ).pop();
		return segment ? decodeURIComponent( segment ) : null;
	} catch {
		return null;
	}
}

/**
 * The slug a product URL and name give a product: the last path segment,
 * unless the name's own slashes split it. `Ribbon 5000/Roll` at
 * `/ribbons/ribbon-5000/roll` is `ribbon-5000-roll`, because `roll` alone names
 * no product. The trailing segments must spell the name's slash-separated
 * parts exactly. Null when the URL has no path.
 */
export function productSlug( url: string, name: string ): string | null {
	const last = slugFromUrl( url );
	const parts = name.split( '/' );
	if ( ! last || parts.length < 2 ) return last;
	try {
		const tail = new URL( url ).pathname.split( '/' ).filter( Boolean ).slice( -parts.length ).map( segment => decodeURIComponent( segment ) );
		const spelling = ( value: string ) => value.normalize( 'NFKD' ).toLowerCase().replace( /[^\p{L}\p{N}]+/gu, '' );
		return tail.length === parts.length && parts.every( ( part, index ) => spelling( part ) !== '' && spelling( part ) === spelling( tail[ index ]! ) ) ? tail.join( '-' ) : last;
	} catch {
		return last;
	}
}

/** A name as a URL slug. */
export function slugify( value: string ): string {
	return value.normalize( 'NFKD' ).replace( /[\u0300-\u036f]/g, '' ).toLowerCase().replace( /[^a-z0-9]+/g, '-' ).replace( /^-|-$/g, '' );
}

/** An ISO 4217 code, upper-cased, or null. */
export function currencyCode( value: unknown ): string | null {
	return typeof value === 'string' && /^[A-Za-z]{3}$/.test( value.trim() ) ? value.trim().toUpperCase() : null;
}

/** Unique non-empty strings, in first-seen order. */
export function unique( values: Iterable< string | null | undefined > ): string[] {
	return [ ...new Set( [ ...values ].filter( ( value ): value is string => typeof value === 'string' && value.trim() !== '' ) ) ];
}

/** Current, regular and sale prices from a selling price and an optional higher list price. */
export function pricePair( price: string | null, listPrice: string | null ): { price: string | null; sale_price: string | null; regular_price: string | null } {
	if ( price && listPrice && Number( listPrice ) > Number( price ) ) return { price, sale_price: price, regular_price: listPrice };
	return { price, sale_price: null, regular_price: price ?? listPrice };
}
