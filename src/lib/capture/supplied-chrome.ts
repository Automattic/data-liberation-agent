/** Pair supplied landmarks with a browser route's actual source response, then
 * transfer the serialized DOM and only the replay evidence owned by that DOM. */
import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import { authoredBaseUrl } from '../document-resource-base.js';
import { isElementNode } from '../html-nodes.js';
import { componentReplayStates, routeComponents } from '../screenshot/component-states.js';
import type { CapturedDialogInteraction, CapturedInitialDialog, InteractionStatesReport } from '../screenshot/interaction-capture.js';

const LANDMARK = 'header,footer,nav,dialog,[role="banner"],[role="contentinfo"],[role="navigation"],[role="dialog"]';
const LOCAL = 'main,article,section,aside,template';
const NODE_ID = 'data-blocks-engine-node-id';
const current = ( token: string ) => /(?:^|[^a-z0-9])(?:active|current|selected)(?:$|[^a-z0-9])/i.test( token );
const tokens = ( value = '' ) => value.split( /\s+/ ).filter( Boolean );
const tree = ( $: CheerioAPI, node: Element ) => [ node, ...$( node ).find( '*' ).toArray() ];
const id = ( $: CheerioAPI, value: string ) => $( '[id]' ).filter( ( _, node ) => node.attribs.id === value ).toArray();
const inside = ( $: CheerioAPI, root: Element, node: Element ) => root === node || $( node ).parents().toArray().includes( root );
const address = ( $: CheerioAPI, node: Element ): string => [ node, ...$( node ).parentsUntil( 'html' ).toArray() ].reverse().map( element =>
	`${ element.name }:nth-of-type(${ $( element ).prevAll( element.name ).length + 1 })` ).join( ' > ' );

function select( $: CheerioAPI, selector: string, tag: string ): Element[] {
	try { return $< Element, string >( selector ).filter( ( _, node ) => node.name === tag ).toArray(); } catch { return []; }
}

function signature( $: CheerioAPI, root: Element ): string {
	const copy = $( root ).clone();
	copy.find( '*' ).addBack().toArray().filter( isElementNode ).forEach( node => {
		delete node.attribs[ 'aria-current' ];
		const classes = tokens( node.attribs.class ).filter( token => !current( token ) );
		if ( classes.length ) node.attribs.class = classes.join( ' ' );
		else delete node.attribs.class;
	} );
	return $.html( copy );
}

function roots( $: CheerioAPI ): Element[] {
	return $( LANDMARK ).filter( ( _, node ) => !$( node ).parents( `${ LANDMARK },${ LOCAL }` ).length ).toArray();
}

function corresponding( source: CheerioAPI, captured: CheerioAPI, node: Element ): Element | undefined {
	const matches = node.attribs.id && id( source, node.attribs.id ).length === 1
		? id( captured, node.attribs.id ) : select( captured, address( source, node ), node.name );
	const match = matches.length === 1 ? matches[ 0 ] : undefined;
	return match?.name === node.name && match.attribs.id === node.attribs.id && match.attribs.role === node.attribs.role ? match : undefined;
}

interface Piece { source: Element; captured?: Element; key: string }
interface Group { pieces: Piece[]; states: CapturedDialogInteraction[]; initial: CapturedInitialDialog[] }

/** Index source-proven groups. A resting panel outside a landmark travels with
 * every landmark observed to control it, never as an independent donor. */
