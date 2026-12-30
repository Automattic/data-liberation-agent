import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';

import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { capture } from '../../adapters/squarespace/capture.js';
import { capturePageHtml } from './page-serialization.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { sanitizeFrozenHtml } from './freeze.js';
import { captureTriggeredDialogs } from './interaction-capture.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
import { isGoogleMapHost } from './rendered-google-maps.js';
import { PORTABLE_WIDGET_OWNERSHIP_SOURCE } from './portable-widget-ownership.js';
import { bindBoxTreeEvidence, captureBoxTree, stampNodeIds, type BoxTreeObservation } from './box-tree.js';

it('keeps map runtime dialogs out of page panels while retaining a real site dialog', async ({ newPage }) => {

  {
    const page = await newPage();
    await page.setContent(`<!doctype html><style>
      .gm-style { position:relative; width:640px; height:320px }
    </style><main><div class="page-map"><div>
      <div><button id="map-help" aria-haspopup="dialog" aria-controls="map-dialog"
        onclick="document.getElementById('map-dialog').show()">Keyboard shortcuts</button></div>
      <div aria-label="Map"><div><div class="LGLeeN-keyboard-shortcuts-view">
        <table><tr><td>Use arrow keys to move the map</td></tr></table>
      </div></div></div>
      <div class="gm-style">
        <a href="https://maps.google.com/maps?ll=12.345,23.456&z=9">View map</a>
      </div>
    </div><gmp-internal-dialog class="keyboard-shortcuts-dialog-view">
      <dialog id="map-dialog" class="zlDrU-basic-dialog-element" aria-label="Keyboard shortcuts">
        <p>Use arrow keys to move the map</p>
        <button onclick="this.closest('dialog').close()">Close</button>
      </dialog>
    </gmp-internal-dialog></div>
    <button id="newsletter" aria-haspopup="dialog" aria-controls="newsletter-dialog"
      onclick="document.getElementById('newsletter-dialog').showModal()">Newsletter</button>
    <dialog id="newsletter-dialog" aria-label="Newsletter">
      <p>Newsletter information</p><button onclick="this.closest('dialog').close()">Close</button>
    </dialog></main>`);
    const captured = await capturePageHtml(page);
    expect(load(captured)('.gm-style iframe')).toHaveLength(1);
    // Cover resting runtime dialogs as well as those opened by their controls.
    await page.locator('#map-help').click();
    const initial = await captureTriggeredDialogs(page, 'about:blank');
    expect((initial.initialDialogs ?? []).some(item => item.dialog.ariaLabel === 'Keyboard shortcuts')).toBe(false);
    await page.evaluate(() => (document.getElementById('map-dialog') as HTMLDialogElement).close());
    const report = await captureTriggeredDialogs(page, 'about:blank');
    expect(report.states.some(item => item.trigger.id === 'map-help')).toBe(false);
    expect(report.states.find(item => item.trigger.id === 'newsletter')?.status).toBe('captured');
    expect(load(captured)('.page-map #map-help, .page-map table, .page-map gmp-internal-dialog')).toHaveLength(0);
    const portable = load(wireCapturedDialogs(captured, report.states));
    expect(portable('.data-blocks-engine-capture-dialog[aria-label="Keyboard shortcuts"]')).toHaveLength(0);
    expect(portable('.data-blocks-engine-capture-dialog[aria-label="Newsletter"]')).toHaveLength(1);
  }
});

