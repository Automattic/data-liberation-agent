import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
// src/lib/replicate/section-extract.ts
//
// Two extraction paths, two fidelity levels:
//
//   extractSignature(url, html)      — CHEAP. cheerio over saved HTML, no browser.
//                                      Only structural hints (tag, class names).
//                                      Under-classifies page-builder DOM (Wix/Squarespace
//                                      wrap everything in style-less divs) → most sections
//                                      come back 'static'. Used for clustering.
//
//   extractFull(page, mediaMap)      — FIDELITY. Playwright + getComputedStyle + geometry.
//                                      Ports wp-clone's extract.js section-detect + the
//                                      extract-section.js computed-style walk, then runs the
//                                      interaction-model classifier (section-mapping.md) over
//                                      real layout features. Returns one SectionSpec per
//                                      detected section. This is what beats the cheap pass.
//
// The interaction-model classifier itself (classifySection) is a PURE function over a
// SectionFeatures descriptor so it can be unit-tested without a browser. extractFull builds
// those descriptors in Node from computed-style + geometry facts that in-page collectors
// return (section-extract-facts.ts → section-extract-decisions.ts), then classifies.
//
// Classify decision tree (cheap path, extractSignature):
//
//   landmark element
//       ├─ heading + button-like      → 'cover-with-headline'
//       ├─ ≥3 children w/ class 'col' → 'columns'
//       ├─ ≥4 <img>, low text         → 'gallery'
//       └─ default                    → 'static'

import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
// Aliased so the bare DOM `Element` global stays available inside the
// page.evaluate closure (which runs in the browser). The cheerio path uses
// DomElement; the Playwright path uses the lib.dom Element.
import type { Element as DomElement } from 'domhandler';
import type { JSHandle, Page } from 'playwright';
import type { PageSignature, SectionSignature } from './page-signature.js';
import { extractReviewsFromHtml, type ExtractedReview } from './review-extract.js';
import { extractFaqsFromHtml, type ExtractedFaq } from './faq-extract.js';
import { buildSelector, type SelectorParts } from './section-selector.js';
import { launchChromium } from '../browser-kit/index.js';
import { waitForStable, triggerLazyLoad } from '../screenshot/page-helpers.js';
import {
  assembleRawSection,
  chooseSectionBands,
  evaluationBudget,
  pageBackgroundGradient,
  pickGridHost,
  type PageFacts,
  type RawButton,
  type RawCell,
  type RawSection,
} from './section-extract-decisions.js';
import {
  collectGridHostCandidates,
  collectPageFacts,
  collectSectionCandidates,
  collectSectionControls,
  collectSectionGrid,
  collectSectionMarkup,
  collectSectionMedia,
  collectSectionStyle,
  collectSectionText,
  createSectionProbe,
  type SectionProbe,
} from './section-extract-facts.js';
import { enforceSameOrigin } from '../screenshot/same-origin.js';

const LANDMARK_SELECTOR = 'section, header, footer, nav, main, article';

// ---------------------------------------------------------------------------
// Interaction models — the closed set enumerated by spec-files.md.
// ---------------------------------------------------------------------------

export type InteractionModel =
  | 'static'
  | 'cover-with-headline'
  | 'animated-cover'
  | 'media-text'
  | 'columns'
  | 'gallery'
  | 'logo-strip'
  | 'testimonial'
  | 'cta'
  | 'blog-card-grid'
  | 'project-card-grid'
  | 'price-list'
  // Repeated storefront product cards: each card has an image + title + PRICE
  // (and usually an Add-to-Cart CTA). Distinct from project-card-grid (no
  // price) and price-list (no per-card image). Common on Shopify/Replo
  // "shop our products" / "Sleep essentials" rows.
  | 'product-card-row'
  // Repeated review/testimonial columns, each with a star rating + a quote +
  // an attribution (name). Distinct from the single-quote `testimonial`.
  | 'review-grid'
  // App-download block: a heading + copy beside app-store / google-play badge
  // images (and often a phone/app screenshot).
  | 'app-download'
  | 'color-block-grid'
  | 'marquee-strip'
  | 'horizontal-showcase'
  | 'footer'
  | 'nav';

// ---------------------------------------------------------------------------
// SectionFeatures — the geometry + computed-style descriptor the classifier
// reasons over. Built by assembleRawSection (extractFull) OR by hand (tests).
// Keep this PLAIN so unit tests can construct synthetic inputs without a browser.
// ---------------------------------------------------------------------------

export interface SectionChildFeature {
  /** Direct-child grouping bucket — used to detect repeated card/column units. */
  headingCount: number;
  paragraphCount: number;
  imageCount: number;
  buttonCount: number;
  /** Smallest font-size (px) of any own-text node in this child (byline detection). */
  minFontSizePx: number;
  /** Does any own-text node contain a currency symbol? (price-list marker) */
  hasCurrency: boolean;
  /** Does this card carry a star rating (glyphs/SVGs/aria/text)? (review-grid marker) */
  hasStarRating?: boolean;
  /** Does this card carry a quote / cite / review attribution? (review-grid marker) */
  hasQuote?: boolean;
}

export interface SectionFeatures {
  tag: string;
  /** Section role hint from semantic tag / ARIA (banner/contentinfo/navigation). */
  roleHint: 'banner' | 'contentinfo' | 'navigation' | null;
  /** Y band. */
  top: number;
  height: number;
  width: number;
  /** Section occupies ~the first viewport and is tall (hero candidate). */
  isAboveFold: boolean;
  /** height / viewportHeight ratio. */
  viewportRatio: number;
  /** Headings (h1-h6 or large styled text) count. */
  headingCount: number;
  /** Largest heading font-size px in the section. */
  maxHeadingPx: number;
  paragraphCount: number;
  /** Foreground <img> count. */
  imageCount: number;
  /** Background-image url count on the wrapper/descendants. */
  bgImageCount: number;
  videoCount: number;
  /** Inline svg count (logos/icons arrive as svg on page builders). */
  svgCount: number;
  buttonCount: number;
  /** <blockquote> / role=quote / <cite> present. */
  hasQuote: boolean;
  /** Total visible text length in the section. */
  textLength: number;
  /** Section base background brightness 0-255 (luma). */
  backgroundBrightness: number;
  /** Wrapper background-image is a gradient. */
  hasGradient: boolean;
  /** Repeated direct-child units (card grid / columns / price rows). */
  repeatedChildren: SectionChildFeature[];
  /** A scrolling / marquee / carousel motion signal is present. */
  motionSignals: string[];
  /** Average image aspect (w/h) across foreground images, or 0. */
  avgImageAspect: number;
  /**
   * Section carries a star-rating signal — repeated star glyphs/SVGs, a
   * `★`/`⭐` run, an `out of 5`/`N reviews` text pattern, or rating-class
   * markup. Drives review-grid detection (Replo/Okendo/Junip review widgets).
   */
  hasStarRating?: boolean;
  /**
   * Section references an app-store / google-play badge image (download block).
   * Detected from image alt/src/filename matching store-badge markers.
   */
  hasStoreBadge?: boolean;
}

// ---------------------------------------------------------------------------
// The classifier. Pure function. Mirrors the heuristics embedded in
// references/section-mapping.md (the "Classification heuristic (step 3)" notes
// per template) plus the spec-files.md interaction-model enumeration.
//
// Order matters: more specific models are tested before generic fallbacks so
// e.g. a price-list row of {heading + button + $} isn't swallowed by 'columns'.
// ---------------------------------------------------------------------------

