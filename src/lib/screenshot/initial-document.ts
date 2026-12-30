import * as cheerio from 'cheerio';
import type { Element as CheerioElement } from 'domhandler';
import postcss from 'postcss';
import type { Frame, Page } from 'playwright';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { isStackingArtifact } from './document-integrity.js';
import { LEARNED_GEOMETRY_ATTRIBUTE } from './fluid-baseline.js';
import { RUNTIME_SHEET_PRUNED_ATTRIBUTE } from './fluid-runtime-sheets.js';
import { WIDTH_CLASSES_ATTRIBUTE, projectViewportClassRules } from './viewport-class-states.js';
import { VIEWPORT_WORK_KEY, type ViewportWork } from './viewport-work.js';

/** Capture's mark on each element of the initial document; removed when the document is saved. */
export const INITIAL_NODE_ATTRIBUTE = 'data-blocks-engine-capture-initial-node';
const NODE = INITIAL_NODE_ATTRIBUTE;
/** Properties whose inline value moved into load-width rules (`load-geometry.ts`), so learning's copy stays out; removed when the document is saved. */
export const RELEASED_GEOMETRY_ATTRIBUTE = 'data-blocks-engine-capture-released-geometry';
export const RUNTIME_STATE_CLASSES = 'data-blocks-engine-capture-runtime-state-classes';
/** A video seen playing without an `autoplay` attribute: JSON `{muted, loop}`. */
export const SELF_PLAYING_ATTRIBUTE = 'data-blocks-engine-capture-self-playing';

export const INITIAL_SCROLL_CLASS_ATTRIBUTE = 'data-blocks-engine-capture-initial-scroll-class';

/**
 * Viewport-anchored chrome in view at load: fixed or sticky elements, and
 * their descendants, visible inside the load viewport before any scrolling.
 * Scroll can move it out of view and back; no control opens it. Read only at
 * the viewport width it was recorded at.
 */
interface InitialAnchoredChrome { width: number; elements: WeakSet<Element> }
/** A fixed or sticky element at the initial mark, kept off-DOM so its record outlives its node. */
interface InitialFixedElement { node: Element; parent: Element | null; classes: string | null }

type InitialClassState = {
	__dlaInitialScrollBody?: HTMLElement;
	/** Runtime-state baseline: each element's classes before script changed them after load. */
	__dlaInitialClasses?: WeakMap<Element, string | null>;
	__dlaInitialAnchoredChrome?: InitialAnchoredChrome;
	__dlaInitialFixedElements?: InitialFixedElement[];
	__dlaAuthoredClasses?: { get( element: Element ): string | null | undefined; stop(): void };
};

/**
 * Bounds the wait for load work still pending at the mark: a timeout the
 * document scheduled while loading is no longer than viewport work's 1 s.
 */
const DOCUMENT_WORK_SETTLE_MS = 1_000;

/**
 * Record each element's classes as the parsed document left them, so a class
 * script adds after load is runtime state whether it lands before or after
 * the initial snapshot. A route that runs its load scripts (a header fade-in,
 * an account control's `loaded`) before the snapshot must record the same
 * runtime-state classes as one whose scripts run after it.
 *
 * The baseline is taken at DOMContentLoaded, before any page handler for it:
 * classes parse-time scripts write (`js` on `<html>`, a device class) are
 * deterministic per route and stay authored. An element attached later keeps
 * its classes as attached. Install with `addInitScript` before the source
 * runs; without it, the initial snapshot is the baseline.
 */
