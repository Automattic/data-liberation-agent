// src/lib/screenshot/chrome-reuse-decisions.ts
//
// Node-side decisions for shared-chrome reuse: signatures and positional id
// labels, computed-style hashes, landmark matching, evidence choice, selector
// rebasing and name translation, current-route retargeting, anchoring
// verdicts and the per-route decision. Every function here is pure; the page
// work that feeds it is in chrome-reuse-facts.ts.

import { load } from 'cheerio';
import type { Element as DomElement } from 'domhandler';
import type { CapturedDialogInteraction } from './interaction-capture.js';
import type { ChromeRootFact, ChromeStyleFact } from './chrome-reuse-facts.js';

/** Attributes that identify a chrome node; presentation and current-route state are left out. */
export const SIGNATURE_ATTRIBUTES = [ 'id', 'role', 'aria-haspopup', 'aria-controls', 'href', 'type' ];

/**
 * Bounded rendering contract: box geometry, layout, typography and paint,
 * including generated content and fragment-based effects. No custom properties
 * (their resolved consumers are compared), animations/transitions (transient
 * capture state), or interaction-only properties such as cursor/touch-action.
 * Keep font-family, grid placement and pseudo styles: renamed-id matching must
 * still distinguish id/class-keyed CSS, with the exclusions in `chromeStyleHash`.
 */
export const CHROME_STYLE_PROPERTIES = [
	'display', 'visibility', 'opacity', 'content', 'box-sizing', 'position', 'z-index',
	'top', 'right', 'bottom', 'left', 'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'overflow-x', 'overflow-y', 'overflow-clip-margin', 'clip', 'clip-path',
	'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'order',
	'justify-content', 'align-content', 'align-items', 'align-self', 'justify-items', 'justify-self',
	'row-gap', 'column-gap', 'grid-template-columns', 'grid-template-rows', 'grid-template-areas',
	'grid-auto-flow', 'grid-auto-columns', 'grid-auto-rows',
	'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end',
	'float', 'clear', 'vertical-align', 'table-layout', 'border-collapse', 'border-spacing',
	'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant',
	'font-feature-settings', 'font-variation-settings', 'line-height', 'letter-spacing', 'word-spacing',
	'white-space', 'word-break', 'overflow-wrap', 'text-align', 'text-indent', 'text-transform',
	'text-decoration-line', 'text-decoration-color', 'text-decoration-style', 'text-decoration-thickness',
	'text-underline-offset', 'text-overflow', 'text-shadow', 'direction', 'writing-mode',
	'color', 'background-color', 'background-image', 'background-position', 'background-size',
	'background-repeat', 'background-origin', 'background-clip', 'background-attachment',
	'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
	'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
	'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
	'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
	'border-image-source', 'border-image-slice', 'border-image-width', 'border-image-outset', 'border-image-repeat',
	'outline-width', 'outline-style', 'outline-color', 'outline-offset', 'box-shadow',
	'transform', 'transform-origin', 'translate', 'rotate', 'scale', 'perspective', 'perspective-origin',
	'filter', 'backdrop-filter', 'mix-blend-mode', 'isolation', 'object-fit', 'object-position',
	'list-style-type', 'list-style-position', 'list-style-image', 'appearance', 'accent-color',
	'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
	'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin',
	'mask-image', 'mask-size', 'mask-position', 'mask-repeat', 'mask-mode', 'mask-composite',
] as const;

/** Learned chrome variants kept per profile: each is one more candidate every route compares. */
export const MAX_LEARNED_CHROME = 8;

export interface ChromeLandmark {
	/** Hash of the subtree signature. */
	signature: string;
	/**
	 * This root's selector in each form capture records a descendant's path
	 * with: compact (`nth-of-type` only among same-tag siblings), positional
	 * (always `nth-of-type`), and panel (positional from the nearest id).
	 * The positional form addresses the root.
	 */
	prefixes: [ compact: string, positional: string, panel: string ];
	/** `tag[role]` with its first class, for diagnostics. */
	label: string;
	/** A builder chrome root's tag-and-class selector: a probed control named it, not a landmark element. */
	identity?: string;
	/** Index of the containing landmark, when this is a nested fallback. */
	parent?: number;
	/** The root's ids and id references, in order of first appearance: the signature names them by position. */
	ids: string[];
	/** Classes built from one of those ids, in order of first appearance. */
	classes: string[];
	/** A hash of each element's computed style, in document order; empty for a non-candidate route root. */
	styles: string[];
	/** Positions in `styles` inside the current-route item. */
	current: number[];
}

/**
 * Where a recorded selector resolves, relative to the page's chrome roots.
 * `invalid` is an unresolvable selector string: a state that records one can
 * never be replayed, so anchoring and reuse both reject it.
 */
export type ChromeAnchor =
	| { root: number; path: number[] }
	/** Outside chrome, identified by the node's unique `id` when it has one,
	 * otherwise by its structural path from `body` (only stable across pages of
	 * the same layout). */
	| { outside: { id: string } | { path: number[] } }
	| 'document' | 'absent' | 'invalid';

/** One probed state, anchored to the chrome root that holds its trigger. */
export interface ChromeState {
	root: number;
	state: CapturedDialogInteraction;
	/** One anchor per `selectorFields( state )` entry, in that order. */
	anchors: ChromeAnchor[];
}

