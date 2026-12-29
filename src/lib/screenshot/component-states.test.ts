import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { popupComponents, routeComponents } from './component-states.js';
import type { CapturedDialogInteraction, InteractionStatesReport } from './interaction-capture.js';
import { wireCapturedComponents } from '../static-components.js';
import { projectInitialDocument } from './initial-document.js';
import { WIDTH_CLASSES_ATTRIBUTE } from './viewport-class-states.js';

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
