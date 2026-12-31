import type { SiteRouteScope } from '../../platform/types.js';
import { documentRequestUrl, orderQueryParams, withoutQueryParams } from './route-key.js';

/** Validate once at the owning boundary; malformed ownership must not widen capture. */
export function validateRouteScope( scope: SiteRouteScope ): void {
	const origin = new URL( scope.origin );
	if ( ![ 'http:', 'https:' ].includes( origin.protocol ) || origin.origin !== scope.origin ||
		!Array.isArray( scope.pathPrefixes ) || !scope.pathPrefixes.length || ( scope.excludedPathPrefixes !== undefined && !Array.isArray( scope.excludedPathPrefixes ) ) ||
		[ ...scope.pathPrefixes, ...( scope.excludedPathPrefixes ?? [] ), ...Object.entries( scope.pathAliases ?? {} ).flat() ].some( path => {
			if ( typeof path !== 'string' || !path.startsWith('/') || (path !== '/' && path.endsWith('/')) ) return true;
			const parsed = new URL( path, origin );
			return parsed.origin !== origin.origin || parsed.pathname !== path || !!parsed.search || !!parsed.hash;
		} ) || ( scope.ignoredQueryParams !== undefined && ( !Array.isArray( scope.ignoredQueryParams ) ||
			scope.ignoredQueryParams.some( entry => typeof entry !== 'string' || !/^[^=]+(=.+)?$/.test( entry ) ) ) ) ||
		( scope.plusIsSpaceInPath !== undefined && typeof scope.plusIsSpaceInPath !== 'boolean' ) ) throw new Error( 'Invalid adapter route scope' );
}

/**
 * Route identity inside an adapter scope: the document request with query parameter order, platform-specific parameters and spellings normalized.
 * A key compares routes; it can be a spelling the source never published, so request `RouteSpellings.of( url )` instead.
 */
export function scopedRouteKey( url: string, scope?: SiteRouteScope ): string {
	const key = new URL( scopedAddress( url, scope, true ) );
	orderQueryParams( key );
	return key.href;
}

/** `foldSpaces` spells `%20` as `+` where the scope reads them alike; without it the path keeps the spelling `url` has. */
function scopedAddress( url: string, scope: SiteRouteScope | undefined, foldSpaces: boolean ): string {
	const key = documentRequestUrl( url );
	const ignored = scope?.ignoredQueryParams;
	const plusSpaces = scope?.plusIsSpaceInPath === true;
	const aliases = scope?.pathAliases;
	if ( !ignored?.length && !plusSpaces && !aliases ) return key;
	const parsed = new URL( key );
	if ( ignored?.length ) {
		withoutQueryParams( parsed, name => ignored.includes( name ) );
		// A `name=value` entry drops the parameter only when it carries that value.
		for ( const entry of ignored ) {
			const split = entry.indexOf( '=' );
			const name = entry.slice( 0, split ), value = entry.slice( split + 1 );
			// Deleting re-serializes the query, so only touch URLs that carry the pair.
			if ( split > 0 && parsed.searchParams.has( name, value ) ) parsed.searchParams.delete( name, value );
		}
	}
	const folded = plusSpaces ? parsed.pathname.replace( /%20/g, '+' ) : parsed.pathname;
	if ( foldSpaces ) parsed.pathname = folded;
	if ( aliases && !parsed.search ) {
		const path = folded.replace( /\/$/, '' );
		if ( Object.hasOwn( aliases, path ) ) parsed.pathname = aliases[ path ]!;
	}
	return parsed.href;
}

/**
 * The address each route is requested at: the first spelling the source
 * published for its key. The scope says which spellings name one route, not
 * that the server answers them all. One capture shares one instance, so every
 * phase names a route by the same address.
 */
export class RouteSpellings {
	private readonly published = new Map< string, string >();

	constructor( private readonly scope?: SiteRouteScope, published: Iterable< string > = [] ) {
		for ( const url of published ) this.of( url );
	}

	/** The request address of the route `url` names; an unseen route takes the spelling `url` has. */
	of( url: string ): string {
		const key = scopedRouteKey( url, this.scope );
		return this.published.get( key ) ?? this.redirect( url );
	}

	/** The source redirected this route to `url`, so that spelling is the one it answers. */
	redirect( url: string ): string {
		const address = scopedAddress( url, this.scope, false );
		this.published.set( scopedRouteKey( url, this.scope ), address );
		return address;
	}
}

/** Route admission only. Native resources remain independent of customer namespaces. */
export function routeInScope( url: string, scope?: SiteRouteScope ): boolean {
	if ( !scope ) return true;
	const parsed = new URL( url );
	const matches = ( prefix: string ) => prefix === '/' || parsed.pathname === prefix || parsed.pathname.startsWith( `${prefix}/` );
	return parsed.origin === scope.origin && scope.pathPrefixes.some( matches ) &&
		!scope.excludedPathPrefixes?.some( matches );
}
