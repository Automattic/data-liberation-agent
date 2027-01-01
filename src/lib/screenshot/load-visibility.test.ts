import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';

it( 'preserves fresh narrow-load concealment without hiding ordinary responsive content', async () => {
	const outputDir = mkdtempSync( join( tmpdir(), 'load-visibility-' ) );
	const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bakery stock</title>
		<style>@media(max-width:880px){.unlisted,.small-extra{display:none}}</style>
		<main><h1>Bakery stock</h1><section id="bread">Fresh rolls</section><section id="cake">Chocolate sponge</section>
		<aside id="extra" class="small-extra">Extra information</aside></main>
		<script>if (matchMedia('(max-width:880px)').matches) document.querySelector('#cake').classList.add('unlisted');</script>`;
	const server = createServer( ( _req, res ) => { res.setHeader( 'Content-Type', 'text/html' ); res.end( html ); } );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const sourceUrl = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		const captured = await captureScreenshots( { urls: [ sourceUrl ], outputDir, concurrency: 1, settleMs: 0, deviceMode: 'auto' } );
		expect( captured.failed ).toBe( 0 );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const portable = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const browser = await chromium.launch();
		try {
			const copy = await browser.newPage( { javaScriptEnabled: false } );
			await copy.setContent( portable );
			for ( const width of [ 390, 768, 880, 881, 1440 ] ) {
				await copy.setViewportSize( { width, height: 900 } );
				expect( await copy.locator( '#bread' ).isVisible(), `bread at ${ width }` ).toBe( true );
				expect( await copy.locator( '#extra' ).isVisible(), `extra at ${ width }` ).toBe( width > 880 );
				expect( await copy.locator( '#cake' ).isVisible(), `cake at ${ width }` ).toBe( width > 880 );
			}
		} finally {
			await browser.close();
		}
	} finally {
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 60_000 );
