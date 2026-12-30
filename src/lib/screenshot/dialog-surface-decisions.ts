// src/lib/screenshot/dialog-surface-decisions.ts
//
// Node-side decisions for finding the panel a trigger activation revealed
// (`firstNewVisibleDialog` in interaction-capture.ts). The in-page collectors
// in dialog-surface-facts.ts read the live document and return plain facts;
// the choice of surface, its thresholds, its role and its presentation live
// here, where a fixture test covers them without a browser.
//
// An element that is the trigger or an ancestor of it is never the panel the
// trigger opens, on every path: it was rendered before activation (the
// trigger was activated inside it), and a class or position change on it is a
// side effect of the activation. Recorded as a panel, its closed state would
// hide always-visible content such as a site header.
//
// Viewport-anchored chrome that was in view at load (a sticky header) is not
// opened by a control either. Scrolling hides it and brings it back on its own
// schedule, so a probe's scroll to its trigger can bring it back around the
// click. Only ownership (`aria-controls`) or popup semantics name it a panel.
//

/** Whether a reveal happens without this activation. */
export interface DialogRevealFact {
  /** The element or an ancestor changed during the idle observation window. */
  spontaneous: boolean;
  /** ARIA carousel ancestry, or a peer swap: a like sibling visible before is now hidden. */
  slideSet: boolean;
  /** Fixed or sticky chrome (or content inside it) that was visible in the viewport at load. */
  restingChrome: boolean;
  /** The element is the trigger or an ancestor of it. */
  containsTrigger: boolean;
}

/** An element the trigger's `aria-controls` names. */
export interface DialogControlledFact {
  ref: number;
  /** The element, or something inside it, is visible. */
  shown: boolean;
  visibleBefore: boolean;
  /** The element is the trigger or an ancestor of it. */
  containsTrigger: boolean;
  /** The outermost wrapper above it the activation revealed. */
  root: number;
  /** The element itself when semantic, else its first semantic descendant. */
  semantic: { ref: number; visible: boolean } | null;
}

/** A popup-surface candidate, in document order. */
export interface DialogCandidateFact extends DialogRevealFact {
  ref: number;
  /** The escaped id, or null without one. */
  escapedId: string | null;
  visible: boolean;
  visibleBefore: boolean;
  semantic: boolean;
  inCarousel: boolean;
  width: number;
  height: number;
}

/** A visible element the activation revealed directly below an element visible before it. */
export interface DialogRevealedFact extends DialogRevealFact {
  ref: number;
  /** Holds `a[href]` or `button`. */
  interactive: boolean;
}

/** An element that was off screen before the activation. */
export interface DialogOffscreenFact extends DialogRevealFact {
  ref: number;
  /** Index of its parent in the offscreen list, or -1. */
  parent: number;
  /** Named by the trigger's `aria-controls`. */
  controlled: boolean;
  semantic: boolean;
  /** The recorded `left,top` page position before the activation. */
  pos: string;
  /** The element is, or is inside, an interaction trigger. */
  inTrigger: boolean;
  visible: boolean;
  /** Its box's area inside the viewport. */
  viewportArea: number;
  position: string;
  transformed: boolean;
  /** Current page position. */
  left: number;
  top: number;
  /** Holds `a[href]`, `button` or `[role="button"]`. */
  interactive: boolean;
}

export interface DialogSurfaceFacts {
  /** The trigger reports `aria-expanded="false"`: nothing it opened is showing. */
  triggerCollapsed: boolean;
  /** Visible-before marks exist, so reveal is judged from them. */
  marked: boolean;
  controlled: DialogControlledFact[];
  candidates: DialogCandidateFact[];
  revealed: DialogRevealedFact[];
  offscreen: DialogOffscreenFact[];
}

export interface DialogSurfaceChoice {
  /** The revealed element to capture (before climbing revealed wrappers). */
  ref: number;
  /** It was found by motion alone: the capture shows it slid into place. */
  motion: boolean;
  surfaceRef: number | null;
  ownedSurfaceRef: number | null;
}

