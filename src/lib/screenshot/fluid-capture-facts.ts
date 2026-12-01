// src/lib/screenshot/fluid-capture-facts.ts
//
// In-page collectors for fluid learning. Each runs as
// `baseline.evaluate( collector, arg )`: the baseline state handle is the
// receiver and the argument is plain data, so the capture probe realm (which
// resolves handles only at the top level) and plain Playwright agree.
//
// Collectors only read the live document (or drive it and restore it within
// the same task) and return plain facts. `fluid-capture-decisions.ts` turns
// those facts into observations and verdicts in Node.
//
import type { JSHandle } from 'playwright';
import type { captureFluidBaseline } from './fluid-baseline.js';
import type { FluidLearnedDeclaration } from './fluid-capture-decisions.js';
import type { RuntimeStyleWrites } from './runtime-style-writes.js';

/** The live baseline state `captureFluidBaseline` installs in the page. */
export type FluidBaselineState = Awaited< ReturnType< typeof captureFluidBaseline > > extends JSHandle< infer State > ? State : never;

/** What one tagged element shows at one sampled width. */
export interface FluidMeasurementFacts {
	id: string;
	/** The literal `style` attribute, as the source wrote it. */
	literal: string;
	relative: boolean;
	inset: { top: number; left: number } | null;
	translation: { x: number; y: number } | null;
	/** A uniform 2D scale factor, or null when the transform is anything else. */
	scale: number | null;
	/** The parent's client box, or null without a parent element. */
	parent: { width: number; height: number } | null;
	transformOrigin: string;
	/** A positive pixel minimum that, removed, leaves the box's height within 2px. */
	redundantMinHeight: boolean;
	clip: string;
	clipWidth: number;
	clipHeight: number;
}

/**
 * Read every tagged element's geometry at the current width.
 *
 * The only write is the redundant-minimum probe, which removes a positive
 * pixel `min-height`, measures, and restores the literal attribute in the same
 * task: CSSOM reserializes every declaration (`width:0` becomes `width: 0px`),
 * which later samples would read as new geometry.
 */
export function collectFluidMeasurementFacts( state: FluidBaselineState, attribute: string ): FluidMeasurementFacts[] {
	return state.elements().map( element => {
		const geometry = state.readGeometry( element );
		const scale = state.uniformScale( element );
		const parent = geometry.parent ? { width: geometry.parent.clientWidth, height: geometry.parent.clientHeight } : null;
		// An authored inline origin owns the relationship (`66% 48%`); its
		// computed px value moves with the box and would read as varying.
		const transformOrigin = element.style.transformOrigin || getComputedStyle( element ).transformOrigin;
		const rect = element.getBoundingClientRect();
		const minHeight = element.style.getPropertyValue( 'min-height' );
		let redundantMinHeight = false;
		// A zero minimum never holds a box open.
		if ( /^\s*\d*\.?\d+px\s*$/.test( minHeight ) && parseFloat( minHeight ) > 0 ) {
			const literal = element.getAttribute( 'style' )!;
			element.style.removeProperty( 'min-height' );
			redundantMinHeight = Math.abs( rect.height - element.getBoundingClientRect().height ) <= 2;
			element.setAttribute( 'style', literal );
		}
		return {
			id: element.getAttribute( attribute )!, literal: geometry.literal, relative: geometry.position === 'relative',
			inset: geometry.inset, translation: geometry.translation, scale, parent, transformOrigin, redundantMinHeight,
			clip: element.style.clipPath, clipWidth: rect.width, clipHeight: rect.height,
		};
	} );
}

/** Final capture-width state of the learned entries' owners, keyed by id. */
export interface FluidFinalGeometryFacts {
	id: string;
	/** The element exists and is relatively positioned. */
	relative: boolean;
	/** The element exists and carries a uniform 2D scale. */
	scaled: boolean;
	/** The element exists and its literal transform is a pure translation. */
	translated: boolean;
}

