import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { extname, join } from 'node:path';
import { documentRequestUrl, normalizedUrl } from './url/route-key.js';
import { isSecurityServiceRejection } from './screenshot/navigation-rejection.js';
import { SIGN_IN_GATE_FAILURE } from './access-gate.js';
import { sourceTransportFailure } from './source-request-governor.js';
import { sameHttpSite } from './screenshot/same-origin.js';
import type { CanonicalRouteAlias } from './route-aliases.js';
import type { SiteRouteScope } from '../platform/types.js';
import { scopedRouteKey } from './url/route-scope.js';
import type { SourceDataScript } from './source-data.js';
import { IntegrityError } from './failure-class.js';
import type { DiagnosticCode, EntrypointNotCapturedCause, Registered } from './diagnostics/codes.js';

export interface RouteEntry {
	url: string;
	htmlPath: string;
	canonicalUrl?: string;
	canonicalLinkUrl?: string;
	sourceData: SourceDataScript[];
}

function capturedOriginRoot( urls: string[], origin: string ): boolean {
	return urls.some( ( url ) => {
		try {
			const route = new URL( url );
			return sameHttpSite( url, origin ) && ( route.pathname.replace( /\/$/, '' ) || '/' ) === '/';
		} catch {
			return false;
		}
	} );
}

function routeOutputPath( url: string, sourceUrl: string, entrypointUrl: string, originRootCaptured: boolean ): string | undefined {
	const route = new URL( url );
	const source = new URL( sourceUrl );
	// Artifact paths must retain URL percent-encoding. Decoding turns a valid
	// route such as `%26` into a different filesystem path and breaks route maps.
	// An encoded slash or backslash names one segment, such as a product
	// `Filet_4%2F3.html`; as a file name it would read as a directory to any
	// host that decodes it. Name the file with a hyphen; links follow the route
	// map to it, and a path it now shares is suffixed like any collision.
	let pathname = route.pathname.replace( /%(?:2F|5C)/gi, '-' );
	for ( const segment of pathname.split( '/' ) ) {
		let decoded = segment;
		try {
			decoded = decodeURIComponent( segment );
		} catch {
			// Preserve malformed percent escapes as opaque path bytes.
		}
		if ( decoded === '.' || decoded === '..' || /[\\/\0]/.test( decoded ) )
			return undefined;
	}
	if ( url === entrypointUrl && ! originRootCaptured ) return 'index.html';
	const sourcePath = originRootCaptured ? '' : source.pathname.replace( /\/$/, '' );
	if ( sameHttpSite( url, sourceUrl ) && sourcePath && pathname.startsWith( `${ sourcePath }/` ) ) {
		pathname = pathname.slice( sourcePath.length );
	} else if ( sameHttpSite( url, sourceUrl ) && sourcePath && pathname.replace( /\/$/, '' ) === sourcePath ) {
		pathname = '/';
	}
	const cleanPath = pathname.replace( /^\/+|\/+$/g, '' );
	if ( ! cleanPath ) return 'index.html';
	// A captured route is always an HTML document, so only HTML extensions name
	// its file. Any other extension describes the server that rendered the page
	// (`index.php`, `page.aspx`), not the content, and hosts refuse or execute
	// such files. Export the route like an extensionless one: a directory with a
	// default document, so links, `_redirects` targets and importer slugs follow
	// the same path shape every other document route uses.
	if ( /\.html?$/i.test( cleanPath ) ) return cleanPath;
	return join( cleanPath, 'index.html' );
}

function publicPathname( url: string ): string {
	try {
		const pathname = new URL( url ).pathname;
		if ( ! pathname || pathname === '/' ) return '/';
		return pathname.replace( /\/+$/, '' ) || '/';
	} catch {
		return '';
	}
}

/** Whether a captured page declares the already claimed route as its canonical address. */
function declaresCanonicalRoute( entry: RouteEntry, claimed: RouteEntry ): boolean {
	if ( ! entry.canonicalUrl ) return false;
	const claimedCanonical = claimed.canonicalUrl
		? documentRequestUrl( claimed.canonicalUrl )
		: documentRequestUrl( claimed.url );
	return documentRequestUrl( entry.canonicalUrl ) === claimedCanonical;
}

/**
 * One finding about a route. `unit` names what was lost or degraded (the whole
 * route, one declared capture profile of it, one stylesheet in it, or one block
 * of its evidence); a row without `unit` describes the route.
 */
