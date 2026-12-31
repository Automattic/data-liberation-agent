import { load } from 'cheerio';
import type { Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { detectFromDocument } from '../../lib/detect-platform/detect-platform.js';
import { BROWSER_USER_AGENT } from '../../lib/browser-kit/source-identity.js';
import { findAdapter } from '../index.js';
import { naverBlogAdapter } from './index.js';
import { naverBlogRoutes, parseNaverBlogFeed } from './discover.js';
import { naverBlogRoute, naverFramedDocument } from './document.js';
import { naverFeedDate } from './content.js';
import { structuredContentIndex } from '../../lib/content-index.js';
import { SourceRequestGovernors } from '../../lib/source-request-governor.js';
import * as fetching from '../../lib/media-fetch/safe-fetch.js';

const shell = ( frame: string ) => `<!DOCTYPE html><html lang="ko"><head><title>샘플 블로그 Sample : 네이버 블로그</title></head>
<body><iframe id="mainFrame" name="mainFrame" src="${ frame }" scrolling="auto"></iframe></body></html>`;
const homeShell = shell( '/PostList.naver?blogId=sampleblog&widgetTypeCall=true&parentCategoryNo=3&noTrackingCode=true&directAccess=true' );
const postShell = shell( '/PostView.naver?blogId=sampleblog&logNo=220000000001&redirect=Dlog&widgetTypeCall=true&noTrackingCode=true&directAccess=false' );
// Naver answers a phone with a script redirect instead of the frameset.
const phoneShell = `<script>top.location.replace('https:\\/\\/m.blog.naver.com\\/sampleblog');</script>`;
const postList = `<!DOCTYPE html><html><head><title>전체글, 샘플 블로그 Sample : 네이버 블로그</title></head><body>
<h1><a id="blog-title-anchor" href="https://blog.naver.com/PostList.naver?blogId=sampleblog&parentCategoryNo=3">샘플 블로그 Sample</a></h1>
<a class="post" href="/PostView.naver?blogId=sampleblog&logNo=220000000001&categoryNo=4&parentCategoryNo=-1&viewDate=&currentPage=&postListTopCurrentPage=">첫 글 First post</a>
<a class="category" href="https://blog.naver.com/PostList.naver?blogId=sampleblog&categoryNo=4&skinType=&skinId=&from=menu">책 Books</a>
<a class="page" href="/PostList.naver?blogId=sampleblog&currentPage=2">2</a>
<a class="other" href="/PostView.naver?blogId=otherblog&logNo=220000000009">Other blog</a>
<div id="postListBody"><p>목록 본문 List body</p></div></body></html>`;
const postView = `<!DOCTYPE html><html><head><title>첫 글 First post : 네이버 블로그</title></head><body>
<div class="se-main-container"><p>본문 Post body text.</p></div></body></html>`;

function fakePage( documents: Record< string, string | ( () => string ) > ) {
	const requests: Array< { url: string; userAgent?: string } > = [];
	const context = { request: { get: async ( url: string, options: { headers?: Record< string, string > } ) => {
		const userAgent = options.headers?.[ 'user-agent' ];
		requests.push( { url, userAgent } );
		const document = documents[ url ];
		const body = userAgent === BROWSER_USER_AGENT ? typeof document === 'function' ? document() : document : phoneShell;
		return {
			url: () => url, serverAddr: async () => ({ ipAddress: '8.8.8.8', port: 443 }),
			ok: () => body !== undefined, status: () => body === undefined ? 404 : 200,
			headers: () => ( { 'content-type': 'text/html;charset=UTF-8' } ), headersArray: () => [],
			text: async () => body ?? '', body: async () => Buffer.from( body ?? '' ), dispose: async () => {},
		};
	} } };
	return { page: { context: () => context } as unknown as Page, requests };
}

describe( 'Naver Blog adapter', () => {
	it( 'detects a blog frameset and scopes capture to one blog', async () => {
		expect( findAdapter( 'naver-blog' ) ).toBe( naverBlogAdapter );
		expect( detectFromDocument( 'https://blog.naver.com/sampleblog/', new Headers(), homeShell ) ).toMatchObject( { platform: 'naver-blog', confidence: 'high' } );
		expect( detectFromDocument( 'https://blog.naver.com.evil.test/sampleblog/', new Headers(), '' ).platform ).not.toBe( 'naver-blog' );
		expect( naverBlogAdapter.routeScope!( 'https://blog.naver.com/sampleblog/220000000001' ) ).toEqual( {
			origin: 'https://blog.naver.com', pathPrefixes: [ '/sampleblog' ], ignoredQueryParams: [ 'fromRss', 'trackingCode' ],
		} );
		const entry = naverBlogAdapter.entry!;
		expect( entry.claims( new URL( 'https://blog.naver.com/sampleblog/' ) ) ).toBe( false );
		expect( entry.claims( new URL( 'https://blog.naver.com/PostView.naver?blogId=sampleblog&logNo=220000000001' ) ) ).toBe( true );
		await expect( entry.resolve( 'https://blog.naver.com/PostView.naver?blogId=sampleblog&logNo=220000000001&redirect=Dlog' ) ).resolves.toBe( 'https://blog.naver.com/sampleblog/220000000001' );
		await expect( entry.resolve( 'https://blog.naver.com/PostList.naver?blogId=sampleblog&categoryNo=4' ) ).resolves.toBe( 'https://blog.naver.com/sampleblog/' );
		expect( () => naverBlogAdapter.routeScope!( 'https://blog.naver.com/' ) ).toThrow( /one blog's address/ );
		expect( naverBlogRoute( 'https://blog.naver.com/sampleblog' ) ).toEqual( { blogId: 'sampleblog' } );
		expect( naverBlogRoute( 'https://blog.naver.com/PostView.naver?blogId=sampleblog&logNo=1' ) ).toBeUndefined();
		expect( naverBlogRoute( 'https://blog.naver.com/sampleblog/not-a-post' ) ).toBeUndefined();
	} );

	it( 'groups the home and posts by the document their main frame loads', () => {
		const identity = naverBlogAdapter.templateIdentity!;
		expect( identity( homeShell, 'https://blog.naver.com/sampleblog/' ) ).toBe( 'naver-blog:PostList.naver' );
		expect( identity( postShell, 'https://blog.naver.com/sampleblog/220000000001' ) ).toBe( 'naver-blog:PostView.naver' );
		expect( identity( shell( '/PostView.naver?blogId=otherblog&logNo=1' ), 'https://blog.naver.com/sampleblog/1' ) ).toBeUndefined();
	} );

	it( 'serves the framed list and post view under their public routes, for every identity', async () => {
		const { page, requests } = fakePage( {
			'https://blog.naver.com/sampleblog/': homeShell,
			'https://blog.naver.com/PostList.naver?blogId=sampleblog&widgetTypeCall=true&parentCategoryNo=3&noTrackingCode=true&directAccess=true': postList,
			'https://blog.naver.com/sampleblog/220000000001': postShell,
			'https://blog.naver.com/PostView.naver?blogId=sampleblog&logNo=220000000001&redirect=Dlog&widgetTypeCall=true&noTrackingCode=true&directAccess=false': postView,
		} );
		const loadDocument = naverBlogAdapter.liberation!.loadDocument!;
		const home = await loadDocument( page, 'https://blog.naver.com/sampleblog/', 30_000 );
		const $home = load( home!.html );
		expect( $home( '#postListBody' ).text() ).toBe( '목록 본문 List body' );
		expect( $home( 'iframe#mainFrame' ).length ).toBe( 0 );
		// The list's title leads with its category; the home is named after the blog.
		expect( $home( 'title' ).text() ).toBe( '샘플 블로그 Sample' );
		expect( $home( 'base' ).attr( 'href' ) ).toMatch( /^https:\/\/blog\.naver\.com\/PostList\.naver\?blogId=sampleblog&/ );
		expect( $home( '#blog-title-anchor' ).attr( 'href' ) ).toBe( 'https://blog.naver.com/sampleblog/' );
		expect( $home( 'a.post' ).attr( 'href' ) ).toBe( 'https://blog.naver.com/sampleblog/220000000001' );
		// Categories, later list pages and other blogs have no public route of this blog.
		expect( $home( 'a.category' ).attr( 'href' ) ).toBe( 'https://blog.naver.com/PostList.naver?blogId=sampleblog&categoryNo=4&skinType=&skinId=&from=menu' );
		expect( $home( 'a.page' ).attr( 'href' ) ).toBe( '/PostList.naver?blogId=sampleblog&currentPage=2' );
		expect( $home( 'a.other' ).attr( 'href' ) ).toBe( '/PostView.naver?blogId=otherblog&logNo=220000000009' );

		const post = await loadDocument( page, 'https://blog.naver.com/sampleblog/220000000001', 30_000 );
		expect( load( post!.html )( '.se-main-container' ).text() ).toBe( '본문 Post body text.' );
		expect( load( post!.html )( 'title' ).text() ).toBe( '첫 글 First post' );
		expect( requests.every( request => request.userAgent === BROWSER_USER_AGENT ) ).toBe( true );

		expect( await loadDocument( page, 'https://blog.naver.com/sampleblog/not-a-post', 30_000 ) ).toBeUndefined();
		expect( await loadDocument( page, 'https://blog.naver.com/otherblog/', 30_000 ) ).toBeUndefined();
	} );

	it( 'serves one route the same bytes on every load, though Naver renders each request anew', async () => {
		let render = 0;
		const frame = '/PostView.naver?blogId=stableblog&logNo=220000000001';
		const { page, requests } = fakePage( {
			'https://blog.naver.com/stableblog/220000000001': shell( frame ),
			[ `https://blog.naver.com${ frame }` ]: () => postView.replace( '</body>', `<script>var pageId = "${ ++render }";</script></body>` ),
		} );
		const loadDocument = naverBlogAdapter.liberation!.loadDocument!;
		// The desktop and phone profiles of one route load concurrently.
		const [ desktop, phone ] = await Promise.all( [ 1, 2 ].map( () => loadDocument( page, 'https://blog.naver.com/stableblog/220000000001', 30_000 ) ) );
		expect( desktop!.html ).toContain( 'var pageId = "1"' );
		expect( phone!.html ).toBe( desktop!.html );
		expect( requests ).toHaveLength( 2 );
		// Later, a reload (such as a recovery) fetches the view again.
		vi.useFakeTimers( { now: Date.now() + 61_000, toFake: [ 'Date' ] } );
		try {
			expect( ( await loadDocument( page, 'https://blog.naver.com/stableblog/220000000001', 30_000 ) )!.html ).toContain( 'var pageId = "2"' );
		} finally { vi.useRealTimers(); }
	} );
	it( 'keeps an authored base', () => {
		expect( naverFramedDocument( '<html><head><base href="https://blog.naver.com/"></head><body></body></html>', 'https://blog.naver.com/PostList.naver?blogId=sampleblog', 'sampleblog' ) )
			.toBe( '<html><head><base href="https://blog.naver.com/"></head><body></body></html>' );
	} );

	it( 'reads the blog name, profile description and posts from the RSS feed', () => {
		const feed = parseNaverBlogFeed( `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
<title><![CDATA[샘플 블로그 Sample]]></title>
<link><![CDATA[https://blog.naver.com/sampleblog?fromRss=true&trackingCode=rss]]></link>
<description><![CDATA[책과 산책을 기록합니다. Notes on books and walks.]]></description>
<language>ko</language>
<item><title><![CDATA[첫 글]]></title><link><![CDATA[https://blog.naver.com/sampleblog/220000000001?fromRss=true&trackingCode=rss]]></link><guid>https://blog.naver.com/sampleblog/220000000001</guid></item>
<item><title><![CDATA[둘째 글]]></title><link><![CDATA[https://blog.naver.com/sampleblog/220000000002?fromRss=true&trackingCode=rss]]></link></item>
<item><title><![CDATA[중복]]></title><guid>https://blog.naver.com/sampleblog/220000000001</guid></item>
<item><title><![CDATA[Elsewhere]]></title><guid>https://blog.naver.com/otherblog/220000000003</guid></item>
</channel></rss>`, 'https://blog.naver.com', 'sampleblog' );
		expect( feed ).toEqual( {
			title: '샘플 블로그 Sample',
			description: '책과 산책을 기록합니다. Notes on books and walks.',
			language: 'ko',
			posts: [ 'https://blog.naver.com/sampleblog/220000000001', 'https://blog.naver.com/sampleblog/220000000002' ],
		} );
	} );

	it( 'keeps one home spelling and the entry post beside the feed posts', () => {
		const feed = [ 'https://blog.naver.com/sampleblog/220000000002' ];
		expect( naverBlogRoutes( 'https://blog.naver.com', { blogId: 'sampleblog' }, feed ) ).toEqual( {
			home: 'https://blog.naver.com/sampleblog/', posts: feed,
		} );
		expect( naverBlogRoutes( 'https://blog.naver.com', { blogId: 'sampleblog', logNo: '220000000001' }, [ ...feed, 'https://blog.naver.com/sampleblog/220000000001' ] ) ).toEqual( {
			home: 'https://blog.naver.com/sampleblog/',
			posts: [ 'https://blog.naver.com/sampleblog/220000000001', 'https://blog.naver.com/sampleblog/220000000002' ],
		} );
	} );
	it( 'declares the feed posts as dated posts in the content index', async () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title><![CDATA[샘플 블로그]]></title>
<item><title><![CDATA[첫 글 First post]]></title><link><![CDATA[https://blog.naver.com/sampleblog/220000000001?fromRss=true&trackingCode=rss]]></link><guid>https://blog.naver.com/sampleblog/220000000001</guid><pubDate>Thu, 17 Dec 2026 16:10:00 +0900</pubDate></item>
<item><title><![CDATA[둘째 글]]></title><guid>https://blog.naver.com/sampleblog/220000000002</guid><pubDate>Mon, 02 Mar 2026 09:05:00 +0900</pubDate></item>
<item><title><![CDATA[Undated]]></title><guid>https://blog.naver.com/sampleblog/220000000003</guid></item>
<item><title><![CDATA[Elsewhere]]></title><guid>https://blog.naver.com/otherblog/220000000004</guid><pubDate>Mon, 02 Mar 2026 09:05:00 +0900</pubDate></item>
</channel></rss>`;
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockResolvedValue( { status: 200, body: Buffer.from( xml ) } as Awaited< ReturnType< typeof fetching.safeFetch > > );
		try {
			const source = naverBlogAdapter.structuredContent!;
			const { entries, diagnostics } = await source.enumerate( 'https://blog.naver.com/sampleblog/', { governors: new SourceRequestGovernors() } );
			expect( fetch.mock.calls[ 0 ]![ 0 ] ).toBe( 'https://rss.blog.naver.com/sampleblog.xml' );
			expect( diagnostics ).toEqual( [] );
			expect( entries.map( entry => [ entry.permalink, entry.slug, entry.kind, entry.published ] ) ).toEqual( [
				[ 'https://blog.naver.com/sampleblog/220000000001', '220000000001', 'post', '2026-12-17T16:10:00+09:00' ],
				[ 'https://blog.naver.com/sampleblog/220000000002', '220000000002', 'post', '2026-03-02T09:05:00+09:00' ],
			] );
			// Feed descriptions are summaries: every page is still captured, never synthesized.
			expect( source.bodyEquivalent( postView, entries[ 0 ]! ) ).toBe( false );
			const routes = [ { url: 'https://blog.naver.com/sampleblog/', path: 'website/index.html' }, ...entries.map( entry => ( { url: entry.permalink, path: `website/${ entry.slug }/index.html` } ) ) ];
			const index = structuredContentIndex( entries, routes, source, 'https://blog.naver.com/sampleblog/' );
			expect( index.posts[ 0 ] ).toMatchObject( { kind: 'post', slug: '220000000001', path: '/220000000001/index.html', published: '2026-12-17T16:10:00+09:00', title: '첫 글 First post' } );
			expect( index.terms ).toEqual( [] );
			// Without the feed, nothing is declared and the outage is reported.
			fetch.mockResolvedValueOnce( { status: 404, body: Buffer.from( '' ) } as Awaited< ReturnType< typeof fetching.safeFetch > > );
			await expect( source.enumerate( 'https://blog.naver.com/sampleblog/', { governors: new SourceRequestGovernors() } ) ).resolves.toEqual( {
				entries: [], diagnostics: [ { code: 'feed_fetch_failed', url: 'https://rss.blog.naver.com/sampleblog.xml', reason: 'Naver Blog RSS feed answered 404' } ],
			} );
		} finally { fetch.mockRestore(); }
	} );

	it( 'reads RSS publication dates in their own offset', () => {
		expect( naverFeedDate( 'Thu, 17 Dec 2026 16:10:00 +0900' ) ).toBe( '2026-12-17T16:10:00+09:00' );
		expect( naverFeedDate( '1 Jan 2025 00:00:00 -0430' ) ).toBe( '2025-01-01T00:00:00-04:30' );
		expect( naverFeedDate( '17 Foo 2026 16:10:00 +0900' ) ).toBe( '' );
		expect( naverFeedDate( '' ) ).toBe( '' );
	} );
} );
