import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';

export interface UnwrappedPreviewHarness {
	/** Harness elements removed: the switch toolbar and device chrome it toggles. */
	removed: number;
	/** Frame elements replaced by their children. */
	unwrapped: number;
}

/**
 * Some prototypes show the real site inside a device-preview harness: a
 * toolbar outside the site with a small Desktop/Mobile switch whose clicks
 * restyle one frame element around the site (a phone width, a bezel, a
 * fake status bar). The toolbar and the frame are not site content.
 *
 * Detection is by observed behaviour, never by names:
 * - one `main` with a header before it and a footer after it; their lowest
 *   common ancestor is the site root, and it is not `<body>`;
 * - a group of two or three sibling buttons outside the site root and its
 *   frame, outside any landmark, form or dialog;
 * - clicking one of them changes the class or style of an element between
 *   `<body>` and the site root (the frame), and another click restores it;
 * - at rest, the frame shows the site at full page width and does not clip
 *   or scroll it.
 *
 * Every probe click is rolled back: DOM mutations are undone in reverse, the
 * resting button is clicked last so script state matches the restored DOM,
 * and transitions the probe started are finished. When the harness is proven,
 * the toolbar block and frame children the switch only showed in the other
 * mode are removed, and the frame is replaced by its children, so the site
 * lays out and scrolls as a normal page. Best-effort: never fails a capture.
 */
export async function unwrapPreviewHarness(page: Page): Promise<UnwrappedPreviewHarness | undefined> {
	return page.evaluate(() => {
		const body = document.body;
		if (!body) return undefined;
		const visible = (element: Element) => {
			const style = getComputedStyle(element);
			return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
		};
		const follows = (a: Node, b: Node) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

		const mains = document.querySelectorAll('main,[role="main"]');
		if (mains.length !== 1) return undefined;
		const main = mains[0]!;
		const outsideMain = (element: Element) => !main.contains(element) && !element.contains(main);
		const header = Array.from(document.querySelectorAll('header,[role="banner"]')).filter(element => outsideMain(element) && follows(element, main)).at(-1);
		const footer = Array.from(document.querySelectorAll('footer,[role="contentinfo"]')).find(element => outsideMain(element) && follows(main, element));
		if (!header || !footer) return undefined;
		let site = main.parentElement;
		while (site && !(site.contains(header) && site.contains(footer))) site = site.parentElement;
		if (!site || site === body || !body.contains(site)) return undefined;
		// Elements between <body> and the site root, innermost first.
		const path: HTMLElement[] = [];
		for (let element = site.parentElement; element && element !== body; element = element.parentElement) path.push(element);
		if (path.length === 0) return undefined;
		const holder = path.at(-1)!;

		const blockOf = (element: Element) => {
			let block: Element = element;
			while (block.parentElement && block.parentElement !== body) block = block.parentElement;
			return block;
		};
		const groups = new Map<Element, HTMLElement[]>();
		for (const button of Array.from(body.querySelectorAll<HTMLElement>('button,[role="button"]'))) {
			if (holder.contains(button) || button.matches('a[href],[type="submit"]') || !visible(button)) continue;
			if (button.closest('header,footer,main,nav,form,dialog,[role="banner"],[role="contentinfo"],[role="navigation"],[role="dialog"],[aria-modal="true"]')) continue;
			const parent = button.parentElement;
			if (!parent) continue;
			groups.set(parent, [...(groups.get(parent) ?? []), button]);
		}
		const switches = Array.from(groups.values()).filter(group => group.length >= 2 && group.length <= 3);
		if (switches.length === 0 || switches.length > 4) return undefined;

		const state = (element: Element) => `${element.getAttribute('class')}\n${element.getAttribute('style')}`;
		const resting = path.map(state);
		const siblings = path.flatMap((element, index) => Array.from(element.children).filter(child => child !== (index === 0 ? site : path[index - 1])));
		const hiddenAtRest = siblings.filter(child => !visible(child));
		const animations = new Set(document.getAnimations());
		const records: MutationRecord[] = [];
		const observer = new MutationObserver(list => records.push(...list));
		observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true, characterDataOldValue: true });
		const url = location.href;
		let proven: { group: HTMLElement[]; frames: HTMLElement[]; shown: Element[] } | undefined;
		try {
			for (const group of switches) {
				const frames = new Set<HTMLElement>();
				const shown = new Set<Element>();
				let rest: HTMLElement | undefined;
				for (const button of group) {
					button.click();
					if (location.href !== url) return undefined;
					const changed = path.filter((element, index) => state(element) !== resting[index]);
					if (changed.length === 0) { rest = button; continue; }
					changed.forEach(element => frames.add(element));
					hiddenAtRest.filter(visible).forEach(child => shown.add(child));
				}
				if (rest && frames.size > 0) {
					rest.click();
					if (path.every((element, index) => state(element) === resting[index])) {
						proven = { group, frames: Array.from(frames), shown: Array.from(shown) };
						break;
					}
				}
				// Leave the group as found before probing the next one.
				rest?.click();
			}
		} finally {
			records.push(...observer.takeRecords());
			observer.disconnect();
			for (const record of records.reverse()) {
				if (record.type === 'attributes') {
					const name = record.attributeName!;
					if (record.oldValue === null) (record.target as Element).removeAttribute(name);
					else (record.target as Element).setAttribute(name, record.oldValue);
				} else if (record.type === 'characterData') {
					(record.target as CharacterData).data = record.oldValue ?? '';
				} else {
					for (const node of Array.from(record.addedNodes)) if (node.parentNode === record.target) record.target.removeChild(node);
					const next = record.nextSibling && record.nextSibling.parentNode === record.target ? record.nextSibling : null;
					for (const node of Array.from(record.removedNodes)) record.target.insertBefore(node, next);
				}
			}
			for (const animation of document.getAnimations()) if (!animations.has(animation)) animation.finish();
		}
		if (!proven) return undefined;

		// At rest the frame must already show the site as a page: full width, no clipping.
		const width = body.getBoundingClientRect().width;
		const pageLike = (element: HTMLElement) => {
			const overflow = getComputedStyle(element).overflowY;
			return Math.abs(element.getBoundingClientRect().width - width) <= 1
				&& (overflow === 'visible' || element.scrollHeight <= element.clientHeight + 1);
		};
		if (![...proven.frames, site as HTMLElement].every(pageLike)) return undefined;
		const toolbar = blockOf(proven.group[0]!);
		if (toolbar === holder || toolbar.querySelector('main,header,footer,dialog,[role="dialog"],[aria-modal="true"]')) return undefined;

		toolbar.remove();
		proven.shown.forEach(element => element.remove());
		for (const frame of proven.frames) frame.replaceWith(...Array.from(frame.childNodes));
		return { removed: 1 + proven.shown.length, unwrapped: proven.frames.length };
	}).catch(orElse(undefined));
}
