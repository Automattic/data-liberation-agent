import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildCommerceCatalog, mergeProducts, writeCommerceCatalog } from './index.js';
import { productsFromJsonLd, productsFromJsonLdScripts } from './json-ld.js';
import { productsFromCards } from './cards.js';
import { decimalPrice } from './normalize.js';
import { productsFromMicrodata } from './microdata.js';
import { collectionCategories, enumerateShopifyCatalog, enumerateShopifyCollections, SHOPIFY_PAGE_LIMIT } from './shopify.js';
import { enumerateWooCommerceCatalog, minorUnitPrice, WOOCOMMERCE_PAGE_LIMIT, wooCommerceCatalogProduct } from './woocommerce.js';
import type { CommerceProduct } from './types.js';

const page = 'https://shop.example/products/linen-shirt';
const ld = ( value: unknown ) => JSON.stringify( value );

describe( 'decimalPrice', () => {
	it.each( [
		[ 19, '19.00' ], [ '19', '19.00' ], [ '19.5', '19.50' ], [ '€ 15,00', '15.00' ], [ '$1,299.00', '1299.00' ],
		[ '1.234,50 €', '1234.50' ], [ '1,234', '1234.00' ], [ '19.00 USD', '19.00' ], [ 'free', null ], [ '', null ], [ -1, null ], [ '1,2,3', null ],
	] )( '%j → %j', ( input, expected ) => expect( decimalPrice( input ) ).toBe( expected ) );
} );

describe( 'JSON-LD extractor', () => {
	const cases: Array< { name: string; data: unknown; expected: Partial< CommerceProduct > & { variantCount?: number } } > = [
		{
			name: 'Product with an Offer',
			data: { '@context': 'https://schema.org', '@type': 'Product', name: 'Linen shirt', sku: 'LS-1', image: [ '/a.jpg', { '@type': 'ImageObject', url: 'https://cdn.example/b.jpg' } ], description: '<p>Soft &amp; light</p>', category: 'Shirts',
				offers: { '@type': 'Offer', price: '19.00', priceCurrency: 'mxn', availability: 'https://schema.org/InStock' } },
			expected: { name: 'Linen shirt', slug: 'linen-shirt', source_url: page, price: '19.00', regular_price: '19.00', sale_price: null, currency: 'MXN', sku: 'LS-1', available: true,
				images: [ 'https://shop.example/a.jpg', 'https://cdn.example/b.jpg' ], categories: [ 'Shirts' ], description: 'Soft & light', variantCount: 0 },
		},
		{
			name: 'sale through a StrikethroughPrice specification',
			data: { '@type': 'Product', name: 'Linen shirt', offers: { '@type': 'Offer', price: 15, priceCurrency: 'EUR', availability: 'OutOfStock',
				priceSpecification: { '@type': 'UnitPriceSpecification', priceType: 'https://schema.org/StrikethroughPrice', price: 20 } } },
			expected: { price: '15.00', regular_price: '20.00', sale_price: '15.00', currency: 'EUR', available: false },
		},
		{
			name: 'AggregateOffer lowPrice',
			data: { '@type': 'Product', name: 'Linen shirt', offers: { '@type': 'AggregateOffer', lowPrice: '12', highPrice: '30', priceCurrency: 'USD' } },
			expected: { price: '12.00', regular_price: '12.00', sale_price: null, currency: 'USD', available: null },
		},
		{
			name: 'ProductGroup with hasVariant',
			data: { '@type': 'ProductGroup', name: 'Linen shirt', url: page, variesBy: [ 'https://schema.org/size' ], hasVariant: [
				{ '@type': 'Product', name: 'Linen shirt S', sku: 'LS-S', size: 'S', offers: { '@type': 'Offer', price: '21.00', priceCurrency: 'USD', availability: 'https://schema.org/OutOfStock' } },
				{ '@type': 'Product', name: 'Linen shirt M', sku: 'LS-M', additionalProperty: { '@type': 'PropertyValue', name: 'Size', value: 'M' }, offers: { '@type': 'Offer', price: '19.00', priceCurrency: 'USD', availability: 'https://schema.org/InStock' } },
			] },
			expected: { price: '19.00', currency: 'USD', available: true, sku: null, variantCount: 2 },
		},
		{
			name: 'Product with distinct offers as variants',
			data: { '@type': 'Product', name: 'Linen shirt', offers: [
				{ '@type': 'Offer', sku: 'A', name: 'Blue', price: '10', priceCurrency: 'GBP' }, { '@type': 'Offer', sku: 'B', name: 'Red', price: '12', priceCurrency: 'GBP' },
			] },
			expected: { price: '10.00', currency: 'GBP', variantCount: 2, sku: null },
		},
		{
			name: 'Product nested in an ItemList within @graph',
			data: { '@graph': [ { '@type': 'ItemList', itemListElement: [ { '@type': 'ListItem', position: 1, item: { '@type': 'Product', name: 'Hat', url: '/products/hat', offers: { '@type': 'Offer', price: '5', priceCurrency: 'USD' } } } ] } ] },
			expected: { name: 'Hat', slug: 'hat', source_url: 'https://shop.example/products/hat', price: '5.00' },
		},
		{
			name: 'variant URL query is dropped from the product URL',
			data: { '@type': 'Product', name: 'Linen shirt', url: `${ page }?variant=42`, offers: { '@type': 'Offer', price: '19', priceCurrency: 'USD' } },
			expected: { source_url: page, slug: 'linen-shirt' },
		},
	];
	it.each( cases )( '$name', ( { data, expected } ) => {
		const [ product, ...rest ] = productsFromJsonLdScripts( [ ld( data ) ], page );
		expect( rest ).toEqual( [] );
		const { variantCount, ...fields } = expected;
		expect( product ).toMatchObject( fields );
		if ( variantCount !== undefined ) expect( product!.variants ).toHaveLength( variantCount );
		expect( product!.evidence.extractor ).toBe( 'json-ld' );
	} );

	it( 'maps ProductGroup variant options from variesBy and additionalProperty', () => {
		const [ product ] = productsFromJsonLdScripts( [ ld( cases[ 3 ]!.data ) ], page );
		expect( product!.variants ).toEqual( [
			{ name: 'Linen shirt S', options: { Size: 'S' }, price: '21.00', sku: 'LS-S', available: false },
			{ name: 'Linen shirt M', options: { Size: 'M' }, price: '19.00', sku: 'LS-M', available: true },
		] );
	} );

	it( 'skips off-origin products, nameless products, non-products and malformed scripts', () => {
		expect( productsFromJsonLdScripts( [
			ld( { '@type': 'Product', name: 'Elsewhere', url: 'https://other.example/products/x' } ),
			ld( { '@type': 'Product', offers: { price: 1 } } ),
			ld( { '@type': 'Organization', name: 'Shop' } ),
			'{not json',
		], page ) ).toEqual( [] );
	} );

	it( 'drops the declared site name a product name repeats as a title suffix', () => {
		// Squarespace publishes `"<product> — <site title>"` as the Product name.
		const html = `<html><head>
			<script type="application/ld+json">${ ld( { '@context': 'http://schema.org', '@type': 'WebSite', url: 'https://shop.example', name: 'Example Gallery' } ) }</script>
			<script type="application/ld+json">${ ld( { '@context': 'http://schema.org', '@type': 'ProductGroup', name: '“Quiet Field” — Example Gallery', brand: 'Example Gallery', url: page,
				offers: { '@type': 'Offer', price: 3200, priceCurrency: 'USD' },
				hasVariant: [ { '@type': 'Product', sku: 'SQ1', name: '“Quiet Field” — Example Gallery', offers: { '@type': 'Offer', price: '3200.00', priceCurrency: 'USD' } } ] } ) }</script>
			</head><body><h1 class="product-title">“Quiet Field”</h1></body></html>`;
		const [ product ] = productsFromJsonLd( html, page );
		expect( product!.name ).toBe( '“Quiet Field”' );
		expect( product!.variants.map( variant => variant.name ) ).toEqual( [ '“Quiet Field”' ] );
		// A name that only contains the site name, or is nothing but it, is kept.
		const own = ( name: string ) => productsFromJsonLd( html.replace( /“Quiet Field” — Example Gallery/g, name ), page )[ 0 ]!.name;
		expect( own( 'Example Gallery Tote' ) ).toBe( 'Example Gallery Tote' );
		expect( own( 'Example Gallery' ) ).toBe( 'Example Gallery' );
	} );

	it( 'reads scripts from captured HTML', () => {
		const html = `<html><head><script type="application/ld+json">${ ld( { '@type': 'Product', name: 'Linen shirt', offers: { price: '9.99', priceCurrency: 'USD' } } ) }</script></head><body></body></html>`;
		expect( productsFromJsonLd( html, page ) ).toMatchObject( [ { name: 'Linen shirt', price: '9.99', evidence: { locator: `${ page } script[type="application/ld+json"]:nth(0)` } } ] );
	} );
} );

