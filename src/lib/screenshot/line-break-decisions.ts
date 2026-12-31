/**
 * Which script-written line breaks are ordinary wrapping, decided from the
 * runs `line-break-facts.ts` read at each width.
 *
 * A `<br>` present at every width is authored and stays. A break only some
 * widths have is the script's own wrapping when, wherever it appears, the next
 * word did not fit, and no line ever overflows its run. Such breaks leave the
 * exported text, which then wraps at every width, sampled or not, and stays one
 * editable paragraph. What separates the two words without the break is read
 * from a width that lacks it: the script may replace a space, or split after a
 * hyphen. Any run that fails a test keeps its captured breaks.
 *
 * Runtimes remount text on resize, so a run is named by its tag, its text and
 * its place among equal runs, not by its element.
 */
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import type { LineBreakRunFacts, ReleasedBreakRun } from './line-break-facts.js';

const bare = ( text: string ) => text.replace( /\s+/g, '' );

interface RunSample { breaks: Map< number, boolean[] >; gaps: Map< number, string >; fits: boolean }

function readRun( run: LineBreakRunFacts ): RunSample {
	const breaks: RunSample['breaks'] = new Map(), gaps: RunSample['gaps'] = new Map();
	let offset = 0, index = 0;
	for ( const character of run.text.split( '' ) ) {
		if ( character === '\n' ) breaks.set( offset, [ ...breaks.get( offset ) ?? [], run.natural[ index++ ] === true ] );
		else if ( /\s/.test( character ) ) gaps.set( offset, ( gaps.get( offset ) ?? '' ) + character );
		else offset++;
	}
	return { breaks, gaps, fits: run.fits };
}

/** The runs whose width-dependent breaks the text's own wrapping explains. */
export function releasableBreakRuns( samples: Iterable< readonly LineBreakRunFacts[] > ): ReleasedBreakRun[] {
	const names = new Map< string, { tag: string; key: string; widths: RunSample[][] } >();
	for ( const runs of samples ) {
		const seen = new Map< string, RunSample[] >();
		for ( const run of runs ) {
			const key = bare( run.text ), name = `${ run.tag }|${ key }`;
			if ( ! names.has( name ) ) names.set( name, { tag: run.tag, key, widths: [] } );
			if ( ! seen.has( name ) ) names.get( name )!.widths.push( seen.set( name, [] ).get( name )! );
			seen.get( name )!.push( readRun( run ) );
		}
	}
	const released: ReleasedBreakRun[] = [];
	for ( const { tag, key, widths } of names.values() ) {
		const count = widths[ 0 ]!.length;
		// Equal runs that come and go cannot be told apart.
		if ( widths.some( runs => runs.length !== count ) ) continue;
		for ( let index = 0; index < count; index++ ) {
			const series = widths.map( runs => runs[ index ]! );
			const offsets = [ ...new Set( series.flatMap( sample => [ ...sample.breaks.keys() ] ) ) ].sort( ( a, b ) => a - b );
			const varying = offsets.filter( offset => series.some( sample => ! sample.breaks.has( offset ) ) );
			if ( varying.length === 0 || ! series.every( sample => sample.fits ) ) continue;
			const wrapping = varying.every( offset => offset > 0 && offset < key.length &&
				series.every( ( { breaks } ) => { const at = breaks.get( offset ); return ! at || at.length === 1 && at[ 0 ]; } ) );
			if ( ! wrapping ) continue;
			const gaps: ReleasedBreakRun['gaps'] = [];
			for ( let offset = 0; offset <= key.length; offset++ ) {
				const without = series.find( sample => ! sample.breaks.has( offset ) );
				const gap = without ? without.gaps.get( offset ) : '\n';
				if ( gap ) gaps.push( { offset, gap } );
			}
			released.push( { tag, key, index, count, gaps } );
		}
	}
	return released;
}

/** Replace verified runs' width-dependent breaks in serialized HTML; other documents return unchanged. */
export function releaseLineBreaks( html: string, runs: readonly ReleasedBreakRun[] ): string {
	if ( runs.length === 0 ) return html;
	const $ = cheerio.load( html );
	const names = new Map< string, Element[] >();
	for ( const { tag, key } of runs ) {
		const name = `${ tag }|${ key }`;
		if ( names.has( name ) ) continue;
		const same = $( 'body' ).find( tag ).toArray().filter( element => bare( $( element ).text() ) === key );
		names.set( name, same.filter( element => ! $( element ).find( tag ).toArray().some( inner => same.includes( inner ) ) ) );
	}
	const attributes = ( element: Element ) => JSON.stringify( Object.entries( element.attribs ).filter( ( [ name ] ) => ! name.startsWith( 'data-blocks-engine-' ) ).sort() );
	const words = ( text: string ) => $( '<i>' ).text( text ).contents();
	let changed = false;
	for ( const run of runs ) {
		const elements = names.get( `${ run.tag }|${ run.key }` )!;
		const element = elements[ run.index ];
		if ( ! element || elements.length !== run.count ) continue;
		changed = true;
		const gaps = new Map( run.gaps.map( ( { offset, gap } ) => [ offset, gap ] ) );
		let offset = 0;
		const found: Array< { br: Element; join: string } > = [];
		const read = ( parent: Element ): void => {
			for ( const node of parent.children ) {
				if ( node.type === 'text' ) offset += bare( node.data ).length;
				else if ( node.type === 'tag' ) {
					// The capture width may break where no sampled width did.
					const gap = gaps.get( offset ) ?? '';
					if ( node.tagName !== 'br' ) read( node );
					else if ( gap !== '\n' ) found.push( { br: node, join: gap } );
				}
			}
		};
		read( element );
		for ( const { br, join } of found ) {
			let place = br;
			// A wrapper that held only the break leaves with it.
			while ( place.parent && place.parent !== element && ( place.parent as Element ).children.length === 1 ) place = place.parent as Element;
			const before = place.prev, after = place.next;
			const spaced = ( node: typeof before, edge: RegExp ) => Boolean( node && edge.test( $( node ).text() ) );
			// Whitespace beside the break already separates the words.
			const gap = spaced( before, /\s$/ ) || spaced( after, /^\s/ ) ? '' : join;
			if ( place !== br && before?.type === 'tag' && ! before.children.some( child => child.type === 'tag' ) ) {
				$( before ).append( words( gap ) );
				$( place ).remove();
				// The break split one wrapper in two; without it they are one again.
				if ( after?.type === 'tag' && after.tagName === before.tagName && attributes( after ) === attributes( before ) && ! after.children.some( child => child.type === 'tag' ) ) {
					$( before ).append( $( after ).contents() );
					$( after ).remove();
				}
			} else $( place ).replaceWith( words( gap ) );
		}
		if ( run.whiteSpace ) {
			const style = ( element.attribs.style ?? '' ).trim().replace( /;$/, '' );
			element.attribs.style = `${ style }${ style ? ';' : '' }white-space: ${ run.whiteSpace }`;
		}
	}
	return changed ? $.html() : html;
}
