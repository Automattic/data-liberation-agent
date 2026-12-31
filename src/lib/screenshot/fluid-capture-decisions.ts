// src/lib/screenshot/fluid-capture-decisions.ts
//
// Node decisions for fluid learning. The in-page collectors in
// `fluid-capture-facts.ts` return plain facts; these pure functions turn them
// into per-width observations and final-state verdicts. No browser needed.
//
import { learnClipPath, parseClipPath } from './fluid-clip-path.js';
import {
	breakpointsFrom,
	endsInFalseCap,
	followSamples,
	learnFluidModel,
	learnOffsetModel,
	learnSegmentedFluidModel,
	learnWidestFluidModel,
	SCALE_RESIDUAL,
	segmentedCss,
	type FluidModel,
	type FluidModelSegment,
	type GeometrySample,
	type ViewportFluidModel,
} from './fluid-model.js';
import type { FluidTranslation } from './fluid-baseline-facts.js';
import { offsetSegments } from './fluid-runtime-sheets.js';
import type {
	FluidFinalGeometryFacts,
	FluidInlineFacts,
	FluidMeasurementFacts,
	FluidPositionFacts,
	FluidVerificationFacts,
	ViewportHeightFacts,
	ViewportHeightMark,
} from './fluid-capture-facts.js';

/** One tagged element's learnable values at one sampled width. */
export interface FluidMeasurement {
	id: string;
	values: Record< string, number | null >;
	/** Declared non-pixel custom-property values (`100%`, a calc()). */
	declared: Record< string, string >;
	/** The parent dimension a percentage of each property would resolve against. */
	containers: Record< string, number | null >;
	relative: boolean;
	transformOrigin: string;
	/** Rotation following the element's translation. */
	rotation?: string;
	redundantMinHeight: boolean;
	clip: string;
	clipWidth: number;
	clipHeight: number;
}

const TRANSFORM_OR_INSET = new Set( [ 'transform-scale', 'transform-x', 'transform-y', 'inset-top', 'inset-left' ] );

/**
 * Observation key for a runtime-written percentage font size, measured as its
 * computed size in tenths of a pixel. Text inside it is usually sized in `em`,
 * so a whole-pixel error here grows several times over in the text; the finer
 * unit keeps the fit's two-unit tolerance at 0.2px.
 */
export const PERCENT_FONT_SIZE = 'percent-font-size';
const PERCENT_FONT_SIZE_SCALE = 10;

/** Interpret one element's literal declarations as learnable values. */
export function fluidMeasurement( facts: FluidMeasurementFacts, properties: readonly string[] ): FluidMeasurement {
	const style = facts.literal;
	const values: Record< string, number | null > = {};
	const declared: Record< string, string > = {};
	const containers: Record< string, number | null > = {};
	const customProperties = [ ...style.matchAll( /(?:^|;)\s*(--[-a-zA-Z0-9_]+)\s*:\s*[^;]+/g ) ].map( match => match[ 1 ]! );
	const elementProperties = [ ...new Set( [ ...properties, ...customProperties ] ) ];
	const parent = facts.parent;
	for ( const property of elementProperties ) {
		if ( property === 'inset-top' || property === 'inset-left' ) {
			values[ property ] = facts.inset?.[ property === 'inset-top' ? 'top' : 'left' ] ?? null;
			containers[ property ] = null;
			continue;
		}
		if ( property === 'transform-scale' ) {
			// Fit in pixel-sized units so the existing two-pixel tolerance
			// means 0.2% scale error, not two whole scale factors.
			values[ property ] = facts.scale === null ? Number.NaN : facts.scale * 1000;
			continue;
		}
		if ( property === 'transform-x' || property === 'transform-y' ) {
			values[ property ] = facts.translation?.[ property === 'transform-x' ? 'x' : 'y' ] ?? null;
			continue;
		}
		// `font-size` is excluded: CSS resolves a font percentage against the
		// parent font size, not its width, and container-query units assume the
		// exported copy reflows the parent box the way the source did — which a
		// canvas/grid layout frozen into static flow does not. `padding-top` is
		// excluded as well: its percentage resolves against the containing
		// block's width, which the sweep does not observe on the vertical axis.
		containers[ property ] =
			parent &&
			! property.startsWith( '--' ) &&
			property !== 'font-size' &&
			property !== 'padding-top' &&
			property !== 'min-height' &&
			property !== 'transform-x'
				? property === 'width' || property === 'left'
					? parent.width
					: parent.height
				: null;
	}
	for ( const property of elementProperties ) {
		if ( TRANSFORM_OR_INSET.has( property ) ) continue;
		if ( property === 'left' && ( ! facts.relative || facts.inset ) ) {
			values[ property ] = null;
			continue;
		}
		const match = new RegExp( `(?:^|;)\\s*${ property }\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px` ).exec( style );
		values[ property ] = match ? Number( match[ 1 ] ) : null;
		if ( property.startsWith( '--' ) && ! match ) {
			// Keep the declared non-pixel value (`100%`, a calc()) so the
			// learner can carry that regime instead of discarding it.
			const raw = new RegExp( `(?:^|;)\\s*${ property }\\s*:\\s*([^;]+)` ).exec( style )?.[ 1 ]
				?.replace( /\s*!\s*important\s*$/i, '' ).trim();
			if ( raw ) declared[ property ] = raw;
		}
	}
	if ( properties.includes( 'font-size' ) && facts.percentFontSize !== null ) {
		values[ PERCENT_FONT_SIZE ] = facts.percentFontSize * PERCENT_FONT_SIZE_SCALE;
		containers[ PERCENT_FONT_SIZE ] = null;
	}
	return {
		id: facts.id, values, declared, containers, relative: facts.relative, transformOrigin: facts.transformOrigin,
		...( facts.translation?.rotation ? { rotation: facts.translation.rotation } : {} ),
		redundantMinHeight: facts.redundantMinHeight, clip: facts.clip, clipWidth: facts.clipWidth, clipHeight: facts.clipHeight,
	};
}

/** Observations accumulated across sampled widths, keyed `${id}:${property}`. */
export interface FluidObservationState {
	observations: Map< string, GeometrySample[] >;
	redundantMinHeight: Map< string, boolean >;
	clips: Map< string, { template: string; count: number; valid: boolean } >;
	nonRelative: Set< string >;
}

/**
 * Fold one width's measurements into the accumulated observations.
 *
 * `firstSample` is whether this is the first sampled width: a clip-path
 * template is only valid when it was present from the first sample on.
 */
