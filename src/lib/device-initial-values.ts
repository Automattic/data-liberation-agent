import type { Element } from 'domhandler';
import type { Container, Declaration, Root, Rule } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { parseSelectorList } from './css-scope.js';

/**
 * Whether a rule that newly reaches an element leaves it as it is, because it
 * states a property's initial value and the element has nothing else for it.
 *
 * The answer is yes only when every statement about the property, in every
 * sheet, is known to beat the rule, to state the initial value too, or to miss
 * the element in any state of the page. Whatever cannot be read that way, such
 * as a nested rule, a layer or an import, makes it no.
 */

/** Initial values of properties that are not inherited. No unstyled tag sets them. */
const INITIAL: Record< string, [ property: RegExp, value: RegExp ] > = {
	margin: [ /^margin(?:-(?:top|right|bottom|left))?$/, /^0(?:px)?$/ ],
	padding: [ /^padding(?:-(?:top|right|bottom|left))?$/, /^0(?:px)?$/ ],
	border: [ /^border$/, /^(?:0(?:px)?|none)$/ ],
	outline: [ /^outline$/, /^(?:0(?:px)?|none)$/ ],
	'vertical-align': [ /^vertical-align$/, /^baseline$/ ],
	background: [ /^background$/, /^(?:transparent|none|0 0)$/ ],
};
const UNSTYLED = new Set( [ 'div', 'section', 'article' ] );
/** With these, a browser styles the element itself: its focus ring, or its content by the tag. */
const STYLING_ATTRIBUTES = [ 'tabindex', 'contenteditable', 'popover', 'align' ];
/** Every browser reads these, so they count towards a selector's weight as written. */
const KNOWN_PSEUDO = /^(?::(?:is|not|where|has|root|empty|(?:first|last|only)-(?:child|of-type)|nth-(?:last-)?(?:child|of-type)|hover|focus|focus-within|focus-visible|active|visited|link|any-link|target|checked|disabled|enabled|required|optional|lang)|::?(?:before|after|first-line|first-letter)|::(?:placeholder|selection|marker|backdrop))$/;
/** At-rules that decide whether a rule applies, but not how much it weighs. */
const CONDITION = /^(?:media|supports|container)$/i;

interface Statement {
	property: string;
	value: string;
	important: boolean;
	/** What it weighs at least, undefined when that is not certain. */
	weight: number[] | undefined;
	order: number;
	/** What the element itself must be; undefined when that cannot be read. */
	subject: { tag: string | undefined; ids: string[]; classes: string[] } | undefined;
}
export interface Statements {
	/** A sheet could not be read in full. */
	incomplete: boolean;
	byFamily: Map< string, Statement[] >;
	/** Families an animation sets, or an inline style inherits. */
	unsettled: Set< string >;
	/** Tags a nested or scoped rule names: no comparison sees what such a rule states. */
	nestedTags: Set< string >;
}
/** A rule as the cascade comparison knows it. */
interface Ranked { precedence: number[]; order: number; state: string; conditional: boolean; text: string }

export const emptyStatements = (): Statements => ( { incomplete: false, byFamily: new Map(), unsettled: new Set(), nestedTags: new Set() } );

const familyOf = ( property: string ): string | undefined => {
	const name = property.toLowerCase().replace( /^-(?:webkit|moz|ms|o)-/, '' );
	return name === 'all' ? 'all' : /^(?:margin|padding|border|outline|vertical-align|background|overflow)(?=-|$)/.exec( name )?.[ 0 ];
};
/** Note an inline style that takes a property from its parent, whatever it is there. */
export function addInherited( into: Statements, declarations: Array< { property: string; value: string } > ): void {
	for ( const { property, value } of declarations ) {
		const family = familyOf( property );
		if ( family && /\binherit\b/i.test( value ) ) into.unsettled.add( family );
	}
}

const readable = ( selector: selectorParser.Selector ): boolean => {
	let known = true;
	selector.walk( node => {
		if ( node.type === 'nesting' || node.type === 'pseudo' && ! KNOWN_PSEUDO.test( node.value.toLowerCase() ) ) known = false;
	} );
	return known;
};

/**
 * The selector without what it says about the page's root elements. The export
 * puts those parts in `:where()`, where they weigh nothing.
 */
