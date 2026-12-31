import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'cheerio';
import { expect, test, vi } from 'vitest';
import { wixAdapter } from '../adapters/wix/index.js';
import { exportWebsiteCapture } from './capture-export.js';
import { acquireEmbeddedDocumentAssets } from './embedded-document-assets.js';
import { SourceRequestGovernors, sourceRequestContext } from './source-request-governor.js';

test( 'exports a large authored iframe whose body keeps arriving after the request timeout', async () => {
	const outputDir = mkdtempSync( join( tmpdir(), 'embedded-transfer-' ) );
	const origin = 'https://example-bakery.test/';
	const slow = 'https://widget.filesusr.com/html/slow';
	const fast = 'https://widget.filesusr.com/html/fast';
	const body = Buffer.from( '<!doctype html><canvas></canvas><script>const mesh = "' + '0'.repeat( 6 * 1024 * 1024 ) + '";</script>' );
	const fastBody = Buffer.from( '<!doctype html><p>Ready</p>' );
	vi.useFakeTimers();
	const fetch = vi.spyOn( globalThis, 'fetch' ).mockImplementation( async input => {
		const headers = { 'Content-Type': 'text/html' };
		if ( String( input ) === fast ) return new Response( new ReadableStream<Uint8Array>( {
			start( controller ) { controller.enqueue( fastBody ); controller.close(); },
		} ), { headers } );
		let offset = 0;
		let timer: ReturnType<typeof setInterval>;
		return new Response( new ReadableStream<Uint8Array>( {
			start( controller ) {
				timer = setInterval( () => {
					const chunk = body.subarray( offset, offset + 1024 * 1024 );
					controller.enqueue( chunk );
					offset += chunk.length;
					if ( offset === body.length ) {
						clearInterval( timer );
						controller.close();
					}
				}, 5_000 );
			},
			cancel() { clearInterval( timer ); },
		} ), { headers } );
	} );
	try {
		mkdirSync( join( outputDir, 'screenshots' ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ origin ]: { html: 'page.html' } } } ) );
		writeFileSync( join( outputDir, 'page.html' ), `<main><h1>Widget gallery</h1><iframe title="Slow" src="${ slow }"></iframe><iframe title="Fast" src="${ fast }"></iframe></main>` );
		const deadline = Date.now() + 100_000;
		const pending = sourceRequestContext.run( new SourceRequestGovernors( { captureDeadline: deadline } ), () =>
			acquireEmbeddedDocumentAssets( outputDir, wixAdapter.liberation!.isEmbeddedDocument!, undefined, deadline ) );
		await vi.advanceTimersByTimeAsync( 60_000 );
		const assets = await pending;
		exportWebsiteCapture( { outputDir, sourceUrl: origin, platform: 'wix', embeddedDocumentAssets: assets, failures: [], summary: {} } );
		const $ = load( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
		for ( const [ title, bytes ] of [ [ 'Fast', fastBody ], [ 'Slow', body ] ] as const ) {
			const src = `/embedded-documents/${ createHash( 'sha256' ).update( bytes ).digest( 'hex' ) }.html`;
			expect( $( `iframe[title="${ title }"]` ).attr( 'src' ) ).toBe( src );
			expect( readFileSync( join( outputDir, `website${ src }` ) ).equals( bytes ) ).toBe( true );
		}
		expect( fetch.mock.calls.map( ( [ url ] ) => url ) ).toEqual( [ slow, fast ] );
	} finally {
		fetch.mockRestore();
		vi.useRealTimers();
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
