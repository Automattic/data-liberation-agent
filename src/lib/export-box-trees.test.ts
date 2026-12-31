import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect, it, vi } from 'vitest';
// @ts-ignore TS6059: test fixture lives outside production rootDir.
import { exportFixture } from '../../test/export-fixture.js';
import { exportWebsiteCapture } from './capture-export.js';
import type { BoxTree } from './screenshot/box-tree.js';
import { scriptlessHash } from './screenshot/scriptless-hash.js';
import { compactBoxTree, graftDeviceObservations, namespaceExportBoxTreeIds, projectExportBoxTree, writeExportBoxTrees, type CompactExportBoxTree, type ExportBoxTree } from './export-box-trees.js';
import type { CapturedDialogInteraction } from './screenshot/interaction-capture.js';
import { wireCapturedDialogs } from './static-dialogs.js';
import { WebsiteInventory } from './website-inventory.js';
import type { ScrollStatesReport } from './screenshot/scroll-state-capture.js';
import { BOX_TREE_SCHEMA, RULE_MATCH_SCHEMA, SCROLL_STATES_SCHEMA } from './diagnostics/schemas.js';

const source: BoxTree = {
	schema: BOX_TREE_SCHEMA, source_path: 'html/home.html', source_hash: 'raw',
	viewports: { desktop: { width: 1440, height: 900 } },
	nodes: Object.fromEntries(['root', 'body', 'main', 'text', 'script'].map(id => [id, {
		children: id === 'root' ? ['body'] : id === 'body' ? ['main', 'script'] : id === 'main' ? ['text'] : [],
		viewports: { desktop: { border_box: { x: 0, y: 0, width: 100, height: 20 }, used_styles: { display: 'block' } } },
	} ])),
};

const expand = (tree: CompactExportBoxTree) => ({ ...tree, schema: BOX_TREE_SCHEMA, styles: undefined, nodes: Object.fromEntries(Object.entries(tree.nodes).map(([id, node]) => [id, { ...node,
	viewports: Object.fromEntries(Object.entries(node.viewports).map(([name, { pseudo, ...observation }]) => [name, { ...observation, used_styles: tree.styles[observation.used_styles],
		...(pseudo ? { pseudo: Object.fromEntries(Object.entries(pseudo).map(([side, value]) => [side, { ...value!, used_styles: tree.styles[value!.used_styles] }])) } : {}) }])) }])) });
/** Exported sidecars are v3; read one back in the captured v2 shape. */
const readSidecar = (path: string) => expand(JSON.parse(readFileSync(path, 'utf8')) as CompactExportBoxTree);

