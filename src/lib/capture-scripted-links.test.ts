import { createServer } from 'node:http';
import { installReadOnlyProbeGuard, observeWindowOpens, suppressProbeWindows, withReadOnlyProbes } from './screenshot/probe-guards.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { describe, expect, it, vi } from 'vitest';
import { captureWebsite } from '../index.js';
import { exportWebsiteCapture } from './capture-export.js';
import { captureScreenshots } from './screenshot/screenshotter.js';
import { readResolvedPage } from './site-includes.js';
import { it as browserTest } from '../../test/browser.js';
import { useShippedSettleWindows } from '../../test/settle-windows.js';
import { confirmMediaPresses, lowerScriptedLinks, markInertFooterButtons, probeInertFooterButtons, probeScriptedLinks, shareScriptedLinks, stampScriptedLinkCandidates } from './screenshot/scripted-links.js';
import type { ScriptedLinkEvidence } from './screenshot/scripted-links.js';

// A client-routed site whose links are scripted click targets (#1465): the
// router renders from its own state, so a cancelled pushState still replaces
// the nodes, and popstate renders the address bar's route again.
const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;padding:20px}.card{padding:12px;border:1px solid #ccc;margin:8px 0}</style>
</head><body><main id="app"></main>
<script>
let current = location.pathname;
function render() {
	const app = document.querySelector('#app');
	app.innerHTML = '<h1>Page ' + current + '</h1>' +
		'<div role="link" tabindex="0" id="push" class="card">Work</div>' +
		'<div role="link" tabindex="0" id="assign" class="card" aria-label="About me"><span>About</span></div>' +
		'<div role="link" tabindex="0" id="control" class="card">Nothing</div>' +
		'<button type="button" id="inert">Static button</button>';
	app.querySelector('#push').onclick = () => setTimeout(() => { current = '/work'; history.pushState({}, '', '/work'); render(); }, 150);
	app.querySelector('#assign').onclick = () => location.assign('/about');
	app.querySelector('#control').onclick = () => { document.body.dataset.clicked = 'yes'; };
}
addEventListener('popstate', () => { current = location.pathname; render(); });
render();
</script><div class="shares">
	<button id="share-one" aria-label="Share via One"><svg width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6"/></svg></button>
	<button id="share-two" aria-label="Share via Two"><svg width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6"/></svg></button>
	<button id="share-three" aria-label="Share via Three"><svg width="16" height="16" aria-hidden="true"><circle cx="8" cy="8" r="6"/></svg></button>
	<button id="page-address" aria-label="Copy page address" onclick="navigator.clipboard.writeText(location.href)"></button>
	<button id="print-page" aria-label="Print page" onclick="window.print()"></button>
</div><script>
document.addEventListener('click', event => {
	const button = event.target.closest('.shares button');
	if (!button) return;
	const href = 'https://share.example/send?u=' + encodeURIComponent(location.href) + '&channel=' + button.id;
	if (button.id === 'share-one') window.open(href, 'share', 'width=400,height=300');
	if (button.id === 'share-two') { const handle = window.open('', '_blank'); setTimeout(() => handle.location = href, 50); }
	if (button.id === 'share-three') window.open('about:blank').location.href = href;
});
</script></body></html>`;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports scripted role=link destinations as anchors to the portable routes through the public capture API', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'scripted-links-' ) );
	const server = createServer( ( request, response ) => {
		if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
		if ( request.url === '/robots.txt' ) { response.end( '' ); return; }
		if ( request.url?.includes( 'sitemap' ) ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( source );
	} );
	await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		const result = await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'scripted-links', detect: () => true, discover: async () => ( { urls: [ url, `${ url }work`, `${ url }about` ].map( url => ( { url } ) ) } ) } ),
		} );
		expect( result.summary.routesFailed ).toBe( 0 );
		const website = join( root, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		const target = ( id: string ) => new URL( $( `#${ id }` ).attr( 'href' ) ?? '', `${ url }index.html` ).pathname;
		for ( const id of [ 'push', 'assign' ] ) {
			expect( $( `#${ id }` ).length ).toBeGreaterThan( 0 );
			$( `#${ id }` ).each( ( _index, node ) => expect( $( node ).prop( 'tagName' )?.toLowerCase() ).toBe( 'a' ) );
			expect( $( `#${ id }` ).attr( 'role' ) ).toBeUndefined();
			expect( $( `#${ id }` ).attr( 'class' ) ).toBe( 'card' );
		}
		expect( target( 'push' ) ).toBe( '/work/index.html' );
		expect( target( 'assign' ) ).toBe( '/about/index.html' );
		expect( $( '#assign' ).attr( 'aria-label' ) ).toBe( 'About me' );
		expect( $( '#assign > span' ).text() ).toBe( 'About' );
		// A click that changes nothing stays an unlinked scripted element.
		$( '#control' ).each( ( _index, node ) => expect( $( node ).prop( 'tagName' )?.toLowerCase() ).toBe( 'div' ) );
		expect( $( '#control' ).attr( 'role' ) ).toBe( 'link' );
		expect( $( '#control' ).attr( 'href' ) ).toBeUndefined();
		const receipt = JSON.parse( readFileSync( join( root, 'capture-receipt.json' ), 'utf8' ) ) as {
			scriptedLinks?: { pages: Array< { url: string; profiles: Record< string, { candidates: number; resolved: number; unresolved: number } > } > };
		};
		const home = receipt.scriptedLinks?.pages.find( page => page.url === url );
		for ( const [ id, label ] of [ [ 'share-one', 'One' ], [ 'share-two', 'Two' ], [ 'share-three', 'Three' ] ] ) {
			const link = $( `#${ id }` ).first();
			expect( link.is( 'a' ) ).toBe( true );
			expect( link.attr() ).toMatchObject( {
				href: `https://share.example/send?u=${ encodeURIComponent( url ) }&channel=${ id }`,
				target: '_blank', rel: 'noopener', 'aria-label': `Share via ${ label }`,
			} );
			expect( link.find( 'svg' ).length ).toBe( 1 );
		}
		expect( $( 'button#inert' ).attr( 'data-blocks-engine-capture-inert-control' ) ).toBe( 'true' );
		const action = 'data-blocks-engine-capture-action';
		expect( $( 'button#page-address' ).attr( action ) ).toBe( 'copy-page-address' );
		expect( $( 'button#print-page' ).attr( action ) ).toBe( 'print' );
		expect( home?.profiles.desktop ).toMatchObject( {
			candidates: 9, resolved: 7, unresolved: 2, actions: { 'copy-page-address': 1, print: 1 },
		} );
	} finally {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );

browserTest( 'captures only popup links, without opening a window or losing button presentation', async ( { newPage, serve } ) => {
	const fixture = `<!doctype html><style>
		button { display:inline-flex; width:52px; height:34px; border:2px solid #345; background:#def; border-radius:5px; align-items:center; justify-content:center }
	</style><main>
		<button aria-label="Share via Example" id="share"><svg width="12" height="12" aria-hidden="true"></svg></button>
		<div role="link" tabindex="0" id="role">Other destination</div>
		<button aria-label="Dialog" id="modal"></button><dialog>Dialog</dialog>
		<form><button id="submit">Submit</button></form>
		<button aria-label="Copy" id="copy"></button>
		<button id="login" aria-label="Sign in"></button>
		<button aria-label="Change" id="change"></button>
		<button aria-label="Navigate" id="navigate"></button>
		<button aria-label="Unsafe" id="unsafe"></button>
		<button aria-label="Owned" id="owned"></button>
		<script>
			const open = () => window.open('/external?from=button', '_blank');
			const on = (id, handler) => document.getElementById(id).onclick = handler;
			on('share', open);
			on('role', () => window.open().location.replace(new URL('/other', location.href)));
			on('modal', () => { open(); document.querySelector('dialog').show(); });
			on('submit', open);
			on('copy', () => { open(); navigator.clipboard.writeText('copied'); });
			on('login', open);
			on('change', () => { open(); setTimeout(() => document.body.dataset.changed = 'yes', 40); });
			on('navigate', () => { open(); history.pushState({}, '', '/not-a-popup'); });
			on('unsafe', () => window.open('javascript:void(0)'));
			on('owned', () => { window.ownedClicked = true; open(); });
		</script></main>`;
	const { origin } = await serve( ( _request, response ) => { response.setHeader( 'Content-Type', 'text/html' ); response.end( fixture ); } );
	const page = await newPage();
	const popup = vi.fn();
	page.on( 'popup', popup );
	await page.goto( origin );
	const measure = () => page.locator( '#share' ).evaluate( element => {
		const { width, height } = element.getBoundingClientRect();
		const { backgroundColor, borderRadius, display } = getComputedStyle( element );
		return { width, height, backgroundColor, borderRadius, display };
	} );
	const before = await measure();
	const signatures = await stampScriptedLinkCandidates( page );
	const html = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
	const evidence = await probeScriptedLinks( page, signatures, 15_000, '#owned' );
	expect( evidence ).toMatchObject( { resolved: 2, reasons: { 'page-effect': 4, 'new-window': 1, owned: 1 } } );
	expect( popup ).not.toHaveBeenCalled();
	expect( page.url() ).toBe( `${ origin }/` );
	expect( await page.evaluate( () => 'ownedClicked' in window ) ).toBe( false );
	await page.setContent( lowerScriptedLinks( html, evidence ) );
	expect( await measure() ).toEqual( before );
	const link = page.getByRole( 'link', { name: 'Share via Example' } );
	// The rules that name the button are carried over; what a link gets anyway is not.
	const style = await link.getAttribute( 'style' );
	expect( style ).toContain( 'width:52px' );
	expect( style ).not.toMatch( /margin|vertical-align|align-self/ );
	expect( await link.getAttribute( 'href' ) ).toBe( `${ origin }/external?from=button` );
	expect( await link.getAttribute( 'target' ) ).toBe( '_blank' );
	expect( await link.getAttribute( 'rel' ) ).toBe( 'noopener' );
	expect( await page.getByRole( 'link', { name: 'Other destination' } ).getAttribute( 'href' ) ).toBe( `${ origin }/other` );
	for ( const id of [ 'modal', 'submit', 'copy', 'login', 'change', 'navigate', 'unsafe', 'owned' ] ) {
		expect( await page.locator( `button#${ id }` ).count() ).toBe( 1 );
	}
}, 20_000 );

browserTest( 'reads the address when the source froze window.open before the probe', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><script>const opener = window.open; Object.defineProperty(window, 'open', { value: (...args) => opener(...args), writable: false, configurable: false });</script>
			<main><button aria-label="Share via Example" onclick="window.open('/external', '_blank')"></button></main>` );
	} );
	const page = await newPage();
	const popup = vi.fn();
	page.on( 'popup', popup );
	await page.addInitScript( observeWindowOpens );
	await page.goto( origin );
	const signatures = await stampScriptedLinkCandidates( page );
	const release = await suppressProbeWindows( page );
	await page.locator( 'button' ).click();
	await release();
	expect( await probeScriptedLinks( page, signatures ) ).toMatchObject( { resolved: 1, links: { 0: `${ origin }/external` } } );
	expect( popup ).not.toHaveBeenCalled();
	const opened = page.waitForEvent( 'popup' );
	await page.locator( 'button' ).click();
	await ( await opened ).close();
}, 20_000 );

browserTest( 'judges each button on its own press, on a page an earlier popup left out of the tab order', async ( { newPage, serve } ) => {
	useShippedSettleWindows();
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		// The first button is gone at probe time; the second leaves an effect that ends during the next press.
		response.end( `<!doctype html><main><button id="gone">Gone</button>
			<button id="lingers" onclick="setTimeout(() => document.body.dataset.late = '1', 1500)">Lingers</button>
			<button id="share" onclick="window.open('/external', '_blank')">Share</button>
			<button id="both" onclick="window.open('/external', '_blank'); this.dataset.count = Number(this.dataset.count || 0) + 1">Both</button></main>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	const signatures = await stampScriptedLinkCandidates( page );
	await page.evaluate( () => {
		document.querySelector( '#gone' )!.remove();
		for ( const button of document.querySelectorAll( 'button' ) ) button.tabIndex = -1;
	} );
	const evidence = await probeScriptedLinks( page, signatures );
	expect( evidence.links ).toEqual( { 2: `${ origin }/external` } );
	expect( evidence.reasons ).toMatchObject( { missing: 1, 'page-effect': 2 } );
	expect( evidence.inertControls ).toBeUndefined();
}, 20_000 );