export function foldFluidMeasurements( state: FluidObservationState, measured: readonly FluidMeasurement[], width: number, firstSample: boolean ): void {
	const { observations, redundantMinHeight, clips, nonRelative } = state;
	for ( const entry of measured ) {
		// A minimum is redundant only when it was redundant at every width.
		if ( ! redundantMinHeight.has( entry.id ) ) redundantMinHeight.set( entry.id, entry.redundantMinHeight );
		else if ( ! entry.redundantMinHeight ) redundantMinHeight.set( entry.id, false );
		if ( ! entry.relative ) nonRelative.add( entry.id );
		const shape = parseClipPath( entry.clip );
		if ( shape || clips.has( entry.id ) || /^(polygon|inset|rect)\(/.test( entry.clip ) ) {
			const clip = clips.get( entry.id ) ?? { template: shape?.template ?? '', count: shape?.values.length ?? 0, valid: shape !== null && firstSample };
			clip.valid &&= shape !== null && shape.template === clip.template;
			clips.set( entry.id, clip );
			for ( let index = 0; index < clip.count; index++ ) {
				const key = `${ entry.id }:clip-${ index }`;
				const list = observations.get( key ) ?? [];
				list.push( { viewport: width, value: shape?.values[ index ] ?? NaN,
					container: clip.template.startsWith( 'inset(' ) && clip.count === 1 ? null
						: shape?.vertical[ index ] ? entry.clipHeight : entry.clipWidth } );
				observations.set( key, list );
			}
		}
		for ( const property of Object.keys( entry.values ) ) {
			const value = entry.values[ property ];
			const key = `${ entry.id }:${ property }`;
			const list = observations.get( key ) ?? [];
			if ( value === null || value === undefined ) {
				if ( property.startsWith( '--' ) || property === 'min-height' ) {
					const cssValue = entry.declared?.[ property ];
					list.push( { viewport: width, value: Number.NaN, ...( cssValue ? { cssValue } : {} ) } );
					observations.set( key, list );
				}
				continue;
			}
			list.push( { viewport: width, value, container: entry.containers?.[ property ] ?? null,
				...( property === 'transform-scale' ? { transformOrigin: entry.transformOrigin } : {} ),
				...( property === 'transform-x' ? { rotation: entry.rotation ?? '' } : {} ),
			} );
			observations.set( key, list );
		}
	}
}

/** The fields of a learned declaration that final-state validation reads. */
export interface FluidLearnedOwner {
	id: string;
	property: string;
	css: string;
	/** Rotation a learned translation carries. */
	rotation?: string;
}

/** Owner ids whose capture-width state final validation must read. */
export function finalGeometryIds( learned: readonly FluidLearnedOwner[], learnRelativeOffsets: boolean ): string[] {
	return [ ...new Set( learned
		.filter( entry => entry.property === 'transform' || ( entry.property === 'left' && learnRelativeOffsets ) )
		.map( entry => entry.id ) ) ];
}

/**
 * Validate learned declarations against the final capture-width state.
 *
 * The resize back to the capture viewport can switch a transform to another
 * matrix, or a relative offset's owner to another position, after the sweep.
 * A rejected declaration is unmodelled. The origin belongs to the scale: a
 * rejected transform must not leave an otherwise-unlearned origin behind.
 */
export function retainFinalGeometry< Entry extends FluidLearnedOwner >(
	learned: readonly Entry[],
	facts: readonly FluidFinalGeometryFacts[],
	learnRelativeOffsets: boolean
): { kept: Entry[]; rejected: number } {
	const byId = new Map( facts.map( fact => [ fact.id, fact ] ) );
	let rejected = 0;
	const validated = learned.filter( entry => {
		const fact = byId.get( entry.id );
		if ( entry.property === 'left' && learnRelativeOffsets ) {
			if ( fact?.relative ) return true;
			rejected++;
			return false;
		}
		if ( entry.property !== 'transform' ) return true;
		if ( entry.css.startsWith( 'scale(' ) ? fact?.scaled : fact?.translated && fact.rotation === entry.rotation ) return true;
		rejected++;
		return false;
	} );
	const kept = validated.filter( entry => entry.property !== 'transform-origin' ||
		validated.some( candidate => candidate.id === entry.id && candidate.property === 'transform' ) );
	return { kept, rejected };
}


/** Keys segmented stylesheet rules to their element; survives serialization. */
export const SEGMENT_ATTRIBUTE = 'data-blocks-engine-capture-fluid-segment';
/** How far a container percentage may miss the size it replaced at the capture width. */
export const CONTAINER_VERIFY_TOLERANCE_PX = 2;

/**
 * Whether a series ever held pixels. A non-pixel custom property (a colour, a
 * font stack, `auto`) is observed only because it shares an inline style with
 * a pixel one; it carries no geometry, so nothing could be learned from it.
 */
function holdsPixels( series: readonly GeometrySample[] ): boolean {
	return series.some( sample => Number.isFinite( sample.value ) );
}

/**
 * Whether every observed series, outside perpetually animated elements and
 * series that never held pixels, holds one finite value at each of `samples`
 * widths: nothing the sweep could learn varies with width.
 */
export function constantAcross( observations: ReadonlyMap< string, readonly GeometrySample[] >, samples: number, perpetual: ReadonlySet< string > ): boolean {
	for ( const [ key, series ] of observations ) {
		if ( perpetual.has( key.slice( 0, key.indexOf( ':' ) ) ) || ! holdsPixels( series ) ) continue;
		if ( series.length !== samples ) return false;
		const first = series[ 0 ]!.value;
		if ( ! Number.isFinite( first ) || series.some( sample => sample.value !== first ) ) return false;
	}
	return true;
}

/**
 * Whether the step from `at` to the next sample continues the curve beside it:
 * the line through a neighbouring step meets this one's far end to within a
 * quarter of its movement. A layout switch between the two samples does not.
 */
function continuesCurve( samples: readonly GeometrySample[], at: number ): boolean {
	const from = samples[ at ]!, to = samples[ at + 1 ]!;
	const slope = ( a: GeometrySample, b: GeometrySample ) => ( b.value - a.value ) / ( b.viewport - a.viewport );
	const allowed = Math.max( 2, Math.abs( to.value - from.value ) / 4 );
	const neighbours = [ [ samples[ at - 1 ], from ], [ to, samples[ at + 2 ] ] ] as const;
	return neighbours.some( ( [ a, b ] ) => a && b && Math.abs( slope( a, b ) - slope( from, to ) ) * ( to.viewport - from.viewport ) <= allowed );
}

/** The line through two samples, as an offset. */
function offsetBetween( from: GeometrySample, to: GeometrySample ): string {
	const slope = ( to.value - from.value ) / ( to.viewport - from.viewport );
	return `calc(${ Number( ( slope * 100 ).toFixed( 4 ) ) }vw + ${ Number( ( from.value - slope * from.viewport ).toFixed( 4 ) ) }px)`;
}

/** Fit paired translations only inside shared regimes, never across a wrap. */
export function translationSegments( x: GeometrySample[], y: GeometrySample[], cuts: number[], rotation?: string ): FluidModelSegment[] {
	const suffix = rotation ? ` ${ rotation }` : '';
	const result: FluidModelSegment[] = [];
	const paired = ( horizontals: GeometrySample[] ) => horizontals.flatMap( horizontal => {
		const vertical = y.find( entry => entry.viewport === horizontal.viewport );
		return vertical ? [ { horizontal, vertical } ] : [];
	} );
	const observed = paired( x );
	const bounds = [ null, ...cuts, null ];
	for ( let index = 0; index < bounds.length - 1; index++ ) {
		const minWidth = bounds[ index ]!;
		const maxWidth = bounds[ index + 1 ] === null ? null : bounds[ index + 1 ]! - 1;
		const inside = ( sample: GeometrySample ) => ( minWidth === null || sample.viewport >= minWidth ) && ( maxWidth === null || sample.viewport <= maxWidth );
		const xs = x.filter( inside ), ys = y.filter( inside );
		if ( ! xs.length || ! ys.length ) continue;
		const fit = ( samples: GeometrySample[] ) => learnFluidModel( samples.map( ( { viewport, value } ) => ( { viewport, value } ) ) );
		const xm = fit( xs ), ym = fit( ys );
		const pairs = paired( xs );
		const first = observed.findIndex( pair => pair.horizontal === pairs[ 0 ]?.horizontal );
		const horizontals = observed.map( pair => pair.horizontal ), verticals = observed.map( pair => pair.vertical );
		const falseCap = ( xModel: FluidModel, yModel: FluidModel, end: number ) =>
			endsInFalseCap( xModel, horizontals, first + end, learnOffsetModel ) || endsInFalseCap( yModel, verticals, first + end, learnOffsetModel );
		if ( xm.kind !== 'breakpoint' && ym.kind !== 'breakpoint' && ! falseCap( xm, ym, pairs.length ) ) {
			result.push( { minWidth, maxWidth, model: { kind: 'constant', value: 0, css: `translate(${ followSamples( xm, xs ).css }, ${ followSamples( ym, ys ).css })${ suffix }` } } );
			continue;
		}
		// No single fit: follow each stretch whose samples share a line, and hold
		// the other bands' own measured pair, not desktop inline geometry. Even a
		// single observation must have a complete declaration.
		const fitRun = ( from: number, to: number ) => {
			const run = pairs.slice( from, to );
			const [ xRun, yRun ] = [ run.map( pair => pair.horizontal ), run.map( pair => pair.vertical ) ];
			const xModel = learnOffsetModel( xRun );
			const yModel = xModel && learnOffsetModel( yRun );
			if ( ! xModel || ! yModel ) return null;
			return {
				kinds: `${ xModel.kind } ${ yModel.kind }`, falseCap: falseCap( xModel, yModel, to ),
				css: `translate(${ followSamples( xModel, xRun ).css }, ${ followSamples( yModel, yRun ).css })${ suffix }`,
			};
		};
		for ( let start = 0, end = 0, fitted = false; start < pairs.length; start = end ) {
			let run: ReturnType< typeof fitRun > = null;
			// The slope below a false cap was observed, even by two samples alone.
			let sloped = false;
			for ( end = pairs.length; end > start + 1; end-- ) {
				run = fitRun( start, end );
				if ( ! run ) continue;
				if ( ! run.falseCap ) break;
				sloped = true;
				run = null;
			}
			// Two fitted runs meet at the last sample they share.
			const met = run && fitted ? fitRun( start - 1, end ) : null;
			fitted = run !== null;
			if ( met && met.kinds === run!.kinds ) {
				run = met;
				start--;
				result.at( -1 )!.maxWidth = pairs[ start ]!.horizontal.viewport - 1;
			}
			let css = run?.css;
			const { horizontal, vertical } = pairs[ start ]!;
			// A curve has no line of its own at a lone sample; the next one shows
			// where it goes, also past a cut a sibling's wrap put there.
			const at = observed.findIndex( pair => pair.horizontal === horizontal );
			const next = css === undefined ? observed[ at + 1 ] : undefined;
			if ( next && ( sloped || [ 'horizontal' as const, 'vertical' as const ].every( axis => continuesCurve( observed.map( pair => pair[ axis ] ), at ) ) ) )
				css = `translate(${ offsetBetween( horizontal, next.horizontal ) }, ${ offsetBetween( vertical, next.vertical ) })${ suffix }`;
			result.push( {
				minWidth: start === 0 ? minWidth : horizontal.viewport,
				maxWidth: end === pairs.length ? maxWidth : pairs[ end ]!.horizontal.viewport - 1,
				model: { kind: 'constant', value: 0, css: css ?? `translate(${ horizontal.value }px, ${ vertical.value }px)${ suffix }` },
			} );
		}
	}
	return result;
}

/**
 * Bounded rules for a custom property that no single relationship describes:
 * one that switches between pixel runs and declared non-pixel values (`100%`)
 * with width, or whose pixels are stepped or non-monotone.
 *
 * Each contiguous run of the width-sorted series is one regime, governing from
 * its first sampled width up to the width before the next regime begins (the
 * outermost regimes extend indefinitely). A pixel run is fitted alone, by one
 * model only when that model reproduces every sample in the run, and piecewise
 * otherwise; a non-pixel run carries its declared literal when every sample
 * agrees on it, and is otherwise left unmodelled.
 */
export function customPropertyRegimes( samples: readonly GeometrySample[] ): { segments: FluidModelSegment[]; unmodelled: number } {
	const regimes: GeometrySample[][] = [];
	for ( const sample of [ ...samples ].sort( ( a, b ) => a.viewport - b.viewport ) ) {
		const current = regimes.at( -1 );
		if ( current && Number.isFinite( current[ 0 ]!.value ) === Number.isFinite( sample.value ) ) current.push( sample );
		else regimes.push( [ sample ] );
	}
	const segments: FluidModelSegment[] = [];
	let unmodelled = 0;
	const constantPx = ( value: number ): ViewportFluidModel => {
		const rounded = Math.round( value * 10_000 ) / 10_000;
		return { kind: 'constant', css: `${ rounded }px`, value: rounded };
	};
	regimes.forEach( ( run, index ) => {
		const minWidth = index === 0 ? null : run[ 0 ]!.viewport;
		const maxWidth = index === regimes.length - 1 ? null : regimes[ index + 1 ]![ 0 ]!.viewport - 1;
		const clip = ( segment: FluidModelSegment ): FluidModelSegment => ( {
			model: segment.model,
			minWidth: segment.minWidth === null ? minWidth : minWidth === null ? segment.minWidth : Math.max( segment.minWidth, minWidth ),
			maxWidth: segment.maxWidth === null ? maxWidth : maxWidth === null ? segment.maxWidth : Math.min( segment.maxWidth, maxWidth ),
		} );
		if ( ! Number.isFinite( run[ 0 ]!.value ) ) {
			const literal = run[ 0 ]!.cssValue;
			if ( literal && run.every( sample => sample.cssValue === literal ) ) {
				segments.push( { model: { kind: 'constant', css: literal, value: Number.NaN }, minWidth, maxWidth } );
			} else unmodelled++;
			return;
		}
		const model = learnFluidModel( run.map( ( { viewport, value } ) => ( { viewport, value } ) ) );
		if ( model.kind !== 'breakpoint' ) {
			segments.push( { model: followSamples( model, run ), minWidth, maxWidth } );
			return;
		}
		const segmented = learnSegmentedFluidModel( run, { holdUnfitted: true, holdNarrowForBoundedAffine: true } );
		if ( segmented === null ) {
			// Too few observations for a relationship: hold each one from its width.
			const sub = run.map( ( sample, at ) => ( {
				model: constantPx( sample.value ),
				minWidth: at === 0 ? null : sample.viewport,
				maxWidth: at === run.length - 1 ? null : run[ at + 1 ]!.viewport - 1,
			} ) );
			segments.push( ...sub.map( clip ) );
			return;
		}
		segments.push( ...segmented.segments.map( clip ).filter( segment =>
			segment.minWidth === null || segment.maxWidth === null || segment.minWidth <= segment.maxWidth ) );
	} );
	return { segments, unmodelled };
}

/**
 * Regimes of a width that is a share of its parent on one stretch of widths,
 * for one no single relationship describes at every width.
 *
 * The percentage observed at the widest sample governs only the run of samples
 * it reproduces, so the width keeps following its parent between them; the
 * narrower samples follow the viewport regimes they were observed in. Null when
 * the run is too short, or its parent too constant, to show a percentage.
 */
export function containerRegimes( samples: readonly GeometrySample[] ): { percentage: string; segments: FluidModelSegment[] } | null {
	const ordered = [ ...samples ].sort( ( a, b ) => a.viewport - b.viewport );
	const widest = ordered.at( -1 );
	if ( ! widest?.container ) return null;
	const ratio = widest.value / widest.container;
	let start = ordered.length;
	while ( start > 0 && Math.abs( ratio * ( ordered[ start - 1 ]!.container ?? Number.NaN ) - ordered[ start - 1 ]!.value ) <= CONTAINER_VERIFY_TOLERANCE_PX ) start--;
	const model = learnFluidModel( ordered.slice( start ) );
	if ( start === 0 || model.kind !== 'container' ) return null;
	const minWidth = ordered[ start ]!.viewport;
	const narrower = customPropertyRegimes( ordered.slice( 0, start ).map( ( { viewport, value } ) => ( { viewport, value } ) ) ).segments;
	return { percentage: model.css, segments: [
		...narrower.map( segment => ( { ...segment, maxWidth: segment.maxWidth ?? minWidth - 1 } ) ),
		{ model, minWidth, maxWidth: null },
	] };
}

/** Ids whose position is not `relative`: their relative offsets are never learned. */
export function nonRelativeIds( positions: readonly FluidPositionFacts[] ): string[] {
	return positions.filter( fact => fact.position !== 'relative' ).map( fact => fact.id );
}

/** Ids positioned out of flow, whose varying dimensions hold sampled regimes. */
export function positionedIds( positions: readonly FluidPositionFacts[] ): string[] {
	return positions.filter( fact => [ 'absolute', 'fixed' ].includes( fact.position ) ).map( fact => fact.id );
}

/**
 * Regime boundaries shared by sibling translations.
 *
 * A wrap observed on one item also bounds the fits of items whose X alone
 * looks linear there, so every sibling receives the group's cuts. A boundary
 * inside a stretch one model explains is only a held sample, not a wrap.
 */
export function translationCuts( groups: readonly string[][], observations: ReadonlyMap< string, GeometrySample[] > ): Map< string, number[] > {
	const result = new Map< string, number[] >();
	for ( const ids of groups ) {
		const cuts = new Set< number >();
		for ( const id of ids ) for ( const axis of [ 'x', 'y' ] ) {
			const samples = observations.get( `${ id }:transform-${ axis }` ) ?? [];
			if ( learnFluidModel( samples ).kind !== 'breakpoint' ) continue;
			const segmented = learnSegmentedFluidModel( samples, { holdUnfitted: true, holdNarrowForBoundedAffine: true } );
			const ordered = [ ...samples ].sort( ( a, b ) => a.viewport - b.viewport );
			const straight = ordered.flatMap( ( first, index ) => {
				const window = ordered.slice( index, index + 3 );
				return learnOffsetModel( window ) ? [ [ first.viewport, window[ 2 ]!.viewport ] as const ] : [];
			} );
			for ( const { minWidth } of segmented?.segments ?? [] ) {
				if ( minWidth !== null && ! straight.some( ( [ from, to ] ) => minWidth > from && minWidth <= to ) ) cuts.add( minWidth );
			}
		}
		for ( const id of ids ) result.set( id, [ ...cuts ].sort( ( a, b ) => a - b ) );
	}
	return result;
}

/**
 * Owners whose capture-width translation learning must read: every observed
 * horizontal translation outside script-moved transforms.
 */
export function translationReadIds( observations: ReadonlyMap< string, unknown >, movingTransforms: ReadonlySet< string > ): string[] {
	const ids = new Set< string >();
	for ( const key of observations.keys() ) {
		const [ id, property ] = key.split( ':' ) as [ string, string ];
		if ( property === 'transform-x' && ! movingTransforms.has( id ) ) ids.add( id );
	}
	return [ ...ids ];
}

/** One learned declaration, before capture-width verification. */
export interface FluidLearnedDeclaration {
	id: string;
	property: string;
	css: string;
	/** Rotation a learned translation carries. */
	rotation?: string;
	fallbackCss: string | null;
	/** The declaration is a percentage of the parent, which must be verified. */
	containerRelative: boolean;
	/** Media-scoped rules replace the inline declaration entirely. */
	segmentedCss: string | null;
	/** Media-scoped rules from the sampled sizes, for a percentage that fails verification. */
	sampledCss: string | null;
	/** Whole-range model kind, used when capture-width validation rejects it. */
	kind?: FluidModel['kind'];
	/**
	 * Rules that keep a percentage on the only widths it describes. They replace
	 * `segmentedCss` when the percentage reproduces the capture width.
	 */
	regime?: { percentage: string; css: string };
}

/** Everything the sweep observed that declaration learning reads. */
export interface FluidLearningInput {
	/** Width-sorted observations keyed `${id}:${property}`. */
	observations: ReadonlyMap< string, GeometrySample[] >;
	clips: ReadonlyMap< string, { template: string; count: number; valid: boolean } >;
	nonRelative: ReadonlySet< string >;
	positioned: ReadonlySet< string >;
	movingTransforms: ReadonlySet< string >;
	/** Perpetually animated elements; their clips are never learned. */
	perpetual: ReadonlySet< string >;
	/** Sibling translation regime boundaries (see translationCuts). */
	translationCuts: ReadonlyMap< string, number[] >;
	/** Capture-width translation per id from translationReadIds; null when gone or no longer a translation. */
	translations: ReadonlyMap< string, FluidTranslation | null >;
}

export interface FluidLearningDecision {
	learned: FluidLearnedDeclaration[];
	byKind: Record< string, number >;
	breakpoints: Set< number >;
	canvasFloor: number | null;
	unmodelled: number;
}

/**
 * Fit a model per element and property and choose the declaration that
 * carries it: an inline relationship, media-scoped segments, or nothing (a
 * frozen value is the honest outcome when no formula fits).
 */
export function learnFluidDeclarations( input: FluidLearningInput ): FluidLearningDecision {
	const { observations, clips, nonRelative, positioned, movingTransforms, perpetual, translations } = input;
	const translationCuts = input.translationCuts;
	const learned: FluidLearnedDeclaration[] = [];
	const byKind: Record< string, number > = {};
	const breakpoints = new Set< number >();
	let canvasFloor: number | null = null;
	let unmodelled = 0;

	for ( const [ key, samples ] of observations ) {
		// Not a geometry series, so neither learned nor unmodelled.
		if ( ! holdsPixels( samples ) || key.includes( ':clip-' ) ) continue;
		const [ id, property ] = key.split( ':' ) as [ string, string ];
		// Any non-relative sample invalidates the entire offset relationship.
		// Fitting the remaining relative samples would erase authored positioning.
		if ( property === 'left' && nonRelative.has( id ) ) continue;
		if ( property.startsWith( 'transform-' ) && movingTransforms.has( id ) ) continue;
		if ( property === 'transform-scale' ) {
			// Never fit a partial series through rotation, skew, translation or absence.
			if ( samples.some( sample => ! Number.isFinite( sample.value ) ) ) continue;
			const model = learnFluidModel( samples );
			if ( model.kind === 'constant' ) continue;
			// Scale has no percentage length basis: fit container-dependent series
			// against the viewport and carry each fitted regime as a media rule.
			// Hold unfitted observations rather than rejecting fitted desktop runs
			// because the same document has a nonlinear narrow-screen regime.
			const segmented = model.kind === 'breakpoint' || model.kind === 'container'
				? learnSegmentedFluidModel( samples.map( ( { viewport, value } ) => ( { viewport, value } ) ), { holdUnfitted: true, holdNarrowForBoundedAffine: true, residual: SCALE_RESIDUAL } )
				: null;
			if ( ( model.kind === 'breakpoint' || model.kind === 'container' ) && segmented === null ) { unmodelled++; continue; }
			// Only actual non-identity observations own the origin; the reference
			// may have neither transform nor origin. Never invent an origin model.
			const origins = new Set( samples.filter( sample => sample.value !== 1000 && sample.transformOrigin !== undefined )
				.map( sample => sample.transformOrigin! ) );
			if ( origins.size !== 1 ) { unmodelled++; continue; }
			const kind = segmented ? 'segmented' : model.kind;
			byKind[ kind ] = ( byKind[ kind ] ?? 0 ) + 1;
			for ( const segment of segmented?.segments ?? [] ) {
				if ( segment.minWidth !== null ) breakpoints.add( segment.minWidth );
			}
			learned.push( {
				// Keep the scale owner identifiable during final-state validation;
				// segmented rules, not this inline placeholder, own its value.
				id, property: 'transform', css: model.kind === 'breakpoint' || model.kind === 'container' ? 'scale(1)' : `scale(calc(${ followSamples( model, samples, SCALE_RESIDUAL ).css } / 1000px))`,
				fallbackCss: null, containerRelative: false, sampledCss: null,
				segmentedCss: segmented ? segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, 'transform', segmented.segments.map( segment => ( {
					...segment, model: { ...segment.model, css: `scale(calc(${ segment.model.css } / 1000px))` },
				} ) ) ) : null,
			}, {
				id, property: 'transform-origin', css: [ ...origins ][ 0 ]!,
				fallbackCss: null, containerRelative: false, sampledCss: null, segmentedCss: null,
			} );
			continue;
		}
		if ( property === PERCENT_FONT_SIZE ) {
			// A width where the element held no percentage leaves no basis.
			if ( samples.some( sample => ! Number.isFinite( sample.value ) ) ) { unmodelled++; continue; }
			const model = learnFluidModel( samples );
			if ( model.kind === 'constant' ) continue;
			// A font percentage resolves against the parent font, not a box:
			// fit the viewport and carry each regime as a media rule.
			const segmented = model.kind === 'breakpoint' || model.kind === 'container'
				? learnSegmentedFluidModel( samples.map( ( { viewport, value } ) => ( { viewport, value } ) ), { holdUnfitted: true, holdNarrowForBoundedAffine: true } )
				: null;
			if ( ( model.kind === 'breakpoint' || model.kind === 'container' ) && segmented === null ) { unmodelled++; continue; }
			const kind = segmented ? 'segmented' : model.kind;
			byKind[ kind ] = ( byKind[ kind ] ?? 0 ) + 1;
			for ( const segment of segmented?.segments ?? [] ) {
				if ( segment.minWidth !== null ) breakpoints.add( segment.minWidth );
			}
			const pixels = ( css: string ) => `calc(${ css } / ${ PERCENT_FONT_SIZE_SCALE })`;
			learned.push( {
				id, property: 'font-size', css: segmented || model.kind === 'breakpoint' ? '' : pixels( model.css ),
				fallbackCss: null, containerRelative: false, sampledCss: null,
				segmentedCss: segmented ? segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, 'font-size', segmented.segments.map( segment => ( {
					...segment, model: { ...segment.model, css: pixels( segment.model.css ) },
				} ) ) ) : null,
			} );
			continue;
		}
		if ( property === 'transform-y' ) continue; // Both axes have one transform owner.
		const transformX = property === 'transform-x';
		// Identity scale samples also parse as translations. A partial translation
		// fit must not overwrite the scale owner's rules in those wider regimes.
		const scales = observations.get( `${ id }:transform-scale` );
		if ( transformX && scales?.some( sample => Number.isFinite( sample.value ) && sample.value !== 1000 ) ) continue;
		// Preserve fitted dimension regimes even when an isolated observation
		// fits no run: holding that observation locally is better than freezing
		// the capture width everywhere. Heights also follow this path in normal
		// flow: content wrapping need not fit a formula, and freezing the desktop
		// height can clip taller content at narrower widths. Constant dimensions
		// keep their existing path.
		const varyingDimension = ( property === 'width' || property === 'height' ) &&
			( property === 'height' || positioned.has( id ) || scales?.some( sample => Number.isFinite( sample.value ) && sample.value !== 1000 ) ) &&
			! constantAcross( new Map( [ [ key, samples ] ] ), samples.length, new Set() );
		const insetAxis = property === 'inset-top' || property === 'inset-left';
		const customProperty = property.startsWith( '--' );
		// A constant minimum already survives serialization without learned CSS.
		if ( property === 'min-height' && constantAcross( new Map( [ [ key, samples ] ] ), samples.length, new Set() ) ) continue;
		// A runtime can switch a custom property between pixels and a declared
		// non-pixel value (`100%`) with width. Each contiguous regime gets its
		// own bounded rule so no fit leaks into a width range it never observed.
		// Pixels no single relationship reproduces (a measured header that wraps
		// at some widths) are regimes too: the widest-segment fit below describes
		// only its own segment, never the narrower samples it was not fitted to.
		if ( customProperty && ( samples.some( sample => ! Number.isFinite( sample.value ) ) ||
			( samples.length >= 3 && learnFluidModel( samples ).kind === 'breakpoint' ) ) ) {
			const regimes = customPropertyRegimes( samples );
			unmodelled += regimes.unmodelled;
			if ( regimes.segments.length === 0 ) continue;
			byKind.segmented = ( byKind.segmented ?? 0 ) + 1;
			for ( const segment of regimes.segments ) if ( segment.minWidth !== null ) breakpoints.add( segment.minWidth );
			learned.push( {
				id,
				property,
				css: '',
				fallbackCss: null,
				containerRelative: false,
				sampledCss: null,
				segmentedCss: segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, property, regimes.segments ),
			} );
			continue;
		}
		const modelSamples = samples;
		const wholeRangeModel = learnFluidModel( modelSamples );
		const model: FluidModel = learnWidestFluidModel( modelSamples );
		byKind[ model.kind ] = ( byKind[ model.kind ] ?? 0 ) + 1;
		if ( wholeRangeModel.kind === 'breakpoint' ) {
			for ( const width of breakpointsFrom( wholeRangeModel.samples ) ) breakpoints.add( width );
		}
		// Absolute insets share one offset owner with runtime-written sheet offsets.
		if ( insetAxis ) {
			const segments = offsetSegments( modelSamples, modelSamples.some( sample => sample.value < 0 ) );
			if ( segments === null ) continue;
			learned.push( {
				id,
				property: property === 'inset-top' ? 'top' : 'left',
				css: '',
				fallbackCss: null,
				containerRelative: false,
				sampledCss: null,
				segmentedCss: segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, property === 'inset-top' ? 'top' : 'left', segments ),
			} );
			continue;
		}
		// A single relationship may fit no single stretch of the sampled range
		// yet still be recoverable piecewise: sources routinely obey one rule
		// above their mobile breakpoint and another below it. Where every
		// segment fits a viewport-expressible model, ship media-scoped rules
		// instead of freezing.
		const segmented =
			( wholeRangeModel.kind === 'breakpoint' || ( property === 'min-height' && samples.some( sample => ! Number.isFinite( sample.value ) ) ) )
				? learnSegmentedFluidModel( property === 'left'
					? modelSamples.map( ( { viewport, value } ) => ( { viewport, value } ) ) : modelSamples,
					{ holdUnfitted: transformX || varyingDimension || property === 'min-height', holdNarrowForBoundedAffine: true, preserveAbsence: property === 'min-height' } )
				: null;
		// Only a whole-range fit reaches here; anything else took the regimes above.
		if ( customProperty && model.kind !== 'breakpoint' ) {
			learned.push( {
				id,
				property,
				css: model.kind === 'constant' ? model.css : '',
				fallbackCss: null,
				containerRelative: false,
				sampledCss: null,
				segmentedCss:
					model.kind === 'constant'
						? null
						: segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, property, [
								{
									model: followSamples( model, modelSamples ),
									minWidth: modelSamples[ 0 ]!.viewport,
									maxWidth: null,
								},
							] ),
			} );
			continue;
		}
		if ( transformX ) {
			const vertical = observations.get( `${ id }:transform-y` ) ?? [];
			if ( wholeRangeModel.kind === 'constant' && learnFluidModel( vertical ).kind === 'constant' && ! translationCuts.get( id )?.length ) continue;
			// Source resize handlers can remove measured nodes; absence is final,
			// not a reason to auto-wait for the old identity to reappear.
			const current = translations.get( id ) ?? null;
			const rotation = current?.rotation;
			if ( current === null || samples.some( sample => sample.rotation !== undefined && sample.rotation !== ( rotation ?? '' ) ) ) {
				// The runtime may have switched this transform after the sweep; do not
				// replace a newly rotated, scaled, or skewed matrix. A rotation that
				// varies with width has no single value to carry either.
				unmodelled++;
				continue;
			}
			const transformSegments = translationSegments( samples, vertical, translationCuts.get( id ) ?? [], rotation );
			learned.push( {
				id,
				...( rotation ? { rotation } : {} ),
				property: 'transform',
				css: '',
				fallbackCss: null,
				containerRelative: false,
				sampledCss: null,
				segmentedCss: segmentedCss(
					`[${ SEGMENT_ATTRIBUTE }="${ id }"]`,
					'transform',
					transformSegments
				),
			} );
			continue;
		}
		if ( segmented !== null ) {
			byKind[ model.kind ] = Math.max( 0, ( byKind[ model.kind ] ?? 0 ) - 1 );
			byKind.segmented = ( byKind.segmented ?? 0 ) + 1;
			for ( const segment of segmented.segments ) {
				if ( segment.minWidth !== null ) breakpoints.add( segment.minWidth );
			}
			learned.push( {
				id,
				property,
				css: '',
				fallbackCss: null,
				containerRelative: false,
				sampledCss: null,
				segmentedCss: segmentedCss(
					`[${ SEGMENT_ATTRIBUTE }="${ id }"]`,
					property,
					segmented.segments
				),
			} );
			continue;
		}
		// The widest stretch's fit says nothing about the samples it was not fitted
		// to. A width that fills its parent there but not below follows its own
		// samples instead, like a height or a positioned width does.
		const held = property === 'width' && wholeRangeModel.kind === 'breakpoint'
			? learnSegmentedFluidModel( samples.map( ( { viewport, value } ) => ( { viewport, value } ) ), { holdUnfitted: true, holdNarrowForBoundedAffine: true } )
			: null;
		if ( held !== null ) {
			byKind[ model.kind ] = Math.max( 0, ( byKind[ model.kind ] ?? 0 ) - 1 );
			byKind.segmented = ( byKind.segmented ?? 0 ) + 1;
			for ( const segment of held.segments ) if ( segment.minWidth !== null ) breakpoints.add( segment.minWidth );
			const selector = `[${ SEGMENT_ATTRIBUTE }="${ id }"]`;
			const regimes = containerRegimes( samples );
			learned.push( {
				id, property, css: '', fallbackCss: null, containerRelative: false, sampledCss: null,
				segmentedCss: segmentedCss( selector, property, held.segments ),
				...( regimes ? { regime: { percentage: regimes.percentage, css: segmentedCss( selector, property, regimes.segments ) } } : {} ),
			} );
			continue;
		}
		if ( model.kind === 'breakpoint' || ( property === 'min-height' && samples.some( sample => ! Number.isFinite( sample.value ) ) ) ) {
			// Leaving the frozen value is the honest outcome: a wrong formula
			// would be worse than an admittedly fixed one.
			unmodelled++;
			continue;
		}
		if ( model.kind === 'floored' && property === 'width' ) {
			canvasFloor = Math.max( canvasFloor ?? 0, model.floor );
		}
		// A percentage only resolves against a parent that has a definite size on
		// that axis. Carry the viewport fit so a container model that collapses
		// can fall back to the previous behaviour instead of to nothing.
		let fallbackCss: string | null = null;
		let sampledCss: string | null = null;
		if ( model.kind === 'container' ) {
			const viewportSamples = samples.map( ( sample ) => ( { viewport: sample.viewport, value: sample.value } ) );
			// A height fallback is applied eagerly to keep runtime-owned parents
			// definite, and a width fallback is verified at the capture width only.
			// Either must fit every width, not just the widest regime: otherwise it
			// replaces a correct container fit with desktop-only vw.
			const viewportOnly = property === 'height' || property === 'width'
				? learnFluidModel( viewportSamples )
				: learnWidestFluidModel( viewportSamples );
			const varying = Math.max( ...viewportSamples.map( ( sample ) => sample.value ) ) -
				Math.min( ...viewportSamples.map( ( sample ) => sample.value ) ) > CONTAINER_VERIFY_TOLERANCE_PX;
			// A shrink-to-fit intermediate can make 100% collapse. The widest
			// shortcut may fit only its narrow constant regime, even though the
			// source grew across the rest of the sweep. Try the complete bounded
			// viewport relationship before accepting that frozen constant.
			const sampled = viewportOnly.kind === 'breakpoint' || ( viewportOnly.kind === 'constant' && varying )
				? learnSegmentedFluidModel( viewportSamples, { holdUnfitted: true } )
				: null;
			if ( sampled !== null ) {
				sampledCss = segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, property, sampled.segments );
			} else if ( viewportOnly.kind !== 'breakpoint' ) {
				fallbackCss = viewportOnly.kind === 'constant' ? viewportOnly.css : followSamples( viewportOnly, viewportSamples ).css;
			}
		}
		// A captured runtime can give a parent a definite height that disappears
		// when its scripts are removed. A viewport fit keeps a learned height
		// definite in the static document instead of collapsing to 0px.
		// A constant is left to the frozen value it repeats.
		const own = model.kind === 'constant' ? model.css : followSamples( model, samples ).css;
		const css = property === 'height' && fallbackCss !== null ? fallbackCss : own;
		learned.push( {
			id,
			property,
			css,
			fallbackCss,
			containerRelative: model.kind === 'container' && css === own,
			segmentedCss: null,
			sampledCss,
			kind: model.kind,
		} );
	}

	for ( const [ id, clip ] of clips ) {
		if ( perpetual.has( id ) ) { unmodelled++; continue; }
		const series = Array.from( { length: clip.count }, ( _, index ) => observations.get( `${ id }:clip-${ index }` ) ?? [] );
		const shape = clip.valid ? learnClipPath( clip.template, series, `[${ SEGMENT_ATTRIBUTE }="${ id }"]`, `capture-clip-${ id }` ) : null;
		if ( ! shape ) { unmodelled++; continue; }
		for ( const kind of shape.kinds ) byKind[ kind ] = ( byKind[ kind ] ?? 0 ) + 1;
		learned.push( { id, property: 'clip-path', css: shape.css, fallbackCss: null, containerRelative: false,
			sampledCss: null, segmentedCss: shape.rules ? `${ shape.rules }\n[${ SEGMENT_ATTRIBUTE }="${ id }"] { clip-path: ${ shape.css }; }` : null } );
	}
	return { learned, byKind, breakpoints, canvasFloor, unmodelled };
}

