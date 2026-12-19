import { expect, it } from 'vitest';
import { LinkedFrontier } from '../screenshot/linked-frontier.js';
import { soloistAdapter } from '../../adapters/soloist/index.js';
import { routeInScope, scopedRouteKey, validateRouteScope } from './route-scope.js';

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

it( 'keys %20 and + path spellings as one route only when the scope declares + as a space', () => {
	const scope = { origin: 'https://source.test', pathPrefixes: ['/'], plusIsSpaceInPath: true };
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift%20idea?view=list#top', scope ) ).toBe( 'https://source.test/blog/tag/gift+idea?view=list' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift+idea', scope ) ).toBe( 'https://source.test/blog/tag/gift+idea' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/c%2B%2B', scope ) ).toBe( 'https://source.test/blog/tag/c%2B%2B' );
	expect( scopedRouteKey( 'https://source.test/blog/tag/gift%20idea', { origin: 'https://source.test', pathPrefixes: ['/'] } ) ).toBe( 'https://source.test/blog/tag/gift%20idea' );
	expect( () => validateRouteScope( { ...scope, plusIsSpaceInPath: 'yes' as unknown as boolean } ) ).toThrow();
} );
