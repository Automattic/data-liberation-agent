/**
 * Canonical route-alias dedupe (#835).
 *
 * Route inventory dedupes only by document request identity, so discovery can
 * hold the same document under two inventory routes that differ by query string
 * alone (a sitemap URL and an in-page link, for example). Each spent route pays
 * the full browser pipeline and export then confirms with the captured
 * `rel=canonical` that the pair was one document all along (`routes.duplicates`).
 *
 * Here the confirmation happens before capture, on the cheapest evidence:
 * candidates — query siblings or paths ending in another inventory path —
 * are fetched as server HTML with the same bounded policy as template
 * grouping. A candidate whose `rel=canonical` resolves, by document request
 * identity, to another inventory route is dropped from capture and recorded as
 * an alias of that route. A query variant without that declaration is also an
 * alias when its server HTML has no script and is byte-identical to its
 * query-less inventory route, which is fetched once for the comparison. Every uncertain case keeps
 * the route; other routes are never fetched.
 *
 * Trusted static sources opt into a separate rule: query aliases need light
 * rendered-content proof; directory/default-document aliases need byte proof.
 */
import { createHash } from 'node:crypto';
import { readDocument } from './parsed-documents.js';
import type { SiteRouteScope } from '../platform/types.js';
import { mapPool } from './concurrency.js';
import { safeFetch } from './media-fetch/safe-fetch.js';
import { SOURCE_DOCUMENT_MAX_BYTES, SOURCE_DOCUMENT_MAX_TOTAL_BYTES, sourceDocumentBudgetExceeded } from './source-document-policy.js';
import { documentRequestUrl, staticFileRequestUrl } from './url/route-key.js';
import { routeInScope, scopedRouteKey } from './url/route-scope.js';
import { isRouteDrift } from './screenshot/document-integrity.js';
import type { DiagnosticCode } from './diagnostics/codes.js';

export const ROUTE_ALIAS_LIMITS = {
	/** Requests in flight at once, as in rendered inspection (#746). */
	concurrency: 6,
	requestTimeoutMs: 15_000,
	/** Markup budget per document; total bytes keep `SOURCE_DOCUMENT_MAX_TOTAL_BYTES`. */
	maxDocumentBytes: SOURCE_DOCUMENT_MAX_BYTES,
} as const;

/** Discovery diagnostic code for a route skipped because its canonical is another inventory route. */
export const ROUTE_ALIAS_CANONICAL = 'route_alias_canonical' as const satisfies DiagnosticCode;

/** Discovery diagnostic code for a query variant skipped because it serves its query-less route's exact bytes. */
export const ROUTE_ALIAS_IDENTICAL_DOCUMENT = 'route_alias_identical_document' as const satisfies DiagnosticCode;

/** Capture diagnostic code for a route whose own script moved it to another route while it loaded. */
export const ROUTE_ALIAS_CLIENT_REDIRECT = 'route_alias_client_redirect' as const satisfies DiagnosticCode;

export interface CanonicalRouteAlias {
	/** The inventory route that was skipped. */
	url: string;
	/** The route it is captured as, which may be introduced by the alias. */
	canonicalUrl: string;
	/** Set when byte-identical server HTML, not `rel=canonical`, proved the alias. */
	identicalDocument?: true;
	/** A static-file alias carries its navigation query into the export. */
	staticFiles?: true;
	/** A light render proved that the addresses show the same content. */
	renderedContent?: true;
}

/** Share proofs and query representatives across entry, inventory and linked discovery. */
export class StaticFileAliases {
	private readonly digests = new Map< string, Promise< string | undefined > >();

	private readonly rendered = new Map< string, string | undefined >();
	private readonly representatives = new Map< string, Map< string, string > >();

	constructor( readonly origin: string, private readonly fetch = safeFetch, private readonly render?: ( url: string, routeScope?: SiteRouteScope ) => Promise< string | undefined >, private readonly deadline = Infinity ) {}

