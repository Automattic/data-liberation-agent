// src/lib/screenshot/rule-matches.ts
//
// The box-tree sidecar's rule match table (`rule_matches`,
// `RULE_MATCH_SCHEMA`, blocks-engine#8103 Stage A): every author
// style rule, keyed by sheet, rule index path and selector text, with the node
// IDs each selector of its list matched at each captured viewport. The page
// observes one viewport at a time (`rule-match-facts.ts`); this module merges
// those observations into one table and projects it with its box tree.
//
// Rules:
// - A table lists each rule once. `viewports[name][i]` holds rule `i`'s
//   matches at that viewport, one ID list per selector of its list, or `null`
//   when the rule was not in the document observed at that viewport.
// - Rules are the same rule when sheet, index path and selector text agree.
//   Sheets are the same sheet when their URL (or inline index), importing
//   sheet and import path agree; `owner` is route-local and only labels them.
// - Projection keeps only node IDs the projected tree keeps, and only its
//   declared viewports. Merging another document's viewport renames its IDs
//   to their counterparts and drops IDs without one.
import { RULE_MATCH_SCHEMA } from '../diagnostics/schemas.js';

export type RuleMatchSheet = {
	/** Node ID of the retained `<style>` or `<link>` that owns the sheet. */
	owner?: string;
	/** Absolute URL of a linked or imported sheet. */
	href?: string;
	/** Index among the document's retained inline `<style>` sheets. */
	inline?: number;
	/** The owner's or `@import`'s media list, when it has one. */
	media?: string;
	/** For an `@import`ed sheet: the importing sheet's index, and the import rule's path in it. */
	parent?: number;
	import_path?: number[];
	/** Why the sheet's rules could not be read, so none of them is listed. */
	unreadable?: string;
	/** Style rules past the rule budget, counted rather than listed. */
	omitted_rules?: number;
};

export type RuleMatchSelector = {
	text: string;
	matched_as?: string;
	pseudo_element?: string;
	state?: string[];
	unmatched_reason?: string;
};

export type RuleMatchRule = {
	sheet: number;
	/** Rule index path from the sheet root, through `@media`/`@supports`/`@layer`/nesting. */
	path: number[];
	selector: string;
	/** Preludes of the enclosing grouping rules, outermost first. */
	conditions?: string[];
	selectors: RuleMatchSelector[];
};

/** One viewport's observation, as the page returns it. */
export type RuleMatchObservation = { sheets: RuleMatchSheet[]; rules: Array<RuleMatchRule & { matches: string[][] }> };

export type RuleMatchTable = {
	schema: typeof RULE_MATCH_SCHEMA;
	sheets: RuleMatchSheet[];
	rules: RuleMatchRule[];
	viewports: Record<string, Array<string[][] | null>>;
};

type MapId = (id: string) => string | undefined;

function sheetKeys(sheets: RuleMatchSheet[]): string[] {
	const keys: string[] = [];
	const key = (index: number): string => {
		if (keys[index] !== undefined) return keys[index];
		const sheet = sheets[index];
		const own = sheet.href !== undefined ? `href:${sheet.href}` : `inline:${sheet.inline ?? ''}`;
		const parent = sheet.parent !== undefined && sheet.parent < index ? `${key(sheet.parent)}>${(sheet.import_path ?? []).join('.')}>` : '';
		return keys[index] = parent + own;
	};
	sheets.forEach((_sheet, index) => key(index));
	return keys;
}

const ruleKey = (sheet: string, rule: RuleMatchRule) => `${sheet}\u0000${rule.path.join('.')}\u0000${rule.selector}`;

