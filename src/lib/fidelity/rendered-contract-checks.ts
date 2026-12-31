import type { FidelityCheckResult } from './checks.js';
import { imageGeometry, matchImagesAndIcons, ambiguousRenderedImages, subjectDrawnElsewhere, IMAGE_SIZE_TOLERANCE_PX } from './score.js';
import type { LayoutObservation, RenderedImage, RenderedTextStyle, VisibleEmbed } from './score.js';
import { pairEmbeds, sameEmbedSize } from './embeds.js';

export { IMAGE_SIZE_TOLERANCE_PX } from './score.js';
export const IMAGE_POSITION_TOLERANCE_PX = 8;
/** Builders give the same icon click areas of different sizes, so their middles may differ more than an image's. */
export const MENU_BUTTON_POSITION_TOLERANCE_PX = 24;
export const TYPOGRAPHY_METRIC_TOLERANCE_PX = 1;
export const TYPOGRAPHY_COVERAGE_FLOOR = 0.8;
export const MOTION_COVERAGE_FLOOR = 0.8;

type PlacedBox = Pick< RenderedImage, 'x' | 'y' | 'width' | 'height' | 'fixedViewport' >;

/**
 * How far a matched image moved along one axis. A phone lays fixed boxes out in
 * a viewport that grows with a page wider than the screen, so a button at the
 * bottom of the screen has another distance from the top once the copy keeps a
 * wide table inside its column. A fixed image is where it was when it keeps its
 * distance from either edge.
 */
function offset( source: PlacedBox, candidate: PlacedBox, start: 'x' | 'y', size: 'width' | 'height' ): number {
	const fromStart = Math.abs( source[ start ] - candidate[ start ] );
	if ( ! source.fixedViewport || ! candidate.fixedViewport ) return fromStart;
	const toEnd = ( image: PlacedBox ) => ( image.fixedViewport?.[ size ] ?? 0 ) - image[ start ] - image[ size ];
	return Math.min( fromStart, Math.abs( toEnd( source ) - toEnd( candidate ) ) );
}

export function checkImageGeometry(
	source: LayoutObservation,
	candidate: LayoutObservation
): FidelityCheckResult {
	const leftImages = imageGeometry( source, candidate ).images;
	const rightImages = imageGeometry( candidate, source ).images;
	if ( ambiguousRenderedImages( leftImages, rightImages ).length ) return { failures: [ 'image correspondence unproven: repeated media has no unique match' ] };
	const { pairs, iconPairs } = matchImagesAndIcons( { ...source, images: leftImages }, { ...candidate, images: rightImages } );
	const moved = [ ...pairs, ...iconPairs ].filter( ( pair ) => {
		const { source: left, candidate: right } = pair;
		return (
			offset( left, right, 'x', 'width' ) > IMAGE_POSITION_TOLERANCE_PX ||
			offset( left, right, 'y', 'height' ) > IMAGE_POSITION_TOLERANCE_PX ||
			Math.abs( left.width - right.width ) > IMAGE_SIZE_TOLERANCE_PX ||
			Math.abs( left.height - right.height ) > IMAGE_SIZE_TOLERANCE_PX
		);
	} );
	const redrawn = pairs.filter( pair => ! moved.includes( pair ) && subjectDrawnElsewhere( pair.source, pair.candidate ) );
	if ( moved.length === 0 && redrawn.length === 0 ) return {};

	return {
		failures: [
			...( moved.length ? [ `image geometry differs for ${ moved.length } matched image(s): ${ moved
				.slice( 0, 3 )
				.map( ( { source: left, candidate: right } ) =>
					`${ left.key } source ${ left.width }x${ left.height } at (${ left.x },${ left.y }), copy ${ right.width }x${ right.height } at (${ right.x },${ right.y })`
				)
				.join( '; ' ) }` ] : [] ),
			...( redrawn.length ? [ `image geometry differs inside ${ redrawn.length } matched image box(es), picture drawn at another size or place: ${ redrawn
				.slice( 0, 3 )
				.map( ( { source: { key, x, y, subject: left }, candidate: { subject: right } } ) =>
					`${ key } at (${ x },${ y }) source ${ left!.width }x${ left!.height } at +${ left!.x },+${ left!.y }, copy ${ right!.width }x${ right!.height } at +${ right!.x },+${ right!.y }`
				)
				.join( '; ' ) }` ] : [] ),
		],
	};
}