export function observeAuthoredClasses(): void {
	const named = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	named.__name ??= fn => fn;
	const state = window as unknown as InitialClassState;
	if ( state.__dlaAuthoredClasses || document.readyState !== 'loading' ) return;
	const authored = new WeakMap<Element, string | null>();
	const observer = new MutationObserver( mutations => record( mutations ) );
	const record = ( mutations: MutationRecord[] ) => {
		// A node attached and then reclassed in one task reports its attachment
		// first: its oldest class oldValue is its attached class.
		for ( let index = 0; index < mutations.length; index++ ) {
			const mutation = mutations[ index ];
			if ( mutation.type === 'attributes' && mutation.target instanceof Element && ! authored.has( mutation.target ) ) authored.set( mutation.target, mutation.oldValue );
		}
		for ( let index = 0; index < mutations.length; index++ ) {
			mutations[ index ].addedNodes.forEach( node => {
				if ( ! ( node instanceof Element ) ) return;
				if ( ! authored.has( node ) ) authored.set( node, node.getAttribute( 'class' ) );
				for ( const child of node.querySelectorAll( '*' ) ) if ( ! authored.has( child ) ) authored.set( child, child.getAttribute( 'class' ) );
			} );
		}
	};
	state.__dlaAuthoredClasses = {
		get: element => authored.get( element ),
		stop: () => { record( observer.takeRecords() ); observer.disconnect(); },
	};
	document.addEventListener( 'DOMContentLoaded', () => {
		for ( const node of document.querySelectorAll( '*' ) ) authored.set( node, node.getAttribute( 'class' ) );
		observer.observe( document, { subtree: true, childList: true, attributes: true, attributeFilter: [ 'class' ], attributeOldValue: true } );
	}, { once: true } );
}

type InitialNodeState = { __dlaInitialNodes?: WeakMap<Element, string> };

/** Record before any scrolling; subsequent initial-document marking must not overwrite it. */
export async function markInitialScrollClasses(page: Page): Promise<void> {
	await ensurePageHelpers(page);
	await page.evaluate(async ({ attribute, workKey, settleMs }) => {
		// The baseline and fluid passes both mark the document. Scan once per
		// body, even when no positioned elements exist; later scroll poses are
		// not initial evidence. Keeping this sentinel off-DOM also leaves
		// disclosure restoration's markup comparisons untouched.
		const state = window as unknown as InitialClassState;
		if (state.__dlaInitialScrollBody === document.body) return;
		state.__dlaInitialScrollBody = document.body;
		// A load timer still pending (a loader hiding itself) belongs to the
		// initial pose. Left to fire during the sweep, its class change would be
		// restored away as if scrolling had made it.
		await (window as unknown as Record<symbol, ViewportWork | undefined>)[Symbol.for(workKey)]?.settleDocumentWork(settleMs);
		const classes = state.__dlaInitialClasses = new WeakMap();
		// Later class changes are read against the snapshot; the authored record is no longer needed.
		const authored = state.__dlaAuthoredClasses;
		authored?.stop();
		const anchored = new WeakSet<Element>();
		const fixedElements: InitialFixedElement[] = state.__dlaInitialFixedElements = [];
		const chrome = (state.__dlaInitialAnchoredChrome = { width: window.innerWidth, elements: new WeakSet() }).elements;
		for (const node of document.querySelectorAll('html,body,body *')) {
			const initial = node.getAttribute('class');
			// Fixed chrome keeps its snapshot classes below; only the runtime-state
			// diff reads against what the parsed document authored.
			const baseline = authored?.get(node);
			classes.set(node, baseline === undefined ? initial : baseline);
			if (node === document.documentElement) continue;
			const position = getComputedStyle(node).position;
			const fixed = position === 'fixed' || position === 'sticky';
			// A fixed body is a scroll lock, not chrome.
			if (node !== document.body && (fixed || anchored.has(node.parentElement!))) {
				anchored.add(node);
				if (window.__dlaPage.visible(node, { opacity: 'ancestors', geometry: 'viewport-overlap' })) chrome.add(node);
			}
			if (fixed) fixedElements.push({ node, parent: node.parentElement, classes: initial });
			if (!node.hasAttribute(attribute) && fixed) node.setAttribute(attribute, JSON.stringify(initial));
		}
	}, { attribute: INITIAL_SCROLL_CLASS_ATTRIBUTE, workKey: VIEWPORT_WORK_KEY, settleMs: DOCUMENT_WORK_SETTLE_MS });
}

