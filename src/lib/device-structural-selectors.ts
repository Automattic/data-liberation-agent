import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import type { LinkedStylesheetReader } from './responsive-stylesheets.js';

interface Declaration { prop: string; value: string; important?: boolean }
interface Rule { selector: string; declarations: Declaration[]; unconditional: boolean; related: boolean; always: boolean; weight?: number }
const structural = /^(?:(?:first|last|only|nth|nth-last)-(?:child|of-type)|empty|has)$/i;
// Pseudo-classes the document alone decides. Any other one names a state or a
// generated box (hover, autofill, a view transition, a vendor's own): the rule
// is read as if the state held, so a change it could make is still seen.
const documentPseudo = /^:(?:not|is|where|matches|has|root|scope|host(?:-context)?|lang|dir|checked|disabled|enabled|required|optional|read-only|read-write|empty|(?:first|last|only|nth|nth-last)-(?:child|of-type))$/i;
const blockTags = /^(?:article|aside|blockquote|div|dl|dt|dd|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|section|ul)$/;
const nonInline = /^(?:block|list-item|flex|grid|flow-root|none|contents)(?:\s|$)/;

/** The weight of a selector made of plain names only; functional pseudo-classes are not weighed. */
function specificity( selector: selectorParser.Selector ): number | undefined {
	let weight = 0;
	for ( const token of selector.nodes ) {
		if ( token.type === 'id' ) weight += 1e6;
		else if ( token.type === 'class' || token.type === 'attribute' ) weight += 1e3;
		else if ( token.type === 'tag' ) weight += 1;
		else if ( token.type === 'pseudo' ) {
			if ( token.nodes?.length || !documentPseudo.test( token.value ) ) return;
			weight += 1e3;
		} else if ( token.type !== 'combinator' && token.type !== 'universal' ) return;
	}
	return weight;
}

function matches( $: CheerioAPI, node: Element, selector: string ) {
	try { return $( node ).is( selector ); } catch { return true; }
}

export function deviceStyles( $: CheerioAPI, read?: LinkedStylesheetReader ) {
	const sheets = new Map<string, boolean>();
	const addSheet = ( css: string, media?: string ) => {
		const unconditional = !media?.trim() || media.trim().toLowerCase() === 'all';
		sheets.set( css, unconditional || sheets.get( css ) === true );
	};
	for ( const node of $( 'style' ).toArray() ) addSheet( $( node ).text(), node.attribs.media );
	for ( const link of $( 'link[rel~="stylesheet" i][href]' ).toArray() ) {
		const css = read?.( link.attribs.href );
		if ( css === undefined ) return;
		addSheet( css, link.attribs.media );
	}
	const attributes = new Set<string>();
	const rules: Rule[] = [], checks: Rule[] = [];
	let unknown = false;
	try {
		for ( const [ css, unconditional ] of sheets ) {
			const root = postcss.parse( css );
			root.walkAtRules( /^(?:import|scope)$/i, () => { unknown = true; } );
			root.walkRules( rule => {
				if ( /keyframes$/i.test( rule.parent?.type === 'atrule' ? rule.parent.name : '' ) ) return;
				const declarations = rule.nodes.filter( node => node.type === 'decl' );
				for ( const selector of selectorParser().astSync( rule.selector ).nodes ) {
					selector.walkAttributes( token => { attributes.add( token.attribute.toLowerCase() ); } );
					let check = false, uncertain = false, shadow = false, related = false;
					selector.walkCombinators( token => { related = true; if ( /^[+~]$/.test( token.value.trim() ) ) check = true; } );
					selector.walkPseudos( token => {
						if ( structural.test( token.value.slice( 1 ) ) ) check = true;
						if ( /^:host(?:-context)?$/i.test( token.value ) && token.parent === selector ) shadow = true;
						if ( !documentPseudo.test( token.value ) ) {
							let negated = false;
							for ( let parent = token.parent; parent; parent = parent.parent ) if ( parent.type === 'pseudo' && parent.value.toLowerCase() === ':not' ) negated = !negated;
							uncertain = true;
							token.replaceWith( selectorParser().astSync( negated ? ':not(*)' : ':is(*)' ).first.first! );
						}
					} );
					if ( shadow ) continue;
					const entry = { selector: selector.toString().trim(), declarations, unconditional: unconditional && !check && !uncertain && rule.parent?.type === 'root', related: related || check,
						always: unconditional && rule.parent?.type === 'root' && !uncertain, weight: specificity( selector ) };
					rules.push( entry );
					if ( check ) checks.push( { ...entry, declarations: uncertain ? [] : declarations } );
				}
			} );
		}
	} catch { return; }
	if ( unknown ) return;
	return {
		attributes, checks, rules,
		/** Whether an authored rule gives the node its own grid cell, whatever its place in the list. */
		placed: ( original: CheerioAPI, node: Element ) => rules.some( rule => rule.declarations.some( decl => decl.prop === 'grid-area' && /^\d/.test( decl.value.trim() ) ) && matches( original, node, rule.selector ) ),
		plainWrapper: ( original: CheerioAPI, node: Element ) => !rules.some( rule => rule.declarations.some( decl => !neutralWrapperDeclaration( decl ) ) && matches( original, node, rule.selector ) ),
	};
}

// A reset on an otherwise unstyled div does not introduce a layout box
// beyond the default block. Anything that could paint or size it is unknown.
function neutralWrapperDeclaration( { prop, value }: Declaration ) {
	return prop === 'display' && value === 'contents' ||
		/^(?:border|outline|margin|padding)$/.test( prop ) && value === '0' ||
		/^(?:outline|box-shadow|animation|animation-name)$/.test( prop ) && value === 'none' ||
		prop === 'background' && /^(?:transparent(?: none)?|0 0)$/.test( value ) || prop === 'vertical-align' && value === 'baseline';
}

