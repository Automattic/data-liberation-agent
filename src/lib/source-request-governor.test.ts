import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSourceTransportThrottle, parseRetryAfter, SOURCE_REQUEST_GOVERNOR_DEFAULTS, SourceRequestGovernor, SourceRequestGovernors } from './source-request-governor.js';

const ok = () => ( { status: 200, headers: new Headers() } );
const throttle = ( retryAfter?: string, status = 429 ) => ( { status, headers: new Headers( retryAfter === undefined ? {} : { 'retry-after': retryAfter } ) } );
const tick = () => new Promise( resolve => setTimeout( resolve, 0 ) );

afterEach( () => vi.useRealTimers() );

describe( 'parseRetryAfter', () => {
	const now = Date.parse( '2026-01-01T00:00:00Z' );

	it( 'reads delta-seconds and HTTP dates', () => {
		expect( parseRetryAfter( '0', { now } ) ).toBe( 0 );
		expect( parseRetryAfter( '3', { now } ) ).toBe( 3000 );
		expect( parseRetryAfter( ' 1.5 ', { now } ) ).toBe( 1500 );
		expect( parseRetryAfter( 'Thu, 01 Jan 2026 00:00:05 GMT', { now } ) ).toBe( 5000 );
		// A date in the past means "now".
		expect( parseRetryAfter( 'Wed, 31 Dec 2025 23:59:00 GMT', { now } ) ).toBe( 0 );
	} );

	it( 'caps the wait at the documented maximum', () => {
		expect( parseRetryAfter( '86400', { now } ) ).toBe( SOURCE_REQUEST_GOVERNOR_DEFAULTS.maxRetryAfterMs );
		expect( parseRetryAfter( '10', { now, maxMs: 2000 } ) ).toBe( 2000 );
		expect( parseRetryAfter( 'Fri, 02 Jan 2026 00:00:00 GMT', { now, maxMs: 2000 } ) ).toBe( 2000 );
	} );

	it( 'falls back for a missing or invalid header', () => {
		expect( parseRetryAfter( null, { now } ) ).toBe( SOURCE_REQUEST_GOVERNOR_DEFAULTS.fallbackRetryAfterMs );
		expect( parseRetryAfter( undefined, { now, fallbackMs: 250 } ) ).toBe( 250 );
		expect( parseRetryAfter( '', { now, fallbackMs: 250 } ) ).toBe( 250 );
		expect( parseRetryAfter( 'soon', { now, fallbackMs: 250 } ) ).toBe( 250 );
		expect( parseRetryAfter( '-5', { now, fallbackMs: 250 } ) ).toBe( 250 );
	} );
} );

describe( 'SourceRequestGovernor', () => {
	it('backs off on transport resets across browser and HTTP callers, then recovers browser fan-out without forgetting the rate ceiling', async () => {
		vi.useFakeTimers();
		const governor = new SourceRequestGovernor('https://source.example', { concurrency: 2, recoveryStep: 1 });
		for (const message of ['ECONNRESET', 'ECONNREFUSED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_REFUSED', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'body length mismatch', 'route.fetch: socket hang up']) {
			expect(isSourceTransportThrottle(new Error(message))).toBe(true);
		}
		expect(isSourceTransportThrottle(new Error('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNRESET' }) }))).toBe(true);
		expect(isSourceTransportThrottle(new Error('Timeout 30000ms exceeded'))).toBe(false);
		const reset = new Error('route.fetch: read ECONNRESET');
		const task = vi.fn().mockRejectedValueOnce(reset).mockResolvedValue(ok());
		const pending = governor.run(task, { browser: true });
		await vi.advanceTimersByTimeAsync(0);
		expect(governor.concurrency).toBe(1);
		expect(governor.throttleEvents).toBe(1);
		const http = vi.fn(async () => ok());
		const other = governor.run(http);
		await vi.advanceTimersByTimeAsync(999);
		expect(task).toHaveBeenCalledTimes(1);
		expect(http).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await vi.runAllTimersAsync();
		await Promise.all([pending, other]);
		expect(governor.concurrency).toBe(2);
		let active = 0;
		let peak = 0;
		const fanout = Promise.all(Array.from({ length: 20 }, () => governor.run(async () => {
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			active--;
			return ok();
		}, { browser: true })));
		await vi.runAllTimersAsync();
		await fanout;
		expect(peak).toBe(1);
		expect(governor.isBrowserThrottled).toBe(false);
		expect(governor.stats().learnedRateCeiling).toBe(0.5);
	});
	it( 'bounds requests in flight, drops to one after a throttle and recovers on successes', async () => {
		const governor = new SourceRequestGovernor( 'https://source.example', { concurrency: 4, recoveryStep: 2 } );
		let active = 0;
		let peak = 0;
		const request = ( result: () => { status: number; headers: Headers } ) => governor.run( async () => {
			active++;
			peak = Math.max( peak, active );
			await new Promise( resolve => setTimeout( resolve, 5 ) );
			active--;
			return result();
		}, { maxAttempts: 1 } );
		await Promise.all( Array.from( { length: 8 }, () => request( ok ) ) );
		expect( peak ).toBe( 4 );

		await request( () => throttle( '0' ) );
		expect( governor.throttleEvents ).toBe( 1 );
		expect( governor.concurrency ).toBe( 1 );
		peak = 0;
		await Promise.all( Array.from( { length: 2 }, () => request( ok ) ) );
		expect( peak ).toBe( 1 );
		// Two successes per step: 1 → 2 after the first pair, then 3, then 4.
		expect( governor.concurrency ).toBe( 2 );
		await Promise.all( Array.from( { length: 4 }, () => request( ok ) ) );
		expect( governor.concurrency ).toBe( 4 );
		peak = 0;
		await Promise.all( Array.from( { length: 8 }, () => request( ok ) ) );
		expect( peak ).toBe( 1 );
	} );

	it( 'retries a throttled request itself after its Retry-After', async () => {
		vi.useFakeTimers();
		const governor = new SourceRequestGovernor( 'https://source.example' );
		const task = vi.fn( async ( attempt: number ) => attempt < 3 ? throttle( attempt === 1 ? '2' : undefined, attempt === 1 ? 429 : 503 ) : ok() );
		let settled: Awaited< ReturnType< typeof governor.run > > | undefined;
		void governor.run( task ).then( result => { settled = result; } );
		await vi.advanceTimersByTimeAsync( 0 );
		expect( task ).toHaveBeenCalledTimes( 1 );
		await vi.advanceTimersByTimeAsync( 1999 );
		expect( task ).toHaveBeenCalledTimes( 1 );
		await vi.advanceTimersByTimeAsync( 1 );
		expect( task ).toHaveBeenCalledTimes( 2 );
		// No Retry-After on the 503: the fallback wait.
		await vi.advanceTimersByTimeAsync( 2000 );
		expect( task ).toHaveBeenCalledTimes( 3 );
		expect( settled ).toMatchObject( { response: { status: 200 }, attempts: 3, throttles: 2 } );
		expect( governor.throttleEvents ).toBe( 2 );
	} );

	it( 'pauses every caller of the origin, not only the throttled one', async () => {
		vi.useFakeTimers();
		const governor = new SourceRequestGovernor( 'https://source.example' );
		await governor.run( async () => throttle( '1' ), { maxAttempts: 1 } );
		const other = vi.fn( async () => ok() );
		void governor.run( other );
		await vi.advanceTimersByTimeAsync( 999 );
		expect( other ).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync( 1001 );
		expect( other ).toHaveBeenCalledTimes( 1 );
	} );

	it( 'stops after maxAttempts and returns the last throttle response', async () => {
		const governor = new SourceRequestGovernor( 'https://source.example' );
		const throttles: Array< number | undefined > = [];
		const result = await governor.run( async () => throttle( '0', 503 ), { maxAttempts: 3, onThrottle: status => throttles.push( status ) } );
		expect( result ).toMatchObject( { response: { status: 503 }, attempts: 3, throttles: 3 } );
		expect( throttles ).toEqual( [ 503, 503, 503 ] );
	} );

	it( 'cancels the unread body of a throttle response it retries, and leaves the returned one readable', async () => {
		// An unread fetch body pauses undici's parser; a source that then closes
		// the socket crashes Node 22 with `assert(!this.paused)`.
		const governor = new SourceRequestGovernor( 'https://source.example' );
		const cancelled: number[] = [];
		const response = ( status: number, attempt: number ) => new Response(
			new ReadableStream( { pull: controller => controller.enqueue( new Uint8Array( 1 ) ), cancel: () => { cancelled.push( attempt ); } } ),
			{ status, headers: { 'retry-after': '0' } }
		);
		const retried = await governor.run( async attempt => response( attempt < 3 ? 503 : 200, attempt ) );
		expect( retried.attempts ).toBe( 3 );
		expect( cancelled ).toEqual( [ 1, 2 ] );
		expect( retried.response.bodyUsed ).toBe( false );
		cancelled.length = 0;
		const exhausted = await governor.run( async attempt => response( 429, attempt ), { maxAttempts: 2 } );
		expect( cancelled ).toEqual( [ 1 ] );
		expect( exhausted.response.bodyUsed ).toBe( false );
	} );

	it( 'rejects promptly when the deadline aborts a throttle wait or a queued request', async () => {
		const governor = new SourceRequestGovernor( 'https://source.example', { concurrency: 1 } );
		const deadline = AbortSignal.timeout( 50 );
		const started = Date.now();
		const task = vi.fn( async () => throttle( '30' ) );
		await expect( governor.run( task, { signal: deadline } ) ).rejects.toBeDefined();
		expect( Date.now() - started ).toBeLessThan( 1000 );
		expect( task ).toHaveBeenCalledTimes( 1 );

		const busy = new SourceRequestGovernor( 'https://source.example', { concurrency: 1 } );
		let release!: () => void;
		const holding = busy.run( () => new Promise< { status: number; headers: Headers } >( resolve => { release = () => resolve( ok() ); } ) );
		await tick();
		const controller = new AbortController();
		const queued = vi.fn( async () => ok() );
		const waiting = busy.run( queued, { signal: controller.signal } );
		controller.abort( new Error( 'deadline' ) );
		await expect( waiting ).rejects.toThrow( 'deadline' );
		release();
		await holding;
		expect( queued ).not.toHaveBeenCalled();
		// An already-aborted signal never starts a request.
		await expect( busy.run( queued, { signal: controller.signal } ) ).rejects.toThrow( 'deadline' );
	} );

	it( 'releases its slot when the task throws', async () => {
		const governor = new SourceRequestGovernor( 'https://source.example', { concurrency: 1 } );
		await expect( governor.run( async () => { throw new Error( 'reset' ); } ) ).rejects.toThrow( 'reset' );
		await expect( governor.run( async () => ok() ) ).resolves.toMatchObject( { attempts: 1 } );
	} );
} );

