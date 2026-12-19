import type { SiteRouteScope } from '../../platform/types.js';
import { documentRequestUrl, withoutQueryParams } from './route-key.js';

/** Validate once at the owning boundary; malformed ownership must not widen capture. */
export function validateRouteScope( scope: SiteRouteScope ): void {
	const origin = new URL( scope.origin );
	if ( ![ 'http:', 'https:' ].includes( origin.protocol ) || origin.origin !== scope.origin ||
		!Array.isArray( scope.pathPrefixes ) || !scope.pathPrefixes.length || ( scope.excludedPathPrefixes !== undefined && !Array.isArray( scope.excludedPathPrefixes ) ) ||
		[ ...scope.pathPrefixes, ...( scope.excludedPathPrefixes ?? [] ) ].some( path => {
			if ( typeof path !== 'string' || !path.startsWith('/') || (path !== '/' && path.endsWith('/')) ) return true;
			const parsed = new URL( path, origin );
			return parsed.origin !== origin.origin || parsed.pathname !== path || !!parsed.search || !!parsed.hash;
		} ) || ( scope.ignoredQueryParams !== undefined && ( !Array.isArray( scope.ignoredQueryParams ) ||
			scope.ignoredQueryParams.some( name => typeof name !== 'string' || !name ) ) ) ||
		( scope.plusIsSpaceInPath !== undefined && typeof scope.plusIsSpaceInPath !== 'boolean' ) ) throw new Error( 'Invalid adapter route scope' );
}

/** Route identity inside an adapter scope: the document request minus the platform's non-semantic parameters and spellings. */
export function scopedRouteKey( url: string, scope?: SiteRouteScope ): string {
	const key = documentRequestUrl( url );
	const ignored = scope?.ignoredQueryParams;
	const plusSpaces = scope?.plusIsSpaceInPath === true;
	if ( !ignored?.length && !plusSpaces ) return key;
	const parsed = new URL( key );
	if ( ignored?.length ) withoutQueryParams( parsed, name => ignored.includes( name ) );
	if ( plusSpaces ) parsed.pathname = parsed.pathname.replace( /%20/g, '+' );
	return parsed.href;
}

/** Route admission only. Native resources remain independent of customer namespaces. */
export function routeInScope( url: string, scope?: SiteRouteScope ): boolean {
	if ( !scope ) return true;
	const parsed = new URL( url );
	const matches = ( prefix: string ) => prefix === '/' || parsed.pathname === prefix || parsed.pathname.startsWith( `${prefix}/` );
	return parsed.origin === scope.origin && scope.pathPrefixes.some( matches ) &&
		!scope.excludedPathPrefixes?.some( matches );
}
