import { describe, expect, it } from 'vitest';
import type { FluidMeasurementFacts } from './fluid-capture-facts.js';
import { finalGeometryIds, fluidMeasurement, fluidRestOutcome, foldFluidMeasurements, retainFinalGeometry, reuseFluidSweep, translationSegments, type FluidMeasurement, type FluidObservationState, type FluidRestStartFacts } from './fluid-capture-decisions.js';

const PROPERTIES = [ 'width', 'height', 'font-size', 'padding-top', 'transform-x', 'transform-y', 'transform-scale', 'inset-top', 'inset-left', 'min-height' ];

const facts = ( overrides: Partial< FluidMeasurementFacts > = {} ): FluidMeasurementFacts => ( {
	id: 'a', literal: '', relative: false, inset: null, translation: null, scale: 1, parent: { width: 800, height: 400 },
	transformOrigin: '0px 0px', redundantMinHeight: false, clip: '', clipWidth: 100, clipHeight: 50, percentFontSize: null, ...overrides,
} );

describe( 'fluidMeasurement', () => {
	it.each( [
		{
			name: 'pixel width and height resolve against the parent box',
			facts: facts( { literal: 'width: 320px; height:40.5px' } ),
			properties: [ 'width', 'height' ],
			values: { width: 320, height: 40.5 }, containers: { width: 800, height: 400 }, declared: {},
		},
		{
			name: 'font-size, padding-top and min-height have no container',
			facts: facts( { literal: 'font-size: 18px; padding-top: 4px; min-height: 0' } ),
			properties: [ 'font-size', 'padding-top', 'min-height' ],
			values: { 'font-size': 18, 'padding-top': 4, 'min-height': null }, containers: { 'font-size': null, 'padding-top': null, 'min-height': null }, declared: {},
		},
		{
			name: 'no parent means no container',
			facts: facts( { literal: 'width: 10px', parent: null } ),
			properties: [ 'width' ],
			values: { width: 10 }, containers: { width: null }, declared: {},
		},
		{
			name: 'transform and inset values come first, from the parsed geometry',
			facts: facts( { literal: 'width: 5px', translation: { x: 12, y: -3 }, inset: { top: 7, left: 9 }, scale: null } ),
			properties: [ 'width', 'transform-x', 'transform-y', 'transform-scale', 'inset-top', 'inset-left' ],
			values: { 'transform-x': 12, 'transform-y': -3, 'transform-scale': Number.NaN, 'inset-top': 7, 'inset-left': 9, width: 5 },
			containers: { width: 800, 'inset-top': null, 'inset-left': null }, declared: {},
		},
		{
			name: 'a uniform scale is carried in pixel-sized units',
			facts: facts( { scale: 1.25 } ),
			properties: [ 'transform-scale' ],
			values: { 'transform-scale': 1250 }, containers: {}, declared: {},
		},
		{
			name: 'left needs a relative owner',
			facts: facts( { literal: 'left: 30px' } ),
			properties: [ 'left' ],
			values: { left: null }, containers: { left: 800 }, declared: {},
		},
		{
			name: 'relative left reads its pixels',
			facts: facts( { literal: 'left: 30px', relative: true } ),
			properties: [ 'left' ],
			values: { left: 30 }, containers: { left: 800 }, declared: {},
		},
		{
			name: 'custom properties keep a declared non-pixel regime',
			facts: facts( { literal: '--gap: 24px; --size: calc(100% - 2px) !important' } ),
			properties: [],
			values: { '--gap': 24, '--size': null }, containers: { '--gap': null, '--size': null }, declared: { '--size': 'calc(100% - 2px)' },
		},
	] )( '$name', ( { facts, properties, values, containers, declared } ) => {
		const measurement = fluidMeasurement( facts, properties );
		expect( measurement.values ).toEqual( values );
		// Key order decides observation order, and so learned rule order.
		expect( Object.keys( measurement.values ) ).toEqual( Object.keys( values ) );
		expect( measurement.containers ).toEqual( containers );
		expect( measurement.declared ).toEqual( declared );
	} );

	it( 'passes the read-only facts through', () => {
		const measurement = fluidMeasurement( facts( { id: 'x', relative: true, transformOrigin: '66% 48%', redundantMinHeight: true, clip: 'inset(1px)', clipWidth: 3, clipHeight: 4 } ), PROPERTIES );
		expect( measurement ).toMatchObject( { id: 'x', relative: true, transformOrigin: '66% 48%', redundantMinHeight: true, clip: 'inset(1px)', clipWidth: 3, clipHeight: 4 } );
	} );
} );