/** Add one viewport's observation to a table (a new one when absent); the viewport's previous matches are replaced. */
export function addRuleMatchViewport(table: RuleMatchTable | undefined, viewport: string, observation: RuleMatchObservation, mapId: MapId = id => id): RuleMatchTable {
	const next: RuleMatchTable = table
		? { ...table, sheets: [...table.sheets], rules: [...table.rules], viewports: { ...table.viewports } }
		: { schema: RULE_MATCH_SCHEMA, sheets: [], rules: [], viewports: {} };
	const sheetIndex = new Map(sheetKeys(next.sheets).map((key, index) => [key, index]));
	const incomingKeys = sheetKeys(observation.sheets);
	const sheetMap: number[] = [];
	observation.sheets.forEach((sheet, index) => {
		const key = incomingKeys[index];
		let at = sheetIndex.get(key);
		if (at === undefined) {
			const { owner, parent, ...rest } = sheet;
			const mapped = owner === undefined ? undefined : mapId(owner);
			at = next.sheets.push({ ...(mapped !== undefined ? { owner: mapped } : {}), ...rest, ...(parent !== undefined ? { parent: sheetMap[parent] } : {}) }) - 1;
			sheetIndex.set(key, at);
		}
		sheetMap[index] = at;
	});
	const allSheetKeys = sheetKeys(next.sheets);
	const ruleIndex = new Map(next.rules.map((rule, index) => [ruleKey(allSheetKeys[rule.sheet], rule), index]));
	const matches: Array<string[][] | null> = next.rules.map(() => null);
	for (const { matches: observed, ...rule } of observation.rules) {
		const sheet = sheetMap[rule.sheet];
		const mapped = { ...rule, sheet };
		const key = ruleKey(allSheetKeys[sheet], mapped);
		let at = ruleIndex.get(key);
		if (at === undefined) {
			at = next.rules.push(mapped) - 1;
			ruleIndex.set(key, at);
			for (const name of Object.keys(next.viewports)) next.viewports[name] = [...next.viewports[name], null];
			matches.push(null);
		}
		matches[at] = observed.map(ids => ids.map(mapId).filter((id): id is string => id !== undefined));
	}
	next.viewports[viewport] = matches;
	return next;
}

/** The observation one viewport of a table holds, for merging into another table. */
export function ruleMatchViewport(table: RuleMatchTable, viewport: string): RuleMatchObservation | undefined {
	const matches = table.viewports[viewport];
	if (!matches) return undefined;
	return { sheets: table.sheets, rules: table.rules.flatMap((rule, index) => matches[index] ? [{ ...rule, matches: matches[index]! }] : []) };
}

/** Keep only the IDs a projected tree keeps, at its declared viewports. */
export function projectRuleMatches(table: RuleMatchTable, kept: ReadonlySet<string>, viewports: readonly string[]): RuleMatchTable {
	return {
		...table,
		viewports: Object.fromEntries(viewports.filter(name => Object.hasOwn(table.viewports, name)).map(name => [name,
			table.viewports[name].map(rule => rule && rule.map(ids => ids.filter(id => kept.has(id))))])),
	};
}

/**
 * Add elements of another document to a table under new IDs: wherever the other
 * table's selector matched `from` at a viewport, `to` is matched too.
 */
export function graftRuleMatches(table: RuleMatchTable, other: RuleMatchTable, pairs: ReadonlyArray<[from: string, to: string]>, viewports: readonly string[]): RuleMatchTable {
	if (!pairs.length) return table;
	const renamed = new Map(pairs);
	let next = table;
	for (const viewport of viewports) {
		const observed = ruleMatchViewport(other, viewport);
		if (!observed) continue;
		const own = ruleMatchViewport(next, viewport) ?? { sheets: next.sheets, rules: [] };
		// Merge the grafted IDs into the table's own observation of this viewport.
		const grafted = addRuleMatchViewport(undefined, viewport, own);
		const additions = addRuleMatchViewport(grafted, '__graft', observed, id => renamed.get(id));
		const merged = additions.rules.map((rule, index) => {
			const base = additions.viewports[viewport][index];
			const extra = additions.viewports.__graft[index];
			if (!extra || !extra.some(ids => ids.length)) return base ? { ...rule, matches: base } : undefined;
			return { ...rule, matches: rule.selectors.map((_selector, position) => [...(base?.[position] ?? []), ...extra[position]]) };
		}).filter((rule): rule is RuleMatchRule & { matches: string[][] } => rule !== undefined);
		next = addRuleMatchViewport(next, viewport, { sheets: additions.sheets, rules: merged });
	}
	return next;
}
