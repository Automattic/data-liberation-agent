import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { contentlessDocument, navigateSourceDocument } from '../source-navigation.js';
import { captureWebsite } from '../capture.js';

// The root answers 200 with only a language-picking script (#2607).
const STUB = `<script>var a=['en','fr'];window.location.href='/'+(navigator.languages.find(l=>a.includes((l||'').toLowerCase().substring(0,2)))||a[0]).substring(0,2);</script>`;

describe.skipIf(!!process.env.SKIP_BROWSER_TESTS || !existsSync(chromium.executablePath()))('script redirect stub fixture', () => {
	it('follows a content-less entry script redirect as an alias, but keeps script navigation from a page with content unexplained', {timeout: 120_000}, async ({serve, newPage}) => {
		const {server} = await serve((request, response) => {
			const path = new URL(request.url ?? '/', 'http://x').pathname;
			if (path === '/en') { response.writeHead(301, {location: '/en/'}); response.end(); return; }
			response.setHeader('content-type', 'text/html; charset=utf-8');
			if (path === '/') response.end(STUB);
			else if (path === '/content') response.end(`<h1>Welcome</h1>${STUB}`);
			else if (path === '/en/') response.end('<title>Café Example</title><nav><a href="/en/">Home</a> <a href="/en/about/">About</a></nav><h1>Café home</h1>');
			else if (path === '/en/about/') response.end('<nav><a href="/en/">Home</a> <a href="/en/about/">About</a></nav><h1>About the café</h1>');
			else { response.statusCode = 404; response.end('<h1>Not found</h1>'); }
		});
		const origin = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
		const url = `${origin}/`;
		expect(contentlessDocument(STUB)).toBe(true);
		expect(contentlessDocument(`<noscript>Enable JavaScript</noscript>${STUB}`)).toBe(true);
		expect(contentlessDocument(`<img src="/a.png">${STUB}`)).toBe(false);
		const page = await newPage();
		const navigation = await navigateSourceDocument(page, url);
		expect(navigation).toMatchObject({scriptRedirectUrl: `${origin}/en`, redirectedTo: `${origin}/en/`});
		await expect(navigateSourceDocument(page, `${origin}/content`)).rejects.toThrow('Unexplained source main-frame navigation');
		mkdirSync('.tmp-test', {recursive: true});
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test/script-redirect-stub-'));
		try {
			await captureWebsite({url, outputDir: directory, trustedOrigins: [origin], learnFluid: false, captureImages: false});
			const receipt = JSON.parse(readFileSync(join(directory, 'capture-receipt.json'), 'utf8'));
			expect(receipt.routes.map((route: {url: string}) => route.url).sort()).toEqual([`${origin}/en/`, `${origin}/en/about/`]);
			expect(readFileSync(join(directory, 'website/index.html'), 'utf8')).toContain('Café home');
			// The site is named by the page that became the homepage, not the stub.
			expect(receipt.title).toBe('Café Example');
			expect(receipt.duplicateRoutes).toEqual([expect.objectContaining({url, canonicalUrl: `${origin}/en/`, path: 'website/index.html'})]);
			const entry = JSON.parse(readFileSync(join(directory, 'screenshots/manifest.json'), 'utf8')).entries[url];
			expect(entry.redirectedTo).toBe(`${origin}/en/`);
			expect(JSON.stringify(entry.profiles)).toContain('source_script_redirect');
		} finally { rmSync(directory, {recursive: true, force: true}); }
	});
});
