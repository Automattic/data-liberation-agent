import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  backgroundImages,
  bracketingDividers,
  childLayoutOf,
  chooseSectionBands,
  dedupeImages,
  dominantTextAlign,
  effectiveBackground,
  evaluationBudget,
  foregroundImages,
  isFullBleed,
  luma,
  mediaLayoutOf,
  normalizeButtonHref,
  opaqueRgb,
  pageBackgroundGradient,
  pickGridHost,
  shapeButtons,
  shapeCell,
  verticalPadding,
  type BoxFact,
  type GridHostCandidateFact,
  type RawCellFacts,
  type RegisteredElementFact,
  type SectionCandidateFacts,
  type SectionStyleFacts,
} from './section-extract-decisions.js';

const box = (left: number, top: number, width: number, height: number): BoxFact => ({
  left, top, width, height, right: left + width, bottom: top + height,
});
const element = (absTop: number, height: number, width = 1440, ancestors: number[] = [], extra: Partial<RegisteredElementFact> = {}): RegisteredElementFact => ({
  absTop, rectTop: absTop, height, width, ancestors, ...extra,
});
const candidates = (f: Partial<SectionCandidateFacts> & { elements: RegisteredElementFact[] }): SectionCandidateFacts => ({
  minimumSectionWidth: 600, semantic: [], band: [], tiles: [], bodyScrollHeight: 0, documentScrollHeight: 0, ...f,
});

describe('chooseSectionBands', () => {
  it.each([
    {
      name: 'three semantic winners keep page order and de-nest to the innermost',
      facts: candidates({
        elements: [element(0, 400), element(500, 400), element(1000, 400), element(1000, 300, 1440, [2])],
        semantic: [0, 1, 2, 3],
        bodyScrollHeight: 1400,
      }),
      expected: [0, 1, 3],
    },
    {
      name: 'tiles covering most of the page win over the band scan',
      facts: candidates({
        elements: [element(0, 500), element(500, 500), element(100, 250, 800)],
        tiles: [0, 1],
        band: [2],
        bodyScrollHeight: 1000,
      }),
      expected: [0, 1],
    },
    {
      name: 'sparse tiles fall back to the smallest element per 300px band',
      facts: candidates({
        elements: [element(0, 300), element(10, 200, 800), element(900, 300)],
        tiles: [0],
        band: [0, 1, 2],
        bodyScrollHeight: 3000,
      }),
      expected: [1, 2],
    },
    {
      name: 'a ±40px near-duplicate keeps the taller winner',
      facts: candidates({
        elements: [element(0, 300), element(320, 300), element(600, 300), element(620, 500)],
        semantic: [0, 1, 2, 3],
        bodyScrollHeight: 1200,
      }),
      expected: [0, 1, 3],
    },
    {
      name: 'a heading-bearing parent <section> that wraps only the winner is promoted',
      facts: candidates({
        elements: [
          element(0, 400),
          element(500, 400),
          element(1100, 400, 1440, [3]),
          element(1000, 500, 1440, [], { visible: true, headingTops: [1010] }),
        ].map((e, i) => (i === 2 ? { ...e, sectionAncestors: [3] } : e)),
        semantic: [0, 1, 2],
        bodyScrollHeight: 1500,
      }),
      expected: [0, 1, 3],
    },
  ])('$name', ({ facts, expected }) => {
    expect(chooseSectionBands(facts)).toEqual(expected);
  });

  it('caps the result at 25 sections', () => {
    const elements = Array.from({ length: 30 }, (_, i) => element(i * 400, 300));
    expect(chooseSectionBands(candidates({ elements, semantic: elements.map((_, i) => i) }))).toHaveLength(25);
  });
});

