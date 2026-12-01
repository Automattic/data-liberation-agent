import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { SiteRouteScope } from '../platform/types.js';
import { mapPool } from './concurrency.js';
import { BodyTooLargeError, safeFetch, type SafeFetchResult } from './media-fetch/safe-fetch.js';
import { isRouteDrift } from './screenshot/document-integrity.js';
import { SOURCE_DOCUMENT_MAX_BYTES } from './source-document-policy.js';
import { SOURCE_REQUEST_GOVERNOR_DEFAULTS, SourceRequestGovernor, type SourceRequestGovernors } from './source-request-governor.js';
import { spreadSample } from './route-budget.js';
import { probeCanonicalRouteAliases, type CanonicalRouteAlias } from './route-aliases.js';
import { routeInScope } from './url/route-scope.js';

/**
 * Template grouping (#784, slice 0).
 *
 * Fetches the server HTML of every discovered route (bounded), computes a
 * structural fingerprint of each document, and groups routes that share one.
 * Each group has a representative: its first member in discovery order. The
 * report is evidence for route selection (`routeSelection:
 * 'template-coverage'`); nothing in the website artifact depends on it.
 */
export const TEMPLATE_GROUPS_SCHEMA = 'data-liberation-agent/template-groups/v1';

/** Report file name, next to `website/` in the capture output (never inside it). */
export const TEMPLATE_GROUPS_FILE = 'template-groups.json';

/** Version of the fingerprint rules below; bump when they change. */
export const TEMPLATE_FINGERPRINT_VERSION = 4;

export const TEMPLATE_GROUPING_LIMITS = {
	/**
	 * Routes fetched at most; a larger inventory is fetched as an even spread.
	 * `'all'` makes every inventory route a candidate (whole-site capture).
	 */
	maxRoutes: 1000 as number | 'all',
	/**
	 * Requests in flight at once. All routes share the entry origin, so this is
	 * a per-origin limit, as in rendered inspection (#746); the source request
	 * governor lowers it after a throttle.
	 */
	concurrency: SOURCE_REQUEST_GOVERNOR_DEFAULTS.concurrency as number,
	requestTimeoutMs: 15_000,
	/** Wall time for the whole pass; routes not fetched by then are left unfingerprinted. */
	timeBudgetMs: 120_000,
	maxDocumentBytes: SOURCE_DOCUMENT_MAX_BYTES,
	/** Response bytes for the whole pass; no new fetch starts past it. */
	maxTotalBytes: 256 * 1024 * 1024,
	/**
	 * Low-yield stop. Once this many fetches have finished, no new fetch
	 * starts while fewer than `minFingerprintShare` of them were fingerprinted.
	 * The fetch order is an even spread, so the finished prefix stands for the
	 * whole inventory: a sitemap of mostly errors, redirects or other sites'
	 * pages (a shared host's origin sitemap) gives grouping nothing to use,
	 * and fetching the rest would only send the source thousands of discarded
	 * requests. Passes with fewer routes never reach the check.
	 */
	minFetchesBeforeYieldCheck: 500,
	minFingerprintShare: 0.05,
} as const;

export type TemplateGroupingLimits = { -readonly [ K in keyof typeof TEMPLATE_GROUPING_LIMITS ]: K extends 'maxRoutes' ? number | 'all' : number };

/** Elements that carry no template structure. */
const SKIPPED_ELEMENTS = new Set( [ 'script', 'style', 'noscript', 'template', 'svg', 'link', 'meta', 'br', 'wbr' ] );

/** Inline (phrasing) elements: their presence follows the text, not the template. */
const INLINE_ELEMENTS = new Set( [ 'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img', 'ins', 'kbd', 'label', 'mark', 'picture', 'q', 's', 'samp', 'small', 'source', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'u', 'var' ] );

/** Prose blocks. Without a stable class or role they are authored content, and all hash alike. */
const PROSE_ELEMENTS = new Set( [ 'address', 'blockquote', 'dl', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'ol', 'p', 'pre', 'table', 'ul' ] );

/**
 * Content containers: the template places them, the author fills them. Their
 * own tag and classes count; what is inside does not. Interactive or styled
 * content inside them is still seen by the divergence fingerprint.
 */
