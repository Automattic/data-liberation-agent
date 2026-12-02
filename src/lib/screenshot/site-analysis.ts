import type { Page } from 'playwright';
import { withEvaluateTimeout } from './page-helpers.js';
import { pageAnalysisFromFacts, rootTokenNames, validatePageAnalysisFacts } from './site-analysis-decisions.js';
import { collectPageAnalysisFacts, resolveTokenValues } from './site-analysis-facts.js';

export interface PageAnalysis {
  palette: Array<{ hex: string; count: number }>;
  typography: Record<string, {
    fontFamily: string;
    fontSize: string;
    fontWeight: string;
    lineHeight: string;
  }>;
  computedStyles?: Record<string, {
    color: string;
    backgroundColor: string;
    borderColor: string;
    borderRadius: string;
    backgroundImage: string;
    fontFamily?: string;
    fontSize?: string;
    fontWeight?: string;
    lineHeight?: string;
    padding?: string;
    textTransform?: string;
  }>;
  metadata: {
    title: string;
    metaDescription: string;
    openGraph: Record<string, string>;
    jsonLdTypes: string[];
    htmlBytes: number;
  };
  /**
   * Integer px boundaries from `@media (min-width: Npx)` / `@media (max-width: Npx)`
   * rules in same-origin stylesheets. Cross-origin sheets throw on `.cssRules`
   * access; those are skipped silently, which means CDN-hosted CSS doesn't
   * contribute. Aggregated into `breakpoints.json` per site.
   */
  breakpoints: {
    minWidth: number[];
    maxWidth: number[];
  };
  /**
   * Named design tokens declared as CSS custom properties on `:root` / `html` /
   * `body` rules in same-origin stylesheets (e.g. `--brand-primary: #1d6f42`),
   * with each value RESOLVED off the document element. `isColor` is true when
   * the resolved value parses as a CSS color. Higher-fidelity and more editable
   * than pixel-sampled dominant colors; aggregated into `css-variables.json`
   * and consumed by the design-foundation scaffold. Optional for back-compat.
   */
  cssVariables?: Array<{ name: string; value: string; isColor: boolean }>;
}

/**
 * Extract palette, typography samples, and URL metadata. One collector reads
 * the page in a single DOM pass (site-analysis-facts.ts); Node buckets,
 * converts and parses those facts (site-analysis-decisions.ts). A second
 * round-trip resolves the authored `:root` design tokens, only when the page
 * declares any.
 */
export async function analyzePage(page: Page, timeoutMs = 5_000): Promise<PageAnalysis> {
  return withEvaluateTimeout((async () => {
    const facts: unknown = await page.evaluate(collectPageAnalysisFacts);
    validatePageAnalysisFacts(facts);
    const names = rootTokenNames(facts.tokenRules);
    const tokens = names.length > 0 ? await page.evaluate(resolveTokenValues, names) : [];
    return pageAnalysisFromFacts(facts, tokens);
  })(), timeoutMs);
}
