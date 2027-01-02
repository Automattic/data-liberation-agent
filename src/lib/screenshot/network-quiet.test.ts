import type { RequestListener } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type Page, type Request } from 'playwright';
import { describe, expect, vi } from 'vitest';
import { it as browserTest, type BrowserFixtures } from '../../../test/browser.js';
import { continueSourceRoute, governSourceContext } from '../browser-kit/source-traffic.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { reportReadiness, triggerLazyLoad, waitForNetworkQuiet, waitForRenderIdle, waitForStable, type SettleOutcome, type TelemetryRequest } from './page-helpers.js';

// A source whose analytics beacon never stops: a cross-origin fetch every
// 250ms leaves no 500ms request-free gap, so raw Playwright `networkidle` —
// which counts every request — can never resolve, and every readiness wait on
// such a source (capture load, device comparison, fidelity reference cell)
// paid its full 5s bound. The quiet [[waitForNetworkQuiet]] waits on counts
// only what can still change the rendered document: render-affecting requests
// (including same-origin fetch/xhr) and data responses still pending.
// Completed cross-origin beacons are neither.

const BEACON_EVERY_MS = 250;
const HELD_DATA_MS = 1_200;
// Silent VP8, generated with ffmpeg from testsrc2 (160x90, 10 fps, 3 seconds).
// Live WebM with short clusters lets Chromium decode before the socket ends.
const video = readFileSync( new URL( './fixtures/background-video.webm', import.meta.url ) );

// When each held response was handed to the socket, keyed by request path.
// Both servers run in this process, so these share a clock with the readiness
// sink: quiet declared at or after this instant proves the wait held for the
// response, however long `load` took to fire after the request started.
const landedAt = new Map<string, number>();
const holdThenEnd = ( path: string, end: () => void ) => setTimeout( () => {
	landedAt.set( path, Date.now() );
	end();
}, HELD_DATA_MS );

function beaconOrigin(): RequestListener {
	return ( request, response ) => {
		if ( request.url === '/telemetry' ) {
			// A declared telemetry endpoint that holds every beacon open: it never answers.
			return;
		}
		if ( request.url === '/late-hydration' ) {
			// A slow cross-origin data response the page renders from.
			response.setHeader( 'access-control-allow-origin', '*' );
			response.setHeader( 'content-type', 'application/json' );
			holdThenEnd( '/late-hydration', () => response.end( '{"ok":true}' ) );
			return;
		}
		if ( request.url === '/held-data' ) {
			// A slow cross-origin data response: while pending it must hold the wait.
			holdThenEnd( '/held-data', () => response.end() );
			return;
		}
		if ( request.url === '/orphan-data' ) {
			// Never answers, like a request whose lifecycle events are lost.
			return;
		}
		response.end();
	};
}