it('preserves five GoDaddy maps, page content and site dialogs without claiming their root as a host', async ({ newPage }) => {

  {
    const page = await newPage();
    await page.setContent(`<!doctype html><style>.gm-style {width:280px;height:160px}</style>
      <p id="content">Keep the page</p>
      ${Array.from({length:5}, (_, index) => `<div id="map-${index}"><div class="gm-style">
        <a href="https://maps.google.com/maps?ll=${index},2&z=9">View map</a>
      </div></div>`).join('')}
      <button id="newsletter" aria-haspopup="dialog" aria-controls="newsletter-dialog"
        onclick="document.getElementById('newsletter-dialog').showModal()">Newsletter</button>
      <dialog id="newsletter-dialog" aria-label="Newsletter"><p>Site content</p></dialog>`);
    const captured = load(await capturePageHtml(page));
    expect(captured('iframe')).toHaveLength(5);
    expect(captured('#content').text()).toBe('Keep the page');
    for (let index = 0; index < 5; index++) {
      expect(captured(`#map-${index} iframe`).attr('src')).toBe(`https://maps.google.com/maps?ll=${index}%2C2&z=9&output=embed`);
    }
    const report = await captureTriggeredDialogs(page, 'about:blank');
    expect(report.states.find(item => item.trigger.id === 'newsletter')?.status).toBe('captured');

    // The same predicate excludes roots, authored wrappers, and multi-map hosts.
    const hostResults = await page.evaluate(source => {
      const isHost = new Function('return (' + source + ')')() as (element: Element) => boolean;
      return [
        '<div><div style="position:relative"><div class="gm-style"></div></div></div>',
        '<body><div><div class="gm-style"></div></div></body>',
        '<main><div><div class="gm-style"></div></div></main>',
        '<section role="main"><div><div class="gm-style"></div></div></section>',
        '<div><div id="authored"><div class="gm-style"></div></div></div>',
        '<div><div class="authored"><div class="gm-style"></div></div></div>',
        '<div><div><div class="gm-style"></div><div class="gm-style"></div></div></div>',
      ].map(html => {
        const document = new DOMParser().parseFromString(html, 'text/html');
        return isHost(document.querySelector('.gm-style')!.parentElement!.parentElement!);
      });
    }, isGoogleMapHost.toString());
    expect(hostResults).toEqual([true, false, false, false, false, false, false]);
  }
});

