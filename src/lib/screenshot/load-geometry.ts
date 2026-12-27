/**
 * Inline geometry and root classes a source script sets once, from the load width.
 *
 * The desktop document is loaded at the capture width and serves narrower
 * widths too. A script that reads the width once writes something else, or
 * nothing, when the page is loaded narrower, and no resize shows it: fluid
 * learning only sees geometry that answers a resize.
 *
 * 1. Signal, on pages the device check already loaded: a declaration the
 *    phone-width load wrote differently from the desktop load resized to that
 *    width (`loadGeometrySignals`), or a phone-only runtime class not seen on
 *    the desktop resize ladder. A route without either loads nothing more.
 *    The check pages block images, so their values are never carried.
 * 2. Measurement, only for a new signal: fresh, complete loads at the capture
 *    width and inside the desktop document's band. A difference counts only
 *    when the wide page keeps its own value across a resize and a second
 *    narrow load repeats the first, which drops rotating and random values.
 *    A few more loads then locate the widths between which each value changes.
 * 3. Projection (`projectLoadGeometry`): the differences become width-scoped
 *    rules on the saved document. Root classes use the resize ladder's
 *    projection instead. The capture width renders as before.
 *
 * A route whose own check shows only signals another route already measured
 * reuses those rules. A route with no rendered check of its own has shown
 * nothing, so it reuses rules only from a route running the same scripts, for
 * elements with the same place, id, classes and capture-width value.
 *
 * A write confined to widths between the phone and capture widths leaves no
 * signal and is not looked for.
 */
import { load } from 'cheerio';
import type { BrowserContextOptions, Page } from 'playwright';
import { SEGMENT_ATTRIBUTE } from './fluid-capture-decisions.js';
import { LEARNED_GEOMETRY_ATTRIBUTE } from './fluid-baseline.js';
import { SEGMENT_STYLE_ATTRIBUTE } from './fluid-capture.js';
import { INITIAL_NODE_ATTRIBUTE, RELEASED_GEOMETRY_ATTRIBUTE } from './initial-document.js';
import { collectInlineGeometry, type InlineGeometryArgs, type InlineGeometryFacts } from './load-geometry-facts.js';
import { confirmedLoadRootClasses, effective, LOAD_GEOMETRY_PROPERTIES, loadGeometryCss, loadGeometrySegments, loadOnlyDifferences, loadRootClassCandidates, loadSampleWidth, nextLoadWidth, nextRootClassLoadWidth, ruleApplies, sameDeclaration, type LoadGeometryRule } from './load-geometry-decisions.js';
import { withEvaluateTimeout } from './page-helpers.js';
import { declaredRootClasses, rootClassContracts, sampleRootClassLadder, stableRootClasses, type RootClassContract, type RootClassName, type RootClassSample } from './root-class-contracts.js';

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
	rootClasses?: RootClassContract[];
}

