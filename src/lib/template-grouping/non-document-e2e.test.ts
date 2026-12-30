import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { captureWebsite } from '../capture.js';
import { discoverGeneric } from '../../adapters/discover-generic.js';
import { SOURCE_USER_AGENT } from '../browser-kit/source-identity.js';

/**
 * A hand-made static site whose course page links its files through a
 * download script (`get.php?name=<file>.pdf`). The server does not run the
 * script: every such link answers 200 with the script's own text and no
 * content type. A TeX file is served as `text/x-tex`, one real page is served
 * with no content type, and one link is dead.
 */
const DOWNLOADS = [ 'a.pdf', 'b.pdf', 'c.pdf' ].map( name => `/files/get.php?name=${ name }` );
const page = ( heading: string, links: string[] = [] ): string =>
	`<!doctype html><html><head><title>Fixture</title><style>body{margin:0;font:14px system-ui}</style></head><body><main><h1>${ heading }</h1><ul>${
		links.map( href => `<li><a href="${ href }">${ href }</a></li>` ).join( '' ) }</ul></main></body></html>`;
const SCRIPT_SOURCE = '<?php\n// Sends the named file to the browser.\n$name = basename( $_GET["name"] );\nreadfile( $name );\n';

/** What the site's script loads into the page: linked, answered as HTML, and no page. */
const FRAGMENT = '\n\n<div class="drawer"><h1>Your basket</h1><p>It is empty.</p><a href="/">Go on</a></div>\n';

const requests: Array< { path: string; userAgent: string } > = [];
let server: import('node:http').Server;
let origin = '';

