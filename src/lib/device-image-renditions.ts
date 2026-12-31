import type * as cheerio from 'cheerio';
import { readDocument } from './parsed-documents.js';
import { NODE_ID_ATTRIBUTE } from './screenshot/box-tree.js';
import { parseSrcset } from './srcset.js';
import { inlineDeclarations } from './viewport-correspondence.js';

const ONLY = 'data-blocks-engine-capture-device-only';
const HIDE = 'data-blocks-engine-capture-device-hide';
const INLINE = 'data-blocks-engine-capture-device-inline';

function pixelBox( style = '' ): string | undefined {
	const dimensions = new Map<string, number>();
	for ( const declaration of inlineDeclarations( style ) ) {
		const match = /^(width|height)\s*:\s*(\d+(?:\.\d+)?)px$/i.exec( declaration );
		if ( match ) dimensions.set( match[ 1 ]!.toLowerCase(), Number( match[ 2 ] ) );
		else if ( /^(?:all|width|height)\s*:/i.test( declaration ) ) return undefined;
	}
	const w = dimensions.get( 'width' ), h = dimensions.get( 'height' );
	return w && h ? `${ w }x${ h }` : undefined;
}

/** A synthesized density list only describes one CSS box. If reconciliation
 * also recorded another device's box, give that device its captured file
 * explicitly rather than letting DPR select a rendition of a different box.
 * Authored source sets and density variants of the same box are left alone.
 */
export function scopeDeviceImageRenditions( merged: cheerio.CheerioAPI, documents: Record<string, string>, defaultKey: string, keys: ReadonlySet<string> ): void {
	const targets = merged( `img[srcset][${ INLINE }]:not([id])` ).toArray();
	if ( ! targets.length ) return;
	const images = ( $: cheerio.CheerioAPI ) => $( 'img[src]' ).filter( ( _, node ) => $( node ).parent().get( 0 )?.tagName !== 'picture' );
	const defaults = new Map<string, string | undefined>();
	const identity = ( src: string, alt?: string ) => JSON.stringify( [ src, alt ] );
	for ( const node of images( readDocument( documents[ defaultKey ]! ) ).toArray() ) {
		const key = identity( node.attribs.src!, node.attribs.alt );
		const box = node.attribs.srcset === undefined ? pixelBox( node.attribs.style ) : undefined;
		if ( ! defaults.has( key ) ) defaults.set( key, box );
		else if ( defaults.get( key ) !== box ) defaults.set( key, undefined );
	}
	const byDevice = new Map<string, Map<string, Set<string>>>();
	function sources( key: string, box: string ): Set<string> | undefined {
		let boxes = byDevice.get( key );
		if ( ! boxes ) {
			boxes = new Map();
			byDevice.set( key, boxes );
			for ( const node of images( readDocument( documents[ key ]! ) ).toArray() ) {
				if ( node.attribs.srcset !== undefined ) continue;
				const size = pixelBox( node.attribs.style );
				if ( ! size ) continue;
				if ( ! boxes.has( size ) ) boxes.set( size, new Set() );
				boxes.get( size )!.add( identity( node.attribs.src!, node.attribs.alt ) );
			}
		}
		return boxes.get( box );
	}
	for ( const node of targets ) {
		const image = merged( node );
		if ( image.parent().get( 0 )?.tagName === 'picture' || image.closest( `[${ ONLY }]` ).length ) continue;
		// A custom image host with one image is an atomic media element. Keep
		// one image per host so each device still has that same structure.
		const parent = image.parent();
		const host = parent.get( 0 )?.tagName.includes( '-' ) ? parent : undefined;
		if ( host && ( host.attr( 'id' ) || host.children().length !== 1 || host.text().trim() ) ) continue;
		let carrier = host ?? image;
		// Keep a linked image host as one link and one image in each copy.
		// A shared link with two hosts is no longer an image-only link.
		if ( host ) {
			const link = host.closest( 'a[href]' );
			if ( link.length ) {
				for ( let parent = carrier.parent(); parent.length; parent = parent.parent() ) {
					if ( parent.attr( 'id' ) || parent.children().length !== 1 || parent.text().trim() || parent.is( `[${ INLINE }], [${ ONLY }], [${ HIDE }]` ) ) break;
					if ( parent.is( 'a[href]' ) ) { carrier = parent; break; }
					if ( ! parent.is( 'div,span' ) ) break;
				}
				if ( ! carrier.is( 'a[href]' ) ) continue;
			}
		}
		const box = pixelBox( node.attribs.style );
		const { src, alt } = node.attribs;
		if ( ! src || ! box || defaults.get( identity( src, alt ) ) !== box ) continue;
		const candidates = parseSrcset( node.attribs.srcset! );
		if ( candidates.length < 2 || candidates.some( candidate => ! candidate.density ) ||
			! candidates.some( candidate => candidate.url === src && candidate.size === 1 ) ) continue;
		let styles: Record<string, unknown>;
		try { styles = JSON.parse( node.attribs[ INLINE ]! ); } catch { continue; }
		if ( ! styles || typeof styles !== 'object' ) continue;
		const styleOf = ( key: string ) => typeof styles[ key ] === 'string' ? styles[ key ] as string : undefined;
		const hidden = new Set( ( node.attribs[ HIDE ] ?? '' ).split( /\s+/ ).filter( Boolean ) );
		const scoped = new Set<string>();
		for ( const key of keys ) {
			if ( hidden.has( key ) || image.parents( `[${ HIDE }~="${ key }"]` ).length ) continue;
			const style = styleOf( key );
			const other = pixelBox( style );
			if ( ! other || box === other ) continue;
			const files = sources( key, other );
			const matches = candidates.filter( candidate => files?.has( identity( candidate.url, alt ) ) );
			if ( matches.length !== 1 || matches[ 0 ]!.url === src ) continue;
			const file = matches[ 0 ]!.url;
			// The copy does not own the default's geometry evidence.
			const copy = carrier.clone().attr( ONLY, key ).removeAttr( `${ HIDE } ${ NODE_ID_ATTRIBUTE }` );
			copy.find( `[${ NODE_ID_ATTRIBUTE }]` ).removeAttr( NODE_ID_ATTRIBUTE );
			( host ? copy.find( 'img' ) : copy ).attr( { src: file, style: style! } )
				.removeAttr( `srcset ${ INLINE } ${ HIDE }` );
			carrier.after( copy );
			scoped.add( file );
			hidden.add( key );
		}
		if ( scoped.size ) {
			const carrierHidden = new Set( ( carrier.attr( HIDE ) ?? '' ).split( /\s+/ ).filter( Boolean ) );
			for ( const key of hidden ) carrierHidden.add( key );
			carrier.attr( HIDE, [ ...carrierHidden ].join( ' ' ) );
			const remaining = candidates.filter( candidate => ! scoped.has( candidate.url ) || [ ...keys ].some( key =>
				! hidden.has( key ) && sources( key, pixelBox( styleOf( key ) ) ?? box )?.has( identity( candidate.url, alt ) ) ) );
			if ( remaining.length > 1 ) image.attr( 'srcset', remaining.map( candidate => [ candidate.url, ...candidate.descriptors ].join( ' ' ) ).join( ', ' ) );
			else image.removeAttr( 'srcset' );
		}
	}
}
