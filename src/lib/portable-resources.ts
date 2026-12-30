/**
 * Captured-resource materialization. Owns recursive dependency copying, cycles,
 * collision/deduplication state and captured-response media fallback. Media
 * indexes from `portable-media.ts` are read-only seeds; the stage returns
 * assets, local paths, replacements and diagnostics for page and evidence
 * projection. Embedded HTML uses the caller's page-sanitization policy.
 *
 * A captured stylesheet is rewritten only by its own references, keyed by the
 * URL resolved against that stylesheet, so identical relative spellings in
 * different sheets stay distinct. Shared asset/path primitives live in
 * `portable-assets.ts`; dependency and replacement semantics live in
 * `portable-references.ts`.
 */
import { isEmbeddedDocumentPath } from './embedded-document-path.js';
import { WebsiteInventory } from './website-inventory.js';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import * as cheerio from 'cheerio';
import { isInlineUrl } from './self-contain.js';
import type { CapturedResourceManifest } from './screenshot/resource-capture.js';
import type { InteractionStatesReport } from './screenshot/interaction-capture.js';
import { componentReplayStates } from './screenshot/component-states.js';
import { fileHash, materializableInlineImage, pathWithin, portableResourcePath, portableAssetUrl, uniqueAssetPath, isImagePlaceholder } from './portable-assets.js';
import type { RespellCapturedUrls } from './captured-url-spelling.js';
import { DEFAULT_MAX_FILE_BYTES } from './export-file-limit.js';
import { dependencyReferences, isExcludedRendition, preparePortableReplacements, replaceDanglingCssUrls, removeDanglingMediaSources, removeDanglingResourceReference, rewriteInlineCssImages, rewriteInlineHtmlImages, stripExcludedRenditionReferences, type DanglingMediaSource, type PortableDependency } from './portable-references.js';
import { imageContentType } from './image-assets.js';
import { extensionFromContentType } from './media-fetch/media.js';
import { stripImageSetCandidates } from './srcset.js';

/** The format named by a recognized binary signature, or undefined for text and unknown bytes. */
function recognizedBinaryContentType( path: string ): string | undefined {
	const bytes = readFileSync( path );
	const head = bytes.toString( 'ascii', 0, 4 );
	if ( bytes.length >= 12 && bytes.toString( 'ascii', 4, 8 ) === 'ftyp' ) {
		const brand = bytes.toString( 'ascii', 8, 12 );
		if ( /^(?:avif|avis)$/.test( brand ) ) return 'image/avif';
		if ( /^(?:heic|heix|mif1|msf1)$/.test( brand ) ) return 'image/heic';
		if ( /^(?:mp4 |M4V )$/.test( brand ) ) return 'video/mp4';
	}
	if ( bytes.subarray( 0, 8 ).equals( Buffer.from( [ 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a ] ) ) ) return 'image/png';
	if ( bytes.subarray( 0, 3 ).equals( Buffer.from( [ 0xff, 0xd8, 0xff ] ) ) ) return 'image/jpeg';
	if ( head === 'RIFF' && bytes.toString( 'ascii', 8, 12 ) === 'WEBP' ) return 'image/webp';
	if ( head === 'RIFF' && bytes.toString( 'ascii', 8, 12 ) === 'WAVE' ) return 'audio/wav';
	if ( head === 'wOF2' ) return 'font/woff2';
	if ( head === 'wOFF' ) return 'font/woff';
	// sfnt fonts: a 4-byte tag, then a small table count. The count keeps text
	// that starts with "true" or "OTTO" out.
	const sfntTables = bytes.length >= 12 ? bytes.readUInt16BE( 4 ) : 0;
	if ( sfntTables >= 1 && sfntTables <= 512 ) {
		if ( head === 'OTTO' ) return 'font/otf';
		if ( head === 'true' || bytes.subarray( 0, 4 ).equals( Buffer.from( [ 0, 1, 0, 0 ] ) ) ) return 'font/ttf';
	}
	if ( head === 'GIF8' ) return 'image/gif';
	if ( head === 'OggS' ) return 'audio/ogg';
	if ( bytes.toString( 'ascii', 0, 3 ) === 'ID3' ) return 'audio/mpeg';
	return undefined;
}

