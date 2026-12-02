import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';

// One browser capture, about 55 seconds: the source pauses the capture for 15s.
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'waits for a form data read the capture\'s own origin limiter is still holding', async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/throttle' ) {
			// The throttle engages the capture's limiter for the read that follows.
			response.writeHead( 429, { 'Retry-After': '15', 'Content-Type': 'text/plain' } ).end( 'slow down' );
			return;
		}
		if ( request.url === '/no-throttle' ) { response.writeHead( 204 ).end(); return; }
		if ( request.url === '/options' ) {
			response.setHeader( 'Content-Type', 'application/json' );
			response.end( '["Standard","Group"]' );
			return;
		}
		if ( request.url === '/background' ) {
			// Spends the render-readiness bound, as a busy source page does.
			response.writeHead( 200, { 'Content-Type': 'text/plain' } );
			response.flushHeaders();
			return;
		}
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><html><head><title>Booking</title></head><body><main><h1>Booking</h1><form><label>Name <input name="name"></label></form></main><script>void fetch("/background").then(response => response.text());</script></body></html>' );
	} );
	const url = `${ origin }/`;
	const outputDir = mkdtempSync( join( tmpdir(), 'limiter-readiness-' ) );
	try {
		await captureWebsite( { url, outputDir, trustedOrigins: [ url ], deviceMode: 'reflow-only', captureImages: false, learnFluid: true, deferReference: true, templateClusters: false }, {
			findAdapter: () => ( {
				id: 'neutral-limiter-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ),
				liberation: {
					// The page asks for its choices only after the source throttled it,
					// so the read is issued but queued in the capture's limiter.
					prepare: async ( page, ctx ) => {
						const requested = page.waitForRequest( `${ origin }/options` );
						// Only the capture's baseline (not the device-mode comparison) is throttled.
						const gate = 'serverHtml' in ctx ? '/throttle' : '/no-throttle';
						await page.evaluate( gate => {
							void fetch( gate ).then( () => new Promise( resolve => setTimeout( resolve, 300 ) ) ).then( () => fetch( '/options' ) ).then( response => response.json() ).then( ( options: string[] ) => {
								const select = document.createElement( 'select' );
								select.name = 'package';
								for ( const option of options ) select.add( new Option( option ) );
								document.querySelector( 'form' )!.append( select );
							} );
						}, gate );
						await requested;
					},
				},
			} ),
		} );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toMatch( /<select\b[^>]*name="package"[^>]*>\s*<option\b[^>]*>Standard<\/option>\s*<option\b[^>]*>Group<\/option>/ );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
		// The limiter's hold did not spend the readiness bound.
		expect( manifest.entries[url].profiles.desktop.readiness['form-hydration'] ).toMatchObject( { count: 1, deadline: 0 } );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