export interface SharedChromeEvidence {
	url: string;
	landmarks: ChromeLandmark[];
	states: ChromeState[];
	/** Probed states that are not chrome evidence: trigger outside chrome or an unresolvable selector. */
	unanchored: number;
	/**
	 * Learned from a route's own probe rather than the one-time chrome probe:
	 * it records the controls that route probed, so it authorizes skipping
	 * those triggers only, never every control of a matched root.
	 */
	learned?: true;
}

/** The one-time entrypoint probe for one capture profile. */
export interface SharedChromeProbe {
	/** `skipped`: this profile had no entrypoint probe (a reflow-only capture probes desktop only). */
	status: 'captured' | 'failed' | 'skipped';
	reason?: string;
	evidence?: SharedChromeEvidence;
	durationMs: number;
	/**
	 * Chrome variants the entrypoint does not render (a home page's hero
	 * header, say), each learned from the first route that rendered and probed
	 * it in place (`learnSharedChrome`). Routes running later reuse them like the
	 * entrypoint evidence. Shared by every route of the profile.
	 */
	learned?: SharedChromeEvidence[];
	/** Signatures of the entrypoint's plain footer buttons that did nothing (`scripted-links.ts`); routes mark theirs without a press. */
	inertFooterButtons?: string[];
}

/** Recorded per route and profile on the manifest. */
export interface SharedChromeRouteDecision {
	chromeReused: boolean;
	reason: string;
	landmarks?: { route: number; entrypoint: number; matched: number };
	/** Entrypoint states replayed on this route; their triggers were not clicked here. */
	reusedStates?: number;
	/** All entrypoint outcomes reused, including negative probe results. */
	reusedOutcomes?: number;
	/** Nested landmarks reused when their enclosing landmark did not match. */
	nestedMatches?: number;
	/** Entrypoint states whose rebased selectors named other nodes here, or that opened nothing though the control works elsewhere; probed in place. */
	rejectedStates?: number;
	/** The route whose learned chrome evidence was reused, when not the entrypoint's. */
	learnedFrom?: string;
}

export interface SharedChromeSummary {
	entrypoint: string;
	profiles: Record< string, { status: SharedChromeProbe['status']; reason?: string; landmarks: number; states: number; captured: number; unanchored: number; durationMs: number; learned?: number } >;
	routes: { checked: number; reused: number; probedInPlace: Array< { url: string; profile: string; reason: string } > };
}

// ── Signatures and styles ───────────────────────────────────────────────

/** A 64-bit string hash (cyrb53 halves), stable across the page and Node. */
export function chromeHash( text: string ): string {
	let a = 0xdeadbeef, b = 0x41c6ce57;
	for ( let index = 0; index < text.length; index++ ) {
		const code = text.charCodeAt( index );
		a = Math.imul( a ^ code, 2654435761 );
		b = Math.imul( b ^ code, 1597334677 );
	}
	a = Math.imul( a ^ ( a >>> 16 ), 2246822507 ) ^ Math.imul( b ^ ( b >>> 13 ), 3266489909 );
	b = Math.imul( b ^ ( b >>> 16 ), 2246822507 ) ^ Math.imul( a ^ ( a >>> 13 ), 3266489909 );
	return ( b >>> 0 ).toString( 16 ) + ( a >>> 0 ).toString( 16 );
}

const escapeRegExp = ( name: string ) => name.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' );

const decodeFragment = ( value: string ) => {
	try { return decodeURIComponent( value ); } catch { return value; }
};

/** A root's structural identity: its signature, and the ids and id-built classes it names by position. */
export interface ChromeRootIdentity {
	signature: string;
	ids: string[];
	classes: string[];
}

/**
 * Hash a root's structure and text. An id is named by its first appearance,
 * so a copy of the same chrome under renamed (or runtime-generated) ids has
 * the same signature; a class built from an id is that id's copy, and other
 * classes are presentation. `attributes` names the order of each element's
 * attribute values.
 */
export function chromeRootIdentity( root: Pick< ChromeRootFact, 'elements' | 'text' >, attributes: readonly string[] = SIGNATURE_ATTRIBUTES ): ChromeRootIdentity {
	const at = ( values: readonly string[], name: string ) => values[ attributes.indexOf( name ) ] ?? '';
	const ids: string[] = [];
	const label = ( id: string ) => {
		if ( ! ids.includes( id ) ) ids.push( id );
		return `#${ ids.indexOf( id ) }`;
	};
	for ( const element of root.elements ) {
		const id = at( element.attributes, 'id' );
		if ( id ) label( id );
		for ( const token of at( element.attributes, 'aria-controls' ).split( /\s+/ ) ) if ( token ) label( token );
		const href = at( element.attributes, 'href' );
		if ( href.length > 1 && href.startsWith( '#' ) ) label( decodeFragment( href.slice( 1 ) ) );
	}
	const inClass = chromeIdPattern( ids, 'class' );
	const classes: string[] = [];
	const lines = root.elements.map( element => {
		const values = attributes.map( ( name, index ) => {
			const value = element.attributes[ index ] ?? '';
			if ( ! value ) return '';
			if ( name === 'id' ) return label( value );
			if ( name === 'aria-controls' ) return value.split( /\s+/ ).map( label ).join( ' ' );
			if ( name === 'href' && value.length > 1 && value.startsWith( '#' ) ) return `href:${ label( decodeFragment( value.slice( 1 ) ) ) }`;
			return value;
		} );
		for ( const name of inClass ? element.classes : [] ) {
			const relabelled = name.replace( inClass!, label );
			if ( relabelled === name ) continue;
			if ( ! classes.includes( name ) ) classes.push( name );
			values.push( `.${ relabelled }` );
		}
		return `${ element.path ? `${ element.path } ` : '' }${ element.tag } ${ values.join( '|' ) }`;
	} );
	return { signature: chromeHash( `${ lines.join( '\n' ) }\n${ root.text.join( ' ' ) }` ), ids, classes };
}

