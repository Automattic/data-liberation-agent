/**
 * Page facts for the window-height probe of an opened panel.
 *
 * A script can size what it opens from the window height, in the panel's inline
 * styles or in a style rule it writes for it. `createOpenedHeightProbe`
 * addresses those declarations by position, not by node: a runtime may replace
 * the rule, or the element, when it answers a resize.
 * `opened-height-decisions.ts` tells which lengths followed the window.
 */

/** One declaration of an opened panel. `place` is an element's position in the panel, or the address of a rule. */
export interface OpenedLength {
	place: number | string;
	property: string;
	value: string;
}

export interface OpenedHeightProbe {
	/** The declaration blocks by place; `rule` is the top-level rule holding one. */
	blocks(): Map< number | string, { style: CSSStyleDeclaration; rule?: CSSRule } >;
}

/** `rules` are the texts of the top-level rules recorded with the panel; no other rule is read. */
export function createOpenedHeightProbe( { selector, rules }: { selector: string; rules: string[] } ): OpenedHeightProbe {
	const recorded = new Set( rules );
	let addresses: Set< string > | undefined;
	return {
		blocks() {
			const found: ReturnType< OpenedHeightProbe[ 'blocks' ] > = new Map();
			const panel = document.querySelector( selector );
			for ( const [ index, element ] of ( panel ? [ panel, ...Array.from( panel.querySelectorAll( '*' ) ) ] : [] ).entries() ) {
				if ( element.hasAttribute( 'style' ) ) found.set( index, { style: ( element as HTMLElement ).style } );
			}
			if ( ! recorded.size ) return found;
			const known = addresses ?? new Set< string >();
			const repeats = new Map< string, number >();
			const visit = ( list: CSSRuleList, path: string, top?: CSSRule ) => {
				for ( const rule of Array.from( list ) as Array< CSSRule & { selectorText?: string; conditionText?: string; style?: CSSStyleDeclaration; cssRules?: CSSRuleList } > ) {
					const name = `${ path }{${ rule.selectorText ?? rule.conditionText ?? '' }`;
					const repeat = repeats.get( name ) ?? 0;
					repeats.set( name, repeat + 1 );
					const address = `${ name }#${ repeat }`;
					if ( ! top && ! addresses && recorded.has( rule.cssText ) ) known.add( address );
					if ( ! top && ! known.has( address ) ) continue;
					if ( rule.style ) found.set( address, { style: rule.style, rule: top ?? rule } );
					if ( rule.cssRules ) visit( rule.cssRules, address, top ?? rule );
				}
			};
			for ( const sheet of Array.from( document.styleSheets ) ) {
				try {
					visit( sheet.cssRules, '' );
				} catch {
					// A cross-origin sheet hides its rules.
				}
			}
			addresses = known;
			return found;
		},
	};
}

/** Every pixel length the opened panel declares, at the current window height. */
export function collectOpenedLengths( probe: OpenedHeightProbe ): { height: number; lengths: OpenedLength[] } {
	const lengths: OpenedLength[] = [];
	for ( const [ place, { style } ] of probe.blocks() ) {
		for ( const property of Array.from( style ) ) {
			const value = style.getPropertyValue( property ).trim();
			if ( /\dpx/.test( value ) ) lengths.push( { place, property, value } );
		}
	}
	return { height: innerHeight, lengths };
}

/** The same declarations at the current window height; empty where one is gone. */
export function readOpenedLengths( probe: OpenedHeightProbe, lengths: readonly OpenedLength[] ): { height: number; values: string[] } {
	const blocks = probe.blocks();
	return { height: innerHeight, values: lengths.map( ( { place, property } ) => blocks.get( place )?.style.getPropertyValue( property ).trim() ?? '' ) };
}

/** Recorded rule text to its text with the given values. The rules in the page are put back in the same task. */
export function rulesWithLengths( probe: OpenedHeightProbe, lengths: readonly OpenedLength[] ): Record< string, string > {
	const blocks = probe.blocks();
	const changed = lengths.flatMap( ( { place, property, value } ) => {
		const { style, rule } = blocks.get( place ) ?? {};
		return style && rule ? [ { style, rule, property, value, before: style.getPropertyValue( property ), priority: style.getPropertyPriority( property ) } ] : [];
	} );
	const rules = [ ...new Set( changed.map( entry => entry.rule ) ) ].map( rule => ( { rule, text: rule.cssText } ) );
	for ( const { style, property, value, priority } of changed ) style.setProperty( property, value, priority );
	const texts = Object.fromEntries( rules.map( ( { rule, text } ) => [ text, rule.cssText ] ) );
	for ( const { style, property, before, priority } of changed ) style.setProperty( property, before, priority );
	return texts;
}