describe('colors', () => {
  it.each([
    ['rgb(255, 255, 255)', 255],
    ['rgb(0, 0, 0)', 0],
    [null, 255],
    ['not a color', 255],
  ])('luma(%s) = %d', (input, expected) => expect(luma(input)).toBe(expected));

  it.each([
    ['rgba(10, 20, 30, 0.9)', 'rgb(10, 20, 30)'],
    ['rgba(10, 20, 30, 0.4)', null],
    ['rgb(1, 2, 3)', 'rgb(1, 2, 3)'],
    [null, null],
  ])('opaqueRgb(%s) = %s', (input, expected) => expect(opaqueRgb(input)).toBe(expected));

  it('picks the largest page-spanning gradient layer', () => {
    const layers = [
      { top: 0, height: 900, width: 1000, image: 'linear-gradient(a)' },
      { top: 0, height: 1000, width: 1440, image: 'linear-gradient(b)' },
      { top: 0, height: 200, width: 1440, image: 'linear-gradient(c)' },
    ];
    expect(pageBackgroundGradient({ gradientLayers: layers, bodyScrollHeight: 1000, innerWidth: 1440 })).toBe('linear-gradient(b)');
    expect(pageBackgroundGradient({ gradientLayers: layers.slice(2), bodyScrollHeight: 1000, innerWidth: 1440 })).toBeNull();
  });

  it('finds dividers bracketing a band', () => {
    const dividers = [
      { top: 95, width: 1440, height: 1, color: 'red' },
      { top: 520, width: 1440, height: 2, color: 'blue' },
    ];
    expect(bracketingDividers(dividers, 100, 500)).toEqual({ above: dividers[0], below: dividers[1] });
    expect(bracketingDividers(dividers, 300, 400)).toEqual({ above: null, below: null });
  });
});

describe('effectiveBackground', () => {
  const style = (s: Partial<SectionStyleFacts>): SectionStyleFacts => ({
    motion: [], own: { color: 'rgba(0, 0, 0, 0)', image: 'none' }, ancestors: [], width: 1440, layers: [], unrelatedGradients: [], ...s,
  });
  it.each([
    { name: 'own color', s: style({ own: { color: 'rgb(1, 2, 3)', image: 'none' } }), expected: { color: 'rgb(1, 2, 3)', image: null, source: 'wrapper' } },
    {
      name: 'ancestor gradient',
      s: style({ ancestors: [{ color: 'rgba(0, 0, 0, 0)', image: 'linear-gradient(x)' }] }),
      expected: { color: null, image: 'linear-gradient(x)', source: 'ancestor' },
    },
    {
      name: 'full-span underlay layer when the wrapper is near-white',
      s: style({ own: { color: 'rgb(255, 255, 255)', image: 'none' }, layers: [{ color: 'rgb(20, 30, 40)', top: 0, height: 500, width: 1440 }] }),
      expected: { color: 'rgb(20, 30, 40)', image: null, source: 'bg-layer' },
    },
    {
      name: 'semi-transparent scrims are not backgrounds',
      s: style({ layers: [{ color: 'rgba(0, 0, 0, 0.5)', top: 0, height: 500, width: 1440 }] }),
      expected: { color: null, image: null, source: null },
    },
    {
      name: 'overlapping sibling gradient',
      s: style({ unrelatedGradients: [0] }),
      expected: { color: null, image: 'linear-gradient(s)', source: 'sibling' },
    },
  ])('$name', ({ s, expected }) => {
    expect(effectiveBackground(s, [{ top: 0, height: 500, width: 1440, image: 'linear-gradient(s)' }], 0, 500)).toEqual(expected);
  });
});

