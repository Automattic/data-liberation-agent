import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Page } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../test/browser.js';
import { mergeViewportEntranceStates, observeViewportEntrances, stampViewportEntrances, withViewportEntrances } from './viewport-entrances.js';
import { stampNodeIds } from './screenshot/box-tree.js';
import { exportWebsiteCapture } from './capture-export.js';
import { triggerLazyLoad } from './screenshot/page-helpers.js';
import { capturePageHtml } from './screenshot/page-serialization.js';
import { type ProfileDiagnostic } from './screenshot/manifest-queue.js';
import { markInitialDocument } from './screenshot/initial-document.js';
import * as cheerio from 'cheerio';
import { startStaticServer } from './static-server.js';
import { watchSourceRuntimeErrors } from './source-readiness.js';
import { checkMotion } from './fidelity/rendered-contract-checks.js';
import { observePage, checkFidelity } from './fidelity/check.js';
import { createReferenceCollector } from './fidelity/reference.js';
import { captureScreenshots } from './screenshot/screenshotter.js';
import { capture as wixCapture } from '../adapters/wix/capture.js';

const fixture = ( repeat: boolean ) => `<!doctype html><html><head><style>
body{margin:0} .spacer{height:1800px} .entrance{height:120px;opacity:0;transform:translateY(26px);transition:opacity .9s cubic-bezier(.22,1,.36,1),transform .9s cubic-bezier(.22,1,.36,1);transition-delay:180ms}
.entrance[data-active="true"]{opacity:1;transform:none} button{transition:background-color .2s} button:hover{background-color:red}
.ambient{width:100px;animation:drift 2s infinite}@keyframes drift{to{transform:translateX(3px)}}
@media(prefers-reduced-motion:reduce){.entrance{opacity:1;transform:none;transition:none}}
</style></head><body><button>Hover</button><div class="ambient">Ambient</div><div class="spacer"></div>
<section class="entrance" data-active="false">Viewport entrance</section><div class="spacer"></div><script>
setTimeout(()=>{const observer=new IntersectionObserver(entries=>{for(const entry of entries){if(entry.isIntersecting){entry.target.dataset.active='true';${ repeat ? '' : 'observer.unobserve(entry.target);' }}${ repeat ? "else entry.target.dataset.active='false';" : '' }}},{rootMargin:'0px 0px -10% 0px',threshold:.2});observer.observe(document.querySelector('.entrance'));window.fixtureReady=true;},100);
</script></body></html>`;

async function pose( page: Page ) {
	return page.locator( 'section.entrance' ).evaluate( element => {
		const style = getComputedStyle( element );
		return { opacity: style.opacity, transform: style.transform, active: element.getAttribute( 'data-active' ) };
	} );
}

describe( 'source-observed viewport transition entrances', () => {
	it( 'validates repeat sides and merges their union while retaining legacy two-sided evidence', () => {
		const state = { attributes: { class: { before: 'pending', after: 'shown' } }, rootMargin: '0px', threshold: [ 0 ], repeat: true };
		const raw = ( repeatSides: unknown ) => JSON.stringify( { ...state, repeatSides } );
		expect( JSON.parse( mergeViewportEntranceStates( raw( [ 'below' ] ), raw( [ 'above' ] ) )! ).repeatSides ).toEqual( [ 'above', 'below' ] );
		expect( JSON.parse( mergeViewportEntranceStates( raw( [ 'below' ] ), JSON.stringify( state ) )! ).repeatSides ).toBeUndefined();
		for ( const repeatSides of [ [], [ 'below', 'below' ], [ 'left' ], 'below', null ] ) {
			expect( mergeViewportEntranceStates( raw( repeatSides ), raw( repeatSides ) ) ).toBeUndefined();
		}
		const nonRepeating = JSON.stringify( { ...state, repeat: false, repeatSides: [ 'below' ] } );
		expect( mergeViewportEntranceStates( nonRepeating, nonRepeating ) ).toBeUndefined();
		expect( withViewportEntrances( `<div data-blocks-engine-capture-viewport-entrance='${ nonRepeating }'></div>` ) ).toContain( 'Invalid viewport entrance evidence' );
	});

	it( 'keeps an inline transition longhand on a replayed entrance', async ( { newPage } ) => {
		// Cards that enter one after another often differ only in this inline delay.
		const state = JSON.stringify( { attributes: { class: { before: 'card', after: 'card in' } }, rootMargin: '0px', threshold: [ 0 ], repeat: false } );
		const page = await newPage();
		await page.setContent( withViewportEntrances( `<!doctype html><html><head><style>.card{opacity:0;transition:opacity 1s}.card.in{opacity:1}</style></head><body>
			<p class="card in" style="transition-delay: 320ms" data-blocks-engine-capture-viewport-entrance='${ state }'>Fourth card</p></body></html>` ) );
		await expect.poll( () => page.locator( 'p' ).getAttribute( 'class' ) ).toBe( 'card in' );
		expect( await page.locator( 'p' ).evaluate( element => getComputedStyle( element ).transitionDelay ) ).toBe( '0.32s' );
	} );

	for ( const { repeat, scroll, belowOnly = false } of [ { repeat: false, scroll: false }, { repeat: true, scroll: false }, { repeat: true, scroll: true }, { repeat: true, scroll: true, belowOnly: true } ] ) it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		`captures and exports real timed viewport transitions (${ scroll ? belowOnly ? 'below-only scroll listener' : 'scroll listener' : 'IO' }, ${ repeat ? 'repeating' : 'one-shot' })`, async ({ newPage }) => {
		const directory = mkdtempSync( join( tmpdir(), 'liberation-viewport-entrances-' ) );
		let server: Awaited<ReturnType<typeof startStaticServer>> | undefined;
		try {
			const source = await newPage( { viewport: { width: 1024, height: 700 } } );
			await source.addInitScript( observeViewportEntrances );
			const htmlFixture = scroll ? fixture( repeat )
				.replace( '.entrance[data-active="true"]', '.entrance.arrived' )
				.replace( '</style>', `.rest{height:120px;transition:transform .4s}
					.flip{transform:perspective(2500px) rotateY(-100deg)}.flip.arrived{transform:perspective(2500px) rotateY(0)}
					.slide{transform:translate3d(-100px,0,0) perspective(800px)}.slide.arrived{transform:translate3d(0,0,0) perspective(800px)}</style>` )
				.replace( '<section class="entrance"', '<div class="rest flip">Flip</div><div class="rest slide">Slide</div><section class="entrance"' )
				.replace( '<button>Hover</button>', '<h1 class="entrance arrived" id="hero">Visible at load</h1><button>Hover</button>' )
				.replace( /setTimeout\(\(\)=>\{const observer=[\s\S]*?\},100\);/, `setTimeout(()=>{
					function update(){for(const element of document.querySelectorAll('.entrance,.rest')){
						const r=element.getBoundingClientRect();element.classList.toggle('arrived',r.top<innerHeight-60${ belowOnly ? '' : '&&r.bottom>0' });
					}}
					addEventListener('scroll',update,{passive:true});update();window.fixtureReady=true;
				},100);` ) : fixture( repeat );
			await source.goto( `data:text/html,${ encodeURIComponent( htmlFixture ) }` );
			// The hero is already revealed before any scroll; let its initial pose settle.
			if ( scroll ) await source.locator( '#hero' ).evaluate( async element => { await Promise.all( element.getAnimations().map( effect => effect.finished ) ); } );
			await source.waitForFunction( () => ( window as typeof window & { fixtureReady?: boolean } ).fixtureReady );
			expect( ( await pose( source ) ).opacity ).toBe( '0' );
			// Box-tree identity is stamped mid-observation; it is capture evidence, not an entrance change.
			await stampNodeIds( source );
			await triggerLazyLoad( source );
			await stampViewportEntrances( source );
			const evidence = await source.locator( 'section.entrance' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' );
			expect( JSON.parse( evidence! ) ).toMatchObject( { repeat, rootMargin: scroll ? '0px' : '0px 0px -10% 0px', attributes: scroll ? { class: { before: 'entrance', after: 'entrance arrived' } } : { 'data-active': { before: 'false', after: 'true' } } } );
			if ( repeat ) expect( JSON.parse( evidence! ).repeatSides ).toEqual( belowOnly ? [ 'below' ] : [ 'above', 'below' ] );
			expect( Object.keys( JSON.parse( evidence! ).attributes ) ).not.toContain( 'data-blocks-engine-node-id' );
			expect( JSON.parse( evidence! ).threshold[ 0 ] ).toBeCloseTo( scroll ? 0 : 0.2 );
			if ( scroll ) {
				for ( const name of [ 'flip', 'slide' ] ) {
					const restEvidence = await source.locator( `.${ name }` ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' );
					expect( JSON.parse( restEvidence! ).attributes.class ).toEqual( { before: `rest ${ name }`, after: `rest ${ name } arrived` } );
				}
				expect( await source.locator( '#hero' ).getAttribute( 'class' ) ).toBe( 'entrance arrived' );
				const heroEvidence = await source.locator( '#hero' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' );
				if ( heroEvidence ) expect( JSON.parse( heroEvidence ).attributes.class ).toEqual( { before: 'entrance', after: 'entrance arrived' } );
			}
			for ( const path of [ 'html', 'screenshots' ] ) mkdirSync( join( directory, path ) );
			writeFileSync( join( directory, 'html/home.html' ), await source.content() );
			writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { 'https://fixture.test/': { html: 'html/home.html' } } } ) );
			exportWebsiteCapture( { outputDir: directory, sourceUrl: 'https://fixture.test/', platform: 'generic', summary: {}, failures: [] } );
			const html = readFileSync( join( directory, 'website/index.html' ), 'utf8' );
			expect( html ).not.toContain( 'window.fixtureReady' );
			expect( html ).toContain( 'data-blocks-engine-capture-viewport-entrances' );
			server = await startStaticServer( join( directory, 'website' ) );
			const candidate = await newPage( { viewport: { width: 1024, height: 700 } } );
			await candidate.goto( server.url );
			expect( await pose( candidate ) ).toMatchObject( { opacity: '0', active: 'false' } );
			if ( scroll ) await expect.poll( () => candidate.locator( '#hero' ).evaluate( element => ( { opacity: getComputedStyle( element ).opacity, transform: getComputedStyle( element ).transform } ) ), { timeout: 3_000 } ).toEqual( { opacity: '1', transform: 'none' } );
			await candidate.locator( 'section.entrance' ).scrollIntoViewIfNeeded();
			await candidate.waitForFunction( scroll => scroll ? document.querySelector( 'section.entrance' )?.classList.contains( 'arrived' ) : document.querySelector( 'section.entrance' )?.getAttribute( 'data-active' ) === 'true', scroll );
			const effects = await candidate.locator( 'section.entrance' ).evaluate( element => element.getAnimations().map( animation => ( {
				property: ( animation as CSSTransition ).transitionProperty,
				...animation.effect?.getTiming(),
			} ) ) );
			expect( effects ).toEqual( expect.arrayContaining( [ expect.objectContaining( { property: 'opacity', duration: 900, delay: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' } ), expect.objectContaining( { property: 'transform', duration: 900 } ) ] ) );
			await candidate.locator( 'section.entrance' ).evaluate( async element => { await Promise.all( element.getAnimations().map( effect => effect.finished ) ); } );
			expect( await pose( candidate ) ).toMatchObject( { opacity: '1', transform: 'none' } );
			expect( await candidate.locator( '.ambient' ).evaluate( element => element.getAnimations()[ 0 ]?.effect?.getTiming().iterations ) ).toBe( Infinity );
			if ( belowOnly ) {
				await candidate.evaluate( () => scrollTo( 0, document.body.scrollHeight ) );
				await candidate.waitForTimeout( 200 );
				expect( await candidate.locator( 'section.entrance' ).getAttribute( 'class' ) ).toBe( 'entrance arrived' );
			}
			await candidate.locator( 'button' ).hover();
			expect( await candidate.locator( 'button' ).evaluate( element => element.getAnimations().some( effect => effect instanceof CSSTransition ) ) ).toBe( true );
			if ( repeat ) await candidate.waitForFunction( scroll => scroll ? ! document.querySelector( 'section.entrance' )?.classList.contains( 'arrived' ) : document.querySelector( 'section.entrance' )?.getAttribute( 'data-active' ) === 'false', scroll );
			else expect( ( await pose( candidate ) ).active ).toBe( 'true' );
			const reduced = await newPage( { reducedMotion: 'reduce' } );
			await reduced.goto( server.url );
			expect( await pose( reduced ) ).toMatchObject( { opacity: '1', transform: 'none' } );
			const noScript = await newPage( { javaScriptEnabled: false } );
			await noScript.goto( server.url );
			expect( ( await pose( noScript ) ).opacity ).toBe( '1' );
		} finally { await server?.close();  rmSync( directory, { recursive: true, force: true } ); }
	}, 30_000 );

	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'serializes scroll-scrubbed inline styles below the fold in their in-view pose (#1158)', async ({ newContext }) => {

		const directory = mkdtempSync( join( tmpdir(), 'liberation-scroll-scrubbed-' ) );
		try {
			const sourceUrl = 'https://fixture.test/';
			const context = await newContext( { viewport: { width: 1440, height: 900 } } );
			await context.addInitScript( observeViewportEntrances );
			await context.route( 'https://fixture.test/**', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><html><head>
<style>.spacer{height:120vh}.card{width:400px;height:300px;margin:40px auto;background:#ff5400}.word{font-size:48px}</style></head><body>
<main><div class="spacer"><h1>Top</h1></div><div class="card" id="card"></div><p class="word" id="word">Revealed text</p><div class="spacer"></div></main>
<script>
const card = document.getElementById('card'), word = document.getElementById('word');
function update() {
  const r = card.getBoundingClientRect();
  const p = Math.min(1, Math.max(0, (innerHeight - r.top) / (innerHeight * 0.6)));
  card.style.clipPath = \`inset(\${(1 - p) * 45}%)\`;
  card.style.transform = \`scale(\${0.6 + 0.4 * p})\`;
  word.style.color = p < 1 ? 'rgb(250,180,150)' : 'rgb(0,0,0)';
}
addEventListener('scroll', update, { passive: true }); update();
</script></body></html>` } ) );
			const source = await context.newPage();
			await source.goto( sourceUrl );
			await triggerLazyLoad( source );
			await stampViewportEntrances( source );
			for ( const path of [ 'html', 'screenshots' ] ) mkdirSync( join( directory, path ) );
			writeFileSync( join( directory, 'html/home.html' ), await source.content() );
			writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
			exportWebsiteCapture( { outputDir: directory, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
			const html = readFileSync( join( directory, 'website/index.html' ), 'utf8' );
			const card = html.match( /<div class="card"[^>]*>/ )?.[ 0 ] ?? '';
			const word = html.match( /<p class="word"[^>]*>/ )?.[ 0 ] ?? '';
			expect( card ).toContain( 'inset(0%)' );
			expect( card ).toContain( 'scale(1)' );
			expect( word ).toContain( 'color: rgb(0, 0, 0)' );
		} finally {  rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );

	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'fidelity observes lost entrances even without named finite CSS animations', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1024, height: 700 } } );
			const source = await observePage( page, `data:text/html,${ encodeURIComponent( fixture( false ) ) }`, 1024, 300, null );
			const frozen = await observePage( page, `data:text/html,${ encodeURIComponent( fixture( false ).replace( /<script>[\s\S]*?<\/script>/, '' ).replace( 'data-active="false"', 'data-active="true"' ) ) }`, 1024, 300, null );
			expect( source.animations ).toEqual( [] );
			expect( source.entranceTransitions ).toHaveLength( 2 );
			expect( checkMotion( source, frozen ).failures?.[ 0 ] ).toContain( 'viewport entrance transition coverage 0 of 2' );
		}
	}, 30_000 );

	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'matches an entrance by its rendered text, not serialization or unrendered markup', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 1024, height: 700 } } );
		const formatted = fixture( false ).replace( 'Viewport entrance</section>', '\n  <h2>Viewport</h2>\n  <p>entrance</p>\n</section>' );
		const source = await observePage( page, `data:text/html,${ encodeURIComponent( formatted ) }`, 1024, 300, null );
		expect( source.entranceTransitions ).toHaveLength( 2 );
		for ( const copy of [
			formatted.replace( /\n\s*/g, '' ),
			formatted.replace( '<p>entrance</p>', '<p>entrance</p><div style="display:none">Thank you for your response.</div>' ),
		] ) {
			expect( checkMotion( source, await observePage( page, `data:text/html,${ encodeURIComponent( copy ) }`, 1024, 300, null ) ) ).toEqual( {} );
		}
	}, 30_000 );

	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'frozen capture comparison independently executes the portable entrances', async ({ newContext }) => {

		const directory = mkdtempSync( join( tmpdir(), 'liberation-entrance-reference-' ) );
		try {
			const sourceUrl = 'https://fixture.test/';
			const context = await newContext( { viewport: { width: 1440, height: 900 } } );
			await context.addInitScript( observeViewportEntrances );
			await context.route( 'https://fixture.test/**', route => route.fulfill( { contentType: 'text/html', body: fixture( false ) } ) );
			const source = await context.newPage();
			await source.goto( sourceUrl );
			await source.waitForFunction( () => ( window as typeof window & { fixtureReady?: boolean } ).fixtureReady );
			await triggerLazyLoad( source );
			await stampViewportEntrances( source );
			const reference = createReferenceCollector( directory, sourceUrl, [ sourceUrl ] );
			await reference.observe( source, sourceUrl, 'desktop', [], { isMobile: false, hasTouch: false } );
			for ( const path of [ 'html', 'screenshots' ] ) mkdirSync( join( directory, path ) );
			writeFileSync( join( directory, 'html/home.html' ), await source.content() );
			writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
			const receipt = exportWebsiteCapture( { outputDir: directory, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
			reference.finalize( receipt );
			const report = await checkFidelity( { directory, stage: 'capture', routes: [ '/' ], widths: [ 1440 ] } );
			expect( report.pending ).toEqual( [] );
			expect( report.scores.flatMap( score => score.failures ) ).toEqual( [] );
			expect( report.pass ).toBe( true );
		} finally {  rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );
	// One capture and two comparisons (~25s).
	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'scores a freshly captured Wix CSS entrance below the fold that the coarse sweep skips', async ({ serve }) => {
		mkdirSync( '.tmp-test', { recursive: true } );
		const directory = mkdtempSync( join( process.cwd(), '.tmp-test/liberation-wix-entrance-reference-' ) );
		let server: Awaited<ReturnType<typeof startStaticServer>> | undefined;
		try {
			const { origin } = await serve( ( _request, response ) => {
				response.setHeader( 'content-type', 'text/html' );
				// At height 900 the 500px sweep steps show at most 630 of the
				// target's 850 vertical pixels. Centering it meets the 98% gate.
				response.end( `<!doctype html><html><head><style>
				body{margin:0}.spacer{height:1270px}.tail{height:1800px}
				#comp-entrance{height:850px;background:coral}
				.pending{visibility:hidden;animation:enter 100ms linear both paused}
				@keyframes enter{from{opacity:0;transform:translateX(var(--motion-left))}to{opacity:1;transform:none}}
			</style></head><body><div class="spacer"></div>
			<section id="comp-entrance" class="pending" style="--motion-left:8px">Entered content</section><div class="tail"></div>
			<script>
				const observer = new IntersectionObserver(entries => {
					for (const entry of entries) if (entry.intersectionRatio >= .98) {
						const effect = entry.target.getAnimations()[0];
						effect.play();
						effect.finished.then(() => { entry.target.classList.remove('pending'); observer.unobserve(entry.target); });
					}
				}, {threshold:.98});
				observer.observe(document.querySelector('#comp-entrance'));
			</script></body></html>` );
			} );
			const sourceUrl = `${ origin }/`;
			const reference = createReferenceCollector( directory, sourceUrl, [ sourceUrl ] );
			const captured = await captureScreenshots( {
				urls: [ sourceUrl ], primaryUrl: sourceUrl, outputDir: directory, concurrency: 1, settleMs: 50, learnFluid: false,
				viewports: [ { id: 'desktop', width: 1440, height: 900 } ], referenceWidths: [ 768, 1440 ],
				canonicalizeHtml: wixCapture.canonicalizeHtml, declareSourceProfile: reference.declare, observeSource: reference.observe,
			} );
			expect( captured ).toMatchObject( { captured: 1, failed: 0 } );
			const receipt = exportWebsiteCapture( { outputDir: directory, sourceUrl, platform: 'wix', summary: {}, failures: [], canonicalizeHtml: wixCapture.canonicalizeHtml } );
			reference.finalize( receipt );
			server = await startStaticServer( join( directory, 'website' ) );
			const options = { directory, candidateUrl: server.url, routes: [ '/' ], widths: [ 768, 1440 ] };
			const report = await checkFidelity( options );
			expect( report.pending ).toEqual( [] );
			expect( report.scores.map( score => score.viewport ) ).toEqual( [ 768, 1440 ] );
			for ( const score of report.scores ) {
				expect( score.failures ).toEqual( [] );
				expect( score.source.entranceLosses ).toEqual( [] );
				expect( score.source.textChars ).toBe( 'Enteredcontent'.length );
				expect( score.liberated.textChars ).toBe( 'Enteredcontent'.length );
			}

			// Simulate an older frozen capture that retained the loss but never
			// witnessed a played pose. Replay must not guess missing attributes.
			const portablePath = join( directory, 'website/index.html' );
			const portable = cheerio.load( readFileSync( portablePath, 'utf8' ) );
			portable( '#comp-entrance' ).removeAttr( 'data-blocks-engine-capture-viewport-entrance' )
				.attr( 'class', 'pending' ).attr( 'data-blocks-engine-capture-viewport-entrance-loss', 'CSS viewport lifecycle was not observed' );
			portable( 'script[data-blocks-engine-capture-viewport-entrances]' ).remove();
			writeFileSync( portablePath, portable.html() );
			reference.finalize( receipt );
			const sourceObservations = join( directory, 'source-observations' );
			const unproven = await checkFidelity( { ...options, sourceObservations } );
			// An unready source is rendered again next time: nothing is stored.
			expect( existsSync( sourceObservations ) ).toBe( false );
			expect( unproven.status ).toBe( 'unproven' );
			expect( unproven.pending ).toEqual( [ expect.objectContaining( {
				affectedViewports: [ 768, 1440 ],
				reason: 'Source evidence unready: frozen viewport entrance never played: comp-entrance: CSS viewport lifecycle was not observed',
			} ) ] );
			expect( unproven.coverage?.profiles?.desktop ).toEqual( { required: 2, measured: 0, pending: 2 } );
		} finally { await server?.close(); rmSync( directory, { recursive: true, force: true } ); }
	}, 60_000 );

	// Sub-second: one page. Capture dispatches bare scroll events (restoreTopScrollState).
	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'does not promote a slide that fades in next to a scroll event that moved nothing (#2073)', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1024, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		await page.goto( `data:text/html,${ encodeURIComponent( `<style>body{margin:0}.slide{height:200px;opacity:0;transition:opacity .3s}.slide.active{opacity:1}</style>
			<section><blockquote class="slide active">One</blockquote><blockquote class="slide" id="next">Two</blockquote></section>` ) }` );
		await page.evaluate( () => {
			// The page cannot scroll: the event brings nothing into view.
			dispatchEvent( new Event( 'scroll' ) );
			document.getElementById( 'next' )!.classList.add( 'active' );
		} );
		await page.locator( '#next' ).evaluate( async element => { await Promise.all( element.getAnimations().map( effect => effect.finished ) ); } );
		await stampViewportEntrances( page );
		expect( await page.locator( '#next' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) ).toBeNull();
	}, 20_000 );
	// About a second: one page. A virtualized gallery reuses a slide's element: it
	// fades in at another offset, and neither of its resting styles is hidden.
	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'does not record a gallery slide moved during a scroll as an entrance', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1024, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		await page.goto( `data:text/html,${ encodeURIComponent( `<!doctype html><style>body{margin:0;height:3000px}div{position:absolute;height:100px;transition:opacity .1s}</style>
			<div id="slide" style="left: 900px; width: 100px; opacity: 1;">Slide</div><div id="card" style="left: 0px; opacity: 0;">Card</div><script>
			addEventListener('scroll',()=>{
				slide.setAttribute('data-blocks-engine-capture-fluid-segment','desktop-1');slide.removeAttribute('data-blocks-engine-capture-fluid-segment');
				slide.style.transition='none';slide.style.opacity='0';slide.offsetTop;slide.style.transition='';slide.style.left='200px';slide.style.width='120px';slide.style.opacity='1';
				card.style.left='20px';card.style.opacity='1';
			},{once:true});</script>` ) }` );
		await page.evaluate( () => scrollTo( 0, 40 ) );
		await expect.poll( () => page.locator( '#slide' ).evaluate( element => getComputedStyle( element ).left + element.getAnimations().length ) ).toBe( '200px0' );
		await stampViewportEntrances( page );
		expect( await page.locator( '#slide' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) ).toBeNull();
		// A card whose style also shows it did enter.
		expect( JSON.parse( ( await page.locator( '#card' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) )! ).attributes.style.before ).toContain( 'opacity: 0' );
	}, 20_000 );
	// About a second: one page. The hidden pose declares no transition, and the
	// reveal comes too long after the scroll to be credited to it.
	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'records an entrance whose transition only the shown state declares', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1024, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		await page.goto( `data:text/html,${ encodeURIComponent( `<!doctype html><style>body{margin:0}.spacer{height:3000px}div{height:100px}.rv,.lazy{opacity:0}.rv.in{opacity:1;transition:opacity .1s}</style>
			<div class="spacer"></div><div class="card">Card</div><div class="lazy">Never shown</div><script>
			const io=new IntersectionObserver(list=>list.forEach(x=>{if(!x.isIntersecting)return;io.unobserve(x.target);
				setTimeout(()=>{x.target.classList.add('in');setTimeout(()=>x.target.classList.remove('rv','in'),300);},250);}),{threshold:.08});
			const card=document.querySelector('.card');card.classList.add('rv');io.observe(card);
			for(const threshold of [0,.5])new IntersectionObserver(()=>{},{threshold}).observe(document.querySelector('.lazy'));</script>` ) }` );
		await page.evaluate( () => scrollTo( 0, document.body.scrollHeight ) );
		await expect.poll( () => page.locator( '.card' ).getAttribute( 'class' ) ).toBe( 'card rv in' );
		await expect.poll( () => page.locator( '.card' ).getAttribute( 'class' ) ).toBe( 'card' );
		await stampViewportEntrances( page );
		expect( JSON.parse( ( await page.locator( '.card' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) )! ) ).toMatchObject( {
			attributes: { class: { before: 'card rv', after: 'card rv in' } }, threshold: [ expect.closeTo( 0.08 ) ], repeat: false,
		} );
		// Observed for something else (lazy loading) and never revealed: no entrance, and none lost.
		expect( await page.locator( '.lazy' ).evaluate( element => element.getAttributeNames() ) ).toEqual( [ 'class' ] );
	}, 20_000 );
	// About a second: one page. One button docks near the footer, one at the top.
	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'does not record a fixed control shown by scroll position as an entrance', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		await page.goto( `data:text/html,${ encodeURIComponent( `<!doctype html><style>body{margin:0;position:relative}.spacer{height:3000px}
			.top{position:fixed;right:20px;bottom:0;height:48px;visibility:hidden;opacity:0;transition:opacity .1s,visibility .1s}.top.shown{visibility:visible;opacity:1}.top.docked{position:absolute}
			.card{height:200px;opacity:0;transition:opacity .1s}.card.shown{opacity:1}</style>
			<div class="spacer"></div><div class="card">Card</div><div class="top" id="mid">Top</div><div class="top docked" id="end">Top</div><div class="top docked" id="rest">Top</div><script>addEventListener('scroll',()=>{
				document.getElementById('mid').classList.toggle('shown',scrollY>300);
				const rest=document.getElementById('rest');rest.classList.toggle('docked',scrollY<=300);rest.classList.toggle('shown',scrollY>300);
				const end=document.getElementById('end');end.classList.toggle('docked',scrollY>2000);end.classList.toggle('shown',scrollY>2000);
				if(scrollY>2000)document.querySelector('.card').classList.add('shown');});</script>` ) }` );
		for ( const y of [ 600, 2500, 0 ] ) {
			await page.evaluate( y => scrollTo( 0, y ), y );
			await page.waitForTimeout( 250 );
		}
		await stampViewportEntrances( page );
		const entrance = ( selector: string ) => page.locator( selector ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' );
		expect( await entrance( '#mid' ) ).toBeNull();
		expect( await entrance( '#end' ) ).toBeNull();
		expect( await entrance( '#rest' ) ).toBeNull();
		// Content the same scroll brings into view still enters.
		expect( await entrance( '.card' ) ).toContain( 'card shown' );
		const transitions = await page.evaluate( () => ( window as typeof window & { __dlaEntrances: { transitions: string[] } } ).__dlaEntrances.transitions );
		expect( transitions.map( transition => JSON.parse( transition )[ 0 ] ) ).toEqual( [ 'Card' ] );
	}, 20_000 );
	// A transition keyframe can carry box-relative lengths DOMMatrix cannot parse.
	// The observer must not throw them into the source document as runtime errors.
	it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'treats a box-relative transform transition as unproven instead of a source runtime error', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		const runtimeErrors = await watchSourceRuntimeErrors( page );
		try {
			await page.goto( `data:text/html,${ encodeURIComponent( `<style>body{margin:0}.spacer{height:3000px}
				header{position:fixed;top:0;left:0;right:0;height:60px;background:#222;transition:transform .2s}header.away{transform:translateY(calc(-100% - 4px))}</style>
				<header id="bar">Bar</header><div class="spacer"></div><script>let last=0;addEventListener('scroll',()=>{document.getElementById('bar').classList.toggle('away',scrollY>last);last=scrollY;},{passive:true});</script>` ) }` );
			for ( const y of [ 600, 300 ] ) {
				await page.evaluate( y => scrollTo( 0, y ), y );
				await page.locator( '#bar' ).evaluate( async element => { await new Promise( resolve => setTimeout( resolve, 50 ) ); await Promise.all( element.getAnimations().map( effect => effect.finished ) ); } );
			}
			expect( await page.locator( '#bar' ).getAttribute( 'class' ) ).toBe( '' );
			expect( runtimeErrors.settle().reasons ).toEqual( [] );
			await stampViewportEntrances( page );
			expect( await page.locator( '#bar' ).getAttribute( 'data-blocks-engine-capture-viewport-entrance' ) ).toBeNull();
		} finally { runtimeErrors.dispose(); }
	}, 20_000 );
	// #2518, #2660. Compare the swept route to a fresh load: an upward reveal
	// must not be replayed over the load pose, even if the compact bar moved.
	it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) ).for( [
		{ variant: 'same element', reparent: false },
		{ variant: 'reparent to body', reparent: true },
	] )( 'serializes a hide-on-scroll header at rest on every route ($variant), not as a viewport entrance', { timeout: 20_000 }, async ( { reparent }, { newPage } ) => {
		const page = await newPage( { viewport: { width: 1024, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		const header = '<header class="bar"><a href="/">Home</a></header>';
		await page.route( 'https://chrome.test/**', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><html><head><style>
body{margin:0} header{height:80px;background:#222;color:#fff;transition:transform .2s}
${ reparent ? 'body.compact > header{position:fixed;inset:0 0 auto;height:60px}' : 'header{position:sticky;top:0}' }
header.away{transform:translateY(-60px)} header.back{transform:translateY(0)} .page{height:3000px}
</style></head><body>${ reparent ? `<div id="home">${ header }</div>` : header }<main class="page">Content</main><script>
const bar = document.querySelector( 'header' );
let last = 0;
${ reparent ? `
window.compactRevealed = false;
bar.addEventListener( 'transitionrun', () => {
	if ( bar.parentNode === document.body && bar.classList.contains( 'back' ) ) window.compactRevealed = true;
} );
bar.addEventListener( 'transitionend', () => {
	if ( bar.parentNode === document.body && bar.classList.contains( 'away' ) && scrollY === 0 ) {
		document.getElementById( 'home' ).append( bar );
		document.body.classList.remove( 'compact' );
		// Removing the compact pose need not remove its transition token.
		bar.className = 'bar animating';
	}
} );
addEventListener( 'scroll', () => {
	if ( scrollY > 80 && scrollY < last && bar.parentNode !== document.body ) {
		document.body.classList.add( 'compact' );
		bar.className = 'bar sticky away';
		document.body.append( bar );
		getComputedStyle( bar ).transform;
		setTimeout( () => { bar.className = 'bar sticky back'; }, 0 );
	} else if ( scrollY === 0 && bar.parentNode === document.body ) bar.className = 'bar sticky away';
	last = scrollY;
}, { passive: true } );` : `
addEventListener( 'scroll', () => {
	if ( scrollY > last && scrollY > 80 ) { bar.classList.remove( 'back' ); bar.classList.add( 'away' ); }
	else if ( scrollY < last && bar.classList.contains( 'away' ) ) { bar.classList.remove( 'away' ); bar.classList.add( 'back' ); }
	last = scrollY;
}, { passive: true } );` }
</script></body></html>` } ) );
		const headers: string[] = [];
		for ( const route of [ 'at-rest', 'swept' ] ) {
			await page.goto( `https://chrome.test/${ route }` );
			await markInitialDocument( page );
			if ( route === 'swept' ) {
				await triggerLazyLoad( page );
				if ( reparent ) expect( await page.evaluate( 'window.compactRevealed' ) ).toBe( true );
				else await expect.poll( () => page.locator( 'header' ).getAttribute( 'class' ) ).toBe( 'bar back' );
			}
			const $ = cheerio.load( withViewportEntrances( await capturePageHtml( page ) ) );
			expect( $( 'header' ) ).toHaveLength( 1 );
			expect( $( reparent ? '#home > header' : 'body > header' ) ).toHaveLength( 1 );
			expect( $( 'body' ).hasClass( 'compact' ) ).toBe( false );
			headers.push( $.html( $( 'header' ).removeAttr( 'data-blocks-engine-node-id' ) ) );
		}
		expect( headers[ 1 ] ).not.toContain( 'data-blocks-engine-capture-viewport-entrance' );
		expect( headers[ 1 ] ).toBe( headers[ 0 ] );
	} );
	// The bar goes home on `transitionend`. A jump to the top that beats its reveal
	// leaves nothing to transition, so it stays hidden in <body> until the next scroll.
	it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'returns a header its script left hidden in body to where it rests', { timeout: 20_000 }, async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 700 } } );
		await page.addInitScript( observeViewportEntrances );
		const body = `<!doctype html><html><head><style>
body{margin:0} header{height:80px} .page{height:4000px}
body.compact > header{position:fixed;inset:0 0 auto;transition:opacity .2s}
</style></head><body><div id="home"><header><a href="/">Garden notes</a></header></div><main class="page">Content</main><script>
const bar = document.querySelector( 'header' );
let last = 0, up = false;
bar.addEventListener( 'transitionend', () => {
	if ( up ) return;
	document.getElementById( 'home' ).append( bar );
	document.body.classList.remove( 'compact' );
	bar.removeAttribute( 'style' );
} );
addEventListener( 'scroll', () => {
	const rising = scrollY > 80 && scrollY < last;
	last = scrollY;
	if ( rising && ! up ) {
		up = true;
		document.body.classList.add( 'compact' );
		bar.style.opacity = '0';
		setTimeout( () => { if ( up ) bar.style.opacity = '1'; }, 0 );
		document.body.append( bar );
	} else if ( ! rising ) {
		up = false;
		if ( bar.parentNode === document.body ) bar.style.opacity = '0';
	}
} );
</script></body></html>`;
		await page.route( 'https://chrome.test/**', route => route.fulfill( { contentType: 'text/html', body } ) );
		await page.goto( 'https://chrome.test/' );
		await page.evaluate( () => {
			for ( const top of [ 2000, 1500, 0 ] ) { scrollTo( 0, top ); dispatchEvent( new Event( 'scroll' ) ); }
		} );
		expect( await page.locator( 'body.compact > header' ).count() ).toBe( 1 );
		const diagnostics: ProfileDiagnostic[] = [];
		const $ = cheerio.load( await capturePageHtml( page, diagnostics, body ) );
		expect( $( '#home > header' ).text() ).toBe( 'Garden notes' );
		expect( $( 'body' ).hasClass( 'compact' ) ).toBe( false );
		expect( diagnostics.filter( entry => entry.code === 'runtime_hidden_overlay_omitted' ) ).toEqual( [] );
		expect( await page.evaluate( () => scrollY ) ).toBe( 0 );
	} );
} );