describe( 'microdata extractor', () => {
	const cases: Array< { name: string; html: string; expected: Array< Partial< CommerceProduct > & { variantCount?: number } > } > = [
		{
			name: 'Product with a nested Offer, content attributes and link availability',
			html: `<div itemscope itemtype="https://schema.org/Product" id="p1">
				<h1 itemprop="name">Linen shirt</h1><img itemprop="image" src="/a.jpg"><meta itemprop="sku" content="LS-1">
				<div itemprop="description"><p>Soft &amp; light</p></div><span itemprop="category">Shirts</span>
				<div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
					<span itemprop="price" content="19.00">$19</span><meta itemprop="priceCurrency" content="usd">
					<link itemprop="availability" href="https://schema.org/InStock">
				</div></div>`,
			expected: [ { name: 'Linen shirt', slug: 'linen-shirt', source_url: page, price: '19.00', regular_price: '19.00', sale_price: null, currency: 'USD', sku: 'LS-1', available: true,
				images: [ 'https://shop.example/a.jpg' ], categories: [ 'Shirts' ], description: 'Soft & light', variantCount: 0, evidence: { extractor: 'microdata', locator: `${ page } #p1` } } ],
		},
		{
			name: 'AggregateOffer lowPrice and a sold-out http://schema.org type',
			html: `<li itemscope itemtype="http://schema.org/Product"><a itemprop="url" href="/products/hat"><span itemprop="name">Hat</span></a>
				<div itemprop="offers" itemscope itemtype="http://schema.org/AggregateOffer"><span itemprop="lowPrice">12,50</span><meta itemprop="priceCurrency" content="EUR">
				<meta itemprop="availability" content="http://schema.org/OutOfStock"></div></li>`,
			expected: [ { name: 'Hat', slug: 'hat', source_url: 'https://shop.example/products/hat', price: '12.50', currency: 'EUR', available: false } ],
		},
		{
			name: 'several products in a listing, each owning only its own properties',
			html: `<ul><li itemscope itemtype="https://schema.org/Product"><span itemprop="name">A</span><span itemprop="offers" itemscope itemtype="https://schema.org/Offer"><span itemprop="price">1</span></span></li>
				<li itemscope itemtype="https://schema.org/Product"><span itemprop="name">B</span><span itemprop="offers" itemscope itemtype="https://schema.org/Offer"><span itemprop="price">2</span></span></li></ul>`,
			expected: [ { name: 'A', price: '1.00' }, { name: 'B', price: '2.00' } ],
		},
		{
			name: 'Product nested as an ItemList element',
			html: `<div itemscope itemtype="https://schema.org/ItemList"><div itemprop="itemListElement" itemscope itemtype="https://schema.org/Product"><span itemprop="name">Mug</span></div></div>`,
			expected: [ { name: 'Mug', price: null } ],
		},
		{
			name: 'non-product items, nameless products and off-origin products',
			html: `<div itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Shop</span></div>
				<div itemscope itemtype="https://schema.org/Product"><span itemprop="offers" itemscope itemtype="https://schema.org/Offer"><span itemprop="price">3</span></span></div>
				<div itemscope itemtype="https://schema.org/Product"><a itemprop="url" href="https://other.example/x">x</a><span itemprop="name">Elsewhere</span></div>`,
			expected: [],
		},
	];
	it.each( cases )( '$name', ( { html, expected } ) => {
		const products = productsFromMicrodata( `<html><body>${ html }</body></html>`, page );
		expect( products ).toHaveLength( expected.length );
		expected.forEach( ( { variantCount, ...fields }, index ) => {
			expect( products[ index ] ).toMatchObject( { ...fields, evidence: { extractor: 'microdata' } } );
			if ( variantCount !== undefined ) expect( products[ index ]!.variants ).toHaveLength( variantCount );
		} );
	} );
} );

