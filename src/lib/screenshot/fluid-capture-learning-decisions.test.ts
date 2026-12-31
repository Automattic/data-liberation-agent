import { describe, expect, it } from 'vitest';
import type { GeometrySample } from './fluid-model.js';
import {
	activationEntries,
	adoptVerifiedDeclarations,
	constantAcross,
	fitViewportHeightProbe,
	foldVerifiedKinds,
	followViewportHeightProbe,
	learnedSegmentedRules,
	learnFluidDeclarations,
	minimaOnlyLiterals,
	nonRelativeIds,
	positionedIds,
	translationCuts,
	translationReadIds,
	viewportHeightLifts,
	type FluidLearnedDeclaration,
	type FluidLearningInput,
} from './fluid-capture-decisions.js';

const WIDTHS = [ 390, 600, 768, 1024, 1440 ];
const series = ( value: ( width: number ) => number, container?: ( width: number ) => number ): GeometrySample[] =>
	WIDTHS.map( viewport => ( { viewport, value: value( viewport ), ...( container ? { container: container( viewport ) } : {} ) } ) );

const input = ( observations: Record< string, GeometrySample[] >, overrides: Partial< FluidLearningInput > = {} ): FluidLearningInput => ( {
	observations: new Map( Object.entries( observations ) ), clips: new Map(), nonRelative: new Set(), positioned: new Set(),
	movingTransforms: new Set(), perpetual: new Set(), translationCuts: new Map(), translations: new Map(), ...overrides,
} );

const declaration = ( overrides: Partial< FluidLearnedDeclaration > = {} ): FluidLearnedDeclaration => ( {
	id: 'a', property: 'width', css: '50vw', fallbackCss: null, containerRelative: false, segmentedCss: null, sampledCss: null, ...overrides,
} );

describe( 'position facts', () => {
	const positions = [ { id: 'a', position: 'relative' }, { id: 'b', position: 'absolute' }, { id: 'c', position: 'fixed' }, { id: 'd', position: 'static' } ];
	it( 'classifies non-relative and out-of-flow owners', () => {
		expect( nonRelativeIds( positions ) ).toEqual( [ 'b', 'c', 'd' ] );
		expect( positionedIds( positions ) ).toEqual( [ 'b', 'c' ] );
	} );
} );

describe( 'constantAcross', () => {
	it.each( [
		{ name: 'one finite value at every width', observations: { 'a:width': series( () => 10 ) }, perpetual: [], constant: true },
		{ name: 'a varying series', observations: { 'a:width': series( width => width / 2 ) }, perpetual: [], constant: false },
		{ name: 'a perpetual mover is ignored', observations: { 'a:width': series( width => width / 2 ) }, perpetual: [ 'a' ], constant: true },
		{ name: 'a series that never held pixels is ignored', observations: { 'a:--x': series( () => Number.NaN ) }, perpetual: [], constant: true },
	] )( '$name', ( { observations, perpetual, constant } ) => {
		expect( constantAcross( new Map( Object.entries( observations ) ), WIDTHS.length, new Set( perpetual ) ) ).toBe( constant );
	} );
} );

