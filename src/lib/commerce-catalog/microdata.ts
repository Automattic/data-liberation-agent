/**
 * Generic microdata extractor: schema.org `Product` items published with
 * `itemscope` / `itemtype` / `itemprop` in captured pages.
 *
 * Rules:
 * - Each top-level item (an `itemscope` that is not itself a property value)
 *   is read into the JSON-LD node shape (`@type` from `itemtype`, one key per
 *   `itemprop`) and handed to the JSON-LD product rules, so offers, sale
 *   prices, `AggregateOffer` and `ProductGroup` variants mean the same thing
 *   in both syntaxes.
 * - An item owns the `itemprop` elements below it up to the next nested
 *   `itemscope`; that nested item is the property's value and owns its own.
 *   `itemref` is not followed.
 * - A property value follows the HTML microdata rules (`meta[content]`,
 *   `link`/`a[href]`, `img[src]`, `time[datetime]`, `data`/`meter[value]`,
 *   otherwise text), except that a `content` attribute on any element wins:
 *   storefront themes write `<span itemprop="price" content="19.00">$19</span>`.
 * - Bounded: at most 200 top-level items and 12 levels of nesting per page.
 */
import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { JsonLdNode } from '../../adapters/product-jsonld.js';
import { productsFromSchemaNodes } from './json-ld.js';
import type { CommerceProduct } from './types.js';

const MAX_ITEMS = 200;
const MAX_DEPTH = 12;
const URL_PROPERTY: Record< string, string > = {
	a: 'href', area: 'href', link: 'href',
	img: 'src', audio: 'src', embed: 'src', iframe: 'src', source: 'src', track: 'src', video: 'src',
	object: 'data',
};

const isElement = ( node: AnyNode ): node is Element => node.type === 'tag' || node.type === 'script' || node.type === 'style';

function propertyValue( $: cheerio.CheerioAPI, element: Element, depth: number ): unknown {
	if ( element.attribs.itemscope !== undefined ) return depth >= MAX_DEPTH ? undefined : item( $, element, depth + 1 );
	if ( element.attribs.content !== undefined ) return element.attribs.content;
	const tag = element.tagName.toLowerCase();
	const urlAttribute = URL_PROPERTY[ tag ];
	if ( urlAttribute ) return element.attribs[ urlAttribute ];
	if ( tag === 'time' && element.attribs.datetime !== undefined ) return element.attribs.datetime;
	if ( ( tag === 'data' || tag === 'meter' ) && element.attribs.value !== undefined ) return element.attribs.value;
	return $( element ).text().replace( /\s+/g, ' ' ).trim();
}

function item( $: cheerio.CheerioAPI, scope: Element, depth: number ): JsonLdNode {
	const node: JsonLdNode = {};
	const type = ( scope.attribs.itemtype ?? '' ).trim().split( /\s+/ ).filter( Boolean );
	if ( type.length ) node[ '@type' ] = type.length === 1 ? type[ 0 ] : type;
	const add = ( name: string, value: unknown ) => {
		if ( value === undefined || value === '' ) return;
		const existing = node[ name ];
		node[ name ] = existing === undefined ? value : Array.isArray( existing ) ? [ ...existing, value ] : [ existing, value ];
	};
	const walk = ( parent: Element ) => {
		for ( const child of parent.children ) {
			if ( ! isElement( child ) ) continue;
			const names = ( child.attribs.itemprop ?? '' ).trim().split( /\s+/ ).filter( Boolean );
			if ( names.length ) {
				const value = propertyValue( $, child, depth );
				for ( const name of names ) add( name, value );
			}
			// A nested item owns everything below it.
			if ( child.attribs.itemscope === undefined ) walk( child );
		}
	};
	walk( scope );
	return node;
}

/** Every product the microdata items of one captured HTML document publish. */
export function productsFromMicrodata( html: string, pageUrl: string ): CommerceProduct[] {
	if ( ! /\bitemscope\b/i.test( html ) || ! /schema\.org\/Product/i.test( html ) ) return [];
	const $ = cheerio.load( html );
	const products: CommerceProduct[] = [];
	$( '[itemscope]' ).toArray()
		.filter( ( scope ): scope is Element => isElement( scope ) && scope.attribs.itemprop === undefined )
		.slice( 0, MAX_ITEMS )
		.forEach( ( scope, index ) => {
			const id = scope.attribs.id ? `#${ scope.attribs.id }` : `[itemscope]:not([itemprop]):nth(${ index })`;
			products.push( ...productsFromSchemaNodes( item( $, scope, 0 ), pageUrl, `${ pageUrl } ${ id }`, 'microdata' ) );
		} );
	return products;
}