const CONTENT_CONTAINER_CLASS = /^(?:entry-content|post-content|page-content|article-content|article-body|post-body|entry-body|wp-block-post-content|comments-area|comment-list|commentlist|rte)$/;

/** Deeper structure is page content, not template. */
const MAX_SKELETON_DEPTH = 32;

/**
 * Class tokens that change per page or per build rather than per template:
 * anything with a digit (`postid-12`, `wp-image-34`, generated hashes),
 * CSS-in-JS prefixes, leading underscores (CSS modules), taxonomy and author
 * terms (`category-news`, `tag-travel`, `author-matt`), comment parity, and
 * state words (`active`, `current-menu-item`, `is-open`).
 */
const VOLATILE_CLASS = /\d|^(?:css|sc|jsx|svelte|emotion|styled)-|^_|^(?:category|tag|post_tag|author|comment-author|term|product_cat|product_tag|product_type|tax|taxonomy)-|^(?:odd|even|alt|thread-odd|thread-even|thread-alt|bypostauthor|byuser)$|current[-_]|^(?:is-|has-)?(?:active|open|opened|closed|current|selected|expanded|collapsed|hidden|visible|loaded|loading|focus|focused|hover|show|showing)$|^pace-(?:running|done|active|inactive)$/i;

const JAVASCRIPT_TYPES = new Set( [ '', 'text/javascript', 'application/javascript', 'module', 'text/ecmascript', 'application/ecmascript' ] );

const digest = ( value: string, length = 16 ) => createHash( 'sha256' ).update( value ).digest( 'hex' ).slice( 0, length );

/**
 * One inline `<style>` element as the template fingerprint sees it.
 *
 * `id` and the other attributes are exposed so a platform can recognize the
 * blocks its own runtime produces; Wix's per-page CSS mappers are keyed by
 * `<style id=…>` and its inlined viewer-widget chunks carry the fetched URL
 * in `data-href` (#836).
 */
export interface TemplateStyleBlock {
	/** The `<style>` element's `id`, or null. */
	id: string | null;
	/** The element's attributes, lower-cased names, as they appear in the document. */
	attributes: Readonly< Record< string, string > >;
	/** The block's declared CSS text, unchanged. */
	text: string;
}

/**
 * Adapter-owned aggregation of a page's inline `<style>` blocks for the
 * template fingerprint's `pageStyles` and `scripts` divergence signals (#836).
 *
 * Platforms whose runtime writes per-item CSS into page-local style blocks on
 * every request declare here which blocks are content rather than template,
 * and drop request-dependent churn (generation marker comments, block order)
 * that would otherwise split routes sharing one template. A site's own
 * authored template CSS must survive; only generated, per-item composition is
 * normalized. Platforms may also normalize resolved script URLs to remove
 * runtime build hashes while preserving distinct template dependencies.
 */
/** Adapter-declared template identity, used instead of a content-sensitive skeleton. */
export type TemplateIdentity = (html: string, baseUrl: string) => string | undefined;

export interface TemplateStyleNormalization {
	/**
	 * Reduce the page's inline `<style>` blocks (document order) to the text the
	 * fingerprint hashes, or null when the page has no template style evidence.
	 * Called with the blocks of one server document; must be deterministic.
	 */
	pageStyles( styles: readonly TemplateStyleBlock[] ): string | null;
	/** Normalize one resolved `<script src>` URL before dependency hashing. */
	scriptUrl?( url: string ): string;
	/**
	 * Normalize one resolved image URL before a derived document is compared
	 * with a captured one, for a platform whose image URLs carry a rendition
	 * size its runtime picks from the viewport at load time.
	 */
	imageUrl?( url: string ): string;
}

/** What a skeleton cannot see, compared exactly between members of a group. */
export interface TemplateDivergence {
	/** Hash of the page's own `<style>` text (whitespace-normalized), or null when it has none. */
	pageStyles: string | null;
	/** Hash of the sorted, resolved `<link rel=stylesheet>` URLs. */
	stylesheets: string;
	/** Hash of the sorted, resolved `<script src>` URLs after adapter normalization, if declared. */
	scripts: string;
	/** The page has an executable inline `<script>`. */
	inlineScripts: boolean;
	/** Sorted distinct forms, as `form.<stable classes>[role]`; a site-wide search form is the same on every page. */
	forms: string[];
	/** Sorted distinct interactive controls, as `<kind>:<tag.stable classes[role]>`; kinds are `details`, `dialog`, `disclosure`, `tab`. */
	controls: string[];
	/** Sorted embed elements present: `audio`, `canvas`, `embed`, `iframe`, `object`, `video`. */
	embeds: string[];
}

