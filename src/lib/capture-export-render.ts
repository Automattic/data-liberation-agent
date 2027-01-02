import type { RespellCapturedUrls } from './captured-url-spelling.js';
import { type CaptureEntry, type CapturedRoutes, type MediaCandidates, type RouteLinks, mediaFamily, mediaDimension } from './capture-export-collection.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import type { CatalogBrand, CatalogCategory, StructuredContentSource, StructuredContentEntry } from '../platform/types.js';
import type { preparePortableReplacements } from './portable-references.js';
import { WebsiteInventory } from './website-inventory.js';
import { createHash } from 'node:crypto';
import { structuredContentIndex } from './content-index.js';
import { imageSize } from 'image-size';
import { projectStylesheet } from './css-scope.js';
import { onSiteOrigin } from './screenshot/same-origin.js';
import { ACTION_URL_REASON, stateChangingAction } from './url/action-url.js';
import { portableFormAction } from './url/form-action.js';
import { isElementNode, isYuiRuntimeId, RUNTIME_ID_TOKEN, YUI_RUNTIME_ID } from './html-nodes.js';
import { projectResponsiveIdentityCss, projectResponsiveSvgCss, projectResponsiveBodyClassCss, projectCollapsedBodyClassCss, routePhoneDocumentFragments } from './responsive-assembly.js';
import { selfContainWebsite } from './self-contain.js';
import { wireCapturedDialogs, wireCapturedRouteNavigation } from './static-dialogs.js';
import { routeComponents, componentReplayStates } from './screenshot/component-states.js';
import { addressReconciledDisclosures } from './reconciled-disclosures.js';
import { uniqueSuppliedPanelIds } from './capture/supplied-panel-ids.js';
import { wireNativeViewTimelines } from './native-view-timelines.js';
import { wireNativeControlState } from './native-control-state.js';
import { indexRuntimeIdReferences } from './runtime-id-references.js';
import { rewriteMediaUrls } from './streaming/media-url-rewrite.js';
import { withViewportEntrances } from './viewport-entrances.js';
import { namespaceExportBoxTreeIds } from './export-box-trees.js';
import { sameOriginPageAnchors } from './screenshot/unscheduled-anchors.js';
import { CURRENT_SOURCE_ATTRIBUTE, distinguishSharedSrcsetCandidates, isSrcsetShaped, srcsetCandidates } from './srcset.js';
import { portableVisualIframeWidth } from './visual-iframe-geometry.js';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import type { SiteRouteScope } from '../platform/types.js';
import { normalizedUrl, documentRequestUrl } from './url/route-key.js';
import { routeInScope, scopedRouteKey } from './url/route-scope.js';
import { pathWithin } from './portable-assets.js';
import { IntegrityError } from './failure-class.js';
import { prepareMetadataImageLocalizer, rewriteAroundText } from './portable-references.js';
import { projectPortableResourceIntegrity } from './portable-resources.js';
import { UNCAPTURED_ROUTE_REASON } from './capture-export-evidence.js';

