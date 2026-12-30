import { afterAll, beforeAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { captureScreenshots } from './screenshotter.js';
import { runWithTrustedOrigins } from '../source-address.js';
import type { ManifestEntry } from './manifest-queue.js';

/**
 * One page per fixture. `responsive` reflows through media queries and hides a
 * hamburger menu at desktop width; `by-agent` serves phones different HTML;
 * `mixed/promo` builds a phone-only element at narrow widths; `mixed/` reflows;
 * each `reorder/` route moves a sibling below the nav breakpoint.
 */
/**
 * Runtime-revealed nav (#1287): items become visible at >=768 and phones get a
 * body class below it; a tablet-only logo rule adds an unrelated 1279 boundary.
 */
const SWITCH_FIXTURE = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Nav</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;font-family:sans-serif}
.bar{display:flex;justify-content:space-between;align-items:center;padding:24px 48px}
.logo{margin:0;font-size:20px}
.menu{margin:0;padding:0;list-style:none;white-space:nowrap}
.item{display:inline-block;padding-left:32px;visibility:hidden}
.burger{display:none}
@media (max-width:767px){.menu{display:none}.burger{display:block}}
@media (min-width:1024px) and (max-width:1279px){.logo{font-size:18px}}
</style></head>
<body>
<header class="bar"><p class="logo">Site Title</p><a class="burger" href="#menu">&#9776;</a>
<nav><ul class="menu">
<li class="item"><a href="/">Home</a></li><li class="item"><a href="/team/">Team</a></li>
<li class="item"><a href="/partners/">Partners</a></li><li class="item"><a href="/store/">Store</a></li>
</ul></nav></header>
<main><p>Body text.</p></main>
<script>
function fit(){var wide=innerWidth>=768;document.querySelectorAll('.item').forEach(function(li){li.style.visibility=wide?'visible':'';});}
if(innerWidth<768){document.body.classList.add("phone");}
fit();addEventListener('resize',fit);
</script>
</body></html>`;

/**
 * Two runtime-rendered layouts switching at 768, plus a widget that mounts at
 * every width, but later at some than at others: late network work, not layout.
 */
const LATE_WIDGET_FIXTURE = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Late widget</title><style>
@media(min-width:768px){main{padding:24px}}@media(min-width:1024px){main{padding:32px}}</style></head><body><main id="root"></main><script>
var wide=matchMedia('(min-width:768px)').matches;
document.getElementById('root').innerHTML=wide?'<section class="desk"><h1>Desk</h1><p>Body</p></section>':'<div class="hand"><h1>Hand</h1></div>';
setTimeout(function(){var w=document.createElement('aside');w.className='widget';w.innerHTML='<div class="widget-grid"><a class="widget-card" href="#a">A</a></div>';document.body.appendChild(w);},innerWidth===768?4500:innerWidth===1024?1500:3000);
</script></body></html>`;

/**
 * Three runtime-rendered layouts selected by `min-width` queries at 1 / 800 /
 * 1280 (#1379): each renders a structurally different tree for its range.
 */
