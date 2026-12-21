import { load } from 'cheerio';
import type { PlatformAdapter } from '../../types.js';
import { getSourceResponse } from '../../lib/browser-kit/source-traffic.js';
import { BROWSER_USER_AGENT } from '../../lib/browser-kit/source-identity.js';
import { naverBlogStructuredContent } from './content.js';
import { naverBlogCleanupRules } from './cleanup.js';
import { detection } from './detection.js';
import { discoverNaverBlog } from './discover.js';
import { naverBlogFrameLinkRoute, naverBlogRoute, naverBlogTemplateIdentity, naverFramedDocument, naverMainFrameUrl, type NaverBlogRoute } from './document.js';

/** Naver answers phones with a script redirect to its separate mobile app, for
 * the shell and the framed document alike; the desktop documents are the blog. */
async function desktopDocument( page: import('playwright').Page, url: string, timeout: number ): Promise< string | undefined > {
	const response = await getSourceResponse( page.context(), url, { timeout, maxRedirects: 0, headers: { 'user-agent': BROWSER_USER_AGENT } } );
	try { return response.ok() ? await response.text() : undefined; }
	finally { await response.dispose(); }
}

// Naver renders each request anew (a fresh page id, a timestamped script URL,
// reordered JSON), so two fetches of one view never match. Every identity is
// served the same desktop document; serve the same bytes too, or the desktop
// and phone captures read as different documents. The profiles of one route
// load together (often concurrently), so a load in flight is shared, and a
// document is reused only briefly: a later reload, such as a recovery, fetches
// it again.
const RECENT_DOCUMENTS = 16;
const RECENT_DOCUMENT_MS = 60_000;
const recentDocuments = new Map< string, { at: number; html: Promise< string | undefined > } >();

async function loadFramedDocument( page: import('playwright').Page, url: string, route: NaverBlogRoute, timeout: number ): Promise< string | undefined > {
	const deadline = Date.now() + timeout;
	const shell = await desktopDocument( page, url, timeout );
	const frame = shell && naverMainFrameUrl( shell, url, route.blogId );
	if ( ! frame ) return undefined;
	const framed = await desktopDocument( page, frame, Math.max( 1, deadline - Date.now() ) );
	return framed === undefined ? undefined : naverFramedDocument( framed, frame, route.blogId, route.logNo ? undefined : load( shell )( 'title' ).first().text() );
}

function framedDocument( page: import('playwright').Page, url: string, route: NaverBlogRoute, timeout: number ): Promise< string | undefined > {
	const recent = recentDocuments.get( url );
	// A shared load runs in the first caller's context; if it fails, load in this one.
	if ( recent && Date.now() - recent.at < RECENT_DOCUMENT_MS ) return recent.html.then( html => html ?? loadFramedDocument( page, url, route, timeout ), () => loadFramedDocument( page, url, route, timeout ) );
	const html = loadFramedDocument( page, url, route, timeout );
	const entry = { at: Date.now(), html };
	recentDocuments.delete( url );
	recentDocuments.set( url, entry );
	if ( recentDocuments.size > RECENT_DOCUMENTS ) recentDocuments.delete( recentDocuments.keys().next().value! );
	// A failed load is not reused.
	const forget = () => { if ( recentDocuments.get( url ) === entry ) recentDocuments.delete( url ); };
	html.then( document => { if ( document === undefined ) forget(); }, forget );
	return html;
}

export const naverBlogAdapter: PlatformAdapter = {
	id: 'naver-blog',
	detection,
	// Visitors share the framed view links too; capture starts from the public route.
	entry: {
		claims: url => /^blog\.naver\.com$/i.test( url.hostname ) && naverBlogFrameLinkRoute( url ) !== undefined,
		resolve: async url => naverBlogFrameLinkRoute( new URL( url ) ) ?? url,
	},
	// One blog is one site; the origin hosts every other Naver blog too.
	routeScope: sourceUrl => {
		const url = new URL( sourceUrl );
		const route = naverBlogRoute( url.href );
		// failure-class: operational — the Naver Blog host without a blog is not one site.
		if ( ! route ) throw new Error( 'Naver Blog capture needs one blog\'s address, such as https://blog.naver.com/<blog id>/' );
		return { origin: url.origin, pathPrefixes: [ `/${ route.blogId }` ], ignoredQueryParams: [ 'fromRss', 'trackingCode' ] };
	},
	discover: discoverNaverBlog,
	templateIdentity: naverBlogTemplateIdentity,
	// The feed declares which routes are posts and when each was published.
	structuredContent: naverBlogStructuredContent,
	liberation: {
		cleanupRules: naverBlogCleanupRules,
		// The public URL serves a frameset shell; its main frame is the page
		// visitors read. Serve that document under the public route, to every
		// capture identity.
		async loadDocument( page, url, timeout ) {
			const route = naverBlogRoute( url );
			const html = route && await framedDocument( page, url, route, timeout );
			return html ? { html, headers: { 'content-type': 'text/html; charset=utf-8' } } : undefined;
		},
	},
};
