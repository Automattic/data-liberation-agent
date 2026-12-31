import { cssUrlTokens, decodeCssUrl, rewriteCssUrlReferences } from './css-url-escapes.js';

/**
 * Rendered-source evidence on an `<img>` inside an art-directed `<picture>`:
 * the file the browser rendered (`currentSrc`) at the viewport this document
 * copy was captured in, localized like the image's own references.
 */
export const CURRENT_SOURCE_ATTRIBUTE = 'data-blocks-engine-capture-current-src';

export interface SrcsetCandidate {
	url: string;
	size: number;
	density: boolean;
}

interface SrcsetToken extends SrcsetCandidate {
	start: number;
	end: number;
	descriptors: string[];
}

/** HTML's srcset splitting/descriptor loop: commas inside a URL are not separators.
 * https://html.spec.whatwg.org/multipage/images.html#parsing-a-srcset-attribute
 */
export function parseSrcset( value: string ): SrcsetToken[] {
	const candidates: SrcsetToken[] = [];
	const whitespace = ( character: string ) => /[\t\n\f\r ]/.test( character );
	let offset = 0;
	while ( offset < value.length ) {
		while ( offset < value.length && ( whitespace( value[ offset ] ) || value[ offset ] === ',' ) ) offset++;
		if ( offset >= value.length ) break;
		const start = offset;
		while ( offset < value.length && ! whitespace( value[ offset ] ) ) offset++;
		const url = value.slice( start, offset ).replace( /,+$/, '' );
		const end = start + url.length;
		const descriptors: string[] = [];
		// A trailing comma already ended a descriptorless candidate. In particular,
		// do not consume the next URL (or its internal commas) as this one's descriptor.
		if ( value[ offset - 1 ] !== ',' ) {
			let descriptor = '';
			let inParens = false;
			while ( offset < value.length ) {
				const character = value[ offset++ ];
				if ( character === ',' && ! inParens ) break;
				if ( whitespace( character ) && ! inParens ) {
					if ( descriptor ) descriptors.push( descriptor );
					descriptor = '';
				} else {
					descriptor += character;
					if ( character === '(' ) inParens = true;
					else if ( character === ')' ) inParens = false;
				}
			}
			if ( descriptor ) descriptors.push( descriptor );
		}
		if ( ! url ) continue;
		let width: number | undefined;
		let density: number | undefined;
		let height: number | undefined;
		let invalid = false;
		for ( const descriptor of descriptors ) {
			const number = Number( descriptor.slice( 0, -1 ) );
			if ( /^\d+w$/.test( descriptor ) && number > 0 && width === undefined && density === undefined ) width = number;
			else if ( /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test( descriptor ) && number >= 0 && width === undefined && density === undefined && height === undefined ) density = number;
			else if ( /^\d+h$/.test( descriptor ) && number > 0 && height === undefined && density === undefined ) height = number;
			else invalid = true;
		}
		if ( height !== undefined && width === undefined ) invalid = true;
		if ( ! invalid ) candidates.push( { url, size: width ?? density ?? 1, density: density !== undefined, start, end, descriptors } );
	}
	return candidates;
}

export function srcsetCandidates( value: string ): SrcsetCandidate[] {
	return parseSrcset( value ).map( ( { url, size, density } ) => ( { url, size, density } ) );
}

export function srcsetReferences( value: string ): string[] {
	return srcsetCandidates( value ).map( ( candidate ) => candidate.url );
}

/** Replace complete candidate URL spans. Null filters a candidate; descriptors
 * and URL-internal commas keep the same meaning as in the browser parser. */
export function rewriteSrcset( value: string, replace: ( url: string ) => string | null ): string {
	const tokens = parseSrcset( value );
	const urls = tokens.map( token => replace( token.url ) );
	if ( urls.some( url => url === null ) ) {
		return tokens.flatMap( ( token, index ) => urls[ index ] === null ? [] : [ [ urls[ index ], ...token.descriptors ].join( ' ' ) ] ).join( ', ' );
	}
	let result = '';
	let offset = 0;
	for ( const [ index, token ] of tokens.entries() ) {
		result += value.slice( offset, token.start ) + urls[ index ];
		offset = token.end;
	}
	return result + value.slice( offset );
}

