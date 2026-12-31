// src/lib/screenshot/fluid-model.ts
//
// Learn how a source sizes an element, instead of freezing one width.
//
// Sites commonly compute geometry in JavaScript and write it back as inline
// pixels. Capturing a hydrated DOM therefore captures one viewport's answer,
// and stripping the runtime for portability means nothing recomputes: the copy
// is faithful only at the width it was captured at.
//
// Observing the same element across several widths turns that into a function
// we can express in plain CSS, which needs no runtime. The fitting is pure so
// it can be tested without a browser.
//
export interface GeometrySample {
	/** Viewport width the observation was taken at. */
	viewport: number;
	/** Value the source's runtime computed, in pixels. */
	value: number;
	/**
	 * Content-box size of the element's layout parent on the same axis.
	 *
	 * Absent when the axis has no meaningful container, which simply removes
	 * the container-relative candidate rather than changing the other fits.
	 */
	container?: number | null;
	/** Computed origin for an observed uniform scale (not interpolated). */
	transformOrigin?: string;
	/** Rotation following an observed translation, empty when none (not interpolated). */
	rotation?: string;
	/**
	 * Declared inline value of a custom property whose value is not pixels
	 * (`100%`, `auto`, a `calc()`), recorded alongside a `NaN` value.
	 */
	cssValue?: string;
}

export type FluidModel =
	/** Same value at every width. */
	| { kind: 'constant'; css: string; value: number }
	/** Scales with its own container. */
	| { kind: 'container'; css: string; ratio: number }
	/** Scales with the viewport. */
	| { kind: 'proportional'; css: string; ratio: number }
	/** Scales with the viewport but never below a floor. */
	| { kind: 'floored'; css: string; ratio: number; floor: number }
	/** Scales with the viewport but never above a ceiling. */
	| { kind: 'capped'; css: string; ratio: number; cap: number }
	/** Scales with the viewport plus a fixed offset: calc(a*vw + b px), in whole-pixel steps possibly up to a ceiling. */
	| { kind: 'affine'; css: string; slope: number; intercept: number; cap?: number }
	/** No single relationship fits; the source changes behavior at a width. */
	| { kind: 'breakpoint'; samples: GeometrySample[] };

/** Pixel tolerance: sub-pixel layout rounding must not defeat a good fit. */
const TOLERANCE_PX = 2;
/** Minimum observations before a relationship is credible rather than coincidence. */
const MIN_SAMPLES = 3;

/**
 * Decimals a written value keeps. A source writes lengths with four or so, and
 * a box can be only a few hundredths of a pixel wider than its longest line.
 * Rounding a font size up, or a box down, by less than that moves the line's
 * last word to the next one.
 */
const WRITTEN_DECIMALS = 4;

function round( value: number, places = WRITTEN_DECIMALS ): number {
	const factor = 10 ** places;
	return Math.round( value * factor ) / factor;
}

/**
 * A short viewport band can follow a real fluid line while moving less than
 * the constant tolerance. Require a meaningful, strictly monotone spread and
 * a tight line fit so rounding wobble does not invent responsiveness.
 */
function linearTrend( ordered: readonly GeometrySample[] ): boolean {
	if ( ordered.length < MIN_SAMPLES ) return false;
	const values = ordered.map( ( sample ) => sample.value );
	if ( Math.max( ...values ) - Math.min( ...values ) <= 0.5 ) return false;
	const rising = values[ 1 ]! > values[ 0 ]!;
	for ( let index = 1; index < values.length; index++ ) {
		if ( rising ? values[ index ]! <= values[ index - 1 ]! : values[ index ]! >= values[ index - 1 ]! ) return false;
	}
	const line = leastSquaresLine( ordered );
	return line !== null && ordered.every(
		( sample ) => Math.abs( line.slope * sample.viewport + line.intercept - sample.value ) <= 0.25
	);
}

function fits( samples: readonly GeometrySample[], predict: ( viewport: number ) => number ): boolean {
	return samples.every( ( sample ) => Math.abs( predict( sample.viewport ) - sample.value ) <= TOLERANCE_PX );
}

/**
 * Fit the simplest relationship that reproduces every observation.
 *
 * Simplest-first matters: a constant that also happens to fit a ratio should
 * stay a constant, because emitting `100vw` for a fixed-width element would
 * invent responsiveness the source never had.
 */
export function learnFluidModel( samples: readonly GeometrySample[] ): FluidModel {
	const model = learnContinuousModel( samples );
	const ordered = samples.filter( sample => Number.isFinite( sample.value ) && Number.isFinite( sample.viewport ) )
		.sort( ( a, b ) => a.viewport - b.viewport );
	if ( ordered.length < MIN_SAMPLES || ! ordered.every( sample => Number.isInteger( sample.value ) ) ||
		new Set( ordered.map( sample => sample.value ) ).size < MIN_SAMPLES ) return model;

	// Exact continuous geometry is not evidence of quantization. Integer steps
	// become observable when the continuous prediction misses whole pixels.
	if ( model.kind !== 'breakpoint' && model.kind !== 'constant' &&
		ordered.every( sample => sample.value === predictContinuous( model, sample ) ) ) return model;

	const quantized = quantizedAffine( ordered );
	if ( quantized ) return quantized;
	if ( model.kind === 'breakpoint' || model.kind === 'constant' ) return model;
	return { ...model, css: `round(down, ${ model.css }, 1px)` };
}