/** Decoded inline image bytes, when their signature names an image type export ships. */
function inlineImageBytes( url: string ): { bytes: Buffer; contentType: string } | undefined {
	const image = materializableInlineImage( url );
	if ( ! image ) return undefined;
	let bytes: Buffer;
	if ( image.base64 ) {
		const payload = image.payload.replace( /\s+/g, '' );
		if ( ! /^[A-Za-z0-9+/]*={0,2}$/.test( payload ) || payload.length % 4 === 1 ) return undefined;
		bytes = Buffer.from( payload, 'base64' );
	} else {
		try { bytes = Buffer.from( decodeURIComponent( image.payload ) ); } catch { return undefined; }
	}
	// The declared MIME type is a claim; the bytes name the format and extension.
	const contentType = imageContentType( bytes );
	return contentType ? { bytes, contentType } : undefined;
}

export interface PortableResourceOptions {
	sourceRoot: string;
	/** Capture-owned images must never fall back to an unverified proxy response. */
	imageUrls?: ReadonlySet<string>;
	websiteDir: string;
	entries: ReadonlyArray< { url: string; htmlPath: string; interactions?: InteractionStatesReport } >;
	resourceManifest: CapturedResourceManifest;
	mediaReplacements: ReadonlyMap< string, string >;
	assetPathsByHash: ReadonlyMap< string, string >;
	assetHashesByPath: ReadonlyMap< string, string >;
	portablePathsBySource: ReadonlyMap< string, string >;
	/** Source URLs failed image downloads keep; captured bytes still replace them. */
	retainedSourceUrls?: ReadonlySet< string >;
	embeddedSources: ReadonlySet< string >;
	/** Captured files larger than this are not written; they resolve like uncaptured dependencies. Default: `DEFAULT_MAX_FILE_BYTES`. */
	maxFileBytes?: number;
	/** Dependency URLs the total export budget dropped; they resolve like uncaptured dependencies. */
	excludedResources?: ReadonlyMap< string, unknown >;
	/** Dependency URLs the total export budget excluded as redundant srcset renditions: their references leave every srcset and image-set list. */
	excludedRenditions?: ReadonlyMap< string, unknown >;
	projectEmbeddedHtml: ( html: string ) => string;
	/** Uncaptured media queued for the media stage (#1701): source URL → deterministic portable URL. */
	deferredMedia?: ReadonlyMap< string, string >;
	/** Whether a queued URL's own file is larger than the family member at this portable URL. */
	queuedOutsizes?: ( url: string, standIn: string ) => boolean;
	/** Names captured URLs in a stylesheet as capture stored them; pages already do. */
	respell?: RespellCapturedUrls;
}

export interface PortableResourceResult {
	assets: Array< { sourceUrl: string; path: string } >;
	mediaReplacements: Map< string, string >;
	resourceReplacements: Map< string, string >;
	/** Source byte identities keyed by served URL, for integrity projection after all transformations. */
	sourceHashesByPortablePath: Map< string, string >;
	portablePathsBySource: Map< string, string >;
	unresolvedDependencies: Array< { url: string; sourceUrl: string; error: string } >;
	rejectedReplacementKeys: Set< string >;
	/** Captured dependencies over `maxFileBytes`, one per URL. */
	oversizedResources: Array< { url: string; bytes: number } >;
}

/** Drop source integrity only when the final served resource no longer has source bytes.
 * Run after self-containment and stylesheet projection, before evidence and shared parts.
 * Keeping unchanged metadata verbatim also preserves authored multi-digest semantics.
 */
export function projectPortableResourceIntegrity( websiteDir: string, sourceHashes: ReadonlyMap< string, string >, inventory = new WebsiteInventory( websiteDir ) ): void {
	const changedPaths = new Set< string >();
	for ( const [ url, sourceHash ] of sourceHashes ) {
		const path = resolve( websiteDir, `.${ decodeURIComponent( url ) }` );
		if ( pathWithin( websiteDir, path ) && existsSync( path ) && fileHash( path ) !== sourceHash ) changedPaths.add( url );
	}
	if ( ! changedPaths.size ) return;
	for ( const file of inventory.traversalFiles ) {
		if ( file.isSymlink || isEmbeddedDocumentPath( file.path ) || ! file.path.endsWith( '.html' ) ) continue;
		const path = join( websiteDir, file.path );
		const html = readFileSync( path, 'utf8' );
		const $ = cheerio.load( html, { sourceCodeLocationInfo: true } );
		const ranges: Array< { startOffset: number; endOffset: number } > = [];
		$( 'link[integrity],script[integrity]' ).each( ( _, element ) => {
			const node = $( element );
			const reference = node.attr( element.tagName === 'link' ? 'href' : 'src' );
			if ( ! reference || ! changedPaths.has( reference ) ) return;
			const location = ( element.sourceCodeLocation as { attrs?: Record< string, { startOffset: number; endOffset: number } > } | undefined )?.attrs?.integrity;
			if ( location ) ranges.push( location );
		} );
		let projected = html;
		for ( const range of ranges.sort( ( a, b ) => b.startOffset - a.startOffset ) ) {
			projected = projected.slice( 0, range.startOffset ) + projected.slice( range.endOffset );
		}
		if ( projected !== html ) {
			writeFileSync( path, projected );
			inventory.add( file.path );
		}
	}
}

