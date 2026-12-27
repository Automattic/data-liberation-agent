import { describe, expect, it } from 'vitest';
import { confirmedLoadRootClasses, loadGeometrySegments, loadOnlyDifferences, loadRootClassCandidates, loadSampleWidth, nextLoadWidth, nextRootClassLoadWidth, ruleApplies, sameDeclaration, type LoadGeometryRule } from './load-geometry-decisions.js';
import type { InlineGeometryElement, InlineGeometryFacts } from './load-geometry-facts.js';

const element = (values: Record<string, string>, extra: Partial<InlineGeometryElement> = {}): InlineGeometryElement => ({
	tag: 'div', id: '', classes: ['box'], learned: [], values: Object.fromEntries(Object.entries(values).map(([name, raw]) => [name, { raw }])), ...extra,
});
const page = (values: Record<string, string>, extra?: Partial<InlineGeometryElement>): InlineGeometryFacts => ({ box: element(values, extra) });
const rule = (samples: Array<[number, string]>, captured = samples.at(-1)![1]): LoadGeometryRule => ({
	element: 'box', tag: 'div', id: '', classes: ['box'], property: 'height', captured, samples: samples.map(([width, value]) => ({ width, value })),
});

describe('load-width differences', () => {
	const found = [{ element: 'box', property: 'height' }];
	it.each<[string, InlineGeometryFacts, InlineGeometryFacts, InlineGeometryFacts, unknown]>([
		['a value only the narrow load writes', page({}), page({}), page({ height: '9px' }), found],
		['a value only the wide load writes', page({ height: '9px' }), page({ height: '9px' }), page({}), found],
		['one property, two values', page({ height: '9px' }), page({ height: '9px' }), page({ height: '5px' }), found],
		['no difference', page({ height: '9px' }), page({ height: '9px' }), page({ height: '9px' }), []],
		['a value the resize moves belongs to fluid learning', page({ height: '9px' }), page({ height: '7px' }), page({ height: '5px' }), []],
		['an element one load lacks', page({ height: '9px' }), page({ height: '9px' }), {}, []],
		['another element in the same place', page({ height: '9px' }), page({ height: '9px' }), page({}, { tag: 'nav' }), []],
	])('%s', (_name, wide, resized, narrow, expected) => expect(loadOnlyDifferences(wide, resized, narrow)).toEqual(expected));

	it('drops a value two loads at one width disagree on', () => {
		expect(sameDeclaration(page({ height: '5px' }), page({ height: '5px' }), found[0]!)).toBe(true);
		expect(sameDeclaration(page({ height: '5px' }), page({ height: '6px' }), found[0]!)).toBe(false);
	});
});

it('loads between the samples a value changes across until the change is pinned', () => {
	expect(nextLoadWidth([rule([[768, ''], [1440, '9px']])], [])).toBe(1023);
	expect(nextLoadWidth([rule([[768, ''], [1023, ''], [1440, '9px']])], [])).toBe(1024);
	expect(nextLoadWidth([rule([[1023, ''], [1024, ''], [1440, '9px']])], [])).toBe(1279);
	expect(nextLoadWidth([rule([[1023, ''], [1024, '9px']])], [1100])).toBeUndefined();
	expect(nextLoadWidth([rule([[1023, ''], [1024, ''], [1199, '9px']])], [1100])).toBe(1101);
});

it('samples a tablet width the desktop document serves', () => {
	expect([loadSampleWidth(391, 1440), loadSampleWidth(1000, 1440), loadSampleWidth(1200, 1440), loadSampleWidth(1440, 1440)]).toEqual([768, 1024, 1320, undefined]);
});

