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
 * - `product_type` is the category; collections are not enumerated here.
 */
import type { CommerceOmission, CommerceProduct, CommerceVariant } from './types.js';
import { absoluteUrl, currencyCode, decimalPrice, plainText, pricePair, unique } from './normalize.js';

export const SHOPIFY_PAGE_LIMIT = 250;
export const SHOPIFY_MAX_PAGES = 40;

/** A bounded JSON GET: the parsed body on a 200, null otherwise. Must not throw. */
export type CatalogFetchJson = ( url: string ) => Promise< unknown | null >;

export interface ShopifyCatalogResult {
	detected: boolean;
	complete: boolean;
	products: CommerceProduct[];
	omissions: CommerceOmission[];
	currency: string | null;
	pagesRead: number;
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

async function storeCurrency( origin: string, fetchJson: CatalogFetchJson ): Promise< string | null > {
	for ( const path of [ '/cart.js', '/meta.json' ] ) {
		const body = await fetchJson( `${ origin }${ path }` );
		const code = isObject( body ) ? currencyCode( body.currency ) : null;
		if ( code ) return code;
	}
	return null;
}

/** Enumerate a Shopify storefront's public catalog. Never throws. */
export async function enumerateShopifyCatalog( origin: string, fetchJson: CatalogFetchJson, options: { maxPages?: number; deadline?: number } = {} ): Promise< ShopifyCatalogResult > {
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
	if ( ! detected ) return { detected, complete: false, products: [], omissions, currency: null, pagesRead };
	const currency = raw.length ? await storeCurrency( origin, fetchJson ) : null;
	if ( raw.length && ! currency ) omissions.push( { reason: 'currency_unavailable', detail: `${ origin }/cart.js and /meta.json named no ISO 4217 currency` } );
	const products: CommerceProduct[] = [];
	for ( const { product, locator } of raw ) {
		const record = shopifyCatalogProduct( product, origin, locator, currency );
		if ( record ) products.push( record );
		else omissions.push( { reason: 'product_unrepresentable', detail: `${ locator }: product without a handle or title` } );
	}
	return { detected, complete, products, omissions, currency, pagesRead };
}