export function suppliedChromeDonor( url: string, sourceHtml: string, capturedHtml: string, report?: InteractionStatesReport ) {
	const source = load( sourceHtml );
	const captured = load( capturedHtml );
	const piece = ( node: Element ): Piece => ( { source: node, captured: corresponding( source, captured, node ), key: signature( source, node ) } );
	const groups: Group[] = roots( source ).map( node => ( { pieces: [ piece( node ) ], states: [], initial: [] } ) );
	const owner = ( node: Element ) => groups.find( group => group.pieces.some( row => inside( source, row.source, node ) ) );
	const capturedOwner = ( node: Element ) => groups.find( group => group.pieces.some( row => row.captured && inside( captured, row.captured, node ) ) );
	const merge = ( a: Group, b: Group ) => {
		if ( a === b ) return;
		a.pieces.push( ...b.pieces );
		a.states.push( ...b.states );
		a.initial.push( ...b.initial );
		groups.splice( groups.indexOf( b ), 1 );
	};
	const blocked = new Set< Piece >();
	const block = ( group: Group ) => group.pieces.forEach( row => blocked.add( row ) );
	const attach = ( group: Group, panel: Element ) => {
		const other = owner( panel );
		if ( other ) merge( group, other );
		else if ( !group.pieces.some( row => inside( source, panel, row.source ) ) ) group.pieces.push( piece( panel ) );
		else block( group );
	};
	for ( const control of source( '[aria-controls]' ).toArray() ) {
		const group = owner( control );
		if ( !group ) continue;
		for ( const target of tokens( control.attribs[ 'aria-controls' ] ) ) {
			const matches = id( source, target );
			if ( matches.length === 1 ) attach( group, matches[ 0 ] );
			else if ( matches.length > 1 ) block( group );
		}
	}
	// A control in page-local content cannot travel with an otherwise shared panel.
	for ( const control of source( '[aria-controls]' ).toArray() ) {
		if ( owner( control ) ) continue;
		for ( const target of tokens( control.attribs[ 'aria-controls' ] ) ) {
			for ( const panel of id( source, target ) ) {
				const group = owner( panel );
				if ( group ) block( group );
			}
		}
	}
	const states = report ? componentReplayStates( routeComponents( report ) ) : [];
	for ( const state of states ) {
		if ( ( state.kind && state.kind !== 'dialog' ) || !state.dialog || state.status !== 'captured' ) continue;
		const triggers = [ state.trigger, ...state.sharedTriggers ?? [] ];
		const owners = triggers.map( trigger => {
			const matches = select( captured, trigger.menuTriggerSelector ?? trigger.selector, trigger.menuTriggerSelector ? 'button' : trigger.tag );
			return matches.length === 1 ? capturedOwner( matches[ 0 ] ) : undefined;
		} );
		const panel = state.dialog.id ? id( source, state.dialog.id ) : select( source, state.dialog.selector, state.dialog.tag );
		const panelOwner = panel.length === 1 ? owner( panel[ 0 ] ) : undefined;
		const group = owners.find( Boolean );
		if ( !group ) { if ( panelOwner ) block( panelOwner ); continue; }
		if ( owners.some( candidate => !candidate ) || panel.length > 1 || state.dialog.htmlTruncated || state.error ) {
			owners.forEach( candidate => { if ( candidate ) block( candidate ); } );
			if ( panelOwner ) block( panelOwner );
			continue;
		}
		for ( const other of new Set( owners ) ) if ( other ) merge( group, other );
		if ( panel.length === 1 ) attach( group, panel[ 0 ] );
		else if ( select( captured, state.dialog.selector, state.dialog.tag ).length ) { block( group ); continue; }
		group.states.push( state );
	}
	for ( const initial of report?.initialDialogs ?? [] ) {
		const panel = select( source, initial.dialog.selector, initial.dialog.tag );
		const group = panel.length === 1 ? owner( panel[ 0 ] ) : undefined;
		if ( group && !initial.dialog.htmlTruncated && initial.dismissal?.verified ) group.initial.push( initial );
	}
	return { url, base: authoredBaseUrl( sourceHtml, url ), captured, report,
		runtime: runtime( source ), groups: groups.filter( group => group.pieces.every( row => row.captured && !blocked.has( row ) ) ) };
}

type Donor = ReturnType< typeof suppliedChromeDonor >;
const runtime = ( $: CheerioAPI ) => $( 'script,template' ).toArray().map( node => $.html( node ) ).join( '\n' );

/** Overlay current-page marks only when the authored node can be identified in
 * the captured copy. A changed structure with ambiguous marks is not a match. */
function withCurrent( $: CheerioAPI, donor: Donor, piece: Piece, target: Element ) {
	const root = piece.captured!;
	const clone = donor.captured( root ).clone();
	const from = tree( donor.captured, root );
	const to = tree( donor.captured, clone.get( 0 )! );
	const authored = tree( $, target );
	const hasMarks = ( node: Element ) => node.attribs[ 'aria-current' ] !== undefined || tokens( node.attribs.class ).some( current );
	if ( !from.some( hasMarks ) && !authored.some( hasMarks ) ) return clone;
	if ( from.length !== authored.length || from.some( ( node, i ) => node.name !== authored[ i ].name ||
		node.attribs.id !== authored[ i ].attribs.id || node.attribs.href !== authored[ i ].attribs.href ) ) return undefined;
	for ( const [ i, node ] of to.entries() ) {
		const local = authored[ i ].attribs;
		const aria = local[ 'aria-current' ];
		if ( aria !== undefined ) node.attribs[ 'aria-current' ] = aria;
		else delete node.attribs[ 'aria-current' ];
		const capturedClasses = tokens( node.attribs.class );
		const localMarks = tokens( local.class ).filter( current );
		if ( capturedClasses.filter( current ).join( ' ' ) !== localMarks.join( ' ' ) ) {
			const classes = capturedClasses.filter( token => !current( token ) ).concat( localMarks );
			if ( classes.length ) node.attribs.class = classes.join( ' ' );
			else delete node.attribs.class;
		}
	}
	return clone;
}

