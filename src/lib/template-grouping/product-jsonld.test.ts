import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { deriveMemberDocument } from './index.js';

const origin = 'https://example.test';
const product = ( sku: string ) => ( {
	'@type': 'Product', sku, url: `${ origin }/${ sku }`, offers: { price: sku === 'a' ? '10' : '12' },
} );
const context = { '@context': 'https://schema.org' };
const script = ( data: unknown ) => `<script type="application/ld+json">${ JSON.stringify( data ) }</script>`;
const page = ( id: string, data: string, body = id ) =>
	`<link rel="canonical" href="${ origin }/${ id }">${ data }<main>${ body }</main>`;

function derive( representative: string, member: string, processed = representative ) {
	const result = deriveMemberDocument( {
		repServerHtml: representative, repProcessedHtml: processed, memberServerHtml: member, baseUrl: product( 'a' ).url,
	} );
	if ( ! result.ok ) throw new Error( result.gate.reason );
	return load( result.html );
}

it( 'uses the member’s authored Product including its offer', () => {
	const record = ( id: string ) => ( { ...context, ...product( id ) } );
	const $ = derive( page( 'a', script( record( 'a' ) ) ), page( 'b', script( record( 'b' ) ) ) );
	expect( JSON.parse( $( 'script' ).text() ) ).toEqual( record( 'b' ) );
} );

it( 'updates only the Product in a graph even when body content is identical', () => {
	const graph = ( id: string ) => ( { ...context, '@graph': [ { '@type': 'Organization', url: product( id ).url }, product( id ) ] } );
	const $ = derive( page( 'a', script( graph( 'a' ) ) ), page( 'b', script( graph( 'b' ) ), 'a' ) );
	expect( JSON.parse( $( 'script' ).text() )[ '@graph' ] ).toEqual( [ graph( 'a' )[ '@graph' ][ 0 ], product( 'b' ) ] );
	expect( $( 'link' ).attr( 'href' ) ).toBe( product( 'b' ).url );
} );

it( 'leaves ambiguous, missing, conflicting and runtime-edited records alone', () => {
	const record = ( id: string ) => script( { ...context, ...product( id ) } );
	const rep = page( 'a', record( 'a' ) );
	for ( const data of [ '', record( 'b' ).repeat( 2 ), record( 'other' ) ] ) {
		expect( derive( rep, page( 'b', data ) )( 'script' ).text() ).toContain( '"sku":"a"' );
	}
	const edited = rep.replace( '"10"', '"15"' );
	expect( derive( rep, page( 'b', record( 'b' ) ), edited )( 'script' ).text() ).toContain( '"15"' );
} );
