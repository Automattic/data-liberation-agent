import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { attributeSourceDocuments } from '../browser-kit/source-traffic.js';
import { reuseSourceDocument, routeSourceDocuments } from '../source-navigation.js';
import { installResourceReplay, type CapturedResourceStore } from './resource-capture.js';
import type { Page } from 'playwright';
import type { CapturedComponent } from './component-states.js';
import type { Registered } from '../diagnostics/codes.js';

export interface CollectionMember { key: string; url?: string; text: string; html: string }
export interface CollectionEvidence {
	members: CollectionMember[];
	states: Array<{ id: string; trigger?: { selector: string; action: 'click' | 'fill' | 'select'; value?: string }; members: string[] }>;
	controls: string[];
	/** Controls whose action still failed on a fresh document; never replay these selectors. */
	failedControls?: string[];
	coverage: 'complete' | 'partial';
	limits: { pages: number; members: number; controls: number };
	replay: 'unsupported';
}

/** Discover a repeated region and its nearest control-owning ancestor, without site vocabulary. */
export async function collectionRegions(page: Page, skip?: string): Promise<Array<{ selector: string; owner: string }>> {
	return (await collectionCandidates(page, skip)).map(({ selector, owner }) => ({ selector, owner }));
}

/** Discovery and probing share exactly the same control-ownership rules. */
async function collectionCandidates(page: Page, skip?: string) {
	await ensurePageHelpers(page);
	return page.evaluate(excluded => {
		const selector = (element: Element) => window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ', id: 'target' });
		const controlsFor = (root: Element, owner: Element) => {
			const boundary = 'main,section,article,aside,[role="main"],[role="region"],[role="complementary"]';
			const branch = (node: Element): Element => {
				while (node.parentElement && node.parentElement !== owner) node = node.parentElement;
				return node;
			};
			const regionBranch = branch(root);
			// Site chrome: an unsectioned header/footer/nav that navigates, by its links or by this control's
			// disclosure. A section's own toolbar, or a nav holding only filter buttons, can still own a list.
			const siteChrome = (control: Element): boolean => {
				let landmark: Element | null = null;
				for (let node = control.closest('header,footer,nav'); node; node = node.parentElement?.closest('header,footer,nav') ?? null) landmark = node;
				return !!landmark && !landmark.closest(boundary) && (control.hasAttribute('aria-expanded') || !!landmark.querySelector('a[href]'));
			};
			return Array.from(owner.querySelectorAll('button,input[type="search"],select')).filter(control => {
				if (Array.from(root.children).some(member => member.contains(control)) || excluded && control.matches(excluded)) return false;
				// Explicit ownership is stronger than layout proximity, including for forms.
				const targets = (control.getAttribute('aria-controls') ?? '').split(/\s+/).filter(Boolean);
				if (targets.length) return targets.some(id => document.getElementById(id) === root);
				if (siteChrome(control)) return false;
				const controlBranch = branch(control);
				// Never borrow controls from an independent section or a nested form.
				for (let node: Element | null = control; node && node !== owner; node = node.parentElement) {
					if (node.matches(boundary) && !node.contains(root)) return false;
					if (node.matches('form') && !node.contains(root) && node !== controlBranch) return false;
				}
				if (controlBranch === regionBranch) return true;
				const adjacent = regionBranch.previousElementSibling === controlBranch || regionBranch.nextElementSibling === controlBranch;
				// A page-level/multi-section ancestor is not a collection owner by itself.
				// Only a neighboring control/toolbar/header can establish local ownership.
				const broad = owner.matches('main,[role="main"]') || Array.from(owner.children).some(child => child !== regionBranch && child.matches(boundary));
				return !broad || adjacent && !controlBranch.querySelector(boundary);
			}).map(node => ({ selector: selector(node), tag: node.tagName, label: node.getAttribute('aria-label') || node.textContent || '', options: node instanceof HTMLSelectElement ? Array.from(node.options).map(option => option.value) : [] }));
		};
		const found: Array<{ selector: string; owner: string; controls: ReturnType<typeof controlsFor> }> = [];
		for (const root of document.querySelectorAll('main *,section,ul,[role="list"]')) {
			if (root.closest('header,footer,nav') || excluded && root.matches(excluded)) continue;
			// An unrendered region (hidden itself, inside a hidden ancestor such as a dismissed dialog, or zero-size) is not a collection.
			const box = root.getBoundingClientRect();
			if (!root.checkVisibility({ visibilityProperty: true }) || !box.width || !box.height) continue;
			const children = Array.from(root.children);
			if (children.length < 2 || children.length > 200 || !children.every(child => child.tagName === children[0].tagName && child.querySelector('a[href]') && (child.textContent ?? '').trim())) continue;
			if (found.some(region => root.closest(region.selector))) continue;
			let owner: Element | null = root.parentElement;
			for (let depth = 0; owner && owner !== document.body && depth < 3; depth++, owner = owner.parentElement) {
				// A control the adapter excluded from probing is never driven, so it cannot make a region a collection.
				const controls = controlsFor(root, owner);
				if (!controls.length) continue;
				found.push({ selector: selector(root), owner: selector(owner), controls }); break;
			}
		}
		return found.slice(0, 4);
	}, skip);
}

