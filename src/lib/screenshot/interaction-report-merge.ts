/**
 * Folding one profile pass's interaction evidence into its route's report.
 * Moved out of screenshotter.ts unchanged; profile capture and profile merge
 * both promote evidence through these rules.
 */
import { type CapturedComponent } from './component-states.js';
import { joinPanelBoxTrees } from './panel-box-trees.js';
import { type CapturedDialogInteraction, type InteractionStatesReport } from './interaction-capture.js';

const MAX_CAPTURED_DIALOGS = 8;

// An inline cycle is proven per viewport even when no lightbox opens; its
// HTML was wired from it, so the report must carry the same evidence.
function isProvenInlineGallery( state: CapturedDialogInteraction ): boolean {
	return state.gallery?.inline.coverage === 'complete' && state.gallery.inline.restoration === 'verified';
}

export function hasPromotableInteractionEvidence( previous: InteractionStatesReport | undefined, latest: InteractionStatesReport ): boolean {
	return ! previous || !! latest.uploads?.length || latest.coverage === 'partial' || ( latest.components?.length ?? 0 ) > 0 || latest.states.some( state => state.status === 'captured' || isProvenInlineGallery( state ) ) ||
		( latest.routeNavigation?.length ?? 0 ) > 0 || latest.initialDialogs?.some( state => state.status === 'captured' ) === true;
}

/**
 * Merges one profile's interaction evidence into the route's report.
 *
 * `keepPrevious` is for a phone pass over a different (dual) document. Its
 * selectors and trigger ids name nodes in the phone document: platform
 * runtimes number ids per document, so a phone `#1` can be the menu toggle
 * where the desktop `#1` is a dropdown. A selector alone therefore does not
 * identify a control across the two passes; the observed control label does
 * too. Evidence for another control is kept beside the desktop evidence (the
 * export resolves a colliding id by that label), and evidence for the same
 * control never replaces what the earlier pass recorded.
 */
