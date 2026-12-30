import { describe, expect, it } from 'vitest';
import type { ChromeElementFact, ChromeStyleFact } from './chrome-reuse-facts.js';
import {
	anchoredChromeStates,
	bestChromeMatch,
	chromeHash,
	chromeReuseCandidates,
	chromeReuseMarks,
	chromeRootIdentity,
	chromeStyleHash,
	chromeTriggerIdentities,
	distrustedUnopened,
	knownChromeVariant,
	matchChrome,
	MAX_LEARNED_CHROME,
	needsChromeStyles,
	nestedChromeMatches,
	openedElsewhere,
	phoneProbeRoots,
	selectorFields,
	replayableChromeStates,
	replayedChromeStates,
	reusedChromeDecision,
	sameChrome,
	shouldLearnChrome,
	SIGNATURE_ATTRIBUTES,
	unmatchedChromeRoots,
	unreusedChromeDecision,
	verifiedChromeCandidates,
	withMissingChromeRules,
	type ChromeAnchor,
	type ChromeLandmark,
	type ChromeReuseCandidate,
	type SharedChromeEvidence,
	type SharedChromeProbe,
} from './chrome-reuse-decisions.js';
import type { CapturedDialogInteraction } from './interaction-capture.js';

const element = ( tag: string, path: string, attributes: Record< string, string > = {}, classes: string[] = [] ): ChromeElementFact => ( {
	tag, path, classes, attributes: SIGNATURE_ATTRIBUTES.map( name => attributes[ name ] ?? '' ),
} );

const landmark = ( overrides: Partial< ChromeLandmark > = {} ): ChromeLandmark => ( {
	signature: 's', prefixes: [ 'body > header', 'body > header:nth-of-type(1)', 'body > header:nth-of-type(1)' ], label: 'header',
	ids: [], classes: [], styles: [ 'a', 'b', 'c' ], current: [], ...overrides,
} );

const dialog = ( trigger: string, overrides: Partial< CapturedDialogInteraction > = {} ): CapturedDialogInteraction => ( {
	status: 'captured', trigger: { selector: trigger, tag: 'button', ariaHaspopup: '', dataBindings: {} }, ...overrides,
} );

describe( 'chromeHash', () => {
	it( 'is the in-page hash, bit for bit', () => {
		expect( chromeHash( '' ) ).toBe( chromeHash( '' ) );
		expect( chromeHash( 'header ' ) ).not.toBe( chromeHash( 'header  ' ) );
		expect( chromeHash( 'abc' ) ).toMatch( /^[0-9a-f]+$/ );
	} );
} );

describe( 'chromeRootIdentity', () => {
	interface Case { name: string; a: ChromeElementFact[]; b: ChromeElementFact[]; same: boolean; ids?: string[]; classes?: string[] }
	it.each< Case >( [
		{
			name: 'renamed ids and id-built classes name the same positions',
			a: [ element( 'header', '', { id: 'top-a1' } ), element( 'button', '/0', { 'aria-controls': 'top-a1_panel' } ), element( 'div', '/1', { id: 'top-a1_panel' }, [ 'panel', 'top-a1-box' ] ) ],
			b: [ element( 'header', '', { id: 'top-b2' } ), element( 'button', '/0', { 'aria-controls': 'top-b2_panel' } ), element( 'div', '/1', { id: 'top-b2_panel' }, [ 'panel', 'top-b2-box' ] ) ],
			same: true, ids: [ 'top-a1', 'top-a1_panel' ], classes: [ 'top-a1-box' ],
		},
		{
			name: 'a presentation class is not part of the signature',
			a: [ element( 'nav', '', {}, [ 'on' ] ) ],
			b: [ element( 'nav', '', {}, [ 'off' ] ) ],
			same: true, ids: [], classes: [],
		},
		{
			name: 'a fragment link labels its decoded target',
			a: [ element( 'nav', '' ), element( 'a', '/0', { href: '#caf%C3%A9' } ), element( 'div', '/1', { id: 'café' } ) ],
			b: [ element( 'nav', '' ), element( 'a', '/0', { href: '#x' } ), element( 'div', '/1', { id: 'x' } ) ],
			same: true, ids: [ 'café' ],
		},
		{
			name: 'a different link target is other chrome',
			a: [ element( 'nav', '' ), element( 'a', '/0', { href: '/a' } ) ],
			b: [ element( 'nav', '' ), element( 'a', '/0', { href: '/b' } ) ],
			same: false,
		},
		{
			name: 'another structure is other chrome',
			a: [ element( 'nav', '' ), element( 'a', '/0' ) ],
			b: [ element( 'nav', '' ), element( 'div', '/0' ), element( 'a', '/0/0' ) ],
			same: false,
		},
	] )( '$name', ( { a, b, same, ids, classes } ) => {
		const left = chromeRootIdentity( { elements: a, text: [ 'Menu' ] } );
		const right = chromeRootIdentity( { elements: b, text: [ 'Menu' ] } );
		expect( left.signature === right.signature ).toBe( same );
		if ( ids ) expect( left.ids ).toEqual( ids );
		if ( classes ) expect( left.classes ).toEqual( classes );
	} );

	it( 'counts text', () => {
		const elements = [ element( 'nav', '' ) ];
		expect( chromeRootIdentity( { elements, text: [ 'A' ] } ).signature ).not.toBe( chromeRootIdentity( { elements, text: [ 'B' ] } ).signature );
	} );
} );

