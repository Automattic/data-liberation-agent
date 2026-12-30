# Box-tree v2 validation (#1905)

The producer emits `blocks-engine/box-tree/v2`. The existing style vocabulary is
extended with typography, placement and background geometry longhands. Both the
serialization observation and subsequent width observations use the same observer.
No additional settle or resize is introduced.

Observations optionally contain `pseudo.before` and `pseudo.after`, with `content`,
`used_styles` and `border_box`. `none`/`normal` content and `display:none` are omitted.
Pseudo-elements do not expose a DOM bounding rectangle: their box uses computed
width/height plus padding and borders for content-box sizing, and computed left/top
**offsets**, not viewport coordinates. Unresolved `auto` values use zero; original
keywords remain in `used_styles`. This is computed geometry, not a measured glyph
or transformed screen rectangle.

## Checks run

- Focused browser/vocabulary tests: 3 files, 8 tests passed (~21 seconds).
- Failure-class guard: 4 tests passed.
- `npx tsc --noEmit`, `npm run build`, `npm run test:package`: passed.
- Generated distribution bundles restored after validation.

## Wix recapture

Command (output is cwd-local and ignored):

```sh
TMPDIR=/tmp npx tsx src/cli.ts https://sdnunca.wixsite.com/my-site-1/ \
  --output .tmp-probe/issue-1905 --route-limit 10
```

Captured 5/5 discovered routes, producing **10/10 v2 sidecars**. All ten SHA-256
`source_hash` values matched the final bytes at their `source_path`.
Discovery reported a sitemap failure after three attempts, so this does not prove
that all routes on the live site were discovered.

| Sidecar | Bytes (including trailing newline) |
| --- | ---: |
| my-site-1.json | 1778218 |
| my-site-1.mobile.json | 1554915 |
| my-site-1--about.json | 1993621 |
| my-site-1--about.mobile.json | 1556353 |
| my-site-1--accessibility-statement.json | 1900698 |
| my-site-1--accessibility-statement.mobile.json | 1473980 |
| my-site-1--privacy-policy.json | 1391738 |
| my-site-1--privacy-policy.mobile.json | 959763 |
| my-site-1--terms-and-conditions.json | 1402942 |
| my-site-1--terms-and-conditions.mobile.json | 970975 |

`compare .tmp-probe/issue-1905/sdnunca.wixsite.com-my-site-1` was also run.
It **failed**: missing `/about/index.html#case-studies` and `#about` anchors,
and image mismatches in four of six homepage identity/width cells. Both 1440px
cells passed. The default reference sample freezes only the homepage, leaving
four routes without frozen fidelity evidence. These results do not establish
full-site visual fidelity; the sidecar schema/hash acceptance above passed.

## Export sidecars carry every served width (#1943)

`website/box-tree/<route>/index.json` describes `website/<route>/index.html`, the one
document served at every width. When the route has a phone capture
(`box-tree/<slug>.mobile.json`), the sidecar declares both `desktop` and `mobile`, and
every node it keeps has an observation for each declared viewport.

- Phone and desktop captures number nodes independently, in document order, so an
  equal ID is not the same element (on sdnunca's homepage, 392 of the 536 shared IDs
  name different tags or parents). Counterparts are matched structurally: from the
  roots, matched parents align their children by tag and authored `id`.
- A desktop observation of this document at phone width, when the desktop capture has
  one, wins over the phone capture's. The phone capture's own `desktop` observation
  describes the phone document and is never merged.
- Nodes without an observation in every declared viewport are dropped, and `children`
  point to the nearest kept descendants.
- Width-selected pages (`mobile:` or `middle:` identities in wrappers a media query
  shows) serve their desktop document only at desktop widths, so the sidecar declares
  `desktop` and the desktop document's nodes keep the desktop capture's observations.
  Alternate identities and all wrappers stay unobserved.
- Device-selected pages (wrappers with `data-blocks-engine-capture-device-document`)
  serve each document whole, at every width, to the visitors its rule names. The sidecar
  declares every captured viewport, and each `mobile:` or `tablet:` node carries its own
  capture's observations. Only the wrappers stay unobserved.
- Phone-only fragments grafted into a single served document
  (`data-blocks-engine-capture-mobile-only` outside any width-selected wrapper) carry
  the phone capture's IDs, so they are namespaced `mobile:` too. That keeps every ID
  unique, and the page still merges phone observations onto its desktop nodes.
- Every other device document a route captures is observed at the same sizes, in
  `box-tree/<slug>.<device>.json`. An element the shared document took from it (a
  `data-blocks-engine-capture-device-only` island) is `<device>:<id>` and carries that
  capture's observations, when both trees declare exactly the same viewports. Otherwise it
  stays unobserved. The `middle` document is only served whole and has no sidecar.