export interface TemplateFingerprint {
	/** Group key: the skeleton plus the divergence fingerprint. */
	key: string;
	/** Hash of the collapsed body skeleton. */
	skeleton: string;
	divergence: TemplateDivergence;
}

function stableClassTokens( element: Element, runtimeStateClasses: readonly RegExp[] = [] ): string[] {
	const volatileClasses = [ VOLATILE_CLASS, ...runtimeStateClasses ];
	return [ ...new Set( ( element.attribs.class ?? '' ).split( /\s+/ ).filter( token => token && ! volatileClasses.some( pattern => {
		// Global/sticky adapter patterns must be deterministic across tokens and calls.
		pattern.lastIndex = 0;
		return pattern.test( token );
	} ) ) ) ].sort();
}

const isElement = ( node: AnyNode ): node is Element => node.type === 'tag' || node.type === 'script' || node.type === 'style';

const isContentContainer = ( element: Element ): boolean => element.name === 'article' || element.attribs.id === 'comments' ||
	element.attribs.itemprop === 'articleBody' || ( element.attribs.class ?? '' ).split( /\s+/ ).some( token => CONTENT_CONTAINER_CLASS.test( token ) );

const PROSE_SKELETON = digest( '~prose' );

/** `tag.stable.classes[role=…]`: an element's template identity, shared by grouping and member slot derivation. */
export const elementDescriptor = ( element: Element, runtimeStateClasses?: readonly RegExp[] ): string =>
	`${ element.name }${ stableClassTokens( element, runtimeStateClasses ).map( token => `.${ token }` ).join( '' ) }${ element.attribs.role ? `[role=${ element.attribs.role }]` : '' }`;

/**
 * Collapsed skeleton hash of one element: tag, stable classes and `role`, then
 * the set of distinct child skeletons in sorted order. Text, inline elements
 * and attributes other than class and role are ignored; repeated siblings
 * collapse to one, so 4 vs 9 paragraphs or 1 vs 3 figures hash alike;
 * classless prose blocks and the inside of content containers are content.
 */
function skeletonHash( element: Element, depth: number, runtimeStateClasses?: readonly RegExp[] ): string {
	const classes = stableClassTokens( element, runtimeStateClasses );
	if ( PROSE_ELEMENTS.has( element.name ) && ! classes.length && ! element.attribs.role ) return PROSE_SKELETON;
	const self = elementDescriptor( element, runtimeStateClasses );
	if ( depth >= MAX_SKELETON_DEPTH || isContentContainer( element ) ) return digest( self );
	const children = new Set< string >();
	for ( const child of element.children ) {
		if ( isElement( child ) && ! SKIPPED_ELEMENTS.has( child.name ) && ! INLINE_ELEMENTS.has( child.name ) ) children.add( skeletonHash( child, depth + 1, runtimeStateClasses ) );
	}
	return digest( children.size ? `${ self }(${ [ ...children ].sort().join( ',' ) })` : self );
}

function resolvedSet( values: Array< string | undefined >, baseUrl: string, normalize?: ( url: string ) => string ): string {
	const resolved = new Set< string >();
	for ( const value of values ) {
		if ( ! value?.trim() ) continue;
		let url = value.trim();
		try {
			url = new URL( url, baseUrl ).href;
		} catch {
			// Preserve unresolved dependencies as evidence too.
		}
		resolved.add( normalize ? normalize( url ) : url );
	}
	return digest( [ ...resolved ].sort().join( '\n' ) );
}

/**
 * One server document's inline `<style>` blocks, as attributes and text, in
 * document order.
 */
export function styleBlocks( $: cheerio.CheerioAPI ): TemplateStyleBlock[] {
	return $( 'style' ).toArray().flatMap( element => {
		if ( ! isElement( element ) ) return [];
		return [ { id: element.attribs.id ?? null, attributes: { ...element.attribs }, text: $( element ).text() } ];
	} );
}

