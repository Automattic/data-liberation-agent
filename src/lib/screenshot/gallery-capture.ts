import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { Page } from 'playwright';
import * as cheerio from 'cheerio';
import type { CapturedDialogInteraction, InteractionStatesReport } from './interaction-capture.js';
import { activateTrigger } from './interaction-capture.js';
import { cancelUnhandledLinks } from './probe-guards.js';
import { srcsetReferences } from '../srcset.js';
import { settleDocument, withEvaluateTimeout } from './page-helpers.js';
import { orElse } from '../failure-class.js';

/** A finite, observed cycle. Each frame occurs once in the authoring tree. */
export interface CapturedGallery {
	selector: string;
	stage: string;
	/** Empty when a pager steps the slides instead. */
	next: string;
	previous: string;
	/** One control per frame, in frame order, when the source has no Next and Previous. */
	pager?: string[];
	viewport: { width: number; height: number };
	/** Authored rendered DOM order, when all frames are already materialized. */
	order: string[];
	initial: number;
	frames: Array<{ key: string; fullImage?: string; html: string; text: Array<{ selector: string; value: string }> }>;
	coverage: 'complete' | 'partial';
	restoration: 'verified' | 'unverified';
	/** Timing is deliberately not inferred from the captured index. */
	autoplay: 'unmeasured';
	/**
	 * The source does not render its directional controls at this viewport. The
	 * cycle was stepped through the source's own handlers; Previous is not
	 * presented here, so it is not wired as a portable action.
	 */
	controls?: 'unrendered';
	failure?: string;
}

/** Collect every image that captured interactions show: slideshow frames and opened dialogs. */
export function interactionMediaUrls(
	interactions: Partial< Pick< InteractionStatesReport, 'states' | 'initialDialogs' | 'components' > > | undefined,
	baseUrl: string,
): string[] {
	const urls = new Set< string >((interactions?.components ?? []).flatMap(component => component.slideshow?.frames.flatMap(frame => frame.media.map(media => media.asset)) ?? []));
	for ( const state of [ ...interactions?.states ?? [], ...interactions?.initialDialogs ?? [] ] ) {
		const frames = ! ( 'gallery' in state ) ? [] : [ state.gallery?.inline, state.gallery?.lightbox ].flatMap( gallery => gallery?.frames ?? [] );
		// A dialog's image is often on no page, so nothing else asks for it.
		for ( const html of [ ...frames.map( frame => frame.html ), state.dialog?.html ?? '' ] ) {
			if ( ! html ) continue;
			const $ = cheerio.load( html );
			$( 'img[src],source[src],img[srcset],source[srcset]' ).each( ( _, element ) => {
				const node = $( element );
				const references = [ node.attr( 'src' ), ...srcsetReferences( node.attr( 'srcset' ) ?? '' ) ];
				for ( const reference of references ) {
					if ( ! reference ) continue;
					try { urls.add( new URL( reference, baseUrl ).href ); } catch { /* Ignore malformed media references. */ }
				}
			} );
		}
	}
	return [ ...urls ];
}

// Frames per cycle. Wall time is bounded separately by each cycle's deadline.
const LIMIT = 64;
const QUIET = 150;
const QUIET_BOUND = 1500;
const BUDGET = 512 * 1024;
const DIRECTION = '__dataLiberationGalleryDirection';
type Direction = (element: Element) => 'next' | 'previous' | null;
const PAGER = '__dataLiberationGalleryPager';
/** A pager's controls, and the one its source marks as current. */
type Pager = (list: Element) => { controls: Element[]; current: number } | null;
const ROOT_MARKS = '__dataLiberationGalleryRootMarks';
type RootMarks = WeakMap<Element, { id: string | null; width: string | null }>;

/**
 * Install the page-side directional control classifier once, so root discovery
 * and stage description evaluate the same predicate.
 */
function installDirection(key: string): void {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: (element: Element): 'next' | 'previous' | null => {
			const button = element.matches('button,[role="button"]');
			const tokens = `${element.id} ${element.getAttribute('class') ?? ''}`.toLowerCase().split(/[^a-z]+/);
			const next = tokens.includes('next');
			const previous = tokens.includes('prev') || tokens.includes('previous');
			if (!button && next === previous) return null;
			const name = (element.getAttribute('aria-label') || element.textContent || '').trim();
			if (name) {
				const match = button && /^(next|previous) (?:image|slide|photo|photograph|picture)$/i.exec(name);
				return match ? (match[1]!.toLowerCase() as 'next' | 'previous') : null;
			}
			// An unnamed icon control carries its direction only in its own class or id
			// tokens. Form fields, navigation and real links are never gallery steps.
			if (next === previous || element.closest('form,nav,a[href]:not([href="#"])') || element.matches('input,select,textarea,option,label')) return null;
			return next ? 'next' : 'previous';
		},
	});
}

/**
 * Install the page-side pager classifier: two or more small sibling controls
 * that show nothing but a dot or a number, exactly one marked as current.
 */
