// src/lib/screenshot/fluid-capture.ts
//
// Drive the width sweep that `fluid-model` learns from.
//
// The source's own runtime is left running while the viewport changes, so what
// we record is the site telling us how it sizes itself. The learned CSS then
// replaces the runtime-written inline pixels, which is what lets the liberated
// copy keep reflowing after that runtime is stripped.
//
// Page work and decisions are split. `fluid-capture-facts.ts` holds collectors
// that run with the baseline state handle as the receiver
// (`baseline.evaluate(collector, arg)`): tagging, per-width measurement facts
// (literal style, parsed inset/translation/scale, parent box, origin, clip box,
// and the in-task redundant-minimum probe), positions, sibling groups,
// perpetual and script-moved ids, capture-width translations, inline pixel
// declarations, final capture-width owner state, the apply/verify pass, the
// viewport-height probe's marks, reads and lift writes, and the per-width rest
// wait: `beginFluidRest` releases the viewport-work tracker and installs the
// geometry snapshot and perpetual-mover test on the baseline state,
// `installFluidRestContent` the image, appended-feed and captured-height
// helpers, `readFluidRestStart` reports where the wait starts against the
// previous width's sweep, and `awaitFluidRest` sweeps and polls.
//
// `fluid-capture-decisions.ts` turns them into values/containers, folds them
// into observations, fits a model per element and property and chooses its
// declaration (`learnFluidDeclarations`), validates final transforms/offsets,
// folds verification into model kinds, fits viewport-height lifts between
// probes, and owns the rest bounds (`FLUID_REST_TIMING`), whether a width
// reuses the previous sweep (`reuseFluidSweep`) and the reported outcome,
// covered by browser-free table tests; `fluid-capture-realm.test.ts` runs
// learning, including a scrolling sweep, through the probe realm.
//
// Tagging stays one in-page task because it must bind before a resize handler
// can replace the tagged nodes. The rest loop (`awaitFluidRest`, its sweep and
// the 16 ms polls, with the perpetual-mover streaks they fold) and the
// apply/verify pass stay in-page because each poll, sweep step or verdict reads
// geometry the previous mutation or poll just changed, and a round trip per
// poll would stretch the quiet window it measures.
//
// Some runtimes regenerate their own `<style>` element instead of writing
// inline pixels. A top-level rule whose pixel offset changes across the sweep
// is runtime-owned by that observation; its learned media rules ship in a
// `data-blocks-engine-capture-fluid-sheet-rules` sibling of the owning sheet,
// so device-document scoping and cascade order follow the source sheet. Each
// rule must reproduce the capture-width geometry before it is kept. Elements
// that fit badly fall back to frozen values rather than adopting a confident
// wrong formula.
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { decideResponsiveStrategy } from '../responsive-strategy/decisions.js';
import {
	applyFluidDeclarations,
	collectFluidFinalGeometryFacts,
	collectFluidInlineFacts,
	collectFluidMeasurementFacts,
	collectFluidMovingTransforms,
	collectFluidPerpetualIds,
	collectFluidPositionFacts,
	collectFluidSiblingGroups,
	collectFluidTranslations,
	applyViewportHeightLifts,
	awaitFluidRest,
	beginFluidRest,
	installFluidRestContent,
	readFluidRestStart,
	collectViewportHeightFacts,
	markViewportHeightCandidates,
	tagFluidElements,
	untagFluidElements,
	type ViewportHeightFacts,
} from './fluid-capture-facts.js';
import {
	activationEntries,
	FLUID_REST_TIMING,
	fluidRestOutcome,
	type FluidRestOutcome,
	reuseFluidSweep,
	adoptVerifiedDeclarations,
	agreedReading,
	constantAcross,
	CONTAINER_VERIFY_TOLERANCE_PX,
	finalGeometryIds,
	fitViewportHeightProbe,
	fluidMeasurement,
	followViewportHeightProbe,
	foldFluidMeasurements,
	foldVerifiedKinds,
	learnedSegmentedRules,
	learnFluidDeclarations,
	minimaOnlyLiterals,
	nonRelativeIds,
	positionedIds,
	retainFinalGeometry,
	sameReading,
	SEGMENT_ATTRIBUTE,
	spikeReadings,
	translationCuts,
	translationReadIds,
	viewportHeightLifts,
	type ViewportHeightSample,
} from './fluid-capture-decisions.js';
import { RUNTIME_STYLE_WRITES_KEY, restoreLoadTimeSheets, type RuntimeStyleWrites } from './runtime-style-writes.js';
import { VIEWPORT_WORK_KEY, observeViewportWork, type ViewportWork } from './viewport-work.js';
import { interpolateSamples, type GeometrySample } from './fluid-model.js';
import type { Page } from 'playwright';
import { captureFluidBaseline, FLUID_RELEASE_ATTRIBUTE, LEARNED_GEOMETRY_ATTRIBUTE } from './fluid-baseline.js';
import { applyRuntimeSheetRules, bindRuntimeSheets, observeRuntimeSheets, runtimeSheetSeries, runtimeSheetsObserved } from './fluid-runtime-sheets.js';
import { orElse } from '../failure-class.js';

/** Marks elements across viewport changes; removed before serialization. */
export const ID_ATTRIBUTE = 'data-blocks-engine-capture-fluid-id';
/** Marks the stylesheet block carrying segmented rules as capture-owned. */
export const SEGMENT_STYLE_ATTRIBUTE = 'data-blocks-engine-capture-fluid-rules';
/** Attribute pattern used by the exporter to recognize those blocks. */
export const FLUID_RULES_STYLE_ATTRIBUTE = /\bdata-blocks-engine-capture-fluid-rules\b/i;
/** Only geometry that a runtime plausibly derives from viewport width. */
export const LEARNABLE_PROPERTIES = [ 'width', 'height', 'font-size', 'padding-top', 'transform-x', 'transform-y', 'transform-scale', 'inset-top', 'inset-left', 'min-height' ] as const;

export type LearnableProperty = ( typeof LEARNABLE_PROPERTIES )[ number ] | 'left';

export interface FluidSweepOptions {
	/** Distinguishes rule identities when responsive documents share a stylesheet. */
	document?: 'desktop' | 'mobile' | 'middle';
	/**
	 * Widths to observe, sampled exactly as given. Omitted: the coarse widths,
	 * refined within DEFAULT_SWEEP_WIDTHS where the observations need it.
	 */
	widths?: number[];
	/**
	 * Viewport widths (inclusive) where export serves this document. The default
	 * ladder, its probes and its refinement are clamped to it, with the band
	 * edges added so the fitter spans the whole band. Explicit `widths` are not
	 * clamped. Omitted: the full ladder.
	 */
	widthRange?: FluidWidthRange;
	/** Extra rest budget after each resize, beyond the base bound, for slow runtimes. */
	settleMs?: number;
	/** Source-owned motion/readiness before each geometry sample, after rest settling. */
	prepareViewport?: ( page: Page ) => Promise< void >;
	/** Opt in when the source positions relative slides with width-derived left offsets. */
	learnRelativeOffsets?: boolean;
	/**
	 * Swept series shared by the routes of one capture (see FluidSeriesMemo).
	 * Applies to the default adaptive ladder only.
	 */
	memo?: FluidSeriesMemo;
	/** Sample the coarse widths even when the page's own geometry is explained by fewer: what it embeds may not be. */
	coarse?: boolean;
	/** Reports how the adaptive sweep shared work through `memo`, once per call. */
	onSweep?: ( stats: FluidSweepStats ) => void;
	onProgress?: ( ( width: number, elements: number ) => void ) | undefined;
	/** Reads the page at each sampled width once it has rested; its failure never fails the sweep. */
	onWidth?: ( width: number ) => Promise< void >;
}

/** Inclusive viewport-width band; an absent bound is open. */
export interface FluidWidthRange { min?: number; max?: number }

/**
 * The band a sweep may be clamped to: `range` when it is non-empty and holds
 * the capture width, since learned rules must still reproduce the geometry the
 * document was captured at. Otherwise none, and the full ladder is swept.
 */
export function sweepBand( range: FluidWidthRange | undefined, captureWidth: number | undefined ): FluidWidthRange | undefined {
	if ( ! range || ( range.min === undefined && range.max === undefined ) ) return undefined;
	const min = range.min ?? -Infinity, max = range.max ?? Infinity;
	if ( min > max || ( captureWidth !== undefined && ( captureWidth < min || captureWidth > max ) ) ) return undefined;
	return range;
}

/** `ladder` restricted to `band`, plus the band's own edges, ascending. */
export function bandedWidths( ladder: readonly number[], band: FluidWidthRange | undefined ): number[] {
	if ( ! band ) return [ ...ladder ];
	const edges = [ band.min, band.max ].filter( ( width ): width is number => width !== undefined );
	return [ ...new Set( [ ...ladder.filter( width => inBand( width, band ) ), ...edges ] ) ].sort( ( a, b ) => a - b );
}

function inBand( width: number, band: FluidWidthRange | undefined ): boolean {
	return width >= ( band?.min ?? -Infinity ) && width <= ( band?.max ?? Infinity );
}

/** Each width moved into `range`, deduplicated in order. */
function clampedWidths( widths: readonly number[], range: FluidWidthRange | undefined ): number[] {
	return [ ...new Set( widths.map( width => Math.min( Math.max( width, range?.min ?? -Infinity ), range?.max ?? Infinity ) ) ) ];
}

export interface FluidSweepStats {
	/** Widths this call resized to and sampled. */
	sampled: number;
	/** Elements whose swept series came from an earlier route's sweep. */
	reused: number;
	/** Milliseconds spent waiting on another route's in-flight sweep of the same elements. */
	waitedMs: number;
}

/** One capture-log line per learned document: `[fluid] <url> sampled=<n> reused=<n> waited=<ms>`. */
export function fluidSweepLogLine( url: string, document: string, stats: FluidSweepStats | undefined ): string {
	const line = `[fluid] ${ url } sampled=${ stats?.sampled ?? 0 } reused=${ stats?.reused ?? 0 } waited=${ stats?.waitedMs ?? 0 }`;
	return document === 'desktop' ? line : `${ line } document=${ document }`;
}

export interface FluidLearningResult {
	/** Elements whose inline geometry was replaced with a learned expression. */
	applied: number;
	/** Elements observed but left frozen because no model fit. */
	unmodelled: number;
	/** Widths where some element changed its sizing rule. */
	breakpoints: number[];
	/**
	 * Width at which this document stops shrinking — the widest floor among
	 * learned `max(floor, k*vw)` models. Below it the layout overflows rather
 * than adapting. This is geometry, not evidence of a device document switch.
	 */
	canvasFloor: number | null;
	byKind: Record< string, number >;
	/** Widths the sweep sampled, ascending; empty when it never resized. Its length is the sweep's cost. */
	sampledWidths: number[];
	/** Widths whose measurement was lost twice; the model was fitted without them. */
	lostWidths?: number[];
	/** Widths where a value never answered the same way twice; it was fitted without them. */
	unstableWidths?: number[];
	/** No width response was seen, but the page's resize work outlasted both the probe and the sweep: not proven constant. */
	undecided?: true;
}

/** Default ladder: mobile, canvas, and wide, spanning common real viewports.
 *
 * The mobile widths matter: a source that obeys one rule above its mobile
 * breakpoint and another below it (container share changes, different clamp)
 * is unmodelled — or worse, mis-modelled — when every sample sits above the
 * switch. Between large phones and 600, 500 keeps a changing page from
 * following its phone line across nearly two hundred unobserved pixels. The dense 767–801 run locates a narrow tablet transition.
 *
 * This is the resolution the default sweep can reach, not what it samples:
 * see COARSE_SWEEP_WIDTHS and refinementWidths. */
// Desktop scale regimes can drop below the reference before returning to
// identity (rather than simply clamping). Keep samples inside that regime.
export const DEFAULT_SWEEP_WIDTHS = [ 320, 360, 390, 414, 500, 600, 767, 768, 769, 775, 783, 791, 799, 800, 801, 900, 1024, 1200, 1280, 1366, 1440, 1536, 1840, 1920 ];

/**
 * Widths every varying default sweep samples; the ladder refines between them.
 *
 * Each sits on the far side of a common CSS switch, so every interval holds
 * the switches the ladder was built around: phone (390) and large phone (600)
 * below the 767/768 switch, tablet (768) on its far side, desktop (1024) past
 * the 800/801 and 991/992 tablet switches, a common desktop canvas (1440) past
 * 1200/1280, and the widest viewport (1920) past 1536/1600. The first three are
 * the probe that stops a sweep whose geometry is constant.
 */
export const COARSE_SWEEP_WIDTHS = [ 390, 600, 768, 1024, 1440, 1920 ];
const PROBE_WIDTHS = [ 390, 768, 1920 ];

/** Widths one sweep may lose before the document itself counts as unanswering. */
const MAX_LOST_WIDTHS = 2;
/** Widths one sweep may visit again to confirm a reading that stands apart. */
const MAX_REREAD_WIDTHS = 4;
/** How long a page that missed an evaluate bound gets to answer before the retry. */
const RECOVERY_BOUND_MS = 15_000;

/**
 * Fully swept series from earlier routes of one capture, keyed by document and
 * element signature, then by property.
 *
 * Repeated chrome sized by script (a banner whose height tracks the viewport)
 * answers the same on every route, yet each route would pay the whole ladder
 * to relearn it. Each element reuses its stored ladder when its signature and
 * property set match and every probe matches exactly (value, container and
 * transform origin, except identity scales). Only unexplained elements drive
 * further sampling; their swept series join the memo for later routes.
 */
export type FluidSeriesMemo = Map< string, ReadonlyMap< string, readonly GeometrySample[] > >;

// Keep pending work private: consumers still see only completed series.
//
// Waiting pays only when it removes the route's sweep entirely: a route waits
// when every element it still needs to explain has a signature another route
// is sweeping, then re-checks against the grown memo. Any element nobody is
// sweeping forces a sweep anyway, so the route sweeps at once, reusing only
// completed series. It then claims just the signatures no one holds: a
// partial overlap never makes others wait on it for work already pending
// elsewhere. Claims are taken synchronously and only after waiting is over,
// so no route holds a reservation while it waits on another. A holder that
// stalls (a hung page) must not stall its siblings: past the bound a waiter
// sweeps on its own, exactly as it would with no memo.
const pendingSweeps = new WeakMap< FluidSeriesMemo, Map< string, Promise< void > > >();
export const SWEEP_WAIT_MS = 45_000;
/**
 * @param needed Memo signatures of each element the route cannot yet explain
 *               from completed series; called again after every wait.
 */
export async function reserveSweep(
	memo: FluidSeriesMemo,
	needed: () => ReadonlyArray< readonly string[] >,
	waitMs = SWEEP_WAIT_MS
): Promise< { release: () => void; waitedMs: number } > {
	let pending = pendingSweeps.get( memo );
	if ( ! pending ) pendingSweeps.set( memo, pending = new Map() );
	const started = Date.now();
	// Only time actually spent waiting counts; a route that never waits reports 0.
	let didWait = false;
	const waited = () => didWait ? Date.now() - started : 0;
	for ( ;; ) {
		const elements = needed();
		if ( elements.length === 0 ) return { release: () => {}, waitedMs: waited() };
		const covering = elements.map( keys => keys.map( key => pending.get( key ) ).find( Boolean ) );
		const remaining = waitMs - ( Date.now() - started );
		if ( remaining > 0 && covering.every( Boolean ) ) {
			didWait = true;
			let timer: NodeJS.Timeout | undefined;
			const expired = await Promise.race( [
				Promise.all( new Set( covering ) ).then( () => false ),
				new Promise< boolean >( resolve => { timer = setTimeout( () => resolve( true ), remaining ); } ),
			] );
			clearTimeout( timer );
			if ( ! expired ) continue;
		}
		const keys = [ ...new Set( elements.flat() ) ].filter( key => ! pending.has( key ) );
		let release!: () => void;
		const done = new Promise< void >( resolve => { release = resolve; } );
		for ( const key of keys ) pending.set( key, done );
		return {
			waitedMs: waited(),
			release: () => {
				for ( const key of keys ) if ( pending.get( key ) === done ) pending.delete( key );
				release();
			},
		};
	}
}

