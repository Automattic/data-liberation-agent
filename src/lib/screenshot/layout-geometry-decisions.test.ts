import { describe, expect, it } from 'vitest';
import {
	foldGeometryOmissions,
	GEOMETRY_DESCENDANT_LIMIT,
	geometryIdentities,
	geometryRectsEqual,
	geometrySimulationVerdict,
	geometryWrapperVerdict,
	roundGeometryRect,
	runtimeReferencesGeometryIdentity,
	withGeometryMarks,
	type GeometryRect,
	type GeometrySimulationFact,
	type GeometryWrapperFact,
} from './layout-geometry-decisions.js';

const wrapper = ( overrides: Partial< GeometryWrapperFact > = {}, structure: Partial< NonNullable< GeometryWrapperFact[ 'structure' ] > > = {} ): GeometryWrapperFact => ( {
	tag: 'DIV',
	attributes: { class: 'shell' },
	ownsStylesheet: false,
	hasTarget: true,
	childCount: 1,
	hasText: false,
	hasParent: true,
	targetIndex: -1,
	structure: { hasInlineHandler: false, wrapperDisplay: 'block', targetDisplay: 'block', descendantCount: 3, hasReloadableMedia: false, ...structure },
	...overrides,
} );

const context = { runtimeSources: [] as string[], atomicMove: true };
const rect = ( x: number, y: number, width: number, height: number ): GeometryRect => ( { x, y, width, height } );

const simulation = ( overrides: Partial< Exclude< GeometrySimulationFact, { stale: true } > > = {} ): GeometrySimulationFact => ( {
	wrapper: rect( 0, 0, 100, 40 ),
	target: rect( 0, 0, 100, 40 ),
	simulated: rect( 0, 0, 100, 40 ),
	descendants: [ rect( 0, 0, 50, 20 ) ],
	simulatedDescendants: [ rect( 0, 0, 50, 20 ) ],
	display: 'block',
	position: 'static',
	visibility: 'visible',
	childCount: 1,
	...overrides,
} );

describe( 'geometryWrapperVerdict', () => {
	it.each< [ string, GeometryWrapperFact, typeof context, ReturnType< typeof geometryWrapperVerdict > ] >( [
		[ 'an eligible wrapper is simulated', wrapper(), context, 'simulate' ],
		[ 'a stylesheet owner is checked first', wrapper( { ownsStylesheet: true, hasTarget: false } ), context, 'stylesheet_owner' ],
		[ 'no element child', wrapper( { hasTarget: false, structure: undefined } ), context, 'runtime_or_semantics_unproven' ],
		[ 'two element children', wrapper( { childCount: 2, structure: undefined } ), context, 'runtime_or_semantics_unproven' ],
		[ 'own text', wrapper( { hasText: true, structure: undefined } ), context, 'runtime_or_semantics_unproven' ],
		[ 'an inline handler in the subtree', wrapper( {}, { hasInlineHandler: true } ), context, 'runtime_or_semantics_unproven' ],
		[ 'a semantic wrapper', wrapper( { tag: 'SECTION' } ), context, 'runtime_or_semantics_unproven' ],
		[ 'a class a script names', wrapper(), { ...context, runtimeSources: [ "document.querySelector('.shell')" ] }, 'runtime_or_semantics_unproven' ],
		[ 'an inline target', wrapper( {}, { targetDisplay: 'inline', wrapperDisplay: 'inline' } ), context, 'display_unproven' ],
		[ 'differing displays', wrapper( {}, { wrapperDisplay: 'flex' } ), context, 'display_unproven' ],
		[ 'a detached wrapper', wrapper( { hasParent: false } ), context, 'runtime_or_semantics_unproven' ],
		[ 'too many descendants', wrapper( {}, { descendantCount: GEOMETRY_DESCENDANT_LIMIT + 1 } ), context, 'descendant_limit' ],
		[ 'the descendant limit itself', wrapper( {}, { descendantCount: GEOMETRY_DESCENDANT_LIMIT } ), context, 'simulate' ],
		[ 'media without atomic moves', wrapper( {}, { hasReloadableMedia: true } ), { ...context, atomicMove: false }, 'runtime_or_semantics_unproven' ],
		[ 'media with atomic moves', wrapper( {}, { hasReloadableMedia: true } ), context, 'simulate' ],
	] )( '%s', ( _name, fact, decide, expected ) => {
		expect( geometryWrapperVerdict( fact, decide ) ).toBe( expected );
	} );
} );

