// How the content of an inlined frame follows the page's width.
//
// A widget can fit its content to its frame with a script: it lays the content
// out at a fixed size and writes `transform: scale(…)`, or pixel sizes, for the
// current frame width. The copy has no frame and no script, so it would keep
// what the script wrote at the capture width.
//
// The page's own width sweeps already resize every frame. At each width they
// rest at, `observe` reads the inline geometry of the frame's elements with the
// collectors fluid learning uses for the page. `project` fits those readings
// with the same model and writes the rules into the frame's saved markup.
//
// Readings are fitted against the page's width, never the parent's: a page
// percentage is checked in the live document before it is kept, and here the
// saved markup is the only place the rule exists. An element that is missing at
// a width, or still moves there, keeps its captured geometry.
import { load } from 'cheerio';
import type { ElementHandle, Frame, JSHandle } from 'playwright';
import postcss from 'postcss';
import { orElse } from '../failure-class.js';
import { captureFluidBaseline, type FluidBaselineState } from './fluid-baseline.js';
import { DEFAULT_SWEEP_WIDTHS, ID_ATTRIBUTE, LEARNABLE_PROPERTIES, SEGMENT_STYLE_ATTRIBUTE } from './fluid-capture.js';
import { foldFluidMeasurements, fluidMeasurement, learnedSegmentedRules, learnFluidDeclarations, positionedIds, SEGMENT_ATTRIBUTE, type FluidMeasurement, type FluidObservationState } from './fluid-capture-decisions.js';
import { collectFluidMeasurementFacts, collectFluidPositionFacts, collectFluidTranslations, tagFluidElements } from './fluid-capture-facts.js';
import type { FluidTranslation } from './fluid-baseline-facts.js';
import { interpolateSamples, type GeometrySample } from './fluid-model.js';
import { withEvaluateTimeout } from './page-helpers.js';

const POLL_MS = 100;
/** How long a frame may take to answer a new width. */
const SETTLE_MS = 1_500;
const READ_TIMEOUT_MS = 8_000;

interface TrackedFrame extends FluidObservationState {
	element: ElementHandle<HTMLElement>;
	baseline: JSHandle<FluidBaselineState>;
	/** The id of the frame's root element, which carries the frame's height. */
	root: string;
	widths: number[];
	moving: Set<string>;
	positioned: ReadonlySet<string>;
	translations: ReadonlyMap<string, FluidTranslation | null>;
}

/** What a frame's elements showed at each page width. */
export type ContentFrameReadings = Pick<TrackedFrame, keyof FluidObservationState | 'widths' | 'moving' | 'positioned' | 'translations'>;

/** The learned rules written into a frame's saved markup; without readings, only the marks come off. */
export function projectFrameWidths( html: string, readings?: ContentFrameReadings ): string {
	const $ = load( html, null, false );
	const rules: string[] = [];
	if ( readings && readings.widths.length > 2 ) {
		const observations = new Map<string, GeometrySample[]>();
		for ( const [ key, samples ] of readings.observations ) {
			const id = key.slice( 0, key.indexOf( ':' ) );
			if ( samples.length < readings.widths.length || readings.moving.has( id ) || readings.redundantMinHeight.get( id ) && key.endsWith( ':min-height' ) ) continue;
			observations.set( key, interpolateSamples( samples, readings.widths, DEFAULT_SWEEP_WIDTHS ).sort( ( a, b ) => a.viewport - b.viewport ) );
		}
		const { learned } = learnFluidDeclarations( { ...readings, observations, movingTransforms: readings.moving, perpetual: readings.moving, translationCuts: new Map() } );
		for ( const entry of learned ) {
			const element = $( `[${ ID_ATTRIBUTE }="${ entry.id }"]` );
			// A constant is what the markup already says.
			if ( ! element.length || entry.kind === 'constant' ) continue;
			const style = postcss.parse( `a{${ element.attr( 'style' ) ?? '' }}` ).first as postcss.Rule;
			style.walkDecls( entry.property, declaration => { declaration.remove(); } );
			if ( entry.segmentedCss === null ) style.append( { prop: entry.property, value: entry.css } );
			else {
				element.attr( SEGMENT_ATTRIBUTE, entry.id );
				rules.push( ...learnedSegmentedRules( [ entry ] ) );
			}
			element.attr( 'style', style.nodes.map( node => `${ node.toString() };` ).join( ' ' ) );
		}
	}
	$( `[${ ID_ATTRIBUTE }]` ).removeAttr( ID_ATTRIBUTE );
	if ( rules.length ) $.root().prepend( $( '<style>' ).attr( SEGMENT_STYLE_ATTRIBUTE, '' ).text( rules.join( '\n' ) ) );
	return $.html();
}

export class ContentFrameWidths {
	private readonly frames = new Map<string, TrackedFrame>();

	constructor( private readonly document: 'desktop' | 'mobile' | 'middle' ) {}

	get size(): number { return this.frames.size; }

	/** Which of `widths` some frame has not been read at. */
	missing( widths: readonly number[] ): number[] { return widths.filter( width => [ ...this.frames.values() ].some( frame => ! frame.widths.includes( width ) ) ); }

