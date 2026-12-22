import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureScreenshots } from './screenshotter.js';
import type { ManifestEntry } from './manifest-queue.js';

// One desktop pipeline pass, three local pages; approximately 30 seconds.
// Before #1610: two nav clicks and one content click per interior route.
// After: zero nav clicks and one content click, with negative outcomes reused.
it.skipIf( ! existsSync( chromium.executablePath() ) )( 'reuses nested nav negative outcomes without skipping page content', async () => {
	const clicks: Array<{ path: string; control: string }> = [];
	const server = createServer( ( request, response ) => {
		if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
		const url = new URL( request.url!, 'http://fixture' );
		if ( url.pathname === '/click' ) {
			clicks.push( { path: url.searchParams.get( 'path' )!, control: url.searchParams.get( 'control' )! } );
			response.end();
			return;
		}
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><style>body{font:16px Arial}nav ul{display:flex;gap:20px}button{cursor:pointer}</style>
<header><img width="100" height="20" alt="Banner ${ url.pathname }" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E"><h1>Page ${ url.pathname }</h1>
<nav><ul><li><button data-control="nav-a" aria-haspopup="menu">Courses</button><ul><li>Submenu A</li></ul></li><li><button data-control="nav-b" aria-haspopup="menu">Services</button><ul><li>Submenu B</li></ul></li></ul></nav></header>
<main><button data-control="content" aria-haspopup="dialog">Content</button></main>
<script>document.addEventListener('click', e => { const b=e.target.closest('button'); if(b) fetch('/click?path='+encodeURIComponent(location.pathname)+'&control='+b.dataset.control); });</script>` );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'nested-chrome-' ) );
	try {
		const urls = [ '/', '/two', '/three' ].map( path => origin + path );
		await captureScreenshots( {
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 50,
			learnFluid: false, force: true, sharedChrome: true,
			viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
		} );
		const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ) as { entries: Record<string, ManifestEntry> };
		const counts = urls.slice( 1 ).map( url => {
			const path = new URL( url ).pathname;
			return { path, nav: clicks.filter( click => click.path === path && click.control.startsWith( 'nav-' ) ).length, content: clicks.filter( click => click.path === path && click.control === 'content' ).length };
		} );
		console.log( 'nested chrome route probe clicks:', JSON.stringify( counts ) );
		for ( const [ index, url ] of urls.slice( 1 ).entries() ) {
			expect( counts[ index ]!.nav ).toBe( 0 );
			expect( counts[ index ]!.content ).toBeGreaterThan( 0 );
			expect( entries[ url ]!.sharedChrome ).toMatchObject( { chromeReused: true, nestedMatches: 1, reusedOutcomes: expect.any( Number ) } );
			expect( entries[ url ]!.sharedChrome!.reusedOutcomes ).toBeGreaterThanOrEqual( 2 );
			expect( entries[ url ]!.interactions!.components?.filter( component => component.selector.includes( 'nav' ) ).flatMap( component => component.transitions ) ?? [] ).toEqual( [] );
			expect( entries[ url ]!.interactions!.states.filter( state => state.trigger.selector.includes( 'nav' ) ) ).toEqual( [] );
			expect( entries[ url ]!.sharedChrome!.reason ).toContain( '1 nested landmarks matched' );
			expect( entries[ url ]!.interactions!.states.some( state => state.trigger.selector.includes( 'main' ) && ! state.reusedFrom ) ).toBe( true );
		}
	} finally {
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 180_000 );

// One desktop pipeline pass, two local pages; approximately 20 seconds.
// The header differs per route but its drawer's nav matches the entrypoint's,
// so each route probes the drawer in place while that nested nav is marked.
it.skipIf( ! existsSync( chromium.executablePath() ) )( 'records a drawer around a matched nested nav without chrome-probe marks', async () => {
	const server = createServer( ( request, response ) => {
		if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
		const url = new URL( request.url!, 'http://fixture' );
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><style>body{font:16px Arial}#drawer{position:fixed;inset:0;background:#fff}[hidden]{display:none!important}</style>
<header><h1>Page ${ url.pathname }</h1><button aria-haspopup="dialog" aria-controls="drawer" aria-expanded="false">Open navigation menu</button>
<div id="drawer" role="dialog" aria-modal="true" hidden><nav aria-label="Site"><ul><li><a href="/">Home</a></li><li><a href="/two">Two</a></li></ul></nav><button class="close" aria-label="Close">×</button></div></header>
<main><p>Content of ${ url.pathname }</p></main>
<script>const drawer = document.getElementById('drawer'), toggle = document.querySelector('header > button');
toggle.addEventListener('click', () => { drawer.hidden = false; toggle.setAttribute('aria-expanded', 'true'); });
drawer.querySelector('.close').addEventListener('click', () => { drawer.hidden = true; toggle.setAttribute('aria-expanded', 'false'); });</script>` );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'nested-chrome-marks-' ) );
	try {
		const urls = [ '/', '/two' ].map( path => origin + path );
		await captureScreenshots( {
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 50,
			learnFluid: false, force: true, sharedChrome: true,
			viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
		} );
		const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ) as { entries: Record<string, ManifestEntry> };
		expect( entries[ urls[ 1 ]! ]!.sharedChrome ).toMatchObject( { nestedMatches: 1 } );
		for ( const url of urls ) {
			const drawer = entries[ url ]!.interactions!.states.find( state => state.dialog?.selector.includes( 'drawer' ) );
			expect( drawer?.status ).toBe( 'captured' );
			expect( drawer!.dialog!.html ).toContain( 'aria-label="Site"' );
			expect( drawer!.dialog!.html ).not.toContain( 'data-lib-chrome-' );
		}
	} finally {
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 180_000 );

