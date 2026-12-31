import { describe, expect, it } from 'vitest';
import {
	breakpointsFrom,
	interpolateSamples,
	learnFluidModel,
	learnSegmentedFluidModel,
	learnWidestFluidModel,
	segmentedCss,
} from './fluid-model.js';

describe( 'optional pixel regimes', () => {
	it( 'bounds finite runs without filling absent narrow, middle or wide regimes', () => {
		const result = learnSegmentedFluidModel( [
			{ viewport: 390, value: NaN },
			{ viewport: 600, value: 200 }, { viewport: 768, value: 200 },
			{ viewport: 1024, value: NaN },
			{ viewport: 1280, value: 300 }, { viewport: 1440, value: 300 },
			{ viewport: 1920, value: NaN },
		], { preserveAbsence: true } );
		expect( result?.segments.map( segment => [ segment.minWidth, segment.maxWidth, segment.model.css ] ) ).toEqual( [
			[ 600, 1023, '200px' ], [ 1280, 1919, '300px' ],
		] );
	} );

	it( 'fits varying equalizer minima without extending across absence', () => {
		const result = learnSegmentedFluidModel( [
			{ viewport: 390, value: NaN }, { viewport: 600, value: NaN },
			{ viewport: 768, value: 820 }, { viewport: 1024, value: 820 },
			{ viewport: 1280, value: 841 },
			{ viewport: 1440, value: 820 }, { viewport: 1920, value: 820 },
		], { preserveAbsence: true, holdUnfitted: true } );
		expect( result?.segments.map( segment => [ segment.minWidth, segment.maxWidth, segment.model.css ] ) ).toEqual( [
			[ 768, 1439, 'max(820px, 65.7031vw)' ], [ 1440, null, '820px' ],
		] );
	} );

	it( 'refuses an optional regime without enough evidence to fit', () => {
		expect( learnSegmentedFluidModel( [ { viewport: 390, value: NaN }, { viewport: 1440, value: 200 } ], { preserveAbsence: true } ) ).toBeNull();
	} );
} );

const at = ( pairs: Array< [ number, number ] > ) =>
	pairs.map( ( [ viewport, value ] ) => ( { viewport, value } ) );

// The Squarespace fixed-header offset, measured across the sweep ladder:
// mobile is affine in the viewport, desktop is chrome content no viewport
// formula expresses. Neither regime's rule may claim the other's widths
// globally — a mobile line claimed at 1440 would invent ~209px of padding
// where the source shows 79px. The honest carrier is the segmented model,
// so the segment shortcuts must report the breakpoint instead.
const headerOffset = at( [
	[ 390, 84.2969 ],
	[ 600, 109.5156 ],
	[ 768, 129.1563 ],
	[ 1024, 61.8438 ],
	[ 1280, 72.375 ],
	[ 1440, 79.0469 ],
	[ 1920, 88.8281 ],
] );

describe( 'learnFluidModel', () => {
	it( 'writes a constant as the source did, so its text keeps fitting its box', () => {
		// At 26.67px this font size makes a 448.5px line 0.05px wider: past a 448.53px box.
		expect( learnFluidModel( at( [ [ 390, 26.6668 ], [ 768, 26.6668 ], [ 1440, 26.6668 ] ] ) ) ).toMatchObject( { kind: 'constant', css: '26.6668px' } );
		// A width held at one phone size is not rounded below it either.
		const width = learnSegmentedFluidModel( at( [ [ 390, 448.3906 ], [ 600, 900 ], [ 768, 500 ], [ 1440, 700.25 ] ] ), { holdUnfitted: true } )!;
		expect( width.segments[ 0 ]!.model.css ).toBe( '448.3906px' );
	} );

	it( 'reproduces integer text-fit steps with a bounded affine rule (#1210)', () => {
		const samples = at( [ [ 320, 20 ], [ 360, 23 ], [ 390, 26 ], [ 414, 28 ], [ 600, 30 ] ] );
		const model = learnFluidModel( samples );
		expect( model.kind ).toBe( 'affine' );
		if ( model.kind === 'breakpoint' ) throw new Error( 'expected CSS model' );
		expect( model.css ).toMatch( /^clamp\(20px, round\(down, calc\(.+\), 1px\), 30px\)$/ );
		// Evaluate the emitted coefficients, not the model metadata: formatting
		// must not move an observation across a whole-pixel rounding boundary.
		const terms = model.css.match( /calc\(([\d.]+)vw ([+-]) ([\d.]+)px\)/ )!;
		const evaluate = ( width: number ) => Math.min( 30, Math.max( 20,
			Math.floor( Number( terms[ 1 ] ) * width / 100 + ( terms[ 2 ] === '-' ? -1 : 1 ) * Number( terms[ 3 ] ) ) ) );
		for ( const sample of [ ...samples, { viewport: 500, value: 30 } ] ) {
			expect( evaluate( sample.viewport ) ).toBe( sample.value );
		}
	} );

	it( 'prefers an exact floored affine fit over an approximate ratio', () => {
		const model = learnFluidModel( at( [ [ 320, 42 ], [ 360, 46 ], [ 390, 49 ], [ 414, 51 ] ] ) );
		expect( model ).toMatchObject( { kind: 'affine' } );
		if ( model.kind !== 'breakpoint' ) expect( model.css ).toContain( 'round(down, calc(' );
	} );

	it( 'does not project negative-offset width lines onto an unbounded viewport', () => {
		expect( learnFluidModel( at( [ [ 1280, 353 ], [ 1440, 407 ], [ 1920, 567 ] ] ) ).kind ).toBe( 'breakpoint' );
	} );
	it( 'learns the floored model observed on a real Wix site', () => {
		// Measured from www.roeeby.com: full-bleed image, runtime-written widths.
		const model = learnFluidModel(
			at( [
				[ 390, 980 ],
				[ 768, 980 ],
				[ 1024, 1024 ],
				[ 1280, 1280 ],
				[ 1440, 1440 ],
				[ 1600, 1600 ],
				[ 1920, 1920 ],
			] )
		);
		expect( model ).toMatchObject( { kind: 'floored', css: 'max(980px, 100vw)' } );
	} );

	it( 'learns the two-column half-width case from the same site', () => {
		const model = learnFluidModel(
			at( [
				[ 390, 490 ],
				[ 768, 490 ],
				[ 1024, 512 ],
				[ 1280, 640 ],
				[ 1440, 720 ],
				[ 1600, 800 ],
				[ 1920, 960 ],
			] )
		);
		expect( model ).toMatchObject( { kind: 'floored', css: 'max(490px, 50vw)' } );
	} );

	it( 'keeps a fixed-width element constant instead of inventing responsiveness', () => {
		const model = learnFluidModel(
			at( [
				[ 768, 320 ],
				[ 1280, 320 ],
				[ 1920, 321 ],
			] )
		);
		expect( model ).toMatchObject( { kind: 'constant', css: '320px' } );
	} );

	it( 'learns a short collinear band within the constant tolerance', () => {
		// A 4.8vw + 62px header offset moves only 1.5px across this band.
		const model = learnFluidModel(
			at( [
				[ 768, 98.84375 ],
				[ 769, 98.890625 ],
				[ 775, 99.1875 ],
				[ 783, 99.578125 ],
				[ 791, 99.953125 ],
				[ 799, 100.34375 ],
			] )
		);
		expect( model.kind ).toBe( 'affine' );
		if ( model.kind !== 'affine' ) return;
		expect( Math.abs( model.slope * 768 + model.intercept - 98.84375 ) ).toBeLessThan( 0.25 );
		expect( Math.abs( model.slope * 799 + model.intercept - 100.34375 ) ).toBeLessThan( 0.25 );
	} );

	it( 'keeps wobbling samples within tolerance constant', () => {
		const model = learnFluidModel( at( [ [ 768, 99 ], [ 775, 99.75 ], [ 783, 99.25 ], [ 799, 100 ] ] ) );
		expect( model ).toMatchObject( { kind: 'constant' } );
	} );

	it( 'learns a plain proportional element', () => {
		const model = learnFluidModel(
			at( [
				[ 800, 400 ],
				[ 1200, 600 ],
				[ 1600, 800 ],
			] )
		);
		expect( model ).toMatchObject( { kind: 'proportional', css: '50vw', ratio: 0.5 } );
	} );

	it( 'learns the capped display type observed on a real Squarespace site', () => {
		// Measured from quinn-fluid-demo.squarespace.com: runtime-written
		// font-size that grows with the viewport until a 355.3px ceiling.
		const model = learnFluidModel(
			at( [
				[ 768, 179.4 ],
				[ 1024, 239.5 ],
				[ 1280, 299.2 ],
				[ 1440, 336.6 ],
				[ 1920, 355.3 ],
			] )
		);
		expect( model ).toMatchObject( {
			kind: 'capped',
			css: 'min(355.3px, 23.3887vw)',
			cap: 355.3,
		} );
	} );

	it( 'tolerates sub-pixel rounding rather than failing the fit', () => {
		const model = learnFluidModel(
			at( [
				[ 800, 399 ],
				[ 1200, 601 ],
				[ 1600, 800 ],
			] )
		);
		expect( model.kind ).toBe( 'proportional' );
	} );

	it( 'learns an affine relationship the simpler fits cannot express', () => {
		// Measured from quinn-fluid-demo.squarespace.com: the runtime writes the
		// first section's padding-top as the fixed header's height, which on
		// mobile is a 12vw chrome padding plus ~37.5px of header content.
		const model = learnFluidModel(
			at( [
				[ 390, 84.3 ],
				[ 600, 109.5 ],
				[ 768, 129.66 ],
			] )
		);
		expect( model ).toMatchObject( { kind: 'affine', css: 'calc(12vw + 37.5px)' } );
	} );

	it( 'rejects a line that would predict negative or inverted geometry', () => {
		// A decreasing series has no positive slope, and an outlier pulls the
		// least-squares intercept negative: either would extrapolate geometry
		// the source never showed below the sampled range.
		expect(
			learnFluidModel(
				at( [
					[ 600, 300 ],
					[ 800, 250 ],
					[ 1200, 200 ],
				] )
			).kind
		).toBe( 'breakpoint' );
		expect(
			learnFluidModel(
				at( [
					[ 390, 83.5 ],
					[ 600, 128.5 ],
					[ 1024, 500 ],
				] )
			).kind
		).toBe( 'breakpoint' );
	} );

	it( 'reports a breakpoint when no single relationship fits', () => {
		// Half width on narrow screens, full width on wide ones: a real change
		// of rule, not a model this fitter should paper over.
		const model = learnFluidModel(
			at( [
				[ 600, 300 ],
				[ 800, 400 ],
				[ 1200, 1200 ],
				[ 1600, 1600 ],
			] )
		);
		expect( model.kind ).toBe( 'breakpoint' );
	} );

	it( 'refuses to model too few observations', () => {
		expect( learnFluidModel( at( [ [ 800, 400 ], [ 1600, 800 ] ] ) ).kind ).toBe( 'breakpoint' );
	} );

	it( 'ignores non-finite observations', () => {
		const model = learnFluidModel( [
			{ viewport: 800, value: Number.NaN },
			{ viewport: 1200, value: 600 },
			{ viewport: 1600, value: 800 },
		] );
		expect( model.kind ).toBe( 'breakpoint' );
	} );
} );