/**
 * A visitor at this width needs the menu button, and its few thin bars are too
 * small for the pixel comparison to notice.
 */
export function checkMenuButton( source: LayoutObservation, candidate: LayoutObservation ): FidelityCheckResult {
	if ( ! candidate.menuButtons ) return {};
	const middle = ( box: { x: number; y: number; width: number; height: number } ) => [ box.x + box.width / 2, box.y + box.height / 2 ] as const;
	const at = ( box: { x: number; y: number } ) => `(${ box.x },${ box.y })`;
	const unused = [ ...candidate.menuButtons ];
	const failures: string[] = [];
	for ( const button of source.menuButtons ?? [] ) {
		const [ x, y ] = middle( button );
		const offset = ( box: typeof button ) => Math.max( Math.abs( middle( box )[ 0 ] - x ), Math.abs( middle( box )[ 1 ] - y ) );
		const nearest = unused.sort( ( left, right ) => offset( left ) - offset( right ) ).shift();
		if ( ! nearest ) failures.push( `menu button missing: source shows one at ${ at( button ) }` );
		else if ( offset( nearest ) > MENU_BUTTON_POSITION_TOLERANCE_PX ) failures.push( `menu button moved: source at ${ at( button ) }, copy at ${ at( nearest ) }` );
	}
	return { failures };
}

/**
 * A frame a visitor sees on the source and not on the copy: a map, a player, a
 * form from another site. Neither text nor pictures show it is gone, and the
 * frozen picture can hold a blank box there too, because a provider may not
 * draw while the page is photographed. So this asks only whether a frame is
 * there, at its size.
 *
 * What the source hides, or a consent manager keeps out, is not in its
 * observation and is not expected. A note, a text, a player or a form that the
 * capture put in the frame's place is a stand-in, not a loss.
 */
export function checkEmbeds( source: LayoutObservation, candidate: LayoutObservation, live?: LayoutObservation ): FidelityCheckResult {
	if ( ! candidate.embeds ) return {};
	const at = ( box: VisibleEmbed ) => `${ box.width }x${ box.height } at (${ box.x },${ box.y })`;
	const named = ( embed: VisibleEmbed ) => `${ at( embed ) } from ${ embed.host }`;
	const failures: string[] = [], notes: string[] = [];
	const { pairs, missing, replaced } = pairEmbeds( source, candidate );
	for ( const embed of missing ) failures.push( `embed missing: source shows ${ named( embed ) }` );
	for ( const [ embed, copy ] of pairs ) if ( ! sameEmbedSize( embed, copy ) ) failures.push( `embed size differs: source ${ named( embed ) }, copy ${ at( copy ) }` );
	for ( const [ embed, kind ] of replaced ) notes.push( `embed ${ named( embed ) } is a ${ kind } in the copy` );
	// The captured copy cannot say what it lost itself; the live page can.
	if ( live && source.embeds ) {
		const captured = pairEmbeds( live, source );
		const shown = new Set( pairEmbeds( live, candidate ).pairs.map( ( [ embed ] ) => embed ) );
		for ( const embed of captured.missing ) if ( ! shown.has( embed ) ) failures.push( `captured embed missing: live page shows ${ named( embed ) }, the capture does not` );
	}
	return { ...( failures.length ? { failures } : {} ), ...( notes.length ? { notes } : {} ) };
}

/**
 * Layout drift that content checks cannot see: a page that renders shorter,
 * text runs that moved, and CSS background boxes the copy paints at another
 * size. A source background is matched by box against any painted image box
 * in the copy, background or `<img>`, because a copy may render it either way.
 *
 * WordPress renders every page in standards mode, so a quirks source and its
 * imported copy lay out flow by different rules; their geometry is noted, not
 * compared.
 */
