import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { positionalSelectorPath } from './positional-selector.js';
import { resolveDisclosureControl } from './screenshot/disclosure-control.js';
import type { CapturedComponent } from './screenshot/component-states.js';
import type { CapturedDialogInteraction, InteractionStatesReport } from './screenshot/interaction-capture.js';

/** Capture marks every serialized element with its node id; derivation keeps the representative's skeleton ids. */
const NODE_ID = 'data-blocks-engine-node-id';

/**
 * Fields that describe the capture run, not the page's behaviour. `htmlBytes`
 * counts the panel HTML with its per-document capture numbering, which the
 * comparison strips from `html` itself. `boxTree` is measured geometry.
 */
const RUN_FIELDS = new Set( [ 'capturedAt', 'sourceUrl', 'coverage', 'reusedFrom', 'htmlBytes', 'boxTree' ] );

/** Capture bookkeeping: per-document numbering and probe markers, not page markup. */
const CAPTURE_ATTRIBUTE = /^data-(?:blocks-engine-[\w-]+|lib-(?:visible-before|offscreen-pos|motion-reveal))$/;
const CAPTURE_ATTRIBUTE_MARKUP = / data-(?:blocks-engine-[\w-]+|lib-(?:visible-before|offscreen-pos|motion-reveal))="[^"]*"/g;

/** Components whose panel opens on top of the page. */
const POPUP_KINDS = new Set< string >( [ 'menu', 'dialog', 'listbox' ] );

/** A panel without the page position its script wrote on it. */
function withoutPlacement( html: string ): string {
	return html.replace( /^(<[^>]*?\sstyle=")([^"]*)/, ( _, before: string, style: string ) => before + style.replace( /(^|;)\s*(?:top|right|bottom|left)\s*:\s*-?[\d.]+px\s*(?=;|$)/g, '$1' ) );
}

/** Captured markup without its per-document capture bookkeeping. */
export function withoutCaptureAttributes( html: string ): string {
	return html.replace( CAPTURE_ATTRIBUTE_MARKUP, '' );
}

/** HTML attributes whose values are element ids. */
const ID_REFERENCE = /\b(?:id|for|aria-controls|aria-labelledby|aria-describedby|aria-owns)=\\"([^\\"]+)\\"/g;

function escapeRegExp( value: string ): string {
	return value.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' );
}

/** Rename whole-token occurrences of each key in one pass, so renames never chain. */
function renameTokens( json: string, renames: ReadonlyMap< string, string > ): string {
	if ( ! renames.size ) return json;
	const pattern = new RegExp( `(?<![\\w-])(?:${ [ ...renames.keys() ].map( escapeRegExp ).join( '|' ) })(?![\\w-])`, 'g' );
	return json.replace( pattern, token => renames.get( token ) ?? token );
}

function elementChildren( node: AnyNode ): Element[] {
	return 'children' in node ? node.children.filter( ( child ): child is Element => child.type === 'tag' || child.type === 'script' || child.type === 'style' ) : [];
}

function pageAttributes( element: Element ): Record< string, string > {
	return Object.fromEntries( Object.entries( element.attribs ).filter( ( [ name ] ) => ! CAPTURE_ATTRIBUTE.test( name ) ) );
}

/** Element-child paths from `root`, in document order, with their elements. */
function elementPaths( root: Element, path: number[] = [] ): Array< [ number[], Element ] > {
	return [ [ path, root ], ...elementChildren( root ).flatMap( ( child, index ) => elementPaths( child, [ ...path, index ] ) ) ];
}

function atPath( root: Element, path: number[] ): Element | undefined {
	let node: Element | undefined = root;
	for ( const index of path ) node = node ? elementChildren( node )[ index ] : undefined;
	return node;
}

function byId( $: cheerio.CheerioAPI, id: string | undefined ): Element | undefined {
	return id ? $( '[id]' ).filter( ( _, node ) => $( node ).attr( 'id' ) === id ).get( 0 ) as Element | undefined : undefined;
}

