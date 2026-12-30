import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import postcss from 'postcss';
import type { AnyNode, Element } from 'domhandler';
import { isElementNode, isYuiRuntimeId } from './html-nodes.js';
import { positionalSelectorPath } from './positional-selector.js';
import { FLUID_RULES_STYLE_ATTRIBUTE } from './screenshot/fluid-capture.js';
import { NODE_ID_ATTRIBUTE } from './screenshot/box-tree.js';
import { LIST_ITEM_SKIPPED_TAGS, listItemDigest, type ReorderedList } from './reordered-lists.js';
import { adoptableEntrance, entrancePosesDiffer, entranceWithClass, VIEWPORT_ENTRANCE_ATTRIBUTE } from './viewport-entrances.js';
import { documentElementTags } from './screenshot/document-integrity.js';

/**
 * Cross-viewport node correspondence (#1034 point 5).
 *
 * A structural signature and shared stable ids answer "are these two captures
 * the same document?" for many sources, but a builder whose phone rendering
 * adds a menu toggle, reorders a list or wraps a section differently may need
 * two full copies. This module reconciles the remaining pairs by node
 * correspondence: elements pair through their text and media identity —
 * what they say and which images and references they carry — never through
 * structural equality, and never through position alone. Matched nodes carry
 * their per-viewport presentation as width-scoped style; nodes one capture
 * rendered alone become width-scoped visibility on the one tree. The caller
 * keeps both documents when correspondence declines, so a bad match can never
 * replace an honest `dual-structural`.
 */

/** Class tokens marking elements only one responsive capture rendered. */
export const RESPONSIVE_MOBILE_ONLY_CLASS = 'data-blocks-engine-capture-mobile-only';
export const RESPONSIVE_DESKTOP_ONLY_CLASS = 'data-blocks-engine-capture-desktop-only';
/** Hook class for an id-less element whose per-viewport inline style is projected into width-scoped rules. */
export const RESPONSIVE_PROJECTION_CLASS_PREFIX = 'data-blocks-engine-capture-responsive-';
/** Wrappers only the phone renders around shared content; they lose their box above the switch. */
export const RESPONSIVE_MOBILE_GROUP_CLASS = `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }mobile-group`;

/** Id grammar a stable source identity must satisfy. */
export const RESPONSIVE_SOURCE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/;
const CAPTURE_GEOMETRY_ID = /^(?:desktop|mobile)-(?:target|wrapper)-\d+/i;
const UUID_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUnstableResponsiveId( id: string ): boolean {
	return id
		.split( /\s+/ )
		.some(
			( token ) =>
				isYuiRuntimeId( token ) || CAPTURE_GEOMETRY_ID.test( token ) || UUID_ID.test( token )
		);
}

/**
 * Whether an id can stand for element identity across responsive captures.
 * Runtime-generated ids name a hydration or a capture artifact, not a
 * component, so they are transparent to identity reconciliation.
 */
export function isStableIdentityId( id: string ): boolean {
	return RESPONSIVE_SOURCE_ID.test( id ) && ! isUnstableResponsiveId( id );
}

function walkLearnedRules( html: string, visit: ( rule: postcss.Rule ) => void ): void {
	for ( const match of html.matchAll( /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi ) ) {
		if ( ! FLUID_RULES_STYLE_ATTRIBUTE.test( match[ 1 ] ?? '' ) ) continue;
		try {
			postcss.parse( match[ 2 ] ?? '' ).walkRules( visit );
		} catch {
			// Malformed capture-owned CSS is not evidence of a usable model.
		}
	}
}

export function learnedTransformSelectors( html: string, value = /(?:)/ ): string[] {
	const selectors: string[] = [];
	walkLearnedRules( html, ( rule ) => {
		if ( rule.nodes?.some( ( node ) => node.type === 'decl' && node.prop.toLowerCase() === 'transform' && value.test( node.value ) ) ) selectors.push( rule.selector );
	} );
	return selectors;
}

/** Declarations a capture learned for one element, each with the media it holds in. */
type LearnedDeclarations = Map< string, Array< { property: string; value: string; media: string } > >;

function learnedDeclarations( html: string ): LearnedDeclarations {
	const learned: LearnedDeclarations = new Map();
	walkLearnedRules( html, ( rule ) => {
		const segment = /\[data-blocks-engine-capture-fluid-segment="([^"]+)"\]/.exec( rule.selector )?.[ 1 ];
		if ( ! segment ) return;
		const parent = rule.parent;
		const media = parent?.type === 'atrule' ? ( parent as postcss.AtRule ).params : '';
		rule.walkDecls( ( { prop, value } ) => {
			learned.set( segment, [ ...( learned.get( segment ) ?? [] ), { property: prop.toLowerCase(), value, media } ] );
		} );
	} );
	return learned;
}

/** The inclusive width range a learned rule's media holds in. */
function mediaWidths( media: string ): [ number, number ] {
	return [ Number( /\(min-width:\s*([\d.]+)px\)/.exec( media )?.[ 1 ] ?? 0 ), Number( /\(max-width:\s*([\d.]+)px\)/.exec( media )?.[ 1 ] ?? Infinity ) ];
}

/** Whether the ranges together hold at every width from `from` to `to`. */
function widthsCovered( ranges: ReadonlyArray< [ number, number ] >, from: number, to: number ): boolean {
	let next = from;
	for ( const [ min, max ] of [ ...ranges ].sort( ( a, b ) => a[ 0 ] - b[ 0 ] ) ) if ( min <= next ) next = Math.max( next, max + 1 );
	return next > to;
}

/**
 * Rules only the phone capture learned for a pair of elements.
 *
 * The merged element keeps the desktop capture's segment, so the phone's rules
 * no longer match it. They move to `selector`, or the box would lose the
 * geometry its phone rendering had. A phone rule is left out only where the
 * desktop learned the property at every phone width the rule holds in: a model
 * can start above the switch or skip a stretch of widths. Where the two
 * overlap, the desktop rule's higher specificity keeps it in charge.
 */
export function phoneLearnedRules( desktopHtml: string, mobileHtml: string, switchWidth: number ): ( desktop: cheerio.Cheerio< Element >, mobile: cheerio.Cheerio< Element > ) => ( selector: string ) => string {
	const desktopLearned = learnedDeclarations( desktopHtml );
	const mobileLearned = learnedDeclarations( mobileHtml );
	const learnedFor = ( learned: LearnedDeclarations, element: cheerio.Cheerio< Element > ) => learned.get( element.attr( 'data-blocks-engine-capture-fluid-segment' ) ?? '' ) ?? [];
	return ( desktop, mobile ) => {
		const covering = learnedFor( desktopLearned, desktop );
		const kept = learnedFor( mobileLearned, mobile ).filter( ( { property, media } ) => {
			const [ from, to ] = mediaWidths( media );
			return from <= switchWidth && ! widthsCovered( covering.filter( rule => rule.property === property ).map( rule => mediaWidths( rule.media ) ), from, Math.min( to, switchWidth ) );
		} );
		return ( selector ) => kept.map( ( { property, value, media } ) =>
			`@media(max-width:${ switchWidth }px)${ media ? ` and ${ media }` : '' }{${ selector }{${ property }:${ value }!important}}` ).join( '' );
	};
}

