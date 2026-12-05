import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';

const product = {
	'@context': 'https://schema.org', '@type': 'Product', name: 'Field jacket', sku: 'FJ-1', image: '/jacket.png',
	offers: { '@type': 'Offer', price: '120.00', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' },
};
const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Field jacket</title>
<script type="application/ld+json">${ JSON.stringify( product ) }</script></head><body><main><h1>Field jacket</h1><p>€120.00</p></main></body></html>`;

// One browser capture (~15 seconds): the catalog sits beside the receipt, which records it.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'writes commerce-catalog.json and the receipt commerceCatalog field', async ( { serve } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'commerce-catalog-capture-' ) );
	const requested: string[] = [];
	const { server } = await serve( ( request, response ) => {
		requested.push( request.url ?? '' );
		if ( request.url === '/robots.txt' ) { response.end( '' ); return; }
		if ( request.url?.includes( 'sitemap' ) || request.url?.endsWith( '.png' ) ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( source );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/products/field-jacket`;
	try {
		const result = await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'jacket-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		expect( result.summary.routesFailed ).toBe( 0 );
		const receipt = JSON.parse( readFileSync( join( root, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.commerceCatalog ).toEqual( { path: 'commerce-catalog.json', platform: 'generic', productCount: 1, complete: false } );
		expect( receipt.reports ).toContain( 'commerce-catalog.json' );
		const catalog = JSON.parse( readFileSync( join( root, receipt.commerceCatalog.path ), 'utf8' ) );
		expect( catalog ).toMatchObject( {
			schema: 'data-liberation/commerce-catalog/v1', platform: 'generic', extractors_used: [ 'json-ld' ], complete: false, product_count: 1,
			omissions: [ { reason: 'sampled_from_captured_pages' } ],
			products: [ { source_url: url, name: 'Field jacket', slug: 'field-jacket', price: '120.00', regular_price: '120.00', sale_price: null, currency: 'EUR', sku: 'FJ-1', available: true, evidence: { extractor: 'json-ld' } } ],
		} );
		// An unknown platform is probed once for a Shopify catalog; an HTML answer is not one.
		expect( requested.filter( path => path.startsWith( '/products.json' ) ) ).toEqual( [ '/products.json?limit=250&page=1' ] );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );
