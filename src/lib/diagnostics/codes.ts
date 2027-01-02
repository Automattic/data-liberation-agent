/**
 * Every diagnostic, finding and reason code this producer emits, grouped by
 * the stage that owns it. The serialized strings are a contract: the receipt's
 * `discoveryDiagnostics`, `diagnostics.json`, `website/source-findings.json`
 * and the template-cluster receipt carry them, and Static Site Importer and the
 * import loop read them. Never rename a code; add a new one here first.
 *
 * Emit sites type their `code` field as `DiagnosticCode` (or a subset through
 * `Registered`), so an unregistered or misspelled code fails `tsc`.
 * `SOURCE_FINDING_LOSS_CLASSES` in `source-findings.ts` maps the codes that
 * describe a lost or degraded unit.
 */

/** Discovery: sitemaps, feeds and the linked-page fallback (`extraction/sitemap.ts`). */
export type DiscoveryCode =
	/** No sitemap was found and the linked-page fallback closed the inventory. */
	| 'sitemap_absent'
	/** Attachment sitemaps were left unfetched; their entries stay out of the inventory. */
	| 'sitemap_attachment_sitemap_skipped'
	/** Attachment viewer URLs (`?attachment_id=`) were left out of the inventory. */
	| 'sitemap_attachment_skipped'
	/** A sitemap request failed. */
	| 'sitemap_fetch_failed'
	/** The site declares no usable sitemap. */
	| 'sitemap_missing'
	/** A sitemap candidate answered with a non-success HTTP status. */
	| 'sitemap_not_found'
	/** A sitemap entry was not a valid URL. */
	| 'sitemap_url_rejected'
	/** A feed added same-origin routes to the inventory. */
	| 'feed_discovered'
	/** A feed request failed. */
	| 'feed_fetch_failed'
	/** A queued linked-page fallback URL was left unvisited by its time or request budget. */
	| 'fallback_budget_omitted'
	/** A linked-page fallback fetch failed. */
	| 'fallback_fetch_omitted'
	/** Linked-page fallback summary when nothing was omitted (closed inventory). */
	| 'fallback_link_closure'
	/** Linked-page fallback summary when something was omitted (partial coverage). */
	| 'fallback_link_coverage'
	/** The linked-page fallback could not render the entry page. */
	| 'fallback_render_omitted'
	/** Linked-page occurrences dropped past the fallback's route limit. */
	| 'fallback_route_budget_omitted';

/** Route admission: scope, aliases, budgets and the linked-page frontier (`capture.ts`, `url/`, `screenshot/linked-frontier.ts`). */
export type RouteAdmissionCode =
	/** A discovered URL is off the source origin and was dropped before capture. */
	| 'route_off_origin'
	/** A route is outside the adapter-owned site route scope. */
	| 'route_outside_adapter_scope'
	/** A state-changing action URL (cart, logout, …) was excluded. */
	| 'route_excluded_action_url'
	/** A platform runtime path was excluded from routes. */
	| 'route_excluded_platform_runtime'
	| 'route_omitted_platform_page'
	/** A linked URL is not an HTML document. */
	| 'non_document_url'
	/** A route only shows one image of the page that links to it; its links open that image (`template-grouping/image-views.ts`). */
	| 'route_image_view'
	/** A route's rendered canonical points at another route; captured once there. */
	| 'route_alias_canonical'
	/** A trusted static source serves the query variant at its query-free address. */
	| 'route_alias_static_query'
	/** Server HTML is byte-identical at both addresses; captured once. */
	| 'route_alias_identical_document'
	/** A route's own script moved it to another same-site route while loading; captured once there. */
	| 'route_alias_client_redirect'
	/** A route was left uncaptured by the route budget. */
	| 'route_omitted_by_budget'
	| 'route_omitted_by_template_sampling'
	/** The linked-page frontier stopped at its page, depth or time limit. */
	| 'linked_page_budget_exhausted'
	/** A linked page's capture outcome could not be established. */
	| 'linked_page_outcome_unproven'
	/** GitHub Pages project scope could not be resolved (`hosts/github-pages.ts`). */
	| 'github_pages_scope_unavailable'
	/** A folder entry the origin's robots.txt closes was scoped to its folder (`capture/folder-entry-scope.ts`). */
	| 'route_scope_folder_entry';

