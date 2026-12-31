import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { createHash } from 'node:crypto';
import { presenceMedia, VIEWPORT_CLASS_CONTRACTS_ATTRIBUTE, VIEWPORT_CLASS_PREFIX, type WidthClassAlias } from './screenshot/viewport-class-states.js';

/** On a slide track: `CarouselView[]` as JSON, widest range first. */
export const CAROUSEL_VIEWS_ATTRIBUTE = 'data-blocks-engine-capture-carousel-views';

/** What a carousel shows at rest from `width` CSS pixels up to the next wider view. */
export interface CarouselView {
	width: number;
	framesPerView: number;
	/** Position of the first slide on view among the track's saved slides. */
	start: number;
	/**
	 * The classes in effect at this width that mark slides by their place in the
	 * window and differ between the views. The slides themselves carry them.
	 * Absent when the views agree on every class.
	 */
	states?: string[];
}

interface Track {
	element: Element;
	/** The slides the source authored, in document order. */
	originals: Element[];
	clones: Element[];
	/** Content identity of each original. */
	keys: string[];
	/** Class tokens of each original, read from the clone when that is what is on view. */
	classes: Array< Set< string > >;
	framesPerView: number;
	/** Index in `originals` of the first slide on view, a clone standing for its original. */
	start: number;
}

const classTokens = ( element: Element ) => ( element.attribs.class ?? '' ).split( /\s+/ ).filter( Boolean );

/** What a slide shows and links to, without the state a slider script writes on it. */
function contentKey( $: cheerio.CheerioAPI, slide: Element ): string {
	const parts = [ slide.name, $( slide ).text().replace( /\s+/g, ' ' ).trim() ];
	for ( const node of $( slide ).find( '*' ).addBack().toArray() as Element[] ) {
		parts.push( node.name, ...[ 'href', 'src', 'poster', 'alt' ].map( name => node.attribs[ name ] ?? '' ) );
	}
	return JSON.stringify( parts );
}

/**
 * The slides and clones of an infinite carousel, read without naming a library.
 * A slider script that loops repeats slides before the first and after the last
 * one. It marks each repeat with a class or attribute no authored slide has, and
 * says which slides are on view through `aria-hidden`. All three must agree.
 */
function clonedTrack( $: cheerio.CheerioAPI, element: Element ): Track | undefined {
	const slides = $( element ).children().toArray() as Element[];
	if ( slides.length < 3 || slides.some( slide => ! [ 'true', 'false' ].includes( slide.attribs[ 'aria-hidden' ] ?? '' ) ) ) return undefined;
	const marks = slides.map( slide => new Set( [
		...classTokens( slide ).map( token => `.${ token }` ),
		...Object.entries( slide.attribs ).filter( ( [ name ] ) => name !== 'class' && name !== 'style' ).flatMap( ( [ name, value ] ) => [ name, `${ name }=${ value }` ] ),
	] ) );
	let keys: string[] | undefined;
	for ( const mark of new Set( [ ...marks[ 0 ], ...marks.at( -1 )! ] ) ) {
		const first = marks.findIndex( set => ! set.has( mark ) );
		const count = marks.filter( set => ! set.has( mark ) ).length;
		if ( count < 2 || count === slides.length || marks.slice( first, first + count ).some( set => set.has( mark ) ) ) continue;
		keys ??= slides.map( slide => contentKey( $, slide ) );
		const original = ( index: number ) => ( ( index - first ) % count + count ) % count;
		if ( keys.some( ( key, index ) => key !== keys![ first + original( index ) ] ) ) continue;
		const visible = slides.flatMap( ( slide, index ) => slide.attribs[ 'aria-hidden' ] === 'false' ? [ index ] : [] );
		// The slides on view are one unbroken window no longer than the carousel.
		if ( ! visible.length || visible.length > count || visible.at( -1 )! - visible[ 0 ] !== visible.length - 1 ) return undefined;
		const originals = slides.slice( first, first + count );
		const clones = slides.filter( ( _slide, index ) => index < first || index >= first + count );
		// Classes every clone has and no original has say that it is a clone, not what it shows.
		const authored = new Set( originals.flatMap( classTokens ) );
		const cloneMark = ( token: string ) => ! authored.has( token ) && clones.every( clone => classTokens( clone ).includes( token ) );
		const shown = new Map( visible.map( index => [ original( index ), slides[ index ] ] ) );
		return {
			element, originals, clones,
			keys: keys.slice( first, first + count ),
			classes: originals.map( ( slide, index ) => new Set( classTokens( shown.get( index ) ?? slide ).filter( token => ! cloneMark( token ) ) ) ),
			framesPerView: visible.length, start: original( visible[ 0 ] ),
		};
	}
	return undefined;
}

