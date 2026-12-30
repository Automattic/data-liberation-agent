import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from '../../lib/screenshot/screenshotter.js';
import { wixAdapter } from './index.js';

it( 'scopes a free site to its own path and leaves a connected domain whole', () => {
	for ( const entry of [ '/site', '/site/', '/site/about?lang=fr' ] ) {
		expect( wixAdapter.routeScope!( `https://owner.wixsite.com${ entry }` ) ).toEqual( { origin: 'https://owner.wixsite.com', pathPrefixes: [ '/site' ] } );
	}
	for ( const url of [ 'https://owner.wixsite.com/', 'https://example.com/about', 'https://notwixsite.com/site' ] ) {
		expect( wixAdapter.routeScope!( url ) ).toBeUndefined();
	}
} );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'never requests the account root or a sibling site linked from a free site', async ( { serve } ) => {
	const requests: string[] = [];
	const { server } = await serve( ( request, response ) => {
		requests.push( request.url! );
		const links = '<a href="/">Account</a><a href="/site-two">Other site</a><a href="/site/about">About</a>';
		response.writeHead( [ '/site', '/site/about', '/site-two' ].includes( request.url! ) ? 200 : 404, { 'content-type': 'text/html' } );
		response.end( `<!doctype html><title>${ request.url }</title><main><h1>${ request.url }</h1>${ links }</main>` );
	} );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const outputDir = mkdtempSync( join( tmpdir(), 'dla-wix-scope-' ) );
	try {
		const routeScope = { ...wixAdapter.routeScope!( 'https://owner.wixsite.com/site' )!, origin };
		const result = await captureScreenshots( {
			urls: [ `${ origin }/site` ], primaryUrl: `${ origin }/site`, outputDir, routeScope,
			linkedPages: { maxPages: 10, maxDepth: 3, timeoutMs: 60_000 }, concurrency: 1, settleMs: 0,
		} );
		expect( [ result.captured, result.failed ] ).toEqual( [ 2, 0 ] );
		expect( requests.filter( path => path === '/' || path.startsWith( '/site-two' ) ) ).toEqual( [] );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );
