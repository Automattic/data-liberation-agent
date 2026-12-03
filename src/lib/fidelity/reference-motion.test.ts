import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { readPaintState, recordSourceMotion } from '../screenshot/motion-hold.js';
import { createReferenceCollector, readFrozenObservation, readReferenceArtifact, type FidelityReference } from './reference.js';

vi.mock( import( '../screenshot/motion-hold.js' ), async importOriginal => {
	const original = await importOriginal();
	return {
		...original,
		// Exercise the real alignment loop without waiting out its production bound.
		alignSourceMotion: ( page, captured, earlier ) => original.alignSourceMotion( page, captured, earlier, 200 ),
	} satisfies typeof original;
} );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'recaptures a reference whose autoplay stalled on the wrong slide', async ( { newPage, serve } ) => {
	let referenceLoads = 0;
	const slides = ( active: number ) => `<!doctype html><title>Testimonials</title>
		<style>blockquote{height:200px;margin:0}blockquote:first-of-type{background:#145028}blockquote:last-of-type{background:#91212c}</style><main>
		<h1>Testimonials</h1>
		<blockquote${ active === 0 ? '' : ' hidden' }>First client</blockquote>
		<blockquote${ active === 1 ? '' : ' hidden' }>Second client</blockquote>
		<blockquote${ active === 2 ? '' : ' hidden' }>Third client</blockquote>
	</main>`;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' );
		response.setHeader( 'cache-control', 'no-store' );
		// The first reference navigation never advances from slide three; a
		// fresh load can show the captured slide. No timer race chooses either.
		response.end( slides( ++referenceLoads === 1 ? 2 : 0 ) );
	} );
	const url = `${ origin }/`;
	const directory = mkdtempSync( join( tmpdir(), 'reference-motion-' ) );
	try {
		const page = await newPage();
		await page.setViewportSize( { width: 1440, height: 900 } );
		await page.setContent( slides( 0 ) );
		recordSourceMotion( page, { ...await readPaintState( page ), rotating: [ 'text:First client', 'text:Third client' ] } );
		const collector = createReferenceCollector( directory, url, [ url ] );
		await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 20_000 );
		const receipt = join( directory, 'receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
		const { entries } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( entries ).toHaveLength( 1 );
		const entry = entries[ 0 ]!;
		expect( () => readFrozenObservation( directory, entry ) ).not.toThrow();
		expect( readReferenceArtifact( directory, entry.document! ).toString() ).toContain( '<blockquote>First client</blockquote>' );
		const image = PNG.sync.read( readReferenceArtifact( directory, entry.screenshot! ) );
		const pixel = ( image.width * 150 + 100 ) * 4;
		expect( [ ...image.data.subarray( pixel, pixel + 3 ) ] ).toEqual( [ 20, 80, 40 ] );
		expect( referenceLoads ).toBe( 2 );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 30_000 );
