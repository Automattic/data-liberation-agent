import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { Page } from 'playwright';
import { snapshotCarousels, exploreCarousel, type Slideshow } from './carousel-components.js';
import { activateTrigger, captureControlledDisclosure, type CapturedDialogInteraction, type InteractionStatesReport, type WindowHeightBudget } from './interaction-capture.js';
import { disclosureControlCandidates, proveDisclosureControl, type DisclosureControl } from './disclosure-control.js';
import { cancelUnhandledLinks } from './probe-guards.js';
import { exploreNeighbourDisclosures } from './neighbour-disclosure.js';
import { orElse } from '../failure-class.js';

/** A route's stateful surfaces, not an inventory of individual trigger clicks. */
export interface CapturedComponent {
	selector: string;
	/** Layout in which the trigger rendered and its states were explored. */
	viewport?: { id?: string; width: number; height: number };
	/** The visible control proven to toggle the panel when the declared trigger (`selector`) is not rendered. */
	control?: DisclosureControl;
	/** `selector` is a group of items whose panels mount on activation without `aria-controls`. */
	accordion?: import('./accordion-components.js').AccordionEvidence;
	/** Activation turns `selector` between two resting transforms, showing content that faced away. */
	transformToggle?: import('./transform-toggles.js').TransformToggleEvidence;
	/** Activating `selector` shows and focuses a text field that is already in the page. */
	fieldReveal?: import('./field-reveal.js').FieldReveal;
	function?: 'slideshow';
	slideshow?: Slideshow;
	collection?: import('./collection-capture.js').CollectionEvidence;
	steppedFlow?: import('./stepped-flow-capture.js').SteppedFlowEvidence;
	kind: 'collection' | 'tabs' | 'disclosure' | 'dialog' | 'listbox' | 'carousel' | 'menu' | 'filter' | 'choice-group' | 'stepped-flow' | 'unsupported';
	initial: string;
	/** Initial region for unlabelled tabs, or the resolved panel of a disclosure. */
	panel?: string;
	/** Classes the press adds to and removes from the panel's parent, which its stylesheet may open the panel through. */
	container?: { add: string[]; remove: string[] };
	/** An in-place disclosure whose resting panel clips unchanged content. */
	clipped?: true;
	/** Each pane is its own element, and activation exchanges which one shows. */
	existingPanels?: boolean;
	/** `boxTree` belongs to a state with no `evidence`, such as an initially open dialog. */
	states: Array<{ id: string; html: string; evidence?: CapturedDialogInteraction; boxTree?: import('./panel-box-trees.js').PanelBoxTree }>;
	transitions: Array<{ from: string; to: string; trigger: { selector: string; action: 'click' | 'keyboard' | 'swipe' } }>;
	status: 'captured' | 'unsupported' | 'partial';
	reason?: string;
}

export interface ComponentBaseline {
	components: CapturedComponent[];
	controls: Array<{ component: number; selector: string; state: string }>;
	/** All descendants are excluded from the older shape-based probes. */
	skip?: string;
}

