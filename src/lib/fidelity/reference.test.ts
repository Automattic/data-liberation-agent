import { it } from '../../../test/browser.js';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, devices, type BrowserContext, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { load } from 'cheerio';
import { describe, expect, vi } from 'vitest';
import { captureScreenshots } from '../screenshot/screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { applySourceCleanup, cleanupPolicy } from '../source-cleanup.js';
import { checkFidelity, observePage } from './check.js';
import { createReferenceCollector, digest, readFrozenObservation, readReferenceArtifact, type FidelityReference } from './reference.js';
import { matchRenderedImages } from './score.js';
import { checkImageGeometry } from './rendered-contract-checks.js';
import { attributedPixelRegionFailures } from './evidence.js';
import { WORDPRESS_BLOCK_LABEL } from '../../adapters/wordpress-origin/index.js';

/** Whitespace paints nothing, so a page's text is measured by its glyphs. */
const glyphs = ( text: string ) => text.replace( /\s+/g, '' ).length;

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'capture-session reference replay', () => {

	it( 'freezes the captured access-gate placeholder in the public shell', async ({ serve }) => {
		const { origin } = await serve( ( request, response ) => {
			response.setHeader( 'content-type', 'text/html; charset=utf-8' );
			response.end( request.url === '/' ? `<!doctype html><title>Public home</title>
				<header style="background:#257;color:white">Public shell header <a href="/members">Member Resources</a></header>
				<main><h1>Public home content</h1></main>` : `<!doctype html><title>Resource Library</title>
				<div class="member-login">Sign in</div>` );
		} );
		const url = `${ origin }/members`;
		const sourcePolicy = cleanupPolicy( [ { id: 'fixture-gate', category: 'source-attribution', selector: '.member-login', accessGate: { provider: 'Fixture' } } ] );
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/frozen-gate-' ) );
		try {
			const collector = createReferenceCollector( directory, url, [ url ], { cleanupPolicy: sourcePolicy } );
			const capture = await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir: directory,
				viewports: [ { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } ],
				learnFluid: false, settleMs: 100, cleanupPolicy: sourcePolicy, observeSource: collector.observe } );
			expect( capture.failed ).toBe( 0 );
			const receipt = exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'default', summary: {}, failures: [] } );
			const { entries: [ entry ] } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( entry.readiness.reasons ).toEqual( [] );
			expect( entry.readiness.ready ).toBe( true );
			const html = readReferenceArtifact( directory, entry.document! ).toString();
			expect( html ).toContain( 'This page was members-only on your Fixture site' );
			expect( html ).toContain( 'Public shell header' );
			expect( html ).toContain( '<title>Member Resources | Resource Library</title>' );
			expect( html ).not.toContain( 'Public home content' );
			const { data } = PNG.sync.read( readReferenceArtifact( directory, entry.screenshot! ) );
			expect( data.some( ( channel, index ) => channel !== data[ index % 4 ] ) ).toBe( true );
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );

	// One page, no capture pipeline (~1s): tile ownership and stable descriptors.
	it( 'attributes tiles to adapter-named block ancestors, shared blocks, tags and the page', async ({ newContext }) => {
		const context = await newContext( { viewport: { width: 384, height: 384 } } );
		try {
			const page = await context.newPage();
			await page.setContent( `<style>body{margin:0;min-height:768px}section{position:absolute;left:48px;width:96px;height:48px}i{display:block;float:left;width:48px;height:48px}</style>
				<section class="wp-block-cover" style="top:48px"><i style="width:96px"></i></section>
				<section class="wp-block-group-is-layout-flex wp-block-group" style="top:144px"><i class="wp-block-image"></i><i class="wp-block-cover"></i></section>
				<section style="top:240px"><svg width="96" height="48"></svg></section>` );
			const source = await page.screenshot( { fullPage: true } );
			await page.addStyleTag( { content: 'i,svg{background:black}body{background:linear-gradient(black,black) 240px 336px/48px 48px no-repeat}' } );
			const candidate = await page.screenshot( { fullPage: true } );
			const expected = [
				'pixel region 48,48 96x48 (2 tiles) in core/cover',
				'pixel region 48,144 96x48 (2 tiles) in core/group',
				'pixel region 48,240 96x48 (2 tiles) in svg',
				'pixel region 240,336 48x48 (1 tiles) in page',
			];
			expect( await attributedPixelRegionFailures( page, source, candidate, WORDPRESS_BLOCK_LABEL ) ).toEqual( expected );
			await page.evaluate( () => { document.querySelectorAll( 'section' ).forEach( element => { element.id = 'unstable'; element.classList.add( 'unrelated' ); } ); scrollTo( 0, 100 ); } );
			expect( await page.evaluate( () => scrollY ) ).toBe( 100 );
			expect( await attributedPixelRegionFailures( page, source, candidate, WORDPRESS_BLOCK_LABEL ) ).toEqual( expected );
		} finally { await context.close(); }
	} );

	// One reference cell, two offline comparisons (~20s).
	it( 'gates below-fold pixel regions against cleaned frozen full-page evidence', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/pixel-regions-' ) );
		const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
			<style>body{margin:0}.icon{position:absolute;left:96px;width:96px;height:96px;background:black}.one{top:1200px}.two{top:2400px}</style>
			<main style="height:3000px"><div class="wp-block-cover icon one"></div><div class="icon two"></div></main><aside id="badge" style="position:fixed;bottom:0;background:black;width:300px;height:100px"></aside>`;
		const { server } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
		const context = await newContext();
		try {
			mkdirSync( join( directory, 'website' ) );
			const portable = html.replace( /<aside.*<\/aside>/, '' );
			const file = join( directory, 'website/index.html' ); writeFileSync( file, portable );
			const collector = createReferenceCollector( directory, url, [ url ], { removeSelectors: [ '#badge' ] } );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			server.closeAllConnections(); await new Promise<void>( resolve => server.close( () => resolve() ) );
			expect( ( await checkFidelity( { directory, settleMs: 0 } ) ).pass ).toBe( true );
			writeFileSync( file, portable + '<style>.icon{background:white}</style>' );
			collector.finalize( receipt );
			const report = await checkFidelity( { directory, settleMs: 0 } );
			expect( report.pending ).toEqual( [] );
			expect( report.pass ).toBe( false );
			expect( report.scores[ 0 ]!.failures ).toEqual( [ 'pixel region 96,1200 96x96 (4 tiles) in core/cover', 'pixel region 96,2400 96x96 (4 tiles) in div' ] );
			const evidence = join( directory, 'compare/capture/index/desktop/1440/baseline' );
			for ( const name of [ 'source.png', 'liberated.png', 'diff.png' ] ) expect( PNG.sync.read( readFileSync( join( evidence, name ) ) ).height ).toBe( 3000 );
		} finally { await context.close(); rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );

	// One reference cell, four offline comparisons (~20s): three 22x2 bars are too few pixels for a changed region.
	it( 'reports a phone menu button that is missing or moved, not one a rounding away', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/menu-button-' ) );
		const html = `<!doctype html><title>Page</title><meta name="viewport" content="width=device-width,initial-scale=1">
			<style>body{margin:0;height:800px}button{position:absolute;padding:0;border:0;background:none;width:22px;height:18px;left:348px;top:37px}i{display:block;height:2px;margin-bottom:6px;background:black}</style>
			<button aria-label="Open menu"><i></i><i></i><i></i></button>`;
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			mkdirSync( join( directory, 'website' ) );
			const file = join( directory, 'website/index.html' ); writeFileSync( file, html );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( await context.newPage(), url, 'mobile', [], { isMobile: true, hasTouch: true }, { id: 'mobile', width: 390, height: 844, referenceWidths: [ 390 ] } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			for ( const [ css, failures ] of [
				[ '', [] ],
				[ 'button{margin:2px 0 0 2px}', [] ],
				[ 'button{display:none}', [ 'menu button missing: source shows one at (348,37)' ] ],
				[ 'button{left:20px;top:62px}', [ 'menu button moved: source at (348,37), copy at (20,62)' ] ],
			] as const ) {
				writeFileSync( file, `${ html }<style>${ css }</style>` );
				collector.finalize( receipt );
				const report = await checkFidelity( { directory, settleMs: 0 } );
				expect( report.pending ).toEqual( [] );
				expect( report.scores[ 0 ]!.failures, css ).toEqual( failures );
			}
		} finally { await context.close(); rmSync( directory, { recursive: true, force: true } ); }
	}, 90_000 );

	it.for( [ 'inline rejection', 'cross-origin classic script' ] )( 'records a cross-origin subframe runtime error (%s) as a diagnostic but blocks on a top-level one', { timeout: 60_000 }, async (mode, { serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-subframe-error-' ) );
		const { server: script } = await serve(( _request, response ) => {
			response.setHeader( 'content-type', 'text/javascript' );
			response.end( "throw new Error('cross-origin script failure')" );
		});
		// Use the portable loopback address; localhost in the frame below is
		// still a different site, without requiring a 127.0.0.2 OS alias.

		const scriptUrl = `http://127.0.0.1:${ ( script.address() as { port: number } ).port }/x.js`;
		const { server: frame } = await serve(( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( mode === 'cross-origin classic script' ? `<script src="${ scriptUrl }"></script>`
				: '<!DOCTYPE html><html><body style="margin:0;background:#333"><script>navigator.keyboard && navigator.keyboard.getLayoutMap();</script></body></html>' );
		});

		// `localhost` is a different site from `127.0.0.1`, so the frame is cross-origin.
		const frameUrl = `http://localhost:${ ( frame.address() as { port: number } ).port }/frame.html`;
		const { server: source } = await serve(( request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( request.url === '/control'
				? '<!DOCTYPE html><html><body><p>Top-level control</p><script>navigator.keyboard && navigator.keyboard.getLayoutMap(); Promise.reject(new Error(\'top-level own rejection\'));</script></body></html>'
				: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Embed</title>
					<style>body{margin:0;font:16px/1.5 sans-serif}main{padding:24px}iframe{display:block;width:480px;height:270px;border:0;background:#ccc}</style></head>
					<body><main><h1>Video</h1><p>An embedded third-party player.</p><iframe src="${ frameUrl }" title="Player"></iframe></main></body></html>` );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		const context = await newContext();
		const page = await context.newPage();
		try {
			const collect = async ( target: string ) => {
				const collector = createReferenceCollector( directory, target, [ target ], { prepareCapture: async cell => {
					if ( target.endsWith( '/control' ) ) return;
					const child = cell.frames().find( frame => frame.url() === frameUrl )!;
					// A separate iframe target proves this exercises OOPIF attribution,
					// not just contexts visible to the top-level Runtime session.
					const session = await cell.context().newCDPSession( child );
					try { expect( ( await session.send( 'Target.getTargetInfo' ) ).targetInfo.type ).toBe( 'iframe' ); }
					finally { await session.detach(); }
				} } );
				await collector.observe( page, target, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				return ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ]!;
			};
			const embed = await collect( url );
			expect( embed.readiness.reasons ).toEqual( [] );
			expect( embed.readiness.ready ).toBe( true );
			const expectedError = mode === 'cross-origin classic script' ? 'cross-origin script failure' : 'getLayoutMap() must be called from a top-level browsing context';
			expect( embed.readiness.diagnostics ).toHaveLength( 1 );
			expect( embed.readiness.diagnostics![ 0 ] ).toContain( `subframe runtime error (${ new URL( frameUrl ).origin }): ${ expectedError }` );
			expect( () => readFrozenObservation( directory, embed ) ).not.toThrow();
			const control = await collect( `${ url }control` );
			expect( control.readiness.ready ).toBe( false );
			expect( control.readiness.reasons ).toEqual( [ 'source runtime error: top-level own rejection' ] );
			expect( () => readFrozenObservation( directory, control ) ).toThrow( 'Source evidence unready: source runtime error: top-level own rejection' );
		} finally {
			await context.close();

			rmSync( directory, { recursive: true, force: true } );
		}
	} );
	it.for( [ 'profile', 'sibling', 'borrowed', 'persistent' ] as const )( 'releases only owned %s resources on success and navigation failure', { timeout: 60_000 }, async (mode, { serve }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, `reference-lifetime-${ mode }-` ) );
		const html = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:20px monospace}</style><h1>Neutral reference lifetime</h1>';
		let activeRequests = 0; let peakRequests = 0;
		const { server: source } = await serve(( request, response ) => {
			activeRequests++; peakRequests = Math.max( peakRequests, activeRequests );
			setTimeout( () => {
				response.writeHead( request.url === '/failed' ? 500 : 200, { 'content-type': 'text/html' } );
				response.end( html ); activeRequests--;
			}, 100 );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		// Own launch: spies on context acquisition and verifies borrowed/persistent resource ownership.
		const browser = await chromium.launch();
		const identity = { screen: { width: 1920, height: 1080 }, userAgent: 'NeutralReference/1', deviceScaleFactor: 1 };
		const persistent = mode === 'persistent' ? await chromium.launchPersistentContext( join( directory, 'browser' ), { headless: true } ) : undefined;
		const context = persistent ?? ( mode === 'borrowed' ? ( await browser.newPage() ).context() : await browser.newContext( identity ) );
		const page = context.pages()[ 0 ] ?? await context.newPage();
		const siblingAcquisitions = vi.spyOn( context, 'newPage' );
		const ownedContexts: BrowserContext[] = []; const ownedPages: Page[] = [];
		const newContext = browser.newContext.bind( browser );
		const contextAcquisitions = vi.spyOn( browser, 'newContext' ).mockImplementation( async options => {
			const cellContext = await newContext( options ); ownedContexts.push( cellContext );
			const newPage = cellContext.newPage.bind( cellContext );
			vi.spyOn( cellContext, 'newPage' ).mockImplementation( async () => {
				const cellPage = await newPage(); ownedPages.push( cellPage ); vi.spyOn( cellPage, 'close' ); return cellPage;
			} );
			vi.spyOn( cellContext, 'close' ); return cellContext;
		} );
		const collect = process.env.DLA_REFERENCE_BASELINE ? ( await import( process.env.DLA_REFERENCE_BASELINE ) ).createReferenceCollector as typeof createReferenceCollector : createReferenceCollector;
		const started = Date.now();
		try {
			await page.goto( url ); await page.evaluate( () => localStorage.setItem( 'visitor', 'source-session' ) );
			const observed: { width: number; screen: number; visitor: string | null }[] = [];
			const collector = collect( directory, url, [ url ], { prepareCapture: async cellPage => {
				observed.push( await cellPage.evaluate( () => ( { width: innerWidth, screen: screen.width, visitor: localStorage.getItem( 'visitor' ) } ) ) );
				if ( mode === 'profile' ) await cellPage.evaluate( () => localStorage.setItem( 'visitor', 'reference-cell' ) );
			} } );
			const profile = mode === 'profile' ? { id: 'desktop', width: 1440, height: 900, context: identity } : undefined;
			const addedListeners = vi.spyOn( page, 'on' ); const removedListeners = vi.spyOn( page, 'off' );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, profile );
			await collector.observe( page, `${ url }failed`, 'desktop', [], { isMobile: false, hasTouch: false }, profile );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			const successes = manifest.entries.filter( entry => entry.sourceUrl === url );
			const failures = manifest.entries.filter( entry => entry.sourceUrl !== url );
			expect( manifest.scope.cells ).toHaveLength( 4 );
			expect( successes.map( entry => entry.viewport ) ).toEqual( [ 768, 1440 ] );
			for ( const entry of successes ) {
				expect( readFrozenObservation( directory, entry ).observation.textChars ).toBe( glyphs( 'Neutral reference lifetime' ) );
				expect( readReferenceArtifact( directory, entry.document! ).toString() ).toContain( 'Neutral reference lifetime' );
			}
			for ( const entry of failures ) {
				expect( entry.readiness ).toMatchObject( { ready: false, reasons: [ 'Error: Reference navigation HTTP 500' ] } );
				expect( entry.document ).toBeUndefined();
				expect( () => readFrozenObservation( directory, entry ) ).toThrow( 'Source evidence unready' );
			}
			expect( observed.map( item => item.width ).sort( ( a, b ) => a - b ) ).toEqual( [ 768, 1440 ] );
			expect( observed.every( item => item.visitor === 'source-session' ) ).toBe( true );
			if ( mode === 'profile' ) {
				expect( observed.every( item => item.screen === identity.screen.width ) ).toBe( true );
				expect( successes.every( entry => entry.userAgent === identity.userAgent ) ).toBe( true );
				expect( new Set( ownedContexts ).size ).toBe( 4 );
				expect( await page.evaluate( () => localStorage.getItem( 'visitor' ) ) ).toBe( 'source-session' );
			}
			expect( page.isClosed() ).toBe( false );
			expect( context.pages() ).toEqual( [ page ] );
			for ( const event of [ 'pageerror', 'crash' ] ) expect( removedListeners.mock.calls.filter( call => call[ 0 ] === event ) ).toEqual( addedListeners.mock.calls.filter( call => call[ 0 ] === event ) );
			expect( browser.contexts() ).toEqual( persistent ? [] : [ context ] );
			expect( ownedPages.every( cellPage => cellPage.isClosed() ) ).toBe( true );
			if ( mode === 'borrowed' ) expect( peakRequests ).toBe( 1 );
			const counts = { siblingAcquisitions: siblingAcquisitions.mock.calls.length, contextAcquisitions: contextAcquisitions.mock.calls.length,
				pageCloses: ownedPages.reduce( ( count, cellPage ) => count + vi.mocked( cellPage.close ).mock.calls.length, 0 ),
				contextCloses: ownedContexts.reduce( ( count, cellContext ) => count + vi.mocked( cellContext.close ).mock.calls.length, 0 ) };
			if ( process.env.DLA_REFERENCE_EVIDENCE ) {
				const evidence = process.env.DLA_REFERENCE_EVIDENCE; mkdirSync( evidence, { recursive: true } );
				writeFileSync( join( evidence, `${ mode }.json` ), JSON.stringify( { mode, durationMs: Date.now() - started, counts, observed,
					entries: manifest.entries.map( entry => ( { viewport: entry.viewport, readiness: entry.readiness, context: entry.context,
						observation: entry.observation?.sha256, document: entry.document?.sha256, screenshot: entry.screenshot?.sha256 } ) ) }, null, 2 ) );
			}
			expect( counts ).toEqual( { siblingAcquisitions: mode === 'borrowed' || mode === 'profile' ? 2 : 6,
				contextAcquisitions: mode === 'profile' ? 4 : 0, pageCloses: 0, contextCloses: mode === 'profile' ? 4 : 0 } );
		} finally {
			vi.restoreAllMocks(); await persistent?.close(); await browser.close();

			rmSync( directory, { recursive: true, force: true } );
		}
	} );
	it( 'accepts candidate-local canonical redirects using frozen evidence with the source stopped', async ({ serve, newPage }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'frozen-canonical-redirects-' ) );
		const html = '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Canonical navigation</title><h1>Canonical navigation</h1><a href="/category">Category</a>';
		let sourceRequests = 0;
		const { server: source } = await serve(( _request, response ) => { sourceRequests++; response.setHeader( 'content-type', 'text/html' ); response.end( html ); });

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		let terminalStatus = 200;
		let terminalLocation: string | undefined;
		const { server: candidate } = await serve(( request, response ) => {
			if ( request.url === '/category' ) { response.writeHead( 301, { location: '/category/' } ); response.end(); return; }
			if ( request.url === '/category/' && terminalLocation ) { response.writeHead( 302, { location: terminalLocation } ); response.end(); return; }
			response.writeHead( request.url === '/category/' ? terminalStatus : 200, { 'content-type': 'text/html' } ); response.end( html );
		});

		const candidateUrl = `http://127.0.0.1:${ ( candidate.address() as { port: number } ).port }`;

		try {
			mkdirSync( join( directory, 'website', 'category' ), { recursive: true } );
			writeFileSync( join( directory, 'website', 'index.html' ), html );
			writeFileSync( join( directory, 'website', 'category', 'index.html' ), html );
			const page = await newPage();
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false } );
			await collector.observe( page, url, 'mobile', [], { isMobile: false, hasTouch: false } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			source.closeAllConnections(); await new Promise<void>( resolve => source.close( () => resolve() ) );
			const report = await checkFidelity( { directory, candidateUrl, settleMs: 0 } );
			expect( report.pending ).toEqual( [] );
			expect( report.scores ).toHaveLength( 3 );
			expect( report.scores.flatMap( score => score.failures.filter( failure => failure.startsWith( 'nav ' ) ) ) ).toEqual( [] );
			expect( report.pass ).toBe( true );
			for ( const score of report.scores ) expect( score.liberated.internalRoutes ).toEqual( [ { path: '/category', status: 200, redirects: 1, outcome: 'reachable' } ] );
			// Resume the original origin with changed content. A local hop back to
			// it must fail without a single API request bypassing the browser guard.
			source.removeAllListeners( 'request' );
			source.on( 'request', ( _request, response ) => { sourceRequests++; response.end( '<h1>Changed source</h1>' ); } );

			const before = sourceRequests;
			terminalLocation = url;
			const blocked = await checkFidelity( { directory, candidateUrl, settleMs: 0, widths: [ 390 ] } );
			expect( blocked.pending ).toEqual( [] );
			expect( blocked.pass ).toBe( false );
			expect( blocked.scores[ 0 ]!.liberated.internalRoutes ).toEqual( [ { path: '/category', status: 302, redirects: 1, outcome: 'blocked-redirect' } ] );
			expect( sourceRequests ).toBe( before );
			terminalLocation = undefined;
			terminalStatus = 404;
			const missing = await checkFidelity( { directory, candidateUrl, settleMs: 0, widths: [ 390 ] } );
			expect( missing.scores[ 0 ]!.liberated.internalRoutes ).toEqual( [ { path: '/category', status: 404, redirects: 1, outcome: 'http-error' } ] );
			expect( missing.scores[ 0 ]!.failures.join( ' ' ) ).toContain( 'HTTP 404' );
			terminalStatus = 500;
			const failed = await checkFidelity( { directory, candidateUrl, settleMs: 0, widths: [ 390 ] } );
			expect( failed.pass ).toBe( false );
			for ( const score of failed.scores ) {
				expect( score.failures.filter( failure => failure.startsWith( 'nav ' ) ).join( ' ' ) ).toContain( 'HTTP 500' );
				expect( score.failures.join( ' ' ) ).not.toContain( '404' );
			}
		} finally {

			 rmSync( directory, { recursive: true, force: true } );
		}
	}, 90_000 );
	it( 'counts painted text through boxless wrappers while honoring real ancestor clipping', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 390, height: 900 } } );
			const text = 'Painted editorial text survives a boxless wrapper.';
			await page.setContent( `<div style="display:contents;overflow:hidden"><h1>${ text }</h1></div>` );
			const painted = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( painted.textChars ).toBe( glyphs( text ) );
			await page.setContent( `<div style="position:relative;width:100px;height:100px;overflow:hidden"><div style="display:contents;overflow:hidden"><p style="position:absolute;left:200px;width:200px">${ text }</p></div></div>` );
			const clipped = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( clipped.textChars ).toBe( 0 );
		}
	}, 30_000 );
	it( 'replays fixed-width mobile emulation and complete compositor frames', async ({ newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-mobile-profile-' ) );
		const html = '<meta name="viewport" content="width=320,user-scalable=yes"><style>body{margin:0}h1{font:20px Arial}@media(pointer:coarse){h1{font-size:30px}}</style><h1>Mobile viewport heading</h1><div style="height:2000px"></div><img loading="lazy" src="/media.png" width="120" height="120">';
		mkdirSync( join( directory, 'website' ) );
		writeFileSync( join( directory, 'website', 'index.html' ), html );
		const media = PNG.sync.write( new PNG( { width: 120, height: 120 } ) );
		writeFileSync( join( directory, 'website', 'media.png' ), media );

		try {
			const { defaultBrowserType: _browserType, ...iphone } = devices[ 'iPhone 17' ];
			const context = await newContext( iphone );
			const page = await context.newPage();
			const url = 'http://fixture.invalid/';
			await context.route( url, route => route.fulfill( { contentType: 'text/html', body: html } ) );
			await context.route( `${ url }media.png`, route => route.fulfill( { contentType: 'image/png', body: media } ) );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( page, url, 'mobile', [], { isMobile: true, hasTouch: true } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries[ 0 ]!.readiness.ready, manifest.entries[ 0 ]!.readiness.reasons.join( ', ' ) ).toBe( true );
			const report = await checkFidelity( { directory, stage: 'capture', widths: [ 390 ], screenshots: true } );
			expect( report.pending ).toEqual( [] );
			expect( report.scores[ 0 ]!.failures ).toEqual( [] );
			expect( report.pass ).toBe( true );
			// A tall frame of an older client, blank where Chromium gave up painting.
			const entry = manifest.entries[ 0 ]!;
			expect( entry.fullPageReduction ).toBe( 1 );
			delete entry.fullPageReduction;
			const blank = new PNG( { width: 390, height: 12_000 } );
			for ( let i = 3; i < blank.data.length; i += 4 ) blank.data[ i ] = 255;
			const bytes = PNG.sync.write( blank );
			writeFileSync( join( directory, entry.fullPageScreenshot!.path ), bytes );
			entry.fullPageScreenshot!.sha256 = digest( bytes );
			writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( manifest ) );
			const unpainted = await checkFidelity( { directory, stage: 'capture', widths: [ 390 ] } );
			expect( unpainted.scores.map( score => score.failures ) ).toEqual( [ [] ] );
			expect( unpainted.pending ).toEqual( [ expect.objectContaining( { viewport: 390, evidence: 'pixels', reason: expect.stringMatching( /pixels unmeasured: this older reference/ ) } ) ] );
			expect( [ unpainted.status, unpainted.failed, unpainted.coverage!.measured ] ).toEqual( [ 'unproven', 0, 1 ] );
			delete manifest.entries[ 0 ]!.browserProfile;
			writeFileSync( join( directory, 'fidelity-reference.json' ), JSON.stringify( manifest ) );
			const legacy = await checkFidelity( { directory, stage: 'capture', widths: [ 390 ] } );
			expect( legacy.pass ).toBe( false );
			expect( legacy.pending?.[ 0 ]!.reason ).toMatch( /browser profile unproven/ );
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 30_000 );
	it( 'replays source pixel density when measuring resolution-dependent content', async ({ newPage }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-pixel-density-' ) );
		const html = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>h1{font-size:20px}@media(min-resolution:2dppx){h1{font-size:30px}}</style><h1>Density-dependent heading</h1>';
		mkdirSync( join( directory, 'website' ) );
		writeFileSync( join( directory, 'website', 'index.html' ), html );

		const page = await newPage( { viewport: { width: 390, height: 900 }, deviceScaleFactor: 3 } );
		const url = 'http://fixture.invalid/';
		try {
			await page.route( url, route => route.fulfill( { contentType: 'text/html', body: html } ) );
			await page.goto( url ); await applySourceCleanup( page, cleanupPolicy() );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( page, url, 'mobile', [], { isMobile: false, hasTouch: false } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			const report = await checkFidelity( { directory, stage: 'capture', widths: [ 390 ] } );
			expect( report.pending ).toEqual( [] );
			expect( report.scores[ 0 ]!.failures ).toEqual( [] );
			expect( report.pass ).toBe( true );
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 30_000 );
	it( 'uses capture route identity for query/hash renditions while refusing path drift', async ({ newPage }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-route-identity-' ) );

		const page = await newPage();
		const url = 'http://fixture.invalid/article/';
		try {
			for ( const [ destination, drift ] of [ [ '/article/?view=phone#content', false ], [ '/different/', true ] ] as const ) {
				await page.route( 'http://fixture.invalid/**', route => route.fulfill( { contentType: 'text/html', body:
					`<main id="content"><h1>Article</h1></main><script>history.replaceState(null,'',${ JSON.stringify( destination ) });</script>` } ) );
				await page.goto( url );
				await applySourceCleanup( page, cleanupPolicy() );
				const collector = createReferenceCollector( directory, url, [ url ] );
				await collector.observe( page, url, 'mobile', [], { isMobile: false, hasTouch: false } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
				expect( manifest.entries[ 0 ]!.readiness.reasons.includes( 'source route drift' ) ).toBe( drift );
				if ( ! drift ) expect( manifest.entries[ 0 ]!.readiness.ready, manifest.entries[ 0 ]!.readiness.reasons.join( ', ' ) ).toBe( true );
				await page.unroute( 'http://fixture.invalid/**' );
			}
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 30_000 );
	it( 'freezes a protocol-changing server redirect while rejecting subsequent client drift', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-protocol-redirect-' ) );

		const context = await newContext();
		const page = await context.newPage();
		let drift = false;
		const { server } = await serve(( _request, response ) => {
			response.writeHead( 200, { 'Content-Type': 'text/html' } );
			response.end( `<main><h1>Article</h1></main>${ drift ? '<script>history.replaceState(null,"","/different/")</script>' : '' }` );
		});

		const host = `127.0.0.1:${ ( server.address() as { port: number } ).port }`;
		const url = `https://${ host }/article`;
		const destination = `http://${ host }/article/`;
		try {
			await context.route( url, route => route.fulfill( { status: 308, headers: { location: destination } } ) );
			for ( const shouldDrift of [ false, true ] ) {
				drift = shouldDrift;
				const collector = createReferenceCollector( directory, url, [ url ] );
				await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false } );
				await collector.observe( page, url, 'mobile', [], { isMobile: false, hasTouch: false } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
				expect( manifest.entries.map( entry => entry.viewport ) ).toEqual( [ 768, 1440, 390 ] );
				for ( const entry of manifest.entries ) {
					expect( entry.readiness.reasons.includes( 'source route drift' ) ).toBe( drift );
					if ( ! drift ) expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
				}
			}
		} finally {
			// Chromium may preconnect a socket it never sends a request on; Node
			// treats it as active, so close() alone would wait for it to time out.
			await context.close();
			 rmSync( directory, { recursive: true, force: true } );
		}
	}, 30_000 );
	// Two modes x two reference cells (~1s): capture's first request is served, the reference session is challenged.
	it( 'never freezes a challenge reached by redirect or source script and names the refused cells in diagnostics', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-challenge-' ) );
		let documents = 0;
		let mode: 'redirect' | 'script' = 'redirect';
		const { origin } = await serve( ( request, response ) => {
			if ( request.url?.startsWith( '/challenge' ) ) {
				response.writeHead( 403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } );
				response.end( '<title>Just a moment...</title><h1>Verify you are human</h1>' );
			} else if ( request.url === '/' && documents++ > 0 && mode === 'redirect' ) {
				response.writeHead( 302, { location: '/challenge?to=/' } ); response.end();
			} else {
				response.writeHead( 200, { 'content-type': 'text/html' } );
				// The observed hosted app: its delivered document sends the reference session to the challenge.
				response.end( `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Neutral route</title><h1>Neutral route</h1>${ documents > 1 ? '<script>location.replace("/challenge?to=/")</script>' : '' }` );
			}
		} );
		const url = `${ origin }/`;
		const reason = 'Error: Reference navigation HTTP 403; challenge: cf-mitigated=challenge';
		try {
			for ( mode of [ 'redirect', 'script' ] as const ) {
				documents = 0;
				const page = await ( await newContext() ).newPage();
				await page.goto( url );
				writeFileSync( join( directory, 'diagnostics.json' ), JSON.stringify( { complete: true, failures: [] } ) );
				const collector = createReferenceCollector( directory, url, [ url ] );
				await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 768, 1440 ] } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
				for ( const entry of manifest.entries ) {
					expect( entry.readiness.ready, mode ).toBe( false );
					expect( entry.readiness.reasons, mode ).toContain( reason );
					expect( entry.document, mode ).toBeUndefined();
				}
				expect( existsSync( join( directory, 'reference' ) ), mode ).toBe( false );
				expect( JSON.parse( readFileSync( join( directory, 'diagnostics.json' ), 'utf8' ) ).referenceDiagnostics, mode ).toEqual( [ 768, 1440 ].map( viewport =>
					( { code: 'reference_source_refused', url, profile: 'desktop', viewport, reason } ) ) );
			}
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 30_000 );
	it( 'measures the declared resting disclosure state without expanding it during frozen observation', async ({ newPage }) => {

		const page = await newPage();
		{
			await page.setContent('<button aria-expanded="false" aria-controls="answer">Neutral baseline question</button><div id="answer" hidden>Only visible after activation</div><script>const button=document.querySelector("button");button.onclick=()=>{const open=button.getAttribute("aria-expanded")==="false";button.setAttribute("aria-expanded",String(open));document.getElementById("answer").hidden=!open;};</script>');
			const observation = await observePage(page, 'http://fixture.invalid/', 390, 0, null, undefined, undefined, true);
			expect(await page.locator('button').getAttribute('aria-expanded')).toBe('false');
			expect(observation.textChars).toBe(glyphs( 'Neutral baseline question' ));
		}
	}, 30_000);
	it( 'counts painted labels without a zero-font decorative glyph, retaining visible plus signs', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.setContent('<p>Visible + sum</p><button>Neutral + question<span aria-hidden="true" style="font-size:0;display:inline-block;width:18px;height:18px;background:blue">+</span></button>');
			const observation = await observePage(page, 'http://fixture.invalid/', 390, 0, null, undefined, undefined, true);
			expect(observation.textChars).toBe(glyphs( 'Visible + sum Neutral + question' ));
		} finally { await Promise.resolve(); }
	}, 30_000);
	it( 'freezes a mutating neutral source, attributes geometry to each stage, and refuses incomplete evidence', async ({ serve }) => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'frozen-reference-' ) );
		let mutated = false;
		let requests = 0;
		const png = new PNG( { width: 80, height: 80 } );
		for ( let i = 0; i < png.data.length; i += 4 ) { png.data[i] = ( i / 4 ) % 80 * 3; png.data[i+1] = 70; png.data[i+2] = 180; png.data[i+3] = 255; }
		const image = PNG.sync.write( png );
		const { server: source } = await serve(( request, response ) => {
			requests++;
			if ( request.url?.endsWith( '.png' ) ) { response.setHeader( 'content-type', 'image/png' ); response.end( image ); return; }
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Observed recommendations</title><style>body{margin:0;font:16px Arial}img{display:block;width:60vw;max-width:400px;height:auto}</style></head><body><main><h1>Recommendations</h1><p>${ mutated ? 'Beta then Alpha' : 'Alpha then Beta' }</p><img alt="normal product" src="/product.png"><nav><a href="#details">Details</a></nav><section id="details">Product details</section></main><footer class="credit">Powered by fixture</footer></body></html>` );
		});

		const origin = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }`;
		const url = `${ origin }/shop/product/`;
		const sourcePolicy = cleanupPolicy( [ { id: 'fixture-credit', category: 'source-attribution', selector: '.credit' } ] );
		const collector = createReferenceCollector( directory, url, [ url ], { cleanupPolicy: sourcePolicy } );
		let candidate: ReturnType<typeof createServer> | undefined;
		try {
			const captured = await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir: directory, concurrency: 1, settleMs: 100, learnFluid: false,
				cleanupPolicy: sourcePolicy, observeSource: collector.observe } );
			expect( captured.failed ).toBe( 0 );
			const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'default', summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, durationMs: captured.durationMs }, failures: [], discoveryDiagnostics: [] } );
			const manifestPath = collector.finalize( receiptPath );
			const manifestBytes = readFileSync( manifestPath, 'utf8' );
			const manifest = JSON.parse( manifestBytes ) as FidelityReference;
			expect( manifest.entries.map( entry => entry.viewport ).sort( ( a, b ) => a - b ) ).toEqual( [ 390, 768, 1440 ] );
			expect( manifest.entries.every( entry => entry.readiness.ready && entry.screenshot && entry.document ) ).toBe( true );
			for ( const entry of manifest.entries ) {
				expect( entry.route ).toBe( '/' );
				expect( PNG.sync.read( readFileSync( join( directory, entry.screenshot!.path ) ) ).width ).toBe( entry.viewport );
			}
			mutated = true;
			const before = requests;
			const options = { directory, settleMs: 100 };
			const first = await checkFidelity( options );
			expect( first.pass, JSON.stringify( first ) ).toBe( true );
			// The rest compares one width, the one whose evidence is tampered with below;
			// untouched, it reproduces the first run's score.
			const width = manifest.entries[0]!.viewport;
			const single = { ...options, widths: [ width ] };
			const second = await checkFidelity( single );
			expect( second.pass ).toBe( true );
			expect( second.scores ).toEqual( first.scores.filter( score => score.viewport === width ) );
			expect( first.scores.every( score => score.stage === 'capture' && score.state === 'baseline' && score.source.images.length === 1 ) ).toBe( true );
			expect( first.scores.every( score => score.source.typography!.some( text => text.key === 'Alpha then Beta' ) ) ).toBe( true );
			expect( requests ).toBe( before );
			const artifactPath = join( directory, 'website', 'index.html' );
			const artifact = readFileSync( artifactPath, 'utf8' );
			writeFileSync( artifactPath, artifact.replace( '</head>', '<style>img{width:120px!important}</style></head>' ) );
			const brokenCapture = await checkFidelity( single );
			expect( brokenCapture.status ).toBe( 'failed' );
			expect( brokenCapture.scores.some( score => score.stage === 'capture' && score.failures.some( failure => /image/.test( failure ) ) ) ).toBe( true );
			const staleBaseline = await checkFidelity( { ...single, candidateUrl: origin } );
			expect( staleBaseline.status ).toBe( 'unproven' );
			expect( staleBaseline.pending!.every( item => item.stage === 'materialization' && /digest mismatch/.test( item.reason ) ) ).toBe( true );
			writeFileSync( artifactPath, artifact );
			candidate = createServer( ( request, response ) => {
				response.setHeader( 'content-type', request.url?.endsWith( '.png' ) ? 'image/png' : 'text/html' );
				response.end( request.url?.endsWith( '.png' ) ? image : artifact.replace( '</head>', '<style>img{width:120px!important}</style></head>' ) );
			} );
			await new Promise<void>( resolve => candidate!.listen( 0, '127.0.0.1', resolve ) );
			const materialization = await checkFidelity( { ...single, candidateUrl: `http://127.0.0.1:${ ( candidate.address() as { port: number } ).port }` } );
			expect( materialization.status ).toBe( 'failed' );
			expect( materialization.scores.some( score => score.stage === 'materialization' && ! score.pass ) ).toBe( true );
			expect( requests ).toBe( before );
			for ( const change of [
				( value: FidelityReference ) => { value.entries = value.entries.filter( entry => entry.viewport !== width ); },
				( value: FidelityReference ) => { value.entries.push( structuredClone( value.entries[0]! ) ); },
				( value: FidelityReference ) => { value.receipt.sha256 = 'stale'; },
				( value: FidelityReference ) => { value.entries[0]!.observation!.sha256 = 'changed'; },
				( value: FidelityReference ) => { value.scope.sourceUrls.push( `${ origin }/missing/` ); },
				( value: FidelityReference ) => { value.entries[0]!.readiness.ready = false; },
			] ) {
				const value = JSON.parse( manifestBytes ) as FidelityReference;
				change( value ); writeFileSync( manifestPath, JSON.stringify( value ) );
				const report = await checkFidelity( single );
				expect( report.status ).toBe( 'unproven' ); expect( report.pass ).toBe( false ); expect( report.pending!.length ).toBeGreaterThan( 0 );
			}
			writeFileSync( manifestPath, manifestBytes );
			const sourceDocument = join( directory, manifest.entries[0]!.document!.path );
			const documentBytes = readFileSync( sourceDocument );
			writeFileSync( sourceDocument, '<p>Changed source observation</p>' );
			expect( ( await checkFidelity( single ) ).status ).toBe( 'unproven' );
			writeFileSync( sourceDocument, documentBytes );
			const unsupported = await checkFidelity( { ...single, states: [ 'baseline', 'dialog', 'zoom', 'motion' ] } );
			expect( unsupported.status ).toBe( 'unproven' );
			expect( unsupported.pass ).toBe( false );
			for ( const state of [ 'dialog', 'zoom', 'motion' ] ) expect( unsupported.pending!.some( item => item.state === state ) ).toBe( true );
			unlinkSync( join( directory, manifest.entries[0]!.screenshot!.path ) );
			expect( ( await checkFidelity( single ) ).status ).toBe( 'unproven' );
			unlinkSync( manifestPath );
			expect( ( await checkFidelity( single ) ).status ).toBe( 'unproven' );
			expect( requests ).toBe( before );
		} finally {
			candidate?.closeAllConnections();
			if ( candidate ) await new Promise<void>( resolve => candidate!.close( () => resolve() ) );

			rmSync( directory, { recursive: true, force: true } );
		}
	}, 300_000 );

	it( 'bounds frozen reference evidence to the sampled route and reports unsampled routes as uncompared scope', async ({ serve }) => {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-sample-' ) );
		const documentRequests = new Map<string, number>();
		const page = ( path: string, heading: string ): string => `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sampled route fixture</title><style>body{margin:0;font:16px Arial}h1{margin:0;font:24px Arial}</style></head><body><main><h1>${ heading }</h1><p>Baseline content.</p></main></body></html>`;
		const { server: source } = await serve(( request, response ) => {
			const path = request.url?.split( '?' )[ 0 ] ?? '';
			if ( path.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
			// Document navigations carry a text/html accept header; favicon and
			// other incidental requests never do.
			if ( [ '/', '/about', '/contact' ].includes( path ) && String( request.headers.accept ?? '' ).includes( 'text/html' ) ) {
				documentRequests.set( path, ( documentRequests.get( path ) ?? 0 ) + 1 );
			}
			response.setHeader( 'content-type', 'text/html' );
			response.end( page( path, path === '/' ? 'Home route copy' : path === '/about' ? 'About route copy' : 'Contact route copy' ) );
		});

		const origin = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }`;
		const home = `${ origin }/`;
		const routes = [ home, `${ origin }/about`, `${ origin }/contact` ];
		const collector = createReferenceCollector( directory, home, routes, { referenceSample: 1 } );
		try {
			const captured = await captureScreenshots( { urls: routes, primaryUrl: home, outputDir: directory, concurrency: 1, settleMs: 100, learnFluid: false,
				observeSource: collector.observe, declareSourceProfile: collector.declare, referenceSampleUrls: collector.sampledSourceUrls } );
			expect( captured.failed ).toBe( 0 );
			// Unsampled routes receive exactly their capture navigations (one per
			// capture profile: desktop + mobile) and zero reference navigations.
			// The sampled homepage adds only the session harvest: its reference
			// cells (desktop 768/1440, mobile 390) render capture's own responses.
			expect( documentRequests.get( '/about' ) ).toBe( 2 );
			expect( documentRequests.get( '/contact' ) ).toBe( 2 );
			expect( documentRequests.get( '/' ) ).toBe( 3 );
			expect( collector.sampledSourceUrls ).toEqual( [ home ] );
			const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: home, platform: 'default', summary: { routesDiscovered: 3, routesCaptured: 3, routesSkipped: 0, routesFailed: 0, durationMs: captured.durationMs }, failures: [], discoveryDiagnostics: [] } );
			collector.finalize( receiptPath );
			const manifest = JSON.parse( readFileSync( join( directory, 'fidelity-reference.json' ), 'utf8' ) ) as FidelityReference;
			expect( manifest.scope.referenceSample ).toBe( 1 );
			expect( manifest.scope.sourceUrls ).toHaveLength( 3 );
			expect( manifest.scope.cells?.every( cell => cell.sourceUrl === home ) ).toBe( true );
			expect( manifest.scope.cells ).toHaveLength( 3 );
			expect( manifest.entries.every( entry => entry.sourceUrl === home && entry.readiness.ready && entry.screenshot && entry.document ) ).toBe( true );
			expect( manifest.scope.unknowns.some( line => line.includes( '2 of 3 routes have no frozen reference because the caller bounded the reference sample' ) ) ).toBe( true );
			const options = { directory, settleMs: 100 };
			const report = await checkFidelity( options );
			expect( report.pass, JSON.stringify( { pending: report.pending, failures: report.scores.map( score => score.failures ), selfConsistency: report.selfConsistency } ) ).toBe( true );
			expect( report.routes ).toEqual( [ '/' ] );
			expect( report.coverage?.measured ).toBe( 3 );
			expect( report.coverage?.unknowns.some( line => line.includes( 'bounded the reference sample' ) && line.includes( '/about/' ) && line.includes( '/contact/' ) ) ).toBe( true );
			const explicit = await checkFidelity( { ...options, routes: [ '/about/' ] } );
			expect( explicit.pass ).toBe( false );
			expect( explicit.status ).toBe( 'unproven' );
			expect( explicit.pending?.every( item => item.route === '/about/' && /no frozen reference evidence/.test( item.reason ) ) ).toBe( true );
		} finally {

			rmSync( directory, { recursive: true, force: true } );
		}
	}, 300_000 );

	it( 'observes normal/zoom roles and scores document-order partners after roles are lost', async ({ newPage }) => {

		const page = await newPage();
		{
			const src = 'data:image/svg+xml,' + encodeURIComponent( '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="blue"/></svg>' );
			const normal = `<figure aria-label="normal"><img alt="product" src="${ src }" width="200" height="200"></figure>`;
			const zoom = `<section role="region" aria-label="zoom"><img alt="product" src="${ src }" width="400" height="400"></section>`;
			await page.setContent( normal + zoom );
			const source = await observePage( page, 'about:blank', 1280, 0, null, undefined, undefined, true );
			await page.setContent( zoom.replaceAll( '="400"', '="200"' ) + normal.replaceAll( '="200"', '="400"' ) );
			const rewritten = await observePage( page, 'about:blank', 1280, 0, null, undefined, undefined, true );
			const pairs = matchRenderedImages( source.images, rewritten.images );
			expect( pairs ).toHaveLength( 2 );
			expect( pairs.every( pair => pair.source.role === pair.candidate.role && pair.source.width !== pair.candidate.width ) ).toBe( true );
			await page.setContent( `<div><img alt="product" src="${ src }" width="200" height="200"></div><div><img alt="product" src="${ src }" width="400" height="400"></div>` );
			const ambiguous = await observePage( page, 'about:blank', 1280, 0, null, undefined, undefined, true );
			expect( matchRenderedImages( source.images, ambiguous.images ).map( pair => pair.candidate ) ).toEqual( ambiguous.images );
			expect( checkImageGeometry( source, ambiguous ).failures?.[ 0 ] ).toContain( 'image geometry differs' );
		}
	}, 30_000 );
	it( 'compares the visible image box an overflow-clipping frame paints, not the oversized element box', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 700 } } );
		const src = 'data:image/svg+xml,' + encodeURIComponent( '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="blue"/></svg>' );
		const frame = ( image: string, frameStyle = '' ) => `<style>body{margin:0}.frame{width:350px;height:467px;margin:20px;overflow:hidden;${ frameStyle }}img{display:block;object-fit:cover}</style>
			<p>Lookbook</p><div class="frame"><img alt="look" src="${ src }" style="${ image }"></div>`;
		// An element box frozen at a larger size, cropped by its frame.
		await page.setContent( frame( 'width:350px;height:933px' ) );
		const source = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true );
		// The same visible image, sized to the frame.
		await page.setContent( frame( 'width:100%;height:100%' ) );
		const fitted = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true );
		expect( matchRenderedImages( source.images, fitted.images ) ).toHaveLength( 1 );
		expect( checkImageGeometry( source, fitted ) ).toEqual( {} );
		// A visibly shorter image is still a geometry difference.
		await page.setContent( frame( 'width:100%;height:100%', 'height:300px' ) );
		const shorter = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true );
		expect( checkImageGeometry( source, shorter ).failures?.[ 0 ] ).toContain( 'source 350x467 at (20,' );
		expect( checkImageGeometry( source, shorter ).failures?.[ 0 ] ).toContain( 'copy 350x300' );
	}, 30_000 );
	it( 'excludes overflow-clipped offstage copy while retaining repeated and below-fold text', async ({ newPage }) => {
		 const page = await newPage( { viewport: { width: 390, height: 700 } } );
		{
			const quote = 'The migration from Google Workspace to Microsoft 365 and Exchange Online went very well. Shaun did a wonderful job making it happen. We also moved from an on-prem phone system to Teams Phone and it is working out quite well.';
			const attribution = 'Luke Ervin - IT Director';
			const shared = '<p>Shared visible label</p><p>Shared visible label</p><div style="margin-top:1200px">Lower-page editorial content</div>';
			await page.setContent( `<style>body{margin:0}.track{width:240px;height:80px;overflow:hidden}.offstage{transform:translateX(300px)}</style>
				${ shared }<div class="track"><div class="offstage"><p>${ quote }</p><p>${ attribution }</p></div></div>` );
			const source = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( await page.locator( '.offstage' ).textContent() ).toContain( attribution );
			await page.setContent( `<style>.track{width:240px;height:80px}.inactive{visibility:hidden}</style>${ shared }
				<div class="track"><div class="inactive"><p>${ quote }</p><p>${ attribution }</p></div></div>` );
			const candidate = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( source.textChars ).toBe( candidate.textChars );
			expect( source.textChars ).toBe( glyphs( 'Shared visible label Shared visible label Lower-page editorial content' ) );
			expect( quote.length + 1 + attribution.length ).toBe( 249 );
			expect( await page.locator( '.inactive' ).textContent() ).toContain( quote );
			await page.setContent( `<style>.track{width:240px;height:80px;overflow:hidden}.partial{transform:translateX(150px)}</style>${ shared }
				<div class="track"><div class="partial"><p>${ quote }</p><p>${ attribution }</p></div></div>` );
			const partial = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( partial.textChars ).toBe( glyphs( 'Shared visible label Shared visible label Lower-page editorial content' + quote ) );
			const repeated = 'Repeated article sentence';
			await page.setContent( `<style>.clip{width:200px;height:60px;overflow:hidden}.offstage{transform:translateX(300px)}article{width:200px;height:50px;overflow:auto}</style>
				<p>${ repeated }</p><div class="clip"><p class="offstage">${ repeated }</p></div>` );
			const repeatedText = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( repeatedText.textChars ).toBe( glyphs( repeated ) );
			const scrollCopy = 'Scrollable editorial text remains part of the article below its visible scrollport.';
			await page.setContent( `<style>article{width:220px;height:40px;overflow-x:hidden;overflow-y:auto}p{margin:0}</style><article><p>Article introduction.</p><p style="margin-top:90px">${ scrollCopy }</p></article>` );
			const scrollText = await observePage( page, 'about:blank', 390, 0, null, undefined, undefined, true, true );
			expect( scrollText.textChars ).toBe( glyphs( 'Article introduction.' + scrollCopy ) );
		}
	}, 30_000 );

	it( 'keeps a source ready when its own media playback interrupts play()', async ({ serve }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-media-abort-' ) );
		// Unhandled play() rejections from the page's own pause() and load(): Chromium reports both as AbortError page errors.
		const html = '<h1>Autoplay hero</h1><video id="hero" muted playsinline src="/hero.mp4"></video><script>const v = document.getElementById("hero"); v.play(); v.pause(); v.play(); v.load();</script>';
		const { server } = await serve(( request, response ) => {
			if ( request.url?.startsWith( '/hero.mp4' ) ) { response.statusCode = 204; response.end(); return; }
			response.setHeader( 'content-type', 'text/html' ); response.end( html );
		});

		const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
		try {
			const collector = createReferenceCollector( directory, url, [ url ] );
			const captured = await captureScreenshots( { urls: [ url ], outputDir: directory, concurrency: 1, settleMs: 0, observeSource: collector.observe } );
			const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'default', summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, durationMs: captured.durationMs }, failures: [], discoveryDiagnostics: [] } );
			const manifest = JSON.parse( readFileSync( collector.finalize( receiptPath ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries.length ).toBeGreaterThan( 0 );
			expect( manifest.entries.flatMap( entry => entry.readiness.reasons ).filter( reason => reason.startsWith( 'source runtime error' ) ) ).toEqual( [] );
		} finally {   rmSync( directory, { recursive: true, force: true } ); }
	}, 90_000 );
	// One capture plus three reference cells; expected wall time is about 15 s.
	it( 'freezes a first-visit prompt a load timer opens after the initial pose closed, as the export keeps it', async ({ serve }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-opened-surface-' ) );
		// The timer outlasts the initial mark's settle, so capture records the prompt closed.
		const { origin } = await serve(( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>
				body{margin:0;background:#fff}
				.modal{position:fixed;inset:0;background:rgba(15,23,42,.6);display:flex;align-items:center;justify-content:center}.hidden{display:none}
			</style><header><h1>Site</h1></header><main><p>Body copy.</p></main>
			<div id="prompt" class="modal hidden"><div style="background:#fff;padding:24px">Install our app <button aria-label="Close prompt" onclick="dismiss()">&#x2715;</button></div></div>
			<script>
				function dismiss() { localStorage.setItem('seen', '1'); document.getElementById('prompt').classList.add('hidden'); }
				addEventListener('load', () => setTimeout(() => { if (!localStorage.getItem('seen')) document.getElementById('prompt').classList.remove('hidden'); }, 2500));
			</script>` );
		});
		const url = `${ origin }/`;
		try {
			// Each reference cell freezes only after its prompt has opened.
			const collector = createReferenceCollector( directory, url, [ url ], { prepareCapture: async cellPage => {
				await cellPage.waitForFunction( () => ! document.getElementById( 'prompt' )!.classList.contains( 'hidden' ), undefined, { timeout: 10_000 } );
			} } );
			const captured = await captureScreenshots( { urls: [ url ], outputDir: directory, concurrency: 1, settleMs: 0, observeSource: collector.observe } );
			const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'default', summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, durationMs: captured.durationMs }, failures: [], discoveryDiagnostics: [] } );
			const prompt = ( html: string ) => load( html )( '#prompt' ).attr( 'class' );
			expect( prompt( readFileSync( join( directory, 'website/index.html' ), 'utf8' ) ) ).toBe( 'modal hidden' );
			const manifest = JSON.parse( readFileSync( collector.finalize( receiptPath ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries.map( entry => entry.viewport ).sort( ( a, b ) => a - b ) ).toEqual( [ 390, 768, 1440 ] );
			for ( const entry of manifest.entries ) {
				expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
				const document = readReferenceArtifact( directory, entry.document! ).toString();
				expect( prompt( document ) ).toBe( 'modal hidden' );
				expect( document ).not.toContain( 'data-blocks-engine-capture' );
				expect( readFrozenObservation( directory, entry ).observation.textChars ).toBe( glyphs( 'Site Body copy.' ) );
				// No dimming backdrop over the page in either frozen screenshot.
				for ( const artifact of [ entry.screenshot!, entry.fullPageScreenshot! ] ) {
					const png = PNG.sync.read( readReferenceArtifact( directory, artifact ) );
					expect( [ ...png.data.subarray( 0, 3 ) ] ).toEqual( [ 255, 255, 255 ] );
				}
			}
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 90_000 );
	// One capture plus three reference cells; expected wall time is about 25 s, up to 8 s of it waiting for the prompt to close.
	it( 'freezes a timed prompt inside a fixed launcher closed, and a part the page keeps shown open', async ({ serve }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-passing-part-' ) );
		const { origin } = await serve(( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>
				body{margin:0;background:#fff}.launcher{position:fixed;right:20px;bottom:20px;display:flex;gap:10px}
				.launcher span{opacity:0;transition:opacity .2s}.launcher span.shown{opacity:1}#prompt{background:#123;color:#fff;padding:14px}
			</style><header><h1>Site</h1></header><main><p>Body copy.</p></main>
			<div class="launcher"><span id="prompt" class="prompt">Need help?</span><span id="badge" class="badge">Online</span><a href="/chat">Chat</a></div>
			<script>
				const part = id => document.getElementById(id).classList;
				setTimeout(() => { part('badge').add('shown'); part('prompt').add('shown'); setTimeout(() => part('prompt').remove('shown'), 5000); }, 1200);
			</script>` );
		});
		const url = `${ origin }/`;
		try {
			// Each reference cell reaches its measurement with the prompt open.
			const collector = createReferenceCollector( directory, url, [ url ], { prepareCapture: async cellPage => {
				await cellPage.waitForFunction( () => document.getElementById( 'prompt' )!.classList.contains( 'shown' ), undefined, { timeout: 10_000 } );
			} } );
			const captured = await captureScreenshots( { urls: [ url ], outputDir: directory, concurrency: 1, settleMs: 0, observeSource: collector.observe } );
			const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'default', summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, durationMs: captured.durationMs }, failures: [], discoveryDiagnostics: [] } );
			const manifest = JSON.parse( readFileSync( collector.finalize( receiptPath ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries.map( entry => entry.viewport ).sort( ( a, b ) => a - b ) ).toEqual( [ 390, 768, 1440 ] );
			for ( const entry of manifest.entries ) {
				expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
				const document = load( readReferenceArtifact( directory, entry.document! ).toString() );
				expect( document( '#prompt' ).attr( 'class' ) ).toBe( 'prompt' );
				expect( document( '#prompt' ).attr( 'style' ) ).toBeUndefined();
				expect( document( '#badge' ).attr( 'class' ) ).toBe( 'badge shown' );
				// The prompt's dark box is in neither frozen screenshot.
				for ( const artifact of [ entry.screenshot!, entry.fullPageScreenshot! ] ) {
					const { data } = PNG.sync.read( readReferenceArtifact( directory, artifact ) );
					let dark = 0;
					for ( let index = 0; index < data.length; index += 4 ) if ( data[ index ] === 0x11 && data[ index + 1 ] === 0x22 && data[ index + 2 ] === 0x33 ) dark++;
					expect( dark ).toBe( 0 );
				}
			}
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 120_000 );
	it( 'freezes each width from a fresh navigation instead of resize-history state', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-fresh-viewport-' ) );
		const { server } = await serve(( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>h1{font-size:33px}</style><h1>Neutral viewport pose</h1><script>
				if ( innerWidth === 768 ) document.documentElement.dataset.pose = 'fresh';
				addEventListener('resize', () => { if ( innerWidth === 768 ) { document.documentElement.dataset.pose = 'resized'; document.querySelector('h1').style.fontSize = '29px'; } });
			</script>` );
		});

		const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
		 const context = await newContext( { viewport: { width: 1440, height: 900 } } );
		try {
			const page = await context.newPage(); await page.goto( url ); await page.setViewportSize( { width: 768, height: 900 } );
			await page.waitForFunction( () => document.documentElement.dataset.pose === 'resized' );
			expect( await page.locator( 'h1' ).evaluate( element => getComputedStyle( element ).fontSize ) ).toBe( '29px' );
			const collector = createReferenceCollector( directory, url, [ url ], { cleanupPolicy: cleanupPolicy() } );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false } );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			const entry = manifest.entries.find( candidate => candidate.viewport === 768 )!;
			const observation = JSON.parse( readFileSync( join( directory, entry.observation!.path ), 'utf8' ) );
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( observation.typography ).toContainEqual( expect.objectContaining( { key: 'Neutral viewport pose', fontSize: 33 } ) );
			// The original capture page is not resized or otherwise changed by reference collection.
			expect( await page.locator( 'h1' ).evaluate( element => getComputedStyle( element ).fontSize ) ).toBe( '29px' );
		} finally {   rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );
	it( 'observes declared reference widths concurrently and preserves ordered artifacts', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-concurrent-widths-' ) );
		let arrivals = 0;
		const arrivalTimes: number[] = [];
		const { server: source } = await serve(( request, response ) => {
			if ( request.url !== '/' ) { response.writeHead( 404 ); response.end(); return; }
			arrivals++;
			arrivalTimes.push( Date.now() );
			const respond = () => { response.setHeader( 'content-type', 'text/html' ); response.end( '<meta name="viewport" content="width=device-width,initial-scale=1"><h1>Concurrent reference</h1>' ); };
			if ( arrivals >= 2 ) respond();
			else setTimeout( respond, 2_000 );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		try {
			const context = await newContext();
			const page = await context.newPage();
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 768, 1440 ] } );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( arrivals ).toBe( 2 );
			expect( arrivalTimes[ 1 ]! - arrivalTimes[ 0 ]! ).toBeLessThan( 1_500 );
			expect( manifest.entries.map( entry => entry.viewport ) ).toEqual( [ 768, 1440 ] );
			for ( const entry of manifest.entries ) {
				expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
				expect( entry.observation?.path ).toMatch( new RegExp( `-${ entry.viewport }\\.json$` ) );
				expect( entry.document?.path ).toMatch( new RegExp( `-${ entry.viewport }\\.html$` ) );
				expect( PNG.sync.read( readFileSync( join( directory, entry.screenshot!.path ) ) ).width ).toBe( entry.viewport );
			}
		} finally { await Promise.resolve();   rmSync( directory, { recursive: true, force: true } ); }
	}, 30_000 );
} );

it( 'uses unique normal/zoom roles before falling back to document order', () => {
	const normal = { key: 'product', contentHash: 'same', role: 'img:product/main:', x: 0, y: 0, width: 200, height: 200 };
	const zoom = { ...normal, role: 'img:product/dialog:zoom', width: 500, height: 500 };
	const candidate = [ { ...zoom, width: 200 }, { ...normal, width: 500 } ];
	expect( matchRenderedImages( [ normal, zoom ], candidate ).map( pair => pair.candidate.role ) ).toEqual( [ normal.role, zoom.role ] );
	expect( matchRenderedImages( [ { ...normal, role: undefined }, { ...zoom, role: undefined } ], candidate ).map( pair => pair.candidate ) ).toEqual( candidate );
} );

it( 'withdraws the phone reference cells of a route whose phone identity was sent to a separate mobile site', () => {
	const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
	const directory = mkdtempSync( join( parent, 'reference-withdraw-' ) );
	try {
		const collector = createReferenceCollector( directory, 'https://example.test/', [ 'https://example.test/' ] );
		collector.declare( 'https://example.test/', { id: 'desktop', width: 1440, height: 900 } );
		collector.declare( 'https://example.test/', { id: 'mobile', width: 390, height: 844 } );
		collector.withdraw( 'https://example.test/', 'mobile' );
		const receipt = join( directory, 'capture-receipt.json' );
		writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
		const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
		expect( manifest.scope.cells?.map( cell => `${ cell.profile }@${ cell.viewport }` ) ).toEqual( [ 'desktop@768', 'desktop@1440' ] );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
} );
