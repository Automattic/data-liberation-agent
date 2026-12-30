import { stripNodeIds } from '../test-helpers/strip-node-ids.js';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { captureScreenshots } from './screenshotter.js';
import { createLinkedFrontier } from './route-inventory.js';
import { captureTimeBudgetWindow } from '../capture-time-budget.js';
import { captureRunConfig } from '../capture/config.js';
import { LinkedFrontier } from './linked-frontier.js';
import { createReferenceCollector, readReferenceArtifact } from '../fidelity/reference.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { checkFidelity } from '../fidelity/check.js';
import { documentRequestUrl } from '../url/route-key.js';
import { findAdapter } from '../../adapters/index.js';
import { bloggerAdapter } from '../../adapters/blogger/index.js';

it('uses the capture admission window for late linked pages unless explicitly overridden', () => {
	const minute = 60_000;
	const captureStartedAt = 1_000;
	// Discovery/setup has already spent five minutes before browser capture starts.
	const browserStartedAt = captureStartedAt + 5 * minute;
	const timeBudget = captureTimeBudgetWindow(captureStartedAt, 90 * minute);
	const frontier = createLinkedFrontier({linkedPages: {}, timeBudget}, browserStartedAt)!;
	expect(frontier.admit('https://source.test/late', 1, browserStartedAt + 31 * minute)).toBe(true);
	expect(frontier.admit('https://source.test/last', 1, timeBudget.admitUntil - 1)).toBe(true);
	expect(frontier.admit('https://source.test/closed', 1, timeBudget.admitUntil + 1)).toBe(false);
	expect(frontier.coverage()).toMatchObject({
		limits: {timeoutMs: timeBudget.admitUntil - browserStartedAt},
		diagnostics: [{code: 'linked_page_budget_exhausted', url: 'https://source.test/closed'}],
	});
	const override = createLinkedFrontier({linkedPages: {timeoutMs: minute}, timeBudget}, browserStartedAt)!;
	expect(override.admit('https://source.test/override', 1, browserStartedAt + minute)).toBe(false);
	const unbudgeted = createLinkedFrontier({linkedPages: {}}, browserStartedAt)!;
	expect(unbudgeted.coverage().limits.timeoutMs).toBe(30 * minute);
	// An already-spent admission window must not restart the default timeout.
	const spent = createLinkedFrontier({linkedPages: {}, timeBudget}, timeBudget.admitUntil + minute)!;
	expect(spent.admit('https://source.test/spent', 1, timeBudget.admitUntil + minute)).toBe(false);
});

it.each([
	{routeLimit: 'all' as const, admitted: 300},
	{routeLimit: 5, admitted: 5},
	{routeLimit: undefined, admitted: 256},
])('linked discovery with routeLimit=$routeLimit admits $admitted of 300 linked routes', async ({routeLimit, admitted}) => {
	const {startedAt, browser} = await captureRunConfig({url: 'https://source.test/', outputDir: '/tmp/unused', routeLimit});
	const frontier = createLinkedFrontier({linkedPages: browser.linkedPages, limit: typeof browser.routeLimit === 'number' ? browser.routeLimit : undefined, timeBudget: browser.timeBudget}, startedAt)!;
	const results = Array.from({length: 300}, (_, i) => frontier.admit(`https://source.test/post-${i}/`, 1, startedAt));
	expect(results.filter(Boolean)).toHaveLength(admitted);
	expect(frontier.coverage().diagnostics).toHaveLength(300 - admitted);
});

it('linked discovery with routeLimit=all has no wall-clock deadline unless the caller sets one', async () => {
	const hours = (n: number) => n * 3_600_000;
	const frontierFor = async (options: Partial<Parameters<typeof captureRunConfig>[0]>) => {
		const {startedAt, browser} = await captureRunConfig({url: 'https://source.test/', outputDir: '/tmp/unused', routeLimit: 'all', ...options});
		return {startedAt, frontier: createLinkedFrontier({linkedPages: browser.linkedPages, limit: browser.routeLimit === 'templates' ? undefined : browser.routeLimit, timeBudget: browser.timeBudget}, startedAt)!};
	};
	const uncapped = await frontierFor({});
	expect(uncapped.frontier.admit('https://source.test/late/', 1, uncapped.startedAt + hours(4))).toBe(true);
	expect(uncapped.frontier.coverage().diagnostics).toEqual([]);
	const explicit = await frontierFor({linkedPages: {timeoutMs: 60_000}});
	expect(explicit.frontier.admit('https://source.test/late/', 1, explicit.startedAt + hours(4))).toBe(false);
	const budgeted = await frontierFor({timeBudgetMs: hours(1)});
	expect(budgeted.frontier.admit('https://source.test/late/', 1, budgeted.startedAt + hours(4))).toBe(false);
});

it('merges slash identities while preserving query, depth and time boundaries', () => {
	const frontier = new LinkedFrontier({maxPages: 2, maxDepth: 1, timeoutMs: 100}, 0);
	expect(frontier.admit('https://source.test/catalog/?tag=Research#one', 0, 0)).toBe(true);
	expect(frontier.admit('https://source.test/catalog/?tag=Research#two', 0, 0)).toBe(false);
	expect(frontier.admit('https://source.test/catalog?tag=Research', 1, 0)).toBe(false);
	expect(frontier.admit('https://source.test/catalog/?tag=research', 1, 0)).toBe(true);
	expect(frontier.admit('https://source.test/deep', 2, 0)).toBe(false);
	expect(frontier.admit('https://source.test/late', 1, 100)).toBe(false);
	expect(frontier.required.size).toBe(4);
	expect(frontier.diagnostics.map(row => row.reason)).toEqual([
		'depth=2 exceeds maxDepth=1', 'timeoutMs=100 exhausted',
	]);
});

