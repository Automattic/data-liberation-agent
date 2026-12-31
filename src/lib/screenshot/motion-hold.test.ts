import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect, it as unit } from 'vitest';
import { it } from '../../../test/browser.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { createReferenceCollector, type FidelityReference } from '../fidelity/reference.js';
import { alignSourceMotion, capturedSwaps, holdSourceMotion, MOTION_HOLD_KEY, motionDisagreement, PaintRotation, observeMotionHold, readPaintedTokens, readPaintState, readScriptedMotion, recordedSourceMotion, releaseSourceMotion, RouteMotionEvidence, type SourceMotion, swapCandidates } from './motion-hold.js';
import { NODE_ID_ATTRIBUTE } from './box-tree.js';
import { captureScreenshots } from './screenshotter.js';

describe( 'motion agreement', () => {
	unit( 'counts reversals, not one-way changes that happen during rotation', () => {
		const rotation = new PaintRotation();
		rotation.observe( [ 'text:One', 'text:Loading' ] );
		rotation.observe( [ 'text:Two', 'text:Late' ] );
		rotation.observe( [ 'text:One', 'text:Late' ] );
		expect( rotation.rotating ).toEqual( new Set( [ 'text:One', 'text:Two' ] ) );
	} );

	unit( 'compares only rotating tokens with the captured document', () => {
		const captured = [ 'text:Title', 'text:One', 'text:Wide only' ];
		expect( motionDisagreement( captured, [ 'text:Title', 'text:Two' ], [ 'text:One', 'text:Two' ] ) ).toEqual( [ 'text:One', 'text:Two' ] );
		// A width-dependent static difference is not a rotation and never blocks agreement.
		expect( motionDisagreement( captured, [ 'text:Title', 'text:One' ], [ 'text:One', 'text:Two' ] ) ).toEqual( [] );
		expect( motionDisagreement( captured, [ 'text:Title', 'text:Two' ], [] ) ).toEqual( [] );
	} );

	unit( 'treats a hidden/painted swap against capture at the same width as rotation', () => {
		const captured = { painted: [ 'text:Title', 'text:One' ], latent: [ 'text:Two', 'text:Three' ], rotating: [], width: 1440 };
		const observed = { painted: [ 'text:Title', 'text:Two' ], latent: [ 'text:One', 'text:Three' ], width: 1440 };
		expect( capturedSwaps( captured, observed ) ).toEqual( [ 'text:One', 'text:Two' ] );
		// Another width legitimately shows different content.
		expect( capturedSwaps( captured, { ...observed, width: 390 } ) ).toEqual( [] );
		// Content that only appeared (a late reveal) is not a swap.
		expect( capturedSwaps( captured, { painted: [ 'text:Title', 'text:One', 'text:Two' ], latent: [ 'text:Three' ], width: 1440 } ) ).toEqual( [] );
	} );

	unit( 'gives a route one moment even when its profiles reach serialization together', async () => {
		const evidence = new RouteMotionEvidence();
		const moment = { painted: [ 'text:One' ], latent: [ 'text:Two' ], rotating: [], width: 1440 };
		// Both profiles enter before either has serialized.
		const owner = await evidence.enter( '/' );
		const waiter = evidence.enter( '/' );
		expect( owner.moment ).toBeUndefined();
		owner.claim( moment );
		owner.leave();
		expect( ( await waiter ).moment ).toBe( moment );
		// An owner that fails before serializing hands the route to the next profile.
		const failed = await evidence.enter( '/other' );
		const next = evidence.enter( '/other' );
		failed.leave();
		const successor = await next;
		expect( successor.moment ).toBeUndefined();
		successor.claim( moment );
		expect( ( await evidence.enter( '/other' ) ).moment ).toBe( moment );
		// A waiter is bounded and then serializes unaligned.
		await evidence.enter( '/stuck' );
		expect( ( await evidence.enter( '/stuck', 10 ) ).moment ).toBeUndefined();
	} );

	unit( 'treats the same swap at another width only as a candidate', () => {
		const captured = { painted: [ 'text:Title', 'text:One' ], latent: [ 'text:Two', 'text:Three' ], rotating: [], width: 1440 };
		const observed = { painted: [ 'text:Title', 'text:Two' ], latent: [ 'text:One', 'text:Three' ], width: 768 };
		expect( swapCandidates( captured, observed ) ).toEqual( [ 'text:One', 'text:Two' ] );
		expect( capturedSwaps( captured, observed ) ).toEqual( [] );
		// At capture's own width the swap is already rotation, not a candidate.
		expect( swapCandidates( captured, { ...observed, width: 1440 } ) ).toEqual( [] );
	} );
} );

