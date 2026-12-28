import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import * as packageMetadata from '../../package-metadata.js';
import * as staticServer from '../static-server.js';
import { checkFidelity, type FidelityReport } from './check.js';
import { createReferenceCollector, digest, type FidelityReference } from './reference.js';

// Compare full semantic reports, normalizing only ephemeral preview ports.
const semantics = ( report: FidelityReport ) => JSON.parse( JSON.stringify( report ).replace( /http:\/\/127\.0\.0\.1:\d+/g, 'http://replay.local' ) );
function files( root: string ): Record<string, string> {
	return Object.fromEntries( readdirSync( root, { recursive: true, withFileTypes: true } )
		.filter( entry => entry.isFile() ).map( entry => {
			const path = join( entry.parentPath, entry.name );
			return [ path.slice( root.length + 1 ), digest( readFileSync( path ) ) ];
		} ) );
}

it.each( [ 0, -1, 1.5, 5, Infinity, NaN ] )( 'rejects a non-finite or out-of-range frozen bound (%s) before startup', async concurrency => {
	await expect( checkFidelity( { directory: 'unused', concurrency } ) ).rejects.toThrow( 'Frozen comparison concurrency must be an integer from 1 to 4' );
} );

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'bounded frozen cells', () => {
	it.for( [ 'capture', 'materialization' ] as const )( '%s drains isolated cells in stable order, including unready and HTTP-failing cells', { timeout: 120_000 }, async ( stage, { serve, newPage } ) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'frozen-pool-' ) );
		const routes = [ '/', '/fast/', '/broken/' ];
		const html = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>h1{font:20px Arial}@media(pointer:coarse){h1{font-size:24px}}</style><h1>Independent page</h1>';
		let sourceRequests = 0;
		const { server: source } = await serve(( _req, res ) => { sourceRequests++; res.setHeader( 'content-type', 'text/html' ); res.end( html ); });

		const sourceUrl = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;
		const { server: candidate } = await serve(( _req, res ) => { res.setHeader( 'content-type', 'text/html' ); res.end( html ); });

		const candidateUrl = `http://127.0.0.1:${ ( candidate.address() as { port: number } ).port }`;
		try {
			const urls = routes.map( route => new URL( route, sourceUrl ).href );
			const collector = createReferenceCollector( directory, sourceUrl, urls );
			for ( const url of urls ) {
				for ( const device of [ 'mobile', 'desktop' ] ) {
					const mobile = device === 'mobile';
					const page = await newPage( { isMobile: mobile, hasTouch: mobile } );
					await collector.observe( page, url, device, [], { isMobile: mobile, hasTouch: mobile } );
					await page.context().close();
				}
				const path = join( directory, 'website', new URL( url ).pathname, 'index.html' );
				mkdirSync( dirname( path ), { recursive: true } );
				writeFileSync( path, html );
			}
			// A real preview HTTP 500 and one unready frozen cell are distinct pending outcomes.
			writeFileSync( join( directory, 'website/broken/index.html' ), '<!--#include virtual="/parts/missing.html" -->' );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url: sourceUrl }, websiteRoot: 'website', routes: urls.map( url => ( { url, path: `website${ new URL( url ).pathname }index.html` } ) ) } ) );
			const manifestPath = collector.finalize( receipt );
			const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as FidelityReference;
			const unready = manifest.entries.find( entry => entry.route === '/fast/' && entry.viewport === 768 )!;
			unready.readiness = { ready: false, reasons: [ 'fixture unready' ] };
			writeFileSync( manifestPath, JSON.stringify( manifest ) );
			const input = { receipt: digest( readFileSync( receipt ) ), manifest: digest( readFileSync( manifestPath ) ), reference: files( join( directory, 'reference' ) ), website: files( join( directory, 'website' ) ) };
			const beforeRequests = sourceRequests;
			// Keep production launch: assert browser acquisition counts and teardown under concurrency.
			const launch = chromium.launch.bind( chromium );
			const start = staticServer.startStaticServer;
			let active = 0, peak = 0, launches = 0, serverStarts = 0;
			let contexts: BrowserContext[] = [], closed: number[] = [], serverUrls: string[] = [];
			let holdFirst = false;
			let cleanupFailure = false;
			let releaseFirst: () => void = () => {};
			vi.spyOn( staticServer, 'startStaticServer' ).mockImplementation( async root => {
				serverStarts++;
				const server = await start( root ); serverUrls.push( server.url ); return server;
			} );
			vi.spyOn( chromium, 'launch' ).mockImplementation( async options => {
				launches++;
				const browser = await launch( options );
				const newPage = browser.newPage.bind( browser );
				vi.spyOn( browser, 'newPage' ).mockImplementation( async options => {
					const page = await newPage( options );
					const index = contexts.length;
					contexts.push( page.context() ); active++; peak = Math.max( peak, active );
					page.context().on( 'close', () => { active--; closed.push( index ); if ( index !== 0 ) releaseFirst(); } );
					const close = page.context().close.bind( page.context() );
					vi.spyOn( page.context(), 'close' ).mockImplementation( async options => {
						const fail = cleanupFailure && page.viewportSize()?.width === 390 && new URL( page.url() ).pathname === '/';
						await close( options );
						if ( fail ) throw new Error( 'fixture cleanup failure after close' );
					} );
					// Storage poisoning would change actual measured text if a context were reused.
					await page.addInitScript( () => {
						const cookie = `prior-cell-${ location.port }`;
						const poisoned = localStorage.getItem( 'prior-cell' ) || document.cookie.includes( `${ cookie }=` );
						localStorage.setItem( 'prior-cell', 'yes' ); document.cookie = `${ cookie }=yes`;
						if ( poisoned ) document.addEventListener( 'DOMContentLoaded', () => { document.querySelector( 'h1' )!.textContent = 'LEAKED CELL'; } );
					} );
					if ( holdFirst && index === 0 ) {
						// Force out-of-order real-cell completion; bounded fallback makes this
						// test fail meaningfully (rather than hang) on the serial baseline.
						await new Promise<void>( resolve => {
							const timer = setTimeout( resolve, 5000 );
							releaseFirst = () => { clearTimeout( timer ); resolve(); };
						} );
					}
					return page;
				} );
				return browser;
			} );
			const run = async ( concurrency: number | undefined, failCleanup = false ) => {
				active = 0; peak = 0; launches = 0; serverStarts = 0; contexts = []; closed = []; serverUrls = []; holdFirst = concurrency !== 1;
				cleanupFailure = failCleanup;
				rmSync( join( directory, 'compare' ), { recursive: true, force: true } );
				const report = await checkFidelity( { directory, stage, candidateUrl: stage === 'materialization' ? candidateUrl : undefined, concurrency, settleMs: 0, screenshots: true } );
				expect( active ).toBe( 0 ); expect( closed ).toHaveLength( contexts.length );
				expect( new Set( contexts ).size ).toBe( 8 );
				expect( launches ).toBe( 1 ); expect( serverStarts ).toBe( 1 );
				for ( const context of contexts ) expect( context.browser()?.isConnected() ?? false ).toBe( false );
				for ( const url of serverUrls ) await expect( fetch( url ) ).rejects.toThrow();
				expect( sourceRequests ).toBe( beforeRequests );
				expect( report.coverage ).toMatchObject( { required: 9, measured: 5 } );
				expect( report.pending ).toHaveLength( failCleanup ? 5 : 4 );
				if ( failCleanup ) expect( report.pending?.[ 0 ]?.reason ).toContain( 'fixture cleanup failure after close' );
				expect( report.pending?.[ failCleanup ? 1 : 0 ]?.reason ).toContain( 'fixture unready' );
				for ( const pending of report.pending!.slice( failCleanup ? 2 : 1 ) ) expect( pending.reason ).toContain( 'Observation HTTP 500' );
				expect( report.scores.flatMap( score => score.failures ) ).toEqual( [] );
				expect( report.selfConsistency.pass ).toBe( false );
				const evidence = files( join( directory, 'compare', stage ) );
				delete evidence[ 'report.json' ];
				return { report, peak, closed: [ ...closed ], evidence };
			};
			const serial = await run( 1 ); expect( serial.peak ).toBe( 1 );
			for ( const bound of [ undefined, 2 ] ) {
				const parallel = await run( bound );
				expect( parallel.peak ).toBeGreaterThan( 1 ); expect( parallel.peak ).toBeLessThanOrEqual( bound ?? 3 );
				expect( parallel.closed[ 0 ] ).not.toBe( 0 );
				expect( semantics( parallel.report ) ).toEqual( semantics( serial.report ) );
				expect( parallel.evidence ).toEqual( serial.evidence );
			}
			if ( stage === 'capture' ) {
				// A cleanup exception retains the already-measured score and its diagnostic,
				// exactly as serial main does, while the other real contexts still drain.
				const serialFailure = await run( 1, true );
				const parallelFailure = await run( 2, true );
				expect( semantics( parallelFailure.report ) ).toEqual( semantics( serialFailure.report ) );
				cleanupFailure = false;
				active = 0; peak = 0; contexts = []; closed = []; holdFirst = false;
				const duplicates = await checkFidelity( { directory, routes: [ '/', '/' ], concurrency: 2, settleMs: 0 } );
				expect( peak ).toBe( 1 ); expect( active ).toBe( 0 ); expect( closed ).toHaveLength( 6 );
				expect( duplicates.scores.map( score => score.viewport ) ).toEqual( [ 390, 768, 1440, 390, 768, 1440 ] );
				expect( duplicates.coverage ).toMatchObject( { required: 6, measured: 6 } );
				expect( duplicates.pending ).toEqual( [] );
			}
			expect( { receipt: digest( readFileSync( receipt ) ), manifest: digest( readFileSync( manifestPath ) ), reference: files( join( directory, 'reference' ) ), website: files( join( directory, 'website' ) ) } ).toEqual( input );
		} finally {
			vi.restoreAllMocks();

			rmSync( directory, { recursive: true, force: true } );
		}
	} );

	// About 20 s: five comparisons of two one-screen routes.
	it( 'reuses stored source observations until the website or client changes', { timeout: 120_000 }, async ( { serve, newPage } ) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'source-observations-' ) );
		const sourceObservations = join( directory, 'observations' );
		const { origin: external } = await serve( ( _req, res ) => { res.setHeader( 'content-type', 'image/svg+xml' ); res.end( '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40"/></svg>' ); } );
		// Cookies ignore ports, so a candidate opened where the source ran would read the source's.
		const page = ( title: string, script = '' ) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ title }</title><h1>${ title }</h1><a href="/">Home</a> <a href="/about/">About</a><img src="${ external }/pixel.svg" alt="Remote"><p></p>