/**
 * Adopt what capture-width verification kept: the inline value each entry now
 * carries, the sampled-size rules that replaced a collapsing percentage, and
 * the regimes whose percentage holds at the capture width.
 */
export function adoptVerifiedDeclarations( learned: FluidLearnedDeclaration[], facts: FluidVerificationFacts ): void {
	for ( const [ index, css ] of facts.appliedCss.entries() ) learned[ index ]!.css = css;
	for ( const index of facts.sampled ) learned[ index ]!.segmentedCss = learned[ index ]!.sampledCss;
	for ( const index of facts.regimes ) learned[ index ]!.segmentedCss = learned[ index ]!.regime!.css;
}

/** Media-scoped rules the capture-owned stylesheet carries, in learned order. */
export function learnedSegmentedRules( learned: readonly FluidLearnedDeclaration[] ): string[] {
	return learned.map( entry => entry.segmentedCss ).filter( ( css ): css is string => css !== null );
}

/**
 * Authority entries the baseline enforces after learning. A redundant minimum
 * is held removed like a segmented declaration with no rule: the source
 * rewrites it on every resize, including the last one.
 */
export function activationEntries(
	learned: readonly FluidLearnedDeclaration[],
	redundantMinHeight: ReadonlyMap< string, boolean >
): Array< { id: string; property: string; css: string; segmented: boolean } > {
	return [
		...learned.map( entry => ( { id: entry.id, property: entry.property, css: entry.css, segmented: entry.segmentedCss !== null } ) ),
		...[ ...redundantMinHeight ].filter( ( [ , redundant ] ) => redundant ).map( ( [ id ] ) => ( { id, property: 'min-height', css: '', segmented: true } ) ),
	];
}