// A three-slide testimonial carousel advancing every 300 ms. Each slide paints a
// distinct colour, so the screenshot names the slide it shows.
const COLORS = [ [ 220, 30, 30 ], [ 30, 160, 30 ], [ 30, 30, 220 ] ];
const carousel = ( intervalMs = 300, start = 0 ) => `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Testimonials</title>
	<style>body{margin:0;font:20px Arial}.testimonials{position:relative;height:300px}
	.slide{position:absolute;inset:0;margin:0;opacity:0;transition:opacity .7s}.slide.active{opacity:1}
	${ COLORS.map( ( [ r, g, b ], index ) => `.s${ index }{background:rgb(${ r },${ g },${ b })}` ).join( '' ) }</style></head>
	<body><main><h1>What clients say</h1><section class="testimonials">
	${ [ 'First client loved it', 'Second client recommends it', 'Third client came back' ].map( ( text, index ) => `<blockquote class="slide s${ index }${ index === start ? ' active' : '' }">${ text }</blockquote>` ).join( '\n\t' ) }
	</section></main><script>let current = ${ start };
	// Like a framework re-render: the timer posts a message, and the render it
	// schedules swaps the classes and re-arms the next timer.
	const channel = new MessageChannel();
	channel.port1.onmessage = () => {
		const slides = document.querySelectorAll('.slide');
		slides[current].classList.remove('active'); current = (current + 1) % slides.length; slides[current].classList.add('active');
		setTimeout(() => channel.port2.postMessage(0), ${ intervalMs });
	};
	setTimeout(() => channel.port2.postMessage(0), ${ intervalMs });</script></body></html>`;
