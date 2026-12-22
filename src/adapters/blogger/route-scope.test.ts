import { expect, it } from 'vitest';
import { scopedRouteKey } from '../../lib/url/route-scope.js';
import { bloggerAdapter } from './index.js';

it( 'collapses listing pagination and the explicit desktop form without changing post or phone routes', () => {
	const origin = 'https://example.blogspot.com';
	const scope = bloggerAdapter.routeScope?.( origin );
	expect( scope ).toMatchObject( { origin, pathPrefixes: [ '/' ] } );
	for ( const [ variant, route ] of [
		[ '/search/label/Blog?updated-max=2023-12-12T13:55:00-08:00&max-results=20&start=3&by-date=false', '/search/label/Blog' ],
		// Bare /search is the homepage's own post index under another address.
		[ '/search', '/' ],
		[ '/search?updated-max=2023-12-12T13:55:00-08:00&max-results=1', '/' ],
		[ '/search?updated-min=2023-01-01&reverse-paginate=true', '/' ],
		[ '/search?q=kiln&max-results=20', '/search?q=kiln' ],
		[ '/2023/11/post.html', '/2023/11/post.html' ],
		[ '/2023/11/post.html?m=1', '/2023/11/post.html?m=1' ],
		// ?m=0 ("View web version") serves the desktop document to every client.
		[ '/2023/11/post.html?m=0', '/2023/11/post.html' ],
		[ '/?m=0', '/' ],
		[ '/search/label/Blog?m=0&max-results=20', '/search/label/Blog' ],
		[ '/p/about.html?m=0', '/p/about.html' ],
	] ) {
		expect( scopedRouteKey( origin + variant, scope ) ).toBe( origin + route );
	}
} );