function predictContinuous( model: Exclude< FluidModel, { kind: 'breakpoint' } >, sample: GeometrySample ): number {
	switch ( model.kind ) {
		case 'constant': return model.value;
		case 'container': return model.ratio * ( sample.container ?? NaN );
		case 'proportional': return model.ratio * sample.viewport;
		case 'floored': return Math.max( model.floor, model.ratio * sample.viewport );
		case 'capped': return Math.min( model.cap, model.ratio * sample.viewport );
		case 'affine': return model.slope * sample.viewport + model.intercept;
	}
}

/** How far a fitted run may miss its own samples before its value is corrected. */
const RESIDUAL_PX = 0.5;
/**
 * The same for a scale, which is fitted as thousandths. Its miss grows with the
 * box it scales: half a thousandth moves the far edge of a wide form by most of
 * a pixel, and every glyph in between.
 */
export const SCALE_RESIDUAL = 0.05;

/**
 * Follow the samples a tolerant fit only approximates.
 *
 * A runtime that scales a layout to the space beside a fixed gutter moves it
 * along a curve. A line or a cap through that curve is within TOLERANCE_PX of
 * every sample, but the misses of nested boxes add up to a visible shift. The
 * fit still says which rule holds where; this adds what it leaves over, as
 * straight steps between the samples that need one. Outside the samples the
 * correction keeps its end value, so a width nobody measured is never moved
 * further than the nearest sample was.
 */
export function followSamples< Model extends FluidModel >( model: Model, samples: readonly GeometrySample[], residual = RESIDUAL_PX ): Model {
	// A percentage follows its parent, and whole-pixel steps are already exact.
	if ( model.kind === 'breakpoint' || model.kind === 'container' || model.css.includes( 'round(' ) ) return model;
	const misses = samples
		.map( ( sample ) => ( {
			viewport: sample.viewport,
			// A constant's written value may differ from the sample it came from.
			miss: sample.value - ( model.kind === 'constant' ? Number.parseFloat( model.css ) : predictContinuous( model, sample ) ),
		} ) )
		.sort( ( a, b ) => a.viewport - b.viewport );
	// A model fitted to other samples than these is not theirs to correct; half a
	// pixel of room keeps one that only just fits.
	if ( ! misses.every( ( { miss } ) => Math.abs( miss ) <= TOLERANCE_PX + 0.5 ) || misses.every( ( { miss } ) => Math.abs( miss ) <= residual ) ) return model;
	// Fewest steps: split a span only where a line across it leaves a sample out.
	const span = ( from: number, to: number ): number[] => {
		const [ low, high ] = [ misses[ from ]!, misses[ to ]! ];
		let worst = from, most = residual;
		for ( let index = from + 1; index < to; index++ ) {
			const { viewport, miss } = misses[ index ]!;
			const off = Math.abs( low.miss + ( high.miss - low.miss ) * ( viewport - low.viewport ) / ( high.viewport - low.viewport ) - miss );
			if ( off > most ) [ worst, most ] = [ index, off ];
		}
		return worst === from ? [ to ] : [ ...span( from, worst ), ...span( worst, to ) ];
	};
	const knots = [ 0, ...( misses.length > 1 ? span( 0, misses.length - 1 ) : [] ) ].map( ( index ) => misses[ index ]! );
	const terms = Math.abs( knots[ 0 ]!.miss ) >= 0.01 ? [ `${ knots[ 0 ]!.miss < 0 ? '-' : '+' } ${ round( Math.abs( knots[ 0 ]!.miss ) ) }px` ] : [];
	for ( let index = 1; index < knots.length; index++ ) {
		const [ from, to ] = [ knots[ index - 1 ]!, knots[ index ]! ];
		const change = to.miss - from.miss;
		if ( Math.abs( change ) < 0.01 ) continue;
		const slope = Math.abs( change ) / ( to.viewport - from.viewport );
		terms.push( `${ change < 0 ? '-' : '+' } clamp(0px,${ round( slope * 100 ) }vw - ${ round( slope * from.viewport ) }px,${ round( Math.abs( change ) ) }px)` );
	}
	return terms.length ? { ...model, css: `calc(${ model.css } ${ terms.join( ' ' ) })` } : model;
}

