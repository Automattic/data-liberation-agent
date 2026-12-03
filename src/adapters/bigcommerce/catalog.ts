import * as cheerio from 'cheerio';
import type { CatalogBrand, CatalogCategory, StructuredContentEntry, StructuredContentSource } from '../../platform/types.js';
import type { ProductRow } from '../../lib/product-row.js';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';
import { describesPage, list, object, type JsonLdNode } from '../product-jsonld.js';
import { bigcommerceBlogPost, bigcommerceBlogTag, bigcommerceBlogTagUrl } from './blog.js';
import type { DiagnosticCode } from '../../lib/diagnostics/codes.js';

type Diagnostic = { code: DiagnosticCode; url: string; reason: string };
type Options = Parameters<StructuredContentSource['enumerate']>[1];

const MAX_SITEMAP_PAGES = 100;
const CONCURRENCY = 6;
// Stencil listings honour `?limit=` up to 100 products per page.
const LISTING_LIMIT = 100;
const MAX_LISTING_PAGES = 50;
const decimal = (value: unknown): string | undefined => {
	const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
	return /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text).toFixed(2) : undefined;
};
const clean = (value: string) => value.replace(/\s+/g, ' ').trim();

/** URLs a Stencil store publishes in one of its paginated sitemaps (`products`, `categories`, `news`). */
async function sitemapUrls(origin: string, type: 'products' | 'categories' | 'news', options: Options, diagnostics: Diagnostic[]): Promise<string[]> {
	const urls = new Set<string>();
	for (let page = 1; page <= MAX_SITEMAP_PAGES; page++) {
		const url = `${origin}/xmlsitemap.php?type=${type}&page=${page}`;
		try {
			const response = await safeFetch(url, { governors: options.governors, timeoutMs: 15_000, maxBytes: 16 * 1024 * 1024 });
			// Stencil answers 404 past the last sitemap page.
			if (response.status === 404 && page > 1) break;
			// failure-class: operational
			if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
			const before = urls.size;
			const $ = cheerio.load(response.body.toString('utf8'), { xml: true });
			$('url > loc').each((_, node) => {
				try {
					const loc = new URL($(node).text().trim());
					if (loc.origin === origin) urls.add(loc.href);
				} catch { /* Not a URL. */ }
			});
			if (urls.size === before) break;
		} catch (error) {
			diagnostics.push({ code: `${({ products: 'product', categories: 'category', news: 'blog' } as const)[type]}_sitemap_failed`, url, reason: error instanceof Error ? error.message : 'Sitemap request failed' });
			break;
		}
	}
	return [...urls];
}

function productNode(html: string, pageUrl: string): JsonLdNode | undefined {
	const $ = cheerio.load(html);
	for (const script of $('script[type="application/ld+json"]').toArray()) {
		let data: unknown;
		try { data = JSON.parse($(script).text()); } catch { continue; }
		for (const node of list(data).flatMap(value => object(value) && Array.isArray(value['@graph']) ? value['@graph'] : [value])) {
			if (object(node) && list(node['@type']).includes('Product') && describesPage(node, pageUrl)) return node;
		}
	}
	return undefined;
}

/** The storefront's `BCData.product_attributes`, when the theme prints it. */
function productAttributes(html: string): Record<string, any> | undefined {
	const match = /\bvar\s+BCData\s*=\s*(\{.*?\})\s*;\s*<\/script>/s.exec(html);
	if (!match) return undefined;
	try {
		const attributes = JSON.parse(match[1]!)?.product_attributes;
		return object(attributes) ? attributes : undefined;
	} catch { return undefined; }
}

/**
 * One Stencil product page as a generic/products/v1 row. Fail closed rather
 * than inventing a price or availability. A product with options (a server
 * configurator) is a row at its published price; its options are counted for
 * the caller to report, since a products row has no field for them.
 */
