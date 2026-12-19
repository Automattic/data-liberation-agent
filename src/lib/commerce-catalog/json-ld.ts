/**
 * Generic JSON-LD extractor: schema.org `Product`, `ProductGroup` (with
 * `hasVariant`) and their `Offer` / `AggregateOffer` offers, read from the
 * inert `application/ld+json` scripts of captured pages.
 *
 * Rules:
 * - Products are found anywhere in a script: top level, arrays, `@graph`, and
 *   nested values such as `ItemList.itemListElement[].item`.
 * - A `Product` reached through a `ProductGroup.hasVariant` is a variant of
 *   that group, never a product of its own.
 * - A product published with an off-origin `url` is someone else's product
 *   and is skipped; one without a `url` is the page's product.
 * - `price` is the lowest current offer price; a higher `ListPrice` /
 *   `StrikethroughPrice` price specification is the regular price and makes
 *   the product on sale. An `AggregateOffer` contributes its `lowPrice`.
 * - A plain `Product` with several distinct offers (different `sku` or `name`)
 *   lists them as variants.
 * - A product or variant name ending in a separator and the page's declared
 *   site name (Squarespace: `"Tote — Acme"`) drops that suffix.
 */
import * as cheerio from 'cheerio';
import { list, object, type JsonLdNode } from '../../adapters/product-jsonld.js';
import { declaredSiteName, withoutSiteName } from '../site-name.js';
import type { CommerceExtractor, CommerceProduct, CommerceVariant } from './types.js';
import { absoluteUrl, availability, currencyCode, decimalPrice, plainText, pricePair, productUrl, slugFromUrl, slugify, unique } from './normalize.js';

const MAX_SCRIPTS = 32;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_DEPTH = 12;
const LIST_PRICE = /(?:ListPrice|StrikethroughPrice|MSRP|SRP)$/i;