/** Find a line inside the one-pixel observation bands, not through their edges. */
function quantizedAffine( samples: readonly GeometrySample[] ): FluidModel | null {
	const min = Math.min( ...samples.map( sample => sample.value ) );
	const max = Math.max( ...samples.map( sample => sample.value ) );
	for ( const bounded of [ false, true ] ) {
		const interior = samples.filter( sample => ! bounded || ( sample.value !== min && sample.value !== max ) );
		if ( interior.length < MIN_SAMPLES ) continue;
		// Each pair constrains the slope of a line intersecting both bands.
		let low = 0;
		let high = Infinity;
		for ( const a of interior ) for ( const b of interior ) {
			if ( b.viewport <= a.viewport ) continue;
			low = Math.max( low, ( b.value - a.value - 1 ) / ( b.viewport - a.viewport ) );
			high = Math.min( high, ( b.value - a.value + 1 ) / ( b.viewport - a.viewport ) );
		}
		if ( ! Number.isFinite( high ) || high <= low ) continue;
		const slope = round( ( low + high ) / 2, 6 );
		let lower = -Infinity;
		let upper = Infinity;
		for ( const sample of samples ) {
			if ( ! bounded || sample.value !== min ) lower = Math.max( lower, sample.value - slope * sample.viewport );
			if ( ! bounded || sample.value !== max ) upper = Math.min( upper, sample.value + 1 - slope * sample.viewport );
		}
		if ( upper <= lower ) continue;
		const intercept = round( ( lower + upper ) / 2, 6 );
		if ( ! bounded && intercept < 0 ) continue;
		const form = `calc(${ round( slope * 100, 4 ) }vw ${ intercept < 0 ? '-' : '+' } ${ Math.abs( intercept ) }px)`;
		const stepped = `round(down, ${ form }, 1px)`;
		const predict = ( viewport: number ) => {
			const value = Math.floor( slope * viewport + intercept );
			return bounded ? Math.min( max, Math.max( min, value ) ) : value;
		};
		if ( ! samples.every( sample => predict( sample.viewport ) === sample.value ) ) continue;
		// The widest sample is a ceiling only where the line would pass it.
		const capped = bounded && samples.some( sample => Math.floor( slope * sample.viewport + intercept ) > max );
		return {
			kind: 'affine', slope, intercept, ...( capped ? { cap: max } : {} ),
			css: capped ? `clamp(${ min }px, ${ stepped }, ${ max }px)` : bounded ? `max(${ min }px, ${ stepped })` : stepped,
		};
	}
	return null;
}

function learnContinuousModel( samples: readonly GeometrySample[] ): FluidModel {
	const usable = samples.filter( ( sample ) => Number.isFinite( sample.value ) && Number.isFinite( sample.viewport ) );
	if ( usable.length < MIN_SAMPLES ) {
		return { kind: 'breakpoint', samples: [ ...usable ] };
	}

	const ordered = [ ...usable ].sort( ( a, b ) => a.viewport - b.viewport );
	const values = ordered.map( ( sample ) => sample.value );

	// Constant: the element ignores viewport width.
	const min = Math.min( ...values );
	const max = Math.max( ...values );
	// Preserve a short band's clear linear relationship before freezing it.
	const trend = max - min <= TOLERANCE_PX && linearTrend( ordered ) ? leastSquaresLine( ordered ) : null;
	if ( trend && trend.slope > 0 && trend.intercept >= 0 ) {
		return {
			kind: 'affine',
			css: `calc(${ round( trend.slope * 100 ) }vw + ${ round( trend.intercept ) }px)`,
			slope: trend.slope,
			intercept: trend.intercept,
		};
	}
	if ( max - min <= TOLERANCE_PX ) {
		// Median, not the last sample: one rounding artifact should not become
		// the value every width inherits.
		const sorted = [ ...values ].sort( ( a, b ) => a - b );
		const value = round( sorted[ Math.floor( sorted.length / 2 ) ]! );
		return { kind: 'constant', css: `${ value }px`, value };
	}

	// Container-relative: the element tracks its own parent, not the screen.
	// Preferred over the viewport fit for the same reason a constant is
	// preferred over a ratio — emitting `100vw` for an element that merely
	// fills its parent invents a dependency on the screen that the source
	// never had, and it only looks correct while that parent happens to span
	// the viewport. A percentage reproduces the observed relationship in any
	// container, including one narrower than the screen.
	const containers = ordered.map( ( sample ) =>
		typeof sample.container === 'number' && Number.isFinite( sample.container ) && sample.container > 0
			? sample.container
			: null
	);
	if ( containers.every( ( container ): container is number => container !== null ) ) {
		const containerRatio = ordered[ ordered.length - 1 ]!.value / containers[ containers.length - 1 ]!;
		const containerFits = ordered.every(
			( sample, index ) => Math.abs( containerRatio * containers[ index ]! - sample.value ) <= TOLERANCE_PX
		);
		// A container that never changes cannot distinguish "fills its parent"
		// from "happens to equal it once", so require it to have actually moved.
		const containerVaries =
			Math.max( ...containers ) - Math.min( ...containers ) > TOLERANCE_PX;
		if ( containerFits && containerVaries ) {
			return { kind: 'container', css: `${ round( containerRatio * 100 ) }%`, ratio: containerRatio };
		}
	}

	// Proportional: a fixed fraction of the viewport at every width. Take the
	// ratio from the widest sample, where pixel rounding is proportionally least.
	const widest = ordered[ ordered.length - 1 ]!;
	const ratio = widest.value / widest.viewport;
	if ( fits( ordered, ( viewport ) => ratio * viewport ) ) {
		return { kind: 'proportional', css: `${ round( ratio * 100 ) }vw`, ratio };
	}

	// Floored: proportional above a threshold, pinned to a minimum below it.
	// This is the common "fluid down to the design canvas" idiom.
	const floor = min;
	if ( fits( ordered, ( viewport ) => Math.max( floor, ratio * viewport ) ) ) {
		return {
			kind: 'floored',
			css: `max(${ round( floor ) }px, ${ round( ratio * 100 ) }vw)`,
			ratio,
			floor: round( floor ),
		};
	}

	// Capped: proportional up to a ceiling. The mirror of the floored idiom —
	// display type that grows with the viewport only until a maximum size. The
	// slope comes from the steepest observation because capped samples report a
	// flattened ratio; the ceiling then absorbs everything above the switch.
	const cap = max;
	const cappedRatio = Math.max( ...ordered.map( ( sample ) => sample.value / sample.viewport ) );
	if ( fits( ordered, ( viewport ) => Math.min( cap, cappedRatio * viewport ) ) ) {
		return {
			kind: 'capped',
			css: `min(${ round( cap ) }px, ${ round( cappedRatio * 100 ) }vw)`,
			ratio: cappedRatio,
			cap: round( cap ),
		};
	}

	// Affine: viewport-proportional growth plus a fixed offset — the shape of
	// geometry that composes a fluid term with a constant one (a header offset
	// is padding that scales with the screen plus fixed chrome content).
	// Tried after every simpler relationship and held to a physically sane
	// line: a non-positive slope or a negative intercept would predict
	// inverted or negative geometry below the sampled range.
	const line = leastSquaresLine( ordered );
	if (
		line &&
		line.slope > 0 &&
		line.intercept >= 0 &&
		fits( ordered, ( viewport ) => line.slope * viewport + line.intercept )
	) {
		return {
			kind: 'affine',
			css: `calc(${ round( line.slope * 100 ) }vw + ${ round( line.intercept ) }px)`,
			slope: line.slope,
			intercept: line.intercept,
		};
	}

	// Nothing single-valued fits, so the source genuinely changes behavior
	// across this range. That failure is the breakpoint signal.
	return { kind: 'breakpoint', samples: ordered };
}