/**
 * The fingerprint's page-local style text: document-ordered style texts when no
 * platform normalization is declared, otherwise the adapter's aggregation.
 */
function pageStyleText( styles: readonly TemplateStyleBlock[], normalization?: TemplateStyleNormalization ): string | null {
	if ( normalization ) return normalization.pageStyles( styles );
	if ( ! styles.length ) return null;
	return styles.map( style => style.text ).join( '\n' );
}

/** Fingerprint one server HTML document. Pure and deterministic. */
export function templateFingerprint( html: string, documentUrl: string, normalization?: TemplateStyleNormalization, identity?: TemplateIdentity, runtimeStateClasses?: readonly RegExp[] ): TemplateFingerprint {
	const $ = cheerio.load( html );
	// Dependencies resolve against an authored `<base href>`: under `<base href="/">`,
	// `href="site.css"` names one file on every route depth.
	let baseUrl = documentUrl;
	try { baseUrl = new URL( $( 'base[href]' ).first().attr( 'href' ) ?? documentUrl, documentUrl ).href; } catch { /* invalid base: the document URL */ }
	const body = $( 'body' ).get( 0 );
	const declaredIdentity = identity?.( html, documentUrl );
	const skeleton = declaredIdentity ? digest( `adapter:${ declaredIdentity }` ) : body ? skeletonHash( body, 0, runtimeStateClasses ) : digest( '' );
	const styleText = pageStyleText( styleBlocks( $ ), normalization );
	const describe = ( selector: string, kind?: string ) => $( selector ).toArray().filter( isElement ).map( element => `${ kind ? `${ kind }:` : '' }${ elementDescriptor( element, runtimeStateClasses ) }` );
	const controls = [
		...describe( '[role=tab],[role=tablist],[role=tabpanel]', 'tab' ),
		...describe( '[aria-controls],[aria-expanded]', 'disclosure' ),
		...describe( 'details', 'details' ),
		...describe( 'dialog,[role=dialog]', 'dialog' ),
	];
	const embeds = [ 'audio', 'canvas', 'embed', 'iframe', 'object', 'video' ].filter( tag => $( tag ).length > 0 );
	const divergence: TemplateDivergence = {
		pageStyles: styleText ? digest( styleText.replace( /\s+/g, ' ' ).trim() ) : null,
		stylesheets: resolvedSet( $( 'link[rel~="stylesheet" i]' ).map( ( _index, element ) => $( element ).attr( 'href' ) ).get(), baseUrl ),
		scripts: resolvedSet( $( 'script[src]' ).map( ( _index, element ) => $( element ).attr( 'src' ) ).get(), baseUrl, normalization?.scriptUrl?.bind( normalization ) ),
		inlineScripts: $( 'script:not([src])' ).toArray().some( element => JAVASCRIPT_TYPES.has( ( element.attribs.type ?? '' ).trim().toLowerCase() ) && $( element ).text().trim() !== '' ),
		forms: [ ...new Set( describe( 'form' ) ) ].sort(),
		controls: [ ...new Set( controls ) ].sort(),
		embeds,
	};
	return { key: declaredIdentity ? digest( `adapter:${ declaredIdentity }` ) : digest( JSON.stringify( { version: TEMPLATE_FINGERPRINT_VERSION, skeleton, divergence } ) ), skeleton, divergence };
}

/** Why a route has no fingerprint. */
export type UnfingerprintedReason =
	| 'canonical_alias' // server canonical names a surviving inventory route
	| 'not_sampled' // over `maxRoutes`
	| 'time_budget' // the pass ran out of time before or while fetching it, throttle waits included
	| 'byte_budget' // the pass ran out of response bytes before fetching it
	| 'low_yield' // the pass stopped: too few finished fetches were fingerprinted
	| 'http_status' // non-2xx response
	| 'not_html' // response is not text/html
	| 'redirected' // the response is another route's document
	| 'too_large' // over `maxDocumentBytes`
	| 'fetch_failed'; // network, SSRF or scope refusal, decode error

export interface TemplateGroup {
	/** `t1`, `t2`, … in order of each group's first member in the inventory. */
	id: string;
	key: string;
	skeleton: string;
	divergence: TemplateDivergence;
	/** First member in inventory order. */
	representative: string;
	size: number;
	/** Every member, in inventory order. */
	members: string[];
	/** Members discovered by the capture frontier. */
	frontierMembers?: string[];
}

