import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { SiteRouteScope } from '../../platform/types.js';
import { mapPool } from '../concurrency.js';
import { BodyTooLargeError, safeFetch, type SafeFetchResult } from '../media-fetch/safe-fetch.js';
import { isRouteDrift } from '../screenshot/document-integrity.js';
import { onSiteOrigin } from '../screenshot/same-origin.js';
import { SourceRequestGovernor, type SourceRequestGovernors } from '../source-request-governor.js';
import { spreadSample } from '../route-budget.js';
import { probeCanonicalRouteAliases, type CanonicalRouteAlias } from '../route-aliases.js';
import { routeInScope } from '../url/route-scope.js';
import { decide, progressiveOrder, TEMPLATE_DECISION_TABLE, TEMPLATE_GROUPING_LIMITS, type TemplateGroupingLimits, type TemplateGroupsSelection, type UnfingerprintedReason } from './decisions.js';
import { TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';
import type { ImageViews } from './image-views.js';
import { isHtmlFragment, nonHtmlDocumentError } from '../screenshot/absent-document.js';

/**
 * Template grouping (#784, slice 0).
 *
 * Fetches server HTML within the grouping limits, computes a structural
 * fingerprint of each document, and groups routes that share one. A source
 * throttle stops new fingerprint fetches; already started fetches do not retry.
 * A redirect that only changes scheme or host alias on the same HTTP site (for
 * example https://site/a -> http://site/a/) still serves the route's own document, so it is
 * fingerprinted rather than reported `redirected`.
 * Each group has a representative: its first member in discovery order. The
 * report is evidence for route selection (`routeSelection:
 * 'template-coverage'`); nothing in the website artifact depends on it.
 */

/** Report file name, next to `website/` in the capture output (never inside it). */
export const TEMPLATE_GROUPS_FILE = 'template-groups.json';

/** Version of the fingerprint rules below; bump when they change. */
export const TEMPLATE_FINGERPRINT_VERSION = 5;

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
	/** Hash of the sorted, resolved `<script src>` URLs after adapter normalization, if declared, with JWT query values left out. */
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

/**
 * Modernizr's feature-test residue: `<div id="modernizr…">` holding
 * `<style id="smodernizr…">`. Some builds leave it in the DOM on some loads
 * only, so a light render carries it or not by timing; no server document
 * does. It is never template evidence.
 */
const isFeatureTestStyle = ( element: Element ): boolean => element.name === 'style' && /^smodernizr/.test( element.attribs.id ?? '' );
export const isFeatureTestResidue = ( element: Element ): boolean => isFeatureTestStyle( element ) ||
	( /^modernizr/.test( element.attribs.id ?? '' ) && element.children.some( child => isElement( child ) && isFeatureTestStyle( child ) ) );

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
		if ( isElement( child ) && ! SKIPPED_ELEMENTS.has( child.name ) && ! INLINE_ELEMENTS.has( child.name ) && ! isFeatureTestResidue( child ) ) children.add( skeletonHash( child, depth + 1, runtimeStateClasses ) );
	}
	return digest( children.size ? `${ self }(${ [ ...children ].sort().join( ',' ) })` : self );
}

/** `value` resolved against `baseUrl`; an unresolvable dependency stays as written, as evidence too. */
function resolvedUrl( value: string, baseUrl: string ): string {
	try {
		return new URL( value.trim(), baseUrl ).href;
	} catch {
		return value.trim();
	}
}

const digestSet = ( values: Iterable< string > ): string => digest( [ ...new Set( values ) ].sort().join( '\n' ) );

/** Dependencies resolve against an authored `<base href>`: under `<base href="/">`, `href="site.css"` names one file on every route depth. */
function dependencyBaseUrl( $: cheerio.CheerioAPI, documentUrl: string ): string {
	try {
		return new URL( $( 'base[href]' ).first().attr( 'href' ) ?? documentUrl, documentUrl ).href;
	} catch {
		return documentUrl;
	}
}

/** A signed JWT by shape alone: three base64url segments whose first two decode to a JSON header naming its `alg` and a JSON claims object. */
function isJwt( value: string ): boolean {
	if ( ! /^[\w-]+\.[\w-]+\.[\w-]*$/.test( value ) ) return false;
	try {
		const [ header, claims ] = value.split( '.', 2 ).map( segment => JSON.parse( Buffer.from( segment, 'base64url' ).toString( 'utf8' ) ) );
		return typeof header?.alg === 'string' && typeof claims === 'object' && claims !== null;
	} catch {
		return false;
	}
}

/** One external script of a document, as template evidence. */
export interface ScriptDependency {
	/** Resolved, adapter-normalized URL with every JWT query value replaced by a placeholder. */
	identity: string;
	/** The JWT values themselves, in query order: this page load's, never template evidence. */
	tokens: string[];
}

