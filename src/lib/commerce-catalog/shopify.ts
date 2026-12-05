/**
 * Shopify extractor: the storefront's public `/products.json`, paginated with
 * `?limit=250&page=N` until a short or empty page proves the end.
 *
 * Rules:
 * - The store is Shopify for this extractor only when page 1 answers with a
 *   JSON object holding a `products` array; anything else (an SPA shell, a 404)
 *   is "not detected", not a failure.
 * - `complete` is true only when pagination reached its end. The page bound,
 *   a failed page or a page that adds no new handles stops it incomplete, with
 *   an omission naming the page.
 * - A single variant with Shopify's placeholder option (`Title: Default Title`)
 *   is a simple product: no variants. Real options become variant options.
 * - The store currency comes from `/cart.js`, then `/meta.json`.
 * - Categories are the store's collections (`/collections.json`, then each
 *   collection's `/collections/<handle>/products.json`), used only when every
 *   collection was enumerated to its end within the bounds; a partial
 *   membership map would silently misfile products, so any failure keeps
 *   `product_type` for every product and records why. Shopify's `frontpage`
 *   (home page) collection and collections holding every product of a
 *   complete catalog ("All products") categorise nothing and are skipped. A
 *   product in no remaining collection keeps its `product_type`.
 */
import { mapPool } from '../concurrency.js';
import type { CommerceOmission, CommerceProduct, CommerceVariant } from './types.js';
import { absoluteUrl, currencyCode, decimalPrice, plainText, pricePair, unique } from './normalize.js';

export const SHOPIFY_PAGE_LIMIT = 250;
export const SHOPIFY_MAX_PAGES = 40;
export const SHOPIFY_MAX_COLLECTIONS = 100;
/** Pages of one collection's products; the whole collection walk shares the request budget below. */
export const SHOPIFY_MAX_COLLECTION_PAGES = 20;
export const SHOPIFY_MAX_COLLECTION_REQUESTS = 300;

/** A bounded JSON GET: the parsed body on a 200, null otherwise. Must not throw. */
export type CatalogFetchJson = ( url: string ) => Promise< unknown | null >;

export interface ShopifyCatalogResult {
	detected: boolean;
	complete: boolean;
	products: CommerceProduct[];
	omissions: CommerceOmission[];
	currency: string | null;
	pagesRead: number;
	/** Collections behind `categories`; 0 when categories are `product_type`. */
	collectionsRead: number;
}

type Json = Record< string, any >;
const isObject = ( value: unknown ): value is Json => value !== null && typeof value === 'object' && ! Array.isArray( value );
const text = ( value: unknown ): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;

function isPlaceholder( product: Json ): boolean {
	const options = Array.isArray( product.options ) ? product.options : [];
	return ( product.variants?.length ?? 0 ) <= 1 && options.length <= 1 &&
		( options.length === 0 || ( options[ 0 ]?.name === 'Title' && ( options[ 0 ]?.values ?? [ 'Default Title' ] ).every( ( value: unknown ) => value === 'Default Title' ) ) );
}

/** One `/products.json` product as a catalog record; null when it has no handle or title. */
export function shopifyCatalogProduct( product: Json, origin: string, locator: string, currency: string | null ): CommerceProduct | null {
	const handle = text( product.handle );
	const name = text( product.title );
	if ( ! handle || ! name ) return null;
	const optionNames: string[] = ( Array.isArray( product.options ) ? product.options : [] ).map( ( option: Json, index: number ) => text( option?.name ) ?? `Option ${ index + 1 }` );
	const rawVariants: Json[] = ( Array.isArray( product.variants ) ? product.variants : [] ).filter( isObject );
	const simple = isPlaceholder( product );
	const variants: CommerceVariant[] = simple ? [] : rawVariants.map( variant => {
		const options: Record< string, string > = {};
		optionNames.forEach( ( optionName, index ) => {
			const value = text( variant[ `option${ index + 1 }` ] );
			if ( value ) options[ optionName ] = value;
		} );
		return {
			name: text( variant.title ),
			options,
			price: decimalPrice( variant.price ),
			sku: text( variant.sku ),
			available: typeof variant.available === 'boolean' ? variant.available : null,
		};
	} );
	const priced = rawVariants.filter( variant => decimalPrice( variant.price ) !== null )
		.sort( ( a, b ) => Number( decimalPrice( a.price ) ) - Number( decimalPrice( b.price ) ) );
	const cheapest = priced[ 0 ];
	const known = rawVariants.map( variant => variant.available ).filter( ( value ): value is boolean => typeof value === 'boolean' );
	return {
		source_url: `${ origin }/products/${ encodeURIComponent( handle ) }`,
		name,
		slug: handle,
		...pricePair( cheapest ? decimalPrice( cheapest.price ) : null, cheapest ? decimalPrice( cheapest.compare_at_price ) : null ),
		currency,
		sku: simple ? text( rawVariants[ 0 ]?.sku ) : null,
		images: unique( ( Array.isArray( product.images ) ? product.images : [] ).map( ( image: unknown ) => absoluteUrl( isObject( image ) ? image.src : image, origin ) ) ),
		categories: unique( [ text( product.product_type ) ] ),
		variants,
		description: plainText( product.body_html ),
		available: known.length ? known.some( Boolean ) : null,
		evidence: { extractor: 'shopify-json', locator },
	};
}

