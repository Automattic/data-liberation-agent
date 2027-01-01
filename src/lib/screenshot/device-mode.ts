/**
 * Device mode: capture decides per route whether the phone profile needs its
 * own document. The entrypoint gates the site: per-device adapter documents,
 * different server HTML or a failed probe keep every route `dual`.
 *
 * Under a `reflow-only` site, each route first gets paired document-only
 * requests with replayable navigation headers. Matching server HTML can inherit
 * a rendered pass from this capture only when one covering route contains every
 * external script src and its normalized inline scripts/event handlers match.
 * The manifest records the server comparison and covering URL; inherited
 * decisions never seed another proof. Otherwise both identities load in
 * separate comparison contexts with images, media, fonts and sub-frame
 * documents blocked. Failed or dual checks retry once in fresh contexts before
 * keeping the route dual.
 *
 * Never compare this blocked-resource DOM with capture's fully loaded desktop:
 * resource load handlers can change structure. The `device-check` profile phase
 * owns this work; per-route `checkTimings` and `[timing] device-check` logs
 * expose navigate, settle, equivalence and recheck milliseconds.
 *
 * Server HTML, body element structure and body classes are compared (`<head>`
 * path differences are recorded as `structure.headDifferingPaths`, never a
 * reason for `dual`); export-equivalent path-only differences avoid the delayed
 * recheck, while other differences settle and are read again.
 *
 * A dual route with identical server HTML probes the phone identity just above
 * each stylesheet width boundary (`max-width:N`, or `min-width:N` as N − 1):
 * the first boundary above which it stops rendering the phone document is the
 * export's switch width. If that rendering is not the desktop document either,
 * the source has a middle layout (`middleLayout`). The range ends at the first
 * later boundary above which the phone identity stops rendering that middle
 * rendering (compared by structure, body classes and the class tokens below
 * `<body>`, since width-selected frames can share one tag tree; a token only
 * one identity renders at its capture width never decides a match; an exact
 * desktop-identity match is not required, since a runtime can render the
 * desktop frame with its own injected styles). Probe classification ignores
 * empty `<body>` children, which are runtime mount points.
 *
 * Capture then samples one viewport inside the range as the `middle` profile
 * and export assembles the documents as ordered width ranges
 * (`data-blocks-engine-capture-middle-document` between the mobile and desktop
 * wrappers, each selected at the source's own boundaries; see
 * `docs/document-selection.md`). An unbounded range keeps two documents and is
 * reported as `responsive_layout_uncaptured`.
 *
 * A route that differs is captured in both profiles; every other route at
 * desktop only, because the desktop fluid sweep already spans phone widths.
 *
 * On a dual route with an observed switch, the phone document's fluid sweep
 * samples only widths up to `switchWidth` and a bounded middle document's only
 * its range, edges included (`servedWidthRange` → `widthRange`); the desktop
 * document keeps the full ladder because an export collapse ships it at every
 * width. One phone-width probe of the entrypoint keeps controls that only
 * appear on phones. The receipt's `deviceMode` records the site decision, the
 * dual routes and their reasons.
 *
 * Every verdict above (site gate, route mode, retry, switch boundary, middle
 * range, fluid sweep band) is a row of `RESPONSIVE_DECISION_TABLE`
 * (`../responsive-strategy/decisions.ts`); this module gathers the facts and
 * acts on the verdicts.
 */
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { Page } from 'playwright';
import { load } from 'cheerio';
import { createHash } from 'node:crypto';
import { documentsDiffer } from '../responsive-assembly.js';
import { CONSENT_OVERLAY_DIALOG_SELECTOR, CONSENT_VENDOR_RE, isConsentOverlayRoot, type ConsentOverlayElement } from '../consent-overlay.js';
import { orElse } from '../failure-class.js';
import { decideResponsiveStrategy } from '../responsive-strategy/decisions.js';

/**
 * Whether a capture renders the phone profile as its own document.
 *
 * - `dual`: desktop and phone profiles are captured per route and assembled at
 *   export (the long-standing behavior).
 * - `reflow-only`: only the desktop profile is captured. The source serves the
 *   phone the same HTML and builds the same DOM at phone width, so its copied
 *   CSS already produces the phone layout.
 *
 * `auto` decides once per capture, on the entrypoint, before any route is
 * captured (see `decideDeviceMode`).
 */
export type DeviceMode = 'dual' | 'reflow-only';
export type DeviceModeRequest = 'auto' | DeviceMode;
export const DEVICE_MODE_REQUESTS: readonly DeviceModeRequest[] = [ 'auto', 'dual', 'reflow-only' ];

/** Per-request noise removed before comparing the two server documents. Everything else must match byte for byte. */
export const SERVER_HTML_IGNORED = [
	'nonce attribute values',
	'values of attributes, meta tags, hidden inputs and JSON keys named like csrf, xsrf, nonce or authenticity token, or ending in token',
	'ISO-8601 date-time stamps',
	'Cloudflare window.__CF$cv$params r/t values and challenge-platform scripts/jsd/main.js ray query values',
] as const;

/** Elements left out of the rendered structure comparison. */
export const STRUCTURE_IGNORED = [ 'differences inside <head> (reported, not compared)', 'script', 'style', 'noscript', 'template', 'invisible (at most 1 px or visibility:hidden) iframes and images appended directly to <body>, such as tracking pixels', 'elements carrying data-lib-* probe markers or capture evidence attributes', 'cookie/consent overlay subtrees (consent dialogs and consent vendor elements), which consent managers lay out per viewport', 'the sibling position of empty HTML containers, elements with no child nodes other than void, replaced and form elements (their presence still counts)' ] as const;

