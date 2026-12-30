import { isEmbeddedDocumentPath } from './embedded-document-path.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { WebsiteInventory } from './website-inventory.js';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { cssUrlTokens } from './css-url-escapes.js';
import { rewriteSrcset, srcsetReferences } from './srcset.js';
import { isImagePlaceholder } from './portable-assets.js';

// An empty data: URL is a *valid, zero-byte resource*: the browser loads it
// successfully, so a stylesheet that lost its asset still reports a clean load
// and the loss becomes invisible. about:blank cannot be fetched as a
// subresource, so the missing asset stays observable in devtools and in any
// parity check that inspects failed requests.
const UNAVAILABLE_CSS_URL = 'about:blank';
// A dependency the source's own request failed for (resource manifest
// failures), as opposed to one capture never fetched. It is unavailable like
// any sentinel, but a font face built on it failed on the source too.
export const SOURCE_FAILED_CSS_URL = `${ UNAVAILABLE_CSS_URL }#source-failed`;
// Recognition is broader than emission. The legacy empty data: URL still arrives
// inside source stylesheets — producers inject it themselves, and earlier
// captures wrote it — so @font-face sentinel stripping must keep matching it
// even though nothing emits it any more.
const UNAVAILABLE_CSS_SENTINELS = [ UNAVAILABLE_CSS_URL, 'data:application/octet-stream;base64,' ];
const TRANSPARENT_IMAGE = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
const TRANSPARENT_IMAGE_PAYLOAD = TRANSPARENT_IMAGE.slice( TRANSPARENT_IMAGE.indexOf( ',' ) + 1 );

/**
 * `rel` values that make a `<link>` fetch something. `canonical` and
 * `alternate` are metadata: they name a URL without requesting it, so a copy
 * that still points at its origin there is not reaching out to the network.
 * `compression-dictionary` is fetched at idle time so later responses can be
 * dictionary-compressed (ad stacks such as Google Publisher Tag inject one).
 */
export const ASSET_LINK_REL = /^(?:stylesheet|preload|prefetch|preconnect|dns-prefetch|prerender|modulepreload|manifest|compression-dictionary)$|(?:^|-)icon$/;

// `data:` and `blob:` URIs carry their bytes inline (or reference an in-memory
// object): there is nothing on the network to fetch, so neither is ever a
// dependency to resolve or an asset to strip as remote.
export function isInlineUrl( value: string ): boolean {
	const url = value.trim();
	return url.startsWith( 'data:' ) || url.startsWith( 'blob:' );
}

export function isRemoteAssetUrl( value: string ): boolean {
	const url = value.trim().replace( /&amp;/g, '&' );
	if ( ! url || isInlineUrl( url ) || url.startsWith( '#' ) ) {
		return false;
	}
	if ( ! /^(?:https?:)?\/\//i.test( url ) ) return false;
	try {
		const host = new URL( url.startsWith( '//' ) ? `https:${ url }` : url ).hostname.toLowerCase();
		return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]';
	} catch {
		return false;
	}
}

