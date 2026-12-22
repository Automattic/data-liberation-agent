import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import type { CapturedComponent } from './screenshot/component-states.js';

const source = `<!doctype html><main>
<header><div role="tablist"><button role="tab" aria-selected="true">Read</button><button role="tab" aria-selected="false">Write</button><button role="tab" aria-selected="false">Edit</button></div></header>
<div id="one">Articles</div><div id="two" hidden>Suggestions</div><div id="three" hidden>Drafts</div>
<script>
const tabs = document.querySelectorAll('[role=tab]');
tabs.forEach((tab, i) => tab.onclick = () => {
	tabs.forEach(other => other.setAttribute('aria-selected', String(other === tab)));
	document.getElementById('one').hidden = i !== 0;
	document.getElementById('two').hidden = i !== 1;
	document.getElementById('three').hidden = i !== 2;
});
</script></main>`;

it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('captures the revealed sibling and replays both existing tab panes in place', async ({ serve, newPage }) => {
	const { origin } = await serve((request, response) => {
		if (request.url !== '/') { response.writeHead(404).end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(source);
	});
	const url = origin + '/';
	mkdirSync('.tmp-test', { recursive: true });
	const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test/swapped-tabs-'));
	await captureWebsite({ url, outputDir, captureImages: false, trustedOrigins: [url], learnFluid: false });
	const report = JSON.parse(readFileSync(join(outputDir, 'interaction-states.json'), 'utf8'));
	const tabs = report.pages[0].components.find((component: CapturedComponent) => component.kind === 'tabs');
	expect(tabs.states.find((state: { id: string }) => state.id === 'tab-1').html).toContain('Suggestions');
	const page = await newPage();
	await page.setContent(readFileSync(join(outputDir, 'website/index.html'), 'utf8'));
	expect(await page.locator('main > div').evaluateAll(panes => panes.map(pane => pane.id))).toEqual(['one', 'two', 'three']);
	await page.getByRole('tab', { name: 'Edit' }).click();
	expect(await page.getByRole('tabpanel').allTextContents()).toEqual(['Drafts']);
	await page.getByRole('tab', { name: 'Write' }).click();
	expect(await page.getByRole('tabpanel').allTextContents()).toEqual(['Suggestions']);
	await page.getByRole('tab', { name: 'Read' }).click();
	expect(await page.getByRole('tabpanel').allTextContents()).toEqual(['Articles']);
}, 120_000);
