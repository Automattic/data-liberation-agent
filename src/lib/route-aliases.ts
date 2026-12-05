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
 * an alias of that route. Every uncertain case keeps the route; routes without
 * such a sibling are never fetched.
 */
import { readDocument } from './parsed-documents.js';
import type { SiteRouteScope } from '../platform/types.js';
import { mapPool } from './concurrency.js';
import { safeFetch } from './media-fetch/safe-fetch.js';
import { SOURCE_DOCUMENT_MAX_BYTES, SOURCE_DOCUMENT_MAX_TOTAL_BYTES, sourceDocumentBudgetExceeded } from './source-document-policy.js';
import { documentRequestUrl } from './url/route-key.js';
import { routeInScope } from './url/route-scope.js';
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

/** Capture diagnostic code for a route whose own script moved it to another route while it loaded. */
export const ROUTE_ALIAS_CLIENT_REDIRECT = 'route_alias_client_redirect' as const satisfies DiagnosticCode;

export interface CanonicalRouteAlias {
	/** The inventory route that was skipped. */
	url: string;
	/** The inventory route its `rel=canonical` resolves to. */
	canonicalUrl: string;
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
	/** How many candidates were fetched to decide them. */
	probes: number;
}

/** Why a candidate was kept (no evidence to drop it). */
export type RouteAliasKept = 'fetch_failed' | 'http_status' | 'not_html' | 'redirected' | 'no_canonical' | 'canonical_not_in_inventory' | 'canonical_self' | 'canonical_not_captured' | 'drifted' | 'unreadable';

export interface RouteAliasProbeDetail extends RouteAliasProbeResult {
	kept: Array< { url: string; reason: RouteAliasKept } >;
}

const identity = ( url: string ): string | undefined => {
	try {
		return documentRequestUrl( url );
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
	const key = documentRequestUrl( target.href );
	if ( key === documentRequestUrl( route.href ) || ! routeInScope( key, routeScope ) ) return undefined;
	return key;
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
 * route in the same inventory. Bounded and advisory: any fetch, status, parse,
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
	const probe = async ( url: string ): Promise< unknown > => {
		if ( identity( url ) === sourceIdentity || ! routeInScope( url, input.routeScope ) ) return;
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
			kept.push( { url, reason: 'fetch_failed' } );
			return;
		}
		if ( sourceDocumentBudgetExceeded( response.body, limits.maxDocumentBytes ) ) return kept.push( { url, reason: 'fetch_failed' } );
		if ( response.status < 200 || response.status >= 300 ) return kept.push( { url, reason: 'http_status' } );
		const contentType = response.headers.get( 'content-type' ) ?? '';
		if ( ! /^text\/html(?:;|$)/i.test( contentType ) ) return kept.push( { url, reason: 'not_html' } );
		if ( isRouteDrift( response.finalUrl, url ) ) return kept.push( { url, reason: 'drifted' } );
		let canonical;
		try {
			canonical = canonicalLinkHref( response.body.toString( 'utf8' ), response.finalUrl );
		} catch {
			return kept.push( { url, reason: 'no_canonical' } );
		}
		if ( ! canonical ) return kept.push( { url, reason: 'no_canonical' } );
		const targetUrl = new URL( canonical );
		if ( targetUrl.host !== new URL( input.sourceUrl ).host && input.urls.some( candidate => {
			const route = new URL( candidate );
			return route.pathname === targetUrl.pathname && route.search === targetUrl.search;
		} ) ) {
			canonical = rebaseCanonicalUrl( targetUrl, input.sourceUrl, await entrypointHost() ).href;
		}
		const canonicalIdentity = identity( canonical );
		if ( ! canonicalIdentity || ! routeInScope( canonical, input.routeScope ) ) return kept.push( { url, reason: 'canonical_not_in_inventory' } );
		if ( canonicalIdentity === identity( url ) ) return kept.push( { url, reason: 'canonical_self' } );
		const target = inventoryIdentities.get( canonicalIdentity );
		if ( ! target ) return kept.push( { url, reason: 'canonical_not_in_inventory' } );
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