export function classifySection(f: SectionFeatures): InteractionModel {
  // --- structural roles first (nav / footer) -------------------------------
  if (f.tag === 'nav' || f.roleHint === 'navigation') return 'nav';
  if (f.tag === 'footer' || f.roleHint === 'contentinfo') return 'footer';

  const cards = f.repeatedChildren;
  const cardCount = cards.length;

  // --- marquee / horizontal showcase (motion-driven) -----------------------
  // marquee-strip ONLY when the spec's motion profile is a moving strip.
  const hasMarquee = f.motionSignals.includes('marquee-like');
  const hasCarousel = f.motionSignals.includes('carousel-like');
  if (hasMarquee && f.imageCount + f.svgCount >= 2 && f.textLength < 400) {
    return 'marquee-strip';
  }

  // --- review-grid ---------------------------------------------------------
  // 2+ repeated review columns, each with a star rating AND a quote/attribution.
  // Distinct from the single-quote `testimonial` (one block). Tested before
  // product-card-row and the card grids so a star+quote column isn't swallowed.
  const reviewCards = cards.filter((c) => c.hasStarRating && (c.hasQuote || c.paragraphCount >= 1));
  if (
    (reviewCards.length >= 2 && reviewCards.length >= cardCount - 1) ||
    // Section-level signal when the grid host isn't split into per-card units
    // (some review widgets render a flat list): star rating + quote + short-ish.
    (f.hasStarRating && f.hasQuote && f.imageCount <= cardCount + 1)
  ) {
    return 'review-grid';
  }

  // --- product-card-row ----------------------------------------------------
  // 2+ repeated storefront cards, each with an IMAGE + a title + a PRICE. The
  // Add-to-Cart CTA is common but not required (some cards link the whole tile).
  // Distinct from price-list (those have no per-card image) and project-card-
  // grid (no price). Tested before project/blog grids so the price semantics win.
  const productCards = cards.filter(
    (c) => c.imageCount >= 1 && c.hasCurrency && c.headingCount + c.paragraphCount >= 1,
  );
  if (productCards.length >= 2 && productCards.length >= cardCount - 1) {
    return 'product-card-row';
  }

  // --- app-download --------------------------------------------------------
  // A download block: app-store / google-play badge image(s) plus a heading.
  // The badges arrive as small <img>s with store-badge alt/src markers; the
  // section pairs them with an app screenshot + copy (media-text-like) but the
  // badge presence is the discriminator.
  if (f.hasStoreBadge && f.headingCount >= 1) {
    return 'app-download';
  }

  // --- price-list ----------------------------------------------------------
  // 2+ horizontal rows, each with exactly one heading/title + one button, and a
  // currency marker in the row. (section-mapping.md price-list heuristic.)
  const priceRows = cards.filter(
    (c) => c.buttonCount >= 1 && c.headingCount + c.paragraphCount >= 1 && c.hasCurrency,
  );
  if (priceRows.length >= 2 && priceRows.length === cardCount) {
    return 'price-list';
  }

  // --- blog-card-grid ------------------------------------------------------
  // 3+ adjacent cards, each with one img + a small-font byline para + a heading.
  const blogCards = cards.filter(
    (c) => c.imageCount >= 1 && c.headingCount >= 1 && c.paragraphCount >= 1 && c.minFontSizePx > 0 && c.minFontSizePx < 14,
  );
  if (blogCards.length >= 3 && blogCards.length >= cardCount - 1) {
    return 'blog-card-grid';
  }

  // --- project-card-grid ---------------------------------------------------
  // 3+ adjacent cards, each with an image + title (heading). Distinguished from
  // blog by no small-byline requirement; distinguished from gallery by per-card
  // text/structure (each card carries a heading, not just an image).
  const projectCards = cards.filter((c) => c.imageCount >= 1 && c.headingCount >= 1);
  if (projectCards.length >= 3 && projectCards.length >= cardCount - 1) {
    return 'project-card-grid';
  }

  // --- color-block-grid ----------------------------------------------------
  // grid of cells where each cell carries its own image/bg and short/no text —
  // image-tiles. Treated as 3+ image cells with minimal per-cell prose.
  const tileCards = cards.filter((c) => c.imageCount >= 1 && c.headingCount + c.paragraphCount <= 1);
  if (tileCards.length >= 3 && tileCards.length === cardCount && f.textLength < cardCount * 60) {
    return 'color-block-grid';
  }

  // --- testimonial ---------------------------------------------------------
  if (f.hasQuote && f.imageCount <= 1 && f.textLength < 800) {
    return 'testimonial';
  }

  // --- logo-strip ----------------------------------------------------------
  // A short horizontal row of small uniform logos (img/svg), minimal text, no
  // headings of its own beyond a short label. Small height relative to width.
  const logoUnits = f.imageCount + f.svgCount;
  if (
    logoUnits >= 3 &&
    f.textLength < 120 &&
    f.headingCount <= 1 &&
    f.height < 360 &&
    f.viewportRatio < 0.5
  ) {
    return 'logo-strip';
  }

  // --- cover-with-headline / animated-cover --------------------------------
  // A hero: heading + (button or large heading) occupying the top of the page
  // and/or a tall section with a background image/gradient and a big headline.
  const heroLike =
    f.headingCount >= 1 &&
    f.maxHeadingPx >= 28 &&
    (f.isAboveFold || f.viewportRatio >= 0.6) &&
    (f.bgImageCount >= 1 || f.hasGradient || f.videoCount >= 1 || f.buttonCount >= 1);
  if (heroLike) {
    const animated = f.motionSignals.includes('css-animation') || f.motionSignals.includes('transform');
    return animated ? 'animated-cover' : 'cover-with-headline';
  }

  // --- gallery -------------------------------------------------------------
  // 4+ images, minimal text, and NOT structured as per-card titled units
  // (those were caught by project/blog/color-block above).
  if (f.imageCount >= 4 && f.textLength < f.imageCount * 40) {
    return 'gallery';
  }

  // --- horizontal-showcase -------------------------------------------------
  // wide laterally-scanned strip of large cards with a carousel/scroll signal.
  if (hasCarousel && cardCount >= 2 && f.imageCount >= 2) {
    return 'horizontal-showcase';
  }

  // --- media-text ----------------------------------------------------------
  // one image beside a heading + paragraph (feature row). Single (or few) image,
  // real prose, a heading.
  if (
    f.imageCount + f.bgImageCount >= 1 &&
    f.imageCount + f.bgImageCount <= 2 &&
    f.headingCount >= 1 &&
    f.paragraphCount >= 1 &&
    f.textLength >= 40 &&
    cardCount <= 2
  ) {
    return 'media-text';
  }

  // --- columns -------------------------------------------------------------
  // 3+ sibling units each carrying some content (heading or paragraph), no
  // strong image-grid signal. Generic feature grid.
  const contentColumns = cards.filter((c) => c.headingCount + c.paragraphCount >= 1);
  if (contentColumns.length >= 3) {
    return 'columns';
  }

  // --- cta -----------------------------------------------------------------
  // centered headline + button, no (or background-only) images, short text.
  if (f.headingCount >= 1 && f.buttonCount >= 1 && f.imageCount === 0 && f.textLength < 600) {
    return 'cta';
  }

  // --- default -------------------------------------------------------------
  return 'static';
}

// ---------------------------------------------------------------------------
// extractSignature — CHEAP structural path (cheerio, no browser).
// ---------------------------------------------------------------------------

/** Element children of a node, skipping non-rendering tags (script/style/etc.). */
function contentChildren($: CheerioAPI, el: DomElement): DomElement[] {
  const skip = new Set(['script', 'style', 'template', 'noscript', 'link', 'meta', 'br']);
  return $(el)
    .children()
    .toArray()
    .filter((c) => c.type === 'tag' && !skip.has(c.tagName.toLowerCase())) as DomElement[];
}

/**
 * Expand a content landmark (typically `<main>`) into its real section rows
 * when the page has no semantic `<section>`/`<article>` children.
 *
 * Page builders (Shopify/Replo, Wix, Squarespace) emit no semantic section
 * tags — the whole page body lives under `<main>` inside one or more
 * style-less wrapper `<div>`s, with the actual page sections as sibling
 * children of a single deep "content root". The landmark-only signature then
 * collapses every such page to a single `static` section, so the homepage
 * clusters with products and blog posts (all signatures look identical).
 *
 * Strategy: descend through single-child wrapper divs (unwrapping the builder
 * chrome) until we reach a node with multiple content children, and treat
 * those children as the page's sections. Falls back to the landmark itself
 * when no multi-child root is found (preserving prior behavior for
 * genuinely-flat pages).
 */
// A page is treated as having "good semantic structure" when its content
// landmark wraps at least this many top-level semantic <section>/<article>
// children. Wix/Squarespace export real <section> tags as their layout
// primitive; page builders (Shopify/Replo, Shogun) emit ZERO. The presence of
// genuine semantic sections is the discriminator between the two clustering
// strategies — see expandContentSections.
const SEMANTIC_STRUCTURE_MIN = 2;

function expandContentSections($: CheerioAPI, landmark: DomElement): DomElement[] {
  // Collect top-level semantic <section>/<article> descendants (not ones nested
  // inside another semantic section), preserving document order.
  const semantic = $(landmark).find('section, article').toArray() as DomElement[];
  const topLevelSemantic = semantic.filter((el) => {
    let a = el.parent;
    while (a && a !== landmark && a.type === 'tag') {
      const t = (a as DomElement).tagName?.toLowerCase() ?? '';
      if (t === 'section' || t === 'article') return false;
      a = a.parent;
    }
    return true;
  });

  // GOOD SEMANTIC STRUCTURE (Wix/Squarespace): the page already uses real
  // <section> tags as its layout primitive. Expanding each one into its own
  // signature row over-fragments clustering — section count and order vary per
  // page, so every page gets a unique key (swiftlumber regressed 7 pages -> 6
  // clusters this way). Treat the whole content landmark as ONE coarse section
  // (the pre-page-builder-unwrap behavior), which clusters siblings together
  // (~2 clusters for a small Wix site). Div-soup builders have ZERO semantic
  // sections and fall through to the unwrap path below.
  if (topLevelSemantic.length >= SEMANTIC_STRUCTURE_MIN) {
    return [landmark];
  }
  // Exactly one semantic section under <main> is still "good enough" structure
  // (a single-section content page) — keep it coarse rather than unwrapping the
  // div soup inside it.
  if (topLevelSemantic.length === 1) {
    return [landmark];
  }

  // DIV-SOUP PAGE BUILDER (Shopify/Replo): no semantic <section> tags at all —
  // the real sections are children of a deep style-less content root. Descend
  // through single-child wrapper chains until we reach the multi-child root and
  // treat those children as the page's sections, so the homepage (many real
  // sections) differentiates from products/posts.
  let node: DomElement = landmark;
  // Descend through single-wrapper chains (max depth guards against runaway).
  for (let depth = 0; depth < 12; depth++) {
    const kids = contentChildren($, node);
    if (kids.length === 0) break;
    if (kids.length === 1) {
      node = kids[0];
      continue;
    }
    // Multiple children → this is the content root. Each child is a section
    // candidate. Filter out trailing empties (no text and no media).
    const sections = kids.filter((k) => {
      const $k = $(k);
      return $k.text().trim().length > 0 || $k.find('img,svg,picture,video').length > 0;
    });
    if (sections.length >= 2) return sections;
    // A single meaningful child masquerading as multi (e.g. one section + a
    // tracking pixel div) — keep descending into the meaningful one.
    if (sections.length === 1) {
      node = sections[0];
      continue;
    }
    break;
  }
  return [landmark];
}

