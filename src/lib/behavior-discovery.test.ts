import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { discoverCapturedBehavior } from './behavior-discovery.js';

it( 'gives up on a page that blocks its own main thread', async () => {
	// The page waits synchronously for a request that is never answered, so no evaluate on it returns.
	const server = createServer( ( request, response ) => {
		if ( request.url === '/' ) response.setHeader( 'content-type', 'text/html' ).end( `<p>Stuck</p><script>addEventListener( 'DOMContentLoaded', () => setTimeout( () => { const r = new XMLHttpRequest(); r.open( 'GET', '/never', false ); r.send(); } ) );</script>` );
	} );
	await new Promise< void >( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
	const directory = mkdtempSync( join( tmpdir(), 'behavior-discovery-' ) );
	const url = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }/`;
	try {
		writeFileSync( join( directory, 'source-interactivity.json' ), JSON.stringify( { pages: [ { url, status: 'unreproduced' } ] } ) );
		await discoverCapturedBehavior( directory, 5_000 );
		const report = JSON.parse( readFileSync( join( directory, 'source-behavior.json' ), 'utf8' ) );
		expect( report.failures ).toEqual( [ { url, error: 'behavior observation timed out after 5000ms' } ] );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
		server.closeAllConnections();
		server.close();
	}
}, 60_000 );
