// src/lib/screenshot/site-analysis-facts.ts
//
// In-page collectors for the per-page design analysis. Each exported function
// is serialized into the page by page.evaluate, so it must stay
// self-contained: no imported values or outer bindings. Collectors only read
// the live document (computed styles, metadata, stylesheet rules, resolved
// custom properties) and return plain strings and numbers. Bucketing, colour
// conversion, JSON-LD parsing, breakpoint parsing and design-token selection
// live in site-analysis-decisions.ts and run in Node.

/** Computed typography of one sampled element, as the browser reports it. */
export interface TypographyFacts {
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
}

/** Computed component style of one sampled element; colours are unconverted. */
export interface ComponentStyleFacts extends TypographyFacts {
  color: string;
  backgroundColor: string;
  borderColor: string;
  borderRadius: string;
  backgroundImage: string;
  padding: string;
  textTransform: string;
}

/** A same-origin style rule that declares custom properties. */
export interface TokenRuleFacts {
  selector: string;
  /** Custom property names, in declaration order. */
  names: string[];
}

/** Everything one analysis reads from the page, before any decision. */
export interface PageAnalysisFacts {
  /** Non-transparent computed background colours of layout elements, in document order (at most 501). */
  backgrounds: string[];
  typography: Record<string, TypographyFacts>;
  components: Record<string, ComponentStyleFacts>;
  document: {
    title: string;
    metaDescription: string;
    openGraph: Record<string, string>;
    /** Raw text of each `application/ld+json` script. */
    jsonLd: string[];
    htmlBytes: number;
  };
  /** Condition text of each top-level `@media` rule in readable stylesheets. */
  media: string[];
  /** Top-level style rules declaring custom properties, in readable stylesheets. */
  tokenRules: TokenRuleFacts[];
}

/** One custom property resolved off the document element (falling back to body). */
export interface TokenValueFacts {
  name: string;
  value: string;
  /** `CSS.supports('color', value)`; false when unavailable or throwing. */
  colorSyntax: boolean;
}

/**
 * Read palette samples, typography, component styles, metadata and the
 * stylesheet rules breakpoints and design tokens come from. One DOM pass.
 */
export function collectPageAnalysisFacts(): PageAnalysisFacts {
  // Pixel-perfect sampling would require rendering to a canvas (expensive and
  // CSP-fragile). Computed backgrounds of layout elements are a near-free
  // dominant-colour signal.
  const backgrounds: string[] = [];
  for (const el of Array.from(document.querySelectorAll('body, header, main, footer, section, article, nav, aside, div'))) {
    const c = getComputedStyle(el).backgroundColor;
    if (!c || c === 'rgba(0, 0, 0, 0)' || c === 'transparent') continue;
    backgrounds.push(c);
    if (backgrounds.length > 500) break;
  }

  const typography: Record<string, TypographyFacts> = {};
  for (const sel of ['h1', 'h2', 'h3', 'body', 'button']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    typography[sel] = { fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, lineHeight: cs.lineHeight };
  }

  const components: Record<string, ComponentStyleFacts> = {};
  for (const sel of ['body', 'header', 'nav', 'main', 'footer', 'section', 'article', 'h1', 'h2', 'h3', 'a', 'button', 'input', 'textarea', 'select', '[class*="hero"]', '[class*="card"]', '[class*="cta"]']) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    components[sel] = {
      color: cs.color, backgroundColor: cs.backgroundColor, borderColor: cs.borderColor, borderRadius: cs.borderRadius,
      backgroundImage: cs.backgroundImage, fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight, padding: cs.padding, textTransform: cs.textTransform,
    };
  }

  const openGraph: Record<string, string> = {};
  for (const el of Array.from(document.querySelectorAll<HTMLMetaElement>('meta[property^="og:"]'))) {
    const prop = el.getAttribute('property');
    if (prop) openGraph[prop] = el.content;
  }
  const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map(el => el.textContent ?? '');

  // Same-origin stylesheets expose .cssRules; cross-origin sheets throw and
  // are skipped. Only top-level rules are read.
  const media: string[] = [];
  const tokenRules: TokenRuleFacts[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList | null = null;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    if (!rules) continue;
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSMediaRule) {
        media.push(rule.conditionText);
        continue;
      }
      if (!(rule instanceof CSSStyleRule)) continue;
      const names: string[] = [];
      for (let i = 0; i < rule.style.length; i++) {
        const prop = rule.style.item(i);
        if (prop && prop.startsWith('--')) names.push(prop);
      }
      if (names.length > 0) tokenRules.push({ selector: rule.selectorText, names });
    }
  }

  return {
    backgrounds, typography, components,
    document: {
      title: document.title,
      metaDescription: document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content ?? '',
      openGraph, jsonLd,
      htmlBytes: new Blob([document.documentElement.outerHTML]).size,
    },
    media, tokenRules,
  };
}

/**
 * Resolve each named custom property off the document element (falling back
 * to body), so var() chains and the cascade are honoured, and report whether
 * the browser parses the value as a colour. Empty values are omitted.
 */
export function resolveTokenValues(names: string[]): TokenValueFacts[] {
  const rootCS = getComputedStyle(document.documentElement);
  const bodyCS = document.body ? getComputedStyle(document.body) : null;
  const values: TokenValueFacts[] = [];
  for (const name of names) {
    let value = rootCS.getPropertyValue(name).trim();
    if (!value && bodyCS) value = bodyCS.getPropertyValue(name).trim();
    if (!value) continue;
    let colorSyntax = false;
    try {
      colorSyntax = typeof CSS !== 'undefined' && CSS.supports('color', value);
    } catch {
      colorSyntax = false;
    }
    values.push({ name, value, colorSyntax });
  }
  return values;
}
