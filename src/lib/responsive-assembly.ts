import { compatibleEmbeddedDocumentFrames } from './embedded-document-assets.js';
import { stylesheetsReferenceIds, type LinkedStylesheetReader } from './responsive-stylesheets.js';
import { decideResponsiveStrategy } from './responsive-strategy/decisions.js';
import { createHash } from 'node:crypto';
import { buildEquivalentClassRenames, renameClassTokensInDocument } from './build-equivalent-classes.js';
import { mergeViewportEntranceStates, usableViewportEntrance, VIEWPORT_ENTRANCE_ATTRIBUTE } from './viewport-entrances.js';
import * as cheerio from 'cheerio';
import { withoutCarouselClones } from './carousel-clones.js';
import { ownDocument, readDocument } from './parsed-documents.js';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import type { AnyNode, Element } from 'domhandler';
import { escapeHtmlAttr } from './html-escape.js';
import { renditionDensity, srcsetCandidates, type SrcsetCandidate } from './srcset.js';
import { NODE_ID_ATTRIBUTE } from './screenshot/box-tree.js';
import { RUNTIME_STATE_CLASSES } from './screenshot/initial-document.js';
import { positionalSelectorPath } from './positional-selector.js';
import { appendScrollDrivenAnimations } from './scroll-driven-animations.js';
import { flatRowPlacement, withDeclaration } from './row-regroup-placement.js';
import type { Root, Rule } from 'postcss';
import { cssIdentifier, parseCss, parseSelectorList, projectStylesheet, scopeCss, type UnparseableStylesheetSink } from './css-scope.js';
import { FLUID_RULES_STYLE_ATTRIBUTE } from './screenshot/fluid-capture.js';
import { documentElementTags } from './screenshot/document-integrity.js';
import { projectViewportClassRules, VIEWPORT_CLASS_PREFIX, VIEWPORT_CLASS_RULES_ATTRIBUTE, VIEWPORT_CLASS_SOURCE_ATTRIBUTE } from './screenshot/viewport-class-states.js';
import { ID_REFERENCE_ATTRIBUTES, isElementNode, isYuiRuntimeId } from './html-nodes.js';
import { CONSENT_OVERLAY_DIALOG_SELECTOR, CONSENT_VENDOR_RE, isConsentOverlayRoot } from './consent-overlay.js';
import {
	correspondenceMerge,
	RESPONSIVE_MOBILE_GROUP_CLASS,
	hasLearnedTransform,
	importantRule,
	inlineDeclarations,
	isStableIdentityId,
	isUnstableResponsiveId,
	learnedTransformSelectors,
	phoneLearnedRules,
	mergeViewportLineBreaks,
	placeholderLinkSide,
	reconcileTruncatedText,
	RESPONSIVE_DESKTOP_ONLY_CLASS,
	RESPONSIVE_MOBILE_ONLY_CLASS,
	RESPONSIVE_PROJECTION_CLASS_PREFIX,
	RESPONSIVE_SOURCE_ID,
	referenceOf,
	type ViewportTreeReconciliation,
	withoutTransform,
} from './viewport-correspondence.js';

/**
 * Responsive document assembly. The source pair is the raw captures. It chooses
 * which documents to assemble and owns a binding phone-only body-class gate.
 * Receipt evidence describes the tree that assembly emitted: the same raw
 * analysis when that pair is rendered, or one analysis of the portable pair
 * when that different pair is what ships. A pair neither the structural
 * signature nor stable ids reconcile is reconciled by node correspondence on
 * the portable pair that ships (#1034 point 5). Inline cascade conflicts
 * force dual output only for styles with surplus occurrences in a capture.
 *
 * A raw collapse is rendered from that same raw analysis. A raw structural dual
 * is assembled from the already-normalized portable pair, and that emitted
 * analysis — not a second look at the source pair — is what the receipt
 * records. Portable rendering stays ordered around the choice: dual inputs are
 * already normalized; a raw collapse is normalized after assembly. A missing
 * body ships the desktop document alone and records that, even when the source
 * pair had a binding gate. Middle width-range documents (`portableMiddleHtml`)
 * can fold into one document only when every pair reconciles. Preserve
 * separate documents when captions, instructions or label targets conflict.
 * A labelled input can share one id only when both captures' stylesheets
 * leave both ids unreferenced.
 */

/**
 * Class tokens marking one side of a desktop/mobile document pair emitted
 * into a single exported page. Consumers that need to recognize these as a
 * document-scope boundary (e.g. to disambiguate a duplicate id captured on
 * both sides) cannot assume this naming — it is declared explicitly in the
 * capture receipt's `document_scope_classes` list rather than hardcoded
 * downstream.
 */
export const DESKTOP_DOCUMENT_CLASS = 'data-blocks-engine-capture-desktop-document';
export const MOBILE_DOCUMENT_CLASS = 'data-blocks-engine-capture-mobile-document';
/**
 * Class token of a middle width range's document (#1379): a source whose width
 * breakpoints select a third layout between the phone and desktop documents
 * ships it as a further wrapper. The outermost ranges keep the desktop and
 * mobile classes; further middle ranges are `<key>-document` with key
 * `middle-<n>`, ordered by width. Each middle copy of an anchor target takes
 * the `--data-blocks-engine-capture-<key>` id suffix.
 */
export const MIDDLE_DOCUMENT_CLASS = 'data-blocks-engine-capture-middle-document';

/** A middle width range's document, between the phone and desktop documents (inclusive bounds). */
export interface ResponsiveWidthDocument {
	html: string;
	minWidth: number;
	maxWidth: number;
}

/** The key, class and id suffix of the middle range at `index` (ordered by width). */
function middleVariant( index: number ): { key: string; className: string } {
	const key = index === 0 ? 'middle' : `middle-${ index + 1 }`;
	return { key, className: `data-blocks-engine-capture-${ key }-document` };
}

/**
 * Intersect query lists, keeping media types before conditions. `undefined`
 * requests separate gates: appending to `not print` would negate the width too,
 * and distinct media types cannot share one query. Callers must retain both
 * queries (a style media attribute plus an inner @media), never drop either.
 */
export function combineMediaQueries( left: string, right: string ): string | undefined {
	const queries: string[] = [];
	for ( const a of postcss.list.comma( left.trim() || 'all' ) ) {
		for ( const b of postcss.list.comma( right.trim() || 'all' ) ) {
			if ( /^all$/i.test( a ) ) { queries.push( b ); continue; }
			if ( /^all$/i.test( b ) ) { queries.push( a ); continue; }
			if ( /^not\b/i.test( a ) || /^not\b/i.test( b ) ) return undefined;
			const parse = ( query: string ) => {
				const type = /^(?:(only)\s+)?([a-z][\w-]*)(?:\s+and\s+|$)/i.exec( query );
				const condition = type ? query.slice( type[ 0 ].length ).trim() : query;
				return { type: type?.[ 2 ]?.toLowerCase(), only: Boolean( type?.[ 1 ] ), condition };
			};
			const x = parse( a );
			const y = parse( b );
			const types = [ x.type, y.type ].filter( type => type && type !== 'all' );
			if ( new Set( types ).size > 1 ) return undefined;
			const type = types[ 0 ] ?? ( x.only || y.only ? 'all' : undefined );
			const conditions = [ x.condition, y.condition ].filter( Boolean ).map( condition =>
				condition.startsWith( '(' ) && ! /\bor\b/i.test( condition ) ? condition : `(${ condition })`
			);
			queries.push( [ ...( type ? [ `${ x.only || y.only ? 'only ' : '' }${ type }` ] : [] ), ...conditions ].join( ' and ' ) );
		}
	}
	return queries.join( ', ' );
}

function middleMedia( range: { minWidth: number; maxWidth: number } ): string {
	return combineMediaQueries( `(min-width:${ range.minWidth }px)`, `(max-width:${ range.maxWidth }px)` )!;
}

const RESPONSIVE_DOCUMENT_CSS = `.${ MOBILE_DOCUMENT_CLASS }{display:none!important}`;

/**
 * Device scoping moves each document's own `body` rules off the real body
 * (desktop rules behind a min-width query, mobile rules onto its wrapper), so a
 * zero box replaces the user-agent body margin. It leads the head so any author
 * rule that still targets html/body keeps winning the cascade (#1554).
 */
const RESPONSIVE_DOCUMENT_RESET_CSS = '<style>html,body{margin:0;padding:0}</style>';

const RESPONSIVE_COUNTERPART_CLASS_PREFIX = 'data-blocks-engine-capture-responsive-counterpart-';
const RESPONSIVE_COUNTERPART_TAGS = 'p,h1,h2,h3,h4,h5,h6,a,button';

/** Switches which captured document is shown, at the detected width. */
function documentSwitchCss( switchWidth: number ): string {
	return `@media(max-width:${ switchWidth }px){.${ DESKTOP_DOCUMENT_CLASS }{display:none!important}.${ MOBILE_DOCUMENT_CLASS }{display:contents!important}}`;
}

// Document boundaries come from the real tags only. Captured pages keep their
// scripts as text, and a script can carry `<head>`, `<body …>` or `</body>`
// strings (a popup written with document.write); a regex would stop there.

/** A real head or body element of a serialized document, as raw markup slices. */
interface DocumentElement {
	attributes: string;
	open: string;
	content: string;
	close: string;
	start: number;
	end: number;
}

function documentElement( html: string, name: 'head' | 'body' ): DocumentElement | undefined {
	const { open, close } = documentElementTags( html, name );
	if ( ! open || ! close || close.start < open.end ) return undefined;
	return {
		attributes: open.attributes,
		open: html.slice( open.start, open.end ),
		content: html.slice( open.end, close.start ),
		close: html.slice( close.start, close.end ),
		start: open.start,
		end: close.end,
	};
}

/** Raw attributes of the real `<body>` start tag; empty when there is none. */
function bodyAttributes( html: string ): string {
	return documentElementTags( html, 'body' ).open?.attributes ?? '';
}

/** Replace the real head or body element, start tag through end tag. Unchanged without one. */
function replaceDocumentElement( html: string, name: 'head' | 'body', render: ( element: DocumentElement ) => string ): string {
	const element = documentElement( html, name );
	return element ? html.slice( 0, element.start ) + render( element ) + html.slice( element.end ) : html;
}

function hasHeadClose( html: string ): boolean {
	return documentElementTags( html, 'head' ).close !== undefined;
}

/** Insert markup before the real `</head>`. Unchanged without one. */
function insertBeforeHeadClose( html: string, markup: string ): string {
	const close = documentElementTags( html, 'head' ).close;
	return close ? html.slice( 0, close.start ) + markup + html.slice( close.start ) : html;
}

/** Insert markup right after the real `<head>` open tag. Unchanged without one. */
function insertAfterHeadOpen( html: string, markup: string ): string {
	const open = documentElementTags( html, 'head' ).open;
	return open ? html.slice( 0, open.end ) + markup + html.slice( open.end ) : html;
}

/** Give a document without `</head>` an empty head before its real body. */
function withHeadElement( html: string ): string {
	if ( hasHeadClose( html ) ) return html;
	const open = documentElementTags( html, 'body' ).open;
	return open ? `${ html.slice( 0, open.start ) }<head></head>${ html.slice( open.start ) }` : html;
}

/**
 * Legacy width-only assembly fallback. Source-owned device selection bypasses
 * this path: a canvas floor or CSS boundary does not prove a device transition.
 * Explicit observed width contracts supply their own boundary instead.
 */
export const DEFAULT_SWITCH_WIDTH = 767;

/**
 * Attributes DLA's own capture infrastructure writes to mark that two
 * elements correspond across viewports: fluid-learning identities
 * (viewport-prefixed, e.g. `desktop-wrapper-0` vs `mobile-wrapper-0`) and
 * responsive counterpart slots. They cannot exist on the source site and
 * encode correspondence, never difference, so structural equivalence must
 * not read them as one.
 */
const CORRESPONDENCE_ATTRIBUTES = [ 'data-blocks-engine-capture-geometry-id', 'data-blocks-engine-capture-responsive-source' ];
const RUNTIME_OWNER_ATTRIBUTES = [ 'data-blocks-engine-capture-runtime-owner', 'data-blocks-engine-capture-runtime-owner-script' ];
const RUNTIME_OWNER_SELECTOR = RUNTIME_OWNER_ATTRIBUTES.map( attribute => `[${ attribute }]` ).join( ',' );
const STRUCTURAL_SIGNATURE_ATTRIBUTES = new Set( [ 'id', 'href', 'name', 'type', 'for', 'action', ...RUNTIME_OWNER_ATTRIBUTES ] );

function childNodes( node: AnyNode ): AnyNode[] {
	return 'children' in node ? node.children : [];
}

/**
 * Whether the source served a genuinely different document under mobile
 * emulation, rather than the same one. The comparison is the element tree,
 * ordering, and structural attributes. Runtime ids, capture infrastructure
 * attributes, all text content, and embed hosts (iframes that hydrated on
 * one viewport and not the other) do not masquerade as a second design.
 * Text is ignored because desktop and mobile captures are taken seconds
 * apart, so any live value — a countdown, a cart count, relative time —
 * would otherwise ship two copies of the same responsive document.
 * Consent overlay subtrees (`isConsentOverlayRoot`) are left out: consent
 * managers lay out their own chrome per viewport.
 */
export function documentsDiffer( desktopHtml: string, mobileHtml: string ): boolean {
	const desktopBody = documentElement( desktopHtml, 'body' )?.content;
	const mobileBody = documentElement( mobileHtml, 'body' )?.content;
	if ( desktopBody === undefined || mobileBody === undefined ) return false;
	return responsiveBodySignature( desktopBody, desktopHtml + mobileHtml ) !== responsiveBodySignature( mobileBody, desktopHtml + mobileHtml );
}

/**
 * Per-route record of how many responsive documents were exported and why,
 * so downstream consumers and humans can audit the collapse decision from
 * the capture receipt alone. Present only when the source was captured under
 * mobile emulation too — without a second capture there was no decision.
 */
export interface ResponsiveVariantEvidence {
	/** Documents shipped in the exported route file. */
	variants: number;
	outcome: 'collapsed-equivalent' | 'collapsed-identity-subset' | 'dual-structural';
	reason: string;
	/** How responsive CSS survives a collapse. Present only when collapsed. */
	css?: 'shared' | 'viewport-scoped';
	/** Elements only the desktop capture rendered, hidden at or below the switch width. Present only for an identity-subset collapse. */
	desktopOnlyElements?: number;
	/** Elements only the mobile capture rendered, inserted under their mapped parent and hidden above the switch width. Present only for an identity-subset collapse. */
	mobileOnlyElements?: number;
	/** Matched node pairs the reconciliation established across the two captures. Present when a collapse records the correspondence. */
	matchedNodes?: number;
	/** Shared components the phone layout re-parents, shipped once per viewport inside the collapsed document. */
	divergedComponents?: number;
	/** Shared elements whose per-viewport inline styles were projected into width-scoped rules. Present only when an equivalent collapse found differing inline styles. */
	projectedInlineStyles?: number;
	/**
	 * The width range each shipped document is selected in (inclusive bounds),
	 * phone first. Present only when the source selects more than two layouts by
	 * width and a middle document shipped (#1379).
	 */
	widthRanges?: Array< { document: string; minWidth?: number; maxWidth?: number } >;
}

/** Which pair an analysis describes. Source chooses inputs; emitted is what the receipt records. */
type ResponsivePairRole = 'source' | 'emitted';

interface ResolvedResponsivePair {
	gate?: string;
	/** Reused when this same pair is rendered. Not applied to a different pair. */
	merge?: ViewportTreeReconciliation;
	projection?: EquivalentInlineProjection;
	evidence: ResponsiveVariantEvidence;
	dual: boolean;
}

function responsiveBodyContent( html: string ): string | undefined {
	return documentElement( html, 'body' )?.content;
}

/**
 * A phone-only body flag can gate the source's desktop width rules. The
 * identity-subset path carries phone classes onto its single body, making a
 * `body:not(.flag)` rule false at desktop widths as well. The two-document
 * output is therefore required whenever a phone-only class actually gates
 * desktop CSS, and both the assembly and the receipt evidence must answer
 * this identically — the receipt describes the shipped file. Returns the
 * first gating class, or undefined when the documents may collapse.
 */
function mobileBodyClassGatesDesktopCss(
	desktopHtml: string,
	mobileHtml: string,
	desktopCss: string
): string | undefined {
	const bodyClasses = ( attributes: string ): string[] =>
		( cheerio.load( `<body${ attributes }></body>` )( 'body' ).attr( 'class' ) ?? '' )
			.split( /\s+/ )
			.filter( Boolean );
	const desktopClasses = new Set( bodyClasses( bodyAttributes( desktopHtml ) ) );
	return bodyClasses( bodyAttributes( mobileHtml ) ).find( ( className ) =>
		! desktopClasses.has( className ) &&
		new RegExp( `\\bbody\\s*:not\\(\\s*\\.${ className.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) }\\s*\\)` ).test( desktopCss )
	);
}

/** Inline normal declarations cannot be promoted above matching author-important
 * rules without changing the source cascade. Keep both native documents when
 * responsive reconciliation would need to relocate those declarations.
 */
function requiresNativeInlineCascade( desktopHtml: string, mobileHtml: string ): boolean {
	const desktop = ownDocument( desktopHtml );
	const mobile = ownDocument( mobileHtml );
	for ( const $ of [ desktop, mobile ] ) $( RUNTIME_OWNER_SELECTOR ).empty();
	const inlineStyles = ( $: cheerio.CheerioAPI ) => {
		const byStyle = new Map< string, Element[] >();
		for ( const element of $( 'body [style],body[style]' ).toArray() ) {
			const style = element.attribs.style;
			const group = byStyle.get( style );
			if ( group ) group.push( element );
			else byStyle.set( style, [ element ] );
		}
		return byStyle;
	};
	const desktopStyles = inlineStyles( desktop );
	const mobileStyles = inlineStyles( mobile );
	for ( const [ html, $, styles, otherStyles ] of [
		[ desktopHtml, desktop, desktopStyles, mobileStyles ],
		[ mobileHtml, mobile, mobileStyles, desktopStyles ],
	] as const ) {
		// A surplus style may be relocated. Check all its occurrences because
		// the counts alone cannot tell which one lacks a counterpart.
		const candidates = [ ...styles ].filter( ( [ style, elements ] ) => elements.length > ( otherStyles.get( style )?.length ?? 0 ) );
		if ( ! candidates.length ) continue;
		const rules: Array<{ selector: string; properties: Set<string> }> = [];
		for ( const block of styleBlocks( html ) ) {
			try {
				parseCss( block ).walkRules( rule => {
					const properties = new Set<string>();
					rule.walkDecls( declaration => { if ( declaration.important ) properties.add( declaration.prop.toLowerCase() ); } );
					if ( properties.size ) rules.push( { selector: rule.selector, properties } );
				} );
			} catch { /* Invalid CSS cannot establish a matching cascade rule. */ }
		}
		for ( const [ style, elements ] of candidates ) {
			const normalProperties = inlineDeclarations( style )
				.filter( declaration => ! /!\s*important\s*$/i.test( declaration ) )
				.map( declaration => declaration.slice( 0, declaration.indexOf( ':' ) ).trim().toLowerCase() );
			for ( const rule of rules ) {
				if ( ! normalProperties.some( property => [ ...rule.properties ].some( important => cascadePropertiesOverlap( property, important ) ) ) ) continue;
				try { if ( elements.some( element => $( element ).is( rule.selector ) ) ) return true; } catch { /* Pseudo-elements do not style the element's inline box. */ }
			}
		}
	}
	return false;
}

/** Retain native priority when shorthand overlap cannot safely be promoted. */
function cascadePropertiesOverlap( normal: string, important: string ): boolean {
	if ( normal === important ) return true;
	if ( normal.startsWith( '--' ) || important.startsWith( '--' ) ) return false;
	if ( important === 'all' ) return true;
	const families = [ 'margin', 'padding', 'border', 'background', 'font', 'outline', 'animation', 'transition', 'flex', 'grid', 'columns', 'list-style', 'overflow', 'text-decoration' ];
	return families.some( family =>
		( normal === family || normal.startsWith( `${ family }-` ) ) &&
		( important === family || important.startsWith( `${ family }-` ) )
	) || ( important === 'inset' && [ 'top', 'right', 'bottom', 'left' ].includes( normal ) ) ||
		( important === 'gap' && [ 'row-gap', 'column-gap' ].includes( normal ) );
}

// An identity attribute must anchor nearly all rendered text in both captures
// (that is what the merge needs), name nearly one element per value (a value
// repeated within a document is excluded like a repeated id), and mostly
// recur across the captures, which per-render values never do.
const IDENTITY_ATTRIBUTE_MIN_TEXT_COVERAGE = 0.9;
const IDENTITY_ATTRIBUTE_MIN_UNIQUENESS = 0.98;
const IDENTITY_ATTRIBUTE_MIN_OVERLAP = 0.9;

function discoverIdentityAttributes( desktop: cheerio.CheerioAPI, mobile: cheerio.CheerioAPI ): { names: string[]; repeated: Set< string > } {
	const inventory = ( $: cheerio.CheerioAPI ) => {
		const attributes = new Map< string, { values: Map< string, number >; count: number } >();
		for ( const element of $( 'body *' ).toArray().filter( isElementNode ) ) {
			for ( const [ name, value ] of Object.entries( element.attribs ) ) {
				// Capture IDs bind one document's evidence, not authored identity across documents.
				if ( name === 'data-blocks-engine-node-id' || name === 'id' || name === 'class' || name === 'style' || ! value.trim() ) continue;
				const entry = attributes.get( name ) ?? { values: new Map< string, number >(), count: 0 };
				entry.values.set( value, ( entry.values.get( value ) ?? 0 ) + 1 );
				entry.count++;
				attributes.set( name, entry );
			}
		}
		const texts = $( 'body *' ).contents().toArray().filter( node => node.type === 'text' && ( node.data ?? '' ).trim() !== '' && isElementNode( node.parent as AnyNode ) && ! [ 'script', 'style', 'noscript' ].includes( ( node.parent as Element ).tagName ) );
		const textCoverage = ( name: string ): number => texts.filter( text => {
			for ( let current = text.parent; current && isElementNode( current ); current = current.parent ) if ( current.attribs[ name ]?.trim() ) return true;
			return false;
		} ).length / Math.max( 1, texts.length );
		return { attributes, textCoverage };
	};
	const d = inventory( desktop );
	const m = inventory( mobile );
	const repeated = new Set< string >();
	const names = [ ...d.attributes.keys() ].filter( name => {
		const left = d.attributes.get( name )!;
		const right = m.attributes.get( name );
		if ( ! right || left.values.size < left.count * IDENTITY_ATTRIBUTE_MIN_UNIQUENESS || right.values.size < right.count * IDENTITY_ATTRIBUTE_MIN_UNIQUENESS ) return false;
		const shared = [ ...left.values.keys() ].filter( value => right.values.has( value ) ).length;
		if ( shared / Math.max( left.values.size, right.values.size ) < IDENTITY_ATTRIBUTE_MIN_OVERLAP ) return false;
		if ( d.textCoverage( name ) < IDENTITY_ATTRIBUTE_MIN_TEXT_COVERAGE || m.textCoverage( name ) < IDENTITY_ATTRIBUTE_MIN_TEXT_COVERAGE ) return false;
		for ( const side of [ left, right ] ) for ( const [ value, count ] of side.values ) if ( count > 1 ) repeated.add( JSON.stringify( [ name, value ] ) );
		return true;
	} ).sort();
	return { names, repeated };
}

/**
 * Reconciles two responsive captures into one body keyed on element identity.
 * Stable ids take precedence over discovered unique, broadly shared attributes.
 * When the two documents share stable ids and every id-bearing mobile element
 * either exists in the desktop body or is a mobile-only element whose nearest
 * id-bearing ancestor exists there, the mobile document is a re-rendering of
 * the same components — one tree plus width-scoped CSS reproduces both
 * renderings. Mobile-only elements are inserted under their mapped desktop
 * parent (hidden above the switch width); desktop-only elements are kept but
 * hidden at or below it. Any mobile content with no home in the desktop tree —
 * text outside a mapped parent, an id whose parent chain differs between
 * captures, or a mobile-only subtree whose outermost element hangs from no
 * shared ancestor — returns undefined so the caller keeps the two-document
 * output. Mobile-only elements nested inside a mobile-only subtree travel with
 * it. Platform
 * neutral: adapters whose ids are unstable simply fall back.
 */
/**
 * Inline styles are equal when their declarations are, regardless of
 * serialization whitespace, of the order of independent declarations and of
 * number precision past what CSSOM keeps: a runtime writing a style through
 * CSSOM (a client-rendered page) serializes `119.5260663507109%` as `119.526%`, the same declaration.
 */
function sameInlineStyle( a: string | undefined, b: string | undefined ): boolean {
	if ( a === b ) return true;
	// An absent style attribute and an empty one declare nothing alike.
	// `all` resets nearly every other property, so beside it the whole order counts.
	const ordered = /(?:^|;)\s*all\s*:/i.test( `${ a };${ b }` );
	const byFamily = ( style: string ) => {
		const families = new Map< string, string[] >();
		for ( const declaration of inlineDeclarations( style ) ) {
			const colon = declaration.indexOf( ':' );
			const property = declaration.slice( 0, Math.max( 0, colon ) ).trim();
			const name = property.startsWith( '--' ) ? property : property.toLowerCase();
			const family = ordered ? '' : declarationFamily( name );
			families.set( family, [ ...families.get( family ) ?? [], colon < 0 ? declaration : `${ name }:${ cssomPrecision( declaration.slice( colon + 1 ).trim() ) }` ] );
		}
		return families;
	};
	const left = byFamily( a ?? '' ), right = byFamily( b ?? '' );
	return left.size === right.size && [ ...left ].every( ( [ family, declarations ] ) => declarations.join( ';' ) === right.get( family )?.join( ';' ) );
}

/** Properties outside their shorthand's name prefix, by the family they can overwrite. */
const DECLARATION_FAMILIES: Record< string, string > = {
	'line-height': 'font',
	top: 'inset', right: 'inset', bottom: 'inset', left: 'inset',
	align: 'place', justify: 'place',
	row: 'gap', column: 'gap', columns: 'gap', grid: 'gap',
	width: 'size', height: 'size', inline: 'size', block: 'size', min: 'size', max: 'size', contain: 'size',
	page: 'break',
	'white-space': 'text', word: 'overflow',
};

/**
 * Declarations of different families never set the same property, so their
 * order in one style says nothing: a script writing the same declarations in
 * another order writes the same style. Within a family a later shorthand
 * overwrites an earlier longhand, so there the order is kept.
 */
function declarationFamily( property: string ): string {
	if ( property.startsWith( '--' ) ) return property;
	const name = property.replace( /^-(?:webkit|moz|ms|o)-/, '' );
	const prefix = name.split( '-', 1 )[ 0 ]!;
	return DECLARATION_FAMILIES[ name ] ?? DECLARATION_FAMILIES[ prefix ] ?? prefix;
}