export function withoutRoots( source: selectorParser.Selector, rootNames: ReadonlySet< string > ): selectorParser.Selector {
	const selector = source.clone() as selectorParser.Selector;
	const drop: selectorParser.Node[] = [];
	selector.walk( node => {
		if ( node.type === 'tag' ? /^(?:html|body)$/i.test( node.value ) : node.type === 'pseudo' ? /^:root$/i.test( node.value ) : ( node.type === 'class' || node.type === 'id' ) && rootNames.has( node.value ) ) drop.push( node );
	} );
	for ( const node of drop ) node.replaceWith( selectorParser.universal() );
	return selector;
}

/** What the last compound asks of the element; null when it selects a part of it. */
function subjectOf( selector: selectorParser.Selector ): Statement[ 'subject' ] | null {
	const subject: NonNullable< Statement[ 'subject' ] > = { tag: undefined, ids: [], classes: [] };
	const last = selector.nodes.map( ( { type } ) => type ).lastIndexOf( 'combinator' );
	for ( const node of selector.nodes.slice( last + 1 ) ) {
		if ( node.type === 'nesting' || node.type === 'pseudo' && /^:scope$/i.test( node.value ) ) return undefined;
		if ( node.type === 'pseudo' && /^(?:::|:(?:before|after|first-line|first-letter)$)/i.test( node.value ) ) return null;
		if ( node.type === 'tag' ) subject.tag = node.value.toLowerCase();
		else if ( node.type === 'id' ) subject.ids.push( node.value );
		else if ( node.type === 'class' ) subject.classes.push( node.value );
	}
	return subject;
}

