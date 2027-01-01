import { describe, expect, it, vi } from 'vitest';
import type { SafeFetchResult } from './media-fetch/safe-fetch.js';
import {
	canonicalLinkHref,
	probeCanonicalRouteAliases,
	canonicalAliasCandidates,
	queryOnlyCanonicalTarget,
	StaticFileAliases,
} from './route-aliases.js';

function document( html: string, finalUrl = 'https://fixture.test/x' ): SafeFetchResult {
	return { finalUrl, status: 200, headers: new Headers( { 'content-type': 'text/html; charset=utf-8' } ), body: Buffer.from( html ) };
}

/** A safeFetch stand-in recording every request it saw. */
function fetchFixture( respond: ( url: string ) => SafeFetchResult | Error | Promise< SafeFetchResult | Error > ) {
	const seen: string[] = [];
	const fetch = ( async ( url: string ) => {
		seen.push( url );
		const outcome = await respond( url );
		if ( outcome instanceof Error ) throw outcome;
		return outcome;
	} ) as unknown as typeof import('./media-fetch/safe-fetch.js').safeFetch;
	return { seen, fetch };
}

it( 'proves default documents by bytes and shares the proof across alias batches', async () => {
	const origin = 'https://fixture.test';
	const { fetch, seen } = fetchFixture( url => document( url.endsWith( '.htm' ) ? 'different' : '<script src="site.js"></script>', url ) );
	const resolver = new StaticFileAliases( origin, fetch, async () => 'same visible content' );
	const root = `${ origin }/`;
	const index = `${ root }index.html`;
	const other = `${ root }index.htm`;
	const queryOnly = `${ root }contact.html`;
	expect( await resolver.aliases( [ index, other, `${ queryOnly }?room=x` ] ) ).toEqual( [
		{ url: index, canonicalUrl: root, identicalDocument: true, staticFiles: true },
		{ url: `${ queryOnly }?room=x`, canonicalUrl: queryOnly, renderedContent: true, staticFiles: true },
	] );
	expect( await resolver.aliases( [ `${ index }?a=1` ] ) ).toEqual( [
		{ url: `${ index }?a=1`, canonicalUrl: root, renderedContent: true, staticFiles: true },
	] );
	expect( seen.sort() ).toEqual( [ root, other, index ].sort() );
} );

it( 'keeps unverified queries, and shares render results between discovery batches', async () => {
	const base = 'https://fixture.test/product.html';
	const seen: string[] = [];
	const resolver = new StaticFileAliases( new URL( base ).origin, undefined, async url => {
		seen.push( url );
		return url.endsWith( '=missing' ) ? undefined : url === base ? 'catalog' : 'product';
	} );
	const first = `${ base }?id=1`;
	const second = `${ first }&view=full`;
	expect( await resolver.aliases( [ first ] ) ).toEqual( [] );
	expect( await resolver.aliases( [ first, second, `${ base }?id=missing` ] ) ).toEqual( [
		{ url: second, canonicalUrl: first, renderedContent: true, staticFiles: true },
	] );
	expect( seen ).toEqual( [ base, first, second, `${ base }?id=missing` ] );
	const renderAfterDeadline = vi.fn( async () => 'same' );
	const expired = new StaticFileAliases( new URL( base ).origin, undefined, renderAfterDeadline, 0 );
	expect( await expired.aliases( [ first ] ) ).toEqual( [] );
	expect( renderAfterDeadline ).not.toHaveBeenCalled();
} );

describe( 'canonical route-alias candidates', () => {
	it( 'names query-only siblings of another inventory route; singletons and base routes are never candidates', () => {
		const urls = [
			'https://fixture.test/', // singleton path: never a candidate
			'https://fixture.test/challenge-page/12', // base of a pair: not a candidate (no query)
			'https://fixture.test/challenge-page/12?programId=12', // candidate
		];
		expect( canonicalAliasCandidates( urls ) ).toEqual( [ 'https://fixture.test/challenge-page/12?programId=12' ] );
		const pair = canonicalAliasCandidates( [ 'https://fixture.test/articles/', 'https://fixture.test/articles/?lang=fr' ] );
		expect( pair ).toEqual( [ 'https://fixture.test/articles/?lang=fr' ] );
	} );
} );