/**
 * Memo signatures per tagged element, most specific first. Runs in the page.
 *
 * Anchored: the element path up to its nearest identified ancestor, with
 * sibling position. Structural: the path to the root by tag, classes and
 * sibling position, without ids. Template pages give the same element a
 * route-specific id (a collection item's `pgi<hash>`) while its place in the
 * template is the same, so the structural form is what sibling routes share.
 * Text, URLs and attributes other than classes never take part. Root classes
 * commonly encode per-route runtime state and are left out; the geometry
 * probes still validate every reuse. A signature two tagged elements share
 * (repeated components) cannot key a reuse: only that form is dropped.
 */
export function templateSignatures( state: { elements(): HTMLElement[] }, attribute: string ): Record< string, string[] > {
	const step = ( node: Element, withId: boolean ) => {
		const position = node.parentElement ? window.__dlaPage.nthOfType( node ) - 1 : 0;
		const classes = node === document.body || node === document.documentElement ? [] : [ ...node.classList ];
		return `${ node.tagName }${ withId && node.id ? `#${ node.id }` : '' }${ classes.sort().map( name => `.${ name }` ).join( '' ) }:${ position }`;
	};
	const forms: Array< Record< string, string > > = [ {}, {} ];
	for ( const element of state.elements() ) {
		const id = element.getAttribute( attribute )!;
		const anchored: string[] = [];
		for ( let node: Element | null = element; node; node = node.parentElement ) {
			anchored.push( step( node, true ) );
			if ( node !== element && node.id ) break;
		}
		const structural: string[] = [];
		for ( let node: Element | null = element; node; node = node.parentElement ) structural.push( step( node, false ) );
		forms[ 0 ]![ id ] = `a|${ anchored.join( '<' ) }`;
		forms[ 1 ]![ id ] = `s|${ structural.join( '<' ) }`;
	}
	const byId: Record< string, string[] > = {};
	for ( const form of forms ) {
		const counts = new Map< string, number >();
		for ( const signature of Object.values( form ) ) counts.set( signature, ( counts.get( signature ) ?? 0 ) + 1 );
		for ( const [ id, signature ] of Object.entries( form ) ) if ( counts.get( signature ) === 1 ) ( byId[ id ] ??= [] ).push( signature );
	}
	return byId;
}

/** A stored ladder that holds one finite value never consults its containers. */
function strictlyConstant( series: readonly GeometrySample[] ): boolean {
	return series.length > 0 && Number.isFinite( series[ 0 ]!.value ) && series.every( sample => sample.value === series[ 0 ]!.value );
}

/**
 * Stored ladders for the elements whose probes answer exactly as an earlier
 * route's did. An element tries each of its signatures in order; the first
 * stored entry with the same property set and matching probes for every
 * property explains the whole element. A container is compared only when the
 * stored ladder varies: a constant ladder never consults it, and a parent
 * sized by route content (different text) answers differently on every route.
 */
export function reuseSweptSeries(
	observations: ReadonlyMap< string, readonly GeometrySample[] >,
	keysOf: ( id: string ) => readonly string[],
	memo: FluidSeriesMemo
): Map< string, GeometrySample[] > {
	const byElement = new Map< string, Array< [ string, readonly GeometrySample[] ] > >();
	for ( const [ key, probed ] of observations ) {
		const id = key.slice( 0, key.indexOf( ':' ) );
		const list = byElement.get( id ) ?? [];
		list.push( [ key.slice( id.length + 1 ), probed ] );
		byElement.set( id, list );
	}
	const matches = ( series: readonly GeometrySample[], probed: readonly GeometrySample[] ) => {
		const constant = strictlyConstant( series );
		return probed.every( sample => {
			const match = series.find( candidate => candidate.viewport === sample.viewport );
			return match !== undefined && Object.is( match.value, sample.value ) &&
				( constant || ( match.container ?? null ) === ( sample.container ?? null ) ) &&
				( ( match.value === 1000 && sample.value === 1000 ) || match.transformOrigin === sample.transformOrigin );
		} );
	};
	const reused = new Map< string, GeometrySample[] >();
	for ( const [ id, properties ] of byElement ) {
		for ( const signature of keysOf( id ) ) {
			const stored = memo.get( signature );
			if ( ! stored || stored.size !== properties.length ) continue;
			if ( ! properties.every( ( [ property, probed ] ) => {
				const series = stored.get( property );
				return series !== undefined && matches( series, probed );
			} ) ) continue;
			for ( const [ property ] of properties ) reused.set( `${ id }:${ property }`, stored.get( property )!.map( sample => ( { ...sample } ) ) );
			break;
		}
	}
	return reused;
}
const COLLINEAR_TOLERANCE_PX = 0.5;

/**
 * Ladder widths to sample next: one per interval the observations leave unexplained.
 *
 * An interval between adjacent sampled widths is explained when every series
 * is one straight line across it and a neighbouring sample: a straight run
 * (constant, proportional, affine) predicts every ladder width inside, which
 * interpolateSamples then supplies to the fitters. Anything else (a kink, a
 * jump, a clamp, or a series that appears, vanishes, or stops being pixels
 * there) refines the interval with the ladder width nearest its midpoint,
 * until the change sits between adjacent ladder widths: the same place the
 * full ladder locates it.
 *
 * A clamp is refined rather than explained by its clamped line: interpolating
 * across the knee would invent values, and in a segmented series the boundary
 * is the first ladder width past the knee.
 */
export function refinementWidths( series: Iterable< readonly GeometrySample[] >, sampled: readonly number[], ladder: readonly number[] = DEFAULT_SWEEP_WIDTHS ): number[] {
	const widths = [ ...new Set( sampled ) ].sort( ( a, b ) => a - b );
	const intervals = widths.slice( 0, -1 ).map( ( low, index ) => ( { index, inside: ladder.filter( width => width > low && width < widths[ index + 1 ]! ) } ) )
		.filter( interval => interval.inside.length > 0 );
	const refined = new Set< number >();
	for ( const samples of series ) {
		if ( refined.size === intervals.length ) break;
		const at = new Map( samples.map( sample => [ sample.viewport, sample.value ] ) );
		const value = ( index: number ) => {
			const found = at.get( widths[ index ]! );
			return found !== undefined && Number.isFinite( found ) ? found : null;
		};
		const straight = ( first: number, interval: number ) => {
			if ( first < 0 || first + 2 >= widths.length ) return false;
			const [ a, b, c ] = [ value( first ), value( first + 1 ), value( first + 2 ) ];
			if ( a === null || b === null || c === null ) return false;
			const [ wa, wb, wc ] = [ widths[ first ]!, widths[ first + 1 ]!, widths[ first + 2 ]! ];
			const slopeChange = ( c - b ) / ( wc - wb ) - ( b - a ) / ( wb - wa );
			// A short neighbouring span must not hide a step across the interval we explain.
			return Math.abs( slopeChange * ( widths[ interval + 1 ]! - widths[ interval ]! ) ) <= COLLINEAR_TOLERANCE_PX;
		};
		let chosen: number | null = null;
		for ( const { index } of intervals ) {
			// Absent (or non-pixel) at both ends: nothing here for this series to learn.
			if ( value( index ) === null && value( index + 1 ) === null ) continue;
			if ( straight( index - 1, index ) || straight( index, index ) ) continue;
			// One change leaves both intervals beside it without a straight window
			// when one of them is the sweep's last. Refining the first can explain
			// the second; if not, it is refined next round at the same width.
			if ( chosen === index - 1 ) continue;
			refined.add( index );
			chosen = index;
		}
	}
	return intervals.filter( ( { index } ) => refined.has( index ) ).map( ( { index, inside } ) => {
		const middle = ( widths[ index ]! + widths[ index + 1 ]! ) / 2;
		return inside.reduce( ( best, width ) => Math.abs( width - middle ) < Math.abs( best - middle ) ? width : best );
	} );
}

/**
 * The series refinement must explain before skipped widths can be interpolated.
 *
 * Perpetually animated elements never rest, so their samples are not evidence
 * of a switch. A varying value may fit its container, so the container is
 * interpolated evidence too; a constant value never consults it.
 */
