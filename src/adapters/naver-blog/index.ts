import type { PlatformAdapter } from '../../types.js';
import { getSourceResponse } from '../../lib/browser-kit/source-traffic.js';
import { BROWSER_USER_AGENT } from '../../lib/browser-kit/source-identity.js';
import { naverBlogStructuredContent } from './content.js';
import { detection } from './detection.js';
import { discoverNaverBlog } from './discover.js';
import { naverBlogFrameLinkRoute, naverBlogRoute, naverBlogTemplateIdentity, naverFramedDocument, naverMainFrameUrl } from './document.js';

/** Naver answers phones with a script redirect to its separate mobile app, for
 * the shell and the framed document alike; the desktop documents are the blog. */
async function desktopDocument( page: import('playwright').Page, url: string, timeout: number ): Promise< string | undefined > {
	const response = await getSourceResponse( page.context(), url, { timeout, maxRedirects: 0, headers: { 'user-agent': BROWSER_USER_AGENT } } );
	try { return response.ok() ? await response.text() : undefined; }
	finally { await response.dispose(); }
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
		// The public URL serves a frameset shell; its main frame is the page
		// visitors read. Serve that document under the public route, to every
		// capture identity.
		async loadDocument( page, url, timeout ) {
			const route = naverBlogRoute( url );
			if ( ! route ) return undefined;
			const deadline = Date.now() + timeout;
			const shell = await desktopDocument( page, url, timeout );
			const frame = shell && naverMainFrameUrl( shell, url, route.blogId );
			if ( ! frame ) return undefined;
			const framed = await desktopDocument( page, frame, Math.max( 1, deadline - Date.now() ) );
			return framed ? { html: naverFramedDocument( framed, frame, route.blogId ), headers: { 'content-type': 'text/html; charset=utf-8' } } : undefined;
		},
	},
};
