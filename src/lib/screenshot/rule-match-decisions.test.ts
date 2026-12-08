import { describe, expect, it } from 'vitest';
import { selectorMatchPlan } from './rule-match-decisions.js';
import { addRuleMatchViewport, graftRuleMatches, projectRuleMatches, ruleMatchViewport, type RuleMatchObservation } from './rule-matches.js';

describe('selectorMatchPlan', () => {
	it.each([
		['.a .b', [{ text: '.a .b' }]],
		['.a > .b, .c + .d ~ .e', [{ text: '.a > .b' }, { text: '.c + .d ~ .e' }]],
		['li:nth-child(2n+1)', [{ text: 'li:nth-child(2n+1)' }]],
		[':is(.a, .b) > p', [{ text: ':is(.a, .b) > p' }]],
		['a[title="x, y > z"]', [{ text: 'a[title="x, y > z"]' }]],
		['.btn:hover', [{ text: '.btn:hover', matched_as: '.btn', state: ['hover'] }]],
		['.nav a:focus-within:not(:hover)', [{ text: '.nav a:focus-within:not(:hover)', matched_as: '.nav a:not(:hover)', state: ['focus-within'] }]],
		['input:checked + label:active', [{ text: 'input:checked + label:active', matched_as: 'input:checked + label', state: ['active'] }]],
		['.card:hover .title', [{ text: '.card:hover .title' }]],
		['.x > :hover', [{ text: '.x > :hover', matched_as: '.x > *', state: ['hover'] }]],
		['p::before', [{ text: 'p::before', matched_as: 'p', pseudo_element: 'before' }]],
		['a:hover::after', [{ text: 'a:hover::after', matched_as: 'a', pseudo_element: 'after', state: ['hover'] }]],
		['ul li::marker', [{ text: 'ul li::marker', matched_as: 'ul li', pseudo_element: 'marker' }]],
		['input::placeholder', [{ text: 'input::placeholder', matched_as: 'input', pseudo_element: 'placeholder' }]],
		['p:first-letter', [{ text: 'p:first-letter', matched_as: 'p', pseudo_element: 'first-letter' }]],
		['::selection', [{ text: '::selection', matched_as: '*', pseudo_element: 'selection' }]],
		['.scroll::-webkit-scrollbar-thumb:hover', [{ text: '.scroll::-webkit-scrollbar-thumb:hover', matched_as: '.scroll', pseudo_element: '-webkit-scrollbar-thumb' }]],
		['.md\\:hover\\:x:hover', [{ text: '.md\\:hover\\:x:hover', matched_as: '.md\\:hover\\:x', state: ['hover'] }]],
	])('plans %s', (selector, expected) => {
		expect(selectorMatchPlan(selector)).toEqual(expected);
	});

	it('resolves nested rules against their parent with :is() semantics', () => {
		expect(selectorMatchPlan('& .b', '.a, .c')).toEqual([{ text: '& .b', matched_as: ':is(.a, .c) .b', resolved: ':is(.a, .c) .b' }]);
		expect(selectorMatchPlan('&:hover', 'a')).toEqual([{ text: '&:hover', matched_as: ':is(a)', state: ['hover'], resolved: ':is(a):hover' }]);
		expect(selectorMatchPlan('> p', '.a')).toEqual([{ text: '> p', matched_as: ':is(.a) > p', resolved: ':is(.a) > p' }]);
	});
});

describe('rule match table', () => {
	const observation = (matches: string[][], extra: RuleMatchObservation['rules'] = []): RuleMatchObservation => ({
		sheets: [{ owner: 'n3', inline: 0 }],
		rules: [{ sheet: 0, path: [0], selector: '.a, .b', selectors: [{ text: '.a' }, { text: '.b' }], matches }, ...extra],
	});

	it('lists each rule once and aligns every viewport to it, with null where a rule was absent', () => {
		const late = { sheet: 0, path: [1], selector: '.c', selectors: [{ text: '.c' }], matches: [['n9']] };
		let table = addRuleMatchViewport(undefined, 'desktop', observation([['n1'], ['n2']]));
		table = addRuleMatchViewport(table, 'mobile', observation([['n1'], []], [late]));
		expect(table.rules.map(rule => rule.selector)).toEqual(['.a, .b', '.c']);
		expect(table.viewports).toEqual({ desktop: [[['n1'], ['n2']], null], mobile: [[['n1'], []], [['n9']]] });
		expect(ruleMatchViewport(table, 'desktop')!.rules).toHaveLength(1);
		expect(projectRuleMatches(table, new Set(['n1']), ['mobile', 'tablet']).viewports).toEqual({ mobile: [[['n1'], []], [[]]] });
	});

	it('renames another document\'s matches and drops IDs without a counterpart', () => {
		const table = addRuleMatchViewport(undefined, 'desktop', observation([['n1'], ['n2']]));
		const merged = addRuleMatchViewport(table, 'mobile', { ...observation([['p1'], ['p7']]), sheets: [{ owner: 'p0', inline: 0 }] }, id => ({ p1: 'n1', p0: 'n3' })[id]);
		expect(merged.sheets).toEqual([{ owner: 'n3', inline: 0 }]);
		expect(merged.viewports.mobile).toEqual([[['n1'], []]]);
		const phone = addRuleMatchViewport(undefined, 'desktop', observation([['p5'], []]));
		expect(graftRuleMatches(table, phone, [['p5', 'mobile:p5']], ['desktop']).viewports.desktop).toEqual([[['n1', 'mobile:p5'], ['n2']]]);
	});
});
