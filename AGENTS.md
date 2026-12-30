# AGENTS.md — Instructions for AI Agents

## Overview

`data-liberation-agent` copies a website into a complete, portable HTML site. HTML is the contract: the liberated directory is the deliverable. Shared-part comments require include-aware serving or compilation; expanded pages run without this tool, a browser assembly runtime, or any destination platform.

The product is four verbs, and everything else exists to serve them:

```
data-liberation <url>                 liberate
data-liberation inspect <url>         inspect
data-liberation compare <run-dir>     verify
data-liberation publish <run-dir>     publish
```

Three entry points share the same code: the CLI (`src/cli.ts`), the MCP server (`src/mcp-server.ts`), and the `liberate` skill, which drives the CLI. MCP exposes the same four verbs and calls the same functions — it is a transport, not the architecture. Adding pipeline phases to it recreates a surface that has to be maintained against every refactor and invites callers to reimplement the CLI. `inspect` is a bounded, read-only, destination-neutral assessment; it must report sampling coverage and unknowns rather than predict destination compatibility.

The platform registry (`src/platform/`) owns built-in and consumer platform registration plus automatic detection. Add a built-in to the `builtins` list in `src/platform/builtins.ts`; consumers use the public `registerPlatform` API documented in `docs/platform-api.md`.

## Pipeline

```
url → detect platform → discover routes → capture each route in a browser
    → learn how the source reflows → export → localize → self-contain → website/
```

