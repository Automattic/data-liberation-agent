import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import * as cheerio from 'cheerio';
import type { AnyNode, Element as TagElement } from 'domhandler';
import type { Page } from 'playwright';
import { normalizeRetainedDocument } from './retained-document.js';
import { portStaticShadowContent } from './shadow-content.js';
import { BOX_TREE_SCHEMA } from '../diagnostics/schemas.js';
import { scriptlessHash } from './scriptless-hash.js';
import { RULE_MATCH_BUDGET, observeRuleMatches } from './rule-match-facts.js';
import { selectorMatchPlan } from './rule-match-decisions.js';
import { addRuleMatchViewport, type RuleMatchObservation, type RuleMatchTable } from './rule-matches.js';
import { SETTLE_WINDOWS } from './settle-windows.js';

export const NODE_ID_ATTRIBUTE = 'data-blocks-engine-node-id';

/** The v2 used-style vocabulary, including paint, typography and placement. */
export const BOX_TREE_STYLES = [
	'display', 'position', 'box-sizing', 'overflow-x', 'overflow-y',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'row-gap', 'column-gap', 'flex-direction', 'flex-wrap', 'justify-content',
	'align-items', 'align-content', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-self', 'order',
	'grid-template-columns', 'grid-template-rows', 'grid-auto-columns', 'grid-auto-rows',
	'grid-auto-flow', 'grid-column-start', 'grid-column-end', 'grid-row-start', 'grid-row-end',
	'justify-items', 'justify-self', 'background-color', 'background-image', 'border-top', 'border-right', 'border-bottom',
	'border-left', 'border-radius', 'outline', 'box-shadow', 'mask-image', 'mask-mode', 'filter', 'opacity',
	'mix-blend-mode', 'transform', 'z-index', 'width', 'height', 'min-width', 'max-width',
	'min-height', 'max-height', 'animation-name', 'transition-property', 'transition-duration',
	'color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
	'letter-spacing', 'word-spacing', 'text-align', 'text-transform', 'text-indent',
	'text-decoration-line', 'text-decoration-color', 'text-decoration-style', 'text-shadow',
	'white-space', 'word-break', 'overflow-wrap', 'text-overflow', 'vertical-align',
	'list-style-type', 'list-style-position',
	'top', 'right', 'bottom', 'left', 'float', 'clear', 'visibility', 'aspect-ratio',
	'object-fit', 'object-position', 'transform-origin', 'clip-path', 'isolation',
	'backdrop-filter', 'pointer-events', 'cursor',
	'background-position-x', 'background-position-y', 'background-size', 'background-repeat',
	'background-clip', 'background-origin', 'background-attachment', 'background-blend-mode',
	// SVG paint: author rules paint retained artwork (icon shapes, badge text), and the
	// consumer does not ship author CSS on evidence routes.
	'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
	'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
] as const;

type BoxObservation = { border_box: { x: number; y: number; width: number; height: number }; used_styles: Record<string, string> };
type Observation = BoxObservation & { pseudo?: { before?: BoxObservation & { content: string }; after?: BoxObservation & { content: string } } };
export type BoxTree = {
	schema: typeof BOX_TREE_SCHEMA;
	source_path: string;
	source_hash: string;
	/** Blocks Engine `BoxTree::scriptlessHash()` of the bound bytes; binds after an importer strips scripts. */
	scriptless_source_hash?: string;
	viewports: Record<string, { width: number; height: number }>;
	nodes: Record<string, { children: string[]; viewports: Record<string, Observation> }>;
	/** Each author style rule's matched node IDs per viewport (`RULE_MATCH_SCHEMA`). */
	rule_matches?: RuleMatchTable;
	/**
	 * Capture-root only: widths left out because the live page's script rearranged its elements there.
	 * `measureRearrangedWidths` observes the saved document at them.
	 */
	rearranged_viewports?: Record<string, { width: number; height: number }>;
};

/** The first node at which saved bytes and observed topology disagree. */
export type BoxTreeMismatch = {
	/** missing: saved node absent from the live tree; extra: bound bytes hold a node the tree never observed; moved: an observed node sits under another parent or position. */
	kind: 'missing' | 'extra' | 'moved' | 'duplicate' | 'unstamped' | 'unobservable' | 'oversized' | 'stylesheet';
	id?: string;
	parent?: string;
	path: string;
	detail?: string;
};
export type BoxTreeObservation = { nodes: BoxTree['nodes']; rules?: RuleMatchObservation } | { mismatch: BoxTreeMismatch };

