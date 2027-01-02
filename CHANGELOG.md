# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Releases are cut with [Homeboy](https://github.com/Automattic/homeboy),
configured in `homeboy.json`: it is the single source of truth for which
files carry a `version` field (`package.json`, `.claude-plugin/plugin.json`,
`.codex-plugin/plugin.json`, `gemini-extension.json`), bumps all of them
atomically from one release operation, generates this file's entries from
merged PRs, and its `post:release` hook regenerates the committed `dist/`
MCP bundles so a release can never ship manifests and bundles that disagree.

Homeboy does not backfill history: the `0.2.1` and `0.2.2` entries below
predate Homeboy adoption and were written by hand from their tag messages.
Everything from the next release onward is Homeboy-generated.

## [0.68.18] - 2027-01-02

### Fixed
- keep an opened menu as high as the window

## [0.68.17] - 2027-01-02

### Fixed
- reuse matching captured chrome on supplied pages

## [0.68.16] - 2027-01-02

### Fixed
- a share button leads to its page on every device when one device's probe did not run

## [0.68.15] - 2027-01-02

### Changed
- Allow the quiet window test its clock reading

## [0.68.14] - 2027-01-02

### Fixed
- store footer text once when a phone holds it in another container

## [0.68.13] - 2027-01-02

### Fixed
- export supplied files when the browser runs out of time

## [0.68.12] - 2027-01-02

### Fixed
- keep the words of a heading when a phone puts them in a container

## [0.68.11] - 2027-01-02

### Fixed
- wait for loading comments and show background videos that had not started

## [0.68.10] - 2027-01-02

### Fixed
- retain shared-region evidence from ordinary buttons

## [0.68.9] - 2027-01-02

### Fixed
- store a button once when a device class around it sizes it

## [0.68.8] - 2027-01-02

### Fixed
- a derived page with the same content keeps its own title and address

## [0.68.7] - 2027-01-02

### Fixed
- keep a recorded phone menu in the dialog report

## [0.68.6] - 2027-01-02

### Fixed
- use a monotonic clock for selectable controls

## [0.68.5] - 2027-01-02

### Fixed
- store content once when a phone holds it in other containers or another order

## [0.68.4] - 2027-01-02

### Fixed
- preserve responsive initial filter state in portable captures

## [0.68.3] - 2027-01-02

### Fixed
- wait for font sources and faces to settle

## [0.68.2] - 2027-01-02

### Fixed
- keep responsive images wide enough for their rendered boxes

## [0.68.1] - 2027-01-02

### Fixed
- keep the reference views of an interrupted capture

## [0.68.0] - 2027-01-02

### Added
- deduplicate trusted static-file routes

## [0.67.77] - 2027-01-02

### Fixed
- store a blog list once when a phone uses <article> for its cards

## [0.67.76] - 2027-01-02

### Fixed
- publish ready routes within an export budget

## [0.67.75] - 2027-01-02

### Fixed
- preserve the image streaming window through decode

## [0.67.74] - 2027-01-02

### Fixed
- scope rules that start with html body

## [0.67.73] - 2027-01-01

### Changed
- replace repeated page searches with keyed lookups

## [0.67.72] - 2027-01-01

### Fixed
- keep page requests on the trusted origin and the public internet

## [0.67.71] - 2027-01-01

### Changed
- speed up device-copy cascade matching

## [0.67.70] - 2027-01-01

### Fixed
- store a picture once when a tablet's file differs only in compression

## [0.67.69] - 2027-01-01

### Fixed
- keep a component where each device shows it

## [0.67.68] - 2027-01-01

### Fixed
- report an embed the source shows and the copy does not

## [0.67.67] - 2027-01-01

### Fixed
- keep a map on every device

## [0.67.66] - 2027-01-01

### Fixed
- show each device's frame only where it belongs

## [0.67.65] - 2027-01-01

### Fixed
- store one image with a file per device again

## [0.67.64] - 2027-01-01

### Fixed
- stop at once when the address needs a login

## [0.67.63] - 2027-01-01

### Fixed
- keep build time for pages derived from a template

## [0.67.62] - 2027-01-01

### Fixed
- read a jump's landing only once the page has come to rest

## [0.67.61] - 2027-01-01

### Fixed
- log the client's JavaScript heap with memory admission

## [0.67.60] - 2027-01-01

### Fixed
- drop a box tree that does not fit its document

## [0.67.59] - 2027-01-01

### Fixed
- share a jump target with a device whose capture missed it

## [0.67.58] - 2027-01-01

### Fixed
- keep the client's heap bounded as routes are captured

## [0.67.57] - 2027-01-01

### Fixed
- keep an image per device until the importer reads per-device files right

## [0.67.56] - 2027-01-01

### Fixed
- store text once when a device puts it behind a button

## [0.67.55] - 2027-01-01

### Fixed
- share a component whose entrance devices only measure or start differently

## [0.67.54] - 2027-01-01

### Fixed
- store a picture once when each device loads its own file

## [0.67.53] - 2027-01-01

### Fixed
- recognize a shared disclosure spelled by another serializer

## [0.67.52] - 2026-12-31

### Fixed
- keep going when a picture's header is damaged

## [0.67.51] - 2026-12-31

### Fixed
- keep the time reserved for the build when media is slow

## [0.67.50] - 2026-12-31

### Fixed
- store content once when devices only lay it out differently (restored)

## [0.67.49] - 2026-12-31

### Fixed
- preserve disclosures in reconciled device documents

## [0.67.48] - 2026-12-31

### Fixed
- store content once when devices only lay it out differently

## [0.67.47] - 2026-12-31

### Fixed
- store a post once when one device labels its container

## [0.67.46] - 2026-12-31

### Fixed
- keep a play button's action when something else on the page sends a request

## [0.67.45] - 2026-12-31

### Fixed
- store content once when devices only lay it out differently

## [0.67.44] - 2026-12-31

### Fixed
- record when a scroll control hides itself again

## [0.67.43] - 2026-12-31

### Fixed
- mark the video a recorded play button names on every device

## [0.67.42] - 2026-12-31

### Fixed
- keep probes away from a player under its cover

## [0.67.41] - 2026-12-31

### Fixed
- photograph a view only once its page, frames and fonts are there

## [0.67.40] - 2026-12-31

### Fixed
- let embedded documents finish streaming
- keep video players of a page that hydrates late

## [0.67.39] - 2026-12-31

### Fixed
- restore missing shared mobile disclosures

## [0.67.38] - 2026-12-31

### Fixed
- preserve confirmed platform route omissions

## [0.67.37] - 2026-12-31

### Fixed
- show store products a gallery hid when it hydrated late

## [0.67.36] - 2026-12-31

### Fixed
- style a popup on a device that never opened it
- let the content of an inlined frame follow the page width
- write learned sizes with the source's precision, so a line keeps its last word

## [0.67.35] - 2026-12-31

### Fixed
- keep a font over 10 MiB when the page renders with it

## [0.67.34] - 2026-12-31

### Changed
- Revert "fix(responsive): store content once when devices only lay it out differently (#3300)"

## [0.67.33] - 2026-12-31

### Fixed
- store content once when devices only lay it out differently

## [0.67.32] - 2026-12-31

### Fixed
- check the address each connection uses

## [0.67.31] - 2026-12-30

### Fixed
- match a label and its asterisk that the copy renders as one run

## [0.67.30] - 2026-12-30

### Fixed
- wait for phone pages to hydrate, and load a page again that did not

## [0.67.29] - 2026-12-30

### Fixed
- judge each popup of a derived page on its own

## [0.67.28] - 2026-12-30

### Fixed
- omit native chat from captures

## [0.67.27] - 2026-12-30

### Fixed
- give inlined frames ids that are unique and the same on every load

## [0.67.26] - 2026-12-30

### Fixed
- do not freeze a view that lost a picture this capture loaded

## [0.67.25] - 2026-12-30

### Fixed
- retry missed openings of nearby panels

## [0.67.24] - 2026-12-30

### Fixed
- omit generated member profiles from capture

## [0.67.23] - 2026-12-30

### Fixed
- give a derived page the popups its own page holds
- wait out a source's 429 while there is time left
- point a derived page's controls at its own elements

## [0.67.22] - 2026-12-30

### Fixed
- record a menu's side from the middle of the window

## [0.67.21] - 2026-12-30

### Fixed
- keep a page's box tree when a content frame is inlined

## [0.67.20] - 2026-12-30

### Fixed
- read a video's start before the page's own handler
- keep text moving past a width that only looked like a maximum
- ask once more when the connection dies under a source document
- match a picture the export saved under another upload's name
- ask for a background's whole photo without trusting its declared size
- keep the whole photo behind a background aligned to an edge
- end a large media download when it stalls, not when it is slow
- place boxes where the source had them at measured widths
- let a background video start before it is held
- freeze declared content frames as their live content
- recognise a menu button in any language

## [0.67.19] - 2026-12-30

### Fixed
- centre a card list's columns as the source does
- compare a repeated menu without the capture's own numbering

## [0.67.18] - 2026-12-30

### Fixed
- show a held video's first frame when its file cannot seek
- keep a form dropdown on phones that draw it as a native select

## [0.67.17] - 2026-12-30

### Fixed
- open gallery photos instead of capturing a page for each
- freeze a timed prompt inside a fixed surface closed
- measure a fixed image from the viewport edge it keeps

## [0.67.16] - 2026-12-30

### Fixed
- pair product shots by their subject, not their padding or file name
- mark open post comment composers for import

## [0.67.15] - 2026-12-30

### Fixed
- omit source-account like controls from captures
- send Fetch Metadata with Node-side document requests

## [0.67.14] - 2026-12-30

### Fixed
- ship a homepage republished at a second address once

## [0.67.13] - 2026-12-30

### Fixed
- give derived pages their own files in script-owned attributes

## [0.67.12] - 2026-12-30

### Fixed
- do not count a carousel's own link controls as same-page anchors

## [0.67.11] - 2026-12-30

### Fixed
- keep the result of large captures and the reason for crashes

## [0.67.10] - 2026-12-30

### Changed
- download catalog pictures from the CDN that lists them

### Fixed
- find the phone switch among many breakpoints and past an open popup

## [0.67.9] - 2026-12-30

### Fixed
- measure one size for a file listed at several densities
- stop fetching catalog pictures the export can't keep

## [0.67.8] - 2026-12-30

### Fixed
- remove builder badges nested in the app tree

## [0.67.7] - 2026-12-30

### Changed
- stop repeating the whole export to fit the budget

### Fixed
- record the insets of a width-capped consent banner

## [0.67.6] - 2026-12-30

### Fixed
- mark shared footer buttons that do nothing as inert
- read an image file again before calling the image missing

## [0.67.5] - 2026-12-30

### Changed
- check opaque pictures without reading back their pixels

## [0.67.4] - 2026-12-30

### Changed
- Keep two reference font tests stable and readable on a busy machine

## [0.67.3] - 2026-12-30

### Fixed
- count text drawn with CSS content

## [0.67.2] - 2026-12-30

### Fixed
- keep every form dropdown among the probed popups
- keep a free site's capture inside its own path

## [0.67.1] - 2026-12-30

### Fixed
- keep a list's cards in the source language beside a growing list

## [0.67.0] - 2026-12-30

### Added
- preserve scripted media playback actions

### Fixed
- leave out reply links that only move the hosted comment form
- size phone page backgrounds to the viewport they follow
- remove the mobile app invitation from every captured view

## [0.66.8] - 2026-12-30

### Fixed
- record consent banner insets, fixed button height, close and settings

## [0.66.7] - 2026-12-30

### Fixed
- keep menu routes whose router changes the URL late

## [0.66.6] - 2026-12-30

### Changed
- Ship a form once when its component library changes between device captures
- look for Google Map owners from the maps on the page

### Fixed
- give a scripted dropdown the choices of its phone select
- open repeated menus the probe had no time to press
- record a button that shows and focuses a field already in the page
- keep a phone-only list item where the phone shows it
- bring back a header its script left hidden in body
- export order and feedback forms instead of an empty iframe
- step oversized Playable videos down to an exportable quality
- learn layers the page corrects while it loads

## [0.66.5] - 2026-12-30

### Fixed
- open menus whose buttons repeat an id

## [0.66.4] - 2026-12-30

### Fixed
- mark buttons inert after two quiet presses

## [0.66.3] - 2026-12-30

### Fixed
- preserve copy and print button actions

## [0.66.2] - 2026-12-30

### Changed
- skip the scroll sweep when nothing hidden could be a floating control

## [0.66.1] - 2026-12-30

### Fixed
- record a collapse button that names no panel

## [0.66.0] - 2026-12-30

### Added
- record what a wait for captured text was missing

## [0.65.0] - 2026-12-30

### Added
- report why the homepage was not captured as a stable cause

### Fixed
- replay plain buttons that reveal nearby panels

## [0.64.1] - 2026-12-29

### Changed
- stop waiting on Microsoft Clarity, and wait for late site code and feeds

### Fixed
- retry a linked page that stalled during discovery

## [0.64.0] - 2026-12-29

### Added
- preserve site-authored iframe documents as assets

### Fixed
- count the entrance animations a page has played

## [0.63.1] - 2026-12-29

### Fixed
- replay clipped disclosures with repeated panel IDs

## [0.63.0] - 2026-12-29

### Added
- record what a request that held a wait was doing

### Fixed
- preserve scripted links that open new windows
- stop retrying image renditions denied by the source

## [0.62.30] - 2026-12-29

### Changed
- stop holding quiet for a video that already shows a frame

## [0.62.29] - 2026-12-29

### Changed
- Revert "fix(capture): keep the run's average route memory in the admission estimate (#3160)"

## [0.62.28] - 2026-12-29

### Fixed
- Upgrade Playwright to 1.66 so a reused TLS socket cannot end a capture

## [0.62.27] - 2026-12-29

### Changed
- Capture slideshows controlled only by pager dots

## [0.62.26] - 2026-12-29

### Fixed
- bind dialog buttons inside disclosures

## [0.62.25] - 2026-12-29

### Fixed
- load a page again when a script it needs was lost

## [0.62.24] - 2026-12-29

### Fixed
- record elements a choice group hides, shows or relabels
- open every share menu of a listing page
- record the label a menu button shows while its panel is open

## [0.62.23] - 2026-12-29

### Fixed
- give a page's popups the rest of the probe window
- do not sweep again for a lazy image that is still downloading

## [0.62.22] - 2026-12-29

### Fixed
- match a sized image to the original the copy saved

## [0.62.21] - 2026-12-29

### Fixed
- accept a source fault capture met on another device of the same route
- draw an image that is dead on the source as broken, not as blank space
- expect a CSS background only where its file loads
- install the same browser with every copy of one client version

## [0.62.20] - 2026-12-29

### Fixed
- keep box-tree evidence for a dialog several buttons open

## [0.62.19] - 2026-12-29

### Fixed
- retry a page whose renderer was killed instead of waiting out the route deadline

## [0.62.18] - 2026-12-29

### Fixed
- keep the custom properties a moved panel inherits

## [0.62.17] - 2026-12-29

### Fixed
- wait for an embedded widget whose spinner is a row of pulsing dots

## [0.62.16] - 2026-12-29

### Fixed
- report form dropdowns recorded without their options
- keep an opened menu's own rule out of the page saved at rest

## [0.62.15] - 2026-12-29

### Fixed
- measure a rotated or scaled frame where it is painted

## [0.62.14] - 2026-12-29

### Fixed
- load a view again when the source answered with its error page
- record a disclosure trigger while its panel is open
- keep one document when a reordered list also swaps an item
- ignore cleaned-up elements when deriving members

## [0.62.13] - 2026-12-29

### Fixed
- store responses whose URL segment is longer than a filename

## [0.62.12] - 2026-12-28

### Fixed
- group late links by work spent, not by number of batches

## [0.62.11] - 2026-12-28

### Changed
- read runs of HTML text at once instead of one character at a time

## [0.62.10] - 2026-12-28

### Fixed
- follow script-placed layers between captured widths
- record the size of a reused popup after its current-page marking moves

## [0.62.9] - 2026-12-28

### Fixed
- keep a dismissed consent platform's host hidden

## [0.62.8] - 2026-12-28

### Fixed
- store an image and the renditions served below its URL

## [0.62.7] - 2026-12-28

### Fixed
- prefer the organization's spelling over an address label
- do not click a menu button again when a busy page answers late

## [0.62.6] - 2026-12-28

### Fixed
- keep every image file the source drew at a compared width
- say when an expired certificate also belongs to another host

## [0.62.5] - 2026-12-28

### Fixed
- state script-created scroll timelines as CSS so each device keeps its own

## [0.62.4] - 2026-12-28

### Fixed
- match downloaded media named by an escaped CSS url()

## [0.62.3] - 2026-12-28

### Fixed
- record the panel that opened when its id is repeated

## [0.62.2] - 2026-12-28

### Changed
- Share phone-only contact links so their component ships once

## [0.62.1] - 2026-12-28

### Fixed
- close an in-flow menu the route probe opened so its button is still captured

## [0.62.0] - 2026-12-28

### Added
- capture stepped flows step by step

## [0.61.20] - 2026-12-28

### Fixed
- keep an interrupted entrance's marks on the live page
- show the slide a lazy autoplaying slider was on
- download images that appear only inside dialogs
- name a gated page whose site title only starts with its name
- stop recording gallery slides moved during a scroll as entrances
- freeze access-gated routes with their captured placeholder
- replay captured picture crops at observed viewport widths

## [0.61.19] - 2026-12-28

### Fixed
- keep a font's original bytes when its response is declared as text

## [0.61.18] - 2026-12-28

### Changed
- Keep the still a scrolled page swaps for a player consistent between capture and reference

## [0.61.17] - 2026-12-28

### Fixed
- preserve root classes added only on tablet loads

## [0.61.16] - 2026-12-28

### Fixed
- keep a Google Map's grey style and a Squarespace map's pin

## [0.61.15] - 2026-12-28

### Changed
- Leave no entrance marks on content whose menu was closed
- Read consent banners whose text wrapper is display: contents

## [0.61.14] - 2026-12-28

### Fixed
- keep the width sweep from overriding a restated photo crop

## [0.61.13] - 2026-12-28

### Changed
- Record the document base of a derived route

### Fixed
- load a failed page again before reporting a difference

## [0.61.12] - 2026-12-28

### Fixed
- keep a quirks-mode source in quirks mode in the export

## [0.61.11] - 2026-12-28

### Fixed
- do not take a section in the pinned header for an anchor landing

## [0.61.10] - 2026-12-28

### Changed
- Never record a provider login dialog identified after it opened

## [0.61.9] - 2026-12-28

### Changed
- Manus host: keep the "Made with Manus" badge out of the frozen reference

### Fixed
- give a shared element the geometry each device learned for it
- record controls that scroll a row to one of its children
- record cards a press turns over, and replay them in the export
- retry pages that evaluate timeouts damaged
- move a current-page marking set on the menu item, not only on its link
- repaint from the final layout before a screenshot

## [0.61.8] - 2026-12-28

### Fixed
- preserve relocated fragments when reconciling device documents

## [0.61.7] - 2026-12-28

### Fixed
- load a page again when a platform widget did not finish

## [0.61.6] - 2026-12-27

### Fixed
- load a cell again when nothing plays its entrances

## [0.61.5] - 2026-12-27

### Fixed
- stop waiting on a page that blocks its own main thread

## [0.61.4] - 2026-12-27

### Fixed
- ignore the order of independent inline declarations across devices
- take the baseline as a first visit after the consent reload

## [0.61.3] - 2026-12-27

### Fixed
- load a page again when nothing plays its entrances

## [0.61.2] - 2026-12-27

### Fixed
- click a dropdown that moves while it is pressed

## [0.61.1] - 2026-12-27

### Fixed
- record a popup drawn by a fixed descendant
- load a page again when it stalled while settling

## [0.61.0] - 2026-12-27

### Added
- report a missing or moved menu button

## [0.60.21] - 2026-12-27

### Fixed
- release focus a script set inside an embedded page
- settle the scroll offset a floating control appears at
- give every device the same background video rendition

## [0.60.20] - 2026-12-27

### Fixed
- pair a repeated photo by its role before by its bytes

## [0.60.19] - 2026-12-27