/** Collect what a sheet states about the properties this module knows. */
export function addStatements( into: Statements, root: Root, weigh: ( selector: selectorParser.Selector ) => number[] | undefined, orderOf: ( rule: Rule ) => number, rootNames: ReadonlySet< string > ): void {
	root.walkAtRules( /^import$/i, () => { into.incomplete = true; } );
	root.walkRules( rule => {
		const names = ( selector: string ) => parseSelectorList( selector )?.walkTags( ( { value } ) => { into.nestedTags.add( value.toLowerCase() ); } );
		for ( let node = rule.parent as Container | undefined; node && node.type !== 'root'; node = node.parent as Container | undefined ) {
			// `&` stands for what the rule around it selects.
			if ( node.type === 'rule' ) names( ( node as unknown as Rule ).selector );
			else if ( ! /^scope$/i.test( ( node as unknown as { name: string } ).name ) ) continue;
			names( rule.selector );
		}
	} );
	// A scope names its root in its own words.
	root.walkAtRules( /^scope$/i, ( { params } ) => { for ( const [ tag ] of params.matchAll( /(?<![\w.#-])[a-z][\w-]*/gi ) ) into.nestedTags.add( tag.toLowerCase() ); } );
	root.walkDecls( ( declaration: Declaration ) => {
		const family = familyOf( declaration.prop );
		if ( ! family ) return;
		let comparable = true, scoped = false, outer = false;
		const parent = declaration.parent as Container & { type: string };
		for ( let node = parent as Container | undefined; node && node.type !== 'root'; node = node.parent as Container | undefined ) {
			if ( node.type === 'rule' ) {
				if ( node !== parent ) outer = true;
				continue;
			}
			const { name } = node as unknown as { name: string };
			if ( /keyframes$/i.test( name ) ) {
				into.unsettled.add( family );
				return;
			}
			if ( /^scope$/i.test( name ) ) scoped = true;
			if ( ! CONDITION.test( name ) ) comparable = false;
		}
		// The descriptors of `@page` and the like style no element.
		if ( parent.type !== 'rule' && ! outer && ! scoped ) return;
		const add = ( weight: Statement[ 'weight' ], order: number, subject: Statement[ 'subject' ] ) => {
			const list = into.byFamily.get( family ) ?? [];
			into.byFamily.set( family, list );
			list.push( { property: declaration.prop.toLowerCase(), value: declaration.value.trim().toLowerCase(), important: Boolean( declaration.important ), weight, order, subject } );
		};
		const selectors = parent.type === 'rule' ? parseSelectorList( ( parent as unknown as Rule ).selector ) : undefined;
		if ( ! selectors ) return add( undefined, 0, undefined );
		for ( const selector of selectors.nodes ) {
			if ( /^\s*:host\b/i.test( selector.toString() ) ) continue;
			const subject = subjectOf( selector );
			if ( subject === null ) continue;
			add( comparable && ! outer && readable( selector ) ? weigh( withoutRoots( selector, rootNames ) ) : undefined, orderOf( parent as unknown as Rule ), subject );
		}
	} );
}

const isInitial = ( family: string, { property, value }: { property: string; value: string } ): boolean => {
	const known = INITIAL[ family ];
	return Boolean( known && known[ 0 ].test( property ) && known[ 1 ].test( value.trim().toLowerCase() ) );
};
const isLine = ( family: string ): boolean => family === 'border' || family === 'outline';
const statesLineStyle = ( { property, value }: { property: string; value: string } ): boolean => /-style$/.test( property ) || /\binherit\b/.test( value );

/** Whether a statement could be about one of these elements, in any state of the page. */
const mayReach = ( { subject }: Statement, elements: Element[], classes?: Set< string > ): boolean => ! subject || (
	( subject.tag === undefined || elements.some( ( { tagName } ) => tagName === subject.tag ) ) &&
	subject.ids.every( id => elements.some( ( { attribs } ) => attribs.id === id ) ) &&
	// A script can add a class, so they count only where the caller says so.
	( ! classes || subject.classes.every( name => classes.has( name ) ) ) );

/**
 * Whether the declaration of a rule that newly reaches an element changes
 * nothing on it. `elements` are the element's forms in both trees and `inline`
 * is what its inline style states.
 */
export function statesNothingNew( statements: Statements, rule: Ranked, declared: { property: string; value: string; important: boolean }, elements: Element[], inline: Array< { property: string; value: string } > ): boolean {
	const family = familyOf( declared.property );
	if ( ! family || ! isInitial( family, declared ) || declared.important || rule.conditional || rule.state || statements.incomplete ) return false;
	// Only a bare tag, the weakest rule a reset can be.
	const reset = parseSelectorList( rule.text )?.nodes[ 0 ]?.nodes;
	if ( reset?.length !== 1 || reset[ 0 ]!.type !== 'tag' ) return false;
	if ( elements.some( ( { tagName, attribs } ) => ! UNSTYLED.has( tagName ) || STYLING_ATTRIBUTES.some( name => name in attribs ) ) ) return false;
	const beats = ( { weight, order, important }: Statement ): boolean => Boolean( weight ) && ( important ||
		( weight![ 0 ]! - rule.precedence[ 0 ]! || weight![ 1 ]! - rule.precedence[ 1 ]! || weight![ 2 ]! - rule.precedence[ 2 ]! || order - rule.order ) > 0 );
	const about = [ ...statements.byFamily.get( family ) ?? [], ...statements.byFamily.get( 'all' ) ?? [] ];
	const classes = new Set( elements.flatMap( ( { attribs } ) => ( attribs.class ?? '' ).split( /\s+/ ) ) );
	if ( ! about.every( other => isInitial( family, other ) || beats( other ) || ! mayReach( other, elements ) ) ) return false;
	if ( ! isLine( family ) ) return true;
	// A line whose style is stated alone, by a rule, an animation or a child
	// that inherits it, draws the initial width, which `border:0` is not. An
	// inline width decides before either of them.
	const widthStated = inline.some( other => other.property === `${ family }-width` && ! /\b(?:inherit|initial|unset|revert|revert-layer)\b|var\(/.test( other.value ) );
	if ( ! widthStated && ( statements.unsettled.has( family ) || inline.some( other => familyOf( other.property ) === family && statesLineStyle( other ) ) ||
		about.some( other => /\binherit\b/.test( other.value ) || statesLineStyle( other ) && mayReach( other, elements, classes ) ) ) ) return false;
	// The keyboard can focus a box that scrolls, which then has a focus ring.
	const scrolls = ( { value }: { value: string } ) => ! /^(?:visible|clip|hidden|initial|unset)(?:\s+(?:visible|clip|hidden))?$/.test( value.trim().toLowerCase() );
	return family !== 'outline' || ! ( inline.some( other => familyOf( other.property ) === 'overflow' && scrolls( other ) ) ||
		( statements.byFamily.get( 'overflow' ) ?? [] ).some( other => scrolls( other ) && mayReach( other, elements, classes ) ) );
}