function installPager(key: string): void {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: (list: Element): { controls: Element[]; current: number } | null => {
			const items = Array.from(list.children);
			if (items.length < 2 || items.length > 64 || list.closest('form') || items.some(item => item.tagName !== items[0]!.tagName)) return null;
			const controls = items.map(item => item.matches('a,button,[role="button"],[role="tab"]') ? item : item.querySelector('a,button,[role="button"],[role="tab"]') ?? item);
			const marked = (element: Element) => /(?:^|[^a-z])(?:current|active|selected)(?:[^a-z]|$)/i.test((element.getAttribute('class') ?? '').replace(/([a-z])([A-Z])/g, '$1 $2'))
				|| !['', 'false'].includes(element.getAttribute('aria-current') ?? '') || element.getAttribute('aria-selected') === 'true';
			const current: number[] = [];
			for (const [index, item] of items.entries()) {
				const control = controls[index]!;
				const href = control.getAttribute('href');
				const box = control.getBoundingClientRect();
				if (href && !/^(?:#|javascript:)/i.test(href) || !/^\d{0,2}$/.test((item.textContent ?? '').trim()) || item.querySelector('img,input,select')) return null;
				if (control === item && !item.matches('a,button,[role="button"],[role="tab"]') && getComputedStyle(item).cursor !== 'pointer') return null;
				if (box.width < 1 || box.height < 1 || box.width > 120 || box.height > 48) return null;
				if (marked(item) || marked(control)) current.push(index);
			}
			return current.length === 1 ? { controls, current: current[0]! } : null;
		},
	});
}

/**
 * Find the image a pager swaps. Only a stage that holds fewer images than the
 * pager has controls qualifies: its other slides exist only once they are shown.
 */
async function describePager(page: Page, root: string): Promise<Awaited<ReturnType<typeof describe>>> {
	return page.locator(root).first().evaluate((scope, key) => {
		const pager = (globalThis as unknown as Record<string, Pager>)[key]!;
		const path = (element: Element) => window.__dlaPage.selectorPath(element, { stop: scope, prefix: ':scope > ' });
		const list = Array.from(scope.querySelectorAll('*')).find(element => pager(element));
		if (!list) return null;
		const image = Array.from(scope.querySelectorAll('img')).filter(element => window.__dlaPage.visible(element, {}))
			.sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
		if (!image) return null;
		// The slides' own list, or else the scope's branch that holds the image.
		let stage: Element | null = image.closest('ul,ol');
		if (!stage || stage === scope || !scope.contains(stage)) {
			stage = image;
			while (stage && stage.parentElement !== scope) stage = stage.parentElement;
		}
		const controls = pager(list)!.controls;
		if (!stage || stage === image || stage.contains(list) || Array.from(stage.children).filter(child => child.matches('img') || child.querySelector('img')).length >= controls.length) return null;
		return { selector: '', stage: path(stage), next: '', previous: '', pager: controls.map(path), order: [] };
	}, PAGER).then(result => result ? { ...result, selector: root, viewport: page.viewportSize() ?? { width: 0, height: 0 } } : null);
}

/**
 * Show each slide through its own control. A control names its slide directly,
 * so a frame counts for whichever control the source marks as current while it
 * is shown; a slideshow that advances by itself is recorded the same way.
 */
async function collectPager(page: Page, descriptor: NonNullable<Awaited<ReturnType<typeof describe>>>): Promise<CapturedGallery | null> {
	const deadline = Date.now() + 45_000;
	const pager = descriptor.pager!;
	const scope = page.locator(descriptor.selector).first();
	type Frame = NonNullable<Awaited<ReturnType<typeof snapshot>>>;
	const current = () => scope.evaluate((element, { key, first }) => {
		const control = element.querySelector(first);
		for (let list = control?.parentElement; list && element.contains(list); list = list.parentElement) {
			const found = ((globalThis as unknown as Record<string, Pager>)[key]!)(list);
			if (found) return found.current;
		}
		return -1;
	}, { key: PAGER, first: pager[0]! });
	/** The frame shown, once two samples agree and its marked control did not change between them. */
	const shown = async (until: number, accept: (index: number, frame: Frame) => boolean) => {
		let previous = '';
		do {
			const before = await current();
			const frame = await snapshot(page, descriptor);
			const sample = JSON.stringify([before, frame]);
			if (frame && before >= 0 && sample === previous && await current() === before && accept(before, frame)) return { index: before, frame };
			previous = sample;
			await page.waitForTimeout(100);
		} while (Date.now() < Math.min(until, deadline));
		return null;
	};
	const first = await shown(Date.now() + 5000, () => true);
	if (!first) return null;
	const frames: Array<Frame | undefined> = pager.map(() => undefined);
	frames[first.index] = first.frame;
	const show = async (index: number, accept: (frame: Frame) => boolean) => {
		for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
			const control = scope.locator(pager[index]!);
			if (await control.isVisible()) await control.click({ timeout: 2000 });
			else await control.dispatchEvent('click');
			const result = await shown(Date.now() + 3000, (at, frame) => at === index && accept(frame));
			if (result) return result.frame;
		}
		return null;
	};
	let failure: string | undefined;
	let restored = false;
	try {
		for (let step = 1; step < pager.length && !failure; step++) {
			const index = (first.index + step) % pager.length;
			const seen = frames.flatMap(frame => frame ? [frame.key] : []);
			const frame = await show(index, candidate => !seen.includes(candidate.key));
			if (!frame) failure = `Pager control ${index + 1} did not show its own image`;
			else if (Buffer.byteLength(JSON.stringify([...frames, frame])) > BUDGET) failure = 'Pager frames exceed the evidence budget';
			else frames[index] = frame;
		}
		restored = await show(first.index, frame => frame.key === first.frame.key) !== null;
	} catch (error) {
		failure = String(error).slice(0, 500);
	}
	const kept = frames.filter((frame): frame is Frame => frame !== undefined);
	return {
		...descriptor,
		initial: kept.indexOf(first.frame),
		frames: kept.map(({ slot, geometry, ordinal, slots, ...frame }) => frame),
		coverage: failure ? 'partial' : 'complete',
		restoration: restored ? 'verified' : 'unverified',
		autoplay: 'unmeasured',
		...(failure ? { failure } : {}),
	};
}