/** Chromium satisfies srcset selection from any candidate it already holds,
 * preferring the densest cached one. Candidates the source named by distinct
 * URLs but that localize to one portable file are therefore all "cached" once
 * that file loads, and the browser picks the largest descriptor where the
 * source picked by viewport (#2640). Give each such local candidate its own
 * URL, keyed by its descriptor, so the portable file stays shared while
 * selection keeps the source's descriptor semantics. Remote and single-use
 * candidates are untouched. `value` may be HTML-escaped. */
export function distinguishSharedSrcsetCandidates( value: string ): string {
	const tokens = parseSrcset( value );
	const isLocal = ( url: string ) => /^\/(?!\/)/.test( url );
	const counts = new Map< string, number >();
	for ( const { url } of tokens ) if ( isLocal( url ) ) counts.set( url, ( counts.get( url ) ?? 0 ) + 1 );
	if ( ! [ ...counts.values() ].some( count => count > 1 ) ) return value;
	const descriptors = new Map( tokens.map( token => [ token.start, token.descriptors.join( '' ) || '1x' ] ) );
	let result = '';
	let offset = 0;
	for ( const token of tokens ) {
		let url = token.url;
		if ( ( counts.get( url ) ?? 0 ) > 1 ) {
			const hash = url.indexOf( '#' );
			const [ path, fragment ] = hash < 0 ? [ url, '' ] : [ url.slice( 0, hash ), url.slice( hash ) ];
			const separator = ! path.includes( '?' ) ? '?' : value.includes( '&amp;' ) ? '&amp;' : '&';
			url = `${ path }${ separator }srcset=${ descriptors.get( token.start ) }${ fragment }`;
		}
		result += value.slice( offset, token.start ) + url;
		offset = token.end;
	}
	return result + value.slice( offset );
}

// Some lazy image runtimes put a descriptor-bearing list in src itself.
export function isSrcsetShaped( value: string ): boolean {
	return /\s+\d+(?:\.\d+)?[wx](?=\s*(?:,|$))/i.test( value );
}

export interface ImageSetSite {
	start: number;
	end: number;
	urls: string[];
}

/** One image-set() list (CSS or an HTML style context): the call's span and
 * each layer's URL token, in authored order. */
function splitImageSetLayers( value: string ): string[] {
	const tokens: string[] = [];
	let layer = '';
	let open = 0;
	let quote = '';
	for ( let offset = 0; offset < value.length; offset++ ) {
		const character = value[ offset ];
		if ( character === '\\' && offset + 1 < value.length ) {
			layer += character + value[ ++offset ];
			continue;
		}
		if ( quote ) {
			layer += character;
			if ( character === quote ) quote = '';
			continue;
		}
		if ( character === '"' || character === "'" ) quote = character;
		else if ( character === '(' ) open++;
		else if ( character === ')' ) open--;
		if ( character === ',' && open === 0 ) {
			tokens.push( layer );
			layer = '';
			continue;
		}
		layer += character;
	}
	tokens.push( layer );
	return tokens;
}

