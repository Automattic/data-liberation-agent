import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ExportTimeBudget } from './capture-export-time-budget.js';
import { exportWebsiteCapture } from './capture-export.js';
import { EXPORT_PUBLICATION_OWNED } from './export-publication.js';
import { MEDIA_QUEUE_SCHEMA } from './diagnostics/schemas.js';
import { deferredMediaPath } from './media-queue.js';
import { DEFAULT_CAPTURE_TIME_BUDGET_MS } from './route-budget.js';
import { CAPTURE_BUDGET_DRAIN_MS, CAPTURE_BUDGET_MAX_GRACE_MS, captureEnrichmentDeadline, captureTimeBudgetWindow, deriveRouteDeadlineMs, ROUTE_DEADLINE_MIN_MS, RouteDeadlines, RouteTimeBudget, routeProfileTimeoutDiagnostic, routeTimeoutDiagnostic, validateRouteDeadlineMs, validateTimeBudgetMs, type RouteDeadlineAbandonment } from './capture-time-budget.js';
import { isUsableCapture, missingRoutes } from './capture-usability.js';

describe( 'capture time budget window', () => {
	it.each( [
		[ undefined, 3, 41_000 ],
		[ 0, 3, 41_000 ],
		[ 6_000, 0, 41_000 ],
		[ 6_000, 1, 35_000 ],
		[ 6_000, 3, 23_000 ],
		[ 20_000, 3, -19_000 ],
	] )( 'holds %sms per captured route (%s routes)', ( reserve, routes, deadline ) => {
		expect( captureEnrichmentDeadline( captureTimeBudgetWindow( 1_000, 40_000, reserve ), routes ) ).toBe( deadline );
	} );

	it( 'has no enrichment deadline without a capture budget', () => {
		expect( captureEnrichmentDeadline( undefined, 3 ) ).toBeUndefined();
	} );

	it( 'closes admission a grace window before the budget: 25% of it, at most 60s', () => {
		expect( captureTimeBudgetWindow( 1_000, 40_000 ) ).toEqual( { timeBudgetMs: 40_000, admitUntil: 31_000, abandonAt: 41_000 } );
		expect( captureTimeBudgetWindow( 0, 900_000 ) ).toEqual( { timeBudgetMs: 900_000, admitUntil: 900_000 - CAPTURE_BUDGET_MAX_GRACE_MS, abandonAt: 900_000 } );
		expect( captureTimeBudgetWindow( 0, 1 ) ).toEqual( { timeBudgetMs: 1, admitUntil: 1, abandonAt: 1 } );
	} );

	it.each( [ 'timeBudgetMs', 'exportBudgetMs' ] as const )( '%s accepts only a positive integer number of milliseconds', option => {
		expect( () => validateTimeBudgetMs( undefined, option ) ).not.toThrow();
		expect( () => validateTimeBudgetMs( 1, option ) ).not.toThrow();
		for ( const invalid of [ 0, -5, 1.5, Number.POSITIVE_INFINITY, '60000' ] )
			expect( () => validateTimeBudgetMs( invalid, option ) ).toThrow( `${ option } must be a positive integer` );
	} );
} );