/** Find a rendered image stage beside directional controls, without vendor classes. */
async function describe(
	page: Page,
	root: string,
): Promise<Omit<
	CapturedGallery,
	'frames' | 'initial' | 'coverage' | 'restoration' | 'autoplay' | 'failure'
> | null> {
	return page
		.locator(root)
		.first()
		.evaluate((scope, key) => {
			const direction = (globalThis as unknown as Record<string, Direction>)[key]!;
			const path = (element: Element, ancestor: Element) => window.__dlaPage.selectorPath(element, { stop: ancestor, prefix: ':scope > ' });
			const controls = Array.from(scope.querySelectorAll('*'));
			const next = controls.find((el) => direction(el) === 'next');
			const previous = controls.find((el) => direction(el) === 'previous');
			if (!next || !previous) return null;
			const stage = [scope, ...Array.from(scope.querySelectorAll('*'))].find((el) => {
				const children = Array.from(el.children);
				return (
					children.length >= 2 &&
					children.length <= 24 &&
					children.filter(child => child.matches('img') || child.querySelector('img')).length >= 2
				);
			});
			if (!stage) return null;
			return {
				selector: '',
				stage: stage === scope ? ':scope' : path(stage, scope),
				next: path(next, scope),
				previous: path(previous, scope),
				order: Array.from(stage.children)
					.map((child) => child.querySelector('[data-src]')?.getAttribute('data-src') || child.getAttribute('data-src') || child.querySelector('img')?.currentSrc || child.querySelector('img')?.src || '')
					.filter(Boolean).map(value => new URL(value, document.baseURI).href),
			};
		}, DIRECTION)
		.then((result) => (result ? { ...result, selector: root, viewport: page.viewportSize() ?? { width: 0, height: 0 } } : null));
}

