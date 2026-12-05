/**
 * WooCommerce extractor: the public Store API
 * (`/wp-json/wc/store/v1/products?per_page=100&page=N`), paginated until a
 * short or empty page proves the end.
 *
 * Rules:
 * - The store answers for this extractor only when page 1 is a JSON array
 *   (an empty array is an empty catalog). Without pretty permalinks the same
 *   route answers at `/?rest_route=/wc/store/v1/products`, tried once when
 *   `/wp-json/` does not answer.
 * - `complete` is true only when pagination reached its end; the page bound, a
 *   failed page or a page adding no new product ids stop it incomplete, with an
 *   omission naming the page.
 * - Store API prices are integers in the currency's minor unit
 *   (`"4800"`, `currency_minor_unit: 2` → `48.00`). `sale_price` is set only
 *   when the API says `on_sale`; the API repeats the price there otherwise.
 * - A variable product's variations become variants with their attribute
 *   options (term names, not slugs). The listing endpoint carries no
 *   per-variation price, SKU or stock, so those stay null rather than guessed.
 * - Category names arrive HTML-escaped (`Jackets &amp; Shirts`) and are decoded.
 */
import type { CatalogFetchJson } from './shopify.js';
import type { CommerceOmission, CommerceProduct, CommerceVariant } from './types.js';
import { absoluteUrl, currencyCode, plainText, pricePair, productUrl, unique } from './normalize.js';

export const WOOCOMMERCE_PAGE_LIMIT = 100;
export const WOOCOMMERCE_MAX_PAGES = 100;
const ROUTE = '/wc/store/v1/products';

export interface WooCommerceCatalogResult {
	detected: boolean;
	complete: boolean;
	products: CommerceProduct[];
	omissions: CommerceOmission[];
	pagesRead: number;
}

type Json = Record< string, any >;
const isObject = ( value: unknown ): value is Json => value !== null && typeof value === 'object' && ! Array.isArray( value );
const text = ( value: unknown ): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;

/** A Store API minor-unit amount as a two-place decimal string. */
export function minorUnitPrice( value: unknown, minorUnit: unknown ): string | null {
	const amount = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test( value.trim() ) ? Number( value.trim() ) : NaN;
	if ( ! Number.isSafeInteger( amount ) || amount < 0 ) return null;
	const unit = typeof minorUnit === 'number' && Number.isInteger( minorUnit ) && minorUnit >= 0 && minorUnit <= 4 ? minorUnit : 2;
	return ( amount / 10 ** unit ).toFixed( 2 );
}

/** One Store API product as a catalog record; null without a name or slug. */
export function wooCommerceCatalogProduct( product: Json, origin: string, locator: string ): CommerceProduct | null {
	const name = plainText( product.name );
	const slug = text( product.slug );
	if ( ! name || ! slug ) return null;
	const prices = isObject( product.prices ) ? product.prices : {};
	const unit = prices.currency_minor_unit;
	const price = minorUnitPrice( prices.price, unit );
	const onSale = product.on_sale === true;
	const regular = minorUnitPrice( prices.regular_price, unit );
	const permalink = absoluteUrl( product.permalink, origin );
	const sourceUrl = permalink && new URL( permalink ).origin === origin ? productUrl( permalink ) : `${ origin }/?post_type=product&p=${ encodeURIComponent( String( product.id ?? slug ) ) }`;
	// Variation attribute values are term slugs; show the term names.
	const termNames = new Map< string, Map< string, string > >();
	for ( const attribute of Array.isArray( product.attributes ) ? product.attributes.filter( isObject ) : [] ) {
		const label = text( attribute.name );
		if ( ! label ) continue;
		termNames.set( label, new Map( ( Array.isArray( attribute.terms ) ? attribute.terms.filter( isObject ) : [] ).map( ( term: Json ) => [ String( term.slug ), plainText( term.name ) ?? String( term.slug ) ] ) ) );
	}
	const variants: CommerceVariant[] = ( Array.isArray( product.variations ) ? product.variations.filter( isObject ) : [] ).map( ( variation: Json ) => {
		const options: Record< string, string > = {};
		for ( const attribute of Array.isArray( variation.attributes ) ? variation.attributes.filter( isObject ) : [] ) {
			const label = text( attribute.name );
			const value = text( attribute.value );
			if ( label && value ) options[ label ] = termNames.get( label )?.get( value ) ?? value;
		}
		return { name: Object.values( options ).join( ' / ' ) || null, options, price: null, sku: null, available: null };
	} );
	return {
		source_url: sourceUrl,
		name,
		slug,
		...( onSale ? pricePair( price, regular ) : { price, sale_price: null, regular_price: price ?? regular } ),
		currency: currencyCode( prices.currency_code ),
		sku: text( product.sku ),
		images: unique( ( Array.isArray( product.images ) ? product.images : [] ).map( ( image: unknown ) => absoluteUrl( isObject( image ) ? image.src : image, origin ) ) ),
		categories: unique( ( Array.isArray( product.categories ) ? product.categories : [] ).map( ( category: unknown ) => isObject( category ) ? plainText( category.name ) : null ) ),
		variants,
		description: plainText( product.description ) ?? plainText( product.short_description ),
		available: typeof product.is_in_stock === 'boolean' ? product.is_in_stock : null,
		evidence: { extractor: 'woocommerce-store-api', locator },
	};
}

