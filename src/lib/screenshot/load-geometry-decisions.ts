/**
 * Verdicts for load-time inline geometry (see `load-geometry.ts`), over the
 * facts `load-geometry-facts.ts` reads. Pure; covered by a table test.
 */
import { SEGMENT_ATTRIBUTE } from './fluid-capture-decisions.js';
import { segmentedCss, type FluidModelSegment } from './fluid-model.js';
import type { InlineGeometryElement, InlineGeometryFacts } from './load-geometry-facts.js';
import type { RootClassName, RootClassSample } from './root-class-contracts.js';

/** Box geometry only: transforms, opacity and the like are animation state. */
export const LOAD_GEOMETRY_PROPERTIES: readonly string[] = [
	'top', 'right', 'bottom', 'left', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
	...[ 'margin', 'padding' ].flatMap( box => [ 'top', 'right', 'bottom', 'left' ].map( side => `${ box }-${ side }` ) ),
];

/** One declaration, and what loads at different widths wrote for it ('' for no effective inline value). */
export interface LoadGeometryRule {
	/** Where the element stands: its nearest unique id, or `body`, then its place under it. */
	element: string;
	tag: string;
	id: string;
	classes: string[];
	property: string;
	/** The inline value a load at the capture width writes; '' for none. */
	captured: string;
	samples: Array< { width: number; value: string } >;
}

const raw = ( element: InlineGeometryElement | undefined, property: string ): string => element?.values[ property ]?.raw ?? '';
export const effective = ( element: InlineGeometryElement | undefined, property: string ): string => {
	const value = element?.values[ property ];
	return ! value || value.overridden ? '' : value.raw;
};

function * declarations( ...loads: InlineGeometryFacts[] ): Generator< [ string, string ] > {
	const seen = new Set< string >();
	for ( const facts of loads ) for ( const [ key, element ] of Object.entries( facts ) ) for ( const property of Object.keys( element.values ) ) {
		const name = `${ key }|${ property }`;
		if ( seen.has( name ) ) continue;
		seen.add( name );
		yield [ key, property ];
	}
}

/**
 * Declarations a narrow load writes differently from a wide one that is only
 * resized: `wide` and `resized` are one page before and after the resize,
 * `narrow` a fresh load. A value the resize moved is resize-reactive and
 * belongs to fluid learning. Elements missing from any reading are unmatched.
 */
export function loadOnlyDifferences( wide: InlineGeometryFacts, resized: InlineGeometryFacts, narrow: InlineGeometryFacts ): Array< { element: string; property: string } > {
	return [ ...declarations( wide, narrow ) ].flatMap( ( [ element, property ] ) => {
		const [ before, after, fresh ] = [ wide[ element ], resized[ element ], narrow[ element ] ];
		if ( ! before || ! after || ! fresh || before.tag !== fresh.tag ) return [];
		return raw( before, property ) === raw( after, property ) && raw( after, property ) !== raw( fresh, property ) ? [ { element, property } ] : [];
	} );
}

/** Whether two loads at one width agree on a declaration; rotating or random values do not. */
export const sameDeclaration = ( a: InlineGeometryFacts, b: InlineGeometryFacts, { element, property }: { element: string; property: string } ): boolean =>
	Boolean( a[ element ] && b[ element ] ) && effective( a[ element ], property ) === effective( b[ element ], property );

/** Common device breakpoints, tried beside the page's own stylesheet boundaries (in `max-width` form). */
const CONVENTIONAL_BOUNDARIES = [ 480, 575, 600, 640, 767, 799, 899, 991, 1023, 1199, 1279 ];

/**
 * The next width worth loading: beside a sample at a boundary, else the middle probe-able width between two
 * neighbouring samples some declaration differs across. Undefined once every
 * change is pinned between two adjacent widths or no candidate remains.
 */
export function nextLoadWidth( rules: ReadonlyArray< Pick< LoadGeometryRule, 'samples' > >, stylesheetBoundaries: readonly number[] ): number | undefined {
	const candidates = [ ...new Set( [ ...CONVENTIONAL_BOUNDARIES, ...stylesheetBoundaries ].flatMap( width => [ width, width + 1 ] ) ) ].sort( ( a, b ) => a - b );
	for ( const { samples } of rules ) {
		for ( let index = 1; index < samples.length; index++ ) {
			const below = samples[ index - 1 ]!, above = samples[ index ]!;
			if ( below.value === above.value ) continue;
			const between = candidates.filter( width => width > below.width && width < above.width );
			// A script usually reads a boundary the page also styles: having loaded one
			// side of it, load the other before halving the rest.
			const adjacent = between.find( width => width === below.width + 1 || width === above.width - 1 );
			if ( adjacent !== undefined ) return adjacent;
			if ( between.length ) return between[ between.length >> 1 ];
		}
	}
	return undefined;
}

/** Phone-only runtime classes that never appeared on the desktop resize ladder. */
export function loadRootClassCandidates( phone: RootClassSample, desktop: ReadonlyArray< Pick< RootClassSample, 'html' | 'body' > > ): RootClassName[] {
	return ( [ 'html', 'body' ] as const ).flatMap( root => phone[ root ]
		.filter( name => desktop.every( sample => ! sample[ root ].includes( name ) ) )
		.map( name => ( { root, class: name } ) ) );
}

