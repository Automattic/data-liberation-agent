// src/lib/screenshot/rule-match-facts.ts
//
// In-page collector for the rule match table (blocks-engine#8103, Stage A):
// for every author style rule, the retained elements its selectors match in
// the live document, after the source runtime has run. It runs inside the
// box-tree observation (`observeBoxTree`) at the serialization moment and at
// each later box-tree width, so each viewport's matches describe the same DOM
// its geometry was read from. It is passed into the page by source text, so it
// stays self-contained; the selector plan (`rule-match-decisions.ts`) is a
// parameter.
//
// Rules:
// - Author sheets are `document.styleSheets` whose owner element is retained
//   (carries a node ID the box tree observed). Capture-owned and removed
//   owners are not part of the saved document. Constructed and shadow-root
//   sheets are not walked.
// - `@import`ed sheets become their own sheet entries (`parent`, `import_path`).
// - `@media`, `@supports`, `@container`, `@layer` and other grouping rules are
//   walked; their preludes become `conditions`. Keyframes, font faces and
//   other non-style rules carry no selector and are not listed.
// - A sheet whose rules cannot be read (cross-origin) is listed with
//   `unreadable`. A rule that cannot be matched is listed with an explicit
//   `unmatched_reason` and empty matches: `invalid-selector` (the browser
//   rejects the matched selector), `scoped-rule` (inside `@scope`, which
//   changes what the selector means), `time-budget` or `rule-budget`.
// - Matches are node IDs of retained elements, in document order.
import type { selectorMatchPlan } from './rule-match-decisions.js';
import type { RuleMatchObservation, RuleMatchRule, RuleMatchSheet } from './rule-matches.js';

export const RULE_MATCH_BUDGET = { rules: 50_000, ms: 15_000 };

export function observeRuleMatches( attribute: string, ids: readonly string[], plan: typeof selectorMatchPlan, budget: { rules: number; ms: number } ): RuleMatchObservation {
	const retained = new Set( ids );
	const sheets: RuleMatchSheet[] = [];
	const rules: RuleMatchObservation[ 'rules' ] = [];
	const cache = new Map< string, string[] | string >();
	const started = performance.now();
	const match = ( selector: string ): string[] | string => {
		let hit = cache.get( selector );
		if ( hit !== undefined ) return hit;
		try {
			const found: string[] = [];
			for ( const element of document.querySelectorAll( selector ) ) {
				const id = element.getAttribute( attribute );
				if ( id !== null && retained.has( id ) ) found.push( id );
			}
			hit = found;
		} catch {
			hit = 'invalid-selector';
		}
		cache.set( selector, hit );
		return hit;
	};
	const readRules = ( sheet: CSSStyleSheet ): CSSRuleList | undefined => {
		try { return sheet.cssRules; } catch { return undefined; }
	};
	const visitSheet = ( sheet: CSSStyleSheet, entry: RuleMatchSheet ) => {
		const index = sheets.push( entry ) - 1;
		if ( sheet.media && sheet.media.mediaText ) entry.media = sheet.media.mediaText;
		const list = readRules( sheet );
		if ( ! list ) { entry.unreadable = 'cross-origin'; return; }
		visitList( list, index, [], [], undefined, false );
	};
	const visitList = ( list: CSSRuleList, sheet: number, path: number[], conditions: string[], parent: string | undefined, scoped: boolean ) => {
		for ( let index = 0; index < list.length; index++ ) {
			const rule = list[ index ];
			const at = [ ...path, index ];
			if ( rule.type === 1 ) {
				const styleRule = rule as CSSStyleRule;
				if ( rules.length >= budget.rules ) {
					sheets[ sheet ].omitted_rules = ( sheets[ sheet ].omitted_rules ?? 0 ) + 1;
					continue;
				}
				const planned = plan( styleRule.selectorText, parent );
				const late = performance.now() - started > budget.ms;
				const selectors: RuleMatchRule[ 'selectors' ] = [];
				const matches: string[][] = [];
				for ( const item of planned ) {
					const entry: RuleMatchRule[ 'selectors' ][ number ] & { resolved?: string } = { ...item };
					delete entry.resolved;
					let reason: string | undefined = scoped ? 'scoped-rule' : late ? 'time-budget' : undefined;
					let hit: string[] = [];
					if ( ! reason ) {
						const found = match( entry.matched_as ?? entry.text );
						if ( typeof found === 'string' ) reason = found;
						else hit = found;
					}
					selectors.push( reason ? { ...entry, unmatched_reason: reason } : entry );
					matches.push( hit );
				}
				rules.push( { sheet, path: at, selector: styleRule.selectorText, ...( conditions.length ? { conditions } : {} ), selectors, matches } );
				const nested = styleRule.cssRules;
				if ( nested && nested.length ) {
					const parentText = planned.map( entry => entry.resolved ?? entry.text ).join( ', ' );
					visitList( nested, sheet, at, conditions, parentText, scoped );
				}
				continue;
			}
			if ( rule.type === 3 ) {
				const imported = ( rule as CSSImportRule ).styleSheet;
				const media = ( rule as CSSImportRule ).media?.mediaText;
				if ( imported ) visitSheet( imported, { ...( imported.href ? { href: imported.href } : {} ), parent: sheet, import_path: at, ...( media ? { media } : {} ) } );
				continue;
			}
			// Keyframes (7), font-feature-values (14) and rules without children carry no selector.
			const group = rule as CSSGroupingRule;
			if ( rule.type === 7 || rule.type === 14 || ! ( 'cssRules' in group ) || ! group.cssRules ) continue;
			let prelude: string;
			let scope = scoped;
			const record = rule as unknown as Record< string, unknown >;
			if ( rule.type === 4 ) prelude = `@media ${ ( rule as CSSMediaRule ).media.mediaText }`;
			else if ( rule.type === 12 ) prelude = `@supports ${ ( rule as CSSSupportsRule ).conditionText }`;
			else if ( 'containerName' in record ) prelude = `@container ${ String( record.conditionText ?? '' ) }`.trim();
			else if ( 'start' in record && 'end' in record ) { prelude = '@scope'; scope = true; }
			else if ( 'name' in record && typeof record.name === 'string' ) prelude = `@layer ${ record.name }`.trim();
			else prelude = `@${ /^@([\w-]+)/.exec( rule.cssText )?.[ 1 ] ?? 'group' }`;
			visitList( group.cssRules, sheet, at, [ ...conditions, prelude ], parent, scope );
		}
	};
	let inline = 0;
	for ( const sheet of Array.from( document.styleSheets ) ) {
		const owner = sheet.ownerNode as Element | null;
		const id = owner && owner.getAttribute ? owner.getAttribute( attribute ) : null;
		if ( id === null || ! retained.has( id ) ) continue;
		const entry: RuleMatchSheet = { owner: id };
		if ( sheet.href ) entry.href = sheet.href;
		else entry.inline = inline++;
		visitSheet( sheet, entry );
	}
	return { sheets, rules };
}
