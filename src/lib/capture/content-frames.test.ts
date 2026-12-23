import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { PNG } from 'pngjs';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { readResolvedPage } from '../site-includes.js';

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'inlines an adapter-declared content frame and localizes its media', async ( { serve, newPage } ) => {
	const { origin } = await serve( ( request, response ) => {
		const phone = /Mobile/.test( request.headers['user-agent'] ?? '' );
		switch ( request.url ) {
			case '/':
				response.setHeader( 'Content-Type', 'text/html' );
				response.end( `<!doctype html><meta name="viewport" content="width=device-width"><title>Frame fixture</title><style>html { font-size: 10px; color: red }</style>
					<h1>Parent heading</h1><iframe data-owned src="/nested/content" width="320" height="180"></iframe>
					<iframe title="Other embed" src="/other"></iframe>${ phone ? '<p>Phone parent</p>' : '' }` );
				break;
			case '/nested/content':
				response.setHeader( 'Content-Type', 'text/html' );
				response.end( `<!doctype html><link rel="stylesheet" href="theme.css"><style>html > body h1 { color: rgb(20, 40, 60); font-size: clamp(1rem, 90vw, 2.5rem) }
					body { background: rgb(240, 240, 230) } .panel { position: relative; width: 60px; height: 60px } .panel::after { content: ""; position: absolute; z-index: -1; inset: 0; background: rgb(200, 0, 0) }</style>
					<div class="panel"></div>
					<h1>${ phone ? 'Phone' : 'Desktop' } frame heading</h1><p>Authored in the frame.</p><img src="art.svg" alt="Frame art">` );
				break;
			case '/nested/theme.css':
				response.setHeader( 'Content-Type', 'text/css' );
				response.end( '@font-face { font-family: Fixture; src: url(./fixture.woff2) } body { font-family: Fixture, sans-serif }' );
				break;
			case '/nested/fixture.woff2':
				response.setHeader( 'Content-Type', 'font/woff2' );
				response.end( readFileSync( 'test/fixtures/resource-assets/roboto-latin-400-normal.woff2' ) );
				break;
			case '/nested/art.svg':
				response.setHeader( 'Content-Type', 'image/svg+xml' );
				response.end( '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="blue"/></svg>' );
				break;
			case '/other':
				response.setHeader( 'Content-Type', 'text/html' );
				response.end( '<!doctype html><p>Unrelated embed</p>' );
				break;
			default: response.writeHead( 404 ).end();
		}
	} );
	const url = `${ origin }/`;
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/content-frames-' ) );
	try {
		const result = await captureWebsite( { url, outputDir, trustedOrigins: [ origin ], deviceMode: 'dual', learnFluid: false }, {
			findAdapter: () => ( {
				id: 'neutral-frame', detect: () => true, discover: async () => ( { urls: [ { url } ] } ),
				liberation: { contentFrameSelectors: [ 'iframe[data-owned]' ] },
			} ),
		} );
		expect( result.summary.routesFailed ).toBe( 0 );
		const website = join( outputDir, 'website' );
		const html = readResolvedPage( website, join( website, 'index.html' ) );
		const $ = load( html );
		expect( $( 'body' ).text() ).toContain( 'Desktop frame heading' );
		expect( $( 'body' ).text() ).toContain( 'Phone frame heading' );
		expect( $( 'body' ).text() ).toContain( 'Authored in the frame.' );
		// Existing portable iframe policy drops HTTP embeds on export. Check that
		// the raw desktop capture leaves this unrelated local frame intact.
		const desktop = load( readFileSync( join( outputDir, 'html', 'homepage.html' ), 'utf8' ) );
		expect( desktop( 'iframe[title="Other embed"]' ).attr( 'src' ) ).toBe( '/other' );
		expect( desktop( 'iframe[data-owned]' ) ).toHaveLength( 0 );
		expect( $( 'body' ).text() ).not.toContain( 'Unrelated embed' );
		// The style scope is a class on the wrapper, so destinations that keep
		// `class` (block className) but drop data attributes still match it.
		const wrapper = $( '[class*="data-blocks-engine-capture-content-frame-"]' ).filter( ( _, element ) => $( element ).text().includes( 'Desktop frame heading' ) ).first();
		const scopeClass = ( wrapper.attr( 'class' ) ?? '' ).split( /\s+/ ).find( token => token.startsWith( 'data-blocks-engine-capture-content-frame-' ) )!;
		expect( scopeClass ).toBeTruthy();
		expect( wrapper.find( '.data-blocks-engine-capture-frame-html > .data-blocks-engine-capture-frame-body h1' ).first().text() ).toBe( 'Desktop frame heading' );
		const css = $( 'style' ).text();
		expect( css ).toContain( `.${ scopeClass }` );
		expect( css ).not.toMatch( /\[data-blocks-engine-capture-(content-frame|frame-html|frame-body)/ );
		const copy = await newPage( { viewport: { width: 1440, height: 900 } } );
		await copy.setContent( html );
		await expect( copy.getByText( 'Desktop frame heading', { exact: true } ).evaluate( heading => getComputedStyle( heading ).color ) ).resolves.toBe( 'rgb(20, 40, 60)' );
		await expect( copy.getByText( 'Parent heading', { exact: true } ).first().evaluate( heading => getComputedStyle( heading ).color ) ).resolves.not.toBe( 'rgb(20, 40, 60)' );
		// The frame keeps its own root size, initial text styles and paint order.
		await expect( copy.getByText( 'Desktop frame heading', { exact: true } ).evaluate( heading => getComputedStyle( heading ).fontSize ) ).resolves.toBe( '40px' );
		await expect( copy.getByText( 'Authored in the frame.', { exact: true } ).first().evaluate( text => [ getComputedStyle( text ).fontSize, getComputedStyle( text ).color ] ) ).resolves.toEqual( [ '16px', 'rgb(0, 0, 0)' ] );
		const panel = PNG.sync.read( await copy.locator( '.panel' ).first().screenshot() );
		expect( [ ...panel.data.subarray( ( 30 * panel.width + 30 ) * 4 ).subarray( 0, 3 ) ] ).toEqual( [ 200, 0, 0 ] );
		expect( html ).toContain( '/media/fixture.woff2' );
		expect( existsSync( join( website, 'media', 'fixture.woff2' ) ) ).toBe( true );
		const image = $( 'img[alt="Frame art"]' ).attr( 'src' )!;
		expect( image ).toMatch( /^\/media\// );
		expect( existsSync( join( website, image ) ) ).toBe( true );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );
