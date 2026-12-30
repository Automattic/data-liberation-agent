import { ROUTE_OMITTED_PLATFORM_PAGE } from '../capture-usability.js';
import { mapPool } from '../concurrency.js';
import { orElse } from '../failure-class.js';
import { safeFetch } from '../media-fetch/safe-fetch.js';
import { SOURCE_DOCUMENT_MAX_BYTES } from '../source-document-policy.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { documentRequestUrl } from '../url/route-key.js';
import { routeInScope, scopedRouteKey } from '../url/route-scope.js';
import type { EntrySource } from './entry-source.js';

/** Share bounded server-document probes between inventory and linked discovery. */
export function routeOmissionProbe( source: EntrySource, governors: SourceRequestGovernors ) {
	const rule = source.adapter.liberation?.routeOmission;
	if ( ! rule ) return undefined;
	const origin = new URL( source.sourceUrl ).origin;
	const inScope = ( url: string ) => new URL( url ).origin === origin && routeInScope( url, source.routeScope );
	const entry = scopedRouteKey( source.sourceUrl, source.routeScope );
	const checked = new Map< string, ReturnType< typeof inspect > >();
	const inspect = async ( url: string ) => {
		try {
			const response = await safeFetch( url, {
				governors, timeoutMs: 15_000, maxBytes: SOURCE_DOCUMENT_MAX_BYTES,
				authorizeUrl: target => {
					if ( ! inScope( target ) ) {
						throw new Error( 'Route omission probe outside the source scope' ); // failure-class: operational
					}
				},
			} );
			if ( response.status < 200 || response.status >= 300 ||
				! /^text\/html(?:;|$)/i.test( response.headers.get( 'content-type' ) ?? '' ) ||
				scopedRouteKey( response.finalUrl, source.routeScope ) !== scopedRouteKey( url, source.routeScope ) ) return undefined;
			return rule.inspect( response.body.toString( 'utf8' ), response.finalUrl );
		} catch ( error ) {
			// Unavailable evidence cannot exclude an authored document.
			return orElse( undefined )( error );
		}
	};
	const probe = async ( urls: readonly string[] ) => {
		const candidates = urls.filter( url => URL.canParse( url ) && scopedRouteKey( url, source.routeScope ) !== entry &&
			inScope( url ) && rule.candidate( new URL( url ) ) );
		return mapPool( candidates, 6, async url => {
			const key = scopedRouteKey( url, source.routeScope );
			let promise = checked.get( key );
			if ( ! promise ) checked.set( key, promise = inspect( url ) );
			return { url, result: await promise };
		} );
	};
	return async ( urls: readonly string[] ) => {
		const results = await probe( urls );
		// An omitted page may be the only place that advertises the other tabs.
		// Confirm those links separately, without crawling the omitted pages recursively.
		const related = new Set( results.flatMap( ( { result } ) => result?.relatedUrls?.slice( 0, 16 ) ?? [] ) );
		for ( const { url } of results ) related.delete( url );
		return [ ...results, ...await probe( [ ...related ] ) ].flatMap( ( { url, result } ) =>
			result ? [ { code: ROUTE_OMITTED_PLATFORM_PAGE, url: documentRequestUrl( url ), reason: result.reason } ] : []
		);
	};
}
