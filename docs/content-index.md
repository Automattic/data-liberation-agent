# Structured content index

`website/content-index.json` keeps its `data-liberation-agent/content-index/v1`
schema, posts, terms and redirects. Adapters may additionally attach a typed
`product` to a `StructuredContentEntry`. Export projects these portable
`generic/products/v1` rows into an optional top-level `products` array. Product
rows are independent of route coverage: `source_path` is present only when the
product's permalink has an allocated exported route. Product data is not copied
into `posts`.

A platform that keeps categories apart from tags (Squarespace) lists a post's
tags in `terms` and its categories in `categories`. Each category's archive is a
term with `taxonomy: "category"`; a term without `taxonomy` is a tag. A category
and a tag of the same name are two terms with two archives.

The Shopify adapter maps the public catalog's titles, handles, descriptions,
product types, tags and collection titles. Decimal prices come only from variant
evidence; a higher compare-at price becomes regular price and price becomes sale
price. Named options produce variants with explicit attribute labels and slug
keys/values; Title/Default Title is simple. Missing prices or availability,
ambiguous option identities and duplicate combinations omit the row with a
`product_row_omitted` enumeration diagnostic, without dropping its page entry.

## Portable product contract

A product row (`ProductRow` in `src/lib/product-row.ts`) is a published artifact
that static-site-importer reads; its field names do not change. They are not
source-neutral: `regular_price`, `sale_price` and `stock_status` with the values
`instock` and `outofstock` are WooCommerce's product vocabulary. That is a
deliberate choice. The importer turns each row into a WooCommerce product, so
rows use the destination's names, and every source adapter maps its own catalog
into them.

| Field | Meaning |
| --- | --- |
| `name`, `slug`, `description` | Product title, URL handle and description HTML. |
| `category`, `categories`, `category_paths`, `brands`, `tags` | Source taxonomy; `category_paths` are root-to-leaf name trails. |
| `currency` | Optional ISO 4217 code for every price in the row. |
| `regular_price` | Decimal list price, as a string. |
| `sale_price` | Optional decimal sale price, lower than `regular_price`. |
| `sku` | Optional stock-keeping unit. |
| `stock_status` | `instock` or `outofstock`. |
| `variants` | Optional per-option rows with the same price, SKU and stock fields plus `attributes` (`key`, `label`, `value`, `value_label`). |
| `images` | `{ src, alt }` list, primary first; `src` is relative to the website root. |
| `source_path` | Exported route of the product's page, when one was allocated. |

Rows may carry `currency`, an optional ISO 4217 code applying to all prices and
variants in the row. Shopify reads the store currency once per catalog enumeration
from `/cart.js`, falling back to `/meta.json`, through the source request governors.
If neither supplies a valid currency code, rows omit the field and enumeration
reports `product_currency_unavailable`; no default currency is invented.

Product image URLs join the existing capture asset verification and source
request governors. Already verified page images are reused. The acquisition queue
fetches product primaries before galleries and stops starting catalog downloads
once stored catalog bytes reach the portable media budget. This does not stop
acquisition for images referenced by captured pages. When Shopify's catalog
lists a picture on `cdn.shopify.com`, capture tries that address for the original,
even if a page requests the picture first. The store's `/cdn/shop/` URL still
identifies the file for reuse and export, and is the fallback if the CDN download
fails.

Catalog-only images participate in portable media selection, byte limits, hashing
and deduplication. Emitted image sources are relative to the website root, like
every other content-index path, such as `media/beans.svg`. An unavailable or
excluded image is omitted with a `product_image_omitted` export diagnostic; no
remote URL is shipped in its place. For images skipped by the acquisition queue,
the diagnostic names the portable media budget.

Fixture evidence for #2103:

Before: `{"schema":"data-liberation-agent/content-index/v1","posts":[...],"terms":[...],"redirects":[...]}` (no products).

After (excerpt):

```json
{
  "products": [{
    "name": "Coffee",
    "slug": "coffee",
    "description": "<p>Roasted</p>",
    "category": "Coffee",
    "categories": ["Favorites"],
    "tags": ["fresh", "beans"],
    "regular_price": "10.00",
    "sale_price": "8.00",
    "sku": "BEAN",
    "stock_status": "instock",
    "source_path": "/products/coffee/index.html"
  }]
}
```

The browserless catalog regression enumerates products and collections fixtures,
verifies a page image before catalog acquisition, exports the website, and checks
both the index rows and actual localized image files. It requires no Chromium
pass. The contract is documented upstream in Blocks Engine's
[`products.md`](https://github.com/Automattic/blocks-engine/blob/trunk/php-transformer/docs/contracts/products.md#product-rows).