async function snapshot(page: Page, gallery: Pick<CapturedGallery, 'selector' | 'stage'>) {
	return page
		.locator(gallery.selector)
		.first()
		.evaluate((scope, stageSelector) => {
			const stage = stageSelector === ':scope' ? scope : scope.querySelector(stageSelector);
			if (!stage) return null;
			const imageFor = (child: Element): HTMLImageElement | null => child.matches('img') ? child as HTMLImageElement : child.querySelector('img');
			const laidOut = Array.from(stage.children).filter(child => {
				const image = imageFor(child);
				if (!image) return false;
				const rect = image.getBoundingClientRect();
				if (!rect.width || !rect.height) return false;
				return window.__dlaPage.visible(image, { geometry: 'none', display: false, visibility: false, checkEachAncestor: true });
			});
			// A different-height successor can be outside a nested scrollport after
			// its arrow was clicked. Normalize that activation movement before hit testing.
			if (laidOut.length === 1) imageFor(laidOut[0]!)!.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
			const images = Array.from(stage.querySelectorAll('img'));
			if (images.length >= 2 && Array.from(stage.children).filter(child => imageFor(child)).length >= 2 && images.every(image => image.parentElement && (image.parentElement === stage || image.parentElement.parentElement === stage) && getComputedStyle(image.parentElement).display !== 'none')) {
				if (images.some(image => !image.complete || image.naturalWidth <= 1)) return null;
				const sources = images.map(image => image.currentSrc || image.src);
				const clone = stage.cloneNode(true) as Element;
				Array.from(clone.querySelectorAll('img')).forEach((image, index) => { image.setAttribute('src', sources[index]!); image.removeAttribute('srcset'); image.removeAttribute('sizes'); });
				for (const unsafe of clone.querySelectorAll('script,iframe,noscript')) unsafe.remove();
				return { key: sources.join('\n'), html: clone.innerHTML, text: [], ordinal: undefined, slot: 0, geometry: [], slots: sources };
			}
			const rendered = Array.from(stage.children).filter((child) => {
				const image = imageFor(child);
				if (!image) return false;
				const rect = image.getBoundingClientRect();
				const x =
					Math.max(0, rect.left) + Math.min(rect.width, innerWidth - Math.max(0, rect.left)) / 2;
				const y =
					Math.max(0, rect.top) + Math.min(rect.height, innerHeight - Math.max(0, rect.top)) / 2;
				const hit = document.elementFromPoint(x, y);
				return rect.width > 0 && rect.height > 0 && hit !== null && child.contains(hit);
			});
			if (rendered.length !== 1) return null;
			const child = rendered[0]!;
			const image = child.querySelector('img')!;
			if (!image.complete || image.naturalWidth <= 1) return null;
			const source = image.currentSrc || image.src;
			const clone = child.cloneNode(true) as Element;
			// A settled frame's resolved transform is its presentation. Neighbour
			// transition classes in the source must not move it again after serialization.
			(clone as HTMLElement).style.transform = getComputedStyle(child).transform;
			(clone as HTMLElement).style.display = getComputedStyle(child).display;
			const capturedImage = clone.querySelector('img')!;
			capturedImage.setAttribute('src', source);
			capturedImage.removeAttribute('srcset');
			capturedImage.removeAttribute('sizes');
			for (const source of clone.querySelectorAll('picture source')) source.remove();
			for (const unsafe of clone.querySelectorAll('script,iframe,noscript')) unsafe.remove();
			for (const element of [clone, ...clone.querySelectorAll('*')]) {
				for (const attr of Array.from(element.attributes))
					if (/^on|^data-lib-/i.test(attr.name)) element.removeAttribute(attr.name);
			}
			const text: Array<{ selector: string; value: string }> = [];
			for (const el of scope.querySelectorAll('*')) {
				if (
					stage.contains(el) ||
					el.children.length ||
					!el.textContent?.trim() ||
					el.matches('script,style')
				)
					continue;
				text.push({ selector: window.__dlaPage.selectorPath(el, { stop: scope, prefix: ':scope > ' }), value: el.textContent });
			}
			const fullImage = child.querySelector('[data-src]')?.getAttribute('data-src') || child.getAttribute('data-src');
			const key = fullImage ? new URL(fullImage, document.baseURI).href : source;
			const rect = child.getBoundingClientRect();
			// A crossfade changes presentation without moving the frame.
			let opacity = 1;
			for (let node: Element | null = image; node && node !== stage; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity);
			const ordinal = image.hasAttribute('data-index') ? Number(image.getAttribute('data-index')) : undefined;
			return { key, ...(fullImage ? { fullImage: new URL(fullImage, document.baseURI).href } : {}), html: clone.outerHTML, text, ordinal, slot: Array.from(stage.children).indexOf(child), geometry:[rect.x,rect.y,rect.width,rect.height,opacity*100].map(value=>Math.round(value*10)/10) };
		}, gallery.stage);
}