describe( 'SourceRequestGovernor throttle episodes', () => {
	// One transient throttle (a single 429 or reset) paces the origin for a
	// bounded window; a throttle after the window has ended keeps pacing for good.
	it.each( [
		{ name: 'paces inside the recovery window of one throttle', throttleAt: [ 0 ], measureAt: 5_000, paced: true },
		{ name: 'stops pacing after one transient throttle', throttleAt: [ 0 ], measureAt: 31_000, paced: false },
		{ name: 'treats a burst of throttles as one transient episode', throttleAt: [ 0, 1_000, 2_000 ], measureAt: 33_000, paced: false },
		{ name: 'keeps pacing for the rest of the capture after a second episode', throttleAt: [ 0, 31_000 ], measureAt: 300_000, paced: true },
	] )( '$name', async ( { throttleAt, measureAt, paced } ) => {
		vi.useFakeTimers();
		const governor = new SourceRequestGovernor( 'https://source.example', { recoveryStep: 1 } );
		const started = Date.now();
		await Promise.all( Array.from( { length: 10 }, () => governor.run( async () => ok() ) ) );
		for ( const at of throttleAt ) {
			await vi.advanceTimersByTimeAsync( Math.max( 0, started + at - Date.now() ) );
			const retried = governor.run( vi.fn().mockResolvedValueOnce( throttle( '0' ) ).mockResolvedValue( ok() ) );
			await vi.advanceTimersByTimeAsync( 1_000 );
			await retried;
		}
		await vi.advanceTimersByTimeAsync( Math.max( 0, started + measureAt - Date.now() ) );
		const before = Date.now();
		const sequence = ( async () => {
			for ( let i = 0; i < 3; i++ ) await governor.run( async () => ok() );
			return Date.now() - before;
		} )();
		await vi.advanceTimersByTimeAsync( 10_000 );
		// Paced admissions are spaced at the learned ceiling; unpaced ones start at once.
		expect( await sequence > 0 ).toBe( paced );
	} );
} );

