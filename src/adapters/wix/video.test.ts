import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { capturePageHtml } from '../../lib/screenshot/page-serialization.js';
import { capture } from './capture.js';
import { selectWixVideoRendition, wixVideoRecord } from './video.js';

const MB = 1024 * 1024;

/** A `data-video-info` record in the shape the Wix video player publishes. */
function videoInfo( origin: string ): string {
	const rendition = ( quality: string, width: number, height: number ) => ( {
		quality,
		width,
		height,
		types: [ { format: 'mp4', uri: `video/clip/${ quality }/mp4/file.mp4`, url: `${ origin }/video/clip/${ quality }/mp4/file.mp4` } ],
	} );
	return JSON.stringify( {
		name: 'clip.mp4',
		poster: { uri: 'clip-poster.jpg', width: 1920, height: 1080, url: `${ origin }/media/clip-poster.jpg/v1/fill/w_1920,h_1080/clip-poster.jpg` },
		adaptiveSources: [ { format: 'hls', url: `${ origin }/site/media/video/clip/hls` } ],
		sources: [
			rendition( '360p', 640, 360 ),
			rendition( '480p', 854, 480 ),
			rendition( '720p', 1280, 720 ),
			rendition( '1080p', 1920, 1080 ),
		],
		hasAudio: true,
		autoplay: true,
		focalPoint: { x: 50, y: 30 },
	} );
}

const BYTES: Record< string, number > = {
	'/video/clip/360p/mp4/file.mp4': 1 * MB,
	'/video/clip/480p/mp4/file.mp4': 2 * MB,
	'/video/clip/720p/mp4/file.mp4': 4 * MB,
	// Larger than a portable media file may be.
	'/video/clip/1080p/mp4/file.mp4': 9 * MB,
};

describe( 'wixVideoRecord', () => {
	it( 'reads the progressive renditions and the poster, not the adaptive stream', () => {
		const record = wixVideoRecord( videoInfo( 'https://video.example.test' ) );
		expect( record?.renditions.map( ( rendition ) => [ rendition.width, rendition.height ] ) ).toEqual( [
			[ 640, 360 ], [ 854, 480 ], [ 1280, 720 ], [ 1920, 1080 ],
		] );
		expect( record?.renditions.every( ( rendition ) => rendition.url.endsWith( '/mp4/file.mp4' ) ) ).toBe( true );
		expect( record?.poster ).toBe( 'https://video.example.test/media/clip-poster.jpg/v1/fill/w_1920,h_1080/clip-poster.jpg' );
		expect( record?.focalPoint ).toEqual( { x: 50, y: 30 } );
	} );

	it( 'refuses records with no playable rendition', () => {
		expect( wixVideoRecord( 'not json' ) ).toBeNull();
		expect( wixVideoRecord( JSON.stringify( { sources: [ { width: 640, height: 360, types: [ { format: 'hls', url: 'https://x.test/a' } ] } ] } ) ) ).toBeNull();
	} );
} );

/** A `data-video-info` record in the shape a background `<wix-video>` publishes. */
function backgroundVideoInfo(): string {
	return JSON.stringify( {
		videoId: '498fe4_background',
		videoWidth: 1920,
		videoHeight: 1080,
		autoPlay: true,
		qualities: [
			{ quality: '480p', size: 409920, url: 'video/498fe4_background/480p/mp4/file.mp4' },
			{ quality: '720p', size: 921600, url: 'video/498fe4_background/720p/mp4/file.mp4' },
			{ quality: '1080p', size: 2073600, url: 'video/498fe4_background/1080p/mp4/file.mp4' },
		],
	} );
}

describe( 'wixVideoRecord on a background-video record', () => {
	it( 'reads the quality list, deriving each rendition from its label and the intrinsic size', () => {
		const record = wixVideoRecord( backgroundVideoInfo() );
		expect( record?.renditions.map( ( rendition ) => [ rendition.width, rendition.height, rendition.url ] ) ).toEqual( [
			[ 853, 480, 'https://video.wixstatic.com/video/498fe4_background/480p/mp4/file.mp4' ],
			[ 1280, 720, 'https://video.wixstatic.com/video/498fe4_background/720p/mp4/file.mp4' ],
			[ 1920, 1080, 'https://video.wixstatic.com/video/498fe4_background/1080p/mp4/file.mp4' ],
		] );
	} );

	it( 'refuses a background record with no intrinsic size to scale from', () => {
		expect( wixVideoRecord( JSON.stringify( { qualities: [ { quality: '720p', url: 'video/x/720p/mp4/file.mp4' } ] } ) ) ).toBeNull();
	} );
} );