/** Matches author rules against the retained node IDs; `observeBoxTree` calls it after the nodes bind. */
export type RuleMatcher = (ids: string[]) => RuleMatchObservation;

export function describeBoxTreeMismatch(mismatch: BoxTreeMismatch): string {
	const node = mismatch.id ? ` ${mismatch.id}` : '';
	const parent = mismatch.parent ? ` under ${mismatch.parent}` : '';
	return `${mismatch.kind} node${node}${parent} at ${mismatch.path}${mismatch.detail ? ` (${mismatch.detail})` : ''}`;
}

/**
 * Runs in the serializer's synchronous browser task, against its cleaned snapshot.
 * `counterparts` names the live element of each saved ID when the caller stamped only
 * its detached snapshot (an opened panel); otherwise the live document carries the IDs.
 */
export function observeBoxTree(snapshot: Element, properties: readonly string[], attribute: string, matchRules?: RuleMatcher, counterparts?: ReadonlyMap<string | null, Element>): BoxTreeObservation {
	const path = (element: Element) => {
		const parts: string[] = [];
		for (let node: Element | null = element; node && parts.length < 8; node = node.parentElement) {
			const id = node.getAttribute(attribute);
			parts.unshift(`${node.localName}${node.id ? `#${node.id}` : ''}${id ? `[${id}]` : ''}`);
		}
		return parts.join('>');
	};
	// Keep in step with captureOwned: generated map leaves and inlined frame
	// content use their stamped owner's box; capture-owned script/style elements
	// have no box.
	const owned = (element: Element) => !element.hasAttribute(attribute) && (
		((element.localName === 'script' || element.localName === 'style')
			&& element.getAttributeNames().some(name => name.startsWith('data-blocks-engine-capture-')))
		|| (element.localName === 'iframe' && element.hasAttribute('data-blocks-engine-capture-google-map-embed')
			&& element.parentElement?.hasAttribute(attribute))
		|| !!element.parentElement?.closest('[class*="data-blocks-engine-capture-content-frame-"]')?.hasAttribute(attribute)
	);
	// A successful response is not proof of application: reinsertion can leave
	// a link loading, and titled alternate sets can leave it inactive. Do not
	// read cssRules here: cross-origin sheets are valid, but opaque.
	const sheets = new Set(Array.from(document.styleSheets));
	for (const saved of snapshot.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet" i][href]')) {
		const id = saved.getAttribute(attribute);
		if (id && !Array.from(document.querySelectorAll('link')).some(link => link.getAttribute(attribute) === id)) return {
			mismatch: { kind: 'stylesheet', id, path: 'html>head>link', detail: 'saved author stylesheet missing from observed document' },
		};
	}
	for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet" i][href]')) {
		if (link.hasAttribute('disabled') || (link.media && !matchMedia(link.media).matches)) continue;
		// Unselected alternate sets are intentionally inactive.
		if (link.relList.contains('alternate') && (!link.sheet || link.sheet.disabled)) continue;
		const failed = (globalThis as typeof globalThis & { __captureFailedStylesheets?: WeakSet<HTMLLinkElement> }).__captureFailedStylesheets?.has(link);
		if (failed || !link.sheet || !sheets.has(link.sheet) || link.sheet.disabled) return {
			mismatch: { kind: 'stylesheet', path: 'html>head>link', detail: `author stylesheet not applied: ${link.href}` },
		};
	}
	const retained = [snapshot, ...snapshot.querySelectorAll('*')].filter(element => !owned(element));
	// Ported open-shadow content carries its live shadow counterparts' IDs.
	const live = new Map<string | null, Element>(counterparts);
	const index = (root: Document | ShadowRoot) => {
		for (const element of root.querySelectorAll('*')) {
			live.set(element.getAttribute(attribute), element);
			if (element.shadowRoot) index(element.shadowRoot);
		}
	};
	if (!counterparts) index(document);
	const nodes: BoxTree['nodes'] = {};
	if (retained.length > 100_000) return { mismatch: { kind: 'oversized', path: snapshot.localName, detail: `${retained.length} elements` } };
	for (const saved of retained) {
		const id = saved.getAttribute(attribute);
		const element = id && live.get(id);
		if (!id) return { mismatch: { kind: 'unstamped', path: path(saved) } };
		if (nodes[id]) return { mismatch: { kind: 'duplicate', id, path: path(saved) } };
		if (!element) return { mismatch: { kind: 'missing', id, path: path(saved), detail: 'saved node has no live element' } };
		const children = Array.from(saved.children).filter(child => !owned(child)).map(child => child.getAttribute(attribute)!);
		const rect = element.getBoundingClientRect();
		const style = getComputedStyle(element);
		const used_styles = Object.fromEntries(properties.map(property => [property, style.getPropertyValue(property)]));
		const unobservable = (detail: string): BoxTreeObservation => ({ mismatch: { kind: 'unobservable', id, path: path(saved), detail } });
		// Chromium 151 and later compute no style for an attached element that can
		// never render: a media element's <source> or <track>, or a shadow host's
		// unslotted child. Record it as not displayed; it has no box and no pseudos.
		const unrendered = element.isConnected && Object.values(used_styles).every(value => value === '');
		if (unrendered) used_styles.display = 'none';
		const badStyle = !unrendered && Object.keys(used_styles).find(property => !used_styles[property] || new TextEncoder().encode(used_styles[property]).length > 4096);
		if (badStyle) return unobservable(`used style ${badStyle}`);
		const border_box = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
		if (Object.values(border_box).some(value => !Number.isFinite(value) || Math.abs(value) > 100_000_000)) return unobservable('border box');
		const observation: Observation = { border_box, used_styles };
		if (!unrendered) for (const name of ['before', 'after'] as const) {
			const pseudoStyle = getComputedStyle(element, `::${name}`);
			const content = pseudoStyle.content;
			if (content === 'none' || content === 'normal' || pseudoStyle.display === 'none') continue;
			const pseudoStyles = Object.fromEntries(properties.map(property => [property, pseudoStyle.getPropertyValue(property)]));
			if (Object.values(pseudoStyles).some(value => !value || new TextEncoder().encode(value).length > 4096)
				|| new TextEncoder().encode(content).length > 4096) return unobservable(`::${name} style`);
			// Pseudos have no DOM rect API. Record their computed border-box geometry,
			// with computed left/top offsets, not host viewport coordinates. Unresolved
			// auto dimensions/offsets use zero; the original keywords stay in used_styles.
			const px = (property: string) => Number.parseFloat(pseudoStyle.getPropertyValue(property)) || 0;
			const width = px('width') + (pseudoStyle.boxSizing === 'border-box' ? 0 : px('padding-left') + px('padding-right') + px('border-left-width') + px('border-right-width'));
			const height = px('height') + (pseudoStyle.boxSizing === 'border-box' ? 0 : px('padding-top') + px('padding-bottom') + px('border-top-width') + px('border-bottom-width'));
			const pseudoBox = { x: px('left'), y: px('top'), width, height };
			if (Object.values(pseudoBox).some(value => !Number.isFinite(value) || Math.abs(value) > 100_000_000)) return unobservable(`::${name} border box`);
			(observation.pseudo ??= {})[name] = { content, used_styles: pseudoStyles, border_box: pseudoBox };
		}
		nodes[id] = { children, viewports: { capture: observation } };
	}
	// The rule table is optional evidence: a failure leaves the geometry proven without it.
	let rules: RuleMatchObservation | undefined;
	try { rules = matchRules?.(Object.keys(nodes)); } catch { rules = undefined; }
	return rules ? { nodes, rules } : { nodes };
}

