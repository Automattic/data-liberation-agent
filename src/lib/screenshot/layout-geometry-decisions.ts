// src/lib/screenshot/layout-geometry-decisions.ts
//
// Node decisions for layout-geometry capture. The in-page collectors in
// layout-geometry-facts.ts read wrapper structure and measure the real
// wrapper removal; everything here decides over those plain facts: which
// wrappers are eligible to simulate, whether a measured removal held, the
// identities a kept reduction is marked with, and the omission counts. No
// browser is needed to exercise it (layout-geometry-decisions.test.ts).

import type { GeometryBox, GeometryObservation } from './layout-geometry-proof.js';

/** Observations recorded per document; later candidates count as `candidate_limit`. */
export const GEOMETRY_OBSERVATION_LIMIT = 64;
/** A target with more descendants than this is not simulated. */
export const GEOMETRY_DESCENDANT_LIMIT = 200;
/** The attribute that carries a kept reduction's wrapper and target identities. */
export const GEOMETRY_IDENTITY_ATTRIBUTE = 'data-blocks-engine-capture-geometry-id';

export type GeometryOmission =
	| 'candidate_limit'
	| 'stylesheet_owner'
	| 'runtime_or_semantics_unproven'
	| 'display_unproven'
	| 'descendant_limit'
	| 'geometry_unproven'
	| 'descendant_geometry_unproven';

export type GeometryRect = GeometryBox;

/** One `div,section,article,main` under `<body>`, read in document order. */
export interface GeometryWrapperFact {
	tag: string;
	attributes: Record<string, string>;
	/** Owns a `<style>` or stylesheet `<link>`: moving it would reload the sheet. */
	ownsStylesheet: boolean;
	hasTarget: boolean;
	childCount: number;
	/** Holds a non-blank direct text node. */
	hasText: boolean;
	hasParent: boolean;
	/** Wrapper-list index of the first element child, or -1 when it is not a wrapper. */
	targetIndex: number;
	/**
	 * Read only for a single-element-child, textless wrapper that owns no
	 * stylesheet; any other wrapper is already decided by the facts above.
	 */
	structure?: {
		/** The wrapper or a descendant has an inline `on*` handler. */
		hasInlineHandler: boolean;
		wrapperDisplay: string;
		targetDisplay: string;
		descendantCount: number;
		/** The target or a descendant is an iframe, frame, object, embed, video or audio. */
		hasReloadableMedia: boolean;
	};
}

/** The real removal of one wrapper, measured in the live page and restored. */
export type GeometrySimulationFact =
	| { stale: true }
	| {
		stale?: false;
		wrapper: GeometryRect;
		target: GeometryRect;
		simulated: GeometryRect;
		descendants: GeometryRect[];
		simulatedDescendants: GeometryRect[];
		display: string;
		position: string;
		visibility: string;
		childCount: number;
	};

export interface GeometryCandidateIdentity {
	tag: string;
	attributes: Record<string, string>;
	runtimeSources: string[];
}

/** Whether the proof consumer could coalesce this wrapper without a runtime or semantic reference to it. */
export function geometryCandidateIsSafe( candidate: GeometryCandidateIdentity ): boolean {
	const tag = candidate.tag.toLowerCase();
	if ( /^(?:article|aside|footer|form|header|main|nav|section)$/.test( tag ) ) return false;
	const identity = `${ candidate.attributes.class ?? '' } ${ candidate.attributes.id ?? '' }`;
	if (
		/(?:^|[^a-z0-9])(?:band|carousel|loop|marquee|mask|rail|scroller|slider|ticker|track|viewport)(?:[^a-z0-9]|$)/i.test(
			identity
		)
	)
		return false;
	for ( const [ name, value ] of Object.entries( candidate.attributes ) ) {
		const attribute = name.toLowerCase();
		if (
			/^on/.test( attribute ) ||
			/^aria-/.test( attribute ) ||
			/^(?:id|role|tabindex|contenteditable|action|method|name|for|href|type|disabled)$/.test(
				attribute
			)
		)
			return false;
		const references =
			attribute === 'id'
				? [
						`#${ value }`,
						`getElementById(${ value }`,
						`getElementById('${ value }`,
						`getElementById("${ value }`,
				  ]
				: attribute === 'class'
				? value
						.split( /\s+/ )
						.filter( Boolean )
						.map( ( className ) => `.${ className }` )
				: [ `[${ attribute }`, `${ attribute }=` ];
		if (
			references.some( ( reference ) =>
				candidate.runtimeSources.some( ( source ) => source.includes( reference ) )
			)
		)
			return false;
	}
	return true;
}

/**
 * Whether a runtime source names the identity attribute. Only then can an
 * earlier candidate's identity mark change a later wrapper's safety verdict.
 */
export function runtimeReferencesGeometryIdentity( runtimeSources: string[] ): boolean {
	return runtimeSources.some(
		( source ) =>
			source.includes( `[${ GEOMETRY_IDENTITY_ATTRIBUTE }` ) || source.includes( `${ GEOMETRY_IDENTITY_ATTRIBUTE }=` )
	);
}

