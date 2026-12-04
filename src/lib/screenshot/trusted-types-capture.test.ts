import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureScreenshots } from './screenshotter.js';

// Issue #2430: a source enforcing Trusted Types made capture-side
// `DOMParser.parseFromString(string)` throw "requires 'TrustedHTML'
// assignment". Source contexts bypass the page's CSP, so capture-side
// evaluation is never blocked. One real-Chromium capture, roughly 10s.
const page = `<!doctype html><html><head><title>Trusted Types</title></head><body>
  <h1>Trusted Types source</h1><p>Rendered as authored.</p>
</body></html>`;

describe( 'capture of a source enforcing Trusted Types', () => {
	let server: Server;
	let origin: string;
	let outputDir: string;

	beforeAll( async () => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		outputDir = mkdtempSync( join( parent, 'issue-2430-' ) );
		server = createServer( ( _request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			response.setHeader( 'Content-Security-Policy', "require-trusted-types-for 'script'" );
			response.end( page );
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	} );
	afterAll( async () => {
		await new Promise( resolve => server.close( resolve ) );
		rmSync( outputDir, { recursive: true, force: true } );
	} );

	it( 'serializes the page without a TrustedHTML failure', async () => {
		const url = `${ origin }/`;
		const result = await captureScreenshots( { urls: [ url ], outputDir, concurrency: 1, settleMs: 0 } );
		const failures = result.failed ? readFileSync( join( outputDir, 'screenshots', 'failures.json' ), 'utf8' ) : '';
		expect( failures ).not.toMatch( /TrustedHTML/ );
		expect( result.failed ).toBe( 0 );
		const manifest = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
		const html = readFileSync( join( outputDir, manifest.entries[ url ].html ), 'utf8' );
		expect( html ).toContain( 'Trusted Types source' );
	}, 60_000 );
} );
