import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import { startStaticServer } from './static-server.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'carries fresh tablet root classes and searches their widths once per site', async () => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/load-root-class-' ) );
	const tabletLoads: string[] = [];
	const routes = [ '/', '/second', '/other-scripts', '/random' ];
	const server = createServer( ( request, response ) => {
		const url = new URL( request.url ?? '/', 'http://fixture.test' );
		if ( url.pathname === '/tablet-load' ) {
			tabletLoads.push( url.searchParams.get( 'route' )! );
			response.writeHead( 204 ).end();
			return;
		}
		if ( url.pathname === '/other.js' ) { response.setHeader( 'Content-Type', 'text/javascript' ); response.end( 'window.other = 1;' ); return; }
		if ( ! routes.includes( url.pathname ) ) { response.writeHead( 404 ).end(); return; }
		const script = url.pathname === '/random'
			? `if (innerWidth === 768) document.body.classList.add('random-' + Math.random().toString(36).slice(2))`
			: `if (innerWidth === 768) fetch('/tablet-load?route=' + encodeURIComponent(location.pathname));
			   document.body.classList.remove('no-script');
			   if (innerWidth >= 641 && innerWidth <= 799) document.body.classList.add('force-mobile-nav');`;
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><html><head><title>Menu ${ url.pathname }</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>
			.label{color:rgb(10,20,30)} body.force-mobile-nav .label{color:rgb(40,50,60)}
		</style>${ url.pathname === '/other-scripts' ? '<script src="/other.js"></script>' : '' }</head><body class="no-script"><main><h1 class="label">Page ${ url.pathname }</h1><p>Body copy.</p>
		${ url.pathname === '/random' ? '<aside><blockquote>Separate template</blockquote></aside>' : '' }
		</main><script>${ script }</script></body></html>` );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const browser = await chromium.launch();
	try {
		const result = await captureWebsite( { url: `${ origin }/`, outputDir: root, captureImages: false, templateClusters: false, trustedOrigins: [ `${ origin }/` ] }, {
			findAdapter: () => ( { id: 'neutral-load-root-class', detect: () => true, discover: async () => ( { urls: routes.map( path => ( { url: `${ origin }${ path }` } ) ) } ) } ),
		} );
		expect( result.summary.routesFailed ).toBe( 0 );
		const website = join( root, 'website' );
		const saved = await startStaticServer( website );
		try {
			const copy = await browser.newPage( { javaScriptEnabled: false } );
			for ( const path of routes ) {
				await copy.goto( saved.url + path );
				for ( const width of [ 390, 640, 641, 768, 799, 800, 1440 ] ) {
					await copy.setViewportSize( { width, height: 900 } );
					const styled = path !== '/random' && width >= 641 && width <= 799;
					expect( await copy.locator( '.label' ).evaluate( node => getComputedStyle( node ).color ), `${ path } at ${ width }px` )
						.toBe( styled ? 'rgb(40, 50, 60)' : 'rgb(10, 20, 30)' );
				}
			}
		} finally {
			await saved.close();
		}
		expect( readResolvedPage( website, join( website, 'random/index.html' ) ) ).not.toContain( 'capture-root-class-contracts' );
		// Two loads confirm the class; a route with other scripts needs one, a route with the same scripts none.
		expect( tabletLoads ).toHaveLength( 3 );
		expect( new Set( tabletLoads ).size ).toBe( 2 );
	} finally {
		await browser.close();
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 120_000 );