describe( 'translation decisions', () => {
	it( 'reads translations only for unmoved horizontal owners', () => {
		const observations = new Map( Object.entries( { 'a:transform-x': [], 'a:transform-y': [], 'b:transform-x': [], 'c:width': [] } ) );
		expect( translationReadIds( observations, new Set( [ 'b' ] ) ) ).toEqual( [ 'a' ] );
	} );

	it( 'cuts a sibling group where one wraps, not along a line that starts at zero', () => {
		const line = ( from: number ) => [ 1366, 1440, 1536, 1840, 1920 ].map( viewport => ( { viewport, value: viewport / 2 - from } ) );
		const series = ( wrapped: number[] ) => new Map( [
			[ 'a:transform-x', [ { viewport: 390, value: 200 }, { viewport: 768, value: 20 }, ...line( 683 ) ] ],
			[ 'a:transform-y', [ 390, 768, 1366, 1440, 1536, 1840, 1920 ].map( viewport => ( { viewport, value: wrapped.includes( viewport ) ? 400 : 100 } ) ) ],
		] );
		const along = ( cuts: number[] ) => cuts.filter( cut => cut > 1366 );
		expect( along( translationCuts( [ [ 'a' ] ], series( [] ) ).get( 'a' )! ) ).toEqual( [] );
		expect( along( translationCuts( [ [ 'a' ] ], series( [ 1840, 1920 ] ) ).get( 'a' )! ) ).toEqual( [ 1840 ] );
	} );

	it( 'shares a sibling wrap as a cut across the group', () => {
		const wrap = WIDTHS.map( viewport => ( { viewport, value: viewport < 768 ? 0 : 300 } ) );
		const observations = new Map( Object.entries( { 'a:transform-x': wrap, 'b:transform-x': series( width => width / 10 ) } ) );
		const cuts = translationCuts( [ [ 'a', 'b' ], [ 'c' ] ], observations );
		expect( cuts.get( 'a' )!.length ).toBeGreaterThan( 0 );
		expect( cuts.get( 'b' ) ).toEqual( cuts.get( 'a' ) );
		expect( cuts.get( 'c' ) ).toEqual( [] );
	} );
} );

interface LearningCase {
	name: string;
	observations: Record< string, GeometrySample[] >;
	overrides: Partial< FluidLearningInput >;
	learned: Array< { id: string; property: string; segmented: boolean } >;
	unmodelled: number;
	kinds: string[];
}

