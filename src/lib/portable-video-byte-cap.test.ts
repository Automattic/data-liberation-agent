import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { MAX_PORTABLE_MEDIA_BYTES } from './portable-media-limits.js';
import { MediaStubStore } from './resume-state/index.js';

const SOURCE = 'https://example.com/';
const VIDEO = 'https://example.com/_assets/video/clip.mp4';

const dirs: string[] = [];
afterEach( () => {
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

/** A verified MP4 (ISO BMFF `ftyp` box) larger than every raster byte ceiling. */
function mp4( bytes: number ): Buffer {
	const content = Buffer.alloc( bytes, 0 );
	content.writeUInt32BE( 24, 0 );
	content.write( 'ftypisom', 4, 'ascii' );
	return content;
}

/**
 * A captured page whose only media is a `<video src>` the capture downloaded
 * and verified, well under the per-file export limit but over the raster
 * per-file byte ceilings (5 MiB, and 8 MiB for responsive families).
 */
function fixture( videoBytes: number ): string {
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test', 'portable-video-byte-cap-' ) );
	dirs.push( outputDir );
	for ( const path of [ 'html', 'media', 'screenshots' ] ) mkdirSync( join( outputDir, path ), { recursive: true } );
	writeFileSync( join( outputDir, 'html/homepage.html' ), `<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1><video preload="metadata" playsinline muted src="${ VIDEO }"></video></body></html>` );
	const content = mp4( videoBytes );
	const localPath = join( outputDir, 'media/clip.mp4' );
	writeFileSync( localPath, content );
	writeFileSync( join( outputDir, 'image-assets.json' ), JSON.stringify( { version: 1, images: [ {
		kind: 'video', destination_owner: 'media-library', source_urls: [ VIDEO ],
		references: [ { kind: 'content', document_url: SOURCE, location: 'video:0:src', source_url: VIDEO } ],
		resolved_original: VIDEO,
		original: { source_url: VIDEO, content_type: 'video/mp4', sha256: createHash( 'sha256' ).update( content ).digest( 'hex' ) },
		local_path: localPath,
	} ] } ) );
	writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ SOURCE ]: { html: 'html/homepage.html' } } } ) );
	const media = MediaStubStore.load( outputDir );
	media.markSuccess( VIDEO, localPath );
	media.flush();
	return outputDir;
}

const summary = { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, routesOmitted: 0 };

it( 'exports a verified video over the raster byte ceilings instead of hotlinking the source', () => {
	const videoBytes = 9 * 1024 * 1024;
	expect( videoBytes ).toBeGreaterThan( MAX_PORTABLE_MEDIA_BYTES );
	const outputDir = fixture( videoBytes );
	exportWebsiteCapture( { outputDir, sourceUrl: SOURCE, platform: 'generic', summary, failures: [] } );

	const home = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
	expect( home ).not.toContain( VIDEO );
	const src = home.match( /<video[^>]*\ssrc="([^"]+)"/ )?.[ 1 ];
	expect( src ).toMatch( /^\/media\/clip\.mp4$/ );
	expect( readFileSync( join( outputDir, 'website', src! ) ).equals( mp4( videoBytes ) ) ).toBe( true );
	const diagnostics = readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' );
	expect( diagnostics ).not.toContain( 'exceeds portable size or dimension limits' );
	const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ) as { discoveryDiagnostics: Array< { code: string; url: string } > };
	expect( receipt.discoveryDiagnostics.filter( row => row.url === VIDEO ) ).toEqual( [] );
}, 30_000 );

it( 'still bounds that video by the per-file export limit', () => {
	const outputDir = fixture( 9 * 1024 * 1024 );
	exportWebsiteCapture( { outputDir, sourceUrl: SOURCE, platform: 'generic', summary, failures: [], limits: { maxFileBytes: 8 * 1024 * 1024 } } );
	const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ) as { discoveryDiagnostics: Array< { code: string; url: string } > };
	expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'asset_exceeds_file_limit', url: VIDEO } ) );
}, 30_000 );
