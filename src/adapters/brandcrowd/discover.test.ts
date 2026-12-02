import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectFromDocument } from '../../lib/detect-platform/detect-platform.js';
import { routeInScope } from '../../lib/url/route-scope.js';
import { resolvePlatform } from '../../index.js';
import type { DefaultInventory } from '../default/types.js';

const origin = 'https://brand.site';

// A client-rendered builder page: root-relative tenant links, uploads on the platform CDN.
const html = `<!doctype html><html lang="en"><head><title>Acme Studio</title>
	<meta property="og:url" content="${origin}/acme-studio/home">
	<link rel="stylesheet" href="/_nuxt/brand-page-router.css"></head><body><div id="__nuxt">
	<nav><a href="/acme-studio">Home</a><a href="/acme-studio/blogposts">Blog</a>
	<a href="/acme-studio/contact">Contact</a><a href="/acme-studio/services">Services</a></nav>
	<img src="https://bc-user-uploads.brandcrowd.com/public/media/logo.png">
	<a href="/other-tenant">Other tenant</a><a href="/">Platform</a></div></body></html>`;

function response(body: string, url: string): Response {
	const result = new Response(body);
	Object.defineProperty(result, 'url', { value: url });
	return result;
}

afterEach(() => vi.unstubAllGlobals());

describe('BrandCrowd shared-host tenant', () => {
	it('discovers only the entry tenant and never fetches the host sitemap', async () => {
		const requests: string[] = [];
		vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
			const url = String(input);
			requests.push(url);
			if (url.includes('robots.txt')) return response(`Sitemap: ${origin}/sitemap.xml`, url);
			if (url.includes('sitemap')) {
				// The host sitemap lists every customer on the shared origin.
				const others = Array.from({ length: 500 }, (_, index) => `/tenant-${index}`);
				return response(`<urlset>${['/acme-studio', ...others].map(
					(path) => `<url><loc>${origin}${path}</loc></url>`,
				).join('')}</urlset>`, url);
			}
			return response(html, `${origin}/acme-studio`);
		}));
		const detected = detectFromDocument(`${origin}/acme-studio`, new Headers(), '');
		const adapter = resolvePlatform(detected.platform)!;
		const inventory = await adapter.discover(`${origin}/acme-studio`, {}) as DefaultInventory;

		expect(requests.some((url) => url.includes('sitemap') || url.includes('robots'))).toBe(false);
		expect(inventory.urls.map((route) => new URL(route.url).pathname)).toEqual([
			'/acme-studio', '/acme-studio/blogposts', '/acme-studio/contact', '/acme-studio/services',
		]);
		const scope = adapter.routeScope?.(`${origin}/acme-studio`);
		expect(scope).toEqual({ origin, pathPrefixes: ['/acme-studio'] });
		expect(routeInScope(`${origin}/tenant-1`, scope)).toBe(false);
		expect(routeInScope(`${origin}/acme-studio-two`, scope)).toBe(false);
	});

	it('leaves custom domains and lookalike hosts on the whole-origin default', () => {
		for (const url of ['https://acme-studio.example/', 'https://brand.site.evil.test/acme-studio', 'https://elsewhere.test/brand.site/']) {
			const adapter = resolvePlatform(detectFromDocument(url, new Headers(), html).platform)!;
			expect(adapter.routeScope).toBeUndefined();
		}
	});
});
