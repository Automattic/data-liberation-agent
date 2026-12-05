# Source commerce catalog

A browser capture writes `commerce-catalog.json` beside `capture-receipt.json`
(`<capture-root>/<host>/commerce-catalog.json`) when the source shows products
or a commerce platform was detected. It records what the source sells, one
normalised record per product, so an importer's commerce scorecard (Static Site
Importer) can grade catalog fidelity. The code lives in `src/lib/commerce-catalog/`.

```json
{
  "schema": "data-liberation/commerce-catalog/v1",
  "platform": "shopify|woocommerce|bigcommerce|generic",
  "extractors_used": ["json-ld", "shopify-json", "cards"],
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
  (Shopify's `/products.json` paginated to its end). A catalog read from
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
| `shopify-json` | `/products.json?limit=250&page=N` | Runs when detection says Shopify, the platform is unknown (page 1 is the probe), or captured pages carry Shopify storefront markers. Up to 40 pages, 15 s per request, through the capture's source governor; currency from `/cart.js`, then `/meta.json`. `product_type` is the category; collections are not enumerated yet. |
| `cards` | Visible product cards of captured pages | Conservative: the smallest element around a currency amount that also holds an image, a title and a commerce signal (add-to-cart control, product-path link, or `product` in its class/`data-testid`/`itemtype`). An unlinked card keeps the listing URL and slugifies its title. |

Duplicates merge by slug or product URL (and by title for an unlinked card).
The richer source leads (`shopify-json` > `json-ld` > `cards`) and the others
only fill fields it lacks; `extractors_used` lists every extractor behind a kept
record.

Catalog building never fails a capture: an extractor error is an omission, and
an unexpected failure leaves no file and a `null` receipt field. The time
budget's abandon point stops further catalog requests.

## Limits

- Browser capture only; HTTP acquisition (`--acquisition http`) does not write a catalog yet.
- Microdata, WooCommerce Store API and BigCommerce storefront data are not read
  yet; on those platforms the catalog is JSON-LD and cards sampled from captured pages.
- Storefronts that load products only from their own API (for example RediRedi,
  `*.rdi.store`) are sampled from the cards the captured pages render, so
  products the captured listing hides (sold-out items) are absent.