export interface ShopifyCollection {
	handle: string;
	title: string;
	/** Member product handles. */
	products: string[];
}

export interface ShopifyCollectionsResult {
	/** Every collection was enumerated to its end. */
	complete: boolean;
	/** Empty unless complete. */
	collections: ShopifyCollection[];
	omissions: CommerceOmission[];
}

/**
 * Enumerate the storefront's collections and their member handles. Never
 * throws; `complete` is false (with an omission) when any page failed,
 * stalled, or ran past a bound or the deadline.
 */
export async function enumerateShopifyCollections( origin: string, fetchJson: CatalogFetchJson, options: { deadline?: number; maxCollections?: number; maxPages?: number; maxRequests?: number } = {} ): Promise< ShopifyCollectionsResult > {
	const maxCollections = options.maxCollections ?? SHOPIFY_MAX_COLLECTIONS;
	const maxPages = options.maxPages ?? SHOPIFY_MAX_COLLECTION_PAGES;
	const maxRequests = options.maxRequests ?? SHOPIFY_MAX_COLLECTION_REQUESTS;
	let requests = 0;
	let failure: CommerceOmission | null = null;
	const fail = ( reason: string, detail: string ) => { failure ??= { reason, detail }; };
	const incomplete = (): ShopifyCollectionsResult => ( { complete: false, collections: [], omissions: [ failure! ] } );
	// Rows of every page until a short page; null when the walk stopped early (the failure is recorded).
	const paginate = async ( path: string, key: string ): Promise< Json[] | null > => {
		const items: Json[] = [];
		const seen = new Set< string >();
		for ( let page = 1; ; page++ ) {
			const url = `${ origin }${ path }?limit=${ SHOPIFY_PAGE_LIMIT }&page=${ page }`;
			if ( failure ) return null;
			if ( page > maxPages ) { fail( 'shopify_collections_bounded', `Stopped ${ path } after ${ maxPages } pages` ); return null; }
			if ( requests >= maxRequests ) { fail( 'shopify_collections_bounded', `Collection enumeration spent its ${ maxRequests }-request budget before ${ url }` ); return null; }
			if ( options.deadline !== undefined && Date.now() >= options.deadline ) { fail( 'shopify_collections_deadline', `Capture time budget spent before ${ url }` ); return null; }
			requests++;
			const body = await fetchJson( url );
			const rows = isObject( body ) && Array.isArray( body[ key ] ) ? ( body[ key ] as unknown[] ).filter( isObject ) : null;
			if ( ! rows ) { fail( 'shopify_collections_failed', `${ url } did not answer with a ${ key } array` ); return null; }
			let fresh = 0;
			for ( const row of rows ) {
				const handle = text( row.handle );
				if ( ! handle || seen.has( handle ) ) continue;
				seen.add( handle );
				items.push( row );
				fresh++;
			}
			if ( rows.length < SHOPIFY_PAGE_LIMIT ) return items;
			if ( ! fresh ) { fail( 'shopify_collections_failed', `${ url } added no new ${ key }` ); return null; }
		}
	};
	const listed = await paginate( '/collections.json', 'collections' );
	if ( ! listed ) return incomplete();
	const wanted = listed.filter( collection => collection.handle !== 'frontpage' && text( collection.title ) );
	if ( wanted.length > maxCollections ) {
		fail( 'shopify_collections_bounded', `${ wanted.length } collections exceed the ${ maxCollections }-collection bound` );
		return incomplete();
	}
	// An empty collection needs no request; a missing count is fetched.
	const members = await mapPool( wanted, 4, async collection =>
		collection.products_count === 0 ? [] : paginate( `/collections/${ encodeURIComponent( collection.handle ) }/products.json`, 'products' ) );
	if ( failure ) return incomplete();
	return {
		complete: true,
		collections: wanted.map( ( collection, index ) => ( { handle: collection.handle, title: text( collection.title )!, products: members[ index ]!.map( product => product.handle as string ) } ) ),
		omissions: [],
	};
}