/** The pattern finding a root's ids inside a class name or a style value; null without ids. */
function chromeIdPattern( ids: readonly string[], where: 'class' | 'style' ): RegExp | null {
	if ( ! ids.length ) return null;
	const alternation = [ ...ids ].sort( ( a, b ) => b.length - a.length ).map( escapeRegExp ).join( '|' );
	return where === 'class' ? new RegExp( `(?<=^|[-_])(${ alternation })(?=[-_]|$)`, 'g' ) : new RegExp( `#(${ alternation })(?![\\w-])`, 'g' );
}

/**
 * Only structural candidates can change the reuse decision. Entrypoint reads
 * (no signatures supplied) establish styles for every root once.
 */
export function needsChromeStyles( signature: string, signatures: readonly string[] | null ): boolean {
	return signatures === null || signatures.includes( signature );
}

const ROOT_IGNORED = [ 'grid-row-start', 'grid-row-end', 'grid-column-start', 'grid-column-end' ];
const INSETS = [ 'top', 'right', 'bottom', 'left' ];

/**
 * Hash one element's computed style, relabelled like the markup. A fragment
 * URL resolves against this route, so it is compared as the bare fragment. A
 * font family paints only text: an element without text of its own passes it
 * on to descendants, which are compared themselves. The root's slot in the
 * page grid is the template's, not the chrome's, and a page-relative
 * containing block's insets are the page's.
 */
export function chromeStyleHash( fact: ChromeStyleFact, context: { root: boolean; ids: readonly string[]; page: string; properties?: readonly string[] } ): string {
	const properties = context.properties ?? CHROME_STYLE_PROPERTIES;
	const ignored = new Set( [
		...( context.root ? ROOT_IGNORED : [] ),
		...( fact.rendersText ? [] : [ 'font-family' ] ),
		...( fact.insetsFromPage ? INSETS : [] ),
	] );
	const parts: string[] = [];
	for ( const { pseudo, values } of fact.pseudos ) {
		parts.push( pseudo );
		properties.forEach( ( name, index ) => {
			if ( pseudo || ! ignored.has( name ) ) parts.push( `${ name }:${ values[ index ] ?? '' }` );
		} );
	}
	const value = parts.join( ';' ).split( `url("${ context.page }#` ).join( 'url("#' );
	const inStyle = chromeIdPattern( context.ids, 'style' );
	return chromeHash( inStyle ? value.replace( inStyle, ( _, id: string ) => `#${ context.ids.indexOf( id ) }` ) : value );
}

/** The landmark Node records for one root. */
export function chromeLandmark( root: ChromeRootFact, identity: ChromeRootIdentity, styles: string[] ): ChromeLandmark {
	return {
		signature: identity.signature,
		prefixes: root.prefixes,
		label: root.label,
		ids: identity.ids,
		classes: identity.classes,
		styles,
		current: root.current,
		...( root.identity ? { identity: root.identity } : {} ),
		...( root.parent >= 0 ? { parent: root.parent } : {} ),
	};
}

// ── Matching ────────────────────────────────────────────────────────────

/** Same chrome: equal signatures, rendered alike outside either page's current-route item. */
export function sameChrome( a: ChromeLandmark, b: ChromeLandmark ): boolean {
	if ( a.signature !== b.signature || a.styles.length !== b.styles.length ) return false;
	const current = new Set( [ ...a.current, ...b.current ] );
	return a.styles.every( ( style, index ) => current.has( index ) || style === b.styles[ index ] );
}

/** Pair each evidence landmark with the route landmark it matches: the n-th occurrence of a signature with its n-th occurrence here. */
export function matchChrome( evidence: Pick< SharedChromeEvidence, 'landmarks' >, landmarks: readonly ChromeLandmark[] ): { matched: Map< number, number >; used: Set< number > } {
	const matched = new Map< number, number >();
	const used = new Set< number >();
	evidence.landmarks.forEach( ( landmark, index ) => {
		const found = landmarks.findIndex( ( candidate, position ) => ! used.has( position ) && sameChrome( candidate, landmark ) );
		if ( found < 0 ) return;
		used.add( found );
		matched.set( index, found );
	} );
	return { matched, used };
}

/** The evidence matching the most of this route's roots; the first (the entrypoint's) wins a tie. */
export function bestChromeMatch( sources: readonly SharedChromeEvidence[], landmarks: readonly ChromeLandmark[] ): { index: number; matched: Map< number, number >; used: Set< number > } {
	const matches = sources.map( source => matchChrome( source, landmarks ) );
	const index = matches.reduce( ( found, match, position ) => match.matched.size > matches[ found ]!.matched.size ? position : found, 0 );
	return { index, ...matches[ index ]! };
}

/** Builder root identities named by any evidence, once each. */
export function chromeBuilderIdentities( sources: readonly SharedChromeEvidence[] ): string[] {
	return [ ...new Set( sources.flatMap( source => source.landmarks.flatMap( landmark => landmark.identity ? [ landmark.identity ] : [] ) ) ) ];
}

/** Positional selectors of outermost route roots no evidence landmark matched. */
export function unmatchedChromeRoots( landmarks: readonly ChromeLandmark[], used: ReadonlySet< number > ): string[] {
	return landmarks.filter( ( root, position ) => ! used.has( position ) && root.parent === undefined ).map( root => root.prefixes[ 1 ] );
}

