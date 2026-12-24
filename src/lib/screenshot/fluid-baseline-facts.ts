// src/lib/screenshot/fluid-baseline-facts.ts
//
// The in-page fluid baseline: one probe object `captureFluidBaseline` creates
// with `page.evaluateHandle( createFluidBaselineProbe, … )` and extends with
// `baseline.evaluate( installFluidBaselineProjection, … )` and
// `baseline.evaluate( installFluidBaselineAuthority, … )`. Each function is
// serialized into the page, so it stays self-contained: no imported values or
// outer bindings. Shared state lives on the probe, which every installer and
// every fluid collector receives as the receiver.
//
// The whole baseline stays in-page. Its methods have no Node turn to hand a
// decision to: the geometry readers and `reconcile` run synchronously inside
// other collectors' tasks (measurement, tagging, each 16 ms rest poll), and
// `activate`/`retain` enforce learned authority from MutationObserver
// callbacks, before the source's next paint.
//

/** An inline translation, and the constant rotation applied after it, if any. */
export interface FluidTranslation {
	x: number;
	y: number;
	/** The rotation as a translation-free `matrix()`; absent when there is none. */
	rotation?: string;
}

/** One element's inline geometry, as both the literal attribute and CSSOM. */
export interface FluidBaselineGeometry {
	literal: string;
	style: CSSStyleDeclaration;
	position: string;
	parent: HTMLElement | null;
	inset: { top: number; left: number } | null;
	translation: FluidTranslation | null;
}

/** One learned declaration an activated role enforces. */
export interface FluidAuthorityEntry { id: string; property: string; css: string; segmented: boolean }

/** A source element's role in the document tree, recorded at binding. */
export interface FluidBaselineRole {
	element: Element;
	style: string | null;
	identity: string | null;
	initialIdentity: string | null;
	tag: string;
	id: string | null;
	role: string | null;
	classes: string[];
	text: string | null;
	children: FluidBaselineRole[];
	parent?: FluidBaselineRole;
	current?: Element;
	returned?: { element: Element; style: string | null; segment: string | null; state: string[] };
	authority?: Array< Omit< FluidAuthorityEntry, 'id' > >;
	stateMatches?: boolean;
}

/** The bound role tree the projection and authority installers share. */
export interface FluidBaselineRoles {
	all: FluidBaselineRole[];
	root: FluidBaselineRole;
	/** Cleared by `cleanup`: later projections strip identities instead of writing them. */
	marking: boolean;
	/** A detached element whose CSSOM parses a recorded literal style. */
	scratch: HTMLElement;
	snapshot( element: Element, parent?: FluidBaselineRole ): FluidBaselineRole;
	/** The state a role must return to before its learned authority resumes. */
	state( element: Element ): string[];
	project?( restore: boolean, unlearnedOnly?: boolean ): void;
}

/** The live baseline state every fluid collector receives as its receiver. */
export interface FluidBaselineState {
	pixel( value: string ): number | null;
	elements(): HTMLElement[];
	element( id: string ): HTMLElement | null;
	readGeometry( node: HTMLElement ): FluidBaselineGeometry;
	translation( id: string ): FluidTranslation | null;
	uniformScale( node: HTMLElement ): number | null;
	roles: FluidBaselineRoles;
	bind(): void;
	/** A tagged role is between removal and its runtime-created replacement. */
	missing(): boolean;
	/** The source has replaced an element it rendered before the sweep. */
	replaced(): boolean;
	reconcile(): void;
	restore( unlearnedOnly?: boolean ): void;
	activate( entries: FluidAuthorityEntry[], segmentAttribute: string, captureWidth: number | undefined ): void;
	retain( entries: Array< { element: HTMLElement; property: string; css: string } > ): void;
	cleanup(): void;
}

/**
 * Create the baseline: the inline-geometry readers and the role tree of the
 * document as it is now. The snapshot is taken in this task so the baseline
 * describes the document the caller just rendered.
 */