/** Only classes reproduced by both narrow desktop loads, but not by resizing the wide load. */
export function confirmedLoadRootClasses( candidates: readonly RootClassName[], wide: RootClassSample, resized: RootClassSample, fresh: RootClassSample, repeated: RootClassSample ): RootClassName[] {
	return candidates.filter( ( { root, class: name } ) => ! wide[ root ].includes( name ) && ! resized[ root ].includes( name )
		&& fresh[ root ].includes( name ) && repeated[ root ].includes( name ) );
}

/** Start with the next tablet width, then sample the lower edge of the band
 * and refine the upper transition. Prefer both sides of a stylesheet boundary
 * before bisecting; an adjacent pair needs no more loads.
 */
export function nextRootClassLoadWidth( names: readonly RootClassName[], observations: readonly RootClassSample[], boundaries: readonly number[], floor: number ): number | undefined {
	const samples = [ ...observations ].sort( ( a, b ) => a.width - b.width );
	if ( ! names.length || ! samples.length ) return undefined;
	if ( samples.length === 2 && samples[ 0 ]!.width < 1024 && samples[ 1 ]!.width > 1024 ) return 1024;
	if ( floor < samples[ 0 ]!.width ) return floor;
	for ( const { root, class: name } of names ) {
		const lastPresent = samples.map( sample => sample[ root ].includes( name ) ).lastIndexOf( true );
		const below = samples[ lastPresent ], above = samples[ lastPresent + 1 ];
		if ( ! below || ! above || above.width - below.width <= 1 ) continue;
		const between = ( width: number ) => width > below.width && width < above.width;
		if ( boundaries.includes( above.width - 1 ) ) return above.width - 1;
		if ( boundaries.includes( below.width ) ) return below.width + 1;
		const middle = Math.floor( ( below.width + above.width ) / 2 );
		const preferred = boundaries.map( width => width + 1 ).filter( between ).sort( ( a, b ) => Math.abs( a - middle ) - Math.abs( b - middle ) || a - b );
		return preferred[ 0 ] ?? middle;
	}
	return undefined;
}

/** The width inside the desktop document's band a fresh load samples: a common tablet width, else its middle. */
export function loadSampleWidth( from: number, capture: number ): number | undefined {
	return [ 768, 1024 ].find( width => width >= from && width < capture ) ?? ( from < capture ? ( from + capture ) >> 1 : undefined );
}

/** Whether a page's element is the one a rule was measured on. A route that showed no difference itself (`checked` false) must also repeat its classes. */
export function ruleApplies( rule: LoadGeometryRule, element: InlineGeometryElement | undefined, checked: boolean ): boolean {
	if ( ! element || element.tag !== rule.tag || element.id !== rule.id ) return false;
	// Learning moved the declaration into width-scoped rules of its own.
	if ( element.learned.includes( rule.property ) && ! raw( element, rule.property ) ) return false;
	// The captured page must hold what the measured load at its width held, or the two
	// are not one state. A constant fluid fit is that value, rounded.
	const held = raw( element, rule.property );
	const refitted = element.learned.includes( rule.property ) && /^-?[\d.]+px$/.test( held ) && /^-?[\d.]+px$/.test( rule.captured )
		&& Math.abs( Number.parseFloat( held ) - Number.parseFloat( rule.captured ) ) <= 1;
	if ( held !== rule.captured && ! refitted ) return false;
	if ( rule.tag === 'body' ) return true;
	return checked
		? ! rule.classes.length || rule.classes.some( token => element.classes.includes( token ) )
		: [ ...rule.classes ].sort().join( ' ' ) === [ ...element.classes ].sort().join( ' ' );
}

/**
 * The rule's stretches of equal value from `from` up, widest reading at the
 * capture width. A stretch ends one pixel below the first width that loaded
 * differently, as fluid segments do. The capture stretch is listed only when
 * its inline value has to move out of the style attribute (`release`): a
 * narrower load wrote nothing, and a rule cannot undo an inline value.
 */
export function loadGeometrySegments( rule: LoadGeometryRule, from: number | null ): { segments: FluidModelSegment[]; release: boolean } {
	const samples = rule.samples.filter( sample => from === null || sample.width >= from );
	const runs: Array< { value: string; minWidth: number | null; maxWidth: number | null } > = [];
	for ( const sample of samples ) {
		const last = runs.at( -1 );
		if ( last?.value === sample.value ) continue;
		if ( last ) last.maxWidth = sample.width - 1;
		runs.push( { value: sample.value, minWidth: last ? sample.width : from, maxWidth: null } );
	}
	if ( runs.length < 2 ) return { segments: [], release: false };
	const capture = runs.at( -1 )!;
	const release = capture.value !== '' && runs.some( run => run.value === '' );
	const kept = runs.filter( run => run.value !== '' && ( run !== capture || release ) );
	return { release, segments: kept.map( ( { value, minWidth, maxWidth } ) => ( { minWidth, maxWidth, model: { kind: 'constant', css: value, value: Number.parseFloat( value ) || 0 } } ) ) };
}

/** The stretches as ordinary width-scoped rules for the element's fluid segment. */
export const loadGeometryCss = ( segment: string, property: string, segments: readonly FluidModelSegment[] ): string =>
	segmentedCss( `[${ SEGMENT_ATTRIBUTE }="${ segment }"]`, property, segments );
