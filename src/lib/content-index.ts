import { createHash } from 'node:crypto';
import type { CatalogBrand, CatalogCategory, PostCategory, StorePage, StructuredContentEntry, StructuredContentSource } from '../platform/types.js';
import { CONTENT_INDEX_SCHEMA } from './diagnostics/schemas.js';
import { documentRequestUrl } from './url/route-key.js';
import { declaredPostalAddress, type PostalAddress } from './site-name.js';

export interface ContentIndexTerm {
	name: string;
	kind: 'term-archive';
	/** Absent for a tag. */
	taxonomy?: 'category';
	sourceUrl: string;
	path: string;
	/** The exporter wrote this archive for a term the source never rendered. */
	generated?: true;
}

export interface ContentIndex {
	schema: typeof CONTENT_INDEX_SCHEMA;
	/** generic/products/v1 catalog rows, including products without captured pages. */
	products?: import('./product-row.js').ProductRow[];
	/** Each catalog category's trail and source route, so routes without captured pages still reach the category. */
	product_categories?: CatalogCategory[];
	/** Each catalog brand's name and source route, so links to brand listings reach the brand. */
	product_brands?: CatalogBrand[];
	/** Platform routes of the store's cart and account pages, so links to them reach the destination store's pages. */
	store_pages?: StorePage[];
	/** The postal address the store's entrypoint declares for its organization. */
	store_address?: PostalAddress;
	/** Entry facts without their bodies: each post's body ships in its own exported document.
	 * A post known only from its captured page declares its categories; every other fact stays the page's own. */
	posts: Array< Pick< StructuredContentEntry, 'permalink' | 'kind' > & Partial< Omit< StructuredContentEntry, 'contentHtml' | 'product' > > & { path: string; categories?: string[] } >;
	terms: ContentIndexTerm[];
	redirects: Array< { from: string; to: string } >;
}

/** A captured post page and the categories it states. `title` names it in a generated archive. */
export interface CategorizedPost {
	url: string;
	title: string;
	categories: PostCategory[];
}

/** Each term's archive in the collection of every entry carrying it; the inventory's term routes. */
export function structuredTermArchiveUrls( entries: StructuredContentEntry[], source: Pick< StructuredContentSource, 'termArchiveUrl' > ): string[] {
	return [ ...new Set( entries.flatMap( entry => entry.terms.map( term => source.termArchiveUrl( term, entry.permalink ) ) ) ) ];
}

/**
 * Portable semantic index of a platform's structured content (`website/content-index.json`).
 * Paths come from the exporter's allocated routes; a term without a captured
 * archive gets a deterministic generated path and is marked `generated`.
 */