export function createFluidBaselineProbe( { attribute }: { attribute: string } ): FluidBaselineState {
	const pixel = ( value: string ) => /^-?\d+(?:\.\d+)?px$/.test( value.trim() ) ? Number.parseFloat( value ) : null;
	const elements = () => [ ...document.querySelectorAll< HTMLElement >( `[${ attribute }]` ) ];
	const element = ( id: string ) => document.querySelector< HTMLElement >( `[${ attribute }="${ id }"]` );
	const rigidTranslation = ( transform: string ) => {
		// DOMMatrix handles translate/translate3d and matrix serialization alike.
		try {
			const matrix = new DOMMatrix( transform );
			if ( matrix.m13 === 0 && matrix.m14 === 0 && matrix.m23 === 0 && matrix.m24 === 0 &&
				matrix.m31 === 0 && matrix.m32 === 0 && matrix.m33 === 1 && matrix.m34 === 0 && matrix.m43 === 0 && matrix.m44 === 1 &&
				[ matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f ].every( Number.isFinite ) ) {
				if ( Math.abs( matrix.a - 1 ) <= 0.01 && Math.abs( matrix.b ) <= 0.01 &&
					Math.abs( matrix.c ) <= 0.01 && Math.abs( matrix.d - 1 ) <= 0.01 ) return { x: matrix.e, y: matrix.f };
				// A rigid 2D matrix is this translation followed by a rotation.
				if ( Math.abs( matrix.a - matrix.d ) <= 0.0001 && Math.abs( matrix.b + matrix.c ) <= 0.0001 &&
					Math.abs( Math.hypot( matrix.a, matrix.b ) - 1 ) <= 0.0001 ) {
					const linear = [ matrix.a, matrix.b, matrix.c, matrix.d ].map( value => value.toFixed( 6 ) ).join( ', ' );
					return { x: matrix.e, y: matrix.f, rotation: `matrix(${ linear }, 0, 0)` };
				}
			}
		} catch { /* Unsupported transforms stay authored. */ }
		return null;
	};
	// Only uniform, positive, untranslated 2D scales have a single owner.
	// `none` is the identity sample, not an absent observation.
	const uniformScale = ( node: HTMLElement ) => {
		try {
			const transform = getComputedStyle( node ).transform;
			const matrix = new DOMMatrix( transform === 'none' ? undefined : transform );
			if ( matrix.is2D && matrix.b === 0 && matrix.c === 0 && matrix.e === 0 && matrix.f === 0 &&
				Number.isFinite( matrix.a ) && matrix.a > 0 && Math.abs( matrix.a - matrix.d ) < 0.00001 ) return matrix.a;
		} catch { /* Unsupported transforms stay authored. */ }
		return null;
	};
	// Keep both views: measurement interprets literal source declarations,
	// while tagging/rest read CSSOM and rest retains the whole transform.
	const readGeometry = ( node: HTMLElement ): FluidBaselineGeometry => {
		const literal = node.getAttribute( 'style' ) ?? '';
		const transform = /(?:^|;)\s*transform\s*:\s*([^;]+)/i.exec( literal )?.[ 1 ]?.trim();
		const position = getComputedStyle( node ).position;
		const inset = position === 'absolute' ? /(?:^|;)\s*inset\s*:\s*(-?\d+(?:\.\d+)?)px\s+auto\s+auto\s+(-?\d+(?:\.\d+)?)px\s*(?:;|$)/.exec( literal ) : null;
		// A cover-image script sizes an image past its box and shifts it to keep
		// the crop centred. The shift follows the width exactly as the size does.
		const crop = node.tagName === 'IMG' && position === 'relative' && pixel( node.style.width ) !== null && pixel( node.style.height ) !== null
			? { top: pixel( node.style.top ), left: pixel( node.style.left ) } : null;
		return { literal, style: node.style, position, parent: node.parentElement,
			inset: inset ? { top: Number( inset[ 1 ] ), left: Number( inset[ 2 ] ) }
				: crop && crop.top !== null && crop.left !== null ? { top: crop.top, left: crop.left } : null,
			translation: transform ? rigidTranslation( transform ) : null };
	};
	const translation = ( id: string ) => {
		const node = element( id );
		return node ? readGeometry( node ).translation : null;
	};
	const all: FluidBaselineRole[] = [];
	const snapshot = ( element: Element, parent?: FluidBaselineRole ): FluidBaselineRole => {
		const role: FluidBaselineRole = {
			element, style: element.getAttribute( 'style' ), identity: null,
			initialIdentity: element.getAttribute( 'data-blocks-engine-capture-initial-node' ),
			tag: element.tagName, id: element.getAttribute( 'id' ),
			role: element.getAttribute( 'role' ), classes: [ ...element.classList ], text: element.textContent, children: [], parent,
		};
		all.push( role );
		role.children = [ ...element.children ].map( child => snapshot( child, role ) );
		return role;
	};
	const roles: FluidBaselineRoles = {
		all, root: snapshot( document.documentElement ), marking: true, scratch: document.createElement( 'span' ), snapshot,
		state: element => [
			[ ...element.classList ].sort().join( ' ' ),
			String( element.hasAttribute( 'hidden' ) ),
			...[ 'aria-hidden', 'aria-expanded' ].map( key => JSON.stringify( element.getAttribute( key ) ) ),
		],
	};
	// The projection and authority methods are installed by later evaluates.
	return { pixel, elements, element, readGeometry, translation, uniformScale, roles } as FluidBaselineState;
}

/**
 * Install the role projection: binding tagged identities to the live tree,
 * proving runtime replacements, restoring recorded geometry and cleanup.
 */