/** The capture's positional address: `body > tag:nth-of-type(n) > …`. */
function positionalSelector( element: Element ): string {
	let root = element;
	while ( root.tagName !== 'body' && root.parent?.type === 'tag' ) root = root.parent as Element;
	return root === element ? 'body' : positionalSelectorPath( element, { stop: root, prefix: 'body > ' } );
}

/** What makes two elements instances of one widget part. */
function shape( element: Element ): string {
	return [ element.tagName, element.attribs.class, element.attribs.role, element.attribs[ 'data-hook' ] ].join( '|' );
}

/** An element's text and nested tags: what attribute changes alone cannot turn into another state. */
function wording( $: cheerio.CheerioAPI, root: Element ): string {
	return JSON.stringify( [ $( root ).text(), elementPaths( root ).map( ( [ path, element ] ) => [ path, element.tagName ] ) ] );
}

/**
 * One observed component state replayed on the member's own markup. The
 * state is serialized source elements (the trigger, then the panel it
 * controls); each is located in the representative's document, and the
 * attributes the state changed there are changed on the member's
 * corresponding element. The member keeps its own content, as its live page
 * would after the same interaction.
 */
function replayState( html: string, rep: cheerio.CheerioAPI, repRoot: Element, member: cheerio.CheerioAPI, memberRoot: Element ): string | undefined {
	const state = cheerio.load( html, null, false );
	const replayed: string[] = [];
	for ( const [ index, observed ] of elementChildren( state.root()[ 0 ]! ).entries() ) {
		const controlled = index > 0 && observed.attribs.id !== undefined && observed.attribs.id === repRoot.attribs[ 'aria-controls' ];
		const source = index === 0 ? repRoot : byId( rep, observed.attribs.id );
		const node = source?.attribs[ NODE_ID ];
		const target = index === 0 ? memberRoot : controlled ? byId( member, memberRoot.attribs[ 'aria-controls' ] ) : node ? member( `[${ NODE_ID }="${ node }"]` ).get( 0 ) as Element | undefined : undefined;
		if ( ! source || ! target ) return undefined;
		const clone = cheerio.load( member.html( target ), null, false );
		const cloneRoot = elementChildren( clone.root()[ 0 ]! )[ 0 ]!;
		// An open trigger can carry another label or icon. A member with the same
		// resting content shows that one; any other keeps its own.
		const relabelled = index === 0 && wording( rep, source ) !== wording( state, observed );
		if ( relabelled && withoutCaptureAttributes( rep( source ).html() ?? '' ) === withoutCaptureAttributes( member( target ).html() ?? '' ) ) clone( cloneRoot ).html( state( observed ).html() ?? '' );
		for ( const [ path, before ] of relabelled ? [ [ [], source ] as [ number[], Element ] ] : elementPaths( source ) ) {
			const after = atPath( observed, path );
			if ( ! after || after.tagName !== before.tagName ) return undefined;
			const from = pageAttributes( before );
			const to = pageAttributes( after );
			if ( JSON.stringify( from ) === JSON.stringify( to ) ) continue;
			const element = atPath( cloneRoot, path );
			if ( ! element || element.tagName !== before.tagName ) return undefined;
			for ( const name of Object.keys( from ) ) if ( ! ( name in to ) ) delete element.attribs[ name ];
			for ( const [ name, value ] of Object.entries( to ) ) if ( from[ name ] !== value ) element.attribs[ name ] = value;
		}
		replayed.push( clone.html() );
	}
	return replayed.join( '' );
}

/**
 * Replayed states carry the member's markup only: the probe evidence a state
 * was observed with describes the representative's control, and export reads
 * it solely to keep gallery carousels, which do not replay.
 */
