// src/lib/replicate/section-extract-decisions.ts
//
// Node-side decisions for the fidelity section walk (`extractFull`). The
// in-page collectors in section-extract-facts.ts read the live document and
// return plain facts; every threshold, vote, ordering and merge over those
// facts lives here, so a browser-free fixture test covers it. A decision that
// feeds a later collection (which bands are sections, which descendant hosts a
// section's card grid) runs here between two evaluates.
//

import type { SectionFeatures, SectionSpecLayout, RawForm } from './section-extract.js';
import type { SelectorParts } from './section-selector.js';

// ---------------------------------------------------------------------------
// Fact shapes (returned by the in-page collectors)
// ---------------------------------------------------------------------------

/** Geometry and containment of one element the candidate collector registered. */
export interface RegisteredElementFact {
  /** Math.round(rect.top + scrollY). */
  absTop: number;
  /** Viewport rect top (unrounded). */
  rectTop: number;
  height: number;
  width: number;
  /** Registered element ids among this element's ancestors, nearest first. */
  ancestors: number[];
  /** For a semantic candidate: its <section> ancestors below <body>, nearest first. */
  sectionAncestors?: number[];
  /** For a <section> ancestor of a semantic candidate. */
  visible?: boolean;
  /** For a <section> ancestor: viewport tops of its h1-h6 with a painted box. */
  headingTops?: number[];
}

export interface SectionCandidateFacts {
  minimumSectionWidth: number;
  /** Registered facts, indexed by element id. */
  elements: RegisteredElementFact[];
  /** Visible, eligible, large semantic elements in document order. */
  semantic: number[];
  /** Y-band candidates (large, carrying an image or real text) in document order. */
  band: number[];
  /** Visible, eligible <section> tiles in document order. */
  tiles: number[];
  bodyScrollHeight: number;
  documentScrollHeight: number;
}

export interface DividerFact {
  top: number;
  width: number;
  height: number;
  color: string;
}

export interface GradientLayerFact {
  /** rect.top + scrollY (unrounded). */
  top: number;
  height: number;
  width: number;
  /** backgroundImage, capped at 400 chars. */
  image: string;
}

export interface PageFacts {
  dividers: DividerFact[];
  gradientLayers: GradientLayerFact[];
  bodyScrollHeight: number;
  innerWidth: number;
  innerHeight: number;
  location: { href: string; origin: string };
  landmarks: Array<{
    role: string;
    tag: string;
    selectorParts: SelectorParts;
    textLength: number;
    mediaCount: number;
    linkCount: number;
  }>;
}

