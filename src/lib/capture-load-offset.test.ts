import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { chromium } from 'playwright';
import { captureWebsite } from '../index.js';

// BigCommerce Stencil themes pin a fixed header below a fixed top banner once,
// at load, only below the desktop breakpoint: header top = banner height and
// body padding = banner + header. The copy must keep the banner visible.
const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
body{margin:0;font:16px sans-serif}
.banner{position:fixed;top:0;left:0;right:0;height:30px;background:#eee;z-index:100}
header{height:56px;background:#fff;z-index:100;left:0;right:0}
@media (max-width:1023px){header{position:fixed;top:0}body{padding-top:55px}}
</style></head><body><div class="banner"><p style="margin:0">1 Year Warranty</p></div><header>Logo</header><main><h1>Shop</h1><p>Products.</p></main>
<script>var o=document.querySelector('.banner').offsetHeight,r=document.querySelector('header').offsetHeight;if(innerWidth<1024){document.querySelector('header').style.top=o+'px';document.body.style.paddingTop=(o+r)+'px'}</script></body></html>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('keeps a load-time header offset below a fixed banner at narrow widths', async () => {
	mkdirSync('.tmp-test', { recursive: true });
	const root = mkdtempSync(join(process.cwd(), '.tmp-test/load-offset-'));
	const server = createServer((request, response) => {
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.writeHead(404).end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(source);
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	const site = createServer(async (request, response) => {
		const { readFileSync, existsSync, statSync } = await import('node:fs');
		let path = join(root, 'website', decodeURIComponent(new URL(request.url!, 'http://x').pathname));
		if (existsSync(path) && statSync(path).isDirectory()) path = join(path, 'index.html');
		if (!existsSync(path)) { response.writeHead(404).end(); return; }
		if (path.endsWith('.html')) response.setHeader('Content-Type', 'text/html');
		if (path.endsWith('.css')) response.setHeader('Content-Type', 'text/css');
		response.end(readFileSync(path));
	});
	await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve));
	const browser = await chromium.launch();
	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url] }, {
			findAdapter: () => ({ id: 'neutral-load-offset', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		const { execSync } = await import('node:child_process'); console.log(execSync(`find ${root}/website -type f | head -30; for f in $(find ${root}/website -name '*.html'); do echo == $f; grep -o '<header[^>]*>' $f; grep -o '<body[^>]*>' $f; grep -o 'capture-[a-z]*-document[^"]*' $f | head -3; done; grep -rho '[^}]*header[^{]*{[^}]*}' ${root}/website --include=*.css | head -20`).toString());
		const copy = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
		const measured: Record<number, number> = {};
		for (const width of [390, 768]) {
			const page = await browser.newPage({ viewport: { width, height: 900 } });
			await page.goto(copy, { waitUntil: 'networkidle' });
			measured[width] = await page.locator('header').evaluate(header => Math.round(header.getBoundingClientRect().top));
			await page.close();
		}
		expect(measured[768]).toBe(30);
	} finally {
		await browser.close();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await new Promise<void>(resolve => site.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	}
}, 300_000);