describe( 'card extractor', () => {
	// The shape of a RediRedi storefront listing card (ponte-bonita018.rdi.store).
	const listing = 'https://store.example/products';
	const card = ( id: string, name: string, price: string, extra = '' ) => `<div class="relative flex" data-testid="product-${ id }"><div role="button"><div><img alt="" src="https://assets.example/${ id }.jpg?s=small"></div><div><h3 class="line-clamp-2">${ name }</h3><div><span class="text-lg">${ price }</span>${ extra }</div></div></div><div><button class="add-to-cart-button" data-testid="add-to-cart-button">Agregar</button></div></div>`;

	it( 'reads unlinked storefront cards with a currency symbol', () => {
		const html = `<html><body><div data-testid="products-list">${ card( 'a1', 'Aretes de mariposa', '€&nbsp;15,00' ) }${ card( 'b2', 'Aretes de corazón', '€&nbsp;1.010,00' ) }</div></body></html>`;
		expect( productsFromCards( html, listing ) ).toEqual( [
			expect.objectContaining( { name: 'Aretes de mariposa', slug: 'aretes-de-mariposa', source_url: listing, price: '15.00', regular_price: '15.00', sale_price: null, currency: 'EUR', images: [ 'https://assets.example/a1.jpg?s=small' ], available: true, evidence: { extractor: 'cards', locator: `${ listing } [data-testid="product-a1"]` } } ),
			expect.objectContaining( { name: 'Aretes de corazón', price: '1010.00', currency: 'EUR' } ),
		] );
	} );

	it( 'reads a linked card with a struck-through list price', () => {
		const html = `<ul><li class="grid__item"><a href="/products/hat?variant=1"><img src="/hat.jpg"><h3>Hat</h3></a><s>$20.00</s><span>$15.00</span><span>Sold out</span></li></ul>`;
		expect( productsFromCards( html, 'https://store.example/collections/all' ) ).toEqual( [
			expect.objectContaining( { name: 'Hat', slug: 'hat', source_url: 'https://store.example/products/hat', price: '15.00', regular_price: '20.00', sale_price: '15.00', currency: null, available: false } ),
		] );
	} );

	describe( 'title wrappers', () => {
		const item = ( title: string, href = '/lamps/oak' ) => `<div class="item"><div class="img"><a href="${ href }"><img src="/photo.jpg"></a></div><div class="info list-title">${ title }</div><p><span class="current-price">$16.00</span></p><a href="#" class="btn">Add to cart</a></div>`;
		const link = ( name: string, href: string ) => `<a class="link" href="${ href }">${ name }</a>`;

		it.each( [
			[ 'a SKU line repeating the name', '<a href="/lamps/oak">Oak Lamp</a><p class="text-uppercase">Oak Lamp</p><table></table>', 'Oak Lamp' ],
			[ 'a SKU line that differs', '<a href="/lamps/oak">Oak Lamp (2 pack)</a><p>OAK-2</p>', 'Oak Lamp (2 pack)' ],
			[ 'a title split across spans in one link', '<a href="/lamps/oak"><span>Oak</span> <span>Lamp</span></a>', 'Oak Lamp' ],
			[ 'no link', '<span>Oak</span> <span>Lamp</span>', 'Oak Lamp' ],
			[ 'loose text continuing the link', '<a href="/lamps/oak">Oak Lamp</a> in walnut', 'Oak Lamp in walnut' ],
			[ 'a category link that is not the product link', '<a href="/lamps">Lamps</a> <span>Oak Lamp</span>', 'Lamps Oak Lamp' ],
			[ 'a link after the title', '<span>Oak Lamp</span> <a href="/lamps/oak">Details</a>', 'Oak Lamp Details' ],
			[ 'a title split across two product links', '<a href="/lamps/oak">Oak</a> <a href="/lamps/oak"><b>Lamp</b></a>', 'Oak Lamp' ],
		] )( 'with %s', ( _, title, name ) => {
			expect( productsFromCards( item( title ), 'https://store.example/supplies' ).map( product => product.name ) ).toEqual( [ name ] );
		} );

		it( 'keeps products apart when a slash in the name splits the URL, and merges them across listings', () => {
			const names = { 'Label White 5000/Roll': 'label-white-5000/roll', 'Label Pink 5000/Roll': 'label-pink-5000/roll', 'Ribbon 110mm (W/R)': 'ribbon-110mm-w/r' };
			const listing = ( prefix: string ) => productsFromCards( Object.entries( names ).map( ( [ name, path ] ) => item( `${ link( name, prefix + path ) }<p>${ name }</p>`, prefix + path ) ).join( '' ), 'https://store.example/supplies' );
			const { products } = mergeProducts( [ ...listing( '/supplies/' ), ...listing( '/supplies/rolls/' ) ] );
			expect( products.map( ( { name, slug } ) => [ name, slug ] ) ).toEqual( [
				[ 'Label White 5000/Roll', 'label-white-5000-roll' ], [ 'Label Pink 5000/Roll', 'label-pink-5000-roll' ], [ 'Ribbon 110mm (W/R)', 'ribbon-110mm-w-r' ],
			] );
		} );

		it( 'never joins a parent directory to a name without a slash', () => {
			expect( productsFromCards( item( link( 'Oak Lamp', '/oak/lamp' ), '/oak/lamp' ), 'https://store.example/supplies' )[ 0 ]!.slug ).toBe( 'lamp' );
		} );
	} );

	it( 'ignores pricing tables and priced text without a commerce signal', () => {
		const html = `<section><div class="plan"><img src="/p.png"><h3>Pro</h3><span>$29</span><a href="/signup">Start</a></div></section>`;
		expect( productsFromCards( html, 'https://saas.example/pricing' ) ).toEqual( [] );
	} );
} );

