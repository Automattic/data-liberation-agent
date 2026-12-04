import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { fetchEntryDocument, type EntrySource } from './capture/entry-source.js';
import { runWithTrustedOrigins } from './media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from './source-request-governor.js';

// The navigation budget scaled down 100x so a slow and a dead origin cost
// well under a second each; the policy (one retry at the slow-source budget,
// on timeout only) is unchanged.
vi.mock( './source-navigation.js', async original => {
	const actual = await original< typeof import( './source-navigation.js' ) >();
	return { ...actual, SOURCE_NAVIGATION_LIMITS: { ...actual.SOURCE_NAVIGATION_LIMITS, timeoutMs: 300 }, maxSourceNavigationBudgetMs: () => 300 * actual.SLOW_SOURCE_BUDGET_FACTOR };
} );

let handler: ( attempt: number, res: ServerResponse ) => void = () => {};
let attempts = 0;
const stalled: ServerResponse[] = [];
const server = createServer( ( _req, res ) => handler( ++attempts, res ) );
let origin: string;

beforeAll( async () => {
	await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
} );
afterAll( async () => {
	for ( const res of stalled ) res.destroy();
	server.closeAllConnections();
	await new Promise( resolve => server.close( resolve ) );
} );

const fetchEntry = ( diagnostics: EntrySource['scopeDiagnostics'] = [] ) => runWithTrustedOrigins( [ origin ], () =>
	fetchEntryDocument( `${ origin }/`, new SourceRequestGovernors(), { session: false, diagnostics } ) );

// ~0.5 s: the first body stalls past the budget, the slow-source retry delivers it.
it( 'retries a body download that outlasts the navigation budget once at the slow-source budget', async () => {
	attempts = 0;
	handler = ( attempt, res ) => {
		res.writeHead( 200, { 'content-type': 'text/html' } );
		res.write( '<html><title>large</title>' );
		if ( attempt === 1 ) stalled.push( res );
		else setTimeout( () => res.end( '</html>' ), 400 );
	};
	const diagnostics: EntrySource['scopeDiagnostics'] = [];
	const response = await fetchEntry( diagnostics );
	expect( response.body.toString() ).toBe( '<html><title>large</title></html>' );
	expect( attempts ).toBe( 2 );
	expect( diagnostics ).toEqual( [ expect.objectContaining( { code: 'source_navigation_slow', url: `${ origin }/` } ) ] );
}, 5_000 );

// ~0.9 s: two bounded requests, then the timeout.
it( 'fails a dead origin after the navigation budget and one slow-source retry', async () => {
	attempts = 0;
	handler = ( _attempt, res ) => { stalled.push( res ); };
	const started = Date.now();
	await expect( fetchEntry() ).rejects.toMatchObject( { name: 'TimeoutError' } );
	expect( attempts ).toBe( 2 );
	expect( Date.now() - started ).toBeLessThan( 3_000 );
}, 5_000 );