const emptyState = (): FluidObservationState => ( { observations: new Map(), redundantMinHeight: new Map(), clips: new Map(), nonRelative: new Set() } );
const measurement = ( overrides: Partial< FluidMeasurement > = {} ): FluidMeasurement => ( {
	id: 'a', values: {}, declared: {}, containers: {}, relative: true, transformOrigin: '0px 0px', redundantMinHeight: false,
	clip: '', clipWidth: 100, clipHeight: 50, ...overrides,
} );

describe( 'foldFluidMeasurements', () => {
	it( 'records pixel samples with their containers and the scale origin', () => {
		const state = emptyState();
		foldFluidMeasurements( state, [ measurement( { values: { width: 200, 'transform-scale': 1000 }, containers: { width: 800 }, transformOrigin: '5px 6px' } ) ], 390, true );
		expect( state.observations.get( 'a:width' ) ).toEqual( [ { viewport: 390, value: 200, container: 800 } ] );
		expect( state.observations.get( 'a:transform-scale' ) ).toEqual( [ { viewport: 390, value: 1000, container: null, transformOrigin: '5px 6px' } ] );
	} );

	it( 'keeps absent custom properties and minimums as gaps, and drops other absences', () => {
		const state = emptyState();
		foldFluidMeasurements( state, [ measurement( { values: { '--size': null, 'min-height': null, width: null }, declared: { '--size': '100%' } } ) ], 768, true );
		expect( state.observations.get( 'a:--size' ) ).toEqual( [ { viewport: 768, value: Number.NaN, cssValue: '100%' } ] );
		expect( state.observations.get( 'a:min-height' ) ).toEqual( [ { viewport: 768, value: Number.NaN } ] );
		expect( state.observations.has( 'a:width' ) ).toBe( false );
	} );

	it( 'holds a redundant minimum only while every width agrees, and remembers non-relative owners', () => {
		const state = emptyState();
		foldFluidMeasurements( state, [ measurement( { redundantMinHeight: true, relative: false } ) ], 390, true );
		expect( state.redundantMinHeight.get( 'a' ) ).toBe( true );
		foldFluidMeasurements( state, [ measurement( { redundantMinHeight: false } ) ], 768, false );
		foldFluidMeasurements( state, [ measurement( { redundantMinHeight: true } ) ], 1920, false );
		expect( state.redundantMinHeight.get( 'a' ) ).toBe( false );
		expect( state.nonRelative ).toEqual( new Set( [ 'a' ] ) );
	} );

	it( 'samples clip-path coordinates, and invalidates a clip absent at the first width', () => {
		const state = emptyState();
		foldFluidMeasurements( state, [ measurement( { clip: 'inset(10px)' } ) ], 390, true );
		foldFluidMeasurements( state, [ measurement( { clip: 'inset(20px)' } ) ], 768, false );
		expect( state.clips.get( 'a' ) ).toEqual( { template: 'inset(@)', count: 1, valid: true } );
		expect( state.observations.get( 'a:clip-0' ) ).toEqual( [ { viewport: 390, value: 10, container: null }, { viewport: 768, value: 20, container: null } ] );

		const late = emptyState();
		foldFluidMeasurements( late, [ measurement( { clip: 'inset(10px)' } ) ], 768, false );
		expect( late.clips.get( 'a' )?.valid ).toBe( false );
	} );
} );

