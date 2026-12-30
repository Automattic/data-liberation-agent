import { describe, expect } from 'vitest';
import { it, type BrowserFixtures } from '../../../test/browser.js';

import { COARSE_SWEEP_WIDTHS, DEFAULT_SWEEP_WIDTHS, learnAndApplyFluidGeometry, settleFluidProbe } from './fluid-capture.js';
import { waitForImages } from './page-helpers.js';
import { observeRuntimeStyleWrites } from './runtime-style-writes.js';
import { observeViewportWork, VIEWPORT_WORK_KEY, type ViewportWork } from './viewport-work.js';

describe( 'responsive readiness contract', () => {

	// One local page (~2s): unproven tracked readiness settles the previous way instead of throwing.
	it( 'falls back to the previous probe settle when tracked work cannot be proven', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( '<div>No tracker</div>' );
			expect( await settleFluidProbe( page, 10 ) ).toBe( 'fallback' );
			await page.evaluate( observeViewportWork );
			expect( await settleFluidProbe( page, 10 ) ).toBe( 'tracked' );
			// Resize work still pending past the drain bound (four chained 1s timeouts) is not proof of rest.
			await page.evaluate( key => {
				( window as unknown as Record< symbol, ViewportWork > )[ Symbol.for( key ) ]!.arm();
				const again = () => { setTimeout( again, 1000 ); };
				again();
			}, VIEWPORT_WORK_KEY );
			expect( await settleFluidProbe( page, 10 ) ).toBe( 'fallback' );
		} finally { await page.close(); }
	}, 30_000 );

	// Six local pages (~55s): the probe's and the sweep's own bounds are what is under test.
	// `work` runs on every resize; `place` writes the geometry the copy must learn.
	const slow = ( done: string ) => `if (++resizes > 3) { ${ done } return; }
		let step = 0;
		const next = () => {
			if (++step < 4) { timer = setTimeout(next, 1000); return; }
			let ticks = 0;
			timer = setInterval(() => { if (++ticks === 2) { clearInterval(timer); ${ done } } }, 900);
		};
		next();`;
	it.for<[ name: string, page: { work: string; settleMs?: number; lateMs?: number; motion?: string }, expected: { swept: boolean; learned: boolean; undecided?: true } ]>( [
		// The first three resizes take 4.8s to answer: past the probe's 3.5s drain, inside the sweep's settleMs + 3.5s.
		[ 'work outlasting the probe is swept and learned', { work: slow( 'place();' ), settleMs: 2500 }, { swept: true, learned: true } ],
		[ 'a rendering update later than the probe waits for is learned', { work: 'timer = setTimeout(place, 250);', lateMs: 4000, settleMs: 2500 }, { swept: true, learned: true } ],
		[ 'work outlasting the probe and the sweep is reported', { work: slow( '' ) }, { swept: true, learned: false, undecided: true } ],
		[ 'a debounced response is learned', { work: 'timer = setTimeout(place, 150);' }, { swept: true, learned: true } ],
		[ 'a constant page skips the sweep', { work: 'timer = setTimeout(() => {}, 150);' }, { swept: false, learned: false } ],
		[ 'a constant page with unrelated motion skips the sweep', { work: '', motion: "document.querySelector('p').animate([{ color: 'red' }, { color: 'blue' }], 5000);" }, { swept: false, learned: false } ],
	] )( 'tells an unanswered resize from constant geometry: %s', { timeout: 90_000 }, async ( [ _, { work, settleMs = 0, lateMs = 0, motion = '' }, expected ], { newPage } ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		// A starved renderer: the first three viewport changes reach the page, and its next frame, late.
		if ( lateMs ) await page.addInitScript( ms => {
			const later = window.setTimeout.bind( window ), frame = window.requestAnimationFrame.bind( window );
			let delivered = innerWidth, late = 0;
			addEventListener( 'resize', event => {
				const width = innerWidth;
				if ( ! event.isTrusted || ++late > 3 ) { delivered = width; return; }
				event.stopImmediatePropagation();
				later( () => { delivered = width; dispatchEvent( new Event( 'resize' ) ); }, ms );
			}, true );
			window.requestAnimationFrame = callback => frame( function wait( time ) {
				if ( innerWidth === delivered ) callback( time ); else frame( wait );
			} );
		}, lateMs );
		await page.addInitScript( observeRuntimeStyleWrites );
		await page.addInitScript( observeViewportWork );
		await page.route( 'https://neutral.test/', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><body style="margin:0"><p>Text</p>
			<div id="box" style="width:720px;height:40px">Text</div><script>
			let timer, resizes = 0;
			const place = () => { document.querySelector('#box').style.width = innerWidth / 2 + 'px'; };
			addEventListener('resize', () => { clearInterval(timer); ${ work } });
			${ motion }
			</script>` } ) );
		await page.goto( 'https://neutral.test/' );
		const result = await learnAndApplyFluidGeometry( page, { settleMs, widths: [ 390, 768, 1440 ] } );
		const copy = await newPage( { viewport: { width: 1000, height: 900 }, javaScriptEnabled: false } );
		await copy.setContent( await page.content() );
		expect( {
			swept: result.sampledWidths.length > 0,
			learned: await copy.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) === 500,
			undecided: result.undecided,
		} ).toEqual( expected );
	} );

	// Two short local pages (~3s): constant proof and a trailing sheet rewrite.
	it( 'ends constant probes on quiescence but still observes delayed sheet writes', async ({ newPage }) => {
		for ( const varies of [ false, true ] ) {
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			try {
				await page.evaluate( observeRuntimeStyleWrites );
				await page.setContent( `<style id="runtime">.box { left: 10px; }</style><div class="box" style="position:absolute">Box</div>
					<script>
					addEventListener('resize', () => {
						${ varies ? "setTimeout(() => document.querySelector('#runtime').textContent = '.box { left: ' + innerWidth / 10 + 'px; }', 500);" : '' }
					});
					</script>` );
				const result = await learnAndApplyFluidGeometry( page );
				if ( varies ) {
					expect( result.sampledWidths.length ).toBeGreaterThan( 0 );
					expect( await page.locator( 'style[data-blocks-engine-capture-fluid-sheet-rules]' ).count() ).toBeGreaterThan( 0 );
				} else expect( result.sampledWidths ).toEqual( [] );
			} finally { await page.close(); }
		}
	}, 30_000 );

	// One browser pass per fixture; expected wall time: about two seconds total.
	it( 'checks still geometry frequently and waits for a 150 ms resize debounce', async ({ newPage }) => {
		for ( const debounce of [ false, true ] ) {
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			try {
				await page.setContent( `<style>body{margin:0}</style><div id="box" style="width:720px;height:40px">Text</div>
					<script>
					window.debouncedWidth = 1440;
					let timer;
					addEventListener('resize', () => {
						${ debounce ? `clearTimeout(timer); timer = setTimeout(() => {
							document.querySelector('#box').style.width = innerWidth / 2 + 'px';
							window.debouncedWidth = innerWidth;
						}, 150);` : '' }
					});
					</script>` );
				await page.evaluate( observeViewportWork );
				// Observe the existing private readiness boundary, without adding a
				// production timing hook. sleep() is untracked; release() uses its
				// own lexical sleep, so these are rest-loop checks only on this short page.
				await page.evaluate( key => {
					const work = ( window as unknown as Record< symbol, ViewportWork > )[ Symbol.for( key ) ]!;
					const sleep = work.sleep;
					const arm = work.arm;
					const scope = window as unknown as { rest: { started: number; checks: number; intervals: number[] } };
					work.arm = () => { scope.rest = { started: performance.now(), checks: 0, intervals: [] }; arm(); };
					work.sleep = ms => { scope.rest.checks++; scope.rest.intervals.push( ms ); return sleep( ms ); };
				}, VIEWPORT_WORK_KEY );
				const result = await learnAndApplyFluidGeometry( page, {
					widths: [ 390, 768, 1440 ], settleMs: 0,
					prepareViewport: async source => {
						const observed = await source.evaluate( () => {
							const scope = window as unknown as { rest: { started: number; checks: number; intervals: number[] }; debouncedWidth: number };
							return { ...scope.rest, elapsedMs: performance.now() - scope.rest.started,
								width: innerWidth, debouncedWidth: scope.debouncedWidth, box: document.querySelector( '#box' )!.getBoundingClientRect().width };
						} );
						process.stdout.write( JSON.stringify( { fixture: debounce ? 'rest-debounce-150' : 'rest-static', ...observed } ) + '\n' );
						expect( observed.checks ).toBeGreaterThan( 0 );
						if ( ! debounce ) {
							expect( observed.intervals.every( ms => ms === 16 ) ).toBe( true );
							expect( observed.checks ).toBeGreaterThanOrEqual( 2 );
							expect( observed.checks ).toBeLessThanOrEqual( 13 );
							expect( observed.intervals.reduce( ( sum, ms ) => sum + ms, 0 ) ).toBeLessThan( 225 );
						}
						if ( debounce ) {
							expect( observed.debouncedWidth ).toBe( observed.width );
							expect( observed.box ).toBeCloseTo( observed.width / 2, 0 );
						}
					},
				} );
				if ( debounce ) {
					expect( result.applied ).toBeGreaterThan( 0 );
					await page.setViewportSize( { width: 1000, height: 900 } );
					// Learned CSS, not the source's pending timer, already reflows.
					expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 500, 0 );
				} else expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			} finally { await page.close(); }
		}
	}, 15_000 );

	it( 'observes opt-in relative slide offsets before source preparation and sampling', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			// The slide steps through eight offsets on a resize-scheduled interval.
			// The whole animation (480 ms) outlasts one 200 ms quiet window, so rest
			// must observe the stepping `left` to wait for it. Each step (60 ms) sits
			// well inside that window and the whole run well inside the 2 s bound on
			// tracked intervals (viewport-work.ts), so a loaded machine delaying timers
			// has wide margins before rest could end mid-animation. 150 ms steps over 1.2 s left both margins
			// thin (#1720): a delayed step outlasted the quiet window mid-animation.
			await page.setContent( `<style>body { margin: 0; }</style><div id="slide" style="position:relative;left:144px">Slide text</div>
				<script>
				const slide = document.querySelector('#slide');
				let timer;
				addEventListener('resize', () => {
					clearInterval(timer);
					let tick = 0;
					timer = setInterval(() => {
						slide.style.left = ++tick < 8 ? tick + 'px' : innerWidth / 10 + 'px';
						if (tick === 8) clearInterval(timer);
					}, 60);
				});
				</script>` );
			const prepared: number[] = [];
			await learnAndApplyFluidGeometry( page, {
				widths: [ 390, 768, 1440 ], settleMs: 0, learnRelativeOffsets: true,
				prepareViewport: async source => {
					const width = source.viewportSize()!.width;
					expect( await source.locator( '#slide' ).evaluate( element => Number.parseFloat( ( element as HTMLElement ).style.left ) ) ).toBe( width / 10 );
					prepared.push( width );
				},
			} );
			expect( prepared ).toEqual( [ 390, 768, 1440 ] );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( await page.locator( '#slide' ).evaluate( element => element.getBoundingClientRect().x ) ).toBeCloseTo( 144, 0 );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
		} finally { await page.close(); }
	}, 20_000 );

	it.for( [ 'source', 'node' ] )( 'revisits a pending native-lazy image after a delayed %s replacement', { timeout: 20_000 }, async (replacement, { newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 500 } } );
		try {
			let revisited!: () => void;
			const secondSweep = new Promise<void>( resolve => { revisited = resolve; } );
			await page.exposeFunction( 'revisited', () => revisited() );
			await page.route( 'https://neutral.test/replacement.svg', async route => {
				await secondSweep;
				await route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>' } );
			} );
			await page.setContent( `<style>body{margin:0}</style>
				<div id="box" style="width:720px;height:40px">Neutral text</div>
				<div style="height:3500px"></div>
				<img id="image" loading="lazy" width="40" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/%3E">
				<script>
				window.positions = [];
				const scroll = window.scrollTo.bind(window);
				let replaced = false;
				window.scrollTo = options => {
					if (options.top > 0) {
						positions.push(options.top);
						if (replaced) window.revisited();
					}
					scroll(options);
					// Replace only after the first sweep has returned to the top.
					// Keep its response pending until a second sweep visits it, so
					// machine speed cannot turn this into a completed-image case.
					if (options.top === 0 && positions.length && !replaced) {
						replaced = true;
						setTimeout(() => {
							const image = document.querySelector('#image');
							${ replacement === 'node' ? "const next = image.cloneNode(); next.src = 'https://neutral.test/replacement.svg'; image.replaceWith(next);" : "image.src = 'https://neutral.test/replacement.svg';" }
						}, 100);
					}
				};
				addEventListener('resize', () => {
					document.querySelector('#box').style.width = innerWidth / 2 + 'px';
				});
				</script>` );
			await learnAndApplyFluidGeometry( page, {
				widths: [ 768 ], settleMs: 1200,
				prepareViewport: async source => {
					const observed = await source.evaluate( () => ({
						positions: (window as unknown as {positions: number[]}).positions,
						height: document.documentElement.scrollHeight,
						viewport: innerHeight,
						ready: [...document.images].every(image => image.complete && image.naturalWidth === 40),
						top: scrollY,
					}) );
					expect( observed.ready ).toBe( true );
					expect( observed.top ).toBe( 0 );
					expect( observed.positions.length ).toBeGreaterThanOrEqual( 2 * (Math.ceil( observed.height / observed.viewport ) - 1) );
				},
			} );
			expect( await page.locator( '#image' ).getAttribute( 'src' ) ).toBe( 'https://neutral.test/replacement.svg' );
		} finally { await page.close(); }
	} );

	it( 'waits in place for an in-view image the resize gives a new rendition', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 500 } } );
		try {
			await page.route( /^https:\/\/neutral\.test\/rendition-\d+\.svg$/, async route => {
				await new Promise( resolve => setTimeout( resolve, 300 ) );
				await route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>' } );
			} );
			await page.setContent( `<style>body{margin:0}</style>
				<img id="image" width="40" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/%3E">
				<div id="box" style="width:720px;height:40px">Neutral text</div>
				<div style="height:3500px"></div>
				<script>
				window.sweeps = 0;
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top === innerHeight) sweeps++; scroll(options); };
				addEventListener('resize', () => {
					document.querySelector('#box').style.width = innerWidth / 2 + 'px';
					document.querySelector('#image').src = 'https://neutral.test/rendition-' + innerWidth + '.svg';
				});
				</script>` );
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1024, 1440 ], settleMs: 200 } );
			expect( result.applied ).toBeGreaterThan( 0 );
			// The first width sweeps the document; a new rendition of an image
			// already in view loads without scrolling, so no later width sweeps.
			expect( await page.evaluate( () => ( window as unknown as { sweeps: number } ).sweeps ) ).toBe( 1 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'ignores perpetual paint-only writes without spending the rest deadline', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<div id="box" style="width:720px;height:40px">Neutral text</div>
				<div hidden><img loading="lazy" src="https://neutral.test/hidden.svg"></div>
				<script>
				const box = document.querySelector('#box');
				function resize() { box.style.width = innerWidth / 2 + 'px'; }
				addEventListener('resize', resize); resize();
				let tick = 0;
				setInterval(() => { box.style.color = ++tick % 2 ? 'red' : 'blue'; box.style.setProperty('--paint', String(tick)); }, 80);
				</script>` );
			const start = performance.now();
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 200 } );
			const elapsed = performance.now() - start;
			console.info( JSON.stringify( { fixture: 'paint-only', elapsedMs: Math.round( elapsed ), result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			expect( elapsed ).toBeLessThan( 7000 );
			expect( await page.locator( 'img' ).evaluate( image => ( image as HTMLImageElement ).complete ) ).toBe( false );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'retains delayed resize-created lazy content and delayed top-of-page geometry', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 700 } } );
		try {
			await page.route( 'https://neutral.test/*.svg', async route => {
				await new Promise( resolve => setTimeout( resolve, 500 ) );
				await route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>' } );
			} );
			await page.setContent( `<div id="box" style="width:720px;padding-top:20px">Neutral text</div>
				<div style="height:1800px"></div><div id="lazy"></div>
				<script>
				const box = document.querySelector('#box');
				let timer;
				addEventListener('resize', () => {
					clearTimeout(timer);
					timer = setTimeout(() => {
						box.style.width = innerWidth / 2 + 'px';
						if (innerWidth !== 1440) document.querySelector('#lazy').innerHTML = '<img loading="lazy" width="40" height="40" src="https://neutral.test/' + innerWidth + '.svg">';
					}, 450);
				});
				addEventListener('scroll', () => {
					const top = scrollY === 0;
					setTimeout(() => { box.style.paddingTop = top ? '20px' : '80px'; }, 400);
				});
				</script>` );
			const start = performance.now();
			// The 450ms resize callback and delayed image complete inside this budget.
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 700 } );
			console.info( JSON.stringify( { fixture: 'finite-lazy', elapsedMs: Math.round( performance.now() - start ) } ) );
			expect( await page.evaluate( () => scrollY ) ).toBe( 0 );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 700 } );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			expect( await page.locator( '#box' ).evaluate( element => getComputedStyle( element ).paddingTop ) ).toBe( '20px' );
			expect( await page.locator( '#lazy img' ).evaluate( image => ( image as HTMLImageElement ).complete ) ).toBe( true );
			expect( await page.locator( '#lazy img' ).evaluate( image => ( image as HTMLImageElement ).naturalWidth ) ).toBe( 40 );
			expect( await page.locator( '[data-blocks-engine-capture-fluid-id]' ).count() ).toBe( 0 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'does not repeat a completed sweep solely because an existing image finished changing rendition', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 500 } } );
		try {
			await page.setContent( `<style>body{margin:0}</style>
				<div id="box" style="width:720px;height:40px">Neutral text <a href="#tail">Tail</a></div>
				<img id="image" width="40" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/%3E">
				<div id="tail" style="height:3500px"></div>
				<script>
				window.positions = [];
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top > 0) positions.push(options.top); scroll(options); };
				addEventListener('resize', () => {
					document.querySelector('#box').style.width = innerWidth / 2 + 'px';
					setTimeout(() => { document.querySelector('#image').src += '#loaded-' + innerWidth; }, 100);
				});
				</script>` );
			await waitForImages( page );
			await learnAndApplyFluidGeometry( page, {
				widths: [ 768 ], settleMs: 1200,
				prepareViewport: async source => {
					const observed = await source.evaluate( () => ({
						positions: (window as unknown as {positions: number[]}).positions,
						height: document.documentElement.scrollHeight,
						viewport: innerHeight,
						ready: [...document.images].every(image => image.complete && image.naturalWidth > 0),
						top: scrollY,
					}) );
					expect( observed.ready ).toBe( true );
					expect( observed.top ).toBe( 0 );
					// Every viewport is still visited; a completed rendition is not a
					// newly unreachable lazy target requiring the same visits twice.
					expect( observed.positions ).toEqual( Array.from(
						{ length: Math.ceil( observed.height / observed.viewport ) - 1 },
						(_, index) => (index + 1) * observed.viewport,
					) );
				},
			} );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			expect( await page.locator( 'a' ).getAttribute( 'href' ) ).toBe( '#tail' );
		} finally { await page.close(); }
	}, 20_000 );

	it( 'waits for genuine delayed transform changes and validates the restored matrix', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<div id="box" style="width:100px;transform:matrix(1,0,0,1,144,0)">Transform text</div>
				<script>
				const box = document.querySelector('#box');
				let timer;
				addEventListener('resize', () => {
					clearTimeout(timer);
					timer = setTimeout(() => {
						box.style.transform = innerWidth === 1440
							? 'matrix(2,0,0,2,144,0)'
							: 'matrix(1,0,0,1,' + innerWidth / 10 + ',0)';
					}, 600);
				});
				</script>` );
			// The 600ms transform write must settle before the restored matrix is checked.
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 768 ], settleMs: 700 } );
			expect( await page.locator( '#box' ).evaluate( element => getComputedStyle( element ).transform ) ).toBe( 'matrix(2, 0, 0, 2, 144, 0)' );
			expect( await page.locator( '#box' ).getAttribute( 'data-blocks-engine-capture-fluid-id' ) ).toBeNull();
		} finally { await page.close(); }
	}, 20_000 );
	const railFixture = ( reachableDelayMs: number | null ) => `<style>body{margin:0}.rail{display:flex;overflow-x:scroll;overflow-y:hidden;width:100%}.rail img{flex:none;width:100px;height:100px}</style>
		<div id="box" style="width:720px;height:40px">Neutral text</div>
		${ reachableDelayMs === null ? '' : '<img id="reachable" loading="lazy" width="40" height="40" src="https://neutral.test/slow.svg">' }
		<ul class="rail">${ Array.from( { length: 40 }, ( _, index ) => `<li><img loading="lazy" src="https://neutral.test/rail-${ index }.svg"></li>` ).join( '' ) }</ul>
		<script>
		const box = document.querySelector('#box');
		function resize() { box.style.width = innerWidth / 2 + 'px'; }
		addEventListener('resize', resize); resize();
		</script>`;
	const routeImages = async ( page: import( 'playwright' ).Page, slowMs: number ) => {
		await page.route( 'https://neutral.test/*.svg', async route => {
			if ( route.request().url().endsWith( '/slow.svg' ) ) await new Promise( resolve => setTimeout( resolve, slowMs ) );
			await route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>' } );
		} );
	};

	it( 'does not wait for native-lazy images clipped out of view by an overflow rail', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await routeImages( page, 0 );
			await page.setContent( railFixture( null ) );
			const pending = await page.evaluate( () => [ ...document.images ].filter( image => ! image.complete ).length );
			expect( pending ).toBeGreaterThan( 0 );
			const start = performance.now();
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 1200 } );
			const sweepMs = performance.now() - start;
			const imageStart = performance.now();
			await waitForImages( page );
			const imageMs = performance.now() - imageStart;
			console.info( JSON.stringify( { fixture: 'clipped-lazy-rail', sweepMs: Math.round( sweepMs ), imageMs: Math.round( imageMs ), pending, result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			// Three widths at rest take ~1.25s each; the old deadline was settleMs + 3.5s per width.
			expect( sweepMs ).toBeLessThan( 7000 );
			expect( imageMs ).toBeLessThan( 1000 );
			expect( await page.evaluate( () => [ ...document.images ].filter( image => ! image.complete ).length ) ).toBeGreaterThan( 0 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'spends one rest deadline, not one per width, on an image the source never finishes', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			// The request is held open for the whole learning run.
			await page.route( 'https://neutral.test/stuck.jpg', () => new Promise( () => {} ) );
			await page.setContent( `<style>body{margin:0}</style>
				<img id="poster" src="https://neutral.test/stuck.jpg" style="width:320px;height:180px">
				<div id="box" style="width:720px;height:40px">Neutral text</div>
				<script>
				const box = document.querySelector('#box');
				function resize() { box.style.width = innerWidth / 2 + 'px'; }
				addEventListener('resize', resize); resize();
				</script>`, { waitUntil: 'domcontentloaded' } );
			const settleMs = 200;
			const start = performance.now();
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1024, 1440 ], settleMs } );
			const elapsed = performance.now() - start;
			console.info( JSON.stringify( { fixture: 'stuck-image', elapsedMs: Math.round( elapsed ), result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			expect( await page.locator( '#poster' ).evaluate( image => ( image as HTMLImageElement ).complete ) ).toBe( false );
			// Only the first width waits out its deadline (settleMs + 3.5s); main paid it at all four.
			expect( elapsed ).toBeLessThan( 2 * ( settleMs + 3500 ) );
		} finally { await page.close(); }
	}, 60_000 );

	it( 'still waits for a reachable pending native-lazy image', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await routeImages( page, 1500 );
			await page.setContent( railFixture( 1500 ) );
			const start = performance.now();
			await waitForImages( page );
			expect( performance.now() - start ).toBeGreaterThan( 1000 );
			expect( await page.locator( '#reachable' ).evaluate( image => ( image as HTMLImageElement ).complete ) ).toBe( true );
		} finally { await page.close(); }
	}, 30_000 );
	it( 'does not resweep when scroll-linked chrome restores the at-top height it had before the sweep', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<style>body{margin:0}</style>
				<header id="header" style="height:120px">Neutral header</header>
				<div id="box" style="width:720px;height:40px">Neutral text</div><div style="height:4000px"></div>
				<script>
				window.sweeps = 0;
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top === innerHeight) sweeps++; scroll(options); };
				const box = document.querySelector('#box');
				function resize() { box.style.width = innerWidth / 2 + 'px'; }
				addEventListener('resize', resize); resize();
				// The header shrinks once scrolled and regrows at the top on its own schedule.
				addEventListener('scroll', () => {
					const top = scrollY === 0;
					setTimeout(() => { document.querySelector('#header').style.height = top ? '120px' : '64px'; }, 150);
				});
				</script>` );
			const start = performance.now();
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 800 } );
			const elapsed = performance.now() - start;
			const sweeps = await page.evaluate( () => ( window as unknown as { sweeps: number } ).sweeps );
			console.info( JSON.stringify( { fixture: 'scroll-linked-header', elapsedMs: Math.round( elapsed ), sweeps, result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( await page.locator( '#header' ).evaluate( element => element.getBoundingClientRect().height ) ).toBe( 120 );
			// Later widths sit inside the extent the first width's sweep already
			// visited (same height, no new pending images), so they reuse it; the
			// return to the capture width does not sweep.
			expect( sweeps ).toBe( 1 );
		} finally { await page.close(); }
	}, 40_000 );

	it( 'sweeps one document extent for the whole learning when every later width sits inside it', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<style>body{margin:0}</style>
				<div id="box" style="width:720px;height:40px">Neutral text</div><div style="height:3000px"></div>
				<script>
				window.positions = [];
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top > 0) positions.push(options.top); scroll(options); };
				const box = document.querySelector('#box');
				function resize() { box.style.width = innerWidth / 2 + 'px'; }
				addEventListener('resize', resize); resize();
				</script>` );
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 200 } );
			const positions = await page.evaluate( () => ( window as unknown as { positions: number[] } ).positions );
			console.info( JSON.stringify( { fixture: 'shared-sweep', positions, result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
			// The document never leaves the extent the 390 sweep visited and no
			// image can newly load, so 768 and 1440 reuse that sweep and only 390
			// pays the scroll-through.
			expect( positions ).toEqual( [ 900, 1800, 2700 ] );
		} finally { await page.close(); }
	}, 30_000 );

	// One browser pass per behavior; expected wall time: about 5 seconds each.
	for ( const artDirected of [ false, true ] ) {
		it( artDirected ? 'resweeps pending art-directed picture sources' : 'reuses sweeps for pending width-descriptor rendition swaps', async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 390, height: 900 } } );
			const requests: string[] = [];
			try {
				await page.route( 'https://neutral.test/*.svg', async route => {
					requests.push( route.request().url() );
					if ( ! route.request().url().endsWith( '/a.svg' ) ) return; // Hold larger renditions pending until page.close().
					await route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"/>' } );
				} );
				await page.setContent( `<style>body{margin:0}img{width:50vw;height:auto}</style>
					<div id="box" style="width:195px;height:40px">Neutral text</div>
					<div style="height:6000px">
					<div style="height:5500px"></div>
					${ artDirected ? '<picture><source media="(min-width: 800px)" srcset="https://neutral.test/b.svg 800w, https://neutral.test/c.svg 1600w" sizes="50vw">' : '' }
					<img src="https://neutral.test/a.svg" width="400" height="200" loading="lazy" srcset="https://neutral.test/a.svg 400w, https://neutral.test/b.svg 800w, https://neutral.test/c.svg 1600w" sizes="50vw">
					${ artDirected ? '</picture>' : '' }</div>
					<script>
					window.positions = [];
					const scroll = window.scrollTo.bind(window);
					window.scrollTo = options => { if (options.top > 0) positions.push(options.top); scroll(options); };
					const box = document.querySelector('#box');
					function resize() { box.style.width = innerWidth / 2 + 'px'; }
					addEventListener('resize', resize); resize();
					</script>` );
				// Load the first native-lazy rendition before learning, then restore
				// the offscreen position. Only later width selections stay pending.
				await page.locator( 'img' ).scrollIntoViewIfNeeded();
				await page.waitForFunction( () => document.images[ 0 ].naturalWidth > 0 );
				await page.evaluate( () => {
					// Intercepted pending requests in this Chromium clear naturalWidth.
					// Model the retained loaded current request explicitly; selection,
					// native lazy loading and replacement requests remain browser-driven.
					const image = document.images[ 0 ];
					const loadedWidth = image.naturalWidth;
					Object.defineProperty( image, 'naturalWidth', { get: () => loadedWidth } );
					window.scrollTo( { top: 0 } );
					( window as unknown as { positions: number[] } ).positions = [];
				} );
				const result = await learnAndApplyFluidGeometry( page, {
					widths: [ 390, 1000, 1800 ], settleMs: 0,
					prepareViewport: async source => {
						const observed = await source.evaluate( () => ( { width: innerWidth,
							loaded: document.images[ 0 ].naturalWidth > 0, pending: ! document.images[ 0 ].complete } ) );
						if ( observed.width > 390 ) expect( observed ).toMatchObject( { loaded: true, pending: true } );
					},
				} );
				const positions = await page.evaluate( () => ( window as unknown as { positions: number[] } ).positions );
				console.info( JSON.stringify( { fixture: artDirected ? 'pending-art-direction' : 'pending-width-renditions', scrollCount: positions.length, positions, result } ) );
				expect( requests ).toContain( 'https://neutral.test/b.svg' );
				expect( requests ).toContain( 'https://neutral.test/c.svg' );
				expect( result.applied ).toBeGreaterThan( 0 );
				for ( const width of [ 600, 1200, 1440 ] ) {
					await page.setViewportSize( { width, height: 900 } );
					expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( width / 2, 0 );
					expect( await page.locator( 'img' ).evaluate( element => element.getBoundingClientRect().height ) ).toBeCloseTo( width / 4, 0 );
				}
				const firstSweep = [ 900, 1800, 2700, 3600, 4500, 5400 ];
				if ( artDirected ) expect( positions.length ).toBeGreaterThan( firstSweep.length );
				else expect( positions ).toEqual( firstSweep );
			} finally { await page.close(); }
		}, 30_000 );
	}

	it( 'sweeps a later width that grows the document past the extent earlier widths visited', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<style>body{margin:0}</style>
				<div id="box" style="width:720px;height:40px">Neutral text</div><div id="tail"></div>
				<script>
				window.positions = [];
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top > 0) positions.push(options.top); scroll(options); };
				const box = document.querySelector('#box');
				function resize() {
					box.style.width = innerWidth / 2 + 'px';
					document.querySelector('#tail').style.height = innerWidth < 800 ? '4000px' : '5200px';
				}
				addEventListener('resize', resize); resize();
				</script>` );
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 200 } );
			const positions = await page.evaluate( () => ( window as unknown as { positions: number[] } ).positions );
			console.info( JSON.stringify( { fixture: 'growth-past-swept-extent', positions, result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			// 390 sweeps its 4040px extent; 768 sits inside it and reuses the sweep;
			// 1440 grows the document past it and pays its own scroll-through.
			expect( positions ).toEqual( [ 900, 1800, 2700, 3600, 900, 1800, 2700, 3600, 4500 ] );
		} finally { await page.close(); }
	}, 30_000 );

	// One local page (~4s): the feed appends a page of items whenever the viewport nears its bottom.
	it( 'does not chase or resweep an infinite feed the sweep itself extends', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( `<style>body{margin:0}.item{height:300px}footer{height:200px}</style>
				<div id="box" style="width:720px;height:40px">Neutral text</div>
				<ul id="feed">${ Array.from( { length: 10 }, ( _, index ) => `<li class="item">Entry ${ index }</li>` ).join( '' ) }</ul>
				<footer>Neutral footer</footer>
				<script>
				window.sweeps = 0;
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top === innerHeight) sweeps++; scroll(options); };
				const box = document.querySelector('#box');
				function resize() { box.style.width = innerWidth / 2 + 'px'; }
				addEventListener('resize', resize); resize();
				const feed = document.querySelector('#feed');
				addEventListener('scroll', () => {
					if (scrollY + innerHeight < document.documentElement.scrollHeight - 400) return;
					for (let index = 0; index < 5; index++) {
						const item = document.createElement('li');
						item.className = 'item';
						item.textContent = 'Entry ' + feed.children.length;
						feed.append(item);
					}
				});
				</script>` );
			const baseline = await page.evaluate( () => document.querySelectorAll( '.item' ).length );
			const observed: Array< { items: number; height: number } > = [];
			const result = await learnAndApplyFluidGeometry( page, {
				widths: [ 390, 768, 1024, 1440 ], settleMs: 200,
				prepareViewport: async source => { observed.push( await source.evaluate( () => ( {
					items: document.querySelectorAll( '.item' ).length, height: document.documentElement.scrollHeight,
				} ) ) ); },
			} );
			const sweeps = await page.evaluate( () => ( window as unknown as { sweeps: number } ).sweeps );
			console.info( JSON.stringify( { fixture: 'infinite-feed', baseline, observed, sweeps, result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( observed ).toHaveLength( 4 );
			// The first sweep visits the captured document's bottom once, which can
			// append one page; it never chases that page, and no later width adds one.
			expect( observed[ 0 ]!.items ).toBeLessThanOrEqual( baseline + 5 );
			for ( const entry of observed ) expect( entry ).toEqual( observed[ 0 ] );
			expect( await page.evaluate( () => document.querySelectorAll( '.item' ).length ) ).toBe( observed[ 0 ]!.items );
			expect( sweeps ).toBe( 1 );
		} finally { await page.close(); }
	}, 60_000 );

	it( 'sweeps a later width that reveals a new pending image inside the swept extent', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.route( 'https://neutral.test/late.svg', async route => {
				await new Promise( resolve => setTimeout( resolve, 400 ) );
				await route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>' } );
			} );
			// The fixed-height wrapper keeps the document's extent constant, so only
			// the new pending image can decide the 768 sweep.
			await page.setContent( `<style>body{margin:0}</style>
				<div id="box" style="width:720px;height:40px">Neutral text</div>
				<div style="height:3000px"><div style="height:2960px"></div><div id="tail"></div></div>
				<script>
				window.positions = [];
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top > 0) positions.push(options.top); scroll(options); };
				const box = document.querySelector('#box');
				function resize() {
					box.style.width = innerWidth / 2 + 'px';
					if (innerWidth === 768 && !document.querySelector('#late')) {
						const image = document.createElement('img');
						image.id = 'late';
						image.loading = 'lazy';
						image.width = 40; image.height = 40;
						image.src = 'https://neutral.test/late.svg';
						document.querySelector('#tail').appendChild(image);
					}
				}
				addEventListener('resize', resize); resize();
				</script>` );
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 1200 } );
			const positions = await page.evaluate( () => ( window as unknown as { positions: number[] } ).positions );
			console.info( JSON.stringify( { fixture: 'new-pending-image', positions, result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			// The image enters the render tree pending at 768, so that width cannot
			// reuse the 390 sweep: it sweeps again and the lazy image loads; 1440
			// finds the completed image and reuses the 768 sweep.
			expect( positions ).toEqual( [ 900, 1800, 2700, 900, 1800, 2700 ] );
			expect( await page.locator( '#late' ).evaluate( image => ( image as HTMLImageElement ).complete && ( image as HTMLImageElement ).naturalWidth ) ).toBe( 40 );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'does not resweep while an image its sweep started is still downloading', async ({ newPage, serve }) => {
		// The header names the size at once, so the browser reports the image's
		// source, but the image stays incomplete until the rest arrives.
		const bmp = Buffer.alloc( 54 + 40 * 40 * 3 );
		bmp.write( 'BM' );
		for ( const [ offset, value ] of [ [ 2, bmp.length ], [ 10, 54 ], [ 14, 40 ], [ 18, 40 ], [ 22, 40 ] ] ) bmp.writeUInt32LE( value, offset );
		bmp.writeUInt16LE( 1, 26 );
		bmp.writeUInt16LE( 24, 28 );
		const { origin } = await serve( ( request, response ) => {
			if ( request.url !== '/late.bmp' ) return response.writeHead( 200, { 'content-type': 'text/html' } ).end( `<style>body{margin:0}img{display:block}</style>
				<div id="box" style="width:50vw;height:40px">Neutral text</div><div style="height:4960px"></div>
				<script>
				window.positions = [];
				const scroll = window.scrollTo.bind(window);
				window.scrollTo = options => { if (options.top > 0) positions.push(options.top); scroll(options); };
				</script>
				<img id="late" loading="lazy" width="40" height="40" src="/late.bmp">` );
			response.writeHead( 200, { 'content-type': 'image/bmp', 'content-length': bmp.length } );
			response.write( bmp.subarray( 0, 2000 ) );
			setTimeout( () => response.end( bmp.subarray( 2000 ) ), 1000 );
		} );
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.goto( origin );
			await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 1200 } );
			expect( await page.locator( '#late' ).evaluate( image => ( image as HTMLImageElement ).complete ) ).toBe( true );
			expect( await page.evaluate( () => ( window as unknown as { positions: number[] } ).positions ) ).toEqual( [ 900, 1800, 2700, 3600, 4500 ] );
		} finally { await page.close(); }
	}, 30_000 );

	it( 'does not resweep for a perpetual rotator that toggles already-loaded images within the swept extent', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.route( 'https://neutral.test/*.svg', route => route.fulfill( { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"/>' } ) );
			await page.setContent( `<style>body{margin:0}.slot img{width:40px;height:40px}</style>
				<div id="box" style="width:720px;height:40px">Neutral text</div><div style="height:2400px"></div>
				<div style="height:200px;overflow:hidden"><div class="slot">${ Array.from( { length: 12 }, ( _, index ) => `<img src="https://neutral.test/a${ index }.svg">` ).join( '' ) }</div><ul id="log"></ul></div>
				<script>
				const box = document.querySelector('#box');
				function resize() { box.style.width = innerWidth / 2 + 'px'; }
				addEventListener('resize', resize); resize();
				const images = [ ...document.querySelectorAll('.slot img') ];
				let tick = 0;
				setInterval(() => {
					tick++;
					images.forEach((image, index) => { image.style.display = (index + tick) % 3 ? '' : 'none'; });
					document.querySelector('#log').append(document.createElement('li'));
				}, 200);
				</script>` );
			await page.waitForFunction( () => [ ...document.images ].every( image => image.complete ) );
			const start = performance.now();
			const result = await learnAndApplyFluidGeometry( page, { widths: [ 390, 768, 1440 ], settleMs: 800 } );
			const elapsed = performance.now() - start;
			console.info( JSON.stringify( { fixture: 'perpetual-rotator', elapsedMs: Math.round( elapsed ), result } ) );
			expect( result.applied ).toBeGreaterThan( 0 );
			// Each width rests in ~1.3 s; a resweep every rotation spends the 4.3 s deadline.
			expect( elapsed ).toBeLessThan( 9_000 );
		} finally { await page.close(); }
	}, 40_000 );
	const writer = ( rule: string ) => `<style>body{margin:0}</style><div id="box" style="width:720px;height:40px">Neutral text</div>
		<script>const box = document.querySelector('#box'); function resize() { box.style.width = (${ rule }) + 'px'; } addEventListener('resize', resize); resize();</script>`;

	it( 'samples coarse and narrow-phone widths when every series is one line across them', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( writer( 'innerWidth / 2' ) );
			const widths: number[] = [];
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 0, onProgress: width => widths.push( width ) } );
			expect( widths ).toEqual( [ 390, 768, 1920, 600, 1024, 1440, 320, 360, 414 ] );
			expect( result.sampledWidths ).toEqual( [ 320, 360, 390, 414, ...COARSE_SWEEP_WIDTHS.slice( 1 ) ] );
			expect( result.applied ).toBeGreaterThan( 0 );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 720, 0 );
		} finally { await page.close(); }
	}, 60_000 );

	it( 'stops after the probe widths when script-written geometry is the same at each', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( writer( '640' ) );
			const widths: number[] = [];
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 0, onProgress: width => widths.push( width ) } );
			expect( widths ).toEqual( [ 390, 768, 1920 ] );
			expect( result.sampledWidths ).toEqual( [ 390, 768, 1920 ] );
			expect( await page.locator( '#box' ).evaluate( element => element.getBoundingClientRect().width ) ).toBeCloseTo( 640, 0 );
		} finally { await page.close(); }
	}, 60_000 );

	it( 'bisects toward a switch inside the tablet band and learns it at the full ladder\'s width', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( writer( 'innerWidth >= 783 ? 600 : 300' ) );
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 0 } );
			// 900 bisects 768–1024, then 801, 783 and 775 locate the switch;
			// 775–783 holds no ladder width, so the switch is located exactly.
			expect( result.sampledWidths ).toEqual( [ 320, 360, 390, 414, 600, 768, 775, 783, 801, 900, 1024, 1440, 1920 ] );
			expect( result.breakpoints ).toContain( 783 );
		} finally { await page.close(); }
	}, 60_000 );

	it( 'samples the exact widths it is given', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.setContent( writer( 'innerWidth >= 783 ? 600 : 300' ) );
			const widths: number[] = [];
			const result = await learnAndApplyFluidGeometry( page, { settleMs: 0, widths: [ 1440, 390, 1024 ], onProgress: width => widths.push( width ) } );
			expect( widths ).toEqual( [ 1440, 390, 1024 ] );
			expect( result.sampledWidths ).toEqual( [ 390, 1024, 1440 ] );
		} finally { await page.close(); }
	}, 60_000 );

	// One box per rule shape, each with its own parent, learned in one page so a
	// single full and a single adaptive sweep cover every kind. Refinement is
	// global, so this also proves one shape's samples do not disturb another's.
	const shapes = [
		[ 'smooth', 'innerWidth / 2', '' ],
		[ 'mobile switch at 768', 'innerWidth < 768 ? innerWidth - 20 : innerWidth / 2', '' ],
		[ 'tablet-only regime', 'innerWidth >= 768 && innerWidth <= 800 ? 500 : innerWidth / 2', '' ],
		[ 'segmented affine past a desktop switch', 'innerWidth < 992 ? innerWidth * 0.9 : innerWidth * 0.5 + 40', '' ],
		[ 'clamped outside the band', 'Math.min( 600, innerWidth * 0.6 )', '' ],
		[ 'capped on the desktop', 'Math.min( 900, innerWidth * 0.75 )', '' ],
		[ 'container with its own breakpoint', 'parent.clientWidth / 2', 'width:90vw' ],
		[ 'no relationship', 'Math.round( 400000 / innerWidth )', '' ],
	] as const;
	const shapesSource = `<style>body{margin:0}@media (min-width:1100px){#parent-6{width:1000px!important}}</style>
		${ shapes.map( ( [ , , parent ], index ) => `<div id="parent-${ index }" style="${ parent }"><div id="box-${ index }" style="width:720px;height:40px">Neutral text</div></div>` ).join( '' ) }
		<script>
		const rules = [ ${ shapes.map( ( [ , rule ] ) => `parent => ${ rule }` ).join( ', ' ) } ];
		function resize() { rules.forEach( ( rule, index ) => { document.querySelector( '#box-' + index ).style.width = rule( document.querySelector( '#parent-' + index ) ) + 'px'; } ); }
		addEventListener( 'resize', resize ); resize();
		</script>`;

	it( 'learns the same copy from the adaptive and full ladders', async ({ newPage }) => {
		const copyGeometry = async ( { newPage }: Pick<BrowserFixtures, 'newPage'>, widths?: number[] ) => {
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
			try {
				await page.setContent( shapesSource );
				const result = await learnAndApplyFluidGeometry( page, { settleMs: 0, ...( widths ? { widths } : {} ) } );
				await page.locator( 'script' ).evaluateAll( nodes => nodes.forEach( node => node.remove() ) );
				await copy.setContent( await page.content() );
				const geometry: Record< string, number[] > = {};
				// Widths neither ladder samples, across every regime.
				for ( const width of [ 500, 700, 772, 786, 795, 900, 1100, 1300, 1700 ] ) {
					await copy.setViewportSize( { width, height: 900 } );
					const boxes = await copy.locator( '[id^=box-]' ).evaluateAll( nodes => nodes.map( node => Math.round( node.getBoundingClientRect().width ) ) );
					boxes.forEach( ( box, index ) => ( geometry[ shapes[ index ]![ 0 ] ] ??= [] ).push( box ) );
				}
				return { result, geometry, css: await copy.locator( 'style[data-blocks-engine-capture-fluid-rules]' ).allTextContents() };
			} finally { await page.close(); await copy.close(); }
		};
		const full = await copyGeometry({ newPage },  DEFAULT_SWEEP_WIDTHS );
		const adaptive = await copyGeometry({ newPage });
		// Every rule kind the issue names is learned by the full ladder.
		for ( const kind of [ 'segmented', 'capped', 'container' ] ) expect( full.result.byKind[ kind ], kind ).toBeGreaterThan( 0 );
		// A width no formula describes holds its nearest narrower sample, never the capture width's pixels.
		expect( full.result.byKind.breakpoint ?? 0 ).toBe( 0 );
		expect( full.geometry[ 'no relationship' ] ).toEqual( [ 800, 667, 521, 511, 506, 444, 391, 313, 260 ] );
		expect( adaptive.result.byKind ).toEqual( full.result.byKind );
		expect( adaptive.css ).toEqual( full.css );
		expect( adaptive.geometry ).toEqual( full.geometry );
		// One page sweeps for every shape's evidence at once, so every ladder width
		// is observed here; each shape's own cost is pinned without a browser in
		// fluid-capture.test.ts.
		expect( adaptive.result.sampledWidths ).toEqual( DEFAULT_SWEEP_WIDTHS );
	}, 120_000 );

	// A breakpoint-owned subtree is remounted whenever the viewport crosses its
	// media query, so the copy at the capture width is a fresh one. Its text
	// reveal starts once the text intersects the viewport and then runs a
	// timed, script-driven gradient: transparent until the solid stop has grown
	// to 100%. The capture already scrolled it into view before width learning.
	const revealSource = ( box: string ) => `<style>body{margin:0}</style>
		<div id="box" style="width:720px;height:40px">Neutral text</div>
		<div style="height:2400px"></div><p id="slot"></p><div style="height:600px"></div>
		<script>
		const box = document.querySelector('#box');
		${ box }
		const slot = document.querySelector('#slot');
		const gradient = progress => 'linear-gradient(90deg, rgb(200, 160, 80) ' + progress + '%, rgba(0, 0, 0, 0) ' + progress + '%)';
		window.mounts = 0;
		function mount() {
			window.mounts++;
			const text = document.createElement('span');
			text.id = 'reveal';
			text.textContent = 'Neutral reveal';
			text.style.cssText = 'display:inline-block;color:transparent;background-clip:text;-webkit-background-clip:text';
			text.style.backgroundImage = gradient(0);
			slot.replaceChildren(text);
			const observer = new IntersectionObserver(entries => {
				if (!entries.some(entry => entry.isIntersecting)) return;
				observer.disconnect();
				const start = performance.now();
				const frame = now => {
					const progress = Math.min(100, Math.round((now - start) / 15));
					text.style.backgroundImage = gradient(progress);
					if (progress < 100) requestAnimationFrame(frame);
				};
				requestAnimationFrame(frame);
			}, { threshold: 0.1 });
			observer.observe(text);
		}
		mount();
		matchMedia('(min-width: 1000px)').addEventListener('change', mount);
		</script>`;
	const revealed = 'linear-gradient(90deg, rgb(200, 160, 80) 100%, rgba(0, 0, 0, 0) 100%)';

	it.for< [ string, string, { widths?: number[] } ] >( [
		[ 'learned', "function resize() { box.style.width = innerWidth / 2 + 'px'; } addEventListener('resize', resize); resize();", { widths: [ 1440, 768 ] } ],
		[ 'constant', "addEventListener('resize', () => {});", {} ],
	] )( 'leaves a text reveal remounted by the return to the capture width revealed (%s geometry)', { timeout: 60_000 }, async ( [ _, box, options ], { newPage } ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		try {
			await page.addInitScript( observeRuntimeStyleWrites );
			await page.route( 'https://reveal.test/**', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><html><body>${ revealSource( box ) }</body></html>` } ) );
			await page.goto( 'https://reveal.test/' );
			const reveal = page.locator( '#reveal' );
			await reveal.scrollIntoViewIfNeeded();
			await page.waitForFunction( value => document.querySelector< HTMLElement >( '#reveal' )!.style.backgroundImage === value, revealed );
			await page.evaluate( () => window.scrollTo( { top: 0, left: 0, behavior: 'instant' } ) );
			await learnAndApplyFluidGeometry( page, { settleMs: 0, ...options } );
			// Crossing the breakpoint replaced the copy the capture had revealed.
			expect( await page.evaluate( () => ( window as unknown as { mounts: number } ).mounts ) ).toBeGreaterThan( 1 );
			expect( page.viewportSize() ).toEqual( { width: 1440, height: 900 } );
			expect( await page.evaluate( () => window.scrollY ) ).toBe( 0 );
			expect( await reveal.evaluate( element => ( element as HTMLElement ).style.backgroundImage ) ).toBe( revealed );
		} finally { await page.close(); }
	} );
} );
