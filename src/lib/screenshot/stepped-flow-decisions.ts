/**
 * Node verdicts over stepped-flow facts (see `stepped-flow-capture.ts`): how a
 * step is answered, which button advances it, whether pressing it replaced the
 * step, and what the finished walks prove. Browser-free.
 */
import type { FlowButton, FlowControl, FlowFacts } from './stepped-flow-facts.js';

/** Typed into free fields; a request whose address carries one is withheld. */
export const SAMPLE_TEXT = 'dlasample';
export const SAMPLE_TEL = '5550100100';

export interface FlowAnswer { selector: string; label: string; fill?: string; option?: number }

const SAMPLES: Record< string, string > = {
	email: `${ SAMPLE_TEXT }@example.com`, url: `https://example.com/${ SAMPLE_TEXT }`, tel: SAMPLE_TEL, number: '1',
	date: '2030-01-15', time: '10:00', 'datetime-local': '2030-01-15T10:00', month: '2030-01', week: '2030-W03', color: '#336699', range: '1',
};

const PATTERNED = [ '55501', SAMPLE_TEL, '555-010-0100', '(555) 010-0100', '+15550100100', '5', '55', '555', '5550', 'AB1 2CD', 'A1B 2C3' ];
function sampleFor( { type, pattern }: Pick< FlowControl, 'type' | 'pattern' > ): string {
	const usual = SAMPLES[ type ] ?? SAMPLE_TEXT;
	if ( ! pattern ) return usual;
	try {
		const accepts = new RegExp( `^(?:${ pattern })$`, 'v' );
		return [ usual, ...PATTERNED ].find( sample => accepts.test( sample ) ) ?? usual;
	} catch { return usual; /* The browser ignores a pattern it cannot compile, too. */ }
}

/** One answer per group; `variant` picks which alternative, the last one in shorter groups. */
export function answersFor( controls: readonly FlowControl[], variant: number ): FlowAnswer[] {
	const groups = new Map< string, FlowControl[] >();
	for ( const control of controls ) groups.set( control.group, [ ...( groups.get( control.group ) ?? [] ), control ] );
	return [ ...groups.values() ].flatMap( members => {
		const control = members[ Math.min( variant, members.length - 1 ) ]!;
		const { selector, label } = control;
		if ( control.kind === 'choice' ) return [ { selector, label } ];
		if ( control.kind === 'check' ) return control.answered ? [] : [ { selector, label } ];
		if ( control.kind === 'field' ) return [ { selector, label, fill: sampleFor( control ) } ];
		// The first option of a list usually only asks for one.
		const options = control.options ?? [], first = options.length > 1 ? 1 : 0;
		const option = Math.min( first + variant, options.length - 1 );
		return options.length ? [ { selector, label: options[ option ]!, option } ] : [];
	} );
}

/** How many variants it takes to use every alternative of a step at least once. */
export function variantsOf( controls: readonly FlowControl[] ): number {
	const sizes = new Map< string, number >();
	for ( const control of controls ) {
		if ( control.kind === 'choice' ) sizes.set( control.group, ( sizes.get( control.group ) ?? 0 ) + 1 );
		if ( control.kind === 'select' ) sizes.set( control.group, Math.max( 1, ( control.options?.length ?? 1 ) - 1 ) );
	}
	return Math.max( 1, ...sizes.values() );
}

/** Which step this is, however it was reached: its questions and answers, not its running totals. */
export const stepKey = ( facts: Pick< FlowFacts, 'headings' | 'controls' > ): string =>
	JSON.stringify( [ facts.headings, facts.controls.map( control => [ control.type, control.name, control.groupLabel, control.label ] ) ] );

/**
 * The buttons that could advance an answered step, best first: those answering
 * enabled or revealed, then the control that advanced the previous step, then
 * the only other one. Never a submit control.
 */
export function advanceCandidates( before: readonly FlowButton[], after: readonly FlowButton[], previous?: FlowButton, back?: string ): Array< FlowButton & { enabledByAnswer: boolean } > {
	const ready = after.filter( button => button.enabled && ! button.submit && ( button.label !== back || button.label === previous?.label ) )
		.map( button => ( { ...button, enabledByAnswer: ! before.some( known => known.enabled && known.selector === button.selector ) } ) );
	const enabled = ready.filter( button => button.enabledByAnswer );
	if ( enabled.length ) return enabled;
	if ( ! previous ) return ready;
	const same = ready.filter( button => button.label === previous.label );
	if ( same.length ) return same;
	const again = ready.filter( button => button.selector === previous.selector );
	if ( again.length ) return again;
	// A step that can be submitted is the last one: what else it offers leads back.
	return ready.length === 1 && ! after.some( button => button.submit && button.enabled ) ? ready : [];
}

/**
 * Whether the step was replaced: none of its answers is still there and given.
 * An added message, an opened panel or a cleared form keep the step. When the
 * answer itself was the only act, none may still be there at all.
 */
export function stepReplaced( { atRest, answered, after, answers }: { atRest: FlowFacts; answered?: FlowFacts; after: FlowFacts; answers: readonly FlowAnswer[] } ): boolean {
	if ( ! answers.length && atRest.controls.length || after.text === atRest.text || after.text === answered?.text ) return false;
	return ! ( answered ?? atRest ).controls.some( control => answers.some( answer => answer.selector === control.selector ) &&
		after.controls.some( kept => kept.selector === control.selector && kept.label === control.label && ( ! answered || kept.answered ) ) );
}

export type FlowEndKind = 'screen' | 'submit' | 'navigation';
export interface FlowWalk {
	steps: string[];
	/** The answers given at each step, by label. */
	answers: string[][];
	/** Absent when the walk stopped before the flow did. */
	end?: { kind: FlowEndKind; key: string };
	stopped?: string;
}

/** What the walks prove about the whole flow. */
export function flowCoverage( walks: readonly FlowWalk[], variantsNeeded: number ): { coverage: 'complete' | 'partial'; reason?: string } {
	const partial = ( reason: string ) => ( { coverage: 'partial' as const, reason } );
	const sequence = ( walk: FlowWalk ) => JSON.stringify( walk.steps );
	const finished = walks.filter( walk => walk.end );
	if ( new Set( finished.map( sequence ) ).size > 1 ) return partial( 'the steps depend on the answers' );
	const stopped = walks.find( walk => ! walk.end );
	if ( stopped ) return partial( stopped.stopped ?? 'the walk did not reach the end' );
	if ( walks.length < variantsNeeded ) return partial( `${ walks.length } of ${ variantsNeeded } answers per step were tried` );
	return { coverage: 'complete' };
}