function replayComponent( component: CapturedComponent, rep: cheerio.CheerioAPI, repRoot: Element, member: cheerio.CheerioAPI, memberRoot: Element, selector: string ): CapturedComponent | undefined {
	if ( component.states.some( state => state.evidence?.gallery ) ) return undefined;
	const states = component.states.map( state => state.html ? replayState( state.html, rep, repRoot, member, memberRoot ) : state.html );
	if ( states.some( html => html === undefined ) ) return undefined;
	const readdressed = selector === component.selector ? component : JSON.parse( renameTokens( JSON.stringify( component ), new Map( [ [ component.selector, selector ] ] ) ) ) as CapturedComponent;
	return { ...readdressed, states: component.states.map( ( state, index ) => ( { id: state.id, html: states[ index ]! } ) ) };
}

/** A tablist can match verbatim while each page supplies different pane content. */
function projectTabPanes( component: CapturedComponent, rep: cheerio.CheerioAPI, member: cheerio.CheerioAPI ): CapturedComponent | undefined {
	const states: CapturedComponent[ 'states' ] = [];
	for ( const state of component.states ) {
		const id = cheerio.load( state.html, null, false )( '[role="tabpanel"]' ).first().attr( 'id' );
		const target = byId( member, id );
		const node = target?.attribs[ NODE_ID ];
		const source = node ? rep( `[${ NODE_ID }="${ node }"]` ).get( 0 ) as Element | undefined : byId( rep, id );
		if ( ! source || ! target ) return undefined;
		const html = pageMarkup( rep, source ) === pageMarkup( member, target )
			? state.html : replayState( state.html, rep, source, member, target );
		if ( ! html ) return undefined;
		states.push( { id: state.id, html } );
	}
	return { ...component, states };
}

/** An element and the region it controls, without capture bookkeeping. */
function pageMarkup( $: cheerio.CheerioAPI, root: Element ): string {
	return [ root, byId( $, root.attribs[ 'aria-controls' ] ) ].map( element => element ? $.html( element ).replace( CAPTURE_ATTRIBUTE_MARKUP, '' ) : '' ).join( '' );
}

/**
 * The representative's components as they hold on the member. A component
 * the member shares verbatim keeps the representative's evidence; one whose
 * markup the member changed replays its states on the member's markup. A
 * component inside the member's own content (an FAQ accordion in a post
 * body) is one instance of a widget the member may repeat a different number
 * of times: every member instance of the same widget part replays the
 * representative's corresponding instance, addressed where it sits in the
 * member's document.
 */
