import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { createReferenceCollector, readFrozenObservation, readReferenceArtifact, type FidelityReference } from './reference.js';

// One reference observation (~10 seconds). A scripted player redraws its
// progress thumb and elapsed-time label on every frame while its video plays.
// The reference screenshot holds every video at its first frame, so admission
// must settle that held pose rather than wait out the clip.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'settles a document whose player UI tracks a playing video', async ( { newPage, serve } ) => {
	const movie = readFileSync( 'test/fixtures/resource-assets/movie.webm' );
	const html = `<!doctype html><title>Player</title>
		<style>.track{position:relative;width:300px;height:8px;background:#ddd}.thumb{position:absolute;top:0;width:8px;height:8px;background:#333}</style>
		<main><h1>Player</h1><video src="/movie.webm" autoplay muted loop playsinline width="160" height="90"></video>
		<div class="track"><div class="thumb" style="left:0%"></div></div><p class="elapsed">0.0s</p></main>
		<script>
			const video = document.querySelector( 'video' ), thumb = document.querySelector( '.thumb' ), elapsed = document.querySelector( '.elapsed' );
			( function draw() {
				if ( ! video.paused && video.duration ) {
					thumb.style.left = ( 100 * video.currentTime / video.duration ) + '%';
					elapsed.textContent = video.currentTime.toFixed( 3 ) + 's';
				}
				requestAnimationFrame( draw );
			} )();
		</script>`;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/movie.webm' ) { response.setHeader( 'content-type', 'video/webm' ); response.end( movie ); return; }
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' );
		response.end( html );
	} );
	const url = `${ origin }/`;
	const directory = mkdtempSync( join( tmpdir(), 'reference-media-playback-' ) );
	try {
		const page = await newPage();
		await page.setViewportSize( { width: 1440, height: 900 } );
		await page.goto( url );
		const collector = createReferenceCollector( directory, url, [ url ] );
		await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 30_000 );
		const receipt = join( directory, 'receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
		const { entries } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( entries ).toHaveLength( 1 );
		const entry = entries[ 0 ]!;
		expect( entry.readiness.reasons ).toEqual( [] );
		expect( () => readFrozenObservation( directory, entry ) ).not.toThrow();
		// The frozen document is the held pose, not a mid-playback moment.
		expect( readReferenceArtifact( directory, entry.document! ).toString() ).toContain( '<video src="/movie.webm" autoplay="" muted="" loop="" playsinline="" width="160" height="90"></video>' );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 60_000 );
