/**
 * One spelling per captured URL. Capture stores `URL.href` spellings, while a
 * document can write the same URL with raw non-ASCII characters or escapes in
 * another case. Export looks files up by exact string on many surfaces, so
 * references are respelled once, before any lookup. A reference left in its
 * own spelling looks uncaptured and takes another file of its media family.
 */
import { rewriteMediaReferences } from './srcset.js';
import { URL_START_LOOKBEHIND, URL_TERMINATOR_LOOKAHEAD } from './streaming/media-url-rewrite.js';
import { urlSpellingKey } from './url/route-key.js';

/** Rewrites the captured URLs in markup, CSS or a bare URL string to their captured spelling. */
export type RespellCapturedUrls = ( content: string, documentUrl: string ) => string;

/** A character `URL` percent-encodes, or an escape whose spelling can vary. */
const VARIABLE_SPELLING = /[^!-~]|%[\da-f]{2}/i;
const URL_TOKEN = new RegExp( `${ URL_START_LOOKBEHIND }(?:https?:/)?/[^\\s"'<>]+?${ URL_TERMINATOR_LOOKAHEAD }`, 'gi' );

/** `files` are URLs with a captured file; `queued` ones only have a reserved path, so a file wins. */
export function respellCapturedUrls( files: ReadonlySet< string >, queued: Iterable< string > = [] ): RespellCapturedUrls {
	const spellings = new Map< string, string >();
	for ( const url of [ ...files, ...queued ] ) {
		if ( ! URL.canParse( url ) ) continue;
		const key = urlSpellingKey( url );
		if ( ! spellings.has( key ) ) spellings.set( key, url );
	}
	return ( content, documentUrl ) => {
		if ( ! VARIABLE_SPELLING.test( content ) ) return content;
		const respell = ( reference: string ): string => {
			if ( ! VARIABLE_SPELLING.test( reference ) || /^(?:data|blob):/i.test( reference ) ) return reference;
			const authored = reference.replace( /&amp;/g, '&' );
			if ( ! URL.canParse( authored, documentUrl ) ) return reference;
			const url = new URL( authored, documentUrl );
			const { hash } = url;
			url.hash = '';
			const captured = files.has( url.href ) ? url.href : spellings.get( urlSpellingKey( url.href ) );
			// Already spelled as captured, whether absolute or relative.
			if ( ! captured || ( captured === url.href && ! /[^!-~]/.test( reference ) ) ) return reference;
			const respelled = captured + hash;
			return authored === reference ? respelled : respelled.replace( /&/g, '&amp;' );
		};
		return rewriteMediaReferences( content, respell, other => other.replace( URL_TOKEN, respell ) );
	};
}