describe( 'selectWixVideoRendition', () => {
	const renditions = wixVideoRecord( videoInfo( 'https://video.example.test' ) )!.renditions;
	const bytes = new Map( Object.entries( BYTES ).map( ( [ path, size ] ) => [ `https://video.example.test${ path }`, size ] ) );

	it( 'takes the smallest rendition that covers the rendered width', () => {
		expect( selectWixVideoRendition( renditions, 772, bytes )?.width ).toBe( 854 );
	} );

	it( 'falls back to the widest rendition a portable website can carry', () => {
		// 1440px wide wants 1080p, which is over the byte limit.
		expect( selectWixVideoRendition( renditions, 1448, bytes )?.width ).toBe( 1280 );
	} );

	it( 'keeps a rendition whose size is unknown eligible', () => {
		expect( selectWixVideoRendition( renditions, 1448, new Map() )?.width ).toBe( 1920 );
	} );

	it( 'does not take an unread rendition above one that is already too large', () => {
		const [ small, medium, ...larger ] = renditions;
		const read = new Map( [ [ small!.url, 4 * MB ], [ medium!.url, 6 * MB ] ] );
		expect( larger.length ).toBeGreaterThan( 0 );
		expect( selectWixVideoRendition( renditions, medium!.width, read ) ).toBe( small );
	} );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix video player at serialization', () => {
	let server: Server;
	let origin: string;

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const path = new URL( request.url ?? '/', 'http://localhost' ).pathname;
			if ( path in BYTES ) {
				response.writeHead( 200, { 'content-type': 'video/mp4', 'content-length': String( BYTES[ path ] ) } );
				response.end();
				return;
			}
			if ( path.startsWith( '/media/' ) ) {
				response.writeHead( 200, { 'content-type': 'image/svg+xml' } );
				response.end( '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"/>' );
				return;
			}
			const info = videoInfo( origin ).replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' );
			response.writeHead( 200, { 'content-type': 'text/html' } );
			response.end( `<!doctype html><style>
				body{margin:0}
				.root{width:1440px;height:810px;container-type:size}
				.wrapper,.container,.box{position:relative;width:100%;height:100%}
				.wow{display:block;position:relative;width:100%;height:100%}
				.runtime-video{position:absolute;inset:0;width:100%;height:100%;opacity:0}
				.play,.controls{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
				.controls{opacity:0}
			</style>
			<main>
				<div id="player" class="root wixui-video-upload"><div class="wrapper"><div class="container" style="--aspect-ratio:1.78" tabindex="0">
					<div class="box"><wow-video class="wow" data-video-info="${ info }">
						<video class="runtime-video" muted autoplay preload="none" src="${ origin }/video/clip/1080p/mp4/file.mp4"></video>
						<wow-image id="videoPoster_player"><img alt="clip.mp4" style="object-fit:cover;width:100%;height:100%" src="${ origin }/media/clip-poster.jpg/v1/fill/w_1440,h_810/clip.jpg"></wow-image>
					</wow-video></div>
					<div class="play"><button type="button" class="play-button" aria-label="Play video"><svg width="36" height="36" viewBox="0 0 36 36"><rect width="36" height="36" rx="18" fill="#000624"/></svg></button></div>
					<div class="controls"><button type="button" aria-label="Mute">🔊</button></div>
				</div></div></div>
				<div id="background"><wow-video class="wow" data-video-info="${ info }"><video src="${ origin }/video/clip/360p/mp4/file.mp4"></video></wow-video></div>
			</main>` );
		} );
		await new Promise< void >( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }`;
	} );

	afterAll( async () => {
		await new Promise( ( resolve ) => server.close( resolve ) );
	} );

	it( 'leaves a standard video with a portable rendition, poster, controls, the source size and its resting play button', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			await page.goto( `${ origin }/` );
			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );

			const player = page.locator( '#player' );
			expect( await player.locator( 'wow-video' ).count() ).toBe( 0 );
			// The runtime's buttons answer to nothing in a copy.
			expect( await player.locator( 'button' ).count() ).toBe( 0 );
			// Its hidden control bar goes; the play button it painted at rest
			// stays as a picture over the poster that lets clicks through.
			expect( await player.locator( '.controls' ).count() ).toBe( 0 );
			const overlay = player.locator( '.play' );
			expect( await overlay.count() ).toBe( 1 );
			expect( await overlay.evaluate( ( element ) => ( {
				hidden: element.getAttribute( 'aria-hidden' ),
				pointerEvents: getComputedStyle( element ).pointerEvents,
				visibility: getComputedStyle( element ).visibility,
				picture: element.querySelector( 'span.play-button > svg' )?.getBoundingClientRect().width,
			} ) ) ).toEqual( { hidden: 'true', pointerEvents: 'none', visibility: 'visible', picture: 36 } );
			// A click on the play button reaches the video, whose native
			// controls play it.
			expect( await page.evaluate( () => document.elementFromPoint( 720, 405 )?.tagName ) ).toBe( 'VIDEO' );
			// No native control bar at rest, where the source shows none: the
			// panel is hidden until the player is hovered or focused, and then
			// the native controls replace the play button.
			const rules = await page.evaluate( () => [ ...document.styleSheets ].flatMap( ( sheet ) => [ ...sheet.cssRules ].map( ( rule ) => rule.cssText ) ) );
			expect( rules.some( ( rule ) => /:not\(:hover\):not\(:focus-within\) video::-webkit-media-controls-panel\s*\{\s*display: none;/.test( rule ) ) ).toBe( true );
			expect( await player.evaluate( ( element ) => element.matches( '[class*="wix-video-player"]' ) ) ).toBe( true );
			await page.mouse.move( 720, 405 );
			expect( await overlay.evaluate( ( element ) => getComputedStyle( element ).visibility ) ).toBe( 'hidden' );
			await page.mouse.move( 0, 899 );
			const video = player.locator( 'video' );
			expect( await video.count() ).toBe( 1 );
			const attributes = await video.evaluate( ( element ) => Object.fromEntries(
				[ ...element.attributes ].map( ( attribute ) => [ attribute.name, attribute.value ] )
			) );
			expect( attributes ).toMatchObject( {
				// 1440px wants 1080p, which a portable website cannot carry.
				src: `${ origin }/video/clip/720p/mp4/file.mp4`,
				poster: `${ origin }/media/clip-poster.jpg/v1/fill/w_1440,h_810/clip.jpg`,
				controls: '',
				width: '1280',
				height: '720',
			} );
			expect( attributes ).not.toHaveProperty( 'autoplay' );
			expect( attributes ).not.toHaveProperty( 'class' );
			// The static video fills the player box, as the runtime's did.
			expect( await video.evaluate( ( element ) => {
				const box = element.getBoundingClientRect();
				return [ box.width, box.height, getComputedStyle( element ).opacity ];
			} ) ).toEqual( [ 1440, 810, '1' ] );

			// A video outside the player component is not this contract.
			expect( await page.locator( '#background wow-video' ).count() ).toBe( 1 );
			expect( await page.content() ).not.toMatch( /data-blocks-engine-capture-wix-video="/ );

			// The stylesheet survives into the captured document, where a
			// page-added sheet is kept only when it styles something at rest.
			const serverHtml = await ( await page.request.get( `${ origin }/` ) ).text();
			const html = await capturePageHtml( page, [], serverHtml );
			expect( html ).toMatch( /<style id="data-blocks-engine-capture-wix-video-css">[^<]*video::-webkit-media-controls-panel/ );
		}
	}, 30_000 );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix background video at serialization', () => {
	let server: Server;
	let origin: string;
	let dropped = 0;

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const path = new URL( request.url ?? '/', 'http://localhost' ).pathname;
			// The first size request for the largest file gets no answer.
			if ( path === '/video/clip/1080p/mp4/file.mp4' && request.method === 'HEAD' && dropped++ === 0 ) { request.socket.destroy(); return; }
			if ( path in BYTES ) {
				response.writeHead( 200, { 'content-type': 'video/mp4', 'content-length': String( BYTES[ path ] ) } );
				response.end();
				return;
			}
			response.writeHead( 404 );
			response.end();
		} );
		await new Promise< void >( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }`;
	} );

	afterAll( async () => {
		await new Promise( ( resolve ) => server.close( resolve ) );
	} );

	/** A background `<wix-video>` record: a quality list with absolute URLs, no per-entry dimensions. */
	function backgroundVideoInfo(): string {
		return JSON.stringify( {
			videoId: '498fe4_background',
			videoWidth: 1920,
			videoHeight: 1080,
			autoPlay: true,
			qualities: [ '480p', '720p', '1080p' ].map( ( quality ) => ( {
				quality,
				size: Number( quality.slice( 0, -1 ) ) * 1024,
				url: `${ origin }/video/clip/${ quality }/mp4/file.mp4`,
			} ) ),
		} );
	}

	it( 're-points a background video at a portable rendition and keeps its background semantics', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			const info = backgroundVideoInfo().replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' );
			await page.setContent( `<!doctype html><body style="margin:0">
				<section style="position:relative;width:1440px;height:810px">
					<wix-video data-video-info="${ info }" class="bgVideo" style="position:absolute;inset:0">
						<video muted loop autoplay playsinline src="${ origin }/video/clip/1080p/mp4/file.mp4"></video>
					</wix-video>
				</section>
			</body>` );
			await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );

			// The background element stays, classes and all: it is not a player.
			const container = page.locator( 'wix-video.bgVideo' );
			expect( await container.count() ).toBe( 1 );
			const video = container.locator( 'video' );
			expect( await video.count() ).toBe( 1 );
			const attributes = await video.evaluate( ( element ) => Object.fromEntries(
				[ ...element.attributes ].map( ( attribute ) => [ attribute.name, attribute.value ] )
			) );
			// 1440px wants 1080p, which a portable website cannot carry.
			expect( attributes.src ).toBe( `${ origin }/video/clip/720p/mp4/file.mp4` );
			expect( dropped ).toBe( 2 );
			// Background semantics are untouched: no controls appear.
			expect( attributes ).toMatchObject( { muted: '', loop: '', autoplay: '', playsinline: '' } );
			expect( attributes ).not.toHaveProperty( 'controls' );
		}
	}, 30_000 );

	it( 'reveals a background video that has not started, and no other transparent one', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const video = ( id: string, attributes: string ) => `<wix-video class="bgVideo"><video id="${ id }" class="video" muted playsinline ${ attributes }></video><img alt=""></wix-video>`;
		await page.setContent( `<!doctype html><style>.video{opacity:0}</style><body>${
			video( 'waiting', `autoplay src="${ origin }/video/clip/360p/mp4/file.mp4"` ) }${
			video( 'hidden', `autoplay style="opacity:0" src="${ origin }/video/clip/360p/mp4/file.mp4"` ) }${
			video( 'on-click', `src="${ origin }/video/clip/360p/mp4/file.mp4"` ) }${
			video( 'empty', 'autoplay' ) }</body>` );
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'tablet' } );
		expect( await page.locator( 'video' ).evaluateAll( videos => Object.fromEntries( videos.map( node => [ node.id, getComputedStyle( node ).opacity ] ) ) ) )
			.toEqual( { waiting: '1', hidden: '0', 'on-click': '0', empty: '0' } );
	}, 30_000 );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix Playable video player at serialization', () => {
	let server: Server;
	let origin: string;
	/** Sizes the host declares; a quality missing here was never published. */
	const sizes: Record< string, number > = {
		'/video/long/1080p/mp4/file.mp4': 180 * MB,
		'/video/long/720p/mp4/file.mp4': 80 * MB,
		'/video/long/480p/mp4/file.mp4': 40 * MB,
		'/video/long/360p/mp4/file.mp4': 20 * MB,
		'/video/short/720p/mp4/file.mp4': 30 * MB,
		'/video/short/480p/mp4/file.mp4': 15 * MB,
		'/video/huge/1080p/mp4/file.mp4': 400 * MB,
		'/video/huge/480p/mp4/file.mp4': 90 * MB,
	};

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const size = sizes[ new URL( request.url ?? '/', 'http://localhost' ).pathname ];
			response.writeHead( size ? 200 : 403, size ? { 'content-type': 'video/mp4', 'content-length': String( size ) } : {} );
			response.end();
		} );
		await new Promise< void >( ( resolve ) => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }`;
	} );

	afterAll( async () => {
		await new Promise( ( resolve ) => server.close( resolve ) );
	} );

	it( 'steps a file over the export limit down to the largest published quality within it', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const player = ( id: string, src: string ) => `<div id="${ id }" class="VideoPlayer1__root wixui-video-player">
			<div data-player-name="Playable"><div data-playable-hook="player-container">
				<video preload="none" playsinline src="${ origin }${ src }"></video>
			</div></div></div>`;
		await page.setContent( `<!doctype html><body>
			${ player( 'long', '/video/long/1080p/mp4/file.mp4' ) }
			${ player( 'short', '/video/short/720p/mp4/file.mp4' ) }
			${ player( 'huge', '/video/huge/1080p/mp4/file.mp4' ) }
			<video id="outside" preload="none" src="${ origin }/video/long/1080p/mp4/file.mp4"></video>
		</body>` );
		await capture.beforeSerialize!( page, { url: page.url(), viewport: 'desktop' } );

		const src = ( selector: string ) => page.locator( selector ).getAttribute( 'src' );
		expect( await src( '#long video' ) ).toBe( `${ origin }/video/long/480p/mp4/file.mp4` );
		// A file the export can carry stays the one the source plays.
		expect( await src( '#short video' ) ).toBe( `${ origin }/video/short/720p/mp4/file.mp4` );
		// No published quality fits, so the limit still applies.
		expect( await src( '#huge video' ) ).toBe( `${ origin }/video/huge/1080p/mp4/file.mp4` );
		expect( await src( '#outside' ) ).toBe( `${ origin }/video/long/1080p/mp4/file.mp4` );
	}, 30_000 );
} );