describe( 'RouteTimeBudget', () => {
	const window = { timeBudgetMs: 100, admitUntil: 75, abandonAt: 100 };

	it( 'always admits the entrypoint and closes once admission time has passed', () => {
		let now = 80;
		const budget = new RouteTimeBudget( window, 'https://example.test/', () => now );
		expect( budget.admits( 'https://example.test/about' ) ).toBe( false );
		expect( budget.admits( 'https://example.test/' ) ).toBe( true );
		// Not closed until the entrypoint has started, so it is never skipped.
		expect( budget.closed() ).toBe( false );
		budget.start( 'https://example.test/' );
		expect( budget.closed() ).toBe( true );
		now = 10;
		expect( budget.admits( 'https://example.test/about' ) ).toBe( true );
	} );

	it.each( [
		[ 'without a reserve', undefined, false, 44 ],
		[ 'with an explicit zero reserve', 0, false, 44 ],
		[ 'with a 5s reserve, clock-only admission', 5_000, false, 6 ],
		[ 'with a 5.5s reserve, clock-only admission', 5_500, false, 6 ],
		[ 'with a 5s reserve, projected admission', 5_000, true, 6 ],
		[ 'with a 5.5s reserve, projected admission', 5_500, true, 5 ],
		// Each route leaves 20s of asset downloads: the last route admitted still gets its images before the deadline.
		[ 'with an asset backlog, projected admission', undefined, true, 39, { queuedMs: 0, perRouteMs: 20_000 } ],
		[ 'with both a reserve and an asset backlog', 5_000, true, 5, { queuedMs: 0, perRouteMs: 20_000 } ],
		[ 'with queued assets that drain while the route runs', undefined, true, 44, { queuedMs: 1_000, perRouteMs: 0 } ],
		[ 'with an asset backlog, clock-only admission', undefined, false, 44, { queuedMs: 0, perRouteMs: 20_000 } ],
	] as const )( 'closes admission once the per-route reserve no longer fits: %s', ( _name, reserve, projectAdmission, admitted, assets? ) => {
		let now = 0;
		const entrypoint = 'https://example.test/';
		const budget = new RouteTimeBudget( { timeBudgetMs: 60_000, ...( reserve !== undefined ? { routeReserveMs: reserve } : {} ), ...( assets ? { assetBacklog: () => assets } : {} ), admitUntil: 45_000, abandonAt: 60_000, projectAdmission }, entrypoint, () => now );
		// One route takes 1s; every route finishes before the next candidate is checked.
		const capture = ( url: string ): void => {
			budget.start( url );
			now += 1_000;
			budget.finish( url );
		};
		expect( budget.admits( entrypoint ) ).toBe( true );
		capture( entrypoint );
		let count = 0;
		while ( budget.admits( `https://example.test/${ count + 1 }` ) ) {
			count++;
			capture( `https://example.test/${ count }` );
			// The entrypoint stays admitted even while every other route is refused.
			expect( budget.admits( entrypoint ) ).toBe( true );
		}
		expect( count ).toBe( admitted );
		expect( budget.admits( entrypoint ) ).toBe( true );
	} );

	it( 'reserves only new checkpoint routes while retaining projection and asset-tail checks', () => {
		const entrypoint = 'https://example.test/';
		let assets = { queuedMs: 0, perRouteMs: 0 };
		const budget = new RouteTimeBudget( {
			...captureTimeBudgetWindow( 0, 600_000, 140_000 ), checkpoint: true,
			projectAdmission: true, assetBacklog: () => assets,
		}, entrypoint, () => 10_000 );
		for ( const url of [ entrypoint, 'https://example.test/one', 'https://example.test/two' ] ) budget.reuse( url );
		const last = 'https://example.test/last';
		expect( budget.admits( last ) ).toBe( true );
		assets = { queuedMs: 600_000, perRouteMs: 1_000 };
		expect( budget.admits( last ) ).toBe( false );
		expect( budget.diagnostics( [ last ] )[ 0 ].code ).toBe( 'route_capture_skipped_budget' );
	} );

	it( 'admits routes after a slow entrypoint: its one-time cost does not project onto later routes', () => {
		let now = 0;
		const entrypoint = 'https://example.test/';
		const budget = new RouteTimeBudget( { ...captureTimeBudgetWindow( 0, DEFAULT_CAPTURE_TIME_BUDGET_MS ), projectAdmission: true }, entrypoint, () => now );
		// The entrypoint runs alone and pays one-time work — shared chrome,
		// dialog and interaction probing, observation — finishing 8.65 minutes
		// into the 17 minute budget.
		budget.start( entrypoint );
		now = 519_000;
		budget.finish( entrypoint );
		// A typical route fits in what remains of the admission window (about
		// 16 minutes), and so does the next once the projection rests on
		// non-entrypoint evidence alone.
		expect( budget.admits( 'https://example.test/about' ) ).toBe( true );
		budget.start( 'https://example.test/about' );
		now += 195_000;
		budget.finish( 'https://example.test/about' );
		expect( budget.admits( 'https://example.test/next' ) ).toBe( true );
	} );

	it( 'does not project a timed-out optional probe onto later routes', () => {
		let now = 0;
		const entrypoint = 'https://example.test/';
		const budget = new RouteTimeBudget( { timeBudgetMs: 100, admitUntil: 75, abandonAt: 100, projectAdmission: true }, entrypoint, () => now );
		budget.start( entrypoint );
		budget.finish( entrypoint );
		budget.start( 'https://example.test/a' );
		now = 50;
		budget.finish( 'https://example.test/a', 45 );
		expect( budget.admits( 'https://example.test/b' ) ).toBe( true );
		now = 76;
		expect( budget.admits( 'https://example.test/b' ) ).toBe( false );
	} );

	it( 'reports reserve-skipped routes as budget skips naming the reserve, under clock-only and projected admission', () => {
		const entrypoint = 'https://example.test/';
		const window = { timeBudgetMs: 60_000, routeReserveMs: 5_000, admitUntil: 45_000, abandonAt: 60_000 };
		const budget = new RouteTimeBudget( window, entrypoint, () => 50_000 );
		budget.start( entrypoint );
		const reason = 'capture time budget 60000ms with 5000ms reserved per route: route admission closed 45000ms into the capture, before this route started';
		const expected = ( url: string ) => ( { code: 'route_capture_skipped_budget', url, reason, unit: 'route', severity: 'error', metrics: { timeBudgetMs: 60_000 } } );
		expect( budget.diagnostics( [ entrypoint, 'https://example.test/a', 'https://example.test/b' ] ) )
			.toEqual( [ expected( 'https://example.test/a' ), expected( 'https://example.test/b' ) ] );
		// A reserve bounds what capture hands downstream, so projected admission still reports a missing route, not scope omission.
		expect( new RouteTimeBudget( { ...window, projectAdmission: true }, entrypoint, () => 50_000 ).diagnostics( [ 'https://example.test/a' ] ) )
			.toEqual( [ expected( 'https://example.test/a' ) ] );
	} );

	it( 'abandons a stalled route when its deadline passes between the check and the next wait', async () => {
		// A timer can fire a millisecond before the clock reaches the deadline.
		let now = 99;
		const budget = new RouteTimeBudget( { timeBudgetMs: 100, admitUntil: 100, abandonAt: 100 }, '/', () => now );
		budget.start( '/slow' );
		const running = new Set( [ new Promise< void >( () => {} ) ] ), close = async () => { running.clear(); };
		expect( await budget.abandonIfDue( running, close ) ).toBe( false );
		now = 100;
		await budget.wait( running );
		expect( await budget.abandonIfDue( running, close ) ).toBe( true );
	}, 2_000 );

	it( 'abandons running routes at the deadline, but never while the entrypoint runs', async () => {
		let now = 50;
		const budget = new RouteTimeBudget( window, 'https://example.test/', () => now );
		for ( const url of [ 'https://example.test/', 'https://example.test/slow', 'https://example.test/recording' ] ) budget.start( url );
		expect( budget.commit( 'https://example.test/recording' ) ).toBe( true );
		const close = vi.fn( async () => {} );
		const running = new Set( [ new Promise< void >( () => {} ) ] );

		expect( await budget.abandonIfDue( running, close ) ).toBe( false );
		now = 100;
		expect( await budget.abandonIfDue( running, close ) ).toBe( false );
		expect( close ).not.toHaveBeenCalled();

		budget.finish( 'https://example.test/' );
		vi.useFakeTimers();
		try {
			const abandoning = budget.abandonIfDue( running, close );
			await vi.advanceTimersByTimeAsync( CAPTURE_BUDGET_DRAIN_MS );
			expect( await abandoning ).toBe( true );
		} finally {
			vi.useRealTimers();
		}
		expect( close ).toHaveBeenCalledTimes( 1 );
		expect( budget.abandoning ).toBe( true );
		// An abandoned route records nothing; one that already committed keeps its outcome.
		expect( budget.commit( 'https://example.test/slow' ) ).toBe( false );
		expect( budget.diagnostics( [ 'https://example.test/', 'https://example.test/slow', 'https://example.test/recording', 'https://example.test/never' ] ) ).toEqual( [
			{ code: 'route_capture_skipped_budget', url: 'https://example.test/slow', reason: 'capture time budget 100ms: abandoned in flight at the deadline', unit: 'route', severity: 'error', metrics: { timeBudgetMs: 100 } },
			{ code: 'route_capture_skipped_budget', url: 'https://example.test/never', reason: 'capture time budget 100ms: route admission closed 75ms into the capture, before this route started', unit: 'route', severity: 'error', metrics: { timeBudgetMs: 100 } },
		] );
	} );

	it( 'reports skipped routes as missing without counting them against usability', () => {
		const budget = new RouteTimeBudget( window, 'https://example.test/', () => 90 );
		budget.start( 'https://example.test/' );
		const routes = [ 'https://example.test/', ...Array.from( { length: 19 }, ( _, index ) => `https://example.test/${ index }` ) ];
		const missing = missingRoutes( budget.diagnostics( routes ) );
		expect( missing ).toHaveLength( 19 );
		expect( missing[ 0 ] ).toEqual( { url: 'https://example.test/0', code: 'route_capture_skipped_budget', reason: expect.stringContaining( 'capture time budget 100ms' ) } );
		// A deadline that left only the entrypoint is a usable, incomplete capture.
		expect( isUsableCapture( { complete: false, entrypointCaptured: true, missingRoutes: missing, summary: { routesDiscovered: 20 } } ) ).toBe( true );

	} );
} );

