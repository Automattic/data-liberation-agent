import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyExclusive, moveExclusive } from './media-fetch/exclusive-file.js';
import { basename, extname, join, resolve as resolvePath } from 'node:path';
import postcss from 'postcss';
import { readImageHeaderSize } from './image-header-size.js';
import { cssUrlTokens } from './css-url-escapes.js';
import { srcsetCandidates } from './srcset.js';
import { metadataImageReferences } from './identity-resources.js';
import { readDocument, withParsedDocuments } from './parsed-documents.js';
import { MAX_PORTABLE_MEDIA_BYTES, MAX_PORTABLE_MEDIA_DIMENSION, MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES, boundedResponsiveRenditions, portableSrcsetRepresentative } from './portable-media-limits.js';
import { deriveFilenameFromUrl, downloadMedia, existingMediaNames, extensionFromContentType, imageContentType, resolveMediaPath, safeFilename, type DownloadResult } from './media-fetch/media.js';
import { isIntegrityError } from './failure-class.js';
import { launchChromium } from './browser-kit/index.js';
import { logCaptureMemory } from './capture-memory.js';
import { MediaStubStore } from './resume-state/index.js';
import { pathWithin } from './portable-assets.js';
import { isPlatformDefaultIconLink } from './platform-default-icons.js';
import type { CapturedResourceManifest } from './screenshot/resource-capture.js';
import { FALLBACK_SRC_ATTRIBUTE } from './fallback-sources.js';

/** Capture-owned resource identity. Export copies these bytes, never a substitute. */
export interface AssetRecord {
	kind?: 'image' | 'font' | 'document' | 'video';
	destination_owner?: 'theme' | 'media-library';
	source_urls: string[];
	/** Each captured use resolves via source_url to this record's exported bytes. */
	references: AssetReference[];
	resolved_original: string;
	original: {
		source_url: string;
		content_type: string;
		/** Stored pixel dimensions, before EXIF orientation is applied. */
		width?: number;
		height?: number;
		/** EXIF orientation of the unchanged original bytes, when present. */
		orientation?: number;
		/** At least one non-opaque decoded pixel; not inferred from a file extension. */
		alpha?: boolean;
		sha256: string;
	} | null;
	local_path?: string;
	/** Independently acquired or locally encoded responsive bytes. */
	renditions?: AssetRecord[];
	/** Capture-observed responsive widths, ordered nearest adequate first. */
	rendered_width?: number;
	rendition_widths?: Record<string, number>;
	error?: string;
}

export interface AssetReference {
	kind: 'content' | 'navigation' | 'head' | 'CSS';
	document_url: string;
	/** Element index in the captured document, or a stylesheet declaration index. */
	location: string;
	source_url: string;
	font_face?: { family?: string; weight?: string; style?: string; unicode_range?: string; format?: string };
}

type ImageDocuments = Iterable<{ html: string; url: string }>;
type ImageResolver = import('../platform/types.js').Platform['resolveImageOriginal'];

export function resolvedImageOriginal( value: string, resolve?: ImageResolver ): string {
	const seen = new Set<string>();
	while ( seen.size < 32 && ! seen.has( value ) ) {
		seen.add( value );
		const target = resolve?.( value );
		if ( ! target ) break;
		const next = new URL( target, value );
		if ( ! /^https?:$/.test( next.protocol ) ) break;
		value = next.href;
	}
	return value;
}

export { imageContentType } from './media-fetch/media.js';

/** Fail closed on unknown signatures; response headers and extensions are not evidence. */
export function resourceContentType( bytes: Buffer, kind: NonNullable<AssetRecord['kind']>, declaredPath?: string ): string | undefined {
	const magic = bytes.toString( 'latin1', 0, 4 );
	if ( kind === 'font' ) {
		if ( bytes.length < 12 ) return undefined;
		const tables = bytes.readUInt16BE( 4 );
		if ( bytes.length >= 48 && bytes.readUInt16BE( 12 ) > 0 && bytes.readUInt32BE( 8 ) === bytes.length ) {
			if ( magic === 'wOF2' ) return 'font/woff2';
			if ( magic === 'wOFF' ) return 'font/woff';
		}
		if ( tables > 0 && tables <= 512 && bytes.length >= 12 + tables * 16 ) {
			if ( magic === 'OTTO' ) return 'font/otf';
			if ( bytes.readUInt32BE( 0 ) === 0x00010000 || magic === 'true' ) return 'font/ttf';
		}
	}
	if ( kind === 'document' ) {
		if ( bytes.subarray( 0, 5 ).toString() === '%PDF-' && bytes.subarray( -1024 ).includes( Buffer.from( '%%EOF' ) ) ) return 'application/pdf';
		if ( bytes.length >= 22 && bytes.readUInt32LE( 0 ) === 0x04034b50 ) {
			// OOXML packages declare their document kind in the ZIP member inventory.
			if ( bytes.includes( Buffer.from( '[Content_Types].xml' ) ) ) {
				if ( bytes.includes( Buffer.from( 'word/document.xml' ) ) ) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
				if ( bytes.includes( Buffer.from( 'xl/workbook.xml' ) ) ) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
				if ( bytes.includes( Buffer.from( 'ppt/presentation.xml' ) ) ) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
			}
			return 'application/zip';
		}
		if ( bytes.subarray( 0, 2 ).equals( Buffer.from( [ 0x1f, 0x8b ] ) ) ) return 'application/gzip';
		if ( bytes.subarray( 0, 6 ).equals( Buffer.from( [ 0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c ] ) ) ) return 'application/x-7z-compressed';
		if ( bytes.toString( 'ascii', 0, 5 ) === '{\\rtf' ) return 'application/rtf';
		let declaredExtension = '';
		try { declaredExtension = extname( new URL( declaredPath ?? '' ).pathname ).toLowerCase(); }
		catch { declaredExtension = extname( declaredPath ?? '' ).toLowerCase(); }
		if ( ! ['.txt', '.csv'].includes( declaredExtension ) || bytes.length === 0 ) return undefined;
		let text: string;
		try { text = new TextDecoder( 'utf-8', { fatal: true } ).decode( bytes ); }
		catch { return undefined; }
		if ( text.charCodeAt( 0 ) === 0xfeff ) text = text.slice( 1 );
		for ( const byte of bytes ) {
			if ( byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d ) return undefined;
		}
		if ( /^\s*(?:<!doctype\s+html|<html)\b/i.test( text ) ) return undefined;
		return 'text/plain';
	}
	if ( kind === 'video' ) {
		if ( bytes.length >= 16 && bytes.toString( 'ascii', 4, 8 ) === 'ftyp' ) return 'video/mp4';
		if ( bytes.length >= 16 && bytes.readUInt32BE( 0 ) === 0x1a45dfa3 && bytes.subarray( 0, 4096 ).includes( Buffer.from( 'webm' ) ) ) return 'video/webm';
		if ( magic === 'OggS' && bytes.includes( Buffer.from( 'theora' ) ) ) return 'video/ogg';
	}
	return undefined;
}

