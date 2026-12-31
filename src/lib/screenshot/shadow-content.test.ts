import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';
import { capturePageHtml } from './page-serialization.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { checkFidelity } from '../fidelity/check.js';
import { createReferenceCollector } from '../fidelity/reference.js';

// One pipeline pass, expected wall time approximately 20 seconds.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('exports static open shadow rendering without its defining runtime', async ({ serve, newPage }) => {
  const fixture = `<!doctype html><html><head><title>Shadow icon</title><style>
    body{margin:0} a{display:block;width:32px;height:32px;background:#123456}
  </style></head><body><main><h1>Static shadow content</h1>
    <a href="https://example.com/" aria-label="Visit"><icon-component data-color="#FFFFFF"></icon-component></a>
    <script>customElements.define('icon-component',class extends HTMLElement {
      connectedCallback(){this.attachShadow({mode:'open'}).innerHTML = '<style>:host{display:flex;align-items:center;justify-content:center;width:100%;height:100%;color:#FFFFFF} svg{width:100%;height:100%}</style><svg viewBox="-1 -1 18 18"><path d="M0 0H16V16H0Z" fill="#FFFFFF"/></svg>'}
    });</script></main></body></html>`;
  const { server } = await serve((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(fixture); });

  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  mkdirSync('.tmp-test', { recursive: true });
  const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test/shadow-'));

  try {
    const collector = createReferenceCollector(outputDir, url, [url]);
    const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir, concurrency: 1, deviceMode: 'reflow-only', observeSource: collector.observe });
    expect(result.failed).toBe(0);
    const receiptPath = exportWebsiteCapture({ outputDir, sourceUrl: url, platform: 'default', summary: {
      routesDiscovered: 1, routesCaptured: result.captured, routesSkipped: result.skipped,
      routesFailed: result.failed, durationMs: result.durationMs,
    }, failures: [] });
    collector.finalize(receiptPath);
    const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
    expect(html).not.toContain('customElements.define');
    expect(html).not.toContain(':host');
    const source = await newPage();
    const copy = await newPage({ javaScriptEnabled: false });
    await source.goto(url);
    await copy.setContent(html);
    const iconStyles = await copy.locator('icon-component').evaluate(node =>
      [node, ...node.querySelectorAll('*')].flatMap(element => Array.from((element as HTMLElement | SVGElement).style)));
    expect([...new Set(iconStyles)].sort()).toEqual(['align-items', 'color', 'display', 'height', 'justify-content', 'width']);
    expect(await copy.locator('a icon-component svg path').count()).toBe(1);
    expect(await copy.locator('script').count()).toBe(0);
    const rendering = () => {
      const svg = document.querySelector('a icon-component')!.querySelector('svg') ?? document.querySelector('icon-component')!.shadowRoot!.querySelector('svg')!;
      const rect = svg.getBoundingClientRect();
      return { width: rect.width, height: rect.height, fill: getComputedStyle(svg.querySelector('path')!).fill };
    };
    expect(await source.evaluate(rendering)).toEqual({ width: 32, height: 32, fill: 'rgb(255, 255, 255)' });
    expect(await copy.evaluate(rendering)).toEqual(await source.evaluate(rendering));
    const report = await checkFidelity({ directory: outputDir });
    expect(report.pass, JSON.stringify(report)).toBe(true);
    expect(report.pending).toHaveLength(0);

    // Cheap serializer checks share this browser: nested roots, slot placement,
    // fallback slots, controls, closed roots and source identity.
    await source.setContent(`<outer-static><b slot="label">Assigned</b><i>Unassigned</i></outer-static>
      <closed-static></closed-static><interactive-static></interactive-static><form-static></form-static>
      <script>
      customElements.define('inner-static', class extends HTMLElement {connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<em>Nested</em>'}});
      customElements.define('outer-static', class extends HTMLElement {connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<span>Before</span><slot name="label"></slot><inner-static></inner-static><slot name="missing">Fallback</slot>'}});
      customElements.define('closed-static', class extends HTMLElement {connectedCallback(){this.attachShadow({mode:'closed'}).innerHTML='<b>Closed</b>'}});
      customElements.define('interactive-static', class extends HTMLElement {connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<button>Action</button>'}});
      customElements.define('form-static', class extends HTMLElement {static formAssociated=true;connectedCallback(){this.attachShadow({mode:'open'}).innerHTML='<span>Value</span>'}});
      </script>`);
    const captured = await capturePageHtml(source);
    await copy.setContent(captured);
    expect(await copy.locator('outer-static').textContent()).toBe('BeforeAssignedNestedFallback');
    expect(await copy.locator('outer-static > b[slot="label"]').count()).toBe(1);
    expect(await copy.locator('interactive-static,form-static').allTextContents()).toEqual(['', '']);
    expect(await copy.locator('closed-static b').count()).toBe(0);
    expect(await source.locator('outer-static').evaluate(node => !!node.shadowRoot && node.children.length === 2)).toBe(true);
  } finally {

    rmSync(outputDir, { recursive: true, force: true });
  }
}, 120_000);