const activeSlides = ( html: string ) => [ ...html.matchAll( /<blockquote class="slide s(\d)( active)?"/g ) ].filter( match => match[ 2 ] ).map( match => Number( match[ 1 ] ) );

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'source motion hold', () => {
	// About one second: one page.
	it( 'defers source timers, including ones source scripts register during the hold, and runs probe timers and frames through page wrappers', async ( { newPage, serve } ) => {
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><script>
				const nativeTimeout = window.setTimeout;
				window.setTimeout = function(...a) { return nativeTimeout.apply(this, a); };
				const nativeFrame = window.requestAnimationFrame;
				window.requestAnimationFrame = function(...a) { return nativeFrame.apply(this, a); };
				window.addEventListener('message', event => {
					if (event.data === 'rearm') setTimeout(() => { window.rearmed = true; }, 20);
				});
			</script>` );
		} );
		const page = await newPage();
		await page.addInitScript( observeMotionHold );
		await page.goto( `${ origin }/` );
		await page.evaluate( () => {
			const state = window as unknown as { ticks: number; frames: number; late: boolean; rearmed: boolean };
			state.ticks = 0; state.frames = 0; state.late = false; state.rearmed = false;
			setInterval( () => { state.ticks++; }, 20 );
			const frame = () => { state.frames++; requestAnimationFrame( frame ); };
			requestAnimationFrame( frame );
			setTimeout( () => { state.late = true; }, 150 );
		} );
		await page.waitForFunction( () => ( window as unknown as { ticks: number } ).ticks > 2 );
		expect( await holdSourceMotion( page ) ).toBe( true );
		const read = () => page.evaluate( () => { const state = window as unknown as { ticks: number; frames: number; late: boolean; rearmed: boolean }; return { ticks: state.ticks, frames: state.frames, late: state.late, rearmed: state.rearmed }; } );
		const before = await read();
		// Re-arm from a source task, not a direct probe call into a page function.
		await page.evaluate( () => window.postMessage( 'rearm', '*' ) );
		// Bound outside the page: on regression even the probe's timeout is held.
		const probe = await Promise.race( [
			page.evaluate( () => Promise.all( [
				new Promise<boolean>( resolve => setTimeout( () => resolve( true ), 30 ) ),
				new Promise<boolean>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve( true ) ) ) ),
			] ) ),
			new Promise<false>( resolve => setTimeout( () => resolve( false ), 1_000 ) ),
		] );
		await page.waitForTimeout( 300 );
		expect( probe ).toEqual( [ true, true ] );
		expect( await read() ).toEqual( before );
		await releaseSourceMotion( page );
		await page.waitForFunction( ( ticks: number ) => { const state = window as unknown as { ticks: number; late: boolean; rearmed: boolean }; return state.ticks > ticks && state.late && state.rearmed; }, before.ticks );
	}, 20_000 );

	// Sub-second: one page. A framework timer posts its render; the render lands after the hold.
	it( 'runs a render the source queued just before the hold before the held document is read', async ( { newPage, serve } ) => {
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><p id="slide">One</p><script>
				const channel = new MessageChannel();
				channel.port1.onmessage = () => { document.getElementById('slide').textContent = 'Two'; };
				window.queueRender = () => channel.port2.postMessage(0);
			</script>` );
		} );
		const page = await newPage();
		await page.addInitScript( observeMotionHold );
		await page.goto( `${ origin }/` );
		const held = await page.evaluate( async key => {
			( window as unknown as { queueRender(): void } ).queueRender();
			const hold = ( window as unknown as Record<symbol, { hold(): Promise<boolean> }> )[ Symbol.for( key ) ]!;
			return { held: await hold.hold(), text: document.getElementById( 'slide' )!.textContent };
		}, MOTION_HOLD_KEY );
		expect( held ).toEqual( { held: true, text: 'Two' } );
		await releaseSourceMotion( page );
	}, 15_000 );

	// A track of three slides that advances by itself, with its state in `aria-hidden` and a pager.
	const track = ( { start = 0, onList = false, autoplay = true } = {} ) => `<!doctype html><style>body{margin:0}.window{width:600px;overflow:hidden;white-space:nowrap;font-size:0}.item{display:inline-block;width:100%;font-size:20px}</style>
		<section role="region"><div class="window"><div class="list">${ [ 'One', 'Two', 'Three' ].map( text => `<div class="item"><p>${ text }</p></div>` ).join( '' ) }<div aria-live="off"></div></div></div>
		<div class="pager"><button>1</button><button>2</button><button>3</button></div></section><script>
		let at = ${ start };
		const list = document.querySelector('.list'), items = [...list.querySelectorAll('.item')], pager = [...document.querySelector('.pager').children];
		const draw = () => {
			for (const mover of ${ onList ? '[list]' : 'items' }) { mover.style.transition = 'transform 500ms'; mover.style.transform = 'translateX(-' + at * 600 + 'px)'; }
			items.forEach((item, i) => { for (const node of [item, ...item.children]) i === at ? node.removeAttribute('aria-hidden') : node.setAttribute('aria-hidden', 'true'); });
			pager.forEach((dot, i) => dot.classList.toggle('is-active', i === at));
		};
		window.advance = () => { at = (at + 1) % 3; draw(); };
		draw(); ${ autoplay ? 'setInterval(advance, 400);' : '' }</script>`;
	const shown = () => ( {
		text: [ ...document.querySelectorAll( '.item' ) ].filter( item => Math.abs( item.getBoundingClientRect().left ) < 1 ).map( item => item.textContent ),
		exposed: [ ...document.querySelectorAll( '.item, .item p' ) ].filter( item => ! item.hasAttribute( 'aria-hidden' ) ).map( item => item.textContent ),
		pager: [ ...document.querySelectorAll( '.is-active' ) ].map( dot => dot.textContent ),
	} );

	it( 'rests a slider that marks the slide on view with a class on its first slide', async ( { newPage, serve } ) => {
		// The next slide moves in beside the current one; the class changes hands when that transition ends.
		const slider = ( script: string ) => `<!doctype html><style>.item{display:none;transition:transform 200ms}.item.active,.item.next{display:block}.item.left{transform:translateX(-100%)}</style>
			<div class="slider"><ol>${ '<li></li>'.repeat( 4 ).replace( '<li>', '<li class="active">' ) }</ol><div class="list">${ [ 'One', 'Two', 'Three', 'Four' ].map( ( text, at ) => `<div class="item${ at ? '' : ' active' }">${ text }</div>` ).join( '' ) }</div></div><script>
			const items = [...document.querySelectorAll('.item')], dots = [...document.querySelectorAll('li')];
			const show = (from, to) => { items[from].classList.remove('active', 'left'); items[to].classList.remove('next', 'left'); items[to].classList.add('active'); dots.forEach((dot, i) => dot.classList.toggle('active', i === to)); };
			const slide = () => { const from = items.findIndex(item => item.matches('.active')), to = (from + 1) % 4; items[to].classList.add('next'); items[to].offsetWidth; items[from].classList.add('left'); items[to].classList.add('left'); items[from].addEventListener('transitionend', () => show(from, to), { once: true }); };
			${ script }</script>`;
		const state = () => [ '.item', 'li' ].map( members => [ ...document.querySelectorAll( members ) ].map( member => member.className.replace( 'item', '' ).trim() ) );
		let html = '';
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const page = await newPage();
		await page.addInitScript( observeMotionHold );
		const at = ( index: number ) => Array( 2 ).fill( [ 0, 1, 2, 3 ].map( member => member === index ? 'active' : '' ) );
		const text = ( value: string ) => page.waitForFunction( expected => document.querySelector( '.item.active' )?.textContent === expected, value );

		html = slider( 'setInterval(slide, 1200);' );
		await page.goto( `${ origin }/` );
		await text( 'Three' );
		expect( await holdSourceMotion( page ) ).toBe( true );
		expect( await page.evaluate( state ) ).toEqual( at( 0 ) );
		// The source carries on from there, and a hold during a slide change rests too.
		await releaseSourceMotion( page );
		await text( 'Two' );
		await page.waitForFunction( () => document.querySelector( '.item.active.left' ) );
		await holdSourceMotion( page );
		expect( await page.evaluate( state ) ).toEqual( at( 0 ) );
		// A script that picks a tab as the page loads, or jumps to one later, chose it.
		for ( const [ script, index ] of [ [ 'show(0, 1);', 1 ], [ 'setTimeout(() => show(0, 2), 1200);', 2 ] ] as const ) {
			html = slider( script );
			await page.goto( `${ origin }/` );
			await text( [ 'One', 'Two', 'Three' ][ index ] );
			await holdSourceMotion( page );
			expect( await page.evaluate( state ) ).toEqual( at( index ) );
		}
	}, 30_000 );

	it( 'rests a slider that advances by itself on its first slide', async ( { newPage, serve } ) => {
		let html = '';
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const page = await newPage();
		await page.addInitScript( observeMotionHold );
		const first = { text: [ 'One' ], exposed: [ 'One', 'One' ], pager: [ '1' ] };
		for ( const onList of [ false, true ] ) {
			html = track( { onList } );
			await page.goto( `${ origin }/` );
			await page.waitForFunction( () => document.querySelector( '.is-active' )?.textContent === '3' );
			expect( await holdSourceMotion( page ) ).toBe( true );
			expect( await page.evaluate( shown ) ).toEqual( first );
			expect( ( await readPaintState( page ) ).painted ).toContain( 'text:One' );
			// The source carries on by itself once released.
			await releaseSourceMotion( page );
			await page.waitForFunction( () => document.querySelector( '.is-active' )?.textContent === '2' );
		}
		// A slider the source opens on another slide keeps to it.
		html = track( { start: 1, autoplay: false } );
		await page.goto( `${ origin }/` );
		await holdSourceMotion( page );
		expect( await page.evaluate( shown ) ).toEqual( { text: [ 'Two' ], exposed: [ 'Two', 'Two' ], pager: [ '2' ] } );
	}, 30_000 );

	// About fifteen seconds: a slider that scrolls its slides, as an imported copy does.
	it( 'rests a carousel that scrolls by itself on its first slide', async ( { newPage, serve } ) => {
		const slider = ( script: string, behavior = 'smooth' ) => `<!doctype html><style>.view{width:200px;overflow:hidden}.track{display:flex}.track>*{flex:0 0 200px}</style>
			<div role="region" aria-roledescription="carousel"><div class="view"><div class="track">${ [ 'One', 'Two', 'Three', 'Four' ].map( text => `<p>${ text }</p>` ).join( '' ) }</div></div>
			<ol>${ '<li></li>'.repeat( 4 ).replace( '<li>', '<li class="is-active">' ) }</ol></div><script>
			let at = 0; const show = (index, behavior = '${ behavior }') => { at = index; document.querySelector('.view').scrollTo({ left: 200 * at, behavior }); document.querySelectorAll('li').forEach((dot, i) => dot.classList.toggle('is-active', i === at)); };
			${ script }</script>`;
		const state = () => [ document.querySelector( '.view' )!.scrollLeft / 200, [ ...document.querySelectorAll( 'li' ) ].findIndex( dot => dot.matches( '.is-active' ) ) ];
		let html = '';
		const { origin } = await serve( ( request, response ) => { if ( request.url === '/stalled' ) return; response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const page = await newPage();
		await page.addInitScript( observeMotionHold );
		const autoplay = 'setInterval(() => show((at + 1) % 4), 1300);';
		const moved = ( slide: number ) => page.waitForFunction( least => document.querySelector( '.view' )!.scrollLeft > 200 * least, slide );
		for ( const behavior of [ 'smooth', 'instant' ] ) {
			html = slider( autoplay, behavior );
			await page.goto( `${ origin }/` );
			// On the way to a slide, or arrived on it.
			await moved( behavior === 'smooth' ? 0 : 1 );
			expect( await holdSourceMotion( page ) ).toBe( true );
			expect( await page.evaluate( state ), behavior ).toEqual( [ 0, 0 ] );
		}
		// So does one whose timer is set anew for every step, on a page still loading.
		html = slider( 'const play = () => setTimeout(() => { show((at + 1) % 4); play(); }, 1300); play();' ) + '<img src="/stalled">';
		await page.goto( `${ origin }/`, { waitUntil: 'commit' } );
		await moved( 0 );
		expect( await page.evaluate( () => document.readyState ) ).not.toBe( 'complete' );
		await holdSourceMotion( page );
		expect( await page.evaluate( state ) ).toEqual( [ 0, 0 ] );
		// A carousel that opens elsewhere, or is sent to a slide later, stays there.
		for ( const [ script, index ] of [
			[ `show(1, 'instant'); ${ autoplay }`, 2 ],
			[ 'setTimeout(() => show(2), 1300);', 2 ],
			[ 'setTimeout(() => show(1), 1300);', 1 ],
			[ 'const wait = setInterval(() => { clearInterval(wait); show(1); }, 1300);', 1 ],
		] as const ) {
			html = slider( script );
			await page.goto( `${ origin }/` );
			await page.waitForFunction( left => document.querySelector( '.view' )!.scrollLeft === left, 200 * index );
			await holdSourceMotion( page );
			expect( await page.evaluate( state ), script ).toEqual( [ index, index ] );
		}
	}, 30_000 );

	// A busy machine scrolls long after the timer that asked for it.
	it( 'tells a self-playing carousel from a scripted one on a slow machine', async ( { newPage, serve } ) => {
		const slider = ( script: string ) => `<!doctype html><style>.view{width:200px;overflow:hidden}.track{display:flex}.track>*{flex:0 0 200px}</style>
			<div aria-roledescription="carousel"><div class="view"><div class="track">${ '<p>Slide</p>'.repeat( 4 ) }</div></div></div><script>
			const view = document.querySelector('.view'); let at = 0;
			const show = (index, behavior = 'smooth') => { at = index; view.scrollTo({ left: 200 * at, behavior });
				// The main thread is busy before the first scroll event gets out.
				const until = performance.now() + 600; while (performance.now() < until); };
			${ script }</script>`;
		let html = '';
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const page = await newPage();
		await page.addInitScript( observeMotionHold );
		const left = () => page.evaluate( () => document.querySelector( '.view' )!.scrollLeft );
		const autoplay = 'setInterval(() => show((at + 1) % 4), 1500);';
		for ( const [ script, slide, rests ] of [
			[ autoplay, 1, 0 ],
			// Each step goes through a frame of its own.
			[ 'setInterval(() => requestAnimationFrame(() => show((at + 1) % 4)), 1500);', 1, 0 ],
			// The script opens the slider on a slide late, while an unrelated timer repeats.
			[ "setInterval(() => {}, 1000); setTimeout(() => show(1, 'instant'), 990);", 1, 1 ],
			[ "setInterval(() => {}, 1000); addEventListener('resize', () => show(2, 'instant'));", 2, 2 ],
		] as const ) {
			html = slider( script );
			await page.setViewportSize( { width: 1280, height: 720 } );
			await page.goto( `${ origin }/` );
			await page.waitForTimeout( 1_020 );
			if ( script.includes( 'resize' ) ) await page.setViewportSize( { width: 800, height: 720 } );
			await page.waitForFunction( least => document.querySelector( '.view' )!.scrollLeft >= least, 200 * slide );
			expect( await holdSourceMotion( page ) ).toBe( true );
			expect( await left(), script ).toBe( 200 * rests );
		}
	}, 30_000 );

	it( 'aligns the held slide even when an unrelated entrance finished during rotation', async ( { newPage, serve } ) => {
		const html = carousel( 800, 1 ).replace( 'transition:opacity .7s', '' ).replace( '<main>', '<main><p>Late entrance</p>' );
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( html );
		} );
		const page = await newPage();
		await page.setViewportSize( { width: 1440, height: 900 } );
		await page.addInitScript( observeMotionHold );
		await page.goto( `${ origin }/` );
		const beforeEntrance = [ 'text:What clients say', 'text:First client loved it' ];
		const captured = { painted: beforeEntrance, latent: [ 'text:Late entrance', 'text:Second client recommends it', 'text:Third client came back' ], rotating: [], width: 1440 };
		const aligned = await alignSourceMotion( page, captured, [ beforeEntrance ], 5_000 );
		try {
			expect( aligned.held ).toBe( true );
			expect( aligned.disagreement ).toEqual( [] );
			expect( activeSlides( await page.content() ) ).toEqual( [ 0 ] );
		} finally { await aligned.release(); }
	}, 15_000 );

	// About 30 seconds: one capture with three reference cells.
	it( 'freezes the reference on the carousel slide the captured document serialized', async ( { serve } ) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'motion-hold-carousel-' ) );
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( carousel() ); } );
		const url = `${ origin }/`;
		try {
			const collector = createReferenceCollector( directory, url, [ url ] );
			const captured = await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir: directory, concurrency: 1, settleMs: 100, learnFluid: false, observeSource: collector.observe, declareSourceProfile: collector.declare } );
			expect( captured.failed ).toBe( 0 );
			const receiptPath = exportWebsiteCapture( { outputDir: directory, sourceUrl: url, platform: 'default', summary: { routesDiscovered: 1, routesCaptured: 1, routesSkipped: 0, routesFailed: 0, durationMs: captured.durationMs }, failures: [], discoveryDiagnostics: [] } );
			const manifest = JSON.parse( readFileSync( collector.finalize( receiptPath ), 'utf8' ) ) as FidelityReference;
			const website = [ ...new Set( activeSlides( readFileSync( join( directory, 'website/index.html' ), 'utf8' ) ) ) ];
			expect( website ).toHaveLength( 1 );
			expect( manifest.entries.length ).toBeGreaterThan( 0 );
			for ( const entry of manifest.entries ) {
				expect( entry.readiness.diagnostics ?? [] ).not.toContainEqual( expect.stringContaining( 'source motion disagrees' ) );
				expect( activeSlides( readFileSync( join( directory, entry.document!.path ), 'utf8' ) ) ).toEqual( website );
				const png = PNG.sync.read( readFileSync( join( directory, entry.screenshot!.path ) ) );
				// Sample the middle of the slide band below the heading.
				const offset = ( png.width * 250 + Math.floor( png.width / 2 ) ) * 4;
				const pixel = [ png.data[ offset ]!, png.data[ offset + 1 ]!, png.data[ offset + 2 ]! ];
				const shown = COLORS.findIndex( color => color.every( ( channel, index ) => Math.abs( channel - pixel[ index ]! ) < 8 ) );
				expect( shown, `${ entry.viewport }: ${ pixel.join( ',' ) }` ).toBe( website[ 0 ] );
			}
		} finally { if ( ! process.env.KEEP_MOTION ) rmSync( directory, { recursive: true, force: true } ); }
	}, 120_000 );

	// About ten seconds: one capture, no reference cells.
	it( 'does not record an entrance replayed by capture\'s own wrapper probe as source rotation', async ( { serve } ) => {
		// A runtime that remounts replays its entrance whenever the element is
		// re-inserted, as layout-geometry's real wrapper removal does (#2462). The
		// replay finishes once capture next touches the document (node ids are
		// stamped just before serialization), so readings in between see it hidden.
		const html = `<!doctype html><html><body><main><h1>About</h1><div class="wrap"><p id="enter">Replayed entrance</p></div></main><script>
			const p = document.getElementById('enter');
			const inserted = records => records.some(record => [...record.addedNodes].some(node => node.nodeType === 1 && (node === p || node.contains(p))));
			new MutationObserver(records => {
				if (inserted(records)) p.style.opacity = '0';
				else if (records.some(record => record.attributeName === '${ NODE_ID_ATTRIBUTE }')) p.style.opacity = '1';
			}).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['${ NODE_ID_ATTRIBUTE }'] });
		</script></body></html>`;
		const { origin } = await serve( ( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); } );
		const url = `${ origin }/`;
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'motion-hold-entrance-' ) );
		const motions: SourceMotion[] = [];
		try {
			const captured = await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir: directory, concurrency: 1, settleMs: 100, learnFluid: false, observeSource: async page => { const motion = recordedSourceMotion( page ); if ( motion ) motions.push( motion ); } } );
			expect( captured.failed ).toBe( 0 );
			expect( motions.length ).toBeGreaterThan( 0 );
			for ( const motion of motions ) {
				// The entrance finished before serialization, after a hidden reading.
				expect( motion.painted ).toContain( 'text:Replayed entrance' );
				expect( motion.rotating ).not.toContain( 'text:Replayed entrance' );
			}
		} finally { rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );

	// About four seconds: one page, one slow rotation, one static page.
	it( 'aligns a reference at another width to capture only when the swapped slide rotates on its own', async ( { newPage, serve } ) => {
		const slow = carousel( 1_000, 1 );
		const { origin } = await serve( ( request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			// The static page: the same swap, but nothing ever advances.
			response.end( request.url === '/static' ? slow.replace( /<script>[\s\S]*<\/script>/, '' ) : slow );
		} );
		// Capture at 1440 painted slide 0 and saw no rotation while it was held.
		const captured = { painted: [ 'text:First client loved it', 'text:What clients say' ], latent: [ 'text:Second client recommends it', 'text:Third client came back' ], rotating: [], width: 1440 };
		const page = await newPage();
		await page.setViewportSize( { width: 768, height: 900 } );
		await page.addInitScript( observeMotionHold );
		await page.goto( `${ origin }/` );
		const motion = await alignSourceMotion( page, captured, [ await readPaintedTokens( page ) ], 15_000, 5_000 );
		try {
			expect( motion.held ).toBe( true );
			expect( motion.disagreement ).toEqual( [] );
			expect( activeSlides( await page.content() ) ).toEqual( [ 0 ] );
			const png = PNG.sync.read( await page.screenshot() );
			const offset = ( png.width * 250 + Math.floor( png.width / 2 ) ) * 4;
			expect( [ png.data[ offset ], png.data[ offset + 1 ], png.data[ offset + 2 ] ] ).toEqual( COLORS[ 0 ] );
		} finally { await motion.release(); }
		// Responsive content never changes on its own: it stays as this width renders it.
		await page.goto( `${ origin }/static` );
		const started = Date.now();
		const fixed = await alignSourceMotion( page, captured, [ await readPaintedTokens( page ) ], 15_000, 1_000 );
		await fixed.release();
		expect( fixed.disagreement ).toEqual( [] );
		expect( Date.now() - started ).toBeLessThan( 5_000 );
		expect( activeSlides( await page.content() ) ).toEqual( [ 1 ] );
	}, 30_000 );

	// About five seconds: one page, one full turn of a five-slide show.
	it( 'waits out a slideshow that takes longer than the window to bring the captured slide back', async ( { newPage, serve } ) => {
		const texts = [ 'Reading room', 'Garden', 'Kitchen', 'Library', 'Workshop' ];
		const { origin } = await serve( ( _request, response ) => {
			response.setHeader( 'content-type', 'text/html' );
			response.end( `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>.slide{display:none}.slide.active{display:block}</style>
				<h1>Our rooms</h1>${ texts.map( ( text, index ) => `<p class="slide${ index === 2 ? ' active' : '' }">${ text }</p>` ).join( '' ) }
				<script>let current = 2; setInterval( () => { const slides = document.querySelectorAll( '.slide' ); slides[ current ].classList.remove( 'active' ); current = ( current + 1 ) % slides.length; slides[ current ].classList.add( 'active' ); }, 800 );</script>` );
		} );
		// Capture serialized the second slide; this page has just moved past it.
		const captured = { painted: [ 'text:Garden', 'text:Our rooms' ], latent: texts.filter( text => text !== 'Garden' ).map( text => `text:${ text }` ), rotating: [], width: 1440 };
		const page = await newPage();
		await page.setViewportSize( { width: 768, height: 900 } );
		await page.addInitScript( observeMotionHold );
		await page.goto( `${ origin }/` );
		// Every step fits the window; the whole turn does not.
		const motion = await alignSourceMotion( page, captured, [ await readPaintedTokens( page ) ], 1_800 );
		try {
			expect( motion.disagreement ).toEqual( [] );
			expect( await page.locator( '.slide.active' ).textContent() ).toBe( 'Garden' );
		} finally { await motion.release(); }
	}, 30_000 );

	// Sub-second each: a CSS-only responsive menu, no motion. Content that finished
	// painting since capture changes one way only and is not a slide to wait for.
	it( 'resolves a stable cross-width responsive menu without waiting for rotation', async ( { newPage } ) => {
		for ( const late of [ false, true ] ) {
			const page = await newPage();
			await page.setViewportSize( { width: 1440, height: 900 } );
			await page.setContent( `<style>
				.toggle{display:none}@media(max-width:800px){nav{display:none}.toggle{display:block}}
				</style><header><nav>About <a>Approach</a> <a>Collections</a></nav><button class="toggle">☰</button></header>
				<p id="late" style="visibility:${ late ? 'hidden' : 'visible' }">Free estimates</p>` );
			await page.evaluate( observeMotionHold );
			const captured = { ...await readPaintState( page ), rotating: [] };
			await page.evaluate( () => { document.getElementById( 'late' )!.style.visibility = 'visible'; } );
			await page.setViewportSize( { width: 390, height: 900 } );
			const cell = await readPaintState( page );
			expect( swapCandidates( captured, cell ).length ).toBeGreaterThan( 0 );
			const started = Date.now();
			const motion = await alignSourceMotion( page, captured, [ cell.painted ] );
			const elapsed = Date.now() - started;
			try {
				expect( motion.held ).toBe( true );
				expect( motion.disagreement ).toEqual( [] );
				expect( await readPaintState( page ) ).toEqual( cell );
				expect( page.viewportSize() ).toEqual( { width: 390, height: 900 } );
				expect( elapsed, `responsive alignment (late paint: ${ late }) took ${ elapsed }ms` ).toBeLessThan( 750 );
			} finally { await motion.release(); }
		}
	}, 20_000 );

	// Sub-second: painted tokens exclude hidden and clipped slides.
	it( 'tells a layout the page corrects once from motion', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( `<div id="layer" style="transform:translate(67px)">Layer</div><div id="swing" style="transform:rotate(0deg)">Swing</div>
			<script>(function step() { document.querySelector( '#swing' ).style.transform = 'rotate(' + performance.now() + 'deg)'; requestAnimationFrame( step ); })();</script>` );
		// The correction falls between the first two readings.
		await page.evaluate( () => { setTimeout( () => { document.querySelector<HTMLElement>( '#layer' )!.style.transform = 'translate(30px)'; }, 60 ); } );
		expect( await readScriptedMotion( page ) ).toEqual( [ expect.stringContaining( 'div:nth-child(2)' ) ] );
		expect( await page.evaluate( () => document.querySelector<HTMLElement>( '#layer' )!.style.transform ) ).toBe( 'translate(30px)' );
	}, 20_000 );
	it( 'reads painted text, excluding hidden, transparent and clipped content', async ( { newPage } ) => {
		const page = await newPage();
		await page.setContent( `<style>.track{width:200px;overflow:hidden;white-space:nowrap}.track span{display:inline-block;width:200px}</style>
			<p>Shown</p><p style="display:none">Hidden</p><p style="opacity:0">Transparent</p>
			<div style="opacity:0"><blockquote><p>Faded slide</p></blockquote></div><div style="visibility:hidden"><p>Invisible slide</p></div>
			<div class="track"><span>In view</span><span>Parked outside</span></div>` );
		expect( await readPaintedTokens( page ) ).toEqual( [ 'text:In view', 'text:Shown' ] );
		expect( ( await readPaintState( page ) ).latent ).toEqual( [ 'text:Faded slide', 'text:Hidden', 'text:Invisible slide', 'text:Parked outside', 'text:Transparent' ] );
	}, 20_000 );
} );
