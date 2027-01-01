import * as cheerio from 'cheerio';
import { Tokenizer, TokenizerMode, html as htmlNames, serializeOuter } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';
import { readDocument, releaseDocument, serializedDocument } from './parsed-documents.js';
import { mapMetadataImages, metadataImageReferences } from './identity-resources.js';
import { isInlineUrl, SOURCE_FAILED_CSS_URL } from './self-contain.js';
import { isAudioLink, isDocumentDownloadLink, svgImageReferences, svgUseDocumentReferences } from './screenshot/resource-capture.js';
import { cssUrlTokens, rewriteCssUrlReferences } from './css-url-escapes.js';
import { isSrcsetShaped, rewriteMediaReferences, rewriteSrcset, srcsetCandidates, srcsetReferences, stripImageSetCandidates } from './srcset.js';
import { URL_START_LOOKBEHIND, URL_TERMINATOR_LOOKAHEAD } from './streaming/media-url-rewrite.js';
import { TRANSPARENT_IMAGE_DATA_URL } from './portable-assets.js';
export interface PortableDependency {
	reference: string;
	url: string;
	kind: 'resource' | 'media' | 'css';
	/** Authored stylesheet relationship, independent of media classification. */
	stylesheet?: true;
}


// Substring replacement is only safe for distinct URL-ish tokens (absolute URLs,
// `/media/logo.png`, `images/logo.png`). A single character or punctuation-only
// string (`/`, `//`, `./`) is ordinary HTML/CSS syntax — closing tags, protocol
// separators, relative prefixes — not a specific reference.
export function isSubstitutableReplacementKey( source: string ): boolean {
	return source.length > 1 && /[0-9A-Za-z]/.test( source );
}

export function omitDegenerateReplacements(
	replacements: Map< string, string >,
	rejectedKeys?: Set< string >
): Map< string, string > {
	const values = new Map< string, string >();
	for ( const [ source, local ] of replacements ) {
		if ( ! isSubstitutableReplacementKey( source ) ) {
			if ( source ) rejectedKeys?.add( source );
			continue;
		}
		values.set( source, local );
	}
	return values;
}

/** One URL token through a replacement map: exact spelling, then without its
 * fragment, then resolved against the document URL. `undefined` when unmapped. */
function portableUrlLookup( values: ReadonlyMap< string, string > ): ( reference: string, documentUrl?: string ) => string | undefined {
	return ( reference, documentUrl ) => {
		const exact = values.get( reference );
		if ( exact !== undefined ) return exact;
		// A captured document owns all of its fragment targets. Resolve authored
		// URL forms to that identity without treating #symbol as part of the file.
		if ( reference.startsWith( '#' ) ) return undefined;
		const fragment = reference.indexOf( '#' );
		const path = fragment < 0 ? reference : reference.slice( 0, fragment );
		let local = values.get( path );
		if ( local === undefined && documentUrl ) {
			try { local = values.get( new URL( path.replace( /&amp;/g, '&' ), documentUrl ).href ); }
			catch { /* Invalid authored URLs stay unchanged. */ }
		}
		return local === undefined ? undefined : local + ( fragment < 0 ? '' : reference.slice( fragment ) );
	};
}

/** The URL-token resolution `preparePortableReplacements` applies to `url(...)`
 * and resource attributes, for callers that hold URLs outside page markup. */
export function preparePortableUrlResolver(
	replacements: Map< string, string >,
	rejectedKeys?: Set< string >
): ( reference: string, documentUrl?: string ) => string | undefined {
	return portableUrlLookup( omitDegenerateReplacements( replacements, rejectedKeys ) );
}

export function preparePortableReplacements(
	replacements: Map< string, string >,
	rejectedKeys?: Set< string >
): ( content: string, documentUrl?: string ) => string {
	const values = new Map< string, string >();
	for ( const [ source, local ] of replacements ) {
		if ( ! isSubstitutableReplacementKey( source ) ) {
			if ( source ) rejectedKeys?.add( source );
			continue;
		}
		values.set( source, local );
		values.set( source.replace( /&/g, '&amp;' ), local.replace( /&/g, '&amp;' ) );
	}
	const sources = [ ...values.keys() ]
		.filter( ( source ) => source !== '' && source !== '/' )
		.sort( ( a, b ) => b.length - a.length );
	if ( sources.length === 0 ) return ( content ) => content;
	const pattern = new RegExp(
		URL_START_LOOKBEHIND + '(?:' + sources
			.map( ( source ) => source.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) )
			.join( '|' ) + ')' + URL_TERMINATOR_LOOKAHEAD,
		'g'
	);
	const lookup = portableUrlLookup( values );
	const replaceUrl = ( reference: string, documentUrl?: string ): string => lookup( reference, documentUrl ) ?? reference;
	return ( content, documentUrl ) => rewriteMediaReferences(
		content,
		url => replaceUrl( url, documentUrl ),
		other => other.replace( pattern, source => values.get( source ) ?? source )
	);
}

