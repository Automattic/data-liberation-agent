# Reproducible fidelity stages

By default `captureWebsite` defers the reference (see
[deferred reference stage](#deferred-reference-stage)); `compare` freezes it on
demand. Passing `referenceSample` (`--reference-sample <n|all>`) is the opt-in
to freeze it inline: capture then writes `fidelity-reference.json` alongside the
receipt, observing each cell in its own page before fluid geometry
rewriting and HTML serialization. A cell renders the document response, and the
still-fresh scripts, styles and fonts, that capture's own load of the same route
and device received, so it costs the source no second document load. Images still
load from the source, because whether each one loads is part of the evidence. A
cell asks the source for the document again when it is a retry, when the outcome
is an external boundary, when a page script reloaded the captured document (unless
capture retried from the document that reload fetched), or when the response
declares it varies by viewport. Each captured route has reference cells at 390 (mobile context),
768 and 1440 CSS pixels, height 900, in `baseline` state, unless its adapter declares
other widths (`liberation.referenceWidths`, see [document-selection.md](document-selection.md)). Ready cells include
reference PNGs even when optional capture screenshots are disabled.

Inline observation gets at most a quarter of the current profile's share of the
remaining route time, capped at 60 seconds. When that budget runs out, capture
closes the reference sessions, keeps finished cells, and records unfinished cells
as not ready (`reference observation exceeded its budget`) before continuing.

A view is measured once its page has finished building itself. After the usual
stability waits, a page whose `load` event is still to come is waited for while
its own scripts, styles, fonts or script-made pictures are in flight, or its main
thread is too busy to sit idle, for at most 10 seconds (`SOURCE_DEADLINES.lateLoadMs`,
the `late-load` step and wait). This applies only when the capture page itself
finished loading; media, frames and images already in the document do not hold it.
A picture the capture page shows and this view has requested, but not placed yet,
is waited for in any case. When that picture is still missing at the bound, or the
scripts never came to rest, the view is loaded once more, and then stays not ready
with `source page still loading`. The same applies to a font that text in a shown
embedded frame is still loading after `SOURCE_DEADLINES.frameFontMs` (20 seconds,
the `frame-fonts` wait). A second load that lacks text the first one had
is treated the same way (`source view lacks most of the captured text`).

A busy machine can fail a healthy page this way, or with `evaluate timeout`, a
navigation timeout or `source document did not settle`. A stalled connection fails
it with `source images pending or failed` when an image request got no response at
all and no other pending image failed, was refused or was never requested. After the last route,
capture observes those cells once more, one at a time, for at most two minutes
per route profile and within the capture's time budget. Ready cells are kept. A
cell that fails again stays not ready with the reason the last attempt gave.
Other reasons, such as a source runtime error, are not observed again.
In sandboxes with a memory limit of 4 GiB or less, inline observation closes
one reference width's browser context before starting the next width of that
profile. All declared widths still share the same observation budget.

Reference navigations apply capture's navigation rejection to every main-frame
document a cell loads, including the final response of a redirect and a later
source-script navigation. A cell whose document was refused (HTTP 4xx/5xx, such
as a `cf-mitigated: challenge` interstitial) stores no reference artifacts and
stays not ready with the classified reason. Cells the source's security service
refused are also listed in `diagnostics.json` `referenceDiagnostics` with code
`reference_source_refused`, so compare reports them as unmeasured rather than
measuring parity against the interstitial. They are not retried: re-requesting
a challenge immediately does not clear it.

A frame the adapter declares in `contentFrameSelectors` is exported as its
content, not as an iframe. A cell's document holds the same content, read from
the frame in that cell's own page, never from the export. A frame that cell
cannot read stays an iframe, and the cell records a `content_frame_unproven`
diagnostic, so the difference from the export stays visible.

## Deferred reference stage

Without `--reference-sample`, capture keeps reference cells off its critical
path (#2416); the receipt's `captureOptions.deferReference` is `true`. Capture still declares the cells, records each sampled route's
source motion (painted, latent and rotating tokens), browser profile, external
boundary and runtime errors, the cleanup policy, route scope, sample and trusted
origins, and extracts entrypoint navigation landmarks. It writes them to
`reference-stage.json` (`blocks-engine-capture/reference-stage/v1`), exports `website/`,
and reports `reference: { status: 'pending' }` in the result and receipt. Memory
admission reserves no reference contexts. No `fidelity-reference.json` is written.

`compare` runs this stage before its first comparison of a pending capture, and
`data-liberation reference <dir>` (`runReferenceStage`) runs it on its own. It observes exactly those cells,
aligned to the recorded motion, then writes the same `fidelity-reference.json`
compare accepts and marks the receipt `complete`. It checkpoints after each route;
a re-run keeps ready cells and retries the rest. It never rediscovers routes or
picks a new moment. Unlike in-capture cells, a deferred cell cannot feed
viewport-entrance startup poses back into the already-exported site.

Each profile's observation, inline or deferred, prints one `[timing] reference-views`
line on stderr. Every view (width) carries `ready`, its duration `ms`, the `steps`
that add up to it over all its attempts, its `waits` (`count`, `ms`, and how many
ended at their `deadline`), and one reason per entry in `retries`. `parts.clean` splits
the `clean` step into `scroll-classes`, `source-cleanup`, `overlays` (both passes), the
lazy-load `sweep`, `sweep-data` (only when scrolling requested data), `sweep-images`, `render-quiet`, `app-widgets`, `late-images`,
`scroll-restore` and `entrances`, which add up to it (time before the first part is
`other`). The `network-quiet` and `render-quiet` waits list in `held` the three requests
that held them longest: those still blocking when a bound fired, and the last one that kept
a wait open when it ended quiet. Each has its `method`, resource `type`, `url` without
query or fragment, the waits it held (`count`, `deadline`), the summed time it had been
pending (`ms`) and, of that, the time the capture's own origin limiter held it
(`limiterMs`). `workerClosed` counts the waits a request stopped holding because its
web worker had closed. A cell that borrows the capture page reports neither parts nor
these waits. A view that
fails or runs out of budget reports the steps it reached. The line is log output
only; no timing is written to a reference file.

Responsive image renditions do not depend on the reference. On a route that
ships one document, export retains image renditions the source runtime selected
at the other widths capture's viewport-class and fluid sweeps visited (and, when
a captured phone document collapsed into it, at the phone sweep's widths).
Each sweep width records only image slots and their rendered sources
(`src/lib/screenshot/image-rendition-facts.ts`), not a document, plus a skeleton
of any loading region's ancestry for loading-region recovery. It only
updates unambiguously matched density-based image lists with captured image
bytes. It emits width descriptors and a `sizes` rule for each observed viewport,
with the capture-width image still serving as the default at unsampled widths.

## Public API

```ts
import { captureWebsite, checkFidelity } from 'data-liberation';

await captureWebsite({ url, outputDir });
const capture = await checkFidelity({ directory: outputDir });
const materialization = await checkFidelity({ directory: outputDir, candidateUrl });
const drift = await checkFidelity({ directory: outputDir, stage: 'drift' });
```

`checkFidelity(options: FidelityCheckOptions): Promise<FidelityReport>` retains the
existing public entry point and check registry. New options:

| Option | Contract |
| --- | --- |
| `stage?: 'capture' \| 'materialization' \| 'drift'` | Defaults to `capture`, or `materialization` when `candidateUrl` is supplied. Only explicit `drift` visits the live source. |
| `states?: string[]` | Required states; default `['baseline']`. Other states are pending/unproven because v1 does not freeze interactions. |
| `widths?: number[]` | Frozen stages default to `[390, 768, 1440]`. A required width absent from the manifest is pending. Drift retains the unsampled-width baseline. |
| `routes?: string[]` | Frozen stages default to **all receipt routes plus declared uncaptured source routes**. Explicit routes select a bounded scope, whose counts are reported; unknown routes are pending. Route paths are portable paths, not source-origin paths. |
| `concurrency?: number` | Frozen cells in flight: integer from 1 to 4, default 3. Use 1 for serial comparison. Drift remains serial. |
| `candidateRoutes?: Record<string, string>` | Source route → absolute URL that serves it on the candidate. Requires `candidateUrl`; see below. |
| `sourceObservations?: string` | Directory of reusable source observations. Requires a materialization comparison; see [Reusing source observations](#reusing-source-observations). |

Existing `directory`, `candidateUrl`, `settleMs`, `screenshots`, and `log` work in
both frozen stages. `candidateUrl` is an HTTP(S) base without query, credentials or
fragment; the portable route is appended, preserving a candidate base subpath.
`materialization` requires it; `capture` rejects it.

`candidateRoutes` names the routes a candidate serves somewhere else, such as a
WordPress tag archive available only at its permalink:

```json
{ "/topics/news/": "https://candidate.example/tag/news/" }
```

Keys are portable route paths, as in `routes`. Values are absolute URLs on the
`candidateUrl` origin; a query is allowed, credentials and fragments are not. An
unmapped route is still visited at `candidateUrl` + route. A key that was not
captured, a route mapped twice, or an invalid URL is an error. The map applies to
materialization and to drift with a candidate, including drift's route-tab
destinations. Scores, pending cells and evidence paths stay keyed by the source
route, and the report's `candidateRoutes` lists each compared route that was
visited at a mapped URL (absent when there were none).

`sampleSize` and injected
A caller-supplied `candidateUrl` may point to a private or loopback server. Its
exact scheme, host, and port are allowed alongside any existing trusted origins
on the comparison's browser proxies only. Candidate pages, redirects, and
capture receipts cannot add trusted origins. In drift mode, a private source
still needs its own explicit trust.

`observe`/`motionContract` are live drift options (frozen stages reject observation
injection and motion contracts). Use explicit `routes` to bound frozen work.

Capture compares immutable source observations to the currently served portable
files. Changed portable geometry is therefore a **capture-stage finding**, rather
than invalidating the source reference. Materialization verifies the original
portable-file digests and compares that portable baseline to the candidate.
Changed portable files cannot silently become a new materialization baseline.
Neither frozen stage navigates to the source. Portable requests are restricted to
the preview origin; candidate requests to the recorded source origin are blocked.
Browser imports remain lazy. Missing references return unproven before a browser
is needed; an old capture requires recapture to obtain frozen evidence.

With `--resume`, a saved desktop, phone or additional-profile document that still
carries `CSS viewport lifecycle was not observed` is also recaptured, and every
width of that profile is observed again so the new document learns its startup
contexts. If a repeated observation comes back unready, the earlier verified cell
and its artifacts are kept.

Each reference cell also records which CSS entrances had already started at its
canvas, in `reference/entrance-startup/`. Export adds those poses to its copy of
the captured document. A cell observed again after the browser pass, or kept while
its document is recaptured, therefore still supplies its startup context. With
`--resume`, a profile from an older capture that has a ready cell but no startup
pose for it is recaptured.

A `--resume` also keeps the routes an earlier run derived from a template cluster.
They have no reference cells, so the receipt reports them as
`route_template_derived` again, not as captured routes missing their reference.

On browser capture with `--resume`, a saved desktop or phone document with
fewer native form selects than its ready, verified reference at the same
profile and width is recaptured instead of reused. This refreshes the affected
profile's capture artifacts without replacing its ready reference or forcing a
recapture of unrelated routes.

A reference cell whose source document did not arrive within the navigation
budget gets the same single slow-source retry capture navigation gets, at twice
the budget, and records `source_navigation_slow` as a diagnostic when the retry
delivers it. A cell still left unready by a navigation timeout holds no source
evidence, so `--resume` recaptures that profile and re-observes its unready
cells instead of keeping the timeout frozen.

Frozen cells share one browser and preview server, but each owns a fresh browser
context with its recorded source profile. Reports retain required-cell order,
regardless of completion order. Cell failures remain pending while other cells
finish; contexts close before the shared browser/server. Duplicate selections or
routes sharing a legacy evidence slug run serially to retain deterministic
last-writer evidence paths. Registered checks may run concurrently across cells;
their supplied evidence directory is cell-local. Stateful consumers can select
`concurrency: 1`.

The stages reuse the browser observer and `runFidelityChecks` registry. Scores and
registered check contexts carry `stage`, `route`, `viewport`, and `state`. A
capture-stage check receives a `frozen:` artifact reference as `sourceUrl`, not a
live origin URL. Contributed checks must respect this evidence boundary and use
the supplied observations rather than revisiting a live source.

### Reusing source observations

Materialization renders the portable capture as its source, once per cell. When
one capture is compared many times, `sourceObservations` (CLI
`--source-observations <dir>`) names a directory that keeps those observations:
a cell found there is not rendered, a cell not found is rendered and stored. The
report is the same either way; the log says how many cells were reused.

A stored cell is reused only when all of these are unchanged:

- the client: its version and its code;
- the browser version, and the host's platform, installed fonts, time zone and locale;
- the bytes and relative path of every file in the website, hashed once per comparison;
- the manifest cell: route, source URL, profile, state, viewport, height, scale and browser identity;
- the settle budget.

Anything else, including an unreadable or damaged entry, is a miss. A render that
failed, left an entrance unrevealed, ran out of time reading an image file or could
not finish an internal-route check is not stored. The directory may be read-only and may be shared by concurrent
comparisons: entries are renamed into place, and a failed write only means the
cell is rendered again. Old entries are never removed; delete the directory to
reclaim space.

What third-party hosts serve to a page that embeds them cannot be part of the key.
An entry keeps what they served when it was stored; use a new directory to observe
them again.

With the option, each source is rendered in a browser context of its own, so the
candidate never sees cookies the source set, whether or not the cell was reused.

## Results and evidence

Frozen reports include:

- `status: 'proven' | 'failed' | 'unproven'` and `pass`; pending evidence **always**
  makes `pass` false, even if measured scores pass.
- `pending[]`: stage/route/viewport/state plus the reason measurement is unproven.
- `coverage`: required and measured cell counts, plus bounded unknowns.
- `outcomes[]` and `coverage.observedOutcomes`: independently verified external
  boundary cells, separate from measured local-document scores.
- Existing `scores`, `selfConsistency`, counters and route counts. Offline
  self-consistency still checks every portable route, even for a candidate.

Rendered observations expose `internalRoutes: InternalRouteOutcome[]` in place of
the former `internalMissing` pathname list. Each checked link carries its authored
`path`, last observed HTTP `status` (or `null` if no response arrived), count of
followed `redirects`, and `outcome`. `reachable` requires a terminal 2xx;
`http-error` preserves other terminal statuses. Redirect failures distinguish
`blocked-redirect`, `missing-location`, `invalid-location`, `redirect-loop`, and
`redirect-limit`; transport failures distinguish `timeout` and `request-error`.
The last status on a failed chain is evidence of that hop, not a terminal result.
Navigation failures name the actual status and outcome rather than labeling every
failure 404. Successful chains remain available as report evidence.

Internal-link API probes check at most 32 authored pathnames per observation,
follow at most 20 redirects per path, and share a 10-second deadline across each
chain. Automatic redirects are disabled. Every requested hop must have exactly
the candidate's origin (scheme, hostname and port), without credentials; aliases
and outbound Locations are blocked before requesting them. Outbound destinations
are not persisted. These probes cannot borrow live source evidence, even though
Playwright API requests bypass the browser route guard. Source observations carry
an empty route-outcome list.

Reports are written to `compare/<stage>/report.json`. `screenshots: true` adds
source/copy/diff PNGs per stage/route/width/state; failing cells always write them.
Fresh captures also freeze `fullPageScreenshot` after the lazy-media sweep, cleanup,
readiness and motion normalization. Both frozen stages compare candidate pixels to
that cleaned full-page reference, never a live source. Four-connected 48px tiles
with more than 10% of pixels exceeding luminance delta 40 form separate blockers
(a pixel counts only when neither image paints its value within one pixel of the
other, so glyph-advance rounding that moves a text run by one pixel is not a defect):
`pixel region x,y WIDTHxHEIGHT (N tiles)`. Height differences retain the existing
`page height` check and pixel comparison covers the overlap; the diff covers that
overlap while source/copy PNGs retain their original dimensions. Aggregate pixel
scores remain human evidence, never a pass/fail threshold. Older references without
`fullPageScreenshot` retain structural checks and optional viewport evidence.
Chromium leaves part of a raster blank once its tiles pass 512 MiB, so a tall page is
rastered at a reduced density and, where that is not enough, in vertical parts that are
joined. `fullPageReduction` records the density divisor and the candidate uses the same.
An older reference without it, of a page above the raster limit, may be partly blank:
its pixel regions are not scored, and `pending[]` names the view with `evidence: 'pixels'`
while its score keeps every other check. The same happens when the candidate cannot be
rastered at the reference's density. A materialization pass proves only that
relationship; callers compose both stage results for their acceptance policy.

The exported `FidelityReference`, `ReferenceEntry`, `ReferenceArtifact`, and
`FidelityStage` types describe `blocks-engine-capture/fidelity-reference/v1`. The manifest
contains a fresh capture ID, source URL, timestamp, receipt SHA-256, portable-file
SHA-256s, declared source-route/width/state scope, unknowns and entries. Each entry
contains portable route, source URL, device/user agent, viewport dimensions,
pixel density, mobile/touch emulation options recorded at context construction,
readiness (cleanup, media and fonts), and SHA-256-bound observation JSON, cleaned source document
and viewport/full-page PNG references. All paths are run-relative. Receipt/source identity
and every required source artifact are verified before scoring. Missing files,
changed digests, duplicate entries, absent routes/widths/states, incomplete cleanup,
source runtime errors, and pending/failed visible images or fonts are unproven.
Comparison replays the recorded emulation options; references without that profile remain unproven.
This is an integrity record, not a signature: preserve/hash the manifest itself in
the caller's immutable evidence store with the rest of the run.

A cell whose load lacks more than half of the text the capture page holds is
loaded once more: an application can answer one load with its own error page, at the
right address and with a 200. If the second load lacks it too, the cell is kept and
carries the diagnostic `source view lacks most of the captured text`.

A cell never freezes fallback text for a web font the source can serve. Faces that
painted text uses get up to 10 seconds to finish loading; `unicode-range` faces no
text uses are neither loaded nor waited for. If such a face is still loading or
failed, the cell is loaded again in a fresh document, at most twice. A 4xx font is
the source's own limit (`sourceBrokenFonts`) only when two page loads show it and no
other cell of the capture loaded that font file or the same stylesheet's same face:
a font service can answer one stylesheet URL with different, partly missing files.
Otherwise the cell stays unready with `source fonts pending or failed`, a diagnostic
naming the face, and no screenshots. A cell whose page answered an evaluation too
late is also loaded once more.

Readiness is bounded to the settled layout, cleanup audit, decoded visible media,
fonts and observed runtime errors. Fresh reference and candidate navigations run
the controlled lazy-load sweep and return to the baseline pose before observation.
The sweep never steps farther than the layout viewport height, so a phone document
scaled into a wide window brings every region into view. Settling awaits in-flight
finite document-timeline effects, including effects they chain, while paused
viewport-pending entrances wait for their own trigger. A bounded visit to still-pending
CSS entrance targets covers intersection thresholds the coarse sweep can miss.
A prompt the source shows for a moment inside a fixed surface (a timed bubble beside
a chat launcher) is frozen closed: the page has to be seen closing it by itself, within
eight seconds, and later cells reuse that answer. A part that stays shown is kept.
When the frozen source still cannot reveal an entrance, the pending report names
that element and the missing evidence once per route/profile/state, listing all
`affectedViewports` without dropping any required cells from coverage.
The controlled-scroll motion proof counts
starts, pauses, seeks and scroll-timeline progress; clock progress or completion of
an effect already running before the probe is not a scroll response.
A reference cell's document and screenshots describe one held moment, and that
moment is the one capture serialized (`src/lib/screenshot/motion-hold.ts`). An
init script installed before source scripts lets capture and reference pause the
source's own timeouts, intervals and animation frames without rewriting its
state; callbacks registered during a hold (probe code) still run. Capture holds
across its baseline serialization and records which text and images paint, plus
the tokens whose visibility reversed while its page was alive. A one-way
entrance is not rotation, even if it finishes during a slide change. Taking a
hold first lets render work the source queued just before it (a timer's posted
message) run, so the held document does not change under the hold. The first
profile of a route to reach serialization owns its moment; the other profiles,
which run concurrently, wait for it (bounded) and then wait for the source to
show that moment before serializing. A reference
cell releases and re-holds until rotating tokens agree with capture, bounded to
30 seconds. If motion disagreement is the only readiness failure, the collector
tries one fresh page load against the same captured moment, within its existing
observation budget. A cell with unresolved rotation remains unready; resuming
recaptures that profile and its reference cells together. This also repairs older
captures that admitted a cell with a `source motion disagrees with capture` diagnostic.
A painted/hidden swap against capture is a rotation candidate. At another width,
a held resize checks for responsive swaps first. The cell watches remaining
candidates within the same 30-second alignment bound, which can span a full
carousel cycle. Only reversals count as rotation, so static width differences
do not block agreement.
An element a script moves every frame (a pendulum, a marquee) is measured,
frozen and screenshotted at the inline `transform`/`opacity` capture serialized,
listed as `source scripted motion held at its captured pose: <path>`: each load is
at another point of the movement, and a decaying swing never returns to it. Only
motion that leaves layout alone qualifies, judged by untransformed geometry and by
the page's own frames, however slowly those are painted. An element without a
captured pose is hidden in both rasters instead (`source perpetual motion excluded`).
Motion coverage counts finite named CSS animations that ran before measurement
or are still held, including those paused at the first frame after the scroll
probe. Replaying an animation on the same element does not increase coverage.
Older frozen references and deferred handoffs remain valid because their source
is measured again. Older cached source measurements are ignored.

Image geometry and typography use resting authored styles: animation keyframes
(including ancestor, infinite, and scroll-driven effects) are temporarily removed
on both sides, with static transforms preserved. Original keyframes are restored
in a `finally` block before motion probing; geometry does not seek, finish or
cancel animations. Screenshots still show the visitor's animated pose. Existing
frozen observations must be recaptured to use this measurement precondition.
Viewport evidence uses Chromium's complete compositor frame and verifies its exact
requested dimensions before readiness. This preserves fixed-width mobile viewport
scaling without clipping a fractional bottom row or resizing the resulting raster.
Full-page evidence temporarily disables page scripts only during the
beyond-viewport raster, so resize handlers cannot rewrite the visitor's layout
for Chromium's transient capture viewport. Script execution is restored before
screenshot-only DOM changes are undone.
This does not prove that arbitrary application
work has finished. V1 freezes **baseline only**; dialogs, zoom interactions and
motion remain explicit unknowns. Requesting those states cannot certify a pass.
Downstream acceptance must declare every required state via `states` (for example,
`['baseline', 'dialog', 'zoom', 'motion']`) or keep those requirements pending in
its own policy. A default baseline pass does not satisfy interaction acceptance.

Image counts include transparent slides that still occupy layout space. Width
and geometry use only artwork that paints at rest, including partially opaque
images. When either observation predates opacity evidence, both sides use
layout boxes and widths, including transparent artwork, for compatibility.

Repeated filename/content media requires unique semantic ancestor role/label and
image-label correspondence. DOM sibling indices and nearest geometry do not
establish correspondence; lost/duplicate roles become ambiguous/unproven.
Resume skips are also unproven because no current source session was observed.

### Initial-document external outcomes

Scheduled HTTP, response `Refresh`, and HTML meta-refresh redirects share one
bounded response classifier before DOM cleanup. Acquisition follows at most four
same-site responses, using the canonical HTTP(S)/apex-www boundary, with a
30-second total navigation budget, five seconds per
request, two MiB per response and an initial refresh delay at most five seconds.
Credentials and non-HTTP(S) destinations fail; public acquisition applies the
existing public-URL policy. An external declaration ends acquisition before a
destination request. Unexplained script/control navigation remains route drift.
Refresh declarations without a destination reload the same response document.
Long timers (for example `Refresh: 60`) retain ordinary baseline capture; imminent
reloads settle through the bounded reload acquisition policy. Repeated immediate
or delayed reloads exhaust that policy rather than becoming redirect outcomes.
Same-origin aliases reuse the target queue and portable alias contract; requested
identity stays separate from rendered URL/base (including trailing slashes).
Unscheduled inspection uses the exact source-resolved document address, removing
only its client-side fragment for acquisition. Comparison keys never become
request URLs. Coverage and source-link rewriting use captured request addresses
or explicit proven aliases, so an external `/catalog` outcome cannot cover or
rewrite a different `/catalog/` document. Existing rendered URL/base resolution
feeds these addresses; it is not replaced by path or query normalization.
`captureWebsite` expands adapter discovery through a bounded rendered-link
frontier. Desktop and phone HTML feed the existing capture queue in breadth-first
waves, including second-hop links. Fragment-only request identity retains distinct
slash and query renditions; only source-proven redirects reuse aliases. Newly
scheduled local HTML gets ordinary capture-session reference observations, and
external declarations use the same frozen boundary contract below.

Rendered same-origin HTTP(S) anchors are candidates regardless of path names or
filename suffixes. The existing response/document classifier establishes HTML,
absent/non-HTML inputs and navigation boundaries. Unsupported outcomes stay in
required scope with explicit diagnostics; names such as `administration`,
`accounting`, `apiary` or `search` do not imply an exclusion policy.

Distinct captured request addresses that claim the same natural portable path
are allocated deterministic numeric suffixes after reserving authored filenames
and directories. Entrypoint selection prefers the exact requested document;
source-declared canonical and established default-document content aliases
retain their existing alias contract. Slash variants are independent until that
proof exists. Query renditions keep their query allocation convention. Source
links and redirect aliases bind exact addresses to the allocated document paths.

`CaptureOptions.linkedPages` configures `maxPages` (256 by default; uncapped
when `routeLimit` is `'all'`), `maxDepth`
(8 linked hops), and `timeoutMs` (1,800,000 ms; uncapped when `routeLimit` is
`'all'` without `timeBudgetMs`). The time budget bounds new linked
admission; all admitted work completes under its ordinary navigation/capture
deadlines. Adapter-owned initial inventory and proven redirect continuations are
admitted independently of expansion budgets. Seeds and aliases count toward the
scheduled page total, so they reduce the remaining `maxPages` expansion allowance
without truncating known inventory. The low-level `limit` remains a whole-capture
page cap, including redirect continuations; a controller's whole-run deadline
remains caller-owned. Every observed eligible link remains required even when a
page, depth or time budget
prevents its capture. `linked-page-coverage.json`, the receipt and capture
diagnostics retain exact required URLs, limits, scheduled count and concrete
omission reasons. Budget omissions and source-error/non-HTML observations keep
completion false and frozen acceptance pending.

Low-level `captureScreenshots` callers opt in with `linkedPages: {}`. Without
that option, unscheduled probes remain classification-only: they do not create
frozen observations or extend declared required scope. A successful HTML probe
remains an uncaptured-route finding until scheduled.

The receipt's `sourceOutcomes[]` and a frozen entry's `outcome` use
`blocks-engine-capture/source-outcome/v1`, currently `kind: 'external-redirect'`.
They retain the requested source URL, initial response status, final declaration
mechanism, viewport/browser profile and a confined SHA-256-bound raw response
chain. Public target identity is only origin plus a digest of its complete URL;
`fetched: false` explicitly leaves terminal status/content unobserved. Raw evidence
under `source-outcomes/` can contain authored destination queries: preserve it
privately with the run, separately from the portable `website/` tree.

Required source URLs remain in scope. Both capture devices must agree, and each
390/768/1440 frozen boundary is independently acquired and revalidated from its
retained source declarations. Missing, corrupt, ambiguous or disagreeing evidence
is unproven. Frozen stages never revisit the source or foreign destination. They
also verify that authored source-resolving links retain query/fragment meaning in
the portable and materialized local documents. Boundary cells have no local
document/raster score and prove neither destination editability nor visual parity.
`coverage.measured` counts local-document scores; `observedOutcomes` counts boundary
cells, and both contribute to accounting for `coverage.required`. HTTP errors and
non-HTML routes still require further outcome contracts and remain unproven when
they have no frozen local observation. Other states and widths remain pending.

CLI equivalents (the same four product verbs remain):

```sh
data-liberation compare ./run --screenshots
data-liberation compare ./run --candidate https://candidate.example/base/
data-liberation compare ./run --candidate https://candidate.example/ --candidate-routes routes.json
data-liberation compare ./run --candidate https://candidate.example/ --source-observations ./observations
data-liberation compare ./run --stage drift
```

The real-browser `src/lib/fidelity/reference.test.ts` fixture mutates the source
after capture, counts origin requests, damages capture/candidate geometry, and
removes/changes reference evidence. It also exercises real duplicate media and
source runtime failures. The relocated-bundle workflow in
`scripts/test-runtime.mjs` checks the same public default against a mutated source
without requesting it. These are reproducible local evidence, independent of any
destination provider or acceptance orchestrator.

## Migrating live callers

The default change is behavioral: old runs without a reference now return
unproven instead of visiting today's source. Recapture for frozen checks, or
explicitly choose `stage: 'drift'` for live diagnostics. Live `observe`,
`sampleSize`, and `motionContract` callers must also choose drift; they are
rejected by frozen stages. The CLI and MCP forward the stage, and the portable
motion verifier explicitly selects drift. Candidate callers now measure
portable capture → candidate, rather than live source → candidate, unless they
request drift. Compose capture and materialization results for chain acceptance.

This repository supplies the stage APIs and evidence only. Unified Studio/SSI
acceptance-runner integration belongs to the separate SSI #1925 executor.