describe( 'needsChromeStyles', () => {
	it.each< [ string, string[] | null, boolean ] >( [
		[ 'a', null, true ],
		[ 'a', [ 'a', 'b' ], true ],
		[ 'c', [ 'a', 'b' ], false ],
		[ 'a', [], false ],
	] )( '%s among %j → %s', ( signature, signatures, expected ) => {
		expect( needsChromeStyles( signature, signatures ) ).toBe( expected );
	} );
} );

describe( 'chromeStyleHash', () => {
	const properties = [ 'top', 'font-family', 'grid-row-start', 'background-image', 'color' ];
	const style = ( values: Partial< Record< string, string > >, overrides: Partial< ChromeStyleFact > = {} ): ChromeStyleFact => ( {
		rendersText: true, insetsFromPage: false,
		pseudos: [ { pseudo: '', values: properties.map( name => values[ name ] ?? '0' ) } ], ...overrides,
	} );
	const hash = ( fact: ChromeStyleFact, context: Partial< { root: boolean; ids: string[]; page: string } > = {} ) =>
		chromeStyleHash( fact, { root: false, ids: [], page: 'https://a/', properties, ...context } );
	interface Case { name: string; a: string; b: string; same: boolean }
	it.each< Case >( [
		{ name: 'equal styles hash alike', a: hash( style( {} ) ), b: hash( style( {} ) ), same: true },
		{ name: 'a different colour differs', a: hash( style( { color: 'red' } ) ), b: hash( style( { color: 'blue' } ) ), same: false },
		{ name: 'the root grid slot is ignored', a: hash( style( { 'grid-row-start': '1' } ), { root: true } ), b: hash( style( { 'grid-row-start': '2' } ), { root: true } ), same: true },
		{ name: 'a grid slot below the root counts', a: hash( style( { 'grid-row-start': '1' } ) ), b: hash( style( { 'grid-row-start': '2' } ) ), same: false },
		{ name: 'a text-free font family is ignored', a: hash( style( { 'font-family': 'serif' }, { rendersText: false } ) ), b: hash( style( { 'font-family': 'Arial' }, { rendersText: false } ) ), same: true },
		{ name: 'a text font family counts', a: hash( style( { 'font-family': 'serif' } ) ), b: hash( style( { 'font-family': 'Arial' } ) ), same: false },
		{ name: 'page-relative insets are ignored', a: hash( style( { top: '10px' }, { insetsFromPage: true } ) ), b: hash( style( { top: '90px' }, { insetsFromPage: true } ) ), same: true },
		{
			name: 'a fragment URL compares as the bare fragment',
			a: hash( style( { 'background-image': 'url("https://a/#g")' } ), { page: 'https://a/' } ),
			b: hash( style( { 'background-image': 'url("https://b/#g")' } ), { page: 'https://b/' } ),
			same: true,
		},
		{
			name: 'an id in a style value is relabelled by position',
			a: hash( style( { 'background-image': 'url(#top-a1)' } ), { ids: [ 'top-a1' ] } ),
			b: hash( style( { 'background-image': 'url(#top-b2)' } ), { ids: [ 'top-b2' ] } ),
			same: true,
		},
		{
			name: 'a painted pseudo element counts',
			a: hash( style( {} ) ),
			b: hash( { ...style( {} ), pseudos: [ ...style( {} ).pseudos, { pseudo: '::before', values: properties.map( () => '0' ) } ] } ),
			same: false,
		},
	] )( '$name', ( { a, b, same } ) => {
		expect( a === b ).toBe( same );
	} );
} );

