/**
 * Sidecar schema registry: the one place each serialized `schema` version
 * string is spelled. Writers stamp these constants and readers compare against
 * them; the values are a contract read by Blocks Engine, Static Site Importer
 * and the import loop, so they never change in place — a new shape gets a new
 * version string here.
 *
 * `capture-vocabulary.ts` derives its published `CAPTURE_SCHEMAS` and
 * `SHARED_CAPTURE_SCHEMAS` lists from this registry, and
 * `capture-vocabulary.test.ts` checks that every schema spelled under `src/`
 * and `scripts/` is registered here.
 */

// ---- Capture sidecars (`blocks-engine-capture/<name>/v<n>`) ----

/** `website/asset-evidence.json`: bounded source asset references. */
export const ASSET_EVIDENCE_SCHEMA = 'blocks-engine-capture/asset-evidence/v1';
/** Per-route behavior model projected from observed source behavior. */
export const BEHAVIOR_MODEL_SCHEMA = 'blocks-engine-capture/behavior-model/v1';
/** `compare/` candidate motion observations. */
export const CANDIDATE_MOTION_SCHEMA = 'blocks-engine-capture/candidate-motion/v1';
/** `diagnostics.json` next to `website/`. */
export const CAPTURE_DIAGNOSTICS_SCHEMA = 'blocks-engine-capture/capture-diagnostics/v1';
/** `capture-receipt.json`: the run's receipt. */
export const CAPTURE_RECEIPT_SCHEMA = 'blocks-engine-capture/capture-receipt/v1';
/** Captured interaction states, current version. */
export const CAPTURED_INTERACTIONS_SCHEMA = 'blocks-engine-capture/captured-interactions/v3';
/** Captured scroll states sidecar in `website/`. */
export const CAPTURED_SCROLL_STATES_SCHEMA = 'blocks-engine-capture/captured-scroll-states/v1';
/** Indexed semantic evidence shards. */
export const INDEXED_SEMANTIC_EVIDENCE_SCHEMA = 'blocks-engine-capture/captured-semantic-evidence/v2';
/** Observed finite-collection status template. */
export const COLLECTION_STATUS_SCHEMA = 'blocks-engine-capture/collection-status/v1';
/** `compare/overlay-evidence.json`: overlays dismissed on each side. */
export const COMPARE_OVERLAYS_SCHEMA = 'blocks-engine-capture/compare-overlays/v1';
/** Embedded-document acquisition receipt. */
export const EMBEDDED_DOCUMENTS_SCHEMA = 'blocks-engine-capture/embedded-documents/v1';
/** Engagement-stats provider evidence. */
export const ENGAGEMENT_STATS_SCHEMA = 'blocks-engine-capture/engagement-stats/v1';
/** Export publication journal / lock. */
export const EXPORT_PUBLICATION_LOCK_SCHEMA = 'blocks-engine-capture/export-publication-lock/v1';
/** `fidelity-reference.json`: frozen reference cells. */
export const FIDELITY_REFERENCE_SCHEMA = 'blocks-engine-capture/fidelity-reference/v1';
/** Finite collection bootstrap evidence. */
export const FINITE_BOOTSTRAP_SCHEMA = 'blocks-engine-capture/finite-bootstrap/v1';
/** HTTP acquisition receipt. */
export const HTTP_ACQUISITION_SCHEMA = 'blocks-engine-capture/http-acquisition/v1';
/** Interaction states recorded by capture, current version. */
export const INTERACTION_STATES_SCHEMA = 'blocks-engine-capture/interaction-states/v2';
/** Interaction states recorded before v2; still read. */
export const LEGACY_INTERACTION_STATES_SCHEMA = 'blocks-engine-capture/interaction-states/v1';
/** Per-route layout-geometry capture. */
export const LAYOUT_GEOMETRY_CAPTURE_SCHEMA = 'blocks-engine-capture/layout-geometry-capture/v1';
/** Learned motion declarations. */
export const LEARNED_MOTION_SCHEMA = 'blocks-engine-capture/learned-motion/v1';
/** Native view-timeline capture. */
export const NATIVE_VIEW_TIMELINES_SCHEMA = 'blocks-engine-capture/native-view-timelines/v1';
/** Portable motion projection. */
export const PORTABLE_MOTION_SCHEMA = 'blocks-engine-capture/portable-motion/v1';
/** `reference-stage.json`: deferred reference handoff. */
export const REFERENCE_STAGE_SCHEMA = 'blocks-engine-capture/reference-stage/v1';
/** `runtime-observations.json` from HTTP runtime observation. */
export const RUNTIME_OBSERVATIONS_SCHEMA = 'blocks-engine-capture/runtime-observations/v1';
/** Third-party runtime-owned regions marked in exported pages. */
export const RUNTIME_OWNED_REGIONS_SCHEMA = 'blocks-engine-capture/runtime-owned-regions/v1';
/** Runtime regions observed by a bounded browser render. */
export const RUNTIME_REGIONS_SCHEMA = 'blocks-engine-capture/runtime-regions/v1';
/** Per-route scroll states. */
export const SCROLL_STATES_SCHEMA = 'blocks-engine-capture/scroll-states/v1';
/** Shopify HTTP proof report; written by `scripts/report-shopify-runtime-proof.mjs`. */
export const SHOPIFY_HTTP_PROOF_SCHEMA = 'blocks-engine-capture/shopify-http-proof/v4';
/** Observed source behavior. */
export const SOURCE_BEHAVIOR_SCHEMA = 'blocks-engine-capture/source-behavior/v1';
/** Source behavior discovery report. */
export const SOURCE_BEHAVIOR_REPORT_SCHEMA = 'blocks-engine-capture/source-behavior-report/v1';
/** `inspect` capability vocabulary. */
export const SOURCE_CAPABILITY_VOCABULARY = 'blocks-engine-capture/source-capability-vocabulary/v2';
/** Source cleanup policy and coverage. */
export const CLEANUP_SCHEMA = 'blocks-engine-capture/source-cleanup/v10';
/** `source-interactivity.json`. */
export const SOURCE_INTERACTIVITY_SCHEMA = 'blocks-engine-capture/source-interactivity/v1';
/** Source navigation outcome (external redirects). */
export const SOURCE_OUTCOME_SCHEMA = 'blocks-engine-capture/source-outcome/v1';
/** `source-profile.json`. */
export const SOURCE_PROFILE_SCHEMA = 'blocks-engine-capture/source-profile/v1';

