# Generic adapter discovery

Default, Webflow, Hostinger, HubSpot and Weebly use `discoverGeneric` directly.
GoDaddy W+M supplies `/sitemap.website.xml` and `/sitemap.blog.xml` as supplemental
sitemaps. Both are read even when standard discovery succeeds. Sitemap origin
checks, limits and diagnostics apply to these paths too.

The returned contract contains `urls[].url`, `siteMeta.title` and `diagnostics`.
Capture reads these fields and produces the receipt and CLI/MCP results from its
own run model. Inspect does not consume adapter inventories: it performs its own
bounded discovery. None of those consumers reads inventory navigation, counts,
language, tagline, URL classifications, siteUrl or discoveredAt.

Classification rules formerly used only for those counts/types are removed,
not carried into generic discovery as unused policy. Raw homepage links already
cover Weebly menu anchors, so its navigation-specific parser is not needed by
discovery. `seeds(html)` is available for additional platform-specific links;
its results pass through the same page-link filter and normalization.

A link is route evidence unless its inline `onclick` only cancels navigation
(`return false`, `event.preventDefault()`). A handler that also runs other code,
or cancels conditionally, keeps the link. Listeners attached by scripts are not
inspected. This applies to raw, rendered and linked-page discovery alike; another
link to the same address still makes it a route.

Before capture, a query variant whose server HTML has no script and is
byte-identical to its query-less inventory route is recorded as an alias of that
route (`route_alias_identical_document`), like one whose `rel=canonical` names it
(`route_alias_canonical`). A variant whose page runs a script is captured: a
client-rendered app serves one shell and reads the query in the browser.

## Image views

A gallery without scripts can link each thumbnail to a document of its own: the
site's shell around the larger image. With template grouping (the browser
default), such a route is not captured, derived or counted as omitted. It is
recorded as `route_image_view`, and each link to it opens the image it showed,
marked `data-lightbox` when the link holds an image.

The proof (`src/lib/template-grouping/image-views.ts`) compares the server HTML of
the route with that of a page whose image links to it. Next to that page the
route must add exactly one `<img>` and nothing else: no text, title, `alt`,
control, form, embed, script, background or link. A caption or title that only
the viewer carries therefore keeps the route as a page.

A route a page read so far links with text, or from its navigation, header or
footer, stays a page: the author named it. A sitemap entry alone does not keep
it, because generators list viewers too. The entrypoint and entries of a
platform's content index are never image views. HTTP acquisition and
`--no-template-clusters` with `discovery-order` group nothing, so they keep
every route.

The legacy rich `DefaultInventory` type remains for Blogger and tenant-site
adapters. Blogger reconstructs its existing rich fields from the homepage it
already fetches; feed selection, enumeration and counting remain specialized.
Wix, Shopify and Squarespace discovery are unchanged.