export function refinementSeries( observations: ReadonlyMap< string, readonly GeometrySample[] >, perpetual: ReadonlySet< string > ): Array< readonly GeometrySample[] > {
	return [ ...observations ].filter( ( [ key ] ) => ! perpetual.has( key.slice( 0, key.indexOf( ':' ) ) ) ).flatMap( ( [ , samples ] ) => {
		const values = samples.map( sample => sample.value );
		const varying = Math.max( ...values ) - Math.min( ...values ) > CONTAINER_VERIFY_TOLERANCE_PX;
		const containers = samples.flatMap( sample => typeof sample.container === 'number' ? [ { viewport: sample.viewport, value: sample.container } ] : [] );
		return varying && containers.length ? [ samples, containers ] : [ samples ];
	} );
}

/**
 * Observe inline geometry across widths, fit a model per element and property,
 * and write the learned CSS back into the live DOM.
 *
 * Returns without touching the page when nothing carries runtime-written
 * geometry, so a purely declarative site pays only the sweep.
 */
export async function learnAndApplyFluidGeometry(
	page: Page,
	options: FluidSweepOptions = {}
): Promise< FluidLearningResult > {
	const { withEvaluateTimeout } = await import( './page-helpers.js' );
	const original = page.viewportSize();
	// Rest after a resize ends on the delayed work it scheduled (see waitForRestGeometry).
	await withEvaluateTimeout( page.evaluate( observeViewportWork ), 8000 );
	// Observe source inline lengths before width learning removes segmented ones.
	const lifted = await liftViewportHeights( page, options.settleMs ?? 1200 ).catch( orElse( 0 ) );
	const heightLengths = lifted > 0 ? await page.evaluateHandle( ( { attribute, evidence } ) => [ ...document.querySelectorAll< HTMLElement >( `[${ attribute }]` ) ].flatMap( element => {
		const properties = element.getAttribute( attribute )!.split( ' ' );
		element.removeAttribute( attribute );
		element.setAttribute( evidence, properties.join( ' ' ) );
		return properties.map( property => ( { element, property, css: element.style.getPropertyValue( property ) } ) );
	} ), { attribute: VIEWPORT_HEIGHT_LIFTED_ATTRIBUTE, evidence: LEARNED_GEOMETRY_ATTRIBUTE } ) : null;
	const baseline = await captureFluidBaseline( page, ID_ATTRIBUTE );
	let completed = false;
	try {
		const result = await learnFluidGeometry( page, options, baseline );
		completed = true;
		if ( heightLengths ) await baseline.evaluate( ( state, entries ) => state.retain( entries ), heightLengths );
		if ( lifted > 0 ) {
			result.applied += lifted;
			result.byKind[ 'viewport-height' ] = lifted;
		}
		return result;
	} finally {
		try {
			await withEvaluateTimeout( ( async () => {
				if ( ! completed ) {
					await baseline.evaluate( state => state.restore() );
					if ( original ) await resizeViewport( page, original );
					await waitForRestGeometry( page, baseline );
					await baseline.evaluate( state => state.restore() );
				}
				await baseline.evaluate( state => {
					( state as unknown as { appended?: { observer: MutationObserver } } ).appended?.observer.disconnect();
					state.cleanup();
				} );
			} )(), 8000 );
		} finally {
			await baseline.dispose();
			await heightLengths?.dispose();
		}
	}
}

interface FluidWidthTiming {
	width: number;
	resizeMs: number;
	restMs: number;
	rest: FluidRestOutcome;
	measureMs: number;
	runtimeSheetsMs: number;
}

async function learnFluidGeometry(
	page: Page,
	options: FluidSweepOptions,
	baseline: Awaited<ReturnType<typeof captureFluidBaseline>>
): Promise<FluidLearningResult> {
	const { isEvaluateTimeout } = await import( './page-helpers.js' );
	const startedAt = Date.now();
	// Only time the existing sampling awaits. Probes, preparation, fitting and
	// capture-width restoration remain in otherMs; no extra browser work.
	const widthTimings: FluidWidthTiming[] = [];
	let memoReusedKeys = 0;
	const emitTiming = ( tagged: number ) => {
		const totalMs = Date.now() - startedAt;
		const totals = { resizeMs: 0, restMs: 0, measureMs: 0, runtimeSheetsMs: 0 };
		for ( const width of widthTimings ) {
			for ( const key of Object.keys( totals ) as Array< keyof typeof totals > ) totals[ key ] += width[ key ];
		}
		const sampledMs = Object.values( totals ).reduce( ( sum, ms ) => sum + ms, 0 );
		process.stderr.write( `[timing] fluid ${ JSON.stringify( {
			url: page.url(), document: options.document ?? 'desktop', viewport: page.viewportSize(), taggedElements: tagged,
			sampledWidths: widthTimings.map( timing => timing.width ), memoReusedKeys, widths: widthTimings,
			totals: { ...totals, sampledMs, otherMs: totalMs - sampledMs, totalMs },
		} ) }\n` );
	};
	// An explicit ladder is sampled as given; the default samples its coarse
	// widths and refines the ladder only on evidence (see refinementWidths).
	const adaptive = decideResponsiveStrategy( 'fluidLadder', { explicitWidths: options.widths !== undefined } ).strategy === 'adaptive';
	const settleMs = options.settleMs ?? 1200;
	const original = page.viewportSize();
	// The band bounds the default ladder, its probes and its refinement alike.
	const band = adaptive ? sweepBand( options.widthRange, original?.width ) : undefined;
	const widths = options.widths ?? bandedWidths( DEFAULT_SWEEP_WIDTHS, band );
	const probeWidths = clampedWidths( PROBE_WIDTHS, band );
	const coarseWidths = clampedWidths( COARSE_SWEEP_WIDTHS, band );
	// Resizes before learning (class sweeps, the probes below) can leave a
	// history-dependent runtime's sheets off their load-time capture-width text.
	await restoreLoadTimeSheets( page );
	const properties = options.learnRelativeOffsets ? [ ...LEARNABLE_PROPERTIES, 'left' ] : [ ...LEARNABLE_PROPERTIES ];

	const tagged = await baseline.evaluate( tagFluidElements, { attribute: ID_ATTRIBUTE, properties, prefix: options.document ? `${ options.document }-` : '' } );

	const response = tagged === 0 ? await probeSourceSheets( page, widths, original, settleMs ) : await probeInlineGeometry( page, baseline, widths, original, settleMs );
	if ( response === 'constant' ) {
		await baseline.evaluate( untagFluidElements, ID_ATTRIBUTE );
		await baseline.evaluate( ( state, attribute ) => {
			for ( const element of state.elements() ) element.removeAttribute( attribute );
		}, ID_ATTRIBUTE );
		emitTiming( tagged );
		return { applied: 0, unmodelled: 0, breakpoints: [], canvasFloor: null, byKind: {}, sampledWidths: [] };
	}
	await restoreLoadTimeSheets( page );
	await bindRuntimeSheets( page );
	if ( adaptive && options.memo ) await ensurePageHelpers( page );
	const signatures = adaptive && options.memo ? await baseline.evaluate( templateSignatures, ID_ATTRIBUTE ) : null;
	// A banded sweep stores band-limited series: only the same band may reuse them.
	const memoScope = band ? `${ options.document ?? '' }@${ band.min ?? '' }-${ band.max ?? '' }` : options.document ?? '';
	const memoKeys = ( id: string ) => ( signatures?.[ id ] ?? [] ).map( signature => `${ memoScope }|${ signature }` );
	let reusedElements = 0;
	let waitedMs = 0;

	// key: `${id}:${property}` -> observations across widths
	const observations = new Map< string, GeometrySample[] >();
	const redundantMinHeight = new Map< string, boolean >();
	const clips = new Map<string, { template: string; count: number; valid: boolean }>();
	const nonRelative = new Set( options.learnRelativeOffsets ? nonRelativeIds( await baseline.evaluate( collectFluidPositionFacts, ID_ATTRIBUTE ) ) : [] );

	// Widths in the order they were sampled; runtime-sheet observations align to it.
	const sampledWidths: number[] = [];
	const lostWidths: number[] = [];
	const sample = async ( width: number ) => {
		let started = Date.now();
		await resizeViewport( page, { width, height: original?.height ?? 900 } );
		const resizeMs = Date.now() - started;
		started = Date.now();
		let rest: FluidWidthTiming['rest'];
		try {
			rest = await retryLostAnswer( page, () => waitForRestGeometry( page, baseline, settleMs, true, properties, true ) );
		} catch ( error ) {
			// One lost width must not cost the others: fit without it and report it.
			if ( ! isEvaluateTimeout( error ) || lostWidths.length === MAX_LOST_WIDTHS ) throw error; // failure-class: operational
			lostWidths.push( width );
			return;
		}
		sampledWidths.push( width );
		const restMs = Date.now() - started;
		await options.prepareViewport?.( page );
		await baseline.evaluate( state => state.reconcile() );
		started = Date.now();
		await observeRuntimeSheets( page );
		const runtimeSheetsMs = Date.now() - started;

		started = Date.now();
		const measured = ( await baseline.evaluate( collectFluidMeasurementFacts, ID_ATTRIBUTE ) )
			.map( facts => fluidMeasurement( facts, properties ) );
		widthTimings.push( { width, resizeMs, restMs, rest, measureMs: Date.now() - started, runtimeSheetsMs } );
		foldFluidMeasurements( { observations, redundantMinHeight, clips, nonRelative }, measured, width, sampledWidths.length === 1 );
		options.onProgress?.( width, measured.length );
		await options.onWidth?.( width ).catch( orElse( undefined ) );
	};
	const perpetual = async () => new Set( await baseline.evaluate( collectFluidPerpetualIds ) );
	const idOf = ( key: string ) => key.slice( 0, key.indexOf( ':' ) );

	// A second visit to a sampled width, measured apart from the sweep's own
	// observations. It arrives by a resize, as the first did.
	const reread = async ( width: number ) => {
		const height = original?.height ?? 900;
		const settle = async ( at: number ) => {
			await resizeViewport( page, { width: at, height } );
			await retryLostAnswer( page, () => waitForRestGeometry( page, baseline, settleMs, true, properties, true ) );
		};
		if ( page.viewportSize()?.width === width ) await settle( sampledWidths.find( other => other !== width )! );
		await settle( width );
		await options.prepareViewport?.( page );
		await baseline.evaluate( state => state.reconcile() );
		const again = new Map< string, GeometrySample[] >();
		foldFluidMeasurements( { observations: again, redundantMinHeight: new Map(), clips: new Map(), nonRelative: new Set() },
			( await baseline.evaluate( collectFluidMeasurementFacts, ID_ATTRIBUTE ) ).map( facts => fluidMeasurement( facts, properties ) ), width, true );
		return ( key: string ) => again.get( key )?.[ 0 ];
	};
	const rereadWidths = new Set< number >();
	const unstableWidths = new Set< number >();
	/**
	 * Visit again each width where a reading stands apart from its neighbours,
	 * and keep what two visits agree on. A value with no two equal answers is
	 * dropped at that width. The capture width is left to the final validation.
	 * Returns whether any observation changed.
	 */
	const confirmSpikes = async ( reused: ReadonlyMap< string, unknown > ): Promise< boolean > => {
		const moving = await perpetual();
		const spikes = spikeReadings( [ ...observations ].filter( ( [ key ] ) => ! reused.has( key ) && ! moving.has( idOf( key ) ) ), sampledWidths )
			.filter( ( { width } ) => width !== original?.width && ! rereadWidths.has( width ) ).slice( 0, MAX_REREAD_WIDTHS - rereadWidths.size );
		let changed = false;
		for ( const { width, keys } of spikes ) {
			rereadWidths.add( width );
			const at = ( key: string ) => observations.get( key )!.findIndex( entry => entry.viewport === width );
			try {
				const second = await reread( width );
				const differing = keys.filter( key => {
					const reading = second( key );
					return reading !== undefined && Number.isFinite( reading.value ) && ! sameReading( observations.get( key )![ at( key ) ]!, reading );
				} );
				if ( differing.length === 0 ) continue;
				const third = await reread( width );
				for ( const key of differing ) {
					const list = observations.get( key )!, index = at( key );
					const agreed = agreedReading( list[ index ]!, second( key ), third( key ) );
					if ( agreed === list[ index ] ) continue;
					changed = true;
					if ( agreed ) list[ index ] = agreed;
					else {
						list.splice( index, 1 );
						unstableWidths.add( width );
					}
				}
			} catch ( error ) {
				if ( ! isEvaluateTimeout( error ) ) throw error; // failure-class: operational
				// The first reading stands, but nothing confirmed it.
				unstableWidths.add( width );
			}
		}
		return changed;
	};
	/** `ladder` without the widths this sweep lost: nothing may be read or invented there. */
	const answered = ( ladder: readonly number[] ) => ladder.filter( width => ! lostWidths.includes( width ) );
	if ( ! adaptive ) {
		for ( const width of widths ) await sample( width );
		await confirmSpikes( new Map() );
	} else {
		// Probe first, then reuse explained elements independently. Only the
		// unexplained series drive the remaining sweep. If those are constant
		// (perpetual movers excluded) and runtime sheets are constant too,
		// the probes suffice; repeated chrome keeps its stored ladder.
		for ( const width of probeWidths ) await sample( width );
		for ( const [ id, redundant ] of redundantMinHeight ) if ( redundant ) observations.delete( `${ id }:min-height` );
		const sheets = await runtimeSheetsObserved( page );
		// Runtime stylesheets and perpetual movers are learned per route.
		// Reuse is proven by every probe answering alike, so a lost probe rules it out.
		const memo = signatures && ! sheets && lostWidths.length === 0 && ( await perpetual() ).size === 0 ? options.memo! : null;
		const unexplainedIds = ( explained: ReadonlyMap< string, unknown > ) =>
			[ ...new Set( [ ...observations.keys() ].filter( key => ! explained.has( key ) ).map( key => key.slice( 0, key.indexOf( ':' ) ) ) ) ];
		const reservation = memo ? await reserveSweep( memo, () => unexplainedIds( reuseSweptSeries( observations, memoKeys, memo ) ).map( memoKeys ) ) : null;
		waitedMs = reservation?.waitedMs ?? 0;
		try {
			const reused = memo ? reuseSweptSeries( observations, memoKeys, memo ) : new Map< string, GeometrySample[] >();
			memoReusedKeys = reused.size;
			reusedElements = new Set( [ ...reused.keys() ].map( key => key.slice( 0, key.indexOf( ':' ) ) ) ).size;
			const unexplained = () => new Map( [ ...observations ].filter( ( [ key ] ) => ! reused.has( key ) ) );
			const sheetObservations = sheets ? await runtimeSheetSeries( page, sampledWidths ) : [];
			const sheetsConstant = ( ! sheets || sheetObservations.length > 0 ) && sheetObservations.every( series => series.length === probeWidths.length &&
				series.every( sample => Number.isFinite( sample.value ) && sample.value === series[ 0 ]!.value ) );
			if ( options.coarse || ! sheetsConstant || ! constantAcross( unexplained(), probeWidths.length, await perpetual() ) ) {
				for ( const width of answered( coarseWidths ) ) if ( ! sampledWidths.includes( width ) ) await sample( width );
				// Runtime-fitted phone text can have an offset as well as a slope.
				// Observe below 390 and a third interior phone width: a bounded
				// quantized affine fit needs three non-clamped observations.
				const phoneSeries = [ ...refinementSeries( unexplained(), await perpetual() ), ...await runtimeSheetSeries( page, sampledWidths ) ];
				const [ phoneWidth, largeWidth ] = clampedWidths( [ 390, 600 ], band );
				if ( largeWidth !== undefined && phoneSeries.some( series => {
					const phone = series.find( sample => sample.viewport === phoneWidth );
					const large = series.find( sample => sample.viewport === largeWidth );
					return phone && large && phone.value !== large.value;
				} ) ) {
					for ( const width of answered( [ 320, 360, 414 ] ) ) if ( inBand( width, band ) && ! sampledWidths.includes( width ) ) await sample( width );
				}
				// Refine only intervals unexplained elements or runtime sheets need.
				for ( ;; ) {
					const series = refinementSeries( unexplained(), await perpetual() );
					const next = refinementWidths( [ ...series, ...await runtimeSheetSeries( page, sampledWidths ) ], sampledWidths, answered( widths ) );
					// A corrected reading can move where the remaining changes sit.
					if ( next.length === 0 && ! await confirmSpikes( reused ) ) break;
					for ( const width of next ) await sample( width );
				}
			}
			// Every skipped ladder width now sits inside a straight interval of every
			// series, so the fitters receive the full ladder's observations.
			const moving = await perpetual();
			for ( const [ key, samples ] of observations ) {
				if ( reused.has( key ) ) observations.set( key, reused.get( key )! );
				else if ( ! moving.has( key.slice( 0, key.indexOf( ':' ) ) ) ) observations.set( key, interpolateSamples( samples, sampledWidths, answered( widths ) ) );
			}
			// A redundant minimum can be sampled again by another element's sweep;
			// discard it after the sweep too, so its partial series cannot be fitted.
			for ( const [ id, redundant ] of redundantMinHeight ) if ( redundant ) observations.delete( `${ id }:min-height` );
			// A sweep past the probes is what later routes may reuse, when every
			// width in it was proven.
			if ( memo && lostWidths.length === 0 && unstableWidths.size === 0 && sampledWidths.length > probeWidths.length && moving.size === 0 ) {
				const byElement = new Map< string, Map< string, readonly GeometrySample[] > >();
				for ( const [ key, samples ] of observations ) {
					const id = key.slice( 0, key.indexOf( ':' ) );
					for ( const signature of memoKeys( id ) ) {
						const series = byElement.get( signature ) ?? new Map();
						series.set( key.slice( id.length + 1 ), samples.map( sample => ( { ...sample } ) ) );
						byElement.set( signature, series );
					}
				}
				for ( const [ key, series ] of byElement ) memo.set( key, series );
			}
		} finally {
			reservation?.release();
		}
	}
	options.onSweep?.( { sampled: sampledWidths.length, reused: reusedElements, waitedMs } );
	for ( const list of observations.values() ) list.sort( ( a, b ) => a.viewport - b.viewport );

	// Sibling translations share regime boundaries: a wrap observed on one
	// item also bounds the fits of items whose X alone looks linear there.
	const siblingGroups = await baseline.evaluate( collectFluidSiblingGroups, ID_ATTRIBUTE );
	const positioned = new Set( positionedIds( await baseline.evaluate( collectFluidPositionFacts, ID_ATTRIBUTE ) ) );
	const movingTransforms = new Set( await baseline.evaluate( collectFluidMovingTransforms, { attribute: ID_ATTRIBUTE, key: RUNTIME_STYLE_WRITES_KEY } ) );
	// Source resize handlers can remove measured nodes after the sweep; read
	// the capture-width translations learning checks before it decides.
	const translationIds = translationReadIds( observations, movingTransforms );
	const translations = new Map( ( translationIds.length > 0 ? await baseline.evaluate( collectFluidTranslations, translationIds ) : [] )
		.map( fact => [ fact.id, fact.translation ] ) );
	const moving = await perpetual();
	const decision = learnFluidDeclarations( {
		observations, clips, nonRelative, positioned, movingTransforms, perpetual: moving,
		translationCuts: translationCuts( siblingGroups, observations ), translations,
	} );
	const { learned, byKind, breakpoints } = decision;
	const { canvasFloor } = decision;
	let { unmodelled } = decision;

	// Seed each source role with its capture baseline BEFORE returning the
	// viewport. Resize handlers can clone the previous state before updating it;
	// they must inherit the capture baseline rather than the widest sweep sample.
	// The source then owns the final clone state. Learned CSS follows that resize.
	await baseline.evaluate( state => state.restore() );
	if ( original ) await resizeViewport( page, original );
	await retryLostAnswer( page, () => waitForRestGeometry( page, baseline, settleMs, false, properties ) );
	await replayReplacedEntrances( page, baseline, properties );
	await baseline.evaluate( state => state.reconcile() );
	// A final resize may write geometry onto roles that never qualified for
	// learning. Restore those roles without replacing the sampled role state.
	await baseline.evaluate( state => state.restore( true ) );
	// The resize back to the capture viewport can switch a transform to another
	// matrix after the sweep. Validate that final state before removing inline
	// transform; otherwise the learned translation would discard its new components.
	const finalIds = finalGeometryIds( learned, !! options.learnRelativeOffsets );
	const finalFacts = finalIds.length > 0 ? await baseline.evaluate( collectFluidFinalGeometryFacts, finalIds ) : [];
	const final = retainFinalGeometry( learned, finalFacts, !! options.learnRelativeOffsets );
	learned.splice( 0, learned.length, ...final.kept );
	unmodelled += final.rejected;

	const verification = await baseline.evaluate( applyFluidDeclarations, {
		segmentAttribute: SEGMENT_ATTRIBUTE,
		entries: learned,
		tolerance: CONTAINER_VERIFY_TOLERANCE_PX,
	} );
	adoptVerifiedDeclarations( learned, verification );
	const segmentedRules = learnedSegmentedRules( learned );
	if ( segmentedRules.length > 0 ) {
		await page.evaluate(
			( { styleAttribute, rules } ) => {
				const style = document.createElement( 'style' );
				style.setAttribute( styleAttribute, '' );
				style.textContent = rules.join( '\n' );
				document.head.appendChild( style );
			},
			{ styleAttribute: SEGMENT_STYLE_ATTRIBUTE, rules: segmentedRules }
		);
	}
	await baseline.evaluate( ( state, { entries, segmentAttribute, width } ) => state.activate( entries, segmentAttribute, width ), {
		// A redundant minimum is held removed like a segmented declaration with
		// no rule: the source rewrites it on every resize, including the last one.
		entries: activationEntries( learned, redundantMinHeight ),
		segmentAttribute: SEGMENT_ATTRIBUTE,
		width: original?.width,
	} );
	// The runtime has rewritten its own sheets for the capture width by now;
	// learned rules are validated against exactly that geometry, as it stood
	// at load.
	await restoreLoadTimeSheets( page );
	const runtimeSheets = await applyRuntimeSheetRules( page, sampledWidths, adaptive ? answered( widths ) : sampledWidths );
	if ( runtimeSheets.applied > 0 ) byKind[ 'runtime-sheet' ] = runtimeSheets.applied;
	if ( runtimeSheets.pruned > 0 ) byKind[ 'runtime-fitted' ] = runtimeSheets.pruned;

	foldVerifiedKinds( byKind, learned, verification );
	// The sweep settles an undecided probe by seeing a response, or by resting
	// at every width without one.
	const undecided = response === 'undecided' && runtimeSheets.applied === 0 && widthTimings.some( timing => timing.rest.unanswered ) &&
		[ ...observations ].every( entry => constantAcross( new Map( [ entry ] ), entry[ 1 ].length, moving ) );

	emitTiming( tagged );
	return {
		applied: learned.length - verification.frozen - verification.frozenWidths.length + runtimeSheets.applied,
		unmodelled: unmodelled + verification.frozen + verification.frozenWidths.length + runtimeSheets.unmodelled,
		breakpoints: [ ...breakpoints ].sort( ( a, b ) => a - b ),
		canvasFloor,
		byKind,
		sampledWidths: [ ...sampledWidths ].sort( ( a, b ) => a - b ),
		...( lostWidths.length > 0 ? { lostWidths: lostWidths.sort( ( a, b ) => a - b ) } : {} ),
		...( unstableWidths.size > 0 ? { unstableWidths: [ ...unstableWidths ].sort( ( a, b ) => a - b ) } : {} ),
		...( undecided ? { undecided } : {} ),
	};
}