export function bigcommerceProductRow(html: string, pageUrl: string): { row?: ProductRow; brandRoutes?: CatalogBrand[]; title?: string; description?: string; reason?: string; modifiers?: number; options?: number } {
	const node = productNode(html, pageUrl);
	if (!node || typeof node.name !== 'string' || !clean(node.name)) return { reason: 'No Product JSON-LD describes this page' };
	const $ = cheerio.load(html);
	const name = clean(node.name);
	// Optional free-text modifiers (an order note) leave the product simple;
	// choice or required options configure it.
	const options = $('[data-product-option-change] [data-product-attribute]').toArray();
	const modifiers = options.filter(option => ['input-text', 'textarea'].includes($(option).attr('data-product-attribute') ?? '') && !$(option).find('[required]').length);
	const attributes = productAttributes(html);
	const offer = list(node.offers).find(object);
	const price = attributes?.price ?? {};
	const current = decimal(price.without_tax?.value) ?? decimal(offer?.price);
	if (!current) return { title: name, reason: 'Product price is unavailable' };
	const listed = decimal(price.non_sale_price_without_tax?.value) ?? decimal(price.rrp_without_tax?.value);
	const sale = listed && Number(listed) > Number(current);
	const availability = typeof offer?.availability === 'string' ? offer.availability : '';
	const instock = typeof attributes?.instock === 'boolean' ? attributes.instock
		: /InStock|LimitedAvailability|PreOrder|BackOrder/i.test(availability) ? true
			: /OutOfStock|SoldOut|Discontinued/i.test(availability) ? false : undefined;
	if (instock === undefined) return { title: name, reason: 'Product availability is unavailable' };
	const description = ($('#tab-description').first().html() ?? $('[itemprop="description"]').first().html() ?? '').trim()
		|| (typeof node.description === 'string' ? node.description.trim() : '');
	const crumbs = $('.breadcrumbs .breadcrumb').toArray().map(item => clean($(item).text()));
	// Home leads the trail and the product closes it; the crumbs between are
	// the category path, root first, with the leaf preceding the product.
	const trail = crumbs.slice(1, -1).filter(Boolean);
	const category = trail.at(-1);
	const brands = [...new Set(list(node.brand).map(brand => clean(typeof brand === 'string' ? brand : object(brand) && typeof brand.name === 'string' ? brand.name : '')).filter(Boolean))];
	// A brand's JSON-LD url is its storefront listing on this store.
	const brandRoutes = list(node.brand).flatMap(brand => {
		const name = object(brand) && typeof brand.name === 'string' ? clean(brand.name) : '';
		const url = object(brand) && typeof brand.url === 'string' ? URL.parse(brand.url, pageUrl) : null;
		return name && url && url.origin === new URL(pageUrl).origin && url.pathname !== '/' ? [{ name, source_route: url.pathname }] : [];
	});
	const gallery = $('[data-image-gallery-item]').toArray().map(link => $(link).attr('href') ?? '');
	const images = [...new Set([...gallery, ...list(node.image).map(image => typeof image === 'string' ? image : object(image) ? image.url : '')])]
		.filter((src): src is string => typeof src === 'string' && /^https?:\/\//.test(src))
		.map(src => ({ src, alt: name }));
	// The add-to-cart form names the product by the id its cart links carry.
	const sourceId = $('form[data-cart-item-add] input[name="product_id"]').first().val();
	const sku = typeof attributes?.sku === 'string' && attributes.sku.trim() ? attributes.sku.trim() : typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : undefined;
	const currency = [price.without_tax?.currency, offer?.priceCurrency].find((value): value is string => typeof value === 'string' && /^[A-Z]{3}$/.test(value));
	const slug = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() ?? '';
	if (!slug) return { title: name, reason: 'Product URL has no slug' };
	return {
		title: name,
		description,
		modifiers: modifiers.length,
		options: options.length - modifiers.length,
		...(brandRoutes.length ? { brandRoutes } : {}),
		row: {
			name, slug, ...(description ? { description } : {}), ...(currency ? { currency } : {}),
			...(category ? { category, category_paths: [trail] } : {}),
			...(brands.length ? { brands } : {}),
			regular_price: sale ? listed! : current, ...(sale ? { sale_price: current } : {}),
			...(sku ? { sku } : {}), ...(typeof sourceId === 'string' && /^\d+$/.test(sourceId) ? { source_id: sourceId } : {}), stock_status: instock ? 'instock' : 'outofstock',
			...(images.length ? { images } : {}),
		},
	};
}

const runPool = async <T>(items: T[], task: (item: T) => Promise<void>) => {
	let next = 0;
	const worker = async () => { while (next < items.length) await task(items[next++]!); };
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
};

/**
 * Category trails by product path, read from every category listing. A
 * product page's breadcrumb shows one category path; the listings are what
 * enumerate every category a product appears in.
 */
async function listingCategories(origin: string, options: Options, diagnostics: Diagnostic[]): Promise<{ trails: Map<string, string[][]>; categories: CatalogCategory[] }> {
	const trails = new Map<string, string[][]>();
	const categories: CatalogCategory[] = [];
	await runPool(await sitemapUrls(origin, 'categories', options, diagnostics), async categoryUrl => {
		const seen = new Set<string>();
		for (let page = 1; page <= MAX_LISTING_PAGES; page++) {
			const url = new URL(categoryUrl);
			url.searchParams.set('limit', String(LISTING_LIMIT));
			url.searchParams.set('page', String(page));
			let $: cheerio.CheerioAPI;
			try {
				const response = await safeFetch(url.href, { governors: options.governors, timeoutMs: 20_000, maxBytes: 8 * 1024 * 1024 });
				// failure-class: operational
				if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
				$ = cheerio.load(response.body.toString('utf8'));
			} catch (error) {
				diagnostics.push({ code: 'category_listing_failed', url: url.href, reason: error instanceof Error ? error.message : 'Category request failed' });
				return;
			}
			// Home leads a listing's trail and the category itself closes it.
			const trail = $('.breadcrumbs .breadcrumb').toArray().map(item => clean($(item).text())).slice(1).filter(Boolean);
			const before = seen.size;
			$('.card-title a[href]').each((_, link) => {
				try {
					const product = new URL($(link).attr('href') ?? '', url);
					if (product.origin === origin) seen.add(product.pathname);
				} catch { /* Not a URL. */ }
			});
			if (!trail.length) return;
			if (page === 1) categories.push({ path: trail, source_route: new URL(categoryUrl).pathname });
			for (const path of seen) trails.set(path, [...(trails.get(path) ?? []), trail]);
			if (seen.size === before || !$('.pagination-item--next a[href]').length) return;
		}
	});
	return { trails, categories };
}

/** Every published product and blog post, read from the store's sitemaps and each item's server document. */
export async function enumerateBigcommerceContent(sourceUrl: string, options: Options) {
	const origin = new URL(sourceUrl).origin;
	const diagnostics: Diagnostic[] = [];
	const urls = await sitemapUrls(origin, 'products', options, diagnostics);
	const { trails: listed, categories } = await listingCategories(origin, options, diagnostics);
	const entries: StructuredContentEntry[] = [];
	const brands = new Map<string, CatalogBrand>();
	await runPool(urls, async url => {
		try {
			const response = await safeFetch(url, { governors: options.governors, timeoutMs: 20_000, maxBytes: 8 * 1024 * 1024 });
			// failure-class: operational
			if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
			const { row, brandRoutes, title, description, reason, modifiers, options: configured } = bigcommerceProductRow(response.body.toString('utf8'), url);
			if (!row) {
				diagnostics.push({ code: title ? 'product_row_omitted' : 'product_rejected', url, reason: reason ?? 'Unrepresentable product' });
				return;
			}
			// Repeated trails, and trails another one extends (its ancestors), add nothing.
			const paths = new Map([...(row.category_paths ?? []), ...(listed.get(new URL(url).pathname) ?? [])].map(trail => [trail.join('\u0000'), trail]));
			const leaves = [...paths.values()].filter(trail => ![...paths.keys()].some(key => key !== trail.join('\u0000') && key.startsWith(trail.join('\u0000') + '\u0000')));
			if (leaves.length) Object.assign(row, { category: row.category ?? leaves[0]!.at(-1), category_paths: leaves });
			if (modifiers) diagnostics.push({ code: 'product_modifier_not_carried', url, reason: `${modifiers} optional text modifier(s) have no product row field` });
			if (configured) diagnostics.push({ code: 'product_options_not_carried', url, reason: `${configured} product option(s) have no product row field; the row carries the published price` });
			for (const brand of brandRoutes ?? []) brands.set(brand.source_route, brand);
			entries.push({ product: row, permalink: url, slug: row.slug, kind: 'page', title: title!, contentHtml: description ?? '', published: '', updated: '', author: '', terms: [] });
		} catch (error) {
			diagnostics.push({ code: 'product_page_failed', url, reason: error instanceof Error ? error.message : 'Product request failed' });
		}
	});
	// Blog posts are the store's dated content, listed in its news sitemap.
	const posts = await sitemapUrls(origin, 'news', options, diagnostics);
	await runPool(posts, async url => {
		try {
			const response = await safeFetch(url, { governors: options.governors, timeoutMs: 20_000, maxBytes: 8 * 1024 * 1024 });
			// failure-class: operational
			if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
			const entry = bigcommerceBlogPost(response.body.toString('utf8'), url);
			if (entry) entries.push(entry);
			else diagnostics.push({ code: 'blog_post_rejected', url, reason: 'No dated Stencil blog post' });
		} catch (error) {
			diagnostics.push({ code: 'blog_post_failed', url, reason: error instanceof Error ? error.message : 'Blog post request failed' });
		}
	});
	// Concurrent completion order is arbitrary; keep the sitemaps' order.
	const productOrder = new Map(urls.map((url, index) => [url, index]));
	const postOrder = new Map(posts.map((url, index) => [url, urls.length + index]));
	const order = (entry: StructuredContentEntry) => (entry.kind === 'post' ? postOrder : productOrder).get(entry.permalink)!;
	entries.sort((a, b) => order(a) - order(b));
	categories.sort((a, b) => a.source_route.localeCompare(b.source_route));
	return { entries, categories, brands: [...brands.values()].sort((a, b) => a.source_route.localeCompare(b.source_route)), diagnostics };
}

/**
 * Catalog and blog data only: product and post documents still use ordinary
 * acquisition, so no captured page is ever synthesized from an entry.
 */
export const bigcommerceStructuredContent: StructuredContentSource = {
	enumerate: enumerateBigcommerceContent,
	bodyEquivalent: () => false,
	memberDocument: () => undefined,
	termArchiveUrl: bigcommerceBlogTagUrl,
	termName: bigcommerceBlogTag,
	storePages: [
		{ role: 'cart', route: '/cart.php' },
		// `cart.php?action=add&product_id=N` adds product N; removing or updating names a cart item instead.
		{ role: 'add_to_cart', route: '/cart.php', product_parameter: 'product_id' },
		{ role: 'account', route: '/login.php' },
		{ role: 'account', route: '/account.php' },
	],
};