/**
 * Move verified outcomes between model kinds: a reverted container fit is
 * proportional, a frozen one is no longer learned, sampled rules are segmented.
 */
export function foldVerifiedKinds( byKind: Record< string, number >, learned: readonly FluidLearnedDeclaration[], facts: FluidVerificationFacts ): void {
	const { reverted, frozen, frozenWidths, sampled } = facts;
	if ( reverted > 0 ) {
		byKind.container = Math.max( 0, ( byKind.container ?? 0 ) - reverted );
		byKind.proportional = ( byKind.proportional ?? 0 ) + reverted;
	}
	if ( frozen > 0 ) byKind.container = Math.max( 0, ( byKind.container ?? 0 ) - frozen );
	for ( const index of frozenWidths ) {
		const kind = learned[ index ]!.kind!;
		byKind[ kind ] = Math.max( 0, ( byKind[ kind ] ?? 0 ) - 1 );
	}
	if ( sampled.length > 0 ) {
		byKind.container = Math.max( 0, ( byKind.container ?? 0 ) - sampled.length );
		byKind.segmented = ( byKind.segmented ?? 0 ) + sampled.length;
	}
}

/** One viewport-height candidate length as the probes refine it. */
export interface ViewportHeightSample extends ViewportHeightMark {
	slope?: number;
	probe?: number;
	probeHeight?: number;
	intercept?: number;
}