function classifyLandmark($: CheerioAPI, el: DomElement): SectionSignature {
  const $el = $(el);

  // 1. cover-with-headline: has a heading AND a button-like element
  const hasHeading = $el.find('h1,h2,h3,h4,h5,h6').length > 0;
  const hasButton =
    $el.find('button').length > 0 ||
    $el.find('a').filter((_i, a) => {
      const cls = $(a).attr('class') ?? '';
      return /\bbtn\b|\bbutton\b/i.test(cls);
    }).length > 0 ||
    $el.find('[class]').filter((_i, node) => {
      const cls = $(node).attr('class') ?? '';
      return /\bbtn\b|\bbutton\b/i.test(cls);
    }).length > 0;

  if (hasHeading && hasButton) {
    return { type: 'cover-with-headline' };
  }

  // 2. columns: ≥3 direct children (or descendants) with class containing 'col'
  const colChildren = $el.children().filter((_i, child) => {
    const cls = $(child).attr('class') ?? '';
    return /\bcol\b/i.test(cls) || /\bcol-/i.test(cls);
  });
  if (colChildren.length >= 3) {
    return { type: 'columns', columns: colChildren.length };
  }

  // 3. gallery: ≥4 <img> with low surrounding text
  const imgCount = $el.find('img').length;
  if (imgCount >= 4) {
    const text = ($el.text() ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < imgCount * 40) {
      return { type: 'gallery', imageBucket: imgCount >= 8 ? 'many' : 'few' };
    }
  }

  // 4. default
  return { type: 'static' };
}

export function extractSignature(url: string, html: string, htmlBytes: number): PageSignature {
  const $ = cheerio.load(html);

  // Collect top-level landmark elements in document order.
  // "Top-level" means we skip landmarks that are nested inside another landmark.
  const landmarks: DomElement[] = [];
  $(LANDMARK_SELECTOR).each((_i, el) => {
    // Walk ancestors; if any ancestor is also a landmark, skip this element.
    let ancestor = el.parent;
    let nested = false;
    while (ancestor && ancestor.type === 'tag') {
      const tag = (ancestor as DomElement).tagName?.toLowerCase() ?? '';
      if (['section', 'header', 'footer', 'nav', 'main', 'article'].includes(tag)) {
        nested = true;
        break;
      }
      ancestor = ancestor.parent;
    }
    if (!nested) {
      landmarks.push(el);
    }
  });

  // Fallback: no landmarks → single static section
  if (landmarks.length === 0) {
    return { url, htmlBytes, sections: [{ type: 'static' }] };
  }

  // Expand content landmarks (<main>, <article>) into their real section rows.
  // Page builders (Shopify/Replo, Wix, Squarespace) emit no semantic <section>
  // tags, so the whole body collapses under one <main> landmark. Without this,
  // every builder page yields a near-identical thin signature and clusters
  // incorrectly (homepage lumped with products/posts). header/footer/nav stay
  // as single landmarks — only the content blob is expanded.
  const sections: SectionSignature[] = [];
  for (const el of landmarks) {
    const tag = el.tagName?.toLowerCase() ?? '';
    if (tag === 'main' || tag === 'article') {
      const rows = expandContentSections($, el);
      for (const row of rows) sections.push(classifyLandmark($, row));
    } else {
      sections.push(classifyLandmark($, el));
    }
  }
  return { url, htmlBytes, sections };
}

// ---------------------------------------------------------------------------
// SectionSpec — the rich, per-section output that satisfies spec-files.md.
// One per detected section. Image URLs are rewritten through mediaMap when a
// CDN URL matches; otherwise kept as-is.
// ---------------------------------------------------------------------------

export interface SectionSpecImage {
  /** Final URL: rewritten through mediaMap when matched, else the source URL. */
  url: string;
  /** Original CDN/source URL as captured (pre-rewrite). */
  sourceUrl: string;
  alt: string;
  kind: 'img' | 'background';
  width: number;
  height: number;
  /** Media type of an inline `data:` source. Its payload already ships in the
   *  captured page HTML, so `url` and `sourceUrl` are empty rather than a copy. */
  inlineMediaType?: string;
}

// ---------------------------------------------------------------------------
// Inline icon graphics — check / building / location-pin glyphs that arrive as
// inline <svg> (not <img>) or as icon-font glyphs (Font Awesome / Material /
// Wix's `wix-icon` fonts). The image walk above only collects <img>/background,
// so these were silently dropped. We capture them per-section here.
//
// How the BUILDER must consume these (no-wp:html-respecting approach):
//   `wp:html` (Custom HTML block) is banned project-wide — see
//   src/lib/wordpress/block-policy.ts. So we CANNOT emit an inline <svg> in
//   block markup. The cleanest legal path:
//     1. The orchestrator writes each captured inline SVG's bytes to a theme
//        asset: assets/icon-NN.svg.  (That's why `svgMarkup` carries the raw
//        bytes back out of the browser — extractFull surfaces them so the
//        orchestrator can persist them; nothing here writes to disk.)
//     2. The icon is referenced from block markup as an `wp:image` whose `src`
//        resolves via `get_theme_file_uri( 'assets/icon-NN.svg' )` (a theme
//        function call rendered server-side / by a small pattern), NOT inlined.
//   Icon-font glyphs (`kind:'glyph'`) carry the glyph char + the font-family so
//   the builder can re-create them with the same icon font enqueued in the
//   theme, or fall back to a Unicode/dashicon equivalent — again, no raw HTML.
// ---------------------------------------------------------------------------

export interface SectionSpecIcon {
  kind: 'svg' | 'glyph';
  /** Serialized <svg> outerHTML (kind:'svg' only). Capped; absent if oversized. */
  markup?: string;
  /** The glyph character (kind:'glyph' only). */
  glyph?: string;
  /** computed font-family of the glyph element (kind:'glyph' only). */
  fontFamily?: string;
  /** Rendered box, px. */
  width: number;
  height: number;
}

/**
 * One structured cell of a grid/columns section (an icon-feature tile, a
 * sound-library column, a comparison column). Captured PER cell so the renderer
 * can emit a faithful N-column grid instead of flattening every cell's text into
 * one stacked band. All text is source-verbatim. Present only on sections whose
 * layout is a uniform multi-cell grid; the renderer decides whether to use it
 * (card-grids keep their image-led per-index path).
 */
export interface SectionSpecButton {
  /** Source-verbatim button label. */
  label: string;
  /** Destination — same-origin path (resolves to the local reconstructed page) or
   *  an absolute external URL / tel:/mailto:. Empty when the source button had no
   *  href (the renderer emits a non-linking button). */
  href: string;
  /** Computed button background (rgb) — mapped to the nearest theme token by the
   *  renderer (a white CTA → surface-base, not the brand accent). null = use the
   *  default accent pill. */
  background?: string | null;
  /** Computed button text color (rgb) — mapped to the nearest token. */
  color?: string | null;
  /** An inline icon shown in the button (shipped as a theme SVG asset). */
  icon?: SectionSpecIcon | null;
  /** True when the icon sits AFTER the label in the source (e.g. "LABEL ›"); false
   *  = before. Lets the renderer keep the source icon order. */
  iconAfter?: boolean;
}

/**
 * One recognized field of a captured source form. The browser walk emits raw
 * field records (tag/type/label/geometry); classification into these shapes
 * happens in Node via the pure `buildSectionForms` — same split as
 * `buildSelector`/`filterIconCandidate`. Consumed by the blocks reconstruction
 * to emit `jetpack/field-*` blocks in place of the source form.
 */
export interface SectionSpecFormField {
  kind:
    | 'text'
    | 'name'
    | 'email'
    | 'tel'
    | 'url'
    | 'number'
    | 'date'
    | 'checkbox'
    | 'radio'
    | 'select'
    | 'textarea'
    | 'file'
    | 'hidden'
    | 'consent';
  /** Resolved label: <label for> text → aria-label → name attr (humanized) →
   *  placeholder → the kind itself. Never empty. */
  label: string;
  /** required attribute OR a visible `*` marker in the label text. */
  required: boolean;
  placeholder?: string;
  defaultValue?: string;
  /** Choice labels for select / radio / checkbox groups, in source order. */
  options?: string[];
  /** Quantized share of the form row this field occupies — fields whose boxes
   *  share a row (top within ±8px) split it (2-up → 50/50). Absent on hidden
   *  fields (no geometry). */
  widthPct?: 25 | 50 | 75 | 100;
}

