import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureWebsite } from '../lib/capture.js';
import { liberateSite } from './liberate.js';
import type { StaticServer } from '../lib/static-server.js';

vi.mock( '../lib/capture.js', () => ( { captureWebsite: vi.fn() } ) );

const root = join( process.cwd(), '.tmp-test' );

let server: StaticServer | null = null;
const dirs: string[] = [];

afterEach( async () => {
	if ( server ) await server.close();
	server = null;
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

function liberatedSite( outputDir: string ): void {
	const websiteDir = join( outputDir, 'website' );
	mkdirSync( websiteDir, { recursive: true } );
	writeFileSync(
		join( websiteDir, 'index.html' ),
		'<h1>Home</h1><a href="/about/">About</a><link rel="stylesheet" href="/site.css">'
	);
	writeFileSync( join( websiteDir, 'about.html' ), '<h1>About</h1>' );
	writeFileSync( join( websiteDir, 'site.css' ), 'body{color:red}' );
}

describe( 'liberateSite', () => {
	it( 'turns a URL into a runnable local site with working routes', async () => {
		mkdirSync( root, { recursive: true } );
		const outputBase = mkdtempSync( join( root, 'liberate-' ) );
		dirs.push( outputBase );
		vi.mocked( captureWebsite ).mockImplementationOnce( async ( options ) => {
			liberatedSite( options.outputDir );
			return {
				captureReceiptPath: join( options.outputDir, 'capture-receipt.json' ),
				outputDir: options.outputDir,
				summary: {
					routesDiscovered: 2,
					routesCaptured: 2,
					routesSkipped: 0,
					routesFailed: 0,
					routesOmitted: 0,
					durationMs: 10,
					complete: true,
					entrypointCaptured: true,
				},
				complete: true,
				entrypointCaptured: true,
				missingRoutes: [],
				failures: [],
				discoveryDiagnostics: [],
				unresolvedAnchors: [],
				provenance: { provider: 'data-liberation/browser-capture', platform: 'wix' },
			};
		} );

		const result = await liberateSite( { url: 'https://example.com/', outputBase } );
		server = result.server;

		expect( vi.mocked( captureWebsite ).mock.calls[ 0 ][ 0 ] ).toMatchObject( {
			url: 'https://example.com/',
			outputDir: join( outputBase, 'example.com' ),
		} );
		expect( result.websiteDir ).toBe( join( outputBase, 'example.com', 'website' ) );
		expect( result.routesCaptured ).toBe( 2 );
		expect( result.routesSkipped ).toBe( 0 );
		expect( server ).not.toBeNull();

		const get = async ( path: string ) => {
			const response = await fetch( `${ server!.url }${ path }` );
			return { status: response.status, body: await response.text() };
		};
		expect( await get( '/' ) ).toMatchObject( { status: 200, body: expect.stringContaining( 'Home' ) } );
		expect( await get( '/about/' ) ).toMatchObject( {
			status: 200,
			body: expect.stringContaining( 'About' ),
		} );
		expect( await get( '/site.css' ) ).toMatchObject( {
			status: 200,
			body: expect.stringContaining( 'color:red' ),
		} );
	} );

	it( 'writes the site without serving when serving is disabled and passes the route budget through', async () => {
		mkdirSync( root, { recursive: true } );
		const outputBase = mkdtempSync( join( root, 'liberate-' ) );
		dirs.push( outputBase );
		vi.mocked( captureWebsite ).mockImplementationOnce( async ( options ) => {
			liberatedSite( options.outputDir );
			return {
				captureReceiptPath: join( options.outputDir, 'capture-receipt.json' ),
				outputDir: options.outputDir,
				summary: {
					routesDiscovered: 1,
					routesCaptured: 1,
					routesSkipped: 0,
					routesFailed: 0,
					routesOmitted: 7,
					durationMs: 5,
					complete: true,
					entrypointCaptured: true,
				},
				complete: true,
				entrypointCaptured: true,
				missingRoutes: [],
				failures: [],
				discoveryDiagnostics: [],
				unresolvedAnchors: [],
				provenance: { provider: 'data-liberation/browser-capture', platform: 'wix' },
			};
		} );

		const result = await liberateSite( {
			url: 'https://example.com/',
			outputBase,
			serve: false,
			routeLimit: 1,
		} );

		expect( vi.mocked( captureWebsite ).mock.calls.at( -1 )![ 0 ] ).toMatchObject( { routeLimit: 1 } );
		expect( result.routesOmitted ).toBe( 7 );
		expect( result.usable ).toBe( true );
		expect( result.server ).toBeNull();
		expect( result.websiteDir ).toBe( join( outputBase, 'example.com', 'website' ) );
	} );

	it( 'ends with website/ within the export budget after every post-export writer', async () => {
		mkdirSync( root, { recursive: true } );
		const outputBase = mkdtempSync( join( root, 'liberate-' ) );
		dirs.push( outputBase );
		vi.mocked( captureWebsite ).mockImplementationOnce( async ( options ) => {
			// Export fit its budget (1500 bytes less a 100-byte reserve), then the
			// homepage preview outgrew the reserve: 1700 bytes against 1500.
			const websiteDir = join( options.outputDir, 'website' );
			mkdirSync( join( websiteDir, 'box-tree' ), { recursive: true } );
			writeFileSync( join( websiteDir, 'index.html' ), 'x'.repeat( 1000 ) );
			writeFileSync( join( websiteDir, 'box-tree', 'index.json' ), 'x'.repeat( 300 ) );
			writeFileSync( join( websiteDir, 'site-preview.png' ), Buffer.alloc( 400 ) );
			writeFileSync( join( options.outputDir, 'capture-receipt.json' ), JSON.stringify( {
				discoveryDiagnostics: [],
				exportBudget: { maxTotalBytes: 1500, maxFiles: 100, reservedBytes: 100, reservedFiles: 1, totalBytes: 1300, files: 2, withinBudget: true, droppedBoxTrees: 0 },
			} ) );
			return {
				captureReceiptPath: join( options.outputDir, 'capture-receipt.json' ),
				outputDir: options.outputDir,
				summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, routesOmitted: 0, durationMs: 5, complete: true, entrypointCaptured: true },
				complete: true,
				entrypointCaptured: true,
				missingRoutes: [],
				failures: [],
				discoveryDiagnostics: [],
				unresolvedAnchors: [],
				provenance: { provider: 'data-liberation/browser-capture', platform: 'wix' },
			};
		} );

		const result = await liberateSite( { url: 'https://example.com/', outputBase, serve: false } );

		expect( existsSync( join( result.websiteDir, 'box-tree', 'index.json' ) ) ).toBe( false );
		expect( existsSync( join( result.websiteDir, 'site-preview.png' ) ) ).toBe( true );
		const receipt = JSON.parse( readFileSync( result.receipt, 'utf8' ) );
		expect( receipt.exportBudget ).toMatchObject( { droppedBoxTrees: 1, final: { totalBytes: 1400, files: 2, withinBudget: true } } );
	} );
} );
