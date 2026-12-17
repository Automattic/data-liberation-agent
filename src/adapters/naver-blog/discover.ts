import { load, type Cheerio } from 'cheerio';
import type { Element } from 'domhandler';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';
import type { DefaultInventory } from '../default/types.js';
import { naverBlogRoute, naverBlogTitle, naverBlogUrl, type NaverBlogRoute } from './document.js';

/** Naver's public RSS feed of one blog: its name, profile description and recent posts. */
export function naverBlogFeedUrl( blogId: string ): string {
	return `https://rss.blog.naver.com/${ encodeURIComponent( blogId ) }.xml`;
}

export interface NaverBlogFeed {
	title: string;
	description: string;
	language?: string;
	posts: string[];
}

/** A feed item's post on this blog, from its guid or else its link. */
export function naverFeedItemRoute( item: Cheerio< Element >, blogId: string ): NaverBlogRoute | undefined {
	return [ item.children( 'guid' ).text(), item.children( 'link' ).text() ]
		.map( candidate => naverBlogRoute( candidate.trim() ) )
		.find( route => route?.blogId === blogId && route.logNo !== undefined );
}

/** Read the feed; post links become the blog's public post routes on `origin`. */
export function parseNaverBlogFeed( xml: string, origin: string, blogId: string ): NaverBlogFeed {
	const $ = load( xml, { xml: true } );
	const channel = $( 'rss > channel' ).first();
	const posts: string[] = [];
	const seen = new Set< string >();
	channel.children( 'item' ).each( ( _index, element ) => {
		const route = naverFeedItemRoute( $( element ), blogId );
		if ( ! route ) return;
		const url = naverBlogUrl( origin, route );
		if ( ! seen.has( url ) ) {
			seen.add( url );
			posts.push( url );
		}
	} );
	return {
		title: naverBlogTitle( channel.children( 'title' ).first().text() ),
		description: channel.children( 'description' ).first().text().trim(),
		language: channel.children( 'language' ).first().text().trim() || undefined,
		posts,
	};
}

async function fetchFeed( blogId: string ): Promise< string | undefined > {
	try {
		const response = await safeFetch( naverBlogFeedUrl( blogId ), { timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024 } );
		return response.status >= 200 && response.status < 300 ? response.body.toString( 'utf8' ) : undefined;
	} catch {
		return undefined;
	}
}

/** The blog home and posts: the entry post first, then the feed's, without repeats. */
export function naverBlogRoutes( origin: string, entry: NaverBlogRoute, feedPosts: readonly string[] ): { home: string; posts: string[] } {
	// One spelling of the home: the one rewritten list links use.
	const home = naverBlogUrl( origin, { blogId: entry.blogId } );
	return { home, posts: [ ...new Set( [ ...( entry.logNo ? [ naverBlogUrl( origin, entry ) ] : [] ), ...feedPosts ] ) ] };
}

/**
 * Naver Blog has no sitemap, and every public URL is a frameset shell whose
 * links live in the framed document. The blog's RSS feed names the blog and
 * lists its recent posts; capture follows in-scope links from there.
 */
export async function discoverNaverBlog( url: string, _opts: Record< string, unknown > ): Promise< DefaultInventory > {
	const entry = new URL( url.includes( '://' ) ? url : `https://${ url }` );
	const route = naverBlogRoute( entry.href );
	// failure-class: operational — routeScope rejects a URL without a blog id first.
	if ( ! route ) throw new Error( 'Naver Blog discovery requires a blog URL' );
	const xml = await fetchFeed( route.blogId );
	const feed = xml ? parseNaverBlogFeed( xml, entry.origin, route.blogId ) : undefined;
	const { home, posts } = naverBlogRoutes( entry.origin, route, feed?.posts ?? [] );
	return {
		siteUrl: home,
		discoveredAt: new Date().toISOString(),
		siteMeta: { title: feed?.title || route.blogId, tagline: feed?.description ?? '', language: feed?.language ?? 'ko' },
		navigation: [],
		counts: { homepage: 1, ...( posts.length ? { post: posts.length } : {} ) },
		urls: [ { url: home, type: 'homepage' }, ...posts.map( post => ( { url: post, type: 'post' } ) ) ],
		...( xml ? {} : { diagnostics: [ { code: 'feed_fetch_failed', url: naverBlogFeedUrl( route.blogId ), reason: 'Naver Blog RSS feed was unavailable; only the entry route is known' } ] } ),
	};
}
