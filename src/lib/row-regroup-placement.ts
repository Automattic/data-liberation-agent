import type * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import type { Root } from 'postcss';
import { inlineDeclarations } from './viewport-correspondence.js';

/**
 * Sibling grid rows one viewport groups more finely than the other (one field
 * per phone row, two per desktop row) can share one row wrapper per coarse
 * row: the finer side's row breaks become explicit grid placement on the
 * cells instead of a nested wrapper per fine row.
 *
 * The placement only stands when it reproduces the finer side's rendering:
 * every fine row is a grid that adds no box of its own between its cells and
 * its siblings (no margin, padding or border), lays out implicit rows only,
 * and puts its cells on rows that are known without the grid's column count.
 * The space between fine rows (the parent's flex gap) moves onto the cells
 * that open each following fine row as a top margin, and each fine row
 * starts on a track that repeats the auto-row pattern from its first track.
 * Flexible auto rows become `auto`: in a grid without a definite height both
 * resolve to their items' content size, but flexible tracks of one grid share
 * a size, which separate rows did not. Anything the declared styles do not
 * settle returns undefined and the caller keeps one wrapper per fine row.
 */
export interface FlatRowPlacement {
	/** The finer side's inline style for each cell. */
	cellStyles: Map< Element, string >;
	/** The merged row's auto-row tracks on the finer side, when they differ. */
	autoRows?: string;
}

type Declared = Map< string, { value: string; important: boolean } >;

const ZERO = /^(?:0[a-z%]*|none|normal)$/i;

function topLevelTokens( value: string ): string[] {
	const tokens: string[] = [];
	let current = '';
	let depth = 0;
	for ( const character of value.trim() ) {
		if ( character === '(' ) depth++;
		else if ( character === ')' && depth > 0 ) depth--;
		if ( /\s/.test( character ) && depth === 0 ) {
			if ( current ) tokens.push( current );
			current = '';
			continue;
		}
		current += character;
	}
	if ( current ) tokens.push( current );
	return tokens;
}

function parseDeclaration( declaration: string ): [ string, string, boolean ] | undefined {
	const colon = declaration.indexOf( ':' );
	if ( colon < 0 ) return undefined;
	const raw = declaration.slice( colon + 1 ).trim();
	const important = /!\s*important\s*$/i.test( raw );
	return [ declaration.slice( 0, colon ).trim().toLowerCase(), raw.replace( /!\s*important\s*$/i, '' ).trim(), important ];
}

/**
 * The declarations of `properties` that apply to `node`, from its inline
 * style and every stylesheet rule matching it, whatever its conditions.
 * Undefined when rules disagree, a rule cannot be matched, or a stylesheet
 * rule would beat a differing inline declaration: the value is not settled.
 */
function declared( $: cheerio.CheerioAPI, sheets: readonly Root[], node: Element, properties: readonly string[] ): Declared | undefined {
	const wanted = new Set( properties );
	const result: Declared = new Map();
	const escape = ( text: string ) => text.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' );
	const names = [
		...( node.attribs.class ?? '' ).split( /\s+/ ).filter( Boolean ).map( ( token ) => `\\.${ escape( token ) }` ),
		...( node.attribs.id ? [ `#${ escape( node.attribs.id ) }` ] : [] ),
		`(?:^|[\\s>+~(,])${ node.tagName }`,
	].map( ( name ) => new RegExp( `${ name }(?![\\w-])`, 'i' ) );
	let settled = true;
	for ( const sheet of sheets ) {
		sheet.walkRules( ( rule ) => {
			if ( ! settled || rule.parent?.type === 'atrule' && /keyframes$/i.test( ( rule.parent as { name: string } ).name ) ) return;
			const declarations = rule.nodes.filter( ( child ) => child.type === 'decl' && wanted.has( child.prop.toLowerCase() ) );
			if ( declarations.length === 0 ) return;
			let matches = false;
			for ( const selector of rule.selectors ) {
				if ( /::|:(?:before|after|first-line|first-letter)\b/i.test( selector ) ) continue;
				try {
					if ( $( node ).is( selector ) ) matches = true;
				} catch {
					// A selector the matcher cannot read settles nothing about a
					// node it never names.
					if ( ! names.some( ( name ) => name.test( selector ) ) ) continue;
					settled = false;
					return;
				}
			}
			if ( ! matches ) return;
			for ( const declaration of declarations ) {
				if ( declaration.type !== 'decl' ) continue;
				const property = declaration.prop.toLowerCase();
				const previous = result.get( property );
				if ( previous && previous.value !== declaration.value.trim() ) settled = false;
				result.set( property, { value: declaration.value.trim(), important: declaration.important } );
			}
		} );
	}
	if ( ! settled ) return undefined;
	for ( const declaration of inlineDeclarations( node.attribs.style ?? '' ) ) {
		const parsed = parseDeclaration( declaration );
		if ( ! parsed || ! wanted.has( parsed[ 0 ] ) ) continue;
		const [ property, value, important ] = parsed;
		const sheet = result.get( property );
		if ( sheet?.important && sheet.value !== value ) return undefined;
		result.set( property, { value, important } );
	}
	return result;
}

