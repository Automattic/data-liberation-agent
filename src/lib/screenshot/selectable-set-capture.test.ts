import { type Page } from 'playwright';
import { describe, expect, beforeAll } from 'vitest';
import { it } from '../../../test/browser.js';
import { installReadOnlyProbeGuard, lockMainFrameNavigation, withReadOnlyProbes } from './probe-guards.js';
import { observeViewportEntrances } from '../viewport-entrances.js';
import { wireCapturedDialogs } from '../static-dialogs.js';
import { applySourceCleanup, cleanupPolicy, readSourceCleanup } from '../source-cleanup.js';
import {
	captureSelectableSetStates,
	SELECTABLE_SET_KIND,
	SELECTABLE_SET_LIMITS,
} from './selectable-set-capture.js';

const skipBrowser = process.env.SKIP_BROWSER_TESTS;

/**
 * A relative `href` only navigates against a real origin, and `setContent`
 * leaves the page on `about:blank` where it cannot. These fixtures are served
 * from an intercepted synthetic origin so a probe click that reaches a link
 * commits the same full-document navigation a live site would.
 */
const ORIGIN = 'https://selectable-set.test';

async function serve( page: Page, html: string ): Promise< void > {
	await page.route( `${ ORIGIN }/**`, ( route ) =>
		route.fulfill( { contentType: 'text/html', body: html } )
	);
	await page.goto( `${ ORIGIN }/` );
}

const PICKER_PAGE = `<!doctype html><html><body>
	<div id="layout">
		<div id="picker">
			<div id="z1" style="cursor:pointer">Zone 1</div>
			<div id="z2" style="cursor:pointer">Zone 2</div>
			<div id="z3" style="cursor:pointer">Zone 3</div>
		</div>
		<div id="panel">Select a zone to view details.</div>
	</div>
	<script>
		const details = {
			z1: 'Zone 1 / Production / A climate-controlled room with a 18/6 light cycle.',
			z2: 'Zone 2 / Processing / Packaging line with humidity held at 45-55 percent RH.',
			z3: 'Zone 3 / Storage / Cold room held at 4C for finished goods.',
		};
		window.clicks = [];
		document.querySelectorAll('#picker > *').forEach((zone) => {
			zone.addEventListener('click', () => {
				window.clicks.push(zone.id);
				document.getElementById('panel').textContent = details[zone.id];
			});
		});
	</script>
</body></html>`;

/** The card grid every site builder emits: the link wraps the styled tile. */
const CARDS = `<div id="cards">
		<a href="/one"><div style="cursor:pointer">Card one summary copy for the grid.</div></a>
		<a href="/two"><div style="cursor:pointer">Card two summary copy for the grid.</div></a>
		<a href="/three"><div style="cursor:pointer">Card three summary copy for the grid.</div></a>
	</div>`;

const LINK_WRAPPED_CARDS_PAGE = `<!doctype html><html><body>
	<main>
		${ CARDS }
		<div id="panel">Nearby copy that should not be attributed to the cards.</div>
	</main>
</body></html>`;

const CARDS_BESIDE_PICKER_PAGE = `<!doctype html><html><body>
	<main>
		${ CARDS }
		<div id="picker">
			<div id="z1" style="cursor:pointer">Zone 1</div>
			<div id="z2" style="cursor:pointer">Zone 2</div>
			<div id="z3" style="cursor:pointer">Zone 3</div>
		</div>
		<div id="panel">Select a zone to view details.</div>
	</main>
	<script>
		const details = {
			z1: 'Zone 1 / Production / A climate-controlled room with a 18/6 light cycle.',
			z2: 'Zone 2 / Processing / Packaging line with humidity held at 45-55 percent RH.',
			z3: 'Zone 3 / Storage / Cold room held at 4C for finished goods.',
		};
		document.querySelectorAll('#picker > *').forEach((zone) => {
			zone.addEventListener('click', () => {
				document.getElementById('panel').textContent = details[zone.id];
			});
		});
	</script>
</body></html>`;

/** Tiles that carry no href and navigate by following a link from script. */
const TILES = `<div id="tiles">
		<div id="t1" data-target="/one" style="cursor:pointer">Tile one summary copy.</div>
		<div id="t2" data-target="/two" style="cursor:pointer">Tile two summary copy.</div>
		<div id="t3" data-target="/three" style="cursor:pointer">Tile three summary copy.</div>
	</div>
	<div id="panel">Select a tile to view details.</div>`;

const SCRIPTED_LINK_TILES_PAGE = `<!doctype html><html><body>
	<main>${ TILES }</main>
	<script>
		document.querySelectorAll('#tiles > *').forEach((tile) => {
			tile.addEventListener('click', () => {
				const link = document.createElement('a');
				link.href = tile.dataset.target;
				document.body.append(link);
				link.click();
			});
		});
	</script>
</body></html>`;

const SCRIPTED_ASSIGN_TILES_PAGE = `<!doctype html><html><body>
	<main>${ TILES }</main>
	<script>
		document.querySelectorAll('#tiles > *').forEach((tile) => {
			tile.addEventListener('click', () => { location.assign(tile.dataset.target); });
		});
	</script>
</body></html>`;

const LABEL_FILTER_PAGE = `<!doctype html><html><body>
	<main>
		<div id="filters">
			<label id="f1" style="cursor:pointer"><input type="radio" name="filter" value="alpha" hidden>Alpha</label>
			<label id="f2" style="cursor:pointer"><input type="radio" name="filter" value="beta" hidden>Beta</label>
			<label id="f3" style="cursor:pointer"><input type="radio" name="filter" value="gamma" hidden>Gamma</label>
		</div>
		<div id="grid">Choose a filter.</div>
	</main>
	<script>
		const copy = {
			alpha: 'Alpha strains / Orangutan, Sunrise, Harbour Light and four more.',
			beta: 'Beta strains / Wedding, Northern Aurora and two more on request.',
			gamma: 'Gamma strains / Coastal Fog and Midnight Harvest, seasonal only.',
		};
		document.querySelectorAll('#filters input').forEach((input) => {
			input.addEventListener('change', () => {
				document.getElementById('grid').textContent = copy[input.value];
			});
		});
	</script>
</body></html>`;

const ICON_CHOICE_PAGE = `<!doctype html><html><body>
	<form id="feedback">
		<div id="rating-field">
			<label id="rating-label">Rating</label>
			<div id="rating-choices">
				${ [ 0, 1, 2, 3, 4 ].map( ( index ) => `<button type="button"><svg data-star="${ index }" style="fill:rgb(251, 191, 36)"></svg></button>` ).join( '' ) }
			</div>
		</div>
	</form>
	<script>
		window.submits = 0;
		document.getElementById('feedback').addEventListener('submit', (event) => { event.preventDefault(); window.submits++; });
		document.querySelectorAll('#rating-choices button').forEach((button, index) => button.addEventListener('click', () => {
			document.querySelectorAll('#rating-choices svg').forEach((star, starIndex) => { star.style.fill = starIndex <= index ? 'rgb(251, 191, 36)' : 'none'; });
		}));
	</script>
</body></html>`;

const INDEPENDENT_TOGGLE_PAGE = `<!doctype html><html><body>
	<div id="toggles" role="group" aria-label="Formatting">
		<button type="button" aria-label="Bold" aria-pressed="false" style="width:48px;height:48px"><svg width="20" height="20"><rect width="20" height="20"/></svg></button>
		<button type="button" aria-label="Italic" aria-pressed="false" style="width:48px;height:48px"><svg width="20" height="20"><circle cx="10" cy="10" r="9"/></svg></button>
		<button type="button" aria-label="Underline" aria-pressed="false" style="width:48px;height:48px"><svg width="20" height="20"><path d="M0 10H20"/></svg></button>
	</div>
	<script>document.querySelectorAll('#toggles button').forEach((button) => button.addEventListener('click', () => button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') === 'true' ? 'false' : 'true')));</script>
</body></html>`;

const HISTORY_DEPENDENT_PAGE = `<!doctype html><html><body>
	<div id="history" role="group" aria-label="History">
		<button type="button" aria-label="First" style="width:48px;height:48px">First</button>
		<button type="button" aria-label="Second" style="width:48px;height:48px">Second</button>
		<button type="button" aria-label="Third" style="width:48px;height:48px">Third</button>
	</div>
	<script>document.querySelectorAll('#history button').forEach((button) => button.addEventListener('click', () => button.dataset.count = String(Number(button.dataset.count || 0) + 1)));</script>
</body></html>`;