function projectComponents( components: readonly CapturedComponent[], rep: cheerio.CheerioAPI, member: cheerio.CheerioAPI, panels: PanelPairs ): Array< Projected< CapturedComponent > > {
	const projected: Array< Projected< CapturedComponent > > = [];
	const widgets = new Map< string, Array< { index: number; component: CapturedComponent; root: Element } > >();
	for ( const [ index, component ] of components.entries() ) {
		const push = ( item: CapturedComponent ) => projected.push( { index, item } );
		if ( component.existingPanels && component.status === 'captured' ) {
			const projectedTabs = projectTabPanes( component, rep, member );
			if ( projectedTabs ) push( projectedTabs );
			continue;
		}
		let root: Element | undefined;
		try {
			root = component.status === 'captured' ? ( component.control ? resolveDisclosureControl( rep, component.control ) : rep( component.selector ) ).get( 0 ) as Element | undefined : undefined;
		} catch {
			root = undefined;
		}
		// An opened popup is recorded as its panel alone, without the trigger.
		if ( isOpenedPopup( component ) ) {
			// Export replays the evidence, so it holds the member's values too.
			const states = component.states.map( state => {
				const html = state.html && withMemberValues( state.html, panels );
				const evidence = state.evidence && projectPopup( state.evidence, panels );
				return html === undefined || state.evidence && ! evidence ? undefined : { ...state, html, ...( evidence ? { evidence } : {} ) };
			} );
			if ( states.every( state => state !== undefined ) ) push( { ...component, states } );
			continue;
		}
		// A popup nobody opened records only the representative's own markup.
		if ( POPUP_KINDS.has( component.kind ) && component.status !== 'captured' ) continue;
		if ( ! root ) {
			push( component );
			continue;
		}
		const node = root.attribs[ NODE_ID ];
		const memberRoot = node ? member( `[${ NODE_ID }="${ node }"]` ).get( 0 ) as Element | undefined : undefined;
		if ( component.accordion ) {
			// Unmounted answers are in neither document, so only identical questions show they agree.
			const shared = memberRoot && pageMarkup( rep, root ) === pageMarkup( member, memberRoot );
			push( shared ? component : { selector: component.selector, kind: component.kind, initial: component.initial, states: [ { id: component.initial, html: '' } ], transitions: [], status: 'partial', reason: 'answers were not observed on this page' } );
			continue;
		}
		if ( memberRoot ) {
			// A proven control does not name its panel, so its own markup alone never shows the panels agree.
			const kept = ! component.control && pageMarkup( rep, root ) === pageMarkup( member, memberRoot ) ? component : replayComponent( component, rep, root, member, memberRoot, component.selector );
			if ( kept ) push( kept );
			continue;
		}
		if ( positionalSelector( root ) !== component.selector ) continue;
		const key = `${ component.kind } ${ shape( root ) }`;
		widgets.set( key, [ ...( widgets.get( key ) ?? [] ), { index, component, root } ] );
	}
	for ( const instances of widgets.values() ) {
		// The nearest skeleton ancestor bounds where the member's instances are.
		const anchor = rep( instances[ 0 ]!.root ).parents( `[${ NODE_ID }]` ).toArray().map( node => member( `[${ NODE_ID }="${ ( node as Element ).attribs[ NODE_ID ] }"]` ).get( 0 ) ).find( Boolean );
		if ( ! anchor ) continue;
		const key = shape( instances[ 0 ]!.root );
		member( anchor ).find( '*' ).toArray().filter( element => shape( element as Element ) === key ).forEach( ( element, index ) => {
			const { index: source, component, root } = instances[ Math.min( index, instances.length - 1 ) ]!;
			const replayed = replayComponent( component, rep, root, member, element as Element, positionalSelector( element as Element ) );
			if ( replayed ) projected.push( { index: source, item: replayed } );
		} );
	}
	return projected;
}

/** The words an element holds itself, split where its child elements sit. */
function ownText( element: Element ): string[] {
	const texts = [ '' ];
	for ( const child of element.children ) {
		if ( child.type === 'text' ) texts[ texts.length - 1 ] += child.data;
		else if ( child.type !== 'comment' ) texts.push( '' );
	}
	return texts.map( text => text.replace( /\s+/g, ' ' ).trim() );
}

/** Both pages' resting panel for the id a projected popup gives its own. */
type PanelPairs = ( id: string | undefined ) => { source: Element; target?: Element } | undefined;

/**
 * A panel observed on the representative, holding the member's own values
 * where opening it changed nothing: a share menu names its page's address and
 * post number. A panel the representative does not hold at rest has none to
 * compare; verification proves that it is the same on another page. Undefined
 * when the member's own panel is missing or built differently, because the
 * observed one then still holds the representative's values.
 */
function withMemberValues( html: string, panels: PanelPairs ): string | undefined {
	const state = cheerio.load( html, null, false );
	let changed = false;
	for ( const observed of elementChildren( state.root()[ 0 ]! ) ) {
		const pair = panels( observed.attribs.id );
		if ( ! pair ) continue;
		const written = pair.target && writeMemberValues( observed, pair.source, pair.target );
		if ( written === undefined ) return undefined;
		changed ||= written;
	}
	return changed ? state.html() : html;
}

