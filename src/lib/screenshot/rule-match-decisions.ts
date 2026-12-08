// src/lib/screenshot/rule-match-decisions.ts
//
// How one author style rule's selector text becomes the selectors the capture
// browser matches (blocks-engine#8103, Stage A). The rule match table
// (`rule-match-facts.ts`) runs this in the page, by source text, so the
// function stays self-contained: no imported values or outer bindings.
//
// Rules:
// - A selector list splits on top-level commas; each selector is matched on its own.
// - The subject is the compound after the last top-level combinator. Dynamic
//   pseudo-classes on the subject (`:hover`, `:focus`, `:focus-visible`,
//   `:focus-within`, `:active`, `:checked`) are stripped, so the selector
//   records the elements the state rule styles. State on an ancestor
//   (`.card:hover .title`) is kept: it is a real dependency on another element.
// - A pseudo-element (`::before`, `::after`, `::marker`, `::placeholder`, any
//   `::name(...)`, and legacy `:before`/`:after`/`:first-line`/`:first-letter`)
//   ends the subject; it and anything after it are stripped, so the selector
//   records the originating element.
// - A subject left empty matches any element (`*`).
// - A nested style rule resolves against its parent with `:is()` semantics:
//   every `&` becomes `:is(<parent>)`, and a selector without `&` is a
//   descendant (or the combinator it starts with) of `:is(<parent>)`.
// - `matched_as` is present only when the matched selector differs from `text`.

/** One selector of a rule's selector list, and what the browser matches for it. */
export type SelectorMatchPlanEntry = {
	/** The selector as the rule lists it. */
	text: string;
	/** The selector actually matched, when stripping or nesting changed it. */
	matched_as?: string;
	/** The stripped pseudo-element, without colons; matches name its originating element. */
	pseudo_element?: string;
	/** Stripped subject state pseudo-classes, without colons. */
	state?: string[];
	/** For a nested rule: the selector with its parent resolved, before stripping. */
	resolved?: string;
};

export function selectorMatchPlan( selectorText: string, parent?: string ): SelectorMatchPlanEntry[] {
	const DYNAMIC = [ 'hover', 'focus', 'focus-visible', 'focus-within', 'active', 'checked' ];
	const LEGACY_PSEUDO_ELEMENTS = [ 'before', 'after', 'first-line', 'first-letter' ];
	// Walks `text` calling `visit(char, index)` for each top-level character
	// (outside strings, brackets, parentheses and escapes); returns false to stop.
	const scan = ( text: string, visit: ( char: string, index: number ) => boolean | void ) => {
		let depth = 0;
		let quote = '';
		for ( let index = 0; index < text.length; index++ ) {
			const char = text[ index ];
			if ( char === '\\' ) { index++; continue; }
			if ( quote ) { if ( char === quote ) quote = ''; continue; }
			if ( char === '"' || char === "'" ) { quote = char; continue; }
			if ( char === '(' || char === '[' ) { depth++; continue; }
			if ( char === ')' || char === ']' ) { depth = Math.max( 0, depth - 1 ); continue; }
			if ( depth === 0 && visit( char, index ) === false ) return;
		}
	};
	const split = ( text: string ): string[] => {
		const parts: string[] = [];
		let start = 0;
		scan( text, ( char, index ) => {
			if ( char === ',' ) { parts.push( text.slice( start, index ) ); start = index + 1; }
		} );
		parts.push( text.slice( start ) );
		return parts.map( part => part.trim() ).filter( part => part.length > 0 );
	};
	// Every `&` outside strings and escapes, at any depth.
	const replaceNesting = ( text: string, replacement: string ): string => {
		let out = '';
		let quote = '';
		for ( let index = 0; index < text.length; index++ ) {
			const char = text[ index ];
			if ( char === '\\' ) { out += char + ( text[ index + 1 ] ?? '' ); index++; continue; }
			if ( quote ) { if ( char === quote ) quote = ''; out += char; continue; }
			if ( char === '"' || char === "'" ) { quote = char; out += char; continue; }
			out += char === '&' ? replacement : char;
		}
		return out;
	};
	const hasNesting = ( text: string ) => replaceNesting( text, '' ) !== text;
	const entries: SelectorMatchPlanEntry[] = [];
	for ( const text of split( selectorText ) ) {
		let selector = text;
		if ( parent !== undefined ) {
			const scope = `:is(${ parent })`;
			selector = hasNesting( text ) ? replaceNesting( text, scope ) : `${ scope } ${ text }`;
		}
		let subjectStart = 0;
		scan( selector, ( char, index ) => {
			if ( char === '>' || char === '+' || char === '~' || /\s/.test( char ) ) subjectStart = index + 1;
		} );
		const prefix = selector.slice( 0, subjectStart );
		const subject = selector.slice( subjectStart );
		let kept = '';
		let pseudoElement: string | undefined;
		const state: string[] = [];
		let cursor = 0;
		const pseudoStarts: number[] = [];
		scan( subject, ( char, index ) => {
			if ( char === ':' && subject[ index - 1 ] !== ':' ) pseudoStarts.push( index );
		} );
		for ( const start of pseudoStarts ) {
			if ( start < cursor ) continue;
			const element = subject[ start + 1 ] === ':';
			const nameStart = start + ( element ? 2 : 1 );
			const name = /^-?[\w-]*/.exec( subject.slice( nameStart ) )![ 0 ].toLowerCase();
			let end = nameStart + name.length;
			if ( subject[ end ] === '(' ) {
				let depth = 0;
				for ( ; end < subject.length; end++ ) {
					if ( subject[ end ] === '\\' ) { end++; continue; }
					if ( subject[ end ] === '(' ) depth++;
					else if ( subject[ end ] === ')' && --depth === 0 ) { end++; break; }
				}
			}
			if ( element || LEGACY_PSEUDO_ELEMENTS.includes( name ) ) {
				kept += subject.slice( cursor, start );
				pseudoElement = name;
				cursor = subject.length;
				break;
			}
			if ( DYNAMIC.includes( name ) ) {
				kept += subject.slice( cursor, start );
				state.push( name );
				cursor = end;
			}
		}
		kept += subject.slice( cursor );
		const matched = prefix + ( kept.length ? kept : '*' );
		const entry: SelectorMatchPlanEntry = { text };
		if ( matched !== text ) entry.matched_as = matched;
		if ( pseudoElement !== undefined ) entry.pseudo_element = pseudoElement;
		if ( state.length ) entry.state = state;
		if ( parent !== undefined ) entry.resolved = selector;
		entries.push( entry );
	}
	return entries;
}
