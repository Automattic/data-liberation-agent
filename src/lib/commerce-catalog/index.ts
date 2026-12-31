/**
 * Source commerce catalog: every product the source sells, normalised into one
 * platform-agnostic record shape and written as `commerce-catalog.json`
 * beside `capture-receipt.json` (docs/commerce-catalog.md).
 *
 * Rules:
 * - Extractors fill the same record: JSON-LD, microdata and visible cards
 *   from captured pages; Shopify's `/products.json` (with its collections) and
 *   WooCommerce's Store API from the network. A new platform is a new
 *   extractor, not a new shape.
 * - Captured pages are browser-serialized documents or, under HTTP
 *   acquisition, the raw server responses; both feed the same builder.
 * - The Shopify extractor runs when detection named Shopify or the platform is
 *   unknown (page 1 of `/products.json` is the probe), or captured pages carry
 *   Shopify storefront markers. The WooCommerce extractor runs when detection
 *   named WooCommerce or captured pages carry WooCommerce markers, and only if
 *   Shopify was not found.
 * - Duplicates merge by slug or product URL (and by title for an unlinked
 *   card). The richer source leads (an enumerating extractor > `json-ld` /
 *   `microdata` > `cards`); the other only fills fields the leader lacks.
 * - `complete` is true only when an extractor enumerated the whole catalog.
 *   Then products only seen on captured pages that the enumeration lacks are
 *   dropped with an omission; otherwise the catalog is a sample and says so.
 * - The file is written only when products were found or a commerce platform
 *   was detected. Catalog failure never fails a capture: it is an omission, or
 *   at worst no file and a null receipt field.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMMERCE_CATALOG_SCHEMA } from '../diagnostics/schemas.js';
import { safeFetch } from '../media-fetch/safe-fetch.js';
import { productsFromCards } from './cards.js';
import { productsFromJsonLd } from './json-ld.js';
import { productsFromMicrodata } from './microdata.js';
import { productSlug, productUrl, slugify } from './normalize.js';
import { enumerateShopifyCatalog, type CatalogFetchJson } from './shopify.js';
import { enumerateWooCommerceCatalog } from './woocommerce.js';
import {
	COMMERCE_CATALOG_FILE,
	type CommerceCatalog, type CommerceCatalogReceipt, type CommerceExtractor, type CommerceOmission, type CommercePlatform, type CommerceProduct,
} from './types.js';

export * from './types.js';
export { productsFromJsonLd, productsFromJsonLdScripts } from './json-ld.js';
export { productsFromCards } from './cards.js';
export { productsFromMicrodata } from './microdata.js';
export { collectionCategories, enumerateShopifyCatalog, enumerateShopifyCollections, shopifyCatalogProduct, type CatalogFetchJson } from './shopify.js';
export { enumerateWooCommerceCatalog, wooCommerceCatalogProduct } from './woocommerce.js';

const MAX_PRODUCTS = 10_000;
const EXTRACTORS: CommerceExtractor[] = [ 'json-ld', 'microdata', 'shopify-json', 'woocommerce-store-api', 'cards' ];
const RANK: Record< CommerceExtractor, number > = { 'shopify-json': 3, 'woocommerce-store-api': 3, 'json-ld': 2, microdata: 2, cards: 1 };
const SHOPIFY_MARKERS = /cdn\.shopify\.com|\bShopify\.shop\s*=|\/cdn\/shop\//;
const WOOCOMMERCE_MARKERS = /class="[^"]*\bwoocommerce(?:-page)?\b|\/wp-content\/plugins\/woocommerce\//;

export interface CatalogPage {
	url: string;
	/** Reads the captured document; a throw records an omission for this page. */
	html: () => string;
}

export interface BuildCommerceCatalogOptions {
	sourceUrl: string;
	/** `detection.platform` from capture. */
	detectedPlatform: string;
	pages: readonly CatalogPage[];
	fetchJson?: CatalogFetchJson;
	/** Epoch ms after which no network extractor starts a request. */
	deadline?: number;
	cancelAtDeadline?: boolean;
}

