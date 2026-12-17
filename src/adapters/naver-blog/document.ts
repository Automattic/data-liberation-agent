import { load } from 'cheerio';

/** A public Naver Blog address: the blog home `/<blogId>/` or a post `/<blogId>/<logNo>`. */
export interface NaverBlogRoute {
	blogId: string;
	logNo?: string;
}

const BLOG_ID = /^[a-z0-9_-]+$/i;
const LOG_NO = /^\d+$/;
const TITLE_SUFFIX = /\s*:\s*네이버\s*블로그\s*$/;

export function naverBlogRoute( url: string ): NaverBlogRoute | undefined {
	let parsed: URL;
	try { parsed = new URL( url ); } catch { return undefined; }
	const segments = parsed.pathname.split( '/' ).filter( Boolean );
	const [ blogId, logNo ] = segments;
	if ( ! blogId || segments.length > 2 || ! BLOG_ID.test( blogId ) ) return undefined;
	if ( logNo === undefined ) return { blogId };
	return LOG_NO.test( logNo ) ? { blogId, logNo } : undefined;
}

export function naverBlogUrl( origin: string, route: NaverBlogRoute ): string {
	return new URL( route.logNo ? `/${ route.blogId }/${ route.logNo }` : `/${ route.blogId }/`, origin ).href;
}

/** Naver's own framed view link (`/PostView.naver?blogId=…&logNo=…`, `/PostList.naver?blogId=…`) as the public route that shows it. */
export function naverBlogFrameLinkRoute( url: URL ): string | undefined {
	if ( ! /^\/Post(?:List|View)\.naver$/.test( url.pathname ) ) return undefined;
	const blogId = url.searchParams.get( 'blogId' ) ?? '';
	const logNo = url.searchParams.get( 'logNo' ) ?? '';
	if ( ! BLOG_ID.test( blogId ) ) return undefined;
	return naverBlogUrl( url.origin, url.pathname === '/PostView.naver' && LOG_NO.test( logNo ) ? { blogId, logNo } : { blogId } );
}

/** The blog's name without the platform suffix every Naver Blog title carries. */
export function naverBlogTitle( title: string ): string {
	return title.replace( TITLE_SUFFIX, '' ).trim();
}

/**
 * The document the shell's main frame loads, when it is this blog's own list or
 * post view on the shell's origin. Anything else is not a Naver Blog shell.
 */
export function naverMainFrameUrl( shellHtml: string, shellUrl: string, blogId: string ): string | undefined {
	const src = load( shellHtml )( 'iframe#mainFrame[src]' ).first().attr( 'src' );
	if ( ! src ) return undefined;
	let frame: URL;
	try { frame = new URL( src, shellUrl ); } catch { return undefined; }
	if ( frame.origin !== new URL( shellUrl ).origin ) return undefined;
	if ( ! /^\/Post(?:List|View)\.naver$/.test( frame.pathname ) || frame.searchParams.get( 'blogId' ) !== blogId ) return undefined;
	return frame.href;
}

/** Template identity read from the shell: the blog home is a post list, each post a post view. */
export function naverBlogTemplateIdentity( html: string, url: string ): string | undefined {
	const route = naverBlogRoute( url );
	const frame = route && naverMainFrameUrl( html, url, route.blogId );
	return frame ? `naver-blog:${ new URL( frame ).pathname.slice( 1 ) }` : undefined;
}

/** A framed list or post-view link, as the public route that shows it. */
function publicRoute( href: string, base: string, blogId: string ): string | undefined {
	let target: URL;
	try { target = new URL( href, base ); } catch { return undefined; }
	if ( target.origin !== new URL( base ).origin || target.searchParams.get( 'blogId' ) !== blogId ) return undefined;
	const logNo = target.searchParams.get( 'logNo' );
	if ( target.pathname === '/PostView.naver' && logNo && LOG_NO.test( logNo ) ) return naverBlogUrl( target.origin, { blogId, logNo } );
	// The unfiltered first list page is the blog home; categories and later pages have no public route.
	const listFilter = [ 'categoryNo', 'currentPage' ].some( key => ( target.searchParams.get( key ) ?? '' ) !== '' && target.searchParams.get( key ) !== '0' );
	if ( target.pathname === '/PostList.naver' && ! listFilter ) return naverBlogUrl( target.origin, { blogId } );
	return undefined;
}

/**
 * The framed list or post view as the page of its public route: resources keep
 * the frame's base, links to the blog's own posts and home use public routes,
 * and the title drops the platform suffix. The home passes its shell's title:
 * the framed list's own title leads with the category it shows.
 */
export function naverFramedDocument( html: string, frameUrl: string, blogId: string, shellTitle?: string ): string {
	const $ = load( html );
	$( 'a[href]' ).each( ( _index, element ) => {
		const link = $( element );
		const route = publicRoute( link.attr( 'href' )!, frameUrl, blogId );
		if ( route ) link.attr( 'href', route );
	} );
	const title = $( 'title' ).first();
	const name = naverBlogTitle( shellTitle ?? '' );
	if ( title.length ) title.text( name || naverBlogTitle( title.text() ) );
	if ( ! $( 'base[href]' ).length ) $( 'head' ).prepend( $( '<base>' ).attr( 'href', frameUrl ) );
	return $.html();
}
