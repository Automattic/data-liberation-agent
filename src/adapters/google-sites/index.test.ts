import { readFileSync, existsSync } from 'node:fs';
import { load } from 'cheerio';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it, test } from '../../../test/browser.js';
import { findAdapter } from '../index.js';
import { applyCaptureRemovals } from '../../lib/screenshot/apply-removals.js';
import { canonicalizeInteractionReport } from '../../lib/screenshot/canonicalize-interaction-report.js';
import { wireCapturedComponents } from '../../lib/static-components.js';
import type { CapturedComponent } from '../../lib/screenshot/component-states.js';
import { googleSitesAdapter, canonicalizeGoogleSitesHtml, authoredEmbedDocument } from './index.js';
import { detection } from './detection.js';

const fixture = readFileSync(new URL('./fixture.html', import.meta.url), 'utf8');

function assertPortable(html: string) {
  const $ = load(html);
  expect($('body').text()).not.toMatch(/Skip to|Site actions|Report abuse|Submit|Cancel/);
  expect($('a[href*="viewer_footer"]').length).toBe(0);
  expect($('#ow11, [data-last-updated-at-time]').length).toBe(0);
  expect($('#atIdViewHeader h1').text()).toBe('Community garden');
  expect($('nav a').attr('href')).toBe('/about');
  expect($('main p').text()).toBe('Grow together.');
  expect($('#owner-footer').text()).toBe('Garden volunteers');
  expect($('#owner-button').text()).toBe('Page details');
  expect($('a[href="https://sites.google.com/view/garden"]').text()).toBe('Our Google Sites guide');
  expect($('[jscontroller],[jsaction],[jsname],[jsmodel],[jsshadow],[jsslot],[jsowner],[data-idom-class]').length).toBe(0);
}

describe('Google Sites adapter', () => {
  it('registers the adapter and identifies document markers on custom domains', () => {
    expect(findAdapter('google-sites')).toBe(googleSitesAdapter);
    for (const html of [fixture, '<body data-legacy-theme-name="Simple">', '<header id="atIdViewHeader">']) {
      expect(detection.sourceSignals!.some(({ pattern }) => pattern.test(html))).toBe(true);
    }
    for (const html of ['<p>Google Sites</p>', '<a href="https://sites.google.com/view/example">Example</a>', '<div jscontroller="OtherGoogleApp">']) {
      expect(detection.sourceSignals!.some(({ pattern }) => pattern.test(html))).toBe(false);
    }
    expect(detection.hosts).toEqual(['sites.google.com']);
  });

  it('uses authored full-page embed HTML but leaves ordinary pages unchanged', () => {
    const embedded = authoredEmbedDocument(fixture, 'https://garden.example/full-page-embed');
    expect(embedded).toContain('<base href="https://garden.example/full-page-embed">');
    const $embedded = load(embedded!);
    expect($embedded('h1').text()).toBe('Fixture heading');
    expect($embedded('p').text()).toBe('Fixture paragraph.');
    expect($embedded('title').text()).toBe('Community garden');
    expect(authoredEmbedDocument('<html><body><p>Ordinary</p></body></html>', 'https://garden.example/')).toBeUndefined();
  });

  it('removes only viewer chrome and frozen runtime attributes', () => {
    const $ = load(fixture);
    for (const selector of googleSitesAdapter.liberation!.removeSelectors!) $(selector).remove();
    const html = canonicalizeGoogleSitesHtml($.html());
    assertPortable(html);
    expect(canonicalizeGoogleSitesHtml(html)).toBe(html);
    const panel = canonicalizeGoogleSitesHtml('<div jscontroller="Panel"><a jsaction="click:go" href="/about">About</a></div>');
    expect(panel).toBe('<div><a href="/about">About</a></div>');
    expect(canonicalizeGoogleSitesHtml('<!DOCTYPE html><html><head></head><body><p jsname="x">x</p></body></html>')).toBe('<!DOCTYPE html><html><head></head><body><p>x</p></body></html>');
  });

  it('keeps interaction selectors intact while canonicalizing their markup', () => {
    const selector = 'body > main:nth-of-type(1) > section:nth-of-type(3) > div:nth-of-type(1) > div:nth-of-type(2)';
    const panel = 'body > main:nth-of-type(1) > section:nth-of-type(3) > div:nth-of-type(1) > div:nth-of-type(3)';
    const components: CapturedComponent[] = [{ selector, panel, kind: 'tabs', status: 'captured', initial: 'tab-0', transitions: [{ from: 'tab-0', to: 'tab-1', trigger: { selector: `${selector} > button:nth-of-type(2)`, action: 'click' } }], states: [
      { id: 'tab-0', html: '<div role="tabpanel" id="p0" jsname="x">One</div>' },
      { id: 'tab-1', html: '<div role="tabpanel" id="p1" jsname="x">Two</div>' },
    ] }];
    const report = canonicalizeInteractionReport({ components }, canonicalizeGoogleSitesHtml);
    const [component] = report.components;
    expect(component.selector).toBe(selector);
    expect(component.panel).toBe(panel);
    expect(component.transitions[0].trigger.selector).toBe(`${selector} > button:nth-of-type(2)`);
    expect(component.states[0].html).toBe('<div role="tabpanel" id="p0">One</div>');
    const page = '<!DOCTYPE html><html><body><main><section></section><section></section><section><div><h2>Units</h2><div role="tablist"><button role="tab">A</button><button role="tab">B</button></div><div id="region"></div></div></section></main></body></html>';
    expect(() => wireCapturedComponents(page, report.components)).not.toThrow();
  });
});

// One browser pass (~1 second): exercise the actual pre-probe removal seam.
describe.skipIf(!existsSync(chromium.executablePath()))('Google Sites browser cleanup', () => {
  it('removes viewer controls before capture without disabling the live runtime', async ({ newPage }) => {

    {
      const page = await newPage();
      await page.setContent(fixture);
      await applyCaptureRemovals(page, {
        removeSelectors: googleSitesAdapter.liberation!.removeSelectors,
        ctx: { url: 'https://garden.example/', viewport: 'desktop' },
      });
      expect(await page.locator('nav').getAttribute('jsname')).toBe('Nav');
      assertPortable(canonicalizeGoogleSitesHtml(await page.content()));
    }
  });
});