/** Require every edge and its inverse, including the wrap, before replaying a cycle. */
async function collect(
	page: Page,
	descriptor: Awaited<ReturnType<typeof describe>>,
): Promise<CapturedGallery | null> {
	if (!descriptor) return null;
	const deadline = Date.now() + 120_000;
	// Observe the stage from before an action, so a script-timed transition's
	// write cadence is measured from its first write.
	const watch = () => page.locator(descriptor.selector).first().locator(descriptor.stage).evaluateHandle(stage => {
		let last: number | undefined;
		let cadence = 0;
		// A silent gap while a CSS transition or animation runs is that animation,
		// which settle already awaits; it is not the script's own write cadence.
		let running = 0, animated = false;
		const start = () => { running++; animated = true; };
		const end = () => { running = Math.max(0, running - 1); };
		const starts = ['transitionrun', 'animationstart'], ends = ['transitionend', 'transitioncancel', 'animationend', 'animationcancel'];
		starts.forEach(type => stage.addEventListener(type, start));
		ends.forEach(type => stage.addEventListener(type, end));
		const observer = new MutationObserver(() => {
			const now = performance.now();
			if (last !== undefined && !animated) cadence = Math.max(cadence, now - last);
			last = now;
			animated = running > 0;
		});
		observer.observe(stage, { attributes: true, childList: true, characterData: true, subtree: true });
		const stop = () => {
			observer.disconnect();
			starts.forEach(type => stage.removeEventListener(type, start));
			ends.forEach(type => stage.removeEventListener(type, end));
		};
		return { stop, changed: () => last !== undefined, last: (since: number) => last ?? since, cadence: () => cadence };
	});
	const settle = async (mutation: Awaited<ReturnType<typeof watch>>) => {
		await page.waitForTimeout(100);
		await page
			.locator(descriptor.selector)
			.first()
			.locator(descriptor.stage)
			.evaluate(async (stage) => {
				await Promise.all(
					stage
						.getAnimations({ subtree: true })
						.filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
						.map((animation) =>
							Promise.race([
								animation.finished.catch(() => undefined),
								new Promise((resolve) => setTimeout(resolve, 2500)),
							]),
						),
				);
			});
		// Script-timed transitions write inline styles without Web Animations. Wait,
		// within a bound, until the stage has been quiet for longer than its own write
		// cadence, which a busy page can stretch well beyond the authored interval.
		await mutation.evaluate((state, { quiet, bound }) => new Promise<void>((resolve) => {
			const started = performance.now();
			const check = () => {
				const now = performance.now();
				if (now - state.last(started) < Math.max(quiet, 2 * state.cadence()) && now - started < bound) return void setTimeout(check, 20);
				resolve();
			};
			check();
		}), { quiet: QUIET, bound: QUIET_BOUND });
	};
	// Capture can arrive during an authored automatic transition or lazy decode.
	// Settle the rendered stage before assigning the cycle's initial identity.
	const initial = await watch();
	await settle(initial);
	await initial.evaluate(state => state.stop());
	await initial.dispose();
	let first = await snapshot(page, descriptor);
	for (let sample = 0; !first && sample < 30; sample++) {
		await page.waitForTimeout(100);
		first = await snapshot(page, descriptor);
	}
	if (!first) return null;
	const frames = [first];
	let current = first;
	const observe = async (accept: (frame: NonNullable<typeof first>) => boolean) => {
		let previous: Awaited<ReturnType<typeof snapshot>> = null;
		for (let sample = 0; sample < 30 && Date.now() < deadline; sample++) {
			const frame = await snapshot(page, descriptor);
			if (frame && accept(frame) && previous?.key === frame.key && JSON.stringify(previous.text) === JSON.stringify(frame.text) && JSON.stringify(previous.geometry) === JSON.stringify(frame.geometry)) return frame;
			previous = frame;
			await page.waitForTimeout(100);
		}
		return null;
	};
	let unrendered = false;
	const act = async (selector: string, before: NonNullable<typeof first>, accept: (frame: NonNullable<typeof first>) => boolean) => {
		for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
			const mutation = await watch();
			const control = page.locator(descriptor.selector).first().locator(selector);
			// Icon controls can be revealed only while the pointer is over their gallery.
			let visible = await control.isVisible();
			if (!visible) {
				await page.locator(descriptor.selector).first().hover({ timeout: 2000 });
				visible = await control.isVisible();
			}
			// A source can stop rendering its arrows at narrow widths while the same
			// stage still steps through them; the frames below are observed either way.
			if (visible) await control.click({ timeout: 2000 });
			else { unrendered = true; await control.dispatchEvent('click'); }
			await mutation.evaluate(state => new Promise<void>(resolve => {
				const started = performance.now();
				const check = () => state.changed() || performance.now() - started >= 800 ? resolve() : setTimeout(check, 20);
				check();
			}));
			await settle(mutation);
			const changed = await mutation.evaluate(state => { state.stop(); return state.changed(); });
			await mutation.dispose();
			const immediate = await snapshot(page, descriptor);
			if (immediate && accept(immediate)) {
				const stable = await observe(accept);
				if (stable) return stable;
			} else if (immediate && immediate.key === before.key && !changed) {
				// The source can intentionally ignore controls while its own transition lock is held.
				continue;
			} else if (immediate && immediate.key === before.key) {
				// The stage mutated but still presents the prior frame: its transition
				// outlasted the quiet window. Wait for it without activating again.
				return observe(accept);
			} else if (immediate) {
				// A different stable frame is a real but incorrect edge (for example, a
				// Previous control that actually advances); retries must not hide it.
				return null;
			} else {
				const stable = await observe(accept);
				if (stable) return stable;
			}
		}
		return null;
	};
	let complete = false;
	let continuityFailure = false;
	let failure: string | undefined;
	let pending: NonNullable<typeof first> | null = null;
	try {
		for (let count = 0; count < LIMIT && Date.now() < deadline; count++) {
			const before = current;
			const after = await act(descriptor.next, before, frame => frame.key !== before.key);
			if (!after || after.key === before.key) { failure = 'Next action did not produce a stable decoded successor'; break; }
			pending = after;
			current = after;
			pending = null;
			if (after.key === first.key) {
				complete = frames.length >= 2;
				break;
			}
			if (frames.some((frame) => frame.key === after!.key)) break;
			frames.push(after);
			if (Buffer.byteLength(JSON.stringify(frames)) > BUDGET) {
				frames.pop();
				break;
			}
		}
		// Once Next has closed a cycle, walk it backwards and verify each inverse edge.
		// Closing the cycle already restored the initial frame; an unrendered
		// Previous control has no presented edge to prove at this viewport.
		if (complete && !unrendered) {
			for (let index = frames.length - 1; index >= 0; index--) {
				const expected = frames[index]!;
				const before = current;
				const restored = await act(descriptor.previous, before, frame => frame.key === expected.key);
				if (!restored) {
					failure = `Previous action did not restore ${expected.key}`;
					complete = false;
					break;
				}
				current = restored;
			}
		}
		if (complete && frames.every(frame => frame.slots && frame.slots.length >= 2)) {
			const continuous = frames.every((frame, index) => {
				const next = frames[(index + 1) % frames.length]!;
				return frame.slots!.length === next.slots!.length &&
					frame.slots!.slice(1).every((source, slot) => next.slots![slot] === source);
			});
			if (!continuous) {
				complete = false;
				continuityFailure = true;
				failure = 'Adjacent src-swap frames do not preserve overlapping slot continuity';
			}
		}
	} catch (error) {
		// A native actionability failure cannot erase already observed decoded
		// frames or certify their unverified inverse. Retain evidence, not a cycle.
		failure = String(error).slice(0, 500);
		if (pending && !frames.some(frame => frame.key === pending!.key) && Buffer.byteLength(JSON.stringify([...frames, pending])) <= BUDGET) frames.push(pending);
	}
	const sourceInitial = descriptor.order.indexOf(first.key);
	let ordered =
		complete &&
		descriptor.order.length === frames.length &&
		frames.every(
			(frame, index) => frame.key === descriptor.order[(sourceInitial + index) % frames.length],
		)
			? descriptor.order.map((key) => frames.find((frame) => frame.key === key)!)
			: frames;
	// Lazily materialized stages can still expose authored item indices. Use
	// them only when the complete observed successor cycle proves their order.
	if (complete && new Set(frames.map(frame => frame.ordinal)).size === frames.length && frames.every((frame, index) => Number.isInteger(frame.ordinal) && frame.ordinal! >= 0 && frame.ordinal! < frames.length && frames[(index + 1) % frames.length]!.ordinal === (frame.ordinal! + 1) % frames.length)) {
		ordered = [...frames].sort((a, b) => a.ordinal! - b.ordinal!);
	}
	return {
		...descriptor,
		initial: ordered.findIndex((frame) => frame.key === first.key),
		frames: ordered.map(({slot, geometry, ordinal, slots, ...frame}) => frame),
		coverage: complete ? 'complete' : 'partial',
		restoration: !continuityFailure && (await snapshot(page, descriptor))?.key === first.key ? 'verified' : 'unverified',
		autoplay: 'unmeasured',
		...(unrendered ? {controls: 'unrendered' as const} : {}),
		...(failure ? {failure} : {}),
	};
}

