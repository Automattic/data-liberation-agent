import { describe, expect, it } from 'vitest';
import {
	CHOICE_RESTORE_FAILURE,
	DETERMINED_REPLAY,
	EMPTY_DISCOVERY,
	drivableGroup,
	drivenReplay,
	finalizeChoiceRecords,
	foldDiscovery,
	groupVerdict,
	historyReplay,
	regionMemberCaptured,
	replayHistories,
	restoreFailedReplay,
	selectableInteraction,
	selectedMemberIndex,
	sharedRegionIndex,
	type GroupDiscoveryFacts,
	type MemberObservationFact,
	type RawSelectableRecord,
} from './selectable-set-decisions.js';

const observed = ( overrides: Partial< MemberObservationFact > = {} ): MemberObservationFact => ( {
	kind: 'observed',
	external: false,
	watched: true,
	groupChanged: false,
	fps: [ 0 ],
	textLengths: [ 10 ],
	selected: [ null, null ],
	...overrides,
} );

const record = ( overrides: Partial< RawSelectableRecord > = {} ): RawSelectableRecord => ( {
	status: 'captured',
	trigger: { selector: 'body > div > button', tag: 'button', label: 'One' },
	set: { selector: 'body > div', size: 2, index: 0 },
	...overrides,
} );

const choiceGroup = ( html = '<div></div>' ): NonNullable< RawSelectableRecord[ 'choiceGroup' ] > => ( {
	group: { selector: 'body > div', tag: 'div' },
	choices: [ { index: 0, selector: 'body > div > button', tag: 'button', value: null } ],
	transition: { selectedIndex: 0, selected: [ true ], html },
	replay: 'activation-determined',
	restoration: 'unverified',
	coverage: 'partial',
} );

describe( 'selectedMemberIndex', () => {
	it.each( [
		[ 'prefers the first ARIA-flagged member', [ { flagged: false, className: 'a' }, { flagged: true, className: 'a' }, { flagged: true, className: 'b' } ], 1 ],
		[ 'falls back to the only member with a unique class list', [ { flagged: false, className: 'tab' }, { flagged: false, className: 'tab active' }, { flagged: false, className: 'tab' } ], 1 ],
		[ 'is undefined when every class list matches', [ { flagged: false, className: 'tab' }, { flagged: false, className: 'tab' } ], undefined ],
		[ 'is undefined when more than one class list is unique', [ { flagged: false, className: 'a' }, { flagged: false, className: 'b' } ], undefined ],
	] as const )( '%s', ( _label, members, expected ) => {
		expect( selectedMemberIndex( [ ...members ] ) ).toBe( expected );
	} );
} );

describe( 'foldDiscovery', () => {
	it.each( [
		[ 'records the first restore failure and stops', { kind: 'restore-failed' } as const, { stop: true, error: { index: 2, error: CHOICE_RESTORE_FAILURE }, observations: 0, inert: 0 } ],
		[ 'keeps the restoration reason it was given', { kind: 'restore-failed', error: 'blocked' } as const, { stop: true, error: { index: 2, error: 'blocked' }, observations: 0, inert: 0 } ],
		[ 'continues past a failed activation', { kind: 'failed', error: 'boom', navigated: false } as const, { stop: false, error: { index: 2, error: 'boom' }, observations: 0, inert: 0 } ],
		[ 'stops when an activation navigated', { kind: 'failed', error: 'navigated', navigated: true } as const, { stop: true, error: { index: 2, error: 'navigated' }, observations: 0, inert: 0 } ],
		[ 'counts an inert, watched activation', observed(), { stop: false, error: undefined, observations: 1, inert: 1 } ],
		[ 'does not count an unwatched activation as inert', observed( { watched: false } ), { stop: false, error: undefined, observations: 1, inert: 0 } ],
		[ 'does not count a changed group as inert', observed( { groupChanged: true } ), { stop: false, error: undefined, observations: 1, inert: 0 } ],
		[ 'does not count a changed candidate as inert', observed( { fps: [ 1 ] } ), { stop: false, error: undefined, observations: 1, inert: 0 } ],
		[ 'stops after an external hand-off', observed( { external: true, groupChanged: true } ), { stop: true, error: undefined, observations: 1, inert: 0 } ],
	] as const )( '%s', ( _label, fact, expected ) => {
		const { state, stop } = foldDiscovery( EMPTY_DISCOVERY, 2, fact );
		expect( { stop, error: state.discoveryError, observations: state.observations.length, inert: state.inertProbes } ).toEqual( expected );
	} );

	it( 'keeps the first discovery error and stops on the second inert probe', () => {
		const first = foldDiscovery( EMPTY_DISCOVERY, 0, { kind: 'failed', error: 'first', navigated: false } );
		const second = foldDiscovery( first.state, 1, observed() );
		expect( second.stop ).toBe( false );
		const third = foldDiscovery( second.state, 2, observed() );
		expect( third.stop ).toBe( true );
		expect( third.state.discoveryError ).toEqual( { index: 0, error: 'first' } );
	} );
} );