describe( 'learnWidestFluidModel', () => {
	it( 'recovers the desktop relationship after a mobile breakpoint', () => {
		const model = learnWidestFluidModel(
			at( [
				[ 768, 844 ],
				[ 1024, 559 ],
				[ 1280, 699 ],
				[ 1440, 787 ],
				[ 1920, 1049 ],
			] )
		);
		expect( model ).toMatchObject( { kind: 'proportional', css: 'round(down, 54.6354vw, 1px)' } );
	} );

	// The regression this guards: an element that merely fills its parent was
	// described as a share of the screen. That reads correctly only while the
	// parent spans the viewport, and re-anchors the element to the screen
	// everywhere else — a narrower container, or an editor canvas.
	it( 'describes a parent-filling element by its container, not the screen', () => {
		const model = learnFluidModel( [
			{ viewport: 1024, value: 1024, container: 1024 },
			{ viewport: 1440, value: 1440, container: 1440 },
			{ viewport: 1920, value: 1920, container: 1920 },
		] );
		expect( model ).toMatchObject( { kind: 'container', css: '100%', ratio: 1 } );
	} );

	it( 'keeps viewport units when the element does not track its container', () => {
		const model = learnFluidModel( [
			{ viewport: 1024, value: 512, container: 1024 },
			{ viewport: 1440, value: 720, container: 900 },
			{ viewport: 1920, value: 960, container: 700 },
		] );
		expect( model ).toMatchObject( { kind: 'proportional', css: '50vw' } );
	} );

	// A container that never moves cannot prove the relationship: equality at a
	// single size is a coincidence, not evidence of filling the parent.
	it( 'does not infer a container fit from an unchanging container', () => {
		const model = learnFluidModel( [
			{ viewport: 1024, value: 512, container: 1000 },
			{ viewport: 1440, value: 720, container: 1000 },
			{ viewport: 1920, value: 960, container: 1000 },
		] );
		expect( model.kind ).toBe( 'proportional' );
	} );

	it( 'still prefers a constant over a container fit', () => {
		const model = learnFluidModel( [
			{ viewport: 1024, value: 200, container: 1024 },
			{ viewport: 1440, value: 200, container: 1440 },
			{ viewport: 1920, value: 200, container: 1920 },
		] );
		expect( model ).toMatchObject( { kind: 'constant', css: '200px' } );
	} );

	it( 'keeps a breakpoint when the widest segment has too little evidence', () => {
		expect(
			learnWidestFluidModel(
				at( [
					[ 600, 300 ],
					[ 800, 400 ],
					[ 1200, 1200 ],
					[ 1600, 1600 ],
				] )
			).kind
		).toBe( 'breakpoint' );
	} );

	it( 'keeps an affine regime out of the global segment shortcuts', () => {
		expect( learnFluidModel( headerOffset ).kind ).toBe( 'breakpoint' );
		expect( learnWidestFluidModel( headerOffset ).kind ).toBe( 'breakpoint' );
	} );

	it( 'closes an agreeing unfittable tail with the constant it observed', () => {
		const segmented = learnSegmentedFluidModel( headerOffset );
		expect( segmented ).not.toBeNull();
		const [ mobile, desktop, tail ] = segmented!.segments;
		expect( mobile ).toMatchObject( { minWidth: null, maxWidth: 1023 } );
		expect( mobile.model.kind ).toBe( 'affine' );
		expect( desktop ).toMatchObject( { minWidth: 1024, maxWidth: 1919 } );
		expect( desktop.model.kind ).toBe( 'affine' );
		expect( tail ).toMatchObject( { minWidth: 1920, maxWidth: null } );
		expect( tail.model ).toMatchObject( { kind: 'constant', css: '88.8281px' } );
	} );

	it( 'reproduces the header offset within a pixel through its segmented rules', () => {
		const segmented = learnSegmentedFluidModel( headerOffset )!;
		const predict = ( viewport: number ) => {
			const segment = segmented.segments.find(
				( candidate ) =>
					( candidate.minWidth === null || viewport >= candidate.minWidth ) &&
					( candidate.maxWidth === null || viewport <= candidate.maxWidth )
			);
			expect( segment ).toBeDefined();
			const model = segment!.model;
			if ( model.kind === 'constant' ) return model.value;
			const slope = Number( model.css.match( /([\d.]+)vw/ )![ 1 ] ) / 100;
			const intercept = Number( model.css.match( /([\d.]+)px/ )![ 1 ] );
			return slope * viewport + intercept;
		};
		for ( const [ viewport, value ] of [
			[ 390, 84.2969 ],
			[ 600, 109.5156 ],
			[ 768, 129.1563 ],
			[ 1024, 61.8438 ],
			[ 1280, 72.375 ],
			[ 1440, 79.0469 ],
		] ) {
			expect( Math.abs( predict( viewport ) - value ) ).toBeLessThanOrEqual( 1 );
		}
	} );
} );

