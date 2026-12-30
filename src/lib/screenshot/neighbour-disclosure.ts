import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';
import type { CapturedComponent } from './component-states.js';
import { activateTrigger } from './interaction-capture.js';
import { cancelUnhandledLinks, lockMainFrameNavigation } from './probe-guards.js';
import { SETTLE_WINDOWS } from './settle-windows.js';

// Probe a small shortlist after the declared components. An unanswered opening
// gets one retry, but only from the same closed pose. Replay still requires
// observing the same existing panel open and close.
const MAX_PROBES = 4;

/** The longest a panel that answered a press may keep moving. */
const NEIGHBOUR_MOTION_MS = 2_000;

/** Buttons that name nothing they open, and buttons that declare a collapsed state but not the panel it belongs to. */
export type NeighbourTriggers = 'undeclared' | 'collapsed';

/**
 * Retain the original nodes in the probe realm: mounting a lookalike is not
 * revealing an existing panel. Only visibility observation polls in-page.
 */
function collectNeighbours({ skip, limit, kind }: { skip?: string; limit: number; kind: NeighbourTriggers }) {
	const path = (node: Element) => window.__dlaPage.selectorPath(node, { stop: document.body, prefix: 'body > ', id: 'unique-target', index: 'if-repeated' });
	const visible = (node: Element) => window.__dlaPage.visible(node, { opacity: 'ancestors', visibility: 'include-collapse' });
	const eligible = (button: HTMLButtonElement) => !button.form &&
		!button.matches(':disabled,[type="submit" i],[type="reset" i],[aria-controls],[aria-haspopup],[aria-pressed],[aria-checked],[aria-selected],[role]:not([role="button"]),[command],[commandfor],[popovertarget],[formaction],[data-href],[data-url]') &&
		(kind === 'collapsed' ? button.getAttribute('aria-expanded') === 'false' : !button.hasAttribute('aria-expanded')) &&
		!button.closest('a,form,label,details,dialog,[aria-disabled="true"],[inert]') && !(skip && button.matches(skip)) && visible(button);
	const candidates: Array<{ trigger: string; button: HTMLButtonElement; panels: Array<{ selector: string; node: HTMLElement; resting?: string[] }> }> = [];
	for (const button of document.querySelectorAll<HTMLButtonElement>('button')) {
		if (candidates.length >= limit) break;
		if (!eligible(button)) continue;
		const labelled = button.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(' ');
		if (![labelled, button.getAttribute('aria-label'), button.textContent, button.title].some(value => value?.trim())) continue;
		const panels: typeof candidates[number]['panels'] = [];
		for (let member: Element = button, depth = 0; depth < 2; depth++) {
			const parent = member.parentElement;
			if (!parent || parent.matches('body,main,header,footer,nav') || parent.children.length > 8) break;
			if (Array.from(parent.querySelectorAll('button,[role="button"]')).some(other => other !== button && visible(other))) break;
			for (const node of parent.children) {
				if (node === member || !(node instanceof HTMLElement) || node.matches('script,style,template,noscript,dialog,[popover],[role="dialog"],[role="menu"],[role="listbox"],[data-blocks-engine-capture-hydrated-disclosure]') || skip && node.matches(skip)) continue;
				if ((!node.textContent?.trim() && !node.querySelector('img[alt]:not([alt=""]),a[href][aria-label]')) || visible(node)) continue;
				// Links a site-chrome button declares are a navigation submenu, which has its own evidence.
				if (kind === 'collapsed' && button.closest('header,nav,footer,[role="navigation"],[role="banner"]') && node.querySelector('a[href]')) continue;
				panels.push({ selector: path(node), node });
			}
			if (panels.length) break;
			member = parent;
		}
		if (panels.length) candidates.push({ trigger: path(button), button, panels });
	}
	const markup = (node: Element) => node.outerHTML.slice(0, 512 * 1024);
	// Node identity comes first: a page can mount siblings while the panel is
	// open, which shifts positional addresses. A framework can also rebuild the
	// pair on each press. Follow a rebuilt node only when the original is gone
	// and its address holds the same element with the same name and text, so a
	// panel mounted by the press never counts as a revealed one.
	const follow = <T extends HTMLElement>(node: T, selector: string): T | null => {
		if (node.isConnected) return node;
		const next = document.querySelector<T>(selector);
		return next && next.tagName === node.tagName && next.id === node.id && next.getAttribute('aria-label') === node.getAttribute('aria-label') &&
			next.textContent === node.textContent && next.children.length === node.children.length ? next : null;
	};
	const intact = (candidate: typeof candidates[number]) => {
		const button = follow(candidate.button, candidate.trigger);
		const nodes = candidate.panels.map(({ node, selector }) => follow(node, selector));
		if (!button || nodes.some(node => !node)) return false;
		candidate.button = button;
		candidate.panels.forEach((panel, i) => { panel.node = nodes[i]!; });
		return true;
	};
	const animating = (node: Element) => node.getAnimations({ subtree: true })
		.some(animation => animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity);
	// A panel that animates its height is visible from the first frame and
	// hidden after the last, and only then sizes itself. An opened one is read
	// at rest; a closing one still moving has answered the press.
	const wait = async (index: number, open: boolean, { ms, quietMs, motionMs }: { ms: number; quietMs: number; motionMs: number }) => {
		const candidate = candidates[index];
		const started = performance.now();
		let pose = '', since = started;
		while (intact(candidate)) {
			const now = performance.now();
			const shown = candidate.panels.flatMap(({ node }, i) => visible(node) ? [i] : []);
			const answered = open === Boolean(shown.length);
			if (answered && !open) return shown;
			const next = candidate.panels.map(({ node }) => node.outerHTML).join('');
			if (next !== pose || candidate.panels.some(({ node }) => animating(node))) { pose = next; since = now; }
			const still = now - since >= quietMs;
			if (still && (answered || now - started >= ms) || now - started >= ms + motionMs) return shown;
			await new Promise(resolve => setTimeout(resolve, 25));
		}
		return null;
	};
	return {
		triggers: candidates.map(({ trigger }) => trigger), wait,
		address: (index: number) => intact(candidates[index]) ? path(candidates[index].button) : null,
		closed(index: number) {
			const candidate = candidates[index];
			if (!intact(candidate) || !eligible(candidate.button) || candidate.panels.some(({ node }) => visible(node))) return null;
			const classes = candidate.panels.map(({ node }) => [...node.parentElement!.classList]);
			for (const [i, panel] of candidate.panels.entries()) panel.resting ??= classes[i];
			return { trigger: markup(candidate.button), panels: candidate.panels.map(({ node }) => markup(node)), classes };
		},
		opened(index: number, panelIndex: number) {
			const candidate = candidates[index];
			if (!intact(candidate)) return null;
			const { node, selector, resting = [] } = candidate.panels[panelIndex];
			const classes = [...node.parentElement!.classList];
			const open = node.cloneNode(true) as HTMLElement;
			open.removeAttribute('hidden');
			const style = getComputedStyle(node);
			// The authored stylesheet can depend on a class on the container.
			// Replay toggles it; the panel's own pose holds without it too.
			for (const property of ['display', 'visibility', 'opacity']) open.style.setProperty(property, style.getPropertyValue(property), 'important');
			return { selector, panel: markup(open), trigger: markup(candidate.button),
				container: { add: classes.filter(name => !resting.includes(name)), remove: resting.filter(name => !classes.includes(name)) } };
		},
	};
}