/** Read the capture-width transform and position of each learned owner. */
export function collectFluidFinalGeometryFacts( state: FluidBaselineState, ids: string[] ): FluidFinalGeometryFacts[] {
	// Index the array: a legacy library can replace Array.prototype methods
	// in the page's main world.
	const facts: FluidFinalGeometryFacts[] = [];
	for ( let index = 0; index < ids.length; index++ ) {
		const id = ids[ index ]!;
		const element = state.element( id );
		facts.push( {
			id,
			relative: element !== null && state.readGeometry( element ).position === 'relative',
			scaled: element !== null && state.uniformScale( element ) !== null,
			translated: state.translation( id ) !== null,
		} );
	}
	return facts;
}

/**
 * Tag every inline-styled element carrying a declaration the measurement pass
 * can learn, and bind the baseline to the tagged tree. Returns the count.
 *
 * Tagging and binding stay one task: a resize handler can replace these
 * nodes before the next browser evaluation gets a turn, so the eligibility
 * read cannot be handed to Node between them.
 */
export function tagFluidElements( state: FluidBaselineState, { attribute, properties, prefix }: { attribute: string; properties: string[]; prefix: string } ): number {
	let index = 0;
	for ( const element of document.querySelectorAll< HTMLElement >( '[style]' ) ) {
		const ignorePadding = element.hasAttribute( 'data-blocks-engine-capture-fluid-ignore-padding' );
		element.removeAttribute( 'data-blocks-engine-capture-fluid-ignore-padding' );
		// Match the declarations the measurement pass can actually learn.
		// Substring tagging of min-height/max-width and percentages paid for
		// whole sweeps without observations. Only actual pixel values qualify.
		const geometry = state.readGeometry( element );
		const style = geometry.literal;
		const blankParagraph = element.tagName === 'P' &&
			! ( element.textContent ?? '' ).replace( /[ \t\r\n]/g, '' ) &&
			! element.querySelector( ':not(br)' ) &&
			[ '::before', '::after' ].every( pseudo =>
				[ 'none', 'normal', '""', "''" ].includes( getComputedStyle( element, pseudo ).content )
			);
		const carriesPixelSize = properties.some( property =>
			// Adapters can annotate platform-owned closed-state padding without
			// teaching generic capture about their DOM or runtime.
			( property !== 'padding-top' || ! ignorePadding ) &&
			// No source scripts can rewrite an authored minimum on a static page.
			( property !== 'min-height' || document.scripts.length > 0 ) &&
			// Empty editorial paragraphs carry font formatting even though they
			// have no text/glyph to size. Retain that native CSS unchanged; explicit
			// spacer dimensions, real text and generated glyphs still qualify.
			!( property === 'font-size' && blankParagraph ) &&
			( property !== 'left' || geometry.position === 'relative' ) &&
			state.pixel( geometry.style.getPropertyValue( property ) ) !== null
		);
		const carriesPixelCustomProperty = /(?:^|;)\s*--[-a-zA-Z0-9_]+\s*:\s*-?\d+(?:\.\d+)?px\s*(?:;|$)/.test( style );
		const carriesMatrixTransform = /(?:^|;)\s*transform\s*:\s*(?:matrix\(|translate(?:3d|x)?\()/i.test( style );
		const carriesAbsoluteInset = geometry.inset !== null;
		if ( ! carriesPixelSize && ! carriesPixelCustomProperty && ! carriesMatrixTransform && ! carriesAbsoluteInset && ! /^(polygon|inset|rect)\(/.test( element.style.clipPath ) ) {
			continue;
		}
		element.setAttribute( attribute, `${ prefix }${ index++ }` );
	}
	// Bind in the tagging task: a resize handler can replace these nodes
	// before the next browser evaluation gets a turn.
	state.bind();
	return index;
}

/** Drop every tag: nothing varies, so nothing is learned. */
export function untagFluidElements( state: FluidBaselineState, attribute: string ): void {
	for ( const element of state.elements() ) element.removeAttribute( attribute );
}

/** One tagged element's computed position. */
export interface FluidPositionFacts {
	id: string;
	position: string;
}

/** Read each tagged element's computed position. */
export function collectFluidPositionFacts( state: FluidBaselineState, attribute: string ): FluidPositionFacts[] {
	return state.elements().map( element => ( { id: element.getAttribute( attribute )!, position: state.readGeometry( element ).position } ) );
}

/** Tagged ids grouped by shared parent element, in document order. */
export function collectFluidSiblingGroups( state: FluidBaselineState, attribute: string ): string[][] {
	const parents = new Map<Element, string[]>();
	for ( const element of state.elements() ) {
		if ( ! element.parentElement ) continue;
		const ids = parents.get( element.parentElement ) ?? [];
		ids.push( element.getAttribute( attribute )! );
		parents.set( element.parentElement, ids );
	}
	return [ ...parents.values() ];
}

/** Elements rest classified as perpetually animated during this learning run. */
export function collectFluidPerpetualIds( state: FluidBaselineState ): string[] {
	return [ ...( ( state as unknown as { perpetual?: Set< string > } ).perpetual ?? [] ) ];
}

/**
 * Tagged ids whose transform script moved: seen moving during rest, or
 * reported by the runtime style-write tracker. The tracker's answers join the
 * run's record on the baseline state.
 */
export function collectFluidMovingTransforms( state: FluidBaselineState, { attribute, key }: { attribute: string; key: string } ): string[] {
	const tracker = ( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( key ) ];
	const moving = ( state as unknown as { movingTransforms?: Set< string > } ).movingTransforms ?? new Set< string >();
	for ( const element of state.elements() ) if ( tracker?.movingTransform( element ) ) moving.add( element.getAttribute( attribute )! );
	return [ ...moving ];
}

/** The capture-width pure translation of each id, or null when gone or not a translation. */
export function collectFluidTranslations( state: FluidBaselineState, ids: string[] ): Array< { id: string; translation: { x: number; y: number } | null } > {
	// Index the array: a legacy library can replace Array.prototype methods.
	const facts: Array< { id: string; translation: { x: number; y: number } | null } > = [];
	for ( let index = 0; index < ids.length; index++ ) facts.push( { id: ids[ index ]!, translation: state.translation( ids[ index ]! ) } );
	return facts;
}

/** What applying the learned declarations at the capture width kept. */
export interface FluidVerificationFacts {
	/** Container fits replaced by their viewport fallback. */
	reverted: number;
	/** Container fits that kept the runtime's pixels. */
	frozen: number;
	/** Indexes of width fits that kept the runtime's pixels. */
	frozenWidths: number[];
	/** Indexes of container fits replaced by their sampled-size rules. */
	sampled: number[];
	/** The inline value each entry now carries, by index. */
	appliedCss: string[];
}

/**
 * Apply each learned declaration and verify it against the capture width.
 *
 * Drive and measure stay one task per entry list: each verdict reads the
 * geometry the previous mutation just produced, and the next candidate
 * (fallback, sampled rules, runtime pixels) is applied only when it failed.
 */
export function applyFluidDeclarations(
	state: FluidBaselineState,
	{ segmentAttribute, entries, tolerance }: { segmentAttribute: string; entries: FluidLearnedDeclaration[]; tolerance: number }
): FluidVerificationFacts {
	let revertedCount = 0;
	let frozenCount = 0;
	const frozenWidths: number[] = [];
	const sampledEntries: number[] = [];
	// Accepted rules stay applied while later entries are measured; the
	// capture-owned stylesheet written after this loop replaces them.
	const probes: HTMLStyleElement[] = [];
	// This runs in the page's main world, where a legacy library can have
	// replaced Array.prototype methods (Prototype.js turns `entries()` into a
	// plain copy or deletes it). Index the array instead.
	for ( let index = 0; index < entries.length; index++ ) {
		const entry = entries[ index ]!;
		const element = state.element( entry.id );
		if ( ! element ) continue;
		if ( entry.segmentedCss !== null ) {
			// The rules live in a stylesheet keyed by the persistent
			// attribute, so the runtime's inline pixels must go — an
			// inline declaration would outrank them at every width.
			element.setAttribute( segmentAttribute, entry.id );
			element.style.removeProperty( entry.property );
			continue;
		}
		const axis = entry.property === 'left' ? 'x' : entry.property === 'height' ? 'height' : 'width';
		const before = element.getBoundingClientRect()[ axis ];
		const runtimeValue = element.style.getPropertyValue( entry.property );
		const runtimePriority = element.style.getPropertyPriority( entry.property );
		element.style.setProperty( entry.property, entry.css );
		if ( ! entry.containerRelative ) {
			// A fit learned outside the capture width may describe a clone's
			// transient wide state. Never replace its returned width with a
			// relationship that fails this source observation.
			if ( entry.property === 'width' && Math.abs( element.getBoundingClientRect().width - before ) > tolerance ) {
				element.style.setProperty( entry.property, runtimeValue, runtimePriority );
				entry.css = runtimeValue;
				frozenWidths.push( index );
			}
			continue;
		}

		// Verify rather than assume: a percentage only resolves against a
		// parent with a definite size on this axis. A shrink-to-fit parent
		// measures exactly its child at every sampled width, so the fit
		// looks perfect, yet the percentage then collapses it. Fall back
		// to the viewport fit, then to rules following the sampled sizes,
		// and keep the runtime's pixels only when neither is available.
		const after = element.getBoundingClientRect()[ axis ];
		if ( Math.abs( after - before ) <= tolerance ) continue;
		if ( entry.fallbackCss !== null ) {
			element.style.setProperty( entry.property, entry.fallbackCss );
			if ( Math.abs( element.getBoundingClientRect()[ axis ] - before ) <= tolerance ) {
				entry.css = entry.fallbackCss;
				revertedCount++;
				continue;
			}
		}
		if ( entry.sampledCss !== null ) {
			// Held to the same verification: the rules must reproduce
			// the capture width's size before they replace its pixels.
			const probe = document.createElement( 'style' );
			probe.textContent = entry.sampledCss;
			document.head.appendChild( probe );
			const hadSegment = element.hasAttribute( segmentAttribute );
			element.setAttribute( segmentAttribute, entry.id );
			element.style.removeProperty( entry.property );
			const sampledSize = element.getBoundingClientRect()[ axis ];
			if ( Math.abs( sampledSize - before ) <= tolerance ) {
				probes.push( probe );
				entry.segmentedCss = entry.sampledCss;
				sampledEntries.push( index );
				continue;
			}
			probe.remove();
			if ( ! hadSegment ) element.removeAttribute( segmentAttribute );
		}
		element.style.setProperty( entry.property, runtimeValue, runtimePriority );
		entry.css = runtimeValue;
		frozenCount++;
	}
	for ( const probe of probes ) probe.remove();
	return { reverted: revertedCount, frozen: frozenCount, frozenWidths, sampled: sampledEntries, appliedCss: entries.map( entry => entry.css ) };
}

/** One inline length marked as a viewport-height candidate, at the capture height. */
export interface ViewportHeightMark {
	property: string;
	initial: number;
	height: number;
}

/**
 * Mark inline lengths a runtime may derive from the viewport height: a pixel
 * value equal to the viewport height, or (on a viewport-reactive page) one the
 * runtime wrote. Each candidate's mark is its index; its release marker lets
 * the runtime answer the probe. Returns the marks by index.
 *
 * Marking stays with its read: the runtime-write tracker answers for the live
 * element, and the mark binds that element for the probes that follow.
 */
export function markViewportHeightCandidates(
	{ attribute, properties, key, release }: { attribute: string; properties: string[]; key: string; release: string }
): Array< { index: string; marks: ViewportHeightMark[] } > {
	const tracker = ( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( key ) ];
	const candidates: Array< { index: string; marks: ViewportHeightMark[] } > = [];
	for ( const element of document.querySelectorAll< HTMLElement >( '[style]' ) ) {
		const matched = properties.filter( property => {
			const value = /^(-?\d+(?:\.\d+)?)px$/.exec( element.style.getPropertyValue( property ).trim() );
			return value !== null && ( Math.abs( Number( value[ 1 ] ) - window.innerHeight ) <= 1 ||
				( tracker?.viewportReactive() && tracker.written( element ) ) );
		} );
		if ( ! matched.length ) continue;
		const index = String( candidates.length );
		candidates.push( { index, marks: matched.map( property => ( {
			property, initial: parseFloat( element.style.getPropertyValue( property ) ), height: innerHeight,
		} ) ) } );
		element.setAttribute( attribute, index );
		element.setAttribute( release, matched.join( ' ' ) );
	}
	return candidates;
}

/** The marked candidates' current inline lengths at the current viewport height. */
export interface ViewportHeightFacts {
	height: number;
	elements: Array< {
		index: string;
		/** The style-write tracker saw this element change during the height probe (true without a tracker). */
		changed: boolean;
		/** Trimmed inline value per probed property. */
		values: Record< string, string >;
	} >;
}

/**
 * Read the marked candidates' inline lengths. With `endProbe`, also end the
 * tracker's height probe and report which candidates it saw change.
 */
export function collectViewportHeightFacts(
	{ attribute, properties, key, endProbe }: { attribute: string; properties: string[]; key: string; endProbe: boolean }
): ViewportHeightFacts {
	const changed = endProbe ? ( window as unknown as Record< symbol, RuntimeStyleWrites | undefined > )[ Symbol.for( key ) ]?.heightProbe( false ) : undefined;
	const elements: ViewportHeightFacts['elements'] = [];
	for ( const element of document.querySelectorAll< HTMLElement >( `[${ attribute }]` ) ) {
		const values: Record< string, string > = {};
		for ( const property of properties ) values[ property ] = element.style.getPropertyValue( property ).trim();
		elements.push( { index: element.getAttribute( attribute )!, changed: ! changed || changed.includes( element ), values } );
	}
	return { height: innerHeight, elements };
}

/**
 * Write each lifted length onto its marked candidate, keeping the declared
 * priority, then drop every candidate and release marker. Returns the count.
 */
export async function applyViewportHeightLifts(
	{ attribute, release, liftedAttribute, lifts }: { attribute: string; release: string; liftedAttribute: string; lifts: Array< { index: string; property: string; css: string } > }
): Promise< number > {
	let count = 0;
	const elements = [ ...document.querySelectorAll< HTMLElement >( `[${ attribute }]` ) ];
	for ( let at = 0; at < lifts.length; at++ ) {
		const { index, property, css } = lifts[ at ]!;
		for ( const element of elements ) {
			if ( element.getAttribute( attribute ) !== index ) continue;
			element.style.setProperty( property, css, element.style.getPropertyPriority( property ) );
			element.setAttribute( liftedAttribute, `${ element.getAttribute( liftedAttribute ) ?? '' } ${ property }`.trim() );
			count++;
		}
	}
	// Learned authority consumes a release marker on its next observation;
	// drop any it never observed along with the candidate marks.
	await new Promise( resolve => setTimeout( resolve, 0 ) );
	for ( const element of elements ) {
		element.removeAttribute( attribute );
		element.removeAttribute( release );
	}
	return count;
}

/** One tagged element's inline declarations, as the constant-geometry probe reads them. */
export interface FluidInlineFacts {
	literal: string;
	/** Inline properties whose value is a pixel length. */
	pixelProperties: string[];
	translated: boolean;
	inset: boolean;
}

/** Read every tagged element's inline pixel declarations. */
export function collectFluidInlineFacts( state: FluidBaselineState ): FluidInlineFacts[] {
	return state.elements().map( element => {
		const geometry = state.readGeometry( element );
		return {
			literal: geometry.literal,
			pixelProperties: [ ...geometry.style ].filter( property => state.pixel( geometry.style.getPropertyValue( property ) ) !== null ),
			translated: geometry.translation !== null,
			inset: geometry.inset !== null,
		};
	} );
}