/**
 * Least-squares line through the observations, or null when degenerate.
 *
 * The fit itself is only a candidate: callers decide whether a line is a
 * plausible description of the source.
 */
function leastSquaresLine(
	ordered: readonly GeometrySample[]
): { slope: number; intercept: number } | null {
	const count = ordered.length;
	if ( count < 2 ) return null;
	const meanViewport = ordered.reduce( ( sum, sample ) => sum + sample.viewport, 0 ) / count;
	const meanValue = ordered.reduce( ( sum, sample ) => sum + sample.value, 0 ) / count;
	let squaredSpread = 0;
	let covariance = 0;
	for ( const sample of ordered ) {
		squaredSpread += ( sample.viewport - meanViewport ) ** 2;
		covariance += ( sample.viewport - meanViewport ) * ( sample.value - meanValue );
	}
	if ( squaredSpread === 0 ) return null;
	const slope = covariance / squaredSpread;
	return { slope, intercept: meanValue - slope * meanViewport };
}

/**
 * Recover the rule used by the widest stable viewport segment.
 *
 * Capture serializes desktop and mobile documents separately. A mobile rule in
 * the width sweep must not prevent the desktop document from retaining the
 * relationship it consistently follows above that breakpoint.
 *
 * An affine fit is never returned from the segment shortcuts: its slope and
 * offset describe one regime, and extrapolating that line across an unsampled
 * other regime invents geometry the source never showed. When a segment only
 * fits affinely, the honest carrier is a media-scoped segmented model, which
 * this function signals by reporting the breakpoint.
 */
export function learnWidestFluidModel( samples: readonly GeometrySample[] ): FluidModel {
	const wholeRange = learnFluidModel( samples );
	if ( wholeRange.kind !== 'breakpoint' ) return wholeRange;
	const breakpoints = breakpointsFrom( wholeRange.samples );
	const widestBreakpoint = breakpoints.at( -1 );
	if ( widestBreakpoint === undefined ) return wholeRange;
	const widestSegment = wholeRange.samples.filter( ( sample ) => sample.viewport >= widestBreakpoint );
	const widestModel = learnFluidModel( widestSegment );
	if ( widestModel.kind !== 'breakpoint' && widestModel.kind !== 'affine' ) return widestModel;

	// A capped value at the last sampled width leaves only one observation in the
	// final segment. Prefer the preceding stable relationship over freezing the
	// whole document; a later sweep can still teach the cap when it has enough
	// samples on both sides of that breakpoint.
	const precedingSegment = wholeRange.samples.filter( ( sample ) => sample.viewport < widestBreakpoint );
	const precedingModel = learnFluidModel( precedingSegment );
	return precedingModel.kind === 'breakpoint' || precedingModel.kind === 'affine'
		? wholeRange
		: precedingModel;
}