describe( 'Shopify extractor', () => {
	const origin = 'https://shop.example';
	const product = ( handle: string, overrides: Record< string, unknown > = {} ) => ( {
		id: handle.length, title: handle.toUpperCase(), handle, body_html: '<p>About</p>', product_type: 'Shirts',
		options: [ { name: 'Title', position: 1, values: [ 'Default Title' ] } ],
		variants: [ { id: 1, title: 'Default Title', option1: 'Default Title', price: '19.00', compare_at_price: null, sku: `${ handle }-sku`, available: true } ],
		images: [ { src: `https://cdn.shopify.com/${ handle }.jpg` } ], ...overrides,
	} );
	const pageOf = ( start: number, count: number ) => Array.from( { length: count }, ( _, index ) => product( `p${ start + index }` ) );

	function mockFetch( pages: unknown[][], extra: Record< string, unknown > = { '/cart.js': { currency: 'CAD' } } ) {
		return vi.fn( async ( url: string ) => {
			const parsed = new URL( url );
			if ( parsed.pathname === '/products.json' ) {
				const index = Number( parsed.searchParams.get( 'page' ) ) - 1;
				expect( parsed.searchParams.get( 'limit' ) ).toBe( String( SHOPIFY_PAGE_LIMIT ) );
				return { products: pages[ index ] ?? [] };
			}
			return extra[ parsed.pathname ] ?? null;
		} );
	}

	it( 'paginates to a short page and is complete', async () => {
		const fetchJson = mockFetch( [ pageOf( 0, 250 ), pageOf( 250, 3 ) ], { '/cart.js': { currency: 'CAD' }, '/collections.json': { collections: [] } } );
		const result = await enumerateShopifyCatalog( origin, fetchJson );
		expect( result ).toMatchObject( { detected: true, complete: true, pagesRead: 2, currency: 'CAD', omissions: [], collectionsRead: 0 } );
		expect( result.products ).toHaveLength( 253 );
		expect( result.products[ 0 ] ).toEqual( {
			source_url: `${ origin }/products/p0`, name: 'P0', slug: 'p0', price: '19.00', sale_price: null, regular_price: '19.00', currency: 'CAD',
			sku: 'p0-sku', images: [ 'https://cdn.shopify.com/p0.jpg' ], categories: [ 'Shirts' ], variants: [], description: 'About', available: true,
			evidence: { extractor: 'shopify-json', locator: `${ origin }/products.json?limit=250&page=1` },
		} );
		expect( fetchJson.mock.calls.map( ( [ url ] ) => url ) ).toEqual( [
			`${ origin }/products.json?limit=250&page=1`, `${ origin }/products.json?limit=250&page=2`, `${ origin }/cart.js`, `${ origin }/collections.json?limit=250&page=1`,
		] );
	} );

	it( 'stops incomplete at the page bound, on a failed page and on a stalled page', async () => {
		const bounded = await enumerateShopifyCatalog( origin, mockFetch( [ pageOf( 0, 250 ), pageOf( 250, 250 ), pageOf( 500, 250 ) ] ), { maxPages: 2, collections: false } );
		expect( bounded ).toMatchObject( { complete: false, pagesRead: 2, omissions: [ { reason: 'shopify_pagination_bounded' } ] } );
		expect( bounded.products ).toHaveLength( 500 );

		const failed = await enumerateShopifyCatalog( origin, mockFetch( [ pageOf( 0, 250 ), null as unknown as unknown[] ] ).mockImplementation( async ( url: string ) => url.includes( 'page=2' ) ? null : url.includes( 'products.json' ) ? { products: pageOf( 0, 250 ) } : null ), { collections: false } );
		expect( failed ).toMatchObject( { complete: false, omissions: [ { reason: 'shopify_page_failed' }, { reason: 'currency_unavailable' } ] } );

		const stalled = await enumerateShopifyCatalog( origin, mockFetch( [ pageOf( 0, 250 ), pageOf( 0, 250 ) ] ), { collections: false } );
		expect( stalled ).toMatchObject( { complete: false, omissions: [ { reason: 'shopify_pagination_stalled' } ] } );
	} );

	it( 'is not detected when /products.json is not a products array', async () => {
		const result = await enumerateShopifyCatalog( origin, vi.fn( async () => null ) );
		expect( result ).toEqual( { detected: false, complete: false, products: [], omissions: [], currency: null, pagesRead: 0, collectionsRead: 0 } );
	} );

	it( 'maps real options to variants and a compare-at price to a sale', async () => {
		const shirt = product( 'shirt', {
			options: [ { name: 'Size', position: 1, values: [ 'S', 'M' ] }, { name: 'Color', position: 2, values: [ 'Blue' ] } ],
			variants: [
				{ id: 1, title: 'S / Blue', option1: 'S', option2: 'Blue', price: '25.00', compare_at_price: '30.00', sku: 'S-B', available: false },
				{ id: 2, title: 'M / Blue', option1: 'M', option2: 'Blue', price: '20.00', compare_at_price: '28.00', sku: 'M-B', available: true },
			],
		} );
		const { products } = await enumerateShopifyCatalog( origin, mockFetch( [ [ shirt ] ], { '/meta.json': { currency: 'usd' } } ) );
		expect( products[ 0 ] ).toMatchObject( {
			price: '20.00', regular_price: '28.00', sale_price: '20.00', currency: 'USD', sku: null, available: true,
			variants: [
				{ name: 'S / Blue', options: { Size: 'S', Color: 'Blue' }, price: '25.00', sku: 'S-B', available: false },
				{ name: 'M / Blue', options: { Size: 'M', Color: 'Blue' }, price: '20.00', sku: 'M-B', available: true },
			],
		} );
	} );
} );

