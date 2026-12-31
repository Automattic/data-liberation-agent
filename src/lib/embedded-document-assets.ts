import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as cheerio from 'cheerio';
import { tokenizer } from 'acorn';
import type { ScreenshotManifest } from './capture-export-collection.js';
import { cssUrlTokens } from './css-url-escapes.js';
import { authoredBaseUrl } from './document-resource-base.js';
import { EMBEDDED_DOCUMENT_ATTRIBUTE, isEmbeddedDocumentPath } from './embedded-document-path.js';
import type { DroppableAsset } from './export-total-budget.js';
import type { WebsiteInventory } from './website-inventory.js';
import { DEFAULT_MAX_FILE_BYTES } from './export-file-limit.js';
import { resolveExportTotalBudget } from './export-total-budget.js';
import { BodyTooLargeError, safeFetch } from './media-fetch/safe-fetch.js';
import { pathWithin } from './portable-assets.js';
import { srcsetReferences } from './srcset.js';

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
// Inline viewer data can take longer than the header timeout to transfer.
const DOCUMENT_BODY_WINDOW = { idleMs: 30_000, maxMs: 90_000 };
export type EmbeddedDocumentLookup = ReadonlyMap<string, { path: string } | { reason: string }>;
export interface EmbeddedDocumentAssets {
	byUrl: EmbeddedDocumentLookup;
	bytesByPath: ReadonlyMap<string, Buffer>;
}

type RecognizeDocument = ( url: URL, pageUrl: URL ) => boolean;

function frameUrl( source: string | undefined, base?: string ): URL | undefined {
	if ( ! source?.trim() ) return undefined;
	try {
		const url = new URL( source, base );
		if ( /^https?:$/.test( url.protocol ) && ! url.username && ! url.password ) return url;
	} catch { /* Not a fetchable document. */ }
	return undefined;
}

export function documentFetchKey( url: URL ): string {
	return url.href.split( '#' )[ 0 ];
}

/** Identify the frame by its source, not an authored capture marker or inline document. */
function frames( html: string, documentUrl: string, baseUrl?: string ) {
	const $ = cheerio.load( html );
	const base = baseUrl ?? authoredBaseUrl( html, documentUrl );
	return { $, candidates: $( 'iframe[src]:not([srcdoc])' ).toArray().flatMap( node => {
		const url = frameUrl( $( node ).attr( 'src' ), base );
		return url ? [ { node, url } ] : [];
	} ) };
}

/** Tag known frames before responsive assembly, so unlike documents do not collapse. */
export function markEmbeddedDocumentFrames( html: string, documentUrl: string, baseUrl: string | undefined, documents: Pick< EmbeddedDocumentLookup, 'has' | 'size' > ): string {
	if ( ! /<iframe\b/i.test( html ) || ! documents.size ) return html;
	const { $, candidates } = frames( html, documentUrl, baseUrl );
	let marked = false;
	for ( const { node, url } of candidates ) {
		if ( ! documents.has( documentFetchKey( url ) ) ) continue;
		$( node ).attr( 'src', url.href ).attr( EMBEDDED_DOCUMENT_ATTRIBUTE, '' );
		marked = true;
	}
	return marked ? $.html() : html;
}

/** Unlike ordinary visual embeds, different authored frames are not equivalent across profiles. */
export function compatibleEmbeddedDocumentFrames( left: string, right: string ): boolean {
	if ( ! left.includes( EMBEDDED_DOCUMENT_ATTRIBUTE ) && ! right.includes( EMBEDDED_DOCUMENT_ATTRIBUTE ) ) return true;
	const signature = ( html: string ) => {
		const $ = cheerio.load( html );
		return JSON.stringify( $( `iframe[${ EMBEDDED_DOCUMENT_ATTRIBUTE }]` ).toArray()
			.map( frame => [ frame.attribs.src, frame.attribs.width, frame.attribs.height, frame.attribs.title, frame.attribs.allow, frame.attribs.loading ] ) );
	};
	return signature( left ) === signature( right );
}

