import { attributeSourceReplay } from '../browser-kit/source-traffic.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as cheerio from 'cheerio';
import postcss from 'postcss';
import { sourceSessionCookieHeader } from '../browser-kit/browser-kit.js';
import { metadataImageReferences } from '../identity-resources.js';
import { resourceContentType } from '../image-assets.js';
import { cssUrlTokens } from '../css-url-escapes.js';
import { srcsetCandidates } from '../srcset.js';
import { MAX_PORTABLE_MEDIA_DIMENSION, MAX_PORTABLE_MEDIA_BYTES, MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES, portableSrcsetRepresentative } from '../portable-media-limits.js';
import { BROWSER_IMAGE_ACCEPT, BROWSER_USER_AGENT, createSourceContext } from '../browser-kit/source-identity.js';
import { boundFilename } from '../media-fetch/media.js';
import { MAX_REDIRECTS, assertPublicHttpUrl, safeFetch, type SafeFetchResult } from '../media-fetch/safe-fetch.js';
import { uniqueAssetPath } from '../portable-assets.js';
import type { BrowserContext, Page, Request, Response } from 'playwright';
import { orElse } from '../failure-class.js';
import { DEFAULT_MAX_FILE_BYTES } from '../export-file-limit.js';
import { profileStylesheetKey } from './profile-stylesheet.js';

const CAPTURED_RESOURCE_TYPES = new Set( [
	'script',
	'stylesheet',
	'font',
	'fetch',
	'image',
	'media',
] );
const REPLAYABLE_RESOURCE_TYPES = new Set( [ 'script', 'stylesheet', 'font', 'image' ] );
// The browser identity that owns a stored response nobody else claimed.
const DEFAULT_RESOURCE_PROFILE = 'desktop';

// Chromium classifies link prefetches as `other`, not as the eventual asset
// type. Do not admit arbitrary `other` responses (documents, telemetry, etc.).
function isPrefetch( resourceType: string, headers: Record< string, string > ): boolean {
	return resourceType === 'other' && /\bprefetch\b/i.test( headers[ 'sec-purpose' ] ?? headers.purpose ?? '' );
}
const REPLAY_RESPONSE_HEADERS = new Set( [
	'access-control-allow-credentials',
	'access-control-allow-origin',
	'content-language',
	'cross-origin-resource-policy',
	'timing-allow-origin',
] );
// Tuned for the common case — images, stylesheets, scripts. Video/audio
// get their own, much wider ceiling below: a flat 10 MB cap rejects ordinary
// web video outright regardless of how much of the run's aggregate budget
// (MAX_CAPTURED_RESOURCE_TOTAL_BYTES) is actually free.
const MAX_CAPTURED_RESOURCE_BYTES = 10 * 1024 * 1024;
// Deliberately much larger than the default, but still bounded — and further
// capped by whatever remains of the aggregate budget (see
// `resourceByteCeiling`), so one big video can eat a large share of a run but
// never exceed it. Raising the flat constant for every type would relax the
// image/font/script cap too; scoping the wider ceiling to video/audio keeps
// those tuned as before.
// Exported so tests can assert against the real values instead of duplicating
// (and risking drift from) the constants below.
export const MAX_CAPTURED_VIDEO_RESOURCE_BYTES = 100 * 1024 * 1024;
// A font a page rendered with. Faces with a very large character set run past the
// common limit, and without its font the text falls back to another typeface.
// Nothing larger than the export's per-file limit could ship anyway. A browser
// only requests the faces it draws text with, so unused ones never count here.
export const MAX_CAPTURED_RENDERED_FONT_BYTES = DEFAULT_MAX_FILE_BYTES;
export const MAX_CAPTURED_RESOURCE_TOTAL_BYTES = 256 * 1024 * 1024;
// The slice of the aggregate budget reserved for render-critical resources
// (stylesheets and fonts). Media and every other resource kind may not draw
// from it, so a page heavy with images/video cannot leave later routes
// unstyled; render-critical resources may still use the whole aggregate.
export const MAX_CAPTURED_RENDER_CRITICAL_RESERVED_BYTES = 32 * 1024 * 1024;
// What media (images, video, audio) and everything else that is not
// render-critical may consume of the aggregate budget, in total.
export const MAX_CAPTURED_MEDIA_TOTAL_BYTES =
	MAX_CAPTURED_RESOURCE_TOTAL_BYTES - MAX_CAPTURED_RENDER_CRITICAL_RESERVED_BYTES;
export const CAPTURED_RESOURCE_TIMEOUT_MS = 10_000;
// Hard ceiling on a single resource's read timeout, however large it is
// allowed to be — a stalled connection must not hang a capture run
// indefinitely just because the resource was permitted a wide byte ceiling.
export const CAPTURED_RESOURCE_TIMEOUT_CEILING_MS = 90_000;
// How long a large media body may go without a byte before it counts as stalled.
export const CAPTURED_MEDIA_IDLE_MS = 10_000;
// Conservative assumed minimum throughput used to scale a resource's read
// timeout with the bytes it may need to transfer. This only sets an UPPER
// bound on patience — a fast response still returns as soon as it arrives.
// At 2 MB/s the existing 10 MB image/font/script cap still resolves to
// exactly the previous flat 10s floor, so default behaviour is unchanged;
// a resource permitted the video ceiling gets proportionally more time.
const ASSUMED_MIN_THROUGHPUT_BYTES_PER_MS = ( 2 * 1024 * 1024 ) / 1000;
const MAX_DOM_RESOURCE_DEPENDENCIES = 256;
const MAX_DOM_RESOURCE_CAPTURE_MS = 120_000;
const DOM_RESOURCE_CONCURRENCY = 8;

/**
 * Scale a resource body's read timeout with how many bytes it may need to
 * transfer, floored at {@link CAPTURED_RESOURCE_TIMEOUT_MS} and capped at
 * {@link CAPTURED_RESOURCE_TIMEOUT_CEILING_MS}. `expectedBytes` is the
 * declared Content-Length when known, else the byte ceiling that was applied
 * (the largest this resource is allowed to be, and so the longest a genuine
 * download of it could take).
 */
export function resourceTimeoutMs( expectedBytes: number ): number {
	if ( ! Number.isFinite( expectedBytes ) || expectedBytes <= 0 ) return CAPTURED_RESOURCE_TIMEOUT_MS;
	const scaled = Math.ceil( expectedBytes / ASSUMED_MIN_THROUGHPUT_BYTES_PER_MS );
	return Math.min( CAPTURED_RESOURCE_TIMEOUT_CEILING_MS, Math.max( CAPTURED_RESOURCE_TIMEOUT_MS, scaled ) );
}

/**
 * A CDN that renders an image on first request (a resized or re-encoded
 * rendition) can outlast the read timeout or answer 5xx while it works; the
 * same request moments later is served from its cache. One retry separates
 * that transient miss from a resource that is really unavailable.
 */
async function fetchWithRetry( fetch: () => Promise< SafeFetchResult > ): Promise< SafeFetchResult > {
	const transient = ( result: SafeFetchResult ) => result.status === 429 || result.status >= 500;
	try {
		const result = await fetch();
		return transient( result ) ? await fetch() : result;
	} catch ( error ) {
		if ( error instanceof Error && ( error.name === 'TimeoutError' || /\btimed? ?out\b|timeout/i.test( error.message ) ) ) return fetch();
		// failure-class: operational
		throw error;
	}
}