	private digest( url: string ): Promise< string | undefined > {
		let proof = this.digests.get( url );
		if ( ! proof ) {
			const timeoutMs = Math.max( 1, Math.min( ROUTE_ALIAS_LIMITS.requestTimeoutMs, this.deadline - Date.now() ) );
			proof = this.fetch( url, {
				timeoutMs, signal: AbortSignal.timeout( timeoutMs ), maxBytes: ROUTE_ALIAS_LIMITS.maxDocumentBytes,
				maxRedirects: 0,
			} ).then( response => response.status === 200 && /^text\/html(?:;|$)/i.test( response.headers.get( 'content-type' ) ?? '' )
				? createHash( 'sha256' ).update( response.body ).digest( 'hex' ) : undefined, () => undefined );
			this.digests.set( url, proof );
		}
		return proof;
	}

	async aliases( urls: readonly string[], routeScope?: SiteRouteScope ): Promise< CanonicalRouteAlias[] > {
		const offered = [ ...new Set( urls.map( documentRequestUrl ) ) ].filter( url => new URL( url ).origin === this.origin && routeInScope( url, routeScope ) );
		const rows = await mapPool( offered, ROUTE_ALIAS_LIMITS.concurrency, async url => {
			const base = staticFileRequestUrl( url );
			const directory = new URL( './', base ).href;
			if ( Date.now() < this.deadline && /\/index\.html?$/.test( new URL( base ).pathname ) && routeInScope( directory, routeScope ) ) {
				const [ index, folder ] = await Promise.all( [ this.digest( base ), this.digest( directory ) ] );
				if ( index && index === folder ) return { url, base, target: directory };
			}
			return { url, base, target: base };
		} );
		const queries = rows.filter( ( { url, base } ) => url !== base && routeInScope( base, routeScope ) );
		const render = this.render;
		// Entry, inventory and linked-frontier batches run in sequence. Pool
		// unique addresses, not pairs, so shared bases don't spend extra slots.
		if ( render ) {
			const addresses = [ ...new Set( queries.flatMap( ( { url, base, target } ) => [ base, target, url ] ) ) ];
			await mapPool( addresses.filter( url => ! this.rendered.has( url ) ), ROUTE_ALIAS_LIMITS.concurrency, async url => {
				const digest = Date.now() < this.deadline ? await render( url, routeScope ).catch( () => undefined ) : undefined;
				this.rendered.set( url, Date.now() < this.deadline ? digest : undefined );
			} );
		}
		const aliases: CanonicalRouteAlias[] = [];
		for ( const { url, base, target } of rows ) {
			if ( url === base ) {
				if ( base !== target ) aliases.push( { url, canonicalUrl: target, identicalDocument: true, staticFiles: true } );
				continue;
			}
			const digest = this.rendered.get( url );
			if ( digest === undefined || ! routeInScope( base, routeScope ) || this.rendered.get( base ) === undefined ) continue;
			const siblings = this.representatives.get( base ) ?? new Map< string, string >();
			const representative = digest === this.rendered.get( base ) && digest === this.rendered.get( target ) ? target : siblings.get( digest );
			if ( representative && representative !== url ) {
				aliases.push( { url, canonicalUrl: representative, renderedContent: true, staticFiles: true } );
			} else if ( ! representative ) {
				siblings.set( digest, url );
				this.representatives.set( base, siblings );
			}
		}
		return aliases;
	}
}

export interface RouteAliasProbeInput {
	sourceUrl: string;
	/** Deduplicated inventory, entrypoint included. */
	urls: readonly string[];
	/** Restrict probes to newly offered routes, retaining the full target inventory. */
	candidateUrls?: readonly string[];
	routeScope?: SiteRouteScope;
	limits?: Partial< typeof ROUTE_ALIAS_LIMITS >;
}

export interface RouteAliasProbeResult {
	aliases: CanonicalRouteAlias[];
	/** How many documents were fetched to decide them. */
	probes: number;
}

/** Why a candidate was kept (no evidence to drop it). */
export type RouteAliasKept = 'fetch_failed' | 'http_status' | 'not_html' | 'redirected' | 'no_canonical' | 'canonical_not_in_inventory' | 'canonical_self' | 'canonical_not_captured' | 'drifted' | 'unreadable';