const PIXEL_LENGTH = /^-?\d+(?:\.\d+)?px$/;

/**
 * The first probe height: keep lengths the tracker saw change that moved by
 * more than a pixel, with their first live sample.
 */
export function followViewportHeightProbe( samples: readonly ViewportHeightSample[], element: ViewportHeightFacts['elements'][number], height: number ): ViewportHeightSample[] {
	return samples.flatMap( sample => {
		const value = element.values[ sample.property ] ?? '';
		if ( ! element.changed || ! PIXEL_LENGTH.test( value ) ) return [];
		const delta = parseFloat( value ) - sample.initial;
		if ( Math.abs( delta ) <= 1 ) return [];
		return [ { ...sample, slope: delta / ( height - sample.height ), probe: parseFloat( value ), probeHeight: height } ];
	} );
}

/**
 * The second probe height: derive the slope from the two live probes (the
 * restored rest pose may be normalized) and keep lengths that moved again.
 */
export function fitViewportHeightProbe( samples: readonly ViewportHeightSample[], element: ViewportHeightFacts['elements'][number], height: number ): ViewportHeightSample[] {
	return samples.flatMap( sample => {
		const value = element.values[ sample.property ] ?? '';
		if ( ! PIXEL_LENGTH.test( value ) || Math.abs( parseFloat( value ) - sample.probe! ) <= 1 ) return [];
		const slope = ( parseFloat( value ) - sample.probe! ) / ( height - sample.probeHeight! );
		return [ { ...sample, slope, intercept: sample.probe! - slope * sample.probeHeight! } ];
	} );
}

