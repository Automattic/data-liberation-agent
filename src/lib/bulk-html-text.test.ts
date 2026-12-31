import { Parser, Tokenizer, type DefaultTreeAdapterMap, type ParserError } from 'parse5';
import { expect, it } from 'vitest';

const FRAGMENTS = [ '<', '</', '<!--', '-->', '<style>', '</style>', '</styl', '<script>', '</script>', '<!--<script>', '<textarea>', '</textarea>', '<title>', '</title>', '<div a="', '<p b=\'', '"', '\'', '>', '&amp;', '&am', '&#x41;', '&notit;', '&', '\r\n', '\r', '\n', '\0', '😀', '\ud800', 'é', '\u0001', '\ufdd0', 'abc', 'x{y:z}', ' ', '\t', '<svg><![CDATA[', ']]>', '=', '/', '`', 'a b', '<table>', 'plain text here' ];

/** The tree with source locations, and every parse error, of HTML written in chunks. */
function parsed( [ html, chunks ]: [ string, number[] ] ): string {
	const errors: ParserError[] = [];
	const parser = new Parser< DefaultTreeAdapterMap >( { sourceCodeLocationInfo: true, onParseError: error => errors.push( error ) } );
	let from = 0;
	for ( const size of chunks ) parser.tokenizer.write( html.slice( from, from += size ), false );
	parser.tokenizer.write( html.slice( from ), true );
	return JSON.stringify( [ parser.document, errors ], ( key, value ) => key === 'parentNode' ? undefined : value );
}

it( 'parses exactly as parse5 does, appending a run of text once', async () => {
	let seed = 7;
	const random = ( below: number ) => ( seed = ( seed * 1103515245 + 12345 ) & 0x7fffffff ) % below;
	const documents = Array.from( { length: 4000 }, (): [ string, number[] ] => [
		Array.from( { length: random( 30 ) + 1 }, () => FRAGMENTS[ random( FRAGMENTS.length ) ] ).join( '' ),
		Array.from( { length: random( 4 ) }, () => random( 12 ) + 1 ),
	] );
	const stock = documents.map( parsed );
	const prototype = Tokenizer.prototype as unknown as { _stateRawtext: ( codePoint: number ) => void };
	const stockRawtext = prototype._stateRawtext;
	let calls = 0;
	prototype._stateRawtext = function ( codePoint ) { calls++; stockRawtext.call( this, codePoint ); };

	await import( './bulk-html-text.js' );

	expect( documents.map( parsed ) ).toEqual( stock );
	calls = 0;
	parsed( [ `<style>${ 'a{b:c}'.repeat( 1000 ) }</style>`, [] ] );
	expect( calls ).toBeLessThan( 10 );
} );