function chattyOrigin( beaconPort: number ): RequestListener {
	const beacon = `http://127.0.0.1:${ beaconPort }`;
	const page = ( scripts: string ) => `<!doctype html><html><head><title>Chatty analytics</title></head><body>
		<h1>Chatty analytics</h1><div style="height:2400px">scrollable body</div>
		<script>
			setInterval( () => { fetch( '${ beacon }/beacon', { mode: 'no-cors' } ).catch( () => {} ); }, ${ BEACON_EVERY_MS } );
		</script>
		${ scripts }
	</body></html>`;
	const mountFromData = ( endpoint: string ) => `<script>
		fetch( '${ endpoint }' ).then( ( r ) => r.json() ).then( () => {
			const mounted = document.createElement( 'div' );
			mounted.id = 'hydrated';
			mounted.textContent = 'hydrated content';
			document.body.appendChild( mounted );
		} ).catch( () => {} );
	</script>`;
	return ( request, response ) => {
		const path = request.url!.split( '?' )[ 0 ];
		if ( path === '/still' ) {
			// No traffic of its own: a test starts the one request it is about.
			response.setHeader( 'content-type', 'text/html' );
			response.end( '<!doctype html><title>Still</title><link rel="icon" href="data:,"><h1>Still</h1>' );
			return;
		}
		if ( path === '/background-video' ) {
			response.setHeader( 'content-type', 'text/html' );
			response.end( '<!doctype html><link rel="icon" href="data:,"><video muted autoplay loop preload="auto" src="/background.webm"></video>' );
			return;
		}
		if ( path === '/background.webm' ) {
			response.setHeader( 'content-type', 'video/webm' );
			// Send decodable frames, but leave the streaming response in flight.
			response.write( video );
			return;
		}
		if ( path === '/late-frame.webm' ) {
			response.setHeader( 'content-type', 'video/webm' );
			// Withhold all frame data until the final write.
			setTimeout( () => response.end( video ), HELD_DATA_MS );
			return;
		}
		if ( path === '/never' ) return;
		if ( path === '/headers-only' ) {
			response.write( 'The body stays open.' );
			return;
		}
		if ( path === '/busy-worker.js' ) {
			response.setHeader( 'content-type', 'text/javascript' );
			response.end( `onmessage = () => {
				fetch( '/never' ).catch( () => {} );
				const stop = performance.now() + 500;
				while ( performance.now() < stop ) {}
			};` );
			return;
		}
		if ( path === '/slow-data' ) {
			// Held long enough that the response lands well after `load`.
			holdThenEnd( '/slow-data', () => {
				response.setHeader( 'content-type', 'application/json' );
				response.end( '{"ok":true}' );
			} );
			return;
		}
		if ( path === '/data' ) {
			response.setHeader( 'content-type', 'application/json' );
			response.end( '{"ok":true}' );
			return;
		}
		response.setHeader( 'content-type', 'text/html' );
		if ( request.url === '/hydration' ) {
			response.end( page( mountFromData( '/slow-data' ) ) );
			return;
		}
		if ( request.url === '/orphan-data' ) {
			// An undeclared cross-origin data fetch that never settles.
			response.end( page( `<script>fetch( '${ beacon }/orphan-data' ).catch( () => {} );</script>` ) );
			return;
		}
		if ( request.url === '/cross-data' ) {
			// A pending data response from another origin, its result unused by
			// the page: only the pending-hold keeps the wait on it.
			response.end( page( `<script>fetch( '${ beacon }/held-data' ).catch( () => {} );</script>` ) );
			return;
		}
		if ( request.url === '/telemetry-beacon' ) {
			// A beacon to a declared telemetry endpoint that never lands, beside a
			// cross-origin data response that lands late and is rendered.
			response.end( page( `<script>
				fetch( '${ beacon }/telemetry', { method: 'POST', body: 'event', mode: 'no-cors' } ).catch( () => {} );
			</script>${ mountFromData( `${ beacon }/late-hydration` ) }` ) );
			return;
		}
		if ( request.url === '/same-origin-chatter' ) {
			// Render-affecting traffic that never stops: quiet can never be met,
			// so the wait is bounded, not silent.
			response.end( page( `<script>setInterval( () => { fetch( '/data' ).catch( () => {} ); }, ${ BEACON_EVERY_MS } );</script>` ) );
			return;
		}
		response.end( page( '' ) );
	};
}