const relativeReference = ( value: string ): boolean => {
	const url = value.trim();
	return Boolean( url ) && ! /^(?:#|\/\/|[a-z][a-z0-9+.-]*:)/i.test( url );
};

/** Recognize literal JS loads without mistaking strings in inline data for code. */
function scriptLoadsRelativeFile( script: string ): boolean {
	if ( ! /\b(?:fetch|import|from|Worker|SharedWorker|importScripts|URL|src|href)\b/.test( script ) ) return false;
	let previous = '';
	let beforePrevious = '';
	try {
		for ( const token of tokenizer( script, { ecmaVersion: 'latest' } ) ) {
			if ( token.type.label === 'string' || token.type.label === 'template' ) {
				const value = ( token as { value?: unknown } ).value;
				const load = ( previous === '(' && [ 'fetch', 'import', 'Worker', 'SharedWorker', 'importScripts', 'URL' ].includes( beforePrevious ) ) ||
					[ 'import', 'from' ].includes( previous ) || ( previous === '=' && [ 'src', 'href' ].includes( beforePrevious ) );
				if ( load && typeof value === 'string' && relativeReference( value ) ) return true;
			}
			if ( token.type.label === '`' ) continue;
			beforePrevious = previous;
			previous = token.type.label === 'name' ? String( ( token as { value?: unknown } ).value ) : token.type.label;
		}
	} catch { /* Syntax not understood by the tokenizer is not a proven dependency. */ }
	return false;
}

/** Admission only. Never serialize this DOM or process the document as a page. */
function hasRelativeFiles( body: Buffer, contentType: string ): boolean {
	const charset = /;\s*charset\s*=\s*["']?([^\s;"']+)/i.exec( contentType )?.[ 1 ];
	const $ = cheerio.loadBuffer( body, { encoding: { transportLayerEncodingLabel: charset } } );
	// A relative <base> itself changes meaning when the document moves.
	const base = $( 'base[href]' ).first().attr( 'href' );
	if ( base !== undefined && ! /^(?:https?:)?\/\//i.test( base.trim() ) ) return true;
	if ( base ) return false;
	if ( $( 'meta[http-equiv="refresh" i]' ).toArray().some( node => {
		const target = /;\s*url\s*=\s*['"]?(.*)/i.exec( node.attribs.content ?? '' )?.[ 1 ];
		return target !== undefined && relativeReference( target );
	} ) ) return true;
	const cssHasRelativeFile = ( css: string ) => [ ...cssUrlTokens( css ) ].some( token => relativeReference( token.url ) );
	return $( '[src],[href],[xlink\\:href],[data],[poster],[srcset],[imagesrcset],[style],[action],[formaction],style,script' ).toArray().some( element => {
		const node = $( element );
		const attrs = [ 'src', 'href', 'xlink:href', 'poster', 'action', 'formaction', ...( node.is( 'object' ) ? [ 'data' ] : [] ) ];
		return attrs.some( attr => relativeReference( node.attr( attr ) ?? '' ) ) ||
			[ 'srcset', 'imagesrcset' ].some( attr => srcsetReferences( node.attr( attr ) ?? '' ).some( relativeReference ) ) ||
			cssHasRelativeFile( node.attr( 'style' ) ?? '' ) ||
			( node.is( 'style' ) && cssHasRelativeFile( node.text() ) ) ||
			( node.is( 'script:not([src])' ) && scriptLoadsRelativeFile( node.text() ) );
	} );
}

/** Read every saved profile after route acquisition, and fetch each distinct request once. */
export async function acquireEmbeddedDocumentAssets( outputDir: string, recognize: RecognizeDocument, limits?: Parameters<typeof resolveExportTotalBudget>[0] & { maxFileBytes?: number }, deadline?: number ): Promise<EmbeddedDocumentAssets | undefined> {
	const manifestPath = join( outputDir, 'screenshots', 'manifest.json' );
	if ( ! existsSync( manifestPath ) ) return undefined;
	const { entries } = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as ScreenshotManifest;
	const sources = new Set<string>();
	for ( const [ route, entry ] of Object.entries( entries ) ) {
		if ( ! entry.html || entry.redirectedTo || entry.sourceAbsentStatus ) continue;
		const documents = {
			desktop: entry.html,
			mobile: entry.phoneSentTo ? undefined : entry.mobileHtml ?? entry.html.replace( /^html[\\/]/, 'html-mobile/' ),
			...Object.fromEntries( Object.entries( entry.profiles ?? {} )
				.filter( ( [ key ] ) => key !== 'desktop' && key !== 'mobile' )
				.map( ( [ key, profile ] ) => [ key, profile.html ] ) ),
		};
		for ( const [ profile, file ] of Object.entries( documents ) ) {
			if ( ! file ) continue;
			const path = resolve( outputDir, file );
			if ( ! pathWithin( resolve( outputDir ), path ) || ! existsSync( path ) ) continue;
			const html = readFileSync( path, 'utf8' );
			if ( ! /<iframe\b/i.test( html ) ) continue;
			const document = entry.documents?.[ profile ];
			const pageUrl = new URL( document?.url ?? route );
			for ( const { url } of frames( html, pageUrl.href, document?.baseUrl ).candidates ) {
				if ( recognize( url, pageUrl ) ) sources.add( documentFetchKey( url ) );
			}
		}
	}
	if ( ! sources.size ) return undefined;
	const budget = resolveExportTotalBudget( limits );
	const maxBytes = Math.min( MAX_DOCUMENT_BYTES, limits?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES, budget.maxTotalBytes - budget.reservedBytes );
	let remaining = budget.maxTotalBytes - budget.reservedBytes;
	const byUrl = new Map<string, { path: string } | { reason: string }>();
	const bytesByPath = new Map<string, Buffer>();
	for ( const source of sources ) {
		if ( deadline !== undefined && Date.now() >= deadline ) {
			byUrl.set( source, { reason: 'Capture time budget spent' } );
			continue;
		}
		try {
			const response = await safeFetch( source, {
				maxBytes,
				category: 'subresource',
				body: DOCUMENT_BODY_WINDOW,
				...( deadline === undefined ? {} : { signal: AbortSignal.timeout( Math.max( 1, deadline - Date.now() ) ) } ),
			} );
			const contentType = response.headers.get( 'content-type' ) ?? '';
			if ( response.status !== 200 || ! /^text\/html(?:\s*;|\s*$)/i.test( contentType ) || ! response.body.length ) {
				byUrl.set( source, { reason: `Source did not return an HTML document (HTTP ${ response.status })` } );
				continue;
			}
			const path = `embedded-documents/${ createHash( 'sha256' ).update( response.body ).digest( 'hex' ) }.html`;
			if ( ! bytesByPath.has( path ) ) {
				if ( response.body.length > remaining || bytesByPath.size >= budget.maxFiles - budget.reservedFiles ) {
					byUrl.set( source, { reason: 'Embedded document exceeds the remaining export budget' } );
					continue;
				}
				if ( hasRelativeFiles( response.body, contentType ) ) {
					byUrl.set( source, { reason: 'Document depends on files relative to its source address' } );
					continue;
				}
				bytesByPath.set( path, response.body );
				remaining -= response.body.length;
			}
			byUrl.set( source, { path } );
		} catch ( error ) {
			const reason = error instanceof BodyTooLargeError ? 'Embedded document exceeds the download byte limit'
				: error instanceof Error && error.name === 'TimeoutError' ? 'Embedded document download timed out'
					: 'Could not fetch the embedded document within the capture limits';
			byUrl.set( source, { reason } );
		}
	}
	return { byUrl, bytesByPath };
}

/** Only stage files reachable from a retained route. Never run page processors over them. */
export function writeEmbeddedDocumentAssets( inventory: WebsiteInventory, routePaths: Iterable<string>, documents: EmbeddedDocumentLookup, bytesByPath: ReadonlyMap<string, Buffer> ): DroppableAsset[] {
	const used = new Set<string>();
	for ( const route of routePaths ) {
		const html = readFileSync( join( inventory.root, route ), 'utf8' );
		if ( ! html.includes( EMBEDDED_DOCUMENT_ATTRIBUTE ) ) continue;
		const $ = cheerio.load( html );
		$( `iframe[${ EMBEDDED_DOCUMENT_ATTRIBUTE }]` ).each( ( _, frame ) => {
			const src = frame.attribs.src ?? '';
			if ( src.startsWith( '/' ) && isEmbeddedDocumentPath( src.slice( 1 ) ) ) used.add( src.slice( 1 ) );
		} );
	}
	const sourcesByPath = new Map<string, string[]>();
	for ( const [ url, value ] of documents ) if ( 'path' in value && used.has( value.path ) ) {
		const sources = sourcesByPath.get( value.path ) ?? [];
		sources.push( url );
		sourcesByPath.set( value.path, sources );
	}
	if ( sourcesByPath.size ) mkdirSync( join( inventory.root, 'embedded-documents' ), { recursive: true } );
	const assets: DroppableAsset[] = [];
	for ( const [ path, sourceUrls ] of sourcesByPath ) {
		writeFileSync( join( inventory.root, path ), bytesByPath.get( path )!, { flag: 'wx' } );
		inventory.add( path );
		assets.push( { path, sourceUrls } );
	}
	return assets;
}