- `src/lib/capture.ts` — orchestrates a run.
- `src/lib/screenshot/` — the browser work: rendering, settling, DOM capture, CSS aggregation, interaction capture, fluid learning.
- `src/lib/capture-export.ts` — captured routes → the portable `website/` tree; published by `export-publication.ts` (`docs/export-publication.md`).
- `src/lib/portable-media-plan.ts`, `portable-media.ts`, `portable-resources.ts` — the media plan, admitted-media copying, and captured-resource copying/rewriting.
- `src/lib/captured-url-spelling.ts` — names each captured URL in staged pages, stylesheets and interaction states as capture stored it, before any lookup by spelling.
- `src/lib/fallback-sources.ts` — an adapter's replacement image source ships only once acquired; otherwise the captured source it kept is restored at export.
- `src/lib/shared-stylesheets.ts` — shared inline stylesheets hoisted, localized and deduplicated across staged routes.
- `src/lib/capture-export-evidence.ts` — the single owner of evidence, report and receipt projection.
- `src/lib/responsive-strategy/decisions.ts` — `RESPONSIVE_DECISION_TABLE` for capture and export (`docs/document-selection.md`).
- `src/lib/responsive-assembly.ts` — renders the selected document assembly and records its evidence (`docs/document-selection.md`).
- `src/lib/screenshot/device-mode.ts` — gathers `dual` / `reflow-only` and width-switch evidence (`docs/document-selection.md`).
- `src/lib/screenshot/fluid-capture.ts`, `fluid-baseline.ts` — execute the fluid width sweep against the in-page baseline (`docs/document-selection.md`).
- `src/lib/screenshot/load-geometry.ts` — inline geometry a script writes once from its load width, measured with fresh loads and carried as width-scoped rules (`docs/document-selection.md`).
- `src/lib/screenshot/runtime-widgets.ts` — third-party runtime widget removal and runtime-owned region marking.
- `src/lib/screenshot/motion-hold.ts` — holds source motion so `website/` and the frozen reference show one moment.
- `src/lib/screenshot/player-swap.ts` — players that swap a still for a `<video>` after load; a document taken before the swap is captured again.
- `src/lib/screenshot/scripted-links.ts` — scripted `[role=link]` destinations, lowered to `<a href>` at export.
- `src/lib/screenshot/dynamic-content.ts`, `selectable-set-capture.ts`, `layout-geometry-capture.ts`, `interaction-capture.ts`, `page-helpers.ts` (consent banners), `screenshotter.ts` (`capturePageHtml` document serialization) — interaction and layout probes, each split into `*-facts.ts` collectors and `*-decisions.ts` (see "Page facts and decisions").
- `src/lib/screenshot/stepped-flow-capture.ts` — walks quizzes, wizards and multi-step forms on a disposable page (`disposable-probe.ts`) and records each step and observed ending (`docs/contracts/capture-evidence.md`).
- `src/lib/screenshot/closed-worker-requests.ts` — attributes requests to web workers over CDP, so the network wait drops those a closed worker left open.
- `src/lib/screenshot/disclosure-control.ts` — when a disclosure's declared trigger is not rendered, finds and proves the visible button that toggles its panel.
- `src/lib/screenshot/forbidden-routes.ts` — after the pool, records a 401/403 only some non-entry routes answer as absent (`route_not_found`), not failed.
- `src/lib/screenshot/chrome-reuse.ts` — shared-chrome popup states probed once at the entrypoint and reused on matching routes.
- `src/lib/self-contain.ts` — strips anything that would still reach the network, except images whose download failed: those keep their source URL unless the source answered 404 or 410.
- `src/lib/screenshot/rule-match-facts.ts`, `rule-match-decisions.ts`, `rule-matches.ts` — the box-tree sidecar's per-viewport author-rule match table (`docs/box-tree-v2-validation.md`).
- `src/lib/screenshot/panel-box-trees.ts`, `src/lib/export-state-box-trees.ts` — an opened panel's box-tree evidence, recorded per pass and bound to the state markup in `interaction-states.json` (`docs/contracts/capture-evidence.md`).
- `src/lib/painted-box-evidence.ts` — measured paint from a document's bound box tree; export's empty-scaffolding prune (`renderedHtml`) never removes a box the capture measured painting.
- `src/lib/liberated-run.ts` — resolves the run or `website/` directory argument for `compare`, `publish` and `serveCapture`; rejects a directory without a receipt.
- `src/lib/static-server.ts` — the include-aware preview server shared by `--serve`, `compare` and self-consistency; `src/lib/css-scope.ts` — CSS parsing, selector scoping and stylesheet projection for export.
- `src/lib/shared-chrome.ts` — the final export step: shared landmark ranges become `website/parts/` include resources.
- `src/lib/site-includes.ts` — the include grammar and bounded resolver for preview serving and offline fidelity.
- `src/lib/source-request-governor.ts` — one per-origin request governor: concurrency, `Retry-After`, throttle episodes, readiness accounting, and the Node-side source identity (`sourceUserAgent`).
- `src/lib/hydration-classes.ts` — pre-hydration class tokens for HTTP-acquired routes (`template-grouping/fallback.ts`): removed classes learned site-wide from up to three browser-captured routes' server HTML vs captured DOM, applied by identity (unique id or tag plus a kept class), never by template; still-hidden `main` content reports `http_route_content_hidden`.
- `src/lib/template-grouping/` — template grouping; `decisions.ts` holds `TEMPLATE_DECISION_TABLE`, one test row per rule.
- `src/lib/template-grouping/image-views.ts` — proves from server HTML that a route only shows one image of the page linking to it (`route_image_view`), and points links at the image (`docs/generic-discovery.md`).
- `src/lib/diagnostics/` — `codes.ts`, the typed `DiagnosticCode` union of every emitted code by owning stage; `schemas.ts`, every sidecar `schema` version string. Codes and schema strings are a contract: never rename one, add a new one.
- `src/lib/fidelity/` — the gate. See below.
- `src/lib/publish/` — the destination boundary.

## Page facts and decisions

Browser probes split page work from decisions. A `*-facts.ts` module holds self-contained in-page collectors that drive or read the live document and keep live element references on one in-page probe object (a `JSHandle`); each collector runs as `probe.evaluate(collector, args)`, because the probe realm (`browser-kit/probe-intrinsics.ts`) resolves handles only at the top level. A `*-decisions.ts` module turns those facts into verdicts in Node, covered by a browser-free table test, and a `*-realm.test.ts` runs the path through the probe realm. Work stays in-page only when each step reads geometry the previous mutation just changed, or runs inside a MutationObserver callback; the module header says why.

Each module's header comment holds its rules. Read it before changing the module, and update it with the behaviour.

## Adapters

An adapter contributes platform knowledge to discovery and capture. It never owns a destination.