describe( 'breakpointsFrom', () => {
	it( 'locates the width where the rule changes', () => {
		expect(
			breakpointsFrom(
				at( [
					[ 600, 300 ],
					[ 800, 400 ],
					[ 1200, 1200 ],
					[ 1600, 1600 ],
				] )
			)
		).toEqual( [ 1200 ] );
	} );

	it( 'reports nothing for a consistently proportional element', () => {
		expect(
			breakpointsFrom(
				at( [
					[ 800, 400 ],
					[ 1200, 600 ],
					[ 1600, 800 ],
				] )
			)
		).toEqual( [] );
	} );
} );

describe( 'learnSegmentedFluidModel', () => {
	it( 'recovers both regimes of a box that is a share of its parent, whatever the number of samples', () => {
		const widths = [ 320, 360, 390, 414, 500, 600, 767, 768, 900, 1024, 1200, 1440, 1920 ];
		for ( const ladder of [ widths, widths.filter( width => width !== 500 ) ] ) {
			const segmented = learnSegmentedFluidModel( ladder.map( viewport => ( { viewport, value: viewport * ( viewport < 768 ? 0.8 : 0.5 ), container: viewport } ) ) );
			expect( segmented?.segments.map( ( { model, minWidth, maxWidth } ) => [ model.css, minWidth, maxWidth ] ) ).toEqual( [ [ '80vw', null, 767 ], [ '50vw', 768, null ] ] );
		}
	} );

	it( 'keeps a measured narrow regime while fitting a bounded desktop gallery image', () => {
		const samples = at( [
			[ 390, 294 ], [ 600, 287 ], [ 768, 281 ], [ 1024, 287 ],
			[ 1280, 364 ], [ 1440, 412 ], [ 1536, 441 ], [ 1840, 532 ], [ 1920, 556 ],
		] );
		const segmented = learnSegmentedFluidModel( samples, { holdNarrowForBoundedAffine: true } );
		expect( segmented ).not.toBeNull();
		const desktop = segmented!.segments.at( -1 )!;
		expect( desktop.model.kind ).toBe( 'affine' );
		expect( desktop.minWidth ).toBeGreaterThan( 768 );
		expect( desktop.model.kind === 'affine' && desktop.model.slope * desktop.minWidth! + desktop.model.intercept ).toBeGreaterThan( 0 );
		for ( const [ width, expected ] of [ [ 1600, 460 ], [ 1728, 498 ] ] ) {
			if ( desktop.model.kind !== 'affine' ) throw new Error( 'expected affine model' );
			expect( Math.abs( desktop.model.slope * width + desktop.model.intercept - expected ) ).toBeLessThanOrEqual( 2 );
		}
	} );
	it( 'segments a narrow stretch with its own canvas regime instead of holding each sample', () => {
		// Canvas offset 47px until a 980px floor, then centred (vw/2 - 443),
		// then a wider layout regime with a different gutter from 1536px.
		const samples = at( [
			[ 390, 47 ], [ 600, 47 ], [ 768, 47 ], [ 801, 47 ], [ 1024, 69 ], [ 1280, 197 ], [ 1440, 277 ],
			[ 1536, 73.5 ], [ 1840, 225.5 ], [ 1920, 265.5 ],
		] );
		const segments = learnSegmentedFluidModel( samples, { holdUnfitted: true, holdNarrowForBoundedAffine: true } )!.segments;
		const predict = ( viewport: number ) => {
			const segment = segments.find( candidate => ( candidate.minWidth === null || viewport >= candidate.minWidth ) && ( candidate.maxWidth === null || viewport <= candidate.maxWidth ) )!;
			const { model } = segment;
			if ( model.kind === 'constant' ) return model.value;
			if ( model.kind === 'affine' ) return model.slope * viewport + model.intercept;
			throw new Error( `unexpected ${ model.kind }` );
		};
		for ( const sample of samples ) expect( Math.abs( predict( sample.viewport ) - sample.value ) ).toBeLessThanOrEqual( 2 );
		// Unsampled widths follow the canvas regimes rather than a held sample.
		expect( predict( 979 ) ).toBe( 47 );
		expect( Math.abs( predict( 1100 ) - 107 ) ).toBeLessThanOrEqual( 2 );
		expect( Math.abs( predict( 1500 ) - 307 ) ).toBeLessThanOrEqual( 2 );
		for ( let index = 1; index < segments.length; index++ ) expect( segments[ index ]!.minWidth ).toBe( segments[ index - 1 ]!.maxWidth! + 1 );
	} );
	it( 'keeps an offset grid fluid only above its observed positive-width breakpoint', () => {
		const samples = at( [
			[ 390, 253 ], [ 600, 253 ], [ 768, 253 ], [ 1024, 268 ],
			[ 1280, 353 ], [ 1440, 407 ], [ 1536, 439 ], [ 1840, 540 ], [ 1920, 567 ],
		] );
		const segmented = learnSegmentedFluidModel( samples );
		expect( segmented?.segments ).toHaveLength( 2 );
		expect( segmented!.segments[ 0 ]!.maxWidth ).toBeGreaterThan( 768 );
		expect( segmented!.segments[ 0 ]!.maxWidth ).toBeLessThan( 1024 );
		const desktop = segmented!.segments[ 1 ]!;
		expect( desktop ).toMatchObject( { maxWidth: null, model: { kind: 'affine' } } );
		expect( desktop.model.kind === 'affine' && desktop.model.slope * desktop.minWidth! + desktop.model.intercept ).toBeGreaterThan( 0 );
		const css = segmentedCss( '[data-blocks-engine-capture-fluid-segment="grid"]', 'width', segmented!.segments );
		expect( css ).toContain( `@media (min-width:${ desktop.minWidth }px)` );
		for ( const [ width, expected ] of [ [ 1600, 460 ], [ 1728, 503 ] ] ) {
			if ( desktop.model.kind !== 'affine' ) throw new Error( 'expected affine model' );
			expect( Math.abs( desktop.model.slope * width + desktop.model.intercept - expected ) ).toBeLessThanOrEqual( 2 );
		}
	} );
	// Measured from quinn-fluid-demo.squarespace.com: the "PORTFOLIO" headline
	// is scaled text the runtime sizes to fill its container, and the container
	// is 88% of a phone viewport but 96% of a desktop one, saturating at 1459px
	// on the site canvas. No single expression reproduces both regimes.
	const scaledHeadline = at( [
		[ 390, 83.5 ],
		[ 600, 128.5 ],
		[ 768, 179.4 ],
		[ 1024, 239.3 ],
		[ 1280, 299.2 ],
		[ 1440, 336.6 ],
		[ 1600, 355.4 ],
		[ 1728, 355.4 ],
		[ 1920, 355.4 ],
	] );

	it( 'fits one rule per regime for the Squarespace scaled headline', () => {
		expect( learnFluidModel( scaledHeadline ).kind ).toBe( 'breakpoint' );
		const segmented = learnSegmentedFluidModel( scaledHeadline );
		expect( segmented ).not.toBeNull();
		expect( segmented!.segments ).toHaveLength( 2 );
		const [ mobile, desktop ] = segmented!.segments;
		expect( mobile ).toMatchObject( { minWidth: null, maxWidth: 767 } );
		expect( mobile.model ).toMatchObject( { kind: 'proportional', css: '21.4167vw' } );
		expect( desktop ).toMatchObject( { minWidth: 768, maxWidth: null } );
		expect( desktop.model ).toMatchObject( { kind: 'capped', css: 'min(355.4px, 23.375vw)' } );
	} );

	it( 'renders every sampled width within tolerance through its rules', () => {
		const segmented = learnSegmentedFluidModel( scaledHeadline )!;
		const predict = ( viewport: number ) => {
			const segment = segmented.segments.find(
				( candidate ) =>
					( candidate.minWidth === null || viewport >= candidate.minWidth ) &&
					( candidate.maxWidth === null || viewport <= candidate.maxWidth )
			);
			expect( segment ).toBeDefined();
			const ratio = Number( segment!.model.css.match( /([\d.]+)vw/ )![ 1 ] ) / 100;
			const cap = segment!.model.kind === 'capped' ? segment!.model.cap : Infinity;
			return Math.min( cap, ratio * viewport );
		};
		for ( const [ viewport, value ] of [
			[ 390, 83.5 ],
			[ 600, 128.5 ],
			[ 768, 179.4 ],
			[ 1024, 239.3 ],
			[ 1280, 299.2 ],
			[ 1440, 336.6 ],
			[ 1600, 355.4 ],
			[ 1728, 355.4 ],
			[ 1920, 355.4 ],
		] ) {
			expect( Math.abs( predict( viewport ) - value ) ).toBeLessThanOrEqual( 2 );
		}
	} );

	it( 'refuses a split when a sample fits no regime', () => {
		// The 1024 observation obeys no rule its neighbours share, so the
		// honest outcome is no model rather than a partial guess.
		expect(
			learnSegmentedFluidModel(
				at( [
					[ 390, 83.5 ],
					[ 600, 128.5 ],
					[ 1024, 500 ],
					[ 1280, 299.2 ],
					[ 1440, 336.6 ],
				] )
			)
		).toBeNull();
	} );

	it( 'holds an unfittable sample at its own width when asked to', () => {
		const segmented = learnSegmentedFluidModel(
			at( [
				[ 390, 83.5 ],
				[ 600, 128.5 ],
				[ 1024, 500 ],
				[ 1280, 299.2 ],
				[ 1440, 336.6 ],
			] ),
			{ holdUnfitted: true }
		)!;
		expect( segmented.segments.map( ( { model, minWidth, maxWidth } ) => [ model.css, minWidth, maxWidth ] ) ).toEqual( [
			[ '21.4167vw', null, 1023 ],
			[ '500px', 1024, 1279 ],
			[ '23.375vw', 1280, null ],
		] );
	} );

	it( 'does not split when a single relationship already fits', () => {
		expect(
			learnSegmentedFluidModel(
				at( [
					[ 390, 100 ],
					[ 600, 200 ],
					[ 768, 300 ],
					[ 1024, 400 ],
				] )
			)
		).toBeNull();
	} );

	it( 'emits nested media rules', () => {
		const segmented = learnSegmentedFluidModel( scaledHeadline )!;
		const css = segmentedCss( '[data-blocks-engine-capture-fluid-segment="0"]', 'font-size', segmented.segments );
		expect( css ).toContain( '@media (max-width:767px) {\n:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="0"]) { font-size: 21.4167vw !important; }\n}' );
		expect( css ).toContain( '@media (min-width:768px) {\n:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="0"]) { font-size: min(355.4px, 23.375vw) !important; }\n}' );
	} );

	it( 'emits the frozen tail as a media-scoped constant', () => {
		const segmented = learnSegmentedFluidModel( headerOffset )!;
		const css = segmentedCss( '[data-blocks-engine-capture-fluid-segment="7"]', 'padding-top', segmented.segments );
		expect( css ).toContain( '@media (max-width:1023px) {\n:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="7"]) { padding-top: calc(11.8734vw + 38.0784px) !important; }\n}' );
		expect( css ).toContain( '@media (min-width:1024px) and (max-width:1919px) {\n:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="7"]) { padding-top: calc(4.1334vw + 19.5044px) !important; }\n}' );
		expect( css ).toContain( '@media (min-width:1920px) {\n:is(#data-blocks-engine-capture-fluid-specificity, [data-blocks-engine-capture-fluid-segment="7"]) { padding-top: 88.8281px !important; }\n}' );
	} );
} );