browserTest( 'records clipboard text, the normalized page address and print without replacing the buttons', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><main>
			<button id="address" onclick="navigator.clipboard.writeText(decodeURI(location.href).replace('/?', '?') + '#section')">Address</button>
			<button id="query" onclick="navigator.clipboard.writeText(location.origin + location.pathname + '?view=other')">Another address</button>
			<button id="item" onclick="navigator.clipboard.write([new ClipboardItem({'text/plain': new Blob(['Useful &quot;text&quot; &amp; more'], {type:'text/plain'})})])">Copy item</button>
			<input id="field" value="Field value"><button id="field-copy" onclick="document.getElementById('field').focus(); document.execCommand('copy'); document.getElementById('field').blur()">Copy field</button>
			<span id="text">Selected text</span><button id="selection" onclick="getSelection().selectAllChildren(document.getElementById('text')); document.execCommand('copy')">Copy selection</button>
			<button id="print" onclick="window.print()">Print</button>
			<button id="confirm" onclick="document.querySelector('output').textContent = 'Copied'; queueMicrotask(() => navigator.clipboard.writeText(location.href))">Copy with confirmation</button><output></output>
			<button id="navigate" onclick="navigator.clipboard.writeText(location.href); setTimeout(() => location.assign('/elsewhere'), 30)">Copy and navigate</button>
		</main>` );
	} );
	const page = await newPage();
	await page.goto( `${ origin }/caf%C3%A9/?view=full` );
	const signatures = await stampScriptedLinkCandidates( page );
	const html = await page.content();
	const evidence = await probeScriptedLinks( page, signatures );
	expect( evidence ).toMatchObject( { resolved: 7, unresolved: 1, links: {}, reasons: { 'page-effect': 1 } } );
	const $ = cheerio.load( lowerScriptedLinks( html, evidence ) );
	const action = 'data-blocks-engine-capture-action';
	for ( const id of [ 'address', 'confirm' ] ) expect( $( `button#${ id }` ).attr( action ) ).toBe( 'copy-page-address' );
	expect( $( 'button#print' ).attr( action ) ).toBe( 'print' );
	for ( const [ id, text ] of Object.entries( { query: `${ origin }/caf%C3%A9/?view=other`, item: 'Useful "text" & more', 'field-copy': 'Field value', selection: 'Selected text' } ) ) {
		expect( $( `button#${ id }` ).attr( 'data-clipboard-text' ) ).toBe( text );
	}
	expect( $( 'button#navigate' ).attr( action ) ).toBeUndefined();
	expect( $( 'button#navigate' ).attr( 'data-clipboard-text' ) ).toBeUndefined();
	expect( await page.locator( 'output' ).textContent() ).toBe( 'Copied' );
}, 20_000 );

browserTest( 'leaves ambiguous or mixed button effects unresolved', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><main><form></form><dialog>Dialog</dialog>
			<button onclick="navigator.clipboard.writeText('one'); navigator.clipboard.writeText('two')">Two writes</button>
			<button onclick="navigator.clipboard.writeText('')">Empty text</button>
			<button onclick="print(); print()">Two prints</button>
			<button onclick="navigator.clipboard.writeText('one'); document.querySelector('form').requestSubmit()">Copy and act</button>
			<button onclick="print(); document.querySelector('dialog').show()">Print and dialog</button>
		</main>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	const signatures = await stampScriptedLinkCandidates( page );
	const evidence = await probeScriptedLinks( page, signatures );
	expect( evidence ).toMatchObject( { resolved: 0, unresolved: 5, reasons: { 'page-effect': 5 } } );
	expect( evidence.actions ).toBeUndefined();
	expect( page.url() ).toBe( `${ origin }/` );
}, 12_000 );

browserTest( 'marks only individually observed inert buttons, retrying after an unrelated entrance', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><main>
			<button id="animated" type="button">Details</button><div id="entrance"></div>
			<button type="button">More</button><button type="button">More</button>
			<button id="blocked" onclick="event.preventDefault()">Blocked</button>
			<button id="refused" onclick="window.unsafePressed = true">Delete</button>
			<button id="disabled" disabled>Disabled</button><button id="hidden" hidden>Hidden</button>
			<button id="recorded" data-clipboard-text="already captured">Copy</button>
			<script>
				window.presses = 0;
				document.querySelectorAll('button')[1].onclick = () => window.presses++;
				document.querySelectorAll('button')[2].onclick = () => document.body.dataset.changed = 'true';
				window.detailsPresses = 0;
				document.querySelector('#animated').onclick = () => window.detailsPresses++;
			</script></main>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	const signatures = await stampScriptedLinkCandidates( page );
	const html = await page.content();
	await page.locator( '#entrance' ).evaluate( entrance => {
		entrance.animate( [ { opacity: 0 }, { opacity: 1 } ], 330 ).onfinish = () => {
			( entrance as HTMLElement ).dataset.done = 'true';
		};
	} );
	const evidence = await probeScriptedLinks( page, signatures );
	const $ = cheerio.load( lowerScriptedLinks( html, evidence ) );
	const inert = 'data-blocks-engine-capture-inert-control';
	expect( $( 'button' ).eq( 1 ).attr( inert ) ).toBe( 'true' );
	expect( $( 'button' ).eq( 2 ).attr( inert ) ).toBeUndefined();
	expect( $( '#animated' ).attr( inert ) ).toBe( 'true' );
	expect( $( `[${ inert }]` ).length ).toBe( 2 );
	expect( await page.evaluate( () => [ Reflect.get( window, 'presses' ), Reflect.get( window, 'detailsPresses' ), Reflect.get( window, 'unsafePressed' ) ] ) ).toEqual( [ 2, 3, undefined ] );
	expect( await page.locator( '#entrance' ).getAttribute( 'data-done' ) ).toBe( 'true' );
	expect( ( await probeScriptedLinks( page, signatures, 100 ) ).inertControls ).toBeUndefined();
}, 20_000 );