export function checkLayoutGeometry(
	source: LayoutObservation,
	candidate: LayoutObservation
): FidelityCheckResult {
	if ( source.quirks && ! candidate.quirks ) return { notes: [ 'layout geometry not compared: source renders in quirks mode, copy in standards mode' ] };
	const failures: string[] = [];
	if ( source.docHeight !== undefined && candidate.docHeight !== undefined &&
		Math.abs( source.docHeight - candidate.docHeight ) > IMAGE_POSITION_TOLERANCE_PX ) {
		failures.push( `page height ${ candidate.docHeight }px !== source ${ source.docHeight }px (Δ${ candidate.docHeight - source.docHeight })` );
	}

	const moved = matchedTextStyles( source.typography ?? [], candidate.typography ?? [] ).filter( ( { source: left, candidate: right } ) =>
		left.top !== undefined && left.left !== undefined && right.top !== undefined && right.left !== undefined && (
			Math.abs( left.top - right.top ) > IMAGE_POSITION_TOLERANCE_PX ||
			Math.abs( left.left - right.left ) > IMAGE_POSITION_TOLERANCE_PX ) );
	if ( moved.length ) {
		failures.push( `text position differs for ${ moved.length } matched text run(s): ${ moved
			.slice( 0, 3 )
			.map( ( { source: left, candidate: right } ) => `"${ left.key.slice( 0, 40 ) }" source (${ left.left },${ left.top }), copy (${ right.left },${ right.top })` )
			.join( '; ' ) }` );
	}

	const copy = imageGeometry( candidate, source );
	if ( copy.backgrounds ) {
		const painted = [ ...copy.backgrounds, ...copy.images ];
		const lost = ( imageGeometry( source, candidate ).backgrounds ?? [] ).filter( box => ! painted.some( other =>
			Math.abs( box.x - other.x ) <= IMAGE_POSITION_TOLERANCE_PX &&
			Math.abs( box.y - other.y ) <= IMAGE_POSITION_TOLERANCE_PX &&
			Math.abs( box.width - other.width ) <= IMAGE_SIZE_TOLERANCE_PX &&
			Math.abs( box.height - other.height ) <= IMAGE_SIZE_TOLERANCE_PX ) );
		if ( lost.length ) {
			failures.push( `background geometry differs for ${ lost.length } source background(s): ${ lost
				.slice( 0, 3 )
				.map( box => `${ box.width }x${ box.height } at (${ box.x },${ box.y }) has no painted box in the copy` )
				.join( '; ' ) }` );
		}
	}
	return failures.length ? { failures } : {};
}

function normalizedFamily( family: string ): string {
	return family.toLowerCase().replace( /["']/g, '' ).replace( /\s+/g, ' ' ).trim();
}

function sameFamily( source: RenderedTextStyle, candidate: RenderedTextStyle ): boolean {
	if ( normalizedFamily( source.fontFamily ) === normalizedFamily( candidate.fontFamily ) ) return true;
	// Old evidence has no primary-face proof: retain the conservative stack check.
	return source.primaryLoaded === true && candidate.primaryLoaded === true &&
		normalizedFamily( primaryFamily( source.fontFamily ) ) === normalizedFamily( primaryFamily( candidate.fontFamily ) );
}

function primaryFamily( family: string ): string {
	return family.match( /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,])+/ )?.[ 0 ].trim() ?? '';
}

function styleDistance( source: RenderedTextStyle, candidate: RenderedTextStyle ): number {
	return (
		( sameFamily( source, candidate ) ? 0 : 1000 ) +
		( source.fontWeight === candidate.fontWeight ? 0 : 100 ) +
		Math.abs( source.fontSize - candidate.fontSize ) +
		Math.abs( source.lineHeight - candidate.lineHeight ) +
		Math.abs( source.letterSpacing - candidate.letterSpacing ) +
		Math.abs( source.advance - candidate.advance )
	);
}

interface TextPair {
	source: RenderedTextStyle;
	candidate: RenderedTextStyle;
}

