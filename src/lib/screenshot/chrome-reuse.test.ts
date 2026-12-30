import { afterAll, beforeAll, describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import { captureScreenshots } from './screenshotter.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { resolveInteractionComponents, type ComponentPage } from '../captured-interactions.js';
import { routeComponents, type CapturedComponent } from './component-states.js';
import { startStaticServer } from '../static-server.js';
import { anchorChromeStates, readChromeLandmarks, retargetCurrentRoute, reuseSharedChrome, rebaseChromeState, selectorFields, summarizeSharedChrome } from './chrome-reuse.js';
import { captureTriggeredDialogs, type CapturedDialogInteraction } from './interaction-capture.js';
import type { ManifestEntry } from './manifest-queue.js';
import type { ScreenshotResult } from './types.js';
import { CAPTURED_INTERACTIONS_SCHEMA } from '../diagnostics/schemas.js';

describe( 'shared chrome selectors', () => {
	const state: CapturedDialogInteraction = {
		status: 'captured',
		trigger: { selector: 'body > div > header > nav > button', tag: 'button', ariaHaspopup: 'menu', dataBindings: { 'data-modal-target': 'body > div > header' } },
		dialog: {
			selector: 'body > div:nth-of-type(1) > header:nth-of-type(1) > nav:nth-of-type(1) > div:nth-of-type(1)', tag: 'div', ariaModal: false, html: '<div>body > div > header</div>', htmlBytes: 1, htmlTruncated: false,
			ancestorState: { status: 'verified', ancestors: [ { selector: 'body', tag: 'body', depth: 4, closed: {}, opened: {} } ], placement: { parentSelector: '#site > header:nth-of-type(1) > nav:nth-of-type(1)', parentDepth: 1, beforeSelector: null, position: 'absolute' } },
		},
	};

	it( 'lists every selector field in a stable order', () => {
		expect( selectorFields( state ).map( field => field.path ) ).toEqual( [
			'trigger.selector', 'dialog.selector', 'dialog.ancestorState.ancestors[0].selector', 'dialog.ancestorState.placement.parentSelector',
		] );
	} );

	it( 'rebases each selector form from one root prefix to another, at combinator boundaries only', () => {
		const rebased = rebaseChromeState( state,
			[ 'body > div > header', 'body > div:nth-of-type(1) > header:nth-of-type(1)', '#site > header:nth-of-type(1)' ],
			[ 'body > header', 'body > header:nth-of-type(1)', 'body > header:nth-of-type(1)' ] );
		expect( rebased.trigger.selector ).toBe( 'body > header > nav > button' );
		expect( rebased.dialog!.selector ).toBe( 'body > header:nth-of-type(1) > nav:nth-of-type(1) > div:nth-of-type(1)' );
		expect( rebased.dialog!.ancestorState!.placement!.parentSelector ).toBe( 'body > header:nth-of-type(1) > nav:nth-of-type(1)' );
		// The document itself, markup and data bindings are not chrome-relative selectors.
		expect( rebased.dialog!.ancestorState!.ancestors[ 0 ]!.selector ).toBe( 'body' );
		expect( rebased.dialog!.html ).toBe( state.dialog!.html );
		expect( rebased.trigger.dataBindings ).toEqual( state.trigger.dataBindings );
		// A longer sibling tag is not under the prefix.
		expect( rebaseChromeState( { selector: 'body > div > headers > a' }, [ 'body > div > header' ], [ 'body > header' ] ).selector ).toBe( 'body > div > headers > a' );
	} );

	it( 'summarizes the probe and the routes that probed in place', () => {
		expect( summarizeSharedChrome( 'https://example.com/', new Map( [ [ 'desktop', { status: 'captured' as const, durationMs: 9, evidence: { url: 'https://example.com/', landmarks: [], states: [], unanchored: 1 } } ] ] ), [
			{ url: 'https://example.com/', profile: 'desktop', chromeReused: true, reason: 'match' },
			{ url: 'https://example.com/b', profile: 'desktop', chromeReused: false, reason: 'differs' },
		] ) ).toEqual( {
			entrypoint: 'https://example.com/',
			profiles: { desktop: { status: 'captured', landmarks: 0, states: 0, captured: 0, unanchored: 1, durationMs: 9 } },
			routes: { checked: 2, reused: 1, probedInPlace: [ { url: 'https://example.com/b', profile: 'desktop', reason: 'differs' } ] },
		} );
	} );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'chrome copies under renamed ids', () => {
	// A builder menu marks the current page's link and styles its item apart.
	const items = ( current?: string, pages = [ 'a', 'b', 'c' ] ) => pages.map( path => `<li class="item${ path === current ? ' on' : '' }" data-selected="${ path === current }"><a href="/${ path }"${ path === current ? ' aria-current="page"' : '' }>${ path }</a></li>` ).join( '' );

	it.each( [
		[ 'unmarks the entrypoint on a route the menu does not list', items( 'a' ), 'z', items() ],
		[ 'refuses a marking it cannot learn from one sibling', items( 'a', [ 'a', 'z' ] ), 'z', null ],
		[ 'keeps a menu that marks no page', items(), 'b', items() ],
		[ 'keeps the marking on the page it was probed on', items( 'a' ), 'a', items( 'a' ) ],
	] )( '%s', ( _label, html, route, expected ) => {
		expect( retargetCurrentRoute( html, 'https://fixture/a', `https://fixture/${ route }/` ) ).toBe( expected );
	} );

	// Some builders put aria-current on the list item that wraps the link. A
	// submenu's items rest in their own class, so they are no peers of the top level.
	const marked = ( current?: string ) => {
		const entry = ( path: string, level: string, submenu = '' ) => `<li class="item ${ level }${ path === current ? ' on" aria-current="page' : '' }"><div><a href="/${ path }">${ path }</a></div>${ submenu }</li>`;
		return `<ul>${ [ 'a', 'b', 'c' ].map( path => entry( path, 'top' ) ).join( '' ) }${ entry( 'd', 'top', `<ul>${ [ 'e', 'f', 'g' ].map( path => entry( path, 'sub' ) ).join( '' ) }</ul>` ) }</ul>`;
	};

	it.each( [
		[ 'moves it to the route\'s item', 'a', 'b', marked( 'b' ) ],
		[ 'removes it on a route the menu does not list', 'a', 'z', marked() ],
		[ 'moves it between items of one submenu', 'e', 'f', marked( 'f' ) ],
		[ 'keeps it on the page it was probed on', 'a', 'a', marked( 'a' ) ],
		[ 'refuses an item that rests in another look', 'a', 'e', null ],
		[ 'refuses a submenu parent as the target', 'a', 'd', null ],
		[ 'refuses to move it off a submenu parent', 'd', 'b', null ],
		[ 'keeps a submenu parent marked on its own page', 'd', 'd', marked( 'd' ) ],
	] )( 'a marking on the list item: %s', ( _label, from, route, expected ) => {
		expect( retargetCurrentRoute( marked( from ), `https://fixture/${ from }`, `https://fixture/${ route }` ) ).toBe( expected );
	} );

	// One browser pass (~1 s): count actual style reads, not elapsed time.
	it( 'reads styles only for structural candidates, once per root, and still rejects different paint', async ({ newPage }) => {

		{
			const view = await newPage();
			const fixture = ( route: boolean ) => `<style>nav::before{content:"Menu";color:${ route ? 'blue' : 'red' }}</style>
<header><nav><button>Open</button></nav><p>${ route ? 'Route-specific' : 'Home' }</p></header><footer>${ route ? 'Other' : 'Footer' }</footer>`;
			await view.setContent( fixture( false ) );
			const evidence = { url: 'https://fixture/', landmarks: await readChromeLandmarks( view ), states: [], unanchored: 0 };
			await view.setContent( fixture( true ) );
			const calls = await view.evaluateHandle( () => {
				const calls: string[] = [];
				const original = window.getComputedStyle;
				window.getComputedStyle = ( element, pseudo ) => {
					calls.push( `${ element.tagName }${ pseudo ?? '' }` );
					return original.call( window, element, pseudo );
				};
				return calls;
			} );
			const reuse = await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } );
			expect( reuse.decision ).toMatchObject( { chromeReused: false, landmarks: { matched: 0 } } );
			// The nested nav is a structural candidate despite its unmatched parent.
			// Its generated content paints differently, so it cannot be reused.
			// No styles are read for the unmatched header, paragraph or footer,
			// and the nav/button are not read again through their enclosing header.
			expect( await calls.jsonValue() ).toEqual( [ 'NAV', 'NAV::before', 'NAV::after', 'BUTTON', 'BUTTON::before', 'BUTTON::after' ] );
			await calls.dispose();
		}
	} );

	it( 'matches a copy that renders alike under renamed ids and replays its states under the route\'s names', async ({ newPage }) => {

		{
			const view = await newPage();
			// A builder's per-page copy of one header: ids and some classes carry the
			// instance id, and the current-route link is styled apart.
			const fixture = ( id: string, { color = 'red', text = 'Search', current = 'a', portal = true, template = '' } = {} ) => `<style>#${ id }_panel{color:${ color }}.${ id }-box{padding:2px}[aria-current]{color:green}header *{font-family:Arial}${ template }</style>
<header id="${ id }"><a href="/a"${ current === 'a' ? ' aria-current="page"' : '' }>A</a><a href="/b"${ current === 'b' ? ' aria-current="page"' : '' }>B</a>
<button id="${ id }_open" aria-controls="${ id }_panel">${ text }</button><div id="${ id }_panel" class="panel ${ id }-box">Panel</div></header>
<div id="${ id }_r_menu" class="${ id }_r_menu">Menu</div>${ portal ? '<div id="site-panel">Portal</div>' : '' }`;
			const state = ( id: string ): CapturedDialogInteraction => ( {
				status: 'captured',
				trigger: { selector: `#${ id }_open`, tag: 'button', ariaHaspopup: '', dataBindings: {} },
				dialog: { selector: `#${ id }_panel`, tag: 'div', ariaModal: false, html: `<div id="${ id }_panel" class="panel ${ id }-box" aria-labelledby="${ id }_open">Panel</div>`, htmlBytes: 1, htmlTruncated: false, css: `#${ id }_panel.${ id }-box{color:red}#${ id }_panelx{}` },
			} );
			await view.setContent( fixture( 'top-a1' ) );
			const landmarks = await readChromeLandmarks( view );
			const portal: CapturedDialogInteraction = { status: 'no-dialog', trigger: { selector: '#top-a1_open', tag: 'button', ariaHaspopup: '', dataBindings: {} }, dialog: { selector: '#site-panel', tag: 'div', ariaModal: false, html: '', htmlBytes: 0, htmlTruncated: false } };
			// A panel the builder portals out of the header, named after the header's id.
			const menu: CapturedDialogInteraction = { status: 'captured', trigger: { selector: '#top-a1_open', tag: 'button', ariaHaspopup: '', dataBindings: {} }, dialog: { selector: '#top-a1_r_menu', tag: 'div', ariaModal: false, html: `<div id="top-a1_r_menu" class="top-a1_r_menu"><ul>${ items( 'a' ) }</ul></div>`, htmlBytes: 1, htmlTruncated: false } };
			const evidence = { url: 'https://fixture/', landmarks, ...await anchorChromeStates( view, landmarks, [ state( 'top-a1' ), portal, menu ] ) };

			await view.route( 'https://fixture/**', route => route.fulfill( { contentType: 'text/html', body: fixture( 'top-b2', { current: 'b', portal: false } ) } ) );
			await view.goto( 'https://fixture/b' );
			const reuse = await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } );
			// The copy is reused under the route's names, with names built from a
			// renamed id and the menu marking this route as current; a selector
			// naming a node the route lacks (the unrelated body-level portal) still
			// sends its state in place.
			expect( reuse.decision ).toMatchObject( { landmarks: { matched: 1 }, reusedStates: 2, rejectedStates: 1 } );
			expect( reuse.states ).toMatchObject( [ {
				trigger: { selector: '#top-b2_open' },
				dialog: { selector: '#top-b2_panel', html: '<div id="top-b2_panel" class="panel top-b2-box" aria-labelledby="top-b2_open">Panel</div>', css: '#top-b2_panel.top-b2-box{color:red}#top-b2_panelx{}' },
			}, {
				dialog: { selector: '#top-b2_r_menu', html: `<div id="top-b2_r_menu" class="top-b2_r_menu"><ul>${ items( 'b' ) }</ul></div>` },
			} ] );

			// Another template may place the header in its own grid slot and give
			// text-free wrappers its own font stack: what they paint is unchanged.
			await view.setContent( fixture( 'top-b2', { template: 'header{font-family:serif}' } ) );
			expect( ( await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } ) ).decision ).toMatchObject( { chromeReused: true } );
			const inGrid = ( id: string, row: number ) => `<body style="display:grid">${ fixture( id, { template: `header{grid-row:${ row }}` } ) }</body>`;
			await view.setContent( inGrid( 'top-a1', 1 ) );
			const gridLandmarks = await readChromeLandmarks( view );
			const gridEvidence = { url: 'https://fixture/', landmarks: gridLandmarks, ...await anchorChromeStates( view, gridLandmarks, [ state( 'top-a1' ) ] ) };
			await view.setContent( inGrid( 'top-b2', 2 ) );
			expect( ( await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence: gridEvidence } ) ).decision ).toMatchObject( { chromeReused: true, reusedStates: 1 } );

			// Other styling, other text, a font on text, or a reference whose target is gone is other chrome.
			for ( const variant of [ { color: 'blue' }, { text: 'Find' }, { template: 'header a{font-family:serif}' } ] ) {
				await view.setContent( fixture( 'top-b2', variant ) );
				expect( ( await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } ) ).decision, JSON.stringify( variant ) ).toMatchObject( { chromeReused: false } );
			}
			await view.setContent( fixture( 'top-b2' ) );
			await view.locator( 'header div' ).evaluate( node => node.removeAttribute( 'id' ) );
			expect( ( await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } ) ).decision ).toMatchObject( { chromeReused: false } );
		}
	} );

	it( 'carries the panel rules the probed page already held to a route that lacks them', async ( { newPage } ) => {
		const view = await newPage( { viewport: { width: 1280, height: 800 } } );
		// The drawer's rules ship with the page on the route it is probed on
		// (a page that embeds the drawer's component) and arrive only when it
		// opens on every other route.
		const drawerRules = '.drawer { position: fixed; inset: 0px 0px 0px auto; width: 320px; background: rgb(1, 2, 3); }';
		const fixture = ( preloaded: boolean ) => `<style>header{display:flex}${ preloaded ? drawerRules : '' }.unrelated{color:red}</style>
<header><button id="cart" aria-haspopup="dialog">Cart</button></header><main>Body</main>
<script>document.getElementById( 'cart' ).addEventListener( 'click', () => {
	if ( ! [ ...document.styleSheets ].some( sheet => [ ...sheet.cssRules ].some( rule => rule.selectorText === '.drawer' ) ) ) {
		const style = document.createElement( 'style' ); style.textContent = ${ JSON.stringify( drawerRules ) }; document.head.append( style );
	}
	const panel = document.createElement( 'div' ); panel.className = 'drawer'; panel.setAttribute( 'role', 'dialog' ); panel.textContent = 'Your cart';
	document.body.append( panel );
} ); document.addEventListener( 'keydown', event => { if ( event.key === 'Escape' ) document.querySelector( '.drawer' )?.remove(); } );</script>`;
		await view.route( 'https://fixture/**', route => route.fulfill( { contentType: 'text/html', body: fixture( new URL( route.request().url() ).pathname === '/cart' ) } ) );
		await view.goto( 'https://fixture/cart' );
		const landmarks = await readChromeLandmarks( view );
		const report = await captureTriggeredDialogs( view, 'https://fixture/cart' );
		expect( report.states ).toMatchObject( [ { status: 'captured', trigger: { label: 'Cart' } } ] );
		const evidence = { url: 'https://fixture/cart', landmarks, ...await anchorChromeStates( view, landmarks, report.states ) };

		await view.goto( 'https://fixture/shop' );
		const reuse = await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } );
		expect( reuse.decision ).toMatchObject( { chromeReused: true, reusedStates: 1 } );
		expect( reuse.states[ 0 ]?.dialog?.css ?? '' ).toContain( '.drawer' );
		expect( reuse.states[ 0 ]?.dialog?.css ).not.toContain( '.unrelated' );

		// Where the route already holds them, nothing is repeated.
		await view.goto( 'https://fixture/cart' );
		expect( ( await reuseSharedChrome( view, { status: 'captured', durationMs: 0, evidence } ) ).states[ 0 ]?.dialog?.css ?? '' ).not.toContain( '.drawer' );
	} );
} );