describe( 'SourceRequestGovernor admission order', () => {
	type Load = 'native' | 'asset' | 'frame' | 'document' | 'native-document';
	const repeat = ( load: Load, count: number ) => Array.from( { length: count }, () => load );
	// Ten requests in the first second teach a ceiling of about 5 req/s.
	it.each< { name: string; throttles: number; queued: Load[]; admitted: Load[] } >( [
		{ name: 'admits a late document ahead of queued subresources under a persistent ceiling', throttles: 2, queued: [ ...repeat( 'native', 40 ), 'document' ], admitted: [ 'document', ...repeat( 'native', 40 ) ] },
		{ name: 'admits a document the browser loads natively first as well', throttles: 2, queued: [ ...repeat( 'native', 5 ), 'native-document' ], admitted: [ 'native-document', ...repeat( 'native', 5 ) ] },
		{ name: 'admits a document first inside a transient episode', throttles: 1, queued: [ ...repeat( 'native', 5 ), 'document' ], admitted: [ 'document', ...repeat( 'native', 5 ) ] },
		{ name: 'keeps subresources progressing behind many documents', throttles: 2, queued: [ ...repeat( 'native', 3 ), ...repeat( 'document', 7 ) ], admitted: [ ...repeat( 'document', 3 ), 'native', ...repeat( 'document', 3 ), 'native', 'document', 'native' ] },
		{ name: 'keeps arrival order for iframe documents and assets', throttles: 2, queued: [ ...repeat( 'native', 3 ), 'frame', 'asset' ], admitted: [ ...repeat( 'native', 3 ), 'frame', 'asset' ] },
		{ name: 'keeps arrival order, unpaced, without a throttle', throttles: 0, queued: [ ...repeat( 'native', 5 ), 'document' ], admitted: [ ...repeat( 'native', 5 ), 'document' ] },
	] )( '$name', async ( { throttles, queued, admitted } ) => {
		vi.useFakeTimers();
		const governor = new SourceRequestGovernor( 'https://source.example', { recoveryStep: 1 } );
		await Promise.all( Array.from( { length: 10 }, () => governor.run( async () => ok() ) ) );
		for ( let episode = 0; episode < throttles; episode++ ) {
			if ( episode ) await vi.advanceTimersByTimeAsync( 31_000 );
			await governor.run( async () => throttle( '0' ), { maxAttempts: 1 } );
		}
		expect( governor.isRateCeilingPersistent ).toBe( throttles > 1 );
		const starts: Array< { load: Load; at: number } > = [];
		const started = ( load: Load ) => starts.push( { load, at: Date.now() } );
		const pending = queued.map( load => {
			if ( load === 'native' ) return governor.pace().then( () => started( load ) );
			if ( load === 'native-document' ) return governor.pace( undefined, true ).then( () => started( load ) );
			return governor.run( async () => { started( load ); return ok(); }, {
				browser: true,
				category: load === 'asset' ? 'asset-original' : 'document',
				...( load === 'frame' ? { attribution: { document: false } } : {} ),
			} );
		} );
		await vi.advanceTimersByTimeAsync( 20_000 );
		await Promise.all( pending );
		expect( starts.map( start => start.load ) ).toEqual( admitted );
		// Order changes who goes next, never how fast: one start per ceiling interval.
		const ceiling = governor.stats().learnedRateCeiling;
		const gaps = starts.slice( 1 ).map( ( start, index ) => start.at - starts[ index ]!.at );
		if ( ceiling === undefined ) expect( Math.max( ...gaps ) ).toBe( 0 );
		else expect( Math.min( ...gaps ) ).toBeGreaterThanOrEqual( 1000 / ceiling );
	} );
} );

