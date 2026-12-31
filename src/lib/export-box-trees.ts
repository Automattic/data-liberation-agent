import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { NODE_ID_ATTRIBUTE, type BoxTree } from './screenshot/box-tree.js';
import { scriptlessHash } from './screenshot/scriptless-hash.js';
import { resolvePage } from './site-includes.js';
import { rewriteCssUrlReferences } from './css-url-escapes.js';
import { RESPONSIVE_PROJECTION_CLASS_PREFIX } from './viewport-correspondence.js';
import type { WebsiteInventory } from './website-inventory.js';
import { BOX_TREE_SCHEMA, EXPORT_BOX_TREE_SCHEMA } from './diagnostics/schemas.js';
import { addRuleMatchViewport, graftRuleMatches, projectRuleMatches, ruleMatchViewport, type RuleMatchTable } from './screenshot/rule-matches.js';

const ALTERNATE_DEVICE_DOCUMENTS = ['mobile', 'middle', 'tablet'].map(profile => ({
	profile,
	className: 'data-blocks-engine-capture-' + profile + '-document',
}));
const DEVICE_DOCUMENT_WRAPPERS = ALTERNATE_DEVICE_DOCUMENTS.map(({ className }) => '.' + className).join(', ');
const DESKTOP_DOCUMENT_WRAPPER = '.data-blocks-engine-capture-desktop-document';
/** A document the visitor's identity selects, served whole at every width. */
const DEVICE_SELECTED_DOCUMENT = '[data-blocks-engine-capture-device-document]';
const MOBILE_ONLY_FRAGMENT = '.data-blocks-engine-capture-mobile-only';
/** Names the device whose capture a reconciled island was copied from. */
const DEVICE_ISLAND = 'data-blocks-engine-capture-device-only';
const DEVICE_BOX_NODE = 'data-blocks-engine-capture-device-box-node';

const mentionsAlternateDocument = (html: string): boolean =>
	ALTERNATE_DEVICE_DOCUMENTS.some(({ className }) => html.includes(className));

/**
 * Alternate device captures stamp route-local IDs independently, so namespace
 * their whole subtrees. Phone-only fragments grafted into the desktop document
 * carry phone IDs as well (#1994), and so does every device-only island
 * reconciliation copies into the default document: an island's IDs are those of
 * the device it names, and left bare they repeat unrelated default-document IDs,
 * which costs both elements their evidence.
 */
export function namespaceExportBoxTreeIds(html: string): string {
	return numberDialogCopies(namespaceDeviceIds(html));
}

const DIALOG_PANEL = 'data-blocks-engine-capture-dialog-panel';
const DIALOG_TRIGGER = 'data-blocks-engine-capture-dialog-trigger';
/** Dialog markup saved for replay: the opened state on a trigger, the resting one on its panel. */
const PANEL_STATE = 'data-blocks-engine-capture-dialog-panel-state';
const EXISTING_PANEL = 'data-blocks-engine-capture-existing-panel';
/** `n5.copy2` is the second copy of captured node `n5`. */
const DIALOG_COPY = /^(.+)\.copy(\d+)$/;

/**
 * Every button of a modal gets its own panel holding a copy of the same captured
 * dialog, so the copies repeat its IDs. The first keeps them; number the others,
 * in the panel and in the replay markup saved for it, which consumers build the
 * dialog from.
 */
function numberDialogCopies(html: string): string {
	if (!html.includes(DIALOG_PANEL + '=')) return html;
	const $ = cheerio.load(html);
	const owned = new Map<Element | undefined, Element[]>();
	for (const element of $(`[${NODE_ID_ATTRIBUTE}]`).toArray() as Element[]) {
		const panel = $(element).closest(`[${DIALOG_PANEL}]`).get(0) as Element | undefined;
		const elements = owned.get(panel);
		if (elements) elements.push(element);
		else owned.set(panel, [element]);
	}
	const idOf = (element: Element): string => element.attribs[NODE_ID_ATTRIBUTE];
	const taken = new Set((owned.get(undefined) ?? []).map(idOf));
	let changed = false;
	for (const panel of $(`[${DIALOG_PANEL}]`).toArray() as Element[]) {
		const elements = owned.get(panel) ?? [];
		if (elements.some(element => taken.has(idOf(element)))) {
			let copy = 2;
			while (elements.some(element => taken.has(`${idOf(element)}.copy${copy}`))) copy++;
			const numbered = new Map(elements.map(element => [idOf(element), `${idOf(element)}.copy${copy}`]));
			for (const element of elements) element.attribs[NODE_ID_ATTRIBUTE] = numbered.get(idOf(element))!;
			const renumber = (element: Element, attribute: string): void => {
				const state = element.attribs[attribute];
				if (state) element.attribs[attribute] = state.replace(SAVED_NODE_ID, (match, before: string, id: string) => numbered.has(id) ? before + numbered.get(id) : match);
			};
			renumber(panel, EXISTING_PANEL);
			$(`[${DIALOG_TRIGGER}]`).filter((_i, trigger) => $(trigger).attr(DIALOG_TRIGGER) === panel.attribs[DIALOG_PANEL])
				.each((_i, trigger) => renumber(trigger as Element, PANEL_STATE));
			changed = true;
		}
		for (const element of elements) taken.add(idOf(element));
	}
	return changed ? $.html() : html;
}

/** A node ID inside markup that is itself a JSON string. */
const SAVED_NODE_ID = new RegExp(`(${NODE_ID_ATTRIBUTE}=\\\\?["'])([^"'\\\\]+)`, 'g');

function namespaceDeviceIds(html: string): string {
	if (!html.includes(NODE_ID_ATTRIBUTE)) return html;
	if (!mentionsAlternateDocument(html) && !html.includes('data-blocks-engine-capture-mobile-only') && !html.includes(DEVICE_ISLAND)) return html;
	const $ = cheerio.load(html);
	const stamped = '[' + NODE_ID_ATTRIBUTE + ']';
	for (const { profile, className } of ALTERNATE_DEVICE_DOCUMENTS) {
		const prefix = profile + ':';
		$('.' + className).find(stamped).addBack(stamped).each((_i, element) => {
			const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
			if (!id.startsWith(prefix)) $(element).attr(NODE_ID_ATTRIBUTE, prefix + id);
		});
	}
	$(MOBILE_ONLY_FRAGMENT).filter((_index, fragment) => $(fragment).closest(DEVICE_DOCUMENT_WRAPPERS).length === 0).each((_index, fragment) => {
		$(fragment).find(stamped).addBack(stamped).each((_i, element) => {
			const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
			// Nested fragments are visited once per enclosing fragment.
			if (!id.startsWith('mobile:')) $(element).attr(NODE_ID_ATTRIBUTE, 'mobile:' + id);
		});
	});
	$(`[${DEVICE_ISLAND}]`).filter((_index, island) => $(island).closest(DEVICE_DOCUMENT_WRAPPERS).length === 0
		&& $(island).parents(`[${DEVICE_ISLAND}]`).length === 0).each((_index, island) => {
		const prefix = $(island).attr(DEVICE_ISLAND)! + ':';
		$(island).find(stamped).addBack(stamped).each((_i, element) => {
			const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
			if (!id.startsWith(prefix)) $(element).attr(NODE_ID_ATTRIBUTE, prefix + id);
		});
	});
	return $.html();
}

/** Whether the page serves a separate document for another device or width. */
const hasDeviceDocuments = (html: string): boolean =>
	mentionsAlternateDocument(html) && cheerio.load(html)(DEVICE_DOCUMENT_WRAPPERS).length > 0;

/**
 * Largest box-tree sidecar export writes, including JSON encoding and newline.
 * Coupled to Static Site Importer's compiler `max_file_bytes` (10 MiB): it refuses
 * the whole request bundle when any source file is over it, so an oversized sidecar
 * would turn optional geometry evidence into a failed import. Change both together.
 */
export const MAX_BOX_TREE_FILE_BYTES = 10 * 1024 * 1024;

/** Box-tree sidecar bound to a final page plus the shared parts it includes. */
export type ExportBoxTree = BoxTree & { includes?: Record<string, string> };

