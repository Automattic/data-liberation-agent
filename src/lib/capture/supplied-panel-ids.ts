import { load } from 'cheerio';
import type { Element } from 'domhandler';
import { rewriteCssUrlReferences } from '../css-url-escapes.js';
import { ID_REFERENCE_ATTRIBUTES } from '../html-nodes.js';

const PANEL = 'data-blocks-engine-capture-dialog-panel';
const OPEN = 'data-blocks-engine-capture-dialog-panel-state';
const REST = 'data-blocks-engine-capture-existing-panel';

/** Replay can clone one authored dialog for multiple launchers. Within a mixed
 * export, give each copy unique IDs in both its resting and opened markup. */
export function uniqueSuppliedPanelIds( html: string, aliases: Map< string, string | string[] > ): string {
	if ( !html.includes( PANEL ) ) return html;
	const $ = load( html );
	const taken = new Set( $( '[id]' ).toArray().map( node => node.attribs.id ) );
	const seen = new Set( $( `[id]:not([${ PANEL }] *)` ).toArray().map( node => node.attribs.id ) );
	let changed = false;
	for ( const panel of $( `[${ PANEL }]` ).toArray() ) {
		const surface = $( panel );
		const controls = $( `[${ OPEN }]` ).filter( ( _, node ) => node.attribs[ 'aria-controls' ] === panel.attribs.id );
		const snapshots = [ ...controls.toArray().map( node => {
			const state = JSON.parse( node.attribs[ OPEN ] ) as { html: string };
			return { state, save: () => { node.attribs[ OPEN ] = JSON.stringify( state ); } };
		} ), ...[ panel ].flatMap( node => {
			if ( !node.attribs[ REST ] ) return [];
			const state = JSON.parse( node.attribs[ REST ] ) as { resting: { html?: string }; opened: { html?: string } };
			return [ state.resting, state.opened ].map( surfaceState => ( { state: surfaceState, save: () => { node.attribs[ REST ] = JSON.stringify( state ); } } ) );
		} ) ].flatMap( row => row.state.html === undefined ? [] : [ { ...row, document: load( row.state.html, null, false ) } ] );
		const ids = new Set( [ ...surface.find( '[id]' ).toArray(), ...snapshots.flatMap( row => row.document( '[id]' ).toArray() ) ].map( node => node.attribs.id ) );
		for ( const value of ids ) taken.add( value );
		const renamed = new Map< string, string >();
		for ( const value of ids ) {
			if ( !seen.has( value ) ) { seen.add( value ); continue; }
			let alias = `${ value }--${ panel.attribs.id }`;
			while ( taken.has( alias ) ) alias += '-copy';
			taken.add( alias );
			seen.add( alias );
			renamed.set( value, alias );
			aliases.set( value, [ ...[ aliases.get( value ) ?? [] ].flat(), alias ].filter( ( val, i, list ) => list.indexOf( val ) === i ) );
		}
		if ( !renamed.size ) continue;
		changed = true;
		const fragment = ( value: string ) => value.startsWith( '#' ) && renamed.has( value.slice( 1 ) ) ? `#${ renamed.get( value.slice( 1 ) ) }` : value;
		const rewrite = ( nodes: Element[] ) => {
			for ( const { attribs } of nodes ) {
				if ( renamed.has( attribs.id ) ) attribs.id = renamed.get( attribs.id )!;
				for ( const name of ID_REFERENCE_ATTRIBUTES ) if ( attribs[ name ] ) attribs[ name ] = attribs[ name ].replace( /\S+/g, value => renamed.get( value ) ?? value );
				for ( const name of [ 'href', 'xlink:href' ] ) if ( attribs[ name ] ) attribs[ name ] = fragment( attribs[ name ] );
				for ( const name of Object.keys( attribs ) ) if ( attribs[ name ].includes( 'url(' ) ) attribs[ name ] = rewriteCssUrlReferences( attribs[ name ], fragment );
			}
		};
		rewrite( surface.find( '*' ).toArray() );
		for ( const row of snapshots ) {
			rewrite( row.document< Element, string >( '*' ).toArray() );
			row.state.html = row.document.html();
			row.save();
		}
	}
	return changed ? $.html() : html;
}
