import * as cheerio from 'cheerio';
import { randomUUID } from 'node:crypto';
import { readDocument } from '../parsed-documents.js';

export function isAbsentDocumentStatus( status: number ): boolean {
	return status === 404 || status === 410;
}

export function isAbsentDocumentError( error: string ): boolean {
	return /^HTTP (404|410)\b/.test( error ) || error.startsWith( NOT_HTML_DOCUMENT );
}

/**
 * The status when every failure on a route is a plain 401/403 answer to its
 * document. A refusal labelled with a challenge or a security-service block
 * (navigation-rejection.ts) is aimed at this client, not the route.
 */
export function forbiddenDocumentStatus( failures: ReadonlyArray< { error: string } > ): 401 | 403 | undefined {
	const status = /^HTTP (401|403)$/.exec( failures[ 0 ]?.error ?? '' )?.[ 1 ];
	return status && failures.every( ( failure ) => /^HTTP (?:401|403)$/.test( failure.error ) ) ? Number( status ) as 401 | 403 : undefined;
}

const NOT_HTML_DOCUMENT = 'Not an HTML document';

/**
 * A discovered URL whose response is not HTML (a sitemap-listed `agents.md`,
 * a feed, a PDF) has no page to capture: the browser would only render its
 * built-in text or file viewer. It is absent as a page, like a 404.
 *
 * A response with no content type is a page only when its body looks like
 * markup: a download script that answers with file text (source code, TeX,
 * a PDF) and no type is not a page. The test is lenient, so a hand-written
 * page that opens with any tag still counts. Without a body (none read, or
 * an empty one), a missing type is still HTML.
 */
export function nonHtmlDocumentError( contentType: string | undefined, body?: string | Uint8Array ): string | undefined {
	const type = ( contentType ?? '' ).split( ';' )[ 0 ].trim().toLowerCase();
	if ( type === 'text/html' || type === 'application/xhtml+xml' ) return undefined;
	if ( ! type || UNKNOWN_TYPES.has( type ) ) return body === undefined || body.length === 0 || sniffsAsHtml( body ) ? undefined : `${ NOT_HTML_DOCUMENT } (no content type)`;
	return `${ NOT_HTML_DOCUMENT } (${ type })`;
}

/** Markup only a document carries: its declaration, metadata or styles. */
const DOCUMENT_MARKUP = /<(?:!doctype|html|head|body|frameset|title|meta|link|base|style)(?=[\s>/])/i;

/** Whether a response declares itself a document. */
export function declaresDocument( body: string | Uint8Array ): boolean {
	return DOCUMENT_MARKUP.test( typeof body === 'string' ? body : new TextDecoder( 'latin1' ).decode( body ) );
}

/**
 * Whether an HTML response is a piece of a page rather than a page: markup
 * that declares no document, title, metadata or stylesheet and holds no
 * navigation. A site's scripts load such a response into the page that links
 * to it (a cart drawer, a results list). A hand-written page can look the same,
 * so callers apply this only on a site whose entry page declares a document.
 */
export function isHtmlFragment( contentType: string | undefined, body: string | Uint8Array ): boolean {
	if ( ! /^text\/html\s*(?:;|$)/i.test( contentType ?? '' ) || ! sniffsAsHtml( body ) ) return false;
	const html = typeof body === 'string' ? body : new TextDecoder( 'latin1' ).decode( body );
	return ! declaresDocument( html ) && ! /<nav[\s>]/i.test( html );
}

/** Types the MIME Sniffing Standard treats as missing. */
const UNKNOWN_TYPES = new Set( [ 'unknown/unknown', 'application/unknown', '*/*' ] );
/** A tag, doctype or comment opens the body, after any byte order mark and whitespace. */
const MARKUP_START = /^(?:\ufeff|\xef\xbb\xbf)?\s*<[!a-z]/i;

