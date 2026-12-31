import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { exploreComponents, popupComponents, routeComponents, snapshotComponents } from './component-states.js';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { mergeInteractionReports } from './interaction-report-merge.js';
import { it as browserIt } from '../../../test/browser.js';
import type { CapturedDialogInteraction, InteractionStatesReport } from './interaction-capture.js';
import { wireCapturedComponents } from '../static-components.js';
import { projectInitialDocument } from './initial-document.js';
import { WIDTH_CLASSES_ATTRIBUTE } from './viewport-class-states.js';

browserIt('captures and replays clipped disclosure copies independently at desktop and phone widths', async ({ newPage }) => {
	const page = await newPage();
	await ensurePageHelpers(page);
	const profiles = [{ id: 'desktop', width: 1200, height: 800 }, { id: 'mobile', width: 390, height: 800 }];
	const report = (viewport: InteractionStatesReport['viewport'], components: InteractionStatesReport['components']): InteractionStatesReport => ({
		schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: 'https://example.com', capturedAt: '', viewport, components, states: [],
	});
	const closed = `<html><head><style>
		.content { max-height:120px; overflow:hidden }
		.content.expanded { max-height:none; overflow:visible }
		.content p { height:240px; margin:0 }
		@media(max-width:600px) { .content { max-height:80px } }
	</style></head><body><main>${['A', 'B'].map(name => `<article>
		<div class="content" id="excerpt"><div><p><strong>Sample ${name}</strong></p></div></div>
		<footer><button aria-expanded="false" aria-controls="excerpt"><span>Show more</span></button></footer>
	</article>`).join('')}</main></body></html>`;
	const sourceScript = `<script>for(const button of document.querySelectorAll('button'))button.onclick=()=>{
		const panel=button.closest('article').querySelector('.content');
		const open=panel.classList.toggle('expanded');
		if (open) panel.style.color='rgb(1, 2, 3)'; else panel.removeAttribute('style');
		button.classList.toggle(innerWidth < 600 ? 'phone-open' : 'wide-open',open);
		button.setAttribute('aria-expanded',String(open));
		button.firstElementChild.textContent=open?'Show less':'Show more';
	}</script>`;
	const reports = [];
	for (const profile of profiles) {
		await page.setViewportSize(profile);
		await page.setContent(closed.replace('</body>', sourceScript + '</body>'));
		const components = await exploreComponents(page, await snapshotComponents(page), undefined, [profile]);
		expect(components).toHaveLength(2);
		for (const [index, component] of components.entries()) {
			expect(component).toMatchObject({ kind: 'disclosure', status: 'captured', clipped: true, viewport: profile });
			expect(component.states.map(state => state.id)).toEqual(['closed', 'open']);
			expect(component.transitions.map(edge => [edge.from, edge.to])).toEqual([['closed', 'open'], ['open', 'closed']]);
			for (const state of component.states) expect(state.html).toContain(`Sample ${index === 0 ? 'A' : 'B'}`);
		}
		expect(await page.locator('button').allTextContents()).toEqual(['Show more', 'Show more']);
		reports.push(report(profile, components));
	}
	const components = mergeInteractionReports(reports[0], reports[1]!).components;
	expect(components).toHaveLength(4);
	// Test both a shared tree and independently shipped profile documents.
	const split = closed.replace(/<main>[\s\S]+<\/main>/, body => profiles.map(({ id }) =>
		`<div class="data-blocks-engine-capture-${id}-document" data-blocks-engine-capture-document-scope>${body}</div>`).join(''))
		.replace('</style>', `.data-blocks-engine-capture-mobile-document { display:none }
		@media(max-width:600px) { .data-blocks-engine-capture-mobile-document { display:contents } .data-blocks-engine-capture-desktop-document { display:none } }</style>`);
	// One reconciled tree holding a copy per device, so captured positions name other elements.
	const spliced = split.replace(/<div class="data-blocks-engine-capture-(\w+)-document" data-blocks-engine-capture-document-scope>/g, '<div class="data-blocks-engine-capture-$1-document">')
		.replace('<main>', '<main data-copy>').replace(/(<div class="data-blocks-engine-capture-desktop-document">)([\s\S]*?<\/main><\/div>)([\s\S]*?<\/main><\/div>)/, (_all, open, desktop, mobile) =>
			`<div data-blocks-engine-capture-document-scope class="shared">${mobile.replaceAll('"excerpt"', '"excerpt--data-blocks-engine-capture-mobile"')}${open}${desktop}</div>`);
	expect(spliced).toContain('excerpt--data-blocks-engine-capture-mobile');
	for (const html of [closed, split, spliced]) {
		const output = wireCapturedComponents(html, components);
		for (const profile of profiles) {
			await page.setViewportSize(profile);
			await page.setContent(output);
			const panels = page.locator('.content:visible');
			const buttons = page.locator('button:visible');
			const heights = () => panels.evaluateAll(nodes => nodes.map(node => node.clientHeight));
			const restingHeight = profile.id === 'mobile' ? 80 : 120;
			const restingMarkup = await panels.evaluateAll(nodes => nodes.map(node => node.outerHTML));
			expect(await heights()).toEqual([restingHeight, restingHeight]);
			await buttons.nth(1).locator('span').click();
			expect(await heights()).toEqual([restingHeight, 240]);
			expect(await panels.nth(1).getAttribute('style')).toContain('rgb(1, 2, 3)');
			expect(await buttons.nth(1).getAttribute('aria-expanded')).toBe('true');
			expect(await buttons.nth(1).getAttribute('class')).toBe(profile.id === 'mobile' ? 'phone-open' : 'wide-open');
			await buttons.nth(0).click();
			await buttons.nth(1).click();
			expect(await heights()).toEqual([240, restingHeight]);
			expect(await buttons.allTextContents()).toEqual(['Show less', 'Show more']);
			await buttons.nth(0).click();
			expect(await panels.evaluateAll(nodes => nodes.map(node => node.outerHTML))).toEqual(restingMarkup);
		}
	}
}, 20_000);