export interface TemplateGroupsSelection {
	mode: 'template-coverage' | 'discovery-order';
	/** Route budget, entrypoint included; null when the whole inventory is captured. */
	limit: number | null;
	selected: number;
	groupsRepresented: number;
	/** Ids of groups with no selected member. */
	groupsOmitted: string[];
}

export interface TemplateGroupsReport {
	schema: typeof TEMPLATE_GROUPS_SCHEMA;
	sourceUrl: string;
	fingerprint: { version: number; maxSkeletonDepth: number };
	limits: TemplateGroupingLimits;
	/**
	 * Throttle responses (429/503) this pass received; each was retried after
	 * its Retry-After. A count only, so the report stays deterministic.
	 */
	throttle: { events: number };
	coverage: {
		/** Deduplicated inventory, entrypoint included. */
		routes: number;
		fingerprinted: number;
		unfingerprinted: number;
		groups: number;
		/** Groups with exactly one member. */
		singletons: number;
	};
	groups: TemplateGroup[];
	/** Routes with no fingerprint, in inventory order. They belong to no group. */
	unfingerprinted: Array< { url: string; reason: UnfingerprintedReason; httpStatus?: number } >;
	/** Set by capture once the route budget has selected. */
	selection?: TemplateGroupsSelection;
	/** Bounded late pass, including unmatched fingerprints and fetch failures. */
	frontier?: TemplateGroupsReport;
	/** Canonical aliases excluded using this pass's server HTML. */
	canonicalAliases?: CanonicalRouteAlias[];
}

export interface TemplateGroupingInput {
	sourceUrl: string;
	/** Deduplicated inventory, entrypoint first. */
	urls: readonly string[];
	routeScope?: SiteRouteScope;
	limits?: Partial< TemplateGroupingLimits >;
	/** Platform-owned `<style>` aggregation for the divergence fingerprint. */
	styleNormalization?: TemplateStyleNormalization;
	templateIdentity?: TemplateIdentity;
	runtimeStateClasses?: readonly RegExp[];
	/**
	 * The capture's per-origin source request governors, shared with the rest
	 * of the capture. Default: a governor of this pass alone.
	 */
	governors?: SourceRequestGovernors;
	/** Known routes against which frontier aliases can be excluded. */
	canonicalAliasInventory?: readonly string[];
}

/**
 * Fetch order in which every prefix is an even spread: the entrypoint, then
 * the midpoints of ever smaller intervals of the rest, breadth first. A pass cut short by
 * its time budget still fingerprints routes from across the inventory.
 */
export function progressiveOrder( length: number ): number[] {
	if ( length <= 0 ) return [];
	const order = [ 0 ];
	const intervals: Array< [ number, number ] > = [ [ 1, length - 1 ] ];
	for ( let index = 0; index < intervals.length; index++ ) {
		const [ low, high ] = intervals[ index ]!;
		if ( low > high ) continue;
		const middle = ( low + high ) >> 1;
		order.push( middle );
		intervals.push( [ low, middle - 1 ], [ middle + 1, high ] );
	}
	return order;
}

type RouteOutcome = { fingerprint: TemplateFingerprint } | { reason: UnfingerprintedReason; httpStatus?: number };