/**
 * Complete a series at the ladder widths a sweep skipped between its samples.
 *
 * Adaptive sampling skips a ladder width only inside an interval every series
 * crosses as one straight line, so the line between the interval's samples is
 * what the skipped width would have observed. Fitting the completed series
 * gives the fitters (breakpoints, least squares, medians, segment bounds) the
 * same inputs the full ladder would have given them. A series absent at either
 * end of the interval stays absent there; a non-pixel end stays non-pixel.
 * Containers are interpolated alongside: a parent the value tracks is straight
 * wherever the value is.
 */
export function interpolateSamples( samples: readonly GeometrySample[], sampled: readonly number[], ladder: readonly number[] ): GeometrySample[] {
	const widths = [ ...new Set( sampled ) ].sort( ( a, b ) => a - b );
	const at = new Map( samples.map( sample => [ sample.viewport, sample ] ) );
	const filled = [ ...samples ];
	for ( const viewport of ladder ) {
		if ( at.has( viewport ) || widths.includes( viewport ) ) continue;
		const upper = widths.findIndex( width => width > viewport );
		if ( upper < 1 ) continue;
		const low = at.get( widths[ upper - 1 ]! ), high = at.get( widths[ upper ]! );
		if ( ! low || ! high ) continue;
		if ( ! Number.isFinite( low.value ) || ! Number.isFinite( high.value ) ) {
			// A declared non-pixel value holds across the gap only when both
			// neighbours declared the same one.
			const cssValue = low.cssValue !== undefined && low.cssValue === high.cssValue ? low.cssValue : undefined;
			filled.push( { viewport, value: Number.NaN, ...( cssValue !== undefined ? { cssValue } : {} ) } );
			continue;
		}
		const share = ( viewport - low.viewport ) / ( high.viewport - low.viewport );
		const between = ( a: number, b: number ) => a + ( b - a ) * share;
		const containers = typeof low.container === 'number' && typeof high.container === 'number';
		filled.push( {
			viewport,
			value: between( low.value, high.value ),
			...( 'container' in low || 'container' in high ? { container: containers ? between( low.container!, high.container! ) : null } : {} ),
		} );
	}
	return filled.sort( ( a, b ) => a.viewport - b.viewport );
}

/** Widths where the observed relationship changes, derived from a bad fit. */
export function breakpointsFrom( samples: readonly GeometrySample[] ): number[] {
	const ordered = [ ...samples ].sort( ( a, b ) => a.viewport - b.viewport );
	const breakpoints: number[] = [];
	for ( let index = 1; index < ordered.length; index++ ) {
		const previous = ordered[ index - 1 ]!;
		const current = ordered[ index ]!;
		const previousRatio = previous.value / previous.viewport;
		const currentRatio = current.value / current.viewport;
		// A ratio shift means the element started obeying a different rule
		// somewhere between these two widths.
		if ( Math.abs( currentRatio - previousRatio ) > 0.02 ) breakpoints.push( current.viewport );
	}
	return breakpoints;
}

// ---------------------------------------------------------------------------
// Piecewise models
// ---------------------------------------------------------------------------

export interface FluidModelSegment {
	/** The relationship holding on this stretch of widths. */
	model: ViewportFluidModel;
	/** Inclusive lower bound of the stretch, null when it extends indefinitely. */
	minWidth: number | null;
	/** Inclusive upper bound of the stretch, null when it extends indefinitely. */
	maxWidth: number | null;
}

export interface SegmentedFluidModel {
	kind: 'segmented';
	segments: FluidModelSegment[];
}

/** A relationship expressible from the viewport alone — no container premise. */
export type ViewportFluidModel = Exclude< FluidModel, { kind: 'breakpoint' } >;

/**
 * Fit one viewport-expressible relationship to a run of observations.
 *
 * Segments are held to viewport-expressible kinds on purpose: a segmented rule
 * ships into a stylesheet and must keep predicting the source once the runtime
 * is gone. A container-relative fit depends on the exported copy reflowing the
 * parent box exactly as the source did, which a layout frozen into static flow
 * cannot promise — a viewport fit carries no such assumption.
 */