type BoundTree = Omit<BoxTree, 'source_path' | 'source_hash' | 'scriptless_source_hash'>;

const CAPTURE_MARKER_PREFIX = 'data-blocks-engine-capture-';

/**
 * Capture inserts non-rendering script/style elements (the native-control runtime,
 * width-class rules) after observation. They have no box, so every box-tree walk
 * skips them. A generated map iframe is also an unobserved leaf: it fills its
 * stamped owner's observed box. So is the content of a frame capture inlined:
 * the page showed an iframe there, and its own document was not observed. A
 * source element without an id still fails.
 */
function captureOwned(element: AnyNode): boolean {
	if (element.type !== 'tag' && element.type !== 'script' && element.type !== 'style') return false;
	const { attribs, name, parent } = element as TagElement;
	if (NODE_ID_ATTRIBUTE in attribs) return false;
	if ((element.type === 'script' || element.type === 'style') && Object.keys(attribs).some(name => name.startsWith(CAPTURE_MARKER_PREFIX))) return true;
	if (name === 'iframe' && 'data-blocks-engine-capture-google-map-embed' in attribs
		&& !!parent && 'attribs' in parent && NODE_ID_ATTRIBUTE in parent.attribs) return true;
	return inContentFrame(element);
}

function inContentFrame(element: AnyNode): boolean {
	for (let node = element.parent; node && 'attribs' in node; node = node.parent) {
		if (/(?:^|\s)data-blocks-engine-capture-content-frame-/.test(node.attribs.class ?? '')) return NODE_ID_ATTRIBUTE in node.attribs;
	}
	return false;
}

