import { createServer } from 'node:http';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { captureScreenshots } from './screenshotter.js';

// Six small browser passes, normally ~90 seconds total.
it( 'bounds requests after a persistent cross-route refusal, but preserves healthy and recovered coverage', async () => {
	for ( const mode of [ 'healthy', 'blocked', 'denied', 'burst', 'window', 'route' ] as const ) {
		let requests = 0;
		let firstRefusal = 0;
		let resets = 0;
		let refusedAt = 0;
		const server = createServer( ( request, response ) => {
			if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
			requests++;
			if (mode === 'denied' && requests > 2) {
				firstRefusal ||= requests;
				response.writeHead(requests === 3 ? 429 : 403, { 'retry-after': '0' });
				response.end();
				return;
			}
			// `route`: one route is refused for the window while the others are served;
			// governor pauses are short, so only the route's own backoff outlasts it.
			if ( mode !== 'healthy' && ( mode === 'route' ? request.url === '/route-0' : requests > 2 ) && ( mode === 'blocked' || (mode === 'burst' ? resets < 3 : !refusedAt || Date.now() - refusedAt < 4500) ) ) {
				firstRefusal ||= requests;
				refusedAt ||= Date.now();
				resets++;
				request.socket.resetAndDestroy();
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><html><head><title>Fixture</title></head><body><main><h1>Local route</h1><p>A neutral capture fixture with stable content.</p></main></body></html>' );
		} );
		await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
		const outputDir = join( process.cwd(), '.tmp-test', `source-refusal-${ mode }` );
		await mkdir( outputDir, { recursive: true } );
		const started = Date.now();
		try {
			const result = await captureScreenshots( {
				governors: new SourceRequestGovernors({ refusalProbeAtMs: [100, 500, 2000, 5500], ...(mode === 'route' ? { maxRetryAfterMs: 250 } : {}) }),
				urls: Array.from( { length: 8 }, ( _, i ) => `${ origin }/route-${ i }` ),
				outputDir, concurrency: 2, viewports: [ { id: 'desktop', width: 900, height: 600 } ],
				learnFluid: false, referenceWidths: [],
			} );
			process.stderr.write( JSON.stringify( { mode, requests, afterFirstRefusal: firstRefusal ? requests - firstRefusal + 1 : 0, captured: result.captured, wallMs: Date.now() - started } ) + '\n' );
			if ( mode === 'blocked' || mode === 'denied' ) {
				expect( result.routeDiagnostics ).toContainEqual( expect.objectContaining( {
					code: 'source_blocked_client', requestsBeforeFirstRefusal: expect.any( Number ), firstRefusalAt: expect.any( String ),
					reason: expect.stringContaining( 'retry later or from another network' ),
				} ) );
				expect( requests - firstRefusal + 1 ).toBeLessThanOrEqual( 10 );
				expect(result.routeDiagnostics).toContainEqual(expect.objectContaining({ code: 'route_capture_pending', reason: expect.stringContaining('--resume') }));
				expect(result.failed).toBeLessThan(8 - result.captured);
			} else {
				expect( result.captured ).toBe( 8 );
				expect( result.routeDiagnostics ?? [] ).not.toContainEqual( expect.objectContaining( { code: 'source_blocked_client' } ) );
			}
		} finally {
			server.closeAllConnections();
			await new Promise<void>( resolve => server.close( () => resolve() ) );
			await rm( outputDir, { recursive: true, force: true } );
		}
	}
}, 180_000 );

it( 'waits out an open throttle episode before retrying a challenged document', async () => {
	// A source behind a bot challenge: every document answers 429 with
	// cf-mitigated: challenge (no Retry-After) for 10 s, then serves again.
	let challengeEndsAt = 0;
	let challenged = 0;
	const server = createServer( ( request, response ) => {
		if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
		challengeEndsAt ||= Date.now() + 10_000;
		if ( Date.now() < challengeEndsAt ) {
			challenged++;
			response.writeHead( 429, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } );
			response.end( '<!doctype html><html><body>Just a moment...</body></html>' );
			return;
		}
		response.writeHead( 200, { 'content-type': 'text/html' } );
		response.end( '<!doctype html><html><head><title>Fixture</title></head><body><main><h1>Local route</h1><p>A neutral capture fixture with stable content.</p></main></body></html>' );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const outputDir = join( process.cwd(), '.tmp-test', 'source-refusal-challenge' );
	await mkdir( outputDir, { recursive: true } );
	try {
		const result = await captureScreenshots( {
			governors: new SourceRequestGovernors( { recoveryWindowMs: 12_000 } ),
			urls: [ `${ origin }/`, `${ origin }/route-1` ],
			outputDir, concurrency: 2, viewports: [ { id: 'desktop', width: 900, height: 600 } ],
			learnFluid: false, referenceWidths: [],
		} );
		expect( result.routeDiagnostics ?? [] ).not.toContainEqual( expect.objectContaining( { code: 'source_blocked_client' } ) );
		expect( result.captured ).toBe( 2 );
		// The entry's first probe and one load per route; no retry inside the challenge.
		expect( challenged ).toBe( 3 );
	} finally {
		server.closeAllConnections();
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		await rm( outputDir, { recursive: true, force: true } );
	}
}, 60_000 );