async function visibleGallerySurfaces(page: Page): Promise<string[]> {
	return page.evaluate(() => {
		const rendered = (image: HTMLImageElement) => {
			if (!image.complete || image.naturalWidth <= 1) return false;
			if (!window.__dlaPage.visible(image, { geometry: 'none', display: false, visibility: false, checkEachAncestor: true })) return false;
			const rect = image.getBoundingClientRect();
			const x = Math.max(0, rect.left) + Math.min(rect.width, innerWidth - Math.max(0, rect.left)) / 2;
			const y = Math.max(0, rect.top) + Math.min(rect.height, innerHeight - Math.max(0, rect.top)) / 2;
			return rect.width > 0 && rect.height > 0 && document.elementFromPoint(x, y) === image;
		};
		return Array.from(document.body.children).filter(el=>el.id &&
			(el.matches('dialog,[role="dialog"],[aria-modal="true"]') ||
				el.querySelector('[aria-label="Next slide"]') && el.querySelector('[aria-label*="Close" i]')) &&
			Array.from(el.querySelectorAll('img')).some(rendered)).map(el=>'#'+window.__dlaPage.cssEscape(el.id));
	});
}

/** Gallery evidence travels through interaction-states and its existing HTML/media export. */
export async function markGalleryRoots(page: Page): Promise<string[]> {
	await ensurePageHelpers(page);
	await page.evaluate(() => {
		(globalThis as typeof globalThis & { __name?: (fn: unknown) => unknown }).__name ??= (fn) => fn;
	});
	await page.evaluate(installDirection, DIRECTION);
	await page.evaluate(installPager, PAGER);
	return page.evaluate(({ key, pagerKey, marksKey, width }) => {
		const direction = (globalThis as unknown as Record<string, Direction>)[key]!;
		const global = globalThis as unknown as Record<string, RootMarks>;
		const marks = global[marksKey] ??= new WeakMap();
		const controls = Array.from(document.querySelectorAll('body *'));
		const visible = (element: Element) => window.__dlaPage.visible(element, { display: false });
		const previous = controls.filter(element => direction(element) === 'previous');
		const next = controls.filter(element => direction(element) === 'next');
		const roots: string[] = [];
		const mark = (scope: Element) => {
			if (!marks.has(scope)) marks.set(scope, { id: scope.getAttribute('id'), width: scope.getAttribute('data-blocks-engine-capture-gallery-capture-width') });
			if (!scope.id) {
				let index = roots.length;
				while (document.getElementById(`data-blocks-engine-capture-gallery-${index}`)) index++;
				scope.id = `data-blocks-engine-capture-gallery-${index}`;
			}
			// This marker must travel with the serialized device document, before probing.
			scope.setAttribute('data-blocks-engine-capture-gallery-capture-width', String(width));
			const selector = '#' + window.__dlaPage.cssEscape(scope.id);
			if (!roots.includes(selector)) roots.push(selector);
		};
		// Like section extraction's wraps-only-this guard, do not merge
		// independent heading-bearing content branches into one component.
		const bounded = (scope: Element) => !scope.matches('body,html,main,[role="main"]') && Array.from(scope.children).filter(child => child.matches('h1,h2,h3,h4,h5,h6') || child.querySelector('h1,h2,h3,h4,h5,h6')).length <= 1;
		for (const before of previous) {
			for (let scope = before.parentElement, depth = 0; scope && depth < 8; scope = scope.parentElement, depth++) {
				if (!bounded(scope)) break;
				const after = next.find(control => scope!.contains(control));
				if (!after || scope.querySelectorAll('img').length < 2) continue;
				// Icon controls may appear only on hover, but the gallery itself must render.
				if (!(visible(before) && visible(after)) && !Array.from(scope.querySelectorAll('img')).some(visible)) break;
				mark(scope);
				break;
			}
			if (roots.length >= 2) break;
		}
		const pager = (globalThis as unknown as Record<string, Pager>)[pagerKey]!;
		for (const list of controls) {
			if (roots.length >= 2) break;
			const found = pager(list);
			if (!found || roots.some(root => list.closest(root))) continue;
			for (let scope = list.parentElement, depth = 0; scope && depth < 4 && bounded(scope); scope = scope.parentElement, depth++) {
				const images = Array.from(scope.querySelectorAll('img')).filter(image => visible(image) && image.getBoundingClientRect().width >= 100);
				if (images.length === 0) continue;
				// More images than one per control means the slides are already in the document.
				if (scope.querySelectorAll('img').length < found.controls.length && !next.some(control => scope!.contains(control))) mark(scope);
				break;
			}
		}
		return roots;
	}, { key: DIRECTION, pagerKey: PAGER, marksKey: ROOT_MARKS, width: page.viewportSize()?.width ?? 0 });
}