it('exports hash-bound evidence after script removal and export wrapping', () => {
	const fixture = exportFixture();
	const outputDir = fixture.build();
	fixture.file('html/home.html', '<html data-blocks-engine-node-id="root"><head></head><body data-blocks-engine-node-id="body"><main data-blocks-engine-node-id="main"><div><p data-blocks-engine-node-id="text">Hello</p></div></main><script data-blocks-engine-node-id="script">window.foo = 1</script></body></html>');
	fixture.json('box-tree/home.json', source);
	fixture.manifest({ version: 1, entries: { 'https://example.com/': { html: 'html/home.html' } } });
	const receipt = JSON.parse(readFileSync(exportWebsiteCapture({ outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] }), 'utf8'));
	const bytes = readFileSync(join(outputDir, 'website/index.html'));
	const tree = readSidecar(join(outputDir, 'website/box-tree/index.json'));
	expect(bytes.toString()).not.toContain('window.foo');
	expect(tree.source_path).toBe('website/index.html');
	expect(tree.source_hash).toBe(createHash('sha256').update(bytes).digest('hex'));
	expect(tree.scriptless_source_hash).toBe(scriptlessHash(bytes));
	expect(JSON.parse(readFileSync(join(outputDir, 'website/box-tree/index.json'), 'utf8')).schema).toBe('blocks-engine/box-tree/v3');
	expect(tree.viewports).toEqual(source.viewports);
	expect(Object.keys(tree.nodes).sort()).toEqual(['body', 'main', 'root', 'text']);
	expect(tree.nodes.main.children).toEqual(['text']);
	expect(tree.nodes.text.viewports).toEqual(source.nodes.text.viewports);
	// Sidecars are website files; listing them as reports too delivers them twice.
	expect(receipt.reports.filter((path: string) => path.startsWith('website/'))).toEqual([]);
	// Importers receive website/ and the reports, never html/: a raw sidecar bound to an
	// html/ capture document would always be rejected as stale.
	expect(receipt.reports.filter((path: string) => /(?:^|\/)box-tree\//.test(path))).toEqual([]);
	expect(receipt.exportBudget.files).toBeGreaterThanOrEqual(2);
});

const observation = (width: number) => ({ border_box: { x: 0, y: 0, width, height: 20 }, used_styles: { display: 'block' } });
const captured = (sourcePath: string, viewport: string, size: { width: number; height: number }, children: Record<string, string[]>, width: number): BoxTree => ({
	schema: BOX_TREE_SCHEMA, source_path: sourcePath, source_hash: 'raw', viewports: { [viewport]: size },
	nodes: Object.fromEntries(Object.entries(children).map(([id, kids]) => [id, { children: kids, viewports: { [viewport]: observation(width) } }])),
});

it('uses the paired device node address for a shared element', () => {
	const size = { width: 390, height: 844 };
	const base = captured('html/page.html', 'mobile', size, { n1: [] }, 100);
	const mobile = captured('html-mobile/page.html', 'mobile', size, { n1: [], n2: [] }, 60);
	const body = `<p data-blocks-engine-node-id="n1" data-blocks-engine-capture-device-box-node='{"mobile":"n2"}'>Text</p>`;
	const capturedBody = '<span data-blocks-engine-node-id="n1">Other</span><p data-blocks-engine-node-id="n2">Text</p>';
	const tree = graftDeviceObservations(base, body, 'mobile', mobile, capturedBody);
	expect(tree.nodes).toEqual({ n1: { children: [], viewports: { mobile: observation(60) } } });
});

it('merges phone observations into the one document served at every width and drops the rest', () => {
	const fixture = exportFixture();
	const root = fixture.build();
	// The phone document has a menu where the desktop one has none, so it numbers the
	// footer n5 and the desktop footer's n4 names the menu there. The desktop aside has
	// no phone counterpart even though n5 exists in both captures.
	const desktopHtml = '<html data-blocks-engine-node-id="n0"><head data-blocks-engine-node-id="n1"></head><body data-blocks-engine-node-id="n2"><main data-blocks-engine-node-id="n3"><p data-blocks-engine-node-id="n6">Hi</p></main><footer data-blocks-engine-node-id="n4"></footer><aside data-blocks-engine-node-id="n5"></aside></body></html>';
	const mobileHtml = '<html data-blocks-engine-node-id="n0"><head data-blocks-engine-node-id="n1"></head><body data-blocks-engine-node-id="n2"><main data-blocks-engine-node-id="n3"><p data-blocks-engine-node-id="n6">Hi</p></main><nav data-blocks-engine-node-id="n4"></nav><footer data-blocks-engine-node-id="n5"></footer></body></html>';
	fixture.file('html/home.html', desktopHtml);
	fixture.file('html-mobile/home.html', mobileHtml);
	fixture.file('website/index.html', desktopHtml.replace('<p ', '<div><p ').replace('</p>', '</p></div>'));
	const tree = { n0: ['n1', 'n2'], n1: [], n2: ['n3', 'n4', 'n5'], n3: ['n6'], n4: [], n5: [], n6: [] };
	const desktop = captured('html/home.html', 'desktop', { width: 1440, height: 900 }, tree, 100);
	// The desktop capture's own phone-width observation of this document wins.
	desktop.nodes.n0.viewports.mobile = observation(7);
	const mobile = captured('html-mobile/home.html', 'mobile', { width: 402, height: 681 }, tree, 40);
	// The phone document observed at desktop width is not this page's desktop evidence.
	mobile.nodes.n3.viewports.desktop = observation(999);
	mobile.nodes.n5.viewports.mobile = observation(55);
	fixture.json('box-tree/home.json', desktop);
	fixture.json('box-tree/home.mobile.json', mobile);
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const result = readSidecar(join(root, 'website/box-tree/index.json'));
	expect(result.viewports).toEqual({ desktop: { width: 1440, height: 900 }, mobile: { width: 402, height: 681 } });
	expect(Object.keys(result.nodes).sort()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'n6']);
	for (const node of Object.values(result.nodes) as BoxTree['nodes'][string][]) expect(Object.keys(node.viewports).sort()).toEqual(['desktop', 'mobile']);
	expect(result.nodes.n2.children).toEqual(['n3', 'n4']);
	expect(result.nodes.n4.viewports.mobile.border_box.width).toBe(55);
	expect(result.nodes.n3.children).toEqual(['n6']);
	expect(result.nodes.n0.viewports.mobile.border_box.width).toBe(7);
	expect(result.nodes.n3.viewports).toEqual({ desktop: observation(100), mobile: observation(40) });
});

it('keeps desktop only when the route has no phone capture', () => {
	const fixture = exportFixture();
	const root = fixture.build();
	fixture.file('website/index.html', '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"></body></html>');
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: [] }, 100));
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const result = readSidecar(join(root, 'website/box-tree/index.json'));
	expect(result.viewports).toEqual({ desktop: { width: 1440, height: 900 } });
	expect(Object.keys(result.nodes)).toEqual(['n0', 'n1']);
});

it('leaves out a sidecar over the per-file limit instead of writing a file the importer refuses', () => {
	const fixture = exportFixture();
	const root = fixture.build();
	// A long listing: one observed node per row, enough to exceed a small limit.
	const rows = Array.from({ length: 200 }, (_, i) => `r${i}`);
	fixture.file('website/index.html', `<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1">${rows.map(id => `<p data-blocks-engine-node-id="${id}">row</p>`).join('')}</body></html>`);
	fixture.file('website/about.html', '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"></body></html>');
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: rows, ...Object.fromEntries(rows.map(id => [id, []])) }, 100));
	fixture.json('box-tree/about.json', captured('html/about.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: [] }, 100));
	const pages = [{ sourcePath: 'html/home.html', path: 'index.html' }, { sourcePath: 'html/about.html', path: 'about.html' }];
	const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
	try {
		expect(writeExportBoxTrees(root, join(root, 'website'), pages, new WebsiteInventory(join(root, 'website')), new Map(), 4096)).toEqual(['website/box-tree/about.json']);
		expect(existsSync(join(root, 'website/box-tree/index.json'))).toBe(false);
		expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toMatch(/box-tree sidecar website\/box-tree\/index\.json is \d+ bytes, over the 4096-byte per-file limit; not written/);
	} finally {
		stderr.mockRestore();
	}
});