describe( 'final geometry validation', () => {
	const learned = [
		{ id: 'scale', property: 'transform', css: 'scale(1)' },
		{ id: 'scale', property: 'transform-origin', css: '50% 50%' },
		{ id: 'move', property: 'transform', css: 'translate(1px, 2px)' },
		{ id: 'offset', property: 'left', css: '10%' },
		{ id: 'box', property: 'width', css: '50vw' },
	];

	it.each( [
		{ name: 'keeps every owner whose final state still matches', relativeOffsets: true,
			facts: [ { id: 'scale', relative: false, scaled: true, translated: false }, { id: 'move', relative: false, scaled: false, translated: true }, { id: 'offset', relative: true, scaled: true, translated: false } ],
			kept: [ 'scale:transform', 'scale:transform-origin', 'move:transform', 'offset:left', 'box:width' ], rejected: 0 },
		{ name: 'rejects a lost scale with its origin, which is not counted', relativeOffsets: true,
			facts: [ { id: 'scale', relative: false, scaled: false, translated: true }, { id: 'move', relative: false, scaled: false, translated: true }, { id: 'offset', relative: true, scaled: false, translated: false } ],
			kept: [ 'move:transform', 'offset:left', 'box:width' ], rejected: 1 },
		{ name: 'rejects a lost translation and a non-relative offset', relativeOffsets: true,
			facts: [ { id: 'scale', relative: false, scaled: true, translated: false }, { id: 'move', relative: false, scaled: true, translated: false }, { id: 'offset', relative: false, scaled: false, translated: false } ],
			kept: [ 'scale:transform', 'scale:transform-origin', 'box:width' ], rejected: 2 },
		{ name: 'leaves offsets alone without relative-offset learning', relativeOffsets: false,
			facts: [ { id: 'scale', relative: false, scaled: true, translated: false }, { id: 'move', relative: false, scaled: false, translated: true } ],
			kept: [ 'scale:transform', 'scale:transform-origin', 'move:transform', 'offset:left', 'box:width' ], rejected: 0 },
		{ name: 'rejects owners with no facts (missing elements)', relativeOffsets: true, facts: [],
			kept: [ 'box:width' ], rejected: 3 },
	] )( '$name', ( { relativeOffsets, facts, kept, rejected } ) => {
		const result = retainFinalGeometry( learned, facts, relativeOffsets );
		expect( result.kept.map( entry => `${ entry.id }:${ entry.property }` ) ).toEqual( kept );
		expect( result.rejected ).toBe( rejected );
	} );

	it( 'reads only transform owners and, when learned, relative offsets', () => {
		expect( finalGeometryIds( learned, true ) ).toEqual( [ 'scale', 'move', 'offset' ] );
		expect( finalGeometryIds( learned, false ) ).toEqual( [ 'scale', 'move' ] );
	} );
} );

describe( 'reuseFluidSweep', () => {
	const start = ( overrides: Partial< FluidRestStartFacts > = {} ): FluidRestStartFacts => ( {
		priorContent: true, priorHeight: 3000, capturedHeight: 2800, revealedPending: false, ...overrides,
	} );
	interface Case { name: string; lazy: boolean; reuseSweep: boolean; start: FluidRestStartFacts; reuse: boolean }
	it.each< Case >( [
		{ name: 'a document inside the swept extent with nothing newly pending reuses the sweep', lazy: true, reuseSweep: true, start: start(), reuse: true },
		{ name: 'a document exactly at the swept extent reuses it', lazy: true, reuseSweep: true, start: start( { capturedHeight: 3000 } ), reuse: true },
		{ name: 'a document grown past the swept extent sweeps', lazy: true, reuseSweep: true, start: start( { capturedHeight: 3001 } ), reuse: false },
		{ name: 'a newly rendered pending image sweeps', lazy: true, reuseSweep: true, start: start( { revealedPending: true } ), reuse: false },
		{ name: 'the first width has no prior sweep', lazy: true, reuseSweep: true, start: start( { priorContent: false, priorHeight: null } ), reuse: false },
		{ name: 'a caller that does not allow reuse sweeps', lazy: true, reuseSweep: false, start: start(), reuse: false },
		{ name: 'a non-lazy wait never reuses', lazy: false, reuseSweep: true, start: start(), reuse: false },
	] )( '$name', ( { lazy, reuseSweep, start, reuse } ) => {
		expect( reuseFluidSweep( { lazy, reuseSweep, start } ) ).toBe( reuse );
	} );
} );

describe( 'fluidRestOutcome', () => {
	interface Case { name: string; swept: boolean; reuse: boolean; ended: 'quiet' | 'deadline'; sweep: 'sweep' | 'reused' | 'none' }
	it.each< Case >( [
		{ name: 'a wait that swept reports the sweep', swept: true, reuse: false, ended: 'quiet', sweep: 'sweep' },
		{ name: 'a reused wait that had to sweep again still reports the sweep', swept: true, reuse: true, ended: 'deadline', sweep: 'sweep' },
		{ name: 'a reused wait that never swept reports reuse', swept: false, reuse: true, ended: 'quiet', sweep: 'reused' },
		{ name: 'a non-lazy wait reports none', swept: false, reuse: false, ended: 'deadline', sweep: 'none' },
	] )( '$name', ( { swept, reuse, ended, sweep } ) => {
		expect( fluidRestOutcome( { swept, ended }, reuse ) ).toEqual( { sweep, ended } );
	} );
} );