describe( 'matching', () => {
	interface Case { name: string; a: ChromeLandmark; b: ChromeLandmark; same: boolean }
	it.each< Case >( [
		{ name: 'equal landmarks', a: landmark(), b: landmark(), same: true },
		{ name: 'another signature', a: landmark(), b: landmark( { signature: 't' } ), same: false },
		{ name: 'another element count', a: landmark(), b: landmark( { styles: [ 'a', 'b' ] } ), same: false },
		{ name: 'another style', a: landmark(), b: landmark( { styles: [ 'a', 'x', 'c' ] } ), same: false },
		{ name: 'another style inside the current-route item', a: landmark( { current: [ 1 ] } ), b: landmark( { styles: [ 'a', 'x', 'c' ] } ), same: true },
	] )( 'sameChrome: $name', ( { a, b, same } ) => {
		expect( sameChrome( a, b ) ).toBe( same );
	} );

	it( 'pairs the n-th occurrence of a signature with its n-th occurrence here', () => {
		const evidence = { landmarks: [ landmark(), landmark(), landmark( { signature: 'z' } ) ] };
		const { matched, used } = matchChrome( evidence, [ landmark( { signature: 'q' } ), landmark(), landmark() ] );
		expect( [ ...matched ] ).toEqual( [ [ 0, 1 ], [ 1, 2 ] ] );
		expect( [ ...used ] ).toEqual( [ 1, 2 ] );
	} );

	it( 'chooses the evidence matching most roots, the entrypoint on a tie', () => {
		const source = ( signatures: string[] ): SharedChromeEvidence => ( { url: signatures.join(), landmarks: signatures.map( signature => landmark( { signature } ) ), states: [], unanchored: 0 } );
		const route = [ landmark( { signature: 'a' } ), landmark( { signature: 'b' } ) ];
		expect( bestChromeMatch( [ source( [ 'a' ] ), source( [ 'b' ] ) ], route ).index ).toBe( 0 );
		expect( bestChromeMatch( [ source( [ 'a' ] ), source( [ 'a', 'b' ] ) ], route ).index ).toBe( 1 );
		expect( bestChromeMatch( [ source( [ 'x' ] ) ], route ).matched.size ).toBe( 0 );
	} );

	it( 'lists unmatched outermost roots and nested matches under an unmatched parent', () => {
		const landmarks = [ landmark( { prefixes: [ 'h', 'H', 'h' ] } ), landmark( { parent: 0, prefixes: [ 'n', 'N', 'n' ] } ), landmark( { prefixes: [ 'f', 'F', 'f' ] } ) ];
		expect( unmatchedChromeRoots( landmarks, new Set( [ 1 ] ) ) ).toEqual( [ 'H', 'F' ] );
		expect( nestedChromeMatches( landmarks, new Set( [ 1 ] ) ) ).toBe( 1 );
		expect( nestedChromeMatches( landmarks, new Set( [ 0, 1 ] ) ) ).toBe( 0 );
	} );

	it.each< [ boolean, string[], number, boolean ] >( [
		[ true, [ 'H' ], 0, true ],
		[ false, [ 'H' ], 0, false ],
		[ true, [], 0, false ],
		[ true, [ 'H' ], MAX_LEARNED_CHROME, false ],
	] )( 'shouldLearnChrome(%s, %j, %s) → %s', ( learning, roots, learned, expected ) => {
		expect( shouldLearnChrome( learning, roots, learned ) ).toBe( expected );
	} );

	it( 'knows a learned variant only when it covers every route root', () => {
		const evidence: SharedChromeEvidence = { url: 'u', landmarks: [ landmark() ], states: [], unanchored: 0 };
		expect( knownChromeVariant( evidence, [ landmark() ] ) ).toBe( true );
		expect( knownChromeVariant( evidence, [ landmark(), landmark( { signature: 'f' } ) ] ) ).toBe( false );
	} );
} );