it('ports a rendered Google map through portable export without freezing its tiles or changing the live map', async ({ newPage }) => {

  {
    const page = await newPage();
    // The provider view link belongs to this rendered map. Business copy and
    // unrelated links outside it must never be used to invent its location.
    await page.setContent(`<!doctype html><style>
      .map { position:relative; width:min(100%,640px); height:320px }
      .gm-style { position:absolute; inset:0; overflow:hidden }
    </style><main><p>Example workshop</p><div class="map"><div>
      <div><button aria-label="Keyboard shortcuts">Keyboard shortcuts</button></div>
      <div aria-label="Map"><div><div class="LGLeeN-keyboard-shortcuts-view">
        <table><tr><td>Arrow keys</td></tr></table>
      </div></div></div><div class="gm-style">
      <div role="region" aria-label="Map"><div class="tiles">Runtime tile content</div></div>
      <a href="https://maps.google.com/maps?ll=-33.8651437,151.2099002&z=12&amp;t=m&amp;hl=en-AU&amp;mapclient=apiv3">Open this area in Google Maps</a>
    </div></div><gmp-internal-dialog><dialog aria-label="Keyboard shortcuts"></dialog></gmp-internal-dialog></div></main>`);
    await stampNodeIds(page);
    const before = await page.locator('main').innerHTML();
    let observation: BoxTreeObservation | undefined;
    const captured = await capturePageHtml(page, undefined, undefined, result => { observation = result; });
    expect(observation).toHaveProperty('nodes');
    if (!observation || !('nodes' in observation)) return;
    const tree = await captureBoxTree(page, captured, { phone: { width: 390, height: 844 } }, { name: 'desktop', nodes: observation.nodes });
    expect(tree).toBeDefined();
    expect(Object.keys(tree!.viewports)).toEqual(['desktop', 'phone']);
    expect(bindBoxTreeEvidence(captured, tree)).toHaveProperty('tree');
    expect(bindBoxTreeEvidence(sanitizeFrozenHtml(captured), tree)).toHaveProperty('tree');
    const $ = load(captured);
    const ownerId = $('.gm-style').attr('data-blocks-engine-node-id')!;
    expect(tree!.nodes[ownerId].children).toEqual([]);
    expect(tree!.nodes[ownerId].viewports.desktop.border_box).toMatchObject({ width: 640, height: 320 });
    // Only the marked replacement is exempt; ordinary unstamped source nodes fail.
    expect(bindBoxTreeEvidence(captured.replace('data-blocks-engine-capture-google-map-embed=""', ''), tree)).toMatchObject({ mismatch: { kind: 'unstamped' } });
    expect($('.gm-style iframe').attr('src')).toBe('https://maps.google.com/maps?ll=-33.8651437%2C151.2099002&z=12&t=m&hl=en-AU&output=embed');
    expect($('.gm-style iframe').attr('title')).toBe('Google Maps');
    expect($('.gm-style iframe').attr('data-blocks-engine-capture-visual-iframe-width')).toBe('640');
    expect($('.gm-style iframe').attr('data-blocks-engine-capture-visual-iframe-height')).toBe('320');
    expect($('.gm-style .tiles')).toHaveLength(0);
    expect(await page.locator('main').innerHTML()).toBe(before);
    const frozen = load(sanitizeFrozenHtml(captured));
    expect(frozen('.gm-style iframe').attr('src')).toBe('https://maps.google.com/maps?ll=-33.8651437%2C151.2099002&z=12&t=m&hl=en-AU&output=embed');

    mkdirSync('.tmp-test', { recursive:true });
    const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test', 'google-map-'));
    mkdirSync(join(outputDir, 'html'));
    mkdirSync(join(outputDir, 'screenshots'));
    writeFileSync(join(outputDir, 'html', 'homepage.html'), captured);
    writeFileSync(join(outputDir, 'screenshots', 'manifest.json'), JSON.stringify({version:1, entries:{
      'https://example.test/': {slug:'homepage',html:'html/homepage.html'},
    }}));
    exportWebsiteCapture({outputDir,sourceUrl:'https://example.test/',platform:'unknown',summary:{},failures:[]});
    const portable = load(readFileSync(join(outputDir, 'website', 'index.html'), 'utf8'));
    expect(portable('iframe').attr('src')).toBe('https://maps.google.com/maps?ll=-33.8651437%2C151.2099002&z=12&t=m&hl=en-AU&output=embed');
    expect(portable('iframe').attr('width')).toBe('640');
    expect(portable('iframe').attr('height')).toBe('320');
    expect(portable('.tiles')).toHaveLength(0);
    expect(portable('.map button, .map table, .map gmp-internal-dialog, .map [aria-label="Map"]')).toHaveLength(0);
    expect(portable('main > p').text()).toBe('Example workshop');
    const copy = await newPage();
    await copy.route('https://maps.google.com/**', route => route.fulfill({contentType:'text/html',body:'<p>Map service</p>'}));
    await copy.setContent(portable.html());
    for (const width of [390,768,1440]) {
      await copy.setViewportSize({width,height:900});
      expect(await copy.locator('iframe').evaluate(frame => frame.getBoundingClientRect().width)).toBe(
        await copy.locator('.map').evaluate(owner => owner.getBoundingClientRect().width),
      );
      expect(await copy.locator('iframe').evaluate(frame => frame.getBoundingClientRect().height)).toBe(320);
    }
  }
});

it('uses each map own observed view and leaves hidden, conflicting and unlocated maps alone', async ({ newPage }) => {

  {
    const page = await newPage();
    const link = (href:string) => `<a href="${href}">Open map</a>`;
    const map = (id:string, contents:string, style='') => `<div id="${id}" class="gm-style" style="width:280px;height:160px;${style}">${contents}</div>`;
    await page.setContent(`<!doctype html>
      ${link('https://maps.google.com/maps?ll=1,2&z=9')}
      ${map('unlocated', '<p>No location</p>')}
      ${map('spoofed', link('https://maps.google.com.evil.test/maps?ll=1,2'))}
      ${map('malformed', link('https://maps.google.com/maps?ll=,&z=10'))}
      ${map('out-of-range', link('https://maps.google.com/maps?ll=91,2'))}
      ${map('conflicting', link('https://maps.google.com/maps?ll=1,2')+link('https://maps.google.com/maps?ll=3,4'))}
      ${map('hidden', link('https://maps.google.com/maps?ll=1,2'), 'display:none')}
      ${map('transparent', link('https://maps.google.com/maps?ll=1,2'), 'opacity:0')}
      ${map('first', link('https://maps.google.com/maps?ll=51.5,-0.12&z=10'))}
      ${map('second', link('https://www.google.com/maps?ll=0,0&z=8'))}
    `);
    const captured = load(await capturePageHtml(page));
    expect(captured('iframe')).toHaveLength(2);
    expect(captured('#first iframe').attr('src')).toBe('https://maps.google.com/maps?ll=51.5%2C-0.12&z=10&output=embed');
    expect(captured('#second iframe').attr('src')).toBe('https://maps.google.com/maps?ll=0%2C0&z=8&output=embed');
    for (const id of ['unlocated','spoofed','malformed','out-of-range','conflicting','hidden','transparent']) {
      expect(captured(`#${id} iframe`)).toHaveLength(0);
      expect(captured(`#${id}`).html()).toBe(await page.locator(`#${id}`).innerHTML());
    }
  }
});

