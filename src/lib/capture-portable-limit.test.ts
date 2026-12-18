import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { captureWebsite } from './capture.js';
import { srcsetReferences } from './srcset.js';
import { captureAssets } from './image-assets.js';
import { exportWebsiteCapture } from './capture-export.js';

// A real PNG of `width` with the 2048x100 family's aspect ratio: the raster
// stand-in the portable dimension ceiling is measured against. A `-scaled`
// original shares its renditions' aspect, so a bounded rendition stands in.
const bandPng = (width: number) => { const png = new PNG({ width, height: Math.round(width * 100 / 2048) }); png.data.fill(255); return PNG.sync.write(png); };
const pngWidth = (file: string) => PNG.sync.read(readFileSync(file)).width;

const TALL_JPG = () => readFileSync(fileURLToPath(new URL('../../test/fixtures/resource-assets/tall-1920x2880.jpg', import.meta.url)));

async function captureFixture(body: string, check: (outputDir: string, url: string) => void, head = '') {
	const server = createServer((request, response) => {
		if (request.url === '/tall.jpg') {
			response.setHeader('content-type', 'image/jpeg');
			// A real 1920x2880 JPEG: above the portable dimension ceiling, well
			// under the byte cap, with no srcset or smaller rendition.
			response.end(TALL_JPG());
			return;
		}
		if (request.url === '/dell-scaled.jpeg') {
			response.setHeader('content-type', 'image/jpeg');
			// A real 2560x1 JPEG, with no body image or rendition in the page.
			response.end(Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABCgADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//9k=', 'base64'));
			return;
		}
		const width = request.url?.includes('2048x') ? 2048 : request.url?.includes('-scaled') ? 2560 : request.url?.includes('300x') ? 300 : 2048;
		response.setHeader('content-type', request.url === '/' ? 'text/html' : 'image/png');
		response.end(request.url === '/' ? `<!doctype html><html><head><title>Photos</title>${head}</head><body>${body}</body></html>` : bandPng(width));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
	mkdirSync('.tmp-test', { recursive: true });
	const outputDir = mkdtempSync(join(process.cwd(), '.tmp-test', 'portable-limit-'));
	try {
		const result = await captureWebsite({ url, outputDir, acquisition: 'http', trustedOrigins: [url] }, {
			findAdapter: () => ({
				id: 'fixture',
				discover: async () => ({ urls: [], siteMeta: { title: 'Photos' } }),
				acquisition: { id: 'fixture-http', variants: [{ id: 'authored' }], prepare: html => ({ html }) },
			}),
		});
		expect(result.summary.routesCaptured).toBe(1);
		expect(result.failures).toEqual([]);
		// HTTP acquisition is read-only review; exercise the portable asset/export
		// stages explicitly against its captured files, as browser capture does.
		const html = `<!doctype html><html><head><title>Photos</title>${head}</head><body>${body}</body></html>`;
		await captureAssets(outputDir, [{ html, url }]);
		mkdirSync(join(outputDir, 'html'), { recursive: true });
		mkdirSync(join(outputDir, 'screenshots'), { recursive: true });
		writeFileSync(join(outputDir, 'html/home.html'), html);
		writeFileSync(join(outputDir, 'screenshots/manifest.json'), JSON.stringify({ version: 1, entries: { [url]: { html: 'html/home.html' } } }));
		exportWebsiteCapture({ outputDir, sourceUrl: url, platform: 'generic', summary: { routesFailed: 0 }, failures: [] });
		check(outputDir, url);
	} finally {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(outputDir, { recursive: true, force: true });
	}
}

it('captures and exports the widest portable srcset representative', async () => {
	await captureFixture('<img src="/photo-300x100.png" srcset="/photo-300x100.png 300w, /photo-2048x100.png 2048w, /photo-scaled.png 2560w"><img src="/portrait-1152x2048.png" srcset="/portrait-1152x2048.png 1152w, /portrait-scaled.png 1440w">', (dir, url) => {
		const manifest = JSON.parse(readFileSync(join(dir, 'resources/manifest.json'), 'utf8'));
		expect(manifest.resources[url + 'photo-scaled.png']).toEqual(manifest.resources[url + 'photo-2048x100.png']);
		expect(manifest.resources[url + 'portrait-scaled.png']).toEqual(manifest.resources[url + 'portrait-1152x2048.png']);
		const $ = cheerio.load(readFileSync(join(dir, 'website/index.html'), 'utf8'));
		for (const reference of [$('img').attr('src')!, ...srcsetReferences($('img').attr('srcset') ?? '')]) {
			expect(reference).toMatch(/^\/media\//);
			const file = join(dir, 'website', reference.replace(/[?#].*$/, ''));
			expect(existsSync(file)).toBe(true);
			expect(pngWidth(file)).toBe(2048);
		}
	});
}, 30_000);

it('exports a body JPEG above the dimension ceiling within the byte cap as real media', async () => {
	await captureFixture('<img src="/tall.jpg" width="1920" height="2880" loading="lazy" alt="Tall photograph">', (dir) => {
		const $ = cheerio.load(readFileSync(join(dir, 'website/index.html'), 'utf8'));
		const reference = $('img').attr('src')!;
		expect(reference).toMatch(/^\/media\/tall\.jpg$/);
		expect(readFileSync(join(dir, 'website', reference)).equals(TALL_JPG())).toBe(true);
		const diagnostics = readFileSync(join(dir, 'diagnostics.json'), 'utf8');
		expect(diagnostics).not.toContain('exceeds portable size or dimension limits');
		expect(diagnostics).not.toContain('image_resource_unresolved');
	});
}, 30_000);

it('exports a head-only scaled JPEG original without a rendition', async () => {
	await captureFixture('<p>Photos</p>', (dir, url) => {
		const manifest = JSON.parse(readFileSync(join(dir, 'resources/manifest.json'), 'utf8'));
		expect(manifest.resources[url + 'dell-scaled.jpeg'].path).toMatch(/dell-scaled\.jpg$/);
		const $ = cheerio.load(readFileSync(join(dir, 'website/index.html'), 'utf8'));
		const reference = $('meta[property="og:image"]').attr('content')!;
		expect(reference).toMatch(/^\/media\//);
		expect($('meta[name="twitter:image"]').attr('content')).toBe(reference);
		expect(existsSync(join(dir, 'website', reference))).toBe(true);
		expect(readFileSync(join(dir, 'diagnostics.json'), 'utf8')).not.toContain('image_resource_unresolved');
	}, '<meta property="og:image" content="/dell-scaled.jpeg"><meta name="twitter:image" content="/dell-scaled.jpeg">');
}, 30_000);

it.each([
	['-scaled', '-2048x100'],
	['-scaled-1', '-2048x100'],
	['-scaled-1', '-scaled-1-2048x100'],
])('exports over-limit %s social originals using retained %s, but never a stub', async (suffix, rendition) => {
	await captureFixture(`<meta property="og:image" content="/photo${suffix}.png"><meta name="twitter:image" content="/photo${suffix}.png"><meta property="og:image:url" content="/alone${suffix}.png"><meta name="twitter:image:src" content="/standalone-300x100.png"><img src="/photo${rendition}.png">`, (dir, url) => {
		const $ = cheerio.load(readFileSync(join(dir, 'website/index.html'), 'utf8'));
		for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
			const reference = $(selector).attr('content')!;
			expect(reference).toBe($('img').attr('src'));
			expect(reference).toMatch(/^\/media\//);
			expect(pngWidth(join(dir, 'website', reference))).toBe(2048);
		}
		// A head-only raster original with no rendition ships as itself.
		const alone = $('meta[property="og:image:url"]').attr('content')!;
		expect(alone).toMatch(new RegExp(`^/media/alone${suffix}\\.png$`));
		expect(existsSync(join(dir, 'website', alone))).toBe(true);
		const standalone = $('meta[name="twitter:image:src"]').attr('content')!;
		expect(standalone).toMatch(/^\/media\//);
		expect(existsSync(join(dir, 'website', standalone))).toBe(true);
	});
}, 30_000);
