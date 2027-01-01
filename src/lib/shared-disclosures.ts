import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { withoutCaptureAttributes } from './interaction-projection.js';
import type { CaptureEntry } from './capture-export-collection.js';
import type { CapturedComponent } from './screenshot/component-states.js';
import { styleDeclarations } from './screenshot/dynamic-content-decisions.js';

const simpleId = /^#[a-zA-Z_][\w-]*$/;

type SharedDisclosure = {
	component: CapturedComponent;
	profile: string;
	owner: string;
	triggerMarkup: string;
	panelMarkup: string;
	outcome: string;
};

function resolvedNodes( $: CheerioAPI, selector: string ) {
	try {
		return $( selector ).toArray();
	} catch {
		// Older captures can contain selectors unsupported by the export parser.
		return [];
	}
}

/**
 * An element at rest, spelled one way. The probe records it from the live page
 * and the document is serialized for storage, so the same element can carry its
 * attributes in another order and its style declarations spaced differently.
 */
function restingMarkup( node: Cheerio<AnyNode>, trigger = false ): string {
	const copy = node.clone();
	// The explorer records this attribute even when the authored button lacks it.
	if ( trigger && copy.attr( 'aria-expanded' ) === 'false' ) copy.removeAttr( 'aria-expanded' );
	for ( const element of copy.find( '*' ).addBack().toArray() ) {
		if ( ! ( 'attribs' in element ) ) continue;
		element.attribs = Object.fromEntries( Object.entries( element.attribs )
			.map( ( [ name, value ] ): [ string, string ] => [ name, name === 'style' ? styleDeclarations( value ) : value ] )
			.sort( ( [ a ], [ b ] ) => ( a < b ? -1 : 1 ) ) );
	}
	return withoutCaptureAttributes( copy.toString() );
}

function uniqueTrigger( $: CheerioAPI, panel: Cheerio<AnyNode>, markup: string ) {
	return panel.siblings( 'button:not([aria-controls],[aria-haspopup])' ).filter( ( _, node ) => restingMarkup( $( node ), true ) === markup );
}

/**
 * A route sometimes carries the same chrome but lacks its interaction record.
 * Share only a reversible sibling disclosure with the same identified container
 * and identical closed trigger and panel. Positional addresses from the donor
 * are not portable across routes. This enriches export, not retained captures.
 */
export function reuseSharedDisclosures( entries: CaptureEntry[], readStagedHtml: ( entry: CaptureEntry ) => string ): void {
	const candidates = new Map<string, SharedDisclosure[]>();
	for ( const entry of entries ) {
		const documents = new Map<string, CheerioAPI>();
		for ( const component of entry.interactions?.components ?? [] ) {
			const { panel, viewport } = component;
			if ( component.kind !== 'disclosure' || component.status !== 'captured' || component.initial !== 'closed' || component.control || component.clipped || !panel || !simpleId.test( panel ) || !viewport?.id ) continue;
			if ( component.states.length !== 2 || component.states.some( state => state.evidence || state.boxTree ) ) continue;
			if ( component.transitions.length !== 2 || !component.transitions.every( edge => edge.trigger.action === 'click' && edge.trigger.selector === component.selector ) ) continue;
			if ( !component.transitions.some( edge => edge.from === 'closed' && edge.to === 'open' ) || !component.transitions.some( edge => edge.from === 'open' && edge.to === 'closed' ) ) continue;
			const document = entry.evidenceDocuments.find( row => row.state === viewport.id );
			if ( !document ) continue;
			const closed = load( component.states.find( state => state.id === 'closed' )?.html ?? '', {}, false );
			const open = load( component.states.find( state => state.id === 'open' )?.html ?? '', {}, false );
			const check = ( $: CheerioAPI, expanded: string ) => $.root().children().length === 2 && $.root().children().first().is( `button[aria-expanded="${ expanded }"]:not([aria-controls],[aria-haspopup])` ) && $.root().children().last().is( panel );
			if ( !check( closed, 'false' ) || !check( open, 'true' ) ) continue;
			const triggerMarkup = restingMarkup( closed.root().children().first(), true );
			const panelMarkup = restingMarkup( closed.root().children().last() );
			let source = documents.get( document.state );
			if ( !source ) documents.set( document.state, source = load( document.html ) );
			const sourcePanel = source( panel );
			const owner = `#${ sourcePanel.parent().attr( 'id' ) ?? '' }`;
			if ( sourcePanel.length !== 1 || !simpleId.test( owner ) || source( owner ).length !== 1 || restingMarkup( sourcePanel ) !== panelMarkup ) continue;
			const trigger = uniqueTrigger( source, sourcePanel, triggerMarkup );
			const addressed = resolvedNodes( source, component.selector );
			if ( trigger.length !== 1 || addressed.length !== 1 || addressed[0] !== trigger.get( 0 ) ) continue;
			const outcome = JSON.stringify( [ viewport.id, component.container, withoutCaptureAttributes( open.root().toString() ) ] );
			const rows = candidates.get( panel ) ?? [];
			rows.push( { component, profile: viewport.id, owner, triggerMarkup, panelMarkup, outcome } );
			candidates.set( panel, rows );
		}
	}
	if ( !candidates.size ) return;
	for ( const entry of entries ) {
		const report = entry.interactions;
		if ( !report ) continue;
		const html = readStagedHtml( entry );
		if ( !Array.from( candidates.keys() ).some( selector => html.includes( ` id="${ selector.slice( 1 ) }"` ) ) ) continue;
		const $ = load( html );
		const documents = new Map<string, CheerioAPI>();
		for ( const [ panelSelector, rows ] of candidates ) {
			const panel = $( panelSelector );
			if ( panel.length !== 1 ) continue;
			const panelMarkup = restingMarkup( panel );
			const matches = rows.flatMap( row => {
				if ( !panel.parent().is( row.owner ) || $( row.owner ).length !== 1 || panelMarkup !== row.panelMarkup ) return [];
				const restingClasses = row.component.container;
				if ( restingClasses && ( restingClasses.remove.some( name => !panel.parent().hasClass( name ) ) || restingClasses.add.some( name => panel.parent().hasClass( name ) ) ) ) return [];
				const trigger = uniqueTrigger( $, panel, row.triggerMarkup );
				if ( trigger.length !== 1 ) return [];
				const document = entry.evidenceDocuments.find( doc => doc.state === row.profile );
				if ( !document ) return [];
				let source = documents.get( document.state );
				if ( !source ) documents.set( document.state, source = load( document.html ) );
				const sourcePanel = source( panelSelector );
				if ( sourcePanel.length !== 1 || !sourcePanel.parent().is( row.owner ) || restingMarkup( sourcePanel ) !== row.panelMarkup ) return [];
				const sourceTrigger = uniqueTrigger( source, sourcePanel, row.triggerMarkup );
				const node = sourceTrigger.get( 0 );
				if ( sourceTrigger.length !== 1 || !node ) return [];
				const targetsTrigger = ( selector: string ) => resolvedNodes( source, selector ).includes( node );
				if ( report.components?.some( component => component.panel === panelSelector || targetsTrigger( component.selector ) ) || report.states.some( state => targetsTrigger( state.trigger.selector ) ) ) return [];
				const selector = `${ row.owner } > button:nth-of-type(${ trigger.prevAll( 'button' ).length + 1 })`;
				return [{ selector, ...row }];
			} );
			if ( !matches.length ) continue;
			const { selector, component, outcome } = matches[0]!;
			// Captures that disagree about the outcome do not establish shared behavior.
			if ( matches.some( match => match.selector !== selector || match.outcome !== outcome ) ) continue;
			( report.components ??= [] ).push( {
				...component,
				selector,
				states: component.states.map( state => ( { ...state, html: withoutCaptureAttributes( state.html ) } ) ),
				transitions: component.transitions.map( edge => ( { ...edge, trigger: { ...edge.trigger, selector } } ) ),
			} );
		}
	}
}
