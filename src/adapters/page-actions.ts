// src/adapters/page-actions.ts
import type { Page } from 'playwright';

/** Platform-specific preparation applied while liberating a live page. */
export interface LiberationHooks {
  /** Additional source identities, selected from the acquired primary document.
   * No profile may alias a document captured under another request identity. */
  additionalProfiles?(desktopHtml: string): readonly import('../lib/screenshot/capture-profiles.js').CaptureProfile[];
  /** Explicit acceptance widths for device-dependent sources: one list for every
   * profile, or a list per profile id (`{ desktop: […], mobile: […] }`) so each
   * is frozen only at widths a visitor's device can show. A profile left out
   * keeps the default: desktop 768/1440, phone 390, any other its own width. */
  referenceWidths?: import('../lib/screenshot/capture-profiles.js').ReferenceWidths;
  /** Source-owned selection, declared only when captured identities support it.
   * Geometry floors and unrelated CSS breakpoints are not document selection. */
  documentSelection?(documents: Readonly<Record<string, string>>): import('../lib/document-selection.js').DocumentSelection | undefined;
  /** Recognize an observed client-side navigation as a source-declared alias.
   * `destination` is a navigation the page just requested, to be judged at once;
   * without it the page may be watched for one.
   * Return only a same-origin target; uncertainty leaves the route to normal capture. */
  resolveClientRedirect?(page: Page, url: string, destination?: string): Promise<string | undefined>;
  /** Source branding rules shared by capture and comparison. */
  cleanupRules?: import('../lib/source-cleanup.js').CleanupRule[];
  /**
   * Recognize a request URL as this platform's own telemetry: an endpoint whose
   * response never reaches the rendered document. Readiness waits then do not
   * hold for it while it is pending. Declare only endpoints known to be
   * telemetry; anything uncertain must keep holding.
   */
  telemetryRequest?(url: string): boolean;
  /**
   * Platform-runtime regions interaction probing (dialogs, selectable sets,
   * typed search) never drives: widgets whose states only the platform runtime
   * can serve, so a copy cannot carry them. Their resting markup and
   * screenshots are captured as usual; capture records each skipped region as
   * a profile diagnostic. Recognize them from stable platform markers only.
   */
  probeExclusions?: readonly import('../lib/screenshot/probe-exclusions.js').ProbeExclusion[];
  /**
   * Opaque platform-owned runtime islands for template derivation. Their server
   * shells must map to the capture and member through the existing slot anchors.
   * Captured markup is retained; undeclared content and verification stay strict.
   */
  runtimeWidgetSelectors?: readonly string[];
  /** CSS selectors for iframes that contain the site's own authored content and
   * cannot be copied whole, because they load files relative to themselves.
   * Capture snapshots these documents in place; leave third-party embeds undeclared. */
  contentFrameSelectors?: readonly string[];
  /** Recognize parsed iframe URLs holding site-authored HTML, not third-party embeds.
   * Capture copies the served document whole, so its scripts keep working. */
  isEmbeddedDocument?(url: URL, pageUrl: URL): boolean;
  /** Platform engagement cleanup (see `lib/engagement-stats.ts`): capture and
   * the frozen reference empty per-post counters and omit account-only controls. */
  engagementStats?: import('../lib/engagement-stats.js').EngagementStats;
  /** CSS selectors removed from the DOM before portable artifacts are produced. */
  removeSelectors?: string[];
  /** Confirm a platform-owned route from its own served HTML before admission.
   * `candidate` only limits probes; it is never evidence for omission. */
  routeOmission?: {
    candidate(url: URL): boolean;
    inspect(html: string, url: string): { reason: string; relatedUrls?: string[] } | undefined;
  };
  /** Acquire a platform-declared virtual route under its requested URL.
   * Return undefined for ordinary server routes. The returned HTML must retain
   * the source asset base; capture still applies normal navigation safeguards. */
  loadDocument?(page: Page, url: string, timeoutMs: number): Promise<{
    html: string;
    headers: Record<string, string>;
  } | undefined>;
  /** Register document-start instrumentation before navigation/capture scrolling. */
  initScript?(page: Page): Promise<void>;
  /** Imperative escape hatch (wait-for-app, conditional removal). Runs AFTER
   *  removeSelectors, at the capture viewport; do not resize the source.
   *  Best-effort: a throw is swallowed and liberation continues. */
  prepare?(page: Page, ctx: LiberationContext): Promise<void>;
  /**
   * Read what `prepare` established on a page it already prepared, so a later
   * load of the same document under the same profile can reuse it instead of
   * re-deriving it. Reference observation reads the route's capture page once
   * and hands the result to every width it freezes as
   * `LiberationContext.preparation`. Return only results that belong to the
   * document, never ones that depend on the viewport; undefined declines
   * reuse. Best-effort: a throw declines reuse.
   */
  readPreparation?(page: Page): Promise<unknown>;
  /**
   * Runs immediately before fluid learning, after source evidence was observed.
   * Replace runtime-written geometry whose relationship the platform declares
   * with that relationship as CSS, and stop the runtime rewriting it, so the
   * width sweep neither samples nor freezes it. Only declare what is proven
   * equivalent at the capture width. Best-effort: a throw is swallowed.
   */
  beforeFluid?(page: Page, ctx: LiberationContext): Promise<void>;
  /**
   * Runs before the baseline HTML snapshot and any viewport probes.
   * Use this to prepare the DOM that will be frozen, without resizing it.
   * Best-effort: a throw is swallowed and liberation continues.
   */
  beforeSerialize?(page: Page, ctx: LiberationContext): Promise<void>;
  /**
   * Collect the image variants this platform's runtime swapped in at the
   * current viewport, as {stable media id → variant URL}.
   *
   * Platforms serve per-viewport crops from their own CDNs under their own URL
   * shapes, so recognising them is adapter knowledge. The capture path only
   * knows that a source may have viewport-specific variants worth recording;
   * it must not know what any particular CDN looks like.
   *
   * Best-effort: a throw is swallowed and liberation continues.
   */
  responsiveImages?(page: Page, ctx: LiberationContext): Promise<Record<string, string>>;
  /**
   * Rewrite a serialized HTML artifact (page HTML or a captured dialog) before
   * it is stored. Runs on the frozen string only, never on the live page, so
   * the platform runtime keeps working for later probes. Use it for
   * platform-owned identifiers that vary per route but carry no meaning in a
   * static copy. Must be deterministic and keep markup and in-document CSS
   * paired. Markup captured from a page (an opened dialog) comes with that
   * page's raw `document`, and must take the names the document gets.
   */
  canonicalizeHtml?(html: string, document?: string): string;
  /** Normalize a frozen route document before responsive assembly compares it with other devices. */
  normalizeExportDocument?(html: string): string;
  /** Resolve derived runtime media from the member's memoized light render.
   * Undefined declines the member; capture verification remains unchanged. */
  rewriteDerivedMedia?(input: {
    memberServerHtml: string;
    memberRenderedHtml?: string;
    derivedHtml: string;
  }): string | undefined;
  /**
   * Selectors that identify this platform's client-error shell: the document
   * its client runtime swaps in when the app crashes (for Next.js App Router,
   * `html#__next_error__`). Capture checks each page's serialized HTML against
   * them and refuses to persist a match, reporting the route as failed instead
   * of saving the error shell as page content. Declare only selectors proven
   * to be crash shells; absent or empty checks nothing.
   */
  clientErrorShellSelectors?: string[];
  /**
   * A source runtime that replaces emoji text with images in the live DOM.
   * Capture restores them to text before serialization and the runtime writes
   * its `declaration` on `<html>` as `data-blocks-engine-capture-runtime-emoji`;
   * compare canonicalizes the source the same way only when the captured
   * website carries that declaration. The default adapter supplies WordPress's.
   */
  runtimeEmoji?: RuntimeEmojiHooks;
  /**
   * Names the source component an element belongs to, for pixel-region failure
   * attribution in compare (`core/cover` on a WordPress origin). Absent, a
   * region is attributed to its owning tag name.
   */
  regionLabel?: RegionLabelSource;
}