/** Read only. Called before any component exploration, on the settled route. */
export async function snapshotComponents(page: Page): Promise<ComponentBaseline> {
	const carousels = await snapshotCarousels(page);
	const baseline = await page.evaluate((carousels) => {
		const selector = (element: Element) => window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ', id: 'unique-target' });
		const components: CapturedComponent[] = carousels;
		const controls: ComponentBaseline['controls'] = [];
		const roots: string[] = carousels.map(node => node.selector);
		for (const root of Array.from(document.querySelectorAll('[role="tablist"],details,[aria-roledescription="carousel"],[aria-expanded][aria-controls]:not([role="tab"]),[aria-haspopup]')).slice(0, 64)) {
			const target = window.__dlaPage.controlledPanel(root, root.getAttribute('aria-controls') ?? '');
			if (carousels.some(node => document.querySelector(node.selector)?.contains(root))) continue;
			const surface = target?.matches('[role="dialog"],[role="listbox"],[role="menu"],dialog') ? target : target?.querySelector('[role="dialog"],[role="listbox"],[role="menu"],dialog');
			const role = surface?.getAttribute('role') ?? (surface?.tagName === 'DIALOG' ? 'dialog' : root.getAttribute('aria-haspopup'));
			const kind: CapturedComponent['kind'] = root.matches('[role="tablist"]') ? 'tabs' : root.matches('details') ? 'disclosure' : root.matches('[aria-roledescription="carousel"]') ? 'carousel' : role === 'dialog' || role === 'listbox' || role === 'menu' ? role : !role && target && (!root.closest('header,nav,footer,[role="navigation"],[role="banner"]') || !target.querySelector('a[href]')) ? 'disclosure' : 'unsupported';
			const rootSelector = selector(root);
			const dedicated = kind === 'tabs' || kind === 'disclosure' || kind === 'carousel';
			const members = kind === 'disclosure' && !root.matches('details') ? [root as HTMLElement] : Array.from(root.querySelectorAll<HTMLElement>(kind === 'tabs' ? '[role="tab"]' : kind === 'disclosure' ? ':scope > summary' : 'button,[role="button"]'));
			const selected = kind === 'tabs' ? members.findIndex(member => member.getAttribute('aria-selected') === 'true') : -1;
			const activeSlide = kind === 'carousel' ? Array.from(root.querySelectorAll('[aria-roledescription="slide"]')).findIndex(slide => !slide.hasAttribute('hidden') && getComputedStyle(slide).display !== 'none') : -1;
			const initial = kind === 'tabs' ? `tab-${Math.max(0, selected)}` : kind === 'disclosure' ? (root.hasAttribute('open') || root.getAttribute('aria-expanded') === 'true' ? 'open' : 'closed') : kind === 'carousel' ? `slide-${Math.max(0, activeSlide)}` : root.getAttribute('aria-expanded') === 'true' ? 'open' : 'closed';
			const component = components.length;
			// Tabs own their panels even when the runtime has not mounted them yet.
			let owner = root;
			if (kind === 'tabs') {
				const targets = members.map(member => member.getAttribute('aria-controls')).filter(Boolean);
				while (owner.parentElement && owner !== document.body && targets.some(id => { const panel = document.getElementById(id!); return panel && !owner.contains(panel); })) owner = owner.parentElement;
			}
			const initialPanel = kind === 'tabs' ? document.getElementById(members[Math.max(0, selected)]?.getAttribute('aria-controls') ?? '') : undefined;
			components.push({ selector: rootSelector, kind, initial, states: [{ id: initial, html: (initialPanel?.outerHTML ?? owner.outerHTML + (target && !owner.contains(target) ? target.outerHTML : '')).slice(0, 512 * 1024) }], transitions: [], status: kind === 'unsupported' ? 'unsupported' : 'captured' });
			if (!dedicated) continue;
			roots.push(rootSelector);
			members.slice(0, 24).forEach((member, index) => controls.push({ component, selector: selector(member), state: kind === 'tabs' ? `tab-${index}` : kind === 'disclosure' ? (initial === 'open' ? 'closed' : 'open') : '' }));
		}
		return { components, controls, ...(roots.length ? { skip: roots.flatMap(root => [root, root + ' *']).join(',') } : {}) };
	}, carousels);
	return baseline;
}

/**
 * Page-side: bind a tablist without `aria-controls` to the nearest region outside
 * it (siblings, then up to two ancestor levels) whose markup activation changed.
 * If two panes exchange hidden, record the newly revealed sibling instead.
 * Without `before`, it returns those regions' markup for the next comparison.
 */
const siblingPanel = ({ selector, panel, before, initial, state, index }: { selector: string; panel?: string; before?: string[]; initial: string; state: string; index: number }) => {
	const root = document.querySelector(selector);
	const regions: Element[] = [];
	for (let node = root, depth = 0; node?.parentElement && node !== document.body && depth < 3; node = node.parentElement, depth++) {
		for (const sibling of Array.from(node.parentElement.children)) if (sibling !== node && !sibling.matches('script,style,template,link,meta,noscript') && regions.length < 48) regions.push(sibling);
	}
	// Compare authored markup only: a re-render drops capture instrumentation
	// from regions whose content it leaves unchanged.
	const markup = (element: Element) => {
		const clone = element.cloneNode(true) as Element;
		for (const node of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
			for (const name of node.getAttributeNames()) if (name === 'data-blocks-engine-node-id' || name.startsWith('data-blocks-engine-capture-')) node.removeAttribute(name);
		}
		return clone.outerHTML;
	};
	if (!before && !panel) return { regions: regions.map(region => region.outerHTML) };
	const changed = panel ? -1 : regions.findIndex((region, position) => {
		const previous = document.createElement('template');
		previous.innerHTML = before![position] ?? '';
		return previous.content.firstElementChild !== null && markup(region) !== markup(previous.content.firstElementChild);
	});
	const region = panel ? document.querySelector(panel) : regions[changed];
	if (!root || !region || region.contains(root)) return null;
	const path = (element: Element) => window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ', id: 'unique-target' });
	// The initial panel keeps the region's id so route styling still applies.
	const base = region.id || `capture-tabpanel-${index}`;
	const asPanel = (element: Element, id: string, existingId?: string) => {
		const clone = element.cloneNode(true) as Element;
		clone.setAttribute('role', 'tabpanel');
		clone.id = existingId ?? (id === initial && region.id ? region.id : `${base}-${id}`);
		return clone.outerHTML.slice(0, 512 * 1024);
	};
	const previous = document.createElement('template');
	if (!panel) previous.innerHTML = before![changed]!;
	const tabs = root.querySelectorAll('[role="tab"]');
	const selected = tabs[Number(state.slice(4))];
	if (before && selected?.getAttribute('aria-selected') === 'true' && !root.querySelector('[role="tab"][aria-controls]')) {
		const swapped = regions.filter((element, position) => {
			if (!element.id) return false;
			const template = document.createElement('template');
			template.innerHTML = before[position] ?? '';
			const prior = template.content.firstElementChild;
			return prior?.id === element.id && prior.hasAttribute('hidden') !== element.hasAttribute('hidden')
				&& document.querySelectorAll(`#${CSS.escape(element.id)}`).length === 1;
		});
		const outgoing = swapped.find(element => element.hasAttribute('hidden'));
		const incoming = swapped.find(element => !element.hasAttribute('hidden'));
		if (swapped.length === 2 && outgoing && incoming && outgoing.parentElement === incoming.parentElement && (!panel || outgoing.parentElement === region.parentElement)) {
			previous.innerHTML = before[regions.indexOf(outgoing)]!;
			return {
				panel: panel ?? path(outgoing), existingPanels: true,
				html: asPanel(incoming, state, incoming.id),
				initialHtml: panel ? undefined : asPanel(previous.content.firstElementChild!, initial, outgoing.id),
			};
		}
	}
	if (panel && before) return null;
	return { panel: panel ?? path(region), html: asPanel(region, state), ...(previous.content.firstElementChild ? { initialHtml: asPanel(previous.content.firstElementChild, initial) } : {}) };
};

/**
 * Page-side: the panel the selected tab controls, or null until one is classified.
 * `aria-controls` alone does not make an element a panel: without the role, the
 * activated tab must be selected and show it in place of every other tab's.
 */
const controlledPanel = ({ selector, initial, state }: { selector: string; initial: string; state: string }) => {
	const root = document.querySelector(selector);
	const selected = root?.querySelector('[role="tab"][aria-selected="true"]');
	if (!root || !selected) return null;
	if (!selected.hasAttribute('aria-controls')) return { unbound: true };
	const controlled = (tab?: Element) => document.getElementById(tab?.getAttribute('aria-controls') ?? '');
	const panel = controlled(selected);
	if (!panel) return null;
	if (panel.getAttribute('role') === 'tabpanel') return { html: panel.outerHTML.slice(0, 512 * 1024) };
	const tabs = Array.from(root.querySelectorAll('[role="tab"]'));
	const first = controlled(tabs[Number(initial.slice(4))]);
	if (tabs[Number(state.slice(4))] !== selected || panel.contains(root) || !first) return null;
	if (tabs.some(tab => window.__dlaPage.visible(controlled(tab)) !== (tab === selected))) return null;
	const clone = panel.cloneNode(true) as Element;
	clone.setAttribute('role', 'tabpanel');
	return { html: clone.outerHTML.slice(0, 512 * 1024), panel: window.__dlaPage.selectorPath(first, { stop: document.body, prefix: 'body > ', id: 'unique-target' }) };
};

