import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fetching from './media-fetch/safe-fetch.js';
import { REFERENCE_STAGE_SCHEMA } from './diagnostics/schemas.js';
import { enforceWebsiteBudget, enqueueMedia } from './media-queue.js';
import { digest, readReferenceArtifact } from './fidelity/reference.js';
// The job runs through the package entry, as library callers of `captureWebsite` run it.
import { readMediaQueue, runMediaQueue } from '../index.js';

const PNG = Buffer.from( [ 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3 ] );
const response = ( url: string, status: number, headers: Record< string, string > = {}, body = PNG ) =>
	( { status, finalUrl: url, headers: new Headers( headers ), body } );

let outputDir: string;
beforeEach( () => {
	outputDir = mkdtempSync( join( tmpdir(), 'media-queue-' ) );
	mkdirSync( join( outputDir, 'website' ) );
	writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( { discoveryDiagnostics: [ { code: 'route_template_derived', url: 'https://source.example/a' } ] } ) );
} );
afterEach( () => { vi.restoreAllMocks(); rmSync( outputDir, { recursive: true, force: true } ); } );

describe( 'media queue job', () => {
	it.each( [
		{ name: '429 with Retry-After, then 200', url: 'https://cdn.example/a/photo.png', responses: [ [ 429, { 'retry-after': '7' } ], [ 200, { 'content-type': 'image/png' } ] ], status: 'done', waits: [ 7000 ], requests: 2 },
		{ name: 'persistent 500', url: 'https://cdn.example/a/broken.png', responses: [ [ 500, {} ] ], status: 'failed', waits: [ 1000, 2000 ], requests: 3 },
		{ name: 'extensionless URL takes its extension from the content type', url: 'https://cdn.example/img/AVvXsE=s0', responses: [ [ 200, { 'content-type': 'image/png' } ] ], status: 'done', waits: [], requests: 1 },
		{ name: 'linked PDF download', url: 'https://cdn.example/content/PDFs/Line%20UP.pdf', responses: [ [ 200, { 'content-type': 'application/pdf' } ] ], status: 'done', waits: [], requests: 1, extension: 'pdf' },
	] as const )( '$name', async ( { url, responses, status, waits, requests, ...expected } ) => {
		enqueueMedia( outputDir, [ url ] );
		const provisional = readMediaQueue( outputDir ).entries[ 0 ]!.path;
		writeFileSync( join( outputDir, 'website', 'index.html' ), `<img src="/${ provisional }">` );
		let call = 0;
		const fetch = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async requested => {
			const [ code, headers ] = responses[ Math.min( call++, responses.length - 1 ) ]!;
			return response( String( requested ), code, headers );
		} );
		const sleep = vi.fn( async ( _ms: number ) => {} );
		const report = await runMediaQueue( outputDir, { maxAttempts: 3, sleep } );

		expect( fetch ).toHaveBeenCalledTimes( requests );
		expect( fetch.mock.calls[ 0 ]![ 1 ] ).toMatchObject( { category: 'asset-original' } );
		expect( fetch.mock.calls[ 0 ]![ 1 ]!.governors ).toBeDefined();
		expect( sleep.mock.calls.map( ( [ ms ] ) => ms ) ).toEqual( waits );
		const [ entry ] = readMediaQueue( outputDir ).entries;
		expect( entry ).toMatchObject( { url, status, attempts: requests } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics[ 0 ].code ).toBe( 'route_template_derived' );
		if ( status === 'done' ) {
			expect( entry!.path.endsWith( `.${ 'extension' in expected ? expected.extension : 'png' }` ) ).toBe( true );
			expect( readFileSync( join( outputDir, entry!.path ) ) ).toEqual( PNG );
			expect( readFileSync( join( outputDir, 'website', entry!.path ) ) ).toEqual( PNG );
			expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toBe( `<img src="/${ entry!.path }">` );
			expect( report ).toMatchObject( { done: 1, failed: 0, failures: [] } );
		} else {
			expect( existsSync( join( outputDir, entry!.path ) ) ).toBe( false );
			expect( report.failures ).toEqual( [ { url, status: 500, reason: 'HTTP 500' } ] );
			expect( receipt.media ).toMatchObject( { total: 1, failed: 1, failures: report.failures } );
			expect( receipt.discoveryDiagnostics ).toContainEqual( { code: 'media_download_failed', url, reason: 'HTTP 500', unit: 'asset', severity: 'error', metrics: { status: 500 } } );
		}
	} );

	it( 'resumes after an interruption without downloading completed files again', async () => {
		const urls = [ 1, 2, 3 ].map( i => `https://cdn.example/p/${ i }.png` );
		// Renditions of one original share its file.
		enqueueMedia( outputDir, [ ...urls, 'https://cdn.example/p/1-small.png' ], url => url.endsWith( '-small.png' ) ? url.replace( '-small', '' ) : undefined );
		const controller = new AbortController();
		const first = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => {
			if ( String( url ).endsWith( '/2.png' ) ) { controller.abort(); throw new Error( 'aborted' ); }
			return response( String( url ), 200, { 'content-type': 'image/png' } );
		} );
		await runMediaQueue( outputDir, { concurrencyPerOrigin: 1, signal: controller.signal } );
		expect( first.mock.calls.map( ( [ url ] ) => String( url ) ) ).toEqual( [ urls[ 0 ], urls[ 1 ] ] );
		expect( readMediaQueue( outputDir ).entries.map( entry => entry.status ) ).toEqual( [ 'done', 'pending', 'pending', 'done' ] );
		first.mockRestore();

		const second = vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async url => response( String( url ), 200, { 'content-type': 'image/png' } ) );
		const report = await runMediaQueue( outputDir );
		expect( second.mock.calls.map( ( [ url ] ) => String( url ) ).sort() ).toEqual( [ urls[ 1 ], urls[ 2 ] ] );
		expect( report ).toMatchObject( { total: 4, done: 4, pending: 0, failed: 0, downloaded: 2 } );
	} );

	it( 'keeps website/ within the export budget, dropping the largest queued files first', async () => {
		// Export left 600 bytes of room under the post-export reserve; three queued files need 900.
		writeFileSync( join( outputDir, 'website', 'index.html' ), 'x'.repeat( 1000 ) );
		writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( {
			discoveryDiagnostics: [ { code: 'asset_exceeds_total_budget', url: 'https://source.example/export-dropped.mp4' } ],
			exportBudget: { maxTotalBytes: 1700, maxFiles: 100, reservedBytes: 100, reservedFiles: 1, totalBytes: 1000, files: 1, withinBudget: true, final: { totalBytes: 1000, files: 1, withinBudget: true } },
		} ) );
		const sizes: Record< string, number > = { 'small.png': 100, 'medium.png': 300, 'large.png': 500 };
		const urls = Object.keys( sizes ).map( name => `https://cdn.example/m/${ name }` );
		enqueueMedia( outputDir, urls );
		vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async requested =>
			response( String( requested ), 200, { 'content-type': 'image/png' }, Buffer.alloc( sizes[ String( requested ).split( '/' ).at( -1 )! ]! ) ) );
		const report = await runMediaQueue( outputDir );

		const linked = ( url: string ) => existsSync( join( outputDir, 'website', readMediaQueue( outputDir ).entries.find( entry => entry.url === url )!.path ) );
		expect( urls.map( linked ) ).toEqual( [ true, true, false ] );
		expect( report ).toMatchObject( { total: 3, done: 3, dropped: 1, failed: 0 } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.exportBudget.final ).toEqual( { totalBytes: 1400, files: 3, withinBudget: true } );
		expect( receipt.media ).toMatchObject( { total: 3, done: 3, dropped: 1 } );
		expect( receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'asset_exceeds_total_budget' ) ).toEqual( [
			{ code: 'asset_exceeds_total_budget', url: 'https://source.example/export-dropped.mp4' },
			expect.objectContaining( { code: 'asset_exceeds_total_budget', url: urls[ 2 ], unit: 'asset', severity: 'warning', metrics: { bytes: 500, limit: 1700, fileLimit: 100 } } ),
		] );

		// Deferred media resumed later follows the same rule and reports each drop once.
		await runMediaQueue( outputDir );
		const again = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( again.discoveryDiagnostics ).toEqual( receipt.discoveryDiagnostics );
		expect( urls.map( linked ) ).toEqual( [ true, true, false ] );
	} );

	it.each( [
		{ name: 'only as many as the media needs', sizes: { 'small.png': 100, 'medium.png': 300 }, keptSidecars: [ 'small.json' ], linked: [ true, true ], final: { totalBytes: 1550, files: 4, withinBudget: true } },
		{ name: 'all of them before leaving out media that still does not fit', sizes: { 'small.png': 100, 'medium.png': 400, 'large.png': 500 }, keptSidecars: [], linked: [ true, true, false ], final: { totalBytes: 1500, files: 3, withinBudget: true } },
	] )( 'drops box-tree sidecars, largest first, before queued media: $name', async ( { sizes, keptSidecars, linked: expected, final } ) => {
		// 250 bytes of room under the post-export reserve; the sidecars hold 350 more.
		writeFileSync( join( outputDir, 'website', 'index.html' ), 'x'.repeat( 1000 ) );
		mkdirSync( join( outputDir, 'website', 'box-tree' ) );
		writeFileSync( join( outputDir, 'website', 'box-tree', 'large.json' ), 'x'.repeat( 200 ) );
		writeFileSync( join( outputDir, 'website', 'box-tree', 'small.json' ), 'x'.repeat( 150 ) );
		writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( {
			exportBudget: { maxTotalBytes: 1700, maxFiles: 100, reservedBytes: 100, reservedFiles: 1, totalBytes: 1350, files: 3, withinBudget: true, droppedBoxTrees: 0, final: { totalBytes: 1350, files: 3, withinBudget: true } },
		} ) );
		const pins = [ 'index.html', 'box-tree/large.json', 'box-tree/small.json' ].map( path => ( { path: `website/${ path }`, sha256: digest( readFileSync( join( outputDir, 'website', path ) ) ) } ) );
		writeFileSync( join( outputDir, 'fidelity-reference.json' ), JSON.stringify( { capture: pins } ) );
		const urls = Object.keys( sizes ).map( name => `https://cdn.example/m/${ name }` );
		enqueueMedia( outputDir, urls );
		vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async requested =>
			response( String( requested ), 200, { 'content-type': 'image/png' }, Buffer.alloc( ( sizes as Record< string, number > )[ String( requested ).split( '/' ).at( -1 )! ]! ) ) );
		const report = await runMediaQueue( outputDir );

		const linked = ( url: string ) => existsSync( join( outputDir, 'website', readMediaQueue( outputDir ).entries.find( entry => entry.url === url )!.path ) );
		expect( urls.map( linked ) ).toEqual( expected );
		expect( [ 'large.json', 'small.json' ].filter( name => existsSync( join( outputDir, 'website', 'box-tree', name ) ) ) ).toEqual( keptSidecars );
		expect( report.dropped ).toBe( expected.filter( kept => ! kept ).length );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.exportBudget ).toMatchObject( { droppedBoxTrees: 2 - keptSidecars.length, final } );

		// The frozen reference pins exactly the files that are still there.
		expect( JSON.parse( readFileSync( join( outputDir, 'fidelity-reference.json' ), 'utf8' ) ).capture ).toEqual( pins.filter( ( { path } ) => existsSync( join( outputDir, path ) ) ) );

		// Resuming drops nothing more and counts nothing twice.
		await runMediaQueue( outputDir );
		expect( JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ).exportBudget ).toEqual( receipt.exportBudget );
	} );

	it( 'leaves out linked documents before page images, and never drops sidecars for a document', async () => {
		// 250 bytes of room under the post-export reserve; the sidecar holds 150 more.
		writeFileSync( join( outputDir, 'website', 'index.html' ), 'x'.repeat( 1000 ) );
		mkdirSync( join( outputDir, 'website', 'box-tree' ) );
		writeFileSync( join( outputDir, 'website', 'box-tree', 'page.json' ), 'x'.repeat( 150 ) );
		writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( {
			exportBudget: { maxTotalBytes: 1500, maxFiles: 100, reservedBytes: 100, reservedFiles: 1, totalBytes: 1150, files: 2, withinBudget: true, droppedBoxTrees: 0, final: { totalBytes: 1150, files: 2, withinBudget: true } },
		} ) );
		const files: Record< string, [ string, number ] > = { 'notes.pdf': [ 'application/pdf', 40 ], 'photo.png': [ 'image/png', 200 ], 'slides.pdf': [ 'application/pdf', 120 ] };
		const urls = Object.keys( files ).map( name => `https://source.example/files/${ name }` );
		enqueueMedia( outputDir, urls );
		vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async requested => {
			const [ contentType, bytes ] = files[ String( requested ).split( '/' ).at( -1 )! ]!;
			return response( String( requested ), 200, { 'content-type': contentType }, Buffer.alloc( bytes ) );
		} );
		const report = await runMediaQueue( outputDir );

		// The image goes first; the small document fits the room left; the large one does not, and the sidecar stays.
		const linked = ( url: string ) => existsSync( join( outputDir, 'website', readMediaQueue( outputDir ).entries.find( entry => entry.url === url )!.path ) );
		expect( urls.map( linked ) ).toEqual( [ true, true, false ] );
		expect( existsSync( join( outputDir, 'website', 'box-tree', 'page.json' ) ) ).toBe( true );
		expect( report ).toMatchObject( { done: 3, dropped: 1 } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.exportBudget ).toMatchObject( { droppedBoxTrees: 0, final: { totalBytes: 1390, files: 4, withinBudget: true } } );
		expect( receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'asset_exceeds_total_budget' ).map( ( row: { url: string } ) => row.url ) )
			.toEqual( [ urls[ 2 ] ] );
	} );

	it( 'carries reference pins forward over the receipt and HTML it rewrites, and only those bytes', async () => {
		const url = 'https://cdn.example/img/AVvXsE=s0';
		enqueueMedia( outputDir, [ url, 'https://cdn.example/a/broken.png' ] );
		const provisional = readMediaQueue( outputDir ).entries[ 0 ]!.path;
		writeFileSync( join( outputDir, 'website', 'index.html' ), `<img src="/${ provisional }">` );
		writeFileSync( join( outputDir, 'website', 'other.html' ), '<p>untouched</p>' );
		const pin = ( path: string ) => ( { path, sha256: digest( readFileSync( join( outputDir, path ) ) ) } );
		const receipt = pin( 'capture-receipt.json' );
		const [ index, other ] = [ pin( 'website/index.html' ), pin( 'website/other.html' ) ];
		writeFileSync( join( outputDir, 'reference-stage.json' ), JSON.stringify( { schema: REFERENCE_STAGE_SCHEMA, status: 'pending', receipt } ) );
		writeFileSync( join( outputDir, 'fidelity-reference.json' ), JSON.stringify( { receipt, capture: [ index, other ] } ) );
		vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async requested => String( requested ).endsWith( '.png' )
			? response( String( requested ), 404 ) : response( String( requested ), 200, { 'content-type': 'image/png' } ) );
		await runMediaQueue( outputDir, { maxAttempts: 1 } );

		const stage = JSON.parse( readFileSync( join( outputDir, 'reference-stage.json' ), 'utf8' ) );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'fidelity-reference.json' ), 'utf8' ) );
		for ( const artifact of [ stage.receipt, manifest.receipt, ...manifest.capture ] ) expect( () => readReferenceArtifact( outputDir, artifact ) ).not.toThrow();
		expect( manifest.capture[ 1 ] ).toEqual( other );

		// A pin that no longer held the replaced bytes stays as it was.
		writeFileSync( join( outputDir, 'capture-receipt.json' ), '{"tampered":true}' );
		const tampered = readFileSync( join( outputDir, 'reference-stage.json' ), 'utf8' );
		vi.spyOn( fetching, 'safeFetch' ).mockImplementation( async requested => response( String( requested ), 404 ) );
		await runMediaQueue( outputDir, { maxAttempts: 1 } );
		expect( readFileSync( join( outputDir, 'reference-stage.json' ), 'utf8' ) ).toBe( tampered );
		expect( () => readReferenceArtifact( outputDir, JSON.parse( tampered ).receipt ) ).toThrow( 'Reference digest mismatch: capture-receipt.json' );
	} );
} );