export interface LoadGeometrySignals {
	inline: string[];
	rootClasses: RootClassName[];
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

/** Read both comparison pages before they close; only a phone-only runtime class needs a resize ladder. */
export async function loadGeometrySignals( desktop: Page, phone: Page, documents: { desktop?: string; phone?: string } ): Promise< LoadGeometrySignals > {
	const width = phone.viewportSize()?.width;
	if ( ! width ) return { inline: [], rootClasses: [] };
	let rootClasses: RootClassName[] = [];
	if ( documents.desktop !== undefined && documents.phone !== undefined ) {
		const declared = [ declaredRootClasses( documents.desktop ), declaredRootClasses( documents.phone ) ];
		const [ wide, narrow ] = await Promise.all( [ readRootClasses( desktop ), readRootClasses( phone ) ] );
		if ( loadRootClassCandidates( narrow, [ wide, ...declared ] ).length ) {
			const ladder = await sampleRootClassLadder( desktop );
			if ( ladder ) rootClasses = loadRootClassCandidates( narrow, [ wide, ...declared, ...ladder ] );
		}
	}
	const compared = await compareLoads( desktop, phone, width, false );
	const inline = compared.differences.map( ( { element, property } ) =>
		[ element, property, compared.wide[ element ]!.values[ property ]?.raw ?? '', compared.narrow[ element ]!.values[ property ]?.raw ?? '' ].join( '|' ) );
	return { inline, rootClasses };
}

const readRootClasses = ( page: Page ): Promise< RootClassSample > => withEvaluateTimeout( page.evaluate( () => ( {
	width: innerWidth, html: [ ...document.documentElement.classList ], body: [ ...document.body.classList ],
} ) ), READ_TIMEOUT_MS );

/** The code a server document runs; two documents with one runtime write alike. */
export interface SourceRuntime { scripts: readonly string[]; inlineHash: string }

export interface LoadGeometryMeasurement {
	desktop: BrowserContextOptions;
	phone: BrowserContextOptions;
	/** First width the desktop document is served at above a phone document; null when it also serves phones. */
	from: number | null;
	/** Actual export band when the document switch uses its default instead of an observed width. */
	rootClassFrom: number | null;
	/** Load the route fresh and complete; the page stays open until `release`. */
	open( options: BrowserContextOptions, identity: 'desktop' | 'mobile' ): Promise< Page >;
	/** The scripts the route's server document runs, once it has been loaded. */
	runtime(): SourceRuntime | undefined;
	release(): Promise< void >;
	stylesheetBoundaries( page: Page ): Promise< number[] >;
}

type MeasuredLoadGeometry = Pick< LoadGeometryDecision, 'rules' | 'rootClasses' >;

async function measure( args: LoadGeometryMeasurement, signals: LoadGeometrySignals, loads: number[] ): Promise< MeasuredLoadGeometry > {
	const wide = args.desktop.viewport?.width, phone = args.phone.viewport?.width;
	if ( ! wide || ! phone ) return { rules: [] };
	const narrow = loadSampleWidth( ( signals.rootClasses.length ? args.rootClassFrom : args.from ) ?? phone + 1, wide );
	if ( ! narrow ) return { rules: [] };
	const open = ( width: number, identity: 'desktop' | 'mobile' = 'desktop' ) => {
		loads.push( width );
		const options = identity === 'desktop' ? args.desktop : args.phone;
		return args.open( { ...options, viewport: { width, height: options.viewport?.height ?? 900 } }, identity );
	};
	try {
		const [ control, fresh ] = await Promise.all( [ open( wide ), open( narrow ) ] );
		const boundaries = await args.stylesheetBoundaries( control );
		const [ wideRoots, narrowRoots ] = signals.rootClasses.length
			? await Promise.all( [ stableRootClasses( control ), stableRootClasses( fresh ) ] ) : [];
		const possibleRoots = wideRoots && narrowRoots && wideRoots.width === wide && narrowRoots.width === narrow
			? signals.rootClasses.filter( ( { root, class: name } ) => narrowRoots[ root ].includes( name ) && ! wideRoots[ root ].includes( name ) ) : [];
		const compared = signals.inline.length ? await compareLoads( control, fresh, narrow, true ) : { wide: {}, narrow: {}, differences: [] };
		let resizedRoots: RootClassSample | undefined;
		if ( possibleRoots.length ) {
			if ( control.viewportSize()?.width !== narrow ) await resizeTo( control, narrow );
			resizedRoots = await stableRootClasses( control );
		}
		let differences = compared.differences;
		if ( ! differences.length && ! resizedRoots ) return { rules: [] };
		await args.release();
		const wanted = [ ...new Set( differences.map( difference => difference.element ) ) ];
		const sample = async ( width: number, roots: boolean, identity: 'desktop' | 'mobile' = 'desktop' ) => {
			const page = await open( width, identity );
			const facts = wanted.length ? await read( page, { wanted, effect: true } ) : {};
			const observed = roots ? await stableRootClasses( page ) : undefined;
			await args.release();
			return { facts, roots: observed?.width === width ? observed : undefined };
		};
		const repeated = await sample( narrow, Boolean( resizedRoots ) );
		const names = wideRoots && narrowRoots && resizedRoots?.width === narrow && repeated.roots
			? confirmedLoadRootClasses( possibleRoots, wideRoots, resizedRoots, narrowRoots, repeated.roots ) : [];
		const rootSamples = names.length ? [ narrowRoots!, wideRoots! ] : [];
		differences = differences.filter( difference => sameDeclaration( compared.narrow, repeated.facts, difference ) );
		const rules = differences.map( ( { element, property } ): LoadGeometryRule => {
			const { tag, id, classes } = compared.wide[ element ]!;
			return {
				element, tag, id, classes, property, captured: compared.wide[ element ]!.values[ property ]?.raw ?? '',
				samples: [ { width: narrow, value: effective( compared.narrow[ element ], property ) }, { width: wide, value: effective( compared.wide[ element ], property ) } ],
			};
		} ).filter( rule => rule.samples[ 0 ]!.value !== rule.samples[ 1 ]!.value );
		if ( ! rules.length && ! names.length ) return { rules };
		const add = ( width: number, facts: InlineGeometryFacts ) => {
			for ( const rule of rules ) if ( facts[ rule.element ] ) rule.samples = [ ...rule.samples, { width, value: effective( facts[ rule.element ], rule.property ) } ].sort( ( a, b ) => a.width - b.width );
		};
		// A document that also serves phones is sampled as a phone loads it.
		if ( rules.length && args.from === null ) add( phone, ( await sample( phone, false, 'mobile' ) ).facts );
		for ( let count = 0; count < BOUNDARY_LOAD_LIMIT; count++ ) {
			const rootWidth = nextRootClassLoadWidth( names, rootSamples, boundaries, args.rootClassFrom ?? phone );
			const width = rootWidth ?? nextLoadWidth( rules, boundaries );
			if ( width === undefined || ( rootWidth === undefined && loads.includes( width ) ) ) break;
			const sampleRoots = rootSamples.length > 0 && ! rootSamples.some( sample => sample.width === width );
			const loaded = await sample( width, sampleRoots );
			if ( ! rules.some( rule => rule.samples.some( sample => sample.width === width ) ) ) add( width, loaded.facts );
			if ( loaded.roots ) rootSamples.push( loaded.roots );
			else if ( sampleRoots ) rootSamples.length = 0;
		}
		const rootClasses = rootClassContracts( rootSamples ).filter( contract => names.some( name => sameRootClass( name, contract ) ) );
		return { rules, ...( rootClasses.length ? { rootClasses } : {} ) };
	} finally {
		await args.release();
	}
}

const sameRootClass = ( a: RootClassName, b: RootClassName ): boolean => a.root === b.root && a.class === b.class;
const runtimeKey = ( runtime: SourceRuntime ): string => JSON.stringify( [ runtime.scripts, runtime.inlineHash ] );

/** The run's measured load-time geometry, shared by its routes. */
export class LoadGeometryRules {
	private readonly measured: Array< { runtime?: SourceRuntime; rules: LoadGeometryRule[] } > = [];
	private readonly followed = new Set< string >();
	private readonly rootMeasurements = new Map< string, Array< { name: RootClassName; contract?: RootClassContract } > >();
	private fruitless = 0;
	private queue: Promise< unknown > = Promise.resolve();