/** Whether `observed` changed, or undefined when the resting panels do not correspond. */
function writeMemberValues( observed: Element, source: Element, target: Element ): boolean | undefined {
	const own = new Map( elementPaths( target ).map( ( [ path, element ] ) => [ path.join(), element ] ) );
	const resting = elementPaths( source );
	if ( own.size !== resting.length ) return undefined;
	let changed = false;
	for ( const [ path, before ] of resting ) {
		const after = own.get( path.join() );
		if ( after?.tagName !== before.tagName ) return undefined;
		const [ from, to ] = [ pageAttributes( before ), pageAttributes( after ) ];
		const names = [ ...new Set( [ ...Object.keys( from ), ...Object.keys( to ) ] ) ].filter( name => from[ name ] !== to[ name ] );
		const [ label, text ] = [ ownText( before ), ownText( after ) ];
		const reworded = text.join( '\n' ) !== label.join( '\n' );
		if ( ! names.length && ! reworded ) continue;
		const opened = atPath( observed, path );
		if ( opened?.tagName !== before.tagName ) return undefined;
		if ( reworded ) {
			// Only a plain label can be exchanged without guessing where its words belong.
			if ( text.length > 1 || ownText( opened ).join( '\n' ) !== label[ 0 ] ) return undefined;
			cheerio.load( '' )( opened ).text( text[ 0 ]! );
			changed = true;
		}
		for ( const name of names ) {
			// The id was renamed with its references. A value that opening wrote stays; verification judges it.
			if ( opened.attribs[ name ] !== from[ name ] ) continue;
			if ( name in to ) opened.attribs[ name ] = to[ name ]!;
			else delete opened.attribs[ name ];
			changed = true;
		}
	}
	return changed;
}

function projectPopup( state: CapturedDialogInteraction, panels: PanelPairs ): CapturedDialogInteraction | undefined {
	if ( ! state.dialog ) return state;
	const html = withMemberValues( state.dialog.html, panels );
	return html === undefined ? undefined : { ...state, dialog: { ...state.dialog, html } };
}

/** An opened popup is recorded as its panel alone, without the trigger. */
function isOpenedPopup( component: CapturedComponent ): boolean {
	return POPUP_KINDS.has( component.kind ) && component.states.some( state => state.id === 'open' && state.html );
}

/** Every observed press of the report, the ones its components hold included. */
function observations( report: InteractionStatesReport ): CapturedDialogInteraction[] {
	return [ ...report.states, ...( report.components ?? [] ).flatMap( component => component.states.flatMap( state => state.evidence ?? [] ) ) ];
}

export function openedPopups( report: InteractionStatesReport ): CapturedDialogInteraction[] {
	return observations( report ).filter( state => state.status === 'captured' && state.dialog );
}

/**
 * The member's id for each id of the representative that a popup uses.
 * Skeleton nodes keep their number in a derived page. Content the member
 * supplies as a whole has no numbers: there a popup's button is the one of the
 * same kind and name at the same address, and it names its own panel.
 */
function memberIds( rep: cheerio.CheerioAPI, member: cheerio.CheerioAPI, report: InteractionStatesReport ): Map< string, string > {
	const ids = new Map< string, string >();
	const derived = new Map( member( `[id][${ NODE_ID }]` ).toArray().map( element => [ member( element ).attr( NODE_ID )!, member( element ).attr( 'id' )! ] ) );
	rep( `[id][${ NODE_ID }]` ).each( ( _, element ) => {
		const id = derived.get( rep( element ).attr( NODE_ID )! );
		if ( id !== undefined ) ids.set( rep( element ).attr( 'id' )!, id );
	} );
	const name = ( $: cheerio.CheerioAPI, element: Element ) => ( element.attribs[ 'aria-label' ] || $( element ).text() ).replace( /\s+/g, ' ' ).trim();
	for ( const { trigger, dialog } of observations( report ) ) {
		if ( ! dialog || ! trigger.id || ! /^body > /.test( trigger.selector ) ) continue;
		const source = rep( trigger.selector ).get( 0 ) as Element | undefined;
		const target = member( trigger.selector ).get( 0 ) as Element | undefined;
		if ( ! source || ! target || source.attribs.id !== trigger.id || target.attribs[ NODE_ID ] !== undefined || shape( source ) !== shape( target ) || name( rep, source ) !== name( member, target ) ) continue;
		for ( const attribute of [ 'id', 'aria-controls' ] ) {
			const [ from, to ] = [ source.attribs[ attribute ], target.attribs[ attribute ] ];
			if ( from && to && ! ids.has( from ) ) ids.set( from, to );
		}
	}
	return ids;
}

interface Projected< T > { index: number; item: T }

/** The representative's report on the derived page, each item with the index it was recorded at. */
function project( repHtml: string, derivedHtml: string, report: InteractionStatesReport ): { states: Array< Projected< CapturedDialogInteraction > >; components: Array< Projected< CapturedComponent > >; rest: InteractionStatesReport } {
	const rep = cheerio.load( repHtml );
	const member = cheerio.load( derivedHtml );
	const ids = memberIds( rep, member, report );
	const renames = new Map( [ ...ids ].filter( ( [ from, to ] ) => from !== to ) );
	const renamed = renames.size ? JSON.parse( renameTokens( JSON.stringify( report ), renames ) ) as InteractionStatesReport : report;
	const sources = new Map( [ ...ids ].map( ( [ from, to ] ) => [ to, from ] ) );
	const pairs = new Map< string, ReturnType< PanelPairs > >();
	const panels: PanelPairs = id => {
		if ( ! id ) return undefined;
		if ( ! pairs.has( id ) ) {
			const source = byId( rep, sources.get( id ) ?? id );
			pairs.set( id, source && { source, target: byId( member, id ) } );
		}
		return pairs.get( id );
	};
	return {
		rest: renamed,
		states: renamed.states.flatMap( ( state, index ) => {
			const item = projectPopup( state, panels );
			return item ? [ { index, item } ] : [];
		} ),
		components: projectComponents( renamed.components ?? [], rep, member, panels ),
	};
}

/**
 * The representative's interaction report as it holds on a document derived
 * from it. Derivation keeps the representative's skeleton nodes; where one
 * now carries the member's own id (a per-post control id), every reference to
 * the representative's id in the report names the member's id instead, a
 * dialog takes the values the member's own panel holds at rest, and
 * components inside member markup replay their states on it. A dialog whose
 * panel the member does not hold is left out, never shown with the
 * representative's values; `carried` collects the buttons of the others, as
 * the representative addresses them.
 */
export function projectInteractionReport( repHtml: string, derivedHtml: string, report: InteractionStatesReport | undefined, carried?: Set< string > ): InteractionStatesReport | undefined {
	if ( ! report ) return undefined;
	const { states, components, rest } = project( repHtml, derivedHtml, report );
	for ( const { trigger } of openedPopups( { ...report, states: states.map( ( { index } ) => report.states[ index ]! ), components: components.map( ( { index } ) => report.components![ index ]! ) } ) ) carried?.add( trigger.selector );
	return { ...rest, states: states.map( state => state.item ), ...( rest.components ? { components: components.map( component => component.item ) } : {} ) };
}

/**
 * One evidence item as export reads it. Ids referenced from serialized HTML
 * are numbered by first appearance: runtimes mint fresh ones on every load
 * (`collapsible-list-body-…`), and only which elements refer to each other
 * is behaviour.
 */
function canonical( item: unknown ): string {
	const json = JSON.stringify( item, ( key, value ) => {
		if ( RUN_FIELDS.has( key ) ) return undefined;
		// The offset from its trigger places the panel; the page position follows from the content above it.
		if ( value?.anchor && typeof value.html === 'string' ) return { ...value, html: withoutPlacement( value.html ) };
		return typeof value === 'string' ? value.replace( CAPTURE_ATTRIBUTE_MARKUP, '' ) : value;
	} );
	const refs = new Map< string, string >();
	for ( const [ , value ] of json.matchAll( ID_REFERENCE ) ) {
		for ( const id of value!.split( /\s+/ ) ) if ( id && ! refs.has( id ) ) refs.set( id, `ref-${ refs.size }` );
	}
	return renameTokens( json, refs );
}

