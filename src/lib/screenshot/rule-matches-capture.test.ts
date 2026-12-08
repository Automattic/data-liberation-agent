import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from '../../index.js';
import { RULE_MATCH_SCHEMA } from '../diagnostics/schemas.js';
import { NODE_ID_ATTRIBUTE, type BoxTree } from './box-tree.js';

// blocks-engine#8103 Stage A: the rule match table equals element.matches() on
// the captured DOM, for every rule and viewport. The page's runtime adds a class
// after load, so the table must be read after scripts ran.
const source = `<!doctype html><html><head><meta charset="utf-8"><title>Rule matches</title>
<style>
main > section .card { padding: 4px }
ul li:nth-child(2n+1) { color: red }
h2 + p, h2 ~ ul { margin: 0 }
.card:hover { outline: 1px solid }
.card:hover .title { color: blue }
.title::before { content: "> " }
.js-ready main p { line-height: 1.5 }
@media (max-width: 600px) { .card .title { font-size: 12px } li:last-child { display: none } }
@supports (display: grid) { @media (min-width: 1000px) { section { display: grid } } }
.card { & .title { font-weight: bold } &:hover { color: green } }
@scope (.card) { .title { letter-spacing: 1px } }
@keyframes spin { to { transform: rotate(1turn) } }
</style>
<style>a:focus, input:checked, input::placeholder { color: purple }</style>
</head><body><main><h2>Heading</h2><p>Intro</p><ul><li>One</li><li>Two</li><li>Three</li></ul>
<section><div class="card"><h3 class="title">A</h3><a href="#x">Link</a></div><div class="card"><h3 class="title">B</h3><input placeholder="Type"></div></section></main>
<script>document.body.classList.add('js-ready')</script></body></html>`;

// One capture (~13 seconds) plus one Chromium pass replaying matches() per viewport.
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('records each author rule\'s matched elements per viewport, equal to element.matches() on the captured DOM', async () => {
	const parent = join(process.cwd(), '.tmp-test'); mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'rule-matches-'));
	const server = createServer((request, response) => {
		if (request.url === '/robots.txt' || request.url?.includes('sitemap')) { response.statusCode = 404; response.end(); return; }
		response.setHeader('Content-Type', 'text/html'); response.end(source);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	const browser = await chromium.launch({ headless: true });
	try {
		await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'rule-fixture', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		const tree = JSON.parse(readFileSync(join(root, 'box-tree/homepage.json'), 'utf8')) as BoxTree;
		const table = tree.rule_matches!;
		expect(table.schema).toBe(RULE_MATCH_SCHEMA);
		expect(Object.keys(table.viewports).sort()).toEqual(Object.keys(tree.viewports).sort());
		expect(Object.keys(tree.viewports).length).toBeGreaterThan(1);
		expect(table.sheets.map(sheet => sheet.inline)).toEqual([0, 1]);
		const selectors = table.rules.flatMap(rule => rule.selectors.map(selector => ({ rule, selector })));
		const find = (text: string) => selectors.find(entry => entry.selector.text === text)!;
		expect(find('.card:hover').selector).toMatchObject({ matched_as: '.card', state: ['hover'] });
		expect(find('.title::before').selector).toMatchObject({ matched_as: '.title', pseudo_element: 'before' });
		expect(find('h2 ~ ul').rule.selectors).toHaveLength(2);
		expect(find('section').rule.conditions).toEqual(['@supports (display: grid)', '@media (min-width: 1000px)']);
		expect(find('.title').rule.conditions).toEqual(['@scope']);
		expect(find('.title').selector.unmatched_reason).toBe('scoped-rule');
		expect(selectors.some(entry => entry.selector.matched_as === ':is(.card) .title')).toBe(true);
		// No rule from the keyframes block is listed as a style rule.
		expect(table.rules.some(rule => rule.selector === 'to')).toBe(false);

		const html = readFileSync(join(root, tree.source_path), 'utf8');
		const page = await browser.newPage({ javaScriptEnabled: false });
		let checked = 0;
		for (const [viewport, size] of Object.entries(tree.viewports)) {
			await page.setViewportSize(size);
			await page.setContent(html);
			const expected = await page.evaluate(({ queries, attribute }) => queries.map(query => {
				if (query === null) return [];
				return Array.from(document.querySelectorAll(`[${attribute}]`)).filter(element => element.matches(query)).map(element => element.getAttribute(attribute)!);
			}), { queries: selectors.map(({ selector }) => selector.unmatched_reason ? null : selector.matched_as ?? selector.text), attribute: NODE_ID_ATTRIBUTE });
			const recorded = table.rules.flatMap((_rule, index) => table.viewports[viewport][index]!);
			expect(recorded.map(ids => [...ids].sort())).toEqual(expected.map(ids => ids.filter(id => Object.hasOwn(tree.nodes, id)).sort()));
			checked += recorded.length;
		}
		expect(checked).toBeGreaterThan(0);
		// The runtime class, combinators, nth-child and siblings all matched something.
		const at = (text: string) => table.viewports.desktop[table.rules.indexOf(find(text).rule)]![find(text).rule.selectors.indexOf(find(text).selector)];
		expect(at('.js-ready main p')).toHaveLength(1);
		expect(at('ul li:nth-child(2n+1)')).toHaveLength(2);
		expect(at('h2 + p')).toHaveLength(1);
		expect(at('main > section .card')).toHaveLength(2);
		expect(at('.card:hover')).toHaveLength(2);

		const exported = JSON.parse(readFileSync(join(root, 'website/box-tree/index.json'), 'utf8')) as { viewports: Record<string, unknown>; nodes: Record<string, unknown>; rule_matches?: typeof table };
		expect(exported.rule_matches?.schema).toBe(RULE_MATCH_SCHEMA);
		expect(Object.keys(exported.rule_matches!.viewports).sort()).toEqual(Object.keys(exported.viewports).sort());
		for (const matches of Object.values(exported.rule_matches!.viewports))
			for (const ids of matches.flatMap(rule => rule ?? []).flat()) expect(Object.hasOwn(exported.nodes, ids)).toBe(true);
	} finally {
		await browser.close();
		await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true });
	}
}, 180_000);