describe( 'anchoring and reuse', () => {
	it( 'keeps states whose trigger is in chrome and whose every selector resolves', () => {
		const states = [ dialog( 'a' ), dialog( 'b' ), dialog( 'c' ), dialog( 'd' ) ];
		const fields = states.map( () => [ { path: 'trigger.selector' }, { path: 'dialog.selector' } ] );
		const anchors: ChromeAnchor[][] = [
			[ { root: 0, path: [ 1 ] }, { outside: { id: 'p' } } ],
			[ { root: 1, path: [] }, 'invalid' ],
			[ { outside: { path: [ 2 ] } }, 'absent' ],
			[ 'document', 'absent' ],
		];
		const result = anchoredChromeStates( states, fields, anchors );
		expect( result.states ).toEqual( [ { root: 0, state: states[ 0 ], anchors: anchors[ 0 ] } ] );
		expect( result.unanchored ).toBe( 3 );
	} );

	it( 'rewrites matched states into the route and expects their anchors there', () => {
		const from = landmark( { ids: [ 'a1' ], prefixes: [ 'body > div > header', 'body > div:nth-of-type(1) > header:nth-of-type(1)', '#a1' ] } );
		const to = landmark( { ids: [ 'b2' ], prefixes: [ 'body > header', 'body > header:nth-of-type(1)', '#b2' ] } );
		const evidence: SharedChromeEvidence = {
			url: 'https://x/', landmarks: [ from, landmark( { signature: 'other' } ) ], unanchored: 0,
			states: [
				{ root: 0, state: dialog( 'body > div > header > button', { dialog: { selector: '#a1_panel', tag: 'div', ariaModal: false, html: '', htmlBytes: 0, htmlTruncated: false } } ), anchors: [ { root: 0, path: [ 0 ] }, { outside: { id: 'a1_panel' } } ] },
				{ root: 1, state: dialog( 'body > footer > button' ), anchors: [ { root: 1, path: [ 0 ] } ] },
			],
		};
		const candidates = chromeReuseCandidates( evidence, [ to ], new Map( [ [ 0, 0 ] ] ), 'https://x/b' );
		expect( candidates ).toEqual( [ {
			state: expect.objectContaining( { trigger: expect.objectContaining( { selector: 'body > header > button' } ), dialog: expect.objectContaining( { selector: '#b2_panel' } ) } ),
			expected: [ { root: 0, path: [ 0 ] }, { outside: { id: 'b2_panel' } } ],
		} ] );
		const verified = verifiedChromeCandidates( candidates as ChromeReuseCandidate[], [ [ { root: 0, path: [ 0 ] }, { outside: { id: 'b2_panel' } } ] ] );
		expect( verified ).toHaveLength( 1 );
		expect( verifiedChromeCandidates( candidates as ChromeReuseCandidate[], [ [ { root: 0, path: [ 1 ] }, 'absent' ] ] ) ).toHaveLength( 0 );
	} );

	it( 'records the size of a panel whose current-page marking moved, and leaves a cut-off panel’s size alone', () => {
		const html = '<ul><li class="on" aria-current="page"><a href="/a">A</a></li><li class=""><a href="/b">B</a></li><li class=""><a href="/c">C</a></li></ul>';
		const reuse = ( htmlBytes: number, htmlTruncated: boolean ) => chromeReuseCandidates( { url: 'https://x/a', landmarks: [ landmark() ], unanchored: 0, states: [
			{ root: 0, state: dialog( 'body > header > button', { dialog: { selector: 'body > header > ul', tag: 'ul', ariaModal: false, html, htmlBytes, htmlTruncated } } ), anchors: [ { root: 0, path: [ 0 ] } ] },
		] }, [ landmark() ], new Map( [ [ 0, 0 ] ] ), 'https://x/elsewhere' )[ 0 ]!.state.dialog!;
		const whole = reuse( Buffer.byteLength( html ), false );
		expect( whole.html ).not.toContain( 'aria-current' );
		expect( whole.htmlBytes ).toBe( Buffer.byteLength( whole.html ) );
		expect( reuse( 9999, true ).htmlBytes ).toBe( 9999 );
	} );

	it( 'leaves a state whose current-route marking cannot move as undefined', () => {
		const html = '<ul><li><a href="/a" aria-current="page">A</a></li><li><a href="/z">Z</a></li></ul>';
		const evidence: SharedChromeEvidence = { url: 'https://x/a', landmarks: [ landmark() ], unanchored: 0, states: [
			{ root: 0, state: dialog( 'body > header > button', { dialog: { selector: 'body > header > ul', tag: 'ul', ariaModal: false, html, htmlBytes: 1, htmlTruncated: false } } ), anchors: [ { root: 0, path: [ 0 ] } ] },
		] };
		expect( chromeReuseCandidates( evidence, [ landmark() ], new Map( [ [ 0, 0 ] ] ), 'https://x/z' ) ).toEqual( [ undefined ] );
	} );

	interface MarkCase { name: string; evidence: Partial< SharedChromeEvidence >; eligible: number; reused: number; roots: string[]; rejected: string[] }
	it.each< MarkCase >( [
		{ name: 'complete entrypoint evidence marks matched roots', evidence: {}, eligible: 2, reused: 2, roots: [ 'R' ], rejected: [] },
		{ name: 'learned evidence marks reused triggers only', evidence: { learned: true }, eligible: 2, reused: 2, roots: [ 't0', 't1' ], rejected: [] },
		{ name: 'unanchored states mark reused triggers only', evidence: { unanchored: 1 }, eligible: 2, reused: 2, roots: [ 't0', 't1' ], rejected: [] },
		{ name: 'a rejected candidate is unmarked', evidence: {}, eligible: 2, reused: 1, roots: [ 't0' ], rejected: [ 't1' ] },
	] )( 'chromeReuseMarks: $name', ( { evidence, eligible, reused, roots, rejected } ) => {
		const candidates: ChromeReuseCandidate[] = [ { state: dialog( 't0' ), expected: [] }, { state: dialog( 't1' ), expected: [] } ];
		const full: SharedChromeEvidence = { url: 'u', landmarks: [], states: [], unanchored: 0, ...evidence };
		expect( chromeReuseMarks( { evidence: full, landmarks: [ landmark( { prefixes: [ 'r', 'R', 'r' ] } ) ], used: new Set( [ 0 ] ), eligible, candidates, reused: candidates.slice( 0, reused ) } ) ).toEqual( { roots, rejected } );
	} );

	describe( 'a control that opened nothing', () => {
		const trigger = { selector: '#t', tag: 'div', role: 'button', ariaHaspopup: '', label: 'Open menu', dataBindings: {} };
		const at = ( path: number[] = [ 1, 0 ] ): ChromeAnchor[] => [ { root: 0, path } ];
		const page = ( statuses: Array< CapturedDialogInteraction[ 'status' ] >, root: Partial< ChromeLandmark > = {}, own: Partial< typeof trigger > = {}, path?: number[] ): SharedChromeEvidence => ( {
			url: 'u', landmarks: [ landmark( root ) ], unanchored: 0, states: statuses.map( status => ( { root: 0, state: dialog( '#t', { status, trigger: { ...trigger, ...own } } ), anchors: at( path ) } ) ),
		} );
		const distrusted = ( others: SharedChromeEvidence[], own: Partial< typeof trigger > = {}, status: CapturedDialogInteraction[ 'status' ] = 'no-dialog' ) =>
			distrustedUnopened( dialog( '#t', { status, trigger: { ...trigger, ...own } } ), at(), [ landmark( { styles: [ 'x' ] } ) ], others );

		it.each( [
			[ 'opened in a root that only renders differently', [ page( [ 'captured' ] ) ], true ],
			[ 'opened with an incomplete proof', [ page( [ 'observed-incomplete' ] ) ], true ],
			[ 'opened in the same root element with other links', [ page( [ 'captured' ], { signature: 'other' } ) ], true ],
			[ 'opened under a renamed root class', [ page( [ 'captured' ], { label: 'header.b' } ) ], true ],
			[ 'opened on one page and not on another', [ page( [ 'no-dialog' ] ), page( [ 'captured' ] ) ], true ],
			[ 'never opened', [ page( [ 'no-dialog' ] ), page( [ 'click-failed' ] ) ], false ],
			[ 'twins disagree on one page', [ page( [ 'captured', 'no-dialog' ] ) ], false ],
			[ 'another landmark', [ page( [ 'captured' ], { signature: 'other', label: 'footer' } ) ], false ],
			[ 'another name', [ page( [ 'captured' ], {}, { label: 'Search menu' } ) ], false ],
			[ 'another role', [ page( [ 'captured' ], {}, { role: 'combobox' } ) ], false ],
			[ 'another tag', [ page( [ 'captured' ], {}, { tag: 'span' } ) ], false ],
			[ 'another place in the root', [ page( [ 'captured' ], {}, {}, [ 2, 0 ] ) ], false ],
			[ 'no other page', [], false ],
		] )( '%s', ( _name, others, expected ) => {
			expect( distrusted( others ) ).toBe( expected );
		} );

		it( 'leaves declared popups and opened controls to their own rules', () => {
			expect( distrusted( [ page( [ 'captured' ] ) ], { ariaHaspopup: 'menu' } ) ).toBe( false );
			expect( distrusted( [ page( [ 'captured' ] ) ], {}, 'captured' ) ).toBe( false );
		} );

		it( 'recognizes an unnamed control by the root signature only, and none outside chrome', () => {
			expect( distrusted( [ page( [ 'captured' ], {}, { label: '' } ) ], { label: '' } ) ).toBe( true );
			expect( distrusted( [ page( [ 'captured' ], { signature: 'other' }, { label: '' } ) ], { label: '' } ) ).toBe( false );
			expect( chromeTriggerIdentities( trigger, { outside: { id: 't' } }, [ landmark() ] ) ).toEqual( [] );
			expect( openedElsewhere( [], [ page( [ 'captured' ] ) ] ) ).toBe( false );
		} );
	} );

	it( 'anchors a dropdown by the document nodes it names, not by its trigger-relative changes', () => {
		const state = { trigger: { selector: '#t' }, dialog: { selector: '#p', ancestorState: { status: 'captured', trigger: [ { selector: '' }, { selector: ':scope > i' } ], ancestors: [ { selector: '#bar' } ] } } };
		expect( selectorFields( state ).map( field => field.selector ) ).toEqual( [ '#t', '#p', '#bar' ] );
	} );

	it.each< [ string, Partial< SharedChromeEvidence >, number, string[] ] >( [
		[ 'complete entrypoint evidence', {}, 0, [ 'U' ] ],
		[ 'learned evidence', { learned: true }, 0, [ 'U', 'R' ] ],
		[ 'evidence with unanchored states', { unanchored: 1 }, 0, [ 'U', 'R' ] ],
		[ 'a rejected state', {}, 1, [ 'U', 'R' ] ],
	] )( 'phoneProbeRoots: %s', ( _name, evidence, rejected, expected ) => {
		const full: SharedChromeEvidence = { url: 'u', landmarks: [], states: [], unanchored: 0, ...evidence };
		expect( phoneProbeRoots( { evidence: full, landmarks: [ landmark( { prefixes: [ 'r', 'R', 'r' ] } ) ], used: new Set( [ 0 ] ), unmatchedRoots: [ 'U' ], rejected } ) ).toEqual( expected );
	} );

	it( 'replays captured and incomplete outcomes, tagged with their source', () => {
		const reused: ChromeReuseCandidate[] = [ dialog( 'a' ), dialog( 'b', { status: 'no-dialog' } ), dialog( 'c', { status: 'observed-incomplete' } ) ].map( state => ( { state, expected: [] } ) );
		expect( replayedChromeStates( reused, 'https://x/' ).map( state => [ state.trigger.selector, state.reusedFrom ] ) ).toEqual( [ [ 'a', 'https://x/' ], [ 'c', 'https://x/' ] ] );
	} );

	it( 'adds the baseline rules this route lacks ahead of the panel CSS', () => {
		const state = dialog( 'a', { dialog: { selector: 'p', tag: 'div', ariaModal: false, html: '', htmlBytes: 0, htmlTruncated: false, css: '.added{}', baselineRules: [ '.kept{}', '.missing{}' ] } } );
		expect( withMissingChromeRules( [ state ], new Set( [ '.kept{}' ] ) )[ 0 ]!.dialog!.css ).toBe( '.missing{}\n.added{}' );
		expect( withMissingChromeRules( [ state ], new Set() )[ 0 ] ).toBe( state );
	} );

	it( 'keeps replayable dialog outcomes for learning, without their reuse tag', () => {
		const states = [ dialog( 'a', { reusedFrom: 'u' } ), dialog( 'b', { status: 'click-failed' } ), dialog( 'c', { kind: 'selectable-set' } ) ];
		expect( replayableChromeStates( states ) ).toEqual( [ dialog( 'a' ) ] );
	} );
} );

