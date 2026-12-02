import { describe, expect, it } from 'vitest';
import {
  PALETTE_LIMIT,
  designTokens,
  hexColor,
  jsonLdTypes,
  mediaBreakpoints,
  pageAnalysisFromFacts,
  paletteFromBackgrounds,
  rootTokenNames,
  validatePageAnalysisFacts,
} from './site-analysis-decisions.js';
import type { PageAnalysisFacts, TokenRuleFacts, TokenValueFacts } from './site-analysis-facts.js';

describe('hexColor', () => {
  interface Case { name: string; color: string; expected: string }
  it.each<Case>([
    { name: 'rgb', color: 'rgb(0, 85, 170)', expected: '#0055aa' },
    { name: 'rgba drops alpha', color: 'rgba(255, 0, 0, 0.5)', expected: '#ff0000' },
    { name: 'a keyword passes through', color: 'transparent', expected: 'transparent' },
    { name: 'empty stays empty', color: '', expected: '' },
  ])('$name', ({ color, expected }) => {
    expect(hexColor(color)).toBe(expected);
  });
});

describe('paletteFromBackgrounds', () => {
  interface Case { name: string; backgrounds: string[]; expected: ReturnType<typeof paletteFromBackgrounds> }
  it.each<Case>([
    {
      name: 'counts and ranks by frequency, ties in first-seen order',
      backgrounds: ['rgb(0, 0, 0)', 'rgb(255, 255, 255)', 'rgb(255, 255, 255)', 'rgb(1, 2, 3)'],
      expected: [{ hex: '#ffffff', count: 2 }, { hex: '#000000', count: 1 }, { hex: '#010203', count: 1 }],
    },
    {
      name: 'two alphas of one colour stay separate buckets',
      backgrounds: ['rgba(0, 0, 0, 0.5)', 'rgb(0, 0, 0)'],
      expected: [{ hex: '#000000', count: 1 }, { hex: '#000000', count: 1 }],
    },
    {
      name: 'a colour that is not rgb keeps its computed text',
      backgrounds: ['color(display-p3 1 0 0)'],
      expected: [{ hex: 'color(display-p3 1 0 0)', count: 1 }],
    },
    { name: 'no samples, no palette', backgrounds: [], expected: [] },
  ])('$name', ({ backgrounds, expected }) => {
    expect(paletteFromBackgrounds(backgrounds)).toEqual(expected);
  });

  it('keeps the most frequent entries only', () => {
    const backgrounds = Array.from({ length: 20 }, (_, i) => Array(i + 1).fill(`rgb(${i}, 0, 0)`)).flat();
    const palette = paletteFromBackgrounds(backgrounds);
    expect(palette).toHaveLength(PALETTE_LIMIT);
    expect(palette[0]).toEqual({ hex: '#130000', count: 20 });
  });
});

describe('jsonLdTypes', () => {
  interface Case { name: string; blocks: string[]; expected: string[] }
  it.each<Case>([
    { name: 'top-level type', blocks: ['{"@type":"WebPage"}'], expected: ['WebPage'] },
    { name: 'graph and nested types, breadth first', blocks: ['{"@graph":[{"@type":"Organization","logo":{"@type":"ImageObject"}},{"@type":"WebSite"}]}'], expected: ['Organization', 'WebSite', 'ImageObject'] },
    { name: 'array types are joined', blocks: ['{"@type":["Article","NewsArticle"]}'], expected: ['Article,NewsArticle'] },
    { name: 'malformed blocks are skipped', blocks: ['{not json', '[{"@type":"Product"}]'], expected: ['Product'] },
  ])('$name', ({ blocks, expected }) => {
    expect(jsonLdTypes(blocks)).toEqual(expected);
  });
});

describe('mediaBreakpoints', () => {
  interface Case { name: string; conditions: string[]; expected: ReturnType<typeof mediaBreakpoints> }
  it.each<Case>([
    { name: 'min and max, sorted and distinct', conditions: ['(min-width: 1024px)', '(min-width: 480px)', '(max-width: 767px)', '(min-width: 480px)'], expected: { minWidth: [480, 1024], maxWidth: [767] } },
    { name: 'a comma list contributes every query', conditions: ['(max-width: 600px), print and (min-width: 900px)'], expected: { minWidth: [900], maxWidth: [600] } },
    { name: 'a range in one query', conditions: ['screen and (min-width: 768px) and (max-width: 1023px)'], expected: { minWidth: [768], maxWidth: [1023] } },
    { name: 'non-px and fractional lengths do not count', conditions: ['(min-width: 40em)', '(max-width: 767.98px)'], expected: { minWidth: [], maxWidth: [] } },
  ])('$name', ({ conditions, expected }) => {
    expect(mediaBreakpoints(conditions)).toEqual(expected);
  });
});