describe( 'canonical link parsing', () => {
	it( 'resolves the first rel=canonical href against the response URL', () => {
		expect( canonicalLinkHref(
			'<link rel="icon" href="/f.ico"><link rel="canonical" href="/challenge-page/12">',
			'https://fixture.test/challenge-page/12?programId=12'
		) ).toBe( 'https://fixture.test/challenge-page/12' );
	} );
	it( 'is undefined without a canonical link', () => {
		expect( canonicalLinkHref( '<title>x</title>', 'https://fixture.test/' ) ).toBeUndefined();
	} );
} );

describe( 'canonical route-alias probe', () => {
	it( 'drops a query-only alias whose canonical is another inventory route and keeps every uncertain case', async () => {
		const ok = document( '<head><link rel="canonical" href="/challenge-page/12"></head><body></body>',
			'https://fixture.test/challenge-page/12?programId=12' );
		const urls = [
			'https://fixture.test/',
			'https://fixture.test/challenge-page/12',
			'https://fixture.test/challenge-page/12?programId=12',
			'https://fixture.test/kept-no-canonical',
			'https://fixture.test/kept-no-canonical?lang=fr',
			'https://fixture.test/kept-external-canonical',
			'https://fixture.test/kept-external-canonical?lang=de',
			'https://fixture.test/kept-failing',
			'https://fixture.test/kept-failing?lang=es',
		];
		const { seen, fetch } = fetchFixture( ( url ) => {
			if ( url.includes( 'kept-no-canonical' ) ) return document( `<body>${ url }</body>`, url );
			if ( url.includes( 'kept-external-canonical' ) ) return document( '<head><link rel="canonical" href="https://elsewhere.test/x"></head><body>' + url + '</body>', url );
			if ( url.includes( 'kept-failing' ) ) return new Error( 'network down' );
			return ok;
		} );
		const result = await probeCanonicalRouteAliases( { sourceUrl: 'https://fixture.test/', urls }, { fetch } );
		// Only query-only candidates were fetched, plus the base route of the two
		// whose canonical proved nothing, to compare bytes; the aliased route's
		// base, the singleton and the entrypoint were never requested.
		expect( seen.filter( url => url.includes( '?' ) ) ).toHaveLength( 4 );
		expect( seen.filter( url => ! url.includes( '?' ) ).sort() ).toEqual( [ 'https://fixture.test/kept-external-canonical', 'https://fixture.test/kept-no-canonical' ] );
		expect( result.probes ).toBe( 6 );
		expect( result.aliases ).toEqual( [ { url: 'https://fixture.test/challenge-page/12?programId=12', canonicalUrl: 'https://fixture.test/challenge-page/12' } ] );
		// Rows follow completion order, which the comparison request changes.
		expect( Object.fromEntries( result.kept.map( ( { url, reason } ) => [ new URL( url ).pathname, reason ] ) ) ).toEqual( {
			'/kept-no-canonical': 'no_canonical',
			'/kept-external-canonical': 'canonical_not_in_inventory',
			'/kept-failing': 'fetch_failed',
		} );
	} );

	it( 'keeps an alias that only declares itself canonical and never fetches anything without candidates', async () => {
		const self = document( '<head><link rel="canonical" href="/challenge-page/12?programId=12"></head><body></body>',
			'https://fixture.test/challenge-page/12?programId=12' );
		const { seen, fetch } = fetchFixture( () => self );
		const pointed = await probeCanonicalRouteAliases( { sourceUrl: 'https://fixture.test/',
			urls: [ 'https://fixture.test/', 'https://fixture.test/challenge-page/12', 'https://fixture.test/challenge-page/12?programId=12' ] }, { fetch } );
		expect( pointed.aliases ).toEqual( [] );
		expect( pointed.kept ).toEqual( [ { url: 'https://fixture.test/challenge-page/12?programId=12', reason: 'canonical_self' } ] );

		const none = fetchFixture( () => { throw new Error( 'must not fetch' ); } );
		const without = await probeCanonicalRouteAliases( { sourceUrl: 'https://fixture.test/',
			urls: [ 'https://fixture.test/', 'https://fixture.test/challenge-page/12' ] }, { fetch: none.fetch } );
		expect( without ).toEqual( { aliases: [], probes: 0, kept: [] } );
		expect( none.seen ).toEqual( [] );
	} );

	it( 'keeps query renditions that name each other as canonical instead of dropping the document', async () => {
		// Two query renditions of one path, each declaring the other canonical:
		// dropping both would leave the capture with neither.
		const urls = [ 'https://fixture.test/', 'https://fixture.test/list?sort=a', 'https://fixture.test/list?sort=b' ];
		const { fetch } = fetchFixture( ( url ) => document(
			`<head><link rel="canonical" href="${ url.endsWith( 'sort=a' ) ? '/list?sort=b' : '/list?sort=a' }"></head><body></body>`, url ) );
		const result = await probeCanonicalRouteAliases( { sourceUrl: 'https://fixture.test/', urls }, { fetch } );
		expect( result.aliases ).toEqual( [] );
		expect( result.kept.map( ( { reason } ) => reason ) ).toEqual( [ 'canonical_not_captured', 'canonical_not_captured' ] );
	} );

	it.each( [
		{ name: 'a script-free page', html: '<body><h1>Index</h1></body>', alias: true },
		{ name: 'an app shell that reads the query in the browser', html: '<body><div id="root"></div><script type="module" src="/app.js"></script></body>', alias: false },
	] )( 'treats a query variant with identical HTML as the same page only without a script: $name', async ( { html, alias } ) => {
		const urls = [ 'https://fixture.test/', 'https://fixture.test/detail', 'https://fixture.test/detail?id=1', 'https://fixture.test/detail?id=2' ];
		const { fetch } = fetchFixture( url => document( html, url ) );
		const { aliases } = await probeCanonicalRouteAliases( { sourceUrl: urls[ 0 ], urls }, { fetch } );
		expect( aliases.map( ( { url } ) => url ).sort() ).toEqual( alias ? urls.slice( 2 ) : [] );
	} );

	it( 'keeps a route whose probe response cannot be read instead of failing the capture', async () => {
		const fetch = async ( url: string ) => ( { finalUrl: url } ) as unknown as Awaited< ReturnType< typeof import( './media-fetch/safe-fetch.js' ).safeFetch > >;
		const result = await probeCanonicalRouteAliases( { sourceUrl: 'https://fixture.test/',
			urls: [ 'https://fixture.test/', 'https://fixture.test/a', 'https://fixture.test/a?b=1' ] }, { fetch } );
		expect( result ).toEqual( { aliases: [], probes: 1, kept: [ { url: 'https://fixture.test/a?b=1', reason: 'unreadable' } ] } );
	} );
} );

