import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bigcommerceStructuredContent, enumerateBigcommerceContent } from './catalog.js';
import { SourceRequestGovernors } from '../../lib/source-request-governor.js';
import { exportWebsiteCapture } from '../../lib/capture-export.js';

afterEach(() => vi.unstubAllGlobals());

const source = 'https://store.example/';
// Stencil product document: JSON-LD offer, BCData attributes, breadcrumbs, gallery and description tab.
const page = (slug: string, { name, price, bc, availability, options = '' }: { name: string; price: string; bc?: object; availability: string; options?: string }) => `<!doctype html><html><head><title>${name}</title>
<script type="application/ld+json">{"@context":"https://schema.org/","@type":"Product","name":"${name}  ","url":"${source}shop/${slug}/","description":"flat text","brand":{"@type":"Brand","url":"${source}apc/","name":" APC "},
"image":"https://cdn.store.example/1280/${slug}.jpg","offers":{"@type":"Offer","priceCurrency":"USD","price":"${price}","availability":"https://schema.org/${availability}","url":"${source}shop/${slug}/"}}</script>
${bc ? `<script type="text/javascript"> var BCData = ${JSON.stringify({ product_attributes: bc })}; </script>` : ''}
</head><body><ol class="breadcrumbs"><li class="breadcrumb"><a href="/">Home</a></li><li class="breadcrumb"><a href="/shop/">Shop</a></li>
<li class="breadcrumb"><a href="/shop/power/">Power Supplies</a></li><li class="breadcrumb is-active">${name}</li></ol>
<a data-image-gallery-item href="https://cdn.store.example/1280/${slug}.jpg"></a><a data-image-gallery-item href="https://cdn.store.example/1280/${slug}-back.jpg"></a>
<form data-cart-item-add><input type="hidden" name="product_id" value="${slug.length}"><div data-product-option-change>${options}</div></form>
<div class="tab-content is-active" id="tab-description"><ul><li>Wattage=750W</li></ul><p>Refurbished.</p></div></body></html>`;

// Stencil blog post document: dated header, author byline, body and tag list.
const post = `<!doctype html><html><head><title>Reset</title><meta property="og:image" content="https://cdn.store.example/blog/reset.jpg"></head><body>
<article class="blog"><div class="blog-post-body"><header class="blog-header"><h1 class="blog-title"><a href="${source}blog/reset/"> Reset the controller </a></h1>
<p class="blog-date">Posted by Ann Lee, Technician on 21st Jan 2020</p></header><div class="blog-post"><p>Hold the button.</p></div>
<ul class="tags"><li class="tag"><a href="${source}blog/tag/tech+tip">#tech tip</a></li><li class="tag"><a href="${source}blog/tag/%23Dell">##Dell</a></li></ul></div></article></body></html>`;

