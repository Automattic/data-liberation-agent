import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { mediaFamily } from './capture-export-collection.js';
import { parseSrcset } from './srcset.js';
import type { ImageRenditionFacts, ImageSlotFact } from './screenshot/image-rendition-facts.js';

/** The image slots and loader skeleton capture observed at one viewport width. */
export interface ObservedImageRendition extends ImageRenditionFacts {
	viewport: number;
}

interface ImageSlot { src: string; candidates: ReturnType<typeof parseSrcset> }

// A runtime-generated density list for one image slot, keyed by the slot's
// image family, alt text and class; undefined when the image is not one.
function imageSlot( fact: ImageSlotFact, url: string ): { key: string; slot: ImageSlot } | undefined {
	const resolve = ( value: string ) => URL.canParse( value, url ) ? new URL( value, url ).href : '';
	const src = resolve( fact.src );
	if ( ! /^https?:/i.test( src ) ) return undefined;
	const family = mediaFamily( src );
	if ( family === src ) return undefined;
	const candidates = parseSrcset( fact.srcset ).map( candidate => ( { ...candidate, url: resolve( candidate.url ) } ) );
	if ( ! candidates.some( candidate => candidate.size === 1 && candidate.url === src ) || candidates.some( candidate => ! candidate.density || ! /^https?:/i.test( candidate.url ) || mediaFamily( candidate.url ) !== family ) ) return undefined;
	return { key: JSON.stringify( [ family, fact.alt, fact.class ] ), slot: { src, candidates } };
}

// Slots whose key is shared by two images are ambiguous and map to null.
function imageSlots< T >( facts: readonly { fact: ImageSlotFact; value: T }[], url: string ) {
	const matches = new Map< string, ( ImageSlot & { value: T } ) | null >();
	for ( const { fact, value } of facts ) {
		const match = imageSlot( fact, url );
		if ( match ) matches.set( match.key, matches.has( match.key ) ? null : { ...match.slot, value } );
	}
	return matches;
}

// Runtime-generated density lists describe the image's slot at only one
// viewport. Recover the slot's other captured renditions before localization
// so they participate in the ordinary dependency and budget accounting.
export function retainObservedImageRenditions(
	html: string,
	url: string,
	observations: readonly ObservedImageRendition[],
	capturedWidths: ( url: string ) => number | undefined,
): string {
	const $ = cheerio.load( html );
	const baseline = imageSlots( $( 'img[src][srcset]' ).toArray().flatMap( node => {
		const image = $( node );
		if ( image.closest( 'picture' ).length || image.attr( 'sizes' ) ) return [];
		return [ { fact: { src: image.attr( 'src' )!, srcset: image.attr( 'srcset' )!, alt: image.attr( 'alt' ) ?? '', class: image.attr( 'class' ) ?? '' }, value: node as Element } ];
	} ), url );
	if ( ! [ ...baseline.values() ].some( Boolean ) ) return html;
	const observed = [ ...observations ].sort( ( a, b ) => a.viewport - b.viewport ).map( sample => ( { viewport: sample.viewport, images: imageSlots( sample.images.map( fact => ( { fact, value: undefined } ) ), url ) } ) );
	let changed = false;
	for ( const [ key, image ] of baseline ) {
		if ( ! image ) continue;
		const fallbackWidth = capturedWidths( image.src );
		if ( ! fallbackWidth ) continue;
		const alternatives = new Map< number, string >( [ [ fallbackWidth, image.src ] ] );
		const sizes: string[] = [];
		for ( const sample of observed ) {
			const rendition = sample.images.get( key )?.src;
			if ( ! rendition || rendition === image.src || ! Number.isSafeInteger( sample.viewport ) || sample.viewport < 1 ) continue;
			const width = capturedWidths( rendition );
			if ( ! width || ( alternatives.has( width ) && alternatives.get( width ) !== rendition ) ) continue;
			alternatives.set( width, rendition );
			sizes.push( `(width: ${ sample.viewport }px) ${ width }px` );
		}
		if ( ! sizes.length ) continue;
		for ( const candidate of image.candidates ) {
			const width = capturedWidths( candidate.url );
			if ( width && ! alternatives.has( width ) ) alternatives.set( width, candidate.url );
		}
		$( image.value ).attr( {
			srcset: [ ...alternatives ].sort( ( a, b ) => a[ 0 ] - b[ 0 ] ).map( ( [ width, src ] ) => `${ src } ${ width }w` ).join( ', ' ),
			sizes: [ ...sizes, `${ fallbackWidth }px` ].join( ', ' ),
		} );
		changed = true;
	}
	return changed ? $.html() : html;
}