/** Matched nested landmarks whose enclosing landmark did not match. */
export function nestedChromeMatches( landmarks: readonly ChromeLandmark[], used: ReadonlySet< number > ): number {
	return [ ...used ].filter( position => {
		const parent = landmarks[ position ]!.parent;
		return parent !== undefined && ! used.has( parent );
	} ).length;
}

/** Whether this route's chrome should be read in full now so its probe can be learned. */
export function shouldLearnChrome( learning: boolean, unmatchedRoots: readonly string[], learned: number ): boolean {
	return learning && unmatchedRoots.length > 0 && learned < MAX_LEARNED_CHROME;
}

// ── State rewriting ─────────────────────────────────────────────────────

/**
 * A dropdown's own trigger changes are recorded relative to the trigger (`""`
 * is the trigger itself), so they name no document node to anchor.
 */
const TRIGGER_RELATIVE_FIELDS = 'dialog.ancestorState.trigger';

/** Every string field of a state named `…selector` that names a document node, in a stable order. */
export function selectorFields( value: unknown, path = '' ): Array< { path: string; selector: string } > {
	if ( path === TRIGGER_RELATIVE_FIELDS ) return [];
	if ( Array.isArray( value ) ) return value.flatMap( ( item, index ) => selectorFields( item, `${ path }[${ index }]` ) );
	if ( ! value || typeof value !== 'object' ) return [];
	return Object.entries( value as Record< string, unknown > ).flatMap( ( [ key, child ] ) =>
		typeof child === 'string'
			? /selector$/i.test( key ) ? [ { path: path ? `${ path }.${ key }` : key, selector: child } ] : []
			: selectorFields( child, path ? `${ path }.${ key }` : key ) );
}

/**
 * Rewrite every selector field that names a node under the `from` root so it
 * names the same node under the `to` root. Prefixes pair by form; a selector
 * matches a prefix only at a combinator boundary.
 */
export function rebaseChromeState< T >( state: T, from: readonly string[], to: readonly string[] ): T {
	const pairs = from.map( ( prefix, index ) => [ prefix, to[ index ]! ] as const )
		.sort( ( a, b ) => b[ 0 ].length - a[ 0 ].length );
	const rebase = ( selector: string ): string => {
		for ( const [ prefix, replacement ] of pairs ) {
			if ( selector === prefix || selector.startsWith( `${ prefix } ` ) ) return replacement + selector.slice( prefix.length );
		}
		return selector;
	};
	const walk = ( value: unknown, key: string ): unknown => {
		if ( typeof value === 'string' ) return /selector$/i.test( key ) ? rebase( value ) : value;
		if ( Array.isArray( value ) ) return value.map( item => walk( item, key ) );
		if ( value && typeof value === 'object' ) return Object.fromEntries( Object.entries( value as Record< string, unknown > ).map( ( [ name, child ] ) => [ name, walk( child, name ) ] ) );
		return value;
	};
	return walk( state, '' ) as T;
}

/** A name usable verbatim in CSS: translation never meets an escaped form. */
const PLAIN_NAME = /^-?[A-Za-z_][\w-]*$/;

/**
 * Rename ids and classes in every string of a state, as whole tokens: ids after
 * `#` (selectors, CSS, fragment links) and in `id`, `for` and `aria-*` values of
 * captured markup; classes after `.` and in `class` values. A name the maps do
 * not hold but that is built from a renamed id (the id bounded by `-` or `_`,
 * as a builder names a panel it portals out of the header) is renamed with it.
 * One pass each, so a pair of swapped names cannot translate twice.
 */
export function translateChromeNames< T >( state: T, names: { ids: ReadonlyMap< string, string >; classes: ReadonlyMap< string, string > } ): T {
	const plain = ( map: ReadonlyMap< string, string > ) => new Map( [ ...map ].filter( ( [ from, to ] ) => from !== to && PLAIN_NAME.test( from ) && PLAIN_NAME.test( to ) ) );
	const ids = plain( names.ids );
	const alternation = [ ...ids.keys() ].sort( ( a, b ) => b.length - a.length ).map( escapeRegExp ).join( '|' );
	const built = ids.size ? new RegExp( `(?<=^|[-_])(${ alternation })(?=[-_]|$)`, 'g' ) : null;
	const rule = ( map: ReadonlyMap< string, string >, prefix: string, attributes: string ) => {
		const renamed = plain( map );
		if ( ! renamed.size && ! built ) return ( text: string ) => text;
		const rename = ( name: string ) => renamed.get( name ) ?? ( built && PLAIN_NAME.test( name ) ? name.replace( built, found => ids.get( found )! ) : name );
		const selector = new RegExp( `\\${ prefix }(-?[A-Za-z_][\\w-]*)`, 'g' );
		const token = /(?<![\w-])([\w-]+)(?![\w-])/g;
		const attribute = new RegExp( `(\\s(?:${ attributes })=)(["'])(.*?)\\2`, 'g' );
		return ( text: string ) => text
			.replace( attribute, ( _, name: string, quote: string, value: string ) => `${ name }${ quote }${ value.replace( token, rename ) }${ quote }` )
			.replace( selector, ( _, found: string ) => `${ prefix }${ rename( found ) }` );
	};
	const id = rule( names.ids, '#', 'id|for|aria-[\\w-]+' );
	const classes = rule( names.classes, '.', 'class' );
	const walk = ( value: unknown ): unknown => {
		if ( typeof value === 'string' ) return classes( id( value ) );
		if ( Array.isArray( value ) ) return value.map( walk );
		if ( value && typeof value === 'object' ) return Object.fromEntries( Object.entries( value as Record< string, unknown > ).map( ( [ key, child ] ) => [ key, walk( child ) ] ) );
		return value;
	};
	return walk( state ) as T;
}