/** Platform adapters' structured-content discovery (`adapters/<platform>/`). */
export type AdapterCode =
	/** Ameba Ownd: a page failed validation. */
	| 'ameba_page_rejected'
	/** Ameba Ownd: post-list enumeration stopped at its bound. */
	| 'ameba_post_list_bounded'
	/** Ameba Ownd: a post-list request failed. */
	| 'ameba_post_list_failed'
	/** Ameba Ownd: fewer posts were enumerated than the site declares. */
	| 'ameba_post_list_incomplete'
	/** Ameba Ownd: a post failed validation. */
	| 'ameba_post_rejected'
	/** BigCommerce: a blog post page failed to load. */
	| 'blog_post_failed'
	/** BigCommerce: a blog post failed validation. */
	| 'blog_post_rejected'
	/** BigCommerce: the blog sitemap failed. */
	| 'blog_sitemap_failed'
	/** BigCommerce: a category listing failed to load. */
	| 'category_listing_failed'
	/** BigCommerce: the category sitemap failed. */
	| 'category_sitemap_failed'
	/** BigCommerce: the product sitemap failed. */
	| 'product_sitemap_failed'
	/** BigCommerce: product modifiers are not carried into the product row. */
	| 'product_modifier_not_carried'
	/** BigCommerce: product options are not carried into the product row. */
	| 'product_options_not_carried'
	/** BigCommerce/Shopify: a product page failed to load. */
	| 'product_page_failed'
	/** BigCommerce/Shopify: a product failed validation. */
	| 'product_rejected'
	/** BigCommerce/Shopify: a titled product could not be represented as a row. */
	| 'product_row_omitted'
	/** Shopify: store currency is unavailable; product currency omitted. */
	| 'product_currency_unavailable'
	/** Shopify: product pagination returned no new valid products. */
	| 'product_pagination_stalled'
	/** Shopify/Squarespace: a collection page failed to load. */
	| 'collection_page_failed'
	/** Squarespace: collection enumeration stopped at its bound. */
	| 'collection_bounded'
	/** Squarespace: collection discovery failed. */
	| 'collection_discovery_failed'
	/** Squarespace: a collection item failed validation. */
	| 'collection_item_rejected'
	/** Squarespace: a collection JSON request failed. */
	| 'collection_json_failed'
	/** Squarespace: a collection page repeated an earlier one. */
	| 'collection_page_repeated'
	/** Wix: dataset coverage of a collection could not be proven complete. */
	| 'collection_dataset_coverage_unproven'
	/** Wix: collection evidence exceeded its byte bound and was dropped. */
	| 'collection_evidence_bound_exceeded'
	/** Wix: a collection field is invalid. */
	| 'collection_field_invalid'
	/** Wix: a collection's fields were truncated at their bound. */
	| 'collection_fields_truncated'
	/** Wix: the collection inventory was truncated at its bound. */
	| 'collection_inventory_truncated'
	/** Wix: a record's route could not be proven. */
	| 'collection_record_route_unproven'
	/** Wix: a record could not be proven. */
	| 'collection_record_unproven'
	/** Wix: a record value could not be proven. */
	| 'collection_record_value_unproven'
	/** Wix: a collection's records were truncated at their bound. */
	| 'collection_records_truncated'
	/** Wix: a relationship field's inventory was not observed. */
	| 'collection_relationship_inventory_unobserved'
	/** Wix: a relationship field's value was not observed. */
	| 'collection_relationship_value_unobserved'
	/** Wix: a collection schema is invalid. */
	| 'collection_schema_invalid'
	/** Wix: linked-page discovery failed. */
	| 'wix_link_discovery_failed'
	/** Wix: a sitemap request failed. */
	| 'wix_sitemap_fetch_failed'
	/** Blogger: feed enumeration stopped at its bound. */
	| 'feed_bounded'
	/** Blogger: the feed ended before its declared total. */
	| 'feed_ended_early'
	/** Blogger: a feed entry link was rejected. */
	| 'feed_link_rejected'
	/** Blogger: a feed page failed to load. */
	| 'feed_page_failed'
	/** Blogger: a feed page repeated an earlier one. */
	| 'feed_page_repeated'
	/** Blogger: feed posts are missing from the route inventory. */
	| 'feed_posts_not_in_routes'
	/** WordPress origin: runtime emoji restoration could not be proven. */
	| 'runtime_emoji_restore_failed';

/** Source navigation and readiness (`source-navigation.ts`, `screenshot/load-baseline.ts`, `source-request-governor.ts`). */
export type SourceCode =
	/** The source blocked this client; remaining routes stay pending for `--resume`. */
	| 'source_blocked_client'
	/** The source's entry page has no content to copy (error `code`). */
	| 'source_has_no_content'
	/** Requests were paced at a learned rate ceiling after throttling. */
	| 'source_rate_ceiling_learned'
	/** The load event did not fire within the navigation budget. */
	| 'source_load_incomplete'
	/** A navigation attempt timed out while the rate ceiling paced loads; retried. */
	| 'source_navigation_paced'
	/** The document arrived only on the single slow-source retry. */
	| 'source_navigation_slow'
	/** A source script navigated the delivered document; replayed as a reload. */
	| 'source_script_navigation'
	/** A content-less source document's script sent the route to another same-site page; captured as its alias. */
	| 'source_script_redirect'
	/** A source sub-frame raised a runtime error. */
	| 'source_subframe_runtime_error'
	/** Reset or throttled subresource loads remained after recovery. */
	| 'source_subresource_loss'
	/** The phone identity was redirected to a mobile site. */
	| 'source_mobile_redirect'
	/** A public shell showed no content root within the access-gate settle window. */
	| 'access_gate_shell_incomplete'
	/** Neither a content root nor an access gate appeared within the settle window. */
	| 'access_gate_unsettled'
	/** The page raised errors faster than the page-error guard allows. */
	| 'page_error_storm';

/** Browser capture of one route profile (`screenshot/`). */
export type CaptureCode =
	/** A dismissed overlay was removed from the snapshot. */
	| 'dismissed_overlay_removed'
	/** A hidden top-of-document navigation affordance was removed. */
	| 'hidden_navigation_affordance_removed'
	/** A geometry-neutral app root wrapper was unwrapped. */
	| 'app_root_unwrapped'
	/** A fixed third-party runtime widget was removed (`runtime-widgets.ts`). */
	| 'third_party_runtime_widget_removed'
	/** A third-party runtime region was kept as visual reference and marked. */
	| 'third_party_runtime_region_marked'
	/** An inert source evidence script was invalid or over its bound. */
	| 'source_evidence_unproven'
	/** An unmatched runtime stylesheet was omitted. */
	| 'runtime_stylesheet_omitted'
	/** A hidden runtime-appended body child the server document did not have was omitted. */
	| 'runtime_hidden_overlay_omitted'
	/** Media mounts were still pending when the route was serialized. */
	| 'media_mount_pending'
	/** A player's still became a video in one capture of the route but not in this one (`player-swap.ts`). */
	| 'player_video_unmounted'
	/** The saved page's main visible content is still a frame served by the source (`content-frame-decisions.ts`). */
	| 'source_hosted_content_frame'
	/** A declared owner-content iframe was left at its source address. */
	| 'embedded_document_unavailable'
	/** A declared owner-content iframe or its stylesheet could not be projected. */
	| 'content_frame_unproven'
	/** Shared chrome had not finished hydrating when serialized. */
	| 'chrome_hydration_pending'
	/** A script entrance was still fading in when the bounded script-motion wait ended. */
	| 'script_entrance_pending'
	| 'viewport_entrances_unwatched'
	| 'platform_widget_unfinished'
	/** A script the page needs did not arrive on two loads. */
	| 'source_script_lost'
	/** The box tree could not be proven for the route. */
	| 'box_tree_unproven'
	/** A box-tree viewport was dropped as inconsistent with the capture. */
	| 'box_tree_viewport_dropped'
	/** An opened panel's box-tree evidence was not proven, or did not fit its file; the state ships without it. */
	| 'interaction_box_tree_unproven'
	/** The root-class source probe could not be proven. */
	| 'root_class_source_probe_unproven'
	/** The viewport class sweep stopped at its probe or time budget. */
	| 'viewport_class_sweep_budget_exhausted'
	/** Script-written geometry was not learned, or not proven at some widths. */
	| 'fluid_geometry_unproven'
	/** Native view timelines could not be proven (block loss). */
	| 'native_timeline_unproven'
	/** A device document was incomplete and was recovered or recaptured. */
	| 'device_document_incomplete'
	/** The phone identity is sent elsewhere; the route ships desktop only. */
	| 'phone_redirect_desktop_only'
	/** A middle responsive layout had no bounded range and was not captured. */
	| 'responsive_layout_uncaptured';