/**
 * Pass the initial mark on to an element the source rendered in place of a
 * marked one. A runtime that re-renders during the lazy-load sweep builds the
 * new element in its scrolled state, so its own classes are not load evidence.
 * It is the same element when it has the same tag and id (or, without an id,
 * the same parent) and still carries every load class; a replacement styled
 * differently (a placeholder giving way to its widget) keeps its own classes.
 */
export async function markReplacedFixedElements(page: Page | Frame): Promise<void> {
	await page.evaluate(attribute => {
		const state = window as unknown as InitialClassState;
		const replaced = (state.__dlaInitialFixedElements ?? []).filter(({ node }) => !node.isConnected);
		if (!replaced.length) return;
		for (const node of document.querySelectorAll(`body *:not([${attribute}])`)) {
			const at = replaced.findIndex(({ node: before, parent, classes }) => before.tagName === node.tagName && before.id === node.id &&
				(node.id !== '' || parent === node.parentElement) && (classes ?? '').split(/\s+/).every(name => !name || node.classList.contains(name)));
			if (at < 0 || !['fixed', 'sticky'].includes(getComputedStyle(node).position)) continue;
			const [{ node: before, classes }] = replaced.splice(at, 1);
			node.setAttribute(attribute, JSON.stringify(classes));
			state.__dlaInitialClasses?.set(node, state.__dlaInitialClasses.get(before) ?? classes);
			if (state.__dlaInitialAnchoredChrome?.elements.has(before)) state.__dlaInitialAnchoredChrome.elements.add(node);
			state.__dlaInitialFixedElements!.push({ node, parent: node.parentElement, classes });
		}
	}, INITIAL_SCROLL_CLASS_ATTRIBUTE);
}

type OpenedSurfaceState = InitialClassState & { __dlaOpenedSurfaces?: Map<Element, string | null> };

/**
 * Show the resting pose serialization records. Serialization gives every
 * element that was fixed at the initial mark its marked classes back, so a
 * fixed surface the page opened by itself afterwards (a first-visit prompt on
 * a load timer) is exported closed. Close it the same way here, on the live
 * page, for evidence frozen from that page. Only surfaces hidden at the mark
 * and shown now are closed: one visible at the mark keeps its current pose.
 * Returns the closed surfaces' ids or tags; `reopenFixedSurfaces` undoes it.
 */
export async function closeOpenedFixedSurfaces(page: Page): Promise<string[]> {
	await ensurePageHelpers(page);
	await markReplacedFixedElements(page);
	return page.evaluate(attribute => {
		const state = window as unknown as OpenedSurfaceState;
		const anchored = state.__dlaInitialAnchoredChrome;
		if (!anchored || anchored.width !== window.innerWidth) return [];
		const opened = state.__dlaOpenedSurfaces ??= new Map();
		const closed: string[] = [];
		for (const node of document.querySelectorAll(`[${attribute}]`)) {
			const initial = JSON.parse(node.getAttribute(attribute)!) as string | null;
			if (initial === node.getAttribute('class') || anchored.elements.has(node)) continue;
			if (!window.__dlaPage.visible(node, { opacity: 'ancestors', geometry: 'viewport-overlap' })) continue;
			if (!opened.has(node)) opened.set(node, node.getAttribute('class'));
			if (initial === null) node.removeAttribute('class');
			else node.setAttribute('class', initial);
			closed.push(node.id ? `#${node.id}` : node.tagName.toLowerCase());
		}
		return closed;
	}, INITIAL_SCROLL_CLASS_ATTRIBUTE);
}

/** How long a part of a fixed surface may stay shown and still count as passing: a timed prompt closes within seconds. */
const PASSING_PART_WAIT_MS = 8_000;

/**
 * Close what the page shows only for a moment inside a fixed surface, such as
 * a timed prompt beside a chat launcher. The surface itself is at rest, so
 * `closeOpenedFixedSurfaces` leaves it alone, and evidence frozen from this
 * page would show the prompt or not depending on when it was taken.
 *
 * A part that a script reveals and leaves shown (a header logo fading in) is
 * content, so only the page can prove a part is passing: it closes the part
 * itself within the wait. `known` keeps that answer by part for the pages that
 * follow, which then close it at once. `wait: false` uses known answers only,
 * for a page whose timers are held. Returns the closed parts' ids or tags;
 * `reopenFixedSurfaces` undoes it.
 */