describe( 'sharedRegionIndex', () => {
	it.each( [
		[ 'picks the varying candidate with the widest text range', [ 10, 10, 10 ], [ { fps: [ 1, 0, 1 ], textLengths: [ 40, 10, 80 ] } ], 2 ],
		[ 'ignores ranges below the minimum', [ 10 ], [ { fps: [ 1 ], textLengths: [ 33 ] } ], -1 ],
		[ 'accepts the minimum range', [ 10 ], [ { fps: [ 1 ], textLengths: [ 34 ] } ], 0 ],
		[ 'ignores a long text that never changed fingerprint', [ 10 ], [ { fps: [ 0 ], textLengths: [ 90 ] } ], -1 ],
		[ 'keeps the first of equal ranges', [ 10, 10 ], [ { fps: [ 1, 1 ], textLengths: [ 50, 50 ] } ], 0 ],
		[ 'is -1 without candidates', [], [], -1 ],
	] as const )( '%s', ( _label, initial, observations, expected ) => {
		expect( sharedRegionIndex( [ ...initial ], observations.map( ( entry ) => ( { fps: [ ...entry.fps ], textLengths: [ ...entry.textLengths ] } ) ) ) ).toBe( expected );
	} );
} );

describe( 'drivableGroup', () => {
	it.each( [
		[ 'drives a group with an outside region candidate', { candidateCount: 2, sameMemberParent: false }, true ],
		[ 'drives sibling members that may be a choice group', { candidateCount: 0, sameMemberParent: true }, true ],
		[ 'skips a group that can reach neither verdict', { candidateCount: 0, sameMemberParent: false }, false ],
	] as const )( '%s', ( _label, input, expected ) => {
		expect( drivableGroup( input ) ).toBe( expected );
	} );
} );

describe( 'groupVerdict', () => {
	const varying = observed( { fps: [ 1 ], textLengths: [ 80 ] } );
	const facts = ( overrides: Partial< GroupDiscoveryFacts > = {} ): GroupDiscoveryFacts => ( {
		discovery: EMPTY_DISCOVERY,
		navigated: false,
		sameMemberParent: true,
		toggleGroup: false,
		initialSelected: [ null, null ],
		initialTextLengths: [ 10 ],
		...overrides,
	} );

	it.each( [
		[ 'fails a navigated group with its discovery error', facts( { navigated: true, discovery: { ...EMPTY_DISCOVERY, discoveryError: { index: 1, error: 'navigated' } } } ), { kind: 'outcome', status: 'click-failed', index: 1, error: 'navigated' } ],
		[ 'fails a navigated group even when restoration navigated', facts( { navigated: true } ), { kind: 'outcome', status: 'click-failed', index: 0, error: 'navigated' } ],
		[ 'captures a choice group that changed and drives no region', facts( { discovery: { ...EMPTY_DISCOVERY, observations: [ observed( { groupChanged: true } ) ] } } ), { kind: 'choice' } ],
		[ 'prefers the outside region when a tablist also changed', facts( { discovery: { ...EMPTY_DISCOVERY, observations: [ { ...varying, groupChanged: true } ] } } ), { kind: 'region', regionIdx: 0 } ],
		[ 'keeps independent toggles as a choice group', facts( { toggleGroup: true, initialSelected: [ false, false ], discovery: { ...EMPTY_DISCOVERY, observations: [ { ...varying, groupChanged: true, selected: [ true, false ] } ] } } ), { kind: 'choice' } ],
		[ 'treats an exclusive segmented control as a region driver', facts( { toggleGroup: true, initialSelected: [ true, false ], discovery: { ...EMPTY_DISCOVERY, observations: [ { ...varying, groupChanged: true, selected: [ false, true ] } ] } } ), { kind: 'region', regionIdx: 0 } ],
		[ 'needs members under one parent for a choice group', facts( { sameMemberParent: false, discovery: { ...EMPTY_DISCOVERY, observations: [ observed( { groupChanged: true } ) ] } } ), { kind: 'outcome', status: 'no-dialog', index: 0, error: 'shared region did not vary' } ],
		[ 'reports the discovery error when nothing was observed', facts( { discovery: { ...EMPTY_DISCOVERY, discoveryError: { index: 2, error: 'boom' } } } ), { kind: 'outcome', status: 'click-failed', index: 2, error: 'boom' } ],
		[ 'reports a group without region candidates', facts( { initialTextLengths: [] } ), { kind: 'outcome', status: 'no-dialog', index: 0, error: 'no shared-region candidate' } ],
	] as const )( '%s', ( _label, input, expected ) => {
		expect( groupVerdict( input ) ).toEqual( expected );
	} );
} );

