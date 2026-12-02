// src/lib/screenshot/site-analysis-decisions.ts
//
// Node-side decisions for the per-page design analysis: palette bucketing,
// colour conversion, JSON-LD type extraction, breakpoint parsing and design
// token selection. Inputs are the plain facts site-analysis-facts.ts reads.

import type { PageAnalysis } from './site-analysis.js';
import type { PageAnalysisFacts, TokenRuleFacts, TokenValueFacts } from './site-analysis-facts.js';

/** Palette entries kept per page. */
export const PALETTE_LIMIT = 12;
/** Design tokens resolved per page. */
export const TOKEN_LIMIT = 200;

const RGB = /rgba?\((\d+),\s*(\d+),\s*(\d+)/;
const ROOT_SELECTOR = /(^|,)\s*(:root|html|body)\s*($|,)/i;

/** `#rrggbb` for an `rgb()`/`rgba()` colour (alpha dropped), or null when it is not one. */
function rgbHex(color: string): string | null {
  const m = color.match(RGB);
  if (!m) return null;
  const [, r, g, b] = m;
  return '#' + [r!, g!, b!].map(n => parseInt(n).toString(16).padStart(2, '0')).join('');
}

/** A computed colour as hex; anything not `rgb()`/`rgba()` passes through. */
export function hexColor(color: string): string {
  return rgbHex(color) ?? (color || '');
}

/**
 * Count each distinct computed background, then keep the most frequent.
 * Buckets are keyed by the computed string, so two alphas of one RGB stay
 * separate entries; ties keep first-seen order.
 */
export function paletteFromBackgrounds(backgrounds: readonly string[]): PageAnalysis['palette'] {
  const bucketed = new Map<string, number>();
  for (const color of backgrounds) bucketed.set(color, (bucketed.get(color) ?? 0) + 1);
  return Array.from(bucketed.entries())
    .map(([color, count]) => ({ hex: rgbHex(color) ?? color, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, PALETTE_LIMIT);
}

/** Every `@type` in the JSON-LD blocks, breadth first; malformed blocks are skipped. */
export function jsonLdTypes(blocks: readonly string[]): string[] {
  const types: string[] = [];
  for (const block of blocks) {
    try {
      const stack: unknown[] = [JSON.parse(block)];
      while (stack.length) {
        const v = stack.shift();
        if (!v) continue;
        if (Array.isArray(v)) stack.push(...v);
        else if (typeof v === 'object') {
          const rec = v as Record<string, unknown>;
          if (rec['@type']) types.push(String(rec['@type']));
          stack.push(...Object.values(rec));
        }
      }
    } catch { /* skip malformed JSON-LD */ }
  }
  return types;
}

/** Integer px `min-width`/`max-width` boundaries, ascending and distinct. */
export function mediaBreakpoints(conditions: readonly string[]): PageAnalysis['breakpoints'] {
  const minWidth = new Set<number>();
  const maxWidth = new Set<number>();
  for (const text of conditions) {
    for (const condition of text.split(',')) {
      const min = condition.match(/min-width:\s*(\d+)px/i);
      const max = condition.match(/max-width:\s*(\d+)px/i);
      if (min) minWidth.add(Number(min[1]));
      if (max) maxWidth.add(Number(max[1]));
    }
  }
  return {
    minWidth: Array.from(minWidth).sort((a, b) => a - b),
    maxWidth: Array.from(maxWidth).sort((a, b) => a - b),
  };
}

/** Custom properties authored on `:root`, `html` or `body` rules, first-declared order, bounded. */
export function rootTokenNames(rules: readonly TokenRuleFacts[]): string[] {
  const names = new Set<string>();
  for (const rule of rules) {
    if (!ROOT_SELECTOR.test(rule.selector)) continue;
    for (const name of rule.names) names.add(name);
  }
  return Array.from(names).slice(0, TOKEN_LIMIT);
}

/** A var() chain parses as any property, so it never counts as a colour. */
export function designTokens(values: readonly TokenValueFacts[]): NonNullable<PageAnalysis['cssVariables']> {
  return values.map(({ name, value, colorSyntax }) => ({ name, value, isColor: !value.startsWith('var(') && colorSyntax }));
}

function invalid(message: string): Error {
  return new Error(`analyzePage: ${message}`);
}

/** Reject facts that are not the collector's shape (a page that replaced our script). */
export function validatePageAnalysisFacts(value: unknown): asserts value is PageAnalysisFacts {
  // failure-class: representability:page
  if (!value || typeof value !== 'object') throw invalid('bad shape');
  const v = value as Record<string, unknown>;
  // failure-class: representability:page
  if (!Array.isArray(v.backgrounds)) throw invalid('palette samples must be an array');
  // failure-class: representability:page
  if (!v.typography || typeof v.typography !== 'object') throw invalid('typography shape');
  // failure-class: representability:page
  if (!v.components || typeof v.components !== 'object') throw invalid('computed styles shape');
  const doc = v.document as Record<string, unknown> | undefined;
  // failure-class: representability:page
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.jsonLd)) throw invalid('metadata shape');
  // failure-class: representability:page
  if (v.media === undefined) throw invalid('breakpoints shape');
  // failure-class: representability:page
  if (!Array.isArray(v.media)) throw invalid('breakpoints (minWidth / maxWidth) media conditions must be arrays');
  // failure-class: representability:page
  if (!Array.isArray(v.tokenRules)) throw invalid('cssVariables token rules must be an array');
}

/** The analysis one page's facts and resolved design tokens produce. */
export function pageAnalysisFromFacts(facts: PageAnalysisFacts, tokens: readonly TokenValueFacts[]): PageAnalysis {
  const computedStyles: NonNullable<PageAnalysis['computedStyles']> = {};
  for (const [selector, style] of Object.entries(facts.components)) {
    computedStyles[selector] = {
      ...style,
      color: hexColor(style.color),
      backgroundColor: hexColor(style.backgroundColor),
      borderColor: hexColor(style.borderColor),
    };
  }
  const { title, metaDescription, openGraph, jsonLd, htmlBytes } = facts.document;
  return {
    palette: paletteFromBackgrounds(facts.backgrounds),
    typography: facts.typography,
    computedStyles,
    metadata: { title, metaDescription, openGraph, jsonLdTypes: jsonLdTypes(jsonLd), htmlBytes },
    breakpoints: mediaBreakpoints(facts.media),
    cssVariables: designTokens(tokens),
  };
}
