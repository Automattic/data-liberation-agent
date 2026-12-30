/**
 * Image views: routes that show one image of the page that links to them.
 *
 * A gallery without scripts links each thumbnail to a document of its own: the
 * site's header, menu, sidebar and footer around the larger image. Such a
 * document is that image's viewer, not a page, so it spends no capture and
 * its links open the image instead.
 *
 * The proof reads the server HTML grouping already fetches, and nothing about
 * the host, platform or address. A route is an image view when:
 *
 * - a page links to it with a link that holds an image and no text;
 * - next to that page, its document adds exactly one `<img>` and nothing else:
 *   no text, title, `alt`, control, form, embed, script, background or link.
 *   Head metadata does not count;
 * - no page read so far links to it with text or from its navigation, header
 *   or footer. An author who names a route presents it as a page. A sitemap
 *   entry names nothing: generators list viewers too.
 *
 * Anything short of that stays a page, so a caption that only the viewer
 * carries keeps its route.
 */
import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { cssUrlTokens } from '../css-url-escapes.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import { authoredBaseUrl } from '../document-resource-base.js';
import { onSiteOrigin } from '../screenshot/same-origin.js';
import { srcsetCandidates } from '../srcset.js';
import { documentRequestUrl, normalizedUrl } from '../url/route-key.js';

/** A route proven to be the viewer of one image. */
export const ROUTE_IMAGE_VIEW = 'route_image_view' as const satisfies DiagnosticCode;

export interface ImageView {
	url: string;
	/** The image the view shows, at the largest rendition it offers. */
	imageUrl: string;
	/** The page whose thumbnail links to the view. */
	linkedFrom: string;
}

interface ShownImage {
	/** Every address of the image element. */
	urls: string[];
	/** The file an enclosing link opens, else the largest rendition. */
	fullUrl: string;
}

/** What one server document shows, as far as the proof compares it. */
interface PageContent {
	url: string;
	/** Digests of everything but images and links: one page's set holds another's shared shell. */
	parts: Set< number >;
	images: ShownImage[];
	/** Every other route the page links to. */
	links: Set< string >;
	/** Linked route to the images its text-free links hold. */
	imageLinks: Map< string, Set< string > >;
	/** Routes linked with text, or from site navigation. */
	namedLinks: Set< string >;
}

const HIDDEN_ELEMENTS = new Set( [ 'style', 'noscript', 'template' ] );
const CONTROLS = new Set( [ 'audio', 'button', 'canvas', 'dialog', 'embed', 'form', 'iframe', 'input', 'object', 'select', 'svg', 'textarea', 'video' ] );
const TEXT_ATTRIBUTES = [ 'alt', 'title', 'aria-label', 'placeholder' ];
const SITE_NAVIGATION = 'nav,[role=navigation],header,footer';
const IMAGE_FILE = /\.(?:avif|webp|png|jpe?g|gif|svg)$/i;

/** 48 bits of a digest: a large site holds many parts, and a number is the smallest exact key. */
const part = ( kind: string, value: string ): number => createHash( 'sha1' ).update( `${ kind } ${ value }` ).digest().readUIntBE( 0, 6 );
const collapsed = ( value: string | undefined ): string => ( value ?? '' ).replace( /\s+/g, ' ' ).trim();

function webUrl( value: string | undefined, baseUrl: string ): string | undefined {
	if ( ! value?.trim() || ! URL.canParse( value, baseUrl ) ) return undefined;
	const url = new URL( value, baseUrl );
	return /^https?:$/.test( url.protocol ) ? url.href : undefined;
}

/** A link's route identity on the site of `documentUrl`. */
const routeKey = ( url: string, documentUrl: string ): string => normalizedUrl( onSiteOrigin( url, documentUrl )?.href ?? url );

function pageContent( html: string, documentUrl: string ): PageContent {
	const $ = cheerio.load( html );
	const baseUrl = authoredBaseUrl( html, documentUrl );
	const self = routeKey( documentUrl, documentUrl );
	const content: PageContent = { url: documentUrl, parts: new Set(), images: [], links: new Set(), imageLinks: new Map(), namedLinks: new Set() };
	const add = ( kind: string, value: string | undefined ) => { const text = collapsed( value ); if ( text ) content.parts.add( part( kind, text ) ); };

	const image = ( element: Element ): void => {
		const { attribs } = element;
		// A one-pixel image is a beacon.
		if ( [ attribs.width, attribs.height ].some( size => size === '0' || size === '1' ) ) return;
		const candidates = srcsetCandidates( attribs.srcset ?? '' ).sort( ( left, right ) => right.size - left.size );
		const urls = [ ...candidates.map( candidate => candidate.url ), attribs.src ].flatMap( value => webUrl( value, baseUrl ) ?? [] );
		if ( ! urls.length ) return;
		const linked = webUrl( $( element ).closest( 'a[href]' ).attr( 'href' ), baseUrl );
		content.images.push( { urls, fullUrl: linked && IMAGE_FILE.test( new URL( linked ).pathname ) ? linked : urls[ 0 ]! } );
	};
	const link = ( element: Element ): void => {
		const target = webUrl( element.attribs.href, baseUrl );
		if ( ! target ) return add( 'link', element.attribs.href );
		if ( IMAGE_FILE.test( new URL( target ).pathname ) ) return;
		const key = routeKey( target, documentUrl );
		// A page neither names nor adds itself: this holds for `#` and fragment links too.
		if ( key === self ) return;
		content.links.add( key );
		const anchor = $( element );
		const held = anchor.find( 'img' ).toArray().flatMap( node => webUrl( node.attribs.src, baseUrl ) ?? [] );
		if ( collapsed( anchor.text() ) || anchor.closest( SITE_NAVIGATION ).length ) content.namedLinks.add( key );
		else if ( held.length ) content.imageLinks.set( key, new Set( [ ...content.imageLinks.get( key ) ?? [], ...held ] ) );
	};
	const visit = ( node: AnyNode ): void => {
		if ( node.type === 'text' ) return add( 'text', node.data );
		if ( ! ( 'children' in node ) ) return;
		if ( 'attribs' in node ) {
			const { name, attribs } = node;
			if ( HIDDEN_ELEMENTS.has( name ) ) return;
			if ( name === 'script' ) return add( 'script', attribs.src ?? $( node ).text() );
			// Hidden fields carry per-request tokens.
			if ( name === 'input' && attribs.type?.toLowerCase() === 'hidden' ) return;
			for ( const attribute of TEXT_ATTRIBUTES ) add( 'text', attribs[ attribute ] );
			for ( const { url } of cssUrlTokens( attribs.style ?? '' ) ) add( 'background', webUrl( url, baseUrl ) );
			if ( CONTROLS.has( name ) ) add( 'control', [ name, attribs.type, attribs.name, attribs.action ?? attribs.src ?? attribs.data, name === 'svg' ? $( node ).html() : '' ].join( ' ' ) );
			if ( name === 'img' ) image( node );
			else if ( name === 'a' || name === 'area' ) link( node );
		}
		for ( const child of node.children ) visit( child );
	};
	visit( $.root().get( 0 )! );
	return content;
}