export function structuredContentIndex( entries: StructuredContentEntry[], routes: Array< { url: string; path: string } >, source: Pick< StructuredContentSource, 'termArchiveUrl' | 'termName' | 'storePages' >, sourceUrl: string, mediaPaths: ReadonlyMap<string, string> = new Map(), diagnostic: (url: string, reason: string) => void = () => {}, categories: CatalogCategory[] = [], brands: CatalogBrand[] = [], entrypointHtml = '' ): ContentIndex {
	const paths = new Map( routes.map( route => [ route.url, `/${ route.path.replace( /^website\//, '' ) }` ] ) );
	// A term's archive belongs to the collection of the entries carrying it.
	const archiveUrl = ( name: string ) => source.termArchiveUrl( name, entries.find( entry => entry.terms.includes( name ) )?.permalink ?? sourceUrl );
	const capturedTerms = new Map< string, ContentIndexTerm >();
	for ( const route of routes ) {
		const name = source.termName( route.url );
		if ( name === undefined ) continue;
		if ( ! capturedTerms.has( name ) || route.url === archiveUrl( name ) ) {
			capturedTerms.set( name, { name, kind: 'term-archive', sourceUrl: route.url, path: paths.get( route.url )! } );
		}
	}
	const terms = [ ...capturedTerms.values() ];
	for ( const name of new Set( entries.flatMap( entry => entry.terms ) ) ) {
		if ( terms.some( term => term.name === name ) ) continue;
		terms.push( { name, kind: 'term-archive', sourceUrl: archiveUrl( name ), path: `/terms/${ createHash( 'sha256' ).update( name ).digest( 'hex' ) }.html`, generated: true } );
	}
	const posts = entries.filter( entry => paths.has( entry.permalink ) ).map( ( { contentHtml: _body, product: _product, ...entry } ) => ( { ...entry, path: paths.get( entry.permalink )! } ) );
	const products = entries.flatMap(entry => {
		if (!entry.product) return [];
		const { images, source_path: _path, ...row } = entry.product;
		// Distinct source URLs (a gallery link and the JSON-LD image) can
		// materialize as one file; the row lists each file once.
		const seen = new Set<string>();
		const localized = images?.flatMap(image => {
			const path = mediaPaths.get(image.src);
			if (!path) { diagnostic(image.src, 'Catalog image could not be materialized within portable limits'); return []; }
			const src = path.replace(/^\/?website\//, '').replace(/^\//, '');
			if (seen.has(src)) return [];
			seen.add(src);
			return [{ ...image, src }];
		});
		// The permalink is the product's canonical source route whether or not its page was captured,
		// so links to uncaptured products still resolve to the seeded product.
		return [{ ...row, ...(localized?.length ? { images: localized } : {}), source_route: new URL(entry.permalink).pathname, ...(paths.has(entry.permalink) ? { source_path: paths.get(entry.permalink)! } : {}) }];
	});
	const storeAddress = products.length ? declaredPostalAddress( entrypointHtml ) : undefined;
	return {
		schema: CONTENT_INDEX_SCHEMA,
		...(products.length ? { products } : {}),
		...(products.length && categories.length ? { product_categories: categories } : {}),
		...(products.length && brands.length ? { product_brands: brands } : {}),
		...(products.length && source.storePages?.length ? { store_pages: source.storePages } : {}),
		...(storeAddress ? { store_address: storeAddress } : {}),
		posts,
		terms,
		redirects: [ ...posts.map( post => ( { from: post.permalink, to: post.path } ) ), ...terms.map( term => ( { from: term.sourceUrl, to: term.path } ) ) ],
	};
}

/**
 * Adds the categories captured post pages state to an index, or starts one for a
 * platform without structured content. As with tags, a category whose archive was
 * not captured gets a deterministic generated path.
 */
export function withPostCategories( index: ContentIndex | undefined, posts: readonly CategorizedPost[], routes: ReadonlyArray< { url: string; path: string } > ): ContentIndex | undefined {
	const paths = new Map( routes.map( route => [ documentRequestUrl( route.url ), `/${ route.path.replace( /^website\//, '' ) }` ] ) );
	const categorized = posts.filter( post => post.categories.length && paths.has( documentRequestUrl( post.url ) ) );
	if ( ! categorized.length ) return index;
	const result: ContentIndex = index ? { ...index, posts: [ ...index.posts ], terms: [ ...index.terms ], redirects: [ ...index.redirects ] } : { schema: CONTENT_INDEX_SCHEMA, posts: [], terms: [], redirects: [] };
	const terms = new Map< string, ContentIndexTerm >();
	for ( const post of categorized ) {
		const categories = new Set< string >();
		for ( const { name, url } of post.categories ) {
			const key = documentRequestUrl( url );
			let term = terms.get( key );
			if ( ! term ) {
				const captured = paths.get( key );
				term = { name, kind: 'term-archive', taxonomy: 'category', sourceUrl: url, path: captured ?? `/terms/${ createHash( 'sha256' ).update( `category:${ key }` ).digest( 'hex' ) }.html`, ...( captured ? {} : { generated: true as const } ) };
				terms.set( key, term );
				result.terms.push( term );
				result.redirects.push( { from: term.sourceUrl, to: term.path } );
			}
			categories.add( term.name );
		}
		const known = result.posts.findIndex( entry => documentRequestUrl( entry.permalink ) === documentRequestUrl( post.url ) );
		if ( known >= 0 ) {
			result.posts[ known ] = { ...result.posts[ known ]!, categories: [ ...categories ] };
			continue;
		}
		const path = paths.get( documentRequestUrl( post.url ) )!;
		result.posts.push( { permalink: post.url, kind: 'post', categories: [ ...categories ], path } );
		result.redirects.push( { from: post.url, to: path } );
	}
	return result;
}
