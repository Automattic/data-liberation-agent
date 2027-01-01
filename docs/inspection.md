# Source inspection

`data-liberation inspect <url>` returns schema `2.0`: bounded HTTP facts and rendered desktop observations. `--http-only` skips Chromium and returns unknown complexity. The public `inspectSource(url, { rendered: false })` option and MCP `inspect.rendered` use the same contract. If the initial HTTP fetch confirms a redirect to a sign-in gate, inspection stops before discovery or rendering. The API rejects with `source_login_required`.

A URL whose extension cannot be an HTML document — an image, a stylesheet, an
archive, a font — is never a route and never sampled. Fetching one spends a
sample to learn nothing and returns a body that cannot render, which would
otherwise leave the complexity band uncertain for a source that measured
cleanly. Media does not consume `discoveryLimit`: it is counted on its own bound
in `coverage.media` (`discovered` distinct URLs from the sitemap and entry
navigation, up to `limit`, with `truncated` set once that bound is reached), so a
media-heavy sitemap cannot crowd the menu out of the route inventory. The
rendered navigation inventory filters media before its 100-link cap; each
rendered sample reports the media links it left out as `mediaLinks`, and
`coverage.media.renderedLinks` sums them per sample, so the same file linked from
several sampled pages counts once per page. `routes.types` stays the shared
page classification and never contains media. The test is the extension alone,
so a path whose last segment ends in a listed token without a trailing slash —
`/tag/node.js` — is read as media.

Default limits are 50 inventoried routes, 5 samples, 10 seconds per request/rendered sample, and 30 seconds overall. Each rendered sample permits at most 100 GET requests, 2 MiB per response, and a 10 MiB accepted resource budget. Responses and redirects use the HTTP inspection guard. Service workers and non-GET requests are blocked; controls and transactions are never activated. Blocked or unavailable resources are reported as unknown evidence. A 300ms settle observes an initial state, not all possible future application states.

`source.hosts` records the deployment hosts recognized on the entry response, with the evidence that identified each one. A host is where a site is deployed, not what built it, so host recognition is independent of platform detection and never competes with it: a site can be built on one platform and served by another, and either may be unknown.

A host injects instrumentation into pages it serves — badges, HUDs, beacons — which is evidence about the deployment and not about the source. A recognized host declares the specific elements it injects; those elements and their subtrees are subtracted from element counts, capability findings and navigation, and reported in `rendered.samples[].excluded` with the host, selector, evidence and the number of elements removed. Recognition is narrow by construction: matching a host says nothing about the rest of the page, an unrecognized host excludes nothing, and a registered rule stays inert unless that host actually served the response. A surface rendered inside an open shadow root can add `shadowSelector`: the element `selector` matched counts only when that selector matches inside its shadow root. Netlify's "Powered by Netlify" badge frame, Bolt's "Made in Bolt" badge (a bare `body > div` identified by the dismiss button in its shadow root) and Manus's `<manus-content-root>` (which holds its "Made with Manus" badge) ship as built-ins; consumers register their own hosts through `registerHost`.

`rendered.samples` records element and text counts, forms, links, images, media/canvas, frames, disclosures, navigation and capability evidence. Runtime-created navigation can contribute additional samples within the route/sample bounds. Source adapters contribute `inspection: CapabilityRule[]` selectors through the platform registry. Wix contributes booking, store, events/ticketing and member surfaces; Shopify contributes purchasing surfaces. Generic observations cover forms, embeds, authentication and checkout affordances on any platform. Capability detection is evidence of a surface, not proof of its working backend.

`rendered.samples[].scriptDestinations` lists the external `origins` named in the page's script code: string literals that start with an absolute HTTP(S) URL, in executable inline scripts (as served and as rendered) and in script responses the sample already fetched, including those of embedded frames. It makes no extra requests and evaluates nothing. Only origins are reported, deduplicated and sorted; userinfo, paths, queries and script text never are, because script URLs can carry credentials. Same-origin URLs and XML namespace identifiers are left out, as are inline scripts inside a surface attributed to the deployment host. External scripts are not attributed, so a host's own script file can contribute origins.

An origin here means "named in script code", **not** "receives form data": it can be a library's documentation link or a quoted URL in a comment. A host that is interpolated or otherwise incomplete in the literal is skipped rather than guessed. Obfuscated, runtime-assembled and server-side destinations are not visible, so an empty list does not prove that a page sends data nowhere else. Each sample scans up to 5 MiB of script text and keeps up to 100 origins; `truncated` is set when either limit is hit. These limits do not affect `limited`, `unknowns` or `complexity`, and the field carries no verdict.

## Capability vocabulary