	/** Measure a route's signals unless another route already did. One route measures at a time. */
	decide( signals: LoadGeometrySignals, args: LoadGeometryMeasurement ): Promise< LoadGeometryDecision | undefined > {
		if ( ! signals.inline.length && ! signals.rootClasses.length ) return Promise.resolve( undefined );
		const run = async (): Promise< LoadGeometryDecision > => {
			const runtime = args.runtime();
			const key = runtime && JSON.stringify( [ runtimeKey( runtime ), args.rootClassFrom, args.desktop.viewport?.width ] );
			const known = ( key && this.rootMeasurements.get( key ) ) || [];
			const rootClasses = known.flatMap( ( { name, contract } ) => contract && signals.rootClasses.some( candidate => sameRootClass( candidate, name ) ) ? [ contract ] : [] );
			const pending = signals.rootClasses.filter( name => ! known.some( entry => sameRootClass( entry.name, name ) ) );
			const newInline = signals.inline.some( signal => ! this.followed.has( signal ) );
			const reused = {
				rules: this.measured.flatMap( entry => entry.rules ).filter( rule => signals.inline.some( signal => signal.startsWith( `${ rule.element }|${ rule.property }|` ) ) ),
				...( rootClasses.length ? { rootClasses } : {} ),
			};
			if ( ! newInline && ! pending.length ) return { status: 'reused', ...reused };
			if ( this.fruitless >= FRUITLESS_LIMIT ) return { status: 'skipped', reason: `${ FRUITLESS_LIMIT } measurements in this run found no load-width geometry`, ...reused };
			for ( const signal of signals.inline ) this.followed.add( signal );
			const startedAt = Date.now();
			const loads: number[] = [];
			try {
				const measured = await measure( args, { inline: newInline ? signals.inline : [], rootClasses: pending }, loads );
				if ( key && pending.length ) this.rootMeasurements.set( key, [ ...known, ...pending.map( name => ( { name, contract: measured.rootClasses?.find( contract => sameRootClass( name, contract ) ) } ) ) ] );
				if ( measured.rules.length ) this.measured.push( { runtime: args.runtime(), rules: measured.rules } );
				if ( measured.rules.length || measured.rootClasses?.length ) this.fruitless = 0;
				else this.fruitless++;
				const carried = [ ...rootClasses, ...measured.rootClasses ?? [] ];
				return { status: 'measured', loads, ms: Date.now() - startedAt, rules: newInline ? measured.rules : reused.rules, ...( carried.length ? { rootClasses: carried } : {} ) };
			} catch ( error ) {
				// Evidence-producing: the copy keeps its capture-width geometry.
				this.fruitless++;
				return { status: 'failed', loads, ms: Date.now() - startedAt, reason: error instanceof Error ? error.message : String( error ), ...reused };
			}
		};
		const decided = this.queue.then( run );
		this.queue = decided;
		return decided;
	}

	/** Root ranges require an exact runtime and desktop band match. */
	async coveringRootClasses( runtime: SourceRuntime, from: number | null, width?: number ): Promise< RootClassContract[] > {
		await this.queue;
		const entries = this.rootMeasurements.get( JSON.stringify( [ runtimeKey( runtime ), from, width ] ) ) ?? [];
		return entries.flatMap( ( { contract } ) => contract ? [ contract ] : [] );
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
