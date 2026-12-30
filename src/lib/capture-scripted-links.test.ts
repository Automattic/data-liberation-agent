import { createServer } from 'node:http';
import { observeWindowOpens, suppressProbeWindows } from './screenshot/probe-guards.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect, it, vi } from 'vitest';
import { captureWebsite } from '../index.js';
import { exportWebsiteCapture } from './capture-export.js';
import { readResolvedPage } from './site-includes.js';
import { useShippedSettleWindows } from '../../test/settle-windows.js';
import { it as browserTest } from '../../test/browser.js';
import { lowerScriptedLinks, probeInertFooterButtons, probeScriptedLinks, stampScriptedLinkCandidates } from './screenshot/scripted-links.js';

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
		'<div role="link" tabindex="0" id="control" class="card">Nothing</div>';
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
</script><footer><button type="button" id="place">Place</button></footer></body></html>`;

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
		// The shared-chrome probe pressed the footer button; both captured routes carry its mark.
		for ( const route of [ '', 'work' ] ) {
			const button = cheerio.load( readResolvedPage( website, join( website, route, 'index.html' ) ) )( 'button#place' );
			expect( button.attr( 'data-blocks-engine-capture-inert-control' ), route ).toBe( 'true' );
		}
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
	expect( evidence.reasons ).toMatchObject( { missing: 1, 'no-navigation': 1, 'page-effect': 1 } );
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
			<button onclick="navigator.clipboard.writeText('one'); document.querySelector('form').requestSubmit()">Copy and submit</button>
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

browserTest( 'marks a button inert only after a second press also does nothing', async ( { newPage, serve } ) => {
	useShippedSettleWindows();
	const { origin } = await serve( ( _request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><style>main{height:3000px}</style><main>
			<section><button id="top" onclick="scrollTo(0, 0)">To the top</button></section>
			<section><button id="late" onclick="setTimeout(() => document.body.dataset.late = '1', 1800)">Late</button></section>
			<section><button id="pointer">Pointer</button></section>
			<section><button id="request" onclick="send('/ping')">Request</button></section>
			<section><button id="answer">Next question</button><input></section>
			<section><button id="previous">Previous</button><button id="next" onclick="this.dataset.count = '1'">Next</button></section>
		</main><footer><div><button type="button" id="place" aria-label="Place"><svg width="9" height="9"></svg>Place</button></div></footer>
		<script>window.send = window.fetch; Object.defineProperty(window, 'fetch', { value: window.fetch, writable: false, configurable: false });
		document.querySelector('#pointer').addEventListener('pointerdown', () => { document.body.dataset.opened = '1'; });
		addEventListener('scroll', () => { document.body.className = 'scrolled'; setTimeout(() => { document.body.className = ''; }, 3000); });
		document.querySelector('#place').addEventListener('click', () => { window.presses = (window.presses || 0) + 1; });</script>` );
	} );
	const probe = async ( budgetMs?: number, known?: string[] ) => {
		const page = await newPage();
		await page.goto( origin );
		const signatures = await stampScriptedLinkCandidates( page );
		const html = await page.content();
		const evidence = await probeScriptedLinks( page, signatures, budgetMs, undefined, known );
		const $ = cheerio.load( lowerScriptedLinks( html, evidence ) );
		return { evidence, presses: await page.evaluate( () => ( window as { presses?: number } ).presses ?? 0 ),
			inert: $( '[data-blocks-engine-capture-inert-control="true"]' ).toArray().map( node => $( node ).attr( 'id' ) ) };
	};
	const first = await probe( 60_000 );
	expect( first.inert ).toEqual( [ 'place' ] );
	expect( first.presses ).toBe( 2 );
	expect( first.evidence ).toMatchObject( { resolved: 0, reasons: { inert: 1, 'no-navigation': 5, 'page-effect': 2 } } );
	// The chrome probe presses footer buttons once; a route marks its own only from that result.
	const page = await newPage();
	await page.goto( origin );
	const dead = await probeInertFooterButtons( page );
	expect( dead ).toHaveLength( 1 );
	expect( await probe( 60_000, dead ) ).toMatchObject( { inert: [ 'place' ], presses: 0 } );
	expect( await probe( 60_000, [] ) ).toMatchObject( { inert: [], presses: 0 } );
	// Without time for a press, or for the second one, nothing is claimed.
	expect( ( await probe( 1_000 ) ).inert ).toEqual( [] );
}, 90_000 );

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
