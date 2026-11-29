import * as cheerio from 'cheerio';
import type { StructuredContentEntry, StructuredContentSource } from '../../platform/types.js';
import type { ProductRow } from '../../lib/product-row.js';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';
import { describesPage, list, object, type JsonLdNode } from '../product-jsonld.js';

type Diagnostic = { code: string; url: string; reason: string };
type Options = Parameters<StructuredContentSource['enumerate']>[1];

const MAX_SITEMAP_PAGES = 100;
const CONCURRENCY = 6;
const decimal = (value: unknown): string | undefined => {
	const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
	return /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text).toFixed(2) : undefined;
};
const clean = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Product URLs a Stencil store publishes in its paginated products sitemap. */
async function productUrls(origin: string, options: Options, diagnostics: Diagnostic[]): Promise<string[]> {
	const urls = new Set<string>();
	for (let page = 1; page <= MAX_SITEMAP_PAGES; page++) {
		const url = `${origin}/xmlsitemap.php?type=products&page=${page}`;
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
			diagnostics.push({ code: 'product_sitemap_failed', url, reason: error instanceof Error ? error.message : 'Sitemap request failed' });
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
 * than inventing a price or availability; option-driven products need
 * variant evidence the server document does not carry.
 */
export function bigcommerceProductRow(html: string, pageUrl: string): { row?: ProductRow; title?: string; description?: string; reason?: string; modifiers?: number } {
	const node = productNode(html, pageUrl);
	if (!node || typeof node.name !== 'string' || !clean(node.name)) return { reason: 'No Product JSON-LD describes this page' };
	const $ = cheerio.load(html);
	const name = clean(node.name);
	// Optional free-text modifiers (an order note) leave the product simple;
	// choice or required options select a variant the document cannot price.
	const options = $('[data-product-option-change] [data-product-attribute]').toArray();
	const modifiers = options.filter(option => ['input-text', 'textarea'].includes($(option).attr('data-product-attribute') ?? '') && !$(option).find('[required]').length);
	if (modifiers.length !== options.length) return { title: name, reason: 'Product options need variant evidence' };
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
	// Home leads the trail and the product closes it. Every crumb between is a
	// category holding the product, so ancestor listings carry it too; the leaf
	// precedes the product.
	const trail = [...new Set(crumbs.slice(1, -1).filter(Boolean))];
	const category = trail.at(-1);
	const brands = [...new Set(list(node.brand).map(brand => clean(typeof brand === 'string' ? brand : object(brand) && typeof brand.name === 'string' ? brand.name : '')).filter(Boolean))];
	const gallery = $('[data-image-gallery-item]').toArray().map(link => $(link).attr('href') ?? '');
	const images = [...new Set([...gallery, ...list(node.image).map(image => typeof image === 'string' ? image : object(image) ? image.url : '')])]
		.filter((src): src is string => typeof src === 'string' && /^https?:\/\//.test(src))
		.map(src => ({ src, alt: name }));
	const sku = typeof attributes?.sku === 'string' && attributes.sku.trim() ? attributes.sku.trim() : typeof node.sku === 'string' && node.sku.trim() ? node.sku.trim() : undefined;
	const currency = [price.without_tax?.currency, offer?.priceCurrency].find((value): value is string => typeof value === 'string' && /^[A-Z]{3}$/.test(value));
	const slug = new URL(pageUrl).pathname.split('/').filter(Boolean).pop() ?? '';
	if (!slug) return { title: name, reason: 'Product URL has no slug' };
	return {
		title: name,
		description,
		modifiers: modifiers.length,
		row: {
			name, slug, ...(description ? { description } : {}), ...(currency ? { currency } : {}),
			...(category ? { category, categories: trail } : {}),
			...(brands.length ? { brands } : {}),
			regular_price: sale ? listed! : current, ...(sale ? { sale_price: current } : {}),
			...(sku ? { sku } : {}), stock_status: instock ? 'instock' : 'outofstock',
			...(images.length ? { images } : {}),
		},
	};
}

/** Every published product, read from the products sitemap and each product's server document. */
export async function enumerateBigcommerceProducts(sourceUrl: string, options: Options) {
	const origin = new URL(sourceUrl).origin;
	const diagnostics: Diagnostic[] = [];
	const urls = await productUrls(origin, options, diagnostics);
	const entries: StructuredContentEntry[] = [];
	let next = 0;
	const worker = async () => {
		while (next < urls.length) {
			const url = urls[next++]!;
			try {
				const response = await safeFetch(url, { governors: options.governors, timeoutMs: 20_000, maxBytes: 8 * 1024 * 1024 });
				// failure-class: operational
				if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
				const { row, title, description, reason, modifiers } = bigcommerceProductRow(response.body.toString('utf8'), url);
				if (!row) {
					diagnostics.push({ code: title ? 'product_row_omitted' : 'product_rejected', url, reason: reason ?? 'Unrepresentable product' });
					continue;
				}
				if (modifiers) diagnostics.push({ code: 'product_modifier_not_carried', url, reason: `${modifiers} optional text modifier(s) have no product row field` });
				entries.push({ product: row, permalink: url, slug: row.slug, kind: 'page', title: title!, contentHtml: description ?? '', published: '', updated: '', author: '', terms: [] });
			} catch (error) {
				diagnostics.push({ code: 'product_page_failed', url, reason: error instanceof Error ? error.message : 'Product request failed' });
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, urls.length) }, worker));
	// Concurrent completion order is arbitrary; keep the sitemap's order.
	const order = new Map(urls.map((url, index) => [url, index]));
	entries.sort((a, b) => order.get(a.permalink)! - order.get(b.permalink)!);
	return { entries, diagnostics };
}

/**
 * Catalog data only: product documents still use ordinary acquisition, so
 * no captured page is ever synthesized from an entry.
 */
export const bigcommerceStructuredContent: StructuredContentSource = {
	enumerate: enumerateBigcommerceProducts,
	bodyEquivalent: () => false,
	memberDocument: () => undefined,
	termArchiveUrl: (_term, url) => url,
	termName: () => undefined,
};