/**
 * The viewport CSS for one candidate back at the capture height. A fitted
 * length must have returned to its initial value within a pixel. A proven
 * viewport-relative height carries its bounds with it: a px max-height or
 * min-height equal to the same capture viewport height was set to that
 * viewport height alongside it (a runtime may write a bound once at load and
 * not refresh it, or learned authority may hold it through the probe). Left
 * in px it would clamp the lifted height back to the capture viewport at any
 * other viewport height.
 */
export function viewportHeightLifts(
	samples: readonly ViewportHeightSample[],
	element: ViewportHeightFacts['elements'][number],
	height: number
): Array< { index: string; property: string; css: string } > {
	const viewportSized = ( property: string ) => {
		const value = /^(-?\d+(?:\.\d+)?)px$/.exec( element.values[ property ] ?? '' );
		return value !== null && Math.abs( Number( value[ 1 ] ) - height ) <= 1;
	};
	const followed = samples.filter( sample => {
		const value = element.values[ sample.property ] ?? '';
		return PIXEL_LENGTH.test( value ) && Math.abs( parseFloat( value ) - sample.initial ) <= 1;
	} ).map( sample => sample.property );
	const lift = followed.includes( 'height' ) && viewportSized( 'height' )
		? [ ...new Set( [ ...followed, 'max-height', 'min-height' ] ) ]
		: followed;
	const lifts: Array< { index: string; property: string; css: string } > = [];
	for ( const property of lift ) {
		const sample = samples.find( sample => sample.property === property && followed.includes( property ) );
		if ( ! sample && ! viewportSized( property ) ) continue;
		const css = sample
			? `calc(${ Number( ( sample.slope! * 100 ).toFixed( 5 ) ) }vh + ${ Number( ( sample.intercept! ).toFixed( 5 ) ) }px)`
			: '100vh';
		lifts.push( { index: element.index, property, css } );
	}
	return lifts;
}

/**
 * The literal styles of a document whose only tagged pixel geometry is
 * `min-height`, or null when anything else (a pixel length, a translation, an
 * inset) is tagged. Such minima are tested with the cheap resize probe.
 */
export function minimaOnlyLiterals( facts: readonly FluidInlineFacts[] ): string[] | null {
	if ( ! facts.every( fact => fact.pixelProperties.every( property => property === 'min-height' ) && ! fact.translated && ! fact.inset ) ) return null;
	return facts.map( fact => fact.literal );
}

/**
 * The bounds of one per-width rest wait (see `waitForRestGeometry`). The
 * in-page rest loop applies them; Node owns the values.
 */
export interface FluidRestTiming {
	/** Rest is this long of unchanged geometry. */
	quietMs: number;
	/** An element changing without a quiet window this long is perpetually animated. */
	perpetualMs: number;
	/** Rest polling interval. */
	pollMs: number;
	/** Wait after each scroll step of a lazy sweep. */
	sweepStepMs: number;
	/** A sweep stops stepping once the wait has run this long. */
	sweepBoundMs: number;
	/** Rest budget beyond the caller's settle time, shared by later sweeps. */
	restBudgetMs: number;
}

/**
 * Rest is 200 ms of unchanged geometry polled every 16 ms; the perpetual
 * window preserves the old eight 250 ms observations' two seconds.
 */
export const FLUID_REST_TIMING: FluidRestTiming = { quietMs: 200, perpetualMs: 2000, pollMs: 16, sweepStepMs: 60, sweepBoundMs: 20_000, restBudgetMs: 3500 };

/** What the page shows when a rest wait starts, against the previous width's sweep. */
export interface FluidRestStartFacts {
	/** The previous wait of this learning run recorded the content its sweep saw. */
	priorContent: boolean;
	/** The previous wait's visited extent, or null without one. */
	priorHeight: number | null;
	/** The captured document height now (appended feed runs excluded). */
	capturedHeight: number;
	/** An image that may load newly entered the render tree since the prior sweep. */
	revealedPending: boolean;
}

/**
 * Reuse the previous sampled width's sweep when it already visited this
 * document's full extent and no image that may load newly entered the render
 * tree: a new sweep could reach nothing the rest loop's own guards would not.
 */
export function reuseFluidSweep( { lazy, reuseSweep, start }: { lazy: boolean; reuseSweep: boolean; start: FluidRestStartFacts } ): boolean {
	return lazy && reuseSweep && start.priorContent && start.priorHeight !== null &&
		start.capturedHeight <= start.priorHeight && ! start.revealedPending;
}

export interface FluidRestOutcome {
	sweep: 'sweep' | 'reused' | 'none';
	ended: 'quiet' | 'deadline';
	/** The wait ended with the page's own resize work still pending. */
	unanswered?: true;
}

/** How one rest wait went: whether it swept, reused the previous sweep, or neither, why it ended, and whether the page answered. */
export function fluidRestOutcome( result: { swept: boolean; ended: 'quiet' | 'deadline'; unanswered?: boolean }, reuse: boolean ): FluidRestOutcome {
	return { sweep: result.swept ? 'sweep' : reuse ? 'reused' : 'none', ended: result.ended, ...( result.unanswered ? { unanswered: true } : {} ) };
}

/** How far a reading must stand out from both neighbours before it is read again. */
export const SPIKE_PX = 8;

/**
 * Series keys whose reading at one sampled width stands apart from both of its
 * neighbours in the same direction, by width, the largest departure first.
 *
 * A source can mean such a value (a header that is taller at exactly 768), but
 * it is also what one stale reading looks like: the runtime had not answered
 * the resize yet when the width was measured. Shape cannot tell them apart; a
 * second visit can (see agreedReading). The outermost widths have one
 * neighbour and are never reported.
 */
export function spikeReadings( series: Iterable< readonly [ string, readonly GeometrySample[] ] >, sampled: readonly number[] ): Array< { width: number; keys: string[] } > {
	const widths = [ ...new Set( sampled ) ].sort( ( a, b ) => a - b );
	const found = new Map< number, { departure: number; keys: string[] } >();
	for ( const [ key, samples ] of series ) {
		const at = new Map( samples.map( sample => [ sample.viewport, sample.value ] ) );
		for ( let index = 1; index < widths.length - 1; index++ ) {
			const width = widths[ index ]!;
			const value = at.get( width );
			// A missing neighbour leaves NaN, which fails the comparison below.
			const below = ( value ?? NaN ) - ( at.get( widths[ index - 1 ]! ) ?? NaN );
			const above = ( value ?? NaN ) - ( at.get( widths[ index + 1 ]! ) ?? NaN );
			const departure = Math.min( Math.abs( below ), Math.abs( above ) );
			if ( ! ( departure > SPIKE_PX ) || Math.sign( below ) !== Math.sign( above ) ) continue;
			const entry = found.get( width ) ?? { departure: 0, keys: [] };
			entry.departure = Math.max( entry.departure, departure );
			entry.keys.push( key );
			found.set( width, entry );
		}
	}
	return [ ...found ].sort( ( [ , a ], [ , b ] ) => b.departure - a.departure ).map( ( [ width, { keys } ] ) => ( { width, keys } ) );
}

/** Whether two readings of one width are the same answer. */
export function sameReading( a: GeometrySample, b: GeometrySample ): boolean {
	return Math.abs( a.value - b.value ) <= CONTAINER_VERIFY_TOLERANCE_PX;
}

/**
 * The reading two of three visits agree on, or null when all three differ.
 *
 * A visit that did not observe the series (its element was gone) is not
 * evidence against the first reading, which then stands.
 */
export function agreedReading( first: GeometrySample, second: GeometrySample | undefined, third: GeometrySample | undefined ): GeometrySample | null {
	const observed = [ second, third ].filter( ( reading ): reading is GeometrySample => reading !== undefined && Number.isFinite( reading.value ) );
	if ( observed.length < 2 || observed.some( reading => sameReading( first, reading ) ) ) return first;
	return sameReading( observed[ 0 ]!, observed[ 1 ]! ) ? observed[ 1 ]! : null;
}
