import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, vi, afterEach } from 'vitest';
import { it } from '../../test/browser.js';
import type { PlatformAdapter } from '../types.js';

const state = vi.hoisted(() => ({ runtime: false, redirected: false, multiple: false, body: undefined as string | undefined }));
vi.mock('./media-fetch/safe-fetch.js', async (importOriginal) => {
	const original = await importOriginal<typeof import('./media-fetch/safe-fetch.js')>();
	return {
		...original,
		safeFetch: vi.fn(async (url: string) => ({
			finalUrl: state.redirected ? 'https://example.com/final/article/index.html' : url,
			status: 200,
			headers: new Headers({ 'content-type': url.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' }),
			body: Buffer.from(
				url.endsWith('.css')
					? 'body{color:red}'
					: state.body !== undefined
						? `<html><head><title>Contact Support</title></head><body>${state.body}</body></html>`
					: state.runtime
						? `<html class="no-js"><head><title>Runtime fixture</title></head><body><div id="host"></div><p id="authored">Keep authored identity</p>${state.multiple ? '<section class="item"></section>'.repeat(20) : ''}<select id="choice"><option value="first">First</option><option value="second">Second</option></select><script>document.getElementById("host").textContent=${state.redirected ? 'document.baseURI' : '"Mounted ready"'};document.documentElement.className="js";document.getElementById("choice").value="second";document.querySelectorAll('.item').forEach((node,index)=>node.textContent='Observed item '+index);const s=document.createElement("style");s.textContent="#host{color:rgb(11,22,33);width:calc(100% - 24px)}";document.head.append(s)</script></body></html>`
						: `<html><head><title>Article</title><link rel="stylesheet" href="https://cdn.example.com/site.css"></head><body><h1>${url}</h1><a href="https://example.com/post/">Post</a>${url.includes('requires-browser') ? '<canvas></canvas>' : ''}</body></html>`
			),
		})),
	};
});
vi.mock('./detect-platform/index.js', () => ({ detect: vi.fn(async () => ({ platform: 'fixture' })) }));
const browserCapture = vi.hoisted(() =>
	vi.fn(async () => {
		throw new Error('Browser capture must not run');
	})
);
vi.mock('./screenshot/screenshotter.js', () => ({ captureScreenshots: browserCapture }));

import { captureWebsite, IncompleteCaptureError } from './capture.js';
import { SourceHasNoContentError } from './source-content.js';
import { UnsupportedCapturePlatformError } from './capture/entry-source.js';
import { safeFetch } from './media-fetch/safe-fetch.js';
import { discoverTenantHandle } from '../adapters/tenant-handle.js';

const dirs: string[] = [];
const url = 'https://example.com/';
function directory() {
	const root = join(process.cwd(), '.tmp-test');
	mkdirSync(root, { recursive: true });
	const dir = mkdtempSync(join(root, 'http-orchestration-'));
	dirs.push(dir);
	return dir;
}
function adapter(): PlatformAdapter {
	return {
		id: 'fixture',
		discover: async () => ({
			siteMeta: { title: 'Fixture site' },
			urls: [{ url: `${url}post/` }, { url: `${url}requires-browser/` }],
		}),
		acquisition: {
			id: 'fixture-http',
			variants: [{ id: 'authored' }],
			prepare: (html) =>
				html.includes('<canvas')
					? undefined
					: {
							html: html.replace(/<script>[\s\S]*?<\/script>/g, ''),
							browserRegions: state.runtime
								? [
										{ selector: '#host', reason: 'Runtime mount', projection: 'subtree' },
										{ selector: 'html', reason: 'Source state', projection: 'attributes' },
										{ selector: '#choice', reason: 'Selected state', projection: 'subtree' },
									]
								: undefined,
						},
		},
	};
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	state.runtime = false;
	state.redirected = false;
	state.multiple = false;
	state.body = undefined;
	vi.clearAllMocks();
});

describe('orchestrated HTTP review capture', () => {
	it.each([undefined, false, true])('keeps HTTP template-cluster behavior for %s with structured content', async (templateClusters) => {
		const enumerate = vi.fn(async () => ({ entries: [], diagnostics: [] }));
		const platform = { ...adapter(), structuredContent: {
			enumerate, bodyEquivalent: () => false, memberDocument: () => undefined,
			termArchiveUrl: () => url, termName: () => undefined,
		} };
		const run = captureWebsite({ url, outputDir: directory(), acquisition: 'http', templateClusters }, { findAdapter: () => platform });
		if (templateClusters === true) {
			await expect(run).rejects.toThrow('templateClusters applies to browser acquisition only');
		} else {
			const result = await run;
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.templateClustersDecision).toEqual({ enabled: false, source: templateClusters === false ? 'explicit' : 'default' });
			expect(receipt.templateClusters).toBeUndefined();
		}
		expect(enumerate).toHaveBeenCalledTimes(templateClusters === true ? 0 : 1);
		expect(browserCapture).not.toHaveBeenCalled();
	});
	it.each([
		['https://author.github.io/project/', ['/project'], false],
		['https://author.github.io/project/guide/', ['/project'], false],
		['https://author.github.io.evil.test/project/', undefined, true],
		['https://example.test/project/', undefined, true],
	] as const)('scopes shared-host project routes for %s', async (sourceUrl, prefixes, includesSibling) => {
		const { captureWebsite: capture } = await import('../index.js');
		const outputDir = directory();
		const origin = new URL(sourceUrl).origin;
		const sibling = `${origin}/other-project/`;
		const originalFetch = vi.mocked(safeFetch).getMockImplementation()!;
		// Reduced page from #1727: a footer points to another site on the same origin.
		const html = '<!doctype html><html><head><title>Project</title></head><body><main><h1>Project home</h1></main><footer><a href="/other-project/">Other project</a></footer></body></html>';
		vi.mocked(safeFetch).mockImplementation(async target => ({
			finalUrl: target, status: 200, headers: new Headers({ 'content-type': 'text/html' }),
			body: Buffer.from(html),
		}));
		const platform = adapter();
		platform.discover = async () => ({ urls: [sourceUrl, sibling].map(url => ({ url })) });
		try {
			const result = await capture({ url: sourceUrl, outputDir, acquisition: 'http' }, { findAdapter: () => platform });
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.source.routeScope).toEqual(prefixes ? { origin, pathPrefixes: prefixes } : undefined);
			expect(receipt.routes.map((route: { url: string }) => route.url)).toEqual(includesSibling ? [sourceUrl, sibling] : [sourceUrl]);
			const exported = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
			expect(exported).toContain(`href="${includesSibling ? '/other-project/index.html' : sibling}"`);
		} finally {
			vi.mocked(safeFetch).mockImplementation(originalFetch);
		}
	});
	it('exports path aliases once when their canonical names another captured route', async () => {
		const { captureWebsite: capture } = await import('../index.js');
		const outputDir = directory();
		const canonical = `${url}articles/post`;
		const alias = `${url}archive/post`;
		const documents = new Map([
			[url, `<h1>Home</h1><a href="${alias}">Post</a>`],
			[alias, '<link rel="canonical" href="/articles/post"><h1>Post</h1>'],
			[canonical, '<link rel="canonical" href="/articles/post"><h1>Post</h1>'],
			[`${url}external`, '<link rel="canonical" href="https://elsewhere.test/post"><h1>External canonical</h1>'],
		]);
		const originalFetch = vi.mocked(safeFetch).getMockImplementation()!;
		vi.mocked(safeFetch).mockImplementation(async (target) => ({
			finalUrl: target, status: 200,
			headers: new Headers({ 'content-type': 'text/html' }),
			body: Buffer.from(`<html><head><title>Fixture</title></head><body>${documents.get(target)}</body></html>`),
		}));
		const platform = adapter();
		platform.discover = async () => ({ urls: [...documents.keys()].map(url => ({ url })) });
		try {
			const result = await capture({ url, outputDir, acquisition: 'http' }, { findAdapter: () => platform });
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.routes.map((route: { url: string }) => route.url)).toEqual([url, canonical, `${url}external`]);
			const route = receipt.routes.find((route: { url: string }) => route.url === canonical);
			expect(receipt.duplicateRoutes).toEqual([{ url: alias, canonicalUrl: canonical, path: route.path }]);
			expect(existsSync(join(outputDir, 'website/archive/post/index.html'))).toBe(false);
			expect(readFileSync(join(outputDir, 'website/index.html'), 'utf8')).toContain('href="/articles/post/index.html"');
		} finally {
			vi.mocked(safeFetch).mockImplementation(originalFetch);
		}
	});
	it('writes the commerce catalog from the raw server HTML and records it on the receipt', async () => {
		const { captureWebsite: capture } = await import('../index.js');
		const outputDir = directory();
		const product = `${url}products/field-jacket`;
		const jsonLd = JSON.stringify({ '@type': 'Product', name: 'Field jacket', sku: 'FJ-1', offers: { '@type': 'Offer', price: '120', priceCurrency: 'EUR' } });
		const originalFetch = vi.mocked(safeFetch).getMockImplementation()!;
		vi.mocked(safeFetch).mockImplementation(async target => ({
			finalUrl: target, status: 200,
			headers: new Headers({ 'content-type': 'text/html' }),
			// The profile below strips every script while preparing: the catalog must read the raw response.
			body: Buffer.from(`<html><head><title>Jacket</title></head><body><h1>Field jacket</h1>${target === product ? `<script type="application/ld+json">${jsonLd}</script>` : `<a href="/products/field-jacket">Jacket</a>`}</body></html>`),
		}));
		const platform = adapter();
		platform.discover = async () => ({ urls: [url, product].map(url => ({ url })) });
		platform.acquisition = { ...platform.acquisition!, prepare: html => ({ html: html.replace(/<script\b[\s\S]*?<\/script>/g, '') }) };
		try {
			const result = await capture({ url, outputDir, acquisition: 'http' }, { findAdapter: () => platform });
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.commerceCatalog).toEqual({ path: 'commerce-catalog.json', platform: 'generic', productCount: 1, complete: false });
			expect(receipt.reports).toContain('commerce-catalog.json');
			expect(JSON.parse(readFileSync(join(outputDir, 'commerce-catalog.json'), 'utf8'))).toMatchObject({
				schema: 'data-liberation/commerce-catalog/v1', extractors_used: ['json-ld'],
				products: [{ source_url: product, name: 'Field jacket', price: '120.00', currency: 'EUR', sku: 'FJ-1' }],
			});
		} finally {
			vi.mocked(safeFetch).mockImplementation(originalFetch);
		}
	});
	it('collapses a canonical alias whose attribute values differ only by whitespace', async () => {
		const { captureWebsite: capture } = await import('../index.js');
		const outputDir = directory();
		const alias = `${url}home`;
		const originalFetch = vi.mocked(safeFetch).getMockImplementation()!;
		vi.mocked(safeFetch).mockImplementation(async target => ({
			finalUrl: target, status: 200,
			headers: new Headers({ 'content-type': 'text/html' }),
			body: Buffer.from(`<html><head><title>Home</title><link rel="canonical" href="${url}"></head><body><header data-styles="{\n${target === url ? '          ' : ''}&quot;layout&quot;: &quot;center&quot;\n}"><a href="/">Home</a></header><main><h1>Welcome</h1></main></body></html>`),
		}));
		const platform = adapter();
		platform.discover = async () => ({ urls: [url, alias].map(url => ({ url })) });
		try {
			const result = await capture({ url, outputDir, acquisition: 'http' }, { findAdapter: () => platform });
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.routes.map((route: { url: string }) => route.url)).toEqual([url]);
			expect(receipt.duplicateRoutes.map((route: { url: string }) => route.url)).toEqual([alias]);
		} finally {
			vi.mocked(safeFetch).mockImplementation(originalFetch);
		}
	});
	it('collapses a canonical alias that links to its own fragment', async () => {
		const { captureWebsite: capture } = await import('../index.js');
		const outputDir = directory();
		const alias = `${url}home`;
		const originalFetch = vi.mocked(safeFetch).getMockImplementation()!;
		vi.mocked(safeFetch).mockImplementation(async target => ({
			finalUrl: target, status: 200,
			headers: new Headers({ 'content-type': 'text/html' }),
			body: Buffer.from(`<html><head><title>Home</title><link rel="canonical" href="${url}"></head><body><header data-styles="{\n&quot;layout&quot;: &quot;center&quot;\n}"><a href="#main">Skip to content</a><a href="/">Home</a></header><main><h1>Welcome</h1></main></body></html>`),
		}));
		const platform = adapter();
		platform.discover = async () => ({ urls: [url, alias].map(url => ({ url })) });
		try {
			const result = await capture({ url, outputDir, acquisition: 'http' }, { findAdapter: () => platform });
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.routes.map((route: { url: string }) => route.url)).toEqual([url]);
			expect(receipt.duplicateRoutes.map((route: { url: string }) => route.url)).toEqual([alias]);
		} finally {
			vi.mocked(safeFetch).mockImplementation(originalFetch);
		}
	});
	it('keeps distinct rendered routes when an SPA shell gives both the homepage canonical', async () => {
		const { captureWebsite: capture } = await import('../index.js');
		const outputDir = directory();
		const about = `${url}about`;
		const originalFetch = vi.mocked(safeFetch).getMockImplementation()!;
		vi.mocked(safeFetch).mockImplementation(async target => ({
			finalUrl: target, status: 200,
			headers: new Headers({ 'content-type': 'text/html' }),
			body: Buffer.from(`<html><head><title>Static shell</title><link rel="canonical" href="/"><meta property="og:url" content="${url}"></head><body><nav><a href="/">Home</a><a href="/about">About</a></nav><main><h1>${target === url ? 'Home' : 'About'}</h1></main></body></html>`),
		}));
		const platform = adapter();
		platform.discover = async () => ({ urls: [url, about].map(url => ({ url })) });
		try {
			const result = await capture({ url, outputDir, acquisition: 'http' }, { findAdapter: () => platform });
			const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
			expect(receipt.routes.map((route: { url: string }) => route.url)).toEqual([url, about]);
			expect(receipt.duplicateRoutes).toEqual([]);
			const homepage = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
			const aboutPage = readFileSync(join(outputDir, 'website/about/index.html'), 'utf8');
			expect(homepage).toContain('<h1>Home</h1>');
			expect(homepage).toContain('href="/about/index.html"');
			expect(aboutPage).toContain('<h1>About</h1>');
			expect(aboutPage).toContain('href="/index.html"');
		} finally {
			vi.mocked(safeFetch).mockImplementation(originalFetch);
		}
	});
	it.each([
		['an empty body', '\n\t<script>track()</script>\n', false],
		['a lone image', '<img src="https://example.com/sign.png" alt="">', true],
	])('fails closed with source_has_no_content only when the entry page has no content: %s', async (_, body, usable) => {
		state.body = body;
		state.redirected = true;
		const capture = captureWebsite({ url, outputDir: directory(), acquisition: 'http', routeLimit: 1 }, { findAdapter: adapter });
		if (usable) return expect(capture).resolves.toMatchObject({ entrypointCaptured: true });
		const error = await capture.then(() => undefined, (caught: unknown) => caught);
		expect(error).toBeInstanceOf(SourceHasNoContentError);
		expect(error).toMatchObject({ code: 'source_has_no_content', requestedUrl: url, finalUrl: 'https://example.com/final/article/index.html', title: 'Contact Support' });
		expect((error as Error).message).toBe('The source https://example.com/ (redirected to https://example.com/final/article/index.html) returned a page titled "Contact Support" with no content. The site may be offline, suspended, parked, or blank.');
	});
	it('uses the declared site name rather than the homepage share title in the capture receipt', async () => {
		const homepage = 'https://example.com/owner/';
		const html = '<html><head><meta property="og:site_name" content="Owner Site"><meta property="og:title" content="Homepage Share Title"><title>Document Title</title></head><body><h1>Owner</h1></body></html>';
		const platform = adapter();
		platform.discover = (entry) => discoverTenantHandle(entry);
		vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, url: homepage, text: async () => html })));
		try {
			const result = await captureWebsite(
				{ url: homepage, outputDir: directory(), acquisition: 'http' },
				{ findAdapter: () => platform },
			);
			expect(JSON.parse(readFileSync(result.captureReceiptPath, 'utf8')).title).toBe('Owner Site');
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it('records source readiness before export-only projection and retains its learning provenance', async () => {
		state.runtime = true;
		const outputDir = directory(), platform = adapter(), order: string[] = [];
		platform.acquisition!.prepareRuntimeRegions = async page => {
			expect(await page.locator('#host').textContent()).toBe('Mounted ready');
			expect(await page.locator('#host').getAttribute('style')).toBeNull();
			order.push('source-evidence');
		};
		platform.acquisition!.projectRuntimeRegions = async page => {
			order.push('export-projection');
			await page.locator('#host').evaluate(node => { (node as HTMLElement).style.width = '100%'; });
			return { primitive: 'neutral-geometry', sampling: 'source-runtime-resize' };
		};
		const result = await captureWebsite({ url, outputDir, acquisition: 'http', routeLimit: 1, http: { runtimeRouteLimit: 1 } }, { findAdapter: () => platform });
		expect(order).toEqual(['source-evidence', 'export-projection']);
		const runtime = JSON.parse(readFileSync(join(outputDir, 'runtime-observations.json'), 'utf8'));
		expect(runtime.attachments[0].observation.projection).toEqual({ primitive: 'neutral-geometry', sampling: 'source-runtime-resize' });
		expect(runtime.attachments[0].observation.regions[0].nodes[0].html).toContain('width: 100%');
		expect(result.complete).toBe(false);
	});
	it('retains unobserved node accounting when only the bounded first sixteen of twenty declared nodes are projected', async () => {
		state.runtime = true;
		state.multiple = true;
		const outputDir = directory();
		const platform = adapter();
		platform.acquisition!.prepare = (html) => ({
			html: html.replace(/<script>[\s\S]*?<\/script>/g, ''),
			browserRegions: [{ selector: '.item', reason: 'Bounded node coverage', projection: 'subtree' }],
		});
		const result = await captureWebsite(
			{ url, outputDir, acquisition: 'http', routeLimit: 1, http: { runtimeRouteLimit: 1 } },
			{ findAdapter: () => platform }
		);
		const staged = JSON.parse(readFileSync(join(outputDir, 'embedded-documents.json'), 'utf8'));
		expect(staged.coverage[0]).toMatchObject({
			expectedNodes: 20,
			observedIndices: Array.from({ length: 16 }, (_, index) => index),
			projectedIndices: Array.from({ length: 16 }, (_, index) => index),
		});
		expect(result.discoveryDiagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: 'http_browser_region_unobserved', reason: expect.stringContaining('.item') }),
				expect.objectContaining({
					code: 'http_runtime_projection_unresolved',
					reason: expect.stringContaining('16/20'),
				}),
			])
		);
		const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
		expect(html).toContain('Observed item 15');
		expect(html).not.toContain('Observed item 16');
	});
	it('discovers, acquires and localizes through captureWebsite with truthful unsupported-route coverage', async () => {
		const outputDir = directory();
		const result = await captureWebsite({ url, outputDir, acquisition: 'http' }, { findAdapter: adapter });
		expect(result.summary).toMatchObject({
			routesDiscovered: 3,
			routesCaptured: 2,
			routesSkipped: 0,
			routesFailed: 1,
			complete: false,
		});
		expect(result.failures).toEqual([expect.objectContaining({ url: `${url}requires-browser/` })]);
		expect(result.provenance.provider).toBe('data-liberation/http-capture');
		const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
		expect(html).not.toContain('https://cdn.example.com/');
		expect(readFileSync(join(outputDir, 'website/post/index.html'), 'utf8')).toContain('https://example.com/post/');
		const receipt = JSON.parse(readFileSync(result.captureReceiptPath, 'utf8'));
		expect(receipt.title).toBe('Fixture site');
		expect(receipt.acquisition.verification.rendering).toBe('unverified');
		expect(existsSync(join(outputDir, 'fidelity-reference.json'))).toBe(false);
		expect(existsSync(join(outputDir, 'screenshots/manifest.json'))).toBe(false);
		expect(browserCapture).not.toHaveBeenCalled();
		const sourceFindings = JSON.parse(readFileSync(join(outputDir, 'website/source-findings.json'), 'utf8'));
		expect(sourceFindings).toMatchObject({ schema: 'static-site-importer/source-findings/v1', entrypoint: 'index.html', complete: false, usable: true, summary: { routes_discovered: 3, routes_captured: 2, routes_failed: 1, routes_omitted: 0 } });
		expect(existsSync(join(outputDir, 'website/capture-findings.json'))).toBe(false);
		for (const route of result.missingRoutes) {
			expect(sourceFindings.findings).toContainEqual(expect.objectContaining({ code: route.code, location: { url: route.url }, unit: 'route', loss_class: 'omitted_unit', owning_layer: 'data-liberation-agent' }));
		}
	});

	it('honours the shared route budget without hiding the discovered remainder and preserves strict failure', async () => {
		const outputDir = directory();
		const result = await captureWebsite(
			{ url, outputDir, acquisition: 'http', routeLimit: 1 },
			{ findAdapter: adapter }
		);
		expect(result.summary).toMatchObject({ routesDiscovered: 1, routesCaptured: 1, routesFailed: 0, routesOmitted: 2, complete: false });
		expect(result.discoveryDiagnostics.filter((row) => row.code === 'route_omitted_by_budget').map((row) => row.url)).toEqual([`${url}post/`, `${url}requires-browser/`]);
		expect(result.missingRoutes).toEqual([]);
		expect(JSON.parse(readFileSync(result.captureReceiptPath, 'utf8')).orchestration).toMatchObject({ requestedRoutes: 1, discoveredRoutes: 3 });
		await expect(
			captureWebsite(
				{ url, outputDir: directory(), acquisition: 'http', strict: true, routeLimit: 1 },
				{ findAdapter: adapter }
			)
		).rejects.toBeInstanceOf(IncompleteCaptureError);
	});

	it('performs bounded real-browser region observation when explicitly requested', async () => {
		state.runtime = true;
		const outputDir = directory();
		const result = await captureWebsite(
			{ url, outputDir, acquisition: 'http', routeLimit: 2, http: { runtimeRouteLimit: 1 } },
			{ findAdapter: adapter }
		);
		const report = JSON.parse(readFileSync(join(outputDir, 'runtime-observations.json'), 'utf8'));
		expect(report.selectedRoutes).toEqual([url]);
		expect(report.attachments[0].observation.regions[0].nodes[0].html).toContain('Mounted ready');
		expect(report.failures).toEqual([]);
		expect(result.complete).toBe(false);
		expect(browserCapture).not.toHaveBeenCalled();
	});

	it('projects declared DOM and selected/document state with runtime CSS through the real orchestration and offline browser', async ({ newPage }) => {
		state.runtime = true;
		const outputDir = directory();
		const result = await captureWebsite(
			{ url, outputDir, acquisition: 'http', routeLimit: 1, http: { runtimeRouteLimit: 1 } },
			{ findAdapter: adapter }
		);
		const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
		expect(html).toContain('Mounted ready');
		expect(html).toContain('id="authored"');
		expect(html).toContain('class="js"');
		const { chromium } = await import('playwright');
		const { serveCapture } = await import('./serve-capture.js');

		const server = await serveCapture(outputDir);
		try {
			for (const width of [390, 768, 1440]) {
				const page = await newPage({ viewport: { width, height: 900 } });
				await page.route('**/*', (route) =>
					new URL(route.request().url()).origin === new URL(server.url).origin ? route.continue() : route.abort()
				);
				await page.goto(server.url, { waitUntil: 'load' });
				expect(await page.locator('#choice').inputValue()).toBe('second');
				expect(
					await page
						.locator('#host')
						.evaluate((node) => ({ color: getComputedStyle(node).color, width: node.getBoundingClientRect().width }))
				).toEqual({ color: 'rgb(11, 22, 33)', width: width - 40 });
				await page.close();
			}
		} finally {
			await server.close();

		}
		expect(result.complete).toBe(false);
	});

	it('rejects modified observed attributes before replacing a previously exported candidate', async () => {
		state.runtime = true;
		const outputDir = directory();
		await captureWebsite(
			{ url, outputDir, acquisition: 'http', routeLimit: 1, http: { runtimeRouteLimit: 1 } },
			{ findAdapter: adapter }
		);
		const path = join(outputDir, 'embedded-documents.json');
		const receipt = JSON.parse(readFileSync(path, 'utf8'));
		receipt.regions.find((region: { projection: string }) => region.projection === 'attributes').attributes.class =
			'forged';
		writeFileSync(path, JSON.stringify(receipt));
		const before = readFileSync(join(outputDir, 'website/index.html'));
		const { materializeHttpDocuments } = await import('./http-materialization.js');
		expect(() =>
			materializeHttpDocuments({
				outputDir,
				sourceUrl: url,
				platform: 'fixture',
				desktopVariant: 'authored',
				embeddedDocuments: true,
			})
		).toThrow('attribute identity mismatch');
		expect(readFileSync(join(outputDir, 'website/index.html'))).toEqual(before);
	});

	it('preserves canonical final-URL identity during real-browser region replay', async () => {
		state.runtime = true;
		state.redirected = true;
		const outputDir = directory();
		await captureWebsite(
			{ url, outputDir, acquisition: 'http', routeLimit: 1, http: { runtimeRouteLimit: 1 } },
			{ findAdapter: adapter }
		);
		const report = JSON.parse(readFileSync(join(outputDir, 'runtime-observations.json'), 'utf8'));
		expect(report.selectedRoutes).toEqual(['https://example.com/final/article/index.html']);
		expect(report.failures).toEqual([]);
		expect(report.attachments[0].observation.regions[0].nodes[0].html).toContain(
			'https://example.com/final/article/index.html'
		);
	});

	it.each([
		{ resume: true },
		{ captureImages: true },
		{ routeLimit: 0 },
		{ http: { runtimeRouteLimit: 51 } },
	])('rejects unsupported options before fetching: %j', async (option) => {
		await expect(
			captureWebsite({ url, outputDir: directory(), acquisition: 'http', ...option }, { findAdapter: adapter })
		).rejects.toThrow();
		expect(safeFetch).not.toHaveBeenCalled();
	});

	it('rejects unsupported platforms and ambiguous variant roles without browser fallback', async () => {
		const unsupported = adapter();
		delete unsupported.acquisition;
		await expect(
			captureWebsite({ url, outputDir: directory(), acquisition: 'http' }, { findAdapter: () => unsupported })
		).rejects.toBeInstanceOf(UnsupportedCapturePlatformError);
		const ambiguous = adapter();
		ambiguous.acquisition!.variants = [{ id: 'wide' }, { id: 'narrow' }];
		await expect(
			captureWebsite({ url, outputDir: directory(), acquisition: 'http' }, { findAdapter: () => ambiguous })
		).rejects.toThrow('explicit export roles');
		expect(browserCapture).not.toHaveBeenCalled();
	});
});

describe('capture receipt provenance (#2346)', () => {
	const pkg = 'https://github.com/Automattic/data-liberation-agent/releases/download/v1/data-liberation.tgz';
	it.each([
		{
			path: 'CLI',
			run: async (base: string) => {
				const { parseCliOptions } = await import('../options.js');
				const { liberateSite } = await import('../ui/liberate.js');
				const { registerPlatform, findPlatform } = await import('../platform/registry.js');
				if (!findPlatform('fixture')) registerPlatform(adapter());
				const { positional, options } = parseCliOptions('liberate', [url, '--acquisition', 'http', '--route-limit', '1', '--reference-sample', 'all', '--producer-package', pkg, '--output', base]);
				return (await liberateSite({ ...options as Omit<Parameters<typeof liberateSite>[0], 'url'>, url: positional! })).outputDir;
			},
			producerPackage: pkg,
			captureOptions: { acquisition: 'http', referenceSample: 'all', deferReference: false, routeLimit: 1 },
		},
		{
			path: 'captureWebsite defaults',
			run: async (outputDir: string) => (await captureWebsite({ url, outputDir, acquisition: 'http' }, { findAdapter: () => adapter() })).outputDir,
			producerPackage: undefined,
			captureOptions: { acquisition: 'http', referenceSample: 1, deferReference: false, routeLimit: 'all' },
		},
	])('records the producer release and resolved capture options from $path', async ({ run, producerPackage, captureOptions }) => {
		const outputDir = await run(directory());
		const receipt = JSON.parse(readFileSync(join(outputDir, 'capture-receipt.json'), 'utf8'));
		const metadata = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'));
		expect(receipt.producer).toEqual({ name: metadata.name, version: metadata.version, ...(producerPackage ? { package: producerPackage } : {}) });
		expect(receipt.captureOptions).toMatchObject({ ...captureOptions, routeSelection: 'discovery-order', templateClusters: false, runtimeRouteLimit: 0 });
		expect(browserCapture).not.toHaveBeenCalled();
	});
});
