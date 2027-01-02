# data-liberation-agent

Liberate any website into a complete, portable HTML site.

## The problem

Closed platforms make it hard to leave. Wix has no HTML export and caps RSS at 20 posts. JavaScript-rendered content and limited APIs leave your site locked inside.

## The solution

Point it at a URL and get your site back as plain files:

```bash
data-liberation https://example.com/
```

Every retained route becomes a directory of HTML, CSS, media, and fonts, with references rewritten so navigation works locally. Sites with shared headers/footers need include-aware serving or compilation as described below; the rendered pages need no DLA or browser assembly runtime.

**HTML is the contract.** The liberated site is the deliverable — not an intermediate format on the way to somewhere else, and not tied to any destination.

## Release provenance

Release tarballs contain `package/provenance.json` (or `provenance.json` at the installed package root) with `name`, `version`, and `commit`. The `commit` is the full Git HEAD at pack time; packing requires a resolvable Git commit. This file is generated only during `npm pack` and removed afterward, leaving committed bundles unchanged.

## Four commands

```bash
data-liberation <url>                        # liberate a site
data-liberation inspect <url>                # assess a source before liberation
data-liberation compare <run-dir>            # verify the copy against its source
data-liberation publish <run-dir> --to spacefast   # put it on a live URL
```

That is the whole surface. Inspection is bounded and read-only; it reports measured route/document facts, coverage, issues, and explicit unknowns without writing a site. Liberation writes the site and exits; add `--serve` to keep a local server running so you can click through it.

See [rendered inspection and complexity](docs/inspection.md) and [source cleanup, comparison, and destination attribution](docs/source-cleanup.md) for their API contracts, evidence, and limits.