/** Enumerate a WooCommerce store's public catalog. Never throws. */
export async function enumerateWooCommerceCatalog( origin: string, fetchJson: CatalogFetchJson, options: { maxPages?: number; deadline?: number } = {} ): Promise< WooCommerceCatalogResult > {
	const maxPages = options.maxPages ?? WOOCOMMERCE_MAX_PAGES;
	const pageUrl = ( base: string, page: number ) => `${ base }${ base.includes( '?' ) ? '&' : '?' }per_page=${ WOOCOMMERCE_PAGE_LIMIT }&page=${ page }`;
	const omissions: CommerceOmission[] = [];
	const products: CommerceProduct[] = [];
	const seen = new Set< string >();
	let base = `${ origin }/wp-json${ ROUTE }`;
	let detected = false;
	let complete = false;
	let pagesRead = 0;
	for ( let page = 1; ; page++ ) {
		if ( page > maxPages ) {
			omissions.push( { reason: 'woocommerce_pagination_bounded', detail: `Stopped after ${ maxPages } pages of ${ WOOCOMMERCE_PAGE_LIMIT }; later products were not enumerated` } );
			break;
		}
		if ( options.deadline !== undefined && Date.now() >= options.deadline ) {
			omissions.push( { reason: 'woocommerce_pagination_deadline', detail: `Capture time budget spent before ${ pageUrl( base, page ) }` } );
			break;
		}
		let url = pageUrl( base, page );
		let body = await fetchJson( url );
		if ( ! detected && ! Array.isArray( body ) ) {
			base = `${ origin }/?rest_route=${ ROUTE }`;
			url = pageUrl( base, page );
			body = await fetchJson( url );
		}
		if ( ! Array.isArray( body ) ) {
			if ( detected ) omissions.push( { reason: 'woocommerce_page_failed', detail: `${ url } did not answer with a products array` } );
			break;
		}
		detected = true;
		pagesRead++;
		let fresh = 0;
		for ( const row of body ) {
			if ( ! isObject( row ) ) continue;
			const id = String( row.id ?? row.slug ?? '' );
			if ( ! id || seen.has( id ) ) continue;
			seen.add( id );
			fresh++;
			const record = wooCommerceCatalogProduct( row, origin, url );
			if ( record ) products.push( record );
			else omissions.push( { reason: 'product_unrepresentable', detail: `${ url }: product ${ id } without a name or slug` } );
		}
		if ( body.length < WOOCOMMERCE_PAGE_LIMIT ) { complete = true; break; }
		if ( ! fresh ) {
			omissions.push( { reason: 'woocommerce_pagination_stalled', detail: `${ url } added no new products` } );
			break;
		}
	}
	return { detected, complete: detected && complete, products: detected ? products : [], omissions: detected ? omissions : [], pagesRead };
}