/** The page a link names, for comparing it with a route: no fragment, no trailing slash. */
function linkedPage( href: string, base: string ): string | undefined {
	try {
		const target = new URL( href, base );
		if ( ! /^https?:$/.test( target.protocol ) ) return undefined;
		return `${ target.origin }${ target.pathname.replace( /\/+$/, '' ) }${ target.search }`;
	} catch {
		return undefined;
	}
}

/**
 * Move a reused state's current-route marking from the entrypoint to the route.
 *
 * Probed markup marks the link to the page it was probed on, or an element of
 * that link's item such as its `li` (`aria-current`), and often styles the item
 * apart (a builder's `data-selected`, a class). The marking is learned from the
 * markup itself: the attributes in which the current item's elements differ
 * from their sibling items while the siblings agree with each other (so
 * per-item values such as `href` or an id never count). Siblings are the items
 * of the same list when it holds enough of them: a submenu's items may rest in
 * another look. The entrypoint's item takes the siblings' values and the item
 * linking to the route takes the marking. Markup that marks no page is returned
 * as is. When the marking cannot be learned (fewer than two like siblings, the
 * route's link sits in another structure or rests in another look, or the
 * marked element holds several links), the result is `null` and the
 * state must be probed on the route.
 */
export function retargetCurrentRoute( html: string, from: string, to: string ): string | null {
	if ( ! html.includes( '<a' ) ) return html;
	const $ = load( html, null, false );
	const links = $( 'a[href]' ).toArray();
	const page = ( link: DomElement ) => linkedPage( $( link ).attr( 'href' )!, from );
	const route = linkedPage( to, to );
	const marks = $( '[aria-current]:not([aria-current="false"])' ).toArray();
	// A marked element holding several links (a submenu parent's `li`) is no
	// link's own item, so its marking cannot be moved; it names its first link.
	const sections = marks.map( mark => $( mark ).find( 'a[href]' ).toArray() ).filter( held => held.length > 1 );
	if ( sections.some( held => page( held[ 0 ]! ) !== route ) ) return null;
	// A link's item: its outermost ancestor holding no other link.
	const item = ( link: DomElement ): DomElement => {
		let node = link;
		while ( node.parent && node.parent.type === 'tag' && $( node.parent ).find( 'a[href]' ).length === 1 ) node = node.parent as DomElement;
		return node;
	};
	const elements = ( root: DomElement ): DomElement[] => [ root, ...$( root ).find( '*' ).toArray() ];
	const marked = new Set( marks );
	const isCurrent = ( link: DomElement ) => elements( item( link ) ).some( node => marked.has( node ) );
	const current = links.filter( isCurrent );
	const targets = route ? links.filter( link => ! isCurrent( link ) && page( link ) === route ) : [];
	if ( ! current.length || ( ! targets.length && current.every( link => page( link ) === route ) ) ) return html;
	const shape = ( root: DomElement ) => elements( root ).map( node => node.name ).join( ' ' );
	for ( const link of current ) {
		const own = item( link );
		const alike = links.filter( other => ! isCurrent( other ) ).map( item ).filter( root => root !== own && shape( root ) === shape( own ) );
		const listed = alike.filter( root => root.parent === own.parent );
		const siblings = listed.length < 2 ? alike : listed;
		if ( siblings.length < 2 ) return null;
		const [ ownNodes, ...siblingNodes ] = [ own, ...siblings ].map( elements );
		// Per element position: attribute → [marked value, unmarked value].
		const marking = ownNodes!.map( ( node, index ) => {
			const names = new Set( [ node, ...siblingNodes.map( nodes => nodes[ index ]! ) ].flatMap( each => Object.keys( each.attribs ) ) );
			return [ ...names ].flatMap( name => {
				const values = siblingNodes.map( nodes => nodes[ index ]!.attribs[ name ] );
				const rest = values[ 0 ];
				return values.every( value => value === rest ) && node.attribs[ name ] !== rest ? [ [ name, node.attribs[ name ], rest ] as const ] : [];
			} );
		} );
		const apply = ( nodes: DomElement[], pick: 1 | 2 ) => nodes.forEach( ( node, index ) => {
			for ( const change of marking[ index ]! ) {
				const value = change[ pick ];
				if ( value === undefined ) delete node.attribs[ change[ 0 ] ];
				else node.attribs[ change[ 0 ] ] = value;
			}
		} );
		const next = targets.map( item );
		if ( next.some( root => shape( root ) !== shape( own ) ) ) return null;
		const rests = ( nodes: DomElement[] ) => nodes.every( ( node, index ) => marking[ index ]!.every( ( [ name, , rest ] ) => node.attribs[ name ] === rest ) );
		if ( ! next.every( root => rests( elements( root ) ) ) ) return null;
		apply( ownNodes!, 2 );
		for ( const root of next ) apply( elements( root ), 1 );
	}
	return $.html();
}

/**
 * Keep each `htmlBytes` of a rewritten state true to its `html`. Consumers
 * reject markup whose length differs from the recorded one as cut off. A length
 * that did not match before the rewrite is left alone.
 */