/**
 * A slider script marks slides by their place in its window (the current one,
 * the centred one), and may do so at some widths only. Give every document the
 * same slide classes: a class a slide has at every width stays, and one it has
 * at some widths becomes the width-scoped alias a viewport class sweep would
 * give it. The names in effect are recorded on each view. A class that differs
 * between two forms of one width says nothing about the width and is left alone.
 */
function scopeSlideStates( views: CarouselView[], documents: ReadonlyArray< { track: Track; width: number } > ): WidthClassAlias[] {
	const contracts: WidthClassAlias[] = [];
	for ( const token of new Set( documents.flatMap( ( { track } ) => track.classes.flatMap( classes => [ ...classes ] ) ) ) ) {
		const presence = documents[ 0 ].track.originals.map( ( _slide, index ) => views.map( ( { width } ) => {
			const states = new Set( documents.filter( document => document.width === width ).map( ( { track } ) => track.classes[ index ].has( token ) ) );
			return { width, present: states.has( true ), known: states.size === 1 };
		} ) );
		if ( presence.some( series => series.some( view => ! view.known ) ) ) continue;
		const names = presence.map( series => {
			const media = presenceMedia( series );
			if ( media === '' || media === 'all' ) return media && token;
			// The end of the name says what the class marks, as the source's name does.
			const alias = `${ VIEWPORT_CLASS_PREFIX }${ createHash( 'sha256' ).update( `${ token }\n${ media }` ).digest( 'hex' ).slice( 0, 12 ) }-${ token.replace( /[^\w-]/g, '' ) }`;
			contracts.push( { token, alias, media } );
			return alias;
		} );
		for ( const { track } of documents ) {
			track.originals.forEach( ( slide, index ) => {
				const others = classTokens( slide ).filter( name => name !== token );
				if ( names[ index ] !== token ) slide.attribs.class = [ ...others, names[ index ] ].filter( Boolean ).join( ' ' );
				else if ( ! classTokens( slide ).includes( token ) ) slide.attribs.class = [ ...others, token ].join( ' ' );
			} );
		}
		if ( names.every( name => name === '' || name === token ) ) continue;
		views.forEach( ( view, at ) => {
			( view.states ??= [] ).push( ...new Set( names.filter( ( _name, index ) => presence[ index ][ at ].present ) ) );
		} );
	}
	return contracts;
}