export async function closePassingSurfaceParts(page: Page, known: Map<string, boolean>, wait = true): Promise<string[]> {
	await ensurePageHelpers(page);
	const { closed, learned } = await page.evaluate(async ({ attribute, known, waitMs }) => {
		const state = window as unknown as OpenedSurfaceState;
		const authored = state.__dlaInitialClasses;
		const answers = new Map(known);
		const closed: string[] = [];
		const learned: Array<[string, boolean]> = [];
		if (!authored) return { closed, learned };
		const shown = (node: Element) => window.__dlaPage.visible(node, { opacity: 'ancestors', geometry: 'viewport-overlap' });
		const setClass = (node: Element, classes: string | null) => { if (classes === null) node.removeAttribute('class'); else node.setAttribute('class', classes); };
		const hiddenAsAuthored = (node: HTMLElement, classes: string | null) => {
			const current = node.getAttribute('class');
			const style = node.getAttribute('style');
			node.style.setProperty('transition', 'none', 'important');
			setClass(node, classes);
			const hidden = !shown(node);
			setClass(node, current);
			// Settle the restored pose before transitions apply again.
			getComputedStyle(node).opacity;
			// Written first: Chromium leaves an empty attribute when it removes one only CSSOM has set.
			node.setAttribute('style', style ?? '');
			if (style === null) node.removeAttribute('style');
			return hidden;
		};
		const pending: Array<{ node: Element; key: string; classes: string | null }> = [];
		for (const node of document.querySelectorAll<HTMLElement>(`[${attribute}] *`)) {
			const classes = authored.get(node);
			const current = node.getAttribute('class');
			if (!(node instanceof HTMLElement) || classes === undefined || classes === current || !shown(node)) continue;
			const key = JSON.stringify([node.tagName, node.id, classes, current]);
			const passing = answers.get(key);
			if (passing === undefined) {
				if (waitMs && hiddenAsAuthored(node, classes)) pending.push({ node, key, classes });
			} else if (passing) {
				const opened = state.__dlaOpenedSurfaces ??= new Map();
				if (!opened.has(node)) opened.set(node, current);
				setClass(node, classes);
				closed.push(node.id ? `#${node.id}` : node.tagName.toLowerCase());
			}
		}
		const deadline = performance.now() + waitMs;
		while (pending.length) {
			for (const part of [...pending]) {
				const passed = part.node.getAttribute('class') === part.classes && !shown(part.node);
				if (!passed && performance.now() < deadline) continue;
				learned.push([part.key, passed]);
				pending.splice(pending.indexOf(part), 1);
			}
			if (pending.length) await new Promise(resolve => setTimeout(resolve, 100));
		}
		return { closed, learned };
	}, { attribute: INITIAL_SCROLL_CLASS_ATTRIBUTE, known: [...known], waitMs: wait ? PASSING_PART_WAIT_MS : 0 });
	for (const [key, passing] of learned) if (passing || !known.has(key)) known.set(key, passing);
	return closed;
}

/** Give surfaces `closeOpenedFixedSurfaces` and `closePassingSurfaceParts` closed their opened classes back. */
export async function reopenFixedSurfaces(page: Page): Promise<void> {
	await page.evaluate(() => {
		const state = window as unknown as OpenedSurfaceState;
		for (const [node, classes] of state.__dlaOpenedSurfaces ?? []) {
			if (classes === null) node.removeAttribute('class');
			else node.setAttribute('class', classes);
		}
		delete state.__dlaOpenedSurfaces;
	});
}

/**
 * Compare same-node poses before capture's temporary class writes. Classes
 * capture adds itself (`data-blocks-engine-capture-*` markers, such as a
 * member sign-in control's) are capture contract, not page state: whether one
 * lands before or after the initial snapshot must not change the record.
 */