export async function captureGalleries(page: Page, excludedRoots: string[] = []): Promise<CapturedDialogInteraction[]> {
	const roots = (await markGalleryRoots(page)).filter(root => !excludedRoots.includes(root));
	const states: CapturedDialogInteraction[] = [];
	for (const root of roots) {
		// Activation moves nested scrollports as well as the window. Keep actual
		// source node references so restoration cannot target replacement markup.
		const viewport = page.viewportSize();
		const scroll = await page.locator(root).evaluateHandle(element => {
			const ancestors: Array<{node: Element; x: number; y: number}> = [];
			for (let node: Element | null = element; node; node = node.parentElement) ancestors.push({node,x:node.scrollLeft,y:node.scrollTop});
			return {x:scrollX,y:scrollY,ancestors};
		});
		let state: CapturedDialogInteraction | undefined;
		try {
			await page.locator(root).scrollIntoViewIfNeeded();
			let inline: CapturedGallery | null;
			try {
				const directional = await describe(page, root);
				const pager = directional ? null : await describePager(page, root);
				inline = pager ? await collectPager(page, pager) : await collect(page, directional);
			} catch (error) {
				states.push({
					status: 'click-failed',
					kind: 'gallery',
					trigger: { selector: root, tag: 'div', ariaHaspopup: '', dataBindings: {} },
					error: String(error).slice(0, 500),
				});
				continue;
			}
			if (!inline) {
				states.push({status:'no-dialog',kind:'gallery',trigger:{selector:root,tag:'div',ariaHaspopup:'',dataBindings:{}},error:'No single decoded rendered initial image within the bounded stage readiness window'});
				continue;
			}
			state = {
				status: 'no-dialog',
				kind: 'gallery',
				trigger: { selector: root, tag: 'div', ariaHaspopup: '', dataBindings: {} },
				gallery: { inline },
			};
			states.push(state);
			// Incomplete cycles remain evidence, never a guessed portable interaction.
			if (inline.coverage !== 'complete' || inline.restoration !== 'verified') continue;
			// A lightbox cycle is only provable through Next and Previous.
			if (inline.pager) continue;
			const selected = await snapshot(page, inline);
			if (!selected) continue;
			const opener = root + inline.stage.replace(':scope', '') + ` > :nth-child(${selected.slot + 1}) img`;
			let before: string[] = [];
			// The opener can sit inside a plain link to another document, and
			// activating it for a lightbox would then steer this route away during
			// baseline capture. Cancel only a link navigation the page itself leaves
			// unhandled: a lightbox that preventDefaults its own link click still
			// opens, and an unhandled album link cannot navigate the route.
			try {
				await cancelUnhandledLinks(page, () => activateTrigger(page, opener, async () => { before = await visibleGallerySurfaces(page); }));
			} catch (error) {
				state.error = String(error).slice(0, 500);
				continue;
			}
			let overlay: string | undefined;
			for (let sample = 0; !overlay && sample < 30; sample++) {
				await page.waitForTimeout(100);
				overlay = (await visibleGallerySurfaces(page)).find(selector=>!before.includes(selector));
			}
			if (!overlay) {
				state.error = 'No new visible lightbox after activating the decoded selected image';
				await page.keyboard.press('Escape');
				continue;
			}
			state.status = 'observed-incomplete';
			let lightbox: CapturedGallery | null = null;
			try {
				// The open, decoded image proves a surface, not that a preinitialized
				// stage has finished materializing. Use the existing bounded readiness
				// window before attempting the same strict directional cycle.
				let descriptor = await describe(page, overlay);
				for (let sample = 0; !descriptor && sample < 30; sample++) {
					await page.waitForTimeout(100);
					descriptor = await describe(page, overlay);
				}
				lightbox = await collect(page, descriptor);
				if (!descriptor) state.error = 'Observed decoded lightbox has no bounded stage with labelled directional controls';
				else if (!lightbox) state.error = 'Observed lightbox has no single decoded initial frame within the bounded readiness window';
			} catch (error) {
				state.error = String(error).slice(0, 500);
			}
			if (lightbox) {
				state.gallery!.lightbox = lightbox;
				if (lightbox.failure) state.error = lightbox.failure;
			}
			const html = await page.locator(overlay).evaluate((el) => {
				const clone = el.cloneNode(true) as HTMLElement;
				for (const unsafe of clone.querySelectorAll('script,iframe,noscript')) unsafe.remove();
				for (const node of [clone, ...clone.querySelectorAll('*')])
					for (const attr of Array.from(node.attributes))
						if (/^on|^data-lib-/i.test(attr.name)) node.removeAttribute(attr.name);
				return clone.outerHTML;
			});
			state.dialog = {
				selector: overlay,
				tag: 'div',
				ariaModal: true,
				presentation: 'modal',
				html: Buffer.byteLength(html) > BUDGET ? '' : html,
				htmlBytes: Buffer.byteLength(html),
				htmlTruncated: Buffer.byteLength(html) > BUDGET,
			};
			state.trigger.selector = root + inline.stage.replace(':scope', '');
			const close = page.locator(overlay).locator('[aria-label*="Close" i]').first();
			if (await close.count()) {
				await close.click({ timeout: 2000 }).catch((error) => {
					state!.error = String(error).slice(0, 500);
				});
			} else {
				// Touch viewers can expose neither directional buttons nor a close
				// icon. Escape is an existing native dialog action; closure still has
				// to be observed, and absent directional proof stays incomplete.
				await page.keyboard.press('Escape');
			}
			for (let sample = 0; sample < 30; sample++) {
				await page.waitForTimeout(100);
				state.gallery!.closed = !(await visibleGallerySurfaces(page)).includes(overlay);
				if (state.gallery!.closed) break;
			}
			if (
				lightbox?.coverage === 'complete' &&
				lightbox.restoration === 'verified' &&
				state.gallery!.closed
			) {
				const selection = inline.frames.map(frame => lightbox.frames.findIndex(full => full.key === (frame.fullImage || frame.key)));
				if (selection.every(index => index >= 0) && new Set(selection).size === lightbox.frames.length) {
					state.gallery!.selection = selection;
					state.status = 'captured';
				} else state.error = 'Observed inline images do not identify the complete decoded lightbox cycle';
			}
		} finally {
			try {
				await withEvaluateTimeout(scroll.evaluate(async pose => {
					for (const {node,x,y} of pose.ancestors) if (node.isConnected) node.scrollTo({left:x,top:y,behavior:'instant'});
					window.scrollTo({left:pose.x,top:pose.y,behavior:'instant'});
					await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
				}), 5_000);
				await settleDocument(page, 'gallery-restore', { quietMs: 0, timeoutMs: 2_000, animations: true });
				const restored = await scroll.evaluate(pose => scrollX === pose.x && scrollY === pose.y && pose.ancestors.every(({node,x,y}) => node.isConnected && node.scrollLeft === x && node.scrollTop === y));
				if (state?.gallery) {
					state.gallery.viewportRestoration = restored && JSON.stringify(page.viewportSize()) === JSON.stringify(viewport) ? 'verified' : 'unverified';
					if (state.gallery.viewportRestoration === 'unverified' && state.status === 'captured') {
						state.status = 'observed-incomplete';
						state.error = 'Source gallery viewport/scroll restoration is unverified';
					}
				}
			} catch (error) {
				if (state?.gallery) {
					state.gallery.viewportRestoration = 'unverified';
					if (state.status === 'captured') state.status = 'observed-incomplete';
					state.error = `Source gallery viewport/scroll restoration failed: ${String(error).slice(0, 400)}`;
				}
			} finally {
				try {
					// Partial evidence is retained in the report, not as conversion identity.
					if (state?.gallery?.inline.coverage !== 'complete' || state.gallery.inline.restoration !== 'verified') {
						await scroll.evaluate((pose, key) => {
							const element = pose.ancestors[0]!.node;
							const marks = (globalThis as unknown as Record<string, RootMarks>)[key];
							const original = marks?.get(element);
							if (!original) return;
							for (const [name, value] of [['id', original.id], ['data-blocks-engine-capture-gallery-capture-width', original.width]]) {
								if (value === null) element.removeAttribute(name!);
								else element.setAttribute(name!, value!);
							}
							marks.delete(element);
						}, ROOT_MARKS);
					}
				} finally { await scroll.dispose(); }
			}
		}
	}
	return states;
}