describe( 'Shopify collections', () => {
	const origin = 'https://shop.example';
	const products = ( ...handles: string[] ) => ( { products: handles.map( handle => ( { handle, title: handle } ) ) } );
	const store = ( routes: Record< string, unknown > ) => vi.fn( async ( url: string ) => {
		const parsed = new URL( url );
		return routes[ `${ parsed.pathname }?${ parsed.searchParams.get( 'page' ) }` ] ?? null;
	} );

	it( 'reads every collection and its member handles, skipping the home page collection and empty collections', async () => {
		const fetchJson = store( {
			'/collections.json?1': { collections: [
				{ handle: 'frontpage', title: 'Home page', products_count: 2 }, { handle: 'cookies', title: 'Cookies', products_count: 2 },
				{ handle: 'merch', title: 'Merch' }, { handle: 'empty', title: 'Empty', products_count: 0 },
			] },
			'/collections/cookies/products.json?1': products( 'choc', 'oat' ),
			'/collections/merch/products.json?1': products( 'tee' ),
		} );
		const result = await enumerateShopifyCollections( origin, fetchJson );
		expect( result ).toEqual( { complete: true, omissions: [], collections: [
			{ handle: 'cookies', title: 'Cookies', products: [ 'choc', 'oat' ] }, { handle: 'merch', title: 'Merch', products: [ 'tee' ] }, { handle: 'empty', title: 'Empty', products: [] },
		] } );
		expect( fetchJson.mock.calls.map( ( [ url ] ) => url ) ).not.toContain( `${ origin }/collections/frontpage/products.json?limit=250&page=1` );
		expect( fetchJson.mock.calls.map( ( [ url ] ) => url ) ).not.toContain( `${ origin }/collections/empty/products.json?limit=250&page=1` );
	} );

	it.each( [
		{ name: 'a failed collection page', routes: { '/collections.json?1': { collections: [ { handle: 'a', title: 'A' } ] } }, options: {}, reason: 'shopify_collections_failed' },
		{ name: 'no collections endpoint', routes: {}, options: {}, reason: 'shopify_collections_failed' },
		{ name: 'too many collections', routes: { '/collections.json?1': { collections: [ { handle: 'a', title: 'A' }, { handle: 'b', title: 'B' } ] } }, options: { maxCollections: 1 }, reason: 'shopify_collections_bounded' },
		{ name: 'the request budget', routes: { '/collections.json?1': { collections: [ { handle: 'a', title: 'A' } ] }, '/collections/a/products.json?1': products( 'x' ) }, options: { maxRequests: 1 }, reason: 'shopify_collections_bounded' },
		{ name: 'the deadline', routes: {}, options: { deadline: 0 }, reason: 'shopify_collections_deadline' },
	] )( 'is incomplete, with no membership, on $name', async ( { routes, options, reason } ) => {
		expect( await enumerateShopifyCollections( origin, store( routes ), options ) ).toMatchObject( { complete: false, collections: [], omissions: [ { reason } ] } );
	} );

	it( 'drops collections holding the whole catalog', () => {
		const collections = [ { handle: 'all', title: 'All products', products: [ 'a', 'b' ] }, { handle: 'c', title: 'Cookies', products: [ 'a' ] } ];
		expect( collectionCategories( collections, new Set( [ 'a', 'b' ] ) ) ).toEqual( new Map( [ [ 'a', [ 'Cookies' ] ] ] ) );
		// Without a complete catalog nothing proves a collection is "everything".
		expect( collectionCategories( collections, null ) ).toEqual( new Map( [ [ 'a', [ 'All products', 'Cookies' ] ], [ 'b', [ 'All products' ] ] ] ) );
	} );

	it( 'categorises the catalog by collection when enumeration completes, else keeps product_type', async () => {
		const catalog = { products: [
			{ handle: 'choc', title: 'Choc', product_type: 'Food', variants: [ { price: '5' } ], options: [] },
			{ handle: 'tee', title: 'Tee', product_type: 'Apparel', variants: [ { price: '20' } ], options: [] },
			{ handle: 'gift', title: 'Gift card', product_type: 'Gift', variants: [ { price: '10' } ], options: [] },
		] };
		const routes = {
			'/products.json?1': catalog,
			'/collections.json?1': { collections: [ { handle: 'all', title: 'All' }, { handle: 'cookies', title: 'Cookies' }, { handle: 'merch', title: 'Merch' } ] },
			'/collections/all/products.json?1': products( 'choc', 'tee', 'gift' ),
			'/collections/cookies/products.json?1': products( 'choc' ),
			'/collections/merch/products.json?1': products( 'tee', 'choc' ),
		};
		const complete = await enumerateShopifyCatalog( origin, store( routes ) );
		expect( complete.collectionsRead ).toBe( 3 );
		expect( complete.products.map( product => [ product.slug, product.categories ] ) ).toEqual( [ [ 'choc', [ 'Cookies', 'Merch' ] ], [ 'tee', [ 'Merch' ] ], [ 'gift', [ 'Gift' ] ] ] );

		const partial = await enumerateShopifyCatalog( origin, store( { ...routes, '/collections/merch/products.json?1': null } ) );
		expect( partial.collectionsRead ).toBe( 0 );
		expect( partial.products.map( product => product.categories ) ).toEqual( [ [ 'Food' ], [ 'Apparel' ], [ 'Gift' ] ] );
		expect( partial.omissions ).toEqual( [ { reason: 'currency_unavailable', detail: expect.any( String ) }, { reason: 'shopify_collections_failed', detail: expect.stringContaining( 'categories fall back to product_type' ) } ] );
	} );
} );

