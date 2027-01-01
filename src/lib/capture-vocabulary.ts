/**
 * Capture evidence vocabulary: the one table of names capture writes into the
 * exported site and its sidecars (#787 option A, part of #761).
 *
 * Blocks Engine owns this vocabulary as its producer-neutral capture-evidence
 * input contract (Automattic/blocks-engine `php-transformer/docs/contracts/
 * capture-evidence.md`, `Contract\CaptureEvidence`). Static Site Importer reads
 * names from the same namespace. Every attribute, class, id, id suffix and
 * probe token starts with `CAPTURE_EVIDENCE_PREFIX`; sidecar schemas live
 * under `CAPTURE_SCHEMA_NAMESPACE`. Classes deliberately share the attribute
 * prefix: Blocks Engine treats `blocks-engine-*` classes as its own generated
 * classes, so capture classes stay outside that namespace.
 *
 * Emitters spell the full names (many live inside runtime script and
 * stylesheet strings), or the `dataset.blocksEngineCapture<Name>` form of an
 * attribute. `capture-vocabulary.test.ts` keeps this table and the
 * source identical: every name the source spells is listed here, and every
 * name listed here is spelled by the source. See docs/contracts/capture-evidence.md.
 */
import { SIDECAR_SCHEMAS } from './diagnostics/schemas.js';

export const CAPTURE_EVIDENCE_PREFIX = 'data-blocks-engine-capture-';

/** Id suffix for a non-default document variant's copy of a shared source id: `<id>--data-blocks-engine-capture-<variant>`. */
export const CAPTURE_EVIDENCE_ID_SUFFIX = `--${ CAPTURE_EVIDENCE_PREFIX }`;

/** Sidecar schema namespace: `blocks-engine-capture/<name>/v<n>`. */
export const CAPTURE_SCHEMA_NAMESPACE = 'blocks-engine-capture/';

/**
 * Names after `CAPTURE_EVIDENCE_PREFIX`, grouped by family. Kind: `a` attribute,
 * `c` class, `i` element id, `t` probe or request token.
 */