// ---- Producer-neutral schemas shared with Blocks Engine (`blocks-engine/<name>/v<n>`) ----

/** Box tree captured in the browser. */
export const BOX_TREE_SCHEMA = 'blocks-engine/box-tree/v2';
/**
 * Box tree projected by export: every exported sidecar is the captured v2 tree with each distinct `used_styles`
 * object stored once in a top-level `styles` list, and every node and pseudo observation's
 * `used_styles` replaced by its index there. Long pages repeat few distinct style sets, so
 * this keeps their evidence well under the importer's per-file limit. Readers expand it
 * back to v2; one that predates it rejects the sidecar with a warning and converts without
 * evidence. Capture's own `box-tree/` sidecars stay v2.
 */
export const EXPORT_BOX_TREE_SCHEMA = 'blocks-engine/box-tree/v3';
/**
 * The rule match table a box-tree sidecar (v2 and v3) may carry as `rule_matches`: for each
 * author style rule, the node IDs its selectors matched in the capture browser at each
 * captured viewport. Optional and additive, so box-tree readers that predate it ignore it.
 * See `docs/box-tree-v2-validation.md`.
 */
export const RULE_MATCH_SCHEMA = 'blocks-engine/rule-matches/v1';
/** Layout-geometry proof. */
export const LAYOUT_GEOMETRY_PROOF_SCHEMA = 'blocks-engine/layout-geometry-proof/v1';

// ---- Static Site Importer input contract ----

/** Consent banner presentation. */
export const CONSENT_BANNER_SCHEMA = 'static-site-importer/consent-banner/v1';
/** `website/source-findings.json`. */
export const SOURCE_FINDINGS_SCHEMA = 'static-site-importer/source-findings/v1';