describe( 'a cap one sample shows', () => {
	const rules = ( value: ( width: number ) => number ) => learnSegmentedFluidModel( [ 390, 768, 1200, 1280, 1366, 1440, 1536, 1840, 1920 ]
		.map( viewport => ( { viewport, value: value( viewport ) } ) ), { holdUnfitted: true, holdNarrowForBoundedAffine: true } )!
		.segments.map( ( { minWidth, maxWidth, model } ) => [ minWidth, maxWidth, model.css ] );
	it( 'is the start of the next relationship when the wider samples keep growing from it', () => {
		expect( rules( width => width < 1000 ? 300 : width < 1366 ? width * 1135 / 1366 : width / 2 + 452 ) ).toEqual( [
			[ null, 1199, '300px' ], [ 1200, 1365, '83.0893vw' ], [ 1366, null, 'calc(50vw + 452px)' ],
		] );
	} );
	it( 'stays a cap when the wider samples hold it, or leave it for another layout', () => {
		expect( rules( width => width < 1000 ? 300 : Math.min( 700, width / 2 ) ) ).toEqual( [ [ null, 1199, '300px' ], [ 1200, null, 'min(700px, 50vw)' ] ] );
		expect( rules( width => width < 1000 ? 300 : width > 1500 ? 1100 : Math.min( 700, width / 2 ) ) ).toEqual( [
			[ null, 1199, '300px' ], [ 1200, 1535, 'min(700px, 50vw)' ], [ 1536, null, '1100px' ],
		] );
	} );
} );

