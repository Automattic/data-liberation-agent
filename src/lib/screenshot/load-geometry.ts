/**
 * Inline geometry a source script writes once at load, from the load width.
 *
 * The desktop document is loaded at the capture width and serves narrower
 * widths too. A script that reads the width once writes something else, or
 * nothing, when the page is loaded narrower, and no resize shows it: fluid
 * learning only sees geometry that answers a resize.
 *
 * 1. Signal, on pages the device check already loaded: a declaration the
 *    phone-width load wrote differently from the desktop load resized to that
 *    width (`loadGeometrySignals`). A route without one loads nothing more.
 *    Those pages block images, so their values are never carried.
 * 2. Measurement, only for a new signal: fresh, complete loads at the capture
 *    width and inside the desktop document's band. A difference counts only
 *    when the wide page keeps its own value across a resize and a second
 *    narrow load repeats the first, which drops rotating and random values.
 *    A few more loads then locate the widths between which each value changes.
 * 3. Projection (`projectLoadGeometry`): the differences become width-scoped
 *    rules on the saved document. The capture width renders as before.
 *
 * A route whose own check shows only signals another route already measured
 * reuses those rules. A route with no rendered check of its own has shown
 * nothing, so it reuses rules only from a route running the same scripts, for
 * elements with the same place, id, classes and capture-width value.
 *
 * An inline geometry write confined to widths between the phone and capture
 * widths leaves no signal and is not looked for here. Load-only root classes
 * have their own tablet probe in `root-class-contracts.ts`.
 */
import { load } from 'cheerio';
import type { BrowserContextOptions, Page } from 'playwright';
import { SEGMENT_ATTRIBUTE } from './fluid-capture-decisions.js';
import { LEARNED_GEOMETRY_ATTRIBUTE } from './fluid-baseline.js';
import { SEGMENT_STYLE_ATTRIBUTE } from './fluid-capture.js';
import { INITIAL_NODE_ATTRIBUTE, RELEASED_GEOMETRY_ATTRIBUTE } from './initial-document.js';
import { collectInlineGeometry, type InlineGeometryArgs, type InlineGeometryFacts } from './load-geometry-facts.js';
import { effective, LOAD_GEOMETRY_PROPERTIES, loadGeometryCss, loadGeometrySegments, loadOnlyDifferences, loadSampleWidth, nextLoadWidth, ruleApplies, sameDeclaration, type LoadGeometryRule } from './load-geometry-decisions.js';
import { withEvaluateTimeout } from './page-helpers.js';

const READ_TIMEOUT_MS = 10_000;
/** Lets a debounced resize handler answer before a value counts as unmoved. */
const RESIZE_SETTLE_MS = 800;
/** Loads spent locating where values change, beyond the ones that establish the difference. */
const BOUNDARY_LOAD_LIMIT = 6;
/** Measurements that carried nothing before the run stops following new signals. */
const FRUITLESS_LIMIT = 3;

export interface LoadGeometryDecision {
	/** `reused`: every signal was already measured on another route. `skipped`: earlier measurements carried nothing. */
	status: 'measured' | 'reused' | 'skipped' | 'failed';
	/** Widths loaded for this measurement, in load order. */
	loads?: number[];
	ms?: number;
	reason?: string;
	/** Declarations whose value depends on the load width. */
	rules: LoadGeometryRule[];
}

/** What one saved document carries, for its manifest entry. */
export interface LoadGeometryEvidence {
	carried: Array< { element: string; property: string; captured: string; ranges: Array< { minWidth: number | null; maxWidth: number | null; value: string } > } >;
}

const read = ( page: Page, options: Pick< InlineGeometryArgs, 'wanted' | 'effect' > = {} ): Promise< InlineGeometryFacts > =>
	withEvaluateTimeout( page.evaluate( collectInlineGeometry, { properties: LOAD_GEOMETRY_PROPERTIES, node: INITIAL_NODE_ATTRIBUTE, segment: SEGMENT_ATTRIBUTE, learned: LEARNED_GEOMETRY_ATTRIBUTE, ...options } ), READ_TIMEOUT_MS );

async function resizeTo( page: Page, width: number ): Promise< void > {
	await page.setViewportSize( { width, height: page.viewportSize()?.height ?? 900 } );
	await new Promise( resolve => setTimeout( resolve, RESIZE_SETTLE_MS ) );
}

/** Declarations two loads wrote differently and a resize does not explain. Resizes `wide` only when the loads differ. */
async function compareLoads( wide: Page, narrow: Page, width: number, effect: boolean ): Promise< { wide: InlineGeometryFacts; narrow: InlineGeometryFacts; differences: Array< { element: string; property: string } > } > {
	const first = await read( wide );
	const fresh = await read( narrow, { wanted: Object.keys( first ), effect } );
	const before = await read( wide, { wanted: Object.keys( fresh ), effect } );
	if ( ! loadOnlyDifferences( before, before, fresh ).length ) return { wide: before, narrow: fresh, differences: [] };
	await resizeTo( wide, width );
	const after = await read( wide, { wanted: Object.keys( { ...before, ...fresh } ) } );
	return { wide: before, narrow: fresh, differences: loadOnlyDifferences( before, after, fresh ) };
}

