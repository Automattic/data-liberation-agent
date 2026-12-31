# Platform API — custom platforms for Data Liberation

Data Liberation's platform layer is a public, registration/composition API. A
*Platform* owns its automatic-detection signals, must be able to discover a
site's routes, and may optionally customize how each page is liberated. Platform ids are **opaque
strings** — there is no enum to extend and no core file to edit: you register a
platform, and it immediately participates in automatic detection, adapter
resolution, discovery, and liberation alongside the built-ins.

The public import surface is the package root:

```ts
import {
  registerPlatform,
  detectPlatform,
  registeredPlatforms,
} from 'data-liberation';
```

Internal orchestration is deliberately **not** exported — the `exports` map in
`package.json` exposes only `.` (the Platform API) and `./package.json`.

## The `Platform` contract

```ts
interface Platform {
  /** Opaque, stable, unique id, e.g. 'acme-builder'. */
  id: string;
  /** Optional adapter-owned document namespaces on a shared origin. */
  routeScope?(sourceUrl: string): SiteRouteScope;
  /** This platform's automatic-detection signals (all tiers optional). */
  detection?: PlatformDetection;
  /** Optional: resolve a link this platform owns (an editor or share link)
   * to the URL capture fetches, before the entry fetch. */
  entry?: { claims(url: URL): boolean; resolve(url: string): Promise<string> };
  /** Optional: request headers a top-level browser navigation to `url` needs. */
  navigationRequestHeaders?(url: URL): Record<string, string> | undefined;
  /** Inventory a site: sitemap/routes/navigation. THE required capability. */
  discover(url: string, opts: Record<string, unknown>): Promise<unknown>;
  /** Optional optimizer/proxy unwrapping; undefined means an ordinary URL. */
  resolveImageOriginal?(url: string): string | undefined;
  /** Asset-loader or bookkeeping attributes ignored by route alias content proofs. */
  nonContentAttributes?: readonly string[];
  /** Optional source-specific hooks applied during liberation. */
  liberation?: LiberationHooks;
}

interface SiteRouteScope {
  origin: string;
  pathPrefixes: string[];
  excludedPathPrefixes?: string[];
}
```

`entry` is for links that open a platform's own app rather than the site, such as
a Figma Make editor link. Capture asks each registered platform whether it
`claims` the link before fetching anything. The first that does resolves it, and
capture continues from the resolved URL as if it had been given. Detection then
runs on the resolved URL. A resolved URL that sets a session cookie on its own
redirect keeps that session for every route.

`navigationRequestHeaders` is for an origin that serves its documents only to a
specific kind of request, such as Claude's artifact frame origin, which
redirects a top-level navigation (`Sec-Fetch-Dest: document`) back to its viewer
and serves the document to the viewer's iframe. It is pure and is asked for
every top-level source navigation in every source browser context that carries
the desktop Chrome identity (capture, session harvests, reference and compare), whichever platform the run detected,
so match only the hosts the platform serves from. Chromium owns `Sec-Fetch-*`
and ignores overrides on a continued request, so a navigation with declared
headers is fetched Node-side through the source governor, with the context's
cookies, and fulfilled. Node-side document fetches send no `Sec-Fetch-*` headers.

`resolveImageOriginal` is synchronous and source-only. Capture repeatedly applies
it (bounded to 32 steps, stopping cycles and non-HTTP(S) targets), groups aliases
with inline/CSS/lightbox/head uses, then acquires and verifies the chosen original.
It does not choose a destination or transcode bytes. Next.js owns its `/_next/image`
resolver; generic platforms leave such URLs unchanged. See [image assets](image-assets.md).

`nonContentAttributes` declares case-insensitive attribute names whose values are
asset-loader manifests or capture-independent bookkeeping, never page content.
They are ignored only when comparing rendered content to prove route aliases;
the declaration does not remove attributes from captured or exported HTML and
does not itself establish an alias. All other content attributes still participate
in the proof. Squarespace declares `data-block-css` and `data-block-scripts`
because its component asset versions can differ between identical pages. This
explicit platform contract avoids guessing whether arbitrary URL-valued attributes
carry content.

`LiberationHooks` (optional) mirrors the hooks built-in platforms use:

