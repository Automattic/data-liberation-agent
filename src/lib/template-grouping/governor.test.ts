import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { deriveTemplateClusterMembers, groupInventoryTemplates } from './derivation.js';
import { runWithTrustedOrigins } from '../media-fetch/safe-fetch.js';
import { SourceRequestGovernors } from '../source-request-governor.js';
import { templateFingerprint, TEMPLATE_GROUPING_LIMITS } from './index.js';
import { TEMPLATE_GROUPS_SCHEMA } from '../diagnostics/schemas.js';

it( 'stops optional inventory fingerprinting at the first source throttle', async () => {
	const allowed = 2;
	const requested: string[] = [];
	const server = createServer( ( req, res ) => {
		requested.push( req.url! );
		const throttled = requested.length > allowed;
		res.writeHead( throttled ? 429 : 200, { 'content-type': 'text/html', ...( throttled ? { 'retry-after': '0' } : {} ) } );
		res.end( throttled ? 'Too Many Requests' : '<html><body><main>Fixture</main></body></html>' );
	} );
	await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
	const origin = `http://127.0.0.1:${ ( server.address() as import('node:net').AddressInfo ).port }`;
	const urls = [ '/', '/about/', '/contact/', '/news/', '/archive/', '/services/' ].map( path => origin + path );
	const governors = new SourceRequestGovernors( { concurrency: 1 } );
	const governor = governors.forOrigin( origin ); // Keep a single slot so the remaining workers queue.
	const stderr = vi.spyOn( process.stderr, 'write' );
	try {
		const { report } = await runWithTrustedOrigins( [ origin ], () => groupInventoryTemplates( {
			sourceUrl: urls[ 0 ]!, urls, governors, outputDir: '.', wholeInventory: true,
		} ) );
		expect( requested ).toHaveLength( allowed + 1 );
		expect( governor.stats().requestCounts ).toMatchObject( { document: allowed + 1, retry: 0 } );
		expect( report?.throttle.events ).toBe( 1 );
		expect( report?.unfingerprinted ).toEqual( urls.filter( url => ! requested.slice( 0, allowed ).includes( new URL( url ).pathname ) ).map( url =>
			new URL( url ).pathname === requested[ allowed ] ? { url, reason: 'http_status', httpStatus: 429 } : { url, reason: 'throttled' }
		) );
		expect( stderr ).toHaveBeenCalledWith( expect.stringMatching( /\[template-groups\].*fingerprinting stopped after throttle: 4 routes unfingerprinted/ ) );
	} finally {
		stderr.mockRestore();
		server.closeAllConnections();
		await new Promise< void >( done => server.close( () => done() ) );
	}
} );

it( 'does not retry the full inventory after a low-yield feed sample', async () => {
	let requested = 0;
	const server = createServer( ( _req, res ) => {
		requested++;
		res.writeHead( 404 );
		res.end();
	} );
	await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
	const origin = `http://127.0.0.1:${ ( server.address() as import('node:net').AddressInfo ).port }`;
	const { minFetchesBeforeYieldCheck, concurrency } = TEMPLATE_GROUPING_LIMITS;
	const pages = Array.from( { length: minFetchesBeforeYieldCheck + 20 }, ( _, index ) => `${ origin }/page-${ index }/` );
	const posts = Array.from( { length: 20 }, ( _, index ) => ( {
		permalink: `${ origin }/post-${ index }/`, slug: `post-${ index }`, kind: 'post' as const,
		title: '', contentHtml: '', published: '', updated: '', author: '', terms: [],
	} ) );
	const urls = [ ...pages, ...posts.map( post => post.permalink ) ];
	const stderr = vi.spyOn( process.stderr, 'write' );
	try {
		const { report } = await runWithTrustedOrigins( [ origin ], () => groupInventoryTemplates( {
			sourceUrl: urls[ 0 ]!, urls, contentEntries: posts, governors: new SourceRequestGovernors(), outputDir: '.', wholeInventory: true,
		} ) );
		expect( requested ).toBeGreaterThanOrEqual( minFetchesBeforeYieldCheck );
		expect( requested ).toBeLessThanOrEqual( minFetchesBeforeYieldCheck + concurrency );
		expect( report?.coverage.unfingerprinted ).toBe( urls.length );
		const skipped = report?.unfingerprinted.filter( row => row.reason === 'low_yield' ).length;
		expect( skipped ).toBe( urls.length - requested );
		expect( stderr.mock.calls.filter( ( [ chunk ] ) => String( chunk ).startsWith( '[template-groups] stopped early' ) ) ).toEqual( [
		[ `[template-groups] stopped early: too few fetched routes were fingerprinted; ${ skipped } routes not fetched\n` ],
	] );
	} finally {
		stderr.mockRestore();
		server.closeAllConnections();
		await new Promise< void >( done => server.close( () => done() ) );
	}
} );