/** A captured source form: its recognized fields + the submit button label.
 *  A form with ZERO recognized fields is omitted entirely (the section falls
 *  back to today's island behavior). Optional for back-compat. */
export interface SectionSpecForm {
  fields: SectionSpecFormField[];
  submitLabel: string;
}

export interface SectionSpecCell {
  /** The cell's title — its largest-font text node, or null when no clear title. */
  heading: string | null;
  /** Remaining cell text in document order (labels, descriptions, list items). */
  body: string[];
  /** A content image in the cell (mediaMapped), if any. */
  image: SectionSpecImage | null;
  /** A small inline icon (SVG) in the cell, if any. */
  icon: SectionSpecIcon | null;
  /** A button/CTA label in the cell, if any. */
  button: string | null;
  /** Card container background (rgb string) when the cell is a styled card, else null.
   *  Mapped to the nearest theme token by the renderer so cards render distinctly.
   *  Optional for back-compat with hand-built specs. */
  background?: string | null;
  /** Card corner radius in px (0 = no rounded card). Optional for back-compat. */
  radius?: number;
  /** Computed font-size (px) of the cell's title — lets the renderer reproduce
   *  the source card-title size instead of the generic level scale. */
  headingSize?: number;
  /** Computed font-family (first token) + line-height ratio of the cell's title
   *  and body — mapped to a registered theme fontFamily token by the renderer so
   *  a card title's family (a sans title over serif body) is reproduced. */
  headingFamily?: string;
  headingLineHeight?: number;
  bodyFamily?: string;
  bodyLineHeight?: number;
  /** Geometric inner padding (px) of the card — gap from the card box to its
   *  content's bounding box. Reliable on page-builder markup where the card box's
   *  own `padding` reads 0 (padding on inner wrappers). Optional for back-compat. */
  padding?: { top: number; right: number; bottom: number; left: number } | null;
  /** Dominant text alignment of the card content (left/center/right). Lets the
   *  renderer reproduce source alignment instead of hard-centering. */
  align?: 'left' | 'center' | 'right';
  /** Horizontal placement of the card's icon (left/center/right) — the icon
   *  doesn't always follow the text alignment in the source. */
  iconAlign?: 'left' | 'center' | 'right';
}

export interface SectionSpecMotion {
  /** Coarse motion class for the spec's "Motion profile". */
  motionClass:
    | 'none'
    | 'css-transition'
    | 'css-keyframes'
    | 'entry-reveal'
    | 'marquee'
    | 'carousel'
    | 'parallax'
    | 'video'
    | 'lottie'
    | 'scroll-triggered';
  /** Raw signals collected (transition, transform, carousel-like, …). */
  signals: string[];
  /** Count of animated elements in the section. */
  animatedElements: number;
}

export interface SectionSpecLayout {
  /** wrapper.rect.width */
  containerWidth: number;
  padding: string;
  childLayout: 'grid' | 'flex-row' | 'flex-column' | 'stack';
  columnCount: number;
  gap: string;
  /** Geometric vertical padding (px): the gap between the section's box and the
   *  bounding box of its actual content (headings/body/images/buttons). This is
   *  the reliable whitespace signal — page-builder sections report `padding:0`
   *  because the real padding lives on inner wrappers, so the renderer trusts
   *  these measured values over the `padding` string. Optional for back-compat. */
  padTopPx?: number;
  padBottomPx?: number;
}

export interface SectionSpec {
  sectionIndex: number;
  interactionModel: InteractionModel;
  /** Y band. */
  top: number;
  height: number;
  headings: string[];
  /** Computed font-size (px) of each heading, parallel to `headings` — lets the
   *  renderer reproduce the source type scale (eyebrow label vs headline) rather
   *  than collapse to generic heading levels. Optional for back-compat. */
  headingSizes?: number[];
  /** Primary computed font-family (first token, lowercased) of each heading,
   *  parallel to `headings`. The renderer maps it to the nearest registered theme
   *  fontFamily token so a source that mixes families (serif headline + sans
   *  eyebrow) is reproduced per-element, not bucketed. Optional for back-compat. */
  headingFamilies?: string[];
  /** Computed line-height as a unitless ratio for each heading, parallel to
   *  `headings` (0 = theme default). Optional for back-compat. */
  headingLineHeights?: number[];
  /** Dominant computed text-align of this section's headings + body (start/end
   *  normalized to left/right, justify→left). Lets the renderer reproduce source
   *  alignment instead of hard-centering every band. Optional for back-compat. */
  textAlign?: 'left' | 'center' | 'right';
  /** Set when the source arranges a large image BESIDE the text (a 2-column
   *  media-text row), with the side the image is on. null when content is stacked,
   *  gridded (a gallery), or text-over-image (a hero). Lets the renderer reproduce
   *  the real 2-up arrangement. Optional for back-compat. */
  mediaLayout?: 'image-left' | 'image-right' | null;
  /** True when the section carries a full-bleed IMAGE spanning ~the viewport (a
   *  hero cover photo / edge-to-edge media). Drives whether the PAGE renders
   *  full-width vs constrained — deferring to the source. Optional for back-compat. */
  fullBleed?: boolean;
  /** Compact CSS selector locating this section in the source DOM (Part 0).
   *  Powers fallback diagnostics (#1) + region reconciliation (#2). Built
   *  Node-side from browser-emitted SelectorParts. Optional for back-compat. */
  selector?: string;
  /**
   * Source-VERBATIM body copy captured from this section's served HTML — every
   * visible `<p>`/`<li>` text node, in document order, deduped. This is the
   * provenance source for non-heading prose: the pattern builder MUST emit
   * section body paragraphs from THIS array verbatim (entity/whitespace
   * normalization only), never reworded, and `validateArtifacts` checks emitted
   * body text against it. When a template slot wants body copy this array does
   * not contain, the builder uses the missing-content placeholder + run-report
   * flag — it must NEVER synthesize or paraphrase. (The earlier getsnooz build
   * lacked this field, so body copy had no source to verify against and was
   * invented; capturing it here closes that gap.)
   */
  bodyText: string[];
  /** Computed font-size (px) of each body paragraph, parallel to `bodyText` — lets
   *  the renderer reproduce the source prose size instead of the generic theme
   *  scale. Optional for back-compat. */
  bodyTextSizes?: number[];
  /** Primary computed font-family (first token, lowercased) of each body
   *  paragraph, parallel to `bodyText` — mapped to the nearest registered theme
   *  fontFamily token (a serif body on a sans-default theme is reproduced).
   *  Optional for back-compat. */
  bodyFamilies?: string[];
  /** Computed line-height as a unitless ratio for each body paragraph, parallel to
   *  `bodyText` (0 = theme default). Optional for back-compat. */
  bodyLineHeights?: number[];
  buttonLabels: string[];
  /** Structured buttons (label + href + computed bg/text color + inline icon) —
   *  parallel-ish to buttonLabels but carrying the data needed to reproduce a
   *  faithful CTA (a white CTA, its icon, and its destination). Optional for
   *  back-compat; renderers prefer this over buttonLabels when present. */
  buttons?: SectionSpecButton[];
  images: SectionSpecImage[];
  /** Inline SVG / icon-font glyphs in the section's Y-band (icons above cards). */
  icons: SectionSpecIcon[];
  /** 0-255 luma of the section base background (0.299R + 0.587G + 0.114B). */
  backgroundBrightness: number;
  /** Wrapper background color (rgb/rgba string as computed). */
  backgroundColor: string;
  /** Gradient string if the effective background is a gradient, else null. */
  gradient: string | null;
  /** Where the gradient originates — drives the skip-vs-emit rule downstream. */
  gradientSource: 'wrapper' | 'ancestor' | 'sibling' | 'pageBackground' | 'inherited' | null;
  motionProfile: SectionSpecMotion;
  /** {color, thickness} of a divider bracketing the section, or null. */
  dividerAbove: { color: string; thickness: number } | null;
  dividerBelow: { color: string; thickness: number } | null;
  layout: SectionSpecLayout;
  /**
   * Source-VERBATIM customer reviews captured from this section's served HTML
   * (Replo/page-builder review carousels render every slide inline; see
   * review-extract.ts). Present only on review-grid sections. When a review
   * band is detected but this is empty/undefined, the pattern builder MUST use
   * the missing-content fallback (sized placeholders + run-report flag) — it
   * must NEVER synthesize review prose.
   */
  reviews?: ExtractedReview[];
  /**
   * Source-VERBATIM FAQ question/answer pairs captured from this section's
   * served HTML (accordions render every answer inline; see faq-extract.ts).
   * Present only on FAQ sections. When set, the renderer emits a faithful
   * `wp:details` accordion instead of dumping answers as a generic text band.
   * A question whose answer could not be resolved carries an empty `answer`,
   * and the renderer emits a missing-content placeholder — NEVER an invented one.
   */
  faqs?: ExtractedFaq[];
  /**
   * Per-cell structured content for uniform grid/columns sections (icon-feature
   * rows, sound-library columns, comparison columns). When present (>=2 cells),
   * the renderer emits a faithful N-column grid; otherwise grid content is
   * flattened into a single stacked band. All cell text is source-verbatim.
   */
  cells?: SectionSpecCell[];
  /**
   * Source forms whose box falls in this section's Y-band, with recognized
   * fields classified (kind/label/required/options/width) and the submit label
   * captured. The blocks reconstruction emits these as `jetpack/contact-form`
   * in place of the dead source form. Present only when a form with at least
   * one recognized field was found. Optional for back-compat.
   */
  forms?: SectionSpecForm[];
  /**
   * Sanitizable source outerHTML of the section, for the coverage-gated
   * `core/html` verbatim fallback (see engine coverage helpers).
   * Present only when the section's HTML fit under SECTION_HTML_FALLBACK_CAP —
   * truncated markup can't be safely emitted, so an over-cap section is simply
   * not fallback-eligible.
   */
  sectionHtml?: string;
  /**
   * Self-contained styled snapshot of the section subtree: a clone with each
   * element's relevant computed styles inlined onto a `style` attribute, so it
   * renders faithfully with NO external CSS, NO cascade to reconstruct, and NO
   * `:root` vars to scope. Powers the R4b deterministic styled-island floor (see
   * the section-rebuild R4 design + engine coverage island): when present, the
   * coverage-gated fallback prefers this over the unstyled `sectionHtml` so a
   * CSS-layout section renders styled instead of bare. Captured once during the
   * fidelity walk; subject to the same SECTION_HTML_FALLBACK_CAP as sectionHtml.
   */
  styledHtml?: string;
}