`capabilityVocabulary` publishes the schema id and the capability names this version recognizes: `booking`, `commerce`, `dialogs`, `embeds`, `events`, `forms`, `media`, `membership`, `navigation`. They are exported as `SOURCE_CAPABILITIES` and `SOURCE_CAPABILITY_VOCABULARY` alongside the `SourceCapability` type. Treat them as a contract: members may be added under a new vocabulary version, and removing or repurposing one is a breaking change, because a consumer's acceptance policy can be keyed on a name. Source adapters extend the vocabulary's use through `CapabilityRule` selectors; they do not invent new names.

Each finding carries the route it was observed on, the selector that matched, and up to five bounded locators for the matched elements, so a consumer can act on an occurrence rather than only on a site-wide band.

## Whether a source will land cleanly in a destination

`complexity` describes a source. Whether that source lands cleanly somewhere is a property of `artifact × destination runtime`: the same artifact imports perfectly into a destination that has a form provider installed and imperfectly into one that does not. No amount of source measurement can see that, so this repo does not answer it and tuning these thresholds never will.

The two halves are deliberately separate. This side reports what a site contains. A destination reports what it can materialize, keyed on this vocabulary and on the portable website artifact contract. The join is the **caller's** responsibility:

> A source is predicted to land cleanly when every observed capability has declared native or present-provider coverage in the destination, **and** `confidence` is `bounded-sample`, **and** every `rendered.samples[].unknowns` is empty, **and** the destination's own pre-write budget is satisfiable.

The middle two conditions are not optional. `confidence: incomplete` or a non-empty per-sample `unknowns` means the sample did not establish what the source contains, so no downstream claim about it is admissible — a `simple` band on an incomplete sample is a measurement that stopped early, not a promise. (`bounded-sample` already implies empty per-sample `unknowns`; the condition is spelled out so a policy reading samples directly applies the same test.) The top-level `unknowns` list is a different field and is never empty; see below.

Neither side should learn about the other. A producer that encodes one destination's capabilities stops being a general producer; a destination that encodes one producer's platform knowledge stops accepting artifacts from any other. Accumulating outcomes across many sites — the work of turning an explainable band into a calibrated probability — belongs to the orchestration layer that runs both, and to neither codebase.

## Complexity contract

`complexity` is a transparent heuristic about the sampled source, not a destination compatibility prediction:

- **complex:** booking, commerce, events or membership evidence, or more than 2,000 DOM elements on a sampled route.
- **moderate:** other non-navigation capability evidence, more than 500 elements, more than 150 images on a sampled route, more than 50 discovered routes, or discovery that stopped at its route limit (50 by default).
- **simple:** none of those observed factors.
- **unknown:** missing rendered samples, truncated discovery/sampling, or limited/blocked resources. `observedBand` retains the measured lower-bound classification and `factors` explains it.

`confidence: bounded-sample` means the declared sample completed. Responsive behavior, unsampled routes, delayed states and backend functionality remain explicitly unknown. Consumers apply their own acceptance policy. These thresholds are initial explainable heuristics, not calibrated success probabilities, and the image and page counts are provisional pending move-history data.

Sampling fewer routes than discovery found is the bound working as declared, so it withholds the band without lowering confidence: a result can report `band: unknown` alongside `confidence: bounded-sample`. The two answer different questions — whether a site-wide classification is offered, and whether the sample that was declared completed. A consumer that needs to know how much of the source was covered reads `coverage.discovery` and `coverage.sampling`. Read both: `sampling.complete` is false whenever sampling was truncated or a sample failed, but discovery truncation is reported only by `coverage.discovery.truncated`, so a tightened `discoveryLimit` can cap the inventory while sampling still reports complete. A declared sample that did not complete, a sample whose resources were limited, and a sample reporting its own unknowns all still report `incomplete`.

Note that the top-level `unknowns` list is never empty: it always states that rendering covered one viewport, that interactive behavior was not activated, and that discovery was bounded. Those are standing properties of this inspection, not findings about a particular source, so an acceptance policy that requires the top-level `unknowns` to be empty can never pass. Key on `confidence`, on per-sample `unknowns`, on `coverage`, and on the capability findings instead.

## Verification — issue #210

Tracking: https://github.com/Automattic/data-liberation-agent/issues/210

```sh
npm ci
npx vitest run src/lib/inspect.test.ts src/lib/inspect-rendered.test.ts src/mcp-server.inspect.test.ts
npx tsc --noEmit
npm test
npm run build
npm run test:package
node dist/cli.js inspect https://example.com --sample-limit 1 --overall-timeout 15000
```

Verified September 15, 2026: 11 focused tests; 95 test files / 994 full-suite tests; typecheck, build and installed-package verification passed. The public source returned one rendered sample, 12 elements, 129 text characters, one link, no app findings, and `simple` / `bounded-sample`. Sitemap returned 404 and was reported. The controlled browser tests verify JS-created booking content, runtime navigation, blocked POSTs, and timed-out browser samples; CLI and MCP tests exercise the actual transports.

AI assistance: OpenAI gpt-6-astra via OpenCode implemented and verified this change directly under Chris Huber's direction after Homeboy failed before provider execution.