it('keeps a Squarespace map desaturated and pinned at its own location', async ({ newPage }) => {
  const page = await newPage();
  // Real tile styles: only the last rule applies to the whole map.
  const tile = (rules: string) => `https://maps.googleapis.com/maps/vt?pb=!1m4!2sstyles!2z${Buffer.from(rules).toString('base64url')}!4e0`;
  const map = (id: string, rules: string) => `<div class="sqs-block-map" id="${id}"><div data-context='{"location":{"mapLat":40.7,"mapLng":-74,"markerLat":40.72,"markerLng":-74.01}}'>
    <div class="page-map"><div><div class="gm-style"><img src="${tile(rules)}"><img src="/icons/cover-pages-map-marker-pin-dark-2x.png">
    <a href="https://maps.google.com/maps?ll=40.7,-74&z=12">View map</a></div></div></div></div></div>`;
  await page.route('**/*', route => route.fulfill({ body: '' }));
  await page.setContent(`<style>.gm-style{width:640px;height:320px}</style>${map('gray', 's.t:6|p.l:-47,p.s:-100,s.e:l|p.v:on')}${map('water', 's.t:6|p.l:-47|p.s:-100')}`);
  await capture.beforeSerialize!(page, { url: page.url(), viewport: 'desktop' });
  const captured = load(await capturePageHtml(page));
  expect(captured('#gray iframe').attr('src')).toContain('q=40.72%2C-74.01');
  const gray = 'data-blocks-engine-capture-google-map-grayscale';
  expect([captured('#gray iframe').hasClass(gray), captured('#water iframe').hasClass(gray)]).toEqual([true, false]);
  expect(captured('style').text()).toContain(`.${gray}{filter:grayscale(1)}`);
});

// Every probe asks this of every element after every press. Asking each ancestor
// whether it hosts a map spent a quarter of the probe window on a long listing
// without one, and its last menus were never recorded.
it('finds what a map owns without testing every element for a map', async ({ newPage }) => {
  const page = await newPage();
  const owned = async (map: string) => {
    await page.setContent(`<!doctype html><main><p id="before">Text</p>${map}<ul>${'<li><div><span>Item</span></div></li>'.repeat(200)}</ul></main>`);
    return page.evaluate(source => {
      const runtimeOwned = new Function(`return (${source})`)() as (element: Element) => boolean;
      const matches = Element.prototype.matches;
      let hostTests = 0;
      Element.prototype.matches = function (this: Element, selector: string) {
        if (selector.includes(':has(')) hostTests++;
        return matches.call(this, selector);
      } as typeof matches;
      try {
        const ids = [...document.querySelectorAll('*')].filter(runtimeOwned).map(element => element.id);
        return { ids, hostTests };
      } finally {
        Element.prototype.matches = matches;
      }
    }, PORTABLE_WIDGET_OWNERSHIP_SOURCE);
  };
  expect(await owned('')).toEqual({ ids: [], hostTests: 0 });
  const mapped = await owned('<section id="section"><div id="host"><div><div id="map" class="gm-style"><a id="link" href="#">View</a></div></div><dialog id="help"></dialog></div><p id="beside">Text</p></section>');
  expect(mapped.ids).toEqual(['host', '', 'map', 'link', 'help']);
  expect(mapped.hostTests).toBeLessThan(10);
  // A map placed straight in a landmark owns itself, not the page around it.
  expect((await owned('<div><div id="map" class="gm-style"></div></div>')).ids).toEqual(['map']);
});
