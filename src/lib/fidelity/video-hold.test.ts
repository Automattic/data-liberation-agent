import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureFullPageScreenshot, captureViewportScreenshot } from './viewport-screenshot.js';
import { holdVideoFrames } from './video-hold.js';

// One browser pass, approximately four seconds. Record a real seekable clip
// locally rather than depending on a codec fixture or an external media host.
describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'video screenshot hold', () => {
	it( 'rewinds a playing looping video on both screenshot paths without changing its HTML', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 160, height: 120 } } );
		await page.route( 'http://video.test/', route => route.fulfill( { contentType: 'text/html', body: '<style>body{margin:0}video{width:160px;height:120px}</style><video autoplay muted loop playsinline></video>' } ) );
		await page.goto( 'http://video.test/' );
		await page.evaluate( async () => {
			const canvas = document.createElement( 'canvas' );
			canvas.width = 160; canvas.height = 120;
			const ctx = canvas.getContext( '2d' )!;
			ctx.fillStyle = 'red'; ctx.fillRect( 0, 0, 160, 120 );
			const stream = canvas.captureStream( 30 );
			const recorder = new MediaRecorder( stream, { mimeType: 'video/webm;codecs=vp8' } );
			const chunks: Blob[] = [];
			recorder.ondataavailable = event => chunks.push( event.data );
			const stopped = new Promise<void>( resolve => { recorder.onstop = () => resolve(); } );
			recorder.start();
			for ( const color of [ 'red', 'blue', 'lime' ] ) {
				ctx.fillStyle = color; ctx.fillRect( 0, 0, 160, 120 );
				await new Promise( resolve => setTimeout( resolve, 400 ) );
			}
			recorder.stop(); await stopped;
			stream.getTracks().forEach( track => track.stop() );
			const video = document.querySelector( 'video' )!;
			video.src = URL.createObjectURL( new Blob( chunks, { type: 'video/webm' } ) );
			await video.play();
		} );
		const html = await page.locator( 'video' ).evaluate( video => video.outerHTML );
		await page.waitForTimeout( 600 );
		// A busy machine can keep painting the last played frame after the rewind,
		// so the hold hides the video for a frame, which draws the current one.
		await page.locator( 'video' ).evaluate( video => {
			const visibility: string[] = [];
			const sample = () => {
				const now = getComputedStyle( video ).visibility;
				if ( now !== visibility.at( -1 ) ) visibility.push( now );
				requestAnimationFrame( sample );
			};
			sample();
			Object.assign( window, { visibility } );
		} );
		const reference = PNG.sync.read( await captureViewportScreenshot( page ) );
		expect( await page.evaluate( () => ( window as unknown as { visibility: string[] } ).visibility ) ).toEqual( [ 'visible', 'hidden', 'visible' ] );
		await page.locator( 'video' ).evaluate( video => ( video as HTMLVideoElement ).play() );
		await page.waitForTimeout( 1_000 );
		const candidate = PNG.sync.read( await captureFullPageScreenshot( page ) );
		expect( candidate.data.equals( reference.data ) ).toBe( true );
		// The held frame is the first (red) frame, not just an arbitrary pause.
		expect( reference.data[ 0 ] ).toBeGreaterThan( 240 );
		expect( reference.data[ 1 ] ).toBeLessThan( 15 );
		expect( await page.locator( 'video' ).evaluate( video => ( { time: ( video as HTMLVideoElement ).currentTime, paused: ( video as HTMLVideoElement ).paused, html: video.outerHTML } ) ) ).toEqual( { time: 0, paused: true, html } );
	}, 20_000 );

	it( 'holds an autoplay video still loading behind its poster at its first frame', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 160, height: 120 } } );
		await page.route( 'http://video.test/**', route => route.fulfill( { contentType: 'text/html', body: '<style>body{margin:0}</style>' } ) );
		await page.goto( 'http://video.test/' );
		const clip = await page.evaluate( async () => {
			const canvas = document.createElement( 'canvas' );
			canvas.width = 160; canvas.height = 120;
			const ctx = canvas.getContext( '2d' )!;
			const recorder = new MediaRecorder( canvas.captureStream( 30 ), { mimeType: 'video/webm;codecs=vp8' } );
			const chunks: Blob[] = [];
			recorder.ondataavailable = event => chunks.push( event.data );
			const stopped = new Promise<void>( resolve => { recorder.onstop = () => resolve(); } );
			recorder.start();
			for ( let frame = 0; frame < 10; frame++ ) {
				ctx.fillStyle = 'red'; ctx.fillRect( 0, 0, 160, 120 );
				await new Promise( resolve => setTimeout( resolve, 40 ) );
			}
			recorder.stop(); await stopped;
			return [ ...new Uint8Array( await new Blob( chunks ).arrayBuffer() ) ];
		} );
		await page.route( 'http://video.test/clip.webm', async route => {
			await new Promise( resolve => setTimeout( resolve, 500 ) );
			await route.fulfill( { contentType: 'video/webm', body: Buffer.from( clip ) } );
		} );
		const poster = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='120'%3E%3Crect width='160' height='120' fill='blue'/%3E%3C/svg%3E";
		await page.evaluate( poster => {
			document.body.innerHTML = `<video muted playsinline autoplay src="/clip.webm" poster="${ poster }" style="display:block;width:160px;height:120px"></video>`;
		}, poster );
		await page.waitForFunction( () => document.querySelector( 'video' )!.networkState === HTMLMediaElement.NETWORK_LOADING );
		expect( await page.locator( 'video' ).evaluate( video => ( video as HTMLVideoElement ).readyState ) ).toBe( 0 );
		const held = PNG.sync.read( await captureViewportScreenshot( page ) );
		expect( held.data[ 0 ] ).toBeGreaterThan( 240 );
		expect( held.data[ 2 ] ).toBeLessThan( 15 );
	}, 20_000 );

	it( 'keeps an unstarted poster and tolerates unavailable media', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( '<video autoplay loop poster="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'/%3E"></video><video></video>' );
		const html = await page.content();
		await holdVideoFrames( page );
		expect( await page.content() ).toBe( html );
		expect( await page.locator( 'video' ).evaluateAll( ( videos: HTMLVideoElement[] ) => videos.map( video => ( { paused: video.paused, time: video.currentTime } ) ) ) ).toEqual( [ { paused: true, time: 0 }, { paused: true, time: 0 } ] );
	}, 10_000 );
} );