### Fixed
- let the runtime size an image it has not reached yet
- keep the styles of a stylesheet a popup loads from another origin
- keep a captured popup's phone layout in the panel devices share

## [0.60.18] - 2026-12-27

### Fixed
- keep one page when a device moves an item into its own container

## [0.60.17] - 2026-12-27

### Fixed
- mount the comments widget before a post is captured
- clear script focus again before the reference is frozen
- state each learned width condition once per page

## [0.60.16] - 2026-12-27

### Fixed
- keep a slide's photo covering a slide that holds its height

## [0.60.15] - 2026-12-27

### Fixed
- keep every panel of tabs that are links
- ship fonts only a popup uses
- keep popup styles the browser cannot read back
- release focus a script set before measuring

## [0.60.14] - 2026-12-27

### Fixed
- keep each device’s popup styles to that device
- settle and score pages with nested scripted motion
- drop only a malformed custom property, not its stylesheet's projection

## [0.60.13] - 2026-12-27

### Fixed
- open the shared popup from triggers the probe never reached

## [0.60.12] - 2026-12-27

### Fixed
- ship an element once when only one capture recorded its entrance
- recapture profiles missing observed CSS entrances

## [0.60.11] - 2026-12-27

### Fixed
- keep every answer of an accordion that mounts its panels on click

## [0.60.10] - 2026-12-27

### Fixed
- load the page again when an embed is still loading

## [0.60.9] - 2026-12-27

### Fixed
- serialize resource manifest entries in URL order

## [0.60.8] - 2026-12-27

### Fixed
- record popups whole or report the loss

## [0.60.7] - 2026-12-27

### Fixed
- accept linked image icons redrawn as Social Icons

## [0.60.6] - 2026-12-27

### Fixed
- put sliders back after showing placeholder images

## [0.60.5] - 2026-12-26

### Fixed
- let late routes join a captured singleton's template group

## [0.60.4] - 2026-12-26

### Fixed
- reconcile device documents that differ only in measured or per-component detail

## [0.60.3] - 2026-12-25

### Fixed
- leave a control's fade to its class when it hides before the check

## [0.60.2] - 2026-12-25

### Fixed
- return to the top once more when a page scrolls itself after the sweep

## [0.60.1] - 2026-12-25

### Fixed
- load a reference view again when a stalled script left it incomplete

## [0.60.0] - 2026-12-25

### Added
- record where script placed a dropdown against its trigger

### Fixed
- keep the element a device renders in place of a default one
- rest a replayed sideways menu where the source page was observed
- keep each device's own grid spacer when documents are merged
- reserve one rendition per referenced crop before budget upgrades
- do not read a declared product's purchase panel as a second product

## [0.59.4] - 2026-12-25

### Fixed
- dismiss a consent banner that mounts after the reference is measured

## [0.59.3] - 2026-12-25

### Fixed
- keep a device's classes on elements paired by position

## [0.59.2] - 2026-12-25

### Fixed
- match captured image URLs across percent-encoding spellings

## [0.59.1] - 2026-12-25

### Fixed
- leave out scroll writes the stylesheet overrides

## [0.59.0] - 2026-12-25

### Added
- keep the text of app frames that only show text

## [0.58.30] - 2026-12-25

### Fixed
- size image text from its own width at every width
- hold ended entrance animations through the full-page frame
- state a slide photo's position in left and top alone

## [0.58.29] - 2026-12-25

### Fixed
- wait for an embedded widget that says it is still loading
- keep inline transition delays on replayed entrances
- load a photo Wix has not given a source yet

## [0.58.28] - 2026-12-25

### Fixed
- leave out the label of a select that is not painted

## [0.58.27] - 2026-12-25

### Fixed
- keep the box tree when an element that never renders has no computed style

## [0.58.26] - 2026-12-25

### Fixed
- record a self-hiding floating control as shown, not fading out
- keep the desktop screen size in full-page screenshots
- keep a banner photo's focal point at every width

## [0.58.25] - 2026-12-25

### Fixed
- wait for a self-hiding control by time, not by number of looks

## [0.58.24] - 2026-12-25

### Fixed
- save a back-to-top button hidden when the source replaces or times it

## [0.58.23] - 2026-12-25

### Fixed
- keep a menu in the shared slot where the page mounted it

## [0.58.22] - 2026-12-24

### Fixed
- wait out a page's own reaction to the restored scroll position

## [0.58.21] - 2026-12-24

### Fixed
- settle late page changes before a source reference is recorded

## [0.58.20] - 2026-12-24

### Fixed
- keep a phone's floating control when it fades slowly or its document is merged

## [0.58.19] - 2026-12-24

### Fixed
- repaint a held video whose old frame stays on screen
- give a slowly rendering copy time to start its entrances

## [0.58.18] - 2026-12-24

### Fixed
- load a lazy image that appears after the page was scrolled through
- record floating controls revealed by scroll, and a phone document's own scroll states
- reveal stored images whose blur fade had not finished
- do not capture an HTML fragment as a page
- do not record a scroll-position control as a viewport entrance

## [0.58.17] - 2026-12-24

### Fixed
- do not request an image the source answers with 404 or 410

## [0.58.16] - 2026-12-24

### Fixed
- rest off-screen slide controls with their own tabindex

## [0.58.15] - 2026-12-24

### Changed
- Name the direction of a Wix menu's scroll controls

## [0.58.14] - 2026-12-24

### Fixed
- keep full-page rasters within what Chromium paints
- keep script-cropped cover images centred at every width
- export box-tree evidence for device-selected documents

## [0.58.13] - 2026-12-24

### Fixed
- wait for a server-rendered page to hydrate before capturing it
- wait and retry when a host refuses a raster at the lowest density
- keep the source URL of an image whose download failed
- export the real picture of a script-loaded SVG <image>

## [0.58.12] - 2026-12-24

### Fixed
- treat links that differ only in query parameter order as one route
- freeze the reference with reclosed surfaces faded and like counts hidden

## [0.58.11] - 2026-12-24

### Fixed
- size a chained crop and fill rendition by the image it delivers

## [0.58.10] - 2026-12-24

### Fixed
- do not take a re-rendered section's first image as a video poster
- hold an autoplay video still loading at its first frame
- stop holding the network wait for requests of a closed web worker
- keep a background photo container-sized when the runtime rewrites pixels late
- give derived routes their own hreflang links

## [0.58.9] - 2026-12-24

### Fixed
- leave post counters out of the frozen reference
- distrust a menu failure when the same control opened on another page

## [0.58.8] - 2026-12-24

### Fixed
- carry inline geometry that source scripts write once at load
- give up density, not the page, when a raster is refused

## [0.58.7] - 2026-12-24

### Fixed
- let a slow route finish before its deadline
- show a device whose document was lost the default one
- abandon a stalled route when its deadline passes between checks
- capture phone pages too tall for a full-density raster
- frame the whole width of a phone page left zoomed in
- keep insertRule styles so script-positioned carousels rest in place
- recognise a picture by the part of its file that is painted
- follow a Wix event form's redirect when it starts late
- keep finished accordion captures and stop the per-item wait that exhausted the budget
- know an icon glyph by what it paints, not how it is written

## [0.58.6] - 2026-12-24

### Fixed
- photograph phone pages from the top and rest sliders on slow machines

## [0.58.5] - 2026-12-24

### Fixed
- rename runtime IDs that derived routes share

## [0.58.4] - 2026-12-24

### Fixed
- wait for delayed sticky headers after restoring the top scroll pose

## [0.58.3] - 2026-12-24

### Fixed
- keep scrolled carousels in place in full-page screenshots
- resolve captured route links in interaction-states.json to local addresses
- sample live clocks from the controlled time

## [0.58.2] - 2026-12-23

### Fixed
- refuse directories that are not a liberated copy
- observe a reference cell again when an image request stalled
- observe the saved document at widths where the live page rearranges itself

## [0.58.1] - 2026-12-23

### Fixed
- replay entrances once the page's stylesheets have applied
- keep the phone layout in full-page screenshots

## [0.58.0] - 2026-12-23

### Added
- name what holds a reference view's network wait

### Fixed
- scope a carousel's slide state classes to the widths that set them
- record entrance startup poses per reference cell

## [0.57.6] - 2026-12-23

### Fixed
- keep a larger queued image over a smaller captured rendition

## [0.57.5] - 2026-12-23

### Fixed
- record box-tree evidence for additional device documents
- count painted glyphs, not the separators between boxes

## [0.57.4] - 2026-12-23

### Fixed
- show a device-specific section once and keep its expand button working

## [0.57.3] - 2026-12-23

### Fixed
- rest a copy's self-playing slider on its first slide

## [0.57.2] - 2026-12-23

### Fixed
- count text the user can scroll into view

## [0.57.1] - 2026-12-23

### Changed
- reuse source observations of the same frozen capture
- Export a page once when a phone script wraps shared content

## [0.57.0] - 2026-12-23

### Added
- record box-tree evidence for opened dialog states
- measure derived pages offline for box-tree evidence

### Changed
- Keep phone form labels attached to the right fields

### Fixed
- name the host a mismatched certificate was issued for

## [0.56.2] - 2026-12-23

### Fixed
- keep a footer landmark's empty boxes on pages without a box tree
- keep matching fields and labels together
- keep src on images pinned for the full-page raster

## [0.56.1] - 2026-12-23

### Fixed
- keep phone-learned geometry on shared elements when inline styles match or the desktop model has gaps
- admit route documents ahead of paced subresources

## [0.56.0] - 2026-12-23

### Added
- map source routes to candidate URLs

### Fixed
- record shared phone menus on every route
- match shared chrome after a scroll reset times out

## [0.55.0] - 2026-12-23

### Added
- time the steps of each source reference view
- record videos the page plays by itself as evidence

### Fixed
- rest sliders that mark the current slide with a class
- sweep pages whose resize work outlasts the constant-geometry probe
- ship one document when only carousel clones differ
- accept a tab control in place of a source tab link

## [0.54.12] - 2026-12-23

### Fixed
- keep addresses a page prints when their files are saved
- keep box-tree evidence on pages with reconciled device islands

## [0.54.11] - 2026-12-23

### Fixed
- hold one player state in both device documents when a still becomes a video

## [0.54.10] - 2026-12-23

### Fixed
- keep a visual iframe's plain frameborder in portable HTML

## [0.54.9] - 2026-12-23

### Fixed
- wait for a long slideshow to return to the captured slide

## [0.54.8] - 2026-12-23

### Changed
- capture source unready: source_unready

### Fixed
- rest autoplaying sliders on their first slide

## [0.54.7] - 2026-12-23

### Fixed
- keep tab panel entrances when frames arrive late

## [0.54.6] - 2026-12-23

### Fixed
- observe cells a busy machine failed once more after the browser pass
- leave files listed in a sitemap out of the page inventory

## [0.54.5] - 2026-12-23

### Changed
- freeze reference views only at widths each device can show
- Read text around a hidden line break as one run

### Fixed
- sweep a body that scrolls instead of the document
- rest a paged slider on a whole slide at every width
- do not capture cancelled sort links or identical query variants as routes

## [0.54.4] - 2026-12-23

### Changed
- text_content counts innerText whitespace created by box boundaries (flex rows, inline siblings)
- capture reference drift: form_controls

## [0.54.3] - 2026-12-23

### Fixed
- record a linked route only the source forbids as absent, not failed
- request the URL spelling the source published, not the + identity key

## [0.54.2] - 2026-12-23

### Fixed
- back off a route's repeated connection resets

## [0.54.1] - 2026-12-23

### Changed
- Read a consent action drawn as a bare clickable element

### Fixed
- retry lost and stale width samples, and report what stays unproven

## [0.54.0] - 2026-12-23

### Added
- report pages whose main content is a source-hosted frame

### Changed
- Keep a size only the phone capture learned when documents merge

### Fixed
- keep the finished pose of script entrances that ran during the scroll sweep
- export entrances beyond the side of the page as shown

## [0.53.15] - 2026-12-23

### Fixed
- capture Canva Code codelet content instead of a live iframe

## [0.53.14] - 2026-12-23

### Fixed
- treat a dialog that hides the page as modal
- ship only the component around a device-only container twice

## [0.53.13] - 2026-12-23

### Changed
- Follow a script-sized width where it stops filling its container

## [0.53.12] - 2026-12-23

### Fixed
- never freeze fallback text for a font the source serves
- accept a full-page evidence raster only once a repeat capture agrees

## [0.53.11] - 2026-12-23

### Fixed
- release reference pins of files evicted for the export budget

## [0.53.10] - 2026-12-23

### Fixed
- preserve observed file input associations

## [0.53.9] - 2026-12-23

### Fixed
- read a finished rendering before calling it a middle layout

## [0.53.8] - 2026-12-22

### Fixed
- serve a CSS reference to an over-limit original from its largest rendition
- ship only the component a device moves to another parent twice

## [0.53.7] - 2026-12-22

### Fixed
- keep a script-fitted text size only at the widths where the script shrank the text

## [0.53.6] - 2026-12-22

### Changed
- Keep the correct product ID on Buy buttons when reusing page layouts

### Fixed
- capture menus opened by an icon-only element, on deeply nested pages too
- spend the frontier grouping budget on grouping, not on page renders
- retain member Product JSON-LD
- ignore fully transparent images
- replay a dialog opened from a controlled menu
- ship one document when every width range reconciles

## [0.53.5] - 2026-12-22

### Changed
- Keep canonical aliases found after browser capture

### Fixed
- keep phone stylesheets in source order when documents collapse

## [0.53.4] - 2026-12-22

### Changed
- Capture the pane revealed when two tabs swap visibility

### Fixed
- preserve collection rows as fragments
- keep cloned elements from carrying an original's learned geometry

## [0.53.3] - 2026-12-22

### Fixed
- export script-wrapped text as ordinary wrapping

## [0.53.2] - 2026-12-22

### Fixed
- hold CSS transitions off during the full-page raster
- keep the visible pose of an entrance the source cancelled before it started

## [0.53.1] - 2026-12-22

### Fixed
- derive from the documents the deferral already verified

## [0.53.0] - 2026-12-22

### Added
- report external origins named in page scripts

### Changed
- request each internal route once per comparison

### Fixed
- do not claim site navigation controls as list filters

## [0.52.10] - 2026-12-22

### Fixed
- resolve the paging-only /search listing to the blog index

## [0.52.9] - 2026-12-22

### Fixed
- export script-computed geometry that follows the viewport

## [0.52.8] - 2026-12-22

### Fixed
- capture an off-canvas menu whose opener was probed as a route control
- open captured modals from same-page links that name them

## [0.52.7] - 2026-12-22

### Fixed
- name a card by its title link, not the SKU line beside it

## [0.52.6] - 2026-12-22

### Fixed
- emit custom-property models only over the widths they reproduce

## [0.52.5] - 2026-12-22

### Changed
- attribute source document loads and reuse them for reference observation

## [0.52.4] - 2026-12-22

### Changed
- Template clusters: keep per-load script tokens out of the cluster key

## [0.52.3] - 2026-12-21

### Fixed
- capture only the site inside a device-preview harness
- block service workers in every source browser context

## [0.52.2] - 2026-12-21

### Fixed
- count inline SVG artwork in the widest-image measure

## [0.52.1] - 2026-12-21

### Changed
- Canva adapter: remove viewer footer chrome and report/privacy dialogs
- localize verified non-image media over the raster byte ceilings

### Fixed
- apply source cleanup policy to HTTP-acquired fallback documents
- drop the ?m=1 phone-rendition marker from the phone document's own links
- resolve relative media in interaction-state HTML against the route URL

## [0.52.0] - 2026-12-21

### Added
- add Tilda adapter: strip free-plan label, drop default favicon, repair stale-alias menu links

### Changed
- follow a script redirect from a content-less entry page

### Fixed
- remove "Powered by GoDaddy Airo" footer attribution

## [0.51.43] - 2026-12-21

### Fixed
- retry frozen source evidence once when a cold source document times out

## [0.51.42] - 2026-12-21

### Fixed
- skip routes proven not to be HTML documents

## [0.51.41] - 2026-12-21

### Fixed
- finish finite animations before admission

## [0.51.40] - 2026-12-21

### Fixed
- pair components whose ids are generated afresh per render
- never reissue a node ID within one document
- hold videos before reference admission settles

## [0.51.39] - 2026-12-21

### Changed
- Fix Dependabot alerts in cross-spawn, proxy-addr, vite

### Fixed
- ignore shared inline styles in the native cascade guard

## [0.51.38] - 2026-12-21

### Fixed
- keep inferred slideshow roots inside one page landmark
- probe router-driven fragment anchors that name no element as route navigation

## [0.51.37] - 2026-12-21

### Fixed
- capture each tag and category archive once

## [0.51.36] - 2026-12-21

### Fixed
- collapse responsive documents with reordered siblings

## [0.51.35] - 2026-12-21

### Fixed
- keep unselected captured tab panels hidden

## [0.51.34] - 2026-12-21

### Fixed
- remove Naver's account and runtime chrome during capture

## [0.51.33] - 2026-12-21

### Changed
- Template clusters: ignore leftover Modernizr test styles in cluster keys
- Naver Blog: capture each page's framed document, not the frameset shell
- treat ?m=0 (desktop form) as the bare route
- Treat ORB-blocked 4xx images as settled source breakage
- Google Sites: keep interaction selectors unescaped
- Scope a folder entry that robots.txt closes to its own folder
- Record the side gap of a centred inset consent panel
- reuse observed anchor targets across reference cells

### Fixed
- probe router-driven nav anchors with an empty href as route navigation
- declare feed posts as dated posts in the content index
- read font faces from cross-origin sheets
- capture header views that replace the main content in place
- keep the representative's image on its shared listing card in derived members
- fetch server-verified members the deferral does not hold
- keep <noscript> unrendered in the full-page raster of a scripted page
- treat a debounced resize relayout as layout, not script motion

## [0.51.32] - 2026-12-21

### Fixed
- keep the video player's resting play button instead of the native control bar
- carry viewport-sized background fill crops as the original's whole frame
- read innerText in the rest pose so exit animations cannot flip textChars

## [0.51.31] - 2026-12-20

### Fixed
- preserve the load pose of reparented scroll headers

## [0.51.30] - 2026-12-20

### Changed
- ship a component once when each viewport serves its own image file or line breaks

## [0.51.29] - 2026-12-20

### Changed
- store blob: object-URL images as durable resources

## [0.51.28] - 2026-12-20

### Changed
- Hold website/ to the export budget after every writer, including queued media

## [0.51.27] - 2026-12-20

### Fixed
- mark script-added classes as runtime state whether they land before or after the initial snapshot

## [0.51.26] - 2026-12-20

### Fixed
- decode CSS URL escapes before asset resolution

## [0.51.25] - 2026-12-20

### Fixed
- settle viewport restores before serializing documents

## [0.51.24] - 2026-12-20

### Fixed
- replay Wix CSS viewport entrances missed by the scroll sweep

## [0.51.23] - 2026-12-20

### Changed
- commerce-catalog: drop the declared site name from JSON-LD product names

## [0.51.22] - 2026-12-20

### Fixed
- preserve the content index when template clusters are disabled

## [0.51.21] - 2026-12-19

### Fixed
- preserve responsive tabs in full-page screenshots

## [0.51.20] - 2026-12-19

### Fixed
- keep full-page raster images at the visitor's size

## [0.51.19] - 2026-12-19

### Fixed
- keep srcset candidates distinct when they share one portable file

## [0.51.18] - 2026-12-18

### Fixed
- exclude unpainted text in closed details

## [0.51.17] - 2026-12-17

### Fixed
- freeze a surface the page opens after the initial pose closed, as export keeps it

## [0.51.16] - 2026-12-17

### Fixed
- settle pending load timeouts before marking initial fixed-element classes

## [0.51.15] - 2026-12-17

### Fixed
- leave inert template content out of the box-tree walk

## [0.51.14] - 2026-12-17

### Changed
- Carry shadow-stylesheet layout around slotted interactive content

### Fixed
- let settleDocument ignore streamed resource-hint links
- count only rendered close controls as overlay evidence
- guard telemetry route abort/fallback against already-handled routes

## [0.51.13] - 2026-12-17

### Fixed
- disambiguate surplus folded-image matches by size

## [0.51.12] - 2026-12-16

### Fixed
- preserve navigation in captured collections

## [0.51.11] - 2026-12-15