- Routes without a phone capture keep their declared viewports.

## Widths where the live page rearranges itself

A page script may move or remove elements when the viewport is resized. The live DOM at
that width is then not the saved document, so capture leaves the width out, records
`box_tree_viewport_dropped` on the profile, and lists the width under
`rearranged_viewports` in the capture-root sidecar.

After the browser pass, `src/lib/screenshot/rearranged-widths.ts` opens the saved document
offline at those widths: captured resources only, no page scripts, the same device, and the
same box, style and rule-match collectors. The width is added only when

- the offline document first reproduces the live observation at the capture's own width
  exactly (children, boxes, used styles, pseudos and rule matches; an outline of style
  `none` paints nothing, so its width and color are not compared), and
- every stylesheet, font and rendered image it asks for was captured.

Otherwise, or when the time or byte limit (`DERIVED_MEASUREMENT_LIMITS`) is reached, the
sidecar keeps the widths the live page gave and `rearranged_viewports` stays in it; the
capture log names the reason. The diagnostic describes the live page, so it remains when
the width was recovered.

## Rule match table (#2521)

Box-tree sidecars (capture `box-tree/` v2 and exported `website/box-tree/` v3) may carry
`rule_matches`, schema `blocks-engine/rule-matches/v1` (Stage A of
blocks-engine#8103). It records, for every author style rule, which retained elements its
selectors matched in the capture browser after the source runtime ran. The field is
optional and additive: box-tree readers that predate it ignore it, so the box-tree
schema strings are unchanged.

```json
"rule_matches": {
  "schema": "blocks-engine/rule-matches/v1",
  "sheets": [{ "owner": "n4", "inline": 0 }, { "owner": "n7", "href": "assets/site.css" }],
  "rules": [
    { "sheet": 0, "path": [3, 0], "selector": ".card:hover, .card::before",
      "conditions": ["@media (max-width: 600px)"],
      "selectors": [
        { "text": ".card:hover", "matched_as": ".card", "state": ["hover"] },
        { "text": ".card::before", "matched_as": ".card", "pseudo_element": "before" }
      ] }
  ],
  "viewports": { "desktop": [[["n15", "n18"], ["n15", "n18"]]], "mobile": [null] }
}
```

- **Sheets** are the document's author sheets whose `<style>`/`<link>` owner the box
  tree retained: `owner` (route-local node ID), and `href` (absolute in capture
  sidecars, website-local in exported ones) or `inline` (index among retained inline
  sheets). An `@import`ed sheet is its own entry with `parent` and `import_path`.
  Capture-owned, removed, constructed and shadow-root sheets are not listed. A sheet
  whose rules cannot be read is listed with `unreadable` (`cross-origin`); one past the
  50,000-rule budget counts the rest in `omitted_rules`.
- **Rules** are keyed by `sheet`, `path` (rule index path through `@media`, `@supports`,
  `@container`, `@layer`, `@scope` and nesting) and `selector`. `conditions` lists the
  enclosing preludes, outermost first. Non-style rules (keyframes, font faces) are not
  listed. `selectors` splits the selector list; each one has its matched selector:
  - dynamic pseudo-classes on the subject (`:hover`, `:focus`, `:focus-visible`,
    `:focus-within`, `:active`, `:checked`) are stripped and named in `state`; state on
    an ancestor (`.card:hover .title`) is kept;
  - a pseudo-element (`::before`, `::after`, `::marker`, `::placeholder`, …) is stripped
    and named in `pseudo_element`, so matches name the originating element;
  - a nested rule resolves its parent with `:is()` semantics;
  - `matched_as` is present only when the matched selector differs from `text`.
  A selector the browser cannot match carries `unmatched_reason` (`invalid-selector`,
  `scoped-rule` inside `@scope`, `time-budget` after 15 s of matching, or `rule-budget`)
  and an empty match list; it is never dropped.
- **Viewports** declare the same names as the tree's `viewports`. `viewports[name][i]`
  is rule `i`'s matches there, one node ID list per selector, in document order, or
  `null` when the rule was not in the document observed at that viewport. Matches come
  from the live document at each width, the same DOM the geometry was read from.
- Export projects the table with its tree: IDs the exported sidecar does not keep are
  dropped, the phone capture's `mobile` matches are renamed to their desktop
  counterparts, and grafted phone fragments take the phone capture's matches. When one
  document replaces several width layouts, a match is dropped if the published element
  no longer makes it because a class the selector names was renamed. A
  sidecar over the per-file limit with the table is written without it, so the table
  never costs the geometry its evidence.