/** One settled value among equivalent properties, the first token of a shorthand where given. */
function settledValue( values: Declared, longhands: readonly string[], shorthands: readonly string[] = [] ): string | null | undefined {
	const candidates = new Set( [
		...longhands.map( ( property ) => values.get( property )?.value ),
		...shorthands.map( ( property ) => {
			const value = values.get( property )?.value;
			return value === undefined ? undefined : topLevelTokens( value )[ 0 ];
		} ),
	].filter( ( value ): value is string => value !== undefined ) );
	if ( candidates.size > 1 ) return null;
	return [ ...candidates ][ 0 ];
}

const BOX_PROPERTIES = [
	'margin', 'margin-top', 'margin-bottom', 'margin-block', 'margin-block-start', 'margin-block-end',
	'padding', 'padding-top', 'padding-bottom', 'padding-block', 'padding-block-start', 'padding-block-end',
	'border', 'border-top', 'border-bottom', 'border-width', 'border-top-width', 'border-bottom-width', 'border-block', 'border-block-start', 'border-block-end',
];
const ROW_GAP = [ 'row-gap', 'grid-row-gap' ], GAP = [ 'gap', 'grid-gap' ];
const PLACEMENT = [ 'grid-row', 'grid-row-start', 'grid-row-end', 'grid-area', 'grid-column', 'grid-column-start', 'grid-column-end', 'margin', 'margin-top', 'margin-block', 'margin-block-start' ];

function addsBox( values: Declared ): boolean {
	return [ ...values.values() ].some( ( { value } ) => topLevelTokens( value ).some( ( token ) => ! ZERO.test( token ) && ! /^(?:solid|dashed|dotted|double|hidden|transparent|currentcolor|inherit|initial)$/i.test( token ) && ! /^(?:#|rgba?\(|hsla?\()/i.test( token ) ) );
}

/** A grid line as `start / span count`, or `span count` with an automatic start. */
function gridLines( value: string | undefined ): { start?: number; span: number } | undefined {
	if ( value === undefined ) return { span: 1 };
	const [ startText = '', endText ] = value.split( '/' ).map( ( part ) => part.trim() );
	const spanOf = ( text: string ) => /^span\s+(\d+)$/i.exec( text )?.[ 1 ];
	const startSpan = spanOf( startText );
	if ( startSpan ) return endText === undefined ? { span: Number( startSpan ) } : undefined;
	if ( startText === 'auto' && endText === undefined ) return { span: 1 };
	if ( ! /^\d+$/.test( startText ) || Number( startText ) < 1 ) return undefined;
	const start = Number( startText );
	if ( endText === undefined || endText === 'auto' ) return { start, span: 1 };
	const span = spanOf( endText );
	if ( span ) return { start, span: Number( span ) };
	return /^\d+$/.test( endText ) && Number( endText ) > start ? { start, span: Number( endText ) - start } : undefined;
}

/**
 * Rows of each fine row's cells, as `[start, span]`: explicit row lines, or
 * row-flow auto-placement of cells whose column lines are all explicit (a
 * cell starting left of the previous cell's end opens the next row).
 */
function cellRows( $: cheerio.CheerioAPI, sheets: readonly Root[], cells: readonly Element[] ): Array< [ number, number ] > | undefined {
	const placements = cells.map( ( cell ) => {
		const values = declared( $, sheets, cell, PLACEMENT );
		if ( ! values || [ 'grid-row-start', 'grid-row-end', 'grid-area', 'grid-column-start', 'grid-column-end' ].some( ( property ) => values.has( property ) ) ) return undefined;
		const margin = settledValue( values, [ 'margin-top', 'margin-block-start' ], [ 'margin', 'margin-block' ] );
		if ( margin === null || ( margin !== undefined && ! ZERO.test( margin ) ) ) return undefined;
		const row = gridLines( values.get( 'grid-row' )?.value );
		const column = gridLines( values.get( 'grid-column' )?.value );
		return row && column ? { row, column } : undefined;
	} );
	if ( placements.some( ( placement ) => ! placement ) ) return undefined;
	const settledPlacements = placements as Array< { row: { start?: number; span: number }; column: { start?: number; span: number } } >;
	if ( settledPlacements.every( ( { row } ) => row.start !== undefined ) ) return settledPlacements.map( ( { row } ) => [ row.start!, row.span ] );
	if ( ! settledPlacements.every( ( { row, column } ) => row.start === undefined && row.span === 1 && column.start !== undefined ) ) return undefined;
	let row = 1, cursor = 1;
	return settledPlacements.map( ( { column } ) => {
		if ( column.start! < cursor ) row++;
		cursor = column.start! + column.span;
		return [ row, 1 ];
	} );
}

export function flatRowPlacement(
	$: cheerio.CheerioAPI,
	sheets: readonly Root[],
	fineRows: readonly Element[],
	cells: readonly ( readonly Element[] )[],
	coarseEnds: readonly number[]
): FlatRowPlacement | undefined {
	const parent = fineRows[ 0 ]?.parent as Element | undefined;
	if ( ! parent || fineRows.some( ( row ) => row.parent !== parent ) ) return undefined;
	const parentValues = declared( $, sheets, parent, [ 'display', 'flex-direction', 'flex-flow', ...ROW_GAP, ...GAP ] );
	if ( ! parentValues ) return undefined;
	const parentDisplay = parentValues.get( 'display' )?.value.toLowerCase();
	let gap: string | null | undefined;
	if ( parentDisplay === 'flex' || parentDisplay === 'inline-flex' ) {
		const direction = settledValue( parentValues, [ 'flex-direction' ], [ 'flex-flow' ] );
		if ( direction !== 'column' ) return undefined;
		gap = settledValue( parentValues, ROW_GAP, GAP );
	} else if ( parentDisplay === undefined || parentDisplay === 'block' || parentDisplay === 'flow-root' ) gap = undefined;
	else return undefined;
	if ( gap === null ) return undefined;
	// Shells are identical, so one row's declarations stand for every row.
	const rowValues = declared( $, sheets, fineRows[ 0 ]!, [
		'display', 'grid', 'grid-template', 'grid-template-rows', 'grid-template-areas', 'grid-auto-flow', 'grid-auto-rows', ...ROW_GAP, ...GAP, ...BOX_PROPERTIES,
	] );
	if ( ! rowValues || ! /^(?:inline-)?grid$/i.test( rowValues.get( 'display' )?.value ?? '' ) ) return undefined;
	if ( [ 'grid', 'grid-template', 'grid-template-rows', 'grid-template-areas' ].some( ( property ) => rowValues.has( property ) && ! ZERO.test( rowValues.get( property )!.value ) ) ) return undefined;
	if ( ( rowValues.get( 'grid-auto-flow' )?.value ?? 'row' ).toLowerCase() !== 'row' ) return undefined;
	if ( addsBox( new Map( BOX_PROPERTIES.filter( ( property ) => rowValues.has( property ) ).map( ( property ) => [ property, rowValues.get( property )! ] ) ) ) ) return undefined;
	const rowGap = settledValue( rowValues, ROW_GAP, GAP );
	if ( rowGap === null ) return undefined;
	const autoRows = topLevelTokens( rowValues.get( 'grid-auto-rows' )?.value ?? 'auto' );
	if ( autoRows.some( ( track ) => /fr\b/i.test( track ) && ! /^[\d.]+fr$/i.test( track ) ) ) return undefined;
	const flexible = autoRows.some( ( track ) => /^[\d.]+fr$/i.test( track ) );
	const between = [ gap, rowGap ].map( ( value ) => value === undefined || ZERO.test( value ) ? undefined : value );
	const opening = between[ 1 ] ? `calc(${ between[ 0 ] ?? '0px' } - ${ between[ 1 ] })` : between[ 0 ];
	const cellStyles = new Map< Element, string >();
	let offset = 0, before = 0;
	for ( const rowCells of cells ) {
		const rows = cellRows( $, sheets, rowCells );
		if ( ! rows || rows.length === 0 ) return undefined;
		const tracks = Math.max( ...rows.map( ( [ start, span ] ) => start + span - 1 ) );
		// The first fine row of a coarse row keeps that row's own top edge;
		// each following one opens on the next track after a gap.
		const continues = before > 0 && ! coarseEnds.includes( before );
		before += rowCells.length;
		if ( ! continues ) offset = 0;
		if ( tracks % autoRows.length !== 0 ) return undefined;
		if ( continues && opening && ( ! rows.some( ( [ start ] ) => start === 1 ) || rows.some( ( [ start, span ] ) => start === 1 && span > 1 ) ) ) return undefined;
		rowCells.forEach( ( cell, cellIndex ) => {
			const [ start, span ] = rows[ cellIndex ]!;
			let style = withDeclaration( cell.attribs.style ?? '', 'grid-row', `${ offset + start } / span ${ span }` );
			if ( continues && opening && start === 1 ) style = withDeclaration( style, 'margin-top', opening );
			cellStyles.set( cell, style );
		} );
		offset += tracks;
	}
	return { cellStyles, autoRows: flexible ? autoRows.map( ( track ) => /fr$/i.test( track ) ? 'auto' : track ).join( ' ' ) : undefined };
}

/** An inline style with `property` set to `value`, in place when it already declares it. */
export function withDeclaration( style: string, property: string, value: string ): string {
	const declarations = inlineDeclarations( style );
	const index = declarations.findIndex( ( declaration ) => parseDeclaration( declaration )?.[ 0 ] === property );
	if ( index >= 0 ) declarations[ index ] = `${ property }:${ value }`;
	else declarations.push( `${ property }:${ value }` );
	return declarations.join( ';' );
}