/**
 * Inert `<template>` content renders no box: the browser stamps and observes
 * through `querySelectorAll`, which never enters a template's content fragment.
 * The parser keeps that fragment as a nested document root, which cheerio's
 * `$('*')` still walks; leave it out of the box tree as the browser does.
 */
function inTemplateContent(element: AnyNode): boolean {
	for (let node = element.parent; node; node = node.parent) if (node.type === 'root' && node.parent) return true;
	return false;
}

export function boxElements($: cheerio.CheerioAPI): AnyNode[] {
	return $('*').toArray().filter(element => !captureOwned(element) && !inTemplateContent(element));
}

export function boxChildren($: cheerio.CheerioAPI, element: AnyNode): Array<string> {
	return $(element).children().toArray().filter(child => !captureOwned(child)).map(child => $(child).attr(NODE_ID_ATTRIBUTE)!);
}

function savedPath(element: AnyNode): string {
	const parts: string[] = [];
	for (let node: AnyNode | null = element; node && (node.type === 'tag' || node.type === 'script' || node.type === 'style') && parts.length < 8; node = node.parent) {
		const tag = node as TagElement;
		const id = tag.attribs[NODE_ID_ATTRIBUTE];
		parts.unshift(`${tag.name}${tag.attribs.id ? `#${tag.attribs.id}` : ''}${id ? `[${id}]` : ''}`);
	}
	return parts.join('>');
}

/** Bind with the first disagreement named, so an unproven sidecar says why. */
export function bindBoxTreeEvidence<T extends BoundTree>(html: string, tree: T | undefined): { tree: T } | { mismatch?: BoxTreeMismatch } {
	if (!tree) return {};
	const $ = cheerio.load(html);
	const nodes: BoxTree['nodes'] = {};
	const elements = new Map<string, AnyNode>();
	let mismatch: BoxTreeMismatch | undefined;
	for (const element of boxElements($)) {
		const id = $(element).attr(NODE_ID_ATTRIBUTE);
		if (!id) mismatch = { kind: 'unstamped', path: savedPath(element) };
		else if (nodes[id]) mismatch = { kind: 'duplicate', id, path: savedPath(element) };
		else if (!tree.nodes[id]) mismatch = { kind: 'extra', id, parent: $(element).parent().attr(NODE_ID_ATTRIBUTE), path: savedPath(element) };
		if (mismatch) break;
		nodes[id!] = { children: boxChildren($, element), viewports: tree.nodes[id!].viewports };
		elements.set(id!, element);
	}
	if (mismatch) return { mismatch };
	for (const [id, node] of Object.entries(nodes)) {
		const expected = tree.nodes[id].children.filter(child => nodes[child]);
		const index = expected.findIndex((child, position) => node.children[position] !== child);
		const at = index === -1 && node.children.length !== expected.length ? expected.length : index;
		if (at === -1) continue;
		const moved = node.children[at] ?? expected[at];
		return { mismatch: { kind: 'moved', id: moved, parent: id, path: savedPath(elements.get(moved)!), detail: `expected [${expected.slice(at, at + 3).join(',')}] at child ${at}, saved [${node.children.slice(at, at + 3).join(',')}]` } };
	}
	return { tree: { ...tree, nodes } };
}

/** Rebind by identity after projection; added nodes cannot borrow another node's evidence. */
export function bindBoxTree<T extends BoundTree>(html: string, tree: T | undefined): T | undefined {
	const bound = bindBoxTreeEvidence(html, tree);
	return 'tree' in bound ? bound.tree : undefined;
}

/** The most a width may wait for a debounced resize handler's quiet period. */
const RESIZE_BUDGET_MS = 2_000;
const resizeSettle = () => ( { quietMs: SETTLE_WINDOWS.resizeQuietMs, budgetMs: RESIZE_BUDGET_MS } );

/**
 * Wait for resize-driven DOM changes to settle before observing another width.
 * Debounced runtime restyles can land hundreds of milliseconds after resize;
 * two frames alone capture the previous width's state, not what a visitor sees.
 * Runs entirely in the page, with a budget so continuous mutations cannot stall capture.
 */
export function settleResize({ quietMs, budgetMs }: { quietMs: number; budgetMs: number }): Promise<void> {
	return new Promise<void>(resolve => {
		requestAnimationFrame(() => requestAnimationFrame(() => {
			const deadline = performance.now() + budgetMs;
			let last = performance.now();
			const observer = new MutationObserver(() => { last = performance.now(); });
			observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
			const check = () => {
				const now = performance.now();
				if (now - last >= quietMs || now >= deadline) {
					observer.disconnect();
					requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
					return;
				}
				setTimeout(check, Math.min(quietMs - (now - last), deadline - now) + 1);
			};
			check();
		}));
	});
}

/** Restore the capture size and let resize-driven DOM writes land before the next probe or snapshot. */
export async function restoreSettledViewport(page: Page, size: { width: number; height: number }): Promise<void> {
	await page.setViewportSize(size);
	// Even if the last probe already set this size, its debounce may still be pending.
	await page.evaluate(settleResize, resizeSettle());
}

/** Compare the two parses before using either tree to index the other. */
export function boxTreeIdMismatch(expected: BoxTree['nodes'], observed: Record<string, unknown>): BoxTreeMismatch | undefined {
	for (const id of Object.keys(observed)) {
		if (!Object.hasOwn(expected, id)) return { kind: 'extra', id, path: 'html', detail: 'observed node absent from the saved tree' };
	}
	for (const id of Object.keys(expected)) {
		if (!Object.hasOwn(observed, id)) return { kind: 'missing', id, path: 'html', detail: 'saved node absent from the observed tree' };
	}
	return undefined;
}

/** Observe extra widths immediately after serialization, keeping only stable ones. */
export async function captureBoxTree(page: Page, html: string, viewports: BoxTree['viewports'], initial?: { name: string; nodes: BoxTree['nodes']; rules?: RuleMatchObservation }, onUnproven?: (mismatch: BoxTreeMismatch) => void, onDroppedViewport?: (name: string, mismatch: BoxTreeMismatch) => void): Promise<Omit<BoxTree, 'source_path' | 'source_hash' | 'scriptless_source_hash'> | undefined> {
	const $ = cheerio.load(html);
	const nodes: BoxTree['nodes'] = {};
	let mismatch: BoxTreeMismatch | undefined;
	for (const element of boxElements($)) {
		const id = $(element).attr(NODE_ID_ATTRIBUTE);
		if (!id || nodes[id]) { mismatch = { kind: id ? 'duplicate' : 'unstamped', id, path: savedPath(element) }; break; }
		nodes[id] = { children: boxChildren($, element), viewports: {} };
	}
	if (!mismatch && Object.keys(nodes).length > 100_000) mismatch = { kind: 'oversized', path: 'html', detail: `${Object.keys(nodes).length} elements` };
	if (mismatch) { onUnproven?.(mismatch); return; }
	const original = page.viewportSize();
	const stable: BoxTree['viewports'] = {};
	const rearranged: BoxTree['viewports'] = {};
	let ruleMatches: RuleMatchTable | undefined;
	if (initial) {
		const bound = bindBoxTreeEvidence(html, { schema: BOX_TREE_SCHEMA, viewports: {}, nodes: initial.nodes });
		if (!('tree' in bound)) { onUnproven?.(bound.mismatch ?? { kind: 'missing', path: 'html' }); return; }
		if (!original) return;
		stable[initial.name] = original;
		for (const [id, node] of Object.entries(nodes)) node.viewports[initial.name] = bound.tree.nodes[id].viewports.capture;
		if (initial.rules) ruleMatches = addRuleMatchViewport(undefined, initial.name, initial.rules);
	}
	// The page checks topology only. Observations accumulate in `nodes` per
	// viewport and would otherwise be serialized into every later read.
	const topology = Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, { children: node.children }]));
	try {
		for (const [name, size] of Object.entries(viewports)) {
			if (name === initial?.name) continue;
			await page.setViewportSize(size);
			await page.evaluate(settleResize, resizeSettle());
			const readObservation = () => page.evaluate(({ attribute, properties, topology, html, observerSource, normalizeDocumentSource, shadowPortSource, ruleMatcherSource, selectorPlanSource, ruleBudget }) => {
				// A visitor loading at this width sees the end state, not a resize transition mid-flight.
				for (const animation of document.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
				// Compare retained topology on a clone; geometry still comes from the live source.
				// Retain the same flattened shadow content the serializer saved.
				const retained = document.documentElement.cloneNode(true) as HTMLElement;
				(new Function(`return (${shadowPortSource})`)() as typeof portStaticShadowContent)(document, retained)();
				(new Function(`return (${normalizeDocumentSource})`)() as typeof normalizeRetainedDocument)(retained);
				const live = new Map([retained, ...retained.querySelectorAll('*')].map(element => [element.getAttribute(attribute), element]));
				for (const [id, expected] of Object.entries(topology)) {
					const element = live.get(id);
					if (!element) return { mismatch: { kind: 'missing' as const, id, path: 'html', detail: 'retained node missing at resized viewport' } };
					// Ignore source-only nodes removed by serialization, but never accept a changed retained tree.
					const children = Array.from(element.children, child => child.getAttribute(attribute)).filter(child => child && topology[child]);
					if (JSON.stringify(children) !== JSON.stringify(expected.children)) return { mismatch: {
						kind: 'moved' as const, id, path: element.localName, detail: `expected children [${expected.children.join(',')}], retained [${children.join(',')}]`,
					} };
				}
				// The protected constructor binds saved probe intrinsics; indirect eval
				// would resolve built-ins from the source page's mutable globals.
				const observe = new Function(`return (${observerSource})`)() as typeof observeBoxTree;
				const matchRules = new Function(`return (${ruleMatcherSource})`)() as typeof observeRuleMatches;
				const plan = new Function(`return (${selectorPlanSource})`)() as typeof selectorMatchPlan;
				const observed = observe(new DOMParser().parseFromString(html, 'text/html').documentElement, properties, attribute, ids => matchRules(attribute, ids, plan, ruleBudget));
				return 'mismatch' in observed ? observed : { observations: Object.fromEntries(Object.entries(observed.nodes).map(([id, node]) => [id, node.viewports.capture])), rules: observed.rules };
			}, { attribute: NODE_ID_ATTRIBUTE, properties: BOX_TREE_STYLES, topology, html, observerSource: observeBoxTree.toString(), normalizeDocumentSource: normalizeRetainedDocument.toString(), shadowPortSource: portStaticShadowContent.toString(),
				ruleMatcherSource: observeRuleMatches.toString(), selectorPlanSource: selectorMatchPlan.toString(), ruleBudget: RULE_MATCH_BUDGET });
			let reading = await readObservation();
			if (reading && 'mismatch' in reading && reading.mismatch.kind === 'stylesheet') {
				await page.waitForTimeout(250);
				reading = await readObservation();
			}
			if (reading && 'mismatch' in reading) {
				onDroppedViewport?.(name, reading.mismatch);
				if (reading.mismatch.kind === 'moved' || reading.mismatch.kind === 'missing') rearranged[name] = size;
			}
			if (reading && 'mismatch' in reading && reading.mismatch.kind === 'stylesheet') {
				onUnproven?.(reading.mismatch);
				return;
			}
			const observations = reading && 'observations' in reading ? reading.observations : undefined;
			if (!observations) {
				if (!initial && size.width === original?.width && size.height === original?.height) return;
				continue;
			}
			// DOMParser can retain nodes that cheerio dropped (or vice versa).
			// Reject the whole observation before attaching any of its boxes.
			const parseMismatch = boxTreeIdMismatch(nodes, observations);
			if (parseMismatch) {
				onDroppedViewport?.(name, parseMismatch);
				if (!initial && size.width === original?.width && size.height === original?.height) {
					onUnproven?.(parseMismatch);
					return;
				}
				continue;
			}
			stable[name] = size;
			for (const [id, observation] of Object.entries(observations)) nodes[id].viewports[name] = observation;
			if (reading && 'rules' in reading && reading.rules) ruleMatches = addRuleMatchViewport(ruleMatches, name, reading.rules);
		}
	} finally {
		if (original) await restoreSettledViewport(page, original);
	}
	if (!Object.keys(stable).length) return undefined;
	// Every declared viewport needs its matches; a partial table would read as rules that matched nothing.
	const rule_matches = ruleMatches && Object.keys(stable).every(name => Object.hasOwn(ruleMatches!.viewports, name)) ? ruleMatches : undefined;
	return { schema: BOX_TREE_SCHEMA, viewports: stable, nodes, ...(rule_matches ? { rule_matches } : {}), ...(Object.keys(rearranged).length ? { rearranged_viewports: rearranged } : {}) };
}