export function installFluidBaselineProjection( state: FluidBaselineState, { attribute, geometry }: { attribute: string; geometry: string[] } ): void {
	const roles = state.roles;
	const walk = ( role: FluidBaselineRole, element: Element | undefined, restore: boolean, matched: Set< Element >, unlearnedOnly = false ) => {
		if ( ! element ) return;
		// Surviving objects prove their identity. A replacement must occupy the
		// same parent/child role and retain its source signature. In particular,
		// a spacer cloned from an active header must not borrow that header's id.
		if ( element !== role.element && ( element.tagName !== role.tag ||
			element.getAttribute( 'id' ) !== role.id || element.getAttribute( 'role' ) !== role.role ||
			role.classes.some( token => ! element.classList.contains( token ) ) ||
			( role.identity !== null && /(?:^|;)\s*font-size\s*:/.test( role.style ?? '' ) &&
				role.children.length === 0 && element.textContent !== role.text ) ) ) return;
		// Export projects learned geometry back onto the initial tree. A
		// proven replacement must retain that correspondence as well.
		// Write a mark only when it differs. The authority projects after every
		// observed style write, and a source that re-renders on any attribute
		// mutation (Squarespace text shapes) answers a rewritten mark with new style
		// writes: the two then drive each other every frame, on every element, and
		// no wait for a quiet document ever ends.
		const mark = ( name: string, value: string ) => { if ( element.getAttribute( name ) !== value ) element.setAttribute( name, value ); };
		if ( role.initialIdentity !== null ) mark( 'data-blocks-engine-capture-initial-node', role.initialIdentity );
		matched.add( element );
		role.current = element;
		if ( ! roles.marking || role.identity === null ) element.removeAttribute( attribute );
		else mark( attribute, role.identity );
		const style = ( element as HTMLElement ).style;
		if ( restore && style && ( ! unlearnedOnly || role.identity === null ) ) {
			// Keep the final transform matrix for the learner's translation checks.
			const scratch = roles.scratch;
			scratch.style.cssText = role.style ?? '';
			const properties = new Set( [ ...geometry,
				...[ ...style, ...scratch.style ].filter( property => property.startsWith( '--' ) ),
			] );
			for ( const property of properties ) {
				const value = scratch.style.getPropertyValue( property );
				const priority = scratch.style.getPropertyPriority( property );
				if ( style.getPropertyValue( property ) === value && style.getPropertyPriority( property ) === priority ) continue;
				if ( value ) style.setProperty( property, value, priority );
				else style.removeProperty( property );
			}
			if ( role.style === null && style.cssText === '' ) {
				element.getAttribute( 'style' );
				element.removeAttribute( 'style' );
			}
		}
		// Main-world libraries can replace or delete Array.prototype.entries.
		for ( let index = 0; index < role.children.length; index++ ) {
			const child = role.children[ index ]!;
			const current = child.element.isConnected
				? child.element.parentElement === element ? child.element : undefined
				: element.children[ index ];
			walk( child, current, restore, matched, unlearnedOnly );
		}
	};
	roles.project = ( restore, unlearnedOnly = false ) => {
		const matched = new Set< Element >();
		for ( const role of roles.all ) role.current = undefined;
		walk( roles.root, document.documentElement, restore, matched, unlearnedOnly );
		// An unproven new role cannot participate under an identity it copied.
		for ( const element of state.elements() ) {
			if ( ! matched.has( element ) ) element.removeAttribute( attribute );
		}
	};
	state.bind = () => {
		// Tagging happens in a later browser task than baseline creation. A
		// runtime may have replaced a fitted child between those tasks; bind
		// the live tagged tree, never a detached pre-tagging object.
		roles.all.length = 0;
		roles.root = roles.snapshot( document.documentElement );
		for ( const role of roles.all ) role.identity = role.element.getAttribute( attribute );
	};
	state.missing = () => roles.all.some( role => role.identity !== null && ! role.current );
	state.replaced = () => roles.all.some( role => ! role.element.isConnected );
	state.reconcile = () => roles.project!( false );
	state.restore = ( unlearnedOnly = false ) => roles.project!( true, unlearnedOnly );
	state.cleanup = () => {
		roles.marking = false;
		for ( const role of roles.all ) role.element.removeAttribute( attribute );
		for ( const element of state.elements() ) element.removeAttribute( attribute );
	};
}

/**
 * Install learned authority: `activate` enforces the learned declarations on
 * each role while it is in its returned state, and `retain` holds lifted
 * viewport-height lengths. Both enforce from MutationObserver callbacks.
 */