browserIt('keeps hidden disclosures on the existing reveal path and rejects a clipped no-op', async ({ newPage }) => {
	const page = await newPage();
	await ensurePageHelpers(page);
	const source = `<style>.clipped { max-height:20px; overflow:hidden } .clipped p { height:80px; margin:0 }</style>
		<section><button aria-controls="hidden-panel" aria-expanded="false">Notes</button><div id="hidden-panel" hidden>Notes text</div></section>
		<section><div id="excerpt" class="clipped"><p>Excerpt text</p></div><button aria-controls="excerpt" aria-expanded="false">Excerpt</button></section>
		<script>document.querySelector('button').onclick=event=>{
			const button=event.currentTarget, panel=button.nextElementSibling;
			panel.hidden=!panel.hidden;
			button.setAttribute('aria-expanded',String(!panel.hidden));
		};</script>`;
	await page.setContent(source);
	const components = await exploreComponents(page, await snapshotComponents(page));
	expect(components[0]).toMatchObject({ status: 'captured', states: [{ id: 'closed' }, { id: 'open' }] });
	expect(components[0]?.clipped).toBeUndefined();
	expect(components[1]).toMatchObject({ status: 'partial', states: [{ id: 'closed' }], transitions: [] });
	await page.setContent(wireCapturedComponents(source.replace(/<script>[\s\S]*<\/script>/, ''), components));
	const notes = page.locator('#hidden-panel');
	expect(await notes.isVisible()).toBe(false);
	await page.getByRole('button', { name: 'Notes' }).click();
	expect(await notes.isVisible()).toBe(true);
	await page.getByRole('button', { name: 'Notes' }).click();
	expect(await notes.isVisible()).toBe(false);
});