export function hasLearnedTransform( selectors: string[], segment: string | undefined ): boolean {
	return !!segment && selectors.some( selector => selector.includes( `[data-blocks-engine-capture-fluid-segment="${ segment }"]` ) );
}

export function withoutTransform( style: string ): string {
	return inlineDeclarations( style )
		.filter( ( declaration ) => declaration.slice( 0, declaration.indexOf( ':' ) ).trim().toLowerCase() !== 'transform' )
		.join( '; ' );
}

/**
 * Split an inline style attribute into declarations, honouring parentheses and
 * quotes so `url(data:…;base64,…)` stays one declaration.
 */
export function inlineDeclarations( style: string ): string[] {
	const declarations: string[] = [];
	let current = '';
	let depth = 0;
	let quote = '';
	for ( const character of style ) {
		if ( quote ) {
			if ( character === quote ) quote = '';
		} else if ( character === '"' || character === "'" ) quote = character;
		else if ( character === '(' ) depth++;
		else if ( character === ')' && depth > 0 ) depth--;
		else if ( character === ';' && depth === 0 ) {
			if ( current.trim() ) declarations.push( current.trim() );
			current = '';
			continue;
		}
		current += character;
	}
	if ( current.trim() ) declarations.push( current.trim() );
	return declarations;
}

/**
 * An inline style moved into a stylesheet keeps its cascade position by
 * becoming important: inline declarations outrank every normal author rule,
 * and so does an important id rule.
 */
export function importantRule( selector: string, style: string ): string {
	const declarations = inlineDeclarations( style ).map( ( declaration ) =>
		/!\s*important\s*$/i.test( declaration ) ? declaration : `${ declaration }!important`
	);
	return declarations.length > 0 ? `${ selector }{${ declarations.join( ';' ) }}` : '';
}

/** The real `<body>` content of a serialized document, as raw markup. */
function bodyContent( html: string ): string | undefined {
	const { open, close } = documentElementTags( html, 'body' );
	if ( ! open || ! close || close.start < open.end ) return undefined;
	return html.slice( open.end, close.start );
}

/** Raw class tokens of the real `<body>` start tag. */
function bodyClassTokens( html: string ): string[] {
	const attributes = documentElementTags( html, 'body' ).open?.attributes ?? '';
	return ( cheerio.load( `<body${ attributes }></body>` )( 'body' ).attr( 'class' ) ?? '' )
		.split( /\s+/ )
		.filter( Boolean );
}

/**
 * One reconciled viewport pair: a single body that renders both captures at
 * their own widths, plus the correspondence record the receipt reports.
 */
export interface ViewportTreeReconciliation {
	/** The reconciled single body: the desktop tree plus inserted mobile-only subtrees. */
	body: string;
	/** Matched node pairs across the two captures, including the body pair. */
	matchedNodes: number;
	/** Elements only the desktop capture rendered, hidden at or below the switch width. */
	desktopOnlyElements: number;
	/** Elements only the mobile capture rendered, inserted under their matched parent and hidden above it. */
	mobileOnlyElements: number;
	/** Matched elements whose per-viewport presentation was projected into width-scoped rules. */
	projectedElements: number;
	/** Width-scoped rules carrying each viewport's inline presentation. */
	css: string;
	classAliases: Map<string, string>;
	/**
	 * Aliased tokens the desktop tree also carries elsewhere. They are renamed
	 * only where the phone rendering put them, and their phone rules keep the
	 * original selector beside the alias.
	 */
	retainedClassTokens?: ReadonlySet<string>;
	/**
	 * Styled class tokens only the desktop rendering of a matched element
	 * carries, renamed on that element so their rules reach it above the
	 * switch only.
	 */
	desktopClassAliases?: ReadonlyMap<string, string>;
	/** Shared components the phone layout re-parents; node correspondence declines instead of splitting, so it always returns 0. */
	divergedComponents: number;
	/** Elements of a device document that matched nothing in the default: their content and presentation are not in the body. */
	unpairedElements?: number;
	/** Lists the captures order differently, kept in desktop order. */
	reorderedLists?: ReorderedList[];
	/** Which identity signal anchored the match, for the receipt reason. */
	identityBasis: 'ids' | 'content';
}

/** Inert containers whose per-viewport copies carry no content identity. */
const RECONCILE_SKIP = new Set( LIST_ITEM_SKIPPED_TAGS );
const RECONCILE_SKIP_TAGS = [ ...RECONCILE_SKIP ];
const SOURCE_SELECTOR_ATTRIBUTE = 'data-blocks-engine-capture-source-selector';

const SOURCE_REFERENCE_ATTRIBUTES: Record< string, readonly string[] > = {
	a: [ 'href' ],
	area: [ 'href' ],
	img: [ 'src' ],
	video: [ 'src', 'poster' ],
	audio: [ 'src' ],
	iframe: [ 'src' ],
	embed: [ 'src' ],
	object: [ 'data' ],
};

function childNodes( node: AnyNode ): AnyNode[] {
	return 'children' in node ? node.children : [];
}

function childElements( element: Element ): Element[] {
	return childNodes( element ).filter(
		( child ): child is Element => isElementNode( child ) && ! RECONCILE_SKIP.has( child.tagName )
	);
}

function parentOf( element: Element ): Element | undefined {
	const parent = element.parent;
	return parent && isElementNode( parent ) ? parent : undefined;
}

/** The element's own text: its direct text nodes, whitespace-collapsed. */
function ownText( element: Element ): string {
	return childNodes( element )
		.filter( ( child ) => child.type === 'text' )
		.map( ( child ) => child.data ?? '' )
		.join( '' )
		.replace( /\s+/g, ' ' )
		.trim();
}

/** All text an element holds, without inert containers. */
const fullText = ( node: AnyNode ): string => node.type === 'text' ? node.data ?? ''
	: isElementNode( node ) && ! RECONCILE_SKIP.has( node.tagName ) ? childNodes( node ).map( fullText ).join( '' ) : '';