// Browsers fetch a stylesheet's source map from wherever `sourceMappingURL`
// points once devtools is open. A map the capture never downloaded has no
// local replacement, so a leftover absolute reference is a live request back
// to the source CDN rather than an inert pointer — drop the comment entirely.
const SOURCE_MAPPING_COMMENT = /\/\*[#@]\s*sourceMappingURL=\s*([^\s*]+)\s*\*\//gi;

function isUnavailableCssAssetUrl( reference: string ): boolean {
	const url = reference.trim();
	return UNAVAILABLE_CSS_SENTINELS.some( ( sentinel ) => {
		if ( url === sentinel ) return true;
		if ( ! url.startsWith( sentinel ) ) return false;
		const rest = url.slice( sentinel.length );
		return rest.startsWith( '#' ) || rest.startsWith( '?' );
	} );
}

function splitTopLevel( value: string, separator: string ): string[] {
	const parts: string[] = [];
	let current = '';
	let depth = 0;
	let quote = '';
	for ( const char of value ) {
		if ( quote ) {
			current += char;
			if ( char === quote ) quote = '';
			continue;
		}
		if ( char === '"' || char === "'" ) {
			quote = char;
			current += char;
			continue;
		}
		if ( char === '(' ) depth += 1;
		else if ( char === ')' ) depth -= 1;
		else if ( char === separator && depth === 0 ) {
			parts.push( current );
			current = '';
			continue;
		}
		current += char;
	}
	parts.push( current );
	return parts;
}

// A face whose effective sources all failed on the source still matched its
// weight there: the browser tried it, it failed, and the next family in the
// stack painted. Browsers drop an @font-face without `src`, so dropping it here
// lets font matching paint a neighbouring face (synthesized bold) instead. One
// unfetchable source keeps such a face declared and failing. A face capture
// never fetched (an unused weight or family) still loses its src as before.
const UNAVAILABLE_FONT_FACE_SRC = `url("${ UNAVAILABLE_CSS_URL }")`;

function omitEmptyFontFaceSrc( css: string ): string {
	return css.replace( /(@font-face\s*\{)([^{}]*)\}/gi, ( _block, open: string, body: string ) => {
		const parts = splitTopLevel( body, ';' );
		// Only the last src declaration is in effect (the cascade).
		let lastSrc = -1;
		parts.forEach( ( declaration, index ) => { if ( /^\s*src\s*:/i.test( declaration ) ) lastSrc = index; } );
		const declarations = parts
			.map( ( declaration, index ) => {
				const prefix = /^\s*src\s*:\s*/i.exec( declaration );
				if ( ! prefix ) return declaration;
				let sourceFailed = false;
				const kept = splitTopLevel( declaration.slice( prefix[ 0 ].length ), ',' ).filter( ( part ) => {
					if ( ! part.trim() ) return false;
					const token = cssUrlTokens( part ).next().value;
					if ( ! token ) return true;
					const reference = token.url.trim();
					if ( reference === SOURCE_FAILED_CSS_URL ) sourceFailed = true;
					return ! isUnavailableCssAssetUrl( reference );
				} );
				// Local font extensions follow verified bytes, not the source's format hint.
				const normalized = kept.map( part => {
					const token = cssUrlTokens( part ).next().value;
					if ( ! token?.url.startsWith( '/' ) ) return part;
					const extension = /\.(woff2?|ttf|otf)(?:[?#]|$)/i.exec( token.url );
					const format = extension && { woff: 'woff', woff2: 'woff2', ttf: 'truetype', otf: 'opentype' }[ extension[ 1 ].toLowerCase() ];
					return format ? part.slice( 0, token.end ) + part.slice( token.end ).replace( /^\s*format\([^)]*\)/i, ` format("${ format }")` ) : part;
				} );
				if ( normalized.length > 0 ) return `${ prefix[ 0 ] }${ normalized.join( ',' ) }`;
				return index === lastSrc && sourceFailed ? `${ prefix[ 0 ] }${ UNAVAILABLE_FONT_FACE_SRC }` : '';
			} )
			.filter( ( declaration ) => declaration.trim() !== '' );
		return `${ open }${ declarations.join( ';' ) }}`;
	} );
}

export function stripRemoteCssUrls( css: string ): string {
	const source = css.replace( SOURCE_MAPPING_COMMENT, ( match, reference ) => isRemoteAssetUrl( reference ) ? '' : match );
	let result = '';
	let offset = 0;
	for ( const token of cssUrlTokens( source ) ) {
		if ( token.start < offset || ! isRemoteAssetUrl( token.url ) ) continue;
		result += source.slice( offset, token.start );
		offset = token.end;
		if ( token.stringImport ) {
			result += `@import "${ UNAVAILABLE_CSS_URL }";`;
			offset += /^[^;]*;?/.exec( source.slice( offset ) )![ 0 ].length;
		} else {
			result += `${ token.stylesheet ? '@import ' : '' }url("${ UNAVAILABLE_CSS_URL }")`;
		}
	}
	return omitEmptyFontFaceSrc( result + source.slice( offset ) );
}

function withoutRemoteSrcset( srcset: string, retainedImages: ReadonlySet< string > ): string {
	if ( ! srcsetReferences( srcset ).length ) return '';
	return rewriteSrcset( srcset, url =>
		url === TRANSPARENT_IMAGE_PAYLOAD || /^data:image\/gif;base64(?:$|,$|,R0lGODlhAQAB)/i.test( url ) || ( isRemoteAssetUrl( url ) && ! retainedImages.has( url ) )
			? null : url
	);
}

/** `retainedImages` names the images whose download failed: `src` and `srcset`
 * keep those URLs, so the reader still sees a picture capture could not fetch. */
export function stripRemoteAssetRequests( html: string, retainedImages: ReadonlySet< string > = new Set() ): string {
	const $ = cheerio.load( html );
	$( 'link[href]' ).each( ( _, element ) => {
		const node = $( element );
		const href = node.attr( 'href' ) ?? '';
		const rels = ( node.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ );
		if ( isRemoteAssetUrl( href ) && rels.some( ( rel ) => ASSET_LINK_REL.test( rel ) ) ) {
			node.remove();
		}
	} );
	$( 'img[src],source[src],video[src],audio[src],video[poster]' ).each( ( _, element ) => {
		const node = $( element );
		const tag = ( 'tagName' in element ? element.tagName : '' ).toLowerCase();
		for ( const attribute of [ 'src', 'poster' ] ) {
			const value = node.attr( attribute );
			// A successful 1x1 poster suppresses the video frame and introduces a
			// square intrinsic ratio. A failed source poster has neither behavior.
			if (tag === 'video' && attribute === 'poster' && isImagePlaceholder( value )) { node.removeAttr(attribute); continue; }
			if ( ! value || ! isRemoteAssetUrl( value ) ) continue;
			if ( tag === 'img' && attribute === 'src' ) {
				if ( retainedImages.has( value ) ) continue;
				node.attr( 'src', TRANSPARENT_IMAGE );
			} else if (
				attribute === 'src' &&
				( tag === 'source' || tag === 'video' || tag === 'audio' )
			) {
				// `src` on these elements names the media itself, not a fetch
				// that runs on page load (playback is user-initiated, and
				// capture never localized it): stripping it would leave the
				// element unrecoverable downstream, the same class of loss
				// this export already avoids for a plain `<a href>`. Leave it
				// pointing at the source rather than removing it.
				continue;
			} else {
				node.removeAttr( attribute );
			}
		}
	} );
	$( '[srcset]' ).each( ( _, element ) => {
		const node = $( element );
		const kept = withoutRemoteSrcset( node.attr( 'srcset' ) ?? '', retainedImages );
		if ( kept ) node.attr( 'srcset', kept );
		else node.removeAttr( 'srcset' );
	} );
	$( 'img' ).each( ( _, element ) => {
		const node = $( element );
		const src = node.attr( 'src' ) ?? '';
		if ( ! src.startsWith( 'data:' ) ) return;
		const fallback = srcsetReferences( node.attr( 'srcset' ) ?? '' )[ 0 ];
		if ( fallback && ! fallback.startsWith( 'data:' ) ) node.attr( 'src', fallback );
	} );
	$( 'style' ).each( ( _, element ) => {
		const node = $( element );
		node.html( stripRemoteCssUrls( node.html() ?? '' ) );
	} );
	// `data-url` / `data-href` don't drive a fetch, but platforms (Wix's
	// stylesheet loader among them) use them to record where a `<style>` was
	// sourced from. Left in place they ship the source's internal CDN
	// topology in an otherwise self-contained artifact.
	$( '[data-url],[data-href]' ).each( ( _, element ) => {
		const node = $( element );
		for ( const attribute of [ 'data-url', 'data-href' ] ) {
			const value = node.attr( attribute );
			if ( value && isRemoteAssetUrl( value ) ) node.removeAttr( attribute );
		}
	} );
	$( '[style]' ).each( ( _, element ) => {
		const node = $( element );
		node.attr( 'style', stripRemoteCssUrls( node.attr( 'style' ) ?? '' ) );
	} );
	return $.html();
}

export function selfContainWebsite( websiteDir: string, inventory = new WebsiteInventory( websiteDir ), retainedImages?: ReadonlySet< string > ): void {
	for ( const file of inventory.traversalFiles ) {
		const path = join( websiteDir, file.path );
		if ( file.path.endsWith( '.html' ) && ! isEmbeddedDocumentPath( file.path ) ) {
			writeFileSync( path, stripRemoteAssetRequests( readFileSync( path, 'utf8' ), retainedImages ) );
			inventory.add( file.path );
		} else if ( file.path.endsWith( '.css' ) ) {
			writeFileSync( path, stripRemoteCssUrls( readFileSync( path, 'utf8' ) ) );
			inventory.add( file.path );
		}
	}
}