type BoxObservation = BoxTree['nodes'][string]['viewports'][string];
type CompactBox = Omit<BoxObservation, 'used_styles' | 'pseudo'> & { used_styles: number };
type CompactObservation = CompactBox & { pseudo?: { before?: CompactBox & { content: string }; after?: CompactBox & { content: string } } };
export type CompactExportBoxTree = Omit<ExportBoxTree, 'schema' | 'nodes'> & {
	schema: typeof EXPORT_BOX_TREE_SCHEMA;
	styles: Array<Record<string, string>>;
	nodes: Record<string, { children: string[]; viewports: Record<string, CompactObservation> }>;
};

/** Lossless: the same tree with each distinct `used_styles` object stored once. */
export function compactBoxTree(tree: ExportBoxTree): CompactExportBoxTree {
	const styles: Array<Record<string, string>> = [];
	const indexes = new Map<string, number>();
	const intern = (used: Record<string, string>): number => {
		const key = JSON.stringify(used);
		let index = indexes.get(key);
		if (index === undefined) {
			index = styles.push(used) - 1;
			indexes.set(key, index);
		}
		return index;
	};
	const nodes: CompactExportBoxTree['nodes'] = {};
	for (const [id, node] of Object.entries(tree.nodes)) {
		const viewports: Record<string, CompactObservation> = {};
		for (const [name, { pseudo, ...observation }] of Object.entries(node.viewports)) {
			const compact: CompactObservation = { ...observation, used_styles: intern(observation.used_styles) };
			if (pseudo) {
				compact.pseudo = {};
				for (const side of ['before', 'after'] as const) {
					const value = pseudo[side];
					if (value) compact.pseudo[side] = { ...value, used_styles: intern(value.used_styles) };
				}
			}
			viewports[name] = compact;
		}
		nodes[id] = { ...node, viewports };
	}
	return { ...tree, schema: EXPORT_BOX_TREE_SCHEMA, styles, nodes };
}

/** Maps one captured `url(...)` token, as seen by the route at `documentUrl`, to its exported URL. */
export type BoxTreeUrlLocalizer = (url: string, documentUrl: string) => string;

/**
 * Computed styles name the live source URLs the browser resolved. Route every
 * `url(...)` in each node and pseudo observation (styles and pseudo `content`)
 * through the export's portable-reference resolution, so the sidecar names the
 * same website-local files as the page and its CSS. Unmapped URLs keep their value.
 * Runs before compaction, so styles that become identical are stored once.
 */
export function localizeBoxTreeUrls<T extends BoxTree>(tree: T, documentUrl: string, localize: BoxTreeUrlLocalizer): T {
	const values = new Map<string, string>();
	const value = (text: string): string => {
		if (!/url\(/i.test(text)) return text;
		let local = values.get(text);
		if (local === undefined) values.set(text, local = rewriteCssUrlReferences(text, url => localize(url, documentUrl)));
		return local;
	};
	const styles = new Map<Record<string, string>, Record<string, string>>();
	const used = (record: Record<string, string>): Record<string, string> => {
		let local = styles.get(record);
		if (!local) styles.set(record, local = Object.fromEntries(Object.entries(record).map(([property, text]) => [property, value(text)])));
		return local;
	};
	const nodes: BoxTree['nodes'] = {};
	for (const [id, node] of Object.entries(tree.nodes)) {
		const viewports: BoxTree['nodes'][string]['viewports'] = {};
		for (const [name, observation] of Object.entries(node.viewports)) {
			const local: BoxObservation = { ...observation, used_styles: used(observation.used_styles) };
			if (observation.pseudo) {
				local.pseudo = {};
				for (const side of ['before', 'after'] as const) {
					const pseudo = observation.pseudo[side];
					if (pseudo) local.pseudo[side] = { ...pseudo, content: value(pseudo.content), used_styles: used(pseudo.used_styles) };
				}
			}
			viewports[name] = local;
		}
		nodes[id] = { ...node, viewports };
	}
	// Rule keys name the sheet the page links, so a linked sheet's URL is localized like the page's.
	const rule_matches = tree.rule_matches && { ...tree.rule_matches, sheets: tree.rule_matches.sheets.map(sheet => sheet.href === undefined ? sheet : { ...sheet, href: localize(sheet.href, documentUrl) }) };
	return { ...tree, nodes, ...(rule_matches ? { rule_matches } : {}) };
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Collapsing width layouts into one document renames a class that means a
 * different rule at each width (`.c12` becomes `…-class-<hash>`), and the
 * capture's matches predate the rename. Drop a match the published element no
 * longer makes because it, or an ancestor the selector may name, had a class of
 * the selector renamed. Every other match stands: the capture browser saw it.
 */
function withoutRenamedMatches(table: RuleMatchTable, $: cheerio.CheerioAPI): RuleMatchTable {
	const alias = new RegExp(`^${RESPONSIVE_PROJECTION_CLASS_PREFIX}(?:desktop-)?class-([0-9a-f]{12})(?:-\\d+)?$`);
	const elements = new Map($(`[${NODE_ID_ATTRIBUTE}]`).toArray().map(element => [$(element).attr(NODE_ID_ATTRIBUTE)!, element]));
	const renamedOf = new Map<unknown, Set<string>>();
	const renamed = (element: Element): Set<string> => {
		let found = renamedOf.get(element);
		if (!found) {
			const own = ($(element).attr('class') ?? '').split(/\s+/).flatMap(token => alias.exec(token)?.[1] ?? []);
			const inherited = element.parent && element.parent.type !== 'root' ? renamed(element.parent as Element) : new Set<string>();
			renamedOf.set(element, found = own.length ? new Set([...inherited, ...own]) : inherited);
		}
		return found;
	};
	if (![...elements.values()].some(element => renamed(element).size)) return table;
	const hashes = new Map<string, string[]>();
	const classHashes = (selector: string): string[] => {
		let found = hashes.get(selector);
		if (!found) hashes.set(selector, found = [...selector.matchAll(/\.((?:\\.|[\w-]|[^\x00-\x7f])+)/g)].map(match => sha256(match[1].replace(/\\(.)/g, '$1')).slice(0, 12)));
		return found;
	};
	const stands = (id: string, selector: string): boolean => {
		const element = elements.get(id);
		if (!element || !classHashes(selector).some(hash => renamed(element).has(hash))) return true;
		try { return $(element).is(selector); } catch { return false; }
	};
	return { ...table, viewports: Object.fromEntries(Object.entries(table.viewports).map(([name, rules]) => [name,
		rules.map((matches, rule) => matches && matches.map((ids, position) => {
			const { text, matched_as } = table.rules[rule].selectors[position];
			return ids.filter(id => stands(id, matched_as ?? text));
		}))])) };
}

/**
 * Project captured observations onto the include-resolved document. An element is
 * observed only when its node ID occurs exactly once there, was captured for this
 * route and carries an observation for every declared viewport; duplicated, foreign,
 * partially observed and unstamped elements stay unobserved, and `children` traverse
 * through them to the nearest observed descendants. Undeclared observations are not
 * carried.
 */
export function projectExportBoxTree(html: string, source: BoxTree, sourcePath: string, bytes: Buffer, includes: Record<string, string> = {}): ExportBoxTree {
	const $ = cheerio.load(html);
	const stamped = $(`[${NODE_ID_ATTRIBUTE}]`).toArray();
	const occurrences = new Map<string, number>();
	for (const element of stamped) {
		const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
		occurrences.set(id, (occurrences.get(id) ?? 0) + 1);
	}
	const declared = Object.keys(source.viewports);
	const observed = (id: string | undefined): id is string =>
		id !== undefined && occurrences.get(id) === 1 && Object.hasOwn(source.nodes, id)
		&& declared.every(viewport => Object.hasOwn(source.nodes[id].viewports, viewport));
	const nodes: BoxTree['nodes'] = {};
	for (const element of stamped) {
		const id = $(element).attr(NODE_ID_ATTRIBUTE);
		if (observed(id)) nodes[id] = { children: [], viewports: Object.fromEntries(declared.map(viewport => [viewport, source.nodes[id].viewports[viewport]])) };
	}
	for (const element of stamped) {
		const id = $(element).attr(NODE_ID_ATTRIBUTE);
		if (!observed(id)) continue;
		let parent = element.parent;
		while (parent && parent.type !== 'root') {
			const parentId = $(parent).attr(NODE_ID_ATTRIBUTE);
			if (observed(parentId)) { nodes[parentId].children.push(id); break; }
			parent = parent.parent;
		}
	}
	const rule_matches = source.rule_matches && withoutRenamedMatches(projectRuleMatches(source.rule_matches, new Set(Object.keys(nodes)), declared), $);
	return { schema: source.schema, viewports: source.viewports, source_path: sourcePath,
		source_hash: sha256(bytes), scriptless_source_hash: scriptlessHash(bytes), ...(Object.keys(includes).length ? { includes } : {}), nodes,
		...(rule_matches && declared.every(viewport => Object.hasOwn(rule_matches.viewports, viewport)) ? { rule_matches } : {}) };
}

/** Element identity independent of route-local numbering: tag plus authored `id`. */
const signaturesOf = (html: string): Map<string, string> => {
	const $ = cheerio.load(html);
	return new Map($(`[${NODE_ID_ATTRIBUTE}]`).toArray().map(element => [$(element).attr(NODE_ID_ATTRIBUTE)!, `${element.tagName}#${$(element).attr('id') ?? ''}`]));
};

const rootsOf = (tree: BoxTree): string[] => {
	const children = new Set(Object.values(tree.nodes).flatMap(node => node.children));
	return Object.keys(tree.nodes).filter(id => !children.has(id));
};

/** Longest common subsequence of two sibling lists by signature; bounded per parent. */
const alignSiblings = (left: string[], right: string[], key: (side: 0 | 1, id: string) => string | undefined): Array<[string, string]> => {
	if (left.length * right.length > 1_000_000) return [];
	const lengths = Array.from({ length: left.length + 1 }, () => new Uint32Array(right.length + 1));
	for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--) {
		const same = key(0, left[i]) !== undefined && key(0, left[i]) === key(1, right[j]);
		lengths[i][j] = same ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
	}
	const pairs: Array<[string, string]> = [];
	for (let i = 0, j = 0; i < left.length && j < right.length;) {
		if (key(0, left[i]) !== undefined && key(0, left[i]) === key(1, right[j])) pairs.push([left[i++], right[j++]]);
		else if (lengths[i + 1][j] >= lengths[i][j + 1]) i++;
		else j++;
	}
	return pairs;
};

/**
 * The exported page is one document served at every width, so its sidecar must carry
 * the phone observation too (#1943). Phone and desktop captures stamp route-local IDs
 * independently, in document order, so equal IDs need not name the same element: an
 * element absent from one document shifts every later number. Correspondence is
 * structural instead: matched parents (starting at the roots) align their children
 * by tag and authored `id`. A desktop node takes its counterpart's `mobile`
 * observation unless the desktop capture already observed this document at that
 * viewport. Unmatched nodes stay without one and are dropped at projection. The phone
 * capture's other viewports describe the phone document, never this one.
 */
export function mergeMobileBoxTree(desktop: BoxTree, desktopHtml: string, mobile: BoxTree, mobileHtml: string): BoxTree {
	const size = mobile.viewports.mobile;
	if (!size) return desktop;
	const signatures = [signaturesOf(desktopHtml), signaturesOf(mobileHtml)] as const;
	const trees = [desktop, mobile] as const;
	const key = (side: 0 | 1, id: string) => Object.hasOwn(trees[side].nodes, id) ? signatures[side].get(id) : undefined;
	const counterpart = new Map<string, string>();
	const pending = alignSiblings(rootsOf(desktop), rootsOf(mobile), key);
	for (let pair = pending.pop(); pair; pair = pending.pop()) {
		const [left, right] = pair;
		counterpart.set(left, right);
		pending.push(...alignSiblings(desktop.nodes[left].children, mobile.nodes[right].children, key));
	}
	const nodes: BoxTree['nodes'] = {};
	for (const [id, node] of Object.entries(desktop.nodes)) {
		const match = counterpart.get(id);
		const observation = node.viewports.mobile ?? (match === undefined ? undefined : mobile.nodes[match].viewports.mobile);
		nodes[id] = { children: node.children, viewports: { ...node.viewports, ...(observation ? { mobile: observation } : {}) } };
	}
	// The phone capture's matches at phone width, renamed to desktop counterparts, unless the
	// desktop capture matched this document there itself.
	let rule_matches = desktop.rule_matches;
	const phoneMatches = mobile.rule_matches && ruleMatchViewport(mobile.rule_matches, 'mobile');
	if (rule_matches && phoneMatches && !Object.hasOwn(rule_matches.viewports, 'mobile')) {
		const desktopOf = new Map([...counterpart].map(([left, right]) => [right, left]));
		rule_matches = addRuleMatchViewport(rule_matches, 'mobile', phoneMatches, id => desktopOf.get(id));
	}
	return { ...desktop, viewports: { ...desktop.viewports, mobile: desktop.viewports.mobile ?? size }, nodes, ...(rule_matches ? { rule_matches } : {}) };
}

/**
 * An element another device's capture contributed to the page, a phone-only
 * fragment (#1994), a reconciled device-only island or part of that device's own
 * identity-selected document, is that
 * capture's own element, renamed `<device>:<id>`; no desktop node corresponds to
 * it, so `mergeMobileBoxTree` cannot reach it. Its evidence is that capture's
 * observation of the element, at every viewport the sidecar declares: the device's
 * width is where it renders, and at other widths the capture's device-island gate,
 * not its box, decides that it stays hidden. A phone rendering the assembly
 * adopted in place of a desktop placeholder link renders at every width, and the
 * phone capture's observation at each declared viewport is of that rendering. An
 * element whose captured node has another tag, or was not observed at a declared
 * viewport's exact size, stays unobserved.
 */
export function graftDeviceObservations(tree: BoxTree, html: string, device: string, captured: BoxTree, capturedHtml: string): BoxTree {
	const prefix = `${device}:`;
	if (!html.includes(`${NODE_ID_ATTRIBUTE}="${prefix}`) && !html.includes(DEVICE_BOX_NODE)) return tree;
	const declared = Object.keys(tree.viewports);
	if (!declared.every(name => captured.viewports[name]?.width === tree.viewports[name].width && captured.viewports[name].height === tree.viewports[name].height)) return tree;
	const $ = cheerio.load(html);
	const tags = new Map([...signaturesOf(capturedHtml)].map(([id, signature]) => [id, signature.slice(0, signature.indexOf('#'))]));
	const nodes: BoxTree['nodes'] = { ...tree.nodes };
	const grafted: Array<[string, string]> = [];
	// Every element in the device's namespace: its own document, grafted fragments,
	// islands, and phone renderings the assembly adopted in place of a desktop placeholder.
	$(`[${NODE_ID_ATTRIBUTE}^="${prefix}"]`).each((_i, element) => {
		const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
		const capturedId = id.slice(prefix.length);
		const node = Object.hasOwn(captured.nodes, capturedId) ? captured.nodes[capturedId] : undefined;
		if (!node || Object.hasOwn(nodes, id) || tags.get(capturedId) !== (element as Element).tagName
			|| !declared.every(viewport => Object.hasOwn(node.viewports, viewport))) return;
		nodes[id] = { children: [], viewports: Object.fromEntries(declared.map(viewport => [viewport, node.viewports[viewport]])) };
		grafted.push([capturedId, id]);
	});
	// A shared element keeps its default node id. Its device counterpart is
	// direct evidence, not a new node and not a match by route-local number.
	if (tree.viewports[device]) $(`[${DEVICE_BOX_NODE}][${NODE_ID_ATTRIBUTE}]`).each((_i, element) => {
		const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
		let other: unknown;
		try { other = JSON.parse($(element).attr(DEVICE_BOX_NODE)!)?.[device]; } catch { return; }
		if (typeof other !== 'string') return;
		const observation = other && Object.hasOwn(captured.nodes, other) ? captured.nodes[other].viewports[device] : undefined;
		if (!observation || !Object.hasOwn(nodes, id) || tags.get(other) !== (element as Element).tagName) return;
		nodes[id] = { ...nodes[id], viewports: { ...nodes[id].viewports, [device]: observation } };
	});
	const rule_matches = tree.rule_matches && captured.rule_matches ? graftRuleMatches(tree.rule_matches, captured.rule_matches, grafted, declared) : tree.rule_matches;
	return { ...tree, nodes, ...(rule_matches ? { rule_matches } : {}) };
}

/** A numbered dialog copy is the captured dialog again, so it carries the original's evidence. */
export function graftDialogCopies(tree: BoxTree, html: string): BoxTree {
	if (!html.includes(DIALOG_PANEL + '=')) return tree;
	const $ = cheerio.load(html);
	const declared = Object.keys(tree.viewports);
	const nodes: BoxTree['nodes'] = { ...tree.nodes };
	const copies = new Map<string, Array<[string, string]>>();
	$(`[${DIALOG_PANEL}] [${NODE_ID_ATTRIBUTE}], [${DIALOG_PANEL}][${NODE_ID_ATTRIBUTE}]`).each((_i, element) => {
		const id = $(element).attr(NODE_ID_ATTRIBUTE)!;
		const [, original, copy] = DIALOG_COPY.exec(id) ?? [];
		if (!original || !Object.hasOwn(tree.nodes, original) || Object.hasOwn(nodes, id)) return;
		nodes[id] = { children: [], viewports: tree.nodes[original].viewports };
		const pairs = copies.get(copy);
		if (pairs) pairs.push([original, id]);
		else copies.set(copy, [[original, id]]);
	});
	if (!copies.size) return tree;
	let { rule_matches } = tree;
	// One element maps to one new ID per call, so graft each copy on its own.
	if (rule_matches) for (const pairs of copies.values()) rule_matches = graftRuleMatches(rule_matches, tree.rule_matches!, pairs, declared);
	return { ...tree, nodes, ...(rule_matches ? { rule_matches } : {}) };
}

/**
 * Called after all HTML rewrites, including shared-part extraction, inside publication.
 * Sidecars are website files (`website/box-tree/<route>.json`), not receipt reports:
 * importers recognize them by path, and listing them as reports too would deliver each
 * file twice. `source_path` and `includes` keys use capture-root paths
 * (`website/about/index.html`), the virtual root importers address artifact files by.
 * Returns the capture-root paths written.
 */
export function writeExportBoxTrees(captureRoot: string, websiteDir: string, pages: Array<{ sourcePath: string; mobileSourcePath?: string; path: string; url?: string }>, inventory: WebsiteInventory, excludedBoxTrees: ReadonlyMap<string, number> = new Map(), maxFileBytes = MAX_BOX_TREE_FILE_BYTES, localizeUrl?: BoxTreeUrlLocalizer): string[] {
	const directory = join(captureRoot, 'box-tree');
	if (!existsSync(directory)) return [];
	const sources = new Map<string, string>();
	for (const file of readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.json'))) {
		const path = join(directory, file);
		const tree = JSON.parse(readFileSync(path, 'utf8')) as BoxTree;
		if (tree.schema === BOX_TREE_SCHEMA) sources.set(tree.source_path, path);
	}
	const written: string[] = [];
	for (const page of pages) {
		const path = `box-tree/${page.path.replace(/\.html$/, '.json')}`;
		if (excludedBoxTrees.has(path)) continue;
		const source = sources.get(page.sourcePath);
		if (!source) continue;
		const bytes = readFileSync(join(websiteDir, page.path));
		let captured = JSON.parse(readFileSync(source, 'utf8')) as BoxTree;
		const file = join(websiteDir, page.path);
		let resolved: ReturnType<typeof resolvePage>;
		try {
			resolved = resolvePage(websiteDir, file);
		} catch {
			// An unresolvable include leaves the page without evidence rather than unbound evidence.
			continue;
		}
		const mobileSource = sources.get(page.mobileSourcePath ?? page.sourcePath.replace(/^html\//, 'html-mobile/'));
		const mobile = mobileSource ? JSON.parse(readFileSync(mobileSource, 'utf8')) as BoxTree : undefined;
		const capturedHtml = (tree: BoxTree): string => {
			const path = join(captureRoot, tree.source_path);
			return existsSync(path) ? readFileSync(path, 'utf8') : '';
		};
		let projectedHtml = resolved.html;
		let widthSelected = false;
		if (hasDeviceDocuments(resolved.html)) {
			const $ = cheerio.load(resolved.html);
			// A device-selected document is shown at every width, as its own capture observed
			// it, so all of them keep their evidence. A width-selected one is not.
			widthSelected = $(DEVICE_SELECTED_DOCUMENT).length === 0;
			if (widthSelected) {
				const desktopViewport = captured.viewports.desktop;
				if (!desktopViewport) continue;
				// This page serves its desktop document only at desktop widths, and the desktop
				// capture observed exactly that document there, so the sidecar declares the
				// desktop viewport and its desktop nodes keep their evidence. The phone and middle
				// documents stay unobserved rather than projecting one width's geometry onto another.
				captured = { ...captured, viewports: { desktop: desktopViewport },
					nodes: Object.fromEntries(Object.entries(captured.nodes).map(([id, node]) => [id, { ...node, viewports: Object.fromEntries(Object.entries(node.viewports).filter(([name]) => name === 'desktop')) }])) };
			}
			// The wrappers are not the captured body.
			$(`${DESKTOP_DOCUMENT_WRAPPER}, ${DEVICE_DOCUMENT_WRAPPERS}`).removeAttr(NODE_ID_ATTRIBUTE);
			projectedHtml = $.html();
		} else if (mobile) {
			captured = mergeMobileBoxTree(captured, capturedHtml(captured), mobile, capturedHtml(mobile));
		}
		for (const { profile } of widthSelected ? [] : ALTERNATE_DEVICE_DOCUMENTS) {
			const deviceSource = profile === 'mobile' ? mobileSource : sources.get(page.sourcePath.replace(/^html\//, `html-${profile}/`));
			if (!deviceSource || (!resolved.html.includes(`${NODE_ID_ATTRIBUTE}="${profile}:`) && !resolved.html.includes(DEVICE_BOX_NODE))) continue;
			const device = profile === 'mobile' ? mobile! : JSON.parse(readFileSync(deviceSource, 'utf8')) as BoxTree;
			captured = graftDeviceObservations(captured, projectedHtml, profile, device, capturedHtml(device));
		}
		captured = graftDialogCopies(captured, projectedHtml);
		const includes: Record<string, string> = {};
		for (const part of resolved.files.filter(path => path !== resolve(file)).map(path => relative(resolve(websiteDir), path).split('\\').join('/')).sort())
			includes[`website/${part}`] = sha256(readFileSync(join(websiteDir, part)));
		const projected = projectExportBoxTree(projectedHtml, captured, `website/${page.path}`, bytes, includes);
		const tree = localizeUrl && page.url ? localizeBoxTreeUrls(projected, page.url, localizeUrl) : projected;
		// A captured resource must never be overwritten by generated evidence.
		if (existsSync(join(websiteDir, path))) continue;
		let content = JSON.stringify(compactBoxTree(tree)) + '\n';
		// The rule table is optional evidence: never let it cost the geometry its sidecar.
		if (Buffer.byteLength(content) > maxFileBytes && tree.rule_matches) {
			process.stderr.write(`[budget] box-tree sidecar website/${path} is over the ${maxFileBytes}-byte per-file limit with its rule match table; writing it without the table\n`);
			content = JSON.stringify(compactBoxTree({ ...tree, rule_matches: undefined })) + '\n';
		}
		const contentBytes = Buffer.byteLength(content);
		// Optional evidence: the page imports without it, but not with a file the importer refuses.
		if (contentBytes > maxFileBytes) {
			process.stderr.write(`[budget] box-tree sidecar website/${path} is ${contentBytes} bytes, over the ${maxFileBytes}-byte per-file limit; not written\n`);
			continue;
		}
		mkdirSync(dirname(join(websiteDir, path)), { recursive: true });
		writeFileSync(join(websiteDir, path), content);
		inventory.add(path);
		written.push(`website/${path}`);
	}
	return written;
}
