import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { beforeEach, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import type { FailureEntry, ManifestEntry } from './manifest-queue.js';
import type { Viewport } from './types.js';

// A busy machine: the page answers too late while its document is serialized.
const serialization = vi.hoisted( () => ( { stalls: ( _path: string, _width: number ): boolean => false, visits: [] as string[] } ) );
vi.mock( './page-serialization.js', async importOriginal => {
	const original = await importOriginal<typeof import('./page-serialization.js')>();
	return { ...original, capturePageHtml: async ( ...args: Parameters< typeof original.capturePageHtml > ) => {
		const page = args[ 0 ] as Page;
		const path = new URL( page.url() ).pathname;
		const { width } = page.viewportSize()!;
		// The baseline snapshot passes the server document; only the final serialization is slowed.
		if ( args[ 2 ] === undefined ) {
			serialization.visits.push( `${ path }@${ width }` );
			const { withEvaluateTimeout } = await import( './page-helpers.js' );
			if ( serialization.stalls( path, width ) ) await withEvaluateTimeout( page.evaluate( () => new Promise< void >( () => {} ) ), 50 );
		}
		return original.capturePageHtml( ...args );
	} };
} );

const DESKTOP: Viewport = { id: 'desktop', width: 1440, height: 900 };
const PHONE: Viewport = { id: 'mobile', width: 390, height: 844 };
const skip = Boolean( process.env.SKIP_BROWSER_TESTS );

beforeEach( () => { serialization.visits.length = 0; } );

it.skipIf( skip )( 'loads a profile again when a timeout cost it its document', async ( { serve } ) => {
	serialization.stalls = ( _path, width ) => width === PHONE.width && visits( '/@390' ) === 1;
	const { failures, entries } = await capture( serve, [ '/' ], [ DESKTOP, PHONE ] );
	expect( visits( '/@390' ) ).toBe( 2 );
	expect( visits( '/@1440' ) ).toBe( 1 );
	expect( failures ).toEqual( [] );
	expect( entries[ '/' ]!.mobileHtml ).toBeDefined();
}, 120_000 );

it.skipIf( skip )( 'names the timeout when the second load loses the document too', async ( { serve } ) => {
	serialization.stalls = ( _path, width ) => width === PHONE.width;
	const { failures, entries } = await capture( serve, [ '/' ], [ DESKTOP, PHONE ] );
	expect( visits( '/@390' ) ).toBe( 2 );
	expect( entries[ '/' ]!.html ).toBeDefined();
	expect( failures ).toEqual( [ expect.objectContaining( { viewport: 'mobile', stage: 'content', attempt: 2, error: 'evaluate timeout after 50ms' } ) ] );
}, 120_000 );

it.skipIf( skip )( 'captures a route that timeouts failed once more, after every other route', async ( { serve } ) => {
	serialization.stalls = path => path === '/slow' && visits( '/slow@1440' ) <= 2;
	const { result, failures, entries } = await capture( serve, [ '/', '/slow', '/later', '/last' ], [ DESKTOP ] );
	expect( serialization.visits.filter( visit => visit === '/slow@1440' ) ).toHaveLength( 3 );
	expect( serialization.visits.at( -1 ) ).toBe( '/slow@1440' );
	expect( result ).toMatchObject( { captured: 4, failed: 0 } );
	expect( failures ).toEqual( [] );
	expect( entries[ '/slow' ]!.html ).toBeDefined();
}, 120_000 );

it.skipIf( skip )( 'fails a route that times out again, once', async ( { serve } ) => {
	serialization.stalls = path => path === '/slow';
	const { result, failures } = await capture( serve, [ '/', '/slow' ], [ DESKTOP ] );
	expect( visits( '/slow@1440' ) ).toBe( 4 );
	expect( result ).toMatchObject( { captured: 1, failed: 1 } );
	expect( failures ).toEqual( [ expect.objectContaining( { stage: 'content', attempt: 2 } ) ] );
}, 120_000 );

const visits = ( visit: string ): number => serialization.visits.filter( item => item === visit ).length;

async function capture( serve: ( handler: import('node:http').RequestListener ) => Promise<{ origin: string }>, paths: string[], viewports: Viewport[] ) {
	const { captureScreenshots } = await import( './screenshotter.js' );
	const root = join( process.cwd(), '.tmp-test' );
	mkdirSync( root, { recursive: true } );
	const outputDir = mkdtempSync( join( root, 'evaluate-timeout-' ) );
	const { origin } = await serve( ( request, response ) => {
		if ( ! paths.includes( request.url! ) ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><html><head><title>T</title></head><body><h1>Page ${ request.url }</h1></body></html>` );
	} );
	try {
		const result = await captureScreenshots( { urls: paths.map( path => origin + path ), outputDir, concurrency: 2, settleMs: 0, viewports } );
		const failuresPath = join( outputDir, 'screenshots', 'failures.json' );
		const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
		return {
			result,
			failures: existsSync( failuresPath ) ? JSON.parse( readFileSync( failuresPath, 'utf8' ) ) as FailureEntry[] : [],
			entries: Object.fromEntries( Object.entries( entries ).map( ( [ url, entry ] ) => [ new URL( url ).pathname, entry ] ) ),
		};
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}