/**
 * Run `read` again, once, when its answer was lost to an evaluate bound.
 *
 * A renderer starved by its host misses a bound and answers moments later; the
 * page did nothing wrong and its viewport is still in place. A page that does
 * not answer within the recovery bound is not retried: that error is not an
 * evaluate timeout, so it ends the sweep instead of counting as one lost width.
 */
async function retryLostAnswer< T >( page: Page, read: () => Promise< T > ): Promise< T > {
	try {
		return await read();
	} catch ( error ) {
		const { isEvaluateTimeout, pageResponds } = await import( './page-helpers.js' );
		if ( ! isEvaluateTimeout( error ) ) throw error; // failure-class: operational
		// failure-class: operational
		if ( ! await pageResponds( page, RECOVERY_BOUND_MS ) ) throw new Error( `page did not answer within ${ RECOVERY_BOUND_MS }ms after an ${ ( error as Error ).message }` );
		return await read();
	}
}

/** Inline lengths a runtime may derive from the viewport height. */
const VIEWPORT_HEIGHT_PROPERTIES = [ 'height', 'max-height', 'min-height' ] as const;
/** Holds height-probe samples privately until the lift; removed after. */
const VIEWPORT_HEIGHT_ATTRIBUTE = 'data-blocks-engine-capture-viewport-height';
const VIEWPORT_HEIGHT_LIFTED_ATTRIBUTE = 'data-blocks-engine-capture-viewport-height-lifted';
/** How far the probe moves the viewport height; any distinct height proves the relation. */
export const VIEWPORT_HEIGHT_PROBE_PX = 137;

