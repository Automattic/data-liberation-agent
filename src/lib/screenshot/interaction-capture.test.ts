import { existsSync } from 'node:fs';
import { chromium as playwrightChromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { useShippedSettleWindows } from '../../../test/settle-windows.js';
import { captureRouteNavigation, captureTriggeredDialogs, type CapturedDialogInteraction } from './interaction-capture.js';
import { runSteps } from './capture-steps.js';
import { createPhaseBudget } from './phase-budget.js';
import { createPostBaselineState, postBaselineSteps, retainPartialPostBaseline } from './post-baseline-steps.js';
import { applySourceCleanup, cleanupPolicy } from '../source-cleanup.js';
import { popupInteractionLosses, wireCapturedDialogs, wireCapturedRouteNavigation } from '../static-dialogs.js';
import { INTERACTION_STATES_SCHEMA } from '../diagnostics/schemas.js';
import { mergeInteractionReports } from './interaction-report-merge.js';

// Browser-backed tests skip — not fail — in checkouts without Playwright's
// Chromium (`npm install` does not download it; `npm run setup:browser` does).
const skipBrowserTests = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( playwrightChromium.executablePath() );

it.skipIf( skipBrowserTests )( 'does not record a provider dialog identified only after it opened', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	await page.setContent( `<!doctype html><header><button id="login" aria-haspopup="dialog">Sign in</button></header><main>Body</main>
	<script>document.getElementById('login').addEventListener('click',()=>{
	const dialog=document.createElement('div');dialog.id='signup';dialog.setAttribute('role','dialog');
	dialog.style.cssText='position:fixed;inset:0;background:#fff';dialog.innerHTML='<p>Create an account</p>';
	document.body.append(dialog);
	// Past the sweep that precedes detection; the cleanup observer does not watch this attribute.
	setTimeout(()=>{dialog.dataset.testid='provider-login';},150);
	});</script>` );
	await applySourceCleanup( page, cleanupPolicy( [ { id: 'provider-login', category: 'provider-service', selector: '[data-testid="provider-login"]' } ] ) );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( report.states.map( state => [ state.trigger.id, state.status ] ) ).toEqual( [ [ 'login', 'no-dialog' ] ] );
	expect( await page.locator( '#signup' ).isVisible() ).toBe( false );
} );

it.skipIf( skipBrowserTests )( 'captures a side drawer as modal when it hides the rest of the page without aria-modal', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	{
		await page.setContent( `<!doctype html><main id="page"><header><button id="cart" aria-label="Open cart">Cart</button></header><p>Body</p></main><section aria-live="polite">Saved</section>
		<script>
		const page=document.getElementById('page');
		const close=()=>{document.querySelectorAll('.drawer,.shade').forEach(node=>node.remove());page.removeAttribute('aria-hidden');};
		document.getElementById('cart').addEventListener('click',()=>{
		document.body.insertAdjacentHTML('beforeend','<div class="shade" aria-hidden="true" style="position:fixed;inset:0;background:#0008"></div><div class="drawer" id="cart-drawer" role="dialog" aria-label="Cart" style="position:fixed;top:0;right:0;width:400px;height:100%;background:#fff"><h2>Your cart</h2><p>Nothing here yet.</p><button id="close" aria-label="Close">Close</button></div>');
		page.setAttribute('aria-hidden','true');
		document.getElementById('close').addEventListener('click',close);});
		document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});
		</script>` );
		const report = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect( report.states.find( item => item.trigger.id === 'cart' ) ).toMatchObject( { status: 'captured', dialog: { role: 'dialog', ariaModal: false, presentation: 'modal' } } );
	}
} );

it.skipIf( skipBrowserTests )( 'replays a dropdown in its observed flow slot with verified ancestor paint and closed restoration', async ({ newPage }) => {

	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	{
		await page.setContent( `<!doctype html><style>
		body{margin:0}header{position:fixed;top:0;width:390px;box-sizing:border-box}
		.closed{background:transparent}.opened{background:rgba(2,6,23,.85)}
		nav{height:64px}.panel{height:200px;display:flex;flex-direction:column}
		</style><header id="header" class="closed" style="padding: 0px;"><nav><button id="toggle" aria-label="Toggle menu">Menu</button></nav><span id="tail"></span></header><main>Body</main>
		<script>document.getElementById('toggle').addEventListener('click',e=>{e.preventDefault();
		const header=document.getElementById('header'),existing=document.getElementById('menu');
		if(existing){existing.remove();header.className='closed';header.style.padding='0px';return;}
		const panel=document.createElement('div');panel.id='menu';panel.className='panel';
		panel.innerHTML='<a href="#one">One</a><a href="#two">Two</a>';
		header.insertBefore(panel,document.getElementById('tail'));header.className='opened';header.style.padding='4px';
		});</script>` );
		const measure = () => page.locator( '#header' ).evaluate( element => ( {
			height: element.getBoundingClientRect().height,
			background: getComputedStyle( element ).backgroundColor,
			className: element.getAttribute( 'class' ),
			style: element.getAttribute( 'style' ),
		} ) );
		const closed = await measure();
		await page.locator( '#toggle' ).click();
		const opened = await measure();
		await page.locator( '#toggle' ).click();
		const report = await captureTriggeredDialogs( page, 'https://example.test/' );
		const state = report.states.find( item => item.trigger.id === 'toggle' );
		expect( state?.dialog ).toMatchObject( {
			presentation: 'dropdown',
			ancestorState: { status: 'verified', placement: { parentSelector: '#header', beforeSelector: '#tail', position: 'static' } },
		} );
		expect( await measure() ).toEqual( closed );
		const baseline = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
		await page.setContent( wireCapturedDialogs( baseline, report.states ) );
		await page.locator( '#toggle' ).click();
		expect( await measure() ).toEqual( opened );
		expect( await page.locator( '#header > [data-blocks-engine-capture-dialog-panel] + #tail' ).count() ).toBe( 1 );
		await page.keyboard.press( 'Escape' );
		expect( await measure() ).toEqual( closed );
		expect( await page.locator( '#toggle' ).evaluate( element => element === document.activeElement ) ).toBe( true );
	}
}, 30_000 );