/** Names of the load-width differences the device check's own two pages show. Leaves `desktop` at phone width when they differ. */
export async function loadGeometrySignals( desktop: Page, phone: Page ): Promise< string[] > {
	const width = phone.viewportSize()?.width;
	if ( ! width ) return [];
	const compared = await compareLoads( desktop, phone, width, false );
	return compared.differences.map( ( { element, property } ) =>
		[ element, property, compared.wide[ element ]!.values[ property ]?.raw ?? '', compared.narrow[ element ]!.values[ property ]?.raw ?? '' ].join( '|' ) );
}

/** The code a server document runs; two documents with one runtime write alike. */
export interface SourceRuntime { scripts: readonly string[]; inlineHash: string }

export interface LoadGeometryMeasurement {
	desktop: BrowserContextOptions;
	phone: BrowserContextOptions;
	/** First width the desktop document is served at above a phone document; null when it also serves phones. */
	from: number | null;
	/** Load the route fresh and complete; the page stays open until `release`. */
	open( options: BrowserContextOptions, identity: 'desktop' | 'mobile' ): Promise< Page >;
	/** The scripts the route's server document runs, once it has been loaded. */
	runtime(): SourceRuntime | undefined;
	release(): Promise< void >;
	stylesheetBoundaries( page: Page ): Promise< number[] >;
}

async function measure( args: LoadGeometryMeasurement, loads: number[] ): Promise< LoadGeometryRule[] > {
	const wide = args.desktop.viewport?.width, phone = args.phone.viewport?.width;
	if ( ! wide || ! phone ) return [];
	const narrow = loadSampleWidth( args.from ?? phone + 1, wide );
	if ( ! narrow ) return [];
	const open = ( width: number, identity: 'desktop' | 'mobile' = 'desktop' ) => {
		loads.push( width );
		const options = identity === 'desktop' ? args.desktop : args.phone;
		return args.open( { ...options, viewport: { width, height: options.viewport?.height ?? 900 } }, identity );
	};
	try {
		const [ control, fresh ] = await Promise.all( [ open( wide ), open( narrow ) ] );
		const boundaries = await args.stylesheetBoundaries( control );
		const compared = await compareLoads( control, fresh, narrow, true );
		let differences = compared.differences;
		if ( ! differences.length ) return [];
		await args.release();
		const wanted = [ ...new Set( differences.map( difference => difference.element ) ) ];
		const sample = async ( width: number, identity: 'desktop' | 'mobile' = 'desktop' ) => {
			const facts = await read( await open( width, identity ), { wanted, effect: true } );
			await args.release();
			return facts;
		};
		const repeated = await sample( narrow );
		differences = differences.filter( difference => sameDeclaration( compared.narrow, repeated, difference ) );
		const rules = differences.map( ( { element, property } ): LoadGeometryRule => {
			const { tag, id, classes } = compared.wide[ element ]!;
			return {
				element, tag, id, classes, property, captured: compared.wide[ element ]!.values[ property ]?.raw ?? '',
				samples: [ { width: narrow, value: effective( compared.narrow[ element ], property ) }, { width: wide, value: effective( compared.wide[ element ], property ) } ],
			};
		} ).filter( rule => rule.samples[ 0 ]!.value !== rule.samples[ 1 ]!.value );
		if ( ! rules.length ) return [];
		const add = ( width: number, facts: InlineGeometryFacts ) => {
			for ( const rule of rules ) if ( facts[ rule.element ] ) rule.samples = [ ...rule.samples, { width, value: effective( facts[ rule.element ], rule.property ) } ].sort( ( a, b ) => a.width - b.width );
		};
		// A document that also serves phones is sampled as a phone loads it.
		if ( args.from === null ) add( phone, await sample( phone, 'mobile' ) );
		for ( let count = 0; count < BOUNDARY_LOAD_LIMIT; count++ ) {
			const width = nextLoadWidth( rules, boundaries );
			if ( width === undefined || loads.includes( width ) ) break;
			add( width, await sample( width ) );
		}
		return rules;
	} finally {
		await args.release();
	}
}

/** The run's measured load-time geometry, shared by its routes. */
export class LoadGeometryRules {
	private readonly measured: Array< { runtime?: SourceRuntime; rules: LoadGeometryRule[] } > = [];
	private readonly followed = new Set< string >();
	private fruitless = 0;
	private queue: Promise< unknown > = Promise.resolve();

