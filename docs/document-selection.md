# Source-owned document selection

An adapter can declare `liberation.documentSelection(documents)` after examining
the raw captured documents. It returns a `DocumentSelection`, or nothing when
the source selection mechanism is not established. The generic exporter never
contains a vendor UA rule.

`kind: 'device'` supplies an ordered, serializable set of user-agent regular
expressions, a default document key, all supported document identities and public
provenance describing the classifier's coverage. Rules use only the request UA;
viewport width, pointer and hover capabilities are not substitutes. This is a
bounded platform translation, not evidence that the source's private server
classifier has been recovered. Adapters must test the translation against public
responses for every identity they claim.

The existing desktop and mobile HTML inputs remain available as `desktop` and
`mobile`. `liberation.additionalProfiles(primaryHtml)` declares additional
`CaptureProfile` recipes from the acquired primary document. Recipes carry a safe
identity key, dimensions, an optional Playwright device name or context overrides,
and optional reference widths. Device names are resolved lazily through the public
Playwright device map; the generic capture path contains no tablet UA or Wix rule.

`liberation.referenceWidths` declares the CSS widths reference views are frozen and
compared at: one list for every profile, or a list per profile id. Declare per
profile only the widths a visitor's device can show. Wix freezes desktop at 390,
768 and 1440, tablet at 768 and 1440, and phone at 390 and 768. Without a
declaration, desktop is frozen at 768 and 1440 (also 390 when it is the route's only
document), phone at 390, and any other profile at its own width.
`resolveReferenceWidths` in `src/lib/screenshot/capture-profiles.ts` owns these rules.
Image renditions are observed separately: every width a per-profile declaration
names is still visited for the phone and desktop documents, because export can use
the image files either one loaded.

The same settled-page capture and shared resource store acquire each profile, with
isolated HTML/geometry/image paths and per-profile interaction metadata. Legacy
desktop/mobile section and design sidecars are not overwritten by an additional
profile. The screenshot manifest records actual browser flags, UA, pixel density,
recipe and artifacts in `profiles`. Additional HTML paths are owned by
`profiles[id].html`, for example `profiles.tablet.html: 'html-tablet/page.html'`.
`documents[id]` records only the browser document URL and effective base as
`{ url, baseUrl }`, for baseline and additional profiles alike; the profile's
`documentUrl` retains the same URL/base context. HTML paths are confined
to the capture directory. A declared but absent document is recorded in the
receipt and source profile, makes capture incomplete, and displays an unavailable
identity message instead of rendering another device's tree.

The portable file embeds all available trees and their original viewport metadata.
DLA-owned synchronous classic scripts are inserted after source-script sanitization:

1. The export declares exactly one viewport META and the complete visibility CSS
   for the available identity keys. The beginning-of-head selector overlays
   source-owned root attributes and updates only the existing viewport node's
   selected attributes before body parsing. It constructs/appends no META, STYLE
   or asset nodes. Unavailable identities have no viewport content or visible
   source tree, rather than using the default identity's head.
2. Synchronous parser scripts emit only that identity's active style/link media,
   preserving authored media queries and native render-blocking stylesheet loading.
   Merely activating a `media="not all"` link at the end of head allowed Chromium
   to paint fallback typography; the regression records first-frame linked CSS.
   Inert originals stay available to the existing resource localization pass.
   Inline CSS reuses the zero-specificity scoper;
   root-only rules also apply to the actual roots, because a `display:contents`
   document wrapper cannot carry the body's margin or viewport overflow.
3. The beginning of the body restores that document's body flags before content
   parsing. Attribute-gated visibility keeps the other trees out of layout.

## Hosting and document-scope handoff

Every emitted device-profile wrapper carries the generic presence marker
`data-blocks-engine-capture-document-scope` alongside `data-blocks-engine-capture-device-document="<identity>"`.
Captured tokens, IDs and motion bindings may repeat across independent profile
documents. A consumer must resolve a binding inside its nearest declared scope,
not through a global first-match lookup. A device contract with one available
document still emits one boundary. An ordinary unwrapped single document remains
one document; consumers can use their normal document-root fallback.