export function mergeInteractionReports(
	previous: InteractionStatesReport | undefined,
	latest: InteractionStatesReport,
	{ keepPrevious = false }: { keepPrevious?: boolean } = {}
): InteractionStatesReport {
	if ( ! previous ) return latest;
	const mergeCapturedEvidence = < T extends { status: string } >( prior: T[], next: T[], identity: ( state: T ) => string, limit?: number ): T[] =>
		mergeCapturedEvidenceInto( prior, next, identity, limit, keepPrevious );
	const control = ( label: string | undefined ) => keepPrevious ? `:${ ( label ?? '' ).replace( /\s+/g, ' ' ).trim().toLowerCase() }` : '';
	const identity = ( state: CapturedDialogInteraction ) =>
		`${ state.kind ?? 'dialog' }:${ state.trigger.id ?? state.trigger.selector }${state.gallery ? ':' + state.gallery.inline.viewport.width : ''}${ control( state.trigger.label ) }`;
	const componentKey = ( component: CapturedComponent ) =>
		`${ component.selector }${ component.clipped ? `:clipped:${ component.viewport?.width ?? '' }` : '' }${ control( component.states.find( state => state.evidence )?.evidence?.trigger.label ) }`;
	const ofKind =
		( kind: NonNullable< CapturedDialogInteraction[ 'kind' ] > | 'dialog' ) =>
		( state: CapturedDialogInteraction ) =>
			( state.kind ?? 'dialog' ) === kind;
	const states = [
		...mergeCapturedEvidence(
			previous.states.filter( ofKind( 'gallery' ) ),
			latest.states.filter( ofKind( 'gallery' ) ),
			identity,
			Number.POSITIVE_INFINITY
		),
		...mergeCapturedEvidence(
			previous.states.filter( ofKind( 'typed-search' ) ),
			latest.states.filter( ofKind( 'typed-search' ) ), identity, Number.POSITIVE_INFINITY
		),
		...mergeCapturedEvidence(
			previous.states.filter( ofKind( 'disclosure' ) ),
			latest.states.filter( ofKind( 'disclosure' ) ),
			identity,
			Number.POSITIVE_INFINITY
		),
		...mergeCapturedEvidence(
			previous.states.filter( ofKind( 'dialog' ) ),
			latest.states.filter( ofKind( 'dialog' ) ),
			identity
		),
		...mergeCapturedEvidence(
			previous.states.filter( ofKind( 'selectable-set' ) ),
			latest.states.filter( ofKind( 'selectable-set' ) ),
			identity,
			Number.POSITIVE_INFINITY
		),
		...mergeCapturedEvidence(
			previous.states.filter( ofKind( 'choice-group' ) ),
			latest.states.filter( ofKind( 'choice-group' ) ),
			identity,
			Number.POSITIVE_INFINITY
		),
	];
	const initialDialogs = mergeCapturedEvidence(
		previous.initialDialogs ?? [],
		latest.initialDialogs ?? [],
		( state ) => state.dialog.id ?? state.dialog.selector
	);
	const byIdentity = < T, >( prior: T[], next: T[], key: ( item: T ) => string ): T[] =>
		keepPrevious ? [ ...prior, ...next.filter( item => ! prior.some( known => key( known ) === key( item ) ) ) ] : [ ...prior, ...next ];
	const merged: InteractionStatesReport = {
		...( keepPrevious ? previous : latest ),
		...( previous.coverage === 'partial' || latest.coverage === 'partial' ? { coverage: 'partial' as const } : {} ),
		components: [ ...byIdentity( previous.components ?? [], latest.components ?? [], componentKey ).reduce( ( merged, component ) => {
			const key = componentKey( component );
			const prior = previous.components?.find(node => node.selector === component.selector);
			let next = component;
			if (component.slideshow && prior?.slideshow && prior !== component) next = { ...component, slideshow: { ...component.slideshow,
				views: [...prior.slideshow.views, ...component.slideshow.views].filter((view, index, all) => all.findIndex(other => other.width === view.width) === index),
				navigation: [...prior.slideshow.navigation, ...component.slideshow.navigation].filter((mode, index, all) => all.findIndex(other => other.mode === mode.mode) === index),
			} };
			// As with states, a later pass refreshes captured evidence but never
			// drops it: a state only the earlier pass reached keeps its transition.
			const earlier = merged.get( key );
			// An accordion, card or field one layout could not operate keeps what another captured.
			if ( earlier?.accordion && ! next.accordion || earlier?.transformToggle && ! next.transformToggle || earlier?.fieldReveal && ! next.fieldReveal ) return merged;
			const kept = earlier?.states.filter( state => state.evidence && ! next.states.some( known => known.id === state.id ) ) ?? [];
			if ( earlier && kept.length ) next = { ...next,
				states: [ ...next.states, ...kept ],
				transitions: [ ...next.transitions, ...earlier.transitions.filter( edge => kept.some( state => state.id === edge.to ) ) ],
			};
			return merged.set( key, next );
		}, new Map< string, CapturedComponent >() ).values() ],
		states,
		routeNavigation: [ ...new Map( byIdentity( previous.routeNavigation ?? [], latest.routeNavigation ?? [], route => route.selector )
			.map( route => [ route.selector, route ] ) ).values() ],
		...( previous.uploads || latest.uploads ? { uploads: [ ...new Map( [ ...previous.uploads ?? [], ...latest.uploads ?? [] ]
			.map( field => [ JSON.stringify( field ), field ] ) ).values() ] } : {} ),
		...( initialDialogs.length > 0 ? { initialDialogs } : {} ),
	};
	// Whichever pass's markup was kept, each pass observed the panel at its own viewport.
	joinPanelBoxTrees( merged, [ previous, latest ] );
	return merged;
}

function mergeCapturedEvidenceInto< T extends { status: string } >(
	previous: T[],
	latest: T[],
	identity: ( state: T ) => string,
	limit = MAX_CAPTURED_DIALOGS,
	keepPrevious = false
): T[] {
	const merged = new Map< string, T >();
	for ( const state of previous ) merged.set( identity( state ), state );
	for ( const state of latest ) {
		const key = identity( state );
		const existing = merged.get( key );
		if ( keepPrevious && existing ) continue;
		if ( state.status === 'captured' || existing?.status !== 'captured' ) merged.set( key, state );
	}
	const states = Array.from( merged.values() );
	const ordered = [
		...states.filter( ( state ) => state.status === 'captured' ),
		...states.filter( ( state ) => state.status !== 'captured' ),
	];
	return Number.isFinite( limit ) ? ordered.slice( 0, limit ) : ordered;
}