function describe( item: string ): string {
	const parsed = JSON.parse( item ) as { kind?: string; selector?: string; trigger?: { label?: string; selector?: string } };
	return parsed.trigger?.label || parsed.trigger?.selector || `${ parsed.kind ?? 'item' } ${ parsed.selector ?? '' }`.trim();
}

/** What export replays of a component. A popup is replayed from its observation. */
function canonicalComponent( component: CapturedComponent ): string {
	const popup = isOpenedPopup( component );
	return canonical( { ...component, states: component.states.map( state => ( { id: state.id, html: popup ? withoutPlacement( state.html ) : state.html, ...( popup && state.evidence ? { evidence: state.evidence } : {} ) } ) ) } );
}

function evidence( report: InteractionStatesReport | undefined ) {
	return {
		states: ( report?.states ?? [] ).filter( state => state.status === 'captured' ).map( canonical ).sort(),
		components: ( report?.components ?? [] ).filter( component => component.status === 'captured' ).map( canonicalComponent ).sort(),
		// Compare both ends of the association by position. Export still checks the exact trigger and input IDs.
		uploads: ( report?.uploads ?? [] ).map( canonicalUpload ).sort(),
		'initial dialogs': ( report?.initialDialogs ?? [] ).map( canonical ).sort(),
		'route navigation': ( report?.routeNavigation ?? [] ).map( canonical ).sort(),
	};
}

function canonicalUpload( field: NonNullable< InteractionStatesReport[ 'uploads' ] >[ number ] ): string {
	return canonical( { ...field, id: undefined, triggerId: undefined } );
}

/**
 * Why a projected report differs from the member's own capture, comparing the
 * evidence export replays: captured states, captured components' states and
 * transitions, initially open dialogs and route navigation. Undefined when
 * they agree.
 */
export function interactionReportMismatch( projected: InteractionStatesReport | undefined, captured: InteractionStatesReport | undefined ): string | undefined {
	const expected = evidence( projected );
	const actual = evidence( captured );
	for ( const kind of Object.keys( expected ) as Array< keyof typeof expected > ) {
		const items = expected[ kind ];
		const capturedItems = actual[ kind ];
		const projectedOnly = items.filter( item => ! capturedItems.includes( item ) );
		const capturedOnly = capturedItems.filter( item => ! items.includes( item ) );
		if ( ! projectedOnly.length && ! capturedOnly.length && items.length === capturedItems.length ) continue;
		const named = capturedOnly.length ? `captured-only "${ describe( capturedOnly[ 0 ]! ) }"` : projectedOnly.length ? `projected-only "${ describe( projectedOnly[ 0 ]! ) }"` : 'duplicate items';
		return `${ kind }: ${ items.length } projected, ${ capturedItems.length } captured (${ named })`;
	}
	return undefined;
}

/** A popup without its button's address and its place next to it. */
function popupContent( { kind, trigger, dialog }: CapturedDialogInteraction ): string {
	return `${ dialog?.id } ` + canonical( { kind, trigger: { ...trigger, id: undefined, selector: undefined, menuTriggerSelector: undefined }, dialog: { ...dialog, selector: undefined, anchor: undefined, device: undefined, html: withoutPlacement( dialog?.html ?? '' ) } } );
}

/**
 * The representative's report, parted by what the verification page proves of
 * each interaction. `verified` ones hold on every page of the cluster:
 *
 * - The verification page recorded the same interaction.
 * - It holds the control but never pressed it, because a page can hide one of
 *   two buttons for the same popup, and the popup is the one that another
 *   button opened there.
 *
 * Every other one is `unverified`. Undefined parts hold nothing.
 */
