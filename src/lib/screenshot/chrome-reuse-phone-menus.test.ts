import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { captureScreenshots } from './screenshotter.js';
import type { ManifestEntry } from './manifest-queue.js';

/**
 * The home page has no section header. `/a`, `/b` and `/c` share one whose
 * three menus have a toggle at phone width only. An opening menu also changes
 * its own toggle, as builder dropdowns do. The Topics menu never opens on
 * `/a`, the first route to render it; the Places menu ignores its first click.
 *
 * The site header has plain role="button" toggles that declare no popup. It
 * renders slightly differently on `/a`, `/b` and `/c` than on the home page and
 * `/d`, so those match no home evidence. Account opens everywhere but on `/a`;
 * Search opens everywhere but ignores its first click on `/a`; More opens
 * everywhere but on the home page; Idle does nothing anywhere.
 */
const MENUS = [ 'main', 'topics', 'places' ];
const UNDECLARED = [ 'account', 'search', 'more', 'idle' ];
const PATHS = [ '', 'a', 'b', 'c', 'd' ];
const bar = ( name: string ): string => `<div class="bar"><div role="button" tabindex="0" class="toggle" data-menu="${ name }" aria-label="${ name } menu">☰</div>
<div class="panel" id="${ name }-panel"><a href="/a">${ name } one</a><a href="/b">${ name } two</a></div></div>`;
const hasSection = ( path: string ): boolean => [ 'a', 'b', 'c' ].includes( path );
function page( path: string ): string {
	const menus = MENUS.map( name => `<div class="bar"><button type="button" class="toggle" data-menu="${ name }" aria-label="${ name } menu" aria-haspopup="menu" aria-controls="${ name }-panel" aria-expanded="false">☰</button>
<nav class="panel" id="${ name }-panel" aria-label="${ name }"><a href="/a">${ name } one</a><a href="/b">${ name } two</a></nav></div>` ).join( '' );
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${ path || 'home' }</title><style>
body{margin:0;font:16px Arial}main{min-height:900px}.bar{position:relative;height:48px}.toggle{display:none}.panel a{padding:8px}
@media(max-width:767px){.toggle{display:block;width:48px;height:40px;cursor:pointer}.panel{display:none}.panel.open{display:block;position:absolute;top:44px;left:0;right:0;background:#eee;z-index:5}.panel a{display:block}.toggle.on{background:#ccc}}
${ hasSection( path ) ? '.site{letter-spacing:1px}' : '' }
</style></head><body><header class="site"><a href="/">Brand</a><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a>${ UNDECLARED.map( bar ).join( '' ) }</header>
${ hasSection( path ) ? `<header class="section">${ menus }</header>` : '' }<main><h1>${ path || 'home' }</h1><p>Content of ${ path || 'home' }</p></main><script>
const on = ( path, clicks ) => location.pathname === path ? clicks : 0;
const ignored = { places: 1, topics: on( '/a', Infinity ), account: on( '/a', Infinity ), search: on( '/a', 1 ), more: on( '/', Infinity ), idle: Infinity };
for (const toggle of document.querySelectorAll('.toggle')) toggle.addEventListener('click', () => {
	const name = toggle.dataset.menu;
	fetch('/__click?path=' + encodeURIComponent(location.pathname) + '&control=' + name);
	if (ignored[name]-- > 0) return;
	const open = document.getElementById(name + '-panel').classList.toggle('open');
	toggle.classList.toggle('on', open);
	if (toggle.hasAttribute('aria-expanded')) toggle.setAttribute('aria-expanded', String(open));
});
</script></body></html>`;
}

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'phone menus of chrome the entrypoint does not render', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	const clicks: string[] = [];
	let server: Server;
	let origin: string;
	let outputDir: string;
	let entries: Record< string, ManifestEntry >;
	const url = ( path: string ) => `${ origin }/${ path }`;
	const clicksOn = ( path: string, name: string ) => clicks.filter( click => click === `/${ path } ${ name }` ).length;
	const menu = ( path: string, name: string ) => entries[ url( path ) ]!.interactions!.states.find( state => state.trigger.label === `${ name } menu` );

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const requested = new URL( request.url ?? '/', 'http://fixture' );
			if ( requested.pathname === '/__click' ) {
				clicks.push( `${ requested.searchParams.get( 'path' ) } ${ requested.searchParams.get( 'control' ) }` );
				response.end();
				return;
			}
			const path = requested.pathname.slice( 1 );
			if ( ! PATHS.includes( path ) ) {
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
		outputDir = mkdtempSync( join( parent, 'phone-menus-' ) );
		const urls = PATHS.map( url );
		// One route at a time: `/a` finishes before `/b` starts.
		await captureScreenshots( {
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 50, learnFluid: false, force: true, deviceMode: 'auto', sharedChrome: true,
		} );
		entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > } ).entries;
	}, 240_000 );

	afterAll( async () => {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	} );

	it( 'learns a menu that changes its own toggle, and later routes reuse it without a click', () => {
		expect( menu( 'a', 'main' ) ).toMatchObject( { status: 'captured' } );
		expect( menu( 'a', 'main' )!.dialog!.ancestorState?.trigger?.length ).toBeGreaterThan( 0 );
		for ( const path of [ 'b', 'c' ] ) {
			expect( menu( path, 'main' ), path ).toMatchObject( { status: 'captured', reusedFrom: url( 'a' ) } );
			expect( clicks ).not.toContain( `/${ path } main` );
		}
	} );

	it( 'opens a menu on later routes though it did not open on the route that taught them', () => {
		expect( menu( 'a', 'topics' ) ).toMatchObject( { status: 'no-dialog' } );
		for ( const path of [ 'b', 'c' ] ) expect( menu( path, 'topics' ), path ).toMatchObject( { status: 'captured' } );
	} );

	it( 'activates an unopened menu once more', () => {
		expect( menu( 'a', 'places' ) ).toMatchObject( { status: 'captured' } );
	} );

	it( 'does not hand on the failure of an undeclared toggle that opened on the entrypoint', () => {
		expect( menu( '', 'account' ) ).toMatchObject( { status: 'captured', trigger: { ariaHaspopup: '' } } );
		expect( entries[ url( 'a' ) ]!.sharedChrome ).toMatchObject( { chromeReused: false } );
		expect( menu( 'a', 'account' ) ).toMatchObject( { status: 'no-dialog' } );
		expect( clicksOn( 'a', 'account' ) ).toBe( 2 );
		for ( const path of [ 'b', 'c' ] ) expect( menu( path, 'account' ), path ).toMatchObject( { status: 'captured' } );
	} );

	it( 'activates that toggle once more on the page that saw it fail, and shares the result', () => {
		for ( const path of [ 'a', 'b', 'c' ] ) expect( menu( path, 'search' ), path ).toMatchObject( { status: 'captured' } );
		expect( clicksOn( 'b', 'search' ) + clicksOn( 'c', 'search' ) ).toBe( 0 );
	} );

	it( 'stops reusing the entrypoint failure once a later page opened the toggle', () => {
		expect( menu( '', 'more' ) ).toMatchObject( { status: 'no-dialog' } );
		expect( menu( 'a', 'more' ) ).toMatchObject( { status: 'captured' } );
		expect( menu( 'd', 'more' ) ).toMatchObject( { status: 'captured' } );
	} );

	it( 'clicks a toggle that never opened once per header variant and no more', () => {
		expect( PATHS.map( path => clicksOn( path, 'idle' ) ) ).toEqual( [ 1, 1, 0, 0, 0 ] );
	} );

	it( 'reports the menu that did not open as partial, with the reason', () => {
		const component = entries[ url( 'a' ) ]!.interactions!.components!.find( item => item.selector.includes( 'header:nth-of-type(2) > div:nth-of-type(2)' ) );
		expect( component ).toMatchObject( { status: 'partial', reason: 'the trigger was activated but opened no panel' } );
	} );
} );