/** Strip correspondence used only during capture, before HTML is encoded as replay state. */
function withoutCaptureBookkeeping( html: string ): string {
	return html.replace( /\sdata-blocks-engine-capture-(?:geometry-id|initial-node|cancelled-link)=(?:"[^"]*"|'[^']*')/g, '' );
}

function portableRedirectsFile( rules: Array< { from: string; to: string } > ): string {
	const lines = [ ...rules ]
		.filter(
			( rule, index, all ) =>
				rule.from !== '' &&
				rule.to !== '' &&
				rule.from !== rule.to &&
				all.findIndex( ( other ) => other.from === rule.from && other.to === rule.to ) === index
		)
		.sort(
			( left, right ) => left.from.localeCompare( right.from ) || left.to.localeCompare( right.to )
		)
		.map( ( rule ) => `${ rule.from }  ${ rule.to }  301` );
	return lines.length === 0 ? '' : `${ lines.join( '\n' ) }\n`;
}

/**
 * Where a copied document lives in the artifact, and every path the artifact serves.
 *
 * Captured documents move: a site captured at a subpath serves `/docs/intro` from
 * `/intro/index.html`, so a relative href keeps its spelling but loses its meaning.
 * Given this, links that don't land on something the artifact serves are resolved
 * against the source document instead of being left to dangle.
 */
interface PortableLinkContext {
	documentPath: string;
	servedPaths: Set< string >;
	routeScope?: SiteRouteScope;
	/** Selectable-set tab keys per captured document, keyed by `scopedRouteKey`. */
	tabKeysByRoute?: Map< string, Set< string > >;
	boundaryRoutes?: Set<string>;
	staticFileOrigin?: string;
}

/**
 * The stable key a tab library gives a tab trigger, which the source uses as
 * the value of a `?tab=` style deep link. Radix names triggers
 * `radix-<scope>-trigger-<value>`; the value is what its links carry.
 */
function tabKeyOfTrigger( trigger: { role?: string; id?: string } ): string | undefined {
	if ( trigger.role !== 'tab' || ! trigger.id ) return undefined;
	return /^radix-.+?-trigger-([A-Za-z0-9_-]+)$/.exec( trigger.id )?.[ 1 ];
}

const PORTABLE_LINK_BASE = 'https://portable.invalid';
const DOCUMENT_LINK_RELATIONS = new Set( [ 'canonical', 'next', 'prev', 'alternate', 'author', 'help', 'license', 'search' ] );
const RESOURCE_LINK_RELATIONS = new Set( [ 'stylesheet', 'icon', 'manifest', 'preload', 'modulepreload', 'prefetch', 'preconnect', 'dns-prefetch' ] );

function rewriteCapturedRouteLinks(
	html: string,
	documentUrl: string,
	routes: Map< string, string >,
	portable?: PortableLinkContext
): string {
	const $ = cheerio.load( html );
	rewriteRouteLinksIn( $, documentUrl, routes, portable );
	// Replay state serializes markup the runtime swaps in: a shared dropdown
	// root's per-trigger opened panel, and a reused panel's resting and opened
	// snapshots. Its links were written against the same document and must
	// resolve as the live panel's own do; otherwise the swapped-in menu opens
	// onto source links, and identical shared chrome differs route by route.
	const rewriteFragment = ( html: unknown ): unknown => {
		if ( typeof html !== 'string' ) return html;
		const fragment = cheerio.load( html, null, false );
		rewriteRouteLinksIn( fragment, documentUrl, routes, portable );
		return fragment.html();
	};
	const rewriteState = ( attribute: string, rewrite: ( state: Record< string, unknown > ) => Record< string, unknown > ) => {
		$( `[${ attribute }]` ).each( ( _index, element ) => {
			let state: unknown;
			try {
				state = JSON.parse( $( element ).attr( attribute ) ?? '' );
			} catch {
				return;
			}
			if ( state && typeof state === 'object' ) $( element ).attr( attribute, JSON.stringify( rewrite( state as Record< string, unknown > ) ) );
		} );
	};
	rewriteState( 'data-blocks-engine-capture-dialog-panel-state', state => ( { ...state, html: rewriteFragment( state.html ) } ) );
	rewriteState( 'data-blocks-engine-capture-existing-panel', snapshot => Object.fromEntries( Object.entries( snapshot ).map( ( [ key, phase ] ) => [
		key,
		phase && typeof phase === 'object' && 'html' in phase ? { ...phase, html: rewriteFragment( ( phase as { html: unknown } ).html ) } : phase,
	] ) ) );
	return $.html();
}

/**
 * `rewriteRouteLinksIn` for one captured markup fragment, splicing the changed
 * values into the source text. Interaction evidence is compared by string (a
 * disclosure's state markup ends with its panel's) and can be truncated, so
 * everything but the rewritten links stays byte-identical.
 */
function rewriteFragmentRouteLinks(
	html: string,
	documentUrl: string,
	routes: Map< string, string >,
	portable: PortableLinkContext
): string {
	if ( ! /<(?:a|area|link|option)\s/i.test( html ) ) return html;
	const $ = cheerio.load( html, { sourceCodeLocationInfo: true }, false );
	const links = $( 'a[href],area[href],link[href],option[value]' ).toArray().map( element => {
		const attribute = element.tagName === 'option' ? 'value' : 'href';
		return { element, attribute, before: element.attribs[ attribute ] };
	} );
	rewriteRouteLinksIn( $, documentUrl, routes, portable );
	// Keyed by offset: the parser can build two elements from one source tag.
	const edits = new Map< number, { end: number; text: string } >();
	for ( const { element, attribute, before } of links ) {
		const after = element.attribs[ attribute ];
		const location = ( element.sourceCodeLocation as { attrs?: Record< string, { startOffset: number; endOffset: number } > } | null | undefined )?.attrs?.[ attribute ];
		if ( after === before || ! location ) continue;
		edits.set( location.startOffset, { end: location.endOffset, text: `${ attribute }="${ after.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ) }"` } );
	}
	let result = '';
	let offset = 0;
	for ( const [ start, { end, text } ] of [ ...edits ].sort( ( [ left ], [ right ] ) => left - right ) ) {
		result += html.slice( offset, start ) + text;
		offset = end;
	}
	return result + html.slice( offset );
}

function rewriteRouteLinksIn(
	$: cheerio.CheerioAPI,
	documentUrl: string,
	routes: Map< string, string >,
	portable?: PortableLinkContext
): void {
	const comparisonRoutes = new Map([...routes].map(([url, path]) => [normalizedUrl(url), path]));
	const destination = ( route: string, resolved: URL ): string => {
		if ( resolved.origin === portable?.staticFileOrigin && resolved.search ) {
			// A route key can reorder parameters or remove analytics parameters.
			// The reader should navigate with the query as written in the link.
			const local = new URL( route, PORTABLE_LINK_BASE );
			local.search = resolved.search;
			return `${ local.pathname }${ local.search }${ local.hash || resolved.hash }`;
		}
		return route.includes( '#' ) ? route : `${ route }${ resolved.hash }`;
	};
	// Document relations share navigation's route/source resolution. Resource
	// relations keep their asset localization, including alternate stylesheets.
	$( 'a[href],area[href],link[href],option[value]' ).each( ( _index, element ) => {
		const link = $( element );
		if ( element.tagName === 'link' ) {
			const relations = ( link.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ );
			if ( relations.some( relation => RESOURCE_LINK_RELATIONS.has( relation ) ) ||
				! relations.some( relation => DOCUMENT_LINK_RELATIONS.has( relation ) ) ) return;
		}
		const isOption = element.tagName === 'option';
		const attribute = isOption ? 'value' : 'href';
		const href = link.attr( attribute ) ?? '';
		// Options also carry application tokens. Only URL-shaped values participate,
		// and only a captured route match below may change them.
		if ( isOption && ! /^(?:https?:\/\/|\/)/i.test( href ) ) return;
		const absolute = /^(?:https?:)?\/\//i.test( href );
		// Same-document fragments, and schemes such as `mailto:` or `tel:`, mean
		// the same thing wherever the document is served.
		if ( ! absolute && ( ! href.trim() || /^\s*(?:#|[a-z][a-z0-9+.-]*:)/i.test( href ) ) ) return;

		let resolved: URL;
		try {
			resolved = new URL( href, documentUrl );
		} catch {
			return;
		}
		// Routes are keyed by the address they were captured at, usually the
		// capture origin. An uncaptured scheme or `www` variant of this site
		// names the same route on that origin.
		const onCaptureOrigin = onSiteOrigin( resolved, documentUrl );
		if ( onCaptureOrigin && ! routes.has( scopedRouteKey( resolved.href, portable?.routeScope ) ) ) resolved = onCaptureOrigin;
		// A platform link can share the origin and even the portable pathname,
		// yet belong to a different site. Preserve its authored destination.
		if ( !routeInScope( resolved.href, portable?.routeScope ) ) {
			// Preserve external authored URLs verbatim (URL#href would add a
			// trailing slash to an origin-only address), while resolving relative
			// links that fall outside an adapter's route scope as before.
			if ( absolute || isOption ) return;
			link.attr( 'href', resolved.href );
			return;
		}
		const route = routes.get( scopedRouteKey( resolved.href, portable?.routeScope ) );
		if ( route ) {
			link.attr( attribute, destination( route, resolved ) );
			return;
		}
		if ( isOption ) return;
		// Discovery folds slash variants. Exact captured addresses above still
		// take precedence for older inventories containing both spellings.
		if (portable?.boundaryRoutes?.has(scopedRouteKey(resolved.href, portable.routeScope))) {
			link.attr(attribute, resolved.href);
			return;
		}
		const slashRoute = comparisonRoutes.get(normalizedUrl(resolved.href));
		if (slashRoute) {
			link.attr(attribute, destination( slashRoute, resolved ));
			return;
		}
		// A query that names one of the target page's own tabs selects a tab on
		// that captured page; it is not a different document.
		if ( resolved.search && resolved.origin !== portable?.staticFileOrigin && portable?.tabKeysByRoute ) {
			const base = new URL( resolved.href );
			base.search = '';
			const baseKey = scopedRouteKey( base.href, portable.routeScope );
			const values = [ ...resolved.searchParams.values() ];
			const baseRoute = routes.get( baseKey );
			if ( baseRoute && values.length === 1 && portable.tabKeysByRoute.get( baseKey )?.has( values[ 0 ] ) ) {
				link.attr( 'href', `${ baseRoute }${ resolved.search }${ resolved.hash }` );
				return;
			}
		}
		// A captured pathname does not prove an uncaptured query rendition.
		if ( resolved.search ) {
			const base = new URL( resolved.href );
			base.search = '';
			if ( [ ...routes.keys() ].some( key => {
				const captured = new URL( key );
				captured.search = '';
				return normalizedUrl( captured.href ) === normalizedUrl( base.href );
			} ) ) {
				link.attr( 'href', resolved.href );
				return;
			}
		}
		if ( absolute || ! portable ) return;
		// Paths the export itself wrote (routes, localized media and resources)
		// already resolve in the copy.
		try {
			const local = new URL( href, `${ PORTABLE_LINK_BASE }${ portable.documentPath }` );
			if ( portable.servedPaths.has( local.pathname ) ) return;
		} catch {
			return;
		}
		// A relative link to something that was not captured would dangle once
		// the document moves, so point it at the source it was written against.
		if ( /^https?:$/.test( resolved.protocol ) ) link.attr( 'href', resolved.href );
	} );
}



/**
 * Builder runtimes write hydration IDs (`yui_3_17_2_1_<load time>_<n>`) that
 * name one page load, not a component. The same footer, form or popup then
 * differs on every route, so nothing downstream can share it. Rename each such
 * ID after its structural position, counted from the nearest ancestor with an
 * authored ID (or the document root), and rename its in-document references
 * with it. An ID that another retained file reads keeps its name. Exact
 * attribute and token rewrites keep unrelated source markup and SVGs intact.
 *
 * @return The rewritten document and the old-to-new ID map, so route evidence
 *         that names these IDs can follow.
 */
export function canonicalizeUnreferencedRuntimeIds(
	html: string,
	isExternallyReferenced: ( id: string ) => boolean = () => false
): { html: string; ids: Map< string, string > } {
	const ids = new Map< string, string >();
	if ( ! YUI_RUNTIME_ID.test( html ) ) return { html, ids };
	const $ = cheerio.load( html );
	const declared = new Map< string, number >();
	$( '[id]' ).each( ( _index, node ) => {
		const id = $( node ).attr( 'id' ) ?? '';
		declared.set( id, ( declared.get( id ) ?? 0 ) + 1 );
	} );
	const taken = new Set( declared.keys() );
	$( '[id]' ).each( ( _index, node ) => {
		const id = $( node ).attr( 'id' ) ?? '';
		if ( ! isYuiRuntimeId( id ) || declared.get( id ) !== 1 || isExternallyReferenced( id ) ) return;
		const segments: string[] = [];
		let element: Element | null = node;
		while ( element ) {
			let position = 0;
			for ( let sibling = element.prev; sibling; sibling = sibling.prev ) {
				if ( isElementNode( sibling ) && sibling.name === element.name ) position++;
			}
			segments.unshift( `${ element.name }:${ position }` );
			const parent: Element | null = element.parent && isElementNode( element.parent ) ? element.parent : null;
			const anchor = parent && ! [ 'html', 'body' ].includes( parent.name ) ? parent.attribs.id ?? '' : '';
			if ( anchor && ! isYuiRuntimeId( anchor ) ) {
				segments.unshift( `#${ anchor }` );
				break;
			}
			element = parent;
		}
		const stable = `data-blocks-engine-capture-shared-${ createHash( 'sha256' ).update( segments.join( '/' ) ).digest( 'hex' ).slice( 0, 16 ) }`;
		if ( taken.has( stable ) ) return;
		taken.add( stable );
		ids.set( id, stable );
	} );
	return { html: renameIdTokens( html, ids ), ids };
}

/** Rename whole ID tokens only: `yui_…_35` must not touch `yui_…_351`. */
function renameIdTokens( text: string, ids: ReadonlyMap< string, string > ): string {
	if ( ! ids.size ) return text;
	const pattern = new RegExp( `${ RUNTIME_ID_TOKEN.source }`, 'g' );
	return text.replace( pattern, ( token ) => ids.get( token ) ?? token );
}

/** A fixed phone document has no evidence supporting a tablet-width fallback. */
function isLocalImageSrc( url: string ): boolean {
	return Boolean( url ) && ! url.startsWith( 'data:' ) && ! /^(?:https?:)?\/\//i.test( url );
}

// The image the copy should show when `src` itself is a srcset list. Prefer a
// candidate that was already localized, and the 1x file when several densities
// were, so the fallback matches the image a 1x display loaded.
function bestBoundImageSrc( value: string ): string | undefined {
	if ( ! isSrcsetShaped( value ) ) return undefined;
	const local = srcsetCandidates( value ).filter( ( candidate ) => isLocalImageSrc( candidate.url ) );
	if ( local.length === 0 ) return undefined;
	const densities = local.filter( ( candidate ) => candidate.density );
	const pool = densities.length > 0 ? densities : local;
	return [ ...pool ].sort( ( left, right ) =>
		densities.length > 0
			? Math.abs( left.size - 1 ) - Math.abs( right.size - 1 ) || left.size - right.size
			: right.size - left.size
	)[ 0 ]?.url;
}

function bindSrcsetShapedImageSrc( html: string ): string {
	return html.replace( /<img\b[^>]*>/gi, ( tag ) => {
		const match = /\ssrc\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag );
		if ( ! match ) return tag;
		const bound = bestBoundImageSrc( match[ 2 ] );
		if ( ! bound ) return tag;
		return tag.replace( match[ 0 ], ` src=${ match[ 1 ] }${ bound }${ match[ 1 ] }` );
	} );
}

const PORTABLE_IMAGE_TYPES: Record< string, string > = {
	avif: 'image/avif', webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
};

// A `<source type>` names the format of its srcset files. Platforms label a
// source by its URL spelling while serving another format, and localization
// keeps the files actually served. Once every candidate is a portable file,
// declare the type those files are, or none when they differ.
function truthfulSourceTypes( html: string ): string {
	return html.replace( /<source\b[^>]*>/gi, ( tag ) => {
		const type = /\stype\s*=\s*(?:(["'])[\s\S]*?\1|[^\s>]+)/i.exec( tag );
		const srcset = /\ssrcset\s*=\s*(["'])([\s\S]*?)\1/i.exec( tag );
		if ( ! type || ! srcset ) return tag;
		const candidates = srcsetCandidates( srcset[ 2 ].replace( /&amp;/g, '&' ) );
		const types = new Set< string >();
		for ( const { url } of candidates ) {
			const mime = /^\/(?!\/)/.test( url ) ? PORTABLE_IMAGE_TYPES[ /\.(\w+)(?:[?#]|$)/.exec( url )?.[ 1 ].toLowerCase() ?? '' ] : undefined;
			if ( ! mime ) return tag;
			types.add( mime );
		}
		if ( types.size === 0 ) return tag;
		return tag.replace( type[ 0 ], types.size === 1 ? ` type="${ [ ...types ][ 0 ] }"` : '' );
	} );
}

// Candidates the source named by distinct URLs keep distinct URLs after they
// localize to one shared file, so the browser's cached-candidate preference
// cannot select a descriptor the source did not (see distinguishSharedSrcsetCandidates).
export function distinguishSharedSrcsets( html: string ): string {
	return html.replace( /(\s(?:data-)?srcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, ( attribute, prefix: string, double?: string, single?: string ) => {
		const value = double ?? single ?? '';
		const distinct = distinguishSharedSrcsetCandidates( value );
		if ( distinct === value ) return attribute;
		const quote = double === undefined ? "'" : '"';
		return `${ prefix }${ quote }${ distinct }${ quote }`;
	} );
}

// Rendered-source evidence localizes with the image's own references. Keep it
// only where it names a local file the same <picture> still references (its
// <img> src/srcset or a <source> srcset), so a consumer never reads a source
// URL, a blanked dangling reference or a file no candidate names.
export function bindPictureCurrentSources( html: string, isLocalAsset: ( path: string ) => boolean ): string {
	if ( ! html.includes( CURRENT_SOURCE_ATTRIBUTE ) ) return html;
	const attribute = new RegExp( `\\s${ CURRENT_SOURCE_ATTRIBUTE }\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i' );
	return html.replace( /<picture\b[^>]*>[\s\S]*?<\/picture\s*>/gi, ( picture ) => {
		if ( ! picture.includes( CURRENT_SOURCE_ATTRIBUTE ) ) return picture;
		const candidates = new Set< string >();
		for ( const [ tag ] of picture.matchAll( /<(?:img|source)\b[^>]*>/gi ) ) {
			const srcset = /\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec( tag );
			if ( srcset ) for ( const { url } of srcsetCandidates( ( srcset[ 1 ] ?? srcset[ 2 ] ).replace( /&amp;/g, '&' ) ) ) candidates.add( url );
			const src = /^<img\b/i.test( tag ) ? /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec( tag ) : null;
			if ( src ) candidates.add( ( src[ 1 ] ?? src[ 2 ] ).replace( /&amp;/g, '&' ).trim() );
		}
		return picture.replace( /<img\b[^>]*>/gi, ( tag ) => {
			const match = attribute.exec( tag );
			if ( ! match ) return tag;
			const value = ( match[ 1 ] ?? match[ 2 ] ).replace( /&amp;/g, '&' ).trim();
			return /^\/(?!\/)/.test( value ) && candidates.has( value ) && isLocalAsset( value ) ? tag : tag.replace( match[ 0 ], '' );
		} );
	} );
}

type QueuedOutsizes = ( url: string, standIn: string ) => boolean;

// A captured interaction state carries the HTML of a revealed panel. That HTML
// is serialized from the live DOM, so an image can name the exact CDN rendition
// the runtime chose for the viewport at the moment of capture. That rendition
// may never have been downloaded, but another rendition of the same image was.
// Point such a reference at the portable file for its media family, unless the
// media queue holds its own, larger file.
function localizeFamilyMediaUrls(
	text: string,
	portableUrlByFamily: Map< string, string >,
	queuedOutsizes: QueuedOutsizes
): string {
	if ( portableUrlByFamily.size === 0 || ! /\/\//.test( text ) ) return text;
	// Serialized markup keeps an author's protocol-relative `//host/path` as
	// written; it names the same media as its https spelling.
	return text.replace( /(?:https?:\/\/|(?<=^|[\s"'=(,])\/\/)[^\s"'<>)\\]+/gi, ( match ) => {
		try {
			const url = new URL( match.replace( /&amp;/g, '&' ), 'https://protocol-relative.invalid/' ).href;
			const portable = portableUrlByFamily.get( mediaFamily( url ) );
			return portable && ! queuedOutsizes( url, portable ) ? portable : match;
		} catch {
			return match;
		}
	} );
}

// A `data-*` attribute that holds one image URL (a runtime's record of the
// image it should load), or a link to the image file, keeps the source CDN
// address after the image itself is localized. Point it at the local file for
// the same picture.
function localizeDataAttributeMedia( html: string, portableUrlByFamily: Map< string, string >, queuedOutsizes: QueuedOutsizes ): string {
	if ( portableUrlByFamily.size === 0 ) return html;
	return html.replace(
		/(\s(?:data-[\w-]+|href)\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi,
		( match, prefix: string, quote: string, value: string ) => {
			const local = localizeFamilyMediaUrls( value, portableUrlByFamily, queuedOutsizes );
			return local === value ? match : `${ prefix }${ quote }${ local }${ quote }`;
		}
	);
}

/** The interaction-report fields that hold markup: `html`, `activeHtml`, `emptyHtml`, and the like. */
const isMarkupField = ( key: string ): boolean => key === 'html' || key.endsWith( 'Html' );

/** Rewrite the strings of a report, or only those in fields `accepts` names, keeping each `htmlBytes` true. */
function localizeStringsInPlace( value: unknown, localize: ( text: string ) => string, accepts: ( key: string ) => boolean = () => true ): void {
	if ( Array.isArray( value ) ) {
		value.forEach( ( item, index ) => {
			if ( typeof item !== 'string' ) localizeStringsInPlace( item, localize, accepts );
			else if ( accepts( '' ) ) value[ index ] = localize( item );
		} );
		return;
	}
	if ( value === null || typeof value !== 'object' ) return;
	const record = value as Record< string, unknown >;
	const htmlBytesBefore =
		typeof record.html === 'string' ? Buffer.byteLength( record.html ) : undefined;
	for ( const [ key, item ] of Object.entries( record ) ) {
		if ( typeof item !== 'string' ) localizeStringsInPlace( item, localize, accepts );
		else if ( accepts( key ) ) record[ key ] = localize( item );
	}
	// A region records the byte length of its html, and consumers reject a
	// region whose length no longer matches. Keep a matching length matching.
	if ( typeof record.html === 'string' && typeof record.htmlBytes === 'number' && record.htmlBytes === htmlBytesBefore )
		record.htmlBytes = Buffer.byteLength( record.html );
}

/**
 * Same-page links in an exported route whose target is missing or ambiguous.
 *
 * The copy has no runtime left to resolve a fragment by scrolling, so a link
 * without exactly one target is a defect. Reported per route rather than
 * thrown, so one broken anchor does not discard an otherwise good capture.
 *
 * Two sources feed this, checked in order so an adapter's own verdict always
 * wins over the generic re-check of the same anchor:
 *
 *  1. `a[data-blocks-engine-capture-anchor-fragment]` — anchors a platform's `prepare()` hook
 *     already resolved against its own click runtime (see `adapters/wix/capture.ts` —
 *     same-page anchors), carrying an optional `data-blocks-engine-capture-anchor-unresolved`
 *     reason straight from that runtime. A marked link naming ANOTHER captured
 *     route resolves against that route's document, so this document's target
 *     count says nothing about it and `checkSelfConsistency` verifies the pair
 *     once every route is written.
 *  2. Every other `a[href="#fragment"]` (or `.../path#fragment` resolving to
 *     THIS document) — ordinary authored same-page links that never went
 *     through adapter resolution at all. A page whose deferred content never
 *     rendered before the snapshot leaves exactly this behind: a nav link to
 *     `#releases` with no `id="releases"` anywhere in the captured document.
 *     Checking every route (not a sample) costs nothing — it is pure
 *     `cheerio`, no browser — so this class of truncation surfaces as a
 *     diagnostic instead of a clean receipt.
 */
function unresolvedCapturedAnchors(
	html: string,
	sourceUrl: string,
	documentPath?: string
): Array< { sourceUrl: string; fragment: string; targetCount: number; reason: string } > {
	const $ = cheerio.load( html );
	const diagnostics = new Map< string, { targetCount: number; reason: string } >();
	let documentUrl: URL | undefined;
	try {
		documentUrl = new URL( sourceUrl );
	} catch {
		documentUrl = undefined;
	}
	const record = ( fragment: string, runtimeReason?: string ) => {
		if ( ! fragment || diagnostics.has( fragment ) ) return;
		const targetCount = $( '[id],a[name]' ).filter(
			( _targetIndex, target ) =>
				$( target ).attr( 'id' ) === fragment || $( target ).attr( 'name' ) === fragment
		).length;
		if ( targetCount !== 1 || runtimeReason ) {
			diagnostics.set( fragment, {
				targetCount,
				reason:
					runtimeReason ??
					( targetCount === 0
						? 'captured fragment target is missing'
						: 'captured fragment target is ambiguous' ),
			} );
		}
	};

	$( 'a[data-blocks-engine-capture-anchor-fragment][href]' ).each( ( _index, element ) => {
		const link = $( element );
		const href = link.attr( 'href' );
		if ( ! href ) return;
		let resolved: URL;
		try {
			resolved = new URL( href, sourceUrl );
		} catch {
			return;
		}
		// Same-document only. `documentPath` is this route's own portable
		// spelling, which the rewrite gives same-page anchors — the entrypoint's
		// resolved anchors read `/index.html#fragment`.
		if (
			documentUrl &&
			( resolved.origin !== documentUrl.origin ||
				( resolved.pathname !== documentUrl.pathname &&
					resolved.pathname !== documentPath ) )
		)
			return;
		let fragment: string;
		try {
			fragment = decodeURIComponent( resolved.hash.slice( 1 ) );
		} catch {
			return;
		}
		record( fragment, link.attr( 'data-blocks-engine-capture-anchor-unresolved' ) );
	} );

	$( 'a[href]' ).each( ( _index, element ) => {
		const link = $( element );
		if ( link.attr( 'data-blocks-engine-capture-anchor-fragment' ) !== undefined ) return; // handled above
		const href = ( link.attr( 'href' ) ?? '' ).trim();
		if ( ! href || href === '#' || ! documentUrl ) return;
		let resolved: URL;
		try {
			resolved = new URL( href, sourceUrl );
		} catch {
			return;
		}
		if ( ! resolved.hash ) return;
		// Same-document only: a fragment link to a DIFFERENT page resolves against
		// that page's own document, not this one — `checkSelfConsistency` covers
		// that cross-route case once every route has been written.
		if ( resolved.origin !== documentUrl.origin || resolved.pathname !== documentUrl.pathname ) return;
		let fragment: string;
		try {
			fragment = decodeURIComponent( resolved.hash.slice( 1 ) );
		} catch {
			return;
		}
		record( fragment );
	} );

	return [ ...diagnostics ].map( ( [ fragment, diagnostic ] ) => ( {
		sourceUrl,
		fragment,
		...diagnostic,
	} ) );
}

/**
 * Same-origin page links in captured HTML whose target was never captured.
 *
 * Checked against the pre-rewrite document so hrefs still resolve on the
 * source origin. The bounded inspection recorded by capture can establish
 * absence or an external redirect, the route budget names the routes it left
 * out on purpose, and action URLs are never pages; all other missing pages
 * remain blocking.
 */
function uncapturedRouteAnchors(
	html: string,
	sourceUrl: string,
	capturedRoutes: Set< string >,
	absentRoutes: Set< string >,
	omittedRoutes: Map< string, string >,
	resourceInputs: Set< string >,
	routeScope?: SiteRouteScope,
	boundaryRoutes: Set<string> = new Set()
): Array< { sourceUrl: string; url: string; reason: string } > {
	const capturedIdentities = new Set([...capturedRoutes].filter(url => !boundaryRoutes.has(url)).map(normalizedUrl));
	return sameOriginPageAnchors( html, sourceUrl )
		.filter( url => routeInScope( url, routeScope ) )
		.map( url => ( { url, key: scopedRouteKey( url, routeScope ) } ) )
		.filter( ( { key } ) => ! capturedRoutes.has( key ) && ! capturedIdentities.has( normalizedUrl( key ) ) )
		// Resource-owned links (localized, downloaded as media, or classified as
		// non-document URLs) already have localization or explicit acquisition
		// diagnostics. Avoid duplicating those as missing HTML, without changing
		// the independent required frontier or its frozen outcome obligations.
		.filter( ( { key } ) => ! resourceInputs.has( key ) )
		.map( ( { url, key } ) => ( {
		sourceUrl,
		url,
		reason: absentRoutes.has( key ) ? 'target route is absent at source' : omittedRoutes.get( key ) ?? ( stateChangingAction( url ) ? ACTION_URL_REASON : UNCAPTURED_ROUTE_REASON ),
	} ) );
}

export interface RenderedRoutes { unresolvedAnchors: RouteLinks['unresolvedAnchors']; diagnostics: RouteDiagnostic[]; responsiveIdentities: { ids: Map<string, string | string[]>; namedAliases: boolean; svgIds: Set<string> } }
export function renderRoutePages( { retainedEntries, capturedEntries, respell, websiteDir, resourceReplacements, portableUrlByFamily, queuedOutsizes, mixedSrcsetReferences, portableMediaReplacements, replaceResources, replaceMedia, mediaMetadataPathsBySource, portablePathsBySource, routePathOf, capturedRouteKeys, absentRouteKeys, omittedRouteKeys, resourceInputKeys, routeScope, boundaryRoutes, verifiedRouteObservations, sourceRouteLinks, portableServedPaths, staticFileOrigin }: {
 retainedEntries: CaptureEntry[];
 /** Every collected route, including aliases that ship no page but do ship interaction evidence. */
 capturedEntries: CaptureEntry[]; respell: RespellCapturedUrls; websiteDir: string; resourceReplacements: Map<string, string>; portableUrlByFamily: Map<string, string>; queuedOutsizes: QueuedOutsizes; mixedSrcsetReferences: MediaCandidates['mixedSrcsetReferences']; portableMediaReplacements: Map<string, string>;
 replaceResources: ReturnType<typeof preparePortableReplacements>; replaceMedia: ReturnType<typeof preparePortableReplacements>; mediaMetadataPathsBySource: Map<string, string>; portablePathsBySource: Map<string, string>; routePathOf: (url: string) => string;
 capturedRouteKeys: Set<string>; absentRouteKeys: Set<string>; omittedRouteKeys: Map<string, string>; resourceInputKeys: Set<string>; routeScope?: SiteRouteScope; boundaryRoutes: Set<string>; verifiedRouteObservations: RouteLinks['verifiedRouteObservations']; sourceRouteLinks: Map<string, string>; portableServedPaths: Set<string>; staticFileOrigin?: string;
} ): RenderedRoutes {
 const unresolvedAnchors: RouteLinks['unresolvedAnchors'] = [], diagnostics: RouteDiagnostic[] = [];
	const responsiveIdentities = { ids: new Map<string, string | string[]>(), namedAliases: false, svgIds: new Set<string>() };
	// An image captured as a page resource, not as a media stub, still names one
	// picture at several sizes. Let the largest captured size stand for the
	// picture wherever only the picture, not a size, is named.
	const largestResourceByFamily = new Map< string, { portable: string; dimension: number } >();
	for ( const [ resourceUrl, portable ] of resourceReplacements ) {
		if ( ! /^https?:\/\//i.test( resourceUrl ) || ! /\.(?:avif|gif|jpe?g|png|webp)$/i.test( portable ) )
			continue;
		try {
			const family = mediaFamily( resourceUrl );
			if ( family === resourceUrl ) continue;
			const dimension = mediaDimension( resourceUrl );
			if ( dimension > ( largestResourceByFamily.get( family )?.dimension ?? -1 ) )
				largestResourceByFamily.set( family, { portable, dimension } );
		} catch {
			// Not a media URL.
		}
	}
	for ( const [ family, { portable } ] of largestResourceByFamily ) {
		if ( ! portableUrlByFamily.has( family ) ) portableUrlByFamily.set( family, portable );
	}
	// Interaction states are written to interaction-states.json and replayed into
	// the portable pages, so clean their embedded HTML before replay wiring encodes
	// it in JSON attributes/scripts. Keep runtime contract attributes intact.
	const intrinsicWidths = new Map< string, number | undefined >();
	const truthfulMixedSrcsets = ( html: string ): string => html.replace(
		/(\s(?:data-)?srcset\s*=\s*)(["'])([\s\S]*?)\2/gi,
		( attribute, prefix: string, quote: string, value: string ) => {
			const candidates = srcsetCandidates( value.replace( /&amp;/g, '&' ) );
			if ( ! candidates.some( candidate => mixedSrcsetReferences.has( candidate.url ) ) ||
				candidates.some( candidate => candidate.density || candidate.size <= 1 ) ) return attribute;
			const intrinsicWidth = ( local: string ): number | undefined => {
				if ( ! intrinsicWidths.has( local ) ) {
					try {
						intrinsicWidths.set( local, imageSize( readFileSync( join( websiteDir, local ) ) ).width );
					} catch {
						// Unsupported image formats retain their captured width evidence.
						intrinsicWidths.set( local, undefined );
					}
				}
				return intrinsicWidths.get( local );
			};
			const kept = candidates.flatMap( candidate => {
				const selected = mixedSrcsetReferences.get( candidate.url );
				if ( selected && ! selected.has( candidate.url ) ) return [];
				const local = portableMediaReplacements.get( candidate.url );
				return [ { candidate, selected, local, identity: local ?? candidate.url } ];
			} );
			// A file narrower than every descriptor naming it is a server's cap (it
			// will not upscale past the original). The source browser still selected
			// by those descriptors, and an intrinsically sized image rendered at
			// file width x viewport / descriptor, so they stay as written, one
			// distinct URL each (#2640). Any other shared file is listed once at
			// its intrinsic width.
			const cappedIdentities = new Set< string >();
			for ( const identity of new Set( kept.map( row => row.identity ) ) ) {
				const rows = kept.filter( row => row.identity === identity );
				const width = rows[ 0 ].local?.startsWith( '/media/' ) ? intrinsicWidth( rows[ 0 ].local ) : undefined;
				if ( rows.length > 1 && width && rows.every( row => row.selected && row.candidate.size > width + 0.5 ) ) cappedIdentities.add( identity );
			}
			const seen = new Set< string >();
			const retained = kept.flatMap( ( { candidate, selected, local, identity } ) => {
				const capped = cappedIdentities.has( identity );
				if ( seen.has( identity ) && ! capped ) return [];
				seen.add( identity );
				let descriptor = `${ candidate.size }${ candidate.density ? 'x' : 'w' }`;
				if ( selected && local?.startsWith( '/media/' ) && ! candidate.density && ! capped ) {
					const width = intrinsicWidth( local );
					if ( width && Math.abs( width - parseFloat( descriptor ) ) > 0.5 ) descriptor = `${ width }w`;
				}
				return [ `${ candidate.url }${ descriptor ? ` ${ descriptor }` : '' }` ];
			} );
			return `${ prefix }${ quote }${ retained.join( ', ' ).replace( /&/g, '&amp;' ) }${ quote }`;
		}
	);
	const localizeInteractionMedia = ( text: string, documentUrl: string ): string =>
		localizeFamilyMediaUrls(
			withoutCaptureBookkeeping( replaceResources( replaceMedia( respell( text, documentUrl ), documentUrl ), documentUrl ) ),
			portableUrlByFamily,
			queuedOutsizes
		);
	for ( const entry of retainedEntries ) {
		if ( entry.interactions ) localizeStringsInPlace( entry.interactions, text => localizeInteractionMedia( text, entry.url ) );
	}
	// Give every selectable-set tab trigger its source key, so a consumer can
	// match `?tab=<key>` links and select the tab without knowing the platform.
	const tabKeysByRoute = new Map< string, Set< string > >();
	for ( const entry of retainedEntries ) {
		for ( const state of entry.interactions?.states ?? [] ) {
			if ( state.kind !== 'selectable-set' ) continue;
			const key = tabKeyOfTrigger( state.trigger );
			if ( ! key ) continue;
			( state.trigger as { tabKey?: string } ).tabKey = key;
			const routeKey = scopedRouteKey( entry.url, routeScope );
			tabKeysByRoute.set( routeKey, ( tabKeysByRoute.get( routeKey ) ?? new Set() ).add( key ) );
		}
	}
	const localizeMetadataImages = prepareMetadataImageLocalizer( new Map( [ ...mediaMetadataPathsBySource, ...portablePathsBySource ] ) );
	const isLocalAsset = ( path: string ): boolean => {
		try {
			const file = join( websiteDir, decodeURIComponent( new URL( path, 'https://portable.invalid/' ).pathname ) );
			return pathWithin( websiteDir, file ) && statSync( file ).isFile();
		} catch {
			return false;
		}
	};
	const linkContext = ( url: string ): PortableLinkContext => (
		{ documentPath: `/${ routePathOf( url ) }`, servedPaths: portableServedPaths, routeScope, tabKeysByRoute, boundaryRoutes, staticFileOrigin }
	);
	const suppliedChromeRoutes = new Set( retainedEntries.flatMap( entry => entry.source === 'supplied_file'
		? ( entry.interactions?.states ?? [] ).flatMap( state => state.reusedFrom ? [ entry.url, state.reusedFrom ] : [] ) : [] ) );
	for ( const entry of retainedEntries ) {
		const { url, htmlPath } = entry;
		const routePath = routePathOf( url );
		const destination = join( websiteDir, routePath );
		if ( ! pathWithin( websiteDir, destination ) ) {
			// Allocation guarantees confinement; fail closed if that contract regresses.
			throw new IntegrityError( `Captured route escapes the website directory: ${ url }` );
		}
		mkdirSync( dirname( destination ), { recursive: true } );
		const originalHtml = readFileSync( htmlPath, 'utf8' );
		unresolvedAnchors.push( ...uncapturedRouteAnchors( originalHtml, url, capturedRouteKeys, absentRouteKeys, omittedRouteKeys, resourceInputKeys, routeScope, boundaryRoutes ) );
		// Rewrite route links once, after wiring dialogs below. A portable path
		// can also name a source route that was allocated a different filename.
		const identityHtml = distinguishSharedSrcsets( bindPictureCurrentSources( localizeMetadataImages( originalHtml, url, content => truthfulSourceTypes( bindSrcsetShapedImageSrc(
			rewriteAroundText( content, markup => localizeDataAttributeMedia(
				replaceResources(
					rewriteMediaUrls(
						truthfulMixedSrcsets( markup ),
						portableMediaReplacements
					),
					url
				),
				portableUrlByFamily,
				queuedOutsizes
			) )
		) ) ), isLocalAsset ) );
		const components = entry.interactions ? routeComponents( entry.interactions ) : [];
		const normalizedHtml = routePhoneDocumentFragments(
			rewriteCapturedRouteLinks(
				wireCapturedRouteNavigation(
					wireCapturedDialogs(
						withoutCaptureBookkeeping( identityHtml ),
						componentReplayStates( components ),
						entry.interactions?.initialDialogs ?? [],
						entry.interactions?.uploads,
						addressReconciledDisclosures( components, entry.reconciledDisclosureAddresses )
					),
					verifiedRouteObservations,
					url
				),
				url,
				sourceRouteLinks,
				linkContext( url )
			),
			`/${ routePath }`, responsiveIdentities,
			reason => diagnostics.push( { code: 'stylesheet_unparseable', url, reason, unit: 'stylesheet', severity: 'warning', path: `website/${ routePath }` } )
		);
		unresolvedAnchors.push(
			...unresolvedCapturedAnchors( normalizedHtml, url, `/${ routePath }` )
		);
		// Apply the same panel identities on the donor and supplied pages before
		// ordinary part sharing. Fully browser-captured exports never enter here.
		const uniqueHtml = suppliedChromeRoutes.has( url ) ? uniqueSuppliedPanelIds( normalizedHtml, responsiveIdentities.ids ) : normalizedHtml;
		writeFileSync( destination, namespaceExportBoxTreeIds( wireNativeControlState( wireNativeViewTimelines( withViewportEntrances( uniqueHtml ) ) ) ) );
		entry.identityHtmlPath = `${ htmlPath }.identity`;
		writeFileSync( entry.identityHtmlPath, identityHtml );
	}
	// Only after the pages are wired: replay markup taken from these reports is
	// rewritten with its page, and a portable path can also name a source route.
	for ( const { interactions, url } of capturedEntries ) {
		if ( interactions ) localizeStringsInPlace( interactions, html => rewriteFragmentRouteLinks( html, url, sourceRouteLinks, linkContext( url ) ), isMarkupField );
	}
	return { unresolvedAnchors, diagnostics, responsiveIdentities };
}

export function projectPortableWebsite( { websiteDir, stageDir, sourceUrl, responsiveIdentities, responsiveBodyClassProjections, collapsedBodyClassProjections, sourceHashesByPortablePath, retainedEntries, routePathOf, interactionPages, scrollStatesPages, structuredContent, routes, portableRedirects, productMediaPaths, catalogImagesOmitted, retainedSourceUrls }: {
 websiteDir: string; stageDir: string; sourceUrl: string; responsiveIdentities: RenderedRoutes['responsiveIdentities']; responsiveBodyClassProjections: CapturedRoutes['responsiveBodyClassProjections']; collapsedBodyClassProjections: CapturedRoutes['collapsedBodyClassProjections']; sourceHashesByPortablePath: Map<string, string>;
 retainedEntries: CaptureEntry[]; routePathOf: (url: string) => string; interactionPages: CapturedRoutes['interactionPages']; scrollStatesPages: CapturedRoutes['scrollStatesPages']; structuredContent?: { source: StructuredContentSource; entries: StructuredContentEntry[]; categories?: CatalogCategory[]; brands?: CatalogBrand[] }; routes: RouteLinks['routes']; portableRedirects: Array<{ from: string; to: string }>; productMediaPaths?: Map<string, string>; catalogImagesOmitted?: ReadonlySet<string>;
 /** Failed image downloads whose source URL stays in the pages. */
 retainedSourceUrls?: ReadonlySet<string>;
} ): { inventory: WebsiteInventory; diagnostics: RouteDiagnostic[] } {
 const diagnostics: RouteDiagnostic[] = [];
	const inventory = new WebsiteInventory( websiteDir );
	selfContainWebsite( websiteDir, inventory, retainedSourceUrls );
	// Author identity selectors can live in linked/imported stylesheets, not
	// only inline <style>. Project the localized copies with the same primitive.
	if ( responsiveIdentities.ids.size || responsiveIdentities.namedAliases || responsiveIdentities.svgIds.size || responsiveBodyClassProjections.size || collapsedBodyClassProjections.size ) {
		for ( const file of inventory.traversalFiles ) {
			if ( file.isSymlink || ! file.path.endsWith( '.css' ) ) continue;
			const path = join( websiteDir, file.path );
			const original = readFileSync( path, 'utf8' );
			const projected = projectStylesheet(
				() => {
					let css = projectResponsiveIdentityCss( projectResponsiveSvgCss( original, responsiveIdentities.svgIds ), responsiveIdentities.ids, responsiveIdentities.namedAliases );
					for ( const { moved, documentClasses } of responsiveBodyClassProjections.values() ) css = projectResponsiveBodyClassCss( css, moved, true, documentClasses );
					for ( const { moved, aliases, width } of collapsedBodyClassProjections.values() ) css = projectCollapsedBodyClassCss( css, moved, aliases, width );
					return css;
				},
				reason => diagnostics.push( { code: 'stylesheet_unparseable', url: sourceUrl, reason, unit: 'stylesheet', severity: 'warning', path: relative( stageDir, path ).replace( /\\/g, '/' ) } )
			);
			if ( projected !== undefined && original !== projected ) {
				writeFileSync( path, projected );
				inventory.add( file.path );
			}
		}
	}
	projectPortableResourceIntegrity( websiteDir, sourceHashesByPortablePath, inventory );
	const portableTexts = inventory.textReferences();
	const externallyReferenced = portableTexts && indexRuntimeIdReferences( portableTexts );
	if ( portableTexts && externallyReferenced ) for ( const entry of retainedEntries ) {
		const path = join( websiteDir, routePathOf( entry.url ) );
		const html = readFileSync( path, 'utf8' );
		const stable = canonicalizeUnreferencedRuntimeIds( html, id => externallyReferenced( id, path ) );
		if ( ! stable.ids.size ) continue;
		writeFileSync( path, stable.html );
		inventory.add( routePathOf( entry.url ) );
		// Interaction evidence names the same elements; keep it in step.
		const interactions = interactionPages.indexOf( entry.interactions! );
		if ( interactions >= 0 ) interactionPages[ interactions ] = JSON.parse( renameIdTokens( JSON.stringify( interactionPages[ interactions ] ), stable.ids ) );
		const scroll = scrollStatesPages.indexOf( entry.scrollStates! );
		if ( scroll >= 0 ) scrollStatesPages[ scroll ] = JSON.parse( renameIdTokens( JSON.stringify( scrollStatesPages[ scroll ] ), stable.ids ) );
	}
	if ( structuredContent?.entries.length ) {
		const { source, entries, categories, brands } = structuredContent;
		const entrypoint = join( websiteDir, 'index.html' );
		const content = structuredContentIndex( entries, routes, source, sourceUrl, productMediaPaths, (url, reason) => diagnostics.push({ code: 'product_image_omitted', url, reason, unit: 'asset', severity: 'warning' }), categories, brands, existsSync( entrypoint ) ? readFileSync( entrypoint, 'utf8' ) : '', catalogImagesOmitted );
		for ( const term of content.terms ) {
			if ( routes.some( route => route.url === term.sourceUrl ) ) continue;
			const page = cheerio.load( '<!doctype html><html><head><meta charset="utf-8"><title></title></head><body><main><h1></h1><ul></ul></main></body></html>' );
			page( 'title, h1' ).text( term.name );
			for ( const post of content.posts.filter( post => post.terms.includes( term.name ) ) ) {
				const item = page( '<li><a></a></li>' );
				item.find( 'a' ).attr( 'href', post.path ).text( post.title );
				page( 'ul' ).append( item );
			}
			const file = join( websiteDir, term.path );
			if ( existsSync( file ) ) continue; // Never replace a captured resource.
			mkdirSync( dirname( file ), { recursive: true } );
			writeFileSync( file, page.html() );
			inventory.add( relative( websiteDir, file ).replace( /\\/g, '/' ) );
			routes.push( { url: term.sourceUrl, path: `website${ term.path }` } );
		}
		writeFileSync( join( websiteDir, 'content-index.json' ), JSON.stringify( content, null, 2 ) );
		inventory.add( 'content-index.json' );
		for ( const redirect of content.redirects ) {
			const from = new URL( redirect.from ).pathname;
			if ( from !== redirect.to && ! portableRedirects.some( rule => rule.from === from ) ) portableRedirects.push( { from, to: redirect.to } );
		}
	}
	const redirectsFile = portableRedirectsFile( portableRedirects );
	if ( redirectsFile ) {
		writeFileSync( join( websiteDir, '_redirects' ), redirectsFile );
		inventory.add( '_redirects' );
	}
	return { inventory, diagnostics };
}