function withHtmlBytes< T >( rewritten: T, observed: unknown ): T {
	if ( ! rewritten || typeof rewritten !== 'object' || ! observed || typeof observed !== 'object' ) return rewritten;
	const before = observed as Record< string, unknown >;
	if ( Array.isArray( rewritten ) ) return rewritten.map( ( item, index ) => withHtmlBytes( item, before[ index ] ) ) as T;
	const record = Object.fromEntries( Object.entries( rewritten ).map( ( [ key, item ] ) => [ key, withHtmlBytes( item, before[ key ] ) ] ) );
	if ( typeof record.html === 'string' && typeof before.html === 'string' && before.htmlBytes === Buffer.byteLength( before.html ) ) {
		record.htmlBytes = Buffer.byteLength( record.html );
	}
	return record as T;
}

/** Every `html` string of a state, retargeted to the route; `null` when one cannot be. */
export function retargetChromeState< T >( state: T, from: string, to: string ): T | null {
	let failed = false;
	const walk = ( value: unknown, key: string ): unknown => {
		if ( typeof value === 'string' ) {
			if ( key !== 'html' ) return value;
			const html = retargetCurrentRoute( value, from, to );
			if ( html === null ) failed = true;
			return html ?? value;
		}
		if ( Array.isArray( value ) ) return value.map( item => walk( item, key ) );
		if ( value && typeof value === 'object' ) return Object.fromEntries( Object.entries( value as Record< string, unknown > ).map( ( [ name, child ] ) => [ name, walk( child, name ) ] ) );
		return value;
	};
	const result = walk( state, '' ) as T;
	return failed ? null : result;
}

// ── Anchoring and reuse ─────────────────────────────────────────────────

/**
 * Keep the states whose trigger resolved inside a chrome root and whose every
 * selector resolved to a valid position. Reuse verifies every selector again
 * on the route, so only a state this page could not even name (an invalid
 * selector, or a launcher outside chrome) is dropped.
 */
export function anchoredChromeStates( states: readonly CapturedDialogInteraction[], fields: ReadonlyArray< ReadonlyArray< { path: string } > >, anchors: readonly ChromeAnchor[][] ): { states: ChromeState[]; unanchored: number } {
	const anchored: ChromeState[] = [];
	states.forEach( ( state, index ) => {
		const launcher = state.trigger.menuTriggerSelector ? 'trigger.menuTriggerSelector' : 'trigger.selector';
		const trigger = anchors[ index ]![ fields[ index ]!.findIndex( field => field.path === launcher ) ];
		if ( ! trigger || typeof trigger !== 'object' ) return;
		if ( anchors[ index ]!.every( item => item !== 'invalid' ) && 'root' in trigger ) {
			anchored.push( { root: trigger.root, state, anchors: anchors[ index ]! } );
		}
	} );
	return { states: anchored, unanchored: states.length - anchored.length };
}

/** An evidence state rewritten for this route, with the anchors it must resolve to here. */
export interface ChromeReuseCandidate {
	state: CapturedDialogInteraction;
	expected: ChromeAnchor[];
}

/**
 * Rewrite each evidence state whose roots all matched into this route's ids,
 * classes, root prefixes and current-route marking. A state whose marking
 * cannot be moved is `undefined`: it is eligible but probed in place.
 */
export function chromeReuseCandidates( evidence: SharedChromeEvidence, landmarks: readonly ChromeLandmark[], matched: ReadonlyMap< number, number >, route: string ): Array< ChromeReuseCandidate | undefined > {
	return evidence.states.filter( item =>
		matched.has( item.root ) && item.anchors.every( anchor => typeof anchor !== 'object' || 'outside' in anchor || matched.has( anchor.root ) )
	).map( item => {
		const root = matched.get( item.root )!;
		// Equal signatures name the same ids and id classes in the same positions.
		const from = evidence.landmarks[ item.root ]!, to = landmarks[ root ]!;
		const names = {
			ids: new Map( from.ids.map( ( id, index ) => [ id, to.ids[ index ]! ] ) ),
			classes: new Map( from.classes.map( ( name, index ) => [ name, to.classes[ index ]! ] ) ),
		};
		const translated = translateChromeNames( { state: item.state, prefixes: from.prefixes }, names );
		const rebased = rebaseChromeState( translated.state, translated.prefixes, landmarks[ root ]!.prefixes );
		// Markup that marks the entrypoint as the current page is moved to this
		// route; markup whose marking cannot be moved is probed in place.
		const state = retargetChromeState( rebased, evidence.url, route );
		// The current-route marking can restyle the items it moved between.
		if ( state?.dialog?.boxTree && state.dialog.html !== rebased.dialog?.html ) {
			state.dialog.boxTree = { unproven: [ 'the reused panel marks another route as current than the one it was observed on' ] };
		}
		const expected: ChromeAnchor[] = item.anchors.map( anchor => {
			if ( typeof anchor !== 'object' ) return anchor;
			if ( 'outside' in anchor ) return 'id' in anchor.outside ? { outside: { id: translateChromeNames( `#${ anchor.outside.id }`, names ).slice( 1 ) } } : anchor;
			return { root: matched.get( anchor.root )!, path: anchor.path };
		} );
		return state ? { state: withHtmlBytes( state, item.state ), expected } : undefined;
	} );
}

/** Candidates whose selectors resolved here exactly where the evidence expects. */
export function verifiedChromeCandidates< T extends ChromeReuseCandidate >( candidates: readonly T[], resolved: readonly ChromeAnchor[][] ): T[] {
	return candidates.filter( ( candidate, index ) => JSON.stringify( resolved[ index ] ) === JSON.stringify( candidate.expected ) );
}