/** Rewrite a page's markup but not the text its visitor reads: an address
 * printed on the page is content, even when the file it names was saved. */
export function rewriteAroundText( html: string, rewrite: ( markup: string ) => string ): string {
	const markup = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<(?:[^"'>]|"[^"]*"|'[^']*')*>/gi;
	let result = '';
	let start = 0;
	let end = 0;
	const keep = ( until: number ) => {
		const text = html.slice( end, until );
		// Only an address could be rewritten: other text splits nothing.
		if ( ! text.includes( '/' ) ) return;
		result += rewrite( html.slice( start, end ) ) + text;
		start = until;
	};
	for ( const match of html.matchAll( markup ) ) {
		keep( match.index );
		end = match.index + match[ 0 ].length;
	}
	keep( html.length );
	return result + rewrite( html.slice( start ) );
}

/** Social images are inert metadata, not visual media: never apply image stubs
 * or substring substitutions to their content. Only verified emitted files win.
 * Source locations keep script text and unrelated markup out of this policy. */
export function prepareMetadataImageLocalizer( portablePathsBySource: ReadonlyMap<string, string> ) {
	type Entry = { path: string; order: number };
	const absolute: Array<[URL, Entry]> = [];
	const relative: Array<[string, Entry]> = [];
	let order = 0;
	for ( const [ source, path ] of portablePathsBySource ) {
		const entry = { path, order: order++ };
		// Only fully qualified HTTP(S) spellings are independent of the base.
		if ( /^https?:\/\/[^/\\\s]/i.test( source ) ) {
			try { absolute.push( [ new URL( source ), entry ] ); continue; }
			catch { /* Resolve with the document as before. */ }
		}
		relative.push( [ source, entry ] );
	}
	const byHost = new Map<string, Map<string, Entry>>();
	return ( html: string, documentUrl: string, rewriteOther: ( html: string ) => string ): string => {
		const page = new URL( documentUrl );
		const key = ( url: URL ): string => {
			// Scheme equivalence is deliberately limited to the page's own host.
			if ( /^https?:$/.test( url.protocol ) && url.host === page.host ) url.protocol = page.protocol;
			return url.href;
		};
		let localPaths: Map<string, Entry> | undefined;
		const relativePaths = new Map<string, Entry>();
		return rewriteAroundMetadataImages( html, rewriteOther, ( value, preserveUnmapped ) => {
			try {
				const resolved = new URL( value, page );
				if ( ! localPaths ) {
					const scope = `${ page.protocol }//${ page.host }`;
					localPaths = byHost.get( scope );
					if ( ! localPaths ) {
						localPaths = new Map( absolute.map( ( [ url, entry ] ) => [ key( new URL( url.href ) ), entry ] ) );
						byHost.set( scope, localPaths );
					}
					// A relative source key can resolve differently on each route.
					for ( const [ source, entry ] of relative ) {
						try { relativePaths.set( key( new URL( source, page ) ), entry ); }
						catch { /* Not a URL identity. */ }
					}
				}
				const identity = key( new URL( resolved.href ) );
				const fixed = localPaths.get( identity ), based = relativePaths.get( identity );
				const path = ( based && ( ! fixed || based.order > fixed.order ) ? based : fixed )?.path;
				return path?.startsWith( 'website/' ) ? `/${ path.slice( 'website/'.length ) }` : preserveUnmapped ? value : resolved.href;
			} catch { return value; } // Invalid authored metadata is not a resource.
		} );
	};
}

const METADATA_IMAGE_FIELDS = new Set( [ 'og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src' ] );
const LAZY_IMAGE_ATTRIBUTES = [ 'data-src', 'data-lazy-src', 'data-original', 'data-image', 'data-image-src', 'data-srcset' ];
const JSON_LD = /^application\/ld\+json(?:\s*;|\s*$)/i;

/** Tokenize without building a tree. Ordinary images still delimit the rewrite
 * and get the same serialization; ambiguous tree contexts use the DOM path. */
function ordinaryImageSpans( html: string ): Array<{ startOffset: number; endOffset: number; markup: string }> | undefined {
	const images: Array<{ startOffset: number; endOffset: number; markup: string }> = [];
	if ( ! /<(?:img|image|meta|script)(?=[\t\n\f\r />])/i.test( html ) ) return images;
	let complex = false, needsTree = false;
	const ignore = () => {};
	const tokenizer = new Tokenizer( { sourceCodeLocationInfo: true }, {
		onComment: ignore, onDoctype: ignore, onEndTag: ignore, onEof: ignore,
		onCharacter: ignore, onNullCharacter: ignore, onWhitespaceCharacter: ignore,
		onParseError: () => { complex = true; },
		onStartTag( { tagName, attrs, location } ) {
			if ( /^(?:table|select|frameset|template|svg|math|image)$/.test( tagName ) ) complex = true;
			if ( tagName === 'script' ) tokenizer.state = TokenizerMode.SCRIPT_DATA;
			else if ( /^(?:style|xmp|iframe|noembed|noframes|noscript)$/.test( tagName ) ) tokenizer.state = TokenizerMode.RAWTEXT;
			else if ( tagName === 'title' || tagName === 'textarea' ) tokenizer.state = TokenizerMode.RCDATA;
			else if ( tagName === 'plaintext' ) tokenizer.state = TokenizerMode.PLAINTEXT;
			const attr = ( name: string ) => attrs.find( value => value.name === name )?.value;
			if ( tagName === 'image' || ( tagName === 'meta' && METADATA_IMAGE_FIELDS.has( ( attr( 'property' ) ?? attr( 'name' ) ?? '' ).toLowerCase() ) ) ||
				( tagName === 'script' && JSON_LD.test( attr( 'type' ) ?? '' ) ) ||
				( tagName === 'img' && LAZY_IMAGE_ATTRIBUTES.some( name => attr( name ) !== undefined ) ) ) {
				needsTree = true;
				tokenizer.pause();
			} else if ( tagName === 'img' && location ) {
				images.push( { ...location, markup: serializeOuter( adapter.createElement( 'img', htmlNames.NS.HTML, attrs ), { treeAdapter: adapter } ) } );
			}
		},
	} );
	tokenizer.write( html, true );
	// In a complex context the tokenizer can mistake foreign/raw markup for HTML
	// or miss a tag the tree builder would have seen. Keep the original path.
	return needsTree || complex ? undefined : images;
}

function rewriteAroundMetadataImages(
	html: string,
	rewriteOther: ( html: string ) => string,
	mapUrl: ( url: string, preserveUnmapped?: boolean ) => string = url => url
): string {
	let result = '';
	let offset = 0;
	const ordinary = ordinaryImageSpans( html );
	if ( ordinary ) {
		for ( const { startOffset, endOffset, markup } of ordinary ) {
			result += rewriteOther( html.slice( offset, startOffset ) ) + rewriteOther( markup );
			offset = endOffset;
		}
		return result + rewriteOther( html.slice( offset ) );
	}
	const $ = cheerio.load( html, { sourceCodeLocationInfo: true } );
	$( 'meta[property],meta[name],script,img' ).each( ( _, element ) => {
		const node = $( element );
		const location = element.sourceCodeLocation;
		if ( ! location ) return;
		if ( element.tagName === 'script' ) {
			if ( ! JSON_LD.test( node.attr( 'type' ) ?? '' ) ) return;
			try {
				const data: unknown = JSON.parse( node.text() );
				mapMetadataImages( data, mapUrl );
				node.text( JSON.stringify( data ).replace( /<\//g, '<\\/' ) );
			} catch { return; }
		} else if ( element.tagName === 'img' ) {
			let fallback: string | undefined;
			for ( const attribute of LAZY_IMAGE_ATTRIBUTES ) {
				const value = node.attr( attribute );
				if ( ! value ) continue;
				const mapped = attribute === 'data-srcset' ? rewriteSrcset( value, url => mapUrl( url, true ) ) : mapUrl( value, true );
				node.attr( attribute, mapped );
				const candidate = attribute === 'data-srcset' ? srcsetCandidates( mapped )[ 0 ]?.url : mapped;
				if ( candidate?.startsWith( '/' ) && candidate !== value ) fallback ??= candidate;
			}
			const src = node.attr( 'src' ) ?? '';
			const onePixel = node.attr( 'width' ) === '1' && node.attr( 'height' ) === '1';
			if ( fallback && ( ! src || /^data:/i.test( src ) || onePixel || /(?:^|[/_-])(?:1x1|spacer|transparent|blank)\.(?:gif|png)(?:[?#]|$)/i.test( src ) ) ) node.attr( 'src', fallback );
		} else {
			const field = ( node.attr( 'property' ) ?? node.attr( 'name' ) ?? '' ).toLowerCase();
			if ( ! METADATA_IMAGE_FIELDS.has( field ) ) return;
			const value = node.attr( 'content' );
			if ( ! value ) return;
			node.attr( 'content', mapUrl( value ) );
		}
		// Lazy attributes augment the ordinary image rewrite; only metadata is
		// protected from visual-media replacements and dangling-image stubs.
		const serialized = $.html( element );
		result += rewriteOther( html.slice( offset, location.startOffset ) ) +
			( element.tagName === 'img' ? rewriteOther( serialized ) : serialized );
		offset = location.endOffset;
	} );
	return result + rewriteOther( html.slice( offset ) );
}

export function elementSrcReferences( tag: string, value: string ): string[] {
	const normalized = value.replace( /&amp;/g, '&' ).trim();
	if ( ! normalized ) return [];
	if ( tag === 'img' && isSrcsetShaped( normalized ) ) return srcsetReferences( normalized );
	return [ normalized ];
}

export function dependencyReferences(
	html: string,
	documentUrl: string,
	cssOnly = false,
	embeddedSources: ReadonlySet<string> = new Set()
): PortableDependency[] {
	const searchableHtml = html
		.replace( /&quot;|&#34;|&#x22;/gi, '"' )
		.replace( /&apos;|&#39;|&#x27;/gi, "'" );
	let cssContent = searchableHtml;
	const linkedFiles: string[] = [];
	const svgUseDocuments: string[] = [];
	const svgImages: string[] = [];
	if ( ! cssOnly ) {
		const $ = readDocument( html );
		$( 'iframe[src]' ).each( ( _, element ) => { const source = $( element ).attr( 'src' ) ?? ''; if ( embeddedSources.has( source ) ) linkedFiles.push( source ); } );
		$( 'a[href],area[href]' ).each( ( _, element ) => {
			const href = $( element ).attr( 'href' ) ?? '';
			if ( isAudioLink( href, documentUrl ) || isDocumentDownloadLink( href, documentUrl ) ) linkedFiles.push( href );
		} );
		// Recorded without the fragment, so localizing the sprite file rewrites
		// only its path and every `#symbol` reference into it survives.
		svgUseDocuments.push( ...svgUseDocumentReferences( $, documentUrl ) );
		svgImages.push( ...svgImageReferences( $ ) );
		cssContent = [
			...$( 'style' )
				.map( ( _index, element ) => $( element ).html() ?? '' )
				.get(),
			...$( '[style]' )
				.map( ( _index, element ) => $( element ).attr( 'style' ) ?? '' )
				.get(),
		]
			.join( '\n' )
			.replace( /&quot;|&#34;|&#x22;/gi, '"' )
			.replace( /&apos;|&#39;|&#x27;/gi, "'" );
	}
	const references = new Set< string >();
	const add = ( reference: string | undefined ) => {
		// A data: or blob: reference already carries its bytes (or points at an
		// in-memory object): it is never a network dependency to resolve, so it
		// must not be recorded, let alone reported as unresolved.
		if ( reference && ! isInlineUrl( reference ) ) references.add( reference.replace( /&amp;/g, '&' ) );
	};
	for ( const href of linkedFiles ) add( href );
	for ( const reference of svgUseDocuments ) add( reference );
	if ( ! cssOnly ) for ( const reference of metadataImageReferences( html ) ) add( reference );

	const mediaReferences = new Set< string >( svgImages );
	for ( const reference of svgImages ) add( reference );
	const cssReferences = new Set< string >();
	const stylesheetReferences = new Set< string >();
	for ( const match of searchableHtml.matchAll(
		/<(img|source|video|audio)\b[^>]*\ssrc\s*=\s*(["'])([\s\S]*?)\2[^>]*>/gi
	) ) {
		for ( const reference of elementSrcReferences( match[ 1 ].toLowerCase(), match[ 3 ] ) ) {
			mediaReferences.add( reference );
			add( reference );
		}
	}
	for ( const match of searchableHtml.matchAll(
		/<video\b[^>]*\bposter\s*=\s*(["'])([\s\S]*?)\1[^>]*>/gi
	) ) {
		mediaReferences.add( match[ 2 ].replace( /&amp;/g, '&' ) );
		add( match[ 2 ] );
	}
	for ( const match of searchableHtml.matchAll(
		/<(?:img|source)\b[^>]*\ssrcset\s*=\s*(["'])([\s\S]*?)\1[^>]*>/gi
	) ) {
		for ( const reference of srcsetReferences( match[ 2 ] ) ) {
			if ( reference ) {
				mediaReferences.add( reference.replace( /&amp;/g, '&' ) );
				add( reference );
			}
		}
	}
	for ( const match of searchableHtml.matchAll( /<link\b[^>]*>/gi ) ) {
		const tag = match[ 0 ];
		const rel = /\brel\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag )?.[ 2 ].toLowerCase() ?? '';
		const as = /\bas\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag )?.[ 2 ].toLowerCase() ?? '';
		const relations = rel.split( /\s+/ );
		if (
			relations.some( ( value ) => value === 'manifest' || value === 'stylesheet' || /(?:^|-)icon$/.test( value ) ) ||
			( relations.includes( 'preload' ) && [ 'style', 'font', 'image', 'media' ].includes( as ) )
		) {
			const href = /\bhref\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag )?.[ 2 ];
			add( href );
			if ( href && ( relations.includes( 'stylesheet' ) || ( relations.includes( 'preload' ) && as === 'style' ) ) )
				stylesheetReferences.add( href.replace( /&amp;/g, '&' ) );
		}
	}
	for ( const match of searchableHtml.matchAll(
		/(?<!@)\bimport\s+(?:[^"']*?\s+from\s+)?(["'])([\s\S]*?)\1/g
	) ) {
		add( match[ 2 ] );
	}
	for ( const token of cssUrlTokens( cssContent ) ) {
		if ( ! token.url || token.url.startsWith( '#' ) ) continue;
		const reference = token.url.replace( /&amp;/g, '&' );
		cssReferences.add( reference );
		if ( token.stylesheet ) stylesheetReferences.add( reference );
		add( reference );
	}

	return [ ...references ].flatMap( ( reference ) => {
		try {
			const url = new URL( reference, documentUrl );
			return [
				{
					reference,
					url: url.href,
					...( stylesheetReferences.has( reference ) ? { stylesheet: true as const } : {} ),
					kind: mediaReferences.has( reference )
						? 'media'
						: cssReferences.has( reference )
						? 'css'
						: 'resource',
				},
			];
		} catch {
			return [];
		}
	} );
}

// The largest srcset rendition of an image that was already localized. A lazy
// loader commonly names a full-size original in `src` (and `data-src`) while
// `srcset` carries the width renditions it actually fetched; when only the
// renditions were captured, they are the same picture and must win over a
// blank placeholder.
export function localizedSrcsetRendition(
	tag: string,
	mediaReplacements: Map< string, string >
): string | undefined {
	const srcset = /\ssrcset\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag )?.[ 2 ];
	if ( ! srcset ) return undefined;
	let best: { local: string; size: number } | undefined;
	for ( const candidate of srcsetCandidates( srcset ) ) {
		const local = mediaReplacements.get( candidate.url.replace( /&amp;/g, '&' ) );
		if ( ! local || local === TRANSPARENT_IMAGE_DATA_URL || /^(?:[a-z]+:)?\/\//i.test( local ) )
			continue;
		const size = candidate.size;
		if ( ! best || size > best.size ) best = { local, size };
	}
	return best?.local;
}

export interface DanglingMediaSource {
	reference: string;
	url: string;
	/** A failed download that keeps its source URL: only a captured rendition replaces it. */
	retained?: boolean;
	/** The image shown in its place. */
	placeholder?: string;
	/** Replacement state when this dependency failed, before later copies promote renditions. */
	mediaReplacements: Map< string, string >;
}

export function removeDanglingMediaSources(
	html: string,
	dependencies: readonly DanglingMediaSource[],
	rejectedKeys?: Set< string >
): string {
	if ( dependencies.length === 0 ) return html;
	// The rewrite below runs once per span between metadata and images, so a
	// span cannot see whether its reference is a video/audio source elsewhere
	// in the document. Decide that once against the whole document: a
	// non-image source is never an image, so its URL must not be blanked in
	// unrelated attributes (a canonical link, og:url, or a navigation anchor
	// naming the same page).
	const nonImageSources = nonImageMediaSources( html );
	return rewriteAroundMetadataImages( html, content => {
		for ( const { reference, url, retained, placeholder, mediaReplacements } of dependencies ) {
			const nonImageSource = nonImageSources.has( reference.replace( /&amp;/g, '&' ) );
			content = removeDanglingVisualMediaSource( content, reference, url, mediaReplacements, rejectedKeys, nonImageSource, retained, placeholder );
		}
		return content;
	} );
}

function nonImageMediaSources( html: string ): Set< string > {
	const sources = new Set< string >();
	for ( const [ tag ] of html.matchAll( /<(?:source|video|audio)\b[^>]*>/gi ) ) {
		const src = /\ssrc\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag )?.[ 2 ].replace( /&amp;/g, '&' );
		if ( src ) sources.add( src );
	}
	return sources;
}

function removeDanglingVisualMediaSource(
	html: string,
	reference: string,
	resolvedUrl: string,
	mediaReplacements: Map<string, string>,
	rejectedKeys?: Set<string>,
	nonImageSource = false,
	retained = false,
	placeholder = TRANSPARENT_IMAGE_DATA_URL
): string {
	const normalizedReference = reference.replace( /&amp;/g, '&' );
	// A video/source/audio `src` that could not be localized must keep naming
	// a real, fetchable location rather than an empty attribute: an emptied
	// `src` is unrecoverable downstream (a WordPress import, say, drops the
	// element entirely), while the resolved source URL at least survives as
	// external evidence with a matching diagnostic already recorded by the
	// caller. `poster` (an ordinary image, handled below) keeps the existing
	// stub behavior — losing a preview thumbnail is not the same class of
	// loss as losing the media itself.
	let strippedNonImageSrc = false;
	const withoutSources = html.replace( /<(img|source|video|audio)\b[^>]*>/gi, ( tag ) => {
		const element = /^<(\w+)/.exec( tag )?.[ 1 ].toLowerCase();
		const src = /\ssrc\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag )?.[ 2 ].replace( /&amp;/g, '&' );
		if ( src !== normalizedReference ) return tag;
		if ( element === 'img' ) {
			const rendition = localizedSrcsetRendition( tag, mediaReplacements );
			if ( rendition ) {
				// Every attribute naming the original (src, data-src, data-image…)
				// takes the rendition, so no loader or importer resurrects a blank.
				return tag.replace(
					/(\s[^\s=>]+\s*=\s*)(["'])([\s\S]*?)\2/g,
					( attribute, name: string, quote: string, value: string ) =>
						value.replace( /&amp;/g, '&' ) === normalizedReference
							? `${ name }${ quote }${ rendition }${ quote }`
							: attribute
				);
			}
			if ( retained ) return tag;
			return tag.replace( /\s+src\s*=\s*(["'])([\s\S]*?)\1/i, ` src="${ placeholder }"` );
		}
		strippedNonImageSrc = true;
		return tag.replace( /\s+src\s*=\s*(["'])([\s\S]*?)\1/i, ` src="${ resolvedUrl }"` );
	} );
	// Once a non-image `src` has been repointed at its resolved URL, the
	// broad substring pass below must not run: `resolvedUrl` commonly
	// contains `reference` as a trailing substring (a relative reference
	// resolved against its document), and re-scanning would immediately
	// mangle the replacement it just made.
	if ( strippedNonImageSrc || nonImageSource || retained ) return withoutSources;
	if ( ! isSubstitutableReplacementKey( normalizedReference ) ) {
		rejectedKeys?.add( reference );
		return withoutSources;
	}
	// Blank whole occurrences only. The reference is often the bare original of
	// longer rendition URLs — `image.jpg?format=300w` was the old query-shaped
	// case; image services like GoDaddy's append whole path segments instead
	// (`image.jpg/:/` → `image.jpg/:/rs=w:1160,h:720`, so the continuation does
	// not even start with punctuation) — and those longer URLs are different
	// assets, some of them captured. Splicing the blank at such a prefix
	// corrupts the rendition and the loader loses the desktop image entirely.
	// The URL terminator lookahead refuses every partial match: only a
	// reference that stands as the complete URL here gets blanked.
	const variants = [
		...new Set( [ reference, normalizedReference, normalizedReference.replace( /&/g, '&amp;' ) ] ),
	].sort( ( a, b ) => b.length - a.length );
	// The batch runs this once per dangling reference over each unprotected span.
	// When the tag pass already blanked the only occurrence, skip the
	// attribute-aware scan: neither replacement below can match.
	if ( ! variants.some( ( variant ) => withoutSources.includes( variant ) ) ) return withoutSources;
	const pattern = new RegExp(
		`(?:${ variants
			.map( ( variant ) => variant.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) )
			.join( '|' ) })${ URL_TERMINATOR_LOOKAHEAD }`,
		'g'
	);
	return rewriteMediaReferences(
		withoutSources,
		url => variants.includes( url ) ? placeholder : url,
		other => other.replace( pattern, placeholder )
	);
}

export function replaceDanglingCssUrls(
	html: string,
	references: readonly string[],
	rejectedKeys?: Set< string >,
	sourceFailed: ReadonlySet< string > = new Set()
): string {
	if ( references.length === 0 ) return html;
	// An empty data: URL is a valid, zero-byte resource, so the browser reports a
	// clean load for an asset the capture never got. about:blank cannot be fetched
	// as a subresource, keeping the loss visible instead of silently successful.
	// One pass for the batch: each pass rescans the whole document.
	// A reference the source itself failed to load is marked, so self-contain
	// can keep a font face built on it failing instead of dropping the face.
	return preparePortableReplacements( new Map( references.map( reference => [ reference, sourceFailed.has( reference ) ? SOURCE_FAILED_CSS_URL : 'about:blank' ] ) ), rejectedKeys )( html );
}

/** Whether a rendered reference names one of the excluded source URLs, escaped
 * or resolved against the document it appears in. */
export function isExcludedRendition(
	excluded: ReadonlyMap< string, unknown >,
	documentUrl: string
): ( rawUrl: string ) => boolean {
	return rawUrl => {
		const normalized = rawUrl.replace( /&amp;/g, '&' );
		if ( excluded.has( normalized ) ) return true;
		try {
			return excluded.has( new URL( normalized, documentUrl ).href );
		} catch {
			return false;
		}
	};
}

const SELECTABLE_SRCSET_ATTRIBUTE = /\s(?:data-)?srcset\s*=\s*(?:"([\s\S]*?)"|'([\s\S]*?)')/gi;
const SELECTABLE_IMAGE_SOURCE = /\ssrc\s*=\s*(?:"([\s\S]*?)"|'([\s\S]*?)')/i;

/**
 * Remove srcset candidate references whose source URL the total budget
 * excluded as a redundant rendition: img and source `srcset`/`data-srcset`
 * attributes, a lazy loader's srcset-shaped `src`, and image-set() layers in
 * style content. Each list never becomes empty — with no candidate left it
 * stays as written — so a page never points at a dropped rendition.
 */
export function stripExcludedRenditionReferences(
	html: string,
	documentUrl: string,
	excluded: ReadonlyMap< string, unknown >
): string {
	if ( excluded.size === 0 ) return html;
	const drop = isExcludedRendition( excluded, documentUrl );
	const withoutTags = html.replace( /<(?:img|source)\b[^>]*>/gi, tag => {
		const rewritables: Array< { start: number; end: number; value: string } > = [];
		const shapedSource = /^<img\b/i.test( tag ) ? SELECTABLE_IMAGE_SOURCE.exec( tag ) : undefined;
		if ( shapedSource && isSrcsetShaped( ( shapedSource[ 1 ] ?? shapedSource[ 2 ] ?? '' ).replace( /&amp;/g, '&' ) ) ) {
			rewritables.push( { start: shapedSource.index + shapedSource[ 0 ].length - 1 - ( shapedSource[ 1 ] ?? shapedSource[ 2 ] ?? '' ).length, end: shapedSource.index + shapedSource[ 0 ].length - 1, value: shapedSource[ 1 ] ?? shapedSource[ 2 ] ?? '' } );
		}
		for ( const attribute of tag.matchAll( SELECTABLE_SRCSET_ATTRIBUTE ) ) {
			const value = attribute[ 1 ] ?? attribute[ 2 ] ?? '';
			if ( ! value ) continue;
			rewritables.push( { start: attribute.index! + attribute[ 0 ].length - 1 - value.length, end: attribute.index! + attribute[ 0 ].length - 1, value } );
		}
		// Spans are computed on the untouched tag; apply in reverse so offsets hold.
		let result = tag;
		for ( const rewriteable of rewritables.reverse() ) {
			const candidates = srcsetCandidates( rewriteable.value );
			const kept = candidates.filter( candidate => ! drop( candidate.url ) );
			if ( kept.length === candidates.length || kept.length === 0 ) continue;
			result = result.slice( 0, rewriteable.start ) + rewriteSrcset( rewriteable.value, url => drop( url ) ? null : url ) + result.slice( rewriteable.end );
		}
		return result;
	} );
	return stripImageSetCandidates( withoutTags, drop );
}

export function removeDanglingResourceReference( html: string, reference: string ): string {
	const normalizedReference = reference.replace( /&amp;/g, '&' );
	const $ = readDocument( html );
	const links = $( 'link' ).filter( ( _, element ) => {
		const link = $( element );
		const relations = ( link.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ );
		const href = ( link.attr( 'href' ) ?? '' ).replace( /&amp;/g, '&' );
		return href === normalizedReference &&
			( relations.includes( 'preload' ) ||
				relations.includes( 'stylesheet' ) ||
				relations.some( ( value ) => /(?:^|-)icon$/.test( value ) ) );
	} );
	const scripts = $( 'script' ).filter( ( _, element ) => ( $( element ).attr( 'src' ) ?? '' ).replace( /&amp;/g, '&' ) === normalizedReference );
	// Unchanged, the result is the shared tree's serialization.
	if ( ! links.length && ! scripts.length ) return serializedDocument( html, $ );
	releaseDocument( html, $ );
	links.remove();
	scripts.remove();
	return $.html();
}

/** `url(data:image/…)` references in CSS, localized where `localize` returns a portable URL. */
export function rewriteInlineCssImages( css: string, localize: ( url: string ) => string | undefined ): string {
	return /data:image\//i.test( css ) ? rewriteCssUrlReferences( css, url => localize( url ) ?? url ) : css;
}

/**
 * Inline image payloads in `img` `src`/`srcset`, `source` `srcset`, `<style>`
 * and `style=""`, localized where `localize` returns a portable URL. Other
 * `data:` uses (scripts, metadata, links) are left as authored.
 */
export function rewriteInlineHtmlImages( html: string, localize: ( url: string ) => string | undefined ): string {
	if ( ! /data:image\//i.test( html ) ) return html;
	const $ = readDocument( html );
	const edits: Array< () => void > = [];
	const edit = ( value: string, rewritten: string, apply: ( value: string ) => void ) => {
		if ( rewritten !== value ) edits.push( () => apply( rewritten ) );
	};
	$( 'img[src]' ).each( ( _, element ) => {
		const node = $( element );
		const src = node.attr( 'src' )!;
		// Authored padding around the URL is kept, as for every localized src.
		const local = localize( src.trim() );
		edit( src, local ? src.replace( src.trim(), () => local ) : src, value => node.attr( 'src', value ) );
	} );
	$( 'img[srcset],source[srcset]' ).each( ( _, element ) => {
		const node = $( element );
		const srcset = node.attr( 'srcset' )!;
		edit( srcset, rewriteSrcset( srcset, url => localize( url ) ?? url ), value => node.attr( 'srcset', value ) );
	} );
	$( 'style' ).each( ( _, element ) => {
		const node = $( element );
		const css = node.html() ?? '';
		edit( css, rewriteInlineCssImages( css, localize ), value => node.html( value ) );
	} );
	$( '[style]' ).each( ( _, element ) => {
		const node = $( element );
		const css = node.attr( 'style' )!;
		edit( css, rewriteInlineCssImages( css, localize ), value => node.attr( 'style', value ) );
	} );
	if ( ! edits.length ) return html;
	releaseDocument( html, $ );
	for ( const apply of edits ) apply();
	return $.html();
}