it.skipIf( skipBrowserTests )( 'records where script placed a menu against its button, and nothing for a menu that CSS places', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	await page.setContent( `<!doctype html><style>
		body{margin:0}article{position:relative;height:300px}article button{position:absolute;top:200px;right:35px;width:24px;height:24px}
		#popovers{position:relative}.menu{position:absolute;width:200px;height:52px;background:#fff}
		header{position:relative;height:60px}.sub{position:absolute;top:100%;left:0;width:200px;height:52px}
		</style><header><button id="shop" aria-haspopup="menu" aria-expanded="false">Shop</button></header>
		<div id="popovers"><article><button id="more" aria-haspopup="menu" aria-expanded="false" aria-label="More">+</button></article></div>
		<script>
		const wire=(id,host,open)=>{const button=document.getElementById(id);let menu;const close=()=>{menu?.remove();menu=undefined;button.setAttribute('aria-expanded','false');};
		button.addEventListener('click',()=>{if(menu)return close();menu=document.createElement('div');menu.setAttribute('role','menu');menu.innerHTML='<button role="menuitem">Share</button>';open(menu,button);document.querySelector(host).append(menu);button.setAttribute('aria-expanded','true');});
		document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});};
		wire('more','#popovers',(menu,button)=>{menu.className='menu';menu.style.top=button.offsetTop+29+'px';menu.style.right='64px';});
		wire('shop','header',menu=>{menu.className='sub';});
		</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	const dialog = ( id: string ) => report.states.find( item => item.trigger.id === id )?.dialog;
	expect( dialog( 'more' ) ).toMatchObject( { presentation: 'dropdown', anchor: { x: -205, y: 29 } } );
	expect( dialog( 'shop' ) ).toMatchObject( { presentation: 'dropdown' } );
	expect( dialog( 'shop' ) ).not.toHaveProperty( 'anchor' );
	const wired = wireCapturedDialogs( ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' ), report.states );
	expect( wired.match( /data-blocks-engine-capture-dialog-anchor="[^"]*"/g ) ).toEqual( [ 'data-blocks-engine-capture-dialog-anchor="{&quot;x&quot;:-205,&quot;y&quot;:29}"' ] );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'records one side for a menu that opens where the window has room, on every row of a list', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 1000, height: 800 } } );
	const row = ( id: string ) => `<article><button id="${ id }" aria-haspopup="menu" aria-expanded="false" aria-label="Share ${ id }">+</button><ul id="${ id }-menu" role="menu" hidden><li role="menuitem">Copy link</li></ul></article>`;
	await page.setContent( `<!doctype html><style>
		body{margin:0}article{height:360px}article button{width:24px;height:24px}
		ul{position:absolute;margin:0;width:200px;height:200px;background:#fff}
		</style><main>${ [ 'one', 'two', 'three', 'four' ].map( row ).join( '' ) }<div style="height:900px"></div></main>
		<script>for(const button of document.querySelectorAll('button')){const menu=document.getElementById(button.id+'-menu');
		const close=()=>{menu.hidden=true;button.setAttribute('aria-expanded','false');};
		button.addEventListener('click',()=>{if(!menu.hidden)return close();const at=button.getBoundingClientRect();
		const top=at.bottom+200<=innerHeight?at.top:at.bottom-200;
		menu.style.left=at.left+'px';menu.style.top=top+scrollY+'px';menu.hidden=false;button.setAttribute('aria-expanded','true');});
		document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});}</script>` );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( report.states.map( state => [ state.trigger.id, state.dialog?.anchor ] ) ).toEqual( [ 'one', 'two', 'three', 'four' ].map( id => [ id, { x: 0, y: 0 } ] ) );
}, 30_000 );

// The header button is also a route candidate, and a framework mounts the menu
// and swaps the icon component on each press, so nothing rests in the page.
it.skipIf( skipBrowserTests )( 'captures and replays an in-flow menu whose button was first probed as a route control', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	await page.setContent( `<!doctype html><style>body{margin:0}button{width:48px;height:48px}</style>
		<div><header><nav><button aria-label="Toggle menu"><svg class="menu" width="24" height="24"><path d="M4 6h16"/></svg></button></nav></header><main>Body</main></div>
		<script>const header=document.querySelector('header'),button=document.querySelector('button');let menu;
		button.onclick=()=>{const open=!menu;header.classList.toggle('solid',open);
		button.innerHTML='<svg class="'+(open?'x':'menu')+'" width="24" height="24"><path d="'+(open?'M18 6 6 18':'M4 6h16')+'"/></svg>';
		if(open){menu=document.createElement('div');menu.innerHTML='<a href="/about" style="display:block;height:80px">About</a>';header.append(menu);}else{menu.remove();menu=undefined;}};</script>` );
	const report = await captureTriggeredDialogs( page, page.url() );
	expect( await page.locator( 'header a' ).count() ).toBe( 0 );
	const state = report.states.find( item => item.trigger.label === 'Toggle menu' );
	expect( state ).toMatchObject( { status: 'captured', dialog: { role: 'menu', ancestorState: { status: 'verified' } } } );

	const baseline = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
	await page.setContent( wireCapturedDialogs( baseline, report.states ) );
	const button = page.locator( 'button[aria-label*="menu"]' ).first();
	const shown = async () => [ await page.locator( 'header' ).getAttribute( 'class' ), await page.getByRole( 'link', { name: 'About' } ).isVisible() ];
	const closed = await shown();
	expect( closed[ 1 ] ).toBe( false );
	await button.click();
	expect( await shown() ).toEqual( [ 'solid', true ] );
	await button.click();
	expect( await shown() ).toEqual( closed );
} );

// The header button is also a route candidate, and the open drawer covers it.
it.skipIf( skipBrowserTests )( 'captures an off-canvas menu whose opener was first probed as a route control', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	await page.setContent( `<!doctype html><style>
		body{margin:0}header{height:60px}header button{width:48px;height:48px;padding:0}header span{display:block;height:48px}
		#site-menu{position:fixed;top:0;left:0;width:340px;height:100%;background:#fff;z-index:10;transition:transform 200ms;transform:translateX(-100%)}
		</style><header><button class="opener"><span data-action="toggle" data-target="site-menu"><svg width="22" height="14"><title>open navigation</title></svg></span></button>
		<nav id="site-menu"><ul><li><a href="/about">About</a></li><li><a href="/contact">Contact</a></li></ul></nav></header><main>Body</main>
		<script>document.addEventListener('click',event=>{const control=event.target.closest('[data-action="toggle"]');if(!control)return;
		const menu=document.getElementById(control.dataset.target);menu.style.transform=menu.style.transform==='translateX(0%)'?'translateX(-100%)':'translateX(0%)';});</script>` );
	const report = await captureTriggeredDialogs( page, page.url() );
	const state = report.states.find( item => item.trigger.label === 'open navigation' );
	expect( state ).toMatchObject( { status: 'captured', dialog: { id: 'site-menu', role: 'menu', presentation: 'modal' } } );
	// The probes leave the drawer closed.
	expect( await page.locator( '#site-menu' ).evaluate( element => element.getBoundingClientRect().right ) ).toBe( 0 );

	const baseline = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
	await page.setContent( wireCapturedDialogs( baseline, report.states ) );
	const opener = page.locator( '.opener' ), link = page.getByRole( 'link', { name: 'About' } );
	expect( await link.isVisible() ).toBe( false );
	await opener.click();
	expect( await opener.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
	expect( await link.isVisible() ).toBe( true );
	await page.keyboard.press( 'Escape' );
	expect( await opener.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
	expect( await link.isVisible() ).toBe( false );
}, 30_000 );

/** A header whose icon-only plain element opens a scaled-away link panel through a class on their ancestor. */
const iconMenuPage = ( opener: string, panel = '<a href="/one">One</a><a href="/two">Two</a><a href="/three">Three</a>' ) => `<!doctype html><style>
	body{margin:0}.bar{position:relative;height:80px;display:flex;justify-content:flex-end}
	.opener{position:relative;z-index:5;width:48px;height:48px;cursor:pointer}.opener i{position:absolute;inset:12px;background:#111}
	.opener .shut{opacity:0}.shell.is-open .shut{opacity:1}.shell.is-open .bars{opacity:0}
	.panel{position:absolute;top:0;left:0;width:100%;height:100vh;transform:scale(0);opacity:0;z-index:5}
	.shell.is-open .panel{transform:scale(1);opacity:1;background:#fff}.panel a{display:block;height:40px}
	</style><div id="page" tabindex="-1"><div class="shell"><header class="bar" role="banner"><div class="panel"><nav>${ panel }</nav></div>${ opener }</header></div><main>Body</main></div>
	<script>document.querySelector('.opener').addEventListener('click',()=>{window.probed=true;document.querySelector('.shell').classList.toggle('is-open');});</script>`;

for ( const [ width, wrappers ] of [ [ 390, 0 ], [ 1440, 0 ], [ 390, 12 ] ] as const ) it.skipIf( skipBrowserTests )( `captures a menu opened by an icon-only plain element at ${ width }px below ${ wrappers } wrappers`, async ({ newPage }) => {
	const page = await newPage( { viewport: { width, height: 844 } } );
	const source = iconMenuPage( '<div class="opener"><i class="bars"></i><i class="shut"></i></div>' );
	await page.setContent( source.replace( '<div id="page"', '<div>'.repeat( wrappers ) + '<div id="page"' ).replace( '\n\t<script>', '</div>'.repeat( wrappers ) + '\n\t<script>' ) );
	const report = await captureTriggeredDialogs( page, 'https://example.test/' );
	expect( report.states ).toHaveLength( 1 );
	expect( report.states[ 0 ] ).toMatchObject( { status: 'captured', dialog: { role: 'menu', ancestorState: { status: 'verified' } } } );
	expect( await page.locator( '.shell' ).getAttribute( 'class' ) ).toBe( 'shell' );

	const baseline = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
	await page.setContent( wireCapturedDialogs( baseline, report.states ) );
	const link = page.getByRole( 'link', { name: 'One' } ), opener = page.locator( '.opener' );
	const box = () => page.locator( '.panel' ).evaluate( element => { const rect = element.getBoundingClientRect(); return [ rect.x, rect.y, rect.width, rect.height ]; } );
	expect( await link.isVisible() ).toBe( false );
	await page.keyboard.press( 'Tab' );
	expect( await page.getByRole( 'button', { name: 'Menu' } ).evaluate( element => element === document.activeElement ) ).toBe( true );
	await page.keyboard.press( 'Enter' );
	expect( await opener.getAttribute( 'aria-expanded' ) ).toBe( 'true' );
	expect( await link.isVisible() ).toBe( true );
	expect( await box() ).toEqual( [ 0, 0, width, 844 ] );
	await page.keyboard.press( 'Escape' );
	expect( await link.isVisible() ).toBe( false );
	await opener.click();
	expect( await link.isVisible() ).toBe( true );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'captures a menu opened by a link that has no href', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	await page.setContent( `<!doctype html><style>
		body{margin:0}#drawer{height:0;overflow:hidden}#drawer.open{height:160px}#drawer a{display:block;height:40px}
		header{height:60px}#toggle a{cursor:pointer}
		</style><div id="page"><div id="drawer"><nav><ul><li><a href="/one">One</a></li><li><a href="/two">Two</a></li><li><a href="/three">Three</a></li></ul></nav></div>
		<header><nav id="toggle"><ul><li><a>Menu</a></li></ul></nav><a href="/">Logo</a></header><main>Body</main></div>
		<script>document.querySelector('#toggle a').addEventListener('click',()=>document.getElementById('drawer').classList.toggle('open'));</script>` );
	const report = await captureTriggeredDialogs( page, page.url() );
	expect( report.states ).toHaveLength( 1 );
	expect( report.states[ 0 ] ).toMatchObject( { status: 'captured', trigger: { tag: 'a', label: 'Menu' } } );
	expect( await page.locator( '#drawer' ).evaluate( element => element.classList.contains( 'open' ) ) ).toBe( false );

	const baseline = ( await page.content() ).replace( /<script>[\s\S]*?<\/script>/g, '' );
	await page.setContent( wireCapturedDialogs( baseline, report.states ) );
	const link = page.getByRole( 'link', { name: 'One' } );
	expect( await link.isVisible() ).toBe( false );
	await page.locator( '#toggle a' ).click();
	expect( await link.isVisible() ).toBe( true );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'leaves an icon-only header element alone when no group of links is concealed', async ({ newPage }) => {
	const page = await newPage( { viewport: { width: 390, height: 844 } } );
	await page.setContent( iconMenuPage( '<div class="opener"><i class="bars"></i></div>', '<p>Notice</p>' ) );
	expect( ( await captureTriggeredDialogs( page, 'https://example.test/' ) ).states ).toEqual( [] );
	expect( await page.evaluate( () => 'probed' in window ) ).toBe( false );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'turns observed mobile client-routed tabs into native, keyboard-accessible routes without converting actions', async ({ newPage }) => {

	const origin = 'https://route-tabs.test';
	const source = `<!doctype html><html><head><style>
		#bottom { display:flex; position:fixed;bottom:0;background:white }
		@media(min-width:1000px){#bottom{display:none}}
	</style></head><body><nav id="bottom" aria-label="Pages">
		<button id="home" type="button">Home</button><button id="services" type="button">Services</button>
		<button id="resources" type="button">Resources</button><button id="contact" type="button">Contact</button>
		<button id="action" type="button">Refresh</button>
	</nav><button id="outside" type="button">Other action</button><main><h1>Home</h1></main>
	<script>document.querySelectorAll('#bottom button:not(#action),#outside').forEach(button=>button.addEventListener('click',e=>{e.preventDefault();
		const path=button.id==='home'?'/':'/'+button.id;history.pushState({},'',path);
		document.querySelector('h1').textContent=button.textContent;
	}));document.querySelector('#action').onclick=()=>document.body.dataset.refreshed='yes';</script></body></html>`;
	{
		for ( const width of [ 390, 768, 1440 ] ) {
			const page = await newPage( { viewport: { width, height: 900 } } );
			await page.route( `${ origin }/**`, route => route.fulfill( { contentType: 'text/html', body: `<h1>${ new URL( route.request().url() ).pathname }</h1>` } ) );
			await page.goto( `${ origin }/` );
			await page.setContent( source );
			const routes = await captureRouteNavigation( page, `${ origin }/` );
			if ( width < 1000 ) {
				expect( routes.map( route => [ route.id, route.url ] ) ).toEqual( [
					[ 'services', `${ origin }/services` ], [ 'resources', `${ origin }/resources` ], [ 'contact', `${ origin }/contact` ],
				] );
				expect( page.url() ).toBe( `${ origin }/` );
				const portable = wireCapturedRouteNavigation( source.replace( /<script>[\s\S]*?<\/script>/, '' )
					.replace( '</body>', '<div class="fixed z-100" style="position:fixed;z-index:100;bottom:0;right:0;width:50%;height:70px"></div></body>' ), routes );
				await page.setContent( portable );
				expect( await page.locator( '.fixed.z-100' ).count() ).toBe( 0 );
				const link = page.getByRole( 'link', { name: 'Services' } );
				expect( await link.getAttribute( 'href' ) ).toBe( `${ origin }/services` );
				expect( await page.locator( '#action' ).evaluate( el => el.tagName ) ).toBe( 'BUTTON' );
				expect( await page.locator( '#outside' ).evaluate( el => el.tagName ) ).toBe( 'BUTTON' );
				await link.focus();
				await page.keyboard.press( 'Enter' );
				await page.waitForURL( `${ origin }/services` );
				await page.setContent( portable );
				await page.getByRole( 'link', { name: 'Resources' } ).click();
				await page.waitForURL( `${ origin }/resources` );
				const otherGroup = '<nav><button>Home</button><button>Services</button></nav>';
				const duplicated = wireCapturedRouteNavigation(
					source.replace( /<script>[\s\S]*?<\/script>/, '' ).replace( '</body>', `<div>${ source.match( /<nav[\s\S]*?<\/nav>/ )?.[ 0 ] }</div>${ otherGroup }</body>` ),
					routes
				);
				await page.setContent( duplicated );
				expect( await page.locator( 'nav a#services' ).count() ).toBe( 2 );
				expect( await page.locator( 'nav button#services' ).count() ).toBe( 0 );
				expect( await page.locator( 'nav button' ).filter( { hasText: 'Services' } ).count() ).toBe( 1 );
				await page.goto( `${ origin }/services` );
				await page.setContent( source );
				const fromServices = await captureRouteNavigation( page, `${ origin }/services` );
				expect( fromServices.find( route => route.label === 'Home' )?.url ).toBe( `${ origin }/` );
			} else expect( routes ).toEqual( [] );
			await page.close();
		}
	}
}, 30_000 );

it.skipIf( skipBrowserTests )( 'probes router-driven nav anchors that name no other document without reloading the page', async ({ newPage }) => {
	const origin = 'https://route-anchors.test';
	const page = await newPage( { viewport: { width: 1200, height: 800 } } );
	await page.route( `${ origin }/**`, route => route.fulfill( { contentType: 'text/html', body: '<nav><ul><li><a href="">Home</a></li></ul></nav>' } ) );
	await page.goto( `${ origin }/` );
	await page.evaluate( () => { ( window as typeof window & { prepared?: boolean } ).prepared = true; } );
	await page.setContent( `<nav><ul><li><a id="home" href="">Home</a></li><li><a id="contact">Contact</a></li><li><a id="self" href="/">Shop</a></li>
		<li><a id="real" href="/real">Real</a></li><li><a id="toggle" href="" aria-expanded="false">Menu</a></li><li><a id="jump" href="#top">Top</a></li></ul></nav>
		<script>for (const id of ['contact','self','real','toggle','jump']) document.getElementById(id).addEventListener('click', e => { e.preventDefault(); history.pushState({}, '', '/' + id); });</script>` );
	const routes = await captureRouteNavigation( page, `${ origin }/` );
	expect( routes.map( route => [ route.id, route.url, route.siblings ] ) ).toEqual( [
		[ 'contact', `${ origin }/contact`, [ 'Home', 'Contact', 'Shop', 'Real', 'Menu', 'Top' ] ],
		[ 'self', `${ origin }/self`, [ 'Home', 'Contact', 'Shop', 'Real', 'Menu', 'Top' ] ],
	] );
	expect( page.url() ).toBe( `${ origin }/` );
	expect( await page.evaluate( () => ( window as typeof window & { prepared?: boolean } ).prepared ) ).toBe( true );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'finds every route of a menu whose router changes the URL late, and reports controls it could not probe', async ({ newPage }) => {
	useShippedSettleWindows();
	const origin = 'https://late-router.test';
	const page = await newPage();
	await page.route( `${ origin }/**`, route => route.fulfill( { contentType: 'text/html', body: '' } ) );
	const probe = async ( push: string ) => {
		await page.goto( `${ origin }/` );
		// The router renders its menu again on every navigation.
		await page.setContent( `<nav></nav><script>
			const render = () => { document.querySelector('nav').innerHTML = ['About', 'Work', 'Contact'].map(name => '<button>' + name + '</button>').join(''); };
			document.querySelector('nav').onclick = e => { const path = '/' + e.target.textContent.toLowerCase(); setTimeout(() => { ${ push }; render(); }, 900); };
			addEventListener('popstate', () => setTimeout(render, 300)); render();</script>` );
		const incomplete: string[] = [];
		const routes = await captureRouteNavigation( page, `${ origin }/`, { onIncomplete: diagnostic => incomplete.push( `${ diagnostic.code }: ${ diagnostic.reason }` ) } );
		return { routes: routes.map( route => [ route.label, new URL( route.url ).pathname ] ), incomplete };
	};
	expect( await probe( `history.pushState({}, '', path)` ) ).toEqual( { routes: [ [ 'About', '/about' ], [ 'Work', '/work' ], [ 'Contact', '/contact' ] ], incomplete: [] } );
	expect( page.url() ).toBe( `${ origin }/` );
	// This router refuses to go back, so the probe has to stop.
	expect( await probe( `history.pushState({}, '', path); history.back = () => {}` ) ).toEqual( { routes: [ [ 'About', '/about' ] ],
		incomplete: [ 'route_probe_incomplete: 2 of 3 navigation controls were not probed for routes: the page did not return to its source URL (Work, Contact)' ] } );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'credits a URL change that lands while the next control is awaited, and caps the late waits of dead controls', async ({ newPage }) => {
	const origin = 'https://closing-menu.test';
	const page = await newPage();
	await page.route( `${ origin }/**`, route => route.fulfill( { contentType: 'text/html', body: '' } ) );
	await page.goto( `${ origin }/` );
	// The menu is gone from the click until the late navigation renders it again.
	await page.setContent( `<nav></nav><script>
		const nav = document.querySelector('nav');
		const render = () => { nav.innerHTML = ['About', 'Work', 'A', 'B', 'C', 'D'].map(name => '<button>' + name + '</button>').join(''); };
		nav.onclick = e => { const name = e.target.textContent; if (name.length === 1) return; nav.innerHTML = '';
			setTimeout(() => { history.pushState({}, '', '/' + name.toLowerCase()); render(); }, 1000); };
		render();</script>` );
	const waits: number[] = [];
	const waitForFunction = page.waitForFunction.bind( page ) as ( ...args: unknown[] ) => Promise< unknown >;
	Object.assign( page, { waitForFunction: ( ...args: unknown[] ) => {
		waits.push( ( args[ 2 ] as { timeout: number } ).timeout );
		return waitForFunction( ...args );
	} } );
	const routes = await captureRouteNavigation( page, `${ origin }/` );
	expect( routes.map( route => [ route.label, new URL( route.url ).pathname ] ) ).toEqual( [ [ 'About', '/about' ], [ 'Work', '/work' ] ] );
	expect( waits.filter( timeout => timeout === 500 ) ).toHaveLength( 6 );
	expect( waits.filter( timeout => timeout < 500 ).length ).toBeLessThan( 6 );
}, 30_000 );

describe( 'captureTriggeredDialogs', () => {
	it.skipIf( skipBrowserTests )( 'keeps the phone menu and its own panel when desktop dialogs fill the report', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1200, height: 800 } } );
		await page.setContent( `<!doctype html><style>#menu{display:none}@media(max-width:600px){#menu{display:block}.wide{display:none}}</style>
			${ Array.from( { length: 8 }, ( _, i ) => `<button class="wide" id="details-${ i }" aria-haspopup="dialog" onclick="show('Details ${ i }')">Details ${ i }</button>` ).join( '' ) }
			<button id="menu" aria-label="Menu" onclick="show('Phone navigation')">☰</button>
			<dialog id="panel"><p></p><button onclick="this.closest('dialog').close()">Close</button></dialog>
			<script>function show(text){document.querySelector('#panel p').textContent=text;document.querySelector('#panel').showModal()}</script>` );
		const resting = await page.content();
		const desktop = await captureTriggeredDialogs( page, page.url() );
		expect( desktop.states.filter( state => state.status === 'captured' ) ).toHaveLength( 8 );
		await page.setViewportSize( { width: 400, height: 800 } );
		const phone = await captureTriggeredDialogs( page, page.url() );
		const merged = mergeInteractionReports( desktop, phone );
		expect( merged.states ).toHaveLength( 8 );
		await page.setContent( wireCapturedDialogs( resting, merged.states ) );
		const panelId = ( selector: string ) => page.locator( selector ).getAttribute( 'data-blocks-engine-capture-dialog-trigger' );
		const desktopPanel = await panelId( '#details-0' ), phonePanel = await panelId( '#menu' );
		expect( desktopPanel ).toBeTruthy();
		expect( phonePanel ).toBeTruthy();
		expect( phonePanel ).not.toBe( desktopPanel );
		expect( merged.states.find( state => state.trigger.id === 'details-0' )?.dialog?.html ).toContain( 'Details 0' );
		expect( merged.states.find( state => state.trigger.id === 'menu' )?.dialog?.html ).toContain( 'Phone navigation' );
	}, 30_000 );
	it.skipIf( skipBrowserTests )( 'captures an opening dialog once its entrance animation has finished', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1200, height: 800 } } );
		await page.setContent( `<!doctype html><style>@keyframes reveal{from{transform:translateX(100%)}to{transform:none}}
			#drawer{position:fixed;inset:0 0 0 50%;background:#fff}#drawer[data-animation-state=enterActive]{animation:reveal .8s linear}</style>
			<body><button id="open" aria-haspopup="dialog">Menu</button>
			<div id="drawer" role="dialog" aria-modal="true" aria-label="Site navigation" hidden><a href="/a">A</a></div>
			<script>const drawer = document.getElementById('drawer');
				document.getElementById('open').onclick = () => { drawer.dataset.animationState = 'enterActive'; drawer.hidden = false; };
				drawer.addEventListener('animationend', () => { drawer.dataset.animationState = 'enterDone'; });
				document.addEventListener('keydown', e => { if (e.key === 'Escape') { drawer.hidden = true; delete drawer.dataset.animationState; } });</script></body>` );
		const report = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect( report.states.find( state => state.trigger.id === 'open' )?.dialog?.html ).toContain( 'data-animation-state="enterDone"' );
	}, 30_000 );
	it.skipIf( skipBrowserTests )( 'does not attribute autoplay slides to an unrelated dialog trigger', async ({ newPage }) => {
		const page = await newPage();
		{
			await page.setContent( `<!doctype html><body>
				<section><div class="slide" style="display:flex"><p>First review</p><a href="/p/1">Product one</a></div>
				<div class="slide" style="display:none"><p>Second review</p><a href="/p/2">Product two</a></div></section>
				<form method="post" action="/cart/add"><input type="hidden" name="id" value="1">
				<button type="submit" name="add" aria-haspopup="dialog">Add to cart</button></form>
				<script>
					document.querySelector('form').addEventListener('submit', e => e.preventDefault());
					const slides = [...document.querySelectorAll('.slide')]; let i = 0;
					setInterval(() => { slides[i].style.display = 'none'; i = (i + 1) % slides.length; slides[i].style.display = 'flex'; }, 150);
				</script>
			</body>` );
			const report = await captureTriggeredDialogs( page, 'https://example.test/' );
			expect( report.states.some( state => state.status === 'captured' ) ).toBe( false );
			expect( report.states.find( state => state.trigger?.label === 'Add to cart' )?.status ).toBe( 'no-dialog' );
		}
	} );
	it.skipIf( skipBrowserTests )( 'does not attribute carousel slides that advance after scroll-in, but captures a modal that inerts its siblings', async ({ newPage }) => {
		const carousel = ( region: string ) => `<div style="height:1600px"></div><div ${ region } id="reviews">${ [ 0, 1, 2, 3 ].map( i =>
			`<div class="card" ${ i ? 'aria-hidden="true" inert style="display:none"' : 'style="display:block;height:240px"' }><p>Review ${ i }</p><a href="/p/${ i }">Product ${ i }</a></div>` ).join( '' ) }</div>`;
		const page = ( region: string ) => `<!doctype html><body>
			<div id="app">${ carousel( region ) }
				${ [ 1, 2, 3 ].map( i => `<form><button type="submit" aria-haspopup="dialog">Add to cart ${ i }</button></form>` ).join( '' ) }
				<button id="signup" aria-haspopup="dialog">Sign up</button></div>
			<div id="modal" role="dialog" aria-modal="true" aria-label="Join" hidden style="position:fixed;inset:10%;background:#fff"><input aria-label="Email"><button id="close">Close</button></div>
			<script>
				for (const form of document.forms) form.addEventListener('submit', e => e.preventDefault());
				const app = document.getElementById('app'), modal = document.getElementById('modal');
				document.getElementById('signup').onclick = () => { modal.hidden = false; app.inert = true; app.setAttribute('aria-hidden', 'true'); };
				document.getElementById('close').onclick = () => { modal.hidden = true; app.inert = false; app.removeAttribute('aria-hidden'); };
				// Autoplay starts only once the carousel scrolls into view, after any idle window at the top.
				const cards = [...document.querySelectorAll('.card')]; let i = 0, timer;
				new IntersectionObserver(([entry]) => { if (entry.isIntersecting && !timer) timer = setInterval(() => {
					const show = (card, on) => { card.style.display = on ? 'block' : 'none'; card.style.height = '240px'; card.inert = !on; card.setAttribute('aria-hidden', String(!on)); };
					show(cards[i], false); i = (i + 1) % cards.length; show(cards[i], true);
				}, 250); }).observe(document.getElementById('reviews'));
			</script></body>`;

		{
			for ( const region of [ 'role="region" aria-roledescription="carousel" aria-label="Reviews"', '' ] ) {
				const tab = await newPage( { viewport: { width: 1200, height: 800 } } );
				await tab.setContent( page( region ) );
				const report = await captureTriggeredDialogs( tab, 'https://example.test/' );
				const status = ( label: string ) => report.states.find( state => state.trigger?.label === label )?.status;
				expect( [ 1, 2, 3 ].map( i => status( `Add to cart ${ i }` ) ), region || 'unlabelled swap' ).toEqual( [ 'no-dialog', 'no-dialog', 'no-dialog' ] );
				expect( status( 'Sign up' ), region || 'unlabelled swap' ).toBe( 'captured' );
				await tab.close();
			}
		}
	}, 60_000 );
	it.skipIf( skipBrowserTests )(
		'restores a language toggle that a probe click switched so later states stay in the source language',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body>
					<nav><div id="lang"><button id="en" type="button">EN</button><span>|</span><button id="es" type="button">ES</button></div></nav>
					<main><h1 id="title">Welcome</h1><p id="copy">English copy.</p></main>
					<script>
						const text = { en: ['Welcome', 'English copy.'], es: ['Bienvenido', 'Texto en espanol.'] };
						const set = (lang) => {
							document.documentElement.lang = lang;
							document.getElementById('title').textContent = text[lang][0];
							document.getElementById('copy').textContent = text[lang][1];
						};
						document.getElementById('en').addEventListener('click', () => set('en'));
						document.getElementById('es').addEventListener('click', () => set('es'));
						set('en');
					</script>
				</body>` );
				await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( await page.locator( '#title' ).textContent() ).toBe( 'Welcome' );
				expect( await page.locator( '#copy' ).textContent() ).toBe( 'English copy.' );
			}
		}
	);

	it.skipIf( skipBrowserTests )(
		'captures initially visible dialogs with verified native dismissal and bounds probes',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body>
					<script>
						for (let index = 0; index < 9; index++) {
							const dialog = document.createElement('div');
							dialog.id = 'automatic-' + index;
							dialog.setAttribute('role', 'dialog');
							dialog.setAttribute('aria-modal', 'true');
							dialog.setAttribute('aria-label', 'Automatic ' + index);
							dialog.innerHTML = '<p>Automatic popup ' + index + '</p><button id="close-' + index + '" type="button" aria-label="Close automatic ' + index + '">Close</button>';
							dialog.querySelector('button').addEventListener('click', () => { dialog.style.display = 'none'; });
							document.body.append(dialog);
						}
					</script>
				</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.schema ).toBe( INTERACTION_STATES_SCHEMA );
				expect( report.initialDialogs ).toHaveLength( 8 );
				expect( report.initialDialogs?.every( ( state ) => state.initiallyVisible ) ).toBe( true );
				expect( report.initialDialogs?.every( ( state ) => state.status === 'captured' ) ).toBe( true );
				expect( report.initialDialogs?.every( ( state ) => state.dismissal?.verified ) ).toBe( true );
				expect( await page.locator( '[role="dialog"]:visible' ).count() ).toBe( 1 );

				const portable = wireCapturedDialogs(
					'<!doctype html><html><head></head><body><main>Source page</main></body></html>',
					report.states,
					report.initialDialogs
				);
				expect( portable ).toContain( '<script data-blocks-engine-capture-disclosure-runtime="true">' );
				await page.setContent( portable );
				expect( await page.locator( 'details.data-blocks-engine-capture-initial-dialog[open]' ).count() ).toBe( 8 );
				expect( await page.getByText( 'Automatic popup 7' ).isVisible() ).toBe( true );
				await page.locator( 'details.data-blocks-engine-capture-initial-dialog' ).last().locator( 'summary' ).click();
				expect(
					await page
						.locator( 'details.data-blocks-engine-capture-initial-dialog' )
						.last()
						.evaluate( ( details ) => ( details as HTMLDetailsElement ).open )
				).toBe( false );
				expect( await page.getByText( 'Automatic popup 7' ).isVisible() ).toBe( false );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'does not record a modal that a route-probe click opened as an initially visible dialog',
		async ({ newPage }) => {
			// Reduced from a storefront header: a plain coupon button mounts an
			// aria-modal alertdialog without navigating (#2449).
			const origin = 'https://coupon.test';
			const source = String.raw`<!doctype html><title>Shop</title>
				<header><button class="coupon" onclick="document.body.insertAdjacentHTML('beforeend','<div role=alertdialog aria-modal=true style=position:fixed;inset:0;background:#0008><div style=background:#fff;width:300px><h1>Apply a discount</h1><input placeholder=Coupon><button onclick=this.closest(\'[role=alertdialog]\').remove() aria-label=Close>x</button></div></div>')"><span>Apply a discount</span></button><button>About</button></header>
				<main><h1>Products</h1></main>`;
			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			await page.route( `${ origin }/**`, route => route.fulfill( { contentType: 'text/html', body: source } ) );
			await page.goto( `${ origin }/` );
			const baseline = await page.content();
			const report = await captureTriggeredDialogs( page, `${ origin }/` );
			expect( report.initialDialogs ?? [] ).toEqual( [] );
			// The later trigger probe observes it as a surface its button opens.
			expect( report.states.find( state => state.trigger.label === 'Apply a discount' )?.dialog?.role ).toBe( 'alertdialog' );
			expect( await page.locator( '[role="alertdialog"]:visible' ).count() ).toBe( 0 );
			await page.setContent( wireCapturedDialogs( baseline, report.states, report.initialDialogs ) );
			expect( await page.locator( 'details.data-blocks-engine-capture-initial-dialog[open]' ).count() ).toBe( 0 );
			expect( await page.getByPlaceholder( 'Coupon' ).isVisible().catch( () => false ) ).toBe( false );
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'discovers an unbound dialog trigger',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body>
				<button type="button" aria-haspopup="dialog" aria-label="Open Site Navigation">Menu</button>
				<script>
					document.querySelector('button').addEventListener('click', () => {
						const dialog = document.createElement('dialog');
						dialog.id = 'site-navigation';
						dialog.setAttribute('role', 'dialog');
						dialog.innerHTML = '<button type="button" aria-label="Close">Close</button>';
						dialog.addEventListener('cancel', () => dialog.remove());
						document.body.append(dialog);
						dialog.showModal();
					});
				</script>
			</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toHaveLength( 1 );
				expect( report.states[ 0 ] ).toMatchObject( {
					status: 'captured',
					trigger: { tag: 'button', ariaHaspopup: 'dialog', dataBindings: {} },
					dialog: { id: 'site-navigation', tag: 'dialog', role: 'dialog' },
				} );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures the link panel a header navigation button reveals on click',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1280, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body><header><nav>
				<a href="/home">Home</a>
				<div style="position:relative"><button id="shop" type="button">Shop<svg width="10" height="10"><path d="m1 3 4 4 4-4"/></svg></button></div>
				<div style="position:relative"><button id="more" type="button">More</button></div>
				<div style="position:relative"><button id="idle" type="button">Idle</button></div>
				</nav></header><main><p>Body</p></main>
				<script>
					const reveal = ( id, links ) => {
						const button = document.getElementById( id );
						button.addEventListener( 'click', () => {
							const existing = button.parentElement.querySelector( '.panel' );
							if ( existing ) { existing.remove(); return; }
							const panel = document.createElement( 'div' );
							panel.className = 'panel';
							panel.style.cssText = 'position:absolute;top:100%;left:0;background:#fff;padding:8px';
							panel.innerHTML = '<div>' + links.map( ( [ href, text ] ) => '<a href="' + href + '" style="display:block">' + text + '</a>' ).join( '' ) + '</div>';
							button.parentElement.append( panel );
						} );
					};
					reveal( 'shop', [ [ '/shop/new', 'New in' ], [ '/shop/sale', 'Sale' ] ] );
					reveal( 'more', [ [ '/about', 'About' ] ] );
				</script></body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				const captured = report.states.filter( ( state ) => state.status === 'captured' );
				expect( captured.map( ( state ) => state.trigger.label ) ).toEqual( [ 'Shop', 'More' ] );
				const shop = captured[ 0 ] as { dialog: { html: string; presentation?: string } };
				expect( shop.dialog.presentation ).toBe( 'dropdown' );
				expect( shop.dialog.html ).toContain( 'href="/shop/new"' );
				expect( shop.dialog.html ).toContain( 'href="/shop/sale"' );
				// A header button that reveals nothing records no panel.
				expect( report.states.find( ( state ) => state.trigger.label === 'Idle' )?.status ).toBe( 'no-dialog' );

				const markup = await page.evaluate( () => document.documentElement.outerHTML );
				const wired = wireCapturedDialogs( markup, report.states );
				expect( wired ).toMatch( /<button[^>]*aria-haspopup="menu"[^>]*>Shop/ );
				expect( wired ).toContain( 'data-blocks-engine-capture-dropdown' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a dialog opened by a plain button that declares no popup semantics',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body><main>
				<button id="card" type="button">Open the record</button>
				<div><button type="button">Tab one</button><button type="button">Tab two</button></div>
				<form><button type="submit">Send</button></form>
				</main>
				<script>
					document.querySelector('#card').addEventListener('click', () => {
						const dialog = document.createElement('div');
						dialog.setAttribute('role', 'dialog');
						dialog.setAttribute('aria-modal', 'true');
						dialog.style.cssText = 'position:fixed;inset:10% 20%;background:#fff';
						dialog.innerHTML = '<h2>Record details</h2><button type="button" aria-label="Close">Close</button>';
						dialog.querySelector('button').addEventListener('click', () => dialog.remove());
						document.body.append(dialog);
					});
				</script></body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				const captured = report.states.filter( ( state ) => state.status === 'captured' );
				expect( captured ).toHaveLength( 1 );
				expect( captured[ 0 ] ).toMatchObject( {
					trigger: { tag: 'button', label: 'Open the record' },
					dialog: { role: 'dialog' },
				} );
				expect( ( captured[ 0 ] as { dialog: { html: string } } ).dialog.html ).toContain( 'Record details' );
				// Segmented groups and form submit buttons are never probed.
				expect( report.states.map( ( state ) => state.trigger.label ) ).not.toContain( 'Tab one' );
				expect( report.states.map( ( state ) => state.trigger.label ) ).not.toContain( 'Send' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'classifies an aria-controls wrapper by its listbox descendant without popup hints',
		async ({ newPage }) => {

			const page = await newPage();
			{
				await page.setContent( `<!doctype html><form><button id="country" type="button" aria-controls="country-popper" aria-expanded="false">Select country</button></form><div id="country-popper" hidden><div role="listbox"><div role="option">Canada</div><div role="option">Ghana</div></div></div><script>country.onclick=()=>{country.setAttribute('aria-expanded','true');document.getElementById('country-popper').hidden=false;};addEventListener('keydown',event=>{if(event.key==='Escape'){document.getElementById('country-popper').hidden=true;country.setAttribute('aria-expanded','false');}});</script>` );
				const report = await captureTriggeredDialogs( page, 'https://example.test/registration/' );
				const state = report.states.find( ( candidate ) => candidate.status === 'captured' );
				expect( state?.dialog?.role ).toBe( 'listbox' );
				const portable = wireCapturedDialogs(
					'<!doctype html><html><head></head><body><form><button id="country" type="button" aria-controls="country-popper" aria-expanded="false">Select country</button></form></body></html>',
					report.states
				);
				await page.setContent( portable );
				await page.locator( '#country' ).click();
				expect( await page.getByRole( 'option' ).count() ).toBe( 2 );
				await page.getByRole( 'option', { name: 'Ghana' } ).click();
				expect( await page.locator( '#country' ).textContent() ).toBe( 'Ghana' );
				expect( await page.locator( '#country' ).getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				await page.locator( '#country' ).click();
				await page.keyboard.press( 'Escape' );
				expect( await page.locator( '#country' ).getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				await page.locator( '#country' ).focus();
				await page.keyboard.press( 'ArrowDown' );
				await page.keyboard.press( 'ArrowDown' );
				await page.keyboard.press( 'Enter' );
				expect( await page.locator( '#country' ).textContent() ).toBe( 'Ghana' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a dropdown that moves while it is pressed',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 1000, height: 700 } } );
			// Leaving the first field unanswered shows an error message above the second one.
			await page.setContent( `<!doctype html><form>
				<button type="button" id="size" role="combobox" aria-label="Size" aria-expanded="false" style="display:block;height:40px">Choose</button>
				<p id="error" hidden style="height:60px">Choose a size.</p>
				<button type="button" id="colour" role="combobox" aria-label="Colour" aria-expanded="false" style="display:block;height:40px">Choose</button></form>
				<script>
				const choices = { size: [ 'Small', 'Large' ], colour: [ 'Red', 'Blue' ] };
				const close = () => { document.querySelector('[role=listbox]')?.remove(); document.querySelectorAll('button').forEach( button => button.setAttribute('aria-expanded','false') ); };
				for ( const button of document.querySelectorAll('button') ) button.addEventListener('click',()=>{
					const open = button.getAttribute('aria-expanded') === 'true'; close(); if ( open ) return;
					button.setAttribute('aria-expanded','true');
					document.body.insertAdjacentHTML('beforeend','<div role="listbox" style="position:absolute;top:300px;width:200px">' + choices[button.id].map( name => '<div role="option">' + name + '</div>' ).join('') + '</div>');
				});
				document.getElementById('size').addEventListener('blur',()=>{ document.getElementById('error').hidden = false; });
				addEventListener('keydown',event=>{ if ( event.key === 'Escape' ) close(); });
				</script>` );
			const report = await captureTriggeredDialogs( page, 'https://example.test/form' );
			const option = ( id: string ) => report.states.find( state => state.trigger.id === id )?.dialog?.html ?? '';
			expect( option( 'size' ) ).toContain( 'Large' );
			expect( option( 'colour' ) ).toContain( 'Blue' );
		},
		120_000
	);

	it.skipIf( skipBrowserTests )(
		'does not click a menu button again when a busy page answers the first press late',
		async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 390, height: 700 } } );
			// The action bar is mounted again when the menu closes, so a second
			// click would leave it as the panel that newly appeared.
			await page.setContent( `<!doctype html><header>
				<div id="toggle" role="button" tabindex="0" aria-label="Open the menu" style="width:40px;height:40px">=</div>
				<div id="menu" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:50px 0 0"><a href="/a">A</a><a href="/b">B</a></div></header>
				<script>
				const mountBar = () => document.body.insertAdjacentHTML('beforeend','<div id="bar" role="menu" style="position:fixed;right:0;bottom:0;width:60px;height:60px"><a href="tel:1">Call</a></div>');
				mountBar();
				let clicks = 0;
				document.getElementById('toggle').addEventListener('click',()=>{
					document.body.dataset.clicks = ++clicks;
					const menu = document.getElementById('menu');
					if ( menu.style.display === 'none' ) { menu.style.display = 'block'; document.getElementById('bar').remove(); }
					else { menu.style.display = 'none'; mountBar(); }
					if ( clicks === 1 ) for ( const end = performance.now() + 5000; performance.now() < end; );
				});
				</script>` );
			const report = await captureTriggeredDialogs( page, 'https://example.test/' );
			expect( report.states.map( state => [ state.trigger.id, state.dialog?.id ] ) ).toEqual( [ [ 'toggle', 'menu' ] ] );
		},
		60_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a listbox opened by an aria-haspopup=listbox trigger',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body>
					<label>Phone</label>
					<button type="button" aria-label="Phone. Phone. Select a country code" aria-expanded="false" aria-haspopup="listbox">CA</button>
					<script>
						document.querySelector('button').addEventListener('click', (event) => {
							const trigger = event.currentTarget;
							if (trigger.getAttribute('aria-expanded') === 'true') {
								document.querySelector('[role="listbox"]')?.remove();
								trigger.setAttribute('aria-expanded', 'false');
								return;
							}
							const listbox = document.createElement('div');
							listbox.setAttribute('role', 'listbox');
							listbox.setAttribute('aria-label', 'Select a country code');
							listbox.innerHTML = '<div role="option">Canada +1</div><div role="option">United States +1</div><div role="option">United Kingdom +44</div>';
							document.body.append(listbox);
							trigger.setAttribute('aria-expanded', 'true');
						});
					</script>
				</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/quote' );
				expect( report.states ).toHaveLength( 1 );
				expect( report.states[ 0 ] ).toMatchObject( {
					status: 'captured',
					trigger: { tag: 'button', ariaHaspopup: 'listbox', label: 'Phone. Phone. Select a country code' },
					dialog: { role: 'listbox' },
				} );
				expect( report.states[ 0 ].dialog?.html ).toContain( 'Canada +1' );
				expect( report.states[ 0 ].dialog?.htmlTruncated ).toBe( false );

				const portable = wireCapturedDialogs(
					'<!doctype html><html><head></head><body><button type="button" aria-label="Phone. Phone. Select a country code" aria-expanded="false" aria-haspopup="listbox">CA</button></body></html>',
					report.states
				);
				await page.setContent( portable );
				await page.locator( 'button[aria-haspopup="listbox"]' ).click();
				expect(
					await page
						.getByRole( 'option', { name: 'Canada +1' } ).isVisible()
				).toBe( true );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )( 'keeps the values a panel reads from custom properties its wrapper declares', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 390, height: 844 } } );
		await page.setContent( `<style>:root{--ink:rgb(1,2,3)}.portal{--paper:var(--brand,rgb(250,240,230));--unused:1px}.main{--gap:8px}
			.panel{--own:4px;position:fixed;bottom:0;width:100%;height:300px;background:var(--paper);color:var(--ink);padding:var(--own)}.panel li{margin:var(--gap,2px);border-color:var(--paper)}</style>
			<div class="main"><button type="button" id="open" aria-haspopup="dialog">Categories</button></div><div class="portal"></div>
			<script>document.getElementById('open').onclick=()=>document.querySelector('.portal').innerHTML='<div class="panel" role="dialog"><ul><li><a href="/a">All posts</a></li></ul></div>';
			document.onkeydown=event=>{if(event.key==='Escape')document.querySelector('.portal').innerHTML=''};</script>` );
		const authored = await page.content();
		const { states } = await captureTriggeredDialogs( page, 'https://example.com/' );
		expect( states[ 0 ]!.dialog!.html.match( /--[\w-]+:[^;]+/g ) ).toEqual( [ '--paper: rgb(250,240,230)' ] );
		await page.setContent( wireCapturedDialogs( authored.replace( /<script>[\s\S]*?<\/script>/, '' ), states ) );
		await page.locator( '#open' ).click();
		expect( await page.locator( '.panel' ).evaluate( panel => getComputedStyle( panel ).backgroundColor ) ).toBe( 'rgb(250, 240, 230)' );
	}, 30_000 );

	it.skipIf( skipBrowserTests )(
		'preserves an event-created navigation dialog without claiming a menu-shaped no-op',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				await page.setContent( `<!doctype html><body>
					<button id="site-menu" type="button" aria-label="Menu">Menu</button>
					<button id="no-op-menu" type="button" aria-label="Menu">Menu</button>
					<script>
						document.querySelector('#site-menu').addEventListener('click', () => {
							const menu = document.createElement('nav');
							menu.id = 'site-navigation';
							menu.className = 'captured-navigation';
							menu.setAttribute('aria-label', 'Site');
							menu.style.cssText = 'position:fixed;inset:0;background:white';
							menu.innerHTML = '<a href="/about">About</a><button type="button" aria-label="Close">Close</button>';
							menu.querySelector('button').addEventListener('click', () => menu.remove());
							document.body.append(menu);
						});
					</script>
				</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [
					{ status: 'captured', trigger: { id: 'site-menu', label: 'Menu' }, dialog: { id: 'site-navigation', tag: 'nav', ariaLabel: 'Site' } },
					{ status: 'no-dialog', trigger: { id: 'no-op-menu', label: 'Menu' } },
				] );

				const portable = wireCapturedDialogs(
					'<!doctype html><html><head><style>.captured-navigation{display:none}</style></head><body><button id="site-menu" type="button" aria-label="Menu">Menu</button><button id="no-op-menu" type="button" aria-label="Menu">Menu</button></body></html>',
					report.states
				);
				await page.setContent( portable );
				await page.locator( '#site-menu' ).click();
				expect(
					await page
						.locator( '[data-blocks-engine-capture-dialog-panel]:not([hidden]) a[href="/about"]' )
						.isVisible()
				).toBe( true );
				await page.keyboard.press( 'Escape' );
				expect(
					await page.locator( '#site-menu' ).getAttribute( 'aria-expanded' )
				).toBe( 'false' );
				expect( await page.locator( '#no-op-menu' ).count() ).toBe( 1 );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a navigation drawer opened by a role="button" menu control',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				// The shape Wix renders: a div button with an accessible name and no
				// aria-haspopup, toggling a drawer that is present but hidden.
				await page.setContent( `<!doctype html><body>
					<div id="menu-toggle" role="button" tabindex="0" aria-label="Open navigation menu"><span>≡</span></div>
					<div id="menu-drawer" role="dialog" aria-modal="true" aria-label="Site" style="display:none;position:fixed;inset:0;background:white"><a href="/about">About</a><div role="button" aria-label="Close">×</div></div>
					<script>
						const drawer = document.querySelector('#menu-drawer');
						document.querySelector('#menu-toggle').addEventListener('click', () => { drawer.style.display = 'block'; });
						drawer.querySelector('[aria-label="Close"]').addEventListener('click', () => { drawer.style.display = 'none'; });
					</script>
				</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [
					{ status: 'captured', trigger: { id: 'menu-toggle', label: 'Open navigation menu' }, dialog: { id: 'menu-drawer', ariaModal: true } },
				] );
				expect( await page.locator( '#menu-drawer' ).isVisible() ).toBe( false );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'keeps a captured menu when a later probe reveals a panel the source removes before it settles',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				// The second control briefly reveals content that unmounts on its own,
				// like a menu item still animating out when the next probe clicks.
				await page.setContent( `<!doctype html><body>
					<header><button type="button" aria-label="Open menu">Menu</button></header>
					<main><button type="button" id="flash">Flash</button></main>
					<script>
						document.querySelector('header button').addEventListener('click', () => {
							const nav = document.createElement('nav');
							nav.id = 'drawer';
							nav.style.cssText = 'position:fixed;inset:0;background:white';
							nav.innerHTML = '<a href="/about">About</a>';
							document.body.append(nav);
							addEventListener('keydown', () => nav.remove(), { once: true });
						});
						document.getElementById('flash').addEventListener('click', () => {
							const note = document.createElement('div');
							note.innerHTML = '<a href="/gone">Gone</a>';
							document.querySelector('main').append(note);
							// Animate until it unmounts, as an exit transition does.
							let frame = 0;
							const tick = setInterval(() => { note.style.opacity = String(1 - ++frame / 10); }, 50);
							setTimeout(() => { clearInterval(tick); note.remove(); }, 500);
						});
					</script>
				</body>` );

				const started = Date.now();
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [
					{ status: 'captured', trigger: { label: 'Open menu' }, dialog: { id: 'drawer' } },
					{ status: 'no-dialog', trigger: { label: 'Flash' } },
				] );
				expect( Date.now() - started ).toBeLessThan( 15_000 );
			}
		},
		60_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a menu trigger whose hit point is covered by an ancestor',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				await page.setContent( `<!doctype html><body>
					<header>
						<div class="mx-auto flex h-20" style="position:relative;z-index:0;width:320px;height:80px;background:#fff">
							<button type="button" aria-label="Open menu" style="position:relative;z-index:-1">Menu</button>
						</div>
					</header>
					<script>
						document.querySelector('button').addEventListener('click', () => {
							const nav = document.createElement('nav');
							nav.id = 'site-navigation';
							nav.setAttribute('aria-label', 'Site');
							nav.style.cssText = 'position:fixed;inset:0;background:white';
							nav.innerHTML = '<a href="/about">About</a><button type="button" aria-label="Close">Close</button>';
							document.body.append(nav);
						});
					</script>
				</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [
					{
						status: 'captured',
						trigger: { tag: 'button', label: 'Open menu' },
						dialog: { id: 'site-navigation', tag: 'nav', ariaLabel: 'Site' },
					},
				] );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'names the intercepting element when an intercepted trigger cannot be activated',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				await page.setContent( `<!doctype html><body>
					<header>
						<div class="mx-auto flex h-20" style="position:relative;width:320px;height:80px;background:#fff">
							<button type="button" aria-label="Open menu" style="position:relative;z-index:-1">Menu</button>
						</div>
					</header>
					<script>
						HTMLElement.prototype.click = function () { throw new Error('native click blocked'); };
					</script>
				</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toHaveLength( 1 );
				expect( report.states[ 0 ].status ).toBe( 'click-failed' );
				expect( report.states[ 0 ].error ).toMatch( /Click intercepted by <div class="mx-auto flex h-20">/ );
				expect( report.states[ 0 ].error ).toMatch( /native click blocked/ );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'keeps a captured flex menu usable when its scrollable links depend on the root layout',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			const markup = `<!doctype html><html><head><style>
				#navigation { display: flex; flex-direction: column; position: fixed; inset: 0; visibility: hidden; opacity: 0; background: white; }
				.menu-open #navigation { visibility: visible; opacity: 1; }
				.navigation-body { flex: 1; min-height: 0; position: relative; }
				.navigation-folder { position: absolute; inset: 0; overflow: auto; }
				.navigation-links { min-height: 100%; display: flex; flex-direction: column; justify-content: center; align-items: center; }
				.navigation-links a { padding: 12px; }
				.hidden-item { display: none; }
			</style></head><body>
				<button id="menu" aria-label="Open Menu" aria-controls="navigation">Menu</button>
				<nav id="navigation"><div class="navigation-body"><div class="navigation-folder"><div class="navigation-links">
					<a href="#about">About</a><a href="#contact">Contact</a><a class="hidden-item" href="#private">Hidden</a>
				</div></div></div></nav>
			</body></html>`;
			{
				await page.setContent( markup );
				await page.locator( '#menu' ).evaluate( ( element ) => {
					element.addEventListener( 'click', () => document.body.classList.toggle( 'menu-open' ) );
					document.addEventListener( 'keydown', ( event ) => {
						if ( event.key === 'Escape' ) document.body.classList.remove( 'menu-open' );
					} );
				} );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [ { status: 'captured', dialog: { id: 'navigation' } } ] );
				await page.setContent( wireCapturedDialogs( markup, report.states ) );
				await page.locator( '#menu' ).click();
				const about = page.getByRole( 'link', { name: 'About', exact: true } );
				expect( await about.evaluate( ( link ) => {
					const rect = link.getBoundingClientRect();
					return document.elementFromPoint( rect.x + rect.width / 2, rect.y + rect.height / 2 )?.closest( 'a' ) === link;
				} ) ).toBe( true );
				expect( await page.locator( '.hidden-item' ).isVisible() ).toBe( false );
				await about.click( { timeout: 1_000 } );
				expect( page.url() ).toBe( 'about:blank#about' );
				await page.keyboard.press( 'Escape' );
				expect( await about.isVisible() ).toBe( false );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'treats a fixed sidebar pinned at desktop as resting inline, but not a full-viewport overlay',
		async ({ newPage }) => {

			{
				// The last row pins the sidebar the way runtimes like Google Sites do:
				// a debounced resize handler, not a media query.
				for ( const [ desktop, resting, deferred ] of [
					[ 'width: 250px; height: 100%;', true, false ],
					[ 'inset: 0; width: auto; height: auto;', undefined, false ],
					[ '', true, true ],
				] as const ) {
					const page = await newPage( { viewport: { width: 390, height: 800 } } );
					await page.setContent( `<!doctype html><html><head><style>
						#toggle { position: fixed; top: 0; left: 0; width: 48px; height: 48px; }
						#drawer { display: none; position: fixed; top: 0; left: 0; width: 250px; height: 100%; background: #fff; }
						#drawer.open { display: block; }
						${ deferred ? '#toggle.pinned { display: none; } #drawer.pinned { display: block; }' : `@media (min-width: 1280px) { #toggle { display: none; } #drawer { display: block; ${ desktop } } }` }
					</style></head><body><header>
						<div id="toggle" role="button" tabindex="0" aria-haspopup="true" aria-controls="drawer" aria-expanded="false">Menu</div>
						<nav id="drawer"><a href="/home">Home</a><a href="/about">About</a></nav>
					</header><main><h1>About</h1></main><script>
						const toggle = document.getElementById('toggle');
						toggle.addEventListener('click', () => {
							const open = toggle.getAttribute('aria-expanded') !== 'true';
							toggle.setAttribute('aria-expanded', String(open));
							document.getElementById('drawer').classList.toggle('open', open);
						});
						${ deferred ? "addEventListener('resize', () => setTimeout(() => { for (const id of ['toggle', 'drawer']) document.getElementById(id).classList.toggle('pinned', innerWidth >= 1280); }, 150));" : '' }
					</script></body></html>` );
					const report = await captureTriggeredDialogs( page, 'https://example.test/' );
					const state = report.states.find( item => item.trigger.selector === '#toggle' );
					expect( state ).toMatchObject( { status: 'captured', dialog: { id: 'drawer' } } );
					expect( state?.dialog?.restingInline ).toBe( resting );
					await page.close();
				}
			}
		},
		60_000
	);

	it.skipIf( skipBrowserTests )(
		'observes every captured panel\'s resting CSS in one width sweep',
		async ({ newPage }) => {

			{
				const page = await newPage( { viewport: { width: 390, height: 800 } } );
				await page.setContent( `<!doctype html><html><head><style>
					.toggle { position: fixed; top: 0; width: 48px; height: 48px; } #menu-toggle { left: 60px; }
					.panel { display: none; position: fixed; top: 60px; left: 0; width: 250px; height: 300px; background: #fff; }
					.panel.open { display: block; }
					@media (min-width: 1280px) { #drawer-toggle { display: none; } #drawer { display: block; } }
				</style></head><body><header>
					<div id="drawer-toggle" class="toggle" role="button" tabindex="0" aria-haspopup="true" aria-controls="drawer" aria-expanded="false">Menu</div>
					<nav id="drawer" class="panel"><a href="/home">Home</a></nav>
					<div id="menu-toggle" class="toggle" role="button" tabindex="0" aria-haspopup="true" aria-controls="menu" aria-expanded="false">More</div>
					<nav id="menu" class="panel"><a href="/about">About</a></nav>
				</header><main><h1>About</h1></main><script>
					window.resizes = 0; addEventListener('resize', () => window.resizes++);
					for (const toggle of document.querySelectorAll('.toggle')) toggle.addEventListener('click', () => {
						const open = toggle.getAttribute('aria-expanded') !== 'true';
						toggle.setAttribute('aria-expanded', String(open));
						document.getElementById(toggle.getAttribute('aria-controls')).classList.toggle('open', open);
					});
				</script></body></html>` );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states.find( item => item.trigger.selector === '#drawer-toggle' )?.dialog?.restingInline ).toBe( true );
				const menu = report.states.find( item => item.trigger.selector === '#menu-toggle' );
				expect( menu ).toMatchObject( { status: 'captured', dialog: { id: 'menu' } } );
				expect( menu?.dialog?.restingInline ).toBeUndefined();
				// 1440 and 768 once for both panels, then the restore to 390.
				expect( await page.evaluate( () => ( window as unknown as { resizes: number } ).resizes ) ).toBe( 3 );
				await page.close();
			}
		},
		60_000
	);

	it.skipIf( skipBrowserTests )(
		'records a controlled drawer, not the zero-height header wrapping it and its trigger',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 800 } } );
			{
				// Google Sites: every header child is fixed, so the header and its
				// wrapper stay 0px tall whether the sidebar is open or closed.
				await page.setContent( `<!doctype html><html><head><style>
					#toggle { position: fixed; top: 0; left: 0; width: 48px; height: 48px; }
					#drawer { display: none; position: fixed; top: 0; left: 0; width: 250px; height: 100%; background: #fff; }
					#drawer.open { display: block; }
					#scrim { position: fixed; inset: 0; width: 0; opacity: 0; background: #000; }
					#scrim.open { width: 100%; opacity: .6; }
				</style></head><body><header id="site-header"><div class="wrap">
					<div id="toggle" role="button" tabindex="0" aria-haspopup="true" aria-controls="drawer" aria-expanded="false">Menu</div>
					<nav id="drawer" role="navigation"><a href="/home">Home</a><a href="/about">About</a></nav>
					<div id="scrim"></div>
				</div></header><main><h1>About</h1></main><script>
					const toggle = document.getElementById('toggle');
					toggle.addEventListener('click', () => {
						const open = toggle.getAttribute('aria-expanded') !== 'true';
						toggle.setAttribute('aria-expanded', String(open));
						for (const id of ['drawer', 'scrim']) document.getElementById(id).classList.toggle('open', open);
					});
				</script></body></html>` );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				const state = report.states.find( item => item.trigger.selector === '#toggle' );
				expect( state ).toMatchObject( { status: 'captured', dialog: { id: 'drawer' } } );
				expect( state?.dialog?.html ).not.toContain( 'scrim' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'waits for an opening menu instead of capturing a background inside its transparent ancestor',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				await page.setContent( `<!doctype html><style>
					#navigation { display: none; position: fixed; inset: 0; opacity: 0; }
					.header-menu-bg { position: absolute; inset: 0; background: white; }
					#navigation a { position: relative; }
				</style><button id="menu" aria-label="Menu">Menu</button>
				<nav id="navigation"><div class="header-menu-bg"></div><a href="#about">About</a></nav>` );
				await page.locator( '#menu' ).evaluate( ( element ) => {
					element.addEventListener( 'click', () => {
						const navigation = document.querySelector< HTMLElement >( '#navigation' )!;
						navigation.style.display = 'block';
						setTimeout( () => { navigation.style.opacity = '1'; }, 250 );
					} );
				} );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [ { status: 'captured', dialog: { id: 'navigation', tag: 'nav' } } ] );
				expect( report.states[ 0 ].dialog?.html ).toContain( '>About</a>' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'does not count a navigation surface inside a transparent wrapper as already visible',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				await page.setContent( `<!doctype html><button id="menu" aria-label="Menu">Menu</button>
				<div id="overlay" style="opacity: 0; pointer-events: none;">
					<nav id="navigation" style="position: fixed; inset: 0; background: white;"><a href="#about">About</a></nav>
				</div>` );
				await page.locator( '#menu' ).evaluate( ( element ) => {
					element.addEventListener( 'click', () => {
						document.querySelector< HTMLElement >( '#overlay' )!.style.opacity = '1';
					} );
				} );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [ { status: 'captured', dialog: { id: 'navigation', tag: 'nav' } } ] );
				expect( report.states[ 0 ].dialog?.html ).toContain( '>About</a>' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures the in-flow panel a menu button reveals, not an unrelated large nav, and renders it as a dropdown',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				await page.setContent( `<!doctype html><style>body{margin:0}header{position:fixed;top:0;left:0;right:0;height:64px;background:#402}</style>
				<header><button id="menu" aria-label="Toggle menu">Menu</button></header>
				<main style="height:1200px"></main>
				<footer><nav style="display:flex;flex-direction:column;width:350px;height:200px"><a href="/">Home</a><a href="/about">About</a></nav></footer>` );
				await page.locator( '#menu' ).evaluate( ( element ) => {
					element.addEventListener( 'click', () => {
						const panel = document.createElement( 'div' );
						panel.className = 'mobile-panel';
						panel.style.background = '#402';
						panel.innerHTML = '<a href="/podcasts">Podcasts</a><a href="/contact">Contact</a>';
						const style = document.createElement( 'style' );
						style.textContent = '.mobile-panel > * + * { margin-top: 16px; }';
						document.head.append( style );
						document.querySelector( 'header' )!.append( panel );
					} );
				} );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [ { status: 'captured', dialog: { tag: 'div', presentation: 'dropdown' } } ] );
				expect( report.states[ 0 ].dialog?.html ).toContain( '>Podcasts</a>' );
				expect( report.states[ 0 ].dialog?.html ).not.toContain( '>Home</a>' );

				const wired = wireCapturedDialogs( '<header><button aria-label="Toggle menu">Menu</button></header>', report.states );
				expect( report.states[ 0 ].dialog?.css ).toContain( '.mobile-panel > * + * { margin-top: 16px; }' );
				expect( wired ).toContain( 'class="data-blocks-engine-capture-dialog data-blocks-engine-capture-dropdown"' );
				expect( wired ).toContain( '<button aria-label="Toggle menu"' );
				expect( wired ).toContain( '<style data-blocks-engine-capture-dialog-css="true">.mobile-panel > * + * { margin-top: 16px; }</style>' );
				expect( report.states[ 0 ].dialog?.ancestorState?.status ).toBe( 'unverified' );
				await page.setContent( wired );
				await page.getByRole( 'button', { name: 'Toggle menu', exact: true } ).click();
				expect( await page.locator( '[data-blocks-engine-capture-dialog-panel]' ).evaluate( element => getComputedStyle( element ).position ) ).toBe( 'absolute' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )( 'keeps a border the popup styles declare through a custom property', async ( { newPage } ) => {
		const page = await newPage();
		const css = '.box{border:1px solid rgb(var(--ink,1,2,3));border-width:var(--line,2px)}';
		await page.route( 'https://example.test/**', route => route.request().url().endsWith( '.css' )
			? route.fulfill( { contentType: 'text/css', body: css.replaceAll( 'box', 'linked' ) } )
			: route.fulfill( { contentType: 'text/html', body: `<!doctype html><style id="late">.box{color:red}</style><button id="join" aria-haspopup="dialog">Join</button><script>
				document.querySelector('#join').onclick=()=>{
					document.querySelector('#late').textContent+=${ JSON.stringify( css ) };
					document.head.insertAdjacentHTML('beforeend','<link rel="stylesheet" href="/popup.css">');
					document.body.insertAdjacentHTML('beforeend','<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff"><p class="box">Name</p><p class="linked">Mail</p></div>');
				};
			</script>` } ) );
		await page.goto( 'https://example.test/' );
		const { states } = await captureTriggeredDialogs( page, 'https://example.test/' );
		await page.setContent( wireCapturedDialogs( '<!doctype html><html><head></head><body><button id="join">Join</button></body></html>', states ) );
		await page.locator( '#join' ).click();
		for ( const name of [ 'box', 'linked' ] ) expect( await page.locator( `.${ name }` ).evaluate( element => getComputedStyle( element ).border ), name ).toBe( '2px solid rgb(1, 2, 3)' );
	}, 30_000 );

	it.skipIf( skipBrowserTests )( 'records a popup whose only child is fixed, and not one that was already open', async ( { newPage } ) => {
		const page = await newPage();
		await page.route( 'https://example.test/**', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html>
			<div role="dialog" aria-label="Notice"><div style="position:fixed;right:0;bottom:0;width:200px;height:80px"><p>Cookies</p></div></div>
			<button id="join" aria-haspopup="dialog">Join</button><script>
				document.querySelector('#join').onclick=()=>document.body.insertAdjacentHTML('beforeend','<div role="dialog" aria-modal="true"><div style="position:fixed;inset:0;background:#fff"><p id="name">Name</p></div></div>');
				document.addEventListener('keydown',event=>{ if(event.key==='Escape') document.querySelector('[aria-modal]')?.remove(); });
			</script>` } ) );
		await page.goto( 'https://example.test/' );
		const { states } = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect( states ).toMatchObject( [ { status: 'captured', dialog: { role: 'dialog', presentation: 'modal' } } ] );
		await page.setContent( wireCapturedDialogs( '<!doctype html><html><head></head><body><button id="join">Join</button></body></html>', states ) );
		await page.locator( '#join' ).click();
		expect( await page.locator( '#name' ).isVisible() ).toBe( true );
	}, 30_000 );

	it.skipIf( skipBrowserTests )( 'records the menu that opened when an earlier closed menu has the same id', async ( { newPage } ) => {
		const page = await newPage();
		const bar = '<div><button id="share" aria-haspopup="true" aria-expanded="false" aria-controls="menu">Share</button><ul id="menu" role="menu" class="closed"><li>Copy the link</li></ul></div>';
		await page.route( 'https://example.test/**', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><style>.closed { display: none } p ~ div button { visibility: hidden }</style>${ bar }<p>Neutral text</p>${ bar }<script>
			const button = document.querySelector( '#share' ), menu = document.querySelectorAll( '#menu' )[ 1 ];
			const show = open => { button.setAttribute( 'aria-expanded', open ); menu.classList.toggle( 'closed', ! open ); };
			button.onclick = () => show( true );
			document.onkeydown = event => event.key === 'Escape' && show( false );
		</script>` } ) );
		await page.goto( 'https://example.test/' );
		const captured = ( await captureTriggeredDialogs( page, 'https://example.test/' ) ).states.find( state => state.status === 'captured' );
		expect( captured?.dialog?.id ).toBe( 'menu' );
		expect( captured?.dialog?.html ).toMatch( /^<ul(?![^>]*closed)[^>]*display: block[^>]*visibility: visible/ );
	} );

	it.skipIf( skipBrowserTests )( 'keeps the styles of a stylesheet the popup loads from another origin', async ( { newPage } ) => {
		const page = await newPage();
		await page.route( /example\.test/, route => route.request().url().endsWith( '.css' )
			? route.fulfill( { contentType: 'text/css', headers: { 'access-control-allow-origin': '*' }, body: '.overlay{position:fixed;inset:0;background:rgb(1, 2, 3) url(img/leaf.png)}' } )
			: route.fulfill( { contentType: 'text/html', body: `<!doctype html><button id="join" aria-haspopup="dialog">Join</button><script>
				document.querySelector('#join').onclick=()=>{
					document.head.insertAdjacentHTML('beforeend','<link rel="stylesheet" href="https://cdn.example.test/css/popup.css">');
					document.body.insertAdjacentHTML('beforeend','<div role="dialog" aria-modal="true"><h2>Join us</h2><div class="overlay"><p>Name</p></div></div>');
				};
			</script>` } ) );
		await page.goto( 'https://example.test/' );
		const { states } = await captureTriggeredDialogs( page, 'https://example.test/' );
		await page.setContent( wireCapturedDialogs( '<!doctype html><html><head></head><body><button id="join">Join</button></body></html>', states ) );
		await page.locator( '#join' ).click();
		expect( await page.locator( '.overlay' ).evaluate( element => { const { position, backgroundColor, backgroundImage } = getComputedStyle( element ); return [ position, backgroundColor, backgroundImage ]; } ) )
			.toEqual( [ 'fixed', 'rgb(1, 2, 3)', 'url("https://cdn.example.test/css/img/leaf.png")' ] );
	}, 30_000 );

	it.skipIf( skipBrowserTests )(
		'dismisses portable triggered dialogs by close control and Escape without handling Escape elsewhere',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			{
				const portable = wireCapturedDialogs(
					'<!doctype html><html><head></head><body><input aria-label="Search"><button id="site-menu" aria-label="Menu">Menu</button></body></html>',
					[
						{
							status: 'captured',
							trigger: { selector: '#site-menu', id: 'site-menu', tag: 'button', ariaHaspopup: 'dialog', label: 'Menu', dataBindings: {} },
							dialog: {
								selector: '#site-navigation',
								tag: 'nav',
								ariaModal: true,
								ariaLabel: 'Site navigation',
								html: '<nav><a href="/">Home</a><a href="/quote">Get a Quote</a><a href="/contact">Contact</a></nav>',
								htmlBytes: 88,
								htmlTruncated: false,
							},
						},
					]
				);
				await page.setContent( portable );
				await page.waitForFunction( () => document.readyState === 'complete' );

				const trigger = page.locator( '#site-menu' );
				await trigger.click();
				expect( await page.getByRole( 'link', { name: 'Home' } ).isVisible() ).toBe( true );
				expect( await page.getByRole( 'link', { name: 'Get a Quote' } ).isVisible() ).toBe( true );
				expect( await page.getByRole( 'link', { name: 'Contact' } ).isVisible() ).toBe( true );
				await page.waitForFunction( () =>
					document.querySelector( '#site-menu' )?.getAttribute( 'aria-label' ) === 'Close Menu'
				);
				expect( await trigger.getAttribute( 'aria-label' ) ).toBe( 'Close Menu' );
				await page.locator( '[data-blocks-engine-capture-dialog-close]' ).click();
				expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				expect( await page.evaluate( () => document.activeElement?.id ) ).toBe( 'site-menu' );

				await trigger.click();
				await page.keyboard.press( 'Escape' );
				expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				expect( await page.evaluate( () => document.activeElement?.id ) ).toBe( 'site-menu' );

				await page.locator( 'input' ).focus();
				await page.evaluate( () => {
					document.addEventListener( 'keydown', ( event ) => {
						document.body.dataset.escapePrevented = String( event.defaultPrevented );
					}, { once: true } );
				} );
				await page.keyboard.press( 'Escape' );
				expect( await page.locator( 'body' ).getAttribute( 'data-escape-prevented' ) ).toBe( 'false' );

				await page.setContent( '<!doctype html><input aria-label="Normal page input">' );
				await page.evaluate( () => {
					document.addEventListener( 'keydown', ( event ) => {
						document.body.dataset.escapePrevented = String( event.defaultPrevented );
					}, { once: true } );
				} );
				await page.getByRole( 'textbox', { name: 'Normal page input' } ).focus();
				await page.keyboard.press( 'Escape' );
				expect( await page.locator( 'body' ).getAttribute( 'data-escape-prevented' ) ).toBe( 'false' );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a bounded inert snapshot after a dialog trigger click',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body>
				<button aria-haspopup="dialog" data-modalid="signup">Contact</button>
				<a href="/account" aria-haspopup="dialog">Account</a>
				<script>
					document.querySelector('button').addEventListener('click', () => {
						const dialog = document.createElement('div');
						dialog.id = 'signup';
						dialog.setAttribute('role', 'dialog');
						dialog.setAttribute('aria-modal', 'true');
						dialog.setAttribute('aria-label', 'Contact');
						dialog.innerHTML = '<form onclick="unsafe()"><input name="name" placeholder="Name"><iframe src="https://third-party.invalid"></iframe><button type="button" aria-label="Close">Close</button></form>';
						document.body.append(dialog);
						document.addEventListener('keydown', event => { if (event.key === 'Escape') dialog.remove(); }, { once: true });
					});
				</script>
			</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.schema ).toBe( INTERACTION_STATES_SCHEMA );
				expect( report.states ).toHaveLength( 1 );
				expect( report.states[ 0 ] ).toMatchObject( {
					status: 'captured',
					trigger: {
						ariaHaspopup: 'dialog',
						dataBindings: { 'data-modalid': 'signup' },
					},
					dialog: { id: 'signup', role: 'dialog', ariaModal: true, ariaLabel: 'Contact' },
				} );
				const html = report.states[ 0 ].dialog?.html ?? '';
				expect( html ).toContain( 'placeholder="Name"' );
				expect( html ).not.toContain( '<iframe' );
				expect( html ).not.toContain( 'onclick=' );
				expect(
					await page
						.locator( '[data-lib-interaction-trigger],[data-lib-interaction-dialog]' )
						.count()
				).toBe( 0 );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'prevents anchor navigation through popup restoration and removes the guard afterward',
		async ({ newPage }) => {

			const page = await newPage();
			page.setDefaultTimeout( 1_000 );
			const origin = 'https://popup-navigation.test';
			{
				await page.route( `${ origin }/**`, route => route.fulfill( { contentType: 'text/html', body: '<h1>Destination</h1>' } ) );
				await page.goto( `${ origin }/preferences` );
				await page.setContent( `<!doctype html><body>
					<a id="opener" role="button" href="/collections/men" aria-haspopup="dialog" aria-controls="menu-dialog">MEN</a>
					<input id="choice" type="checkbox"><a id="ordinary" href="/collections/men">Ordinary navigation</a>
					<button id="later" aria-haspopup="dialog">Search</button>
					<script>
						const opener = document.querySelector('#opener');
						window.originalOpener = opener;
						window.dialog = null;
						window.clicks = 0;
						window.choiceChanges = 0;
						document.querySelector('#choice').addEventListener('change', () => window.choiceChanges++);
						opener.addEventListener('click', event => {
							window.clicks++;
							document.querySelector('#choice').click();
							if (window.dialog) { window.dialog.remove(); window.dialog = null; return; }
							event.preventDefault();
							window.dialog = document.createElement('div');
							window.dialog.id = 'menu-dialog';
							window.dialog.setAttribute('role', 'dialog');
							window.dialog.textContent = 'Menu contents';
							document.body.append(window.dialog);
						} );
						document.querySelector('#later').addEventListener('click', () => {
							const panel = document.createElement('div'); panel.id='search-dialog'; panel.setAttribute('role','dialog');
							panel.innerHTML='<p>Search contents</p><button aria-label="Close">Close</button>';
							panel.querySelector('button').addEventListener('click', () => panel.remove()); document.body.append(panel);
						});
					</script>
				</body>` );
				const initialUrl = page.url();
				const report = await captureTriggeredDialogs( page, initialUrl );
				expect( report.states ).toMatchObject( [
					{ status: 'captured', trigger: { label: 'MEN' }, dialog: { html: expect.stringContaining( 'Menu contents' ) } },
					{ status: 'captured', trigger: { id: 'later' }, dialog: { html: expect.stringContaining( 'Search contents' ) } },
				] );
				expect( page.url() ).toBe( initialUrl );
				expect( await page.locator( '#opener' ).evaluate( element => element === ( window as typeof window & { originalOpener: Element } ).originalOpener ) ).toBe( true );
				expect( await page.locator( '[role="dialog"]' ).count() ).toBe( 0 );
				expect( await page.locator( '#opener' ).getAttribute( 'href' ) ).toBe( '/collections/men' );
				expect( await page.evaluate( () => {
					const state = window as typeof window & { clicks: number; choiceChanges: number };
					return { clicks: state.clicks, choiceChanges: state.choiceChanges };
				} ) ).toEqual( { clicks: 2, choiceChanges: 2 } );
				await page.locator( '#ordinary' ).click();
				await page.waitForURL( `${ origin }/collections/men` );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'rejects removed and replaced source triggers without probing their replacements',
		async ({ newPage }) => {

			const page = await newPage();
			page.setDefaultTimeout( 1_000 );
			{
				await page.setContent( `<!doctype html><body>
					<button id="first" aria-haspopup="dialog">First</button>
					<button id="removed" aria-haspopup="dialog">Removed</button>
					<button id="replaced" aria-haspopup="dialog">Replaced</button>
					<button id="last" aria-haspopup="dialog">Last</button>
					<script>
						window.replacementClicks = 0;
						function openPanel(label) {
							const panel = document.createElement('div'); panel.setAttribute('role','dialog');
							panel.innerHTML='<p>'+label+'</p><button aria-label="Close">Close</button>';
							panel.querySelector('button').addEventListener('click',()=>panel.remove()); document.body.append(panel);
						}
						document.querySelector('#first').addEventListener('click',e=>{e.preventDefault();
							document.querySelector('#removed').remove();
							const original=document.querySelector('#replaced'), replacement=original.cloneNode(true);
							replacement.addEventListener('click',()=>window.replacementClicks++); original.replaceWith(replacement);
							openPanel('First content');
						});
						document.querySelector('#last').addEventListener('click',()=>openPanel('Last content'));
					</script></body>` );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states.map( state => [ state.trigger.id, state.status ] ) ).toEqual( [
					[ 'first', 'captured' ], [ 'removed', 'click-failed' ], [ 'replaced', 'click-failed' ], [ 'last', 'captured' ],
				] );
				for ( const id of [ 'removed', 'replaced' ] ) {
					expect( report.states.find( state => state.trigger.id === id )?.error ).toContain( 'Source trigger was removed or replaced' );
				}
				expect( await page.evaluate( () => ( window as typeof window & { replacementClicks: number } ).replacementClicks ) ).toBe( 0 );
			}
		},
		15_000
	);

	it.skipIf( skipBrowserTests )(
		'keeps an anchor-button mobile menu that slides in from off-screen',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 390, height: 844 } } );
			const markup = `<!doctype html><html><head></head><body>
				<header>
					<a id="menu-toggle" role="button" href="#" aria-haspopup="menu" aria-expanded="false" aria-label="Open menu">Menu</a>
					<nav id="desktop-nav"><a href="/guides">Guides</a><a href="/contact">Contact</a></nav>
				</header>
				<div id="mobile-menu" role="navigation" aria-label="Site" style="position:fixed;inset:0;transform:translateX(-100vw);visibility:visible;background:#fff">
					<a href="/guides">Field notes</a>
					<a href="/contact">Write to us</a>
				</div>
				<script>
					document.getElementById('menu-toggle').addEventListener('click', (event) => {
						event.preventDefault();
						const trigger = event.currentTarget;
						const menu = document.getElementById('mobile-menu');
						const open = trigger.getAttribute('aria-expanded') !== 'true';
						trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
						menu.style.transform = open ? 'translateX(0)' : 'translateX(-100vw)';
					});
				</script>
			</body></html>`;
			{
				await page.setContent( markup );
				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				expect( report.states ).toMatchObject( [
					{
						status: 'captured',
						trigger: { id: 'menu-toggle', tag: 'a', role: 'button', ariaHaspopup: 'menu', label: 'Open menu' },
						dialog: { id: 'mobile-menu', tag: 'div' },
					},
				] );
				expect( report.states[ 0 ].dialog?.html ).toContain( 'href="/guides"' );
				expect( report.states[ 0 ].dialog?.html ).toContain( 'Field notes' );
				expect( report.states[ 0 ].dialog?.html ).not.toContain( 'id="desktop-nav"' );

				const portable = wireCapturedDialogs(
					'<!doctype html><html><head></head><body><header><a id="menu-toggle" role="button" href="#" aria-haspopup="menu" aria-expanded="false" aria-label="Open menu">Menu</a><nav id="desktop-nav"><a href="/guides">Guides</a><a href="/contact">Contact</a></nav></header><div id="mobile-menu" role="navigation" aria-label="Site" style="position:fixed;inset:0;transform:translateX(-100vw);visibility:visible;background:#fff"><a href="/guides">Field notes</a><a href="/contact">Write to us</a></div></body></html>',
					report.states
				);
				expect( portable ).toContain( 'id="desktop-nav"' );
				expect( portable ).toContain( '<nav id="desktop-nav">' );
				await page.setContent( portable );
				const desktopGuides = page.locator( '#desktop-nav a[href="/guides"]' );
				expect( await desktopGuides.evaluate( ( link ) => link.closest( '[data-blocks-engine-capture-dialog-panel]' ) === null ) ).toBe( true );
				expect( await desktopGuides.isVisible() ).toBe( true );

				const trigger = page.locator( '#menu-toggle' );
				await trigger.click();
				const menuGuides = page.locator( '[data-blocks-engine-capture-dialog-panel]:not([hidden]) a[href="/guides"]' );
				const menuContact = page.locator( '[data-blocks-engine-capture-dialog-panel]:not([hidden]) a[href="/contact"]' );
				expect( await menuGuides.isVisible() ).toBe( true );
				expect( await menuContact.isVisible() ).toBe( true );
				await page.locator( '[data-blocks-engine-capture-dialog-close]' ).click();
				expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				expect( await menuGuides.isVisible() ).toBe( false );
				await trigger.click();
				await page.keyboard.press( 'Escape' );
				expect( await trigger.getAttribute( 'aria-expanded' ) ).toBe( 'false' );
				expect( await desktopGuides.isVisible() ).toBe( true );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'captures a current-route button popup with generic aria-haspopup and preserves its links offline',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			const markup = `<!doctype html><html><head><style>
				.nav { position: relative; }
				.panel { position: absolute; top: 100%; right: 0; width: 224px; background: white; }
				.panel a { display: block; padding: 10px; }
			</style></head><body><header><div class="nav">
				<button type="button" aria-haspopup="true" aria-expanded="false">About<span aria-hidden="true">⌄</span></button>
			</div></header><main>About page</main>
			<script>
				const nav = document.querySelector('.nav');
				const button = nav.querySelector('button');
				button.addEventListener('click', () => {
					const open = button.getAttribute('aria-expanded') === 'true';
					button.setAttribute('aria-expanded', String(!open));
					if (open) nav.querySelector('.panel').remove();
					else {
						const panel = document.createElement('div');
						panel.className = 'panel';
						panel.innerHTML = '<a href="/">Home</a><a href="/about" aria-current="page">About</a><a href="/contact">Contact</a>';
						nav.append(panel);
					}
				});
			</script></body></html>`;
			{
				await page.setContent( markup );
				const report = await captureTriggeredDialogs( page, 'https://example.test/about' );
				expect( report.states ).toMatchObject( [ {
					status: 'captured',
					trigger: { tag: 'button', ariaHaspopup: 'true', label: 'About⌄' },
					dialog: { tag: 'div', presentation: 'dropdown' },
				} ] );
				expect( report.states[ 0 ].dialog?.html ).toContain( 'aria-current="page"' );
				expect( await page.locator( '.panel' ).count() ).toBe( 0 );
				const portable = wireCapturedDialogs( markup.replace( /<script>[\s\S]*?<\/script>/, '' ), report.states );
				await page.setContent( portable );
				const trigger = page.locator( 'header button' );
				expect( await page.locator( '[data-blocks-engine-capture-dialog-panel]' ).count() ).toBe( 1 );
				expect( await page.locator( '.data-blocks-engine-capture-dialog a:visible' ).count() ).toBe( 0 );
				await trigger.click();
				expect( await page.locator( '.data-blocks-engine-capture-dialog a:visible' ).allTextContents() ).toEqual( [ 'Home', 'About', 'Contact' ] );
				expect( await page.locator( '.data-blocks-engine-capture-dialog a[aria-current="page"]' ).getAttribute( 'href' ) ).toBe( '/about' );
				await trigger.click();
				expect( await page.locator( '.data-blocks-engine-capture-dialog a:visible' ).count() ).toBe( 0 );
				await trigger.focus();
				await page.keyboard.press( 'Enter' );
				expect( await page.locator( '.data-blocks-engine-capture-dialog a:visible' ).count() ).toBe( 3 );
				await page.keyboard.press( 'Escape' );
				expect( await page.locator( '[data-blocks-engine-capture-dialog-panel]' ).evaluate( element => ( element as HTMLElement ).hidden ) ).toBe( true );
			}
		},
		30_000
	);

	it.skipIf( skipBrowserTests )(
		'clicks the menu first and only seven other unambiguous dialog triggers',
		async ({ newPage }) => {

			const page = await newPage( { viewport: { width: 1200, height: 800 } } );
			{
				await page.setContent( `<!doctype html><body>
				<button id="ambiguous" aria-haspopup="true">Ambiguous popup</button>
				<button id="disabled" aria-haspopup="dialog" aria-disabled="true">Disabled</button>
				<a id="navigation" href="/account" aria-haspopup="dialog">Account</a>
				<div id="candidates"></div>
				<button id="menu" aria-haspopup="menu">Menu</button>
				<script>
					window.clicked = [];
					const recordDialog = button => button.addEventListener('click', () => {
						window.clicked.push(button.id);
						const dialog = document.createElement('dialog');
						dialog.id = 'dialog-' + button.id;
						dialog.setAttribute('role', 'dialog');
						dialog.innerHTML = '<button type="button" aria-label="Close">Close</button>';
						dialog.addEventListener('cancel', () => dialog.remove());
						document.body.append(dialog);
						dialog.showModal();
					});
					recordDialog(document.querySelector('#menu'));
					const candidates = document.querySelector('#candidates');
					for (let index = 0; index < 10; index++) {
						const button = document.createElement('button');
						button.id = 'candidate-' + index;
						button.setAttribute('aria-haspopup', 'dialog');
						button.textContent = 'Candidate ' + index;
						recordDialog(button);
						candidates.append(button);
					}
					for (const id of ['ambiguous', 'disabled', 'navigation']) {
						document.querySelector('#' + id).addEventListener('click', event => {
							event.preventDefault();
							window.clicked.push(id);
						});
					}
				</script>
			</body>` );

				const report = await captureTriggeredDialogs( page, 'https://example.test/' );
				const clicked = await page.evaluate(
					() => ( window as typeof window & { clicked: string[] } ).clicked
				);

				expect( report.states ).toHaveLength( 8 );
				expect( report.states.every( ( state ) => state.status === 'captured' ) ).toBe( true );
				expect( clicked ).toEqual(
					[ 'menu', ...Array.from( { length: 7 }, ( _, index ) => `candidate-${ index }` ) ]
				);
			}
		},
		60_000
	);
} );

it.skipIf( skipBrowserTests )( 'opens the share menu of every card in a listing', async ({ newPage }) => {

	const page = await newPage( { viewport: { width: 1200, height: 800 } } );
	try {
		await page.setContent( `<!doctype html><style>ul{display:none}ul.open{display:block}</style><main></main><script>
			for (let index = 0; index < 12; index++) {
				const card = document.createElement('article');
				card.innerHTML = '<button aria-haspopup="true" aria-expanded="false" aria-controls="menu-' + index + '">Share</button><ul id="menu-' + index + '" role="menu"><li><a href="/post-' + index + '">Copy link</a></li></ul>';
				const button = card.querySelector('button');
				const toggle = open => { button.setAttribute('aria-expanded', open); card.querySelector('ul').classList.toggle('open', open); };
				button.addEventListener('click', () => toggle(button.getAttribute('aria-expanded') !== 'true'));
				addEventListener('keydown', event => { if (event.key === 'Escape') toggle(false); });
				document.querySelector('main').append(card);
			}</script>` );
		const { states } = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect( states.map( state => [ state.status, state.dialog?.id ] ) ).toEqual( Array.from( { length: 12 }, ( _, index ) => [ 'captured', `menu-${ index }` ] ) );
	} finally {
		await page.close();
	}
}, 60_000 );

// Blog themes print one share menu above and below a post, both with the same ids.
it.skipIf( skipBrowserTests )( 'opens each of two menus whose buttons and panels repeat their ids', async ({ newPage }) => {

	const page = await newPage( { viewport: { width: 390, height: 800 } } );
	try {
		await page.setContent( `<!doctype html><style>ul{display:none}ul.open{display:block}</style><main></main><script>
			for (const place of ['top', 'bottom']) {
				const share = document.createElement('div');
				share.innerHTML = '<button id="share-7" aria-haspopup="true" aria-expanded="false" aria-controls="menu-7">Share</button><ul id="menu-7" role="menu"><li><a href="/' + place + '">Copy link</a></li></ul>';
				const button = share.querySelector('button'), menu = share.querySelector('ul');
				const toggle = open => { button.setAttribute('aria-expanded', open); menu.classList.toggle('open', open); if (open) document.body.append(menu); };
				button.addEventListener('click', () => toggle(button.getAttribute('aria-expanded') !== 'true'));
				addEventListener('keydown', event => { if (event.key === 'Escape') toggle(false); });
				document.querySelector('main').append(share);
			}</script>` );
		const { states } = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect( states.map( state => [ state.status, state.trigger.selector, state.dialog?.html.match( /href="([^"]+)/ )?.[ 1 ] ] ) ).toEqual( [
			[ 'captured', 'body > main > div:nth-of-type(1) > button', '/top' ],
			[ 'captured', 'body > main > div:nth-of-type(2) > button', '/bottom' ],
		] );
	} finally {
		await page.close();
	}
}, 60_000 );

it.skipIf( skipBrowserTests )( 'reports a load-more listing as unsupported without observing replay evidence for it', async ({ newPage }) => {

	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	try {
		await page.setContent( `<!doctype html><main><div role="list"><div role="listitem">One</div><div role="listitem" class="more" hidden>Two <a href="/two">Read more</a></div></div>
		<button id="more">View more</button></main>
		<script>window.resizes=0;addEventListener('resize',()=>{if(innerWidth!==1440)window.resizes++;});
		document.getElementById('more').addEventListener('click',e=>{e.preventDefault();document.querySelector('.more').hidden=false;});</script>` );
		const report = await captureTriggeredDialogs( page, 'https://example.test/' );
		expect( report.states.find( item => item.trigger.id === 'more' ) ).toMatchObject( { status: 'unsupported', dialog: { role: 'listitem' } } );
		// The resting-panel sweep visits other widths: evidence only a replayed surface uses.
		// A new page can report its own width late, which is not the sweep.
		expect( await page.evaluate( () => ( window as unknown as { resizes: number } ).resizes ) ).toBe( 0 );
	} finally {
		await page.close();
	}
} );

describe( 'root class evidence', () => {
	// A cart that locks page scrolling while open, releasing the lock a few
	// frames after its panel closes; a sign-in control whose modal (with the
	// same lock) loads late after a non-navigating click, optionally taking the
	// lock before its modal mounts (Escape has nothing to close until then).
	const source = ( { lateSignIn, releaseMs, lockFirst = false }: { lateSignIn: boolean; releaseMs: number; lockFirst?: boolean } ) => `<!doctype html><style>.locked{overflow:hidden}</style><body class="site">
		<header><a id="cart" href="#" role="button" aria-haspopup="dialog" aria-label="Cart">Cart</a>${ lateSignIn ? '<button id="sign-in" type="button">Sign in</button>' : '' }</header><main>Body</main>
		<script>
		const open = id => { if ( document.getElementById( id ) ) return; const panel = document.createElement( 'div' ); panel.id = id; panel.setAttribute( 'role', 'dialog' ); panel.setAttribute( 'aria-modal', 'true' );
			panel.style.cssText = 'position:fixed;inset:0;background:white'; panel.innerHTML = '<p>' + id + ' panel</p>'; document.body.append( panel ); document.body.classList.add( 'locked' ); };
		const close = () => { const panels = document.querySelectorAll( '[role=dialog]' ); if ( ! panels.length ) return; panels.forEach( panel => panel.remove() ); setTimeout( () => document.body.classList.remove( 'locked' ), ${ releaseMs } ); };
		document.getElementById( 'cart' ).addEventListener( 'click', event => { event.preventDefault(); setTimeout( () => open( 'cart-panel' ), 50 ); } );
		document.getElementById( 'sign-in' )?.addEventListener( 'click', () => { ${ lockFirst ? "document.body.classList.add( 'locked' );" : '' } setTimeout( () => open( 'sign-in-panel' ), ${ lockFirst ? 3_000 : 700 } ); } );
		document.addEventListener( 'keydown', event => { if ( event.key === 'Escape' ) close(); } );
		</script></body>`;

	it.skipIf( skipBrowserTests )( 'records the root classes a dialog adds when its runtime releases them after the panel closes', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1280, height: 800 } } );
		await page.setContent( source( { lateSignIn: false, releaseMs: 400 } ) );
		const report = await captureTriggeredDialogs( page, 'https://example.test/' );
		const cart = report.states.find( state => state.trigger.label === 'Cart' );
		expect( cart?.status ).toBe( 'captured' );
		expect( cart?.dialog?.rootClassState ).toEqual( [ { root: 'body', removed: [], added: [ 'locked' ] } ] );
	}, 30_000 );

	it.skipIf( skipBrowserTests )( 'measures a dialog\'s root classes from the resting page when an earlier probe left a late modal open', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1280, height: 800 } } );
		await page.route( 'https://late-modal.test/**', route => route.fulfill( { contentType: 'text/html', body: source( { lateSignIn: true, releaseMs: 0 } ) } ) );
		await page.goto( 'https://late-modal.test/' );
		const report = await captureTriggeredDialogs( page, 'https://late-modal.test/' );
		const cart = report.states.find( state => state.trigger.label === 'Cart' );
		expect( cart?.status ).toBe( 'captured' );
		expect( cart?.dialog?.rootClassState ).toEqual( [ { root: 'body', removed: [], added: [ 'locked' ] } ] );
	}, 30_000 );

	it.skipIf( skipBrowserTests )( 'measures from the resting page when a late modal locks the page before it mounts', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1280, height: 800 } } );
		await page.route( 'https://late-modal.test/**', route => route.fulfill( { contentType: 'text/html', body: source( { lateSignIn: true, releaseMs: 0, lockFirst: true } ) } ) );
		await page.goto( 'https://late-modal.test/' );
		const report = await captureTriggeredDialogs( page, 'https://late-modal.test/' );
		const cart = report.states.find( state => state.trigger.label === 'Cart' );
		expect( cart?.status ).toBe( 'captured' );
		expect( cart?.dialog?.rootClassState ).toEqual( [ { root: 'body', removed: [], added: [ 'locked' ] } ] );
	}, 30_000 );

	// A runtime that counts nothing: one shared lock class, which any surface's
	// close releases. A sign-in control takes it and never mounts its surface
	// (its bootstrap request refused), so Escape has nothing to dismiss.
	it.skipIf( skipBrowserTests )( 'attributes a held lock to the dialog whose close releases it', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1280, height: 800 } } );
		await page.route( 'https://orphan-lock.test/**', route => route.fulfill( { contentType: 'text/html', body: `<!doctype html><style>.locked{overflow:hidden}</style><body class="site">
			<header><a id="cart" href="#" role="button" aria-haspopup="dialog" aria-label="Cart">Cart</a><button id="sign-in" type="button">Sign in</button></header><main>Body</main>
			<script>
			document.getElementById( 'sign-in' ).addEventListener( 'click', () => document.body.classList.add( 'locked' ) );
			document.getElementById( 'cart' ).addEventListener( 'click', event => { event.preventDefault(); setTimeout( () => {
				const panel = document.createElement( 'div' ); panel.id = 'cart-panel'; panel.setAttribute( 'role', 'dialog' ); panel.setAttribute( 'aria-modal', 'true' );
				panel.style.cssText = 'position:fixed;inset:0;background:white'; panel.innerHTML = '<p>Cart panel</p>'; document.body.append( panel ); document.body.classList.add( 'locked' );
			}, 50 ); } );
			document.addEventListener( 'keydown', event => { if ( event.key !== 'Escape' ) return; const panel = document.getElementById( 'cart-panel' ); if ( ! panel ) return; panel.remove(); setTimeout( () => document.body.classList.remove( 'locked' ), 100 ); } );
			</script></body>` } ) );
		await page.goto( 'https://orphan-lock.test/' );
		const report = await captureTriggeredDialogs( page, 'https://orphan-lock.test/' );
		const cart = report.states.find( state => state.trigger.label === 'Cart' );
		expect( cart?.status ).toBe( 'captured' );
		expect( cart?.dialog?.rootClassState ).toEqual( [ { root: 'body', removed: [], added: [ 'locked' ] } ] );
	}, 40_000 );
} );

describe( 'lazily loaded panels', () => {
	// A panel whose code the runtime fetches on first activation mounts only
	// once that code arrives; a slow chunk must not read as a trigger that
	// opens nothing.
	it.skipIf( skipBrowserTests )( 'waits for a panel whose code its first activation fetches', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1280, height: 800 } } );
		await page.route( 'https://lazy-panel.test/**', async route => {
			const path = new URL( route.request().url() ).pathname;
			if ( path === '/cart-controller.js' ) {
				await new Promise( resolve => setTimeout( resolve, 1_500 ) );
				return route.fulfill( { contentType: 'application/javascript', headers: { 'cache-control': 'no-store' }, body: `const s=document.createElement('script');s.src='/cart-view.js';document.head.append(s);` } );
			}
			if ( path === '/cart-view.js' ) {
				await new Promise( resolve => setTimeout( resolve, 1_500 ) );
				return route.fulfill( { contentType: 'application/javascript', headers: { 'cache-control': 'no-store' }, body: `const d=document.createElement('div');d.id='cart';d.setAttribute('role','dialog');d.setAttribute('aria-label','Cart');d.style.cssText='position:fixed;inset:0 0 0 auto;width:320px;background:#fff';d.innerHTML='<p>Your cart is empty</p><button id="close-cart" aria-label="Close">x</button>';d.querySelector('button').onclick=()=>d.remove();document.body.append(d);` } );
			}
			return route.fulfill( { contentType: 'text/html', body: `<!doctype html><body><header><a id="cart-button" role="button" href="/cart" aria-label="Cart">Cart</a></header><main>Body</main>
			<script>document.getElementById('cart-button').addEventListener('click',e=>{e.preventDefault();const s=document.createElement('script');s.src='/cart-controller.js';document.head.append(s);});</script></body>` } );
		} );
		await page.goto( 'https://lazy-panel.test/' );
		const report = await captureTriggeredDialogs( page, 'https://lazy-panel.test/' );
		const state = report.states.find( item => item.trigger.id === 'cart-button' );
		expect( state?.status ).toBe( 'captured' );
		expect( state?.dialog ).toMatchObject( { role: 'dialog', ariaLabel: 'Cart' } );
	}, 30_000 );
} );

it.skipIf( skipBrowserTests )( 'records form dropdowns before other popups and names one whose options it lacks', async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 1280, height: 800 } } );
	const button = ( id: string, attributes: string ) => `<button type="button" id="${ id }" ${ attributes }>${ id }</button>`;
	await page.setContent( `<header>${ button( 'site', 'aria-haspopup="menu"' ) }</header><main>${ button( 'offer', 'aria-haspopup="dialog"' ) }
		<form>${ button( 'size', 'role="combobox"' ) }${ button( 'colour', 'role="combobox"' ) }<input id="town" role="combobox"></form></main>
		<script>const close=()=>document.querySelector('[data-open]')?.remove();
		for(const [id,role] of [['site','menu'],['offer','dialog'],['size','listbox']])document.getElementById(id).onclick=()=>{close();document.body.insertAdjacentHTML('beforeend','<div data-open id="'+id+'-panel" role="'+role+'"><div role="option">Small</div><div role="option">Large</div></div>')};
		document.onkeydown=event=>{if(event.key==='Escape')close()};</script>` );
	const popupTriggers: CapturedDialogInteraction[ 'trigger' ][] = [];
	const { states } = await captureTriggeredDialogs( page, 'https://example.com/', { popupTriggers } );
	expect( states.map( state => [ state.trigger.id, state.status ] ) ).toEqual( [ [ 'site', 'captured' ], [ 'size', 'captured' ], [ 'colour', 'no-dialog' ], [ 'town', 'no-dialog' ], [ 'offer', 'captured' ] ] );
	expect( popupInteractionLosses( states ).map( loss => loss.reason ) ).toEqual( [ expect.stringMatching( /^popup trigger "colour" .*has no recorded popup/ ) ] );
	// A budget that ends early reports the ones announced here.
	expect( popupTriggers.map( trigger => trigger.id ) ).toEqual( [ 'size', 'colour', 'offer' ] );
}, 30_000 );

it.skipIf( skipBrowserTests )( 'records every dropdown of a long form', async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 1280, height: 1200 } } );
	const ids = Array.from( { length: 10 }, ( _, index ) => `field-${ index }` );
	await page.setContent( `<main><form>${ ids.map( id => `<button type="button" id="${ id }" role="combobox" style="display:block">Choose</button>` ).join( '' ) }</form></main>
		<script>const close=()=>document.querySelector('[data-open]')?.remove();
		document.querySelectorAll('button').forEach(button=>button.onclick=()=>{close();document.body.insertAdjacentHTML('beforeend','<div data-open role="listbox"><div role="option">'+button.id+'</div></div>')});
		document.onkeydown=event=>{if(event.key==='Escape')close()};</script>` );
	const popupTriggers: CapturedDialogInteraction[ 'trigger' ][] = [];
	const { states } = await captureTriggeredDialogs( page, 'https://example.com/', { popupTriggers } );
	expect( states.map( state => [ state.trigger.id, state.status ] ) ).toEqual( ids.map( id => [ id, 'captured' ] ) );
	expect( popupTriggers.map( trigger => trigger.id ) ).toEqual( ids );
}, 60_000 );

// One popup, four openers. The first loses the click that loads its handler, the
// second's fields arrive after the panel's first paint, the third's never do,
// and the fourth declares the popup but is bound to nothing.
it.skipIf( skipBrowserTests )( 'records a popup whose handler or form arrives late, and reports one it could not record whole', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		const send = ( type: string, body: string, delay: number ) => setTimeout( () => { response.setHeader( 'content-type', type ); response.setHeader( 'cache-control', 'no-store' ); response.end( body ); }, delay );
		if ( request.url === '/definition.json' ) return void send( 'application/json', '{}', 2_600 );
		if ( request.url === '/fields.js' ) return void send( 'text/javascript', 'document.querySelector("#popup form").prepend("Which workshop would you like?")', 900 );
		if ( request.url === '/stalled.js' ) return;
		send( 'text/html', `<!doctype html><main>${ [ 'late', 'form', 'stalled', 'inert' ].map( id => `<p><button id="${ id }" aria-haspopup="dialog" data-popupid="signup">Join ${ id }</button></p>` ).join( '' ) }</main>
		<script>
		const close=()=>document.getElementById('popup')?.remove();
		const open=script=>{close();document.body.insertAdjacentHTML('beforeend','<div id="popup" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff"><form><label>First name <input></label></form></div>');
		if(script)document.body.append(Object.assign(document.createElement('script'),{src:script}));};
		const on=(id,run)=>document.getElementById(id).addEventListener('click',run);
		document.getElementById('late').addEventListener('click',()=>setTimeout(()=>on('late',()=>open()),50),{once:true});
		on('form',()=>fetch('/definition.json').then(()=>open('/fields.js')));
		on('stalled',()=>open('/stalled.js'));
		document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});
		</script>`, 0 );
	} );
	const page = await newPage( { viewport: { width: 1280, height: 800 } } );
	await page.goto( origin );
	const { states } = await captureTriggeredDialogs( page, page.url() );
	const outcome = ( id: string ) => states.filter( state => state.trigger.id === id ).map( state => [ state.status, state.dialog?.html.includes( 'First name' ), state.dialog?.html.includes( 'Which workshop' ) ] );
	expect( outcome( 'late' ) ).toEqual( [ [ 'captured', true, false ] ] );
	expect( outcome( 'form' ) ).toEqual( [ [ 'captured', true, true ] ] );
	expect( outcome( 'stalled' ) ).toEqual( [ [ 'captured', true, false ] ] );
	expect( popupInteractionLosses( states ).map( loss => [ loss.code, loss.reason ] ) ).toEqual( [
		[ 'interaction_unreplayable', expect.stringMatching( /^popup trigger "Join stalled" .*data-popupid="signup".*incomplete popup: .*still loading/ ) ],
		[ 'interaction_unreplayable', expect.stringMatching( /^popup trigger "Join inert" .*has no recorded popup/ ) ],
	] );

	// A probe budget that ends early names every popup it did not get to.
	const hurried = await newPage( { viewport: { width: 1280, height: 800 } } );
	await hurried.goto( origin );
	await hurried.evaluate( () => document.querySelectorAll( 'button' ).forEach( button => { button.dataset.popupid = button.id; } ) );
	const entry: { blockLosses?: Array< { reason: string } > } = {};
	const context = { page: hurried, url: origin, viewport: { id: 'desktop', width: 1280, height: 800 }, entry, componentBaseline: {}, scriptedLinkSignatures: [], state: createPostBaselineState(), promote: () => {} } as unknown as Parameters< typeof retainPartialPostBaseline >[ 0 ];
	const budget = createPhaseBudget( hurried, 16_000, () => {} );
	await runSteps( postBaselineSteps.filter( step => step.id === 'dialogs' && step.guard ), context, { budget, rendererCrashed: () => false } );
	expect( budget.expired() ).toBe( true );
	retainPartialPostBaseline( context );
	for ( const id of [ 'form', 'stalled', 'inert' ] ) expect( entry.blockLosses?.map( loss => loss.reason ) ).toContainEqual( expect.stringMatching( new RegExp( `"Join ${ id }" .*budget ended` ) ) );

	// An unreached trigger opens the whole popup another trigger of the same name opened.
	const [ late ] = states, state = createPostBaselineState();
	state.dialogStates.push( { ...late!, dialog: { ...late!.dialog!, ancestorState: { status: 'verified', ancestors: [] } }, trigger: { ...late!.trigger, dataBindings: { ...late!.trigger.dataBindings, 'data-modal': 'true' } } } );
	state.popupTriggers.push( late!.trigger, { ...late!.trigger, selector: '#second' }, { ...late!.trigger, selector: '#other', dataBindings: { 'data-popupid': 'other' } }, { ...late!.trigger, selector: '#flag', dataBindings: { 'data-modal': 'true' } } );
	postBaselineSteps.find( step => step.id === 'dialogs' && step.guard )!.partial!( { ...context, state } );
	expect( state.dialogStates.map( ( { trigger, status, dialog } ) => [ trigger.selector, status, dialog?.html, dialog?.ancestorState?.status ] ) ).toEqual( [
		[ late!.trigger.selector, 'captured', late!.dialog!.html, 'verified' ], [ '#second', 'captured', late!.dialog!.html, undefined ],
		[ '#other', 'click-failed', undefined, undefined ], [ '#flag', 'click-failed', undefined, undefined ],
	] );
}, 60_000 );

// A listing repeats one share menu per entry, and the probe budget can end before each is pressed.
it.skipIf( skipBrowserTests )( 'opens the menus a hurried probe never pressed as an observed copy opened, and names the others', async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 1200, height: 800 } } );
	const card = ( id: string, items = '', button = 'Share' ) => `<article><button id="b-${ id }" aria-haspopup="true" aria-expanded="false" aria-controls="m-${ id }">${ button }</button>
		<ul id="m-${ id }" class="menu" role="menu" aria-hidden="true"><li><a href="/post-${ id }">Copy link</a></li>${ items }</ul></article>`;
	await page.setContent( `<!doctype html><style>article{position:relative}.menu{display:none;position:absolute}.menu.open{display:block}</style><main>
		${ card( 'one' ) }${ card( 'two' ) }${ card( 'three' ) }${ card( 'longer', '<li><a href="/print">Print</a></li>' ) }${ card( 'other', '', 'Rate' ) }</main><script>
		const toggle = ( button, open ) => { const menu = document.getElementById( button.getAttribute( 'aria-controls' ) ); button.setAttribute( 'aria-expanded', open ); menu.setAttribute( 'aria-hidden', ! open ); menu.classList.toggle( 'open', open ); };
		const buttons = [ ...document.querySelectorAll( 'button' ) ];
		for ( const button of buttons ) button.onclick = () => toggle( button, button.getAttribute( 'aria-expanded' ) !== 'true' );
		onkeydown = event => { if ( event.key === 'Escape' ) for ( const button of buttons ) toggle( button, false ); };</script>` );
	// A capture's baseline numbers every element, and leaves empty attributes behind, before the probes run.
	await page.evaluate( () => document.querySelectorAll( 'body *' ).forEach( ( element, index ) => {
		element.setAttribute( 'data-blocks-engine-node-id', `n${ index }` );
		if ( element.matches( '#m-two li' ) ) element.setAttribute( 'style', '' );
	} ) );
	const state = createPostBaselineState();
	const { states } = await captureTriggeredDialogs( page, 'https://example.com/', { popupTriggers: state.popupTriggers } );
	expect( states.map( item => item.status ) ).toEqual( Array( 5 ).fill( 'captured' ) );
	const unreached = ( observed: CapturedDialogInteraction[] ) => {
		const partial = { ...state, dialogStates: structuredClone( observed ) };
		postBaselineSteps.find( step => step.id === 'dialogs' && step.guard )!.partial!( { url: 'https://example.com/', viewport: { width: 1200, height: 800 }, state: partial } as unknown as Parameters< typeof retainPartialPostBaseline >[ 0 ] );
		return partial.dialogStates.slice( observed.length );
	};
	const rest = unreached( states.slice( 0, 1 ) );
	expect( rest.map( item => [ item.trigger.id, item.status ] ) ).toEqual( [ [ 'b-two', 'captured' ], [ 'b-three', 'captured' ], [ 'b-longer', 'click-failed' ], [ 'b-other', 'click-failed' ] ] );
	// What is filled in is what pressing it records.
	for ( const index of [ 0, 1 ] ) {
		const { dialog } = rest[ index ]!, pressed = states[ index + 1 ]!.dialog!;
		expect( dialog ).toMatchObject( { selector: pressed.selector, id: pressed.id, html: pressed.html, htmlBytes: pressed.htmlBytes, presentation: pressed.presentation, ancestorState: pressed.ancestorState } );
	}
	expect( JSON.stringify( state.popupTriggers ) ).toContain( 'closedMenu' );
	expect( JSON.stringify( rest ) ).not.toContain( 'closedMenu' );
	// A press that rewrites the menu, or that recorded no menu, is evidence for no other.
	const [ first ] = states;
	const rewritten = { ...first!, dialog: { ...first!.dialog!, html: first!.dialog!.html.replace( 'Copy link', 'Copied' ) } };
	const enclosing = { ...first!, dialog: { ...first!.dialog!, ancestorState: { ...first!.dialog!.ancestorState!, ancestors: [ { selector: 'main', tag: 'main', depth: 2, closed: { class: null }, opened: { class: 'dimmed' } } ] } } };
	for ( const observed of [ rewritten, enclosing, { ...first!, status: 'no-dialog' as const, dialog: undefined } ] ) expect( unreached( [ observed ] ).map( item => item.status ) ).toEqual( Array( 4 ).fill( 'click-failed' ) );
}, 60_000 );

// Five popups that each take seconds to load outlast one phase's usual tenth of the route deadline.
it.skipIf( skipBrowserTests )( 'gives a page of slow popups the rest of the probe window', async ( { newPage, serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/definition.json' ) return void setTimeout( () => { response.setHeader( 'content-type', 'application/json' ); response.setHeader( 'cache-control', 'no-store' ); response.end( '{}' ); }, 2_600 );
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><main>${ [ 1, 2, 3, 4, 5 ].map( id => `<p><button id="b${ id }" aria-haspopup="dialog">Open ${ id }</button></p>` ).join( '' ) }</main><script>
		const close=()=>document.getElementById('popup')?.remove();
		for(const button of document.querySelectorAll('button'))button.addEventListener('click',()=>fetch('/definition.json').then(()=>{close();document.body.insertAdjacentHTML('beforeend','<div id="popup" role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff">Panel '+button.id+'</div>');}));
		document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});
		</script>` );
	} );
	const page = await newPage( { viewport: { width: 1280, height: 800 } } );
	await page.goto( origin );
	const context = { page, url: origin, viewport: { id: 'desktop', width: 1280, height: 800 }, entry: {}, componentBaseline: {}, scriptedLinkSignatures: [], state: createPostBaselineState(), promote: () => {} } as unknown as Parameters< typeof retainPartialPostBaseline >[ 0 ];
	const budget = createPhaseBudget( page, 120_000, () => {} );
	await runSteps( postBaselineSteps.filter( step => step.id === 'dialogs' && step.guard ), context, { budget, rendererCrashed: () => false } );
	expect( budget.expired() ).toBe( false );
	expect( context.state.dialogStates.map( state => state.status ) ).toEqual( Array( 5 ).fill( 'captured' ) );
}, 60_000 );