describe('text and geometry', () => {
  it.each([
    [['center', 'center', 'left'], 'center'],
    [['start', 'justify', 'end'], 'left'],
    [['end', 'right'], 'right'],
    [['-webkit-center'], 'left'],
    [[], 'left'],
  ] as const)('dominantTextAlign(%j) = %s', (values, expected) => {
    expect(dominantTextAlign([...values])).toBe(expected);
  });

  it.each([
    { name: 'content gap', boxes: [box(0, 150, 100, 100)], expected: { padTopPx: 50, padBottomPx: 160 } },
    { name: 'capped at 40% of height', boxes: [box(0, 380, 10, 10)], expected: { padTopPx: 160, padBottomPx: 110 } },
    { name: 'no content', boxes: [box(0, 150, 0, 0)], expected: { padTopPx: 0, padBottomPx: 0 } },
  ])('verticalPadding: $name', ({ boxes, expected }) => {
    expect(verticalPadding(boxes, 100, 400)).toEqual(expected);
  });

  it.each([
    { name: 'image left of text', img: box(0, 0, 400, 400), text: box(500, 50, 300, 50), expected: 'image-left' },
    { name: 'image right of text', img: box(800, 0, 400, 400), text: box(100, 50, 300, 50), expected: 'image-right' },
    { name: 'stacked text overlaps horizontally', img: box(0, 0, 400, 400), text: box(100, 50, 300, 50), expected: null },
    { name: 'small images do not count', img: box(0, 0, 100, 100), text: box(500, 50, 300, 50), expected: null },
  ])('mediaLayoutOf: $name', ({ img, text, expected }) => {
    expect(mediaLayoutOf([img], [text])).toBe(expected);
  });

  it.each([
    { name: 'wide image', t: { imageBoxes: [box(0, 0, 1400, 300)], innerWidth: 1440, width: 1000, ownBgImage: false, bgImageBoxes: [] }, expected: true },
    { name: 'full-width own background', t: { imageBoxes: [], innerWidth: 1440, width: 1440, ownBgImage: true, bgImageBoxes: [] }, expected: true },
    { name: 'narrow section background', t: { imageBoxes: [], innerWidth: 1440, width: 900, ownBgImage: true, bgImageBoxes: [] }, expected: false },
  ])('isFullBleed: $name', ({ t, expected }) => {
    expect(isFullBleed(t)).toBe(expected);
  });
});

describe('images and buttons', () => {
  it('keeps foreground images wider than 40px, preferring natural size', () => {
    expect(foregroundImages([
      { src: 'a.png', alt: 'A', naturalWidth: 800, naturalHeight: 600, width: 400, height: 300 },
      { src: 'b.png', alt: '', naturalWidth: 0, naturalHeight: 0, width: 30, height: 30 },
      { src: '', alt: '', naturalWidth: 800, naturalHeight: 600, width: 400, height: 300 },
    ])).toEqual([{ src: 'a.png', alt: 'A', kind: 'img', w: 800, h: 600 }]);
  });

  it('keeps large backgrounds, then band layers, deduped by params-stripped src', () => {
    const images = backgroundImages({
      ownBackgrounds: [{ urls: ['bg.jpg?w_100'], alt: '', width: 600, height: 300 }, { urls: ['tiny.jpg'], alt: '', width: 40, height: 40 }],
      bandLayers: [{ src: 'bg.jpg?w_200', alt: '', kind: 'background', w: 600, h: 300 }],
    });
    expect(images.map(i => i.src)).toEqual(['bg.jpg?w_100', 'bg.jpg?w_200']);
    expect(dedupeImages(images).map(i => i.src)).toEqual(['bg.jpg?w_100']);
  });

  const location = { href: 'https://example.com/page', origin: 'https://example.com' };
  it.each([
    ['/start?x=1', '/start?x=1'],
    ['https://example.com/a#b', '/a'],
    ['https://other.com/a', 'https://other.com/a'],
    ['#top', ''],
    ['mailto:a@b.c', 'mailto:a@b.c'],
  ])('normalizeButtonHref(%s) = %s', (raw, expected) => {
    expect(normalizeButtonHref(raw, location)).toBe(expected);
  });

  it('shapes buttons with an icon after the label and drops empty ones', () => {
    const svg = { markup: '<svg/>', left: 200, width: 16, height: 16 };
    expect(shapeButtons([
      { rawLabel: 'Go', label: 'Go', href: '/go', backgroundColor: 'rgb(255, 0, 0)', color: 'rgb(0, 0, 0)', svg, textBox: { left: 100, width: 50 } },
      { rawLabel: '', label: '', href: '', backgroundColor: 'rgba(0, 0, 0, 0)', color: '', svg: null, textBox: null },
    ], location)).toEqual([
      { label: 'Go', href: '/go', bg: 'rgb(255, 0, 0)', color: 'rgb(0, 0, 0)', icon: { markup: '<svg/>', w: 16, h: 16 }, iconAfter: true },
    ]);
  });
});