describe('load-width root classes', () => {
	const name = { root: 'body', class: 'compact' } as const;
	const sample = (width: number, present = false) => ({ width, html: [], body: present ? ['compact'] : [] });
	const wide = sample(1440), narrow = sample(768, true), resized = sample(768);
	it.each([
		['runtime-only', [wide, resized], [name]],
		['already seen resizing', [wide, narrow], []],
		['declared by the source', [wide, { html: [], body: ['compact'] }], []],
	])('signals %s', (_label, desktop, expected) => {
		expect(loadRootClassCandidates(sample(390, true), desktop)).toEqual(expected);
	});
	it.each([
		['reproduced only by fresh loads', resized, narrow, narrow, [name]],
		['added on resize', narrow, narrow, narrow, []],
		['does not repeat', resized, narrow, resized, []],
		['phone identity only', resized, resized, resized, []],
	])('confirms %s', (_label, after, first, repeated, expected) => {
		expect(confirmedLoadRootClasses([name], wide, after, first, repeated)).toEqual(expected);
	});
	it.each([
		['starts at the next tablet width', [narrow, wide], [], 768, 1024],
		['samples the lower edge of the desktop band', [narrow, sample(1024), wide], [], 390, 390],
		['prefers an authored boundary', [narrow, sample(1024), wide], [849], 768, 850],
		['checks the other side of an authored boundary', [narrow, sample(850), wide], [849], 768, 849],
		['bisects without a stylesheet boundary', [narrow, sample(1024), wide], [], 768, 896],
		['stops at adjacent observations', [sample(849, true), sample(850), wide], [], 849, undefined],
	])('%s', (_label, observations, boundaries, floor, expected) => {
		expect(nextRootClassLoadWidth([name], observations, boundaries, floor)).toBe(expected);
	});
});

describe('width-scoped segments', () => {
	const ranges = (from: number | null, samples: Array<[number, string]>, captured?: string) => {
		const { segments, release } = loadGeometrySegments(rule(samples, captured), from);
		return { release, segments: segments.map(({ minWidth, maxWidth, model }) => [minWidth, maxWidth, model.css]) };
	};
	it('leaves the capture width to the document when a rule can override it', () => {
		expect(ranges(null, [[390, '5px'], [768, '5px'], [1023, '5px'], [1024, ''], [1440, '']])).toEqual({ release: false, segments: [[null, 1023, '5px']] });
		expect(ranges(701, [[768, '5px'], [1440, '9px']])).toEqual({ release: false, segments: [[701, 1439, '5px']] });
	});
	it('moves the capture value into a rule when a narrower load writes none', () => {
		expect(ranges(701, [[390, '3px'], [768, ''], [1024, '9px'], [1440, '9px']])).toEqual({ release: true, segments: [[1024, null, '9px']] });
	});
	it('carries nothing when the served widths agree', () => {
		expect(ranges(701, [[390, '3px'], [768, '9px'], [1440, '9px']])).toEqual({ release: false, segments: [] });
	});
});

it('applies a rule only to the element it was measured on', () => {
	const measured = rule([[768, ''], [1440, '9px']]);
	expect(ruleApplies(measured, element({ height: '9px' }), false)).toBe(true);
	expect(ruleApplies(measured, element({ height: '9px' }, { classes: ['box', 'loaded'] }), true)).toBe(true);
	expect(ruleApplies(measured, element({ height: '9px' }, { classes: ['box', 'loaded'] }), false)).toBe(false);
	expect(ruleApplies(measured, element({ height: '8px' }), true)).toBe(false);
	// Learning that fitted the frozen value as a constant leaves it in place; any other fit owns the property.
	expect(ruleApplies(measured, element({ height: '9px' }, { learned: ['height'] }), true)).toBe(true);
	expect(ruleApplies(rule([[768, ''], [1440, '9.4px']]), element({ height: '9px' }, { learned: ['height'] }), true)).toBe(true);
	expect(ruleApplies(measured, element({ height: '10vw' }, { learned: ['height'] }), true)).toBe(false);
	expect(ruleApplies(rule([[768, '9px'], [1440, '']]), element({}, { learned: ['height'] }), true)).toBe(false);
	expect(ruleApplies(measured, undefined, true)).toBe(false);
});