export function partitionInteractions( repHtml: string, verifiedHtml: string, report: InteractionStatesReport | undefined, captured: InteractionStatesReport | undefined ): { mismatch?: string; verified?: InteractionStatesReport; unverified?: InteractionStatesReport } {
	const mismatch = interactionReportMismatch( projectInteractionReport( repHtml, verifiedHtml, report ), captured );
	if ( ! report || ! mismatch ) return { mismatch, verified: report };
	const projected = project( repHtml, verifiedHtml, report );
	const actual = evidence( captured );
	const proven = < T >( items: Array< Projected< T > >, index: number, matches: ( item: T ) => boolean ) => {
		const own = items.filter( item => item.index === index );
		return own.length > 0 && own.every( ( { item } ) => matches( item ) );
	};
	const matched = {
		states: report.states.map( ( state, index ) => state.status !== 'captured' || proven( projected.states, index, item => actual.states.includes( canonical( item ) ) ) ),
		components: ( report.components ?? [] ).map( ( component, index ) => component.status !== 'captured' || proven( projected.components, index, item => actual.components.includes( canonicalComponent( item ) ) ) ),
	};
	const popups = new Set( openedPopups( {
		...report,
		states: projected.states.filter( ( { index } ) => matched.states[ index ] ).map( ( { item } ) => item ),
		components: projected.components.filter( ( { index } ) => matched.components[ index ] ).map( ( { item } ) => item ),
	} ).map( popupContent ) );
	const pressed = new Set( ( captured ? observations( captured ) : [] ).map( state => state.trigger.selector ) );
	const verifier = cheerio.load( verifiedHtml );
	const secondButton = ( state: CapturedDialogInteraction ) => Boolean( state.dialog ) && ! pressed.has( state.trigger.selector ) && popups.has( popupContent( state ) ) && byId( verifier, state.trigger.id ) !== undefined;
	const keep = {
		states: matched.states.map( ( match, index ) => match || proven( projected.states, index, secondButton ) ),
		components: matched.components.map( ( match, index ) => match || proven( projected.components, index, item => isOpenedPopup( item ) && item.states.every( state => state.id !== 'open' || Boolean( state.evidence && secondButton( state.evidence ) ) ) ) ),
	};
	const part = ( kept: boolean ): InteractionStatesReport => ( {
		...report,
		states: report.states.filter( ( _, index ) => keep.states[ index ] === kept ),
		...( report.components ? { components: report.components.filter( ( _, index ) => keep.components[ index ] === kept ) } : {} ),
		...( report.uploads ? { uploads: report.uploads.filter( ( _, index ) => actual.uploads.includes( canonicalUpload( projected.rest.uploads![ index ]! ) ) === kept ) } : {} ),
		...( report.initialDialogs ? { initialDialogs: report.initialDialogs.filter( ( _, index ) => actual[ 'initial dialogs' ].includes( canonical( projected.rest.initialDialogs![ index ] ) ) === kept ) } : {} ),
		...( report.routeNavigation ? { routeNavigation: report.routeNavigation.filter( ( _, index ) => actual[ 'route navigation' ].includes( canonical( projected.rest.routeNavigation![ index ] ) ) === kept ) } : {} ),
	} );
	return { mismatch, verified: part( true ), unverified: part( false ) };
}

/** The report's opened popups whose button is not in `carried`, each named once. */
export function omittedPopups( report: InteractionStatesReport | undefined, carried: ReadonlySet< string > ): string[] {
	const omitted = ( report ? openedPopups( report ) : [] ).filter( ( { trigger } ) => ! carried.has( trigger.selector ) );
	return [ ...new Set( omitted.map( ( { trigger } ) => `popup "${ trigger.label ?? '' }" (${ trigger.selector })` ) ) ];
}
