# Capture evidence names

Capture writes evidence into the exported site and its sidecars: dialog wiring, device documents, collections, galleries, glyph colour and more. Blocks Engine and Static Site Importer read it. Under [#787](https://github.com/Automattic/data-liberation-agent/issues/787) (part of [#761](https://github.com/Automattic/data-liberation-agent/issues/761)), the consumers own their input contracts. Blocks Engine publishes this vocabulary as its producer-neutral capture-evidence contract: Automattic/blocks-engine `php-transformer/docs/contracts/capture-evidence.md`, with the constants in `Contract\CaptureEvidence`. Any capture producer can write it, and this producer writes only these names.

## Namespace

| What | Form |
|---|---|
| Attributes | `data-blocks-engine-capture-<name>` |
| Classes | `data-blocks-engine-capture-<name>` |
| Element ids and probe tokens | `data-blocks-engine-capture-<name>` |
| Id suffix of a non-default document variant's copy of a shared source id | `<id>--data-blocks-engine-capture-<variant>` |
| Sidecar schemas | `blocks-engine-capture/<name>/v<n>` |

Classes use the attribute prefix on purpose. Blocks Engine treats `blocks-engine-*` classes as classes the engine generated: conversion strips them from source identity, skips them for naming, and does not project their styles. A capture class therefore has to stay outside that namespace.

## One table

`src/lib/capture-vocabulary.ts` holds the vocabulary:

- `CAPTURE_EVIDENCE_PREFIX`, `CAPTURE_EVIDENCE_ID_SUFFIX` and `CAPTURE_SCHEMA_NAMESPACE`.
- `CAPTURE_EVIDENCE_NAMES`: every name, grouped by family and marked attribute, class, id or token.
- `CAPTURE_EVIDENCE_FAMILIES`: the names whose tail is generated.
- `STATE_BOX_TREE_NAMES`: the names that bind an opened state's box-tree evidence (below).
- `CAPTURE_SCHEMAS`: every sidecar schema.
- `CAPTURE_RUNTIME_SHA256`: the runtime digests below.

Emitters spell the full names, because many of them sit inside runtime script and stylesheet strings. Live-page code may also use the `dataset.blocksEngineCapture<Name>` form of an attribute. `src/lib/capture-vocabulary.test.ts` keeps the table and the source identical:
- every name the source spells is in the table;
- every name in the table is spelled by the source;
- every schema the source writes is listed;
- every name Blocks Engine publishes, and every name Static Site Importer reads, is covered.

| Family | Names (after `data-blocks-engine-capture-`) |
|---|---|
| Dialogs | attributes `menu-item` (the item ID and the menu panel IDs that can open its dialog), `dialog-trigger`, `dialog-panel`, `dialog-close`, `dialog-panel-state`, `dialog-ancestor-state`, `dialog-trigger-state`, `dialog-trigger-label` (JSON `{closed, opened}`: the trigger's own text at rest and while its panel is open, when they differ), `dialog-anchor` (JSON `{x, y}`: offset in CSS pixels of a dropdown's top-left corner from its trigger's, when source script placed it there), `dialog-ancestor-unverified`, `dialog-css`, `existing-panel`, `observed-placement`, `resting-panel`; classes `dialog`, `dropdown`, `initial-dialog`; ids `dialog-<n>` |
| Disclosures | `disclosure`, `disclosure-base` (attribute and cascade layer), `disclosure-label`, `disclosure-runtime`, `shared-panel-runtime`, `disclosure-open-<svg attribute>`, `disclosure-closed-<svg attribute>`, `local-disclosure`, `local-disclosure-runtime`, `exclusive-disclosures`, `hydrated-disclosure`, `inert-control`; class `disclosure`; ids `disclosure-panel-<n>` |
| Scripted button actions | `action` on a `<button>`: `copy-page-address` copies the visitor's current page address at press time; `print` prints the current page; `play-media` plays the `<video>` or `<audio>` whose `media-key` matches the button's `action-media`. An optional `media-cover` with the same key marks the captured cover to hide. Other observed non-empty clipboard text uses the unprefixed `data-clipboard-text` attribute. Capture records standalone actions, not presses that also navigate, open a window, submit a form or open a dialog. A press that played its media while the page itself sent another request is recorded only when the same button over the same media played it without one on another device; requests from inside embedded frames are not the button's. |
| File choosers | `upload` names the file input by id on a trigger observed opening its native chooser. It supplies evidence only, with no standalone replay. |
| Listbox, choice groups | `listbox-trigger`, `listbox-panel`, `listbox-runtime`, `choice-group`, `choice-index`, `choice-runtime`, `choice-scroller` (on the scroll container a choice group moves: that group's key; the group's runtime config lists, in `scrollChildren`, the zero-based element child each choice scrolls it to), `choice-effect` (on an element outside a choice group that the choices hide, show or relabel: JSON `{group, hidden?, text?}`, where `group` is that group's key and `hidden[i]` / `text[i]` is the element's `hidden` attribute / text after choice `i`; evidence only, with no standalone replay) |
| Documents | attributes `document-scope`, `device-document`, `device-style`, `device-body`, `device-selection`, `device-visibility`, `document-unavailable`, `selected-document`, `source-media`; classes `desktop-document`, `mobile-document`, `middle-document` (a source's middle width-range layout, between the phone and desktop documents; see `docs/document-selection.md`), `<profile>-document`, `desktop-only`, `mobile-only`, `content-frame-<node id>` (style scope of an inlined adapter-declared content frame), `frame-html`, `frame-body` (that frame's surrogate `<html>`/`<body>` wrappers); id suffixes `--data-blocks-engine-capture-mobile`, `--data-blocks-engine-capture-middle` |
| Responsive assembly | `root-class-contracts`, `responsive-source`, `responsive-fragment`, `responsive-fragments`, `embedded-responsive`, `embedded-document`, `anchor-fragment`, `anchor-target`, `anchor-source-id`, `anchor-alias`, `anchor-unresolved`, `scripted-link`, `scripted-link-style`, `text-lines` (on a truncated text leaf: `[content height, line height]` at capture; assembly clamps prefix-matching viewport truncations with equal line counts to one copy), `fluid-id`, `fluid-segment`, `fluid-rules`, `fluid-sheet-rules`, `fluid-ignore-padding`, `geometry-id`, `current-src` (on an `<img>` in a `<picture>` with a `<source>`: the localized URL of the file the browser rendered at the viewport that document copy was captured in, matching that picture's `<img>` src/srcset or a `<source>` srcset candidate; omitted when unmapped), `visual-iframe-src`, `visual-iframe-width`, `visual-iframe-height`; classes `responsive-<hash>`, `responsive-class-<hash>`, `responsive-counterpart-<n>`, `embedded-<digest>-<document>`, `shared-<hash>`; id `fluid-specificity` |
| Collections | `collection`, `collection-item`, `collection-members`, `collection-category`, `collection-category-control`, `collection-index`, `collection-mode`, `collection-field`, `collection-empty`, `collection-status`, `collection-runtime`, `collection-visibility`, `status-template`, `status-hide-zero`; tokens `no-match`, `no-match-7f39b2`, `no-match-2c81e4`, `finite-probe`, `finite-probe-7f39b2`, `finite-follow-up` |
| Galleries, slideshows | `gallery`, `gallery-direction`, `gallery-index`, `gallery-initial`, `gallery-sequence`, `gallery-slot`, `gallery-stage`, `gallery-source`, `gallery-frame`, `gallery-image`, `gallery-full-image`, `gallery-text`, `gallery-display`, `gallery-close`, `gallery-capture-width`, `gallery-runtime`, `gallery-visibility`, `carousel-views` (on a slide track, widest first: `{width, framesPerView, start}` at rest from `width` px up, plus `states` when slide classes differ between the widths: the names in effect at that width, which move with the window; a class in effect at some widths only is a `width-class-<hash>-<class>` alias on its slide), `captured-slide`, `captured-slideshow`, `captured-slide-count`, `expected-slide-count`, `capture-error`, `video-frame`, `squarespace-video`, `wix-video`; classes `slideshow` (also the keyframes name), `slideshow-track`, `wix-video-player`, `wix-video-overlay`; ids `gallery-<n>`, `slideshow-css`, `wix-captured-slideshow-css`, `wix-video-css` |
| Presentation, motion | `glyph-color` ([glyph-color.md](glyph-color.md)), `glyph-probe`, `glyph-probe-style`, `native-control-state`, `native-control-runtime`, `native-effects`, `native-node`, `native-profile`, `native-losses`, `native-runtime-loss`, `native-view-timeline-runtime`, `runtime-emoji` (the adapter's `runtimeEmoji.declaration` on `<html>` — `wordpress` from the default adapter's WordPress-origin hooks — when the page exposes that emoji runtime or its emoji images were restored to text; retained if any assembled device document carries it), `self-playing`, `viewport-entrance`, `viewport-entrances`, `viewport-entrance-loss`, `source-canvas`; classes `replica`, `content-desktop`, `content-mobile`, `content-mobile-inner`, `page-<slug>` |
| Platform evidence | `author-profile`, `access-gate`, `member-login` (attribute; class `member-login-<provider>`), `comment-form`, `source-evidence`, `reclaimed-space`, `cleanup-hidden`, `constructed-stylesheet`, `ported-embed`, `unported-embed`, `google-map-marker`, `google-map-embed` (also class), `google-map-rules`, `runtime-owner`, `squarespace-header-style`, `squarespace-crop` (on a banner image: its original size and focal point; empty on its frame), `squarespace-text-size` (on the parent of an image block's script-sized text: the font as a percentage of its width), `check-route-tab`; class `google-map-embed`; id `squarespace-header-visible` |

Some names never reach `website/`:
- capture strips `geometry-id`, `glyph-probe`, `glyph-probe-style`, `visual-iframe-*` and `embedded-document` before export;
- `probe-<uuid>` attributes are temporary evaluation-boundary node identities, removed before the probe callback runs (and again on failure); they are not portable evidence;
- frozen phone documents retain only bounded HTTPS iframes attested by `visual-iframe-*`, rebuilding their safe attributes before export; unattested frames and source iframe content are stripped;
- `google-map-marker` is validated source-owned `{lat,lng}` marker evidence consumed and removed during serialization; the portable map uses an ordinary bounded HTTPS iframe and the `google-map-embed` class only keeps it filling its original owner, the same-named attribute marks it as a capture-generated leaf for box-tree walks, and `google-map-rules` marks the capture-owned stylesheet that sizes it;
- `runtime-owner-script` and `runtime-owner-data` are inert capture stamps on an in-flow interactive root a cross-origin script rendered inside an authored container; export folds them into one `runtime-owner="runtime-<hash>"` marker and a `runtime-owned-regions/v1` source-evidence entry;
- `cleanup-hidden` marks a cleanup match the source runtime re-rendered after its removal; cleanup hides it instead of removing it again, and serialization drops it from the captured HTML;
- `fidelity check` sets `check-route-tab` on its live comparison page;
- DLA runtime scripts set `native-runtime-loss`, `runtime-emoji` and `document-unavailable` in the browser. Export writes `resting-panel` on an adopted panel it leaves closed, and the runtime toggles it.

They share the namespace anyway, so no capture name falls outside it.

## Author profile links

`data-blocks-engine-capture-author-profile="true"` marks a post byline or card link to a platform-generated member profile, including image-only avatar links. Only the link whose text names the author gets `rel="author"`. Capture retains the source link, text, image and styling; an importer can bind the link to the post's author archive, or keep the contents without a link if no author is proven.

Capture does not export confirmed platform-generated profiles or their sub-pages in any device document. The receipt records `route_omitted_platform_page` and a reason for each omitted route; these are deliberate exclusions, not missing routes or route-budget omissions.

## Runtime classes, interaction hosts and media originals

- `runtime-state-classes` is a non-empty, space-separated list of case-sensitive HTML class tokens added between the initial and settled poses of the same element. It is chrome identity evidence, not an instruction to remove classes from rendered markup.
- `scroll-direction` marks a control that scrolls its menu sideways: `-1` left, `1` right. It says nothing about whether the control shows, which depends on the live scroll position.
- `interaction-host` marks a host whose descendants are driven by a scripted interaction runtime. Its value lists the host's source `data-*` attribute names to carry if the host folds, separated by spaces, or is empty if none need carrying.
- `viewport-entrance` can include `customProperties`, an array of exact, case-sensitive CSS custom property names (including `--`) required by the entrance. Values stay in the inline style or recorded style poses.
- `self-playing` on a `<video>` without an `autoplay` attribute records that the page was playing it, or had played it to its end, at the baseline capture, before interaction probes. Its value is JSON `{"muted": boolean, "loop": boolean}`, the live state at that moment. It is evidence, not an instruction to autoplay. A video with an authored `autoplay` does not carry it, and absence does not prove a video never plays by itself.
- `original-src` on an `<img>` is the absolute or capture-relative URL of the original media behind an adapter-built rendition. It does not replace the rendered `src`.
- `fallback-src` on an `<img>` is the captured source behind an adapter's replacement `src` that capture still has to acquire. It never reaches the exported site: export keeps `src` when its bytes were verified, restores `fallback-src` otherwise, and drops the attribute either way (`src/lib/fallback-sources.ts`).

## Comment composer

`data-blocks-engine-capture-comment-form="true"` marks the outermost box of a post's top-level comment composer when the source accepts new comments. The marker appears on the resting box in each captured device document and travels with any copy inlined into the assembled page. It does not mark the comments heading, divider, existing comments, or reply controls. Closed comments have no marker. This is evidence for a consumer to put its native comment form in the same position, not wiring for the source editor.

## Scripted links

Capture probes href-less `role="link"` elements for same-origin navigation or a new-window destination. It also tries up to eight distinct plain buttons per captured profile, excluding controls with declared state, form submitters, and controls owned by other probes. Identical button markup is represented by one candidate unless distinct covered players distinguish the buttons; untested copies do not inherit a destination or an inert verdict. The probe intercepts `window.open()` and can read a later assignment to the returned handle's location. It only accepts a single HTTP(S) popup with no observed action on the source page during the bounded observation window.

Export projects proven popup destinations as ordinary `<a href target="_blank" rel="noopener">` links. It preserves the accessible name, children and resting button styles. Unresolved controls retain their original markup. The existing `scripted-link` attribute carries the original tag after lowering (including `button`), and `scripted-link-style` marks the fallback stylesheet. For popup links, consumers only need to preserve native link attributes and the exported styles.

Playback uses the same press, after the baseline lazy-load walk has mounted on-screen players. Buttons overlapping mounted video get priority within the eight slots. Capture requires a `play()` call on one previously paused, non-autoplaying media element; it does not require decoded frames. A rejection observed within the press window, multiple targets, or a competing action leaves the button unmarked. Media loads do not count as competing actions. Capture pauses the probed media at its earlier time and restores a removed or hidden cover. Export joins the button, media, and optional disappeared cover in each pre-press document using the attributes above. The key is unique to the player within a source document and shared by its matching device variants; consumers should act only within the visible variant.

## Root class width observations

`root-class-contracts` on `<html>` contains a JSON array of `{root, class, minWidth, maxWidth, evidence}`. Evidence is the sorted `{width, html, body}` class-set samples from the open desktop page. Capture probes at most three intermediate fluid-ladder widths (768, 1024, 1280), then restores its original viewport; it never navigates for this observation. Probing precedes source observation, fluid learning and serialization hooks so capture-time mutations cannot hide resize-driven classes. Each width, including restoration, requires matching class sets across a 500ms quiet window after animation frames, bounded to 1.5s; an unstable width invalidates the whole ladder instead of bridging an unproven gap. Only contiguous observed runs absent at the wide capture are projected. The next absent sample bounds the run, so ranges are sampled approximations, not exact measured breakpoints; disjoint runs remain unknown.

Matching leading root compounds in inline and available captured linked stylesheets receive ordinary media-gated CSS aliases in their original cascade position. Specificity and enclosing conditions survive responsive document scoping; no class-toggling browser runtime or consumer interpretation of the evidence is required. Unavailable linked sheets remain as authored.

## Sidecar schemas

Every sidecar schema is `blocks-engine-capture/<name>/v<n>`. The full list is `CAPTURE_SCHEMAS`. Blocks Engine reads five of them:

- `captured-interactions/v3` (`interaction-states.json`; component nodes with shared-component references)
- `capture-receipt/v1` — its `reports` array names the capture-root JSON sidecars to forward to an importer (additive; schema stays `v1`). `producer` (`name`, `version`, optional caller-supplied `package`) and `captureOptions` record the release and resolved options that made the capture (additive)
- `source-interactivity/v1`
- `finite-bootstrap/v1`
- `collection-status/v1`

`website/source-findings.json` uses Static Site Importer's own schema, `static-site-importer/source-findings/v1` ([loss-ledger.md](loss-ledger.md) section 5.1).

## Route component states (Refs #1034)

The v3 report stores components identical across two or more pages once in
`sharedComponents`, keyed by `sha256:` plus the SHA-256 of recursively key-sorted
component JSON (array order preserved). Each page keeps its complete, ordered
`components` list, using `{ "ref": "<id>" }` for shared entries and inline nodes
for route-only components. Both report and page schemas are v3. Expanding refs
recovers the v2 component arrays exactly; totals still count expanded per-route
components. Readers accept inline v2 reports as well as v3, and report unresolved
refs as structured diagnostics rather than failing the report. Portable HTML
replay continues to use the full route evidence, not the shared table.

Each route's `components` array groups a surface's `initial` state, bounded observed
`states` (id and HTML), and `transitions` (from/to state ids and a click trigger
selector). Tabs, disclosures, dialogs, listboxes, carousels and menus are classified
from semantic roles and ownership. A tab's `aria-controls` target without
`role="tabpanel"` is a panel once activating the tab selects it and shows that target in
place of the others; its states then carry the role. A tab whose link leaves the page is
`unsupported`. Unclassified surfaces have `status: unsupported`
and are not materialized as hidden panels. Partial exploration is evidence, not a
claim of complete coverage. A menu, dialog or listbox whose trigger was activated but
opened nothing has `status: partial` and a `reason`, and `component_partial_count`
includes it. A disclosure whose declared trigger is not rendered may carry `control`: the
visible button proven, by operating it, to toggle the panel (`selector` in the captured
document, the `panel` id, and `depth`/`path` from that panel). Its states and transitions
then describe that button. For a repeated `aria-controls` id, the nearest ancestor
containing a single matching target establishes the panel; ambiguous peers are not
interchangeable. A visible, vertically clipped panel is recorded with `clipped: true`
only when activation expands the same content through a panel class or style change
and dismissal restores the resting pose. Its `panel` selector identifies the authored
slot, and observations from different viewport widths are retained separately.
A disclosure may instead describe a whole `accordion`, whose
items name no panel and mount it only while open: `selector` is the group, `item-<n>` is
the panel observed for item `n`, and `accordion` records each item's resting state and
panel position, and whether opening one was observed to close another (`exclusive`).
Export places each unmounted panel in its item with `hidden`, on the `local-disclosure`
contract. If the group could not be returned to its resting state, the component is
`partial` and nothing is placed. Probe-specific replay evidence belongs to a component
state, not a second exported trigger inventory.

Links in the report's markup (`html`, and fields such as `activeHtml`) resolve as the
exported page's do: a captured route is its local address, an uncaptured or external
address stays the source's. `htmlBytes` and box-tree evidence describe that shipped
markup. Selectors, `sourceUrl` and navigation `url` fields keep source values. An image
that only a non-gallery panel names is not downloaded, so its source address remains.

### Box-tree evidence of an opened state

When an interaction opens a panel (dialog, menu, disclosure, or a dialog already
open on load), capture records the panel's boxes and used styles in the same page
task that takes its markup. The evidence ships in `interaction-states.json`. All
of it is additive and optional; the report schema stays v3.

- **Where.** A component state with evidence carries `boxTree: { "ref": "sha256:<hash>" }`,
  a key of the report's top-level `stateBoxTrees`. Resolve `sharedComponents` first;
  the reference is the same on every page. Identical evidence is stored once.
- **Value.** A `stateBoxTrees` entry has the shape of an exported page sidecar,
  `blocks-engine/box-tree/v3`: `viewports` (name to `{width, height}`), a `styles` table,
  and `nodes` by id, each with `children` and per-viewport border box and `used_styles`
  index. The ref is the SHA-256 of the entry's compact JSON. `source_path` is
  `interaction-states.json`, because the document is a string inside that file. Entries
  carry no author-rule matches.
- **What it describes.** The state's `evidence.dialog.html`, or the state's own `html`
  when it has no `evidence.dialog` (a panel open on load). A disclosure's state `html`
  is its trigger followed by the same stamped panel markup. The trigger is recorded while
  the panel is open, so its label, icon and attributes can differ between states.
- **Binding.** `source_hash` is the SHA-256 of that exact markup string as parsed from
  the report, `data-blocks-engine-node-id` attributes included; `scriptless_source_hash`
  is the page sidecars' scriptless digest of it. Ignore the entry when neither matches.
- **Node ids.** `state-<hash>:n<index>`, in document order, derived from the state's markup
  and observations. They never equal a page document's id (`n<number>`, optionally behind a
  device name) or another state's.
- **Viewports.** One entry per capture viewport whose pass opened the panel with the same
  markup. A viewport whose panel had different markup is absent, not approximated.

Replay markup inside the exported pages (`dialog-panel-state` and wired panels) is not
stamped, so page sidecars are unaffected. A state without `boxTree` has unstamped markup
and no evidence. Evidence that is not proven, or that would take the report past the
10 MiB per-file limit (largest left out first), is reported as
`interaction_box_tree_unproven`; the state itself still ships.

The settled, cleaned route document is snapshotted before component exploration.
Only learned geometry and capture annotations may be projected back onto that
initial tree; exploring another tab or slide never replaces it. Lazy tab panels
are obtained by clicking their triggers and materialized hidden beside the initial
panel. Native details retain their authored `open` state.

`unsupported="collection"` marks collection controls that cannot be replayed;
these are disabled, with an `interaction_unreplayable` loss finding. Collection
component nodes add a stable, first-observed member inventory (destination URL,
then normalized text and media), observed control/value membership sets including
empty and reset probes, and explicit coverage limits (20 pages, 200 members,
24 controls). Pagination unions feed linked-page discovery. Existing consumers
may ignore the additive `collection` field. Search probes are bounded samples,
not a claim to enumerate every possible query. Export displays the captured union
rather than silently leaving a live-looking inert filter.

`tabs`, `component-runtime`, `component-disclosure` and
`component-disclosure-runtime` and `component-carousel-runtime` are portable replay attributes.
A named button without a declared disclosure relationship can also produce a `disclosure`
component. Capture checks a bounded shortlist with non-empty concealed panels in a small
local container. It records the observed viewport, panel selector, and closed/open markup
only after observing a press reveal and a second press re-conceal the same existing panel.
A missed opening gets one retry within the probe budget if the trigger and panels are still
in their original closed state. If the first press answered late, capture uses that opening
instead of pressing again. Form-associated buttons, link descendants, and controls already
owned by another component are excluded.
`container` lists the classes the press adds to and removes from the panel's parent, when any;
replay toggles them with the panel.
Export binds the two states to the panel's existing slot using the same component replay runtime.
A `component-disclosure` value of `clipped-<n>` marks a control that expands a visible,
clipped panel in place; several copies of one control can share it. Its panel is the only
element with the id named by `aria-controls` within their nearest shared ancestor, and
opening only changes attributes and classes. An importer has to keep the marker,
`aria-controls`, the panel's `id` and the runtime; the surrounding tree may change. It is
not a show/hide panel: the closed panel stays partly visible.
`transform-toggle` marks an element a press turns between two resting transforms,
showing content that faced away (`backface-visibility: hidden`). Its value is
`{"poses":[resting, activated]}`. `transform-toggle-trigger` marks the element that is
pressed: the same one or an ancestor. The relation is proven by pressing twice with a real
pointer; a card that does not return to its resting pose is reported as `partial` and is not
marked. `transform-toggle-runtime` marks the script that replays it, by pointer and keyboard.
`field-reveal-trigger` marks a button whose press opens no panel, but shows and focuses a
text field already in the page through classes of the elements around both. Each of those
elements is marked `field-reveal`, with the value `{"add":[tokens],"remove":[tokens]}` the open
state changes. The field is the first text field of the nearest marked element above the
button. It is recorded only when the source returned to its resting classes once the field
lost focus or the page beside it was pressed. Replay closes it when focus or a press goes elsewhere; a second press does not.
`field-reveal-runtime` marks the script that replays it.
`component-visibility` marks the stylesheet that keeps `hidden` effective on panels
controlled by captured tabs, even when author classes set `display`. `initial-node`
is private correspondence used during geometry projection and removed before export.
`released-geometry` is equally private: it names inline declarations that moved into load-width rules.
The old pager-slideshow expansion and post-exploration gallery initial-state
realignment are retired. Existing v1/v2 capture-cache probe records are accepted as
inputs, but the published sidecar has one component inventory.

Follow-up slices remain: cross-viewport node reconciliation (point 5), normalized
scroll/animation/generated identities (point 6), declared motion (point 7), and
broader filter/pagination and deep-link fixture coverage. This slice does not
claim those contracts.

### Stepped flows

A component of `kind: "stepped-flow"` in `interaction-states.json` is a region
that asks one step at a time and replaces its own controls when the visitor
advances: a quiz, a wizard or a multi-step form. Its `states` hold each step's
markup and each result screen's; `transitions` link them. The additive
`steppedFlow` field carries:

- `steps`: per step its headings, controls (label, type, name, required, options),
  the `advance` control (`enabledByAnswer` when it waited for an answer) or
  `advancesOnAnswer`, and the `back` control once proven.
- `ends`: observed endings. `screen` is a result, `submit` names a submit
  control that was never pressed, `navigation` left the page. `reachedBy` lists
  the answers of each walk that ended there.
- `coverage`: `complete` when every alternative was tried and every walk took
  the same steps to an ending; otherwise `partial`, with the component's `reason`.

`reachedBy` is a sample. It does not state the source's scoring or branching
rule, and a consumer must not infer one. The exported page keeps the first step
as markup, `replay` is `unsupported`, and an `interaction_unreplayable` loss
names the flow.

## Recognized capture runtimes

A consumer retires or tolerates a capture helper script only when the sha256 of its trimmed body matches a digest the consumer recognizes. The export test hashes the emitted bodies and asserts these values:

| Runtime | sha256 | Status |
|---|---|---|
| Disclosure interpreter (`script[data-blocks-engine-capture-disclosure-runtime]`) | `5dd2db81c39f8f39c3756df8f8588fec6fe84e4a2ea2186fdf81b019f1aa2d6e` | Changed by #1194: replays class-token deltas on the trigger and its descendants. Supersedes the #1097 body (`086fc824…`). Blocks Engine must publish this body before recognizing it. Until then Blocks Engine keeps the captured runtime. |
| Gallery helper (`script[data-blocks-engine-capture-gallery-runtime]`) | `456af76323601e51d851d3a4d6fe4ff6e3989c9969562f425fd72103c5c57c6b` | This producer's current helper, which includes the src-swap sequence cycle from #711. Blocks Engine's `capture-gallery-runtime.js` (`0a6bf62a…`) is the renamed pre-#711 helper. Before #787, Blocks Engine's digest `1321b380…` was also the pre-#711 body, so the two never matched after #711. To recognize the current helper, Blocks Engine should publish this body and digest. |

## Site-authored iframe documents

An iframe with the empty `data-blocks-engine-capture-embedded-document` attribute
and `src="/embedded-documents/<sha256>.html"` references an opaque asset under
`website/embedded-documents/`, named by the SHA-256 of its unchanged served
bytes. It is not listed as a route. Its sandbox is exactly
`allow-scripts allow-forms allow-popups allow-downloads` (never `allow-same-origin`).
The download is limited to 10 MiB per document (or a lower capture limit).
The response body may outlast the header timeout while bytes keep arriving,
but remains subject to idle, total transfer, and capture deadlines. If capture
cannot copy the document, including when it detects a dependency on a relative
file, the iframe keeps its source URL and capture records a diagnostic.

## Migration

This producer previously wrote these names. Consumers read only the new ones. Producer and consumers were released in lockstep (#787 option A), so there is no compatibility path in either direction.

| Previous | Now |
|---|---|
| attribute `data-dla-<name>` | `data-blocks-engine-capture-<name>` |
| class `data-liberation-<name>` | `data-blocks-engine-capture-<name>` |
| class, id or token `dla-<name>` | `data-blocks-engine-capture-<name>` |
| id suffix `--dla-<variant>` | `--data-blocks-engine-capture-<variant>` |
| schema `data-liberation/<name>/v<n>` | `blocks-engine-capture/<name>/v<n>` |
| `website/capture-findings.json` (`data-liberation-agent/capture-findings/v1`) | `website/source-findings.json` (`static-site-importer/source-findings/v1`) |

`data-blocks-engine-capture-inert-control="true"` is evidence that the captured control has no observed behavior to replay. The disclosure probe uses it for pointer or declarative-hook controls with no mutation, URL/history, dialog/popup, or component visibility/geometry effect over its 400 ms settle window. The Duda adapter also uses it for links in a single-page pager.

For plain buttons, the scripted-link probe requires two fully observed, effect-free presses on a settled page, each with a 1.2 s observation window. A mutation from an already-running entrance animation elsewhere can invalidate a sample; the probe retries after the page quiets, within the same route budget. Navigation, popups, clipboard or print actions, network requests, dialogs, media, scrolling, focus changes, form or ARIA changes, and click-caused DOM mutations all prevent an inert verdict. Untested, blocked, unsafe, hidden, disabled, or already-wired buttons are not marked by this probe. The marker applies only to the tested button in that captured profile.

Buttons in the shared footer are pressed the same way, once per profile, by the entrypoint's shared-chrome probe, with the page scrolled away from both ends. Each route then marks its own footer button when its markup is identical and occurs once in the document; the route does not press it. A footer button beside form fields, or on an entrypoint too short to scroll, is not tested.