	/** Mark a frame's inline geometry before its markup is saved, and read it at the capture width. */
	async track( id: string, frame: Frame, width: number ): Promise<void> {
		const element = await frame.frameElement() as ElementHandle<HTMLElement>;
		const prefix = `${ this.document }-frame-${ this.frames.size + 1 }-`;
		const baseline = await captureFluidBaseline( frame, ID_ATTRIBUTE );
		await baseline.evaluate( tagFluidElements, { attribute: ID_ATTRIBUTE, properties: [ ...LEARNABLE_PROPERTIES ], prefix } );
		const root = await baseline.evaluate( ( state, { attribute, fallback } ) => {
			const html = document.documentElement;
			if ( ! html.hasAttribute( attribute ) ) html.setAttribute( attribute, fallback );
			state.bind();
			return html.getAttribute( attribute )!;
		}, { attribute: ID_ATTRIBUTE, fallback: `${ prefix }root` } );
		const positions = await baseline.evaluate( collectFluidPositionFacts, ID_ATTRIBUTE );
		const translations = await baseline.evaluate( collectFluidTranslations, positions.map( position => position.id ) );
		this.frames.set( id, {
			element, baseline, root, widths: [], moving: new Set(), positioned: new Set( positionedIds( positions ) ),
			translations: new Map( translations.map( fact => [ fact.id, fact.translation ] ) ),
			observations: new Map(), redundantMinHeight: new Map(), clips: new Map(), nonRelative: new Set(),
		} );
		await this.observe( width );
	}

	/** Read every frame at a page width the sweep rests at; the first reading of a width stands. */
	async observe( width: number ): Promise<void> {
		for ( const frame of this.frames.values() ) if ( ! frame.widths.includes( width ) ) await withEvaluateTimeout( this.read( frame, width ), READ_TIMEOUT_MS ).catch( orElse( undefined ) );
	}

	private async read( frame: TrackedFrame, width: number ): Promise<void> {
		// A frame outside the viewport gets no resize event until it is shown.
		const scrolled = await frame.element.evaluateHandle( element => {
			const box = element.getBoundingClientRect();
			if ( box.bottom > 0 && box.top < innerHeight ) return [];
			const positions: Array<[ Element, number, number ]> = [];
			for ( let node: Element | null = element.parentElement; node; node = node.parentElement ) positions.push( [ node, node.scrollLeft, node.scrollTop ] );
			element.scrollIntoView( { block: 'center', behavior: 'instant' } );
			return positions;
		} );
		try {
			const measure = async () => {
				await frame.baseline.evaluate( state => state.reconcile() );
				// An element that kept moving at one width is out; waiting for it at every other would cost the route its time.
				return ( await frame.baseline.evaluate( collectFluidMeasurementFacts, ID_ATTRIBUTE ) ).filter( facts => ! frame.moving.has( facts.id ) ).map( facts => fluidMeasurement( facts, LEARNABLE_PROPERTIES ) );
			};
			const box = () => frame.element.evaluate( element => ( { width: element.clientWidth, height: element.clientHeight } ) );
			const deadline = Date.now() + SETTLE_MS;
			let last: FluidMeasurement[] = [], measured = await measure(), quiet = 0;
			// Two equal readings in a row; a script that debounces its resize answers late.
			while ( quiet < 2 && Date.now() < deadline ) {
				await new Promise( resolve => setTimeout( resolve, POLL_MS ) );
				last = measured;
				measured = await measure();
				quiet = JSON.stringify( last ) === JSON.stringify( measured ) ? quiet + 1 : 0;
			}
			const size = await box();
			// The frame has not taken its new size, so its script cannot have answered.
			if ( Math.abs( size.width - await frame.baseline.evaluate( () => innerWidth ) ) > 1 ) return;
			if ( quiet < 2 ) {
				const before = new Map( last.map( entry => [ entry.id, JSON.stringify( entry ) ] ) );
				for ( const entry of measured ) if ( before.get( entry.id ) !== JSON.stringify( entry ) ) frame.moving.add( entry.id );
			}
			foldFluidMeasurements( frame, measured.map( entry => ( {
				...entry, containers: {}, ...( entry.id === frame.root ? { values: { ...entry.values, 'min-height': size.height }, redundantMinHeight: false } : {} ),
			} ) ), width, frame.widths.length === 0 );
			frame.widths.push( width );
		} finally {
			await scrolled.evaluate( positions => { for ( const [ node, left, top ] of positions ) node.scrollTo( { left, top, behavior: 'instant' } ); } ).catch( orElse( undefined ) );
			await scrolled.dispose().catch( orElse( undefined ) );
		}
	}

	/** Each frame's saved markup with what the sweeps learned about it. */
	project( snapshots: ReadonlyMap<string, string> ): Map<string, string> {
		return new Map( [ ...snapshots ].map( ( [ id, html ] ) => [ id, projectFrameWidths( html, this.frames.get( id ) ) ] ) );
	}
}