/** See `LiberationHooks.runtimeEmoji`. Restoration is best-effort and reports losses as diagnostics. */
export interface RuntimeEmojiHooks {
  /** Portable `data-blocks-engine-capture-runtime-emoji` value this runtime writes. */
  declaration: string;
  /** Restore runtime replacement images in the live page to their authored text. */
  restore(page: Page): Promise<import('../lib/screenshot/manifest-queue.js').ProfileDiagnostic[]>;
  /** URLs of the replacement images still in the live page, read before `restore`. */
  replacementImageUrls(page: Page): Promise<string[]>;
}

/**
 * A self-contained factory source. `new Function('return (' + factorySrc + ')')()()`
 * builds `(classTokens: string[]) => string | undefined` in the page; it may not
 * reach module-level names.
 */
export interface RegionLabelSource {
  factorySrc: string;
}

export interface LiberationContext {
  url: string;
  viewport: string;
  /**
   * The route document exactly as the server sent it, before any script ran.
   * Undefined when the body could not be read. A platform runtime can remove
   * server-rendered markup until it is in view, so this is the evidence of
   * what the page declares, independent of what is mounted right now.
   */
  serverHtml?: string;
  /**
   * What `readPreparation` read from an already-prepared page holding this
   * document under this profile. `prepare` confirms each part against the live
   * document before reusing it and derives whatever it cannot confirm.
   */
  preparation?: unknown;
  /**
   * `prepare` calls this when a widget the platform renders itself did not
   * finish loading within its wait. The caller loads the page once more before
   * it accepts the unfinished widget as what the source shows.
   */
  unfinished?: ( widget: string ) => void;
}
