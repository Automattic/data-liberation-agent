import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithTrustedOrigins } from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { fetchTemplateDocument } from './fetch.js';

describe( 'template document attempt budgets', () => {
	afterEach( () => { vi.restoreAllMocks(); } );

	// An attempt timeout fires once the server holds that attempt's request,
	// never on the wall clock, so scheduler latency on a loaded host cannot add
	// or remove an attempt (#2456). The capture deadline keeps its real timer.
	const ATTEMPT_MS = 30_000;
	interface Attempt { ms: number; controller: AbortController }
	async function fixture( run: ( url: string, requests: () => number, attempts: Attempt[] ) => Promise< void >, alwaysTimeout = false ) {
		const attempts: Attempt[] = [];
		const timeout = AbortSignal.timeout.bind( AbortSignal );
		vi.spyOn( AbortSignal, 'timeout' ).mockImplementation( ms => {
			if ( ms !== ATTEMPT_MS ) return timeout( ms );
			const controller = new AbortController();
			attempts.push( { ms, controller } );
			return controller.signal;
		} );
		let requests = 0;
		const server = createServer( ( _req, res ) => {
			requests++;
			if ( requests === 1 || alwaysTimeout ) {
				attempts[ requests - 1 ]?.controller.abort( new DOMException( 'The operation was aborted due to timeout', 'TimeoutError' ) );
				return;
			}
			res.end( '<html><body>Recovered document</body></html>' );
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		const url = `http://127.0.0.1:${ ( server.address() as import('node:net').AddressInfo ).port }/`;
		try {
			await runWithTrustedOrigins( [ url ], () => run( url, () => requests, attempts ) );
		} finally {
			server.closeAllConnections();
			await new Promise< void >( resolve => server.close( () => resolve() ) );
		}
	}

	it( 'retries a timed-out document with a fresh attempt timeout', async () => {
		await fixture( async ( url, requests, attempts ) => {
			const response = await fetchTemplateDocument( url, { governors: new SourceRequestGovernors(), timeoutMs: ATTEMPT_MS, deadline: Date.now() + 600_000 } );
			expect( response.status ).toBe( 200 );
			expect( response.body.toString() ).toContain( 'Recovered document' );
			expect( requests() ).toBe( 2 );
			// The retry ran on its own full attempt timeout, which had not fired,
			// after the first attempt's timeout had.
			expect( attempts.map( ( { ms, controller } ) => [ ms, controller.signal.aborted ] ) ).toEqual( [ [ ATTEMPT_MS, true ], [ ATTEMPT_MS, false ] ] );
		} );
	} );

	it( 'bounds repeated timeouts to three attempts', async () => {
		await fixture( async ( url, requests, attempts ) => {
			await expect( fetchTemplateDocument( url, { governors: new SourceRequestGovernors(), timeoutMs: ATTEMPT_MS, deadline: Date.now() + 600_000 } ) ).rejects.toMatchObject( { name: 'TimeoutError' } );
			expect( requests() ).toBe( 3 );
			expect( attempts ).toHaveLength( 3 );
		}, true );
	} );

	it( 'bounds throttle waits by the capture deadline', async () => {
		let requests = 0;
		const server = createServer( ( _req, res ) => {
			requests++;
			res.writeHead( 429, { 'Retry-After': '10' } );
			res.end();
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		const url = `http://127.0.0.1:${ ( server.address() as import('node:net').AddressInfo ).port }/`;
		try {
			await runWithTrustedOrigins( [ url ], async () => {
				await expect( fetchTemplateDocument( url, { governors: new SourceRequestGovernors(), timeoutMs: 1000, deadline: Date.now() + 200 } ) ).rejects.toMatchObject( { name: 'TimeoutError' } );
				expect( requests ).toBe( 1 );
			} );
		} finally {
			server.closeAllConnections();
			await new Promise< void >( resolve => server.close( () => resolve() ) );
		}
	} );

	it( 'stops retrying at the capture deadline', async () => {
		await fixture( async ( url, requests ) => {
			await expect( fetchTemplateDocument( url, { governors: new SourceRequestGovernors(), timeoutMs: 1000, deadline: Date.now() + 100 } ) ).rejects.toMatchObject( { name: 'TimeoutError' } );
			expect( requests() ).toBe( 1 );
		}, true );
	} );
} );
