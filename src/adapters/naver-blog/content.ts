import { load } from 'cheerio';
import type { StructuredContentEntry, StructuredContentSource } from '../../platform/types.js';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';
import { naverBlogFeedUrl, naverFeedItemRoute } from './discover.js';
import { naverBlogRoute, naverBlogUrl } from './document.js';

const MONTHS = [ 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec' ];

/**
 * An RSS `pubDate` (`Thu, 17 Dec 2026 16:10:00 +0900`) as an ISO timestamp in
 * the same offset (`2026-12-17T16:10:00+09:00`), or '' when it does not parse.
 */
export function naverFeedDate( value: string ): string {
	const match = /^(?:\w{3},\s*)?(\d{1,2})\s+(\w{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-]\d{2})(\d{2})$/.exec( value.trim() );
	const month = match ? MONTHS.indexOf( match[ 2 ]! ) + 1 : 0;
	if ( ! match || ! month ) return '';
	const [ , day, , year, hour, minute, second, offsetHours, offsetMinutes ] = match;
	const iso = `${ year }-${ String( month ).padStart( 2, '0' ) }-${ day!.padStart( 2, '0' ) }T${ hour }:${ minute }:${ second }${ offsetHours }:${ offsetMinutes }`;
	return Number.isNaN( Date.parse( iso ) ) ? '' : iso;
}

/**
 * The feed's posts as entries: each one's public route, number (its slug),
 * title and publication time. The feed's description is a summary, not the
 * body, so entries carry no content.
 */
export function naverFeedEntries( xml: string, origin: string, blogId: string ): StructuredContentEntry[] {
	const $ = load( xml, { xml: true } );
	const entries = new Map< string, StructuredContentEntry >();
	$( 'rss > channel > item' ).each( ( _index, element ) => {
		const item = $( element );
		const route = naverFeedItemRoute( item, blogId );
		const published = naverFeedDate( item.children( 'pubDate' ).text() );
		if ( ! route?.logNo || ! published ) return;
		const permalink = naverBlogUrl( origin, route );
		if ( entries.has( permalink ) ) return;
		entries.set( permalink, {
			permalink, slug: route.logNo, kind: 'post', title: item.children( 'title' ).text().trim(),
			contentHtml: '', published, updated: published, author: '', terms: [],
		} );
	} );
	return [ ...entries.values() ];
}

/**
 * Naver Blog pages carry no machine-readable publication date (no `<time>`,
 * JSON-LD or `article:published_time`, and recent posts show a relative date),
 * so the feed is the only statement that a route is a post and when it was
 * published. Every document still uses ordinary acquisition.
 */
export const naverBlogStructuredContent: StructuredContentSource = {
	async enumerate( sourceUrl, { governors } ) {
		const url = new URL( sourceUrl );
		const route = naverBlogRoute( url.href );
		if ( ! route ) return { entries: [], diagnostics: [] };
		const feedUrl = naverBlogFeedUrl( route.blogId );
		try {
			const response = await safeFetch( feedUrl, { governors, timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024 } );
			if ( response.status >= 200 && response.status < 300 ) return { entries: naverFeedEntries( response.body.toString( 'utf8' ), url.origin, route.blogId ), diagnostics: [] };
			return { entries: [], diagnostics: [ { code: 'feed_fetch_failed', url: feedUrl, reason: `Naver Blog RSS feed answered ${ response.status }` } ] };
		} catch ( error ) {
			return { entries: [], diagnostics: [ { code: 'feed_fetch_failed', url: feedUrl, reason: error instanceof Error ? error.message : String( error ) } ] };
		}
	},
	bodyEquivalent: () => false,
	memberDocument: () => undefined,
	// Categories live at framed list URLs outside the blog's public routes.
	termArchiveUrl: ( _term, url ) => url,
	termName: () => undefined,
};
