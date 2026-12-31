import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { readResolvedPage } from './site-includes.js';

/**
 * Each row is one page and the ways the source publishes it. The adapter scope
 * reads `+` in a path as a space, but the server answers only `serves`.
 */
const pages: Array< { name: string; discovered?: string; links: string[]; serves: string[]; redirects?: Record< string, string >; requested: string } > = [
	// The reported case: only the `%20` spelling is published, and only it answers.
	{ name: 'a discovered path containing a space', discovered: '/notes/First Entry-a1', links: [ '/notes/First Entry-a1' ], serves: [ '/notes/First%20Entry-a1' ], requested: '/notes/First%20Entry-a1' },
	{ name: 'a linked path containing a space', links: [ '/notes/Second%20Entry-b2' ], serves: [ '/notes/Second%20Entry-b2' ], requested: '/notes/Second%20Entry-b2' },
	{ name: 'a discovered address linked in the other spelling', discovered: '/notes/Third%20Entry-c3', links: [ '/notes/Third+Entry-c3' ], serves: [ '/notes/Third%20Entry-c3' ], requested: '/notes/Third%20Entry-c3' },
	{ name: 'a spelling the source redirects to the other', links: [ '/notes/Moved%20Entry' ], serves: [ '/notes/Moved+Entry' ], redirects: { '/notes/Moved%20Entry': '/notes/Moved+Entry' }, requested: '/notes/Moved+Entry' },
	// Parameter order does not select a document (#1088).
	{ name: 'a query linked in both parameter orders', links: [ '/list?sort=new&page=2', '/list?page=2&sort=new' ], serves: [ '/list?sort=new&page=2', '/list?page=2&sort=new' ], requested: '/list?sort=new&page=2' },
	// Behavior that predates the fix.
	{ name: 'a tag archive linked in both spellings', links: [ '/tag/gift+idea', '/tag/gift%20idea' ], serves: [ '/tag/gift+idea', '/tag/gift%20idea' ], requested: '/tag/gift+idea' },
	{ name: 'a path published with a plus sign', links: [ '/tag/Brand+News' ], serves: [ '/tag/Brand+News' ], requested: '/tag/Brand+News' },
	{ name: 'a path without a space', links: [ '/plain' ], serves: [ '/plain' ], requested: '/plain' },
];

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'requests each route at the spelling the source published and keeps both spellings one route', async ( { serve } ) => {
	const requests: string[] = [];
	const { origin } = await serve( ( request, response ) => {
		const path = request.url!;
		requests.push( path );
		const location = pages.map( page => page.redirects?.[ path ] ).find( Boolean );
		if ( location ) { response.writeHead( 302, { location } ).end(); return; }
		const index = pages.findIndex( page => page.serves.includes( path ) );
		const body = path === '/'
			? `<h1>Home</h1>${ pages.map( ( page, row ) => page.links.map( href => `<p><a data-row="${ row }" href="${ href }">${ page.name }</a></p>` ).join( '' ) ).join( '' ) }`
			: index >= 0 ? `<h1>${ pages[ index ]!.name }</h1><p>Document ${ index }</p>` : undefined;
		response.writeHead( body ? 200 : 404, { 'content-type': 'text/html' } );
		response.end( `<!doctype html><title>Fixture</title><main>${ body ?? 'Absent' }</main>` );
	} );
	const url = `${ origin }/`;
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/published-spelling-' ) );
	try {
		const result = await captureWebsite( { url, outputDir, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( {
				id: 'plus-is-space', detect: () => true,
				routeScope: () => ( { origin, pathPrefixes: [ '/' ], plusIsSpaceInPath: true } ),
				discover: async () => ( { urls: [ { url }, ...pages.flatMap( page => page.discovered ? [ { url: origin + page.discovered } ] : [] ) ] } ),
			} ),
		} );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ) as { routes: Array< { url: string; path: string } > };
		expect( receipt.routes.map( route => route.url ).sort() ).toEqual( [ url, ...pages.map( page => origin + page.requested ) ].sort() );
		const website = join( outputDir, 'website' );
		const home = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		for ( const [ row, page ] of pages.entries() ) {
			const { path } = receipt.routes.find( route => route.url === origin + page.requested )!;
			expect( readFileSync( join( outputDir, path ), 'utf8' ), page.name ).toContain( `Document ${ row }` );
			const hrefs = home( `[data-row="${ row }"]` ).map( ( _, link ) => home( link ).attr( 'href' ) ).get();
			expect( hrefs, page.name ).toEqual( page.links.map( () => `/${ path.slice( 'website/'.length ) }` ) );
			const spellings = new Set( requests.filter( path => page.serves.includes( path ) || path.replaceAll( '%20', '+' ) === page.requested.replaceAll( '%20', '+' ) ) );
			expect( [ ...spellings ].sort(), page.name ).toEqual( [ ...Object.keys( page.redirects ?? {} ), page.requested ].sort() );
		}
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 180_000 );
