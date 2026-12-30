import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { observePage } from './check.js';
import { createReferenceCollector } from './reference.js';
import { checkImageGeometry, checkMotion } from './rendered-contract-checks.js';
import { collectPageFacts } from './page-facts.js';
import { decidePageFacts } from './measure-decisions.js';
import { observeViewportEntrances } from '../viewport-entrances.js';
import { triggerLazyLoad, settleDocument } from '../screenshot/page-helpers.js';

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'settled motion evidence', () => {
	it( 'counts short no-fill entrances before and after completion, without counting replays twice', async ( { serve, newPage } ) => {
		const { origin } = await serve( ( request, response ) => {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( `<!doctype html><style>
				body{height:2400px}
				@keyframes fade{from{opacity:0}to{opacity:1}}
				@keyframes held{from{opacity:.2}to{opacity:1}}
				@keyframes unused{to{opacity:.5}}
				@keyframes loop{to{opacity:.5}}
				${ request.url === '/missing' ? '' : '.entrance{animation:fade 120ms}.held{animation:held 1s both paused}' }
				@media(min-width:1000px){.entrance{animation:unused 1s}}
				.loop{animation:loop 1s infinite}.zero-loop{animation:loop 0s infinite}
				.unmatched{animation:unused 1s}
			</style><p class="entrance">First</p><p class="entrance">Second</p><p class="held">Held</p>
			<p class="loop">Loop</p><p class="zero-loop">Zero-duration loop</p>
			<script>
				const first = document.querySelector('.entrance');
				first.addEventListener('animationend', () => { first.dataset.ends = Number(first.dataset.ends || 0) + 1; });
				addEventListener('scroll', () => {
					if (scrollY === 0 || first.dataset.replayed) return;
					first.dataset.replayed = 'true';
					first.style.animationName = 'none';
					getComputedStyle(first).animationName;
					first.style.animationName = '';
				});
			</script>` );
		} );
		const page = await newPage( { viewport: { width: 800, height: 400 } } );
		await page.addInitScript( observeViewportEntrances );
		const measure = async ( skipScrollProbe: boolean ) => decidePageFacts( await page.evaluate( collectPageFacts, { skipScrollProbe } ) );
		await page.goto( `${ origin }/source` );
		const expected = [ 'fade', 'fade', 'held' ];
		expect( ( await measure( true ) ).animations ).toEqual( expected );
		await page.waitForFunction( () => document.querySelector<HTMLElement>( '.entrance' )?.dataset.ends === '1' &&
			! document.getAnimations().some( animation => animation instanceof CSSAnimation && animation.animationName === 'fade' ) );
		const source = await measure( true );
		expect( source.animations ).toEqual( expected );
		expect( ( await measure( false ) ).animations ).toEqual( expected );
		expect( await page.locator( '.entrance' ).first().getAttribute( 'data-ends' ) ).toBe( '2' );
		const copy = await observePage( page, `${ origin }/copy`, 800, 0, origin, undefined, undefined, false, true );
		expect( checkMotion( source, copy ) ).toEqual( {} );
		const missing = await observePage( page, `${ origin }/missing`, 800, 0, origin, undefined, undefined, false, true );
		expect( checkMotion( source, missing ).failures?.[ 0 ] ).toContain( 'animation coverage 0 of 3 (0%) is below 80%' );
	}, 20_000 );

	it( 'settles chained in-flight effects without spending the budget on paused entrances', async ({ newPage }) => {

		{
			const page = await newPage();
			await page.setContent( `<style>@keyframes fade{from{opacity:0}to{opacity:1}}
				#paused{animation:fade 1s both paused}#first{animation:fade 300ms both}#second.go{animation:fade 300ms both}</style>
				<div id="paused">Waiting for viewport</div><div id="first">First</div><div id="second">Second</div>
				<script>document.getElementById('first').addEventListener('animationend',()=>document.getElementById('second').classList.add('go'))</script>` );
			const started = Date.now();
			await settleDocument( page, 'animations', { quietMs: 0, timeoutMs: 4_000, animations: true } );
			const elapsed = Date.now() - started;
			expect( await page.locator( '#second' ).evaluate( element => element.getAnimations().map( animation => animation.playState ) ) ).toEqual( [ 'finished' ] );
			expect( await page.locator( '#paused' ).evaluate( element => element.getAnimations()[ 0 ]!.playState ) ).toBe( 'paused' );
			expect( elapsed ).toBeLessThan( 2_500 );
		}
	}, 20_000 );

	it( 'measures resting image geometry across clock and view phases without masking real differences', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 800, height: 400 } } );
			const html = `<style>body{margin:0;height:2400px}
				@keyframes drift{from{transform:scale(1.04)}to{transform:scale(1.5)}}
				@keyframes enter{from{transform:scale(0)}to{transform:scale(1)}}
				#clock{width:300px;animation:drift 24s infinite}
				#view{width:300px;margin-top:180px;animation:enter 1s both;animation-timeline:view();animation-range:entry 0% cover 40%}
				img{width:300px;height:100px}#static{transform:scale(.8);transform-origin:0 0}
				</style><div id="clock"><img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"></div>
				<div id="view"><img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"></div>
				<div id="static"><img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"></div>`;
			await page.setContent( html );
			const sample = async ( time: number, changed = false ) => observePage( page, page.url(), 800, 0, null, undefined, async () => {
				await page.evaluate( ( { time, changed } ) => {
					const animation = document.getElementById( 'clock' )!.getAnimations()[ 0 ];
					animation.pause(); animation.currentTime = time;
					// Source runtime parks the entrance at rest; the copy uses a
					// live view timeline at its current scroll-dependent phase.
					const entrance = document.getElementById( 'view' )!;
					entrance.style.animationName = 'none';
					getComputedStyle( entrance ).animationName;
					entrance.style.animationTimeline = time === 0 ? 'auto' : 'view()';
					entrance.style.animationName = 'enter';
					const reveal = entrance.getAnimations()[ 0 ];
					if ( time === 0 ) { reveal.pause(); reveal.currentTime = 1000; }
					document.querySelector<HTMLImageElement>( '#view img' )!.style.width = changed ? '360px' : '300px';
				}, { time, changed } );
			}, true, true );
			const source = await sample( 0 );
			const candidate = await sample( 18_000 );
			expect( source.images?.map( image => image.width ) ).toEqual( [ 300, 300, 240 ] );
			expect( candidate.images ).toEqual( source.images );
			expect( checkImageGeometry( source, candidate ).failures ?? [] ).toEqual( [] );
			expect( candidate.animations ).toContain( 'enter' );
			expect( await page.locator( '#view' ).evaluate( element => element.getAnimations()[ 0 ].playState ) ).toBe( 'running' );
			expect( await page.locator( '#clock' ).evaluate( element => ( element.getAnimations()[ 0 ].effect as KeyframeEffect ).getKeyframes().length ) ).toBe( 2 );
			const changed = await sample( 12_000, true );
			expect( checkImageGeometry( source, changed ).failures?.join( ' ' ) ).toContain( 'image geometry differs' );
		}
	}, 60_000 );

	it( 'measures scroll entrances at rest against a settled copy without erasing authored offsets', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 390, height: 900 } } );
			const html = readFileSync( join( process.cwd(), 'test/fixtures/scroll-reveal-geometry.html' ), 'utf8' );
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( html );
				const source = await observePage( page, 'about:blank', width, 0, null, undefined, undefined, true );
				// Model a destination with the same layout and no entrance runtime.
				await page.evaluate( () => {
					for ( const animation of document.getAnimations() ) animation.cancel();
					for ( const id of [ 'script', 'transition' ] ) {
						const element = document.getElementById( id )!;
						element.style.cssText = 'transition:none;opacity:1;transform:none';
					}
				} );
				const copy = await observePage( page, 'about:blank', width, 0, null, undefined, undefined, true, true );
				expect( checkImageGeometry( source, copy ).failures ?? [] ).toEqual( [] );
				expect( source.typography ).toEqual( copy.typography );
				await page.locator( '#static' ).evaluate( element => { ( element as HTMLElement ).style.transform = 'none'; } );
				const changed = await observePage( page, 'about:blank', width, 0, null, undefined, undefined, true, true );
				expect( checkImageGeometry( source, changed ).failures?.join( ' ' ) ).toContain( 'image geometry differs' );
			}
		}
	}, 60_000 );

	it( 'brings every region into a layout viewport shorter than the sweep step', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 400, height: 200 } } );
			await page.setContent( `<style>body{margin:0}.item{height:40px;margin-bottom:60px}</style>
				${ Array.from( { length: 30 }, ( _, index ) => `<div class="item" data-index="${ index }"></div>` ).join( '' ) }
				<script>const observer=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting&&entry.intersectionRatio>=.5)entry.target.dataset.seen='1';},{threshold:.5});
				document.querySelectorAll('.item').forEach(item=>observer.observe(item));</script>` );
			await triggerLazyLoad( page );
			expect( await page.locator( '.item:not([data-seen])' ).count() ).toBe( 0 );
		}
	}, 60_000 );

	it( 'counts started effects, not clock progress of effects already in flight, as scroll responses', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 800, height: 400 } } );
			const html = `<style>body{margin:0;height:3000px}@keyframes clock{to{opacity:.5}}@keyframes reveal{from{opacity:0}to{opacity:1}}
				#entrance{position:absolute;top:500px;height:100px;animation:reveal 2s both paused}</style><div id="clock">Clock</div><div id="entrance">Entrance</div>`;
			const observation = await observePage( page, `data:text/html,${ encodeURIComponent( html ) }`, 800, 0, null, undefined, async () => {
				await page.evaluate( () => {
					const entrance = document.getElementById( 'entrance' )!;
					entrance.getAnimations()[ 0 ]!.currentTime = 0;
					document.getElementById( 'clock' )!.style.animation = 'clock 20s both';
					addEventListener( 'scroll', () => { if ( scrollY > 0 ) entrance.getAnimations()[ 0 ]!.play(); } );
				} );
			} );
			expect( observation.animations ).toEqual( [ 'clock', 'reveal' ] );
			expect( observation.responsiveAnimations ).toEqual( [ 'reveal' ] );
		}
	}, 60_000 );

	it( 'freezes a source observation coherent with the document after its startup splash is dismantled', async ({ serve, newContext }) => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const directory = mkdtempSync( join( parent, 'settled-startup-' ) );
		// A builder welcome screen: a fixed, textless, viewport-spanning cover with
		// its own intro motion, which fades out and removes itself well after the
		// DOM first goes quiet. Frozen early, its motion would be scored as page content.
		const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Startup</title>
			<style>body{margin:0;height:2400px}@keyframes intro{from{opacity:0}to{opacity:1}}@keyframes outro{to{opacity:0}}
			#splash{position:fixed;inset:0;background:#fff;animation:intro 10ms both}#splash.outro{animation:intro 10ms both,outro 600ms both}</style>
			<div id="splash"></div><h1>Settled content</h1>
			<script>addEventListener('load',()=>setTimeout(()=>{const splash=document.getElementById('splash');splash.classList.add('outro');splash.addEventListener('animationend',event=>{if(event.animationName==='outro')splash.remove();});},3500));</script>`;
		const { server: source } = await serve(( _request, response ) => { response.setHeader( 'content-type', 'text/html' ); response.end( html ); });

		const url = `http://127.0.0.1:${ ( source.address() as { port: number } ).port }/`;

		try {
			// Capture's own context: the collector observes from a fresh sibling page.
			const page = await ( await newContext() ).newPage();
			const collector = createReferenceCollector( directory, url, [ url ] );
			await collector.observe( page, url, 'desktop', [], { isMobile: false, hasTouch: false }, { id: 'desktop', width: 1440, height: 900, referenceWidths: [ 1440 ] } );
			const receipt = join( directory, 'capture-receipt.json' );
			writeFileSync( receipt, JSON.stringify( { source: { url }, websiteRoot: 'website', routes: [] } ) );
			const manifest = JSON.parse( readFileSync( collector.finalize( receipt ), 'utf8' ) );
			const entry = manifest.entries[ 0 ];
			expect( entry.readiness.reasons ).toEqual( [] );
			const observation = JSON.parse( readFileSync( join( directory, entry.observation.path ), 'utf8' ) );
			expect( readFileSync( join( directory, entry.document.path ), 'utf8' ) ).not.toContain( 'id="splash"' );
			expect( observation.animations ).toEqual( [] );
		} finally {
			   rmSync( directory, { recursive: true, force: true } );
		}
	}, 90_000 );
} );