The synchronous root scripts are ownership overlays, not root replacements.
For each of `html` and `body`, the captured roots define the union of source-owned
class tokens and inline style properties. The overlay removes only that union,
then applies the selected source tokens and values, including CSS priorities.
Unrecognized hosting-runtime classes and properties remain intact. CSSOM parsing
preserves custom-property case and shorthand semantics; source-owned `lang`/`dir`
attributes follow the same selected-root ownership. No destination-specific names
or hosting-platform heuristics participate in this contract.

Stylesheet `media="not all"` on an inert serialized node is runtime activation
state, **not an authored source media condition**. `data-blocks-engine-capture-source-media` retains
the original source media list (or `all` when absent) on both inert nodes and the
parser-emitted active copies. Destination converters and stylesheet analyzers
must preserve this provenance and use it for authored-media analysis instead of
inferring source facts from the inert `media` attribute. They must separately
carry the document identity/scope and pre-layout selector/viewport semantics.
These are handoff requirements, not proof that any particular destination has
implemented them. Conversion, host-root coexistence and combined scoped motion
acceptance remain independent downstream gates.

All stylesheet URLs are present on declared serialized LINK nodes and normal
CSS URL/import declarations. The parser-time stylesheet emitter reads the selected
declared node, preserves its already-localized href/content and authored media,
and emits that same node at its source head position. It computes no URL, creates
no script asset, imports no module and chooses no asset from a runtime URL string.
Changing a declared LINK href during relocation therefore changes the emitted
active LINK as well. Consumers must preserve this head ordering and static-node
provenance; an inert LINK is not an unknown runtime-created asset.

The META is also a declared head target required by the selector. A compiler's
runtime DOM-parity check must account for document-head targets carried by its
head metadata/materialization contract rather than only generated body blocks.
This requirement does not exempt DLA scripts from asset or DOM proof. A missing
head target remains a conversion blocker until the owning head contract preserves
and proves it.

No routing server, provider runtime, deferred hydration, or viewport resize is
required. Selection remains constant on resize. With JavaScript disabled this
device-selected representation is unavailable; it does not claim server-rendered
no-JavaScript parity.

`kind: 'width'` carries an observed same-profile transition's `switchWidth` and
evidence. It uses the existing responsive CSS assembly. A separate canvas floor
or unrelated stylesheet boundary cannot override this declaration. Undeclared
legacy captures retain their existing assembly and do not gain a claim of measured
device selection.

### Responsive strategy decision table

[`RESPONSIVE_DECISION_TABLE`](../src/lib/responsive-strategy/decisions.ts) is
ordered within each stage: the first matching rule wins. Capture and export
supply facts and execute the verdict. A later stage can use evidence that was
not available to an earlier one; in particular, the capture mode is not a
promise about how many documents export will ship.