/**
 * The names under which a control inside a chrome root is recognized on
 * another page, where that root may render or link slightly differently. Both
 * hold its path inside the root, its tag, role and accessible name, plus
 * either the root's signature (same structure, ids and text) or the root's own
 * tag, role and class. An unnamed control (an icon) is recognized by signature
 * only. A control outside chrome has none.
 */
export function chromeTriggerIdentities( trigger: Pick< CapturedDialogInteraction[ 'trigger' ], 'tag' | 'role' | 'label' >, anchor: ChromeAnchor | undefined, landmarks: readonly ChromeLandmark[] ): string[] {
	if ( ! anchor || typeof anchor !== 'object' || ! ( 'root' in anchor ) ) return [];
	const root = landmarks[ anchor.root ]!;
	const own = [ anchor.path, trigger.tag, trigger.role ?? '', trigger.label ?? '' ];
	return [ [ 'signature', root.signature ], ...( trigger.label ? [ [ 'root', root.label ] ] : [] ) ].map( name => JSON.stringify( [ ...name, ...own ] ) );
}

/** The identities of an anchored state's own trigger. */
function stateTriggerIdentities( state: CapturedDialogInteraction, anchors: readonly ChromeAnchor[], landmarks: readonly ChromeLandmark[] ): string[] {
	return chromeTriggerIdentities( state.trigger, anchors[ selectorFields( state ).findIndex( field => field.path === 'trigger.selector' ) ], landmarks );
}

/**
 * Whether one of these pages recorded the same control opening a menu or
 * dialog. A page where controls sharing the identity disagree proves nothing.
 */
export function openedElsewhere( identities: readonly string[], sources: readonly SharedChromeEvidence[] ): boolean {
	return identities.length > 0 && sources.some( source => {
		const same = source.states.filter( item => ( item.state.kind ?? 'dialog' ) === 'dialog' && stateTriggerIdentities( item.state, item.anchors, source.landmarks ).some( name => identities.includes( name ) ) );
		return same.length > 0 && same.every( item => item.state.status === 'captured' || item.state.status === 'observed-incomplete' );
	} );
}

/**
 * Whether a recorded `no-dialog` is that page's failure and not the control's
 * normal behavior: the same control opened on another page. A control that
 * declares a popup has its own rule (`declaresPopup`).
 */
export function distrustedUnopened( state: CapturedDialogInteraction, anchors: readonly ChromeAnchor[], landmarks: readonly ChromeLandmark[], others: readonly SharedChromeEvidence[] ): boolean {
	return ( state.kind ?? 'dialog' ) === 'dialog' && state.status === 'no-dialog' && ! declaresPopup( state.trigger ) &&
		openedElsewhere( stateTriggerIdentities( state, anchors, landmarks ), others );
}

/**
 * Which route controls the probe may skip. Complete entrypoint evidence marks
 * every matched root; incomplete evidence (learned, unanchored states, or a
 * rejected candidate) cannot authorize skipping unrecorded controls, so only
 * reused triggers are marked. Rejected triggers are unmarked for a fresh probe.
 */
export function chromeReuseMarks( args: { evidence: SharedChromeEvidence; landmarks: readonly ChromeLandmark[]; used: ReadonlySet< number >; eligible: number; candidates: readonly ChromeReuseCandidate[]; reused: readonly ChromeReuseCandidate[] } ): { roots: string[]; rejected: string[] } {
	const { evidence, landmarks, used, eligible, candidates, reused } = args;
	return {
		roots: evidence.learned || evidence.unanchored || eligible !== reused.length ? reused.map( candidate => candidate.state.trigger.selector ) : [ ...used ].map( index => landmarks[ index ]!.prefixes[ 1 ] ),
		rejected: candidates.filter( candidate => ! reused.includes( candidate ) ).map( candidate => candidate.state.trigger.selector ),
	};
}

/**
 * Roots a reflow-only route still probes at phone width: those no evidence
 * matched, and matched ones whose evidence does not cover every control. A
 * reused trigger is marked, so only the controls left over are clicked.
 */
export function phoneProbeRoots( args: { evidence: SharedChromeEvidence; landmarks: readonly ChromeLandmark[]; used: ReadonlySet< number >; unmatchedRoots: readonly string[]; rejected: number } ): string[] {
	const { evidence, landmarks, used, unmatchedRoots, rejected } = args;
	if ( ! evidence.learned && ! evidence.unanchored && ! rejected ) return [ ...unmatchedRoots ];
	return [ ...unmatchedRoots, ...[ ...used ].map( index => landmarks[ index ]!.prefixes[ 1 ] ) ];
}

/** Reused outcomes that replay a state, tagged with the evidence they came from. */
export function replayedChromeStates( reused: readonly ChromeReuseCandidate[], url: string ): CapturedDialogInteraction[] {
	return reused.filter( candidate => candidate.state.status === 'captured' || candidate.state.status === 'observed-incomplete' )
		.map( candidate => ( { ...candidate.state, reusedFrom: url } ) );
}

/**
 * A panel's `css` holds only the rules its opening added to the page it was
 * probed on; rules that page already held are in `baselineRules`. This route
 * may lack some of those, so they join the reused panel's CSS, ahead of the
 * added rules as in the source cascade.
 */
