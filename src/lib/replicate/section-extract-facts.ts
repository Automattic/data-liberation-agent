// src/lib/replicate/section-extract-facts.ts
//
// In-page collectors for the fidelity section walk (`extractFull`). Each
// exported function is serialized into the page by page.evaluate /
// page.evaluateHandle, so it must stay self-contained: no imported values or
// outer bindings. Collectors only read the live document and return plain
// facts; every decision over those facts is in section-extract-decisions.ts
// and runs in Node, between two evaluates when it chooses what the next
// collector reads. Live element references stay in the page, on the probe
// object `createSectionProbe` returns as a JSHandle; each collector receives
// that handle as its first, top-level argument.
//
import type {
  BoxFact,
  ButtonFact,
  GridHostCandidateFact,
  PageFacts,
  RawCellFacts,
  RegisteredElementFact,
  SectionCandidateFacts,
  SectionControlFacts,
  SectionGridFacts,
  SectionMarkupFacts,
  SectionMediaFacts,
  SectionStyleFacts,
  SectionTextFacts,
} from './section-extract-decisions.js';
import type { RawForm } from './section-extract.js';

type SectionState = {
  el: Element;
  top: number;
  bottom: number;
  descendants: Element[];
  headingEls: Element[];
  paragraphEls: Element[];
  imgEls: HTMLImageElement[];
  buttonEls: Element[];
  gridCandidates: Element[];
};

