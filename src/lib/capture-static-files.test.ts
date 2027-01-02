import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../test/browser.js';
import { captureWebsite } from '../index.js';
import { parseCliOptions } from '../options.js';
import { readDocument } from './parsed-documents.js';
import { includeReferences, readResolvedPage } from './site-includes.js';
import { applySuppliedChrome, suppliedChromeDonor } from './capture/supplied-chrome.js';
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
		writeFileSync( join( root, 'contact.html' ), page( 'Contact', `<form id="form"><label for="room">Room: <span id="selection">Any</span></label>
			<select id="room"><option value="">Any</option><option value="x">East</option><option value="y">West</option></select></form>
			<script>
			const room = document.querySelector('#room');
			room.value = new URLSearchParams(location.search).get('room') || '';
			document.querySelector('#selection').textContent = room.selectedOptions[0].label;
			document.querySelector('main').insertAdjacentHTML('beforeend', '<a id="late-link" href="/about.html?mode=short">About</a>');
			</script>` ) );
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
			expect( receipt.duplicateRoutes ).toContainEqual( { url: source.href, canonicalUrl: `${ origin }${ canonical }`, path, ...( source.search ? { renderedContent: true } : {} ) } );
		}
		const aboutPath = routes.get( `${ origin }/about.html` )!;
		const contact = readDocument( readFileSync( join( outputDir, routes.get( `${ origin }/contact.html` )! ), 'utf8' ) );
		expect( contact( '#late-link' ).attr( 'href' ) ).toBe( `/${ aboutPath.replace( /^website\//, '' ) }?mode=short` );
		expect( receipt.duplicateRoutes ).toContainEqual( { url: `${ origin }/about.html?mode=short`, canonicalUrl: `${ origin }/about.html`, path: aboutPath, renderedContent: true } );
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

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'keeps distinct scripted products and not-found content, and aliases matching products', async ( { serve } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( '.tmp-test/static-products-' );
	const outputDir = join( root, 'output' );
	const variants = [ '/product.html', '/product.html?id=1', '/product.html?id=2', '/product.html?id=999', '/product.html?id=1&view=full' ];
	try {
		writeFileSync( join( root, 'index.html' ), page( 'Home', variants.map( ( url, i ) => `<a id="product-${ i }" href="${ url }#product">Product ${ i }</a>` ).join( ' ' ) ) );
		writeFileSync( join( root, 'product.html' ), page( 'Catalog', `<p id="product"></p><script>
			const id = new URLSearchParams(location.search).get('id');
			const title = id === '1' ? 'Red product' : id === '2' ? 'Blue product' : id ? 'Product not found' : 'Catalog';
			document.title = title;
			document.querySelector('#product').textContent = title;
			</script>` ).replace( '</head>', '<link rel="canonical" href="/product.html"><meta property="og:url" content="/product.html"></head>' ) );
		const { origin } = await serve( ( req, res ) => {
			const { pathname } = new URL( req.url!, 'http://fixture.test' );
			if ( pathname !== '/' && pathname !== '/product.html' ) return void res.writeHead( 404 ).end();
			res.writeHead( 200, { 'Content-Type': 'text/html' } ).end( readFileSync( join( root, pathname === '/' ? 'index.html' : pathname ) ) );
		} );
		const result = await captureWebsite( {
			url: `${ origin }/`, outputDir, trustedOrigins: [ origin ], staticFiles: true, routeLimit: 5,
			deviceMode: 'reflow-only', learnFluid: false,
		} );
		expect( result.complete ).toBe( true );
		expect( result.missingRoutes ).toEqual( [] );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		const routes = new Map< string, string >( receipt.routes.map( ( route: { url: string; path: string } ) => [ route.url, route.path ] ) );
		expect( [ ...routes.keys() ].sort() ).toEqual( [ '/', ...variants.slice( 0, 4 ) ].map( path => `${ origin }${ path }` ).sort() );
		const home = readDocument( readFileSync( join( outputDir, routes.get( `${ origin }/` )! ), 'utf8' ) );
		for ( const [ i, variant ] of variants.entries() ) {
			const target = `${ origin }${ i === 4 ? variants[ 1 ] : variant }`;
			const path = routes.get( target )!;
			const product = readDocument( readFileSync( join( outputDir, path ), 'utf8' ) );
			expect( product( '#product' ).text() ).toBe( [ 'Catalog', 'Red product', 'Blue product', 'Product not found', 'Red product' ][ i ] );
			expect( home( `#product-${ i }` ).attr( 'href' ) ).toBe( `/${ path.replace( /^website\//, '' ) }${ new URL( variant, origin ).search }#product` );
		}
		expect( receipt.duplicateRoutes ).toEqual( [ {
			url: `${ origin }${ variants[ 4 ] }`, canonicalUrl: `${ origin }${ variants[ 1 ] }`, path: routes.get( `${ origin }${ variants[ 1 ] }` ), renderedContent: true,
		} ] );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 90_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports supplied files the browser budget did not reach', async ( { serve } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( '.tmp-test/static-budget-' );
	const paths = [ '/', '/about.html', '/scripted.html' ];
	try {
		for ( const [ i, path ] of paths.entries() ) {
			const html = [ page( 'Home', '<a href="/about.html">About</a><a href="/scripted.html">Scripted</a>' ),
				page( 'About', '<a href="/">Home</a><img src="/mark.svg" alt="Mark">' ), '<!doctype html><main></main><script>document.querySelector("main").textContent = "Scripted"</script>' ][ i ]!;
			writeFileSync( join( root, path === '/' ? 'index.html' : path ), html );
		}
		const { origin } = await serve( ( req, res ) => {
			const path = new URL( req.url!, 'http://fixture.test' ).pathname;
			if ( path === '/mark.svg' ) return void res.writeHead( 200, { 'Content-Type': 'image/svg+xml' } ).end( '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>' );
			if ( ! paths.includes( path ) ) return void res.writeHead( 404 ).end();
			res.writeHead( 200, { 'Content-Type': 'text/html' } ).end( readFileSync( join( root, path === '/' ? 'index.html' : path ) ) );
		} );
		for ( const staticFiles of [ true, false ] ) {
			const outputDir = join( root, String( staticFiles ) );
			const result = await captureWebsite( { url: `${ origin }/`, outputDir, trustedOrigins: [ origin ], staticFiles,
				deviceMode: 'reflow-only', learnFluid: false, templateClusters: false, routeLimit: 3, timeBudgetMs: 20_000, routeReserveMs: 8_000 } );
			const { routes } = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
			expect( routes.map( ( route: { url: string } ) => new URL( route.url ).pathname ).sort() ).toEqual( staticFiles ? paths : [ '/' ] );
			expect( routes.filter( ( route: { source?: string } ) => route.source === 'supplied_file' ) ).toHaveLength( staticFiles ? 2 : 0 );
			expect( result.complete ).toBe( staticFiles );
			expect( result.missingRoutes ).toHaveLength( staticFiles ? 0 : 2 );
			for ( const route of routes ) {
				const $ = readDocument( readFileSync( join( outputDir, route.path ), 'utf8' ) );
				if ( route.url.endsWith( '/scripted.html' ) ) expect( $( 'script' ).text() ).not.toContain( 'document.querySelector' );
				if ( route.url.endsWith( '/about.html' ) ) {
					expect( $( 'a' ).attr( 'href' ) ).toBe( '/index.html' );
					const asset = $( 'img' ).attr( 'src' )!;
					expect( asset ).toMatch( /^\/(?!\/)/ );
					expect( readFileSync( join( outputDir, 'website', asset ), 'utf8' ) ).toContain( '<rect' );
				}
			}
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 60_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'shares captured chrome and its recorded menu with matching supplied files only', async ( { serve } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const root = mkdtempSync( '.tmp-test/static-chrome-' );
	const paths = [ '/', '/about.html', '/work.html', '/different.html' ];
	const header = `<header><a href="/">A studio with a deliberately long name</a><button id="menu" aria-haspopup="menu" aria-controls="phone-panel" aria-expanded="false">Menu</button></header>`;
	const footer = '<footer><p>A small independent studio, making things carefully and sharing them with the neighborhood.</p></footer>';
	const panel = `<div role="menu" id="phone-panel" hidden aria-label="Phone">${ paths.slice( 1 ).map( path => `<a role="menuitem" href="${ path }">${ path.slice( 1, -5 ) }</a>` ).join( '' ) }</div>`;
	const script = `<script>document.querySelector('#elsewhere a').textContent = 'Captured other links';
		document.querySelector('#menu').onclick = () => {
		const menu = document.querySelector('#phone-panel');
		menu.hidden = !menu.hidden;
		document.querySelector('#menu').setAttribute('aria-expanded', String(!menu.hidden));
		if (!menu.hidden) menu.insertAdjacentHTML('beforeend', '<a role="menuitem" id="recorded" href="/">Recorded menu item</a>');
		else menu.querySelector('#recorded')?.remove();
	};</script>`;
	const filename = ( path: string ) => join( root, path === '/' ? 'index.html' : path );
	try {
		for ( const path of paths ) writeFileSync( filename( path ), page( path ).replace( '<main>',
			( path === '/different.html' ? header.replace( 'deliberately long', 'different' ) : header ) + '<main>'
		).replace( '</body>', footer + panel + '<nav id="elsewhere" aria-label="Other links"><a href="/">Other links</a></nav>' + script + '</body>' ) );
		const { origin } = await serve( ( req, res ) => {
			const path = new URL( req.url!, 'http://fixture.test' ).pathname;
			if ( !paths.includes( path ) ) return void res.writeHead( 404 ).end();
			res.writeHead( 200, { 'Content-Type': 'text/html' } ).end( readFileSync( filename( path ) ) );
		} );
		const outputDir = join( root, 'output' );
		const result = await captureWebsite( { url: `${ origin }/`, outputDir, trustedOrigins: [ origin ], staticFiles: true,
			deviceMode: 'reflow-only', learnFluid: false, routeLimit: 4, timeBudgetMs: 20_000, routeReserveMs: 8_000 } );
		const { routes } = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		expect( routes ).toHaveLength( 4 );
		expect( routes.filter( ( route: { source?: string } ) => route.source === 'supplied_file' ) ).toHaveLength( 3 );
		expect( result.summary.routesOmitted ).toBe( 0 );
		const parts = readdirSync( join( outputDir, 'website/parts' ) );
		expect( parts.filter( part => part.startsWith( 'header-' ) ) ).toHaveLength( 1 );
		expect( parts.filter( part => part.startsWith( 'footer-' ) ) ).toHaveLength( 1 );
		for ( const route of routes ) {
			const includes = includeReferences( readFileSync( join( outputDir, route.path ), 'utf8' ) );
			const $ = readDocument( readResolvedPage( join( outputDir, 'website' ), join( outputDir, route.path ) ) );
			const different = route.url.endsWith( '/different.html' );
			expect( includes.some( include => include.path.startsWith( '/parts/header-' ) ) ).toBe( !different );
			expect( $( 'header' ).text() ).toContain( different ? 'different name' : 'deliberately long name' );
			const trigger = $( '#menu' );
			const target = $( '[id]' ).filter( ( _, node ) => node.attribs.id === trigger.attr( 'aria-controls' ) );
			expect( target ).toHaveLength( 1 );
			const ids = $( '[id]' ).toArray().map( node => node.attribs.id );
			expect( new Set( ids ).size ).toBe( ids.length );
			const recorded = target.html() + ( trigger.attr( 'data-blocks-engine-capture-dialog-panel-state' ) ?? '' );
			expect( recorded.includes( 'Recorded menu item' ) ).toBe( !different );
			expect( $( '#elsewhere' ).text() ).toBe( 'Captured other links' );
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 60_000 );

it( 'preserves supplied current-page marks and refuses a colliding donor ID', () => {
	const home = 'https://fixture.test/';
	const header = '<header><a href="/" aria-current="page" class="active">Home</a><a href="/work.html">Work</a></header>';
	const local = '<header><a href="/">Home</a><a href="/work.html" aria-current="page" class="active">Work</a></header>';
	const matching = suppliedChromeDonor( home, header, header.replace( '<header>', '<header data-captured="yes">' ) );
	const $ = readDocument( applySuppliedChrome( local, `${ home }work.html`, [ matching ] ).html );
	expect( $( 'header' ).attr( 'data-captured' ) ).toBe( 'yes' );
	expect( $( 'a[aria-current="page"].active' ).text() ).toBe( 'Work' );
	const plain = '<header>Home</header>';
	const donor = suppliedChromeDonor( home, plain, '<header>Home<span id="extra"></span></header>' );
	const collision = `${ plain }<main id="extra">Local content</main>`;
	expect( applySuppliedChrome( collision, `${ home }work.html`, [ donor ] ).html ).toBe( collision );
} );

it( 'refuses static files unless the caller trusts the exact source origin', async () => {
	const url = 'http://127.0.0.1:8080/';
	const { options } = parseCliOptions( 'liberate', [ url, '--static-files' ] );
	expect( options.staticFiles ).toBe( true );
	for ( const trustedOrigins of [ undefined, [ 'http://127.0.0.1:8081/' ] ] ) {
		await expect( captureWebsite( { url, outputDir: '.tmp-test/refused-static-files', staticFiles: true, trustedOrigins } ) )
			.rejects.toThrow( '--static-files requires --trusted-origin for the source origin' );
	}
} );