describe('grids', () => {
  const host = (f: Partial<GridHostCandidateFact>): GridHostCandidateFact => ({
    kidCount: 3, uniformTag: true, withImg: 0, horiz: false, kidBoxes: [{ top: 0, width: 300 }, { top: 0, width: 300 }, { top: 0, width: 300 }], ...f,
  });
  it.each([
    { name: 'image cards beat a plain stack', hosts: [host({ kidBoxes: [{ top: 0, width: 1400 }, { top: 300, width: 1400 }, { top: 600, width: 1400 }] }), host({ withImg: 1 })], expected: 1 },
    { name: 'a horizontal row beats a vertical one', hosts: [host({ kidBoxes: [{ top: 0, width: 1400 }, { top: 300, width: 1400 }, { top: 600, width: 1400 }] }), host({ horiz: true })], expected: 1 },
    { name: 'ties keep the first candidate', hosts: [host({}), host({})], expected: 0 },
    { name: 'no candidates', hosts: [], expected: -1 },
  ])('pickGridHost: $name', ({ hosts, expected }) => {
    expect(pickGridHost(hosts, 1440)).toBe(expected);
  });

  it.each([
    ['grid', 'row', 'grid'],
    ['inline-flex', 'row', 'flex-row'],
    ['flex', 'column', 'flex-column'],
    ['block', 'row', 'stack'],
  ])('childLayoutOf(%s, %s) = %s', (display, direction, expected) => {
    expect(childLayoutOf(display, direction)).toBe(expected);
  });

  it('shapes a card on its opaque inner surface', () => {
    const cell: RawCellFacts = {
      texts: [{ t: 'Plan', size: 20, family: 'georgia', lh: 1.2 }],
      image: null,
      svg: { markup: '<svg/>', left: 140, right: 160, width: 20, height: 20 },
      button: 'Choose',
      cell: { color: 'rgba(0, 0, 0, 0)', radius: 0, width: 300, height: 300, box: box(0, 0, 300, 300) },
      layers: [{ color: 'rgb(240, 240, 240)', radius: 12, box: box(10, 10, 280, 280) }],
      content: [
        { tag: 'svg', textAlign: 'start', box: box(140, 30, 20, 20) },
        { tag: 'h3', textAlign: 'center', box: box(30, 60, 240, 30) },
      ],
    };
    expect(shapeCell(cell)).toEqual({
      texts: cell.texts,
      image: null,
      icon: { markup: '<svg/>', w: 20, h: 20 },
      button: 'Choose',
      bg: 'rgb(240, 240, 240)',
      radius: 12,
      pad: { t: 20, r: 20, b: 140, l: 20 },
      align: 'center',
      iconAlign: 'center',
    });
  });
});

describe('evaluationBudget', () => {
  afterEach(() => vi.useRealTimers());

  it('shares one deadline across evaluates and reports the whole budget', async () => {
    vi.useFakeTimers();
    const budget = evaluationBudget(1000);
    const first = budget(new Promise(resolve => setTimeout(() => resolve('a'), 600)));
    await vi.advanceTimersByTimeAsync(600);
    await expect(first).resolves.toBe('a');
    const second = budget(new Promise(resolve => setTimeout(resolve, 600)));
    const settled = expect(second).rejects.toThrow('evaluate timeout after 1000ms');
    await vi.advanceTimersByTimeAsync(400);
    await settled;
  });
});