/** The one image `view` adds to `page`, whose thumbnail links to it; undefined when it adds anything else. */
function addedImage( view: PageContent, page: PageContent, thumbnails: ReadonlySet< string > ): ShownImage | undefined {
	for ( const own of view.parts ) if ( ! page.parts.has( own ) ) return undefined;
	for ( const link of view.links ) if ( ! page.links.has( link ) && link !== routeKey( page.url, page.url ) ) return undefined;
	// The thumbnail may be the image itself, scaled down.
	const shared = new Set( page.images.flatMap( image => image.urls ).filter( url => ! thumbnails.has( url ) ) );
	const added = view.images.filter( image => ! image.urls.some( url => shared.has( url ) ) );
	return added.length === 1 ? added[ 0 ] : undefined;
}

/** The run's image views, proven from the server documents its grouping passes read. */
export class ImageViews {
	private readonly pages = new Map< string, PageContent >();
	private readonly named = new Set< string >();
	private readonly linkedFrom = new Map< string, Set< PageContent > >();
	private readonly views = new Map< string, ImageView >();
	private readonly keep: ReadonlySet< string >;

	/** `pages` are never views: the entrypoint, and entries the source's own content index names. */
	constructor( pages: Iterable< string > ) {
		this.keep = new Set( [ ...pages ].map( normalizedUrl ) );
	}

	/** Read one route's server document. */
	observe( url: string, html: string ): void {
		const page = pageContent( html, url );
		this.pages.set( normalizedUrl( url ), page );
		for ( const key of page.namedLinks ) this.named.add( key );
		for ( const key of page.imageLinks.keys() ) this.linkedFrom.set( key, ( this.linkedFrom.get( key ) ?? new Set() ).add( page ) );
	}

	/** The routes among `urls` the documents read so far prove to be image views. */
	prove( urls: readonly string[] ): string[] {
		return urls.filter( url => {
			const key = normalizedUrl( url );
			const view = this.pages.get( key );
			if ( ! view || this.keep.has( key ) || this.named.has( key ) ) return false;
			for ( const page of this.linkedFrom.get( key ) ?? [] ) {
				const image = page !== view && addedImage( view, page, page.imageLinks.get( key )! );
				if ( ! image ) continue;
				this.views.set( key, { url, imageUrl: image.fullUrl, linkedFrom: page.url } );
				return true;
			}
			return false;
		} );
	}

	get( url: string ): ImageView | undefined {
		return this.views.get( normalizedUrl( url ) );
	}

	/** Images whose address does not end in an image extension: asset acquisition does not take a link to one for an image. */
	unnamedImages(): string[] {
		return [ ...this.views.values() ].map( view => view.imageUrl ).filter( url => ! IMAGE_FILE.test( new URL( url ).pathname ) );
	}

	/** The finding for a proven view, or undefined for a page. */
	diagnostic( url: string ): { code: typeof ROUTE_IMAGE_VIEW; url: string; reason: string } | undefined {
		const view = this.get( url );
		return view && { code: ROUTE_IMAGE_VIEW, url: documentRequestUrl( url ), reason: `Route shows one image of ${ view.linkedFrom } and nothing else; links to it open ${ view.imageUrl }` };
	}

	/**
	 * Point a captured document's links to views at the image each one shows. They
	 * stay plain links: a lightbox marker would let an importer open the thumbnail
	 * in place and drop the link, and the full size with it.
	 */
	linkImages( html: string, documentUrl: string ): string {
		if ( ! this.views.size ) return html;
		const $ = cheerio.load( html );
		const baseUrl = authoredBaseUrl( html, documentUrl );
		let changed = false;
		$( 'a[href],area[href]' ).each( ( _index, element ) => {
			const target = webUrl( element.attribs.href, baseUrl );
			const view = target && this.views.get( routeKey( target, documentUrl ) );
			if ( ! view ) return;
			element.attribs.href = view.imageUrl;
			changed = true;
		} );
		return changed ? $.html() : html;
	}
}