export function observeRuntimeStateClasses(): WeakMap<Element, string> {
	// Serialized into the page, so CAPTURE_EVIDENCE_PREFIX is spelled out here.
	const capturePrefix = 'data-blocks-engine-capture-';
	const addedClasses = new WeakMap<Element, string>();
	const initial = (window as unknown as InitialClassState).__dlaInitialClasses;
	if (!initial) return addedClasses;
	for (const node of document.querySelectorAll('html,body,body *')) {
		const before = initial.get(node);
		if (before === undefined || before === node.getAttribute('class')) continue;
		const authored = new Set((before ?? '').split(/[\t\n\f\r ]+/));
		const added = [...node.classList].filter(token => !authored.has(token) && !token.startsWith(capturePrefix));
		if (added.length) addedClasses.set(node, added.join(' '));
	}
	return addedClasses;
}

function learnedStyle(initial: string, learned: string, properties: ReadonlySet<string>): string {
	try {
		const before = postcss.parse(`x{${initial}}`).first as postcss.Rule;
		const after = postcss.parse(`x{${learned}}`).first as postcss.Rule;
		before.walkDecls(declaration => { if (properties.has(declaration.prop)) declaration.remove(); });
		after.walkDecls(declaration => { if (properties.has(declaration.prop)) before.append(declaration.clone()); });
		return before.nodes.map(node => node.toString()).join(';');
	} catch {
		return initial;
	}
}

/** Stable correspondence for applying learned geometry without replacing initial content/state. */
export async function markInitialDocument(page: Page): Promise<void> {
	await markInitialScrollClasses(page);
	await page.evaluate(attribute => {
		// The mark is an attribute, so a runtime's cloneNode() copies it onto new
		// elements (infinite-carousel clones rebuilt on resize). Each element's own
		// mark is also kept off-DOM, where cloning cannot reach it.
		const owners = (window as unknown as InitialNodeState).__dlaInitialNodes = new WeakMap();
		let index = 0;
		for (const node of document.querySelectorAll('body,body *')) {
			const mark = String(index++);
			node.setAttribute(attribute, mark);
			owners.set(node, mark);
		}
	}, NODE);
}

/**
 * Drop correspondence marks that elements did not receive from markInitialDocument
 * (copied by cloneNode() or innerHTML), so only the marked element itself can
 * carry learned geometry back to its initial node.
 */
export async function releaseCopiedInitialMarks(page: Page): Promise<number> {
	return page.evaluate(attribute => {
		const owners = (window as unknown as InitialNodeState).__dlaInitialNodes;
		if (!owners) return 0;
		let released = 0;
		for (const node of document.querySelectorAll(`[${attribute}]`)) {
			if (owners.get(node) === node.getAttribute(attribute)) continue;
			node.removeAttribute(attribute);
			released++;
		}
		return released;
	}, NODE);
}