/**
 * A document's external scripts, in document order. A source can issue a JWT
 * per page load and put it in a script URL (#2712), so two loads of one
 * template never share that value. Host, path, every other parameter and the
 * token parameter's own name and presence still identify the script.
 */
export function scriptDependencies( $: cheerio.CheerioAPI, documentUrl: string, normalization?: TemplateStyleNormalization ): ScriptDependency[] {
	const baseUrl = dependencyBaseUrl( $, documentUrl );
	return $( 'script[src]' ).toArray().flatMap( element => {
		const src = $( element ).attr( 'src' );
		if ( ! src?.trim() ) return [];
		const resolved = resolvedUrl( src, baseUrl );
		const url = normalization?.scriptUrl ? normalization.scriptUrl( resolved ) : resolved;
		const tokens: string[] = [];
		const identity = url.replace( /\?[^#]*/, query => query.replace( /=([^&]*)/g, ( parameter, value: string ) => {
			if ( ! isJwt( value ) ) return parameter;
			tokens.push( value );
			return '=<jwt>';
		} ) );
		return [ { identity, tokens } ];
	} );
}

/**
 * One server document's inline `<style>` blocks, as attributes and text, in
 * document order, without feature-test residue.
 */
export function styleBlocks( $: cheerio.CheerioAPI ): TemplateStyleBlock[] {
	return $( 'style' ).toArray().flatMap( element => {
		if ( ! isElement( element ) || isFeatureTestStyle( element ) ) return [];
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
	const baseUrl = dependencyBaseUrl( $, documentUrl );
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
		stylesheets: digestSet( $( 'link[rel~="stylesheet" i]' ).map( ( _index, element ) => $( element ).attr( 'href' ) ).get().filter( href => href.trim() ).map( href => resolvedUrl( href, baseUrl ) ) ),
		scripts: digestSet( scriptDependencies( $, documentUrl, normalization ).map( script => script.identity ) ),
		inlineScripts: $( 'script:not([src])' ).toArray().some( element => JAVASCRIPT_TYPES.has( ( element.attribs.type ?? '' ).trim().toLowerCase() ) && $( element ).text().trim() !== '' ),
		forms: [ ...new Set( describe( 'form' ) ) ].sort(),
		controls: [ ...new Set( controls ) ].sort(),
		embeds,
	};
	return { key: declaredIdentity ? digest( `adapter:${ declaredIdentity }` ) : digest( JSON.stringify( { version: TEMPLATE_FINGERPRINT_VERSION, skeleton, divergence } ) ), skeleton, divergence };
}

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
	/** Shared response byte usage when a caller divides one budget across batches. */
	byteUsage?: { spent: number };
	/** Platform-owned `<style>` aggregation for the divergence fingerprint. */
	styleNormalization?: TemplateStyleNormalization;
	templateIdentity?: TemplateIdentity;
	runtimeStateClasses?: readonly RegExp[];
	/**
	 * The capture's per-origin source request governors, shared with the rest
	 * of the capture. Default: a governor of this pass alone.
	 */
	governors?: SourceRequestGovernors;
	/** The site's entry page is a document, so a response that is only a fragment is no page (`isHtmlFragment`). */
	entryIsDocument?: boolean;
	/** Reads every fetched document and takes the routes it proves to be image views out of the groups. */
	imageViews?: ImageViews;
	/** Known routes against which frontier aliases can be excluded. */
	canonicalAliasInventory?: readonly string[];
	/** Static capture resolves aliases separately, with rendered or byte proof. */
	preserveStaticRoutes?: boolean;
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
	// Cancel queued admissions on throttle without aborting requests already on the wire.
	const stop = new AbortController();
	const governor = input.governors?.forOrigin( input.sourceUrl, { concurrency: limits.concurrency } ) ?? new SourceRequestGovernor( new URL( input.sourceUrl ).origin, { concurrency: limits.concurrency } );
	const stopped = AbortSignal.any( [ stop.signal, governor.throttlePauseSignal ] );
	const admissionSignal = AbortSignal.any( [ deadline.signal, stopped ] );
	const byteUsage = input.byteUsage ?? { spent: 0 };
	let throttleEvents = 0;
	let completedFetches = 0;
	let completedFingerprints = 0;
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

	function fetchAdmission() {
		return decide( TEMPLATE_DECISION_TABLE.grouping.routeFetch, {
			stopped: stopped.aborted, deadlinePassed: deadline.signal.aborted, bytesSpent: byteUsage.spent, maxTotalBytes: limits.maxTotalBytes,
			completedFetches, completedFingerprints, minFetchesBeforeYieldCheck: limits.minFetchesBeforeYieldCheck, minFingerprintShare: limits.minFingerprintShare,
		} ).outcome;
	}

	async function fingerprintRoute( url: string ): Promise< RouteOutcome > {
		const admission = fetchAdmission();
		if ( admission !== 'fetch' ) return { reason: admission };
		const lowYield = Symbol( 'low_yield' );
		let response;
		let started = false;
		try {
			( { response } = await governor.run( () => {
				// The shared governor may have queued this route before the yield dropped.
				if ( fetchAdmission() === 'low_yield' ) throw lowYield; // failure-class: operational
				started = true;
				return request( url );
			}, {
				signal: admissionSignal, maxAttempts: 1, attribution: { phase: 'template-groups', url },
				onThrottle: () => {
					throttleEvents++;
					stop.abort();
				},
			} ) );
		} catch ( error ) {
			if ( error === lowYield ) return { reason: 'low_yield' };
			const reason = decide( TEMPLATE_DECISION_TABLE.grouping.routeFetchError, { stoppedBeforeStart: ! started && stopped.aborted, deadlinePassed: deadline.signal.aborted, tooLarge: error instanceof BodyTooLargeError } ).outcome;
			if ( started && reason !== 'time_budget' ) completedFetches++;
			return { reason };
		}
		completedFetches++;
		if ( input.canonicalAliasInventory ) responses.set( url, response );
		byteUsage.spent += response.body.length;
		const contentType = response.headers.get( 'content-type' ) ?? '';
		// Keyed on the requested origin, so a scheme-only redirect is neither drift nor another template.
		const documentUrl = onSiteOrigin( response.finalUrl, url )?.href ?? response.finalUrl;
		const verdict = decide( TEMPLATE_DECISION_TABLE.grouping.routeResponse, { status: response.status, contentType, notDocument: nonHtmlDocumentError( contentType, response.body ) !== undefined, drifted: isRouteDrift( documentUrl, url ), fragment: !! input.entryIsDocument && isHtmlFragment( contentType, response.body ) } ).outcome;
		if ( verdict !== 'fingerprint' ) return { reason: verdict, ...( verdict === 'http_status' ? { httpStatus: response.status } : {} ) };
		try {
			const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec( contentType )?.[ 1 ] ?? 'utf-8';
			let decoder: TextDecoder;
			try {
				decoder = new TextDecoder( charset );
			} catch {
				decoder = new TextDecoder( 'utf-8' );
			}
			const html = decoder.decode( response.body );
			const fingerprint = templateFingerprint( html, documentUrl, input.styleNormalization, input.templateIdentity, input.runtimeStateClasses );
			completedFingerprints++;
			input.imageViews?.observe( url, html );
			return { fingerprint };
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
	const views = new Set( input.imageViews?.prove( urls.filter( url => ! aliased.has( url ) ) ) );
	urls.forEach( ( url, index ) => {
		if ( views.has( url ) ) outcomes[ index ] = { reason: 'image_view' };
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
 * Add late routes to the groups that match them, singletons included: a route
 * sharing a captured singleton's template is a member of it, not an ungrouped
 * page. Browser-window callers may also admit new groups.
 * The late pass retains its own coverage/limits evidence.
 * Capture contains any stage-level failure, as it does initial grouping.
 */
export async function extendTemplateGroups( report: TemplateGroupsReport, input: TemplateGroupingInput, admitNewGroups = false, dependencies = { fetch: safeFetch } ): Promise< void > {
	const frontier = await buildTemplateGroups( {
		...input,
		canonicalAliasInventory: input.preserveStaticRoutes ? undefined : input.canonicalAliasInventory ?? [ report.sourceUrl, ...report.groups.flatMap( group => group.members ), ...report.unfingerprinted.map( row => row.url ) ],
	}, dependencies );
	const byKey = new Map( report.groups.map( group => [ group.key, group ] ) );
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
	// Browser admission reads the inventory, while the next batch replaces
	// report.frontier. Keep new file proofs there too, without replacing
	// earlier evidence or promoting inconclusive responses.
	if ( admitNewGroups ) {
		const known = new Set( report.unfingerprinted.map( row => row.url ) );
		for ( const row of frontier.unfingerprinted ) {
			if ( row.reason !== 'not_document' || grouped.has( row.url ) || known.has( row.url ) ) continue;
			known.add( row.url );
			report.unfingerprinted.push( row );
			report.coverage.routes++;
			report.coverage.unfingerprinted++;
		}
	}
	report.coverage.groups = report.groups.length;
	report.coverage.singletons = report.groups.filter( group => group.size === 1 ).length;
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
		...( report.selection ? { selection: {
			mode: report.selection.mode, groupsRepresented: report.selection.groupsRepresented, groupsOmitted: report.selection.groupsOmitted.length,
			...( report.selection.browserOmittedUrls ? { browserOmittedUrls: report.selection.browserOmittedUrls } : {} ),
		} } : {} ),
	};
}