export interface RouteAliasProbeDetail extends RouteAliasProbeResult {
	kept: Array< { url: string; reason: RouteAliasKept } >;
}

const identity = ( url: string ): string | undefined => {
	try {
		return scopedRouteKey( url );
	} catch {
		return undefined;
	}
};

/**
 * Candidates: same-origin query siblings and routes whose path ends with
 * another inventory path at a segment boundary. Query siblings come first.
 */
export function canonicalAliasCandidates( urls: readonly string[] ): string[] {
	const byDocument = new Map< string, string >();
	const byPath = new Map< string, string[] >();
	for ( const url of urls ) {
		const key = identity( url );
		if ( ! key || byDocument.has( key ) ) continue;
		byDocument.set( key, url );
		try {
			const route = new URL( url );
			const pathKey = `${ route.origin }${ route.pathname }`;
			const group = byPath.get( pathKey ) ?? [];
			group.push( url );
			byPath.set( pathKey, group );
		} catch {
			// An unparseable inventory entry cannot be a candidate; keep it as-is.
		}
	}
	const candidates = new Set( [ ...byPath.values() ].filter( group => group.length > 1 ).flatMap( group => group.filter( url => new URL( url ).search !== '' ) ) );
	for ( const url of byDocument.values() ) {
		const route = new URL( url );
		// Walk segment boundaries, not arbitrary string suffixes; `/` is not a sibling.
		for ( let slash = route.pathname.indexOf( '/', 1 ); slash > 0; slash = route.pathname.indexOf( '/', slash + 1 ) ) {
			const suffix = route.pathname.slice( slash );
			if ( suffix !== '/' && byPath.has( `${ route.origin }${ suffix }` ) ) {
				candidates.add( url );
				break;
			}
		}
	}
	return [ ...candidates ];
}

/**
 * The route a query rendition declares itself an alias of: its `rel=canonical`
 * differs from it by the query string alone (the same evidence #835 reads from
 * server HTML, read here from the rendered document). Undefined for a
 * query-less route, a self canonical, a different path or origin, or a
 * canonical outside the route scope — each keeps the route as its own page.
 */
export function queryOnlyCanonicalTarget( url: string, canonical: string | undefined, routeScope?: SiteRouteScope ): string | undefined {
	if ( ! canonical ) return undefined;
	let route: URL;
	let target: URL;
	try {
		route = new URL( url );
		target = new URL( canonical, url );
	} catch {
		return undefined;
	}
	if ( ! route.search || target.origin !== route.origin || target.pathname !== route.pathname ) return undefined;
	if ( scopedRouteKey( target.href ) === scopedRouteKey( route.href ) || ! routeInScope( target.href, routeScope ) ) return undefined;
	return documentRequestUrl( target.href );
}