/** A top-level source landmark, for the region audit (#2). Collected in the same
 *  browser walk as the sections so its selector matches theirs by construction. */
export interface SourceLandmark {
  role: 'main' | 'nav' | 'header' | 'footer' | 'section' | 'article' | 'aside' | 'complementary';
  tag: string;
  /** buildSelector(parts), built Node-side. */
  selector: string;
  /** Visible text length — actionability signal (skip-links/empty fall below floor). */
  textLength: number;
  /** Foreground media count (img/video/picture) — actionability signal. */
  mediaCount: number;
  /** Anchor count inside the landmark — real-rail signal for conservation hard gates. */
  linkCount?: number;
}

// ---------------------------------------------------------------------------
// extractFull — FIDELITY path. In-page collectors (section-extract-facts.ts)
// read the live document and return plain facts; the decisions over them
// (section-extract-decisions.ts) run in Node: which bands are sections, which
// descendant hosts a card grid, every threshold, vote and merge. Section
// detection (extract.js port) and the per-section computed-style walk
// (extract-section.js port) share one probe handle and one evaluate budget.
// classifySection runs in Node so it's the same code the unit tests cover.
// ---------------------------------------------------------------------------

/** Raw per-field capture from the browser walk (classified into
 *  SectionSpecFormField by the pure `buildSectionForms` in Node). The walk only
 *  resolves what NEEDS the live document (the <label for>/wrapping-label text);
 *  every policy decision (kind, label chain, grouping, width) lives in Node so
 *  it's testable without a browser. */
export interface RawFormField {
  /** Lowercased tag: 'input' | 'select' | 'textarea'. */
  tag: string;
  /** Lowercased `type` attribute ('' when absent — an input defaults to text). */
  typeAttr: string;
  nameAttr: string;
  ariaLabel: string;
  /** Text of the matching <label for=…> / wrapping <label>, resolved in-browser. */
  labelText: string;
  placeholder: string;
  /** `value` attribute (inputs) / textContent (textarea). */
  value: string;
  required: boolean;
  /** <option> texts in source order (select only). */
  optionTexts: string[];
  /** Absolute page Y of the field box — row grouping for widthPct. 0 for hidden. */
  rectTop: number;
  /** Pixel width of the field box. Used by `buildSectionForms` to compute
   *  proportional widthPct shares within a row (quantized to nearest 25|50|75|100).
   *  Falls back to equal split when zero or absent for any row member. */
  rectWidth: number;
}

/** Raw per-form capture from the browser walk. */
export interface RawForm {
  fields: RawFormField[];
  /** Buttons inside the form, in document order. `isSubmit` = input[type=submit]
   *  or a <button> whose type is submit/absent. */
  submitCandidates: Array<{ isSubmit: boolean; text: string }>;
}

// ---------------------------------------------------------------------------
// Icon capture tunables + a PURE size/markup filter (unit-tested below). These
// live in Node so the browser walk just collects raw candidates; the policy of
// what counts as a usable icon is exercised without a browser.
// ---------------------------------------------------------------------------

/** Max persisted section outerHTML for the verbatim fallback. Over this, the
 *  section is not fallback-eligible (truncated HTML can't be safely emitted). */
const SECTION_HTML_FALLBACK_CAP = 256 * 1024; // 256KB
/** Max serialized inline-SVG size we keep. Bigger = an illustration, not a glyph. */
export const MAX_SVG_MARKUP_BYTES = 8 * 1024; // 8KB
/** Smallest rendered side (px) we'll treat as a real icon (skip 1px tracking pixels). */
export const MIN_ICON_PX = 8;
/** Largest rendered side (px) we'll treat as an icon glyph (bigger = hero art). */
export const MAX_ICON_PX = 256;

/** Substrings that mark a computed font-family as an icon font (lowercased match). */
const ICON_FONT_HINTS = [
  'fontawesome',
  'font awesome',
  'material icons',
  'material symbols',
  'glyphicon',
  'dashicons',
  'ionicons',
  'feather',
  'wix-icon',
  'wix madefor icons',
  'icomoon',
  'eicons',
  'elementor icons',
];

/** True when a computed font-family string names a known icon font. */
export function isIconFontFamily(fontFamily: string | null | undefined): boolean {
  if (!fontFamily) return false;
  const f = fontFamily.toLowerCase();
  return ICON_FONT_HINTS.some((hint) => f.includes(hint));
}

/**
 * PURE icon filter. Given a raw candidate (already shaped by the DOM walk),
 * decide whether to keep it and normalize it into a SectionSpecIcon — or return
 * null to drop it. Rules:
 *   - reject if the rendered box is outside [MIN_ICON_PX, MAX_ICON_PX] on its
 *     smaller side (1px trackers / hero illustrations are not icons),
 *   - for svg: drop the (oversized) markup but only if it exceeds the cap —
 *     the icon is still kept as a sized placeholder so the layout slot survives,
 *   - for glyph: require a single non-whitespace glyph char.
 */
export function filterIconCandidate(c: {
  kind: 'svg' | 'glyph';
  markup?: string;
  glyph?: string;
  fontFamily?: string;
  width: number;
  height: number;
}): SectionSpecIcon | null {
  const w = Math.round(c.width);
  const h = Math.round(c.height);
  const minSide = Math.min(w, h);
  const maxSide = Math.max(w, h);
  if (minSide < MIN_ICON_PX || maxSide > MAX_ICON_PX) return null;

  if (c.kind === 'svg') {
    const markup = typeof c.markup === 'string' ? c.markup : '';
    if (!markup) return null;
    // Over the cap → keep the slot (sized) but drop the heavy markup.
    const keptMarkup = markup.length <= MAX_SVG_MARKUP_BYTES ? markup : undefined;
    return { kind: 'svg', markup: keptMarkup, width: w, height: h };
  }

  // glyph
  const glyph = (c.glyph ?? '').trim();
  if (glyph.length === 0 || glyph.length > 4) return null; // single icon-font codepoint (may be surrogate pair)
  return { kind: 'glyph', glyph, fontFamily: c.fontFamily, width: w, height: h };
}

// ---------------------------------------------------------------------------
// buildSectionForms — PURE form-field classifier (unit-tested without a
// browser). The DOM walk only emits plain raw records; all policy lives here:
// kind classification, the label chain, radio/checkbox group collapsing,
// required detection, row-geometry width quantization, submit-label choice.
// ---------------------------------------------------------------------------

/** input `type` values we can map to a Jetpack form field ('' = default text). */
const RECOGNIZED_INPUT_TYPES = new Set([
  '',
  'text',
  'email',
  'tel',
  'phone', // non-standard but real: Wix emits type="phone" for telephone fields
  'url',
  'number',
  'date',
  'checkbox',
  'radio',
  'hidden',
  'file',
]);
/** A text input whose label/name reads as a person-name field. */
const NAME_FIELD_RE = /^(full |first |last )?name$/i;
/** A lone checkbox whose label reads as a terms/consent agreement. */
const CONSENT_RE = /terms|consent|privacy|agree/i;
/** Same-row tolerance (px) for widthPct row grouping. */
const FORM_ROW_TOLERANCE_PX = 8;