describe( 'RouteDeadlines', () => {
	it( 'derives the deadline from the time budget and concurrency, never below the floor; explicit and zero win', () => {
		expect( deriveRouteDeadlineMs( undefined, 60 * 60_000, 3 ) ).toBe( 20 * 60_000 );
		expect( deriveRouteDeadlineMs( undefined, 60_000, 6 ) ).toBe( ROUTE_DEADLINE_MIN_MS );
		expect( deriveRouteDeadlineMs( undefined, undefined, 6 ) ).toBe( ROUTE_DEADLINE_MIN_MS );
		expect( deriveRouteDeadlineMs( 1_500, undefined, 6 ) ).toBe( 1_500 );
		expect( deriveRouteDeadlineMs( 0, 42 * 60_000, 3 ) ).toBe( 0 );
	} );

	it( 'accepts a non-negative integer route deadline (zero disabled)', () => {
		expect( () => validateRouteDeadlineMs( undefined ) ).not.toThrow();
		expect( () => validateRouteDeadlineMs( 0 ) ).not.toThrow();
		for ( const invalid of [ -5, 1.5, Number.POSITIVE_INFINITY, '60000' ] ) expect( () => validateRouteDeadlineMs( invalid ) ).toThrow( RangeError );
	} );

	it( 'abandons a route at its deadline and frees its slot; a finished route is unaffected', async () => {
		vi.useFakeTimers();
		try {
			const abandonedUrls: string[] = [];
			const deadlines = new RouteDeadlines( 1_000, url => abandonedUrls.push( url ) );
			const route = new Promise< void >( () => {} );
			const expiry = deadlines.start( 'https://example.test/slow' );
			deadlines.finish( 'https://example.test/fast' );
			// No abandonment before the deadline.
			expect( deadlines.commit( 'https://example.test/slow' ) ).toBe( true );
			let freed = false;
			void expiry.then( () => { freed = true; } );
			await vi.advanceTimersByTimeAsync( 999 );
			expect( freed ).toBe( false );
			await vi.advanceTimersByTimeAsync( 1 );
			expect( abandonedUrls ).toEqual( [ 'https://example.test/slow' ] );
			expect( freed ).toBe( true );
			// Expired while running the recorded phase: the diagnostic names it.
			deadlines.note( 'https://example.test/slow', 'settle', 'desktop' );
			expect( routeTimeoutDiagnostic( 'https://example.test/slow', 1_000, { phase: 'settle', profile: 'desktop' } ) ).toEqual( {
				code: 'route_capture_timeout', url: 'https://example.test/slow',
				reason: 'route capture deadline 1000ms: abandoned during the "settle" phase in the desktop profile',
				unit: 'route', severity: 'error', metrics: { routeDeadlineMs: 1_000 },
			} );
		} finally {
			vi.useRealTimers();
		}
	} );

	it( 'records nothing for an abandoned route and ignores later phase notes', async () => {
		vi.useFakeTimers();
		try {
			const deadlines = new RouteDeadlines( 500, () => {} );
			const expiry = deadlines.start( 'https://example.test/slow' );
			await vi.advanceTimersByTimeAsync( 500 );
			expect( deadlines.commit( 'https://example.test/slow' ) ).toBe( false );
			// Phases after abandonment belong to nothing.
			deadlines.note( 'https://example.test/slow', 'context', 'desktop' );
			expect( expiry ).toBeInstanceOf( Promise );
		} finally {
			vi.useRealTimers();
		}
	} );
	it( 'names each concurrent profile by the phase it entered last, for profile-scoped rows', async () => {
		vi.useFakeTimers();
		try {
			const abandonments: RouteDeadlineAbandonment[] = [];
			const deadlines = new RouteDeadlines( 500, ( _url, abandonment ) => abandonments.push( abandonment ) );
			void deadlines.start( 'https://example.test/' );
			deadlines.note( 'https://example.test/', 'galleries', 'mobile' );
			// The completed desktop profile noted last; the stalled profile keeps its phase.
			deadlines.note( 'https://example.test/', 'context-close', 'desktop' );
			await vi.advanceTimersByTimeAsync( 500 );
			const [ abandonment ] = abandonments;
			expect( abandonment ).toEqual( { phase: 'context-close', profile: 'desktop', profilePhases: { mobile: 'galleries', desktop: 'context-close' } } );
			expect( routeProfileTimeoutDiagnostic( 'https://example.test/', 500, abandonment!, 'mobile' ) ).toEqual( {
				code: 'route_profile_capture_timeout', url: 'https://example.test/', profile: 'mobile',
				reason: 'route capture deadline 500ms: abandoned during the "galleries" phase in the mobile profile',
				unit: 'profile', severity: 'error', metrics: { routeDeadlineMs: 500 },
			} );
			expect( routeProfileTimeoutDiagnostic( 'https://example.test/', 500, abandonment!, 'print' ).reason )
				.toBe( 'route capture deadline 500ms: abandoned before the print profile started' );
		} finally {
			vi.useRealTimers();
		}
	} );
	it( 'holds the slot until the route finishes when the deadline is disabled', async () => {
		const deadlines = new RouteDeadlines( 0, () => { throw new Error( 'a disabled deadline never abandons' ); } );
		let settled = false;
		const slot = deadlines.start( 'https://example.com/a' ).then( () => { settled = true; } );
		await new Promise( resolve => setTimeout( resolve, 20 ) );
		// The capture loop races this promise against the route to free its
		// slot; settling before the route ends would admit routes past the
		// concurrency limit.
		expect( settled ).toBe( false );
		deadlines.finish( 'https://example.com/a' );
		await slot;
		expect( settled ).toBe( true );
	} );
} );