/** First `<link rel="canonical">` of a server-HTML fragment, resolved against the response. */
export function canonicalLinkHref( html: string, baseUrl: string ): string | undefined {
	const $ = readDocument( html );
	for ( const element of $( 'link[rel]' ).toArray() ) {
		const relations = ( element.attribs.rel ?? '' ).toLowerCase().split( /\s+/ );
		if ( ! relations.includes( 'canonical' ) ) continue;
		const href = ( element.attribs.href ?? '' ).trim();
		if ( ! href ) continue;
		try {
			return new URL( href, baseUrl ).href;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Only an entrypoint self-canonical can authorize a different HTTP(S) host. */
export function entrypointCanonicalHost( sourceUrl: string, html: string, openGraph?: unknown ): string | undefined {
	const source = new URL( sourceUrl );
	const og = readDocument( html )( 'meta[property="og:url"]' ).first().attr( 'content' );
	for ( const value of [ canonicalLinkHref( html, sourceUrl ), openGraph ?? og ] ) {
		if ( typeof value !== 'string' ) continue;
		try {
			const target = new URL( value, sourceUrl );
			if ( [ 'http:', 'https:' ].includes( target.protocol ) && target.host !== source.host &&
				target.pathname === source.pathname && target.search === source.search ) return target.host;
		} catch { /* Malformed metadata is not proof. */ }
	}
	return undefined;
}

/** Rebase only metadata on the proven host; ordinary links are not origin aliases. */
export function rebaseCanonicalUrl( target: URL, sourceUrl: string, aliasHost?: string ): URL {
	if ( aliasHost && target.host === aliasHost && [ 'http:', 'https:' ].includes( target.protocol ) ) {
		const source = new URL( sourceUrl );
		target.protocol = source.protocol;
		target.host = source.host;
	}
	return target;
}

/**
 * Drop inventory routes whose server-HTML `rel=canonical` resolves to another
 * route in the same inventory, or whose bytes are those of their query-less
 * inventory route. Bounded and advisory: any fetch, status, parse,
 * scope or resolution problem keeps the candidate, as does a source redirect.
 */
export async function probeCanonicalRouteAliases(
	input: RouteAliasProbeInput,
	dependencies: { fetch: typeof safeFetch } = { fetch: safeFetch }
): Promise< RouteAliasProbeDetail > {
	const limits: typeof ROUTE_ALIAS_LIMITS = { ...ROUTE_ALIAS_LIMITS, ...input.limits };
	const offered = input.candidateUrls && new Set( input.candidateUrls );
	const candidates = canonicalAliasCandidates( input.urls ).filter( url => ! offered || offered.has( url ) );
	if ( ! candidates.length ) return { aliases: [], probes: 0, kept: [] };
	const sourceIdentity = identity( input.sourceUrl );
	const inventoryIdentities = new Map< string, string >();
	for ( const url of input.urls ) {
		const key = identity( url );
		if ( key ) inventoryIdentities.set( key, url );
	}
	const kept: Array< { url: string; reason: RouteAliasKept } > = [];
	const aliases: CanonicalRouteAlias[] = [];
	let probes = 0;
	// Fetch proof only when a candidate actually names a different host. Share
	// that bounded request across concurrent candidates; uncertainty keeps them.
	let aliasHost: Promise< string | undefined > | undefined;
	const entrypointHost = () => aliasHost ??= ( async () => {
		try {
			const response = await dependencies.fetch( input.sourceUrl, {
				timeoutMs: limits.requestTimeoutMs, maxBytes: SOURCE_DOCUMENT_MAX_TOTAL_BYTES,
				authorizeUrl: ( target: string ) => {
					if ( ! routeInScope( target, input.routeScope ) ) throw new Error( 'Canonical proof request is outside the adapter route scope' ); // failure-class: operational
				},
			} );
			if ( response.status < 200 || response.status >= 300 ||
				! /^text\/html(?:;|$)/i.test( response.headers.get( 'content-type' ) ?? '' ) ||
				isRouteDrift( response.finalUrl, input.sourceUrl ) ||
				sourceDocumentBudgetExceeded( response.body, limits.maxDocumentBytes ) ) return undefined;
			return entrypointCanonicalHost( input.sourceUrl, response.body.toString( 'utf8' ) );
		} catch { return undefined; }
	} )();
	/** One route's own server HTML, or why it proves nothing. */
	const fetchDocument = async ( url: string ): Promise< { finalUrl: string; body: Buffer } | RouteAliasKept > => {
		probes++;
		let response;
		try {
			response = await dependencies.fetch( url, {
				timeoutMs: limits.requestTimeoutMs,
				maxBytes: SOURCE_DOCUMENT_MAX_TOTAL_BYTES,
				authorizeUrl: ( target: string ) => {
					if ( ! routeInScope( target, input.routeScope ) ) throw new Error( 'Canonical alias request is outside the adapter route scope' ); // failure-class: operational
				},
			} );
		} catch {
			return 'fetch_failed';
		}
		if ( sourceDocumentBudgetExceeded( response.body, limits.maxDocumentBytes ) ) return 'fetch_failed';
		if ( response.status < 200 || response.status >= 300 ) return 'http_status';
		const contentType = response.headers.get( 'content-type' ) ?? '';
		if ( ! /^text\/html(?:;|$)/i.test( contentType ) ) return 'not_html';
		if ( isRouteDrift( response.finalUrl, url ) ) return 'drifted';
		return response;
	};
	// Digests, so a listing's variants share one request without retaining its document.
	const digest = ( body: Buffer ) => createHash( 'sha256' ).update( body ).digest( 'hex' );
	const baseDigests = new Map< string, Promise< string | undefined > >();
	/**
	 * The query-less inventory route serving exactly this query variant's bytes.
	 * A page with a script proves nothing: a client-rendered app answers every
	 * address with one shell and reads the query in the browser.
	 */
	const identicalBase = async ( url: string, body: Buffer ): Promise< string | undefined > => {
		const address = new URL( url );
		if ( ! address.search || /<script\b|\sonload\s*=/i.test( body.toString( 'utf8' ) ) ) return undefined;
		address.search = '';
		const base = inventoryIdentities.get( scopedRouteKey( address.href ) );
		if ( ! base || ! routeInScope( base, input.routeScope ) ) return undefined;
		let baseDigest = baseDigests.get( base );
		if ( ! baseDigest ) baseDigests.set( base, baseDigest = fetchDocument( base ).then( document => typeof document === 'string' ? undefined : digest( document.body ), () => undefined ) );
		return await baseDigest === digest( body ) ? base : undefined;
	};
	const probe = async ( url: string ): Promise< unknown > => {
		if ( identity( url ) === sourceIdentity || ! routeInScope( url, input.routeScope ) ) return;
		const response = await fetchDocument( url );
		if ( typeof response === 'string' ) return kept.push( { url, reason: response } );
		// Without a canonical naming another inventory route, identical bytes are the remaining proof.
		const keepUnlessIdentical = async ( reason: RouteAliasKept ) => {
			const base = await identicalBase( url, response.body );
			return base ? aliases.push( { url, canonicalUrl: base, identicalDocument: true } ) : kept.push( { url, reason } );
		};
		let canonical;
		try {
			canonical = canonicalLinkHref( response.body.toString( 'utf8' ), response.finalUrl );
		} catch {
			return keepUnlessIdentical( 'no_canonical' );
		}
		if ( ! canonical ) return keepUnlessIdentical( 'no_canonical' );
		const targetUrl = new URL( canonical );
		if ( targetUrl.host !== new URL( input.sourceUrl ).host && input.urls.some( candidate => {
			const route = new URL( candidate );
			return route.pathname === targetUrl.pathname && route.search === targetUrl.search;
		} ) ) {
			canonical = rebaseCanonicalUrl( targetUrl, input.sourceUrl, await entrypointHost() ).href;
		}
		const canonicalIdentity = identity( canonical );
		if ( ! canonicalIdentity || ! routeInScope( canonical, input.routeScope ) ) return keepUnlessIdentical( 'canonical_not_in_inventory' );
		if ( canonicalIdentity === identity( url ) ) return kept.push( { url, reason: 'canonical_self' } );
		const target = inventoryIdentities.get( canonicalIdentity );
		if ( ! target ) return keepUnlessIdentical( 'canonical_not_in_inventory' );
		aliases.push( { url, canonicalUrl: target } );
	};
	// Advisory: a malformed response from any candidate keeps that route rather
	// than ending the capture.
	await mapPool( candidates, limits.concurrency, url => probe( url ).catch( () => { kept.push( { url, reason: 'unreadable' } ); } ) );
	// A route survives only as some alias's target if it is itself captured: when
	// candidates name each other (or a chain ends on a dropped candidate), keep
	// them all rather than drop the document.
	const dropped = new Set( aliases.map( ( { url } ) => identity( url ) ) );
	const surviving = aliases.filter( ( { canonicalUrl } ) => ! dropped.has( identity( canonicalUrl ) ) );
	for ( const { url } of aliases ) if ( ! surviving.some( alias => alias.url === url ) ) kept.push( { url, reason: 'canonical_not_captured' } );
	return { aliases: surviving, probes, kept };
}