/** Fetch and fingerprint the inventory within `limits`, then group it. Never throws for a route; per-route problems are recorded. */
export async function buildTemplateGroups( input: TemplateGroupingInput, dependencies = { fetch: safeFetch } ): Promise< TemplateGroupsReport > {
	const limits: TemplateGroupingLimits = { ...TEMPLATE_GROUPING_LIMITS, ...input.limits };
	const urls = [ ...input.urls ];
	const aliasInventory = [ ...input.canonicalAliasInventory ?? [], ...urls ];
	const responses = new Map< string, SafeFetchResult >();
	const outcomes: RouteOutcome[] = urls.map( () => ( { reason: 'not_sampled' } ) );
	const sampled = new Set( limits.maxRoutes === 'all' ? urls : spreadSample( urls, limits.maxRoutes ) );
	const order = progressiveOrder( urls.length ).filter( index => sampled.has( urls[ index ]! ) );
	const deadline = new AbortController();
	const timer = setTimeout( () => deadline.abort(), limits.timeBudgetMs );
	// Throttling (429/503) is paced by the origin's governor: it honours
	// Retry-After, drops to one request in flight and retries, so a throttled
	// route still gets fingerprinted unless the time budget runs out.
	const governor = input.governors?.forOrigin( input.sourceUrl, { concurrency: limits.concurrency } ) ?? new SourceRequestGovernor( new URL( input.sourceUrl ).origin, { concurrency: limits.concurrency } );
	let bytes = 0;
	let throttleEvents = 0;
	let fetched = 0;
	let fingerprinted = 0;
	try {
		await mapPool( order, limits.concurrency, async index => {
			outcomes[ index ] = await fingerprintRoute( urls[ index ]! );
		} );
	} finally {
		clearTimeout( timer );
	}

	function request( url: string ) {
		return dependencies.fetch( url, {
			governors: null,
			timeoutMs: limits.requestTimeoutMs, maxBytes: limits.maxDocumentBytes, signal: deadline.signal,
			...( input.routeScope ? { authorizeUrl: ( target: string ) => {
				if ( ! routeInScope( target, input.routeScope ) ) throw new Error( 'Template grouping request is outside the adapter route scope' ); // failure-class: operational
			} } : {} ),
		} );
	}

	async function fingerprintRoute( url: string ): Promise< RouteOutcome > {
		if ( deadline.signal.aborted ) return { reason: 'time_budget' };
		if ( bytes >= limits.maxTotalBytes ) return { reason: 'byte_budget' };
		if ( fetched >= limits.minFetchesBeforeYieldCheck && fingerprinted < fetched * limits.minFingerprintShare ) return { reason: 'low_yield' };
		const outcome = await fetchAndFingerprint( url );
		if ( 'reason' in outcome && outcome.reason === 'time_budget' ) return outcome;
		fetched++;
		if ( 'fingerprint' in outcome ) fingerprinted++;
		return outcome;
	}

	async function fetchAndFingerprint( url: string ): Promise< RouteOutcome > {
		let response;
		try {
			( { response } = await governor.run( () => request( url ), { signal: deadline.signal, onThrottle: () => throttleEvents++, attribution: { phase: 'template-groups', url } } ) );
		} catch ( error ) {
			if ( deadline.signal.aborted ) return { reason: 'time_budget' };
			return { reason: error instanceof BodyTooLargeError ? 'too_large' : 'fetch_failed' };
		}
		if ( input.canonicalAliasInventory ) responses.set( url, response );
		bytes += response.body.length;
		if ( response.status < 200 || response.status >= 300 ) return { reason: 'http_status', httpStatus: response.status };
		const contentType = response.headers.get( 'content-type' ) ?? '';
		if ( ! /^text\/html(?:;|$)/i.test( contentType ) ) return { reason: 'not_html' };
		if ( isRouteDrift( response.finalUrl, url ) ) return { reason: 'redirected' };
		try {
			const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec( contentType )?.[ 1 ] ?? 'utf-8';
			let decoder: TextDecoder;
			try {
				decoder = new TextDecoder( charset );
			} catch {
				decoder = new TextDecoder( 'utf-8' );
			}
			const html = decoder.decode( response.body );
			return { fingerprint: templateFingerprint( html, response.finalUrl, input.styleNormalization, input.templateIdentity, input.runtimeStateClasses ) };
		} catch {
			return { reason: 'fetch_failed' };
		}
	}

	// Reuse the bounded grouping responses: the same alias policy as initial
	// inventory, with no extra requests or probes of already admitted targets.
	const surviving = input.canonicalAliasInventory ? ( await probeCanonicalRouteAliases( {
		sourceUrl: input.sourceUrl, urls: aliasInventory, candidateUrls: urls, routeScope: input.routeScope,
	}, { fetch: async url => {
		const response = responses.get( url );
		if ( ! response ) throw new Error( 'No grouping response available for canonical alias proof' ); // failure-class: operational
		return response;
	} } ) ).aliases : [];
	responses.clear();
	const aliased = new Set( surviving.map( alias => alias.url ) );
	urls.forEach( ( url, index ) => {
		if ( aliased.has( url ) ) outcomes[ index ] = { reason: 'canonical_alias' };
	} );
	const report = groupTemplates( input.sourceUrl, urls, outcomes, limits, throttleEvents );
	if ( surviving.length ) report.canonicalAliases = surviving;
	return report;
}