/**
 * Probe a disposable document: exploratory state can never overwrite the initial route tree.
 * Every control click is exploratory, so the probe page only ever sends read-only requests.
 */
export async function captureCollections(page: Page, skip?: string, record?: (diagnostic: { code: Registered<'interaction_request_blocked'>; reason: string }) => void, resourceStore?: CapturedResourceStore): Promise<CapturedComponent[]> {
	const regions = await collectionRegions(page, skip);
	if (!regions.length) return [];
	const probe = await page.context().newPage();
	if (resourceStore) await installResourceReplay(probe, resourceStore);
	await probe.route('**/*', async route => {
		const request = route.request();
		if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) { await route.fallback(); return; }
		record?.({ code: 'interaction_request_blocked', reason: `${request.method()} ${new URL(request.url()).pathname} blocked during collection probing` });
		await route.fulfill({ status: 204, body: '' });
	});
	// Each probe starts from a fresh render of the document the route capture loaded.
	attributeSourceDocuments(probe, 'collection-probe', page.url());
	await routeSourceDocuments(probe);
	const open = () => {
		reuseSourceDocument(page, probe);
		return probe.goto(page.url(), { waitUntil: 'load', timeout: 15_000 });
	};
	const result: CapturedComponent[] = [];
	const limits = { pages: 20, members: 200, controls: 24 };
	const deadline = Date.now() + 60_000;
	try {
		for (const region of regions) {
			await open();
			// A region the fresh document does not render (e.g. a consent dialog gone once consent is stored) cannot be probed.
			if (!await probe.locator(region.selector).count()) continue;
			const evidence: CollectionEvidence = { members: [], states: [], controls: [], coverage: 'complete', limits, replay: 'unsupported' };
			const component: CapturedComponent = { selector: region.selector, kind: 'collection', initial: 'initial', states: [{ id: 'initial', html: await probe.locator(region.selector).evaluate(node => node.outerHTML) }], transitions: [], status: 'captured', collection: evidence };
			const observe = async (): Promise<string[]> => {
				const members = await probe.locator(region.selector).evaluate(root => Array.from(root.children).filter(child => {
					const style = getComputedStyle(child); return !child.hasAttribute('hidden') && style.display !== 'none' && style.visibility !== 'hidden' && child.getBoundingClientRect().height > 0;
				}).map(child => {
					const anchor = child.querySelector<HTMLAnchorElement>('a[href]');
					const url = anchor?.href;
					const text = (child.textContent ?? '').replace(/\s+/g, ' ').trim();
					const media = Array.from(child.querySelectorAll('img')).map(img => img.getAttribute('src') ?? '').join('|');
					// A destination is not a member identity: distinct cards (or layout
					// columns) can link to the same page. Include observed content so
					// deduplication cannot erase one or invent a membership change.
					return { key: JSON.stringify([url ?? null, text, media]), ...(url ? { url } : {}), text, html: child.outerHTML };
				}));
				for (const member of members) if (!evidence.members.some(item => item.key === member.key)) {
					if (evidence.members.length >= limits.members) { evidence.coverage = 'partial'; break; }
					evidence.members.push(member);
				}
				return members.map(member => member.key);
			};
			const controls = (await collectionCandidates(probe, skip)).find(candidate => candidate.selector === region.selector)?.controls ?? [];
			evidence.controls = controls.map(control => control.selector);
			if (controls.length > limits.controls) evidence.coverage = 'partial';
			const next = controls.find(control => /^(?:next(?: page)?|load more|show more|older|›|»|→)$/i.test(control.label.trim()));
			const exhaust = async (id: string, trigger?: CollectionEvidence['states'][number]['trigger']) => {
				const union: string[] = [];
				let previous = '';
				for (let index = 0; index < limits.pages; index++) {
					const keys = await observe();
					for (const key of keys) if (!union.includes(key)) union.push(key);
					const signature = JSON.stringify(keys);
					if (index === 0 && id === 'initial') evidence.states.push({ id: 'initial', members: keys });
					if (index > 0 && signature !== previous && next) evidence.states.push({ id: `${id}-page-${index}`, trigger: { selector: next.selector, action: 'click' }, members: keys });
					if (!next || signature === previous) break;
					previous = signature;
					const button = probe.locator(next.selector);
					if (!await button.isVisible() || !await button.isEnabled() || await button.getAttribute('aria-disabled') === 'true') break;
					if (index === limits.pages - 1 || Date.now() > deadline) { evidence.coverage = 'partial'; break; }
					try {
						await button.click({ timeout: 1_000 }); await probe.waitForTimeout(300);
					} catch { evidence.coverage = 'partial'; break; }
					if (new URL(probe.url()).pathname !== new URL(page.url()).pathname) { evidence.coverage = 'partial'; break; }
				}
				evidence.states.push({ id: id === 'initial' ? 'all-pages' : id, ...(trigger ? { trigger } : {}), members: union });
			};
			await exhaust('initial');
			const initialMembers = JSON.stringify(evidence.states[0].members);
			let changed = evidence.states.some(state => JSON.stringify(state.members) !== initialMembers);
			// Reuse unchanged documents: member actions must not cause per-control navigation.
			let reset = changed;
			for (const [index, control] of controls.slice(0, limits.controls).entries()) {
				if (Date.now() > deadline) { evidence.coverage = 'partial'; break; }
				if (/^(?:next(?: page)?|previous(?: page)?|prev|load more|show more|older|›|»|→|‹|«|←)$/i.test(control.label.trim())) continue;
				const values = control.tag === 'SELECT' ? control.options : control.tag === 'INPUT' ? [evidence.members[0]?.text.split(/\s+/)[0] ?? '', '__capture_no_matching_record__', ''] : [undefined];
				for (const [variant, value] of values.entries()) {
					let failed = false;
					for (let attempt = 0; attempt < 2; attempt++) {
						if (Date.now() > deadline) { evidence.coverage = 'partial'; break; }
						if (reset || attempt > 0) await open();
						reset = false;
						const target = probe.locator(control.selector);
						const action = control.tag === 'INPUT' ? 'fill' : control.tag === 'SELECT' ? 'select' : 'click';
						try {
							if (!await target.isVisible()) {
								const opener = probe.locator(region.owner).getByRole('button', { name: /^filters?$/i }).first();
								if (await opener.isVisible()) await opener.click({ timeout: 1_000 });
							}
							if (action === 'fill') await target.fill(value!, { timeout: 1_000 });
							else if (action === 'select') await target.selectOption(value!, { timeout: 1_000 });
							else await target.click({ timeout: 1_000 });
							await probe.waitForTimeout(300);
							if (new URL(probe.url()).pathname !== new URL(page.url()).pathname) { evidence.coverage = 'partial'; reset = true; break; }
							const stateStart = evidence.states.length;
							await exhaust(`control-${index}-${variant}`, { selector: control.selector, action, ...(value !== undefined ? { value } : {}) });
							reset = JSON.stringify(await observe()) !== initialMembers;
							changed ||= evidence.states.slice(stateStart).some(state => JSON.stringify(state.members) !== initialMembers);
							break;
						} catch {
							// An action may have mutated the document before throwing. Retry
							// once from the route, never from that uncertain state.
							reset = true;
							if (new URL(probe.url()).pathname !== new URL(page.url()).pathname) evidence.coverage = 'partial';
							if (attempt === 1) failed = true;
						}
					}
					if (failed) {
						(evidence.failedControls ??= []).push(control.selector);
						// A partly observed select/search is not safe to replay either.
						evidence.states = evidence.states.filter(state => state.trigger?.selector !== control.selector);
						break;
					}
				}
			}
			if (!changed) continue;
			result.push(component);
			component.status = evidence.coverage === 'complete' ? 'captured' : 'partial';
			component.reason = evidence.coverage === 'complete' ? 'Collection membership captured; collection control replay unsupported' : 'Collection exploration bounded or failed; member universe partial; collection control replay unsupported';
		}
	} finally { await probe.close(); }
	return result;
}