it('registers frontier canonical aliases before admission without spending a page', () => {
	const frontier = new LinkedFrontier({maxPages: 1}, 0);
	const canonicalUrl = 'https://source.test/collection';
	expect(frontier.admit(canonicalUrl, 0, 0)).toBe(true);
	const aliases = ['?author=someone', '?offset=20'].map(query => ({url: canonicalUrl + query, canonicalUrl}));
	frontier.registerAliases(aliases);
	for (const {url} of aliases) expect(frontier.admit(url, 1, 0)).toBe(false);
	expect([...frontier.required]).toEqual([canonicalUrl]);
	expect(frontier.coverage().aliasedTo).toEqual(aliases);
});

it('allows alias identity replacement only for the redirecting owner', () => {
	const frontier = new LinkedFrontier({ capturePageLimit: 2 }, 0);
	const owner = 'https://source.test/a%3A.html';
	const redirect = `${owner}?view=full`;
	expect(frontier.admit(owner, 0, 0, 'inventory')).toBe(true);
	expect(frontier.admit(redirect, 0, 0, 'inventory')).toBe(true);
	expect(frontier.admit('https://source.test/a:.html', 0, 0, 'alias', redirect)).toBe(false);
	expect(frontier.coverage()).toMatchObject({ scheduled: 2, diagnostics: [] });
	expect(frontier.admit('https://source.test/a:.html/', 0, 0, 'alias', owner)).toBe(true);
	// The replacement now owns this identity, not the earlier request address.
	expect(frontier.admit('https://source.test/a:.html', 0, 0, 'alias', owner)).toBe(false);
	expect(frontier.diagnostics).toEqual([]);
});

it('rejects non-document links once without spending page budgets or requiring evidence', () => {
	const frontier = new LinkedFrontier({maxPages: 2, capturePageLimit: 2}, 0);
	const files = ['/media/a.mp4', '/media/b.zip', '/media/c.pdf'];
	for (const [path, admitted] of [...files.map(path => [path, false] as const), ['/about/', true], ['/page.aspx', true]] as const) {
		const url = `https://source.test${path}`;
		expect(frontier.admit(url, 1, 0)).toBe(admitted);
		expect(frontier.admit(`${url}#again`, 1, 0)).toBe(false);
	}
	expect(frontier.coverage()).toMatchObject({
		requiredUrls: ['https://source.test/about/', 'https://source.test/page.aspx'],
		scheduled: 2,
		diagnostics: files.map(path => ({code: 'non_document_url', url: `https://source.test${path}`, reason: expect.any(String)})),
	});
});

it('records the exact omitted addresses at a four-page frontier budget', () => {
	const frontier = new LinkedFrontier({maxPages: 4, maxDepth: 3, timeoutMs: 100}, 0);
	for (const [index, path] of ['/', '/second/', '/administration/', '/accounting/', '/apiary/', '/search/'].entries()) {
		frontier.admit(`https://source.test${path}`, index ? 1 : 0, 0);
	}
	expect(frontier.coverage()).toMatchObject({
		limits: {maxPages: 4},
		scheduled: 4,
		requiredUrls: ['https://source.test/', 'https://source.test/second/', 'https://source.test/administration/', 'https://source.test/accounting/', 'https://source.test/apiary/', 'https://source.test/search/'],
		diagnostics: [
			{url: 'https://source.test/apiary/', reason: 'maxPages=4 exhausted; 4 addresses scheduled'},
			{url: 'https://source.test/search/', reason: 'maxPages=4 exhausted; 4 addresses scheduled'},
		],
	});
});

it('continues owned inventory and observed aliases while retaining expansion and route budgets', () => {
	const frontier = new LinkedFrontier({maxPages: 1, maxDepth: 0, timeoutMs: 100, capturePageLimit: 4}, 0);
	expect(frontier.admit('https://source.test/', 0, 200, 'inventory')).toBe(true);
	expect(frontier.admit('https://source.test/known', 0, 200, 'inventory')).toBe(true);
	expect(frontier.admit('https://source.test/target', 1, 200)).toBe(false);
	expect(frontier.admit('https://source.test/target', 0, 200, 'alias')).toBe(true);
	expect(frontier.diagnostics).toEqual([]);
	expect(frontier.admit('https://source.test/target#duplicate', 0, 200, 'alias')).toBe(false);
	expect(frontier.admit('https://source.test/another', 0, 200, 'alias')).toBe(true);
	// A redirect target continues a route already admitted: the redirecting
	// address becomes an alias, not a page, so the budget stays unspent.
	expect(frontier.admit('https://source.test/redirected', 0, 200, 'alias')).toBe(true);
	expect(frontier.admit('https://source.test/over-budget', 0, 200, 'inventory')).toBe(false);
	expect(frontier.admit('https://source.test/over-budget', 0, 200, 'inventory')).toBe(false);
	expect(frontier.coverage()).toMatchObject({scheduled: 5, diagnostics: [
		{code: 'route_omitted_by_budget', url: 'https://source.test/over-budget', reason: 'Outside the route budget of 4 routes'},
	]});
});

it('keeps initial inventory plus linked admissions inside the route budget whatever maxPages allows', () => {
	const frontier = new LinkedFrontier({maxPages: 256, maxDepth: 8, timeoutMs: 1_000, capturePageLimit: 3}, 0);
	for (const path of ['/', '/a', '/b']) expect(frontier.admit(`https://source.test${path}`, 0, 0, 'inventory')).toBe(true);
	for (let index = 0; index < 10; index++) expect(frontier.admit(`https://source.test/linked-${index}`, 1, 0)).toBe(false);
	expect(frontier.coverage().scheduled).toBe(3);
	expect(frontier.diagnostics).toHaveLength(10);
	expect(new Set(frontier.diagnostics.map(row => row.code))).toEqual(new Set(['route_omitted_by_budget']));
	// A link seen twice is one omitted route, not two.
	expect(frontier.admit('https://source.test/linked-0#again', 2, 0)).toBe(false);
	expect(frontier.diagnostics).toHaveLength(10);
});

