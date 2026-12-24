import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';

const page = (title: string, css: string, body: string, script: string) => `<!doctype html><html><head><title>${title}</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>
*{box-sizing:border-box}body{margin:0;font:16px/24px Arial}h1{margin:0}${css}
</style></head><body>${body}<main><h1>${title}</h1><p>Body copy.</p></main><script>${script}</script></body></html>`;

const sticky = (title: string, id: string) => page(title, `.menu{height:96px;background:#eee}.${title}{color:red}`, `<div class="wrap" id="${id}"><div class="menu">Menu</div></div>`,
	`if(innerWidth>=1024)document.getElementById('${id}').style.height='152px'`);
const pages: Record<string, string> = {
	// Writes two declarations at load, only below 1024px, and never again.
	'/': page('Offsets', '.banner{position:fixed;top:0;left:0;right:0;height:30px;background:#ddd}.header{position:fixed;top:0;left:0;right:0;height:55px;background:#eee}body{padding-top:55px}',
		'<div class="banner">Free shipping</div><header class="header"><a href="/sticky">Sticky</a> <a href="/plain">Plain</a></header>',
		`if(innerWidth<1024){document.querySelector('.header').style.top='30px';document.body.style.paddingTop='86px'}`),
	// Writes the same property wherever it is loaded wide; only the load width decides the value.
	// Two pages of one builder: the element is the same, its generated id and the page's own script text are not.
	'/sticky': sticky('Sticky', 'stickynav169674'),
	'/menu': sticky('Menu', 'stickynav156108'),
	// Same inline geometry at every width, plus one value no two loads agree on.
	'/plain': page('Plain', '.box{background:#eee}', '<div class="box" style="height:80px">Box</div><div class="random">Random</div>',
		`document.querySelector('.random').style.marginLeft=(performance.timeOrigin%997+Math.random()).toFixed(3)+'px'`),
};

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('reproduces geometry the source writes once at load, at the widths it writes it', async () => {
	mkdirSync('.tmp-test', { recursive: true });
	const root = mkdtempSync(join(process.cwd(), '.tmp-test/load-offset-'));
	const server = createServer((request, response) => {
		const body = pages[request.url ?? ''];
		if (!body) { response.writeHead(404).end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(body);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const browser = await chromium.launch();
	try {
		const result = await captureWebsite({ url: `${origin}/`, outputDir: root, captureImages: false, trustedOrigins: [`${origin}/`] }, {
			findAdapter: () => ({ id: 'neutral-load-offset', detect: () => true, discover: async () => ({ urls: Object.keys(pages).map(path => ({ url: `${origin}${path}` })) }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const html = (path: string) => readResolvedPage(join(root, 'website'), join(root, 'website', path));
		const measure = async (path: string, read: () => unknown) => {
			const measured: Record<number, unknown> = {};
			for (const width of [390, 768, 1440]) {
				const copy = await browser.newPage({ viewport: { width, height: 900 } });
				await copy.setContent(html(path));
				measured[width] = await copy.evaluate(read);
				await copy.close();
			}
			return measured;
		};
		expect(await measure('index.html', () => [getComputedStyle(document.querySelector('.header')!).top, Math.round(document.querySelector('main')!.getBoundingClientRect().top)]))
			.toEqual({ 390: ['30px', 86], 768: ['30px', 86], 1440: ['0px', 55] });
		for (const path of ['sticky', 'menu']) expect(await measure(`${path}/index.html`, () => document.querySelector('.wrap')!.getBoundingClientRect().height))
			.toEqual({ 390: 96, 768: 96, 1440: 152 });
		expect(await measure('plain/index.html', () => document.querySelector('.box')!.getBoundingClientRect().height)).toEqual({ 390: 80, 768: 80, 1440: 80 });
		expect(html('plain/index.html')).not.toContain('fluid-segment');

		const { entries } = JSON.parse(readFileSync(join(root, 'screenshots/manifest.json'), 'utf8')) as { entries: Record<string, { deviceMode?: { loadGeometry?: { status: string } }; loadGeometry?: { carried: Array<{ element: string; property: string }> } }> };
		const carried = (path: string) => entries[`${origin}${path}`]!.loadGeometry?.carried.map(({ element, property }) => `${element} ${property}`).sort();
		expect(carried('/')).toEqual(['body padding-top', 'body>header[1] top']);
		for (const path of ['/sticky', '/menu']) expect(carried(path)).toEqual(['#stickynav# height']);
		// Extra page loads are spent once for the pair, not once per page.
		expect(['/sticky', '/menu'].map(path => entries[`${origin}${path}`]!.deviceMode?.loadGeometry?.status).sort()).toEqual(['measured', 'reused']);
		expect(carried('/plain')).toBeUndefined();
	} finally {
		await browser.close();
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	}
}, 180_000);