| Stage | Precedence and result |
|---|---|
| Site gate | An explicit request wins. Otherwise adapter-declared device documents, a failed entrypoint probe, or different or unavailable server HTML keep the site `dual`. Matching server HTML permits route-local `reflow-only`. |
| Route check | A covering rendered proof or an alike failure can avoid a second document. Otherwise a failed check, different or unavailable server HTML, or missing structure keeps the route `dual`. Body-class and keyed runtime-style differences take precedence over DOM equivalence. A DOM difference can still reflow if export treats the documents as equivalent. Other dual or failed checks retry once unless the recheck already confirmed the identity difference. |
| Width and middle capture | For dual routes served matching HTML, probe above stylesheet boundaries. The first non-phone rendering sets the switch; if it is not the desktop rendering, probe for where that middle rendering ends. Capture a middle profile only when the range is bounded and the desktop/phone pair is being captured. |
| Fluid learning | Learn only when capturing new HTML with learning enabled. Desktop runs the viewport-class sweep before geometry; other profiles learn geometry alone. Explicit ladders are sampled as given. Adaptive sweeps use the phone or bounded middle band when known, and the full ladder for desktop, which may ship at every width. |
| Export width and middle | Device selection bypasses width selection. Otherwise use the observed adapter width, then the probed switch, then the phone width for identity-specific server HTML, then the measured canvas floor, then the phone/stylesheet fallback. A matching, bounded middle range with a captured document ships in its own wrapper; an observed range that cannot ship records `responsive_layout_uncaptured`. |
| Export assembly | No phone capture or a deficient shell ships only the substantive document. For a pair, a source phone-only class gate binds the portable render. Otherwise a raw collapse reuses the raw analysis before normalization; a source dual or middle range uses the portable pair. With a middle range, one document ships when the middle document reconciles with desktop without device-only elements, with the same body classes, and the phone document reconciles with the result; otherwise every document ships. Missing bodies cannot form a dual render. Native effects, root-state interactions and native cascade constraints keep a pair structural; equivalence and identity reconciliation can collapse it. Node correspondence is attempted only on the portable pair. |

The strategy table supplies the existing receipt reasons (`deviceMode` and
`responsiveVariants`) and the middle-layout diagnostic reason and code. A rule
ID is internal to the table, not a new receipt field. Each rule has a case in
the browser-free decision test.

### Reordered siblings

The desktop and phone profiles normally send different user agents. Each must
keep its own main-document response because the origin can use that identity to
select different markup or a different URL. To avoid duplicating the whole page
when those requests merely return a different list order, export keeps
one tree in desktop order when the siblings both captures list match one to one
under the same matched parent. An item only one capture lists ships for that
capture's width; a phone-only item sits before the last desktop item, so the
desktop list keeps its first and last item. A reparented sibling, or a one-sided item holding content the
other capture placed elsewhere, does not qualify.

For device documents with capture geometry evidence, assembly first tries
an ordered union of all available profiles. It aligns each child list by
identity, hook, and shape, then keeps the variants that cannot share markup in
separate islands. The existing device scripts replay class and inline-style
strings; visibility rules hide inactive islands without removing them. A plain
one-sided wrapper can stay around shared content if it adds no authored layout
and the stylesheet probes accept it. A layout-bearing wrapper stays separate.
Unselected data attributes and image scheduling hints keep the representative
value, and compatible entrances keep the default observer options.

Geometry tokens are combined, entrance state is reconciled by device, and a
shared box-tree node records its alternate capture address. Evidence that is
consumed as a single value, such as fallback image sources and visual iframe
measurements, stays with its own element. The device receipt reports split
reasons and counts the elements in each side's islands. Stylesheet probes check
whether hidden siblings would change structural selector matches. Inserting
an island preserves shared list edges when allowed by source order. Changed
rules require separate child lists unless their declarations are provably
redundant. A linked selector that would need an id rewrite prevents the union.

Other device documents use component reconciliation. A component one tree
cannot serve ships once per device and the rest stays shared:

- a sibling the device renders in another order, unless both stylesheets place it
  themselves (a grid area, an absolute box);
- a component whose viewport entrance differs in more than the pixel lengths each
  canvas measured. Invalid entrance evidence still keeps the documents separate;
- a component whose per-device class sizes a button it directly holds.

Inside a header or footer that every device identifies, a component splits only
at an authored `id` or at the header or footer itself. Other identifying
attributes are unique on some routes and not on others, so splitting at them
would make the same chrome differ from route to route.

A captured fragment marker does not prevent splitting the default component
around it when the other device's marker lands in shared content. The default
marker keeps its position and the other device gets its own marker at the
captured landing. A fragment without a proven landing still prevents the split.

A form field whose id is regenerated on each load, with its label in another
cell, takes the default's id when both forms list the same captioned controls in
the same places. A wrapper only the default renders stays, without a box on the
device.