it('projects the rule match table with its tree: phone matches renamed, unkept IDs dropped, and left out before the geometry is', () => {
	const fixture = exportFixture();
	const root = fixture.build();
	const desktopHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><p data-blocks-engine-node-id="n2">A</p><p data-blocks-engine-node-id="n3">B</p></body></html>';
	const mobileHtml = '<html data-blocks-engine-node-id="m0"><body data-blocks-engine-node-id="m1"><p data-blocks-engine-node-id="m2">A</p></body></html>';
	fixture.file('html/home.html', desktopHtml);
	fixture.file('html-mobile/home.html', mobileHtml);
	// The export drops the second paragraph's identity, so its matches go too.
	fixture.file('website/index.html', desktopHtml.replace(' data-blocks-engine-node-id="n3"', ''));
	const rule = { sheet: 0, path: [0], selector: 'p', selectors: [{ text: 'p' }] };
	const desktop = { ...captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: ['n2', 'n3'], n2: [], n3: [] }, 100),
		rule_matches: { schema: RULE_MATCH_SCHEMA, sheets: [{ href: 'https://example.com/site.css' }], rules: [rule], viewports: { desktop: [[['n2', 'n3']]] } } } as BoxTree;
	const mobile = { ...captured('html-mobile/home.html', 'mobile', { width: 402, height: 681 }, { m0: ['m1'], m1: ['m2'], m2: [] }, 40),
		rule_matches: { schema: RULE_MATCH_SCHEMA, sheets: [{ href: 'https://example.com/site.css' }], rules: [rule], viewports: { mobile: [[['m2']]] } } } as BoxTree;
	fixture.json('box-tree/home.json', desktop);
	fixture.json('box-tree/home.mobile.json', mobile);
	const pages = [{ sourcePath: 'html/home.html', path: 'index.html', url: 'https://example.com/' }];
	writeExportBoxTrees(root, join(root, 'website'), pages, new WebsiteInventory(join(root, 'website')), new Map(), undefined, url => url.replace('https://example.com/', '/'));
	const result = JSON.parse(readFileSync(join(root, 'website/box-tree/index.json'), 'utf8')) as ExportBoxTree;
	expect(result.rule_matches).toEqual({ schema: RULE_MATCH_SCHEMA, sheets: [{ href: '/site.css' }], rules: [rule], viewports: { desktop: [[['n2']]], mobile: [[['n2']]] } });
	const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
	try {
		const limit = Buffer.byteLength(readFileSync(join(root, 'website/box-tree/index.json'))) - 1;
		rmSync(join(root, 'website/box-tree'), { recursive: true });
		expect(writeExportBoxTrees(root, join(root, 'website'), pages, new WebsiteInventory(join(root, 'website')), new Map(), limit)).toEqual(['website/box-tree/index.json']);
		const geometry = JSON.parse(readFileSync(join(root, 'website/box-tree/index.json'), 'utf8')) as ExportBoxTree;
		expect(geometry.rule_matches).toBeUndefined();
		expect(Object.keys(geometry.nodes).sort()).toEqual(['n0', 'n1', 'n2']);
		expect(stderr.mock.calls.map(([line]) => String(line)).join('')).toContain('writing it without the table');
	} finally {
		stderr.mockRestore();
	}
});

it('compacts losslessly, storing each distinct used_styles once', () => {
	const styles = (display: string) => ({ display, color: 'rgb(0, 0, 0)' });
	const box = { x: 0, y: 0, width: 10, height: 10 };
	const tree: ExportBoxTree = {
		schema: BOX_TREE_SCHEMA, source_path: 'website/index.html', source_hash: 'h', includes: { 'website/parts/header-x.html': 'p' },
		viewports: { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } },
		nodes: {
			a: { children: ['b'], viewports: { desktop: { border_box: box, used_styles: styles('block') }, mobile: { border_box: box, used_styles: styles('block') } } },
			b: { children: [], viewports: {
				desktop: { border_box: box, used_styles: styles('flex'), pseudo: { before: { content: '"“"', border_box: box, used_styles: styles('inline') } } },
				mobile: { border_box: box, used_styles: styles('block') },
			} },
		},
	};
	const compact = compactBoxTree(tree);
	expect(compact.schema).toBe('blocks-engine/box-tree/v3');
	expect(compact.styles).toEqual([styles('block'), styles('flex'), styles('inline')]);
	expect(compact.nodes.b.viewports.desktop.pseudo?.before?.used_styles).toBe(2);
	expect(JSON.parse(JSON.stringify(expand(compact)))).toEqual(tree);
});

it('writes v3, so a long page that repeats few style sets fits the per-file limit', () => {
	const fixture = exportFixture();
	const root = fixture.build();
	const rows = Array.from({ length: 50 }, (_, i) => `r${i}`);
	fixture.file('website/index.html', `<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1">${rows.map(id => `<p data-blocks-engine-node-id="${id}">row</p>`).join('')}</body></html>`);
	// Every row repeats the same full computed style set, as long listings do.
	const used = Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`property-${i}`, 'initial-value']));
	const tree = captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: rows, ...Object.fromEntries(rows.map(id => [id, []])) }, 100);
	for (const node of Object.values(tree.nodes)) node.viewports.desktop.used_styles = used;
	fixture.json('box-tree/home.json', tree);
	const limit = 32 * 1024;
	expect(Buffer.byteLength(JSON.stringify(tree))).toBeGreaterThan(limit);
	expect(writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')), new Map(), limit)).toEqual(['website/box-tree/index.json']);
	const written = readFileSync(join(root, 'website/box-tree/index.json'), 'utf8');
	expect(Buffer.byteLength(written)).toBeLessThanOrEqual(limit);
	const compact = JSON.parse(written) as CompactExportBoxTree;
	expect(compact.styles).toEqual([used]);
	expect(Object.keys(compact.nodes)).toEqual(['n0', 'n1', ...rows]);
	expect(Object.values(expand(compact).nodes).every(node => node.viewports.desktop.used_styles === undefined || JSON.stringify(node.viewports.desktop.used_styles) === JSON.stringify(used))).toBe(true);
});