describe( 'rendered query-only canonical target', () => {
	it( 'names the canonical route of a query rendition and keeps every other route as its own page', () => {
		const scope = { origin: 'https://fixture.test', pathPrefixes: [ '/@author' ] };
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author?source=list-0', 'https://fixture.test/@author', scope ) ).toBe( 'https://fixture.test/@author' );
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author/post-1?source=list-1', '/@author/post-1#top', scope ) ).toBe( 'https://fixture.test/@author/post-1' );
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/list?page=2&ref=a', '/list?page=2' ) ).toBe( 'https://fixture.test/list?page=2' );
		// No query, no canonical, a self canonical, another path or origin, or out of scope.
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author', 'https://fixture.test/@author?x=1', scope ) ).toBeUndefined();
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author?x=1', undefined, scope ) ).toBeUndefined();
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author?x=1', '/@author?x=1#a', scope ) ).toBeUndefined();
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/list?b=2&a=1', '/list?a=1&b=2' ) ).toBeUndefined();
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author/post-1?x=1', '/@author', scope ) ).toBeUndefined();
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/@author?x=1', 'https://other.test/@author', scope ) ).toBeUndefined();
		expect( queryOnlyCanonicalTarget( 'https://fixture.test/elsewhere?x=1', '/elsewhere', scope ) ).toBeUndefined();
	} );
} );
