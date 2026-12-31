import { describe, expect, it } from 'vitest';
import { releasableBreakRuns, releaseLineBreaks } from './line-break-decisions.js';
import type { LineBreakRunFacts } from './line-break-facts.js';

const run = ( text: string, facts: Partial< LineBreakRunFacts > = {} ): LineBreakRunFacts =>
	( { tag: 'p', text, natural: text.split( '\n' ).slice( 1 ).map( () => true ), fits: true, ...facts } );

describe( 'releasableBreakRuns', () => {
	it.each( [
		[ 'a break only some widths have', [ run( 'one two\nthree' ), run( 'one\ntwo three' ), run( 'one two three' ) ], [ { offset: 3, gap: ' ' }, { offset: 6, gap: ' ' } ] ],
		[ 'a split after a hyphen, which joins with nothing', [ run( '2019-\n2022' ), run( '2019-2022' ) ], [] ],
		[ 'a varying break beside an authored one', [ run( 'one\ntwo\nthree', { natural: [ false, true ] } ), run( 'one\ntwo three', { natural: [ false ] } ) ], [ { offset: 3, gap: '\n' }, { offset: 6, gap: ' ' } ] ],
	] as const )( 'releases %s', ( _name, runs, gaps ) => {
		expect( releasableBreakRuns( runs.map( sample => [ sample ] ) ) ).toEqual( [ expect.objectContaining( { tag: 'p', index: 0, count: 1, gaps } ) ] );
	} );

	it.each( [
		[ 'an authored break at every width', [ [ run( 'one\ntwo' ) ], [ run( 'one\ntwo' ) ] ] ],
		[ 'text without breaks', [ [ run( 'one two' ) ], [ run( 'one two' ) ] ] ],
		[ 'a break where the next word would have fitted', [ [ run( 'one\ntwo', { natural: [ false ] } ) ], [ run( 'one two' ) ] ] ],
		[ 'a line wider than its run', [ [ run( 'one\ntwo' ) ], [ run( 'one two', { fits: false } ) ] ] ],
		[ 'a blank line', [ [ run( 'one\n\ntwo' ) ], [ run( 'one two' ) ] ] ],
		[ 'a leading break', [ [ run( '\none two' ) ], [ run( 'one two' ) ] ] ],
		[ 'equal runs whose number changes', [ [ run( 'one\ntwo' ), run( 'one two' ) ], [ run( 'one two' ) ] ] ],
	] )( 'keeps %s', ( _name, samples ) => {
		expect( releasableBreakRuns( samples ) ).toEqual( [] );
	} );
} );

describe( 'releaseLineBreaks', () => {
	const released = ( body: string, gaps: Array< { offset: number; gap: string } >, key: string, whiteSpace?: string ) =>
		/<body>(.*)<\/body>/s.exec( releaseLineBreaks( `<html><head></head><body>${ body }</body></html>`, [ { tag: 'p', key, index: 0, count: 1, gaps, ...( whiteSpace ? { whiteSpace } : {} ) } ] ) )![ 1 ];

	it.each( [
		[ 'a bare break', '<p style="color: red;">one<br>two</p>', '<p style="color: red;white-space: normal">one two</p>' ],
		[ 'a break inside a wrapper', '<p><b>one<br>two</b></p>', '<p style="white-space: normal"><b>one two</b></p>' ],
		[ 'a break in a wrapper of its own', '<p><b class="x" data-blocks-engine-node-id="n1">one</b><b class="x" data-blocks-engine-node-id="n2"><br></b><b class="x" data-blocks-engine-node-id="n3">two</b></p>',
			'<p style="white-space: normal"><b class="x" data-blocks-engine-node-id="n1">one two</b></p>' ],
		[ 'a break between differently formatted words', '<p><b>one</b><br><i>two</i></p>', '<p style="white-space: normal"><b>one</b> <i>two</i></p>' ],
		[ 'a break beside its space', '<p>one <br>two</p>', '<p style="white-space: normal">one two</p>' ],
	] )( 'joins the words around %s', ( _name, body, expected ) => {
		expect( released( body, [ { offset: 3, gap: ' ' } ], 'onetwo', 'normal' ) ).toBe( expected );
	} );

	it( 'keeps authored breaks and other text', () => {
		expect( released( '<p>a<br>b<br>c</p><p>a<br>d</p>', [ { offset: 1, gap: '\n' }, { offset: 2, gap: ' ' } ], 'abc' ) ).toBe( '<p>a<br>b c</p><p>a<br>d</p>' );
	} );

	it( 'removes a break at a place no sampled width broke', () => {
		expect( released( '<p>a<br>b-<br>c</p>', [ { offset: 1, gap: ' ' } ], 'ab-c' ) ).toBe( '<p>a b-c</p>' );
	} );

	it( 'returns a document with nothing to release unchanged', () => {
		const html = '<p>one<br/>two';
		expect( releaseLineBreaks( html, [] ) ).toBe( html );
	} );
} );