it.each(['mobile', 'middle', 'tablet'])('keeps desktop evidence alongside a separate %s document', profile => {
	const html = namespaceExportBoxTreeIds(`<html><body><div class="data-blocks-engine-capture-desktop-document" data-blocks-engine-node-id="body"><p data-blocks-engine-node-id="text">Desktop</p></div><div class="data-blocks-engine-capture-${profile}-document" data-blocks-engine-node-id="body"><p data-blocks-engine-node-id="text">Alternate</p></div></body></html>`);
	const fixture = exportFixture();
	fixture.file('website/index.html', html);
	fixture.file('html/home.html', '<html><body data-blocks-engine-node-id="body"><p data-blocks-engine-node-id="text">Desktop</p></body></html>');
	fixture.file('html-mobile/home.html', '<html><body data-blocks-engine-node-id="body"><p data-blocks-engine-node-id="text">Phone</p></body></html>');
	const desktop = structuredClone(source);
	desktop.nodes.text.viewports.mobile = observation(5);
	fixture.json('box-tree/home.json', desktop);
	fixture.json('box-tree/home.mobile.json', captured('html-mobile/home.html', 'mobile', { width: 390, height: 844 }, { body: ['text'], text: [] }, 42));
	const inventory = new WebsiteInventory(join(fixture.build(), 'website'));
	writeExportBoxTrees(fixture.build(), join(fixture.build(), 'website'), [{ sourcePath: source.source_path, path: 'index.html' }], inventory);
	const tree = readSidecar(join(fixture.build(), 'website/box-tree/index.json'));
	expect(tree.viewports).toEqual({ desktop: { width: 1440, height: 900 } });
	expect(tree.nodes).toEqual({ text: { children: [], viewports: { desktop: source.nodes.text.viewports.desktop } } });
	expect(html).toContain(`data-blocks-engine-node-id="${profile}:text"`);
	expect(namespaceExportBoxTreeIds(html)).toBe(html);
});

it('namespaces grafted phone-only fragments so desktop nodes keep evidence at both widths (#1994)', () => {
	// The phone capture numbers its picture n3/n4, IDs the desktop capture gave its wrapper and text.
	const desktopHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><main data-blocks-engine-node-id="n2"><div data-blocks-engine-node-id="n3"><p data-blocks-engine-node-id="n4">Hi</p></div></main></body></html>';
	const mobileHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><main data-blocks-engine-node-id="n2"><picture data-blocks-engine-node-id="n3"><img data-blocks-engine-node-id="n4"></picture><div data-blocks-engine-node-id="n5"><p data-blocks-engine-node-id="n6">Hi</p></div></main></body></html>';
	const assembled = namespaceExportBoxTreeIds(desktopHtml.replace('<div ', '<picture class="data-blocks-engine-capture-mobile-only" data-blocks-engine-node-id="n3"><img data-blocks-engine-node-id="n4"></picture><div '));
	const ids = [...assembled.matchAll(/data-blocks-engine-node-id="([^"]+)"/g)].map(match => match[1]);
	expect(new Set(ids).size).toBe(ids.length);
	expect(ids).toEqual(expect.arrayContaining(['mobile:n3', 'mobile:n4']));
	const fixture = exportFixture();
	const root = fixture.build();
	fixture.file('html/home.html', desktopHtml);
	fixture.file('html-mobile/home.html', mobileHtml);
	fixture.file('website/index.html', assembled);
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: ['n2'], n2: ['n3'], n3: ['n4'], n4: [] }, 100));
	fixture.json('box-tree/home.mobile.json', captured('html-mobile/home.html', 'mobile', { width: 390, height: 844 }, { n0: ['n1'], n1: ['n2'], n2: ['n3', 'n5'], n3: ['n4'], n4: [], n5: ['n6'], n6: [] }, 40));
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const tree = readSidecar(join(root, 'website/box-tree/index.json'));
	expect(Object.keys(tree.nodes).sort()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
	for (const id of ['n3', 'n4']) expect(Object.keys(tree.nodes[id].viewports).sort()).toEqual(['desktop', 'mobile']);
	expect(tree.nodes.n2.children).toEqual(['n3']);
});

it('namespaces reconciled device-only islands so the default document keeps its evidence', () => {
	// Each device numbered its own copy n3/n4, IDs the desktop capture gave its wrapper and text.
	const desktopHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><main data-blocks-engine-node-id="n2"><div data-blocks-engine-node-id="n3"><p data-blocks-engine-node-id="n4">Hi</p></div></main></body></html>';
	const island = (device: string) => `<nav data-blocks-engine-capture-device-only="${device}" data-blocks-engine-node-id="n3"><a data-blocks-engine-node-id="n4">Menu</a></nav>`;
	const assembled = namespaceExportBoxTreeIds(desktopHtml.replace('</main>', `${island('mobile')}${island('tablet')}</main>`));
	const ids = [...assembled.matchAll(/data-blocks-engine-node-id="([^"]+)"/g)].map(match => match[1]);
	expect(ids).toEqual(['n0', 'n1', 'n2', 'n3', 'n4', 'mobile:n3', 'mobile:n4', 'tablet:n3', 'tablet:n4']);
	expect(namespaceExportBoxTreeIds(assembled)).toBe(assembled);
	const fixture = exportFixture();
	const root = fixture.build();
	fixture.file('html/home.html', desktopHtml);
	fixture.file('website/index.html', assembled);
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: ['n2'], n2: ['n3'], n3: ['n4'], n4: [] }, 100));
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const tree = readSidecar(join(root, 'website/box-tree/index.json'));
	expect(Object.keys(tree.nodes).sort()).toEqual(['n0', 'n1', 'n2', 'n3', 'n4']);
	expect(tree.nodes.n2.children).toEqual(['n3']);
});