// ---- This producer's own state files ----

/** Content index. */
export const CONTENT_INDEX_SCHEMA = 'data-liberation-agent/content-index/v1';
/** `media-stubs.json` media queue. */
export const MEDIA_QUEUE_SCHEMA = 'data-liberation-agent/media-queue/v1';
/** One reusable source observation in a `compare --source-observations` directory. */
export const SOURCE_OBSERVATION_SCHEMA = 'data-liberation-agent/source-observation/v1';
/** `template-clusters.json` receipt. */
export const TEMPLATE_CLUSTERS_SCHEMA = 'data-liberation-agent/template-clusters/v1';
/** Template-group fingerprints. */
export const TEMPLATE_GROUPS_SCHEMA = 'data-liberation-agent/template-groups/v1';

// ---- Source data ----

/** Platform collections extracted from the source (Wix). */
export const SOURCE_COLLECTIONS_SCHEMA = 'source/collections/v1';
/** `commerce-catalog.json` beside the receipt: the products the source sells (Static Site Importer commerce scorecard). */
export const COMMERCE_CATALOG_SCHEMA = 'data-liberation/commerce-catalog/v1';

/** Every registered sidecar schema. */
export const SIDECAR_SCHEMAS = [
	ASSET_EVIDENCE_SCHEMA, BEHAVIOR_MODEL_SCHEMA, CANDIDATE_MOTION_SCHEMA, CAPTURE_DIAGNOSTICS_SCHEMA, CAPTURE_RECEIPT_SCHEMA,
	CAPTURED_INTERACTIONS_SCHEMA, CAPTURED_SCROLL_STATES_SCHEMA, INDEXED_SEMANTIC_EVIDENCE_SCHEMA, COLLECTION_STATUS_SCHEMA,
	COMPARE_OVERLAYS_SCHEMA, EMBEDDED_DOCUMENTS_SCHEMA, ENGAGEMENT_STATS_SCHEMA, EXPORT_PUBLICATION_LOCK_SCHEMA,
	FIDELITY_REFERENCE_SCHEMA, FINITE_BOOTSTRAP_SCHEMA, HTTP_ACQUISITION_SCHEMA, INTERACTION_STATES_SCHEMA,
	LEGACY_INTERACTION_STATES_SCHEMA, LAYOUT_GEOMETRY_CAPTURE_SCHEMA, LEARNED_MOTION_SCHEMA, NATIVE_VIEW_TIMELINES_SCHEMA,
	PORTABLE_MOTION_SCHEMA, REFERENCE_STAGE_SCHEMA, RUNTIME_OBSERVATIONS_SCHEMA, RUNTIME_OWNED_REGIONS_SCHEMA,
	RUNTIME_REGIONS_SCHEMA, SCROLL_STATES_SCHEMA, SHOPIFY_HTTP_PROOF_SCHEMA, SOURCE_BEHAVIOR_SCHEMA,
	SOURCE_BEHAVIOR_REPORT_SCHEMA, SOURCE_CAPABILITY_VOCABULARY, CLEANUP_SCHEMA, SOURCE_INTERACTIVITY_SCHEMA,
	SOURCE_OUTCOME_SCHEMA, SOURCE_PROFILE_SCHEMA,
	BOX_TREE_SCHEMA, EXPORT_BOX_TREE_SCHEMA, RULE_MATCH_SCHEMA, LAYOUT_GEOMETRY_PROOF_SCHEMA,
	CONSENT_BANNER_SCHEMA, SOURCE_FINDINGS_SCHEMA,
	CONTENT_INDEX_SCHEMA, MEDIA_QUEUE_SCHEMA, SOURCE_OBSERVATION_SCHEMA, TEMPLATE_CLUSTERS_SCHEMA, TEMPLATE_GROUPS_SCHEMA,
	SOURCE_COLLECTIONS_SCHEMA, COMMERCE_CATALOG_SCHEMA,
] as const;

export type SidecarSchema = typeof SIDECAR_SCHEMAS[ number ];
