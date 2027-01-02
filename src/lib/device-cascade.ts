import type * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { Rule } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { parseCss, parseSelectorList } from './css-scope.js';
import { addInherited, addStatements, emptyStatements, statesNothingNew, withoutRoots, type Statements } from './device-initial-values.js';
import { deviceSelector, elementShape, type ElementShape } from './device-selector.js';
import type { LinkedStylesheetReader } from './responsive-stylesheets.js';
import { inlineDeclarations } from './viewport-correspondence.js';

/**
 * Whether an element keeps its cascade when it moves to another tree.
 *
 * A merged tree gives each device its own classes and inline styles, so a rule
 * that names one element by its classes reaches it as before. A rule that also
 * reads the element's tag, id, attributes, ancestors or siblings may not. This
 * module compares, for one device, the rules that reach each element in the
 * device's own document and in the merged tree, and says which declarations
 * must be restated inline, or that the two cannot be made equal. Match only
 * the compared elements, but in their full tree context. Each source owns
 * its compiled rules and can reuse element matches until its tree changes.
 */

interface Declared { property: string; value: string; important: boolean }
interface StyleRule {
	/** What a parsed tree can match; undefined when it cannot tell. */
	selector: string | undefined;
	matcher: ReturnType< typeof deviceSelector >;
	/** Reads more than the classes of the element itself. */
	sensitive: boolean;
	/** Pseudo-element and dynamic state the declarations wait for. */
	state: string;
	conditional: boolean;
	declarations: Declared[];
	precedence: number[];
	/** The precedence left in the export, which takes the weight of what names the page's root. */
	exported: number[];
	order: number;
	text: string;
	/** The classes and ids it selects: a rule that names none of a component's cannot single it out. */
	names: string[];
}
export type DeviceStyles = StyleRule[];
/** What the sheets behind the rules state about properties a reset can name. */
const statementsOf = new WeakMap< DeviceStyles, Statements >();

interface SourceMatches {
	queries: Map< StyleRule, WeakMap< Element, boolean > >;
	legacyQueries: Map< StyleRule, Set< AnyNode > >;
	tests: Map< StyleRule, WeakMap< Element, boolean > >;
}
const sourceMatches = new WeakMap< cheerio.CheerioAPI, SourceMatches >();

/** Only source trees are reused. Call after initial pruning or after a lasting edit. */
export function resetDeviceMatches( $: cheerio.CheerioAPI ): void {
	sourceMatches.set( $, { queries: new Map(), legacyQueries: new Map(), tests: new Map() } );
}

/** States css-select cannot see; they are compared by name instead. */
const DYNAMIC = /^:(?:hover|focus|active|visited|focus-within|focus-visible|target|link|any-link|autofill|fullscreen|placeholder-shown|user-invalid|user-valid|invalid|valid|in-range|out-of-range|modal|popover-open|open|playing|paused|defined|active-view-transition(?:-type)?|-[\w-]+)$/i;
const PSEUDO_ELEMENT = /^(?:::|:(?:before|after|first-line|first-letter)$)/i;
const INHERITED = /^(?:--|color$|cursor$|direction$|font(?:-|$)|letter-spacing$|line-height$|list-style|pointer-events$|quotes$|tab-size$|text-(?:align|indent|transform|shadow|rendering|underline|anchor|wrap)|visibility$|white-space|word-|overflow-wrap$|hyphens$|orphans$|widows$|writing-mode$|-webkit-(?:font|text)|fill|stroke|caption-side$|border-collapse$|border-spacing$|empty-cells$)/;