/**
 * A wrapper's attributes as a later candidate reads them, once earlier
 * reductions marked it as their target.
 */
export function withGeometryMarks( attributes: Record<string, string>, marks: string[] | undefined ): Record<string, string> {
	if ( ! marks?.length ) return attributes;
	const identities = attributes[ GEOMETRY_IDENTITY_ATTRIBUTE ]?.split( /\s+/ ) ?? [];
	for ( const mark of marks ) if ( ! identities.includes( mark ) ) identities.push( mark );
	return { ...attributes, [ GEOMETRY_IDENTITY_ATTRIBUTE ]: identities.join( ' ' ) };
}

/**
 * The verdict on a wrapper before any removal: the omission it is recorded
 * under, or `simulate` when the live removal decides it.
 */
export function geometryWrapperVerdict(
	fact: GeometryWrapperFact,
	context: { runtimeSources: string[]; atomicMove: boolean }
): GeometryOmission | 'simulate' {
	// Moving a stylesheet owner disconnects/reloads its sheet and can
	// reset a titled preferred set. Restoring DOM order is not enough.
	if ( fact.ownsStylesheet ) return 'stylesheet_owner';
	const structure = fact.structure;
	if ( ! fact.hasTarget || fact.childCount !== 1 || fact.hasText || ! structure || structure.hasInlineHandler ) {
		return 'runtime_or_semantics_unproven';
	}
	if ( ! geometryCandidateIsSafe( { tag: fact.tag, attributes: fact.attributes, runtimeSources: context.runtimeSources } ) ) {
		return 'runtime_or_semantics_unproven';
	}
	if ( ! /^(block|flex|grid)$/.test( structure.targetDisplay ) || structure.wrapperDisplay !== structure.targetDisplay ) {
		return 'display_unproven';
	}
	if ( ! fact.hasParent ) return 'runtime_or_semantics_unproven';
	if ( structure.descendantCount > GEOMETRY_DESCENDANT_LIMIT ) return 'descendant_limit';
	// Without an atomic move, moving these would reload or pause them.
	if ( ! context.atomicMove && structure.hasReloadableMedia ) return 'runtime_or_semantics_unproven';
	return 'simulate';
}

/** A rect at the precision geometry evidence records. */
export function roundGeometryRect( rect: GeometryRect ): GeometryRect {
	return {
		x: Math.round( rect.x * 1000 ) / 1000,
		y: Math.round( rect.y * 1000 ) / 1000,
		width: Math.round( rect.width * 1000 ) / 1000,
		height: Math.round( rect.height * 1000 ) / 1000,
	};
}

/** Two recorded rects agree within one CSS pixel on every edge measure. */
export function geometryRectsEqual( left: GeometryRect, right: GeometryRect ): boolean {
	return ( [ 'x', 'y', 'width', 'height' ] as const ).every( ( key ) => Math.abs( left[ key ] - right[ key ] ) <= 1 );
}

export type GeometrySimulationVerdict =
	| { omission: GeometryOmission }
	| { kept: Omit<GeometryObservation, 'wrapperIdentity' | 'targetIdentity' | 'viewport'> };

/** Whether a measured removal reproduced the wrapper, the target and every descendant box. */
export function geometrySimulationVerdict( fact: GeometrySimulationFact ): GeometrySimulationVerdict {
	// The wrapper changed between the structural read and the removal.
	if ( fact.stale ) return { omission: 'runtime_or_semantics_unproven' };
	const wrapper = roundGeometryRect( fact.wrapper );
	const target = roundGeometryRect( fact.target );
	const simulated = roundGeometryRect( fact.simulated );
	if ( ! geometryRectsEqual( wrapper, target ) || ! geometryRectsEqual( target, simulated ) ) return { omission: 'geometry_unproven' };
	const held = fact.descendants.every( ( source, index ) =>
		geometryRectsEqual( roundGeometryRect( source ), roundGeometryRect( fact.simulatedDescendants[ index ] ) )
	);
	if ( ! held ) return { omission: 'descendant_geometry_unproven' };
	return {
		kept: {
			state: 'default',
			wrapper,
			target,
			simulated,
			facts: { display: fact.display, position: fact.position, visibility: fact.visibility, childCount: fact.childCount },
			invariants: { selectors: true, runtime: true, semantics: true },
		},
	};
}

/**
 * Identities for the `index`th kept reduction. Desktop and mobile DOMs can be
 * composed into one portable document; scoping IDs to the captured viewport
 * keeps both bindings unique.
 */
export function geometryIdentities( viewportId: string | undefined, index: number ): { wrapperIdentity: string; targetIdentity: string } {
	return { wrapperIdentity: `${ viewportId }-wrapper-${ index }`, targetIdentity: `${ viewportId }-target-${ index }` };
}

/** Omission counts, folded in wrapper order. */
export function foldGeometryOmissions( verdicts: ReadonlyArray<GeometryOmission | undefined> ): Record<string, number> {
	const omissions: Record<string, number> = {};
	for ( const code of verdicts ) if ( code ) omissions[ code ] = ( omissions[ code ] ?? 0 ) + 1;
	return omissions;
}