describe( 'identity marks', () => {
	it( 'change a later verdict only when a script names the identity attribute', () => {
		const sources = [ 'document.querySelectorAll("[data-blocks-engine-capture-geometry-id]")' ];
		expect( runtimeReferencesGeometryIdentity( sources ) ).toBe( true );
		expect( runtimeReferencesGeometryIdentity( [ 'document.querySelector(".shell")' ] ) ).toBe( false );
		const marked = wrapper( { attributes: withGeometryMarks( { class: 'inner' }, [ 'desktop-target-0' ] ) } );
		expect( marked.attributes[ 'data-blocks-engine-capture-geometry-id' ] ).toBe( 'desktop-target-0' );
		expect( geometryWrapperVerdict( marked, { ...context, runtimeSources: sources } ) ).toBe( 'runtime_or_semantics_unproven' );
		expect( geometryWrapperVerdict( marked, context ) ).toBe( 'simulate' );
	} );

	it( 'append to existing identities without repeating one', () => {
		expect( withGeometryMarks( { 'data-blocks-engine-capture-geometry-id': 'a b' }, [ 'b', 'c' ] ) ).toEqual( { 'data-blocks-engine-capture-geometry-id': 'a b c' } );
		const unmarked = { class: 'x' };
		expect( withGeometryMarks( unmarked, undefined ) ).toBe( unmarked );
	} );

	it( 'scope identities to the captured viewport', () => {
		expect( geometryIdentities( 'mobile', 3 ) ).toEqual( { wrapperIdentity: 'mobile-wrapper-3', targetIdentity: 'mobile-target-3' } );
	} );
} );

describe( 'geometrySimulationVerdict', () => {
	it( 'keeps a removal that held every box, at recorded precision', () => {
		const verdict = geometrySimulationVerdict( simulation( { wrapper: rect( 0.12345, 0, 100, 40 ) } ) );
		expect( verdict ).toEqual( {
			kept: {
				state: 'default',
				wrapper: rect( 0.123, 0, 100, 40 ),
				target: rect( 0, 0, 100, 40 ),
				simulated: rect( 0, 0, 100, 40 ),
				facts: { display: 'block', position: 'static', visibility: 'visible', childCount: 1 },
				invariants: { selectors: true, runtime: true, semantics: true },
			},
		} );
	} );

	it.each< [ string, GeometrySimulationFact, string ] >( [
		[ 'a changed wrapper', { stale: true }, 'runtime_or_semantics_unproven' ],
		[ 'a wrapper larger than its target', simulation( { wrapper: rect( 0, 0, 100, 42 ) } ), 'geometry_unproven' ],
		[ 'a target that moves without its wrapper', simulation( { simulated: rect( 0, 2, 100, 40 ) } ), 'geometry_unproven' ],
		[ 'a descendant that moves', simulation( { simulatedDescendants: [ rect( 10, 0, 50, 20 ) ] } ), 'descendant_geometry_unproven' ],
	] )( 'omits %s', ( _name, fact, omission ) => {
		expect( geometrySimulationVerdict( fact ) ).toEqual( { omission } );
	} );

	it( 'tolerates one pixel of drift', () => {
		expect( geometryRectsEqual( rect( 0, 0, 10, 10 ), rect( 1, -1, 11, 9 ) ) ).toBe( true );
		expect( geometryRectsEqual( rect( 0, 0, 10, 10 ), rect( 1.001, 0, 10, 10 ) ) ).toBe( false );
		expect( roundGeometryRect( rect( 1.00049, 2.0005, 3, 4 ) ) ).toEqual( rect( 1, 2.001, 3, 4 ) );
	} );
} );

describe( 'foldGeometryOmissions', () => {
	it( 'counts omissions in wrapper order and skips kept wrappers', () => {
		const omissions = foldGeometryOmissions( [ 'display_unproven', undefined, 'stylesheet_owner', 'display_unproven', 'candidate_limit' ] );
		expect( omissions ).toEqual( { display_unproven: 2, stylesheet_owner: 1, candidate_limit: 1 } );
		expect( Object.keys( omissions ) ).toEqual( [ 'display_unproven', 'stylesheet_owner', 'candidate_limit' ] );
	} );
} );