function redundant( sheet: NonNullable<ReturnType<typeof deviceStyles>>, rule: Rule, original: CheerioAPI, source: Element, probe: CheerioAPI, copy: Element ) {
	let inline: Declaration[] = [];
	try { inline = postcss.parse( `x{${ source.attribs.style ?? '' }}` ).nodes.flatMap( node => node.type === 'rule' ? node.nodes.filter( child => child.type === 'decl' ) : [] ); } catch { return false; }
	const applicable = () => sheet.rules.filter( entry => matches( original, source, entry.selector ) || matches( probe, copy, entry.selector ) );
	return rule.declarations.length > 0 && rule.declarations.every( decl => {
		const prop = decl.prop.toLowerCase();
		if ( prop === 'vertical-align' && ( blockTags.test( source.tagName ) || inline.some( d => d.prop === 'display' && nonInline.test( d.value ) ) ) &&
			!inline.some( d => d.prop === 'all' || d.prop === 'display' && !nonInline.test( d.value ) ) &&
			!applicable().some( entry => entry.declarations.some( d => d.prop === 'all' || d.prop === 'display' && !nonInline.test( d.value ) ) ) ) return true;
		// Limit the proof to simple literal spacing. Shorthands, logical sides,
		// importance and conditional rules can all change the winning value.
		if ( !/^(?:margin|padding)-(?:top|bottom|left|right)$/.test( prop ) || !/^-?(?:\d*\.)?\d+(?:px)?$/.test( decl.value ) ) return false;
		const family = prop.split( '-' )[ 0 ]!;
		const related = ( d: Declaration ) => {
			const name = d.prop.toLowerCase();
			return name === 'all' || name === family || name.startsWith( `${ family }-` );
		};
		const own = inline.filter( related );
		if ( own.length ) return own.length === 1 && own[ 0 ]!.prop.toLowerCase() === prop && own[ 0 ]!.value === decl.value &&
			( own[ 0 ]!.important || !decl.important && !applicable().some( entry => entry.declarations.some( d => d.important && related( d ) ) ) );
		let baseline = false;
		for ( const entry of applicable() ) for ( const d of entry.declarations.filter( related ) ) {
			if ( d.prop !== prop || d.value !== decl.value ) return false;
			if ( entry.unconditional && matches( original, source, entry.selector ) && matches( probe, copy, entry.selector ) ) baseline = true;
		}
		return baseline;
	} );
}

/**
 * What a rule gave an element, when the element can state it inline instead:
 * plain margins or paddings of a rule that wins over every other rule and
 * inline declaration for them. Undefined when that is not certain.
 */
function winning( sheet: NonNullable<ReturnType<typeof deviceStyles>>, rule: Rule, original: CheerioAPI, source: Element ): string | undefined {
	if ( !rule.always || rule.weight === undefined || !rule.declarations.length ) return;
	const position = sheet.rules.findIndex( entry => entry.selector === rule.selector && entry.declarations === rule.declarations );
	for ( const decl of rule.declarations ) {
		if ( decl.important || !/^(?:margin|padding)-(?:top|bottom|left|right)$/.test( decl.prop ) || !/^-?(?:\d*\.)?\d+(?:px)?$/.test( decl.value ) ) return;
		const family = decl.prop.split( '-' )[ 0 ]!;
		const touches = ( prop: string ) => prop === 'all' || prop === family || prop === decl.prop || prop.startsWith( `${ family }-` ) && !/-(?:top|bottom|left|right)$/.test( prop );
		if ( ( source.attribs.style ?? '' ).split( ';' ).some( part => touches( part.split( ':' )[ 0 ]!.trim().toLowerCase() ) ) ) return;
		for ( const [ i, entry ] of sheet.rules.entries() ) {
			const rival = entry.declarations.find( d => touches( d.prop.toLowerCase() ) );
			if ( !rival || i === position || !matches( original, source, entry.selector ) ) continue;
			if ( rival.important || !entry.always && !( entry.unconditional || entry.selector === rule.selector ) || entry.weight === undefined ||
				entry.weight > rule.weight! || entry.weight === rule.weight && i > position && rival.value !== decl.value ) return;
		}
	}
	return rule.declarations.map( decl => `${ decl.prop }:${ decl.value }` ).join( ';' );
}

/** Wrapper insertion also changes ordinary child and descendant combinators.
 * A compound selector relates to no other element, so it cannot change. */
export function structuralRuleChanges( sheet: ReturnType<typeof deviceStyles>, original: CheerioAPI, probe: CheerioAPI, active: ReadonlyMap<Element, { node: Element }>, changed: ( node: Element, selector: string ) => void, wrappers = false, restate?: ( node: Element, declarations: string ) => boolean ) {
	if ( sheet ) for ( const rule of wrappers ? sheet.rules.filter( entry => entry.related ) : sheet.checks ) {
		try {
			const before = new Set( original( rule.selector ).toArray() ), after = new Set( probe( rule.selector ).toArray() );
			for ( const [ source, { node } ] of active ) if ( before.has( source ) !== after.has( node ) && !redundant( sheet, rule, original, source, probe, node ) ) {
				const lost = before.has( source ) && restate ? winning( sheet, rule, original, source ) : undefined;
				if ( lost === undefined || !restate!( source, lost ) ) changed( source, rule.selector );
			}
			continue;
		} catch { /* Unknown matching conservatively protects the child lists. */ }
		for ( const source of active.keys() ) changed( source, rule.selector );
	}
	else for ( const source of active.keys() ) changed( source, '' );
}
