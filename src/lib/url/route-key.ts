/** Click and campaign identifiers analytics appends to links; they never select a different document. */
const TRACKING_PARAMS = new Set( [ 'fbclid', 'gclid', 'gbraid', 'wbraid', 'dclid', 'msclkid', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi', 'igshid', 'yclid', 'twclid', 'ttclid', 'li_fat_id' ] );

/** Whether a query parameter is analytics tracking rather than document state. */
export function isTrackingParam( name: string ): boolean {
	const key = name.toLowerCase();
	return key.startsWith( 'utm_' ) || TRACKING_PARAMS.has( key );
}

/** Drop query parameters by name; an emptied query leaves no trailing `?`. */
export function withoutQueryParams( url: URL, drop: ( name: string ) => boolean ): void {
	for ( const name of new Set( url.searchParams.keys() ) ) if ( drop( name ) ) url.searchParams.delete( name );
}

/**
 * Address of a document request: a fragment is client-side and tracking
 * parameters are analytics; path, scheme and any other query are not aliases.
 */
export function documentRequestUrl( url: string ): string {
	const parsed = new URL( url );
	parsed.hash = '';
	withoutQueryParams( parsed, isTrackingParam );
	return parsed.href;
}

/** Request address of a static file, whose query is navigation state only. */
export function staticFileRequestUrl( url: string ): string {
	const parsed = new URL( documentRequestUrl( url ) );
	parsed.search = '';
	return parsed.href;
}

/**
 * Comparison key for a query: parameters ordered by name, each kept as written.
 * Repeated parameters keep their order, which a server can read as a list.
 */
export function orderQueryParams( url: URL ): void {
	const parameters = url.search.slice( 1 ).split( '&' );
	if ( parameters.length < 2 ) return;
	const named = parameters.map( parameter => ( { parameter, name: new URLSearchParams( parameter ).keys().next().value ?? '' } ) );
	named.sort( ( left, right ) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0 );
	url.search = named.map( ( { parameter } ) => parameter ).join( '&' );
}

/** Navigation rendition: require the exact origin and path, ignoring query and fragment. */
export function sameDocumentPath( address: string, intended: string ): boolean {
	try {
		const target = new URL( address );
		const current = new URL( intended );
		return target.origin === current.origin && target.pathname === current.pathname && ! target.username && ! target.password;
	} catch {
		return false;
	}
}

/**
 * Resource identity: `URL` escapes raw characters but keeps the hex case of
 * authored escapes. Nothing is decoded, so `%2B` and `+`, or a literal `%` and
 * `%25`, stay different files. Unlike `normalizedUrl`, no route alias applies.
 */
export function urlSpellingKey( url: string ): string {
	return new URL( url ).href.replace( /%[\da-f]{2}/gi, escape => escape.toUpperCase() );
}

/** Discovery identity: path encoding, slash and query parameter order variants share a route; origin and document queries do not. */
export function normalizedUrl( url: string ): string {
	const parsed = new URL( documentRequestUrl( url ) );
	// Decode only RFC 3986 pchar literals (unreserved, sub-delims, ':' and '@').
	// Separators and '%' stay escaped, so this cannot change path structure or
	// recursively decode an escaped escape. Canonicalize all remaining hex.
	parsed.pathname = parsed.pathname.replace( /%[\da-f]{2}/gi, escape => {
		const character = String.fromCharCode( parseInt( escape.slice( 1 ), 16 ) );
		return /^[A-Za-z0-9._~!$&'()*+,;=:@-]$/.test( character ) ? character : escape.toUpperCase();
	} ).replace( /\/$/, '' ) || '/';
	orderQueryParams( parsed );
	return parsed.href;
}