browserTest( 'does not mark buttons with observable effects, even when a request is blocked', async ( { newPage, serve } ) => {
	const effects = [
		"history.pushState({}, '', '/account')", "window.open('/popup')", "navigator.clipboard.writeText('hello')", 'print()',
		"fetch('/account', {method:'POST'})", "alert('Sign in first')", "document.querySelector('dialog').showModal()", 'window.scrollTo(0, 100)',
		"document.querySelector('#scroller').scrollTop = 20", "document.querySelector('input').focus()", "document.querySelector('input').checked = true",
		"this.setAttribute('aria-pressed', 'true')", "setTimeout(() => document.querySelector('output').textContent = 'changed', 25)",
		"const video = document.querySelector('video'); video.srcObject = document.querySelector('canvas').captureStream(); video.play()",
	];
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><main style="height:200vh">
			<input type="checkbox"><dialog>Account needed</dialog><output></output><video muted></video><canvas></canvas>
			<div id="scroller" style="overflow:auto;height:20px"><div style="height:500px"></div></div>
		</main>` );
	} );
	const page = await newPage();
	const blocked = vi.fn();
	await installReadOnlyProbeGuard( page, blocked );
	// Two groups keep the probe's production button cap in force.
	for ( let offset = 0; offset < effects.length; offset += 7 ) {
		await page.goto( origin );
		await page.evaluate( handlers => handlers.forEach( ( code, index ) => {
			const button = document.createElement( 'button' );
			button.type = 'button';
			button.textContent = `Option ${ index }`;
			button.onclick = new Function( `window.effects = (window.effects || 0) + 1; ${ code }` ) as GlobalEventHandlers['onclick'];
			document.querySelector( 'main' )!.append( button );
		} ), effects.slice( offset, offset + 7 ) );
		const signatures = await stampScriptedLinkCandidates( page );
		const html = await page.content();
		const evidence = await withReadOnlyProbes( page, () => probeScriptedLinks( page, signatures ) );
		expect( evidence.inertControls ).toBeUndefined();
		expect( lowerScriptedLinks( html, evidence ) ).not.toContain( 'data-blocks-engine-capture-inert-control' );
		expect( await page.evaluate( () => Reflect.get( window, 'effects' ) ) ).toBe( 7 );
	}
	expect( blocked ).toHaveBeenCalledWith( expect.objectContaining( { code: 'interaction_request_blocked' } ) );
}, 30_000 );

browserTest( 'finds inert footer buttons once and marks only identical, unambiguous copies without a press', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><main style="height:${ request.url === '/short' ? 0 : 300 }vh"></main><footer>
			<section><input type="email"><button class="join" type="button">Join</button></section><section>
			<button class="place">Harbor Street</button>
			<button class="top" onclick="window.scrollTo(0, 0)">Back to top</button>
			<button class="up" onclick="window.scrollTo({ top: 0, behavior: 'smooth' })">Up</button>
			<button class="menu" onclick="document.body.dataset.open = '1'">Menu</button>
			<button class="skipped">Skipped</button>
			${ request.url === '/twice' ? '<button class="place">Harbor Street</button>' : '' }
		</section></footer><script>window.presses = 0; addEventListener('click', () => { window.presses++; });</script>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	const dead = await probeInertFooterButtons( page, 15_000, '.skipped' );
	expect( dead ).toEqual( [ expect.stringContaining( 'Harbor Street' ) ] );
	for ( const [ path, marked ] of [ [ '/', [ 'place' ] ], [ '/twice', [] ] ] as const ) {
		await page.goto( origin + path );
		await markInertFooterButtons( page, dead );
		expect( await page.locator( '[data-blocks-engine-capture-inert-control="true"]' ).evaluateAll( nodes => nodes.map( node => node.className ) ) ).toEqual( marked );
		// The route's own probe leaves footer buttons alone.
		expect( await stampScriptedLinkCandidates( page ) ).toEqual( [] );
		expect( await page.evaluate( () => Reflect.get( window, 'presses' ) ) ).toBe( 0 );
	}
	// Too short to scroll: "back to top" cannot be told from a dead button.
	await page.goto( `${ origin }/short` );
	expect( await probeInertFooterButtons( page, 15_000 ) ).toEqual( [] );
}, 30_000 );

it( 'applies observed button actions to their matching device documents', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'scripted-action-devices-' ) );
	const sourceUrl = 'https://example.test/';
	try {
		mkdirSync( join( outputDir, 'screenshots' ) );
		const profiles = [ 'desktop', 'mobile', 'tablet' ];
		const documents = Object.fromEntries( profiles.map( profile => [ profile, { html: `${ profile }.html` } ] ) );
		for ( const profile of profiles ) {
			writeFileSync( join( outputDir, `${ profile }.html` ), `<!doctype html><meta name="viewport" content="width=device-width"><main><h1>${ profile }</h1><button id="${ profile }-copy" data-blocks-engine-capture-scripted-link="0">Copy</button></main>` );
		}
		const scriptedLinks = Object.fromEntries( profiles.map( profile => [ profile, {
			candidates: 1, resolved: 1, unresolved: 0, links: {}, actions: { 0: { kind: profile === 'tablet' ? 'print' : 'copy-page-address' } },
		} ] ) );
		writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries: {
			[ sourceUrl ]: { slug: 'index', html: documents.desktop.html, mobileHtml: documents.mobile.html, profiles: documents, scriptedLinks },
		} } ) );
		exportWebsiteCapture( {
			outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [],
			resolveDocumentSelection: () => ( { kind: 'device', id: 'fixture', defaultDocument: 'desktop', documents: profiles,
				rules: [ { userAgent: 'Mobile', document: 'mobile' }, { userAgent: 'Tablet', document: 'tablet' } ], evidence: 'Fixture device identities' } ),
		} );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		for ( const profile of profiles ) {
			expect( $( `button#${ profile }-copy` ).attr( 'data-blocks-engine-capture-action' ) ).toBe( profile === 'tablet' ? 'print' : 'copy-page-address' );
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );

it( 'keeps the video a play button names when only the phone recorded the press', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'scripted-media-merge-' ) );
	const sourceUrl = 'https://example.test/';
	try {
		mkdirSync( join( outputDir, 'screenshots' ) );
		const profiles = [ 'desktop', 'mobile', 'tablet' ];
		const documents = Object.fromEntries( profiles.map( profile => [ profile, { html: `${ profile }.html` } ] ) );
		// The devices share the player; each draws the poster in its own size.
		for ( const profile of profiles ) {
			writeFileSync( join( outputDir, `${ profile }.html` ), `<!doctype html><meta name="viewport" content="width=device-width"><main id="page-main"><h1 id="page-title">Clips</h1><section id="player-one"><div id="stage-one"><video src="/clip.mp4" data-blocks-engine-capture-media-probe="media-a-1"></video></div>
				<div id="cover-one" class="cover" data-blocks-engine-capture-media-cover-probe="0"><img alt="" src="/poster-${ profile === 'mobile' ? 'small' : 'large' }.jpg"><button aria-label="Play" data-blocks-engine-capture-scripted-link="0"></button></div></section></main>` );
		}
		const scriptedLinks = Object.fromEntries( profiles.map( profile => [ profile, profile === 'mobile'
			? { candidates: 1, resolved: 1, unresolved: 0, links: {}, actions: { 0: { kind: 'play-media', key: 'media-a-1', cover: '0' } } }
			: { candidates: 1, resolved: 0, unresolved: 1, links: {}, reasons: { missing: 1 } } ] ) );
		writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries: {
			[ sourceUrl ]: { slug: 'index', html: documents.desktop.html, mobileHtml: documents.mobile.html, profiles: documents, scriptedLinks },
		} } ) );
		exportWebsiteCapture( {
			outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [],
			resolveDocumentSelection: () => ( { kind: 'device', id: 'fixture', defaultDocument: 'desktop', documents: profiles,
				rules: [ { userAgent: 'Mobile', document: 'mobile' }, { userAgent: 'Tablet', document: 'tablet' } ], evidence: 'Fixture device identities' } ),
		} );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		expect( $( 'video' ).length ).toBe( 1 );
		expect( $( `button[${ mediaAttributes.action }="play-media"]` ).length ).toBeGreaterThan( 0 );
		expect( $( `button[${ mediaAttributes.action }]` ).attr( mediaAttributes.target ) ).toBe( 'media-a-1' );
		expect( $( 'video' ).attr( mediaAttributes.key ) ).toBe( 'media-a-1' );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );

browserTest( 'reserves the bounded button slots for a share row after unrelated buttons', async ( { newPage } ) => {
	const page = await newPage();
	const unrelated = Array.from( { length: 12 }, ( _, i ) => `<button aria-label="Unrelated ${ i }"></button>` ).join( '' );
	const row = Array.from( { length: 5 }, ( _, i ) => `<button id="tool-${ i }"><svg aria-hidden="true"></svg></button>` ).join( '' );
	for ( const label of [ 'aria-label="Share this page"', '' ] ) {
		await page.setContent( `${ unrelated }<article><div role="group" ${ label }>${ row }</div></article>` );
		expect( await stampScriptedLinkCandidates( page ) ).toHaveLength( 8 );
		expect( await page.locator( '[role="group"] button[data-blocks-engine-capture-scripted-link]' ).count() ).toBe( 5 );
	}
} );

const mediaFixture = readFileSync( new URL( './screenshot/fixtures/background-video.webm', import.meta.url ) );
const mediaAttributes = {
	action: 'data-blocks-engine-capture-action', target: 'data-blocks-engine-capture-action-media',
	key: 'data-blocks-engine-capture-media-key', cover: 'data-blocks-engine-capture-media-cover',
};
const playerStyles = `<style>
	.player { position: relative; width: 220px; height: 120px; }
	.player video, .cover, .overlay { position: absolute; inset: 0; width: 100%; height: 100%; }
	.overlay { display: grid; place-items: center; }
</style>`;
const coveredPlayer = ( id: string ) => `<section class="player" id="${ id }"><div><video playsinline preload="none" src="/clip.webm"></video></div>
	<div class="cover"><picture><img alt="Poster"></picture><div class="overlay"><button type="button">Play</button></div></div></section>`;