/** Reconcile a runtime-truncated leaf only with positive, equal line evidence. */
export function reconcileTruncatedText( desktop: Element, mobile: Element ): boolean {
	if ( desktop.tagName !== mobile.tagName || childElements( desktop ).length || childElements( mobile ).length ||
		referenceOf( desktop ) !== referenceOf( mobile ) ) return false;
	const d = ownText( desktop );
	const m = ownText( mobile );
	if ( d === m || ! [ d, m ].some( text => /(?:…|\.{3})$/.test( text ) ) ) return false;
	const strip = ( text: string ) => text.replace( /(?:…|\.{3})$/, '' ).trimEnd();
	const left = strip( d );
	const right = strip( m );
	if ( ! left || ! right || ! ( left.startsWith( right ) || right.startsWith( left ) ) ) return false;
	const lines = ( element: Element ): number | undefined => {
		try {
			const [ height, lineHeight ] = JSON.parse( element.attribs[ 'data-blocks-engine-capture-text-lines' ] ?? 'null' );
			if ( ! Number.isFinite( height ) || ! Number.isFinite( lineHeight ) || height <= 0 || lineHeight <= 0 ) return undefined;
			const count = Math.round( height / lineHeight );
			return count > 0 && Math.abs( height - count * lineHeight ) <= 1 ? count : undefined;
		} catch { return undefined; }
	};
	const count = lines( desktop );
	if ( count === undefined || count !== lines( mobile ) ) return false;
	const longest = left.length >= right.length ? left : right;
	for ( const element of [ desktop, mobile ] ) {
		const text = childNodes( element ).find( node => node.type === 'text' );
		if ( text?.type !== 'text' ) return false;
		text.data = longest;
		for ( const other of childNodes( element ) ) if ( other !== text && other.type === 'text' ) other.data = '';
		// Ordinary inline CSS follows the existing portable/WordPress style path.
		const clampProperties = new Set( [ 'display', '-webkit-box-orient', '-webkit-line-clamp', 'overflow' ] );
		const style = inlineDeclarations( element.attribs.style ?? '' ).filter( declaration =>
			! clampProperties.has( declaration.split( ':' )[ 0 ]!.trim().toLowerCase() ) );
		element.attribs.style = [ ...style, 'display:-webkit-box', '-webkit-box-orient:vertical', `-webkit-line-clamp:${ count }`, 'overflow:hidden' ].join( ';' );
		delete element.attribs[ 'data-blocks-engine-capture-text-lines' ];
	}
	return true;
}

/**
 * One text run both captures render with the same words but different hard
 * line breaks (a builder that bakes each viewport's wrapping into `<br>`s,
 * bare or one line per inline wrapper) becomes one run: a break both captures
 * place stays, and a break only one places renders only on that side of the
 * switch (a hidden `<br>` breaks nothing, and the space beside it keeps the
 * words apart). Applies only when every word sits in an identically
 * attributed inline wrapper on both sides (or in none), each holding nothing
 * but single-spaced text and `<br>`s, so neither formatting nor authored
 * whitespace changes meaning. Mutates `desktop`, the copy that ships.
 */
export function mergeViewportLineBreaks( desktop: Element, mobile: Element ): boolean {
	type Token = { word?: string; br?: Element; key: string; wrapper?: Element };
	const wrapperKey = ( element: Element ) => JSON.stringify( [ element.tagName, Object.entries( element.attribs ).filter( ( [ name ] ) => ! name.startsWith( 'data-blocks-engine-' ) ).sort() ] );
	const tokens = ( element: Element ): Token[] | undefined => {
		const out: Token[] = [];
		const read = ( node: AnyNode, wrapper: Element | undefined ): boolean => {
			const key = wrapper ? wrapperKey( wrapper ) : '';
			if ( node.type === 'text' ) {
				const data = node.data ?? '';
				if ( /[^\S ]| {2}/.test( data ) ) return false;
				for ( const word of data.split( ' ' ) ) if ( word ) out.push( { word, key, wrapper } );
				return true;
			}
			if ( ! isElementNode( node ) ) return false;
			if ( node.tagName === 'br' ) {
				out.push( { br: node, key, wrapper } );
				return true;
			}
			// One level of inline wrapper; nested formatting is not modelled.
			return ! wrapper && childNodes( node ).every( child => read( child, node ) );
		};
		if ( ! childNodes( element ).every( child => read( child, undefined ) ) ) return undefined;
		// Leading/trailing whitespace and blank lines are layout this run does not model.
		const edges = childNodes( element ).map( child => child.type === 'text' ? child.data ?? '' : isElementNode( child ) ? 'x' : '' ).join( '' );
		if ( /^ | $/.test( edges ) || ! out[ 0 ]?.word || ! out.at( -1 )?.word || out.some( ( token, index ) => token.br && out[ index + 1 ]?.br ) ) return undefined;
		return out;
	};
	// Words, and the break (if any) after each one.
	const lines = ( list: Token[] ) => {
		const words: Token[] = [], breaks: Array< Token | undefined > = [];
		for ( const token of list ) {
			if ( token.br ) breaks[ words.length - 1 ] = token;
			else words.push( token );
		}
		return { words, breaks };
	};
	if ( desktop.tagName !== mobile.tagName ) return false;
	const left = tokens( desktop ), right = tokens( mobile );
	if ( ! left || ! right || ! left.some( token => token.br ) && ! right.some( token => token.br ) ) return false;
	const d = lines( left ), m = lines( right );
	if ( d.words.length !== m.words.length || d.words.some( ( token, index ) => token.word !== m.words[ index ]!.word || token.key !== m.words[ index ]!.key ) ) return false;
	if ( d.words.every( ( _token, index ) => Boolean( d.breaks[ index ] ) === Boolean( m.breaks[ index ] ) ) ) return false;
	const $ = cheerio.load( '', null, false );
	// Consecutive tokens with one wrapper key share one wrapper: the desktop's
	// own wrappers in order, then copies that observed no capture box.
	const merged: Array< { key: string; wrapper?: Element; html: string } > = [];
	const push = ( key: string, wrapper: Element | undefined, html: string ) => {
		const last = merged.at( -1 );
		if ( last && last.key === key ) last.html += html;
		else merged.push( { key, wrapper, html } );
	};
	const escape = ( text: string ) => $( '<i>' ).text( text ).html() ?? '';
	d.words.forEach( ( token, index ) => {
		push( token.key, token.wrapper, escape( token.word! ) );
		if ( index === d.words.length - 1 ) return;
		const desktopBreak = d.breaks[ index ], mobileBreak = m.breaks[ index ];
		if ( desktopBreak && mobileBreak ) { push( desktopBreak.key, desktopBreak.wrapper, $.html( desktopBreak.br! ) ); return; }
		push( token.key, token.wrapper, ' ' );
		const only = desktopBreak ?? mobileBreak;
		if ( only ) push( only.key, only.wrapper, $.html( $( only.br! ).clone().addClass( desktopBreak ? RESPONSIVE_DESKTOP_ONLY_CLASS : RESPONSIVE_MOBILE_ONLY_CLASS ) ) );
	} );
	const reused = new Set< Element >();
	$( desktop ).html( merged.map( ( { wrapper, html } ) => {
		if ( ! wrapper ) return html;
		const copy = $( wrapper ).clone().html( html );
		if ( reused.has( wrapper ) || ! $( desktop ).children().toArray().includes( wrapper ) ) copy.removeAttr( 'data-blocks-engine-node-id' );
		reused.add( wrapper );
		return $.html( copy );
	} ).join( '' ) );
	return true;
}