/** Whether a body with no declared type opens like an HTML document (a `<?php` or `<?xml` prologue does not). */
export function sniffsAsHtml( body: string | Uint8Array ): boolean {
	const prefix = typeof body === 'string' ? body.slice( 0, 1024 ) : new TextDecoder( 'latin1' ).decode( body.subarray( 0, 1024 ) );
	return MARKUP_START.test( prefix );
}

/** A rendered document this thin (or thinner) is a candidate for being a
 * client-routed not-found screen rather than a real page. Chosen from the
 * real mint-brand-vote.base44.app capture this guards: its two not-found
 * routes render 87 and 91 characters of body text, while every real route
 * in the same app -- including ones that are themselves short empty states
 * ("Access Denied", "Sign in to Vote") -- renders at least 228, comfortably
 * clear of this ceiling with room for another platform's phrasing to run
 * longer.
 */
const ABSENT_DOCUMENT_MAX_BODY_TEXT_LENGTH = 600;

/** A heading whose *entire* text is just the absent-document status number,
 * with nothing else in it (not "Room 404", not "404 Handbook"). */
const ABSENT_DOCUMENT_HEADING_TEXT = /^(404|410)$/;

/**
 * A client-routed SPA serves every route as HTTP 200 and renders its own
 * not-found screen in JavaScript, so `isAbsentDocumentStatus`/
 * `isAbsentDocumentError` -- which only inspect the HTTP layer -- never see
 * it. This looks for the DOM analogue of the same signal instead: a heading
 * whose whole text is the absent-document status code itself, on a document
 * thin enough that it plausibly *is* that fallback screen rather than a real
 * page that happens to mention the number in passing.
 *
 * Deliberately structural, not textual-English or vendor-specific: it never
 * matches a phrase like "Page Not Found" (that string is one platform's
 * wording, and doesn't exist in another's), and it never matches a vendor
 * name. Status numerals are the same protocol convention #257 already treats
 * as authoritative on the HTTP status line. Screens without numerals need
 * the separate nonce-sibling corroboration below.
 *
 * Both conditions are required so this only fires on documents that are
 * simultaneously (a) declaring themselves to be exactly that status and
 * (b) too thin to be a real page that happens to mention it. Either alone
 * is too weak: a heading of just "404" on a long real document (an article
 * about HTTP status codes, a hotel room number) would misfire on (a) alone;
 * a short real empty state ("Access Denied", "Sign in to vote") would
 * misfire on (b) alone.
 */
export function isAbsentDocumentRender( html: string ): boolean {
	const $ = readDocument( html );
	const bodyText = $( 'body' ).text().replace( /\s+/g, ' ' ).trim();
	if ( bodyText.length === 0 || bodyText.length > ABSENT_DOCUMENT_MAX_BODY_TEXT_LENGTH ) {
		return false;
	}
	let hasAbsentDocumentHeading = false;
	$( 'h1, h2, h3, h4, h5, h6' ).each( ( _, el ) => {
		const text = $( el ).text().replace( /\s+/g, ' ' ).trim();
		if ( ABSENT_DOCUMENT_HEADING_TEXT.test( text ) ) hasAbsentDocumentHeading = true;
	} );
	return hasAbsentDocumentHeading;
}

/** Owner-readable outcome for an entry that shows visitors only a sign-in prompt. */
export const SIGN_IN_GATE_FAILURE = 'This address shows visitors a sign-in page, so its content can\'t be copied. Make it public (publish or share it) and import its public address.';

const CONTENT_MEDIA = 'img, picture, video, audio, iframe, canvas, svg, object, embed';

const SITE_CHROME = 'header, footer, nav, [role="banner"], [role="navigation"], [role="contentinfo"]';

/**
 * A rendered document that is only a sign-in prompt for itself: thin (no
 * filled content root, body text within the absent-document ceiling) and offering,
 * outside site chrome, a same-origin link whose query carries this document's
 * own path as its return target (`/login?returnTo=%2Fartifact%2Fabc`).
 *
 * Structural like `isAbsentDocumentRender`: no sign-in wording or vendor is
 * matched. A page with real content beside a header "Log in" link that
 * carries a return parameter has a content root or more text, and its link
 * sits in chrome, so it is never matched.
 */
