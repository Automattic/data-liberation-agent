// src/adapters/tilda/links.ts — repair menu links to a stale project alias.
//
// A Tilda project can be reached under more than one `*.tilda.ws` name, and the
// menu block keeps the absolute address the editor had when it was built. Once
// the project moves to a new subdomain, those links (`https://<old>.tilda.ws/
// page<id>.html`) 404 while the current host serves the same page ids. Page ids
// are global to Tilda, so a link is repaired only when its id provably belongs
// to this project: it is listed in the current origin's sitemap, is the current
// document's own id, or is the id of the document served at `/` (which then
// maps to `/`). Unknown ids and non-Tilda hosts are left untouched.
import type { Page } from 'playwright';
import { sourceFetch } from '../../lib/media-fetch/capture-requests.js';
import type { LiberationContext } from '../page-actions.js';

export interface TildaProjectPages {
	/** Page id of the document served at `/`, when it could be read. */
	homeId?: string;
	/** Project id named by the document served at `/`. */
	projectId?: string;
	/** Page ids served on the current origin as `/page<id>.html`. */
	ids: string[];
}

const PAGE_PATH = /^\/page(\d+)\.html$/;
const ALL_RECORDS = /<div\b[^>]*\bid=["']allrecords["'][^>]*>/i;

/** Read `#allrecords`' project and page ids from a Tilda document. */
export function tildaDocumentIds( html: string ): { projectId?: string; pageId?: string } {
	const tag = ALL_RECORDS.exec( html )?.[0] ?? '';
	return {
		projectId: /\bdata-tilda-project-id=["'](\d+)["']/i.exec( tag )?.[1],
		pageId: /\bdata-tilda-page-id=["'](\d+)["']/i.exec( tag )?.[1],
	};
}

/** Page ids a sitemap lists as `/page<id>.html` on `origin`. */
export function sitemapPageIds( xml: string, origin: string ): string[] {
	const ids = new Set< string >();
	for ( const [ , loc ] of xml.matchAll( /<loc>\s*([^<\s]+)\s*<\/loc>/gi ) ) {
		try {
			const url = new URL( loc.replace( /&amp;/g, '&' ) );
			const id = PAGE_PATH.exec( url.pathname )?.[1];
			if ( id && url.origin === origin ) ids.add( id );
		} catch { /* Not a URL: not a page of this origin. */ }
	}
	return [ ...ids ];
}

async function text( url: string ): Promise< string > {
	try {
		const response = await sourceFetch( url, { signal: AbortSignal.timeout( 15_000 ) } );
		return response.ok ? await response.text() : '';
	} catch {
		return '';
	}
}

const projects = new Map< string, { expires: number; pages: Promise< TildaProjectPages > } >();

/** The current origin's project pages, read once per origin for a bounded time. */
export function tildaProjectPages( url: string ): Promise< TildaProjectPages > {
	const origin = new URL( url ).origin;
	const cached = projects.get( origin );
	if ( cached && cached.expires > Date.now() ) return cached.pages;
	for ( const [ key, entry ] of projects ) if ( entry.expires <= Date.now() ) projects.delete( key );
	const pages = ( async () => {
		const [ home, sitemap ] = await Promise.all( [ text( `${ origin }/` ), text( `${ origin }/sitemap.xml` ) ] );
		const { projectId, pageId } = tildaDocumentIds( home );
		return { homeId: pageId, projectId, ids: sitemapPageIds( sitemap, origin ) };
	} )();
	projects.set( origin, { expires: Date.now() + 5 * 60_000, pages } );
	return pages;
}

/** Rewrite stale-alias page links in the live page. Returns how many changed. */
export async function rewriteStaleAliasLinks( page: Page, url: string, project: TildaProjectPages ): Promise< number > {
	return page.evaluate( ( { url, project } ) => {
		const records = document.getElementById( 'allrecords' );
		const projectId = records?.getAttribute( 'data-tilda-project-id' ) ?? undefined;
		const pageId = records?.getAttribute( 'data-tilda-page-id' ) ?? undefined;
		const current = new URL( url );
		// The home document must name the same project before its id is trusted.
		const homeId = project.homeId && ( ! projectId || project.projectId === projectId ) ? project.homeId : undefined;
		const known = new Set( project.ids );
		if ( pageId ) known.add( pageId );
		if ( homeId ) known.add( homeId );
		let changed = 0;
		for ( const link of document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) ) {
			let target: URL;
			try { target = new URL( link.getAttribute( 'href' )!, current ); } catch { continue; }
			const host = target.hostname.toLowerCase();
			if ( ! /^https?:$/.test( target.protocol ) || ! host.endsWith( '.tilda.ws' ) || host === current.hostname.toLowerCase() ) continue;
			const id = /^\/page(\d+)\.html$/.exec( target.pathname )?.[1];
			if ( ! id || ! known.has( id ) ) continue;
			const repaired = new URL( id === homeId ? '/' : target.pathname, current.origin );
			repaired.search = target.search;
			repaired.hash = target.hash;
			link.setAttribute( 'href', repaired.href );
			changed++;
		}
		return changed;
	}, { url, project } );
}

export async function prepareTildaLinks( page: Page, ctx: LiberationContext ): Promise< void > {
	// Most pages link only to their own host: skip the project lookup for them.
	const linked = await page.evaluate( host => Array.from( document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) )
		.some( link => /\.tilda\.ws$/i.test( link.hostname ) && link.hostname !== host && /^\/page\d+\.html$/.test( link.pathname ) ), new URL( ctx.url ).hostname );
	if ( ! linked ) return;
	await rewriteStaleAliasLinks( page, ctx.url, await tildaProjectPages( ctx.url ) );
}
