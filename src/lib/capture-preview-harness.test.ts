import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import { unwrapPreviewHarness } from './screenshot/preview-harness.js';

// Reduced device-preview harness: a toolbar outside the site has a two-button
// switch that narrows the frame around the site, gives it a fixed height and
// its own scroll box, and shows a fake status bar. The site (header, main,
// footer) and its toast sit inside and next to the frame.
const harness = (script: string) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;font:16px sans-serif}.hidden{display:none}
#bar{position:sticky;top:0;z-index:5;display:flex;justify-content:space-between;padding:8px;background:#222;color:#fff}
.frame{transition:all .3s}.wide{width:100%;min-height:100vh}
.narrow{max-width:400px;height:600px;margin:24px auto;border:12px solid #111;overflow:hidden;display:flex;flex-direction:column}
.narrow #page{overflow-y:auto;flex:1}
#page header{position:sticky;top:0;padding:12px;background:#fff}main{padding:24px}footer{padding:24px;background:#eee}
#note{position:fixed;right:8px;bottom:8px;padding:8px;background:#333;color:#fff}</style>
</head><body>
<div id="bar"><span>Draft preview</span><div><button type="button" onclick="mode('wide')">Wide</button><button type="button" onclick="mode('narrow')">Narrow</button></div></div>
<div id="frame" class="frame wide">
<div id="status" class="hidden">12:00</div>
<div id="page"><header><a href="/">Sample studio</a></header>
<main><h1>Welcome to the sample studio</h1><p>We make plain example pages for testing. This is placeholder copy written for this fixture.</p></main>
<footer><p>Sample footer text</p></footer></div>
</div>
<div id="note" class="hidden">Saved</div>
<script>${script}</script></body></html>`;

const frameSwitch = `function mode(name){document.getElementById('frame').className='frame '+name;document.getElementById('status').classList.toggle('hidden',name!=='narrow');
const note=document.getElementById('note');note.textContent='Switched to '+name;note.classList.remove('hidden');}`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('captures only the site framed by a device-preview harness', async ({ serve }) => {
	const parent = join(process.cwd(), '.tmp-test');
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'preview-harness-'));
	const { server } = await serve((request, response) => {
		if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end(harness(frameSwitch)); return; }
		response.writeHead(404); response.end();
	});
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-preview-harness', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const website = join(root, 'website');
		const html = readResolvedPage(website, join(website, 'index.html'));
		expect(html).toContain('Welcome to the sample studio');
		expect(html).toContain('Sample footer text');
		// The toolbar, its switch and the fake status bar are gone; the frame is unwrapped.
		expect(html).not.toContain('Draft preview');
		expect(html).not.toMatch(/>Narrow</);
		expect(html).not.toContain('12:00');
		expect(html).not.toMatch(/id="frame"/);
		// The site's own toast stays, at rest.
		expect(html).toMatch(/<div id="note" class="hidden"[^>]*>Saved<\/div>/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 240_000);

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('leaves a page alone when its button pair does not restyle a frame around the site', async ({ newPage }) => {
	const origin = 'https://preview-harness.test';
	// Same layout, but the pair only changes a body class (a theme switch).
	const theme = `function mode(name){document.body.className=name;document.getElementById('note').classList.remove('hidden');}`;
	const page = await newPage();
	await page.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html', body: harness(theme) }));
	await page.goto(`${origin}/`);
	const before = await page.content();
	expect(await unwrapPreviewHarness(page)).toBeUndefined();
	expect(await page.content()).toBe(before);
}, 60_000);