/** The saved document has no slider script, so its resting offset becomes a rule per width. */
function restingCss( views: readonly CarouselView[] ): string {
	const value = JSON.stringify( views ).replace( /[\\'<]/g, character => `\\${ character.charCodeAt( 0 ).toString( 16 ) } ` );
	const selector = `[${ CAROUSEL_VIEWS_ATTRIBUTE }='${ value }']`;
	// The captured offset counted the removed clones; it can be a fluid rule, which carries an id's specificity.
	const id = '#data-blocks-engine-capture-fluid-specificity';
	return `:is(${ id }${ id },${ selector }){transform:none!important}` + views.flatMap( ( view, index ) => {
		if ( ! view.start ) return [];
		const media = [ ...( index < views.length - 1 ? [ `(min-width:${ view.width }px)` ] : [] ), ...( index ? [ `(max-width:${ views[ index - 1 ].width - 1 }px)` ] : [] ) ];
		const rule = `${ selector }>*{translate:${ -100 * view.start }% 0}`;
		return [ media.length ? `@media ${ media.join( ' and ' ) }{${ rule }}` : rule ];
	} ).join( '' );
}

/**
 * Remove the clones an infinite carousel's script made, from every width's
 * document of one route. The number of clones follows the slides per view, so
 * it is often the only difference between those documents, and it is not
 * something the source authored. What the clones did show is kept: each track
 * records the slides per view and the first slide on view for every width, and
 * its slides start on the one the widest document opens on. Classes the script
 * gave a slide at some widths only are scoped to those widths; the caller
 * projects their rules with `projectViewportClassRules` once it has assembled
 * the documents.
 *
 * `documents` is widest first and may hold several forms of one width.
 * Undefined when no carousel has a clone count that differs between widths.
 */
export function withoutCarouselClones( documents: ReadonlyArray<{ html: string; minWidth: number }> ): string[] | undefined {
	const parsed = documents.map( ( { html, minWidth } ) => {
		const $ = cheerio.load( html );
		const parents = new Set( $( 'body [aria-hidden="false"]' ).toArray().map( slide => slide.parent as Element ) );
		return { $, minWidth, tracks: [ ...parents ].map( parent => clonedTrack( $, parent ) ).filter( track => track !== undefined ) };
	} );
	const css: string[] = [];
	const contracts: WidthClassAlias[] = [];
	for ( const [ index, widest ] of parsed[ 0 ]?.tracks.entries() ?? [] ) {
		const matches = parsed.map( document => document.tracks.length === parsed[ 0 ].tracks.length ? document.tracks[ index ] : undefined );
		if ( ! matches.every( track => track !== undefined ) || matches.some( track => track.keys.join() !== widest.keys.join() ) ) continue;
		if ( matches.every( track => track.clones.length === widest.clones.length ) ) continue;
		const count = widest.originals.length;
		const views: CarouselView[] = [];
		let consistent = true;
		for ( const [ position, track ] of matches.entries() ) {
			const view = { width: Math.max( 1, parsed[ position ].minWidth ), framesPerView: track.framesPerView, start: ( track.start - widest.start + count ) % count };
			const known = views.find( item => item.width === view.width );
			if ( ! known ) views.push( view );
			else consistent &&= known.framesPerView === view.framesPerView && known.start === view.start;
		}
		if ( ! consistent ) continue;
		views.sort( ( a, b ) => b.width - a.width );
		contracts.push( ...scopeSlideStates( views, matches.map( ( track, position ) => ( { track, width: Math.max( 1, parsed[ position ].minWidth ) } ) ) ) );
		for ( const [ position, track ] of matches.entries() ) {
			const { $ } = parsed[ position ];
			$( track.clones ).remove();
			const slides = [ ...track.originals.slice( widest.start ), ...track.originals.slice( 0, widest.start ) ];
			const start = ( track.start - widest.start + count ) % count;
			// A clone on view stood for its original, which is on view in its place.
			slides.forEach( ( slide, at ) => { slide.attribs[ 'aria-hidden' ] = String( ( at - start + count ) % count >= track.framesPerView ); } );
			$( track.element ).append( slides ).css( 'transform', '' ).attr( CAROUSEL_VIEWS_ATTRIBUTE, JSON.stringify( views ) );
		}
		css.push( restingCss( views ) );
	}
	if ( ! css.length ) return undefined;
	return parsed.map( ( { $ } ) => {
		$( 'head' ).append( `<style>${ [ ...new Set( css ) ].join( '' ) }</style>` );
		if ( contracts.length ) $( 'body' ).attr( VIEWPORT_CLASS_CONTRACTS_ATTRIBUTE, JSON.stringify( contracts ) );
		return $.html();
	} );
}
