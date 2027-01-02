# Embedded runtime

Data Liberation exposes its existing product operations through a generic Node API:

```js
import {
  inspectSource,
  captureWebsite,
  checkFidelity,
  serveCapture,
  publishSite,
  registerPlatform,
  registerPublishTarget,
} from 'data-liberation/runtime';
```

`data-liberation` and `data-liberation/runtime` resolve to the **same module**, including the same platform and publish registries. The runtime uses the implementations used by the CLI and MCP, with no separate pipeline, destination policy or sandbox configuration.

Hosts that run captures as a separate step (Studio, WordPress.com's capture runner) should prefer the [CLI host contract](#cli-host-contract) to importing `captureWebsite`.

## CLI host contract

A host runs the `data-liberation` binary (`dist/cli.js`) from the verified [release asset](#release-asset), the same way it runs `wp static-site-importer import <path>`:

```sh
data-liberation <url> --json [--progress=json] --output <dir> \
  [--time-budget 13m] [--export-budget 3m] [--route-reserve 8s]
```

The CLI runs capture, export and the media stage (unless `--defer-media`), then exits. Every liberate option is accepted; `--json` cannot be combined with `--serve` (which never exits) or `--checkpoint` (which exports no site), and those combinations fail before any request.

**Result.** With `--json`, stdout carries exactly one JSON object followed by a newline, and nothing else. Human guidance, `[timing]` lines and logs go to stderr. Paths are absolute.

```json
{
  "outputDir": "/abs/out/example.com",
  "websiteDir": "/abs/out/example.com/website",
  "receipt": "/abs/out/example.com/capture-receipt.json",
  "complete": false,
  "entrypointCaptured": true,
  "missingRoutes": [{ "url": "https://example.com/shop", "code": "route_capture_failed", "reason": "…" }],
  "missingRoutesTotal": 1,
  "routesDiscovered": 12,
  "routesCaptured": 10,
  "routesSkipped": 0,
  "routesFailed": 1,
  "routesOmitted": 1,
  "media": { "total": 40, "done": 39, "failed": 1, "pending": 0 }
}
```

`complete`, `entrypointCaptured` and `missingRoutes` are the [usable partial capture](../README.md#usable-partial-captures) verdict; route counts match `captureWebsite`'s `summary` (`routesSkipped` counts pages reused with `--resume`, `routesOmitted` routes the route budget left out). `media` holds the media queue totals and is present only when the media stage ran (queued media existed and `--defer-media` was not set). A host imports any result with `entrypointCaptured: true`; it need not re-derive the verdict from the receipt. `missingRoutesTotal` is the full count. The CLI shows the first `missingRoutes` that fit in a 256 KiB JSON array, including when those fields are returned in entrypoint failure evidence. The capture receipt retains the full list of missing routes.

**Exit codes.**

| Exit | stdout | Meaning |
| --- | --- | --- |
| `0` | the result object | An importable capture: the entrypoint was captured. `complete` may be `false`. |
| `1` | empty | No importable capture, or invalid usage. The last stderr line is `{"error": "…", "code": "…", "evidence": {…}}`; `code` and `evidence` are present when the failure has them. A missing entrypoint is `code: "entrypoint_not_captured"` with `evidence.sourceUrl` and `evidence.cause`; an entry that redirects to a sign-in gate is `source_login_required` with `evidence.sourceUrl` and `evidence.targetUrl`; a refused source is `source_blocked_client`; a blank source is `source_has_no_content`. |

Unexpected failures, including otherwise unhandled exceptions and rejections, use the same last-line error format. A stack trace, when available for an error without a stable `code`, precedes that line.

**Entrypoint failure causes.** Group `entrypoint_not_captured` failures by `evidence.cause`, not by the human-readable `error` message. The values are `security_service_rejection`, `login_required` (HTTP 401), `sign_in_page` (a rendered sign-in gate), `http_forbidden`, `http_not_found`, `http_server_error`, `non_html`, `dns_failure`, `connection_refused`, `connection_dropped`, `certificate_error`, `timeout`, and `unknown`. An unrecognized or unrecorded reason is `unknown`.

**Progress.** `--progress=json` writes each capture progress event (the events `captureWebsite`'s `onProgress` receives) to stderr as one JSON line: `{"phase", "current", "total", "url", "unit", "urls"}`. `phase` is `discovering`, `capturing`, `media`, `finalizing` or `complete`; the other keys are omitted when the event lacks them (`unit` is `routes` or `documents`, the unit of `current`/`total`; `urls`, the routes selected for capture in capture order, arrives once on the first `capturing` event). It replaces the human `[liberate] n/m` progress lines; other stderr lines remain, so a host keeps the lines that parse as objects with a `phase` key and ignores the rest.

**Capture root.** `--output <dir>` is the base: the capture root is `<dir>/<hostname>`, the source's lowercased hostname plus any path, with characters outside `a-z0-9.-` replaced by `-` (`https://Example.com/blog/` → `example.com-blog`). The result's `outputDir` names it, so hosts should read it rather than rebuilding it. An importer reads:

- `capture-receipt.json` (`receipt`): the route table, assets, `producer` and `captureOptions`.
- The receipt's `websiteRoot` (`website`), relative to the capture root: the portable site (`websiteDir`).
- The receipt's `reports`: the capture-root-relative JSON sidecars to forward beside the site, including the receipt itself. Forward that list rather than hardcoding names; see [export publication](export-publication.md).

**Compare.** A host verifies its materialized copy with `data-liberation compare <outputDir> --candidate <url>`, run from the same package that made the capture, so the comparison reads the evidence format that package wrote. A default capture defers its reference; `compare` freezes it before its first comparison, or run `data-liberation reference <outputDir>` first.

Browser captures also persist [capture-owned image asset records](image-assets.md).
The receipt's exported assets carry `source_url`; verified image entries retain
all variant URLs and byte-verified original metadata.

## Standalone distribution

`await serveCapture(directory)` serves the owned portable `website/` using the
same clean-URL and asset resolver as fidelity comparison. The directory may be
the capture root or its `website/` directory. The returned `CapturePreviewServer`
provides `url`, `port`, `urlForPage`, and `close()`; the caller must close it in a
`finally` block. This helper makes no live-origin request and requires no browser,
so consumers can reuse source rendering without implementing another server.

### Shared parts and serving

The canonical `website/` may contain `parts/header-<sha256>.html` and
`parts/footer-<sha256>.html`. Each is an exact byte slice of a repeated site-level
semantic landmark. The filename hash is a stable initial identity, not an edit
lock: consumers may edit a part in place. Routes reference the part in position:

```html
<!--#include virtual="/parts/header-<sha256>.html" -->
```

`serveCapture` resolves real HTML comment nodes on the server for every HTML
request, preserving all other bytes. The browser receives a complete document,
without client fetching or an assembly script. Offline self-consistency uses the
same resolver, so shared IDs, links and remote assets are checked on every route.
Capture evidence and geometry source hashes are projected before extraction and
describe the expanded document. Parts are resources and do not enlarge the
receipt route table. Existing tree/ZIP reporting includes their stored bytes.

The resolver accepts exactly the comment syntax above, with a root-relative
`/parts/` path, a filename containing ASCII letters, digits, `_` or `-`, and an
`.html` suffix. Include-looking strings in scripts, attributes and raw text are
left untouched. Malformed directives, missing files, cycles, traversal and
symlinks fail: preview returns HTTP 500 with a resolution error and offline
comparison reports `include-unresolved`. Reads are bounded before allocation:
16 MiB per file, 64 MiB cumulative read/expanded document budget, 16 nesting
levels and 1,024 file reads per request. No expanded copy is written to disk.

A raw file server or `file://` does not resolve these comments. To serve without
DLA, use an include-aware server or compile the same grammar into expanded HTML
for deployment. Compilation must walk HTML comment nodes, preserve surrounding
bytes, and resolve bounded paths inside the website root. Consumer platform
support is maintained separately; the export is destination-neutral.

The committed **`dist/capture-engine.bundle.mjs`** now exports the full runtime. Its historical filename is retained for consumers that already pin that artifact. An embedded runner can import the file directly:

```js
import { inspectSource, captureWebsite, checkFidelity } from './capture-engine.bundle.mjs';
```

Node 22 or later is required. The bundle includes ordinary JavaScript dependencies. Importing it, registering platforms/publish targets, HTTP-only inspection and publishing to an in-process target work without Playwright or the source checkout.

Browser operations require separately provisioned **Playwright**, visible in an ancestor `node_modules` of the bundle. Browser capture checks Chromium before discovery and, if its executable is missing, runs that Playwright package's own CLI to install its required Chromium revision in the runtime user's cache (respecting `PLAYWRIGHT_BROWSERS_PATH`). Installation is bounded to three minutes; failed setup rejects with `browser-unavailable`. Pre-provision Chromium on network-restricted hosts. Read-only inspection and HTTP capture do not install browsers. The installed-package gate copies only `playwright` and its `playwright-core` dependency beside a relocated bundle before exercising the browser workflow. `single-file-cli` remains an optional external dependency of the existing freeze path. Runtime operations never install npm dependencies.

Use a tested immutable DLA revision and provision browser dependencies during environment construction. A dependency pin baked into an existing environment must be rebuilt to receive a newer bundle.

### Release asset

Each GitHub Release attaches the package's `npm pack` tarball, **`data-blocks-engine-capture-<version>.tgz`**. It contains exactly the published package files, including `dist/capture-engine.bundle.mjs` and the `src/` runtime assets its modules resolve relative to themselves. Consumers pin a release by URL and digest instead of cloning a commit:

- Resolve the newest stable release with `GET /repos/Automattic/data-liberation-agent/releases/latest` and select the `.tgz` asset. GitHub reports its SHA-256 in the asset's `digest` field (`sha256:<hex>`).
- Download `browser_download_url`, verify it against that digest, and extract with `tar -xzf <asset> --strip-components=1` so `dist/capture-engine.bundle.mjs` lands at the root of the target directory.
- Provision Playwright beside it as described above; the tarball does not include dependencies.

## Operations and failure behavior

Node source requests use only allowed addresses from the connection’s lookup. Source browser contexts check the peer address of main-frame documents, and Playwright API responses are checked before their content is used. Chromium applies its own address-space checks to subresources.

For a local source you control, pass `trustedOrigins` to `captureWebsite` or `inspectSource`, or wrap runtime calls in `runWithTrustedOrigins([origin], () => …)`. Trust matches the exact scheme, host, and port. Copies served by this process are allowed on their registered loopback origins while their servers are running. For a plain static file server, pass `staticFiles: true` to `captureWebsite` together with the source's exact origin in `trustedOrigins`. Capture compares query variants with their query-free address using a bounded light render. Matching content shares one route, preferring the query-free address when it matches; form state alone does not make a separate route. Distinct variants and variants the capture cannot verify (including in HTTP-only acquisition) keep their own routes. The receipt records the aliases and their proof. Directory/index aliases still require byte-identical responses. Exported links preserve queries and fragments.

| Operation | Inputs | Result and failure contract |
| --- | --- | --- |
| `inspectSource(url, options?)` | Bounded discovery/rendering options; `rendered: false` selects HTTP-only | `SourceInspection`, including complexity factors, coverage, unknowns and issues. Missing browser support becomes `browser-unavailable` and unknown complexity. Invalid input or an unrecoverable entry request rejects. |
| `captureWebsite(options)` | `url`, `outputDir`, optional `routeLimit`, `routeSelection`, `resume`, `captureImages`, `learnFluid`, `strict`, `trustedOrigins`, `referenceSample`, `producerPackage`, `onProgress` | `CaptureResult` with receipt path, route counts (including `summary.routesOmitted`), `complete`, `entrypointCaptured`, `missingRoutes` and `unresolvedAnchors`. A partial site still resolves with `complete: false` unless `strict: true`, which rejects with `IncompleteCaptureError`. Callers must inspect `complete` rather than inferring coverage from counters; `isUsableCapture(result)` applies the recommended [usable partial capture](../README.md#usable-partial-captures) policy. `routeLimit` (positive integer or `'all'`) is the [route budget](../README.md#route-budget) shared by browser and HTTP acquisition: default observed-time admission within `DEFAULT_CAPTURE_TIME_BUDGET_MS` (17 minutes) for browser capture and `'all'` for HTTP. An explicit limit overrides default time admission. It keeps the entrypoint plus an even, deterministic spread of the inventory and bounds linked-page admissions too. Each omitted route is a `route_omitted_by_budget` entry in `discoveryDiagnostics` and counts in `summary.routesOmitted`, not in `routesFailed` or `missingRoutes`; omission does not make the capture incomplete, so a caller that needs the whole source checks `routesOmitted === 0` or passes `'all'`. `routeSelection` is `'discovery-order'` (default) or `'template-coverage'`, which keeps one route per [template group](../README.md#template-coverage-selection) first and writes `template-groups.json`. The receipt records `producer` (`name` and `version` from this package's metadata, plus `package` verbatim when the caller passes `producerPackage`, e.g. the release asset URL it installed) and `captureOptions`, the resolved options that decide route coverage and reference evidence, including `referenceSample` and `deferReference`. `trustedOrigins` names the origins the caller vouches for — absolute http(s) URLs such as `http://localhost:8884/` for a development site on its own machine; exactly those origins (scheme, host, port) bypass the SSRF guard's loopback/private-host rejection across the whole run, every other internal target and redirect hop keeps today's checks, and an empty list is the default behavior. Invalid values reject before any request. Setup errors reject. Export publication rejects while another export holds the run lock; it does not rematerialize over that writer. Pre-commit failures restore the previous public generation; a post-commit cleanup failure retains the new generation and recovery state. Preview and fidelity-reference updates run after that publication. Output follows the existing cwd-local path contract. See [export publication](export-publication.md). |
| `checkFidelity(options)` | `directory`, optional `stage`, `routes`, `widths`, `states`, screenshots/settling/log callback, optional `candidateUrl`, `candidateRoutes` and `sourceObservations` | `FidelityReport`. Defaults to frozen source → capture at 390/768/1440; with `candidateUrl`, portable capture → candidate. Missing/stale evidence stays pending/unproven and cannot pass. Explicit `stage: 'drift'` preserves live-source sampling, observation injection and motion contracts. See [reference contract and evidence](fidelity-reference.md). |
| `publishSite(options)` | `directory`, `target`, optional credentials/log callback | `PublishResult` from the selected target. Publishing is an explicit operation. `directory` is a liberated run directory or its `website/` directory, as for `checkFidelity`; any other directory rejects before staging, attribution or upload. Target and setup failures reject; optional attribution runs in disposable staging. |

Types are exported for all options/results, including `InspectOptions`, `CaptureOptions`, `CaptureResult`, `FidelityCheckOptions`, `FidelityReport`, `PublishSiteOptions`, and `PublishResult`.

An application can compose these operations while keeping its acceptance policy explicit:

```js
export async function prepareSource(url, outputDir, acceptSource) {
  const inspection = await inspectSource(url, { sampleLimit: 5 });
  if (!acceptSource(inspection)) throw new Error('Source needs review');

  const capture = await captureWebsite({ url, outputDir });
  if (!capture.complete) throw new Error('Capture is incomplete');

  const comparison = await checkFidelity({ directory: outputDir });
  if (!comparison.pass) throw new Error('Captured site failed fidelity checks');

  return { inspection, capture, comparison };
}
```

Inspection and comparison are advisory/results APIs, not automatic gates inside capture. Capture can emit existing diagnostic logging; a host that reserves stdout for its own protocol must account for that output. All asynchronous operations should be awaited so browser/context cleanup completes.

## Extension points

Import registration and operations from this runtime entry. Custom platforms contribute discovery, inspection signals and cleanup rules through [`registerPlatform`](platform-api.md). Destinations contribute publishing and optional attribution through [`registerPublishTarget`](source-cleanup.md). The bundle and package share the exact public contract; callers need no internal `src/` imports or MCP transport to use it.

## Verification

Tracking: https://github.com/Automattic/data-liberation-agent/issues/215

```sh
npm ci
npm run setup:browser
npm run build
npm run test:package
npm test -- --maxWorkers=2 --testTimeout=45000
```

`test:package` installs the packed package into a separate consumer and verifies runtime/root module identity and TypeScript imports. It then copies just the committed bundle into two standalone directories:

1. **No dependencies:** real HTTP inspection, graceful missing-browser inspection/comparison failure, custom platform registration, and in-process publishing with destination attribution.
2. **Only Playwright/core provisioned:** rendered inspection of JS-created application content, custom-platform capture with cleanup, comparison of the portable artifact, rejection of deliberately removed owner content, and publishing without modifying the canonical artifact.

The workflow is implemented in `scripts/test-runtime.mjs` and runs against a local HTTP fixture. It asserts emitted artifacts and outcomes, rather than only export names. It performs no external publish.

AI assistance: OpenAI gpt-6-astra via OpenCode implemented and verified this generic distribution change directly in an isolated worktree under Chris Huber's direction.