<script>if(document.cookie.includes('seen='))document.querySelector('p').textContent='LEAKED';document.cookie='seen=1';${ script }</script>`;
		// The title names the preview origin, whose port is new in every run.
		const pages: Record<string, string> = { '/': page( 'Home' ), '/about/': page( 'About', 'document.title=location.origin' ) };
		const html = ( request: { url?: string }, response: import( 'node:http' ).ServerResponse ) => { response.setHeader( 'content-type', 'text/html' ); response.end( pages[ request.url! ] ); };
		const { origin: source } = await serve( html );
		const { origin: candidateUrl } = await serve( html );
		try {
			const urls = Object.keys( pages ).map( route => `${ source }${ route }` );
			const collector = createReferenceCollector( directory, urls[ 0 ]!, urls );
			const receipt = join( directory, 'capture-receipt.json' );
			for ( const [ route, body ] of Object.entries( pages ) ) {
				await collector.observe( await newPage(), `${ source }${ route }`, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				mkdirSync( join( directory, 'website', route ), { recursive: true } );
				writeFileSync( join( directory, 'website', route, 'index.html' ), body );
			}
			writeFileSync( receipt, JSON.stringify( { source: { url: urls[ 0 ] }, websiteRoot: 'website', routes: Object.keys( pages ).map( route => ( { url: `${ source }${ route }`, path: `website${ route }index.html` } ) ) } ) );
			collector.finalize( receipt );

			let preview = '', rendered: string[] = [];
			const start = staticServer.startStaticServer;
			vi.spyOn( staticServer, 'startStaticServer' ).mockImplementation( async root => { const server = await start( root ); preview = server.url; return server; } );
			const launch = chromium.launch.bind( chromium );
			vi.spyOn( chromium, 'launch' ).mockImplementation( async options => {
				const browser = await launch( options );
				const open = browser.newPage.bind( browser );
				vi.spyOn( browser, 'newPage' ).mockImplementation( async options => {
					const page = await open( options );
					page.on( 'request', request => { if ( request.isNavigationRequest() && request.url().startsWith( preview ) ) rendered.push( new URL( request.url() ).pathname ); } );
					return page;
				} );
				return browser;
			} );
			const run = async () => {
				rendered = [];
				const report = await checkFidelity( { directory, candidateUrl, sourceObservations } );
				expect( report.scores ).toHaveLength( 2 ); expect( report.pending ).toEqual( [] );
				expect( report.scores[ 1 ]!.source.title ).toBe( preview );
				return { report, rendered: rendered.sort() };
			};
			const both = [ '/', '/about/' ];
			const first = await run();
			expect( first.rendered ).toEqual( both );
			// The remote image is the only failure: the candidate did not read the source's cookie.
			expect( first.report.scores[ 0 ] ).toMatchObject( { failures: [ expect.stringContaining( new URL( external ).host ) ], source: { externalHosts: [ new URL( external ).host ], internalRoutes: [ { path: '/about/', outcome: 'reachable' } ] } } );
			const entries = files( sourceObservations );
			expect( Object.keys( entries ) ).toHaveLength( 2 );

			// A read-only directory still serves its entries.
			chmodSync( sourceObservations, 0o555 );
			const second = await run();
			expect( second.rendered ).toEqual( [] );
			expect( semantics( second.report ) ).toEqual( semantics( first.report ) );

			// Another client version misses; that its write fails only means "not stored".
			const version = vi.spyOn( packageMetadata, 'packageMetadata' ).mockReturnValue( { name: 'data-liberation', version: '0.0.0-other' } );
			const other = await run();
			version.mockRestore();
			chmodSync( sourceObservations, 0o755 );
			// The missing image fails both cells, so each is checked twice; nothing was stored for the second.
			expect( [ ...new Set( other.rendered ) ] ).toEqual( both );
			expect( semantics( other.report ) ).toEqual( semantics( first.report ) );
			// Root ignores the mode, so its write succeeds.
			if ( process.getuid?.() !== 0 ) expect( files( sourceObservations ) ).toEqual( entries );

			// A damaged entry is a miss, and is replaced.
			const [ damaged ] = Object.keys( entries );
			writeFileSync( join( sourceObservations, damaged! ), readFileSync( join( sourceObservations, damaged! ), 'utf8' ).replace( 'textChars', 'textChar5' ) );
			expect( ( await run() ).rendered ).toHaveLength( 1 );
			expect( files( sourceObservations ) ).toMatchObject( entries );

			writeFileSync( join( directory, 'website/index.html' ), page( 'Changed' ) );
			collector.finalize( receipt );
			expect( ( await run() ).rendered ).toEqual( both );

			await expect( checkFidelity( { directory, sourceObservations } ) ).rejects.toThrow( 'sourceObservations requires a materialization comparison' );
		} finally {
			vi.restoreAllMocks();
			if ( existsSync( sourceObservations ) ) chmodSync( sourceObservations, 0o755 );
			rmSync( directory, { recursive: true, force: true } );
		}
	} );

	// About 20 seconds: one frozen cell compared with four copies that play by themselves.
	it( 'compares a copy whose slider plays by itself on the first slide', { timeout: 120_000 }, async ( { serve, newPage } ) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'frozen-autoplay-' ) );
		const slider = ( colors: string[], { width = 480, script = '' } = {} ) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}h1{font:20px Arial}.view{width:960px;overflow:hidden}.track{display:flex}.track>*{flex:0 0 ${ width }px;height:288px}</style>
			<h1>Hotel rooms</h1><div role="region" aria-roledescription="carousel"><div class="view"><div class="track">${ colors.map( color => `<div style="background:${ color }"></div>` ).join( '' ) }</div></div></div><script>${ script }</script>`;
		const colors = [ '#a00', '#0a0', '#00a', '#aa0', '#0aa', '#a0a' ];
		const autoplay = 'let at = 0; setInterval(() => { at = (at + 1) % 5; document.querySelector(".view").scrollTo({ left: at * document.querySelector(".track > *").offsetWidth, behavior: "smooth" }); }, 1300);';
		const { origin } = await serve( ( _req, res ) => { res.setHeader( 'content-type', 'text/html' ); res.end( slider( colors ) ); } );
		let copy = '';
		const { origin: candidateUrl } = await serve( ( _req, res ) => { res.setHeader( 'content-type', 'text/html' ); res.end( copy ); } );
		try {
			const url = `${ origin }/`;
			const collector = createReferenceCollector( directory, url, [ url ] );
			for ( const device of [ 'mobile', 'desktop' ] ) {
				const mobile = device === 'mobile';
				const page = await newPage( { isMobile: mobile, hasTouch: mobile } );
				await collector.observe( page, url, device, [], { isMobile: mobile, hasTouch: mobile } );
				await page.context().close();
			}
			mkdirSync( join( directory, 'website' ), { recursive: true } );
			writeFileSync( join( directory, 'website/index.html' ), slider( colors ) );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			const failures = async ( html: string ) => {
				copy = html;
				const report = await checkFidelity( { directory, stage: 'materialization', candidateUrl, widths: [ 1440 ], settleMs: 2_000 } );
				expect( report.pending ).toEqual( [] );
				return report.scores.flatMap( score => score.failures );
			};
			expect( await failures( slider( colors, { script: autoplay } ) ) ).toEqual( [] );
			const region = expect.arrayContaining( [ expect.stringContaining( 'pixel region' ) ] );
			// The slides start one further, are the wrong size, or the copy opens on another one.
			expect( await failures( slider( [ ...colors.slice( 1 ), colors[ 0 ] ], { script: autoplay } ) ) ).toEqual( region );
			expect( await failures( slider( colors, { width: 384, script: autoplay } ) ) ).toEqual( region );
			expect( await failures( slider( colors, { script: `document.querySelector(".view").scrollTo({ left: 480, behavior: "instant" }); ${ autoplay.replace( 'at = 0', 'at = 1' ) }` } ) ) ).toEqual( region );
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	} );

	// About 15 seconds: one frozen cell compared with two copies of a scrolled menu.
	it( 'compares a sideways menu where the source page was seen to open it', { timeout: 120_000 }, async ( { serve, newPage } ) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'frozen-menu-' ) );
		const menu = ( script = '' ) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:20px Arial}nav{display:flex;overflow-x:auto;scrollbar-width:none}nav a{flex:0 0 260px}</style>
			<nav>${ [ 'Home', 'Rooms', 'Garden', 'Prices', 'Travel', 'Contact' ].map( text => `<a href="/">${ text }</a>` ).join( '' ) }</nav><h1>Contact the hotel</h1><script>${ script }</script>`;
		const open = 'document.querySelector("nav").scrollLeft = 900;';
		const { origin } = await serve( ( _req, res ) => { res.setHeader( 'content-type', 'text/html' ); res.end( menu( open ) ); } );
		let copy = '';
		let badLoads = 0;
		const { origin: candidateUrl } = await serve( ( req, res ) => { res.setHeader( 'content-type', 'text/html' ); res.end( req.url === '/' && badLoads-- > 0 ? menu() : copy ); } );
		try {
			const url = `${ origin }/`;
			const collector = createReferenceCollector( directory, url, [ url ] );
			for ( const device of [ 'mobile', 'desktop' ] ) {
				const mobile = device === 'mobile';
				const page = await newPage( { isMobile: mobile, hasTouch: mobile } );
				await collector.observe( page, url, device, [], { isMobile: mobile, hasTouch: mobile } );
				await page.context().close();
			}
			// The captured site holds no scripts, so its menu rests at the origin.
			mkdirSync( join( directory, 'website' ), { recursive: true } );
			writeFileSync( join( directory, 'website/index.html' ), menu() );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [ { url, path: 'website/index.html' } ] } ) );
			collector.finalize( receipt );
			const compare = async ( html: string ) => {
				copy = html;
				const report = await checkFidelity( { directory, stage: 'materialization', candidateUrl, widths: [ 390 ], settleMs: 500 } );
				expect( report.pending ).toEqual( [] );
				return report.scores;
			};
			const failures = async ( html: string ) => ( await compare( html ) ).flatMap( score => score.failures );
			expect( await failures( menu( open ) ) ).toEqual( [] );
			expect( await failures( menu() ) ).toEqual( expect.arrayContaining( [ expect.stringContaining( 'text position differs' ) ] ) );
			// One bad load is not a difference, but the report says it happened.
			badLoads = 1;
			const scores = await compare( menu( open ) );
			expect( scores.flatMap( score => score.failures ) ).toEqual( [] );
			expect( scores.flatMap( score => score.notes ).filter( note => note.startsWith( 'failed once' ) ) ).toEqual( [ expect.stringContaining( 'text position differs' ) ] );
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	} );
} );