// One pipeline pass. A layout host whose shadow stylesheet lays out slotted
// links in a row, with a hidden overflow slot, keeps that layout without JS.
it.skipIf(process.env.SKIP_BROWSER_TESTS)('exports shadow-stylesheet layout around slotted interactive content', async ({ serve, newPage }) => {
  const fixture = `<!doctype html><html><head><title>Shadow row</title><style>
    body{margin:0} nav{height:70px;display:flex;align-items:center}
    row-list{display:flex;flex-direction:column} li{display:flex;list-style:none}
  </style></head><body><nav><row-list>
    <li><a href="/one">One</a></li><li><a href="/two">Two</a></li><li><a href="/three">Three</a></li>
    <li slot="more"><button type="button">More</button></li>
  </row-list></nav>
  <script>customElements.define('row-list', class extends HTMLElement {
    connectedCallback(){this.attachShadow({mode:'open'}).innerHTML = '<link rel="stylesheet" href="/row-list.css"><ul part="list"><slot></slot><slot name="more" hidden><li><button>Fallback</button></li></slot></ul><div part="overflow"><slot name="overflow"></slot></div>'}
  });</script></body></html>`;
  const sheet = '[part=list]{display:flex;flex-wrap:nowrap;align-items:center;column-gap:16px;margin:0;padding:0;height:100%} [part=overflow]{display:none}';
  const { server } = await serve((req, res) => {
    res.setHeader('content-type', req.url === '/row-list.css' ? 'text/css' : 'text/html');
    res.end(req.url === '/row-list.css' ? sheet : fixture);
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  mkdirSync('.tmp-test', { recursive: true });
  const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test/shadow-row-'));
  try {
    const result = await captureScreenshots({ urls: [url], primaryUrl: url, outputDir, concurrency: 1, deviceMode: 'reflow-only' });
    expect(result.failed).toBe(0);
    exportWebsiteCapture({ outputDir, sourceUrl: url, platform: 'default', summary: {
      routesDiscovered: 1, routesCaptured: result.captured, routesSkipped: result.skipped,
      routesFailed: result.failed, durationMs: result.durationMs,
    }, failures: [] });
    const html = readFileSync(join(outputDir, 'website/index.html'), 'utf8');
    expect(html).not.toContain('customElements.define');
    expect(html).not.toContain('Fallback');
    const source = await newPage({ viewport: { width: 1440, height: 900 } });
    const copy = await newPage({ viewport: { width: 1440, height: 900 }, javaScriptEnabled: false });
    await source.goto(url);
    await source.waitForFunction(() => document.querySelector('row-list')!.shadowRoot!.styleSheets.length === 1);
    await copy.setContent(html);
    const rendering = () => Array.from(document.querySelectorAll('row-list li'), item => {
      const rect = item.getBoundingClientRect();
      return { text: item.textContent!.trim(), x: Math.round(rect.x), y: Math.round(rect.y), visible: rect.height > 0 };
    }).filter(item => item.text !== 'Fallback');
    const expected = await source.evaluate(rendering);
    // The source renders one row inside the 70px bar, with the More item hidden.
    expect(expected.filter(item => item.visible).map(item => item.text)).toEqual(['One', 'Two', 'Three']);
    expect(new Set(expected.filter(item => item.visible).map(item => item.y)).size).toBe(1);
    expect(await copy.evaluate(rendering)).toEqual(expected);
    // Slotted light content is the serializer's own copy, links and controls intact.
    expect(await copy.locator('row-list a[href]').count()).toBe(3);
    expect(await copy.locator('row-list button').allTextContents()).toEqual(['More']);
    expect(await copy.locator('row-list [data-blocks-engine-node-id]').count()).toBeGreaterThan(0);
    // Ported shadow nodes carry their live counterparts' identities, so the
    // saved document still binds to the observed live tree (#2613).
    const diagnostics = JSON.parse(readFileSync(join(outputDir, 'diagnostics.json'), 'utf8'));
    expect(diagnostics.discoveryDiagnostics.filter((entry: { code: string }) => entry.code === 'box_tree_unproven')).toEqual([]);
    expect(await copy.locator('row-list ul[part="list"][data-blocks-engine-node-id]').count()).toBe(1);
    // The sidecar observes the ported list at every width, not only the capture one.
    const listId = (await copy.locator('row-list ul[part="list"]').getAttribute('data-blocks-engine-node-id'))!;
    const overflowId = (await copy.locator('row-list [part="overflow"]').getAttribute('data-blocks-engine-node-id'))!;
    const hostId = (await copy.locator('row-list').getAttribute('data-blocks-engine-node-id'))!;
    const tree = JSON.parse(readFileSync(join(outputDir, 'box-tree/homepage.json'), 'utf8'));
    expect(tree.nodes[hostId].children).toEqual([listId, overflowId]);
    expect(Object.keys(tree.nodes[listId].viewports).sort()).toEqual(Object.keys(tree.viewports).sort());
    const manifest = JSON.parse(readFileSync(join(outputDir, 'screenshots/manifest.json'), 'utf8'));
    const profileDiagnostics = Object.values(manifest.entries as Record<string, { profiles?: Record<string, { diagnostics?: Array<{ code: string }> }> }>)
      .flatMap(entry => Object.values(entry.profiles ?? {}).flatMap(profile => profile.diagnostics ?? []));
    expect(profileDiagnostics.filter(entry => entry.code.startsWith('box_tree'))).toEqual([]);
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
}, 120_000);
