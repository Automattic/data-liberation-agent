import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'recaptures a saved document missing a form select seen in its frozen reference', async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><html><head><title>Registration</title></head><body><main><h1>Registration</h1><form><label>Name <input name="name"></label><label>Pass <select name="pass"><option>Group</option></select></label></form></main></body></html>' );
	} );
	const url = `${ origin }/`;
	const outputDir = mkdtempSync( join( tmpdir(), 'form-hydration-' ) );
	const options = { url, outputDir, trustedOrigins: [ url ], deviceMode: 'reflow-only' as const, captureImages: false, templateClusters: false, referenceSample: 1 };
	const dependencies = { findAdapter: () => ( { id: 'form-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ) };
	try {
		await captureWebsite( options, dependencies );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
		const rawDocument = join( outputDir, manifest.entries[url].html );
		const referencePath = join( outputDir, 'fidelity-reference.json' );
		const document = JSON.parse( readFileSync( referencePath, 'utf8' ) ).entries.find( ( entry: { viewport: number } ) => entry.viewport === 1440 ).document;
		expect( readFileSync( join( outputDir, document.path ), 'utf8' ) ).toContain( '<select' );
		// Model a previous browser snapshot taken before the select mounted.
		writeFileSync( rawDocument, readFileSync( rawDocument, 'utf8' ).replace( /<select\b[^>]*>[\s\S]*?<\/select>/, '' ) );
		await captureWebsite( { ...options, resume: true }, dependencies );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toMatch( /<select\b[^>]*name="pass"[^>]*>\s*<option\b[^>]*>Group<\/option>/ );
		expect( JSON.parse( readFileSync( referencePath, 'utf8' ) ).entries.find( ( entry: { viewport: number } ) => entry.viewport === 1440 ).document ).toEqual( document );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 60_000 );
