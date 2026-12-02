import { describe, it, expect, vi } from 'vitest';
import { analyzePage } from './site-analysis.js';
import type { PageAnalysisFacts, TokenValueFacts } from './site-analysis-facts.js';

// The page answers the facts collector, then the token resolver (called with
// the root token names) when the facts declare any.
function makeMockPage(facts: unknown, tokens: TokenValueFacts[] = []) {
  return { evaluate: vi.fn().mockImplementation(async (_fn: unknown, names?: string[]) => names ? tokens : facts) };
}

describe('analyzePage', () => {
  it('returns palette, typography, metadata, and breakpoints', async () => {
    const white = 'rgb(255, 255, 255)';
    const mock: PageAnalysisFacts = {
      backgrounds: [...Array(100).fill(white), ...Array(50).fill('rgb(0, 0, 0)')],
      typography: {
        h1: { fontFamily: 'Helvetica', fontSize: '32px', fontWeight: '700', lineHeight: '40px' },
        body: { fontFamily: 'Helvetica', fontSize: '16px', fontWeight: '400', lineHeight: '24px' },
      },
      components: {
        button: {
          color: white,
          backgroundColor: 'rgb(0, 85, 170)',
          borderColor: 'rgb(0, 85, 170)',
          borderRadius: '4px',
          backgroundImage: 'none',
          fontFamily: 'Helvetica', fontSize: '16px', fontWeight: '400', lineHeight: '24px', padding: '0px', textTransform: 'none',
        },
      },
      document: {
        title: 'About',
        metaDescription: 'Learn more',
        openGraph: { 'og:title': 'About', 'og:image': 'https://example.com/og.png' },
        jsonLd: ['{"@type":"WebPage"}'],
        htmlBytes: 12_345,
      },
      media: ['(min-width: 480px)', '(min-width: 768px), (max-width: 767px)', '(min-width: 1024px)'],
      tokenRules: [],
    };
    const page = makeMockPage(mock);
    const result = await analyzePage(page as never);
    expect(result.palette).toHaveLength(2);
    expect(result.typography.h1?.fontFamily).toBe('Helvetica');
    expect(result.computedStyles?.button?.backgroundColor).toBe('#0055aa');
    expect(result.metadata.title).toBe('About');
    expect(result.breakpoints.minWidth).toEqual([480, 768, 1024]);
    expect(result.breakpoints.maxWidth).toEqual([767]);
  });

  it('validates return shape and rejects garbage — missing palette', async () => {
    const page = makeMockPage({ not: 'valid' });
    await expect(analyzePage(page as never)).rejects.toThrow(/palette|shape/i);
  });

  it('rejects when typography missing', async () => {
    const page = makeMockPage({ backgrounds: [], components: {}, document: { jsonLd: [] }, media: [], tokenRules: [] });
    await expect(analyzePage(page as never)).rejects.toThrow(/typography|shape/i);
  });

  it('rejects when metadata missing', async () => {
    const page = makeMockPage({ backgrounds: [], typography: {}, components: {}, media: [], tokenRules: [] });
    await expect(analyzePage(page as never)).rejects.toThrow(/metadata|shape/i);
  });

  it('rejects when breakpoints missing', async () => {
    const page = makeMockPage({ backgrounds: [], typography: {}, components: {}, document: { jsonLd: [] }, tokenRules: [] });
    await expect(analyzePage(page as never)).rejects.toThrow(/breakpoints|shape/i);
  });

  it('rejects when breakpoints is wrong shape', async () => {
    const page = makeMockPage({
      backgrounds: [],
      typography: {},
      components: {},
      document: { jsonLd: [] },
      media: 'oops',
      tokenRules: [],
    });
    await expect(analyzePage(page as never)).rejects.toThrow(/minWidth|arrays/i);
  });

  it('passes through captured :root CSS custom properties', async () => {
    const mock = {
      backgrounds: [],
      typography: {},
      components: {},
      document: { title: '', metaDescription: '', openGraph: {}, jsonLd: [], htmlBytes: 0 },
      media: [],
      tokenRules: [{ selector: ':root', names: ['--brand-primary', '--radius-base'] }],
    };
    const result = await analyzePage(makeMockPage(mock, [
      { name: '--brand-primary', value: '#1d6f42', colorSyntax: true },
      { name: '--radius-base', value: '8px', colorSyntax: false },
    ]) as never);
    expect(result.cssVariables).toHaveLength(2);
    expect(result.cssVariables?.[0]).toEqual({ name: '--brand-primary', value: '#1d6f42', isColor: true });
  });

  it('rejects when cssVariables is present but not an array', async () => {
    const page = makeMockPage({
      backgrounds: [],
      typography: {},
      components: {},
      document: { jsonLd: [] },
      media: [],
      tokenRules: 'nope',
    });
    await expect(analyzePage(page as never)).rejects.toThrow(/cssVariables/i);
  });
});