```ts
interface LiberationHooks {
  /** Source-declared virtual route acquisition. Undefined keeps ordinary HTTP
   * acquisition. Preserve the source asset base in the returned HTML. */
  loadDocument?(page: Page, url: string, timeoutMs: number): Promise<{
    html: string; headers: Record<string, string>;
  } | undefined>;
  /** CSS selectors removed before portable artifacts are produced. */
  removeSelectors?: string[];
  /** Imperative page prep (wait-for-app, conditional removal). Best-effort. */
  prepare?(page: Page, ctx: { url: string; viewport: 'desktop' | 'mobile' }): Promise<void>;
  /** Per-viewport image variants as {stable media id → variant URL}. */
  responsiveImages?(page: Page, ctx: { url: string; viewport: 'desktop' | 'mobile' }): Promise<Record<string, string>>;
  /** The platform's own telemetry endpoints; a pending request to one never holds readiness waits. */
  telemetryRequest?(url: string): boolean;
  /** Selectors that recognize the platform's client-error shell (Next.js:
   * `html#__next_error__`). A page whose captured HTML matches one is not
   * saved; the route fails and names the page instead (#917). */
  clientErrorShellSelectors?: string[];
  /** Platform-runtime regions interaction probing never drives (dialogs,
   * selectable sets, typed search). Resting markup is still captured; each
   * region found is recorded as an `interaction_probe_region_excluded`
   * profile diagnostic. */
  probeExclusions?: Array<{ id: string; selector: string; reason: string }>;
  /** Iframes holding the site's own authored content, never third-party embeds.
   * Capture replaces each with its rendered document; the frame's styles are
   * scoped under the class `data-blocks-engine-capture-content-frame-<node id>`
   * on the inlined wrapper, so they survive destinations that keep classes. */
  contentFrameSelectors?: readonly string[];
  /** Recognize parsed iframe URLs holding site-authored HTML, not third-party
   * embeds. Capture copies each served document whole, so its scripts keep
   * working. Prefer this unless the document loads files relative to itself. */
  isEmbeddedDocument?(url: URL, pageUrl: URL): boolean;
  /** A source runtime that swaps emoji text for images. Capture restores the
   * text and the runtime writes `declaration` as
   * `data-blocks-engine-capture-runtime-emoji` on `<html>`; compare restores
   * the source the same way only for a website carrying that declaration. */
  runtimeEmoji?: {
    declaration: string;
    restore(page: Page): Promise<Array<{ code: string; reason: string }>>;
    replacementImageUrls(page: Page): Promise<string[]>;
  };
  /** Self-contained factory source building `(classTokens) => string | undefined`
   * in the page. Compare names a failing pixel region after the nearest
   * ancestor it labels; without it, the owning tag name. */
  regionLabel?: { factorySrc: string };
}
```

WordPress has no detected platform: its origins resolve to the `default`
fallback, which supplies the WordPress-origin hooks from
`src/adapters/wordpress-origin/` (`runtimeEmoji` for core's wp-emoji/Twemoji
runtime, declaring `wordpress`; `regionLabel` naming `wp-block-*` wrappers as
`core/<block>`). Core capture and compare ask the adapter for these and do not
match WordPress markup themselves.

## Detection signals

Detection is tiered; each platform declares only the tiers it can fingerprint.
The engine (shared, in core) runs them in a fixed order and never hardcodes a
platform:

1. **`hosts: string[]`** — hostname suffixes matched case-insensitively with a
   DNS label boundary (`wix.com` matches `www.wix.com`, not `notwix.com`).
   Paths and queries never participate. Advanced **`urlPatterns: RegExp[]`**
   match the entire hostname only; anchor them with `^` and `$`.
   A host match is high confidence and can avoid a network round-trip.
2. **`httpSignals`** — response-header fingerprints, tested on the initial
   fetch (high confidence). `{ header, value?, signal }` — when `value` is set
   it must appear (case-insensitively) in the header value.
3. **`sourceSignals`** — regexes over the fetched HTML (medium confidence),
   consulted only when no header matched.
4. **`pathProbes`** — same-origin `HEAD` probes
   `{ path, expectedStatus, locationContains?, signal }`, fired only when
   every tier above failed (they cost an extra round-trip; match → high
   confidence).

Detection chooses highest confidence first, then earliest registration order.
URL and header evidence are both high confidence; source evidence is medium.
When a response is available, URL and header matches compete together, not
by tier precedence. Path probes remain fallback-only. The winning platform's
matching signals are recorded in `DetectionResult.signals`.

Capture reuses its entry response for detection (including fallback probes),
and passes decoded `entryHtml: string` in discovery options. Adapters should
use this even when empty, fetching the homepage only when it is absent.
Rendered discovery may still navigate when live runtime evidence is required.

`detectPlatform(url)` (alias of the internal `detect`) returns
`{ url, platform, confidence: 'high' | 'medium' | 'low', signals: string[] }`,
with `platform: 'unknown'` when nothing matched.

## Registration and resolution

```ts
import { registerPlatform } from 'data-liberation';

