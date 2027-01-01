import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { captureWebsite } from '../capture.js';
import { NODE_ID_ATTRIBUTE, boxTreePath, captureBoxTree, writeBoxTree, type BoxTree, type BoxTreeObservation } from './box-tree.js';
import { capturePageHtml } from './page-serialization.js';
import { measureRearrangedWidths } from './rearranged-widths.js';

it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'names the extra offline node and keeps the original sidecar', async () => {
	const browser = await chromium.launch();
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( resolve( '.tmp-test/rearranged-width-ids-' ) );
	try {
		const mobile = { width: 390, height: 844 };
		const page = await browser.newPage( { viewport: mobile } );
		await page.setContent( '<!doctype html><title>Choices</title><main><select><option><svg><circle r="5"></circle></svg>Choice</option></select></main>' );
		let observation: BoxTreeObservation | undefined;
		const html = await capturePageHtml( page, [], undefined, result => { observation = result; } );
		expect( observation ).toHaveProperty( 'nodes' );
		const nodes = observation && 'nodes' in observation ? observation.nodes : {};
		const tree = await captureBoxTree( page, html, { mobile }, { name: 'mobile', nodes } );
		expect( tree ).toBeDefined();
		const id = await page.locator( 'select svg' ).getAttribute( NODE_ID_ATTRIBUTE );
		expect( id ).toBeTruthy();
		const path = 'html/index.html';
		for ( const directory of [ 'html', 'screenshots', 'resources' ] ) mkdirSync( join( outputDir, directory ) );
		writeFileSync( join( outputDir, path ), html );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { entries: {
			'http://example.test/': { mobileHtml: path, profiles: { mobile: { browserProfile: { isMobile: false, hasTouch: false }, deviceScaleFactor: 1 } } },
		} } ) );
		writeFileSync( join( outputDir, 'resources/manifest.json' ), JSON.stringify( { resources: {}, failures: [] } ) );
		writeBoxTree( outputDir, join( outputDir, path ), { ...tree!, rearranged_viewports: { desktop: { width: 1440, height: 900 } } } );
		const sidecar = boxTreePath( outputDir, path );
		const before = readFileSync( sidecar, 'utf8' );
		expect( await measureRearrangedWidths( { outputDir, launch: async () => browser } ) ).toEqual( {
			measured: [], unmeasured: [ { path, reason: `mobile: extra node ${ id } at html (observed node absent from the saved tree)` } ],
		} );
		expect( readFileSync( sidecar, 'utf8' ) ).toBe( before );
	} finally {
		await browser.close();
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );

// The script moves the card into the side column below desktop width, so the live page has no
// tablet or phone boxes for the document that was saved; the saved document does.
it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'observes the saved document at widths where the live page rearranges itself', async () => {
	const css = 'body{margin:0;font:16px/20px monospace}.main,.side{padding:10px}.main>.card{width:50%;padding:8px}.side>.card{width:90px}@media(max-width:600px){.main>.card{width:80%;padding:3px}}';
	const page = `<!doctype html><html><head><title>Columns</title><link rel="stylesheet" href="/site.css"></head><body><main><div class="main"><p>Neutral lead text.</p><div class="card"><h1>Card</h1></div></div><div class="side"><p>Side text.</p></div></main><script>
		addEventListener('resize', () => document.querySelector(innerWidth < 1000 ? '.side' : '.main').append(document.querySelector('.card')));
	</script></body></html>`;
	const server = createServer( ( request, response ) => {
		if ( request.url === '/site.css' ) response.setHeader( 'Content-Type', 'text/css' ).end( css );
		else if ( request.url === '/' ) response.setHeader( 'Content-Type', 'text/html' ).end( page );
		else response.writeHead( 404 ).end();
	} );
	await new Promise< void >( done => server.listen( 0, '127.0.0.1', done ) );
	const origin = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }`;
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( resolve( '.tmp-test/rearranged-widths-' ) );
	const browser = await chromium.launch();
	try {
		await captureWebsite( { url: origin, outputDir, trustedOrigins: [ origin ], routeLimit: 1, captureImages: false } );
		const { entries } = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) );
		const entry = Object.values( entries )[ 0 ] as { html: string; profiles: Record< string, { diagnostics?: Array< { code: string } > } > };
		// The premise: the live page really did lose these widths.
		expect( entry.profiles.desktop!.diagnostics?.filter( row => row.code === 'box_tree_viewport_dropped' ) ).toHaveLength( 2 );

		const sidecar = boxTreePath( outputDir, entry.html );
		const tree = JSON.parse( readFileSync( sidecar, 'utf8' ) ) as BoxTree;
		const $ = cheerio.load( readFileSync( join( outputDir, entry.html ), 'utf8' ) );
		const idOf = ( selector: string ) => $( selector ).attr( NODE_ID_ATTRIBUTE )!;
		expect( Object.keys( tree.viewports ).sort() ).toEqual( [ 'desktop', 'mobile', 'tablet' ] );
		expect( tree.rearranged_viewports ).toBeUndefined();
		const context = await browser.newContext( { javaScriptEnabled: false } );
		const source = await context.newPage();
		for ( const [ name, size ] of Object.entries( tree.viewports ) ) {
			await source.setViewportSize( size );
			await source.goto( origin );
			for ( const selector of [ '.main', '.card', '.card h1', '.side' ] )
				expect( tree.nodes[ idOf( selector ) ]!.viewports[ name ]!.border_box, `${ name } ${ selector }` ).toEqual( await source.locator( selector ).boundingBox() );
			const { rules, viewports } = tree.rule_matches!;
			const matches = ( selector: string ) => rules.flatMap( ( rule, index ) => rule.selector === selector ? viewports[ name ]![ index ] : [] );
			expect( matches( '.main > .card' ), name ).toEqual( [ [ idOf( '.card' ) ], [ idOf( '.card' ) ] ] );
			expect( matches( '.side > .card' ), name ).toEqual( [ [] ] );
		}
		const exported = JSON.parse( readFileSync( join( outputDir, 'website/box-tree/index.json' ), 'utf8' ) );
		expect( Object.keys( exported.nodes[ idOf( '.card' ) ].viewports ).sort() ).toEqual( [ 'desktop', 'mobile', 'tablet' ] );

		// Offline boxes count only when they reproduce the live ones, from everything the page loads.
		// Focus leaves an unpainted outline another width; that alone is no difference.
		const { mobile, ...agreed } = tree.viewports;
		const dropped = structuredClone( { ...tree, viewports: agreed, rearranged_viewports: { mobile } } );
		dropped.nodes[ idOf( '.card' ) ]!.viewports.desktop!.used_styles.outline = 'rgb(0, 0, 0) none 7px';
		writeFileSync( sidecar, JSON.stringify( dropped ) );
		expect( await measureRearrangedWidths( { outputDir } ) ).toEqual( { measured: [ entry.html ], unmeasured: [] } );
		expect( JSON.parse( readFileSync( sidecar, 'utf8' ) ).nodes[ idOf( '.card' ) ].viewports.mobile ).toEqual( tree.nodes[ idOf( '.card' ) ]!.viewports.mobile );
		const refuse = async ( reason: string, bytes: string ) => {
			writeFileSync( sidecar, bytes );
			expect( await measureRearrangedWidths( { outputDir } ) ).toEqual( { measured: [], unmeasured: [ { path: entry.html, reason } ] } );
			expect( readFileSync( sidecar, 'utf8' ) ).toBe( bytes );
		};
		const skewed = structuredClone( dropped );
		skewed.nodes[ idOf( '.card' ) ]!.viewports.desktop!.border_box.width += 1;
		await refuse( 'saved document does not reproduce the live page at desktop', JSON.stringify( skewed ) );
		const resourcesPath = join( outputDir, 'resources/manifest.json' );
		const resources = JSON.parse( readFileSync( resourcesPath, 'utf8' ) );
		delete resources.resources[ `${ origin }/site.css` ];
		writeFileSync( resourcesPath, JSON.stringify( resources ) );
		await refuse( `stylesheet not captured: ${ origin }/site.css`, JSON.stringify( dropped ) );
	} finally {
		await browser.close();
		server.closeAllConnections();
		await new Promise( done => server.close( done ) );
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
