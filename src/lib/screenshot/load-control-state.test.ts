import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite, serveCapture } from '../../index.js';

const css = `button[aria-pressed=true]{background-color:navy;color:white}
@media(max-width:860px){.result.excluded{display:none}}`;
const page = `<!doctype html><title>Local listings</title><meta name="viewport" content="width=device-width">
<link rel="stylesheet" href="/listing.css"><main><h1>Listings</h1><div role="group" aria-label="Filter">
<button aria-pressed="true">Everything</button><button aria-pressed="false">Nearby</button></div>
<p role="status">Two matches</p><ul><li class="result">Oak Street</li><li class="result">Elm Street</li></ul>
<aside><button aria-pressed="true">Featured</button><button aria-pressed="false">Recent</button></aside></main>
<script>if (matchMedia('(max-width:860px)').matches) {
 const [all, nearby] = document.querySelectorAll('button');
 all.setAttribute('aria-pressed', 'false'); nearby.setAttribute('aria-pressed', 'true');
 document.querySelector('li:last-child').classList.add('excluded');
 document.querySelector('[role=status]').textContent = 'One match';
}</script>`;

it( 'exports the fresh narrow filter state without changing the wide or invariant state', async ( { serve, newPage } ) => {
	const { origin } = await serve( ( request, response ) => {
		const stylesheet = request.url === '/listing.css';
		response.setHeader( 'Content-Type', stylesheet ? 'text/css' : 'text/html' );
		response.setHeader( 'Cache-Control', 'no-store' );
		response.end( stylesheet ? css : page );
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/load-control-state-' ) );
	let preview: Awaited<ReturnType<typeof serveCapture>> | undefined;
	try {
		await captureWebsite( { url: `${ origin }/`, outputDir: root, trustedOrigins: [ origin ], captureImages: false, learnFluid: false, templateClusters: false, routeLimit: 1 } );
		preview = await serveCapture( root );
		const browser = await newPage( { javaScriptEnabled: false } );
		for ( const width of [ 390, 768, 860, 861, 1440 ] ) {
			await browser.setViewportSize( { width, height: 900 } );
			await browser.goto( preview.url );
			const narrow = width <= 860;
			await expect( browser.locator( '[role=group] button[aria-pressed=true]:visible' ).textContent() ).resolves.toBe( narrow ? 'Nearby' : 'Everything' );
			await expect( browser.locator( 'aside button[aria-pressed=true]:visible' ).textContent() ).resolves.toBe( 'Featured' );
			await expect( browser.locator( '[role=status]:visible' ).textContent() ).resolves.toBe( narrow ? 'One match' : 'Two matches' );
			await expect( browser.locator( '.result:visible' ).count() ).resolves.toBe( narrow ? 1 : 2 );
		}
	} finally {
		await preview?.close();
		rmSync( root, { recursive: true, force: true } );
	}
}, 90_000 );
