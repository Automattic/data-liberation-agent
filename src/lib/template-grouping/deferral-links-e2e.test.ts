import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { captureWebsite } from '../capture.js';

/**
 * A deferred cluster member leaves the browser pass, but its links are still
 * the site's links. A neutral site whose article pages share one template;
 * each article links to a note page that no other page links to. Under
 * `routeLimit: 'all'` every note is a discovered route, so it must be
 * captured, not omitted by a browser budget the run does not have.
 */
const articles = [ '/', '/archive/', '/journal/first/', '/journal/second/', '/journal/third/' ];
const notes = [ '/notes/first/', '/notes/second/', '/notes/third/' ];
const singletons = [ '/about/', '/contact/', '/studio/' ];
// Other templates are slow to serve, so the article verification member is
// on disk well before the browser reaches the remaining articles.
const SLOW_MS = 3_000;

const article = ( title: string, link = '' ) => `<!doctype html><html><head><title>${ title }</title><style>body{margin:0;font:14px system-ui}</style></head><body>
<header class="site-header"><nav class="menu"><a href="/">Home</a></nav></header>
<main class="entry"><article class="post"><h1 class="post-title">${ title }</h1><div class="copy"><p>Text of ${ title }.</p><p>More of ${ title }. ${ link }</p></div></article></main>
<footer class="site-footer"><p>(c) Fixture</p></footer></body></html>`;
const other = ( title: string, depth: number ) => `<!doctype html><html><head><title>${ title }</title></head><body><div class="page">${ '<section>'.repeat( depth ) }<h2>${ title }</h2><p>Body of ${ title }.</p>${ '</section>'.repeat( depth ) }</div></body></html>`;

let server: Server;
let origin = '';

beforeAll( async () => {
	server = createServer( ( request, response ) => {
		const path = ( request.url ?? '/' ).split( '?' )[ 0 ]!;
		response.setHeader( 'Content-Type', 'text/html' );
		if ( articles.includes( path ) ) {
			const note = path.startsWith( '/journal/' ) ? `/notes/${ path.split( '/' )[ 2 ] }/` : '';
			response.end( article( path === '/' ? 'Home' : path, note ? `<a href="${ note }">Read the note</a>` : '' ) );
			return;
		}
		if ( notes.includes( path ) ) { response.end( other( path, 3 ) ); return; }
		const singleton = singletons.indexOf( path );
		if ( singleton >= 0 ) { setTimeout( () => response.end( other( path, singleton + 5 ) ), SLOW_MS ); return; }
		response.statusCode = 404;
		response.end( 'not found' );
	} );
	await new Promise< void >( resolve => server.listen( 0, resolve ) );
	origin = `http://localtest.me:${ ( server.address() as { port: number } ).port }`;
} );

afterAll( () => new Promise< void >( resolve => server.close( () => resolve() ) ) );

it( 'captures routes linked only from deferred cluster members under routeLimit all', async () => {
	const parent = join( process.cwd(), '.tmp-test' ); mkdirSync( parent, { recursive: true } );
	const outputDir = mkdtempSync( join( parent, 'template-deferral-links-' ) );
	try {
		const result = await captureWebsite( { url: `${ origin }/`, outputDir, routeLimit: 'all' }, {
			findAdapter: () => ( { id: 'neutral', detect: () => true, discover: async () => ( { urls: [ ...articles.slice( 1 ), ...singletons ].map( path => ( { url: `${ origin }${ path }`, type: 'page' } ) ) } ) } ),
		} );
		const clusters = JSON.parse( readFileSync( join( outputDir, 'template-clusters.json' ), 'utf8' ) ).clusters;
		const cluster = clusters.find( ( cluster: { representative: string } ) => cluster.representative === `${ origin }/` );
		expect( cluster.derived.map( ( member: { url: string } ) => new URL( member.url ).pathname ).sort() ).toEqual( articles.slice( 2 ).sort() );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		expect( receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'route_omitted_by_budget' ) ).toEqual( [] );
		const entries = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ).entries;
		for ( const path of notes ) expect( entries[ `${ origin }${ path }` ]?.html, path ).toBeTruthy();
		expect( result.summary ).toMatchObject( { routesOmitted: 0, routesFailed: 0 } );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 240_000 );