/** Absolute spellings compare canonically; relative references stay literal. */
/**
 * A script-owned trigger: an empty fragment (`#`, or `…#` once a document base
 * resolved it) or `javascript:void(0)`. Builders spell the same trigger
 * differently per viewport, so it carries no destination identity.
 */
const INERT_REFERENCE = /^(?:[^#]*#|javascript:\s*(?:void\s*\(?\s*0\s*\)?)?\s*;?)$/i;

function canonicalReference( value: string ): string {
	if ( INERT_REFERENCE.test( value ) ) return '';
	if ( ! /^https?:\/\//i.test( value ) ) return value;
	try {
		return new URL( value ).href;
	} catch {
		return value;
	}
}

/**
 * Resolved navigation or media identity, or '' when the element carries none.
 * An image is the resource its `src` names: `srcset` lists renditions a source
 * runtime may pick per viewport (Blogger writes `=w1600` on one capture and
 * `=s1600` on the other), so it only names the image when there is no `src`.
 */
export function referenceOf( element: Element ): string {
	if ( element.tagName === 'img' && ! ( element.attribs?.src ?? '' ).trim() ) {
		return canonicalReference( ( element.attribs?.srcset ?? '' ).trim() );
	}
	const attributes = SOURCE_REFERENCE_ATTRIBUTES[ element.tagName ];
	if ( ! attributes ) return '';
	const values = attributes
		.map( ( attribute ) => ( element.attribs?.[ attribute ] ?? '' ).trim() )
		.filter( Boolean );
	return values.map( canonicalReference ).filter( Boolean ).join( '|' );
}

/** Rendered text of a subtree, whitespace-collapsed; inert containers say nothing. */
function textContent( node: AnyNode ): string {
	if ( node.type === 'text' ) return ( node as { data?: string } ).data ?? '';
	if ( isElementNode( node ) && RECONCILE_SKIP.has( node.tagName ) ) return '';
	return childNodes( node ).map( textContent ).join( ' ' );
}

/**
 * Which capture rendered a paired link as a placeholder, or undefined.
 *
 * An `a` without `href` is a placeholder for where a link would otherwise be
 * (HTML). Paired by identity with the same control carrying a destination, it
 * is that control before its runtime filled it in (a widget hydrating after one
 * capture serialized it), not a second destination: the linked rendering is
 * the control at both widths. A placeholder that says something the linked
 * rendering does not is different content and keeps its own identity.
 */
export function placeholderLinkSide( desktop: Element, mobile: Element ): 'desktop' | 'mobile' | undefined {
	if ( desktop.tagName !== 'a' || mobile.tagName !== 'a' ) return undefined;
	const linked = ( element: Element ) => element.attribs?.href !== undefined;
	if ( linked( desktop ) === linked( mobile ) ) return undefined;
	const [ placeholder, link ] = linked( desktop ) ? [ mobile, desktop ] : [ desktop, mobile ];
	const words = ( element: Element ) => textContent( element ).replace( /\s+/g, ' ' ).trim();
	if ( ! words( link ).includes( words( placeholder ) ) ) return undefined;
	return placeholder === desktop ? 'desktop' : 'mobile';
}

/**
 * The content-identity key of an element: what it says (its own text), which
 * media it carries, or — for a link — where it goes and what it says. An
 * element without any of these (a bare container) has no content identity and
 * pairs through its matched children instead.
 */
function keyOf( element: Element ): string | undefined {
	const tag = element.tagName;
	if ( RECONCILE_SKIP.has( tag ) ) return undefined;
	if ( tag === 'a' || tag === 'area' ) {
		const href = ( element.attribs?.href ?? '' ).trim();
		if ( href ) return `a|${ canonicalReference( href ) }|${ ownText( element ) }`;
	}
	const media = referenceOf( element );
	if ( media ) return `m|${ tag }|${ media }`;
	const text = ownText( element );
	return text ? `t|${ tag }|${ text }` : undefined;
}

interface ContentKeys {
	keys: Map< string, Element >;
}

/**
 * Content keys of one body. A key two or more elements carry names a repeated
 * component, not one node, so like a runtime id it pairs nothing; those
 * elements pair positionally under a matched parent instead.
 */
function collectKeys( body: Element ): ContentKeys {
	const all = new Map< string, Element >();
	const repeated = new Set< string >();
	const visit = ( element: Element ): void => {
		const key = keyOf( element );
		if ( key ) {
			if ( all.has( key ) ) repeated.add( key );
			else all.set( key, element );
		}
		for ( const child of childElements( element ) ) visit( child );
	};
	visit( body );
	for ( const key of repeated ) all.delete( key );
	return { keys: all };
}

/** Selectors that depend on an element's siblings, as `:first-child` and `.card + .card` do. */
function siblingSelectors( html: string ): string[] {
	const selectors = new Set< string >();
	for ( const [ , css ] of html.matchAll( /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi ) ) {
		try {
			postcss.parse( css ?? '' ).walkRules( rule => {
				for ( const selector of rule.selectors ) if ( /[+~](?!=)|:(?:first|last|only|nth)-/i.test( selector ) ) selectors.add( selector.replace( /::[\w-]+|:(?:before|after)\b/gi, '' ) );
			} );
		} catch { /* Invalid CSS selects nothing. */ }
	}
	return [ ...selectors ];
}

/** Whether placing the other capture's items in a list changes which selectors its own elements match. */
function siblingRulesChange( $: cheerio.CheerioAPI, list: Element, counterparts: ReadonlyMap< Element, Element >, foreign: Element[], selectors: string[] ): boolean {
	const own = new Set< unknown >( $( list ).find( '*' ).toArray() );
	const matched = () => selectors.map( selector => {
		try { return $( selector ).toArray().filter( node => own.has( node ) ); } catch { return []; }
	} );
	const before = matched();
	const placed = foreign.map( element => {
		const siblings = childElements( parentOf( element )! );
		const next = siblings.slice( siblings.indexOf( element ) + 1 ).map( node => counterparts.get( node ) ).find( node => node !== undefined && parentOf( node ) === list );
		const copy = $( element ).clone();
		if ( next ) $( next ).before( copy );
		else $( list ).append( copy );
		return copy;
	} );
	const after = matched();
	for ( const copy of placed ) copy.remove();
	return before.some( ( nodes, index ) => nodes.length !== after[ index ]!.length || nodes.some( ( node, at ) => node !== after[ index ]![ at ] ) );
}

/**
 * Reconciles two responsive captures into one body by node correspondence.
 *
 * Elements pair when their text and media identity matches and is unique in
 * each document; the parents of matched nodes pair along with them while both
 * sides agree, which is what gives a phone-only menu toggle its home inside
 * the merged header. Under each matched pair, remaining children pair in
 * document order when their identity agrees, and otherwise ship for one width
 * only: desktop-only elements stay with width-scoped visibility, mobile-only
 * elements are inserted under their matched parent with it. Reordered
 * identity-matched siblings keep desktop order. Matched nodes
 * carry their per-viewport presentation as width-scoped rules — inline styles,
 * mobile-only class tokens (aliased so they cannot meet desktop rules) and
 * image `sizes`. Any disagreement correspondence cannot settle — nesting that
 * differs, a phone-only wrapper around content from several parents, an inserted id the
 * merged tree already uses — returns undefined so the caller keeps both
 * documents. Requires at least one content-identity anchor: without one the
 * captures carry different content, and `dual-structural` is the honest
 * outcome.
 */
export function correspondenceMerge(
	desktopHtml: string,
	mobileHtml: string,
	switchWidth: number,
	preserveFieldIds?: ReadonlySet< string >
): ViewportTreeReconciliation | undefined {
	const desktopBody = bodyContent( desktopHtml );
	const mobileBody = bodyContent( mobileHtml );
	if ( desktopBody === undefined || mobileBody === undefined ) return undefined;
	const learnedTransforms = learnedTransformSelectors( desktopHtml );
	const phoneLearned = phoneLearnedRules( desktopHtml, mobileHtml, switchWidth );
	const $d = cheerio.load( `<body>${ desktopBody }</body>` );
	const $m = cheerio.load( `<body>${ mobileBody }</body>` );
	const bodyD = $d( 'body' ).get( 0 );
	const bodyM = $m( 'body' ).get( 0 );
	if ( ! bodyD || ! bodyM ) return undefined;

	const desktopToMobile = new Map< Element, Element >();
	const mobileToDesktop = new Map< Element, Element >();
	const protectedField = ( node: Element ) => preserveFieldIds?.has( node.tagName === 'label' ? node.attribs.for : node.attribs.id );
	const pair = ( desktopElement: Element, mobileElement: Element ): boolean => {
		if ( desktopToMobile.has( desktopElement ) || mobileToDesktop.has( mobileElement ) ) return false;
		if ( protectedField( desktopElement ) || protectedField( mobileElement ) ) return false;
		// Children can establish a container correspondence, but must not erase
		// that container's own destination (including viewport-specific bases).
		if ( referenceOf( desktopElement ) !== referenceOf( mobileElement ) ) return false;
		desktopToMobile.set( desktopElement, mobileElement );
		mobileToDesktop.set( mobileElement, desktopElement );
		return true;
	};

	// Seed: unique content identity in both documents. Without one anchor the
	// two captures carry different content, and one tree would be a guess.
	let anchors = 0;
	const desktopKeys = collectKeys( bodyD );
	const mobileKeys = collectKeys( bodyM );
	for ( const [ key, desktopElement ] of desktopKeys.keys ) {
		const mobileElement = mobileKeys.keys.get( key );
		if ( mobileElement && pair( desktopElement, mobileElement ) ) anchors++;
	}
	if ( anchors === 0 ) return undefined;
	pair( bodyD, bodyM );

	// Grow: the parents of matched nodes pair while both sides agree on the
	// match. This is what pairs the containers — a header, a nav, a main —
	// whose own content is only the matched children they hold.
	for ( let grown = true; grown; ) {
		grown = false;
		const proposalsD = new Map< Element, Set< Element > >();
		const proposalsM = new Map< Element, Set< Element > >();
		for ( const [ desktopElement, mobileElement ] of desktopToMobile ) {
			const pd = parentOf( desktopElement );
			const pm = parentOf( mobileElement );
			if ( ! pd || ! pm ) continue;
			( proposalsD.get( pd ) ?? proposalsD.set( pd, new Set() ).get( pd )! ).add( pm );
			( proposalsM.get( pm ) ?? proposalsM.set( pm, new Set() ).get( pm )! ).add( pd );
		}
		for ( const [ pd, candidates ] of proposalsD ) {
			if ( candidates.size !== 1 ) continue;
			const [ pm ] = [ ...candidates ];
			if ( ( proposalsM.get( pm! )?.size ?? 0 ) !== 1 ) continue;
			if ( pd!.tagName !== pm!.tagName ) continue;
			if ( pair( pd!, pm! ) ) grown = true;
		}
	}

	// Fill: under every matched pair, pair the remaining children in document
	// order when their identity agrees. One-sided children become width-scoped
	// visibility on the tree; a mismatch correspondence cannot settle declines
	// the merge.
	const mobileOnlyInsertions: Array< { parent: Element; element: Element; before?: Element } > = [];
	const reorderedLists: ReorderedList[] = [];
	let declined = false;
	// Elements still holding a matched descendant, one set per side. Computed
	// once: a node hanging under an unmatched element never gains a matched
	// descendant during the fill, so what wraps here is what wraps everywhere.
	const wrapsMatched = ( body: Element, matched: Map< Element, unknown > ): Set< Element > => {
		const wraps = new Set< Element >();
		const visit = ( element: Element ): boolean => {
			let holds = matched.has( element );
			for ( const child of childElements( element ) ) if ( visit( child ) ) holds = true;
			if ( holds && element !== body ) wraps.add( element );
			return holds;
		};
		visit( body );
		return wraps;
	};
	const desktopWraps = wrapsMatched( bodyD, desktopToMobile );
	const mobileWraps = wrapsMatched( bodyM, mobileToDesktop );
	/** Text and media identity, ignoring classes and presentation attributes. */
	const sameIdentity = ( d: Element, m: Element ): boolean =>
		d.tagName === m.tagName && ownText( d ) === ownText( m ) && referenceOf( d ) === referenceOf( m );

	// A script that runs only on phones wraps a container's children in an
	// element of its own (a sliding menu track). The wrapper joins the tree
	// around the desktop children it holds and keeps its box on phones only.
	// A script moves the source's own elements inside a component both captures
	// identify, so they keep their classes; a phone layout built from other
	// elements (#1407), or equal text under an anonymous parent, still declines.
	let phoneWrappers = 0;
	const adoptPhoneWrapper = ( pd: Element, pm: Element ): void => {
		if ( ! isStableIdentityId( pd.attribs.id ?? '' ) || pd.attribs.id !== pm.attribs.id ) return;
		const dKids = childElements( pd );
		for ( const wrapper of childElements( pm ) ) {
			if ( mobileToDesktop.has( wrapper ) || ! mobileWraps.has( wrapper ) ) continue;
			if ( ( wrapper.tagName !== 'div' && wrapper.tagName !== 'span' ) || wrapper.attribs.id || ownText( wrapper ) || referenceOf( wrapper ) ) continue;
			const held = childElements( wrapper ).flatMap( node => mobileToDesktop.get( node ) ?? [] );
			if ( held.some( node => [ 'class', 'id' ].some( name => node.attribs[ name ] !== desktopToMobile.get( node )!.attribs[ name ] ) ) ) continue;
			const start = dKids.indexOf( held[ 0 ] );
			if ( start < 0 || held.some( ( node, offset ) => dKids[ start + offset ] !== node ) ) continue;
			// Captured interactions address desktop nodes by position, which the
			// wrapper changes for everything under this parent.
			for ( const node of $d( pd ).find( '*' ).toArray().filter( isElementNode ) ) {
				if ( node.attribs.id || node.attribs[ SOURCE_SELECTOR_ATTRIBUTE ] ) continue;
				node.attribs[ SOURCE_SELECTOR_ATTRIBUTE ] = positionalSelectorPath( node, { stop: bodyD, prefix: 'body > ', index: 'if-repeated', unindexedTags: RECONCILE_SKIP_TAGS } );
			}
			const copy = $d( `<${ wrapper.tagName }>` ) as cheerio.Cheerio< Element >;
			copy.attr( Object.fromEntries( Object.entries( wrapper.attribs ).filter( ( [ name ] ) => name !== 'class' && name !== 'style' ) ) );
			if ( wrapper.attribs[ NODE_ID_ATTRIBUTE ] ) copy.attr( NODE_ID_ATTRIBUTE, `mobile:${ wrapper.attribs[ NODE_ID_ATTRIBUTE ] }` );
			copy.addClass( RESPONSIVE_MOBILE_GROUP_CLASS );
			$d( held[ 0 ] ).before( copy );
			copy.append( held );
			pair( copy.get( 0 )!, wrapper );
			phoneWrappers++;
			return;
		}
	};

	/** Lists whose one-sided items were kept apart by the shared items between them. */
	const splitLists = new Set< Element >();
	const reconcileChildren = ( pd: Element, pm: Element ): void => {
		adoptPhoneWrapper( pd, pm );
		const dKids = childElements( pd );
		const mKids = childElements( pm );
		// Keep desktop order for siblings the captures list in another order.
		// Only matches established by content anchors (or their ancestry) count;
		// positional fill never pairs siblings of a reordered list.
		let reordered = false;
		let cursor = -1;
		for ( const dKid of dKids ) {
			const mKid = desktopToMobile.get( dKid );
			if ( mKid === undefined ) continue;
			const index = mKids.indexOf( mKid );
			if ( index < 0 ) {
				declined = true;
				return;
			}
			if ( index <= cursor ) reordered = true;
			cursor = index;
		}
		if ( reordered ) {
			// Matches are one-to-one and each matched child was found under pm. An
			// item only one capture lists ships for its own width, unless it holds
			// content the other capture placed elsewhere.
			declined = dKids.some( dKid => {
				const mKid = desktopToMobile.get( dKid );
				return mKid ? ! sameIdentity( dKid, mKid ) : desktopWraps.has( dKid );
			} ) || mKids.some( mKid => ! mobileToDesktop.has( mKid ) && mobileWraps.has( mKid ) );
			if ( declined ) return;
			reorderedLists.push( { maxWidth: switchWidth, phoneOrder: mKids.map( item => listItemDigest( fullText( item ) ) ) } );
			// Phone order is gone here. Inside the list, a hidden phone item leaves
			// desktop first-child, last-child and sibling spacing rules alone.
			const before = dKids.at( -1 );
			for ( const element of mKids ) if ( ! mobileToDesktop.has( element ) ) mobileOnlyInsertions.push( { parent: pd, element, before } );
			return;
		}
		// How many matched siblings come before each child. Children with another
		// count lie on different sides of a shared sibling, so they are not the
		// same item: fusing them would move one capture's content past it.
		const placesOf = ( kids: Element[], matched: Set< Element > ): Map< Element, number > => {
			let place = 0;
			return new Map( kids.map( kid => [ kid, matched.has( kid ) ? place++ : place ] ) );
		};
		const matchedKids = dKids.filter( dKid => desktopToMobile.has( dKid ) );
		const dPlaces = placesOf( dKids, new Set( matchedKids ) );
		const mPlaces = placesOf( mKids, new Set( matchedKids.map( dKid => desktopToMobile.get( dKid )! ) ) );
		let i = 0;
		let j = 0;
		while ( i < dKids.length || j < mKids.length ) {
			while ( i < dKids.length && desktopToMobile.has( dKids[ i ] ) ) i++;
			while ( j < mKids.length && mobileToDesktop.has( mKids[ j ] ) ) j++;
			if ( i >= dKids.length ) {
				for ( ; j < mKids.length; j++ ) {
					// The tail can still contain seeded matches after a phone-only
					// sibling. They keep their identity, never become inserted islands.
					if ( mobileToDesktop.has( mKids[ j ] ) ) continue;
					if ( mobileWraps.has( mKids[ j ] ) ) { declined = true; return; }
					mobileOnlyInsertions.push( { parent: pd, element: mKids[ j ] } );
				}
				return;
			}
			if ( j >= mKids.length ) return; // remaining desktop children are one-sided; the classification pass marks them
			const dKid = dKids[ i ];
			const mKid = mKids[ j ];
			const offset = dPlaces.get( dKid )! - mPlaces.get( mKid )!;
			// A wrapper of shared content cannot ship once per viewport, so it still pairs.
			const apart = offset !== 0 && ! desktopWraps.has( dKid ) && ! mobileWraps.has( mKid );
			if ( apart && sameIdentity( dKid, mKid ) ) splitLists.add( pd );
			if ( ! apart && ! protectedField( dKid ) && ! protectedField( mKid ) && ( sameIdentity( dKid, mKid ) || reconcileTruncatedText( dKid, mKid ) ) ) {
				pair( dKid, mKid );
				i++;
				j++;
				continue;
			}
			// A phone-only wrapper still holding matched content cannot be
			// reproduced on the tree without duplicating that content.
			if ( mobileWraps.has( mKid ) ) {
				declined = true;
				return;
			}
			// A desktop-only wrapper holding matched content keeps rendering at
			// every width; hiding it would hide the content it wraps.
			if ( desktopWraps.has( dKid ) ) {
				i++;
				continue;
			}
			if ( offset < 0 || ( offset === 0 && dKids.length - i > mKids.length - j ) ) {
				i++;
				continue;
			}
			if ( offset > 0 || dKids.length - i < mKids.length - j ) {
				mobileOnlyInsertions.push( { parent: pd, element: mKid } );
				j++;
				continue;
			}
			// Equal remaining runs and no shared identity: neither side names the
			// other, so both ship, each for its own width.
			mobileOnlyInsertions.push( { parent: pd, element: mKid } );
			i++;
			j++;
		}
	};

	const processed = new Set< Element >();
	for ( let progress = true; progress && ! declined; ) {
		progress = false;
		for ( const [ desktopElement, mobileElement ] of [ ...desktopToMobile ] ) {
			if ( declined ) break;
			if ( processed.has( desktopElement ) ) continue;
			processed.add( desktopElement );
			reconcileChildren( desktopElement, mobileElement );
			progress = true;
		}
	}
	if ( declined ) return undefined;

	/** Ships a matched element, and everything matched in it, once per viewport. */
	const shipPerViewport = ( desktopElement: Element, mobileElement: Element ): boolean => {
		const parent = mobileToDesktop.get( parentOf( mobileElement )! );
		if ( ! parent ) return false;
		for ( const node of [ desktopElement, ...$d( desktopElement ).find( '*' ).toArray().filter( isElementNode ) ] ) {
			const counterpart = desktopToMobile.get( node );
			if ( counterpart ) mobileToDesktop.delete( counterpart );
			desktopToMobile.delete( node );
			desktopWraps.delete( node );
			// Phone-only content placed inside it already lives in the phone copy.
			for ( let index = mobileOnlyInsertions.length - 1; index >= 0; index-- ) if ( mobileOnlyInsertions[ index ].parent === node ) mobileOnlyInsertions.splice( index, 1 );
		}
		mobileOnlyInsertions.push( { parent, element: mobileElement } );
		return true;
	};

	// A hidden item still counts as a sibling. Where that would change which
	// rules a shared item meets (`.card + .card`), the list ships per viewport.
	for ( const list of splitLists ) {
		const phoneList = desktopToMobile.get( list );
		if ( ! phoneList || $m( phoneList ).find( '[id]' ).addBack( '[id]' ).length ) continue;
		const inserted = new Set( mobileOnlyInsertions.filter( ( { parent } ) => parent === list ).map( ( { element } ) => element ) );
		if ( siblingRulesChange( $d, list, mobileToDesktop, childElements( phoneList ).filter( kid => inserted.has( kid ) ), siblingSelectors( desktopHtml ) ) ||
			siblingRulesChange( $m, phoneList, desktopToMobile, childElements( list ).filter( kid => ! desktopToMobile.has( kid ) ), siblingSelectors( mobileHtml ) ) ) shipPerViewport( list, phoneList );
	}

	// One element replays one scroll entrance. When the captures switch it
	// between different classes, it ships once per viewport, each with its own.
	for ( const [ desktopElement, mobileElement ] of [ ...desktopToMobile ] ) {
		if ( ! desktopToMobile.has( desktopElement ) ) continue;
		if ( ! entrancePosesDiffer( desktopElement.attribs, mobileElement.attribs ) ) {
			const entrance = adoptableEntrance( desktopElement.attribs, mobileElement.attribs );
			if ( entrance !== undefined ) desktopElement.attribs[ VIEWPORT_ENTRANCE_ATTRIBUTE ] = entrance;
			continue;
		}
		if ( ! shipPerViewport( desktopElement, mobileElement ) ) return undefined;
	}
	/** Shows an element at one viewport only, also while its entrance replays. */
	const showOnly = ( node: cheerio.Cheerio< Element >, token: string ): void => {
		node.addClass( token );
		const entrance = node.attr( VIEWPORT_ENTRANCE_ATTRIBUTE );
		if ( entrance !== undefined ) node.attr( VIEWPORT_ENTRANCE_ATTRIBUTE, entranceWithClass( entrance, token ) );
	};

	// Class aliases: a class token only the mobile capture rendered must not
	// meet desktop rules in the merged DOM, so it travels under an alias the
	// mobile stylesheet is rewritten to.
	const classAliases = new Map< string, string >();
	const retainedClassTokens = new Set< string >();
	const desktopClassTokens = new Set< string >();
	$d( '[class]' ).each( ( _index, node ) => {
		if ( ! isElementNode( node ) ) return;
		( node.attribs?.class ?? '' ).split( /\s+/ ).filter( Boolean ).forEach( ( token ) => desktopClassTokens.add( token ) );
	} );
	const aliasClass = ( token: string ): string => {
		if ( desktopClassTokens.has( token ) ) retainedClassTokens.add( token );
		const alias = classAliases.get( token ) ?? `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }class-${ createHash( 'sha256' ).update( token ).digest( 'hex' ).slice( 0, 12 ) }`;
		classAliases.set( token, alias );
		return alias;
	};
	const desktopBodyClasses = new Set( bodyClassTokens( desktopHtml ) );
	for ( const token of bodyClassTokens( mobileHtml ) ) {
		if ( desktopBodyClasses.has( token ) ) continue;
		aliasClass( token );
	}

	// Desktop-only: every unmatched element that holds no matched descendant,
	// hidden at or below the switch width. A wrapper still holding matched
	// descendants keeps rendering at every width.
	let desktopOnlyElements = 0;
	for ( const node of $d( 'body *' ).toArray() ) {
		if ( ! isElementNode( node ) ) continue;
		if ( RECONCILE_SKIP.has( node.tagName ) ) continue;
		if ( desktopToMobile.has( node ) || desktopWraps.has( node ) ) continue;
		showOnly( $d( node ), RESPONSIVE_DESKTOP_ONLY_CLASS );
		desktopOnlyElements++;
	}

	// Refuse a new id conflict, but retain duplicates the phone source already
	// authors (for example a cloned menu). Never rename source identities.
	const desktopIdValues = new Set< string >();
	for ( const node of $d( '[id]' ).toArray() ) {
		if ( ! isElementNode( node ) ) continue;
		const id = node.attribs?.id ?? '';
		if ( id ) desktopIdValues.add( id );
	}
	const mobileIdCounts = new Map<string, number>();
	$m( '[id]' ).each( ( _, node ) => {
		const id = $m( node ).attr( 'id' );
		if ( id ) mobileIdCounts.set( id, ( mobileIdCounts.get( id ) ?? 0 ) + 1 );
	} );
	const carriesUsedId = ( element: Element ): boolean => {
		const id = element.attribs?.id ?? '';
		if ( id && desktopIdValues.has( id ) && ( mobileIdCounts.get( id ) ?? 0 ) < 2 ) return true;
		return childElements( element ).some( carriesUsedId );
	};
	const insertions: Array< { parent: Element; before?: Element; html: string } > = [];
	for ( const insertion of mobileOnlyInsertions ) {
		if ( carriesUsedId( insertion.element ) ) return undefined;
		// Preserve the phone capture's address before insertion changes sibling
		// indexes. Interaction adoption must find this source panel, not synthesize
		// a second copy when the desktop ancestry has a different shape.
		for ( const node of [ insertion.element, ...$m( insertion.element ).find( '*' ).toArray().filter( isElementNode ) ] ) {
			if ( node.attribs.id ) continue;
			$m( node ).attr( SOURCE_SELECTOR_ATTRIBUTE, positionalSelectorPath( node, { stop: bodyM, prefix: 'body > ', index: 'if-repeated', unindexedTags: RECONCILE_SKIP_TAGS } ) );
		}
		showOnly( $m( insertion.element ), RESPONSIVE_MOBILE_ONLY_CLASS );
		// Raw sibling indexes include viewport-only and inert nodes. Anchor to
		// the next corresponding sibling instead, preserving the phone order.
		const siblings = childElements( parentOf( insertion.element )! );
		const following = siblings.slice( siblings.indexOf( insertion.element ) + 1 );
		const before = insertion.before ?? following.map( node => mobileToDesktop.get( node ) )
			.find( node => node !== undefined && parentOf( node ) === insertion.parent );
		insertions.push( {
			parent: insertion.parent,
			before,
			html: $m.html( insertion.element ) ?? '',
		} );
	}
	for ( const insertion of insertions ) {
		if ( insertion.before ) $d( insertion.before ).before( insertion.html );
		else $d( insertion.parent ).append( insertion.html );
	}

	// One element now serves both viewports, but each capture rendered it with
	// its own presentation. Project every difference into width-scoped rules
	// instead of keeping only the desktop's. Class tokens union (each capture's
	// class rules are already scoped to its side of the switch), and an image's
	// `sizes` answers per viewport.
	const desktopRules: string[] = [];
	const mobileRules: string[] = [];
	const learnedPhoneRules: string[] = [];
	let projectedElements = 0;
	const idCounts = new Map< string, number >();
	for ( const node of $d( '[id]' ).toArray() ) {
		if ( ! isElementNode( node ) ) continue;
		const id = node.attribs?.id ?? '';
		if ( ! isStableIdentityId( id ) ) continue;
		idCounts.set( id, ( idCounts.get( id ) ?? 0 ) + 1 );
	}
	const project = ( d: cheerio.Cheerio< Element >, m: cheerio.Cheerio< Element > ): void => {
		let projected = false;
		const desktopStyle = d.attr( 'style' ) ?? '';
		const mobileStyle = m.attr( 'style' ) ?? '';
		const restyled = desktopStyle.trim() !== mobileStyle.trim();
		const learnedRules = phoneLearned( d, m );
		// Learning strips the inline value it models, so equal inline styles can
		// still hide geometry only the phone rules carry.
		if ( restyled || learnedRules( '' ) ) {
			const desktopSegment = d.attr( 'data-blocks-engine-capture-fluid-segment' );
			const projectedMobileStyle = hasLearnedTransform( learnedTransforms, desktopSegment )
				? withoutTransform( mobileStyle )
				: mobileStyle;
			const id = d.attr( 'id' );
			let selector: string;
			if ( id && isStableIdentityId( id ) && idCounts.get( id ) === 1 ) selector = `#${ id }`;
			else {
				// Equal hooks must project equal rules, independent of document order.
				const hook = `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }${ createHash( 'sha256' )
					.update( JSON.stringify( [ switchWidth, desktopStyle, projectedMobileStyle, ...( learnedRules( '' ) ? [ learnedRules( '' ) ] : [] ) ] ) )
					.digest( 'hex' )
					.slice( 0, 12 ) }`;
				d.addClass( hook );
				selector = `.${ hook }`;
			}
			const property = ( declaration: string ) =>
				declaration.slice( 0, declaration.indexOf( ':' ) ).trim().toLowerCase();
			const desktopDeclarations = inlineDeclarations( desktopStyle );
			const mobileProperties = new Set( inlineDeclarations( projectedMobileStyle ).map( property ) );
			// The desktop inline style stays where the reference viewport reads it
			// when mobile restates every property it sets; otherwise it would leak
			// onto phones, so both sides move into width-scoped rules.
			const keepsInline = ! restyled || (
				! /!\s*important/i.test( desktopStyle ) &&
				desktopDeclarations.every( ( declaration ) => mobileProperties.has( property( declaration ) ) ) );
			if ( ! keepsInline ) {
				const desktopRule = importantRule( selector, desktopStyle );
				if ( desktopRule ) desktopRules.push( desktopRule );
				d.removeAttr( 'style' );
			}
			const mobileRule = restyled ? importantRule( selector, projectedMobileStyle ) : '';
			if ( mobileRule ) mobileRules.push( mobileRule );
			const learnedRule = learnedRules( selector );
			if ( learnedRule ) learnedPhoneRules.push( learnedRule );
			projected = true;
		}
		const desktopClasses = ( d.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
		// Insertion markers are assembly-owned visibility, not source state.
		const mobileClasses = ( m.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( token => Boolean( token ) && token !== RESPONSIVE_MOBILE_ONLY_CLASS && token !== RESPONSIVE_DESKTOP_ONLY_CLASS );
		const missing = mobileClasses.filter( ( token ) => ! desktopClasses.includes( token ) );
		if ( missing.length > 0 ) {
			d.attr( 'class', [ ...desktopClasses, ...missing.map( aliasClass ) ].join( ' ' ) );
			projected = true;
		}
		const desktopSizes = d.attr( 'sizes' );
		const mobileSizes = m.attr( 'sizes' );
		if ( desktopSizes && mobileSizes && desktopSizes !== mobileSizes ) {
			d.attr( 'sizes', `(max-width:${ switchWidth }px) ${ mobileSizes }, ${ desktopSizes }` );
			projected = true;
		}
		if ( projected ) projectedElements++;
	};
	for ( const [ desktopElement, mobileElement ] of desktopToMobile ) {
		project( $d( desktopElement ), $m( mobileElement ) );
	}
	$d( '[class]' ).each( ( _index, node ) => {
		const element = $d( node );
		element.attr(
			'class',
			( element.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean ).map( ( token ) => retainedClassTokens.has( token ) && element.closest( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length === 0 ? token : classAliases.get( token ) ?? token ).join( ' ' )
		);
	} );
	if ( phoneWrappers > 0 ) desktopRules.push( `.${ RESPONSIVE_MOBILE_GROUP_CLASS }{display:contents!important}` );
	const css =
		( desktopRules.length > 0
			? `@media(min-width:${ switchWidth + 1 }px){${ desktopRules.join( '' ) }}`
			: '' ) +
		( mobileRules.length > 0 ? `@media(max-width:${ switchWidth }px){${ mobileRules.join( '' ) }}` : '' ) +
		learnedPhoneRules.join( '' );
	return {
		body: $d( 'body' ).html() ?? desktopBody,
		matchedNodes: desktopToMobile.size,
		desktopOnlyElements,
		mobileOnlyElements: insertions.length,
		projectedElements,
		css,
		classAliases,
		retainedClassTokens,
		divergedComponents: 0,
		...( reorderedLists.length ? { reorderedLists } : {} ),
		identityBasis: 'content',
	};
}
