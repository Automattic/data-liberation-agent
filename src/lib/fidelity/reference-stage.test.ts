import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import type { findAdapter as FindAdapter } from '../../adapters/index.js';
import { checkFidelity } from './check.js';
import { runReferenceStage } from './reference-stage.js';
import { enqueueMedia, recordMediaLedger } from '../media-queue.js';
import { createReferenceCollector, digest, type FidelityReference, type ReferenceHandoff } from './reference.js';

// Three reference cells, no capture pipeline (~5s).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'replaces a retried route observation before running the deferred reference stage', async ({ serve, newPage }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-retry-' ) );
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><main><h1>Recovered route</h1></main>' );
	} );
	const url = `${ origin }/`;
	try {
		const collector = createReferenceCollector( directory, url, [ url ], { defer: true, trustedOrigins: [ origin ] } );
		const page = await newPage();
		const profile = { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 390, 768, 1440 ] };
		const browserProfile = { isMobile: false, hasTouch: false };
		await collector.observe( page, url, 'desktop', [ 'superseded capture failure' ], browserProfile, profile );
		await collector.observe( page, url, 'desktop', [], browserProfile, profile );
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { source: { url }, routes: [] } ) );
		collector.finalize( receipt );

		await runReferenceStage( directory );
		const reference = JSON.parse( readFileSync( join( directory, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		expect( reference.entries.map( entry => [ entry.sourceUrl, entry.profile, entry.viewport, entry.state ] ).sort() ).toEqual(
			[ 390, 768, 1440 ].map( width => [ url, 'desktop', width, 'baseline' ] ).sort(),
		);
		expect( reference.entries.every( entry => entry.readiness.ready ) ).toBe( true );
		const handoff = JSON.parse( readFileSync( join( directory, 'reference-stage.json' ), 'utf8' ) ) as ReferenceHandoff;
		expect( handoff.jobs ).toHaveLength( 1 );
		expect( handoff.jobs[ 0 ].errors ).toEqual( [] );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 60_000 );

// One deferred stage run twice from the same handoff: three views, one of them loaded twice (~15s).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'logs the steps, waits and retries of each reference view without touching the frozen files', async ({ serve, newPage }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/reference-timing-' ) );
	const directory = join( root, 'first' );
	mkdirSync( directory );
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/site.css' ) { response.writeHead( 200, { 'content-type': 'text/css', 'cache-control': 'no-store' } ).end( 'h1{font-size:48px}' ); return; }
		response.writeHead( 200, { 'content-type': 'text/html' } ).end( '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/site.css"><h1>Timed route</h1><div style="height:1800px">Scrollable body</div>' );
	} );
	const url = `${ origin }/`;
	const runStage = async ( target: string ) => {
		let stylesheetFailed = false;
		const adapter = { id: 'timing-fixture', liberation: { initScript: async ( page: Page ) => {
			const width = page.viewportSize()!.width;
			// The narrow view fails for good once its document is read; the middle one loses its stylesheet once.
			if ( width === 390 ) page.content = async () => { throw new Error( 'document unavailable' ); };
			if ( width === 768 && ! stylesheetFailed ) { stylesheetFailed = true; await page.route( '**/site.css', route => route.fulfill( { status: 503, body: '' } ) ); }
		} } } as unknown as NonNullable< ReturnType< typeof FindAdapter > >;
		const stderr = vi.spyOn( process.stderr, 'write' );
		const started = Date.now();
		try {
			await runReferenceStage( target, { findAdapter: () => adapter } );
			const lines = stderr.mock.calls.map( ( [ text ] ) => String( text ) ).filter( text => text.startsWith( '[timing] reference-views ' ) );
			return { wallMs: Date.now() - started, lines: lines.map( line => JSON.parse( line.slice( '[timing] reference-views '.length ) ) ) };
		} finally { stderr.mockRestore(); }
	};
	const frozen = ( target: string ) => {
		const reference = JSON.parse( readFileSync( join( target, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		const { createdAt: _createdAt, ...manifest } = reference;
		return { manifest, files: Object.fromEntries( readdirSync( join( target, 'reference', reference.captureId ) ).sort().map( name => [ name, digest( readFileSync( join( target, 'reference', reference.captureId, name ) ) ) ] ) ) };
	};
	try {
		const collector = createReferenceCollector( directory, url, [ url ], { defer: true, adapterId: 'timing-fixture', trustedOrigins: [ origin ] } );
		await collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 390, 768, 1440 ] } );
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { source: { url }, routes: [] } ) );
		collector.finalize( receipt );
		const repeat = join( root, 'second' );
		cpSync( directory, repeat, { recursive: true } );

		const { lines, wallMs } = await runStage( directory );
		expect( lines ).toHaveLength( 1 );
		expect( lines[ 0 ] ).toMatchObject( { url, profile: 'desktop' } );
		const [ failed, retried, ready ] = lines[ 0 ].views;
		for ( const view of lines[ 0 ].views ) {
			expect( Object.values<number>( view.steps ).reduce( ( total, ms ) => total + ms, 0 ) ).toBe( view.ms );
			// Nothing of the view happens outside a named step.
			expect( view.steps.other ).toBeLessThan( 50 );
			expect( view.ms ).toBeLessThanOrEqual( wallMs );
			expect( view.waits.stable ).toEqual( { count: expect.any( Number ), ms: expect.any( Number ), deadline: 0 } );
		}
		const cleanParts = [ 'scroll-classes', 'source-cleanup', 'overlays', 'sweep', 'sweep-images', 'render-quiet', 'app-widgets', 'late-images', 'embedded-loading', 'scroll-restore', 'entrances' ].sort();
		for ( const view of lines[ 0 ].views ) {
			expect( Object.keys( view.parts ) ).toEqual( [ 'clean' ] );
			const { other = 0, ...parts } = view.parts.clean as Record<string, number>;
			expect( Object.keys( parts ).sort() ).toEqual( cleanParts );
			expect( other ).toBeLessThan( 50 );
			expect( Object.values( parts ).reduce( ( total, ms ) => total + ms, other ) ).toBe( view.steps.clean );
			expect( view.waits[ 'render-quiet' ] ).toMatchObject( { deadline: 0 } );
		}
		// The page's own stylesheet is the last request that kept the first wait open.
		expect( ready.waits[ 'network-quiet' ].held ).toEqual( [ expect.objectContaining( { method: 'GET', type: 'stylesheet', url: `${ origin }/site.css`, count: 1, deadline: 0 } ) ] );
		const complete = [ 'context', 'navigate', 'stylesheets', 'stable', 'clean', 'late-content', 'late-load', 'prepare', 'images', 'videos', 'fonts', 'measure', 'settle', 'motion', 'document', 'screenshot', 'entrances', 'full-page-screenshot', 'close', 'other' ].sort();
		expect( ready ).toMatchObject( { width: 1440, ready: true, retries: [], waits: { stylesheets: { count: 1, deadline: 0 }, 'reference-admission': { count: 1, deadline: 0 } } } );
		expect( Object.keys( ready.steps ).sort() ).toEqual( complete );
		expect( retried ).toMatchObject( { width: 768, ready: true, retries: [ 'source stylesheets pending or failed' ], waits: { 'reference-admission': { count: 2, deadline: 0 } } } );
		expect( failed ).toMatchObject( { width: 390, ready: false, retries: [] } );
		expect( Object.keys( failed.steps ).sort() ).toEqual( complete.filter( step => ! [ 'screenshot', 'entrances', 'full-page-screenshot' ].includes( step ) ) );

		// Another run spends other milliseconds; none of them reach a frozen file.
		const second = await runStage( repeat );
		expect( second.lines[ 0 ].views ).not.toEqual( lines[ 0 ].views );
		expect( frozen( repeat ) ).toEqual( frozen( directory ) );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 120_000 );