function viewportModelForRun( run: readonly GeometrySample[], allowBoundedAffine = false, allowSignedAffine = false ): ViewportFluidModel | null {
	if ( run.length < 2 ) return null;
	if ( run.length === 2 ) {
		const [ first, second ] = run;
		if ( Math.abs( second.value - first.value ) <= TOLERANCE_PX ) {
			return { kind: 'constant', css: `${ round( ( first.value + second.value ) / 2 ) }px`, value: first.value };
		}
		const ratio = second.value / second.viewport;
		if ( fits( run, ( viewport ) => ratio * viewport ) ) {
			return { kind: 'proportional', css: `${ round( ratio * 100 ) }vw`, ratio };
		}
		// Two boundary observations can prove a positive, bounded affine run
		// when the encompassing sweep has already established a breakpoint.
		// This is needed for runtime offsets such as viewport minus a fixed
		// gutter; rejecting the run freezes the first phone offset over tablets.
		const slope = ( second.value - first.value ) / ( second.viewport - first.viewport );
		const intercept = first.value - slope * first.viewport;
		if ( allowSignedAffine || ( allowBoundedAffine && slope > 0 && slope * first.viewport + intercept > 0 ) ) {
			const offset = round( Math.abs( intercept ) );
			return {
				kind: 'affine',
				css: `calc(${ round( slope * 100 ) }vw ${ intercept < 0 ? '-' : '+' } ${ offset }px)`,
				slope,
				intercept,
			};
		}
		return null;
	}
	// Without the containers: a run whose parent grows alongside it would
	// otherwise be recognized as a share of that parent and refused, although
	// the viewport describes it just as well.
	const model = learnFluidModel( run.map( ( { viewport, value } ) => ( { viewport, value } ) ) );
	// Clip coordinates are offsets, not sizes: negative intercepts and slopes
	// are meaningful inside an observed regime. Never use an unfitted hold.
	if ( allowSignedAffine && model.kind === 'breakpoint' ) {
		const line = leastSquaresLine( run );
		if ( line && fits( run, viewport => line.slope * viewport + line.intercept ) ) {
			return { kind: 'affine', ...line, css: `calc(${ round( line.slope * 100 ) }vw ${ line.intercept < 0 ? '-' : '+' } ${ round( Math.abs( line.intercept ) ) }px)` };
		}
	}
	if (
		model.kind === 'constant' ||
		model.kind === 'proportional' ||
		model.kind === 'floored' ||
		model.kind === 'capped' ||
		model.kind === 'affine'
	) {
		return model;
	}
	return null;
}

/**
 * Fit one run of offsets. An offset, unlike a size, may be negative or shrink
 * as the viewport grows, so any line the samples lie on describes it. Two
 * samples always lie on a line and so cannot tell a slope from a breakpoint.
 */
export function learnOffsetModel( run: readonly GeometrySample[] ): ViewportFluidModel | null {
	return run.length < MIN_SAMPLES ? null : viewportModelForRun( run, false, true );
}

/**
 * Whether a run's cap is only the first sample of the next relationship.
 *
 * A run that ends just past a change of slope has one sample below its line,
 * which reads as a ceiling. It is none when the wider samples go on growing
 * from it. A cap that two samples show, that nothing wider exceeds, or that
 * ends in a jump to another layout is kept.
 *
 * @param end Index in `series` just past the run.
 */
export function endsInFalseCap( model: FluidModel, series: readonly GeometrySample[], end: number, fit: ( run: readonly GeometrySample[] ) => FluidModel | null ): boolean {
	const cap = 'cap' in model ? model.cap : undefined;
	const wider = series.slice( end - 1, end - 1 + MIN_SAMPLES );
	return cap !== undefined && wider.length === MIN_SAMPLES &&
		series[ end - 2 ]!.value < cap - TOLERANCE_PX && wider[ 1 ]!.value > cap + TOLERANCE_PX && fit( wider ) !== null;
}

/**
 * Recover the source's behavior as one rule per regime.
 *
 * Sources routinely obey one rule above their mobile breakpoint and another
 * below it: the container a headline fills is 96% of a desktop viewport but
 * 88% of a phone, so no single vw expression reproduces both regimes and the
 * whole-range fit classifies the element as unmodelled. When the observations
 * split into consecutive runs that each fit a viewport-expressible model, the
 * piecewise result is the honest description — each regime says what it saw.
 *
 * A trailing stretch that fits no model closes the segmentation with a
 * constant when its own samples agree with each other: the constant
 * reproduces within tolerance what a frozen copy already showed on that
 * stretch, so it can only match or beat freezing, never guess past the
 * observations. A disagreeing tail is noise or an outlier, and refusing the
 * whole split stays the honest outcome.
 *
 * Returns null unless every sample is covered by such a run, so callers can
 * fall back to freezing rather than ship a partial guess.
 *
 * `holdUnfitted` is for callers whose only alternative is freezing the value
 * observed at one width everywhere. There, a sample that fits no run holds its
 * own observed value until the next sampled regime: it is the same kind of
 * frozen constant, but taken at the width it governs rather than at the
 * capture width.
 *
 * `preserveAbsence` bounds fitted finite runs to where inline pixels exist.
 * Non-finite samples then leave a gap with no emitted declaration, rather
 * than allowing a fit to extend across widths where the runtime cleared it.
 */