/** Interaction probing (`screenshot/` probes and `static-dialogs.ts`). */
export type InteractionCode =
	/** A probing phase exceeded its budget; remaining probes were skipped. */
	| 'interaction_phase_budget_exceeded'
	/** Navigation controls were left unprobed, so routes only they reach may be missing. */
	| 'route_probe_incomplete'
	/** A platform-runtime region was excluded from probing. */
	| 'interaction_probe_region_excluded'
	/** A state-changing request was blocked during probing. */
	| 'interaction_request_blocked'
	/** A captured interaction cannot be replayed in the copy (block loss). */
	| 'interaction_unreplayable'
	/** A disclosure's baseline could not be restored (block loss). */
	| 'disclosure_unrestored'
	/** A captured interaction references a component that was not captured. */
	| 'unresolved_component_ref';

/** Template-grouping member gates: why a member did not derive (`template-clusters.json` `escalated[].gate`). */
export type TemplateGateCode =
	/** The adapter could not resolve the member's runtime media. */
	| 'runtime_media_unmapped'
	/** The member's server fingerprint is not the cluster's key. */
	| 'cluster_key_mismatch'
	/** A slot has no matching anchor in the representative's captured document. */
	| 'slot_anchor_unmapped'
	/** A slot carries scripts, handlers or embeds capture never observed. */
	| 'runtime_slot_content'
	/** A runtime-filled mount has member-keyed attributes. */
	| 'runtime_mount_member_keyed'
	/** No other member shares this member's shape. */
	| 'member_shape_unclustered';

/** Template grouping and derivation (`template-grouping/`). */
export type TemplateCode =
	| TemplateGateCode
	/** Template grouping could not run; routes were captured individually. */
	| 'template_grouping_unavailable'
	/** A route was exported from its verified template cluster. */
	| 'route_template_derived'
	/** A member escalated to browser or governed HTTP acquisition. */
	| 'route_template_escalated'
	/** A derived member's swapped media slot was never observed rendered. */
	| 'template_slot_runtime_unobserved'
	/** The cluster's verification member was not available. */
	| 'cluster_verification_missing'
	/** The derived verification member did not match its capture. */
	| 'cluster_verification_mismatch';

/** HTTP acquisition input to export (`http-export-input.ts`, `capture-export.ts`). */
export type HttpCode =
	/** An HTTP document requires a browser to render. */
	| 'http_browser_required'
	/** An HTTP document request failed. */
	| 'http_failed'
	/** A declared browser region was not observed by HTTP acquisition. */
	| 'http_browser_region_unobserved'
	/** An HTTP-acquired route's main content is still hidden by a source class-bearing hiding rule. */
	| 'http_route_content_hidden'
	/** A runtime region could not be projected into the HTTP document. */
	| 'http_runtime_projection_unresolved'
	/** A runtime region was projected into the HTTP document, unverified. */
	| 'http_runtime_region_projected'
	/** A route lacks its desktop HTTP variant. */
	| 'http_variant_missing';