describe.skipIf( !! process.env.SKIP_BROWSER_TESTS || ! existsSync( chromium.executablePath() ) )( 'network quiet readiness (real Chromium)', () => {

 let origin: string;
 const it = browserTest.extend<{ sourceServer: void }>({ sourceServer: [async ({ serve }, use) => {
  const { server: beacons } = await serve( beaconOrigin() );
  const { origin: mainOrigin } = await serve( chattyOrigin( ( beacons.address() as { port: number } ).port ) );
  origin = mainOrigin;
  await use();
 }, { auto: true }] });

	type RecordedWait = { wait: string; at: number } & SettleOutcome;

	async function settledPage( { newPage }: Pick<BrowserFixtures, 'newPage'>, telemetry?: TelemetryRequest ): Promise< { page: Page; waits: RecordedWait[] } > {
		landedAt.clear();
		const page = await newPage();
		const waits: RecordedWait[] = [];
		// `at` is when the wait reported its outcome: the instant quiet was declared.
		reportReadiness( page, ( wait, outcome ) => waits.push( { wait, at: Date.now(), ...outcome } ), telemetry );
		return { page, waits };
	}

	function recorded( waits: RecordedWait[], name: string ): RecordedWait | undefined {
		return waits.find( ( w ) => w.wait === name );
	}

	/**
	 * The wait was still facing the held response when it began, and declared
	 * quiet only after the response landed. Measuring `ms` from the wait's start
	 * instead would charge the hold for the time between the request starting
	 * and `load` firing, which varies with machine load.
	 */
	function expectHeldUntilLanded( network: RecordedWait | undefined, path: string ): void {
		const landed = landedAt.get( path );
		expect( landed, `${ path } landed` ).toBeTypeOf( 'number' );
		expect( network ).toBeDefined();
		const waitStarted = network!.at - network!.ms;
		expect( landed! ).toBeGreaterThan( waitStarted );
		expect( network!.at ).toBeGreaterThanOrEqual( landed! );
	}

	it( 'resolves the stable wait at the first quiet gap while analytics beacons never stop', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/`, { waitUntil: 'load', timeout: 15_000 } );
		const started = Date.now();
		await waitForStable( page );
		const elapsed = Date.now() - started;
		// The network step is on the ledger now, and it observed quiet —
		// a request-counting networkidle never could on this page.
		expect( recorded( waits, 'network-quiet' ) ).toEqual( expect.objectContaining( { reason: 'quiet' } ) );
		expect( recorded( waits, 'network-quiet' )?.ms ).toBeLessThan( 4_000 );
		expect( elapsed ).toBeLessThan( 4_500 );
		await page.close();
	}, 30_000 );

	it( 'holds the stable wait for a pending same-origin hydration response and its render', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/hydration`, { waitUntil: 'load', timeout: 15_000 } );
		await waitForStable( page );
		const network = recorded( waits, 'network-quiet' );
		expect( network?.reason ).toBe( 'quiet' );
		// The response is held 1.2s by the server; quiet cannot be declared
		// before it has landed.
		expectHeldUntilLanded( network, '/slow-data' );
		// The render the response fed is on the page (DOM quiescence held).
		expect( await page.evaluate( () => document.querySelector( '#hydrated' )?.textContent ) ).toBe( 'hydrated content' );
		await page.close();
	}, 30_000 );

	it( 'holds the stable wait for a pending cross-origin data response', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/cross-data`, { waitUntil: 'load', timeout: 15_000 } );
		await waitForStable( page );
		const network = recorded( waits, 'network-quiet' );
		expect( network?.reason ).toBe( 'quiet' );
		// Completed beacons do not reopen the window, but a data response still
		// in flight holds the wait until it lands (1.2s here).
		expectHeldUntilLanded( network, '/held-data' );
		await page.close();
	}, 30_000 );

	// An orphaned data request holds quiet only for the readiness bound from
	// its start, not for every later wait on the page.
	it( 'stops holding quiet for a data request once it has outlived the readiness bound', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/orphan-data`, { waitUntil: 'load', timeout: 15_000 } );
		await waitForStable( page );
		expect( waits.find( ( w ) => w.wait === 'network-quiet' )?.ms ).toBeGreaterThanOrEqual( 4_000 );
		const recordedBefore = waits.length;
		const started = Date.now();
		await waitForStable( page );
		const elapsed = Date.now() - started;
		const second = waits.slice( recordedBefore ).find( ( w ) => w.wait === 'network-quiet' );
		expect( second?.reason ).toBe( 'quiet' );
		expect( second?.ms ).toBeLessThan( 3_000 );
		expect( elapsed ).toBeLessThan( 4_500 );
		await page.close();
	}, 30_000 );

	// The source declares its telemetry endpoint (as a platform adapter does);
	// nothing about the request itself is guessed. The declaration releases the
	// beacon only: the undeclared cross-origin response still holds the wait.
	it( 'does not hold for a declared telemetry beacon that never lands, but waits for a late cross-origin hydration response', async ({ newPage }) => {
		const isTelemetry = ( url: string ) => new URL( url ).pathname === '/telemetry';
		const { page, waits } = await settledPage({ newPage },  isTelemetry );
		await page.goto( `${ origin }/telemetry-beacon`, { waitUntil: 'load', timeout: 15_000 } );
		await waitForStable( page );
		const network = recorded( waits, 'network-quiet' );
		expect( network?.reason ).toBe( 'quiet' );
		// Held for the hydration response (1.2s), not the beacon (never).
		expectHeldUntilLanded( network, '/late-hydration' );
		expect( network?.ms ).toBeLessThan( 4_000 );
		expect( await page.evaluate( () => document.querySelector( '#hydrated' )?.textContent ) ).toBe( 'hydrated content' );
		await page.close();
	}, 30_000 );

	it( 'still spends the bound when render-affecting requests never stop', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/same-origin-chatter`, { waitUntil: 'load', timeout: 15_000 } );
		const started = Date.now();
		await waitForStable( page );
		const elapsed = Date.now() - started;
		expect( recorded( waits, 'network-quiet' ) ).toEqual( expect.objectContaining( { reason: 'deadline' } ) );
		expect( recorded( waits, 'network-quiet' )?.ms ).toBeGreaterThanOrEqual( 4_500 );
		// Bounded, not silent: the stable wait returns with the spent bound.
		expect( elapsed ).toBeLessThan( 8_000 );
		await page.close();
	}, 30_000 );

	// The render wait runs beside the stable wait, so each row costs one wait (~5s, ~2s, ~2s).
	it.for( [
		{ name: 'a request that never answers', path: '/never', limiterHoldMs: 0, reason: 'deadline', pending: true, atLeastMs: 4_900 },
		{ name: 'a request that ends just before quiet', path: '/slow-data', limiterHoldMs: 0, reason: 'quiet', pending: false, atLeastMs: HELD_DATA_MS - 50 },
		{ name: 'a request this capture\'s own limiter held', path: '/data', limiterHoldMs: 1_000, reason: 'quiet', pending: false, atLeastMs: 950 },
	] )( 'names $name as what held the network and render waits', { timeout: 30_000 }, async ( { path, limiterHoldMs, reason, pending, atLeastMs }, { newPage } ) => {
		const { page, waits } = await settledPage( { newPage } );
		await page.goto( `${ origin }/still`, { waitUntil: 'load', timeout: 15_000 } );
		if ( limiterHoldMs ) {
			const governors = new SourceRequestGovernors();
			governSourceContext( page.context(), governors, origin );
			vi.spyOn( governors.forOrigin( origin ), 'admitSourceRequest' ).mockImplementation( () => new Promise( resolve => setTimeout( resolve, limiterHoldMs ) ) );
			await page.context().route( '**/*', route => continueSourceRoute( route, page.context(), {} ) );
		}
		await Promise.all( [
			page.waitForEvent( 'request' ),
			page.evaluate( target => { fetch( target ).catch( () => {} ); }, `${ path }?token=secret#part` ),
		] );
		await Promise.all( [ waitForStable( page ), waitForRenderIdle( page, async () => {} ) ] );
		for ( const wait of [ 'network-quiet', 'render-quiet' ] ) {
			const outcome = recorded( waits, wait );
			expect( outcome, wait ).toMatchObject( { reason, held: [ { method: 'GET', type: 'fetch', url: `${ origin }${ path }`, pending } ] } );
			expect( outcome!.held ).toHaveLength( 1 );
			const [ held ] = outcome!.held!;
			expect( held.ms ).toBeGreaterThanOrEqual( atLeastMs );
			if ( limiterHoldMs ) {
				expect( held.limiterMs ).toBeGreaterThanOrEqual( limiterHoldMs - 50 );
				expect( held.limiterMs ).toBeLessThanOrEqual( held.ms + 50 );
			} else expect( held ).not.toHaveProperty( 'limiterMs' );
		}
		// The next wait finds nothing left of a request that ended before it began.
		if ( ! pending ) {
			await page.waitForTimeout( 500 );
			await waitForRenderIdle( page, async () => {} );
			expect( waits.at( -1 ) ).toMatchObject( { wait: 'render-quiet', reason: 'quiet' } );
			expect( waits.at( -1 ) ).not.toHaveProperty( 'held' );
		}
		await page.close();
	} );

	it( 'records headers and live worker attribution for requests still open at the deadline', async ( { newPage } ) => {
		const { page, waits } = await settledPage( { newPage } );
		await page.goto( `${ origin }/still` );
		await Promise.all( [
			page.waitForResponse( `${ origin }/headers-only` ),
			page.evaluate( () => { fetch( '/headers-only' ).catch( () => {} ); } ),
		] );
		const started = page.waitForEvent( 'worker' );
		const handle = await page.evaluateHandle( () => new Worker( '/busy-worker.js' ) );
		const worker = await started;
		// Let the existing CDP watcher attach before sending the worker's request.
		for ( let trip = 0; trip < 2; trip++ ) await worker.evaluate( () => 0 );
		await Promise.all( [
			page.waitForRequest( `${ origin }/never` ),
			handle.evaluate( worker => worker.postMessage( 'start' ) ),
		] );
		await waitForNetworkQuiet( page, 'network-quiet', { timeoutMs: 100 } );
		const outcome = recorded( waits, 'network-quiet' );
		expect( outcome?.reason ).toBe( 'deadline' );
		const held = ( path: string ) => outcome?.held?.find( request => request.url === `${ origin }${ path }` );
		expect( held( '/headers-only' ) ).toMatchObject( { pending: true, responseReceived: true } );
		expect( held( '/headers-only' ) ).not.toHaveProperty( 'worker' );
		expect( held( '/never' ) ).toMatchObject( {
			pending: true, responseReceived: false, worker: true, workerAlive: true, workerFinished: false,
		} );
	} );

	it( 'lets both quiet waits end while a background video with a frame is still streaming', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		const mediaSettled = vi.fn();
		const recordMediaSettled = ( request: Request ) => { if ( request.resourceType() === 'media' ) mediaSettled(); };
		page.on( 'requestfinished', recordMediaSettled );
		page.on( 'requestfailed', recordMediaSettled );
		const requested = page.waitForRequest( request => request.resourceType() === 'media' );
		await page.goto( `${ origin }/background-video`, { waitUntil: 'commit' } );
		await requested;
		await Promise.all( [ waitForNetworkQuiet( page, 'network-quiet' ), waitForRenderIdle( page, async () => {} ) ] );
		expect( await page.locator( 'video' ).evaluate( ( video: HTMLVideoElement ) => ({ ready: video.readyState >= video.HAVE_CURRENT_DATA, error: !! video.error }) ) ).toEqual( { ready: true, error: false } );
		expect( mediaSettled ).not.toHaveBeenCalled();
		for ( const wait of [ 'network-quiet', 'render-quiet' ] ) {
			const outcome = recorded( waits, wait );
			expect( outcome?.reason, wait ).toBe( 'quiet' );
			expect( outcome?.held?.map( request => request.type ) ?? [] ).not.toContain( 'media' );
		}
		// When other traffic forces a deadline, only the actual blocker is named.
		await Promise.all( [
			page.waitForRequest( request => request.url() === `${ origin }/never` ),
			page.evaluate( () => { fetch( '/never' ).catch( () => {} ); } ),
		] );
		await waitForNetworkQuiet( page, 'network-quiet', { quietMs: 50, timeoutMs: 250 } );
		expect( waits.at( -1 ) ).toMatchObject( { reason: 'deadline', held: [ { type: 'fetch', url: `${ origin }/never`, pending: true } ] } );
		expect( waits.at( -1 )?.held ).toHaveLength( 1 );
	} );

	it( 'keeps both quiet waits held while a video is still waiting for its first frame', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/still` );
		await Promise.all( [
			page.waitForRequest( request => request.resourceType() === 'media' ),
			page.evaluate( () => {
				const video = document.createElement( 'video' );
				video.src = '/never';
				document.body.append( video );
			} ),
		] );
		await Promise.all( [
			waitForNetworkQuiet( page, 'network-quiet', { quietMs: 50, timeoutMs: 250 } ),
			waitForRenderIdle( page, async () => {}, 50, 250 ),
		] );
		expect( await page.locator( 'video' ).evaluate( ( video: HTMLVideoElement ) => ({ ready: video.readyState >= video.HAVE_CURRENT_DATA, error: !! video.error }) ) ).toEqual( { ready: false, error: false } );
		for ( const wait of [ 'network-quiet', 'render-quiet' ] ) {
			expect( recorded( waits, wait ) ).toMatchObject( { reason: 'deadline', held: [ { type: 'media', url: `${ origin }/never`, pending: true } ] } );
		}
	} );

	it( 'restarts both quiet windows when media finishes before its frame is proven ready', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		const quietMs = 500;
		const path = '/late-frame.webm';
		await page.goto( `${ origin }/still` );
		let finishedAt: number | undefined;
		page.on( 'requestfinished', request => {
			if ( request.url() === `${ origin }${ path }` ) finishedAt = Date.now();
		} );
		await Promise.all( [
			page.waitForRequest( request => request.resourceType() === 'media' ),
			page.evaluate( src => {
				const video = document.createElement( 'video' );
				video.src = src;
				document.body.append( video );
			}, path ),
		] );
		await Promise.all( [
			waitForNetworkQuiet( page, 'network-quiet', { quietMs } ),
			waitForRenderIdle( page, async () => {}, quietMs ),
		] );
		expect( finishedAt ).toBeTypeOf( 'number' );
		for ( const wait of [ 'network-quiet', 'render-quiet' ] ) {
			const outcome = recorded( waits, wait );
			expect( outcome?.reason, wait ).toBe( 'quiet' );
			expect( finishedAt! - ( outcome!.at - outcome!.ms ) ).toBeGreaterThan( quietMs );
			// The test's listener and the wait read the clock a moment apart.
			expect( outcome!.at - finishedAt! ).toBeGreaterThanOrEqual( quietMs - 20 );
			expect( outcome?.held ).toEqual( [ expect.objectContaining( { type: 'media', url: `${ origin }${ path }`, pending: false } ) ] );
		}
	} );

	it( 'bounds the lazy-load hydration window by quiet, not by raw networkidle', async ({ newPage }) => {
		const { page, waits } = await settledPage({ newPage });
		await page.goto( `${ origin }/`, { waitUntil: 'load', timeout: 15_000 } );
		const started = Date.now();
		const interruption = await triggerLazyLoad( page, true );
		const elapsed = Date.now() - started;
		expect( interruption ).toBeNull();
		expect( recorded( waits, 'render-quiet' ) ).toEqual( expect.objectContaining( { reason: 'quiet' } ) );
		expect( recorded( waits, 'render-quiet' )?.ms ).toBeLessThan( 4_000 );
		expect( elapsed ).toBeLessThan( 6_000 );
		await page.close();
	}, 30_000 );

	it( 'gives code a worker fetched from another origin time to run', async ({ newPage, serve }) => {
		const cdn = await serve( ( _request, response ) => {
			response.setHeader( 'access-control-allow-origin', '*' );
			setTimeout( () => response.end( 'setTimeout( () => postMessage( "moved" ), 300 )' ), HELD_DATA_MS );
		} );
		const site = await serve( ( request, response ) => {
			if ( request.url === '/worker.js' ) {
				response.setHeader( 'content-type', 'text/javascript' );
				response.end( `fetch( '${ cdn.origin }/router.min.js' ).then( r => r.text() ).then( code => ( 0, eval )( code ) );` );
				return;
			}
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><link rel="icon" href="data:,"><h1>Group</h1>
				<script>new Worker( '/worker.js' ).onmessage = () => history.pushState( {}, '', '/group/about' );</script>` );
		} );
		const { page } = await settledPage({ newPage });
		await page.goto( `${ site.origin }/group` );
		await waitForStable( page );
		expect( new URL( page.url() ).pathname ).toBe( '/group/about' );
	} );
} );