export interface RouteDiagnostic {
	code: DiagnosticCode;
	url: string;
	reason: string;
	unit?: 'route' | 'profile' | 'page' | 'stylesheet' | 'block' | 'asset';
	severity?: 'warning' | 'error';
	/** The declared capture profile a `profile` finding is about. */
	profile?: string;
	/** The exported file the finding is about. */
	path?: string;
	metrics?: Record< string, number >;
	stopReason?: Registered<'source_blocked_client'>;
	learnedRateCeiling?: number;
	/** `origin`: the row describes the whole source origin (its `url` is the origin), not one route. */
	scope?: 'origin';
}

function documentIdentity( url: string ): string | undefined {
	try {
		return normalizedUrl( url );
	} catch {
		return undefined;
	}
}

/**
 * Why the capture holds no rendered page for the source URL, from what the
 * capture itself recorded: a failed or absent route, or a server redirect to
 * another route. Only route-scoped rows name the cause; an origin-wide row (its
 * `url` is the origin, which can share the homepage's identity) is appended as
 * context. Undefined when nothing explains the absence.
 */
function entrypointAbsenceReason(
	sourceUrl: string,
	capturedIdentities: ReadonlySet< string >,
	redirectAliases: ReadonlyArray< { url: string; target: string } >,
	routeDiagnostics: ReadonlyArray< RouteDiagnostic >
): { message: string; cause: EntrypointNotCapturedCause } | undefined {
	const sourceIdentity = normalizedUrl( sourceUrl );
	const routeRows = routeDiagnostics.filter( ( { scope } ) => scope !== 'origin' );
	const originContext = routeDiagnostics
		.filter( ( { scope, url } ) => scope === 'origin' && URL.canParse( url ) && new URL( url ).origin === new URL( sourceUrl ).origin )
		.map( ( { reason } ) => reason );
	const redirect = redirectAliases.find( ( { url } ) => documentIdentity( url ) === sourceIdentity );
	const targetIdentity = redirect && documentIdentity( redirect.target );
	const targetRecord = targetIdentity !== undefined && ! capturedIdentities.has( targetIdentity )
		? routeRows.find( ( { url } ) => documentIdentity( url ) === targetIdentity )
		: undefined;
	const recorded = routeRows.find( ( { url } ) => documentIdentity( url ) === sourceIdentity );
	const failure = entrypointAbsenceCause( ( targetRecord ?? recorded )?.reason );
	let message: string;
	if ( redirect && ( targetRecord || ! recorded ) ) {
		const outcome = targetIdentity !== undefined && capturedIdentities.has( targetIdentity )
			? 'captured as a separate route'
			: `not captured${ targetRecord ? `: ${ targetRecord.reason }` : '' }`;
		message = `Source homepage ${ sourceUrl } redirects to ${ redirect.target }, which was ${ outcome }`;
	} else if ( recorded ) {
		message = `Source homepage ${ sourceUrl } was not captured: ${ recorded.reason }`;
		const advice = entrypointAbsenceAdvice( failure );
		if ( advice ) message += `. ${ advice }`;
	} else return undefined;
	if ( originContext.length ) message += ` (source origin: ${ originContext.join( '; ' ) })`;
	return { message, cause: failure.cause };
}

/**
 * The capture holds no single rendered page for the source URL, so there is
 * nothing to import. `evidence.cause` reports the recorded failure separately
 * from the human-readable message.
 */
export class EntrypointNotCapturedError extends Error {
	readonly code = 'entrypoint_not_captured' satisfies DiagnosticCode;
	readonly evidence: { sourceUrl: string; cause: EntrypointNotCapturedCause };

	constructor( message: string, sourceUrl: string, cause: EntrypointNotCapturedCause = 'unknown' ) {
		super( message );
		this.name = 'EntrypointNotCapturedError';
		this.evidence = { sourceUrl, cause };
	}
}

type RecordedEntrypointFailure =
	| { cause: Exclude< EntrypointNotCapturedCause, 'non_html' > }
	| { cause: 'non_html'; contentType: string };

