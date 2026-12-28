import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';
import { startStaticServer } from './static-server.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'carries fresh tablet root classes once per runtime, not per route', async () => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/load-root-class-' ) );
	const tabletLoads: string[] = [];
	const routes = [ '/', '/second', '/random' ];
	const server = createServer( ( request, response ) => {
		const url = new URL( request.url ?? '/', 'http://fixture.test' );
		if ( url.pathname === '/tablet-load' ) {
			tabletLoads.push( url.searchParams.get( 'route' )! );
			response.writeHead( 204 ).end();
			return;
		}
		if ( ! routes.includes( url.pathname ) ) { response.writeHead( 404 ).end(); return; }
		const script = url.pathname === '/random'
			? `if (innerWidth === 768) document.body.classList.add('random-' + Math.random().toString(36).slice(2))`
			: `if (innerWidth === 768) fetch('/tablet-load?route=' + encodeURIComponent(location.pathname));
			   if (innerWidth >= 641 && innerWidth <= 799) document.body.classList.add('force-mobile-nav');`;
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( `<!doctype html><html><head><title>Menu ${ url.pathname }</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>
			.label{color:rgb(10,20,30)} body.force-mobile-nav .label{color:rgb(40,50,60)}
		</style></head><body><main><h1 class="label">Page ${ url.pathname }</h1><p>Body copy.</p>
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
		// One route loads at tablet width twice to confirm; the other only reuses the result.
		expect( tabletLoads ).toHaveLength( 2 );
		expect( new Set( tabletLoads ).size ).toBe( 1 );
	} finally {
		await browser.close();
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 120_000 );
