import { expect, it } from 'vitest';
import { structuredContentIndex } from './content-index.js';
import { bigcommerceStructuredContent } from '../adapters/bigcommerce/catalog.js';
import type { StructuredContentEntry } from '../platform/types.js';

it('omits unresolved catalog images with diagnostics and retains products outside route coverage', () => {
	const entry: StructuredContentEntry = { permalink: 'https://shop.test/products/cup', slug: 'cup', title: 'Cup', kind: 'page', contentHtml: '', published: '', updated: '', author: '', terms: [],
		product: { name: 'Cup', slug: 'cup', regular_price: '9.00', stock_status: 'instock', images: [{ src: 'https://cdn.test/cup.jpg', alt: 'Cup' }] } };
	const diagnostics: string[] = [];
	const content = structuredContentIndex([entry], [], { termName: () => undefined, termArchiveUrl: () => '' }, 'https://shop.test/', new Map(), url => diagnostics.push(url));
	expect(content.products).toEqual([{ name: 'Cup', slug: 'cup', source_route: '/products/cup', regular_price: '9.00', stock_status: 'instock' }]);
	expect(content.posts).toEqual([]);
	expect(diagnostics).toEqual(['https://cdn.test/cup.jpg']);
	// A gallery link and the JSON-LD image are distinct URLs for one file; the row lists it once.
	const [ product ] = structuredContentIndex([{ ...entry, product: { ...entry.product!, images: [{ src: 'https://cdn.test/1280/cup.jpg', alt: 'Cup' }, { src: 'https://cdn.test/cup.jpg?c=1', alt: 'Cup' }, { src: 'https://cdn.test/back.jpg', alt: 'Back' }] } }], [], { termName: () => undefined, termArchiveUrl: () => '' }, 'https://shop.test/',
		new Map([['https://cdn.test/1280/cup.jpg', 'website/media/cup.jpg'], ['https://cdn.test/cup.jpg?c=1', 'website/media/cup.jpg'], ['https://cdn.test/back.jpg', 'website/media/back.jpg']])).products!;
	expect(product.images).toEqual([{ src: 'media/cup.jpg', alt: 'Cup' }, { src: 'media/back.jpg', alt: 'Back' }]);
	expect(structuredContentIndex([], [], { termName: () => undefined, termArchiveUrl: () => '' }, 'https://shop.test/')).not.toHaveProperty('products');
	// A BigCommerce store's cart and account live at platform routes; the index names them.
	expect(structuredContentIndex([entry], [], bigcommerceStructuredContent, 'https://shop.test/').store_pages).toEqual([
		{ role: 'cart', route: '/cart.php' }, { role: 'add_to_cart', route: '/cart.php', product_parameter: 'product_id' }, { role: 'account', route: '/login.php' }, { role: 'account', route: '/account.php' },
	]);
	// The store's address comes from the entrypoint's organization declaration.
	const home = '<script type="application/ld+json">{"@type":"LocalBusiness","name":"Shop","address":{"@type":"PostalAddress","addressCountry":"us","addressRegion":"MN","addressLocality":"Brooklyn Center","postalCode":"55430","streetAddress":"6701 Parkway Cir Suite 400"}}</script>';
	expect(structuredContentIndex([entry], [], bigcommerceStructuredContent, 'https://shop.test/', new Map(), () => {}, [], [], home).store_address).toEqual({ street_address: '6701 Parkway Cir Suite 400', locality: 'Brooklyn Center', region: 'MN', postal_code: '55430', country: 'US' });
	expect(structuredContentIndex([], [], bigcommerceStructuredContent, 'https://shop.test/', new Map(), () => {}, [], [], home), 'a site without products is not a store').not.toHaveProperty('store_address');
});

it( 'prefers the canonical captured archive over a query variant for the same term', () => {
	const sourceUrl = 'https://example.test/';
	const archiveUrl = `${ sourceUrl }search/label/Blog`;
	const index = structuredContentIndex( [], [
		{ url: `${ archiveUrl }?max-results=7`, path: 'website/search/label/Blog/index-query-1.html' },
		{ url: archiveUrl, path: 'website/search/label/Blog/index.html' },
	], {
		termArchiveUrl: name => `${ sourceUrl }search/label/${ name }`,
		termName: url => new URL( url ).pathname.split( '/search/label/' )[ 1 ],
	}, sourceUrl );

	expect( index.terms ).toEqual( [ {
		name: 'Blog', kind: 'term-archive', sourceUrl: archiveUrl, path: '/search/label/Blog/index.html',
	} ] );
	expect( index.redirects ).toEqual( [ { from: archiveUrl, to: '/search/label/Blog/index.html' } ] );

	// A term no captured archive lists gets a generated archive, marked as such.
	const entry = { permalink: `${ sourceUrl }post`, slug: 'post', title: 'Post', kind: 'post', contentHtml: '', published: '', updated: '', author: '', terms: [ 'Blog', 'Quiet' ] } as const;
	const withPost = structuredContentIndex( [ { ...entry, terms: [ ...entry.terms ] } ], [ { url: archiveUrl, path: 'website/search/label/Blog/index.html' } ], {
		termArchiveUrl: name => `${ sourceUrl }search/label/${ name }`,
		termName: url => new URL( url ).pathname.split( '/search/label/' )[ 1 ],
	}, sourceUrl );
	expect( withPost.terms.find( term => term.name === 'Blog' ) ).not.toHaveProperty( 'generated' );
	expect( withPost.terms.find( term => term.name === 'Quiet' ) ).toMatchObject( { path: expect.stringMatching( /^\/terms\/[0-9a-f]{64}\.html$/ ), generated: true } );
} );