describe( 'source throttle cooldown', () => {
	it.each(['recovers', 'stays refused', 'short deadline', 'no deadline'])('%s', async outcome => {
		const requests: { method: string; path: string; at: number }[] = [];
		const server = createServer((req, res) => {
			requests.push({ method: req.method!, path: req.url!, at: Date.now() });
			const served = requests.length <= 40 || (outcome === 'recovers' && requests.length >= 45);
			res.writeHead(served ? 200 : 429, { 'Retry-After': requests.length === 44 ? '0.12' : '0' });
			res.end(served ? req.url : 'slow down');
		});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const address = server.address() as { port: number };
			const origin = `http://127.0.0.1:${address.port}`;
			const governor = new SourceRequestGovernor(origin, {
				captureDeadline: outcome === 'no deadline' ? undefined : Date.now() + (outcome === 'short deadline' ? 30_000 : 120_000),
				throttlePausesMs: [80, 100, 140], fallbackRetryAfterMs: 0, maxRetryAfterMs: 60, recoveryWindowMs: 10,
			});
			const admissions: number[] = [];
			const get = async (path: string, signal?: AbortSignal) => {
				const { response } = await governor.run(() => {
					admissions.push(Date.now());
					return fetch(origin + path);
				}, { routeUrl: origin + path, maxAttempts: 1, signal });
				return { status: response.status, body: await response.text() };
			};
			await Promise.all(Array.from({ length: 40 }, () => get('/inventory')));
			for (const path of ['/a', '/b', '/c']) expect((await get(path)).status).toBe(429);
			const home = get('/');
			if (outcome === 'recovers') {
				await vi.waitFor(() => expect(governor.throttlePauseSignal.aborted).toBe(true), { interval: 5 });
				const localTimeout = vi.fn();
				const cancelTimeout = governor.scheduleTimeout(localTimeout, 70);
				await new Promise(resolve => setTimeout(resolve, 80));
				expect(localTimeout).not.toHaveBeenCalled();
				cancelTimeout();
				const signal = new AbortController();
				const cancelled = expect(get('/cancelled', signal.signal)).rejects.toMatchObject({ name: 'AbortError' });
				signal.abort();
				await cancelled;
				const pages = ['/waiting-a', '/waiting-b', '/waiting-c'];
				const results = await Promise.all([home, ...pages.map(path => get(path))]);
				expect(results).toEqual(['/', ...pages].map(body => ({ status: 200, body })));
				expect(requests.slice(44).map(({ method }) => method)).toEqual(['HEAD', 'GET', 'GET', 'GET', 'GET']);
				expect(requests[44]!.at - requests[43]!.at).toBeGreaterThanOrEqual(120);
				const ceiling = governor.stats().learnedRateCeiling!;
				for (let i = 45; i < admissions.length; i++) expect(admissions[i]! - admissions[i - 1]!).toBeGreaterThanOrEqual(Math.floor(1000 / ceiling) - 1);
				expect(governor.stats()).toMatchObject({ rateCeilingActive: true, throttleWaitMs: expect.any(Number) });
			} else {
				if (outcome === 'no deadline') expect((await home).status).toBe(429);
				else await expect(home).rejects.toMatchObject({ code: 'source_blocked_client', evidence: { throttleWaitMs: expect.any(Number) } });
				await expect(get('/waiting-a')).rejects.toMatchObject({ code: 'source_blocked_client' });
				expect(requests.slice(44).map(({ method }) => method)).toEqual(outcome === 'stays refused' ? ['HEAD', 'HEAD', 'HEAD'] : []);
				if (outcome === 'stays refused') expect(governor.stats().throttleWaitMs).toBeGreaterThanOrEqual(360);
				if (outcome === 'short deadline') expect(governor.stats().throttleWaitMs).toBe(0);
				if (outcome === 'no deadline') expect(governor.stats().throttleWaitMs).toBeUndefined();
			}
		} finally {
			server.closeAllConnections();
			await new Promise<void>(resolve => server.close(() => resolve()));
		}
	});
});

describe( 'SourceRequestGovernors', () => {
	it( 'hands every pass the same governor for one origin', () => {
		const governors = new SourceRequestGovernors();
		const first = governors.forOrigin( 'https://source.example/a/', { concurrency: 3 } );
		expect( governors.forOrigin( 'https://source.example/b/', { concurrency: 9 } ) ).toBe( first );
		expect( first.maxConcurrency ).toBe( 3 );
		expect( governors.forOrigin( 'https://other.example/' ) ).not.toBe( first );
	} );
} );
