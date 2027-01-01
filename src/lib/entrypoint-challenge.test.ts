import { createServer, type RequestListener } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import { captureWebsite } from './capture.js';
import { captureScreenshots } from './screenshot/screenshotter.js';

vi.mock( './media-fetch/safe-fetch.js', async () => {
	const actual = await vi.importActual< typeof import( './media-fetch/safe-fetch.js' ) >( './media-fetch/safe-fetch.js' );
	return { ...actual,
		safeFetch: vi.fn< typeof actual.safeFetch >( async ( url, options ) => new URL( url ).hostname === '127.0.0.1'
			? actual.safeFetch( url, options ) : { finalUrl: url, status: 200, headers: new Headers(), body: Buffer.alloc( 0 ) } ),
		assertPublicHttpUrl( raw: string ) {
			const url = new URL( raw );
			return url.hostname === '127.0.0.1' ? url : actual.assertPublicHttpUrl( raw );
		},
	};
} );

async function entryFixture( handler: RequestListener, run: ( origin: string, outputDir: string ) => Promise< void > ) {
	const server = createServer( handler );
	await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test', 'entrypoint-redirect-' ) );
	try {
		await run( origin, outputDir );
	} finally {
		server.closeAllConnections();
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}

const loginForm = '<form><label>Password <input type="password"></label><button>Sign in</button></form>';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'stops at a redirected password gate before discovery or route capture', async () => {
	const requests: string[] = [];
	await entryFixture( ( request, response ) => {
		requests.push( request.url! );
		if ( request.url === '/' ) return void response.writeHead( 302, { location: '/login' } ).end();
		response.writeHead( 200, { 'content-type': 'text/html' } ).end( `<main><h1>Sign in</h1>${ loginForm }</main><nav><a href="/other">Other</a></nav>` );
	}, async ( origin, outputDir ) => {
		const sourceUrl = `${ origin }/`;
		const findAdapter = vi.fn();
		await expect( captureWebsite( { url: sourceUrl, outputDir, trustedOrigins: [ origin ] }, { findAdapter } ) ).rejects.toMatchObject( {
			code: 'source_login_required', evidence: { sourceUrl, targetUrl: `${ origin }/login` },
		} );
		expect( requests ).toContain( '/login' );
		expect( requests ).not.toContain( '/other' );
		expect( findAdapter ).not.toHaveBeenCalled();
		expect( existsSync( join( outputDir, 'screenshots' ) ) ).toBe( false );
	} );
}, 60_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'captures a public redirect target using the session set by the entry redirect', async () => {
	const targetCookies: Array< string | undefined > = [];
	await entryFixture( ( request, response ) => {
		if ( request.url === '/?share=fixture' ) {
			return void response.writeHead( 302, { location: '/shared', 'set-cookie': 'shared=fixture; Path=/' } ).end();
		}
		if ( request.url !== '/shared' ) return void response.writeHead( 404 ).end();
		const cookie = request.headers.cookie;
		targetCookies.push( cookie );
		response.writeHead( 200, { 'content-type': 'text/html' } ).end( cookie === 'shared=fixture'
			? '<!doctype html><title>Shared page</title><main><h1>Shared page</h1><p>Published content.</p></main>'
			: `<!doctype html><title>Sign in</title><main>${ loginForm }</main>` );
	}, async ( origin, outputDir ) => {
		const result = await captureWebsite( {
			url: `${ origin }/?share=fixture`, outputDir, trustedOrigins: [ origin ], learnFluid: false,
		}, {
			findAdapter: () => ( { id: 'generic', discover: async () => ( { urls: [], siteMeta: { title: 'Fixture' } } ) } ),
		} );
		expect( result.summary ).toMatchObject( { entrypointCaptured: true, routesCaptured: 1 } );
		// Both the browser's session harvest and the following HTTP entry read
		// see the shared page. Later discovery probes may be stateless.
		expect( targetCookies.slice( 0, 2 ) ).toEqual( [ 'shared=fixture', 'shared=fixture' ] );
	} );
}, 60_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'captures a script redirect target before queued links, even with a small login form in the chrome', async () => {
	const links = Array.from( { length: 2 }, ( _, index ) => `/page-${ index }` );
	await entryFixture( ( request, response ) => {
		if ( request.url === '/' ) return void response.writeHead( 200, { 'content-type': 'text/html' } ).end( '<script>location.replace("/en/")</script>' );
		if ( request.url !== '/en/' && ! links.includes( request.url ?? '' ) ) return void response.writeHead( 404 ).end();
		const menu = links.map( url => `<a href="${ url }">${ url }</a>` ).join( '' );
		response.writeHead( 200, { 'content-type': 'text/html' } ).end( `<!doctype html><title>${ request.url }</title><header>${ loginForm }</header><main><h1>Public page ${ request.url }</h1><p>Published content.</p>${ request.url === '/en/' ? menu : '' }</main>` );
	}, async ( origin, outputDir ) => {
		const captured: string[] = [];
		const result = await captureScreenshots( {
			urls: [ `${ origin }/`, ...links.map( link => origin + link ), `${ origin }/en/` ], primaryUrl: `${ origin }/`,
			outputDir, concurrency: 1, settleMs: 0, learnFluid: false, viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
			onRouteCaptured: url => { captured.push( new URL( url ).pathname ); },
		} );
		expect( result.captured ).toBe( links.length + 1 );
		expect( captured[0] ).toBe( '/en/' );
	} );
}, 90_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) ).each( [ true, false ] )( 'starts sibling routes alongside an entry redirect (login=%s)', async login => {
	const target = login ? '/login' : '/en/';
	const events: string[] = [];
	await entryFixture( ( request, response ) => {
		if ( request.url === '/' ) return void response.writeHead( 302, { location: target } ).end();
		if ( request.url !== target && request.url !== '/other' ) return void response.writeHead( 404 ).end();
		const body = request.url === target && login
			? `<main></main><script>document.querySelector('main').innerHTML = ${ JSON.stringify( loginForm ) }</script>`
			: `<header>${ loginForm }</header><main><h1>Public page ${ request.url }</h1><p>Published content for ${ request.url }.</p></main>`;
		response.writeHead( 200, { 'content-type': 'text/html' } ).end( `<!doctype html><title>Fixture</title>${ body }` );
	}, async ( origin, outputDir ) => {
		const sourceUrl = `${ origin }/`;
		const capture = captureScreenshots( {
			urls: [ sourceUrl, `${ origin }/other` ], primaryUrl: sourceUrl,
			outputDir, concurrency: 2, settleMs: 0, learnFluid: false, viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
			deferRoute: url => { events.push( new URL( url ).pathname ); return false; },
			onRouteAlias: () => { events.push( 'alias' ); },
		} );
		if ( login ) await expect( capture ).rejects.toMatchObject( {
			code: 'source_login_required', evidence: { sourceUrl, targetUrl: origin + target },
		} );
		else await expect( capture ).resolves.toMatchObject( { captured: 2 } );
		expect( events.slice( 0, 3 ) ).toEqual( [ '/', '/other', 'alias' ] );
	} );
}, 60_000 );

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'entrypoint challenge diagnostics (real Chromium)', () => {
	it.each( [ false, true ] )( 'propagates rejected homepage evidence, challenge=%s', async ( challenge ) => {
		const server = createServer( ( _request, response ) => {
			response.writeHead( 403, {
				'content-type': 'text/html',
				'set-cookie': 'session=challenge-secret',
				...( challenge ? { 'cf-mitigated': 'challenge', 'x-challenge': 'x'.repeat( 200 ) } : {} ),
			} );
			response.end( '<html><body>VERIFICATION_DOCUMENT</body></html>' );
		} );
		await new Promise< void >( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
		const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
		mkdirSync( '.tmp-test', { recursive: true } );
		const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test', 'entrypoint-challenge-' ) );
		try {
			const error = await captureWebsite( { url, outputDir, learnFluid: false, trustedOrigins: [ url ] }, {
				findAdapter: () => ( { id: 'generic', discover: async () => ( { urls: [], siteMeta: { title: 'Fixture' } } ) } ),
			} ).catch( ( thrown: unknown ) => thrown );
			expect( error ).toBeInstanceOf( Error );
			const message = ( error as Error ).message;
			expect( message ).toContain( `Source homepage ${ url } was not captured:` );
			expect( message ).toContain( 'HTTP 403' );
			if ( challenge ) {
				expect( message ).toContain( 'cf-mitigated=challenge' );
				expect( message ).toContain( `x-challenge=${ 'x'.repeat( 128 ) }` );
				expect( message ).not.toContain( 'x'.repeat( 129 ) );
			} else expect( message ).not.toContain( 'challenge:' );
			expect( message ).not.toContain( 'challenge-secret' );
			expect( message ).not.toContain( 'VERIFICATION_DOCUMENT' );
			expect( existsSync( join( outputDir, 'website' ) ) ).toBe( false );
			const failures = readFileSync( join( outputDir, 'screenshots/failures.json' ), 'utf8' );
			expect( failures ).not.toContain( 'challenge-secret' );
			if ( challenge ) expect( failures ).toContain( 'cf-mitigated=challenge' );
		} finally {
			server.closeAllConnections();
			await new Promise< void >( ( resolve ) => server.close( () => resolve() ) );
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 60_000 );
} );
