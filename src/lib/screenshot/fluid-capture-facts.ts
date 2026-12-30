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
import type { FluidBaselineState, FluidTranslation } from './fluid-baseline-facts.js';
import type { FluidLearnedDeclaration, FluidRestStartFacts, FluidRestTiming } from './fluid-capture-decisions.js';
import type { RuntimeStyleWrites } from './runtime-style-writes.js';
import type { ViewportWork } from './viewport-work.js';

/** The live baseline state `captureFluidBaseline` installs in the page. */
export type { FluidBaselineState };

/** What one tagged element shows at one sampled width. */
export interface FluidMeasurementFacts {
	id: string;
	/** The literal `style` attribute, as the source wrote it. */
	literal: string;
	relative: boolean;
	inset: { top: number; left: number } | null;
	translation: FluidTranslation | null;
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
	/** The computed font size in pixels when the inline font size is a percentage, else null. */
	percentFontSize: number | null;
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
			percentFontSize: /%\s*$/.test( element.style.fontSize ) ? Number.parseFloat( getComputedStyle( element ).fontSize ) : null,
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
	/** The element exists and its literal transform is a translation, with at most a rotation after it. */
	translated: boolean;
	/** That rotation, when there is one. */
	rotation?: string;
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
			rotation: state.translation( id )?.rotation,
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
	// An adapter that states an element's geometry at every width owns it. A fit
	// of what the script writes while the page resizes would override it.
	for ( const element of document.querySelectorAll< HTMLElement >( '[style]:not([data-blocks-engine-capture-fluid-stated])' ) ) {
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
		// A runtime text fitter can scale a wrapper with a percentage font size
		// (`100%` at the capture width, `60%` on a phone). Its computed pixel size
		// is learnable like a pixel declaration. Only script can rewrite it.
		const carriesPercentFontSize = properties.includes( 'font-size' ) && document.scripts.length > 0 && ! blankParagraph &&
			/^\d+(?:\.\d+)?%$/.test( geometry.style.getPropertyValue( 'font-size' ).trim() );
		const carriesPixelCustomProperty = /(?:^|;)\s*--[-a-zA-Z0-9_]+\s*:\s*-?\d+(?:\.\d+)?px\s*(?:;|$)/.test( style );
		const carriesMatrixTransform = /(?:^|;)\s*transform\s*:\s*(?:matrix\(|translate(?:3d|x)?\()/i.test( style );
		const carriesAbsoluteInset = geometry.inset !== null;
		if ( ! carriesPixelSize && ! carriesPercentFontSize && ! carriesPixelCustomProperty && ! carriesMatrixTransform && ! carriesAbsoluteInset && ! /^(polygon|inset|rect)\(/.test( element.style.clipPath ) ) {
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

/** The capture-width translation of each id, or null when gone or not a translation. */
export function collectFluidTranslations( state: FluidBaselineState, ids: string[] ): Array< { id: string; translation: FluidTranslation | null } > {
	// Index the array: a legacy library can replace Array.prototype methods.
	const facts: Array< { id: string; translation: FluidTranslation | null } > = [];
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
	/** Indexes of regimes whose percentage reproduces the capture width. */
	regimes: number[];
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
	const regimes: number[] = [];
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
		if ( entry.regime !== undefined ) {
			// A shrink-to-fit parent collapses the percentage, and a capture width
			// outside its regime never matches it: both keep the viewport rules.
			const width = element.getBoundingClientRect().width;
			element.style.setProperty( entry.property, entry.regime.percentage );
			if ( Math.abs( element.getBoundingClientRect().width - width ) <= tolerance ) regimes.push( index );
		}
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
	return { reverted: revertedCount, frozen: frozenCount, frozenWidths, sampled: sampledEntries, regimes, appliedCss: entries.map( entry => entry.css ) };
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

/** What a rest wait's images show: whether each is rendered, and its source. */
export interface FluidRestContent {
	rendered: Map< HTMLImageElement, boolean >;
	sources: Map< HTMLImageElement, string >;
}

/** Runs a sweep appended to the captured document (an infinite feed's next page). */
interface FluidRestAppended { observer: MutationObserver; added: WeakSet< Node >; roots: Set< Element > }

/**
 * One rest wait's live helpers, installed on the baseline state by
 * `beginFluidRest` and `installFluidRestContent` and used by `awaitFluidRest`.
 */
export interface FluidRestRun {
	started: number;
	work: ViewportWork;
	timing: FluidRestTiming;
	/** One serialized geometry record per tagged element, keyed by its id. */
	snapshot(): Map< string, string >;
	/** Whether every element not classified perpetual kept its record; classifies new perpetual movers. */
	unchanged( before: Map< string, string >, after: Map< string, string > ): boolean;
	unreachable( image: HTMLImageElement ): boolean;
	renditionSwap( image: HTMLImageElement ): boolean;
	content(): FluidRestContent;
	observeAppended(): void;
	isAppended( node: Element ): boolean;
	capturedHeight(): number;
	offscreenLazy( image: HTMLImageElement ): boolean;
	revealedPending( current: FluidRestContent, swept: FluidRestContent ): boolean;
	sweptHeight: number;
	visitedHeight: number;
	sweptContent: FluidRestContent;
}

/** What rest records on the baseline state across this learning run's widths. */
type FluidRestState = FluidBaselineState & {
	rest?: FluidRestRun;
	movingTransforms?: Set< string >;
	perpetual?: Set< string >;
	appended?: FluidRestAppended;
	swept?: { height: number; content: FluidRestContent | null };
	stuckImages?: Map< HTMLImageElement, string >;
};

/**
 * Start one rest wait: release the viewport-work tracker the preceding resize
 * armed, and install the per-element geometry snapshot and its rest test.
 */
export async function beginFluidRest(
	state: FluidBaselineState,
	{ attribute, properties, reachabilityKey, workKey, timing }: { attribute: string; properties: string[]; reachabilityKey: string; workKey: string; timing: FluidRestTiming }
): Promise< void > {
	const started = Date.now();
	const run = state as FluidRestState;
	const work = ( window as unknown as Record< symbol, ViewportWork > )[ Symbol.for( workKey ) ]!;
	// The resize that preceded this wait armed the tracker.
	await work.release();
	const unreachable = ( window as unknown as Record< symbol, ( image: HTMLImageElement ) => boolean > )[ Symbol.for( reachabilityKey ) ]!;
	// One serialized geometry record per tagged element, keyed by its id, so
	// rest can be judged per element (see `perpetual` below).
	const transforms = new Map< string, string >();
	const relaid = new Set< string >();
	const movingTransforms = run.movingTransforms ??= new Set< string >();
	const snapshot = () => {
		state.reconcile();
		return new Map( state.elements().map( element => {
			const geometry = state.readGeometry( element );
			const style = geometry.style;
			const pixel = state.pixel;
			const custom = [ ...style ].filter( property => property.startsWith( '--' ) )
				.map( property => [ property, pixel( style.getPropertyValue( property ) ) ] )
				.filter( ( [ , value ] ) => value !== null );
			const id = element.getAttribute( attribute ) ?? '';
			// Repeated authored transform reads at this unchanged viewport
			// distinguish script motion from a stable width-driven translation.
			// The first change is layout: a delayed (debounced) resize handler
			// replaces the previous width's translation once. Only a second
			// distinct transform at this viewport is motion.
			const previous = transforms.get( id );
			if ( previous !== undefined && previous !== style.transform ) {
				if ( relaid.has( id ) ) movingTransforms.add( id );
				relaid.add( id );
			}
			transforms.set( id, style.transform );
			return [ id, JSON.stringify( [ id,
				properties.map( property => pixel( style.getPropertyValue( property ) ) ), custom,
				// Keep the whole transform, not just X: scale/rotation must invalidate
				// rest even when the translation component stays unchanged.
				style.transform, style.transform ? getComputedStyle( element ).transform : null,
				style.clipPath ? `${ style.inset };clip-path:${ style.clipPath }` : style.inset, geometry.position,
				pixel( style.width ) === null ? null : geometry.parent?.clientWidth,
				pixel( style.height ) === null ? null : geometry.parent?.clientHeight ] ) ] as const;
		} ) );
	};
	// An element whose geometry keeps changing without a quiet window for
	// `perpetualMs` is running a perpetual animation (a script writing
	// transforms each frame), not settling. It can never be quiet, so it is
	// excluded from rest for the rest of this wait; every other element must
	// still be quiet. A finite transition shorter than the window settles
	// before it is classified. Classified movers persist on this learning
	// run's baseline state for its later widths: they are the same tagged
	// elements, so each width only needs its own quiet window rather than
	// re-proving the animation. A new run tags afresh and starts with no movers.
	const streaks = new Map< string, { started: number; changed: number } >();
	const perpetual = run.perpetual ??= new Set< string >();
	const unchanged = ( before: Map< string, string >, after: Map< string, string > ) => {
		let same = true;
		const now = Date.now();
		for ( const [ id, record ] of after ) {
			if ( perpetual.has( id ) ) continue;
			const prior = streaks.get( id );
			if ( before.get( id ) === record ) {
				if ( prior && now - prior.changed >= timing.quietMs ) streaks.delete( id );
				continue;
			}
			const streak = prior ?? { started: now, changed: now };
			streak.changed = now;
			streaks.set( id, streak );
			if ( now - streak.started >= timing.perpetualMs ) perpetual.add( id );
			else same = false;
		}
		for ( const id of before.keys() ) if ( ! after.has( id ) && ! perpetual.has( id ) ) same = false;
		return same;
	};
	run.rest = { started, work, timing, snapshot, unchanged, unreachable } as FluidRestRun;
}

/**
 * Install the rest wait's content helpers: image state, the captured height
 * without appended feed runs, and which pending images a sweep could reach.
 */
export function installFluidRestContent( state: FluidBaselineState ): void {
	const run = state as FluidRestState;
	const rest = run.rest!;
	// While a new rendition is pending, naturalWidth still describes the
	// loaded current request. Width descriptors take intrinsic width from
	// sizes and share an aspect ratio; unlike density or art-directed sources,
	// this swap cannot change layout and needs neither scrolling nor rest.
	rest.renditionSwap = image => image.naturalWidth > 0 &&
		! image.closest( 'picture' )?.querySelector( 'source' ) &&
		!! image.srcset.trim() && image.srcset.split( ',' ).every( candidate => /^\S+\s+[1-9]\d*w$/.test( candidate.trim() ) );
	rest.content = () => ( {
		rendered: new Map( [ ...document.images ].map( image => [ image, image.getClientRects().length > 0 ] ) ),
		sources: new Map( [ ...document.images ].map( image =>
			[ image, JSON.stringify( [ image.currentSrc, image.src, image.getAttribute( 'srcset' ) ] ) ] ) ),
	} );
	// Learning measures the captured document. A sweep that reaches an
	// infinite feed's load trigger appends more of the list it visited: new
	// elements repeating the tag of an element that was already there. Once
	// the first sweep starts, those appended runs are recorded and are not
	// learning's work: their height is not part of the extent a sweep visits
	// or a later width compares against, and their images neither reveal new
	// work nor gate rest. Content created in an empty slot or in place of
	// replaced content is not an append and stays captured.
	const recordAppended = ( records: MutationRecord[] ) => {
		const appended = run.appended!;
		for ( const record of records ) {
			for ( const node of record.addedNodes ) {
				appended.added.add( node );
				if ( ! ( node instanceof Element ) ) continue;
				let previous = node.previousElementSibling;
				while ( previous && appended.added.has( previous ) ) previous = previous.previousElementSibling;
				if ( previous && previous.tagName === node.tagName ) appended.roots.add( node );
			}
		}
	};
	rest.observeAppended = () => {
		if ( run.appended ) return;
		const observer = new MutationObserver( recordAppended );
		run.appended = { observer, added: new WeakSet(), roots: new Set() };
		observer.observe( document.documentElement, { childList: true, subtree: true } );
	};
	rest.isAppended = node => {
		const roots = run.appended?.roots;
		if ( ! roots?.size ) return false;
		for ( let current: Element | null = node; current; current = current.parentElement ) if ( roots.has( current ) ) return true;
		return false;
	};
	// The document's height without appended runs: each parent's appended
	// run spans its first to last rendered root, and runs merge where they overlap.
	rest.capturedHeight = () => {
		const height = document.documentElement.scrollHeight;
		const appended = run.appended;
		if ( ! appended ) return height;
		recordAppended( appended.observer.takeRecords() );
		const runs = new Map< Element | null, [ number, number ] >();
		for ( const root of appended.roots ) {
			if ( ! root.isConnected ) { appended.roots.delete( root ); continue; }
			if ( root.getClientRects().length === 0 ) continue;
			const box = root.getBoundingClientRect();
			const span = runs.get( root.parentElement );
			const top = box.top + window.scrollY, bottom = box.bottom + window.scrollY;
			runs.set( root.parentElement, span ? [ Math.min( span[ 0 ], top ), Math.max( span[ 1 ], bottom ) ] : [ top, bottom ] );
		}
		let excluded = 0, end = -Infinity;
		for ( const [ top, bottom ] of [ ...runs.values() ].sort( ( a, b ) => a[ 0 ] - b[ 0 ] ) ) {
			const start = Math.max( top, end );
			if ( bottom > start ) excluded += bottom - start;
			end = Math.max( end, bottom );
		}
		return Math.max( 0, Math.round( height - excluded ) );
	};
	// Only a native-lazy image outside the viewport waits for a visit. A new
	// rendition of any other image loads in place, and rest waits for it.
	rest.offscreenLazy = image => {
		if ( image.loading !== 'lazy' ) return false;
		const box = image.getBoundingClientRect();
		return box.top >= window.innerHeight || box.bottom <= 0;
	};
	// Another sweep can only reach new work when the document grew or an image
	// it may load newly entered the render tree: rendered, still pending, and
	// reachable. Nodes and images that merely toggle within the swept extent
	// (a perpetual rotator, a ticker) give a sweep nothing new to load, and
	// their geometry effect is already part of the sampled snapshot.
	rest.revealedPending = ( current, swept ) =>
		[ ...current.rendered ].some( ( [ image, rendered ] ) =>
			rendered && swept.rendered.get( image ) !== true && ! image.complete && ! rest.renditionSwap( image ) && ! rest.unreachable( image ) && ! rest.isAppended( image ) );
}

/**
 * Read where this wait starts against the previous width's sweep, for Node's
 * reuse decision.
 *
 * Two height memories with different jobs. The threshold (`sweptHeight`)
 * keeps this width's own first read: scroll-linked chrome (a header that
 * shrinks once scrolled) makes the same content shorter mid-sweep and taller
 * again at the top, so regrowth to the at-top height is not new work. The
 * visited extent only accumulates heights a sweep's steps, its return, or a
 * settled tick actually observed — never this width's first read, which can
 * predate this width's resize handler and describe the previous viewport. It
 * is what the reuse decision compares against and what the next width inherits.
 */
export function readFluidRestStart( state: FluidBaselineState ): FluidRestStartFacts {
	const run = state as FluidRestState;
	const rest = run.rest!;
	const prior = run.swept;
	rest.sweptHeight = Math.max( rest.capturedHeight(), prior?.height ?? 0 );
	rest.visitedHeight = prior?.height ?? 0;
	rest.sweptContent = rest.content();
	return {
		priorContent: !! prior?.content,
		priorHeight: prior?.height ?? null,
		capturedHeight: rest.capturedHeight(),
		revealedPending: prior?.content ? rest.revealedPending( rest.sweptContent, prior.content ) : false,
	};
}

/**
 * Sweep when Node did not reuse the previous one, then poll until the tagged
 * geometry rests at the top of the page or the budget runs out.
 *
 * The loop stays in-page: each 16 ms poll compares geometry with the poll
 * before it, and each sweep step reads the extent its own scroll just grew.
 * A round trip per poll would stretch the quiet window it measures.
 */
export async function awaitFluidRest(
	state: FluidBaselineState,
	{ reuse, lazy, settleMs }: { reuse: boolean; lazy: boolean; settleMs: number }
): Promise< { swept: boolean; ended: 'quiet' | 'deadline'; unanswered: boolean } > {
	const run = state as FluidRestState;
	const rest = run.rest!;
	const { work, timing } = rest;
	let { sweptHeight, visitedHeight, sweptContent } = rest;
	let swept = false;
	let ended: 'quiet' | 'deadline' = 'deadline';
	// An image that stays pending on the same source through a whole rest
	// deadline (a poster starved behind the host's video streams, a request
	// the source never answers) will not finish during learning. Its box is
	// already what every width measured. It stops gating the later widths of
	// this learning run, as perpetual movers do. A new source gates again.
	const stuck = run.stuckImages ??= new Map();
	const sweep = async () => {
		swept = true;
		// Timeouts the sweep's scroll events schedule are viewport work too.
		work.arm();
		// A sweep runs only when this width has new work. The page sits at the
		// top when it begins. It visits the captured extent only: it re-reads
		// that extent as lazy content grows it, but never chases a feed it
		// appends to, and stops at the captured end rather than bringing the
		// appended run's own load trigger into view again.
		rest.observeAppended();
		for ( let y = window.innerHeight, extent = rest.capturedHeight(); y < extent && Date.now() - rest.started < timing.sweepBoundMs; y += window.innerHeight ) {
			const beyond = document.documentElement.scrollHeight > extent;
			window.scrollTo( { top: beyond ? Math.min( y, Math.max( 0, extent - window.innerHeight ) ) : y, left: 0, behavior: 'instant' } );
			await work.sleep( timing.sweepStepMs );
			extent = rest.capturedHeight();
			sweptHeight = Math.max( sweptHeight, extent );
			visitedHeight = Math.max( visitedHeight, extent );
		}
		window.scrollTo( { top: 0, left: 0, behavior: 'instant' } );
		sweptHeight = Math.max( sweptHeight, rest.capturedHeight() );
		visitedHeight = Math.max( visitedHeight, rest.capturedHeight() );
		// Source libraries (e.g. MooTools) replace window.Event; the document's
		// native factory still builds a real event.
		const scrolled = document.createEvent( 'Event' );
		scrolled.initEvent( 'scroll', false, false );
		window.dispatchEvent( scrolled );
		await work.release();
	};
	// A reused sweep carries its content across widths, so the guards below
	// compare against what the last sweep actually saw.
	if ( reuse ) sweptContent = run.swept!.content!;
	else if ( lazy ) await sweep();
	// The rest budget bounds a page that never rests. Additional sweeps share it.
	const deadline = Date.now() + settleMs + timing.restBudgetMs;
	let previous = rest.snapshot();
	let quietSince = Date.now();
	while ( Date.now() < deadline ) {
		// Short, untracked polling also progresses when the page stops rendering frames.
		await work.sleep( timing.pollMs );
		const currentContent = rest.content();
		const changedImages = [ ...currentContent.sources ].filter( ( [ image, source ] ) =>
			source !== sweptContent.sources.get( image ) && ! rest.renditionSwap( image ) && ! rest.isAppended( image ) );
		// `currentSrc` stays empty until the image's size is known. Its first
		// value is the load the sweep started, not a replacement to visit.
		const started = ( image: HTMLImageElement, source: string ) => {
			const [ prior, ...declared ] = JSON.parse( sweptContent.sources.get( image ) ?? '[]' );
			return prior === '' && JSON.stringify( declared ) === JSON.stringify( JSON.parse( source ).slice( 1 ) );
		};
		const currentHeight = rest.capturedHeight();
		visitedHeight = Math.max( visitedHeight, currentHeight );
		if ( lazy && ( rest.revealedPending( currentContent, sweptContent ) ||
			changedImages.some( ( [ image, source ] ) => ! image.complete && rest.offscreenLazy( image ) && ! started( image, source ) ) || currentHeight > sweptHeight ) ) {
			// Finite delayed resize/image work can introduce another offscreen
			// tail after the first sweep. Observe it before declaring readiness.
			sweptContent = currentContent;
			await sweep();
			quietSince = Date.now();
			previous = rest.snapshot();
			continue;
		}
		// An existing image's new rendition, other than a pending offscreen
		// native-lazy one, is not a load waiting for another visit. Still
		// restart at-top rest: its intrinsic size can change layout, and image
		// readiness below waits for a pending one. Pending offscreen lazy
		// replacements, revealed images and document growth retain the sweep above.
		sweptContent = currentContent;
		if ( lazy && changedImages.length ) {
			quietSince = Date.now();
			previous = rest.snapshot();
			continue;
		}
		const current = rest.snapshot();
		if ( ! rest.unchanged( previous, current ) ) quietSince = Date.now();
		previous = current;
		// A display:none device variant cannot be reached by scrolling. Its
		// pending native lazy images do not describe this width's geometry;
		// visibility is re-read above, so a later reveal invalidates the sweep.
		// Native-lazy images clipped out of view by an overflow ancestor are
		// equally unreachable by this vertical sweep.
		const imagesReady = ! lazy || [ ...document.images ].every( image => image.complete || rest.renditionSwap( image ) || image.getClientRects().length === 0 ||
			rest.unreachable( image ) || rest.isAppended( image ) || stuck.get( image ) === currentContent.sources.get( image ) );
		// Pending timeouts cover debounces. A missing tagged role can also
		// be between an unwrap and an rAF-driven refit: allow a second quiet
		// window for its replacement, without charging intact documents that wait.
		if ( Date.now() - quietSince >= timing.quietMs * ( state.missing() ? 2 : 1 ) && imagesReady && work.pending() === 0 ) {
			ended = 'quiet';
			break;
		}
	}
	if ( lazy && ended === 'deadline' ) {
		for ( const [ image, source ] of rest.content().sources ) {
			if ( ! image.complete && image.getClientRects().length > 0 && ! rest.unreachable( image ) && ! rest.isAppended( image ) ) stuck.set( image, source );
		}
	}
	// Later widths reuse this wait's visited extent and content, so what the
	// last sweep actually observed is what they compare against.
	if ( lazy ) run.swept = { height: visitedHeight, content: sweptContent };
	run.rest = undefined;
	return { swept, ended, unanswered: work.pending() > 0 };
}
