import { it } from '../../../test/browser.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect } from 'vitest';
import { applySourceCleanup, cleanupPolicy } from '../source-cleanup.js';
import { checkFidelity, observePage } from './check.js';
import { createReferenceCollector, readFrozenObservation, type FidelityReference } from './reference.js';
import { waitForFonts } from '../screenshot/page-helpers.js';
import { squareFont } from './font-fixture.js';
import { useShortSourceDeadlines } from '../../../test/settle-windows.js';
import { onReadinessMilestone, readinessGate } from '../../../test/readiness-phases.js';

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'frozen reference images and fonts', () => {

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
		useShortSourceDeadlines( { loadMs: 300, readyMs: 1_200 } );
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
		useShortSourceDeadlines( { readyMs: 1_500 } );
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'reference-image-swap-' ) );
		const image = PNG.sync.write( new PNG( { width: 100, height: 100 } ) );
		const initial = `data:image/png;base64,${ image.toString( 'base64' ) }`;
		const html = `<meta name="viewport" content="width=device-width,initial-scale=1"><h1>Rendition swap</h1>
			<img width="200" height="200" src="${ initial }">
			<script>window.swapRendition = path => { document.images[0].src = path; };</script>`;
		const served: string[] = [];
		let activeRendition: string;
		let pastBaseWindow = false;
		const slowWindow = readinessGate();
		const streamWindow = readinessGate();
		onReadinessMilestone( milestone => {
			if ( milestone === 'after-swapped-images' && activeRendition === 'slow' ) slowWindow.release();
			if ( milestone === 'stream-images' ) pastBaseWindow = true;
		} );
		const { server: source } = await serve(( request, response ) => {
			if ( request.url === '/stalled.png' ) {
				// Stall only the element, not the independent pixel-hash probe.
				if ( request.headers[ 'sec-fetch-dest' ] !== 'image' ) response.writeHead( 404 ).end();
				return;
			}
			if ( request.url === '/failed.png' ) { request.socket.destroy(); return; }
			if ( request.url === '/retry.png' ) { response.writeHead( 429 ); response.end(); return; }
			if ( request.url === '/streaming.png' && request.headers[ 'sec-fetch-dest' ] === 'image' ) {
				// A large image on a slow origin: headers now, body past the base window.
				response.writeHead( 200, { 'content-type': 'image/png', 'content-length': String( image.length ) } );
				response.write( image.subarray( 0, 8 ) );
				void streamWindow.promise.then( () => { served.push( request.url! ); response.end( image.subarray( 8 ) ); } );
				return;
			}
			if ( [ '/rendition.png', '/slow.png', '/streaming.png' ].includes( request.url! ) ) {
				const send = () => { response.writeHead( 200, { 'content-type': 'image/png', 'cache-control': 'no-store' } ); response.end( image ); };
				// The independent pixel-hash fetch must not count as the element request.
				if ( request.headers[ 'sec-fetch-dest' ] !== 'image' ) { send(); return; }
				const sendRendition = () => { served.push( request.url! ); send(); };
				if ( request.url === '/slow.png' ) void slowWindow.promise.then( sendRendition );
				else sendRendition();
				return;
			}
			response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( html );
		});

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		const context = await newContext();
		const page = await context.newPage();
		try {
			for ( const rendition of [ 'rendition', 'slow', 'streaming', 'failed', 'retry', 'stalled' ] ) {
				activeRendition = rendition;
				const collector = createReferenceCollector( directory, url, [ url ], {
					routeScope: { origin: new URL( url ).origin, pathPrefixes: [ '/' ] },
					prepareCapture: async cell => {
						expect( await cell.evaluate( () => document.images[ 0 ].complete && document.images[ 0 ].naturalWidth > 0 ) ).toBe( true );
						await cell.evaluate( path => ( window as unknown as { swapRendition: ( path: string ) => void } ).swapRendition( path ), `/${ rendition }.png` );
						if ( rendition !== 'streaming' ) return;
						// Deliver requestfinished after the renderer takes a pending image
						// sample, but before the collector consumes it past the base bound.
						const evaluate = cell.evaluate.bind( cell );
						cell.evaluate = ( async ( ...args: Parameters<Page['evaluate']> ) => {
							const result = await evaluate( ...args );
							if ( pastBaseWindow && Array.isArray( result ) && result.some( image => image?.requests?.includes( `${ url }streaming.png` ) ) ) {
								cell.evaluate = evaluate;
								const finished = cell.waitForEvent( 'requestfinished', request => request.resourceType() === 'image' && request.url() === `${ url }streaming.png` );
								streamWindow.release();
								await finished;
							}
							return result;
						} ) as Page['evaluate'];
					},
				} );
				await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const entry = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries[ 0 ];
				const settles = rendition === 'rendition' || rendition === 'slow' || rendition === 'streaming';
				expect( entry.readiness.mediaReady, `${ rendition }: ${ JSON.stringify( entry.readiness ) }` ).toBe( settles );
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
				requests++;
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
		let missingResponses = readinessGate();
		const { origin } = await serve( ( request, response ) => {
			const path = request.url ?? '/';
			if ( path.startsWith( '/files/theme/fonts/' ) ) {
				if ( path.includes( 'Unavailable' ) ) response.writeHead( 503 ).end();
				else void missingResponses.promise.then( () => { response.writeHead( 404 ).end(); } );
				return;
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
					? `@font-face{font-family:'Unite';src:url('theme/fonts/Unite_500.otf?1') format('opentype'),url('theme/fonts/Unite_fallback.otf?1') format('opentype');font-weight:500}
						@font-face{font-family:'Unite';src:url('theme/fonts/Unite_700.otf?1') format('opentype');font-weight:700}
						.fonts h1{font:700 32px Unite,sans-serif}.fonts p{font:500 16px Unite,sans-serif}`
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
			const collector = createReferenceCollector( directory, broken, routes, {
				prepareCapture: async ( cell, { url } ) => {
					if ( url !== broken ) return;
					missingResponses = readinessGate();
					const evaluate = cell.evaluate.bind( cell );
					cell.evaluate = ( async ( ...args: Parameters<Page['evaluate']> ) => {
						if ( typeof args[ 0 ] === 'function' && args[ 0 ].name === 'collectPageFacts' ) {
							// A late style change starts the faces after the early font wait.
							await cell.evaluate( () => {
								document.body.classList.add( 'fonts' );
								for ( const face of document.fonts ) void face.load().catch( () => {} );
							} );
						}
						const result = await evaluate( ...args );
						if ( typeof args[ 0 ] === 'function' && args[ 0 ].name === 'sourceFontLimits' ) {
							// Deliver the HTTP answers after the first pending snapshot, before
							// the collector consumes it. The final source is tried in sequence.
							cell.evaluate = evaluate;
							const answers = [ '500', '700', 'fallback' ].map( source => cell.waitForResponse( `${ origin }/files/theme/fonts/Unite_${ source }.otf?1` ) );
							missingResponses.release();
							expect( ( await Promise.all( answers ) ).map( answer => answer.status() ) ).toEqual( [ 404, 404, 404 ] );
							await cell.evaluate( () => Promise.allSettled( [ ...document.fonts ].map( face => face.loaded ) ) );
						}
						return result;
					} ) as Page['evaluate'];
				},
			} );
			for ( const url of routes ) await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const [ limited, failed, crossLimited, crossFailed, sheetLimited ] = routes.map( url => ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries.find( entry => entry.sourceUrl === url )! );
			// Readiness first: an unready cell has no observation, and only its reasons say why.
			expect( limited.readiness, JSON.stringify( limited.readiness ) ).toMatchObject( { ready: true } );
			const observation = JSON.parse( readFileSync( join( directory, limited.observation!.path ), 'utf8' ) );
			expect( observation.typography.every( ( text: { loaded: boolean } ) => ! text.loaded ) ).toBe( true );
			expect( limited.readiness.fontsReady ).toBe( true );
			expect( limited.readiness.sourceBrokenFonts ).toEqual( expect.arrayContaining( [ '500', '700', 'fallback' ].map( source => ( { url: `${ origin }/files/theme/fonts/Unite_${ source }.otf?1`, status: 404 } ) ) ) );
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
			missingResponses.release();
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
} );
