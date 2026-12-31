import { expect, it } from 'vitest';
import { LinkedFrontier } from '../screenshot/linked-frontier.js';
import { soloistAdapter } from '../../adapters/soloist/index.js';
import { documentRequestUrl } from './route-key.js';
import { RouteSpellings, routeInScope, scopedRouteKey, validateRouteScope } from './route-scope.js';

it( 'uses adapter-owned segment boundaries before required frontier accounting, preserving queries and exact addresses', () => {
	const scope = soloistAdapter.routeScope!( 'https://soloist.ai/customer/about' );
	const frontier = new LinkedFrontier( {maxPages: 3}, Date.now(), scope );
	for ( const url of [ 'https://soloist.ai/', 'https://soloist.ai/?utm_source=badge', 'https://soloist.ai/customer-two', 'https://soloist.ai/other/', 'https://elsewhere.test/customer' ] ) expect( frontier.admit(url, 0) ).toBe(false);
	for ( const url of [ 'https://soloist.ai/customer', 'https://soloist.ai/customer?view=one', 'https://soloist.ai/customer?view=two' ] ) expect( frontier.admit(url, 0) ).toBe(true);
	expect( frontier.required.size ).toBe(3);
	expect( frontier.diagnostics ).toEqual([]);
	expect( routeInScope('https://soloist.ai/customer/../other', scope) ).toBe(false);
	expect( routeInScope('https://ordinary.test/about') ).toBe(true);
} );

it( 'refuses malformed excluded prefixes rather than widening ownership', () => {
	for ( const excludedPathPrefixes of [ ['web'], ['/web/'], ['/web/../other'], ['/web?view=one'], ['//elsewhere.test/web'] ] ) {
		expect( () => validateRouteScope( { origin: 'https://source.test', pathPrefixes: ['/'], excludedPathPrefixes } ) ).toThrow();
	}
} );

it( 'refuses malformed declarations rather than widening ownership', () => {
	for ( const pathPrefixes of [ [], ['tenant'], ['/tenant/'], ['/tenant/../other'], ['/tenant?view=one'], ['//elsewhere.test/tenant'] ] ) expect( () => validateRouteScope( {origin: 'https://source.test', pathPrefixes} ) ).toThrow();
} );

it( 'drops a name=value entry only for that exact value', () => {
	const scope = { origin: 'https://source.test', pathPrefixes: ['/'], ignoredQueryParams: [ 'view=0', 'ref' ] };
	expect( () => validateRouteScope( scope ) ).not.toThrow();
	expect( scopedRouteKey( 'https://source.test/a?view=0&ref=x', scope ) ).toBe( 'https://source.test/a' );
	expect( scopedRouteKey( 'https://source.test/a?view=1', scope ) ).toBe( 'https://source.test/a?view=1' );
	expect( scopedRouteKey( 'https://source.test/a?view=00&id=2', scope ) ).toBe( 'https://source.test/a?id=2&view=00' );
	for ( const url of [ 'https://source.test/search?q=a%20b', 'https://source.test/feeds?flag', 'https://source.test/a?p=%7E&view=1' ] ) {
		expect( scopedRouteKey( url, scope ) ).toBe( documentRequestUrl( url ) );
	}
	for ( const ignoredQueryParams of [ ['=0'], ['view='] ] ) expect( () => validateRouteScope( { ...scope, ignoredQueryParams } ) ).toThrow();
} );

it( 'keys parameter order variants as one route requested at its first spelling', () => {
	const first = 'https://source.test/list?tag=2&q=a%20b&tag=1&flag', other = 'https://source.test/list?flag&q=a%20b&tag=2&tag=1';
	expect( scopedRouteKey( first ) ).toBe( other );
	expect( scopedRouteKey( other ) ).toBe( other );
	expect( scopedRouteKey( 'https://source.test/list?tag=1&tag=2' ) ).toBe( 'https://source.test/list?tag=1&tag=2' );
	expect( scopedRouteKey( 'https://source.test/list?tag=2&tag=1' ) ).toBe( 'https://source.test/list?tag=2&tag=1' );
	const spellings = new RouteSpellings( undefined, [ first ] );
	expect( spellings.of( other ) ).toBe( first );
} );

it( 'keys %20 and + path spellings as one route only when the scope declares + as a space', () => {
	const scope = { origin: 'https://source.test', pathPrefixes: [ '/' ], plusIsSpaceInPath: true };
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift%20idea?view=list#top', scope ) ).toBe( 'https://source.test/blog/tag/gift+idea?view=list' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift+idea', scope ) ).toBe( 'https://source.test/blog/tag/gift+idea' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/c%2B%2B', scope ) ).toBe( 'https://source.test/blog/tag/c%2B%2B' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift%20idea', { origin: 'https://source.test', pathPrefixes: [ '/' ] } ) ).toBe( 'https://source.test/blog/tag/gift%20idea' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift%20idea?q=a%20b', scope ) ).toBe( 'https://source.test/blog/tag/gift+idea?q=a%20b' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift%20idea?view=0&ref=x', { ...scope, ignoredQueryParams: [ 'view=0', 'ref' ] } ) ).toBe( 'https://source.test/blog/tag/gift+idea' );
	expect( () => validateRouteScope( { ...scope, plusIsSpaceInPath: 'yes' as unknown as boolean } ) ).toThrow();
} );

it( 'rejects a path alias that is not a plain path', () => {
	for ( const [ from, to ] of [ [ 'search', '/' ], [ '/search', 'https://elsewhere.test/' ] ] ) expect( () => validateRouteScope( { origin: 'https://source.test', pathPrefixes: [ '/' ], pathAliases: { [ from! ]: to! } } ) ).toThrow();
} );
