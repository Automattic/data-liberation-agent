import { describe, expect, it } from 'vitest';
import {
  MAX_DISCLOSURE_HTML_BYTES,
  boundDisclosureHtml,
  classTokens,
  clickActivationVerdict,
  clickDisclosurePlan,
  disclosureInteraction,
  eligiblePopulatedDisclosures,
  exclusiveClusterPairs,
  exclusiveGroup,
  mountedGroupsToProbe,
  normalizationPlan,
  orderRemainderControls,
  populatedToRest,
  populatedVerdict,
  remainderVerdicts,
  retryRemainderControl,
  selectDisclosureCandidates,
  styleDeclarations,
  type ClickActivationFact,
  type ClipStateFact,
  type DisclosureCandidateFact,
  type PopulatedProbeFact,
} from './dynamic-content-decisions.js';

const trigger = { selector: 'body > div > button', tag: 'button', label: 'Shipping' };
const target = { selector: '#panel', tag: 'div', id: 'panel' };

describe('selectDisclosureCandidates', () => {
  const empty: DisclosureCandidateFact = { snapshot: false, mounted: false, hasContent: false };
  const populated: DisclosureCandidateFact = { snapshot: false, mounted: false, hasContent: true };
  const mounted: DisclosureCandidateFact = { snapshot: false, mounted: true, hasContent: true };
  const toggle: DisclosureCandidateFact = { snapshot: true, mounted: false, hasContent: true };

  it.each([
    ['hydrates empty and mounted targets, skips populated ones', [empty, populated, mounted], { hydrated: 0, togglesDone: 0 }, [0, 2]],
    ['puts toggles after hydration candidates', [toggle, empty, toggle], { hydrated: 0, togglesDone: 0 }, [1, 0, 2]],
    ['bounds hydration by the remaining budget', [empty, empty, empty], { hydrated: 62, togglesDone: 0 }, [0, 1]],
    ['bounds toggles by the remaining toggle budget', [toggle, toggle, toggle], { hydrated: 0, togglesDone: 7 }, [0]],
    ['selects nothing once both budgets are spent', [empty, toggle], { hydrated: 64, togglesDone: 8 }, []],
  ] as const)('%s', (_label, found, spent, expected) => {
    expect(selectDisclosureCandidates([...found], { limit: 64, toggleLimit: 8, ...spent })).toEqual(expected);
  });
});

describe('exclusive groups', () => {
  it('probes only groups with at least two mounted panels', () => {
    expect(mountedGroupsToProbe([1, 2, 0, 3])).toEqual([1, 3]);
  });

  it.each([
    ['second opens and first closes', { firstOpened: true, routeStable: true, secondOpened: true, firstClosed: true }, true],
    ['first never opened', { firstOpened: false, routeStable: true, secondOpened: true, firstClosed: true }, false],
    ['route moved', { firstOpened: true, routeStable: false, secondOpened: true, firstClosed: true }, false],
    ['both stay open', { firstOpened: true, routeStable: true, secondOpened: true, firstClosed: false }, false],
  ])('%s', (_label, fact, exclusive) => {
    expect(exclusiveGroup(fact)).toBe(exclusive);
  });

  it('pairs a collapsed member first within each multi-member cluster', () => {
    // observed prepared indexes 0..3; clusters 0,0,1,null; entry 0 rests expanded.
    expect(exclusiveClusterPairs([0, 1, 2, 3], [0, 0, 1, null], [true, false, false, false])).toEqual([{ cluster: 0, first: 1, second: 0 }]);
    expect(exclusiveClusterPairs([0, 1], [0, 0], [true, true])).toEqual([{ cluster: 0, first: 0, second: 1 }]);
  });
});

describe('eligiblePopulatedDisclosures', () => {
  it.each([
    ['clipped panels are eligible', [{ clipped: true, peers: null }, { clipped: false, peers: null }], 10, [0]],
    ['an unclipped panel joins through a clipped cluster peer', [{ clipped: false, peers: [1] }, { clipped: true, peers: [0] }], 10, [0, 1]],
    ['an unclipped cluster without clipped peers is not', [{ clipped: false, peers: [1] }, { clipped: false, peers: [0] }], 10, []],
    ['the remaining budget bounds the result', [{ clipped: true, peers: null }, { clipped: true, peers: null }], 1, [0]],
  ])('%s', (_label, pairs, budget, expected) => {
    expect(eligiblePopulatedDisclosures(pairs, budget)).toEqual(expected);
  });
});