it('keeps adapter namespace admission ahead of every discovery-budget ownership kind', () => {
	const frontier = new LinkedFrontier({maxPages: 1, timeoutMs: 1}, 0, {origin: 'https://source.test', pathPrefixes: ['/customer']});
	for (const ownership of ['inventory', 'alias', 'linked'] as const) {
		for (const url of ['https://source.test/', 'https://source.test/customer-other', 'https://other.test/customer']) {
			expect(frontier.admit(url, 0, 10, ownership)).toBe(false);
		}
	}
	expect(frontier.coverage()).toMatchObject({requiredUrls: [], scheduled: 0, diagnostics: []});
	expect(frontier.admit('https://source.test/customer', 0, 10, 'inventory')).toBe(true);
	expect(frontier.admit('https://source.test/customer/proved', 0, 10, 'alias')).toBe(true);
	expect(frontier.admit('https://source.test/customer/unknown', 1, 10)).toBe(false);
	expect(frontier.coverage()).toMatchObject({scheduled: 2, diagnostics: [{url: 'https://source.test/customer/unknown', reason: 'timeoutMs=1 exhausted'}]});
});

it('matches platform runtime prefixes by segment and source origin before alias resolution', () => {
	const origin = 'https://source.test';
	const frontier = new LinkedFrontier({}, 0, undefined,
		new Map([[`${origin}/_dm/alias`, `${origin}/ordinary`]]), [],
		{sourceUrl: origin, runtimePaths: findAdapter('duda')!.runtimePaths});
	for (const [path, admitted] of [['/_dm', false], ['/_dm/alias', false], ['/_dm/s/rt/action', false], ['/_dmx', true], ['/ordinary', true]] as const) {
		expect(frontier.admit(origin + path, 0, 0)).toBe(admitted);
	}
	expect(frontier.admit('https://other.test/_dm/page', 0, 0)).toBe(true);
	expect(frontier.coverage().scheduled).toBe(3);
	expect(frontier.diagnostics.map(row => row.code)).toEqual(Array(3).fill('route_excluded_platform_runtime'));
});

it('refuses action URLs for every ownership kind before budget or required evidence', () => {
	const frontier = new LinkedFrontier({maxPages: 256, capturePageLimit: 2}, 0);
	expect(frontier.admit('https://source.test/', 0, 0, 'inventory')).toBe(true);
	for (const ownership of ['inventory', 'alias', 'linked'] as const) {
		expect(frontier.admit('https://source.test/?add-to-cart=12', 1, 0, ownership)).toBe(false);
		expect(frontier.admit('https://source.test/post/?replytocom=5#respond', 1, 0, ownership)).toBe(false);
	}
	// The one budgeted slot left still goes to a page.
	expect(frontier.admit('https://source.test/?page=2', 1, 0)).toBe(true);
	expect(frontier.coverage()).toEqual(expect.objectContaining({
		requiredUrls: ['https://source.test/', 'https://source.test/?page=2'],
		scheduled: 2,
		diagnostics: [
			{code: 'route_excluded_action_url', url: 'https://source.test/?add-to-cart=12', reason: 'State-changing action URL (query add-to-cart)'},
			{code: 'route_excluded_action_url', url: 'https://source.test/post/?replytocom=5', reason: 'State-changing action URL (query replytocom)'},
		],
	}));
});