beforeAll( async () => {
	server = createServer( ( request: IncomingMessage, response: ServerResponse ) => {
		const path = request.url ?? '/';
		requests.push( { path, userAgent: request.headers[ 'user-agent' ] ?? '' } );
		if ( path === '/' ) {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( page( 'Course page', [ ...DOWNLOADS, '/notes.tex', '/plain/', '/missing/' ] ) );
		} else if ( path === '/brochure.pdf' ) request.socket.destroy();
		else if ( path.startsWith( '/files/get.php' ) ) response.end( SCRIPT_SOURCE );
		else if ( path === '/notes.tex' ) {
			response.setHeader( 'Content-Type', 'text/x-tex' );
			response.end( '\\documentclass{article}\n\\begin{document}Notes\\end{document}\n' );
		} else if ( path === '/plain/' ) response.end( page( 'Page with no content type' ) );
		else if ( path === '/shop/' ) {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( page( 'Shop', [ '/basket/drawer', '/sparse/', '/deeper/' ] ) );
		} else if ( path === '/deeper/' ) {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( page( 'Deeper', [ '/basket/lines' ] ) );
		} else if ( [ '/bare/', '/basket/drawer', '/basket/lines' ].includes( path ) ) {
			response.setHeader( 'Content-Type', 'text/html; charset=utf-8' );
			response.end( path === '/bare/' ? '<h1>Bare site</h1><a href="/basket/drawer">Basket</a>' : FRAGMENT );
		} else if ( path === '/sparse/' ) {
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( '<title>Sparse</title><p>One line.</p>' );
		} else {
			response.statusCode = 404;
			response.end( 'not found' );
		}
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	origin = `http://localtest.me:${ ( server.address() as { port: number } ).port }`;
} );
afterAll( () => new Promise< void >( resolve => server.close( () => resolve() ) ) );

describe( 'template coverage with links to files (#2598)', () => {
	it( 'captures no page for a route whose response is a file, and keeps pages served with no content type', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'template-coverage-non-document-' ) );
		const url = `${ origin }/`;
		const files = [ ...DOWNLOADS, '/notes.tex' ].map( path => `${ origin }${ path }` );
		requests.length = 0;
		try {
			const captured = await captureWebsite( { url, outputDir, captureImages: false, learnFluid: false, templateClusters: true, routeSelection: 'template-coverage', routeLimit: 'all' }, {
				findAdapter: () => ( { id: 'neutral-links', detect: () => true, discover: ( source: string, opts: Record< string, unknown > ) => discoverGeneric( source, opts ) } ),
			} );
			const groups = JSON.parse( readFileSync( join( outputDir, 'template-groups.json' ), 'utf8' ) );
			expect( groups.unfingerprinted ).toEqual( expect.arrayContaining( [
				...files.map( file => ( { url: file, reason: 'not_document' } ) ),
				{ url: `${ origin }/plain/`, reason: 'not_html' },
				{ url: `${ origin }/missing/`, reason: 'http_status', httpStatus: 404 },
			] ) );
			// Only the server-HTML probes reached the files: no browser route requested them.
			for ( const path of [ ...DOWNLOADS, '/notes.tex' ] ) {
				const fileRequests = requests.filter( row => row.path === path );
				expect( fileRequests.length ).toBeGreaterThan( 0 );
				expect( fileRequests.filter( row => row.userAgent !== SOURCE_USER_AGENT ) ).toEqual( [] );
			}
			const receipt = JSON.parse( readFileSync( captured.captureReceiptPath, 'utf8' ) );
			// The page served with no content type is still a page; the files are not.
			expect( receipt.routes.map( ( route: { url: string } ) => route.url ).sort() ).toEqual( [ url, `${ origin }/plain/` ] );
			for ( const file of files ) expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'non_document_url', url: file } ) );
			// The dead link is still reported absent at the source.
			expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'route_not_found', url: `${ origin }/missing/` } ) );
			const website = readdirSync( join( outputDir, 'website' ), { recursive: true } ).map( String );
			expect( website.filter( file => /get\.php|notes\.tex/.test( file ) ) ).toEqual( [] );
			// Links to the files stay links, and are not missing pages.
			const home = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
			for ( const path of DOWNLOADS ) expect( home ).toContain( path.replace( '?', '' ).split( 'name=' )[ 1 ] );
			const anchors = JSON.stringify( receipt.unresolvedAnchors ?? [] );
			for ( const path of DOWNLOADS ) expect( anchors.includes( `${ path }"` ) && anchors.includes( 'target route was not captured' ) ).toBe( false );
			expect( captured.summary ).toMatchObject( { routesFailed: 0 } );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'requires no page for a file in the inventory whose download fails', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const outputDir = mkdtempSync( join( parent, 'inventory-file-' ) );
		const url = `${ origin }/plain/`;
		const file = `${ origin }/brochure.pdf`;
		try {
			const captured = await captureWebsite( { url, outputDir, captureImages: false, learnFluid: false, templateClusters: true, routeSelection: 'template-coverage', routeLimit: 'all' }, {
				findAdapter: () => ( { id: 'neutral-sitemap', detect: () => true, discover: async () => ( { urls: [ { url }, { url: file } ] } ) } ),
			} );
			const receipt = JSON.parse( readFileSync( captured.captureReceiptPath, 'utf8' ) );
			expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'non_document_url', url: file } ) );
			const reference = JSON.parse( readFileSync( join( outputDir, 'reference-stage.json' ), 'utf8' ) );
			expect( reference.sourceUrls ).toEqual( [ url ] );
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	}, 240_000 );

	it( 'captures no page for a fragment the site loads into its pages, and keeps sparse pages', async () => {
		const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
		const capture = async ( entry: string ) => {
			const outputDir = mkdtempSync( join( parent, 'fragment-' ) );
			try {
				const captured = await captureWebsite( { url: `${ origin }${ entry }`, outputDir, captureImages: false, learnFluid: false, templateClusters: true, routeSelection: 'template-coverage', routeLimit: 'all' }, {
					findAdapter: () => ( { id: 'neutral-links', detect: () => true, discover: ( source: string, opts: Record< string, unknown > ) => discoverGeneric( source, opts ) } ),
				} );
				const receipt = JSON.parse( readFileSync( captured.captureReceiptPath, 'utf8' ) );
				const html = readFileSync( join( outputDir, 'website', receipt.routes.find( ( route: { url: string } ) => route.url === `${ origin }${ entry }` ).path.replace( /^website\//, '' ) ), 'utf8' );
				return { receipt, html, summary: captured.summary, routes: receipt.routes.map( ( route: { url: string } ) => new URL( route.url ).pathname ).sort() };
			} finally {
				rmSync( outputDir, { recursive: true, force: true } );
			}
		};
		const shop = await capture( '/shop/' );
		expect( shop.routes ).toEqual( expect.arrayContaining( [ '/shop/', '/sparse/', '/deeper/' ] ) );
		expect( shop.routes.filter( ( path: string ) => path.startsWith( '/basket/' ) ) ).toEqual( [] );
		for ( const path of [ '/basket/drawer', '/basket/lines' ] ) expect( shop.receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'non_document_url', url: `${ origin }${ path }` } ) );
		// The link stays a link to the source.
		expect( shop.html ).toContain( `href="${ origin }/basket/drawer"` );
		expect( shop.summary ).toMatchObject( { routesFailed: 0 } );
		// A site whose own entry page declares no document proves nothing about the rest.
		expect( ( await capture( '/bare/' ) ).routes ).toContain( '/basket/drawer' );
	}, 480_000 );
} );