function entrypointAbsenceCause( reason: string | undefined ): RecordedEntrypointFailure {
	if ( ! reason ) return { cause: 'unknown' };
	if ( isSecurityServiceRejection( reason ) ) return { cause: 'security_service_rejection' };
	if ( /\bHTTP 401\b/.test( reason ) ) return { cause: 'login_required' };
	if ( /\bHTTP 403\b/.test( reason ) ) return { cause: 'http_forbidden' };
	if ( /\bHTTP (?:404|410)\b/.test( reason ) ) return { cause: 'http_not_found' };
	if ( /\bHTTP 5\d\d\b/.test( reason ) ) return { cause: 'http_server_error' };
	const nonHtml = /Not an HTML document \(([^)]+)\)/.exec( reason );
	if ( nonHtml ) return { cause: 'non_html', contentType: nonHtml[ 1 ] };
	if ( reason.includes( SIGN_IN_GATE_FAILURE ) ) return { cause: 'sign_in_page' };
	if ( /^route capture deadline \d+ms: abandoned (?:during|before) /.test( reason ) ) return { cause: 'timeout' };

	// Export keeps the first line of each browser failure as profile/stage: error.
	// Classify navigation errors, not similarly worded render or export failures.
	for ( const navigation of reason.matchAll( /(?:^|; )\w+\/goto: ([^\n]*?)(?=; \w+\/\w+: |$)/g ) ) {
		const error = navigation[ 1 ].split( /(?: at |\s)https?:\/\//, 1 )[ 0 ];
		if ( /\b(?:ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN)\b/.test( error ) ) return { cause: 'dns_failure' };
		const certificateCode = /\b(?:ERR_CERT_[A-Z_]+|ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/;
		const certificateMessage = /^(?:route\.fetch: )?(?:certificate has expired|self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|Hostname\/IP does not match certificate's altnames)\b/i;
		if ( certificateCode.test( error ) || certificateMessage.test( error ) ) return { cause: 'certificate_error' };
		if ( /\b(?:ERR_(?:CONNECTION_)?TIMED_OUT|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|Timeout \d+ms exceeded|Navigation timeout of \d+ ms exceeded|Source navigation time budget exhausted)\b/.test( error ) ) return { cause: 'timeout' };
		const transport = sourceTransportFailure( error );
		if ( transport === 'connection_refused' ) return { cause: transport };
		if ( transport === 'connection_dropped' || transport === 'socket_hang_up' ||
			/\b(?:ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE|Client network socket disconnected before secure TLS connection was established)\b/.test( error ) ) return { cause: 'connection_dropped' };
	}
	return { cause: 'unknown' };
}

function entrypointAbsenceAdvice( failure: RecordedEntrypointFailure ): string | undefined {
	switch ( failure.cause ) {
		case 'security_service_rejection':
			return "The source's security service refused the request, so its content could not be captured. Try a publicly accessible URL or provide a supported HTML capture.";
		case 'login_required':
			return 'The page needs a login; send the published public URL or an export of the site.';
		case 'http_forbidden':
			return 'The site refused the request; send a publicly accessible URL or an export.';
		case 'http_not_found':
			return "The page does not exist; check the URL or send the site's current homepage address.";
		case 'http_server_error':
			return "The site's server failed; retry later or send an export.";
		case 'non_html':
			return `The URL returns ${ failure.contentType }, not a web page; send the address of the site's HTML homepage.`;
	}
}

export interface RouteStage<T extends RouteEntry> {
	entrypointUrl: string;
	entrypointEntry: T;
	routePathOf: ( url: string ) => string;
	retainedEntries: T[];
	duplicateRoutes: Array< { url: string; canonicalUrl: string; path: string; renderedContent?: true } >;
	canonicalRouteAliases: Map< string, string >;
	portableRedirects: Array< { from: string; to: string } >;
	missingRedirectTargets: Array< { code: DiagnosticCode; url: string; reason: string } >;
	/** Inert metadata carried by collapsed aliases is applied to the retained document. */
	duplicateSourceData: Array< { claimed: T; sourceData: SourceDataScript[] } >;
	/**
	 * Routes dropped because their website path is unsafe or already claimed.
	 * The first claimant keeps the path; the entrypoint always claims first.
	 */
	pathDiagnostics: RouteDiagnostic[];
}

export function allocateCaptureRoutes<T extends RouteEntry>(
	capturedEntries: T[],
	sourceUrl: string,
	redirectAliases: Array< { url: string; target: string } >,
	routeDiagnostics: ReadonlyArray< RouteDiagnostic > = [],
	/** Routes skipped before capture because their rel=canonical is another inventory route (#835). */
	preCaptureAliases: ReadonlyArray< CanonicalRouteAlias > = [],
	/** Adapter-declared asset-loader or bookkeeping attributes, not page content. */
	nonContentAttributes: readonly string[] = [],
	routeScope?: SiteRouteScope,
	/** What the browser measured a captured route showing (`shownContentDigest`); undefined when nothing was measured. */
	shownContent: ( url: string ) => string | undefined = () => undefined,
	staticFiles = false,
): RouteStage<T> {
	const normalizedSourceUrl = normalizedUrl( sourceUrl );
	const requestedEntrypointCandidates = capturedEntries.filter( ( { url } ) => documentRequestUrl( url ) === documentRequestUrl( sourceUrl ) );
	const exactEntrypointCandidates = requestedEntrypointCandidates.length > 0
		? requestedEntrypointCandidates
		: capturedEntries.filter( ( { url } ) => normalizedUrl( url ) === normalizedSourceUrl );
	const canonicalEntrypointCandidates = exactEntrypointCandidates.length > 0
		? exactEntrypointCandidates
		: capturedEntries.filter( ( { canonicalUrl } ) => canonicalUrl !== undefined && normalizedUrl( canonicalUrl ) === normalizedSourceUrl );
	// The source URL redirected (on the server or through its own client router)
	// to a route that was captured: that route is the homepage, as entry
	// resolution adopts a server redirect's final URL.
	const sourceRedirect = canonicalEntrypointCandidates.length === 0
		? redirectAliases.find( ( { url } ) => documentIdentity( url ) === normalizedSourceUrl )
		: undefined;
	// The target may have been captured under its other spelling (a site that
	// links `/en` where the redirect ends at `/en/`); as for any address, the
	// exact entry wins, else the one entry with the same identity.
	const exactRedirectCandidates = sourceRedirect
		? capturedEntries.filter( ( { url } ) => documentRequestUrl( url ) === documentRequestUrl( sourceRedirect.target ) )
		: [];
	const entrypointCandidates = sourceRedirect
		? exactRedirectCandidates.length > 0
			? exactRedirectCandidates
			: capturedEntries.filter( ( { url } ) => normalizedUrl( url ) === documentIdentity( sourceRedirect.target ) )
		: canonicalEntrypointCandidates;
	if ( entrypointCandidates.length !== 1 ) {
		// A homepage the capture recorded as failed, absent or redirected is not
		// an ambiguous homepage: report the recorded cause so the caller sees it.
		const absence = entrypointCandidates.length === 0
			? entrypointAbsenceReason(
				sourceUrl,
				new Set( capturedEntries.map( ( { url } ) => normalizedUrl( url ) ) ),
				redirectAliases,
				routeDiagnostics
			)
			: undefined;
		throw new EntrypointNotCapturedError( absence?.message ?? `Capture does not identify one rendered homepage for the source URL: ${ sourceUrl }`, sourceUrl, absence?.cause ); // failure-class: operational
	}
	const entrypointUrl = entrypointCandidates[ 0 ].url;
	const originRootCaptured = capturedOriginRoot( capturedEntries.map( ( entry ) => entry.url ), new URL( sourceUrl ).origin );
	const pathDiagnostics: RouteDiagnostic[] = [];
	const unsafePathReason = ( url: string ) => `Captured route path escapes the website directory: ${ new URL( url ).pathname }`;
	capturedEntries = capturedEntries.filter( entry => {
		if ( routeOutputPath( entry.url, sourceUrl, entrypointUrl, originRootCaptured ) !== undefined ) return true;
		if ( entry.url === entrypointUrl ) throw new IntegrityError( unsafePathReason( entry.url ) );
		pathDiagnostics.push( { code: 'route_path_unsafe', url: entry.url, reason: unsafePathReason( entry.url ), unit: 'route', severity: 'error' } );
		return false;
	} );
	const naturalRoutePath = ( url: string ) => {
		const path = routeOutputPath( url, sourceUrl, entrypointUrl, originRootCaptured );
		if ( path === undefined ) throw new IntegrityError( unsafePathReason( url ) );
		return path.replace( /\\/g, '/' );
	};
	const allocatedPaths = new Map< string, string >();
	// Portable paths must also be unique on case-insensitive hosts.
	const pathKey = ( path: string ) => path.toLowerCase();
	const reservedPaths = new Set( capturedEntries.map( ( entry ) => pathKey( naturalRoutePath( entry.url ) ) ) );
	const entryForAddress = ( url: string ): T | undefined => {
		const exact = capturedEntries.find( entry => documentRequestUrl( entry.url ) === documentRequestUrl( url ) )
			?? capturedEntries.find( entry => scopedRouteKey( entry.url, routeScope ) === scopedRouteKey( url, routeScope ) );
		if (exact) return exact;
		const candidates = capturedEntries.filter( entry => normalizedUrl( entry.url ) === normalizedUrl( url ) );
		return candidates.length === 1 ? candidates[ 0 ] : undefined;
	};
	// Reserve authored paths first. Every independently captured document gets a
	// confined, deterministic path; comparison-key equality is not alias proof.
	// A path inside a directory another route claims as a file has no free
	// sibling: undefined leaves the route on the contested path, where the claim
	// below drops it as a path collision.
	const allocateCollisionPath = ( path: string, query: boolean, preferred?: string ): string | undefined => {
		if ( [ ...reservedPaths ].some( reserved => pathKey( path ).startsWith( `${ reserved }/` ) ) ) return undefined;
		const extension = extname( path );
		const stem = extension ? path.slice( 0, -extension.length ) : path;
		const conflicts = ( candidate: string ) => [ ...reservedPaths ].some( reserved => reserved === pathKey( candidate ) ||
			reserved.startsWith( `${ pathKey( candidate ) }/` ) || pathKey( candidate ).startsWith( `${ reserved }/` ) );
		if ( preferred && ! conflicts( preferred ) ) {
			reservedPaths.add( pathKey( preferred ) );
			return preferred;
		}
		let suffix = query ? 1 : 2;
		let allocated: string;
		do {
			allocated = `${ stem }-${ query ? 'query-' : '' }${ suffix++ }${ extension }`;
		} while ( conflicts( allocated ) );
		reservedPaths.add( pathKey( allocated ) );
		return allocated;
	};
	// Keep DOM structure, attributes and media (not just text) as identity proof;
	// metadata and executable/style payloads are not page content, and
	// `data-blocks-engine-*` attributes are capture bookkeeping (node ids are
	// numbered per capture, so one document captured twice differs by them).
	// Cache only digests, rather than holding every parsed document in memory.
	const ignoredAttributes = new Set( nonContentAttributes.map( name => name.toLowerCase() ) );
	const contentDigests = { full: new Map< T, string >(), unstyled: new Map< T, string >() };
	const contentDigest = ( entry: T, kind: 'full' | 'unstyled' = 'full' ): string => {
		const cached = contentDigests[ kind ].get( entry );
		if ( cached !== undefined ) return cached;
		const $ = cheerio.load( readFileSync( entry.htmlPath, 'utf8' ) );
		$( 'script,style,link,meta,title' ).remove();
		$( '*' ).each( ( _, element ) => {
			if ( element.type !== 'tag' ) return;
			if ( kind === 'unstyled' ) {
				delete element.attribs.class;
				delete element.attribs.style;
			}
			// Whitespace runs inside an attribute value are serialization, not
			// content: a server can indent one embedded JSON value differently per route.
			for ( const name of Object.keys( element.attribs ) ) {
				if ( name.startsWith( 'data-blocks-engine-' ) || ignoredAttributes.has( name ) ) delete element.attribs[ name ];
				else element.attribs[ name ] = element.attribs[ name ].replace( /\s+/g, ' ' ).trim();
			}
			// Compare link targets, not their spelling: a default document and
			// its directory are the same target, including for self-fragments.
			if ( element.attribs.href !== undefined ) {
				try {
					const target = new URL( element.attribs.href, entry.url );
					target.pathname = target.pathname.replace( /\/index\.html$/, '/' );
					// A fragment into the document itself names the same place in
					// any copy of that document, whichever route URL it was captured at.
					const self = new URL( entry.url );
					self.pathname = self.pathname.replace( /\/index\.html$/, '/' );
					// `#` alone parses to an empty hash that `href` still spells.
					const { hash } = target;
					target.hash = self.hash = '';
					const selfFragment = target.href === self.href && ( !! hash || element.attribs.href.startsWith( '#' ) );
					target.hash = hash;
					element.attribs.href = selfFragment ? hash || '#' : target.href;
				} catch {
					// Leave malformed authored links unchanged.
				}
			}
		} );
		const digest = createHash( 'sha256' ).update( $( 'body' ).html()?.trim() ?? '' ).digest( 'hex' );
		contentDigests[ kind ].set( entry, digest );
		return digest;
	};
	// A builder can publish one page twice with a class name or an inline style
	// that differs. A class can also open another section of the same markup, so
	// classes and styles are left out only when the browser measured both routes
	// showing the same elements.
	const showsSameContent = ( left: T, right: T ): boolean => {
		if ( contentDigest( left ) === contentDigest( right ) ) return true;
		if ( contentDigest( left, 'unstyled' ) !== contentDigest( right, 'unstyled' ) ) return false;
		const shown = shownContent( left.url );
		return shown !== undefined && shown === shownContent( right.url );
	};
	// Static aliases are resolved by the route plan, never inferred from canonical metadata at export.
	const declaresAlias = ( entry: T, target: T ) => ! staticFiles && declaresCanonicalRoute( entry, target );
	const contentAliasPartners = new Map< string, string >();
	// Static capture already checked the response bytes; equal rendered DOM is not proof there.
	// A directory and its default document (`/` and `/index.html`) share one
	// natural path. They are one route when they render the same document;
	// otherwise reserve natural paths before suffixing.
	for ( const entry of staticFiles ? [] : capturedEntries ) {
		const url = new URL( entry.url );
		if ( url.search || url.hash || ! url.pathname.endsWith( '/index.html' ) ) continue;
		const directoryUrl = new URL( './', url ).href;
		const directoryCandidates = capturedEntries.filter( ( candidate ) => {
			const address = new URL( candidate.url );
			address.search = '';
			return normalizedUrl( address.href ) === normalizedUrl( directoryUrl );
		} );
		const directory = entryForAddress( directoryUrl )
			?? ( directoryCandidates.length === 1 ? directoryCandidates[ 0 ] : undefined );
		const path = naturalRoutePath( entry.url );
		if ( ! directory || naturalRoutePath( directoryUrl ) !== path ) continue;
		if ( declaresCanonicalRoute( entry, directory ) || declaresCanonicalRoute( directory, entry ) ) continue;
		if ( contentDigest( entry ) === contentDigest( directory ) ) {
			contentAliasPartners.set( entry.url, directory.url );
			contentAliasPartners.set( directory.url, entry.url );
		}
	}
	// Case variants compete for one portable filename, but case alone is not
	// alias proof: only matching captured content permits collapsing them.
	const caseAlias = ( left: T, right: T ) => {
		const leftPath = naturalRoutePath( left.url );
		const rightPath = naturalRoutePath( right.url );
		return ! staticFiles && leftPath !== rightPath && pathKey( leftPath ) === pathKey( rightPath ) && contentDigest( left ) === contentDigest( right );
	};
	const routePathOf = ( url: string ) => allocatedPaths.get( url ) ?? naturalRoutePath( url );
	const pathGroups = new Map< string, T[] >();
	for ( const entry of capturedEntries ) {
		const path = pathKey( routePathOf( entry.url ) );
		const group = pathGroups.get( path ) ?? [];
		group.push( entry );
		pathGroups.set( path, group );
	}
	for ( const group of pathGroups.values() ) {
		if ( group.length < 2 ) continue;
		const sorted = [ ...group ].sort( ( left, right ) => left.url.localeCompare( right.url ) );
		// Form proven alias groups before assigning filenames, including aliases
		// of a query rendition rather than just aliases of the base document.
		const clusters: T[][] = [];
		for ( const entry of sorted ) {
			const matching = clusters.filter( cluster => cluster.some( member =>
				declaresAlias( entry, member ) || declaresAlias( member, entry ) ||
				contentAliasPartners.get( entry.url ) === member.url || caseAlias( entry, member ) ) );
			const cluster = [ entry, ...matching.flat() ];
			for ( const matched of matching ) clusters.splice( clusters.indexOf( matched ), 1 );
			clusters.push( cluster );
		}
		const representatives = clusters.map( cluster => cluster.find( entry => entry.url === entrypointUrl )
			?? cluster.find( entry => ! new URL( entry.url ).search )
			?? cluster.find( entry => cluster.some( alias => alias.canonicalUrl && normalizedUrl( alias.canonicalUrl ) === normalizedUrl( entry.url ) ) )
			?? cluster[ 0 ] );
		const preferred = representatives.find( entry => entry.url === entrypointUrl )
			?? representatives.find( entry => ! new URL( entry.url ).search && !new URL(entry.url).pathname.endsWith('/index.html') )
			?? representatives.find( entry => ! new URL( entry.url ).search ) ?? representatives[ 0 ];
		const path = naturalRoutePath( preferred.url );
		for ( const [ index, entry ] of representatives.entries() ) {
			if ( entry === preferred ) {
				for ( const alias of clusters[ index ] ) allocatedPaths.set( alias.url, path );
				continue;
			}
			const queryUrl = new URL( entry.url );
			const queryValue = queryUrl.searchParams.size === 1 ? queryUrl.searchParams.values().next().value : undefined;
			const directory = path.replace( /\/[^/]*$/, '' );
			// A slug-like value names the rendition; a bare number (pagination) does not.
			const slugPath = queryValue && /^(?=[a-z0-9-]*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*$/i.test( queryValue )
				? `${ directory ? `${ directory }/` : '' }${ queryValue }/index.html` : undefined;
			const allocated = allocateCollisionPath( path, !!queryUrl.search, slugPath );
			if ( allocated === undefined ) continue;
			for ( const alias of clusters[ index ] ) allocatedPaths.set( alias.url, allocated );
		}
	}
	const retained = new Set< T >();
	const duplicateRoutes: RouteStage<T>[ 'duplicateRoutes' ] = [];
	const canonicalRouteAliases = new Map< string, string >();
	const duplicateSourceData: RouteStage<T>[ 'duplicateSourceData' ] = [];
	const collided = new Map< string, RouteDiagnostic >();
	const claimedRoutes = new Map< string, T >();
	// A claimed file path's parent directories, each with a route inside it: a
	// file there would replace a directory that route needs.
	const claimedDirectories = new Map< string, T >();
	const parentDirectories = ( path: string ) => path.split( '/' ).slice( 0, -1 ).map( ( _, index, parts ) => parts.slice( 0, index + 1 ).join( '/' ) );
	const collide = ( entry: T, routePath: string, reason: string ) => {
		const collision: RouteDiagnostic = { code: 'route_path_collision', url: entry.url, reason, unit: 'route', severity: 'error', path: `website/${ routePath }` };
		pathDiagnostics.push( collision );
		collided.set( entry.url, collision );
	};
	// The entrypoint claims first; the rest claim in URL order, base documents
	// before query renditions, so the first claimant does not depend on capture order.
	for ( const entry of [
		...capturedEntries.filter( ( { url } ) => url === entrypointUrl ),
		...capturedEntries.filter( ( { url } ) => url !== entrypointUrl ).sort( ( left, right ) =>
			Number( !! new URL( left.url ).search ) - Number( !! new URL( right.url ).search ) || left.url.localeCompare( right.url ) ),
	] ) {
		const routePath = routePathOf( entry.url );
		const key = pathKey( routePath );
		const claimed = claimedRoutes.get( key );
		if ( ! claimed ) {
			const inside = claimedDirectories.get( key );
			const fileParent = parentDirectories( key ).find( directory => claimedRoutes.has( directory ) );
			if ( inside ) collide( entry, routePath, `website/${ routePath } is a directory holding the page of ${ inside.url } (website/${ routePathOf( inside.url ) })` );
			else if ( fileParent ) collide( entry, routePath, `website/${ routePath } needs website/${ fileParent } as a directory, which is the page of ${ claimedRoutes.get( fileParent )!.url }` );
			else {
				claimedRoutes.set( key, entry );
				for ( const directory of parentDirectories( key ) ) if ( ! claimedDirectories.has( directory ) ) claimedDirectories.set( directory, entry );
				retained.add( entry );
			}
			continue;
		}
		if ( ! declaresAlias( entry, claimed ) && ! declaresAlias( claimed, entry ) && contentAliasPartners.get( entry.url ) !== claimed.url && ! caseAlias( entry, claimed ) ) {
			collide( entry, routePath, `website/${ routePath } is already claimed by ${ claimed.url }` );
			continue;
		}
		allocatedPaths.set( entry.url, routePathOf( claimed.url ) );
		if ( entry.sourceData.length > 0 ) duplicateSourceData.push( { claimed, sourceData: entry.sourceData } );
		duplicateRoutes.push( { url: entry.url, canonicalUrl: claimed.url, path: `website/${ routePath }` } );
		canonicalRouteAliases.set( documentRequestUrl( entry.url ), routePath );
	}
	// Different paths do not compete for an output filename. A canonical link
	// can be stale SPA shell metadata, so require matching rendered content too.
	// Never infer aliases from social metadata, or drop cycles/chains with no final target.
	const canonicalTargets = new Map< T, T >();
	for ( const entry of staticFiles ? [] : retained ) {
		if ( entry.url === entrypointUrl || ! entry.canonicalLinkUrl ) continue;
		if ( new URL( entry.canonicalLinkUrl ).origin !== new URL( entry.url ).origin ) continue;
		const target = entryForAddress( entry.canonicalLinkUrl );
		if ( target && target !== entry && retained.has( target ) && showsSameContent( entry, target ) ) canonicalTargets.set( entry, target );
	}
	for ( const [ entry, target ] of canonicalTargets ) {
		if ( canonicalTargets.has( target ) ) continue;
		const routePath = routePathOf( target.url );
		retained.delete( entry );
		allocatedPaths.set( entry.url, routePath );
		duplicateRoutes.push( { url: entry.url, canonicalUrl: target.url, path: `website/${ routePath }` } );
		canonicalRouteAliases.set( documentRequestUrl( entry.url ), routePath );
		if ( entry.sourceData.length > 0 ) duplicateSourceData.push( { claimed: target, sourceData: entry.sourceData } );
	}
	// A homepage served at the root and at a second path (`/` and `/home.html`)
	// names that second path as its own address. When the route there renders
	// the same document, it is the homepage again: keep the entrypoint, so the
	// root stays the homepage and links to the second path resolve to it. The
	// address only selects which route to compare; matching content is the proof.
	const entrypointEntry = entrypointCandidates[ 0 ];
	const entrypointAddress = entrypointEntry.canonicalLinkUrl ?? entrypointEntry.canonicalUrl;
	const homepageAlias = ! staticFiles && entrypointAddress && new URL( entrypointAddress ).origin === new URL( entrypointUrl ).origin
		? entryForAddress( entrypointAddress ) : undefined;
	if ( homepageAlias && homepageAlias !== entrypointEntry && retained.has( homepageAlias ) && contentDigest( homepageAlias ) === contentDigest( entrypointEntry ) ) {
		const routePath = routePathOf( entrypointUrl );
		retained.delete( homepageAlias );
		allocatedPaths.set( homepageAlias.url, routePath );
		duplicateRoutes.push( { url: homepageAlias.url, canonicalUrl: entrypointUrl, path: `website/${ routePath }` } );
		canonicalRouteAliases.set( documentRequestUrl( homepageAlias.url ), routePath );
		if ( homepageAlias.sourceData.length > 0 ) duplicateSourceData.push( { claimed: entrypointEntry, sourceData: homepageAlias.sourceData } );
	}
	// Retained pages keep capture order, entrypoint first.
	const retainedEntries = [
		...capturedEntries.filter( ( { url } ) => url === entrypointUrl ),
		...capturedEntries.filter( entry => entry.url !== entrypointUrl && retained.has( entry ) ),
	];
	const portableRedirects: RouteStage<T>[ 'portableRedirects' ] = [];
	const missingRedirectTargets: RouteStage<T>[ 'missingRedirectTargets' ] = [];
	for ( const { url, target } of redirectAliases ) {
		const targetEntry = entryForAddress( target );
		const dropped = targetEntry && collided.get( targetEntry.url );
		if ( ! targetEntry || dropped ) {
			missingRedirectTargets.push( { code: 'route_capture_failed', url, reason: dropped
				? `redirects to ${ target }, which was dropped: ${ dropped.reason }`
				: `redirects to ${ target }, which was not captured` } );
			continue;
		}
		const routePath = routePathOf( targetEntry.url );
		const destination = `${routePath}${new URL(target).hash}`;
		duplicateRoutes.push( { url, canonicalUrl: targetEntry.url, path: `website/${ routePath }` } );
		canonicalRouteAliases.set( documentRequestUrl( url ), destination );
		const from = publicPathname( url );
		const to = `/${ destination }`;
		// Path-only static redirect rules cannot distinguish query renditions.
		// The source URL adopted its target as the homepage, so it serves it.
		if ( ! new URL( url ).search && from && from !== to && url !== sourceRedirect?.url ) portableRedirects.push( { from, to } );
	}
	// Routes whose server-HTML canonical was another inventory route never ran
	// the browser, so their result is recorded here to match a capture that had
	// run them and collapsed them: the canonical route's own page carries the
	// alias's link key, so exported links to the alias resolve to it.
	for ( const { url, canonicalUrl, staticFiles, renderedContent } of preCaptureAliases ) {
		const targetEntry = entryForAddress( canonicalUrl );
		if ( ! targetEntry || ! retained.has( targetEntry ) ) continue;
		const routePath = routePathOf( targetEntry.url );
		duplicateRoutes.push( { url, canonicalUrl: targetEntry.url, path: `website/${ routePath }`, ...( renderedContent ? { renderedContent } : {} ) } );
		canonicalRouteAliases.set( documentRequestUrl( url ), staticFiles ? `${ routePath }${ new URL( url ).search }` : routePath );
	}
	return { entrypointUrl, entrypointEntry: entrypointCandidates[ 0 ], routePathOf, retainedEntries, duplicateRoutes, canonicalRouteAliases, portableRedirects, missingRedirectTargets, duplicateSourceData, pathDiagnostics };
}
