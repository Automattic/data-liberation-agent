import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';

// Measuring the consent layout resizes the page, so capture loads it again. The
// source plays each entrance once per visit and keeps that in sessionStorage,
// writing it again as the page is left.
it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'captures the baseline as a first visit after the consent reload', async () => {
	const fixture = `<!doctype html><html><head><style>
		body{margin:0}main{padding-top:1400px}p{margin:0;height:40px}
		@keyframes enter{from{opacity:0}to{opacity:1}}
		#late{animation:enter .2s backwards paused}
	</style></head><body><main><p id="late">Late paragraph</p></main>
	<div id="cookie-banner" role="dialog" aria-label="Cookie consent" style="position:fixed;bottom:0;left:0;right:0;padding:20px;background:#fff">
		<p>We use cookies to improve your experience.</p><button onclick="this.parentNode.remove()">Accept all</button></div>
	<script>
	const late = document.querySelector('#late');
	let played = sessionStorage.getItem('played') === 'yes';
	document.body.dataset.visit = played ? 'returning' : 'first';
	addEventListener('pagehide', () => { if (played) sessionStorage.setItem('played', 'yes'); });
	new IntersectionObserver(entries => { for (const entry of entries) if (entry.isIntersecting) {
		const [animation] = late.getAnimations();
		if (!animation || animation.playState !== 'paused') continue;
		if (played) animation.cancel(); else { animation.play(); played = true; sessionStorage.setItem('played', 'yes'); }
	} }).observe(late);
	</script></body></html>`;
	const server = createServer( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( fixture );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/session-memory-' ) );
	try {
		const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
		const result = await captureScreenshots( { urls: [ url ], outputDir, concurrency: 1, settleMs: 0, learnFluid: false,
			viewports: [ { id: 'desktop', width: 800, height: 600 }, { id: 'mobile', width: 390, height: 844 } ] } );
		const entry = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) ).entries[ url ];
		const html = readFileSync( join( outputDir, entry.html ), 'utf8' );
		expect( html ).toContain( 'data-visit="first"' );
		const late = html.match( /<p\b[^>]*id="late"[^>]*>/ )?.[ 0 ];
		expect( late ).toContain( 'viewport-entrance' );
		expect( late ).not.toContain( 'animation-name: none' );
	} finally {
		server.closeAllConnections();
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 60_000 );
