/** Preserve responsive initial control state that a resize of the wide load
 * cannot reveal. Only project a repeatable, stylesheet-bounded state on the
 * same element tree; ordinary CSS reflow needs no second copy of its content.
 */
import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { projectViewportClassRules, VIEWPORT_CLASS_CONTRACTS_ATTRIBUTE, VIEWPORT_CLASS_PREFIX, VIEWPORT_CLASS_RULES_ATTRIBUTE, type WidthClassAlias } from './viewport-class-states.js';

const CONTROL = 'button[aria-pressed]';
const NARROW = `${ VIEWPORT_CLASS_PREFIX }narrow-state`;
const WIDE = `${ VIEWPORT_CLASS_PREFIX }wide-state`;

export function hasLoadControlState( html: string ): boolean {
	return load( html )( CONTROL ).length > 0;
}

/** Match by tree position only when the tags, authored identities and all
 * non-status copy agree. Ignore probe-owned attributes and invisible scripts.
 */
function snapshot( html: string ) {
	const $ = load( html );
	const nodes = $( 'body *' ).filter( ( _, node ) => $( node ).closest( 'script,style,template,noscript' ).length === 0 ).toArray();
	const indexes = new Map( nodes.map( ( node, index ) => [ node, index ] ) );
	const facts = nodes.map( node => {
		const el = $( node );
		const status = el.is( '[role="status"]' ) && el.children().length === 0;
		const pressed = el.is( CONTROL ) ? el.attr( 'aria-pressed' ) : undefined;
		const classes = [ ...new Set( ( el.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( token => token && ! token.startsWith( 'data-blocks-engine-capture-' ) ) ) ].sort();
		const text = el.contents().filter( ( _, child ) => child.type === 'text' ).text().replace( /\s+/g, ' ' ).trim();
		return {
			identity: JSON.stringify( [ indexes.get( node.parent as typeof node ) ?? -1, node.tagName, el.attr( 'id' ), el.attr( 'role' ), el.attr( 'name' ), el.attr( 'type' ), el.attr( 'href' ), status ? '' : text ] ),
			classes, pressed, statusText: status ? text : undefined,
		};
	} );
	return { $, nodes, facts };
}

function stateDifference( wide: string, narrow: string ) {
	const before = snapshot( wide );
	const after = snapshot( narrow );
	if ( before.facts.length !== after.facts.length || before.facts.some( ( fact, index ) => fact.identity !== after.facts[ index ]!.identity ) ) return undefined;
	const changes = before.facts.flatMap( ( fact, index ) => {
		const next = after.facts[ index ]!;
		const added = next.classes.filter( token => ! fact.classes.includes( token ) );
		const removed = fact.classes.filter( token => ! next.classes.includes( token ) );
		const pressed = next.pressed !== fact.pressed ? next.pressed : undefined;
		const text = next.statusText !== fact.statusText ? next.statusText : undefined;
		if ( ! added.length && ! removed.length && pressed === undefined && text === undefined ) return [];
		return [ { index, added, removed, pressed, text } ];
	} );
	return changes.some( change => change.pressed === 'true' ) ? changes : undefined;
}

/** Read a narrow state twice (at the probe width and at the breakpoint),
 * and confirm the wide state immediately above that authored boundary.
 * Limit work to three plausible boundaries and use no source JavaScript in
 * the result. The original document remains the capture-width baseline.
 */
export async function observeLoadControlState( baseline: string, narrowWidth: number, wideWidth: number, boundaries: readonly number[], open: ( width: number ) => Promise<string> ) {
	const candidates = [ ...new Set( boundaries ) ].filter( width => width >= narrowWidth && width < wideWidth ).sort( ( a, b ) => b - a );
	if ( ! candidates.length || ! hasLoadControlState( baseline ) ) return undefined;
	const narrow = await open( narrowWidth );
	const changes = stateDifference( baseline, narrow );
	if ( ! changes ) return undefined;
	const key = JSON.stringify( changes );
	const baselineFacts = JSON.stringify( snapshot( baseline ).facts );
	for ( const boundary of candidates.slice( 0, 3 ) ) {
		if ( JSON.stringify( stateDifference( baseline, await open( boundary ) ) ) !== key ) continue;
		if ( JSON.stringify( snapshot( await open( boundary + 1 ) ).facts ) !== baselineFacts ) continue;
		return { baseline, narrow, boundary };
	}
	return undefined;
}

export function projectLoadControlState( html: string, evidence: Awaited<ReturnType<typeof observeLoadControlState>>, linkedSheet: Parameters<typeof projectViewportClassRules>[1] ): string {
	if ( ! evidence ) return html;
	// Use the pre-sweep HTML for correspondence. The export may already have
	// learned styles, but its body still has that same initial topology.
	const { $, nodes, facts } = snapshot( html );
	const baseline = snapshot( evidence.baseline );
	if ( facts.length !== baseline.facts.length || facts.some( ( fact, index ) => fact.identity !== baseline.facts[ index ]!.identity ) ) return html;
	const changes = stateDifference( evidence.baseline, evidence.narrow );
	if ( ! changes ) return html;
	const { boundary } = evidence;
	const narrow = `(max-width:${ boundary }px)`, wide = `(width > ${ boundary }px)`;
	const aliases = new Map<string, WidthClassAlias>();
	for ( const change of changes ) {
		const node = $( nodes[ change.index ]! );
		for ( const [ tokens, media ] of [ [ change.added, narrow ], [ change.removed, `(min-width:${ boundary + 1 }px)` ] ] as const ) {
			for ( const token of tokens ) {
				const alias = `${ VIEWPORT_CLASS_PREFIX }${ createHash( 'sha256' ).update( JSON.stringify( [ token, media ] ) ).digest( 'hex' ).slice( 0, 12 ) }`;
				aliases.set( alias, { token, alias, media } );
				node.removeClass( token ).addClass( alias );
			}
		}
		if ( change.pressed === undefined && change.text === undefined ) continue;
		const copy = node.clone().addClass( NARROW );
		// The alternate presentation is not a second authored target or a
		// second observation of the same node.
		copy.find( '*' ).addBack().each( ( _, element ) => {
			for ( const name of Object.keys( $( element ).attr() ?? {} ) ) if ( name === 'id' || name.startsWith( 'data-blocks-engine-' ) ) $( element ).removeAttr( name );
		} );
		if ( change.pressed !== undefined ) copy.attr( 'aria-pressed', change.pressed );
		if ( change.text !== undefined ) copy.text( change.text );
		node.addClass( WIDE ).after( copy );
	}
	$( 'head' ).append( `<style ${ VIEWPORT_CLASS_RULES_ATTRIBUTE }>@media${ narrow }{.${ WIDE }{display:none!important}}@media${ wide }{.${ NARROW }{display:none!important}}</style>` );
	if ( ! aliases.size ) return $.html();
	$( 'body' ).attr( VIEWPORT_CLASS_CONTRACTS_ATTRIBUTE, JSON.stringify( [ ...aliases.values() ] ) );
	return projectViewportClassRules( $.html(), linkedSheet );
}