export function isSignInGateRender( html: string, documentUrl: string ): boolean {
	const $ = cheerio.load( html );
	$( 'script, style, noscript, template' ).remove();
	// A content root counts only when it holds something: an app can keep an
	// empty mount (a frame slot, a hidden loader) beside the prompt.
	const filled = ( _: number, root: Parameters< typeof $ >[ 0 ] ) => Boolean( $( root ).text().trim() ) || $( root ).find( CONTENT_MEDIA ).length > 0;
	if ( $( 'main, [role="main"], article' ).filter( filled ).length ) return false;
	const bodyText = $( 'body' ).text().replace( /\s+/g, ' ' ).trim();
	if ( bodyText.length > ABSENT_DOCUMENT_MAX_BODY_TEXT_LENGTH ) return false;
	const self = new URL( documentUrl );
	const ownPath = ( url: URL ) => normalizeRoute( url.href ) === normalizeRoute( self.href );
	return $( 'a[href]' ).toArray().some( ( element ) => {
		if ( $( element ).closest( SITE_CHROME ).length ) return false;
		let link: URL;
		try { link = new URL( $( element ).attr( 'href' ) ?? '', self ); } catch { return false; }
		if ( link.origin !== self.origin || ownPath( link ) ) return false;
		return [ ...link.searchParams.values() ].some( ( value ) => {
			// Only a path or an absolute URL names a return target; a bare token does not.
			if ( ! value.startsWith( '/' ) && ! /^https?:\/\//i.test( value ) ) return false;
			try { return ownPath( new URL( value, self ) ); } catch { return false; }
		} );
	} );
}

/** Content-only signature: landmarks are shared chrome, not route evidence.
 * Ignore machinery and the requested slug, but retain media/control identity so
 * equally short pages with different non-text content do not become matches. */
export function absentDocumentSignature( html: string, url: string ): string | undefined {
	// Private parse: this removes chrome, so it must not mutate a shared readDocument() tree.
	const $ = cheerio.load( html );
	$( 'script, style, noscript, template, header, footer, nav, [role="banner"], [role="navigation"], [role="contentinfo"]' ).remove();
	const main = $( 'main, [role="main"]' ).first();
	const content = main.length ? main : $( 'body' );
	let text = content.text().replace( /\s+/g, ' ' ).trim();
	if ( ! text || text.length > ABSENT_DOCUMENT_MAX_BODY_TEXT_LENGTH ) return undefined;
	const slug = new URL( url ).pathname.replace( /\/$/, '' ).split( '/' ).pop() ?? '';
	let decoded = slug;
	try { decoded = decodeURIComponent( slug ); } catch { /* Keep malformed escapes literal. */ }
	for ( const value of new Set( [ slug, decoded ] ) ) {
		if ( value ) text = text.split( value ).join( '' );
	}
	const media = content.find( CONTENT_BEARING_ELEMENTS ).map( ( _, element ) => {
		const node = $( element );
		return [ element.tagName, node.attr( 'src' ), node.attr( 'alt' ), node.attr( 'type' ), node.attr( 'name' ) ].join( ':' );
	} ).get();
	return JSON.stringify( [ text.replace( /\s+/g, ' ' ).trim(), media ] );
}

export interface AbsentSiblingRender { status: number; html: string }

interface SiblingProbe { signature: string; declares: Set< string > }

/** Routes the document names as itself. A sibling that names the requested
 * route is that route served under a decorative slug (id-routed platforms),
 * not an absent screen: a fallback cannot know which real route it stands for. */
function declaredRoutes( html: string, url: string ): Set< string > {
	const $ = cheerio.load( html );
	const declared = new Set< string >();
	$( 'link[rel~="canonical" i][href], meta[property="og:url" i][content]' ).each( ( _, element ) => {
		const node = $( element );
		try { declared.add( declaredRoute( new URL( node.attr( 'href' ) ?? node.attr( 'content' ) ?? '', url ).href ) ); } catch { /* Ignore unparseable declarations. */ }
	} );
	return declared;
}

/** One render per parent, including failed/HTTP-404 probes. Store the promise
 * before awaiting it so concurrent children cannot duplicate the probe. */
export class AbsentDocumentProbes {
	private readonly parents = new Map< string, Promise< SiblingProbe | undefined > >();

	async matches( url: string, html: string, render: ( url: string ) => Promise< AbsentSiblingRender | undefined > ): Promise< boolean > {
		const signature = absentDocumentSignature( html, url );
		if ( ! signature ) return false;
		const route = new URL( url );
		route.search = '';
		route.hash = '';
		route.pathname = route.pathname.replace( /\/$/, '' ).replace( /[^/]*$/, '' );
		const parent = route.href;
		let probe = this.parents.get( parent );
		if ( ! probe ) {
			route.pathname += `liberation-absent-${ randomUUID() }`;
			const sibling = route.href;
			probe = render( sibling ).then( result => {
				if ( ! result || result.status !== 200 ) return undefined;
				const siblingSignature = absentDocumentSignature( result.html, sibling );
				return siblingSignature ? { signature: siblingSignature, declares: declaredRoutes( result.html, sibling ) } : undefined;
			} );
			this.parents.set( parent, probe );
		}
		const sibling = await probe;
		return sibling?.signature === signature && ! sibling.declares.has( declaredRoute( url ) );
	}
}

/** Elements whose presence makes a text-free body a real page: visible or
 * interactive content a reader could still perceive. script/style/noscript/
 * template/link/meta are machinery, not content, so they never count. */
const CONTENT_BEARING_ELEMENTS =
	'img, picture, video, audio, iframe, embed, object, svg, canvas, input, select, textarea, button';

/**
 * A route whose rendered body carries no non-whitespace text and no
 * content-bearing element is not a page a reader can see. A client-rendered
 * app may transiently fail to hydrate, so capture retries linked desktop
 * routes with this signal before recording a capture failure, not absence.
 * Purely structural: no vendor markup, no English phrasing, just "is there
 * anything here".
 */
export function isEmptyDocumentRender( html: string ): boolean {
	const $ = readDocument( html );
	const body = $( 'body' ).clone();
	body.find( 'script, style, noscript, template' ).remove();
	if ( body.text().trim().length > 0 ) return false;
	return body.find( CONTENT_BEARING_ELEMENTS ).length === 0;
}

export function failuresAreAbsentDocument(
	failures: Array< { url?: unknown; error?: unknown } >,
	url: string
): boolean {
	const forUrl = failures.filter( ( failure ) => failure.url === url );
	return (
		forUrl.length > 0 &&
		forUrl.every(
			( failure ) =>
				typeof failure.error === 'string' && isAbsentDocumentError( failure.error )
		)
	);
}

export function isSourceCaptureUrl( url: string, sourceUrl: string | undefined ): boolean {
	if ( ! sourceUrl ) return false;
	try {
		return normalizeRoute( url ) === normalizeRoute( sourceUrl );
	} catch {
		return url === sourceUrl;
	}
}

/** A route as a document names it; the query stays, in a stable order, since query-routed pages share one path. */
function declaredRoute( url: string ): string {
	const query = new URL( url ).searchParams;
	query.sort();
	const search = query.toString();
	return search ? `${ normalizeRoute( url ) }?${ search }` : normalizeRoute( url );
}

function normalizeRoute( url: string ): string {
	const route = new URL( url );
	route.hash = '';
	route.search = '';
	route.pathname = route.pathname.replace( /\/$/, '' ) || '/';
	return route.href;
}