const CLOSURE_ABSOLUTE_PAGE = `<!doctype html><html><body>
	<div id="absolute" role="group" aria-label="Absolute choice" data-state="0">
		<button type="button" aria-label="One"><svg><rect data-choice="0"></rect></svg></button>
		<button type="button" aria-label="Two"><svg><rect data-choice="1"></rect></svg></button>
		<button type="button" aria-label="Three"><svg><rect data-choice="2"></rect></svg></button>
	</div>
	<script>
		window.choiceState = 0;
		const root = document.getElementById('absolute');
		const render = () => {
			root.dataset.state = String(window.choiceState);
			root.querySelectorAll('rect').forEach((rect, index) => { rect.setAttribute('fill', index === window.choiceState ? 'gold' : 'none'); });
		};
		root.querySelectorAll('button').forEach((button, index) => button.addEventListener('click', () => { window.choiceState = index; render(); }));
		render();
	</script>
</body></html>`;

describe( 'captureSelectableSetStates', () => {

	beforeAll( async () => {
		if ( skipBrowser ) return;

	} );

	it.skipIf( skipBrowser )( 'does not record Wix grid icons or slideshow navigation as choice groups', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1200, height: 800 } } );
		try {
			await page.setContent( `<!doctype html><html><body>
				<main><div class="mesh-grid"><div><div><div><div>
					<div class="grid-item"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M0 0h24v24H0z"/></svg></div>
					<div class="grid-item"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 1h22v22H1z"/></svg></div>
					<div class="grid-item"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 2h20v20H2z"/></svg></div>
				</div></div></div></div></div></main>
				<div id="comp-mor322882" role="region" aria-label="Slideshow" class="wixui-slideshow">
					<button class="wixui-slideshow__previous" aria-label="Previous">Previous</button>
					<button class="wixui-slideshow__next" aria-label="Next">Next</button>
					<div class="wixui-slideshow__slide">Slide one</div>
				</div>
			</body></html>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states ).toEqual( [] );
		} finally { await page.close(); }
	}, 30_000 );

	it.skipIf( skipBrowser )( 'never classifies document roots as selectable triggers', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, '<!doctype html><html role="button" tabindex="0"><body role="button" tabindex="0"><p>Static content</p></body></html>' );
			await page.evaluate( () => {
				for ( const root of [ document.documentElement, document.body ] ) {
					const measure = root.getBoundingClientRect.bind( root );
					root.getBoundingClientRect = () => {
						root.dataset.selectableMeasurements = String( Number( root.dataset.selectableMeasurements ?? 0 ) + 1 );
						return measure();
					};
				}
			} );
			expect( await captureSelectableSetStates( page ) ).toEqual( [] );
			// Exclusion happens during classification, before root visibility or
			// drive work, rather than merely failing to form a group later.
			expect( await page.locator( '[data-selectable-measurements]' ).count() ).toBe( 0 );
		} finally { await page.close(); }
	} );

	it.skipIf( skipBrowser )( 'blocks probe POSTs without reaching the source and records evidence', async ({ newPage }) => {
		const page = await newPage();
		const posts: string[] = [];
		const diagnostics: { code: string; reason: string }[] = [];
		try {
			await page.route( `${ ORIGIN }/**`, route => {
				if ( route.request().method() === 'POST' ) posts.push( route.request().url() );
				return route.fulfill( { contentType: 'text/html', body: `<main><div>
					<button type="button" onclick="fetch('/cart/add', {method:'POST'})">Add item</button>
					<button type="button">Other item</button></div></main>` } );
			} );
			await page.goto( ORIGIN );
			await installReadOnlyProbeGuard( page, diagnostic => diagnostics.push( diagnostic ) );
			await page.evaluate( () => fetch( '/baseline', { method: 'POST' } ).then( response => response.text() ) );
			expect( posts ).toEqual( [ `${ ORIGIN }/baseline` ] );
			expect( diagnostics ).toEqual( [] );
			posts.length = 0;
			const release = await lockMainFrameNavigation( page );
			try { await withReadOnlyProbes( page, () => captureSelectableSetStates( page ) ); } finally { await release(); }
			expect( posts ).toEqual( [] );
			expect( diagnostics ).toContainEqual( { code: 'interaction_request_blocked', reason: 'POST /cart/add blocked during interaction probing' } );
			await page.evaluate( () => fetch( '/after-probe', { method: 'POST' } ).then( response => response.text() ) );
			expect( posts ).toEqual( [ `${ ORIGIN }/after-probe` ] );
		} finally { await page.close(); }
	} );

	it.skipIf( skipBrowser )( 'blocks unsafe form navigation without drift and releases the guard after a failed probe', async ({ newPage }) => {
		const page = await newPage();
		const posts: string[] = [];
		const diagnostics: { code: string; reason: string }[] = [];
		let drift = false;
		try {
			await page.route( `${ ORIGIN }/**`, route => {
				if ( route.request().method() === 'POST' ) posts.push( route.request().url() );
				return route.fulfill( { contentType: 'text/html', body: '<form method="post" action="/cart/add"><button>Submit</button></form>' } );
			} );
			await page.goto( ORIGIN );
			await installReadOnlyProbeGuard( page, diagnostic => diagnostics.push( diagnostic ) );
			const release = await lockMainFrameNavigation( page, () => { drift = true; } );
			try {
				await expect( withReadOnlyProbes( page, async () => {
					const response = page.waitForResponse( response => response.url().endsWith( '/cart/add' ) );
					await page.locator( 'button' ).click();
					await response;
					throw new Error( 'probe failed' );
				} ) ).rejects.toThrow( 'probe failed' );
			} finally { await release(); }
			expect( drift ).toBe( false );
			expect( posts ).toEqual( [] );
			expect( diagnostics ).toContainEqual( { code: 'interaction_request_blocked', reason: 'POST /cart/add blocked during interaction probing' } );
			await page.evaluate( () => fetch( '/after-failure', { method: 'POST' } ).then( response => response.text() ) );
			expect( posts ).toEqual( [ `${ ORIGIN }/after-failure` ] );
		} finally { await page.close(); }
	} );

	it.skipIf( skipBrowser )( 'dismisses member-opened modals and releases their focus trap', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, `<div class="thumbs"><button>A</button><button>B</button><button>C</button></div>
				<div class="box" tabindex="-1" role="dialog" aria-modal="true" style="position:fixed;inset:0;display:none"><p></p><button class="close">Close</button></div>
				<script>
				const box = document.querySelector('.box');
				document.querySelectorAll('.thumbs button').forEach(b => b.onclick = () => { box.querySelector('p').textContent = 'Photo ' + b.textContent; box.style.display = 'flex'; box.focus(); });
				box.querySelector('.close').onclick = () => box.style.display = 'none';
				document.addEventListener('keydown', e => { if (e.key === 'Escape') box.style.display = 'none'; });
				document.addEventListener('focusin', e => { if (box.style.display === 'flex' && !box.contains(e.target)) box.focus(); });
				</script>` );
			await captureSelectableSetStates( page );
			expect( await page.locator( '.box' ).isVisible() ).toBe( false );
			await page.locator( '.thumbs button' ).first().focus();
			expect( await page.locator( '.thumbs button' ).first().evaluate( el => el === document.activeElement ) ).toBe( true );
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'captures every panel of a roving-focus tablist that selects on mousedown and mounts only the active panel', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, `<main><section>
				<div id="tabs">
					<div role="tablist" tabindex="0">
						<button role="tab" id="t-a" aria-controls="p-a" aria-selected="true" tabindex="-1" type="button">Alpha</button>
						<button role="tab" id="t-b" aria-controls="p-b" aria-selected="false" tabindex="-1" type="button">Bravo</button>
						<button role="tab" id="t-c" aria-controls="p-c" aria-selected="false" tabindex="-1" type="button">Charlie</button>
					</div>
					<div role="tabpanel" id="p-a"></div>
					<div role="tabpanel" id="p-b" hidden></div>
					<div role="tabpanel" id="p-c" hidden></div>
				</div>
			</section></main>
			<script>
				const copy = { a: 'Alpha panel copy with enough words to count.', b: 'Bravo panel carries different words entirely here.', c: 'Charlie panel has yet another body of text.' };
				const select = (key) => {
					for (const k of Object.keys(copy)) {
						const tab = document.getElementById('t-' + k), panel = document.getElementById('p-' + k);
						tab.setAttribute('aria-selected', String(k === key));
						tab.tabIndex = k === key ? 0 : -1;
						panel.hidden = k !== key;
						panel.textContent = k === key ? copy[k] : '';
					}
				};
				select('a');
				document.getElementById('tabs').firstElementChild.tabIndex = 0;
				document.querySelectorAll('[role=tab]').forEach((tab) => tab.addEventListener('mousedown', () => select(tab.id.slice(2))));
			</script>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.map( ( state ) => [ state.kind, state.status ] ) ).toEqual( Array( 3 ).fill( [ SELECTABLE_SET_KIND, 'captured' ] ) );
			expect( states.map( ( state ) => state.dialog?.html ) ).toEqual( [
				expect.stringContaining( 'Alpha panel copy' ),
				expect.stringContaining( 'Bravo panel carries' ),
				expect.stringContaining( 'Charlie panel has' ),
			] );
			expect( new Set( states.map( ( state ) => state.dialog?.selector ) ).size ).toBe( 1 );
		} finally {
			await page.close();
		}
	} );

	// Under load frames arrive late: the sweep's timers outrun them, or a whole
	// transition passes between two of them. Neither may lose an entrance (#2382).
	it.skipIf( skipBrowser ).for( [
		{ frames: 'on time', load: undefined },
		{ frames: 'slower than the sweep timers', load: () => {
			const native = window.setTimeout;
			window.setTimeout = ( ( callback: () => void, ms = 0 ) => {
				if ( ms > 100 ) return native( callback, ms );
				const { port1, port2 } = new MessageChannel();
				port1.onmessage = () => { port1.close(); callback(); };
				port2.postMessage( null );
				return 0;
			} ) as typeof window.setTimeout;
		} },
		{ frames: 'slower than the transition', load: () => {
			const stall = () => { const end = performance.now() + 300; while ( performance.now() < end ); };
			new MutationObserver( ( records ) => {
				if ( records.some( ( { target } ) => ( target as Element ).classList.contains( 'shown-pose' ) ) ) requestAnimationFrame( () => setTimeout( stall ) );
			} ).observe( document, { subtree: true, attributeFilter: [ 'class' ] } );
		} },
	] )( 'stamps viewport entrances inside panels a tab click mounts below the fold with frames $frames', async ( { load }, { newPage } ) => {
		const page = await newPage( { viewport: { width: 800, height: 600 } } );
		try {
			if ( load ) await page.addInitScript( load );
			await page.addInitScript( observeViewportEntrances );
			await serve( page, `<style>
				html { scroll-behavior: smooth; }
				.reveal { transition: opacity .2s, transform .2s; }
				.hidden-pose { opacity: 0; transform: translateY(2rem); }
				.shown-pose { opacity: 1; transform: none; }
			</style>
			<main><div style="height:1500px">Spacer</div>
				<div id="tabs">
					<div role="tablist">
						<button role="tab" id="t-a" aria-controls="p-a" aria-selected="true" type="button">Alpha</button>
						<button role="tab" id="t-b" aria-controls="p-b" aria-selected="false" type="button">Bravo</button>
					</div>
					<div id="p-a" role="tabpanel"></div>
					<div id="p-b" role="tabpanel" hidden></div>
				</div>
				<div style="height:1500px">Footer</div>
			</main>
			<script>
				const copy = { a: 'Alpha panel copy with enough words to count.', b: 'Bravo panel carries different words entirely here.' };
				const observer = new IntersectionObserver((entries) => entries.forEach((entry) => {
					if (entry.isIntersecting) { entry.target.className = 'reveal shown-pose'; observer.unobserve(entry.target); }
				}), { threshold: 0.1 });
				const select = (key) => {
					for (const k of Object.keys(copy)) {
						const panel = document.getElementById('p-' + k);
						document.getElementById('t-' + k).setAttribute('aria-selected', String(k === key));
						panel.hidden = k !== key;
						panel.innerHTML = '';
						if (k !== key) continue;
						const card = document.createElement('div');
						card.className = 'reveal hidden-pose';
						card.style.minHeight = '120px';
						card.textContent = copy[k];
						const late = card.cloneNode(true);
						late.style.marginTop = '1400px';
						panel.append(card, late);
						observer.observe(card);
						observer.observe(late);
					}
				};
				select('a');
				document.querySelectorAll('[role=tab]').forEach((tab) => tab.addEventListener('click', () => select(tab.id.slice(2))));
			</script>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.map( ( state ) => state.status ) ).toEqual( [ 'captured', 'captured' ] );
			for ( const state of states ) {
				const html = state.dialog?.html ?? '';
				expect( html ).toContain( 'data-blocks-engine-capture-viewport-entrance' );
				expect( html ).toContain( 'shown-pose' );
				expect( html.match( /data-blocks-engine-capture-viewport-entrance=/g ) ).toHaveLength( 2 );
				expect( html ).not.toContain( 'class="reveal hidden-pose"' );
				const evidence = JSON.parse( /data-blocks-engine-capture-viewport-entrance="([^"]*)"/.exec( html )![ 1 ].replace( /&quot;/g, '"' ) );
				expect( evidence.attributes.class ).toEqual( { before: 'reveal hidden-pose', after: 'reveal shown-pose' } );
			}
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'keeps a visible https iframe (even inside a faded-in wrapper) in a panel snapshot and drops unsafe ones', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, `<main><section>
				<div id="tabs">
					<div role="tablist" tabindex="0">
						<button role="tab" id="t-a" aria-controls="p-a" aria-selected="true" tabindex="-1" type="button">Alpha</button>
						<button role="tab" id="t-b" aria-controls="p-b" aria-selected="false" tabindex="-1" type="button">Bravo</button>
					</div>
					<div role="tabpanel" id="p-a"></div>
					<div role="tabpanel" id="p-b" hidden></div>
				</div>
			</section></main>
			<script>
				const panels = {
					a: '<p>Alpha panel copy with enough words to count.</p><div style="width:320px;opacity:0"><iframe src="https://video.example.test/embed/abc123" title="Demo video" width="900" height="500" style="width:320px;height:180px;border:0" onload="x()" data-extra="1" allowfullscreen></iframe></div>',
					b: '<p>Bravo panel carries different words entirely here.</p><iframe src="http://insecure.example.test/x" style="width:200px;height:100px"></iframe><iframe src="https://hidden.example.test/y" style="display:none"></iframe><iframe srcdoc="<p>x</p>" style="width:200px;height:100px"></iframe>',
				};
				const select = (key) => {
					for (const k of Object.keys(panels)) {
						const tab = document.getElementById('t-' + k), panel = document.getElementById('p-' + k);
						tab.setAttribute('aria-selected', String(k === key));
						tab.tabIndex = k === key ? 0 : -1;
						panel.hidden = k !== key;
						panel.innerHTML = k === key ? panels[k] : '';
					}
				};
				select('a');
				document.querySelectorAll('[role=tab]').forEach((tab) => tab.addEventListener('mousedown', () => select(tab.id.slice(2))));
			</script>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			const [ alpha, bravo ] = states.map( ( state ) => state.dialog?.html ?? '' );
			expect( alpha ).toContain( '<iframe' );
			expect( alpha ).toContain( 'src="https://video.example.test/embed/abc123"' );
			expect( alpha ).toContain( 'width="320"' );
			expect( alpha ).toContain( 'height="180"' );
			expect( alpha ).toContain( 'title="Demo video"' );
			expect( alpha.match( /<iframe[^>]*>/ )?.[ 0 ] ).not.toMatch( /onload|data-extra|style=/ );
			expect( bravo ).toContain( 'Bravo panel' );
			expect( bravo ).not.toContain( '<iframe' );
		} finally {
			await page.close();
		}
	} );

	const pressedGroupPage = ( initial: [ boolean, boolean ], exclusive: boolean ) => `<main><section>
		<div id="view-switch">
			<button type="button" aria-pressed="${ initial[ 0 ] }">First view</button>
			<button type="button" aria-pressed="${ initial[ 1 ] }">Second view</button>
		</div>
		<div id="view-body"></div>
	</section></main>
	<script>
		const copy = [ 'First view body carries one long paragraph of unique words here.', 'Second view swaps in short text.' ];
		const buttons = [ ...document.querySelectorAll( '#view-switch button' ) ];
		const render = () => { document.getElementById( 'view-body' ).textContent = buttons.map( ( b, i ) => b.getAttribute( 'aria-pressed' ) === 'true' ? copy[ i ] : '' ).join( ' ' ).trim() || 'Nothing pressed yet, placeholder text.'; };
		buttons.forEach( ( button, index ) => button.addEventListener( 'click', () => {
			buttons.forEach( ( b, i ) => b.setAttribute( 'aria-pressed', String( ${ exclusive } ? i === index : ( i === index ? b.getAttribute( 'aria-pressed' ) !== 'true' : b.getAttribute( 'aria-pressed' ) === 'true' ) ) ) );
			render();
		} ) );
		render();
	</script>`;

	it.skipIf( skipBrowser )( 'captures the region of an exclusive aria-pressed segmented control', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, pressedGroupPage( [ true, false ], true ) );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.map( ( state ) => [ state.kind, state.status ] ) ).toEqual( Array( 2 ).fill( [ SELECTABLE_SET_KIND, 'captured' ] ) );
			expect( states.map( ( state ) => state.dialog?.html ) ).toEqual( [
				expect.stringContaining( 'First view body' ),
				expect.stringContaining( 'Second view swaps' ),
			] );
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'keeps independent aria-pressed toggles as a choice group even when a region changes', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, pressedGroupPage( [ false, false ], false ) );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.length ).toBeGreaterThan( 0 );
			expect( states.every( ( state ) => state.kind === 'choice-group' ) ).toBe( true );
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'leaves native summaries and passive link wrappers to their owning controls', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, `<main><div id="links">
				<div style="cursor:pointer"><a href="/one" tabindex="0"><span>Read one</span></a></div>
				<div style="cursor:pointer"><a href="/two" tabindex="0"><span>Read two</span></a></div>
			</div><div id="disclosures">
				<details><summary style="cursor:pointer"><span>Archive</span></summary><p>Archive content</p></details>
				<details><summary style="cursor:pointer"><span>Labels</span></summary><p>Label content</p></details>
			</div><div>Nearby shared content</div></main>
			<script>window.clicks=0;document.addEventListener('click',()=>window.clicks++);</script>` );
			expect( await captureSelectableSetStates( page, { settleMs: 10 } ) ).toEqual( [] );
			expect( await page.evaluate( () => ( window as unknown as { clicks: number } ).clicks ) ).toBe( 0 );
			await page.locator( 'summary' ).first().click();
			expect( await page.locator( 'details' ).first().getAttribute( 'open' ) ).not.toBeNull();
			await page.getByRole( 'link', { name: 'Read one' } ).click();
			expect( page.url() ).toBe( `${ ORIGIN }/one` );
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'retains semantic and mixed-content pickers that contain navigation links', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.setContent( `<div id="layout"><div id="picker">
				<div id="a" role="tab" style="cursor:pointer"><a href="/a">Alpha</a></div>
				<div id="b" role="tab" style="cursor:pointer"><a href="/b">Beta</a></div>
			</div><div id="panel">Choose a region for detailed information.</div></div><script>
				const copy={a:'Alpha region / Production / A climate-controlled room with a 18/6 light cycle.',b:'Beta region / Storage / Cold room held at 4C for finished goods.'};
				document.querySelectorAll('#picker > div').forEach(el=>el.addEventListener('click',()=>document.getElementById('panel').textContent=copy[el.id]));
			</script>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.filter( state => state.status === 'captured' ).map( state => state.trigger.id ) ).toEqual( [ 'a', 'b' ] );
			await page.setContent( PICKER_PAGE.replace( 'Zone 1</div>', 'Zone 1 <a href="/guide">Guide</a></div>' ) );
			const mixed = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( mixed.filter( state => state.status === 'captured' ) ).toHaveLength( 3 );
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'does not drive pointer descendants of popup and disclosure controls', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.setContent( `<!doctype html><html><body>
				<div id="controls">
					<button aria-haspopup="true" style="cursor:pointer"><div>Share one</div></button>
					<button aria-haspopup="true" style="cursor:pointer"><div>Share two</div></button>
					<button aria-expanded="false" aria-controls="answer" style="cursor:pointer"><div>Question one</div></button>
					<button aria-expanded="false" aria-controls="answer" style="cursor:pointer"><div>Question two</div></button>
				</div>
				<div id="answer" role="region">Answer</div>
				<div id="panel">Nearby content</div>
				<script>window.clicks = 0; document.querySelectorAll('button').forEach(b => b.onclick = () => window.clicks++);</script>
			</body></html>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states ).toEqual( [] );
			expect( await page.evaluate( () => ( window as unknown as { clicks: number } ).clicks ) ).toBe( 0 );
		} finally {
			await page.close();
		}
	} );

	it.skipIf( skipBrowser )( 'captures class-toggled pre-rendered tab panels as a shared region', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, `<style>.hidden{display:none}</style><main>
				<div id="tabs"><button type="button" onclick="show(0)">One</button><button type="button" onclick="show(1)">Two</button><button type="button" onclick="show(2)">Three</button></div>
				<div id="panels"><div>First panel with a long enough body of text to count as content.</div><div class="hidden">Second panel, different words and a different length entirely here.</div><div class="hidden">Third panel.</div></div>
				<script>function show(i){[...document.querySelectorAll('#panels>div')].forEach((p,j)=>p.classList.toggle('hidden',j!==i));}</script>
			</main>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.map( state => [ state.kind, state.status ] ) ).toEqual( Array( 3 ).fill( [ SELECTABLE_SET_KIND, 'captured' ] ) );
			expect( states.map( state => state.dialog?.selector ) ).toEqual( Array( 3 ).fill( '#panels' ) );
			expect( states.map( state => state.dialog?.html ) ).toEqual( [
				expect.stringContaining( 'First panel' ),
				expect.stringContaining( 'Second panel' ),
				expect.stringContaining( 'Third panel' ),
			] );
		} finally { await page.close(); }
	} );

	it.skipIf( skipBrowser )( 'captures hidden-attribute-toggled pre-rendered panels as a shared region', async ({ newPage }) => {
		const page = await newPage();
		try {
			await serve( page, `<main>
				<div id="tabs"><button type="button" onclick="show(0)">One</button><button type="button" onclick="show(1)">Two</button><button type="button" onclick="show(2)">Three</button></div>
				<div id="panels"><div>First panel with a long enough body of text to count as content.</div><div hidden>Second panel, different words and a different length entirely here.</div><div hidden>Third panel.</div></div>
				<script>function show(i){[...document.querySelectorAll('#panels>div')].forEach((p,j)=>{p.hidden=j!==i;});}</script>
			</main>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.map( state => [ state.kind, state.status ] ) ).toEqual( Array( 3 ).fill( [ SELECTABLE_SET_KIND, 'captured' ] ) );
			expect( states.map( state => state.dialog?.selector ) ).toEqual( Array( 3 ).fill( '#panels' ) );
		} finally { await page.close(); }
	} );

	it.skipIf( skipBrowser )( 'ignores rendered whitespace when ranking pre-rendered panel regions', async ({ newPage }) => {
		const page = await newPage();
		try {
			// #layout only reflows the same words between paragraphs and one line, so its
			// innerText gains newline runs but no content; #panels changes content.
			await serve( page, `<main>
				<div id="tabs"><button type="button" onclick="show(0)">One</button><button type="button" onclick="show(1)">Two</button><button type="button" onclick="show(2)">Three</button></div>
				<div id="panels"><div>First panel with a long enough body of text to count as content.</div><div hidden>Second panel, different words and a different length entirely here.</div><div hidden>Third panel.</div></div>
				<section id="layout"></section>
				<script>
					const words = Array( 120 ).fill( 'w' );
					function show(i){
						[...document.querySelectorAll('#panels>div')].forEach((p,j)=>{p.hidden=j!==i;});
						document.getElementById('layout').innerHTML = i === 1 ? words.map(w=>'<p>'+w+'</p>').join('') : '<p>'+words.join(' ')+'</p>';
					}
					show(0);
				</script>
			</main>` );
			const states = await captureSelectableSetStates( page, { settleMs: 10 } );
			expect( states.map( state => [ state.kind, state.status ] ) ).toEqual( Array( 3 ).fill( [ SELECTABLE_SET_KIND, 'captured' ] ) );
			expect( states.map( state => state.dialog?.selector ) ).toEqual( Array( 3 ).fill( '#panels' ) );
		} finally { await page.close(); }
	} );

	it.skipIf( skipBrowser )(
		'captures distinct shared-region content for each member',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( PICKER_PAGE );
				const states = await captureSelectableSetStates( page );
				expect( states ).toHaveLength( 3 );
				expect( states.every( ( state ) => state.kind === SELECTABLE_SET_KIND ) ).toBe( true );
				expect( states.every( ( state ) => state.status === 'captured' ) ).toBe( true );
				expect( states.map( ( state ) => state.trigger.id ) ).toEqual( [ 'z1', 'z2', 'z3' ] );
				expect( states.map( ( state ) => state.set ) ).toEqual( [
					{ selector: '#picker', size: 3, index: 0 },
					{ selector: '#picker', size: 3, index: 1 },
					{ selector: '#picker', size: 3, index: 2 },
				] );
				expect( states[ 0 ].dialog?.id ).toBe( 'panel' );
				expect( states[ 0 ].dialog?.html ).toContain( 'Zone 1 / Production' );
				expect( states[ 1 ].dialog?.html ).toContain( 'Zone 2 / Processing' );
				expect( states[ 2 ].dialog?.html ).toContain( 'Zone 3 / Storage' );
				expect( await page.locator( '#panel' ).textContent() ).toBe(
					'Select a zone to view details.'
				);
				expect(
					await page.locator( '[data-lib-selectable-region],[data-lib-selectable-member]' ).count()
				).toBe( 0 );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	const pickerOf = ( count: number, delayMs: number ) => `<!doctype html><html><body>
		<div id="layout">
			<div id="picker">${ Array.from( { length: count }, ( _, index ) => `<div id="m${ index }" style="cursor:pointer">Member ${ index }</div>` ).join( '' ) }</div>
			<div id="panel">Select a member to view details.</div>
		</div>
		<script>
			document.querySelectorAll('#picker > *').forEach((member, index) => {
				member.addEventListener('click', () => {
					const panel = document.getElementById('panel');
					panel.setAttribute('aria-busy', 'true');
					const show = () => { panel.removeAttribute('aria-busy'); panel.textContent = 'Member ' + index + ' details: ' + 'neutral copy '.repeat(index + 2); };
					${ delayMs ? `setTimeout(show, ${ delayMs });` : 'show();' }
				});
			});
		</script>
	</body></html>`;

	it.skipIf( skipBrowser )(
		'settles each activation once the document is quiet instead of a fixed window',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( pickerOf( 12, 0 ) );
				const started = performance.now();
				const states = await captureSelectableSetStates( page );
				const elapsed = performance.now() - started;
				console.info( JSON.stringify( { fixture: 'quiet-settle-picker', members: 12, elapsedMs: Math.round( elapsed ) } ) );
				expect( states.filter( ( state ) => state.status === 'captured' ) ).toHaveLength( 12 );
				expect( states[ 11 ].dialog?.html ).toContain( 'Member 11 details' );
				// Twelve fixed 500 ms windows plus probes and restores exceed this bound.
				expect( elapsed ).toBeLessThan( 4_000 );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'still captures a region that updates after an immediate selection mutation',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( pickerOf( 4, 400 ) );
				const states = await captureSelectableSetStates( page );
				expect( states.filter( ( state ) => state.status === 'captured' ) ).toHaveLength( 4 );
				states.forEach( ( state, index ) => expect( state.dialog?.html ).toContain( `Member ${ index } details` ) );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'orders states deterministically across repeated captures',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( PICKER_PAGE );
				const first = await captureSelectableSetStates( page );
				const second = await captureSelectableSetStates( page );
				expect( first ).toEqual( second );
				expect( first.map( ( state ) => state.trigger.id ) ).toEqual( [ 'z1', 'z2', 'z3' ] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'bounds the number of members driven',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div id="layout">
						<div id="picker"></div>
						<div id="panel">idle</div>
					</div>
					<script>
						window.clicks = [];
						const picker = document.getElementById('picker');
						const panel = document.getElementById('panel');
						for (let index = 0; index < 10; index++) {
							const zone = document.createElement('div');
							zone.id = 'z' + index;
							zone.style.cursor = 'pointer';
							zone.textContent = 'Zone ' + index;
							zone.addEventListener('click', () => {
								window.clicks.push(zone.id);
								panel.textContent = 'Details for zone ' + index + ' with unique copy.';
							});
							picker.append(zone);
						}
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page, { maxMembers: 3 } );
				const clicks = await page.evaluate(
					() => ( window as typeof window & { clicks: string[] } ).clicks
				);
				expect( states ).toHaveLength( 3 );
				expect( states.every( ( state ) => state.status === 'captured' ) ).toBe( true );
				expect( states.map( ( state ) => state.trigger.id ) ).toEqual( [ 'z0', 'z1', 'z2' ] );
				expect( states[ 0 ].set ).toEqual( { selector: '#picker', size: 10, index: 0 } );
				expect( new Set( clicks ).has( 'z9' ) ).toBe( false );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'does not drive a recognised set once the time budget is spent',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div role="tablist">
						<button type="button" role="tab" id="t1">One</button>
						<button type="button" role="tab" id="t2">Two</button>
					</div>
					<div role="tabpanel" id="panel">Static panel</div>
					<script>
						window.clicks = 0;
						document.querySelectorAll('[role="tab"]').forEach((tab) => {
							tab.addEventListener('click', () => { window.clicks++; });
						});
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page, { maxDriveMs: 0 } );
				expect( states ).toHaveLength( 1 );
				expect( states[ 0 ] ).toMatchObject( {
					status: 'no-dialog',
					kind: SELECTABLE_SET_KIND,
					trigger: { id: 't1' },
				} );
				expect( await page.evaluate( () => ( window as typeof window & { clicks: number } ).clicks ) ).toBe(
					0
				);
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'records click-failed when a recognised member cannot be driven',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div id="layout">
						<div id="picker">
							<div id="z1" style="cursor:pointer">Zone 1</div>
							<div id="z2" style="cursor:pointer">Zone 2</div>
							<div id="z3" style="cursor:pointer">Zone 3</div>
						</div>
						<div id="panel">idle</div>
					</div>
					<script>
						const nativeClick = HTMLElement.prototype.click;
						HTMLElement.prototype.click = function () {
							if (this.id === 'z3') throw new Error('native click blocked');
							return nativeClick.call(this);
						};
						const details = { z1: 'First zone copy that is long enough.', z2: 'Second zone copy that is long enough.', z3: 'Third zone copy that is long enough.' };
						document.querySelectorAll('#picker > *').forEach((zone) => {
							zone.addEventListener('click', () => {
								document.getElementById('panel').textContent = details[zone.id];
							});
						});
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page );
				expect( states.map( ( state ) => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'z1', 'captured' ],
					[ 'z2', 'captured' ],
					[ 'z3', 'click-failed' ],
				] );
				expect( states[ 2 ].error ).toMatch( /native click blocked/ );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'records no-dialog when a recognised set does not mutate a shared region',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div role="tablist">
						<button type="button" role="tab" id="t1">One</button>
						<button type="button" role="tab" id="t2">Two</button>
						<button type="button" role="tab" id="t3">Three</button>
					</div>
					<div role="tabpanel" id="panel">Static panel that never changes.</div>
				</body></html>` );
				const states = await captureSelectableSetStates( page );
				expect( states ).toHaveLength( 1 );
				expect( states[ 0 ] ).toMatchObject( {
					status: 'no-dialog',
					kind: SELECTABLE_SET_KIND,
					trigger: { id: 't1', role: 'tab' },
					set: { size: 3, index: 0 },
				} );
				expect( states[ 0 ].dialog ).toBeUndefined();
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'does not treat a list of navigation links as a selectable set',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<main>
						<div id="links">
							<a href="/one">One</a>
							<a href="/two">Two</a>
							<a href="/three">Three</a>
						</div>
						<div id="panel">Nearby copy that should not be attributed to the links.</div>
					</main>
				</body></html>` );
				expect( await captureSelectableSetStates( page ) ).toEqual( [] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'records no-dialog for a member that does not change the confirmed region',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div id="layout">
						<div id="picker">
							<div id="z1" style="cursor:pointer">Zone 1</div>
							<div id="z2" style="cursor:pointer">Zone 2</div>
							<div id="z3" style="cursor:pointer">Zone 3</div>
						</div>
						<div id="panel">idle</div>
					</div>
					<script>
						document.getElementById('z1').addEventListener('click', () => {
							document.getElementById('panel').textContent = 'First zone copy that is long enough.';
						});
						document.getElementById('z2').addEventListener('click', () => {
							document.getElementById('panel').textContent = 'Second zone copy that is long enough.';
						});
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page );
				expect( states.map( ( state ) => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'z1', 'captured' ],
					[ 'z2', 'captured' ],
					[ 'z3', 'no-dialog' ],
				] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'picks the shared region with the largest content range, not the first small mutation',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div id="layout">
						<div id="picker">
							<div id="z1" style="cursor:pointer">Zone 1</div>
							<div id="z2" style="cursor:pointer">Zone 2</div>
							<div id="z3" style="cursor:pointer">Zone 3</div>
						</div>
						<div id="status">Click a zone</div>
						<div id="panel">Select a zone to view details.</div>
					</div>
					<script>
						const details = {
							z1: 'Zone 1 / Production / A climate-controlled room with a 18/6 light cycle.',
							z2: 'Zone 2 / Processing / Packaging line with humidity held at 45-55 percent RH.',
							z3: 'Zone 3 / Storage / Cold room held at 4C for finished goods.',
						};
						document.querySelectorAll('#picker > *').forEach((zone) => {
							zone.addEventListener('click', () => {
								document.getElementById('status').textContent = 'Clear Selection';
								if (zone.id !== 'z1') {
									document.getElementById('panel').textContent = details[zone.id];
								}
							});
						});
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page );
				expect( states.map( ( state ) => [ state.trigger.id, state.status, state.dialog?.id ] ) ).toEqual( [
					[ 'z1', 'no-dialog', undefined ],
					[ 'z2', 'captured', 'panel' ],
					[ 'z3', 'captured', 'panel' ],
				] );
				expect( states[ 1 ].dialog?.html ).toContain( 'Zone 2 / Processing' );
				expect( states[ 2 ].dialog?.html ).toContain( 'Zone 3 / Storage' );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'captures pointer-only SVG zones that have no role or tabindex',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div id="layout">
						<svg id="map" viewBox="0 0 90 30" width="180" height="60">
							<g id="z1" style="cursor:pointer"><title>FR1</title><rect width="30" height="30" fill="#ccc"/></g>
							<g id="z2" style="cursor:pointer"><title>FR2</title><rect x="30" width="30" height="30" fill="#bbb"/></g>
							<g id="z3" style="cursor:pointer"><title>FR3</title><rect x="60" width="30" height="30" fill="#aaa"/></g>
						</svg>
						<div id="panel">Select a zone to view details.</div>
					</div>
					<script>
						const details = {
							z1: 'Flower Room 1 / Production / Operational / ZONE DESCRIPTION / LIGHT CYCLE 18/6.',
							z2: 'Flower Room 2 / Production / Operational / ZONE DESCRIPTION / CO2 SETPOINT 1200.',
							z3: 'Flower Room 3 / Production / Operational / ZONE DESCRIPTION / HUMIDITY 45-55.',
						};
						document.querySelectorAll('#map > g').forEach((zone) => {
							zone.addEventListener('click', () => {
								document.getElementById('panel').textContent = details[zone.id];
							});
						});
					</script>
				</body></html>` );
				expect(
					await page.evaluate( () => typeof ( document.getElementById( 'z1' ) as HTMLElement ).click )
				).toBe( 'undefined' );
				const states = await captureSelectableSetStates( page );
				expect( states ).toHaveLength( 3 );
				expect( states.every( ( state ) => state.status === 'captured' ) ).toBe( true );
				expect( states.map( ( state ) => state.trigger.id ) ).toEqual( [ 'z1', 'z2', 'z3' ] );
				expect( states[ 0 ].set ).toEqual( { selector: '#map', size: 3, index: 0 } );
				expect( states[ 0 ].dialog?.html ).toContain( 'Flower Room 1 / Production' );
				expect( states[ 1 ].dialog?.html ).toContain( 'Flower Room 2 / Production' );
				expect( states[ 2 ].dialog?.html ).toContain( 'Flower Room 3 / Production' );
				expect( await page.locator( '#panel' ).textContent() ).toBe(
					'Select a zone to view details.'
				);
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'captures sibling filter chips that drive a shared card grid',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<div id="layout">
						<div id="chips">
							<button type="button" id="all" class="chip on">All</button>
							<button type="button" id="sativa" class="chip">Sativa</button>
							<button type="button" id="indica" class="chip">Indica</button>
						</div>
						<div id="grid">
							<article data-type="sativa">Sativa Orangutan unique copy for the grid.</article>
							<article data-type="sativa">Sativa Sunrise unique copy for the grid.</article>
							<article data-type="indica">Indica Wedding unique copy for the grid.</article>
						</div>
					</div>
					<script>
						const chips = [...document.querySelectorAll('#chips button')];
						const grid = document.getElementById('grid');
						const cards = [...document.querySelectorAll('#grid article')].map((card) => card.cloneNode(true));
						chips.forEach((chip) => {
							chip.addEventListener('click', () => {
								chips.forEach((other) => { other.className = other === chip ? 'chip on' : 'chip'; });
								grid.replaceChildren(
									...cards
										.filter((card) => chip.id === 'all' || card.dataset.type === chip.id)
										.map((card) => card.cloneNode(true))
								);
							});
						});
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page );
				expect( states.map( ( state ) => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'all', 'captured' ],
					[ 'sativa', 'captured' ],
					[ 'indica', 'captured' ],
				] );
				expect( states[ 0 ].set ).toEqual( { selector: '#chips', size: 3, index: 0 } );
				expect( states[ 0 ].dialog?.id ).toBe( 'grid' );
				expect( states[ 1 ].dialog?.html ).toContain( 'Sativa Orangutan' );
				expect( states[ 1 ].dialog?.html ).not.toContain( 'Indica Wedding' );
				expect( states[ 2 ].dialog?.html ).toContain( 'Indica Wedding' );
				expect( states[ 2 ].dialog?.html ).not.toContain( 'Sativa Orangutan' );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'captures icon-only choice transitions that mutate styles inside their labeled group',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( ICON_CHOICE_PAGE );
				const states = await captureSelectableSetStates( page );
				expect( states ).toHaveLength( 5 );
				expect( states.every( ( state ) => state.kind === 'choice-group' && state.status === 'captured' ) ).toBe( true );
				expect( states.map( ( state ) => state.choiceGroup?.transition.selectedIndex ) ).toEqual( [ 0, 1, 2, 3, 4 ] );
				expect( states[ 0 ].choiceGroup ).toMatchObject( {
					group: { id: 'rating-choices', label: 'Rating', labelSelector: '#rating-label', formSelector: '#feedback' },
					choices: [ { index: 0, value: null }, { index: 1, value: null }, { index: 2, value: null }, { index: 3, value: null }, { index: 4, value: null } ],
				} );
				expect( states[ 0 ].choiceGroup?.transition.html ).toContain( 'fill: none' );
				expect( states[ 1 ].choiceGroup?.transition.html ).toContain( 'data-star="1"' );
				expect( await page.evaluate( () => ( window as typeof window & { submits: number } ).submits ) ).toBe( 0 );
				expect( await page.locator( '#rating-choices svg' ).evaluateAll( ( svgs ) => svgs.map( ( svg ) => svg.style.fill ) ) ).toEqual(
					[ 'rgb(251, 191, 36)', 'rgb(251, 191, 36)', 'rgb(251, 191, 36)', 'rgb(251, 191, 36)', 'rgb(251, 191, 36)' ]
				);
				await page.locator( '#rating-choices button' ).first().click();
				expect( await page.locator( '#rating-choices svg' ).evaluateAll( ( svgs ) => svgs.map( ( svg ) => svg.style.fill ) ) ).toEqual(
					[ 'rgb(251, 191, 36)', 'none', 'none', 'none', 'none' ]
				);
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'keeps independent toggles explicit and restores them through source actions',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( INDEPENDENT_TOGGLE_PAGE );
				const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 10_000 } );
				expect( states ).toHaveLength( 3 );
				expect( states.every( ( state ) => state.kind === 'choice-group' && state.choiceGroup?.replay === 'unsupported' ) ).toBe( true );
				expect( states.every( ( state ) => state.choiceGroup?.restoration === 'verified' ) ).toBe( true );
				expect( states.every( ( state ) => state.choiceGroup?.coverage === 'complete' ) ).toBe( true );
				expect( states.map( ( state ) => state.choiceGroup?.transition.selected ) ).toEqual( [
					[ true, false, false ],
					[ false, true, false ],
					[ false, false, true ],
				] );
				await page.locator( '#toggles button' ).first().click();
				expect( await page.locator( '#toggles button' ).evaluateAll( ( buttons ) => buttons.map( ( button ) => button.getAttribute( 'aria-pressed' ) ) ) ).toEqual( [ 'true', 'false', 'false' ] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'restores closure-backed activation-determined choices through the source lifecycle',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( CLOSURE_ABSOLUTE_PAGE );
				const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 10_000 } );
				expect( states ).toHaveLength( 3 );
				expect( states.every( ( state ) => state.choiceGroup?.replay === 'activation-determined' ) ).toBe( true );
				expect( states.every( ( state ) => state.choiceGroup?.restoration === 'verified' ) ).toBe( true );
				expect( states.every( ( state ) => state.choiceGroup?.coverage === 'complete' ) ).toBe( true );
				expect( await page.evaluate( () => ( window as typeof window & { choiceState: number } ).choiceState ) ).toBe( 0 );
				await page.locator( '#absolute button' ).nth( 2 ).click();
				expect( await page.evaluate( () => ( window as typeof window & { choiceState: number } ).choiceState ) ).toBe( 2 );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'waits for delayed thumbnail selection before verifying choice replay and restoration',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body>
					<section>
						<div id="thumbnails">
							<button type="button" class="selected">Front</button>
							<button type="button" class="">Back</button>
							<button type="button" class="">Side</button>
						</div>
						<figure><img alt="Front" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"><figcaption>Front</figcaption></figure>
					</section>
					<script>
						document.querySelectorAll('#thumbnails button').forEach((button) => button.addEventListener('click', () => {
							setTimeout(() => {
								document.querySelectorAll('#thumbnails button').forEach((item) => { item.className = item === button ? 'selected' : ''; });
								document.querySelector('figure img').alt = button.textContent;
								document.querySelector('figure img').src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7#' + button.textContent;
								document.querySelector('figcaption').textContent = button.textContent;
							}, 800);
						}));
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 25_000 } );
				expect( states ).toHaveLength( 3 );
				for ( const state of states ) {
					expect( state ).toMatchObject( {
						kind: 'choice-group',
						choiceGroup: { replay: 'activation-determined', restoration: 'verified', coverage: 'complete' },
					} );
				}
				expect( await page.locator( '#thumbnails .selected' ).innerText() ).toBe( 'Front' );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'stops re-driving a choice group once a full pass proved no activation restores it',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				// Each poster becomes a player on first activation and never returns.
				await page.setContent( `<!doctype html><html><body>
					<div id="posters">
						<button type="button" aria-label="Play one">One</button>
						<button type="button" aria-label="Play two">Two</button>
						<button type="button" aria-label="Play three">Three</button>
						<button type="button" aria-label="Play four">Four</button>
					</div>
					<script>
						window.activations = 0;
						document.querySelectorAll('#posters button').forEach((button) => button.addEventListener('click', () => {
							window.activations++;
							button.setAttribute('data-playing', 'true');
						}));
					</script>
				</body></html>` );
				const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 10_000 } );
				expect( states ).toHaveLength( 1 );
				expect( states[ 0 ] ).toMatchObject( {
					status: 'captured',
					kind: 'choice-group',
					choiceGroup: {
						transition: { selectedIndex: 0 },
						replay: 'unsupported',
						replayReason: 'source actions did not restore the initial choice state',
						restoration: 'unverified',
						coverage: 'partial',
					},
				} );
				// One probe, then one exhaustive restore pass over the four members.
				expect( await page.evaluate( () => ( window as typeof window & { activations: number } ).activations ) ).toBe( 5 );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'does not probe embedded frames as selectable members',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( `<!doctype html><html><body><main><section>
					<div id="embeds">
						<div><iframe title="Clip one" srcdoc="<p>one</p>" style="width:320px;height:180px"></iframe></div>
						<div><iframe title="Clip two" srcdoc="<p>two</p>" style="width:320px;height:180px"></iframe></div>
						<div><iframe title="Clip three" srcdoc="<p>three</p>" style="width:320px;height:180px"></iframe></div>
					</div>
					<p id="caption">Captions for the embedded clips.</p>
				</section></main></body></html>` );
				const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 10_000 } );
				expect( states ).toEqual( [] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'rejects replay for a history-dependent group instead of exporting a wrong transition',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await page.setContent( HISTORY_DEPENDENT_PAGE );
				const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 10_000 } );
				expect( states ).toHaveLength( 1 );
				expect( states[ 0 ] ).toMatchObject( {
					status: 'captured',
					kind: 'choice-group',
					choiceGroup: {
						replay: 'unsupported',
						restoration: 'unverified',
						coverage: 'partial',
					},
				} );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )( 'records controls that scroll a row to one of its children and wires every viewport copy', async ({ newPage }) => {
		const mark = "[...dots.children].forEach((dot, k) => dot.setAttribute('aria-current', String(k === Math.round(row.scrollLeft / row.clientWidth))));";
		const gallery = ( row = '' ) => `<div class="gallery"><div class="row" style="display:flex;overflow-x:auto;width:300px;${ row }">${
			[ 'Red', 'Green', 'Blue' ].map( name => `<figure style="flex:0 0 100%;margin:0;height:100px">${ name }</figure>` ).join( '' )
		}</div><div class="dots">${ [ 1, 2, 3 ].map( n => `<button type="button" aria-label="Photo ${ n }" style="width:24px;height:24px"></button>` ).join( '' ) }</div></div>`;
		const scripted = ( script: string ) => `<script>{ const row = document.querySelector('.row'), dots = document.querySelector('.dots');${ script } }</script>`;
		const go = "[...dots.children].forEach((dot, k) => dot.onclick = () => row.scrollTo({ left: k * row.clientWidth, behavior: 'smooth' }));";
		const cases: Array< [ string, string, string, number[] | undefined ] > = [
			[ 'current state follows the scroll', gallery(), `${ go }row.onscroll = () => { ${ mark } };${ mark }`, [ 0, 1, 2 ] ],
			[ 'scrolling is the only effect', gallery(), go, [ 0, 1, 2 ] ],
			[ 'the step leaves out the gap', gallery( 'gap:8px;' ), go, [ 0, 1, 2 ] ],
			[ 'the row never moves', gallery(), `${ mark }[...dots.children].forEach((dot, k) => dot.onclick = () => [...dots.children].forEach((other, i) => other.setAttribute('aria-current', String(i === k))));`, undefined ],
		];
		const page = await newPage( { viewport: { width: 800, height: 600 } } );
		for ( const [ name, markup, script, children ] of cases ) {
			await page.setContent( `<!doctype html><html><body><main>${ markup }</main>${ scripted( script ) }</body></html>` );
			// Longer than the frames a smooth scroll takes to start.
			const states = await captureSelectableSetStates( page, { settleMs: 200, maxDriveMs: 15_000 } );
			expect( states.map( state => state.choiceGroup?.replay ), name ).toEqual( Array( 3 ).fill( 'activation-determined' ) );
			expect( states.map( state => state.choiceGroup?.scroller?.children ), name ).toEqual( Array( 3 ).fill( children ) );
			expect( await page.locator( '.row' ).evaluate( row => row.scrollLeft ), name ).toBe( 0 );

			// Viewports whose galleries did not pair ship one copy each; only the phone copy keeps its capture address.
			const address = 'data-blocks-engine-capture-source-selector';
			const exported = `<html><head></head><body><main>${ markup.replace( 'class="gallery"', 'class="gallery data-blocks-engine-capture-desktop-only"' ) }${ markup
				.replace( 'class="gallery"', 'class="gallery data-blocks-engine-capture-mobile-only"' )
				.replace( 'class="row"', `class="row" ${ address }="body > main > div > div:nth-of-type(1)"` )
				.replace( 'class="dots"', `class="dots" ${ address }="body > main > div > div:nth-of-type(2)"` ) }</main></body></html>`;
			await page.setContent( wireCapturedDialogs( exported, states ) );
			expect( await page.locator( '.dots[data-blocks-engine-capture-choice-group="0"]' ).count(), name ).toBe( 2 );
			expect( await page.locator( '.row[data-blocks-engine-capture-choice-scroller="0"]' ).count(), name ).toBe( children ? 2 : 0 );
			const runtime = await page.locator( 'script[data-blocks-engine-capture-choice-runtime]' ).textContent();
			expect( runtime!.includes( '"scrollChildren":[0,1,2]' ), name ).toBe( children !== undefined );
		}
	}, 90_000 );

	it.skipIf( skipBrowser )( 'records the elements outside a choice group that its choices hide, show or relabel', async ({ newPage }) => {
		const form = `<form><div class="modes"><button type="button" class="mode on">Visit</button><button type="button" class="mode">Deliver</button></div><label class="address" hidden>Address<input name="address"></label><button type="submit" class="send">Book</button><output class="count">0</output></form>`;
		const cases: Array< [ string, string, Array< { tag: string; hidden?: boolean[]; text?: string[] } > | undefined ] > = [
			[ 'a hidden field and a relabelled button', "document.querySelector('.address').hidden = index === 0; document.querySelector('.send').textContent = index ? 'Send it' : 'Book';", [ { tag: 'label', hidden: [ true, false ] }, { tag: 'button', text: [ 'Book', 'Send it' ] } ] ],
			[ 'text that depends on more than the choice', "document.querySelector('.count').textContent = ++count;", undefined ],
			[ 'only the group changes', '', undefined ],
		];
		const page = await newPage( { viewport: { width: 800, height: 600 } } );
		for ( const [ name, script, effects ] of cases ) {
			await page.setContent( `<!doctype html><html><body><main>${ form }</main><script>{ let count = 0; const modes = [...document.querySelectorAll('.mode')]; modes.forEach((mode, index) => mode.onclick = () => { modes.forEach(item => item.classList.toggle('on', item === mode)); ${ script } }); }</script></body></html>` );
			const states = await captureSelectableSetStates( page, { settleMs: 200, maxDriveMs: 15_000 } );
			expect( states.map( state => state.choiceGroup?.replay ), name ).toEqual( Array( 2 ).fill( 'activation-determined' ) );
			expect( states.map( state => state.choiceGroup?.effects?.map( ( { selector: _, ...effect } ) => effect ) ), name ).toEqual( Array( 2 ).fill( effects ) );
			expect( await page.locator( '.address' ).isHidden(), name ).toBe( true );

			await page.setContent( wireCapturedDialogs( `<html><head></head><body><main>${ form }</main></body></html>`, states ) );
			const wired = await page.locator( '[data-blocks-engine-capture-choice-effect]' ).evaluateAll( nodes => nodes.map( node =>
				[ node.className, JSON.parse( node.getAttribute( 'data-blocks-engine-capture-choice-effect' )! ) ] ) );
			expect( wired, name ).toEqual( effects ? [ [ 'address', { group: 0, hidden: [ true, false ] } ], [ 'send', { group: 0, text: [ 'Book', 'Send it' ] } ] ] : [] );
		}
	}, 60_000 );

	it.skipIf( skipBrowser )(
		'records no-dialog with a reason when a weak button set does not mutate a region',
		async ({ newPage }) => {
			// Plain chips get two inert probes; share buttons stop after the first one opens a window, which never opens.
			for ( const [ handler, activations ] of [ [ '', 2 ], [ "window.open('https://share.example/?u=1')", 1 ] ] as const ) {
				const page = await newPage( { viewport: { width: 1200, height: 800 } } );
				try {
					await page.setContent( `<!doctype html><html><body>
						<div id="layout">
							<div id="chips" onclick="window.activations = (window.activations || 0) + 1; ${ handler }">
								<button type="button" id="a">Alpha</button>
								<button type="button" id="b">Beta</button>
								<button type="button" id="c">Gamma</button>
							</div>
							<div id="panel">Static copy that never changes for any chip.</div>
						</div>
					</body></html>` );
					const states = await captureSelectableSetStates( page );
					expect( states ).toHaveLength( 1 );
					expect( states[ 0 ] ).toMatchObject( {
						status: 'no-dialog',
						kind: SELECTABLE_SET_KIND,
						trigger: { id: 'a' },
						set: { size: 3, index: 0 },
						error: 'shared region did not vary',
					} );
					expect( await page.evaluate( () => ( window as unknown as { activations: number } ).activations ) ).toBe( activations );
					expect( page.context().pages() ).toHaveLength( 1 );
				} finally {
					await page.close();
				}
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'does not drive a pointer-cursor tile that a real link wraps',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			const navigations: string[] = [];
			page.on( 'framenavigated', ( frame ) => navigations.push( frame.url() ) );
			try {
				await serve( page, LINK_WRAPPED_CARDS_PAGE );
				expect( await captureSelectableSetStates( page ) ).toEqual( [] );
				expect( navigations ).toEqual( [ `${ ORIGIN }/` ] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'leaves the page and its cleanup evidence intact while driving a set beside link-wrapped cards',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			const navigations: string[] = [];
			page.on( 'framenavigated', ( frame ) => navigations.push( frame.url() ) );
			try {
				await serve( page, CARDS_BESIDE_PICKER_PAGE );
				await applySourceCleanup( page, cleanupPolicy() );
				const states = await captureSelectableSetStates( page );
				expect( states.map( ( state ) => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'z1', 'captured' ],
					[ 'z2', 'captured' ],
					[ 'z3', 'captured' ],
				] );
				expect( navigations ).toEqual( [ `${ ORIGIN }/` ] );
				await expect( readSourceCleanup( page ) ).resolves.toMatchObject( { failures: [] } );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'keeps the page when a member has no href and its own handler follows a link',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			const navigations: string[] = [];
			page.on( 'framenavigated', ( frame ) => navigations.push( frame.url() ) );
			try {
				await serve( page, SCRIPTED_LINK_TILES_PAGE );
				const states = await captureSelectableSetStates( page );
				expect( states ).toEqual( [
					expect.objectContaining( {
						status: 'no-dialog',
						kind: SELECTABLE_SET_KIND,
						set: { selector: '#tiles', size: 3, index: 0 },
						error: 'shared region did not vary',
					} ),
				] );
				expect( navigations ).toEqual( [ `${ ORIGIN }/` ] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'still drives a set whose members change the region through a default action',
		async ({ newPage }) => {
			// Only the follow-through that navigates may be cancelled. A label
			// checking its own radio is a default action too, and here it is the
			// only thing that changes the region.
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await serve( page, LABEL_FILTER_PAGE );
				const states = await captureSelectableSetStates( page );
				expect( states.map( ( state ) => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'f1', 'captured' ],
					[ 'f2', 'captured' ],
					[ 'f3', 'captured' ],
				] );
				expect( states[ 1 ].dialog?.html ).toContain( 'Beta strains' );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'reports a scripted navigation rather than claiming the member was captured',
		async ({ newPage }) => {
			// `location.assign` is not a default action, so no listener can cancel
			// it. What must hold is that the loss is reported: a route that lost its
			// page is evidence of a gap, and silently recording `captured` for a
			// member whose region was never observed would hide one.
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			try {
				await serve( page, SCRIPTED_ASSIGN_TILES_PAGE );
				const states = await captureSelectableSetStates( page );
				expect( states ).toEqual( [
					expect.objectContaining( { status: 'click-failed', kind: SELECTABLE_SET_KIND } ),
				] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )(
		'drives no link-card list and still captures a segmented control beside it',
		async ({ newPage }) => {
			// A post list whose cards follow their title link from script, and tiles
			// whose image and caption are separate pointer parts of one titled card.
			// Activating either goes to a page; neither is a selectable set. Driving
			// them spent the drive budget before the segmented control was reached.
			// Expected wall time: about 3 s.
			const post = ( slug: string ) => `<li class="card" style="cursor:pointer">
				<div class="media" style="height:40px;background:#ddd"></div>
				<h3><a href="/post/${ slug }">Post ${ slug }</a></h3>
				<p>An excerpt for post ${ slug } that runs longer than its title.</p>
			</li>`;
			const tile = ( slug: string ) => `<div class="tile">
				<div class="thumb" style="cursor:pointer;height:40px;background:#ddd"></div>
				<div class="caption" style="cursor:pointer"><h3><a href="/recipe/${ slug }">Recipe ${ slug }</a></h3><p>Recipe ${ slug } excerpt copy.</p></div>
			</div>`;
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			const navigations: string[] = [];
			page.on( 'framenavigated', ( frame ) => navigations.push( frame.url() ) );
			try {
				await serve( page, `<!doctype html><html><body><main>
					<ul id="posts">${ [ 'one', 'two', 'three' ].map( post ).join( '' ) }</ul>
					<div id="tiles">${ [ 'soup', 'salad' ].map( tile ).join( '' ) }</div>
					<section id="pricing">
						<div id="billing">
							<button type="button" id="monthly" aria-pressed="true">Monthly</button>
							<button type="button" id="yearly" aria-pressed="false">Yearly</button>
						</div>
						<div id="price">Monthly plan / 12 euro per month, cancel at any time.</div>
					</section>
				</main><script>
					window.cardClicks = 0;
					document.querySelectorAll('.card, .thumb, .caption').forEach((card) => card.addEventListener('click', (event) => {
						window.cardClicks++;
						if (event.target.closest('a')) return;
						(card.closest('.card, .tile')).querySelector('a').click();
					}));
					const copy = {
						monthly: 'Monthly plan / 12 euro per month, cancel at any time.',
						yearly: 'Yearly plan / 120 euro per year, two months free, billed once annually, with priority support included.',
					};
					document.querySelectorAll('#billing button').forEach((button) => button.addEventListener('click', () => {
						document.querySelectorAll('#billing button').forEach((peer) => peer.setAttribute('aria-pressed', String(peer === button)));
						document.getElementById('price').textContent = copy[button.id];
					}));
				</script></body></html>` );
				const states = await captureSelectableSetStates( page );
				expect( await page.evaluate( () => ( window as unknown as { cardClicks: number } ).cardClicks ) ).toBe( 0 );
				expect( states.filter( ( state ) => ! state.set?.selector.includes( 'billing' ) ) ).toEqual( [] );
				expect( states.map( ( state ) => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'monthly', 'captured' ],
					[ 'yearly', 'captured' ],
				] );
				expect( states[ 1 ].dialog?.html ).toContain( 'Yearly plan' );
				expect( navigations ).toEqual( [ `${ ORIGIN }/` ] );
			} finally {
				await page.close();
			}
		},
		30_000
	);

	it.skipIf( skipBrowser )( 'returns bounded partial evidence for product-like choice-only groups', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.setContent( `<!doctype html><body>${ Array.from( { length: 9 }, ( _, group ) =>
				`<div role="group" aria-label="Product choices ${ group }">${ Array.from( { length: 8 }, ( _, index ) => `<button aria-pressed="${ index === 0 }">Choice ${ index }</button>` ).join( '' ) }</div>` ).join( '' ) }
				<script>document.querySelectorAll('button').forEach(button=>button.onclick=()=>{button.parentElement.querySelectorAll('button').forEach(peer=>peer.setAttribute('aria-pressed',String(peer===button)))})</script>` );
			const started = performance.now();
			const states = await captureSelectableSetStates( page );
			expect( performance.now() - started ).toBeLessThan( 17_000 );
			expect( states.length ).toBeGreaterThan( 0 );
			expect( states.some( state => state.status === 'captured' ) ).toBe( true );
		} finally {
			await page.close();
		}
	}, 30_000 );

	it.skipIf( skipBrowser )( 'bounds entrance scrolling in a tall product detail region', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.setContent( pickerOf( 3, 0 ) );
			await page.evaluate( () => {
				document.querySelector<HTMLElement>( '#panel' )!.style.height = '100000px';
				( window as typeof window & { __dlaEntrances: { stamp(): void } } ).__dlaEntrances = { stamp() {} };
			} );
			const started = performance.now();
			const states = await captureSelectableSetStates( page, { settleMs: 20, maxDriveMs: 1_500 } );
			expect( performance.now() - started ).toBeLessThan( 3_000 );
			expect( states.some( state => state.status === 'captured' ) ).toBe( true );
		} finally {
			await page.close();
		}
	}, 30_000 );

	it( 'exposes explicit drive caps', () => {
		expect( SELECTABLE_SET_LIMITS ).toEqual( {
			maxSets: 3,
			maxMembers: 24,
			maxDriveMs: 15_000,
			maxHtmlBytes: 512 * 1024,
			settleMs: 500,
			quietMs: 150,
			busyMs: 2_500,
			maxCandidateScan: 1_500,
			maxPointerCandidates: 80,
			maxProbeGroups: 9,
		} );
	} );
} );