/** Record the open state and its transitions of a closed disclosure driven by `trigger`. `provenTrigger` is its open markup when already observed. */
async function exploreDisclosure(page: Page, component: CapturedComponent, trigger: string, heights: WindowHeightBudget, provenTrigger?: string): Promise<void> {
	try {
		const { evidence, restored, dismissal, openTrigger, closedHtml, panel, clipped } = await captureControlledDisclosure(page, trigger, heights);
		if (evidence?.dialog) {
			if (closedHtml && !provenTrigger) component.states[0] = { id: 'closed', html: closedHtml };
			if (panel) component.panel = panel;
			if (clipped) component.clipped = true;
			component.states.push({ id: 'open', html: (provenTrigger ?? openTrigger ?? '') + evidence.dialog.html, evidence });
			component.transitions.push({ from: 'closed', to: 'open', trigger: { selector: trigger, action: 'click' } });
			if (restored && dismissal) component.transitions.push({ from: 'open', to: 'closed', trigger: dismissal });
		}
		if (!evidence || !restored) { component.status = 'partial'; component.reason = !evidence ? 'activation did not reveal a classified state' : 'disclosure dismissal did not restore baseline'; }
	} catch { component.status = 'partial'; component.reason = 'disclosure exploration failed'; }
}

/**
 * Capture a disclosure through its proven visible control. The capture reads
 * the panel from the trigger's `aria-controls`, so the control carries the
 * proven relation while it is driven.
 */
async function exploreDisclosureControl(page: Page, component: CapturedComponent, { control, closed, open }: NonNullable<Awaited<ReturnType<typeof proveDisclosureControl>>>, heights: WindowHeightBudget): Promise<void> {
	component.control = control;
	const relate = (panel: string | null) => page.evaluate(({ selector, panel }) => {
		const element = document.querySelector(selector);
		if (panel) element?.setAttribute('aria-controls', panel); else element?.removeAttribute('aria-controls');
	}, { selector: control.selector, panel });
	try {
		// Each state's markup is the control followed by its panel.
		component.states[0].html = await page.evaluate(({ html, closed }) => {
			const state = document.createElement('template');
			state.innerHTML = html;
			state.content.firstElementChild!.outerHTML = closed;
			return state.innerHTML;
		}, { html: component.states[0].html, closed });
		await relate(control.panel);
		await exploreDisclosure(page, component, control.selector, heights, open);
	} catch { component.status = 'partial'; component.reason = 'disclosure exploration failed'; }
	finally { await relate(null).catch(orElse( undefined )); }
}

export const COMPONENT_EXPLORATION_MS = 30_000;
const EXPLORATION_LIMIT = 'component exploration limit';

/**
 * Exploration owns only component states. It never returns replacement route HTML.
 * `options.components` receives every component up front, those still to explore
 * as partial, and each outcome as it finishes, so a caller whose budget expires
 * keeps the finished ones. No component starts that would, at the pace of the
 * slowest so far, run past `options.deadline`.
 */
