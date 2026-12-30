import { describe, expect, it } from 'vitest';
import { advanceCandidates, answersFor, flowCoverage, stepReplaced, type FlowWalk } from './stepped-flow-decisions.js';
import type { FlowButton, FlowControl, FlowFacts } from './stepped-flow-facts.js';

const button = ( label: string, enabled = true, submit = false ): FlowButton => ( { selector: `#${ label }`, label, enabled, submit } );
const field = ( label: string, extra: Partial< FlowControl > = {} ): FlowControl => ( { selector: `#${ label }`, group: label, label, kind: 'field', type: 'text', answered: false, ...extra } );
const facts = ( text: string, controls: FlowControl[] ): FlowFacts => ( { headings: [], text, html: '', controls, buttons: [], choiceLists: [] } );

describe( 'stepped-flow decisions', () => {
	it.each< [ string, FlowButton[], FlowButton[], FlowButton | undefined, string | undefined, string[] ] >( [
		[ 'the button an answer enabled wins', [ button( 'Skip' ), button( 'Next', false ) ], [ button( 'Skip' ), button( 'Next' ) ], undefined, undefined, [ 'Next' ] ],
		[ 'a first step offers every button', [ button( 'Dates' ), button( 'Next' ) ], [ button( 'Dates' ), button( 'Next' ) ], undefined, undefined, [ 'Dates', 'Next' ] ],
		[ 'a later step repeats what advanced the last', [ button( 'Back' ), button( 'Next' ) ], [ button( 'Back' ), button( 'Next' ) ], button( 'Next' ), undefined, [ 'Next' ] ],
		[ 'a submit control is never one', [ button( 'Send', false, true ) ], [ button( 'Send', true, true ) ], button( 'Next' ), undefined, [] ],
		[ 'beside a submit control the other leads back', [ button( 'Back' ), button( 'Send', true, true ) ], [ button( 'Back' ), button( 'Send', true, true ) ], button( 'Next' ), undefined, [] ],
		[ 'a proven back control is not one', [ button( 'Back' ) ], [ button( 'Back' ) ], button( 'Next' ), 'Back', [] ],
	] )( 'advance: %s', ( _name, before, after, previous, back, expected ) => {
		expect( advanceCandidates( before, after, previous, back ).map( item => item.label ) ).toEqual( expected );
	} );

	it.each< [ string, FlowFacts, boolean ] >( [
		[ 'other controls replaced it', facts( 'two', [ field( 'Email' ) ] ), true ],
		[ 'a message was added', facts( 'one, required', [ field( 'Name', { answered: true } ) ] ), false ],
		[ 'nothing changed', facts( 'one', [ field( 'Name', { answered: true } ) ] ), false ],
	] )( 'replaced: %s', ( _name, after, expected ) => {
		const atRest = facts( 'one', [ field( 'Name' ) ] ), answered = facts( 'one', [ field( 'Name', { answered: true } ) ] );
		expect( stepReplaced( { atRest, answered, after, answers: answersFor( atRest.controls, 0 ) } ) ).toBe( expected );
	} );

	it( 'answers a field with a sample its pattern accepts', () => {
		expect( answersFor( [ field( 'Zip', { pattern: '[0-9]{5}' } ), field( 'Broken', { pattern: '[' } ) ], 0 ).map( answer => answer.fill ) ).toEqual( [ '55501', 'dlasample' ] );
	} );

	const walk = ( steps: string[], stopped?: string ): FlowWalk => ( { steps, answers: [], ...( stopped ? { stopped } : { end: { kind: 'screen', key: 'end' } } ) } );
	it.each< [ string, FlowWalk[], number, string | undefined ] >( [
		[ 'every alternative, one sequence', [ walk( [ 'a', 'b' ] ), walk( [ 'a', 'b' ] ) ], 2, undefined ],
		[ 'sequences differ', [ walk( [ 'a', 'b' ] ), walk( [ 'a', 'c' ] ) ], 2, 'the steps depend on the answers' ],
		[ 'a walk stopped', [ walk( [ 'a', 'b' ] ), walk( [ 'a' ], 'stuck' ) ], 2, 'stuck' ],
		[ 'too many alternatives', [ walk( [ 'a', 'b' ] ) ], 9, '1 of 9 answers per step were tried' ],
	] )( 'coverage: %s', ( _name, walks, needed, reason ) => {
		expect( flowCoverage( walks, needed ) ).toEqual( reason ? { coverage: 'partial', reason } : { coverage: 'complete' } );
	} );
} );
