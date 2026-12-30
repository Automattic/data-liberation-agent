import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { deriveMemberDocument } from './index.js';

const button = ( key: string ) => `<button type="button" data-add-cart="${ key }">Buy</button>`;
function page( name: string, buttons: string, schema = name ) {
	const product = { '@context': 'https://schema.org', '@type': 'Product', name: schema, url: `https://example.test/${ schema }.html` };
	return `<link rel="canonical" href="https://example.test/${ name }.html"><script type="application/ld+json">${ JSON.stringify( product ) }</script><main><h1>${ name }</h1>${ buttons }</main>`;
}

const lamp = button( 'item-1' );
const chair = button( 'item-2' );
function derive( memberServerHtml: string, captured = lamp, server = lamp ) {
	const result = deriveMemberDocument( {
		repServerHtml: page( 'lamp', server ), repProcessedHtml: page( 'lamp', captured ),
		memberServerHtml, baseUrl: 'https://example.test/lamp.html',
	} );
	if ( ! result.ok ) throw new Error( result.gate.reason );
	return load( result.html )( 'button' ).toArray().map( node => node.attribs[ 'data-add-cart' ] );
}

it( 'carries the member’s explicit Buy key with its canonical Product', () => {
	expect( derive( page( 'chair', chair ) ) ).toEqual( [ 'item-2' ] );
} );

it( 'pairs the same button when its id changes with the product', () => {
	const first = lamp.replace( '<button', '<button id="buy-lamp"' );
	const second = chair.replace( '<button', '<button id="buy-chair"' );
	expect( derive( page( 'chair', second ), first, first ) ).toEqual( [ 'item-2' ] );
} );

it( 'does not promote uncertain actions into member keys', () => {
	expect( derive( page( 'chair', chair, 'lamp' ) ) ).toEqual( [ 'item-1' ] );
	const extra = '<script type="application/ld+json; charset=utf-8">{"@type":"Product","name":"lamp"}</script>';
	expect( derive( extra + page( 'chair', chair ) ) ).toEqual( [ 'item-1' ] );
	expect( derive( page( 'chair', button( '' ) ) ) ).toEqual( [ 'item-1' ] );
	expect( derive( page( 'chair', chair + lamp ), lamp + lamp, lamp + lamp ) ).toEqual( [ 'item-1', 'item-1' ] );
	expect( derive( page( 'chair', chair ), button( 'runtime' ) ) ).toEqual( [ 'runtime' ] );
} );

it( 'declines a subtree that replaces one Buy button with competing keys', () => {
	const result = deriveMemberDocument( {
		repServerHtml: page( 'lamp', lamp ), repProcessedHtml: page( 'lamp', lamp ),
		memberServerHtml: page( 'chair', chair + lamp ), baseUrl: 'https://example.test/lamp.html',
	} );
	expect( result ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
} );
