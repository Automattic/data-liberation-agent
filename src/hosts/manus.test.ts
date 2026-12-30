import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { detectHosts } from '../platform/host.js';
import '../platform/builtins.js';
import { createReferenceCollector, readReferenceArtifact, type FidelityReference } from '../lib/fidelity/reference.js';

const target = 'https://studio.example/';
const served = readFileSync(new URL('./fixtures/manus-site.html', import.meta.url), 'utf8');
const editor = readFileSync(new URL('./fixtures/manus-space-editor.js', import.meta.url), 'utf8');

// Authored app content, including surfaces shaped like the badge: a fixed
// owner button (painted lime) and the owner's own fixed shadow-root widget.
const app = `
document.getElementById('root').innerHTML = '<main><h1>Considered objects</h1><p>Made with Manus, and with care.</p></main>';
const book = document.createElement('div');
book.id = 'book-now';
book.style.cssText = 'position:fixed;bottom:16px;left:16px;width:100px;height:40px;background:#0f0';
document.body.appendChild(book);
customElements.define('owner-chat', class extends HTMLElement {
	connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<div style="position:fixed;bottom:80px;right:16px;width:100px;height:40px;background:#00f"></div>'; }
});
document.body.appendChild(document.createElement('owner-chat'));
`;

const pixels = (png: Buffer, color: [number, number, number]): number => {
	const { data } = PNG.sync.read(png);
	let count = 0;
	for (let i = 0; i < data.length; i += 4) if (color.every((channel, offset) => data[i + offset] === channel)) count++;
	return count;
};

it('detects Manus from its dispatcher script, not from a mention of it', () => {
	expect(detectHosts(new Headers(), served)).toEqual([expect.objectContaining({
		id: 'manus', evidence: ['Manus dispatcher script served from assets.manuscdn.com/manus-space-dispatcher/'],
	})]);
	expect(detectHosts(new Headers(), '<a href="https://manus.im">Manus</a><img src="https://assets.manuscdn.com/logo.png">')).toEqual([]);
});

// The badge lives in a shadow root the exported page does not carry, so a
// reference that paints it differs from the copy at every width.
it('keeps the Made with Manus badge, and nothing authored, out of the frozen reference', async ({ newPage }) => {
	mkdirSync('.tmp-test', { recursive: true });
	const root = mkdtempSync(join(process.cwd(), '.tmp-test/manus-reference-'));
	try {
		const page = await newPage({ viewport: { width: 1440, height: 900 } });
		await page.context().route('**/*', (route) => {
			const url = route.request().url();
			if (url === target) return route.fulfill({ contentType: 'text/html', body: served });
			if (url === `${target}assets/index.js`) return route.fulfill({ contentType: 'text/javascript', body: app });
			if (url.startsWith('https://assets.manuscdn.com/')) return route.fulfill({ contentType: 'text/javascript', body: editor });
			return route.fulfill({ status: 404, body: '' });
		});
		const collector = createReferenceCollector(root, target, [target]);
		await collector.observe(page, target, 'desktop');
		const receipt = join(root, 'receipt.json');
		writeFileSync(receipt, JSON.stringify({ routes: [] }));
		const [entry] = (JSON.parse(readFileSync(collector.finalize(receipt), 'utf8')) as FidelityReference).entries;

		for (const artifact of [entry.screenshot!, entry.fullPageScreenshot!]) {
			const png = readReferenceArtifact(root, artifact);
			expect({ badge: pixels(png, [255, 0, 255]), book: pixels(png, [0, 255, 0]), chat: pixels(png, [0, 0, 255]) })
				.toEqual({ badge: 0, book: 4000, chat: 4000 });
		}
		expect(readReferenceArtifact(root, entry.document!).toString('utf8')).toContain('Made with Manus, and with care.');
		expect(new Set(entry.readiness.cleanup?.records.map((record) => record.host))).toEqual(new Set(['manus']));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