/** A bounded JSON GET through the capture's source governor; null on any failure. */
export async function governedFetchJson( url: string, signal?: AbortSignal ): ReturnType< CatalogFetchJson > {
	try {
		// Catalog data, not a page: its 404 or 403 must not read as the source refusing this client.
		const response = await safeFetch( url, { category: 'subresource', signal, timeoutMs: 15_000, maxBytes: 32 * 1024 * 1024, headers: { Accept: 'application/json' } } );
		if ( response.status !== 200 ) return null;
		return JSON.parse( response.body.toString( 'utf8' ) );
	} catch {
		return null;
	}
}

function score( product: CommerceProduct ): number {
	return [ product.price, product.currency, product.sku, product.description, product.available ].filter( value => value !== null ).length +
		Math.min( product.images.length, 3 ) + product.categories.length + product.variants.length;
}

function namesProduct( product: CommerceProduct ): boolean {
	try {
		return decodeURIComponent( new URL( product.source_url ).pathname ).replace( /\/$/, '' ).toLowerCase().endsWith( `/${ product.slug.toLowerCase() }` ) ||
			productSlug( product.source_url, product.name ) === product.slug;
	} catch { return false; }
}

function keys( product: CommerceProduct, lookup: boolean ): string[] {
	const result = [ `slug:${ product.slug.toLowerCase() }` ];
	if ( namesProduct( product ) ) result.push( `url:${ new URL( product.source_url ).pathname.replace( /\/$/, '' ).toLowerCase() }` );
	if ( ! lookup || product.evidence.extractor === 'cards' ) result.push( `name:${ slugify( product.name ) }` );
	return result;
}

function combine( a: CommerceProduct, b: CommerceProduct ): CommerceProduct {
	const [ lead, other ] = RANK[ a.evidence.extractor ] > RANK[ b.evidence.extractor ] || ( RANK[ a.evidence.extractor ] === RANK[ b.evidence.extractor ] && score( a ) >= score( b ) ) ? [ a, b ] : [ b, a ];
	const prices = lead.price !== null ? { price: lead.price, regular_price: lead.regular_price, sale_price: lead.sale_price } : { price: other.price, regular_price: other.regular_price, sale_price: other.sale_price };
	return {
		...lead,
		...prices,
		currency: lead.currency ?? other.currency,
		sku: lead.sku ?? other.sku,
		images: [ ...new Set( [ ...lead.images, ...other.images ] ) ],
		categories: [ ...new Set( [ ...lead.categories, ...other.categories ] ) ],
		variants: lead.variants.length ? lead.variants : other.variants,
		description: lead.description ?? other.description,
		available: lead.available ?? other.available,
	};
}

/** Merge duplicate records, keeping first-seen order; `sources[i]` names every extractor behind `products[i]`. */
export function mergeProducts( products: readonly CommerceProduct[] ): { products: CommerceProduct[]; sources: Array< Set< CommerceExtractor > > } {
	const merged: CommerceProduct[] = [];
	const sources: Array< Set< CommerceExtractor > > = [];
	const index = new Map< string, number >();
	for ( const product of products ) {
		const at = keys( product, true ).map( key => index.get( key ) ).find( ( value ): value is number => value !== undefined );
		const slot = at ?? merged.length;
		if ( at === undefined ) {
			merged.push( product );
			sources.push( new Set( [ product.evidence.extractor ] ) );
		} else {
			merged[ at ] = combine( merged[ at ]!, product );
			sources[ at ]!.add( product.evidence.extractor );
		}
		for ( const key of keys( merged[ slot ]!, false ) ) if ( ! index.has( key ) ) index.set( key, slot );
	}
	return { products: merged, sources };
}

function commercePlatform( detected: string, shopify: boolean, woocommerce: boolean ): CommercePlatform {
	if ( detected === 'shopify' || shopify ) return 'shopify';
	if ( detected === 'bigcommerce' ) return 'bigcommerce';
	if ( detected === 'woocommerce' || woocommerce ) return 'woocommerce';
	return 'generic';
}

/** The catalog, or null when the source shows no products and no commerce platform. Never throws. */
export async function buildCommerceCatalog( options: BuildCommerceCatalogOptions ): Promise< CommerceCatalog | null > {
	const origin = new URL( options.sourceUrl ).origin;
	const omissions: CommerceOmission[] = [];
	const sampled: CommerceProduct[] = [];
	let shopifyMarkers = false;
	let wooMarkers = false;
	for ( const page of options.pages ) {
		let html: string;
		try { html = page.html(); } catch ( error ) {
			omissions.push( { reason: 'page_unreadable', detail: `${ page.url }: ${ error instanceof Error ? error.message : String( error ) }` } );
			continue;
		}
		shopifyMarkers ||= SHOPIFY_MARKERS.test( html );
		wooMarkers ||= WOOCOMMERCE_MARKERS.test( html );
		const before = sampled.length;
		try { sampled.push( ...productsFromJsonLd( html, page.url ) ); } catch ( error ) {
			omissions.push( { reason: 'json_ld_failed', detail: `${ page.url }: ${ error instanceof Error ? error.message : String( error ) }` } );
		}
		try { sampled.push( ...productsFromMicrodata( html, page.url ) ); } catch ( error ) {
			omissions.push( { reason: 'microdata_failed', detail: `${ page.url }: ${ error instanceof Error ? error.message : String( error ) }` } );
		}
		// A product page's own purchase panel is not a second product: a card
		// without a link of its own there carries the page's URL.
		const own = productUrl( page.url );
		const declared = sampled.slice( before ).some( product => product.source_url === own && namesProduct( product ) );
		try { sampled.push( ...productsFromCards( html, page.url ).filter( card => ! declared || card.source_url !== own ) ); } catch ( error ) {
			omissions.push( { reason: 'cards_failed', detail: `${ page.url }: ${ error instanceof Error ? error.message : String( error ) }` } );
		}
	}
	let enumerated: CommerceProduct[] = [];
	let enumerator: CommerceExtractor | null = null;
	let complete = false;
	let shopifyDetected = false;
	let wooDetected = false;
	const signal = options.cancelAtDeadline && options.deadline !== undefined
		? AbortSignal.timeout( Math.max( 1, Math.min( 2 ** 31 - 1, options.deadline - Date.now() ) ) )
		: undefined;
	const fetchJson = options.fetchJson ?? ( url => governedFetchJson( url, signal ) );
	if ( options.detectedPlatform === 'shopify' || options.detectedPlatform === 'unknown' || shopifyMarkers ) {
		const shopify = await enumerateShopifyCatalog( origin, fetchJson, { deadline: options.deadline } );
		shopifyDetected = shopify.detected;
		complete = shopify.detected && shopify.complete;
		enumerated = shopify.products;
		if ( shopify.detected ) { omissions.push( ...shopify.omissions ); enumerator = 'shopify-json'; }
		else if ( options.detectedPlatform === 'shopify' ) omissions.push( { reason: 'shopify_products_json_unavailable', detail: `${ origin }/products.json did not answer with a products array; catalog sampled from captured pages` } );
	}
	if ( ! shopifyDetected && ( options.detectedPlatform === 'woocommerce' || wooMarkers ) ) {
		const woo = await enumerateWooCommerceCatalog( origin, fetchJson, { deadline: options.deadline } );
		wooDetected = woo.detected;
		if ( woo.detected ) {
			complete = woo.complete;
			enumerated = woo.products;
			enumerator = 'woocommerce-store-api';
			omissions.push( ...woo.omissions );
		} else omissions.push( { reason: 'woocommerce_store_api_unavailable', detail: `${ origin }/wp-json/wc/store/v1/products did not answer with a products array; catalog sampled from captured pages` } );
	}
	const merged = mergeProducts( [ ...enumerated, ...sampled ] );
	let products = merged.products;
	let contributors = merged.sources;
	if ( complete ) {
		const stray = products.filter( product => product.evidence.extractor !== enumerator );
		if ( stray.length ) {
			contributors = contributors.filter( ( _, index ) => products[ index ]!.evidence.extractor === enumerator );
			products = products.filter( product => product.evidence.extractor === enumerator );
			omissions.push( { reason: 'sampled_product_not_in_catalog', detail: `${ stray.length } product(s) seen on captured pages but absent from the enumerated catalog were left out: ${ stray.slice( 0, 5 ).map( product => product.source_url ).join( ', ' ) }` } );
		}
	} else if ( products.length ) {
		omissions.push( { reason: 'sampled_from_captured_pages', detail: `Catalog read from ${ options.pages.length } captured page(s); products those pages do not show are absent` } );
	}
	if ( products.length > MAX_PRODUCTS ) {
		omissions.push( { reason: 'product_limit', detail: `${ products.length - MAX_PRODUCTS } product(s) beyond the ${ MAX_PRODUCTS }-product bound were left out` } );
		products = products.slice( 0, MAX_PRODUCTS );
		contributors = contributors.slice( 0, MAX_PRODUCTS );
		complete = false;
	}
	const platform = commercePlatform( options.detectedPlatform, shopifyDetected, wooDetected || wooMarkers );
	if ( ! products.length && platform === 'generic' ) return null;
	// Enrichment counts too: a record led by one extractor may carry another's fields.
	const sources = new Set< CommerceExtractor >( contributors.flatMap( set => [ ...set ] ) );
	return {
		schema: COMMERCE_CATALOG_SCHEMA,
		platform,
		extractors_used: EXTRACTORS.filter( extractor => sources.has( extractor ) ),
		complete,
		product_count: products.length,
		omissions,
		products,
	};
}