export function learnSegmentedFluidModel( samples: readonly GeometrySample[], options: SegmentOptions = {} ): SegmentedFluidModel | null {
	const fitted = fitSegments( samples, options );
	return fitted && { ...fitted, segments: fitted.segments.map( ( segment ) => ( {
		...segment,
		model: followSamples( segment.model, samples.filter( ( sample ) => Number.isFinite( sample.value ) &&
			( segment.minWidth === null || sample.viewport >= segment.minWidth ) && ( segment.maxWidth === null || sample.viewport <= segment.maxWidth ) ), options.residual ),
	} ) ) };
}

interface SegmentOptions { holdUnfitted?: boolean; holdNarrowForBoundedAffine?: boolean; preserveAbsence?: boolean; allowSignedAffine?: boolean; residual?: number }

function fitSegments( samples: readonly GeometrySample[], options: SegmentOptions ): SegmentedFluidModel | null {
	// Missing inline pixels are a real regime: remove the captured declaration
	// and emit nothing there, allowing authored CSS and intrinsic sizing to win.
	if ( options.preserveAbsence && samples.some( sample => ! Number.isFinite( sample.value ) ) ) {
		const ordered = [ ...samples ].sort( ( a, b ) => a.viewport - b.viewport );
		const segments: FluidModelSegment[] = [];
		for ( let start = 0; start < ordered.length; ) {
			if ( ! Number.isFinite( ordered[ start ]!.value ) ) { start++; continue; }
			let end = start + 1;
			while ( end < ordered.length && Number.isFinite( ordered[ end ]!.value ) ) end++;
			const run = ordered.slice( start, end );
			const model = viewportModelForRun( run, options.holdNarrowForBoundedAffine, options.allowSignedAffine );
			const fitted = model ? [ { model, minWidth: null, maxWidth: null } ] : fitSegments( run, { ...options, preserveAbsence: false } )?.segments;
			if ( ! fitted ) return null;
			segments.push( ...fitted.map( ( segment, index ) => ( {
				...segment,
				minWidth: index === 0 ? ( start === 0 ? null : run[ 0 ]!.viewport ) : segment.minWidth,
				maxWidth: index === fitted.length - 1 ? ( end === ordered.length ? null : ordered[ end ]!.viewport - 1 ) : segment.maxWidth,
			} ) ) );
			start = end;
		}
		return segments.length ? { kind: 'segmented', segments } : null;
	}
	const usable = samples
		.filter( ( sample ) => Number.isFinite( sample.value ) && Number.isFinite( sample.viewport ) )
		.sort( ( a, b ) => a.viewport - b.viewport );
	// Two regimes with two observations each is the least evidence that
	// distinguishes a genuine regime change from pixel noise.
	if ( usable.length < 4 ) return null;

	// A positive-width desktop grid can follow `viewport share - fixed gutters`.
	// That line is unsafe as an unbounded model (it becomes negative on phones),
	// but is safe above a measured switch when its value is positive at the
	// switch. Keep the narrower regime's independently fitted rule below it.
	for ( let split = 2; split <= usable.length - MIN_SAMPLES; split++ ) {
		const narrow = viewportModelForRun( usable.slice( 0, split ), options.holdNarrowForBoundedAffine, options.allowSignedAffine );
		const wide = usable.slice( split );
		const line = leastSquaresLine( wide );
		if ( ( narrow === null && ! options.holdNarrowForBoundedAffine ) || learnContinuousModel( wide ).kind !== 'breakpoint' || line === null ||
			line.slope <= 0 || line.intercept >= -TOLERANCE_PX ||
			line.slope * wide[ 0 ]!.viewport + line.intercept <= 0 ||
			! fits( wide, ( viewport ) => line.slope * viewport + line.intercept ) ) continue;
		// When the narrow run is a floor, switch where the line actually
		// reaches that floor, not at the next sampled width. Otherwise a
		// shrink-to-fit parent observed between samples would be frozen when
		// the learned percentage is checked against the capture viewport.
		const switchWidth = narrow?.kind === 'constant'
			? Math.ceil( ( narrow.value - line.intercept ) / line.slope )
			: wide[ 0 ]!.viewport;
		if ( switchWidth <= usable[ split - 1 ]!.viewport || switchWidth > wide[ 0 ]!.viewport ||
			line.slope * switchWidth + line.intercept <= 0 ) continue;
		// A narrow stretch with its own regimes is segmented like any other
		// sweep before falling back to holding each observed value.
		const nested = narrow === null ? fitSegments( usable.slice( 0, split ), options )?.segments : undefined;
		const narrowSegments: FluidModelSegment[] = nested
			? nested.map( ( segment, index ) => index === nested.length - 1 ? { ...segment, maxWidth: switchWidth - 1 } : segment )
			: narrow === null
			? usable.slice( 0, split ).map( ( sample, index ) => ( {
				model: { kind: 'constant' as const, css: `${ round( sample.value ) }px`, value: sample.value },
				minWidth: index === 0 ? null : sample.viewport,
				maxWidth: index === split - 1 ? switchWidth - 1 : usable[ index + 1 ]!.viewport - 1,
			} ) )
			: [ { model: narrow, minWidth: null, maxWidth: switchWidth - 1 } ];
		return { kind: 'segmented', segments: [
			...narrowSegments,
			{ model: {
				kind: 'affine',
				css: `calc(${ round( line.slope * 100 ) }vw + ${ round( line.intercept ) }px)`,
				slope: line.slope,
				intercept: line.intercept,
			}, minWidth: switchWidth, maxWidth: null },
		] };
	}

	const fit = ( run: readonly GeometrySample[] ) => viewportModelForRun( run, options.holdNarrowForBoundedAffine, options.allowSignedAffine );
	const runs: Array< { model: ViewportFluidModel; start: number; end: number } > = [];
	let start = 0;
	while ( start < usable.length ) {
		let matched: { model: ViewportFluidModel; end: number } | null = null;
		for ( let end = usable.length; end > start + 1; end-- ) {
			const model = fit( usable.slice( start, end ) );
			if ( model !== null && ! endsInFalseCap( model, usable, end, fit ) ) {
				matched = { model, end };
				break;
			}
		}
		if ( matched === null ) {
			// An unfittable remainder closes as the constant it observed — but
			// only when those observations agree with each other; otherwise an
			// outlier would ship a confident wrong value for its whole stretch.
			const tail = usable.slice( start );
			const values = tail.map( ( sample ) => sample.value );
			if ( Math.max( ...values ) - Math.min( ...values ) > TOLERANCE_PX ) {
				if ( ! options.holdUnfitted ) return null;
				const held = usable[ start ]!.value;
				runs.push( {
					model: { kind: 'constant', css: `${ round( held ) }px`, value: held },
					start,
					end: start + 1,
				} );
				start++;
				continue;
			}
			const sorted = [ ...values ].sort( ( a, b ) => a - b );
			runs.push( {
				model: {
					kind: 'constant',
					css: `${ round( sorted[ Math.floor( sorted.length / 2 ) ]! ) }px`,
					value: sorted[ Math.floor( sorted.length / 2 ) ]!,
				},
				start,
				end: usable.length,
			} );
			break;
		}
		// Where this relationship also holds at the previous run's last sample,
		// the two meet there, not at the next width that happened to be sampled.
		const previous = runs.at( -1 );
		const met = previous && previous.end - previous.start > 1 ? fit( usable.slice( start - 1, matched.end ) ) : null;
		if ( met?.kind === matched.model.kind ) {
			previous!.end--;
			runs.push( { model: met, start: start - 1, end: matched.end } );
		} else runs.push( { model: matched.model, start, end: matched.end } );
		start = matched.end;
	}

	// Adjacent runs that learned the same expression are one regime.
	const merged: Array< { model: ViewportFluidModel; start: number; end: number } > = [];
	for ( const run of runs ) {
		const previous = merged[ merged.length - 1 ];
		if ( previous && previous.model.css === run.model.css ) {
			previous.end = run.end;
			continue;
		}
		merged.push( { ...run } );
	}
	if ( merged.length < 2 && ! options.allowSignedAffine ) return null;

	const segments: FluidModelSegment[] = merged.map( ( run, index ) => ( {
		model: run.model,
		minWidth: index === 0 ? null : usable[ run.start ]!.viewport,
		maxWidth: null,
	} ) );
	for ( let index = 0; index < segments.length - 1; index++ ) {
		segments[ index ]!.maxWidth = segments[ index + 1 ]!.minWidth! - 1;
	}
	return { kind: 'segmented', segments };
}