describe( 'route decisions', () => {
	const evidence: SharedChromeEvidence = { url: 'https://x/', landmarks: [ landmark( { label: 'header' } ) ], states: [], unanchored: 0 };
	interface Case { name: string; probe: SharedChromeProbe; landmarks?: ChromeLandmark[]; reason: string }
	it.each< Case >( [
		{ name: 'skipped', probe: { status: 'skipped', reason: 'reflow-only', durationMs: 0 }, reason: 'reflow-only' },
		{ name: 'failed', probe: { status: 'failed', reason: 'boom', durationMs: 0 }, reason: 'the entrypoint chrome probe failed: boom' },
		{ name: 'no entrypoint landmarks', probe: { status: 'captured', evidence: { ...evidence, landmarks: [] }, durationMs: 0 }, reason: 'the entrypoint has no chrome landmarks' },
		{ name: 'no route landmarks', probe: { status: 'captured', evidence, durationMs: 0 }, landmarks: [], reason: 'this route has no chrome landmarks' },
		{
			name: 'no match', probe: { status: 'captured', evidence, durationMs: 0, learned: [ evidence ] }, landmarks: [ landmark( { label: 'nav' } ) ],
			reason: 'no chrome landmark matches the entrypoint\'s (nav here; header there) or any of 1 learned chrome variants',
		},
	] )( 'unreusedChromeDecision: $name', ( { probe, landmarks, reason } ) => {
		expect( unreusedChromeDecision( probe, landmarks ) ).toMatchObject( { chromeReused: false, reason } );
	} );

	it( 'names the outcomes it distrusted apart from the other rejections', () => {
		const decision = reusedChromeDecision( { entrypoint: evidence, evidence, landmarks: 1, matched: 1, states: 0, nestedMatches: 0, reused: 1, rejected: 1, distrusted: 1 } );
		expect( decision ).toMatchObject( { rejectedStates: 1, reusedOutcomes: 1 } );
		expect( decision.reason ).toMatch( /; 1 outcomes reused, 1 probed in place because they opened nothing there but open on another page$/ );
	} );

	it( 'describes reuse from learned evidence with its rejections', () => {
		const learned: SharedChromeEvidence = { ...evidence, url: 'https://x/b', learned: true };
		expect( reusedChromeDecision( { entrypoint: evidence, evidence: learned, landmarks: 3, matched: 2, states: 1, nestedMatches: 0, reused: 2, rejected: 1 } ) ).toEqual( {
			chromeReused: true,
			reason: '2 of 3 chrome landmarks match the chrome learned on https://x/b; 1 learned states reused; 0 nested landmarks matched; 2 outcomes reused, 1 probed in place because their selectors name other nodes here or their current-route marking cannot be moved',
			landmarks: { route: 3, entrypoint: 1, matched: 2 },
			reusedStates: 1, reusedOutcomes: 2, nestedMatches: 0, rejectedStates: 1, learnedFrom: 'https://x/b',
		} );
	} );
} );
