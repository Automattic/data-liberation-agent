import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect, it } from 'vitest';
import { captureWebsite } from '../index.js';
import { resolveInteractionComponents } from './captured-interactions.js';
import type { ExportedState } from './export-state-box-trees.js';
import type { CompactExportBoxTree } from './export-box-trees.js';

const ID = 'data-blocks-engine-node-id';
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// One two-route public browser capture (~45s).
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('ships an opened dialog with box-tree evidence bound to its exported markup', async () => {
	mkdirSync('.tmp-test', { recursive: true });
	const root = mkdtempSync(join(process.cwd(), '.tmp-test/state-box-trees-'));
	const dialog = (id: string, text: string) => `<button type="button" aria-haspopup="dialog" aria-controls="${id}" data-open="${id}">Open ${id}</button>
		<div id="${id}" class="panel" role="dialog" aria-modal="true" aria-label="${id}" hidden><div class="outer"><div class="inner"><p>${text}</p></div></div><button type="button" aria-label="Close" data-close>Close</button></div>`;
	const server = createServer((request, response) => {
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.writeHead(404).end(); return; }
		// A phone document of its own gives each route a phone pass that opens the dialogs again.
		const phone = /Mobile/.test(request.headers['user-agent'] ?? '');
		const name = request.url === '/about/' ? 'About' : 'Home';
		response.setHeader('Content-Type', 'text/html');
		response.setHeader('Vary', 'User-Agent');
		response.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>${name}</title><style>
			.panel {position:fixed;top:40px;left:20px;width:50vw;background:white} .panel[hidden] {display:none}
			.outer {padding:12px} .inner {display:flex}
		</style></head><body><header>${dialog('shared', 'The same panel on every page.')}</header>
		<main><h1>${name}</h1>${phone ? '<section><h2>Phone</h2><ul><li>One</li><li>Two</li></ul></section>' : '<p>Neutral dialog fixture.</p>'}${dialog('local', `Only on ${name}.`)}</main>
		<script>document.querySelectorAll('[data-open]').forEach(button => button.onclick = () => { document.getElementById(button.dataset.open).hidden = false; });
		document.querySelectorAll('[data-close]').forEach(button => button.onclick = () => { button.parentElement.hidden = true; });
		document.addEventListener('keydown', event => { if (event.key === 'Escape') document.querySelectorAll('.panel').forEach(panel => { panel.hidden = true; }); });</script></body></html>`);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-dialog', detect: () => true, discover: async () => ({ urls: [{ url }, { url: `${url}about/` }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const raw = readFileSync(join(root, 'interaction-states.json'), 'utf8');
		const report = JSON.parse(raw) as Parameters<typeof resolveInteractionComponents>[0] & { stateBoxTrees: Record<string, CompactExportBoxTree> };
		const { pages } = resolveInteractionComponents(report);
		expect(pages).toHaveLength(2);
		const trees = report.stateBoxTrees ?? {};
		const opened = pages.map(page => Object.fromEntries((page.components.flatMap(component => component.states) as ExportedState[])
			.filter(state => state.evidence?.dialog).map(state => [state.evidence!.dialog!.id, state])));

		for (const states of opened) for (const id of ['shared', 'local']) {
			const state = states[id]!;
			const html = state.evidence!.dialog!.html;
			const tree = trees[state.boxTree?.ref ?? ''];
			expect(tree, `${id} evidence`).toBeDefined();
			expect(tree!.source_hash).toBe(sha256(html));
			expect(state.evidence!.dialog!.htmlBytes).toBe(Buffer.byteLength(html));
			expect(Object.keys(tree!.viewports).sort()).toEqual(['desktop', 'mobile']);
			const $ = cheerio.load(html, null, false);
			expect($(`[${ID}]`).map((_, element) => $(element).attr(ID)).get().sort()).toEqual(Object.keys(tree!.nodes).sort());
			const node = (selector: string) => tree!.nodes[$(selector).attr(ID)!]!;
			expect(node('.outer').children).toEqual([$('.inner').attr(ID)]);
			for (const [name, { width }] of Object.entries(tree!.viewports)) {
				const outer = node('.outer').viewports[name]!;
				const inner = node('.inner').viewports[name]!;
				// Measured open, at this viewport: half its width, less the wrapper's padding.
				expect(outer.border_box.width).toBeCloseTo(width / 2, 0);
				expect(inner.border_box.width).toBeCloseTo(width / 2 - 24, 0);
				expect(inner.border_box.height).toBeGreaterThan(0);
				expect(tree!.styles[outer.used_styles]).toMatchObject({ display: 'block', 'padding-left': '12px' });
				expect(tree!.styles[inner.used_styles]).toMatchObject({ display: 'flex' });
			}
		}

		// The shared state is one entry; each page's own dialog is another.
		expect(opened[0]!.shared!.boxTree).toEqual(opened[1]!.shared!.boxTree);
		expect(Object.keys(trees)).toHaveLength(3);
		expect(raw.split(`"source_hash":"${trees[opened[0]!.shared!.boxTree!.ref]!.source_hash}"`)).toHaveLength(2);
		// No id is used by two states or by a page document.
		const stateIds = Object.values(trees).flatMap(tree => Object.keys(tree.nodes));
		expect(new Set(stateIds).size).toBe(stateIds.length);
		for (const path of ['index.html', 'about/index.html']) {
			const page = readFileSync(join(root, 'website', path), 'utf8');
			expect(page).toContain(ID);
			for (const id of stateIds) expect(page).not.toContain(id);
		}
		expect(JSON.stringify(result)).not.toContain('interaction_box_tree_unproven');
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	}
}, 120_000);
