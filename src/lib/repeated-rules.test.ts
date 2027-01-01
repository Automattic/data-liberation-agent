import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { afterEach, expect, it } from 'vitest';
import { dropRepeatedRules } from './repeated-rules.js';

const made: string[] = [];
afterEach( () => made.splice( 0 ).forEach( dir => rmSync( dir, { recursive: true } ) ) );

const sheet = ( css: string, devices = 'desktop', media = 'all', extra = '' ) => `<style data-blocks-engine-capture-device-style="${ devices }" data-blocks-engine-capture-source-media="${ media }" media="not all"${ extra }>${ css }</style>`;

/** The sheets of each page after the pass. */
function drop( ...pages: string[][] ): string[][] {
	const dir = mkdtempSync( join( tmpdir(), 'repeated-rules-' ) );
	made.push( dir );
	const paths = pages.map( ( sheets, index ) => {
		const path = join( dir, `${ index }.html` );
		writeFileSync( path, `<!doctype html><html><head>${ sheets.join( '' ) }</head><body><p class="a">A</p></body></html>` );
		return path;
	} );
	dropRepeatedRules( paths );
	return paths.map( path => {
		const $ = cheerio.load( readFileSync( path, 'utf8' ) );
		return $( 'style' ).toArray().map( element => $( element ).text().trim() );
	} );
}

it( 'drops a rule that a later sheet repeats, and one repeated in the same sheet', () => {
	expect( drop( [ sheet( '.a{color:red}.b>i{color:blue}' ), sheet( '.c{color:green}' ), sheet( '.a { color:red }' ) ] ) ).toEqual( [ [ '.b>i{color:blue}', '.c{color:green}', '.a { color:red }' ] ] );
	expect( drop( [ sheet( '.a{color:red}.b{color:blue}.a{color:red}' ) ] )[ 0 ]![ 0 ]!.match( /\.a/g ) ).toHaveLength( 1 );
} );

it.each( [
	[ 'another device loads it', sheet( '.a{color:red}', 'desktop mobile' ), sheet( '.a{color:red}.z{top:0}', 'mobile' ) ],
	[ 'the later sheet has another media', sheet( '.a{color:red}' ), sheet( '.a{color:red}', 'desktop', 'print' ) ],
	[ 'the later rule says something else', sheet( '.a{color:red}' ), sheet( '.a{color:red!important}' ) ],
	[ 'an at-rule holds it', sheet( '@layer base{.a{color:red}}' ), sheet( '@layer late{.a{color:red}}.a{color:red}' ) ],
	[ 'a layer inside it takes its place there', sheet( '.a{@layer one{color:red}}' ), sheet( '@layer two;.a{@layer one{color:red}}' ) ],
	[ 'a namespace changes its selector', sheet( '@namespace url(http://www.w3.org/2000/svg);.a{color:red}' ), sheet( '.a{color:red}' ) ],
	[ 'it is learned geometry', sheet( '.a{color:red}', 'desktop', 'all', ' data-blocks-engine-capture-fluid-rules=""' ), sheet( '.a{color:red}' ) ],
	[ 'a repeated sheet sets the order of the layers', sheet( '@layer base;.b{top:0}' ), sheet( '@layer late;.c{top:0}' ) ],
] )( 'keeps a rule when %s', ( _case, first, second ) => {
	const text = ( html: string ) => cheerio.load( html )( 'style' ).text();
	expect( drop( [ first, second ] ) ).toEqual( [ [ text( first ), text( second ) ] ] );
} );

it( 'drops a rule once later sheets together repeat it for all its devices', () => {
	expect( drop( [ sheet( '.a{color:red}.b{top:0}', 'desktop mobile' ), sheet( '.a{color:red}', 'mobile' ), sheet( '.a{color:red}' ) ] )[ 0 ]![ 0 ] ).toBe( '.b{top:0}' );
} );

it( 'keeps a sheet the same on every page that loads it', () => {
	const shared = sheet( '.a{color:red}.b{top:0}.c{left:0}' );
	// Both pages repeat `.b`, only the first repeats `.a`.
	const [ first, second ] = drop( [ shared, sheet( '.a{color:red}.b{top:0}' ) ], [ shared, sheet( '.b{top:0}' ) ] );
	expect( first![ 0 ] ).toBe( '.a{color:red}.c{left:0}' );
	expect( second![ 0 ] ).toBe( first![ 0 ] );
} );

it( 'empties the earlier copy of a whole sheet, unless it can set the order of layers', () => {
	const shared = '.a{color:red}@media print{.a{color:blue}}';
	expect( drop( [ sheet( shared ), sheet( '.b{top:0}' ), sheet( shared ) ] ) ).toEqual( [ [ '', '.b{top:0}', shared ] ] );
	const layered = '@layer base{.a{color:red}}';
	expect( drop( [ sheet( layered ), sheet( '@layer late{.a{color:blue}}' ), sheet( layered ) ] )[ 0 ]![ 0 ] ).toBe( layered );
} );