export function installFluidBaselineAuthority( state: FluidBaselineState, { release, evidence, cloneProperties, stateAttributes }: { release: string; evidence: string; cloneProperties: string[]; stateAttributes: string[] } ): void {
	const roles = state.roles;
	state.activate = ( entries, segmentAttribute, captureWidth ) => {
		roles.project!( false );
		for ( const role of roles.all ) {
			const element = role.current;
			if ( ! element ) continue;
			role.returned = { element, style: element.getAttribute( 'style' ), segment: element.getAttribute( segmentAttribute ), state: roles.state( element ) };
			role.authority = entries.filter( entry => entry.id === role.identity );
		}
		const enforce = () => {
			roles.project!( false );
			for ( const role of roles.all ) {
				const element = role.current as HTMLElement | undefined;
				const returned = role.returned;
				if ( ! element || ! returned ) { role.stateMatches = false; continue; }
				const released = element.getAttribute( release );
				if ( released !== null ) {
					const properties = released.split( /\s+/ );
					role.authority = role.authority?.filter( entry => ! properties.includes( entry.property ) );
					element.removeAttribute( release );
				}
				const ownStateMatches = roles.state( element ).every( ( value, index ) => value === returned.state[ index ] );
				role.stateMatches = ( ! role.parent || role.parent.stateMatches === true ) && ownStateMatches;
				// Opening controls is source behavior, not a rewrite of captured
				// geometry. Captured rules resume when that baseline state returns.
				if ( ! role.stateMatches && element.hasAttribute( segmentAttribute ) ) {
					// Suspending a rule must not discard the only surviving length.
					// Keep source rewrites; freeze only declarations we removed.
					const computed = getComputedStyle( element );
					for ( const entry of role.authority ?? [] ) {
						if ( entry.segmented && ! element.style.getPropertyValue( entry.property ) ) {
							element.style.setProperty( entry.property, computed.getPropertyValue( entry.property ) );
						}
					}
					element.removeAttribute( segmentAttribute );
				}
				if ( ! ownStateMatches ) continue;
				if ( role.stateMatches && element !== returned.element && document.documentElement.clientWidth === captureWidth ) {
					// A late clone (including screenshot-driven resizes) inherits its
					// own finalized width/insets, never the active source role's.
					const scratch = roles.scratch;
					scratch.style.cssText = returned.style ?? '';
					for ( const property of cloneProperties ) {
						const value = scratch.style.getPropertyValue( property );
						const priority = scratch.style.getPropertyPriority( property );
						if ( element.style.getPropertyValue( property ) === value && element.style.getPropertyPriority( property ) === priority ) continue;
						if ( value ) element.style.setProperty( property, value, priority );
						else element.style.removeProperty( property );
					}
					if ( returned.segment === null ) element.removeAttribute( segmentAttribute );
					else element.setAttribute( segmentAttribute, returned.segment );
					returned.element = element;
				}
				for ( const entry of role.authority ?? [] ) {
					// Ancestor layout states (e.g. a body's sticky-header class)
					// do not revoke a fitted leaf's typography. Its own state still
					// gates authority; layout geometry retains ancestor gating.
					if ( ! role.stateMatches && ( entry.property !== 'font-size' || entry.segmented ) ) continue;
					const marked = ( element.getAttribute( evidence ) ?? '' ).split( ' ' ).filter( Boolean );
					if ( !marked.includes( entry.property ) ) element.setAttribute( evidence, [ ...marked, entry.property ].join( ' ' ) );
					const value = element.style.getPropertyValue( entry.property );
					if ( entry.segmented ) {
						if ( role.identity && element.getAttribute( segmentAttribute ) !== role.identity ) element.setAttribute( segmentAttribute, role.identity );
						if ( value !== '' ) element.style.removeProperty( entry.property );
					} else if ( value !== entry.css ) element.style.setProperty( entry.property, entry.css );
				}
			}
		};
		const observer = new MutationObserver( enforce );
		observer.observe( document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: [ 'style', ...stateAttributes ] } );
		// Applying learned CSS and activating its authority are separate browser
		// tasks. A refit between them may have replaced the styled node. Do not
		// wait for another mutation (or serialize its old pixels in the meantime).
		enforce();
	};
	state.retain = entries => {
		for ( const { element, property } of entries ) {
			const role = roles.all.find( role => role.current === element || role.element === element );
			if ( role ) role.authority = role.authority?.filter( entry => entry.property !== property );
		}
		const enforce = () => {
			for ( const { element, property, css } of entries ) {
				if ( element.style.getPropertyValue( property ) !== css || element.style.getPropertyPriority( property ) !== 'important' ) {
					element.style.setProperty( property, css, 'important' );
				}
			}
		};
		enforce();
		const observer = new MutationObserver( enforce );
		for ( const { element } of entries ) observer.observe( element, { attributes: true, attributeFilter: [ 'style' ] } );
	};
}