/**
 * Express runtime height-dependent inline lengths as affine viewport CSS.
 *
 * The width sweep holds height constant, so it cannot learn these lengths.
 * Probe runtime-written lengths only on viewport-reactive pages (alongside
 * the existing full-height candidates). Style mutations and a changed value
 * at fixed width establish height reactivity; only then does a second height
 * supplies a second live sample. The restored source baseline must match its
 * initial value within 1px. Its inline bytes may be a normalized rest pose,
 * so derive the slope from the two live probes, not from that rest pose.
 * Unchanged lengths stay on the width-learned path.
 *
 * Returns the number of declarations rewritten.
 */
async function liftViewportHeights( page: Page, settleMs: number ): Promise< number > {
	const original = page.viewportSize();
	if ( ! original ) return 0;
	const properties = [ ...VIEWPORT_HEIGHT_PROPERTIES ];
	const marks = await page.evaluate( markViewportHeightCandidates, { attribute: VIEWPORT_HEIGHT_ATTRIBUTE, properties, key: RUNTIME_STYLE_WRITES_KEY, release: FLUID_RELEASE_ATTRIBUTE } );
	if ( marks.length === 0 ) return 0;
	// Probe samples per candidate mark, refined in Node between the probes.
	const samples = new Map< string, ViewportHeightSample[] >( marks.map( ( { index, marks: entries } ) => [ index, entries ] ) );
	const read = ( endProbe: boolean ) => page.evaluate( collectViewportHeightFacts, { attribute: VIEWPORT_HEIGHT_ATTRIBUTE, properties, key: RUNTIME_STYLE_WRITES_KEY, endProbe } );
	const refine = ( facts: ViewportHeightFacts, step: typeof followViewportHeightProbe ) => {
		let count = 0;
		for ( const element of facts.elements ) {
			const followed = step( samples.get( element.index ) ?? [], element, facts.height );
			samples.set( element.index, followed );
			count += followed.length;
		}
		return count;
	};
	let proven = false;
	let lifted = 0;
	try {
		// Learned authority pins the declarations it fitted at the capture width;
		// release them so the runtime may answer the probe, as it would in the source.
		await page.evaluate( key => {
			( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( key ) ]?.heightProbe( true );
		}, RUNTIME_STYLE_WRITES_KEY );
		await resizeViewport( page, { width: original.width, height: original.height + VIEWPORT_HEIGHT_PROBE_PX } );
		await settleFluidProbe( page, settleMs );
		// Only style mutations during this height-only resize constitute evidence.
		if ( refine( await read( true ), followViewportHeightProbe ) > 0 ) {
			await resizeViewport( page, { width: original.width, height: original.height + 2 * VIEWPORT_HEIGHT_PROBE_PX } );
			await settleFluidProbe( page, settleMs );
			refine( await read( false ), fitViewportHeightProbe );
		}
		proven = true;
	} finally {
		await resizeViewport( page, original );
		await settleFluidProbe( page, settleMs );
		// The runtime restored the capture height; each lift must still match it.
		const facts = proven ? await read( false ) : null;
		const lifts = facts ? facts.elements.flatMap( element => viewportHeightLifts( samples.get( element.index ) ?? [], element, facts.height ) ) : [];
		lifted = await page.evaluate( applyViewportHeightLifts, {
			attribute: VIEWPORT_HEIGHT_ATTRIBUTE, release: FLUID_RELEASE_ATTRIBUTE, liftedAttribute: VIEWPORT_HEIGHT_LIFTED_ATTRIBUTE, lifts,
		} );
	}
	return lifted;
}

/**
 * Resize with the viewport-work tracker armed, so the timeouts the resize
 * schedules are pending until `waitForRestGeometry` observes them run.
 */
async function resizeViewport( page: Page, size: { width: number; height: number } ): Promise< void > {
	// A document without the tracker still resizes; its probe settle falls back.
	await page.evaluate( key => ( window as unknown as Record< symbol, ViewportWork | undefined > )[ Symbol.for( key ) ]?.arm(), VIEWPORT_WORK_KEY );
	await page.setViewportSize( size );
}

/**
 * One per-width readiness contract: observe resize, lazy work, and at-top rest.
 *
 * Scroll-linked chrome (a header that shrinks once the page is scrolled)
 * re-expands after the sweep returns to the top on the source's own schedule,
 * and the runtime rewrites the geometry that depends on it as it goes.
 * Sampling mid-transition teaches the fitter the scrolled state, which is not
 * the state the copy renders. Watch exactly what is sampled: rest is 200 ms of
 * unchanged geometry, checked every 16 ms, once no timeout the resize or scroll
 * scheduled is still pending (see viewport-work.ts). A debounced resize handler is
 * waited for because its timeout is pending, not because a fixed window
 * happens to outlast it. The quiet window also covers frame-driven refits and
 * intermittently updated motion (such as a 150 ms animation timer). The bound
 * keeps a perpetually animating page from stalling the sweep.
 *
 * Sampled widths share one sweep: the first width's scroll-through visits the
 * document end to end, and a later width can only reach lazy work the earlier
 * sweep missed when the document grew past it or an image that may load newly
 * entered the render tree — both of which the rest loop below observes and
 * re-sweeps. So a width reuses the previous sweep when its document sits
 * inside the swept extent and its pending-image set has no new work, instead
 * of paying a full scroll-through at every width. Entrance replay still
 * sweeps for its own sake: its scroll-through is the point.
 *
 * The swept extent is the captured document's. A sweep that reaches an
 * infinite feed's load trigger appends more of that feed; the appended run is
 * not growth, so it is never chased, never re-swept, and later sweeps stop at
 * the captured end instead of triggering the feed again.
 */
async function waitForRestGeometry( page: Page, baseline: Awaited<ReturnType<typeof captureFluidBaseline>>, settleMs = 0, lazy = false, properties: readonly string[] = LEARNABLE_PROPERTIES, reuseSweep = false ): Promise< FluidRestOutcome > {
	const { withEvaluateTimeout, installImageReachability } = await import( './page-helpers.js' );
	const reachabilityKey = await installImageReachability( page );
	// Helpers and the rest loop run in the page (`fluid-capture-facts.ts`);
	// whether to reuse the previous sweep is decided here between evaluates.
	return await withEvaluateTimeout( ( async () => {
		await baseline.evaluate( beginFluidRest, { attribute: ID_ATTRIBUTE, properties: [ ...properties ], reachabilityKey, workKey: VIEWPORT_WORK_KEY, timing: FLUID_REST_TIMING } );
		await baseline.evaluate( installFluidRestContent );
		const start = await baseline.evaluate( readFluidRestStart );
		const reuse = reuseFluidSweep( { lazy, reuseSweep, start } );
		return fluidRestOutcome( await baseline.evaluate( awaitFluidRest, { reuse, lazy, settleMs } ), reuse );
	} )(), 25_000 + settleMs );
}


/**
 * Visit `widths` with the same armed resize and probe settle as the sweep's
 * pre-checks, read each through `onWidth`, then return to `original`. For
 * read-only observations at widths a sweep that learned nothing skipped.
 */
export async function visitWidths( page: Page, widths: readonly number[], original: { width: number; height: number }, settleMs: number, onWidth: ( width: number ) => Promise< void > ): Promise< void > {
	if ( ! widths.length ) return;
	try {
		for ( const width of widths ) {
			await resizeViewport( page, { width, height: original.height } );
			await settleFluidProbe( page, settleMs );
			await onWidth( width ).catch( orElse( undefined ) );
		}
	} finally {
		await resizeViewport( page, original );
		await settleFluidProbe( page, settleMs );
	}
}