Hosts that run captures for an importer (Studio, WordPress.com's capture runner) run the CLI from the release package with `--json`: stdout carries one result object (capture root, `website/`, receipt path, the `complete`/`entrypointCaptured`/`missingRoutes` verdict, route counts, media totals), exit 1 means no importable capture, and `--progress=json` streams NDJSON progress on stderr. See the [CLI host contract](docs/runtime-api.md#cli-host-contract).

Embedded Node consumers can import the same operations from [`data-liberation/runtime`](docs/runtime-api.md), or use the committed standalone `dist/capture-engine.bundle.mjs`. Both expose inspect, capture, compare, publish, and their extension registries.

Comparison defaults to [immutable capture-session evidence](docs/fidelity-reference.md) at 390/768/1440px. `--candidate <url>` compares the portable capture to another rendered copy; `--stage drift` explicitly revisits the live source. Missing reference evidence stays unproven.

### Inspect

```bash
data-liberation inspect https://example.com/ --discovery-limit 50 --sample-limit 5
```

The JSON result is versioned and destination-neutral. It samples the entry route plus distinct discovered route types, up to the configured limits. It does not claim browser-rendered layout, responsive reflow, or activated interactions: those remain explicit unknowns until full liberation and comparison.

### Liberate

| Flag | |
|---|---|
| `--output <dir>` | Output base. Default `~/data-liberation`, or `DLA_OUTPUT_DIR` |
| `--resume` | Reuse what is already on disk instead of recapturing |
| `--acquisition http` | Acquire and export an explicitly unverified HTTP review candidate; browser capture remains the default |
| `--trusted-origin <url>` | Vouch for an origin you own, e.g. `--trusted-origin http://localhost:8884` for a local WordPress site on this machine (WordPress Studio, wp-env, Local). Repeatable. Each entry is an absolute http(s) URL; exactly that origin (scheme, host, port) bypasses the SSRF guard's loopback/private-host rejection — entry URL, routes, subresources, media and redirect hops — while every other internal target stays blocked, including a trusted origin that redirects to one. Without it, loopback and private hosts are refused |
| `--static-files` | Capture a folder served by a plain static server. Requires `--trusted-origin` for the source itself. A light browser render folds query variants only when they show the same content (ignoring form state); differing or unverified variants keep their own routes. Directory and index addresses still require byte-identical responses. Portable links retain their query and fragment. If the browser runs out of time, skipped pages ship from their supplied HTML without running source scripts and are marked `source: supplied_file` in the capture receipt. |
| `--route-limit <n\|all\|templates>` | Route budget, shared by browser and HTTP acquisition: capture at most n routes, homepage included, counting linked pages. The homepage is always kept and the rest is an even, deterministic spread over the discovered inventory. Default: observed-time admission within 17 minutes for browser capture, `all` for HTTP. Explicit limits override default time admission. Omitted routes are diagnosed and counted in `routesOmitted`, never as failures. See [route budget](#route-budget) |
| `--route-selection <mode>` | How the route budget picks routes: `discovery-order` (default, the even spread) or `template-coverage` (one route per template group first; writes `template-groups.json`). See [template coverage](#template-coverage-selection) |
| `--runtime-route-limit <n>` | Observe declared runtime regions on at most 0–50 HTTP routes (default 0) |
| `--screenshots` | Also write full-page desktop and mobile PNGs |
| `--serve` | Keep a local server running until interrupted |
| `--json` | Write one JSON result object to stdout (human lines go to stderr); exit 1 with a JSON error when the entrypoint was not captured. Not combinable with `--serve` or `--checkpoint`. See the [CLI host contract](docs/runtime-api.md#cli-host-contract) |
| `--progress=json` | Write capture progress events to stderr as NDJSON lines: `{"phase","current","total","url","unit","urls"}` |
| `--no-learn-fluid` | Freeze the layout at one width instead of learning how it reflows |
| `--device-mode <mode>` | `auto` (default) checks the homepage once before capture. When the adapter declares no per-device documents and phones receive the same server HTML (nonces, CSRF tokens and timestamps ignored), each route first gets a cheap phone check (images, media and fonts blocked, a few seconds). A route whose server HTML, element structure or body classes differ at phone width is captured in both profiles; every other route is captured once at desktop and the copied CSS supplies its phone layout. Otherwise every route is captured in both profiles. A phone-width probe of the homepage keeps controls that only appear on phones, such as a hamburger menu. The receipt's `deviceMode` records the decisions, the dual routes and why. `dual` always captures both profiles; `reflow-only` always captures desktop only |
| `--producer-package <url>` | Record the release package or asset URL this tool was installed from as `producer.package` in `capture-receipt.json`. Name and version always come from the tool's own package metadata |
| `--reference-sample <n\|all>` | Freeze baseline reference evidence during capture for the homepage plus n-1 sampled routes, or `all` for full-route parity; unsampled routes skip reference navigation and compare reports them as uncompared scope. Default: deferred. Capture persists the homepage's alignment evidence to `reference-stage.json`, reports the reference as pending, and `compare` (or `data-liberation reference <dir>`) freezes it on demand (see [deferred reference stage](docs/fidelity-reference.md#deferred-reference-stage)) |

Fluid learning is on by default. The capture sweeps widths with the source's own runtime alive, fits how each element is sized, and emits that as ordinary CSS — so the copy keeps reflowing after the runtime is stripped, instead of being pinned to the width it was captured at.

### Compare

Verification runs in two tiers, and the report says which found what.

- **Self-consistency**, across every route, offline: anchors resolving to exactly one target, internal links landing on a real file, no asset still pointing at the origin. Milliseconds.
- **Source fidelity**, across a sample, in a browser: text, geometry and reflow at widths the capture never sampled, and dialogs opening as the source opens them. Roughly 25 seconds per route, so it samples rather than walking everything.

Exit code 0 means both passed. `--screenshots` writes source, copy, and diff PNGs; the pixel score is evidence for a human and never decides pass or fail.

### Publish

```bash
data-liberation publish <run-dir> --to spacefast
```

Publishing reads what is on disk, so a repaired copy or a different target can ship without touching the source site again. Without a token the publish is anonymous and returns a one-time claim link — the space stays private until it is claimed, so the live URL answers 403 to everyone until then. `--token`, or `SPACEFAST_TOKEN`, publishes into an account you own.

`--space <id>` adds a version to an existing space instead of creating a new one, so republishing a site keeps one URL. Pass the space id from an earlier publish — with `--token` for an owned space, or with that space's claim key as `--token` for an anonymous one. Every publish prints the space id and, for an anonymous space, the claim key, so it can be repeated.

Naming an unknown target lists the registered ones.

## Supported platforms

| Platform | Status |
|---|---|
| Ameba Ownd | Sitemap discovery; posts, static pages and categories from the platform's page state, dated in Japan time |
| Blogger | Browser capture + feed accounting; opt-in orchestrated HTTP review capture |
| Canva websites | Generic discovery + viewer footer, report and privacy dialog cleanup; Canva Code content captured inline |
| Carrd | Section routes with shared chrome and portable navigation |
| Claude artifacts | Share links resolve to the artifact's own site on its frame origin; private artifacts are refused |
| Duda | Generic discovery + single-page blog pager marked inert |
| EmDash CMS | Ready |
| Gamma | Generic discovery + card section anchors and video embeds |
| Ghost | Ready |
| GoDaddy Websites & Marketing | Ready |
| Hostinger Website Builder | Ready |
| HubSpot | Ready |
| Medium | Author/publication-scoped capture from the owner root |
| Next.js | Generic discovery + framework route-announcer cleanup |
| Shopify | Ready |
| BigCommerce (Stencil) | Ready |
| Soloist | Tenant-scoped authored links + Next page metadata discovery |
| atom.bio | Tenant-scoped profile discovery |
| BrandCrowd (brand.site) | Tenant-scoped homepage-link discovery |
| Odoo | Generic discovery; application routes excluded |
| Squarespace | Ready |
| Substack | Ready |
| Google Sites | Ready |
| Tilda | Generic discovery; free-plan label removed, stale-alias menu links repaired |
| Webflow | Ready |
| Weebly | Ready |
| Wix | Ready |
| Any other website | Best-effort generic fallback |

Adapters contribute platform knowledge to discovery and capture — how a platform lists its routes, what its CDN URLs look like, how its runtime resolves anchors. Sites matching none of them fall back to a generic adapter that renders each page in a headless browser.

Medium author and publication URLs (`https://medium.com/@handle/`, `https://medium.com/<publication>/`)
are scoped to that first path segment. Discovery starts at the owner root and never reads
medium.com's origin-wide sitemap; capture follows the owner's in-scope links.

Soloist customer URLs (`https://soloist.ai/<handle>/`) are scoped to that handle,
including when starting at a child route. Discovery reads one tenant homepage's
authored links and `__NEXT_DATA__.props.pageProps.data.websiteSettings.pages`.
The tenant root is the homepage; section anchors are not extra routes. Platform
footer links, other tenants, and the global sitemap are excluded. Routes absent
from both homepage links and published page metadata remain undiscovered.

atom.bio profiles (`https://www.atom.bio/<handle>/` or `https://atom.bio/<handle>/`)
use the same tenant boundary and homepage-link discovery, without Next metadata.
Platform pages and other tenants remain external destinations.

BrandCrowd website builder sites on the shared host (`https://brand.site/<handle>/`)
use the same tenant boundary and homepage-link discovery. The host sitemap lists
every customer and is never read. Custom domains are not detected as BrandCrowd
and keep whole-origin generic discovery. The builder's footer component
(`data-component="page-footer"`) is exported with `role="contentinfo"` so
converters recognize it as the site footer.

Registered HTTP profiles can acquire route response evidence and shared dependencies through the [HTTP acquisition API](/docs/http-acquisition.md). Portable preparation and rendered acceptance remain separate from acquisition coverage.

### Custom platforms

Consumers can register a platform that auto-detects, discovers routes, and applies source-specific liberation hooks without editing core. See [Platform API](/docs/platform-api.md) for the public contract and example.

## Output

A run produces, under `~/data-liberation/<host>/`:

| Path | |
|---|---|
| `website/` | **The deliverable.** Serve with include support, or compile includes for a plain static host. Same-site server redirect aliases are recorded as Netlify-format `website/_redirects` when any were captured. |
| `capture-receipt.json` | Source URL, the route table mapping each page to the URL it came from, assets. `producer` (`name`, `version` from this tool's package metadata, and `package` when the caller passed `--producer-package` / `producerPackage`) names the release that made the capture; `captureOptions` records the resolved options that decide route coverage and reference evidence such as `acquisition`, `referenceSample`, `deferReference`, `routeLimit` (`'time-budget'` for default browser admission), `routeSelection`, `templateClusters`, `timeBudgetMs` and the export limits; `CaptureOptionsRecord` in `src/lib/capture-provenance.ts` lists them all. `reports` lists the capture-root-relative JSON sidecars an importer should receive beside `website/` (only files this capture wrote, including the receipt itself); forward that list rather than hardcoding names. See [docs/export-publication.md](docs/export-publication.md) |
| `asset-evidence.json` | Bounded v1 source-asset evidence. Each source URL records retained-route references, retrieval separately from portable inclusion, and its canonical `portableAssetId` when bytes were deduplicated; consumers group source records by that ID. It retains the first 10,000 reachable source URLs in captured-route traversal and emits them lexically; `assetCount` is exact unless `assetCountExact` is false, when it is a lower bound and `assetsTruncated` identifies omitted detail. `totalReferenceCount` remains exact, while per-asset `referencesTruncated` identifies omitted locations. The receipt links this sidecar as `assetEvidence.path`. |
| `diagnostics.json` | Everything the source withheld or the capture could not resolve |
| `commerce-catalog.json` | Products the source sells, normalised across platforms (JSON-LD, microdata, Shopify `/products.json` and collections, WooCommerce Store API, visible cards), from browser or HTTP acquisition, with `complete` and `omissions`. Written only when products or a commerce platform were found; the receipt links it as `commerceCatalog`. See [docs/commerce-catalog.md](docs/commerce-catalog.md) |
| `source-profile.json` | Measured behaviour: one document or per-device, declarative or runtime-written geometry, switch width (a source whose width breakpoints select a third layout also ships that middle document; see `docs/document-selection.md`) |

### Shared site chrome

Repeated byte-identical site-level semantic headers and footers are stored once in
`website/parts/header-<sha256>.html` or `website/parts/footer-<sha256>.html`. Pages
reference them at their original positions with literal HTML comments:

```html
<!--#include virtual="/parts/header-<sha256>.html" -->
```

The portable include contract is literal: double quotes, the spaces shown, and
lowercase `#include virtual`. The root-relative path names one `.html` file under
`/parts/`, with an ASCII filename containing letters, digits, `_` or `-`.
Fragments may reference other fragments with the same syntax. Any producer or
consumer can implement this HTML contract; it carries no destination identity.

Sharing requires at least two retained route documents and a net byte reduction
including the stored part and every reference. Route-specific navigation and
mobile variants remain distinct; chrome inside `main`, `article`, or `section`
stays local. IDs, styles, scripts and assets retain their authored bytes. Parts
are resources, not routes. There is one canonical `website/` tree; receipts and
existing evidence still own coverage and size reporting.

DLA's `--serve`, runtime `serveCapture`, preview screenshots, and offline fidelity
resolve these comments before interpreting HTML. Editing one part updates every
referencing route on the next request. Ordinary static file servers and `file://`
do **not** expand HTML comments: use an include-aware host or compile the comments
to fragment bytes before deployment. Compilation must parse real HTML comments,
not script strings, and resolve virtual paths relative to the website root. It
does not require client-side fetching. DLA retains no expanded authoring copies.
See [runtime serving and limits](docs/runtime-api.md#shared-parts-and-serving).

### Route budget

Browser capture renders every route in several profiles, so a store-sized inventory cannot finish inside a typical hosted deadline. One measured source inventoried 3,689 routes and reached about 180 of them in an hour. Capture therefore takes at most `routeLimit` routes (CLI `--route-limit`, MCP `routeLimit`, `captureWebsite({ routeLimit })`):

- **Default:** no fixed browser route count. Capture admits routes within a 17-minute time window, using observed per-route wall time and the concurrency actually admitted (see below). HTTP review acquisition is unbounded by default: it fetches documents without rendering them, so the same inventory finishes in minutes. An explicit number caps routes; `all` requests the whole inventory. Either overrides the default time window, while an explicit `timeBudgetMs` still applies.
- **Selection:** the entrypoint, then an even spread over the remaining inventory (the same rule as `referenceSample`). Numeric caps use the same deterministic selection for the same inventory. Deadline admission uses progressively wider even spreads (template representatives first when requested), keeping the entrypoint first. The budget counts the entrypoint.
- **Linked pages:** linked-page discovery keeps its own `maxPages`, but its admissions draw from the same budget, so the total stays bounded. A redirect target continues a route already admitted and does not spend budget.
- **Omitted routes:** each is a `route_omitted_by_budget` entry in `discoveryDiagnostics` and counts in `summary.routesOmitted`. Omitted routes are never attempted, so they are not in `routesDiscovered`, `routesFailed` or `missingRoutes`. Links to them stay unresolved anchors with reason `target route was omitted by the route budget`.

The budget is the caller's chosen scope, so omission does not make a capture incomplete: `complete` means every route inside the budget was captured. A caller that needs the whole source checks `summary.routesOmitted === 0` or passes `routeLimit: 'all'`.

### Exhaustive template sampling

Use `--route-limit templates` (MCP/API: `routeLimit: 'templates'`) to browser-render the homepage, discovered entry navigation targets, and every discovered template's representative. Template clusters also get their verification member and any required shape-specific samples. Inventory routes that cannot be fingerprinted still get ordinary capture: without a fingerprint, they cannot safely stand in for one another. A redirect that only changes the scheme or adds a slash still fingerprints as the requested route, and an `http://` copy of a route is that route, never a new template. Routes the linked frontier discovers are grouped as they arrive; one enters the browser only as a new group's representative or verification member, and every other linked route is recorded as `route_omitted_by_template_sampling` for derivation or HTTP fallback. This browser-only mode has no global capture window and cannot be combined with `--time-budget`; grouping and individual acquisition stages still have their usual safeguards.

Other group members go through template derivation or, when the adapter supports it, governed HTTP fallback. `captureOptions.routeLimit` records the mode. `templateGroups.selection.browserOmittedUrls` lists intentional browser omissions, including members that shipped, and `templateGroups.report` points to the group membership. Members that did not ship retain `route_omitted_by_template_sampling` diagnostics. For template coverage checks, inspect `templateGroups.selection.groupsOmitted` as well as failures and source-absence diagnostics. Use `--reference-sample all` to freeze reference cells for every browser-captured route; derived routes still have no frozen source cells of their own.

Derived pages are measured afterwards, offline: each derived document is loaded with the captured resources and no network, and gets the same box-tree evidence as a rendered page. This is bounded to 60 seconds and 64 MiB of evidence per capture and never fails it; a page left unmeasured exports as derived, without a box tree.

### Template coverage selection

An even spread can spend the whole budget inside one template (a few hundred posts) and never reach the one-off templates: the contact form, a landing page with its own CSS, the shop. `routeSelection: 'template-coverage'` (CLI `--route-selection template-coverage`, MCP `routeSelection`) spends the budget by template instead:

1. After discovery and before any browser starts, capture fetches each discovered route's server HTML. The pass is bounded: at most 1,000 routes (an even spread of a larger inventory), 6 requests at a time on the entry origin, 15 s per request, 8 MiB per document, 256 MiB and 120 s in total (a tenth of `timeBudgetMs` when that is smaller). With `routeLimit: 'all'` every inventory route is eligible, and with `timeBudgetMs` the pass may spend a quarter of it instead of 120 s. Requests go through the capture's per-origin source request governor, which HTTP acquisition shares. Grouping stops starting requests on the first source throttle (429 or 503) and does not retry them. After 500 completed fetches from the progressively spread inventory, grouping also stops starting requests while fewer than 5% have yielded a fingerprint. Routes it does not fingerprint belong to no group.
2. Each document gets a template fingerprint: a hash of the body's skeleton (tag, stable class names and `role`; text and inline elements ignored; classes with digits, CSS-in-JS prefixes, taxonomy or author terms such as `category-news`, and state words such as `active` or `current-menu-item` dropped; repeated siblings collapsed; classless prose blocks and the inside of content containers such as `article` or `.entry-content` treated as content) plus a divergence fingerprint compared exactly: the page's own `<style>` text, its stylesheet and script URLs, executable inline scripts, forms and interactive controls (tabs, disclosures, `details`, dialogs), each by tag and stable classes, and embeds (`iframe`, `video`, `audio`, `canvas`, `object`, `embed`). Routes with the same fingerprint form a group; its representative is its first member in inventory order.
3. When the budget truncates the inventory, the entrypoint comes first, then one representative per group (larger groups first), then the even spread over the remaining routes. When the inventory fits the budget, every route is captured as before.

The pass only chooses routes; captured pages are produced exactly as in `discovery-order`, except that a route whose grouping response was a 404 or 410 starts no browser work: it is reported `route_not_found` and excluded, as a browser-observed 404 is. A route whose grouping response is not a page (a non-HTML content type, or no content type and a body that does not start with markup, such as a download script the server returns as text) is not selected and starts no browser work: it is reported `non_document_url`, like a link with a file extension, and links to it stay links. A page served with no content type whose body starts with a tag is still captured. The same applies to an HTML response that is only a piece of a page, such as a cart drawer the site's scripts load: it declares no doctype, `html`, `head`, `body`, title, metadata or stylesheet and holds no `nav`, while the entry page does. A route that only shows one image of a page linking to it is not a page either: it is reported `route_image_view`, and its links open the image (see [image views](docs/generic-discovery.md#image-views)). Transient outcomes (429, 5xx, timeouts, fetch errors) keep the browser path. It writes `template-groups.json` next to `website/` (never inside it, so importers do not see it) and adds a `templateGroups` count summary to `capture-receipt.json`. Grouping never fails a capture: if the pass itself fails, routes are selected in discovery order and the capture records one `template_grouping_unavailable` discovery diagnostic, which is not a loss.

`template-groups.json` (schema `data-liberation-agent/template-groups/v1`) is static and deterministic for the same responses: no timings.

| Field | |
|---|---|
| `sourceUrl` | Entry URL |
| `fingerprint` | `{ version, maxSkeletonDepth }` of the rules above |
| `limits` | The pass bounds that applied; `maxRoutes` is `'all'` for whole-inventory grouping |
| `throttle` | `{ events }`: throttle events the pass observed. A count only; the sustained request rate goes to the `[timing]` log |
| `coverage` | `{ routes, fingerprinted, unfingerprinted, groups, singletons }` over the deduplicated inventory |
| `groups[]` | `{ id, key, skeleton, divergence, representative, size, members }`, ordered by first member; `id` is `t1`, `t2`, … |
| `unfingerprinted[]` | `{ url, reason, httpStatus? }`; `reason` is `not_sampled`, `time_budget`, `byte_budget`, `throttled`, `low_yield`, `canonical_alias`, `http_status`, `not_document`, `html_fragment`, `not_html`, `redirected`, `too_large` or `fetch_failed` |
| `selection` | `{ mode, limit, selected, groupsRepresented, groupsOmitted }` for the routes the budget kept |

### Capture time budget

A caller with a hard deadline sets `timeBudgetMs` (CLI `--time-budget 14m`, MCP `timeBudgetMs`, `captureWebsite({ timeBudgetMs })`; browser capture only). It is the time from the start of the capture until export must begin, so a deadline yields a partial site instead of nothing. **Default: 17 minutes** (`DEFAULT_CAPTURE_TIME_BUDGET_MS`), unless `routeLimit` is explicitly a number or `'all'`. This retains the former cap's ~17-minute capture allowance inside a ~60-minute hosted deadline, leaving the same headroom for discovery, media, export and preview; it no longer truncates a fast 53-route site at 50. HTTP acquisition remains unbounded by default.

Set `exportBudgetMs` (CLI `--export-budget 3m`, MCP `exportBudgetMs`) to give export an optional deadline at the start of the run plus the capture time budget plus this allowance. It requires a capture time budget (the browser default counts), and an early export can use the time left over from capture. Export always keeps the entrypoint and stops adding pages when it estimates there is only enough time to finish publishing the admitted pages. This is an admission estimate, not a hard interrupt. Routes left out are reported as `route_capture_skipped_budget` failures. Without this option, export has no time limit.

- **Admission:** the entrypoint starts first and is always captured. Without an explicit `routeLimit`, admission projects completion using the mean observed route duration and remaining work in the actually admitted pool, starting from a conservative 127 s per-route estimate before any finish. Routes that fit keep being admitted, with no count cap. Other routes start before the budget minus a grace window (25% of the budget, at most 60 s); after that no new route or linked-page wave starts.
- **Deadline:** routes still running at the budget are abandoned: the browser closes and they get at most 5 s to unwind. The entrypoint is never abandoned: if it is still running, capture waits for it (its own navigation and stage timeouts bound it). Section media stops downloading at the deadline, and the live-source behavior discovery that normally follows export is skipped once the budget is spent.
- **Result:** export, the homepage preview and the fidelity reference run on what was captured. With deadline-driven scope, routes never admitted are `route_omitted_by_budget` discovery diagnostics, counted in `routesOmitted`, not failures. Routes abandoned in flight (or left out by an explicit time budget alongside an explicit route count) are a `route_capture_skipped_budget` finding (`unit: 'route'`, `severity: 'error'`, `metrics.timeBudgetMs`). It is a missing route, counted in `routesFailed`, so `complete` is `false` and `usable` follows `isUsableCapture`. The findings reach `website/source-findings.json`, in Static Site Importer's neutral schema.

**Chained captures:** set `checkpoint: true` (CLI `--checkpoint`, MCP `checkpoint`) to save resumable capture state without export, preview or archive finalization while `route_capture_skipped_budget` routes remain. The result and `capture-checkpoint.json` receipt have `checkpoint: true`, `resumable: true`, `complete: false` and the usual route counts. Chain calls over the same output directory with `resume: true` / `--resume`; when no budget-skipped routes remain, the run exports the full site if its remaining budget covers `routeReserveMs` × every captured or reused route. Otherwise it returns another checkpoint with no missing routes and `exportPending: true`; the next resume reuses all pages and spends its budget on export. One full export must fit in one run's budget. Checkpoint admission retains the whole selected inventory as attempted scope (rather than projected omissions), while preserving projected route-cost and asset-backlog admission checks. With `routeReserveMs`, capture reserves only for routes newly started in that run, including the last new route, never reused pages. `resume` without `checkpoint` still exports partial captures as before.

**Recommended value:** the caller's deadline minus the post-capture headroom. Measured on a 10-route capture of `wordpress.org/news` (macOS, Node 24): export 4.0–5.2 s, homepage preview 5.2–5.3 s, reference finalization under 0.1 s. A 90 s budget finished in 99.5 s of wall time, process start and exit included. Export grows with the route count, about 0.5 s per route in that run, so use **`timeBudgetMs = deadline − post-capture headroom`**, allowing at least 60 s for a roughly 50-route capture and more for larger output. That covers the 5 s abandonment drain, export, the preview and a margin. Leave more headroom when the entrypoint itself is slow, because the budget always waits for it.

When the post-capture work itself grows with the route count — a site build that costs a fixed time per captured page, for example — a fixed headroom cannot fit both a 5-route and a 300-route capture. `routeReserveMs` (CLI `--route-reserve 8s`, MCP `routeReserveMs`, `captureWebsite({ routeReserveMs })`; browser capture only) reserves that much of the budget per started route, entrypoint included: admission closes once the remaining window can no longer cover every reserve plus the candidate's, so capture hands downstream no more routes than the reserved budget covers. Routes left out are `route_capture_skipped_budget` missing routes whose reason names the reserve (`capture time budget 900000ms with 8000ms reserved per route: …`); routes already running are unaffected, and the abandonment deadline stays where it is. Asset downloads and other enrichment stop when the reserve for all captured pages, including derived pages, begins. Unfetched images are reported and keep their source URLs. The entrypoint's images get a short chance when the reserve would otherwise leave them no time. Pass the measured per-route downstream cost. It has no effect when no time budget governs the capture.

### Per-file export limit

Export writes no file larger than `maxFileBytes` into `website/` (CLI `--max-file-bytes`, MCP `maxFileBytes`, `captureWebsite({ maxFileBytes })`). The default is 50 MiB (`DEFAULT_MAX_FILE_BYTES`, 52,428,800 bytes). It matches Static Site Importer's per-file intake limit for staged archives, which refuses larger files, so change the two together. Capture itself keeps accepting larger media (videos up to 100 MiB, fonts a page renders with up to the export default).

- **Assets over the limit** are not written. References to them resolve like any uncaptured asset: an image becomes the transparent placeholder, and other dependencies keep their source URL or are removed. Each asset is an `asset_exceeds_file_limit` finding (`unit: 'asset'`, `metrics: { bytes, limit }`). The page still exports, and the capture's completeness does not change.
- **Page documents over the limit** fail that route through per-route export containment (`route_export_failed`). A page document over the limit at the entrypoint fails the capture.

### Total export budget

Export keeps `website/` within `maxTotalBytes` and `maxFiles` (CLI `--max-total-bytes`, `--max-files`; MCP and `captureWebsite()` take `maxTotalBytes` and `maxFiles`). Every file in `website/` counts, including the homepage preview and `source-findings.json`. The defaults are 250 MiB (`DEFAULT_MAX_TOTAL_BYTES`, 262,144,000 bytes) and 5000 files (`DEFAULT_MAX_FILES`). They match Static Site Importer's staged-archive intake limits, `max_total_uncompressed_bytes` and `max_entries` (`static_site_importer_staged_archive_limits()`), and the importer refuses a larger archive whole. Change the two together. Any runner that archives `website/` for import must accept at least these bounds.

When the site would exceed the budget, export drops units in this order and builds the site again without them:

1. **Assets the entrypoint does not need**, largest first, fonts last. At equal size a video goes before audio, and audio before an image. Media and captured page resources are droppable. Each one becomes an `asset_exceeds_total_budget` finding (`unit: 'asset'`, `metrics: { bytes, limit, fileLimit }`). References to it resolve like any uncaptured asset, and the capture's completeness does not change.
2. **Non-entry routes**, last in route order first, when dropping assets is not enough. Each one becomes a `route_exceeds_total_budget` finding (`unit: 'route'`, `severity: 'error'`). It is a missing route, counted in `routesFailed`, so `complete` is `false` and `usable` follows `isUsableCapture`.

The entrypoint document and every file it references are never dropped. If they alone exceed the budget, export writes them anyway and the receipt says so. Export reserves up to 8 MiB and 16 files, never more than a quarter of the budget, for the files capture writes into `website/` after export. The receipt's `exportBudget` records the budget, the size of the export, the drop counts and, once capture has written every file, the `final` size.

Files written after export are held to the same budget. [Queued media](docs/media-stage.md) fills only the room the export left. After the last writer (the homepage preview, `source-findings.json`, the media stage, portable motion), capture measures the real `website/` against the full budget. If it is still over, it removes the files that can leave without rewriting a page: box-tree sidecars first, largest first (counted in `droppedBoxTrees`), then linked queued media, documents before page media, largest first (each an `asset_exceeds_total_budget` finding; the stored copy stays in `<output>/deferred-media/`). If pages and export assets alone are still over, `final.withinBudget` is `false` and the overshoot is logged.

### Usable partial captures

A capture is `complete: true` only when every route inside the [route budget](#route-budget) was captured with a document for each declared capture profile and no link points at a missing route. Links to budget-omitted routes are not missing. A partial site is still written and returned with `complete: false` (`strict: true` rejects instead). One failed route should not sink an import, so the result carries what a caller needs to decide:

| Field | |
|---|---|
| `entrypointCaptured` | The entrypoint route is in the capture (also in `summary`). Always `true` on a resolved result: when the entrypoint is not rendered, capture rejects with the recorded cause, whatever happened to other routes. |
| `missingRoutes` | `{ url, code: 'route_capture_failed' \| 'route_capture_skipped_budget' \| 'route_export_failed' \| 'route_path_collision', reason }` for each route with no usable page (deadline, engine error, the [capture time budget](#capture-time-budget), uncaptured redirect target, a non-integrity error while exporting that route, or a website path another route already claimed; the entrypoint always keeps its path). A route whose HTML was saved counts as captured even when a stage failed on it. A declared capture profile that produced no document stays a `route_profile_uncaptured` finding (`unit: 'profile'`, named in `profile`) and makes the capture incomplete; other stage failures are a `route_capture_degraded` finding, an unparseable author stylesheet left unprojected is `stylesheet_unparseable`, and a native timeline or disclosure probe that failed on a page that was still saved is `native_timeline_unproven` or `disclosure_unrestored`, and a probed choice group the copy cannot replay is `interaction_unreplayable` (`unit: 'block'`), all in `discoveryDiagnostics`. Routes the source itself lacks or forbids (`route_not_found`; a 401/403 counts only when the entry and another route on the origin were served to the same client without throttling, otherwise it is `route_capture_failed`), redirects off-site (`route_external_redirect`) or lists off the entry origin (`route_off_origin`) are not listed; they remain in the receipt's `discoveryDiagnostics`. |
| `summary.routesOmitted` | Discovered routes the [route budget](#route-budget) left out, one `route_omitted_by_budget` diagnostic each. Never counted as failed or missing. |
| `unresolvedAnchors` | Links to missing routes stay unresolved anchors. Links to budget-omitted routes carry reason `target route was omitted by the route budget`. |

Recommended default policy (`USABLE_PARTIAL_CAPTURE_POLICY`, version 3; `isUsableCapture(result)`; surfaced as `usable` by `liberate` and the MCP tool): any resolved capture with its entrypoint is usable, regardless of how many other routes failed. A capture whose entrypoint failed is never usable. Import any capture with its entrypoint and report `missingRoutes` instead of failing. Capture itself never applies the policy.

## Using it from an agent

The `liberate` skill drives the CLI. It is the only skill: a URL becomes a verified, portable site, and optionally a live URL.

### Claude Code

```bash
claude plugin marketplace add Automattic/data-liberation-agent
claude plugin install data-liberation@data-liberation
```

Then `/liberate https://your-site.com`.

### Codex

```bash
cd data-liberation-agent && codex
```

`.codex-plugin/plugin.json` and `.mcp.codex.json` register the server and skill automatically, since Codex does not expand `${CLAUDE_PLUGIN_ROOT}`. Then `$liberate https://your-site.com`.

### Gemini CLI

```bash
cd data-liberation-agent && gemini extension link .
```

### Any MCP client

```bash
npm run mcp     # or: npx tsx src/mcp-server.ts
```

The server exposes the same four verbs as tools — `inspect`, `liberate`, `compare`, `publish` — calling the same entry points the CLI calls. MCP is a transport here, not the architecture: nothing requires it, and it deliberately does not expose internal pipeline phases.

> **Browser setup.** Browser capture checks Chromium before discovery and installs the revision required by the engine's own Playwright if it is missing. Failed setup rejects with `browser-unavailable`; it never silently uses an embedder's different revision. To provision it ahead of time (for example, on a network-restricted host):
>
> ```bash
> npm run setup:browser
> ```

## Additional documentation

- [Platform API — custom platforms](/docs/platform-api.md)
- [Wix authenticated content endpoints](/docs/wix-content-endpoints.md) — the load-bearing content endpoints behind Wix's editor and dashboard auth
- [Loss ledger contract](/docs/contracts/loss-ledger.md) — how capture, compile and import report degraded units, and the one caller-side acceptance policy
- [Capture evidence names](/docs/contracts/capture-evidence.md) — the producer-neutral attribute, class and schema names capture writes, owned by Blocks Engine

## Related

- [WordPress Data Liberation project](https://wordpress.org/data-liberation/) — the official effort
- [Spacefast](https://spacefast.com/) — agent-first static hosting, the default publish target
