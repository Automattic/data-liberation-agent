import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildCommerceCatalog, mergeProducts, writeCommerceCatalog } from './index.js';
import { productsFromJsonLd, productsFromJsonLdScripts } from './json-ld.js';
import { productsFromCards } from './cards.js';
import { decimalPrice } from './normalize.js';
import { enumerateShopifyCatalog, SHOPIFY_PAGE_LIMIT } from './shopify.js';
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

	it( 'reads scripts from captured HTML', () => {
		const html = `<html><head><script type="application/ld+json">${ ld( { '@type': 'Product', name: 'Linen shirt', offers: { price: '9.99', priceCurrency: 'USD' } } ) }</script></head><body></body></html>`;
		expect( productsFromJsonLd( html, page ) ).toMatchObject( [ { name: 'Linen shirt', price: '9.99', evidence: { locator: `${ page } script[type="application/ld+json"]:nth(0)` } } ] );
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
		const fetchJson = mockFetch( [ pageOf( 0, 250 ), pageOf( 250, 3 ) ] );
		const result = await enumerateShopifyCatalog( origin, fetchJson );
		expect( result ).toMatchObject( { detected: true, complete: true, pagesRead: 2, currency: 'CAD', omissions: [] } );
		expect( result.products ).toHaveLength( 253 );
		expect( result.products[ 0 ] ).toEqual( {
			source_url: `${ origin }/products/p0`, name: 'P0', slug: 'p0', price: '19.00', sale_price: null, regular_price: '19.00', currency: 'CAD',
			sku: 'p0-sku', images: [ 'https://cdn.shopify.com/p0.jpg' ], categories: [ 'Shirts' ], variants: [], description: 'About', available: true,
			evidence: { extractor: 'shopify-json', locator: `${ origin }/products.json?limit=250&page=1` },
		} );
		expect( fetchJson.mock.calls.map( ( [ url ] ) => url ) ).toEqual( [
			`${ origin }/products.json?limit=250&page=1`, `${ origin }/products.json?limit=250&page=2`, `${ origin }/cart.js`,
		] );
	} );

	it( 'stops incomplete at the page bound, on a failed page and on a stalled page', async () => {
		const bounded = await enumerateShopifyCatalog( origin, mockFetch( [ pageOf( 0, 250 ), pageOf( 250, 250 ), pageOf( 500, 250 ) ] ), { maxPages: 2 } );
		expect( bounded ).toMatchObject( { complete: false, pagesRead: 2, omissions: [ { reason: 'shopify_pagination_bounded' } ] } );
		expect( bounded.products ).toHaveLength( 500 );

		const failed = await enumerateShopifyCatalog( origin, mockFetch( [ pageOf( 0, 250 ), null as unknown as unknown[] ] ).mockImplementation( async ( url: string ) => url.includes( 'page=2' ) ? null : url.includes( 'products.json' ) ? { products: pageOf( 0, 250 ) } : null ) );
		expect( failed ).toMatchObject( { complete: false, omissions: [ { reason: 'shopify_page_failed' }, { reason: 'currency_unavailable' } ] } );

		const stalled = await enumerateShopifyCatalog( origin, mockFetch( [ pageOf( 0, 250 ), pageOf( 0, 250 ) ] ) );
		expect( stalled ).toMatchObject( { complete: false, omissions: [ { reason: 'shopify_pagination_stalled' } ] } );
	} );

	it( 'is not detected when /products.json is not a products array', async () => {
		const result = await enumerateShopifyCatalog( origin, vi.fn( async () => null ) );
		expect( result ).toEqual( { detected: false, complete: false, products: [], omissions: [], currency: null, pagesRead: 0 } );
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

describe( 'catalog assembly', () => {
	const jsonLdPage = { url: 'https://shop.example/products/p0', html: () => `<script type="application/ld+json">${ ld( { '@type': 'Product', name: 'P0', sku: 'JSONLD', offers: { price: '18', priceCurrency: 'CAD' } } ) }</script>` };

	it( 'merges sampled records into the enumerated catalog, which leads', async () => {
		const fetchJson = vi.fn( async ( url: string ) => url.includes( '/products.json' ) ? { products: [ { handle: 'p0', title: 'P0', variants: [ { price: '19.00', available: true } ], options: [], images: [] } ] } : null );
		const catalog = await buildCommerceCatalog( { sourceUrl: 'https://shop.example/', detectedPlatform: 'shopify', pages: [ jsonLdPage, { url: 'https://shop.example/products/extra', html: () => `<script type="application/ld+json">${ ld( { '@type': 'Product', name: 'Extra' } ) }</script>` } ], fetchJson } );
		expect( catalog ).toMatchObject( { schema: 'data-liberation/commerce-catalog/v1', platform: 'shopify', complete: true, product_count: 1, extractors_used: [ 'json-ld', 'shopify-json' ] } );
		// Shopify's price leads; JSON-LD fills the currency the store endpoints withheld, and the sku.
		expect( catalog!.products[ 0 ] ).toMatchObject( { price: '19.00', currency: 'CAD', sku: 'JSONLD', evidence: { extractor: 'shopify-json' } } );
		expect( catalog!.omissions.map( omission => omission.reason ) ).toEqual( [ 'currency_unavailable', 'sampled_product_not_in_catalog' ] );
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
