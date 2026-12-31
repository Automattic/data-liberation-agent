import { it } from '../../../test/browser.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect } from 'vitest';
import { useShortSourceDeadlines } from '../../../test/settle-windows.js';
import { SOURCE_DEADLINES } from '../screenshot/settle-windows.js';
import { createReferenceCollector, type FidelityReference, type ReferenceEntry } from './reference.js';
import { squareFont } from './font-fixture.js';

const FONTS_UNREADY = 'source fonts pending or failed';

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'reference web font readiness', () => {
	// Six desktop cells, one of them behind a 6s font (~30s).
	it( 'never freezes fallback text for a font the source serves', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-font-readiness-' ) );
		const requests = new Map<string, number>();
		// The font origin answers its stylesheet URL with one of two renditions;
		// the files one of them names do not exist. Which routes get it, and how often:
		// Not a count for `early`: a busy machine may load it once more than the two that agree.
		const badSheets: Record<string, number> = { early: Infinity, once: 1, never: Infinity };
		let route = '';
		const { origin: fontOrigin } = await serve( ( request, response ) => {
			const path = request.url ?? '/';
			requests.set( path, ( requests.get( path ) ?? 0 ) + 1 );
			const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
			if ( path === '/faces.css' ) {
				const bad = ( badSheets[ route ] ?? 0 ) > 0;
				if ( bad ) badSheets[ route ]--;
				response.writeHead( 200, { 'content-type': 'text/css', 'cache-control': 'no-store' } );
				response.end( `@font-face{font-family:Web;src:url(/${ bad ? 'missing' : 'good' }.ttf);unicode-range:U+0-FF}
					@font-face{font-family:Web;src:url(/unused.ttf);unicode-range:U+400-4FF}` );
				return;
			}
			if ( path === '/missing.ttf' ) { response.writeHead( 400, cors ); response.end(); return; }
			if ( path === '/recovers.ttf' && requests.get( path ) === 1 ) { response.writeHead( 503, cors ); response.end(); return; }
			setTimeout( () => { response.writeHead( 200, { ...cors, 'content-type': 'font/ttf' } ); response.end( squareFont ); }, path === '/slow.ttf' ? 6_000 : 0 );
		} );
		const { origin } = await serve( ( request, response ) => {
			const name = ( request.url ?? '/' ).slice( 1 );
			const loads = `/${ name } document`;
			requests.set( loads, ( requests.get( loads ) ?? 0 ) + 1 );
			const own = { slow: 'slow', recovers: 'recovers' }[ name ];
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( `<!doctype html>${ own ? `<style>@font-face{font-family:Web;src:url(${ fontOrigin }/${ own }.ttf)}</style>` : `<link rel="stylesheet" href="${ fontOrigin }/faces.css">` }
				<style>h1{font:40px Web,serif}</style><h1>MMMM</h1>` );
		} );
		const names = [ 'early', 'steady', 'once', 'never', 'slow', 'recovers' ];
		const urls = names.map( name => `${ origin }/${ name }` );
		const context = await newContext();
		try {
			const collector = createReferenceCollector( directory, urls[ 0 ], urls );
			for ( const [ index, url ] of urls.entries() ) {
				route = names[ index ];
				await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			}
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const { entries } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			const entry = ( name: string ): ReferenceEntry => entries.find( item => item.sourceUrl === `${ origin }/${ name }` )!;
			for ( const name of [ 'steady', 'once', 'slow', 'recovers' ] ) {
				expect( entry( name ).readiness.ready, `${ name }: ${ entry( name ).readiness.reasons.join( ', ' ) }` ).toBe( true );
				expect( entry( name ).readiness.sourceBrokenFonts, name ).toBeUndefined();
				// Square glyphs are 1em wide: 160px is the web font, not a fallback.
				expect( JSON.parse( readFileSync( join( directory, entry( name ).observation!.path ), 'utf8' ) ).typography, name ).toEqual( [ expect.objectContaining( { loaded: true, advance: 160 } ) ] );
			}
			// 'early' was accepted (two loads agreed) before 'steady' loaded the same
			// declaration. A busy machine may use up its loads before two agree: then it
			// was never accepted, and nothing had loaded the font elsewhere yet.
			for ( const [ name, elsewhere ] of [ [ 'early', '( although this capture loaded it elsewhere)?' ], [ 'never', ' although this capture loaded it elsewhere' ] ] ) {
				expect( entry( name ).readiness, name ).toMatchObject( { ready: false, fontsReady: false, reasons: [ FONTS_UNREADY ],
					diagnostics: [ expect.stringMatching( new RegExp( `^source font did not load${ elsewhere }: Web normal normal \\(${ fontOrigin }/missing\\.ttf\\)$` ) ) ] } );
				expect( entry( name ).screenshot, name ).toBeUndefined();
				expect( entry( name ).fullPageScreenshot, name ).toBeUndefined();
			}
			// Loads are bounded: the first, two font retries, and one more for a page
			// that answers late on a busy machine. Only the fewest are exact.
			for ( const [ name, fewest ] of Object.entries( { early: 2, steady: 1, once: 2, never: 3, slow: 1, recovers: 2 } ) ) {
				const loads = requests.get( `/${ name } document` );
				expect( loads, name ).toBeGreaterThanOrEqual( fewest );
				expect( loads, name ).toBeLessThanOrEqual( 4 );
			}
			// No text uses this subset: it is neither requested nor waited for.
			expect( requests.get( '/unused.ttf' ) ).toBeUndefined();
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 120_000 );

	// Two loads of one cell plus the 5s bound (~10s).
	// Three loads of one view (~25s): the frame's font comes 9s late, then never.
	it( 'waits for the font of an embedded frame, and refuses the view when it never comes', async ({ serve, newContext }) => {
		useShortSourceDeadlines( { loadMs: 300, frameFontMs: 15_000 } );
		mkdirSync( '.tmp-test', { recursive: true } );
		let answer = true;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/square.ttf' ) {
				if ( answer ) setTimeout( () => { response.writeHead( 200, { 'content-type': 'font/ttf' } ).end( squareFont ); }, 9_000 );
				return;
			}
			response.setHeader( 'content-type', 'text/html' );
			response.end( request.url === '/' ? '<!doctype html><style>body{margin:0}iframe{display:block;border:0;width:400px;height:200px}</style><iframe src="/form"></iframe>'
				: '<!doctype html><style>@font-face{font-family:Square;src:url(/square.ttf)}body{margin:0;font:100px/100px Square,serif}</style>XX' );
		} );
		const url = `${ origin }/`;
		const observe = async () => {
			const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-frame-font-' ) );
			const context = await newContext();
			try {
				const collector = createReferenceCollector( directory, url, [ url ] );
				await collector.observe( await context.newPage(), url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
				const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
				const [ entry ] = ( JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference ).entries;
				// The square font fills its two letters' boxes; fallback text leaves their corner white.
				return { readiness: entry.readiness, corner: entry.screenshot && [ ...PNG.sync.read( readFileSync( join( directory, entry.screenshot.path ) ) ).data.subarray( ( 5 * 1440 + 195 ) * 4, ( 5 * 1440 + 195 ) * 4 + 3 ) ] };
			} finally {
				await context.close();
				rmSync( directory, { recursive: true, force: true } );
			}
		};
		const late = await observe();
		expect( late.readiness.reasons ).toEqual( [] );
		expect( late.corner ).toEqual( [ 0, 0, 0 ] );

		answer = false;
		SOURCE_DEADLINES.frameFontMs = 500;
		const never = await observe();
		expect( never.readiness ).toMatchObject( { ready: false, reasons: [ 'Error: source page still loading: font Square of an embedded frame' ] } );
		expect( never.corner ).toBeUndefined();
	}, 60_000 );

	it( 'loads a cell once more after a page answered too late', async ({ serve, newContext }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/reference-evaluate-timeout-' ) );
		const { origin } = await serve( ( _request, response ) => { response.writeHead( 200, { 'content-type': 'text/html' } ); response.end( '<!doctype html><h1>Neutral heading</h1>' ); } );
		const context = await newContext();
		let pages = 0;
		try {
			const collector = createReferenceCollector( directory, `${ origin }/`, [ `${ origin }/` ], {
				initializePage: async page => {
					if ( ++pages > 1 ) return;
					const evaluate = page.evaluate.bind( page ) as ( ...args: unknown[] ) => Promise<unknown>;
					page.evaluate = ( ( ...args: unknown[] ) => args[ 1 ] === 'data-liberation.unreachable-lazy-image' ? new Promise( () => {} ) : evaluate( ...args ) ) as typeof page.evaluate;
				},
			} );
			await collector.observe( await context.newPage(), `${ origin }/`, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'receipt.json' ); writeFileSync( receipt, JSON.stringify( { routes: [] } ) );
			const { entries } = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) ) as FidelityReference;
			expect( entries.map( entry => entry.readiness.reasons ) ).toEqual( [ [] ] );
			expect( entries[ 0 ].readiness.ready ).toBe( true );
			expect( pages ).toBe( 2 );
		} finally {
			await context.close();
			rmSync( directory, { recursive: true, force: true } );
		}
	}, 60_000 );
} );
