import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from '../../lib/screenshot/screenshotter.js';
import { capture } from './capture.js';
import { mountWixVideoPlayers } from './video-mount.js';

const shell = ( id: string, style = '' ) => `<div id="${ id }" class="VideoPlayer1__root ${ id }" role="group" aria-label="Video Player" style="width:400px;height:225px;margin-bottom:900px;${ style }"></div>`;

/**
 * Wix video players as the server renders them, an empty box each, and what
 * their runtime does on hydration: build a player the first time its box is on
 * screen, never before.
 */
const players = ( hydrateWhen: string, shells = shell( 'clip' ) + shell( 'embed' ) ) => `<!doctype html><html><head><meta charset="utf-8"><title>Clips</title></head><body>
	<script type="application/json" id="wix-viewer-model">{}</script>
	<div id="SITE_CONTAINER"><div><main><h1>Clips</h1><p>${ 'Every clip was filmed here. '.repeat( 12 ) }</p><div style="height:1200px"></div>${ shells }</main></div></div>
	<script>
	const build = {
		clip: root => {
			root.innerHTML = '<div data-player-name="Playable"></div><div data-testid="playable-cover"><wow-image><img alt="" style="width:400px;height:225px"></wow-image><button aria-label="Play video"></button></div>';
			setTimeout( () => { root.querySelector( 'img' ).src = '/poster.svg'; }, 100 );
			setTimeout( () => { root.firstChild.innerHTML = '<div data-playable-hook="player-container"><video preload="none" playsinline src="/clip.mp4"></video></div>'; }, 300 );
		},
		embed: root => {
			root.innerHTML = '<div data-player-name="YouTube"><div></div></div>';
			setTimeout( () => { root.firstChild.innerHTML = '<iframe title="Clip" src="/embed"></iframe>'; }, 300 );
		},
	};
	const hydrate = () => {
		document.getElementById( 'SITE_CONTAINER' ).__reactContainer$a1 = {};
		for ( const root of document.querySelectorAll( '[role=group]' ) ) new IntersectionObserver( ( [ entry ], observer ) => {
			if ( ! entry.isIntersecting ) return;
			observer.disconnect();
			root.removeAttribute( 'role' );
			root.classList.add( 'wixui-video-player' );
			build[ root.id ]( root );
		} ).observe( root );
	};
	${ hydrateWhen }</script></body></html>`;

const poster = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="225"><rect width="400" height="225" fill="#264"/></svg>';

describe( 'Wix video players', () => {
	it( 'keeps the players of a page that hydrates after it was scrolled', async ( { serve } ) => {
		// The runtime takes over once capture's scroll through the page is back at the top.
		const late = `let moved=false,done=false,waiting;addEventListener('scroll',()=>{clearTimeout(waiting);if(scrollY>0)moved=true;else if(moved&&!done)waiting=setTimeout(()=>{done=true;hydrate()},700)})`;
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/poster.svg' ) {
				response.setHeader( 'Content-Type', 'image/svg+xml' );
				setTimeout( () => response.end( poster ), 300 );
				return;
			}
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( request.url === '/clips' ? players( late ) : '<!doctype html><p>Embedded</p>' );
		} );
		mkdirSync( '.tmp-test', { recursive: true } );
		const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/wix-players-' ) );
		try {
			const url = origin + '/clips';
			const result = await captureScreenshots( {
				urls: [ url ], outputDir, concurrency: 1, settleMs: 0, learnFluid: false, captureImages: false,
				viewports: [ { id: 'desktop', width: 1440, height: 900 } ], prepareCapture: capture.prepare,
			} );
			expect( result.failed ).toBe( 0 );
			const { entries } = JSON.parse( readFileSync( result.manifestPath, 'utf8' ) );
			const $ = load( readFileSync( join( outputDir, entries[ url ].html ), 'utf8' ) );
			expect( [ '#clip video', '#clip img', '#clip button', '#embed iframe' ].filter( part => ! $( part ).length ) ).toEqual( [] );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 120_000 );

	it( 'waits for each player and its poster, and scrolls nothing when all are built', async ( { newPage, serve } ) => {
		const { origin } = await serve( ( request, response ) => {
			const image = request.url === '/poster.svg';
			response.setHeader( 'Content-Type', image ? 'image/svg+xml' : 'text/html' );
			setTimeout( () => response.end( image ? poster : players( 'hydrate()' ) ), image ? 500 : 0 );
		} );
		const page = await newPage();
		await page.goto( origin );
		expect( await mountWixVideoPlayers( page ) ).toBe( 'visited' );
		expect( await page.evaluate( () => document.querySelector( 'img' )!.naturalWidth ) ).toBe( 400 );
		expect( await page.locator( '#embed iframe' ).count() ).toBe( 1 );
		await page.evaluate( () => window.scrollTo( 0, 0 ) );
		expect( await mountWixVideoPlayers( page ) ).toBe( 'none' );
		expect( await page.evaluate( () => scrollY ) ).toBe( 0 );
	} );

	it( 'skips a player no visitor can bring on screen', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( players( 'hydrate()', shell( 'clip', 'display:none' ) + `<div style="overflow:hidden;width:100px;height:300px;position:relative">${ shell( 'embed', 'position:absolute;left:600px' ) }</div>` ) );
		expect( await mountWixVideoPlayers( page, 60_000 ) ).toBe( 'visited' );
	} );

	it( 'reports a player its runtime never built, and still builds the others', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( players( 'build.clip = () => {}; hydrate()' ) );
		expect( await mountWixVideoPlayers( page, 1_500 ) ).toBe( 'pending' );
		expect( await page.locator( '#embed iframe' ).count() ).toBe( 1 );
	} );
} );
