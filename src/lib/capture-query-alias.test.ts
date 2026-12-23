import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureWebsite } from './capture.js';
import { readResolvedPage } from './site-includes.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

// Issue #2578: a generated listing links its column headers to sort queries
// that never navigate, and one of those queries serves the listing unchanged.
type Outcome = 'alias' | 'not a route' | 'route';
const cases: Array< { name: string; target: string; links: string[]; outcome: Outcome } > = [
	{ name: 'a query variant serving byte-identical HTML', target: '/?NA', links: [ '' ], outcome: 'alias' },
	{ name: 'a link whose handler only returns false', target: '/?ND', links: [ 'onclick="return false"' ], outcome: 'not a route' },
	{ name: 'a link whose handler only prevents the default', target: '/?SA', links: [ 'onclick="event.preventDefault();"' ], outcome: 'not a route' },
	{ name: 'a query variant serving different HTML', target: '/?view=archive', links: [ '' ], outcome: 'route' },
	{ name: 'a link that runs a script and still navigates', target: '/tracked/', links: [ 'onclick="track(this)"' ], outcome: 'route' },
	{ name: 'a link whose handler cancels only sometimes', target: '/confirmed/', links: [ 'onclick="return track(this)"' ], outcome: 'route' },
	{ name: 'a link whose handler navigates by itself', target: '/scripted/', links: [ 'onclick="location.href=this.href; return false"' ], outcome: 'route' },
	{ name: 'a cancelled link another link also reaches', target: '/shared/', links: [ 'onclick="return false"', '' ], outcome: 'route' },
];

const listing = `<header><nav>${ cases.flatMap( ( { target, links } ) => links.map( attributes => `<a href="${ target }" ${ attributes }>${ target }</a>` ) ).join( ' ' ) }</nav></header>`;
const page = ( title: string ) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ title }</title>
<script>function track(link){window.last=link.href;return true}</script><style>body{margin:0;font:16px sans-serif}main{padding:16px;min-height:400px}</style></head>
<body>${ listing }<main><h1>${ title }</h1><p>${ title } body copy.</p></main></body></html>`;

describe.skipIf( skipBrowser )( 'routes a listing offers', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	let root: string;
	let url: string;
	let outputDir: string;
	let captured: Awaited< ReturnType< typeof captureWebsite > >;
	let receipt: { routes: Array< { url: string } >; duplicateRoutes: Array< { url: string; canonicalUrl: string; path: string } > };
	const server = createServer( ( request, response ) => {
		const target = request.url ?? '/';
		const title = target === '/' || target === '/?NA' ? 'Index' : cases.some( row => row.target === target ) ? `Page ${ target }` : undefined;
		response.writeHead( title ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' } );
		response.end( title ? page( title ) : 'not found' );
	} );

	beforeAll( async () => {
		mkdirSync( parent, { recursive: true } );
		root = mkdtempSync( join( parent, 'issue-2578-' ) );
		await new Promise< void >( resolve => server.listen( 0, resolve ) );
		url = `http://localtest.me:${ ( server.address() as { port: number } ).port }/`;
		outputDir = join( root, 'capture' );
		captured = await captureWebsite( { url, outputDir, learnFluid: false } );
		receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
	}, 240_000 );
	afterAll( async () => {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	} );

	it.each( cases )( '$name: $outcome', ( { target, outcome } ) => {
		const address = new URL( target, url ).href;
		expect( receipt.routes.some( route => route.url === address ) ).toBe( outcome === 'route' );
		expect( receipt.duplicateRoutes.filter( route => route.url === address ) ).toEqual(
			outcome === 'alias' ? [ { url: address, canonicalUrl: url, path: 'website/index.html' } ] : [] );
	} );

	it( 'completes without reporting links that never navigate as missing routes, and links the alias to its route', () => {
		expect( captured.unresolvedAnchors ).toEqual( [] );
		expect( captured.complete ).toBe( true );
		const website = join( outputDir, 'website' );
		const html = readResolvedPage( website, join( website, 'index.html' ) );
		expect( html ).not.toContain( 'cancelled-link' );
		expect( cheerio.load( html )( 'nav a' ).first().attr( 'href' ) ).toMatch( /^\/(?:index\.html)?$/ );
	} );
} );