/** Apply sweep aliases only where this state's capture-width classes agree. */
export function applyWidthClasses(target: cheerio.Cheerio<CheerioElement>): void {
	const marked = target.attr(WIDTH_CLASSES_ATTRIBUTE);
	if (marked === undefined) return;
	target.removeAttr(WIDTH_CLASSES_ATTRIBUTE);
	let pairs: unknown;
	try {
		pairs = JSON.parse(marked);
	} catch {
		return;
	}
	if (!Array.isArray(pairs)) return;
	for (const pair of pairs) {
		if (!Array.isArray(pair) || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
		// The sweep describes the initial component state, not every state
		// that later reuses this DOM node. Missing evidence is not agreement.
		if (typeof pair[2] !== 'boolean' || target.hasClass(pair[0]) !== pair[2]) continue;
		target.removeClass(pair[0]).addClass(pair[1]);
	}
}

/** Only learned style declarations may cross back from exploration to the initial tree. */
export function projectInitialDocument(initial: string, learned: string, linkedSheet?: Parameters<typeof projectViewportClassRules>[1]): string {
	// Parsing would repair nested bodies and hide the integrity violation.
	if (isStackingArtifact(initial) || isStackingArtifact(learned)) return isStackingArtifact(initial) ? initial : learned;
	const $ = cheerio.load(initial);
	const later = cheerio.load(learned);
	// A mark several later elements share names no single element: transferring
	// any one's geometry could move the initial node to a copy's position.
	const learnedById = new Map<string, CheerioElement | null>();
	for (const node of later(`[${NODE}]`).toArray()) {
		const id = later(node).attr(NODE)!;
		learnedById.set(id, learnedById.has(id) ? null : node);
	}
	// A runtime may remount a subtree at some width before the sweep learns it.
	// The remounted nodes carry no mark; the same role in the same place under a
	// matched parent is still the element whose geometry was learned.
	const remounted = new Set<CheerioElement>();
	for (const node of $(`[${NODE}]`).toArray()) {
		const target = $(node);
		if (learnedById.has(target.attr(NODE)!)) continue;
		const parent = learnedById.get(target.parent().attr(NODE) ?? '');
		if (!parent) continue;
		const siblings = later(parent).children();
		const candidate = siblings.get(target.index());
		if (!candidate || siblings.length !== target.siblings().length + 1) continue;
		const source = later(candidate);
		if (source.attr(NODE) !== undefined || candidate.tagName !== node.tagName ||
			['id', 'role'].some(name => source.attr(name) !== target.attr(name)) || source.text() !== target.text()) continue;
		learnedById.set(target.attr(NODE)!, candidate);
		remounted.add(candidate);
	}
	$(`[${NODE}]`).each((_index, node) => {
		const target = $(node);
		const matched = learnedById.get(target.attr(NODE)!);
		if (matched) {
			const source = later(matched);
			// A width sweep may have caused a framework render. Geometry is only
			// transferable to the same element, not its replacement or new content.
			for (const [name, value] of Object.entries(source.attr() ?? {})) {
				// Only geometry transfers from a remount; other evidence describes that node.
				if (remounted.has(matched)) break;
				// Class and media provenance describe the retained baseline class/src,
				// not the pose or image rendition left by the width sweep; playback is
				// what the baseline saw, before anything capture did could start it.
				if (name === RUNTIME_STATE_CLASSES || name === SELF_PLAYING_ATTRIBUTE || name === LEARNED_GEOMETRY_ATTRIBUTE || name === 'data-blocks-engine-capture-original-src') continue;
				if (name.startsWith('data-blocks-engine-capture-') && name !== NODE && name !== INITIAL_SCROLL_CLASS_ATTRIBUTE) target.attr(name, value);
			}
			applyWidthClasses(target);
			// Source resize writes are not evidence of learned geometry.
			const properties = new Set((source.attr(LEARNED_GEOMETRY_ATTRIBUTE) ?? '').split(' ').filter(Boolean));
			for (const property of (target.attr(RELEASED_GEOMETRY_ATTRIBUTE) ?? '').split(' ')) properties.delete(property);
			if (properties.size) {
				target.attr('style', learnedStyle(target.attr('style') ?? '', source.attr('style') ?? '', properties));
				for (const name of ['data-blocks-engine-capture-fluid-id', 'data-blocks-engine-capture-fluid-segment']) {
					const value = source.attr(name);
					if (value !== undefined) target.attr(name, value);
				}
			}
		}
		target.removeAttr(NODE);
		target.removeAttr(RELEASED_GEOMETRY_ATTRIBUTE);
		target.removeAttr(INITIAL_SCROLL_CLASS_ATTRIBUTE);
	});
	for (const node of later('style[data-blocks-engine-capture-fluid-rules],style[data-blocks-engine-capture-fluid-sheet-rules]').toArray()) $('head').append(later(node).toString());
	// A runtime sheet whose fitted declarations the authored cascade reproduces
	// serializes without them; its capture-width text identifies it.
	for (const node of later(`style[${RUNTIME_SHEET_PRUNED_ATTRIBUTE}]`).toArray()) {
		const from = later(node).attr(RUNTIME_SHEET_PRUNED_ATTRIBUTE);
		const to = later(node).text();
		$('style').filter((_index, style) => $(style).text() === from).text(to);
	}
	return projectViewportClassRules($.html(), linkedSheet);
}
