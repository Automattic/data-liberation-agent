import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { enumerateShopifyProducts, shopifyStructuredContent } from './template-content.js';
import { SourceRequestGovernors, sourceRequestContext } from '../../lib/source-request-governor.js';
import { downloadCaptureSectionMedia } from '../../lib/capture/section-media.js';
import { exportWebsiteCapture } from '../../lib/capture-export.js';
import { catalogImageSources } from '../../lib/product-row.js';
import { shopifyAdapter } from './index.js';
import { it as fixtureTest } from '../../../test/browser.js';
import { AssetAcquisitionQueue } from '../../lib/asset-acquisition-queue.js';
import { runWithTrustedOrigins } from '../../lib/media-fetch/safe-fetch.js';
import { readAssets } from '../../lib/image-assets.js';
import { MAX_PORTABLE_MEDIA_DIMENSION } from '../../lib/portable-media-limits.js';

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/catalog/${name}.json`, import.meta.url), 'utf8'));
afterEach(() => vi.unstubAllGlobals());

it('exports fixture catalog rows and materializes catalog-only images while reusing page media (#2103)', async () => {
	mkdirSync('.tmp-test', { recursive: true });
	const directory = mkdtempSync(join(process.cwd(), '.tmp-test/catalog-'));
	const source = 'https://example.com/';
	const unicodeHandle = 'miniestufа-electrica-portatil-redondo'; // Cyrillic а.
	const requests: string[] = [];
	const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>';
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
		const url = new URL(String(input));
		requests.push(url.href);
		if (url.pathname === '/cart.js') return Response.json({ currency: 'PEN' });
		if (url.pathname.endsWith('.svg')) return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml' } });
		const data = url.pathname === '/collections.json' ? fixture('collections') : url.pathname.startsWith('/collections/') ? { products: [{ handle: 'coffee' }, { handle: 'cups' }] } : url.searchParams.get('page') === '1' ? fixture('products') : { products: [] };
		return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
	}));
	try {
		for (const folder of ['html', 'screenshots', 'resources']) mkdirSync(join(directory, folder));
		writeFileSync(join(directory, 'html/home.html'), '<!doctype html><html><head><title>Shop</title></head><body><img src="https://example.com/shared.svg"></body></html>');
		writeFileSync(join(directory, 'html/coffee.html'), '<!doctype html><html><head><title>Coffee</title></head><body>Coffee</body></html>');
		writeFileSync(join(directory, 'html/heater.html'), '<!doctype html><html><head><title>Heater</title></head><body>Heater</body></html>');
		writeFileSync(join(directory, 'screenshots/manifest.json'), JSON.stringify({ version: 1, entries: {
			[source]: { html: 'html/home.html' }, [`${source}products/coffee`]: { html: 'html/coffee.html' },
			[`${source}products/${unicodeHandle}`]: { html: 'html/heater.html' },
		} }));
		const governors = new SourceRequestGovernors();
		const result = await enumerateShopifyProducts(source, { governors });
		expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'product_row_omitted', url: `${source}products/no-price` })]);
		// Verify the page first; the later catalog pass must reuse its fetched image.
		await sourceRequestContext.run(governors, () => downloadCaptureSectionMedia(directory, [source]));
		await sourceRequestContext.run(governors, () => downloadCaptureSectionMedia(directory, [source], undefined, undefined, result.entries.flatMap(entry => entry.product?.images?.map(image => image.src) ?? [])));
		exportWebsiteCapture({ outputDir: directory, sourceUrl: source, platform: 'shopify', summary: {}, failures: [], structuredContent: { source: shopifyStructuredContent, entries: result.entries } });
		const content = JSON.parse(readFileSync(join(directory, 'website/content-index.json'), 'utf8'));
		expect(content.products).toHaveLength(4);
		expect(content.products).toContainEqual(expect.objectContaining({ slug: unicodeHandle }));
		expect(content.posts).toContainEqual(expect.objectContaining({ slug: unicodeHandle, kind: 'page' }));
		expect(content.products.map((product: { currency?: string }) => product.currency)).toEqual(['PEN', 'PEN', 'PEN', 'PEN']);
		expect(requests.filter(url => url === `${source}cart.js`)).toHaveLength(1);
		expect(requests).not.toContain(`${source}meta.json`);
		expect(content.products[0]).toMatchObject({ name: 'Coffee', slug: 'coffee', description: '<p>Roasted</p>', category: 'Coffee', categories: ['Favorites'], tags: ['fresh', 'beans'], regular_price: '10.00', sale_price: '8.00', sku: 'BEAN', stock_status: 'instock', source_path: '/products/coffee/index.html' });
		expect(content.products[0]).not.toHaveProperty('variants');
		expect(content.products[1]).toMatchObject({ regular_price: '12.00', categories: ['Favorites'], variants: [
			{ sku: 'S', regular_price: '12.00', stock_status: 'instock', attributes: [{ key: 'size', label: 'Size', value: 'small', value_label: 'Small' }] },
			{ sku: 'L', regular_price: '20.00', sale_price: '18.00', stock_status: 'outofstock', attributes: [{ key: 'size', label: 'Size', value: 'large', value_label: 'Large' }] },
		] });
		expect(content.products[1]).not.toHaveProperty('source_path');
		expect(content.products[2]).toMatchObject({ slug: 'sold-out', stock_status: 'outofstock', regular_price: '3.00' });
		for (const product of content.products.slice(0, 2)) for (const image of product.images) {
			expect(image.src).toMatch(/^media\//);
			expect(readFileSync(join(directory, 'website', image.src), 'utf8')).toContain('<svg');
		}
		expect(content.products[0].images[0].alt).toBe('Beans');
		expect(content.posts.every((post: object) => !('product' in post))).toBe(true);
		expect(requests.filter(url => url === `${source}shared.svg`)).toHaveLength(1);
		expect(requests.filter(url => url === `${source}catalog.svg`)).toHaveLength(1);
		// Both source URLs have identical bytes and share one emitted asset.
		expect(content.products[0].images[0].src).toBe(content.products[1].images[0].src);
		expect(readdirSync(join(directory, 'website/media'))).toHaveLength(1);
	} finally { rmSync(directory, { recursive: true, force: true }); }
});

it.each(['PEN', undefined])('falls back to meta currency %s or omits currency with a diagnostic', async currency => {
	const requests: string[] = [];
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
		const url = new URL(String(input));
		requests.push(url.pathname);
		if (url.pathname === '/cart.js') return new Response('unavailable', { status: 404 });
		if (url.pathname === '/meta.json') return Response.json({ currency: currency ?? 'invalid' });
		return Response.json(url.pathname === '/products.json' && url.searchParams.get('page') === '1' ? fixture('products') : { products: [], collections: [] });
	}));
	const result = await enumerateShopifyProducts('https://example.com/', { governors: new SourceRequestGovernors() });
	const rows = result.entries.flatMap(entry => entry.product ? [entry.product] : []);
	expect(rows).toHaveLength(4);
	for (const row of rows) {
		if (currency) expect(row).toHaveProperty('currency', currency);
		else expect(row).not.toHaveProperty('currency');
	}
	expect(result.diagnostics.filter(item => item.code === 'product_currency_unavailable')).toHaveLength(currency ? 0 : 1);
	expect(requests.filter(path => path === '/cart.js')).toHaveLength(1);
	expect(requests.filter(path => path === '/meta.json')).toHaveLength(1);
});

fixtureTest('uses the listed CDN for catalog originals without changing page reuse or exported files', async ({ serve }) => {
	const cdn = 'https://cdn.shopify.com';
	const cdnPath = '/s/files/1/1234/5678/files/';
	const storePath = '/cdn/shop/files/';
	const names = ['bean.svg', 'bag.svg', 'scoop.svg'];
	const svg = (name: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><!-- ${name} --><rect width="20" height="20"/></svg>`;
	const hits: string[] = [];
	let listCdn = false;
	const { origin: store } = await serve((request, response) => {
		const url = new URL(request.url!, 'https://example.test');
		if (url.pathname.startsWith(storePath)) {
			hits.push(`store:${request.url}`);
			response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(svg(url.pathname.slice(storePath.length)));
			return;
		}
		const data = url.pathname === '/cart.js' ? { currency: 'USD' } :
			url.pathname === '/products.json' && url.searchParams.get('page') === '1' ? { products: [{
				handle: 'beans', title: 'Beans', body_html: '<p>Beans</p>', vendor: 'Shop', published_at: '2026-01-01', updated_at: '2026-01-02', tags: [],
				options: [{ name: 'Title', values: ['Default Title'] }], variants: [{ price: '8.00', available: true }],
				images: names.map(name => ({ src: `${listCdn ? cdn + cdnPath : store + storePath}${name}?v=7`, alt: name })),
			}] } : { products: [], collections: [] };
		response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
	});
	const { origin: cdnFixture } = await serve((request, response) => {
		hits.push(`cdn:${request.url}`);
		const name = new URL(request.url!, cdn).pathname.slice(cdnPath.length);
		if (name === 'bag.svg') response.writeHead(403).end('refused');
		else response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(svg(name));
	});
	// Route only the CDN hostname to the fixture, after the normal governor and URL checks.
	const fetchOriginal = globalThis.fetch;
	vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		return fetchOriginal(url.origin === cdn ? `${cdnFixture}${url.pathname}${url.search}` : input, init);
	});
	const source = `${store}/`;
	mkdirSync('.tmp-test', { recursive: true });
	const run = async (useCdn: boolean, early: boolean) => {
		listCdn = useCdn;
		hits.length = 0;
		const directory = mkdtempSync(join(process.cwd(), '.tmp-test/catalog-cdn-'));
		const governors = new SourceRequestGovernors();
		try {
			return await runWithTrustedOrigins([source], () => sourceRequestContext.run(governors, async () => {
				for (const folder of ['html', 'screenshots', 'resources']) mkdirSync(join(directory, folder));
				const file = (width: number) => `${storePath}bean.svg?v=7&amp;width=${width}`;
				const small = useCdn ? `${cdn}${cdnPath}bean.svg?v=7&amp;width=400` : file(400);
				writeFileSync(join(directory, 'html/home.html'), `<!doctype html><html><head><title>Shop</title></head><body><img src="${file(800)}" srcset="${small} 400w, ${file(800)} 800w"></body></html>`);
				writeFileSync(join(directory, 'screenshots/manifest.json'), JSON.stringify({ version: 1, entries: { [source]: { html: 'html/home.html' } } }));
				const result = await enumerateShopifyProducts(source, { governors });
				const catalog = catalogImageSources(result.entries.map(entry => entry.product));
				const resolve = result.imageAcquisition?.resolveOriginal ?? shopifyAdapter.resolveImageOriginal;
				const preferredUrl = result.imageAcquisition?.preferredUrl;
				if (early) {
					const queue = new AssetAcquisitionQueue(directory, undefined, resolve, 1, undefined, undefined, preferredUrl);
					queue.enqueueRoute(source, ['html/home.html']);
					queue.enqueueCatalog(source, catalog.sources);
					await queue.drain();
				}
				await downloadCaptureSectionMedia(directory, [source], undefined, resolve, catalog.sources, undefined, undefined, preferredUrl);
				exportWebsiteCapture({ outputDir: directory, sourceUrl: source, platform: 'shopify', summary: {}, failures: [], structuredContent: { source: shopifyStructuredContent, entries: result.entries } });
				const content = JSON.parse(readFileSync(join(directory, 'website/content-index.json'), 'utf8'));
				expect(readAssets(directory).map(record => record.error)).toEqual([undefined, undefined, undefined]);
				const files = readdirSync(join(directory, 'website/media')).map(name => [name, readFileSync(join(directory, 'website/media', name))]);
				const originalWidth = `?width=${MAX_PORTABLE_MEDIA_DIMENSION}`;
				const storeHit = (name: string) => `store:${storePath}${name}${originalWidth}`;
				const cdnHit = (name: string) => `cdn:${cdnPath}${name}${originalWidth}`;
				expect([...hits].sort()).toEqual((useCdn ? [...names.map(cdnHit), storeHit('bag.svg')] : names.map(storeHit)).sort());
				expect(governors.forOrigin(cdn).stats().requestCounts['asset-original']).toBe(useCdn ? 3 : 0);
				expect(readAssets(directory).map(record => record.resolved_original).sort()).toEqual(names.map(name => `${store}${storePath}${name}${originalWidth}`).sort());
				expect(files).toHaveLength(3);
				expect(content.products[0].images).toEqual(names.map(name => ({ src: `media/${name}`, alt: name })));
				const home = readFileSync(join(directory, 'website/index.html'), 'utf8');
				expect(home).not.toContain(storePath);
				expect(home).not.toContain(cdn);
				expect(home).toContain('media/bean.svg');
				return { products: content.products, files };
			}));
		} finally { rmSync(directory, { recursive: true, force: true }); }
	};
	const baseline = await run(false, true);
	expect(await run(true, true)).toEqual(baseline);
	expect(await run(true, false)).toEqual(baseline);
}, 30000);