describe( 'WooCommerce Store API extractor', () => {
	const origin = 'https://woo.example';
	const wooProduct = ( id: number, overrides: Record< string, unknown > = {} ) => ( {
		id, name: `Product ${ id }`, slug: `product-${ id }`, type: 'simple', permalink: `${ origin }/product/product-${ id }/`, sku: '',
		short_description: '<p>Short</p>', description: '<p>Long &amp; full</p>', on_sale: false,
		prices: { price: '4800', regular_price: '4800', sale_price: '4800', currency_code: 'USD', currency_minor_unit: 2 },
		images: [ { src: `${ origin }/wp-content/uploads/${ id }.png` } ], categories: [ { name: 'Jackets &amp; Shirts' } ],
		attributes: [], variations: [], is_in_stock: true, ...overrides,
	} );

	it.each( [
		[ '4800', 2, '48.00' ], [ '1999', 2, '19.99' ], [ '500', 0, '500.00' ], [ '12345', 3, '12.35' ], [ 0, 2, '0.00' ], [ '', 2, null ], [ '12.5', 2, null ], [ '-1', 2, null ],
	] )( 'minor-unit price %j at %j → %j', ( value, unit, expected ) => expect( minorUnitPrice( value, unit ) ).toBe( expected ) );

	it.each( [
		{
			name: 'simple product',
			product: wooProduct( 1 ),
			expected: { source_url: `${ origin }/product/product-1/`, name: 'Product 1', slug: 'product-1', price: '48.00', regular_price: '48.00', sale_price: null, currency: 'USD', sku: null,
				images: [ `${ origin }/wp-content/uploads/1.png` ], categories: [ 'Jackets & Shirts' ], variants: [], description: 'Long & full', available: true },
		},
		{
			name: 'on sale',
			product: wooProduct( 2, { on_sale: true, sku: 'S-2', is_in_stock: false, prices: { price: '3000', regular_price: '4000', sale_price: '3000', currency_code: 'eur', currency_minor_unit: 2 } } ),
			expected: { price: '30.00', regular_price: '40.00', sale_price: '30.00', currency: 'EUR', sku: 'S-2', available: false },
		},
		{
			name: 'variable product with term-named variation options',
			product: wooProduct( 3, { type: 'variable', attributes: [ { name: 'Size', terms: [ { slug: 'sm', name: 'SM' }, { slug: 'lg', name: 'LG' } ] } ],
				variations: [ { id: 31, attributes: [ { name: 'Size', value: 'sm' } ] }, { id: 32, attributes: [ { name: 'Size', value: 'lg' } ] } ] } ),
			expected: { variants: [ { name: 'SM', options: { Size: 'SM' }, price: null, sku: null, available: null }, { name: 'LG', options: { Size: 'LG' }, price: null, sku: null, available: null } ] },
		},
		{
			name: 'off-origin permalink',
			product: wooProduct( 4, { permalink: 'https://cdn.other.example/p/4' } ),
			expected: { source_url: `${ origin }/?post_type=product&p=4`, slug: 'product-4' },
		},
	] )( '$name', ( { product, expected } ) => {
		expect( wooCommerceCatalogProduct( product, origin, 'loc' ) ).toMatchObject( { ...expected, evidence: { extractor: 'woocommerce-store-api', locator: 'loc' } } );
	} );

	const pageOf = ( start: number, count: number ) => Array.from( { length: count }, ( _, index ) => wooProduct( start + index ) );
	const api = ( pages: Array< unknown[] | null >, prefix = '/wp-json/wc/store/v1/products' ) => vi.fn( async ( url: string ) => {
		const parsed = new URL( url );
		const route = parsed.searchParams.get( 'rest_route' );
		if ( ( route ? `/?rest_route=${ route }` : parsed.pathname ) !== prefix ) return null;
		expect( parsed.searchParams.get( 'per_page' ) ).toBe( String( WOOCOMMERCE_PAGE_LIMIT ) );
		return pages[ Number( parsed.searchParams.get( 'page' ) ) - 1 ] ?? [];
	} );

	it( 'paginates to a short page and is complete', async () => {
		const fetchJson = api( [ pageOf( 1, 100 ), pageOf( 101, 5 ) ] );
		const result = await enumerateWooCommerceCatalog( origin, fetchJson );
		expect( result ).toMatchObject( { detected: true, complete: true, pagesRead: 2, omissions: [] } );
		expect( result.products ).toHaveLength( 105 );
		expect( result.products[ 0 ]!.evidence.locator ).toBe( `${ origin }/wp-json/wc/store/v1/products?per_page=100&page=1` );
	} );

	it( 'falls back to ?rest_route= without pretty permalinks', async () => {
		const result = await enumerateWooCommerceCatalog( origin, api( [ pageOf( 1, 2 ) ], '/?rest_route=/wc/store/v1/products' ) );
		expect( result ).toMatchObject( { detected: true, complete: true } );
		expect( result.products[ 0 ]!.evidence.locator ).toBe( `${ origin }/?rest_route=/wc/store/v1/products&per_page=100&page=1` );
	} );

	it.each( [
		{ name: 'page bound', pages: [ pageOf( 1, 100 ), pageOf( 101, 100 ) ], options: { maxPages: 1 }, reason: 'woocommerce_pagination_bounded', count: 100 },
		{ name: 'failed page', pages: [ pageOf( 1, 100 ), null ], options: {}, reason: 'woocommerce_page_failed', count: 100 },
		{ name: 'stalled page', pages: [ pageOf( 1, 100 ), pageOf( 1, 100 ) ], options: {}, reason: 'woocommerce_pagination_stalled', count: 100 },
	] )( 'is incomplete at a $name', async ( { pages, options, reason, count } ) => {
		const fetchJson = vi.fn( async ( url: string ) => {
			const parsed = new URL( url );
			if ( parsed.pathname !== '/wp-json/wc/store/v1/products' ) return null;
			const page = pages[ Number( parsed.searchParams.get( 'page' ) ) - 1 ];
			return page === undefined ? [] : page;
		} );
		const result = await enumerateWooCommerceCatalog( origin, fetchJson, options );
		expect( result ).toMatchObject( { detected: true, complete: false, omissions: [ { reason } ] } );
		expect( result.products ).toHaveLength( count );
	} );

	it( 'is not detected when neither route answers with an array', async () => {
		expect( await enumerateWooCommerceCatalog( origin, vi.fn( async () => ( { code: 'rest_no_route' } ) ) ) ).toEqual( { detected: false, complete: false, products: [], omissions: [], pagesRead: 0 } );
	} );
} );