/** Quiet window of the previous probe settle; outlasts common 250–500 ms resize debounces. */
export const PROBE_QUIET_MS = 600;

/**
 * Probes retain mutation/animation evidence and wait for attributed debounces.
 *
 * When that readiness cannot be proven (the tracked work never drains, the
 * evaluate times out, or animation never quiets) the probe falls back to the
 * previous settle: a quiet window that outlasts common resize debounces. A
 * probe that cannot settle its own way is never a reason to drop the model.
 *
 * `moving` means the resize work ran but unrelated motion never quieted: the
 * page answered. `fallback` means the work was not seen to finish, so an
 * unchanged page there is not evidence of constant geometry.
 */
export async function settleFluidProbe( page: Page, settleMs: number ): Promise< 'tracked' | 'moving' | 'fallback' > {
	const { settleDocument, withEvaluateTimeout } = await import( './page-helpers.js' );
	const drained = await withEvaluateTimeout( page.evaluate( async key => {
		const work = ( window as unknown as Record< symbol, ViewportWork | undefined > )[ Symbol.for( key ) ];
		if ( ! work ) return false;
		await work.release();
		const deadline = Date.now() + 3500;
		while ( work.pending() > 0 && Date.now() < deadline ) await work.sleep( 16 );
		return work.pending() === 0;
	}, VIEWPORT_WORK_KEY ), 8000 ).catch( orElse( false ) );
	if ( drained && ( await settleDocument( page, 'fluid-probe', { quietMs: 200, timeoutMs: settleMs + 3500, animations: true } ) ).reason === 'quiet' ) return 'tracked';
	await settleDocument( page, 'fluid-probe', { quietMs: PROBE_QUIET_MS, timeoutMs: settleMs + 3500 } );
	return drained ? 'moving' : 'fallback';
}

/** What the width probe learned. `undecided`: no response seen, but the page's resize work did not finish in time. */
type WidthResponse = 'constant' | 'varies' | 'undecided';

/**
 * Whether every tagged inline declaration is the same at every width.
 * Anything but `constant` is swept.
 *
 * Only script can change an inline declaration, so a declaration that no script
 * wrote at load is constant unless a viewport change makes script rewrite it.
 * Without any viewport-reactive registration that cannot happen, and the sweep
 * is skipped without resizing. With one (analytics libraries commonly listen
 * for resize), the narrowest and widest sweep widths are probed: when neither
 * writes nor replaces a tagged element, the declarations are treated as
 * constant. A source without the runtime tracker is always swept.
 */
async function probeInlineGeometry(
	page: Page,
	baseline: Awaited<ReturnType<typeof captureFluidBaseline>>,
	widths: readonly number[],
	original: { width: number; height: number } | null,
	settleMs: number
): Promise< WidthResponse > {
	const observe = () => baseline.evaluate( ( state, { key } ) => {
		const tracker = ( window as unknown as Record< symbol, { written( element: Element ): boolean; viewportReactive(): boolean } | undefined > )[ Symbol.for( key ) ];
		if ( ! tracker ) return null;
		const tagged = state.elements();
		return { count: tagged.length, written: tagged.some( element => tracker.written( element ) ), reactive: tracker.viewportReactive() };
	}, { key: RUNTIME_STYLE_WRITES_KEY } );
	// Min-height-only pages previously paid no full sampling sweeps. Test their
	// declarations with the existing cheap resize probe, even when script wrote
	// them at load, so a constant equalizer still pays no scroll/rest sweep.
	const minima = minimaOnlyLiterals( await baseline.evaluate( collectFluidInlineFacts ) );
	const before = await observe();
	if ( minima === null && ( before === null || before.written ) ) return 'varies';
	// Probe writes and replacements after tracked resize work has finished.
	if ( minima === null && ! before!.reactive ) return 'constant';
	let unchangedMinima = minima !== null;
	// A runtime-rewritten sheet is learned by the sweep even when the inline
	// geometry is constant, so the same probe reads the sheets too.
	const sheets = await sourceSheetText( page );
	let sheetsVaried = false;
	let answered = true;
	for ( const width of [ Math.min( ...widths ), Math.max( ...widths ) ] ) {
		await resizeViewport( page, { width, height: original?.height ?? 900 } );
		answered = await settleFluidProbe( page, settleMs ) !== 'fallback';
		sheetsVaried ||= await sourceSheetText( page ) !== sheets;
		if ( minima !== null ) {
			const current = await baseline.evaluate( state => state.elements().map( element => state.readGeometry( element ).literal ) );
			unchangedMinima &&= JSON.stringify( current ) === JSON.stringify( minima );
		}
		// The sweep decides now; another probe would only repeat the wait.
		if ( ! answered ) break;
	}
	if ( original ) await resizeViewport( page, original );
	answered = await settleFluidProbe( page, settleMs ) !== 'fallback' && answered;
	const after = await observe();
	const unchanged = ! sheetsVaried && ( minima !== null ? unchangedMinima : after !== null && ! after.written && after.count === before!.count );
	// A constant document is captured at this viewport without sampling, so it
	// owes the capture width what a sampled return does.
	if ( unchanged && answered ) await replayReplacedEntrances( page, baseline );
	return ! unchanged ? 'varies' : answered ? 'constant' : 'undecided';
}

/** Source stylesheet text; a runtime that rewrites a sheet per width changes it. */
const sourceSheetText = ( page: Page ) => page.evaluate( () => JSON.stringify( [ ...document.querySelectorAll( 'style' ) ]
	.filter( style => ! style.getAttributeNames().some( name => name.startsWith( 'data-blocks-engine-capture-' ) ) )
	.map( style => style.textContent ?? '' ) ) );

/**
 * Whether a runtime rewrites a source `<style>` at the width extremes on a page
 * with no inline geometry to learn. Such a sheet is learned on its own evidence;
 * a page whose script never listens to the viewport pays no resize. Anything
 * but `constant` is swept.
 */
async function probeSourceSheets(
	page: Page,
	widths: readonly number[],
	original: { width: number; height: number } | null,
	settleMs: number
): Promise< WidthResponse > {
	const reactive = await page.evaluate( key => ( window as unknown as Record< symbol, { viewportReactive(): boolean } | undefined > )[ Symbol.for( key ) ]?.viewportReactive() ?? false, RUNTIME_STYLE_WRITES_KEY );
	if ( ! reactive ) return 'constant';
	const baseline = await sourceSheetText( page );
	let response: WidthResponse = 'constant';
	for ( const width of [ Math.min( ...widths ), Math.max( ...widths ) ] ) {
		await resizeViewport( page, { width, height: original?.height ?? 900 } );
		const answered = await settleFluidProbe( page, settleMs ) !== 'fallback';
		if ( await sourceSheetText( page ) !== baseline ) response = 'varies';
		else if ( ! answered ) response = 'undecided';
		if ( response !== 'constant' ) break;
	}
	if ( original ) await resizeViewport( page, original );
	await settleFluidProbe( page, settleMs );
	return response;
}

/**
 * Replay the capture's scroll-through when the sweep away from the capture
 * viewport made the source replace content it had already rendered.
 *
 * Crossing a breakpoint can remount a subtree the source renders per width.
 * The fresh copy starts before its viewport entrance, so a reveal the
 * capture's scroll-through already played (text whose script-driven gradient
 * fills in once it is scrolled into view) is back at its transparent first
 * frame. Sweep the document as every sampled width is swept, so the copy's
 * entrance observers fire again, then let the inline-style writes they start
 * finish before the capture width is measured or serialized. A document whose
 * elements all survived the sweep kept its entrance state and pays nothing.
 */
async function replayReplacedEntrances( page: Page, baseline: Awaited<ReturnType<typeof captureFluidBaseline>>, properties: readonly string[] = LEARNABLE_PROPERTIES ): Promise< void > {
	if ( ! await baseline.evaluate( state => state.replaced() ) ) return;
	const { settleDocument } = await import( './page-helpers.js' );
	await waitForRestGeometry( page, baseline, 0, true, properties );
	await settleDocument( page, 'fluid-entrance-replay', { quietMs: 200, timeoutMs: 2_000, animations: true } );
}