A still that a player hides beside its video (`opacity: 0`, sized inline) ships
once. Its `srcset` holds the default's file and, for denser screens, the device's.

An empty spacer that the device's own stylesheet selects by attribute joins the
tree for that device only.

### Middle width ranges

Width selection is not limited to two documents. When a dual route's phone
identity, probed just above each stylesheet width boundary, renders a layout that
is neither the phone nor the desktop document, the source declares a third,
middle layout (#1379). The range ends at the first later boundary above which the
phone identity's rendering stops matching that middle rendering. A probe's
rendering is its body structure, body classes and the class tokens of every
element below `<body>`: width-selected frames can share one tag tree and differ
only in classes. A token that only one identity renders at its capture width
never decides a match (it can be that identity's runtime marker); a token
neither capture-width rendering has always does. It need not match the desktop identity exactly: a
runtime can render the desktop frame for the phone identity with its own injected
styles or body classes. Probe classification ignores empty elements directly
under `<body>`: they are runtime mount points that one identity or width gains
without rendering anything. Capture
samples one desktop-identity viewport inside that range — a common tablet width
(1024, then 768) when the range contains one, otherwise its midpoint — as the
`middle` capture profile.

The export first folds the ranges into one document, widest first: the middle
document into the desktop one at the middle `maxWidth`, then the phone document
into that result at `switchWidth` (#2755). Each fold is the ordinary two-document
collapse, so styles stay scoped to the range that served them, and the route
records `variants: 1`. The middle document must reconcile with desktop without device-only elements and
with the same body classes: a device-only island names one side of one switch, so
only the phone fold may add one. Otherwise the export assembles every
document as ordered width ranges, each selected at the source's own boundaries:

| Width | Document wrapper |
|---|---|
| ≤ `switchWidth` | `data-blocks-engine-capture-mobile-document` |
| `switchWidth + 1` … middle `maxWidth` | `data-blocks-engine-capture-middle-document` |
| > middle `maxWidth` | `data-blocks-engine-capture-desktop-document` |

The outermost ranges keep the desktop and mobile classes, so two-layout output is
unchanged. The middle document's anchor targets take the
`--data-blocks-engine-capture-middle` id suffix and its styles apply only inside
its range. The route's `responsiveVariants` records `variants: 3` and the
`widthRanges`; its frozen reference cell is the sampled middle width. A middle
range with no upper bound (no later probed boundary changed the middle rendering), or
without a captured middle document, keeps the two-document assembly and reports
`responsive_layout_uncaptured`.

### Geometry written at load

A source script can read the width once, at load, and write inline geometry it
never revisits: a header offset only below 1024px, or a wrapper height that
differs with the load width. The desktop document serves narrower widths than
it is captured at, and a resize cannot show such a value, so capture learns it
from fresh loads (`src/lib/screenshot/load-geometry.ts`).

- **Signal.** The device check already loads each route at desktop and phone
  widths. A box-geometry declaration that the phone load wrote differently from
  the desktop page resized to that width starts a measurement. A route without
  one loads nothing more. A site captured `dual` has no per-route checks, so
  the entrypoint's probe pages give the signal; an explicit `dual` request or
  adapter-declared device documents run no probe and learn nothing here.
- **Measurement.** Complete loads at the capture width and at a tablet width the
  desktop document serves are compared. The difference counts when the wide page
  keeps its value across a resize and a second narrow load repeats the first, so
  rotating and random values are dropped. Up to six more loads, at stylesheet and
  common device boundaries, locate where each value changes. A document that also
  serves phones is sampled as a phone too.
- **Reuse.** A route that shows only known signals, or runs the same scripts as a
  measured route and had no rendered check, reuses the measured rules for
  matching elements. After three measurements that found nothing, new signals
  are no longer followed.
- **Copy.** Differences become width-scoped rules on the element's
  `fluid-segment`. An inline value a narrower load did not write moves from the
  style attribute into a rule starting where the source writes it. The capture
  width renders as before.

The decision's `deviceMode.loadGeometry` records the loaded widths, time, and
sampled values; the route's `loadGeometry.carried` lists the rules in its
document. The time is part of the `device-check` phase. An inline geometry write
confined to widths between the phone and capture widths gives no signal and is
not carried by this check.

The separate root-class probe compares a fresh 768px desktop load with the
resized desktop page. It carries stylesheet-backed classes on `<html>` or
`<body>` only if they repeat on a second fresh load, and bounds the exported CSS
by widths where the class was observed. Routes with the same proven runtime
reuse the result. After three probes find nothing, new runtimes are no longer
checked for load-only classes.

## Classic Wix coverage

The Wix hook activates only for a captured `wixDesktopViewport` and a classic
`wixMobileViewport` / `device-mobile-optimized` pair, not responsive Wix Studio.
The public responses establish Desktop, Smartphone and Tablet identities. The
adapter's UA translation is bounded to conventional desktop, iPhone/iPod,
Android phone/tablet, iPad and the declared legacy phone families. It is not
Wix image-kit's `max-width:767px` image-fitting helper.

Ordinary sources retain meaningful desktop and iPhone defaults. The Wix adapter
declares a real iPad capture for classic sites and requests 390/768/1440 reference
widths under each identity. The tablet HTML is captured from that browser context,
not made from the desktop tree with a substituted viewport.

## Identity-aware frozen evidence

Required cells are declared before navigation. `scope.cells` names each source
URL, profile, viewport and state independently; a failed navigation remains a
required pending cell. Every profile/width freezes a fresh source navigation in
the original browser context, before fluid rewriting. Document, observation and
screenshot filenames include the profile identity so same-width evidence cannot
overwrite another device's artifacts.

Frozen comparison defaults to all declared cells and replays each cell's browser
identity. The public replay whitelist includes UA, density, mobile/touch flags,
locale, timezone, color scheme, reduced motion and optional `screen` dimensions.
Capture passes the resolved construction identity (including device-preset values),
not just unresolved recipe overrides. Stored recipes, identity metadata and replay
options never contain storage state, cookies, headers, HTTP credentials or other
transport/authentication fields.

An explicit preset screen is independent of the requested viewport.
`Page.setViewportSize()` resets screen dimensions even inside a preset-screen
context. Reference collection therefore constructs a fresh context at the target
viewport when screen is explicit, retaining the resolved screen. Source session
state may be reused in memory for those source navigations but is not serialized
as replay identity. Profiles without a fixed screen retain meaningful
viewport-derived screen defaults. Programmatic callers may select `profiles` and `widths`; CLI callers may
use `compare <directory> --profiles tablet` (or comma-separated identities). MCP
accepts the same `profiles` array. Profile selection is frozen-only: it is not an
unobserved live-source emulation heuristic. Reports and evidence paths include the
profile, and coverage counts required/measured/pending cells per profile.
Device-selected routes also compare the source-selected viewport directives,
without relaxing geometry, typography, image or animation gates. A fixed-width
tree must not conceal a substituted viewport head.

Existing width-only reference fixtures keep their width-only lookup when they
have no declared cells. New ordinary-source references preserve the prior default
desktop cells at 768/1440 and mobile cell at 390. Explicit out-of-scope widths,
unknown profiles, unsupported states and ambiguous evidence remain unproven.

Neutral Chromium tests serve the actual exported directory through an ordinary
static server, compare native viewport/typography/geometry against UA-selected
source responses at identical widths, record the first animation frames, resize
without changing device identity, exercise a coarse-pointer desktop UA, and
exercise a same-profile 800px source transition with an unrelated 980px floor.

The capture-to-comparison fixture additionally acquires all three real source
responses, verifies six independent same-width cells through static hosting,
filters tablet capture/materialization acceptance, and proves that a failed
tablet acquisition leaves required coverage intact. Identity and cell coverage
are evidence of acquisition/routing, not a claim of complete site fidelity.