export interface DeviceModeDecision {
	mode: DeviceMode;
	requested: DeviceModeRequest;
	/** Why this mode, in one sentence. */
	reason: string;
	/** The entrypoint the probe rendered. */
	url?: string;
	serverHtml?: 'identical' | 'identical-after-normalization' | 'different' | 'unavailable';
	/** A differing first sample was confirmed with paired document-only requests. */
	serverHtmlResampled?: boolean;
	serverHtmlFirstSample?: DeviceModeDecision['serverHtml'];
	structure?: StructureComparison;
	/** Body class tokens only one identity rendered; source CSS can gate a whole layout on them. */
	bodyClasses?: { desktopOnly: string[]; phoneOnly: string[] };
	ignored?: { serverHtml: readonly string[]; structure: readonly string[] };
	/** Reflow-only site: the per-route phone checks and the routes they kept dual. */
	routes?: RouteDeviceSummary;
	/** Reflow-only: the phone-width interaction probe on the entrypoint. */
	phoneProbe?: { status: 'captured' | 'none' | 'skipped' | 'failed'; triggers: number; captured: number; reason?: string };
	durationMs?: number;
	/** Geometry the source writes from its load width: what was loaded to measure it, and what differed (`load-geometry.ts`). */
	loadGeometry?: import('./load-geometry.js').LoadGeometryDecision;
}

export interface StructureComparison {
	desktopElements: number;
	phoneElements: number;
	/** Element paths outside `<head>` present in one document and not the other, counted as a multiset. */
	differingPaths: number;
	firstDifference?: string;
	/** Diagnostic only, present when the `<head>` paths differ in content or order. They never make a route dual. */
	headDifferingPaths?: number;
	firstHeadDifference?: string;
}

const TOKEN_NAME = String.raw`[\w:.-]*(?:(?:csrf|xsrf|nonce|authenticity[_-]?token)[\w:.-]*|token)`;