export const CAPTURE_EVIDENCE_NAMES = {
	dialogs: {
		'menu-item': 'a', 'dialog-trigger': 'a', 'dialog-panel': 'a', 'dialog-close': 'a', 'dialog-panel-state': 'a', 'dialog-ancestor-state': 'a', 'dialog-trigger-state': 'a', 'dialog-trigger-label': 'a', 'dialog-anchor': 'a',
		'dialog-ancestor-unverified': 'a', 'dialog-css': 'a', 'existing-panel': 'a', 'observed-placement': 'a', 'resting-panel': 'a',
		dialog: 'c', dropdown: 'c', 'initial-dialog': 'c', 'generated-close': 'c',
	},
	disclosures: {
		disclosure: 'a', 'disclosure-base': 'a', 'disclosure-label': 'a', 'disclosure-runtime': 'a', 'shared-panel-runtime': 'a',
		'disclosure-open-class': 'a', 'disclosure-closed-class': 'a', 'disclosure-open-style': 'a', 'disclosure-closed-style': 'a',
		'local-disclosure': 'a', 'local-disclosure-runtime': 'a', 'exclusive-disclosures': 'a', 'hydrated-disclosure': 'a', 'inert-control': 'a',
	},
	uploads: { upload: 'a' },
	listboxAndChoices: {
		'listbox-trigger': 'a', 'listbox-panel': 'a', 'listbox-runtime': 'a', 'choice-group': 'a', 'choice-scroller': 'a', 'choice-effect': 'a', 'choice-index': 'a', 'choice-runtime': 'a',
	},
	documents: {
		'document-scope': 'a', 'device-document': 'a', 'device-style': 'a', 'device-body': 'a', 'device-selection': 'a',
		'device-visibility': 'a', 'document-unavailable': 'a', 'selected-document': 'a',
		'source-media': 'a', 'compat-mode': 'a',
		'device-only': 'a', 'device-hide': 'a', 'device-inline': 'a', 'device-class': 'a', 'device-sources': 'a', 'reconcile-node': 'a', 'reconcile-segment': 'a', 'source-selector': 'a',
		'desktop-document': 'c', 'mobile-document': 'c', 'desktop-only': 'c', 'mobile-only': 'c',
		/** Wrapper of a source's middle width-range layout, between the phone and desktop documents (#1379). */
		'middle-document': 'c',
		/** Id suffix of the mobile copy (`<id>--data-blocks-engine-capture-mobile`). */
		mobile: 'i',
		/** Id suffix of the middle copy (`<id>--data-blocks-engine-capture-middle`). */
		middle: 'i',
		/** Surrogate `<html>`/`<body>` wrappers of an inlined adapter-declared content frame. */
		'frame-html': 'c', 'frame-body': 'c',
	},
	responsive: {
		'root-class-contracts': 'a',
		'responsive-source': 'a', 'responsive-fragment': 'a', 'responsive-fragments': 'a', 'embedded-responsive': 'a', 'embedded-document': 'a',
		'anchor-fragment': 'a', 'anchor-target': 'a', 'anchor-source-id': 'a', 'svg-source-id': 'a', 'anchor-alias': 'a', 'anchor-unresolved': 'a', 'anchor-opener': 'a', 'anchor-menu': 'a',
		'scripted-link': 'a', 'scripted-link-style': 'a', action: 'a',
		'action-media': 'a', 'media-key': 'a', 'media-cover': 'a',
		/** Baseline-only stamps resolved and stripped during export. */
		'media-probe': 'a', 'media-cover-probe': 'a', 'media-player-probe': 'a',
		/** Captured `[content height, line height]` of a truncated text leaf; assembly clamps matching viewport truncations to that line count. */
		'text-lines': 'a',
		'fluid-id': 'a', 'fluid-segment': 'a', 'fluid-rules': 'a', 'fluid-sheet-rules': 'a', 'fluid-sheet-pruned': 'a', 'fluid-ignore-padding': 'a', 'fluid-stated': 'a', 'fluid-release': 'a', 'fluid-specificity': 'i', 'viewport-height': 'a', 'viewport-height-lifted': 'a', 'width-classes': 'a', 'width-class-contracts': 'a', 'width-class-rules': 'a', 'width-class-source': 'a',
		'learned-geometry': 'a', 'geometry-id': 'a', 'current-src': 'a', 'visual-iframe-src': 'a', 'visual-iframe-width': 'a', 'visual-iframe-height': 'a',
	},
	collections: {
		collection: 'a', 'collection-item': 'a', 'collection-members': 'a', 'collection-category': 'a', 'collection-category-control': 'a',
		'collection-index': 'a', 'collection-mode': 'a', 'collection-field': 'a', 'collection-empty': 'a', 'collection-status': 'a',
		'collection-runtime': 'a', 'collection-visibility': 'a', 'status-template': 'a', 'status-hide-zero': 'a',
		'no-match': 't', 'no-match-7f39b2': 't', 'no-match-2c81e4': 't', 'finite-probe': 't', 'finite-probe-7f39b2': 't', 'finite-follow-up': 't',
	},
	galleries: {
		gallery: 'a', 'gallery-direction': 'a', 'gallery-index': 'a', 'gallery-initial': 'a', 'gallery-sequence': 'a', 'gallery-slot': 'a',
		'gallery-stage': 'a', 'gallery-source': 'a', 'gallery-frame': 'a', 'gallery-image': 'a', 'gallery-full-image': 'a', 'gallery-text': 'a',
		'gallery-display': 'a', 'gallery-close': 'a', 'gallery-capture-width': 'a', 'gallery-runtime': 'a', 'gallery-visibility': 'a',
		'carousel-views': 'a', 'captured-slide': 'a', 'captured-slideshow': 'a', 'captured-slide-count': 'a', 'expected-slide-count': 'a',
		'capture-error': 'a', 'video-frame': 'a', 'session-image': 'a', 'squarespace-video': 'a', 'wix-video': 'a',
		'unsupported': 'a', 'tabs': 'a', 'component-runtime': 'a', 'initial-node': 'a', 'released-geometry': 'a', 'cancelled-link': 'a', 'initial-scroll-class': 'a', 'component-disclosure': 'a', 'component-disclosure-runtime': 'a', 'component-carousel-runtime': 'a',
		'transform-toggle': 'a', 'transform-toggle-trigger': 'a', 'transform-toggle-runtime': 'a', 'component-visibility': 'a',
		'field-reveal': 'a', 'field-reveal-trigger': 'a', 'field-reveal-runtime': 'a',
		slideshow: 'c', 'slideshow-track': 'c', 'slideshow-css': 'i', 'wix-captured-slideshow-css': 'i',
		'wix-video-player': 'c', 'wix-video-overlay': 'c', 'wix-video-css': 'i',
	},
	presentation: {
		'glyph-color': 'a', 'glyph-pending': 'a', 'glyph-probe': 'a', 'glyph-probe-candidate': 'a', 'glyph-probe-style': 'a',
		'native-control-state': 'a', 'native-control-runtime': 'a', 'native-effects': 'a', 'native-node': 'a', 'native-profile': 'a',
		'native-losses': 'a', 'native-runtime-loss': 'a', 'native-view-timeline-runtime': 'a', 'runtime-emoji': 'a',
		'runtime-state-classes': 'a', 'interaction-host': 'a', 'scroll-direction': 'a', 'original-src': 'a', 'fallback-src': 'a',
		/** Video seen playing before any interaction with no `autoplay` attribute: JSON `{muted, loop}`. */
		'self-playing': 'a',
		'viewport-entrance': 'a', 'viewport-entrances': 'a', 'viewport-entrance-loss': 'a', 'source-canvas': 'a',
		replica: 'c', 'content-desktop': 'c', 'content-mobile': 'c', 'content-mobile-inner': 'c',
	},
	platform: {
		'access-gate': 'a', 'member-login': 'a', 'author-profile': 'a', 'engagement-stats': 'a', 'comment-form': 'a', 'source-evidence': 'a', 'reclaimed-space': 'a', 'cleanup-hidden': 'a', 'constructed-stylesheet': 'a',
		'ported-embed': 'a', 'ported-text': 'a', 'unported-embed': 'a', 'squarespace-header-style': 'a', 'squarespace-fill-style': 'a', 'squarespace-fill': 'a', 'squarespace-crop-style': 'a', 'squarespace-crop': 'a', 'squarespace-text-size-style': 'a', 'squarespace-text-size': 'a', 'squarespace-header-visible': 'i', 'check-route-tab': 'a',
		'google-map-marker': 'a', 'google-map-embed': 'c', 'google-map-grayscale': 'c', 'google-map-rules': 'a',
		'runtime-owner': 'a', 'runtime-owner-script': 'a', 'runtime-owner-data': 'a',
	},
} as const;