// One browser pass, about one second: the same swept node is filter-hidden
// in the second tab, although it was visible at the sweep's capture width.
it('preserves filter-hidden cells while applying width aliases to matching tab states', async () => {
	const alias = 'data-blocks-engine-capture-width-class-0123456789ab';
	const marker = JSON.stringify([['is-hidden', alias, false]]).replace(/"/g, '&quot;');
	const panel = (id: string, hidden = false) => `<div role="tabpanel" id="${id}"><div class="cell">Cover 1</div><div class="cell${hidden ? ' is-hidden' : ''}" ${WIDTH_CLASSES_ATTRIBUTE}="${marker}">Cover 2</div></div>`;
	const page = `<html><head><style>.is-hidden{display:none}@media(max-width:600px){.${alias}{display:none}}</style></head><body><div id="tabs" role="tablist"><button role="tab" aria-selected="true">All</button><button role="tab" aria-selected="false">Romance</button></div>${panel('grid')}</body></html>`;
	const html = wireCapturedComponents(page, [{
		selector: '#tabs', kind: 'tabs', initial: 'tab-0', panel: '#grid', status: 'captured', transitions: [],
		states: [{ id: 'tab-0', html: panel('grid') }, { id: 'tab-1', html: panel('grid-tab-1', true) }],
	}]);
	const $ = cheerio.load(html);
	expect($('[role="tabpanel"]')).toHaveLength(2);
	expect($(`#grid .cell.${alias}`)).toHaveLength(1);
	expect($(`#grid-tab-1 .cell.${alias}`)).toHaveLength(0);
	expect($('.is-hidden')).toHaveLength(1);
	expect(html).not.toContain(WIDTH_CLASSES_ATTRIBUTE);
	const browser = await chromium.launch({ headless: true });
	try {
		const rendered = await browser.newPage();
		await rendered.setContent(html);
		for (const width of [1440, 390]) {
			await rendered.setViewportSize({ width, height: 900 });
			for (const [index, id] of ['grid', 'grid-tab-1'].entries()) {
				await rendered.getByRole('tab').nth(index).click();
				expect(await rendered.locator(`#${id} .cell:visible`).allTextContents()).toEqual(
					index === 0 && width === 1440 ? ['Cover 1', 'Cover 2'] : ['Cover 1'],
				);
			}
		}
	} finally { await browser.close(); }
});

it('records an unclassified surface as unsupported and never materializes it', () => {
	const state: CapturedDialogInteraction = {
		status: 'unsupported', trigger: { selector: '#open', tag: 'button', ariaHaspopup: '', dataBindings: {} },
		dialog: { selector: '#unknown', tag: 'div', ariaModal: false, html: '<div id="unknown">Unknown content</div>', htmlBytes: 45, htmlTruncated: false },
	};
	const nodes = popupComponents([state]);
	expect(nodes).toMatchObject([{ kind: 'unsupported', status: 'unsupported', initial: 'closed' }]);
	const initial = '<html><body><button id="open">Open</button></body></html>';
	expect(wireCapturedComponents(initial, nodes)).toBe(initial);
});

it.each([['#open'], ['body > div:nth-of-type(1) > button:nth-of-type(1)']])('reports a menu %s whose trigger opened nothing, or was not activated, as partial', selector => {
	const menu = { selector, kind: 'menu' as const, initial: 'closed', states: [{ id: 'closed', html: '' }], transitions: [], status: 'captured' as const };
	const other = { ...menu, selector: 'body > div:nth-of-type(2) > button:nth-of-type(1)' };
	const state: CapturedDialogInteraction = { status: 'no-dialog', trigger: { selector: 'body > div:nth-of-type(1) > button', id: 'open', tag: 'button', ariaHaspopup: 'menu', dataBindings: {} } };
	expect(popupComponents([state], [menu, other])).toEqual([{ ...menu, status: 'partial', reason: 'the trigger was activated but opened no panel' }, { ...other, status: 'partial', reason: 'the trigger was not activated' }]);
});

it('projects repeated popup evidence into one node without replacing its initial state', () => {
	const initial = { selector: '#open', kind: 'listbox' as const, initial: 'open', states: [{ id: 'open', html: '<div>Initial choice</div>' }], transitions: [], status: 'captured' as const };
	const evidence: CapturedDialogInteraction = { status: 'captured', trigger: { selector: '#open', tag: 'button', ariaHaspopup: '', dataBindings: {} }, dialog: { selector: '#options', tag: 'div', role: 'listbox', ariaModal: false, html: '<div>Explored choice</div>', htmlBytes: 26, htmlTruncated: false } };
	const report: InteractionStatesReport = { schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: 'https://example.com', viewport: { width: 1440, height: 900 }, capturedAt: '', states: [evidence, evidence], components: [initial] };
	const nodes = routeComponents(report);
	expect(nodes).toHaveLength(1);
	expect(nodes[0].initial).toBe('open');
	expect(nodes[0].states[0].html).toContain('Initial choice');
	expect(nodes[0].transitions).toHaveLength(1);
});

it('keeps initial content, selection and disclosure attributes when projecting learned geometry', () => {
	const initial = '<html><head></head><body><details open data-blocks-engine-capture-initial-node="0"><p>Initial answer</p></details></body></html>';
	const later = '<html><head></head><body><details data-blocks-engine-capture-initial-node="0" data-blocks-engine-capture-learned-geometry="width" style="width:80vw;height:0;display:none"><p>Explored answer</p></details></body></html>';
	const projected = projectInitialDocument(initial, later);
	expect(projected).toContain('<details open="" style="width:80vw">');
	expect(projected).toContain('Initial answer');
	expect(projected).not.toContain('Explored answer');
	expect(projected).not.toContain('initial-node');
});

it('carries learned geometry onto a remounted subtree only in the same place and role', () => {
	const mark = 'data-blocks-engine-capture-initial-node', segment = 'data-blocks-engine-capture-fluid-segment';
	const page = (children: string) => `<html><head></head><body ${mark}="0"><div ${mark}="1">${children}</div></body></html>`;
	const initial = page(`<div id="title" ${mark}="2" style="width:400px;color:red"><p ${mark}="3" style="width:300px">Title</p></div>`);
	const learned = (id: string, text: string) => page(`<div id="${id}" ${segment}="a" data-blocks-engine-capture-learned-geometry="width" style="color:blue"><p ${segment}="b" data-blocks-engine-capture-learned-geometry="width">${text}</p></div>`);
	const projected = projectInitialDocument(initial, learned('title', 'Title'));
	expect(projected).toContain(`<div id="title" style="color:red" ${segment}="a"><p style="" ${segment}="b">Title</p></div>`);
	for (const other of [learned('other', 'Title'), learned('title', 'Other')]) {
		const kept = projectInitialDocument(initial, other);
		expect(kept).not.toContain(segment);
		expect(kept).toContain('width:300px');
	}
});

// Author display rules (a utility `grid` class) outrank the UA `[hidden]` rule,
// so materialized lazy panels must stay hidden until their tab is selected.
it('keeps materialized tab panels hidden when their class sets display', async () => {
	const panel = (id: string, text: string) => `<div role="tabpanel" id="${id}" class="grid"><p>${text}</p></div>`;
	const page = `<html><head><style>.grid{display:grid}</style></head><body><div id="tabs" role="tablist"><button role="tab" aria-selected="true" aria-controls="first">One</button><button role="tab" aria-selected="false" aria-controls="second">Two</button></div>${panel('first', 'First panel')}</body></html>`;
	const html = wireCapturedComponents(page, [{
		selector: '#tabs', kind: 'tabs', initial: 'tab-0', status: 'captured', transitions: [],
		states: [{ id: 'tab-0', html: panel('first', 'First panel') }, { id: 'tab-1', html: panel('second', 'Second panel') }],
	}]);
	const browser = await chromium.launch({ headless: true });
	try {
		const rendered = await browser.newPage();
		await rendered.setContent(html);
		expect(await rendered.locator('[role="tabpanel"]:visible').allTextContents()).toEqual(['First panel']);
		await rendered.getByRole('tab').nth(1).click();
		expect(await rendered.locator('[role="tabpanel"]:visible').allTextContents()).toEqual(['Second panel']);
		await rendered.getByRole('tab').nth(0).click();
		expect(await rendered.locator('[role="tabpanel"]:visible').allTextContents()).toEqual(['First panel']);
	} finally { await browser.close(); }
});