const clip = (overrides: Partial<ClipStateFact> = {}): ClipStateFact => ({
  display: 'block', opacity: '1', heightZero: false, className: '', inlineDisplay: '', inlineOpacity: '', ...overrides,
});
const populatedFact = (overrides: Partial<PopulatedProbeFact> = {}): PopulatedProbeFact => ({
  outcome: 'settled', trigger, target, routeStable: true, revealed: true, reversed: true,
  expanded: false, controls: 'panel', text: 'Answer', first: [], second: [], ...overrides,
});

describe('populatedVerdict', () => {
  it.each([
    ['a reversible reveal is observed', populatedFact(), { observed: true }],
    ['a throwing activation is dropped silently', populatedFact({ outcome: 'click-threw' }), { observed: false }],
    ['a throwing close is dropped silently', populatedFact({ outcome: 'close-threw' }), { observed: false }],
    ['a non-revealing activation is recorded', populatedFact({ outcome: 'not-revealed' }),
      { observed: false, record: { status: 'no-dialog', trigger, target, error: 'Populated disclosure did not reveal.' } }],
    ['a moved route is not reversible', populatedFact({ routeStable: false }),
      { observed: false, record: { status: 'no-dialog', trigger, target, error: 'Populated disclosure concealment did not reverse.' } }],
    ['an unreversed close is recorded', populatedFact({ reversed: false }),
      { observed: false, record: { status: 'no-dialog', trigger, target, error: 'Populated disclosure concealment did not reverse.' } }],
  ])('%s', (_label, fact, expected) => {
    expect(populatedVerdict(fact)).toEqual(expected);
  });

  it('forces every prepared disclosure without an observed twin back to rest', () => {
    const facts = [populatedFact(), populatedFact({ controls: 'other' }), populatedFact({ text: 'Different' }), populatedFact()];
    expect(populatedToRest(facts, [0])).toEqual([1, 2]);
  });
});

describe('normalizationPlan', () => {
  it('normalizes only concealment that reverses, oriented by the resting expansion', () => {
    const closed = [
      clip({ display: 'none', inlineDisplay: 'none' }),
      clip({ opacity: '0' }),
      clip({ heightZero: true, className: 'item closed shared' }),
      clip({ display: 'none' }),
    ];
    const open = [
      clip({ display: 'flex', inlineDisplay: 'flex' }),
      clip({ opacity: '1', inlineOpacity: '' }),
      clip({ className: 'item shared is-open' }),
      clip({ display: 'none' }),
    ];
    const expected = [
      { display: 'flex' },
      { opacity: '' },
      { reveal: { remove: ['closed'], add: ['is-open'] } },
      {},
      null,
    ];
    expect(normalizationPlan(populatedFact({ expanded: false, first: [...closed, clip()], second: open }))).toEqual(expected);
    expect(normalizationPlan(populatedFact({ expanded: true, first: open, second: [...closed, clip()] }))).toEqual(expected);
  });
});

describe('remainder controls', () => {
  it('ranks explicit hooks first and keeps document order otherwise', () => {
    expect(orderRemainderControls([false, true, false, true])).toEqual([1, 3, 0, 2]);
  });

  const entry = { effect: false, native: false, hook: true, pointer: false };
  it.each([
    ['an effect-free hook is inert', false, entry, 'inert'],
    ['a pointer-styled control without effect is inert', false, { ...entry, hook: false, pointer: true }, 'inert'],
    ['a control with a local effect is neither', false, { ...entry, effect: true }, 'none'],
    ['a native control is never inert', false, { ...entry, native: true }, 'none'],
    ['an undecorated control is never inert', false, { ...entry, hook: false }, 'none'],
    ['an inconclusive window sends every member to the solo proof', true, entry, 'solo'],
  ] as const)('%s', (_label, inconclusive, fact, verdict) => {
    expect(remainderVerdicts({ inconclusive, entries: [fact] })).toEqual([verdict]);
  });
});

const activation = (overrides: Partial<ClickActivationFact> = {}): ClickActivationFact => ({
  threw: false, mutated: true, componentMutated: true, browserEffect: false, navigationBlocked: false, geometryChanged: true,
  urlChanged: false, historyChanged: false, native: false, hook: false, pointer: true, routeChanged: false,
  concealedBefore: 1, foreign: 0, revealed: 1, openedClipped: false, shapeMatches: true, retries: 0, ...overrides,
});
const quiet = { mutated: false, componentMutated: false, geometryChanged: false };