it('gives every copy of a dialog that several buttons open the evidence of the captured dialog', () => {
	const dialog = '<dialog id="contact" data-blocks-engine-node-id="n4"><p data-blocks-engine-node-id="n5">Ask us</p></dialog>';
	const page = (buttons: string) => `<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1">${buttons}</body></html>`;
	const button = (id: string) => `<button data-blocks-engine-node-id="${id}">Contact</button>`;
	const state = (nth: number): CapturedDialogInteraction => ({
		kind: 'dialog', status: 'captured',
		trigger: { selector: `body > button:nth-of-type(${nth})`, tag: 'button', label: 'Contact', ariaHaspopup: '', dataBindings: {} },
		dialog: { selector: '#contact', id: 'contact', role: 'dialog', tag: 'dialog', ariaModal: true, ariaLabel: '', html: dialog.replace('<dialog', '<dialog open'), htmlBytes: 100, htmlTruncated: false },
	});
	const wired = wireCapturedDialogs(page(button('n2') + button('n3') + dialog), [state(1), state(2)]);
	const html = namespaceExportBoxTreeIds(wired);
	const $ = cheerio.load(html);
	const copies = $('[data-blocks-engine-capture-dialog-panel] p').toArray().map(element => $(element).attr('data-blocks-engine-node-id'));
	expect(copies).toEqual(['n5', 'n5.copy2']);
	// The markup saved for replay names the same elements as the copy it opens.
	expect($('[data-blocks-engine-capture-dialog-panel-state]').toArray().map(element => $(element).attr('data-blocks-engine-capture-dialog-panel-state')!.match(/node-id=\\"(n5[^\\]*)/)![1])).toEqual(copies);
	expect(namespaceExportBoxTreeIds(html)).toBe(html);
	const fixture = exportFixture();
	const root = fixture.build();
	fixture.file('website/index.html', html);
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: ['n2', 'n3', 'n4'], n2: [], n3: [], n4: ['n5'], n5: [] }, 100));
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const tree = readSidecar(join(root, 'website/box-tree/index.json'));
	for (const id of copies) expect(tree.nodes[id!]?.viewports).toEqual({ desktop: observation(100) });
});

it('observes grafted phone-only fragments with the phone capture\'s evidence of the same element', () => {
	// The phone capture observed its document at both widths. The grafted fragment is
	// that document's cart; desktop has no counterpart, so only the phone capture knows it.
	const desktopHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><header data-blocks-engine-node-id="n2"><div data-blocks-engine-node-id="n3"><a data-blocks-engine-node-id="n4">Cart</a></div></header></body></html>';
	const mobileHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><header data-blocks-engine-node-id="n2"><span data-blocks-engine-node-id="n3">Menu</span><div data-blocks-engine-node-id="n4"><a data-blocks-engine-node-id="n5">Cart</a></div></header></body></html>';
	// The fragment's root keeps its phone tag; its link is retagged, so it has no proven counterpart.
	const assembled = namespaceExportBoxTreeIds(desktopHtml.replace('</header>', '<div class="data-blocks-engine-capture-mobile-only" data-blocks-engine-node-id="n4"><b data-blocks-engine-node-id="n5">Cart</b></div></header>'));
	const fixture = exportFixture();
	const root = fixture.build();
	fixture.file('html/home.html', desktopHtml);
	fixture.file('html-mobile/home.html', mobileHtml);
	fixture.file('website/index.html', assembled);
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: ['n2'], n2: ['n3'], n3: ['n4'], n4: [] }, 100));
	const mobile = captured('html-mobile/home.html', 'mobile', { width: 390, height: 844 }, { n0: ['n1'], n1: ['n2'], n2: ['n3', 'n4'], n3: [], n4: ['n5'], n5: [] }, 40);
	mobile.viewports.desktop = { width: 1440, height: 900 };
	for (const node of Object.values(mobile.nodes)) node.viewports.desktop = observation(30);
	fixture.json('box-tree/home.mobile.json', mobile);
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const tree = readSidecar(join(root, 'website/box-tree/index.json'));
	expect(tree.nodes['mobile:n4'].viewports).toEqual({ desktop: observation(30), mobile: observation(40) });
	expect(tree.nodes.n2.children).toEqual(['n3', 'mobile:n4']);
	expect(tree.nodes).not.toHaveProperty(['mobile:n5']);
	// Desktop nodes with the fragment's phone numbers keep their own evidence.
	expect(tree.nodes.n4.viewports.desktop).toEqual(observation(100));
});