const LAYOUTS_FIXTURE = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Layouts</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;font-family:sans-serif}
@media (min-width:1px){.stack p{margin:0 0 12px}}
@media (min-width:800px){.grid{display:grid;grid-template-columns:1fr 1fr}}
@media (min-width:1280px){.columns{display:flex}.columns aside{width:240px}}
</style></head>
<body><main id="root"></main>
<script>
var layouts={
phone:'<section class="stack" data-layout="phone"><p>One</p><p>Two</p></section>',
middle:'<div class="grid" data-layout="middle"><article><h2>One</h2></article><article><h2>Two</h2></article></div>',
desktop:'<div class="columns" data-layout="desktop"><aside><ul><li>Index</li></ul></aside><div><article><h2>One</h2><p>Lead</p></article><article><h2>Two</h2><p>Lead</p></article></div></div>'
};
var current;
function render(){var key=matchMedia('(min-width:1280px)').matches?'desktop':matchMedia('(min-width:800px)').matches?'middle':'phone';if(key===current)return;current=key;document.getElementById('root').innerHTML=layouts[key];}
render();addEventListener('resize',render);
</script>
</body></html>`;

function page( fixture: string, userAgent: string, path: string ): string {
	if ( fixture === 'builder' ) return builderPage( path );
	if ( fixture === 'counter' ) return counterPage();
	if ( fixture === 'counter-dual' ) return counterPage( userAgent.includes( 'iPhone' ) ? '<p>Get the app</p>' : '' );
	if ( fixture === 'switch' ) return SWITCH_FIXTURE;
	if ( fixture === 'layouts' ) return LAYOUTS_FIXTURE;
	if ( fixture === 'late-widget' ) return LATE_WIDGET_FIXTURE;
	const phoneHtml = fixture === 'by-agent' && userAgent.includes( 'iPhone' ) ? '<p class="phone-only">Download our app</p>' : '';
	const script = fixture === 'mixed' && path === 'runtime' ? '<script>if(innerWidth<600){const node=document.createElement("div");node.id="yui_3_17_2_1_123_45";node.innerHTML="<span>Widget</span>";document.body.prepend(node)}</script>' : fixture === 'mixed' && path === 'promo' ? '<script>if(innerWidth<600){const aside=document.createElement("aside");aside.textContent="Phone promo";document.body.append(aside)}</script>' : '';
	const reorder = reorderFixture( path );
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reflow ${ path }</title><style>
body{margin:0;font:16px Arial}header{display:flex;justify-content:space-between;padding:0;height:60px}
.links a{margin-right:12px}.burger,.more{display:none;width:44px;height:44px}
#drawer,#search{position:fixed;inset:60px 0 0 0;background:#fff}[hidden]{display:none}
.row{display:flex}.col{width:50%;height:120px;box-sizing:border-box}
@media (max-width:600px){.links{display:none}.burger,.more{display:block}.row{display:block}.col{width:100%}}
</style></head><body><header><a href="/${ fixture }/">Home</a><nav class="links"><a href="/${ fixture }/">Home</a><a href="/${ fixture }/about">About</a></nav>
<button class="search" type="button" aria-haspopup="dialog" aria-controls="search">Search</button>
<button id="menu-toggle" class="burger" type="button" aria-label="Menu" aria-haspopup="dialog">≡</button></header>
<div id="search" role="dialog" aria-label="Site search" hidden><input aria-label="Query"></div>
<main><h1>${ path === 'about' ? 'About us' : 'Welcome' }</h1>${ phoneHtml }${ reorder.markup }${ fixture === 'mixed' && path === 'runtime' ? '<img src="/flag.svg" width="120" height="80" onload="const node=document.createElement(\'section\');node.textContent=\'Image loaded\';this.after(node)">' : '' }<div class="row"><div class="col">One</div><div class="col">Two</div></div>
<button class="more" type="button" aria-expanded="false" aria-controls="more-panel">More</button><div id="more-panel" hidden>Phone extras</div></main>
<script>document.querySelector('.more').addEventListener('click',e=>{const d=document.getElementById('more-panel');d.hidden=!d.hidden;e.currentTarget.setAttribute('aria-expanded',String(!d.hidden))});
document.querySelector('.search').addEventListener('click',()=>{const d=document.getElementById('search');d.hidden=!d.hidden});
document.getElementById('menu-toggle').addEventListener('click',()=>{const open=document.getElementById('drawer');if(open){open.remove();return}const d=document.createElement('div');d.id='drawer';d.setAttribute('role','dialog');d.setAttribute('aria-label','Site menu');d.innerHTML='<a href="/${ fixture }/">Home</a><a href="/${ fixture }/about">About</a>';document.body.append(d)});</script>${ script }${ reorder.script }</body></html>`;
}

/**
 * A site-builder navbar: no header, nav or main landmark, a plain-element
 * "Menu" control its runtime binds a click to, and an off-canvas link drawer
 * it slides in, hidden at desktop width. `about` places the navbar one level
 * shallower; `contact` links its own translation from the navbar.
 */