browserTest( 'exports lazy covered playback with the same key in three device documents', async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/clip.webm' ) { response.setHeader( 'Content-Type', 'video/webm' ); response.end( mediaFixture ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><meta name="viewport" content="width=device-width">${ playerStyles }
			<main><h1></h1>${ Array.from( { length: 9 }, ( _, i ) => `<button type="button" aria-label="Copy ${ i }"></button>` ).join( '' ) }
			<div style="height:110vh"></div><div><div><div id="mount" style="height:120px"></div>
			<button type="button">Another choice</button></div><p>Shared text</p></div></main><script>
			const width = innerWidth;
			document.querySelector('h1').textContent = width > 1000 ? 'Desktop' : width > 550 ? 'Tablet' : 'Phone';
			const mount = document.querySelector('#mount');
			new IntersectionObserver(([entry], observer) => {
				if (!entry.isIntersecting) return;
				observer.disconnect();
				mount.innerHTML = ${ JSON.stringify( coveredPlayer( 'lazy' ) ) };
				const video = mount.querySelector('video');
				video.controls = width < 550;
				mount.querySelector('button').onclick = () => {
					mount.querySelector('.cover').remove();
					video.play().catch(() => {});
				};
			}).observe(mount);
		</script>` );
	} );
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'scripted-media-devices-' ) );
	const sourceUrl = `${ origin }/`;
	try {
		const viewports = [ { id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 402, height: 681 }, { id: 'tablet', width: 768, height: 900 } ];
		const result = await captureScreenshots( { urls: [ sourceUrl ], outputDir, viewports, settleMs: 0, captureImages: false, learnFluid: false } );
		expect( result.failed ).toBe( 0 );
		exportWebsiteCapture( {
			outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [],
			resolveDocumentSelection: () => ( { kind: 'device', id: 'media', defaultDocument: 'desktop', documents: viewports.map( v => v.id ),
				rules: [ { userAgent: 'Mobile', document: 'mobile' }, { userAgent: 'Tablet', document: 'tablet' } ], evidence: 'Fixture device identities' } ),
		} );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		const keys = new Set< string >();
		const players = $( 'section.player' );
		expect( players.length ).toBe( 3 );
		players.each( ( _, node ) => {
			const player = $( node );
			const button = player.find( 'button' );
			const key = button.attr( mediaAttributes.target );
			expect( button.attr( mediaAttributes.action ) ).toBe( 'play-media' );
			expect( key ).toBeTruthy();
			keys.add( key! );
			expect( player.find( 'video' ).attr( mediaAttributes.key ) ).toBe( key );
			expect( player.find( '.cover' ).attr( mediaAttributes.cover ) ).toBe( key );
			expect( player.find( '.overlay' ).attr( mediaAttributes.cover ) ).toBeUndefined();
		} );
		expect( keys.size ).toBe( 1 );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );

browserTest( 'records covered play buttons when the video under each cover also answers a click', async ( { serve } ) => {
	const ids = [ 'first', 'second' ];
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/clip.webm' ) { response.setHeader( 'Content-Type', 'video/webm' ); response.end( mediaFixture ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		// The player's own controls sit under the poster, where only a script reaches them.
		response.end( `<!doctype html><meta name="viewport" content="width=device-width">${ playerStyles }
			<style>.player video { cursor: pointer; } .row { display: flex; gap: 20px; }</style>
			<main><h1>Clips</h1><div class="row">${ ids.map( id => coveredPlayer( id ) ).join( '' ) }</div></main><script>
			for (const root of document.querySelectorAll('.player')) {
				const video = root.querySelector('video');
				video.addEventListener('play', () => root.querySelector('.cover')?.remove());
				video.onclick = root.querySelector('button').onclick = () => { video.play().catch(() => {}); };
			}
		</script>` );
	} );
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'scripted-media-under-cover-' ) );
	const sourceUrl = `${ origin }/`;
	try {
		await captureScreenshots( { urls: [ sourceUrl ], outputDir, viewports: [ { id: 'desktop', width: 1440, height: 900 } ], settleMs: 0, captureImages: false, learnFluid: false } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		for ( const id of ids ) {
			const button = $( `#${ id } button` );
			expect( button.attr( mediaAttributes.action ), id ).toBe( 'play-media' );
			expect( $( `#${ id } video` ).attr( mediaAttributes.key ), id ).toBe( button.attr( mediaAttributes.target ) );
			expect( $( `#${ id } .cover` ).length, id ).toBe( 1 );
		}
		expect( $.html() ).not.toMatch( /capture-media(?:-cover|-player)?-probe/ );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );

browserTest( 'records one playback target per press and restores removed and hidden covers', async ( { newPage, serve } ) => {
	// Two seconds of silent PCM; the audio test can seek without a codec dependency.
	const wav = Buffer.alloc( 44 + 32_000 );
	wav.write( 'RIFF', 0 ); wav.writeUInt32LE( wav.length - 8, 4 ); wav.write( 'WAVEfmt ', 8 );
	wav.writeUInt32LE( 16, 16 ); wav.writeUInt16LE( 1, 20 ); wav.writeUInt16LE( 1, 22 );
	wav.writeUInt32LE( 8_000, 24 ); wav.writeUInt32LE( 16_000, 28 ); wav.writeUInt16LE( 2, 32 ); wav.writeUInt16LE( 16, 34 );
	wav.write( 'data', 36 ); wav.writeUInt32LE( wav.length - 44, 40 );
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/clip.webm' ) { response.setHeader( 'Content-Type', 'video/webm' ); response.end( mediaFixture ); return; }
		if ( request.url === '/background.webm' ) { response.setHeader( 'Content-Type', 'video/webm' ); response.end( mediaFixture ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html>${ playerStyles }<main>
			${ coveredPlayer( 'first' ) }${ coveredPlayer( 'second' ) }
			<video id="background" autoplay muted loop src="/background.webm"></video>
			<audio id="audio" preload="auto" src="data:audio/wav;base64,${ wav.toString( 'base64' ) }"></audio><button id="listen">Listen</button>
			<button id="two">Two targets</button><button id="navigate">Navigate too</button>
			<video id="broken" preload="none" src="data:video/webm,invalid"></video><button id="reject">Broken video</button>
			<button id="autoplay">Background playback</button><button id="mixed">Play and open dialog</button><dialog>Dialog</dialog>
		</main><script>
			const presses = [];
			const play = node => node.play().catch(() => {});
			const byId = id => document.getElementById(id);
			for (const id of ['first', 'second']) {
				const root = byId(id);
				const video = root.querySelector('video');
				video.muted = true;
				root.querySelector('button').onclick = () => {
					presses.push(id);
					const cover = root.querySelector('.cover');
					if (id === 'first') cover.remove(); else cover.hidden = true;
					video.muted = false;
					play(video);
				};
			}
			byId('audio').addEventListener('loadeddata', () => { byId('audio').currentTime = 0.5; }, { once: true });
			byId('listen').onclick = () => { presses.push('listen'); play(byId('audio')); };
			byId('two').onclick = () => { play(byId('first').querySelector('video')); play(byId('second').querySelector('video')); };
			byId('navigate').onclick = () => { play(byId('first').querySelector('video')); history.pushState({}, '', '/other'); };
			byId('reject').onclick = () => play(byId('broken'));
			byId('autoplay').onclick = () => play(byId('background'));
			byId('mixed').onclick = () => { play(byId('audio')); const dialog = document.querySelector('dialog'); dialog.showModal(); dialog.close(); };
		</script>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	await expect.poll( () => page.locator( '#background' ).evaluate( node => ( node as HTMLMediaElement ).paused ) ).toBe( false );
	await expect.poll( () => page.locator( '#audio' ).evaluate( node => ( node as HTMLMediaElement ).currentTime ) ).toBe( 0.5 );
	const signatures = await stampScriptedLinkCandidates( page );
	const html = await page.content();
	const evidence = await probeScriptedLinks( page, signatures );
	const $ = cheerio.load( lowerScriptedLinks( html, evidence ) );
	const keys = [ 'first', 'second' ].map( id => {
		const root = $( `#${ id }` );
		const key = root.find( 'button' ).attr( mediaAttributes.target );
		expect( root.find( 'button' ).attr( mediaAttributes.action ) ).toBe( 'play-media' );
		expect( key ).toBeTruthy();
		expect( root.find( 'video' ).attr( mediaAttributes.key ) ).toBe( key );
		expect( root.find( '.cover' ).attr( mediaAttributes.cover ) ).toBe( key );
		return key;
	} );
	expect( new Set( keys ).size ).toBe( 2 );
	expect( $( '#listen' ).attr( mediaAttributes.action ) ).toBe( 'play-media' );
	expect( $( '#audio' ).attr( mediaAttributes.key ) ).toBe( $( '#listen' ).attr( mediaAttributes.target ) );
	expect( $( '#two,#navigate,#reject,#autoplay,#mixed' ).filter( `[${ mediaAttributes.action }]` ).length ).toBe( 0 );
	expect( $( '[data-blocks-engine-capture-media-probe],[data-blocks-engine-capture-media-cover-probe]' ).length ).toBe( 0 );
	expect( $( '#background' ).attr( mediaAttributes.key ) ).toBeUndefined();
	expect( await page.locator( '.cover:not([hidden])' ).count() ).toBe( 2 );
	expect( await page.locator( '.player video' ).evaluateAll( nodes => nodes.map( node => {
		const video = node as HTMLVideoElement;
		return [ video.paused, video.muted, video.currentTime ];
	} ) ) ).toEqual( [ [ true, true, 0 ], [ true, true, 0 ] ] );
	expect( await page.locator( '#audio' ).evaluate( node => {
		const audio = node as HTMLMediaElement;
		return [ audio.paused, audio.currentTime ];
	} ) ).toEqual( [ true, 0.5 ] );
	expect( await page.evaluate( 'presses' ) ).toEqual( [ 'first', 'second', 'listen' ] );
	expect( page.url() ).toBe( `${ origin }/` );
}, 20_000 );

browserTest( 'records playback while an embedded frame sends its own requests', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/clip.webm' ) { response.setHeader( 'Content-Type', 'video/webm' ); response.end( mediaFixture ); return; }
		if ( request.method === 'POST' ) { response.statusCode = 204; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( request.url === '/embed' ? '<script>setInterval(() => fetch("/log", { method: "POST" }), 40);</script>' : `<!doctype html>${ playerStyles }<main>
			${ coveredPlayer( 'first' ) }${ coveredPlayer( 'second' ) }${ coveredPlayer( 'reports' ) }</main><iframe src="/embed"></iframe><script>
			for (const root of document.querySelectorAll('.player')) root.querySelector('button').onclick = () => {
				root.querySelector('.cover').remove();
				root.querySelector('video').play().catch(() => {});
				if (root.id === 'reports') fetch('/enrol', { method: 'POST' });
			};
		</script>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	const signatures = await stampScriptedLinkCandidates( page );
	const evidence = await probeScriptedLinks( page, signatures );
	expect( Object.values( evidence.actions ?? {} ).map( action => action.kind ) ).toEqual( [ 'play-media', 'play-media' ] );
	// The page's own request is not the frame's: that press stays unproven.
	expect( Object.keys( evidence.unconfirmedPlays ?? {} ) ).toEqual( [ '2' ] );
	expect( evidence.reasons ).toEqual( { 'page-effect': 1 } );
}, 20_000 );

browserTest( 'records the next play button while the cover put back on the last one reloads its poster', async ( { newPage, serve } ) => {
	const posters: string[] = [];
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/clip.webm' ) { response.setHeader( 'Content-Type', 'video/webm' ); response.end( mediaFixture ); return; }
		if ( request.url?.startsWith( '/poster' ) ) { posters.push( request.url ); response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html>${ playerStyles }<main>${ coveredPlayer( 'first' ) }${ coveredPlayer( 'second' ) }</main><script>
			customElements.define('late-poster', class extends HTMLElement {
				connectedCallback() {
					if (window.pressed) for (let i = 0; i < 12; i++) setTimeout(() => { new Image().src = '/poster-' + i + '.jpg'; }, i * 40);
				}
			});
			for (const root of document.querySelectorAll('.player')) {
				if (root.id === 'first') root.querySelector('.cover').append(document.createElement('late-poster'));
				root.querySelector('button').onclick = () => {
					window.pressed = true;
					root.querySelector('.cover').remove();
					root.querySelector('video').play().catch(() => {});
				};
			}
		</script>` );
	} );
	const page = await newPage();
	await page.goto( origin );
	const evidence = await probeScriptedLinks( page, await stampScriptedLinkCandidates( page ) );
	expect( posters.length ).toBeGreaterThan( 0 );
	expect( evidence.resolved ).toBe( 2 );
	expect( evidence.reasons ).toBeUndefined();
}, 20_000 );