### Fixed
- preserve word boundaries around input labels

## [0.51.10] - 2026-12-15

### Fixed
- count painted button input labels

## [0.51.9] - 2026-12-12

### Fixed
- measure image geometry as the box its cropping frames paint
- keep an @font-face whose sources all fail declared and failing

## [0.51.8] - 2026-12-11

### Fixed
- pair a renamed rendition by perceptual proximity

## [0.51.7] - 2026-12-11

### Changed
- keep page links and metadata when a same-URL video source dangles

## [0.51.6] - 2026-12-11

### Fixed
- exclude zero-width format characters from visible text counts

## [0.51.5] - 2026-12-11

### Fixed
- decode numeric character references in feeds
- keep phone documents delivered by a query-only redirect

## [0.51.4] - 2026-12-10

### Fixed
- prove CORS-blocked fonts whose status arrives after the failure

## [0.51.3] - 2026-12-10

### Changed
- treat font faces whose sources all 4xx as a source limit

## [0.51.2] - 2026-12-09

### Fixed
- present the browser identity to origins that refuse the declared crawler identity

## [0.51.1] - 2026-12-09

### Fixed
- expand links of deferred template members during the browser pass

## [0.51.0] - 2026-12-09

### Added
- capture Claude artifact share links from the artifact's frame origin

## [0.50.3] - 2026-12-09

### Fixed
- skip browser capture for routes template grouping proved 404/410

## [0.50.2] - 2026-12-09

### Fixed
- settle the memory-admission ramp once a route's growth peaks

## [0.50.1] - 2026-12-09

### Fixed
- skip display:contents ancestors when clipping images and backgrounds

## [0.50.0] - 2026-12-08

### Added
- record each author rule's matched elements per viewport in the box-tree sidecar

## [0.49.13] - 2026-12-08

### Changed
- Probe uncovered shared chrome before route controls and keep partial dialog outcomes

### Fixed
- never record capture marker classes as runtime-state classes

## [0.49.12] - 2026-12-08

### Fixed
- never bind sticky chrome in view at load as a triggered panel
- keep a hide-on-scroll header at rest instead of promoting its reveal to an entrance
- remove captured CAPTCHA widgets
- never freeze a challenged reference navigation
- refuse an entry that only shows a sign-in prompt for itself
- namespace tablet box-tree IDs

## [0.49.11] - 2026-12-08

### Fixed
- recapture a reused profile whose reference cell ran out of budget on resume

## [0.49.10] - 2026-12-08

### Fixed
- keep the footer's painted background layer
- drop the linked-frontier deadline when routeLimit is 'all'

## [0.49.9] - 2026-12-08

### Fixed
- record the scriptless source hash Blocks Engine binds after an importer strips scripts

## [0.49.8] - 2026-12-08

### Fixed
- capture the home route's phone menu like every other route

## [0.49.7] - 2026-12-07

### Fixed
- stop declaring product vendors as content authors

## [0.49.6] - 2026-12-07

### Fixed
- keep regrouped form cells under one row wrapper

## [0.49.5] - 2026-12-07

### Fixed
- carry responsive image components' fill crops as the original's whole frame

## [0.49.4] - 2026-12-06

### Fixed
- select responsive Wix phone documents by request identity

## [0.49.3] - 2026-12-06

### Fixed
- carry background fill crops as the original's whole frame

## [0.49.2] - 2026-12-06

### Fixed
- give derived members their own interaction sourceUrl

## [0.49.1] - 2026-12-06

### Fixed
- reserve product and listing routes in small template-coverage budgets

## [0.49.0] - 2026-12-06

### Added
- read microdata, WooCommerce Store API and Shopify collections into the commerce catalog, also under HTTP acquisition

## [0.48.1] - 2026-12-05

### Fixed
- do not throw on box-relative transform transition keyframes

## [0.48.0] - 2026-12-05

### Added
- write a source commerce catalog beside the receipt

## [0.47.9] - 2026-12-05

### Fixed
- do not treat off-viewport or aria-hidden layers as takeover overlays

## [0.47.8] - 2026-12-05

### Fixed
- do not fail title when the source document has no title
- record template selection over the routes the capture holds

## [0.47.7] - 2026-12-05

### Fixed
- never resolve the element holding a trigger as the panel it opened

## [0.47.6] - 2026-12-05

### Fixed
- pair through a wrapper only one viewport renders instead of shipping its contents twice

## [0.47.5] - 2026-12-05

### Fixed
- queue observed router destinations for capture
- capture initial dialogs before route probes and restore surfaces a probe opens

## [0.47.4] - 2026-12-05

### Fixed
- ignore a nonce sibling that the client router moved to another route
- treat a load-time client router redirect as a route alias

## [0.47.3] - 2026-12-05

### Fixed
- stop counting capture's own probe-triggered entrance replays as source rotation

## [0.47.2] - 2026-12-05

### Fixed
- give each route one carousel moment and stop treating rotating slides as entrances

## [0.47.1] - 2026-12-05

### Fixed
- keep stored resource bodies when a later store reaches them again

## [0.47.0] - 2026-12-04

### Added
- exhaustive template sampling route budget

## [0.46.13] - 2026-12-04

### Fixed
- ship a form once when viewports group its field rows differently

## [0.46.12] - 2026-12-04

### Fixed
- ignore listbox triggers in the root-state dual guard

## [0.46.11] - 2026-12-04

### Fixed
- give the entry document read the navigation budget
- write inline data: images as content-addressed media files
- measure document admission by markup, not inline data: payloads

## [0.46.10] - 2026-12-04

### Changed
- defer the fidelity reference by default and feed image renditions from the width sweep

## [0.46.9] - 2026-12-04

### Fixed
- bypass source CSP so Trusted Types sources capture

## [0.46.8] - 2026-12-04

### Fixed
- admit one route per memory sample so bursts fit real peaks

## [0.46.7] - 2026-12-04

### Fixed
- exit after reporting a fatal error so open handles cannot hang the run
- preserve responsive fixed image aspect ratios

## [0.46.6] - 2026-12-04

### Fixed
- run post-capture linked derivation to completion under routeLimit 'all'
- measure route memory growth from the floor it ran on

## [0.46.5] - 2026-12-04

### Changed
- skip link-card and undrivable groups before selectable-set drives

## [0.46.4] - 2026-12-04

### Fixed
- leave linked discovery uncapped when routeLimit is 'all'

## [0.46.3] - 2026-12-03

### Changed
- Admit template seeds before navigation targets

## [0.46.2] - 2026-12-03

### Changed
- observe reference widths one at a time in 4 GB sandboxes

## [0.46.1] - 2026-12-03

### Changed
- Keep desktop box-tree evidence for assembled desktop and phone pages

## [0.46.0] - 2026-12-03

### Added
- emit runtime-state-classes, interaction-host and original-src capture signals

### Fixed
- keep 4 GB captures alive through image verification and export

## [0.45.0] - 2026-12-03

### Added
- name each product's source id and the add-to-cart route

## [0.44.1] - 2026-12-03

### Fixed
- retry references after autoplay alignment times out

## [0.44.0] - 2026-12-03

### Added
- record the store's declared postal address

### Fixed
- align frozen references with captured autoplay state

## [0.43.27] - 2026-12-02

### Fixed
- stream the planned route list in --progress=json

## [0.43.26] - 2026-12-02

### Changed
- collapse a second homepage path the homepage names as its address
- remove the Website Builder badge from imported footers

### Fixed
- stop waiting for missing component controls

## [0.43.25] - 2026-12-02

### Changed
- mark the footer component as the contentinfo landmark

## [0.43.24] - 2026-12-02

### Changed
- Keep a device's inline sheet when one declaration has a stray parenthesis

## [0.43.23] - 2026-12-02

### Changed
- Stop template grouping when almost no fetched route is fingerprinted

## [0.43.22] - 2026-12-02

### Changed
- Reduce a wrapper repeated across routes on every route or on none

## [0.43.21] - 2026-12-02

### Changed
- Learn runtime-written percentage font sizes in the fluid sweep
- Scope BrandCrowd shared-host sites to the tenant handle
- Wait out an open throttle episode before retrying a throttled page load
- Exclude GoDaddy membership account routes from capture

## [0.43.20] - 2026-12-02

### Fixed
- bound inline reference observation by the route deadline

## [0.43.19] - 2026-12-02

### Changed
- Treat a width-projected copy of a linked sheet as that sheet for variant documents

## [0.43.18] - 2026-12-02

### Fixed
- stop template fingerprinting when the source throttles

## [0.43.17] - 2026-12-02

### Changed
- one decision table for responsive document strategy
- runCaptureWebsite as an explicit phase sequence

## [0.43.16] - 2026-12-02

### Fixed
- strip pre-hydration classes from HTTP-acquired routes using site-wide learned rules
- retry template-cluster documents within the capture deadline
- visual parity: pixel_region:page

## [0.43.15] - 2026-12-02

### Changed
- one cssEscape and one positional selector-path implementation

## [0.43.14] - 2026-12-02

### Fixed
- keep known glyph colours when a clip overruns its deadline

## [0.43.13] - 2026-12-02

### Changed
- explicit per-route phases instead of god functions
- typed DiagnosticCode union, one schema registry, and AGENTS.md as pointers

### Fixed
- clamp matching viewport-truncated text to captured line count

## [0.43.12] - 2026-12-02

### Changed
- move capture infrastructure out of replicate/ and trim SectionSpec to what export reads

### Fixed
- visual parity: pixel_region:core/image

## [0.43.11] - 2026-12-02

### Changed
- Leave hidden runtime overlays out of the captured page

## [0.43.10] - 2026-12-02

### Changed
- drop Blog like counts from captured posts

## [0.43.9] - 2026-12-02

### Changed
- split the document serialization callback

## [0.43.8] - 2026-12-02

### Changed
- one template-grouping model with an explicit decision table

## [0.43.7] - 2026-12-02

### Changed
- move WordPress-origin checks behind the platform adapter

## [0.43.6] - 2026-12-02

### Changed
- split the fluid-baseline, interaction and dynamic-content callbacks

## [0.43.5] - 2026-12-01

### Fixed
- Shopify catalog images lose the export budget to extra page renditions (499 → 306 kept on kafesia.com)
- re-pin reference digests over files the media stage rewrites
- alias a redirected route in its middle profile too

## [0.43.4] - 2026-12-01

### Changed
- Verify Wix blog-post clusters across runtime hydration state

## [0.43.3] - 2026-12-01

### Changed
- collect site-analysis facts in-browser and decide in Node

## [0.43.2] - 2026-12-01

### Changed
- split the last oversized page-helpers and fluid-capture callbacks

## [0.43.1] - 2026-12-01

### Changed
- collect chrome-reuse facts in-browser and decide in Node

## [0.43.0] - 2026-12-01

### Added
- add --json result and --progress=json NDJSON events for host integrations

### Changed
- collect fluid-capture facts in-browser and decide in Node

## [0.42.4] - 2026-12-01

### Changed
- Find the built route worker from the capture-engine bundle

## [0.42.3] - 2026-12-01

### Changed
- collect baseline-step facts in-browser and decide in Node

## [0.42.2] - 2026-12-01

### Changed
- collect section facts in-browser and decide in Node

## [0.42.1] - 2026-12-01

### Changed
- collect selectable-set facts in-browser and decide in Node

## [0.42.0] - 2026-12-01

### Added
- record the producer release and capture options in capture-receipt.json

### Changed
- collect dynamic-content facts in-browser and decide in Node

### Fixed
- read package metadata at runtime so releases stay reproducible

## [0.41.37] - 2026-12-01

### Changed
- Mark generated term archives in the content index

## [0.41.36] - 2026-12-01

### Changed
- collect page facts in-browser and decide in Node

## [0.41.35] - 2026-12-01

### Changed
- Drop empty inline-hidden runtime containers from exported pages so shared chrome matches across routes

## [0.41.34] - 2026-11-30

### Fixed
- fetch crawler render dependencies with a browser identity

## [0.41.33] - 2026-11-30

### Fixed
- add 404/410 and 5xx guidance to homepage capture failures

## [0.41.32] - 2026-11-30

### Changed
- regenerate plugin bundles
- Drop render-inert runtime residue from exported pages so shared chrome matches across routes

### Fixed
- keep observed image renditions on collapsed phone/desktop routes

## [0.41.31] - 2026-11-30

### Changed
- regenerate plugin bundles
- Treat Pace.js page-load progress classes as runtime state in template fingerprints

## [0.41.30] - 2026-11-30

### Changed
- regenerate plugin bundles

### Fixed
- capture reference drift: form_controls

## [0.41.29] - 2026-11-30

### Changed
- regenerate plugin bundles
- Compare profile-qualified stylesheet captures as the source stylesheet in cluster verification

## [0.41.28] - 2026-11-30

### Changed
- regenerate plugin bundles
- export each catalog brand's listing route in the content index

## [0.41.27] - 2026-11-30

### Changed
- regenerate plugin bundles
- name the store's cart and account routes in the content index

## [0.41.26] - 2026-11-30

### Changed
- regenerate plugin bundles
- rank a redirected menu link's target as a navigation destination

## [0.41.25] - 2026-11-30

### Changed
- regenerate plugin bundles
- read blog posts from the news sitemap as dated, tagged posts

## [0.41.24] - 2026-11-30

### Changed
- regenerate plugin bundles

### Fixed
- capture the columns repeater as a static grid

## [0.41.23] - 2026-11-29

### Changed
- regenerate plugin bundles
- publish each catalog category's source route in the content index

## [0.41.22] - 2026-11-29

