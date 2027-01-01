import type { CheerioAPI } from 'cheerio';
import { compile } from 'css-select';
import { isTraversal, parse, SelectorType, AttributeAction, type Selector } from 'css-what';
import { Document, type AnyNode, type Element } from 'domhandler';

export interface ElementShape {
	node: Element;
	classes: Set< string >;
}

export const elementShape = ( node: Element ): ElementShape => ( { node, classes: new Set( ( node.attribs.class ?? '' ).split( /\s+/ ) ) } );

type Test = ( shape: ElementShape, root: Document ) => boolean;
export type DeviceSelector = { test: Test; requires: ( shape: ElementShape ) => boolean } | { legacy: true } | { unreadable: true };

// Cheerio passes the document as the scope of a document query, but supplies
// no context for a plain .is(). Use a stand-in so one compiled selector can
// serve many projected documents without binding to any of their roots.
const scope = new Document( [] );
const POSITIONAL = /^(?:first|last|eq|gt|nth|lt|even|odd)$/;
const hasPositional = ( token: Selector ): boolean => token.type === SelectorType.Pseudo &&
	( POSITIONAL.test( token.name ) || token.name === 'not' && Array.isArray( token.data ) && token.data.some( group => group.some( hasPositional ) ) );

export function deviceSelector( selector: string | undefined ): ( $: CheerioAPI, documentQuery: boolean ) => DeviceSelector {
	const compiled = new Map< number, DeviceSelector >();
	let tokens: Selector[][];
	try { tokens = selector === undefined ? [] : parse( selector ); } catch { tokens = []; }
	// Positional extensions depend on the query's result set, not on a single
	// element. Cheerio may also interpret a selector containing markup as HTML.
	const markupAt = selector?.indexOf( '<' ) ?? -1;
	const markup = markupAt >= 0 && /^[a-z!]/i.test( selector![ markupAt + 1 ] ?? '' ) && selector!.includes( '>', markupAt + 2 );
	const positional = tokens.some( group => group.some( hasPositional ) );
	let ends: Selector[] = [];
	if ( tokens.length === 1 ) {
		const group = tokens[ 0 ]!;
		let start = group.length;
		while ( start > 0 && ! isTraversal( group[ start - 1 ]! ) ) start--;
		ends = group.slice( start );
	}
	// css-what represents .class and #id as attributes with a 'quirks' flag;
	// an actual attribute selector cannot produce that flag.
	const required = ends.filter( token => token.type === SelectorType.Tag && token.namespace === null ||
		token.type === SelectorType.Attribute && token.ignoreCase === 'quirks' );
	return ( $, documentQuery ) => {
		if ( selector === undefined ) return { unreadable: true };
		const { xmlMode, lowerCaseTags, lowerCaseAttributeNames, quirksMode, pseudos } = $._options;
		if ( pseudos || positional || documentQuery && markup ) return { legacy: true };
		const key = Number( !!xmlMode ) | Number( !!lowerCaseTags ) << 1 | Number( !!lowerCaseAttributeNames ) << 2 | Number( !!quirksMode ) << 3 | Number( documentQuery ) << 4;
		const previous = compiled.get( key );
		if ( previous ) return previous;
		let result: DeviceSelector = { unreadable: true };
		if ( tokens.length ) try {
			let root: Document | undefined;
			// css-select's compiler accepts the same equality option as its DOM
			// adapter; the public Options type does not list it.
			const options = {
				xmlMode, lowerCaseTags, lowerCaseAttributeNames, quirksMode, cacheResults: false,
				equals: ( a: AnyNode, b: AnyNode ) => a === b || a === scope && b === root || b === scope && a === root,
			};
			const query = compile< AnyNode, Element >( structuredClone( tokens ), options, documentQuery ? [ scope ] : undefined );
			const requirements = required.map( token => {
				if ( token.type === SelectorType.Tag ) {
					const name = ! xmlMode || lowerCaseTags ? token.name.toLowerCase() : token.name;
					return ( { node }: ElementShape ) => node.tagName === name;
				}
				if ( token.type !== SelectorType.Attribute ) return () => true;
				const { value, action } = token;
				if ( action === AttributeAction.Equals ) {
					const folded = value.toLowerCase();
					return ( { node }: ElementShape ) => {
					const id = node.attribs.id;
					return quirksMode ? id?.length === folded.length && id.toLowerCase() === folded : id === value;
				};
				}
				if ( ! quirksMode ) return ( { classes }: ElementShape ) => classes.has( value );
				// css-select uses a non-Unicode /i regex for classes in quirks mode.
				const pattern = new RegExp( `^${ value.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) }$`, 'i' );
				return ( { classes }: ElementShape ) => [ ...classes ].some( name => pattern.test( name ) );
			} );
			result = {
				requires: shape => requirements.every( test => test( shape ) ),
				test: ( { node }, document ) => {
					root = document;
					try { return query( node ); } finally { root = undefined; }
				},
			};
		} catch { /* Keep unreadable rules in order for the cascade's name check. */ }
		compiled.set( key, result );
		return result;
	};
}