const VIDEO_AUDIO_EXTENSION_RE =
	/\.(?:mp4|m4v|mov|webm|ogv|mkv|avi|mpg|mpeg|mp3|m4a|aac|wav|flac|ogg)(?:[?#]|$)/i;

/**
 * Best-effort, generic (extension-only — no hostnames, no platform-specific
 * paths) "this is a video/audio resource" signal, used BEFORE a fetch starts
 * — when the response's real Content-Type isn't known yet — to pick a
 * per-resource byte ceiling appropriate to the resource kind instead of the
 * flat limit tuned for images.
 */
function looksLikeVideoOrAudioUrl( url: string | URL ): boolean {
	try {
		const pathname = typeof url === 'string' ? new URL( url ).pathname : url.pathname;
		return VIDEO_AUDIO_EXTENSION_RE.test( pathname );
	} catch {
		return false;
	}
}

function isVideoOrAudioContentType( contentType: string ): boolean {
	return /^(?:video|audio)\//i.test( contentType );
}

const RENDER_CRITICAL_EXTENSION_RE = /\.(?:css|woff2?|ttf|otf|eot)$/i;
const MEDIA_EXTENSION_RE =
	/\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|heic|heif|jxl|mp4|m4v|mov|webm|ogv|mkv|avi|mpg|mpeg|mp3|m4a|aac|wav|flac|ogg|pdf|docx?)$/i;

/**
 * Request headers for a direct fetch of a DOM-referenced resource. A url that
 * could name a stylesheet or font is fetched with no Accept override — a
 * negotiation-happy server must not turn a stylesheet into an image — and with
 * the desktop browser's identity, since font services select the faces a
 * stylesheet declares by user agent. Every
 * other direct fetch (images above all) negotiates like the browser that
 * rendered the page: format-negotiating image CDNs (Cloudflare
 * `format=auto`, Cloudinary `f_auto`, imgix `auto=format`) pick the served
 * encoding from Accept, and without it they hand back the legacy/original
 * format, which can be many times larger than what a visitor receives.
 */
export function resourceRequestHeaders( url: string ): Record< string, string > | undefined {
	return mayBeRenderCriticalUrl( url ) ? { 'User-Agent': BROWSER_USER_AGENT } : { accept: BROWSER_IMAGE_ACCEPT };
}

/**
 * Stylesheets and fonts: without them a captured route renders unstyled, so
 * they are always admitted while their per-resource cap and the aggregate
 * allow, regardless of how much media was captured before them.
 */
export function isRenderCriticalContentType( contentType: string ): boolean {
	return /^(?:text\/css|font\/|application\/(?:x-)?font|application\/vnd\.ms-fontobject)/i.test(
		contentType.trim()
	);
}

function isRenderCriticalResourceType( resourceType: string ): boolean {
	return resourceType === 'stylesheet' || resourceType === 'font';
}

/**
 * Pre-fetch classification from the URL alone. A url whose extension names a
 * stylesheet or font is render-critical; one naming media is not. Anything
 * else (`/css2?family=…`, `/?style=…`) may be a stylesheet, so it is fetched
 * with the render-critical ceiling and re-checked against its real
 * Content-Type before it is stored.
 */
function mayBeRenderCriticalUrl( url: string ): boolean {
	try {
		const { pathname } = new URL( url );
		if ( RENDER_CRITICAL_EXTENSION_RE.test( pathname ) ) return true;
		return ! MEDIA_EXTENSION_RE.test( pathname ) && ! looksLikeVideoOrAudioUrl( url );
	} catch {
		return false;
	}
}

export interface CapturedResourceEntry {
	path: string;
	contentType: string;
}

export interface CapturedResourceFailure {
	url: string;
	error: string;
}

/** The recorded failure of a dependency the source answered without a body. */
export const EMPTY_RESOURCE_BODY = 'render dependency response body is empty';

export interface CapturedResourceManifest {
	version: 1;
	resources: Record< string, CapturedResourceEntry >;
	failures: CapturedResourceFailure[];
	/** Renditions deliberately represented by another URL, not failed downloads. */
	omissions?: Array< { url: string; representative: string; reason: 'redundant-srcset-rendition' } >;
	/** Files the browser drew in a responsive image slot at the widths a copy is compared at. */
	selected?: string[];
	/** Maximum CSS box width at which a fresh 1x probe selected each URL. */
	selectedWidths?: Record<string, number>;
	/** Measured boxes transferred to an acquired srcset fallback when the selected file was unavailable. */
	coverageWidths?: Record<string, number>;
}

export interface CapturedResourceReplay {
	path: string;
	contentType: string;
	headers: Record< string, string >;
}

interface CapturedResourceReplayMetadata {
	/** RFC 9111 §4.1 secondary key; undefined values mean the header was absent. */
	requestHeaders: Record< string, string | undefined >;
	expiresAt: number;
	headers: Record< string, string >;
}

/** RFC 9111 §4.2.2: a heuristic lifetime is 10% of the time since Last-Modified. */
const HEURISTIC_FRESHNESS_FRACTION = 0.1;

function cacheControlSeconds( cacheControl: string, directive: string ): number | undefined {
	const match = cacheControl.match( new RegExp( `(?:^|,)\\s*${ directive }\\s*=\\s*"?(\\d+)`, 'i' ) );
	return match ? Number( match[ 1 ] ) : undefined;
}

/**
 * The request headers a Vary secondary key is recorded from. `headers()` omits
 * headers the network stack adds (for example the `Accept` Chromium sends for
 * images), while replay matches the routed request's full headers; record the
 * same view, or nothing when it is unavailable so Vary'd responses fail closed.
 */
async function replayRequestHeaders( response: Response, headers: Record< string, string > ): Promise< Record< string, string > | undefined > {
	if ( ! headers.vary ) return {};
	return response.request().allHeaders().catch( orElse< Record< string, string > | undefined >( undefined ) );
}

/**
 * Whether a response may be replayed from a shared cache across routes, and
 * until when (RFC 9111 §3 storability, §4.2.1 freshness lifetime).
 */
function replayableResponseMetadata(
	status: number,
	headers: Record< string, string >,
	requestHeaders?: Record< string, string >
): CapturedResourceReplayMetadata | undefined {
	const cacheControl = headers[ 'cache-control' ] ?? '';
	if (
		status !== 200 ||
		/(?:^|,)\s*(?:no-cache|no-store|private)(?:\s*(?:,|$)|\s*=)/i.test( cacheControl ) ||
		headers[ 'set-cookie' ]
	) {
		return undefined;
	}
	const now = Date.now();
	const age = Number( headers.age ?? 0 );
	const responseAge = Number.isFinite( age ) ? age : 0;
	const maxAge =
		cacheControlSeconds( cacheControl, 's-maxage' ) ??
		cacheControlSeconds( cacheControl, 'max-age' );
	const date = Date.parse( headers.date ?? '' );
	const responseDate = Number.isFinite( date ) ? date : now;
	const expires = Date.parse( headers.expires ?? '' );
	const lastModified = Date.parse( headers[ 'last-modified' ] ?? '' );
	// Freshness lifetime, s-maxage → max-age → Expires → heuristic (§4.2.1).
	let lifetimeMs = Number.NaN;
	if ( maxAge !== undefined ) {
		lifetimeMs = maxAge * 1000;
	} else if ( headers.expires !== undefined ) {
		// An unparseable Expires means already expired (§5.3).
		lifetimeMs = expires - responseDate;
	} else if ( Number.isFinite( lastModified ) && lastModified < responseDate ) {
		lifetimeMs = ( responseDate - lastModified ) * HEURISTIC_FRESHNESS_FRACTION;
	}
	const expiresAt = now + lifetimeMs - responseAge * 1000;
	if ( ! Number.isFinite( expiresAt ) || expiresAt <= now ) return undefined;

	const vary = ( headers.vary ?? '' )
		.split( ',' )
		.map( ( value ) => value.trim().toLowerCase() )
		.filter( Boolean );
	if ( vary.some( ( value ) => value === '*' || value === 'cookie' ) ) return undefined;
	// Content-coding negotiation does not matter for decoded replay bodies.
	// Preserve the existing Origin handling (CORS response headers are replayed).
	const secondaryKey = vary.filter( value => ! [ 'accept-encoding', 'available-dictionary', 'origin' ].includes( value ) );
	// Direct fetches do not expose their complete outgoing headers: fail closed
	// rather than mistake an unknown value for an absent header.
	if ( secondaryKey.length && ! requestHeaders ) return undefined;

	return {
		requestHeaders: Object.fromEntries( secondaryKey.map( name => [ name, requestHeaders?.[ name ] ] ) ),
		expiresAt,
		headers: Object.fromEntries(
			Object.entries( headers ).filter( ( [ name ] ) => REPLAY_RESPONSE_HEADERS.has( name ) )
		),
	};
}

async function responseBodyWithTimeout(
	response: Response,
	timeoutMs: number = CAPTURED_RESOURCE_TIMEOUT_MS
): Promise< Buffer > {
	let timeout: ReturnType< typeof setTimeout > | undefined;
	try {
		return await Promise.race( [
			response.body(),
			new Promise< never >( ( _, reject ) => {
				timeout = setTimeout(
					() => reject( new Error( `resource body timed out after ${ timeoutMs }ms` ) ),
					timeoutMs
				);
			} ),
		] );
	} finally {
		if ( timeout ) clearTimeout( timeout );
	}
}

/**
 * A browser hands over a font declared as text or JSON decoded to UTF-8, with
 * every invalid byte replaced: the file is damaged although the page drew it.
 */
function decodedFontBody( resourceType: string, body: Buffer ): boolean {
	return resourceType === 'font' && body.includes( '\uFFFD' ) && ! resourceContentType( body, 'font' );
}

function pathWithin( root: string, candidate: string ): boolean {
	const rel = relative( resolve( root ), resolve( candidate ) );
	return rel === '' || ( ! rel.startsWith( `..${ sep }` ) && rel !== '..' );
}

/**
 * A redirected request's own `url()` is the POST-redirect target: the server
 * responded with a redirect and Playwright created a NEW Request for the
 * target, linked back via `redirectedFrom()`. The document only ever
 * referenced the FIRST url in that chain — that is the identity a rewrite
 * must match and the local path must derive from, not a transport detail
 * like a session-gated origin's private-variant path. Walk back to it,
 * bounded by the same redirect cap safeFetch enforces; fall back to
 * `fallback` if the request has no redirect chain (the common case) or a
 * hop's url is unparseable.
 */
function originRequestUrl( request: Request, fallback: URL ): URL {
	let current = request;
	for ( let hop = 0; hop < MAX_REDIRECTS; hop++ ) {
		const previous = current.redirectedFrom?.();
		if ( ! previous ) break;
		current = previous;
	}
	try {
		return new URL( current.url() );
	} catch {
		return fallback;
	}
}

/** Leaves room under the 255-byte name limit for the content hash `uniqueAssetPath` may add. */
const MAX_SEGMENT_BYTES = 240;

function resourcePath( url: URL, contentType = '', sourceOrigin?: string ): string {
	let pathname: string;
	try {
		pathname = decodeURIComponent( url.pathname );
	} catch {
		pathname = url.pathname;
	}
	const cleanPath = pathname.replace( /^\/+/, '' );
	if ( ! cleanPath || cleanPath.split( /[\\/]/ ).includes( '..' ) ) {
		throw new Error( 'resource URL does not resolve to a safe file path' );
	}
	const querySuffix = url.search
		? `-${ createHash( 'sha256' ).update( url.search ).digest( 'hex' ).slice( 0, 12 ) }`
		: '';
	const extension = new Map( [
		[ 'video/mp4', '.mp4' ],
		[ 'video/webm', '.webm' ],
		[ 'video/ogg', '.ogv' ],
		[ 'audio/mpeg', '.mp3' ],
		[ 'audio/ogg', '.ogg' ],
		[ 'audio/wav', '.wav' ],
		[ 'image/avif', '.avif' ],
		[ 'image/gif', '.gif' ],
		[ 'image/jpeg', '.jpg' ],
		[ 'image/png', '.png' ],
		[ 'image/svg+xml', '.svg' ],
		[ 'image/webp', '.webp' ],
		[ 'text/css', '.css' ],
	] ).get( contentType.split( ';', 1 )[ 0 ].trim().toLowerCase() );
	// CDNs can transcode a URL ending in .png to WebP, and build pipelines serve
	// compiled CSS from `.scss`/`.less`/`.php` names. Store the response under
	// its declared format so a static server supplies a matching MIME type
	// offline; standards-mode browsers ignore a stylesheet that is not text/css.
	const pathWithSuffix = /\.[a-z0-9]+$/i.test( cleanPath )
		? cleanPath.replace( /(\.[a-z0-9]+)$/i, `${ querySuffix }${ extension ?? '$1' }` )
		: undefined;
	const fullPath =
		pathWithSuffix ??
		( extension
			? `${ cleanPath }${ querySuffix }${ extension }`
			: `${ cleanPath }${ querySuffix }` );
	// A URL segment can exceed the filesystem's name limit, as image proxy tokens do.
	const path = fullPath.split( '/' ).map( segment => boundFilename( segment, segment, MAX_SEGMENT_BYTES ) ).join( '/' );
	return sourceOrigin && url.origin !== sourceOrigin
		? `external/${ createHash( 'sha256' )
				.update( url.origin )
				.digest( 'hex' )
				.slice( 0, 16 ) }/${ path }`
		: path;
}

const EXTERNAL_PASSIVE_RESOURCE_TYPES = new Set( [ 'stylesheet', 'font', 'image', 'media' ] );

function canonicalContentType( contentType: string ): string {
	const normalized = contentType.trim().toLowerCase();
	return {
		woff2: 'font/woff2',
		'application/font-woff2': 'font/woff2',
		'application/x-font-woff2': 'font/woff2',
		'application/font-woff': 'font/woff',
		'application/x-font-woff': 'font/woff',
		'application/font-ttf': 'font/ttf',
		'application/x-font-ttf': 'font/ttf',
		'application/font-otf': 'font/otf',
		'application/x-font-otf': 'font/otf',
	}[ normalized ] ?? contentType;
}

/**
 * External documents referenced by SVG `<use>` (`href`, or the legacy
 * `xlink:href`), as authored but without the fragment that picks a symbol:
 * one sprite file serves every `#id` in it. A same-document `#id` is not a
 * dependency, and browsers never render a cross-origin `<use>` target, so
 * neither is returned.
 */
export function svgUseDocumentReferences( $: cheerio.CheerioAPI, documentUrl: string ): string[] {
	const references = new Set< string >();
	$( 'use' ).each( ( _, element ) => {
		const node = $( element );
		const reference = ( node.attr( 'href' ) ?? node.attr( 'xlink:href' ) ?? '' )
			.trim()
			.replace( /#.*$/, '' );
		if ( ! reference ) return;
		try {
			const url = new URL( reference, documentUrl );
			if ( /^https?:$/.test( url.protocol ) && url.origin === new URL( documentUrl ).origin )
				references.add( reference );
		} catch {
			// An invalid reference renders nothing in the source either.
		}
	} );
	return [ ...references ];
}

/**
 * The picture each SVG `<image>` names, through `href` or the legacy
 * `xlink:href`. The parser keeps one of the two: whichever is written last.
 */
export function svgImageReferences( $: cheerio.CheerioAPI ): string[] {
	return $( 'image' ).toArray()
		.map( element => ( $( element ).attr( 'href' ) ?? $( element ).attr( 'xlink:href' ) ?? '' ).trim() )
		.filter( reference => reference && ! /^(?:#|data:|blob:)/i.test( reference ) );
}

export function isAudioLink( reference: string, documentUrl: string ): boolean {
	try {
		const url = new URL( reference.replace( /&amp;/g, '&' ), documentUrl );
		return /^https?:$/.test( url.protocol ) && /\.(?:mp3|ogg|wav)$/i.test( url.pathname );
	} catch {
		return false;
	}
}

/** Linked documents are downloads, not navigable HTML routes. */
export function isDocumentDownloadLink( reference: string, documentUrl: string ): boolean {
	try {
		const url = new URL( reference.replace( /&amp;/g, '&' ), documentUrl );
		return /^https?:$/.test( url.protocol ) && /\.(?:pdf|docx?)$/i.test( url.pathname );
	} catch {
		return false;
	}
}

export class CapturedResourceStore {
	private readonly origin: string;
	private readonly resourceDir: string;
	private readonly manifestPath: string;
	private readonly manifest: CapturedResourceManifest;
	private readonly captures = new Map< string, Promise< void > >();
	private readonly replayCaptures = new Map< string, Promise< void > >();
	private readonly browserLoadedResources = new Set< string >();
	// Image responses arrive before serialization reveals their srcset family.
	// Keep the response handle, not another stored/budgeted rendition's bytes.
	private readonly deferredImages = new Map< string, Response >();
	private readonly pageImages = new WeakMap< Page, Set< Response > >();
	private readonly explicitDependencies = new Set< string >();
	private readonly pageCaptures = new WeakMap< Page, Set< Promise< void > > >();
	private readonly listeners = new WeakMap< Page, ( response: Response ) => void >();
	// Browser identity of an observed page, and the stylesheet bytes that page loaded.
	private readonly pageProfiles = new WeakMap< Page, string >();
	private readonly pageStylesheets = new WeakMap< Page, Map< string, Promise< Buffer | undefined > > >();
	// Profile whose browser response owns a stored url; absent means the default identity.
	private readonly resourceOwners = new Map< string, string >();
	private readonly uncacheableReplayUrls = new Set<string>();
	private markUncacheableReplay(url: string): void {
		if (this.uncacheableReplayUrls.size < 10000) this.uncacheableReplayUrls.add(url);
	}
	private readonly replayMetadata = new Map< string, CapturedResourceReplayMetadata >();
	private readonly replayResources = new Map<
		string,
		{ path: string; contentType: string }
	>();
	// The caller (below) decides maxBytes/timeoutMs PER CALL — a resource-kind
	// and remaining-budget aware ceiling (see `resourceByteCeiling`), not a
	// single constant baked into this function — so this seam stays a thin
	// forward to `safeFetch` with whatever bound was chosen for that resource.
	private readonly fetchMedia: (
		url: string,
		maxBytes: number,
		timeoutMs: number
	) => Promise< SafeFetchResult >;
	// sha256 of each body written this run → where it was written.
	private readonly storedContent = new Map<
		string,
		{ manifestPath: string; destination: string; contentType: string }
	>();
	// Manifest-relative path written this run → sha256 of the body stored there.
	private readonly storedPaths = new Map< string, string >();
	private replayDir?: string;
	private replayBytes = 0;
	private capturedBytes = 0;
	private readonly totalByteLimit: number;
	// The render-critical reserve is a slice of the run budget (an eighth, at
	// most MAX_CAPTURED_RENDER_CRITICAL_RESERVED_BYTES); media spends the rest.
	private readonly mediaByteLimit: number;
	private readonly resolvedSrcsetImages = new Set< string >();
	// Like collectAssets, keep shared fallbacks out of unrelated srcset families.
	// Ownership spans documents: a later route can invalidate an earlier alias.
	private readonly imgFallbackRepresentatives = new Map< string, Set< string > >();

	constructor(
		outputDir: string,
		sourceUrl: string,
		// A source gated behind an entry-URL-only session (the URL carries a
		// token, the origin answers with Set-Cookie) requires that cookie for
		// EVERY asset, not just the navigated document — video and poster URLs
		// referenced in the DOM are fetched independently here, never through
		// the browser that holds the session. Without it every such asset
		// 403s, which used to surface as "never captured" rather than an
		// authentication failure.
		fetchMedia: (
			url: string,
			maxBytes: number,
			timeoutMs: number
		) => Promise< SafeFetchResult > = ( url, maxBytes, timeoutMs ) =>
			safeFetch( url, {
				category: 'subresource',
				attribution: { phase: 'media' },
				maxBytes,
				timeoutMs,
				// A resource allowed more than the flat timeout is large media. A
				// video that arrives slower than the assumed throughput is still
				// arriving: only a stall, or the hard ceiling, ends it.
				...( timeoutMs > CAPTURED_RESOURCE_TIMEOUT_MS
					? { body: { idleMs: CAPTURED_MEDIA_IDLE_MS, maxMs: CAPTURED_RESOURCE_TIMEOUT_CEILING_MS } }
					: {} ),
				headers: resourceRequestHeaders( url ),
				headersForOrigin: async ( origin ) => {
					const cookie = await sourceSessionCookieHeader( origin );
					return cookie ? { cookie } : undefined;
				},
			} ),
		totalByteLimit: number = MAX_CAPTURED_RESOURCE_TOTAL_BYTES
	) {
		this.totalByteLimit = totalByteLimit;
		this.mediaByteLimit = totalByteLimit - Math.min( MAX_CAPTURED_RENDER_CRITICAL_RESERVED_BYTES, Math.floor( totalByteLimit / 8 ) );
		this.origin = new URL( sourceUrl ).origin;
		this.resourceDir = resolve( outputDir, 'resources' );
		this.manifestPath = resolve( outputDir, 'resources', 'manifest.json' );
		this.manifest = this.loadManifest();
		this.fetchMedia = fetchMedia;
	}

	observe( page: Page, options: { replayOnly?: boolean; profile?: string } = {} ): void {
		const pending = new Set< Promise< void > >();
		this.pageCaptures.set( page, pending );
		const images = new Set< Response >();
		this.pageImages.set( page, images );
		const profile = options.replayOnly ? undefined : options.profile;
		const stylesheets = new Map< string, Promise< Buffer | undefined > >();
		if ( profile ) {
			this.pageProfiles.set( page, profile );
			this.pageStylesheets.set( page, stylesheets );
		}
		const listener = ( response: Response ) => {
			if ( ! options.replayOnly && response.request().resourceType() === 'image' ) images.add( response );
			if ( profile ) this.recordPageStylesheet( stylesheets, response );
			const capture = options.replayOnly ? this.captureForReplay( response ) : this.capture( response, true, profile );
			pending.add( capture );
			void capture.finally( () => pending.delete( capture ) );
		};
		this.listeners.set( page, listener );
		page.on?.( 'response', listener );
	}

	private recordPageStylesheet( stylesheets: Map< string, Promise< Buffer | undefined > >, response: Response ): void {
		try {
			const request = response.request();
			if ( request.resourceType() !== 'stylesheet' || ( request.method?.() ?? 'GET' ) !== 'GET' ) return;
			if ( response.status() < 200 || response.status() >= 300 ) return;
			const url = originRequestUrl( request, new URL( response.url() ) ).href;
			if ( ! stylesheets.has( url ) ) stylesheets.set( url, response.body().catch( orElse( undefined ) ) );
		} catch {
			// A response without a usable url or request has no profile variant.
		}
	}

	/** Read the stylesheet bytes this render observed, including subframe requests. */
	async readPageStylesheet( page: Page, url: string ): Promise<string | undefined> {
		return ( await this.pageStylesheets.get( page )?.get( url ) )?.toString( 'utf8' ) ?? this.storedText( url );
	}

	/**
	 * Point a serialized document's stylesheet links at the bytes its own page
	 * loaded. A source can serve one stylesheet url differently per browser
	 * identity (a font service hands a phone identity other face binaries), and
	 * the store keeps one response per url: without this, every profile's
	 * document would render with whichever identity's response arrived first.
	 * A differing response is stored under a profile-qualified key of the same
	 * url, so export localizes it as that document's own stylesheet.
	 */
	async withProfileStylesheets( page: Page, html: string, baseUrl: string ): Promise< string > {
		const profile = this.pageProfiles.get( page );
		const stylesheets = this.pageStylesheets.get( page );
		if ( ! profile || ! stylesheets?.size ) return html;
		const replacements = new Map< string, string >();
		for ( const [ tag ] of html.matchAll( /<link\b[^>]*>/gi ) ) {
			if ( replacements.has( tag ) ) continue;
			const link = cheerio.load( tag, undefined, false )( 'link' );
			const href = link.attr( 'href' );
			if ( ! href || ! ( link.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ ).includes( 'stylesheet' ) ) continue;
			let url: URL;
			try { url = new URL( href, baseUrl ); } catch { continue; }
			url.hash = '';
			const key = await this.profileStylesheet( url.href, profile, stylesheets );
			if ( key ) replacements.set( tag, tag.replace( /(\shref\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i, ( _, prefix: string ) => `${ prefix }"${ key.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ) }"` ) );
		}
		return replacements.size ? html.replace( /<link\b[^>]*>/gi, tag => replacements.get( tag ) ?? tag ) : html;
	}

	/** The profile-qualified key holding this page's bytes for `url`, when they differ from the stored response. */
	private async profileStylesheet( url: string, profile: string, stylesheets: Map< string, Promise< Buffer | undefined > > ): Promise< string | undefined > {
		const loaded = stylesheets.get( url );
		if ( ! loaded ) return undefined;
		await this.captures.get( url );
		const stored = this.manifest.resources[ url ];
		if ( ! stored || ( this.resourceOwners.get( url ) ?? DEFAULT_RESOURCE_PROFILE ) === profile ) return undefined;
		const body = await loaded;
		if ( ! body ) return undefined;
		try {
			if ( readFileSync( resolve( this.resourceDir, stored.path.replace( /^resources\//, '' ) ) ).equals( body ) ) return undefined;
			const key = profileStylesheetKey( url, profile );
			if ( ! this.manifest.resources[ key ] ) {
				const relativePath = resourcePath( new URL( url ), stored.contentType, this.origin );
				const destination = resolve( this.resourceDir, relativePath );
				if ( ! pathWithin( this.resourceDir, destination ) ) return undefined;
				this.storeBody( key, body, relativePath, destination, stored.contentType, true );
				this.captures.set( key, Promise.resolve() );
			}
			return key;
		} catch {
			// An unreadable or over-budget variant leaves the document on the stored response.
			return undefined;
		}
	}

	/** True when bytes for `url` are already stored. */
	has( url: string ): boolean {
		return Boolean( this.manifest.resources[ url ] );
	}

	/** Stored text for `url`, when its bytes were captured. */
	storedText( url: string ): string | undefined {
		const stored = this.manifest.resources[ url ];
		if ( ! stored ) return undefined;
		try {
			return readFileSync( resolve( this.resourceDir, stored.path.replace( /^resources\//, '' ) ), 'utf8' );
		} catch {
			return undefined;
		}
	}

	/** Probe responsive slots at fidelity widths without Chromium's larger-image cache reuse. */
	async captureSelectedSrcsets( page: Page, contextOptions: Parameters<typeof createSourceContext>[1] = {}, traffic?: Parameters<typeof createSourceContext>[2] ): Promise< void > {
		if ( ! await page.locator( 'img[srcset],picture img' ).count() ) return;
		const original = page.viewportSize();
		const browser = page.context().browser();
		if ( ! original || ! browser ) return;
		const scroll = await page.evaluate( () => ( { x: scrollX, y: scrollY } ) );
		// Measuring resizes the live page, so widths are read in turn; each
		// width's probe runs in its own context, so the probes run together.
		const probes: { width: number; base: string; pending: string[] }[] = [];
		// Widths measured before a failure are already marked resolved; probe them.
		let measureError: unknown;
		try {
			const standardWidths = [ 390, 768, 1440 ];
			const coverageWidths = [ 600, 1024, 1280, 1600, 1728, 1920 ];
			let hasOversizedSrcset = false;
			for ( const width of [ ...standardWidths, ...coverageWidths ] ) {
				const coverageProbe = ! standardWidths.includes( width );
				if ( coverageProbe && ! hasOversizedSrcset ) break;
				await page.setViewportSize( { width, height: original.height } );
				const fixture = await page.evaluate( async ( { ceiling, coverageProbe } ) => {
					await new Promise<void>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) );
					const images = Array.from( document.querySelectorAll<HTMLImageElement>( 'img[srcset],picture img' ) );
					const html: string[] = [];
					// Capture and source bookkeeping attributes never affect selection,
					// and per-route values would hide an image already resolved.
					// Resolved references name the same file on every route, so an image
					// shared across routes yields one fixture. Candidate URLs run to
					// whitespace and may contain commas (/w_147,h_77/).
					const resolveSrcset = ( value: string ) => {
						const candidates: string[] = [];
						for ( let index = 0; index < value.length; ) {
							while ( index < value.length && /[\s,]/.test( value[ index ]! ) ) index++;
							let end = index;
							while ( end < value.length && ! /\s/.test( value[ end ]! ) ) end++;
							if ( end === index ) break;
							let url = value.slice( index, end ), descriptor = '';
							if ( url.endsWith( ',' ) ) url = url.replace( /,+$/, '' );
							else {
								const next = value.indexOf( ',', end );
								descriptor = value.slice( end, next < 0 ? value.length : next ).trim();
								end = next < 0 ? value.length : next;
							}
							candidates.push( `${ new URL( url, document.baseURI ).href }${ descriptor ? ` ${ descriptor }` : '' }` );
							index = end;
						}
						return candidates.join( ', ' );
					};
					const clean = < T extends Element >( element: T ) => {
						for ( const attribute of Array.from( element.attributes ) ) {
							if ( attribute.name.startsWith( 'on' ) || attribute.name.startsWith( 'data-' ) ) element.removeAttribute( attribute.name );
							// An empty src requests nothing; resolving it would name the page.
							else if ( attribute.name === 'src' && attribute.value.trim() ) attribute.value = new URL( attribute.value, document.baseURI ).href;
							else if ( attribute.name === 'srcset' ) attribute.value = resolveSrcset( attribute.value );
						}
						return element;
					};
					const advertisesOversized = ( image: HTMLImageElement ) =>
						[ image, ...( image.parentElement?.tagName === 'PICTURE' ? image.parentElement.querySelectorAll( 'source' ) : [] ) ].some( node =>
							[ ...( node.getAttribute( 'srcset' ) ?? '' ).matchAll( /\s(\d+)w\b/g ) ].some( match => Number( match[ 1 ] ) > ceiling ) );
					let oversized = false;
					for ( const image of images ) {
						// Extra probes only measure images that advertise oversized files.
						if ( coverageProbe && ! advertisesOversized( image ) ) continue;
						// Lazy galleries may only lay out their small slots when visible.
						image.scrollIntoView( { block: 'center', behavior: 'instant' } );
						await new Promise<void>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) );
						oversized ||= advertisesOversized( image );
						const copy = clean( image.cloneNode( false ) as HTMLImageElement );
						copy.removeAttribute( 'style' );
						copy.style.cssText = `display:block;width:${ image.getBoundingClientRect().width }px;height:auto`;
						const picture = document.createElement( 'picture' );
						if ( image.parentElement?.tagName === 'PICTURE' ) {
							for ( const source of image.parentElement.querySelectorAll( 'source' ) ) picture.append( clean( source.cloneNode( true ) as Element ) );
						}
						picture.append( copy );
						html.push( picture.outerHTML );
					}
					return { base: document.baseURI, html, oversized };
				}, { ceiling: MAX_PORTABLE_MEDIA_DIMENSION, coverageProbe } );
				hasOversizedSrcset ||= fixture.oversized;
				if ( ! fixture.html.length ) {
					if ( !coverageProbe ) break;
					continue;
				}
				// Shared chrome repeats on every route and profile: probe each image once per width.
				const pending = fixture.html.filter( html => ! this.resolvedSrcsetImages.has( JSON.stringify( [ width, html ] ) ) );
				if ( ! pending.length ) continue;
				for ( const html of pending ) this.resolvedSrcsetImages.add( JSON.stringify( [ width, html ] ) );
				probes.push( { width, base: fixture.base, pending } );
			}
		} catch ( error ) {
			measureError = error;
		} finally {
			await page.setViewportSize( original );
			await page.evaluate( position => window.scrollTo( { left: position.x, top: position.y, behavior: 'instant' } ), scroll );
		}
		const storageState = probes.length ? await page.context().storageState() : undefined;
		const settled = await Promise.allSettled( probes.map( async ( { width, base, pending } ) => {
			// A fresh context per width: a shared memory cache would serve the
			// next width's renditions without the network responses capture records.
			const context = await createSourceContext( browser, { ...contextOptions, viewport: { width, height: original.height }, deviceScaleFactor: 1, storageState }, traffic );
			try {
				const probe = await context.newPage();
				this.observe( probe );
				await probe.setContent( `<base href="${ base.replaceAll( '&', '&amp;' ).replaceAll( '"', '&quot;' ) }"><meta name="viewport" content="width=device-width">${ pending.join( '' ) }` );
				for ( const image of await probe.locator( 'img' ).all() ) {
					await image.scrollIntoViewIfNeeded( { timeout: 2000 } ).catch( orElse( undefined ) );
					await image.evaluate( image => Promise.race( [
						( image as HTMLImageElement ).decode().catch( () => undefined ),
						new Promise<void>( resolve => setTimeout( resolve, 2000 ) ),
					] ) );
				}
				const drawn = await probe.locator( 'img' ).evaluateAll( images => images.map( image => ( {
					url: ( image as HTMLImageElement ).currentSrc, width: image.getBoundingClientRect().width,
				} ) ) );
				const selectedWidths = this.manifest.selectedWidths ??= {};
				for ( const { url, width } of drawn ) if ( /^https?:/i.test( url ) ) {
					selectedWidths[ url ] = Math.max( selectedWidths[ url ] ?? 0, width );
				}
				this.manifest.selected = [ ...new Set( [ ...this.manifest.selected ?? [], ...Object.keys( selectedWidths ) ] ) ].sort();
				await this.settle( probe );
			} finally { await context.close(); }
		} ) );
		const failed = measureError ?? settled.find( ( result ): result is PromiseRejectedResult => result.status === 'rejected' )?.reason;
		// failure-class: operational
		if ( failed ) throw failed;
	}

	async settle( page: Page ): Promise< void > {
		const listener = this.listeners.get( page );
		if ( listener ) page.off?.( 'response', listener );
		await Promise.all( this.pageCaptures.get( page ) ?? [] );
		await this.captureDeferredImages( this.pageImages.get( page ) );
		this.pageImages.delete( page );
	}

	async flush(): Promise< void > {
		try {
			await this.captureDeferredImages();
			await Promise.all( [ ...this.captures.values(), ...this.replayCaptures.values() ] );
			mkdirSync( dirname( this.manifestPath ), { recursive: true } );
			// Response completion order is not part of the URL index on disk.
			const resources = Object.fromEntries( Object.keys( this.manifest.resources ).sort().map( url => [ url, this.manifest.resources[ url ] ] ) );
			writeFileSync( this.manifestPath, `${ JSON.stringify( { ...this.manifest, resources }, null, 2 ) }\n` );
		} finally {
			if ( this.replayDir ) rmSync( this.replayDir, { recursive: true, force: true } );
		}
	}

	getReplayableResponse( url: string, resourceType: string, requestHeaders: Record< string, string > = {}, report?: ( outcome: import('../source-request-governor.js').SourceReplayOutcome ) => void ): CapturedResourceReplay | undefined {
		const miss = (reason: 'type_not_replayable' | 'no_entry' | 'vary_mismatch' | 'stale' | 'uncacheable') => { report?.(`miss:${reason}`); return undefined; };
		if ( ! REPLAYABLE_RESOURCE_TYPES.has( resourceType ) && ! isPrefetch( resourceType, requestHeaders ) ) return miss('type_not_replayable');
		// Image requests can retain an SVG fragment that response.url() omits.
		if ( resourceType === 'image' ) url = url.split( '#', 1 )[ 0 ];
		const resource = this.replayResources.get( url );
		const metadata = this.replayMetadata.get( url );
		if (!resource || !metadata) return miss(this.uncacheableReplayUrls.has(url) || this.browserLoadedResources.has(url) || this.manifest.resources[url] ? 'uncacheable' : 'no_entry');
		if (metadata.expiresAt <= Date.now()) return miss('stale');
		if (Object.entries(metadata.requestHeaders).some(([name, value]) => requestHeaders[name] !== value)) return miss('vary_mismatch');
		if (!existsSync(resource.path)) return miss('no_entry');
		report?.('hit');
		return { ...resource, headers: metadata.headers };
	}

	/**
	 * Capture a serialized document's render dependencies. With `deferMedia`,
	 * media elements (img/source/video/audio sources, srcset candidates,
	 * posters) and metadata images are reported instead of downloaded, unless
	 * already captured; stylesheets, fonts and other dependencies still capture.
	 */
	async captureDomDependencies( html: string, documentUrl: string, options: { deferMedia?: ( url: string ) => void; references?: readonly string[] } = {} ): Promise< void > {
		const { deferMedia } = options;
		const pending = new Map< string, string >();
		const renditions = new Map< string, string >();
		const responsiveCoverage: Array< { candidates: ReturnType<typeof srcsetCandidates>; representative: string; requiredWidth: number; byteCap: number } > = [];
		const absolute = ( reference: string, base: string ): string | undefined => {
			try {
				const url = new URL( reference.replace( /&amp;/g, '&' ), base );
				return /^https?:$/.test( url.protocol ) ? url.href : undefined;
			} catch { return undefined; }
		};
		const add = ( reference: string, baseUrl: string, blockable = false, upgradable = false ) => {
			if ( ! reference || reference.startsWith( 'data:' ) || reference.startsWith( '#' ) ) return;
			try {
				const url = new URL( reference.replace( /&amp;/g, '&' ), baseUrl );
				if ( url.protocol !== 'http:' && url.protocol !== 'https:' ) return;
				// Responses actually captured by Chromium take precedence (for example,
				// an explicitly allowed insecure resource). The fallback crawler must
				// not turn blocked active mixed content into a same-origin resource.
				// Loopback/localhost are potentially trustworthy even over HTTP.
				const trustworthy = url.hostname === 'localhost' || url.hostname.endsWith( '.localhost' ) ||
					url.hostname === '[::1]' || /^127\./.test( url.hostname );
				// Chromium upgrades ordinary image/audio/video element sources,
				// but blocks those same sources when addressed by an IP literal.
				const ipLiteral = url.hostname.startsWith( '[' ) || /^\d+\.\d+\.\d+\.\d+$/.test( url.hostname );
				if ( blockable && ( ! upgradable || ipLiteral ) && this.origin.startsWith( 'https:' ) &&
					url.protocol === 'http:' && ! trustworthy && ! this.browserLoadedResources.has( url.href ) ) {
					// A manifest from an earlier run is not evidence of a browser load.
					delete this.manifest.resources[ url.href ];
					const error = 'mixed-content: HTTP subresource blocked on an HTTPS document';
					if ( ! this.manifest.failures.some( failure => failure.url === url.href && failure.error === error ) )
						this.manifest.failures.push( { url: url.href, error } );
					return;
				}
				pending.set( url.href, url.href );
				this.explicitDependencies.add( url.href );
				// A later route/CSS dependency can require an earlier alias's own bytes.
				if ( this.manifest.omissions?.some( omission => omission.url === url.href ) ) {
					delete this.manifest.resources[ url.href ];
					this.manifest.omissions = this.manifest.omissions.filter( omission => omission.url !== url.href );
				}
			} catch {
				// Invalid browser values are removed by export's render-dependency pass.
			}
		};
		const collect = ( content: string, baseUrl: string, cssOnly = false ) => {
			const $ = cheerio.load( content );
			$(
				'img[src],img[srcset],source[src],source[srcset],video[src],audio[src],video[poster]'
			).each( ( _, element ) => {
				const node = $( element );
				if ( deferMedia ) {
					for ( const reference of [ ...srcsetCandidates( node.attr( 'srcset' ) ?? '' ).map( candidate => candidate.url ), node.attr( 'src' ) ?? '', node.attr( 'poster' ) ?? '' ] ) {
						const url = reference.trim() && ! reference.startsWith( 'data:' ) ? absolute( reference, baseUrl ) : undefined;
						if ( url && ! this.manifest.resources[ url ] ) deferMedia( url );
					}
					return;
				}
				// A srcset declares renditions of one image even when the URL
				// filenames differ (and cannot be grouped by CDN URL syntax).
				// Each picture source gets its own decision: media/type branches
				// can be genuinely art-directed and must not collapse together.
				const candidates = srcsetCandidates( node.attr( 'srcset' ) ?? '' );
				const representative = portableSrcsetRepresentative( candidates );
				const target = representative && absolute( representative.url, baseUrl );
				if ( target ) {
					add( target, baseUrl, true );
					const requiredWidth = Math.max( 0, ...candidates.filter( candidate => candidate.size > MAX_PORTABLE_MEDIA_DIMENSION && ! candidate.density )
						.map( candidate => this.manifest.selectedWidths?.[ absolute( candidate.url, baseUrl ) ?? '' ] ?? 0 ) );
					if ( requiredWidth ) responsiveCoverage.push( {
						candidates: candidates.flatMap( candidate => {
							const url = absolute( candidate.url, baseUrl );
							return url ? [ { ...candidate, url } ] : [];
						} ),
						representative: target, requiredWidth,
						byteCap: candidates.filter( candidate => !candidate.density && candidate.size <= MAX_PORTABLE_MEDIA_DIMENSION ).length > 1
							? MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES : MAX_PORTABLE_MEDIA_BYTES,
					} );
					const references = candidates.map( candidate => candidate.url );
					// A fallback outside the candidate list is only a rendition while
					// every img using it agrees on the representative. Shared lazy
					// placeholders must retain their own bytes, even on later routes.
					const fallback = element.tagName === 'img' && absolute( node.attr( 'src' ) ?? '', baseUrl );
					if ( fallback && node.attr( 'src' ) && ! references.some( reference => absolute( reference, baseUrl ) === fallback ) ) {
						const owners = this.imgFallbackRepresentatives.get( fallback ) ?? new Set< string >();
						owners.add( target );
						this.imgFallbackRepresentatives.set( fallback, owners );
						if ( owners.size > 1 ) {
							renditions.delete( fallback );
							// add also removes any alias and omission seeded by an earlier document.
							add( fallback, baseUrl, true, true );
						} else references.push( fallback );
					}
					for ( const reference of references ) {
						const url = absolute( reference, baseUrl );
						if ( url && url !== target ) {
							if ( this.browserLoadedResources.has( url ) ) add( url, baseUrl, true );
							else renditions.set( url, target );
						}
					}
				}
				for ( const attribute of [ 'src', 'poster' ] ) {
					const value = node.attr( attribute );
					if ( value && ! ( target && attribute === 'src' && element.tagName === 'img' ) )
						add( value, baseUrl, true, true );
				}
			} );
			for ( const reference of svgImageReferences( $ ) ) {
				const url = deferMedia && absolute( reference, baseUrl );
				if ( ! deferMedia ) add( reference, baseUrl, true, true );
				else if ( url && ! this.manifest.resources[ url ] ) deferMedia( url );
			}
			// `references`: addresses the document names outside `href`, read like links.
			const links = $( 'a[href],area[href]' ).toArray().map( element => $( element ).attr( 'href' ) ?? '' );
			for ( const href of cssOnly ? links : [ ...links, ...( options.references ?? [] ) ] ) {
				if ( isAudioLink( href, baseUrl ) || isDocumentDownloadLink( href, baseUrl ) ||
					MEDIA_EXTENSION_RE.test( absolute( href, baseUrl )?.split( /[?#]/, 1 )[ 0 ] ?? '' ) ||
					renditions.has( absolute( href, baseUrl ) ?? '' ) ) {
					const url = deferMedia && absolute( href, baseUrl );
					if ( ! deferMedia ) add( href, baseUrl );
					else if ( url && ! this.manifest.resources[ url ] ) deferMedia( url );
				}
			}
			if ( deferMedia && ! cssOnly ) $( '[style]' ).each( ( _, element ) => {
				for ( const token of cssUrlTokens( $( element ).attr( 'style' ) ?? '' ) ) {
					if ( ! token.url.trim() || token.url.startsWith( '#' ) ) continue;
					const url = absolute( token.url, baseUrl );
					if ( url && ! this.manifest.resources[ url ] ) deferMedia( url );
				}
			} );
			for ( const reference of svgUseDocumentReferences( $, baseUrl ) ) add( reference, baseUrl, true );
			$( 'link[href]' ).each( ( _, element ) => {
				const node = $( element );
				const rel = ( node.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ );
				const as = ( node.attr( 'as' ) ?? '' ).toLowerCase();
				if (
					renditions.has( absolute( node.attr( 'href' ) ?? '', baseUrl ) ?? '' ) ||
					rel.includes( 'manifest' ) ||
					rel.includes( 'stylesheet' ) ||
					rel.some( ( value ) => /(?:^|-)icon$/.test( value ) ) ||
					( rel.includes( 'preload' ) && [ 'style', 'font', 'image', 'media' ].includes( as ) )
				)
					add( node.attr( 'href' ) ?? '', baseUrl, true );
			} );
			const css = cssOnly
				? content
				: [
						...$( 'style' )
							.map( ( _, element ) => $( element ).html() ?? '' )
							.get(),
						// Deferred mode: inline-style images (a per-member hero or
						// thumbnail background) are media, queued like <img>.
						...( deferMedia ? [] : $( '[style]' )
							.map( ( _, element ) => $( element ).attr( 'style' ) ?? '' )
							.get() ),
				  ].join( '\n' );
			// A catalog declaration is not evidence that a face is used. Fonts
			// already requested by the browser are stored by the response listener;
			// do not let fallback crawling turn unused faces into stored evidence.
			let dependencyCss: string;
			try {
				const sheet = postcss.parse( css );
				sheet.walkAtRules( rule => { if ( rule.name.toLowerCase() === 'font-face' ) rule.remove(); } );
				dependencyCss = sheet.toString();
			} catch { return; /* Malformed CSS has no reliable dependency inventory. */ }
			for ( const token of cssUrlTokens( dependencyCss ) )
				// CSS images, unlike <img src>, are blockable rather than
				// automatically upgraded mixed content; so are imports and fonts.
				add( token.url, baseUrl, true );
		};

		// Declared metadata images (JSON-LD, og:image) are few and name the
		// page's primary image; queue them before DOM candidates so the
		// dependency cap cannot crowd them out on media-heavy pages.
		for ( const image of metadataImageReferences( html ) ) {
			const url = deferMedia && absolute( image, documentUrl );
			if ( url ) { if ( ! this.manifest.resources[ url ] ) deferMedia!( url ); } else if ( ! deferMedia ) add( image, documentUrl );
		}
		collect( html, documentUrl );
		// A rolling pool: a slow resource (a large animated GIF) holds one slot,
		// not a whole batch. Stylesheets and manifests feed their own references
		// back into `pending` as they complete.
		const follow = ( url: string ) => {
			const resource = this.manifest.resources[ url ];
			if ( ! resource || ! /^(?:text\/css|application\/(?:json|manifest\+json))/i.test( resource.contentType ) ) return;
			try {
				const text = readFileSync(
					resolve( this.resourceDir, resource.path.replace( /^resources\//, '' ) ),
					'utf8'
				);
				if ( resource.contentType.toLowerCase().startsWith( 'text/css' ) ) collect( text, url, true );
				if ( /manifest\+json|application\/json/i.test( resource.contentType ) ) {
					const parsed = JSON.parse( text ) as { icons?: Array<{ src?: unknown }> };
					for ( const icon of ( Array.isArray( parsed.icons ) ? parsed.icons : [] ).slice( 0, 64 ) )
						if ( typeof icon?.src === 'string' ) add( icon.src, url, true );
				}
			} catch {
				// captureUrl records unavailable resources in the manifest.
			}
		};
		const startedAt = Date.now();
		const processed = new Set< string >();
		let stopped: string | null = null;
		const next = (): string | undefined => {
			const url = [ ...pending.keys() ].find( ( candidate ) => ! processed.has( candidate ) );
			if ( url === undefined || stopped ) return undefined;
			if ( Date.now() - startedAt >= MAX_DOM_RESOURCE_CAPTURE_MS )
				stopped = `DOM render dependency capture exceeded ${ MAX_DOM_RESOURCE_CAPTURE_MS }ms`;
			else if ( processed.size >= MAX_DOM_RESOURCE_DEPENDENCIES )
				stopped = `DOM render dependencies exceed max ${ MAX_DOM_RESOURCE_DEPENDENCIES }`;
			if ( stopped ) return undefined;
			processed.add( url );
			return url;
		};
		await new Promise< void >( ( done ) => {
			let active = 0;
			const fill = () => {
				while ( active < DOM_RESOURCE_CONCURRENCY ) {
					const url = next();
					if ( url === undefined ) break;
					active++;
					void this.captureUrl( url ).then( () => follow( url ) ).finally( () => {
						active--;
						fill();
					} );
				}
				if ( active === 0 ) done();
			};
			fill();
		} );
		// Try page-named coverage candidates before recording aliases. A source
		// response can fit capture's cap but still exceed the portable file cap.
		for ( const { candidates, representative, requiredWidth, byteCap } of responsiveCoverage ) {
			const fits = ( url: string ): boolean => {
				const path = this.manifest.resources[ url ]?.path;
				if ( !path || this.manifest.omissions?.some( omission => omission.url === url ) ) return false;
				const file = resolve( this.resourceDir, path.replace( /^resources\//, '' ) );
				const bytes = pathWithin( this.resourceDir, file ) ? statSync( file, { throwIfNoEntry: false } )?.size : undefined;
				return bytes !== undefined && bytes <= byteCap;
			};
			const kept = candidates.filter( candidate => candidate.size <= MAX_PORTABLE_MEDIA_DIMENSION && fits( candidate.url ) );
			const available = candidates.filter( candidate => candidate.url !== representative || fits( candidate.url ) );
			while ( !stopped && processed.size < MAX_DOM_RESOURCE_DEPENDENCIES && Date.now() - startedAt < MAX_DOM_RESOURCE_CAPTURE_MS ) {
				const choice = portableSrcsetRepresentative( available, requiredWidth, kept );
				if ( !choice ) break;
				add( choice.url, documentUrl, true );
				if ( !pending.has( choice.url ) ) break;
				processed.add( choice.url );
				await this.captureUrl( choice.url );
				if ( fits( choice.url ) ) {
					// If the actual selection could not even be captured, carry its
					// measured requirement on the acquired stand-in instead.
					if ( !candidates.some( candidate => candidate.size > MAX_PORTABLE_MEDIA_DIMENSION &&
						this.manifest.selectedWidths?.[ candidate.url ] && this.manifest.resources[ candidate.url ] &&
						!this.manifest.omissions?.some( omission => omission.url === candidate.url ) ) ) {
						const widths = this.manifest.coverageWidths ??= {};
						widths[ choice.url ] = Math.max( widths[ choice.url ] ?? 0, requiredWidth );
					}
					break;
				}
				available.splice( available.indexOf( choice ), 1 );
			}
		}
		// Seed export's exact-reference replacement index with the same file
		// for each retired rendition, as portable media family selection does.
		// Explicit dependencies (metadata, CSS, another source) take precedence.
		// Browser image responses alone are not independent declarations.
		for ( const [ url, representative ] of renditions ) {
			if ( this.manifest.resources[ url ] || this.explicitDependencies.has( url ) ||
				( this.imgFallbackRepresentatives.get( url )?.size ?? 0 ) > 1 ) continue;
			const resource = this.manifest.resources[ representative ];
			if ( ! resource ) continue;
			this.manifest.resources[ url ] = { ...resource };
			this.manifest.omissions ??= [];
			if ( ! this.manifest.omissions.some( omission => omission.url === url ) )
				this.manifest.omissions.push( { url, representative, reason: 'redundant-srcset-rendition' } );
		}
		if ( stopped ) this.manifest.failures.push( { url: documentUrl, error: stopped } );
	}

	/**
	 * Record bytes the capture produced itself (a still frame, say) under `url`,
	 * exactly as if they had been fetched from there, so export localizes the
	 * reference like any other captured dependency. Nothing is ever fetched from
	 * `url`. Returns false when the bytes could not be stored.
	 */
	recordGeneratedResource( url: string, body: Buffer, contentType: string ): boolean {
		if ( this.manifest.resources[ url ] ) return true;
		try {
			const relativePath = resourcePath( new URL( url ), contentType, this.origin );
			const destination = resolve( this.resourceDir, relativePath );
			if ( body.length === 0 || ! pathWithin( this.resourceDir, destination ) ) return false;
			this.reserveBytes( body.length, isRenderCriticalContentType( contentType ) );
			mkdirSync( dirname( destination ), { recursive: true } );
			writeFileSync( destination, body );
			this.manifest.resources[ url ] = {
				path: `resources/${ relativePath.replace( /\\/g, '/' ) }`,
				contentType,
			};
			this.captures.set( url, Promise.resolve() );
			return true;
		} catch {
			return false;
		}
	}

	private async captureDeferredImages( pageImages?: Set< Response > ): Promise< void > {
		const responses = [ ...this.deferredImages.entries() ].filter(
			( [ , response ] ) => ! pageImages || pageImages.has( response )
		);
		for ( const [ url ] of responses ) this.deferredImages.delete( url );
		await Promise.all( responses.map( ( [ url, response ] ) => {
			if ( this.manifest.omissions?.some( omission => omission.url === url ) ) return;
			return this.capture( response, false );
		} ) );
	}

	private capture( response: Response, deferImage = true, profile?: string ): Promise< void > {
		const request = response.request();
		const resourceType = request.resourceType();
		// Prefetches need browser-cache replay, not portable artifact ownership.
		// Apply the same freshness/Vary rules and bounded ephemeral storage as
		// external scripts; never export speculative, possibly unused responses.
		if ( resourceType === 'other' && ( request.method?.() ?? 'GET' ) === 'GET' && isPrefetch( resourceType, request.headers() ) ) {
			return this.captureReplayOnly( response, new URL( response.url() ) );
		}
		if ( ! CAPTURED_RESOURCE_TYPES.has( resourceType ) ) return Promise.resolve();

		// Only GET responses can be page resources. A POST/PUT/PATCH/DELETE response is the
		// result of an action, such as an analytics event or form submit, and a
		// static copy of the page has nothing to serve it from. `fetch()` and
		// `sendBeacon()` calls to same-origin tracking endpoints land here with
		// resource type `fetch`, and saving their reply produced files like
		// `resources/__l5e/trackevents` that importers reject as non-static.
		const method = request.method?.() ?? 'GET';
		if ( method !== 'GET' ) return Promise.resolve();

		// A 3xx response is a transport hop, not a completed resource: Playwright
		// fires a SEPARATE 'response' event (with its own Request) for the
		// redirect target, so this one contributes nothing to capture. Recording
		// it here would both log a misleading "HTTP 3xx" failure for an asset
		// that succeeds one hop later, AND — since a redirect response's own
		// url() IS the pre-redirect requested url — claim the dedupe/manifest
		// key that the terminal response below needs to write under, which
		// would silently block that later, successful capture.
		if ( response.status() >= 300 && response.status() < 400 ) return Promise.resolve();

		let resourceUrl: URL;
		try {
			resourceUrl = new URL( response.url() );
		} catch {
			return Promise.resolve();
		}
		// Preserve only passive CDN inputs in the portable artifact. Cache immutable
		// provider scripts ephemerally to restore the browser cache disabled by routing.
		if (
			resourceUrl.origin !== this.origin &&
			! EXTERNAL_PASSIVE_RESOURCE_TYPES.has( resourceType )
		) {
			if ( resourceType === 'script' && request.method() === 'GET' ) {
				return this.captureReplayOnly( response, resourceUrl );
			}
			return Promise.resolve();
		}

		// Identity for the dedupe key, manifest key, and local path is the
		// ORIGINALLY requested url — what the document references — not
		// wherever a redirect ultimately resolved it to.
		const requestedUrl = originRequestUrl( request, resourceUrl );
		const url = requestedUrl.href;
		if ( resourceType === 'image' && deferImage ) {
			this.browserLoadedResources.add( url );
			// A later viewport can select a URL an earlier route retired.
			if ( this.manifest.omissions?.some( omission => omission.url === url ) ) {
				delete this.manifest.resources[ url ];
				this.manifest.omissions = this.manifest.omissions.filter( omission => omission.url !== url );
			}
			this.deferredImages.set( url, response );
			resourceUrl.hash = '';
			return this.captureReplayOnly( response, resourceUrl );
		}
		const existing = this.captures.get( url );
		if ( existing ) return existing;

		if ( profile && profile !== DEFAULT_RESOURCE_PROFILE ) this.resourceOwners.set( url, profile );
		const capture = this.captureResponse( response, requestedUrl, resourceType ).catch(
			( error: unknown ) => {
				this.manifest.failures.push( {
					url,
					error: error instanceof Error ? error.message : String( error ),
				} );
			}
		);
		this.captures.set( url, capture );
		return capture;
	}

	/** Comparison pages warm the ephemeral cache, never portable resource ownership. */
	private captureForReplay( response: Response ): Promise< void > {
		const request = response.request();
		const headers = request.headers();
		if ( request.method() !== 'GET' || headers.range || headers.authorization ||
			( ! REPLAYABLE_RESOURCE_TYPES.has( request.resourceType() ) && ! isPrefetch( request.resourceType(), headers ) ) ) return Promise.resolve();
		try {
			return this.captureReplayOnly( response, new URL( response.url() ) );
		} catch {
			return Promise.resolve();
		}
	}

	private captureReplayOnly( response: Response, resourceUrl: URL ): Promise< void > {
		const url = resourceUrl.href;
		const existing = this.replayCaptures.get( url );
		if ( existing ) return existing;
		const capture = ( async () => {
			const headers = response.headers();
			const metadata = replayableResponseMetadata( response.status(), headers, await replayRequestHeaders( response, headers ) );
			if ( ! metadata ) { this.markUncacheableReplay(url); return; }
			const declaredBytes = Number( headers[ 'content-length' ] );
			const resourceType = response.request().resourceType();
			const ceiling = resourceType === 'font' ? MAX_CAPTURED_RENDERED_FONT_BYTES : MAX_CAPTURED_RESOURCE_BYTES;
			if (
				Number.isFinite( declaredBytes ) &&
				declaredBytes > ceiling
			)
				return;
			const body = await responseBodyWithTimeout( response, declaredBytes > MAX_CAPTURED_RESOURCE_BYTES ? resourceTimeoutMs( ceiling ) : undefined );
			if ( decodedFontBody( resourceType, body ) ) { this.markUncacheableReplay( url ); return; }
			if (
				body.length > ceiling ||
				this.replayBytes + body.length > this.totalByteLimit
			)
				return;
			this.replayDir ??= mkdtempSync( join( tmpdir(), 'liberation-resource-replay-' ) );
			const path = join( this.replayDir, createHash( 'sha256' ).update( url ).digest( 'hex' ) );
			writeFileSync( path, body );
			this.replayBytes += body.length;
			this.replayResources.set( url, {
				path,
				contentType: canonicalContentType( headers[ 'content-type' ] ?? '' ),
			} );
			this.replayMetadata.set( url, metadata );
		} )().catch( orElse( undefined ) );
		this.replayCaptures.set( url, capture );
		return capture;
	}

	private captureUrl( url: string ): Promise< void > {
		const response = this.deferredImages.get( url );
		if ( response ) {
			this.deferredImages.delete( url );
			return this.capture( response, false );
		}
		const existing = this.captures.get( url );
		if ( existing ) return existing;
		// Bytes already stored for this run (by the browser, or by another store
		// on the same capture) stay authoritative: a direct fetch presents another
		// client, and a user-agent-negotiated stylesheet (Google Fonts) would then
		// declare faces the browser never loaded.
		if ( this.manifest.resources[ url ] ) return Promise.resolve();
		const capture = ( async () => {
			// The real Content-Type isn't known until the fetch responds, so the
			// wider video/audio ceiling (when warranted) is decided from the url
			// alone here — `safeFetch` enforces `maxBytes` DURING the fetch, so
			// this can't be deferred to a post-fetch check the way the
			// browser-observed path below can.
			// Likewise whether it is render-critical: a url that may be a
			// stylesheet/font is fetched against the whole aggregate, then
			// re-checked against the media share once its Content-Type is known.
			const fetchedAsRenderCritical = mayBeRenderCriticalUrl( url );
			const byteCeiling = this.resourceByteCeiling(
				looksLikeVideoOrAudioUrl( url ),
				fetchedAsRenderCritical
			);
			const fetched = await fetchWithRetry( () => this.fetchMedia( url, byteCeiling, resourceTimeoutMs( byteCeiling ) ) );
			if ( fetched.status < 200 || fetched.status >= 300 )
				throw new Error( `HTTP ${ fetched.status }` );
			const contentType = canonicalContentType( fetched.headers.get( 'content-type' ) ?? '' );
			// An empty stylesheet is a valid no-op. Empty fonts/images are not
			// usable assets and must remain visible failures.
			if ( fetched.body.length === 0 && contentType !== 'text/css' )
				// failure-class: representability:asset
				throw new Error( EMPTY_RESOURCE_BODY );
			if (
				! /^(?:text\/css|image\/|audio\/|video\/|font\/|application\/(?:json|manifest\+json|font|x-font|font-woff|octet-stream|pdf|msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document))/i.test(
					contentType
				)
			)
				throw new Error(
					`render dependency has unsupported content type ${ contentType || 'unknown' }`
				);
			const renderCritical = isRenderCriticalContentType( contentType );
			// Fetched against the whole aggregate on a guess that proved wrong:
			// hold it to the media share before storing.
			if ( fetchedAsRenderCritical && ! renderCritical ) {
				const mediaCeiling = Math.min(
					byteCeiling,
					this.resourceByteCeiling( looksLikeVideoOrAudioUrl( url ) || isVideoOrAudioContentType( contentType ), false )
				);
				if ( fetched.body.length > mediaCeiling )
					// failure-class: representability:asset
					throw new Error( `resource body ${ fetched.body.length } bytes exceeds max ${ mediaCeiling }` );
			}
			const resourceUrl = new URL( url );
			const relativePath = resourcePath( resourceUrl, contentType, this.origin );
			const destination = resolve( this.resourceDir, relativePath );
			if ( ! pathWithin( this.resourceDir, destination ) )
				throw new Error( 'resource path escapes the capture directory' );
			this.storeBody( url, fetched.body, relativePath, destination, contentType, renderCritical );
			const metadata = replayableResponseMetadata(
				fetched.status,
				Object.fromEntries( fetched.headers.entries() )
			);
			if ( metadata ) this.replayMetadata.set( url, metadata );
		} )().catch( ( error: unknown ) => {
			this.manifest.failures.push( {
				url,
				error: error instanceof Error ? error.message : String( error ),
			} );
		} );
		this.captures.set( url, capture );
		return capture;
	}

	/**
	 * @param requestedUrl The url the document referenced — the ORIGINAL
	 *   pre-redirect url when `response` resolved through one or more
	 *   redirects (see {@link originRequestUrl}). Identity (manifest key,
	 *   local path) derives from this; `response` still supplies the actual
	 *   fetched bytes/headers for a non-`media` resourceType.
	 */
	private async captureResponse(
		response: Response,
		requestedUrl: URL,
		resourceType: string
	): Promise< void > {
		// Playwright's own resourceType already tells us 'media' (<video>/
		// <audio> element loads) is audio/video before fetching anything, so
		// the wider ceiling can be picked up front for that path. Every other
		// resourceType (including 'fetch' — some players stream video chunks
		// through fetch()/XHR rather than a <video> element) only reveals
		// whether it's really audio/video once its Content-Type header is read
		// below, which happens before any body is read either way.
		const isMedia = resourceType === 'media';
		const mediaByteCeiling = this.resourceByteCeiling( isMedia, false );
		const fetched = isMedia
			? await this.fetchMedia(
					requestedUrl.href,
					mediaByteCeiling,
					resourceTimeoutMs( mediaByteCeiling )
			  )
			: undefined;
		const status = fetched?.status ?? response.status();
		if ( status < 200 || status >= 300 ) throw new Error( `HTTP ${ status }` );
		const headers = fetched ? Object.fromEntries( fetched.headers.entries() ) : response.headers();
		const contentType = canonicalContentType( headers[ 'content-type' ] ?? '' );
		// Classified before the body is read: resourceType and Content-Type are
		// both known here.
		const renderCritical =
			! isMedia &&
			( isRenderCriticalResourceType( resourceType ) || isRenderCriticalContentType( contentType ) );
		const byteCeiling = fetched
			? mediaByteCeiling
			: this.resourceByteCeiling( isVideoOrAudioContentType( contentType ), renderCritical, resourceType === 'font' );
		const declaredBytes = Number( headers[ 'content-length' ] );
		if ( Number.isFinite( declaredBytes ) && declaredBytes > byteCeiling ) {
			throw new Error( `resource body ${ declaredBytes } bytes exceeds max ${ byteCeiling }` );
		}
		const relativePath = resourcePath( requestedUrl, contentType, this.origin );
		const destination = resolve( this.resourceDir, relativePath );
		if ( ! pathWithin( this.resourceDir, destination ) ) {
			throw new Error( 'resource path escapes the capture directory' );
		}
		// A large font downloads beside the rest of the page, so it gets its limit's time, not its size's.
		const largeFont = resourceType === 'font' && declaredBytes > MAX_CAPTURED_RESOURCE_BYTES;
		const timeoutMs = resourceTimeoutMs( Number.isFinite( declaredBytes ) && ! largeFont ? declaredBytes : byteCeiling );
		let body = fetched?.body ?? ( await responseBodyWithTimeout( response, timeoutMs ) );
		if ( decodedFontBody( resourceType, body ) ) {
			const original = await this.fetchMedia( requestedUrl.href, byteCeiling, timeoutMs );
			if ( original.status < 200 || original.status >= 300 )
				// failure-class: representability:asset
				throw new Error( `HTTP ${ original.status }` );
			body = original.body;
		}
		// Empty CSS is valid; other empty render dependencies remain failures.
		if ( body.length === 0 && contentType !== 'text/css' ) {
			// failure-class: representability:asset
			throw new Error( EMPTY_RESOURCE_BODY );
		}
		if ( body.length > byteCeiling ) {
			throw new Error( `resource body ${ body.length } bytes exceeds max ${ byteCeiling }` );
		}
		this.storeBody( requestedUrl.href, body, relativePath, destination, contentType, renderCritical );
		this.browserLoadedResources.add( requestedUrl.href );
		const replayMetadata = replayableResponseMetadata( status, headers, fetched ? undefined : await replayRequestHeaders( response, headers ) );
		if ( replayMetadata ) this.replayMetadata.set( requestedUrl.href, replayMetadata );
	}

	/**
	 * Record `body` as the capture of `url`. Storage is content-addressed: a
	 * body whose bytes were already stored under another url (a CDN serving the
	 * same original under a query-string variant, say) points its manifest entry
	 * at the existing file instead of writing, and counting, the bytes again.
	 * Hash lookup and registration run synchronously, so concurrent captures of
	 * the same bytes cannot both miss.
	 */
	private storeBody(
		url: string,
		body: Buffer,
		relativePath: string,
		destination: string,
		contentType: string,
		renderCritical: boolean
	): void {
		const contentHash = createHash( 'sha256' ).update( body ).digest( 'hex' );
		const stored = this.storedContent.get( contentHash );
		if ( stored ) {
			this.manifest.resources[ url ] = { path: stored.manifestPath, contentType: stored.contentType };
			this.replayResources.set( url, { path: stored.destination, contentType: stored.contentType } );
			return;
		}
		// Two different responses can share one declared-format name (`main.scss`
		// and `main.css` both served as text/css; two CDN variants transcoded to
		// WebP). Suffix the later one instead of overwriting the first.
		const requestedPath = this.unblockedPath( relativePath.replace( /\\/g, '/' ) );
		const storedPath = uniqueAssetPath( requestedPath, contentHash, this.storedPaths );
		const target = storedPath === relativePath ? destination : resolve( this.resourceDir, storedPath );
		this.reserveBytes( body.length, renderCritical );
		mkdirSync( dirname( target ), { recursive: true } );
		writeFileSync( target, body );
		const manifestPath = `resources/${ storedPath }`;
		this.storedPaths.set( storedPath, contentHash );
		this.storedContent.set( contentHash, { manifestPath, destination: target, contentType } );
		this.manifest.resources[ url ] = { path: manifestPath, contentType };
		this.replayResources.set( url, { path: target, contentType } );
	}

	/**
	 * Image CDNs serve an original at `photo.png` and its renditions below it
	 * (`photo.png/v1/fill/…`), which one disk path cannot be at once. Whichever
	 * is stored second moves aside.
	 */
	private unblockedPath( path: string ): string {
		const segments = path.split( '/' );
		for ( let index = 0; index < segments.length - 1; index++ )
			while ( this.storedPaths.has( segments.slice( 0, index + 1 ).join( '/' ) ) ) segments[ index ] += '-files';
		const free = segments.join( '/' );
		return statSync( resolve( this.resourceDir, free ), { throwIfNoEntry: false } )?.isDirectory()
			? free.replace( /(\.[^./]+)?$/, '-original$1' ) : free;
	}

	/**
	 * The byte ceiling for a single resource capture. Video/audio and fonts a
	 * page rendered with get a wider ceiling than the flat limit — but never wider
	 * than what remains of the run's aggregate resource budget
	 * ({@link MAX_CAPTURED_RESOURCE_TOTAL_BYTES}) AT THE TIME IT IS CALLED, so
	 * a single large asset cannot request more than the run has left. This is
	 * a snapshot, not a reservation — concurrent captures can still both read
	 * the same "remaining" figure before either writes, so `reserveBytes`
	 * below remains the authoritative backstop that the aggregate is never
	 * exceeded on disk, exactly as it was before this per-resource ceiling
	 * existed.
	 *
	 * Render-critical resources (stylesheets, fonts) may use the whole
	 * aggregate; everything else is bounded by
	 * the media limit (the run budget less the render-critical reserve), so it can never spend the slice
	 * reserved for render-critical resources.
	 */
	private resourceByteCeiling( isVideoLike: boolean, renderCritical: boolean, renderedFont = false ): number {
		const typeCeiling = isVideoLike ? MAX_CAPTURED_VIDEO_RESOURCE_BYTES : renderedFont ? MAX_CAPTURED_RENDERED_FONT_BYTES : MAX_CAPTURED_RESOURCE_BYTES;
		const budget = renderCritical ? this.totalByteLimit : this.mediaByteLimit;
		const remaining = Math.max( 0, budget - this.capturedBytes );
		return Math.min( typeCeiling, remaining );
	}

	private reserveBytes( bytes: number, renderCritical: boolean ): void {
		if ( this.capturedBytes + bytes > this.totalByteLimit ) {
			// failure-class: operational
			throw new Error(
				`captured resource bytes exceed aggregate max ${ this.totalByteLimit }`
			);
		}
		if ( ! renderCritical && this.capturedBytes + bytes > this.mediaByteLimit ) {
			// failure-class: representability:asset
			throw new Error(
				`captured media bytes exceed max ${ this.mediaByteLimit } outside the render-critical reserve`
			);
		}
		this.capturedBytes += bytes;
	}

	private loadManifest(): CapturedResourceManifest {
		if ( existsSync( this.manifestPath ) ) {
			try {
				const manifest = JSON.parse(
					readFileSync( this.manifestPath, 'utf8' )
				) as CapturedResourceManifest;
				if ( manifest.version === 1 && manifest.resources && Array.isArray( manifest.failures ) ) {
					return manifest;
				}
			} catch {
				// Replace an invalid manifest with the current capture contract.
			}
		}
		return { version: 1, resources: {}, failures: [] };
	}
}

const replayInstallations = new WeakMap< Page | BrowserContext, { store: CapturedResourceStore; publicUrlsOnly: boolean } >();

/**
 * Let `target` render from the scripts, stylesheets and fonts `source` replays.
 * Images still come from the source: whether each one loads is evidence the
 * observing page must establish itself. Install before `target`'s navigation.
 */
export async function shareResourceReplay( source: Page, target: Page ): Promise< void > {
	const installed = replayInstallations.get( source );
	if ( installed && source !== target ) await installResourceReplay( target, installed.store, installed.publicUrlsOnly, false );
}

/** Install before blocking routes: later page routes must get first refusal. */
export async function installResourceReplay( target: Page | BrowserContext, store: CapturedResourceStore, publicUrlsOnly = false, images = true ): Promise< void > {
	const context = 'context' in target ? target.context() : target;
	replayInstallations.set( target, { store, publicUrlsOnly } );
	await target.route( '**/*', async ( route ) => {
		const request = route.request();
		try {
			if ( publicUrlsOnly ) assertPublicHttpUrl( request.url() );
		} catch {
			await route.abort( 'blockedbyclient' );
			return;
		}
		if ( ! images && request.resourceType() === 'image' ) return route.fallback();
		const requestHeaders = request.headers();
		if ( request.resourceType() === 'image' ) requestHeaders.accept = BROWSER_IMAGE_ACCEPT;
		// No cookie guard: a cookie-dependent response must declare `Vary: Cookie`, which the store already refuses.
		if (
			request.method() === 'GET' &&
			! requestHeaders.range &&
			! requestHeaders.authorization
		) {
			const replay = store.getReplayableResponse(
				request.url(),
				request.resourceType(),
				requestHeaders,
				outcome => { if (request.resourceType() !== 'document') attributeSourceReplay(context, request, outcome); }
			);
			if ( replay ) {
				await route.fulfill( {
					path: replay.path,
					contentType: replay.contentType,
					headers: replay.headers,
				} );
				return;
			}
		} else if (request.resourceType() !== 'document') attributeSourceReplay(context, request, 'miss:uncacheable');
		await route.fallback( request.resourceType() === 'image' ? { headers: requestHeaders } : undefined );
	} );
}