/** Materialize captured dependencies into the private portable generation.
	* Seed indexes belong to media selection; this stage owns its recursive state
	* and returns the resulting identities and diagnostics for later projection.
	*/
export function materializePortableResources( options: PortableResourceOptions ): PortableResourceResult {
	const outputDir = options.sourceRoot;
	const { websiteDir, resourceManifest, embeddedSources } = options;
	const retainedEntries = options.entries;
	const mediaReplacements = new Map( options.mediaReplacements );
	// References no page dependency visits (gallery frames in interaction states).
	for ( const [ url, deferred ] of options.deferredMedia ?? [] ) {
		const standIn = mediaReplacements.get( url );
		if ( standIn?.startsWith( '/' ) && options.queuedOutsizes?.( url, standIn ) ) mediaReplacements.set( url, deferred );
	}
	const assetPathsByHash = new Map( options.assetPathsByHash );
	const assetHashesByPath = new Map( options.assetHashesByPath );
	const portablePathsBySource = new Map( options.portablePathsBySource );
	const assets: PortableResourceResult[ 'assets' ] = [];
	const unresolvedDependencies: Array< { url: string; sourceUrl: string; error: string } > = [];
	const rejectedReplacementKeys = new Set< string >();
	// The source's own requests for these failed: a face built on one fails on
	// the source too, so export keeps it declared and failing (self-contain.ts).
	const sourceFailedUrls = new Set( ( resourceManifest.failures ?? [] ).map( failure => failure.url ) );
	const copiedResources = new Set< string >();
	const copyingResources = new Set< string >();
	const resourceReplacements = new Map< string, string >();
	const oversizedResources = new Map< string, number >();
	const sourceHashesByPortablePath = new Map< string, string >();
	const sourceHashesByFile = new Map< string, string >();
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	// Inline image payloads become content-addressed media files, deduplicated
	// with every other copied asset by hash. Files count in the website budget.
	// Not memoized by URL: a key would retain its whole multi-megabyte document.
	const localizeInlineImage = ( url: string, documentUrl: string ): string | undefined => {
		const image = inlineImageBytes( url );
		if ( ! image || image.bytes.length > maxFileBytes ) return undefined;
		const contentHash = createHash( 'sha256' ).update( image.bytes ).digest( 'hex' );
		let relativePath = assetPathsByHash.get( contentHash );
		if ( relativePath === undefined ) {
			relativePath = uniqueAssetPath( join( 'media', `inline-${ contentHash.slice( 0, 16 ) }${ extensionFromContentType( image.contentType ) }` ), contentHash, assetHashesByPath );
			mkdirSync( dirname( join( websiteDir, relativePath ) ), { recursive: true } );
			writeFileSync( join( websiteDir, relativePath ), image.bytes );
			assetPathsByHash.set( contentHash, relativePath );
			assetHashesByPath.set( relativePath, contentHash );
			assets.push( { sourceUrl: `${ documentUrl }#inline-image-${ contentHash }`, path: `website/${ relativePath.replace( /\\/g, '/' ) }` } );
		}
		return portableAssetUrl( relativePath );
	};
	// What the media stage leaves for an image it has no file for.
	const isMediaFallback = ( replacement: string | undefined ): boolean =>
		replacement !== undefined && ( isImagePlaceholder( replacement ) || Boolean( options.retainedSourceUrls?.has( replacement ) ) );
	const promoteCapturedMediaReplacement = ( dependencyUrl: string, documentUrl: string ) => {
		const portablePath = resourceReplacements.get( dependencyUrl );
		if ( ! portablePath ) return;
		for ( const [ reference, replacement ] of mediaReplacements ) {
			if ( ! isMediaFallback( replacement ) ) continue;
			try {
				if ( new URL( reference.replace( /&amp;/g, '&' ), documentUrl ).href === dependencyUrl )
					mediaReplacements.set( reference, portablePath );
			} catch {
				// Malformed references cannot alias a captured resource URL.
			}
		}
	};
	const copyResource = ( dependency: PortableDependency, sourceUrl: string ): boolean => {
		const resource = resourceManifest.resources[ dependency.url ];
		const isStylesheet = dependency.stylesheet || /^text\/css(?:;|$)/i.test( resource?.contentType ?? '' );
		if ( options.imageUrls?.has( dependency.url ) && ! isStylesheet ) return false;
		if ( ! resource ) {
			unresolvedDependencies.push( {
				url: dependency.url,
				sourceUrl,
				error: 'referenced same-origin dependency was not captured',
			} );
			return false;
		}
		const source = resolve( outputDir, resource.path );
		if ( ! pathWithin( outputDir, source ) || ! existsSync( source ) ) {
			unresolvedDependencies.push( {
				url: dependency.url,
				sourceUrl,
				error: 'captured dependency file is unavailable',
			} );
			return false;
		}
		if ( options.excludedResources?.has( dependency.url ) ) {
			unresolvedDependencies.push( {
				url: dependency.url,
				sourceUrl,
				error: 'captured dependency dropped to keep the website within the total export budget',
			} );
			return false;
		}
		const bytes = statSync( source ).size;
		if ( bytes > maxFileBytes ) {
			oversizedResources.set( dependency.url, bytes );
			unresolvedDependencies.push( {
				url: dependency.url,
				sourceUrl,
				error: `captured dependency is ${ bytes } bytes, over the ${ maxFileBytes }-byte per-file export limit`,
			} );
			return false;
		}
		// Servers can label binary bytes with a text MIME (AVIF as text/plain,
		// query-based WOFF2 as text/html). Recognized bytes are copied exactly and
		// named by their format, so no later HTML/CSS pass reads them as text.
		const contentType = isStylesheet ? 'text/css' : resource.contentType;
		const transportIsText = /^(?:application\/(?:json|manifest\+json)|text\/)/i.test( contentType );
		const sniffedType = transportIsText ? recognizedBinaryContentType( source ) : undefined;
		const requestedPath =
			( sniffedType && portableResourcePath( resource.path, sniffedType ) ) ??
			portableResourcePath( resource.path, contentType );
		if ( ! requestedPath ) {
			unresolvedDependencies.push( {
				url: dependency.url,
				sourceUrl,
				error: `captured dependency has no portable extension for ${
					resource.contentType || 'unknown content type'
				}`,
			} );
			return false;
		}
		const isText = transportIsText && ! sniffedType;
		const contentHash = isText ? '' : fileHash( source );
		const relativePath = isText
			? requestedPath
			: assetPathsByHash.get( contentHash ) ??
			  uniqueAssetPath( requestedPath, contentHash, assetHashesByPath );
		const destination = resolve( websiteDir, relativePath );
		const portablePath = portableAssetUrl( relativePath );
		const alreadyCopied =
			( ! isText && assetPathsByHash.has( contentHash ) ) ||
			copiedResources.has( resource.path ) ||
			copyingResources.has( resource.path );
		if ( ! pathWithin( websiteDir, destination ) ) {
			unresolvedDependencies.push( {
				url: dependency.url,
				sourceUrl,
				error: 'captured dependency file is unavailable',
			} );
			return false;
		}
		const sourceHash = sourceHashesByFile.get( source ) ?? ( contentHash || fileHash( source ) );
		sourceHashesByFile.set( source, sourceHash );
		const previousHash = sourceHashesByPortablePath.get( portablePath );
		// An ambiguous collision cannot establish unchanged bytes for every reference.
		sourceHashesByPortablePath.set( portablePath, previousHash === undefined || previousHash === sourceHash ? sourceHash : '' );
		resourceReplacements.set( dependency.reference, portablePath );
		resourceReplacements.set( dependency.url, portablePath );
		portablePathsBySource.set( dependency.url, `website/${ relativePath.replace( /\\/g, '/' ) }` );
		if ( alreadyCopied ) return true;
		mkdirSync( dirname( destination ), { recursive: true } );
		copyingResources.add( resource.path );
		if ( isText ) {
			let content = readFileSync( source, 'utf8' );
			if ( /application\/(?:json|manifest\+json)/i.test( resource.contentType ) ) {
				try {
					const manifest = JSON.parse( content );
					for ( const icon of ( Array.isArray( manifest?.icons ) ? manifest.icons : [] ).slice( 0, 64 ) ) {
						if ( typeof icon?.src !== 'string' || isInlineUrl( icon.src ) ) continue;
						const url = new URL( icon.src, dependency.url ).href;
						if ( copyResource( { reference: url, url, kind: 'resource' }, dependency.url ) ) icon.src = resourceReplacements.get( url );
					}
					content = JSON.stringify( manifest );
				} catch { /* Preserve invalid optional metadata for diagnostics. */ }
			}
			if ( isStylesheet ) {
				content = options.respell?.( content, dependency.url ) ?? content;
				if ( options.excludedRenditions?.size )
					content = stripImageSetCandidates( content, isExcludedRendition( options.excludedRenditions, dependency.url ) );
				// A stylesheet's references are relative to the stylesheet itself:
				// two sheets can both say `./regular.woff2` and mean different files.
				// Identity is the URL resolved against this sheet. This map is the
				// sheet's only rewrite: a site-wide pass keyed by authored spellings
				// would remap one sheet's relative URL to another sheet's file.
				const stylesheetReplacements = new Map< string, string >();
				const danglingCss: string[] = [];
				const sourceFailedCss = new Set< string >();
				for ( const nested of dependencyReferences( content, dependency.url, true ) ) {
					const mediaReplacement = mediaReplacements.get( nested.url );
					if (
						mediaReplacement &&
						! isImagePlaceholder( mediaReplacement ) &&
						! /^(?:https?:)?\/\//i.test( mediaReplacement )
					) {
						stylesheetReplacements.set( nested.reference, mediaReplacement );
						continue;
					}
					if ( copyResource( nested, dependency.url ) ) {
						if ( isMediaFallback( mediaReplacement ) ) {
							promoteCapturedMediaReplacement( nested.url, dependency.url );
						}
						stylesheetReplacements.set( nested.reference, resourceReplacements.get( nested.url )! );
					} else {
						danglingCss.push( nested.reference );
						if ( sourceFailedUrls.has( nested.url ) ) sourceFailedCss.add( nested.reference );
					}
				}
				content = replaceDanglingCssUrls( content, danglingCss, rejectedReplacementKeys, sourceFailedCss );
				content = preparePortableReplacements( stylesheetReplacements, rejectedReplacementKeys )( content );
				content = rewriteInlineCssImages( content, url => localizeInlineImage( url, dependency.url ) );
			} else {
				content = preparePortableReplacements( mediaReplacements, rejectedReplacementKeys )( content );
			}
			if ( /^text\/html(?:;|$)/i.test( resource.contentType ) && embeddedSources.has( dependency.url ) ) {
				const $ = cheerio.load( content );
				const base = new URL( $( 'base[href]' ).first().attr( 'href' ) ?? dependency.url, dependency.url ).href;
				content = options.projectEmbeddedHtml( content );
				for ( const nested of dependencyReferences( content, base ) ) copyResource( nested, dependency.url );
			}
			writeFileSync(
				destination,
				isStylesheet ? content : preparePortableReplacements( resourceReplacements, rejectedReplacementKeys )( content, dependency.url )
			);
		} else {
			copyFileSync( source, destination );
			assetPathsByHash.set( contentHash, relativePath );
			assetHashesByPath.set( relativePath, contentHash );
		}
		copyingResources.delete( resource.path );
		copiedResources.add( resource.path );
		assets.push( {
			sourceUrl: dependency.url,
			path: `website/${ relativePath.replace( /\\/g, '/' ) }`,
		} );
		return true;
	};
	for ( const entry of retainedEntries ) {
		const originalHtml = readFileSync( entry.htmlPath, 'utf8' );
		// Redundant renditions leave their lists before dependencies resolve, so
		// no excluded candidate is materialized or left dangling in a srcset.
		let html = options.excludedRenditions?.size
			? stripExcludedRenditionReferences( originalHtml, entry.url, options.excludedRenditions )
			: originalHtml;
		// Dangling rewrites read intermediate HTML, so they apply in dependency
		// order. Pending CSS always precedes pending media: CSS queues only once
		// earlier media has flushed.
		const danglingCss: string[] = [];
		const sourceFailedCss = new Set< string >();
		const danglingMedia: DanglingMediaSource[] = [];
		const flushDangling = () => {
			html = replaceDanglingCssUrls( html, danglingCss, rejectedReplacementKeys, sourceFailedCss );
			danglingCss.length = 0;
			html = removeDanglingMediaSources( html, danglingMedia, rejectedReplacementKeys );
			danglingMedia.length = 0;
		};
		for ( const dependency of dependencyReferences( html, entry.url, false, embeddedSources ) ) {
			// A retrieved URL owns its bytes, even when media selection supplied
			// a fallback for another rendition of the same picture.
			if ( dependency.kind === 'media' && ! portablePathsBySource.has( dependency.url ) && resourceManifest.resources[ dependency.url ] && copyResource( dependency, entry.url ) ) {
				mediaReplacements.set( dependency.reference, resourceReplacements.get( dependency.url )! );
				continue;
			}
			// Stylesheet evidence outranks a stale media-stage classification or fallback.
			if ( ( dependency.stylesheet || /^text\/css(?:;|$)/i.test( resourceManifest.resources[ dependency.url ]?.contentType ?? '' ) ) && copyResource( dependency, entry.url ) ) {
				promoteCapturedMediaReplacement( dependency.url, entry.url );
				continue;
			}
			const mediaReplacement = mediaReplacements.get( dependency.reference ) ?? mediaReplacements.get( dependency.url );
			// Queued media keeps its deterministic path; the file lands after export.
			const deferred = resourceManifest.resources[ dependency.url ] ? undefined : options.deferredMedia?.get( dependency.url );
			if ( deferred && ( ! mediaReplacement || isImagePlaceholder( mediaReplacement ) || /^(?:https?:)?\/\//i.test( mediaReplacement ) || options.queuedOutsizes?.( dependency.url, mediaReplacement ) ) ) {
				mediaReplacements.set( dependency.reference, deferred );
				continue;
			}
			if (
				mediaReplacement &&
				! isImagePlaceholder( mediaReplacement ) &&
				! /^(?:https?:)?\/\//i.test( mediaReplacement )
			) {
				mediaReplacements.set( dependency.reference, mediaReplacement );
				continue;
			}
			if ( copyResource( dependency, entry.url ) ) {
				// A browser-captured response is a faithful bounded fallback when the
				// independent media fetch failed. Let its local replacement win.
				if ( isMediaFallback( mediaReplacement ) ) {
					promoteCapturedMediaReplacement( dependency.url, entry.url );
				}
			} else {
				if ( dependency.kind === 'media' ) {
					const retained = mediaReplacement !== undefined && Boolean( options.retainedSourceUrls?.has( mediaReplacement ) );
					// Another page may spell the URL differently: page rewriting looks up this spelling.
					if ( retained ) mediaReplacements.set( dependency.reference, mediaReplacement );
					danglingMedia.push( { ...dependency, retained, placeholder: isImagePlaceholder( mediaReplacement ) ? mediaReplacement : undefined, mediaReplacements: new Map( mediaReplacements ) } );
				} else if ( dependency.kind === 'css' ) {
					if ( danglingMedia.length ) flushDangling();
					danglingCss.push( dependency.reference );
					if ( sourceFailedUrls.has( dependency.url ) ) sourceFailedCss.add( dependency.reference );
				} else {
					flushDangling();
					html = removeDanglingResourceReference( html, dependency.reference );
				}
			}
		}
		flushDangling();
		// After dependency resolution, so the local paths are not read as captured dependencies.
		html = rewriteInlineHtmlImages( html, url => localizeInlineImage( url, entry.url ) );
		if ( html !== originalHtml ) writeFileSync( entry.htmlPath, html );
	}
	// A popup's styles can use files no page names, such as its own font.
	for ( const { interactions, url } of retainedEntries ) {
		const styles = new Set( [ ...interactions?.states ?? [], ...componentReplayStates( interactions?.components ) ].flatMap( state => state.dialog?.css ?? [] ) );
		for ( const css of styles ) for ( const dependency of dependencyReferences( css, url, true ) )
			if ( resourceManifest.resources[ dependency.url ] && ! mediaReplacements.has( dependency.reference ) && ! mediaReplacements.has( dependency.url ) ) copyResource( dependency, url );
	}

	return {
		assets, mediaReplacements, resourceReplacements, portablePathsBySource, unresolvedDependencies, rejectedReplacementKeys, sourceHashesByPortablePath,
		oversizedResources: [ ...oversizedResources ].map( ( [ url, bytes ] ) => ( { url, bytes } ) ),
	};
}