/**
 * Express a segmented model as media-scoped stylesheet rules.
 *
 * An inline declaration cannot branch on viewport width, so the rules target
 * a stable attribute instead. The boundary sits on the first width where the
 * new regime was observed: stylesheets conventionally switch at the breakpoint
 * where the desktop rule begins, and every sampled width is governed by a rule
 * fitted to it.
 */
export function segmentedCss(
	selector: string,
	property: string,
	segments: readonly FluidModelSegment[]
): string {
	return segments
		.map( ( segment ) => {
			const conditions: string[] = [];
			if ( segment.minWidth !== null ) conditions.push( `(min-width:${ segment.minWidth }px)` );
			if ( segment.maxWidth !== null ) conditions.push( `(max-width:${ segment.maxWidth }px)` );
			// These rules stand in for the runtime's inline declaration, which
			// outranked every normal author rule. `!important` keeps that
			// precedence; without it a more specific author selector (a
			// `var()` fallback, say) silently wins at every width.
			// Runtime-written inline geometry has been removed, but author CSS may
			// still declare the same property with a more specific selector (often
			// one carrying a runtime variable). Give the measured rule enough
			// specificity to replace that stale fallback at every sampled regime.
			const declaration = `:is(#data-blocks-engine-capture-fluid-specificity, ${ selector }) { ${ property }: ${ segment.model.css } !important; }`;
			if ( conditions.length === 0 ) return declaration;
			return `@media ${ conditions.join( ' and ' ) } {\n${ declaration }\n}`;
		} )
		.join( '\n' );
}