describe( 'catalog assembly', () => {
	const jsonLdPage = { url: 'https://shop.example/products/p0', html: () => `<script type="application/ld+json">${ ld( { '@type': 'Product', name: 'P0', sku: 'JSONLD', offers: { price: '18', priceCurrency: 'CAD' } } ) }</script>` };

	it( 'merges sampled records into the enumerated catalog, which leads', async () => {
		const fetchJson = vi.fn( async ( url: string ) => url.includes( '/products.json' ) ? { products: [ { handle: 'p0', title: 'P0', variants: [ { price: '19.00', available: true } ], options: [], images: [] } ] } : null );
		const catalog = await buildCommerceCatalog( { sourceUrl: 'https://shop.example/', detectedPlatform: 'shopify', pages: [ jsonLdPage, { url: 'https://shop.example/products/extra', html: () => `<script type="application/ld+json">${ ld( { '@type': 'Product', name: 'Extra' } ) }</script>` } ], fetchJson } );
		expect( catalog ).toMatchObject( { schema: 'data-liberation/commerce-catalog/v1', platform: 'shopify', complete: true, product_count: 1, extractors_used: [ 'json-ld', 'shopify-json' ] } );
		// Shopify's price leads; JSON-LD fills the currency the store endpoints withheld, and the sku.
		expect( catalog!.products[ 0 ] ).toMatchObject( { price: '19.00', currency: 'CAD', sku: 'JSONLD', evidence: { extractor: 'shopify-json' } } );
		expect( catalog!.omissions.map( omission => omission.reason ) ).toEqual( [ 'currency_unavailable', 'shopify_collections_failed', 'sampled_product_not_in_catalog' ] );
	} );

	it( 'samples pages when no catalog endpoint answers, and records why', async () => {
		const catalog = await buildCommerceCatalog( { sourceUrl: 'https://shop.example/', detectedPlatform: 'shopify', pages: [ jsonLdPage, { url: 'x', html: () => { throw new Error( 'gone' ); } } ], fetchJson: async () => null } );
		expect( catalog ).toMatchObject( { platform: 'shopify', complete: false, product_count: 1, extractors_used: [ 'json-ld' ] } );
		expect( catalog!.omissions.map( omission => omission.reason ) ).toEqual( [ 'page_unreadable', 'shopify_products_json_unavailable', 'sampled_from_captured_pages' ] );
	} );

	it( 'is null for a generic site without products, and probes /products.json only for Shopify or unknown platforms', async () => {
		const fetchJson = vi.fn( async () => null );
		expect( await buildCommerceCatalog( { sourceUrl: 'https://blog.example/', detectedPlatform: 'wordpress', pages: [ { url: 'https://blog.example/', html: () => '<h1>Hi</h1>' } ], fetchJson } ) ).toBeNull();
		expect( fetchJson ).not.toHaveBeenCalled();
		expect( await buildCommerceCatalog( { sourceUrl: 'https://x.example/', detectedPlatform: 'unknown', pages: [], fetchJson } ) ).toBeNull();
		expect( fetchJson ).toHaveBeenCalledTimes( 1 );
		expect( await buildCommerceCatalog( { sourceUrl: 'https://big.example/', detectedPlatform: 'bigcommerce', pages: [], fetchJson } ) ).toMatchObject( { platform: 'bigcommerce', product_count: 0, products: [], complete: false } );
	} );

	it( 'enumerates WooCommerce stores through the Store API when pages carry WooCommerce markers', async () => {
		const wooPage = { url: 'https://woo.example/product/mug/', html: () => `<body class="product-template-default woocommerce woocommerce-page"><div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Mug</span></div></body>` };
		const strayPage = { url: 'https://woo.example/product/gone/', html: () => `<script type="application/ld+json">${ ld( { '@type': 'Product', name: 'Gone' } ) }</script>` };
		const fetchJson = vi.fn( async ( url: string ) => url.includes( '/wp-json/wc/store/v1/products' ) ? [ { id: 7, name: 'Mug', slug: 'mug', permalink: 'https://woo.example/product/mug/', prices: { price: '1200', currency_code: 'GBP', currency_minor_unit: 2 }, is_in_stock: true } ] : null );
		const catalog = await buildCommerceCatalog( { sourceUrl: 'https://woo.example/', detectedPlatform: 'unknown', pages: [ wooPage, strayPage ], fetchJson } );
		expect( catalog ).toMatchObject( { platform: 'woocommerce', complete: true, product_count: 1, extractors_used: [ 'microdata', 'woocommerce-store-api' ],
			products: [ { name: 'Mug', price: '12.00', currency: 'GBP', evidence: { extractor: 'woocommerce-store-api' } } ] } );
		expect( catalog!.omissions.map( omission => omission.reason ) ).toEqual( [ 'sampled_product_not_in_catalog' ] );
		// The unknown platform probed Shopify first; it answered with nothing, so the Store API ran.
		expect( fetchJson.mock.calls[ 0 ]![ 0 ] ).toBe( 'https://woo.example/products.json?limit=250&page=1' );
	} );

	it( 'samples a WooCommerce store whose Store API does not answer, and says so', async () => {
		const catalog = await buildCommerceCatalog( { sourceUrl: 'https://woo.example/', detectedPlatform: 'woocommerce', pages: [ jsonLdPage ], fetchJson: async () => null } );
		expect( catalog ).toMatchObject( { platform: 'woocommerce', complete: false, product_count: 1 } );
		expect( catalog!.omissions.map( omission => omission.reason ) ).toEqual( [ 'woocommerce_store_api_unavailable', 'sampled_from_captured_pages' ] );
	} );

	it( 'does not read the purchase panel of a declared product as a second product', async () => {
		const panel = '<div><img src="/linen.jpg"><h2>Delivery details</h2><p>19,00 €</p><button>Add to cart</button></div>';
		const related = '<div><a href="/products/wool-hat"><img src="/hat.jpg"><h3>Wool hat</h3></a><p>25,00 €</p><button>Add to cart</button></div>';
		const declared = `<script type="application/ld+json">${ ld( { '@type': 'Product', name: 'Linen shirt', offers: { '@type': 'Offer', price: '19.00', priceCurrency: 'EUR' } } ) }</script>`;
		const names = async ( html: string ) => ( await buildCommerceCatalog( { sourceUrl: 'https://shop.example/', detectedPlatform: 'wix', pages: [ { url: page, html: () => html } ], fetchJson: async () => null } ) )!.products.map( product => product.name ).sort();
		expect( await names( `<body>${ declared }${ panel }${ related }</body>` ) ).toEqual( [ 'Linen shirt', 'Wool hat' ] );
		// Without a declared product, the card is the only evidence and stays.
		expect( await names( `<body>${ panel }</body>` ) ).toEqual( [ 'Delivery details' ] );
	} );

	it( 'merges an unlinked card into the JSON-LD record of the same title', () => {
		const base = { sale_price: null, sku: null, categories: [], variants: [], description: null, available: null };
		const { products, sources } = mergeProducts( [
			{ ...base, source_url: 'https://s.example/p/abc-123', name: 'Blue Hat', slug: 'abc-123', price: '5.00', regular_price: '5.00', currency: null, images: [], evidence: { extractor: 'json-ld', locator: 'a' } },
			{ ...base, source_url: 'https://s.example/shop', name: 'Blue hat', slug: 'blue-hat', price: '5.00', regular_price: '5.00', currency: 'EUR', images: [ 'https://s.example/h.jpg' ], evidence: { extractor: 'cards', locator: 'b' } },
		] );
		expect( products ).toEqual( [ expect.objectContaining( { slug: 'abc-123', currency: 'EUR', images: [ 'https://s.example/h.jpg' ], evidence: { extractor: 'json-ld', locator: 'a' } } ) ] );
		expect( [ ...sources[ 0 ]! ] ).toEqual( [ 'json-ld', 'cards' ] );
	} );

	it( 'writes the file and returns the receipt record; never throws', async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const dir = mkdtempSync( join( parent, 'commerce-catalog-' ) );
		try {
			const record = await writeCommerceCatalog( dir, { sourceUrl: 'https://shop.example/', detectedPlatform: 'custom', pages: [ jsonLdPage ] } );
			expect( record ).toEqual( { path: 'commerce-catalog.json', platform: 'generic', productCount: 1, complete: false } );
			expect( JSON.parse( readFileSync( join( dir, 'commerce-catalog.json' ), 'utf8' ) ) ).toMatchObject( { product_count: 1, products: [ { name: 'P0' } ] } );
			expect( await writeCommerceCatalog( join( dir, 'missing', 'dir' ), { sourceUrl: 'https://shop.example/', detectedPlatform: 'custom', pages: [ jsonLdPage ] } ) ).toBeNull();
			expect( existsSync( join( dir, 'missing' ) ) ).toBe( false );
		} finally {
			rmSync( dir, { recursive: true, force: true } );
		}
	} );
} );
