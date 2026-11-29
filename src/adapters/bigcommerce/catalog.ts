import * as cheerio from 'cheerio';
import type { StructuredContentEntry, StructuredContentSource } from '../../platform/types.js';
import type { ProductOption, ProductRow } from '../../lib/product-row.js';
import { safeFetch } from '../../lib/media-fetch/safe-fetch.js';
import { describesPage, list, object, type JsonLdNode } from '../product-jsonld.js';

type Diagnostic = { code: string; url: string; reason: string };
type Options = Parameters<StructuredContentSource['enumerate']>[1];

const MAX_SITEMAP_PAGES = 100;
const CONCURRENCY = 6;
/** Bounds the per-choice price requests one configurable product may spend. */
const MAX_PRICED_CHOICES = 1000;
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

type OptionForm = { options: ProductOption[]; modifiers: number; productId?: string };
const CHOICE_KINDS = ['set-select', 'set-radio', 'set-rectangle', 'swatch'];

/**
 * The Stencil option form: choice options (unpriced until the storefront
 * prices each choice) and optional free-text modifiers, which leave the
 * product simple. Any other field fails closed with a reason.
 */
function optionForm($: cheerio.CheerioAPI): OptionForm | { reason: string } {
	const options: ProductOption[] = [];
	let modifiers = 0;
	for (const field of $('[data-product-option-change] [data-product-attribute]').toArray()) {
		const $field = $(field);
		const kind = $field.attr('data-product-attribute') ?? '';
		const required = $field.find('[required]').length > 0;
		if (['input-text', 'textarea'].includes(kind) && !required) {
			modifiers++;
			continue;
		}
		const key = /^attribute\[(\d+)\]$/.exec($field.find('[name^="attribute["]').first().attr('name') ?? '')?.[1];
		const choices = $field.find('[data-product-attribute-value]').toArray().map(choice => {
			const $choice = $(choice);
			const value = $choice.attr('data-product-attribute-value') ?? '';
			const control = choice.tagName === 'option' ? $choice : $field.find(`input[value="${value}"]`);
			return { key: value, label: clean($choice.text()) || clean($choice.find('[title]').attr('title') ?? ''), price_delta: '0.00', ...(control.is('[data-default]') ? { default: true as const } : {}) };
		});
		if (!CHOICE_KINDS.includes(kind) || !key || !choices.length || choices.some(choice => !/^\d+$/.test(choice.key) || !choice.label)) {
			return { reason: 'Product options need variant evidence' };
		}
		const $label = $field.find('label').first().clone();
		$label.find('small').remove();
		options.push({ key, label: clean($label.text()).replace(/:+$/, ''), required, choices });
	}
	return { options, modifiers, productId: $('input[name="product_id"]').attr('value') };
}

/**
 * Prices every choice through the storefront's own price endpoint, one
 * non-default choice at a time against the default configuration. Option
 * labels are merchant text and their bracketed amounts disagree with the
 * price the store charges, so only the endpoint's price is evidence. A
 * choice that selects a different variant is a variant option, not a
 * modifier, and stays unrepresented.
 */
async function priceOptions(origin: string, productId: string, options: ProductOption[], governors: Options['governors']): Promise<ProductOption[] | string> {
	const quote = async (selection?: [string, string]) => {
		const query = new URLSearchParams({ action: 'add', product_id: productId });
		if (selection) query.set(`attribute[${selection[0]}]`, selection[1]);
		const response = await safeFetch(`${origin}/remote/v1/product-attributes/${productId}?${query}`, { governors, timeoutMs: 20_000, maxBytes: 1024 * 1024, headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' } });
		// failure-class: operational
		if (response.status !== 200) throw new Error(`Option price HTTP ${response.status}`);
		const data = JSON.parse(response.body.toString('utf8'))?.data;
		const price = decimal(data?.price?.without_tax?.value);
		// failure-class: operational
		if (!price) throw new Error('Option price is unavailable');
		return { cents: Math.round(Number(price) * 100), variant: data?.v3_variant_id ?? null, sku: data?.sku ?? null };
	};
	const pending = options.flatMap(option => option.choices.filter(choice => !choice.default).map(choice => ({ option, choice })));
	if (pending.length > MAX_PRICED_CHOICES) return `Product options exceed ${MAX_PRICED_CHOICES} priced choices`;
	const base = await quote();
	let variantChoice = false;
	let next = 0;
	const worker = async () => {
		while (next < pending.length && !variantChoice) {
			const { option, choice } = pending[next++]!;
			const quoted = await quote([option.key, choice.key]);
			if (quoted.variant !== base.variant || quoted.sku !== base.sku) variantChoice = true;
			choice.price_delta = ((quoted.cents - base.cents) / 100).toFixed(2);
		}
	};
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));
	return variantChoice ? 'Product variant options need variant rows' : options;
}

/**
 * One Stencil product page as a generic/products/v1 row. Fail closed rather
 * than inventing a price or availability; choice options come back unpriced
 * with the product id the storefront prices them by.
 */
export function bigcommerceProductRow(html: string, pageUrl: string): { row?: ProductRow; title?: string; description?: string; reason?: string; modifiers?: number; productId?: string } {
	const node = productNode(html, pageUrl);
	if (!node || typeof node.name !== 'string' || !clean(node.name)) return { reason: 'No Product JSON-LD describes this page' };
	const $ = cheerio.load(html);
	const name = clean(node.name);
	const form = optionForm($);
	if ('reason' in form) return { title: name, reason: form.reason };
	if (form.options.length && !form.productId) return { title: name, reason: 'Product options need variant evidence' };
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
	// Home leads the trail and the product closes it; the leaf category precedes the product.
	const category = crumbs.length >= 3 ? crumbs[crumbs.length - 2] : undefined;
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
		modifiers: form.modifiers,
		...(form.options.length ? { productId: form.productId } : {}),
		row: {
			name, slug, ...(description ? { description } : {}), ...(currency ? { currency } : {}),
			...(category ? { category, categories: [category] } : {}),
			...(brands.length ? { brands } : {}),
			regular_price: sale ? listed! : current, ...(sale ? { sale_price: current } : {}),
			...(sku ? { sku } : {}), stock_status: instock ? 'instock' : 'outofstock',
			...(images.length ? { images } : {}),
			...(form.options.length ? { options: form.options } : {}),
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
				const { row, title, description, reason, modifiers, productId } = bigcommerceProductRow(response.body.toString('utf8'), url);
				if (!row) {
					diagnostics.push({ code: title ? 'product_row_omitted' : 'product_rejected', url, reason: reason ?? 'Unrepresentable product' });
					continue;
				}
				if (row.options) {
					const priced = await priceOptions(origin, productId!, row.options, options.governors);
					if (typeof priced === 'string') {
						diagnostics.push({ code: 'product_row_omitted', url, reason: priced });
						continue;
					}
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