`liberation?: LiberationHooks` removes platform-specific chrome before portable HTML, screenshots, and mobile variants are produced. Use it for source-specific capture behavior.

```ts
interface PlatformAdapter {
  id: string;
  detect(url: string): boolean;
  discover(url: string, opts): Promise<unknown>;
  probe?(url, urls, opts): Promise<unknown[]>;
  capture?: AdapterCapture;
}
```

`AdapterCapture` (`src/adapters/page-actions.ts`) is the seam for behaviour that only a platform can know:

- `removeSelectors` — chrome removed from the live page before anything is captured.
- `prepare(page, ctx)` — imperative escape hatch, run after removals.
- `responsiveImages(page, ctx)` — the per-viewport image variants a platform's runtime settled on.
- `probeExclusions` — platform-runtime regions interaction probing never drives (`src/lib/screenshot/probe-exclusions.ts`).
- `runtimeEmoji` / `regionLabel` — emoji runtime restoration and compare's pixel-region names; WordPress origins get both from `src/adapters/wordpress-origin/`.
- `telemetryRequest(url)` — the platform's own logging endpoints, left out of readiness waits. Only declare endpoints shown to be telemetry.

The hooks are best-effort: a throw is swallowed and capture continues.

**Keep destination knowledge out of the adapter interface.** Adapter hooks describe the source platform; destination policy belongs to consumers.

To add a built-in platform: create `src/adapters/<platform>/` with an `index.ts` that assembles the adapter from focused siblings, add it to the `builtins` list in `src/platform/builtins.ts`, and update the README table.

## The fidelity gate

`compare` is what makes the one-for-one claim defensible, and it runs in two tiers because they answer different questions at wildly different cost.

- **Self-consistency** (`src/lib/fidelity/self-consistency.ts`) — every route, offline, milliseconds. Anchors resolving to exactly one target, internal links landing on a real file, no asset still pointing at the origin. Links resolve through the same resolver the preview server uses, so a dangling link it reports is one a reader would hit.
- **Frozen fidelity** (`src/lib/fidelity/check.ts`) — all receipt routes by default, in a browser, against capture-session source evidence at 390/768/1440 in baseline state. Missing/stale/ambiguous evidence stays unproven. A candidate selects portable capture → candidate materialization; only explicit `--stage drift` revisits the live source with route sampling, unsampled widths and interaction checks. See `docs/fidelity-reference.md`.

`src/lib/fidelity/refused-images.ts` — a picture the source's own request was refused but the copy shows: accepted only where the reference recorded the refusal, with that one image broken as on the source for the comparison.

`src/lib/fidelity/reordered-lists.ts` — a shared list the export kept in desktop order: compared in the phone order the export recorded (`src/lib/reordered-lists.ts`), up to the recorded width.

`src/lib/fidelity/source-observations.ts` — the reusable source observations of `--source-observations`; its key must hold every input that can change an observation.

An observation splits page work from decisions: `src/lib/fidelity/page-facts.ts` holds self-contained in-page collectors that only read the live document (geometry, computed style, painted ranges, font checks, fetched image bytes, scroll and click responses) and return plain facts; `src/lib/fidelity/measure-decisions.ts` turns those facts into the measured observation in Node (thresholds, filters, text reconciliation, link targets, hashes). Put new thresholds and comparisons in the decision module, where a fixture test covers them without a browser.

By default capture records the homepage's alignment evidence in `reference-stage.json` rather than running reference cells. `compare` or `data-liberation reference <dir>` freezes the reference on demand; `--reference-sample <n|all>` opts into freezing it inline. See `docs/fidelity-reference.md`.

Both must pass for exit 0 within the declared scope. Baseline excludes dialogs, zoom and motion; downstream acceptance must request required states or leave them pending. When adding a check, put it in the cheap tier if it can be answered from disk.

Three things the gate has been wrong about before, all worth remembering:

- The source is not what a visitor's first load shows. Capture dismisses takeover modals and consent banners before it serializes, so the copy never has one; comparing that copy to a live source with its banner still up measures two different documents, and every route fails by exactly the banner's length. Both sides now run the same `dismissOverlays` primitive, and `compare/overlay-evidence.json` records what came off each side.
- Resolving is not the same as resolving correctly. `getElementById` returns the first match, so a fragment duplicated across the desktop and mobile documents reported success while sending the reader to the hidden one.
- A route is not a URL path. A site captured at a subpath serves its entrypoint as the copy's `/`, so resolving routes against the source origin asks the live site for a page that was never captured — and a 404 page then becomes the thing the copy is compared to.

## Fluid capture

A copy is only faithful at the width it was captured at, because platform runtimes write inline pixel geometry that survives serialization while the runtime that computed it does not. Rather than freezing one width, capture sweeps widths with the source's runtime alive, fits a model per element (constant, proportional, floored, or a genuine breakpoint), and emits the result as ordinary CSS that needs no runtime. Elements that fit badly stay frozen. `source-profile.json` records what was measured. See `docs/document-selection.md` for responsive strategy and the headers of `fluid-capture.ts` and `chrome-reuse.ts` for the sweep and shared-chrome probing.

## Resume state

- `extraction-log.jsonl` (`ExtractionLog`) — append-only per-URL dedupe. Source of truth for "did we process this URL".
- `session.json` (`ImportSession`) — stage, original opts, counters. Single-writer, atomic rename; corrupt files become `session.json.corrupt.<ts>` rather than being silently deleted.
- `media-stubs.json` (`MediaStubStore`) — per-asset status with a retry cap, so permanently-broken URLs stop retrying across resume runs.
- `sections/<slug>.json` (`SectionSpecsStore`, `src/lib/replicate/`) — per-URL `extractFull` output, read only by the semantic evidence sidecar and section media download; bump `SECTION_SPECS_SCHEMA` whenever `SectionSpec` changes.

Reuse is opt-in: a plain re-run recaptures, and `--resume` is what reports `reused`.

## Build and distribution

- `src/index.ts` is the generic public product API. Package imports (`data-liberation` and `data-liberation/runtime`) resolve to the same committed `dist/capture-engine.bundle.mjs`, sharing one set of extension registries. `src/capture-engine.ts` re-exports that API; its filename is historical. Keep runtime browser imports lazy so HTTP-only inspection and registration remain available without Playwright. `npm run test:package` exercises actual browserless and browser-backed workflows from relocated bundles, plus installed types and registry identity. See `docs/runtime-api.md`.

- `.mcp.json` starts the server through `scripts/mcp-launcher.mjs`: dev checkouts run `src/` via tsx, plugin installs run the committed bundle `dist/mcp-server.bundle.mjs`. The launcher only falls back to the bundle when dependencies do not resolve, so a dev environment never runs a stale dist.
- Committed bundles support dependency-free plugin installs. The serialized `Release` workflow owns `dist/` on **main**: build, package integration, and tests pass before bundles are committed, checked for reproducibility, and handed to Homeboy for release. A concurrent merge rejects the normal push; the queued run rebuilds the latest main. GitHub-token commits do not trigger another push workflow.
- Feature PRs contain source and tests, with `dist/` unchanged from their merge-base. Run `npm run build` and `npm run test:package` locally, then restore generated output before committing (`git restore --source=HEAD --staged --worktree -- dist`). CI rejects PR-authored `dist/` changes and tests freshly built bundles rather than stale committed bytes. For an older PR that already committed bundles, restore `dist/` from `git merge-base HEAD origin/main` and commit that restoration. Merge main normally afterwards. Bundles are never hand-merged. Main can briefly carry the previous bundles until the distribution job completes; dependency-free consumers should pin a successful release, and source checkouts should build locally.
- `playwright` and `single-file-cli` stay external to the bundle behind guarded dynamic imports that degrade with install guidance.
- Playwright's Chromium is not installed on `npm install`. Run `npm run setup:browser` once.

## Non-obvious details

- Put ad-hoc probe scripts in `.tmp-probe/` so they stay out of version control.