/** Where a captured document's box tree is written, from its capture-relative path: `html-<device>/a.html` is `a.<device>.json`. */
export function boxTreePath(outputDir: string, sourcePath: string): string {
	const device = /^html-([a-z][a-z0-9-]*)\//.exec(sourcePath)?.[1];
	return join(outputDir, 'box-tree', sourcePath.replace(/^html(?:-[a-z][a-z0-9-]*)?\//, '').replace(/\.html$/, device ? `.${device}.json` : '.json'));
}

/** Largest capture-root box-tree sidecar, Blocks Engine's `BoxTree::MAX_BYTES`. */
const MAX_CAPTURE_BOX_TREE_BYTES = 32 * 1024 * 1024;

export function writeBoxTree(outputDir: string, htmlPath: string, tree: Awaited<ReturnType<typeof captureBoxTree>>): void {
	tree = bindBoxTree(readFileSync(htmlPath, 'utf8'), tree);
	if (!tree) return;
	const source_path = relative(outputDir, htmlPath).split('\\').join('/');
	const path = boxTreePath(outputDir, source_path);
	const bytes = readFileSync(htmlPath);
	const hashes = { source_path, source_hash: createHash('sha256').update(bytes).digest('hex'), scriptless_source_hash: scriptlessHash(bytes) };
	let content = JSON.stringify({ ...tree, ...hashes });
	// The rule table is optional evidence: never let it cost the geometry its sidecar.
	if (Buffer.byteLength(content) > MAX_CAPTURE_BOX_TREE_BYTES && tree.rule_matches) {
		content = JSON.stringify({ ...tree, rule_matches: undefined, ...hashes });
	}
	if (Buffer.byteLength(content) > MAX_CAPTURE_BOX_TREE_BYTES) return;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content + '\n');
}

/** Glyph resolution can rewrite saved HTML after browser work is over. Bind final bytes only. */
export function finalizeBoxTreeHashes(outputDir: string): void {
	const directory = join(outputDir, 'box-tree');
	if (!existsSync(directory)) return;
	for (const file of readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.json'))) {
		const path = join(directory, file);
		const previous = JSON.parse(readFileSync(path, 'utf8')) as BoxTree;
		const bytes = readFileSync(join(outputDir, previous.source_path));
		const html = bytes.toString('utf8');
		const bound = bindBoxTree(html, previous);
		if (!bound) { unlinkSync(path); continue; }
		const tree = { ...previous, ...bound };
		tree.source_hash = createHash('sha256').update(html).digest('hex');
		tree.scriptless_source_hash = scriptlessHash(html);
		writeFileSync(path, JSON.stringify(tree) + '\n');
	}
}

/**
 * Route-local identity is assigned in document order and kept across later
 * serializations and width changes; newly inserted or cloned nodes get fresh
 * IDs. The serializer reruns this in its own synchronous task, immediately
 * before the snapshot, so a node the source runtime inserts after an earlier
 * stamp is never saved without an identity.
 */
export function assignNodeIds(root: Document, attribute: string): void {
	// Open shadow nodes are stamped too: static shadow content ports into the
	// saved copy with its live counterparts' IDs (see shadow-content.ts).
	const elements: Element[] = [];
	const collect = (scope: Document | ShadowRoot) => {
		for (const element of scope.querySelectorAll('*')) {
			elements.push(element);
			if (element.shadowRoot) collect(element.shadowRoot);
		}
	};
	collect(root);
	// IDs are never reissued within one document. An earlier snapshot may still
	// hold a node the runtime has since unmounted; restarting from the live
	// maximum would give its ID to a later node, and projecting that later node
	// into the earlier snapshot would bind one ID twice.
	const issued = Symbol.for('data-blocks-engine-node-id-issued');
	const ledger = root as unknown as Record<symbol, number | undefined>;
	const used = new Set<string>();
	let next = ledger[issued] ?? 0;
	for (const element of elements) {
		const id = element.getAttribute(attribute);
		if (id && /^n\d+$/.test(id) && !used.has(id)) { used.add(id); next = Math.max(next, Number(id.slice(1)) + 1); }
		else element.removeAttribute(attribute);
	}
	for (const element of elements) if (!element.hasAttribute(attribute)) element.setAttribute(attribute, `n${next++}`);
	ledger[issued] = next;
}

/** `assignNodeIds` for a saved document: kept IDs stay, unstamped and repeated ones are numbered after them. */
export function stampSavedNodeIds($: cheerio.CheerioAPI): void {
	const used = new Set<string>();
	const pending: AnyNode[] = [];
	let next = 0;
	for (const element of boxElements($)) {
		const id = $(element).attr(NODE_ID_ATTRIBUTE);
		if (id && /^n\d+$/.test(id) && !used.has(id)) { used.add(id); next = Math.max(next, Number(id.slice(1)) + 1); }
		else pending.push(element);
	}
	for (const element of pending) $(element).attr(NODE_ID_ATTRIBUTE, `n${next++}`);
}

/** The box tree of an unscripted page showing exactly its saved, stamped document, at the size it is open at. */
export async function observeSavedBoxTree(page: Page, name: string): Promise<{ tree: Omit<BoxTree, 'source_path' | 'source_hash' | 'scriptless_source_hash'> } | { mismatch: BoxTreeMismatch }> {
	const observed = await page.evaluate(({ attribute, properties, observerSource, ruleMatcherSource, selectorPlanSource, ruleBudget }) => {
		// tsx instruments nested functions with __name(); the built bundle does not, and no earlier probe defined it here.
		const named = globalThis as typeof globalThis & { __name?: (fn: unknown) => unknown };
		named.__name ??= fn => fn;
		const observe = new Function(`return (${observerSource})`)() as typeof observeBoxTree;
		const matchRules = new Function(`return (${ruleMatcherSource})`)() as typeof observeRuleMatches;
		const plan = new Function(`return (${selectorPlanSource})`)() as typeof selectorMatchPlan;
		return observe(document.documentElement, properties, attribute, ids => matchRules(attribute, ids, plan, ruleBudget));
	}, { attribute: NODE_ID_ATTRIBUTE, properties: BOX_TREE_STYLES, observerSource: observeBoxTree.toString(), ruleMatcherSource: observeRuleMatches.toString(), selectorPlanSource: selectorMatchPlan.toString(), ruleBudget: RULE_MATCH_BUDGET });
	if ('mismatch' in observed) return observed;
	const nodes = Object.fromEntries(Object.entries(observed.nodes).map(([id, { children, viewports }]) => [id, { children, viewports: { [name]: viewports.capture } }]));
	return { tree: { schema: BOX_TREE_SCHEMA, viewports: { [name]: page.viewportSize()! }, nodes, ...(observed.rules ? { rule_matches: addRuleMatchViewport(undefined, name, observed.rules) } : {}) } };
}

/** Stamp before the initial document is serialized, not during interaction probes. */
export async function stampNodeIds(page: Page): Promise<void> {
	await page.evaluate(({ source, attribute }) => {
		(new Function(`return (${source})`)() as typeof assignNodeIds)(document, attribute);
	}, { source: assignNodeIds.toString(), attribute: NODE_ID_ATTRIBUTE });
}