it('binds every device-selected document to its own capture and gives each copy its own ids', () => {
	const fixture = exportFixture();
	const outputDir = fixture.build();
	// Nothing in the three documents reconciles, so the export ships each one whole.
	const documents = { desktop: 'main', mobile: 'section', tablet: 'article' };
	const size = { desktop: { width: 1440, height: 900 }, tablet: { width: 768, height: 1024 }, mobile: { width: 402, height: 874 } };
	const width = { desktop: 100, mobile: 40, tablet: 70 };
	for (const [device, tag] of Object.entries(documents) as Array<[keyof typeof documents, string]>) {
		const path = device === 'desktop' ? 'html/home.html' : `html-${device}/home.html`;
		fixture.file(path, `<html data-blocks-engine-node-id="n0"><head><meta name="viewport" content="width=device-width"><title>Home</title></head><body data-blocks-engine-node-id="n1"><${tag} data-blocks-engine-node-id="n2"><p id="frame" data-blocks-engine-node-id="n3">Copy for ${device}</p></${tag}></body></html>`);
		const tree = captured(path, 'desktop', size.desktop, { n0: ['n1'], n1: ['n2'], n2: ['n3'], n3: [] }, width[device]);
		tree.viewports = size;
		for (const node of Object.values(tree.nodes)) node.viewports = Object.fromEntries(Object.keys(size).map(name => [name, observation(width[device])]));
		fixture.json(`box-tree/home${device === 'desktop' ? '' : `.${device}`}.json`, tree);
	}
	fixture.manifest({ version: 1, entries: { 'https://example.com/': { html: 'html/home.html', mobileHtml: 'html-mobile/home.html', profiles: { tablet: { html: 'html-tablet/home.html' } } } } });
	exportWebsiteCapture({ outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],
		resolveDocumentSelection: () => ({ kind: 'device', id: 'test', defaultDocument: 'desktop', documents: ['desktop', 'mobile', 'tablet'], evidence: 'test',
			rules: [{ document: 'tablet', userAgent: 'iPad' }, { document: 'mobile', userAgent: 'iPhone' }] }) });
	const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
	const tree = readSidecar(join(outputDir, 'website/box-tree/index.json'));
	expect(tree.viewports).toEqual(size);
	for (const [device, prefix] of [['desktop', ''], ['mobile', 'mobile:'], ['tablet', 'tablet:']] as const) {
		const observed = observation(width[device]);
		expect(tree.nodes[`${prefix}n2`]).toEqual({ children: [`${prefix}n3`], viewports: { desktop: observed, tablet: observed, mobile: observed } });
	}
	const ids = [...html.matchAll(/ id="(frame[^"]*)"/g)].map(match => match[1]);
	expect(ids).toEqual(['frame', 'frame--data-blocks-engine-capture-mobile', 'frame--data-blocks-engine-capture-tablet']);
	// Nothing links to the tablet's copy, so it is not a fragment target.
	expect(html).not.toMatch(/<p[^>]*capture-tablet"[^>]*responsive-fragment/);
});

it('reports the scroll states of a device-selected phone document, naming that document', () => {
	const exported = (mobileHtml: string | undefined, desktopHtml = '<main><div id="bar">Bar</div></main>') => {
		const fixture = exportFixture();
		const outputDir = fixture.build();
		const page = (content: string) => `<html><head><meta name="viewport" content="width=device-width"><title>Home</title></head><body>${content}</body></html>`;
		const states = (width: number, selector: string) => ({ scrollStates: { schema: SCROLL_STATES_SCHEMA, sourceUrl: 'https://example.com/', viewport: { width, height: 800 }, capturedAt: '',
			toggles: [{ status: 'captured', target: { selector, tag: 'div', id: selector.slice(1) }, thresholdPx: 2, classes: { add: ['on'], remove: [] }, styleTargets: [] }] } });
		const desktop = states(1440, '#bar');
		fixture.file('html/home.html', page(desktopHtml));
		if (mobileHtml) fixture.file('html-mobile/home.html', page(mobileHtml));
		// Capture records no dual decision for a site whose selection is declared.
		fixture.manifest({ version: 1, entries: { 'https://example.com/': { html: 'html/home.html', ...(mobileHtml ? { mobileHtml: 'html-mobile/home.html' } : {}), ...desktop,
			profiles: { desktop: { html: 'html/home.html', ...desktop }, mobile: { viewport: { width: 402, height: 681 }, ...(mobileHtml ? { html: 'html-mobile/home.html' } : {}), ...states(402, '#top') } } } } });
		exportWebsiteCapture({ outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],
			...(mobileHtml ? { resolveDocumentSelection: () => ({ kind: 'device' as const, id: 'test', defaultDocument: 'desktop', documents: ['desktop', 'mobile'], evidence: 'test', rules: [{ document: 'mobile', userAgent: 'iPhone' }] }) } : {}) });
		const { pages } = JSON.parse(readFileSync(join(outputDir, 'scroll-states.json'), 'utf8')) as { pages: ScrollStatesReport[] };
		return pages[0]!.toggles.map(({ target }) => [target.selector, target.documentScopeClass]);
	};
	expect(exported('<section><div id="top">Top</div><p>Phone copy</p></section>')).toEqual([['#bar', undefined], ['#top', 'data-blocks-engine-capture-mobile-document']]);
	// One shipped document keeps the first pass that saw its chrome change.
	expect(exported(undefined)).toEqual([['#bar', undefined]]);
	// Merged into one document, the phone's own control keeps its toggle and a shared element does not get a second one.
	const shared = '<header id="SITE_HEADER"><h1 id="t">Site</h1></header><main id="PAGES"><div id="bar">Bar</div><p id="a">One</p><p id="b">Two</p></main>';
	expect(exported(`${shared}<div id="top">Top</div>`, shared)).toEqual([['#bar', undefined], ['#top', undefined]]);
	expect(exported(shared.replace('id="b"', 'id="top"'), shared.replace('id="b"', 'id="top"'))).toEqual([['#bar', undefined]]);
});

it('uses nearest observed descendants through new wrappers without inventing observations', () => {
	const html = '<html data-blocks-engine-node-id="root"><body><section><p data-blocks-engine-node-id="text">Hello</p></section></body></html>';
	const result = projectExportBoxTree(html, source, 'about/index.html', Buffer.from(html));
	expect(Object.keys(result.nodes)).toEqual(['root', 'text']);
	expect(result.nodes.root.children).toEqual(['text']);
	expect(result.nodes.text.children).toEqual([]);
});