it('reads every sitemap product into catalog rows with description, price, stock, breadcrumb and listing categories and gallery', async () => {
	const pages: Record<string, string> = {
		'/shop/psu-750/': page('psu-750', { name: 'PSU 750W', price: '81', availability: 'InStock',
			bc: { sku: 'PSU-750', instock: true, price: { without_tax: { value: 81, currency: 'USD' }, non_sale_price_without_tax: { value: 99 } } } }),
		'/shop/psu-495/': page('psu-495', { name: 'PSU 495W', price: '40.5', availability: 'OutOfStock' }),
		'/shop/ram-kit/': page('ram-kit', { name: 'RAM kit', price: '10', availability: 'InStock', options: '<div data-product-attribute="set-select"><select required></select></div>' }),
		'/shop/board/': page('board', { name: 'System board', price: '25', availability: 'InStock', options: '<div data-product-attribute="input-text"><input type="text"></div>' }),
		'/blog/reset/': post,
	};
	vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
		const url = new URL(String(input));
		// The news sitemap lists blog posts; a product listed there is not one.
		const sitemap = { categories: ['/shop/servers/', '/shop/'], news: ['/blog/reset/', '/shop/board/'] }[url.searchParams.get('type') as string] ?? Object.keys(pages).filter(path => path.startsWith('/shop/'));
		if (url.pathname === '/xmlsitemap.php') return url.searchParams.get('page') === '1'
			? new Response(`<urlset>${sitemap.map(path => `<url><loc>${source.slice(0, -1)}${path}</loc></url>`).join('')}<url><loc>https://other.example/x/</loc></url></urlset>`, { headers: { 'Content-Type': 'text/xml' } })
			: new Response('', { status: 404 });
		// A listing enumerates members a product's one breadcrumb path omits, across its pages.
		if (url.pathname === '/shop/' && url.searchParams.get('limit') === '100') return new Response(`<ol class="breadcrumbs"><li class="breadcrumb"><a href="/">Home</a></li><li class="breadcrumb is-active">Shop</li></ol>
<h4 class="card-title"><a href="${source}shop/psu-750/">psu</a></h4>`, { headers: { 'Content-Type': 'text/html' } });
		if (url.pathname === '/shop/servers/' && url.searchParams.get('limit') === '100') {
			const [slug, next] = url.searchParams.get('page') === '1' ? ['psu-495', '<li class="pagination-item pagination-item--next"><a href="?page=2">Next</a></li>'] : ['board', ''];
			return new Response(`<ol class="breadcrumbs"><li class="breadcrumb"><a href="/">Home</a></li><li class="breadcrumb"><a href="/shop/">Shop</a></li><li class="breadcrumb is-active">Servers</li></ol>
<h4 class="card-title"><a href="${source}shop/${slug}/">${slug}</a></h4><ul class="pagination-list">${next}</ul>`, { headers: { 'Content-Type': 'text/html' } });
		}
		return pages[url.pathname] ? new Response(pages[url.pathname], { headers: { 'Content-Type': 'text/html' } }) : new Response('', { status: 404 });
	}));
	const result = await enumerateBigcommerceContent(source, { governors: new SourceRequestGovernors() });
	expect(result.diagnostics).toEqual(expect.arrayContaining([
		expect.objectContaining({ code: 'product_options_not_carried', url: `${source}shop/ram-kit/` }),
		expect.objectContaining({ code: 'product_modifier_not_carried', url: `${source}shop/board/` }),
	]));
	expect(result.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'blog_post_rejected', url: `${source}shop/board/` })]));
	expect(result.diagnostics).toHaveLength(3);
	// A configurator lists at its published price; its options are reported.
	expect(result.entries.map(entry => entry.slug)).toEqual(['psu-750', 'psu-495', 'ram-kit', 'board', 'reset']);
	expect(result.entries[2]!.product).toMatchObject({ slug: 'ram-kit', regular_price: '10.00', stock_status: 'instock' });

	mkdirSync('.tmp-test', { recursive: true });
	const directory = mkdtempSync(join(process.cwd(), '.tmp-test/bigcommerce-catalog-'));
	try {
		for (const folder of ['html', 'screenshots', 'resources']) mkdirSync(join(directory, folder));
		writeFileSync(join(directory, 'html/home.html'), '<!doctype html><html><head><title>Store</title></head><body>Store</body></html>');
		writeFileSync(join(directory, 'html/reset.html'), post);
		writeFileSync(join(directory, 'screenshots/manifest.json'), JSON.stringify({ version: 1, entries: { [source]: { html: 'html/home.html' }, [`${source}blog/reset/`]: { html: 'html/reset.html' } } }));
		exportWebsiteCapture({ outputDir: directory, sourceUrl: source, platform: 'bigcommerce', summary: {}, failures: [], structuredContent: { source: bigcommerceStructuredContent, entries: result.entries, categories: result.categories, brands: result.brands } });
		const { products, product_categories, product_brands, posts } = JSON.parse(readFileSync(join(directory, 'website/content-index.json'), 'utf8'));
		// A captured blog post is a dated post with its byline and tags; tag archives round-trip their source URLs.
		expect(posts).toEqual([expect.objectContaining({ permalink: `${source}blog/reset/`, slug: 'reset', kind: 'post', title: 'Reset the controller', published: '2020-01-21', author: 'Ann Lee, Technician', terms: ['tech tip', '#Dell'], image: 'https://cdn.store.example/blog/reset.jpg' })]);
		expect(bigcommerceStructuredContent.termArchiveUrl('tech tip', `${source}blog/reset/`)).toBe(`${source}blog/tag/tech+tip`);
		expect(bigcommerceStructuredContent.termName(`${source}blog/tag/%23Dell`)).toBe('#Dell');
		expect(products[0]).toMatchObject({ name: 'PSU 750W', slug: 'psu-750', description: '<ul><li>Wattage=750W</li></ul><p>Refurbished.</p>', currency: 'USD',
			category: 'Power Supplies', category_paths: [['Shop', 'Power Supplies']], brands: ['APC'], regular_price: '99.00', sale_price: '81.00', sku: 'PSU-750', source_id: '7', stock_status: 'instock' });
		// Uncaptured products still carry their storefront route for link resolution.
		expect(products[1]).toMatchObject({ slug: 'psu-495', regular_price: '40.50', stock_status: 'outofstock', source_route: '/shop/psu-495/',
			category: 'Power Supplies', category_paths: [['Shop', 'Power Supplies'], ['Shop', 'Servers']] });
		expect(products[3]).toMatchObject({ slug: 'board', category_paths: [['Shop', 'Power Supplies'], ['Shop', 'Servers']] });
		// The root listing's trail is already the start of the product's own path.
		expect(products[0].category_paths).toEqual([['Shop', 'Power Supplies']]);
		// Every listed category keeps its storefront route, captured or not.
		expect(product_categories).toEqual([{ path: ['Shop'], source_route: '/shop/' }, { path: ['Shop', 'Servers'], source_route: '/shop/servers/' }]);
		// Each brand keeps its storefront listing route from the product JSON-LD.
		expect(product_brands).toEqual([{ name: 'APC', source_route: '/apc/' }]);
		expect(products[1]).not.toHaveProperty('sale_price');
		expect(products[1]).not.toHaveProperty('sku');
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
