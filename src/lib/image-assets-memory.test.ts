import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { expect, it, vi } from 'vitest';
import { captureAssets } from './image-assets.js';

it( 'verifies a batch of cached images with one decoder page in a 4 GB sandbox', async () => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( '.tmp-test/asset-decode-memory-' );
	const origin = 'https://example.com';
	const evaluate = vi.fn( async () => ( { width: 1, height: 1, alpha: false } ) );
	const newPage = vi.fn( async () => ( { route: vi.fn(), evaluate } ) );
	const close = vi.fn( async () => {} );
	const launch = vi.spyOn( chromium, 'launch' ).mockResolvedValue( { newPage, close, once: vi.fn(), contexts: () => [] } as unknown as Browser );
	const memory = vi.spyOn( process, 'constrainedMemory' ).mockReturnValue( 3996811264 );
	try {
		const sources = Array.from( { length: 8 }, ( _, index ) => `/image-${ index }.png` );
		mkdirSync( join( root, 'resources' ) );
		for ( const source of sources ) {
			// Signature for the Node verifier; actual image decoding is mocked.
			writeFileSync( join( root, 'resources', source ), Buffer.from( '89504e470d0a1a0a', 'hex' ) );
		}
		const resources = Object.fromEntries( sources.map( source => [ origin + source, { path: `resources${ source }` } ] ) );
		writeFileSync( join( root, 'resources/manifest.json' ), JSON.stringify( { resources } ) );
		const records = await captureAssets( root, [ {
			url: origin, html: sources.map( source => `<img src="${ source }">` ).join( '' ),
		} ], Date.now() - 1 );
		expect( records.map( record => record.original?.source_url ) ).toEqual( sources.map( source => origin + source ) );
		expect( evaluate ).toHaveBeenCalledTimes( sources.length );
		expect( newPage ).toHaveBeenCalledTimes( 1 );
		expect( close ).toHaveBeenCalledTimes( 1 );
	} finally {
		memory.mockRestore();
		launch.mockRestore();
		rmSync( root, { recursive: true, force: true } );
	}
} );