export async function exploreComponents(page: Page, baseline: ComponentBaseline, skip?: string, viewports: Array<{ id?: string; width: number; height: number }> = [], options: { deadline?: number; components?: CapturedComponent[]; neighbourSkip?: string } = {}): Promise<CapturedComponent[]> {
	await ensurePageHelpers(page);
	const components = structuredClone(baseline.components);
	const deadline = options.deadline ?? Date.now() + COMPONENT_EXPLORATION_MS;
	const explorable = (component: CapturedComponent, index: number) => Boolean(component.slideshow) || baseline.controls.some(control => control.component === index);
	// The working copy changes while its component is driven, so it is recorded only once finished.
	const recorded = options.components ?? [];
	recorded.splice(0, recorded.length, ...components.map((component, index): CapturedComponent => explorable(component, index) ? { ...structuredClone(component), status: 'partial', reason: EXPLORATION_LIMIT } : component));
	let slowest = 0;
	// An optional step: what it takes says nothing about the pace of the next component.
	const heights: WindowHeightBudget = { remainingMs: () => deadline - Date.now() };
	const originalViewport = page.viewportSize();
	const candidates = viewports.length ? viewports : originalViewport ? [originalViewport] : [];
	try {
	for (const [index, component] of components.entries()) {
		if (!explorable(component, index)) continue;
		const started = Date.now();
		heights.spentMs = 0;
		await explore(index, component, started + slowest > deadline);
		slowest = Math.max(slowest, Date.now() - started - heights.spentMs);
		recorded[index] = component;
	}
	const owned = [skip, options.neighbourSkip, baseline.skip, ...components.map(component => component.selector)].filter(Boolean).join(',');
	// Each profile costs a relayout, so a page without such a button skips them all.
	// Collapsed buttons come last with their own budget: a long list of questions,
	// or one that does not close again, must not cost an undeclared button its probe.
	for (const [kind, selector] of [['undeclared', 'button:not([aria-expanded])'], ['collapsed', 'button[aria-expanded="false"]:not([aria-controls],[aria-haspopup])']] as const) {
		const attempted = new Set<string>();
		const pressable = await page.evaluate(selector => document.querySelector(selector) !== null, selector).catch(orElse(false)) === true;
		for (const viewport of pressable ? candidates : []) {
			if (Date.now() >= deadline) break;
			const size = page.viewportSize();
			if (size?.width !== viewport.width || size?.height !== viewport.height) await page.setViewportSize({ width: viewport.width, height: viewport.height });
			const canContinue = await exploreNeighbourDisclosures(page, viewport, owned, deadline, component => {
				components.push(component);
				recorded.push(component);
			}, attempted, kind).catch(orElse(false));
			if (!canContinue) break;
		}
	}
	return components;
	} finally {
		if (originalViewport) {
			const size = page.viewportSize();
			if (size?.width !== originalViewport.width || size?.height !== originalViewport.height) await page.setViewportSize(originalViewport);
		}
	}

	async function explore(index: number, component: CapturedComponent, late: boolean): Promise<void> {
		let current = component.initial;
		const controls = baseline.controls.filter(control => control.component === index);
		// Exclusion and visibility are observations of the current DOM, not
		// requests to wait for a baseline element to remount. A responsive
		// runtime can remove a control entirely after the snapshot.
		if (skip && await page.evaluate(({ selector, excluded }) => {
			const root = document.querySelector(selector);
			return !root || root.matches(excluded);
		}, { selector: component.selector, excluded: skip }).catch(orElse( true ))) {
			component.status = 'unsupported'; component.reason = 'interaction probe region excluded'; return;
		}
		if (late) { component.status = 'partial'; component.reason = EXPLORATION_LIMIT; return; }
		// Visibility, unlike click actionability, is a layout fact. Do not spend a
		// click timeout on a control hidden by this profile's media queries.
		let rendered = false;
		let standIn: { viewport: typeof candidates[number]; controls: DisclosureControl[] } | undefined;
		const resize = async (viewport: typeof candidates[number]) => {
			const size = page.viewportSize();
			if (size?.width !== viewport.width || size?.height !== viewport.height) await page.setViewportSize({ width: viewport.width, height: viewport.height });
		};
		for (const viewport of candidates) {
			if (Date.now() > deadline) break;
			await resize(viewport);
			rendered = await page.evaluate(selector => {
				return window.__dlaPage.visible(document.querySelector(selector), { visibility: 'include-collapse' });
			}, controls[0]?.selector ?? component.selector).catch(orElse( false ));
			if (rendered) { component.viewport = { ...viewport }; break; }
			if (!standIn && component.kind === 'disclosure' && component.initial === 'closed') {
				const found = await disclosureControlCandidates(page, component.selector, skip).catch(orElse( [] ));
				if (found.length) standIn = { viewport, controls: found };
			}
		}
		// Some libraries never display the trigger they declare; a separate button drives the panel.
		if (!rendered && standIn && Date.now() < deadline) {
			await resize(standIn.viewport);
			const proven = await proveDisclosureControl(page, standIn.controls, deadline).catch(orElse( undefined ));
			if (proven) {
				component.viewport = { ...standIn.viewport };
				await exploreDisclosureControl(page, component, proven, heights);
				return;
			}
		}
		if (!rendered) {
			component.status = 'partial';
			component.reason = Date.now() > deadline ? EXPLORATION_LIMIT : 'trigger not rendered at captured viewports';
			return;
		}
		if (component.slideshow) {
			try { await exploreCarousel(page, component); }
			catch { component.status = 'partial'; component.reason = 'carousel exploration failed'; }
			return;
		}
		if (component.kind === 'disclosure' && component.initial === 'closed' && await page.locator(component.selector).getAttribute('aria-controls')) {
			await exploreDisclosure(page, component, component.selector, heights);
			return;
		}
		// Legacy caches without slideshow observations retain bounded exploration.
		const restore = controls.find(control => control.state === component.initial);
		const drives = component.kind === 'carousel' ? Array.from({ length: 24 }, () => controls.find(control => /next|forward/i.test(control.selector)) ?? controls.at(-1)).filter(Boolean) : component.kind === 'tabs' ? [...controls, ...(restore ? [restore] : [])] : [...controls, ...controls];
		for (const control of drives) {
			if (!control || Date.now() > deadline) { component.status = 'partial'; component.reason = EXPLORATION_LIMIT; break; }
			if (component.kind === 'tabs' && control.state === current) continue;
			try {
				const probe = { selector: component.selector, panel: component.panel, initial: component.initial, state: control.state, index };
				const compareSiblings = component.existingPanels || (component.kind === 'tabs' && !component.panel && current === component.initial && !await page.locator(control.selector).getAttribute('aria-controls'));
				const regions = compareSiblings ? await page.evaluate(siblingPanel, { ...probe, panel: undefined }) : null;
				const unbound = regions && 'regions' in regions ? regions.regions : undefined;
				const left = await cancelUnhandledLinks(page, () => activateTrigger(page, control.selector));
				if (left && component.kind === 'tabs') { component.status = 'unsupported'; component.reason = 'activation navigates to another document'; break; }
				await page.waitForTimeout(150);
				if (component.kind === 'tabs') await page.waitForFunction(controlledPanel, probe, { timeout: 2_000 }).catch(orElse( undefined ));
				const controlled = component.kind === 'tabs' ? await page.evaluate(controlledPanel, probe) : null;
				let observed = component.kind === 'tabs' ? controlled?.html ? { id: control.state, html: controlled.html } : null : await page.evaluate(({ selector, kind }) => {
					const root = document.querySelector(selector);
					if (!root) return null;
					if (kind === 'disclosure') {
						const target = document.getElementById(root.getAttribute('aria-controls') ?? '');
						return { id: root.hasAttribute('open') || root.getAttribute('aria-expanded') === 'true' ? 'open' : 'closed', html: (root.outerHTML + (target ? target.outerHTML : '')).slice(0, 512 * 1024) };
					}
					const slides = Array.from(root.querySelectorAll('[aria-roledescription="slide"]'));
					const active = slides.findIndex(slide => !slide.hasAttribute('hidden') && getComputedStyle(slide).display !== 'none');
					return active >= 0 ? { id: `slide-${active}`, html: root.outerHTML.slice(0, 512 * 1024) } : null;
				}, { selector: component.selector, kind: component.kind });
				if (controlled?.panel && !component.panel) {
					component.panel = controlled.panel;
					component.existingPanels = true;
					component.states[0]!.html = await page.evaluate(html => {
						const state = document.createElement('template');
						state.innerHTML = html;
						state.content.firstElementChild?.setAttribute('role', 'tabpanel');
						return state.innerHTML;
					}, component.states[0]!.html);
				}
				if (!observed && component.kind === 'tabs' && (component.panel || unbound)) {
					const bound = await page.evaluate(siblingPanel, { ...probe, ...(unbound ? { before: unbound } : {}) });
					if (bound?.panel && bound.html) {
						if (bound.initialHtml) component.states[0] = { id: component.initial, html: bound.initialHtml };
						component.panel = bound.panel;
						if (bound.existingPanels) component.existingPanels = true;
						observed = { id: control.state, html: bound.html };
					}
				}
				if (!observed) { component.status = 'unsupported'; component.reason = 'activation did not reveal a classified state'; break; }
				if (!component.states.some(state => state.id === observed.id)) component.states.push(observed);
				component.transitions.push({ from: current, to: observed.id, trigger: { selector: control.selector, action: 'click' } });
				current = observed.id;
				if (component.kind === 'carousel' && current === component.initial) break;
			} catch {
				component.status = 'partial'; component.reason = 'trigger activation failed'; break;
			}
		}
	}
}