function collision( $: CheerioAPI, replacements: Array< { target: Element; clone: Cheerio< Element > } > ): boolean {
	for ( const attr of [ 'id', NODE_ID ] ) {
		const taken = new Set( $< Element, string >( `[${ attr }]` ).toArray().filter( node => !replacements.some( row => inside( $, row.target, node ) ) ).map( node => node.attribs[ attr ] ) );
		for ( const { clone } of replacements ) {
			for ( const node of clone.find( `[${ attr }]` ).addBack( `[${ attr }]` ).toArray().filter( isElementNode ) ) {
				const value = node.attribs[ attr ];
				if ( taken.has( value ) ) return true;
				taken.add( value );
			}
		}
	}
	return false;
}

export function applySuppliedChrome( html: string, url: string, donors: readonly Donor[] ): { html: string; interactions?: InteractionStatesReport } {
	if ( !donors.length ) return { html };
	const $ = load( html );
	const base = authoredBaseUrl( html, url );
	const directory = ( value: string ) => new URL( '.', value ).href;
	const targetRuntime = runtime( $ );
	const changed = new Set< Element >();
	let interactions: InteractionStatesReport | undefined;
	for ( const donor of donors ) {
		// Relative URLs in captured HTML and in replay snapshots must still name
		// the same assets. Different authored bases are not interchangeable.
		if ( directory( base ) !== directory( donor.base ) || ( base !== url || donor.base !== donor.url ) && base !== donor.base ) continue;
		for ( const group of donor.groups ) {
			if ( group.states.length && donor.runtime !== targetRuntime ) continue;
			const replacements = group.pieces.flatMap( piece => {
				const source = piece.source;
				const matches = source.attribs.id ? id( $, source.attribs.id ) : roots( $ ).filter( node => node.name === source.name );
				const matching = matches.filter( node => signature( $, node ) === piece.key );
				if ( matching.length !== 1 || [ ...changed ].some( node => inside( $, node, matching[ 0 ] ) || inside( $, matching[ 0 ], node ) ) ) return [];
				const clone = withCurrent( $, donor, piece, matching[ 0 ] );
				return clone ? [ { target: matching[ 0 ], clone, piece } ] : [];
			} );
			if ( replacements.length !== group.pieces.length || replacements.some( ( row, i ) =>
				replacements.some( ( other, j ) => i !== j && inside( $, row.target, other.target ) ) ) || collision( $, replacements ) ) continue;
			for ( const { target, clone } of replacements ) $( target ).replaceWith( clone );
			const sameAddress = ( selector: string, tag: string, mayBeAbsent = false ) => {
				const original = select( donor.captured, selector, tag );
				const local = select( $, selector, tag );
				if ( mayBeAbsent && !original.length && !local.length ) return true;
				return original.length === 1 && local.length === 1 && replacements.some( ( { clone, piece } ) =>
					tree( $, clone.get( 0 )! ).indexOf( local[ 0 ] ) >= 0 &&
					tree( $, clone.get( 0 )! ).indexOf( local[ 0 ] ) === tree( donor.captured, piece.captured! ).indexOf( original[ 0 ] ) );
			};
			const valid = group.states.every( state => [ state.trigger, ...state.sharedTriggers ?? [] ].every( trigger =>
				!trigger.menuTriggerSelector && sameAddress( trigger.selector, trigger.tag ) ) && sameAddress( state.dialog!.selector, state.dialog!.tag, true ) ) &&
				group.initial.every( state => sameAddress( state.dialog.selector, state.dialog.tag ) );
			if ( !valid ) {
				for ( const { target, clone } of replacements ) clone.replaceWith( target );
				continue;
			}
			for ( const { clone } of replacements ) changed.add( clone.get( 0 )! );
			if ( donor.report && ( group.states.length || group.initial.length ) ) {
				const { schema, viewport, capturedAt } = donor.report;
				interactions ??= { schema, viewport, capturedAt, sourceUrl: url, states: [], initialDialogs: [] };
				interactions.states.push( ...group.states.map( state => ( { ...state, reusedFrom: donor.url } ) ) );
				interactions.initialDialogs!.push( ...group.initial );
			}
		}
	}
	return { html: changed.size ? $.html() : html, interactions };
}