describe( 'translationSegments', () => {
	const series = ( values: Record< number, number > ) => Object.entries( values ).map( ( [ viewport, value ] ) => ( { viewport: Number( viewport ), value } ) );
	const flat = ( samples: { viewport: number }[] ) => samples.map( ( { viewport } ) => ( { viewport, value: 20 } ) );

	it( 'follows a centred offset with a negative intercept', () => {
		const x = series( { 390: 12, 600: 90, 768: 31, 1366: 33, 1440: 70, 1920: 310 } );
		const segments = translationSegments( x, flat( x ), [] );
		expect( segments.map( ( { minWidth, maxWidth, model } ) => [ minWidth, maxWidth, model.css ] ) ).toEqual( [
			[ null, 599, 'translate(12px, 20px)' ],
			[ 600, 767, 'translate(90px, 20px)' ],
			[ 768, 1365, 'translate(31px, 20px)' ],
			[ 1366, null, 'translate(calc(50vw - 650px), 20px)' ],
		] );
	} );

	it( 'follows a curve between two samples but holds before a layout switch', () => {
		// A Canva text layer: a bent path to 1024px, then another layout.
		const x = series( { 390: 104, 414: 114, 500: 153, 600: 199, 1024: 402, 1200: 142 } );
		const y = series( { 390: 485, 414: 503, 500: 541, 600: 580, 1024: 700, 1200: 736 } );
		const css = translationSegments( x, y, [] ).map( ( { minWidth, model } ) => [ minWidth, model.css ] as const );
		const at = ( width: number ) => css.filter( ( [ from ] ) => from === null || from <= width ).at( -1 )![ 1 ];
		expect( at( 450 ) ).toMatch( /^translate\(calc\(45\./ );
		expect( at( 1100 ) ).toBe( 'translate(402px, 700px)' );
	} );

	it.each( [
		[ 'three samples below the bend', [ 1200, 1280, 1366, 1440, 1536, 1840, 1920 ], [], 1300 ],
		[ 'two samples below the bend', [ 1280, 1366, 1440, 1536, 1840, 1920 ], [], 1300 ],
		[ 'a sibling cut after the bend', [ 1200, 1280, 1366, 1440, 1536, 1840, 1920 ], [ 1536 ], 1440 ],
	] )( 'keeps moving past a bend only one sample shows before the next widths: %s', ( _name, widths, cuts, from ) => {
		// Beside a centred column: a share of the screen, then half of it plus an offset.
		const offset = ( width: number ) => width < 1366 ? width * 1135 / 1366 : width / 2 + 452;
		const x = widths.map( viewport => ( { viewport, value: offset( viewport ) } ) );
		const segments = translationSegments( x, flat( x ), cuts );
		const at = ( width: number ) => {
			const css = segments.find( ( { minWidth, maxWidth } ) => ( minWidth ?? 0 ) <= width && width <= ( maxWidth ?? Infinity ) )!.model.css;
			const expression = css.slice( 'translate('.length, css.lastIndexOf( ', ' ) ).replace( /([\d.]+)vw/g, `($1 * ${ width } / 100)` ).replace( /px|calc/g, '' );
			return Number( new Function( 'min', `return ${ expression }` )( Math.min ) );
		};
		for ( const width of [ 1300, 1366, 1400, 1440, 1500, 1535, 1536, 1700 ].filter( width => width >= from ) ) expect( Math.abs( at( width ) - offset( width ) ), `x at ${ width }` ).toBeLessThan( 1 );
	} );

	it( 'does not stop whole-pixel steps at the widest sample', () => {
		const x = [ 1366, 1440, 1536, 1840, 1920 ].map( viewport => ( { viewport, value: viewport / 2 - 653 } ) );
		expect( translationSegments( x, flat( x ), [] )[ 0 ]!.model.css ).toBe( 'translate(max(30px, round(down, calc(50vw - 652.5px), 1px)), 20px)' );
	} );

	it( 'keeps a cap that nothing wider exceeds, or that ends in another layout', () => {
		const capped = series( { 1200: 600, 1280: 640, 1366: 683, 1440: 700, 1536: 700, 1920: 700 } );
		expect( translationSegments( capped, flat( capped ), [] ).map( segment => segment.model.css ) ).toEqual( [ 'translate(min(700px, 50vw), 20px)' ] );
		const jump = series( { 1200: 600, 1280: 640, 1366: 683, 1440: 700, 1536: 1100, 1840: 1100, 1920: 1100 } );
		expect( translationSegments( jump, flat( jump ), [] )[ 0 ] ).toMatchObject( { maxWidth: 1535, model: { css: 'translate(min(700px, 50vw), 20px)' } } );
	} );

	it( 'never draws a line between two samples a breakpoint may separate', () => {
		const x = series( { 390: 200, 768: 10, 1024: 400 } );
		expect( translationSegments( x, flat( x ), [] ).map( segment => segment.model.css ) ).toEqual( [ 'translate(200px, 20px)', 'translate(10px, 20px)', 'translate(400px, 20px)' ] );
	} );
} );
