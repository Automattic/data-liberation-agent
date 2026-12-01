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
- `src/lib/capture-export.ts` — turns captured routes into the portable `website/` tree: route paths, link rewriting, media localization, diagnostics. It consumes one responsive assembly result rather than classifying and assembling separately, and localizes one portable media plan rather than re-selecting families while copying. Publication of that tree and the export-owned root sidecars is one same-filesystem transaction (`src/lib/export-publication.ts`). Pre-commit failures restore the previous public generation; post-commit cleanup failures keep the new generation. A stale recoverer is not stolen, and a malformed journal fails closed. See `docs/export-publication.md`.
- `src/lib/portable-media-plan.ts` — the portable media plan. One pass over retained pages records which known reference strings meet the raw replacement-boundary check, then releases each page. Each family gets one eligibility, homepage-priority, byte-budget, and content-hash decision, in the original family order. The plan owns the existing rendition limits.
- `src/lib/portable-media.ts` — admitted-media materialization. It consumes the plan and retained family references, copies/deduplicates files in family order, allocates names and projects exclusion/failed-media fallbacks. Its stage-owned indexes seed resource materialization; the returned media summary and diagnostics feed evidence projection.
- `src/lib/portable-resources.ts` — captured-resource materialization. It owns recursive dependency copying, cycles, collision/deduplication state and captured-response media fallback. Media indexes are read-only seeds; the stage returns assets, local paths, replacements and diagnostics for page/evidence projection. Embedded HTML uses the caller's page-sanitization policy. A captured stylesheet is rewritten only by its own references, keyed by the URL resolved against that stylesheet, so identical relative spellings in different sheets stay distinct. Shared asset/path primitives live in `portable-assets.ts`; dependency and replacement semantics live in `portable-references.ts`.
- `src/lib/shared-stylesheets.ts` — shared inline stylesheet materialization. It records source hoisting restrictions before sanitization, groups eligible styles across distinct staged route documents, localizes and deduplicates emitted CSS, and rewrites the private staged pages in place. It returns emitted assets, served paths and bounded diagnostics.
- `src/lib/capture-export-evidence.ts` — evidence ownership. It indexes bounded source asset references before localization, builds semantic shards, then projects geometry, source profiles, state summaries, cleanup coverage, diagnostics and the receipt into the private generation after rendering. Report and receipt decisions share one owner.
- `src/lib/responsive-assembly.ts` — one responsive assembly. The source pair is the raw captures: it decides the binding phone-only body-class gate and which documents are assembled. A raw collapse is rendered from that same analysis. A raw structural dual is assembled from the already-normalized portable pair, and that emitted analysis — not a second look at the source pair — is what the receipt records. Portable rendering stays ordered around the choice: dual inputs are already normalized; a raw collapse is normalized after assembly. A missing body ships the desktop document alone and records that, even when the source pair had a binding gate. Middle width-range documents (`portableMiddleHtml`) always take the structural dual path and ship as further wrappers between the mobile and desktop documents, never collapsed.
- `src/lib/screenshot/runtime-widgets.ts` — script attribution installed before source scripts. Fixed-position `<body>` children created and inserted by scripts from a third-party registrable domain are removed before interaction evidence and every HTML serialization, with a `third_party_runtime_widget_removed` profile diagnostic naming root and script origin. Authored nodes, first-party script output and in-flow third-party content stay. An in-flow interactive root (form or form controls) that a cross-origin script created inside an authored container holding that origin's `<script src>` keeps its rendered DOM as visual reference; export marks it `data-blocks-engine-capture-runtime-owner="runtime-<hash>"`, records the embed script's origin, path and declarative `data-*` attributes in the `runtime-owned-regions` source evidence, and reports `third_party_runtime_region_marked`. The script itself is never shipped; same-origin output and the HubSpot declarative restore are unaffected.
- `src/lib/screenshot/motion-hold.ts` — one moment for a route's serialized documents and its frozen reference. An init script lets capture and reference hold the source's pre-existing timeouts, intervals and animation frames (probe timers registered during a hold still run); the source's state is paused, never rewritten. Capture holds across its baseline serialization and records painted text/image tokens plus those seen rotating; later profiles and every reference cell wait, held, until rotating tokens agree (bounded; at another width a hidden/painted swap against capture is responsive when a held width round trip reproduces capture and restores the cell; otherwise it counts only once it changes on its own within a bounded watch), so an autoplaying carousel shows one slide in `website/` and the reference.
- `src/lib/screenshot/scripted-links.ts` — scripted same-origin links (`[role=link]` without `href`). Candidates are stamped before the baseline is serialized; after every other probe, each is clicked in place and the Navigation API `navigate` event supplies its destination and is cancelled, so the page never leaves the captured document (a re-rendered route is restored with `popstate` and candidates are re-identified by signature). Bounded per route profile; per-profile counts go to the manifest and the receipt's `scriptedLinks`. Export lowers each profile's resolved stamps to `<a href>` (attributes kept, `role` dropped) before route-link rewriting maps them to portable paths; unresolved ones stay as authored.
- `src/lib/screenshot/dynamic-content.ts` — disclosure hydration (`hydrateDisclosureContent`) as a sequence of in-page collectors and Node decisions. `dynamic-content-facts.ts` holds self-contained collectors that drive and read the live document (activations, mutation observation, restores, write-backs) and keep live element references on one in-page probe object passed back as a `JSHandle`. Each collector runs as `probe.evaluate(collector, args)`, never with the handle nested in an argument object: capture's probe realm (`browser-kit/probe-intrinsics.ts`) resolves handles only at the top level; `dynamic-content-decisions.ts` owns candidate selection, eligibility, verdicts, normalization and swap plans, and record folding, covered by a browser-free fixture test. A decision that feeds a later mutation runs in Node between two evaluates.
- `src/lib/screenshot/selectable-set-capture.ts` — selectable-set and choice-group capture (`captureSelectableSetStates`), split the same way. `selectable-set-facts.ts` builds one in-page probe (`createSelectableProbe`, then `extendSelectableProbe` on the same object) and runs per-group collectors on it: group discovery, bounded member activations and observation windows, choice-group restores and replays, shared-region drives and restores. `selectable-set-decisions.ts` owns initial-selection, discovery folding, shared-region choice, group verdicts, replay verdicts and record projection, covered by a browser-free table test; `selectable-set-realm.test.ts` runs it through the probe realm.
- `src/lib/screenshot/layout-geometry-capture.ts` — layout-geometry capture (`captureLayoutGeometry`), split the same way. `layout-geometry-facts.ts` holds the wrapper list on one in-page probe and runs collectors on it: batched structural reads, the real wrapper removal measured and restored, and `data-blocks-engine-capture-geometry-id` marks. `layout-geometry-decisions.ts` owns eligibility, the removal verdict, identities and omission counts, covered by a browser-free table test; removals run in batches no larger than the observations still allowed, so no wrapper moves that a one-at-a-time pass would not move. `layout-geometry-realm.test.ts` runs it through the probe realm.
- `src/lib/screenshot/fluid-capture.ts` — the fluid width sweep, split the same way where page work and decisions separate. `fluid-capture-facts.ts` holds collectors that run with the baseline state handle as the receiver (`baseline.evaluate(collector, arg)`): tagging, per-width measurement facts (literal style, parsed inset/translation/scale, parent box, origin, clip box, and the in-task redundant-minimum probe), positions, sibling groups, perpetual and script-moved ids, capture-width translations, inline pixel declarations, final capture-width owner state, the apply/verify pass, and the viewport-height probe's marks, reads and lift writes. `fluid-capture-decisions.ts` turns them into values/containers, folds them into observations, fits a model per element and property and chooses its declaration (`learnFluidDeclarations`), validates final transforms/offsets, folds verification into model kinds, and fits viewport-height lifts between probes, covered by browser-free table tests; `fluid-capture-realm.test.ts` runs learning through the probe realm. Tagging stays one in-page task because it must bind before a resize handler can replace the tagged nodes; the rest wait and the apply/verify pass stay in-page because each poll or verdict reads geometry the previous mutation just changed.
- `src/lib/screenshot/chrome-reuse.ts` — shared-chrome reuse, split the same way. `chrome-reuse-facts.ts` builds one in-page landmark probe (`createChromeLandmarkProbe`) holding the chrome roots and their elements, and runs collectors on it as the receiver: structure and text, computed styles for the roots Node chose, root marks; plus selector anchoring and reuse marks. `chrome-reuse-decisions.ts` owns signatures and positional id labels, style hashes, matching, evidence choice, state rewriting, anchoring verdicts and route decisions, covered by a browser-free table test; `chrome-reuse-realm.test.ts` runs it through the probe realm.
- `src/lib/self-contain.ts` — strips anything that would still reach the network.
- `src/lib/shared-chrome.ts` — the final export step, after evidence projection and before atomic publication. Exact site-level semantic landmark ranges become `website/parts/<role>-<sha256>.html` only when two or more route documents share them and total bytes decrease (including the part). Neutral root wrappers are allowed; content-local chrome and real variants stay distinct. A region whose route copies differ only in route-local attributes (`data-blocks-engine-node-id`, `aria-current`, `aria-selected`, and class names with an `active`/`current`/`selected` token such as `header-nav-item--active`; grouping key only) is shared on no route, so every route keeps the same landmark structure. Apply all replacements against one original byte sequence, without DOM serialization. Never overwrite an existing resource. Parts are resources, never receipt routes; no parallel authoring tree or manifest owns them.
- `src/lib/site-includes.ts` — shared HTML-comment parser and bounded root-contained resolver used by preview serving and offline fidelity. Grammar is exactly `<!--#include virtual="/parts/<safe-name>.html" -->`; include-looking raw text/scripts are not directives. Missing, malformed, cyclic, escaping, symlinked and over-limit includes fail visibly. Evidence and geometry hashes describe resolved bytes, not compact comments. A plain static server must compile includes or support them itself; browsers do not assemble parts.
- `src/lib/source-request-governor.ts` — one governor per source origin, owned by the capture and shared by template grouping and HTTP acquisition: bounded concurrency, the only `Retry-After` parser, a throttle drops to one in flight and retries the request, successes recover the limit. The learned rate ceiling paces requests for one throttle episode (the source's pause plus a throttle-free recovery window); a throttle in a later episode keeps it for the rest of the capture. Light renders and navigations wait a transient episode out instead of reporting members unavailable or routes failed. A page request the governor still holds counts as in flight for readiness: time it spends held does not spend a quiet or form-hydration bound (capped at 30 s per wait), and a data read's own bound starts at release. Reports record throttle counts only; rates go to `[timing]` logs.
- `src/lib/fidelity/` — the gate. See below.
- `src/lib/publish/` — the destination boundary.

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

- `removeSelectors` — chrome removed from the live page before anything is captured, so one removal cleans every artifact.
- `prepare(page, ctx)` — imperative escape hatch, run after removals. Wix uses it to resolve same-page anchors, which its click runtime handles rather than authored targets: the page is observed settling, and a real target is left behind so the copy can scroll there once the runtime is gone.
- `responsiveImages(page, ctx)` — the per-viewport image variants a platform's runtime swapped in, as `{media id → url}`. The browser step stays generic and reads what the runtime settled on; recognising which URLs are that platform's CDN is adapter knowledge, and lives where it can be unit-tested.
- `probeExclusions` — platform-runtime regions (`{ id, selector, reason }`) whose subtrees dialog, selectable-set and typed-search probing never drive, through the same `skip` selector shared-chrome reuse uses (`src/lib/screenshot/probe-exclusions.ts`). Resting markup and screenshots are unchanged; each region found is an `interaction_probe_region_excluded` profile diagnostic. Wix declares its Blog comments widget and like/rating controls.
- `telemetryRequest(url)` — the platform's own logging endpoints. Readiness waits leave them out of the traffic ledger, so a beacon its endpoint holds open cannot hold network quiet to its bound. Only declare endpoints shown to be telemetry; core never guesses.

The hooks are best-effort: a throw is swallowed and capture continues.

**Keep destination knowledge out of the adapter interface.** Adapter hooks describe the source platform; destination policy belongs to consumers.

To add a built-in platform: create `src/adapters/<platform>/` with an `index.ts` that assembles the adapter from focused siblings, add it to the `builtins` list in `src/platform/builtins.ts`, and update the README table.

## The fidelity gate

`compare` is what makes the one-for-one claim defensible, and it runs in two tiers because they answer different questions at wildly different cost.

- **Self-consistency** (`src/lib/fidelity/self-consistency.ts`) — every route, offline, milliseconds. Anchors resolving to exactly one target, internal links landing on a real file, no asset still pointing at the origin. Links resolve through the same resolver the preview server uses, so a dangling link it reports is one a reader would hit.
- **Frozen fidelity** (`src/lib/fidelity/check.ts`) — all receipt routes by default, in a browser, against capture-session source evidence at 390/768/1440 in baseline state. Missing/stale/ambiguous evidence stays unproven. A candidate selects portable capture → candidate materialization; only explicit `--stage drift` revisits the live source with route sampling, unsampled widths and interaction checks. See `docs/fidelity-reference.md`.

An observation splits page work from decisions: `src/lib/fidelity/page-facts.ts` holds self-contained in-page collectors that only read the live document (geometry, computed style, painted ranges, font checks, fetched image bytes, scroll and click responses) and return plain facts; `src/lib/fidelity/measure-decisions.ts` turns those facts into the measured observation in Node (thresholds, filters, text reconciliation, link targets, hashes). Put new thresholds and comparisons in the decision module, where a fixture test covers them without a browser.

With `--defer-reference`, capture records each sampled route's alignment evidence in `reference-stage.json` instead of running reference cells, and `data-liberation reference <dir>` (`src/lib/fidelity/reference-stage.ts`) later writes the same `fidelity-reference.json`; see `docs/fidelity-reference.md`.

Both must pass for exit 0 within the declared scope. Baseline excludes dialogs, zoom and motion; downstream acceptance must request required states or leave them pending. When adding a check, put it in the cheap tier if it can be answered from disk.

Three things the gate has been wrong about before, all worth remembering:

- The source is not what a visitor's first load shows. Capture dismisses takeover modals and consent banners before it serializes, so the copy never has one; comparing that copy to a live source with its banner still up measures two different documents, and every route fails by exactly the banner's length. Both sides now run the same `dismissOverlays` primitive, and `compare/overlay-evidence.json` records what came off each side.
- Resolving is not the same as resolving correctly. `getElementById` returns the first match, so a fragment duplicated across the desktop and mobile documents reported success while sending the reader to the hidden one.
- A route is not a URL path. A site captured at a subpath serves its entrypoint as the copy's `/`, so resolving routes against the source origin asks the live site for a page that was never captured — and a 404 page then becomes the thing the copy is compared to.

## Fluid capture

A copy is only faithful at the width it was captured at, because platform runtimes write inline pixel geometry that survives serialization while the runtime that computed it does not. Rather than freezing one width, capture sweeps widths with the source's runtime alive, fits a model per element (constant, proportional, floored, or a genuine breakpoint), and emits the result as ordinary CSS that needs no runtime.

Some runtimes regenerate their own `<style>` element instead of writing inline pixels. A top-level rule whose pixel offset changes across the sweep is runtime-owned by that observation; its learned media rules ship in a `data-blocks-engine-capture-fluid-sheet-rules` sibling of the owning sheet, so device-document scoping and cascade order follow the source sheet. Each rule must reproduce the capture-width geometry before it is kept.

Capture decides per route whether the phone profile needs its own document (`src/lib/screenshot/device-mode.ts`). The entrypoint gates the site: per-device adapter documents, different server HTML or a failed probe keep every route `dual`. Under a `reflow-only` site, each route first gets paired document-only requests with replayable navigation headers. Matching server HTML can inherit a rendered pass from this capture only when one covering route contains every external script src and its normalized inline scripts/event handlers match. The manifest records the server comparison and covering URL; inherited decisions never seed another proof. Otherwise both identities load in separate comparison contexts with images, media, fonts and sub-frame documents blocked. Failed or dual checks retry once in fresh contexts before keeping the route dual. Never compare this blocked-resource DOM with capture's fully loaded desktop: resource load handlers can change structure. The `device-check` profile phase owns this work; per-route `checkTimings` and `[timing] device-check` logs expose navigate, settle, equivalence and recheck milliseconds. Server HTML, body element structure and body classes are compared (`<head>` path differences are recorded as `structure.headDifferingPaths`, never a reason for `dual`); export-equivalent path-only differences avoid the delayed recheck, while other differences settle and are read again. A dual route with identical server HTML probes the phone identity just above each stylesheet width boundary (`max-width:N`, or `min-width:N` as N − 1): the first boundary above which it stops rendering the phone document is the export's switch width. If that rendering is not the desktop document either, the source has a middle layout (`middleLayout`). The range ends at the first later boundary above which the phone identity stops rendering that middle rendering (compared by structure, body classes and the class tokens below `<body>`, since width-selected frames can share one tag tree; a token only one identity renders at its capture width never decides a match; an exact desktop-identity match is not required, since a runtime can render the desktop frame with its own injected styles). Probe classification ignores empty `<body>` children, which are runtime mount points. Capture then samples one viewport inside the range as the `middle` profile and export assembles the documents as ordered width ranges (`data-blocks-engine-capture-middle-document` between the mobile and desktop wrappers, each selected at the source's own boundaries; see `docs/document-selection.md`). An unbounded range keeps two documents and is reported as `responsive_layout_uncaptured`. A route that differs is captured in both profiles; every other route at desktop only, because the desktop fluid sweep already spans phone widths. On a dual route with an observed switch, the phone document's fluid sweep samples only widths up to `switchWidth` and a bounded middle document's only its range, edges included (`servedWidthRange` → `widthRange`); the desktop document keeps the full ladder because an export collapse ships it at every width. One phone-width probe of the entrypoint keeps controls that only appear on phones. The receipt's `deviceMode` records the site decision, the dual routes and their reasons.

Shared chrome is probed once per capture (`src/lib/screenshot/chrome-reuse.ts`). Before any route, the entrypoint's outermost landmarks (`header`, `nav`, `footer` and the banner, navigation and contentinfo roles) are probed for popup controls, on the device-mode probe's pages when it loaded them. Each state is anchored to its landmark. On a route, a landmark whose signature (relative element paths, identity attributes, text) matches the entrypoint's reuses those states: selectors are rebased from the entrypoint root's prefix to the route's, kept only when every one names the corresponding node, recorded with `reusedFrom`, and their triggers are not clicked. Unmatched chrome is probed in place. Reflow-only phone-only states join the desktop evidence, so every matching route keeps its phone menu. A reflow-only route whose chrome matches no entrypoint landmark (an interior template whose links differ) has no such evidence, so its desktop pass resizes the page to the phone profile, probes the unmatched roots' controls not visible at desktop, and restores the size; nothing is resized when those roots hold no concealed control. A dropdown's serialized opened markup (`dialog-panel-state`) is link-rewritten like the panel itself, so identical chrome stays byte-identical across route depths. Each manifest entry and profile records `sharedChrome: { chromeReused, reason }`; the receipt's `sharedChrome` summarizes the probe and the routes that probed in place.

Elements that fit badly fall back to frozen values rather than adopting a confident wrong formula. `source-profile.json` records what was measured: one document or per-device, declarative or runtime-written geometry, the detected switch width, and how many elements were learned versus frozen.

## Resume state

- `extraction-log.jsonl` (`ExtractionLog`) — append-only per-URL dedupe. Source of truth for "did we process this URL".
- `session.json` (`ImportSession`) — stage, original opts, counters. Single-writer, atomic rename; corrupt files become `session.json.corrupt.<ts>` rather than being silently deleted.
- `media-stubs.json` (`MediaStubStore`) — per-asset status with a retry cap, so permanently-broken URLs stop retrying across resume runs.
- `sections/<slug>.json` (`SectionSpecsStore`) — per-URL capture-once cache, written atomically, self-describing via `SECTION_SPECS_SCHEMA`. Bump the schema whenever `SectionSpec` changes so stale caches invalidate instead of silently degrading fidelity.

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
