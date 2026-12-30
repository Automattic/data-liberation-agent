import { createHash } from 'node:crypto';
import type { CatalogBrand, CatalogCategory, StorePage, StructuredContentEntry, StructuredContentSource } from '../platform/types.js';
import { CONTENT_INDEX_SCHEMA } from './diagnostics/schemas.js';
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
	/** Entry facts without their bodies: each post's body ships in its own exported document. */
	posts: Array< Omit< StructuredContentEntry, 'contentHtml' | 'product' > & { path: string } >;
	terms: ContentIndexTerm[];
	redirects: Array< { from: string; to: string } >;
}

/** An entry's terms with the taxonomy each belongs to: its categories, when declared apart, and its tags. */
function entryTerms( entry: StructuredContentEntry ): Array< { name: string; taxonomy?: 'category' } > {
	return [ ...( entry.categories ?? [] ).map( name => ( { name, taxonomy: 'category' as const } ) ), ...entry.terms.map( name => ( { name } ) ) ];
}

/** Each term's archive in the collection of every entry carrying it; the inventory's term routes. */
export function structuredTermArchiveUrls( entries: StructuredContentEntry[], source: Pick< StructuredContentSource, 'termArchiveUrl' > ): string[] {
	return [ ...new Set( entries.flatMap( entry => entryTerms( entry ).map( term => termArchiveUrl( source, entry, term ) ) ) ) ];
}

function termArchiveUrl( source: Pick< StructuredContentSource, 'termArchiveUrl' >, entry: StructuredContentEntry, term: { name: string; taxonomy?: 'category' } ): string {
	// Entries that list no categories leave the platform to tell the kind.
	return entry.categories ? source.termArchiveUrl( term.name, entry.permalink, term.taxonomy ?? 'tag' ) : source.termArchiveUrl( term.name, entry.permalink );
}

/**
 * Portable semantic index of a platform's structured content (`website/content-index.json`).
 * Paths come from the exporter's allocated routes; a term without a captured
 * archive gets a deterministic generated path and is marked `generated`.
 */
export function structuredContentIndex( entries: StructuredContentEntry[], routes: Array< { url: string; path: string } >, source: Pick< StructuredContentSource, 'termArchiveUrl' | 'termName' | 'termTaxonomy' | 'storePages' >, sourceUrl: string, mediaPaths: ReadonlyMap<string, string> = new Map(), diagnostic: (url: string, reason: string) => void = () => {}, categories: CatalogCategory[] = [], brands: CatalogBrand[] = [], entrypointHtml = '', catalogImagesOmitted?: ReadonlySet< string > ): ContentIndex {
	const paths = new Map( routes.map( route => [ route.url, `/${ route.path.replace( /^website\//, '' ) }` ] ) );
	// A term's archive belongs to the collection of the entries carrying it.
	// A category and a tag of one name are two terms.
	const key = ( term: { name: string; taxonomy?: 'category' } ) => `${ term.taxonomy ?? 'tag' }:${ term.name }`;
	const archiveUrl = ( term: { name: string; taxonomy?: 'category' } ) => {
		const entry = entries.find( entry => entryTerms( entry ).some( other => key( other ) === key( term ) ) );
		return entry ? termArchiveUrl( source, entry, term ) : source.termArchiveUrl( term.name, sourceUrl, term.taxonomy );
	};
	const capturedTerms = new Map< string, ContentIndexTerm >();
	for ( const route of routes ) {
		const name = source.termName( route.url );
		if ( name === undefined ) continue;
		const term = { name, ...( source.termTaxonomy?.( route.url ) ? { taxonomy: 'category' as const } : {} ) };
		if ( ! capturedTerms.has( key( term ) ) || route.url === archiveUrl( term ) ) {
			capturedTerms.set( key( term ), { ...term, kind: 'term-archive', sourceUrl: route.url, path: paths.get( route.url )! } );
		}
	}
	const terms = [ ...capturedTerms.values() ];
	for ( const term of new Map( entries.flatMap( entryTerms ).map( term => [ key( term ), term ] ) ).values() ) {
		if ( capturedTerms.has( key( term ) ) ) continue;
		// A tag's generated path stays the hash of its name.
		const hash = createHash( 'sha256' ).update( term.taxonomy ? key( term ) : term.name ).digest( 'hex' );
		terms.push( { ...term, kind: 'term-archive', sourceUrl: archiveUrl( term ), path: `/terms/${ hash }.html`, generated: true } );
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
			if (!path) {
				diagnostic( image.src, catalogImagesOmitted?.has( image.src )
					? 'Catalog image was not acquired because the portable media budget was reached'
					: 'Catalog image could not be materialized within portable limits' );
				return [];
			}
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
