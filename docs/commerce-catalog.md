# Source commerce catalog

A capture writes `commerce-catalog.json` beside `capture-receipt.json`
(`<capture-root>/<host>/commerce-catalog.json`) when the source shows products
or a commerce platform was detected. It records what the source sells, one
normalised record per product, so an importer's commerce scorecard (Static Site
Importer) can grade catalog fidelity. The code lives in `src/lib/commerce-catalog/`.

Both acquisition modes write it through the same builder. Browser capture reads
the documents it serialized; HTTP acquisition (`--acquisition http`) reads the
raw server HTML each acquired route answered with (before the platform profile
prepared it, since preparation may drop the scripts JSON-LD lives in). Both then
query the same catalog endpoints.

```json
{
  "schema": "data-liberation/commerce-catalog/v1",
  "platform": "shopify|woocommerce|bigcommerce|generic",
  "extractors_used": ["json-ld", "microdata", "shopify-json", "woocommerce-store-api", "cards"],
  "complete": true,
  "product_count": 12,
  "omissions": [{ "reason": "…", "detail": "…" }],
  "products": [{
    "source_url": "https://…/products/x", "name": "…", "slug": "x",
    "price": "19.00", "sale_price": null, "regular_price": "19.00", "currency": "MXN",
    "sku": null, "images": ["https://…"], "categories": ["…"],
    "variants": [{ "name": "…", "options": { "Size": "M" }, "price": "19.00", "sku": null, "available": true }],
    "description": "plain text", "available": true,
    "evidence": { "extractor": "json-ld", "locator": "…" }
  }]
}
```

- Prices are two-place decimal strings with no currency symbol. `price` is the
  current selling price, `regular_price` the list price, and `sale_price` is set
  (to `price`) only when the product is on sale. `currency` is an ISO 4217 code
  or null when the source does not name one.
- `available` is null when the source does not say. `description` is plain text.
- `complete` is true only when an extractor enumerated the whole catalog
  (Shopify's `/products.json` or WooCommerce's Store API paginated to its
  end). A catalog read from
  captured pages is a sample: `complete: false` with a
  `sampled_from_captured_pages` omission.
- `omissions` names everything the catalog knowingly lacks: a pagination bound
  or failed page, an unreadable page, an unavailable currency, sampled products
  dropped because the full enumeration lacks them.

The receipt records the catalog as `commerceCatalog: { path, platform,
productCount, complete }`, or `null` when no catalog was written, so a consumer
can tell "not measured" from "measured zero". The file is also listed in the
receipt's `reports`.

## Extractors

Every extractor fills the same record; a new platform is a new extractor.

| Extractor | Source | Notes |
|---|---|---|
| `json-ld` | `application/ld+json` scripts of captured pages | `Product`, `ProductGroup` + `hasVariant` (options from `variesBy` and `additionalProperty`), `Offer`, `AggregateOffer` (`lowPrice`), `ListPrice`/`StrikethroughPrice` specifications. Off-origin products are skipped. |
| `microdata` | `itemscope itemtype="…schema.org/Product"` items of captured pages | Each top-level item is read into the JSON-LD shape and given the same product, offer and variant rules. A `content` attribute wins over text (`<span itemprop="price" content="19.00">$19</span>`); `link`/`a` give `href`, `img` gives `src`. `itemref` is not followed. Up to 200 items per page. |
| `shopify-json` | `/products.json?limit=250&page=N`, `/collections.json`, `/collections/<handle>/products.json` | Runs when detection says Shopify, the platform is unknown (page 1 is the probe), or captured pages carry Shopify storefront markers. Up to 40 pages, 15 s per request, through the capture's source governor; currency from `/cart.js`, then `/meta.json`. Categories: see below. |
| `woocommerce-store-api` | `/wp-json/wc/store/v1/products?per_page=100&page=N` (or `/?rest_route=/wc/store/v1/products`) | Runs when detection says WooCommerce or captured pages carry WooCommerce markers (`woocommerce` body/class tokens, `/wp-content/plugins/woocommerce/` assets) and Shopify was not found. Up to 100 pages. Minor-unit prices are converted (`"4800"` at 2 places → `48.00`); `sale_price` only when `on_sale`. Variations become variants with their attribute options (term names); the listing carries no per-variation price, SKU or stock, so those are null. Category names are decoded from HTML. |
| `cards` | Visible product cards of captured pages | Conservative: the smallest element around a currency amount that also holds an image, a title and a commerce signal (add-to-cart control, product-path link, or `product` in its class/`data-testid`/`itemtype`). A title-classed wrapper that opens with the product's link and holds separate text after it (a SKU line) is named by the link. An unlinked card keeps the listing URL and slugifies its title. |

### Shopify categories

Categories are the store's collections, read only when every collection was
enumerated to its end: `/collections.json` (paginated) and then each
collection's `/collections/<handle>/products.json` (paginated), at most 100
collections, 20 pages per collection and 300 requests in all, four at a time,
within the time budget. A partial membership map would misfile products
silently, so a failed, stalled, bounded or late page discards it: every product
keeps its `product_type` as its category, and an omission
(`shopify_collections_failed`, `shopify_collections_bounded` or
`shopify_collections_deadline`) says why.

Two kinds of collection categorise nothing and are skipped: Shopify's
`frontpage` (home page) collection, and, when the product catalog itself was
complete, any collection holding every product ("All products"). A product in
no remaining collection keeps its `product_type`.

### Merging

A product's slug is its URL's last path segment. When a slash in the name splits
the URL (`Ribbon 5000/Roll` at `/ribbon-5000/roll`), the slug is the joined
segments (`ribbon-5000-roll`), so two `…/roll` products stay apart.

Duplicates merge by slug or product URL (and by title for an unlinked card).
The richer source leads (`shopify-json` / `woocommerce-store-api` > `json-ld` /
`microdata` > `cards`) and the others
only fill fields it lacks; `extractors_used` lists every extractor behind a kept
record.

Catalog building never fails a capture: an extractor error is an omission, and
an unexpected failure leaves no file and a `null` receipt field. The time
budget's abandon point stops further catalog requests.

## Limits

- BigCommerce storefront data is not read yet; there the catalog is JSON-LD,
  microdata and cards sampled from captured pages.
- Storefronts that load products only from their own API (for example RediRedi,
  `*.rdi.store`, from `api.rediredi.com`) are sampled from the cards the captured
  pages render, so products the captured listing hides (sold-out items) are
  absent. Browser capture keeps only same-origin `GET` fetch responses (in
  `resources/`), so a cross-origin storefront API response is never retained to
  read, and re-requesting it would need per-platform knowledge (RediRedi's needs
  an `x-rr-store-id` header). A generic "product-shaped JSON" reader would also
  need heuristics to prove completeness, so none is attempted.
