import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname, relative, resolve, sep } from 'node:path';
export const TRANSPARENT_IMAGE_DATA_URL = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
/** An image no browser can decode, for one the source itself cannot load: the
 * copy draws its alt text at the size the source does, and requests nothing. */
export const BROKEN_IMAGE_DATA_URL = 'data:image/gif;base64,AA==';
export const isImagePlaceholder = ( url: string | undefined ): boolean => url === TRANSPARENT_IMAGE_DATA_URL || url === BROKEN_IMAGE_DATA_URL;

/**
 * Inline images smaller than this stay inline: a file and its request cost
 * more than the payload (the bundler convention, Vite's `assetsInlineLimit`),
 * and tiny icons and placeholders stay out of the file budget and the Media
 * Library.
 */
export const INLINE_IMAGE_MIN_BYTES = 4096;

const INLINE_IMAGE = /^\s*data:image\/[\w.+-]+(?:;[^,;]*)*?(;base64)?,/i;

/**
 * An inline `data:image/*` payload export writes as a media file: at least
 * `INLINE_IMAGE_MIN_BYTES`, never the transparent placeholder family. Decided
 * from the string alone; the bytes' signature is checked when they are written.
 */
export function materializableInlineImage( url: string ): { base64: boolean; payload: string } | undefined {
	const match = INLINE_IMAGE.exec( url );
	if ( ! match || /^\s*data:image\/gif;base64,R0lGODlhAQAB/i.test( url ) ) return undefined;
	const payload = url.slice( match[ 0 ].length ).trim();
	const bytes = match[ 1 ] ? Math.floor( payload.replace( /\s+/g, '' ).replace( /=+$/, '' ).length * 3 / 4 ) : payload.length;
	return bytes >= INLINE_IMAGE_MIN_BYTES ? { base64: Boolean( match[ 1 ] ), payload } : undefined;
}
export function fileHash( path: string ): string {
	return createHash( 'sha256' ).update( readFileSync( path ) ).digest( 'hex' );
}

export function uniqueAssetPath(
	requestedPath: string,
	contentHash: string,
	hashesByPath: Map< string, string >
): string {
	const existingHash = hashesByPath.get( requestedPath );
	if ( existingHash === undefined || existingHash === contentHash ) return requestedPath;
	const extension = extname( requestedPath );
	return `${ requestedPath.slice(
		0,
		requestedPath.length - extension.length
	) }-${ contentHash.slice( 0, 12 ) }${ extension }`;
}

export function pathWithin( root: string, candidate: string ): boolean {
	const rel = relative( resolve( root ), resolve( candidate ) );
	return rel === '' || ( ! rel.startsWith( `..${ sep }` ) && rel !== '..' );
}


const PORTABLE_EXTENSIONS_BY_TYPE: Record< string, string > = {
	'application/ecmascript': '.js',
	'application/javascript': '.js',
	'application/json': '.json',
	'application/manifest+json': '.json',
	'application/ld+json': '.json',
	'application/pdf': '.pdf',
	'application/xml': '.xml',
	'application/wasm': '.wasm',
	'audio/mpeg': '.mp3',
	'audio/ogg': '.ogg',
	'audio/wav': '.wav',
	'font/otf': '.otf',
	'font/ttf': '.ttf',
	'font/woff': '.woff',
	'font/woff2': '.woff2',
	'application/font-otf': '.otf',
	'application/font-ttf': '.ttf',
	'application/font-woff': '.woff',
	'application/font-woff2': '.woff2',
	'application/x-font-otf': '.otf',
	'application/x-font-ttf': '.ttf',
	'application/x-font-woff': '.woff',
	'application/x-font-woff2': '.woff2',
	'image/avif': '.avif',
	'image/gif': '.gif',
	'image/jpeg': '.jpg',
	'image/png': '.png',
	'image/svg+xml': '.svg',
	'image/webp': '.webp',
	'text/css': '.css',
	'text/ecmascript': '.js',
	'text/html': '.html',
	'text/javascript': '.js',
	'text/plain': '.txt',
	'text/xml': '.xml',
	'video/mp4': '.mp4',
	'video/ogg': '.ogg',
	'video/webm': '.webm',
};

/** Extensions that already name portable content, including common spellings the map normalises. */
const PORTABLE_EXTENSIONS = new Set( [ ...Object.values( PORTABLE_EXTENSIONS_BY_TYPE ), '.jpeg', '.htm', '.mjs', '.cjs' ] );

export function portableResourcePath( path: string, contentType: string ): string | undefined {
	const requestedPath = path.replace( /^resources[\\/]/, '' );

	const extension = PORTABLE_EXTENSIONS_BY_TYPE[ contentType.toLowerCase().split( ';', 1 )[ 0 ].trim() ] ?? '';

	const currentExtension = extname( basename( requestedPath ) ).toLowerCase();
	if ( PORTABLE_EXTENSIONS.has( currentExtension ) || ! extension ) return currentExtension ? requestedPath : undefined;
	// A server-script path (…/google-fonts.php) does not describe its content:
	// keep the base name and take the served type's extension, so importers
	// accept the file.
	return `${ requestedPath.slice( 0, requestedPath.length - currentExtension.length ) }${ extension }`;
}

/** Encode a copied file's URL without changing its on-disk path. */
export function portableAssetUrl( path: string ): string {
	return '/' + path.replace( /\\/g, '/' ).split( '/' ).map( encodeURIComponent ).join( '/' );
}
