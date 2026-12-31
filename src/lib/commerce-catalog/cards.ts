/**
 * Visible product-card extractor: products a captured listing page shows as
 * cards, for storefronts that publish neither JSON-LD nor a catalog endpoint.
 *
 * Rules (deliberately conservative; a missed card is better than a product
 * invented from a pricing table):
 * - A price is the smallest element whose whole text is one amount with a
 *   currency symbol or ISO code (`€ 15,00`, `$1,299.00`, `19.00 USD`).
 * - A card is the smallest ancestor (at most 8 levels up) of a price that holds
 *   an image, a title (an `h2`–`h6`, `[itemprop=name]` or title-classed
 *   element) and at most three prices, and that shows a commerce signal: an
 *   add-to-cart control, a product-path link, or `product` in its class,
 *   `data-testid` or `itemtype`.
 * - In a title-classed wrapper that opens with the product's link and holds
 *   separate text after it (a SKU line), the link's text is the title.
 * - Two prices: a struck-through (`s`, `del`) or compare/was/regular-classed one
 *   is the list price; otherwise the higher is the list price and the lower the
 *   sale price.
 * - The card's first same-origin, non-cart link is its URL and names its slug;
 *   an unlinked card keeps the listing URL and slugifies its title. A slash in
 *   the title that splits the URL stays part of the slug (see `productSlug`).
 * - `$` alone names no currency; symbols with one ISO code (€, £, R$, …) do.
 */
import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { CommerceProduct } from './types.js';
import { absoluteUrl, decimalPrice, pricePair, productSlug, productUrl, slugify, unique } from './normalize.js';