// Template-cluster derivation shares the capture's source request governor (#1685). No browser; learned-ceiling pacing makes throttled runs take ~20s.
describe( 'template cluster derivation under source throttling', () => {
	const page = ( path: string ) => `<html><head><title>Fixture</title></head><body><article id="post"><h1>${ path }</h1><p>Complete post content.</p></article></body></html>`;

	async function derive( respond: ( path: string, attempt: number ) => { status: number; headers?: Record< string, string > }, runs = 1 ) {
		const parent = join( process.cwd(), '.tmp-test' );
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'cluster-governor-' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const attempts = new Map< string, number >();
		const server = createServer( ( req, res ) => {
			const path = new URL( req.url!, 'http://localhost' ).pathname;
			const attempt = ( attempts.get( path ) ?? 0 ) + 1;
			attempts.set( path, attempt );
			const { status, headers } = respond( path, attempt );
			res.writeHead( status, { 'content-type': 'text/html', ...headers } );
			res.end( status === 200 ? page( path ) : 'Too Many Requests' );
		} );
		await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
		const origin = `http://localtest.me:${ ( server.address() as import('node:net').AddressInfo ).port }`;
		const urls = [ 'representative', 'verification', 'member-a', 'member-b' ].map( slug => `${ origin }/${ slug }/` );
		const entries = Object.fromEntries( urls.slice( 0, 2 ).map( ( url, i ) => {
			writeFileSync( join( outputDir, `screenshots/${ i }.html` ), page( new URL( url ).pathname ) );
			return [ url, { slug: `post-${ i }`, html: `screenshots/${ i }.html`, capturedAt: new Date().toISOString() } ];
		} ) );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const governors = new SourceRequestGovernors();
		try {
			const run = () => deriveTemplateClusterMembers( {
				sourceUrl: urls[ 0 ]!, outputDir, frontierUrls: [], governors,
				report: {
					schema: TEMPLATE_GROUPS_SCHEMA, sourceUrl: urls[ 0 ]!, fingerprint: { version: 1, maxSkeletonDepth: 8 },
					limits: { ...TEMPLATE_GROUPING_LIMITS }, throttle: { events: 0 }, unfingerprinted: [],
					coverage: { routes: 4, fingerprinted: 4, unfingerprinted: 0, groups: 1, singletons: 0 },
					groups: [ { id: 't1', ...templateFingerprint( page( '/representative/' ), urls[ 0 ]! ), representative: urls[ 0 ]!, size: 4, members: urls } ],
				},
			} );
			let result = await run();
			for ( let again = 1; again < runs; again++ ) result = await run();
			return { result, urls, attempts, governor: governors.forOrigin( origin ) };
		} finally {
			await new Promise< void >( done => server.close( () => done() ) );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}

	it( 'still reports members an earlier run derived as derived when the capture is resumed', async () => {
		const { result, urls } = await derive( () => ( { status: 200 } ), 2 );
		expect( result.summary.derivedUrls ).toEqual( urls.slice( 2 ) );
		expect( result.diagnostics.map( row => [ row.code, row.url ] ) ).toEqual( urls.slice( 2 ).map( url => [ 'route_template_derived', url ] ) );
		expect( result.receipt.clusters.map( cluster => cluster.derived.map( member => member.url ) ) ).toEqual( [ urls.slice( 2 ) ] );
		expect( result.receipt.clusters[ 0 ]!.verification?.url ).toBe( urls[ 1 ] );
	}, 60_000 );

	it( 'retries a throttled representative and member, then derives the cluster', async () => {
		const { result, urls, attempts, governor } = await derive( ( _path, attempt ) => attempt === 1 ? { status: 429, headers: { 'retry-after': '0' } } : { status: 200 } );
		expect( result.summary ).toMatchObject( { derived: 2, escalated: 0, unavailable: 0 } );
		expect( result.receipt.clusters[ 0 ]!.derived.map( member => member.url ) ).toEqual( urls.slice( 2 ) );
		for ( const path of [ '/representative/', '/verification/', '/member-a/', '/member-b/' ] ) expect( attempts.get( path ) ).toBeGreaterThanOrEqual( 2 );
		// The run's own governor paced every throttle, attributed to derivation.
		expect( governor.throttleEvents ).toBe( 4 );
		expect( governor.attribution().totals ).toMatchObject( { 'unattributed/template-clusters not_routed': expect.any( Number ) } );
	}, 60_000 );

	it( 'lets verification Retry-After outlast the per-attempt timeout without losing the cluster', async () => {
		const { result, attempts } = await derive( ( path, attempt ) => path === '/verification/' && attempt === 1
			? { status: 429, headers: { 'retry-after': '16' } }
			: { status: 200 } );
		expect( attempts.get( '/verification/' ) ).toBeGreaterThanOrEqual( 2 );
		expect( result.summary ).toMatchObject( { derived: 2, escalated: 0, unavailable: 0 } );
	}, 60_000 );

	it( 'reports a representative the source keeps refusing as source-unavailable, not a template gate', async () => {
		const { result, urls } = await derive( path => path === '/representative/' ? { status: 404 } : { status: 200 } );
		const cluster = result.receipt.clusters[ 0 ]!;
		expect( result.summary ).toMatchObject( { derived: 0, escalated: 0, unavailable: 2 } );
		expect( cluster.escalated ).toEqual( [] );
		expect( cluster.unavailable ).toEqual( urls.slice( 2 ).map( url => ( { url, reason: expect.stringContaining( 'source unavailable: representative HTTP 404' ) } ) ) );
		expect( result.diagnostics.some( diagnostic => /slot_anchor_unmapped/.test( diagnostic.reason ) ) ).toBe( false );
	}, 30_000 );
} );