it('binds included shared parts and leaves duplicated identities unobserved', () => {
	const fixture = exportFixture();
	const outputDir = fixture.build();
	const nav = Array.from({ length: 12 }, (_, index) => `<li data-blocks-engine-node-id="nav-${index}"><a href="/about/">Shared navigation entry number ${index}</a></li>`).join('');
	const header = `<header data-blocks-engine-node-id="header"><nav data-blocks-engine-node-id="nav"><ul data-blocks-engine-node-id="list">${nav}</ul></nav></header>`;
	const tree = (path: string, ids: string[], children: Record<string, string[]>): BoxTree => ({
		schema: BOX_TREE_SCHEMA, source_path: path, source_hash: 'raw', viewports: { desktop: { width: 1440, height: 900 } },
		nodes: Object.fromEntries(ids.map(id => [id, { children: children[id] ?? [], viewports: { desktop: { border_box: { x: 0, y: 0, width: 10, height: 10 }, used_styles: { display: 'block' } } } }])),
	});
	const navIds = Array.from({ length: 12 }, (_, index) => `nav-${index}`);
	const headerIds = ['header', 'nav', 'list', ...navIds];
	const headerChildren = { header: ['nav'], nav: ['list'], list: navIds };
	// The fluid-rules style is copied, so its identity occurs twice in the page.
	fixture.page('/', `<html data-blocks-engine-node-id="root"><head></head><body data-blocks-engine-node-id="body">${header}<main data-blocks-engine-node-id="main"><style data-blocks-engine-capture-fluid-rules data-blocks-engine-node-id="dup">p{}</style><div data-blocks-engine-node-id="dup"><p data-blocks-engine-node-id="home">Home</p></div></main></body></html>`);
	fixture.page('/about/', `<html data-blocks-engine-node-id="root"><head></head><body data-blocks-engine-node-id="body">${header}<main data-blocks-engine-node-id="main"><p data-blocks-engine-node-id="about">About</p></main></body></html>`);
	fixture.json('box-tree/page-0.json', tree('html/page-0.html', ['root', 'body', 'main', 'dup', 'home', ...headerIds], { root: ['body'], body: ['header', 'main'], main: ['dup'], dup: ['home'], ...headerChildren }));
	fixture.json('box-tree/page-1.json', tree('html/page-1.html', ['root', 'body', 'main', 'about', ...headerIds], { root: ['body'], body: ['header', 'main'], main: ['about'], ...headerChildren }));
	exportWebsiteCapture({ outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] });
	const page = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
	const include = /<!--#include virtual="\/(parts\/[^"]+\.html)" -->/.exec(page);
	expect(include).not.toBeNull();
	const part = include![1];
	const home = readSidecar(join(outputDir, 'website/box-tree/index.json'));
	expect(home.source_hash).toBe(createHash('sha256').update(page).digest('hex'));
	expect(home.source_path).toBe('website/index.html');
	expect(home.includes).toEqual({ [`website/${part}`]: createHash('sha256').update(readFileSync(join(outputDir, 'website', part))).digest('hex') });
	expect(home.nodes.dup).toBeUndefined();
	expect(home.nodes.main.children).toEqual(['home']);
	expect(home.nodes.header.children).toEqual(['nav']);
	expect(home.nodes.body.children).toEqual(['header', 'main']);
	const about = readSidecar(join(outputDir, 'website/box-tree/about/index.json'));
	expect(about.source_path).toBe('website/about/index.html');
	expect(about.includes).toEqual(home.includes);
	expect(about.nodes.list.children).toEqual(navIds);
});

it('omits includes for pages without parts and drops IDs foreign to the route', () => {
	const html = '<html data-blocks-engine-node-id="root"><body><p data-blocks-engine-node-id="foreign">x</p><p data-blocks-engine-node-id="text">y</p></body></html>';
	const result = projectExportBoxTree(html, source, 'index.html', Buffer.from(html));
	expect(result).not.toHaveProperty('includes');
	expect(Object.keys(result.nodes)).toEqual(['root', 'text']);
});

it('rewrites used-style url() values to the website-local media the page uses, including byte-identical aliases (#2150)', () => {
	const fixture = exportFixture();
	const outputDir = fixture.build();
	// The page names the photo by an alias whose bytes match another exported file.
	fixture.page('/', '<html data-blocks-engine-node-id="root"><head></head><body data-blocks-engine-node-id="body"><img src="https://cdn.example/photo.jpeg"><div data-blocks-engine-node-id="hero" style="background-image:url(&quot;https://cdn.example/a~mv2.jpeg&quot;)"><ul data-blocks-engine-node-id="list" style="list-style-image:url(/images/bullet.png)"><li>Item</li></ul></div></body></html>');
	fixture.media('https://cdn.example/photo.jpeg', 'media/photo.jpeg', 'same-bytes');
	fixture.media('https://cdn.example/a~mv2.jpeg', 'media/a.jpeg', 'same-bytes');
	fixture.media('https://example.com/images/bullet.png', 'media/bullet.png', 'bullet');
	const hero = { 'background-image': 'url("https://cdn.example/a~mv2.jpeg")', 'mask-image': 'url("https://cdn.example/a~mv2.jpeg"), url("https://cdn.example/unknown.png")' };
	const list = { 'list-style-image': 'url("https://example.com/images/bullet.png")' };
	const box = { x: 0, y: 0, width: 10, height: 10 };
	fixture.json('box-tree/page-0.json', {
		schema: BOX_TREE_SCHEMA, source_path: 'html/page-0.html', source_hash: 'raw', viewports: { desktop: { width: 1440, height: 900 } },
		nodes: {
			root: { children: ['body'], viewports: { desktop: { border_box: box, used_styles: { display: 'block' } } } },
			body: { children: ['hero'], viewports: { desktop: { border_box: box, used_styles: { display: 'block' } } } },
			hero: { children: ['list'], viewports: { desktop: { border_box: box, used_styles: hero, pseudo: { before: { content: 'url("https://cdn.example/a~mv2.jpeg")', border_box: box, used_styles: hero } } } } },
			list: { children: [], viewports: { desktop: { border_box: box, used_styles: list } } },
		},
	} satisfies BoxTree);
	exportWebsiteCapture({ outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] });
	const page = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
	const photo = /<img src="(\/media\/[^"]+)"/.exec(page)![1];
	const bullet = /list-style-image:url\((\/media\/[^)]+)\)/.exec(page)![1];
	// The website collapses the alias onto the one file with those bytes.
	expect(page).toContain(`background-image:url(&quot;${photo}&quot;)`);
	const written = readFileSync(join(outputDir, 'website/box-tree/index.json'), 'utf8');
	const tree = readSidecar(join(outputDir, 'website/box-tree/index.json'));
	expect(tree.nodes.hero.viewports.desktop.used_styles).toEqual({ 'background-image': `url("${photo}")`, 'mask-image': `url("${photo}"), url("https://cdn.example/unknown.png")` });
	expect(tree.nodes.hero.viewports.desktop.pseudo?.before?.content).toBe(`url("${photo}")`);
	expect(tree.nodes.list.viewports.desktop.used_styles).toEqual({ 'list-style-image': `url("${bullet}")` });
	expect(written).not.toContain('a~mv2');
	expect(written).not.toContain('https://example.com');
});