it( 'confirms a play press another request blurred only from the same button and media on another device', () => {
	const clean = ( key: string, control: string ) => ( { candidates: 1, resolved: 1, unresolved: 0, links: {}, actions: { 4: { kind: 'play-media' as const, key, cover: '9', control } } } );
	const blurred = () => ( { candidates: 2, resolved: 0, unresolved: 2, links: {}, reasons: { 'page-effect': 2 }, unconfirmedPlays: { 1: { key: 'media-a-1', cover: '3', control: 'play' } } } );
	const confirmed = confirmMediaPresses( { desktop: blurred(), mobile: clean( 'media-a-1', 'play' ) } );
	// Its own cover, not the other device's.
	expect( confirmed.desktop ).toEqual( { candidates: 2, resolved: 1, unresolved: 1, links: {}, reasons: { 'page-effect': 1 },
		actions: { 1: { kind: 'play-media', key: 'media-a-1', cover: '3', control: 'play' } } } );
	expect( confirmed.mobile ).toEqual( clean( 'media-a-1', 'play' ) );
	for ( const other of [ clean( 'media-b-1', 'play' ), clean( 'media-a-1', 'play-and-enrol' ), blurred() ] ) {
		expect( confirmMediaPresses( { desktop: blurred(), mobile: other } ).desktop ).toEqual( blurred() );
	}
} );

browserTest( 'only stamps a bounded number of distinct plain buttons', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( '<button aria-label="Repeated"></button>'.repeat( 30 ) +
		Array.from( { length: 20 }, ( _, i ) => `<button aria-label="Action ${ i }"></button>` ).join( '' ) +
		'<span role="link">Destination</span>' );
	const signatures = await stampScriptedLinkCandidates( page );
	expect( signatures ).toHaveLength( 9 );
	const stamp = 'data-blocks-engine-capture-scripted-link';
	expect( await page.locator( `button[aria-label="Repeated"][${ stamp }]` ).count() ).toBe( 1 );
	expect( await page.locator( `[role="link"][${ stamp }]` ).count() ).toBe( 1 );
} );

describe( 'scripted links of every device', () => {
	const button = ( index: number, name: string, extra = '' ) => `<button class="share" aria-label="Share on ${ name }" data-blocks-engine-node-id="n${ index }${ extra }" data-blocks-engine-capture-scripted-link="${ index }"><svg><path d="M0 0"></path></svg></button>`;
	const evidence = ( links: Record< string, string >, more: Partial< ScriptedLinkEvidence > = {} ): ScriptedLinkEvidence => ( { candidates: 2, resolved: Object.keys( links ).length, unresolved: 2 - Object.keys( links ).length, links, newWindows: Object.keys( links ), ...more } );
	const desktop = `<main>${ button( 0, 'Here' ) }${ button( 1, 'There' ) }</main>`, mobile = `<main>${ button( 0, 'There', 'm' ) }${ button( 1, 'Here', 'm' ) }</main>`;
	const here = 'https://here.test/?u=1', there = 'https://there.test/?u=1';

	it( 'gives a device whose own probe did not run the same buttons\' links', () => {
		const shared = shareScriptedLinks( { desktop: evidence( { 0: here, 1: there }, { buttonStyles: { 0: 'padding:1px;' } } ) }, { desktop, mobile } )!;
		expect( shared.mobile ).toMatchObject( { resolved: 2, unresolved: 0, links: { 0: there, 1: here }, buttonStyles: { 1: 'padding:1px;' } } );
		const $ = cheerio.load( lowerScriptedLinks( mobile, shared.mobile, shared ) );
		expect( $( 'a[target="_blank"]' ).toArray().map( link => [ $( link ).attr( 'aria-label' ), link.attribs.href ] ) ).toEqual( [ [ 'Share on There', there ], [ 'Share on Here', here ] ] );
	} );

	it( 'fills in only what a device that ran out of time did not see', () => {
		const own = 'https://there.test/phone', shared = shareScriptedLinks( { desktop: evidence( { 0: here, 1: there } ), mobile: evidence( { 0: own }, { reasons: { budget: 1 } } ) }, { desktop, mobile } )!;
		expect( shared.mobile!.links ).toEqual( { 0: own, 1: here } );
	} );

	it.each( [
		[ 'the button reads otherwise', { desktop: evidence( { 0: here } ) }, { desktop, mobile: `<main>${ button( 0, 'Us' ) }</main>` } ],
		[ 'the page holds the button twice', { desktop: evidence( { 0: here } ) }, { desktop, mobile: `<main>${ button( 0, 'Here' ) }${ button( 1, 'Here' ) }</main>` } ],
		[ 'two devices saw it lead elsewhere', { desktop: evidence( { 0: here } ), tablet: evidence( { 0: there } ) }, { desktop, tablet: desktop, mobile } ],
		[ 'the device saw that it does nothing', { desktop: evidence( { 1: there } ), mobile: evidence( {}, { inertControls: [ '0' ], reasons: { 'no-navigation': 1 } } ) }, { desktop, mobile } ],
	] as Array< [ string, Record< string, ScriptedLinkEvidence >, Record< string, string > ] > )( 'takes nothing when %s', ( _case, profiles, documents ) => {
		expect( shareScriptedLinks( profiles, documents )!.mobile?.links ?? {} ).toEqual( {} );
	} );
} );
