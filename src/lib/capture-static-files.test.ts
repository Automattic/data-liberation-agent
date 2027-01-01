import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { parseCliOptions } from '../options.js';
import { readDocument } from './parsed-documents.js';
import { checkSelfConsistency } from './fidelity/self-consistency.js';

const page = ( title: string, content = '' ) => `<!doctype html><html><head><title>${ title }</title></head><body><main><h1>${ title }</h1>${ content }</main></body></html>`;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'captures four static files once and preserves query and fragment links', async ( { serve } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( '.tmp-test/static-files-' );
	const outputDir = join( root, 'output' );
	const links = [
		[ '/index.html', '/' ],
		[ '/index.html?view=full', '/' ],
		[ 'contact.html?room=x#form', '/contact.html' ],
		[ '/contact.html?room=y&utm_source=fixture&floor=2', '/contact.html' ],
		[ '/guide/index.htm?lang=en', '/guide/' ],
		[ '/guide/?lang=fr', '/guide/' ],
		[ '/guide/?lang=de', '/guide/' ],
	];
	try {
		mkdirSync( join( root, 'guide' ) );
		writeFileSync( join( root, 'index.html' ), page( 'Home', links.map( ( [ href ], i ) => `<a id="link-${ i }" href="${ href }">Link ${ i }</a>` ).join( ' ' ) ) );
		writeFileSync( join( root, 'contact.html' ), page( 'Contact', '<p id="form">Contact the team</p><script>document.querySelector("main").insertAdjacentHTML("beforeend", \'<a id="late-link" href="/about.html?mode=short">About</a>\');</script>' ) );
		writeFileSync( join( root, 'guide/index.htm' ), page( 'Guide' ) );
		writeFileSync( join( root, 'about.html' ), page( 'About' ) );
		const { origin } = await serve( ( req, res ) => {
			const { pathname } = new URL( req.url!, 'http://fixture.test' );
			const file = pathname === '/' ? '/index.html' : pathname === '/guide/' ? '/guide/index.htm' : pathname;
			if ( ! [ '/index.html', '/guide/index.htm', '/contact.html', '/about.html' ].includes( file ) ) return void res.writeHead( 404 ).end();
			res.writeHead( 200, { 'Content-Type': 'text/html' } ).end( readFileSync( join( root, file ) ) );
		} );
		const result = await captureWebsite( {
			url: `${ origin }/`, outputDir, trustedOrigins: [ origin ], staticFiles: true, routeLimit: 4,
			deviceMode: 'reflow-only', learnFluid: false, templateClusters: false,
		} );
		expect( result.complete ).toBe( true );
		expect( result.missingRoutes ).toEqual( [] );
		expect( result.summary ).toMatchObject( { routesCaptured: 4, routesDiscovered: 4, routesOmitted: 0 } );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		expect( receipt.captureOptions.staticFiles ).toBe( true );
		const routes = new Map< string, string >( receipt.routes.map( ( route: { url: string; path: string } ) => [ route.url, route.path ] ) );
		expect( [ ...routes.keys() ].sort() ).toEqual( [ '/', '/about.html', '/contact.html', '/guide/' ].map( path => `${ origin }${ path }` ) );
		const $ = readDocument( readFileSync( join( outputDir, routes.get( `${ origin }/` )! ), 'utf8' ) );
		expect( receipt.duplicateRoutes ).toHaveLength( links.length + 1 );
		for ( const [ i, [ href, canonical ] ] of links.entries() ) {
			const source = new URL( href, origin );
			const path = routes.get( `${ origin }${ canonical }` )!;
			expect( $( `#link-${ i }` ).attr( 'href' ) ).toBe( `/${ path.replace( /^website\//, '' ) }${ source.search }${ source.hash }` );
			source.hash = '';
			source.searchParams.delete( 'utm_source' );
			expect( receipt.duplicateRoutes ).toContainEqual( { url: source.href, canonicalUrl: `${ origin }${ canonical }`, path } );
		}
		const aboutPath = routes.get( `${ origin }/about.html` )!;
		const contact = readDocument( readFileSync( join( outputDir, routes.get( `${ origin }/contact.html` )! ), 'utf8' ) );
		expect( contact( '#late-link' ).attr( 'href' ) ).toBe( `/${ aboutPath.replace( /^website\//, '' ) }?mode=short` );
		expect( receipt.duplicateRoutes ).toContainEqual( { url: `${ origin }/about.html?mode=short`, canonicalUrl: `${ origin }/about.html`, path: aboutPath } );
		const routeFiles = new Map( [ ...routes ].map( ( [ url, path ] ) => [ url, path.replace( /^website\//, '' ) ] ) );
		expect( checkSelfConsistency( join( outputDir, 'website' ), routeFiles ).pass ).toBe( true );
		for ( const path of routes.values() ) {
			const exported = readDocument( readFileSync( join( outputDir, path ), 'utf8' ) );
			expect( exported( 'a[href]' ).toArray().some( anchor => anchor.attribs.href.includes( origin ) ) ).toBe( false );
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 90_000 );

it( 'refuses static files unless the caller trusts the exact source origin', async () => {
	const url = 'http://127.0.0.1:8080/';
	const { options } = parseCliOptions( 'liberate', [ url, '--static-files' ] );
	expect( options.staticFiles ).toBe( true );
	for ( const trustedOrigins of [ undefined, [ 'http://127.0.0.1:8081/' ] ] ) {
		await expect( captureWebsite( { url, outputDir: '.tmp-test/refused-static-files', staticFiles: true, trustedOrigins } ) )
			.rejects.toThrow( '--static-files requires --trusted-origin for the source origin' );
	}
} );