function groupTemplates( sourceUrl: string, urls: string[], outcomes: RouteOutcome[], limits: TemplateGroupingLimits, throttleEvents: number ): TemplateGroupsReport {
	const byKey = new Map< string, TemplateGroup >();
	const unfingerprinted: TemplateGroupsReport['unfingerprinted'] = [];
	urls.forEach( ( url, index ) => {
		const outcome = outcomes[ index ]!;
		if ( ! ( 'fingerprint' in outcome ) ) {
			unfingerprinted.push( { url, reason: outcome.reason, ...( outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {} ) } );
			return;
		}
		const { key, skeleton, divergence } = outcome.fingerprint;
		const group = byKey.get( key );
		if ( group ) {
			group.members.push( url );
			group.size++;
		} else byKey.set( key, { id: `t${ byKey.size + 1 }`, key, skeleton, divergence, representative: url, size: 1, members: [ url ] } );
	} );
	const groups = [ ...byKey.values() ];
	const fingerprinted = urls.length - unfingerprinted.length;
	return {
		schema: TEMPLATE_GROUPS_SCHEMA,
		sourceUrl,
		fingerprint: { version: TEMPLATE_FINGERPRINT_VERSION, maxSkeletonDepth: MAX_SKELETON_DEPTH },
		limits,
		throttle: { events: throttleEvents },
		coverage: { routes: urls.length, fingerprinted, unfingerprinted: unfingerprinted.length, groups: groups.length, singletons: groups.filter( group => group.size === 1 ).length },
		groups,
		unfingerprinted,
	};
}

/**
 * Extend existing multi-member groups; browser-window callers may also admit
 * new groups (including singletons that can gain a verifier in a later wave).
 * The late pass retains its own coverage/limits evidence.
 * Capture contains any stage-level failure, as it does initial grouping.
 */
export async function extendTemplateGroups( report: TemplateGroupsReport, input: TemplateGroupingInput, admitNewGroups = false, dependencies = { fetch: safeFetch } ): Promise< void > {
	const frontier = await buildTemplateGroups( {
		...input,
		canonicalAliasInventory: input.canonicalAliasInventory ?? [ report.sourceUrl, ...report.groups.flatMap( group => group.members ), ...report.unfingerprinted.map( row => row.url ) ],
	}, dependencies );
	const byKey = new Map( report.groups.filter( group => admitNewGroups || group.size >= 2 ).map( group => [ group.key, group ] ) );
	const grouped = new Set( report.groups.flatMap( group => group.members ) );
	let joined = 0;
	for ( const lateGroup of frontier.groups ) {
		let group = byKey.get( lateGroup.key );
		if ( ! group && admitNewGroups ) {
			group = { ...lateGroup, id: `t${ report.groups.length + 1 }`, members: [], size: 0 };
			report.groups.push( group );
			byKey.set( group.key, group );
		}
		if ( ! group ) continue;
		for ( const url of lateGroup.members ) {
			if ( grouped.has( url ) ) continue;
			grouped.add( url );
			group.members.push( url );
			( group.frontierMembers ??= [] ).push( url );
			group.size++;
			joined++;
		}
	}
	report.frontier = frontier;
	// Previously unfingerprinted inventory routes may also have joined.
	const resolved = report.unfingerprinted.filter( row => grouped.has( row.url ) );
	report.unfingerprinted = report.unfingerprinted.filter( row => ! grouped.has( row.url ) );
	report.coverage.routes += joined - resolved.length;
	report.coverage.fingerprinted += joined;
	report.coverage.unfingerprinted -= resolved.length;
	report.coverage.groups = report.groups.length;
	report.coverage.singletons = report.groups.filter( group => group.size === 1 ).length;
}

/** One derivation unit: a whole template group, or one member-shape sub-cluster of it. */
export interface TemplateClusterUnit {
	id: string;
	key: string;
	representative: string;
	size: number;
	members: string[];
	/** Template group id, when this unit is a member-shape sub-cluster of it. */
	parent?: string;
	/** Adapter-declared member shape shared by every member of the sub-cluster. */
	shape?: string;
}