describe( 'enforceWebsiteBudget', () => {
	const receiptOf = () => JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
	const write = ( path: string, bytes: number ) => {
		mkdirSync( join( outputDir, path, '..' ), { recursive: true } );
		writeFileSync( join( outputDir, path ), Buffer.alloc( bytes ) );
	};
	/** A capture whose post-export writers left `website/` over the budget: two sidecars, the preview, and two linked deferred files. */
	function overBudgetCapture( maxTotalBytes: number ): string[] {
		write( 'website/index.html', 1000 );
		write( 'website/box-tree/index.json', 300 );
		write( 'website/box-tree/about.json', 200 );
		write( 'website/site-preview.png', 400 );
		writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( {
			discoveryDiagnostics: [],
			exportBudget: { maxTotalBytes, maxFiles: 100, reservedBytes: 100, reservedFiles: 1, totalBytes: 1500, files: 3, withinBudget: true, droppedBoxTrees: 1 },
		} ) );
		const urls = [ 'https://source.example/photo.png', 'https://source.example/notes.pdf' ];
		enqueueMedia( outputDir, urls );
		const queue = readMediaQueue( outputDir );
		const sizes = [ 250, 150 ];
		const types = [ 'image/png', 'application/pdf' ];
		queue.entries.forEach( ( entry, index ) => {
			Object.assign( entry, { status: 'done', bytes: sizes[ index ], contentType: types[ index ] } );
			write( entry.path, sizes[ index ]! );
			write( `website/${ entry.path }`, sizes[ index ]! );
		} );
		writeFileSync( join( outputDir, 'media-queue.json' ), JSON.stringify( queue ) );
		return urls;
	}
	const inWebsite = ( path: string ) => existsSync( join( outputDir, 'website', path ) );
	const queuedPath = ( url: string ) => readMediaQueue( outputDir ).entries.find( entry => entry.url === url )!.path;

	it( 'removes box-tree sidecars, largest first, until the final website fits', () => {
		// 2300 bytes against 1800: the two sidecars are exactly the overshoot.
		const urls = overBudgetCapture( 1800 );
		const final = enforceWebsiteBudget( outputDir );

		expect( final ).toEqual( { totalBytes: 1800, files: 4, withinBudget: true } );
		expect( [ 'box-tree/index.json', 'box-tree/about.json' ].map( inWebsite ) ).toEqual( [ false, false ] );
		expect( urls.map( url => inWebsite( queuedPath( url ) ) ) ).toEqual( [ true, true ] );
		expect( receiptOf().exportBudget ).toMatchObject( { droppedBoxTrees: 3, final } );
	} );

	it( 'releases the frozen reference pins of the files it removes, and only while they hold the pinned bytes', () => {
		const urls = overBudgetCapture( 1500 );
		const paths = [ 'index.html', 'box-tree/index.json', 'box-tree/about.json', queuedPath( urls[ 0 ]! ) ].map( path => `website/${ path }` );
		const [ page, sidecar, changed, media ] = paths.map( path => ( { path, sha256: digest( readFileSync( join( outputDir, path ) ) ) } ) );
		changed!.sha256 = digest( 'other bytes' );
		writeFileSync( join( outputDir, 'fidelity-reference.json' ), JSON.stringify( { capture: [ page, sidecar, changed, media ] } ) );
		enforceWebsiteBudget( outputDir );

		expect( JSON.parse( readFileSync( join( outputDir, 'fidelity-reference.json' ), 'utf8' ) ).capture ).toEqual( [ page, changed ] );
	} );

	it( 'then leaves out linked deferred media, documents before page media, and reports each file', () => {
		// 2300 bytes against 1500: sidecars (500), then the document (150), then the image (250).
		const urls = overBudgetCapture( 1500 );
		const final = enforceWebsiteBudget( outputDir );

		expect( final ).toEqual( { totalBytes: 1400, files: 2, withinBudget: true } );
		expect( urls.map( url => inWebsite( queuedPath( url ) ) ) ).toEqual( [ false, false ] );
		// The stored copies stay, so a later run with more room can use them.
		expect( urls.map( url => existsSync( join( outputDir, queuedPath( url ) ) ) ) ).toEqual( [ true, true ] );
		const receipt = receiptOf();
		expect( receipt.exportBudget ).toMatchObject( { droppedBoxTrees: 3, final } );
		expect( receipt.media ).toMatchObject( { total: 2, done: 2, dropped: 2 } );
		expect( receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'asset_exceeds_total_budget' ).map( ( row: { url: string } ) => row.url ).sort() )
			.toEqual( [ ...urls ].sort() );
	} );

	it( 'keeps the page image when leaving out the document is enough', () => {
		// 2300 against 1660: sidecars (500), then the document (150) covers the remaining 140.
		const urls = overBudgetCapture( 1660 );
		expect( enforceWebsiteBudget( outputDir ) ).toEqual( { totalBytes: 1650, files: 3, withinBudget: true } );
		expect( urls.map( url => inWebsite( queuedPath( url ) ) ) ).toEqual( [ true, false ] );
	} );

	it( 'counts files as well as bytes', () => {
		const urls = overBudgetCapture( 10_000 );
		const receipt = receiptOf();
		receipt.exportBudget.maxFiles = 3;
		writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( receipt ) );
		// Six files against three: both sidecars, then the document.
		expect( enforceWebsiteBudget( outputDir ) ).toMatchObject( { files: 3, withinBudget: true } );
		expect( urls.map( url => inWebsite( queuedPath( url ) ) ) ).toEqual( [ true, false ] );
	} );

	it( 'records an overshoot it cannot drop instead of hiding it', () => {
		overBudgetCapture( 900 );
		const final = enforceWebsiteBudget( outputDir );
		expect( final ).toEqual( { totalBytes: 1400, files: 2, withinBudget: false } );
		expect( receiptOf().exportBudget.final ).toEqual( final );
	} );

	it( 'changes nothing within the budget', () => {
		const urls = overBudgetCapture( 2300 );
		const before = readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' );
		expect( enforceWebsiteBudget( outputDir ) ).toEqual( { totalBytes: 2300, files: 6, withinBudget: true } );
		expect( urls.map( url => inWebsite( queuedPath( url ) ) ) ).toEqual( [ true, true ] );
		expect( JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ).exportBudget ).toEqual( { ...JSON.parse( before ).exportBudget, final: { totalBytes: 2300, files: 6, withinBudget: true } } );
	} );
} );
