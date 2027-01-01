import { existsSync, readFileSync } from 'node:fs';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { cascadedValue, resetDeviceMatches, restoredCascade } from './device-cascade.js';
import type { DeviceSources } from './device-copy-merge.js';
import { isElementNode } from './html-nodes.js';
import { indexElements } from './element-index.js';
import { boxTreePath, NODE_ID_ATTRIBUTE, type BoxTree } from './screenshot/box-tree.js';

/**
 * One copy of a component that a device renders at the end of one container and
 * the default at the start of the next (a heading that closes the first of two
 * stacked phone columns and opens the second desktop column). Its reading order
 * is the same on both, so the default's place serves the device too: there, the
 * component is pulled up over the first container, which keeps the room it had.
 *
 * Both containers keep their boxes, so whatever is painted between them stays.
 * The room is the measured height of the component; text that grows past it
 * pushes the second container's content down.
 */

export type DeviceBoxes = ( key: string ) => { nodes: BoxTree[ 'nodes' ]; viewport: string } | undefined;

/** Reads the boxes each device's capture of a page measured, when a merge asks for them. */
export function capturedBoxes( outputDir: string, sourcePath: string, defaultDocument: string ): DeviceBoxes {
	return key => {
		const path = boxTreePath( outputDir, key === defaultDocument ? sourcePath : sourcePath.replace( /^html\//, `html-${ key }/` ) );
		return existsSync( path ) ? { nodes: ( JSON.parse( readFileSync( path, 'utf8' ) ) as BoxTree ).nodes, viewport: key } : undefined;
	};
}

const UNRENDERED = new Set( [ 'script', 'style', 'link', 'meta', 'noscript', 'template' ] );
const CONTENT = 'img,svg,canvas,video,audio,iframe,embed,object,input,select,textarea,button,hr,picture';
const elements = ( node: Element ): Element[] => node.children.filter( ( child ): child is Element => isElementNode( child ) && ! UNRENDERED.has( child.tagName ) );
const parentOf = ( node: Element ): Element | undefined => node.parent && isElementNode( node.parent ) ? node.parent : undefined;
const holdsContent = ( $: cheerio.CheerioAPI, node: Element ): boolean => $( node ).text().trim() !== '' || $( node ).is( CONTENT ) || $( node ).find( CONTENT ).length > 0;
const byId = ( ids: ReadonlyMap<string, Element[]>, id: string ): Element | undefined => {
	const found = ids.get( id );
	return found?.length === 1 ? found[ 0 ] : undefined;
};

/** The other document's element at the same place below the nearest shared id. */
function counterpart( node: Element, otherIds: ReadonlyMap<string, Element[]>, moved: string ): Element | undefined {
	const steps: Array< { tag: string; index: number } > = [];
	let current: Element | undefined = node;
	for ( ; current && ! ( current.attribs.id && byId( otherIds, current.attribs.id ) ); current = parentOf( current ) ) {
		const parent = parentOf( current );
		if ( ! parent || current.attribs.id ) return undefined;
		steps.unshift( { tag: current.tagName, index: elements( parent ).filter( child => child.attribs.id !== moved ).indexOf( current ) } );
	}
	let place = current && byId( otherIds, current.attribs.id! );
	for ( const { tag, index } of steps ) {
		place = place && elements( place ).filter( child => child.attribs.id !== moved )[ index ];
		if ( place?.tagName !== tag ) return undefined;
	}
	return place;
}

/** The inline declarations `key` adds to elements of the default document, or undefined when its place cannot be expressed. */
export function placeMovedComponent( base: cheerio.CheerioAPI, id: string, key: string, sources: DeviceSources, boxes: DeviceBoxes | undefined, baseIds: ReadonlyMap<string, Element[]> = indexElements( base( '[id]' ), node => node.attribs.id ) ): Map< Element, string > | undefined {
	const source = sources( key ), tree = boxes?.( key );
	if ( ! source || ! tree ) return undefined; // no measured boxes
	const { $, styles } = source;
	const own = byId( baseIds, id ), theirs = byId( source.ids, id );
	const landing = own && parentOf( own ), left = theirs && parentOf( theirs );
	if ( ! own || ! theirs || ! landing || ! left ) return undefined; // no place
	const target = counterpart( landing, source.ids, id ), home = counterpart( left, baseIds, id );
	if ( ! target || ! home || target === left ) return undefined; // containers have no counterpart
	// Next to each other: nothing is read between the two places on the device.
	const lineage = [ target, ...$( target ).parents().toArray() ] as Element[];
	let before: Element = left;
	for ( let parent = parentOf( before ); parent && ! lineage.includes( parent ); parent = parentOf( before ) ) before = parent;
	const after = lineage[ lineage.indexOf( parentOf( before )! ) - 1 ];
	if ( ! after || $( before ).nextAll().toArray().find( node => ! UNRENDERED.has( node.tagName ) ) !== after ) return undefined; // containers are not neighbours
	const quiet = ( from: Element, to: Element, side: 'nextAll' | 'prevAll' ): boolean => {
		for ( let node = from; node !== to; node = parentOf( node )! )
			if ( $( node )[ side ]().toArray().some( sibling => ! UNRENDERED.has( sibling.tagName ) && holdsContent( $, sibling ) ) ) return false;
		return true;
	};
	if ( ! quiet( theirs, before, 'nextAll' ) || ! quiet( target, after, 'prevAll' ) ) return undefined; // other content lies between
	if ( elements( landing ).find( child => holdsContent( base, child ) ) !== own ) return undefined; // not the first in its container
	const box = ( node: Element ) => tree.nodes[ node.attribs[ NODE_ID_ATTRIBUTE ] ?? '' ]?.viewports[ tree.viewport ];
	const component = box( theirs ), room = box( left ), place = box( target );
	if ( ! component?.used_styles || ! room?.used_styles || ! place?.used_styles ) return undefined; // not measured
	const px = ( value: string | undefined ) => parseFloat( value ?? '' ) || 0;
	const near = ( a: number, b: number ) => Math.abs( a - b ) < 0.02;
	const inFlow = ( measured: typeof room ) => measured !== undefined && ! /^(?:absolute|fixed)$/.test( measured.used_styles.position ?? '' ) && measured.used_styles.display !== 'none' && ( measured.used_styles.float ?? 'none' ) === 'none';
	if ( ! inFlow( component ) || place.used_styles.display !== 'grid' || ! /^(?:grid|block)$/.test( room.used_styles.display ?? '' ) ) return undefined; // layout is not a stack
	if ( ! near( room.border_box.x, place.border_box.x ) || ! near( room.border_box.width, place.border_box.width ) || room.used_styles[ 'grid-template-columns' ] !== place.used_styles[ 'grid-template-columns' ] ) return undefined; // containers differ in width
	if ( [ 'padding-top', 'padding-left', 'padding-right', 'border-top', 'border-left', 'row-gap' ].some( name => px( place.used_styles[ name ] ) || px( room.used_styles[ name ] ) ) ) return undefined; // containers have spacing
	const height = cascadedValue( styles, $, left, 'height' );
	if ( height === null || ( height ?? 'auto' ) !== 'auto' || px( room.used_styles[ 'min-height' ] ) || ( room.used_styles[ 'max-height' ] ?? 'none' ) !== 'none' ) return undefined; // container height is fixed
	const others = elements( left ).filter( node => node !== theirs ).map( box );
	if ( others.some( other => ! other ) ) return undefined; // not measured
	const bottom = ( measured: NonNullable< typeof room > ) => measured.border_box.y + measured.border_box.height;
	const held = Math.max( room.border_box.y, ...others.filter( inFlow ).map( other => bottom( other! ) + px( other!.used_styles[ 'margin-bottom' ] ) ) );
	if ( held > component.border_box.y - px( component.used_styles[ 'margin-top' ] ) + 0.02 ) return undefined; // shares its row
	const kept = bottom( room ) - held;
	// The component takes a first row of its own that adds no height.
	const cells = /^(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)$/;
	const area = cells.exec( cascadedValue( styles, $, theirs, 'grid-area' ) ?? '1/1/2/2' );
	if ( ! area ) return undefined; // grid placement
	const result = new Map< Element, string >();
	for ( const node of elements( target ) ) {
		if ( ! inFlow( box( node ) ) ) continue;
		const placed = cells.exec( cascadedValue( styles, $, node, 'grid-area' ) ?? '' ), counter = counterpart( node, baseIds, id );
		if ( ! placed || ! counter ) return undefined; // grid placement
		result.set( counter, `grid-area:${ +placed[ 1 ]! + 1 } / ${ placed[ 2 ] } / ${ +placed[ 3 ]! + 1 } / ${ placed[ 4 ] }` );
	}
	const rows = cascadedValue( styles, $, target, 'grid-template-rows' );
	if ( ! rows || /^(?:subgrid|none|inherit|initial)|\[/.test( rows ) ) return undefined; // grid rows
	result.set( landing, `grid-template-rows:min-content ${ rows }` );
	result.set( home, `padding-bottom:${ +( px( room.used_styles[ 'padding-bottom' ] ) + kept ).toFixed( 3 ) }px` );
	// Every rule the component and its neighbours met before, they still meet.
	const region = [ before, after ], all = region.flatMap( node => [ node, ...$( node ).find( '*' ).toArray() ] ) as Element[];
	const markers = [ 'data-moved', 'data-landing', 'data-order' ];
	const changesSource = ! all.includes( theirs ) || ! all.includes( target ) ||
		all.some( node => markers.some( name => node.attribs[ name ] !== undefined ) );
	theirs.attribs[ 'data-moved' ] = ''; target.attribs[ 'data-landing' ] = '';
	all.forEach( ( node, index ) => { node.attribs[ 'data-order' ] = String( index ); } );
	const view = cheerio.load( $.html() );
	for ( const node of all ) for ( const name of markers ) delete node.attribs[ name ];
	if ( changesSource ) resetDeviceMatches( $ );
	view( '[data-landing]' ).prepend( view( '[data-moved]' ) );
	const copies = new Map( view( '[data-order]' ).toArray().map( node => [ node.attribs[ 'data-order' ], node ] ) );
	const compared = all.map( ( node, index ) => ( { own: node, merged: copies.get( String( index ) )!, style: node.attribs.style ?? '' } ) );
	view( '*' ).removeAttr( 'data-moved' ).removeAttr( 'data-landing' ).removeAttr( 'data-order' );
	const restored = restoredCascade( styles, $, view, compared );
	if ( typeof restored === 'string' ) return undefined;
	for ( const [ index, style ] of restored ) {
		const counter = all[ index ] === theirs ? own : counterpart( all[ index ]!, baseIds, id );
		if ( ! counter ) return undefined; // restored style has no element
		result.set( counter, [ style, result.get( counter ) ].filter( Boolean ).join( ';' ) );
	}
	const above = component.border_box.y - place.border_box.y;
	result.set( own, [ result.get( own ), `grid-area:1 / ${ area[ 2 ] } / 2 / ${ area[ 4 ] }`, 'align-self:start', `margin-top:${ +above.toFixed( 3 ) }px`, `margin-bottom:${ +( -above - component.border_box.height ).toFixed( 3 ) }px` ].filter( Boolean ).join( ';' ) );
	return result;
}
