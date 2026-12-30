import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { useShippedSettleWindows } from '../../../test/settle-windows.js';
import { observePlayerSwaps } from './player-swap.js';
import { captureScreenshots } from './screenshotter.js';

// `swaps` is when each device's page swaps the still for the video: at load,
// after its first document was taken ('late'), or never (null). `passes` counts captures of the route's pages: one without a
// delayed swap is captured once per device, exactly as before.
const swapped = { video: true, still: false, poster: true };
const still = { video: false, still: true, poster: false };
const cases = [
	{ name: 'both late', swaps: [ 'late', 'late' ], desktop: swapped, mobile: swapped, passes: 4, reported: [] },
	{ name: 'phone late', swaps: [ 'load', 'late' ], desktop: swapped, mobile: swapped, passes: 3, reported: [] },
	{ name: 'phone never', swaps: [ 'load', null ], desktop: swapped, mobile: still, passes: 3, reported: [ 'mobile' ] },
	{ name: 'both early', swaps: [ 'load', 'load' ], desktop: swapped, mobile: swapped, passes: 2, reported: [] },
	{ name: 'still only', swaps: [ null, null ], desktop: still, mobile: still, passes: 2, reported: [] },
	{ name: 'click to play', swaps: [ null, null ], click: true, desktop: still, mobile: still, passes: 2, reported: [] },
	{ name: 'authored video', swaps: [ null, null ], player: '<video src="/film.webm" muted playsinline></video>', desktop: { video: true, still: false, poster: false }, mobile: { video: true, still: false, poster: false }, passes: 2, reported: [] },
];

// One capture of all seven routes, about 35 s: a delayed swap is real time.
it( 'holds one player state in both device documents of a route, or reports the difference', async ( { serve } ) => {
	// A late swap lands while capture is still on the page, reading its widths.
	useShippedSettleWindows();
	const movie = readFileSync( 'test/fixtures/resource-assets/movie.webm' );
	const image = readFileSync( 'test/fixtures/resource-assets/tall-1920x2880.jpg' );
	const passes = new Map< string, number >();
	const taken = new Set< string >();
	const { origin } = await serve( ( request, response ) => {
		const path = request.url!;
		if ( path === '/film.webm' ) { response.setHeader( 'content-type', 'video/webm' ); response.end( movie ); return; }
		if ( path === '/still.jpg' ) { response.setHeader( 'content-type', 'image/jpeg' ); response.end( image ); return; }
		const row = cases[ Number( /^\/case-(\d+)$/.exec( path )?.[ 1 ] ?? NaN ) ];
		if ( ! row ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><title>${ row.name }</title><style>#player{width:320px;height:180px}#player>*{width:100%;height:100%}</style>
			<main><h1>${ row.name }</h1><p>Watch the film.</p><div id="player"${ row.click ? ' role="button" tabindex="0" aria-haspopup="dialog"' : '' }>${ row.player ?? '<img src="/still.jpg" alt="">' }</div></main>
			<script>
			const play = () => {
				const video = Object.assign( document.createElement( 'video' ), { muted: true, playsInline: true, src: '/film.webm' } );
				document.querySelector( '#player img' )?.replaceWith( video );
				video.play().catch( () => {} );
			};
			const swap = ${ JSON.stringify( row.swaps ) }[ screen.width > 600 ? 0 : 1 ];
			if ( swap ) setTimeout( play, swap === 'late' ? 8000 : 0 );
			if ( ${ Boolean( row.click ) } ) document.querySelector( '#player' ).addEventListener( 'click', play, { once: true } );
			</script>` );
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/player-swap-' ) );
	try {
		const urls = cases.map( ( _, index ) => `${ origin }/case-${ index }` );
		const result = await captureScreenshots( {
			urls, outputDir, concurrency: 3, settleMs: 0,
			viewports: [ { id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 390, height: 844 } ],
			beforeSerialize: async ( page, { url, viewport } ) => {
				passes.set( url, ( passes.get( url ) ?? 0 ) + 1 );
				// The first document is about to be taken: swap soon after it, however
				// slow this machine is. A second pass relies on the page's own timer.
				const late = cases[ urls.indexOf( url ) ]!.swaps[ viewport === 'desktop' ? 0 : 1 ] === 'late';
				if ( late && ! taken.has( `${ url } ${ viewport }` ) ) await page.evaluate( () => { setTimeout( 'play()', 2_000 ); } );
				taken.add( `${ url } ${ viewport }` );
			},
		} );
		const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
		const read = ( path: string ) => {
			const player = load( readFileSync( join( outputDir, path ), 'utf8' ) )( '#player' );
			return { video: player.find( 'video' ).length === 1, still: player.find( 'img' ).length === 1, poster: player.find( 'video' ).attr( 'poster' )?.endsWith( '/still.jpg' ) ?? false };
		};
		expect( cases.map( ( { name }, index ) => {
			const entry = entries[ urls[ index ]! ];
			return {
				name, desktop: read( entry.html ), mobile: read( entry.mobileHtml ), passes: passes.get( urls[ index ]! ),
				reported: [ 'desktop', 'mobile' ].filter( id => entry.profiles[ id ].diagnostics?.some( ( item: { code: string } ) => item.code === 'player_video_unmounted' ) ),
			};
		} ) ).toEqual( cases.map( ( { name, desktop, mobile, passes, reported } ) => ( { name, desktop, mobile, passes, reported } ) ) );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 180_000 );

it( 'does not read a re-rendered section as a still swapped for its video', async ( { newPage } ) => {
	const page = await newPage();
	await page.addInitScript( observePlayerSwaps );
	await page.route( 'http://swap.test/**', route => route.fulfill( { contentType: 'text/html', body: '<main></main>' } ) );
	const logo = '<img src="/logo.png" alt="Logo">';
	const poster = async ( before: string, after: string ) => {
		await page.goto( 'http://swap.test/' );
		await page.evaluate( html => { document.querySelector( 'main' )!.innerHTML = html; }, `<div>${ before }</div>` );
		await page.evaluate( html => { document.querySelector( 'main' )!.innerHTML = html; }, `<div>${ after }</div>` );
		return page.evaluate( () => ( { poster: document.querySelector( 'video' )!.getAttribute( 'poster' ), swaps: ( window as unknown as Record<symbol, unknown[]> )[ Symbol.for( 'data-liberation.player-swaps' ) ]!.length } ) );
	};
	// The section already held its video, whatever happened to its images.
	expect( await poster( `${ logo }<video></video>`, '<img src="/logo-2x.png" alt="Logo"><video></video>' ) ).toEqual( { poster: null, swaps: 0 } );
	// The video is new and every image came back.
	expect( await poster( logo, `${ logo }<video></video>` ) ).toEqual( { poster: null, swaps: 0 } );
	// The still that did not come back is the one the video replaced.
	expect( await poster( `${ logo }<img src="/still.jpg" alt="">`, `${ logo }<video></video>` ) ).toEqual( { poster: 'http://swap.test/still.jpg', swaps: 1 } );
}, 30_000 );