const MAX_HTML_BYTES = 8 * 1024 * 1024;
const MAX_CARDS = 500;
const MAX_LEVELS = 8;
const SYMBOLS: Array< [ RegExp, string | null ] > = [
	[ /R\$/, 'BRL' ], [ /US\$/, 'USD' ], [ /C\$|CA\$/, 'CAD' ], [ /A\$|AU\$/, 'AUD' ], [ /MX\$/, 'MXN' ], [ /NZ\$/, 'NZD' ],
	[ /€/, 'EUR' ], [ /£/, 'GBP' ], [ /¥|円/, 'JPY' ], [ /₹/, 'INR' ], [ /₩/, 'KRW' ], [ /zł/i, 'PLN' ], [ /₺/, 'TRY' ], [ /₽/, 'RUB' ], [ /\$/, null ],
];
const CODES = '(?:USD|EUR|GBP|MXN|BRL|CAD|AUD|NZD|JPY|INR|CHF|SEK|NOK|DKK|PLN|ARS|CLP|COP|PEN|ZAR)';
const AMOUNT = '\\d{1,3}(?:[.,\\s]\\d{3})*(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?';
const PRICE = new RegExp( `^(?:(?:[A-Z]{1,3})?[$€£¥₹₩₺₽]|${ CODES }|zł)\\s?(?:${ AMOUNT })$|^(?:${ AMOUNT })\\s?(?:[$€£¥₹₩₺₽]|${ CODES }|zł|円)$`, 'i' );
const CART = /add[\s_-]?to[\s_-]?(?:cart|bag|basket)|\bcart\b|carrito|panier|warenkorb|carrinho|comprar|buy[\s_-]?now/i;
const PRODUCT_PATH = /\/(?:products?|produtos?|productos?|produits?|item|items|shop|tienda|loja|p)\/[^/?#]+/i;
const LIST_HINT = /compare|was|regular|original|old|list|strike|before/i;
const SOLD_OUT = /sold[\s-]?out|out of stock|agotado|esgotado|[ée]puis[ée]|ausverkauft|no disponible|indispon[ií]vel/i;

const normal = ( value: string ) => value.replace( /[\s\u00a0]+/g, ' ' ).trim();

function currencyOf( text: string ): string | null {
	const code = new RegExp( CODES, 'i' ).exec( text );
	if ( code ) return code[ 0 ].toUpperCase();
	for ( const [ symbol, iso ] of SYMBOLS ) if ( symbol.test( text ) ) return iso;
	return null;
}

function locatorOf( $: cheerio.CheerioAPI, element: Element ): string {
	const testid = $( element ).attr( 'data-testid' );
	if ( testid ) return `[data-testid="${ testid }"]`;
	const id = $( element ).attr( 'id' );
	if ( id ) return `#${ id }`;
	const path: string[] = [];
	for ( let node: Element | null = element; node && node.type === 'tag' && node.name !== 'html'; node = node.parent as Element | null ) {
		const siblings = ( node.parent?.children ?? [] ).filter( ( child ): child is Element => child.type === 'tag' && ( child as Element ).name === node!.name );
		path.unshift( siblings.length > 1 ? `${ node.name }:nth-of-type(${ siblings.indexOf( node ) + 1 })` : node.name );
		if ( path.length >= 12 ) break;
	}
	return path.join( ' > ' );
}

/** Products shown as visible cards on one captured page. */
export function productsFromCards( html: string, pageUrl: string ): CommerceProduct[] {
	if ( Buffer.byteLength( html ) > MAX_HTML_BYTES ) return [];
	const $ = cheerio.load( html );
	$( 'script, style, noscript, template, svg, head' ).remove();
	const origin = new URL( pageUrl ).origin;
	const priceElements = $( 'body *' ).toArray().filter( ( element ): element is Element => {
		if ( element.type !== 'tag' ) return false;
		const text = normal( $( element ).text() );
		if ( text.length > 24 || ! PRICE.test( text ) ) return false;
		// The smallest element holding the whole amount.
		return ! $( element ).children().toArray().some( child => normal( $( child ).text() ) === text );
	} );
	const priceSet = new Set< AnyNode >( priceElements );
	const cards = new Map< Element, Element[] >();
	for ( const price of priceElements ) {
		let node: Element | null = price.parent as Element | null;
		for ( let level = 0; node && node.type === 'tag' && node.name !== 'body' && level < MAX_LEVELS; level++, node = node.parent as Element | null ) {
			const $node = $( node );
			if ( ! $node.find( 'img' ).length ) continue;
			if ( ! title( $, node, pageUrl ) ) continue;
			const prices = $node.find( '*' ).toArray().filter( element => priceSet.has( element ) ) as Element[];
			if ( prices.length > 3 ) break;
			if ( normal( $node.text() ).length > 600 ) break;
			if ( ! commerceSignal( $, node, origin ) ) continue;
			cards.set( node, prices );
			break;
		}
		if ( cards.size >= MAX_CARDS ) break;
	}
	// A card inside another card is the same product; keep the inner one.
	const kept = [ ...cards.keys() ].filter( card => ! [ ...cards.keys() ].some( other => other !== card && $( card ).find( other ).length > 0 ) );
	const products: CommerceProduct[] = [];
	for ( const card of kept ) {
		const name = title( $, card, pageUrl )!;
		const prices = cards.get( card )!;
		let current: string | null = null;
		let listed: string | null = null;
		const texts = prices.map( element => normal( $( element ).text() ) );
		if ( prices.length === 1 ) current = decimalPrice( texts[ 0 ] );
		else {
			const struck = prices.findIndex( element => $( element ).closest( 's, del, strike' ).length > 0 || LIST_HINT.test( `${ $( element ).attr( 'class' ) ?? '' } ${ $( element ).parent().attr( 'class' ) ?? '' }` ) );
			if ( struck >= 0 ) {
				listed = decimalPrice( texts[ struck ] );
				current = decimalPrice( texts.find( ( _, index ) => index !== struck ) );
			} else {
				const amounts = texts.map( decimalPrice ).filter( ( value ): value is string => value !== null ).sort( ( a, b ) => Number( a ) - Number( b ) );
				current = amounts[ 0 ] ?? null;
				listed = amounts[ amounts.length - 1 ] ?? null;
			}
		}
		const link = productLink( $, card, pageUrl );
		const image = $( card ).find( 'img' ).toArray().map( img => absoluteUrl( $( img ).attr( 'src' ) ?? $( img ).attr( 'data-src' ) ?? $( img ).attr( 'srcset' )?.split( /\s+/ )[ 0 ], pageUrl ) ).find( Boolean );
		const cardText = normal( $( card ).text() );
		const hasCart = $( card ).find( 'button, a, form, input[type=submit]' ).toArray().some( control => CART.test( `${ normal( $( control ).text() ) } ${ $( control ).attr( 'class' ) ?? '' } ${ $( control ).attr( 'data-testid' ) ?? '' } ${ $( control ).attr( 'action' ) ?? '' } ${ $( control ).attr( 'aria-label' ) ?? '' }` ) );
		products.push( {
			source_url: link ?? productUrl( pageUrl ),
			name,
			slug: ( link && productSlug( link, name ) ) || slugify( name ),
			...pricePair( current, listed ),
			currency: texts.map( currencyOf ).find( Boolean ) ?? null,
			sku: null,
			images: unique( [ image ] ),
			categories: [],
			variants: [],
			description: null,
			available: SOLD_OUT.test( cardText ) ? false : hasCart ? true : null,
			evidence: { extractor: 'cards', locator: `${ pageUrl } ${ locatorOf( $, card ) }` },
		} );
	}
	return products;
}

function title( $: cheerio.CheerioAPI, card: Element, pageUrl: string ): string | null {
	const candidates = $( card ).find( 'h2, h3, h4, h5, h6, [itemprop="name"], [class*="title" i], [class*="name" i]' ).toArray()
		.map( element => leadingProductLinkText( $, element, card, pageUrl ) ?? normal( $( element ).text() ) )
		.filter( text => text.length >= 2 && text.length <= 200 && ! PRICE.test( text ) );
	return candidates[ 0 ] ?? null;
}

/**
 * The name a title wrapper's product link states, when the wrapper also holds
 * separate text such as a SKU line; otherwise null and the wrapper's text
 * stands. The link must open the wrapper and be the card's product link: the
 * image links to the same URL, or the card links nowhere else. Loose text
 * beside the link, or a second link to the product, may continue the title.
 */
function leadingProductLinkText( $: cheerio.CheerioAPI, wrapper: Element, card: Element, pageUrl: string ): string | null {
	if ( /^h[1-6]$/.test( wrapper.name ) || $( wrapper ).is( '[itemprop="name"]' ) ) return null;
	const links = $( wrapper ).find( 'a[href]' ).toArray().filter( link => normal( $( link ).text() ) !== '' );
	const link = links[ 0 ];
	const url = link && detailUrl( $, link, pageUrl );
	if ( ! url || links.slice( 1 ).some( other => detailUrl( $, other, pageUrl ) === url ) ) return null;
	const cardLinks = $( card ).find( 'a[href]' ).toArray();
	const imageLinksToProduct = cardLinks.some( other => $( other ).find( 'img' ).length > 0 && detailUrl( $, other, pageUrl ) === url );
	if ( ! imageLinksToProduct && cardLinks.some( other => ! [ null, url ].includes( detailUrl( $, other, pageUrl ) ) ) ) return null;
	const inside = new Set< AnyNode >( [ link, ...$( link ).find( '*' ).toArray() ] );
	let opened = false;
	let separate = false;
	for ( const element of [ wrapper, ...$( wrapper ).find( '*' ).toArray() ] ) {
		if ( inside.has( element ) ) { opened = true; continue; }
		if ( ! element.children.some( child => child.type === 'text' && normal( child.data ) !== '' ) ) continue;
		if ( ! opened || $( element ).find( link ).length ) return null;
		separate = true;
	}
	return separate ? normal( $( link ).text() ) : null;
}

/** The page a card link opens; null for cart controls, fragments of the listing and other origins. */
function detailUrl( $: cheerio.CheerioAPI, link: Element, pageUrl: string ): string | null {
	const url = absoluteUrl( $( link ).attr( 'href' ), pageUrl );
	if ( ! url ) return null;
	const { origin, pathname } = new URL( url );
	const page = new URL( pageUrl );
	return origin !== page.origin || pathname === page.pathname || CART.test( pathname ) ? null : productUrl( url );
}

function commerceSignal( $: cheerio.CheerioAPI, card: Element, origin: string ): boolean {
	const own = `${ $( card ).attr( 'class' ) ?? '' } ${ $( card ).attr( 'data-testid' ) ?? '' } ${ $( card ).attr( 'itemtype' ) ?? '' }`;
	if ( /product/i.test( own ) ) return true;
	const controls = $( card ).find( 'button, a, form, input[type=submit]' ).toArray();
	if ( controls.some( control => CART.test( `${ normal( $( control ).text() ) } ${ $( control ).attr( 'class' ) ?? '' } ${ $( control ).attr( 'data-testid' ) ?? '' } ${ $( control ).attr( 'action' ) ?? '' } ${ $( control ).attr( 'aria-label' ) ?? '' }` ) ) ) return true;
	return [ card, ...$( card ).find( 'a[href]' ).toArray() ].some( anchor => {
		const href = $( anchor ).attr( 'href' );
		if ( ! href ) return false;
		try {
			const url = new URL( href, origin );
			return url.origin === origin && PRODUCT_PATH.test( url.pathname );
		} catch { return false; }
	} );
}

function productLink( $: cheerio.CheerioAPI, card: Element, pageUrl: string ): string | null {
	const anchors = [ ...$( card ).closest( 'a[href]' ).toArray(), ...$( card ).find( 'a[href]' ).toArray() ] as Element[];
	for ( const anchor of anchors ) {
		const url = detailUrl( $, anchor, pageUrl );
		if ( url ) return url;
	}
	return null;
}