	/** Measure a route's signals unless another route already did. One route measures at a time. */
	decide( signals: readonly string[], measurement: () => LoadGeometryMeasurement ): Promise< LoadGeometryDecision | undefined > {
		if ( ! signals.length ) return Promise.resolve( undefined );
		const run = async (): Promise< LoadGeometryDecision > => {
			if ( signals.every( signal => this.followed.has( signal ) ) ) {
				return { status: 'reused', rules: this.measured.flatMap( entry => entry.rules ).filter( rule => signals.some( signal => signal.startsWith( `${ rule.element }|${ rule.property }|` ) ) ) };
			}
			if ( this.fruitless >= FRUITLESS_LIMIT ) return { status: 'skipped', reason: `${ FRUITLESS_LIMIT } measurements in this run found no load-width geometry`, rules: [] };
			for ( const signal of signals ) this.followed.add( signal );
			const startedAt = Date.now();
			const loads: number[] = [];
			try {
				const args = measurement();
				const rules = await measure( args, loads );
				if ( rules.length ) { this.measured.push( { runtime: args.runtime(), rules } ); this.fruitless = 0; }
				else this.fruitless++;
				return { status: 'measured', loads, ms: Date.now() - startedAt, rules };
			} catch ( error ) {
				// Evidence-producing: the copy keeps its capture-width geometry.
				this.fruitless++;
				return { status: 'failed', loads, ms: Date.now() - startedAt, reason: error instanceof Error ? error.message : String( error ), rules: [] };
			}
		};
		const decided = this.queue.then( run );
		this.queue = decided;
		return decided;
	}

	/** Rules measured on a route that runs every script this one does, once measurements under way finish. */
	async covering( { scripts, inlineHash }: SourceRuntime ): Promise< LoadGeometryRule[] > {
		await this.queue;
		return this.measured.flatMap( ( { runtime, rules } ) => runtime && runtime.inlineHash === inlineHash && scripts.every( src => runtime.scripts.includes( src ) ) ? rules : [] );
	}
}

/**
 * Carry measured rules into the saved document. `initial` is the document the
 * capture saves, whose elements are found on `page` by capture's own marks.
 * `checked`: the route's own pages showed these differences.
 * The rules go into the live page's head beside the fluid ones, where nothing
 * matches them, so the saved copy and its box tree account for one stylesheet.
 */
export async function projectLoadGeometry( page: Page, initial: string, { rules, checked, from }: { rules: readonly LoadGeometryRule[]; checked: boolean; from: number | null } ): Promise< { html: string; evidence?: LoadGeometryEvidence } > {
	if ( ! rules.length ) return { html: initial };
	const facts = await read( page, { wanted: [ ...new Set( rules.map( rule => rule.element ) ) ] } );
	const $ = load( initial );
	const css: string[] = [];
	const carried: LoadGeometryEvidence[ 'carried' ] = [];
	const done = new Set< string >();
	for ( const rule of rules ) {
		const element = facts[ rule.element ];
		const name = `${ rule.element }|${ rule.property }`;
		if ( done.has( name ) || ! element?.node || ! ruleApplies( rule, element, checked ) ) continue;
		const { segments, release } = loadGeometrySegments( rule, from );
		const target = $( `[${ INITIAL_NODE_ATTRIBUTE }="${ element.node }"]` );
		if ( target.length !== 1 || ( ! segments.length && ! release ) ) continue;
		done.add( name );
		const segment = element.segment ?? target.attr( SEGMENT_ATTRIBUTE ) ?? `load-${ element.node }`;
		target.attr( SEGMENT_ATTRIBUTE, segment );
		if ( release ) {
			// Learning may have fitted the frozen value as a constant; it must not come back.
			target.attr( RELEASED_GEOMETRY_ATTRIBUTE, [ target.attr( RELEASED_GEOMETRY_ATTRIBUTE ), rule.property ].filter( Boolean ).join( ' ' ) );
			// CSSOM, not text: the declaration may be part of a shorthand.
			target.attr( 'style', await page.evaluate( ( { style, property } ) => {
				const scratch = document.createElement( 'span' );
				scratch.style.cssText = style;
				scratch.style.removeProperty( property );
				return scratch.style.cssText;
			}, { style: target.attr( 'style' ) ?? '', property: rule.property } ) );
		}
		css.push( loadGeometryCss( segment, rule.property, segments ) );
		carried.push( { element: rule.element, property: rule.property, captured: rule.captured, ranges: segments.map( ( { minWidth, maxWidth, model } ) => ( { minWidth, maxWidth, value: model.css } ) ) } );
	}
	if ( ! carried.length ) return { html: initial };
	await page.evaluate( ( { attribute, text } ) => {
		const style = document.createElement( 'style' );
		style.setAttribute( attribute, '' );
		style.textContent = text;
		document.head.appendChild( style );
	}, { attribute: SEGMENT_STYLE_ATTRIBUTE, text: css.join( '\n' ) } );
	return { html: $.html(), evidence: { carried } };
}