/**
 * Product handle → collection titles. With a complete catalog, a collection
 * holding every one of its products categorises nothing and is skipped.
 */
export function collectionCategories( collections: readonly ShopifyCollection[], catalog: ReadonlySet< string > | null ): Map< string, string[] > {
	const categories = new Map< string, string[] >();
	for ( const collection of collections ) {
		const members = new Set( collection.products );
		if ( catalog && catalog.size > 1 && [ ...catalog ].every( handle => members.has( handle ) ) ) continue;
		for ( const handle of members ) {
			const titles = categories.get( handle ) ?? [];
			if ( ! titles.includes( collection.title ) ) titles.push( collection.title );
			categories.set( handle, titles );
		}
	}
	return categories;
}

async function storeCurrency( origin: string, fetchJson: CatalogFetchJson ): Promise< string | null > {
	for ( const path of [ '/cart.js', '/meta.json' ] ) {
		const body = await fetchJson( `${ origin }${ path }` );
		const code = isObject( body ) ? currencyCode( body.currency ) : null;
		if ( code ) return code;
	}
	return null;
}

/** Enumerate a Shopify storefront's public catalog. Never throws. */
export async function enumerateShopifyCatalog( origin: string, fetchJson: CatalogFetchJson, options: { maxPages?: number; deadline?: number; collections?: false | Parameters< typeof enumerateShopifyCollections >[ 2 ] } = {} ): Promise< ShopifyCatalogResult > {
	const maxPages = options.maxPages ?? SHOPIFY_MAX_PAGES;
	const raw: Array< { product: Json; locator: string } > = [];
	const omissions: CommerceOmission[] = [];
	const seen = new Set< string >();
	let complete = false;
	let detected = false;
	let pagesRead = 0;
	for ( let page = 1; ; page++ ) {
		const url = `${ origin }/products.json?limit=${ SHOPIFY_PAGE_LIMIT }&page=${ page }`;
		if ( page > maxPages ) {
			omissions.push( { reason: 'shopify_pagination_bounded', detail: `Stopped after ${ maxPages } pages of ${ SHOPIFY_PAGE_LIMIT }; later products were not enumerated` } );
			break;
		}
		if ( options.deadline !== undefined && Date.now() >= options.deadline ) {
			omissions.push( { reason: 'shopify_pagination_deadline', detail: `Capture time budget spent before ${ url }` } );
			break;
		}
		const body = await fetchJson( url );
		const products = isObject( body ) && Array.isArray( body.products ) ? body.products as unknown[] : null;
		if ( ! products ) {
			if ( detected ) omissions.push( { reason: 'shopify_page_failed', detail: `${ url } did not answer with a products array` } );
			break;
		}
		detected = true;
		pagesRead++;
		let fresh = 0;
		for ( const product of products ) {
			if ( ! isObject( product ) || typeof product.handle !== 'string' || seen.has( product.handle ) ) continue;
			seen.add( product.handle );
			raw.push( { product, locator: url } );
			fresh++;
		}
		if ( products.length < SHOPIFY_PAGE_LIMIT ) { complete = true; break; }
		if ( ! fresh ) {
			omissions.push( { reason: 'shopify_pagination_stalled', detail: `${ url } added no new products` } );
			break;
		}
	}
	if ( ! detected ) return { detected, complete: false, products: [], omissions, currency: null, pagesRead, collectionsRead: 0 };
	const currency = raw.length ? await storeCurrency( origin, fetchJson ) : null;
	if ( raw.length && ! currency ) omissions.push( { reason: 'currency_unavailable', detail: `${ origin }/cart.js and /meta.json named no ISO 4217 currency` } );
	const products: CommerceProduct[] = [];
	for ( const { product, locator } of raw ) {
		const record = shopifyCatalogProduct( product, origin, locator, currency );
		if ( record ) products.push( record );
		else omissions.push( { reason: 'product_unrepresentable', detail: `${ locator }: product without a handle or title` } );
	}
	let collectionsRead = 0;
	if ( products.length && options.collections !== false ) {
		const collections = await enumerateShopifyCollections( origin, fetchJson, { deadline: options.deadline, ...options.collections } );
		if ( collections.complete ) {
			const categories = collectionCategories( collections.collections, complete ? new Set( products.map( product => product.slug ) ) : null );
			collectionsRead = collections.collections.length;
			for ( const product of products ) {
				const titles = categories.get( product.slug );
				if ( titles?.length ) product.categories = titles;
			}
		} else {
			omissions.push( ...collections.omissions.map( omission => ( { ...omission, detail: `${ omission.detail }; categories fall back to product_type` } ) ) );
		}
	}
	return { detected, complete, products, omissions, currency, pagesRead, collectionsRead };
}