- **The MCP server is one long-lived process — editing `src/` does not hot-reload it.** ESM modules are cached per process, so a re-called tool keeps running the code loaded at server start. Restart it after editing. Vitest always uses on-disk source.
- Liberation writes the site and exits. `--serve` opts into a server that holds the process until interrupted. Anything automated should not pass it.
- Guidance goes to stderr; stdout stays the machine-readable result.
- `validateOutputDir` rejects paths containing `..` or outside `process.cwd()`. Tests use a cwd-local `.tmp-test/` directory rather than `os.tmpdir()`.
- Same-origin enforcement: an entry URL off the `url` argument's origin throws `SameOriginViolation` (an `IntegrityError`); any other discovered URL off that origin is dropped before capture as a `route_off_origin` finding.
- Test fixtures use `http://localtest.me:<port>` because loopback URLs are refused. `test/localtest.mjs` (a vitest setup file) resolves that name to 127.0.0.1 for Node, child processes and every launched Chromium; do not pass `--host-resolver-rules` by hand.
- Media filename collisions use numeric suffixes (`-2`, `-3`), not hashes.
- `detect-platform` uses domain-level URL patterns and HTTP fingerprinting — no path-based detection. Sites detecting as `unknown` resolve to the `default` adapter via `resolveAdapter`, so "No adapter available" is unreachable.
- Scrolled-state screenshots are skipped silently when a page is too short to have a distinct scrolled state.
- Screenshot capture restarts the browser every 100 URLs at batch boundaries to bound memory.
- Cross-origin stylesheets are skipped when aggregating design tokens — their `.cssRules` throw.

## Failure classes

A problem confined to one unit degrades that unit and records a finding; only integrity violations fail a capture closed (#761). Every `throw`, `Promise.reject(…)` and `reject(…)` in a `new Promise` executor on the capture → export path (`src/lib/**` and `src/adapters/**`, except the `compare`, `publish` and `inspect` verbs and the `--serve` preview) declares its class in one of two ways:

- Throw `IntegrityError` (`src/lib/failure-class.ts`) or a subclass. The guard also maps built-in programmer errors (`TypeError`, `RangeError`, …) to `programmer`, and `TimeoutError` and `BodyTooLargeError` to `operational`.
- Otherwise, annotate the throw line or the line above: `// failure-class: integrity`, `operational`, `programmer`, or `representability:<unit>`. The unit is required and is one of `item`, `block`, `page`, `route`, `asset`, `stylesheet` or `profile`. A representability site should become a dropped unit plus a finding, not a throw.

The annotation is a declaration; runtime containment still follows `isIntegrityError`. `src/lib/failure-class-guard.test.ts` enforces this. Sites that were unclassified when the guard landed are listed in `src/lib/failure-class-baseline.json`, keyed by file and normalized site text. That baseline only shrinks: the test fails on a new unclassified site and on an entry whose site is gone. When you classify or remove a baselined site, lower or delete its entry.

## Verifying a change

Run the gate against a real site, not only the unit tests:

```bash
data-liberation https://example.com/ --output /tmp/check
data-liberation compare /tmp/check/example.com
```

Claims about behaviour should come from a command that was actually run. Documented behaviour in this repository has been wrong before — reuse was described as automatic when it needs `--resume`, and an anonymous publish was described as returning a live URL when the space is private until claimed.

## Test cost

Ship a fix with the cheapest test that fails when the fix is reverted, usually a unit test of the pure function. Add a real-Chromium end-to-end test when the behavior exists only end to end. Reuse an existing pipeline run in the same file with `beforeAll` where possible, run one browser pass per behavior rather than per parameter value, and state the expected wall time in the PR. This keeps coverage focused: 81 browser-test files accounted for more than 99% of test time, and PR CI grew from about 2 minutes in mid-September to about 19 minutes on Oct 8.

CI adds up the time of every test file and fails when the total passes the budget in `.github/scripts/check-test-time.mjs`; the job summary lists the slowest files. Make the new tests cheaper first. If the coverage is worth the time, raise the budget in the same PR and say why.

Capture waits for sources that react late (`src/lib/screenshot/settle-windows.ts`). `test/settle-windows.ts` shortens those waits in every test, because fixtures answer at once. A test whose fixture reacts late on purpose calls `useShippedSettleWindows()` first. Add new waits of this kind to `SETTLE_WINDOWS`, not as a local constant.
