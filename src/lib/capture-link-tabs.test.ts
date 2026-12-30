import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import type { CapturedComponent } from './screenshot/component-states.js';

const names = ['alpha', 'beta', 'gamma'];
/** What the page does with a click on a tab that is a link to another site. */
const sets = [
	{ id: 'handled', script: 'event.preventDefault(); show();', status: 'captured' },
	// The link opens its destination, with or without the page also marking the tab.
	{ id: 'link', script: '', status: 'unsupported' },
	{ id: 'both', script: 'show();', status: 'unsupported' },
	// Every section stays on screen, so none is a tab's panel.
	{ id: 'sections', script: 'event.preventDefault(); show();', status: 'unsupported' },
];

// Panels are named by aria-controls only, and a class decides which one shows.
const source = `<!doctype html><html><head><style>.pane{display:none}.pane.on,#sections .pane{display:block}</style></head><body><main><h1>Profiles</h1>
${sets.map(({ id }) => `<section id="${id}"><div role="tablist">${names.map((name, index) => `<a role="tab" aria-selected="${index === 0}" aria-controls="${id}-${name}" href="https://example.com/${name}" target="_blank">${name}</a> `).join('')}</div>
${names.map((name, index) => `<div class="pane${index ? '' : ' on'}" id="${id}-${name}"><p>${id} ${name}</p></div>`).join('\n')}</section>`).join('\n')}</main><script>
const scripts = {${sets.map(({ id, script }) => `${id}(event, show) { ${script} }`).join(',')}};
for (const set of document.querySelectorAll('section')) for (const tab of set.querySelectorAll('[role=tab]')) tab.onclick = event => scripts[set.id](event, () => {
	for (const other of set.querySelectorAll('[role=tab]')) {
		other.setAttribute('aria-selected', String(other === tab));
		document.getElementById(other.getAttribute('aria-controls')).classList.toggle('on', other === tab);
	}
});
</script></body></html>`;

// One pipeline pass for every tab set (~15 seconds).
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('captures link tabs the page operates and leaves links that navigate alone', async ({ serve, newPage }) => {
	const { origin } = await serve((request, response) => {
		if (request.url !== '/') { response.writeHead(404).end(); return; }
		response.setHeader('Content-Type', 'text/html');
		response.end(source);
	});
	const url = origin + '/';
	mkdirSync('.tmp-test', { recursive: true });
	const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test/link-tabs-'));
	try {
		await captureWebsite({ url, outputDir, captureImages: false, trustedOrigins: [url], learnFluid: false });
		const components = JSON.parse(readFileSync(join(outputDir, 'interaction-states.json'), 'utf8')).pages[0].components as CapturedComponent[];
		const tabs = components.filter(component => component.kind === 'tabs');
		expect(tabs.map(component => component.status)).toEqual(sets.map(set => set.status));
		expect(tabs[0]!.states.map(state => state.html.replace(/<[^>]+>/g, '').trim())).toEqual(names.map(name => `handled ${name}`));

		const page = await newPage();
		await page.setContent(readFileSync(join(outputDir, 'website/index.html'), 'utf8'));
		const panels = page.locator('#handled').getByRole('tabpanel');
		expect(await panels.allTextContents()).toEqual(['handled alpha']);
		for (const name of ['gamma', 'beta', 'alpha']) {
			await page.locator('#handled').getByRole('tab', { name }).click();
			expect(await panels.allTextContents()).toEqual([`handled ${name}`]);
		}
		expect(page.context().pages()).toHaveLength(1);
	} finally {
		rmSync(outputDir, { recursive: true, force: true });
	}
}, 120_000);