it('observes a phone rendering adopted in place of a desktop placeholder with the phone capture\'s evidence', () => {
	// Desktop serialized the control before it gained its destination; the shared
	// document carries the phone capture's linked control under phone ids.
	const desktopHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><header data-blocks-engine-node-id="n2"><a data-blocks-engine-node-id="n3"><span data-blocks-engine-node-id="n4"></span></a></header></body></html>';
	const mobileHtml = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><header data-blocks-engine-node-id="n2"><button data-blocks-engine-node-id="n3">Menu</button><a href="/basket/" data-blocks-engine-node-id="n4"><span data-blocks-engine-node-id="n5">0</span></a></header></body></html>';
	const assembled = '<html data-blocks-engine-node-id="n0"><body data-blocks-engine-node-id="n1"><header data-blocks-engine-node-id="n2"><a href="/basket/" data-blocks-engine-node-id="mobile:n4"><span data-blocks-engine-node-id="mobile:n5">0</span></a></header></body></html>';
	const fixture = exportFixture();
	const root = fixture.build();
	fixture.file('html/home.html', desktopHtml);
	fixture.file('html-mobile/home.html', mobileHtml);
	fixture.file('website/index.html', assembled);
	fixture.json('box-tree/home.json', captured('html/home.html', 'desktop', { width: 1440, height: 900 }, { n0: ['n1'], n1: ['n2'], n2: ['n3'], n3: ['n4'], n4: [] }, 100));
	const mobile = captured('html-mobile/home.html', 'mobile', { width: 390, height: 844 }, { n0: ['n1'], n1: ['n2'], n2: ['n3', 'n4'], n3: [], n4: ['n5'], n5: [] }, 40);
	mobile.viewports.desktop = { width: 1440, height: 900 };
	for (const node of Object.values(mobile.nodes)) node.viewports.desktop = observation(30);
	fixture.json('box-tree/home.mobile.json', mobile);
	writeExportBoxTrees(root, join(root, 'website'), [{ sourcePath: 'html/home.html', path: 'index.html' }], new WebsiteInventory(join(root, 'website')));
	const tree = readSidecar(join(root, 'website/box-tree/index.json'));
	for (const id of ['mobile:n4', 'mobile:n5']) expect(tree.nodes[id].viewports).toEqual({ desktop: observation(30), mobile: observation(40) });
	expect(tree.nodes.n2.children).toEqual(['mobile:n4']);
	// The desktop placeholder's own observations are not attributed to the adopted control.
	expect(tree.nodes).not.toHaveProperty('n3');
	expect(tree.nodes).not.toHaveProperty('n4');
});

it('drops rule matches whose class the collapsed document renamed', () => {
	const hash = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 12);
	const alias = `data-blocks-engine-capture-responsive-desktop-class-${hash('c12')}-1023`;
	const html = `<html><body><main data-blocks-engine-node-id="n1"><h4 class="${alias} lit" data-blocks-engine-node-id="n2">A</h4><p class="c12" data-blocks-engine-node-id="n3">B</p></main></body></html>`;
	const rules = ['.c12', '.lit', 'main .c12', '[data-open]'].map((text, index) => ({ sheet: 0, path: [index], selector: text, selectors: [{ text }] }));
	const tree = { schema: BOX_TREE_SCHEMA, viewports: { desktop: { width: 1440, height: 900 } },
		nodes: Object.fromEntries(['n1', 'n2', 'n3'].map(id => [id, { children: [], viewports: { desktop: observation(100) } }])),
		rule_matches: { schema: RULE_MATCH_SCHEMA, sheets: [{ inline: 0 }], rules, viewports: { desktop: [[['n2', 'n3']], [['n2']], [['n2', 'n3']], [['n2']]] } } } as unknown as BoxTree;
	// `[data-open]` was script state the capture browser saw; no class was renamed, so it stands.
	expect(projectExportBoxTree(html, tree, 'index.html', Buffer.from(html)).rule_matches?.viewports.desktop).toEqual([[['n3']], [['n2']], [['n3']], [['n2']]]);
});