function builderPage( path: string ): string {
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Builder ${ path }</title><style>
body{margin:0;font:16px Arial}.navbar{display:flex;justify-content:space-between;height:60px}.links a{margin-right:12px}
.trigger{display:none;cursor:pointer;height:40px;padding:0 12px;background:#b7283d;color:#fff}
.drawer{position:fixed;inset:0 0 0 auto;width:300px;display:flex;flex-direction:column;background:#222;transform:translate3d(101%,0,0)}
@media (max-width:600px){.links{display:none}.trigger{display:flex;align-items:center}}
</style></head><body>${ path === 'about' ? '' : '<div class="page">' }<div class="navbar"><a href="/builder/">Brand</a>
<div class="links"><a href="/builder/">Home</a><a href="/builder/about">About</a><a href="/builder/fr${ path === 'contact' ? '/contact' : '' }">Français</a></div>
<div class="drawer"><div class="close" style="cursor:pointer">Close</div><a href="/builder/">Home</a><a href="/builder/about">About</a></div>
<div class="trigger"><p>Menu</p></div></div>
<div class="hero"><h1>${ path || 'Welcome' }</h1></div>${ path === 'about' ? '' : '</div>' }
<script>const drawer=document.querySelector('.drawer');
document.querySelector('.trigger').addEventListener('click',()=>{drawer.style.transform='translate3d(0,0,0)'});
document.querySelector('.close').addEventListener('click',()=>{drawer.style.transform='translate3d(101%,0,0)'});</script></body></html>`;
}

/**
 * A navbar whose runtime numbers its rendered controls in render order, as
 * some site builders do, skipping the desktop-only More dropdown at phone
 * width: at desktop width More is `#1` and the phone menu button `#2`; at
 * phone width the menu button is `#1`. The document is otherwise identical.
 */
function counterPage( phoneHtml = '' ): string {
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Counter</title><style>
body{margin:0;font:16px Arial}nav{display:flex;justify-content:space-between;height:60px}.links a{margin-right:12px}
.burger{display:none;width:44px;height:44px}.panel{position:fixed;inset:60px 0 0 0;background:#fff}[hidden]{display:none}
@media (max-width:600px){.links,.more{display:none}.burger{display:block}}
</style></head><body><nav><a href="/counter/">Brand</a><div class="links"><a href="/counter/">Home</a></div>
<button class="more" type="button" aria-haspopup="menu" data-counted>More</button>
<button class="burger" type="button" aria-label="Menu" aria-haspopup="menu" data-counted>=</button></nav>
<div id="more-list" class="panel" role="menu" aria-label="More pages" hidden><a href="/counter/">Extra</a></div>
<div id="drawer" class="panel" role="menu" aria-label="Site menu" hidden><a href="/counter/">Home</a><a href="/counter/">About</a></div>
<main><h1>Welcome</h1>${ phoneHtml }</main>
<script>let next=1;for(const control of document.querySelectorAll('[data-counted]'))if(innerWidth>600||!control.matches('.more'))control.id=String(next++);
const toggle=(button,panel)=>button.addEventListener('click',()=>{const d=document.getElementById(panel);d.hidden=!d.hidden});
toggle(document.querySelector('.more'),'more-list');toggle(document.querySelector('.burger'),'drawer');</script></body></html>`;
}

/**
 * The `reorder` routes. Each script moves a sibling below the nav breakpoint,
 * the way a phone layout regroups its lists: `empty-ul` swaps an empty `<ul>`
 * ahead of a populated one, `move-content` swaps two populated `<ul>`s, and
 * `move-img` moves the photo out of its frame, ahead of it.
 */
function reorderFixture( path: string ): { markup: string; script: string } {
	if ( path === 'empty-ul' ) return {
		markup: '<nav class="lists" aria-label="Sections"><ul class="main-menu"><li><a href="/reorder/">Home</a></li></ul><ul class="ghost-menu"></ul></nav>',
		script: '<script>if(innerWidth<600){const nav=document.querySelector(".lists");nav.insertBefore(nav.querySelector(".ghost-menu"),nav.querySelector(".main-menu"))}</script>',
	};
	if ( path === 'move-content' ) return {
		markup: '<nav class="lists" aria-label="Sections"><ul class="first"><li><a href="/reorder/">Home</a></li><li><a href="/reorder/move-content">About</a></li></ul><ul class="second"><li><a href="/reorder/">Join</a></li></ul></nav>',
		script: '<script>if(innerWidth<600){const nav=document.querySelector(".lists");nav.insertBefore(nav.querySelector(".second"),nav.querySelector(".first"))}</script>',
	};
	if ( path === 'move-img' ) return {
		markup: '<figure class="photo"><img class="pic" src="/reorder/flag.svg" alt="Flag" width="120" height="80"></figure>',
		script: '<script>if(innerWidth<600){const fig=document.querySelector(".photo");fig.parentNode.insertBefore(fig.querySelector(".pic"),fig)}</script>',
	};
	return { markup: '', script: '' };
}

/** Serve the device-mode fixtures to one describe block, and capture them. */
export function serveDeviceModeFixtures() {
	const parent = join( process.cwd(), '.tmp-test' );
	const directories: string[] = [];
	let server: Server;
	let origin = '';
	const documentLoads = new Map< string, number >();
	let transientPhoneServed = false;
	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
			if ( ( request.url ?? '' ).endsWith( '.svg' ) ) {
				response.setHeader( 'content-type', 'image/svg+xml' );
				response.end( '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#36c"/></svg>' );
				return;
			}
			// The slash form permanently redirects to the no-slash document, whose
			// canonical and links still name the slash form.
			if ( request.url === '/moved/' ) { response.writeHead( 308, { location: '/moved' } ); response.end(); return; }
			if ( request.url === '/moved' ) {
				response.setHeader( 'content-type', 'text/html; charset=utf-8' );
				response.end( LAYOUTS_FIXTURE.replace( '</head>', '<link rel="canonical" href="/moved/"></head>' ).replace( '<main', '<nav><a href="/moved/">Home</a></nav><main' ) );
				return;
			}
			documentLoads.set( request.url!, ( documentLoads.get( request.url! ) ?? 0 ) + 1 );
			const [ , fixture = '', path = '' ] = ( request.url ?? '/' ).split( '/' );
			response.setHeader( 'content-type', 'text/html; charset=utf-8' );
			let body = page( fixture, request.headers[ 'user-agent' ] ?? '', path );
			// One cache variant: only the first phone document request differs.
			if ( fixture === 'transient' && path === '' && ( request.headers[ 'user-agent' ] ?? '' ).includes( 'iPhone' ) && ! transientPhoneServed ) {
				transientPhoneServed = true;
				body = body.replace( '</head>', '<link rel="preload" href="/transient/x.css" as="style"></head>' );
			}
			// A route slower than the (shrunk) navigation budget on every request.
			if ( fixture === 'slow' && path === 'late' ) { setTimeout( () => response.end( body ), 4_000 ); return; }
			response.end( body );
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	} );
	afterAll( async () => {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		for ( const directory of directories ) rmSync( directory, { recursive: true, force: true } );
	} );

	const capture = async ( fixture: string, options: { routes?: string[]; deviceDocumentSelection?: boolean } = {} ) => {
		mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, `device-mode-${ fixture }-` ) );
		directories.push( outputDir );
		const urls = [ `${ origin }/${ fixture }/`, ...( options.routes ?? [] ).map( route => `${ origin }/${ fixture }/${ route }` ) ];
		const result = await runWithTrustedOrigins( [ origin ], () => captureScreenshots( { urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto',
			...( options.deviceDocumentSelection ? { deviceDocumentSelection: true } : {} ) } ) );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
		return { outputDir, result, entries: manifest.entries };
	};

	return {
		parent, directories, documentLoads, capture,
		get origin() { return origin; },
		get transientPhoneServed() { return transientPhoneServed; },
	};
}
