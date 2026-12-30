import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { captureScreenshots } from '../screenshot/screenshotter.js';
import { observeFramedStills, readStills, restoreFramedStills } from '../screenshot/player-swap.js';
import { checkFidelity } from './check.js';
import { createReferenceCollector } from './reference.js';

const skipped = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

function still(): Buffer {
	const image = new PNG( { width: 320, height: 180 } );
	for ( let index = 0; index < image.data.length; index += 4 ) image.data.set( [ 200, 120, 40, 255 ], index );
	return PNG.sync.write( image );
}

// Each route replaces a linked still with another site's black player: `/` only
// at the reference's width, `/player` at load at every width, `/scrolled` only
// at capture's width once capture scrolls. Export and reference must agree.
// One capture of three routes and three offline comparisons (~40s).
it.skipIf( skipped )( 'freezes the still a captured document holds, and still fails a copy that loses it', async ( { serve } ) => {
	const image = still();
	const routes = [ '/', '/player', '/scrolled' ];
	const player = { contentType: 'text/html', body: '<!doctype html><body style="background:black">' };
	const { origin: provider } = await serve( ( _request, response ) => { response.setHeader( 'content-type', player.contentType ); response.end( player.body ); } );
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/still.png' ) { response.setHeader( 'content-type', 'image/png' ); response.end( image ); return; }
		if ( ! routes.includes( request.url! ) ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><title>Film</title><meta name="viewport" content="width=device-width">
			<style>body{margin:0}main{height:1200px;position:relative}#film{position:absolute;top:576px;width:320px;height:180px}#film *{display:block;width:320px;height:180px;border:0}#note{position:absolute;top:576px;left:384px;width:192px;height:192px;background:teal}</style>
			<main><h1>Film</h1><div id="film"><a href="/film"><img src="/still.png" alt="Film"></a></div><div id="note"></div></main>
			<script>
			const film = document.querySelector( '#film' );
			const swap = () => {
				const slot = document.createElement( 'div' );
				film.innerHTML = '';
				film.append( slot );
				setTimeout( () => slot.replaceWith( Object.assign( document.createElement( 'iframe' ), { src: ${ JSON.stringify( `${ provider }/embed` ) } } ) ) );
			};
			const wide = innerWidth > 1000;
			if ( location.pathname === '/player' || ( location.pathname === '/' && ! wide ) ) swap();
			if ( location.pathname === '/scrolled' && wide ) addEventListener( 'scroll', swap, { once: true } );
			</script>` );
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const directory = mkdtempSync( join( process.cwd(), '.tmp-test/framed-still-' ) );
	try {
		const urls = routes.map( route => `${ origin }${ route }` );
		// Chromium refuses a loopback frame inside a replayed document.
		const collector = createReferenceCollector( directory, urls[ 0 ]!, urls, { initializePage: page => page.route( `${ provider }/**`, route => route.fulfill( player ) ).then( () => {} ) } );
		const result = await captureScreenshots( { urls, primaryUrl: urls[ 0 ], outputDir: directory, learnFluid: false, settleMs: 0,
			viewports: [ { id: 'desktop', width: 1440, height: 900 } ], referenceWidths: [ 768 ],
			declareSourceProfile: collector.declare, observeSource: collector.observe } );
		expect( result.failed ).toBe( 0 );
		const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: urls[ 0 ]!, platform: 'fixture', summary: {}, failures: [] } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) ) as { routes: { url: string; path: string }[] };
		const file = ( url: string ) => join( directory, receipt.routes.find( route => route.url === url )!.path );
		// An export only keeps an HTTPS frame, which this fixture cannot serve.
		writeFileSync( file( urls[ 1 ]! ), readFileSync( file( urls[ 1 ]! ), 'utf8' ).replace( /(<div id="film"[^>]*>)(?=<\/div>)/, `$1<iframe src="${ provider }/embed"></iframe>` ) );
		collector.finalize( receiptPath );
		const copies = urls.map( url => readFileSync( file( url ), 'utf8' ) );
		expect( copies.map( copy => [ /<img\b/.test( copy ), /<iframe\b/.test( copy ) ] ) ).toEqual( [ [ true, false ], [ false, true ], [ true, false ] ] );

		const { origin: copyOrigin } = await serve( ( request, response ) => {
			const page = routes.indexOf( request.url!.replace( /(.)\/$/, '$1' ) );
			if ( page >= 0 ) { response.setHeader( 'content-type', 'text/html' ); response.end( served[ page ] ); return; }
			const asset = join( directory, 'website', request.url! );
			if ( existsSync( asset ) ) response.end( readFileSync( asset ) );
			else response.writeHead( 404 ).end();
		} );
		let served = copies;
		const failures = async ( edit: ( copy: string ) => string ) => {
			served = copies.map( edit );
			const report = await checkFidelity( { directory, settleMs: 0, candidateUrl: copyOrigin } );
			expect( report.pending ).toEqual( [] );
			return report.scores.map( score => [ score.route, score.failures ] as const ).sort( ( [ a ], [ b ] ) => a.localeCompare( b ) );
		};
		expect( await failures( copy => copy ) ).toEqual( [ [ '/', [] ], [ '/player/', [] ], [ '/scrolled/', [] ] ] );
		const film = expect.arrayContaining( [ expect.stringMatching( /^pixel region 0,576 336x/ ) ] );
		expect( await failures( copy => copy.replace( '</head>', '<style>#film{visibility:hidden}</style></head>' ) ) ).toEqual( [ [ '/', film ], [ '/player/', film ], [ '/scrolled/', film ] ] );
		const note = [ expect.stringMatching( /^pixel region 384,576 192x/ ) ];
		expect( await failures( copy => copy.replace( '</head>', '<style>#note{background:none!important}</style></head>' ) ) ).toEqual( [ [ '/', note ], [ '/player/', note ], [ '/scrolled/', note ] ] );
	} finally {
		rmSync( directory, { recursive: true, force: true } );
	}
}, 180_000 );

// One page, no capture (~1s).
it.skipIf( skipped )( 'puts a still back only for another site\'s frame, and only where the capture holds it', async ( { newPage } ) => {
	const page = await newPage();
	await page.addInitScript( observeFramedStills );
	await page.route( '**/*', route => route.fulfill( { contentType: 'text/html', body: '<main><p>Before</p><a href="/film"><img src="/still.png" alt=""></a><p>After</p></main>' } ) );
	const restored = async ( replacement: string, stills?: string[] ) => {
		await page.goto( 'http://source.test/' );
		const held = stills ?? await readStills( page );
		await page.evaluate( html => { document.querySelector( 'a' )!.outerHTML = html; }, replacement );
		const count = await restoreFramedStills( page, held );
		return [ count, await page.evaluate( () => [ ...document.querySelector( 'main' )!.children ].map( element => element.localName ).join() ) ];
	};
	expect( await restored( '<iframe src="http://player.test/embed"></iframe>' ) ).toEqual( [ 1, 'p,a,p' ] );
	expect( await restored( '<div><iframe src="http://player.test/embed"></iframe></div>', [] ) ).toEqual( [ 0, 'p,div,p' ] );
	expect( await restored( '<iframe src="/own"></iframe>' ) ).toEqual( [ 0, 'p,iframe,p' ] );
	expect( await restored( '<b>Sold out</b>' ) ).toEqual( [ 0, 'p,b,p' ] );
	// Capture itself restores only what its scrolling replaced.
	const arrival = async ( scroll: boolean, link: string ) => {
		await page.goto( 'http://source.test/' );
		await page.evaluate( async ( { scroll, link } ) => {
			document.body.style.height = '3000px';
			document.querySelector( 'a' )!.href = link;
			if ( scroll ) { scrollTo( 0, 100 ); await new Promise( resolve => addEventListener( 'scroll', resolve, { once: true } ) ); }
			document.querySelector( 'a' )!.outerHTML = '<iframe src="http://player.test/embed"></iframe>';
		}, { scroll, link } );
		return restoreFramedStills( page );
	};
	expect( [ await arrival( true, '/film' ), await arrival( false, '/film' ), await arrival( true, '#' ) ] ).toEqual( [ 1, 0, 0 ] );
}, 30_000 );