### Changed
- regenerate plugin bundles
- share one in-page helper module for visibility, CSS escaping and selector paths
- remove dead code and unused compat shims (part of #2320)

## [0.41.21] - 2026-11-29

### Changed
- regenerate plugin bundles
- list option-driven products at their published price
- pin responsive image selection during the full-page raster

## [0.41.20] - 2026-11-29

### Changed
- regenerate plugin bundles
- Carry BigCommerce category paths instead of a flat category union
- Read BigCommerce category membership from the category listings

## [0.41.19] - 2026-11-29

### Changed
- regenerate plugin bundles
- Store deferred document downloads in the media stage
- Export the media stage from the package entry
- Carry every BigCommerce breadcrumb category on a product row

## [0.41.18] - 2026-11-29

### Changed
- regenerate plugin bundles
- Keep a device document's body inline box on the real body

## [0.41.17] - 2026-11-29

### Changed
- regenerate plugin bundles
- List each catalog image file once per product row

## [0.41.16] - 2026-11-29

### Changed
- regenerate plugin bundles
- Revert "Carry BigCommerce choice options as priced product options (#2308)"

## [0.41.15] - 2026-11-29

### Changed
- regenerate plugin bundles
- Carry BigCommerce choice options as priced product options

## [0.41.14] - 2026-11-28

### Changed
- regenerate plugin bundles
- Download catalog images during route capture

## [0.41.13] - 2026-11-28

### Changed
- regenerate plugin bundles
- BigCommerce catalog rows carry the brands their JSON-LD names
- Content index: give every product row its canonical source route

## [0.41.12] - 2026-11-28

### Changed
- regenerate plugin bundles

### Fixed
- wait for deferred form controls after network readiness
- recover resolved content from frozen references

## [0.41.11] - 2026-11-28

### Changed
- regenerate plugin bundles
- export catalog product rows from the products sitemap

## [0.41.10] - 2026-11-28

### Changed
- regenerate plugin bundles
- Keep the frozen fidelity reference when resuming a capture

### Fixed
- preserve image renditions across sampled widths

## [0.41.9] - 2026-11-28

### Changed
- regenerate plugin bundles

### Fixed
- replace retried route reference observations

## [0.41.8] - 2026-11-27

### Changed
- regenerate plugin bundles
- Retry empty linked-route renders at capture and count persistent ones as failures

## [0.41.7] - 2026-11-25

### Changed
- regenerate plugin bundles

### Fixed
- normalize per-request attributes ending in token
- align linked-page admission with the capture time budget

## [0.41.6] - 2026-11-25

### Changed
- regenerate plugin bundles
- Collect export routes in parallel worker threads

### Fixed
- preserve localized picture currentSrc per device copy
- export store currency on catalog product rows

## [0.41.5] - 2026-11-25

### Changed
- regenerate plugin bundles
- Keep inline SVG icon rows during portable scaffolding removal
- Cap the media plan to what the export budget kept

### Fixed
- derive term archive URLs from the entry's collection, not the site URL
- share Unicode-safe product handle validation
- keep image byte digest when perceptual decode fails

## [0.41.4] - 2026-11-24

### Changed
- regenerate plugin bundles

### Fixed
- don't report origin-wide diagnostics as the cause of a missing homepage
- bound the viewport class sweep and reject repeated-sibling toggles as one contract
- paint async-decoded images in full-page evidence

## [0.41.3] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- keep inline image payloads out of semantic evidence and omit oversized pages instead of failing

## [0.41.2] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- admit plain routes by their measured working set without a reference route
- visual parity: pixel_region:page

## [0.41.1] - 2026-11-23

### Changed
- regenerate plugin bundles
- keep fragment links on their route when the captured base document lacks the target

### Fixed
- learn width-driven transforms that scroll-linked parallax also rewrites

## [0.41.0] - 2026-11-23

### Added
- add Ameba Ownd platform adapter

### Changed
- regenerate plugin bundles

## [0.40.38] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- keep pages a nonce sibling aliases

## [0.40.37] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- map slots past unwrapped app roots

## [0.40.36] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- release successor admission after entrypoint link observation

## [0.40.35] - 2026-11-23

### Changed
- regenerate plugin bundles
- Stamp viewport entrances in the serializing task, under the motion hold
- Capture dialogs once their entrance animation has finished

## [0.40.34] - 2026-11-23

### Changed
- regenerate plugin bundles
- Keep component states only an earlier profile pass reached

## [0.40.33] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- name reused dialog markup after the page instance that holds it

## [0.40.32] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- wait for a panel whose code its first activation fetches

## [0.40.31] - 2026-11-23

### Changed
- regenerate plugin bundles
- index each document once instead of a selector scan per pair

## [0.40.30] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- recognize blurred placeholders of cropped images

## [0.40.29] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- deferral derives members under the post-capture contract
- ignore panel byte counts when comparing interactions

## [0.40.28] - 2026-11-23

### Changed
- regenerate plugin bundles
- Project interaction states onto template-derived members

### Fixed
- activate open-disclosure and tab controls with the shared trigger budget

## [0.40.27] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- keep light-render verification for template clusters with interactive seeds

## [0.40.26] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- collapse a route's two builds of one stylesheet and two precisions of one style
- carry a reused panel's page-held rules to routes that lack them
- measure dialog root classes from the resting page
- match shared chrome before a route's own probes can exhaust the budget

## [0.40.25] - 2026-11-23

### Changed
- regenerate plugin bundles

### Fixed
- recover from a transient source throttle instead of pacing for the rest of the capture

## [0.40.24] - 2026-11-22

### Changed
- regenerate plugin bundles
- Ignore Wix image rendition size when verifying template members

## [0.40.23] - 2026-11-22

### Changed
- regenerate plugin bundles
- sweep dual phone and middle documents only across their served width band

### Fixed
- derive device-profile documents from their own server pair
- refill grouped route slots without wave barriers
- memoize rejected viewport class toggles across routes
- warm replay cache for deferred browser images
- detect canonical path aliases before frontier capture

## [0.40.22] - 2026-11-22

### Changed
- regenerate plugin bundles
- derive a page document's instance names once
- send only box-tree topology into each resized observation

## [0.40.21] - 2026-11-21

### Changed
- regenerate plugin bundles
- batch consecutive dangling CSS url rewrites into one pass

### Fixed
- canonicalize hyphen-prefixed instance references

## [0.40.20] - 2026-11-21

### Changed
- regenerate plugin bundles
- settle one-sided cross-width motion candidates without the confirm window

## [0.40.19] - 2026-11-21

### Changed
- regenerate plugin bundles
- index ids when routing phone document fragments
- Capture shared site chrome consistently across routes

## [0.40.18] - 2026-11-21

### Changed
- regenerate plugin bundles
- observe slot runtime in linear time

## [0.40.17] - 2026-11-21

### Changed
- regenerate plugin bundles
- Keep the box-tree node id on rebuilt visual iframes

## [0.40.16] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- pair a placeholder link with its linked rendering across viewports

## [0.40.15] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- canonicalize instance ids before linking capture stylesheets

## [0.40.14] - 2026-11-21

### Changed
- regenerate plugin bundles
- Capture probes shared chrome only once a second route will reuse it
- Wix discovery reads navigation and site name from the entry document

## [0.40.13] - 2026-11-21

### Changed
- regenerate plugin bundles
- Behavior discovery observes the time counterfactual concurrently
- Site preview waits only for images inside its viewport
- Wix discovery: do not retry a definitive sitemap client error
- Compare freezes a pending deferred reference before comparing

## [0.40.12] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- retain normalized box-tree topology across viewports

## [0.40.11] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- list google-map-rules capture attribute

## [0.40.10] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- restore settled top pose after observePage scroll probes
- skip capture-owned script/style elements in box-tree walks

## [0.40.9] - 2026-11-21

### Changed
- regenerate plugin bundles
- allow capture diagnostics alongside discovery findings

## [0.40.8] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- check deferral against the ranked verification member

## [0.40.7] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- resolve derived members' runtime media from their light render
- ignore adapter-declared loader attributes in canonical alias proofs

## [0.40.6] - 2026-11-21

### Changed
- regenerate plugin bundles

### Fixed
- exclude platform runtime routes from capture

## [0.40.5] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- admit canonical navigation targets before template representatives

## [0.40.4] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- Shopify catalog images starve: responsive variants exhaust the byte budget and CDN host aliases defeat reuse
- don't count links to non-document resources as uncaptured routes

## [0.40.3] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- capture consent policy link color

## [0.40.2] - 2026-11-20

### Changed
- regenerate plugin bundles
- Template clusters: derived members keep the representative's site-chrome dropdowns

## [0.40.1] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- map single-variant products as simple and keep Unicode handles

## [0.40.0] - 2026-11-20

### Added
- defer compare reference capture to a resumable reference stage

### Changed
- regenerate plugin bundles
- Remove Blogger account widgets and platform credit during capture

### Fixed
- resolve responsive cross-width swaps without the confirm wait

## [0.39.15] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- localize url() values in exported box-tree used styles

## [0.39.14] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- pace native source loads by time instead of admission slots

## [0.39.13] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- persist source rate ceilings and stop admitting blocked routes

## [0.39.12] - 2026-11-20

### Changed
- regenerate plugin bundles
- Capture cleanup: remove rendered 1×1 SDK frames

## [0.39.11] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- retry routes with failed browser stylesheet loads

## [0.39.10] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- keep probe timers running through page-script wrappers

## [0.39.9] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- acquire budget-omitted routes in one governed HTTP pass with escalations

## [0.39.8] - 2026-11-20

### Changed
- regenerate plugin bundles
- Expect cluster-seeded routes in the BigCommerce default budget test
- Record used SVG paint in box-tree evidence
- Put the shell's own current menu item at rest on access-gate placeholder routes
- Export the Shopify products.json catalog as generic/products/v1 rows in content-index.json
- Scale browser capture with templates, not pages

### Fixed
- compare self-fragment links by fragment for canonical aliases
- discover collections from route-root JSON
- preserve inline control labels in banner prose

## [0.39.7] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- preserve document encoding when holding mobile redirects

## [0.39.6] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- collapse canonical aliases differing only by attribute whitespace
- reconcile runtime-owned embeds without duplicating control evidence

## [0.39.5] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- verify stylesheet application before exporting box trees

## [0.39.4] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- hold video at deterministic frames for screenshots

## [0.39.3] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- Learn short collinear fluid bands instead of freezing them

## [0.39.2] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- Capture a tablet box-tree viewport
- Settle debounced resize handlers before observing box-tree viewports

## [0.39.1] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- scope collection probing to related controls

## [0.39.0] - 2026-11-20

### Added
- add Stencil discovery and template-aware route admission

### Changed
- regenerate plugin bundles

### Fixed
- tolerate fluid-fit noise and preserve head metadata during capture
- alias byte-identical directory index documents before capture
- make Wix members-gate placeholders deterministic

## [0.38.6] - 2026-11-20

### Changed
- regenerate plugin bundles

### Fixed
- exclude frontier canonical aliases and stabilize cluster verifiers

## [0.38.5] - 2026-11-20

### Changed
- regenerate plugin bundles
- learn shared chrome variants on routes instead of re-probing per route

## [0.38.4] - 2026-11-20

### Changed
- regenerate plugin bundles
- index shared-chrome candidates once per document version
- verify captured assets concurrently, publish in order

### Fixed
- preserve stylesheets misclassified by empty CSS image URLs

## [0.38.3] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- skip viewport class bisection for unnamed tokens
- ignore adapter-declared runtime classes in template skeletons

## [0.38.2] - 2026-11-19

### Changed
- regenerate plugin bundles
- Observe grafted phone-only fragments in exported box trees
- Mark embed forms that contain their own header or footer

### Fixed
- Observe box-tree viewports after resize transitions finish

## [0.38.1] - 2026-11-19

### Changed
- regenerate plugin bundles
- Prevent case-variant routes from corrupting shared chrome extraction

## [0.38.0] - 2026-11-19

### Added
- write box-tree sidecars as compact v3

### Changed
- regenerate plugin bundles

## [0.37.6] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- Send Connection: close on source APIRequestContext requests so a reused TLS socket cannot crash capture

## [0.37.5] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- preserve phone box-tree observations when appending learned sheets

## [0.37.4] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- attribute pixel mismatches to candidate blocks

## [0.37.3] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- cancel unread fetch bodies so a closed source socket cannot crash the process

## [0.37.2] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- Capture crashes with unhandled newCDPSession rejection when a page closes before its probe session attaches

## [0.37.1] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- align off-width reference cells to capture's carousel slide

## [0.37.0] - 2026-11-19

### Added
- mark cross-origin in-flow runtime-owned form regions with inert provenance

### Changed
- regenerate plugin bundles

## [0.36.19] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- measure wrapper removal by real DOM removal with descendant box checks

## [0.36.18] - 2026-11-19

### Changed
- regenerate plugin bundles
- Motion hold: hold source re-armed timers, settle transitions and read hidden slides as hidden

## [0.36.17] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- wait in place for an in-view image's new rendition during fluid learning

## [0.36.16] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- stop fluid learning from chasing and re-sweeping infinite-scroll feeds

## [0.36.15] - 2026-11-19

### Changed
- regenerate plugin bundles
- Bound export memory by route instead of by site

## [0.36.14] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- accept source-dead same-page anchors
- attribute runtime widgets past page wrappers of hooked DOM APIs

## [0.36.13] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- never serialize a Wix Events venue map before it mounts

## [0.36.12] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- make localized <picture> source types match the portable files

## [0.36.11] - 2026-11-19

### Changed
- stabilize renderer crash pending-work assertions

## [0.36.10] - 2026-11-19

### Changed
- regenerate plugin bundles

### Fixed
- collapse / and /index.html into one route when they render the same document

## [0.36.9] - 2026-11-18

### Changed
- regenerate plugin bundles
- Bolt host: remove the "Made in Bolt" badge from captures

## [0.36.8] - 2026-11-18

### Changed
- regenerate plugin bundles
- Export a route whose path segment encodes a slash
- Accept a collected promise as a settled renderer-crash rejection

## [0.36.7] - 2026-11-18

### Changed
- regenerate plugin bundles
- Portable media: exempt vector SVGs from the raster pixel-dimension limit

### Fixed
- attribute runtime widgets past page wrappers of DOM APIs

## [0.36.6] - 2026-11-18

### Changed
- regenerate plugin bundles

### Fixed
- freeze the reference on the moment capture serialized so autoplaying carousels agree
- drop box-tree evidence before assets and routes

## [0.36.5] - 2026-11-18

### Changed
- regenerate plugin bundles

### Fixed
- decode over-bound originals directly at rendition size

## [0.36.4] - 2026-11-18

### Changed
- regenerate plugin bundles

### Fixed
- resolve stylesheet url() references against the owning stylesheet

## [0.36.3] - 2026-11-18

### Changed
- regenerate plugin bundles

### Fixed
- restore declared sources for images serialized on their blurred placeholder

## [0.36.2] - 2026-11-18

### Changed
- regenerate plugin bundles

### Fixed
- stop listing raw box-tree sidecars as receipt reports

## [0.36.1] - 2026-11-18

### Changed
- release the verified commit when main moves during a run

## [0.36.0] - 2026-11-18

### Added
- list the selected routes on the first capturing progress event

### Changed
- regenerate plugin bundles
- Capture over HTTP when the entry's HTTPS certificate fails
- reuse fluid sweeps for loaded width-srcset rendition swaps
- Share in-flight fluid sweeps across concurrent routes

### Fixed
- recheck media mounts before serialization
- exclude scroll-lazy images from settle readiness
- preserve oversized raster images with bounded portable renditions
- admit new frontier template clusters during browser capture
- keep hidden script-rendered links whose #fragment has no target
- run the entrypoint alone only when the time budget projects truncation
- drop runtime track translation from frame-wired gallery stages
- close speculative connections during server shutdown
- stamp node identity in the serializer's snapshot task so every document gets a sidecar
- keep a referenced oversized crop beside a bounded crop
- treat an empty main landmark as an incomplete device document
- ignore current-state class tokens when grouping landmarks

## [0.35.49] - 2026-11-18

### Changed
- regenerate plugin bundles
- give carousel exploration browser passes an explicit timeout

### Fixed
- await late-mounting footer media within readiness bound
- remove late consent banners before serialization

## [0.35.48] - 2026-11-18

### Changed
- regenerate plugin bundles
- Let streaming source images outlast the base media-ready window

## [0.35.47] - 2026-11-18

### Changed
- regenerate plugin bundles

### Fixed
- keep a fixed-width consent panel's width per breakpoint

## [0.35.46] - 2026-11-18

### Changed
- regenerate plugin bundles
- Key viewport entrances by rendered text
- Settle viewport entrances visible when their CSS binding is lost

### Fixed
- fail unresolved copy anchors only when the copy does worse than the source
- port App Market map widgets that name their location to a Google Maps embed
- keep canonical instance ids stable when export re-canonicalizes a route
- keep every referenced oversized crop of one family
- report unavailable derivation sources instead of template failures
- admit routes under a provisional memory estimate while the reference route calibrates

## [0.35.45] - 2026-11-18

### Changed
- regenerate plugin bundles
- settle the relative-slide fixture well inside readiness bounds
- stop gating later widths on an image that never finishes

### Fixed
- freeze source references at DOMContentLoaded instead of load

## [0.35.44] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- freeze source references at DOMContentLoaded instead of load

## [0.35.43] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- make shared navigation route-neutral so every route shares one header

## [0.35.42] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- stop admitting routes once the source stops answering navigations

## [0.35.41] - 2026-11-17

### Changed
- regenerate plugin bundles
- use shared page fixture in media-settling serialization test
- measure per-document sweep costs

### Fixed
- preserve distinct SPA routes sharing a canonical URL
- leave script-driven transforms live during fluid learning
- preserve viewport entrance repeat sides

## [0.35.40] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- export URL embeds using their declared destination

## [0.35.39] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- keep shared chrome headers route-stable and keep headers after a hidden first sibling

## [0.35.38] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- capture shared img placeholders with their own bytes

## [0.35.37] - 2026-11-17

### Changed
- regenerate plugin bundles
- Treat focusable-link wrappers as navigation, not choices

### Fixed
- preserve mobile startup evidence before full-page screenshots
- carry the mobile viewport in box-tree sidecars for single-document pages

## [0.35.36] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- keep distinct srcset images separate from shared placeholders

## [0.35.35] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- use virtual-root paths in box-tree sidecars and stop listing them as receipt reports

## [0.35.34] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- bind box-tree evidence to final website documents

## [0.35.33] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- require successful entry documents before platform detection
- drop unsafe non-entry route paths during export allocation

## [0.35.32] - 2026-11-17

### Changed
- regenerate plugin bundles

### Fixed
- normalize dialog panel replay serialization across routes
- exclude project sites from GitHub Pages user-site capture

## [0.35.31] - 2026-11-17

### Changed
- regenerate plugin bundles
- extract route rendering and portable website projection

## [0.35.30] - 2026-11-16

### Changed
- regenerate plugin bundles
- Capture settled scroll-state values and probe them before per-control probes
- re-land shared browser fixtures with ordered server teardown
- decide the 0ms cross-site navigation refusal from an awaited event

### Fixed
- await slow root-class viewport resizes
- bound width-class alias projection growth
- prevent abandoned profiles from resurrecting browsers
- serialize every route at its initial scroll state

## [0.35.29] - 2026-11-16

### Changed
- regenerate plugin bundles

### Fixed
- exclude observed entrance toggles from width classes

## [0.35.28] - 2026-11-16

### Changed
- regenerate plugin bundles
- stabilize finite CSS startup lifecycle assertion

## [0.35.27] - 2026-11-16

### Changed
- regenerate plugin bundles

### Fixed
- accept Node timeout variants in connection-budget test
- keep box-tree node ids out of viewport entrance attribute diffs

## [0.35.26] - 2026-11-16

### Changed
- regenerate plugin bundles

### Fixed
- settle viewport restoration before class learning

## [0.35.25] - 2026-11-16

### Changed
- regenerate plugin bundles
- cook candidate

## [0.35.24] - 2026-11-16

### Changed
- regenerate plugin bundles
- skip the device-check retry for confirmed identity differences; drop Squarespace census beacons

### Fixed
- record stored JPEG dimensions before EXIF orientation
- isolate failed collection controls from coverage
- update src/lib/capture-vocabulary.ts and 4 more files

## [0.35.23] - 2026-11-16

### Changed
- regenerate plugin bundles

### Fixed
- do not bind carousel slides to unrelated dialog triggers
- observe runtime fills for escalated template members

## [0.35.22] - 2026-11-15

### Changed
- regenerate plugin bundles

### Fixed
- scope viewport class aliases to matching elements

## [0.35.21] - 2026-11-15

### Changed
- regenerate plugin bundles
- extract route collection, media candidates and route links

### Fixed
- resolve Base44 image renditions and scope export failures
- ship a capture refused after its entrypoint as a partial site
- avoid freezing attribute-mapped image aspect ratios

## [0.35.20] - 2026-11-15

### Changed
- regenerate plugin bundles

### Fixed
- settle discovery and provision engine Chromium

## [0.35.19] - 2026-11-15

### Changed
- regenerate plugin bundles

### Fixed
- preserve scroll-listener viewport reveals

## [0.35.18] - 2026-11-15

### Changed
- regenerate plugin bundles

### Fixed
- tolerate slow TCP connections in Node source requests

## [0.35.17] - 2026-11-15

### Changed
- regenerate plugin bundles
- Keep proven perpetual motion excluded through main-thread stalls

### Fixed
- let a captured member stand in for a template-cluster representative that failed capture
- admit server-rendered Dawn-family products
- exclude spontaneous carousel changes from dialog probes
- preserve source identity for srcset width probes

## [0.35.16] - 2026-11-15

### Changed
- regenerate plugin bundles
- Revert "test: share one Chromium per Vitest worker (#1854)"
- Template clusters: members ship every representative document, deferred style media, and clock-stable verification

### Fixed
- deduplicate tracking-parameter routes

## [0.35.15] - 2026-11-15

### Changed
- regenerate plugin bundles
- consolidate capture-export fixtures and browser setup

### Fixed
- pin browser image negotiation and verify captured renditions

## [0.35.14] - 2026-11-15

### Changed
- regenerate plugin bundles

### Fixed
- reject timer-driven viewport class contracts
- keep viewport-class sweep sheets unscoped in responsive assembly
- preserve width-scoped aliases in captured component states
- correct Shopify product sub-cluster derivation
- gate unsafe runtime mount derivation

## [0.35.13] - 2026-11-14

### Changed
- regenerate plugin bundles
- share one website inventory across post-render consumers

### Fixed
- preserve verified fonts despite stale CSS format hints

## [0.35.12] - 2026-11-14

### Changed
- regenerate plugin bundles
- Admit references past layout-neutral perpetual motion
- Template clusters: derived members show their own featured image where the representative's rendered

### Fixed
- remove hosted comment and Followers runtime elements

## [0.35.11] - 2026-11-14

### Changed
- regenerate plugin bundles

### Fixed
- collapse listing pagination into canonical routes

## [0.35.10] - 2026-11-14

### Changed
- regenerate plugin bundles

### Fixed
- record Vary secondary keys from the request's full headers
- derive per adapter-declared member shape
- treat nested duplicate ids as one anchor target
- rethrow integrity errors from screenshot fallbacks

## [0.35.9] - 2026-11-14

### Changed
- regenerate plugin bundles

### Fixed
- read every robots.txt sitemap, gzip sitemaps and RSS/Atom feeds

## [0.35.8] - 2026-11-14

### Changed
- regenerate plugin bundles

### Fixed
- recognize entrypoint-proven canonical host aliases

## [0.35.7] - 2026-11-14

### Changed
- regenerate plugin bundles
- declare the baseline capture as one step list

### Fixed
- emit one canonical term archive per term
- ignore one-sided runtime-injected inline styles in cluster verification
- transplant differing body style text into derived members
- collect painted text in the measurement rest pose
- score a shared cross-origin embed by its document host
- treat text before the document scroll origin as unpainted
- block adapter-declared source telemetry
- preserve viewport-specific state classes in responsive assembly

## [0.35.6] - 2026-11-13

### Changed
- regenerate plugin bundles
- cook candidate

### Fixed
- ignore runtime-filled mounts when anchoring template slots
- rewrite 7.1 item dates and pagination during derivation

## [0.35.5] - 2026-11-13

### Changed
- regenerate plugin bundles
- move the source load into load-baseline.ts

### Fixed
- preserve valid stylesheet media in responsive assembly
- stabilize responsive projection hooks across pages
- ignore whitespace in entrance transition identity
- exclude client-routed soft-404s by nonce-sibling render match
- record device-check loads for replay

## [0.35.4] - 2026-11-13

### Changed
- regenerate plugin bundles

### Fixed
- resolve attribute-only template slots without text equality

## [0.35.3] - 2026-11-13

### Changed
- regenerate plugin bundles

### Fixed
- fall back to the declared organization name when JSON-LD has no WebSite node

## [0.35.2] - 2026-11-13

### Changed
- regenerate plugin bundles
- Template clusters: retry a failed prefetched member document inline

### Fixed
- preserve sampled heights when content wrapping defeats fluid fitting
- treat text under a transparent ancestor as unpainted

## [0.35.1] - 2026-11-13

### Changed
- regenerate plugin bundles
- faster probes, export and parallel profiles
- share parsed route documents across stages (-19% on Wix, byte-identical)

### Fixed
- replay shared resources in collection and device probes
- default template clusters for structured-content adapters

## [0.35.0] - 2026-11-13

### Added
- attribute source requests by phase and replay outcome
- add structured product content and fix Dawn description matching

### Changed
- regenerate plugin bundles
- Template clusters: prefetch member documents and reuse the representative key
- run the post-baseline probes as declared steps
- replay link prefetches across routes

## [0.34.3] - 2026-11-13

### Changed
- regenerate plugin bundles
- Template clusters: derive Squarespace blog members faithfully
- Template clusters: admit cluster seeds before navigation, and fingerprint members with the adapter's normalization
- enumerate blog posts from collection JSON as structured content
- judge candidates against the baselines' own range and record the discovery inventory
- Extract device-mode probing, the shared-chrome probe and memory admission from screenshotter.ts

### Fixed
- scope GitHub Pages project captures to their project path

## [0.34.2] - 2026-11-12

### Changed
- regenerate plugin bundles
- Normalize Squarespace template churn in template grouping

### Fixed
- preserve in-page anchor targets in static exports

## [0.34.1] - 2026-11-12

### Changed
- regenerate plugin bundles
- Hide a cleanup match the source runtime re-renders instead of removing it again
- Replace blurred Wix slide placeholders with their declared source

### Fixed
- exclude application routes from website capture

## [0.34.0] - 2026-11-12

### Added
- capture projects from editor links

### Changed
- regenerate plugin bundles

### Fixed
- keep authored percentage widths on preserved visual iframes
- keep session set on entry redirect

## [0.33.219] - 2026-11-12

### Changed
- regenerate plugin bundles
- Template clusters: compare synthesized members outside the content slot; HTTP fallback for escalated members
- Media as its own stage: queue derived-member media, resumable throttle-aware job

### Fixed
- localize relative and protocol-relative lazy image candidates

## [0.33.218] - 2026-11-12

### Changed
- regenerate plugin bundles
- cook candidate

## [0.33.217] - 2026-11-12

### Changed
- regenerate plugin bundles
- Keep body stylesheets every responsive document links unconditional

## [0.33.216] - 2026-11-12

### Changed
- regenerate plugin bundles
- Keep a deadline-abandoned route's completed profiles
- Name each Carrd section route as its own canonical page
- feed-backed template members, labels as terms, slugs and redirect map
- Accept a script redirect to the same route with an added query
- Add a real-site parity corpus gate for refactors

### Fixed
- remove badge and editor chrome during capture

## [0.33.215] - 2026-11-12

### Changed
- regenerate plugin bundles
- exclude the /_dm/ runtime namespace from route admission
- Replay Carrd's post-switch resize when activating a section route
- unify generic discovery and remove unused inventory fields

### Fixed
- anchor platform detection to hostnames and reuse entry responses
- unify CLI and MCP options with shared descriptors

## [0.33.214] - 2026-11-11

### Changed
- regenerate plugin bundles

### Fixed
- load external platforms at startup and remove unreachable discovery code

## [0.33.213] - 2026-11-11

### Changed
- regenerate plugin bundles
- cook candidate

## [0.33.212] - 2026-11-11

### Changed
- regenerate plugin bundles
- Preserve distinct collection members sharing a destination

## [0.33.211] - 2026-11-11

### Changed
- regenerate plugin bundles
- audit runtime-id references in one pass over retained texts
- Identify a responsive image by its src, not its viewport renditions

## [0.33.210] - 2026-11-11

### Changed
- regenerate plugin bundles
- Lazy background URLs localize whole in every capture copy
- Restored lazy backgrounds adopt the loader tokens that reveal them

## [0.33.209] - 2026-11-11

### Changed
- regenerate plugin bundles
- Add Duda detection and mark single-page blog pagers inert
- keep the series memo when element signatures collide
- stop counting multi-second timeouts as viewport work
- Alias query renditions by rendered canonical before the device check
- Normalize Cloudflare challenge values before the device-mode comparison

### Fixed
- escape renamed digit-leading ids in device CSS aliases

## [0.33.208] - 2026-11-11

### Changed
- regenerate plugin bundles

### Fixed
- fail closed when the entry page has no content

## [0.33.207] - 2026-11-11

### Changed
- regenerate plugin bundles
- Say what to send instead when the source homepage can't be fetched
- cook candidate

## [0.33.206] - 2026-11-11

### Changed
- regenerate plugin bundles
- Batch dangling-media rewrites per document during export
- reuse the series memo per element

### Fixed
- paint the data-bg image of an unloaded lazy background

## [0.33.205] - 2026-11-11

### Changed
- regenerate plugin bundles

### Fixed
- restore root classes after narrow viewport probes

## [0.33.204] - 2026-11-10

### Changed
- regenerate plugin bundles
- Exclude clipped capitalized text from the text count

## [0.33.203] - 2026-11-10

### Changed
- regenerate plugin bundles
- Canonicalize unreferenced runtime ids across the whole document

## [0.33.202] - 2026-11-10

### Changed
- regenerate plugin bundles

### Fixed
- settle text whose only failed fallback is a missing local() font

## [0.33.201] - 2026-11-10

### Changed
- regenerate plugin bundles
- Disable WebRTC UDP in every launched Chromium

## [0.33.200] - 2026-11-10

### Changed
- regenerate plugin bundles
- Alias exact attribute id selectors to renamed phone fragment copies

## [0.33.199] - 2026-11-10

### Changed
- regenerate plugin bundles
- Let the origin governor own source-throttle waits in navigation

## [0.33.198] - 2026-11-10

### Changed
- regenerate plugin bundles
- settle each lazy-load step on its scheduled work and skip a confirmation sweep with no growth

### Fixed
- settle inline entrance poses in hydration-free captures

## [0.33.197] - 2026-11-10

### Changed
- regenerate plugin bundles
- End captures the source keeps throttling; return slots of closed contexts

## [0.33.196] - 2026-11-10

### Changed
- regenerate plugin bundles
- Reconcile class-token-only device differences as per-device attributes

## [0.33.195] - 2026-11-10

### Changed
- regenerate plugin bundles
- detect fluid rest with a 200 ms quiet window polled per frame
- give each pre-observe step its own phase
- Bound governed source admission by the caller's request timeout
- Measure scroll-reveal elements in their settled state
- Capture Framer width-selected layouts as one SSR-variant tree
- Keep body-linked stylesheets and the shared body id in dual assembly
- read chrome styles only for structurally matching roots

## [0.33.194] - 2026-11-10

### Changed
- regenerate plugin bundles

### Fixed
- keep absolute references as authored when resolving a document base

## [0.33.193] - 2026-11-10

### Changed
- regenerate plugin bundles
- Let --max-total-bytes size derivation and portable media budgets
- replay Vary: Accept and Vary: Available-Dictionary responses across routes
- Capture tabs that re-render a sibling panel without aria-controls

## [0.33.192] - 2026-11-09

### Changed
- regenerate plugin bundles
- reuse nested chrome landmarks and every entrypoint outcome on routes
- keep root runtime classes out of the fluid series memo signature

## [0.33.191] - 2026-11-09

### Changed
- regenerate plugin bundles
- Scope one-sided viewport entrances to their devices during reconciliation

## [0.33.190] - 2026-11-09

### Changed
- regenerate plugin bundles
- Place relocated device anchor markers per device during reconciliation

### Fixed
- size the captured resource store from --max-total-bytes
- keep external links exactly as authored on every route

## [0.33.189] - 2026-11-09

### Changed
- regenerate plugin bundles
- Treat device-only identified wrappers as transparent to device placement

## [0.33.188] - 2026-11-09

### Changed
- regenerate plugin bundles
- Collapse re-parented device components when linked stylesheets cannot select the renamed copy
- Capture desktop at native device pixel ratio

## [0.33.187] - 2026-11-09

### Changed
- regenerate plugin bundles
- report an unclassified surface without observing replay evidence for it

## [0.33.186] - 2026-11-09

### Changed
- regenerate plugin bundles

### Fixed
- reuse shared chrome across templates that restyle text-free wrappers or move its grid slot

## [0.33.185] - 2026-11-09

### Changed
- regenerate plugin bundles
- Keep a closely spaced sample pair from explaining a step in the adjacent interval

## [0.33.184] - 2026-11-09

### Changed
- regenerate plugin bundles

### Fixed
- reuse shared chrome with the route's current-page marking

## [0.33.183] - 2026-11-09

### Changed
- regenerate plugin bundles
- Keep the Google Sites page title and doctype in captured documents
- assert behavior instead of wall-clock bounds in load-sensitive browser checks

### Fixed
- hoist only real document <style> elements into shared stylesheets

## [0.33.182] - 2026-11-09

### Changed
- regenerate plugin bundles
- Lift runtime-written heights that scale with the viewport height

## [0.33.181] - 2026-11-09

### Changed
- regenerate plugin bundles
- Template clusters: pair derived head metadata by identity, document-wide
- Compare inline style declarations, not their serialization, when pairing device copies

### Fixed
- capture a width-selected source's middle layout

## [0.33.180] - 2026-11-08

### Changed
- regenerate plugin bundles
- Wire captured gallery frames only into the device document of their capture width
- skip zero-size hidden frames in the phone pass reveal wait

## [0.33.179] - 2026-11-08

### Changed
- regenerate plugin bundles
- probe srcset widths together after measuring them in turn

## [0.33.178] - 2026-11-08

### Changed
- regenerate plugin bundles
- Responsive assembly: keep authored fragment links route-independent; resolve the visible device copy via responsive-fragment

### Fixed
- key srcset fixtures by resolved references, not the route URL

## [0.33.177] - 2026-11-08

### Changed
- regenerate plugin bundles
- Sweep source cleanup in the serializing task and match the minimized Wix assistant

## [0.33.176] - 2026-11-08

### Changed
- regenerate plugin bundles
- Keep the desktop document when only phones are redirected to a separate mobile site
- Explain when a security service blocks the source homepage
- Do not treat Cloudflare's /cdn-cgi/ path as a page
- Google Sites: capture a full-page embed's authored document
- cook candidate

### Fixed
- let author html/body styles win over the dual-assembly reset
- skip pointer-inert fixed layers in overlay dismissal
- name captured dialog markup after its page document
- shape a literal assigned to a window global as data
- read a shadow-hosted consent banner without the entrance wait

## [0.33.175] - 2026-11-08

### Changed
- regenerate plugin bundles
- Wait for a load-delayed iframe reveal before freezing the phone capture
- Omit unmatched runtime-injected stylesheets

## [0.33.174] - 2026-11-08

### Changed
- regenerate plugin bundles

### Fixed
- reuse shared chrome copied under renamed ids

## [0.33.173] - 2026-11-08

### Changed
- regenerate plugin bundles
- Give the phone document its own SVG resource IDs
- Keep SVG fragment references local when a base names another URL
- Keep fitted regimes for a positioned frame's varying dimensions
- resolve phone-menu anchors across menu re-render and close non-dialog menus
- Coalesce identical device stylesheets when the captured DOM proves reordering preserves the cascade

### Fixed
- Do not hold source readiness on src-less images and name pending ones

## [0.33.172] - 2026-11-08

### Changed
- regenerate plugin bundles
- Bound viewport class probing and selectable drives within the route budget

## [0.33.171] - 2026-11-08

### Changed
- regenerate plugin bundles
- probe each responsive image once per capture

## [0.33.170] - 2026-11-08

### Changed
- regenerate plugin bundles
- cook candidate
- Capture Carrd section routes as separate pages (fixes #1512)
- reuse srcset probe context and resolved fixtures across routes
- memoize viewport class toggles across routes
- skip learning content-derived min-height
- Settle script-driven entrance motion before serialization

## [0.33.169] - 2026-11-08

### Changed
- regenerate plugin bundles
- Keep desktop interaction evidence when a dual route's phone pass reuses its ids
- Identify Wix slides by component and bound slideshow control waits
- Template clusters: derive link targets from derived and late-captured pages
- Template clusters: derive members from the phone document too
- Prioritize client-rendered entry navigation under explicit route limits
- cook candidate
- Serialize runtime sheets as loaded at the capture width

## [0.33.168] - 2026-11-07

### Changed
- regenerate plugin bundles
- Drop runtime-fitted type sizes the authored cascade reproduces

## [0.33.167] - 2026-11-07

### Changed
- regenerate plugin bundles

### Fixed
- deduplicate redirect targets by route identity

## [0.33.166] - 2026-11-07

### Changed
- regenerate plugin bundles
- Compare layout geometry: page height, text positions and background boxes

## [0.33.165] - 2026-11-07

### Changed
- regenerate plugin bundles
- Carry phone-probe selectors onto the desktop document's nodes
- Preserve learned fluid geometry across viewport class capture
- Lower scripted same-origin links (role=link without href) to portable anchors

## [0.33.164] - 2026-11-07

### Changed
- regenerate plugin bundles
- Capture consent banner title, resting edge geometry and stretched controls
- Template clusters: fingerprint the whole inventory
- Template clusters: pair head slots within the head
- Read multi-level consent dialogs as their message and accept-all control

### Fixed
- canonicalize percent-encoded discovery route identity

## [0.33.163] - 2026-11-07

### Changed
- regenerate plugin bundles
- Read an SVG's declared size from its real root, not a commented-out tag
- Preserve viewport entrance startup contexts when device documents collapse

### Fixed
- Fix template-cluster derivation for budget-omitted frontier routes

## [0.33.162] - 2026-11-07

### Changed
- regenerate plugin bundles
- Transplant responsive image attributes and verify srcsets in template derivation
- Derive budget-omitted template members: capture state comes from the manifest
- Verify plain-text document assets from bytes
- Keep displayed renditions when linked originals exceed portable limits
- Keep fitted regimes for a scaled frame's varying inline dimensions

## [0.33.161] - 2026-11-07

### Changed
- regenerate plugin bundles

### Fixed
- Fix tablet viewport-entrance startup reference contexts
- Fix tracking-image cleanup of inert data and blob placeholders

## [0.33.160] - 2026-11-07

### Changed
- regenerate plugin bundles
- Localize lazy image attributes and completed product JSON-LD images

## [0.33.159] - 2026-11-07

### Changed
- regenerate plugin bundles
- Account for source requests and reuse fetched documents during capture
- Record consent banner text color from the message, not its container

## [0.33.158] - 2026-11-07

### Changed
- regenerate plugin bundles
- Attribute source runtime errors to their frame through CDP execution contexts
- Capture cleanup: remove invisible few-pixel tracking images
- Derive template members when only volatile classes differ
- Settle each width before classifying a resting panel
- cook candidate

### Fixed
- Fix language-neutral consent control classification

## [0.33.157] - 2026-11-06

### Changed
- regenerate plugin bundles
- treat terminal HTTP errors on source images as settled source state
- Keep each exported document's painted image rendition

## [0.33.156] - 2026-11-06

### Changed
- regenerate plugin bundles

### Fixed
- Fix bottom-clamped Wix fragment-anchor landings

## [0.33.155] - 2026-11-06

### Changed
- regenerate plugin bundles
- restate video poster fit relative to its embed
- Treat iframe overlays as content, not loading covers
- Fit breakpoint scale regimes as segmented rules and sample their widths
- freeze autoplay galleries at their first slide

## [0.33.154] - 2026-11-06

### Changed
- regenerate plugin bundles
- Carry script-toggled class state at the widths the source applied it

## [0.33.153] - 2026-11-06

### Changed
- regenerate plugin bundles
- restate slideshow image fit relative to its slide

## [0.33.152] - 2026-11-06

### Changed
- regenerate plugin bundles
- Localize captured consent-banner policy links

## [0.33.151] - 2026-11-06

### Changed
- regenerate plugin bundles
- Hold scroll-state probe offsets against scroll anchoring

## [0.33.150] - 2026-11-06

### Changed
- regenerate plugin bundles
- restate slideshow caption geometry relative to its slide
- Leave class-derived scroll-state geometry to the toggled class
- Scroll-state capture probes exact positions on smooth-scrolling pages

### Fixed
- Fix cross-origin runtime widget removal for same-site services
- ignore CSS comments when matching shorthand var() repair source rules

## [0.33.149] - 2026-11-06

### Changed
- regenerate plugin bundles
- Measure an image's painted content box in fidelity checks

## [0.33.148] - 2026-11-06

### Changed
- regenerate plugin bundles
- Measure compare image geometry and typography at the resting authored pose

## [0.33.147] - 2026-11-06

### Changed
- regenerate plugin bundles
- Prioritize client-rendered entry navigation under capture time budgets
- settle in-flight source images before freezing the reference
- Bound runtime custom-property regimes that switch between px and non-px values

### Fixed
- Fix blank routes caused by incomplete dual-device captures
- Fix breakpoint-dependent fluid transform scales and stabilize gate tests

## [0.33.146] - 2026-11-06

### Changed
- regenerate plugin bundles
- Learn responsive inline clip-path coordinates

## [0.33.145] - 2026-11-06

### Changed
- regenerate plugin bundles

### Fixed
- Fix hard-crop renditions claiming original image references

## [0.33.144] - 2026-11-06

### Changed
- regenerate plugin bundles
- Handle Wix custom elements without App Market scripts
- Preserve phone layout ancestry during identity-subset assembly

## [0.33.143] - 2026-11-06

### Changed
- regenerate plugin bundles
- Detect viewport-dependent runtime style rules during phone checks
- Classify source runtime errors using independent readiness evidence

## [0.33.142] - 2026-11-06

### Changed
- regenerate plugin bundles
- Keep width-hidden menu toggles and wire captured dialogs to the labelled control
- Preserve image layout boxes marked with popup behavior tokens

### Fixed
- Fix widest-image comparison for CSS background heroes

## [0.33.141] - 2026-11-06

### Changed
- regenerate plugin bundles
- Preserve sampled transform origins with learned scales
- Switch responsive documents at the source's own min-width boundary and report an uncaptured middle layout
- Exclude consent overlays from device structure comparison
- Skip unrendered regions in collection probing
- Wait for source exit beacon in fidelity test
- Read block-flow consent cards with spaced text and stacked layout
- Limit captured font assets to stored capture evidence

### Fixed
- accept captures with their entrypoint

## [0.33.140] - 2026-11-06

### Changed
- regenerate plugin bundles
- Treat a pinned fixed sidebar as a resting inline panel

## [0.33.139] - 2026-11-06

### Changed
- regenerate plugin bundles

### Fixed
- export resting-visible disclosure lists without opened state

## [0.33.138] - 2026-11-05

### Changed
- regenerate plugin bundles
- Learn responsive scales absent at the reference width

## [0.33.137] - 2026-11-05

### Changed
- regenerate plugin bundles
- Climb a controlled panel only through wrappers its activation revealed (fixes #1371)

## [0.33.136] - 2026-11-05

### Changed
- regenerate plugin bundles
- Verify fidelity gate passes for #1347
- Recognize Wix password gates during capture
- Replace Wix App Market custom elements with unported-embed notes
- Port Wix gallery slideshows out of wix-iframe hosts
- Freeze the load-time Wix header class after capture scrolling
- Score lazy-rail image readiness against visible, comparable evidence
- Prove reference cells whose admitted source runtime error leaves a stable document

## [0.33.135] - 2026-11-05

### Changed
- regenerate plugin bundles
- Remove the Google Sites Site actions trigger before interaction probing (fixes #1345)

## [0.33.134] - 2026-11-05

### Changed
- regenerate plugin bundles
- Keep an attested iframe's authored inline style through capture and export
- build expired fixture cert portably
- Collapse builder captures keyed by discovered identity attributes into one document

### Fixed
- bound settled-document reads

## [0.33.133] - 2026-11-05

### Changed
- regenerate plugin bundles

### Fixed
- Fix tablet document selection for UA-switched dual routes

## [0.33.132] - 2026-11-05

### Changed
- regenerate plugin bundles
- Prevent false choice groups in Wix captures

## [0.33.131] - 2026-11-05

### Changed
- regenerate plugin bundles
- Gamma toggles: put the title wrapper's hooks on the summary
- Decide route device mode on body structure, report head differences as a diagnostic
- Keep headers visible at rest when captured as disclosure panels

### Fixed
- Fix compare baseline pose restoration after callbacks

## [0.33.130] - 2026-11-05

### Changed
- regenerate plugin bundles

### Fixed
- Fix fixed-phone responsive fallback and stabilize probe test timeout

## [0.33.129] - 2026-11-05

### Changed
- regenerate plugin bundles
- Preserve Gamma toggle summary presentation

## [0.33.128] - 2026-11-05

### Changed
- regenerate plugin bundles
- Add resumable checkpoint captures for time-budgeted runs
- Keep portable media rewrite patterns page-sized
- Probe where a dual route's phone document starts instead of guessing the widest breakpoint
- Attribute source runtime errors to their frame so subframe errors no longer block readiness
- Add Google Sites detection and viewer-chrome cleanup

## [0.33.127] - 2026-11-05

### Changed
- regenerate plugin bundles

### Fixed
- Fix Wix anchor retry for headers hidden on scroll-down

## [0.33.126] - 2026-11-05

### Changed
- regenerate plugin bundles
- cook candidate

## [0.33.125] - 2026-11-05

### Changed
- regenerate plugin bundles

### Fixed
- compare replayed keyframe bindings independent of property order

## [0.33.124] - 2026-11-05

### Changed
- regenerate plugin bundles
- Remove Wix pinned chat overlays during source cleanup

## [0.33.123] - 2026-11-05

### Changed
- regenerate plugin bundles
- Share counterpart stylesheet rules in responsive assembly
- Restore unhydrated Wix image sources

### Fixed
- Fix Wix top-of-page fragment capture from fixed chrome

## [0.33.122] - 2026-11-04

### Changed
- regenerate plugin bundles
- Keep bounded locator probe waits bounded under probe intrinsics
- Complete Squarespace product JSON-LD as ProductGroup during capture
- Recover reset and throttled subresources before capture
- Refuse routes whose page navigates to another site instead of saving its pre-redirect document

## [0.33.121] - 2026-11-04

### Changed
- regenerate plugin bundles
- Stop capture early when a source persistently refuses this client
- Apply detected host residue during capture cleanup

### Fixed
- Fix visual-iframe evidence for srcdoc frames

## [0.33.120] - 2026-11-04

### Changed
- regenerate plugin bundles

### Fixed
- keep repeated Set-Cookie headers when governing source responses

## [0.33.119] - 2026-11-04

### Changed
- regenerate plugin bundles
- Localize absolute same-origin SVG <use> sprite references to the captured sprite
- turn toggles into native details so they open in the copy

### Fixed
- Fix false collection detection for article actions

## [0.33.118] - 2026-11-04

### Changed
- regenerate plugin bundles
- Preserve displayed image renditions under portable media budget pressure

## [0.33.117] - 2026-11-04

### Changed
- regenerate plugin bundles
- Bind a trigger-opened panel's own close control instead of generating one
- Govern browser source traffic and back off on transport resets

### Fixed
- match shorthand var() repair rules by canonical prelude

## [0.33.116] - 2026-11-04

### Changed
- regenerate plugin bundles
- Capture a builder navbar's plain-element phone menu on every route

## [0.33.115] - 2026-11-04

### Changed
- regenerate plugin bundles
- Capture replayable evidence for mobile search disclosures

## [0.33.114] - 2026-11-04

### Changed
- regenerate plugin bundles

### Fixed
- Fix closed dialog binding markup after correspondence collapse

## [0.33.113] - 2026-11-04

### Changed
- regenerate plugin bundles

### Fixed
- Fix phone menu adoption in correspondence-collapsed exports

## [0.33.112] - 2026-11-04

### Changed
- regenerate plugin bundles
- re-point background videos at a portable rendition instead of keeping a remote src

## [0.33.111] - 2026-11-04

### Changed
- regenerate plugin bundles
- Capture mobile-only component states at rendered viewports

## [0.33.110] - 2026-11-04

### Changed
- regenerate plugin bundles
- Consent banner capture keeps inline link labels and measures the painted panel, not the transparent wrapper

## [0.33.109] - 2026-11-04

### Changed
- regenerate plugin bundles
- Preserve fluid segment geometry when a post-learning resize suspends a segment rule

## [0.33.108] - 2026-11-04

### Changed
- regenerate plugin bundles
- Reveal end-of-page entrance elements before capture serialization

## [0.33.107] - 2026-11-04

### Changed
- regenerate plugin bundles
- Prioritize entry navigation routes under capture budgets

## [0.33.106] - 2026-11-03

### Changed
- regenerate plugin bundles
- Wait for delayed choice-group selection updates

### Fixed
- Fix exact-URL identity for exported image references

## [0.33.105] - 2026-11-03

### Changed
- regenerate plugin bundles
- Preserve learned fitted-title geometry through runtime replacements

## [0.33.104] - 2026-11-03

### Changed
- regenerate plugin bundles

### Fixed
- Fix frozen compare emoji authorization for existing captures

## [0.33.103] - 2026-11-03

### Changed
- regenerate plugin bundles
- Preserve fitted-text identity across resize replacements

## [0.33.102] - 2026-11-03

### Changed
- regenerate plugin bundles
- add an events capability, and let page count and images raise the complexity band

## [0.33.101] - 2026-11-03

### Changed
- regenerate plugin bundles

### Fixed
- Fix WordPress runtime emoji normalization in fidelity comparison

## [0.33.100] - 2026-11-03

### Changed
- regenerate plugin bundles
- Add a Gamma adapter: working section links and video embeds

## [0.33.99] - 2026-11-03

### Changed
- regenerate plugin bundles
- Fit runtime-sized image height fallbacks across every captured width
- Deduplicate trailing-slash routes across sitemap and link discovery
- Protect capture probes from source-overridden JavaScript built-ins

## [0.33.98] - 2026-11-03

### Changed
- regenerate plugin bundles
- Recover incomplete source TLS chains through bounded AIA discovery

## [0.33.97] - 2026-11-03

### Changed
- regenerate plugin bundles

### Fixed
- Fix mixed srcset exports to use truthful, unique candidates

## [0.33.96] - 2026-11-03

### Changed
- regenerate plugin bundles

### Fixed
- Fix selected srcset capture for lazy gallery thumbnails

## [0.33.95] - 2026-11-03

### Changed
- regenerate plugin bundles
- Preserve browser-selected srcset rendition files

## [0.33.94] - 2026-11-03

### Changed
- regenerate plugin bundles
- Wire repeated dialog trigger IDs by label and localize panel snapshot links

## [0.33.93] - 2026-11-03

### Changed
- regenerate plugin bundles

### Fixed
- Fix integer-stepped fluid geometry fitting

## [0.33.92] - 2026-11-03

### Changed
- regenerate plugin bundles
- Round consent banner edge offsets and padding

## [0.33.91] - 2026-11-03

### Changed
- regenerate plugin bundles
- Emit captured-interactions v3 with shared component references

## [0.33.90] - 2026-11-03

### Changed
- regenerate plugin bundles
- Adopt dropdown panels per trigger across responsive documents

## [0.33.89] - 2026-11-03

### Changed
- regenerate plugin bundles
- Capture consent banner content gaps

## [0.33.88] - 2026-11-03

### Changed
- regenerate plugin bundles
- Capture consent button borders and per-layout message margins
- Capture responsive consent banner presentation

## [0.33.87] - 2026-11-03

### Changed
- regenerate plugin bundles
- Capture consent banner presentation styles
- Capture class changes on a dialog trigger's own subtree

## [0.33.86] - 2026-11-03

### Changed
- regenerate plugin bundles
- Record quirks-mode sources on the captured root

## [0.33.85] - 2026-11-02

### Changed
- regenerate plugin bundles
- Preserve captured dialog root-class transitions

## [0.33.84] - 2026-11-02

### Changed
- regenerate plugin bundles
- Reuse proven root-class samples across matching route runtimes

## [0.33.83] - 2026-11-02

### Changed
- regenerate plugin bundles

### Fixed
- Fix slow-frame root-class contract sampling
- Fix responsive projection of negated body classes

## [0.33.82] - 2026-11-02

### Changed
- regenerate plugin bundles
- Treat scheme and www variants of the capture site as same-site links

## [0.33.81] - 2026-11-02

### Changed
- regenerate plugin bundles
- Preserve shared stylesheet links during root-class contract projection
- Decode legacy HTML using BOM, transport and meta charset declarations

### Fixed
- Fix capture bookkeeping leaking into exported interaction HTML
- capture the video player as a portable <video controls poster>

## [0.33.80] - 2026-11-02

### Changed
- regenerate plugin bundles

### Fixed
- Fix gallery root boundaries and clean failed capture markers

## [0.33.79] - 2026-11-02

### Changed
- regenerate plugin bundles

### Fixed
- Fix fallback dialog placement inside phrasing content

## [0.33.78] - 2026-11-02

### Changed
- regenerate plugin bundles
- tiered route device checks, inline-shape inheritance, constant runtime-sheet sampling

## [0.33.77] - 2026-11-02

### Changed
- regenerate plugin bundles
- Preserve measured root-class styles at intermediate widths

## [0.33.76] - 2026-11-02

### Changed
- regenerate plugin bundles
- Record dismissed consent banners as a portable consent-banner fact

## [0.33.75] - 2026-11-02

### Changed
- regenerate plugin bundles

### Fixed
- prefer declared site names in adapter discovery

## [0.33.74] - 2026-11-02

### Changed
- regenerate plugin bundles
- Strip HTTP/2 pseudo-headers before replaying the probe navigation

## [0.33.73] - 2026-11-02

### Changed
- regenerate plugin bundles
- Drop site builder default favicons from liberated sites
- Confirm site device-mode HTML differences before choosing dual

## [0.33.72] - 2026-11-02

### Changed
- regenerate plugin bundles

### Fixed
- serialize scroll-scrubbed inline styles in their in-view pose

## [0.33.71] - 2026-11-02

### Changed
- regenerate plugin bundles
- Make media writes non-clobbering with exclusive creates

### Fixed
- Fix device comparisons with matched resource policies and sub-step timings

## [0.33.70] - 2026-11-01

### Changed
- regenerate plugin bundles

### Fixed
- export dimension-limited rasters within the byte cap as real media

## [0.33.69] - 2026-11-01

### Changed
- regenerate plugin bundles
- Attribute device checks and reuse desktop capture navigation
- Stabilize shared-chrome signatures across runtime UUID IDs

## [0.33.68] - 2026-11-01

### Changed
- regenerate plugin bundles

### Fixed
- Fix overlapping source URL ownership for exported image renditions

## [0.33.67] - 2026-11-01

### Changed
- regenerate plugin bundles
- Acquire verified smaller image renditions before budget blanking

### Fixed
- Fix portable media admission to prioritize coverage before resolution

## [0.33.66] - 2026-11-01

### Changed
- regenerate plugin bundles
- Select the host's viewport meta in the device-selection runtime

## [0.33.65] - 2026-11-01

### Changed
- regenerate plugin bundles
- Preserve static open-shadow content in portable capture
- Share the source HTTP identity across media downloads and discovery
- Retry a referenced resource once after a transient fetch failure

## [0.33.64] - 2026-11-01

### Changed
- regenerate plugin bundles
- Bound asset evidence to an 8 MiB byte budget

## [0.33.63] - 2026-11-01

### Changed
- regenerate plugin bundles

### Fixed
- Fix atom.bio discovery with shared tenant-handle scoping

## [0.33.62] - 2026-11-01

### Changed
- regenerate plugin bundles
- Exclude ported widget runtime dialogs from capture
- Align route device checks with export equivalence

## [0.33.61] - 2026-10-31

### Changed
- regenerate plugin bundles
- Export head-only social image originals without a portable rendition

## [0.33.60] - 2026-10-31

### Changed
- regenerate plugin bundles
- Stabilize redirect deadline verification for G19 gate — Refs #1090, #1034

## [0.33.59] - 2026-10-31

### Changed
- regenerate plugin bundles
- Preserve WordPress emoji runtime markers for native emoji

### Fixed
- Fix resting menu restoration for duplicate responsive panel IDs

## [0.33.58] - 2026-10-31

### Changed
- regenerate plugin bundles
- Preserve resting navigation panels in synthesized dialogs

## [0.33.57] - 2026-10-31

### Changed
- regenerate plugin bundles
- Mark pages whose WordPress runtime emoji were restored

## [0.33.56] - 2026-10-31

### Changed
- regenerate plugin bundles

### Fixed
- Fix media families with stacked WordPress rendition suffixes

## [0.33.55] - 2026-10-31

### Changed
- regenerate plugin bundles

### Fixed
- download assets at the origin's full concurrency once routes stop starting

## [0.33.54] - 2026-10-31

### Changed
- regenerate plugin bundles
- Ignore node_modules whether it is a directory or a symlink
- Retry a route whose source app crashed into its client error shell
- Place a device-only wrapper that has no default counterpart
- Cap vitest workers so browser tests stay within runner memory
- Reconcile source-selected device documents into one tree

### Fixed
- admit a route only if captured routes' assets can still be fetched
- serialize reused inline navigation panels in their resting state
- fetch one representative rendition per srcset
- skip @font-face sources no browser loads

## [0.33.53] - 2026-10-30

### Changed
- regenerate plugin bundles
- Refuse Medium's error view as route content
- Name Medium copies after their owner instead of the platform
- Treat tracking and platform referral parameters as non-identity in route keys

## [0.33.52] - 2026-10-30

### Changed
- regenerate plugin bundles

### Fixed
- export verified images that only stylesheets reference

## [0.33.51] - 2026-10-30

### Changed
- regenerate plugin bundles
- Record an SVG's declared size instead of the browser's default object size

## [0.33.50] - 2026-10-30

### Changed
- regenerate plugin bundles
- Normalize scroll, animation clock and generated IDs before reading a route

### Fixed
- serialize viewport-height-sized inline lengths as 100vh

## [0.33.49] - 2026-10-30

### Changed
- regenerate plugin bundles
- Remove Medium platform chrome and stop probing its account-gated controls
- Scope Medium author and publication captures to their owner path

### Fixed
- serialize one head title matching document.title
- follow a redirecting route's sample slot to its alias target
- resolve query renditions to their rendered rel=canonical route before the full pipeline

## [0.33.48] - 2026-10-30

### Changed
- Cover fonts served through a same-origin stylesheet proxy

## [0.33.47] - 2026-10-30

### Changed
- Record the source commit in the packed release tarball

## [0.33.46] - 2026-10-30

### Changed
- regenerate plugin bundles
- Bound post-baseline interaction phases by the route deadline

## [0.33.45] - 2026-10-30

### Changed
- regenerate plugin bundles

### Fixed
- project route admission from non-entrypoint routes, so a slow entrypoint no longer closes admission

## [0.33.44] - 2026-10-30

### Changed
- regenerate plugin bundles
- Keep verified image originals when section media shares a filename
- Keep script-built paragraph content parser-stable in captured HTML

### Fixed
- Fix lazy-load sweeps for primary inner scrollers

## [0.33.43] - 2026-10-30

### Changed
- regenerate plugin bundles
- Ship a component with differing destinations per viewport, not the page

## [0.33.42] - 2026-10-30

### Changed
- regenerate plugin bundles

### Fixed
- Fix fidelity clipping for device-document wrappers

## [0.33.41] - 2026-10-30

### Changed
- regenerate plugin bundles
- Capture paginated, searched and filtered collections as component nodes

## [0.33.40] - 2026-10-30

### Changed
- regenerate plugin bundles
- Capture carousels as v2 slideshow component nodes
- Resolve same-page fragment links without constructing URLs

### Fixed
- Fix repeated-image correspondence with document-order pairing

## [0.33.39] - 2026-10-29

### Changed
- regenerate plugin bundles
- Drop stale integrity from exported resources whose bytes were rewritten

## [0.33.38] - 2026-10-29

### Changed
- regenerate plugin bundles
- Reuse swept fluid series across a capture's routes

## [0.33.37] - 2026-10-29

### Changed
- regenerate plugin bundles
- Respect viewport URL identity in single-tree correspondence
- Stop probing a selectable set whose member opens another window

### Fixed
- match clipped text in the case text-transform renders

## [0.33.36] - 2026-10-29

### Changed
- regenerate plugin bundles
- Fetch asset originals while routes are captured

## [0.33.35] - 2026-10-29

### Changed
- regenerate plugin bundles
- Attribute third-party overlays inserted as HTML or through adjacent-node APIs

### Fixed
- Fix frozen reference readiness for unreachable lazy images

## [0.33.34] - 2026-10-29

### Changed
- regenerate plugin bundles
- Preserve locally captured assets after the acquisition deadline

## [0.33.33] - 2026-10-29

### Changed
- regenerate plugin bundles

### Fixed
- Fix social-image metadata localization during export

## [0.33.32] - 2026-10-29

### Changed
- regenerate plugin bundles
- Capture routes as an initial snapshot plus component state nodes

## [0.33.31] - 2026-10-29

### Changed
- regenerate plugin bundles
- Extend asset records to fonts, downloads and video

## [0.33.30] - 2026-10-29

### Changed
- regenerate plugin bundles
- Extend image asset records to CSS, lightbox and head references

## [0.33.29] - 2026-10-29

### Changed
- regenerate plugin bundles
- Add image asset records keyed by source resource
- Classify owned listboxes and record client-routed destinations

### Fixed
- Fix Shopify product JSON-LD on locale-prefixed routes

## [0.33.28] - 2026-10-28

### Changed
- regenerate plugin bundles

### Fixed
- Fix linked-page frontier admitting file downloads

## [0.33.27] - 2026-10-28

### Changed
- regenerate plugin bundles

### Fixed
- keep interaction probes read-only

## [0.33.26] - 2026-10-28

### Changed
- regenerate plugin bundles
- Gallery alignment reports an absent root unverified instead of timing out the route
- Gallery lightbox probe no longer follows slide links to other documents

### Fixed
- dismiss modals opened by selectable-set probes
- contain per-profile page-error storms

## [0.33.25] - 2026-10-28

### Changed
- regenerate plugin bundles

### Fixed
- Fix pointer probe clicking labels inside ARIA controls

## [0.33.24] - 2026-10-27

### Changed
- regenerate plugin bundles
- Prevent disclosure hydration from opening controlled dialogs

## [0.33.23] - 2026-10-27

### Changed
- regenerate plugin bundles
- Add routeReserveMs: a per-route downstream reserve in the capture time budget

## [0.33.22] - 2026-10-27

### Changed
- regenerate plugin bundles
- Stop a second path rewrite from blanking a CSS background

## [0.33.21] - 2026-10-27

### Changed
- regenerate plugin bundles
- Deduplicate shared device stylesheets without changing per-device cascade

## [0.33.20] - 2026-10-27

### Changed
- regenerate plugin bundles
- Publish to an existing Spacefast space

## [0.33.19] - 2026-10-27

### Changed
- regenerate plugin bundles
- Capture a local source site: caller-vouched trusted origins through the SSRF guard

### Fixed
- Fix responsive navigation resting-state capture

## [0.33.18] - 2026-10-27

### Changed
- regenerate plugin bundles

### Fixed
- Fix Wix anchor capture leaving collapsed menus open

## [0.33.17] - 2026-10-27

### Changed
- regenerate plugin bundles
- Disclosure probing survives a frozen window.open
- skip the Blog comments and engagement widget during interaction probing

## [0.33.16] - 2026-10-26

### Changed
- regenerate plugin bundles
- Keep capturing when an inert-probe component changes on its own
- Batch inert-control proofs across disjoint components

## [0.33.15] - 2026-10-26

### Changed
- regenerate plugin bundles
- Mark pointer controls with no observable click effect as inert capture evidence

## [0.33.14] - 2026-10-26

### Changed
- regenerate plugin bundles
- replay cross-route resources under RFC 9111 shared-cache semantics

## [0.33.13] - 2026-10-26

### Changed
- regenerate plugin bundles
- Record unrendered native form controls during capture

## [0.33.12] - 2026-10-26

### Changed
- regenerate plugin bundles

### Fixed
- Fix closed-select visible text in compare

## [0.33.11] - 2026-10-26

### Changed
- regenerate plugin bundles
- Rewrite body selectors for variant-only body classes onto the responsive document wrappers

## [0.33.10] - 2026-10-26

### Changed
- regenerate plugin bundles
- Rewrite same-site URL option values to captured routes

### Fixed
- Fix mixed-content stylesheet localization in HTTPS captures

## [0.33.9] - 2026-10-25

### Changed
- regenerate plugin bundles
- Carry both translation axes per band for script-placed grid items

## [0.33.8] - 2026-10-25

### Changed
- regenerate plugin bundles
- Export server-script document routes as HTML

## [0.33.7] - 2026-10-24

### Changed
- regenerate plugin bundles
- Keep populated ARIA disclosures collapsed through capture and replay them offline

## [0.33.6] - 2026-10-24

### Changed
- regenerate plugin bundles
- Hoist shared device-marked styles onto stylesheet links

## [0.33.5] - 2026-10-24

### Changed
- regenerate plugin bundles
- Compare empty containers by presence in the device-mode structure check

### Fixed
- Fix false responsive duplication of captured page islands

## [0.33.4] - 2026-10-24

### Changed
- regenerate plugin bundles
- Learn script-written, width-dependent inline min-height in the fluid sweep

## [0.33.3] - 2026-10-24

### Changed
- regenerate plugin bundles
- Bound how long a pending data request holds readiness quiet

## [0.33.2] - 2026-10-23

### Changed
- regenerate plugin bundles

### Fixed
- send a self-consistent browser identity on the wire for every source profile

## [0.33.1] - 2026-10-23

### Changed
- regenerate plugin bundles
- Drop captcha runtime widgets from captured forms

## [0.33.0] - 2026-10-23

### Added
- derive the default browser route budget from the capture deadline

### Changed
- regenerate plugin bundles

### Fixed
- calibrate memory admission on degraded routes so capture runs in parallel

## [0.32.30] - 2026-10-23

### Changed
- regenerate plugin bundles

### Fixed
- restore runtime emoji replacement images to their text

## [0.32.29] - 2026-10-23

### Changed
- regenerate plugin bundles

### Fixed
- count a password field as membership, not a login link

## [0.32.28] - 2026-10-22

### Changed
- regenerate plugin bundles
- Remove third-party runtime widgets and stabilize scroll-reveal settling

## [0.32.27] - 2026-10-22

### Changed
- regenerate plugin bundles
- Name script-served resources by their served content type
- Complete Shopify product-page ProductGroup JSON-LD

### Fixed
- reclaim custom-element hosts a removed service widget left empty

## [0.32.26] - 2026-10-22

### Changed
- regenerate plugin bundles
- Discovery leaves Jetpack image/video sitemaps out of the route inventory

## [0.32.25] - 2026-10-22

### Changed
- regenerate plugin bundles
- Negotiate like the browser when resource capture fetches images directly

## [0.32.24] - 2026-10-22

### Changed
- regenerate plugin bundles

### Fixed
- localize protocol-relative media in captured interaction states

## [0.32.23] - 2026-10-22

### Changed
- regenerate plugin bundles
- install Playwright Chromium without apt deps and cache it

### Fixed
- prune wrappers vacated by relocated dialog panels

## [0.32.22] - 2026-10-22

### Changed
- regenerate plugin bundles
- Restore the capture baseline after unproven disclosure probes

### Fixed
- remove shipping estimator service and dedicated disclosure

## [0.32.21] - 2026-10-21

### Changed
- regenerate plugin bundles
- Discovery leaves index-named attachment sitemaps out of the route inventory

## [0.32.20] - 2026-10-21

### Changed
- regenerate plugin bundles
- Discovery leaves attachment viewer URLs (?attachment_id=) out of the route inventory

## [0.32.19] - 2026-10-21

### Changed
- regenerate plugin bundles
- Sample each distinct icon glyph once per run so shared footers serialize identically

## [0.32.18] - 2026-10-21

### Changed
- regenerate plugin bundles
- drop the per-phase start lines from stderr

### Fixed
- remove provider-service chat and cart-sync widgets

## [0.32.17] - 2026-10-21

### Changed
- regenerate plugin bundles

### Fixed
- Fix metadata-only image capture and localization

## [0.32.16] - 2026-10-20

### Changed
- regenerate plugin bundles
- Restore the route after a click-disclosure member navigates, without re-clicking the group

## [0.32.15] - 2026-10-20

### Changed
- regenerate plugin bundles
- Hide stubborn overlays in place and refuse a client-error shell capture

## [0.32.14] - 2026-10-20

### Changed
- regenerate plugin bundles
- Preserve runtime Google Maps as editable iframe embeds
- Reserve a render-critical slice of the captured-resource budget so media cannot starve stylesheets and fonts

## [0.32.13] - 2026-10-20

### Changed
- regenerate plugin bundles

### Fixed
- leave rules with an invalid selector list as authored instead of aborting capture

## [0.32.12] - 2026-10-20

### Changed
- regenerate plugin bundles
- Declare importer-facing sidecar reports in the capture receipt
- Pace template grouping and HTTP acquisition through one per-origin source governor

## [0.32.11] - 2026-10-20

### Changed
- regenerate plugin bundles

### Fixed
- keep a source ready when its own media playback interrupts play()
- name binary resources served with a text MIME by their bytes

## [0.32.10] - 2026-10-19

### Changed
- regenerate plugin bundles
- Capture non-ARIA click accordions as local disclosures and report unreplayable choice groups
- Guard selectable-set region text normalization against whitespace-only changes
- Keep site-chrome toggles in their resting state during content hydration
- Bound media filenames to the 255-byte filesystem limit (fixes #898)

## [0.32.9] - 2026-10-17

### Changed
- regenerate plugin bundles
- Exclude routes whose rendered document is empty

## [0.32.8] - 2026-10-16

### Changed
- regenerate plugin bundles

### Fixed
- carry Pro Gallery horizontal strips as host-relative widths

## [0.32.7] - 2026-10-16

### Changed
- regenerate plugin bundles

### Fixed
- name the site from the title segment every captured route repeats

## [0.32.6] - 2026-10-16

### Changed
- regenerate plugin bundles
- carry declared Wix image geometry as container-relative CSS before the fluid sweep

## [0.32.5] - 2026-10-16

### Changed
- regenerate plugin bundles
- Do not count or sweep for non-pixel custom-property fluid series

## [0.32.4] - 2026-10-16

### Changed
- regenerate plugin bundles
- Name query renditions from their slug value instead of a counter

## [0.32.3] - 2026-10-16

### Changed
- regenerate plugin bundles

### Fixed
- prove slideshows whose arrows are not rendered at the capture width

## [0.32.2] - 2026-10-16

### Changed
- regenerate plugin bundles

### Fixed
- cook data-liberation-agent

## [0.32.1] - 2026-10-16

### Changed
- regenerate plugin bundles
- Let adapter-declared telemetry stop holding network quiet

## [0.32.0] - 2026-10-16

### Added
- record the source's declared generator in the capture receipt

### Changed
- regenerate plugin bundles

## [0.31.1] - 2026-10-16

### Changed
- regenerate plugin bundles
- stop re-parsing projected stylesheets in device assembly
- cut selectable-state probing that cannot change its outcome
- end per-width rest on observed viewport work instead of a fixed window
- Settle scroll reveals before an interaction visibility baseline

### Fixed
- reserve memory per route kind so routes without reference pages admit against their own working set
- keep third-party form actions and record form action rewrites

## [0.31.0] - 2026-10-15

### Added
- derive verified template-cluster routes from captured representatives
- carry blog engagement counts as receipt data and mark the frozen counters

### Changed
- regenerate plugin bundles
- skip query-only route aliases whose canonical is another inventory route
- reuse shared-chrome states whose panels render outside the landmark
- skip the Wix slideshow sweep when the server document has none
- Close navigation panels mounted while expanding collapsed content

### Fixed
- capture slideshows driven by unnamed icon controls
- abandon a stalled route at a per-route deadline
- release a drawer's scroll lock and end a landing that never starts
- Wix-owned normalization of per-request page styles for template grouping

## [0.30.2] - 2026-10-15

### Changed
- regenerate plugin bundles

### Fixed
- address Automattic/data-liberation-agent#850

## [0.30.1] - 2026-10-15

### Changed
- regenerate plugin bundles

### Fixed
- keep pinned site menus that link to a privacy policy

## [0.30.0] - 2026-10-15

### Added
- name each phase as it opens and split mislabeled ledger phases

### Changed
- regenerate plugin bundles
- resolve readiness network waits at render-affecting quiet
- probe interactions only for the per-device documents
- reuse the previous width's lazy sweep when nothing new can load
- wait on observed conditions for anchor sweeps and slide collection
- Count reclaimable memory on macOS in capture memory admission

## [0.29.5] - 2026-10-14

### Fixed
- bundle CLI runtime dependencies

## [0.29.4] - 2026-10-14

### Changed
- regenerate plugin bundles

### Fixed
- retire redundant srcset renditions before unique assets under the total budget

## [0.29.3] - 2026-10-14

### Changed
- regenerate plugin bundles
- fetch DOM render dependencies through a rolling pool

## [0.29.2] - 2026-10-14

### Changed
- regenerate plugin bundles

### Fixed
- rest fluid widths when scroll-linked chrome regrows at the top

## [0.29.1] - 2026-10-14

### Changed
- regenerate plugin bundles

### Fixed
- do not count time-budget skips against capture usability

## [0.29.0] - 2026-10-14

### Added
- log a per-route phase timing breakdown

### Changed
- regenerate plugin bundles

## [0.28.2] - 2026-10-14

### Changed
- regenerate plugin bundles
- bound default capture concurrency by machine memory when no cgroup limit applies

## [0.28.1] - 2026-10-14

### Changed
- regenerate plugin bundles
- count reclaimable page cache as available in memory admission

## [0.28.0] - 2026-10-13

### Added
- bound the website output with a total byte and file budget
- add a Framer platform adapter that removes the host badge

### Changed
- regenerate plugin bundles

## [0.27.7] - 2026-10-13

### Changed
- regenerate plugin bundles
- Stamp scroll entrances inside tab panels the capture opens

### Fixed
- restore page state flipped by a no-dialog probe click

## [0.27.6] - 2026-10-13

### Changed
- regenerate plugin bundles
- Keep video iframes in tab panel snapshots

## [0.27.5] - 2026-10-13

### Changed
- regenerate plugin bundles

### Fixed
- replay viewport entrances for content the width sweep remounted

## [0.27.4] - 2026-10-13

### Changed
- regenerate plugin bundles
- Keep ?tab= links on the captured route and record each tab's key
- Do not save analytics beacon replies as site resources

### Fixed
- retry a timed-out source document once with a longer budget

## [0.27.3] - 2026-10-13

### Changed
- regenerate plugin bundles
- sample adaptively and refine only unexplained intervals
- probe shared chrome once and reuse it on every route

## [0.27.2] - 2026-10-13

### Changed
- regenerate plugin bundles
- decide the phone capture per route

### Fixed
- report a route whose passes disagreed about a redirect as failed

## [0.27.1] - 2026-10-13

### Changed
- close the protocol-redirect fixture's unrequested sockets

## [0.27.0] - 2026-10-13

### Changed
- regenerate plugin bundles
- write only the Blocks Engine capture vocabulary and source-findings.json

## [0.26.1] - 2026-10-13

### Changed
- regenerate plugin bundles
- Record the ancestor state that shows a modal menu
- Keep a page's dialog states when a probed panel unmounts itself

## [0.26.0] - 2026-10-13

### Added
- template grouping report and template-coverage route selection

### Changed
- regenerate plugin bundles

## [0.25.0] - 2026-10-13

### Added
- record rendered glyph colour as data-dla-glyph-color
- export partial output under a capture time budget and cap exported file size

### Changed
- regenerate plugin bundles

## [0.24.0] - 2026-10-13

### Added
- carry capture findings inside the website artifact

### Changed
- regenerate plugin bundles
- exclude perpetual movers from rest and stop after a constant probe

## [0.23.3] - 2026-10-12

### Changed
- regenerate plugin bundles
- guard that capture/export throw and reject sites declare a failure class

### Fixed
- find head and body by real tags, not by text inside scripts

## [0.23.2] - 2026-10-12

### Changed
- regenerate plugin bundles

### Fixed
- do not admit state-changing action URLs as routes
- give each document hop the remaining navigation budget
- drop colliding routes, off-origin URLs and lost evidence blocks instead of failing the capture

## [0.23.1] - 2026-10-12

### Changed
- regenerate plugin bundles

### Fixed
- navigate on document readiness, not the full load event

## [0.23.0] - 2026-10-11

### Added
- bound browser capture with a shared route budget

### Changed
- regenerate plugin bundles

## [0.22.3] - 2026-10-11

### Changed
- regenerate plugin bundles

### Fixed
- count routes with saved HTML as captured and contain per-route export failures

## [0.22.2] - 2026-10-11

### Changed
- regenerate plugin bundles

### Fixed
- count real body elements and keep fluid learning from failing routes

## [0.22.1] - 2026-10-11

### Changed
- stand down when a newer merge supersedes the bundle push

## [0.22.0] - 2026-10-11

### Added
- report a usable partial-capture contract

### Changed
- regenerate plugin bundles

### Fixed
- count failed routes, not failure records

## [0.21.9] - 2026-10-11

### Changed
- regenerate plugin bundles
- normalize each route document once

### Fixed
- share bounded source document admission
- preserve disclosure hydration baselines
- complete admitted inventory beyond discovery deadlines

## [0.21.8] - 2026-10-11

### Changed
- regenerate plugin bundles
- accept desktop and mobile requests in either order
- freeze reference evidence for the entrypoint by default (route-sample option, 'all' for full parity)
- refine the tablet sweep band only on observed change
- admit routes against a per-route working set above the idle floor
- compare sampled drift routes concurrently
- bound observation settle by readiness instead of a fixed sleep
- run viewport passes concurrently

### Fixed
- restore an abandoned sweep's pose and resolve served routes once
- fetch rendered sample requests with a browser-like connection limit
- name the network cause when a source request fails
- settle a source's own same-document reload
- skip non-HTML routes before the document byte budget
- do not read image sitemap entries as page routes

## [0.21.7] - 2026-10-09

### Changed
- regenerate plugin bundles

### Fixed
- verify src-swap slot continuity

## [0.21.6] - 2026-10-09

### Changed
- regenerate plugin bundles
- resweep only when the document grew or revealed a pending image

### Fixed
- avoid retry after stage mutation

## [0.21.5] - 2026-10-09

### Changed
- regenerate plugin bundles
- remove unused design capture path

## [0.21.4] - 2026-10-09

### Changed
- regenerate plugin bundles
- prove cycles with fewer actions

## [0.21.3] - 2026-10-09

### Changed
- regenerate plugin bundles
- settle dialog content and scroll-state snapshots through settleDocument
- share baseline-owned geometry predicates
- one document readiness primitive with recorded outcomes

### Fixed
- settle gallery restore through shared readiness
- share rendered text clip accounting

## [0.21.2] - 2026-10-09

### Changed
- regenerate plugin bundles

### Fixed
- wire portable src-swap cycles

## [0.21.1] - 2026-10-09

### Changed
- regenerate plugin bundles

### Fixed
- retain observed lightboxes through bounded proof

## [0.21.0] - 2026-10-09

### Added
- record per-profile wall-clock phases in the manifest

### Changed
- regenerate plugin bundles
- record viewport failures and serialize documents through one path
- consolidate reference-cell cleanup ownership

## [0.20.17] - 2026-10-09

### Changed
- regenerate plugin bundles
- skip the responsive sweep when inline geometry is constant

## [0.20.16] - 2026-10-09

### Changed
- regenerate plugin bundles
- skip scroll-only waits when the document cannot scroll

### Fixed
- capture looping src-swap galleries

## [0.20.15] - 2026-10-09

### Changed
- consolidate expensive evidence cases

## [0.20.14] - 2026-10-09

### Changed
- regenerate plugin bundles
- observe reference cells concurrently
- avoid resweeping completed image renditions
- consolidate fluid capture sweeps
- reduce linked-frontier browser test time
- settle selectable activations on quiet and stop probing inert sets
- settle on page signals
- share Chromium across interaction suites
- consolidate browser capture suites
- share browser across replay suites
- document browser test cost guidance

### Fixed
- carry adapter route ownership through admission and export

## [0.20.13] - 2026-10-09

### Changed
- regenerate plugin bundles
- skip unreachable clipped native-lazy images in readiness waits
- rely on loading-cover wait for startup splash evidence
- bound structural indexes and release source pairs
- shard Vitest across four jobs

### Fixed
- admit route workers against observed runtime memory
- preserve descriptorless comma-bearing srcset candidates
- settle startup and sweep motion before frozen proof
- wait out textless loading covers and restore swept pose
- preserve observed native control state in baseline HTML

## [0.20.12] - 2026-10-08

### Changed
- regenerate plugin bundles

### Fixed
- expand bounded rendered linked-page frontier

## [0.20.11] - 2026-10-08

### Changed
- give the browser test job headroom past 20 minutes

## [0.20.10] - 2026-10-08

### Changed
- regenerate plugin bundles
- avoid image readiness waits for inactive alternatives

### Fixed
- freeze bounded external redirect outcomes

## [0.20.9] - 2026-10-08

### Changed
- regenerate plugin bundles

### Fixed
- close bounded linked-page fallback

## [0.20.8] - 2026-10-08

### Changed
- regenerate plugin bundles

### Fixed
- preserve Wix resting overflow navigation

## [0.20.7] - 2026-10-08

### Changed
- regenerate plugin bundles
- consolidate responsive geometry readiness

### Fixed
- derive wired panel aria-modal from observed presentation

## [0.20.6] - 2026-10-08

### Changed
- regenerate plugin bundles

### Fixed
- activate device styles from the single selection runtime
- learn runtime-written stylesheet offsets across the width sweep
- make the media exclusion auditable, and filter it before the link cap
- replay source-observed finite CSS lifecycle

## [0.20.5] - 2026-10-08

### Changed
- regenerate plugin bundles
- compare frozen cells with bounded concurrency

### Fixed
- exclude removed Lovable chrome from behavior evidence
- preserve native details resting state during hydration
- preserve source controls through popup probing

## [0.20.4] - 2026-10-08

### Changed
- regenerate plugin bundles

### Fixed
- show the default device document where the selection runtime never runs
- do not inventory linked media as routes

## [0.20.3] - 2026-10-07

### Changed
- regenerate plugin bundles

### Fixed
- keep HTTP runtime projection responsive

## [0.20.2] - 2026-10-07

### Changed
- regenerate plugin bundles

### Fixed
- exclude copied popup nodes from source trigger wiring
- preserve source device documents and profile identity
- handle removed nodes during fluid transform validation

## [0.20.1] - 2026-10-07

### Changed
- regenerate plugin bundles

### Fixed
- preserve fluid geometry across cloned source roles

## [0.20.0] - 2026-10-07

### Added
- retain source-proven CMS collection evidence
- project declared runtime regions in HTTP review

### Changed
- regenerate plugin bundles
- cover layered responsive disclosure visibility

### Fixed
- canonicalize equivalent painted inline typography

## [0.19.10] - 2026-10-07

### Changed
- regenerate plugin bundles
- Add Ghost platform detection and capture cleanup

### Fixed
- retain challenge evidence in HTTP rejection diagnostics
- preserve bounded image gallery and lightbox cycles
- preserve distinct repeated-slash source documents
- port Wix maps to Google Maps embeds and mark Wix app widgets
- mark Wix sign-in controls for the destination's login
- stop a `//path` sitemap entry from aborting the capture
- report why the source homepage was not captured
- store text/css responses under a .css name
- keep in-page helpers working when a page library patches Array
- scope Soloist routes to the customer tenant
- keep source browser locale consistent

## [0.19.9] - 2026-10-07

### Changed
- regenerate plugin bundles

### Fixed
- drop the Wix members login and keep members-only pages as placeholders

## [0.19.8] - 2026-10-06

### Changed
- regenerate plugin bundles

### Fixed
- retry crashed renderers in fresh contexts

## [0.19.7] - 2026-10-06

### Changed
- regenerate plugin bundles

### Fixed
- recover orphan CSS priority fragments

## [0.19.6] - 2026-10-06

### Changed
- regenerate plugin bundles
- isolate shared stylesheet materialization

### Fixed
- preserve linked PDFs as portable assets
- preserve dropdown ancestor state and source flow placement
- follow bounded candidate-local redirects

## [0.19.5] - 2026-10-06

### Changed
- regenerate plugin bundles
- Store shared chrome once in the canonical site tree
- isolate portable media materialization

## [0.19.4] - 2026-10-06

### Changed
- await source resize fixture transitions

## [0.19.3] - 2026-10-06

### Changed
- regenerate plugin bundles

### Fixed
- learn and preserve mobile fluid geometry
- resolve resources against rendered document base

## [0.19.2] - 2026-10-06

### Changed
- regenerate plugin bundles
- isolate capture evidence projection

## [0.19.1] - 2026-10-06

### Changed
- regenerate plugin bundles
- complete browser doubles for native timeline probes
- isolate portable resource materialization

### Fixed
- preserve resting navigation and existing panel identity
- normalize portable document relation links
- preserve native view timeline motion and responsive ranges
- recognize same-site protocol redirects
- follow extensionless sitemap index children

## [0.19.0] - 2026-10-06

### Added
- orchestrate opt-in HTTP review capture

### Changed
- regenerate plugin bundles

## [0.18.7] - 2026-10-06

### Changed
- regenerate plugin bundles

### Fixed
- probe header navigation buttons for the link panels they reveal

## [0.18.6] - 2026-10-05

### Changed
- regenerate plugin bundles
- prepare stable portable replacements once

## [0.18.5] - 2026-10-05

### Changed
- regenerate plugin bundles

### Fixed
- preserve viewport-triggered transition entrances

## [0.18.4] - 2026-10-05

### Changed
- regenerate plugin bundles
- share srcset tokenization across capture and export

### Fixed
- use local images inside captured interaction states
- capture the region of exclusive aria-pressed segmented controls
- preserve distinct query route documents

## [0.18.3] - 2026-10-05

### Changed
- regenerate plugin bundles
- collect retained media references once

### Fixed
- capture every panel of ARIA tablists that select on mousedown
- probe plain action buttons for the dialogs they open
- give selectable-set probing a 30s drive budget

## [0.18.2] - 2026-10-05

### Changed
- regenerate plugin bundles

### Fixed
- capture and replay coherent mobile viewport evidence

## [0.18.1] - 2026-10-04

### Changed
- regenerate plugin bundles
- reuse planned media content hashes
- publish website and sidecars with recovery

## [0.18.0] - 2026-10-04

### Added
- capture finite bootstrap-backed collections

### Changed
- regenerate plugin bundles

### Fixed
- replay populated disclosures with observed ancestor concealment

## [0.17.2] - 2026-10-03

### Changed
- regenerate plugin bundles

### Fixed
- reconcile named aliases in single documents

## [0.17.1] - 2026-10-02

### Changed
- regenerate plugin bundles

### Fixed
- honor receipt-proven source route aliases

## [0.17.0] - 2026-10-02

### Added
- add HTTP acquisition and observed child export

### Changed
- regenerate plugin bundles

### Fixed
- observe clipped offstage text and baseline pose

## [0.16.6] - 2026-10-02

### Changed
- regenerate plugin bundles
- Preserve learned slide transforms through responsive counterpart assembly

### Fixed
- strip app builder acquisition chrome

## [0.16.5] - 2026-10-02

### Changed
- regenerate plugin bundles

### Fixed
- preserve authored dialog trigger layout and interaction

## [0.16.4] - 2026-10-02

### Changed
- regenerate plugin bundles
- plan portable media selection once

## [0.16.3] - 2026-10-02

### Changed
- regenerate plugin bundles
- bind responsive HTML and evidence to one assembly

### Fixed
- exclude clipped accessible-only text metrics
- preserve coherent responsive source baselines

## [0.16.2] - 2026-10-02

### Changed
- regenerate plugin bundles

### Fixed
- interpret CSS dependency URLs and empty stylesheets correctly

## [0.16.1] - 2026-10-02

### Changed
- regenerate plugin bundles

### Fixed
- preserve body-class-gated mobile documents

## [0.16.0] - 2026-10-01

### Added
- add a narrow Next.js platform adapter

### Changed
- regenerate plugin bundles
- Preserve semantic headers containing nested consent notices

### Fixed
- normalize responsive named-anchor aliases

## [0.15.0] - 2026-10-01

### Added
- preserve portable native branding evidence

## [0.14.0] - 2026-10-01

### Added
- preserve portable native branding evidence

### Changed
- regenerate plugin bundles

## [0.13.5] - 2026-10-01

### Changed
- regenerate plugin bundles

### Fixed
- replay frozen source pixel density and browser identity

## [0.13.4] - 2026-10-01

### Changed
- regenerate plugin bundles

### Fixed
- preserve fractional constant typography

## [0.13.3] - 2026-10-01

### Changed
- regenerate plugin bundles

### Fixed
- reuse capture route identity for frozen readiness

## [0.13.2] - 2026-10-01

### Changed
- regenerate plugin bundles

### Fixed
- inspect unscheduled source links for outbound redirects
- preserve adjacent text shaping boundaries

## [0.13.1] - 2026-10-01

### Changed
- regenerate plugin bundles

### Fixed
- match exact image resources before perceptual hashes
- preserve responsive disclosure layout participation
- settle painted font stacks before freezing evidence

## [0.13.0] - 2026-10-01

### Added
- render a portable homepage preview

### Changed
- regenerate plugin bundles
- stop lazy sweeps at the reachable scroll bottom

### Fixed
- disambiguate authored responsive fragment targets
- preserve resting disclosures and painted text

## [0.12.0] - 2026-09-30

### Added
- verify and replay local collection search

### Changed
- regenerate plugin bundles

## [0.11.0] - 2026-09-30

### Added
- expose owned capture preview server

### Changed
- regenerate plugin bundles

### Fixed
- hydrate locally mounted disclosure panels
- cook data-liberation-agent

## [0.10.0] - 2026-09-30

### Added
- freeze capture-session references and compare adjacent stages

### Changed
- regenerate plugin bundles

## [0.9.0] - 2026-09-30

### Added
- learn editable motion, sandbox source canvas code, and promote after live verification

### Changed
- regenerate plugin bundles

## [0.8.11] - 2026-09-30

### Changed
- regenerate plugin bundles
- classify native disclosures and passive link wrappers before probing

## [0.8.10] - 2026-09-30

### Changed
- regenerate plugin bundles
- Let layered author CSS win over converted-trigger base styles
- Stop blaming the copy for the source page's exit beacons
- Keep article prose out of credit-text cleanup
- Add Substack platform detection and capture cleanup

## [0.8.9] - 2026-09-30

### Changed
- regenerate plugin bundles

### Fixed
- project mobile inline styles in equivalent documents

## [0.8.8] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- verify editable route-tab links with painted labels

## [0.8.7] - 2026-09-29

### Changed
- regenerate plugin bundles
- avoid fluid sweeps for blank editorial formatting

## [0.8.6] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- snapshot baseline before interaction probes

## [0.8.5] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- follow absolute gallery inset positions

## [0.8.4] - 2026-09-29

### Changed
- regenerate plugin bundles
- Add EmDash CMS platform detection

### Fixed
- keep a fixed layer that holds the page's content
- fail fast when a page stops responding while settling
- keep the expansion probe from loading another document
- preserve source-observed mobile route tabs
- exclude popup descendants from selectable probes
- strip freemium acquisition overlay

## [0.8.3] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- preserve blog publication evidence

## [0.8.2] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- retain fluid gallery descendants through narrow regimes

## [0.8.1] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- fit bounded desktop gallery widths

## [0.8.0] - 2026-09-29

### Added
- verify authored motion in portable HTML

### Changed
- regenerate plugin bundles

## [0.7.4] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- retain expanded-state navigation popups

## [0.7.3] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- wait for finite canvas ripple to settle

## [0.7.2] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- localize compact CSS font imports

## [0.7.1] - 2026-09-29

### Changed
- regenerate plugin bundles
- Capture linked Word downloads as portable assets
- Treat expired Wix event forms as parent-event aliases

## [0.7.0] - 2026-09-29

### Added
- verify candidate motion against source behavior

### Changed
- regenerate plugin bundles

## [0.6.14] - 2026-09-29

### Changed
- regenerate plugin bundles

### Fixed
- exclude clipped focus-only links from visible text

## [0.6.13] - 2026-09-28

### Changed
- regenerate plugin bundles

### Fixed
- wait for declared finite loading sequences

## [0.6.12] - 2026-09-28

### Changed
- regenerate plugin bundles
- isolate capture route allocation and aliases

### Fixed
- preserve desktop body-gated width rules

## [0.6.11] - 2026-09-28

### Changed
- regenerate plugin bundles
- expect browser-encoded rendition URLs

### Fixed
- surface unreproduced source motion in parity checks
- scope mobile-only classes to mobile styles
- preserve authored responsive image ratios
- encode copied asset paths for browser URLs
- probe disclosures with trusted pointer clicks
- match images through CDN transform paths
- resolve percent-encoded captured route directories
- preserve comma-bearing responsive image URLs
- recover cleanup after source document reinit
- preserve off-screen mobile drawer interactions

## [0.6.10] - 2026-09-28

### Changed
- regenerate plugin bundles

### Fixed
- place captured anchor targets inside their sections, not at page coordinates

## [0.6.9] - 2026-09-28

### Changed
- regenerate plugin bundles

### Fixed
- stabilize unreferenced shared header widget ids
- learn responsive image owner geometry

## [0.6.8] - 2026-09-28

### Changed
- regenerate plugin bundles

### Fixed
- collapse a page whose phone layout re-parents one component, and capture Wix phone anchors at rest

## [0.6.7] - 2026-09-27

### Changed
- regenerate plugin bundles

### Fixed
- canonicalize per-page component instance ids so shared chrome matches across pages

## [0.6.6] - 2026-09-27

### Changed
- regenerate plugin bundles
- Make captured image containers reflow at desktop widths

## [0.6.5] - 2026-09-26

### Changed
- regenerate plugin bundles

### Fixed
- point captured phone menu links at the phone document's section targets

## [0.6.4] - 2026-09-26

### Changed
- regenerate plugin bundles

### Fixed
- resolve each runtime anchor from the starting scroll, and mark unclickable triggers instead of aborting

## [0.6.3] - 2026-09-26

### Changed
- regenerate plugin bundles

### Fixed
- keep expand toggles collapsed in the base document

## [0.6.2] - 2026-09-26

### Changed
- regenerate plugin bundles

### Fixed
- match a viewport-switched image to its declared rendition

## [0.6.1] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- bind a density-list image src to the loaded file

## [0.6.0] - 2026-09-25

### Added
- reconcile responsive captures by element identity and project per-viewport presentation

### Changed
- regenerate plugin bundles

## [0.5.12] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- record server-redirect aliases in website/_redirects

## [0.5.11] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- keep cross-page data-anchor section links as <page>#fragment

## [0.5.10] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- compare routes with proven cleanup instead of refusing the whole capture

## [0.5.9] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- follow sampled sizes when a container percentage fails verification

## [0.5.8] - 2026-09-25

### Changed
- regenerate plugin bundles
- recognize CDN-served Squarespace sites from their page markers

### Fixed
- serve tablet widths the desktop document, not the phone capture
- never persist blob: media URLs; keep a poster for MSE video
- capture external SVG sprites referenced by <use> and keep their fragments
- store and count identical resource bytes once
- queue homepage links the sitemap omits
- keep lazy images on their localized renditions instead of the placeholder
- verify every container percentage before fluid capture writes it

## [0.5.7] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- pair slugified re-encoded images in compare

## [0.5.6] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- capture the panel a menu button reveals, keep its styles, and render in-flow menus as dropdowns
- resolve server-redirected routes to their target instead of reporting drift
- dismiss consent banners on the compare source, as capture already does

## [0.5.5] - 2026-09-25

### Changed
- regenerate plugin bundles

### Fixed
- probe role="button" menu controls for captured dialogs

## [0.5.4] - 2026-09-24

### Changed
- regenerate plugin bundles

### Fixed
- keep Shopify storefronts on their route while capturing

## [0.5.3] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- give injected disclosure base rules zero specificity

## [0.5.2] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- wait for the Wix mobile drawer to open before deciding to close it

## [0.5.1] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- omit empty custom elements that neither paint nor shape layout
- close the Wix mobile drawer after revealing its links
- hoist shared styles whose extra attributes are inert runtime identifiers
- relaunch the capture browser after a mid-run disconnect

## [0.5.0] - 2026-09-23

### Added
- compare the source against any rendered copy with candidateUrl

### Changed
- regenerate plugin bundles

## [0.4.23] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- measure only this page's own fragment anchors in compare

## [0.4.22] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- sweep source cleanup immediately before saving page HTML

## [0.4.21] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- treat all script pseudo-URL schemes as non-navigable and harden test fixtures

## [0.4.20] - 2026-09-23

### Changed
- regenerate plugin bundles

### Fixed
- learn runtime-written header offsets and keep learned rules above author CSS

## [0.4.19] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- match compared images by pixel content when their URL names drift

## [0.4.18] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- learn a rule per viewport regime when one relationship spans a breakpoint

## [0.4.17] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- keep the shorthand repair factory self-contained under minification

## [0.4.16] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- Squarespace capture fidelity (fonts, fluid text, provider chrome, compare readiness)

## [0.4.15] - 2026-09-22

### Changed
- attach the npm pack tarball to each GitHub Release

## [0.4.14] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- preserve icon-only choice transitions

## [0.4.13] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- make fidelity observations stable across serialization

## [0.4.12] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- scale video/audio capture limits with the aggregate resource budget
- preserve portable combobox interactions

## [0.4.11] - 2026-09-22

### Changed
- regenerate plugin bundles

### Fixed
- hoist repeated styles when base markup cannot change URL resolution

## [0.4.10] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- derive a redirected resource's local path and manifest key from the requested url
- settle scroll-reveal capture on documents that grow while scrolling

## [0.4.9] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- capture and localize video sources, and never drop a failed one

## [0.4.8] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- recover shorthand-with-var() declarations the live CSSOM cannot re-serialize

## [0.4.7] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- pair default-document captures by normalized URL

## [0.4.6] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- carry a source's entry-URL session through capture and media fetch
- root sitemap and robots.txt probes at the entry origin

## [0.4.5] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- remove Wix 'Powered and secured by' credits

## [0.4.4] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- Fix delayed Wix desktop anchor scrolling

## [0.4.3] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- wait for images before responsive capture

## [0.4.2] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- capture and localize linked audio files

## [0.4.1] - 2026-09-21

### Changed
- regenerate plugin bundles

### Fixed
- distinguish absent source routes from incomplete captures

## [0.4.0] - 2026-09-21

### Added
- record selectable sets that drive a shared region

### Changed
- regenerate plugin bundles only on main

### Fixed
- keep a selectable-set probe from navigating the page
- stop pager probing from clicking picture-only links off the route
- remove the "Powered and secured by Wix" footer credit
- ignore live text in the responsive document signature
- preserve distinct directory and default-document captures
- root the website export at the discovered origin, not the entry URL
- replay captured dialogs onto the captured trigger, not a label match

## [0.3.1] - 2026-09-18

### Fixed
- discover sitemap-index.xml and make incomplete captures explicit
- reclaim the space a removed provider bar reserved in custom properties
- load desktop source pages as desktop Chrome, not HeadlessChrome
- rebase relative links when captured documents move
- accept http and www variants of the entry host in sitemaps, and report rejections
- discover every same-origin homepage link with a DOM, not landmark regexes
- recognize a client-routed SPA not-found screen served as HTTP 200
- stop a client-routed SPA control from navigating capture off its route
- recognize unnamed builder chrome by structure, not vendor name
- capture interaction triggers covered at the click point
- stop treating data: and blob: URIs as unresolved dependencies

## [0.3.0] - 2026-09-17

### Added
- declare the capability vocabulary as a join contract
- measure rendered source complexity
- declare responsive content counterparts
- add bounded source assessment
- gate rendered media, type, and motion parity
- open captured dialogs from a static click
- fail when a source dialog does not open in the copy
- fail when in-page or internal nav does not resolve
- publish a liberated site to Spacefast
- liberate a site from a bare URL

### Changed
- Decide responsive collapse before viewport peeling.
- detect scroll-driven header/logo toggles
- Collapse one-document captures that only differ by hydration attributes.
- Collapse equivalent responsive captures when only runtime ids differ.
- Skip discovered routes that return HTTP 404 or 410
- Preserve mobile-only linked styles during responsive export
- Detect Lovable sites and strip the Made with Lovable badge
- wait for visible menu ancestors during capture
- preserve captured dialog root display
- Add Homeboy-managed continuous release workflow
- raise HTML document fetch ceiling above 2 MB
- Detect Wix Events ticketing as a commerce capability
- Adopt Homeboy-managed releases for version-synced manifests
- Stop concurrent PRs conflicting on the generated dist bundles
- Stop treating cleanup mutation-budget exhaustion as a capture failure
- Stop liberated copies reaching the source CDN via leftover sourcemap/canonical/provenance references
- surface Spacefast's ignored-file count instead of discarding it
- reject unparseable first arguments before the fetch layer
- Capture ARIA disclosure/accordion panels a runtime unmounts while collapsed
- Expose inspect, capture, compare and publish to embedded consumers
- preserve localized CSS backgrounds
- Strip source attribution and ads with cleanup-aware comparison
- filter sitemap page origins
- Add bounded asset source evidence
- resolve the canonical origin before filtering Wix's linked-route crawl
- don't classify store/shop category pages as products
- Recover Squarespace blog routes through bounded archive discovery
- Discover Squarespace navigation from public homepage HTML
- Verify registry-owned platform detection and adapter routing
- Remove the WordPress destination
- document intentional media control-character validation
- Preserve source JSON-LD metadata
- Hoist repeated captured styles
- Settle Wix navigation before capture
- Capture bounded Wix slideshow states
- Parse captured srcsets safely
- Preserve Wix transform media URLs
- Preserve hydrated video sources
- Preserve narrow viewport source variants
- Preserve captured CDN image formats
- Add an extensible Platform API
- Align screenshots with serialized capture state
- Peel remaining capture fixes from Studio PR 3952
- Peel remaining capture fixes from #119
- Encode whitespace in portable srcsets
- Preserve complex URLs during capture export
- Keep apostrophes in rewritten media URLs
- Land capture fixes independently of reconstruction removal
- Capture automatic dialog dismissal
- Speed up portable capture resource settling
- Bound semantic capture evidence
- Prevent root media aliases from corrupting exports
- Rescan disclosures during capture hydration
- Preserve lazy disclosure content in captures
- Keep the comma when un-pausing an animation shorthand
- Keep completion gates on restored animations
- Remove the second CLI
- Preserve bounded visual iframes in captures
- Preserve fluid geometry above mobile breakpoints
- Drive script-gated entrance animations from the scroll timeline
- Make the gate measure the whole site, and let liberation exit
- Open the comparison to contributed checks
- Make image identity survive our own localization
- Keep the Wix StripShowcase host box so the slideshow matches live geometry
- Turn Wix StripShowcase into a CSS slideshow of real images
- Give a liberated copy real same-page anchor targets
- Stop srcset placeholders from blowing the layout to 2660px
- Collapse canonical duplicate routes instead of failing export
- Drop leftover remote asset requests from a liberated copy
- Compare a liberated copy to its source at unsampled widths
- Register publish targets through a public API
- Move platform CDN knowledge behind the adapter seam
- Learn how a source sizes itself instead of freezing one width
- Make the stated contract the liberated HTML site
- decouple core from MCP
- Remove stub commands that shadow skills
- Add portable website artifact handoff
- Sync standalone DLA with the Studio implementation
- adopt @automattic/blocks-engine as reconstruct core
- resolve conflicts

### Fixed
- keep unavailable capture resources observable instead of silently blank
- wait for DOM to quiesce before snapshotting deferred SPA content
- preserve CSSOM and constructed stylesheet styles in captures
- preserve encoded capture route paths
- keep an in-flow empty footer landmark in the website export
- settle scroll-reactive chrome before the freeze
- read pager slideshow states before layout measurement
- collect every state a thumbnail picker advertises
- run recovered entrance animations in the frozen document
- omit empty @font-face src sentinels so woff/ttf can load
- collect Wix slideshows on the DOM that is about to be frozen
- hydrate Wix slideshows into view before collecting states
- strip orphaned #id CSS rules when source cleanup removes an element
- collect Wix slideshow states in every viewport
- do not treat viewport-only iframes as a second document
- preserve localized media in captured stylesheets
- avoid polynomial evidence slug regex
- avoid navigating during disclosure expansion
- wait for Wix slideshow transitions before capturing states
- serialize observed Wix slideshow states even when nav over-declares them
- collapse equivalent responsive variants, keep structural ones
- keep disclosure hydration from losing the last panel's content
- name routes that never produced HTML instead of dropping them
- keep stylesheets shared by both viewports applying at every width
- Fix Wix anchor intent capture
- attribute host-injected surfaces to the host
- resolve relative canonical metadata
- discover rendered navigation routes
- Fix SPA route discovery from rendered navigation
- recover orphaned artifacts when resuming
- allow only safe navigation URL schemes
- capture every ARIA popup trigger, not only dialogs
- shard semantic evidence artifacts
- export destination-neutral capture sidecars
- recover malformed scoped CSS
- preserve source JSON-LD as standard inert HTML
- capture mobile pages as iPhone 17
- Fix dismissal for portable captured dialogs
- preserve static capture layout
- rewrite captured dialog route links
- reveal captured dialog roots
- default fluid learning on
- cook data-liberation-agent
- keep mobile CSS when responsive bodies match
- adopt blocks-engine 0.2.2 with structured strategy on the blocks path
- Fix npm ci command

## [0.2.2] - 2026-06-19

### Fixed

- Local-site conversion preserved nested styling, classless spans, list-item
  classes, and loose body-level siblings of `<main>` that were previously
  dropped during the block conversion.

## [0.2.1] - 2026-06-19

### Added

- Local-site conversion carries HTML `<img>`/SVG assets into the theme and
  hardens carried inline `<script>`/`<style>` handling.
