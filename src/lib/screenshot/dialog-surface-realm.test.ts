import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureTriggeredDialogs } from './interaction-capture.js';

const skipBrowser = Boolean(process.env.SKIP_BROWSER_TESTS) || !existsSync(chromium.executablePath());

// A modal dialog named by aria-controls, an id-less menu panel a header
// button inserts, and a fixed drawer that slides in from off screen: one
// trigger per surface path the decisions choose between.
const fixture = `<!doctype html><style>body{margin:0}
#drawer{position:fixed;top:0;left:0;width:300px;height:400px;transform:translateX(-400px);background:#eee}
#drawer.open{transform:none}</style>
<header><button id="menu-toggle" aria-label="Open menu">Menu</button><span id="tail"></span></header>
<main><button id="open-modal" aria-controls="modal">Sign in</button>
<div id="modal" role="dialog" aria-modal="true" aria-label="Sign in" hidden><button>Close</button><a href="#a">Account</a></div>
<div><button id="open-drawer">Filters</button></div></main>
<div id="drawer"><a href="#x">Filter</a><button>Apply</button></div>
<script>
document.getElementById('menu-toggle').onclick = () => {
  const existing = document.querySelector('#panel-host > div');
  if (existing) { existing.parentElement.remove(); return; }
  const host = document.createElement('div'); host.id = 'panel-host';
  host.innerHTML = '<div><a href="#one">One</a><a href="#two">Two</a></div>';
  document.querySelector('header').insertBefore(host, document.getElementById('tail'));
};
document.getElementById('open-modal').onclick = () => { const modal = document.getElementById('modal'); modal.hidden = !modal.hidden; };
document.getElementById('open-drawer').onclick = () => document.getElementById('drawer').classList.toggle('open');
addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  document.getElementById('modal').hidden = true;
  document.getElementById('drawer').classList.remove('open');
  document.getElementById('panel-host')?.remove();
});
</script>`;

// Capture evaluates through the probe realm, which passes a handle only as the
// receiver or a top-level argument. Every dialog-surface collector receives
// its probe as the receiver, so the realm and plain Playwright agree.
it.skipIf(skipBrowser)('finds revealed dialog surfaces identically through the capture probe realm', async ({ newContext }) => {
  const viewport = { width: 1024, height: 768 };
  const plain = await (await newContext({ viewport })).newPage();
  const realmContext = await newContext({ viewport });
  await installProbeIntrinsics(realmContext);
  const realm = await realmContext.newPage();
  const results = [];
  for (const page of [plain, realm]) {
    await page.setContent(fixture);
    const report = await captureTriggeredDialogs(page, 'https://fixture.test/');
    results.push(report.states.map(state => ({ status: state.status, trigger: state.trigger.selector, dialog: state.dialog && {
      selector: state.dialog.selector, role: state.dialog.role, presentation: state.dialog.presentation, html: state.dialog.html,
    } })));
  }
  // The menu, the modal and the slid-in drawer each surface through a different path.
  expect(results[0]!.map(state => state.dialog?.selector)).toEqual(expect.arrayContaining(['#panel-host', '#modal', '#drawer']));
  expect(results[1]).toEqual(results[0]);
}, 60_000);