// One phone pipeline pass, two local pages; approximately 20 seconds.
// The menu script parks its panel with inline styles and tears itself down,
// once, at desktop width. Capture's width probes cross that width, so by the
// time a route's controls are probed its menu is dead: only the untouched
// entrypoint page can record it, and the route must still recognize its header.
it.skipIf( ! existsSync( chromium.executablePath() ) )( 'reuses a phone menu whose script capture widths tore down on the route', async () => {
	const server = createServer( ( request, response ) => {
		if ( request.url?.includes( 'liberation-absent-' ) ) { response.writeHead( 404 ); response.end(); return; }
		const url = new URL( request.url!, 'http://fixture' );
		response.setHeader( 'content-type', 'text/html' );
		response.end( `<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0;font:16px Arial}.panel{position:fixed;top:0;left:100%;width:300px;height:100vh;display:flex;background:#eee;z-index:10;transition:transform 100ms}@media(min-width:768px){.panel,.opener{display:none!important}}</style>
<header><button class="opener"><span data-target="menu"><svg width="24" height="24"><title>Open menu</title></svg></span></button><nav id="menu" class="panel"><ul><li><a href="/">Home</a></li><li><a href="/two">Two</a></li></ul></nav></header>
<main><h1>Page ${ url.pathname }</h1><p>Content of ${ url.pathname }</p></main>
<script>const panel = document.getElementById('menu'), control = document.querySelector('[data-target]');
const park = () => { panel.style.transform = 'translateX(-100%)'; };
const toggle = () => { panel.style.transform = panel.style.transform === 'translateX(0px)' ? 'translateX(-100%)' : 'translateX(0px)'; };
if (innerWidth < 768) { panel.style.left = '0px'; park(); control.addEventListener('click', toggle); document.addEventListener('keydown', e => { if (e.key === 'Escape' && panel.style.left) park(); });
addEventListener('resize', () => { if (innerWidth >= 768) { control.removeEventListener('click', toggle); panel.removeAttribute('style'); } }); }</script>` );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'torn-down-menu-' ) );
	try {
		const urls = [ '/', '/two' ].map( path => origin + path );
		await captureScreenshots( {
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 50,
			learnFluid: false, force: true, sharedChrome: true,
			viewports: [ { id: 'mobile', width: 390, height: 844 } ],
		} );
		const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) ) as { entries: Record<string, ManifestEntry> };
		for ( const url of urls ) {
			const menu = entries[ url ]!.interactions?.states.find( state => state.dialog?.id === 'menu' );
			expect( menu, url ).toMatchObject( { status: 'captured', trigger: { tag: 'button' } } );
			expect( entries[ url ]!.profiles?.mobile?.sharedChrome ).toMatchObject( { chromeReused: true, reusedStates: 1 } );
		}
	} finally {
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 180_000 );