/** Numbers rounded to the six significant digits CSSOM serializes. */
function cssomPrecision( value: string ): string {
	return value.replace( /(?<![\w#.-])-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi, number => String( Number( Number( number ).toPrecision( 6 ) ) ) );
}

/**
 * One declaration list serialized at two precisions is one style: both
 * elements take the serialization that keeps the authored (unrounded)
 * numbers, the one a server-rendered copy of the same element carries.
 */
function adoptAuthoredInlineStyle( d: cheerio.Cheerio< Element >, m: cheerio.Cheerio< Element > ): void {
	const desktop = d.attr( 'style' ), mobile = m.attr( 'style' );
	if ( desktop === undefined || mobile === undefined || desktop.trim() === mobile.trim() || ! sameInlineStyle( desktop, mobile ) ) return;
	const digits = ( style: string ) => ( style.match( /\d/g ) ?? [] ).length;
	const authored = digits( mobile ) > digits( desktop ) ? mobile : desktop;
	d.attr( 'style', authored );
	m.attr( 'style', authored );
}

export const RECONCILE_NODE_ATTRIBUTE = 'data-blocks-engine-capture-reconcile-node';
/** While devices are paired: the learned-geometry segment the device capture gave the default element's counterpart. */
export const RECONCILE_SEGMENT_ATTRIBUTE = 'data-blocks-engine-capture-reconcile-segment';

export function identitySubsetMerge(
	desktopHtml: string,
	mobileHtml: string,
	switchWidth: number = DEFAULT_SWITCH_WIDTH,
	deviceKey?: string,
	onUnreconciled?: ( reason: string, preserveFieldIds?: ReadonlySet< string > ) => void,
	defaultKey?: string,
	readLinkedStylesheet?: LinkedStylesheetReader,
	relocatedMarkers?: ReadonlySet<string>
): ViewportTreeReconciliation | undefined {
	const desktopBody = responsiveBodyContent( desktopHtml );
	const learnedTransforms = learnedTransformSelectors( desktopHtml );
	const mobileBody = responsiveBodyContent( mobileHtml );
	if ( ! compatibleEmbeddedDocumentFrames( desktopHtml, mobileHtml ) ) {
		onUnreconciled?.( 'Site-authored frame documents differ by device' );
		return undefined;
	}
	if ( desktopBody === undefined || mobileBody === undefined ) return undefined;
	const indexed = indexResponsiveIdentities( desktopBody, mobileBody, { desktop: desktopHtml, mobile: mobileHtml }, readLinkedStylesheet );
	const cannotMerge = ( reason: string ): undefined => { onUnreconciled?.( reason, indexed.preserveFieldIds ); return undefined; };
	const { desktop: { $: $d, ids: desktopIds }, mobile: { $: $m, ids: mobileIds }, identityOf } = indexed;
	// A shared label cannot point at two device-specific controls. Keep the
	// layouts separate if matching the inputs did not also align their ids.
	const conflictingTargets = indexed.conflictingTargets;
	for ( const [ id, label ] of desktopIds ) {
		if ( label.tagName !== 'label' || ! label.attribs.for ) continue;
		const other = mobileIds.get( id );
		if ( other?.tagName !== 'label' || ! other.attribs.for || label.attribs.for === other.attribs.for ) continue;
		conflictingTargets.add( label.attribs.for );
		conflictingTargets.add( other.attribs.for );
	}
	if ( conflictingTargets.size ) {
		indexed.preserveFieldIds?.forEach( id => conflictingTargets.add( id ) );
		onUnreconciled?.( 'Field targets or sibling order require separate layouts', conflictingTargets );
		return undefined;
	}
	const aliases = responsiveClassAliases( $d, desktopHtml, mobileHtml, deviceKey );
	const ancestry = reconcileIdentityAncestry( indexed, deviceKey, cannotMerge );
	if ( ! ancestry ) return undefined;
	const { shared, sharedIdCount } = ancestry;
	const presentationPairs = deviceKey && defaultKey ? devicePresentationPairs( indexed ) : new Map< Element, Element >();
	const islands = placeIdentityIslands( indexed, ancestry, deviceKey, cannotMerge );
	if ( ! islands ) return undefined;
	const { classAliases, retainedClassTokens, desktopClassAliases } = aliases;
	const projection = identityProjection( { indexed, shared, switchWidth, deviceKey, defaultKey, learnedTransforms, aliases, styles: { desktop: desktopHtml, mobile: mobileHtml } }, presentationPairs );
	const { pairChildren, projectPair, state } = projection;
	const { divergedRoots, deviceInlineRestores, desktopRules, mobileRules, learnedPhoneRules } = state;
	islands.unplacedIn.forEach( id => divergedRoots.add( id ) );
	// Chrome no identified component encloses (a builder's navbar) pairs from
	// <body> down, like the content of a shared component. Device documents
	// place components by request identity instead, one component at a time.
	if ( ! deviceKey ) pairChildren( $d( 'body' ), $m( 'body' ), BODY_PATH );
	for ( const [ id, desktopElement ] of desktopIds ) {
		const mobileElement = mobileIds.get( id );
		if ( mobileElement ) projectPair( $d( desktopElement ), $m( mobileElement ), id );
	}
	if ( state.incompatibleEntrance ) return cannotMerge( 'Viewport entrance evidence is invalid' );
	deviceInlineRestores.forEach( restore => restore() );
	// A component shipped per device keeps its own copy of everything inside.
	const shippedPerDevice = ( id: string ) => {
		const node = mobileIds.get( id );
		return divergedRoots.has( id ) || ( node !== undefined && indexed.identityChain( node ).some( ancestor => divergedRoots.has( ancestor ) ) );
	};
	const unpaired = state.unpaired.filter( ( { ids } ) => ! ids.some( shippedPerDevice ) );
	unpaired.forEach( ( { place } ) => place?.() );
	const unpairedElements = unpaired.filter( ( { place } ) => ! place ).length;
	const divergedComponents = splitDivergedComponents( $d, $m, divergedRoots, desktopIds, mobileIds, deviceKey, identityOf, state, islands.carried, relocatedMarkers );
	if ( divergedComponents === undefined ) return cannotMerge( 'Divergent component anchor identity or placement cannot be preserved' );
	$d( '[class]' ).each( ( _index, node ) => {
		const element = $d( node );
		const phoneRendered = element.closest( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length > 0;
		element.attr( 'class', ( element.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean ).map( ( token ) => ( phoneRendered || ! retainedClassTokens.has( token ) ) ? classAliases.get( token ) ?? token : token ).join( ' ' ) );
	} );
	const css =
		( desktopRules.length > 0
			? `@media(min-width:${ switchWidth + 1 }px){${ desktopRules.join( '' ) }}`
			: '' ) +
		( mobileRules.length > 0 ? `@media(max-width:${ switchWidth }px){${ mobileRules.join( '' ) }}` : '' ) +
		learnedPhoneRules.join( '' );
	return {
		body: $d( 'body' ).html() ?? desktopBody,
		matchedNodes: sharedIdCount,
		desktopOnlyElements: islands.hiddenDesktopOnly + state.hiddenDesktopOnly,
		mobileOnlyElements: islands.inserted + state.anonymousMobileOnly,
		projectedElements: state.projectedElements,
		css,
		classAliases,
		retainedClassTokens,
		desktopClassAliases,
		divergedComponents,
		...( unpairedElements > 0 ? { unpairedElements } : {} ),
		identityBasis: 'ids',
	};
}

function responsiveIdentitySources( desktopBody: string, mobileBody: string, documents: { desktop: string; mobile: string } ) {
	// An id a document repeats (a builder's per-instance icon id) names a
	// component template, not one element, so like a runtime id it carries no
	// identity: those elements pair by position under their identified parent.
	const repeated = new Set< string >();
	const load = ( body: string ) => {
		const $ = cheerio.load( `<body>${ body }</body>` );
		const ids = new Map< string, Element >();
		for ( const node of $( '[id]' ).toArray() ) {
			if ( ! isElementNode( node ) || isUnrenderedElement( node ) ) continue;
			const id = $( node ).attr( 'id' ) ?? '';
			if ( ! isStableIdentityId( id ) ) continue;
			if ( ids.has( id ) ) repeated.add( id );
			ids.set( id, node );
		}
		return { $, ids };
	};
	const desktop = load( desktopBody );
	const mobile = load( mobileBody );
	const renamed = perRenderIds( desktop, mobile, documents );
	const { names: attributes, repeated: repeatedAttributes } = discoverIdentityAttributes( desktop.$, mobile.$ );
	const isIdentityId = ( id: string ): boolean => isStableIdentityId( id ) && ! repeated.has( id ) && ! renamed.has( id );
	const attributeOf = ( node: Element ) => attributes.find( name => Boolean( node.attribs[ name ]?.trim() ) && ! repeatedAttributes.has( JSON.stringify( [ name, node.attribs[ name ] ] ) ) );
	return { desktop, mobile, repeated, isIdentityId, attributeOf };
}

function indexResponsiveIdentities( desktopBody: string, mobileBody: string, documents: { desktop: string; mobile: string }, readLinkedStylesheet?: LinkedStylesheetReader ) {
	const { desktop, mobile, repeated, isIdentityId, attributeOf } = responsiveIdentitySources( desktopBody, mobileBody, documents );
	const conflictingTargets = new Set< string >();
	adoptRegeneratedFieldIds( desktop, mobile, documents, repeated, readLinkedStylesheet );
	const { labelledInputs, pairedNodes, preserveFieldIds } = reconcileLabelledInputIds( desktop, mobile, documents, repeated, conflictingTargets, readLinkedStylesheet );
	const identities = new WeakMap<Element, string>();
	// An id only one capture renders (a runtime marking its active component)
	// proves nothing about the counterpart; a discovered attribute both
	// captures carry still does.
	const sourceIds = [ new Set( desktop.ids.keys() ), new Set( mobile.ids.keys() ) ];
	for ( const [ index, document ] of [ desktop, mobile ].entries() ) {
		const otherIds = sourceIds[ 1 - index ] as Set<string>;
		document.ids.clear();
		for ( const node of document.$( 'body *' ).toArray().filter( isElementNode ) ) {
			// Non-rendering subtrees retain the default document's copy, not a
			// component identity that could require per-device splitting.
			if ( isUnrenderedElement( node ) ) continue;
			const id = node.attribs.id;
			const attribute = attributeOf( node );
			// The label travels with its input, whether shared or device-only.
			// Its internal key never replaces an authored id in the output.
			const ownId = id && isIdentityId( id ) ? id : undefined;
			// One-sided fields are inserted before anonymous siblings. A hint
			// before or between them would move to the end of the pair.
			if ( pairedNodes.has( node ) ) {
				const previous = document.$( node ).prev().get( 0 );
				if ( previous && ! pairedNodes.has( previous ) ) conflictingTargets.add( node.tagName === 'label' ? node.attribs.for : id );
			}
			const identity = pairedNodes.has( node ) ? ownId ?? `label:${ node.attribs.for }` :
				ownId && ( otherIds.has( ownId ) || ! attribute ) ? ownId : attribute
				? `attribute-${ createHash( 'sha256' ).update( JSON.stringify( [ attribute, node.attribs[ attribute ] ] ) ).digest( 'hex' ) }` : undefined;
			if ( ! identity ) continue;
			identities.set( node, identity );
			document.ids.set( identity, node );
		}
	}
	const identityOf = ( node: Element ): string | undefined => identities.get( node );
	const nearestIdentityId = ( node: AnyNode ): string | undefined => {
		for ( let current = node.parent; current; current = current.parent ) {
			if ( ! isElementNode( current ) ) continue;
			const id = identityOf( current );
			if ( id ) return id;
		}
		return undefined;
	};
	const identityChain = ( element: Element ): string[] => {
		const chain: string[] = [];
		for ( let current = element.parent; current; current = current.parent ) {
			if ( ! isElementNode( current ) ) continue;
			const id = identityOf( current );
			if ( id ) chain.unshift( id );
		}
		return chain;
	};
	return { desktop, mobile, identityOf, isIdentityId, nearestIdentityId, identityChain, labelledInputs, preserveFieldIds, conflictingTargets };
}

/** Include sibling positions: equal tag chains can lead to different containers. */
function fieldPath( $: cheerio.CheerioAPI, field: Element ): string {
	const parents = $( field ).parents().toArray().map( parent => [ parent.tagName, parent.attribs.id, $( parent ).index() ] );
	return JSON.stringify( [ field.tagName, $( field ).index(), parents ] );
}

/**
 * A form runtime can mint a field's id on every load, so each device's capture
 * names the same control differently. When the label sits in a cell of its own,
 * the device's input would join the default's under one label. Both forms list
 * the same captioned controls in the same places, so the device's field and
 * label take the default's ids. Uncaptioned controls (a popup's search box one
 * capture opened) are ignored. Sibling pairs keep `reconcileLabelledInputIds`.
 */
function adoptRegeneratedFieldIds(
	desktop: { $: cheerio.CheerioAPI; ids: Map< string, Element > },
	mobile: { $: cheerio.CheerioAPI; ids: Map< string, Element > },
	documents: { desktop: string; mobile: string },
	repeated: ReadonlySet< string >,
	readLinkedStylesheet?: LinkedStylesheetReader
): void {
	const place = ( $: cheerio.CheerioAPI, node: Element ) => $( node ).parentsUntil( 'form' ).addBack().toArray().filter( isElementNode ).map( step => [ step.tagName, $( step ).index() ] );
	const fields = ( { $ }: typeof desktop ) => {
		const labels = $( 'label[for]' ).toArray();
		return $( 'form' ).find( 'input,select,textarea' ).toArray().filter( node => ! isUnrenderedElement( node ) ).flatMap( input => {
			const [ label, ...others ] = labels.filter( node => node.attribs.for === input.attribs.id );
			const caption = label && $( label ).text().trim();
			return caption && ! others.length ? [ { input, label, control: JSON.stringify( [ input.tagName, input.attribs.name, input.attribs.type, caption ] ) } ] : [];
		} );
	};
	const wide = fields( desktop ), narrow = fields( mobile );
	if ( wide.length !== narrow.length || wide.some( ( { control }, index ) => control !== narrow[ index ]!.control ) ) return;
	const oneSided = ( id: string | undefined, node: Element, own: typeof desktop, other: typeof desktop ) => Boolean( id ) && ! repeated.has( id! ) && own.ids.get( id! ) === node && ! other.ids.has( id! );
	const renames = new Map< string, string >();
	for ( const [ index, left ] of wide.entries() ) {
		const right = narrow[ index ]!;
		if ( left.input.attribs.id === right.input.attribs.id ) continue;
		// An id another control carries on the other device proves no pairing.
		if ( ! oneSided( left.input.attribs.id, left.input, desktop, mobile ) || ! oneSided( right.input.attribs.id, right.input, mobile, desktop ) ) return;
		if ( left.label.parent === left.input.parent || right.label.parent === right.input.parent ) continue;
		if ( JSON.stringify( [ place( desktop.$, left.input ), place( desktop.$, left.label ) ] ) !== JSON.stringify( [ place( mobile.$, right.input ), place( mobile.$, right.label ) ] ) ) continue;
		renames.set( right.input.attribs.id!, left.input.attribs.id! );
		if ( oneSided( left.label.attribs.id, left.label, desktop, mobile ) && oneSided( right.label.attribs.id, right.label, mobile, desktop ) )
			renames.set( right.label.attribs.id!, left.label.attribs.id! );
	}
	if ( ! renames.size || stylesheetsReferenceIds( [ documents.desktop, documents.mobile ], new Set( [ ...renames.keys(), ...renames.values() ] ), readLinkedStylesheet, 'all' ) ) return;
	for ( const [ from, to ] of renames ) {
		const node = mobile.ids.get( from )!;
		mobile.ids.delete( from );
		mobile.ids.set( to, node );
	}
	for ( const node of mobile.$( '[id],[for],[aria-labelledby],[aria-describedby]' ).toArray() ) for ( const name of [ 'id', 'for', 'aria-labelledby', 'aria-describedby' ] ) {
		const value = node.attribs[ name ];
		if ( value ) node.attribs[ name ] = value.split( /(\s+)/ ).map( token => renames.get( token ) ?? token ).join( '' );
	}
}

function reconcileLabelledInputIds(
	desktop: { $: cheerio.CheerioAPI; ids: Map< string, Element > },
	mobile: { $: cheerio.CheerioAPI; ids: Map< string, Element > },
	documents: { desktop: string; mobile: string },
	repeated: ReadonlySet< string >,
	conflictingTargets: Set< string >,
	readLinkedStylesheet?: LinkedStylesheetReader
) {
	const labelledInputs = new Set< string >();
	const pairedNodes = new WeakSet< Element >();
	// A generated id can shift between controls, even across forms. Leave
	// the original component identities intact if the captures disagree.
	const controls = ( { $, ids }: typeof desktop ) => {
		const fields = new Map< string, string >();
		const elements = $( 'input,select,textarea' ).toArray().filter( node => ! isUnrenderedElement( node ) );
		if ( ! elements.length ) return fields;
		const labels = new Map< string, string[] >();
		for ( const label of $( 'label[for]' ).toArray() ) {
			const id = label.attribs.for!;
			// Splitting a sibling pair can displace another field's label
			// when the label and input travel under separate parents.
			const field = ids.get( id );
			if ( field?.tagName === 'input' && field.parent !== label.parent ) return undefined;
			const texts = labels.get( id ) ?? [];
			const markup = $( label ).clone();
			markup.find( '*' ).removeAttr( NODE_ID_ATTRIBUTE ).removeAttr( RECONCILE_NODE_ATTRIBUTE );
			texts.push( markup.html() ?? '' );
			labels.set( id, texts );
		}
		for ( const [ index, field ] of elements.entries() ) {
			const { id, name, type } = field.attribs;
			// Positional keys cannot collide with stable ids and never enter the DOM.
			const key = id && ids.get( id ) === field ? id : `:${ index }`;
			const caption = ( id && labels.get( id ) ) || $( field ).closest( 'label' ).text();
			fields.set( key, JSON.stringify( [ index, field.tagName, name, type, caption ] ) );
		}
		return fields;
	};
	const wide = controls( desktop ), narrow = controls( mobile );
	if ( ! wide || ! narrow || wide.size !== narrow.size ) return { labelledInputs, pairedNodes, preserveFieldIds: undefined };
	// Compare the fields in document order, independent of generated ids.
	const narrowFields = narrow.values();
	for ( const field of wide.values() ) {
		if ( field !== narrowFields.next().value ) return { labelledInputs, pairedNodes, preserveFieldIds: undefined };
	}
	for ( const id of new Set( [ ...wide.keys(), ...narrow.keys() ] ) ) {
		if ( desktop.ids.has( id ) && mobile.ids.has( id ) && ( repeated.has( id ) || wide.get( id ) !== narrow.get( id ) ) ) {
			return { labelledInputs, pairedNodes, preserveFieldIds: undefined };
		}
	}
	// One-sided identities move independently. If a row changes wrappers,
	// even marking the pair without renaming it can reorder or duplicate fields.
	const targets = ( $: cheerio.CheerioAPI ) => $( 'form label[for]' ).toArray().map( label => label.attribs.for! );
	const leftTargets = targets( desktop.$ ), rightTargets = targets( mobile.$ );
	if ( JSON.stringify( leftTargets ) !== JSON.stringify( rightTargets ) ) {
		const structure = ( $: cheerio.CheerioAPI ) => $( 'form,label,input,textarea,select,button' ).toArray().map( node => fieldPath( $, node ) );
		if ( JSON.stringify( structure( desktop.$ ) ) !== JSON.stringify( structure( mobile.$ ) ) ) {
			for ( const id of [ ...leftTargets, ...rightTargets ] ) conflictingTargets.add( id );
			return { labelledInputs, pairedNodes, preserveFieldIds: undefined };
		}
	}
	const candidates = ( side: typeof desktop, other: typeof desktop, html: string, otherHtml: string ) => {
		const { $, ids } = side;
		const fields = new Map< string, { id: string; input: Element; label: Element; safe: boolean; positions: number[] }[] >();
		for ( const input of $( 'form input[id]' ).toArray() ) {
			const id = input.attribs.id!;
			if ( ! id || repeated.has( id ) || other.ids.has( id ) ) continue;
			const parent = $( input ).parent();
			const children = parent.children().toArray();
			const labels = children.filter( node => node.tagName === 'label' && node.attribs.for === id );
			const label = labels[ 0 ];
			if ( labels.length !== 1 || ! label || ! $( label ).text().trim() || $( label ).children().length ) continue;
			const path: { tag: string; id?: string; index: number }[] = [];
			let anchor: string | undefined;
			for ( let node = parent.get( 0 ); node && node.tagName !== 'body'; node = $( node ).parent().get( 0 ) ) {
				const { id: ancestorId } = node.attribs;
				if ( ancestorId && ! repeated.has( ancestorId ) && ids.get( ancestorId ) === node && other.ids.has( ancestorId ) ) {
					anchor = ancestorId;
					break;
				}
				path.push( { tag: node.tagName, id: ancestorId, index: $( node ).index() } );
			}
			if ( ! anchor ) continue;
			if ( ids.get( id ) === input ) {
				// A shared attribute must not collapse only one half of a pair.
				pairedNodes.add( input );
				pairedNodes.add( label );
			}
			// An extra hint prevents renaming, but the label still travels with its field.
			if ( children.length !== 2 ) continue;
			const attributes = ( node: Element, excluded: string ) => Object.entries( node.attribs )
				.filter( ( [ name ] ) => name !== excluded && name !== NODE_ID_ATTRIBUTE && name !== RECONCILE_NODE_ATTRIBUTE && name !== 'class' )
				.sort( ( [ left ], [ right ] ) => left.localeCompare( right ) );
			const form = $( input ).closest( 'form' );
			const owner = [ 'id', 'name', 'action', 'method', 'enctype' ].map( name => form.attr( name ) );
			const key = JSON.stringify( [ anchor, owner, path.map( ( { tag, id } ) => [ tag, id ] ), children.indexOf( label ), attributes( input, 'id' ), attributes( label, 'for' ), $( label ).text() ] );
			// The only occurrences allowed are the input ID and its own label.
			const safe = ids.get( id ) === input && ! otherHtml.includes( id ) &&
				html.split( id ).length === 3;
			const matches = fields.get( key ) ?? [];
			matches.push( { id, input, label, safe, positions: path.map( entry => entry.index ) } );
			fields.set( key, matches );
		}
		return fields;
	};

	const desktopFields = candidates( desktop, mobile, documents.desktop, documents.mobile );
	const mobileFields = candidates( mobile, desktop, documents.mobile, documents.desktop );
	const renames: { id: string; mobileId: string; input: Element; label: Element }[] = [];
	for ( const [ key, left ] of desktopFields ) {
		const right = mobileFields.get( key );
		if ( left.length !== 1 || right?.length !== 1 || ! left[ 0 ]!.safe || ! right[ 0 ]!.safe ) continue;
		if ( left[ 0 ]!.positions.some( ( index, depth ) => index !== right[ 0 ]!.positions[ depth ] ) ) continue;
		const { id } = left[ 0 ]!;
		const { id: mobileId, input, label } = right[ 0 ]!;
		renames.push( { id, mobileId, input, label } );
		labelledInputs.add( id );
		labelledInputs.add( mobileId );
	}
	// A stylesheet can prevent renaming without preventing page reconciliation.
	if ( labelledInputs.size && stylesheetsReferenceIds( [ documents.desktop, documents.mobile ], labelledInputs, readLinkedStylesheet, 'all' ) ) {
		return { labelledInputs: new Set< string >(), pairedNodes, preserveFieldIds: labelledInputs };
	}
	for ( const { id, mobileId, input, label } of renames ) {
		input.attribs.id = id;
		label.attribs.for = id;
		// Let normal shared-identity projection retain the field's device classes.
		mobile.ids.delete( mobileId );
		mobile.ids.set( id, input );
	}
	return { labelledInputs, pairedNodes, preserveFieldIds: undefined };
}

/**
 * Ids a runtime names afresh on every render (a client-rendered design whose
 * element ids are generated per load) differ between the desktop and the phone
 * load of one component, though the grammar looks stable. Such a pair keeps one
 * component as a desktop-only and a phone-only copy, and the export ships its
 * text and images twice. An id only one capture renders is a per-render name
 * when the other capture renders a one-sided id at the same place: under the
 * same nearest shared id, through the same tag and class chain, with the same
 * text, at the same ordinal among such elements. Neither id may be referenced
 * by its document (a `#id` selector, a fragment link, an ARIA or label
 * reference), so dropping the identity loses nothing an author pointed at. The
 * pair then carries no identity, like a runtime id, and pairs by position under
 * its identified parent. A device-only component with its own id has no such
 * counterpart and stays one-sided.
 */
function perRenderIds(
	desktop: { $: cheerio.CheerioAPI; ids: Map< string, Element > },
	mobile: { $: cheerio.CheerioAPI; ids: Map< string, Element > },
	documents?: { desktop: string; mobile: string }
): Set< string > {
	const renamed = new Set< string >();
	const shared = ( id: string ) => desktop.ids.has( id ) && mobile.ids.has( id );
	const unreferenced = ( id: string, html: string | undefined ) => html === undefined || html.split( id ).length - 1 <= 1;
	const slots = ( side: typeof desktop, other: typeof desktop, html: string | undefined ) => {
		const found = new Map< string, string[] >();
		for ( const [ id, node ] of side.ids ) {
			if ( other.ids.has( id ) || ! unreferenced( id, html ) ) continue;
			const chain: string[] = [];
			let anchor = 'body';
			for ( let current: AnyNode | null = node; current; current = current.parent ) {
				if ( ! isElementNode( current ) || current.name === 'body' ) break;
				const ownId = current.attribs.id;
				if ( current !== node && ownId && shared( ownId ) ) { anchor = ownId; break; }
				chain.unshift( `${ current.name }.${ ( current.attribs.class ?? '' ).split( /\s+/ ).filter( Boolean ).sort().join( '.' ) }` );
			}
			const key = JSON.stringify( [ anchor, chain, side.$( node ).text().replace( /\s+/g, ' ' ).trim() ] );
			found.set( key, [ ...( found.get( key ) ?? [] ), id ] );
		}
		return found;
	};
	const desktopSlots = slots( desktop, mobile, documents?.desktop );
	const mobileSlots = slots( mobile, desktop, documents?.mobile );
	for ( const [ key, desktopIds ] of desktopSlots ) {
		const mobileIds = mobileSlots.get( key );
		// Equal counts only: an extra one-sided element on either side could be
		// a device-only component, and ordinal pairing would then guess.
		if ( ! mobileIds || mobileIds.length !== desktopIds.length ) continue;
		for ( const id of [ ...desktopIds, ...mobileIds ] ) renamed.add( id );
	}
	return renamed;
}

/** Check whether the stable identities anchor a safe merge and locate the unmatched roots. */
function reconcileIdentityAncestry( indexed: ReturnType< typeof indexResponsiveIdentities >, deviceKey: string | undefined, cannotMerge: ( reason: string ) => undefined ) {
	const { desktop: { ids: desktopIds }, mobile: { $: $m, ids: mobileIds }, identityOf, nearestIdentityId, identityChain } = indexed;
	const mobileOnlyIds: string[] = [];
	const desktopOnlyIds: string[] = [];
	let sharedIdCount = 0;
	for ( const [ id ] of mobileIds ) {
		if ( desktopIds.has( id ) ) sharedIdCount++;
		else mobileOnlyIds.push( id );
	}
	for ( const [ id ] of desktopIds ) if ( ! mobileIds.has( id ) ) desktopOnlyIds.push( id );
	// Without a single shared id there is nothing to anchor one tree to.
	if ( sharedIdCount === 0 ) return cannotMerge( 'No shared stable element identities' );
	// A mobile-only subtree maps when its outermost mobile-only element hangs
	// from a shared ancestor. Mobile-only elements nested inside it (a phone
	// menu's overlay inside the menu) travel with that subtree and need no home
	// of their own; an outermost element with no shared ancestor has none.
	const outermostMobileOnlyIds: string[] = [];
	for ( const id of mobileOnlyIds ) {
		const ancestor = nearestIdentityId( mobileIds.get( id ) as Element );
		if ( ancestor && ! desktopIds.has( ancestor ) && mobileIds.has( ancestor ) ) continue;
		// Without an identified ancestor the element hangs from <body>, which
		// both documents share by construction.
		if ( ancestor && ! desktopIds.has( ancestor ) ) return cannotMerge( 'Device-only component has no shared ancestor' );
		outermostMobileOnlyIds.push( id );
	}
	// The same id must hang from the same shared ancestors in both captures, or
	// the documents nest their components differently and one tree cannot serve
	// both. A wrapper only one capture renders (a desktop transition layer) is
	// not a nesting difference: it stays in the tree, hidden on the other side.
	const shared = ( id: string ): boolean => desktopIds.has( id ) && mobileIds.has( id );
	// Identity alone does not account for anonymous layout containers. Compare
	// wrapper counts in each interval between shared ancestors, not just total
	// depth: dropping a phone row/cell (or retaining a desktop absolute box)
	// cannot be repaired by projecting styles onto the shared component. Treat
	// every wrapper as potentially layout-bearing; CSS selectors and inherited
	// sizing make an authored-property whitelist insufficient. Equal-depth trees
	// remain eligible for the existing paired inline/class projection, including
	// builders that only restyle their wrappers. Device-key reconciliation keeps
	// divergent placements separately rather than collapsing them.
	const wrapperIntervals = ( element: Element ): number[] => {
		const intervals = [ 0 ];
		for ( let parent = element.parent; parent && isElementNode( parent ) && parent.tagName !== 'body'; parent = parent.parent ) {
			if ( shared( identityOf( parent ) ?? '' ) ) intervals.push( 0 );
			else intervals[ intervals.length - 1 ]!++;
		}
		return intervals;
	};
	for ( const [ id, desktopElement ] of desktopIds ) {
		if ( ! mobileIds.has( id ) ) continue;
		const desktopChain = identityChain( desktopElement ).filter( shared );
		const mobileChain = identityChain( mobileIds.get( id ) as Element ).filter( shared );
		// A device document may hold a component under another shared parent; the
		// device projection ships that one component per device.
		if (
			! deviceKey &&
			( desktopChain.length !== mobileChain.length ||
				desktopChain.some( ( value, index ) => value !== mobileChain[ index ] ) )
		)
			return cannotMerge( 'Shared component ancestry differs' );
		if ( ! deviceKey ) {
			const desktopWrappers = wrapperIntervals( desktopElement );
			const mobileWrappers = wrapperIntervals( mobileIds.get( id ) as Element );
			if ( desktopWrappers.some( ( count, index ) => count !== mobileWrappers[ index ] ) )
				return cannotMerge( 'Shared component wrapper ancestry differs' );
		}
	}
	// Text the mobile capture rendered must live inside a mapped parent, or the
	// documents carry different content and collapsing would drop it. Script
	// and style bodies are not content.
	const unmappedText = ( node: AnyNode ): boolean => {
		for ( const child of childNodes( node ) ) {
			if ( child.type === 'text' ) {
				if ( ( child.data ?? '' ).trim() !== '' && nearestIdentityId( child ) === undefined )
					return true;
			} else if (
				isElementNode( child ) &&
				! UNRENDERED_TAGS.has( child.tagName ) &&
				unmappedText( child )
			)
				return true;
		}
		return false;
	};
	if ( unmappedText( $m.root()[ 0 ] ) ) return cannotMerge( 'Device text has no stable identified parent' );

	return { shared, sharedIdCount, desktopOnlyIds, outermostMobileOnlyIds };
}

/** Shared components the device renders inside a device-only island, with their copy in the default tree. */
type IslandComponents = Map< string, { island: cheerio.Cheerio< Element >; component: Element } >;

/** Preserve device-only islands under the corresponding desktop parents. */
function placeIdentityIslands( indexed: ReturnType< typeof indexResponsiveIdentities >, ancestry: NonNullable< ReturnType< typeof reconcileIdentityAncestry > >, deviceKey: string | undefined, cannotMerge: ( reason: string ) => undefined ) {
	const { desktop: { $: $d, ids: desktopIds }, mobile: { $: $m, ids: mobileIds }, identityOf, nearestIdentityId } = indexed;
	const { shared, desktopOnlyIds, outermostMobileOnlyIds } = ancestry;
	// A desktop-only wrapper around shared components must keep rendering on
	// mobile, or hiding it would hide them too; only leaf-side desktop-only
	// elements are hidden at or below the switch width.
	let hiddenDesktopOnly = 0;
	for ( const id of desktopOnlyIds ) {
		const element = $d( desktopIds.get( id ) as Element );
		const wrapsShared = element
			.find( '*' )
			.toArray()
			.some( ( node ) => shared( identityOf( node ) ?? '' ) );
		if ( wrapsShared ) continue;
		element.addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
		hiddenDesktopOnly++;
	}
	// A mobile-only element's real parent is often id-less (a mesh grid
	// container whose rules place children with `> [id=…]`), so it goes under
	// the desktop element at the same path below the shared ancestor. Each step
	// resolves by an identical class list or, failing that, the same tag at the
	// same position among id-less siblings. An unresolvable path ships the shared
	// ancestor once per device, or keeps both documents without a device key,
	// rather than misplacing the element.
	type Insertion = { parent: cheerio.Cheerio< Element >; mobileParent: cheerio.Cheerio< Element >; island: Element; index: number; html: string };
	const idlessChildren = ( $: cheerio.CheerioAPI, node: cheerio.Cheerio< Element > ) =>
		node
			.children()
			.toArray()
			.filter( ( child ) => ! $( child ).attr( 'id' ) && ! identityOf( child ) );
	const insertions: Insertion[] = [];
	const insertedWrappers = new Set< Element >();
	const unplacedIn = new Set< string >();
	placing: for ( const id of outermostMobileOnlyIds ) {
		const mobileElement = mobileIds.get( id ) as Element;
		const ancestorId = nearestIdentityId( mobileElement );
		const path: Element[] = [];
		for ( let current = mobileElement.parent; current; current = current.parent ) {
			if ( ! isElementNode( current ) ) continue;
			if ( ancestorId ? identityOf( current ) === ancestorId : current.tagName === 'body' ) break;
			path.unshift( current );
		}
		let parent = ancestorId ? $d( desktopIds.get( ancestorId ) as Element ) : $d( 'body' );
		let mobileParent = ancestorId ? $m( mobileIds.get( ancestorId ) as Element ) : $m( 'body' );
		// An id-less wrapper only the phone renders (a hover overlay a phone
		// layout shows at rest) has no desktop step to resolve. When it holds
		// no shared component, it is itself the mobile-only island.
		let island: Element = mobileElement;
		for ( const step of path ) {
			const candidates = idlessChildren( $d, parent ).filter( ( child ) => child.tagName === step.tagName );
			const mobileSiblings = idlessChildren( $m, mobileParent ).filter(
				( child ) => child.tagName === step.tagName
			);
			const stepClass = $m( step ).attr( 'class' ) ?? '';
			const byClass = candidates.filter( ( child ) => ( $d( child ).attr( 'class' ) ?? '' ) === stepClass );
			const match =
				byClass.length === 1
					? byClass[ 0 ]
					: candidates.length === mobileSiblings.length
					? candidates[ mobileSiblings.indexOf( step ) ]
					: undefined;
			if ( ! match ) {
				const mobileOnlyWrapper =
					byClass.length === 0 &&
					( candidates.length === 0 || candidates.length < mobileSiblings.length ) &&
					! $m( step )
						.find( '*' )
						.toArray()
						.some( ( node ) => shared( identityOf( node ) ?? '' ) );
				if ( ! mobileOnlyWrapper && deviceKey && ancestorId ) {
					unplacedIn.add( ancestorId );
					continue placing;
				}
				if ( ! mobileOnlyWrapper ) return cannotMerge( 'Device-only component placement could not be resolved' );
				island = step;
				break;
			}
			parent = $d( match );
			mobileParent = $m( step );
		}
		if ( island !== mobileElement ) {
			if ( insertedWrappers.has( island ) ) continue;
			insertedWrappers.add( island );
		}
		const element = $m( island );
		element.addClass( RESPONSIVE_MOBILE_ONLY_CLASS );
		insertions.push( { parent, mobileParent, island, index: element.index(), html: $m.html( element ) ?? '' } );
	}
	if ( deviceKey ) hiddenDesktopOnly += hideIslandCounterparts( indexed, insertions );
	// Descending sibling positions keep earlier insertions from shifting a
	// later one's reference child.
	insertions.sort( ( a, b ) => b.index - a.index );
	const carried: IslandComponents = new Map();
	for ( const insertion of insertions ) {
		const parent = insertion.parent;
		const children = parent.children();
		const island = $d( insertion.html ) as cheerio.Cheerio< Element >;
		if ( insertion.index < children.length ) children.eq( insertion.index ).before( island );
		else parent.append( island );
		const own = $m( insertion.island ).find( '*' ).toArray();
		const copies = island.find( '*' ).toArray();
		if ( own.length === copies.length ) own.forEach( ( node, index ) => {
			const id = identityOf( node );
			if ( id && shared( id ) ) carried.set( id, { island, component: copies[ index ]! } );
		} );
	}
	return { hiddenDesktopOnly, inserted: insertions.length, unplacedIn, carried };
}

/** What a reader gets from a subtree: its text runs, media and controls, each with its count. */
function renderedContent( roots: readonly Element[] ): Map< string, number > {
	const content = new Map< string, number >();
	const add = ( key: string ) => content.set( key, ( content.get( key ) ?? 0 ) + 1 );
	const visit = ( node: AnyNode ): void => {
		if ( node.type === 'text' ) {
			const text = ( node.data ?? '' ).replace( /\s+/g, ' ' ).trim();
			if ( text ) add( `text ${ text }` );
		}
		if ( ! isElementNode( node ) || UNRENDERED_TAGS.has( node.tagName ) ) return;
		const reference = referenceOf( node );
		if ( reference || CONTENT_TAGS.has( node.tagName ) ) add( `${ node.tagName } ${ reference }` );
		childNodes( node ).forEach( visit );
	};
	roots.forEach( visit );
	return content;
}

/**
 * Hides, on this device, an id-less desktop element whose content the device
 * renders inside an island placed beside it (a list the phone puts in a
 * collapsible panel). The child walk cannot do this for device documents: it
 * stops at the first wrapper whose classes differ, and hiding every child it
 * leaves unmatched would drop content no island replaces. So the island must
 * carry all of the element's content, and the device's other children of that
 * parent must not carry it again.
 */
function hideIslandCounterparts( indexed: ReturnType< typeof indexResponsiveIdentities >, insertions: readonly { parent: cheerio.Cheerio< Element >; mobileParent: cheerio.Cheerio< Element >; island: Element }[] ): number {
	const { desktop: { $: $d }, mobile: { ids: mobileIds }, identityOf } = indexed;
	const placed = new Map< Element, { mobileParent: Element; islands: Set< Element > } >();
	for ( const { parent, mobileParent, island } of insertions ) {
		const entry = placed.get( parent.get( 0 )! ) ?? { mobileParent: mobileParent.get( 0 )!, islands: new Set< Element >() };
		entry.islands.add( island );
		placed.set( parent.get( 0 )!, entry );
	}
	let hidden = 0;
	for ( const [ parent, { mobileParent, islands } ] of placed ) {
		const carried = renderedContent( [ ...islands ] );
		const elsewhere = renderedContent( childNodes( mobileParent ).filter( isElementNode ).filter( child => ! islands.has( child ) ) );
		for ( const child of childNodes( parent ).filter( isElementNode ) ) {
			const subtree = [ child, ...$d( child ).find( '*' ).toArray() ];
			if ( identityOf( child ) || subtree.some( node => placed.has( node ) || mobileIds.has( identityOf( node ) ?? '' ) ) ) continue;
			const content = [ ...renderedContent( [ child ] ) ];
			if ( content.length === 0 || content.some( ( [ key, count ] ) => ( carried.get( key ) ?? 0 ) < count ) ) continue;
			if ( content.every( ( [ key, count ] ) => ( elsewhere.get( key ) ?? 0 ) >= count ) ) continue;
			$d( child ).addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
			hidden++;
		}
	}
	return hidden;
}

function responsiveClassAliases( $d: cheerio.CheerioAPI, desktopHtml: string, mobileHtml: string, deviceKey: string | undefined ) {
	const classAliases = new Map<string, string>();
	const desktopClassTokens = new Set<string>();
	$d( '[class]' ).each( ( _index, node ) =>
		( $d( node ).attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean ).forEach( ( token ) => desktopClassTokens.add( token ) )
	);
	const retainedClassTokens = new Set<string>();
	const desktopClassAliases = new Map<string, string>();
	const desktopStyledClasses = new Set( [ ...styleBlocks( desktopHtml ).join( '' ).matchAll( /\.(-?[_a-zA-Z][\w-]*)/g ) ].map( match => match[ 1 ] as string ) );
	const bodyClasses = ( html: string ) => {
		const attributes = bodyAttributes( html );
		return ( cheerio.load( `<body${ attributes }></body>` )( 'body' ).attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
	};
	const desktopBodyClasses = new Set( bodyClasses( desktopHtml ) );
	for ( const token of deviceKey ? [] : bodyClasses( mobileHtml ) ) {
		if ( desktopBodyClasses.has( token ) ) continue;
		if ( desktopClassTokens.has( token ) ) retainedClassTokens.add( token );
		classAliases.set( token, `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }class-${ createHash( 'sha256' ).update( token ).digest( 'hex' ).slice( 0, 12 ) }` );
	}
	return { classAliases, desktopClassTokens, retainedClassTokens, desktopClassAliases, desktopStyledClasses };
}

function projectDeviceAttributes( d: cheerio.Cheerio< Element >, m: cheerio.Cheerio< Element >, path: string, deviceKey: string, defaultKey: string | undefined, divergedRoots: Set< string >, deviceInlineRestores: Array< () => void > ): boolean {
	// Stable ids cannot override each document's resolved URL identity: a
	// component whose viewports link or embed different destinations (a
	// rotating partner strip) ships once per viewport, like a re-parented one.
		if ( d.get( 0 )!.tagName !== m.get( 0 )!.tagName ||
			d.contents().filter( ( _i, node ) => node.type === 'text' ).text() !== m.contents().filter( ( _i, node ) => node.type === 'text' ).text() ||
			d.attr( 'sizes' ) !== m.attr( 'sizes' ) ) {
			divergedRoots.add( path.split( '/' )[ 0 ] as string );
			return false;
		}
		// A class token is a per-device attribute like an inline style, not
		// a structural difference: the selected device's runtime swaps the
		// recorded tokens, leaving any token added after reconciliation.
		const ownClasses = ( d.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( token => token && token !== RESPONSIVE_DESKTOP_ONLY_CLASS && token !== RESPONSIVE_MOBILE_ONLY_CLASS ).join( ' ' );
		// Tokens either capture marked as runtime state (a scroll entrance that
		// had already fired in one capture) are the page's own runtime, not a
		// per-device class: the runtime re-applies them on every device.
		const runtimeState = new Set( [ d, m ].flatMap( node => ( node.attr( RUNTIME_STATE_CLASSES ) ?? '' ).split( /\s+/ ).filter( Boolean ) ) );
		const authored = ( classes: string ) => classes.split( /\s+/ ).filter( token => token && ! runtimeState.has( token ) ).join( ' ' );
		if ( authored( ownClasses ) !== authored( m.attr( 'class' ) ?? '' ) ) {
			d.attr( 'data-blocks-engine-capture-device-class', JSON.stringify( { ...( defaultKey ? { [ defaultKey ]: ownClasses } : {} ), [ deviceKey ]: m.attr( 'class' ) ?? '' } ) );
			const original = m.attr( 'class' );
			deviceInlineRestores.push( () => { if ( original === undefined ) m.removeAttr( 'class' ); else m.attr( 'class', original ); } );
			m.attr( 'class', d.attr( 'class' ) ?? '' );
		}
		// Keep native inline priority instead of promoting declarations to !important.
		if ( ! sameInlineStyle( d.attr( 'style' ), m.attr( 'style' ) ) ) {
			d.attr( 'data-blocks-engine-capture-device-inline', JSON.stringify( { [ deviceKey ]: m.attr( 'style' ) ?? '' } ) );
			const original = m.attr( 'style' );
			deviceInlineRestores.push( () => { if ( original === undefined ) m.removeAttr( 'style' ); else m.attr( 'style', original ); } );
			m.attr( 'style', d.attr( 'style' ) ?? '' );
		}
	return true;
}

/**
 * Whether a class only one capture gives an element sizes a button inside it
 * (a cover whose phone state shrinks its play button). A reader that resolves
 * a control's box from the shared markup sees the default's classes alone, so
 * such a component ships once per device. Only the component the
 * button belongs to does, not one further out, and never with a form: its
 * fields would repeat.
 */
function deviceClassSizesButton( options: IdentityProjectionOptions ): ( d: cheerio.Cheerio< Element >, m: cheerio.Cheerio< Element > ) => boolean {
	const { desktop: { $: $d }, mobile: { $: $m } } = options.indexed;
	const sizing: { desktop?: string[]; mobile?: string[] } = {};
	const selectors = ( side: 'desktop' | 'mobile' ) => sizing[ side ] ??= styleBlocks( options.styles[ side ] ).flatMap( block => {
		const found: string[] = [];
		try {
			parseCss( block ).walkDecls( /^(?:width|height)$/i, ( { parent } ) => { if ( parent?.type === 'rule' ) found.push( ...( parent as Rule ).selectors ); } );
		} catch { /* Invalid CSS sizes nothing. */ }
		return found;
	} );
	const tokens = ( node: cheerio.Cheerio< Element > ) => ( node.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
	return ( d, m ) => {
		const left = tokens( d ), right = tokens( m );
		const sizes = ( side: 'desktop' | 'mobile', $: cheerio.CheerioAPI, node: cheerio.Cheerio< Element >, own: string[] ) => {
			const buttons = own.length ? node.find( 'button' ).toArray().filter( button => $( button ).closest( '[id]' ).get( 0 ) === node.closest( '[id]' ).get( 0 ) ) : [];
			return buttons.length > 0 && selectors( side ).some( selector => own.some( token => selector.includes( `.${ cssIdentifier( token ) }` ) ) &&
				buttons.some( button => { try { return $( button ).is( selector ); } catch { return false; } } ) );
		};
		return ! d.closest( 'form' ).length && ! d.find( 'form' ).length &&
			( sizes( 'desktop', $d, d, left.filter( token => ! right.includes( token ) ) ) || sizes( 'mobile', $m, m, right.filter( token => ! left.includes( token ) ) ) );
	};
}

/**
 * The still a player keeps beside its video and hides while the video plays.
 * It paints on neither device and its inline style sizes its box, so one image
 * serves both: `srcset` keeps the default's file for its pixel ratio and the
 * device's for a denser screen. Splitting it would put two stills beside one video.
 */
function isHiddenVideoStill( node: cheerio.Cheerio< Element > ): boolean {
	return node.get( 0 )?.tagName === 'img' && node.siblings( 'video' ).length === 1 && node.siblings( 'img,picture' ).length === 0 && hasInlineBox( node ) &&
		inlineDeclarations( node.attr( 'style' ) ?? '' ).some( declaration => /^opacity\s*:\s*0(?:\.0+)?$/i.test( declaration ) );
}

function shareHiddenVideoStill( d: cheerio.Cheerio< Element >, m: cheerio.Cheerio< Element >, restores: Array< () => void > ): void {
	if ( ! isHiddenVideoStill( d ) || ! isHiddenVideoStill( m ) || ! sameInlineStyle( d.attr( 'style' ), m.attr( 'style' ) ) ) return;
	const [ own, other ] = [ d, m ].map( node => srcsetCandidates( node.attr( 'srcset' ) ?? '' ).sort( ( left, right ) => left.size - right.size ) ) as [ SrcsetCandidate[], SrcsetCandidate[] ];
	if ( own.length < 2 || other.length < 2 || [ ...own, ...other ].some( ( { density } ) => ! density ) ) return;
	const densest = other.at( -1 )!;
	// The same base file is the same request.
	if ( own[ 0 ]!.url !== other[ 0 ]!.url )
		d.attr( 'srcset', [ ...own.filter( ( { size } ) => size < densest.size ), densest ].map( ( { url, size } ) => `${ url } ${ size }x` ).join( ', ' ) );
	const target = m.get( 0 )!;
	const set = ( name: string, value: string | undefined ) => { if ( value === undefined ) delete target.attribs[ name ]; else target.attribs[ name ] = value; };
	for ( const name of [ 'src', 'srcset', 'sizes', 'width', 'height' ] ) {
		const original = target.attribs[ name ];
		restores.push( () => set( name, original ) );
		set( name, d.attr( name ) );
	}
}

interface IdentityProjectionOptions {
	indexed: ReturnType< typeof indexResponsiveIdentities >;
	shared: ( id: string ) => boolean;
	switchWidth: number;
	deviceKey?: string;
	defaultKey?: string;
	learnedTransforms: string[];
	aliases: ReturnType< typeof responsiveClassAliases >;
	/** Each capture's document, for the stylesheets its layout depends on. */
	styles: { desktop: string; mobile: string };
}

interface IdentityProjectionState {
	divergedRoots: Set< string >;
	/** Components a device holds under other shared parents; those parents still match. */
	reparented: ReadonlySet< string >;
	/** Components a device renders in another order among the same siblings; also in `divergedRoots`. */
	reordered: ReadonlySet< string >;
	deviceInlineRestores: Array< () => void >;
	desktopRules: string[];
	mobileRules: string[];
	learnedPhoneRules: string[];
	incompatibleEntrance: boolean;
	projectedElements: number;
	anonymousMobileOnly: number;
	hiddenDesktopOnly: number;
	/** Device elements left without a counterpart: the component walked, then the identities inside, and how to ship the element where that is known. */
	unpaired: { ids: string[]; place?: () => void }[];
}

type IdentityWalk = ( desktop: cheerio.Cheerio< Element >, mobile: cheerio.Cheerio< Element >, path: string ) => void;

/**
 * Shared siblings a device renders in another order (a phone stacking the text
 * column above the picture the desktop starts with). One tree has one order, so
 * the fewest siblings, by the text they hold, ship once per device. A sibling
 * both stylesheets place themselves (a grid area, an absolute box) sits where
 * they say in either order. Labels and fields keep their own pairing rules.
 */
function reorderedSiblings( indexed: ReturnType< typeof indexResponsiveIdentities >, styles: { desktop: string; mobile: string }, shared: ( id: string ) => boolean ): string[] {
	const { desktop: { $: $d, ids: desktopIds }, mobile: { $: $m, ids: mobileIds } } = indexed;
	const groups = new Map< Element, { id: string; index: number; weight: number }[] >();
	for ( const [ id, node ] of mobileIds ) {
		const own = desktopIds.get( id );
		if ( ! own || ! shared( id ) || ! isElementNode( node.parent as AnyNode ) || [ 'label', 'input', 'select', 'textarea' ].includes( node.tagName ) ) continue;
		const parent = node.parent as Element;
		const group = groups.get( parent ) ?? [];
		const first = group[ 0 ] && desktopIds.get( group[ 0 ].id );
		if ( first && first.parent !== own.parent ) continue;
		group.push( { id, index: $d( own ).index(), weight: 1 + $m( node ).text().trim().length } );
		groups.set( parent, group );
	}
	const placing = ( html: string ) => styleBlocks( html ).flatMap( block => {
		const selectors: string[] = [];
		try {
			parseCss( block ).walkDecls( declaration => {
				const rule = declaration.parent;
				if ( rule?.type !== 'rule' || rule.parent?.type !== 'root' ) return;
				if ( /^grid-(?:area|row|row-start)$/i.test( declaration.prop ) ? ! /^auto\b/i.test( declaration.value ) : /^position$/i.test( declaration.prop ) && /^(?:absolute|fixed)\b/i.test( declaration.value ) )
					selectors.push( ( rule as Rule ).selector );
			} );
		} catch { /* Invalid CSS places nothing. */ }
		return selectors;
	} );
	let rules: { desktop: string[]; mobile: string[] } | undefined;
	const places = ( $: cheerio.CheerioAPI, node: Element, selectors: string[] ) => selectors.some( selector => {
		try { return $( node ).is( selector ); } catch { return false; }
	} );
	const moved: string[] = [];
	for ( const group of groups.values() ) {
		if ( group.every( ( { index }, position ) => position === 0 || index > group[ position - 1 ]!.index ) ) continue;
		rules ??= { desktop: placing( styles.desktop ), mobile: placing( styles.mobile ) };
		const { desktop, mobile } = rules;
		const flowing = group.filter( ( { id } ) => ! places( $d, desktopIds.get( id )!, desktop ) || ! places( $m, mobileIds.get( id )!, mobile ) );
		// Heaviest run both captures order alike; everything else moved.
		const best: { weight: number; ids: string[] }[] = [];
		for ( const [ position, { id, index, weight } ] of flowing.entries() ) {
			const before = best.filter( ( _run, other ) => flowing[ other ]!.index < index ).reduce( ( left, right ) => right.weight > left.weight ? right : left, { weight: 0, ids: [] as string[] } );
			best[ position ] = { weight: before.weight + weight, ids: [ ...before.ids, id ] };
		}
		const kept = new Set( best.reduce( ( left, right ) => right.weight > left.weight ? right : left, { weight: 0, ids: [] as string[] } ).ids );
		moved.push( ...flowing.filter( ( { id } ) => ! kept.has( id ) ).map( ( { id } ) => id ) );
	}
	return moved;
}

/**
 * Prove positional correspondence before any projection changes the captures.
 * A shared identity anchors the proof, but does not prove its surroundings:
 * ancestors outside the walk must already agree, including class and style.
 * Inside the walk, only presentation may differ. A failed subtree comparison
 * contributes no pairs, so it cannot excuse a class-based placement difference.
 */
function devicePresentationPairs( { desktop, mobile, identityOf }: IdentityProjectionOptions['indexed'] ): ReadonlyMap< Element, Element > {
	const captureAttributes = new Set( [ NODE_ID_ATTRIBUTE, RECONCILE_NODE_ATTRIBUTE, 'data-blocks-engine-capture-fluid-segment' ] );
	const sameAttributes = ( d: Element, m: Element, project: boolean ) => {
		const names = new Set( [ ...Object.keys( d.attribs ), ...Object.keys( m.attribs ) ] );
		return [ ...names ].every( name => {
			const left = d.attribs[ name ], right = m.attribs[ name ];
			if ( left === right || captureAttributes.has( name ) ) return true;
			// The overlay changes values, not attribute presence. For classes it
			// writes tokens, so noncanonical strings cannot be restored exactly.
			if ( ! project || left === undefined || right === undefined ) return false;
			// Declaration-equivalent serializations are not replayed by the
			// device overlay, so cannot prove identical attribute selectors.
			if ( name === 'style' ) return ! sameInlineStyle( left, right );
			if ( name !== 'class' || d.attribs[ RUNTIME_STATE_CLASSES ] ) return false;
			const canonical = ( value: string ) => [ ...new Set( value.split( /\s+/ ).filter( Boolean ) ) ].join( ' ' ) === value;
			return canonical( left ) && canonical( right );
		} );
	};
	const samePosition = ( d: Element, m: Element ) => desktop.$( d ).index() === mobile.$( m ).index();
	const sameSurroundings = ( d: Element, m: Element ): boolean => {
		if ( ! samePosition( d, m ) ) return false;
		const left = d.parent, right = m.parent;
		if ( ! left || ! right || ! isElementNode( left ) || ! isElementNode( right ) || left.tagName !== right.tagName ) return false;
		// Root presentation is handled separately by device selection.
		return left.tagName === 'body' || ( identityOf( left ) === identityOf( right ) && sameAttributes( left, right, false ) && sameSurroundings( left, right ) );
	};
	const pairs = new Map< Element, Element >();
	for ( const [ id, d ] of desktop.ids ) {
		const m = mobile.ids.get( id );
		if ( ! m || pairs.has( m ) || ! sameSurroundings( d, m ) ) continue;
		const candidate = new Map< Element, Element >();
		let changedAnonymousAncestor = false;
		const compare = ( left: AnyNode, right: AnyNode, rendered = true ): boolean => {
			if ( isElementNode( left ) && isElementNode( right ) ) {
				const project = rendered && ! UNRENDERED_TAGS.has( left.tagName );
				if ( left.tagName !== right.tagName || identityOf( left ) !== identityOf( right ) || ! sameAttributes( left, right, project ) ) return false;
				if ( project ) {
					candidate.set( right, left );
					if ( ! identityOf( left ) && left.attribs.class !== right.attribs.class && left.children.some( isElementNode ) ) changedAnonymousAncestor = true;
				}
				return left.children.length === right.children.length && left.children.every( ( node, index ) => compare( node, right.children[ index ]!, project ) );
			}
			return ( left.type === 'text' || left.type === 'comment' ) && right.type === left.type && left.data === right.data;
		};
		if ( compare( d, m ) && changedAnonymousAncestor ) for ( const [ right, left ] of candidate ) pairs.set( right, left );
	}
	return pairs;
}

/** Build the mutually recursive presentation and child-placement walks for one merge. */
function identityProjection( options: IdentityProjectionOptions, presentationPairs: ReadonlyMap< Element, Element > ) {
	const { indexed, shared, deviceKey } = options;
	const { desktop: { $: $d, ids: desktopIds }, mobile: { $: $m, ids: mobileIds }, identityOf, identityChain } = indexed;
	// One element now serves both viewports, but each capture rendered it with
	// its own presentation: a builder rescales text for phones through inline
	// styles on id-less descendants, too. Walk each shared component's subtree
	// in parallel while the two captures agree on structure and project every
	// difference instead of keeping only the desktop's. Class tokens union
	// (each capture's class rules are already scoped to its side of the
	// switch), and an image's `sizes` answers per viewport.
	// A shared component the two captures hold under different id-less
	// containers (a form field a phone layout moves into its own row) is
	// re-parented, not restyled; one tree cannot render both placements. The
	// walk records the shared component it started from, and only that
	// component ships once per viewport.
	const divergedRoots = new Set< string >();
	const reparented = new Set< string >();
	const reordered = new Set< string >();
	if ( deviceKey ) {
		// A component library renames its generated classes in every release, and
		// one can land between two device captures. Inside a form both render, a
		// class only one capture uses therefore names no different container; the
		// pair walk carries each device's own classes.
		const classesIn = ( $: cheerio.CheerioAPI ) => new Set( $( '[class]' ).toArray().flatMap( node => node.attribs.class!.split( /\s+/ ) ) );
		const desktopClasses = classesIn( $d ), mobileClasses = classesIn( $m );
		const commonClasses = ( node: Element ) => ( node.attribs.class ?? '' ).split( /\s+/ ).filter( name => desktopClasses.has( name ) && mobileClasses.has( name ) ).join( ' ' );
		// A wrapper with an identity only one device renders (a desktop page
		// transition layer) stays in the tree and keeps rendering around the
		// shared components it wraps, so it is not a placement difference.
		const placement = ( $: cheerio.CheerioAPI, node: Element ) => {
			const steps: string[] = [];
			for ( let parent = node.parent; parent && isElementNode( parent ) && parent.tagName !== 'body'; parent = parent.parent ) {
				const parentId = identityOf( parent );
				if ( parentId && ! shared( parentId ) ) continue;
				steps.unshift( parentId ?? `${ parent.tagName }.${ $( parent ).parents( 'form' ).toArray().some( form => shared( identityOf( form ) ?? '' ) ) ? commonClasses( parent ) : parent.attribs.class ?? '' }` );
			}
			return steps.join( '/' );
		};
		for ( const [ id, node ] of desktopIds ) {
			const other = mobileIds.get( id );
			if ( ! other ) continue;
			// A reconciled field already matched every wrapper tag and sibling position.
			const field = node.tagName === 'label' ? node.attribs.for : id;
			if ( presentationPairs.get( other ) !== node && ! indexed.labelledInputs.has( field ) && placement( $d, node ) !== placement( $m, other ) ) divergedRoots.add( id );
			const parents = ( element: Element ) => identityChain( element ).filter( shared ).join( ' ' );
			if ( parents( node ) !== parents( other ) ) reparented.add( id );
		}
		for ( const id of reorderedSiblings( indexed, options.styles, shared ) ) {
			if ( divergedRoots.has( id ) ) continue;
			divergedRoots.add( id );
			reordered.add( id );
		}
	}
	const state: IdentityProjectionState = {
		divergedRoots, reparented, reordered, deviceInlineRestores: [], desktopRules: [], mobileRules: [], learnedPhoneRules: [],
		incompatibleEntrance: false, projectedElements: 0, anonymousMobileOnly: 0, hiddenDesktopOnly: 0, unpaired: [],
	};
	const projectPair = identityPairProjector( options, state, ( d, m, path ) => pairChildren( d, m, path ) );
	const pairChildren = identityChildWalker( options, state, projectPair, presentationPairs );
	return { pairChildren, projectPair, state };
}

/**
 * A plain image (no id, not already art-directed by a `<picture>`): two
 * captures that render it from different files are one image whose file
 * depends on the viewport, which `<picture>` expresses on its own.
 */
function isPlainImage( node: cheerio.Cheerio< Element > ): boolean {
	const element = node.get( 0 );
	return element?.tagName === 'img' && ! node.attr( 'id' ) && node.parent().get( 0 )?.tagName !== 'picture' &&
		Boolean( ( node.attr( 'srcset' ) ?? node.attr( 'src' ) ?? '' ).trim() );
}

/** Whether inline sizing, not the file's own pixels, gives an image its box. */
function hasInlineBox( node: cheerio.Cheerio< Element > ): boolean {
	const sized = new Set( inlineDeclarations( node.attr( 'style' ) ?? '' ).map( ( declaration ) => declaration.split( ':' )[ 0 ]!.trim().toLowerCase() ) );
	return sized.has( 'width' ) && sized.has( 'height' );
}

/**
 * The `srcset` that serves both devices' files of one image: each device
 * requested the same crop for its own pixel ratio. Undefined when the files are
 * not density renditions of each other, when either image already declares
 * candidates, or when its box depends on the file.
 */
function densitySrcset( d: cheerio.Cheerio< Element >, m: cheerio.Cheerio< Element > ): string | undefined {
	if ( d.attr( 'srcset' ) || m.attr( 'srcset' ) || ! hasInlineBox( d ) || ! hasInlineBox( m ) ) return undefined;
	const base = d.attr( 'src' )!.trim(), denser = m.attr( 'src' )!.trim();
	const density = renditionDensity( base, denser );
	return density ? `${ base } 1x, ${ denser } ${ density }x` : undefined;
}

function identityPairProjector( options: IdentityProjectionOptions, state: IdentityProjectionState, pairChildren: IdentityWalk ): IdentityWalk {
	const { indexed, switchWidth, deviceKey, defaultKey, learnedTransforms, aliases } = options;
	const { identityOf, isIdentityId, desktop: { $: $d } } = indexed;
	const { classAliases, desktopClassTokens, retainedClassTokens, desktopClassAliases, desktopStyledClasses } = aliases;
	const { divergedRoots, deviceInlineRestores, desktopRules, mobileRules, learnedPhoneRules } = state;
	// Device documents are chosen by request, not width, so no switch scopes their rules.
	const sizesButton = deviceClassSizesButton( options );
	const phoneLearned = deviceKey ? () => () => '' : phoneLearnedRules( options.styles.desktop, options.styles.mobile, switchWidth );
	// Hook names derive from where an element sits below its nearest shared
	// component, never from document order, so chrome repeated on every route
	// serializes identically and stays recognizable as shared downstream.
	return (
		d: cheerio.Cheerio< Element >,
		m: cheerio.Cheerio< Element >,
		path: string
	): void => {
		// A placeholder link is its control before the runtime filled it in, so
		// the linked rendering serves both widths: the placeholder's subtree is
		// an earlier state, not per-viewport presentation to project or hide.
		// A subtree holding identified components keeps the identity rules below.
		const placeholder = placeholderLinkSide( d.get( 0 )!, m.get( 0 )! );
		const holdsIdentity = ( node: cheerio.Cheerio< Element > ) => node.find( '*' ).toArray().some( child => identityOf( child ) );
		if ( placeholder && ! holdsIdentity( d ) && ! holdsIdentity( m ) ) {
			if ( placeholder === 'desktop' ) {
				// The adopted nodes are the phone capture's elements: their capture ids
				// take its namespace so they neither collide with nor borrow desktop
				// evidence (the desktop box observed the placeholder).
				d.get( 0 )!.attribs = { ...m.get( 0 )!.attribs };
				d.html( m.html() ?? '' );
				d.find( `[${ NODE_ID_ATTRIBUTE }]` ).addBack( `[${ NODE_ID_ATTRIBUTE }]` ).each( ( _index, node ) => {
					if ( ! isElementNode( node ) ) return;
					const id = node.attribs[ NODE_ID_ATTRIBUTE ];
					if ( ! id.startsWith( 'mobile:' ) ) node.attribs[ NODE_ID_ATTRIBUTE ] = `mobile:${ id }`;
				} );
			}
			return;
		}
		if ( deviceKey && sizesButton( d, m ) ) {
			divergedRoots.add( path.split( '/' )[ 0 ] as string );
			return;
		}
		if ( deviceKey ) shareHiddenVideoStill( d, m, deviceInlineRestores );
		if ( deviceKey && ! projectDeviceAttributes( d, m, path, deviceKey, defaultKey, divergedRoots, deviceInlineRestores ) ) return;
		const deviceSegment = deviceKey ? m.attr( 'data-blocks-engine-capture-fluid-segment' ) : undefined;
		if ( deviceSegment ) d.attr( RECONCILE_SEGMENT_ATTRIBUTE, deviceSegment );
		let artDirected = false;
		if ( referenceOf( d.get( 0 )! ) !== referenceOf( m.get( 0 )! ) ) {
			// An image each viewport renders from its own file (a builder that
			// rasterizes or crops it per viewport) is one image, not a
			// re-parented component: the phone file becomes a width-scoped
			// `<picture>` source and the pair projects like any other. Splitting
			// its component instead would ship every word of it twice.
			if ( ! deviceKey && isPlainImage( d ) && isPlainImage( m ) ) {
				const source = $d( '<source>' ).attr( 'media', `(max-width:${ switchWidth }px)` )
					.attr( 'srcset', ( m.attr( 'srcset' ) ?? '' ).trim() || ( m.attr( 'src' ) ?? '' ).trim() );
				const sizes = m.attr( 'sizes' );
				if ( sizes && m.attr( 'srcset' ) ) source.attr( 'sizes', sizes );
				d.wrap( '<picture></picture>' ).before( source );
				artDirected = true;
			} else if ( deviceKey && isPlainImage( d ) && isPlainImage( m ) && densitySrcset( d, m ) ) {
				// Two devices of different pixel density rendered one image in one
				// box: `srcset` lets each pick its file. Splitting the component
				// would ship its fields and text once per device.
				d.attr( 'srcset', densitySrcset( d, m )! );
				artDirected = true;
			} else {
				divergedRoots.add( path.split( '/' )[ 0 ] as string );
				return;
			}
		}
		if ( deviceKey && ( d.attr( VIEWPORT_ENTRANCE_ATTRIBUTE ) !== undefined || m.attr( VIEWPORT_ENTRANCE_ATTRIBUTE ) !== undefined ) ) {
			const scope = defaultKey ? { left: [ defaultKey ], right: [ deviceKey ], all: [ defaultKey, deviceKey ] } : undefined;
			const own = d.attr( VIEWPORT_ENTRANCE_ATTRIBUTE ), other = m.attr( VIEWPORT_ENTRANCE_ATTRIBUTE );
			const entrance = mergeViewportEntranceStates( own, other, scope );
			if ( entrance === undefined && usableViewportEntrance( own ) && usableViewportEntrance( other ) ) {
				// One element replays one entrance. A component the devices animate
				// differently ships once per device, not the whole page.
				divergedRoots.add( path.split( '/' )[ 0 ] as string );
				return;
			}
			if ( entrance === undefined ) state.incompatibleEntrance = true;
			else d.attr( VIEWPORT_ENTRANCE_ATTRIBUTE, entrance );
		}
		let projected = false;
		// A text run merged across per-viewport line breaks holds only text and
		// breaks, which the walk below must not pair again.
		let mergedBreaks = false;
		if ( ! deviceKey ) {
			reconcileTruncatedText( d.get( 0 )!, m.get( 0 )! );
			mergedBreaks = mergeViewportLineBreaks( d.get( 0 )!, m.get( 0 )! );
			if ( mergedBreaks ) {
				state.hiddenDesktopOnly += d.find( `br.${ RESPONSIVE_DESKTOP_ONLY_CLASS }` ).length;
				state.anonymousMobileOnly += d.find( `br.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length;
			}
			adoptAuthoredInlineStyle( d, m );
		}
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
			if ( id && isIdentityId( id ) ) selector = `#${ id }`;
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
		const mobileClasses = ( m.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
		const missing = mobileClasses.filter( ( token ) => ! desktopClasses.includes( token ) );
		if ( missing.length > 0 ) {
			// Mobile-only class names must not meet desktop rules in the merged DOM.
			// A token the desktop tree also uses elsewhere (a content-hashed
			// style class two components share) keeps its desktop occurrences.
			const aliases = missing.map( ( token ) => {
				if ( desktopClassTokens.has( token ) ) retainedClassTokens.add( token );
				const alias = classAliases.get( token ) ?? `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }class-${ createHash( 'sha256' ).update( token ).digest( 'hex' ).slice( 0, 12 ) }`;
				classAliases.set( token, alias );
				return alias;
			} );
			d.attr( 'class', [ ...( d.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean ), ...aliases ].join( ' ' ) );
			projected = true;
		}
		// A styled token only the desktop rendering carries must not meet the
		// phone side: a content-hashed rule the two captures share would size
		// the phone rendering like the desktop one. Width-sweep aliases already
		// have their own presence ranges; renaming them loses learned states.
		const desktopOnly = deviceKey ? [] : desktopClasses.filter( token =>
			! mobileClasses.includes( token ) && desktopStyledClasses.has( token ) &&
			! token.startsWith( RESPONSIVE_PROJECTION_CLASS_PREFIX ) && ! token.startsWith( VIEWPORT_CLASS_PREFIX ) );
		if ( desktopOnly.length > 0 ) {
			const renamed = new Map( desktopOnly.map( token => {
				const alias = desktopClassAliases.get( token ) ?? `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }desktop-class-${ createHash( 'sha256' ).update( token ).digest( 'hex' ).slice( 0, 12 ) }`;
				desktopClassAliases.set( token, alias );
				return [ token, alias ];
			} ) );
			d.attr( 'class', ( d.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean ).map( token => renamed.get( token ) ?? token ).join( ' ' ) );
			projected = true;
		}
		const desktopSizes = d.attr( 'sizes' );
		const mobileSizes = m.attr( 'sizes' );
		if ( desktopSizes && mobileSizes && desktopSizes !== mobileSizes ) {
			d.attr( 'sizes', `(max-width:${ switchWidth }px) ${ mobileSizes }, ${ desktopSizes }` );
			projected = true;
		}
		if ( projected || mergedBreaks || artDirected ) state.projectedElements++;
		if ( ! mergedBreaks ) pairChildren( d, m, path );
	};
}

function identityChildWalker( options: IdentityProjectionOptions, state: IdentityProjectionState, projectPair: IdentityWalk, presentationPairs: ReadonlyMap< Element, Element > ): IdentityWalk {
	const { indexed, shared, deviceKey } = options;
	const { desktop: { $: $d }, mobile: { $: $m }, identityOf } = indexed;
	const { divergedRoots, reparented } = state;
	const sharedIdsIn = ( $: cheerio.CheerioAPI, node: Element ): string =>
		$( node )
			.find( '*' )
			.toArray()
			.map( ( child ) => identityOf( child ) ?? '' )
			.filter( ( id ) => shared( id ) && ! reparented.has( id ) )
			.sort()
			.join( ' ' );
	// A wrapper only one viewport renders loses its box on the other side.
	const dropGroupBoxesAcrossSwitch = () => {
		const contents = ( name: string ) => `.${ name }{display:contents!important}`;
		if ( state.desktopRules.includes( contents( RESPONSIVE_MOBILE_GROUP_CLASS ) ) ) return;
		state.desktopRules.push( contents( RESPONSIVE_MOBILE_GROUP_CLASS ) );
		state.mobileRules.push( contents( RESPONSIVE_DESKTOP_GROUP_CLASS ) );
	};
	// An id-less wrapper only one viewport renders around siblings both render
	// (a popover anchor around a trigger the phone layout renders bare) is
	// layout, not a different element. Pairing nothing there would ship the
	// siblings twice: inside the wrapper on one side, bare on the other. A bare
	// copy of the wrapper takes them on the other side, so the walk pairs
	// through it and the copy loses its box on that side of the switch. Device
	// documents carry back per-device evidence only, so there just a wrapper the
	// default renders pairs this way, boxless on the device through its style.
	const wrapThroughDeviceWrapper = ( desktopChildren: Element[], mobileChildren: Element[] ): [ Element, Element ] | undefined => {
		const key = ( node: Element ) => `${ node.tagName } ${ node.attribs.class ?? '' }`;
		const sides = [
			{ own: desktopChildren, other: mobileChildren, $own: $d, $other: $m, phone: false },
			{ own: mobileChildren, other: desktopChildren, $own: $m, $other: $d, phone: true },
		];
		for ( const { own, other, $own, $other, phone } of deviceKey ? sides.slice( 0, 1 ) : sides ) {
			const ownKeys = new Set( own.map( key ) ), otherKeys = new Set( other.map( key ) );
			for ( const [ index, wrapper ] of own.entries() ) {
				if ( identityOf( wrapper ) || otherKeys.has( key( wrapper ) ) ) continue;
				// Equal sibling counts already pair this position by tag.
				if ( own.length === other.length && other[ index ]?.tagName === wrapper.tagName ) continue;
				const inner = $own( wrapper ).children().toArray().map( key );
				const matched = other.filter( node => ! identityOf( node ) && ! ownKeys.has( key( node ) ) && inner.includes( key( node ) ) );
				const start = other.indexOf( matched[ 0 ] as Element );
				const order = matched.map( node => inner.indexOf( key( node ) ) );
				if (
					matched.length === 0 ||
					matched.some( ( node, offset ) => other[ start + offset ] !== node || ( offset > 0 && order[ offset ]! <= order[ offset - 1 ]! ) )
				) continue;
				const attributes = Object.fromEntries( Object.entries( wrapper.attribs ).filter( ( [ name ] ) => name !== 'class' && name !== 'style' ) );
				const copy = $other( `<${ wrapper.tagName }>` ) as cheerio.Cheerio< Element >;
				if ( phone ) {
					// Captured interactions address desktop nodes by position;
					// moved nodes keep their capture address, and the phone
					// wrapper takes the phone capture's node-id namespace.
					const body = $d( 'body' ).get( 0 )!;
					for ( const node of [ ...matched, ...matched.flatMap( root => $d( root ).find( '*' ).toArray() ) ] ) {
						if ( ! node.attribs.id ) node.attribs[ 'data-blocks-engine-capture-source-selector' ] = positionalSelectorPath( node, { stop: body, prefix: 'body > ', index: 'if-repeated' } );
					}
					copy.attr( attributes ).addClass( RESPONSIVE_MOBILE_GROUP_CLASS );
					if ( attributes[ NODE_ID_ATTRIBUTE ] ) copy.attr( NODE_ID_ATTRIBUTE, `mobile:${ attributes[ NODE_ID_ATTRIBUTE ] }` );
				} else if ( deviceKey ) copy.attr( { ...wrapper.attribs, style: withoutBox( wrapper.attribs.style ) } );
				else $own( wrapper ).addClass( RESPONSIVE_DESKTOP_GROUP_CLASS );
				$other( matched[ 0 ] as Element ).before( copy );
				copy.append( matched );
				if ( ! deviceKey ) dropGroupBoxesAcrossSwitch();
				return phone ? [ copy.get( 0 )!, wrapper ] : [ wrapper, copy.get( 0 )! ];
			}
		}
		return undefined;
	};
	// Identical id-less row wrappers that group the same cells differently per
	// viewport (two fields per desktop row, one per phone row) are layout, not
	// re-parenting. Where the declared styles settle it, each coarse row holds
	// its cells directly and the finer side places them on its own row
	// breaks. Otherwise the finer rows nest inside the coarser ones and each
	// side's extra wrappers lose their box at the other side of the switch.
	// Either way the cells, and the controls inside them, ship once. Device
	// documents have no width switch: each extra wrapper keeps its box only on
	// the device that rendered it, through the device-inline evidence the
	// selection runtime applies, and loses it (display:contents) elsewhere.
	const withoutBox = ( style: string | undefined ) => `${ ( style ?? '' ).trim().replace( /;+$/, '' ) }${ style?.trim() ? ';' : '' }display:contents`;
	const boxOnly = < T extends AnyNode >( node: cheerio.Cheerio< T >, phone: boolean, className: string ) => {
		if ( ! deviceKey ) return node.addClass( className );
		const style = node.attr( 'style' );
		if ( phone ) node.attr( 'style', withoutBox( style ) );
		return node.attr( 'data-blocks-engine-capture-device-inline', JSON.stringify( { [ deviceKey ]: phone ? style ?? '' : withoutBox( style ) } ) );
	};
	const sheets = { desktop: undefined as Root[] | undefined, mobile: undefined as Root[] | undefined };
	const sheetsOf = ( side: 'desktop' | 'mobile' ): Root[] => sheets[ side ] ??= styleBlocks( options.styles[ side ] ).flatMap( block => {
		try {
			return [ parseCss( block ) ];
		} catch {
			return [];
		}
	} );
	// Fewer wrappers than nesting: one row per coarse row holds every cell, and
	// the finer side places the cells where its own rows put them.
	const flattenRows = ( desktopRows: Element[], mobileRows: Element[], desktopGroups: Element[][], mobileGroups: Element[][], coarseEnds: number[], fineEnds: number[], mobileFiner: boolean ): Array< () => void > | undefined => {
		// Every device pairs with the unmodified default document and carries
		// back only per-device evidence, so the default's own rows cannot merge.
		if ( deviceKey && ! mobileFiner ) return undefined;
		const [ $f, fineRows, fineGroups ] = mobileFiner ? [ $m, mobileRows, mobileGroups ] : [ $d, desktopRows, desktopGroups ];
		const placement = flatRowPlacement( $f, sheetsOf( mobileFiner ? 'mobile' : 'desktop' ), fineRows, fineGroups, coarseEnds );
		if ( ! placement ) return undefined;
		const restores: Array< () => void > = [];
		for ( const [ cell, style ] of placement.cellStyles ) {
			const original = cell.attribs.style;
			cell.attribs.style = style;
			// The phone capture stays as captured for anything shipped per viewport.
			if ( mobileFiner ) restores.push( () => { if ( original === undefined ) delete cell.attribs.style; else cell.attribs.style = original; } );
		}
		const body = $d( 'body' ).get( 0 )!;
		let start = 0;
		for ( const end of coarseEnds ) {
			const begin = start;
			const rows = mobileFiner ? [ desktopRows[ coarseEnds.indexOf( end ) ] as Element ] : desktopRows.filter( ( _row, index ) => {
				const count = desktopGroups.slice( 0, index + 1 ).flat().length;
				return count > start && count <= end;
			} );
			start = end;
			const [ kept, ...merged ] = rows as [ Element, ...Element[] ];
			// Captured interactions address desktop nodes by position.
			for ( const node of merged.flatMap( row => $d( row ).find( '*' ).toArray() ) ) {
				if ( ! node.attribs.id ) node.attribs[ 'data-blocks-engine-capture-source-selector' ] = positionalSelectorPath( node, { stop: body, prefix: 'body > ', index: 'if-repeated' } );
			}
			for ( const row of merged ) {
				$d( kept ).append( $d( row ).children() );
				$d( row ).remove();
			}
			if ( ! placement.autoRows || fineEnds.filter( fineEnd => fineEnd > begin && fineEnd <= end ).length < 2 ) continue;
			const row = $d( kept );
			if ( deviceKey ) row.attr( 'data-blocks-engine-capture-device-inline', JSON.stringify( { [ deviceKey ]: withDeclaration( row.attr( 'style' ) ?? '', 'grid-auto-rows', placement.autoRows ) } ) );
			else {
				const hook = `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }rows-${ createHash( 'sha256' ).update( placement.autoRows ).digest( 'hex' ).slice( 0, 12 ) }`;
				row.addClass( hook );
				const rule = importantRule( `.${ hook }`, `grid-auto-rows:${ placement.autoRows }` );
				const rules = mobileFiner ? state.mobileRules : state.desktopRules;
				if ( ! rules.includes( rule ) ) rules.push( rule );
			}
		}
		return restores;
	};
	const regroupRows = ( desktopRows: Element[], mobileRows: Element[], path: string ): boolean => {
		const rows = [ ...desktopRows, ...mobileRows ];
		const shell = ( row: Element ) => JSON.stringify( [ row.tagName, row.attribs.class ?? '', row.attribs.style ?? '' ] );
		if ( rows.length < 3 || rows.some( row => identityOf( row ) || shell( row ) !== shell( rows[ 0 ] as Element ) ) ) return false;
		const cellsOf = ( $: cheerio.CheerioAPI, list: Element[] ) => list.map( row => $( row ).children().toArray() );
		const desktopGroups = cellsOf( $d, desktopRows ), mobileGroups = cellsOf( $m, mobileRows );
		const desktopCells = desktopGroups.flat(), mobileCells = mobileGroups.flat();
		if ( desktopCells.length !== mobileCells.length || ! desktopCells.every( ( cell, index ) => {
			const other = mobileCells[ index ] as Element;
			return cell.tagName === other.tagName && ! UNRENDERED_TAGS.has( cell.tagName ) && ! identityOf( cell ) && ! identityOf( other ) &&
				! $d( cell ).find( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length && sharedIdsIn( $d, cell ) === sharedIdsIn( $m, other ) &&
				$d( cell ).find( '*' ).toArray().every( node => ! identityOf( node ) || shared( identityOf( node )! ) ) &&
				$m( other ).find( '*' ).toArray().every( node => ! identityOf( node ) || shared( identityOf( node )! ) );
		} ) ) return false;
		const ends = ( groups: Element[][] ) => groups.map( ( _group, index ) => groups.slice( 0, index + 1 ).flat().length );
		const desktopEnds = ends( desktopGroups ), mobileEnds = ends( mobileGroups );
		const mobileFiner = desktopEnds.every( end => mobileEnds.includes( end ) );
		if ( desktopEnds.length === mobileEnds.length || ! ( mobileFiner || mobileEnds.every( end => desktopEnds.includes( end ) ) ) ) return false;
		const [ coarseEnds, fineEnds ] = mobileFiner ? [ desktopEnds, mobileEnds ] : [ mobileEnds, desktopEnds ];
		const flattened = flattenRows( desktopRows, mobileRows, desktopGroups, mobileGroups, coarseEnds, fineEnds, mobileFiner );
		if ( flattened ) {
			desktopCells.forEach( ( cell, index ) => projectPair( $d( cell ), $m( mobileCells[ index ] as Element ), `${ path }/${ index }` ) );
			state.deviceInlineRestores.push( ...flattened );
			return true;
		}
		const outer = mobileFiner ? RESPONSIVE_DESKTOP_GROUP_CLASS : RESPONSIVE_MOBILE_GROUP_CLASS;
		const inner = mobileFiner ? RESPONSIVE_MOBILE_GROUP_CLASS : RESPONSIVE_DESKTOP_GROUP_CLASS;
		// The phone shell takes the phone capture's node-id namespace.
		const phoneShell = ( row: Element ) => {
			const copy = $d( `<${ row.tagName }>` ).attr( row.attribs );
			if ( row.attribs[ NODE_ID_ATTRIBUTE ] ) copy.attr( NODE_ID_ATTRIBUTE, `mobile:${ row.attribs[ NODE_ID_ATTRIBUTE ] }` );
			return copy;
		};
		// Captured interactions address desktop nodes by position; nesting moves
		// them, so each keeps its capture address like an inserted phone subtree.
		const body = $d( 'body' ).get( 0 )!;
		const moved = mobileFiner ? desktopCells : desktopRows;
		for ( const node of [ ...moved, ...moved.flatMap( root => $d( root ).find( '*' ).toArray() ) ] ) {
			if ( ! node.attribs.id ) node.attribs[ 'data-blocks-engine-capture-source-selector' ] = positionalSelectorPath( node, { stop: body, prefix: 'body > ', index: 'if-repeated' } );
		}
		let start = 0;
		coarseEnds.forEach( ( end, index ) => {
			const fine = fineEnds.filter( fineEnd => fineEnd > start && fineEnd <= end ).map( fineEnd => fineEnds.indexOf( fineEnd ) );
			start = end;
			if ( fine.length === 1 ) return;
			if ( mobileFiner ) {
				const row = boxOnly( $d( desktopRows[ index ] as Element ), false, outer );
				for ( const rowIndex of fine ) {
					const cells = mobileGroups[ rowIndex ]!.map( cell => desktopCells[ mobileCells.indexOf( cell ) ] as Element );
					row.append( boxOnly( phoneShell( mobileRows[ rowIndex ] as Element ), true, inner ).append( cells ) );
				}
			} else {
				const group = boxOnly( phoneShell( mobileRows[ index ] as Element ), true, outer );
				$d( desktopRows[ fine[ 0 ]! ] as Element ).before( group );
				for ( const rowIndex of fine ) group.append( boxOnly( $d( desktopRows[ rowIndex ] as Element ), false, inner ) );
			}
		} );
		if ( ! deviceKey ) dropGroupBoxesAcrossSwitch();
		desktopCells.forEach( ( cell, index ) => projectPair( $d( cell ), $m( mobileCells[ index ] as Element ), `${ path }/${ index }` ) );
		return true;
	};
	// An empty element is only the box its styles give it. When each capture
	// names it differently in an attribute its own stylesheet selects (a grid
	// spacer keyed by the row it holds open), one element cannot take both
	// boxes: the other device's rules would match nothing.
	const empty = ( node: Element ) => ! CONTENT_TAGS.has( node.tagName ) && childNodes( node ).every( child => child.type === 'text' && ! child.data.trim() );
	const selected = ( side: 'desktop' | 'mobile', name: string, value: string | undefined ) => Boolean( value ) &&
		[ value, `"${ value }"`, `'${ value }'` ].some( operand => styleBlocks( options.styles[ side ] ).some( css => css.includes( `[${ name }=${ operand }]` ) ) );
	const spacer = ( node: Element, side: 'desktop' | 'mobile' ): boolean => ! identityOf( node ) && ! UNRENDERED_TAGS.has( node.tagName ) && empty( node ) &&
		Object.entries( node.attribs ).some( ( [ name, value ] ) => ! [ 'class', 'style', NODE_ID_ATTRIBUTE ].includes( name ) && selected( side, name, value ) );
	const styledApart = ( desktopChild: Element, mobileChild: Element ): boolean => {
		if ( ! empty( desktopChild ) || ! empty( mobileChild ) ) return false;
		return Object.keys( mobileChild.attribs ).some( name => ! [ 'class', 'style', NODE_ID_ATTRIBUTE ].includes( name ) &&
			desktopChild.attribs[ name ] !== mobileChild.attribs[ name ] &&
			( selected( 'mobile', name, mobileChild.attribs[ name ] ) || selected( 'desktop', name, desktopChild.attribs[ name ] ) ) );
	};
	return (
		d: cheerio.Cheerio< Element >,
		m: cheerio.Cheerio< Element >,
		path: string
	): void => {
		if ( presentationPairs.get( m.get( 0 )! ) === d.get( 0 ) ) {
			// Identified children are projected by the outer identity walk.
			for ( const child of m.children().toArray() ) {
				const counterpart = presentationPairs.get( child );
				if ( counterpart && ! identityOf( child ) )
					projectPair( $d( counterpart ), $m( child ), `${ path }/${ $d( counterpart ).index() }` );
			}
			return;
		}
		// Descend through id-less children only while both captures agree on
		// their shape; id-bearing children are paired by identity on their own.
		// Components only one capture rendered are placed by identity, not by
		// position, so they sit outside the positional pairing.
		const paired = ( $: cheerio.CheerioAPI ) => ( child: Element ): boolean => {
			if ( UNRENDERED_TAGS.has( child.tagName ) ) return false;
			const childId = identityOf( child );
			return ! childId || ( shared( childId ) && ! reparented.has( childId ) );
		};
		// Mobile-only elements already placed in the desktop tree are islands, not counterparts.
		const children = () => [
			d.children().toArray().filter( paired( $d ) ).filter( child => ! $d( child ).hasClass( RESPONSIVE_MOBILE_ONLY_CLASS ) ),
			m.children().toArray().filter( paired( $m ) ),
		] as const;
		let [ desktopChildren, mobileChildren ] = children();
		if ( regroupRows( desktopChildren, mobileChildren, path ) ) return;
		const wrapped = new Set< Element >();
		for ( let pair = wrapThroughDeviceWrapper( desktopChildren, mobileChildren ); pair; pair = wrapThroughDeviceWrapper( desktopChildren, mobileChildren ) ) {
			pair.forEach( node => wrapped.add( node ) );
			[ desktopChildren, mobileChildren ] = children().map( list => list.filter( node => ! wrapped.has( node ) ) ) as [ Element[], Element[] ];
			const [ desktopWrapper, mobileWrapper ] = pair;
			projectPair( $d( desktopWrapper ), $m( mobileWrapper ), `${ path }/${ $d( desktopWrapper ).index() }` );
		}
		// A child that contains an identified component pairs with the child
		// holding the same component (a form grid whose phone layout drops
		// cells); otherwise align in document order: each mobile child pairs
		// with the next desktop child of the same tag and class list, so a
		// sibling only one capture rendered (a lightbox trigger, a hover layer)
		// does not stop the walk for the siblings both rendered.
		const anchorOf = ( $: cheerio.CheerioAPI, child: Element ): string | undefined =>
			$( child )
				.find( '*' )
				.toArray()
				.map( ( node ) => identityOf( node ) ?? '' )
				.find( ( id ) => shared( id ) );
		const desktopAnchors = desktopChildren.map( ( child ) => anchorOf( $d, child as Element ) );
		let cursor = 0;
		const pairedDesktop = new Map< Element, Element >();
		const settled = new Set< Element >();
		// An anchor-free child pairs only between the desktop positions of its
		// anchored neighbours: a wrapper the phone layout moved ahead of the
		// content (a sticky background) is a device-only island on each side,
		// not a pairing that renders it at the desktop position.
		const anchoredAt = mobileChildren.map( ( child ) => {
			const anchor = anchorOf( $m, child );
			const index = anchor ? desktopAnchors.indexOf( anchor ) : -1;
			return index >= 0 && ( desktopChildren[ index ] as Element ).tagName === child.tagName ? index : -1;
		} );
		const positional = deviceKey
			? positionalCounterparts( desktopChildren, mobileChildren, ( child, phone ) => anchorOf( phone ? $m : $d, child ) !== undefined )
			: undefined;
		for ( const [ position, mobileChild ] of mobileChildren.entries() ) {
			const mobileAnchor = anchorOf( $m, mobileChild );
			const bound = anchoredAt.slice( position + 1 ).find( ( index ) => index >= cursor ) ?? desktopChildren.length;
			if ( deviceKey && mobileAnchor && divergedRoots.has( mobileAnchor ) ) { settled.add( mobileChild ); continue; }
			const mobileClass = $m( mobileChild ).attr( 'class' ) ?? '';
			let match = mobileAnchor ? desktopAnchors.indexOf( mobileAnchor ) : -1;
			if ( match >= 0 && ( desktopChildren[ match ] as Element ).tagName !== mobileChild.tagName ) match = -1;
			for ( let index = cursor; match < 0 && index < ( mobileAnchor ? desktopChildren.length : bound ); index++ ) {
				const candidate = desktopChildren[ index ] as Element;
				if ( desktopAnchors[ index ] && mobileAnchor !== desktopAnchors[ index ] ) continue;
				if ( candidate.tagName !== mobileChild.tagName ) continue;
				if ( ( $d( candidate ).attr( 'class' ) ?? '' ) !== mobileClass && ( positional ? positional.get( mobileChild ) !== candidate : desktopChildren.length !== mobileChildren.length ) )
					continue;
				match = index;
			}
			if ( match < 0 ) continue;
			cursor = match + 1;
			const desktopChild = desktopChildren[ match ] as Element;
			pairedDesktop.set( mobileChild, desktopChild );
			if ( sharedIdsIn( $d, desktopChild ) !== sharedIdsIn( $m, mobileChild ) ) {
				if ( deviceKey && ( divergedRoots.has( desktopAnchors[ match ] ?? '' ) || divergedRoots.has( mobileAnchor ?? '' ) ) ) continue;
				// Below <body> the identity chains already proved each shared
				// component's ancestry; there is no component to split.
				if ( path !== BODY_PATH && ! path.startsWith( `${ BODY_PATH }/` ) ) divergedRoots.add( path.split( '/' )[ 0 ] as string );
				continue;
			}
			if ( identityOf( desktopChild ) ) continue;
			if ( deviceKey && styledApart( desktopChild, mobileChild ) ) {
				$d( desktopChild ).addClass( RESPONSIVE_DESKTOP_ONLY_CLASS )
					.after( $m.html( $m( mobileChild ).clone().addClass( RESPONSIVE_MOBILE_ONLY_CLASS ) ) ?? '' );
				state.hiddenDesktopOnly++;
				state.anonymousMobileOnly++;
				continue;
			}
			projectPair( $d( desktopChild ), $m( mobileChild ), `${ path }/${ match }` );
		}
		// What stays unpaired here ships as the default renders it. A sibling
		// that only moved loses nothing, nor does a bare wrapper around
		// identified components, which pair by themselves.
		if ( deviceKey ) {
			const rendering = ( node: Element ): string => identityOf( node ) ?? `[${ JSON.stringify( [ node.tagName, node.attribs.class ?? '', node.attribs.style ?? '', referenceOf( node ) ] ) }${
				childNodes( node ).map( child => child.type === 'text' ? JSON.stringify( child.data.trim() ) : isElementNode( child ) && ! UNRENDERED_TAGS.has( child.tagName ) ? rendering( child ) : '' ).join( '' ) }]`;
			const carries = ( node: Element ): boolean => ! identityOf( node ) && ! UNRENDERED_TAGS.has( node.tagName ) && ( ! [ 'div', 'span' ].includes( node.tagName ) || Boolean( node.attribs.class || node.attribs.style ) ||
				childNodes( node ).some( child => child.type === 'text' ? child.data.trim() !== '' : isElementNode( child ) && carries( child ) ) );
			const matched = new Set( pairedDesktop.values() );
			// A spacer only one device renders is a box of its own there: the
			// default's stays off this device, and the device's joins the tree.
			for ( const child of desktopChildren ) if ( ! matched.has( child ) && spacer( child, 'desktop' ) ) {
				$d( child ).addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
				matched.add( child );
				state.hiddenDesktopOnly++;
			}
			for ( const child of mobileChildren ) if ( ! pairedDesktop.has( child ) && ! settled.has( child ) && spacer( child, 'mobile' ) ) {
				settled.add( child );
				const island = $m.html( $m( child ).clone().addClass( RESPONSIVE_MOBILE_ONLY_CLASS ) ) ?? '';
				const next = mobileChildren.slice( mobileChildren.indexOf( child ) + 1 ).map( sibling => pairedDesktop.get( sibling ) ).find( Boolean );
				if ( next ) $d( next ).before( island );
				else d.append( island );
				state.anonymousMobileOnly++;
			}
			const unpaired = mobileChildren.filter( child => ! pairedDesktop.has( child ) && ! settled.has( child ) && carries( child ) && ! $m( child ).hasClass( RESPONSIVE_MOBILE_ONLY_CLASS ) );
			const left = unpaired.length ? desktopChildren.filter( child => ! matched.has( child ) ) : [];
			const moved = new Set( left.map( rendering ) );
			const lost = unpaired.filter( child => ! moved.has( rendering( child ) ) );
			// The device renders its own element in place of one default element
			// (a gallery laid out by another component): each device keeps its own.
			// Identified components inside either would need ids of their own.
			const plain = ( child: Element, $: cheerio.CheerioAPI ) => ! [ child, ...$( child ).find( '*' ).toArray() ].some( node => identityOf( node ) );
			const [ own ] = lost, [ replaced ] = left;
			const place = lost.length === 1 && unpaired.length === 1 && left.length === 1 && plain( own!, $m ) && plain( replaced!, $d ) ? () => {
				$d( replaced! ).addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
				const island = $m.html( $m( own! ).clone().addClass( RESPONSIVE_MOBILE_ONLY_CLASS ) ) ?? '';
				const next = mobileChildren.slice( mobileChildren.indexOf( own! ) + 1 ).map( sibling => pairedDesktop.get( sibling ) ).find( Boolean );
				if ( next ) $d( next ).before( island );
				else d.append( island );
				state.hiddenDesktopOnly++;
				state.anonymousMobileOnly++;
			} : undefined;
			for ( const child of lost ) state.unpaired.push( {
				ids: [ path.split( '/' )[ 0 ] as string, ...$m( child ).find( '*' ).toArray().flatMap( node => identityOf( node ) ?? [] ) ], place,
			} );
		}
		// An id-less sibling only one capture rendered (a phone menu toggle in
		// place of the desktop link row) belongs to that side alone: it holds no
		// identified component, so it travels as a device-only island instead
		// of disappearing on one side and leaking onto the other.
		const anonymous = ( $: cheerio.CheerioAPI, child: Element ): boolean =>
			! identityOf( child ) && ! $( child ).find( '*' ).toArray().some( node => identityOf( node ) );
		// Desktop-only components inside are hidden on the phone side anyway.
		const matchedDesktop = new Set( pairedDesktop.values() );
		if ( ! deviceKey ) for ( const child of desktopChildren ) {
			if ( matchedDesktop.has( child ) || identityOf( child ) || sharedIdsIn( $d, child ) !== '' ) continue;
			$d( child ).addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
			state.hiddenDesktopOnly++;
		}
		if ( ! deviceKey ) mobileChildren.forEach( ( mobileChild, index ) => {
			if ( pairedDesktop.has( mobileChild ) || settled.has( mobileChild ) || ! anonymous( $m, mobileChild ) ) return;
			const island = $m( mobileChild ).clone().addClass( RESPONSIVE_MOBILE_ONLY_CLASS );
			const next = mobileChildren.slice( index + 1 ).map( sibling => pairedDesktop.get( sibling ) ).find( Boolean );
			if ( next ) $d( next ).before( $m.html( island ) ?? '' );
			else d.append( $m.html( island ) ?? '' );
			state.anonymousMobileOnly++;
		} );
	};
}

/**
 * Device siblings that differ in class but are one element by position. Every
 * device document pairs with the default without a width switch, so a wrong
 * pairing would put one element's classes on another or ship its component
 * twice. Position decides only when both captures render the same sequence of
 * tags, no class list moved between the differing positions, and the two
 * elements share a class token or the same element outline. Children placed as
 * device-only islands, and the default children they replace, hold no position.
 */
function positionalCounterparts( desktopChildren: readonly Element[], mobileChildren: readonly Element[], anchored: ( child: Element, phone: boolean ) => boolean ): Map< Element, Element > {
	const counterparts = new Map< Element, Element >();
	const tokens = ( node: Element ) => ( node.attribs.class ?? '' ).split( /\s+/ ).filter( Boolean );
	const key = ( node: Element ) => `${ node.tagName } ${ node.attribs.class ?? '' }`;
	const desktop = desktopChildren.filter( child => ! tokens( child ).includes( RESPONSIVE_DESKTOP_ONLY_CLASS ) );
	const mobile = mobileChildren.filter( child => ! tokens( child ).includes( RESPONSIVE_MOBILE_ONLY_CLASS ) );
	if ( desktop.length !== mobile.length || desktop.some( ( child, index ) => child.tagName !== mobile[ index ]!.tagName ) ) return counterparts;
	const differing = desktop.map( ( child, index ) => [ child, mobile[ index ]! ] as const ).filter( ( [ d, m ] ) => key( d ) !== key( m ) );
	const desktopKeys = new Set( differing.map( ( [ d ] ) => key( d ) ) ), mobileKeys = new Set( differing.map( ( [ , m ] ) => key( m ) ) );
	const outline = ( node: Element ): string => `${ node.tagName }(${ childNodes( node ).filter( isElementNode ).filter( child => ! UNRENDERED_TAGS.has( child.tagName ) ).map( outline ).join() })`;
	for ( const [ d, m ] of differing ) {
		if ( mobileKeys.has( key( d ) ) || desktopKeys.has( key( m ) ) || anchored( d, false ) || anchored( m, true ) ) continue;
		if ( tokens( d ).some( token => tokens( m ).includes( token ) ) || outline( d ) === outline( m ) ) counterparts.set( m, d );
	}
	return counterparts;
}

interface EquivalentInlineProjection {
	/** The projected desktop body: hook classes added, moved inline styles removed. */
	body: string;
	/** Width-scoped rules carrying each viewport's inline presentation. */
	css: string;
	projectedElements: number;
}

/**
 * Nodes the body signature never sees cannot have moved the alignment between
 * two structurally equivalent captures: embed hosts and media a runtime may
 * render differently per viewport, inert script and style, runtime-id
 * elements, comments, and attribute-less empty mount divs/spans (which the
 * signature strips after dropping non-structural attributes).
 */
const SIGNATURE_TRANSPARENT_TAGS = new Set( [
	'script',
	'style',
	'noscript',
	'iframe',
	'svg',
	'map',
	'area',
	'picture',
	'source',
	'img',
	'canvas',
	'slot',
] );

/**
 * Projects per-element inline presentation differences between two
 * structurally equivalent responsive captures into width-scoped rules, the
 * same projection an identity-subset collapse applies to shared components.
 * The signature that decided the collapse compares structure, never style
 * attributes, so equivalent trees can still carry per-viewport inline
 * geometry — keeping only the desktop body would silently freeze mobile at
 * the desktop value. Both trees are walked in parallel positionally, ignoring
 * exactly the nodes the signature ignores; a `#id` selector stands when both
 * captures share one stable id unique in the document, otherwise a
 * deterministic hook class names the element. Any structural disagreement —
 * the alignment guarantee the signature provides, re-checked while walking —
 * returns undefined so the caller keeps the unprojected desktop body. Like
 * `projectPair`, identical inline styles project nothing, a desktop inline
 * style stays inline when mobile restates every property it sets, and a
 * desktop property mobile never states moves both sides into width-scoped
 * rules rather than leaking onto phones.
 */
function equivalentInlineProjection(
	desktopHtml: string,
	mobileHtml: string,
	switchWidth: number = DEFAULT_SWITCH_WIDTH
): EquivalentInlineProjection | undefined {
	const desktopBody = responsiveBodyContent( desktopHtml );
	const learnedTransforms = learnedTransformSelectors( desktopHtml );
	const phoneLearned = phoneLearnedRules( desktopHtml, mobileHtml, switchWidth );
	const mobileBody = responsiveBodyContent( mobileHtml );
	if ( desktopBody === undefined || mobileBody === undefined ) return undefined;
	const $d = cheerio.load( `<body>${ desktopBody }</body>` );
	const $m = cheerio.load( `<body>${ mobileBody }</body>` );
	const transparent = ( $: cheerio.CheerioAPI, node: AnyNode ): boolean => {
		if ( ! isElementNode( node ) ) return true;
		if ( $( node ).is( RUNTIME_OWNER_SELECTOR ) ) return false;
		if ( SIGNATURE_TRANSPARENT_TAGS.has( node.tagName ) ) return true;
		const id = $( node ).attr( 'id' );
		if ( id && isYuiRuntimeId( id ) ) return true;
		if ( node.tagName !== 'div' && node.tagName !== 'span' ) return false;
		for ( const attribute of Object.keys( node.attribs ?? {} ) ) {
			if ( attribute === 'id' || attribute === 'name' ) {
				const value = $( node ).attr( attribute ) ?? '';
				// An unstable value is dropped from the signature, so it cannot
				// make the element structural; a stable one does.
				if ( value && ! isUnstableResponsiveId( value ) ) return false;
				continue;
			}
			if ( STRUCTURAL_SIGNATURE_ATTRIBUTES.has( attribute ) ) return false;
		}
		// An attribute-less mount disappears from the signature once everything
		// it wraps is transparent too — including their text, which leaves with
		// the removed subtrees — and the mount itself carries only whitespace.
		return childNodes( node ).every(
			( child ) =>
				transparent( $, child ) && ( child.type !== 'text' || ( child.data ?? '' ).trim() === '' )
		);
	};
	// An id the desktop body repeats would pair `#id` with the first match
	// instead of this element, so only a unique stable id may stand in a rule.
	const idCounts = new Map< string, number >();
	for ( const node of $d( '[id]' ).toArray() ) {
		if ( ! isElementNode( node ) ) continue;
		const id = $d( node ).attr( 'id' ) ?? '';
		if ( ! isStableIdentityId( id ) ) continue;
		idCounts.set( id, ( idCounts.get( id ) ?? 0 ) + 1 );
	}
	const desktopRules: string[] = [];
	const mobileRules: string[] = [];
	const learnedPhoneRules: string[] = [];
	let projectedElements = 0;
	let aligned = true;
	const visibleChildren = ( $: cheerio.CheerioAPI, element: Element ): Element[] =>
		childNodes( element ).filter(
			( child ): child is Element => isElementNode( child ) && ! transparent( $, child )
		);
	// A learned scale is calibrated to the desktop sizes of everything inside it.
	const learnedScales = learnedTransformSelectors( desktopHtml, /\bscale/i );
	const scaled = ( element: Element ): boolean =>
		$d( element ).parents().addBack().toArray().some( node => hasLearnedTransform( learnedScales, $d( node ).attr( 'data-blocks-engine-capture-fluid-segment' ) ) );
	/** Boxes the signature drops because a picture is all they hold. */
	const pictureChildren = ( $: cheerio.CheerioAPI, element: Element ): Element[] =>
		childNodes( element ).filter(
			( child ): child is Element => isElementNode( child ) && ( child.tagName === 'div' || child.tagName === 'span' ) &&
				transparent( $, child ) && $( child ).find( 'img' ).length > 0
		);
	const project = (
		d: cheerio.Cheerio< Element >,
		m: cheerio.Cheerio< Element >,
		path: string
	): void => {
		let projected = false;
		reconcileTruncatedText( d.get( 0 )!, m.get( 0 )! );
		adoptAuthoredInlineStyle( d, m );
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
		if ( projected ) projectedElements++;
		// Keep the desktop rendering once as an inert visual reference. The
		// embed's private controls are not responsive layout counterparts.
		if ( d.is( RUNTIME_OWNER_SELECTOR ) && m.is( RUNTIME_OWNER_SELECTOR ) ) return;
		const desktopChildren = visibleChildren( $d, d.get( 0 ) as Element );
		const mobileChildren = visibleChildren( $m, m.get( 0 ) as Element );
		if ( desktopChildren.length !== mobileChildren.length ) {
			aligned = false;
			return;
		}
		for ( let index = 0; index < desktopChildren.length; index++ ) {
			const desktopChild = desktopChildren[ index ];
			const mobileChild = mobileChildren[ index ];
			if ( desktopChild.tagName !== mobileChild.tagName ) {
				aligned = false;
				return;
			}
			const childPath = `${ path }/${ index }`;
			project( $d( desktopChild ), $m( mobileChild ), childPath );
			if ( ! aligned ) return;
		}
		// The signature says nothing about pictures, so they never decide the
		// alignment, but the box a runtime sizes around one still differs by
		// viewport. Pair those boxes only where both captures mounted the same
		// ones: with nothing visible inside, the walk below cannot misalign.
		// Phone sizes under a learned scale would be scaled twice.
		const desktopPictures = pictureChildren( $d, d.get( 0 ) as Element );
		const mobilePictures = pictureChildren( $m, m.get( 0 ) as Element );
		if ( desktopPictures.length !== mobilePictures.length ||
			desktopPictures.some( ( child, index ) => child.tagName !== mobilePictures[ index ].tagName ) ) return;
		desktopPictures.forEach( ( child, index ) => {
			if ( ! scaled( child ) ) project( $d( child ), $m( mobilePictures[ index ] ), `${ path }/picture-${ index }` );
		} );
	};
	const desktopTop = visibleChildren( $d, $d( 'body' ).get( 0 ) as Element );
	const mobileTop = visibleChildren( $m, $m( 'body' ).get( 0 ) as Element );
	if ( desktopTop.length !== mobileTop.length ) return undefined;
	for ( let index = 0; index < desktopTop.length; index++ ) {
		if ( desktopTop[ index ].tagName !== mobileTop[ index ].tagName ) return undefined;
		project( $d( desktopTop[ index ] ), $m( mobileTop[ index ] ), `body/${ index }` );
		if ( ! aligned ) return undefined;
	}
	if ( projectedElements === 0 ) return undefined;
	const css =
		( desktopRules.length > 0
			? `@media(min-width:${ switchWidth + 1 }px){${ desktopRules.join( '' ) }}`
			: '' ) +
		( mobileRules.length > 0 ? `@media(max-width:${ switchWidth }px){${ mobileRules.join( '' ) }}` : '' ) +
		learnedPhoneRules.join( '' );
	return {
		body: $d( 'body' ).html() ?? desktopBody,
		css,
		projectedElements,
	};
}

/** Move only body compounds whose class tokens were relocated to document wrappers. */
export function projectResponsiveBodyClassCss( source: string, moved: ReadonlyMap<string, string>, preserveBody = false, documentClasses: readonly string[] = [ DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS ] ): string {
	if ( moved.size === 0 || ! /body/i.test( source ) ) return source;
	const css = parseCss( source );
	css.walkRules( rule => {
		const selectors = parseSelectorList( rule.selector );
		if ( ! selectors ) return;
		const originals = new Map<selectorParser.Selector, selectorParser.Selector>();
		selectors.walkTags( tag => {
			if ( tag.value.toLowerCase() !== 'body' ) return;
			const siblings = tag.parent?.nodes ?? [];
			const index = siblings.indexOf( tag );
			let start = index;
			let end = index + 1;
			while ( start > 0 && siblings[ start - 1 ].type !== 'combinator' ) start--;
			while ( end < siblings.length && siblings[ end ].type !== 'combinator' ) end++;
			const compound = siblings.slice( start, end );
			const wrapper = compound.flatMap( node => node.type === 'class' && moved.has( node.value ) ? [ moved.get( node.value )! ] : [] )[ 0 ];
			const negatesMovedClass = compound.some( node => {
				if ( node.type !== 'pseudo' || node.value !== ':not' ) return false;
				let found = false;
				node.walkClasses( token => { if ( moved.has( token.value ) ) found = true; } );
				return found;
			} );
			if ( ! wrapper && ! negatesMovedClass ) return;
			// Linked assets can also serve routes that did not move this class.
			let owner = tag.parent;
			while ( owner && owner.parent?.type !== 'root' ) owner = owner.parent;
			if ( preserveBody && owner && selectorParser.isSelector( owner ) && ! originals.has( owner ) ) {
				const original = owner.clone();
				// Negative body conditions still match the shared body on dual routes.
				// Retain the authored selector only outside assembled documents.
				if ( negatesMovedClass ) original.prepend( selectorParser.string( { value: `:where(html:not(:has(.${ DESKTOP_DOCUMENT_CLASS }))) ` } ) );
				originals.set( owner, original );
			}
			// A negative condition must test both documents, not the wrapper that
			// owns the excluded class. Keep the original compound's conditions.
			// With more than two documents a token can live on several wrappers;
			// the compound keeps the token, so any wrapper carrying it matches.
			const replacement = wrapper && documentClasses.length <= 2
				? selectorParser.className( { value: wrapper } )
				: selectorParser().astSync( `:is(${ documentClasses.map( name => `.${ name }` ).join( ',' ) })` ).first.first!;
			replacement.spaces = tag.spaces;
			tag.replaceWith( replacement );
		} );
		for ( const original of originals.values() ) selectors.append( original );
		rule.selector = selectors.toString();
	} );
	return css.toString();
}

/** Both wrappers retain the original classes; only their difference left body. */
export function responsiveMovedBodyClasses( desktopClasses: readonly string[], mobileClasses: readonly string[] ): Map<string, string> {
	const moved = new Map<string, string>();
	for ( const token of desktopClasses ) if ( ! mobileClasses.includes( token ) ) moved.set( token, DESKTOP_DOCUMENT_CLASS );
	for ( const token of mobileClasses ) if ( ! desktopClasses.includes( token ) ) moved.set( token, MOBILE_DOCUMENT_CLASS );
	return moved;
}

/** Keep device body gates width-local, including gates in linked stylesheets.
 * Desktop-only tokens are private on the merged body; phone-only tokens use
 * the reconciliation aliases. Mutable opened/closed tokens remain replayable.
 */
export function projectCollapsedBodyClassCss( css: string, moved: ReadonlyMap<string, string>, aliases: ReadonlyMap<string, string>, switchWidth: number ): string {
	if ( !moved.size ) return css;
	const root = parseCss( css );
	const rules: postcss.Rule[] = [];
	root.walkRules( rule => { rules.push( rule ); } );
	rules.forEach( rule => {
		const selectors = parseSelectorList( rule.selector );
		if ( !selectors ) return;
		let affected = false;
		selectors.walkClasses( token => { if ( moved.has( token.value ) ) affected = true; } );
		if ( !affected ) return;
		const phone = rule.clone();
		rule.selector = aliasResponsiveClasses( `${ rule.selector }{}`, new Map( [ ...moved ].filter( ( [ , scope ] ) => scope === DESKTOP_DOCUMENT_CLASS ).map( ( [ token ] ) => [ token, `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }desktop-${ token }` ] ) ) ).replace( /\{\}$/, '' );
		phone.selector = aliasResponsiveClasses( `${ phone.selector }{}`, new Map( [ ...moved ].map( ( [ token, scope ] ) => [ token, scope === MOBILE_DOCUMENT_CLASS ? aliases.get( token ) ?? token : token ] ) ) ).replace( /\{\}$/, '' );
		const desktopMedia = postcss.atRule( { name: 'media', params: `(min-width:${ switchWidth + 1 }px)` } );
		const phoneMedia = postcss.atRule( { name: 'media', params: `(max-width:${ switchWidth }px)` } );
		rule.replaceWith( desktopMedia, phoneMedia );
		desktopMedia.append( rule );
		phoneMedia.append( phone );
	} );
	return root.toString();
}

function aliasResponsiveClasses( css: string, aliases: ReadonlyMap<string, string>, retained: ReadonlySet<string> = new Set() ): string {
	if ( aliases.size === 0 ) return css;
	try {
		const root = postcss.parse( css );
		root.walkRules( ( rule ) => {
			const aliased = selectorParser( ( selectors ) => {
				selectors.walkClasses( ( node ) => {
					const alias = aliases.get( node.value );
					if ( ! alias ) return;
					if ( retained.has( node.value ) ) {
						// Match either spelling at each position, including mixed
						// selectors such as .state .state. :is keeps specificity.
						const either = selectorParser().astSync( `:is(.${ cssIdentifier( node.value ) },.${ cssIdentifier( alias ) })` ).first!.first!;
						node.replaceWith( either.clone() );
					} else node.value = alias;
				} );
			} ).processSync( rule.selector );
			rule.selector = aliased;
		} );
		return root.toString();
	} catch {
		return css;
	}
}

/**
 * Each rule reaching a desktop-aliased token gains a desktop-scoped copy that
 * names the alias, right after the original so the cascade order holds.
 */
function projectDesktopClassAliases( html: string, aliases: ReadonlyMap<string, string>, switchWidth: number, onUnparseable?: UnparseableStylesheetSink ): string {
	if ( aliases.size === 0 ) return html;
	return html.replace( /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, ( match, open: string, css: string, close: string ) => {
		const projected = projectStylesheet( () => {
			const root = parseCss( css );
			root.walkRules( rule => {
				if ( rule.parent?.type === 'atrule' && /keyframes$/i.test( ( rule.parent as postcss.AtRule ).name ) ) return;
				const aliased = aliasResponsiveClasses( `${ rule.selector }{}`, aliases ).replace( /\{\}$/, '' );
				if ( aliased === rule.selector ) return;
				rule.after( postcss.atRule( { name: 'media', params: `(min-width:${ switchWidth + 1 }px)` } ).append( rule.clone( { selector: aliased } ) ) );
			} );
			return root.toString();
		}, onUnparseable );
		return projected === undefined ? match : `${ open }${ projected }${ close }`;
	} );
}

/**
 * Ship each re-parented shared component once per viewport: the desktop
 * rendering stays in place and is hidden at phone width, and the phone
 * rendering follows it, hidden above the switch. The phone copy's ids take the
 * `--data-blocks-engine-capture-mobile` suffix, like a phone document's, and its references within
 * the copy follow them. Nested diverged components travel with their outermost
 * one. A component whose ids a link or anchor targets cannot be renamed
 * without moving that target, so the whole page stays dual instead.
 *
 * Returns the number of split components, or undefined to keep both documents.
 */
/** Elements that render no box; neither capture's copy is a device-only island. */
const UNRENDERED_TAGS = new Set( [ 'script', 'style', 'link', 'meta', 'noscript', 'template' ] );
/** Elements that are content without any text of their own. */
const CONTENT_TAGS = new Set( [ 'img', 'svg', 'canvas', 'video', 'audio', 'iframe', 'embed', 'object', 'input', 'select', 'textarea', 'button' ] );

function isUnrenderedElement( element: Element ): boolean {
	for ( let node: AnyNode | null = element; node; node = node.parent ) {
		if ( isElementNode( node ) && UNRENDERED_TAGS.has( node.tagName ) ) return true;
	}
	return false;
}

/** Hook path root for id-less chrome paired from <body>; no identity can take it. */
const BODY_PATH = 'body';

/** Row wrappers only one viewport's grouping renders; they lose their box on the other side of the switch. */
const RESPONSIVE_DESKTOP_GROUP_CLASS = `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }desktop-group`;

function splitDivergedComponents(
	$d: cheerio.CheerioAPI,
	$m: cheerio.CheerioAPI,
	roots: Set< string >,
	desktopIds: Map< string, Element >,
	mobileIds: Map< string, Element >,
	deviceKey?: string,
	identityOf: ( node: Element ) => string | undefined = node => node.attribs.id,
	{ reordered, reparented }: Pick< IdentityProjectionState, 'reordered' | 'reparented' > = { reordered: new Set(), reparented: new Set() },
	carried: IslandComponents = new Map(),
	relocatedMarkers?: ReadonlySet<string>
): number | undefined {
	if ( roots.size === 0 ) return 0;
	const outermostIn = ( $: cheerio.CheerioAPI, ids: Map< string, Element > ) => [ ...roots ].filter( ( id ) => {
		const element = ids.get( id );
		return element !== undefined && ! [ ...roots ].some( ( other ) => other !== id && $( ids.get( other ) as Element ).find( element ).length > 0 );
	} );
	// Whether an attribute names a component depends on what the rest of the
	// page repeats, so an attribute-named wrapper in a header or footer has an
	// identity on some routes only. Splitting there would give the same chrome
	// another shape on those routes: in a landmark, only an authored id splits.
	const sharedParent = ( id: string ): string | undefined => {
		const inLandmark = $m( mobileIds.get( id )! ).parents( 'header,footer' ).filter( ( _i, node ) => desktopIds.has( identityOf( node ) ?? '' ) ).length > 0;
		for ( let node = mobileIds.get( id )?.parent; node && isElementNode( node ); node = node.parent ) {
			const parentId = identityOf( node );
			if ( parentId && desktopIds.has( parentId ) && ( ! inLandmark || parentId === node.attribs.id || [ 'header', 'footer' ].includes( node.tagName ) ) ) return parentId;
		}
		return undefined;
	};
	/** A wrapper around another component is that component's, however alike the two wrappers are. */
	const wrapsAnother = ( candidate: Element, step: Element ): boolean => {
		const settled = ( $: cheerio.CheerioAPI, node: Element ) => $( node ).find( '*' ).toArray().flatMap( child => identityOf( child ) ?? [] )
			.filter( id => desktopIds.has( id ) && mobileIds.has( id ) && ! reparented.has( id ) );
		const held = settled( $d, candidate ), wanted = new Set( settled( $m, step ) );
		return held.length > 0 && ! held.some( id => wanted.has( id ) );
	};
	/** The default document's counterpart of the parent the device renders a component in. */
	const deviceParent = ( id: string ): cheerio.Cheerio< Element > | undefined => {
		const path: Element[] = [];
		let ancestor = mobileIds.get( id )?.parent;
		while ( ancestor && isElementNode( ancestor ) && ancestor.tagName !== 'body' && ! identityOf( ancestor ) ) {
			path.unshift( ancestor ); ancestor = ancestor.parent;
		}
		const ancestorId = ancestor && isElementNode( ancestor ) && ancestor.tagName !== 'body' ? identityOf( ancestor )! : undefined;
		if ( ancestorId && ! desktopIds.has( ancestorId ) ) return undefined;
		let parent = ancestorId ? $d( desktopIds.get( ancestorId )! ) : $d( 'body' ) as cheerio.Cheerio< Element >;
		for ( const step of path ) {
			const candidates = parent.children().filter( ( _i, node ) => node.tagName === step.tagName && ( $d( node ).attr( 'class' ) ?? '' ) === ( $m( step ).attr( 'class' ) ?? '' ) );
			if ( candidates.length !== 1 || wrapsAnother( candidates.get( 0 )!, step ) ) return undefined;
			parent = candidates.first();
		}
		return parent;
	};
	let outermost = outermostIn( $d, desktopIds );
	// A container only this device renders (a slider around a grid's items) has
	// no place in the default tree, so the shared component around it ships
	// once per device instead. When the default renders the component elsewhere,
	// that parent cannot hold both copies: the device's stays in the container's
	// island, where it already ships.
	const inIsland: IslandComponents = new Map();
	for ( let homeless; deviceKey && ( homeless = outermost.find( id => mobileIds.has( id ) && ! inIsland.has( id ) && ! deviceParent( id ) ) ); outermost = outermostIn( $d, desktopIds ) ) {
		const parentId = sharedParent( homeless );
		if ( parentId && ! roots.has( parentId ) && $d( desktopIds.get( parentId )! ).find( desktopIds.get( homeless )! ).length > 0 ) {
			roots.add( parentId );
			continue;
		}
		const copy = carried.get( homeless );
		if ( ! copy ) return undefined;
		inIsland.set( homeless, copy );
	}
	// A component that enters or leaves another split component on one side would
	// be hidden with it, or ship twice.
	const mobileOutermost = new Set( outermostIn( $m, mobileIds ) );
	if ( mobileOutermost.size !== outermost.length || outermost.some( ( id ) => ! mobileOutermost.has( id ) ) ) return undefined;
	const linkedFragments = new Set< string >();
	for ( const $ of [ $d, $m ] ) {
		$( 'a[href*="#"]' ).each( ( _index, link ) => {
			const href = $( link ).attr( 'href' ) ?? '';
			try {
				linkedFragments.add( decodeURIComponent( href.slice( href.indexOf( '#' ) + 1 ) ) );
			} catch {
				// An undecodable fragment targets nothing.
			}
		} );
	}
	for ( const id of outermost ) {
		const desktop = $d( desktopIds.get( id ) as Element );
		const mobileElement = mobileIds.get( id );
		if ( ! mobileElement ) return undefined;
		const placed = inIsland.get( id );
		const mobile = placed ? $d( placed.component ) : $m( mobileElement ).clone();
		const targeted = ( node: cheerio.Cheerio< Element >, allowRelocated = false ) =>
			[ ...node.toArray(), ...node.find( '[id],[data-blocks-engine-capture-anchor-target]' ).toArray() ].some( ( { attribs } ) => {
				const fragment = attribs[ 'data-blocks-engine-capture-anchor-target' ];
				// The default marker keeps its id and place; the caller restores
				// the removed device marker at its independently captured landing.
				if ( allowRelocated && relocatedMarkers?.has( attribs[ RECONCILE_NODE_ATTRIBUTE ] ?? '' ) ) return false;
				return fragment !== undefined || Boolean( attribs.id && linkedFragments.has( attribs.id ) );
			} );
		if ( targeted( desktop, true ) || targeted( $m( mobileElement ) ) ) return undefined;
		const renamed = new Map< string, string >();
		for ( const node of [ mobile, ...mobile.find( '[id]' ).toArray().map( ( child ) => $m( child ) ) ] ) {
			const value = node.attr( 'id' );
			if ( ! value ) continue;
			renamed.set( value, `${ value }--data-blocks-engine-capture-${ deviceKey ?? 'mobile' }` );
			node.attr( 'id', `${ value }--data-blocks-engine-capture-${ deviceKey ?? 'mobile' }` );
		}
		// The rest of an island can name the component inside it.
		const referring = placed?.island ?? mobile;
		for ( const node of [ referring, ...referring.find( '*' ).toArray().map( ( child ) => $m( child ) ) ] ) {
			for ( const attribute of ID_REFERENCE_ATTRIBUTES ) {
				const value = node.attr( attribute );
				if ( value === undefined ) continue;
				node.attr( attribute, value.split( /\s+/ ).map( ( token ) => renamed.get( token ) ?? token ).join( ' ' ) );
			}
		}
		// Phone-only elements the merge placed inside the desktop rendering
		// already live in the phone copy.
		desktop.find( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).remove();
		desktop.addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
		if ( placed ) continue;
		mobile.removeClass( RESPONSIVE_DESKTOP_ONLY_CLASS ).addClass( RESPONSIVE_MOBILE_ONLY_CLASS );
		if ( deviceKey ) {
			const parent = deviceParent( id );
			if ( ! parent ) return undefined;
			const position = $m( mobileElement ).index();
			const children = parent.children();
			if ( reordered.has( id ) ) {
				// Its index counts siblings in the device's order, not this tree's.
				const next = $m( mobileElement ).nextAll().toArray().map( node => identityOf( node ) ).find( other => other && ! roots.has( other ) && desktopIds.get( other )?.parent === parent.get( 0 ) );
				if ( next ) $d( desktopIds.get( next )! ).before( $m.html( mobile ) ?? '' );
				else parent.append( $m.html( mobile ) ?? '' );
				continue;
			}
			if ( position < children.length ) children.eq( position ).before( $m.html( mobile ) ?? '' );
			else parent.append( $m.html( mobile ) ?? '' );
		} else desktop.after( $m.html( mobile ) ?? '' );
	}
	// A section only the default renders stays for the shared components in it.
	// Once each of those ships per device, it is an empty box on this one.
	if ( deviceKey ) for ( const id of outermost ) for ( const node of $d( desktopIds.get( id )! ).parents().toArray() ) {
		const parentId = identityOf( node );
		if ( ! parentId ) continue;
		const rendered = ( child: Element ) => mobileIds.has( identityOf( child ) ?? '' ) && $d( child ).closest( `.${ RESPONSIVE_DESKTOP_ONLY_CLASS }` ).length === 0;
		if ( mobileIds.has( parentId ) || $d( node ).find( '*' ).toArray().some( rendered ) ) break;
		$d( node ).addClass( RESPONSIVE_DESKTOP_ONLY_CLASS );
	}
	return outermost.length;
}

/**
 * The mobile capture's body classes (a builder's device flag such as
 * `device-mobile-optimized`) are what its stylesheet keys on. Its rules are
 * already scoped to the mobile side of the switch, so the single body carries
 * both captures' classes.
 */
function withBodyClasses( openTag: string, mobileBodyAttributes: string, aliases: ReadonlyMap<string, string> = new Map() ): string {
	const mobileClasses = (
		cheerio.load( `<body${ mobileBodyAttributes }></body>` )( 'body' ).attr( 'class' ) ?? ''
	)
		.split( /\s+/ )
		.filter( Boolean )
		.map( ( token ) => aliases.get( token ) ?? token );
	if ( mobileClasses.length === 0 ) return openTag;
	const $ = cheerio.load( `${ openTag }</body>` );
	const body = $( 'body' );
	const classes = ( body.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
	body.attr( 'class', [ ...new Set( [ ...classes, ...mobileClasses ] ) ].join( ' ' ) );
	const serialized = $.html();
	const open = documentElementTags( serialized, 'body' ).open;
	return open ? serialized.slice( open.start, open.end ) : openTag;
}

/** Width-scoped visibility for elements only one side of the switch renders. */
function identitySubsetVisibilityCss( switchWidth: number ): string {
	return (
		`<style>@media(min-width:${ switchWidth + 1 }px){.${ RESPONSIVE_MOBILE_ONLY_CLASS }{display:none!important}}` +
		`@media(max-width:${ switchWidth }px){.${ RESPONSIVE_DESKTOP_ONLY_CLASS }{display:none!important}}</style>`
	);
}

/**
 * Entrance animations a builder starts from script cannot run in a captured
 * document, because capture strips the script. Re-bind them to the scroll
 * timeline so the authored motion survives.
 */
function withScrollDrivenAnimations( html: string ): string {
	const sourceCss = styleBlocks( html ).join( '\n' );
	if ( sourceCss === '' ) return html;
	const override = appendScrollDrivenAnimations( '', sourceCss );
	if ( override === '' ) return html;
	return hasHeadClose( html )
		? insertBeforeHeadClose( html, `<style>${ override }</style>` )
		: `${ html }<style>${ override }</style>`;
}

function responsiveHtml(
	desktopHtml: string,
	mobileHtml: string,
	switchWidth: number,
	resolved: ResolvedResponsivePair,
	bindingGate?: string,
	onUnparseable?: UnparseableStylesheetSink,
	middles: readonly ResponsiveWidthDocument[] = []
): { html: string; evidence: ResponsiveVariantEvidence } {
	const assembled = assembleResponsiveHtml( desktopHtml, mobileHtml, switchWidth, resolved, bindingGate, onUnparseable, middles );
	let html = withMobileLinkedStyles( assembled.html, mobileHtml, switchWidth );
	// A missing body ships the desktop document alone, without middle documents.
	if ( assembled.evidence.outcome === 'dual-structural' ) {
		for ( const middle of middles ) html = withVariantLinkedStyles( html, middle.html, middleMedia( middle ) );
	}
	return {
		html: withScrollDrivenAnimations( html ),
		evidence: assembled.evidence,
	};
}

export type ResponsivePortableNormalization = 'absent' | 'applied' | 'pending';

/** Content evidence excludes bootstrap payloads and authored hidden content. This
 * is a conservative completeness check, not an equivalence test: a large loss
 * of BOTH sections and text indicates a shell, not ordinary device reflow.
 * Shared site chrome can carry enough sections and text to mask a shell, so an
 * empty main landmark beside a populated one is also a shell.
 */
export function incompleteDeviceDocument( desktopHtml: string, mobileHtml: string ) {
	const MEDIA = 'img,video,svg,canvas,iframe';
	const measure = ( html: string ) => {
		const $ = cheerio.load( html );
		$( 'script,style,noscript,template,[hidden],[aria-hidden="true"]' ).remove();
		const main = $( 'body main,body [role="main"]' ).filter( ( _, element ) => $( element ).parents( 'main,[role="main"]' ).length === 0 );
		return {
			sections: $( 'body section' ).length,
			textLength: $( 'body' ).text().replace( /\s+/g, ' ' ).trim().length,
			media: $( 'body' ).find( MEDIA ).length,
			main: main.length > 0
				? { textLength: main.text().replace( /\s+/g, ' ' ).trim().length, media: main.find( MEDIA ).length }
				: undefined,
		};
	};
	const desktop = measure( desktopHtml );
	const mobile = measure( mobileHtml );
	const empty = ( a: { textLength: number; media: number }, b: { textLength: number; media: number } ) =>
		a.textLength === 0 && a.media === 0 && ( b.textLength >= 100 || b.media >= 3 );
	const deficient = ( a: typeof desktop, b: typeof desktop ) =>
		( b.sections >= 4 && a.sections <= b.sections / 4 && b.textLength >= 400 && a.textLength < b.textLength / 2 ) ||
		empty( a, b ) ||
		( a.main !== undefined && b.main !== undefined && empty( a.main, b.main ) );
	const device: 'mobile' | 'desktop' | undefined = deficient( mobile, desktop ) ? 'mobile' : deficient( desktop, mobile ) ? 'desktop' : undefined;
	return device ? { device, desktop, mobile } : undefined;
}

export interface ResponsiveAssemblyInput {
	/** Captured desktop document, before portable rendering normalization. */
	rawDesktopHtml: string;
	/** Captured mobile document. Absent when mobile was not captured. */
	rawMobileHtml?: string;
	/** Desktop after rendering normalization and declarative form embeds. */
	portableDesktopHtml: string;
	/** Mobile after the same portable normalization. */
	portableMobileHtml?: string;
	switchWidth?: number;
	/**
	 * Portable documents of the source's middle width ranges (#1379), ordered,
	 * contiguous from `switchWidth + 1`, after the same portable normalization.
	 * Present only on a route whose source selects a third layout by width. The
	 * route ships one document when every range reconciles, otherwise all of them.
	 */
	portableMiddleHtml?: readonly ResponsiveWidthDocument[];
	/** The route's URL, which its linked stylesheets resolve against. */
	documentUrl?: string;
	readLinkedStylesheet?: LinkedStylesheetReader;
	/** Told when a mobile stylesheet could not be parsed and was left out of the assembly. */
	onUnparseableStylesheet?: UnparseableStylesheetSink;
}

export interface ResponsiveAssembly {
	/**
	 * Assembled HTML. When `portableNormalization` is `pending`, this is the raw
	 * assembly and still needs rendering normalization plus declarative form embeds.
	 */
	html: string;
	evidence?: ResponsiveVariantEvidence;
	hasMobileDocument: boolean;
	portableNormalization: ResponsivePortableNormalization;
}

/**
 * Resolve one responsive assembly. A route whose documents stay separate is
 * tried once more without the clones its carousels' scripts made: their number
 * follows the slides per view, so it can be all that separates the documents.
 * That form ships only when it reconciles into one document.
 */
export function assembleResponsiveCapture( input: ResponsiveAssemblyInput ): ResponsiveAssembly {
	const assemble = ( documents: ResponsiveAssemblyInput ) => {
		const unparseable: Array< Parameters< UnparseableStylesheetSink > > = [];
		const assembly = assembleDocuments( { ...documents, onUnparseableStylesheet: ( ...args ) => { unparseable.push( args ); } } );
		return { assembly, report: () => { for ( const args of unparseable ) input.onUnparseableStylesheet?.( ...args ); } };
	};
	let result = assemble( input );
	if ( result.assembly.evidence?.outcome === 'dual-structural' ) {
		const withoutClones = inputWithoutCarouselClones( input );
		const retried = withoutClones && assemble( withoutClones );
		if ( retried?.assembly.evidence && retried.assembly.evidence.outcome !== 'dual-structural' ) {
			const linkedSheet = ( href: string ) => {
				const css = input.documentUrl ? input.readLinkedStylesheet?.( href ) : undefined;
				return css === undefined ? undefined : { css, url: new URL( href, input.documentUrl ).href };
			};
			result = { ...retried, assembly: { ...retried.assembly, html: projectViewportClassRules( retried.assembly.html, linkedSheet ) } };
		}
	}
	result.report();
	return result.assembly;
}

function inputWithoutCarouselClones( input: ResponsiveAssemblyInput ): ResponsiveAssemblyInput | undefined {
	const { rawDesktopHtml, rawMobileHtml, portableDesktopHtml, portableMobileHtml, portableMiddleHtml: middles = [] } = input;
	if ( rawMobileHtml === undefined ) return undefined;
	const desktopMinWidth = ( middles.at( -1 )?.maxWidth ?? input.switchWidth ?? DEFAULT_SWITCH_WIDTH ) + 1;
	const documents = withoutCarouselClones( [
		{ html: rawDesktopHtml, minWidth: desktopMinWidth },
		{ html: portableDesktopHtml, minWidth: desktopMinWidth },
		...middles,
		{ html: rawMobileHtml, minWidth: 0 },
		...( portableMobileHtml === undefined ? [] : [ { html: portableMobileHtml, minWidth: 0 } ] ),
	] );
	if ( ! documents ) return undefined;
	const [ rawDesktop, portableDesktop ] = documents;
	const [ rawMobile, portableMobile ] = documents.slice( 2 + middles.length );
	return {
		...input, rawDesktopHtml: rawDesktop, portableDesktopHtml: portableDesktop, rawMobileHtml: rawMobile, portableMobileHtml: portableMobile,
		...( middles.length ? { portableMiddleHtml: middles.map( ( middle, index ) => ( { ...middle, html: documents[ 2 + index ] } ) ) } : {} ),
	};
}

/**
 * Assemble one set of documents.
 *
 * `source` is the raw capture pair. It chooses the documents to assemble and
 * owns a binding phone-only body-class gate. A raw collapse is rendered from
 * that same analysis. A raw structural dual assembles the portable pair, and
 * `emitted` is the analysis of that different pair — the receipt describes
 * what that render produced, not the source classification. A missing body
 * ships the desktop document alone.
 */
function assembleDocuments( input: ResponsiveAssemblyInput ): ResponsiveAssembly {
	const switchWidth = input.switchWidth ?? DEFAULT_SWITCH_WIDTH;
	const { rawDesktopHtml, rawMobileHtml, portableDesktopHtml, portableMobileHtml, onUnparseableStylesheet } = input;
	const middles = input.portableMiddleHtml ?? [];
	let incompleteDevice: 'mobile' | 'desktop' | undefined;
	let prepared: ReturnType< typeof prepareResponsivePair > | undefined;
	let folded: ReturnType< typeof foldedWidthRanges >;
	const sourcePair = () => prepared ??= prepareResponsivePair( rawDesktopHtml, rawMobileHtml!, portableMobileHtml, switchWidth, input.readLinkedStylesheet );
	const decision = decideResponsiveStrategy( 'assembly', {
		mobileCaptured: rawMobileHtml !== undefined,
		get incompleteDevice() { return incompleteDevice = incompleteDeviceDocument( rawDesktopHtml, rawMobileHtml! )?.device; },
		get sourceGate() { return sourcePair().source.gate; },
		get sourceDual() { return sourcePair().source.dual; },
		middleRanges: middles.length,
		get rangesReconcile() {
			folded = foldedWidthRanges( portableDesktopHtml, sourcePair().portablePhone, switchWidth, middles, onUnparseableStylesheet, input.readLinkedStylesheet );
			return folded !== undefined;
		},
	} );
	if ( decision.strategy === 'desktop-only' || decision.strategy === 'substantive-document' ) {
		return {
			html: incompleteDevice === 'desktop'
				? portableMobileHtml ?? rawMobileHtml! : portableDesktopHtml,
			hasMobileDocument: false,
			portableNormalization: 'absent',
		};
	}
	const { rawPhone, portablePhone, source } = sourcePair();
	switch ( decision.strategy ) {
		case 'binding-gate-dual':
			return emittedAssembly( responsiveHtml( portableDesktopHtml, portablePhone, switchWidth, source, source.gate, onUnparseableStylesheet, middles ), 'applied' );
		case 'width-range-collapse':
			return emittedAssembly( folded!, 'applied' );
		case 'middle-document':
		case 'structural-dual': {
			const emitted = resolveResponsivePair( portableDesktopHtml, portablePhone, switchWidth, 'emitted', input.readLinkedStylesheet );
			return emittedAssembly( responsiveHtml( portableDesktopHtml, portablePhone, switchWidth, emitted, undefined, onUnparseableStylesheet, middles ), 'applied' );
		}
		case 'raw-collapse':
			return emittedAssembly( responsiveHtml( rawDesktopHtml, rawPhone, switchWidth, source, undefined, onUnparseableStylesheet ), 'pending' );
	}
}

/** A projection hook or class alias this assembly generated, without a fold suffix. */
const GENERATED_CLASS = new RegExp( `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }(?:(?:desktop-)?class-)?[0-9a-f]{12}(?![\\w-])`, 'g' );

/**
 * Compare the original ranges before a fold erases generated field ids.
 * A later fold cannot restore a different caption or text elsewhere in the
 * body. Compare text in order, including its position relative to the pair.
 * For stable targets compare form text and adjacent instructions, leaving menus
 * and other unrelated content to normal reconciliation. When targets
 * change, forms, labels and controls must occupy the same sibling positions
 * under the same wrappers in each range.
 */
function compatibleRangeFields( documents: string[] ): boolean {
	if ( ! documents.some( html => /<label\b/i.test( html ) ) ) return true;
	// In a pair, independently identified forms can travel as islands.
	// Compare both sides against the original ids, and remove islands only
	// from private copies so later export stages still see the full source.
	const pair = documents.length === 2 ? responsiveIdentitySources(
		responsiveBodyContent( documents[ 0 ] ) ?? '', responsiveBodyContent( documents[ 1 ] ) ?? '',
		{ desktop: documents[ 0 ], mobile: documents[ 1 ] }
	) : undefined;
	const parsed = pair ? [ pair.desktop.$, pair.mobile.$ ] : documents.map( readDocument );
	if ( pair ) {
		const ids = parsed.map( $ => new Set( $( '[id]' ).toArray().map( node => node.attribs.id ) ) );
		for ( const [ index, $ ] of parsed.entries() ) {
			const other = ids[ 1 - index ];
			for ( const form of $( 'form[id]' ).toArray() ) {
				if ( ! pair.isIdentityId( form.attribs.id ) || other.has( form.attribs.id ) || pair.attributeOf( form ) ) continue;
				const shared = $( form ).find( '[id],label[for]' ).toArray().some( node =>
					other.has( node.attribs.id ) || other.has( node.attribs.for )
				);
				// Split labels and referenced instructions can be matched
				// separately from the form. Keep them in the comparison.
				if ( shared || $( form ).find( '[aria-describedby],[aria-labelledby]' ).length ) continue;
				const attached = $( form ).find( 'label[for]' ).toArray().every( label =>
					$( label ).siblings( 'input' ).toArray().some( field => field.attribs.id === label.attribs.for )
				);
				if ( attached ) $( form ).remove();
			}
		}
	}
	const ranges = parsed.map( $ => ( {
		$, targets: $( 'label[for]' ).toArray().map( label => label.attribs.for! ),
		forms: $( 'form' ).has( 'label' ).toArray().filter( isElementNode ),
	} ) );
	const changingTargets = new Set( ranges.map( range => JSON.stringify( range.targets ) ) ).size > 1;
	const positions = new Map< string, number >();
	let baseline: string | undefined;
	for ( const { $, targets, forms } of ranges ) {
		// Only sibling labels and inputs in a form travel together during
		// identity reconciliation. Other changing references need their own document.
		if ( changingTargets ) {
			for ( const [ index, label ] of $( 'label[for]' ).toArray().entries() ) {
				if ( ranges.every( range => range.targets[ index ] === targets[ index ] ) ) continue;
				if ( ! $( label ).closest( 'form' ).length || $( label ).children().length || ! $( label ).text().trim() ||
					! $( label ).siblings( 'input' ).toArray().some( input => input.attribs.id === targets[ index ] ) ) return false;
			}
		}
		const labelled = new Map( targets.map( ( id, index ) => [ id, index ] ) );
		const content: Array< string | ( string | number | undefined )[] > = [];
		// Splitting a repeated id across documents can send every label to
		// the hidden desktop copy. Leave ambiguous captions to the original
		// reconciliation when their targets have not changed.
		const ambiguous = new Set< string >();
		if ( ! changingTargets && labelled.size < targets.length ) {
			const seen = new Set< string >();
			for ( const field of $( 'input[id],textarea[id],select[id]' ).toArray() ) {
				const id = field.attribs.id;
				if ( seen.has( id ) ) ambiguous.add( id );
				seen.add( id );
			}
		}
		const hintParents = new Set< AnyNode >();
		if ( ! changingTargets ) {
			for ( const label of $( 'label' ).toArray() ) {
				for ( let parent = label.parent; parent && isElementNode( parent ) && parent.tagName !== 'body'; parent = parent.parent ) {
					hintParents.add( parent );
					if ( parent.tagName === 'form' ) break;
				}
			}
		}
		// Compare nested hints as words, so wrapping a sentence with a
		// line break does not force another document. Only compare adjacent
		// paragraphs present on both sides, leaving device-only islands alone.
		if ( ! ambiguous.size ) {
			for ( const [ index, form ] of forms.entries() ) {
				const instruction = ( node: Element ) => {
					const copy = $( node ).clone();
					copy.find( 'script,style,noscript,template,[hidden],nav' ).remove();
					// Captions are compared separately below.
					copy.find( 'br,label' ).replaceWith( ' ' );
					return copy.text().trim().replace( /\s+/g, ' ' );
				};
				if ( ! changingTargets ) content.push( [ form.attribs.id, instruction( form ) ] );
				for ( const side of [ 'prev', 'next' ] as const ) {
					if ( ranges.every( range => range.forms[ index ] && range.$( range.forms[ index ]! )[ side ]().is( 'p:not([hidden])' ) ) ) {
						content.push( instruction( $( form )[ side ]().get( 0 )! ) );
					}
				}
			}
		}
		// A pair can reconcile unrelated body content. A later fold cannot
		// recover text erased by an earlier fold, so compare the whole body.
		const local = changingTargets && ranges.length === 2 && forms.length > 0;
		const pending: AnyNode[] = local ? [ ...forms ] : $( 'body' ).toArray();
		while ( pending.length ) {
			const node = pending.pop()!;
			if ( node.type === 'text' ) {
				const text = node.data.trim().replace( /\s+/g, ' ' );
				if ( text && ( changingTargets || ( node.parent && hintParents.has( node.parent ) ) ) ) content.push( text );
				continue;
			}
			if ( ! isElementNode( node ) || UNRENDERED_TAGS.has( node.tagName ) ) continue;
			if ( node.tagName === 'label' && ! ambiguous.has( node.attribs.for ) ) content.push( [ 'label', $( node ).text().trim().replace( /\s+/g, ' ' ) ] );
			const target = labelled.get( node.attribs.id );
			if ( target !== undefined ) content.push( [ 'target', target ] );
			for ( let i = node.children.length - 1; i >= 0; i-- ) pending.push( node.children[ i ]! );
		}
		if ( changingTargets ) {
			for ( const [ index, field ] of $( 'form,label,input,textarea,select,button' ).toArray().entries() ) {
				const { id, name, type, placeholder } = field.attribs;
				if ( id && labelled.has( id ) ) {
					if ( positions.has( id ) && positions.get( id ) !== index ) return false;
					positions.set( id, index );
				}
				content.push( [ fieldPath( $, field ), name, type, placeholder ] );
			}
		}
		const signature = JSON.stringify( content );
		baseline ??= signature;
		if ( signature !== baseline ) return false;
	}
	return true;
}

/**
 * Every width range of a source reconciled into one document. Ranges fold from
 * the widest down: each fold is the ordinary two-document collapse at that
 * range's upper bound, so the wider side's styles are scoped above it and the
 * next fold narrows only what is left below. Device-only islands name one side
 * of one switch, so only the phone fold may add them; a middle document that
 * needs them, or a pair that stays structural, ships every layout. Generated
 * class names hash the source token or style alone, so each middle fold's names
 * take its boundary: the phone's rules for the same token must not reach them.
 */
function foldedWidthRanges(
	desktopHtml: string,
	phoneHtml: string,
	switchWidth: number,
	middles: readonly ResponsiveWidthDocument[],
	onUnparseable?: UnparseableStylesheetSink,
	readLinkedStylesheet?: LinkedStylesheetReader
): { html: string; evidence: ResponsiveVariantEvidence } | undefined {
	// Linked CSS is projected for the desktop and phone body classes alone.
	const rootClasses = ( html: string ) => bodyClassTokens( bodyAttributes( html ) ).sort().join( ' ' );
	if ( middles.some( middle => rootClasses( middle.html ) !== rootClasses( desktopHtml ) ) ) return undefined;
	if ( ! compatibleRangeFields( [ desktopHtml, ...middles.map( middle => middle.html ), phoneHtml ] ) ) return undefined;
	let html = desktopHtml;
	let evidence: ResponsiveVariantEvidence | undefined;
	const narrower = [ ...middles.map( middle => ( { html: middle.html, boundary: middle.maxWidth, middle: true } ) ).reverse(), { html: phoneHtml, boundary: switchWidth, middle: false } ];
	for ( const range of narrower ) {
		if ( ! documentElement( html, 'body' ) || ! documentElement( range.html, 'body' ) ) return undefined;
		const resolved = resolveResponsivePair( html, range.html, range.boundary, 'emitted', readLinkedStylesheet );
		if ( resolved.dual ) return undefined;
		const { merge } = resolved;
		if ( range.middle && merge && merge.desktopOnlyElements + merge.mobileOnlyElements + merge.divergedComponents > 0 ) return undefined;
		( { html, evidence } = responsiveHtml( html, range.html, range.boundary, resolved, undefined, onUnparseable ) );
		if ( range.middle ) html = html.replace( GENERATED_CLASS, `$&-${ range.boundary }` );
	}
	return evidence && { html, evidence: { ...evidence, reason: `the source selects ${ 1 + narrower.length } layouts by width and all reconcile; ${ evidence.reason }` } };
}

/** Align build-equivalent class names before analyzing the raw pair. */
function prepareResponsivePair( desktopHtml: string, rawPhone: string, portablePhone: string | undefined, switchWidth: number, readLinkedStylesheet?: LinkedStylesheetReader ) {
	const buildRenames = buildEquivalentClassRenames( desktopHtml, rawPhone );
	if ( buildRenames.size ) {
		rawPhone = renameClassTokensInDocument( rawPhone, buildRenames );
		if ( portablePhone !== undefined ) portablePhone = renameClassTokensInDocument( portablePhone, buildRenames );
	}
	return { rawPhone, portablePhone: portablePhone ?? rawPhone, source: resolveResponsivePair( desktopHtml, rawPhone, switchWidth, 'source', readLinkedStylesheet ) };
}

function emittedAssembly(
	assembled: { html: string; evidence: ResponsiveVariantEvidence },
	portableNormalization: 'applied' | 'pending'
): ResponsiveAssembly {
	return {
		html: assembled.html,
		evidence: assembled.evidence,
		hasMobileDocument: assembled.evidence.outcome === 'dual-structural' && assembled.evidence.variants >= 2,
		portableNormalization,
	};
}

function withMobileLinkedStyles( html: string, mobileHtml: string, switchWidth: number ): string {
	return withVariantLinkedStyles( html, mobileHtml, `(max-width:${ switchWidth }px)` );
}

/** Linked stylesheets only a non-default document loads, imported under that document's width media. */
function withVariantLinkedStyles( html: string, mobileHtml: string, media: string ): string {
	const mobileHead = documentElement( mobileHtml, 'head' )?.content;
	if ( ! mobileHead || ! /<link\b/i.test( mobileHead ) ) return html;
	return replaceDocumentElement( html, 'head', ( { open, content: head, close } ) => {
		const $ = cheerio.load( head, undefined, false );
		const mobile = cheerio.load( mobileHead, undefined, false );
		const selector = 'style,link[rel~="stylesheet" i][href]:not([rel~="alternate" i]):not([disabled])';
		// A width-projected copy of a linked sheet still is that sheet: the
		// variant document's link to it is already loaded at every width.
		const key = ( node: cheerio.Cheerio< AnyNode > ): string => {
			const source = node.is( 'style' ) ? node.attr( VIEWPORT_CLASS_SOURCE_ATTRIBUTE ) : node.attr( 'href' );
			return source === undefined ? `style:${ node.html()?.trim() }` : `link:${ source }:${ node.attr( 'media' ) ?? '' }`;
		};
		const existing = new Map< string, cheerio.Cheerio< AnyNode > >(
			$( selector ).toArray().map( node => [ key( $( node ) ), $( node ) ] )
		);
		const mobileStyles = mobile( selector ).toArray();
		for ( let index = 0; index < mobileStyles.length; index++ ) {
			const link = mobile( mobileStyles[ index ] );
			if ( ! link.is( 'link' ) || ! link.attr( 'href' ) || existing.has( key( link ) ) ) continue;
			// Separate media gates preserve query lists and negated source media without
			// rewriting their logic. The import is localized by the normal resource pass.
			const href = JSON.stringify( link.attr( 'href' ) ).replace( /</g, '\\3c ' );
			const style = $( '<style>' )
				.attr( 'media', link.attr( 'media' ) ?? 'all' )
				.text( `@import url(${ href }) ${ media };` );
			const following = mobileStyles.slice( index + 1 )
				.map( node => existing.get( key( mobile( node ) ) ) ).find( Boolean );
			const preceding = mobileStyles.slice( 0, index ).reverse()
				.map( node => existing.get( key( mobile( node ) ) ) ).find( Boolean );
			if ( following ) following.before( style );
			else if ( preceding ) preceding.after( style );
			else $.root().append( style );
			existing.set( key( link ), style );
		}
		return `${ open }${ $.html() }${ close }`;
	} );
}

function bodyStylesheetKey( link: cheerio.Cheerio<Element> ): string | undefined {
	const rel = ( link.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ );
	if ( ! rel.includes( 'stylesheet' ) || rel.includes( 'alternate' ) || ! link.attr( 'href' ) || link.attr( 'disabled' ) !== undefined ) return undefined;
	return JSON.stringify( [ link.attr( 'href' ), link.attr( 'media' ) ?? 'all' ] );
}

/**
 * A stylesheet linked from a document's body applies at every width, even
 * inside a hidden document wrapper. Import each one under its document's width
 * media, as head links from a non-default document already are. Sheets shared
 * by every document instead keep their original link once in the first body.
 */
function widthLocalBodyLinks( body: string, media: string, shared: ReadonlySet< string >, retainShared = false ): string {
	const retained = new Set< string >();
	return body.replace( /<link\b[^>]*>/gi, tag => {
		const link = cheerio.load( tag, undefined, false )( 'link' );
		const key = bodyStylesheetKey( link );
		if ( key === undefined ) return tag;
		if ( shared.has( key ) ) {
			if ( ! retainShared || retained.has( key ) ) return '';
			retained.add( key );
			return tag;
		}
		const href = JSON.stringify( link.attr( 'href' ) ).replace( /</g, '\\3c ' );
		return `<style media="${ escapeHtmlAttr( link.attr( 'media' ) ?? 'all' ) }">@import url(${ href }) ${ media };</style>`;
	} );
}

/**
 * Marks corresponding editable leaves from source identity, without comparing
 * their content or visual geometry. The nearest unique source id owns a leaf's
 * tag-relative slot even when the two responsive documents wrap it differently.
 */
function markResponsiveCounterparts(
	desktopBody: string,
	mobileBody: string
): { desktopBody: string; mobileBody: string } {
	if ( ! /\sid\s*=\s*["']/i.test( desktopBody ) || ! /\sid\s*=\s*["']/i.test( mobileBody ) )
		return { desktopBody, mobileBody };
	type Candidate = { node: Element; source: string };
	const collect = ( body: string ) => {
		const $ = cheerio.load( `<body>${ body }</body>` );
		const idCounts = new Map< string, number >();
		$( '[id]' ).each( ( _index, element ) => {
			const id = $( element ).attr( 'id' ) ?? '';
			if ( RESPONSIVE_SOURCE_ID.test( id ) ) idCounts.set( id, ( idCounts.get( id ) ?? 0 ) + 1 );
		} );
		const slots = new Map< string, number >();
		const candidates = new Map< string, Candidate >();
		$( RESPONSIVE_COUNTERPART_TAGS ).each( ( _index, element ) => {
			const node = $( element );
			const owner = node.closest( '[id]' );
			const sourceId = owner.attr( 'id' ) ?? '';
			if ( idCounts.get( sourceId ) !== 1 ) return;
			const tag = element.name.toLowerCase();
			const slotKey = `${ sourceId }\0${ tag }`;
			const slot = ( slots.get( slotKey ) ?? 0 ) + 1;
			slots.set( slotKey, slot );
			const source = `${ sourceId }:${ tag }:${ slot }`;
			candidates.set( source, { node: element, source } );
		} );
		return { $, candidates };
	};

	const desktop = collect( desktopBody );
	const mobile = collect( mobileBody );
	for ( const [ source, desktopCandidate ] of desktop.candidates ) {
		const mobileCandidate = mobile.candidates.get( source );
		if ( ! mobileCandidate ) continue;
		const token = `${ RESPONSIVE_COUNTERPART_CLASS_PREFIX }${ createHash( 'sha256' )
			.update( `mobile\0${ source }` )
			.digest( 'hex' )
			.slice( 0, 12 ) }`;
		for ( const [ $, candidate ] of [
			[ desktop.$, desktopCandidate ],
			[ mobile.$, mobileCandidate ],
		] as const ) {
			const node = $( candidate.node );
			node.addClass( token );
			node.attr( 'data-blocks-engine-capture-responsive-source', candidate.source );
		}
	}
	return {
		desktopBody: desktop.$( 'body' ).html() ?? desktopBody,
		mobileBody: mobile.$( 'body' ).html() ?? mobileBody,
	};
}

/** Authored fragments stay route-independent. Both device targets declare the
 * fragment in markup so consumers can select the visible copy; the portable
 * runtime applies that same contract on navigation and same-page clicks.
 */
export const RESPONSIVE_FRAGMENT_RUNTIME = `(function(){
function resolve(){var fragment;try{fragment=decodeURIComponent(location.hash.slice(1));}catch(_){return;}
var targets=Array.prototype.filter.call(document.querySelectorAll('[data-blocks-engine-capture-responsive-fragment]'),function(el){return el.getAttribute('data-blocks-engine-capture-responsive-fragment')===fragment&&el.getClientRects().length;});
if(targets.length===1)targets[0].scrollIntoView();}
function schedule(){requestAnimationFrame(resolve);}
window.addEventListener('hashchange',schedule);
document.addEventListener('click',function(event){var link=event.target.closest&&event.target.closest('a[href]');if(!link)return;if(link.origin===location.origin&&link.pathname===location.pathname&&link.hash)schedule();});
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',schedule);else schedule();
})();`;

/** Inherited per-document URLs also cover shared, linked and imported CSS. */
export function projectResponsiveSvgCss( css: string, ids: ReadonlySet<string> ): string {
	return css.replace( /url\(\s*(['"]?)#([^\s'"()]+)\1\s*\)/gi, ( match, _quote, id: string ) =>
		ids.has( id ) ? `var(--capture-svg-${ Buffer.from( id ).toString( 'hex' ) }, ${ match })` : match );
}

/**
 * Each maximal run of characters other than `{`, `}` and `;` that opens a
 * block, with its `{`, joined by newlines: the matches of `/[^{};]+\{/g`.
 * One linear pass; the regular expression rescans every start position of a
 * long run (a data URI, say) that does not open a block.
 */
export function blockPreludes( css: string ): string {
	const preludes: string[] = [];
	let start = 0;
	for ( let index = 0; index < css.length; index++ ) {
		const code = css.charCodeAt( index );
		if ( code !== 123 && code !== 125 && code !== 59 ) continue;
		if ( code === 123 && index > start ) preludes.push( css.slice( start, index + 1 ) );
		start = index + 1;
	}
	return preludes.join( '\n' );
}

export function projectResponsiveIdentityCss( source: string, renamed: ReadonlyMap<string, string | readonly string[]>, namedAliases: boolean ): string {
	// Do not parse unrelated source CSS just because another stylesheet owns
	// a responsive anchor. Browsers may accept useful rules around a malformed
	// declaration; identity-free styles need no rewriting or recovery here.
	const preludes = blockPreludes( source.replace( /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '' ) );
	if ( ! preludes.includes( '#' ) && ! /\[\s*id\s*=/i.test( preludes ) && ( ! namedAliases || ! /\[\s*name\b/i.test( preludes ) ) ) return source;
	// CSS accepts legacy HTML-comment wrappers; PostCSS rejects the closing CDC.
	// Strip only outer tokens, preserving quoted content inside the stylesheet.
	const css = parseCss( source.replace( /^\s*<!--/, '' ).replace( /-->\s*$/, '' ) );
	css.walkRules( rule => {
		const selectors = parseSelectorList( rule.selector );
		if ( ! selectors ) return;
		const replacements: Array<{ node: selectorParser.Identifier | selectorParser.Attribute; aliases: Array<selectorParser.Identifier | selectorParser.Attribute> }> = [];
		selectors.walkIds( id => { const value = renamed.get( id.value ); if ( value?.length ) replacements.push( { node: id, aliases: [ value ].flat().map( name => selectorParser().astSync( `#${ cssIdentifier( name ) }` ).first.first as selectorParser.Identifier ) } ); } );
		// Exact attribute ids (`[id="x"]`, Wix mesh child rules) are the same identity.
		selectors.walkAttributes( attribute => { const value = attribute.attribute === 'id' && attribute.operator === '=' && ! attribute.insensitive && attribute.value ? renamed.get( attribute.value ) : undefined; if ( value?.length ) replacements.push( { node: attribute, aliases: [ value ].flat().map( name => { const alias = attribute.clone(); alias.setValue( name, { quoteMark: '"' } ); return alias; } ) } ); } );
		if ( namedAliases ) selectors.walkAttributes( attribute => { if ( attribute.attribute === 'name' ) { const alias = attribute.clone(); alias.attribute = 'data-blocks-engine-capture-anchor-alias'; replacements.push( { node: attribute, aliases: [ alias ] } ); } } );
		for ( const { node, aliases } of replacements ) node.replaceWith( selectorParser.pseudo( { value: ':is', nodes: [
			selectorParser.selector( { value: '', nodes: [ node.clone() ] } ), ...aliases.map( alias => selectorParser.selector( { value: '', nodes: [ alias ] } ) ),
		] } ) );
		rule.selector = selectors.toString();
	} );
	return css.toString();
}

/** Names the device whose document a device-selected wrapper holds. */
const DEVICE_DOCUMENT = 'data-blocks-engine-capture-device-document';

export function routePhoneDocumentFragments( html: string, documentPath: string, identities?: FragmentIdentities, onUnparseable?: UnparseableStylesheetSink ): string {
	// Named aliases need reconciliation even when the responsive source
	// collapsed to a single document. Preserve the cheap path for other pages.
	if ( ! html.includes( MOBILE_DOCUMENT_CLASS ) && ! html.includes( DEVICE_DOCUMENT ) && ! /<a\b[^>]*\bname\s*=/i.test( html ) ) return html;
	const $ = cheerio.load( html );
	// Every non-default document: the phone one, middle width ranges, then the
	// other device-selected documents (a tablet's).
	const variants: FragmentVariant[] = [
		{ document: $( `.${ MOBILE_DOCUMENT_CLASS }` ).first() as cheerio.Cheerio< Element >, suffix: '--data-blocks-engine-capture-mobile' },
	];
	for ( let index = 0; ; index++ ) {
		const { key, className } = middleVariant( index );
		const document = $( `.${ className }` ).first() as cheerio.Cheerio< Element >;
		if ( ! document.length ) break;
		variants.push( { document, suffix: `--data-blocks-engine-capture-${ key }` } );
	}
	$( `[${ DEVICE_DOCUMENT }]` ).not( `.${ DESKTOP_DOCUMENT_CLASS },.${ MOBILE_DOCUMENT_CLASS }` ).each( ( _index, element ) => {
		variants.push( { document: $( element ), suffix: `--data-blocks-engine-capture-${ $( element ).attr( DEVICE_DOCUMENT ) }`, linkedTargetsOnly: true } );
	} );
	$( '[data-blocks-engine-capture-svg-source-id]' ).each( ( _index, element ) => {
		identities?.svgIds?.add( $( element ).attr( 'data-blocks-engine-capture-svg-source-id' )! );
	} );
	const sourceIds = new Map< string, string >();
	$( `.${ DESKTOP_DOCUMENT_CLASS } [data-blocks-engine-capture-anchor-target][data-blocks-engine-capture-anchor-source-id]` ).each( ( _index, element ) => {
		const fragment = $( element ).attr( 'data-blocks-engine-capture-anchor-target' );
		const sourceId = $( element ).attr( 'data-blocks-engine-capture-anchor-source-id' );
		if ( fragment && sourceId ) sourceIds.set( fragment, sourceId );
	} );
	let changed = false;
	const renamed = new Map< string, string[] >();
	const aliases = new Set< string >();
	// A legacy named anchor inside its identically named id target is an alias,
	// not another destination. Keep its styling token without duplicating the
	// native fragment identity; browsers already prefer the ancestor's id.
	$( 'a[name]' ).each( ( _index, element ) => {
		const node = $( element );
		const name = node.attr( 'name' )!;
		if ( ! name || node.parents( '[id]' ).filter( ( _i, parent ) => $( parent ).attr( 'id' ) === name ).length === 0 ) return;
		node.attr( 'data-blocks-engine-capture-anchor-alias', name ).removeAttr( 'name' );
		aliases.add( name );
		changed = true;
	} );
	const idCounts = new Map<string, number>();
	// Every id lookup goes through this index: a page duplicates thousands of
	// ids across its device documents, and rescanning a document per id is
	// quadratic. Renames and inserted targets keep it current.
	const elementsById = new Map<string, Element[]>();
	const indexId = ( element: Element, id: string ): void => {
		const elements = elementsById.get( id );
		if ( elements ) elements.push( element );
		else elementsById.set( id, [ element ] );
	};
	$( '[id]' ).each( ( _index, element ) => {
		const id = $( element ).attr( 'id' )!;
		idCounts.set( id, ( idCounts.get( id ) ?? 0 ) + 1 );
		indexId( element, id );
	} );
	const desktopRoots = new Set( $( `.${ DESKTOP_DOCUMENT_CLASS }` ).toArray() );
	const insideAny = ( element: Element, roots: ReadonlySet<unknown> ): boolean => {
		for ( let node = element.parent; node; node = node.parent ) if ( roots.has( node ) ) return true;
		return false;
	};
	/** `scope.find( '[id]' )` filtered to one id. */
	const withId = ( scope: cheerio.Cheerio< Element >, id: string ): cheerio.Cheerio< Element > => {
		const roots = new Set( scope.toArray() );
		return $( ( elementsById.get( id ) ?? [] ).filter( element => insideAny( element, roots ) ) );
	};
	let responsiveFragments = false;
	const variantTarget = ( { document, suffix }: typeof variants[ number ], fragment: string, markTarget = true ): boolean => {
		const variantId = `${ fragment }${ suffix }`;
		const ownId = ( id: string ) => renamed.get( id )?.find( candidate => candidate.endsWith( suffix ) ) ?? id;
		if ( withId( document, variantId ).length === 0 ) {
			// Ordinary authored fragments have no adapter marker. Their variant
			// target still carries the original id and collides with the desktop
			// copy; preserve its associations when assigning the variant identity.
			const authored = withId( document, fragment );
			if ( authored.length === 1 && ( idCounts.get( fragment ) ?? 0 ) < 2 ) return false;
			if ( authored.length === 1 ) {
				authored.attr( 'id', variantId );
				const element = authored.get( 0 )!;
				elementsById.set( fragment, elementsById.get( fragment )!.filter( candidate => candidate !== element ) );
				indexId( element, variantId );
				renamed.set( fragment, [ ...( renamed.get( fragment ) ?? [] ), variantId ] );
				changed = true;
			}
			const sourceId = sourceIds.get( fragment );
			const counterpart = authored.length === 1 ? authored : sourceId
				? withId( document, ownId( sourceId ) )
				: $();
			if ( counterpart.length !== 1 ) return false;
			if ( authored.length !== 1 ) {
				const target = $( `<span id="${ escapeHtmlAttr( variantId ) }" data-blocks-engine-capture-anchor-target="${ escapeHtmlAttr( fragment ) }" aria-hidden="true"></span>` );
				counterpart.before( target );
				indexId( target.get( 0 ) as Element, variantId );
			}
		}
		const desktopTarget = $( ( elementsById.get( fragment ) ?? [] ).filter( element => insideAny( element, desktopRoots ) ) );
		const ownTarget = withId( document, variantId );
		if ( ownTarget.length === 1 && markTarget ) {
			if ( desktopTarget.length === 1 ) desktopTarget.attr( 'data-blocks-engine-capture-responsive-fragment', fragment );
			ownTarget.attr( 'data-blocks-engine-capture-responsive-fragment', fragment );
			responsiveFragments = true;
			changed = true;
		}
		return true;
	};
	for ( const variant of variants ) {
		// An id is a destination even when only another route links to it. Keep
		// every device copy unique, not just ids named by this page's links.
		for ( const element of variant.document.find( '[id]' ).toArray() ) {
			const id = $( element ).attr( 'id' )!;
			if ( ( idCounts.get( id ) ?? 0 ) > 1 ) variantTarget( variant, id, ! variant.linkedTargetsOnly );
		}
		// Register captured section targets independently of local links: another
		// route may be the only place linking here. Other authored ids become
		// fragment targets only when a local link names them (below).
		for ( const element of variant.document.find( '[data-blocks-engine-capture-anchor-target]' ).not( 'svg,svg *' ).toArray() ) {
			const fragment = $( element ).attr( 'data-blocks-engine-capture-anchor-target' )!;
			if ( fragment ) variantTarget( variant, fragment );
		}
		for ( const fragment of aliases ) variantTarget( variant, fragment );
		variant.document.find( 'a[href]' ).each( ( _index, element ) => {
			const href = $( element ).attr( 'href' ) ?? '';
			const hash = href.indexOf( '#' );
			if ( hash < 0 ) return;
			const path = href.slice( 0, hash );
			if ( path !== '' && path.split( '?' )[ 0 ] !== documentPath ) return;
			let fragment: string;
			try { fragment = decodeURIComponent( href.slice( hash + 1 ) ); } catch { return; }
			if ( fragment && ! fragment.endsWith( variant.suffix ) ) variantTarget( variant, fragment );
		} );
	}
	projectVariantFragmentReferences( $, variants, renamed, aliases, identities, onUnparseable );
	if ( responsiveFragments ) $( 'body' ).append( `<script data-blocks-engine-capture-responsive-fragments>${ RESPONSIVE_FRAGMENT_RUNTIME }</script>` );
	return changed ? $.html() : html;
}

type FragmentIdentities = { ids: Map<string, string | string[]>; namedAliases: boolean; svgIds?: Set<string> };
type FragmentVariant = {
	document: cheerio.Cheerio< Element >;
	suffix: string;
	/** Rename every duplicated id, but mark only captured anchors and ids this page links to as fragment targets. */
	linkedTargetsOnly?: boolean;
};

function projectVariantFragmentReferences( $: cheerio.CheerioAPI, variants: FragmentVariant[], renamed: Map< string, string[] >, aliases: Set< string >, identities?: FragmentIdentities, onUnparseable?: UnparseableStylesheetSink ): void {
	if ( renamed.size > 0 || aliases.size > 0 ) {
		for ( const variant of variants ) {
			const own = new Map( [ ...renamed ].flatMap( ( [ fragment, ids ] ) => ids.filter( id => id.endsWith( variant.suffix ) ).map( id => [ fragment, id ] as const ) ) );
			if ( ! own.size ) continue;
			variant.document.find( '*' ).each( ( _index, element ) => {
				const node = $( element );
				for ( const attribute of ID_REFERENCE_ATTRIBUTES ) {
					const value = node.attr( attribute );
					if ( value !== undefined ) node.attr( attribute, value.split( /\s+/ ).map( token => own.get( token ) ?? token ).join( ' ' ) );
				}
			} );
		}
		$( 'style' ).each( ( _index, element ) => {
			const node = $( element );
			const source = node.html() ?? '';
			const projected = projectStylesheet( () => projectResponsiveIdentityCss( source, renamed, aliases.size > 0 ), onUnparseable );
			if ( projected !== undefined ) node.html( projected );
		} );
		if ( identities ) {
			for ( const [ key, value ] of renamed ) {
				const known = identities.ids.get( key );
				const merged = [ ...new Set( [ ...( known === undefined ? [] : [ known ].flat() ), ...value ] ) ];
				identities.ids.set( key, merged.length === 1 ? merged[ 0 ] : merged );
			}
			identities.namedAliases ||= aliases.size > 0;
		}
	}
}

/** One pair as the render executors read it: both documents and their real bodies. */
interface RenderPair {
	desktopHtml: string;
	mobileHtml: string;
	desktop: DocumentElement;
	mobile: DocumentElement;
	switchWidth: number;
	onUnparseable?: UnparseableStylesheetSink;
}

/**
 * Render one analyzed pair. The `render` stage of `RESPONSIVE_DECISION_TABLE`
 * chooses the strategy; the executors below only carry it out.
 */
function assembleResponsiveHtml(
	desktopHtml: string,
	mobileHtml: string,
	switchWidth: number = DEFAULT_SWITCH_WIDTH,
	resolved: ResolvedResponsivePair,
	bindingGate?: string,
	onUnparseable?: UnparseableStylesheetSink,
	/** Middle width ranges, ordered and contiguous from `switchWidth + 1`. Ship as further dual documents. */
	middles: readonly ResponsiveWidthDocument[] = []
): { html: string; evidence: ResponsiveVariantEvidence } {
	const desktop = documentElement( desktopHtml, 'body' );
	const mobile = documentElement( mobileHtml, 'body' );
	const gate = bindingGate ?? resolved.gate;
	const decision = decideResponsiveStrategy( 'render', {
		missingBody: desktop === undefined || mobile === undefined,
		middleRanges: middles.length,
		get middleDocuments() { return middles.filter( middle => documentElement( middle.html, 'body' ) !== undefined ).length; },
		gate,
		dual: resolved.dual,
		reconciled: resolved.merge !== undefined,
		pairReason: resolved.evidence.reason,
	} );
	const pair: RenderPair = { desktopHtml, mobileHtml, desktop: desktop!, mobile: mobile!, switchWidth, onUnparseable };
	switch ( decision.strategy ) {
		// The desktop document is what ships. A source gate cannot claim two
		// documents when this pair has no body to wrap.
		case 'desktop-only': return { html: desktopHtml, evidence: missingBodyEvidence( decision.reason ) };
		case 'raw-collapse': return { html: collapsedEquivalentHtml( pair, resolved.projection ), evidence: resolved.evidence };
		case 'identity-subset': return { html: identitySubsetHtml( pair, resolved.merge! ), evidence: resolved.evidence };
		case 'middle-document':
		case 'structural-dual': return structuralDualHtml( pair, gate, middles, decision.reason );
	}
}

const VIEWPORT_META = /<meta\b[^>]*\bname\s*=\s*(["'])viewport\1[^>]*>/i;

/** The mobile capture's viewport META replaces (or joins) the shipped document's. */
function withMobileViewport( html: string, mobileHtml: string ): string {
	const mobileViewport = VIEWPORT_META.exec( mobileHtml )?.[ 0 ];
	if ( ! mobileViewport ) return html;
	return VIEWPORT_META.test( html ) ? html.replace( VIEWPORT_META, mobileViewport ) : insertBeforeHeadClose( html, mobileViewport );
}

function bodyClassTokens( bodyAttributes: string ): string[] {
	return ( cheerio.load( `<body${ bodyAttributes }></body>` )( 'body' ).attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
}

/**
 * Raw collapse: one equivalent tree ships. Equivalent trees can still carry
 * different inline presentation: the signature compares structure, never
 * style attributes. Project those differences the way an identity-subset
 * collapse does, so one editable body renders both captured viewports instead
 * of freezing mobile at the desktop's inline geometry.
 */
function collapsedEquivalentHtml( { desktopHtml, mobileHtml, switchWidth }: RenderPair, projection: EquivalentInlineProjection | undefined ): string {
	const projectionStyle = projection ? `<style>${ projection.css }</style>` : '';
	const withProjectedBody = ( html: string ): string =>
		projection
			? replaceDocumentElement( html, 'body', ( { open, close } ) => `${ open }${ projection.body }${ close }` )
			: html;
	// Projection rules are inserted before </head>; a document without one
	// would silently lose them.
	const withProjectionStyle = ( html: string ): string => {
		if ( ! projectionStyle ) return html;
		return insertBeforeHeadClose( withHeadElement( html ), projectionStyle );
	};
	if ( styleBlocks( desktopHtml ).join( '\n' ) === styleBlocks( mobileHtml ).join( '\n' ) )
		return withMobileViewport( withProjectionStyle( withProjectedBody( desktopHtml ) ), mobileHtml );
	// A stylesheet present in both captures must apply at every width, so it is
	// left out of both scoping passes below and kept exactly once, unscoped, from
	// the desktop copy that already carries it.
	const shared = sharedStyleContents( desktopHtml, mobileHtml );
	return withProjectionStyle(
		withMobileStyleReplay(
			withMobileViewport(
				scopedStyles( withProjectedBody( desktopHtml ), `(min-width:${ switchWidth + 1 }px)`, shared ),
				mobileHtml
			),
			mobileHtml,
			mobileStyleSheets( mobileHtml, undefined, switchWidth, shared ),
			shared
		)
	);
}

/**
 * Identity-subset collapse: one body carries both renderings. Mobile-only
 * elements join the desktop tree under their mapped parents and width-scoped
 * visibility hides each side's unique elements on the other regime. Anchor,
 * media, and counterpart evidence stay single-document; no mobile namespacing.
 */
function identitySubsetHtml( pair: RenderPair, identitySubset: ViewportTreeReconciliation ): string {
	const { switchWidth, onUnparseable } = pair;
	const moved = responsiveMovedBodyClasses( bodyClassTokens( pair.desktop.attributes ), bodyClassTokens( pair.mobile.attributes ) );
	const rewrite = ( html: string ) => html.replace( /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, ( _, open, css, close ) => `${ open }${ projectStylesheet( () => projectCollapsedBodyClassCss( css, moved, identitySubset.classAliases, switchWidth ), onUnparseable ) ?? css }${ close }` );
	const desktopHtml = rewrite( pair.desktopHtml );
	const mobileHtml = rewrite( pair.mobileHtml );
	const mergedBody = rewrite( identitySubset.body );
	// A middle range with no islands must not hide elements introduced
	// later by the phone fold, which uses the same visibility classes.
	const hasIslands = identitySubset.desktopOnlyElements + identitySubset.mobileOnlyElements + identitySubset.divergedComponents > 0;
	const desktopBodyAliases = new Map( [ ...moved ].filter( ( [ , scope ] ) => scope === DESKTOP_DOCUMENT_CLASS ).map( ( [ token ] ) => [ token, `${ RESPONSIVE_PROJECTION_CLASS_PREFIX }desktop-${ token }` ] ) );
	const shared = sharedStyleContents( desktopHtml, mobileHtml );
	// Projection and visibility rules are inserted before </head>; a document
	// without one would silently lose them.
	const withBody = replaceDocumentElement(
		withMobileViewport( withHeadElement( scopedStyles( desktopHtml, `(min-width:${ switchWidth + 1 }px)`, shared ) ), pair.mobileHtml ),
		'body',
		( { open, close } ) =>
			`${ withBodyClasses( open.replace( /class=(['"])(.*?)\1/i, ( _, quote, tokens ) => `class=${ quote }${ tokens.split( /\s+/ ).map( ( token: string ) => desktopBodyAliases.get( token ) ?? token ).join( ' ' ) }${ quote }` ), pair.mobile.attributes, identitySubset.classAliases ) }${ scopedStyles( mergedBody, `(min-width:${ switchWidth + 1 }px)`, shared ) }${ close }`
	);
	return insertBeforeHeadClose(
		withMobileStyleReplay(
			withBody,
			mobileHtml,
			mobileStyleSheets( mobileHtml, undefined, switchWidth, shared, identitySubset.classAliases, onUnparseable, identitySubset.retainedClassTokens ),
			shared,
			html => projectDesktopClassAliases( html, identitySubset.desktopClassAliases ?? new Map(), switchWidth, onUnparseable )
		),
		`${ hasIslands ? identitySubsetVisibilityCss( switchWidth ) : '' }${
			identitySubset.css ? `<style>${ identitySubset.css }</style>` : ''
		}`
	);
}

/** A namespaced middle width-range document, ready to wrap. */
interface MiddleDocument extends ResponsiveWidthDocument {
	key: string;
	className: string;
	attributes: string;
	body: string;
	variables: string[];
}

/** One shipped document wrapper: its class, its body's attributes and the custom properties it carries. */
interface DocumentWrapper { className: string; attributes: string; classes: string[] }

/**
 * The wrapper's attributes. A body's inline style rides on its
 * `display:contents` wrapper, which keeps inherited and custom properties.
 */
function wrapperAttributes( baseClass: string, bodyAttributes: string, variables: readonly string[] = [] ): string {
	const body = cheerio.load( `<body${ bodyAttributes }></body>` )( 'body' );
	const className = [ baseClass, body.attr( 'class' ) ].filter( Boolean ).join( ' ' );
	const style = [ body.attr( 'style' ), variables.join( ';' ) ].filter( Boolean ).join( ';' );
	return `class="${ escapeHtmlAttr( className ) }"${
		style ? ` style="${ escapeHtmlAttr( style ) }"` : ''
	}`;
}

/**
 * A `display:contents` wrapper has no box: padding, margin, border and
 * background would vanish. Re-apply those on the real body under the
 * document's own width gate; !important keeps the inline precedence over
 * ordinary author body rules.
 */
function bodyBoxCss( bodyAttributes: string, media: string ): string {
	const style = cheerio.load( `<body${ bodyAttributes }></body>` )( 'body' ).attr( 'style' ) ?? '';
	const box = inlineDeclarations( style ).flatMap( declaration => {
		const colon = declaration.indexOf( ':' );
		const property = declaration.slice( 0, colon ).trim().toLowerCase();
		if ( colon < 1 || ! /^(?:padding|margin|border|background)(?:-|$)/.test( property ) ) return [];
		return [ `${ property }:${ declaration.slice( colon + 1 ).replace( /!\s*important\s*$/i, '' ).trim() }!important` ];
	} );
	return box.length ? `@media${ media }{body{${ box.join( ';' ) }}}` : '';
}

/**
 * Which wrapper each body class token moves to. Two documents use
 * `responsiveMovedBodyClasses`. With middle documents, a body token every
 * document shares stays on the real body; any other token moves to the
 * wrapper of the document whose stylesheet names it (another owner's wrapper
 * otherwise).
 */
function movedBodyClassesFor( documents: readonly DocumentWrapper[], twoDocuments: Map< string, string > | undefined ): ( className: string ) => Map< string, string > {
	return className => {
		if ( twoDocuments ) return twoDocuments;
		const moved = new Map< string, string >();
		const own = documents.find( body => body.className === className );
		for ( const body of [ ...( own ? [ own ] : [] ), ...documents ] ) {
			for ( const token of body.classes ) {
				if ( moved.has( token ) || documents.every( other => other.classes.includes( token ) ) ) continue;
				moved.set( token, body.className );
			}
		}
		return moved;
	};
}

/**
 * The real body every document wrapper sits in: the class tokens and id every
 * document shares. Linked stylesheets are not projected, so a body id every
 * document shares (`#dmRoot.responsiveTablet …`) must stay on the real body.
 */
function outerBodyTag( documents: readonly DocumentWrapper[] ): string {
	const sharedBodyClasses = [ ...new Set( documents[ 0 ]!.classes ) ].filter(
		( className ) => documents.slice( 1 ).every( body => body.classes.includes( className ) )
	);
	const bodyIds = documents.map( document => cheerio.load( `<body${ document.attributes }></body>` )( 'body' ).attr( 'id' ) );
	const sharedBodyId = bodyIds[ 0 ] && bodyIds.every( id => id === bodyIds[ 0 ] ) ? bodyIds[ 0 ] : undefined;
	return `<body${ sharedBodyId ? ` id="${ escapeHtmlAttr( sharedBodyId ) }"` : '' }${
		sharedBodyClasses.length > 0
			? ` class="${ escapeHtmlAttr( sharedBodyClasses.join( ' ' ) ) }"`
			: ''
	}>`;
}

/**
 * Both documents ship in one file from here on, so their anchor targets would
 * collide on a shared id. Namespace the phone and middle documents' targets
 * (not authored links) against the desktop copy.
 */
function namespacedVariants( desktopBody: string, mobileBody: string, mobileHtml: string, middles: readonly ResponsiveWidthDocument[] ): {
	phone: { body: string; html: string; variables: string[] };
	middles: MiddleDocument[];
} {
	const desktop = cheerio.load( `<body>${ desktopBody }</body>` );
	const desktopTargets = new Map< string, string >();
	desktop( '[data-blocks-engine-capture-anchor-target][data-blocks-engine-capture-anchor-source-id]' ).each( ( _index, element ) => {
		const target = desktop( element );
		const fragment = target.attr( 'data-blocks-engine-capture-anchor-target' );
		const sourceId = target.attr( 'data-blocks-engine-capture-anchor-source-id' );
		if ( fragment && sourceId ) desktopTargets.set( fragment, sourceId );
	} );
	const occupied = new Set( desktop( '[id]' ).toArray().map( node => ( node as Element ).attribs.id ) );
	const phone = namespaceVariantDocument( desktop, desktopTargets, mobileBody, mobileHtml, 'mobile', occupied );
	// Middle width ranges (#1379) ship as further wrappers, each namespaced the
	// same way under its own id suffix.
	return {
		phone,
		middles: middles.flatMap( ( middle, index ) => {
			const match = documentElement( middle.html, 'body' );
			if ( match === undefined ) return [];
			const variant = middleVariant( index );
			const namespaced = namespaceVariantDocument( desktop, desktopTargets, match.content, middle.html, variant.key, occupied );
			return [ { ...middle, ...variant, attributes: match.attributes, body: namespaced.body, html: namespaced.html, variables: namespaced.variables } ];
		} ),
	};
}

/**
 * Structural dual (and middle width ranges): every document ships in its own
 * `display:contents` wrapper, each selected at the source's own boundaries.
 */
function structuralDualHtml( pair: RenderPair, gate: string | undefined, middles: readonly ResponsiveWidthDocument[], reason: string ): { html: string; evidence: ResponsiveVariantEvidence } {
	const { switchWidth, onUnparseable } = pair;
	let { desktopHtml, mobileHtml } = pair;
	const counterparts = markResponsiveCounterparts( pair.desktop.content, pair.mobile.content );
	let desktopBody = counterparts.desktopBody;
	const namespaced = namespacedVariants( desktopBody, counterparts.mobileBody, mobileHtml, middles );
	const { phone, middles: middleDocuments } = namespaced;
	let mobileBody = phone.body;
	mobileHtml = phone.html;
	const documentClasses = middleDocuments.length ? [ DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS, ...middleDocuments.map( middle => middle.className ) ] : undefined;
	// The desktop document starts above the widest middle range.
	const desktopMedia = `(min-width:${ ( middleDocuments.at( -1 )?.maxWidth ?? switchWidth ) + 1 }px)`;
	const documentBodies: DocumentWrapper[] = [
		{ className: DESKTOP_DOCUMENT_CLASS, attributes: pair.desktop.attributes, classes: bodyClassTokens( pair.desktop.attributes ) },
		{ className: MOBILE_DOCUMENT_CLASS, attributes: pair.mobile.attributes, classes: bodyClassTokens( pair.mobile.attributes ) },
		...middleDocuments.map( middle => ( { className: middle.className, attributes: middle.attributes, classes: bodyClassTokens( middle.attributes ) } ) ),
	];
	const movedFor = movedBodyClassesFor( documentBodies, middleDocuments.length ? undefined : responsiveMovedBodyClasses( documentBodies[ 0 ]!.classes, documentBodies[ 1 ]!.classes ) );
	// Use the same stylesheet projection before either shared/scoped branch.
	// This includes styles inside the captured body content as well as head styles.
	const rewrite = ( html: string, className = DESKTOP_DOCUMENT_CLASS ) => scopedStyles( html, undefined, new Set(), movedFor( className ), onUnparseable, documentClasses );
	desktopHtml = rewrite( desktopHtml );
	mobileHtml = rewrite( mobileHtml, MOBILE_DOCUMENT_CLASS );
	for ( const middle of middleDocuments ) middle.html = rewrite( middle.html, middle.className );
	const shared = gate
		? new Set< string >()
		: middleDocuments.length
			// A stylesheet every document carries applies at every width.
			? new Set( styleBlocks( mobileHtml ).filter( block => styleBlocks( desktopHtml ).includes( block ) && middleDocuments.every( middle => styleBlocks( middle.html ).includes( block ) ) ) )
			: sharedStyleContents( desktopHtml, mobileHtml );
	// The desktop body is replaced below: scope its retained styles just like
	// the head. Phone styles (including learned rules) have one owner in
	// responsiveMobileStyles, so none remain in the phone body.
	const bodyLinkKeys = [ desktopBody, ...middleDocuments.map( middle => middle.body ), mobileBody ].map( body => {
		const $ = cheerio.load( body, undefined, false );
		return new Set( $( 'link' ).toArray().map( node => bodyStylesheetKey( $( node ) ) ).filter( key => key !== undefined ) );
	} );
	const sharedBodyLinks = new Set( [ ...bodyLinkKeys[ 0 ] ].filter( key => bodyLinkKeys.every( keys => keys.has( key ) ) ) );
	desktopBody = widthLocalBodyLinks( scopedStyles( rewrite( desktopBody ), desktopMedia, shared ), desktopMedia, sharedBodyLinks, true );
	mobileBody = widthLocalBodyLinks( mobileBody.replace( /<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '' ), `(max-width:${ switchWidth }px)`, sharedBodyLinks );
	const responsiveBody = `<div ${ wrapperAttributes(
		DESKTOP_DOCUMENT_CLASS,
		pair.desktop.attributes
	) } data-blocks-engine-capture-document-scope>${ desktopBody }</div>${ middleDocuments.map( middle => `<div ${ wrapperAttributes(
		middle.className,
		middle.attributes,
		middle.variables
	) } data-blocks-engine-capture-document-scope>${ widthLocalBodyLinks( middle.body.replace( /<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '' ), middleMedia( middle ), sharedBodyLinks ) }</div>` ).join( '' ) }<div ${ wrapperAttributes(
		MOBILE_DOCUMENT_CLASS,
		pair.mobile.attributes,
		phone.variables
	) } data-blocks-engine-capture-document-scope>${ mobileBody }</div>`;
	const evidence = middleDocuments.length
		? widthRangeEvidence( reason, switchWidth, middleDocuments )
		: dualStructuralEvidence( reason );
	const mobileStyles = responsiveMobileStyles(
		mobileHtml,
		`.${ MOBILE_DOCUMENT_CLASS }`,
		switchWidth,
		shared,
		undefined,
		onUnparseable,
		undefined,
		documentClasses ? { documentClasses } : undefined
	);
	const middleStyles = middleDocuments.map( middle => responsiveMobileStyles(
		middle.html,
		`.${ middle.className }`,
		switchWidth,
		shared,
		undefined,
		onUnparseable,
		undefined,
		{ media: middleMedia( middle ), documentClasses }
	) ).join( '' );
	const middleSwitch = middleDocuments.map( middle =>
		`.${ middle.className }{display:none!important}@media${ middleMedia( middle ) }{.${ DESKTOP_DOCUMENT_CLASS }{display:none!important}.${ middle.className }{display:contents!important}}`
	).join( '' );
	return {
		html: replaceDocumentElement(
			insertBeforeHeadClose(
				insertAfterHeadOpen(
					withMobileViewport( scopedStyles( desktopHtml, desktopMedia, shared ), pair.mobileHtml ),
					RESPONSIVE_DOCUMENT_RESET_CSS
				),
				`${ middleStyles }${ mobileStyles }<style>${ RESPONSIVE_DOCUMENT_CSS }${ middleSwitch }${ documentSwitchCss( switchWidth ) }${
					bodyBoxCss( pair.desktop.attributes, desktopMedia )
				}${ middleDocuments.map( middle => bodyBoxCss( middle.attributes, middleMedia( middle ) ) ).join( '' ) }${
					bodyBoxCss( pair.mobile.attributes, `(max-width:${ switchWidth }px)` )
				}</style>`
			),
			'body',
			( { close } ) => `${ outerBodyTag( documentBodies ) }${ responsiveBody }${ close }`
		),
		evidence,
	};
}

/**
 * Namespace one non-default document against the desktop copy: its anchor
 * targets and colliding SVG resource ids take the variant's id suffix, its own
 * links follow them, and its stylesheets reach renamed SVG resources through
 * per-wrapper custom properties.
 */
function namespaceVariantDocument(
	desktop: cheerio.CheerioAPI,
	desktopTargets: ReadonlyMap< string, string >,
	body: string,
	html: string,
	key: string,
	occupied: Set< string >
): { body: string; html: string; variables: string[] } {
	const suffix = `--data-blocks-engine-capture-${ key }`;
	const variant = cheerio.load( `<body>${ body }</body>` );
	variant( 'a[data-blocks-engine-capture-anchor-fragment]' ).each( ( _index, element ) => {
		const fragment = variant( element ).attr( 'data-blocks-engine-capture-anchor-fragment' );
		const sourceId = fragment ? desktopTargets.get( fragment ) : undefined;
		if ( ! fragment || variant( `[data-blocks-engine-capture-anchor-target="${ fragment }"]` ).length > 0 ) return;
		if ( sourceId ) {
			const counterpart = variant( '[id]' )
				.filter( ( _i, candidate ) => variant( candidate ).attr( 'id' ) === sourceId )
				.first();
			if ( counterpart.length === 1 ) {
				counterpart.attr( 'data-blocks-engine-capture-anchor-target', fragment );
				return;
			}
		}
		const localTarget = variant( '[id]' )
			.filter( ( _i, candidate ) => variant( candidate ).attr( 'id' ) === fragment )
			.first();
		if ( localTarget.length === 1 ) localTarget.attr( 'data-blocks-engine-capture-anchor-target', fragment );
	} );
	variant( '[data-blocks-engine-capture-anchor-target]' ).each( ( _index, element ) => {
		const node = variant( element );
		const fragment = node.attr( 'data-blocks-engine-capture-anchor-target' );
		if ( fragment && desktop( '[id]' ).toArray().some( target => desktop( target ).attr( 'id' ) === fragment ) ) node.attr( 'id', `${ fragment }${ suffix }` );
	} );
	// Only SVG resources are private identities; authored HTML ids remain a contract.
	const svgIds = new Set<string>();
	for ( const node of variant( '[id]' ).toArray() ) occupied.add( ( node as Element ).attribs.id );
	const desktopIds = new Set( desktop( '[id]' ).toArray().map( node => desktop( node ).attr( 'id' ) ) );
	const variables: string[] = [];
	variant( 'svg [id]' ).filter( ( _index, element ) => [ 'clippath', 'mask', 'filter', 'lineargradient', 'radialgradient', 'pattern', 'marker', 'symbol' ].includes( element.name.toLowerCase() ) ).each( ( _index, element ) => {
		const node = variant( element );
		const id = node.attr( 'id' )!;
		if ( ! desktopIds.has( id ) ) return;
		let variantId = `${ id }${ suffix }`;
		for ( let counter = 2; occupied.has( variantId ); counter++ ) variantId = `${ id }${ suffix }-${ counter }`;
		occupied.add( variantId );
		svgIds.add( id );
		node.attr( 'id', variantId ).attr( 'data-blocks-engine-capture-svg-source-id', id );
		variables.push( `--capture-svg-${ Buffer.from( id ).toString( 'hex' ) }:url("#${ variantId }")` );
		variant( 'svg *' ).each( ( _i, reference ) => {
			for ( const attribute of [ 'href', 'xlink:href' ] ) {
				if ( variant( reference ).attr( attribute ) === `#${ id }` ) variant( reference ).attr( attribute, `#${ variantId }` );
			}
		} );
	} );
	variant( '*' ).each( ( _index, element ) => {
		const node = variant( element );
		for ( const attribute of [ 'style', 'clip-path', 'mask', 'filter', 'fill', 'stroke', 'marker', 'marker-start', 'marker-mid', 'marker-end' ] ) {
			const value = node.attr( attribute );
			if ( value ) node.attr( attribute, projectResponsiveSvgCss( value, svgIds ) );
		}
	} );
	return {
		body: variant( 'body' ).html() ?? body,
		html: html.replace( /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, ( _, open, css, close ) => `${ open }${ projectResponsiveSvgCss( css, svgIds ) }${ close }` ),
		variables,
	};
}

function equivalentEvidence(
	desktopHtml: string,
	mobileHtml: string,
	projection: EquivalentInlineProjection | undefined,
	reason: string
): ResponsiveVariantEvidence {
	const sharedStyles = styleBlocks( desktopHtml ).join( '\n' ) === styleBlocks( mobileHtml ).join( '\n' );
	// Structural equivalence is total correspondence: every element of the one
	// tree has its counterpart in both captures.
	const desktopBody = responsiveBodyContent( desktopHtml );
	const matchedNodes = desktopBody === undefined ? 0 : cheerio.load( `<body>${ desktopBody }</body>` )( 'body *' ).length;
	return {
		variants: 1,
		outcome: 'collapsed-equivalent',
		reason,
		css: sharedStyles ? 'shared' : 'viewport-scoped',
		...( matchedNodes > 0 ? { matchedNodes } : {} ),
		...( projection && projection.projectedElements > 0
			? { projectedInlineStyles: projection.projectedElements }
			: {} ),
	};
}

function identitySubsetEvidence(
	desktopHtml: string,
	mobileHtml: string,
	merge: ViewportTreeReconciliation,
	reason: string
): ResponsiveVariantEvidence {
	const sharedStyles = styleBlocks( desktopHtml ).join( '\n' ) === styleBlocks( mobileHtml ).join( '\n' );
	return {
		variants: 1,
		outcome: 'collapsed-identity-subset',
		reason,
		css: sharedStyles ? 'shared' : 'viewport-scoped',
		matchedNodes: merge.matchedNodes,
		desktopOnlyElements: merge.desktopOnlyElements,
		mobileOnlyElements: merge.mobileOnlyElements,
		...( merge.divergedComponents > 0 ? { divergedComponents: merge.divergedComponents } : {} ),
	};
}

function dualStructuralEvidence( reason: string ): ResponsiveVariantEvidence {
	return { variants: 2, outcome: 'dual-structural', reason };
}

function widthRangeEvidence(
	reason: string,
	switchWidth: number,
	middles: ReadonlyArray< { key: string; minWidth: number; maxWidth: number } >
): ResponsiveVariantEvidence {
	return {
		variants: 2 + middles.length,
		outcome: 'dual-structural',
		reason,
		widthRanges: [
			{ document: 'mobile', maxWidth: switchWidth },
			...middles.map( middle => ( { document: middle.key, minWidth: middle.minWidth, maxWidth: middle.maxWidth } ) ),
			{ document: 'desktop', minWidth: ( middles.at( -1 )?.maxWidth ?? switchWidth ) + 1 },
		],
	};
}

function missingBodyEvidence( reason: string ): ResponsiveVariantEvidence {
	return {
		variants: 1,
		outcome: 'collapsed-equivalent',
		reason,
	};
}

/**
 * One analysis of a pair. A phone-only body class is decided before structure.
 * A missing body is not a second document. The merge or projection is kept so
 * rendering the same pair does not analyze it again.
 */
function resolveResponsivePair(
	desktopHtml: string,
	mobileHtml: string,
	switchWidth: number,
	role: ResponsivePairRole,
	readLinkedStylesheet?: LinkedStylesheetReader
): ResolvedResponsivePair {
	const gate = mobileBodyClassGatesDesktopCss(
		desktopHtml,
		mobileHtml,
		styleBlocks( desktopHtml ).join( '\n' )
	);
	const desktopBody = documentElement( desktopHtml, 'body' )?.content;
	const mobileBody = documentElement( mobileHtml, 'body' )?.content;
	const pairHtml = desktopHtml + mobileHtml;
	const rootClasses = ( html: string ) => ( readDocument( html )( 'body' ).attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean ).sort().join( ' ' );
	let merge: ViewportTreeReconciliation | undefined;
	const fieldsCompatible = compatibleRangeFields( [ desktopHtml, mobileHtml ] ) && compatibleEmbeddedDocumentFrames( desktopHtml, mobileHtml );
	const decision = decideResponsiveStrategy( 'pair', {
		gate,
		missingBody: desktopBody === undefined || mobileBody === undefined,
		get nativeEffects() { return /data-blocks-engine-capture-native-effects=/.test( pairHtml ); },
		get rootStateInteractions() {
			// A listbox trigger replays without ancestor bindings (static-dialogs.ts).
			const disclosure = ( html: string ) => readDocument( html )( '[aria-expanded]:not([aria-haspopup="listbox" i])' ).length > 0;
			return rootClasses( desktopHtml ) !== rootClasses( mobileHtml ) &&
				( /data-blocks-engine-capture-dialog-ancestor-state=/.test( pairHtml ) || disclosure( desktopHtml ) || disclosure( mobileHtml ) );
		},
		get nativeInlineCascade() { return requiresNativeInlineCascade( desktopHtml, mobileHtml ); },
		get equivalent() { return fieldsCompatible && responsiveBodySignature( desktopBody!, pairHtml ) === responsiveBodySignature( mobileBody!, pairHtml ); },
		get reconciled() {
			if ( ! fieldsCompatible ) return undefined;
			// Correspondence is evidence about the pair that ships, not the raw tree.
			// Content correspondence would also discard the phone id and its label.
			let preserveFieldIds: ReadonlySet< string > | undefined;
			return merge ??= identitySubsetMerge( desktopHtml, mobileHtml, switchWidth, undefined,
				( _reason, preserve ) => { preserveFieldIds = preserve; }, undefined, readLinkedStylesheet ) ??
				( role === 'emitted' ? correspondenceMerge( desktopHtml, mobileHtml, switchWidth, preserveFieldIds ) : undefined );
		},
	} );
	switch ( decision.strategy ) {
		case 'missing-body': return { dual: false, evidence: missingBodyEvidence( decision.reason ) };
		case 'structural-dual': return { gate, dual: true, evidence: dualStructuralEvidence( decision.reason ) };
		case 'identity-subset': return { dual: false, merge, evidence: identitySubsetEvidence( desktopHtml, mobileHtml, merge!, decision.reason ) };
		case 'raw-collapse': {
			const projection = equivalentInlineProjection( desktopHtml, mobileHtml, switchWidth );
			return { dual: false, projection, evidence: equivalentEvidence( desktopHtml, mobileHtml, projection, decision.reason ) };
		}
	}
}

/**
 * Stylesheet content visible to the responsive assembly. Style blocks the
 * capture generated itself (fluid and viewport-class rules) are not source styles: the
 * collapse compares what the source served to each viewport, and viewport
 * scoping must never narrow a rule that carries its own media conditions.
 */
function isWidthConditionedCaptureStyle( attributes: string ): boolean {
	return FLUID_RULES_STYLE_ATTRIBUTE.test( attributes ) || attributes.includes( VIEWPORT_CLASS_RULES_ATTRIBUTE );
}

function styleBlocks( html: string ): string[] {
	return [ ...html.matchAll( /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi ) ]
		.filter( ( match ) => ! isWidthConditionedCaptureStyle( match[ 1 ] ) )
		.map( ( match ) => match[ 2 ].trim() );
}

/**
 * Stylesheet content present in both captures. A stylesheet keyed here must
 * survive assembly unscoped rather than being narrowed to whichever viewport's
 * copy happens to be kept, because the source served it to both.
 */
class SharedStyles extends Set< string > {
	readonly desktop = new Map< string, Array< { common: boolean; css: string } > >();
	readonly mobile = new Map< string, string >();
}

function sharedStyleContents( desktopHtml: string, mobileHtml: string ): SharedStyles {
	const desktop = styleBlocks( desktopHtml );
	const mobile = styleBlocks( mobileHtml );
	const layout = ( html: string ): string => {
		const $ = cheerio.load( html );
		return $( 'head style,head link[rel~="stylesheet" i]' ).toArray().map( node => {
			const sheet = $( node );
			return sheet.is( 'style' ) ? `style:${ JSON.stringify( sheet.attr() ) }` : $.html( node );
		} ).join( '\n' );
	};
	const shared = new SharedStyles( mobile.filter( block => desktop.includes( block ) ) );
	// Pair only aligned source sheets. Moving rules between unrelated sheets
	// would lose the cascade information this optimization relies on.
	if ( desktop.length !== mobile.length || layout( desktopHtml ) !== layout( mobileHtml ) ) return shared;
	// Promoting a common rule from a later sheet could move it before the
	// preceding sheet's replay. Optimize one differing counterpart at a time;
	// multiple differing sheets retain the established viewport-only cascade.
	if ( mobile.filter( block => ! shared.has( block ) ).length !== 1 ) return shared;
	for ( let index = 0; index < mobile.length; index++ ) {
		if ( shared.has( mobile[ index ] ) ) continue;
		const projection = projectStylesheet( () => {
			const base = parseCss( desktop[ index ] );
			const phone = parseCss( mobile[ index ] );
			// Compare whole top-level nodes, including conditional blocks, font
			// faces and keyframes. Never split a block or promote order-sensitive
			// imports, layer declarations/blocks or charset declarations.
			let orderSensitive = false;
			for ( const sheet of [ base, phone ] ) sheet.walkAtRules( rule => {
				if ( /^(?:import|layer|charset)$/i.test( rule.name ) ) orderSensitive = true;
			} );
			if ( orderSensitive ) return;
			const keys = base.nodes.map( node => node.toString() );
			const phoneKeys = phone.nodes.map( node => node.toString() );
			// Duplicate keys and reordered common nodes cannot be identified by
			// content alone. Fall back rather than promote the wrong occurrence.
			if ( new Set( keys ).size !== keys.length || new Set( phoneKeys ).size !== phoneKeys.length ) return;
			let previous = -1;
			for ( const key of phoneKeys ) {
				const position = keys.indexOf( key );
				if ( position === -1 ) continue;
				if ( position < previous ) return;
				previous = position;
			}
			const retained = new Set< string >();
			let lastCommon = -1;
			let changed = false;
			for ( const node of [ ...phone.nodes ] ) {
				const key = node.toString();
				const position = keys.indexOf( key );
				// Once a delta has appeared, replay later common rules too: even
				// different selectors can match the same node, and shorthands,
				// custom properties and !important make property guesses unsafe.
				if ( ! changed && position > lastCommon ) {
					lastCommon = position;
					retained.add( key );
					node.remove();
				} else changed = true;
			}
			if ( retained.size === 0 ) return;
			const runs: Array< { common: boolean; css: string } > = [];
			for ( const node of base.nodes ) {
				const common = retained.has( node.toString() );
				const last = runs.at( -1 );
				if ( last?.common === common ) last.css += node.toString();
				else runs.push( { common, css: node.toString() } );
			}
			return { runs, delta: phone.toString() };
		} );
		if ( ! projection ) continue;
		shared.desktop.set( desktop[ index ], projection.runs );
		shared.mobile.set( mobile[ index ], projection.delta );
	}
	return shared;
}

function responsiveMobileStyles(
	mobileHtml: string,
	scope?: string,
	switchWidth: number = DEFAULT_SWITCH_WIDTH,
	skip: ReadonlySet< string > = new Set(),
	classAliases: ReadonlyMap<string, string> = new Map(),
	onUnparseable?: UnparseableStylesheetSink,
	retainedClassTokens: ReadonlySet<string> = new Set(),
	/** A middle range's own media, and every emitted document class. Default: the phone side of the switch. */
	range: { media?: string; documentClasses?: readonly string[] } = {}
): string {
	return learnedStyles( mobileHtml ) +
		mobileStyleSheets( mobileHtml, scope, switchWidth, skip, classAliases, onUnparseable, retainedClassTokens, range ).join( '' );
}

/**
 * Learned rules already carry their width conditions and document-specific
 * identities. Keep them intact alongside the scoped source styles.
 */
function learnedStyles( mobileHtml: string ): string {
	return [ ...mobileHtml.matchAll( /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi ) ]
		.filter( match => isWidthConditionedCaptureStyle( match[ 1 ] ?? '' ) )
		.map( match => match[ 0 ] )
		.join( '' );
}

/** The phone replay of each of the document's `styleBlocks`, in order; empty where the shipped copy already serves the phone. */
function mobileStyleSheets(
	mobileHtml: string,
	scope: string | undefined,
	switchWidth: number,
	skip: ReadonlySet< string >,
	classAliases: ReadonlyMap<string, string> = new Map(),
	onUnparseable?: UnparseableStylesheetSink,
	retainedClassTokens: ReadonlySet<string> = new Set(),
	range: { media?: string; documentClasses?: readonly string[] } = {}
): string[] {
	const media = range.media ?? `(max-width:${ switchWidth }px)`;
	const documentClasses = range.documentClasses ?? [ DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS ];
	const mobileBodyAttributes = bodyAttributes( mobileHtml );
	const rootClasses = (
		cheerio.load( `<body${ mobileBodyAttributes }></body>` )( 'body' ).attr( 'class' ) ?? ''
	)
		.split( /\s+/ )
		.filter( Boolean );
	return styleBlocks( mobileHtml )
		.map(
			( original ) => {
				if ( original === '' || ( skip.has( original ) && classAliases.size === 0 ) ) return '';
				// Byte-identical counterparts have no raw delta, but aliasing can
				// still change individual selectors in their phone replay.
				const delta = ( skip instanceof SharedStyles ? skip.mobile.get( original ) : undefined ) ??
					( skip.has( original ) ? '' : undefined );
				// Common rules whose selector spelling changes still need a phone
				// copy. Select before aliasing, retaining their original source order.
				const selected = delta !== undefined && classAliases.size > 0
					? projectStylesheet( () => {
						const rules = parseCss( original );
						const deltaKeys = new Set( parseCss( delta ).nodes.map( node => node.toString() ) );
						// A common rule already reaches retained tokens unscoped; only
						// the phone-only delta needs them beside their alias.
						for ( const node of [ ...rules.nodes ] ) {
							const css = node.toString();
							const aliased = aliasResponsiveClasses( css, classAliases, deltaKeys.has( css ) ? retainedClassTokens : undefined );
							if ( aliased === css && ! deltaKeys.has( css ) ) node.remove();
							else if ( aliased !== css ) node.replaceWith( parseCss( aliased ).nodes );
						}
						return rules.toString();
					}, onUnparseable ) ?? original
					: undefined;
				const style = selected ?? aliasResponsiveClasses( delta ?? original, classAliases, retainedClassTokens );
				if ( ! style.trim() ) return '';
				const projected = scope ? projectStylesheet( () => scopeCss( style, { scope, rootClasses: [ ...rootClasses, ...documentClasses ] } ), onUnparseable ) : style;
				return projected === undefined ? '' : `<style media="${ media }">${ projected }</style>`;
			}
		);
}

/**
 * Put each phone replay where the phone document had it. A stylesheet both
 * captures share ships once, in place, so a replay appended after it would beat
 * shared rules that follow it in the source cascade. Each replay goes before
 * the next shared head stylesheet instead, and the rest close the head.
 * `project` rewrites the shipped document without reaching the replays.
 */
function withMobileStyleReplay(
	html: string,
	mobileHtml: string,
	replays: readonly string[],
	shared: ReadonlySet< string >,
	project: ( html: string ) => string = ( document ) => document
): string {
	const SHEET = /<style\b([^>]*)>([\s\S]*?)<\/style\s*>|<link\b[^>]*>/gi;
	const linkKey = ( tag: string ): string | undefined => {
		const link = cheerio.load( tag )( 'link[rel~="stylesheet" i]' );
		const href = link.attr( 'href' );
		return href === undefined ? undefined : `link:${ link.attr( 'media' ) ?? '' }:${ href }`;
	};
	const key = ( match: RegExpMatchArray ): string | undefined =>
		match[ 2 ] === undefined ? linkKey( match[ 0 ] ) : shared.has( match[ 2 ].trim() ) ? `style:${ match[ 2 ].trim() }` : undefined;
	const head = documentElement( html, 'head' );
	const anchors = [ ...( head?.content ?? '' ).matchAll( SHEET ) ].map( match => ( { key: key( match ), at: match.index } ) );
	const placed: Array< { at: number; css: string } > = [];
	let pending = '';
	let cursor = 0;
	let sheet = 0;
	for ( const match of mobileHtml.matchAll( SHEET ) ) {
		const identity = key( match );
		const next = identity === undefined ? -1 : anchors.findIndex( ( anchor, index ) => index >= cursor && anchor.key === identity );
		if ( next >= 0 ) {
			if ( pending ) placed.push( { at: anchors[ next ].at, css: pending } );
			pending = '';
			cursor = next + 1;
		}
		if ( match[ 2 ] !== undefined && ! isWidthConditionedCaptureStyle( match[ 1 ] ) ) pending += replays[ sheet++ ] ?? '';
	}
	const marker = ( index: number ): string => `<!--phone replay ${ index }-->`;
	let content = head?.content ?? '';
	for ( let index = placed.length - 1; index >= 0; index-- ) {
		content = content.slice( 0, placed[ index ].at ) + marker( index ) + content.slice( placed[ index ].at );
	}
	let result = project( placed.length ? replaceDocumentElement( html, 'head', ( { open, close } ) => `${ open }${ content }${ close }` ) : html );
	placed.forEach( ( { css }, index ) => {
		result = result.replace( marker( index ), () => css );
	} );
	return insertBeforeHeadClose( result, learnedStyles( mobileHtml ) + pending );
}

function scopedStyles(
	html: string,
	media: string | undefined,
	skip: ReadonlySet< string > = new Set(),
	movedBodyClasses: ReadonlyMap<string, string> = new Map(),
	onUnparseable?: UnparseableStylesheetSink,
	documentClasses?: readonly string[]
): string {
	return html.replace(
		/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi,
		( match, attributes: string, css: string ) => {
			if ( movedBodyClasses.size ) {
				// An unparseable stylesheet is reported and kept as authored.
				const projected = projectStylesheet( () => projectResponsiveBodyClassCss( css, movedBodyClasses, false, documentClasses ), onUnparseable );
				if ( projected !== undefined ) {
					css = projected;
					match = `<style${ attributes }>${ css }</style>`;
				}
			}
			if ( media === undefined ) return match;
			// Capture-generated rules carry their own media conditions and are
			// width-independent by construction; narrowing them to one side of
			// the switch would strand the other regime's rule.
			if ( isWidthConditionedCaptureStyle( attributes ) ) return match;
			const runs = skip instanceof SharedStyles ? skip.desktop.get( css.trim() ) : undefined;
			if ( runs ) {
				return runs.map( run =>
					run.common ? `<style${ attributes }>${ run.css }</style>` : scopedStyles( `<style${ attributes }>${ run.css }</style>`, media )
				).join( '' );
			}
			if ( skip.has( css.trim() ) ) return `<style${ attributes }>${ css }</style>`;
			const existingMedia = /\bmedia\s*=\s*(["'])(.*?)\1/i.exec( attributes );
			if ( ! existingMedia ) return `<style${ attributes } media="${ media }">${ css }</style>`;
			const combined = combineMediaQueries( media, existingMedia[ 2 ]! );
			// Independent gates preserve whole-query negation, including query lists.
			if ( combined === undefined ) return `<style${ attributes }>@media ${ media }{${ css }}</style>`;
			const scopedAttributes = attributes.replace(
				existingMedia[ 0 ],
				`media=${ existingMedia[ 1 ] }${ combined }${ existingMedia[ 1 ] }`
			);
			return `<style${ scopedAttributes }>${ css }</style>`;
		}
	);
}

function responsiveBodySignature( body: string, stylesHtml: string ): string {
	// A styled state token changes rendering even when the element tree agrees.
	// Ignore unstyled runtime markers, but send presentation differences through
	// correspondence so each viewport keeps its captured classes.
	const styledClasses = new Set( [ ...styleBlocks( stylesHtml ).join( '' ).matchAll( /\.(-?[_a-zA-Z][\w-]*)/g ) ].map( match => match[ 1 ] as string ) );
	const $ = cheerio.load( `<body>${ body }</body>` );
	// Keep each owner at its authored position, but none of its private tree.
	$( RUNTIME_OWNER_SELECTOR ).each( ( _, element ) => {
		if ( ! isElementNode( element ) ) return;
		const node = $( element );
		const identity = RUNTIME_OWNER_ATTRIBUTES.map( attribute => node.attr( attribute ) ?? '' );
		node.empty();
		for ( const attribute of Object.keys( element.attribs ) ) node.removeAttr( attribute );
		for ( const [ index, attribute ] of RUNTIME_OWNER_ATTRIBUTES.entries() ) {
			if ( identity[ index ] ) node.attr( attribute, identity[ index ] );
		}
	} );
	$( 'script,style,noscript,iframe' ).remove();
	// Consent managers lay out their own chrome per viewport; it is not the page.
	$( 'body *' )
		.filter( ( _index, element ) => $( element ).is( CONSENT_OVERLAY_DIALOG_SELECTOR ) || CONSENT_VENDOR_RE.test( `${ $( element ).attr( 'id' ) ?? '' } ${ $( element ).attr( 'class' ) ?? '' }` ) )
		.filter( ( _index, element ) => isConsentOverlayRoot( {
			tag: element.tagName,
			id: $( element ).attr( 'id' ) ?? '',
			className: $( element ).attr( 'class' ) ?? '',
			role: $( element ).attr( 'role' ) ?? null,
			ariaModal: $( element ).attr( 'aria-modal' ) === 'true',
			ariaLabel: $( element ).attr( 'aria-label' ) ?? null,
			text: $( element ).text().slice( 0, 4000 ),
		} ) )
		.remove();
	$( '[id]' ).each( ( _index, element ) => {
		if ( isYuiRuntimeId( $( element ).attr( 'id' ) ?? '' ) ) $( element ).remove();
	} );
	$( 'svg,map,area,picture,source,img,canvas,slot' ).remove();
	$( '*' )
		.contents()
		.each( ( _index, child ) => {
			if ( child.type === 'comment' ) $( child ).remove();
		} );
	$( '*' ).each( ( _index, element ) => {
		const node = $( element );
		for ( const attribute of Object.keys( 'attribs' in element ? element.attribs : {} ) ) {
			if ( attribute === 'class' ) {
				const tokens = ( node.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( token => styledClasses.has( token ) ).sort();
				if ( tokens.length ) node.attr( 'class', tokens.join( ' ' ) );
				else node.removeAttr( 'class' );
			} else if ( ! STRUCTURAL_SIGNATURE_ATTRIBUTES.has( attribute ) ) node.removeAttr( attribute );
		}
		for ( const attribute of [ 'id', 'name' ] ) {
			const value = node.attr( attribute );
			if ( value && isUnstableResponsiveId( value ) ) node.removeAttr( attribute );
		}
		// Hydration can write an anchor's resolved .href back to its attribute
		// in only one viewport. URL-equivalent spellings are not a second
		// document (host casing, default ports, an empty root path). Compare
		// them canonically in this private signature, never in the shipped DOM.
		// Without a document base, relative and scheme-relative references must
		// stay literal. Do not use route-key normalization: /path and /path/,
		// query strings and fragments can name genuinely different destinations.
		for ( const attribute of [ 'href', 'action' ] ) {
			const value = node.attr( attribute );
			if ( ! value || ! /^https?:\/\//i.test( value ) ) continue;
			try {
				node.attr( attribute, new URL( value ).href );
			} catch {
				// Invalid source references still compare by their authored bytes.
			}
		}
		if ( node.is( 'form,iframe' ) ) {
			for ( const attribute of [ 'id', 'name', 'target' ] ) {
				const value = node.attr( attribute );
				if ( value && /(?:target|frame)[-_]?\d{6,}$/i.test( value ) )
					node.attr( attribute, 'capture-target' );
			}
		}
	} );
	let removedEmptyMount = true;
	while ( removedEmptyMount ) {
		removedEmptyMount = false;
		$( 'div,span' ).each( ( _index, element ) => {
			const node = $( element );
			if (
				Object.keys( 'attribs' in element ? element.attribs : {} ).length === 0 &&
				node.children().length === 0 &&
				node.text().trim() === ''
			) {
				node.remove();
				removedEmptyMount = true;
			}
		} );
	}
	$( '*' )
		.contents()
		.each( ( _index, child ) => {
			if ( child.type === 'text' ) child.data = '';
		} );
	return ( $( 'body' ).html() ?? '' ).replace( />\s+</g, '><' ).replace( /\s+/g, ' ' ).trim();
}