registerPlatform({
  id: 'acme-builder',
  detection: { /* … */ },
  discover: async (url, opts) => ({ /* inventory */ }),
  liberation: { removeSelectors: ['.acme-cookie-banner'] },
});
```

`liberation.routeOmission` can exclude platform-generated pages before route selection, including routes found later through links. `candidate(url)` limits server-HTML probes; only `inspect(html, url)` returning a reason for the requested document excludes it. The hook may offer related URLs for independent confirmation, such as tabs linked only from an omitted page. An unsuccessful probe keeps the document eligible for capture, and the entrypoint is never excluded by this hook.

`liberation.runtimeWidgetSelectors` optionally declares platform-owned runtime
islands for template-cluster derivation. Matching server islands must map to both
the representative capture and member document through the existing slot anchors.
Their contents are opaque to the slot walk; derived members retain captured
markup even inside a replaced subtree. Verification drops declared islands from
both the derived and the real member document: the derived island is the
representative's by construction, so the member's own hydration state there
(a mounted widget, a per-post count) can never match it. A derived member
therefore ships the representative's captured island state, so an island must
not carry per-member values. Capture removes them first: Wix empties its Blog
view/comment counters and omits its source-account like controls. Capture and
its frozen reference replace those controls with inert layout space;
`canonicalizeHtml` removes any remaining controls from serialized documents.
Source counts remain in the receipt, not in the page. Wix also omits its
native chat launcher and quick-action rows from capture and the frozen reference.
These rows leave no spacer, so the remaining actions reflow; links with a real
`href` to other messaging services stay. Declare only runtime-owned regions,
never authored content. Undeclared changes, fingerprints and real-member
verification outside the islands remain strict.
Derivation also applies the adapter's existing `canonicalizeHtml` to both server
documents before comparing and mapping them, so capture-normalized control IDs
have the same identity on both sides.

- `registeredPlatforms()` — all platforms, registration order.
- `findPlatform(id)` — exact-id lookup, never falls back.
- `resolvePlatform(id)` — exact match, else the generic fallback.
- `fallbackPlatform()` — the one registered fallback.

Registration failures are deterministic throws (never silent shadowing):

| Error | When |
|---|---|
| `DuplicatePlatformError` | the id is already registered (including built-ins) |
| `ConflictingFallbackError` | `{ fallback: true }` when a fallback already exists |
| `InvalidPlatformError` | malformed platform, `id: 'unknown'` (reserved), or a fallback that also declares detection signals (ambiguous) |

The built-in generic fallback (`default`) is registered through this same API
(`src/platform/builtins.ts`); custom platforms simply join the same registry.

## Discovery — the required capability

`discover(url, opts)` returns a route inventory. The liberation pipeline reads:

```ts
{
  siteMeta?: { title?: string };
  urls?: Array<{ url: string; type: string }>;   // e.g. 'homepage' | 'page' | 'post' | 'product'
  diagnostics?: Array<{ code: string; url: string; reason: string }>;
}
```

Anything beyond these fields belongs to your platform (the built-in extract-era
adapters return richer inventories).

### Shared-origin route ownership

An adapter can return `routeScope(sourceUrl)` to describe a customer site on a
multi-tenant origin, for example `{ origin: 'https://builder.example',
pathPrefixes: ['/customer'] }`. Prefixes are segment-bounded: `/customer` includes
`/customer` and `/customer/about`, while `/customer-two` belongs elsewhere. Multiple
prefixes compose one site; each query rendition is its own route. On every site, queries that
differ only in parameter order are one route, requested at the first spelling the source
published; repeated parameters keep their order.
Optional `excludedPathPrefixes` subtracts segment-bounded document namespaces from
those prefixes. Odoo uses `pathPrefixes: ['/']` with `excludedPathPrefixes: ['/web']`
to exclude application pages without changing resource acquisition.
Optional `plusIsSpaceInPath` declares that the platform reads `+` in a path as a
space, so `/tag/a%20b` and `/tag/a+b` are one route. Links are
matched by the `+` spelling; capture requests the first spelling the source published,
since the server may answer only that one.
Optional `pathAliases` maps a path to the route it is another view of. Blogger uses
`{ '/search': '/' }`: a pager link whose query is all `ignoredQueryParams` resolves
to the homepage, while `/search?q=…` and `/search/label/…` remain routes.

The pipeline carries this declaration through seeds, rendered link expansion,
navigation redirects, HTTP document acquisition, export links and required-route
coverage. Out-of-scope links retain their source destinations, including relative
links to the platform homepage. Native CSS, images and other resources use their
existing acquisition policy and can live outside the document namespace. Ordinary
sites omit the declaration and keep origin-wide discovery even when entered at a
subpath. Slash aliases are deduped only after an observed source redirect proves
the correspondence within a declared namespace. Ordinary captures retain their
requested route identity while the observed final URL and authored base remain
the browser resource-resolution facts.

## Registered package consumer (Node)

`docs/examples/custom-platform.mjs` is a runnable example against an installed
package:

```sh
mkdir consumer && cd consumer
npm install /path/to/data-liberation-agent-<version>.tgz
cp ../docs/examples/custom-platform.mjs .
node custom-platform.mjs            # → registers, then prints the detection result
```

<details>
<summary>The example itself</summary>

```js
import { registerPlatform, detectPlatform } from 'data-liberation';