describe.skipIf(!!process.env.SKIP_BROWSER_TESTS || !existsSync(chromium.executablePath()))('bounded rendered linked frontier', () => {
	it.each(['linked', 'inventory'] as const)('excludes Duda runtime from %s admission in a neutral phone document', async mode => {
		const runtimePath = '/_dm/s/rt/actions/emailshare?text=Share&site=https%3A%2F%2Fexample.test%2Fpost&lang=en';
		const requests: string[] = [];
		const source = createServer((request, response) => {
			if (request.url?.includes('liberation-absent-')) {response.writeHead(404); response.end(); return;}
			requests.push(request.url!);
			response.writeHead(200, {'content-type': 'text/html'});
			response.end(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>@media(min-width:600px){nav{display:none}}</style><h1>Neutral page</h1>${request.url === '/' ? `<nav><a href="${runtimePath}">Email</a><a href="/ordinary">Page</a></nav>` : ''}`);
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'duda-frontier-'));
		try {
			const capture = await captureScreenshots({
				urls: mode === 'inventory' ? [origin + '/', origin + runtimePath, origin + '/ordinary'] : [origin + '/'],
				primaryUrl: origin + '/', runtimePaths: findAdapter('duda')!.runtimePaths,
				outputDir: directory, linkedPages: {maxPages: 2}, limit: 2,
				concurrency: 1, settleMs: 0, learnFluid: false,
				viewports: [{id: 'desktop', width: 390, height: 844}],
			});
			expect(capture.failed).toBe(0);
			expect(capture.linkedPageCoverage).toMatchObject({
				requiredUrls: [origin + '/', origin + '/ordinary'], scheduled: 2,
				diagnostics: [{code: 'route_excluded_platform_runtime', url: origin + runtimePath, reason: expect.any(String)}],
			});
			expect(requests.some(path => path.startsWith('/_dm/'))).toBe(false);
		} finally {
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));
			rmSync(directory, {recursive: true, force: true});
		}
	}, 120_000);
	it('never visits linked action URLs, records them once, and keeps them as named unresolved anchors', async () => {
		const requests: string[] = [];
		const docs: Record<string, string> = {
			'/': '<h1>Home</h1><a href="/shop/">Shop</a><a href="/?add-to-cart=12">Add to cart</a><a href="/?replytocom=5#respond">Reply</a><a href="/wp-login.php?action=logout">Log out</a><a href="/?s=query">Search</a>',
			'/shop/': '<h1>Shop</h1><a href="/?add-to-cart=12">Add again</a><a href="/?page=2">Next</a>',
			'/?s=query': '<h1>Search results</h1>',
			'/?page=2': '<h1>Page two</h1>',
		};
		const source = createServer((request, response) => {
			requests.push(request.url!);
			response.writeHead(docs[request.url!] ? 200 : 404, {'content-type': 'text/html'});
			response.end(`<meta name="viewport" content="width=device-width,initial-scale=1">${docs[request.url!] ?? '<h1>Absent</h1>'}`);
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'action-frontier-'));
		try {
			const url = `${origin}/`;
			const capture = await captureScreenshots({urls: [url], primaryUrl: url, outputDir: directory, linkedPages: {maxPages: 20, maxDepth: 3, timeoutMs: 120_000}, limit: 4, concurrency: 2, settleMs: 0, learnFluid: false, viewports: [{id: 'desktop', width: 390, height: 844}]});
			expect(capture.failed).toBe(0);
			expect(capture.captured).toBe(4);
			expect(capture.linkedPageCoverage!.requiredUrls.sort()).toEqual(['/', '/shop/', '/?s=query', '/?page=2'].map(path => origin + path).sort());
			expect(requests.filter(path => /add-to-cart|replytocom|action=logout/.test(path))).toEqual([]);
			expect(capture.linkedPageCoverage!.diagnostics).toEqual(expect.arrayContaining([
				{code: 'route_excluded_action_url', url: `${origin}/?add-to-cart=12`, reason: 'State-changing action URL (query add-to-cart)'},
				{code: 'route_excluded_action_url', url: `${origin}/?replytocom=5`, reason: 'State-changing action URL (query replytocom)'},
				{code: 'route_excluded_action_url', url: `${origin}/wp-login.php?action=logout`, reason: 'State-changing action URL (query action=logout)'},
			]));
			expect(capture.linkedPageCoverage!.diagnostics).toHaveLength(3);
			const receiptPath = exportWebsiteCapture({outputDir: directory, sourceUrl: url, platform: 'default', summary: {routesFailed: capture.failed}, failures: [], discoveryDiagnostics: capture.linkedPageCoverage!.diagnostics});
			const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
			expect(receipt.summary.complete).toBe(true);
			expect(receipt.routes).toHaveLength(4);
			expect(receipt.discoveryDiagnostics.filter((row: {code: string}) => row.code === 'route_excluded_action_url')).toHaveLength(3);
			const anchors = JSON.parse(readFileSync(join(directory, 'diagnostics.json'), 'utf8')).unresolvedAnchors as Array<{url?: string; reason: string}>;
			expect(anchors.filter(anchor => anchor.url).map(anchor => anchor.reason)).toEqual(expect.arrayContaining(['target is a state-changing action URL']));
			expect(new Set(anchors.filter(anchor => anchor.url).map(anchor => anchor.url))).toEqual(new Set([`${origin}/?add-to-cart=12`, `${origin}/?replytocom=5`, `${origin}/wp-login.php?action=logout`]));
			expect(anchors.every(anchor => !anchor.url || anchor.reason === 'target is a state-changing action URL')).toBe(true);
		} finally {
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 120_000);
	it.each(['inventory', 'deadline', 'wave', 'cap'] as const)('completes admitted %s work after discovery expires with real navigation and browser restarts', async mode => {
		const requests: string[] = [];
		const docs: Record<string, string> = {
			'/': mode === 'wave' ? '<h1>Home</h1><a href="/slow">Slow</a><a href="/alias">Alias</a>' : '<h1>Home</h1><a href="/inventory">Inventory</a>',
			'/inventory': '<h1>Inventory</h1>',
			'/slow': '<h1>Slow</h1><a href="/late">Late unknown</a>',
			'/target': '<h1>Target</h1><a href="/late">Late unknown</a>',
		};
		const timeoutMs = mode === 'wave' ? 20_000 : 1_000;
		const source = createServer((request, response) => {
			requests.push(request.url!);
			if (request.url === '/alias') {response.writeHead(302, {location: '/target'}); response.end(); return;}
			const send = () => {response.writeHead(docs[request.url!] ? 200 : 404, {'content-type': 'text/html'}); response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${docs[request.url!] ?? '<h1>Absent</h1>'}`);};
			// Real HTTP time, not a mocked clock: expire discovery during an admitted
			// document's navigation, leaving further inventory/wave work queued.
			if (mode !== 'wave' && request.url === '/') setTimeout(send, timeoutMs + 100);
			else send();
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', `deadline-${mode}-`));
		try {
			const urls = (mode === 'wave' ? ['/'] : ['/', '/inventory', '/alias', '/inventory#duplicate']).map(path => origin + path);
			const collector = createReferenceCollector(directory, urls[0]!, [...new Set(urls.map(documentRequestUrl))]);
			const progress: string[] = [];
			const captureFn: typeof captureScreenshots = process.env.DLA_BASELINE_SCREENSHOTTER ? (await import(process.env.DLA_BASELINE_SCREENSHOTTER)).captureScreenshots : captureScreenshots;
			const capture = await captureFn({urls, primaryUrl: urls[0], outputDir: directory,
				// Known inventory exceeds expansion's maxPages in the inventory case.
				linkedPages: {maxPages: mode === 'wave' || mode === 'deadline' ? 8 : 1, maxDepth: 2, timeoutMs},
				...(mode === 'cap' ? {limit: 3} : {}),
				concurrency: 1, browserRestartEvery: 1, settleMs: 0, learnFluid: false,
				viewports: [{id: 'desktop', width: 390, height: 844, referenceWidths: [390]}],
				// Let the first linked capture outlive admission's window without
				// exhausting the independent per-navigation response deadline.
				prepareCapture: async page => {if (mode === 'wave' && new URL(page.url()).pathname === '/slow') await page.waitForTimeout(timeoutMs + 100);},
				observeSource: collector.observe, onProgress: (_current, _total, url) => progress.push(url)});
			const expected = (mode === 'wave' ? ['/', '/slow', '/target'] : ['/', '/inventory', '/target']).map(path => origin + path);
			console.info(JSON.stringify({mode, directory, captured: capture.captured, skipped: capture.skipped, failed: capture.failed, restarts: capture.browserRestarts, progress, coverage: capture.linkedPageCoverage}));
			expect(capture.failed).toBe(0);
			expect(capture.captured).toBe(expected.length);
			expect(capture.skipped).toBe(1); // Observed alias, never a timeout skip.
			expect(capture.browserRestarts).toBe(expected.length);
			expect(new Set(progress).size).toBe(progress.length);
			expect(progress).toEqual(expect.arrayContaining([...expected, `${origin}/alias`]));
			expect(capture.linkedPageCoverage!.scheduled).toBe(expected.length + 1);
			expect(capture.linkedPageCoverage!.requiredUrls).toHaveLength(expected.length + 2);
			expect(requests).not.toContain('/late');
			// The route budget leaves the late link out on purpose; discovery
			// expiry leaves it out as an incomplete frontier.
			expect(capture.linkedPageCoverage!.diagnostics).toEqual([mode === 'cap'
				? {code: 'route_omitted_by_budget', url: `${origin}/late`, reason: 'Outside the route budget of 3 routes'}
				: expect.objectContaining({code: 'linked_page_budget_exhausted', url: `${origin}/late`, reason: expect.stringContaining(`timeoutMs=${timeoutMs}`)})]);
			const receiptPath = exportWebsiteCapture({outputDir: directory, sourceUrl: urls[0]!, platform: 'default', summary: {routesFailed: capture.failed}, failures: []});
			const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
			expect(receipt.summary.complete).toBe(mode === 'cap');
			expect(receipt.routes.map((route: {url: string}) => route.url).sort()).toEqual(expected.sort());
			expect(receipt.duplicateRoutes).toEqual([{url: `${origin}/alias`, canonicalUrl: `${origin}/target`, path: receipt.routes.find((route: {url: string}) => route.url === `${origin}/target`).path}]);
			for (const route of receipt.routes) expect(stripNodeIds(readFileSync(join(directory, route.path), 'utf8'))).toContain('<h1>');
			collector.requireUrls(capture.linkedPageCoverage!.requiredUrls);
			const frozen = JSON.parse(readFileSync(collector.finalize(receiptPath), 'utf8'));
			expect(frozen.scope.sourceUrls.sort()).toEqual([...capture.linkedPageCoverage!.requiredUrls].sort());
			for (const url of expected) {
				const cells = frozen.entries.filter((entry: {sourceUrl: string}) => entry.sourceUrl === url);
				expect(cells).toHaveLength(1);
				expect(cells[0].readiness.ready).toBe(true);
				readReferenceArtifact(directory, cells[0].document);
			}
		} finally {
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 120_000);
	it('classifies public documents by response instead of path names at the full frontier budget', async () => {
		const maxPages = 20;
		const requests: string[] = [];
		const docs: Record<string, string> = {
			'/': '<h1>Home</h1><a href="/second/">Second</a>',
			'/second/': '<h1>Second</h1><a href="/administration/">Administration</a><a href="/accounting/">Accounting</a><a href="/apiary/">Apiary</a><a href="/search/">Editorial search</a>',
			'/administration/': '<h1>Editorial administration</h1>',
			'/accounting/': '<h1>Editorial accounting</h1>',
			'/apiary/': '<h1>Editorial apiary</h1>',
			'/search/': '<h1>Editorial search</h1>',
		};
		const source = createServer((request, response) => {
			requests.push(request.url!);
			response.writeHead(docs[request.url!] ? 200 : 404, {'content-type': 'text/html'});
			response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${docs[request.url!] ?? '<h1>404</h1>'}`);
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'editorial-frontier-'));
		let closed = false;
		try {
			const url = `${origin}/`;
			const collector = createReferenceCollector(directory, url, [url]);
			const capture = await captureScreenshots({urls: [url], primaryUrl: url, outputDir: directory, linkedPages: {maxPages, maxDepth: 3, timeoutMs: 120_000}, concurrency: 3, settleMs: 0, learnFluid: false, observeSource: collector.observe});
			expect(capture.captured).toBe(Math.min(maxPages, 6));
			expect(capture.linkedPageCoverage!.requiredUrls).toHaveLength(6);
			expect(capture.linkedPageCoverage!.diagnostics).toHaveLength(0);
			expect(requests).toEqual(expect.arrayContaining(Object.keys(docs)));
			const receiptPath = exportWebsiteCapture({outputDir: directory, sourceUrl: url, platform: 'default', summary: {routesFailed: capture.failed}, failures: []});
			expect(JSON.parse(readFileSync(receiptPath, 'utf8')).summary.complete).toBe(maxPages === 20);
			const frozen = JSON.parse(readFileSync(collector.finalize(receiptPath), 'utf8'));
			expect(frozen.scope.sourceUrls).toHaveLength(6);
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve())); closed = true;
			const report = await checkFidelity({directory, widths: [390]});
			expect(report.pass, JSON.stringify(report)).toBe(maxPages === 20);
			expect(report.pending).toHaveLength(maxPages === 20 ? 0 : 2);
		} finally {
			if (!closed) {source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));}
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 180_000);
	it('captures slash variants once and rewrites both links to the retained page', async () => {
		const docs: Record<string, string> = {
			'/': '<h1>Home</h1><a href="/article">Article address</a><a href="/article/">Directory address</a>',
			'/article': '<h1>Article without slash</h1><a href="/article/">Other document</a>',
			'/article/': '<h1>Article with slash</h1><a href="/article">Other document</a>',
		};
		const source = createServer((request, response) => {
			response.writeHead(docs[request.url!] ? 200 : 404, {'content-type': 'text/html'});
			response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${docs[request.url!] ?? '<h1>404</h1>'}`);
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'slash-frontier-'));
		let closed = false;
		try {
			const url = `${origin}/`;
			const collector = createReferenceCollector(directory, url, [url]);
			const capture = await captureScreenshots({urls: [url], primaryUrl: url, outputDir: directory, linkedPages: {maxPages: 20, maxDepth: 3, timeoutMs: 120_000}, concurrency: 2, settleMs: 0, learnFluid: false, observeSource: collector.observe});
			expect(capture.captured).toBe(2);
			const receiptPath = exportWebsiteCapture({outputDir: directory, sourceUrl: url, platform: 'default', summary: {routesFailed: capture.failed}, failures: []});
			const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
			const without = receipt.routes.find((route: {url: string}) => route.url === `${origin}/article`);
			const withSlash = receipt.routes.find((route: {url: string}) => route.url === `${origin}/article/`);
			expect(withSlash).toBeUndefined();
			expect(stripNodeIds(readFileSync(join(directory, without.path), 'utf8'))).toContain('<h1>Article without slash</h1>');
			const home = readFileSync(join(directory, 'website/index.html'), 'utf8');
			expect(stripNodeIds(home)).toContain(`href="/${without.path.slice('website/'.length)}">Article address`);
			expect(stripNodeIds(home)).toContain(`href="/${without.path.slice('website/'.length)}">Directory address`);
			expect(stripNodeIds(readFileSync(join(directory, without.path), 'utf8'))).toContain(`href="/${without.path.slice('website/'.length)}"`);
			expect(receipt.duplicateRoutes).toEqual([]);
			collector.finalize(receiptPath);
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve())); closed = true;
			const report = await checkFidelity({directory});
			expect(report.pending).toEqual([]);
			expect(report.pass, JSON.stringify(report)).toBe(true);
		} finally {
			if (!closed) {source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));}
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 180_000);
	it('keeps actual source errors in required frozen scope after the frontier budget admits them', async () => {
		const maxPages = 4;
		const requests: string[] = [];
		const source = createServer((request, response) => {
			requests.push(request.url!);
			if (request.url?.includes('liberation-absent-')) {response.writeHead(404); response.end(); return;}
			if (request.url === '/absent') {response.writeHead(404, {'content-type': 'text/html'}); response.end('<h1>404</h1>'); return;}
			if (request.url === '/api/data') {response.writeHead(200, {'content-type': 'text/plain'}); response.end('not an HTML page'); return;}
			response.setHeader('content-type', 'text/html');
			response.end('<meta name="viewport" content="width=device-width,initial-scale=1">' + (request.url === '/' ? '<h1>Home</h1><a href="/local/">Local</a><a href="/absent">Absent</a><a href="/api/data">Non HTML</a>' : '<h1>Local</h1>'));
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const url = `http://127.0.0.1:${(source.address() as {port: number}).port}/`;
		const root = join(process.cwd(), '.tmp-test'); mkdirSync(root, {recursive: true});
		const directory = mkdtempSync(join(root, 'frontier-omissions-'));
		let closed = false;
		try {
			const collector = createReferenceCollector(directory, url, [url]);
			const capture = await captureScreenshots({urls: [url], primaryUrl: url, outputDir: directory, linkedPages: {maxPages, maxDepth: 2, timeoutMs: 120_000}, settleMs: 0, concurrency: 2, observeSource: collector.observe});
			expect(capture.captured).toBe(2);
			expect(capture.linkedPageCoverage?.requiredUrls).toHaveLength(4);
			expect(capture.linkedPageCoverage?.diagnostics).toHaveLength(2);
			expect(requests).toEqual(expect.arrayContaining(['/absent', '/api/data']));
			expect(capture.linkedPageCoverage!.diagnostics.map(row => row.reason)).toEqual(expect.arrayContaining([expect.stringContaining('HTTP 404'), expect.stringContaining('Not an HTML document (text/plain)')]));
			const failuresPath = join(directory, 'screenshots/failures.json');
			const failures = existsSync(failuresPath) ? JSON.parse(readFileSync(failuresPath, 'utf8')) : [];
			const receiptPath = exportWebsiteCapture({outputDir: directory, sourceUrl: url, platform: 'default', summary: {routesFailed: capture.failed}, failures});
			const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
			expect(receipt.summary.complete).toBe(false);
			expect(receipt.routes).toHaveLength(2);
			expect(receipt.linkedPageCoverage.requiredUrls).toHaveLength(4);
			const frozen = JSON.parse(readFileSync(collector.finalize(receiptPath), 'utf8'));
			expect(frozen.scope.sourceUrls).toHaveLength(4);
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve())); closed = true;
			const report = await checkFidelity({directory, widths: [390]});
			expect(report.pass).toBe(false);
			expect(report.pending).toHaveLength(2);
			expect(report.pending!.map(row => row.route)).toEqual(expect.arrayContaining([`${url}absent`, `${url}api/data`]));
		} finally {
			if (!closed) {source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));}
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 180_000);
	it('captures second hops, rendered footers and exact renditions, then verifies frozen scope after source shutdown', async () => {
		let externalRequests = 0;
		const external = createServer((_request, response) => {externalRequests++; response.end('outside');});
		await new Promise<void>(resolve => external.listen(0, '127.0.0.1', resolve));
		const externalUrl = `http://127.0.0.1:${(external.address() as {port: number}).port}/outside?secret=private`;
		const requests: string[] = [];
		const docs: Record<string, string> = {
			'/': '<h1>Home</h1><a href="/second/">Second</a><script>document.body.insertAdjacentHTML("beforeend",\'<footer><a href="/footer/">Rendered footer</a></footer>\'); if (innerWidth < 500) document.body.insertAdjacentHTML("beforeend",\'<a href="/phone/">Phone destination</a>\')</script>',
			'/second/': '<h1>Second</h1><a href="/third/">Third</a><a href="/catalog/?tag=Research">Research</a><a href="/catalog/?tag=research">Other filter</a><a href="/catalog?tag=Research">Slashless boundary</a><a href="/alias/">Alias</a>',
			'/third/': '<h1>Third</h1><a href="/">Home</a>',
			'/footer/': '<h1>Footer destination</h1>',
			'/phone/': '<h1>Phone-only destination</h1>',
			'/catalog/?tag=Research': '<h1>Uppercase research rendition</h1>',
			'/catalog/?tag=research': '<h1>Lowercase research rendition</h1>',
		};
		const source = createServer((request, response) => {
			requests.push(request.url!);
			if (request.url === '/catalog?tag=Research') {response.writeHead(302, {location: externalUrl}); response.end(); return;}
			if (request.url === '/alias/') {response.writeHead(301, {location: '/third/'}); response.end(); return;}
			response.writeHead(docs[request.url!] ? 200 : 404, {'content-type': 'text/html'});
			response.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">${docs[request.url!] ?? '<h1>Absent</h1>'}`);
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		const root = join(process.cwd(), '.tmp-test'); mkdirSync(root, {recursive: true});
		const directory = mkdtempSync(join(root, 'linked-frontier-'));
		let closed = false;
		try {
			const urls = [`${origin}/`];
			const collector = createReferenceCollector(directory, urls[0]!, urls);
			const captureFn: typeof captureScreenshots = process.env.DLA_BASELINE_SCREENSHOTTER ? (await import(process.env.DLA_BASELINE_SCREENSHOTTER)).captureScreenshots : captureScreenshots;
			const capture = await captureFn({urls, primaryUrl: urls[0], outputDir: directory, linkedPages: {maxPages: 12, maxDepth: 3, timeoutMs: 180_000}, concurrency: 2, settleMs: 0, learnFluid: false, observeSource: collector.observe});
			expect(capture.failed).toBe(0);
			expect(capture.captured).toBe(7);
			expect(capture.skipped).toBe(1);
			expect(capture.linkedPageCoverage?.requiredUrls).toHaveLength(8);
			expect(capture.linkedPageCoverage?.diagnostics).toEqual([]);
			expect(requests).toEqual(expect.arrayContaining(['/second/', '/third/', '/footer/', '/phone/', '/catalog/?tag=Research', '/catalog/?tag=research']));
			expect(externalRequests).toBe(0);
			const receiptPath = exportWebsiteCapture({outputDir: directory, sourceUrl: urls[0]!, platform: 'default', summary: {routesFailed: capture.failed}, failures: [], discoveryDiagnostics: capture.linkedPageCoverage?.diagnostics});
			expect(JSON.parse(readFileSync(receiptPath, 'utf8')).summary.complete).toBe(true);
			collector.requireUrls(capture.linkedPageCoverage!.requiredUrls);
			const frozen = JSON.parse(readFileSync(collector.finalize(receiptPath), 'utf8'));
			expect(frozen.scope.sourceUrls).toHaveLength(8);
			for (const url of capture.linkedPageCoverage!.requiredUrls.filter(url => !url.endsWith('/alias/'))) {
				const cells = frozen.entries.filter((entry: {sourceUrl: string}) => entry.sourceUrl === url);
				expect(cells).toHaveLength(3);
				for (const entry of cells) {
					expect(entry.readiness.ready).toBe(true);
					if (entry.document) readReferenceArtifact(directory, entry.document);
					else expect(entry.outcome).toBeTruthy();
				}
			}
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve())); closed = true;
			const report = await checkFidelity({directory});
			expect(report.pending).toEqual([]);
			expect(report.pass, JSON.stringify(report)).toBe(true);
			// A newly linked document remains required after capture: corrupting its
			// frozen evidence must invalidate acceptance even with the origin gone.
			const linkedCell = frozen.entries.find((entry: {sourceUrl: string; viewport: number}) => entry.sourceUrl === `${origin}/third/` && entry.viewport === 390);
			writeFileSync(join(directory, linkedCell.document.path), '<h1>Corrupted evidence</h1>');
			const corrupted = await checkFidelity({directory, widths: [390]});
			expect(corrupted.pass).toBe(false);
			expect(corrupted.pending).toEqual(expect.arrayContaining([
				expect.objectContaining({route: '/third/', reason: expect.stringContaining('Reference digest mismatch')}),
			]));
		} finally {
			if (!closed) {source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));}
			external.closeAllConnections(); await new Promise<void>(resolve => external.close(() => resolve()));
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 240_000);
	it('resolves linked query renditions before device checks and exports them as duplicates', async () => {
		const requests: string[] = [];
		// The canonical is written by script: plain HTTP probes never see it, only the rendered document.
		const page = (path: string | undefined, body: string) => `<meta name="viewport" content="width=device-width,initial-scale=1">${path ? `<script>var l=document.createElement('link');l.rel='canonical';l.href=${JSON.stringify(path)};document.head.appendChild(l)</script>` : ''}${body}`;
		const docs: Partial<Record<string, string>> = {
			'/': page('/', '<h1>Home</h1><a href="/?ref=a">Home again</a><a href="/?ref=b">Home again</a><a href="/story?ref=a">Story</a><a href="/list?page=2">Next</a>'),
			'/story': page('/story', '<h1>Story</h1><a href="/?ref=c">Home</a><a href="/story?ref=b">Story again</a>'),
			// A query rendition without a canonical is its own document.
			'/list': page(undefined, '<h1>Page two</h1>'),
		};
		const source = createServer((request, response) => {
			requests.push(request.url!);
			const doc = docs[new URL(request.url!, 'http://x').pathname];
			response.writeHead(doc ? 200 : 404, {'content-type': 'text/html'});
			response.end(doc ?? '<h1>Absent</h1>');
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'canonical-frontier-'));
		try {
			const url = `${origin}/`;
			const timing: string[] = [];
			const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { timing.push(String(chunk)); return true; });
			const capture = await captureScreenshots({urls: [url], primaryUrl: url, outputDir: directory, linkedPages: {maxPages: 20, maxDepth: 3, timeoutMs: 120_000}, concurrency: 1, settleMs: 0, learnFluid: false, deviceMode: 'auto'}).finally(() => stderr.mockRestore());
			const checked = timing.filter(line => line.startsWith('[timing] device-check ')).map(line => JSON.parse(line.slice('[timing] device-check '.length)).url);
			expect(checked.filter(url => url.includes('ref='))).toEqual([]);
			expect(checked.filter(url => url === `${origin}/story`)).toHaveLength(1);
			expect(checked).toContain(`${origin}/list?page=2`);
			expect(capture.failed).toBe(0);
			// Three documents captured in full; five renditions resolved as aliases.
			expect(capture.captured).toBe(3);
			expect(capture.skipped).toBe(5);
			expect(capture.linkedPageCoverage!.requiredUrls).toContain(`${origin}/story`);
			const receipt = JSON.parse(readFileSync(exportWebsiteCapture({outputDir: directory, sourceUrl: url, platform: 'default', summary: {routesFailed: capture.failed}, failures: [], discoveryDiagnostics: capture.linkedPageCoverage!.diagnostics}), 'utf8'));
			expect(receipt.routes.map((route: {url: string}) => route.url).sort()).toEqual([`${origin}/`, `${origin}/list?page=2`, `${origin}/story`]);
			expect(receipt.routes.flatMap((route: {url: string}) => route.url.includes('ref=') ? [route.url] : [])).toEqual([]);
			expect(Object.fromEntries(receipt.duplicateRoutes.map((row: {url: string; canonicalUrl: string}) => [row.url.slice(origin.length), row.canonicalUrl.slice(origin.length)]))).toEqual({
				'/?ref=a': '/', '/?ref=b': '/', '/?ref=c': '/', '/story?ref=a': '/story', '/story?ref=b': '/story',
			});
		} finally {
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 120_000);

	it('captures a canonical-less page once across tracking and platform referral variants, and links every variant to it', async () => {
		const requests: string[] = [];
		const docs: Partial<Record<string, string>> = {
			'/': '<h1>Home</h1><a href="/following?utm_source=mail">A</a><a href="/following?fbclid=x">B</a><a href="/following?source=sidebar">C</a><a href="/following?source=byline&amp;utm_medium=web">D</a><a href="/list?page=2">Next</a><a class="blog-pager-older-link" href="/search?updated-max=2026-08-05T12:52:00Z&amp;max-results=1">Older Posts</a><a href="/search/label/Blog?updated-max=2023-12-12T13:55:00-08:00&amp;max-results=20&amp;start=3&amp;by-date=false">Blog</a>',
			'/search/label/Blog': '<h1>Blog</h1>',
			'/following': '<h1>Following</h1><a href="/?source=tab">Home</a>',
			'/list': '<h1>Page two</h1>',
		};
		const source = createServer((request, response) => {
			requests.push(request.url!);
			const doc = docs[new URL(request.url!, 'http://x').pathname];
			response.writeHead(doc ? 200 : 404, {'content-type': 'text/html'});
			response.end(doc ?? '<h1>Absent</h1>');
		});
		await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve));
		const origin = `http://127.0.0.1:${(source.address() as {port: number}).port}`;
		const bloggerScope = bloggerAdapter.routeScope!(origin)!;
		const routeScope = {...bloggerScope, ignoredQueryParams: [...(bloggerScope.ignoredQueryParams ?? []), 'source']};
		mkdirSync(join(process.cwd(), '.tmp-test'), {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test', 'tracking-frontier-'));
		try {
			const url = `${origin}/`;
			const capture = await captureScreenshots({urls: [url, `${origin}/search?max-results=7`], primaryUrl: url, outputDir: directory, routeScope, linkedPages: {maxPages: 20, maxDepth: 3, timeoutMs: 120_000}, concurrency: 1, settleMs: 0, learnFluid: false, viewports: [{id: 'desktop', width: 390, height: 844}]});
			expect(capture.failed).toBe(0);
			expect(capture.captured).toBe(4);
			expect(capture.linkedPageCoverage!.requiredUrls).not.toContain(`${origin}/search`);
			expect(requests.filter(path => path.startsWith('/following')).every(path => path === '/following')).toBe(true);
			expect(requests.filter(path => path.startsWith('/search')).every(path => path.startsWith('/search/label/') && !path.includes('?'))).toBe(true);
			const receipt = JSON.parse(readFileSync(exportWebsiteCapture({outputDir: directory, sourceUrl: url, platform: 'default', routeScope, summary: {routesFailed: capture.failed}, failures: [], discoveryDiagnostics: capture.linkedPageCoverage!.diagnostics}), 'utf8'));
			expect(receipt.routes.map((route: {url: string}) => route.url).sort()).toEqual([`${origin}/`, `${origin}/following`, `${origin}/list?page=2`, `${origin}/search/label/Blog`]);
			// Every variant link points at the one captured document, not at the source.
			const home = readFileSync(join(directory, 'website', 'index.html'), 'utf8');
			const followingLinks = [...home.matchAll(/href="([^"]*following[^"]*)"/g)].map(match => match[1]);
			expect(followingLinks).toHaveLength(4);
			expect(new Set(followingLinks).size).toBe(1);
			expect(followingLinks[0]).not.toMatch(/[?]|127\.0\.0\.1/);
			// The post-index pager opens the copy's index instead of an uncaptured listing.
			expect(home).toMatch(/blog-pager-older-link" href="(?:\/|index\.html|\/index\.html)"/);
		} finally {
			source.closeAllConnections(); await new Promise<void>(resolve => source.close(() => resolve()));
			if (!process.env.KEEP_FRONTIER_EVIDENCE) rmSync(directory, {recursive: true, force: true});
		}
	}, 120_000);
});
