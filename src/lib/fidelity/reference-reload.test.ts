import { it } from '../../../test/browser.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { load } from 'cheerio';
import { describe, expect, vi } from 'vitest';
import { exportWebsiteCapture } from '../capture-export.js';
import { observeViewportEntrances, stampViewportEntrances } from '../viewport-entrances.js';
import { checkFidelity } from './check.js';
import { createReferenceCollector, readFrozenObservation, type FidelityReference } from './reference.js';
import { reportReadiness, waitForLateLoad } from '../screenshot/page-helpers.js';
import { useShortSourceDeadlines } from '../../../test/settle-windows.js';
import { onReadinessMilestone, readinessGate } from '../../../test/readiness-phases.js';

const REFERENCE_TIMING_PREFIX = '[timing] reference-views ';

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'frozen reference loading and reloading', () => {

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

	// Two reference views (~15s): the page places its layer where 1440px has it,
	// then shows a picture its script requests and corrects the layer. Load and
	// network waits are cut short, as a busy machine's delays outlast them.
	it( 'waits for a layout the page corrects late, and never admits a view still waiting for a captured picture', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const logo = PNG.sync.write( new PNG( { width: 36, height: 36 } ) );
		let answerLogo: ( ( send: () => void ) => void ) = send => send();
		let documents = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/logo.png' ) { answerLogo( () => response.setHeader( 'content-type', 'image/png' ).end( logo ) ); return; }
			if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
			documents++;
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><title>Late</title><style>body{margin:0}#layer{position:absolute;top:80px}</style><header></header><div id="layer" style="transform:translate(67px,0px)">Neutral text</div>
				<script>const logo = new Image(); logo.onload = () => { document.querySelector( 'header' ).append( logo );
				requestAnimationFrame( () => { document.querySelector( '#layer' ).style.transform = \`translate(\${ innerWidth === 768 ? 30 : 67 }px,0px)\`; } ); }; logo.src = '/logo.png';</script>` );
		} );
		const url = `${ origin }/`;
		const observe = async ( lateLoadMs: number, answer: typeof answerLogo ) => {
			useShortSourceDeadlines( { loadMs: 300, lateLoadMs } );
			const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-late-layout-' ) );
			const context = await newContext();
			try {
				answerLogo = send => send();
				const capturePage = await context.newPage();
				await capturePage.goto( url );
				answerLogo = answer;
				documents = 0;
				const collector = createReferenceCollector( directory, url, [ url ] );
				await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 768 ] } );
				const receipt = join( directory, 'receipt.json' );
				writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
				return { entry, documents, left: entry.readiness.ready && readFrozenObservation( directory, entry ).observation.typography?.map( text => text.left ),
					html: entry.document && load( readFileSync( join( directory, entry.document.path ), 'utf8' ) ) };
			} finally {
				await context.close();
				rmSync( directory, { recursive: true, force: true } );
			}
		};
		const waitingForLogo = readinessGate();
		onReadinessMilestone( milestone => { if ( milestone === 'late-load-pending' ) waitingForLogo.release(); } );
		const late = await observe( 10_000, send => { void waitingForLogo.promise.then( send ); } );
		expect( late.entry.readiness.reasons ).toEqual( [] );
		expect( late.left ).toEqual( [ 30 ] );
		expect( late.html!( 'header img' ) ).toHaveLength( 1 );
		expect( late.documents ).toBeLessThanOrEqual( 1 );

		const never = await observe( 800, () => {} );
		expect( never.entry.readiness ).toMatchObject( { ready: false, reasons: [ `Error: source page still loading: ${ origin }/logo.png` ] } );
		expect( [ never.entry.document, never.entry.screenshot ] ).toEqual( [ undefined, undefined ] );
	}, 60_000 );

	// One page (~5s): a frame holds the load open while the page's own script works in
	// one long task after another, which leaves no request to wait for.
	it( 'waits while the scripts of an unfinished page keep its main thread busy', async ({ serve, newPage }) => {
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/frame' ) return; // Never answered.
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<iframe src="/frame"></iframe><script>let rounds = 0; const work = () => { const from = performance.now(); while ( performance.now() - from < 200 );
				if ( ++rounds < 12 ) setTimeout( work ); else document.title = 'built'; }; setTimeout( work );</script>` );
		} );
		const page = await newPage();
		reportReadiness( page, () => {} );
		await page.goto( origin, { waitUntil: 'domcontentloaded' } );
		expect( await waitForLateLoad( page, true, new Set() ) ).toBeUndefined();
		expect( await page.title() ).toBe( 'built' );
		await page.evaluate( () => { setInterval( () => { const from = performance.now(); while ( performance.now() - from < 200 ); } ); } );
		expect( await waitForLateLoad( page, true, new Set(), 1_500 ) ).toBe( 'scripts still running' );
	}, 30_000 );

	// One page (~2s): loads that the page's own layout does not wait for cost nothing here.
	it( 'does not wait for a load held open by media, a frame or a picture nobody showed', async ({ serve, newPage }) => {
		const { origin } = await serve( ( request, response ) => {
			if ( request.url !== '/' && request.url !== '/plain' ) { response.writeHead( 200, { 'content-type': request.url === '/clip.mp4' ? 'video/mp4' : 'image/png' } ).flushHeaders(); return; }
			response.setHeader( 'content-type', 'text/html' );
			response.end( request.url === '/plain' ? '<p>Plain</p>' : '<video src="/clip.mp4" autoplay muted></video><img src="/hidden.png" srcset="/hidden-2x.png 1x" style="display:none"><p>Text</p>' );
		} );
		const page = await newPage();
		const waits: string[] = [];
		reportReadiness( page, wait => { waits.push( wait ); } );
		await page.goto( `${ origin }/`, { waitUntil: 'domcontentloaded' } );
		await page.waitForFunction( () => document.querySelector( 'video' )!.networkState === 2 );
		expect( await waitForLateLoad( page, true, new Set() ) ).toBeUndefined();
		await page.evaluate( () => { document.querySelector( 'video' )!.remove(); new Image().src = '/tracker.png'; } );
		expect( await waitForLateLoad( page, false, new Set() ) ).toBeUndefined();
		await page.goto( `${ origin }/plain` );
		await page.waitForTimeout( 600 );
		expect( await waitForLateLoad( page, true, new Set() ) ).toBeUndefined();
		expect( waits ).toEqual( [] );
	}, 20_000 );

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
			const stderr = vi.spyOn( process.stderr, 'write' );
			try {
				await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 768, 1440 ] } );
				const lines = stderr.mock.calls.map( ( [ text ] ) => String( text ) ).filter( text => text.startsWith( REFERENCE_TIMING_PREFIX ) );
				expect( lines ).toHaveLength( 1 );
				const { views } = JSON.parse( lines[ 0 ].slice( REFERENCE_TIMING_PREFIX.length ) );
				expect( views ).toHaveLength( 2 );
				for ( const view of views ) {
					expect( view ).not.toHaveProperty( 'capturedTextWaits' );
					expect( view.parts[ 'late-content' ] ).toBeUndefined();
				}
			} finally {
				stderr.mockRestore();
			}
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
			await capturePage.evaluate( () => {
				document.getElementById( 'thread' )!.innerHTML = '<h2>Comments</h2><p data-testid="empty" class="ignored" title="Private title" aria-label="Private label">Not here</p>';
			} );
			const collector = createReferenceCollector( directory, url, [ url ] );
			const stderr = vi.spyOn( process.stderr, 'write' );
			try {
				await collector.observe( capturePage, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				const lines = stderr.mock.calls.map( ( [ text ] ) => String( text ) ).filter( text => text.startsWith( REFERENCE_TIMING_PREFIX ) );
				expect( lines ).toHaveLength( 1 );
				for ( const privateText of [ 'Comments', 'Not here', 'Private title', 'Private label' ] ) expect( lines[ 0 ] ).not.toContain( privateText );
				const { views: [ view ] } = JSON.parse( lines[ 0 ].slice( REFERENCE_TIMING_PREFIX.length ) );
				expect( view.capturedTextWaits ).toEqual( [ {
					attempt: 1, missingBefore: 2, missingAfterSweeps: [ 2, 1 ], samples: [
						{ path: 'html > body > section#thread > h2', length: 8, appearedAfterSweep: 2 },
						{ path: 'html > body > section#thread > p[data-testid=empty]', length: 8, appearedAfterSweep: 'never' },
					],
				} ] );
				expect( view.parts[ 'late-content' ][ 'captured-text-poll' ] ).toBeGreaterThanOrEqual( 6_000 );
			} finally {
				stderr.mockRestore();
			}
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

	for ( const { name, broken, loads, reported } of [
		{ name: 'loads the page again when the application answered one load with its own error page', broken: [ 2 ], loads: 3, reported: 0 },
		{ name: 'reports a view whose second load lacks the captured text too', broken: [ 2, 3 ], loads: 3, reported: 1 },
	] ) it( name, async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-error-page-' ) );
		let documents = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url !== '/' ) return void response.writeHead( 404 ).end();
			// The address and the 200 are those of the real page.
			const content = broken.includes( ++documents ) ? '<h1>This page could not be loaded</h1><button>Retry</button>' : `<h1>Profile</h1><p>${ 'A long description of the member. '.repeat( 5 ) }</p>`;
			response.writeHead( 200, { 'content-type': 'text/html', 'cache-control': 'no-store' } );
			response.end( `<!doctype html><header>Site name</header><main>${ content }</main>` );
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
			expect( documents ).toBe( loads );
			expect( readFileSync( join( directory, entry.document!.path ), 'utf8' ).includes( 'could not be loaded' ) ).toBe( reported > 0 );
			expect( ( entry.readiness.diagnostics ?? [] ).filter( line => line === 'source view lacks most of the captured text' ) ).toHaveLength( reported );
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

	it( 'leaves platform counters and account-only controls out of the frozen reference as capture does', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-counters-' ) );
		const { origin } = await serve( ( _request, response ) => {
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( '<!doctype html><h1>Post</h1><div class="stats"></div><button class="source-reaction">Like</button><button>Share</button><script>addEventListener("load", () => { document.querySelector(".stats").innerHTML = "<span>87 views</span>"; });</script>' );
		} );
		const url = `${ origin }/`;
		const context = await newContext();
		try {
			const collector = createReferenceCollector( directory, url, [ url ], { engagementStats: { provider: 'acme', selector: '.stats', omitControlSelector: '.source-reaction' } } );
			await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' );
			writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
			expect( entry.readiness.ready, entry.readiness.reasons.join( ', ' ) ).toBe( true );
			const frozen = readFileSync( join( directory, entry.document!.path ), 'utf8' );
			expect( frozen ).toContain( 'data-blocks-engine-capture-engagement-stats="acme"></div>' );
			expect( JSON.stringify( readFrozenObservation( directory, entry ) ) ).not.toContain( '87 views' );
			expect( frozen ).not.toContain( 'source-reaction' );
			expect( frozen ).toContain( '<button>Share</button>' );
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
					await page.evaluate( async () => {
						const top = document.getElementById( 'top' )!;
						await Promise.all( top.getAnimations().map( animation => animation.finished ) );
					} );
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

	// A failed picture shrinks to its alt text, so its own box no longer says how much of the page it lost.
	for ( const { name, captured, dies, ready, loads } of [
		{ name: 'observes a cell again when its connection lost a picture capture has', captured: true, dies: ( view: number ) => view === 1, ready: true, loads: 2 },
		{ name: 'observes a cell again when the screenshot itself lost a picture', captured: true, dies: ( view: number, request: number ) => view === 1 && request > 1, ready: true, loads: 2 },
		{ name: 'does not freeze a cell that loses a picture capture has on both loads', captured: true, dies: () => true, ready: false, loads: 2 },
		{ name: 'accepts a picture no load of the source ever got', captured: false, dies: () => true, ready: true, loads: 1 },
	] ) it( name, async ( { serve, newPage } ) => {
		useShortSourceDeadlines();
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-lost-picture-' ) );
		const picture = new PNG( { width: 200, height: 300 } );
		for ( let index = 0; index < picture.data.length; index += 4 ) picture.data.set( [ 200, 80, 40, 255 ], index );
		const image = PNG.sync.write( picture );
		const html = ( src: string ) => `<!doctype html><meta name="viewport" content="width=device-width"><h1>Harbour news</h1><img src="${ src }" srcset="${ src } 200w" sizes="200px" width="200" height="300" style="height:auto" alt="Boats at dusk"><p>Text below the picture.</p>`;
		// 1 is the page capture itself loaded; each reference view adds one.
		let view = 0;
		let requests = 0;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url !== '/boats.png' ) {
				if ( request.headers[ 'sec-fetch-dest' ] === 'document' ) { view++; requests = 0; }
				response.writeHead( 200, { 'content-type': 'text/html' } ).end( html( '/boats.png' ) );
			} else if ( request.headers[ 'sec-fetch-dest' ] === 'image' && ( view > 1 ? dies( view - 1, ++requests ) : ! captured ) ) request.socket.destroy();
			else response.writeHead( 200, { 'content-type': 'image/png', 'cache-control': 'no-store' } ).end( image );
		} );
		try {
			const url = `${ origin }/`;
			const page = await newPage();
			await page.goto( url );
			const collector = createReferenceCollector( directory, url, [ url ], { trustedOrigins: [ origin ] } );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false },
				{ id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] }, undefined, 60_000 );
			await collector.reobserveUnready();
			expect( view - 1 ).toBe( loads );
			mkdirSync( join( directory, 'website' ) );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			writeFileSync( join( directory, 'website/boats.png' ), image );
			writeFileSync( join( directory, 'website/index.html' ), html( '/boats.png' ) );
			const [ entry ] = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries;
			expect( entry.readiness.ready ).toBe( ready );
			if ( ! ready ) expect( entry.readiness ).toMatchObject( { reasons: [ 'source images pending or failed' ], diagnostics: [ `source image did not load although this capture loaded it elsewhere: ${ origin }/boats.png` ] } );
			if ( ! ready || ! captured ) return;
			const compare = () => checkFidelity( { directory, stage: 'capture', widths: [ 1440 ] } );
			expect( ( await compare() ).status ).toBe( 'proven' );
			// The copy that really lost the picture still fails.
			rmSync( join( directory, 'website/boats.png' ) );
			expect( ( await compare() ).scores[ 0 ]!.pass ).toBe( false );
		} finally {
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 120_000 );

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
} );
