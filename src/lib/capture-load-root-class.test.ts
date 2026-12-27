import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from '../index.js';
import { startStaticServer } from './static-server.js';

const fixture = ( script: string ) => `<!doctype html><html><head><title>Menu fixture</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><style>
#menu-button{display:none}body.narrow-at-load #menu-bar{display:none}body.narrow-at-load #menu-button{display:inline-block}
html.phone-identity #identity-marker{display:block}#identity-marker{display:none}
</style></head><body><header><nav id="menu-bar"><a href="/">Home</a></nav><button id="menu-button">Open menu</button></header>
<main><h1>Menu fixture</h1><p id="identity-marker">Phone identity</p></main>
<script>${ script }</script></body></html>`;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports a load-only root class in the desktop width band without extra loads for a plain route', async () => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( join( process.cwd(), '.tmp-test/load-root-class-' ) );
	const paths = [ '/', '/plain', '/same-runtime' ];
	let plainLoads = 0;
	const script = `addEventListener('load', () => {
		if (innerWidth < 850) document.body.classList.add('narrow-at-load');
		if (/Mobile/.test(navigator.userAgent)) document.documentElement.classList.add('phone-identity');
	});`;
	const server = createServer( ( request, response ) => {
		const path = request.url ?? '';
		if ( ! paths.includes( path ) ) { response.writeHead( 404 ).end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( fixture( path === '/plain' ? '' : script ) );
	} );
	await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
	const browser = await chromium.launch();
	try {
		const result = await captureWebsite( { url: `${ origin }/`, outputDir: root, captureImages: false, learnFluid: false, templateClusters: false, trustedOrigins: [ `${ origin }/` ] }, {
			findAdapter: () => ( {
				id: 'neutral-load-root', detect: () => true,
				discover: async () => ( { urls: paths.map( path => ( { url: `${ origin }${ path }` } ) ) } ),
				liberation: { initScript: async page => {
					page.on( 'load', () => { if ( page.url() === `${ origin }/plain` ) plainLoads++; } );
				} },
			} ),
		} );
		expect( result.summary.routesFailed ).toBe( 0 );
		// Count navigations even when resource replay serves the response.
		expect( plainLoads ).toBe( 3 );
		const site = await startStaticServer( join( root, 'website' ) );
		try {
			const copy = await browser.newPage( { javaScriptEnabled: false } );
			for ( const path of [ '/index.html', '/same-runtime/index.html' ] ) {
				await copy.goto( new URL( path, site.url ).href );
				for ( const width of [ 768, 1024, 1440 ] ) {
					await copy.setViewportSize( { width, height: 900 } );
					expect( await copy.getByRole( 'button', { name: 'Open menu' } ).count(), `${ path } at ${ width }: menu button` ).toBe( width === 768 ? 1 : 0 );
					expect( await copy.getByRole( 'navigation' ).count(), `${ path } at ${ width }: menu bar` ).toBe( width === 768 ? 0 : 1 );
					expect( await copy.getByText( 'Phone identity' ).filter( { visible: true } ).count() ).toBe( 0 );
				}
			}
		} finally {
			await site.close();
		}
		const { entries } = JSON.parse( readFileSync( join( root, 'screenshots/manifest.json' ), 'utf8' ) );
		expect( [ '/', '/same-runtime' ].map( path => entries[ `${ origin }${ path }` ].deviceMode.loadGeometry.status ).sort() ).toEqual( [ 'measured', 'reused' ] );
	} finally {
		await browser.close();
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );
