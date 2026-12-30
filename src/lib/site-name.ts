/** Separators sites put between a page's own title and the site name. */
const TITLE_SEPARATOR = /\s+[|\-–—·•]\s+/;

function segments( title: string ): string[] {
	return [ ...new Set( title.split( TITLE_SEPARATOR ).map( segment => segment.trim() ).filter( Boolean ) ) ];
}

/**
 * The site name a discovered title carries, trimmed to the one segment every
 * captured route title repeats.
 *
 * Discovery reads the homepage's document title, which usually pairs the site
 * name with a page title or tagline ("Acme | Hand-made widgets"). Which side
 * holds the name varies by site, but the name is the part every page repeats
 * ("About us | Acme"). The discovered title is only ever trimmed to that
 * segment: without two route titles, without exactly one shared segment, or
 * when the shared segment is not part of the discovered title, it is kept.
 */
export function siteNameFromRouteTitles( title: string | undefined, routeTitles: readonly string[] ): string | undefined {
	const titles = routeTitles.map( routeTitle => routeTitle.trim() ).filter( Boolean );
	if ( titles.length < 2 ) return title;
	const shared = titles.map( segments ).reduce( ( common, next ) => common.filter( segment => next.includes( segment ) ) );
	if ( shared.length !== 1 ) return title;
	const [ name ] = shared;
	if ( title === undefined || segments( title ).includes( name! ) ) return name;
	return title;
}

/**
 * `title` without a trailing separator and `siteName` ("Tote — Acme" → "Tote"),
 * the suffix sites append to document titles and some platforms to their
 * structured data. A title that is only the site name is kept.
 */
export function withoutSiteName( title: string, siteName: string | undefined ): string {
	if ( ! siteName || ! title.endsWith( siteName ) ) return title;
	const separator = title.slice( 0, -siteName.length ).match( new RegExp( `${ TITLE_SEPARATOR.source }$` ) );
	return separator && separator.index ? title.slice( 0, separator.index ) : title;
}

// Common schema.org Organization types; an arbitrary named Thing (such as a
// Person or Product) is not evidence of the site's name.
const ORGANIZATION_TYPES = new Set( [
	'Organization', 'LocalBusiness', 'Corporation', 'Restaurant', 'Store',
	'ProfessionalService', 'HomeAndConstructionBusiness', 'GeneralContractor',
	'FoodEstablishment', 'LodgingBusiness', 'Hotel', 'MedicalBusiness',
	'MedicalOrganization', 'HealthAndBeautyBusiness', 'AutomotiveBusiness',
	'FinancialService', 'RealEstateAgent', 'TravelAgency', 'EntertainmentBusiness',
	'SportsActivityLocation', 'EducationalOrganization', 'School', 'CollegeOrUniversity',
	'GovernmentOrganization', 'NGO', 'NonprofitOrganization', 'PerformingGroup', 'SportsOrganization',
] );

/**
 * Prefer the site's explicit schema.org WebSite name, falling back to a declared
 * organization name only when no WebSite name exists in any JSON-LD script.
 * A WebSite name can be the address label a platform filled in ("acmebakery");
 * when the organization spells the same letters as words ("Acme Bakery"), that
 * spelling is the name. Labels often merge a letter repeated across words.
 */
export function declaredSiteName( html: string ): string | undefined {
	let siteName: string | undefined;
	let organizationName: string | undefined;
	for ( const node of jsonLdNodes( html ) ) {
		if ( typeof node.name !== 'string' || ! node.name.trim() ) continue;
		if ( siteName === undefined && types( node ).includes( 'WebSite' ) ) siteName = node.name.trim();
		if ( organizationName === undefined && isOrganization( node ) ) organizationName = node.name.trim();
	}
	if ( siteName === undefined || organizationName === undefined ) return siteName ?? organizationName;
	const letters = ( name: string ) => name.normalize( 'NFKD' ).replace( /[^\p{L}\p{N}]/gu, '' ).toLowerCase().replace( /(.)\1+/gu, '$1' );
	return /^[\p{Ll}\p{N}-]+$/u.test( siteName ) && letters( siteName ) === letters( organizationName ) ? organizationName : siteName;
}

/** A schema.org PostalAddress, in its own property names. */
export interface PostalAddress {
	street_address?: string;
	locality?: string;
	region?: string;
	postal_code?: string;
	/** ISO 3166-1 alpha-2 country code. */
	country: string;
}

/**
 * The first declared organization's postal address. A country is required,
 * and only as an ISO 3166-1 alpha-2 code, so the address always names one
 * country unambiguously; each other part is kept only when declared.
 */
export function declaredPostalAddress( html: string ): PostalAddress | undefined {
	for ( const node of jsonLdNodes( html ) ) {
		if ( ! isOrganization( node ) || ! node.address || typeof node.address !== 'object' ) continue;
		const address = node.address as Record< string, unknown >;
		const text = ( value: unknown ) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
		const countryValue = address.addressCountry && typeof address.addressCountry === 'object' ? ( address.addressCountry as { name?: unknown } ).name : address.addressCountry;
		const country = text( countryValue )?.toUpperCase();
		if ( ! country || ! /^[A-Z]{2}$/.test( country ) ) continue;
		const parts = { street_address: text( address.streetAddress ), locality: text( address.addressLocality ), region: text( address.addressRegion ), postal_code: text( address.postalCode ) };
		return { ...Object.fromEntries( Object.entries( parts ).filter( ( [ , value ] ) => value !== undefined ) ), country };
	}
	return undefined;
}

type JsonLdNode = Record< string, unknown >;

/** Every node the page's JSON-LD scripts declare, `@graph` members included. */
function jsonLdNodes( html: string ): JsonLdNode[] {
	const nodes: JsonLdNode[] = [];
	for ( const [ , json ] of html.matchAll( /<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi ) ) {
		let data: unknown;
		try {
			data = JSON.parse( json! );
		} catch {
			continue;
		}
		for ( const node of Array.isArray( data ) ? data : [ data ] ) {
			const members = node && typeof node === 'object' && Array.isArray( ( node as { '@graph'?: unknown } )[ '@graph' ] ) ? ( node as { '@graph': unknown[] } )[ '@graph' ] : [ node ];
			for ( const member of members ) if ( member && typeof member === 'object' ) nodes.push( member as JsonLdNode );
		}
	}
	return nodes;
}

function types( node: JsonLdNode ): unknown[] {
	return Array.isArray( node[ '@type' ] ) ? node[ '@type' ] : [ node[ '@type' ] ];
}

function isOrganization( node: JsonLdNode ): boolean {
	return types( node ).some( type => typeof type === 'string' && ORGANIZATION_TYPES.has( type ) );
}