describe('rootTokenNames', () => {
  interface Case { name: string; rules: TokenRuleFacts[]; expected: string[] }
  it.each<Case>([
    { name: ':root, html and body rules', rules: [{ selector: ':root', names: ['--a'] }, { selector: 'html', names: ['--b'] }, { selector: 'BODY', names: ['--c'] }], expected: ['--a', '--b', '--c'] },
    { name: 'a selector list naming the root', rules: [{ selector: '.theme, :root', names: ['--a'] }], expected: ['--a'] },
    { name: 'scoped rules are not design tokens', rules: [{ selector: '.card', names: ['--a'] }, { selector: 'body .x', names: ['--b'] }, { selector: ':root.dark', names: ['--c'] }], expected: [] },
    { name: 'each name once, first-declared order', rules: [{ selector: ':root', names: ['--b', '--a'] }, { selector: 'body', names: ['--a', '--c'] }], expected: ['--b', '--a', '--c'] },
  ])('$name', ({ rules, expected }) => {
    expect(rootTokenNames(rules)).toEqual(expected);
  });

  it('bounds the names it resolves', () => {
    const names = Array.from({ length: 250 }, (_, i) => `--t${i}`);
    expect(rootTokenNames([{ selector: ':root', names }])).toHaveLength(200);
  });
});

describe('designTokens', () => {
  interface Case { name: string; value: TokenValueFacts; isColor: boolean }
  it.each<Case>([
    { name: 'a colour', value: { name: '--a', value: '#1d6f42', colorSyntax: true }, isColor: true },
    { name: 'a length', value: { name: '--a', value: '8px', colorSyntax: false }, isColor: false },
    { name: 'a var() chain is never a colour', value: { name: '--a', value: 'var(--brand)', colorSyntax: true }, isColor: false },
  ])('$name', ({ value, isColor }) => {
    expect(designTokens([value])).toEqual([{ name: value.name, value: value.value, isColor }]);
  });
});

describe('validatePageAnalysisFacts', () => {
  const valid: PageAnalysisFacts = {
    backgrounds: [], typography: {}, components: {},
    document: { title: '', metaDescription: '', openGraph: {}, jsonLd: [], htmlBytes: 0 },
    media: [], tokenRules: [],
  };
  interface Case { name: string; facts: unknown; error: RegExp | null }
  it.each<Case>([
    { name: 'valid facts', facts: valid, error: null },
    { name: 'not an object', facts: 'html', error: /bad shape/ },
    { name: 'missing backgrounds', facts: { ...valid, backgrounds: undefined }, error: /palette/ },
    { name: 'missing typography', facts: { ...valid, typography: null }, error: /typography/ },
    { name: 'missing components', facts: { ...valid, components: undefined }, error: /computed styles/ },
    { name: 'missing metadata', facts: { ...valid, document: {} }, error: /metadata/ },
    { name: 'missing media', facts: { ...valid, media: undefined }, error: /breakpoints shape/ },
    { name: 'media not a list', facts: { ...valid, media: 'oops' }, error: /arrays/ },
    { name: 'token rules not a list', facts: { ...valid, tokenRules: {} }, error: /cssVariables/ },
  ])('$name', ({ facts, error }) => {
    if (error) expect(() => validatePageAnalysisFacts(facts)).toThrow(error);
    else expect(() => validatePageAnalysisFacts(facts)).not.toThrow();
  });
});

describe('pageAnalysisFromFacts', () => {
  it('converts component colours and assembles the analysis', () => {
    const style = { color: 'rgb(255, 255, 255)', backgroundColor: 'rgba(0, 0, 0, 0)', borderColor: 'currentcolor', borderRadius: '4px', backgroundImage: 'none', fontFamily: 'Inter', fontSize: '16px', fontWeight: '400', lineHeight: 'normal', padding: '0px', textTransform: 'none' };
    const analysis = pageAnalysisFromFacts({
      backgrounds: ['rgb(255, 255, 255)'],
      typography: { body: { fontFamily: 'Inter', fontSize: '16px', fontWeight: '400', lineHeight: 'normal' } },
      components: { button: style },
      document: { title: 'T', metaDescription: 'D', openGraph: { 'og:title': 'T' }, jsonLd: ['{"@type":"WebPage"}'], htmlBytes: 42 },
      media: ['(min-width: 768px)'],
      tokenRules: [{ selector: ':root', names: ['--a'] }],
    }, [{ name: '--a', value: 'red', colorSyntax: true }]);
    expect(analysis).toEqual({
      palette: [{ hex: '#ffffff', count: 1 }],
      typography: { body: { fontFamily: 'Inter', fontSize: '16px', fontWeight: '400', lineHeight: 'normal' } },
      computedStyles: { button: { ...style, color: '#ffffff', backgroundColor: '#000000', borderColor: 'currentcolor' } },
      metadata: { title: 'T', metaDescription: 'D', openGraph: { 'og:title': 'T' }, jsonLdTypes: ['WebPage'], htmlBytes: 42 },
      breakpoints: { minWidth: [768], maxWidth: [] },
      cssVariables: [{ name: '--a', value: 'red', isColor: true }],
    });
  });
});