function matchedTextStyles(
	source: RenderedTextStyle[],
	candidate: RenderedTextStyle[]
): TextPair[] {
	const available = new Map< string, RenderedTextStyle[] >();
	for ( const style of candidate ) {
		const group = available.get( style.key ) ?? [];
		group.push( style );
		available.set( style.key, group );
	}
	const pairs: TextPair[] = [];
	for ( const style of source ) {
		const group = available.get( style.key );
		if ( ! group?.length ) continue;
		let nearest = 0;
		for ( let index = 1; index < group.length; index++ ) {
			if ( styleDistance( style, group[ index ] ) < styleDistance( style, group[ nearest ] ) ) {
				nearest = index;
			}
		}
		pairs.push( { source: style, candidate: group.splice( nearest, 1 )[ 0 ] } );
	}
	const left = [ ...available.values() ].flat();
	if ( ! left.length || pairs.length === source.length ) return pairs;
	const matched = new Set( pairs.map( pair => pair.source ) );
	return [ ...pairs, ...splitTextPairs( source, matched, candidate, new Set( left ) ) ];
}

/**
 * Two elements on one line of the source, such as a field's label and the
 * asterisk after it, can be one run in the copy. The reader sees the same
 * text, so each part is matched with its share of the whole run. The whole run
 * must hold exactly the parts' text; where it is wider or narrower than the
 * parts together, every part's advance differs by that much.
 */
function splitTextPairs( source: RenderedTextStyle[], matched: Set< RenderedTextStyle >, candidate: RenderedTextStyle[], unmatched: Set< RenderedTextStyle > ): TextPair[] {
	const letters = ( text: string ) => text.replace( /\s+/g, '' );
	const pairs: TextPair[] = [];
	for ( let start = 0; start < source.length; start++ ) {
		const first = source[ start ];
		const parts: RenderedTextStyle[] = [];
		let text = '';
		for ( let index = start; index < source.length; index++ ) {
			const part = source[ index ];
			const previous = parts.at( -1 );
			if ( matched.has( part ) || part.top === undefined || part.left === undefined || first.left === undefined ) break;
			if ( previous && ( part.top !== first.top || part.left < previous.left! + previous.advance - TYPOGRAPHY_METRIC_TOLERANCE_PX ) ) break;
			parts.push( part );
			text += letters( part.key );
			const whole = parts.length > 1 && candidate.find( run => unmatched.has( run ) && letters( run.key ) === text );
			if ( ! whole ) continue;
			unmatched.delete( whole );
			const width = part.left + part.advance - first.left;
			// `left` is rounded to a pixel on both ends of that width.
			const drift = Math.abs( whole.advance - width ) <= TYPOGRAPHY_METRIC_TOLERANCE_PX + 1 ? 0 : whole.advance - width;
			for ( const own of parts ) {
				pairs.push( { source: own, candidate: { ...whole, key: own.key, advance: own.advance + drift, left: whole.left === undefined ? undefined : whole.left + own.left! - first.left } } );
			}
			start = index;
			break;
		}
	}
	return pairs;
}

function typographyDifferences( source: RenderedTextStyle, candidate: RenderedTextStyle ): string[] {
	const differences: string[] = [];
	if ( ! sameFamily( source, candidate ) ) {
		differences.push( `family ${ candidate.fontFamily } !== ${ source.fontFamily }` );
	}
	if ( source.fontWeight !== candidate.fontWeight ) {
		differences.push( `weight ${ candidate.fontWeight } !== ${ source.fontWeight }` );
	}
	for ( const [ label, left, right ] of [
		[ 'size', source.fontSize, candidate.fontSize ],
		[ 'line-height', source.lineHeight, candidate.lineHeight ],
		[ 'letter-spacing', source.letterSpacing, candidate.letterSpacing ],
		[ 'advance', source.advance, candidate.advance ],
	] as const ) {
		if ( Math.abs( left - right ) > TYPOGRAPHY_METRIC_TOLERANCE_PX ) {
			differences.push( `${ label } ${ right }px !== ${ left }px` );
		}
	}
	if ( source.loaded && ! candidate.loaded || source.primaryLoaded === true && candidate.primaryLoaded === false ) differences.push( 'font face is not loaded' );
	return differences;
}