/** Area a newly visible non-semantic candidate must exceed to count as a surface. */
export const DIALOG_SURFACE_MIN_AREA = 40_000;
/** Smallest on-screen area a slid-in panel must cover. */
export const DIALOG_SLID_MIN_VIEWPORT_AREA = 10_000;
/** Movement beyond which a panel slid rather than reflowed. */
export const DIALOG_MOTION_PX = 48;

const independent = ( fact: DialogRevealFact ) => fact.spontaneous || fact.slideSet || fact.restingChrome;

/** Whether an offscreen element slid into view as a drawer this activation opened. */
export function slidIntoView( fact: DialogOffscreenFact ): boolean {
	if ( ! fact.controlled && ! fact.semantic && independent( fact ) ) return false;
	if ( ! fact.pos || fact.inTrigger ) return false;
	if ( ! fact.visible ) return false;
	if ( fact.viewportArea < DIALOG_SLID_MIN_VIEWPORT_AREA ) return false;
	// Flow displacement is not a drawer animation. A movement-only fallback
	// needs an owned target, popup semantics, or its own positioned/transform box.
	if ( ! fact.controlled && ! fact.semantic && fact.position !== 'fixed' && fact.position !== 'absolute' && ! fact.transformed ) return false;
	const [ left, top ] = fact.pos.split( ',' ).map( value => Number.parseFloat( value ) );
	const moved = Math.abs( fact.left - left! ) > DIALOG_MOTION_PX || Math.abs( fact.top - ( top as number ) ) > DIALOG_MOTION_PX;
	return moved && fact.interactive;
}

/**
 * Choose the panel the activation revealed, or undefined. In order: the
 * trigger's own controlled panel, a newly visible popup surface, the
 * outermost newly revealed element holding interactive content, and finally
 * a drawer that slid into view.
 */
export function chooseDialogSurface(
	facts: DialogSurfaceFacts,
	{ existing, controlledDisclosure }: { existing: readonly string[]; controlledDisclosure: boolean }
): DialogSurfaceChoice | undefined {
	if ( facts.triggerCollapsed ) return undefined;
	// Ownership and semantic identity are separate from the outer box we
	// serialize. Portals (notably Select poppers) wrap the ARIA surface.
	const controlled = facts.controlled.filter( fact => ! fact.containsTrigger );
	const ownedSurface = controlled.find( fact => fact.semantic?.visible )?.semantic!.ref;
	const ownedFact = controlled.find( fact => fact.shown && ( controlledDisclosure || ! fact.visibleBefore ) );
	// For an authored aria-controls disclosure, the controlled element is the
	// panel. Do not promote it to an enclosing landmark (for example a header).
	const owned = ownedFact ? ( controlledDisclosure ? ownedFact.ref : ownedFact.root ) : undefined;
	const wasVisible = ( fact: DialogCandidateFact, index: number ) =>
		facts.marked ? fact.visibleBefore : existing.includes( fact.escapedId !== null ? `#${ fact.escapedId }` : `dialog-candidate:${ index }` );
	const surface = owned ?? facts.candidates.find( ( fact, index ) => {
		if ( ! fact.visible || wasVisible( fact, index ) || fact.containsTrigger ) return false;
		if ( fact.semantic && ! fact.inCarousel ) return true;
		if ( independent( fact ) ) return false;
		return fact.width * fact.height > DIALOG_SURFACE_MIN_AREA;
	} )?.ref;
	// Otherwise the outermost element the activation revealed that holds
	// interactive content: an in-flow menu panel is often a plain <div>.
	const revealed = surface ?? ( facts.marked ? facts.revealed.find( fact => ! independent( fact ) && ! fact.containsTrigger && fact.interactive )?.ref : undefined );
	// Content inside the element holding the trigger moved with it.
	const carried = ( fact: DialogOffscreenFact ): boolean => fact.containsTrigger || fact.parent >= 0 && carried( facts.offscreen[ fact.parent ]! );
	const moved = revealed ?? ( facts.marked
		? facts.offscreen.find( fact => ! carried( fact ) && slidIntoView( fact ) && ( fact.parent < 0 || ! slidIntoView( facts.offscreen[ fact.parent ]! ) ) )?.ref
		: undefined );
	if ( moved === undefined ) return undefined;
	return { ref: moved, motion: revealed === undefined, surfaceRef: surface ?? null, ownedSurfaceRef: ownedSurface ?? null };
}