export function readAssets( root: string ): AssetRecord[] {
	const path = join( root, 'image-assets.json' );
	return existsSync( path ) ? JSON.parse( readFileSync( path, 'utf8' ) ).images.map( ( record: AssetRecord ) => ( { ...record, kind: record.kind ?? 'image', destination_owner: record.destination_owner ?? ( record.kind === 'font' ? 'theme' : 'media-library' ), references: record.references ?? [] } ) ) : [];
}

/** Inventory all retained resource uses. Explicit image relationships join before fetching;
 * other URL aliases join only after their hashes verify identical bytes.
 * Documents are streamed: only the identity inventory outlives each parsed page.
 */
export function collectAssets( documents: ImageDocuments, resolve?: ImageResolver, storedFont: ( url: string ) => boolean = () => true ): AssetRecord[] {
	const groups: Array<{ urls: Set<string>; original: string; size: number; references: AssetReference[]; kind: NonNullable<AssetRecord['kind']> }> = [];
	type Use = typeof groups[number] & { candidates: Set<string>; fallback: Set<string> };
	const uses: Use[] = [];
	const normalizedUrls = ( values: string[], base: string, kind: NonNullable<AssetRecord['kind']> ) => {
		const urls = new Set<string>();
		for ( const value of values ) {
			try {
				const url = new URL( value, base );
				if ( /^https?:$/.test( url.protocol ) ) {
					urls.add( url.href );
					urls.add( kind === 'image' ? resolvedImageOriginal( url.href, resolve ) : url.href );
				}
			} catch { /* Invalid references cannot be fetched. */ }
		}
		return urls;
	};
	const add = ( values: string[], preferred: string, base: string, references: AssetReference[], size = 0, kind: NonNullable<AssetRecord['kind']> = 'image', srcset: string[] = [], src?: string ) => {
		const urls = normalizedUrls( values, base, kind );
		if ( ! urls.size ) return;
		let original: string;
		try { original = kind === 'image' ? resolvedImageOriginal( new URL( preferred, base ).href, resolve ) : new URL( preferred, base ).href; }
		catch { original = [ ...urls ][ 0 ]; }
		if ( ! urls.has( original ) ) original = [ ...urls ][ 0 ];
		const candidates = normalizedUrls( srcset, base, kind );
		const fallback = normalizedUrls( src ? [ src ] : [], base, kind );
		// An ordinary src rendition is identity evidence, not a fallback bridge.
		if ( [ ...fallback ].some( value => candidates.has( value ) ) ) fallback.clear();
		uses.push( { urls, original, size, references, kind, candidates, fallback } );
	};
	for ( const { html, url: documentUrl } of documents ) {
		const $ = readDocument( html );
		let url = documentUrl;
		try { url = new URL( $( 'base[href]' ).first().attr( 'href' ) ?? documentUrl, documentUrl ).href; }
		catch { /* Malformed base: retain the document URL. */ }
		const reference = ( value: string, kind: AssetReference['kind'], location: string ): AssetReference[] => {
			try {
				const source = new URL( value, url );
				return /^https?:$/.test( source.protocol ) ? [ { kind, document_url: documentUrl, location, source_url: source.href } ] : [];
			} catch { return []; }
		};
		$( 'img,picture source' ).each( ( _i, node ) => {
			const candidates = srcsetCandidates( $( node ).attr( 'srcset' ) ?? '' ).sort( ( a, b ) => a.size - b.size );
			const values = [ $( node ).attr( 'src' ) ?? '', ...candidates.map( candidate => candidate.url ) ].filter( Boolean );
			const kind = $( node ).closest( 'nav,[role=navigation]' ).length ? 'navigation' : 'content';
			const src = $( node ).attr( 'src' );
			const references = [
				...( src ? reference( src, kind, `image:${ _i }:src` ) : [] ),
				...candidates.flatMap( ( candidate, index ) => reference( candidate.url, kind, `image:${ _i }:srcset:${ index }` ) ),
			];
			// Only image links enclosing an image establish a lightbox relationship;
			// ordinary page links must never merge otherwise unrelated resources.
			const link = $( node ).closest( 'a[href]' );
			const href = link.attr( 'href' );
			const lightbox = href && ( /\.(?:avif|webp|png|jpe?g|gif|svg)(?:[?#]|$)/i.test( href ) || link.is( '[data-lightbox],[data-fancybox]' ) ) ? href : undefined;
			if ( lightbox ) {
				values.push( lightbox );
			}
			const representative = portableSrcsetRepresentative( candidates );
			if ( values.length ) add( values, lightbox ?? representative?.url ?? values[ 0 ], url, references, lightbox ? Infinity : representative?.size ?? 0, 'image', candidates.map( candidate => candidate.url ), src );
			// The captured source behind an adapter's replacement is its own asset:
			// export ships it when the replacement is not acquired (fallback-sources.ts).
			const captured = $( node ).is( 'img' ) ? $( node ).attr( FALLBACK_SRC_ATTRIBUTE ) : undefined;
			if ( captured ) add( [ captured ], captured, url, reference( captured, kind, `image:${ _i }:fallback` ) );
		} );
		$( 'a[href]' ).each( ( i, node ) => {
			const href = $( node ).attr( 'href' )!;
			if ( ! /\.(?:avif|webp|png|jpe?g|gif|svg)(?:[?#]|$)/i.test( href ) && ! $( node ).is( '[data-lightbox],[data-fancybox]' ) ) return;
			const kind = $( node ).closest( 'nav,[role=navigation]' ).length ? 'navigation' : 'content';
			add( [ href ], href, url, reference( href, kind, `anchor:${ i }:href` ) );
		} );
		$( 'a[href]' ).each( ( i, node ) => {
			const href = $( node ).attr( 'href' )!;
			if ( /\.(?:avif|webp|png|jpe?g|gif|svg)(?:[?#]|$)/i.test( href ) ) return;
			if ( ! $( node ).is( '[download]' ) && ! /\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp|zip|gz|7z|txt|csv|rtf|epub)(?:[?#]|$)/i.test( href ) ) return;
			const kind = $( node ).closest( 'nav,[role=navigation]' ).length ? 'navigation' : 'content';
			add( [ href ], href, url, reference( href, kind, `download:${ i }:href` ), 0, 'document' );
		} );
		$( 'video' ).each( ( i, node ) => {
			const poster = $( node ).attr( 'poster' );
			if ( poster ) add( [ poster ], poster, url, reference( poster, 'content', `video:${ i }:poster` ) );
		} );
		$( 'video[src],video source[src]' ).each( ( i, node ) => {
			const src = $( node ).attr( 'src' )!;
			add( [ src ], src, url, reference( src, 'content', `video:${ i }:src` ), 0, 'video' );
		} );
		for ( const [ i, value ] of metadataImageReferences( html ).entries() ) {
			add( [ value ], value, url, reference( value, 'head', `metadata:${ i }` ) );
		}
		$( 'link[href]' ).each( ( i, node ) => {
			if ( ! /(?:^|\s)(?:icon|apple-touch-icon|apple-touch-icon-precomposed)(?:\s|$)/i.test( $( node ).attr( 'rel' ) ?? '' ) ) return;
			const href = $( node ).attr( 'href' )!;
			// The builder's default icon is platform branding, not a site asset.
			if ( isPlatformDefaultIconLink( $( node ).attr( 'rel' ), href, url ) ) return;
			add( [ href ], href, url, reference( href, 'head', `link:${ i }` ) );
		} );
		const styles: string[] = [];
		$( 'style' ).each( ( _i, node ) => { styles.push( $( node ).text() ); } );
		$( '[style]' ).each( ( _i, node ) => { styles.push( $( node ).attr( 'style' )! ); } );
		let declarationIndex = 0;
		for ( const css of styles ) {
			try {
				postcss.parse( css ).walkDecls( declaration => {
					if ( declaration.prop.toLowerCase() === 'src' && declaration.parent?.type === 'atrule' && declaration.parent.name.toLowerCase() === 'font-face' ) {
						const location = `declaration:${ declarationIndex++ }:src`;
						const descriptors = new Map<string, string>();
						const sources: postcss.Declaration[] = [];
						declaration.parent.walkDecls( descriptor => {
							descriptors.set( descriptor.prop.toLowerCase(), descriptor.value );
							if ( descriptor.prop.toLowerCase() === 'src' ) sources.push( descriptor );
						} );
						// Browsers load only the face's last src (the cascade), and no current one loads EOT.
						if ( sources.at( -1 ) !== declaration ) return;
						for ( const token of cssUrlTokens( declaration.value ) ) {
							if ( ! token.url.trim() ) continue;
							const format = /^\s*format\(\s*["']?([^"')]+)["']?\s*\)/i.exec( declaration.value.slice( token.end ) )?.[ 1 ];
							if ( format?.toLowerCase() === 'embedded-opentype' ) continue;
							const refs = reference( token.url, 'CSS', location );
							// Capture keeps only observed sources, not unused formats, weights or ranges.
							if ( ! refs.length || ! storedFont( refs[ 0 ].source_url ) ) continue;
							for ( const ref of refs ) ref.font_face = { family: descriptors.get( 'font-family' ), weight: descriptors.get( 'font-weight' ), style: descriptors.get( 'font-style' ), unicode_range: descriptors.get( 'unicode-range' ), format };
							add( [ token.url ], token.url, url, refs, 0, 'font' );
						}
						return;
					}
					if ( ! /^(?:background(?:-image)?|(?:-webkit-)?mask(?:-image)?|border-image(?:-source)?|list-style(?:-image)?|content)$/i.test( declaration.prop ) ) return;
					const location = `declaration:${ declarationIndex++ }:${ declaration.prop }`;
					for ( const token of cssUrlTokens( declaration.value ) ) {
						// A local-document URL does not identify an image, even in a captured sheet.
						const value = token.url.trim();
						if ( ! value || value.startsWith( '#' ) ) continue;
						const refs = reference( value, 'CSS', location ).filter( ref => {
							const target = new URL( ref.source_url );
							const document = new URL( documentUrl );
							target.hash = document.hash = '';
							return target.href !== document.href;
						} );
						if ( refs.length ) add( [ value ], value, url, refs );
					}
				} );
			} catch { /* The stylesheet owner reports malformed CSS. */ }
		}
	}
	// Decide fallback ownership over the complete inventory before joining anything.
	// Otherwise a later document cannot undo an earlier placeholder bridge.
	const fallbackCandidates = new Map<string, Set<string>[]>();
	const sharedFallbacks = new Set<string>();
	for ( const use of uses ) {
		if ( ! use.candidates.size ) continue;
		for ( const source of use.fallback ) {
			const previous = fallbackCandidates.get( source ) ?? [];
			if ( previous.some( candidates => ! [ ...use.candidates ].some( value => candidates.has( value ) ) ) ) sharedFallbacks.add( source );
			previous.push( use.candidates );
			fallbackCandidates.set( source, previous );
		}
	}
	const joinGroup = ( urls: Set<string>, original: string, size: number, references: AssetReference[], kind: NonNullable<AssetRecord['kind']> ) => {
		if ( ! urls.size ) return;
		const overlapping = groups.filter( group => group.kind === kind && [ ...urls ].some( url => group.urls.has( url ) ) );
		for ( const group of overlapping ) {
			for ( const url of group.urls ) urls.add( url );
			references.push( ...group.references );
			// A CSS reference or smaller document must not demote the srcset original.
			if ( group.size > size ) { original = group.original; size = group.size; }
			groups.splice( groups.indexOf( group ), 1 );
		}
		groups.push( { urls, original, size, references, kind } );
	};
	for ( const use of uses ) {
		const detached = use.kind === 'image' ? [ ...use.urls ].filter( source => sharedFallbacks.has( source ) ) : [];
		for ( const source of detached ) {
			use.urls.delete( source );
			joinGroup( new Set( [ source ] ), source, 0, use.references.filter( ref => ref.source_url === source ), use.kind );
		}
		const references = use.references.filter( ref => ! detached.includes( ref.source_url ) );
		joinGroup( use.urls, use.urls.has( use.original ) ? use.original : [ ...use.urls ][ 0 ], use.size, references, use.kind );
	}
	return groups.map( group => ( {
		kind: group.kind, destination_owner: group.kind === 'font' ? 'theme' : 'media-library',
		source_urls: [ ...group.urls ], references: [ ...new Map( group.references.map( ref => [ JSON.stringify( ref ), ref ] ) ).values() ], resolved_original: group.original, original: null,
		error: `unresolved ${ group.kind } original: ${ group.original }`,
	} ) );
}

const SVG_LENGTH = /^\s*(\d+(?:\.\d+)?|\.\d+)(?:px)?\s*$/i;

/**
 * An SVG's own declared size: width/height, else its viewBox. A viewBox-only
 * SVG decodes at the browser's 300px default object size, which is not a
 * property of the file and disagrees with consumers that read the document.
 */
export function svgDeclaredSize( bytes: Buffer ): { width: number; height: number } | undefined {
	// The root is the first <svg> outside comments, CDATA, processing instructions and the DOCTYPE.
	const markup = bytes.toString( 'utf8' ).replace( /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^[>]|\[[\s\S]*?\])*>/gi, '' );
	const root = /<svg\b([^>]*)>/i.exec( markup )?.[ 1 ];
	if ( root === undefined ) return undefined;
	const attr = ( name: string ) => new RegExp( `(?:^|\\s)${ name }\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i' ).exec( root )?.slice( 1 ).find( value => value !== undefined );
	const length = ( value?: string ) => {
		const match = value === undefined ? null : SVG_LENGTH.exec( value );
		return match ? Number( match[ 1 ] ) : undefined;
	};
	let width = length( attr( 'width' ) );
	let height = length( attr( 'height' ) );
	const viewBox = ( attr( 'viewBox' ) ?? '' ).trim().split( /[\s,]+/ ).map( Number );
	if ( viewBox.length === 4 && viewBox.every( Number.isFinite ) && viewBox[ 2 ] > 0 && viewBox[ 3 ] > 0 ) {
		const ratio = viewBox[ 2 ] / viewBox[ 3 ];
		if ( width === undefined && height === undefined ) [ width, height ] = [ viewBox[ 2 ], viewBox[ 3 ] ];
		else if ( width === undefined ) width = height! * ratio;
		else if ( height === undefined ) height = width / ratio;
	}
	if ( ! width || ! height || ! Number.isFinite( width ) || ! Number.isFinite( height ) ) return undefined;
	return { width: Math.max( 1, Math.round( width ) ), height: Math.max( 1, Math.round( height ) ) };
}

/** Only skip the pixel check for formats that cannot encode transparency in these bytes. */
function needsAlphaCheck( bytes: Buffer, detectedType: string ): boolean {
	if ( detectedType === 'image/jpeg' ) return false;
	if ( detectedType === 'image/png' ) {
		if ( bytes.length < 33 || bytes.readUInt32BE( 8 ) !== 13 || bytes.toString( 'latin1', 12, 16 ) !== 'IHDR' ) return true;
		// Grayscale, RGB and indexed color have no alpha channel, but can use tRNS.
		const colorType = bytes[ 25 ];
		if ( colorType !== 0 && colorType !== 2 && colorType !== 3 ) return true;
		let hasImageData = false;
		for ( let offset = 33; offset + 12 <= bytes.length; ) {
			const size = bytes.readUInt32BE( offset );
			const next = offset + 12 + size; // Length, type, payload, CRC.
			if ( next > bytes.length ) return true;
			const chunk = bytes.toString( 'latin1', offset + 4, offset + 8 );
			// Animation can composite a frame against a transparent background.
			if ( chunk === 'tRNS' || chunk === 'acTL' || chunk === 'fcTL' || chunk === 'fdAT' ) return true;
			if ( chunk === 'IDAT' ) hasImageData = true;
			if ( chunk === 'IEND' ) return ! hasImageData || size !== 0;
			offset = next;
		}
	}
	if ( detectedType === 'image/webp' ) {
		const end = 8 + bytes.readUInt32LE( 4 );
		if ( end > bytes.length ) return true;
		let hasLossyData = false;
		let offset = 12;
		for ( ; offset + 8 <= end; ) {
			const chunk = bytes.toString( 'latin1', offset, offset + 4 );
			const size = bytes.readUInt32LE( offset + 4 );
			const next = offset + 8 + size + ( size % 2 ); // RIFF pads odd-sized chunks.
			if ( next > end ) return true;
			if ( chunk === 'VP8X' ) {
				if ( offset !== 12 || size !== 10 || ( bytes[ offset + 8 ] & 0x12 ) !== 0 ) return true; // Alpha or animation.
			} else if ( chunk === 'VP8 ' ) {
				hasLossyData = true;
			} else if ( chunk !== 'ICCP' && chunk !== 'EXIF' && chunk !== 'XMP ' ) {
				// Includes ALPH, lossless VP8L, animation and unknown chunks.
				return true;
			}
			offset = next;
		}
		return ! hasLossyData || offset !== end;
	}
	return true;
}

async function decodeImage( page: import('playwright').Page, bytes: Buffer, contentType: string ) {
	return page.evaluate( async ( { data, checkAlpha, downscale, maxBytes, maxDimension } ) => {
		const image = new Image();
		image.src = data;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race( [ image.decode(), new Promise<never>( ( _resolve, reject ) => {
				timer = setTimeout( () => reject( new Error( 'image decode timeout' ) ), 10000 ); // failure-class: operational
			} ) ] );
		} finally {
			clearTimeout( timer );
		}
		if ( ! image.width || ! image.height ) throw new Error( 'image dimensions outside decode bound' ); // failure-class: operational
		const scale = maxDimension / Math.max( image.width, image.height );
		const renditionWidth = Math.max( 1, Math.floor( image.width * scale ) );
		const renditionHeight = Math.max( 1, Math.floor( image.height * scale ) );
		// The decode bound limits the full-size canvas only. A wanted rendition of an
		// over-bound original is decoded directly at rendition size instead.
		const overBound = image.width * image.height > 40_000_000;
		if ( overBound && ! ( downscale && scale < 1 ) )
			throw new Error( 'image dimensions outside decode bound' ); // failure-class: operational
		if ( ! checkAlpha && ! ( downscale && scale < 1 ) ) {
			const { width, height } = image;
			image.removeAttribute( 'src' );
			return { width, height, alpha: false };
		}
		let source: CanvasImageSource = image;
		if ( overBound ) {
			const binary = atob( data.slice( data.indexOf( ',' ) + 1 ) );
			const buffer = new Uint8Array( binary.length );
			for ( let i = 0; i < binary.length; i++ ) buffer[ i ] = binary.charCodeAt( i );
			source = await createImageBitmap( new Blob( [ buffer ], { type: data.slice( 5, data.indexOf( ';' ) ) } ),
				{ resizeWidth: renditionWidth, resizeHeight: renditionHeight, resizeQuality: 'high' } );
		}
		const canvas = document.createElement( 'canvas' );
		try {
			canvas.width = overBound ? renditionWidth : image.width;
			canvas.height = overBound ? renditionHeight : image.height;
			const ctx = canvas.getContext( '2d' )!;
			ctx.drawImage( source, 0, 0 );
			const pixels = ctx.getImageData( 0, 0, canvas.width, canvas.height ).data;
			let alpha = false;
			for ( let i = 3; i < pixels.length; i += 4 ) if ( pixels[ i ] < 255 ) { alpha = true; break; }
			let rendition: { data: string; width: number; height: number } | undefined;
			if ( downscale && scale < 1 ) {
				canvas.width = renditionWidth;
				canvas.height = renditionHeight;
				// Reduce geometry as well as quality if necessary: even noisy alpha
				// images must fit the per-file cap without losing transparency.
				for ( ;; ) {
					ctx.drawImage( source, 0, 0, canvas.width, canvas.height );
					const encoded = canvas.toDataURL( alpha ? 'image/webp' : 'image/jpeg', 0.85 );
					if ( atob( encoded.split( ',' )[ 1 ] ).length <= maxBytes ) {
						rendition = { data: encoded, width: canvas.width, height: canvas.height };
						break;
					}
					canvas.width = Math.max( 1, Math.floor( canvas.width * 0.75 ) );
					canvas.height = Math.max( 1, Math.floor( canvas.height * 0.75 ) );
				}
			}
			return { width: image.width, height: image.height, alpha, rendition };
		} finally {
			// Release the backing store on the reused page instead of waiting for GC.
			canvas.width = canvas.height = 0;
			if ( source !== image ) ( source as ImageBitmap ).close();
			image.removeAttribute( 'src' );
		}
	}, { data: `data:${ contentType };base64,${ bytes.toString( 'base64' ) }`,
		checkAlpha: needsAlphaCheck( bytes, contentType ),
		downscale: contentType !== 'image/svg+xml' && bytes.length > MAX_PORTABLE_MEDIA_BYTES,
		maxBytes: MAX_PORTABLE_MEDIA_BYTES, maxDimension: MAX_PORTABLE_MEDIA_DIMENSION } );
}

/** Jobs acquired ahead of in-order publication; downloads share the source governor. */
const ACQUISITION_WINDOW = 8;
/** Concurrent decoding pages: each canvas decode holds up to ~160 MB of pixels. */
const DECODE_PAGES = 4;
const SMALL_SANDBOX_BYTES = 4 * 1024 ** 3;

interface EncodedRendition {
	path: string;
	contentType: string;
	width: number;
	height: number;
	alpha: boolean;
	sha256: string;
}

interface Verified {
	contentType: string;
	metadata: { width?: number; height?: number; alpha?: boolean; orientation?: number };
	encoded?: EncodedRendition;
	sha256: string;
}

/** One job's acquisition outcome, published later in job order. */
interface Acquired {
	/** URL-owned file the bytes were read from. */
	cachedPath?: string;
	/** Downloaded bytes in a private directory, named in media/ at publication. */
	staged?: { path: string; filename: string };
	verified?: Verified;
	/** Names a failed download claimed; an in-order loop would have reserved them in media/. */
	reservedNames?: string[];
	/** Failed before any file was placed. */
	failure?: { error: unknown };
	/** Placed, then failed verification. */
	verifyFailure?: { error: unknown };
}

/** Verify originals first, then acquire responsive alternatives before the deadline.
 * Stub aliases are a compatibility projection, never evidence of rendition bytes.
 * Alternatives use the same download/signature/decode path and remain distinct records.
 */
export async function captureAssets( root: string, documents: ImageDocuments, deadline?: number, resolve?: ImageResolver, preferredUrl?: import('../platform/types.js').ImageAcquisition['preferredUrl'] ): Promise<AssetRecord[]> {
	const widths = new Map<string, { width: number; rendered: number }>();
	// Preserve responsive hints while streaming documents through identity collection.
	function* inventory(): ImageDocuments {
		for ( const { html, url } of documents ) {
			const $ = readDocument( html );
			$( 'img,picture source' ).each( ( _index, node ) => {
				const image = $( node ).is( 'source' ) ? $( node ).closest( 'picture' ).find( 'img' ).first() : $( node );
				const inline = /(?:^|;)\s*width\s*:\s*([\d.]+)px/i.exec( image.attr( 'style' ) ?? '' );
				const rendered = Number( inline?.[ 1 ] ?? image.attr( 'width' ) );
				const candidates = srcsetCandidates( $( node ).attr( 'srcset' ) ?? '' );
				for ( const candidate of candidates ) {
					if ( candidate.density || ! candidate.size ) continue;
					let source: string;
					try { source = new URL( candidate.url, url ).href; } catch { continue; }
					widths.set( source, { width: candidate.size, rendered: Math.max( widths.get( source )?.rendered ?? 0, rendered > 0 ? rendered : 0 ) } );
				}
			} );
			yield { html, url };
		}
	}
	const manifestPath = join( root, 'resources', 'manifest.json' );
	const manifest: Partial<CapturedResourceManifest> = existsSync( manifestPath ) ? JSON.parse( readFileSync( manifestPath, 'utf8' ) ) : {};
	const resources = manifest.resources ?? {};
	const drawn = new Set( manifest.selected );
	const drawnWidths = { ...manifest.selectedWidths };
	for ( const [ url, width ] of Object.entries( manifest.coverageWidths ?? {} ) ) {
		drawnWidths[ url ] = Math.max( drawnWidths[ url ] ?? 0, width );
	}
	// The hint pass, identity collection and metadata references share one parse per document.
	const images = withParsedDocuments( () => collectAssets( inventory(), resolve, source => Boolean( resources[ source ] ) ) );
	logCaptureMemory( 'asset-inventory-complete' );
	for ( const record of images ) for ( const source of record.source_urls ) {
		const parsed = new URL( source );
		const cdnWidth = Number( parsed.searchParams.get( 'w' ) ?? parsed.searchParams.get( 'width' ) ) ||
			Number( /^(\d+)w$/.exec( parsed.searchParams.get( 'format' ) ?? '' )?.[ 1 ] );
		const hint = widths.get( source ) ?? ( cdnWidth > 0 ? { width: cdnWidth, rendered: 0 } : undefined );
		if ( ! hint || record.kind !== 'image' ) continue;
		( record.rendition_widths ??= {} )[ source ] = hint.width;
		record.rendered_width = Math.max( record.rendered_width ?? 0, hint.rendered );
	}
	mkdirSync( root, { recursive: true } );
	const stubs = MediaStubStore.load( root );
	const mediaDir = join( root, 'media' );
	const names = existingMediaNames( mediaDir );
	let browser: import('playwright').Browser | undefined;
	let stagingRoot: string | undefined;
	const stageJob = () => {
		stagingRoot ??= mkdtempSync( join( root, '.asset-staging-' ) );
		return mkdtempSync( join( stagingRoot, 'job-' ) );
	};
	const inflight = new Map<number, Promise<Acquired>>();
	// Decoding pages: one renderer each, created on first use, reused after.
	const idlePages: import('playwright').Page[] = [];
	const pageWaiters: Array<( page: import('playwright').Page | undefined ) => void> = [];
	let launching: Promise<import('playwright').Browser> | undefined;
	let pageCount = 0;
	const limit = process.constrainedMemory();
	// Route capture can leave a high RSS floor. Don't multiply Chromium's
	// decoded pixels and shared-memory surfaces in a production-size sandbox.
	const decodePages = limit > 0 && limit <= SMALL_SANDBOX_BYTES ? 1 : DECODE_PAGES;
	const withPage = async <T>( run: ( page: import('playwright').Page ) => Promise<T> ): Promise<T> => {
		let page: import('playwright').Page | undefined;
		while ( ! page ) {
			page = idlePages.pop();
			if ( page ) break;
			if ( pageCount < decodePages ) {
				pageCount++;
				try {
					launching ??= launchChromium( { timeout: 30000 } ).then( launched => ( browser = launched ) );
					const opened = await ( await launching ).newPage();
					await opened.route( '**/*', route => route.abort() );
					page = opened;
				} catch ( error ) {
					// A failed launch is retried by the next decode, as before.
					pageCount--;
					if ( ! browser ) launching = undefined;
					pageWaiters.shift()?.( undefined );
					throw error; // failure-class: operational
				}
				break;
			}
			page = await new Promise<import('playwright').Page | undefined>( resolve => pageWaiters.push( resolve ) );
		}
		try {
			return await run( page );
		} finally {
			const waiter = pageWaiters.shift();
			if ( waiter ) waiter( page );
			else idlePages.push( page );
		}
	};
	const verify = async ( record: AssetRecord, source: string, path: string, rendition: boolean, page?: import('playwright').Page ): Promise<Verified> => {
		const bytes = readFileSync( path );
		const contentType = record.kind === 'image' ? imageContentType( bytes ) : resourceContentType( bytes, record.kind!, source );
		if ( ! contentType ) throw new Error( 'unverified resource bytes or placeholder' ); // failure-class: operational
		const decoded = page ? await decodeImage( page, bytes, contentType ) : undefined;
		const { rendition: fallback, ...metadata } = decoded ?? {};
		if ( contentType === 'image/svg+xml' ) Object.assign( metadata, svgDeclaredSize( bytes ) );
		// Browser decoding verifies pixels but applies EXIF rotation. The
		// original describes the stored JPEG frame, not its display geometry.
		// If the header is unreadable, keep the dimensions verified by decoding.
		if ( contentType === 'image/jpeg' ) {
			const header = readImageHeaderSize( bytes );
			if ( header ) {
				const { width, height, orientation } = header;
				Object.assign( metadata, { width, height }, orientation === undefined ? {} : { orientation } );
			}
		}
		let encoded: EncodedRendition | undefined;
		if ( fallback && ! rendition ) {
			// Keep only metadata while waiting to see whether a source rendition wins.
			const contentType = fallback.data.slice( 5, fallback.data.indexOf( ';' ) );
			const bytes = Buffer.from( fallback.data.split( ',' )[ 1 ], 'base64' );
			const path = join( stageJob(), 'fallback' );
			writeFileSync( path, bytes, { flag: 'wx' } );
			encoded = { path, contentType, width: fallback.width, height: fallback.height,
				alpha: decoded!.alpha, sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) };
		}
		return { contentType, metadata, encoded, sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) };
	};
	try {
		if ( images.length ) {
			// Captured aliases must pass the original's signature/decode/extension
			// checks too. Uncaptured alternatives retain bounded fallback acquisition.
			const jobs: Array<{ record: AssetRecord; rendition: boolean; parent?: AssetRecord; rest?: AssetRecord[] }> =
				images.map( record => ( { record, rendition: false } ) );
			for ( const parent of images ) {
				if ( parent.kind !== 'image' ) continue;
				// A retired rendition is recorded under the representative's file; it is not one of its own.
				const representative = resources[ parent.resolved_original ]?.path;
				const captured = parent.source_urls.filter( url => url !== parent.resolved_original && resources[ url ] && resources[ url ].path !== representative );
				const family = [ parent.resolved_original, ...captured ];
				const files = new Map<string, { width: number; height: number; bytes: number; fits: boolean }>();
				if ( parent.rendition_widths && family.some( url => drawnWidths[ url ] ) ) {
					for ( const url of family ) {
						const resource = resources[ url ];
						if ( ! resource || resource.contentType === 'image/svg+xml' ) continue;
						const path = resolvePath( root, resource.path );
						if ( ! pathWithin( root, path ) || ! existsSync( path ) ) continue;
						const bytes = statSync( path ).size;
						const size = readImageHeaderSize( readFileSync( path ) );
						if ( size ) files.set( url, { ...size, bytes, fits: false } );
					}
					const byteCap = [ ...files.values() ].filter( file => Math.max( file.width, file.height ) <= MAX_PORTABLE_MEDIA_DIMENSION ).length > 1
						? MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES : MAX_PORTABLE_MEDIA_BYTES;
					for ( const file of files.values() ) file.fits = file.bytes <= byteCap;
				}
				for ( const url of boundedResponsiveRenditions( captured, parent.rendition_widths, drawn, undefined, files.size ? {
					representative: parent.resolved_original, renderedWidths: drawnWidths, files,
				} : undefined ) ) {
					jobs.push( { record: {
						kind: 'image', destination_owner: parent.destination_owner,
						source_urls: [ url ], references: parent.references.filter( reference => reference.source_url === url ),
						resolved_original: url, original: null,
					}, rendition: true, parent } );
				}
			}
			const encodedRenditions: Array<{ record: AssetRecord; encoded: EncodedRendition }> = [];
			// Acquisition (download, read, decode) is independent per job and runs
			// in a bounded window; publication into media/ (names, moves, records,
			// stubs, follow-up jobs) stays strictly in job order, so every name and
			// record is the one a one-at-a-time loop assigns.
			type Job = typeof jobs[number];
			const cachedPathFor = ( { record, rendition }: Job ) => [ resources[ record.resolved_original ]?.path, ...( rendition ? [] : [ stubs.get( record.resolved_original )?.localPath ] ) ]
				.filter( ( path ): path is string => Boolean( path ) )
				.map( path => resolvePath( root, path ) )
				.find( path => pathWithin( root, path ) && existsSync( path ) );
			const acquire = async ( job: Job ): Promise<Acquired> => {
				const { record } = job;
				const source = record.resolved_original;
				let cachedPath: string | undefined;
				let staged: Acquired['staged'];
				const reserved = new Map<string, number>();
				try {
					if ( /\/_missing-media\/|\/(?:placeholder|missing-image)\.(?:svg|png|gif|webp)(?:[?#]|$)/i.test( source ) )
						throw new Error( 'source references a known image placeholder' ); // failure-class: operational
					// Reuse the URL-owned file, never a filename guess or a different rendition.
					cachedPath = cachedPathFor( job );
					if ( ! cachedPath && deadline !== undefined && Date.now() >= deadline )
						throw new Error( 'resource acquisition deadline reached' ); // failure-class: operational
					if ( ! cachedPath ) {
						// Download into a private directory; publication names it in media/.
						const result = await downloadMedia( source, stageJob(), reserved, undefined, { preserveOriginal: true, deadline, preferredUrl: record.kind === 'image' ? preferredUrl?.( source ) : undefined } );
						if ( ! result.localPath ) throw new Error( result.error ?? 'resource download failed' ); // failure-class: operational
						staged = { path: result.localPath, filename: result.filename! };
					}
				} catch ( error ) {
					return { cachedPath, failure: { error }, reservedNames: [ ...reserved.keys() ] };
				}
				try {
					const path = cachedPath ?? staged!.path;
					// Waiting on the decoder holds a path, not the file's Buffer.
					const verified = record.kind === 'image'
						? await withPage( page => verify( record, source, path, job.rendition, page ) )
						: await verify( record, source, path, job.rendition );
					return { cachedPath, staged, verified };
				} catch ( error ) {
					return { cachedPath, staged, verifyFailure: { error } };
				}
			};
			const publish = ( { record, rendition, parent }: Job, acquired: Acquired ): { error: unknown } | undefined => {
				if ( acquired.failure ) return acquired.failure;
				const source = record.resolved_original;
				const { cachedPath, staged } = acquired;
				// Keep verification/extension correction in media/, without mutating captured resources.
				let result: Pick<DownloadResult, 'localPath' | 'filename'>;
				if ( cachedPath && pathWithin( mediaDir, cachedPath ) ) {
					result = { localPath: cachedPath, filename: basename( cachedPath ) };
				} else if ( cachedPath ) {
					mkdirSync( mediaDir, { recursive: true } );
					const rawFilename = deriveFilenameFromUrl( new URL( source ) ) || basename( cachedPath );
					const destination = copyExclusive( cachedPath, () => join( mediaDir, safeFilename( rawFilename, names ) ) );
					result = { localPath: destination, filename: basename( destination ) };
				} else {
					mkdirSync( mediaDir, { recursive: true } );
					const destination = moveExclusive( staged!.path, () => resolveMediaPath( safeFilename( staged!.filename, names ), mediaDir ) );
					result = { localPath: destination, filename: basename( destination ) };
				}
				if ( acquired.verifyFailure ) return acquired.verifyFailure;
				const { contentType, metadata, encoded, sha256 } = acquired.verified!;
				// Even a lying response header's extension follows the verified bytes.
				const extension = contentType === 'text/plain' && extname( new URL( source ).pathname ).toLowerCase() === '.csv'
			? '.csv' : extensionFromContentType( contentType );
				const currentExtension = extname( result.localPath! );
				let localPath = result.localPath!;
				if ( currentExtension.toLowerCase() !== extension ) {
					const base = currentExtension ? result.filename!.slice( 0, -currentExtension.length ) : result.filename!;
					localPath = moveExclusive( result.localPath!, () => join( mediaDir, safeFilename( `${ base }${ extension }`, names ) ) );
				}
				record.original = { source_url: source, content_type: contentType, ...metadata, sha256 };
				record.local_path = localPath;
				delete record.error;
				if ( encoded ) encodedRenditions.push( { record, encoded } );
				if ( ! rendition ) for ( const url of record.source_urls ) stubs.markSuccess( url, localPath );
				else ( parent!.renditions ??= [] ).push( record );
				if ( ! rendition && record.kind === 'image' ) {
					const widths = Object.entries( record.rendition_widths ?? {} )
						.filter( ( [ url, width ] ) => url !== source && ! resources[ url ] && width <= MAX_PORTABLE_MEDIA_DIMENSION && width < ( record.original!.width ?? Infinity ) )
						.sort( ( a, b ) => a[ 1 ] - b[ 1 ] || a[ 0 ].localeCompare( b[ 0 ] ) );
					const adequate = widths.findIndex( ( [ , width ] ) => width >= ( record.rendered_width ?? 0 ) );
					// Try the nearest adequate rendition, then smaller fallbacks. Each
					// request remains deadline-bound and bypasses aliased stub bytes.
					const ordered = adequate < 0 ? widths.reverse() : [ widths[ adequate ], ...widths.slice( 0, adequate ).reverse() ];
					const children: AssetRecord[] = ordered.map( ( [ url ] ) => ( {
						kind: 'image', destination_owner: record.destination_owner,
						source_urls: [ url ], references: record.references,
						resolved_original: url, original: null,
					} ) );
					if ( children.length ) jobs.push( { record: children[ 0 ], rendition: true, parent: record, rest: children.slice( 1 ) } );
				}
				return undefined;
			};
			const fail = ( { record, rendition, parent, rest }: Job, error: unknown ) => {
				if ( isIntegrityError( error ) ) throw error; // failure-class: integrity
				record.error = String( error );
				if ( ! rendition ) for ( const url of record.source_urls ) stubs.markFailure( url, record.error );
				else if ( rest?.length ) jobs.push( { record: rest[ 0 ], rendition: true, parent, rest: rest.slice( 1 ) } );
			};
			for ( let index = 0, started = 0; index < jobs.length; index++ ) {
				for ( ; started < jobs.length && started < index + ACQUISITION_WINDOW; started++ ) inflight.set( started, acquire( jobs[ started ] ) );
				let acquired = await inflight.get( index )!;
				inflight.delete( index );
				// An earlier publication can move or create this job's URL-owned
				// file; acquire again against what an in-order loop would see.
				if ( acquired.cachedPath !== cachedPathFor( jobs[ index ] ) ) acquired = await acquire( jobs[ index ] );
				for ( const name of acquired.failure ? acquired.reservedNames ?? [] : [] ) safeFilename( name, names );
				let outcome: { error: unknown } | undefined;
				try { outcome = publish( jobs[ index ], acquired ); } catch ( error ) { outcome = { error }; }
				if ( outcome ) fail( jobs[ index ], outcome.error );
				logCaptureMemory( 'asset-published' );
			}
			// Source renditions win. Only publish a locally encoded fallback after
			// all independent acquisition attempts have finished.
			for ( const { record, encoded } of encodedRenditions ) {
				if ( record.renditions?.some( child => child.original && child.local_path &&
					Math.max( child.original.width ?? Infinity, child.original.height ?? Infinity ) <= MAX_PORTABLE_MEDIA_DIMENSION &&
					statSync( child.local_path ).size <= MAX_PORTABLE_MEDIA_BYTES ) ) continue;
				const { contentType, width, height, alpha, sha256 } = encoded;
				const localPath = record.local_path!;
				const source = record.resolved_original;
				const path = moveExclusive( encoded.path,
					() => join( mediaDir, safeFilename( `${ basename( localPath, extname( localPath ) ) }-portable${ extensionFromContentType( contentType ) }`, names ) ),
				);
				( record.renditions ??= [] ).push( {
					kind: 'image', destination_owner: record.destination_owner,
					source_urls: record.source_urls, references: record.references, resolved_original: source, local_path: path,
					original: { source_url: source, content_type: contentType, width, height, alpha, sha256 },
				} );
			}
		}
	} catch ( error ) {
		if ( isIntegrityError( error ) ) throw error; // failure-class: integrity
		for ( const record of images ) if ( ! record.original ) {
			record.error = `Resource verification unavailable: ${ String( error ) }`;
			for ( const url of record.source_urls ) stubs.markFailure( url, record.error );
		}
	} finally {
		await Promise.allSettled( inflight.values() );
		await browser?.close().catch( () => {} );
		logCaptureMemory( 'asset-decoder-closed' );
		if ( stagingRoot ) rmSync( stagingRoot, { recursive: true, force: true } );
	}
	// Query aliases collapse only after verification: query parameters can select different bytes.
	const verified = new Map<string, AssetRecord>();
	for ( let i = 0; i < images.length; i++ ) {
		const record = images[ i ];
		if ( ! record.original || record.kind === 'image' ) continue;
		const key = `${ record.kind }:${ record.original.sha256 }`;
		const previous = verified.get( key );
		if ( ! previous ) { verified.set( key, record ); continue; }
		previous.source_urls = [ ...new Set( [ ...previous.source_urls, ...record.source_urls ] ) ];
		previous.references.push( ...record.references );
		for ( const url of record.source_urls ) stubs.markSuccess( url, previous.local_path! );
		images.splice( i--, 1 );
	}
	stubs.flush();
	const path = join( root, 'image-assets.json' );
	writeFileSync( `${ path }.tmp`, JSON.stringify( { version: 1, images }, null, 2 ) + '\n' );
	renameSync( `${ path }.tmp`, path );
	return images;
}