const types = ( node: JsonLdNode ): string[] => list( node[ '@type' ] ).filter( ( type ): type is string => typeof type === 'string' ).map( type => type.replace( /^https?:\/\/schema\.org\//, '' ) );

interface OfferFacts {
	price: string | null;
	listPrice: string | null;
	currency: string | null;
	sku: string | null;
	name: string | null;
	available: boolean | null;
}

function offerFacts( offer: JsonLdNode ): OfferFacts[] {
	if ( types( offer ).includes( 'AggregateOffer' ) ) {
		const nested = list( offer.offers ).filter( object ).flatMap( offerFacts );
		if ( nested.length ) return nested;
		return [ {
			price: decimalPrice( offer.lowPrice ) ?? decimalPrice( offer.price ),
			// `highPrice` is the dearest offer, not a list price.
			listPrice: null,
			currency: currencyCode( offer.priceCurrency ),
			sku: null, name: null,
			available: availability( offer.availability ),
		} ];
	}
	const specifications = list( offer.priceSpecification ).filter( object );
	const listSpec = specifications.find( spec => typeof spec.priceType === 'string' && LIST_PRICE.test( spec.priceType ) );
	const saleSpec = specifications.find( spec => ! ( typeof spec.priceType === 'string' && LIST_PRICE.test( spec.priceType ) ) && spec.price !== undefined );
	return [ {
		price: decimalPrice( offer.price ) ?? decimalPrice( saleSpec?.price ) ?? decimalPrice( offer.lowPrice ),
		listPrice: decimalPrice( listSpec?.price ),
		currency: currencyCode( offer.priceCurrency ) ?? currencyCode( listSpec?.priceCurrency ) ?? currencyCode( saleSpec?.priceCurrency ),
		sku: typeof offer.sku === 'string' && offer.sku.trim() ? offer.sku.trim() : null,
		name: typeof offer.name === 'string' && offer.name.trim() ? offer.name.trim() : null,
		available: availability( offer.availability ),
	} ];
}

function images( node: JsonLdNode, pageUrl: string ): string[] {
	return unique( list( node.image ).map( image => absoluteUrl( typeof image === 'string' ? image : object( image ) ? image.contentUrl ?? image.url : undefined, pageUrl ) ) );
}

function categories( node: JsonLdNode ): string[] {
	return unique( list( node.category ).map( category => typeof category === 'string' ? category.trim() : object( category ) && typeof category.name === 'string' ? category.name.trim() : null ) );
}

function cheapest( offers: OfferFacts[] ): OfferFacts | undefined {
	return offers.filter( offer => offer.price !== null ).sort( ( a, b ) => Number( a.price ) - Number( b.price ) )[ 0 ] ?? offers[ 0 ];
}

function variantOptions( node: JsonLdNode, variesBy: string[] ): Record< string, string > {
	const options: Record< string, string > = {};
	for ( const property of list( node.additionalProperty ).filter( object ) ) {
		if ( typeof property.name === 'string' && ( typeof property.value === 'string' || typeof property.value === 'number' ) ) options[ property.name ] = String( property.value );
	}
	for ( const term of variesBy ) {
		const key = term.replace( /^https?:\/\/schema\.org\//, '' );
		const value = node[ key ];
		const text = typeof value === 'string' || typeof value === 'number' ? String( value ) : object( value ) && typeof value.name === 'string' ? value.name : undefined;
		const label = key.charAt( 0 ).toUpperCase() + key.slice( 1 );
		if ( text !== undefined && ! ( label in options ) && ! ( key in options ) ) options[ label ] = text;
	}
	return options;
}

function variantRecord( node: JsonLdNode, variesBy: string[] ): CommerceVariant {
	const offer = cheapest( list( node.offers ).filter( object ).flatMap( offerFacts ) );
	return {
		name: typeof node.name === 'string' && node.name.trim() ? node.name.trim() : null,
		options: variantOptions( node, variesBy ),
		price: offer?.price ?? null,
		sku: typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : offer?.sku ?? null,
		available: offer?.available ?? null,
	};
}

function productRecord( node: JsonLdNode, pageUrl: string, locator: string, extractor: CommerceExtractor ): CommerceProduct | null {
	const name = typeof node.name === 'string' ? node.name.trim() : '';
	if ( ! name ) return null;
	const page = new URL( pageUrl );
	const declared = absoluteUrl( node.url, pageUrl ) ?? absoluteUrl( typeof node[ '@id' ] === 'string' && ! node[ '@id' ].startsWith( '#' ) ? node[ '@id' ] : undefined, pageUrl );
	if ( declared && new URL( declared ).origin !== page.origin ) return null;
	const sourceUrl = productUrl( declared ?? pageUrl );
	const isGroup = types( node ).includes( 'ProductGroup' );
	const variesBy = list( node.variesBy ).filter( ( term ): term is string => typeof term === 'string' );
	const variantNodes = list( node.hasVariant ).filter( object );
	const offers = list( node.offers ).filter( object ).flatMap( offerFacts );
	let variants: CommerceVariant[] = variantNodes.map( variant => variantRecord( variant, variesBy ) );
	if ( ! variants.length && ! isGroup ) {
		const distinct = new Set( offers.map( offer => `${ offer.sku ?? '' }|${ offer.name ?? '' }` ) );
		if ( offers.length > 1 && distinct.size === offers.length ) {
			variants = offers.map( offer => ( { name: offer.name ?? offer.sku, options: {}, price: offer.price, sku: offer.sku, available: offer.available } ) );
		}
	}
	const variantOffers = variantNodes.flatMap( variant => list( variant.offers ).filter( object ).flatMap( offerFacts ) );
	const best = cheapest( offers.length ? offers : variantOffers );
	const prices = pricePair( best?.price ?? null, best?.listPrice ?? null );
	const known = [ ...offers, ...variantOffers ].map( offer => offer.available ).filter( ( value ): value is boolean => value !== null );
	const ownSku = typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : null;
	return {
		source_url: sourceUrl,
		name,
		slug: slugFromUrl( sourceUrl ) && new URL( sourceUrl ).pathname !== '/' ? slugFromUrl( sourceUrl )! : slugify( name ),
		...prices,
		currency: best?.currency ?? [ ...offers, ...variantOffers ].map( offer => offer.currency ).find( Boolean ) ?? null,
		sku: ownSku ?? ( variants.length ? null : best?.sku ?? null ),
		images: unique( [ ...images( node, pageUrl ), ...variantNodes.flatMap( variant => images( variant, pageUrl ) ) ] ),
		categories: categories( node ),
		variants,
		description: plainText( node.description ),
		available: known.length ? known.some( Boolean ) : null,
		evidence: { extractor, locator },
	};
}

/** Every product a set of JSON-LD script texts publishes for `pageUrl`. */
export function productsFromJsonLdScripts( scripts: readonly string[], pageUrl: string ): CommerceProduct[] {
	const products: CommerceProduct[] = [];
	scripts.slice( 0, MAX_SCRIPTS ).forEach( ( source, index ) => {
		if ( Buffer.byteLength( source ) > MAX_SCRIPT_BYTES ) return;
		let data: unknown;
		try { data = JSON.parse( source ); } catch { return; }
		products.push( ...productsFromSchemaNodes( data, pageUrl, `${ pageUrl } script[type="application/ld+json"]:nth(${ index })`, 'json-ld' ) );
	} );
	return products;
}

/**
 * Every product in schema.org data shaped like JSON-LD (`@type` plus
 * properties). The microdata extractor reads its items into this shape so both
 * share one set of product, offer and variant rules.
 */
export function productsFromSchemaNodes( data: unknown, pageUrl: string, locator: string, extractor: CommerceExtractor ): CommerceProduct[] {
	const products: CommerceProduct[] = [];
	const visit = ( value: unknown, depth: number ): void => {
		if ( depth > MAX_DEPTH ) return;
		if ( Array.isArray( value ) ) { for ( const item of value ) visit( item, depth + 1 ); return; }
		if ( ! object( value ) ) return;
		const kinds = types( value );
		if ( kinds.includes( 'Product' ) || kinds.includes( 'ProductGroup' ) ) {
			const product = productRecord( value, pageUrl, locator, extractor );
			if ( product ) products.push( product );
			// Variants and offers belong to this product; nothing below is another product.
			return;
		}
		for ( const [ key, child ] of Object.entries( value ) ) if ( key !== '@context' ) visit( child, depth + 1 );
	};
	visit( data, 0 );
	return products;
}

/** Every product the JSON-LD scripts of one captured HTML document publish. */
export function productsFromJsonLd( html: string, pageUrl: string ): CommerceProduct[] {
	if ( ! html.includes( 'ld+json' ) ) return [];
	const $ = cheerio.load( html );
	const scripts = $( 'script[type]' ).toArray()
		.filter( script => ( $( script ).attr( 'type' ) ?? '' ).trim().toLowerCase() === 'application/ld+json' )
		.map( script => $( script ).text() );
	const siteName = declaredSiteName( html );
	return productsFromJsonLdScripts( scripts, pageUrl ).map( product => {
		const name = withoutSiteName( product.name, siteName );
		if ( name === product.name ) return product;
		return {
			...product,
			name,
			slug: product.slug === slugify( product.name ) ? slugify( name ) : product.slug,
			variants: product.variants.map( variant => ( { ...variant, name: variant.name && withoutSiteName( variant.name, siteName ) } ) ),
		};
	} );
}
