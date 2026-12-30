import * as cheerio from 'cheerio';
import type { PostCategory } from '../../platform/types.js';

const CATEGORY_PATH = /\/categories\/[^/]+\/?$/;

/**
 * A Wix post lists its categories below the body as a labelled `<ul>` whose links
 * all lead to category archives; the label is translated with the site. The blog's
 * own category menu sits in a `<nav>` or a dialog and also links the whole blog.
 * Each responsive copy of the post repeats the list.
 */
export function wixPostCategories( html: string, url: string ): PostCategory[] {
	if ( ! /\/post\/[^/]+\/?$/.test( new URL( url ).pathname ) || ! html.includes( '/categories/' ) ) return [];
	const $ = cheerio.load( html );
	const categories = new Map< string, PostCategory >();
	for ( const list of $( 'ul[aria-label]' ).toArray() ) {
		if ( $( list ).closest( 'nav, header, [role="dialog"], article article' ).length ) continue;
		const links = $( list ).find( 'a[href]' ).toArray().map( link => ( { name: $( link ).text().replace( /\s+/g, ' ' ).trim(), url: URL.parse( $( link ).attr( 'href' )!, url ) } ) );
		if ( ! links.length || links.some( link => ! link.name || link.url?.origin !== new URL( url ).origin || ! CATEGORY_PATH.test( link.url!.pathname ) ) ) continue;
		for ( const link of links ) if ( link.url && ! categories.has( link.url.pathname ) ) categories.set( link.url.pathname, { name: link.name, url: link.url.href } );
	}
	return [ ...categories.values() ];
}