/** The shared in-page helpers and the live elements every collector works on. */
export function createSectionProbe() {
  const elements: Element[] = [];
  const ids = new Map<Element, number>();
  const register = (el: Element): number => {
    let id = ids.get(el);
    if (id === undefined) {
      id = elements.length;
      elements.push(el);
      ids.set(el, id);
    }
    return id;
  };
  const isVisible = (element: Element) =>
    window.__dlaPage.visible(element, { offsetParentOrFixed: true, display: false, visibility: false });
  // Body sections must never come from inside header/footer/nav (chrome is
  // supplied by the theme scaffold parts), nor from an aria-hidden subtree
  // (closed drawers/modals). The landmark elements THEMSELVES stay eligible.
  const CHROME_SELECTOR = 'header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]';
  const isExcludedBodyCandidate = (el: Element): boolean => {
    const hit = el.closest(CHROME_SELECTOR);
    return (hit !== null && hit !== el) || el.closest('[aria-hidden="true"]') !== null;
  };
  const selectorPartsOf = (el: Element) => ({
    tag: el.tagName.toLowerCase(),
    id: (el as HTMLElement).id || null,
    classes: Array.from(el.classList),
    nthOfType: window.__dlaPage.nthOfType(el, 'lowercase'),
  });
  const box = (el: Element): BoxFact => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const isTransparent = (v: string | null | undefined): boolean =>
    !v || v === 'rgba(0, 0, 0, 0)' || v === 'transparent';
  const extractCssUrls = (value: string | null | undefined): string[] => {
    if (!value || value === 'none') return [];
    return Array.from(String(value).matchAll(/url\((['"]?)(.*?)\1\)/g))
      .map((m) => m[2])
      .filter(Boolean)
      .map((u) => {
        try {
          return new URL(u, document.baseURI).href;
        } catch {
          return u;
        }
      });
  };
  const pageUrlKey = (() => {
    try {
      const page = new URL(document.URL);
      page.hash = '';
      page.search = '';
      page.pathname = page.pathname.replace(/\/$/, '') || '/';
      return page.href;
    } catch {
      return '';
    }
  })();
  const resolvedImageSrc = (img: HTMLImageElement): string => {
    const raw = (img.getAttribute('src') || '').trim();
    const srcset = (img.getAttribute('srcset') || '').trim();
    const src = (img.currentSrc || img.src || '').trim();
    if (!raw && !srcset) return '';
    if (!src) return '';
    try {
      const resolved = new URL(src, document.baseURI);
      resolved.hash = '';
      resolved.search = '';
      resolved.pathname = resolved.pathname.replace(/\/$/, '') || '/';
      if (pageUrlKey && resolved.href === pageUrlKey) return '';
    } catch {
      return '';
    }
    return src;
  };
  // Computed typography: primary family (first token, normalized) and the
  // line-height as a unitless ratio ('normal'/unresolved → 0).
  const typo = (el: Element): { family: string; lh: number } => {
    const cs = getComputedStyle(el);
    const family = (cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim().toLowerCase();
    const fs = parseFloat(cs.fontSize) || 0;
    let lh = 0;
    if (cs.lineHeight && cs.lineHeight !== 'normal') {
      const v = parseFloat(cs.lineHeight);
      if (v && fs) lh = Math.round((v / fs) * 100) / 100;
    }
    return { family, lh };
  };
  const ownTextOf = (el: Element) =>
    Array.from(el.childNodes)
      .filter((n) => n.nodeType === 3)
      .map((n) => (n.nodeValue || '').trim());
  const isButtonLike = (d: Element) => {
    const tag = d.tagName.toLowerCase();
    if (tag === 'button') return true;
    if (tag !== 'a') return false;
    const cls = typeof d.className === 'string' ? d.className.toLowerCase() : '';
    return d.getAttribute('role') === 'button' || /\bbtn\b|\bbutton\b/.test(cls);
  };
  // Star-rating markers: glyphs, an "out of 5" / "N reviews" text pattern,
  // rating-class markup, or a tight run of 4-6 same-size small glyph children.
  const STAR_GLYPH = /[★⭐✰✪]/;
  const RATING_TEXT = /\b(out of 5|[0-5](?:\.\d)?\s*\/\s*5|\d+\s*reviews?)\b/i;
  const RATING_CLASS = /(star-?rating|rating-?stars|review-?stars|okendo|yotpo|junip|stamped|loox|judgeme|judge\.me|\bstars?\b)/i;
  const hasStarRating = (root: Element): boolean => {
    const text = root.textContent || '';
    if (STAR_GLYPH.test(text)) return true;
    if (RATING_TEXT.test(text)) return true;
    const nodes = [root, ...Array.from(root.querySelectorAll('*'))];
    for (const n of nodes) {
      const cls = typeof (n as HTMLElement).className === 'string' ? (n as HTMLElement).className : '';
      const al = n.getAttribute('aria-label') || '';
      const lbl = n.getAttribute('data-rating') || n.getAttribute('data-score') || '';
      if (RATING_CLASS.test(cls) || RATING_CLASS.test(al) || /star|rating/i.test(al) || lbl) return true;
    }
    const containers = nodes.filter((n) => {
      const kids = Array.from(n.children).filter(isVisible);
      return kids.length >= 4 && kids.length <= 6;
    });
    for (const c of containers) {
      const kids = Array.from(c.children).filter(isVisible);
      const allSmall = kids.every((k) => {
        const tag = k.tagName.toLowerCase();
        if (tag !== 'svg' && tag !== 'img' && tag !== 'i' && tag !== 'span') return false;
        const kr = k.getBoundingClientRect();
        const side = Math.max(kr.width, kr.height);
        return side > 0 && side <= 28 && Math.abs(kr.width - kr.height) <= 8;
      });
      const tags = new Set(kids.map((k) => k.tagName));
      if (allSmall && tags.size === 1) return true;
    }
    return false;
  };
  const sections: SectionState[] = [];
  const gradientLayers: Element[] = [];
  return {
    elements, register, lookup: (el: Element) => ids.get(el), isVisible, isExcludedBodyCandidate, selectorPartsOf, box, isTransparent,
    extractCssUrls, resolvedImageSrc, typo, ownTextOf, isButtonLike, hasStarRating, sections, gradientLayers,
  };
}

export type SectionProbe = ReturnType<typeof createSectionProbe>;

/** Section-detection candidates: semantic elements, Y-band candidates, tiles. */
export function collectSectionCandidates(probe: SectionProbe): SectionCandidateFacts {
  const { register, isVisible, isExcludedBodyCandidate, elements } = probe;
  const minimumSectionWidth = Math.min(600, window.innerWidth * 0.75);
  const sized = (el: Element, minHeight: number) => {
    const r = el.getBoundingClientRect();
    return r.height >= minHeight && r.width >= minimumSectionWidth;
  };
  const isRoot = (el: Element) => el === document.body || el === document.documentElement;
  const SEMANTIC_SELECTOR =
    'main > section, main > article, section, header, footer, nav, article, aside, [role="region"], [role="banner"], [role="contentinfo"], [role="navigation"]';
  const semantic = Array.from(document.querySelectorAll(SEMANTIC_SELECTOR))
    .filter((el) => isVisible(el) && !isExcludedBodyCandidate(el) && sized(el, 200) && !isRoot(el))
    .map(register);
  // Y-band candidates: big enough to be a content band, carrying an image or real text.
  const band = Array.from(document.body.querySelectorAll('*'))
    .filter((el) => {
      if (!isVisible(el) || isExcludedBodyCandidate(el) || !sized(el, 200)) return false;
      if (el.querySelectorAll('img').length === 0 && (el.textContent || '').trim().length < 20) return false;
      return !isRoot(el);
    })
    .map(register);
  const tiles = Array.from(document.querySelectorAll('section'))
    .filter((el) => isVisible(el) && !isExcludedBodyCandidate(el) && sized(el, 80))
    .map(register);
  // Heading-parent promotion reads each semantic candidate's <section> ancestors.
  const sectionAncestors = new Map<number, number[]>();
  const ancestorFacts = new Map<number, { visible: boolean; headingTops: number[] }>();
  for (const id of semantic) {
    const chain: number[] = [];
    for (let p = elements[id].parentElement; p && !isRoot(p); p = p.parentElement) {
      if (p.tagName !== 'SECTION') continue;
      const pid = register(p);
      chain.push(pid);
      if (!ancestorFacts.has(pid)) {
        const headingTops = Array.from(p.querySelectorAll('h1,h2,h3,h4,h5,h6'))
          .map((h) => h.getBoundingClientRect())
          .filter((hr) => hr.height > 0)
          .map((hr) => hr.top);
        ancestorFacts.set(pid, { visible: isVisible(p), headingTops });
      }
    }
    sectionAncestors.set(id, chain);
  }
  const facts: RegisteredElementFact[] = elements.map((el, id) => {
    const r = el.getBoundingClientRect();
    const ancestors: number[] = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      const pid = probe.lookup(p);
      if (pid !== undefined) ancestors.push(pid);
    }
    return {
      absTop: Math.round(r.top + window.scrollY),
      rectTop: r.top,
      height: r.height,
      width: r.width,
      ancestors,
      ...(sectionAncestors.has(id) ? { sectionAncestors: sectionAncestors.get(id) } : {}),
      ...(ancestorFacts.get(id) ?? {}),
    };
  });
  return {
    minimumSectionWidth,
    elements: facts,
    semantic,
    band,
    tiles,
    bodyScrollHeight: document.body.scrollHeight,
    documentScrollHeight: document.documentElement.scrollHeight,
  };
}

/** Page-wide facts: dividers, gradient layers, viewport, landmarks. */
export function collectPageFacts(probe: SectionProbe): PageFacts {
  const { isVisible, isTransparent } = probe;
  const all = Array.from(document.body.querySelectorAll('*'));
  const dividers: PageFacts['dividers'] = [];
  for (const el of all) {
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.height < 1 || r.height > 4) continue;
    if (r.width < window.innerWidth * 0.6) continue;
    const parent = el.parentElement;
    if (parent && (parent.textContent || '').trim().length > 50) continue;
    const cs = getComputedStyle(el);
    let color: string | null = null;
    if (!isTransparent(cs.backgroundColor)) color = cs.backgroundColor;
    else if (!isTransparent(cs.borderTopColor) && parseFloat(cs.borderTopWidth) >= 1) color = cs.borderTopColor;
    if (!color) continue;
    dividers.push({ top: Math.round(r.top + window.scrollY), width: Math.round(r.width), height: Math.round(r.height), color });
  }
  const gradientLayers: PageFacts['gradientLayers'] = [];
  for (const el of all) {
    if (!isVisible(el)) continue;
    const image = getComputedStyle(el).backgroundImage;
    if (!image || image === 'none' || !/gradient\(/.test(image)) continue;
    const r = el.getBoundingClientRect();
    probe.gradientLayers.push(el);
    gradientLayers.push({ top: r.top + window.scrollY, height: r.height, width: r.width, image: image.slice(0, 400) });
  }
  const LANDMARK_TAGS = ['main', 'nav', 'header', 'footer', 'section', 'article', 'aside'];
  const LANDMARK_SELECTOR = [...LANDMARK_TAGS, '[role="complementary"]'].join(',');
  const roleOfLandmark = (el: Element) =>
    (el.getAttribute('role') || '').trim().toLowerCase() === 'complementary' ? 'complementary' : el.tagName.toLowerCase();
  const isLandmarkElement = (el: Element) =>
    LANDMARK_TAGS.includes(el.tagName.toLowerCase()) || roleOfLandmark(el) === 'complementary';
  const landmarks = Array.from(document.querySelectorAll(LANDMARK_SELECTOR))
    .filter((el) => {
      for (let a = el.parentElement; a; a = a.parentElement) if (isLandmarkElement(a)) return false;
      return true;
    })
    .filter(isVisible)
    .map((el) => ({
      role: roleOfLandmark(el),
      tag: el.tagName.toLowerCase(),
      selectorParts: probe.selectorPartsOf(el),
      textLength: (el.textContent || '').replace(/\s+/g, ' ').trim().length,
      mediaCount: el.querySelectorAll('img,video,picture').length,
      linkCount: el.querySelectorAll('a[href]').length,
    }));
  return {
    dividers,
    gradientLayers,
    bodyScrollHeight: document.body.scrollHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    location: { href: location.href, origin: location.origin },
    landmarks,
  };
}

/**
 * Open the chosen sections and read their text, counts and layout geometry.
 * Keeps each section's content element sets on the probe for later collectors.
 */
export function collectSectionText(probe: SectionProbe, { ids }: { ids: number[] }): SectionTextFacts[] {
  const { isVisible, box, typo } = probe;
  const HEADING_TAGS = /^h[1-6]$/;
  const QUOTE_TEXT = /[“"][^“”"]{40,}[”"]/;
  probe.sections.length = 0;
  return ids.map((id) => {
    const el = probe.elements[id];
    const r = el.getBoundingClientRect();
    const top = Math.round(r.top + window.scrollY);
    const height = Math.round(r.height);
    const cs = getComputedStyle(el);
    const descendants = Array.from(el.querySelectorAll('*')).filter(isVisible);
    // Headings: semantic h1-h6 by full textContent, or styled own text >= 28px.
    // A styled span inside an already-captured heading is not captured again.
    const headingEls: Element[] = [];
    const headings: SectionTextFacts['headings'] = [];
    for (const d of descendants) {
      const tag = d.tagName.toLowerCase();
      const size = parseFloat(getComputedStyle(d).fontSize) || 0;
      if (headingEls.some((h) => h !== d && h.contains(d))) continue;
      let heading = false;
      if (HEADING_TAGS.test(tag)) {
        heading = (d.textContent || '').trim().length > 2;
      } else {
        const ownText = Array.from(d.childNodes).some((n) => n.nodeType === 3 && (n.nodeValue || '').trim().length > 2);
        heading = ownText && size >= 28 && (d.textContent || '').trim().length < 120;
      }
      if (!heading) continue;
      headingEls.push(d);
      headings.push({ text: (d.textContent || '').replace(/\s+/g, ' ').trim(), size, ...typo(d) });
    }
    const paragraphEls = descendants.filter((d) => {
      const tag = d.tagName.toLowerCase();
      return (tag === 'p' || tag === 'li') && (d.textContent || '').trim().length > 4;
    });
    const paragraphs = paragraphEls.map((p) => ({
      inButton: !!(p as HTMLElement).closest('button,[role="button"]'),
      text: (p.textContent || '').replace(/\s+/g, ' ').trim(),
      size: parseFloat(getComputedStyle(p).fontSize) || 0,
      ...typo(p),
    }));
    const imgEls = descendants.filter((d) => d.tagName === 'IMG') as HTMLImageElement[];
    const buttonEls = descendants.filter(probe.isButtonLike);
    const hasQuote =
      descendants.some((d) => d.tagName === 'BLOCKQUOTE' || d.tagName === 'CITE' || d.getAttribute('role') === 'quote') ||
      QUOTE_TEXT.test(el.textContent || '');
    const hasBgImage = (e: Element): boolean => {
      const bi = getComputedStyle(e).backgroundImage;
      return !!bi && bi !== 'none' && /url\(/i.test(bi) && !/^\s*(linear|radial|conic)-gradient/i.test(bi);
    };
    probe.sections.push({ el, top, bottom: top + height, descendants, headingEls, paragraphEls, imgEls, buttonEls, gridCandidates: [] });
    const absolute = (e: Element): BoxFact => {
      const b = box(e);
      return { ...b, top: b.top + window.scrollY, bottom: b.bottom + window.scrollY };
    };
    return {
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role'),
      selectorParts: probe.selectorPartsOf(el),
      top,
      height,
      width: Math.round(r.width),
      padding: cs.padding,
      backgroundColor: cs.backgroundColor,
      textLength: (el.textContent || '').replace(/\s+/g, ' ').trim().length,
      hasQuote,
      headings,
      paragraphs,
      paragraphCount: paragraphEls.length,
      buttonCount: buttonEls.length,
      svgCount: descendants.filter((d) => d.tagName === 'svg' || d.tagName === 'SVG').length,
      videoCount: descendants.filter((d) => d.tagName === 'VIDEO').length,
      textAligns: [...headingEls, ...paragraphEls].map((e) => getComputedStyle(e).textAlign),
      contentBoxes: [...headingEls, ...paragraphEls, ...imgEls, ...buttonEls].map(absolute),
      imageBoxes: imgEls.map(box),
      textBoxes: [...headingEls, ...paragraphEls].map(box),
      innerWidth: window.innerWidth,
      ownBgImage: hasBgImage(el),
      bgImageBoxes: descendants.filter(hasBgImage).map((d) => {
        const dr = d.getBoundingClientRect();
        return { width: dr.width, height: dr.height };
      }),
    };
  });
}

/** Foreground images, backgrounds, in-band layers and icon candidates. */
export function collectSectionMedia(probe: SectionProbe): SectionMediaFacts[] {
  const { isVisible, extractCssUrls, resolvedImageSrc } = probe;
  const RASTER_BG = /\.(?:jpe?g|png|webp|avif|gif)(?:[?#]|$)/i;
  const ICON_FONT_RE =
    /fontawesome|font awesome|material icons|material symbols|glyphicon|dashicons|ionicons|feather|wix-icon|wix madefor icons|icomoon|eicons|elementor icons/;
  const everything = Array.from(document.body.querySelectorAll('*'));
  const allImages = Array.from(document.body.querySelectorAll('img'));
  return probe.sections.map(({ el, top, bottom, descendants, imgEls }) => {
    const foreground = imgEls.map((img) => {
      const ir = img.getBoundingClientRect();
      return {
        src: resolvedImageSrc(img).slice(0, 400),
        alt: img.alt || '',
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        width: ir.width,
        height: ir.height,
      };
    });
    const ownBackgrounds: SectionMediaFacts['ownBackgrounds'] = [];
    for (const d of [el, ...descendants]) {
      const urls = extractCssUrls(getComputedStyle(d).backgroundImage);
      if (urls.length === 0) continue;
      const dr = d.getBoundingClientRect();
      ownBackgrounds.push({
        urls: urls.map((u) => u.slice(0, 400)),
        alt: d.getAttribute('aria-label') || d.getAttribute('title') || '',
        width: dr.width,
        height: dr.height,
      });
    }
    // Large raster backgrounds and <img> layers OUTSIDE the section's subtree
    // whose vertical center falls in its band (page-builder sibling layers).
    const bandLayers: SectionMediaFacts['bandLayers'] = [];
    const inBand = (dr: DOMRect) => {
      if (dr.width < 200 || dr.height < 200) return false;
      const cy = dr.top + window.scrollY + dr.height / 2;
      return cy >= top && cy < bottom;
    };
    for (const d of everything) {
      if (!isVisible(d) || el.contains(d) || d.contains(el)) continue;
      const dr = d.getBoundingClientRect();
      if (!inBand(dr)) continue;
      for (const u of extractCssUrls(getComputedStyle(d).backgroundImage)) {
        if (!RASTER_BG.test(u)) continue;
        bandLayers.push({
          src: u.slice(0, 400),
          alt: d.getAttribute('aria-label') || d.getAttribute('title') || '',
          kind: 'background',
          w: Math.round(dr.width),
          h: Math.round(dr.height),
        });
      }
    }
    for (const d of allImages) {
      if (!isVisible(d) || el.contains(d)) continue;
      const dr = d.getBoundingClientRect();
      if (!inBand(dr)) continue;
      const isrc = resolvedImageSrc(d).slice(0, 400);
      if (!isrc || !RASTER_BG.test(isrc)) continue;
      bandLayers.push({ src: isrc, alt: d.alt || '', kind: 'background', w: Math.round(dr.width), h: Math.round(dr.height) });
    }
    // Inline icon graphics: outermost <svg>s and icon-font glyphs.
    const iconCandidates: SectionMediaFacts['iconCandidates'] = [];
    const iconSeen = new Set<string>();
    for (const d of descendants) {
      if (d.tagName.toLowerCase() === 'svg') {
        if (d.parentElement && d.parentElement.closest('svg')) continue;
        const ir = d.getBoundingClientRect();
        let markup = '';
        try {
          markup = d.outerHTML || '';
        } catch {
          markup = '';
        }
        const key = `svg:${Math.round(ir.top + window.scrollY)}:${markup.length}`;
        if (iconSeen.has(key)) continue;
        iconSeen.add(key);
        iconCandidates.push({ kind: 'svg', markup, width: Math.round(ir.width), height: Math.round(ir.height) });
        continue;
      }
      const dcs = getComputedStyle(d);
      if (!ICON_FONT_RE.test((dcs.fontFamily || '').toLowerCase())) continue;
      let glyph = (d.textContent || '').trim();
      if (!glyph) {
        const before = getComputedStyle(d, '::before').content;
        if (before && before !== 'none' && before !== 'normal') glyph = before.replace(/^["']|["']$/g, '');
      }
      if (!glyph) continue;
      const ir = d.getBoundingClientRect();
      const key = `glyph:${Math.round(ir.top + window.scrollY)}:${glyph}`;
      if (iconSeen.has(key)) continue;
      iconSeen.add(key);
      iconCandidates.push({ kind: 'glyph', glyph, fontFamily: dcs.fontFamily || '', width: Math.round(ir.width), height: Math.round(ir.height) });
    }
    return { foreground, ownBackgrounds, bandLayers, iconCandidates };
  });
}

/** Buttons and forms. A form belongs to the section whose band holds its center. */
export function collectSectionControls(probe: SectionProbe): SectionControlFacts[] {
  const forms = Array.from(document.querySelectorAll('form'));
  const squash = (s: string | null) => (s || '').replace(/\s+/g, ' ').trim();
  return probe.sections.map(({ top, bottom, buttonEls }) => {
    const buttons: ButtonFact[] = buttonEls.map((b) => {
      const cs = getComputedStyle(b);
      const a = b.tagName === 'A' ? (b as HTMLAnchorElement) : (b.closest('a') as HTMLAnchorElement | null);
      // The label color comes from the deepest text-bearing descendant.
      const svg = b.querySelector('svg');
      const txtEl = Array.from(b.querySelectorAll('*')).find(
        (e) => (!svg || (e !== svg && !svg.contains(e))) && Array.from(e.childNodes).some((n) => n.nodeType === 3 && (n.nodeValue || '').trim()),
      );
      let svgFact: ButtonFact['svg'] = null;
      if (svg) {
        const sr = svg.getBoundingClientRect();
        let markup = '';
        try {
          markup = (svg as unknown as HTMLElement).outerHTML || '';
        } catch {
          markup = '';
        }
        svgFact = { markup, left: sr.left, width: sr.width, height: sr.height };
      }
      const tr = txtEl ? txtEl.getBoundingClientRect() : null;
      return {
        rawLabel: (b.textContent || '').trim().slice(0, 100),
        label: squash(b.textContent).slice(0, 100),
        href: a ? a.getAttribute('href') || '' : '',
        backgroundColor: cs.backgroundColor,
        color: txtEl ? getComputedStyle(txtEl).color : cs.color,
        svg: svgFact,
        textBox: tr ? { left: tr.left, width: tr.width } : null,
      };
    });
    const rawForms: RawForm[] = [];
    for (const fo of forms) {
      if (!probe.isVisible(fo)) continue;
      const fr = fo.getBoundingClientRect();
      const fcy = fr.top + window.scrollY + fr.height / 2;
      if (fcy < top || fcy >= bottom) continue;
      const fields = Array.from(fo.querySelectorAll('input, select, textarea'))
        .slice(0, 60)
        .map((fe) => {
          const ftag = fe.tagName.toLowerCase();
          const typeAttr = (fe.getAttribute('type') || '').toLowerCase();
          // <label for=…>, else a wrapping <label> — needs the live document.
          let labelText = '';
          const fid = fe.getAttribute('id');
          if (fid) {
            const lab = document.querySelector(`label[for="${window.__dlaPage.cssEscape(fid)}"]`);
            if (lab) labelText = squash(lab.textContent);
          }
          if (!labelText) {
            const wrap = fe.closest('label');
            if (wrap) labelText = squash(wrap.textContent);
          }
          const fr2 = fe.getBoundingClientRect();
          const value = ftag === 'textarea' ? (fe.textContent || '').trim() : fe.getAttribute('value') || '';
          return {
            tag: ftag,
            typeAttr,
            nameAttr: fe.getAttribute('name') || '',
            ariaLabel: fe.getAttribute('aria-label') || '',
            labelText: labelText.slice(0, 200),
            placeholder: fe.getAttribute('placeholder') || '',
            value: value.slice(0, 200),
            required: fe.hasAttribute('required') || fe.getAttribute('aria-required') === 'true',
            optionTexts:
              ftag === 'select'
                ? Array.from((fe as HTMLSelectElement).options)
                    .map((o) => (o.textContent || '').trim())
                    .filter(Boolean)
                    .slice(0, 50)
                : [],
            rectTop: typeAttr === 'hidden' ? 0 : Math.round(fr2.top + window.scrollY),
            rectWidth: Math.round(fr2.width),
          };
        });
      const submitCandidates = Array.from(fo.querySelectorAll('button, input[type="submit"]'))
        .slice(0, 8)
        .map((sb) => {
          const stag = sb.tagName.toLowerCase();
          const stype = (sb.getAttribute('type') || '').toLowerCase();
          return {
            // <button> defaults to type=submit when the attr is absent.
            isSubmit: stag === 'input' ? true : stype === 'submit' || stype === '',
            text: (stag === 'input' ? sb.getAttribute('value') || '' : squash(sb.textContent)).slice(0, 80),
          };
        });
      rawForms.push({ fields, submitCandidates });
      if (rawForms.length >= 6) break;
    }
    return { buttons, forms: rawForms };
  });
}

/** Elements with 2-12 visible children that could host a section's card grid. */
export function collectGridHostCandidates(probe: SectionProbe): GridHostCandidateFact[][] {
  return probe.sections.map((section) => {
    section.gridCandidates = [section.el, ...section.descendants].filter((d) => {
      const kids = Array.from(d.children).filter(probe.isVisible);
      return kids.length >= 2 && kids.length <= 12;
    });
    return section.gridCandidates.map((c) => {
      const kids = Array.from(c.children).filter(probe.isVisible);
      const hcs = getComputedStyle(c);
      return {
        kidCount: kids.length,
        uniformTag: new Set(kids.map((k) => k.tagName)).size === 1,
        withImg: kids.filter((k) => k.querySelector('img')).length / kids.length,
        horiz: (hcs.display === 'flex' && hcs.flexDirection !== 'column') || hcs.display === 'grid' || hcs.display === 'inline-grid',
        kidBoxes: kids.map((k) => {
          const r = k.getBoundingClientRect();
          return { top: r.top, width: r.width };
        }),
      };
    });
  });
}

/** Repeated-child counts and per-cell content for the chosen grid hosts (-1: none). */
export function collectSectionGrid(probe: SectionProbe, { hosts }: { hosts: number[] }): SectionGridFacts[] {
  const { isVisible, typo, ownTextOf, box } = probe;
  const HEADING_TAGS = /^h[1-6]$/;
  const CURRENCY = /[$€£¥]/;
  return probe.sections.map((section, index) => {
    const gridHost = hosts[index] >= 0 ? section.gridCandidates[hosts[index]] : null;
    const childUnits = gridHost ? Array.from(gridHost.children).filter(isVisible) : [];
    const repeatedChildren = childUnits.map((child) => {
      let headingCount = 0;
      let paragraphCount = 0;
      let imageCount = 0;
      let buttonCount = 0;
      let minFontSizePx = Infinity;
      let hasCurrency = false;
      let hasQuote = false;
      for (const k of [child, ...Array.from(child.querySelectorAll('*'))].filter(isVisible)) {
        const tag = k.tagName.toLowerCase();
        const size = parseFloat(getComputedStyle(k).fontSize) || 0;
        const ownText = ownTextOf(k).join(' ');
        if (HEADING_TAGS.test(tag) || (size >= 24 && ownText.length > 2 && ownText.length < 120)) headingCount++;
        else if ((tag === 'p' || tag === 'li') && ownText.length > 4) paragraphCount++;
        if (tag === 'img') imageCount++;
        if (probe.isButtonLike(k)) buttonCount++;
        if (ownText.length > 0 && size > 0 && size < minFontSizePx) minFontSizePx = size;
        if (CURRENCY.test(ownText)) hasCurrency = true;
        if (tag === 'blockquote' || tag === 'cite' || k.getAttribute('role') === 'quote') hasQuote = true;
      }
      // A price-shaped token anywhere in the card (Replo nests `$99.99` in spans).
      if (!hasCurrency && /[$€£¥]\s?\d/.test(child.textContent || '')) hasCurrency = true;
      return {
        headingCount,
        paragraphCount,
        imageCount,
        buttonCount,
        minFontSizePx: Number.isFinite(minFontSizePx) ? minFontSizePx : 0,
        hasCurrency,
        hasStarRating: probe.hasStarRating(child),
        hasQuote,
      };
    });
    const cells: RawCellFacts[] = childUnits.map((cell) => {
      const texts: RawCellFacts['texts'] = [];
      const seenText = new Set<string>();
      for (const d of [cell, ...Array.from(cell.querySelectorAll('*'))].filter(isVisible)) {
        const own = ownTextOf(d).filter(Boolean).join(' ');
        if (own.length < 1 || own.length > 400 || seenText.has(own)) continue;
        seenText.add(own);
        texts.push({ t: own, size: parseFloat(getComputedStyle(d).fontSize) || 0, ...typo(d) });
      }
      let image: RawCellFacts['image'] = null;
      const imgEl = cell.querySelector('img');
      if (imgEl) {
        const ir = imgEl.getBoundingClientRect();
        // An inline data: payload can be megabytes; only a bounded prefix crosses.
        const resolved = probe.resolvedImageSrc(imgEl);
        const src = /^data:/i.test(resolved) ? resolved.slice(0, 400) : resolved;
        if (src) image = { src, alt: imgEl.getAttribute('alt') || '', w: Math.round(ir.width), h: Math.round(ir.height) };
      }
      let svg: RawCellFacts['svg'] = null;
      const svgEl = cell.querySelector('svg');
      if (svgEl) {
        const sr = svgEl.getBoundingClientRect();
        let markup = '';
        try {
          markup = (svgEl as unknown as HTMLElement).outerHTML || '';
        } catch {
          markup = '';
        }
        svg = { markup, left: sr.left, right: sr.right, width: sr.width, height: sr.height };
      }
      const btn = cell.querySelector('button, a[role="button"]');
      const cellCs = getComputedStyle(cell);
      const cr = cell.getBoundingClientRect();
      const layers: RawCellFacts['layers'] = [];
      for (const d of Array.from(cell.querySelectorAll('*'))) {
        const dcs = getComputedStyle(d);
        if (dcs.backgroundColor === 'rgba(0, 0, 0, 0)') continue;
        layers.push({ color: dcs.backgroundColor, radius: parseFloat(dcs.borderRadius) || 0, box: box(d) });
      }
      const content = Array.from(cell.querySelectorAll('img,svg,h1,h2,h3,h4,h5,h6,p,span,a,button,li'))
        .filter((e) => {
          const r = e.getBoundingClientRect();
          if (r.width < 2 || r.height < 4) return false;
          const t = e.tagName.toLowerCase();
          return t === 'img' || t === 'svg' || (e.textContent || '').trim().length > 0;
        })
        .map((e) => ({ tag: e.tagName.toLowerCase(), textAlign: getComputedStyle(e).textAlign, box: box(e) }));
      return {
        texts,
        image,
        svg,
        button: btn ? (btn.textContent || '').replace(/\s+/g, ' ').trim() : '',
        cell: { color: cellCs.backgroundColor, radius: parseFloat(cellCs.borderRadius) || 0, width: cr.width, height: cr.height, box: box(cell) },
        layers,
        content,
      };
    });
    const hcs = getComputedStyle(gridHost || section.el);
    return {
      repeatedChildren,
      cells,
      hostDisplay: hcs.display,
      hostFlexDirection: hcs.flexDirection,
      hostGap: hcs.gap,
      hasStarRating: probe.hasStarRating(section.el),
    };
  });
}

/** Motion signals and the background facts behind each section. */
export function collectSectionStyle(probe: SectionProbe): SectionStyleFacts[] {
  const { isTransparent } = probe;
  const parseTimeMs = (value: string | null | undefined): number =>
    String(value || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const n = parseFloat(p);
        if (!Number.isFinite(n)) return 0;
        return p.endsWith('ms') ? n : n * 1000;
      })
      .reduce((max, n) => Math.max(max, n), 0);
  const motionForElement = (el: Element): string[] => {
    const cs = getComputedStyle(el);
    const tag = el.tagName.toLowerCase();
    const className = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    const data = Array.from(el.attributes || [])
      .map((a) => `${a.name}=${a.value}`)
      .join(' ')
      .toLowerCase();
    const combined = `${className} ${data}`;
    const signals: string[] = [];
    if (cs.animationName && cs.animationName !== 'none' && parseTimeMs(cs.animationDuration) > 0) signals.push('css-animation');
    if (cs.transitionProperty && cs.transitionProperty !== 'none' && parseTimeMs(cs.transitionDuration) > 0) signals.push('transition');
    if (cs.transform && cs.transform !== 'none' && cs.transform !== 'matrix(1, 0, 0, 1, 0, 0)') signals.push('transform');
    if (cs.position === 'sticky' || cs.position === 'fixed') signals.push(`position-${cs.position}`);
    if (cs.willChange && cs.willChange !== 'auto') signals.push('will-change');
    if (tag === 'video') signals.push('video');
    if (tag === 'canvas') signals.push('canvas');
    if (tag === 'svg') signals.push('svg');
    if (/marquee|ticker|crawl|scrolling-text/.test(combined)) signals.push('marquee-like');
    if (/slider|carousel|swiper|splide|slideshow/.test(combined)) signals.push('carousel-like');
    if (/parallax|pin-spacer|scrolltrigger/.test(combined)) signals.push('scroll-effect');
    if (/lottie|bodymovin/.test(combined)) signals.push('lottie-like');
    return signals;
  };
  const background = (e: Element) => {
    const cs = getComputedStyle(e);
    return { color: cs.backgroundColor, image: (cs.backgroundImage || '').slice(0, 400) };
  };
  return probe.sections.map(({ el, descendants }) => {
    const motion = [el, ...descendants].map(motionForElement).filter((signals) => signals.length > 0);
    const ancestors: SectionStyleFacts['ancestors'] = [];
    for (let p = el.parentElement; p && p !== document.body && ancestors.length < 4; p = p.parentElement) {
      ancestors.push(background(p));
    }
    const layers: SectionStyleFacts['layers'] = [];
    for (const d of Array.from(el.querySelectorAll('*'))) {
      const color = getComputedStyle(d).backgroundColor;
      if (isTransparent(color)) continue;
      const dr = d.getBoundingClientRect();
      layers.push({ color, top: dr.top + window.scrollY, height: dr.height, width: dr.width });
    }
    const unrelatedGradients: number[] = [];
    probe.gradientLayers.forEach((c, index) => {
      if (c !== el && !el.contains(c) && !c.contains(el)) unrelatedGradients.push(index);
    });
    return {
      motion,
      own: background(el),
      ancestors,
      width: el.getBoundingClientRect().width,
      layers,
      unrelatedGradients,
    };
  });
}

/**
 * Serialized section markup (capped) and a self-contained styled snapshot:
 * a detached clone with each element's allow-listed, non-initial computed
 * styles inlined. The clone never enters the document.
 */
export function collectSectionMarkup(probe: SectionProbe): SectionMarkupFacts[] {
  const STYLE_PROPS = [
    'display', 'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis',
    'justify-content', 'align-items', 'align-content', 'gap', 'row-gap', 'column-gap',
    'grid-template-columns', 'grid-template-rows', 'grid-auto-flow', 'grid-column', 'grid-row',
    'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
    'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
    'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'position', 'top', 'right', 'bottom', 'left', 'z-index', 'box-sizing',
    'color', 'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-style', 'border-color', 'border-radius', 'box-shadow', 'opacity', 'transform', 'transform-origin',
    'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
    'text-align', 'text-transform', 'text-decoration-line', 'white-space', 'list-style-type',
    'object-fit', 'object-position', 'overflow',
  ];
  // A computed value equal to the property's initial value adds no fidelity.
  const INITIAL: Record<string, string> = {
    'flex-direction': 'row', 'flex-wrap': 'nowrap', 'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto',
    'justify-content': 'normal', 'align-items': 'normal', 'align-content': 'normal',
    'gap': 'normal', 'row-gap': 'normal', 'column-gap': 'normal',
    'grid-auto-flow': 'row', 'grid-template-columns': 'none', 'grid-template-rows': 'none', 'grid-column': 'auto', 'grid-row': 'auto',
    'min-width': 'auto', 'max-width': 'none', 'min-height': 'auto', 'max-height': 'none',
    'margin-top': '0px', 'margin-right': '0px', 'margin-bottom': '0px', 'margin-left': '0px',
    'padding-top': '0px', 'padding-right': '0px', 'padding-bottom': '0px', 'padding-left': '0px',
    'top': 'auto', 'right': 'auto', 'bottom': 'auto', 'left': 'auto', 'z-index': 'auto', 'box-sizing': 'content-box',
    'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'none', 'background-size': 'auto', 'background-position': '0% 0%', 'background-repeat': 'repeat',
    'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px',
    'border-style': 'none', 'border-radius': '0px', 'box-shadow': 'none', 'opacity': '1', 'transform': 'none',
    'font-style': 'normal', 'line-height': 'normal', 'letter-spacing': 'normal',
    'text-align': 'start', 'text-transform': 'none', 'text-decoration-line': 'none', 'white-space': 'normal', 'list-style-type': 'disc',
    'object-fit': 'fill', 'object-position': '50% 50%', 'overflow': 'visible',
  };
  const styledSnapshot = (el: Element): string => {
    const clone = (el as HTMLElement).cloneNode(true) as HTMLElement;
    const origAll = [el, ...Array.from(el.querySelectorAll('*'))];
    const cloneAll = [clone, ...Array.from(clone.querySelectorAll('*'))];
    const count = Math.min(origAll.length, cloneAll.length);
    for (let i = 0; i < count; i++) {
      const cs = getComputedStyle(origAll[i] as Element);
      const display = cs.getPropertyValue('display');
      const isFlex = display === 'flex' || display === 'inline-flex';
      const isGrid = display === 'grid' || display === 'inline-grid';
      const position = cs.getPropertyValue('position');
      const noBorder = cs.getPropertyValue('border-style') === 'none';
      let decl = '';
      for (let p = 0; p < STYLE_PROPS.length; p++) {
        const prop = STYLE_PROPS[p];
        const v = cs.getPropertyValue(prop);
        if (!v) continue;
        // Context-irrelevant property groups — skip wholesale.
        if (prop.startsWith('flex-') && !isFlex) continue;
        if ((prop === 'justify-content' || prop === 'align-items' || prop === 'align-content') && !isFlex && !isGrid) continue;
        if (prop.startsWith('grid-') && !isGrid) continue;
        if ((prop === 'top' || prop === 'right' || prop === 'bottom' || prop === 'left') && position === 'static') continue;
        if (prop === 'transform-origin' && cs.getPropertyValue('transform') === 'none') continue;
        if (prop === 'border-color' && noBorder) continue;
        if (INITIAL[prop] === v) continue;
        decl += prop + ':' + v + ';';
      }
      if (decl) (cloneAll[i] as HTMLElement).setAttribute('style', decl);
    }
    return clone.outerHTML || '';
  };
  return probe.sections.map(({ el }) => {
    let sectionHtml = '';
    try {
      sectionHtml = (el as HTMLElement).outerHTML || '';
    } catch {
      sectionHtml = '';
    }
    if (sectionHtml.length > 600_000) sectionHtml = sectionHtml.slice(0, 600_000);
    let styledHtml = '';
    try {
      styledHtml = styledSnapshot(el);
    } catch {
      styledHtml = '';
    }
    // Over-cap → drop entirely (a sliced styled snapshot is invalid markup).
    if (styledHtml.length > 600_000) styledHtml = '';
    return { sectionHtml, styledHtml };
  });
}