/** Remove per-request noise from a server document; see `SERVER_HTML_IGNORED`. */
export function normalizeServerHtml( html: string ): string {
	return html
		// nonce="…" (CSP), data-nonce="…", data-csrf-token="…".
		.replace( new RegExp( String.raw`(\s${ TOKEN_NAME }\s*=\s*)(?:"[^"]*"|'[^']*')`, 'gi' ), '$1""' )
		// <meta name="csrf-token" content="…">, <input type="hidden" name="_csrf" value="…">.
		.replace( /<(?:meta|input)\b[^>]*>/gi, ( tag ) =>
			new RegExp( String.raw`\b(?:name|id)\s*=\s*["']?${ TOKEN_NAME }`, 'i' ).test( tag )
				? tag.replace( /(\s(?:content|value)\s*=\s*)(?:"[^"]*"|'[^']*')/gi, '$1""' )
				: tag )
		// Inline configuration: "nonce":"…", "csrfToken": "…".
		.replace( new RegExp( String.raw`(["']${ TOKEN_NAME }["']\s*:\s*)(?:"[^"]*"|'[^']*')`, 'gi' ), '$1""' )
		// Cloudflare's inline challenge changes its ray ID and timestamp on every request.
		.replace( /(\bwindow\.__CF\$cv\$params\s*=\s*\{)([^{}]*)(\})/g, ( _, prefix, params: string, suffix ) =>
			prefix + params.replace( /((?:^|,)\s*(?:["']?[rt]["']?)\s*:\s*)(["'])[^"']*\2/g, '$1$2$2' ) + suffix )
		.replace( /(\/cdn-cgi\/challenge-platform\/scripts\/jsd\/main\.js\?ray=)[^&"'\\\s<>#]*/g, '$1' )
		.replace( /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<timestamp>' );
}

export function compareServerHtml( desktop: string, phone: string ): NonNullable< DeviceModeDecision['serverHtml'] > {
	if ( desktop === phone ) return 'identical';
	return normalizeServerHtml( desktop ) === normalizeServerHtml( phone ) ? 'identical-after-normalization' : 'different';
}

/**
 * Headers a browser navigation sent, made replayable by an API request:
 * HTTP/2 pseudo-headers are not valid header names, the context's jar owns
 * cookies, and the client negotiates its own decodable encodings.
 */
export function replayableRequestHeaders( headers: Record< string, string > ): Record< string, string > {
	return Object.fromEntries( Object.entries( headers ).filter( ( [ name ] ) => ! name.startsWith( ':' ) && name !== 'cookie' && name !== 'accept-encoding' ) );
}

/** Confirm a site-wide HTML difference once, without repeating the browser load. */
export async function resampleSiteServerHtml(
	first: NonNullable< DeviceModeDecision['serverHtml'] >,
	fetchDesktop: () => Promise< string | undefined >,
	fetchPhone: () => Promise< string | undefined >,
): Promise< Pick< DeviceModeDecision, 'serverHtml' | 'serverHtmlResampled' | 'serverHtmlFirstSample' > > {
	if ( first !== 'different' ) return { serverHtml: first };
	// Start both requests together. A failed re-sample cannot disprove the first difference.
	const [ desktop, phone ] = await Promise.all( [
		fetchDesktop().catch( orElse( undefined ) ),
		fetchPhone().catch( orElse( undefined ) ),
	] );
	return {
		serverHtml: desktop === undefined || phone === undefined ? first : compareServerHtml( desktop, phone ),
		serverHtmlResampled: true,
		serverHtmlFirstSample: first,
	};
}

/** Differing paths of two element-path lists, counted as a multiset, and the first positional divergence. */
function pathDifference( desktop: readonly string[], phone: readonly string[] ): { count: number; first?: string } {
	const counts = new Map< string, number >();
	for ( const path of desktop ) counts.set( path, ( counts.get( path ) ?? 0 ) + 1 );
	for ( const path of phone ) counts.set( path, ( counts.get( path ) ?? 0 ) - 1 );
	let count = 0;
	for ( const value of counts.values() ) count += Math.abs( value );
	const index = desktop.findIndex( ( path, position ) => phone[ position ] !== path );
	const at = index === -1 && desktop.length !== phone.length ? Math.min( desktop.length, phone.length ) : index;
	return { count, ...( at === -1 ? {} : { first: `desktop ${ desktop[ at ] ?? '(end)' } / phone ${ phone[ at ] ?? '(end)' }` } ) };
}

const inHead = ( path: string ) => /^html>head\[\d+\](?:>|$)/.test( path );

/**
 * Compare two element-path lists, both in document order. Only the rendered
 * body decides equivalence, as export's `documentsDiffer` does: `<head>`
 * differences (meta order, a runtime-injected tag) are reported separately.
 */
export function compareStructure( desktop: readonly string[], phone: readonly string[] ): StructureComparison {
	const rendered = pathDifference( desktop.filter( path => ! inHead( path ) ), phone.filter( path => ! inHead( path ) ) );
	const head = pathDifference( desktop.filter( inHead ), phone.filter( inHead ) );
	return {
		desktopElements: desktop.length,
		phoneElements: phone.length,
		differingPaths: rendered.count,
		...( rendered.first ? { firstDifference: rendered.first } : {} ),
		...( head.first ? { headDifferingPaths: head.count, firstHeadDifference: head.first } : {} ),
	};
}

/**
 * Drop empty elements directly under `<body>` from a path list. They are mount
 * points a runtime appends for one identity or width (a portal, a toast host)
 * with nothing rendered in them, so the switch probe does not let one decide
 * which document the phone identity is rendering.
 */
export function withoutEmptyBodyMounts( paths: readonly string[] ): string[] {
	return paths.filter( path => ! /^html>body\[\d+\]>[^>]+\[\]$/.test( path ) );
}

/**
 * Drop the subtrees rooted at `roots` from a document-order path list and
 * renumber the remaining paths, so an excluded element does not shift the
 * position of its later same-tag siblings.
 */
export function withoutSubtrees( paths: readonly string[], roots: readonly string[] ): string[] {
	if ( ! roots.length ) return [ ...paths ];
	const excluded = ( path: string ) => roots.some( root => path === root || path.startsWith( `${ root }>` ) );
	const renamed = new Map< string, string >();
	const positions = new Map< string, number >();
	const kept: string[] = [];
	for ( const path of paths ) {
		if ( excluded( path ) ) continue;
		const cut = path.lastIndexOf( '>' );
		if ( cut === -1 ) { renamed.set( path, path ); kept.push( path ); continue; }
		const parent = renamed.get( path.slice( 0, cut ) ) ?? path.slice( 0, cut );
		const [ , tag, index ] = /^(.*)\[(\d*)\]$/.exec( path.slice( cut + 1 ) ) ?? [ '', path.slice( cut + 1 ), '' ];
		let next = `${ parent }>${ tag }[]`;
		if ( index !== '' ) {
			const key = `${ parent }>${ tag }`;
			const position = ( positions.get( key ) ?? 0 ) + 1;
			positions.set( key, position );
			next = `${ parent }>${ tag }[${ position }]`;
		}
		renamed.set( path, next );
		kept.push( next );
	}
	return kept;
}

/**
 * The rendered element-path structure of a page, in document order. A path is
 * the tag chain from `<html>` with each element's position among its kept
 * same-tag siblings, e.g. `html>body>div[2]>nav[1]`. Consent overlay subtrees
 * (`isConsentOverlayRoot`) are left out. When `mark` is given, elements whose
 * raw path (consent overlays included, as `visibleControlPaths` reads it) is
 * in it get that attribute (used to carry a desktop observation onto the same
 * elements of a structurally identical phone page).
 */
export async function renderedElementPaths( page: Page, mark?: { attribute: string; paths: readonly string[] } ): Promise< string[] > {
	return ( await renderedElementStructure( page, mark ) ).paths;
}

/**
 * `renderedElementPaths` plus the sorted, distinct class tokens of the same kept
 * elements below `<body>` (`<body>`'s own classes are `renderedBodyClasses`),
 * without elements pinned over the page.
 * Two width-selected frames can share one tag tree and differ only in classes,
 * so the switch probe compares both.
 */
export async function renderedElementStructure( page: Page, mark?: { attribute: string; paths: readonly string[] } ): Promise< { paths: string[]; classTokens: string[] } > {
	await ensurePageHelpers( page );
	const { paths, classes, overlays } = await page.evaluate( ( { mark, dialogSelector, vendorSource } ) => {
		const skipped = new Set( [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE' ] );
		// Invisible frames and pixels appended to <body> are tracking and messaging
		// channels that third-party scripts inject on their own schedule, not page
		// structure. Responsive content hidden by CSS sits inside layout containers.
		const hiddenFrame = window.__dlaPage.hiddenBodyFrame;
		const owned = ( element: Element ) => Array.from( element.attributes ).some( attribute => /^data-(?:lib|blocks-engine-capture)-/.test( attribute.name ) && attribute.name !== mark?.attribute );
		const marked = mark ? new Set( mark.paths ) : undefined;
		// Possible consent overlay roots, classified in Node by the shared consent classifier.
		const vendor = new RegExp( vendorSource, 'i' );
		const className = ( element: Element ) => typeof element.className === 'string' ? element.className : ( element.getAttribute( 'class' ) ?? '' );
		const overlays: Array< { path: string; element: ConsentOverlayElement } > = [];
		// An empty container is compared by presence, not by its place among its
		// siblings, so a script reordering one at another width does not shift
		// every content-bearing sibling. Void, replaced and form elements are
		// content even with no child nodes and keep their position.
		const contentless = new Set( [ 'AREA', 'AUDIO', 'BASE', 'BR', 'CANVAS', 'COL', 'EMBED', 'HR', 'IFRAME', 'IMG', 'INPUT', 'LINK', 'META', 'OBJECT', 'SELECT', 'SOURCE', 'TEXTAREA', 'TRACK', 'VIDEO', 'WBR' ] );
		const emptyContainer = ( element: Element ) => ! element.hasChildNodes() && element.namespaceURI === 'http://www.w3.org/1999/xhtml' && ! contentless.has( element.tagName );
		const paths: string[] = [];
		const classes: string[][] = [];
		const total = document.body?.getElementsByTagName( '*' ).length ?? 0;
		// A popup pinned over the page opens on a timer or a visit count, so its
		// classes say nothing about the layout. A page inside a fixed scroller does.
		const pinned = ( element: Element ) => element.getElementsByTagName( '*' ).length * 2 < total && getComputedStyle( element ).position === 'fixed';
		const walk = ( element: Element, prefix: string, inPinned = false ) => {
			const seen = new Map< string, number >();
			for ( const child of Array.from( element.children ) ) {
				if ( skipped.has( child.tagName ) || owned( child ) || hiddenFrame( child ) ) continue;
				const tag = child.tagName.toLowerCase();
				const empty = emptyContainer( child );
				const position = empty ? 0 : ( seen.get( tag ) ?? 0 ) + 1;
				if ( ! empty ) seen.set( tag, position );
				const path = empty ? `${ prefix }>${ tag }[]` : `${ prefix }>${ tag }[${ position }]`;
				paths.push( path );
				const overPage = inPinned || pinned( child );
				classes.push( ! overPage && child.parentElement && document.body?.contains( child.parentElement ) ? Array.from( child.classList ) : [] );
				if ( marked?.has( path ) ) child.setAttribute( mark!.attribute, '' );
				// An empty container has no subtree, and its path is shared by its empty siblings.
				if ( ! empty && ( child.matches( dialogSelector ) || vendor.test( `${ child.id } ${ className( child ) }` ) ) ) {
					overlays.push( { path, element: { tag, id: child.id, className: className( child ), role: child.getAttribute( 'role' ), ariaModal: child.getAttribute( 'aria-modal' ) === 'true', ariaLabel: child.getAttribute( 'aria-label' ), text: ( child.textContent ?? '' ).slice( 0, 4000 ) } } );
				}
				walk( child, path, overPage );
			}
		};
		paths.push( 'html' );
		classes.push( [] );
		walk( document.documentElement, 'html' );
		return { paths, classes, overlays };
	}, { mark, dialogSelector: CONSENT_OVERLAY_DIALOG_SELECTOR, vendorSource: CONSENT_VENDOR_RE.source } );
	const roots = overlays.filter( overlay => isConsentOverlayRoot( overlay.element ) ).map( overlay => overlay.path );
	const excluded = ( path: string ) => roots.some( root => path === root || path.startsWith( `${ root }>` ) );
	const classTokens = [ ...new Set( paths.flatMap( ( path, index ) => excluded( path ) ? [] : classes[ index ] ?? [] ) ) ].sort();
	return { paths: withoutSubtrees( paths, roots ), classTokens };
}

/** Class tokens on `<body>` that one identity rendered and the other did not. */
export function compareBodyClasses( desktop: readonly string[], phone: readonly string[] ): { desktopOnly: string[]; phoneOnly: string[] } {
	return { desktopOnly: desktop.filter( token => ! phone.includes( token ) ), phoneOnly: phone.filter( token => ! desktop.includes( token ) ) };
}

export async function renderedBodyClasses( page: Page ): Promise< string[] > {
	return page.evaluate( () => [ ...( document.body?.classList ?? [] ) ] );
}

/** Paths of interactive controls that are laid out and visible at this page's current width. */
export async function visibleControlPaths( page: Page ): Promise< string[] > {
	await ensurePageHelpers(page);
	return page.evaluate( () => {
		const skipped = new Set( [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE' ] );
		// Invisible frames and pixels appended to <body> are tracking and messaging
		// channels that third-party scripts inject on their own schedule, not page
		// structure. Responsive content hidden by CSS sits inside layout containers.
		const hiddenFrame = window.__dlaPage.hiddenBodyFrame;
		const owned = ( element: Element ) => Array.from( element.attributes ).some( attribute => /^data-(?:lib|blocks-engine-capture)-/.test( attribute.name ) );
		const control = 'button,[role="button"],[role="combobox"],[aria-haspopup],summary';
		const visible = (element: Element) => window.__dlaPage.visible(element);
		// Same walk as `renderedElementPaths`, so desktop-control paths name the
		// same nodes on the phone page: an empty container is compared by presence,
		// not by its place among its siblings.
		const contentless = new Set( [ 'AREA', 'AUDIO', 'BASE', 'BR', 'CANVAS', 'COL', 'EMBED', 'HR', 'IFRAME', 'IMG', 'INPUT', 'LINK', 'META', 'OBJECT', 'SELECT', 'SOURCE', 'TEXTAREA', 'TRACK', 'VIDEO', 'WBR' ] );
		const emptyContainer = ( element: Element ) => ! element.hasChildNodes() && element.namespaceURI === 'http://www.w3.org/1999/xhtml' && ! contentless.has( element.tagName );
		const paths: string[] = [];
		const walk = ( element: Element, prefix: string ) => {
			const seen = new Map< string, number >();
			for ( const child of Array.from( element.children ) ) {
				if ( skipped.has( child.tagName ) || owned( child ) || hiddenFrame( child ) ) continue;
				const tag = child.tagName.toLowerCase();
				const empty = emptyContainer( child );
				const position = empty ? 0 : ( seen.get( tag ) ?? 0 ) + 1;
				if ( ! empty ) seen.set( tag, position );
				const path = empty ? `${ prefix }>${ tag }[]` : `${ prefix }>${ tag }[${ position }]`;
				if ( child.matches( control ) && visible( child ) ) paths.push( path );
				walk( child, path );
			}
		};
		walk( document.documentElement, 'html' );
		return paths;
	} );
}

/** A selector re-expressed for another page, with the node's ID when both renderings agree on it. */
export interface CarriedSelector { selector: string; id?: string }

/**
 * Re-express selectors recorded on one page for a structurally identical page.
 * Runtime ID counters number elements in render order, so one control can
 * carry a different ID in each rendering: an ID selector recorded at phone
 * width can name another control, or nothing, at desktop width. Only an ID
 * both renderings give the node is an identity; any other is per-rendering.
 * A selector that names the node at the same position on both pages is kept;
 * any other becomes the node's agreed ID or, failing that, its position.
 * Selectors that name nothing on `from`, or nothing at the same position on
 * `to`, are not carried.
 */
export async function carrySelectors( from: Page, to: Page, selectors: readonly string[] ): Promise< Map< string, CarriedSelector > > {
	const unique = [ ...new Set( selectors ) ];
	if ( ! unique.length ) return new Map();
	await ensurePageHelpers( from );
	const observed = await from.evaluate( ( selectors ) => selectors.map( selector => {
		let element: Element | null = null;
		try { element = document.querySelector( selector ); } catch { return null; }
		if ( ! element || ! document.body.contains( element ) || element === document.body ) return null;
		return { position: window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ' }), id: element.id };
	} ), unique );
	await ensurePageHelpers(to);
	const carried = await to.evaluate( ( pairs ) => pairs.map( ( [ selector, seen ] ) => {
		if ( ! seen ) return null;
		const target = document.querySelector( seen.position );
		if ( ! target ) return null;
		let named: Element | null = null;
		try { named = document.querySelector( selector ); } catch { /* An unparseable selector names nothing. */ }
		const id = target.id && target.id === seen.id && document.querySelectorAll( `#${ window.__dlaPage.cssEscape( target.id ) }` ).length === 1 ? target.id : undefined;
		const next = named === target ? selector : id ? `#${ window.__dlaPage.cssEscape( id ) }` : seen.position;
		if ( next === selector && ( id ?? '' ) === seen.id ) return null;
		return { selector: next, ...( id ? { id } : {} ) };
	} ), unique.map( ( selector, index ) => [ selector, observed[ index ] ] as [ string, { position: string; id: string } | null ] ) );
	return new Map( unique.flatMap( ( selector, index ) => carried[ index ] ? [ [ selector, carried[ index ]! ] as const ] : [] ) );
}

/** Every string recorded under a key named `…selector`, anywhere in `value`. */
export function recordedSelectors( value: unknown ): string[] {
	if ( Array.isArray( value ) ) return value.flatMap( recordedSelectors );
	if ( ! value || typeof value !== 'object' ) return [];
	return Object.entries( value as Record< string, unknown > ).flatMap( ( [ key, child ] ) =>
		typeof child === 'string' ? ( /selector$/i.test( key ) ? [ child ] : [] ) : recordedSelectors( child ) );
}

/**
 * Apply `carrySelectors` to recorded evidence. A node record whose `selector`
 * is carried keeps its `id` only when both renderings agree on it.
 */
export function withCarriedSelectors< T >( value: T, carried: ReadonlyMap< string, CarriedSelector > ): T {
	if ( ! carried.size ) return value;
	const walk = ( node: unknown ): unknown => {
		if ( Array.isArray( node ) ) return node.map( walk );
		if ( ! node || typeof node !== 'object' ) return node;
		const record = node as Record< string, unknown >;
		const next: Record< string, unknown > = {};
		for ( const [ key, child ] of Object.entries( record ) ) {
			const moved = typeof child === 'string' && /selector$/i.test( key ) ? carried.get( child ) : undefined;
			next[ key ] = moved ? moved.selector : walk( child );
		}
		const own = typeof record.selector === 'string' ? carried.get( record.selector ) : undefined;
		if ( own?.id ) next.id = own.id;
		else if ( own ) delete next.id;
		return next;
	};
	return walk( value ) as T;
}

/** A short scroll through the document so viewport-triggered content renders before structure is read. */
export async function shortScroll( page: Page ): Promise< void > {
	await page.evaluate( async () => {
		const pause = () => new Promise< void >( resolve => setTimeout( resolve, 120 ) );
		const steps = 6;
		const height = Math.max( document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0 );
		for ( let step = 1; step <= steps; step++ ) {
			window.scrollTo( { top: Math.round( ( height * step ) / steps ), left: 0, behavior: 'instant' } );
			await pause();
		}
		window.scrollTo( { top: 0, left: 0, behavior: 'instant' } );
		await pause();
	} );
}

/**
 * The site-level gate, decided on the entrypoint. It never looks at rendered
 * structure: each route's structure is checked before that route is captured
 * (`decideRouteMode`). Only per-device adapter documents, different server
 * HTML or a failed probe keep the whole capture `dual`.
 */
export function decideSiteMode( input: {
	requested: DeviceModeRequest;
	deviceDocuments?: string;
	serverHtml?: DeviceModeDecision['serverHtml'];
	probeError?: string;
} ): Pick< DeviceModeDecision, 'mode' | 'reason' > {
	const { strategy: mode, reason } = decideResponsiveStrategy( 'site', input );
	return { mode, reason };
}

/** Detect viewport-dependent text in keyed style elements without treating ordinary head noise as a device variant. */
function runtimeStyleTextDiffers( desktop: Array<[ string, string ]>, phone: Array<[ string, string ]> ): boolean {
	const a = new Map( desktop );
	const b = new Map( phone );
	for ( const [ id, text ] of a ) if ( b.has( id ) && b.get( id ) !== text ) return true;
	return false;
}

/**
 * One route's decision under a `reflow-only` site, from its cheap phone check.
 * Gathers the route facts (`runtimeStyleTextDiffers`, and export's own
 * `documentsDiffer` only once every earlier rule has declined) for the
 * `route` stage of `RESPONSIVE_DECISION_TABLE`.
 */
export function decideRouteMode( input: {
	/** A rendered route check of this capture covers the route's server HTML and scripts. */
	inheritedFrom?: string;
	/** Neither identity produced a document, for the same reason. */
	unavailableAlike?: string;
	serverHtml?: DeviceModeDecision['serverHtml'];
	structure?: StructureComparison;
	/** Settled keyed style text, collected directly from both rendered pages. */
	runtimeStyles?: { desktop: Array<[ string, string ]>; phone: Array<[ string, string ]> };
	/** Settled documents, read after the path recheck when paths still differ. */
	renderedDocuments?: { desktop: string; phone: string };
	bodyClasses?: { desktopOnly: string[]; phoneOnly: string[] };
	error?: string;
	threw?: boolean;
} ): Pick< DeviceModeDecision, 'mode' | 'reason' > {
	const { renderedDocuments, runtimeStyles } = input;
	const { strategy: mode, reason } = decideResponsiveStrategy( 'route', {
		inheritedFrom: input.inheritedFrom,
		unavailableAlike: input.unavailableAlike,
		error: input.error,
		threw: input.threw,
		serverHtml: input.serverHtml,
		structure: input.structure,
		bodyClassChanges: input.bodyClasses ? [ ...input.bodyClasses.desktopOnly.map( token => `-${ token }` ), ...input.bodyClasses.phoneOnly.map( token => `+${ token }` ) ] : [],
		get runtimeStylesDiffer() { return runtimeStyles !== undefined && runtimeStyleTextDiffers( runtimeStyles.desktop, runtimeStyles.phone ); },
		get renderedEquivalent() { return renderedDocuments ? ! documentsDiffer( renderedDocuments.desktop, renderedDocuments.phone ) : undefined; },
	} );
	return { mode, reason };
}

/** Per-route outcome recorded on the manifest entry and summarized in the receipt. */
export interface RouteDeviceDecision {
	mode: DeviceMode;
	reason: string;
	serverHtml?: DeviceModeDecision['serverHtml'];
	/** Request-only evidence; only a rendered pass can populate the covering ledger. */
	inheritedFrom?: string;
	attempts?: number;
	externalScripts?: string[];
	inlineRuntimeHash?: string;
	/** Wall time of the matched-policy desktop/phone check. */
	checkMs?: number;
	/** Concealment classes proven to depend on the fresh-load width. */
	loadVisibility?: import('./load-visibility.js').LoadVisibilityRule[];
	/** Milliseconds; navigate and settle are the slower identity's elapsed time (loads run in parallel). */
	checkTimings?: { navigate: number; settle: number; equivalence: number; recheck: number };
	structure?: StructureComparison;
	/** The first reading differed, so both pages were read again after settling. */
	rechecked?: boolean;
	/** Dual because the phone identity still renders its own body classes after the recheck. */
	identityConfirmed?: boolean;
	/**
	 * Dual route only: the stylesheet width boundary (a `max-width` value, or
	 * one below a `min-width` value) just above which the phone identity stops
	 * rendering the phone document (see `observeSwitchWidth`). Absent when it
	 * rendered the phone document at every probed width.
	 */
	switchWidth?: number;
	/**
	 * Dual route only: the source renders a third layout, neither the phone nor
	 * the desktop document, from `minWidth` up to `maxWidth` (inclusive; absent
	 * when no later probed boundary changed the rendering). A bounded range is
	 * captured as the `middle` profile at one width inside it, and the copy
	 * selects that document across the range; an unbounded one stays a
	 * `responsive_layout_uncaptured` finding.
	 */
	middleLayout?: MiddleLayout;
	/** Geometry the source writes from its load width: what was loaded to measure it, and what differed (`load-geometry.ts`). */
	loadGeometry?: import('./load-geometry.js').LoadGeometryDecision;
}

/** A width-selected source layout between the phone and desktop documents (inclusive bounds). */
export interface MiddleLayout { minWidth: number; maxWidth?: number }

/** Capture profile id of the middle layout's document. */
export const MIDDLE_PROFILE_ID = 'middle';

/** Common tablet widths, preferred in order as the middle range's sample. */
const MIDDLE_SAMPLE_WIDTHS = [ 1024, 768 ];

/**
 * The one viewport width sampled inside a bounded middle range: a common tablet
 * width when the range contains one (so the frozen evidence lands on a width
 * readers and checks actually use), else the range's midpoint. Neither of the
 * source's own boundaries is ever the capture width.
 */
export function middleLayoutSampleWidth( layout: MiddleLayout | undefined ): number | undefined {
	if ( ! layout || layout.maxWidth === undefined || layout.maxWidth < layout.minWidth ) return undefined;
	const inside = ( width: number ): boolean => width > layout.minWidth && width < layout.maxWidth!;
	return MIDDLE_SAMPLE_WIDTHS.find( inside ) ?? Math.floor( ( layout.minWidth + layout.maxWidth ) / 2 );
}

/**
 * Widths (inclusive) where export always serves a dual route's captured
 * `profile` document: the phone document at or below `switchWidth`, the middle
 * document across its bounded range. Undefined (sweep every width) without an
 * observed switch, and for the desktop document: an export collapse
 * (equivalent, identity-subset or missing body) ships the desktop document at
 * every width, so its learned rules must hold below its band too.
 */
export function servedWidthRange( decision: Pick< RouteDeviceDecision, 'switchWidth' | 'middleLayout' > & { mode?: DeviceMode }, profile: string ): { min?: number; max?: number } | undefined {
	const { mode, switchWidth, middleLayout } = decision;
	switch ( decideResponsiveStrategy( 'fluidSweep', { mode, switchWidth, profile, middleLayout } ).strategy ) {
		case 'phone-band': return { max: switchWidth };
		case 'middle-band': return { min: middleLayout!.minWidth, max: middleLayout!.maxWidth };
		case 'full-ladder': return undefined;
	}
}

/** The first width above a phone (or bounded middle) document that the desktop document is served at; null when it also serves phones. */
export function desktopDocumentFrom( decision: Pick< RouteDeviceDecision, 'mode' | 'switchWidth' | 'middleLayout' >, phoneWidth = 390 ): number | null {
	if ( decision.mode === 'reflow-only' ) return null;
	return ( decision.middleLayout?.maxWidth ?? decision.switchWidth ?? phoneWidth ) + 1;
}

/** What the phone identity rendered just above one boundary. */
export type SwitchProbeRendering = 'phone' | 'desktop' | 'other';

/** One probe: its classification against both capture-width documents, plus the rendering itself. */
export interface SwitchProbe< R > {
	rendered: SwitchProbeRendering;
	rendering: R;
}

export interface ObservedSwitch {
	switchWidth: number;
	middleLayout?: MiddleLayout;
}

/** What one identity rendered at one width, as the switch probe compares it. */
export interface SwitchRendering {
	paths: string[];
	bodyClasses: string[];
	/** Class tokens of the rendered elements below `<body>` (`renderedElementStructure`). */
	classTokens: string[];
}

/**
 * The switch probe's rendering identity, against both capture-width
 * renderings. Two renderings match when the route check would call them the
 * same document (structure without empty body mounts, body classes) and they
 * render the same class tokens below `<body>`: width-selected frames can share
 * one tag tree and differ only in classes. A token that only one identity
 * renders at its capture width can be that identity's runtime marker rather
 * than its layout, so it never decides a match; a token neither capture-width
 * rendering has (a middle frame's own classes) always does.
 */
export function switchProbeIdentity(
	references: { desktop: SwitchRendering; phone: SwitchRendering },
	serverHtml: 'identical' | 'identical-after-normalization',
): { classify: ( probe: SwitchRendering ) => SwitchProbeRendering; same: ( a: SwitchRendering, b: SwitchRendering ) => boolean } {
	const desktopTokens = new Set( references.desktop.classTokens );
	const phoneTokens = new Set( references.phone.classTokens );
	const ignored = new Set( [ ...desktopTokens, ...phoneTokens ].filter( token => desktopTokens.has( token ) !== phoneTokens.has( token ) ) );
	const decisive = ( tokens: readonly string[] ) => new Set( tokens.filter( token => ! ignored.has( token ) ) );
	const sameTokens = ( a: readonly string[], b: readonly string[] ) => {
		const left = decisive( a ), right = decisive( b );
		return left.size === right.size && [ ...left ].every( token => right.has( token ) );
	};
	const same = ( a: SwitchRendering, b: SwitchRendering ) => sameTokens( a.classTokens, b.classTokens ) &&
		decideRouteMode( { serverHtml, structure: compareStructure( withoutEmptyBodyMounts( a.paths ), withoutEmptyBodyMounts( b.paths ) ), bodyClasses: compareBodyClasses( a.bodyClasses, b.bodyClasses ) } ).mode === 'reflow-only';
	return { classify: probe => same( references.desktop, probe ) ? 'desktop' : same( references.phone, probe ) ? 'phone' : 'other', same };
}

/**
 * Where a dual route's phone document ends. Candidates are stylesheet width
 * boundaries between the phone and desktop capture widths. The phone identity
 * is loaded just above them, halving the remaining boundaries each time (a
 * stylesheet can declare dozens), until one is left above which it no longer
 * renders the phone document while it still does above the one before. That is
 * the switch: the source's own boundary, never a point between the two sampled
 * widths.
 * When that rendering is not the desktop document either, the source has a
 * middle layout. It ends at the later boundary, found the same way, above which the phone
 * identity stops rendering that middle rendering (`sameRendering`), whether or
 * not what follows matches the desktop identity exactly: a runtime can render
 * the desktop frame for the phone identity with its own injected styles or
 * body classes. The range stays unbounded only when no later boundary changes
 * the rendering. A boundary is never chosen merely for being the widest;
 * rendering the phone document everywhere observes nothing.
 */
export async function observeSwitchWidth< R >(
	candidates: readonly number[],
	range: { phone: number; desktop: number },
	probe: ( width: number ) => Promise< SwitchProbe< R > >,
	sameRendering: ( a: R, b: R ) => boolean,
): Promise< ObservedSwitch | undefined > {
	const widths = [ ...new Set( candidates ) ]
		.filter( width => Number.isInteger( width ) && width >= range.phone && width < range.desktop )
		.sort( ( a, b ) => a - b );
	const probes = new Map< number, SwitchProbe< R > >();
	const above = async ( index: number ) => {
		const known = probes.get( index ) ?? await probe( widths[ index ]! + 1 );
		probes.set( index, known );
		return known;
	};
	/** The lowest boundary from `from` up that has `changed`, or `widths.length`. */
	const firstChange = async ( from: number, changed: ( probed: SwitchProbe< R > ) => boolean ) => {
		let low = from, high = widths.length;
		while ( low < high ) {
			const middle = ( low + high - 1 ) >> 1;
			if ( changed( await above( middle ) ) ) high = middle;
			else low = middle + 1;
		}
		return low;
	};
	const boundary = ( { rendered }: SwitchProbe< R > ) => decideResponsiveStrategy( 'switchBoundary', { rendered } ).strategy;
	const first = await firstChange( 0, probed => boundary( probed ) !== 'next-boundary' );
	if ( first === widths.length ) return undefined;
	const switchWidth = widths[ first ]!, start = await above( first );
	if ( boundary( start ) === 'switch' ) return { switchWidth };
	const end = await firstChange( first + 1, probed => decideResponsiveStrategy( 'middleRange', {
		rendered: probed.rendered,
		get sameAsMiddle() { return sameRendering( start.rendering, probed.rendering ); },
	} ).strategy === 'bounded' );
	return { switchWidth, middleLayout: { minWidth: switchWidth + 1, ...( end < widths.length ? { maxWidth: widths[ end ]! } : {} ) } };
}

/**
 * Width boundaries of the page's readable (same-origin) stylesheets, in
 * `max-width` form: a `max-width:N` query switches above N, a `min-width:N`
 * query above N - 1. These are the boundaries `breakpoints.json` records.
 */
export async function stylesheetSwitchBoundaries( page: Page ): Promise< number[] > {
	return page.evaluate( () => {
		const widths = new Set< number >();
		for ( const sheet of Array.from( document.styleSheets ) ) {
			let rules: CSSRuleList;
			try { rules = sheet.cssRules; } catch { continue; }
			for ( const rule of Array.from( rules ) ) {
				if ( ! ( rule instanceof CSSMediaRule ) ) continue;
				for ( const match of rule.conditionText.matchAll( /(min|max)-width:\s*(\d+)px/gi ) ) widths.add( Number( match[ 2 ] ) - ( match[ 1 ]!.toLowerCase() === 'min' ? 1 : 0 ) );
			}
		}
		return [ ...widths ];
	} );
}

export interface RouteDeviceSummary {
	checked: number;
	reflowOnly: number;
	dual: Array< { url: string; reason: string } >;
	checkMs: { total: number; median: number; max: number };
}

export function summarizeRouteDecisions( decisions: ReadonlyArray< { url: string } & RouteDeviceDecision > ): RouteDeviceSummary {
	const times = decisions.map( decision => decision.checkMs ?? 0 ).sort( ( a, b ) => a - b );
	return {
		checked: decisions.length,
		reflowOnly: decisions.filter( decision => decision.mode === 'reflow-only' ).length,
		dual: decisions.filter( decision => decision.mode === 'dual' ).map( ( { url, reason } ) => ( { url, reason } ) ),
		checkMs: { total: times.reduce( ( a, b ) => a + b, 0 ), median: times.length ? times[ Math.floor( ( times.length - 1 ) / 2 ) ]! : 0, max: times.at( -1 ) ?? 0 },
	};
}

/** Resolve real script elements (not strings in comments or inline JavaScript). */
export function externalScriptSources( html: string, url: string ): string[] {
	const $ = load( html );
	const base = new URL( $( 'base[href]' ).first().attr( 'href' ) ?? url, url );
	return [ ...new Set( $( 'script[src]' ).toArray().map( node => new URL( $( node ).attr( 'src' )!, base ).href ) ) ].sort();
}

/** Script types the browser executes; anything else (JSON, ld+json, templates) is data. */
function executesAsScript( type: string | undefined ): boolean {
	const value = ( type ?? '' ).trim().toLowerCase();
	return value === '' || value === 'module' || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test( value ) || value === 'text/jscript';
}

/**
 * The shape of inline code. Comments and whitespace are dropped, numbers become
 * a placeholder, and object/array literals built only from literal values
 * (embedded page context, config) collapse innermost-first. String literals in
 * code stay verbatim: a selector or branch string is behaviour. A misread token
 * can only make two shapes differ, which falls back to the rendered check.
 */
export function inlineCodeShape( code: string ): string {
	let out = '';
	for ( let i = 0; i < code.length; ) {
		const char = code[ i ]!;
		const next = code[ i + 1 ];
		if ( char === '/' && next === '/' ) { const end = code.indexOf( '\n', i ); i = end < 0 ? code.length : end; out += ' '; continue; }
		if ( char === '/' && next === '*' ) { const end = code.indexOf( '*/', i + 2 ); i = end < 0 ? code.length : end + 2; out += ' '; continue; }
		if ( char === '"' || char === "'" || char === '`' ) {
			let j = i + 1;
			while ( j < code.length && code[ j ] !== char ) j += code[ j ] === '\\' ? 2 : 1;
			const body = code.slice( i + 1, j );
			// Canonical double-quoted form; templates with substitutions are code.
			out += char === '`' && body.includes( '${' ) ? `\`${ body }\`` : JSON.stringify( body );
			i = j + 1;
			continue;
		}
		if ( /[0-9]/.test( char ) && ! /[\w$]/.test( code[ i - 1 ] ?? '' ) ) {
			const match = /^(?:0[xob][0-9a-f_]+|[0-9][0-9_]*(?:\.[0-9_]*)?(?:e[+-]?[0-9]+)?)n?/i.exec( code.slice( i ) )!;
			out += '0';
			i += match[ 0 ].length;
			continue;
		}
		out += char;
		i++;
	}
	out = out.replace( /\s+/g, ' ' );
	const string = String.raw`"(?:[^"\\]|\\.)*"`;
	const value = `(?:${ string }|-?0|true|false|null|D)`;
	const key = `(?:${ string }|[\\w$]+)`;
	const data = new RegExp( String.raw`\{ ?(?:${ key } ?: ?${ value } ?(?:, ?${ key } ?: ?${ value } ?)*,? ?)?\}|\[ ?(?:${ value } ?(?:, ?${ value } ?)*,? ?)?\]`, 'g' );
	for ( let previous = ''; previous !== out; ) { previous = out; out = out.replace( data, 'D' ); }
	// A literal assigned whole to a global is embedded context too (Wix's
	// `window.firstPageId = "c1dmp"`), as the same value inside an object is.
	// Navigation is behaviour, so `location` keeps its target.
	out = out.replace( new RegExp( String.raw`(\bwindow\.(?!location\b)[\w$]+ ?= ?)${ value }(?= ?(?:$|[;,}]|[\w$]))`, 'g' ), '$1D' );
	return out.trim();
}

/**
 * Inline code can be route-specific even with no external script changes.
 * The route's own URL and path are identity, not behaviour, so they are
 * replaced before the shape is taken.
 */
export function inlineRuntimeHash( html: string, url?: string ): string {
	const $ = load( normalizeServerHtml( html ) );
	const self = url ? new URL( url ) : undefined;
	const identities = self ? [ self.href, `${ self.origin }${ self.pathname }`, self.pathname.length > 1 ? self.pathname.replace( /\/$/, '' ) : '' ].filter( Boolean ).sort( ( a, b ) => b.length - a.length ) : [];
	// Whole references only: `/slow` inside `/slow/about` names another route.
	const reference = identities.length ? new RegExp( `(?:${ identities.map( identity => identity.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) ).join( '|' ) })(?![\\w%./-])`, 'g' ) : undefined;
	const shape = ( code: string ) => inlineCodeShape( reference ? code.replace( reference, '\u0000ROUTE\u0000' ) : code );
	const code = $( 'script:not([src])' ).toArray().filter( node => executesAsScript( $( node ).attr( 'type' ) ) ).map( node => shape( $( node ).html() ?? '' ) );
	for ( const node of $( '*' ).toArray() ) {
		for ( const [ name, value ] of Object.entries( $( node ).attr() ?? {} ) ) if ( /^on/i.test( name ) ) code.push( `${ name }=${ shape( value ) }` );
	}
	return createHash( 'sha256' ).update( JSON.stringify( code ) ).digest( 'hex' );
}

/** One capture's rendered proofs. A skipped check never creates another proof. */
export class RouteDeviceEvidence {
	private passed = new Map< string, { scripts: readonly string[]; inlineHash: string } >();
	covering( scripts: readonly string[], inlineHash: string ): string | undefined {
		for ( const [ url, known ] of this.passed ) if ( inlineHash === known.inlineHash && scripts.every( src => known.scripts.includes( src ) ) ) return url;
		return undefined;
	}
	record( url: string, scripts: readonly string[], inlineHash: string ): void { this.passed.set( url, { scripts, inlineHash } ); }
}

/** A route check runs at most twice: once, then once more in fresh contexts. */
const ROUTE_CHECK_ATTEMPTS = 2;

/**
 * Retry errors and degraded/differing rendered loads once, in fresh contexts.
 * A retry can only turn `dual` into `reflow-only`; an identity difference the
 * recheck already confirmed (`identityConfirmed`) is final, so it costs no
 * second pair of source loads.
 */
export async function retryRouteDeviceCheck( check: () => Promise< RouteDeviceDecision > ): Promise< RouteDeviceDecision > {
	for ( let attempt = 1; ; attempt++ ) {
		let result: RouteDeviceDecision;
		try { result = await check(); }
		catch ( error ) { result = decideRouteMode( { error: String( error ), threw: true } ); }
		result.attempts = attempt;
		if ( decideResponsiveStrategy( 'routeRetry', { mode: result.mode, identityConfirmed: Boolean( result.identityConfirmed ), attempt, attempts: ROUTE_CHECK_ATTEMPTS } ).strategy === 'accept' ) return result;
	}
}