registerPlatform({
  id: 'acme-builder',
  detection: {
    hosts: ['acme-builder.example'],
    httpSignals: [{ header: 'x-generator', value: 'acme', signal: 'X-Generator: acme header' }],
    sourceSignals: [{ pattern: /cdn\.acme-static\.example/i, signal: 'acme CDN in page source' }],
  },
  async discover(url) {
    return { siteMeta: { title: 'Acme site' }, urls: [{ url, type: 'homepage' }] };
  },
  liberation: { removeSelectors: ['.acme-cookie-banner'] },
});

console.log(await detectPlatform('https://blog.acme-builder.example/'));
// { url: …, platform: 'acme-builder', confidence: 'high', signals: [ 'URL contains acme-builder domain' ] }
```

</details>

Once registered in-process, the platform flows through the main liberation
workflow with no further wiring: detection selects it, `discover` supplies the
routes, and its `liberation` hooks prepare source pages for the portable artifact.

## Claude Code consumer

A Claude Code plugin install runs the bundled MCP server — third-party code
cannot import into that process, so custom platforms are loaded at boot from
the `DATA_LIBERATION_PLATFORMS` environment variable (comma- or
whitespace-separated module paths). Point your `.mcp.json` (or project MCP
config) at a module whose default initializer receives the active registry API:

```jsonc
// .mcp.json (project-local MCP config)
{
  "mcpServers": {
    "data-liberation": {
      "command": "node",
      "args": ["scripts/mcp-launcher.mjs"],
      "env": {
        "DATA_LIBERATION_PLATFORMS": "/abs/path/to/my-platforms/acme.mjs"
      }
    }
  }
}
```

```js
// /abs/path/to/my-platforms/acme.mjs
export default function ({ registerPlatform }) {
  registerPlatform({ id: 'acme-builder', /* detection, discover, liberation */ });
}
```

The initializer receives `registerPlatform` from the running server. This keeps
registration attached to the correct registry when the plugin runs its
self-contained MCP bundle; importing the package root from this module would
load a separate module instance.

A failing module is reported on stderr and skipped; it never takes the server
or the built-in platforms down. `liberate_detect` then reports custom
platforms by id, and the MCP liberation and discovery workflows route to them.

## Adding a BUILT-IN platform (core contributor path)

1. Create `src/adapters/<platform>/` with `index.ts` (assembling the adapter)
   and `detection.ts` (its `PlatformDetection` signals) — the signals live
   with the platform, not in a central table.
2. Import the adapter in `src/platform/builtins.ts` and add it to the `builtins` list.
3. Update the supported-platforms table in `README.md`.

There is no enum, no switch, and no second registry to edit: detection and
adapter resolution read the same registry populated by the built-in registration loop.