/**
 * Name families whose tail is generated (after `CAPTURE_EVIDENCE_PREFIX`).
 * `<key>` marks the generated part.
 */
export const CAPTURE_EVIDENCE_FAMILIES = {
	'<profile>-document': 'c',
	/** Style scope of an inlined adapter-declared content frame, keyed by the iframe's node id. */
	'content-frame-<node id>': 'c',
	'responsive-<hash>': 'c',
	'responsive-class-<hash>': 'c',
	'width-class-<hash>': 'c',
	'responsive-counterpart-<n>': 'c',
	'page-<slug>': 'c',
	'shared-<hash>': 'c',
	'embedded-<digest>-<document>': 'c',
	'member-login-<provider>': 'c',
	'engagement-stats-<provider>': 'c',
	'disclosure-open-<svg attribute>': 'a',
	'disclosure-closed-<svg attribute>': 'a',
	'dialog-<n>': 'i',
	'disclosure-panel-<n>': 'i',
	'gallery-<n>': 'i',
	'probe-<uuid>': 'a',
} as const;

/**
 * Names binding an opened state's box-tree evidence inside `interaction-states.json`.
 * `reportKey` is the report's evidence table, `stateKey` a state's reference into
 * it, and `nodeIdPrefix` starts every node id stamped in state markup
 * (`state-<hash>:n<index>`), which no page document id does.
 */
export const STATE_BOX_TREE_NAMES = { reportKey: 'stateBoxTrees', stateKey: 'boxTree', nodeIdPrefix: 'state-' } as const;

/** Producer-neutral schemas shared with Blocks Engine (registered in `diagnostics/schemas.ts`). */
export const SHARED_CAPTURE_SCHEMAS: readonly string[] = SIDECAR_SCHEMAS.filter( schema => schema.startsWith( 'blocks-engine/' ) );

/** Sidecar schemas, under `CAPTURE_SCHEMA_NAMESPACE` (registered in `diagnostics/schemas.ts`). */
export const CAPTURE_SCHEMAS: readonly string[] = SIDECAR_SCHEMAS
	.filter( schema => schema.startsWith( CAPTURE_SCHEMA_NAMESPACE ) )
	.map( schema => schema.slice( CAPTURE_SCHEMA_NAMESPACE.length ) );

/**
 * sha256 of the trimmed bodies of capture runtimes a consumer recognizes by
 * identity. Blocks Engine retires the disclosure interpreter only when its
 * body hashes to `disclosure` (`CaptureEvidence::DISCLOSURE_RUNTIME_SHA256`,
 * published as php-transformer `tests/fixtures/capture-disclosure-runtime.js`;
 * contract: php-transformer docs/contracts/capture-evidence.md, "Recognized
 * capture runtimes"). `gallery` is the digest of this producer's gallery
 * helper; see docs/contracts/capture-evidence.md for its status upstream.
 */
export const CAPTURE_RUNTIME_SHA256 = {
	disclosure: '5dd2db81c39f8f39c3756df8f8588fec6fe84e4a2ea2186fdf81b019f1aa2d6e',
	gallery: '456af76323601e51d851d3a4d6fe4ff6e3989c9969562f425fd72103c5c57c6b',
} as const;