/** What the capture collector read from the chosen panel, after climbing revealed wrappers. */
export interface DialogCaptureFacts {
	tagName: string;
	id: string;
	escapedId: string | null;
	/** The semantic surface's `role` attribute, or null. */
	semanticRole: string | null;
	role: string | null;
	ariaModal: string | null;
	ariaLabel: string | null;
	/** Matches `nav,[role="navigation"]`. */
	navigation: boolean;
	links: boolean;
	/** The trigger, or null when it is gone. */
	trigger: { chrome: boolean; label: string } | null;
	modalOpen: boolean;
	/** Everything outside the panel is `aria-hidden` or `inert`. */
	hidesPage: boolean;
	fixed: boolean;
	width: number;
	height: number;
	viewport: { width: number; height: number };
	html: string;
}

export interface RevealedDialogDescriptor {
	selector: string;
	tag: string;
	id?: string;
	role?: string;
	ariaModal: boolean;
	ariaLabel?: string;
	presentation: 'modal' | 'dropdown';
	html: string;
}

/** Fraction of the viewport a fixed panel must cover to present as a modal. */
export const DIALOG_MODAL_VIEWPORT_FRACTION = 0.6;

/**
 * A link panel opened from site chrome, or from a control labelled as the
 * menu (builder navbars are often plain elements, not landmarks).
 */
export function namesMenuControl( trigger: DialogCaptureFacts['trigger'] ): boolean {
	return Boolean( trigger ) && ( trigger!.chrome || /\bmenu\b/i.test( trigger!.label.replace( /\s+/g, ' ' ).trim().slice( 0, 30 ) ) );
}

/** The role a captured panel presents, or undefined. */
export function dialogSurfaceRole( facts: DialogCaptureFacts ): string | undefined {
	return facts.semanticRole ?? facts.role ??
		( facts.tagName === 'DIALOG' || facts.ariaModal === 'true' ? 'dialog' :
			facts.navigation || facts.links && namesMenuControl( facts.trigger ) ? 'menu' : undefined );
}

/**
 * Some libraries state modality by hiding the rest of the page from assistive
 * technology instead of `aria-modal`, so a narrow side drawer is modal too.
 * A menu can hide the page the same way and is not a modal dialog.
 */
export function dialogPresentation( facts: DialogCaptureFacts ): 'modal' | 'dropdown' {
	if ( facts.ariaModal === 'true' || facts.modalOpen ) return 'modal';
	if ( facts.fixed && facts.hidesPage && /^(?:alert)?dialog$/.test( dialogSurfaceRole( facts ) ?? '' ) ) return 'modal';
	return facts.fixed && facts.width * facts.height >= DIALOG_MODAL_VIEWPORT_FRACTION * facts.viewport.width * facts.viewport.height ? 'modal' : 'dropdown';
}

/** The descriptor `firstNewVisibleDialog` returns for a captured panel. */
export function dialogDescriptor( facts: DialogCaptureFacts ): RevealedDialogDescriptor {
	const role = dialogSurfaceRole( facts );
	return {
		selector: facts.escapedId !== null ? `#${ facts.escapedId }` : '[data-lib-interaction-dialog="captured"]',
		tag: facts.tagName.toLowerCase(),
		...( facts.id ? { id: facts.id } : {} ),
		...( role ? { role } : {} ),
		ariaModal: facts.ariaModal === 'true',
		...( facts.ariaLabel ? { ariaLabel: facts.ariaLabel } : {} ),
		presentation: dialogPresentation( facts ),
		html: facts.html,
	};
}