/** Probes disagree on writing `:nth-of-type(1)` for an only child of its type; without it both name the node alike. */
const firstOfType = (selector: string): string => selector.replaceAll(':nth-of-type(1)', '');

/** Project the role-classified popup probe into the same component contract. */
export function popupComponents(states: CapturedDialogInteraction[], initial: CapturedComponent[] = []): CapturedComponent[] {
	const result = [...initial];
	for (const state of states) {
		if (state.kind && state.kind !== 'dialog') continue;
		if (state.fieldReveal) {
			const selector = state.trigger.selector;
			if (!result.some(component => component.selector === selector && component.fieldReveal)) result.push({
				selector, kind: 'disclosure', initial: 'closed', fieldReveal: state.fieldReveal, status: 'captured',
				states: [{ id: 'closed', html: '' }, { id: 'open', html: '' }],
				transitions: [{ from: 'closed', to: 'open', trigger: { selector, action: 'click' } }],
			});
			continue;
		}
		if (state.status === 'no-dialog' && !state.dialog) {
			// A classified popup whose trigger opened nothing holds only its resting state.
			const unopened = result.find(component => ['menu', 'dialog', 'listbox'].includes(component.kind) && component.status === 'captured' && !component.transitions.length &&
				(firstOfType(component.selector) === firstOfType(state.trigger.selector) || state.trigger.id && component.selector === '#' + state.trigger.id));
			if (unopened) { unopened.status = 'partial'; unopened.reason = 'the trigger was activated but opened no panel'; }
			continue;
		}
		const role = state.dialog?.role ?? (state.dialog?.tag === 'dialog' || state.trigger.ariaHaspopup === 'dialog' ? 'dialog' : undefined);
		const known = result.find(component => component.selector === state.trigger.selector || state.trigger.id && component.selector === '#' + state.trigger.id);
		const kind = role === 'dialog' || role === 'listbox' || role === 'menu' ? role : known?.kind === 'menu' ? 'menu' : 'unsupported';
		const selector = state.trigger.selector;
		const node = known ?? {
			selector, kind, initial: 'closed', states: [{ id: 'closed', html: '' }], transitions: [], status: kind === 'unsupported' ? 'unsupported' : 'captured',
		} satisfies CapturedComponent;
		if (!result.includes(node)) result.push(node);
		if (kind === 'unsupported') { node.status = 'unsupported'; node.reason = 'surface has no supported semantic role'; continue; }
		node.kind = kind;
		node.status = 'captured';
		if (state.status !== 'captured') { node.status = 'partial'; node.reason = state.error ?? state.status; continue; }
		delete node.reason;
		if (node.initial !== 'open' && !node.states.some(item => item.id === 'open')) node.states.push({ id: 'open', html: state.dialog?.html ?? '', evidence: state });
		else if (node.initial === 'open') node.states[0].evidence = state;
		if (!node.transitions.some(edge => edge.to === 'open')) node.transitions.push({ from: 'closed', to: 'open', trigger: { selector, action: 'click' } });
	}
	for (const component of result) {
		if (component.status !== 'captured' || component.transitions.length || component.initial !== 'closed' || !['menu', 'dialog', 'listbox'].includes(component.kind)) continue;
		component.status = 'partial'; component.reason = 'the trigger was not activated';
	}
	return result;
}

