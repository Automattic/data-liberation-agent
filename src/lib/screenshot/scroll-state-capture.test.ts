
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { markInitialScrollClasses } from './initial-document.js';
import { captureScrollStates, type ScrollStatesReport } from './scroll-state-capture.js';
import { SCROLL_STATES_SCHEMA } from '../diagnostics/schemas.js';

const STICKY_HEADER_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	#header { position: fixed; top: 0; left: 0; right: 0; height: 80px; background-color: rgba(0,0,0,0); transition: background-color 0.15s; }
	#header.stuck { background-color: rgba(255,255,255,0.9); }
	#logo { transition: max-height 0.15s; display: block; }
</style></head>
<body>
	<div id="header"><img id="logo" alt="logo" style="max-height: 100px; margin-top: 0px;" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7"></div>
	<script>
		window.addEventListener('scroll', () => {
			const stuck = window.scrollY > 50;
			document.getElementById('header').classList.toggle('stuck', stuck);
			document.getElementById('logo').style.maxHeight = stuck ? '50px' : '100px';
		});
	</script>
</body></html>`;

const STATIC_HEADER_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	#header { position: fixed; top: 0; left: 0; right: 0; height: 80px; }
</style></head>
<body>
	<div id="header"><img id="logo" alt="logo" style="max-height: 100px;" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7"></div>
</body></html>`;

const IRREVERSIBLE_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	#header { position: fixed; top: 0; left: 0; right: 0; height: 80px; }
	#header.seen { background-color: rgba(20,20,20,0.9); }
</style></head>
<body>
	<div id="header"></div>
	<script>
		window.addEventListener('scroll', () => {
			if (window.scrollY > 50) document.getElementById('header').classList.add('seen');
		});
	</script>
</body></html>`;

/** An image loader restates its crop on scroll, but a stylesheet rule sizes the photo. */
const OVERRIDDEN_WRITE_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	#header { position: relative; height: 300px; overflow: hidden; }
	#photo { position: relative; top: -40px !important; }
</style></head>
<body>
	<div id="header"><div><img id="photo" alt="" style="width: 600px; height: 400px;" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7"><b style="opacity: 1;">Title</b></div></div>
	<script>
		window.addEventListener('scroll', () => {
			const scrolled = window.scrollY > 0;
			document.getElementById('photo').style.top = scrolled ? '-40px' : '';
			document.querySelector('b').style.opacity = FADE && scrolled ? '0.5' : '1';
		});
	</script>
</body></html>`;

const BODY_AFFIX_INNER_BAR_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	.header-wrap { height: 240px; background: transparent; }
	#topBar { position: absolute; top: 0; left: 0; right: 0; height: 61px; background-color: transparent; }
	body.affix #topBar { position: fixed; height: 50px; background-color: rgb(43, 43, 43); }
</style></head>
<body>
	<div class="header-wrap"><div id="topBar">MENU</div></div>
	<script>
		window.addEventListener('scroll', () => {
			document.body.classList.toggle('affix', window.scrollY > 10);
		});
	</script>
</body></html>`;

const CLASS_DERIVED_HEIGHT_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	header { position: sticky; top: 0; transition: background-color .2s; }
	header img { display: block; width: 40px; height: 96px; transition: height .35s; }
	header.compact { background-color: rgb(250, 250, 250); }
	header.compact img { height: 58px; }
</style></head>
<body>
	<header><img alt="logo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBTAA7"></header>
	<script>
		window.addEventListener('scroll', () => document.querySelector('header').classList.toggle('compact', window.scrollY > 50));
	</script>
</body></html>`;

// An in-flow sticky header that shrinks by more than the distance past its
// threshold: scroll anchoring would pull a 100px probe back under 60px.
const SHRINKING_STICKY_HEADER_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; }
	header { position: sticky; top: 0; height: 160px; background: rgb(255, 255, 255); }
	header.compact { height: 100px; }
	main p { height: 300px; margin: 0; }
</style></head>
<body>
	<header>Header</header><main>${ '<p>Section</p>'.repeat( 12 ) }</main>
	<script>
		window.addEventListener('scroll', () => document.querySelector('header').classList.toggle('compact', window.scrollY > 60));
	</script>
</body></html>`;

// Scroll-progress chrome (a builder's "while page is scrolling" interaction):
// the header darkens in step with the first 50px of scroll.
const SCROLL_PROGRESS_HEADER_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 3000px; }
	header { position: fixed; top: 0; left: 0; right: 0; height: 80px; }
</style></head>
<body>
	<header style="background-color: rgba(20, 20, 20, 0)">Header</header>
	<script>
		window.addEventListener('scroll', () => {
			document.querySelector('header').style.backgroundColor = 'rgba(20, 20, 20, ' + Math.min(1, window.scrollY / 50) + ')';
		});
	</script>
</body></html>`;

const BACK_TO_TOP_FIXTURE = ( press: string ) => `<!doctype html><html><head><style>
	html { scroll-behavior: smooth; }
	body { margin: 0; height: 6000px; }
	#top { position: fixed; right: 20px; bottom: 80px; width: 44px; height: 44px; visibility: hidden; opacity: 0; transition: opacity .2s; }
	#top.on { visibility: visible; opacity: 1; }
	#bar { position: fixed; left: 0; right: 0; bottom: 0; height: 60px; display: none; }
	#never { position: fixed; left: 0; bottom: 0; width: 40px; height: 40px; visibility: hidden; }
</style></head>
<body><div id="top"><svg width="44" height="44"><path d="M0 0h44v44H0z"></path></svg></div><div id="bar">Offer</div><div id="never">x</div>
	<div style="position:sticky;z-index:9;top:calc(100vh - 200px);height:200px;background:#fff">Cookies</div>
	<script>
		// A throttled listener: it reads the position on the first event of each burst only.
		var last = 0;
		window.addEventListener('scroll', () => {
			if (performance.now() - last < 100) return;
			last = performance.now();
			setTimeout(() => {
				document.getElementById('top').classList.toggle('on', window.scrollY > 600);
				document.getElementById('bar').style.display = window.scrollY > 600 ? 'block' : 'none';
			}, 100);
		});
		document.getElementById('top').addEventListener('click', () => { ${ press } });
	</script>
</body></html>`;

/**
 * Shows at the first scroll past 500 px and fades out while the page is still
 * being scrolled, as a control that hides on a timer does on a slow machine.
 * Further scrolling at the same depth shows it again.
 */
const FADING_OUT_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 6000px; }
	#top { position: fixed; right: 20px; bottom: 80px; width: 44px; height: 44px; visibility: hidden; opacity: 0; transition: opacity 6s linear, visibility 6s; }
	#top.on { visibility: visible; opacity: 1; transition: none; }
</style></head>
<body><div id="top">Up</div>
	<script>
		const control = document.getElementById('top');
		let deepest = 0;
		window.addEventListener('scroll', () => {
			if (window.scrollY <= 500) { deepest = 0; control.classList.remove('on'); return; }
			// The last stretch of the way down finds the timer already run out.
			control.classList.toggle('on', window.scrollY < 1000 || deepest >= 1000);
			deepest = Math.max(deepest, window.scrollY);
		});
		control.addEventListener('click', () => window.scrollTo(0, 0));
	</script>
</body></html>`;

/** Shows past 500 px and hides itself some time later, wherever the page is by then. */
const SELF_HIDING_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 6000px; }
	#top { position: fixed; right: 20px; bottom: 80px; width: 44px; height: 44px; visibility: hidden; }
	#top.on { visibility: visible; }
</style></head>
<body><div id="top">Up</div>
	<script>
		const control = document.getElementById('top');
		let pending;
		window.addEventListener('scroll', () => { pending ??= setTimeout(() => {
			pending = undefined;
			if (window.scrollY <= 500 || control.classList.contains('on')) return;
			control.classList.add('on');
			setTimeout(() => control.classList.remove('on'), 4_000);
		}, 100); });
		control.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
	</script>
</body></html>`;

/**
 * Two controls show at the first scroll past 500 px and the next scroll hides
 * them, so they are hidden again when the probe goes back to look. The class fades both in; the script also
 * writes the values on the second itself.
 */
const BRIEFLY_SHOWN_FIXTURE = `<!doctype html><html><head><style>
	body { margin: 0; height: 6000px; }
	div { position: fixed; bottom: 80px; width: 44px; height: 44px; visibility: hidden; opacity: 0; }
	#classed { right: 20px; transition: opacity 1s, visibility 1s; }
	#scripted { left: 20px; }
	.on { visibility: visible; opacity: 1; }
</style></head>
<body><div id="classed">Up</div><div id="scripted">Up</div>
	<script>
		const scripted = document.getElementById('scripted');
		const show = (on) => {
			for (const control of document.querySelectorAll('div')) control.classList.toggle('on', on);
			scripted.style.visibility = on ? 'visible' : '';
			scripted.style.opacity = on ? '1' : '';
		};
		let armed = true;
		window.addEventListener('scroll', () => {
			if (window.scrollY <= 500) { armed = true; show(false); return; }
			show(armed);
			armed = false;
		});
	</script>
</body></html>`;

describe( 'captureScrollStates', () => {
	it(
		'does not scroll the page looking for a control when all it hides is a full-screen layer and a closed menu',
		async ( { newPage } ) => {
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( `<!doctype html><body style="margin:0;height:6000px"><div style="position:fixed;inset:0;visibility:hidden">Overlay</div>
				<div role="dialog" aria-modal="true" style="position:fixed;inset:0;display:none"><nav><a href="/about">About</a></nav></div>
				<script>window.deepest = 0; addEventListener('scroll', () => { window.deepest = Math.max(window.deepest, scrollY); });</script></body>` );
			expect( ( await captureScrollStates( page, 'https://example.test/' ) ).toggles ).toEqual( [] );
			expect( await page.evaluate( () => ( window as unknown as { deepest: number } ).deepest ) ).toBeLessThan( 844 );
		}
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'waits for a floating control that fades slowly and misses the last scroll of the return',
		async ( { newPage } ) => {
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			// Painted by script, as a runtime animation is: no CSS transition reports it as running.
			await page.setContent( `<!doctype html><body style="margin:0;height:6000px"><div id="top" style="position:fixed;right:20px;bottom:80px;width:44px;height:44px;visibility:hidden;opacity:0"></div><script>
				const top_ = document.getElementById('top'); let shown = false, dropped = false;
				window.addEventListener('scroll', () => {
					const next = window.scrollY > 600;
					if (next === shown) return;
					if (!next && !dropped) { if (window.scrollY === 0) dropped = true; return; }
					shown = next;
					if (!next) { top_.style.visibility = 'hidden'; top_.style.opacity = '0'; top_.classList.remove('on'); return; }
					top_.classList.add('on'); top_.style.visibility = 'visible'; top_.style.opacity = '0.0006';
					setTimeout(() => { top_.style.opacity = '1'; }, 2500);
				});
			</script></body>` );
			const { toggles } = await captureScrollStates( page, 'https://example.test/' );
			expect( toggles.map( ( toggle ) => toggle.target.id ) ).toEqual( [ 'top' ] );
		},
		60_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'records a floating control that waits for about a screenful of scroll, and what pressing it does',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( BACK_TO_TOP_FIXTURE( 'window.scrollTo({ top: 0, behavior: "smooth" })' ) );
			const { toggles } = await captureScrollStates( page, 'https://example.test/' );
			// The full-width bar is not a control, and the hidden one never shows.
			expect( toggles.map( ( toggle ) => toggle.target.id ) ).toEqual( [ 'top' ] );
			expect( toggles[ 0 ] ).toMatchObject( { classes: { add: [ 'on' ], remove: [] }, styleTargets: [], activate: 'scroll-top' } );
			expect( toggles[ 0 ]!.thresholdPx ).toBeGreaterThanOrEqual( 450 );
			expect( toggles[ 0 ]!.thresholdPx ).toBeLessThanOrEqual( 600 );
			expect( await page.evaluate( () => window.scrollY ) ).toBe( 0 );

			await page.setContent( BACK_TO_TOP_FIXTURE( 'void 0' ) );
			const other = await captureScrollStates( page, 'https://example.test/' );
			expect( other.toggles.map( ( toggle ) => [ toggle.target.id, toggle.activate ] ) ).toEqual( [ [ 'top', undefined ] ] );
		},
		60_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'records where a control that reacts several sweep steps late appears, on an offset no page length shifts',
		async ( { newPage } ) => {
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			// Too short for a full sweep, so its steps are no round numbers.
			await page.setContent( `<!doctype html><body style="margin:0;height:1757px"><style>#top{position:fixed;right:20px;bottom:80px;width:44px;height:44px;visibility:hidden}#top.on{visibility:visible}</style><div id="top">Up</div><script>
				window.addEventListener('scroll', () => { const on = window.scrollY > 512; setTimeout(() => document.getElementById('top').classList.toggle('on', on), 700); });
			</script></body>` );
			const { toggles } = await captureScrollStates( page, 'https://example.test/' );
			expect( toggles.map( ( toggle ) => [ toggle.thresholdPx, toggle.hideAfterMs ] ) ).toEqual( [ [ 510, undefined ] ] );
		},
		60_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'records a control that hides itself seconds after it showed',
		async ( { newPage } ) => {
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( SELF_HIDING_FIXTURE );
			await markInitialScrollClasses( page );
			// Still shown from an earlier sweep when the probe starts, and again when the probe is back at the top.
			await page.evaluate( () => window.scrollTo( 0, 1_000 ) );
			await page.waitForSelector( '#top.on' );
			const { toggles } = await captureScrollStates( page, 'https://example.test/' );
			expect( toggles ).toMatchObject( [ { target: { id: 'top' }, classes: { add: [ 'on' ], remove: [] }, styleTargets: [], activate: 'scroll-top' } ] );
			// Four seconds after it appeared.
			expect( toggles[ 0 ]!.hideAfterMs ).toBeGreaterThan( 3_500 );
			expect( toggles[ 0 ]!.hideAfterMs ).toBeLessThan( 5_000 );
		},
		60_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'records the settled scrolled value of scroll-progress chrome, not the value at its threshold',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			await page.setContent( SCROLL_PROGRESS_HEADER_FIXTURE );
			const [ toggle ] = ( await captureScrollStates( page, 'https://example.test/' ) ).toggles;
			expect( toggle?.thresholdPx ).toBe( 2 );
			expect( toggle?.styleTargets.flatMap( ( target ) => Object.values( target.properties ).map( ( value ) => value.scrolled ) ) ).toContain( 'rgb(20, 20, 20)' );
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'holds each probe offset while a toggle resizes in-flow chrome',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( SHRINKING_STICKY_HEADER_FIXTURE );
				// Scroll somewhere first so the browser has an anchor to adjust against.
				await page.evaluate( () => window.scrollTo( { top: 400, behavior: 'instant' } ) );
				await page.evaluate( () => window.scrollTo( { top: 0, behavior: 'instant' } ) );
				// Anchoring makes the toggle flip at the probe offset; repeat so a lucky sample cannot pass.
				const reports = [];
				for ( let run = 0; run < 3; run++ ) reports.push( ( await captureScrollStates( page, 'https://example.test/' ) ).toggles.map( ( toggle ) => [ toggle.thresholdPx, toggle.classes.add ] ) );
				expect( reports ).toEqual( Array( 3 ).fill( [ [ 100, [ 'compact' ] ] ] ) );
				expect( await page.evaluate( () => getComputedStyle( document.documentElement ).overflowAnchor ) ).toBe( 'auto' );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'leaves geometry the toggled class already produces to that class',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( CLASS_DERIVED_HEIGHT_FIXTURE );
				const report = await captureScrollStates( page, 'https://example.test/' );
				expect( report.toggles ).toHaveLength( 1 );
				expect( report.toggles[ 0 ]!.classes.add ).toEqual( [ 'compact' ] );
				// The header's 96px -> 58px height follows its logo; pinning it would fix one viewport's pixels everywhere.
				expect( report.toggles[ 0 ]!.styleTargets ).toEqual( [] );
				expect( await page.evaluate( () => document.querySelector( 'header' )!.className ) ).toBe( '' );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'returns the empty report without scrolling when the document fits the viewport',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( '<header id="header">Static header</header>' );
				await page.evaluate( () => {
					(window as Window & { attemptedScrolls?: number }).attemptedScrolls = 0;
					const original = window.scrollTo.bind( window );
					window.scrollTo = ( ( ...args: Parameters<typeof window.scrollTo> ) => {
						(window as Window & { attemptedScrolls?: number }).attemptedScrolls =
							((window as Window & { attemptedScrolls?: number }).attemptedScrolls ?? 0) + 1;
						original( ...args );
					} ) as typeof window.scrollTo;
				} );
				const report = await captureScrollStates( page, 'https://example.test/' );
				expect( report.toggles ).toHaveLength( 0 );
				expect( await page.evaluate( () => (window as Window & { attemptedScrolls?: number }).attemptedScrolls ) ).toBe( 0 );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'captures a scroll-driven class toggle and inline-style shrink, with a reproducible threshold',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( STICKY_HEADER_FIXTURE );
				const report = await captureScrollStates( page, 'https://example.test/' );

				expect( report.schema ).toBe( SCROLL_STATES_SCHEMA );
				expect( report.toggles ).toHaveLength( 1 );
				const toggle = report.toggles[ 0 ];
				expect( toggle.status ).toBe( 'captured' );
				expect( toggle.target.selector ).toBe( '#header' );
				expect( toggle.classes.add ).toContain( 'stuck' );
				expect( toggle.classes.remove ).toHaveLength( 0 );
				expect( toggle.thresholdPx ).toBeGreaterThan( 50 );
				expect( toggle.thresholdPx ).toBeLessThanOrEqual( 200 );

				const styleTarget = toggle.styleTargets.find( ( target ) => target.id === 'logo' );
				expect( styleTarget?.properties[ 'max-height' ] ).toEqual( { rest: '100px', scrolled: '50px' } );

				// The page must be left scrolled back to the top (clean state for
				// subsequent baseline captures — screenshots, geometry, etc.).
				expect( await page.evaluate( () => window.scrollY ) ).toBe( 0 );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'probes exact scroll positions on a page with smooth scrolling',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				// The header sticks just short of the 200px probe, which a smooth scroll reaches last.
				await page.setContent( STICKY_HEADER_FIXTURE.replace( '<style>', '<style>html { scroll-behavior: smooth; }' ).replace( 'window.scrollY > 50', 'window.scrollY > 196' ) );
				const report = await captureScrollStates( page, 'https://example.test/' );
				expect( report.toggles.map( ( toggle ) => toggle.thresholdPx ) ).toEqual( [ 200 ] );
				expect( await page.evaluate( () => window.scrollY ) ).toBe( 0 );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'reports no toggles for a static header that never changes on scroll',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( STATIC_HEADER_FIXTURE );
				const report = await captureScrollStates( page, 'https://example.test/' );
				expect( report.toggles ).toHaveLength( 0 );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'ignores a one-way (irreversible) class mutation — that is not scroll-linked chrome',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( IRREVERSIBLE_FIXTURE );
				const report = await captureScrollStates( page, 'https://example.test/' );
				expect( report.toggles ).toHaveLength( 0 );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'leaves out an inline write the stylesheet overrides',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			await page.setContent( OVERRIDDEN_WRITE_FIXTURE.replace( 'FADE', 'false' ) );
			expect( ( await captureScrollStates( page, 'https://example.test/' ) ).toggles ).toEqual( [] );
			await page.setContent( OVERRIDDEN_WRITE_FIXTURE.replace( 'FADE', 'true' ) );
			const [ toggle ] = ( await captureScrollStates( page, 'https://example.test/' ) ).toggles;
			expect( toggle?.styleTargets.map( ( target ) => target.properties ) ).toEqual( [ { opacity: { rest: '1', scrolled: '0.5' } } ] );
			expect( await page.getAttribute( '#photo', 'style' ) ).not.toContain( 'top' );
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'captures computed restyle of a nested header bar driven by a body scroll class',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( BODY_AFFIX_INNER_BAR_FIXTURE );
				const report = await captureScrollStates( page, 'https://example.test/' );
				const toggle = report.toggles.find( ( entry ) => entry.target.id === 'topBar' );
				expect( toggle ).toBeDefined();
				expect( toggle?.classes.add ).toHaveLength( 0 );
				const self = toggle?.styleTargets.find( ( target ) => target.selector === ':scope' );
				expect( self?.properties[ 'background-color' ]?.scrolled ).toContain( '43' );
				expect( self?.properties.position ).toEqual( { rest: 'absolute', scrolled: 'fixed' } );
			}
		},
		30_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'records a floating control as it was shown, not as it fades out on its own timer',
		async ( { newPage } ) => {
			const page = await newPage( { viewport: { width: 402, height: 681 } } );
			await page.setContent( FADING_OUT_FIXTURE );
			const { toggles } = await captureScrollStates( page, 'https://example.test/' );
			expect( toggles ).toMatchObject( [ { target: { selector: '#top' }, classes: { add: [ 'on' ], remove: [] }, styleTargets: [], activate: 'scroll-top' } ] );
		},
		60_000
	);

	it.skipIf( process.env.SKIP_BROWSER_TESTS )(
		'leaves a fade to the class that causes it when the control is hidden again, and keeps what the script writes',
		async ( { newPage } ) => {
			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			await page.setContent( BRIEFLY_SHOWN_FIXTURE );
			const { toggles } = await captureScrollStates( page, 'https://example.test/' );
			expect( toggles.map( ( toggle ) => [ toggle.target.id, toggle.classes.add, toggle.styleTargets.map( ( target ) => target.properties ) ] ) ).toEqual( [
				[ 'classed', [ 'on' ], [] ],
				[ 'scripted', [ 'on' ], [ { visibility: { rest: 'hidden', scrolled: 'visible' }, opacity: { rest: '0', scrolled: '1' } } ] ],
			] );
		},
		60_000
	);
} );