/** Route outcomes recorded in the receipt (`capture-usability.ts`, `capture-export-*`). */
export type RouteOutcomeCode =
	/** The route's capture failed. */
	| 'route_capture_failed'
	/** The route's capture is pending a `--resume`. */
	| 'route_capture_pending'
	/** The capture time budget left the route uncaptured. */
	| 'route_capture_skipped_budget'
	/** The route's capture exceeded its deadline. */
	| 'route_capture_timeout'
	/** One profile of the route exceeded its deadline. */
	| 'route_profile_capture_timeout'
	/** One declared profile of the route was not captured. */
	| 'route_profile_uncaptured'
	/** The route was captured with some stages failed. */
	| 'route_capture_degraded'
	/** Export failed for the route. */
	| 'route_export_failed'
	/** The source redirected the route outside the site route scope. */
	| 'route_external_redirect'
	/** The source answered the route as absent. */
	| 'route_not_found'
	/** Two routes map to the same exported path. */
	| 'route_path_collision'
	/** The route's exported path is unsafe. */
	| 'route_path_unsafe'
	/** A source identity has no captured document. */
	| 'device_document_uncaptured'
	/** The source entrypoint was not captured (error `code`). */
	| 'entrypoint_not_captured'
	/** The entry redirects to a sign-in gate (error `code`). */
	| 'source_login_required';

/** Recorded cause of `entrypoint_not_captured`, serialized as `evidence.cause`. */
export type EntrypointNotCapturedCause =
	| 'security_service_rejection'
	| 'login_required'
	| 'sign_in_page'
	| 'http_forbidden'
	| 'http_not_found'
	| 'http_server_error'
	| 'non_html'
	| 'dns_failure'
	| 'connection_refused'
	| 'connection_dropped'
	| 'certificate_error'
	| 'timeout'
	| 'unknown';

/** Export: assets, stylesheets, forms and budgets (`capture-export*.ts`, `portable-*`, `url/form-action.ts`). */
export type ExportCode =
	/** An asset exceeds the per-file limit and was not exported. */
	| 'asset_exceeds_file_limit'
	/** An asset was dropped by the total export budget. */
	| 'asset_exceeds_total_budget'
	/** A route was dropped by the total export budget. */
	| 'route_exceeds_total_budget'
	/** A redundant media rendition was dropped by the total budget. */
	| 'redundant_rendition_dropped'
	/** A non-image captured resource could not be localized. */
	| 'asset_resource_unresolved'
	/** An image resource could not be localized. */
	| 'image_resource_unresolved'
	/** A media download failed. */
	| 'media_download_failed'
	/** A product image was omitted from the structured content index. */
	| 'product_image_omitted'
	/** A stylesheet could not be parsed and shipped as captured. */
	| 'stylesheet_unparseable'
	/** A form action pointing at the source was removed. */
	| 'form_action_removed'
	/** A form action owned by a source script handler was kept. */
	| 'form_action_source_handler';

/** Evidence projection (`capture-export-evidence.ts`). */
export type EvidenceCode =
	/** Semantic evidence for a route was omitted at its bound. */
	| 'semantic_evidence_omitted'
	/** The source's consent banner differs from the copy's. */
	| 'consent_banner_differs';

/** Frozen fidelity reference evidence (`fidelity/reference.ts`), recorded in diagnostics.json `referenceDiagnostics`. */
export type ReferenceCode =
	/** The source's security service refused a reference navigation; the cell has no frozen evidence. */
	| 'reference_source_refused';

export type DiagnosticCode =
	| DiscoveryCode
	| RouteAdmissionCode
	| AdapterCode
	| SourceCode
	| CaptureCode
	| InteractionCode
	| TemplateCode
	| HttpCode
	| RouteOutcomeCode
	| ExportCode
	| EvidenceCode
	| ReferenceCode;

/** A literal code type that fails to compile unless the code is registered. */
export type Registered< C extends DiagnosticCode > = C;