export async function exploreNeighbourDisclosures(page: Page, viewport: CapturedComponent['viewport'], skip: string | undefined, deadline: number, append: (component: CapturedComponent) => void, attempted: Set<string>, kind: NeighbourTriggers = 'undeclared'): Promise<boolean> {
	if (attempted.size >= MAX_PROBES || Date.now() >= deadline) return false;
	const probe = await page.evaluateHandle(collectNeighbours, { skip: [skip, ...attempted].filter(Boolean).join(','), limit: MAX_PROBES - attempted.size, kind });
	try {
		const triggers = await probe.evaluate(state => state.triggers);
		for (const [index, trigger] of triggers.entries()) {
			if (Date.now() >= deadline) break;
			attempted.add(trigger);
			const drive = await exploreNeighbour(index, trigger).catch(orElse('stop' as const));
			if (drive === 'stop') return false;
			if (drive) append(drive);
		}
		return true;
	} finally { await probe.dispose().catch(orElse(undefined)); }

	async function exploreNeighbour(index: number, trigger: string): Promise<CapturedComponent | 'stop' | undefined> {
		let left = false;
		const url = page.url();
		const unlock = await lockMainFrameNavigation(page, () => { left = true; });
		try {
			const resting: { snapshot?: ReturnType<ReturnType<typeof collectNeighbours>['closed']> } = {};
			const baseline = async () => {
				resting.snapshot = await probe.evaluate((state, index) => state.closed(index), index);
				return resting.snapshot !== null;
			};
			const press = (address: string, ready?: () => Promise<boolean>) => cancelUnhandledLinks(page, () => activateTrigger(page, address, ready));
			if (await press(trigger, baseline) || left || page.url() !== url) return 'stop';
			const closed = resting.snapshot;
			if (!closed) return;
			const timing = { index, windows: { ms: SETTLE_WINDOWS.neighbourDisclosureMs, quietMs: SETTLE_WINDOWS.neighbourQuietMs, motionMs: NEIGHBOUR_MOTION_MS } };
			const wait = (open: boolean) => probe.evaluate((state, { index, windows, open }) => state.wait(index, open, windows), { ...timing, open });
			let shown = await wait(true);
			if (!shown || left || page.url() !== url) return 'stop';
			if (!shown.length && Date.now() < deadline) {
				const address = await probe.evaluate((state, index) => state.address(index), index);
				if (!address) return 'stop';
				// Activation settles scroll and animations before checking the baseline.
				// If the first press answered in that interval, do not toggle it shut.
				if (await press(address, async () => {
					const current = await probe.evaluate((state, index) => state.closed(index), index);
					return Date.now() < deadline && current !== null && current.trigger === closed.trigger &&
						current.panels.every((panel, i) => panel === closed.panels[i]) &&
						JSON.stringify(current.classes) === JSON.stringify(closed.classes);
				}) || left || page.url() !== url) return 'stop';
				shown = await wait(true);
			}
			if (!shown || left || page.url() !== url) return 'stop';
			if (!shown.length) return;
			const open = await probe.evaluate((state, { index, panel }) => state.opened(index, panel), { index, panel: shown[0] });
			if (!open) return 'stop';
			const address = await probe.evaluate((state, index) => state.address(index), index);
			if (!address || await press(address) || left || page.url() !== url) return 'stop';
			const restored = await wait(false);
			if (!restored || restored.length || left || page.url() !== url) return 'stop';
			if (shown.length !== 1) return;
			const { add, remove } = open.container;
			return { selector: trigger, panel: open.selector, ...(add.length || remove.length ? { container: open.container } : {}), viewport, kind: 'disclosure', initial: 'closed', status: 'captured',
				states: [{ id: 'closed', html: closed.trigger + closed.panels[shown[0]] }, { id: 'open', html: open.trigger + open.panel }],
				transitions: [{ from: 'closed', to: 'open', trigger: { selector: trigger, action: 'click' } }, { from: 'open', to: 'closed', trigger: { selector: trigger, action: 'click' } }],
			};
		} finally { await unlock(); }
	}
}