/** "first_name" / "companySize" / "classes[]" → "First name" / "Company size" / "Classes". */
function humanizeFieldName(name: string): string {
  const words = name
    .replace(/\[\]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
}

/** Strip a trailing required marker / colon from a label ("Phone *" → "Phone"). */
function cleanLabel(label: string): string {
  const cleaned = label.replace(/\s*[*:]+\s*$/, '').trim();
  return cleaned || label.trim();
}

/** Label chain: labelText → ariaLabel → name attr (humanized) → placeholder → kind. */
function resolveFieldLabel(f: RawFormField, kind: SectionSpecFormField['kind']): string {
  if (f.labelText.trim()) return cleanLabel(f.labelText);
  if (f.ariaLabel.trim()) return cleanLabel(f.ariaLabel);
  const humanized = humanizeFieldName(f.nameAttr);
  if (humanized) return humanized;
  if (f.placeholder.trim()) return f.placeholder.trim();
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** Quantize 100/rowSize to the nearest of 25|50|75|100 (rowSize > 4 → 25). */
function quantizeRowWidth(rowSize: number): 25 | 50 | 75 | 100 {
  if (rowSize > 4) return 25;
  const exact = 100 / rowSize;
  const steps: Array<25 | 50 | 75 | 100> = [25, 50, 75, 100];
  let best: 25 | 50 | 75 | 100 = 100;
  let bestDist = Infinity;
  for (const s of steps) {
    const d = Math.abs(s - exact);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return best;
}

/** Quantize a fractional share (0–1) to the nearest of 25|50|75|100 (min 25). */
function quantizeSharePct(share: number): 25 | 50 | 75 | 100 {
  const pct = share * 100;
  const steps: Array<25 | 50 | 75 | 100> = [25, 50, 75, 100];
  let best: 25 | 50 | 75 | 100 = 25;
  let bestDist = Infinity;
  for (const s of steps) {
    const d = Math.abs(s - pct);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return best;
}

/** Assign widthPct to a row of fields. When all members have a positive
 *  rectWidth, compute each field's proportional share and quantize to the
 *  nearest of 25|50|75|100. Fall back to the equal-split (quantizeRowWidth)
 *  when ANY member is missing a width (0 or absent).
 *
 *  NOTE: each field quantizes INDEPENDENTLY, so a 3+-field unequal row can
 *  sum past 100 (e.g. 40/40/20 → 50/50/25 = 125). No sum repair on purpose:
 *  Jetpack's flex-basis layout WRAPS the overflowing field onto a new visual
 *  row rather than clipping it — accepted behavior. */
function assignRowWidths(
  idxs: number[],
  rectWidthsByIdx: Map<number, number>,
  fields: SectionSpecFormField[],
): void {
  const widths = idxs.map((i) => rectWidthsByIdx.get(i) ?? 0);
  const total = widths.reduce((a, b) => a + b, 0);
  if (total > 0 && widths.every((w) => w > 0)) {
    // Proportional split: each field gets its share quantized to nearest 25.
    for (let j = 0; j < idxs.length; j++) {
      fields[idxs[j]!]!.widthPct = quantizeSharePct(widths[j]! / total);
    }
  } else {
    // Fall back to equal split (current behavior) when widths are missing/zero.
    const pct = quantizeRowWidth(idxs.length);
    for (const i of idxs) fields[i]!.widthPct = pct;
  }
}

export function buildSectionForms(rawForms: RawForm[]): SectionSpecForm[] {
  const out: SectionSpecForm[] = [];
  for (const raw of rawForms) {
    // Recognized raw fields only (a password/search/submit input is skipped).
    const recognized = raw.fields.filter((f) => {
      if (f.tag === 'select' || f.tag === 'textarea') return true;
      return f.tag === 'input' && RECOGNIZED_INPUT_TYPES.has(f.typeAttr);
    });

    // Classify in source order, collapsing shared-name radio/checkbox groups
    // into ONE field whose options are the member labels (source order).
    const fields: SectionSpecFormField[] = [];
    /** Parallel rectTop per emitted field (null = hidden, excluded from rows). */
    const tops: Array<number | null> = [];
    /** Captured pixel width per emitted field index; 0 when unavailable. */
    const rectWidthsByIdx = new Map<number, number>();
    const groupedNames = new Set<string>();
    for (const f of recognized) {
      const isGroupable = f.tag === 'input' && (f.typeAttr === 'radio' || f.typeAttr === 'checkbox');
      if (isGroupable && f.nameAttr) {
        if (groupedNames.has(f.nameAttr)) continue; // already collapsed into its group
        const members = recognized.filter(
          (m) => m.tag === 'input' && m.typeAttr === f.typeAttr && m.nameAttr === f.nameAttr,
        );
        if (members.length > 1) {
          groupedNames.add(f.nameAttr);
          const options = members.map((m) =>
            m.labelText.trim() ? cleanLabel(m.labelText) : m.value.trim() || cleanLabel(m.ariaLabel) || m.nameAttr,
          );
          rectWidthsByIdx.set(fields.length, f.rectWidth);
          fields.push({
            kind: f.typeAttr as 'radio' | 'checkbox',
            label: humanizeFieldName(f.nameAttr) || resolveFieldLabel(f, f.typeAttr as 'radio' | 'checkbox'),
            required: members.some((m) => m.required || /\*/.test(m.labelText)),
            options,
          });
          tops.push(Math.round(f.rectTop));
          continue;
        }
      }

      let kind: SectionSpecFormField['kind'];
      if (f.tag === 'select') kind = 'select';
      else if (f.tag === 'textarea') kind = 'textarea';
      else if (f.typeAttr === 'checkbox') kind = 'checkbox'; // consent check below, after label resolves
      else if (f.typeAttr === '' || f.typeAttr === 'text') kind = 'text';
      else if (f.typeAttr === 'phone') kind = 'tel'; // Wix's non-standard type="phone" → telephone
      else kind = f.typeAttr as SectionSpecFormField['kind'];

      const label = resolveFieldLabel(f, kind);
      if (kind === 'checkbox' && CONSENT_RE.test(label)) kind = 'consent';
      if (kind === 'text' && (NAME_FIELD_RE.test(label) || NAME_FIELD_RE.test(humanizeFieldName(f.nameAttr)))) {
        kind = 'name';
      }

      const field: SectionSpecFormField = {
        kind,
        label,
        required: f.required || /\*/.test(f.labelText),
      };
      if (f.placeholder.trim()) field.placeholder = f.placeholder.trim();
      // Default value: meaningful for text-likes + hidden; a checkbox/radio/file
      // `value` attr is the SUBMIT value, not a user-facing default.
      if (f.value.trim() && kind !== 'checkbox' && kind !== 'consent' && kind !== 'radio' && kind !== 'file' && kind !== 'select') {
        field.defaultValue = f.value.trim();
      }
      if (kind === 'select') {
        const options = f.optionTexts.map((o) => o.trim()).filter(Boolean);
        if (options.length > 0) field.options = options;
      }
      rectWidthsByIdx.set(fields.length, f.rectWidth);
      fields.push(field);
      tops.push(kind === 'hidden' ? null : Math.round(f.rectTop));
    }

    if (fields.length === 0) continue; // zero recognized fields → omit the form

    // widthPct from row geometry: fields whose top is within ±8px share a row;
    // Hidden fields (null top) have no geometry and get no widthPct.
    // NOTE: within a row, each field's share is computed from captured rectWidth
    // (proportional split, quantized to nearest 25|50|75|100). Falls back to equal
    // split (100/rowSize) when ANY row member has a missing/zero rectWidth.
    const rows = new Map<number, number[]>(); // anchor top → field indexes
    for (let i = 0; i < fields.length; i++) {
      const top = tops[i];
      if (top === null) continue;
      let anchor: number | undefined;
      for (const a of rows.keys()) {
        if (Math.abs(a - top) <= FORM_ROW_TOLERANCE_PX) {
          anchor = a;
          break;
        }
      }
      if (anchor === undefined) rows.set(top, [i]);
      else rows.get(anchor)!.push(i);
    }
    for (const idxs of rows.values()) {
      assignRowWidths(idxs, rectWidthsByIdx, fields);
    }

    // Submit label: first [type=submit] with text → last button with text → 'Submit'.
    const submitHit = raw.submitCandidates.find((c) => c.isSubmit && c.text.trim());
    const lastWithText = [...raw.submitCandidates].reverse().find((c) => c.text.trim());
    const submitLabel = (submitHit ?? lastWithText)?.text.trim() || 'Submit';

    out.push({ fields, submitLabel });
  }
  return out;
}

/** Derive a coarse motion class from the raw signals (spec "Motion profile"). */
function deriveMotionClass(signals: string[]): SectionSpecMotion['motionClass'] {
  if (signals.includes('marquee-like')) return 'marquee';
  if (signals.includes('carousel-like')) return 'carousel';
  if (signals.includes('scroll-effect')) return 'scroll-triggered';
  if (signals.includes('lottie-like')) return 'lottie';
  if (signals.includes('video')) return 'video';
  if (signals.includes('css-animation')) return 'css-keyframes';
  if (signals.includes('transition')) return 'css-transition';
  if (signals.includes('transform')) return 'entry-reveal';
  return 'none';
}

/**
 * Rewrite a CDN URL through the media map. The map's keys are source URLs as
 * the pipeline saw them; CDN query params (w_, h_, q_, fit_) are stripped for
 * matching since the same asset appears at many sizes. Falls back to the source
 * URL untouched when no match.
 */
/** filename portion of a URL, query string + fragment stripped. */
function urlBasename(u: string): string {
  const noQuery = u.replace(/[?#].*$/, '');
  const last = noQuery.split('/').filter(Boolean).pop() ?? '';
  return last.toLowerCase();
}

/**
 * Cache of basename → localUrl indexes, keyed by mediaMap identity. Building the
 * index once per extraction (rather than per image) keeps rewrite O(1) per call.
 */
const basenameIndexCache = new WeakMap<Record<string, string>, Map<string, string>>();
function basenameIndexFor(mediaMap: Record<string, string>): Map<string, string> {
  let idx = basenameIndexCache.get(mediaMap);
  if (!idx) {
    idx = new Map<string, string>();
    for (const [key, val] of Object.entries(mediaMap)) {
      const b = urlBasename(key);
      // First write wins — captured order is stable and deterministic.
      if (b && !idx.has(b)) idx.set(b, val);
    }
    basenameIndexCache.set(mediaMap, idx);
  }
  return idx;
}

/**
 * The bounded image reference a section spec records for one source. An inline
 * `data:` image is evidence the captured page HTML already carries in full;
 * copying it into every section (twice: `url` and `sourceUrl`) is what grew one
 * product page's semantic evidence past 11 MB (#2244).
 */
export function sectionImageSource(
  src: string,
  mediaMap: Record<string, string>,
): Pick<SectionSpecImage, 'url' | 'sourceUrl' | 'inlineMediaType'> {
  const inline = /^data:([^;,]*)/i.exec(src);
  if (inline) return { url: '', sourceUrl: '', inlineMediaType: inline[1].trim().toLowerCase() || 'text/plain' };
  return { url: rewriteThroughMediaMap(src, mediaMap), sourceUrl: src };
}

export function rewriteThroughMediaMap(src: string, mediaMap: Record<string, string>): string {
  if (mediaMap[src]) return mediaMap[src];
  const stripped = src.replace(/([?&])(w|h|q|quality|fit|crop)_[^&]+/g, '$1');
  if (mediaMap[stripped]) return mediaMap[stripped];
  // also try matching map keys with their own params stripped
  for (const [key, val] of Object.entries(mediaMap)) {
    const k = key.replace(/([?&])(w|h|q|quality|fit|crop)_[^&]+/g, '$1');
    if (k === stripped) return val;
  }
  // Basename fallback. Shopify CDN serves the same asset at many sizes via
  // `?v=...&width=...` query strings (and `assets.replocdn.com` adds `?width=`),
  // so the captured media-stub key and the in-page src rarely match exactly.
  // Matching on filename can recover a mapped URL instead of leaving the
  // original remote CDN reference in the section.
  const b = urlBasename(src);
  if (b) {
    const hit = basenameIndexFor(mediaMap).get(b);
    if (hit) return hit;
  }
  return src;
}

export async function extractFull(
  page: Page,
  mediaMap: Record<string, string>,
  timeoutMs = 15_000,
): Promise<{ specs: SectionSpec[]; landmarks: SourceLandmark[] }> {
  await ensurePageHelpers(page);
  const budget = evaluationBudget(timeoutMs);
  const raw = await collectRawSections(page, budget);
  // Classify back in Node (same code as the unit tests) and assemble specs.
  const specs = raw.rows.map((rr, i) => {
    let interactionModel = classifySection(rr.features);

    // Deterministic review capture: pull source-verbatim reviews from the
    // section's served markup. The extractor is pure and self-gating — it only
    // returns a review when a unit carries BOTH a star run AND a quote-marked
    // testimonial — so it's safe to run on every section (a hero/product band
    // yields []). This rescues Replo review carousels the geometry classifier
    // missed: their slides nest too deep to read as repeated children, so the
    // band classifies as 'static', yet the real reviews sit inline in the HTML.
    // When reviews ARE found we promote the model so downstream builds the grid
    // VERBATIM. When a band looks like reviews but NONE are captured, the model
    // stays put and the builder uses the missing-content fallback — we NEVER
    // synthesize quotes.
    let reviews: ExtractedReview[] | undefined;
    if (rr.sectionHtml) {
      const found = extractReviewsFromHtml(rr.sectionHtml);
      if (found.length > 0) {
        reviews = found;
        interactionModel = 'review-grid';
      }
    }

    // Deterministic FAQ capture: when a band reads as an FAQ (a "Frequently
    // Asked Questions" heading, or accordion markup), pull source-verbatim
    // {question, answer} pairs so the renderer emits a faithful wp:details
    // accordion instead of dumping every answer as one wall of prose with
    // disconnected question labels. Gated on FAQ signals so a product-spec
    // accordion elsewhere doesn't get mistaken for an FAQ. Reviews take
    // precedence (a review band is never an FAQ).
    let faqs: ExtractedFaq[] | undefined;
    if (!reviews && rr.sectionHtml) {
      const looksFaq =
        (rr.headings ?? []).some((h) => /frequently asked questions|\bfaqs?\b/i.test(h)) ||
        /faq-question|faq__question|class="[^"]*\bfaq\b/i.test(rr.sectionHtml);
      if (looksFaq) {
        const found = extractFaqsFromHtml(rr.sectionHtml);
        if (found.length >= 2) faqs = found;
      }
    }

    // Build structured grid cells from the raw per-cell capture. Each cell's
    // title is its largest-font text; the rest is body in document order. Only
    // surfaced when there are >=2 non-empty cells (a real grid), so a hero's
    // 2-up text|image split or a single-child wrapper doesn't masquerade as one.
    let cells: SectionSpecCell[] | undefined;
    const rawCells = (rr as unknown as { cells?: RawCell[] }).cells;
    if (Array.isArray(rawCells) && rawCells.length >= 2) {
      const built = rawCells.map((c): SectionSpecCell => {
        const texts = (c.texts ?? []).filter((t) => t.t && t.t.trim().length > 0);
        const maxSize = texts.reduce((m, t) => Math.max(m, t.size || 0), 0);
        const headingIdx = texts.findIndex((t) => (t.size || 0) === maxSize && maxSize > 0);
        const heading = headingIdx >= 0 ? texts[headingIdx].t.trim() : null;
        const headingSize = headingIdx >= 0 ? Math.round(texts[headingIdx].size || 0) : 0;
        const headingFamily = headingIdx >= 0 ? texts[headingIdx].family : '';
        const headingLineHeight = headingIdx >= 0 ? texts[headingIdx].lh : 0;
        const bodyTexts = texts.filter((_t, i) => i !== headingIdx);
        const body = bodyTexts.map((t) => t.t.trim());
        // Cell body typography from the first body text (cell bodies are uniform).
        const bodyFamily = bodyTexts[0]?.family ?? '';
        const bodyLineHeight = bodyTexts[0]?.lh ?? 0;
        const image: SectionSpecImage | null = c.image && c.image.src
          ? {
              ...sectionImageSource(c.image.src, mediaMap),
              alt: c.image.alt ?? '',
              kind: 'img',
              width: c.image.w,
              height: c.image.h,
            }
          : null;
        const icon: SectionSpecIcon | null =
          c.icon && c.icon.markup ? { kind: 'svg', markup: c.icon.markup, width: c.icon.w, height: c.icon.h } : null;
        return {
          heading,
          body,
          image,
          icon,
          button: c.button ? c.button.trim() : null,
          background: c.bg ?? null,
          radius: c.radius ?? 0,
          headingSize,
          headingFamily,
          headingLineHeight,
          bodyFamily,
          bodyLineHeight,
          padding: c.pad ? { top: c.pad.t, right: c.pad.r, bottom: c.pad.b, left: c.pad.l } : null,
          align: c.align ?? 'left',
          iconAlign: c.iconAlign ?? c.align ?? 'left',
        };
      });
      // A meaningful grid: at least 2 cells carrying real content (a heading,
      // body, or image). Filters out decorative/empty wrappers.
      const meaningful = built.filter((c) => c.heading || c.body.length > 0 || c.image);
      if (meaningful.length >= 2) cells = meaningful;
    }

    // Classify raw form captures into SectionSpecForm[] (pure, unit-tested).
    // Forms with zero recognized fields vanish here — the section then keeps
    // today's island behavior.
    const forms = buildSectionForms((rr as unknown as { forms?: RawForm[] }).forms ?? []);

    return {
      sectionIndex: i,
      selector: buildSelector((rr as unknown as { selectorParts: SelectorParts }).selectorParts),
      interactionModel,
      top: rr.features.top,
      height: rr.features.height,
      headings: rr.headings,
      headingSizes: rr.headingSizes ?? [],
      headingFamilies: (rr as unknown as { headingFamilies?: string[] }).headingFamilies ?? [],
      headingLineHeights: (rr as unknown as { headingLineHeights?: number[] }).headingLineHeights ?? [],
      bodyText: rr.bodyText ?? [],
      bodyTextSizes: (rr as unknown as { bodyTextSizes?: number[] }).bodyTextSizes ?? [],
      bodyFamilies: (rr as unknown as { bodyFamilies?: string[] }).bodyFamilies ?? [],
      bodyLineHeights: (rr as unknown as { bodyLineHeights?: number[] }).bodyLineHeights ?? [],
      buttonLabels: rr.buttonLabels,
      buttons: ((rr as unknown as { buttons?: RawButton[] }).buttons ?? []).map(
        (b): SectionSpecButton => ({
          label: b.label,
          href: b.href,
          background: b.bg ?? null,
          color: b.color ?? null,
          icon: b.icon && b.icon.markup ? { kind: 'svg', markup: b.icon.markup, width: b.icon.w, height: b.icon.h } : null,
          iconAfter: b.iconAfter ?? false,
        }),
      ),
      images: rr.images.map((im) => ({
        ...sectionImageSource(im.src, mediaMap),
        alt: im.alt,
        kind: im.kind,
        width: im.w,
        height: im.h,
      })),
      // Filter/normalize icon candidates in Node (pure, unit-tested). Inline SVGs
      // keep their raw bytes in `markup` so the orchestrator can write them to
      // assets/icon-NN.svg and reference via get_theme_file_uri in an wp:image
      // (wp:html is banned — see SectionSpecIcon doc + block-policy.ts).
      icons: (rr.iconCandidates ?? [])
        .map((c) => filterIconCandidate(c))
        .filter((i): i is SectionSpecIcon => i !== null),
      backgroundBrightness: rr.features.backgroundBrightness,
      backgroundColor: rr.backgroundColor,
      gradient: rr.gradient,
      gradientSource: rr.gradientSource,
      motionProfile: {
        motionClass: deriveMotionClass(rr.features.motionSignals),
        signals: rr.features.motionSignals,
        animatedElements: rr.motionAnimatedElements,
      },
      dividerAbove: rr.dividerAbove,
      dividerBelow: rr.dividerBelow,
      layout: rr.layout,
      textAlign: (rr as unknown as { textAlign?: 'left' | 'center' | 'right' }).textAlign ?? 'left',
      mediaLayout:
        (rr as unknown as { mediaLayout?: 'image-left' | 'image-right' | null }).mediaLayout ?? null,
      fullBleed: (rr as unknown as { fullBleed?: boolean }).fullBleed ?? false,
      ...(reviews ? { reviews } : {}),
      ...(faqs ? { faqs } : {}),
      ...(cells ? { cells } : {}),
      ...(forms.length > 0 ? { forms } : {}),
      // Persist the section's source HTML for the verbatim fallback ONLY when it
      // fit under the cap — an over-cap section yields truncated (invalid) markup
      // and is therefore not fallback-eligible.
      ...(rr.sectionHtml && rr.sectionHtml.length <= SECTION_HTML_FALLBACK_CAP
        ? { sectionHtml: rr.sectionHtml }
        : {}),
      // Persist the styled snapshot under the same cap — an over-cap snapshot is
      // dropped so the R4b floor falls back to the verbatim sectionHtml path.
      ...(rr.styledHtml && rr.styledHtml.length <= SECTION_HTML_FALLBACK_CAP
        ? { styledHtml: rr.styledHtml }
        : {}),
    };
  });

  const landmarks: SourceLandmark[] = raw.landmarks.map((l) => ({
    role: l.role as SourceLandmark['role'],
    tag: l.tag,
    selector: buildSelector(l.selectorParts as SelectorParts),
    textLength: l.textLength,
    mediaCount: l.mediaCount,
    linkCount: l.linkCount,
  }));
  return { specs, landmarks };
}

/**
 * Run the section collectors over one probe handle, deciding in Node between
 * evaluates. Every evaluate shares `budget`, so the walk as a whole stays
 * bounded by the caller's timeout and fails with the same reason when spent.
 */
async function collectRawSections(
  page: Page,
  budget: ReturnType<typeof evaluationBudget>,
): Promise<{ rows: RawSection[]; landmarks: PageFacts['landmarks'] }> {
  const pending = page.evaluateHandle(createSectionProbe) as Promise<JSHandle<SectionProbe>>;
  const probe = await budget(pending).catch((error: unknown) => {
    void pending.then((handle) => handle.dispose(), () => {});
    // failure-class: operational
    return Promise.reject(error);
  });
  try {
    const candidates = await budget(probe.evaluate(collectSectionCandidates));
    const ids = chooseSectionBands(candidates);
    const pageFacts = await budget(probe.evaluate(collectPageFacts));
    if (ids.length === 0) return { rows: [], landmarks: pageFacts.landmarks };
    const text = await budget(probe.evaluate(collectSectionText, { ids }));
    const media = await budget(probe.evaluate(collectSectionMedia));
    const controls = await budget(probe.evaluate(collectSectionControls));
    const hostCandidates = await budget(probe.evaluate(collectGridHostCandidates));
    const hosts = hostCandidates.map((candidates) => pickGridHost(candidates, pageFacts.innerWidth));
    const grid = await budget(probe.evaluate(collectSectionGrid, { hosts }));
    const style = await budget(probe.evaluate(collectSectionStyle));
    const markup = await budget(probe.evaluate(collectSectionMarkup));
    const pageBackground = pageBackgroundGradient(pageFacts);
    const rows = text.map((t, i) =>
      assembleRawSection(
        { text: t, media: media[i]!, controls: controls[i]!, grid: grid[i]!, style: style[i]!, markup: markup[i]! },
        pageFacts,
        pageBackground,
      ),
    );
    return { rows, landmarks: pageFacts.landmarks };
  } finally {
    await probe.dispose().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// extractFullFromUrl — navigation entry point. Launches Chromium via the repo's
// shared connectBrowser helper (same as screenshotter.ts), navigates, settles,
// triggers lazy-load, runs extractFull, then tears down. Same-origin enforced.
// ---------------------------------------------------------------------------

/**
 * Walk a SAVED settled-HTML capture (`<outputDir>/html/<slug>.html`) instead of
 * re-navigating the live site. The saved file is the serialized post-settle DOM
 * from the screenshot phase — the same page state the source screenshots show —
 * so specs derived from it stay coherent with screenshots/manifest and are
 * immune to live-site drift, carousel/slide nondeterminism, and headless
 * hydration differences (the failure mode: a schema bump invalidates every
 * cached spec and the live re-capture days later disagrees with every other
 * artifact). Scripts are stripped before render (same policy as the
 * segmentation fixture harness): the DOM is already the rendered state, and
 * re-running the builder runtime would re-hydrate/mutate it. Subresources
 * (CSS/images) still load over the network so computed styles are real.
 *
 * The document is served via route-fulfill at the ORIGINAL url so
 * document.baseURI is the source origin and relative hrefs/srcs resolve
 * exactly as they did at capture time.
 */
export async function extractFullFromSavedHtml(
  html: string,
  url: string,
  mediaMap: Record<string, string>,
  opts: { timeoutMs?: number; settleMs?: number } = {},
): Promise<{ specs: SectionSpec[]; landmarks: SourceLandmark[] }> {
  enforceSameOrigin(url, [url]);
  const stripped = html.replace(/<script[\s\S]*?<\/script>/gi, '');

  const browser = await launchChromium();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: true,
  });
  await context.addInitScript(`
    if (typeof globalThis.__name === 'undefined') {
      globalThis.__name = function (fn) { return fn; };
    }
  `);

  try {
    const page = await context.newPage();
    const docUrl = new URL(url).href;
    await page.route('**/*', (route) => {
      if (route.request().url() === docUrl) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: stripped });
      }
      return route.continue();
    });
    await page.goto(docUrl, { waitUntil: 'load', timeout: 30_000 });
    await waitForStable(page);
    await triggerLazyLoad(page);
    return await extractFull(page, mediaMap, opts.timeoutMs ?? 15_000);
  } finally {
    try {
      await context.close();
    } catch {
      /* best-effort */
    }
    try {
      await browser.close();
    } catch {
      /* best-effort */
    }
  }
}

export async function extractFullFromUrl(
  url: string,
  mediaMap: Record<string, string>,
  opts: { timeoutMs?: number; settleMs?: number } = {},
): Promise<{ specs: SectionSpec[]; landmarks: SourceLandmark[] }> {
  // Same-origin hygiene: a single URL trivially shares its own origin, but this
  // also normalizes/validates the URL the same way the capture pipeline does.
  enforceSameOrigin(url, [url]);

  const browser = await launchChromium();

  // Polyfill tsx/esbuild's __name helper inside the page (mirrors screenshotter).
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: true,
  });
  await context.addInitScript(`
    if (typeof globalThis.__name === 'undefined') {
      globalThis.__name = function (fn) { return fn; };
    }
  `);

  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
    await waitForStable(page);
    await triggerLazyLoad(page);
    return await extractFull(page, mediaMap, opts.timeoutMs ?? 15_000);
  } finally {
    try {
      await context.close();
    } catch {
      /* best-effort */
    }
    try {
      await browser.close();
    } catch {
      /* best-effort */
    }
  }
}