describe( 'interpolateSamples', () => {
	const ladder = [ 390, 600, 767, 768, 769, 800, 1024, 1280, 1440 ];
	it( 'fills skipped ladder widths on the line between their sampled neighbours, containers too', () => {
		const filled = interpolateSamples( [
			{ viewport: 390, value: 195, container: 390 },
			{ viewport: 768, value: 384, container: 768 },
			{ viewport: 1024, value: 512, container: 1024 },
			{ viewport: 1440, value: 720, container: 1440 },
		], [ 390, 768, 1024, 1440 ], ladder );
		expect( filled.map( sample => sample.viewport ) ).toEqual( ladder );
		for ( const sample of filled ) expect( sample ).toEqual( { viewport: sample.viewport, value: sample.viewport / 2, container: sample.viewport } );
	} );
	it( 'keeps absent and non-pixel stretches as the full ladder would have seen them', () => {
		const filled = interpolateSamples( [
			{ viewport: 390, value: Number.NaN },
			{ viewport: 768, value: Number.NaN },
			{ viewport: 1024, value: 10 },
		], [ 390, 768, 1024, 1440 ], ladder );
		// NaN across 390–768; nothing past 1024 (absent at 1440); 769–800 has a non-pixel end.
		expect( filled.map( sample => [ sample.viewport, sample.value ] ) ).toEqual( [
			[ 390, Number.NaN ], [ 600, Number.NaN ], [ 767, Number.NaN ], [ 768, Number.NaN ],
			[ 769, Number.NaN ], [ 800, Number.NaN ], [ 1024, 10 ],
		] );
	} );
	it( 'leaves an explicit sweep unchanged', () => {
		const samples = [ { viewport: 390, value: 1 }, { viewport: 1440, value: 2 } ];
		expect( interpolateSamples( samples, [ 390, 1440 ], [ 390, 1440 ] ) ).toEqual( samples );
	} );
} );
