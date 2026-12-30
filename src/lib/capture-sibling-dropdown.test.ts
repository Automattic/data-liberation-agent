import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';

const quickActions = `<style>
.quick-actions{position:fixed;right:12px;bottom:12px}.quick-actions > div{display:none}.quick-actions.open > div{display:block}
</style><aside class="quick-actions"><button aria-label="Quick actions"><svg aria-hidden="true" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg></button>
<div class="quick-panel"><a href="tel:+100">Phone</a><a href="mailto:a@example.com">Email</a></div></aside>
<script>document.querySelector('.quick-actions button').onclick=event=>event.currentTarget.parentElement.classList.toggle('open');</script>`;

// One public capture, then portable replay at phone and desktop widths (~15s).
it.skipIf(Boolean(process.env.SKIP_BROWSER_TESTS))('adopts sibling dropdowns in each responsive document through public capture and export', async ({ serve, newPage }) => {
	mkdirSync('.tmp-test', { recursive: true });
	const root = mkdtempSync(join(process.cwd(), '.tmp-test/sibling-dropdown-'));
	const source = readFileSync(new URL('../../test/fixtures/sibling-dropdown.html', import.meta.url), 'utf8');
	let copy: string | undefined;
	const { server } = await serve((request, response) => {
		if (request.url === '/robots.txt') { response.end(''); return; }
		if (request.url?.includes('sitemap')) { response.writeHead(404).end(); return; }
		response.setHeader('Content-Type', 'text/html');
		const phone = /Mobile/.test(request.headers['user-agent'] ?? '');
		const phoneSource = source.replace('<body>', '<body class="phone">')
			.replace('Portable navigation fixture.', '<section><h2>Phone layout</h2><p>Additional phone content</p></section>')
			.replace('</body>', `${quickActions}</body>`);
		response.end(request.url === '/copy/' && copy ? copy : phone ? phoneSource : source);
	});

	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

	try {
		const result = await captureWebsite({ url, outputDir: root, captureImages: false, trustedOrigins: [url], learnFluid: false }, {
			findAdapter: () => ({ id: 'neutral-dropdown', detect: () => true, discover: async () => ({ urls: [{ url }] }) }),
		});
		expect(result.summary.routesFailed).toBe(0);
		copy = readResolvedPage(join(root, 'website'), join(root, 'website/index.html'));
		const page = await newPage({ viewport: { width: 390, height: 900 } });
		await page.goto(`${url}copy/`);
		expect(copy).toContain('data-blocks-engine-capture-mobile-document');
		let widthIsPhone = true;
		const scope = () => page.locator(widthIsPhone ? '.data-blocks-engine-capture-mobile-document' : '.data-blocks-engine-capture-desktop-document');
		for (const width of [390, 1440]) {
			widthIsPhone = width === 390;
			await page.setViewportSize({ width, height: 900 });
			const trigger = scope().locator('[data-blocks-engine-capture-dialog-trigger]');
			const drawer = scope().locator('nav.drawer');
			expect(await drawer.count()).toBe(1);
			expect(await drawer.getAttribute('data-blocks-engine-capture-existing-panel')).not.toBeNull();
			expect(await drawer.evaluate(node => node.parentElement?.classList.contains('shell') && node.previousElementSibling?.classList.contains('bar'))).toBe(true);
			expect(await scope().locator('.bar [data-blocks-engine-capture-dialog-panel]').count()).toBe(0);
			const links = drawer.locator('a');
			expect(await links.count()).toBe(3);
			expect(await links.first().isVisible()).toBe(false);
			await trigger.click();
			await expect.poll(() => links.first().isVisible()).toBe(true);
			for (const link of await links.all()) expect(await link.isVisible()).toBe(true);
			expect((await drawer.boundingBox())!.y).toBe(0);
			expect(await trigger.evaluate(node => { const rect = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)); })).toBe(true);
			await trigger.click();
			expect(await links.first().isVisible()).toBe(false);
			await trigger.click();
			await page.keyboard.press('Escape');
			await expect.poll(() => links.first().isVisible()).toBe(false);
			expect(await page.locator('nav.drawer').count()).toBe(2);
			const quick = page.getByRole('button', { name: 'Quick actions' });
			const actions = page.locator('.quick-panel');
			expect(await quick.isVisible()).toBe(widthIsPhone);
			expect(await actions.isVisible()).toBe(false);
			if (widthIsPhone) {
				await quick.click();
				expect(await actions.isVisible()).toBe(true);
				await quick.click();
				expect(await actions.isVisible()).toBe(false);
			}
		}
	} finally {

		rmSync(root, { recursive: true, force: true });
	}
}, 90_000);