// The media stage records its ledger in the receipt after the deferred reference pinned it (~5s).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'resumes the deferred reference stage after the media stage records its ledger', async ({ serve, newPage }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-media-' ) );
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><main><h1>Route</h1></main>' );
	} );
	const url = `${ origin }/`;
	try {
		const collector = createReferenceCollector( directory, url, [ url ], { defer: true, trustedOrigins: [ origin ] } );
		await collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { source: { url }, routes: [] } ) );
		collector.finalize( receipt );

		enqueueMedia( directory, [ 'https://cdn.example/one.jpg' ] );
		recordMediaLedger( directory );
		expect( JSON.parse( readFileSync( receipt, 'utf8' ) ).media ).toMatchObject( { total: 1, pending: 1 } );

		await expect( runReferenceStage( directory ) ).resolves.toMatchObject( { status: 'complete' } );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 60_000 );

// Two captures, one deferred reference stage and two compares (~60s).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'a default capture defers reference cells to a resumable stage that compare accepts', async ({ serve }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/reference-stage-' ) );
	const page = ( title: string ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ title }</title></head><body><header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header><main><h1>${ title }</h1><p>Static fixture content.</p></main></body></html>`;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/robots.txt' ) { response.end( '' ); return; }
		if ( request.url !== '/' && request.url !== '/about' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( page( request.url === '/' ? 'Home' : 'About' ) );
	} );
	const url = `${ origin }/`;
	const adapter: NonNullable< ReturnType< typeof FindAdapter > > = { id: 'reference-stage-fixture', discover: async () => ( { urls: [ { url }, { url: `${ url }about` } ] } ) };
	const findAdapter = () => adapter;
	const cellKeys = ( reference: FidelityReference ) => ( reference.scope.cells ?? [] ).map( cell => `${ cell.sourceUrl } ${ cell.profile } ${ cell.viewport } ${ cell.state }` ).sort();
	try {
		const immediateDir = join( root, 'immediate' );
		const deferredDir = join( root, 'deferred' );
		const options = { url, captureImages: false, trustedOrigins: [ url ], learnFluid: false };
		// An explicit reference sample freezes the reference inline.
		await captureWebsite( { ...options, outputDir: immediateDir, referenceSample: 1 }, { findAdapter } );
		const started = Date.now();
		const deferred = await captureWebsite( { ...options, outputDir: deferredDir }, { findAdapter } );
		process.stderr.write( `[timing] deferred capture ${ Date.now() - started }ms\n` );

		expect( deferred.reference ).toEqual( { status: 'pending' } );
		expect( existsSync( join( deferredDir, 'website/index.html' ) ) ).toBe( true );
		expect( existsSync( join( deferredDir, 'website/about/index.html' ) ) || existsSync( join( deferredDir, 'website/about.html' ) ) ).toBe( true );
		expect( existsSync( join( deferredDir, 'fidelity-reference.json' ) ) ).toBe( false );
		expect( existsSync( join( deferredDir, 'reference' ) ) ).toBe( false );
		const handoff = JSON.parse( readFileSync( join( deferredDir, 'reference-stage.json' ), 'utf8' ) ) as ReferenceHandoff;
		expect( handoff.status ).toBe( 'pending' );
		expect( handoff.entries ).toEqual( [] );
		expect( handoff.jobs.length ).toBeGreaterThan( 0 );
		const deferredReceipt = JSON.parse( readFileSync( deferred.captureReceiptPath, 'utf8' ) );
		expect( deferredReceipt.reference ).toEqual( { status: 'pending' } );
		expect( deferredReceipt.captureOptions ).toMatchObject( { deferReference: true, referenceSample: 1 } );

		const stageStarted = Date.now();
		const stage = await runReferenceStage( deferredDir, { findAdapter } );
		expect( stage.status, readFileSync( join( deferredDir, 'reference-stage.json' ), 'utf8' ) ).toBe( 'complete' );
		process.stderr.write( `[timing] reference stage ${ Date.now() - stageStarted }ms\n` );
		expect( JSON.parse( readFileSync( deferred.captureReceiptPath, 'utf8' ) ).reference ).toEqual( { status: 'complete' } );

		const immediateReference = JSON.parse( readFileSync( join( immediateDir, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		const deferredReference = JSON.parse( readFileSync( join( deferredDir, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		expect( cellKeys( deferredReference ) ).toEqual( cellKeys( immediateReference ) );
		expect( deferredReference.scope.sourceUrls.sort() ).toEqual( immediateReference.scope.sourceUrls.sort() );
		expect( deferredReference.entries.every( entry => entry.readiness.ready ) ).toBe( true );

		const [ immediateReport, deferredReport ] = [ await checkFidelity( { directory: immediateDir, settleMs: 0 } ), await checkFidelity( { directory: deferredDir, settleMs: 0 } ) ];
		expect( deferredReport.pending ).toEqual( [] );
		expect( deferredReport.pass ).toBe( true );
		expect( deferredReport.pass ).toBe( immediateReport.pass );
		expect( deferredReport.status ).toBe( immediateReport.status );
		// A completed stage is idempotent.
		expect( ( await runReferenceStage( deferredDir, { findAdapter } ) ).status ).toBe( 'complete' );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 300_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'compare on a default capture freezes the reference and compares against it', async ({ serve }) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/reference-compare-' ) );
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Home</title></head><body><main><h1>Home</h1><p>Static fixture content.</p></main></body></html>' );
	} );
	try {
		const url = `${ origin }/`;
		await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false } );
		expect( existsSync( join( root, 'fidelity-reference.json' ) ) ).toBe( false );
		const report = await checkFidelity( { directory: root, settleMs: 0 } );
		expect( report.pending ).toEqual( [] );
		expect( report.pass ).toBe( true );
		const reference = JSON.parse( readFileSync( join( root, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
		expect( reference.entries.length ).toBeGreaterThan( 0 );
		expect( reference.entries.every( entry => entry.readiness.ready ) ).toBe( true );
		expect( JSON.parse( readFileSync( join( root, 'reference-stage.json' ), 'utf8' ) ).status ).toBe( 'complete' );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );
