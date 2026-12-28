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
import { observeViewportEntrances, stampViewportEntrances } from '../viewport-entrances.js';
import { checkFidelity, observePage } from './check.js';
import { createReferenceCollector, digest, readFrozenObservation, readReferenceArtifact, type FidelityReference } from './reference.js';
import { matchRenderedImages } from './score.js';
import { checkImageGeometry } from './rendered-contract-checks.js';
import { waitForFonts } from '../screenshot/page-helpers.js';
import { squareFont } from './font-fixture.js';
import { attributedPixelRegionFailures } from './evidence.js';
import { useShortSourceDeadlines } from '../../../test/settle-windows.js';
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

	// One reference cell (~20s): a non-visible image never finishes its response,
	// so load cannot fire, but settled baseline evidence must still be admitted.
	it( 'freezes a ready DOM without waiting for load from non-critical media', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-slow-load-' ) );
		let imageRequested = false;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/slow.png' ) {
				imageRequested = true;
				response.writeHead( 200, { 'content-type': 'image/png' } );
				response.flushHeaders();
				return; // Deliberately never finish the body; fixture teardown closes it.
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><h1>Ready content</h1><img src="/slow.png" style="display:none"><script>window.loaded = false; addEventListener("load", () => { window.loaded = true; });</script>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			// No scope or initializer: exercise the direct navigation fallback.
			const collector = createReferenceCollector( directory, url, [ url ], {
				prepareCapture: async page => {
					expect( await page.evaluate( () => document.readyState ) ).toBe( 'interactive' );
					expect( await page.evaluate( () => ( window as unknown as { loaded: boolean } ).loaded ) ).toBe( false );
				},
			} );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( imageRequested ).toBe( true );
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( entry.readiness.mediaReady ).toBe( true );
			expect( entry.readiness.fontsReady ).toBe( true );
			expect( () => readFrozenObservation( directory, entry ) ).not.toThrow();
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 30_000 );

	// One reference cell (~5s): the capture page's preparation is read once and
	// handed to every width that re-prepares the document (#822).
	it( 'hands what the adapter prepared on the capture page to each reference cell', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-preparation-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><h1>Prepared once</h1>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const capturePage = await context.newPage();
			await capturePage.goto( url );
			await capturePage.evaluate( () => { document.body.dataset.prepared = 'capture'; } );
			const read: Page[] = [];
			const handed: unknown[] = [];
			const collector = createReferenceCollector( directory, url, [ url ], {
				readPreparation: async page => { read.push( page ); return page.evaluate( () => document.body.dataset.prepared ); },
				prepareCapture: async ( _cell, ctx ) => { handed.push( ctx.preparation ); },
			} );
			await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 768, 1440 ] } );
			expect( read ).toEqual( [ capturePage ] );
			expect( handed ).toEqual( [ 'capture', 'capture' ] );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	it( 'scrolls through again for a section the capture page has, and dismisses a banner that arrives with it', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-section-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			// The section mounts on a later visit to the bottom than one sweep makes, as one does whose runtime was still busy during the first.
			response.end( `<!doctype html><style>body{margin:0}article{height:2600px}</style><article><h1>Post</h1></article><section id="thread"></section><script>
				let visits = 0, away = true;
				addEventListener( 'scroll', () => {
					const bottom = scrollY > 1200;
					if ( bottom && away && ++visits === 3 ) {
						document.getElementById( 'thread' ).innerHTML = '<h2>Comments</h2>';
						document.body.insertAdjacentHTML( 'beforeend', '<div id="cookie-banner" role="dialog" aria-label="Cookie consent" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#fff">We use cookies on this site. <button>Accept</button></div>' );
					}
					away = ! bottom;
				} );
			</script>` );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const capturePage = await context.newPage();
			await capturePage.goto( url );
			await capturePage.evaluate( () => { document.getElementById( 'thread' )!.innerHTML = '<h2>Comments</h2>'; } );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			const frozen = readFileSync( join( directory, entry.document!.path ), 'utf8' );
			expect( frozen ).toContain( '<section id="thread"><h2>Comments</h2></section>' );
			expect( JSON.stringify( readFrozenObservation( directory, entry ) ) ).not.toContain( 'We use cookies' );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	it( 'loads the page again when a script that never arrived kept a section the capture page has from mounting', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-stalled-script-' ) );
		let scripts = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/app.js' ) {
				// The capture page gets it, the first reference load never does.
				if ( ++scripts !== 2 ) response.writeHead( 200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' } ).end( `document.getElementById( 'thread' ).innerHTML = '<h2>Comments</h2>';` );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><article><h1>Post</h1></article><section id="thread"></section><script async src="/app.js"></script>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const capturePage = await context.newPage();
			await capturePage.goto( url );
			await capturePage.getByText( 'Comments' ).waitFor();
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( scripts ).toBe( 3 );
			expect( readFileSync( join( directory, entry.document!.path ), 'utf8' ) ).toContain( '<section id="thread"><h2>Comments</h2></section>' );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 120_000 );

	it( 'dismisses a banner that mounts after the page is measured', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-banner-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			// Admission finishes this long animation once the measurement is taken, so the banner always mounts after it.
			response.end( `<!doctype html><style>body{margin:0}@keyframes drift{to{opacity:.9}}h1{animation:drift 600s}</style><h1>Post</h1><p>Body text</p><script>
				document.querySelector( 'h1' ).addEventListener( 'animationend', () => {
					document.body.insertAdjacentHTML( 'beforeend', '<div id="cookie-banner" role="dialog" aria-label="Cookie consent" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#fff">We use cookies on this site. <button>Accept</button></div>' );
				} );
			</script>` );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const capturePage = await context.newPage();
			await capturePage.goto( url );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			const banner = load( readFileSync( join( directory, entry.document!.path ), 'utf8' ) )( '#cookie-banner' );
			expect( banner.length ).toBe( 1 );
			expect( banner.attr( 'data-lib-dismissed-overlay' ) ).toContain( '"kind":"consent"' );
			expect( banner.attr( 'style' ) ).toContain( 'display: none' );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	it( 'leaves the platform post counters out of the frozen reference as capture does', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-counters-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><h1>Post</h1><div class="stats"></div><button>Like</button><script>addEventListener("load", () => { document.querySelector(".stats").innerHTML = "<span>87 views</span>"; });</script>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const collector = createReferenceCollector( directory, url, [ url ], { engagementStats: { provider: 'acme', selector: '.stats' } } );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			const frozen = readFileSync( join( directory, entry.document!.path ), 'utf8' );
			expect( frozen ).toContain( 'data-blocks-engine-capture-engagement-stats="acme"></div>' );
			expect( JSON.stringify( readFrozenObservation( directory, entry ) ) ).not.toContain( '87 views' );
			expect( frozen ).toContain( '<button>Like</button>' );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 30_000 );

	it( 'waits for a surface that reopened after the measurement to fade out before the screenshot', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-reclosed-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( `<!doctype html><style>body{margin:0;background:#fff}#top{position:fixed;left:0;top:0;width:100px;height:100px;background:#f00;opacity:0;visibility:hidden;transition:opacity .8s,visibility .8s}#top.shown{opacity:1;visibility:visible}</style><h1 style="margin-top:200px">Page</h1><div id="top" class="top"></div>
				<script>window.show = () => document.getElementById('top').classList.add('shown');</script>` );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const collector = createReferenceCollector( directory, url, [ url ], {
				prepareCapture: async page => {
					await page.evaluate( () => {
						const top = document.getElementById( 'top' )!, show = ( window as unknown as { show: () => void } ).show;
						// Opens before the measurement, and again once that closed it.
						let closed = false;
						new MutationObserver( () => { if ( ! closed && ! top.classList.contains( 'shown' ) ) { closed = true; show(); } } ).observe( top, { attributes: true } );
						show();
					} );
					await page.waitForTimeout( 1000 );
				},
			} );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( entry.readiness.diagnostics ).toContain( 'source surface opened after load closed as exported: #top' );
			const image = PNG.sync.read( readFileSync( join( directory, entry.screenshot!.path ) ) );
			const at = ( 50 * image.width + 50 ) * 4;
			expect( [ ...image.data.subarray( at, at + 3 ) ] ).toEqual( [ 255, 255, 255 ] );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 30_000 );

	it( 'returns within the inline reference budget and closes a stalled reference context', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-budget-' ) );
		let scriptRequested = false;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/stall.js' ) {
				scriptRequested = true;
				response.writeHead( 200, { 'content-type': 'text/javascript' } );
				response.flushHeaders();
				return; // Never release the parser to finish navigation.
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><script src="/stall.js"></script><h1>Stalled navigation</h1>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const page = await context.newPage();
			const browser = context.browser()!;
			const contextsBefore = browser.contexts();
			const collector = createReferenceCollector( directory, url, [ url ] );
			const budgetMs = 3_000;
			const start = performance.now();
			const stderr = vi.spyOn( process.stderr, 'write' );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, budgetMs );
			expect( performance.now() - start ).toBeLessThan( budgetMs );
			const line = stderr.mock.calls.map( ( [ text ] ) => String( text ) ).find( text => text.startsWith( '[timing] reference-views ' ) )!;
			stderr.mockRestore();
			// The stopped view names the step that held it.
			const [ view ] = JSON.parse( line.slice( '[timing] reference-views '.length ) ).views;
			expect( view ).toMatchObject( { width: 1440, ready: false, retries: [] } );
			expect( view.steps.navigate ).toBeGreaterThan( view.ms / 2 );
			expect( scriptRequested ).toBe( true );
			expect( browser.contexts() ).toEqual( contextsBefore );
			expect( context.pages() ).toEqual( [ page ] );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries ).toMatchObject( [ {
				sourceUrl: url, viewport: 1440, readiness: { ready: false, reasons: [ 'reference observation exceeded its budget' ] },
			} ] );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 10_000 );

	// A script that stalls until released stands in for a machine too busy to load the page in time.
	for ( const { name, released, readiness } of [
		{ name: 'recovers', released: true, readiness: { ready: true, reasons: [] } },
		{ name: 'still reports', released: false, readiness: { ready: false, reasons: [ 'reference observation exceeded its budget' ] } },
	] ) it( `${ name } a cell that ran out of time when it is observed again after the browser pass`, async ({ serve, newPage }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-' ) );
		let stalled = true;
		let documents = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/slow.js' ) {
				if ( ! stalled ) response.writeHead( 200, { 'content-type': 'text/javascript' } ).end( '' );
				return;
			}
			documents++;
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><h1>Reference content</h1><script src="/slow.js"></script>' );
		} );
		try {
			const url = `${ origin }/`;
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ] } );
			await collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 3_000 );
			stalled = ! released;
			await collector.reobserveUnready( Date.now() + ( released ? 60_000 : 4_000 ) );
			const observed = documents;
			// One late retry, not a loop.
			if ( released ) {
				await collector.reobserveUnready();
				expect( documents ).toBe( observed );
			}
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries ).toMatchObject( [ { sourceUrl: url, viewport: 1440, readiness } ] );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	it( 'loads a lazy image that a section brings in after the page was scrolled through', async ({ serve, newPage }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-lazy-' ) );
		const image = PNG.sync.write( new PNG( { width: 100, height: 100 } ) );
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/late.png' ) { response.writeHead( 200, { 'content-type': 'image/png' } ).end( image ); return; }
			response.writeHead( 200, { 'content-type': 'text/html' } );
			// The section mounts far below the viewport while the page's images are being checked.
			response.end( `<!doctype html><h1>Reference content</h1><div style="height:9000px"></div><main></main><script>
				let scrolled = false;
				addEventListener( 'scroll', () => {
					if ( scrollY > 1000 ) scrolled = true;
					if ( scrolled && scrollY === 0 && ! document.querySelector( 'img' ) ) document.querySelector( 'main' ).innerHTML = '<img loading="lazy" src="/late.png" width="200" height="200">';
				} );
			</script>` );
		} );
		try {
			const url = `${ origin }/`;
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ] } );
			await collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 60_000 );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const [ entry ] = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries;
			expect( entry.readiness ).toMatchObject( { ready: true, reasons: [], mediaReady: true } );
			expect( readFileSync( join( directory, entry.document!.path ), 'utf8' ) ).toMatch( /<img[^>]*loading="lazy"/ );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	for ( const { name, finishes, loads } of [
		{ name: 'loads the page again when an embed is still loading', finishes: true, loads: 2 },
		{ name: 'accepts an embed that keeps its loading notice in every load', finishes: false, loads: 2 },
	] ) it( name, async ( { serve, newPage } ) => {
		useShortSourceDeadlines();
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-stalled-embed-' ) );
		let embeds = 0;
		const { origin } = await serve( ( request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			if ( request.url !== '/embed' ) { response.end( '<!doctype html><h1>Reference content</h1><iframe src="/embed" width="600" height="300"></iframe>' ); return; }
			embeds++;
			response.end( finishes && embeds > 1 ? '<body style="margin:0;background:#0f0">' : '<body style="margin:0;background:#f00"><p class="loading">Loading models</p>' );
		} );
		try {
			const url = `${ origin }/`;
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ] } );
			await collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 90_000 );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const [ entry ] = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries;
			expect( entry.readiness ).toMatchObject( { ready: true, reasons: [] } );
			expect( embeds ).toBe( loads );
			const shot = PNG.sync.read( readFileSync( join( directory, entry.screenshot!.path ) ) );
			const at = ( 200 * shot.width + 300 ) * 4;
			expect( [ ...shot.data.subarray( at, at + 3 ) ] ).toEqual( finishes ? [ 0, 255, 0 ] : [ 255, 0, 0 ] );
			expect( ( entry.readiness.diagnostics ?? [] ).filter( line => line.includes( 'embed still loading' ) ) ).toHaveLength( finishes ? 0 : 1 );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 120_000 );

	for ( const { name, finishes, loads, unfinished } of [
		{ name: 'loads the page again when a platform widget did not finish', finishes: ( load: number ) => load > 1, loads: 2, unfinished: 0 },
		{ name: 'accepts a platform widget a second load did not finish either', finishes: () => false, loads: 2, unfinished: 1 },
	] ) it( name, async ( { serve, newPage } ) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-unfinished-' ) );
		let observing = false;
		let scripts = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url !== '/widget.js' ) {
				response.writeHead( 200, { 'content-type': 'text/html' } );
				response.end( '<!doctype html><h1>Reference content</h1><p id="widget" data-loading>&nbsp;</p><script src="/widget.js"></script>' );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' } );
			response.end( ! observing || finishes( ++scripts ) ? `document.getElementById( 'widget' ).outerHTML = '<p id="widget">Widget content</p>'` : '' );
		} );
		try {
			const url = `${ origin }/`;
			const page = await newPage();
			await page.goto( url );
			observing = true;
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ], prepareCapture: async ( prepared, ctx ) => {
				if ( await prepared.locator( '#widget[data-loading]' ).count() ) ctx.unfinished?.( 'Example widget' );
			} } );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 90_000 );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const [ entry ] = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries;
			expect( scripts ).toBe( loads );
			expect( ( entry.readiness.diagnostics ?? [] ).filter( line => line.includes( 'source widget still loading' ) ) ).toHaveLength( unfinished );
			expect( entry.readiness ).toMatchObject( { ready: true, reasons: [] } );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 120_000 );

	// The source's own script plays the card's held entrance. A load on which that script fails
	// leaves the card at its first frame, with nothing to say when it should play.
	const entranceRuntime = `new IntersectionObserver( ( entries, observer ) => entries.forEach( ( { isIntersecting, target } ) => {
		if ( ! isIntersecting ) return;
		observer.unobserve( target );
		target.getAnimations().forEach( animation => { animation.play(); animation.finished.then( () => target.setAttribute( 'data-entered', '' ) ); } );
	} ), { threshold: [ 0.15 ] } ).observe( document.getElementById( 'card' ) );`;
	for ( const { name, plays, captured, loads, held } of [
		{ name: 'loads the page again when nothing plays its entrances', plays: ( load: number ) => load > 1, captured: true, loads: 2, held: 0 },
		{ name: 'accepts entrances nothing plays on a second load', plays: () => false, captured: true, loads: 2, held: 1 },
		{ name: 'does not repeat a load when capture saw the source hold its entrances', plays: () => false, captured: false, loads: 1, held: 0 },
	] ) it( name, async ( { serve, newPage } ) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-unwatched-' ) );
		const html = `<!doctype html><style>@keyframes rise{from{opacity:0}to{opacity:1}}#card:not([data-entered]){animation:rise 50ms linear backwards paused}</style>
			<h1>Reference content</h1><div id="card" style="height:200px">Card</div><script src="/runtime.js"></script>`;
		let observing = false;
		let scripts = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url !== '/runtime.js' ) { response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( html ); return; }
			response.writeHead( 200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' } );
			response.end( ( observing ? plays( ++scripts ) : captured ) ? entranceRuntime : '' );
		} );
		try {
			const url = `${ origin }/`;
			const page = await newPage();
			await page.addInitScript( observeViewportEntrances );
			await page.goto( url );
			if ( captured ) await page.waitForSelector( '#card[data-entered]' );
			observing = true;
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ] } );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 90_000 );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const [ entry ] = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries;
			expect( entry.readiness ).toMatchObject( { ready: true, reasons: [] } );
			expect( scripts ).toBe( loads );
			expect( ( entry.readiness.diagnostics ?? [] ).filter( line => line.includes( 'nothing plays them' ) ) ).toHaveLength( held );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 120_000 );

	// Three views in parallel, then two late ones in turn (~80s): each waits out the 10s image bound at least once.
	it( 'observes a cell again after the browser pass when an image request stalled, but not when the source answered with an error', async ({ serve, newPage }) => {
		useShortSourceDeadlines();
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-image-' ) );
		const image = PNG.sync.write( new PNG( { width: 100, height: 100 } ) );
		const requests = new Map<string, number>();
		const { origin } = await serve( ( request, response ) => {
			const [ , name, file ] = request.url!.split( '/' );
			// Observation also fetches image bytes itself; only element requests count.
			if ( file && request.headers[ 'sec-fetch-dest' ] !== 'image' ) { response.writeHead( 200, { 'content-type': 'image/png' } ).end( image ); return; }
			const count = ( requests.get( request.url! ) ?? 0 ) + 1;
			requests.set( request.url!, count );
			if ( ! file ) {
				response.writeHead( 200, { 'content-type': 'text/html' } );
				response.end( `<!doctype html><h1>Reference content</h1>${ [ 'silent', 'partial' ].map( file => `<img src="/${ name }/${ file }.png" width="200" height="200">` ).join( '' ) }${ name === 'error' ? '' : `<img src="/${ name }/unused.png" srcset="/${ name }/silent.png?small 500w, /${ name }/silent.png?large 3000w" sizes="100vw" width="200" height="200">` }` );
			} else if ( name === 'error' && file === 'silent.png' ) response.writeHead( 503 ).end();
			else if ( name === 'always' || ( name === 'once' && count === 1 ) ) {
				// One request gets nothing at all, its neighbour only headers.
				if ( file === 'partial.png' ) { response.writeHead( 200, { 'content-type': 'image/png', 'content-length': String( image.length ) } ); response.flushHeaders(); }
			} else response.writeHead( 200, { 'content-type': 'image/png' } ).end( image );
		} );
		try {
			const names = [ 'once', 'always', 'error' ];
			const urls = names.map( name => `${ origin }/${ name }` );
			const collector = createReferenceCollector( directory, urls[ 0 ], urls, { trustedOrigins: [ origin ] } );
			await Promise.all( urls.map( async url => collector.observe( await newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 60_000 ) ) );
			await collector.reobserveUnready();
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			const entry = ( name: string ) => manifest.entries.find( item => item.sourceUrl === `${ origin }/${ name }` )!;
			expect( entry( 'once' ).readiness ).toMatchObject( { ready: true, reasons: [], mediaReady: true } );
			expect( () => readFrozenObservation( directory, entry( 'once' ) ) ).not.toThrow();
			for ( const name of [ 'always', 'error' ] ) expect( entry( name ).readiness, name ).toMatchObject( { ready: false, reasons: [ 'source images pending or failed' ], mediaReady: false } );
			expect( entry( 'always' ).readiness.diagnostics ).toEqual( [
				expect.stringMatching( /^source image unanswered after \d+s: .*\/always\/silent\.png$/ ), expect.stringMatching( /^source image still downloading after \d+s: .*\/always\/partial\.png$/ ),
				expect.stringMatching( /^source image unanswered after \d+s: .*\/always\/unused\.png$/ ),
			] );
			// One late observation at most, and none for an image the source refused.
			expect( names.map( name => requests.get( `/${ name }` ) ) ).toEqual( [ 2, 2, 1 ] );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 180_000 );

	it( 'exports the entrance startup pose of a cell observed again after its document was saved', async ({ serve, newPage }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-entrance-' ) );
		let stalled = false;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/slow.js' ) {
				if ( ! stalled ) response.writeHead( 200, { 'content-type': 'text/javascript' } ).end( '' );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( `<!doctype html><style>#entrance:not([data-state=done]){animation:reveal 100ms linear backwards paused}@keyframes reveal{from{opacity:0}to{opacity:1}}</style>
				<section id="entrance">Entrance</section><script src="/slow.js"></script><script>
				new IntersectionObserver(([entry])=>{if(entry.isIntersecting)for(const effect of entry.target.getAnimations()){effect.play();effect.finished.then(()=>{entry.target.dataset.state='done'})}},{threshold:.5}).observe(document.getElementById('entrance'));
				</script>` );
		} );
		try {
			const url = `${ origin }/`;
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			await page.addInitScript( observeViewportEntrances );
			await page.goto( url );
			await page.waitForSelector( '[data-state=done]' );
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ] } );
			stalled = true;
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 390, 1440 ] }, undefined, 2_000 );
			await stampViewportEntrances( page );
			mkdirSync( join( directory, 'html' ) );
			writeFileSync( join( directory, 'html/homepage.html' ), await page.content() );
			mkdirSync( join( directory, 'screenshots' ) );
			writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ url ]: { html: 'html/homepage.html' } } } ) );
			stalled = false;
			await collector.reobserveUnready();
			exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'generic', summary: {}, failures: [] } );
			const entrance = load( readFileSync( join( directory, 'website/index.html' ), 'utf8' ) )( '#entrance' ).attr( 'data-blocks-engine-capture-viewport-entrance' );
			const { startupContexts } = JSON.parse( entrance! ) as { startupContexts: { width: number }[] };
			expect( startupContexts.map( pose => pose.width ).sort( ( a, b ) => a - b ) ).toEqual( [ 390, 1440 ] );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	it( 'freezes every inline width without overlapping reference pages in a 4 GB sandbox', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-serial-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><h1>Reference content</h1>' );
		} );
		const context = await newContext();
		const limit = vi.spyOn( process, 'constrainedMemory' ).mockReturnValue( 3_996_811_264 );
		try {
			const page = await context.newPage();
			const browser = context.browser()!;
			const url = `${ origin }/`;
			const openPages: number[] = [];
			const collector = createReferenceCollector( directory, url, [ url ], {
				initializePage: async () => { openPages.push( browser.contexts().flatMap( context => context.pages() ).length ); },
			} );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 768, 1440 ] }, undefined, 30_000 );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( manifest.entries ).toMatchObject( [
				{ viewport: 768, readiness: { ready: true } },
				{ viewport: 1440, readiness: { ready: true } },
			] );
			expect( openPages ).toEqual( [ 2, 2 ] );
			expect( browser.contexts() ).toEqual( [ context ] );
		} finally {
			limit.mockRestore();
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 40_000 );

	// About 5 seconds: one cell whose first render loses its stylesheet (#2258).
	it( 'observes a cell again rather than freezing a render whose linked stylesheet failed', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-stylesheet-' ) );
		let sheetRequests = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/site.css' ) {
				const fails = sheetRequests++ === 0;
				response.writeHead( fails ? 503 : 200, { 'content-type': 'text/css', 'cache-control': 'no-store' } );
				response.end( fails ? 'Unavailable' : 'h1{font-size:48px;font-family:monospace}' );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><link rel="stylesheet" href="/site.css"><h1>Styled heading</h1>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const { entries } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( entries ).toHaveLength( 1 );
			expect( entries[ 0 ]!.readiness.ready, entries[ 0 ]!.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( sheetRequests ).toBeGreaterThan( 1 );
			const { observation } = readFrozenObservation( directory, entries[ 0 ]! );
			expect( observation.typography?.find( text => text.key.startsWith( 'Styled' ) ) ).toMatchObject( { fontSize: 48 } );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );

	// About 5 seconds: one reference cell and one offline replay.
	it( 'proves a settled HTTP-broken source image and reports its URL and status', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-source-broken-' ) );
		// A second origin answers with an HTML error page: Opaque Response Blocking
		// drops it, so the page sees only a failed request, never the 404.
		const { origin: photoOrigin } = await serve( ( _request, response ) => {
			response.writeHead( 404, { 'content-type': 'text/html' } ); response.end( '<!doctype html><title>Not found</title><p>Not found</p>' );
		} );
		const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><main><h1>Community notice</h1><p>Normal content alongside an unavailable photograph.</p><img src="/missing.png" style="display:block;width:200px;height:200px" alt="Unavailable photograph"><img src="${ photoOrigin }/remote.jpg" style="display:block;width:200px;height:200px" alt="Unavailable remote photograph"></main>`;
		const { server: source } = await serve(( request, response ) => {
			if ( request.url === '/missing.png' ) { response.writeHead( 404 ); response.end(); return; }
			response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( html );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		const context = await newContext();
		try {
			mkdirSync( join( directory, 'website' ) );
			// The copy keeps both images broken without requesting the second origin.
			writeFileSync( join( directory, 'website', 'index.html' ), html.replace( `${ photoOrigin }/remote.jpg`, 'remote.jpg' ) );
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			const report = await checkFidelity( { directory, stage: 'capture', widths: [ 1440 ] } );
			expect( report.pending ).toEqual( [] );
			expect( report.status ).toBe( 'proven' );
			expect( report ).toHaveProperty( 'sourceBrokenImages', [
				{ sourceUrl: url, profile: 'desktop', viewport: 1440, state: 'baseline', url: `${ url }missing.png`, status: 404 },
				{ sourceUrl: url, profile: 'desktop', viewport: 1440, state: 'baseline', url: `${ photoOrigin }/remote.jpg`, status: 404 },
			] );
		} finally {
			await context.close();

			rmSync( directory, { recursive: true, force: true } );
		}
	}, 45_000 );
	it( 'ignores unreachable lazy marquee images and src-less tiles but rejects and names a visible broken image', async ({ serve, newPage }) => {
		useShortSourceDeadlines();
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-clipped-images-' ) );
		const image = PNG.sync.write( new PNG( { width: 100, height: 100 } ) );
		const html = `<meta name="viewport" content="width=device-width,initial-scale=1"><title>Marquee</title>
			<style>.track{overflow:hidden;width:100%}.row{display:flex;width:max-content}.row img{width:500px;height:500px;flex:none}</style>
			<main><h1>Marquee</h1><div class="track"><div class="row">
			${ Array.from( { length: 14 }, ( _, i ) => `<img src="/image-${ i }.png" ${ i >= 4 ? 'loading="lazy"' : '' } alt="">` ).join( '' ) }
			</div></div><img alt="Category without an image" style="display:block;width:230px;height:153px">
			<img src="/outside.png" loading="lazy" style="position:absolute;left:-10000px;top:0;width:500px;height:500px" alt=""></main>`;
		const { server: source } = await serve(( request, response ) => {
			response.setHeader( 'content-type', request.url?.endsWith( '.png' ) ? 'image/png' : 'text/html' );
			response.end( request.url?.endsWith( '.png' ) ? image : html );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		const page = await newPage();
		try {
			const collect = async ( broken: boolean ) => {
				const collector = createReferenceCollector( directory, url, [ url ], { prepareCapture: async cell => {
					if ( broken ) await cell.evaluate( () => { document.images[ 0 ].src = 'data:image/png,broken'; } );
				} } );
				await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				return ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			};
			const clipped = await collect( false );
			// Prove this fixture still has unfetched, full-size lazy duplicates.
			expect( await page.evaluate( () => [ ...document.images ].some( image => ! image.complete && image.getBoundingClientRect().left > innerWidth ) ) ).toBe( true );
			expect( await page.evaluate( () => document.images[ document.images.length - 1 ].complete ) ).toBe( false );
			expect( clipped.readiness.mediaReady ).toBe( true );
			expect( () => readFrozenObservation( directory, clipped ) ).not.toThrow();
			const broken = await collect( true );
			expect( broken.readiness.mediaReady ).toBe( false );
			expect( broken.readiness.reasons ).toContain( 'source images pending or failed' );
			expect( broken.readiness.diagnostics ).toContain( 'source image pending or failed: data:image/png,broken' );
		} finally {
			await page.close();

			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );
	// Quick/slow/streaming swaps settle; network, retryable and stalled cells reach the readiness bound.
	it( 'settles scripted image rendition swaps, including ones slower than the capture wait or still streaming past it, without accepting failed or stalled images', async ({ serve, newContext }) => {
		useShortSourceDeadlines();
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-image-swap-' ) );
		const image = PNG.sync.write( new PNG( { width: 100, height: 100 } ) );
		const initial = `data:image/png;base64,${ image.toString( 'base64' ) }`;
		const html = `<meta name="viewport" content="width=device-width,initial-scale=1"><h1>Rendition swap</h1>
			<img width="200" height="200" src="${ initial }">
			<script>window.swapRendition = path => { document.images[0].src = path; };</script>`;
		const served: string[] = [];
		const { server: source } = await serve(( request, response ) => {
			if ( request.url === '/stalled.png' ) return;
			if ( request.url === '/failed.png' ) { request.socket.destroy(); return; }
			if ( request.url === '/retry.png' ) { response.writeHead( 429 ); response.end(); return; }
			if ( request.url === '/streaming.png' && request.headers[ 'sec-fetch-dest' ] === 'image' ) {
				// A large image on a slow origin: headers now, body past the base window.
				response.writeHead( 200, { 'content-type': 'image/png', 'content-length': String( image.length ) } );
				response.write( image.subarray( 0, 8 ) );
				setTimeout( () => { served.push( request.url! ); response.end( image.subarray( 8 ) ); }, 7_000 );
				return;
			}
			if ( request.url === '/streaming.png' ) { response.writeHead( 200, { 'content-type': 'image/png' } ); response.end( image ); return; }
			if ( request.url === '/rendition.png' || request.url === '/slow.png' ) {
				// Observation's independent pixel-hash fetch must not accidentally
				// settle the element request: only the image rendition is delayed.
				setTimeout( () => { served.push( request.url! ); response.writeHead( 200, { 'content-type': 'image/png' } ); response.end( image ); }, request.headers[ 'sec-fetch-dest' ] !== 'image' ? 0 : request.url === '/slow.png' ? 2_000 : 300 );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( html );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		const context = await newContext();
		const page = await context.newPage();
		try {
			for ( const rendition of [ 'rendition', 'slow', 'streaming', 'failed', 'retry', 'stalled' ] ) {
				const collector = createReferenceCollector( directory, url, [ url ], {
					routeScope: { origin: new URL( url ).origin, pathPrefixes: [ '/' ] },
					prepareCapture: async cell => {
						expect( await cell.evaluate( () => document.images[ 0 ].complete && document.images[ 0 ].naturalWidth > 0 ) ).toBe( true );
						await cell.evaluate( path => ( window as unknown as { swapRendition: ( path: string ) => void } ).swapRendition( path ), `/${ rendition }.png` );
					},
				} );
				await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
				const settles = rendition === 'rendition' || rendition === 'slow' || rendition === 'streaming';
				expect( entry.readiness.mediaReady ).toBe( settles );
				if ( settles ) {
					expect( served ).toContain( `/${ rendition }.png` );
					expect( () => readFrozenObservation( directory, entry ) ).not.toThrow();
				} else {
					expect( () => readFrozenObservation( directory, entry ) ).toThrow( 'source images pending or failed' );
				}
			}
		} finally {
			await context.close();

			rmSync( directory, { recursive: true, force: true } );
		}
	}, 150_000 );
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
	it( 'settles unused local fallback stacks at each frozen viewport', async ({ newPage }) => {
		const parent = join(process.cwd(), '.tmp-test'); mkdirSync(parent, { recursive: true });
		const directory = mkdtempSync(join(parent, 'reference-fonts-'));
		 const page = await newPage({ viewport: { width: 1440, height: 900 } });
		const url = 'http://fixture.invalid/';
		try {
			await page.route(url, route => route.fulfill({ contentType: 'text/html', body: `<style>
				@font-face{font-family:Primary;src:local("Arial"),local("Liberation Sans"),local("DejaVu Sans")}
				@font-face{font-family:"Local Fallback";src:local("Arial"),local("Liberation Sans"),local("DejaVu Sans")}
				@font-face{font-family:"Wide Fallback";src:local("Arial"),local("Liberation Sans"),local("DejaVu Sans")}
				@font-face{font-family:Unused;src:local("No Such Unpainted Font 505")}
				h1{font:normal 500 36px Primary,"Local Fallback",sans-serif}
				@media(min-width:1000px){h1{font-family:Primary,"Wide Fallback",sans-serif}}
				</style><h1>Neutral painted heading</h1><p hidden style="font-family:Unused">Hidden text</p>` }));
			await page.goto(url); await page.evaluate(() => document.fonts.ready);
			await applySourceCleanup(page, cleanupPolicy());
			expect(await page.evaluate(() => document.fonts.check('500 36px Primary'))).toBe(true);
			expect(await page.evaluate(() => document.fonts.check('500 36px Primary,"Wide Fallback",sans-serif'))).toBe(false);
			const collector = createReferenceCollector(directory, url, [url]);
			await collector.observe(page, url, 'desktop', [], { isMobile: false, hasTouch: false });
			await collector.observe(page, url, 'mobile', [], { isMobile: false, hasTouch: false });
			const receipt = join(directory, 'receipt.json'); writeFileSync(receipt, JSON.stringify({ routes: [] }));
			const manifest = JSON.parse(readFileSync(collector.finalize(receipt), 'utf8')) as FidelityReference;
			expect(manifest.entries.map(entry => entry.viewport)).toEqual([768, 1440, 390]);
			for (const entry of manifest.entries) {
				expect(entry.readiness.fontsReady, entry.readiness.reasons.join(', ')).toBe(true);
				expect(entry.readiness.ready, entry.readiness.reasons.join(', ')).toBe(true);
				const observation = JSON.parse(readFileSync(join(directory, entry.observation!.path), 'utf8'));
				expect(observation.typography).toEqual([expect.objectContaining({ key: 'Neutral painted heading', loaded: true })]);
				expect(PNG.sync.read(readFileSync(join(directory, entry.screenshot!.path))).width).toBe(entry.viewport);
			}
			expect(await page.evaluate(() => [...document.fonts].find(font => font.family === 'Unused')?.status)).toBe('unloaded');
		} finally { rmSync(directory, { recursive: true, force: true }); }
	}, 60_000);

	it( 'records primary-face readiness from each document independently of fallbacks', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.route('http://fixture.invalid/primary.ttf', route => route.fulfill({ contentType: 'font/ttf', body: squareFont }));
			await page.route('http://fixture.invalid/failed.ttf', route => route.fulfill({ status: 404, body: '' }));
			// A local()-only metric fallback absent from the host names a host font,
			// not a source asset; the text includes a glyph outside the primary face.
			const absent = 'local("No Such Neutral Font 1646")';
			for (const [primary, fallback, loaded, primaryLoaded] of [
				['primary.ttf', 'failed.ttf', false, true],
				['failed.ttf', 'primary.ttf', false, false],
				['primary.ttf', 'primary.ttf', true, true],
				['primary.ttf', absent, true, true],
				['failed.ttf', absent, false, false],
			] as const) {
				const source = (file: string) => file.startsWith('local(') ? file : `url("http://fixture.invalid/${file}")`;
				await page.setContent(`<style>
					@font-face{font-family:"Example, Display";src:${source(primary)}}
					@font-face{font-family:Fallback;src:${source(fallback)}}
					h1{font:40px "Example, Display",Fallback,sans-serif}
					</style><h1>MMMM ☎</h1>`);
				const observation = await observePage(page, 'about:blank', 1280, 0, null, undefined, undefined, true);
				expect(observation.typography![0], `${primary} + ${fallback}`).toMatchObject({ loaded, primaryLoaded });
			}
		} finally { await page.close(); }
	}, 30_000);

	it( 'waits for a delayed declared stack before baseline screenshot and measurement', async ({ newPage }) => {
		 const page = await newPage();
		let requests = 0;
		{
			await page.route('http://fixture.invalid/delayed.ttf', async route => {
				requests++; await new Promise(resolve => setTimeout(resolve, 200));
				await route.fulfill({ contentType: 'font/ttf', body: squareFont });
			});
			await page.setContent('<style>@font-face{font-family:Delayed;src:url("http://fixture.invalid/delayed.ttf");font-display:swap}h1{font:40px sans-serif,Delayed}</style><h1>MMMM</h1>');
			await page.evaluate(() => document.fonts.ready);
			expect(requests).toBe(0); // Layout uses the generic family; the stack check still needs Delayed.
			const observation = await observePage(page, 'about:blank', 1280, 0, null, undefined, async () => {
				expect(await page.evaluate(() => [...document.fonts].map(font => font.status))).toEqual(['loaded']);
				await page.screenshot();
			}, true);
			expect(requests).toBe(1);
			expect(observation.typography![0]!.loaded).toBe(true);
			// The same loaded face becomes primary after resize: measure actual glyph advances.
			await page.addStyleTag({ content: '@media(max-width:600px){h1{font-family:Delayed,sans-serif}}' });
			await page.setViewportSize({ width: 390, height: 900 });
			const mobile = await observePage(page, 'about:blank', 390, 0, null, undefined, undefined, true);
			expect(mobile.typography![0]).toMatchObject({ loaded: true, advance: 160 });
		}
	}, 30_000);

	it( 'settles a stack introduced by scroll restoration before baseline screenshot', async ({ newPage }) => {
		 const page = await newPage();
		{
			await page.setContent(`<style>@font-face{font-family:Restored;src:local("Arial"),local("Liberation Sans"),local("DejaVu Sans")}p{font:20px sans-serif}</style>
				<p>Restored painted text</p><script>addEventListener('scroll',()=>{document.querySelector('p').style.fontFamily='sans-serif,Restored';},{once:true});</script>`);
			const observation = await observePage(page, 'about:blank', 1280, 0, null, undefined, async () => {
				expect(await page.evaluate(() => document.fonts.check('20px sans-serif,Restored'))).toBe(true);
				await page.screenshot();
			}, true);
			expect(observation.typography![0]).toMatchObject({ fontFamily: 'sans-serif, Restored', loaded: true });
		}
	}, 30_000);
	it( 'keeps frozen baseline pose untouched while retaining the explicit scroll probe for drift', async ({ newPage }) => {
		 const page = await newPage( { viewport: { width: 768, height: 700 } } );
		{
			await page.setContent( `<style>header{height:100px}header.compact{height:60px}</style><header>Header</header><main style="height:2400px">Baseline content</main>
				<script>addEventListener('scroll',()=>document.querySelector('header').classList.add('compact'),{once:true})</script>` );
			await observePage( page, 'about:blank', 768, 0, 'http://fixture.invalid', undefined, undefined, true, true );
			expect( await page.locator( 'header' ).evaluate( element => getComputedStyle( element ).height ) ).toBe( '100px' );
			await observePage( page, 'about:blank', 768, 0, 'http://fixture.invalid', undefined, undefined, true );
			expect( await page.evaluate( () => scrollY ) ).toBe( 0 );
			expect( await page.locator( 'header' ).evaluate( element => getComputedStyle( element ).height ) ).toBe( '60px' );
		}
	}, 30_000 );

	it( 'keeps failed and unavailable fonts unready and bounds a pending font', async ({ newPage }) => {
		const parent = join(process.cwd(), '.tmp-test'); mkdirSync(parent, { recursive: true });
		const directory = mkdtempSync(join(parent, 'reference-failed-fonts-'));
		 const page = await newPage();
		try {
			await page.route('http://fixture.invalid/failed.ttf', route => route.fulfill({ status: 404, body: '' }));
			await page.setContent('<style>@font-face{font-family:Failed;src:url("http://fixture.invalid/failed.ttf")}@font-face{font-family:Unavailable;src:local("No Such Neutral Font 505")}p{font:20px Failed,Unavailable,sans-serif}</style><p>Still painted with fallback</p>');
			const observation = await observePage(page, 'about:blank', 1280, 0, null, undefined, undefined, true);
			expect(observation.typography![0]!.loaded).toBe(false);
			expect(await page.evaluate(() => [...document.fonts].map(font => font.status))).toEqual(['error', 'error']);
			await applySourceCleanup(page, cleanupPolicy());
			const collector = createReferenceCollector(directory, 'about:blank', ['about:blank']);
			await collector.observe(page, 'about:blank', 'desktop', [], { isMobile: false, hasTouch: false });
			const receipt = join(directory, 'receipt.json'); writeFileSync(receipt, JSON.stringify({ routes: [] }));
			const manifest = JSON.parse(readFileSync(collector.finalize(receipt), 'utf8')) as FidelityReference;
			expect(manifest.entries.every(entry => !entry.readiness.ready && entry.readiness.fontsReady === false && entry.readiness.reasons.includes('source fonts pending or failed'))).toBe(true);
			await page.route('http://fixture.invalid/pending.ttf', () => {});
			await page.setContent('<style>@font-face{font-family:Pending;src:url("http://fixture.invalid/pending.ttf");font-display:swap}p{font:20px sans-serif,Pending}</style><p>Pending fallback</p>');
			const started = Date.now(); await waitForFonts(page, 100);
			expect(Date.now() - started).toBeLessThan(2_000);
			expect(await page.evaluate(() => [...document.fonts].map(font => font.status))).toEqual(['loading']);
			expect(await page.evaluate(() => document.fonts.check('20px sans-serif,Pending'))).toBe(false);
		} finally { rmSync(directory, { recursive: true, force: true }); }
	}, 30_000);
	// Five served routes, one desktop cell each (~10s).
	it( 'records a face whose every source 404s as a source limit and keeps a 5xx face unready', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-broken-fonts-' ) );
		// A second origin without CORS headers: Chromium reports only a CORS
		// failure for its fonts, never a response the page can observe.
		const { origin: fontOrigin } = await serve( ( request, response ) => {
			if ( request.url === '/unreadable.woff2' ) { response.writeHead( 200, { 'content-type': 'font/woff2' } ); response.end( 'font' ); return; }
			// A sheet on the font origin: the page cannot read its rules.
			if ( request.url === '/faces.css' ) { response.writeHead( 200, { 'content-type': 'text/css' } ); response.end( '@font-face{font-family:Remote;src:url(fonts/remote.woff2) format("woff2");font-weight:700}h1,p{font:700 20px Remote,sans-serif}' ); return; }
			response.writeHead( request.url === '/unavailable.woff2' ? 503 : 404 ); response.end();
		} );
		const { origin } = await serve( ( request, response ) => {
			const path = request.url ?? '/';
			if ( path.startsWith( '/files/theme/fonts/' ) ) {
				response.writeHead( path.includes( 'Unavailable' ) ? 503 : 404 ); response.end(); return;
			}
			if ( path === '/files/cross_origin.css' ) {
				response.writeHead( 200, { 'content-type': 'text/css' } );
				response.end( `@font-face{font-family:Missing;src:url(${ fontOrigin }/missing.woff2) format('woff2');font-weight:500}
					@font-face{font-family:Unreadable;src:url(${ fontOrigin }/unreadable.woff2) format('woff2')}
					h1{font:500 32px Missing,sans-serif}p{font:16px Unreadable,sans-serif}` );
				return;
			}
			if ( path === '/files/cross_origin_unavailable.css' ) {
				response.writeHead( 200, { 'content-type': 'text/css' } );
				response.end( `@font-face{font-family:Unavailable;src:url(${ fontOrigin }/unavailable.woff2)}p{font:16px Unavailable,sans-serif}` );
				return;
			}
			if ( path === '/files/main_style.css' || path === '/files/unavailable.css' ) {
				response.writeHead( 200, { 'content-type': 'text/css' } );
				response.end( path === '/files/main_style.css'
					? `@font-face{font-family:'Unite';src:url('theme/fonts/Unite_500.otf?1') format('opentype');font-weight:500}
						@font-face{font-family:'Unite';src:url('theme/fonts/Unite_700.otf?1') format('opentype');font-weight:700}
						h1{font:700 32px Unite,sans-serif}p{font:500 16px Unite,sans-serif}`
					: `@font-face{font-family:Unavailable;src:url('theme/fonts/Unavailable.otf')}p{font:16px Unavailable,sans-serif}` );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			const sheet = { '/unavailable': 'unavailable', '/cross-origin': 'cross_origin', '/cross-origin-unavailable': 'cross_origin_unavailable' }[ path ] ?? 'main_style';
			const href = path === '/cross-origin-sheet' ? `${ fontOrigin }/faces.css` : `/files/${ sheet }.css`;
			response.end( `<!doctype html><link rel="stylesheet" href="${ href }"><h1>Neutral heading</h1><p>Neutral body text</p>` );
		} );
		const [ broken, unavailable, crossOrigin, crossOriginUnavailable, crossOriginSheet ] = [ `${ origin }/`, `${ origin }/unavailable`, `${ origin }/cross-origin`, `${ origin }/cross-origin-unavailable`, `${ origin }/cross-origin-sheet` ];
		const routes = [ broken, unavailable, crossOrigin, crossOriginUnavailable, crossOriginSheet ];
		const context = await newContext();
		try {
			const collector = createReferenceCollector( directory, broken, routes );
			for ( const url of routes ) await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const [ limited, failed, crossLimited, crossFailed, sheetLimited ] = routes.map( url => ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries.find( entry => entry.sourceUrl === url )! );
			const observation = JSON.parse( readFileSync( join( directory, limited.observation!.path ), 'utf8' ) );
			expect( observation.typography.every( ( text: { loaded: boolean } ) => ! text.loaded ) ).toBe( true );
			expect( limited.readiness.ready, limited.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( limited.readiness.fontsReady ).toBe( true );
			expect( limited.readiness.sourceBrokenFonts ).toEqual( expect.arrayContaining( [ 500, 700 ].map( weight => ( { url: `${ origin }/files/theme/fonts/Unite_${ weight }.otf?1`, status: 404 } ) ) ) );
			expect( failed.readiness.ready ).toBe( false );
			expect( failed.readiness.fontsReady ).toBe( false );
			expect( failed.readiness.reasons ).toContain( 'source fonts pending or failed' );
			expect( failed.readiness.sourceBrokenFonts ).toBeUndefined();
			expect( crossLimited.readiness.ready, crossLimited.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( crossLimited.readiness.fontsReady ).toBe( true );
			expect( crossLimited.readiness.sourceBrokenFonts ).toEqual( expect.arrayContaining( [
				{ url: `${ fontOrigin }/missing.woff2`, status: 404 },
				{ url: `${ fontOrigin }/unreadable.woff2`, status: 200, reason: 'cors' },
			] ) );
			expect( crossFailed.readiness.ready ).toBe( false );
			expect( crossFailed.readiness.reasons ).toContain( 'source fonts pending or failed' );
			expect( crossFailed.readiness.sourceBrokenFonts ).toBeUndefined();
			// The face is declared in a sheet the page cannot read: its text proves the 404.
			expect( sheetLimited.readiness.ready, sheetLimited.readiness.reasons.join( ', ' ) ).toBe( true );
			expect( sheetLimited.readiness.sourceBrokenFonts ).toEqual( [ { url: `${ fontOrigin }/fonts/remote.woff2`, status: 404 } ] );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 90_000 );
	it( 'proves a shared broken font URL in every cell even when its status arrives after the failure', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-shared-broken-fonts-' ) );
		// No CORS headers: Chromium reports these fonts only as CORS failures.
		const { origin: fontOrigin } = await serve( ( _request, response ) => { response.writeHead( 404 ); response.end(); } );
		const { origin } = await serve( ( request, response ) => {
			const path = request.url ?? '/';
			if ( path === '/fonts/missing.woff2' ) { response.writeHead( 404 ); response.end(); return; }
			if ( path === '/style.css' ) {
				response.writeHead( 200, { 'content-type': 'text/css' } );
				response.end( `@font-face{font-family:Local;src:url(/fonts/missing.woff2) format('woff2')}
					@font-face{font-family:Remote;src:url(${ fontOrigin }/missing.woff2) format('woff2');font-weight:500}
					h1{font:500 32px Remote,sans-serif}p{font:16px Local,sans-serif}` );
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( `<!doctype html><link rel="stylesheet" href="/style.css"><h1>Neutral heading</h1><p>Neutral body text</p>` );
		} );
		const routes = [ `${ origin }/`, `${ origin }/second/` ];
		const context = await newContext();
		// Chromium may deliver a request's responseReceivedExtraInfo after its
		// loadingFailed, routinely under load. Make that order deterministic for
		// every reference cell context.
		type NetworkEvent = { requestId: string };
		const contexts = Object.getPrototypeOf( context ) as BrowserContext;
		const createSession = contexts.newCDPSession;
		contexts.newCDPSession = async function ( this: BrowserContext, target ) {
			const session = await createSession.call( this, target );
			const on = session.on.bind( session ) as unknown as ( event: string, listener: ( event: NetworkEvent ) => void ) => unknown;
			const held = new Map<string, NetworkEvent>();
			const ended = new Set<string>();
			const listeners: Array<( event: NetworkEvent ) => void> = [];
			on( 'Network.responseReceivedExtraInfo', event => { if ( ended.has( event.requestId ) ) listeners.forEach( listener => listener( event ) ); else held.set( event.requestId, event ); } );
			const release = ( event: NetworkEvent ) => {
				ended.add( event.requestId );
				const extra = held.get( event.requestId );
				// After every other listener of this terminal event has run.
				if ( extra ) { held.delete( event.requestId ); queueMicrotask( () => listeners.forEach( listener => listener( extra ) ) ); }
			};
			on( 'Network.loadingFailed', release );
			on( 'Network.loadingFinished', release );
			session.on = ( ( event: string, listener: ( event: NetworkEvent ) => void ) => {
				if ( event === 'Network.responseReceivedExtraInfo' ) listeners.push( listener );
				else on( event, listener );
				return session;
			} ) as unknown as typeof session.on;
			return session;
		};
		try {
			const collector = createReferenceCollector( directory, routes[ 0 ], routes );
			// Both routes in sequence, sharing both URLs.
			for ( const url of routes ) await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const reference = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			for ( const url of routes ) {
				const entry = reference.entries.find( item => item.sourceUrl === url )!;
				expect( entry.readiness.ready, `${ url }: ${ entry.readiness.reasons.join( ', ' ) }` ).toBe( true );
				expect( entry.readiness.fontsReady ).toBe( true );
				expect( entry.readiness.sourceBrokenFonts ).toEqual( expect.arrayContaining( [
					{ url: `${ origin }/fonts/missing.woff2`, status: 404 },
					{ url: `${ fontOrigin }/missing.woff2`, status: 404 },
				] ) );
			}
		} finally {
			contexts.newCDPSession = createSession;
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );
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