/**
 * `/` and `/about` render the same header at different places in the page; `/landing`
 * renders a header with other text. Every page has its own tab set in main
 * content. Each control reports its clicks, with the page instance that ran them.
 */
function page( path: string ): string {
	const brand = path === 'landing' ? 'Shop' : 'Products';
	const header = `<header class="site-header"><a href="/">Brand</a><nav aria-label="Main">
<button type="button" class="products" aria-haspopup="menu" aria-expanded="false" data-control="header">${ brand }</button>
<div class="products-menu" role="menu" hidden><a role="menuitem" href="/alpha">Alpha</a><a role="menuitem" href="/beta">Beta</a></div></nav>
<button type="button" class="contact" aria-haspopup="dialog" data-control="header">Contact</button>
<div class="contact-dialog" role="dialog" aria-modal="true" aria-label="Contact us" hidden><p>Write to us any time.</p><button type="button" class="close" aria-label="Close" data-control="header">×</button></div>
<button type="button" class="info" aria-haspopup="dialog" data-control="header">Info</button></header>`;
	const main = `<main><h1>${ path || 'home' }</h1><div class="tabs"><div role="tablist"><button role="tab" aria-controls="tab-region" aria-selected="true" data-control="tab">Overview</button><button role="tab" aria-controls="tab-region" aria-selected="false" data-control="tab">Details</button><button role="tab" aria-controls="tab-region" aria-selected="false" data-control="tab">Pricing</button></div>
<div id="tab-region" role="tabpanel" class="tab-region">The overview of ${ path || 'home' } is short.</div></div></main>`;
	const footer = `<footer><div class="runtime-id"><span class="runtime-id">Footer</span></div><a href="/${ path === 'landing' ? 'terms' : 'privacy' }">Privacy</a><button type="button" data-control="footer">Subscribe to our Newsletter</button><section><button type="button" class="place">Harbor Street</button><button type="button" class="top" onclick="window.scrollTo(0, 0)">Back to top</button></section></footer>`;
	const body = path === '' ? `<div class="wrap"><div class="promo">Sale this week</div>${ header }${ main }${ footer }</div>` : `${ header }${ main }${ footer }`;
	// The Info control's panel lives in the site chrome (its trigger is in the
	// header) but renders as a body-level portal, outside the landmark.
	const infoDialog = `<div id="site-info-dialog" class="info-dialog" role="dialog" aria-label="Site info" hidden><p>Everything about this site.</p><button type="button" class="close" aria-label="Dismiss site info">×</button></div>`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>${ path || 'home' }</title><style>
body{margin:0;font:16px Arial}header{display:flex;gap:16px;align-items:center;height:60px;position:relative}
.products-menu{position:absolute;top:60px;left:0;background:#fff;padding:8px}.products-menu a{display:block}
.contact-dialog{position:fixed;inset:0;background:#fff}[hidden]{display:none!important}main{min-height:1400px}
</style></head><body>${ body }${ infoDialog }<script>
// Some runtimes freeze window.open, so a probe must hook it before they start.
Object.defineProperty(window, 'open', { configurable: false, writable: false, value: window.open });
const instance = Math.random().toString(36).slice(2);
for (const node of document.querySelectorAll('.runtime-id')) node.id = crypto.randomUUID();
document.addEventListener('click', event => { const control = event.target.closest('[data-control]'); if (control) fetch('/__click?path=' + encodeURIComponent(location.pathname) + '&control=' + control.dataset.control + '&instance=' + instance); }, true);
const products = document.querySelector('.products'), menu = document.querySelector('.products-menu');
products.addEventListener('click', () => { menu.hidden = !menu.hidden; products.setAttribute('aria-expanded', String(!menu.hidden)); });
const dialog = document.querySelector('.contact-dialog');
document.querySelector('.contact').addEventListener('click', () => { dialog.hidden = false; });
dialog.querySelector('.close').addEventListener('click', () => { dialog.hidden = true; });
const info = document.querySelector('.info-dialog');
document.querySelector('.info').addEventListener('click', () => { info.hidden = false; });
info.querySelector('.close').addEventListener('click', () => { info.hidden = true; });
const copy = { Overview: 'The overview of ${ path || 'home' } is short.', Details: 'Details for ${ path || 'home' }: every feature, listed one by one, with notes on each of them.', Pricing: 'Pricing for ${ path || 'home' }: three plans, billed monthly or yearly, with a free trial included.' };
for (const tab of document.querySelectorAll('[role=tab]')) tab.addEventListener('click', () => {
	for (const other of document.querySelectorAll('[role=tab]')) other.setAttribute('aria-selected', String(other === tab));
	document.querySelector('.tab-region').textContent = copy[tab.textContent];
});
</script></body></html>`;
}

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'shared chrome capture', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	const clicks: Array< { path: string; control: string; instance: string } > = [];
	let server: Server;
	let origin: string;
	let outputDir: string;
	let result: ScreenshotResult;
	let entries: Record< string, ManifestEntry >;
	const url = ( path: string ) => `${ origin }/${ path }`;
	const clicksOn = ( path: string, control: string ) => clicks.filter( click => click.path === `/${ path }` && click.control === control );

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const requested = new URL( request.url ?? '/', 'http://fixture' );
			if ( requested.pathname === '/__click' ) {
				clicks.push( { path: requested.searchParams.get( 'path' )!, control: requested.searchParams.get( 'control' )!, instance: requested.searchParams.get( 'instance' )! } );
				response.end();
				return;
			}
			const path = requested.pathname.slice( 1 );
			if ( ! [ '', 'about', 'landing' ].includes( path ) ) {
				response.statusCode = 404;
				response.end( 'not found' );
				return;
			}
			response.setHeader( 'content-type', 'text/html; charset=utf-8' );
			response.end( page( path ) );
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
		mkdirSync( parent, { recursive: true } );
		outputDir = mkdtempSync( join( parent, 'shared-chrome-' ) );
		const urls = [ url( '' ), url( 'about' ), url( 'landing' ) ];
		result = await captureScreenshots( {
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 2, settleMs: 50, learnFluid: false, force: true,
			viewports: [ { id: 'desktop', width: 1440, height: 900 } ], sharedChrome: true,
		} );
		entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > } ).entries;
	}, 180_000 );

	afterAll( async () => {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	} );

	it( 'probes the shared header once, on the entrypoint, and on no other route', () => {
		expect( result.captured ).toBe( 3 );
		expect( result.sharedChrome?.profiles.desktop ).toMatchObject( { status: 'captured', landmarks: 3, states: 4, captured: 3, unanchored: 0 } );
		// One page instance clicked the shared header: the one-time probe of the entrypoint.
		const shared = clicks.filter( click => click.control === 'header' && click.path !== '/landing' );
		expect( shared.length ).toBeGreaterThan( 0 );
		expect( new Set( shared.map( click => click.instance ) ).size ).toBe( 1 );
		// The shared header is not clicked on a route that reused it: neither the
		// controls whose panels render inside the header nor the Info control,
		// whose panel renders outside it at body level.
		expect( clicksOn( 'about', 'header' ) ).toEqual( [] );
		expect( clicksOn( 'about', 'info' ) ).toEqual( [] );
		for ( const path of [ '', 'about' ] ) {
			expect( entries[ url( path ) ]!.sharedChrome ).toMatchObject( { chromeReused: true, landmarks: { route: 3, entrypoint: 3, matched: 3 }, reusedStates: 3, reusedOutcomes: 4 } );
			expect( entries[ url( path ) ]!.profiles!.desktop!.sharedChrome ).toEqual( entries[ url( path ) ]!.sharedChrome );
		}
	} );

	it( 'records the rebased entrypoint states on the route that reused them', () => {
		const states = entries[ url( 'about' ) ]!.interactions!.states.filter( state => state.reusedFrom );
		expect( states.map( state => [ state.status, state.trigger.label, state.reusedFrom ] ) ).toEqual( [
			[ 'captured', 'Products', url( '' ) ],
			[ 'captured', 'Contact', url( '' ) ],
			[ 'captured', 'Info', url( '' ) ],
		] );
		// Where the panel renders outside the landmark (the Info portal at body
		// level), its state is still chrome evidence, addressed by the node's own id.
		expect( states[ 2 ]!.dialog!.selector ).toBe( '#site-info-dialog' );
		expect( states[ 2 ]!.dialog!.html ).toContain( 'Everything about this site.' );
		// The entrypoint header is inside a wrapper; on this route it is a child of <body>.
		const entrypointStates = entries[ url( '' ) ]!.interactions!.states.filter( state => state.reusedFrom );
		expect( entrypointStates[ 0 ]!.trigger.selector ).toMatch( /^body > div:nth-of-type\(1\) > header/ );
		expect( states[ 0 ]!.trigger.selector ).toMatch( /^body > header/ );
		// Each trigger keeps its own panel, not the first id-less panel probed.
		expect( states[ 1 ]!.dialog ).toMatchObject( { selector: 'body > header:nth-of-type(1) > div:nth-of-type(1)', presentation: 'modal' } );
		expect( states[ 1 ]!.dialog!.html ).toContain( 'Write to us any time.' );
	} );

	it( 'reuses the script-generated UUID footer without re-probing its trigger', () => {
		const footerClicks = clicksOn( '', 'footer' );
		expect( footerClicks.length ).toBeGreaterThan( 0 );
		expect( new Set( footerClicks.map( click => click.instance ) ).size ).toBe( 1 );
		expect( clicksOn( 'about', 'footer' ) ).toEqual( [] );
		expect( entries[ url( 'about' ) ]!.interactions!.states.find( state => state.trigger.label === 'Subscribe to our Newsletter' ) ).toBeUndefined();
		expect( entries[ url( 'about' ) ]!.sharedChrome!.reusedOutcomes ).toBe( 4 );
	} );

	it( 'marks the footer button that does nothing on every route, and not one that acts', () => {
		for ( const path of [ '', 'about', 'landing' ] ) {
			const $ = cheerio.load( readFileSync( join( outputDir, entries[ url( path ) ]!.html! ), 'utf8' ) );
			expect( $( 'footer [data-blocks-engine-capture-inert-control]' ).get().map( node => $( node ).text() ) ).toEqual( [ 'Harbor Street' ] );
		}
	} );

	it( 'probes a route whose header and footer link differ in place', () => {
		const landing = entries[ url( 'landing' ) ]!;
		expect( landing.sharedChrome ).toMatchObject( { chromeReused: false, landmarks: { route: 3, entrypoint: 3, matched: 0 } } );
		expect( landing.sharedChrome!.reason ).toContain( 'no chrome landmark matches' );
		expect( clicksOn( 'landing', 'header' ).length ).toBeGreaterThan( 0 );
		expect( clicksOn( 'landing', 'footer' ).length ).toBeGreaterThan( 0 );
		expect( landing.interactions!.states.filter( state => state.reusedFrom ) ).toEqual( [] );
		expect( landing.interactions!.states.find( state => state.trigger.label === 'Shop' ) ).toMatchObject( { status: 'captured' } );
		expect( result.sharedChrome!.routes ).toMatchObject( { checked: 3, reused: 2, probedInPlace: [ { url: url( 'landing' ), profile: 'desktop' } ] } );
	} );

	it( 'still probes the tab set in each route\'s main content', () => {
		for ( const path of [ '', 'about', 'landing' ] ) {
			expect( clicksOn( path, 'tab' ).length ).toBeGreaterThan( 0 );
			expect( entries[ url( path ) ]!.interactions!.components?.some( node => node.kind === 'tabs' && node.status === 'captured' && node.states.length > 1 ) ).toBe( true );
		}
	} );

	it( 'exports the reused menu and dialog working on the route that did not probe them', async ({ newPage }) => {
		exportWebsiteCapture( { outputDir, sourceUrl: url( '' ), platform: 'neutral', summary: {}, failures: [] } );
		const site = await startStaticServer( join( outputDir, 'website' ) );

		try {
			const view = await newPage( { viewport: { width: 1440, height: 900 } } );
			await view.goto( new URL( 'about/', site.url ).href );
			// Both header controls are wired from the reused evidence, not by a source script.
			expect( await view.locator( 'header [data-blocks-engine-capture-dialog-trigger]' ).count() ).toBe( 3 );
			const infoWired = await view.locator( '[data-blocks-engine-capture-dialog-trigger][aria-controls="site-info-dialog"]' ).count();
			expect( infoWired ).toBe( 1 );
			await expect.poll( () => view.getByRole( 'menuitem', { name: 'Alpha' } ).isVisible() ).toBe( false );
			await view.getByRole( 'button', { name: 'Products' } ).click();
			await expect.poll( () => view.getByRole( 'menuitem', { name: 'Alpha' } ).isVisible() ).toBe( true );
			await view.getByRole( 'button', { name: 'Products' } ).click();
			const infoButton = view.locator( 'header button.info, [data-blocks-engine-capture-disclosure-label="Info"]' ).first();
			await infoButton.click();
			await expect.poll( () => view.getByText( 'Everything about this site.' ).isVisible() ).toBe( true );
			await view.getByRole( 'button', { name: 'Contact' } ).click();
			await expect.poll( () => view.getByText( 'Write to us any time.' ).isVisible() ).toBe( true );
		} finally {

			await site.close();
		}
	}, 60_000 );
} );

/**
 * `/` and `/privacy` serve the same closed header. Its menu panel is not in the
 * served document: the page script mounts it only when the toggle is clicked,
 * the way a client-rendered mobile menu does.
 */
function mountedMenuPage( path: string ): string {
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${ path || 'home' }</title><style>
body{margin:0;font:16px Arial}header{display:flex;gap:16px;align-items:center;height:60px}
.mobile-nav a{display:block}main{min-height:1400px}@media (min-width:768px){.toggle,.mobile-nav{display:none}}
</style></head><body><header class="site-header"><a href="/">Brand</a><nav aria-label="Main"><a href="/">Home</a><a href="/privacy">Privacy</a></nav>
<div class="actions"><button type="button" class="toggle" aria-expanded="false" aria-controls="mobile-nav"><span>Open menu</span></button></div></header>
<main><h1>${ path || 'home' }</h1><p>Body copy for ${ path || 'home' }.</p></main><footer><p>Footer: our shared site information, contact details, accessibility statement and copyright notice for every visitor. Contact our team for assistance with orders, account settings, delivery questions and general enquiries. We welcome feedback about this website and our services. Read our policies for information about privacy, security and accessibility. Our office is open during normal business hours and our support team will respond as soon as possible.</p></footer><script>
const header = document.querySelector('header'), toggle = document.querySelector('.toggle');
toggle.addEventListener('click', () => {
	const open = toggle.getAttribute('aria-expanded') !== 'true';
	toggle.setAttribute('aria-expanded', String(open));
	document.getElementById('mobile-nav')?.remove();
	if (open) header.insertAdjacentHTML('beforeend', '<nav id="mobile-nav" aria-label="Mobile" class="mobile-nav"><a href="/">Home</a><a href="/privacy">Privacy</a></nav>');
});
</script></body></html>`;
}

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'shared chrome with a menu mounted on click', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	let server: Server;
	let origin: string;
	let outputDir: string;
	const url = ( path: string ) => `${ origin }/${ path }`;

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const path = new URL( request.url ?? '/', 'http://fixture' ).pathname.slice( 1 );
			if ( ! [ '', 'privacy', 'solo' ].includes( path ) ) {
				response.statusCode = 404;
				response.end( 'not found' );
				return;
			}
			response.setHeader( 'content-type', 'text/html; charset=utf-8' );
			response.end( path === 'solo' ? mountedMenuPage( path ).replaceAll( 'href="/"', 'href="/solo"' ).replaceAll( 'href="/privacy"', 'href="/solo"' ) : mountedMenuPage( path ) );
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
		mkdirSync( parent, { recursive: true } );
		outputDir = mkdtempSync( join( parent, 'shared-chrome-mounted-' ) );
		const urls = [ url( '' ), url( 'privacy' ) ];
		await captureScreenshots( {
			// The default profiles: the toggle only shows at phone width, which the
			// reflow-only device probe reaches, as on a responsive source.
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 2, settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto',
		} );
		exportWebsiteCapture( { outputDir, sourceUrl: url( '' ), platform: 'neutral', summary: {}, failures: [] } );
	}, 180_000 );

	afterAll( async () => {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	} );

	// Two real captures (~30 s), sharing the eager fixture above.
	it( 'does not probe a single-route frontier', async () => {
		const dir = mkdtempSync( join( parent, 'chrome-solo-' ) );
		const messages: string[] = [];
		const stderr = vi.spyOn( process.stderr, 'write' ).mockImplementation( chunk => { messages.push( String( chunk ) ); return true; } );
		try {
			const captured = await captureScreenshots( {
				urls: [ url( 'solo' ) ], primaryUrl: url( 'solo' ), outputDir: dir, linkedPages: {},
				settleMs: 0, learnFluid: false, force: true,
				viewports: [ { id: 'desktop', width: 1440, height: 900 } ], sharedChrome: true,
			} );
			expect( captured.captured ).toBe( 1 );
			expect( messages.filter( message => message.startsWith( '[shared-chrome]' ) ) ).toEqual( [] );
			expect( captured.sharedChrome ).toBeUndefined();
		} finally {
			stderr.mockRestore();
			rmSync( dir, { recursive: true, force: true } );
		}
	}, 90_000 );

	it( 'probes once after frontier admission and emits the same shared parts as eager capture', async () => {
		const dir = mkdtempSync( join( parent, 'chrome-frontier-' ) );
		const messages: string[] = [];
		const stderr = vi.spyOn( process.stderr, 'write' ).mockImplementation( chunk => { messages.push( String( chunk ) ); return true; } );
		try {
			const captured = await captureScreenshots( {
				urls: [ url( '' ) ], primaryUrl: url( '' ), outputDir: dir, linkedPages: {},
				settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto',
			} );
			expect( captured.captured ).toBe( 2 );
			expect( messages.filter( message => message.startsWith( '[shared-chrome]' ) ) ).toHaveLength( 1 );
			const manifest = JSON.parse( readFileSync( join( dir, 'screenshots', 'manifest.json' ), 'utf8' ) ).entries as Record< string, ManifestEntry >;
			// Unlike eager capture, the entrypoint probed its own controls.
			expect( manifest[ url( '' ) ]!.sharedChrome ).toBeUndefined();
			expect( manifest[ url( 'privacy' ) ]!.sharedChrome ).toMatchObject( { chromeReused: true } );
			expect( manifest[ url( 'privacy' ) ]!.interactions!.states.some( state => state.reusedFrom === url( '' ) && state.trigger.label === 'Open menu' ) ).toBe( true );
			exportWebsiteCapture( { outputDir: dir, sourceUrl: url( '' ), platform: 'neutral', summary: {}, failures: [] } );
			const parts = ( root: string ) => readdirSync( join( root, 'website', 'parts' ) ).sort().map( name => [ name, readFileSync( join( root, 'website', 'parts', name ), 'utf8' ) ] );
			expect( parts( dir ) ).toEqual( parts( outputDir ) );
			expect( parts( dir ).some( ( [ name ] ) => name!.startsWith( 'header-' ) ) ).toBe( true );
			expect( parts( dir ).some( ( [ name ] ) => name!.startsWith( 'footer-' ) ) ).toBe( true );
		} finally {
			stderr.mockRestore();
			rmSync( dir, { recursive: true, force: true } );
		}
	}, 180_000 );

	it( 'stores shared components once while preserving every route component in order', () => {
		const report = JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) ) as {
			schema: string; pages: ComponentPage[]; sharedComponents: Record<string, CapturedComponent>;
			totals: { component_count: number };
		};
		expect( report.schema ).toBe( CAPTURED_INTERACTIONS_SCHEMA );
		const expanded = resolveInteractionComponents( report );
		expect( expanded.diagnostics ).toEqual( [] );
		const entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record<string, ManifestEntry> } ).entries;
		expect( expanded.pages ).toHaveLength( 2 );
		// Export binds box-tree evidence by stamping panel markup and makes captured route links local; everything else ships as captured.
		const localLinks = ( components: CapturedComponent[] ): CapturedComponent[] => JSON.parse( JSON.stringify( components ).replace( /(<a href=\\")(\/(?:privacy)?)(\\")/g, ( _, open, path, close ) => `${ open }${ path === '/' ? '' : path }/index.html${ close }` ) );
		const withoutBoxTrees = ( components: CapturedComponent[] ): unknown => JSON.parse( JSON.stringify( components, ( key, value ) =>
			key === 'boxTree' || key === 'htmlBytes' ? undefined : typeof value === 'string' ? value.replace( / data-blocks-engine-node-id="[^"]*"/g, '' ) : value ) );
		for ( const page of expanded.pages ) {
			expect( page.schema ).toBe( report.schema );
			expect( withoutBoxTrees( page.components ) ).toEqual( withoutBoxTrees( localLinks( routeComponents( entries[ page.sourceUrl! ]!.interactions! ) ) ) );
		}
		expect( report.totals.component_count ).toBe( expanded.pages.reduce( ( count, page ) => count + page.components.length, 0 ) );
		const shared = Object.entries( report.sharedComponents );
		expect( shared.length ).toBeGreaterThan( 0 );
		for ( const [ id, component ] of shared ) {
			expect( id ).toMatch( /^sha256:[a-f0-9]+$/ );
			expect( report.pages.filter( page => page.components?.some( item => 'ref' in item && item.ref === id ) ) ).toHaveLength( 2 );
			expect( report.pages.flatMap( page => page.components ?? [] ) ).not.toContainEqual( component );
		}
	} );

	it( 'serializes the header of every route closed, annotated and identical', () => {
		const headers = [ 'index.html', 'privacy/index.html' ].map( file => {
			// Equal chrome may be exported once, as a part every route includes.
			const html = readFileSync( join( outputDir, 'website', file ), 'utf8' )
				.replace( /<!--#include virtual="([^"]+)" -->/g, ( _, part: string ) => readFileSync( join( outputDir, 'website', part ), 'utf8' ) );
			return html.match( /<header[\s\S]*?<\/header>/ )![ 0 ];
		} );
		for ( const header of headers ) {
			const $ = cheerio.load( header );
			const toggle = $( 'button.toggle' );
			expect( toggle.attr( 'aria-expanded' ) ).toBe( 'false' );
			const panel = toggle.attr( 'data-blocks-engine-capture-dialog-trigger' );
			expect( panel ).toBeTruthy();
			// The mounted menu is carried as a closed panel, never as the open source menu.
			expect( $( 'nav[aria-label="Mobile"]' ).toArray().map( nav => [ $( nav ).attr( 'data-blocks-engine-capture-dialog-panel' ), $( nav ).attr( 'hidden' ) !== undefined ] ) ).toEqual( [ [ panel, true ] ] );
		}
		expect( headers[ 1 ] ).toBe( headers[ 0 ] );
		const entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > } ).entries;
		for ( const path of [ '', 'privacy' ] ) expect( entries[ url( path ) ]!.sharedChrome ).toMatchObject( { chromeReused: true, reusedStates: 1 } );
	} );
} );