describe( 'learnFluidDeclarations', () => {
	it.each< LearningCase >( [
		{
			name: 'a proportional width becomes inline viewport CSS',
			observations: { 'a:width': series( width => width / 2 ) },
			overrides: {},
			learned: [ { id: 'a', property: 'width', segmented: false } ], unmodelled: 0, kinds: [ 'proportional' ],
		},
		{
			name: 'a constant min-height already survives serialization',
			observations: { 'a:min-height': series( () => 40 ) },
			overrides: {},
			learned: [], unmodelled: 0, kinds: [],
		},
		{
			name: 'a relative offset with a non-relative sample is never fitted',
			observations: { 'a:left': series( width => width / 10 ) },
			overrides: { nonRelative: new Set( [ 'a' ] ) },
			learned: [], unmodelled: 0, kinds: [],
		},
		{
			name: 'a script-moved transform is never fitted',
			observations: { 'a:transform-x': series( width => width / 10 ), 'a:transform-y': series( () => 0 ) },
			overrides: { movingTransforms: new Set( [ 'a' ] ) },
			learned: [], unmodelled: 0, kinds: [],
		},
		{
			name: 'a translation gone at the capture width is unmodelled',
			observations: { 'a:transform-x': series( width => width / 10 ), 'a:transform-y': series( () => 0 ) },
			overrides: { translations: new Map( [ [ 'a', null ] ] ) },
			learned: [], unmodelled: 1, kinds: [ 'proportional' ],
		},
		{
			name: 'a surviving translation is carried as segmented transform rules',
			observations: { 'a:transform-x': series( width => width / 10 ), 'a:transform-y': series( () => 0 ) },
			overrides: { translations: new Map( [ [ 'a', { x: 144, y: 0 } ] ] ) },
			learned: [ { id: 'a', property: 'transform', segmented: true } ], unmodelled: 0, kinds: [ 'proportional' ],
		},
		{
			name: 'a moving clip is unmodelled',
			observations: { 'a:clip-0': series( width => width / 100 ) },
			overrides: { clips: new Map( [ [ 'a', { template: 'inset({0}px)', count: 1, valid: true } ] ] ), perpetual: new Set( [ 'a' ] ) },
			learned: [], unmodelled: 1, kinds: [],
		},
	] )( '$name', ( { observations, overrides, learned, unmodelled, kinds } ) => {
		const decision = learnFluidDeclarations( input( observations, overrides ) );
		expect( decision.learned.map( entry => ( { id: entry.id, property: entry.property, segmented: entry.segmentedCss !== null } ) ) ).toEqual( learned );
		expect( decision.unmodelled ).toBe( unmodelled );
		expect( Object.keys( decision.byKind ).filter( kind => decision.byKind[ kind ]! > 0 ) ).toEqual( kinds );
	} );

	// The value the learned rules resolve to at a width; every rule is media-scoped.
	const ruleValue = ( css: string, width: number, property = '--bar' ): number => {
		const matching = [ ...css.matchAll( new RegExp( `@media ([^{]+)\\{[^{]*\\{ ${ property }: ([^;]+) !important; \\}`, 'g' ) ) ].filter( ( [ , media ] ) => {
			const bound = ( side: string ) => new RegExp( `\\(${ side }-width:(\\d+)px\\)` ).exec( media! )?.[ 1 ];
			return width >= Number( bound( 'min' ) ?? 0 ) && width <= Number( bound( 'max' ) ?? Infinity );
		} );
		expect( matching, `rules at ${ width }` ).toHaveLength( 1 );
		const js = matching[ 0 ]![ 2 ]!.replace( /([\d.]+)vw/g, ( _, share ) => `(${ share } * ${ width } / 100)` )
			.replace( /([\d.]+)px/g, '$1' ).replace( /\b(min|max)\(/g, 'Math.$1(' ).replace( /calc\(/g, '(' );
		return Number( new Function( 'clamp', `return ${ js }` )( ( low: number, value: number, high: number ) => Math.max( low, Math.min( value, high ) ) ) );
	};
	const steppedBar: Array< [ number, number ] > = [ [ 320, 260 ], [ 390, 260 ], [ 414, 260 ], [ 600, 207 ], [ 768, 198 ], [ 900, 199 ], [ 1024, 154 ], [ 1200, 114.4 ], [ 1280, 120 ], [ 1440, 121 ], [ 1536, 121 ], [ 1840, 121 ], [ 1920, 121 ] ];

	it.each< { name: string; bar: Array< [ number, number ] > } >( [
		{ name: 'stepped, non-monotone pixels', bar: steppedBar },
		{ name: 'the same pixels below a non-pixel regime', bar: [ ...steppedBar, [ 2400, Number.NaN ] ] },
		{ name: 'three unrelated pixels', bar: [ [ 390, 260 ], [ 768, 198 ], [ 1440, 121 ] ] },
	] )( 'reproduces a custom property at every sampled width: $name', ( { bar } ) => {
		const samples = bar.map( ( [ viewport, value ] ) => ( { viewport, value, ...( Number.isNaN( value ) ? { cssValue: '100%' } : {} ) } ) );
		const decision = learnFluidDeclarations( input( { 'a:--bar': samples } ) );
		const css = decision.learned[ 0 ]?.segmentedCss ?? '';
		for ( const [ width, value ] of bar ) if ( ! Number.isNaN( value ) ) {
			expect( Math.abs( ruleValue( css, width ) - value ), `--bar at ${ width }` ).toBeLessThanOrEqual( 2 );
		}
		expect( decision.unmodelled ).toBe( 0 );
		expect( decision.byKind ).toEqual( { segmented: 1 } );
	} );

	// A layout scaled to the space beside a fixed gutter follows a curve, which
	// one line or cap per regime only approximates.
	const curve = ( width: number ) => 900 * width / ( width + 1200 );
	const curveWidths = [ 320, 360, 390, 414, 500, 600, 767, 768, 800, 900, 1024, 1200, 1280, 1366, 1440, 1536, 1840, 1920 ];
	it( 'follows a curve at every sampled width without adding rules', () => {
		const samples = curveWidths.map( viewport => ( { viewport, value: curve( viewport ) } ) );
		const decision = learnFluidDeclarations( input( { 'a:width': samples }, { positioned: new Set( [ 'a' ] ) } ) );
		const css = decision.learned[ 0 ]!.segmentedCss!;
		for ( const width of curveWidths ) {
			expect( Math.abs( ruleValue( css, width, 'width' ) - curve( width ) ), `width at ${ width }` ).toBeLessThanOrEqual( 0.6 );
		}
		// Between sampled widths it stays close to the curve too.
		for ( const width of [ 440, 550, 680, 850, 960, 1100, 1700 ] ) {
			expect( Math.abs( ruleValue( css, width, 'width' ) - curve( width ) ), `width at ${ width }` ).toBeLessThanOrEqual( 4 );
		}
		// The regimes are the ones a tolerant fit already found.
		expect( css.match( /@media/g ) ).toHaveLength( 4 );
	} );

	it( 'follows a scale closely enough for the box it scales', () => {
		// Measured: a form scaled to a frame that all but stops growing near 1366px.
		const scales = [ [ 1200, 1148.42 ], [ 1280, 1224.78 ], [ 1366, 1306.9 ], [ 1440, 1307.6 ], [ 1920, 1307.6 ] ] as const;
		const samples = scales.map( ( [ viewport, value ] ) => ( { viewport, value, transformOrigin: '0px 0px' } ) );
		const { css } = learnFluidDeclarations( input( { 'a:transform-scale': samples } ) ).learned[ 0 ]!;
		const rule = `@media (min-width:0px) { a { transform: ${ css.replace( /^scale\(calc\((.*) \/ 1000px\)\)$/, '$1' ) } !important; }`;
		// Half a thousandth is a third of a pixel at the far edge of a 750px form.
		for ( const [ width, value ] of scales ) expect( Math.abs( ruleValue( rule, width, 'transform' ) - value ), `scale at ${ width }` ).toBeLessThanOrEqual( 0.1 );
	} );

	it( 'keeps one rule for a custom property a single relationship reproduces', () => {
		const decision = learnFluidDeclarations( input( { 'a:--bar': series( width => width * 0.12 + 37.5 ) } ) );
		expect( decision.byKind ).toEqual( { affine: 1 } );
		expect( decision.learned[ 0 ]!.segmentedCss!.match( /@media/g ) ).toHaveLength( 1 );
	} );

	describe( 'in-flow widths', () => {
		const at = ( rows: Array< [ viewport: number, value: number, container: number ] > ) => rows.map( ( [ viewport, value, container ] ) => ( { viewport, value, container } ) );
		const learn = ( samples: GeometrySample[] ) => learnFluidDeclarations( input( { 'a:width': samples } ) );
		// Fills its parent from 1200 up, and fits no formula below.
		const cover = at( [ [ 390, 1489, 390 ], [ 414, 1436, 414 ], [ 500, 1456, 500 ], [ 600, 1433, 600 ], [ 768, 1334, 768 ], [ 900, 1379, 900 ], [ 1024, 1320, 1024 ],
			[ 1200, 1200, 1200 ], [ 1440, 1440, 1440 ], [ 1920, 1920, 1920 ] ] );

		it( 'keep a percentage only where their samples support it', () => {
			const { learned, unmodelled, byKind } = learn( cover );
			expect( learned ).toHaveLength( 1 );
			expect( learned[ 0 ]!.css ).toBe( '' );
			expect( learned[ 0 ]!.segmentedCss ).not.toContain( '%' );
			expect( learned[ 0 ]!.regime!.percentage ).toBe( '100%' );
			expect( learned[ 0 ]!.regime!.css ).toMatch( /@media \(min-width:1200px\) \{[^@]*width: 100% !important/ );
			expect( learned[ 0 ]!.regime!.css.match( /100%/g ) ).toHaveLength( 1 );
			for ( const [ width, value ] of [ [ 390, 1489 ], [ 768, 1334 ], [ 1024, 1320 ] ] as const ) {
				for ( const css of [ learned[ 0 ]!.segmentedCss!, learned[ 0 ]!.regime!.css ] ) {
					expect( Math.abs( ruleValue( css, width, 'width' ) - value ), `width at ${ width }` ).toBeLessThanOrEqual( 2 );
				}
			}
			expect( [ unmodelled, byKind.segmented, byKind.container ] ).toEqual( [ 0, 1, 0 ] );
		} );

		it.each( [
			{ name: 'full width at every sample', samples: series( width => width, width => width ), css: '100%' },
			{ name: 'a share of a fluid parent', samples: series( width => width * 0.4, width => width * 0.8 ), css: '50%' },
			{ name: 'full width of a stepped parent', samples: at( [ [ 390, 351, 351 ], [ 600, 540, 540 ], [ 768, 720, 720 ], [ 1024, 960, 960 ], [ 1440, 1140, 1140 ] ] ), css: '100%' },
			{ name: 'constant', samples: series( () => 240, width => width ), css: '240px' },
		] )( 'stay one declaration: $name', ( { samples, css } ) => {
			const { learned } = learn( samples );
			expect( learned.map( entry => [ entry.css, entry.segmentedCss, entry.regime ] ) ).toEqual( [ [ css, null, undefined ] ] );
		} );
	} );

	it( 'carries a uniform scale with its single observed origin', () => {
		const scale = WIDTHS.map( viewport => ( { viewport, value: viewport, transformOrigin: '0px 0px' } ) );
		const decision = learnFluidDeclarations( input( { 'a:transform-scale': scale } ) );
		expect( decision.learned.map( entry => [ entry.property, entry.css ] ) ).toEqual( [ [ 'transform', expect.stringMatching( /^scale\(calc\(/ ) ], [ 'transform-origin', '0px 0px' ] ] );
	} );

	it( 'records a floored width as the canvas floor', () => {
		const decision = learnFluidDeclarations( input( { 'a:width': [ ...series( width => Math.max( 300, width / 2 ) ), { viewport: 1920, value: 960 } ] } ) );
		expect( decision.byKind ).toEqual( { floored: 1 } );
		expect( decision.canvasFloor ).toBe( 300 );
		expect( decision.learned[ 0 ]!.css ).toBe( 'max(300px, 50vw)' );
	} );
} );

describe( 'verification folding', () => {
	it( 'adopts applied CSS and sampled rules, then moves kinds', () => {
		const learned = [
			declaration( { kind: 'container', containerRelative: true, fallbackCss: '50vw' } ),
			declaration( { id: 'b', kind: 'container', containerRelative: true, sampledCss: '@media{}' } ),
			declaration( { id: 'c', kind: 'proportional' } ),
			declaration( { id: 'd', property: 'height', kind: 'container', containerRelative: true } ),
		];
		const facts = { reverted: 1, frozen: 1, frozenWidths: [ 2 ], sampled: [ 1 ], regimes: [], appliedCss: [ '50vw', '', '100px', '80px' ] };
		adoptVerifiedDeclarations( learned, facts );
		expect( learned.map( entry => entry.css ) ).toEqual( [ '50vw', '', '100px', '80px' ] );
		expect( learnedSegmentedRules( learned ) ).toEqual( [ '@media{}' ] );
		const byKind: Record< string, number > = { container: 4, proportional: 1 };
		foldVerifiedKinds( byKind, learned, facts );
		expect( byKind ).toEqual( { container: 1, proportional: 1, segmented: 1 } );
	} );

	it( 'takes the percentage regime only when it held at the capture width', () => {
		const learned = [ 'a', 'b' ].map( id => declaration( { id, css: '', segmentedCss: 'sampled', regime: { percentage: '100%', css: 'regime' } } ) );
		adoptVerifiedDeclarations( learned, { reverted: 0, frozen: 0, frozenWidths: [], sampled: [], regimes: [ 0 ], appliedCss: [ '', '' ] } );
		expect( learnedSegmentedRules( learned ) ).toEqual( [ 'regime', 'sampled' ] );
	} );

	it( 'holds redundant minima removed alongside learned authority', () => {
		expect( activationEntries( [ declaration( { segmentedCss: 'rule' } ) ], new Map( [ [ 'x', true ], [ 'y', false ] ] ) ) ).toEqual( [
			{ id: 'a', property: 'width', css: '50vw', segmented: true },
			{ id: 'x', property: 'min-height', css: '', segmented: true },
		] );
	} );
} );

describe( 'minimaOnlyLiterals', () => {
	const fact = ( pixelProperties: string[], extra = {} ) => ( { literal: pixelProperties.join( ';' ), pixelProperties, translated: false, inset: false, ...extra } );
	it.each( [
		{ name: 'only min-height', facts: [ fact( [ 'min-height' ] ), fact( [] ) ], literals: [ 'min-height', '' ] },
		{ name: 'another pixel length', facts: [ fact( [ 'min-height', 'width' ] ) ], literals: null },
		{ name: 'a translation', facts: [ fact( [], { translated: true } ) ], literals: null },
		{ name: 'an inset', facts: [ fact( [], { inset: true } ) ], literals: null },
	] )( '$name', ( { facts, literals } ) => {
		expect( minimaOnlyLiterals( facts ) ).toEqual( literals );
	} );
} );

describe( 'viewport-height lift', () => {
	const mark = { property: 'height', initial: 900, height: 900 };
	const element = ( values: Record< string, string >, changed = true ) => ( { index: '0', changed, values } );

	it.each( [
		{ name: 'a changed length follows the probe', facts: element( { height: '1037px' } ), followed: [ { ...mark, slope: 1, probe: 1037, probeHeight: 1037 } ] },
		{ name: 'an untracked change is not evidence', facts: element( { height: '1037px' }, false ), followed: [] },
		{ name: 'a one-pixel move is not evidence', facts: element( { height: '901px' } ), followed: [] },
		{ name: 'a non-pixel value is not evidence', facts: element( { height: '100vh' } ), followed: [] },
	] )( 'first probe: $name', ( { facts, followed } ) => {
		expect( followViewportHeightProbe( [ mark ], facts, 1037 ) ).toEqual( followed );
	} );

	it( 'second probe fits slope and intercept from the two live probes', () => {
		const probed = { ...mark, slope: 1, probe: 1037, probeHeight: 1037 };
		expect( fitViewportHeightProbe( [ probed ], element( { height: '1105.5px' } ), 1174 ) ).toEqual( [ { ...probed, slope: 0.5, intercept: 518.5 } ] );
		expect( fitViewportHeightProbe( [ probed ], element( { height: '1037.5px' } ), 1174 ) ).toEqual( [] );
	} );

	it( 'lifts a restored height with its viewport-sized bounds', () => {
		const fitted = { ...mark, slope: 1, probe: 1037, probeHeight: 1037, intercept: 0 };
		expect( viewportHeightLifts( [ fitted ], element( { height: '900px', 'max-height': '900px', 'min-height': '40px' } ), 900 ) ).toEqual( [
			{ index: '0', property: 'height', css: 'calc(100vh + 0px)' },
			{ index: '0', property: 'max-height', css: '100vh' },
		] );
	} );

	it( 'does not lift a length that failed to return to its capture value', () => {
		const fitted = { ...mark, slope: 1, probe: 1037, probeHeight: 1037, intercept: 0 };
		expect( viewportHeightLifts( [ fitted ], element( { height: '950px' } ), 900 ) ).toEqual( [] );
	} );
} );