/** Read a device document's rules; undefined when a linked sheet was not captured. */
export function deviceStyles( $: cheerio.CheerioAPI, read: LinkedStylesheetReader | undefined ): DeviceStyles | undefined {
	const rules: DeviceStyles = [], statements = emptyStatements();
	statementsOf.set( rules, statements );
	const rootNames = new Set( ( $( 'html,body' ).toArray() as Element[] ).flatMap( ( { attribs } ) => [ attribs.id ?? '', ...( attribs.class ?? '' ).split( /\s+/ ) ] ).filter( Boolean ) );
	for ( const node of $( '[style*="inherit" i]' ).toArray() as Element[] ) addInherited( statements, inlineOf( node.attribs.style ?? '' ) );
	for ( const node of $( 'style,link[rel~="stylesheet"]' ).toArray() as Element[] ) {
		const css = node.tagName === 'style' ? $( node ).text() : read?.( node.attribs.href ?? '' );
		if ( css === undefined ) return undefined;
		const media = ( node.attribs.media ?? '' ).trim().toLowerCase();
		let root;
		try { root = parseCss( css ); } catch { statements.incomplete = true; continue; } // Browsers and the assembly both skip an unparseable sheet.
		const orders = new Map< Rule, number >();
		root.walkRules( rule => {
			orders.set( rule, rules.length );
			let conditional = media !== '' && media !== 'all', keyframe = false, nested = false;
			for ( let parent = rule.parent; parent && parent.type !== 'root'; parent = parent.parent as typeof parent ) {
				if ( parent.type === 'rule' ) nested = true;
				else if ( parent.type === 'atrule' ) {
					const { name, params } = parent as unknown as { name: string; params: string };
					if ( /keyframes$/i.test( name ) ) keyframe = true;
					else if ( ! ( name === 'media' && /^\s*(?:all|screen)\s*$/i.test( params ) ) ) conditional = true;
				}
			}
			if ( keyframe ) return;
			const declarations = ( rule as Rule ).nodes.flatMap( child => child.type === 'decl' ? [ { property: child.prop.startsWith( '--' ) ? child.prop : child.prop.toLowerCase(), value: child.value, important: Boolean( child.important ) } ] : [] );
			// `:-webkit-any()` is `:is()`; css-select reads neither it nor `:lang()`.
			const parsed = parseSelectorList( rule.selector.replace( /:-webkit-any\(/gi, ':is(' ).replace( /:lang\(([\w-]+)\)/gi, ':where([lang|="$1"],[lang|="$1"] *)' ) );
			if ( ! declarations.length || ! parsed || /:-moz-/i.test( rule.selector ) ) return;
			for ( const selector of parsed.nodes ) {
				// Selects a shadow root's host, which no captured element is.
				if ( /^\s*:host\b/i.test( selector.toString() ) ) continue;
				const names: string[] = [];
				selector.walk( node => { if ( node.type === 'class' || node.type === 'id' || ( node.type === 'attribute' && [ 'class', 'id' ].includes( node.attribute ) ) ) names.push( node.value ?? '' ); } );
				const rank = specificity( selector );
				const cleaned = nested || ! rank ? undefined : cleanSelector( selector );
				rules.push( { selector: cleaned?.selector, matcher: deviceSelector( cleaned?.selector ), sensitive: cleaned?.sensitive ?? true, state: cleaned?.state ?? '', conditional, declarations, precedence: rank ?? [], exported: rank && specificity( withoutRoots( selector, rootNames ) ) || rank || [], order: rules.length, text: selector.toString(), names } );
			}
		} );
		addStatements( statements, root, specificity, rule => orders.get( rule ) ?? 0, rootNames );
	}
	return rules;
}

/** Selector specificity, or undefined when it depends on more than its parts. */
function specificity( selector: selectorParser.Selector ): number[] | undefined {
	const counts = [ 0, 0, 0 ];
	for ( const part of selector.nodes ) {
		if ( part.type === 'id' ) counts[ 0 ]++;
		else if ( part.type === 'class' || part.type === 'attribute' ) counts[ 1 ]++;
		else if ( part.type === 'tag' ) counts[ 2 ]++;
		else if ( part.type === 'nesting' ) return undefined;
		else if ( part.type === 'pseudo' ) {
			const name = part.value.toLowerCase();
			// `:lang()` counts like a class; it is read as this list.
			if ( /^:where\(\[lang\|="[\w-]+"\],\[lang\|="[\w-]+"\] \*\)$/.test( part.toString().trim() ) ) counts[ 1 ]++;
			if ( name === ':where' ) continue;
			if ( /^:(?:is|not|has|matches|-webkit-any|-moz-any)$/.test( name ) ) {
				const nested = part.nodes.map( specificity );
				if ( nested.some( value => ! value ) ) return undefined;
				( nested as number[][] ).sort( compareSpecificity ).at( -1 )?.forEach( ( value, index ) => { counts[ index ] += value; } );
			} else if ( / of /i.test( part.toString() ) ) return undefined;
			else counts[ PSEUDO_ELEMENT.test( name ) ? 2 : 1 ]++;
		}
	}
	return counts;
}
const compareSpecificity = ( a: number[], b: number[] ): number => a[ 0 ]! - b[ 0 ]! || a[ 1 ]! - b[ 1 ]! || a[ 2 ]! - b[ 2 ]!;

/** Reads nothing of an element but its classes, which each device keeps, and the page's language. */
const ownClassesOnly = ( node: selectorParser.Node ): boolean => node.type === 'class' || node.type === 'comment' || node.toString().startsWith( ':where([lang|=' ) ||
	node.type === 'pseudo' && /^:(?:is|not|where)$/i.test( node.value ) && node.nodes.every( selector => selector.nodes.every( ownClassesOnly ) );

/** Waits for a state of the page, by itself or in what it negates. */
const stateful = ( node: selectorParser.Pseudo ): boolean => {
	let found = DYNAMIC.test( node.value );
	for ( const selector of node.nodes ) selector.walkPseudos( inner => { if ( DYNAMIC.test( inner.value ) ) found = true; } );
	return found;
};

/** Split a selector into what a parsed tree can match and the state it waits for. */
function cleanSelector( source: selectorParser.Selector ): { selector: string; state: string; sensitive: boolean } {
	const selector = source.clone() as selectorParser.Selector;
	const states: string[] = [];
	let sensitive = false;
	for ( const node of [ ...selector.nodes ] ) {
		if ( node.type === 'pseudo' && ( PSEUDO_ELEMENT.test( node.value ) || stateful( node ) ) ) {
			// The state of an ancestor is not the element's own state.
			const outside = selector.nodes.slice( selector.index( node ) ).filter( other => other.type === 'combinator' ).length;
			states.push( `${ outside }${ node.toString().trim() }` );
			const previous = node.prev(), next = node.next();
			if ( ( ! previous || previous.type === 'combinator' ) && ( ! next || next.type === 'combinator' ) ) node.replaceWith( selectorParser.universal() );
			else node.remove();
			continue;
		}
		if ( ! ownClassesOnly( node ) ) sensitive = true;
	}
	return { selector: selector.toString().trim() || '*', state: states.join( '' ), sensitive };
}

/** `left` sets everything `right` does. */
const covers = ( left: string, right: string ): boolean => left === right || left === 'all' && ! right.startsWith( '--' ) || ! right.startsWith( '--' ) && (
	right.startsWith( `${ left }-` ) ||
	( left === 'grid-area' && /^grid-(?:row|column)/.test( right ) ) ||
	( left === 'inset' && /^(?:top|right|bottom|left)$/.test( right ) ) ||
	( left === 'flex-flow' && /^flex-(?:direction|wrap)$/.test( right ) ) ||
	( left === 'font' && right === 'line-height' ) ||
	( left === 'gap' && /^(?:row|column)-gap$/.test( right ) ) ||
	( left === 'place-self' && /^(?:align|justify)-self$/.test( right ) ) );
const touches = ( left: string, right: string ): boolean => covers( left, right ) || covers( right, left ) ||
	/^(?:margin|padding|inset|top|right|bottom|left|border)/.test( left ) && left.split( '-' )[ 0 ] === right.split( '-' )[ 0 ] && left.includes( '-inline' ) !== right.includes( '-inline' );

const inlineOf = ( style: string ): Declared[] => inlineDeclarations( style ).map( text => {
	const at = text.indexOf( ':' ), value = text.slice( at + 1 ).trim(), property = text.slice( 0, at ).trim();
	return { property: property.startsWith( '--' ) ? property : property.toLowerCase(), value: value.replace( /\s*!\s*important\s*$/i, '' ), important: /!\s*important\s*$/i.test( value ) };
} );

const defaultDisplay = ( { tagName }: Element ): string => tagName === 'span' || tagName.includes( '-' ) ? 'inline' : /^(?:div|section|article|p)$/.test( tagName ) ? 'block' : tagName;
/** The space a tag puts above and below itself. */
const defaultMargin = ( { tagName }: Element ): string => tagName === 'p' ? '1em' : '0';

const outranks = ( left: StyleRule, leftImportant: boolean, right: StyleRule, rightImportant: boolean ): boolean =>
	leftImportant !== rightImportant ? leftImportant : ( compareSpecificity( left.precedence, right.precedence ) || left.order - right.order ) > 0;

/** The old .is() and whole-document queries use different scope contexts. */
function matchesElement( cache: Map< StyleRule, WeakMap< Element, boolean > > | undefined, rule: StyleRule, shape: ElementShape, test: () => boolean ): boolean {
	if ( ! cache ) return test();
	let matches = cache.get( rule );
	if ( ! matches ) cache.set( rule, matches = new WeakMap() );
	let value = matches.get( shape.node );
	if ( value === undefined ) { value = test(); matches.set( shape.node, value ); }
	return value;
}

function elementTest( $: cheerio.CheerioAPI, rule: StyleRule, shape: ElementShape ): boolean | undefined {
	const matcher = rule.matcher( $, false );
	if ( 'unreadable' in matcher ) return undefined;
	return matchesElement( sourceMatches.get( $ )?.tests, rule, shape, () => 'legacy' in matcher
		? $( shape.node ).is( rule.selector! )
		: matcher.requires( shape ) && matcher.test( shape, $._root ) );
}

/** Test only the compared elements, still attached to their document so ancestors and siblings count. */
function documentTests( $: cheerio.CheerioAPI, index: Map< Element, number > ) {
	const root = $._root, cache = sourceMatches.get( $ );
	const shapes = [ ...index ].flatMap( ( [ node, position ] ) => {
		// A freshly parsed replacement need not have been inserted, e.g. if the
		// placeholder was in a context the HTML parser discarded.
		let ancestor: AnyNode | null = node;
		while ( ancestor && ancestor !== root ) ancestor = ancestor.parent;
		return ancestor === root ? [ { shape: elementShape( node ), position } ] : [];
	} );
	return ( rule: StyleRule ): number[] | undefined => {
		const matcher = rule.matcher( $, true );
		if ( 'unreadable' in matcher ) return undefined;
		if ( 'legacy' in matcher ) {
			let found = cache?.legacyQueries.get( rule );
			if ( ! found ) {
				found = new Set( $( rule.selector! ).toArray() );
				cache?.legacyQueries.set( rule, found );
			}
			const positions: number[] = [];
			for ( const [ node, position ] of index ) if ( found.has( node ) ) positions.push( position );
			return positions;
		}
		const found: number[] = [];
		for ( const { shape, position } of shapes ) if ( matcher.requires( shape ) && matchesElement( cache?.queries, rule, shape, () => matcher.test( shape, root ) ) ) found.push( position );
		return found;
	};
}

export interface ComparedElement {
	/** The element in the device's own document; undefined for a wrapper the device does not have. */
	own: Element | undefined;
	/** The element as the merged tree gives it to the device. */
	merged: Element;
	/** The inline style the merged tree gives it on this device. */
	style: string;
}

/**
 * The inline styles that give every element its own cascade back, by position
 * in `elements`, or why some element cannot get it back.
 */
export function restoredCascade( styles: DeviceStyles, own: cheerio.CheerioAPI, merged: cheerio.CheerioAPI, elements: ComparedElement[] ): Map< number, string > | string {
	const names = new Set< string >();
	for ( const { own: a, merged: b } of elements ) for ( const node of [ a, b ] ) if ( node ) {
		for ( const token of ( node.attribs.class ?? '' ).split( /\s+/ ) ) if ( token ) names.add( token );
		if ( node.attribs.id ) names.add( node.attribs.id );
	}
	const lost = elements.map( (): StyleRule[] => [] ), gained = elements.map( (): StyleRule[] => [] ), kept = elements.map( (): StyleRule[] => [] );
	const ownIndex = new Map( elements.flatMap( ( { own: node }, index ) => node ? [ [ node, index ] as const ] : [] ) );
	const mergedIndex = new Map( elements.map( ( { merged: node }, index ) => [ node, index ] ) );
	const ownTests = documentTests( own, ownIndex ), mergedTests = documentTests( merged, mergedIndex );
	const statements = statementsOf.get( styles );
	for ( const rule of styles ) {
		if ( ! rule.sensitive ) continue;
		let before, after;
		try {
			before = ownTests( rule );
			if ( before ) after = mergedTests( rule );
		} catch { /* Unreadable here: below. */ }
		if ( ! before || ! after ) {
			if ( rule.names.some( name => names.has( name ) ) ) return `cannot match ${ rule.text }`;
			continue;
		}
		if ( ! before.length && ! after.length ) continue;
		const keptPositions = new Set( after );
		for ( const index of before ) ( keptPositions.delete( index ) ? kept : lost )[ index ]!.push( rule );
		for ( const index of keptPositions ) gained[ index ]!.push( rule );
	}
	const restored = new Map< number, string >();
	// A reset is ignored only where the new tags cost no element anything else.
	let ignored: string | undefined, restates = false;
	for ( const [ index, element ] of elements.entries() ) {
		if ( ! element.own ) {
			// A wrapper without a box only passes on what its children inherit.
			const passed = [ ...new Set( [ ...kept[ index ]!, ...gained[ index ]! ].flatMap( rule => rule.declarations ).filter( ( { property } ) => INHERITED.test( property ) ).map( ( { property } ) => property ) ) ];
			if ( passed.length ) restored.set( index, passed.map( property => `${ property }:inherit!important` ).join( ';' ) );
			continue;
		}
		const outer = defaultDisplay( element.own ), retagged = outer !== defaultDisplay( element.merged ), respaced = defaultMargin( element.own ) !== defaultMargin( element.merged );
		if ( ! lost[ index ]!.length && ! gained[ index ]!.length && ! retagged && ! respaced ) continue;
		const inline = inlineOf( element.style );
		// Rules that read only the element's classes reach it on both sides, and
		// can outrank what it loses or gains.
		const shape = elementShape( element.merged );
		for ( const rule of styles ) if ( ! rule.sensitive && ( elementTest( merged, rule, shape ) ?? merged( element.merged ).is( rule.selector! ) ) ) kept[ index ]!.push( rule );
		const beaten = ( rule: StyleRule, { property, important }: Declared, as: 'precedence' | 'exported' = 'precedence' ): boolean =>
			inline.some( other => covers( other.property, property ) && ( other.important || ! important ) ) ||
			kept[ index ]!.some( other => ! other.conditional && other.state === rule.state && other.declarations.some( declared => covers( declared.property, property ) && outranks( { ...other, precedence: other[ as ] }, declared.important, rule, important ) ) );
		const additions: Array< Declared & { rule?: StyleRule } > = [];
		// A reset often states the same for every tag (`p{margin:0}div{margin:0}`):
		// with another tag the element only reads it from the other rule.
		const same = ( left: number[], right: number[] ) => ! compareSpecificity( left, right );
		const swapped = new Set< Declared >();
		for ( const rule of lost[ index ]! ) if ( ! rule.state && ! rule.conditional ) for ( const declared of rule.declarations ) {
			const other = gained[ index ]!.find( candidate => ! candidate.state && ! candidate.conditional && same( candidate.precedence, rule.precedence ) && same( candidate.exported, rule.exported ) &&
				candidate.declarations.some( ( { property, value, important } ) => property === declared.property && value === declared.value && important === declared.important ) );
			if ( ! other || kept[ index ]!.some( against => same( against.precedence, rule.precedence ) && against.declarations.some( ( { property } ) => touches( property, declared.property ) ) ) ) continue;
			swapped.add( declared ).add( other.declarations.find( ( { property, value, important } ) => property === declared.property && value === declared.value && important === declared.important )! );
		}
		for ( const rule of lost[ index ]! ) for ( const declared of rule.declarations ) {
			if ( swapped.has( declared ) || beaten( rule, declared ) ) continue;
			const contested = kept[ index ]!.some( other => other.state === rule.state && other.declarations.some( against => touches( against.property, declared.property ) && ( outranks( other, against.important, rule, declared.important ) || against.important ) ) );
			if ( rule.state || rule.conditional || contested ) return `${ element.merged.tagName }.${ element.merged.attribs.class ?? '' } loses ${ declared.property } of ${ rule.text }`;
			additions.push( { ...declared, rule } );
		}
		additions.sort( ( a, b ) => outranks( a.rule!, a.important, b.rule!, b.important ) ? 1 : -1 );
		if ( additions.length ) restates = true;
		for ( const rule of gained[ index ]! ) for ( const declared of rule.declarations ) {
			if ( swapped.has( declared ) || beaten( rule, declared, 'exported' ) ) continue;
			if ( ! rule.state && ! declared.important && additions.some( other => covers( other.property, declared.property ) ) ) continue;
			if ( statements && ! [ element.own, element.merged ].some( ( { tagName } ) => statements.nestedTags.has( tagName ) ) && statesNothingNew( statements, rule, declared, [ element.own, element.merged ], inline ) ) {
				ignored ??= `${ element.merged.tagName }.${ element.merged.attribs.class ?? '' } gains ${ declared.property } of ${ rule.text }`;
				continue;
			}
			return `${ element.merged.tagName }.${ element.merged.attribs.class ?? '' } gains ${ declared.property } of ${ rule.text }`;
		}
		if ( retagged && ! [ ...inline, ...additions ].some( ( { property } ) => property === 'display' ) ) {
			// Any author rule outranks the display a tag has by itself.
			const displays = kept[ index ]!.filter( rule => ! rule.state && rule.declarations.some( ( { property } ) => property === 'display' ) );
			if ( ! displays.length ) additions.push( { property: 'display', value: outer, important: false } );
			else if ( displays.every( rule => rule.conditional ) ) return `${ element.merged.tagName } takes the display of ${ element.own.tagName } under a condition`;
		}
		if ( respaced ) for ( const side of [ 'margin-top', 'margin-bottom' ] ) {
			const states = ( { property }: Declared ) => covers( property, side ) || /^margin-block/.test( property );
			if ( [ ...inline, ...additions, ...swapped ].some( states ) ) continue;
			const margins = kept[ index ]!.filter( rule => ! rule.state && rule.declarations.some( states ) );
			if ( ! margins.length ) additions.push( { property: side, value: defaultMargin( element.own ), important: false } );
			else if ( margins.every( rule => rule.conditional ) ) return `${ element.merged.tagName } takes the margin of ${ element.own.tagName } under a condition`;
		}
		if ( additions.length ) restored.set( index, additions.map( ( { property, value, important } ) => `${ property }:${ value }${ important ? '!important' : '' }` ).join( ';' ) );
	}
	return ignored && restates ? ignored : restored;
}

/** The value an element's rules give `property`: undefined when none does, null when a condition or a wider property decides. */
export function cascadedValue( styles: DeviceStyles, $: cheerio.CheerioAPI, element: Element, property: string ): string | null | undefined {
	const inline = inlineOf( element.attribs.style ?? '' ).filter( declared => touches( declared.property, property ) );
	if ( inline.length ) return inline.length === 1 && inline[ 0 ]!.property === property ? inline[ 0 ]!.value : null;
	const shape = elementShape( element );
	const names = [ element.attribs.id ?? '', ...( element.attribs.class ?? '' ).split( /\s+/ ) ].filter( Boolean );
	let winner: { rule: StyleRule; declared: Declared } | undefined;
	for ( const rule of styles ) {
		const declared = rule.declarations.filter( other => touches( other.property, property ) );
		if ( ! declared.length || rule.state ) continue;
		let matched: boolean | undefined;
		try { matched = rule.selector === undefined ? undefined : elementTest( $, rule, shape ); } catch { /* Unreadable here: below. */ }
		// An unreadable rule that names nothing of the element cannot single it out.
		if ( matched === undefined ) matched = rule.names.some( name => names.includes( name ) ) ? undefined : false;
		if ( matched === false ) continue;
		if ( ! matched || rule.conditional || declared.some( other => other.property !== property ) ) return null;
		const last = declared.at( -1 )!;
		if ( ! winner || outranks( rule, last.important, winner.rule, winner.declared.important ) ) winner = { rule, declared: last };
	}
	return winner?.declared.value;
}