/**
 * Partition a template group by adapter-declared member shape (#1805). A
 * group whose shaped members span two or more shapes becomes one unit per
 * shape with at least two members, largest first (then first inventory
 * position); each keeps the group's representative when it has that shape,
 * else its first member in inventory order. Members of a singleton shape, and
 * members without a shape, are `unclustered`: no unit can derive them. A
 * group with at most one shape, or no `shapeOf`, is returned unchanged.
 */
export function templateClusterUnits( group: Pick< TemplateGroup, 'id' | 'key' | 'representative' | 'size' | 'members' >, shapeOf?: ( url: string ) => string | undefined ): { units: TemplateClusterUnit[]; unclustered: string[] } {
	const whole = { units: [ { id: group.id, key: group.key, representative: group.representative, size: group.size, members: group.members } ], unclustered: [] };
	if ( ! shapeOf || group.size < 2 ) return whole;
	const buckets = new Map< string, string[] >();
	const unshaped: string[] = [];
	for ( const url of group.members ) {
		const shape = shapeOf( url );
		if ( shape === undefined ) unshaped.push( url );
		else buckets.set( shape, [ ...buckets.get( shape ) ?? [], url ] );
	}
	if ( buckets.size < 2 ) return whole;
	const position = new Map( group.members.map( ( url, index ) => [ url, index ] ) );
	const ordered = [ ...buckets ].sort( ( [ , a ], [ , b ] ) => b.length - a.length || position.get( a[ 0 ]! )! - position.get( b[ 0 ]! )! );
	const units = ordered.filter( ( [ , members ] ) => members.length >= 2 ).map( ( [ shape, members ], index ) => ( {
		id: `${ group.id }.${ index + 1 }`, key: group.key, parent: group.id, shape,
		representative: members.includes( group.representative ) ? group.representative : members[ 0 ]!,
		size: members.length, members,
	} ) );
	const clustered = new Set( units.flatMap( unit => unit.members ) );
	return { units, unclustered: group.members.filter( url => ! clustered.has( url ) ) };
}

/**
 * Every group as the clusters route ranking should seed: shape sub-clusters
 * replace a partitioned group, and its unclustered members stand alone.
 */
export function templateClusterRankingGroups( groups: readonly TemplateGroup[], shapeOf?: ( url: string ) => string | undefined ): Array< Pick< TemplateGroup, 'size' | 'representative' | 'members' > > {
	return groups.flatMap( group => {
		const { units, unclustered } = templateClusterUnits( group, shapeOf );
		return [ ...units, ...unclustered.map( url => ( { size: 1, representative: url, members: [ url ] } ) ) ];
	} );
}

/**
 * Representatives in the order the route budget should prefer them: larger
 * groups first (they stand for more routes), then inventory order.
 */
export function templateRepresentatives( report: TemplateGroupsReport ): string[] {
	return report.groups
		.map( ( group, index ) => ( { group, index } ) )
		.sort( ( a, b ) => b.group.size - a.group.size || a.index - b.index )
		.map( ( { group } ) => group.representative );
}

/** Which groups a route selection covers. */
export function templateSelectionCoverage( report: TemplateGroupsReport, selected: readonly string[], mode: TemplateGroupsSelection['mode'], limit: number | undefined ): TemplateGroupsSelection {
	const kept = new Set( selected );
	const omitted = report.groups.filter( group => ! group.members.some( url => kept.has( url ) ) ).map( group => group.id );
	return { mode, limit: limit ?? null, selected: selected.length, groupsRepresented: report.groups.length - omitted.length, groupsOmitted: omitted };
}

/** Write the report next to `website/`; returns its path. */
export function writeTemplateGroups( outputDir: string, report: TemplateGroupsReport ): string {
	const path = join( outputDir, TEMPLATE_GROUPS_FILE );
	writeFileSync( path, `${ JSON.stringify( report, null, 2 ) }\n` );
	return path;
}

/** Compact counts for the capture receipt and logs. */
export function templateGroupsSummary( report: TemplateGroupsReport ) {
	return {
		schema: report.schema,
		report: TEMPLATE_GROUPS_FILE,
		...report.coverage,
		...( report.selection ? { selection: { mode: report.selection.mode, groupsRepresented: report.selection.groupsRepresented, groupsOmitted: report.selection.groupsOmitted.length } } : {} ),
	};
}