export function componentReplayStates(components: CapturedComponent[] = []): CapturedDialogInteraction[] {
	return components.flatMap(component => component.status === 'unsupported' ? [] : component.states.flatMap(state => state.evidence ? [state.evidence] : []));
}

/** Consume older capture caches, but emit only the component-owned inventory. */
export function routeComponents(report: InteractionStatesReport): CapturedComponent[] {
	const result = popupComponents(report.states, structuredClone(report.components ?? []));
	// The probe proves shared-region behavior independently of the trigger's
	// authored role. Keep the whole set's evidence for the downstream projector.
	const observedSets = new Set(report.states.flatMap(state =>
		state.kind === 'selectable-set' && state.status === 'captured' && state.set && state.dialog?.html
			? [state.set.selector] : []));
	for (const evidence of report.states) {
		if (!evidence.kind || evidence.kind === 'dialog') continue;
		const selector = evidence.gallery?.inline.selector ?? evidence.set?.selector ?? evidence.choiceGroup?.group.selector ?? evidence.trigger.selector;
		// Each viewport's gallery frames are independent replay evidence.
		let component = result.find(node => node.selector === selector && (!evidence.gallery || !node.states.some(state =>
			state.evidence?.gallery && state.evidence.gallery.inline.viewport.width !== evidence.gallery!.inline.viewport.width
		)));
		if (!component) {
			const kind = evidence.kind === 'gallery' ? 'carousel' : evidence.kind === 'disclosure' ? 'disclosure' : evidence.kind === 'selectable-set' && (evidence.trigger.role === 'tab' || observedSets.has(selector)) ? 'tabs' : evidence.kind === 'typed-search' ? 'filter' : evidence.kind === 'choice-group' ? 'choice-group' : 'unsupported';
			const initial = evidence.gallery ? `slide-${evidence.gallery.inline.initial}` : 'initial';
			component = { selector, kind, initial, states: [{ id: initial, html: '' }], transitions: [], status: kind === 'unsupported' ? 'unsupported' : evidence.status === 'captured' ? 'captured' : 'partial' };
			result.push(component);
		}
		if (component.status === 'unsupported') { component.reason = 'shape has no classified component role'; continue; }
		if (evidence.gallery && component.slideshow) continue;
		if (evidence.gallery) {
			const gallery = evidence.gallery.inline;
			component.states = gallery.frames.map((frame, index) => ({ id: `slide-${index}`, html: frame.html, ...(index === gallery.initial ? { evidence } : {}) }));
			component.status = gallery.coverage === 'complete' ? 'captured' : 'partial';
			component.transitions = gallery.pager ? gallery.frames.flatMap((_frame, index) => gallery.pager!.slice(0, gallery.frames.length).flatMap((control, target) =>
				target === index ? [] : [{ from: `slide-${index}`, to: `slide-${target}`, trigger: { selector: gallery.selector + ' ' + control.replace(/^:scope\s*/, ''), action: 'click' as const } }]
			)) : gallery.frames.flatMap((_frame, index) => [
				{ from: `slide-${index}`, to: `slide-${(index + 1) % gallery.frames.length}`, trigger: { selector: gallery.selector + ' ' + gallery.next.replace(/^:scope\s*/, ''), action: 'click' as const } },
				{ from: `slide-${index}`, to: `slide-${(index + gallery.frames.length - 1) % gallery.frames.length}`, trigger: { selector: gallery.selector + ' ' + gallery.previous.replace(/^:scope\s*/, ''), action: 'click' as const } },
			]);
		} else {
			const id = evidence.set ? `member-${evidence.trigger.id ?? evidence.set.index}` : 'open';
			if (!component.states.some(state => state.id === id)) component.states.push({ id, html: evidence.dialog?.html ?? '', evidence });
			component.transitions.push({ from: component.initial, to: id, trigger: { selector: evidence.trigger.selector, action: 'click' } });
		}
	}
	for (const dialog of report.initialDialogs ?? []) {
		const boxes = dialog.dialog.boxTree ? { boxTree: dialog.dialog.boxTree } : {};
		const existing = result.find(node => node.selector === dialog.dialog.selector || node.states.some(state => state.evidence?.dialog?.selector === dialog.dialog.selector));
		if (existing) {
			existing.initial = 'open';
			const open = existing.states.find(state => state.id === 'open');
			if (open) { open.html = dialog.dialog.html; if (!open.evidence) Object.assign(open, boxes); }
			else existing.states.unshift({ id: 'open', html: dialog.dialog.html, ...boxes });
			if (dialog.dismissal) existing.transitions.push({ from: 'open', to: 'closed', trigger: { selector: dialog.dismissal.control.selector, action: 'click' } });
			continue;
		}
		result.push({ selector: dialog.dialog.selector, kind: 'dialog', initial: 'open', states: [{ id: 'open', html: dialog.dialog.html, ...boxes }, ...(dialog.dismissal ? [{ id: 'closed', html: '' }] : [])], transitions: dialog.dismissal ? [{ from: 'open', to: 'closed', trigger: { selector: dialog.dismissal.control.selector, action: 'click' } }] : [], status: dialog.status === 'captured' ? 'captured' : 'partial' });
	}
	return result;
}