export function checkTypography(
	source: LayoutObservation,
	candidate: LayoutObservation
): FidelityCheckResult {
	const sourceStyles = source.typography ?? [];
	const candidateStyles = candidate.typography ?? [];
	if ( sourceStyles.length === 0 ) return {};
	if ( candidateStyles.length === 0 ) {
		return { failures: [ `typography missing for ${ sourceStyles.length } source text run(s)` ] };
	}

	const matchedStyles = matchedTextStyles( sourceStyles, candidateStyles );
	const coverage = matchedStyles.length / sourceStyles.length;
	if ( coverage < TYPOGRAPHY_COVERAGE_FLOOR ) {
		return {
			failures: [
				`typography coverage ${ matchedStyles.length } of ${ sourceStyles.length } (${ Math.round(
					coverage * 100
				) }%) is below ${ Math.round( TYPOGRAPHY_COVERAGE_FLOOR * 100 ) }%`,
			],
		};
	}

	const mismatches = matchedStyles
		.map( ( pair ) => ( { ...pair, differences: typographyDifferences( pair.source, pair.candidate ) } ) )
		.filter( ( pair ) => pair.differences.length > 0 );
	if ( mismatches.length === 0 ) return {};

	return {
		failures: [
			`typography differs for ${ mismatches.length } matched text run(s): ${ mismatches
				.slice( 0, 3 )
				.map( ( mismatch ) => `"${ mismatch.source.key.slice( 0, 40 ) }" ${ mismatch.differences.join( ', ' ) }` )
				.join( '; ' ) }`,
		],
	};
}

function matchedAnimationCount( source: string[], candidate: string[] ): number {
	const available = new Map< string, number >();
	for ( const name of candidate ) available.set( name, ( available.get( name ) ?? 0 ) + 1 );
	let matched = 0;
	for ( const name of source ) {
		const left = available.get( name ) ?? 0;
		if ( left === 0 ) continue;
		matched++;
		available.set( name, left - 1 );
	}
	return matched;
}

type MotionObservation = Pick< LayoutObservation, 'animations' | 'responsiveAnimations' | 'entranceTransitions' | 'entranceLosses' >;

export function checkMotion(
	source: MotionObservation,
	candidate: MotionObservation
): FidelityCheckResult {
	const sourceAnimations = source.animations ?? [];
	if ( candidate.entranceLosses?.length ) return { failures: candidate.entranceLosses.map( loss => `viewport animation lifecycle unproven: ${ loss }` ) };
	const candidateAnimations = candidate.animations ?? [];
	const matched = matchedAnimationCount( sourceAnimations, candidateAnimations );
	const coverage = sourceAnimations.length ? matched / sourceAnimations.length : 1;
	const sourceResponsive = source.responsiveAnimations ?? [];
	const candidateResponsive = candidate.responsiveAnimations ?? [];
	const responsiveMatched = matchedAnimationCount( sourceResponsive, candidateResponsive );
	const responsiveCoverage = sourceResponsive.length
		? responsiveMatched / sourceResponsive.length
		: 1;
	const sourceEntrances = source.entranceTransitions ?? [];
	const entranceMatched = matchedAnimationCount( sourceEntrances, candidate.entranceTransitions ?? [] );
	const entranceCoverage = sourceEntrances.length ? entranceMatched / sourceEntrances.length : 1;
	if ( coverage >= MOTION_COVERAGE_FLOOR && responsiveCoverage >= MOTION_COVERAGE_FLOOR && entranceCoverage >= MOTION_COVERAGE_FLOOR ) return {};

	return {
		failures: [
			coverage < MOTION_COVERAGE_FLOOR
				? `animation coverage ${ matched } of ${ sourceAnimations.length } (${ Math.round(
					coverage * 100
				) }%) is below ${ Math.round( MOTION_COVERAGE_FLOOR * 100 ) }%; copy played or held ${ candidateAnimations.length } finite CSS animation(s)`
				: responsiveCoverage < MOTION_COVERAGE_FLOOR ? `responsive animation coverage ${ responsiveMatched } of ${ sourceResponsive.length } (${ Math.round(
					responsiveCoverage * 100
				) }%) is below ${ Math.round( MOTION_COVERAGE_FLOOR * 100 ) }% after controlled scroll`
				: `viewport entrance transition coverage ${ entranceMatched } of ${ sourceEntrances.length } (${ Math.round( entranceCoverage * 100 ) }%) is below ${ Math.round( MOTION_COVERAGE_FLOOR * 100 ) }%`,
		],
	};
}
