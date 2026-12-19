import * as cheerio from 'cheerio';
import type {
	HttpAcquisitionProfile,
	HttpDocumentContext,
	PreparedHttpDocument,
	RuntimeRegionRequirement,
} from '../../platform/acquisition.js';

/** Server HTML remains authoritative; observation supplies declared runtime surfaces. */
export function prepareShopifyDocument(html: string, context: HttpDocumentContext): PreparedHttpDocument | undefined {
	const $ = cheerio.load(html);
	const refuse = (rule: string): undefined => context.refuse?.(rule);
	const runtime = $('script:not([src])')
		.map((_, element) => $(element).text())
		.get()
		.join('\n');
	if (!/\bShopify\.shop\s*=\s*["'][^"']+\.myshopify\.com["']/.test(runtime)) return refuse('no Shopify.shop in an inline script');
	const theme = /\bShopify\.theme\s*=\s*(\{[^;]*?\})\s*;/.exec(runtime)?.[1];
	let brooklyn = false;
	try {
		brooklyn = !!theme && JSON.parse(theme).schema_name === 'Brooklyn';
	} catch {
		/* Dawn-family admission uses server markup, not theme metadata. */
	}
	const notDawn = brooklyn ? undefined : missingDawnProductContent($);
	if (notDawn) return refuse(notDawn);
	const dawn = !brooklyn;
	const family = dawn ? 'Dawn' : 'Brooklyn';
	const classes = ($('body').attr('class') ?? '').split(/\s+/);
	const kind = dawn ? 'product' : ['page', 'index', 'collection', 'product'].find((kind) => classes.includes(`template-${kind}`));
	if (!kind) return refuse('no supported Brooklyn template class on body');
	if (kind === 'index' && !mainSection($, '[data-section-type="slideshow-section"]')) return refuse('no Brooklyn slideshow section in main');
	if (kind === 'collection' && !mainSection($, '#CollectionSection')) return refuse('no Brooklyn #CollectionSection in main');
	if (brooklyn && kind === 'product' && (!mainSection($, '.product-single__photos') || !mainSection($, '.product-single__meta')))
		return refuse('no Brooklyn .product-single__photos and .product-single__meta in main');
	if (!$('[id^="shopify-section-"]').length) return refuse('no Shopify section');
	if ($('main').length !== 1) return refuse('not exactly one main');
	const main = $('main');
	const content = main.clone().find('script,style,template,noscript').remove().end();
	if (!content.text().trim() || !content.find('h1,h2').length) return refuse('no text and h1 or h2 in main');
	if (main.find('canvas,iframe,object,embed').length) return refuse('canvas, iframe, object or embed in main');
	let unsupportedImage = false;
	$('main img[data-src]').each((_, element) => {
		const node = $(element),
			template = node.attr('data-src')!;
		let url: URL;
		try {
			url = new URL(template, context.finalUrl);
		} catch {
			unsupportedImage = true;
			return;
		}
		if (
			!(
				(url.origin === new URL(context.finalUrl).origin && url.pathname.startsWith('/cdn/shop/')) ||
				(url.hostname === 'cdn.shopify.com' && url.pathname.startsWith('/s/files/'))
			)
		) {
			unsupportedImage = true;
			return;
		}
		let declared: unknown;
		try {
			declared = JSON.parse(node.attr('data-widths') ?? 'null');
		} catch {
			unsupportedImage = true;
			return;
		}
		const widths = Array.isArray(declared)
			? (declared.filter(
					(width: unknown) => Number.isSafeInteger(width) && Number(width) > 0 && Number(width) <= 4096
				) as number[])
			: [];
		if (template.includes('{width}') && !widths.length) {
			unsupportedImage = true;
			return;
		}
		if (!node.attr('src')) node.attr('src', template.replace('{width}', String(Math.max(...widths))));
	});
	if (unsupportedImage) return refuse('lazy image in main without a Shopify CDN URL and usable widths');
	const canonical = $('link[rel="canonical"]').first().attr('href');
	try {
		if (!canonical || new URL(canonical, context.finalUrl).href !== new URL(context.finalUrl).href) return refuse('canonical link is missing or names another URL');
	} catch {
		return refuse('canonical link is not a URL');
	}

	$('script').each((_, element) => {
		const node = $(element);
		const type = (node.attr('type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
		if (!node.attr('src') && ['application/ld+json', 'application/json'].includes(type)) {
			try {
				const value: unknown = JSON.parse(node.text());
				if (value !== null && typeof value === 'object') {
					node.text(JSON.stringify(value).replace(/</g, '\\u003c'));
					return;
				}
			} catch {
				/* Invalid data scripts cannot supply inert evidence. */
			}
		}
		node.remove();
	});
	$('*').each((_, element) => {
		if ('attribs' in element)
			for (const name of Object.keys(element.attribs)) if (/^on/i.test(name)) $(element).removeAttr(name);
	});
	const regions: RuntimeRegionRequirement[] = [
		{ selector: 'html', projection: 'attributes', reason: `${family} JS/no-JS document presentation state.` },
		{ selector: 'body', projection: 'attributes', reason: `${family} route and drawer baseline state.` },
	];
	const add = (selector: string, reason: string) => {
		if ($(selector).length) regions.push({ selector, reason, projection: 'subtree' });
	};
	add(
		dawn ? 'header' : '#shopify-section-header',
		`${family} header initial presentation, mobile drawer, search and cart baseline; backend interactions remain unverified.`
	);
	if (kind === 'index')
		$('main .shopify-section').each((_, element) => {
			const node = $(element),
				id = node.attr('id');
			if (id && /^[A-Za-z0-9_-]+$/.test(id) && node.find('.lazyload,[data-section-type="slideshow-section"]').length)
				add(`#${id}`, 'Brooklyn source-owned lazy/slideshow section and initial slide state.');
		});
	if (kind === 'collection') {
		regions.push({
			selector: '.grid-product__image-wrapper', projection: 'subtree', retainSourceAttributes: ['style'],
			reason: 'Brooklyn observed image/label state inside the acquired responsive card geometry; runtime equal-height rounding remains unverified.',
		});
		add('.grid-product__meta', 'Brooklyn observed product title, review badge and initial price presentation.');
		add('#sort-by', 'Actual initial collection sort selection; sort navigation is unverified.');
	}
	if (kind === 'product') {
		add(dawn ? 'product-info media-gallery' : '.product-single__photos', `${family} initial gallery structure and observed image renditions.`);
		add(dawn ? 'product-info .product__info-container' : '.product-single__meta', `${family} initial variant/price/app presentation; purchasing backend is unverified.`);
		add('#judgeme_product_reviews', 'Route-owned Judge.me initial review display; review submission is unverified.');
		add(
			'#shopify-section-product-recommendations',
			'Route-owned asynchronous recommendations; no reuse across products.'
		);
	}
	if ($('form[action]').length)
		regions.push({
			selector: 'form[action]',
			reason: 'Shopify forms require a backend; submission and validation remain unverified.',
		});
	return {
		html: $.html(),
		browserRegions: regions,
		metadata: {
			document: dawn ? 'shopify-dawn-server-rendered' : 'shopify-brooklyn-server-rendered',
			kind,
			title: $('head > title').first().text().trim(),
			canonical,
			preparation: 'scripts-removed,inert-json-retained,event-handlers-removed',
			rendering: 'unverified',
			assets: 'not-localized',
			interactions: 'unverified',
			variant: context.variant,
		},
	};
}

export const shopifyAcquisition: HttpAcquisitionProfile = {
	id: 'shopify',
	exportVariants: { desktop: 'desktop', mobile: 'mobile' },
	prepareRuntimeRegions: prepareShopifyRuntime,
	projectRuntimeRegions: async (page, context) => {
		if (!await page.locator('body.template-index .hero-slideshow').count()) return undefined;
		const { learnAndApplyFluidGeometry } = await import('../../lib/screenshot/fluid-capture.js');
		const learning = await learnAndApplyFluidGeometry(page, {
			document: context.variant === 'mobile' ? 'mobile' : 'desktop',
			widths: [390, 601, 768, 769, 1024, 1440], settleMs: 150,
			prepareViewport: pauseShopifySlides,
			learnRelativeOffsets: true,
		});
		await pauseShopifySlides(page);
		return { primitive: 'fluid-capture', sampling: 'source-runtime-resize', learning };
	},
	variants: [
		{
			id: 'desktop',
			headers: {
				'User-Agent':
					'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			},
		},
		{
			id: 'mobile',
			headers: {
				'User-Agent':
					'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
			},
		},
	],
	prepare: prepareShopifyDocument,
};

/** Dawn's sections/main-product.liquid and snippets/product-media-gallery.liquid:
 * https://github.com/Shopify/dawn/tree/main
 * Require populated server content in the same product, not just custom-element shells.
 * Returns the rule that failed, or undefined for a Dawn product.
 */
function missingDawnProductContent($: cheerio.CheerioAPI): string | undefined {
	const product = $('main product-info');
	if (product.length !== 1) return 'theme is not Brooklyn and main does not have exactly one Dawn product-info';
	const content = product.clone().find('script,style,template,noscript').remove().end();
	if (!content.find('.product__info-container h1').toArray().some((node) => $(node).text().trim()))
		return 'no Dawn .product__info-container h1 text in main product-info';
	if (!content.find('media-gallery').length) return 'no Dawn media-gallery in main product-info';
	if (!content.find('media-gallery .product__media-list img[src]').toArray().some((node) => $(node).attr('src')?.trim()))
		return 'no image in the Dawn media-gallery .product__media-list';
	return undefined;
}

function mainSection($: cheerio.CheerioAPI, selector: string): boolean {
	return $('main').find(selector).length > 0;
}

/** Shopify's closed wallet shadow root sizes its slotted light-DOM wrapper.
 * Preserve that measured box in the declared product subtree; checkout remains
 * an unresolved backend surface, not a reconstructed payment control.
 */
export async function preserveShopifyWalletPresentation(page: import('playwright').Page): Promise<void> {
	await page.evaluate(() => {
		for (const host of document.querySelectorAll('shopify-paypal-button')) {
			const wrapper = host.querySelector(':scope > div');
			if (!(wrapper instanceof HTMLElement) || wrapper.tagName !== 'DIV') continue;
			const height = host.getBoundingClientRect().height;
			if (height > 0 && Math.abs(wrapper.getBoundingClientRect().height - height) < 0.5) {
				wrapper.style.height = `${height}px`;
				wrapper.style.boxSizing = 'border-box';
			}
		}
	});
}

export async function pauseShopifySlides(page: import('playwright').Page): Promise<void> {
	await page.evaluate(() => {
		// Brooklyn ships Slick's direct jQuery methods. Calling slick('slickPause')
		// on this version returns the collection without pausing its timer.
		const jq = (window as unknown as { jQuery?: (node: Element) => { slickPause: () => void } }).jQuery;
		const sliders = document.querySelectorAll('.slick-initialized');
		if (sliders.length && !jq) throw new Error('Brooklyn slide runtime is unavailable');
		if (jq) for (const slider of sliders) {
			const instance = jq(slider);
			if (typeof instance.slickPause !== 'function') throw new Error('Brooklyn slide pause API is unavailable');
			instance.slickPause();
		}
	});
}

async function prepareShopifyRuntime(page: import('playwright').Page): Promise<void> {
	const { triggerLazyLoad, waitForFonts, settleDocument, dismissOverlays } = await import(
		'../../lib/screenshot/page-helpers.js'
	);
	await page.waitForFunction(() => document.documentElement.classList.contains('supports-js') ||
		(document.documentElement.classList.contains('js') && !!document.querySelector('main product-info .product__info-container')), undefined, {
		timeout: 10000,
	});
	await page.waitForFunction(
		() =>
			[...document.querySelectorAll('.hero-slideshow')].every((node) => node.classList.contains('slick-initialized')) &&
			(innerWidth >= 591 ||
				!document.querySelector('.product-single__photos') ||
				document.querySelector('.product-single__photos.slick-initialized')),
		undefined,
		{ timeout: 10000 }
	);
	await pauseShopifySlides(page);
	await dismissOverlays(page);
	await triggerLazyLoad(page);
	await page.waitForFunction(
		() =>
			(!document.querySelector('#judgeme_product_reviews') ||
				!!document.querySelector('#judgeme_product_reviews .jdgm-rev-widg')) &&
			(!document.querySelector('[data-section-type="product-recommendations"]') ||
				!!document.querySelector('[data-section-type="product-recommendations"] a[href*="/products/"]')),
		undefined,
		{ timeout: 10000 }
	);
	await page.waitForFunction(
		() =>
			[...document.images].every((image) => {
				const box = image.getBoundingClientRect(),
					style = getComputedStyle(image);
				return (
					box.width <= 0 || box.height <= 0 || style.visibility === 'hidden' || style.opacity === '0' || image.complete
				);
			}),
		undefined,
		{ timeout: 10000 }
	);
	await waitForFonts(page);
	await settleDocument(page, 'shopify-runtime', { quietMs: 500, timeoutMs: 3000 });
	// Wallet markup can mount after the product's editorial/images baseline.
	// A missing backend stays unresolved without discarding the valid parent.
	await page.waitForFunction(() => [...document.querySelectorAll('shopify-paypal-button')].every(host => {
		const wrapper = host.querySelector(':scope > div');
		return wrapper instanceof HTMLElement && host.getBoundingClientRect().height > 0 &&
			Math.abs(wrapper.getBoundingClientRect().height - host.getBoundingClientRect().height) < 0.5;
	}), undefined, { timeout: 5000 }).catch(() => undefined);
	await preserveShopifyWalletPresentation(page);
	await page.evaluate(() => window.scrollTo(0, 0));
	await pauseShopifySlides(page);
}
