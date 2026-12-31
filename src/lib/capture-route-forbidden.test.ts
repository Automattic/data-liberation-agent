import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';

type Answer = ( response: ServerResponse, path: string ) => boolean;

const refuse = ( response: ServerResponse, status: number, headers: Record< string, string > = {} ): true => {
	response.writeHead( status, { 'content-type': 'text/html', ...headers } );
	response.end( '<!doctype html><h1>Refused</h1>' );
	return true;
};
const refusing = ( ...paths: string[] ): Answer => ( response, path ) => paths.includes( path ) && refuse( response, 403 );

/** `absent`: refused routes recorded as a source limit. `failed`: refused routes kept as failures. */
interface RefusalCase { name: string; answer: () => Answer; absent?: Record< string, string >; failed?: string[]; rejects?: RegExp }

const cases: RefusalCase[] = [
	{
		name: 'records linked routes only the source forbids as absent',
		answer: () => ( response, path ) => path === '/private' ? refuse( response, 401 ) : path === '/cgi-bin' && refuse( response, 403 ),
		absent: { '/private': 'HTTP 401', '/cgi-bin': 'HTTP 403' },
	},
	{ name: 'keeps a forbidden entry a failure', answer: () => refusing( '/' ), rejects: /was not captured: .*HTTP 403/ },
	{ name: 'keeps failures when every linked route is forbidden', answer: () => refusing( '/about', '/private', '/cgi-bin' ), failed: [ '/about', '/private', '/cgi-bin' ] },
	{
		name: 'keeps a challenged route a failure',
		answer: () => ( response, path ) => path === '/private' && refuse( response, 403, { 'cf-mitigated': 'challenge' } ),
		failed: [ '/private' ],
	},
	{
		name: 'keeps a refusal after throttling a failure',
		answer: () => {
			let throttled = false;
			return ( response, path ) => {
				if ( path !== '/private' ) return false;
				if ( throttled ) return refuse( response, 403 );
				throttled = true;
				return refuse( response, 429, { 'retry-after': '0' } );
			};
		},
		failed: [ '/private' ],
	},
	{
		name: 'keeps failures when the source stops serving this client',
		answer: () => {
			let banned = false;
			return ( response, path ) => {
				if ( path === '/private' ) {
					// Late enough that the entry and its sibling were already served.
					setTimeout( () => { banned = true; refuse( response, 403 ); }, 2_000 );
					return true;
				}
				return banned && refuse( response, 403 );
			};
		},
		failed: [ '/private' ],
	},
];

const PATHS = [ '/', '/about', '/private', '/cgi-bin' ];

// Six small public captures (about two minutes in total).
for ( const { name, answer, absent = {}, failed = [], rejects } of cases ) it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( name, async ( { serve } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'route-forbidden-' ) );
	const refused = answer();
	const { origin } = await serve( ( request, response ) => {
		const path = request.url ?? '';
		if ( ! PATHS.includes( path ) ) { response.statusCode = 404; response.end(); return; }
		if ( refused( response, path ) ) return;
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><html><head><title>Page ${ path }</title></head><body><main><h1>Content ${ path }</h1>${ PATHS.map( link => `<a href="${ link }">Go to ${ link }</a>` ).join( ' ' ) }</main></body></html>` );
	} );
	try {
		const capture = captureWebsite( { url: `${ origin }/`, outputDir: root, trustedOrigins: [ origin ], captureImages: false, learnFluid: false, templateClusters: false, deviceMode: 'reflow-only' }, {
			findAdapter: () => ( { id: 'forbidden-fixture', detect: () => true, discover: async () => ( { urls: PATHS.map( path => ( { url: origin + path } ) ) } ) } ),
		} );
		if ( rejects ) { await expect( capture ).rejects.toThrow( rejects ); return; }
		const result = await capture;
		const { discoveryDiagnostics } = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ) as { discoveryDiagnostics: Array< { code: string; url: string; reason: string } > };
		const rows = ( code: string ) => discoveryDiagnostics.filter( row => row.code === code );
		expect( Object.fromEntries( rows( 'route_not_found' ).map( row => [ new URL( row.url ).pathname, row.reason ] ) ) ).toEqual( absent );
		// A client the governor stopped leaves later routes pending, which are missing too.
		expect( result.missingRoutes.map( row => new URL( row.url ).pathname ) ).toEqual( expect.arrayContaining( failed ) );
		expect( result.complete ).toBe( failed.length === 0 );
		if ( ! failed.length ) {
			expect( result.missingRoutes ).toEqual( [] );
			expect( result.summary ).toMatchObject( { routesCaptured: 2, routesSkipped: 2, routesFailed: 0 } );
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 120_000 );