describe( 'choice replay', () => {
	it.each( [
		[ 'restore failure keeps the given reason', restoreFailedReplay( DETERMINED_REPLAY, 'stuck' ), { replay: 'unsupported', replayReason: 'stuck' } ],
		[ 'restore failure defaults its reason', restoreFailedReplay( DETERMINED_REPLAY ), { replay: 'unsupported', replayReason: CHOICE_RESTORE_FAILURE } ],
		[ 'a truncated drive is unsupported', drivenReplay( DETERMINED_REPLAY, 2, 3 ), { replay: 'unsupported', replayReason: 'choice group drive was truncated' } ],
		[ 'a complete drive stays determined', drivenReplay( DETERMINED_REPLAY, 3, 3 ), DETERMINED_REPLAY ],
		[ 'the first reason wins', drivenReplay( restoreFailedReplay( DETERMINED_REPLAY, 'first' ), 1, 3 ), { replay: 'unsupported', replayReason: 'first' } ],
		[ 'a replayed history that matched stays determined', historyReplay( DETERMINED_REPLAY, 'repeated', { kind: 'ok' } ), DETERMINED_REPLAY ],
		[ 'a failed replay activation names the history', historyReplay( DETERMINED_REPLAY, 'alternate', { kind: 'activation-failed', error: 'boom' } ), { replay: 'unsupported', replayReason: 'alternate activation failed: boom' } ],
		[ 'a history-dependent replay names the history', historyReplay( DETERMINED_REPLAY, 'repeated', { kind: 'history-dependent' } ), { replay: 'unsupported', replayReason: 'repeated activation was history-dependent' } ],
		[ 'a replay restore failure is unsupported', historyReplay( DETERMINED_REPLAY, 'repeated', { kind: 'restore-failed' } ), { replay: 'unsupported', replayReason: CHOICE_RESTORE_FAILURE } ],
	] as const )( '%s', ( _label, actual, expected ) => {
		expect( actual ).toEqual( expected );
	} );

	it.each( [
		[ 1, [ [ 0, 0 ], [ 0, 0 ] ] ],
		[ 3, [ [ 0, 0 ], [ 0, 1, 0 ] ] ],
	] as const )( 'replays %i members through repeated and alternate histories', ( members, expected ) => {
		expect( replayHistories( members ) ).toEqual( [
			{ name: 'repeated', history: expected[ 0 ] },
			{ name: 'alternate', history: expected[ 1 ] },
		] );
	} );
} );

describe( 'finalizeChoiceRecords', () => {
	const fallback = record( { status: 'click-failed' } );

	it( 'stamps group verdicts onto choice records and leaves failures alone', () => {
		const failure = record( { status: 'click-failed', error: 'boom' } );
		const finalized = finalizeChoiceRecords( [ record( { choiceGroup: choiceGroup() } ), failure ], {
			replay: { replay: 'unsupported', replayReason: 'why' },
			restored: true,
			coverage: 'complete',
			fallback,
		} );
		expect( finalized[ 0 ]!.choiceGroup ).toMatchObject( { replay: 'unsupported', replayReason: 'why', restoration: 'verified', coverage: 'complete' } );
		expect( finalized[ 1 ] ).toBe( failure );
	} );

	it.each( [
		[ 'records the replay reason when nothing was captured', { replay: 'unsupported', replayReason: 'stuck' } as const, 'stuck' ],
		[ 'defaults the fallback reason', DETERMINED_REPLAY, 'choice group could not be restored for capture' ],
	] as const )( '%s', ( _label, replay, error ) => {
		expect( finalizeChoiceRecords( [], { replay, restored: false, coverage: 'partial', fallback } ) ).toEqual( [ { ...fallback, error } ] );
	} );
} );

describe( 'regionMemberCaptured', () => {
	it.each( [
		[ true, false, true ],
		[ false, true, true ],
		[ false, false, false ],
	] as const )( 'changed=%s wasSelected=%s → %s', ( changed, wasSelected, expected ) => {
		expect( regionMemberCaptured( { changed, wasSelected } ) ).toBe( expected );
	} );
} );

describe( 'selectableInteraction', () => {
	it( 'projects a region record and bounds its markup', () => {
		const interaction = selectableInteraction(
			record( { region: { selector: '#panel', tag: 'div', id: 'panel', html: '<div id="panel">abcdef</div>' } } ),
			10
		);
		expect( interaction ).toMatchObject( {
			kind: 'selectable-set',
			trigger: { selector: 'body > div > button', ariaControls: 'panel', label: 'One', ariaHaspopup: '', dataBindings: {} },
			dialog: { selector: '#panel', id: 'panel', ariaModal: false, html: '<div id="p', htmlBytes: 28, htmlTruncated: true },
		} );
	} );

	it( 'projects a choice-group record without an empty replay reason', () => {
		const interaction = selectableInteraction( record( { choiceGroup: { ...choiceGroup( '<ul></ul>' ), replayReason: undefined } } ), 1024 );
		expect( interaction.kind ).toBe( 'choice-group' );
		expect( interaction.choiceGroup ).toEqual( {
			...choiceGroup(),
			transition: { selectedIndex: 0, selected: [ true ], html: '<ul></ul>', htmlBytes: 9, htmlTruncated: false },
		} );
		expect( interaction ).not.toHaveProperty( 'dialog' );
	} );

	it( 'keeps an error and omits a missing region', () => {
		const interaction = selectableInteraction( record( { status: 'no-dialog', error: 'shared region did not vary' } ), 1024 );
		expect( interaction ).toMatchObject( { status: 'no-dialog', error: 'shared region did not vary' } );
		expect( interaction ).not.toHaveProperty( 'dialog' );
	} );
} );