export function withMissingChromeRules< T extends CapturedDialogInteraction >( states: T[], present: ReadonlySet< string > ): T[] {
	if ( ! present.size ) return states;
	return states.map( state => {
		const missing = state.dialog?.baselineRules?.filter( rule => ! present.has( rule ) ) ?? [];
		if ( ! state.dialog || ! missing.length ) return state;
		return { ...state, dialog: { ...state.dialog, css: [ ...missing, ...( state.dialog.css ? [ state.dialog.css ] : [] ) ].join( '\n' ) } };
	} );
}

/** The reason a route reuses no chrome, before any landmark matched. */
export function unreusedChromeDecision( probe: SharedChromeProbe, landmarks?: readonly ChromeLandmark[] ): SharedChromeRouteDecision {
	const entrypoint = probe.evidence;
	if ( probe.status !== 'captured' || ! entrypoint ) {
		return { chromeReused: false, reason: probe.status === 'skipped' ? probe.reason ?? 'the entrypoint chrome was not probed' : `the entrypoint chrome probe failed: ${ probe.reason ?? 'no evidence' }` };
	}
	if ( ! entrypoint.landmarks.length ) return { chromeReused: false, reason: 'the entrypoint has no chrome landmarks' };
	const counts = { route: landmarks?.length ?? 0, entrypoint: entrypoint.landmarks.length, matched: 0 };
	if ( ! landmarks?.length ) return { chromeReused: false, reason: 'this route has no chrome landmarks', landmarks: counts };
	return {
		chromeReused: false,
		reason: `no chrome landmark matches the entrypoint's (${ landmarks.map( item => item.label ).join( ', ' ) } here; ${ entrypoint.landmarks.map( item => item.label ).join( ', ' ) } there)${ probe.learned?.length ? ` or any of ${ probe.learned.length } learned chrome variants` : '' }`,
		landmarks: counts,
	};
}

/** The decision of a route that reuses matched chrome. */
export function reusedChromeDecision( args: { entrypoint: SharedChromeEvidence; evidence: SharedChromeEvidence; landmarks: number; matched: number; states: number; nestedMatches: number; reused: number; rejected: number; distrusted?: number } ): SharedChromeRouteDecision {
	const { entrypoint, evidence, landmarks, matched, states, nestedMatches, reused, distrusted = 0 } = args;
	const rejected = args.rejected - distrusted;
	const source = evidence === entrypoint ? 'the entrypoint' : `the chrome learned on ${ evidence.url }`;
	return {
		chromeReused: true,
		reason: `${ matched } of ${ landmarks } chrome landmarks match ${ source }; ${ states } ${ evidence === entrypoint ? 'entrypoint' : 'learned' } states reused; ${ nestedMatches } nested landmarks matched; ${ reused } outcomes reused${ rejected ? `, ${ rejected } probed in place because their selectors name other nodes here or their current-route marking cannot be moved` : '' }${ distrusted ? `, ${ distrusted } probed in place because they opened nothing there but open on another page` : '' }`,
		landmarks: { route: landmarks, entrypoint: entrypoint.landmarks.length, matched },
		reusedStates: states,
		reusedOutcomes: reused,
		nestedMatches,
		...( args.rejected ? { rejectedStates: args.rejected } : {} ),
		...( evidence === entrypoint ? {} : { learnedFrom: evidence.url } ),
	};
}

// ── Learning and summary ────────────────────────────────────────────────

/** Whether learned evidence already covers exactly this route's chrome. */
export function knownChromeVariant( evidence: SharedChromeEvidence, landmarks: readonly ChromeLandmark[] ): boolean {
	return evidence.landmarks.length === landmarks.length && matchChrome( evidence, landmarks ).matched.size === landmarks.length;
}

/** Whether a control says it opens something, so opening nothing is a failure and not its normal behavior. */
export function declaresPopup( trigger: Pick< CapturedDialogInteraction[ 'trigger' ], 'ariaHaspopup' > ): boolean {
	return ! [ '', 'false' ].includes( trigger.ariaHaspopup );
}

/** Dialog outcomes a later route can replay: not a failed click, without their reuse tag. */
export function replayableChromeStates( states: readonly CapturedDialogInteraction[] ): CapturedDialogInteraction[] {
	return states.filter( state => ( state.kind ?? 'dialog' ) === 'dialog' && state.status !== 'click-failed' )
		.map( ( { reusedFrom: _reusedFrom, ...state } ) => state as CapturedDialogInteraction );
}

export function summarizeSharedChrome(
	entrypoint: string,
	probes: ReadonlyMap< string, SharedChromeProbe >,
	decisions: ReadonlyArray< { url: string; profile: string } & SharedChromeRouteDecision >
): SharedChromeSummary {
	return {
		entrypoint,
		profiles: Object.fromEntries( [ ...probes ].map( ( [ profile, probe ] ) => [ profile, {
			status: probe.status,
			...( probe.reason ? { reason: probe.reason } : {} ),
			landmarks: probe.evidence?.landmarks.length ?? 0,
			states: probe.evidence?.states.length ?? 0,
			captured: probe.evidence?.states.filter( item => item.state.status === 'captured' ).length ?? 0,
			unanchored: probe.evidence?.unanchored ?? 0,
			durationMs: probe.durationMs,
			...( probe.learned?.length ? { learned: probe.learned.length } : {} ),
		} ] ) ),
		routes: {
			checked: decisions.length,
			reused: decisions.filter( decision => decision.chromeReused ).length,
			probedInPlace: decisions.filter( decision => ! decision.chromeReused ).map( ( { url, profile, reason } ) => ( { url, profile, reason } ) ),
		},
	};
}