describe( 'export time budget', () => {
	it.each( [
		{ name: 'has ample time', deadline: 1_000, kept: 5 },
		{ name: 'has room for three pages', deadline: 80, kept: 3 },
		{ name: 'is already past', deadline: -1, kept: 1 },
	] )( '$name', ( { deadline, kept } ) => {
		const outputDir = mkdtempSync( join( tmpdir(), 'export-time-budget-' ) );
		const stderr = vi.spyOn( process.stderr, 'write' );
		try {
			const sourceUrl = 'https://example.test/';
			const urls = [ sourceUrl, ...[ 1, 2, 3, 4 ].map( i => `${ sourceUrl }page-${ i }/` ) ];
			const entries = Object.fromEntries( [ 1, 2, 3, 4, 0 ].map( i => [ urls[ i ], { slug: String( i ), html: `html/${ i }.html` } ] ) );
			for ( const dir of [ 'html', 'screenshots', 'media' ] ) mkdirSync( join( outputDir, dir ) );
			const image = `${ sourceUrl }private.png`;
			const queued = `${ sourceUrl }queued.png`;
			const queuedPath = deferredMediaPath( queued );
			mkdirSync( join( outputDir, 'deferred-media', queuedPath.split( '/' )[ 1 ] ), { recursive: true } );
			writeFileSync( join( outputDir, queuedPath ), 'queued image bytes' );
			writeFileSync( join( outputDir, 'media-queue.json' ), JSON.stringify( { schema: MEDIA_QUEUE_SCHEMA, entries: [ { url: queued, originalUrl: queued, path: queuedPath, status: 'done', attempts: 1, contentType: 'image/png' } ] } ) );
			const localPath = join( outputDir, 'media', 'private.png' );
			writeFileSync( localPath, 'image bytes' );
			writeFileSync( join( outputDir, 'media-stubs.json' ), JSON.stringify( { version: 1, stubs: { [ image ]: { status: 'success', localPath } } } ) );
			writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			for ( const [ i, url ] of urls.entries() ) writeFileSync( join( outputDir, entries[ url ].html ),
				`<!doctype html><html><head><title>Page ${ i }</title></head><body><main><h1>Page ${ i }</h1>${ i === 0 ? '<a href="/page-4/">Last page</a>' : '' }${ i === 4 ? `<img src="${ image }" alt="private"><img src="${ queued }" alt="queued">` : '' }</main>${ i >= 3 ? `<footer>${ 'Shared only by the dropped pages. '.repeat( 12 ) }</footer>` : '' }</body></html>` );
			const snapshot = () => {
				const files = new Map< string, Buffer >();
				const visit = ( path: string ) => {
					const full = join( outputDir, path );
					for ( const entry of readdirSync( full, { withFileTypes: true } ) ) {
						const child = join( path, entry.name );
						if ( entry.isDirectory() ) visit( child );
						else files.set( child, readFileSync( join( outputDir, child ) ) );
					}
				};
				for ( const { path, kind } of EXPORT_PUBLICATION_OWNED ) {
					if ( ! existsSync( join( outputDir, path ) ) ) continue;
					if ( kind === 'directory' ) visit( path );
					else files.set( path, readFileSync( join( outputDir, path ) ) );
				}
				return files;
			};
			const options = { outputDir, sourceUrl, platform: 'default', failures: [], summary: { routesDiscovered: 5, routesCaptured: 5, routesFailed: 0, routesSkipped: 0 } };
			const baseline = kept === 5 ? ( exportWebsiteCapture( options ), snapshot() ) : undefined;
			// Ten milliseconds per route: after collecting three, a fourth needs
			// another 10ms plus 50ms to finish all four, beyond the 80ms deadline.
			let now = 0;
			const exportTimeBudget = new ExportTimeBudget( { startedAt: 0, deadline, now: () => now } );
			const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { ...options, exportTimeBudget, resolveDocumentSelection: () => { now += 10; return undefined; } } ), 'utf8' ) );
			const files = snapshot();
			const lines = stderr.mock.calls.map( ( [ line ] ) => String( line ) ).filter( line => line.startsWith( '[budget] export:' ) );
			if ( baseline ) {
				expect( files ).toEqual( baseline );
				expect( [ ...files.keys() ].some( path => path.startsWith( 'website/parts/' ) ) ).toBe( true );
				expect( files.has( join( 'website', queuedPath ) ) ).toBe( true );
				expect( lines ).toEqual( [] );
			} else {
				expect( receipt.routes.map( ( route: { url: string } ) => route.url ).sort() ).toEqual( urls.slice( 0, kept ).sort() );
				expect( receipt.summary ).toMatchObject( { routesCaptured: kept, routesFailed: 5 - kept, routesSkipped: 0, complete: false } );
				expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( urls.slice( kept ).map( url => ( { url, code: 'route_capture_skipped_budget', reason: expect.stringContaining( 'export time budget' ) } ) ) );
				expect( JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors ).toContainEqual( { sourceUrl, url: urls[ 4 ], reason: 'target route was not captured' } );
				expect( [ ...files.keys() ].filter( path => path.startsWith( 'website/' ) && path.endsWith( '.html' ) ).sort() ).toEqual( [ 'website/index.html', ...urls.slice( 1, kept ).map( url => `website${ new URL( url ).pathname }index.html` ) ] );
				expect( [ ...files.keys() ].some( path => path.includes( 'private.png' ) || path.includes( queuedPath ) ) ).toBe( false );
				expect( receipt.media ).toBeUndefined();
				expect( lines ).toEqual( [ expect.stringMatching( new RegExp( `^\\[budget\\] export: ${ 5 - kept } of 5 routes left out after \\d+ms\\n$` ) ) ] );
			}
		} finally {
			stderr.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
} );
