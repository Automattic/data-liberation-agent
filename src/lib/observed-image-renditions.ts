import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { mediaFamily } from './capture-export-collection.js';
import { DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS } from './responsive-assembly.js';
import { CURRENT_SOURCE_ATTRIBUTE, parseSrcset } from './srcset.js';
import type { ImageRenditionFacts, ImageSlotFact, PictureRenditionFact } from './screenshot/image-rendition-facts.js';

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

const pictureKey = ( { ancestorId, position, alt }: Pick<PictureRenditionFact, 'ancestorId' | 'position' | 'alt'> ) =>
	JSON.stringify( [ ancestorId, position, alt ] );

function observedPictures( observations: readonly ObservedImageRendition[] ) {
	return observations.map( ( { viewport, pictures } ) => {
		const matches = new Map< string, PictureRenditionFact | null >();
		for ( const picture of pictures ?? [] ) {
			const key = pictureKey( picture );
			matches.set( key, picture.ambiguous || matches.has( key ) ? null : picture );
		}
		return { viewport, matches };
	} );
}

/** Replay runtime-written picture sources before collecting portable media dependencies. */
export function retainObservedPictureRenditions(
	html: string,
	url: string,
	observations: Record< string, ObservedImageRendition[] >,
	captureWidths: Record< string, number >,
	singleDocument: boolean,
	isCapturedImage: ( url: string ) => boolean,
): string {
	if ( ! Object.values( observations ).some( samples => samples.some( sample => sample.pictures?.length ) ) ) return html;
	const $ = cheerio.load( html );
	const documentScope = '[data-blocks-engine-capture-document-scope]';
	const resolve = ( value: string | undefined ) => {
		const href = value && URL.canParse( value, url ) ? new URL( value, url ).href : '';
		return /^https?:/i.test( href ) ? href : '';
	};
	let changed = false;
	const roots = singleDocument ? $( 'html' ) : $( documentScope );
	roots.each( ( _, root ) => {
		const scope = $( root );
		const profile = singleDocument || scope.hasClass( DESKTOP_DOCUMENT_CLASS ) ? 'desktop' : scope.hasClass( MOBILE_DOCUMENT_CLASS ) ? 'mobile' : scope.attr( 'data-blocks-engine-capture-device-document' );
		if ( ! profile || ! captureWidths[ profile ] ) return;
		const captureWidth = captureWidths[ profile ];
		const own = observedPictures( observations[ profile ] ?? [] );
		// When the pair collapsed, use the phone readings only at widths the desktop did not observe.
		const ownWidths = new Set( own.map( sample => sample.viewport ) );
		const supplemental = singleDocument ? observedPictures( observations.mobile ?? [] ).filter( sample => ! ownWidths.has( sample.viewport ) ) : [];
		const samples = [ ...own, ...supplemental ];
		const baseline = own.find( sample => sample.viewport === captureWidth )?.matches;
		const scopePictures = scope.find( 'picture' ).filter( ( _, node ) => singleDocument || $( node ).closest( documentScope ).get( 0 ) === root );
		const ids = new Map< string, number >();
		for ( const node of [ root, ...scope.find( '[id]' ).toArray() ] ) {
			const id = $( node ).attr( 'id' );
			if ( id ) ids.set( id, ( ids.get( id ) ?? 0 ) + 1 );
		}
		const positions = new Map< Element, Element[] >();
		scopePictures.each( ( index, node ) => {
			const picture = $( node );
			const image = picture.children( 'img' );
			if ( image.length !== 1 ) return;
			const ancestor = picture.parentsUntil( root ).filter( '[id]:not([id=""])' ).first().get( 0 ) ?? ( scope.attr( 'id' ) ? root : undefined );
			const ancestorId = ancestor ? $( ancestor ).attr( 'id' )! : '';
			if ( ( ids.get( ancestorId ) ?? 0 ) > 1 ) return;
			if ( ancestor && ! positions.has( ancestor ) ) positions.set( ancestor, $( ancestor ).find( 'picture' ).toArray() );
			const position = ancestor ? positions.get( ancestor )!.indexOf( node ) : index;
			const alt = image.attr( 'alt' ) ?? '';
			let key = pictureKey( { ancestorId, position, alt } );
			const suffix = `--data-blocks-engine-capture-${ profile }`;
			if ( ! singleDocument && ancestorId.endsWith( suffix ) && ! samples.some( sample => sample.matches.has( key ) ) ) {
				key = pictureKey( { ancestorId: ancestorId.slice( 0, -suffix.length ), position, alt } );
			}
			if ( samples.some( sample => sample.matches.get( key ) === null ) ) return;
			const captured = baseline?.get( key );
			const fallback = resolve( image.attr( CURRENT_SOURCE_ATTRIBUTE ) ?? captured?.currentSrc ?? image.attr( 'src' ) );
			if ( ! fallback || ! isCapturedImage( fallback ) || ( captured?.currentSrc && captured.currentSrc !== fallback ) ) return;
			const family = mediaFamily( fallback );
			const byWidth = new Map< number, PictureRenditionFact >();
			for ( const { viewport, matches } of samples ) {
				const fact = matches.get( key );
				if ( ! fact || ! Number.isSafeInteger( viewport ) || viewport < 1 || viewport === captureWidth ) continue;
				const rendition = resolve( fact.currentSrc );
				const previous = byWidth.get( viewport );
				if ( previous && previous.currentSrc !== rendition ) return;
				if ( rendition && isCapturedImage( rendition ) && mediaFamily( rendition ) === family ) byWidth.set( viewport, { ...fact, currentSrc: rendition } );
			}
			if ( [ ...byWidth.values() ].every( fact => fact.currentSrc === fallback ) ) return;
			// Constant selection inputs already let the browser choose by media, sizes and DPR.
			if ( captured?.selection && [ ...byWidth.values() ].every( fact => fact.selection === captured.selection ) ) return;
			// Each file holds up to the widest width that loaded it, and the last one beyond.
			const files = [ ...byWidth ].map( ( [ width, fact ] ) => [ width, fact.currentSrc ] as const ).concat( [ [ captureWidth, fallback ] ] ).sort( ( a, b ) => a[ 0 ] - b[ 0 ] );
			const sources = files.filter( ( [ , file ], i ) => file !== files[ i + 1 ]?.[ 1 ] ).map( ( [ width, file ], i, steps ) =>
				$( '<source>' ).attr( { ...( i < steps.length - 1 ? { media: `(max-width: ${ width }px)` } : {} ), srcset: file } ) );
			// These come first, so the snapshot's own media conditions and density
			// candidates cannot select another file.
			picture.prepend( ...sources );
			// Consumers otherwise pin the image to the recorded file instead of replaying its sources.
			image.removeAttr( CURRENT_SOURCE_ATTRIBUTE );
			changed = true;
		} );
	} );
	return changed ? $.html() : html;
}