/** A URL token (quoted, url()-wrapped, or bare) out of one image-set layer. */
function imageSetLayerUrl( layer: string ): string | undefined {
	const value = layer.trimStart();
	const layerMatch = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s,('"]+))/.exec( value );
	const raw = layerMatch?.[ 1 ] ?? layerMatch?.[ 2 ] ?? layerMatch?.[ 3 ];
	const url = /^url\(/i.test( value ) ? cssUrlTokens( value ).next().value?.url : raw && decodeCssUrl( raw );
	return url && ! /^(?:blob|data):/i.test( url ) ? url : undefined;
}

export function imageSetSites( content: string ): ImageSetSite[] {
	const sites: ImageSetSite[] = [];
	for ( const match of content.matchAll( /(?:-webkit-)?image-set\s*\(/gi ) ) {
		const openParen = match.index! + match[ 0 ].lastIndexOf( '(' );
		let depth = 0;
		let quote = '';
		let end = openParen;
		for ( let offset = openParen; offset < content.length; offset++ ) {
			const character = content[ offset ];
			if ( character === '\\' ) { offset++; continue; }
			if ( quote ) {
				if ( character === quote ) quote = '';
			} else if ( character === '"' || character === "'" ) quote = character;
			else if ( character === '(' ) depth++;
			else if ( character === ')' ) {
				depth--;
				if ( depth === 0 ) {
					end = offset;
					break;
				}
			}
		}
		if ( end === openParen ) continue;
		const urls = splitImageSetLayers( content.slice( openParen + 1, end ) )
			.map( imageSetLayerUrl )
			.filter( ( url ): url is string => url !== undefined );
		if ( urls.length >= 2 ) sites.push( { start: match.index!, end: end + 1, urls } );
	}
	return sites;
}

/** Remove image-set() layers whose URL passes `drop`, keeping the layers that
 * stay and the call's formatting. A call never becomes empty: with no layer
 * left, the call stays as written. */
export function stripImageSetCandidates( content: string, drop: ( url: string ) => boolean ): string {
	const sites = imageSetSites( content );
	if ( ! sites.length ) return content;
	let result = '';
	let offset = 0;
	for ( const site of sites ) {
		const call = content.slice( site.start, site.end );
		const openParen = call.indexOf( '(' );
		const layers = splitImageSetLayers( call.slice( openParen + 1, call.length - 1 ) );
		const layerUrls = layers.map( imageSetLayerUrl );
		const dropped = layerUrls.filter( url => url !== undefined && drop( url ) ).length;
		const present = layerUrls.filter( url => url !== undefined ).length;
		if ( dropped === 0 || dropped === present ) continue;
		const kept = layers.filter( ( _layer, index ) => layerUrls[ index ] === undefined || ! drop( layerUrls[ index ]! ) );
		result += `${ content.slice( offset, site.start ) }${ call.slice( 0, openParen + 1 ) }${ kept.join( ', ' ) })`;
		offset = site.end;
	}
	return result + content.slice( offset );
}

/** Protect resource attribute URL tokens from a general HTML/CSS/script replacement
 * pass. The callback for other content retains the caller's own policy. */
export function rewriteMediaReferences(
	content: string,
	replaceUrl: ( url: string ) => string,
	replaceOther: ( content: string ) => string
): string {
	const rewriteOther = ( text: string ): string => rewriteCssUrlReferences( text, replaceUrl, replaceOther );
	const attributes = /\s(srcset|data-srcset|src|data-blocks-engine-capture-current-src|poster|data-bg|data-src|data-lazy-src|data-original|data-image|data-image-src|href|xlink:href)\s*=\s*(["'])([\s\S]*?)\2/gi;
	let result = '';
	let offset = 0;
	for ( const match of content.matchAll( attributes ) ) {
		result += rewriteOther( content.slice( offset, match.index ) );
		const value = match[ 3 ];
		const replaced = /srcset$/i.test( match[ 1 ] ) || isSrcsetShaped( value )
			? rewriteSrcset( value, replaceUrl )
			// Browsers resolve a single URL after stripping its surrounding ASCII
			// whitespace. Replace only that token, preserving the authored padding.
			: value.replace( /^([\t\n\f\r ]*)([\s\S]*?)([\t\n\f\r ]*)$/, ( _, before, url, after ) => before + replaceUrl( url ) + after );
		const valueStart = match[ 0 ].indexOf( match[ 2 ] ) + 1;
		result += match[ 0 ].slice( 0, valueStart ) + replaced + match[ 2 ];
		offset = match.index + match[ 0 ].length;
	}
	return result + rewriteOther( content.slice( offset ) );
}

/** Shortest side a rendition request names; smaller integers are quality, crop or version tokens. */
const MIN_RENDITION_SIZE = 16;

/**
 * How many times denser `denser` is than `base` when the two URLs name the same
 * image at the same crop: they agree everywhere except in at least two integers
 * (the requested width and height), each exactly the same whole multiple. A
 * source runtime requests such a file per device pixel ratio, for one CSS box.
 * Undefined when the URLs prove no such relation (another image, crop or
 * quality), so a numbered sibling file is never read as a denser rendition.
 */
export function renditionDensity( base: string, denser: string ): number | undefined {
	const split = ( url: string ) => url.split( /(\d+)/ );
	const left = split( base ), right = split( denser );
	if ( left.length !== right.length ) return undefined;
	let density: number | undefined;
	let scaled = 0;
	for ( const [ index, part ] of left.entries() ) {
		if ( part === right[ index ] ) continue;
		// split() with a capture group alternates literal and digit parts.
		if ( index % 2 === 0 || Number( part ) < MIN_RENDITION_SIZE ) return undefined;
		const ratio = Number( right[ index ] ) / Number( part );
		if ( ! Number.isInteger( ratio ) || ratio < 2 || ratio > 4 || ( density !== undefined && ratio !== density ) ) return undefined;
		density = ratio;
		scaled++;
	}
	return scaled >= 2 ? density : undefined;
}