export interface BoxFact {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TextRunFact {
  text: string;
  /** parseFloat(fontSize) || 0, unrounded. */
  size: number;
  family: string;
  lh: number;
}

/** Text, counts and layout geometry of one section. */
export interface SectionTextFacts {
  tag: string;
  role: string | null;
  selectorParts: SelectorParts;
  top: number;
  height: number;
  width: number;
  padding: string;
  backgroundColor: string;
  textLength: number;
  hasQuote: boolean;
  headings: TextRunFact[];
  paragraphs: Array<TextRunFact & { inButton: boolean }>;
  paragraphCount: number;
  buttonCount: number;
  svgCount: number;
  videoCount: number;
  /** Raw computed textAlign of headings then paragraphs. */
  textAligns: string[];
  /** Absolute boxes of headings, paragraphs, images and buttons (padding probe). */
  contentBoxes: BoxFact[];
  /** Viewport boxes of the section's <img> elements. */
  imageBoxes: BoxFact[];
  /** Viewport boxes of headings then paragraphs. */
  textBoxes: BoxFact[];
  innerWidth: number;
  ownBgImage: boolean;
  /** Descendants carrying a raster/url background image. */
  bgImageBoxes: Array<{ width: number; height: number }>;
}

export interface ImageFact {
  src: string;
  alt: string;
  naturalWidth: number;
  naturalHeight: number;
  width: number;
  height: number;
}

export interface RawSectionImage {
  src: string;
  alt: string;
  kind: 'img' | 'background';
  w: number;
  h: number;
}

export interface RawIconCandidate {
  kind: 'svg' | 'glyph';
  markup?: string;
  glyph?: string;
  fontFamily?: string;
  width: number;
  height: number;
}

export interface SectionMediaFacts {
  foreground: ImageFact[];
  /** Background urls on the section and its descendants (unfiltered by size). */
  ownBackgrounds: Array<{ urls: string[]; alt: string; width: number; height: number }>;
  /** Out-of-subtree raster backgrounds and <img> layers within the section's band. */
  bandLayers: RawSectionImage[];
  iconCandidates: RawIconCandidate[];
}

export interface ButtonFact {
  /** textContent trimmed, capped at 100 (buttonLabels). */
  rawLabel: string;
  /** whitespace-normalized textContent, capped at 100. */
  label: string;
  href: string;
  backgroundColor: string;
  color: string | null;
  svg: { markup: string; left: number; width: number; height: number } | null;
  textBox: { left: number; width: number } | null;
}

export interface SectionControlFacts {
  buttons: ButtonFact[];
  forms: RawForm[];
}

export interface GridHostCandidateFact {
  kidCount: number;
  uniformTag: boolean;
  withImg: number;
  horiz: boolean;
  kidBoxes: Array<{ top: number; width: number }>;
}

export interface RawCellFacts {
  texts: Array<{ t: string; size: number; family: string; lh: number }>;
  image: { src: string; alt: string; w: number; h: number } | null;
  svg: { markup: string; left: number; right: number; width: number; height: number } | null;
  button: string;
  cell: { color: string; radius: number; width: number; height: number; box: BoxFact };
  /** Descendants with a non-transparent background, in document order. */
  layers: Array<{ color: string; radius: number; box: BoxFact }>;
  /** Content elements (centers checked against the card box in Node). */
  content: Array<{ tag: string; textAlign: string; box: BoxFact }>;
}

export interface SectionGridFacts {
  repeatedChildren: SectionFeatures['repeatedChildren'];
  cells: RawCellFacts[];
  hostDisplay: string;
  hostFlexDirection: string;
  hostGap: string;
  hasStarRating: boolean;
}

export interface SectionStyleFacts {
  /** Motion signal lists for each signalling element in [section, ...descendants]. */
  motion: string[][];
  own: { color: string; image: string };
  /** Up to four ancestors below <body>, nearest first. */
  ancestors: Array<{ color: string; image: string }>;
  width: number;
  /** Descendants with a non-transparent background color. */
  layers: Array<{ color: string; top: number; height: number; width: number }>;
  /** Indexes into PageFacts.gradientLayers unrelated to this section. */
  unrelatedGradients: number[];
}

export interface SectionMarkupFacts {
  sectionHtml: string;
  styledHtml: string;
}

// ---------------------------------------------------------------------------
// Section detection
// ---------------------------------------------------------------------------

const HEAD_GAP = 80;
const GAP_MIN = 400;
const MAX_SECTIONS = 25;

type Band = { band: number; id: number };

/**
 * Choose the section elements from the candidate facts, in page order. Returns
 * registered element ids (at most 25).
 */
export function chooseSectionBands(f: SectionCandidateFacts): number[] {
  const el = (id: number) => f.elements[id]!;
  const contains = (outer: number, inner: number) => outer === inner || el(inner).ancestors.includes(outer);

  const semanticWinners = f.semantic.filter(
    (id) => !f.semantic.some((other) => other !== id && contains(id, other) && el(other).height >= 200),
  );

  // Promote an inner content section back to its heading-bearing parent.
  // Page builders (Wix) nest the cards/content in their OWN <section> inside
  // the authored section, so the innermost de-nest above keeps the inner
  // content section and drops the parent that carries the section heading.
  // If a kept winner's nearest ancestor <section> begins a heading-height
  // above it with an actual heading in that lead region, and that ancestor
  // wraps ONLY this winner, use the ancestor.
  const promote = (id: number): number => {
    const er = el(id);
    for (const p of er.sectionAncestors ?? []) {
      const pr = el(p);
      if (!pr.visible) continue;
      if (pr.width >= f.minimumSectionWidth && er.rectTop - pr.rectTop >= HEAD_GAP) {
        const headInLead = (pr.headingTops ?? []).some((t) => t >= pr.rectTop - 4 && t < er.rectTop);
        const wrapsOnlyThis = !semanticWinners.some((o) => o !== id && contains(p, o));
        if (headInLead && wrapsOnlyThis) return p;
      }
    }
    return id;
  };
  const promotedWinners = [...new Set(semanticWinners.map(promote))];

  // Y-band clustering: bucket candidates into 300px bands and keep the
  // SMALLEST qualifying element per band (avoids picking giant wrapper divs).
  const pickBandWinners = (candidates: number[]): Band[] => {
    const bands = new Map<number, number[]>();
    for (const id of candidates) {
      const band = Math.round(el(id).absTop / 300) * 300;
      if (!bands.has(band)) bands.set(band, []);
      bands.get(band)!.push(id);
    }
    const winners: Band[] = [];
    for (const [band, ids] of bands) {
      ids.sort((a, b) => el(a).width * el(a).height - el(b).width * el(b).height);
      winners.push({ band, id: ids[0]! });
    }
    winners.sort((a, b) => a.band - b.band);
    return winners;
  };

  let bandWinners: Band[];
  if (promotedWinners.length >= 3) {
    // HYBRID pages leave large vertical gaps between semantic landmarks where
    // div-based page-builder bands live. Fill each gap taller than GAP_MIN with
    // band winners whose top falls inside it.
    const base = promotedWinners.map((id) => ({ band: el(id).absTop, id })).sort((a, b) => a.band - b.band);
    const sortedCovers = base
      .map((w) => {
        const top = el(w.id).absTop;
        return { top, bottom: top + Math.round(el(w.id).height) };
      })
      .sort((a, b) => a.top - b.top);
    const gapRanges: Array<[number, number]> = [];
    let cursor = 0;
    for (const c of sortedCovers) {
      if (c.top - cursor > GAP_MIN) gapRanges.push([cursor, c.top]);
      cursor = Math.max(cursor, c.bottom);
    }
    const fillers: Band[] = [];
    for (const [lo, hi] of gapRanges) {
      const within = f.band.filter((id) => {
        const t = el(id).absTop;
        return t >= lo && t < hi && !base.some((b) => contains(id, b.id));
      });
      for (const w of pickBandWinners(within)) fillers.push(w);
    }
    bandWinners = base.concat(fillers).sort((a, b) => a.band - b.band);
  } else {
    // Prefer top-level <section> tiles when they vertically TILE the page;
    // otherwise fall back to the Y-band scan (a div-only page-builder export).
    const outerTiles = f.tiles.filter((id) => !f.tiles.some((o) => o !== id && contains(o, id)));
    const sortedTiles = outerTiles
      .map((id) => {
        const top = el(id).absTop;
        return { top, bottom: top + Math.round(el(id).height), id };
      })
      .sort((a, b) => a.top - b.top);
    const pageH = Math.max(
      f.bodyScrollHeight,
      f.documentScrollHeight,
      sortedTiles.length ? sortedTiles[sortedTiles.length - 1]!.bottom : 0,
    );
    let covered = 0;
    let cursor = 0;
    for (const t of sortedTiles) {
      const lo = Math.max(cursor, t.top);
      if (t.bottom > lo) covered += t.bottom - lo;
      cursor = Math.max(cursor, t.bottom);
    }
    if (sortedTiles.length >= 2 && pageH > 0 && covered / pageH >= 0.6) {
      bandWinners = sortedTiles.map((t) => ({ band: t.top, id: t.id }));
    } else {
      bandWinners = pickBandWinners(f.band);
    }
  }

  // De-nest: drop any winner CONTAINED by another kept winner.
  bandWinners = bandWinners.filter((w) => !bandWinners.some((o) => o.id !== w.id && contains(o.id, w.id)));

  // Near-duplicate collapse (desktop/mobile DOM variants): when two winners
  // share a Y band (±40px) keep the TALLER one.
  const deduped: Band[] = [];
  for (const w of bandWinners) {
    const collidedIdx = deduped.findIndex((d) => Math.abs(d.band - w.band) < 40);
    if (collidedIdx === -1) {
      deduped.push(w);
      continue;
    }
    if (el(w.id).height > el(deduped[collidedIdx]!.id).height) deduped[collidedIdx] = w;
  }
  return deduped.slice(0, MAX_SECTIONS).map((w) => w.id);
}

// ---------------------------------------------------------------------------
// Colors and page-level attribution
// ---------------------------------------------------------------------------

export const isGradient = (v: string | null | undefined): boolean => typeof v === 'string' && /gradient\(/.test(v);
export const isTransparent = (v: string | null | undefined): boolean =>
  !v || v === 'rgba(0, 0, 0, 0)' || v === 'transparent';

export function luma(rgb: string | null): number {
  if (!rgb) return 255;
  const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return 255;
  return Math.round(0.299 * parseInt(m[1]!, 10) + 0.587 * parseInt(m[2]!, 10) + 0.114 * parseInt(m[3]!, 10));
}

/** `rgb(r, g, b)` for a color more than half opaque, else null. */
export function opaqueRgb(c: string | null): string | null {
  const m = c && c.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/);
  if (!m) return null;
  const a = m[4] === undefined ? 1 : parseFloat(m[4]);
  return a > 0.5 ? `rgb(${m[1]}, ${m[2]}, ${m[3]})` : null;
}

/** The largest page-spanning gradient layer's background image, if any. */
export function pageBackgroundGradient(page: Pick<PageFacts, 'gradientLayers' | 'bodyScrollHeight' | 'innerWidth'>): string | null {
  const cands = page.gradientLayers.filter(
    (l) => l.height >= page.bodyScrollHeight * 0.8 && l.width >= page.innerWidth * 0.6,
  );
  if (cands.length === 0) return null;
  cands.sort((a, b) => b.width * b.height - a.width * a.height);
  return cands[0]!.image;
}

/** Dividers bracketing a band. */
export function bracketingDividers(
  dividers: DividerFact[],
  top: number,
  bottom: number,
): { above: DividerFact | null; below: DividerFact | null } {
  return {
    above: dividers.find((d) => Math.abs(d.top - top) <= 40 && d.top <= top + 10) || null,
    below: dividers.find((d) => Math.abs(d.top - bottom) <= 40 && d.top >= bottom - 40) || null,
  };
}

export type EffectiveBackground = { color: string | null; image: string | null; source: string | null };

const rgbAverage = (v: string): number | null => {
  const mm = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(v);
  return mm ? (Number(mm[1]) + Number(mm[2]) + Number(mm[3])) / 3 : null;
};
const nearWhite = (v: string | null): boolean => {
  if (!v) return false;
  const lum = rgbAverage(v);
  return lum !== null && lum >= 248;
};
/** A semi-transparent layer is an overlay/scrim, not the section's solid background. */
const semiTransparent = (v: string | null): boolean => {
  const mm = /rgba?\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/.exec(v || '');
  return mm ? Number(mm[1]) < 0.85 : false;
};

/**
 * The background a viewer sees behind a section: its own, then up to four
 * ancestors, then a full-span descendant color layer (page builders paint the
 * band color on an underlay), then an overlapping sibling gradient.
 */
export function effectiveBackground(
  s: Pick<SectionStyleFacts, 'own' | 'ancestors' | 'width' | 'layers' | 'unrelatedGradients'>,
  gradientLayers: GradientLayerFact[],
  top: number,
  bottom: number,
): EffectiveBackground {
  const out: EffectiveBackground = { color: null, image: null, source: null };
  if (!isTransparent(s.own.color)) {
    out.color = s.own.color;
    out.source = 'wrapper';
  }
  if (s.own.image && s.own.image !== 'none') {
    out.image = s.own.image.slice(0, 400);
    out.source = 'wrapper';
  }
  for (const a of s.ancestors) {
    if (!out.image && a.image && a.image !== 'none') {
      out.image = a.image.slice(0, 400);
      out.source = 'ancestor';
    }
    if (!out.color && !isTransparent(a.color)) {
      out.color = a.color;
      if (!out.source) out.source = 'ancestor';
    }
    if (out.image && isGradient(out.image)) break;
  }
  if (!out.color || nearWhite(out.color)) {
    const secH = bottom - top;
    let bestColor: string | null = null;
    let bestArea = 0;
    for (const d of s.layers) {
      if (isTransparent(d.color) || semiTransparent(d.color) || nearWhite(d.color)) continue;
      const vOverlap = Math.max(0, Math.min(d.top + d.height, bottom) - Math.max(d.top, top));
      // A full-bleed layer (≥90% width) or a content-width band (≥50% width),
      // both spanning ≥90% of the section height; largest area wins.
      const fullBleed = vOverlap >= secH * 0.9 && d.width >= s.width * 0.9;
      const contentBand = vOverlap >= secH * 0.9 && d.width >= s.width * 0.5;
      if (fullBleed || contentBand) {
        const area = vOverlap * d.width;
        if (area > bestArea) {
          bestColor = d.color;
          bestArea = area;
        }
      }
    }
    if (bestColor) {
      out.color = bestColor;
      out.source = 'bg-layer';
    }
  }
  if (!out.image || !isGradient(out.image)) {
    const sectionH = bottom - top;
    for (const index of s.unrelatedGradients) {
      const c = gradientLayers[index]!;
      const overlap = Math.max(0, Math.min(c.top + c.height, bottom) - Math.max(c.top, top));
      if (overlap >= sectionH * 0.8 && c.width >= 600) {
        out.image = c.image.slice(0, 400);
        out.source = 'sibling';
        break;
      }
    }
  }
  return out.color || out.image ? out : { color: null, image: null, source: null };
}

// ---------------------------------------------------------------------------
// Text, alignment and geometry
// ---------------------------------------------------------------------------

const BODY_TEXT_MAX = 8000;

/** Source-verbatim body copy: visible <p>/<li> text, deduped, outside buttons. */
export function bodyCopy(paragraphs: SectionTextFacts['paragraphs']): TextRunFact[] {
  const seen = new Set<string>();
  const out: TextRunFact[] = [];
  for (const p of paragraphs) {
    if (p.inButton) continue;
    const t = p.text;
    if (t.length < 5 || t.length > BODY_TEXT_MAX) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push({ text: t, size: p.size, family: p.family, lh: p.lh });
  }
  return out;
}

/** Majority computed text-align (start/justify → left, end → right; first wins ties). */
export function dominantTextAlign(values: string[]): 'left' | 'center' | 'right' {
  let align: 'left' | 'center' | 'right' = 'left';
  const votes: Record<string, number> = {};
  for (const raw of values) {
    let a = raw || 'left';
    if (a === 'start') a = 'left';
    else if (a === 'end') a = 'right';
    else if (a === 'justify') a = 'left';
    if (a !== 'left' && a !== 'center' && a !== 'right') a = 'left';
    votes[a] = (votes[a] || 0) + 1;
  }
  let best = -1;
  for (const k of Object.keys(votes)) {
    if (votes[k]! > best) {
      best = votes[k]!;
      align = k as 'left' | 'center' | 'right';
    }
  }
  return align;
}

/**
 * Vertical whitespace measured geometrically: the gap between the section box
 * and its content's bounding box, clamped to [0, 40% of the section height].
 */
export function verticalPadding(
  contentBoxes: BoxFact[],
  top: number,
  height: number,
): { padTopPx: number; padBottomPx: number } {
  const bottom = top + height;
  let cTop = Infinity;
  let cBot = -Infinity;
  for (const cr of contentBoxes) {
    if (cr.width < 1 || cr.height < 1) continue;
    if (cr.top < cTop) cTop = cr.top;
    if (cr.bottom > cBot) cBot = cr.bottom;
  }
  if (cTop === Infinity) return { padTopPx: 0, padBottomPx: 0 };
  const cap = Math.max(0, Math.round(height * 0.4));
  return {
    padTopPx: Math.min(cap, Math.max(0, Math.round(cTop - top))),
    padBottomPx: Math.min(cap, Math.max(0, Math.round(bottom - cBot))),
  };
}

/**
 * Is the dominant image placed BESIDE the text (a two-column media-text row),
 * and on which side? Only text vertically overlapping the image counts.
 */
export function mediaLayoutOf(imageBoxes: BoxFact[], textBoxes: BoxFact[]): 'image-left' | 'image-right' | null {
  const bigImg = imageBoxes
    .filter((r) => Math.min(r.width, r.height) >= 200)
    .sort((a, b) => b.width * b.height - a.width * a.height)[0];
  if (!bigImg) return null;
  let tl = Infinity;
  let tr = -Infinity;
  let beside = 0;
  for (const r of textBoxes) {
    if (r.width < 1 || r.height < 1) continue;
    const vOverlap = Math.min(r.bottom, bigImg.bottom) - Math.max(r.top, bigImg.top);
    if (vOverlap <= 0) continue;
    tl = Math.min(tl, r.left);
    tr = Math.max(tr, r.right);
    beside++;
  }
  if (beside === 0) return null;
  const horizDisjoint = bigImg.right <= tl + 8 || bigImg.left >= tr - 8;
  if (!horizDisjoint) return null;
  return bigImg.right <= tl + 8 ? 'image-left' : 'image-right';
}

/** Does the section carry an image spanning ~the full viewport width? */
export function isFullBleed(t: Pick<SectionTextFacts, 'imageBoxes' | 'innerWidth' | 'width' | 'ownBgImage' | 'bgImageBoxes'>): boolean {
  const vw = t.innerWidth || 1280;
  const FULL = vw * 0.92;
  for (const ir of t.imageBoxes) {
    if (ir.width >= FULL && ir.height >= 100) return true;
  }
  if (t.width >= FULL) {
    if (t.ownBgImage) return true;
    for (const dr of t.bgImageBoxes) {
      if (dr.width >= FULL && dr.height >= 200) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Images, buttons and grids
// ---------------------------------------------------------------------------

const STORE_BADGE =
  /(app[-_ ]?store|appstore|google[-_ ]?play|googleplay|download[-_ ]on[-_ ]the|get[-_ ]it[-_ ]on|play[-_ ]?store|badge[-_]?(?:ios|android|apple|google))/i;
export const isStoreBadge = (img: { src?: string; alt?: string }): boolean =>
  STORE_BADGE.test(img.alt || '') || STORE_BADGE.test(img.src || '');

/** Foreground images wider than 40px (natural size, else rendered size). */
export function foregroundImages(facts: ImageFact[]): RawSectionImage[] {
  return facts
    .map((img) => ({
      src: img.src,
      alt: img.alt,
      kind: 'img' as const,
      w: img.naturalWidth || Math.round(img.width),
      h: img.naturalHeight || Math.round(img.height),
    }))
    .filter((i) => i.src && i.w > 40);
}

/** Section/descendant backgrounds of at least 80×60, then the band layers. */
export function backgroundImages(m: Pick<SectionMediaFacts, 'ownBackgrounds' | 'bandLayers'>): RawSectionImage[] {
  const out: RawSectionImage[] = [];
  for (const d of m.ownBackgrounds) {
    for (const u of d.urls) {
      if (d.width < 80 || d.height < 60) continue;
      out.push({ src: u.slice(0, 400), alt: d.alt, kind: 'background', w: Math.round(d.width), h: Math.round(d.height) });
    }
  }
  return out.concat(m.bandLayers);
}

/** Dedupe images by params-stripped src, keeping first occurrence. */
export function dedupeImages(images: RawSectionImage[]): RawSectionImage[] {
  const seen = new Set<string>();
  const out: RawSectionImage[] = [];
  for (const im of images) {
    const key = im.src.replace(/([?&])(w|h|q|quality|fit|crop)_[^&]+/g, '$1');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(im);
  }
  return out;
}

export interface RawButton {
  label: string;
  href: string;
  bg: string | null;
  color: string | null;
  icon: { markup: string; w: number; h: number } | null;
  iconAfter: boolean;
}

/** Same-origin hrefs become path+query; fragment-only hrefs are dropped. */
export function normalizeButtonHref(raw: string, location: { href: string; origin: string }): string {
  let href = raw;
  if (href && !href.startsWith('#') && !href.startsWith('mailto:') && !href.startsWith('tel:')) {
    try {
      const u = new URL(href, location.href);
      href = u.origin === location.origin ? `${u.pathname}${u.search}` : u.href;
    } catch {
      /* keep raw */
    }
  }
  return href.startsWith('#') ? '' : href;
}

export function shapeButtons(facts: ButtonFact[], location: { href: string; origin: string }): RawButton[] {
  return facts
    .map((b): RawButton => {
      let icon: RawButton['icon'] = null;
      let iconAfter = false;
      if (b.svg && b.svg.width > 0 && b.svg.width <= 80 && b.svg.height > 0 && b.svg.height <= 80) {
        icon = { markup: b.svg.markup, w: Math.round(b.svg.width), h: Math.round(b.svg.height) };
        if (b.textBox && b.textBox.width > 0) iconAfter = b.svg.left >= b.textBox.left;
      }
      return {
        label: b.label,
        href: normalizeButtonHref(b.href, location),
        bg: opaqueRgb(b.backgroundColor),
        color: b.color || null,
        icon,
        iconAfter,
      };
    })
    .filter((b) => b.label || b.icon)
    .slice(0, 12);
}

/**
 * The tightest content wrapper whose visible children form a uniform repeated
 * card/column set. Returns the candidate index, or -1.
 */
export function pickGridHost(candidates: GridHostCandidateFact[], vw: number): number {
  let best = -1;
  let bestScore = -1;
  candidates.forEach((c, index) => {
    const rowMates = c.kidBoxes.reduce(
      (max, a) => Math.max(max, c.kidBoxes.filter((b) => Math.abs(b.top - a.top) <= 24).length),
      1,
    );
    const narrowChildren = c.kidBoxes.every((r) => r.width <= vw * 0.85);
    const tiledTracks = narrowChildren ? rowMates : 1;
    const countFit = c.kidCount >= 2 && c.kidCount <= 6 ? 1 : 0.3;
    const score =
      (c.uniformTag ? 2 : 0) +
      c.withImg * 3 +
      (c.horiz ? 1.5 : 0) +
      countFit +
      c.kidCount * 0.05 +
      (tiledTracks >= 2 ? tiledTracks * 0.4 : 0);
    if (score > bestScore) {
      best = index;
      bestScore = score;
    }
  });
  return best;
}

export function childLayoutOf(display: string, flexDirection: string): SectionSpecLayout['childLayout'] {
  if (display === 'grid' || display === 'inline-grid') return 'grid';
  if (display === 'flex' || display === 'inline-flex') return flexDirection === 'column' ? 'flex-column' : 'flex-row';
  return 'stack';
}

export interface RawCell {
  texts: Array<{ t: string; size: number; family: string; lh: number }>;
  image: { src: string; alt: string; w: number; h: number } | null;
  icon: { markup: string; w: number; h: number } | null;
  button: string;
  bg: string | null;
  radius: number;
  pad: { t: number; r: number; b: number; l: number } | null;
  align: 'left' | 'center' | 'right';
  iconAlign: 'left' | 'center' | 'right';
}

/**
 * Shape one card cell: its surface (own opaque background, else the first
 * large opaque descendant), the geometric inner padding of the content that
 * sits inside that surface, the content alignment vote and the icon placement.
 */
export function shapeCell(c: RawCellFacts): RawCell {
  let icon: RawCell['icon'] = null;
  if (c.svg && c.svg.width > 0 && c.svg.width <= 128 && c.svg.height > 0 && c.svg.height <= 128) {
    icon = { markup: c.svg.markup, w: Math.round(c.svg.width), h: Math.round(c.svg.height) };
  }
  let bg = opaqueRgb(c.cell.color);
  let radius = c.cell.radius;
  let bbr = c.cell.box;
  if (!bg) {
    for (const d of c.layers) {
      const o = opaqueRgb(d.color);
      if (!o) continue;
      if (d.box.width >= c.cell.width * 0.6 && d.box.height >= c.cell.height * 0.5) {
        bg = o;
        bbr = d.box;
        radius = d.radius || radius;
        break;
      }
    }
  }
  const content = c.content.filter((e) => {
    const cx = (e.box.left + e.box.right) / 2;
    const cy = (e.box.top + e.box.bottom) / 2;
    return cx >= bbr.left - 2 && cx <= bbr.right + 2 && cy >= bbr.top - 2 && cy <= bbr.bottom + 2;
  });
  let pad: RawCell['pad'] = null;
  let cl = Infinity;
  let cr = -Infinity;
  let ct = Infinity;
  let cb = -Infinity;
  for (const e of content) {
    if (e.box.width < 2 || e.box.height < 2) continue;
    cl = Math.min(cl, e.box.left);
    cr = Math.max(cr, e.box.right);
    ct = Math.min(ct, e.box.top);
    cb = Math.max(cb, e.box.bottom);
  }
  if (cl !== Infinity) {
    const cap = Math.max(8, Math.round(Math.min(bbr.width, bbr.height) * 0.5));
    pad = {
      t: Math.min(cap, Math.max(0, Math.round(ct - bbr.top))),
      r: Math.min(cap, Math.max(0, Math.round(bbr.right - cr))),
      b: Math.min(cap, Math.max(0, Math.round(bbr.bottom - cb))),
      l: Math.min(cap, Math.max(0, Math.round(cl - bbr.left))),
    };
  }
  const align = dominantTextAlign(content.filter((e) => e.tag !== 'img' && e.tag !== 'svg').map((e) => e.textAlign));
  let iconAlign: RawCell['iconAlign'] = align;
  if (c.svg && cl !== Infinity) {
    const leftGap = c.svg.left - cl;
    const rightGap = cr - c.svg.right;
    iconAlign = Math.abs(leftGap - rightGap) < 24 ? 'center' : leftGap < rightGap ? 'left' : 'right';
  }
  return {
    texts: c.texts.slice(0, 14),
    image: c.image,
    icon,
    button: c.button.slice(0, 80),
    bg,
    radius: Math.round(radius),
    pad,
    align,
    iconAlign,
  };
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

export type RawSectionGradientSource = 'wrapper' | 'ancestor' | 'sibling' | 'pageBackground' | 'inherited' | null;

/** Raw per-section payload, before classification and spec shaping. */
export interface RawSection {
  features: SectionFeatures;
  headings: string[];
  headingSizes: number[];
  headingFamilies: string[];
  headingLineHeights: number[];
  bodyText: string[];
  bodyTextSizes: number[];
  bodyFamilies: string[];
  bodyLineHeights: number[];
  buttonLabels: string[];
  buttons: RawButton[];
  images: RawSectionImage[];
  iconCandidates: RawIconCandidate[];
  backgroundColor: string;
  gradient: string | null;
  gradientSource: RawSectionGradientSource;
  dividerAbove: { color: string; thickness: number } | null;
  dividerBelow: { color: string; thickness: number } | null;
  layout: SectionSpecLayout;
  textAlign: 'left' | 'center' | 'right';
  mediaLayout: 'image-left' | 'image-right' | null;
  fullBleed: boolean;
  motionAnimatedElements: number;
  sectionHtml: string;
  styledHtml: string;
  cells: RawCell[];
  forms: RawForm[];
  selectorParts: SelectorParts;
}

export interface SectionFacts {
  text: SectionTextFacts;
  media: SectionMediaFacts;
  controls: SectionControlFacts;
  grid: SectionGridFacts;
  style: SectionStyleFacts;
  markup: SectionMarkupFacts;
}

/** Fold one section's facts into the raw section the spec builder consumes. */
export function assembleRawSection(s: SectionFacts, page: PageFacts, pageBackground: string | null): RawSection {
  const t = s.text;
  const top = t.top;
  const height = t.height;
  const bottom = top + height;
  const viewportH = page.innerHeight;

  const headingData = t.headings
    .map((h) => ({ text: h.text, size: Math.round(h.size), family: h.family, lh: h.lh }))
    .filter((h) => h.text)
    .slice(0, 12);
  const maxHeadingPx = t.headings.reduce((max, h) => (h.size > max ? h.size : max), 0);
  const body = bodyCopy(t.paragraphs);

  const fgImages = foregroundImages(s.media.foreground);
  const bgImages = backgroundImages(s.media);
  const allImages = dedupeImages([...fgImages, ...bgImages]);

  const motionSet = new Set<string>();
  for (const signals of s.style.motion) for (const signal of signals) motionSet.add(signal);
  const motionSignals = [...motionSet];

  const eff = effectiveBackground(s.style, page.gradientLayers, top, bottom);
  const gradient = eff.image && isGradient(eff.image) ? eff.image : null;
  let gradientSource: string | null = gradient ? eff.source : null;
  if (gradient && pageBackground && gradient === pageBackground) gradientSource = 'pageBackground';
  const baseColor = eff.color || t.backgroundColor;
  const backgroundBrightness = luma(baseColor && !isTransparent(baseColor) ? baseColor : 'rgb(255,255,255)');
  const dividers = bracketingDividers(page.dividers, top, bottom);

  const repeatedChildren = s.grid.repeatedChildren;
  const avgImageAspect = fgImages.length
    ? fgImages.reduce((sum, im) => sum + (im.h ? im.w / im.h : 1), 0) / fgImages.length
    : 0;
  const roleHint: SectionFeatures['roleHint'] =
    t.role === 'banner' ? 'banner' : t.role === 'contentinfo' ? 'contentinfo' : t.role === 'navigation' ? 'navigation' : null;

  const features: SectionFeatures = {
    tag: t.tag,
    roleHint,
    top,
    height,
    width: t.width,
    isAboveFold: top < viewportH * 0.5 && height >= viewportH * 0.5,
    viewportRatio: viewportH ? height / viewportH : 0,
    headingCount: t.headings.length,
    maxHeadingPx,
    paragraphCount: t.paragraphCount,
    imageCount: fgImages.length,
    bgImageCount: bgImages.length,
    videoCount: t.videoCount,
    svgCount: t.svgCount,
    buttonCount: t.buttonCount,
    hasQuote: t.hasQuote,
    textLength: t.textLength,
    backgroundBrightness,
    hasGradient: !!gradient,
    repeatedChildren,
    motionSignals,
    avgImageAspect,
    hasStarRating: s.grid.hasStarRating,
    hasStoreBadge: allImages.some((im) => isStoreBadge(im)),
  };

  const { padTopPx, padBottomPx } = verticalPadding(t.contentBoxes, top, height);
  const layout: SectionSpecLayout = {
    containerWidth: t.width,
    padding: t.padding || '0px',
    childLayout: childLayoutOf(s.grid.hostDisplay, s.grid.hostFlexDirection),
    columnCount: repeatedChildren.length,
    gap: s.grid.hostGap && s.grid.hostGap !== 'normal' ? s.grid.hostGap : '0px',
    padTopPx,
    padBottomPx,
  };

  return {
    features,
    headings: headingData.map((h) => h.text),
    headingSizes: headingData.map((h) => h.size),
    headingFamilies: headingData.map((h) => h.family),
    headingLineHeights: headingData.map((h) => h.lh),
    bodyText: body.slice(0, 40).map((b) => b.text),
    bodyTextSizes: body.slice(0, 40).map((b) => Math.round(b.size)),
    bodyFamilies: body.slice(0, 40).map((b) => b.family),
    bodyLineHeights: body.slice(0, 40).map((b) => b.lh),
    buttonLabels: s.controls.buttons.map((b) => b.rawLabel).filter(Boolean).slice(0, 12),
    buttons: shapeButtons(s.controls.buttons, page.location),
    images: allImages.slice(0, 36),
    iconCandidates: s.media.iconCandidates.slice(0, 48),
    backgroundColor: baseColor && !isTransparent(baseColor) ? baseColor : 'rgb(255, 255, 255)',
    gradient,
    gradientSource: gradientSource as RawSectionGradientSource,
    dividerAbove: dividers.above ? { color: dividers.above.color, thickness: dividers.above.height } : null,
    dividerBelow: dividers.below ? { color: dividers.below.color, thickness: dividers.below.height } : null,
    layout,
    textAlign: dominantTextAlign(t.textAligns),
    mediaLayout: mediaLayoutOf(t.imageBoxes, t.textBoxes),
    fullBleed: isFullBleed(t),
    motionAnimatedElements: s.style.motion.length,
    sectionHtml: s.markup.sectionHtml,
    styledHtml: s.markup.styledHtml,
    cells: s.grid.cells.map(shapeCell),
    forms: s.controls.forms,
    selectorParts: t.selectorParts,
  };
}

// ---------------------------------------------------------------------------
// Evaluation budget
// ---------------------------------------------------------------------------

/**
 * One budget across every evaluate of a section walk. Each step races the time
 * left; an exhausted budget rejects with the same reason a single evaluate did.
 */
export function evaluationBudget(timeoutMs: number, now: () => number = Date.now) {
  const deadline = now() + timeoutMs;
  return async <T>(work: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      // failure-class: operational
      timer = setTimeout(() => reject(new Error(`evaluate timeout after ${timeoutMs}ms`)), Math.max(0, deadline - now()));
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