/** Build and write `commerce-catalog.json` in `outputDir`; the receipt field, or null. Never throws. */
export async function writeCommerceCatalog( outputDir: string, options: BuildCommerceCatalogOptions ): Promise< CommerceCatalogReceipt | null > {
	try {
		const catalog = await buildCommerceCatalog( options );
		if ( ! catalog ) return null;
		writeFileSync( join( outputDir, COMMERCE_CATALOG_FILE ), `${ JSON.stringify( catalog, null, 2 ) }\n` );
		return { path: COMMERCE_CATALOG_FILE, platform: catalog.platform, productCount: catalog.product_count, complete: catalog.complete };
	} catch ( error ) {
		process.stderr.write( `[commerce-catalog] skipped: ${ error instanceof Error ? error.message : String( error ) }\n` );
		return null;
	}
}

/**
 * Record the catalog on a capture receipt: `commerceCatalog` (null when none
 * was written) and, since importers forward `reports` rather than hardcoding
 * sidecar names, the file in `reports`.
 */
export function recordCommerceCatalog( receipt: { commerceCatalog?: CommerceCatalogReceipt | null; reports?: unknown }, record: CommerceCatalogReceipt | null ): void {
	receipt.commerceCatalog = record;
	if ( record && Array.isArray( receipt.reports ) && ! receipt.reports.includes( record.path ) ) receipt.reports = [ ...receipt.reports, record.path ].sort();
}

/** The `[timing]` line capture prints for the catalog stage. */
export function commerceCatalogTiming( startedAt: number, record: CommerceCatalogReceipt | null ): string {
	return `[timing] commerce-catalog ${ Date.now() - startedAt }ms (${ record ? `${ record.productCount } products, ${ record.platform }, ${ record.complete ? 'complete' : 'sampled' }` : 'none' })\n`;
}