describe('clickActivationVerdict', () => {
  it.each([
    ['a clean single reveal opens', activation(), false, { kind: 'opened' }],
    ['an effect-free pointer control is inert', activation(quiet), false, { kind: 'inert' }],
    ['an effect-free native control is not inert', activation({ ...quiet, native: true, concealedBefore: 0, revealed: 0 }), false,
      { kind: 'failure', reason: 'activation revealed nothing' }],
    ['a throw fails', activation({ threw: true }), false, { kind: 'failure', reason: 'activation threw' }],
    ['a blocked navigation fails', activation({ navigationBlocked: true }), false, { kind: 'failure', reason: 'activation navigated' }],
    ['a route change fails', activation({ routeChanged: true }), false, { kind: 'failure', reason: 'activation navigated' }],
    ['a remainder control without concealment is restored', activation({ concealedBefore: 0, revealed: 0 }), true, { kind: 'remainder' }],
    ['a grouped control without concealment reveals nothing', activation({ concealedBefore: 0, revealed: 0 }), false,
      { kind: 'failure', reason: 'activation revealed nothing' }],
    ['a foreign change fails', activation({ foreign: 2 }), false, { kind: 'failure', reason: 'activation changed content outside its own item' }],
    ['two regions fail', activation({ revealed: 2 }), false, { kind: 'failure', reason: 'activation revealed more than one region' }],
    ['closing another item fails', activation({ openedClipped: true }), false, { kind: 'failure', reason: 'opening one item closed another' }],
    ['a structural change fails', activation({ shapeMatches: false }), false, { kind: 'failure', reason: 'activation changed more than presentation' }],
  ] as const)('%s', (_label, fact, remainder, verdict) => {
    expect(clickActivationVerdict(fact, remainder)).toEqual(verdict);
  });

  it.each([
    ['an unrelated mutation with a restored control retries', activation({ componentMutated: false, geometryChanged: false }), true, true],
    ['a component mutation does not', activation({ geometryChanged: false }), true, false],
    ['an unrestored control does not', activation({ componentMutated: false, geometryChanged: false }), false, false],
    ['two retries are the limit', activation({ componentMutated: false, geometryChanged: false, retries: 2 }), true, false],
  ])('%s', (_label, fact, restored, retry) => {
    expect(retryRemainderControl(fact, restored)).toBe(retry);
  });
});

describe('clickDisclosurePlan', () => {
  it.each([
    ['token order and style spacing are not state', [{ className: 'a b', style: 'color: red;' }], [{ className: 'b a b', style: 'color:red' }], { restyles: false, swaps: [] }],
    ['an item that restyles itself is not representable', [{ className: 'item', style: null }], [{ className: 'item open', style: null }], { restyles: true }],
    ['descendant class and style differences become swaps',
      [{ className: 'item', style: null }, { className: 'icon', style: null }, { className: null, style: 'height:0' }],
      [{ className: 'item', style: null }, { className: 'icon rotated', style: null }, { className: null, style: 'height: auto' }],
      { restyles: false, swaps: [
        { index: 1, name: 'class', open: 'icon rotated', closed: 'icon' },
        { index: 2, name: 'style', open: 'height: auto', closed: 'height:0' },
      ] }],
  ])('%s', (_label, closed, open, plan) => {
    expect(clickDisclosurePlan(closed, open)).toEqual(plan);
  });

  it('canonicalizes tokens and declarations', () => {
    expect(classTokens(' b  a b ')).toBe('a b');
    expect(classTokens(null)).toBe('');
    expect(styleDeclarations('color : red ; margin: 0 , 1px;')).toBe('color:red;margin:0,1px');
  });
});

describe('disclosure records', () => {
  it('folds a captured record into a disclosure interaction', () => {
    expect(disclosureInteraction({ status: 'captured', trigger, target, html: '<div id="panel">A</div>' })).toEqual({
      status: 'captured',
      kind: 'disclosure',
      trigger: { selector: trigger.selector, tag: 'button', ariaHaspopup: '', ariaControls: 'panel', label: 'Shipping', dataBindings: {} },
      dialog: { selector: '#panel', tag: 'div', id: 'panel', role: 'region', ariaModal: false, html: '<div id="panel">A</div>', htmlBytes: 23, htmlTruncated: false },
    });
  });

  it('keeps an uncaptured record without a dialog', () => {
    expect(disclosureInteraction({ status: 'no-dialog', trigger: { selector: 'x', tag: 'div' }, target: { selector: 'y', tag: 'div' }, error: 'nope' })).toEqual({
      status: 'no-dialog', kind: 'disclosure', trigger: { selector: 'x', tag: 'div', ariaHaspopup: '', dataBindings: {} }, error: 'nope',
    });
  });

  it('bounds stored HTML by bytes', () => {
    const html = 'é'.repeat(MAX_DISCLOSURE_HTML_BYTES);
    const bounded = boundDisclosureHtml(html);
    expect(bounded.bytes).toBe(MAX_DISCLOSURE_HTML_BYTES * 2);
    expect(bounded.truncated).toBe(true);
    expect(Buffer.byteLength(bounded.html)).toBeLessThanOrEqual(MAX_DISCLOSURE_HTML_BYTES + 3);
  });
});
