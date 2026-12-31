import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, beforeAll, afterAll } from 'vitest';
import { it } from '../../../test/browser.js';
import { CapturedResourceStore } from './resource-capture.js';
import { capturePageHtml } from './page-serialization.js';
import { preserveSessionImages } from './session-images.js';

const PAGE_URL = 'https://session-images.test/';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="#0a0"/></svg>';

// A page that builds its images in script and shows them through
// URL.createObjectURL: fetched bytes, a canvas export, and an object URL the
// page revokes once the image has decoded.
const PAGE = `<!doctype html><html><body><section class="gallery">
<img class="shot" alt="Fetched" width="40" height="40">
<img class="shot" alt="Painted" width="40" height="40">
<img class="shot" alt="Revoked" width="40" height="40">
<img class="shot" alt="Fetched again" width="40" height="40">
</section><script>
window.ready = (async () => {
	const [ fetched, painted, revoked, again ] = document.querySelectorAll( 'img' );
	const load = ( image, url ) => new Promise( ( done ) => { image.onload = done; image.src = url; } );
	const svg = URL.createObjectURL( await ( await fetch( '/icon.svg' ) ).blob() );
	await load( fetched, svg );
	await load( again, svg );
	const canvas = document.createElement( 'canvas' );
	canvas.width = canvas.height = 40;
	const context = canvas.getContext( '2d' );
	context.fillStyle = '#ff0000';
	context.fillRect( 0, 0, 40, 40 );
	const png = await new Promise( ( done ) => canvas.toBlob( done, 'image/png' ) );
	await load( painted, URL.createObjectURL( png ) );
	context.fillStyle = '#0000ff';
	context.fillRect( 0, 0, 40, 40 );
	const jpeg = await new Promise( ( done ) => canvas.toBlob( done, 'image/jpeg' ) );
	const transient = URL.createObjectURL( jpeg );
	await load( revoked, transient );
	URL.revokeObjectURL( transient );
})();
</script></body></html>`;

describe( 'blob: image capture', () => {
	let outputDir: string;

	beforeAll( () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		outputDir = mkdtempSync( join( parent, 'session-images-' ) );
	} );

	afterAll( () => {
		rmSync( outputDir, { recursive: true, force: true } );
	} );

	it( 'stores each blob: image as a durable resource the copy references', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 800, height: 600 } } );
		await page.route( `${ PAGE_URL }icon.svg`, ( route ) => route.fulfill( { contentType: 'image/svg+xml', body: SVG } ) );
		await page.route( PAGE_URL, ( route ) => route.fulfill( { contentType: 'text/html', body: PAGE } ) );
		await page.goto( PAGE_URL );
		await page.evaluate( () => ( window as unknown as { ready: Promise< void > } ).ready );
		const store = new CapturedResourceStore( outputDir, PAGE_URL );

		await preserveSessionImages( page, store, PAGE_URL );
		const html = await capturePageHtml( page );
		await store.flush();

		expect( html ).not.toContain( 'blob:' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-session-image' );
		const sources = Object.fromEntries( [ ...html.matchAll( /<img\b[^>]*>/g ) ].map( ( [ tag ] ) => [
			/\salt="([^"]+)"/.exec( tag )![ 1 ], /\ssrc="([^"]+)"/.exec( tag )?.[ 1 ],
		] ) );
		const stored = /^https:\/\/session-images\.test\/_dla\/session-images\/[0-9a-f]{16}/;
		expect( sources.Fetched ).toMatch( new RegExp( stored.source + '\\.svg$' ) );
		expect( sources[ 'Fetched again' ] ).toBe( sources.Fetched );
		expect( sources.Painted ).toMatch( new RegExp( stored.source + '\\.png$' ) );
		// A revoked object URL is redrawn from the decoded image.
		expect( sources.Revoked ).toMatch( new RegExp( stored.source + '\\.png$' ) );

		// Each file is recorded like any captured image, so export localizes it.
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		const file = ( url: string ) => {
			const path = resolve( outputDir, manifest.resources[ url ].path );
			expect( existsSync( path ) ).toBe( true );
			return readFileSync( path );
		};
		expect( manifest.resources[ sources.Fetched! ] ).toMatchObject( { contentType: 'image/svg+xml' } );
		expect( file( sources.Fetched! ).toString( 'utf8' ) ).toBe( SVG );
		expect( manifest.resources[ sources.Painted! ] ).toMatchObject( { contentType: 'image/png' } );
		expect( file( sources.Painted! ).subarray( 0, 4 ) ).toEqual( Buffer.from( [ 0x89, 0x50, 0x4e, 0x47 ] ) );
		expect( manifest.resources[ sources.Revoked! ] ).toMatchObject( { contentType: 'image/png' } );

		// The live page is untouched: later probes still see the source's own images.
		expect( await page.evaluate( () => [ ...document.images ].every( ( image ) => image.src.startsWith( 'blob:' ) && image.naturalWidth === 40 ) ) ).toBe( true );
		await page.close();
	} );
} );
