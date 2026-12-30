import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'cheerio';
import { PNG } from 'pngjs';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { bindBoxTreeEvidence } from '../screenshot/box-tree.js';
import { captureContentFrames, inlineContentFrames } from '../screenshot/content-frames.js';
import { captureWebsite } from '../../index.js';
import { assembleResponsiveCapture } from '../responsive-assembly.js';
import type { CapturedResourceStore } from '../screenshot/resource-capture.js';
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
					<h1>${ phone ? 'Phone' : 'Desktop' } frame heading</h1><p>Authored in the frame.</p><img src="art.svg" alt="Frame art">
					<div role="form"><label for="r1">Email</label><input id="r1" name="email" required><fieldset><legend>Rating</legend>
					<input type="radio" id="r2" name="rating" value="1"><label for="r2">Good</label><input type="radio" id="r3" name="rating" value="2"><label for="r3">Bad</label></fieldset>
					<button>Send</button></div>` );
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
		// The frame is a leaf of the page's box tree, which keeps the evidence of
		// everything around it. An element of the page itself still needs an id.
		for ( const [ document, tree ] of [ [ 'html/homepage.html', 'box-tree/homepage.json' ], [ 'html-mobile/homepage.html', 'box-tree/homepage.mobile.json' ] ] ) {
			const saved = readFileSync( join( outputDir, document ), 'utf8' );
			const evidence = JSON.parse( readFileSync( join( outputDir, tree ), 'utf8' ) );
			const frame = load( saved )( '[class*="data-blocks-engine-capture-content-frame-"]' );
			expect( frame ).toHaveLength( 1 );
			expect( evidence.nodes[ frame.attr( 'data-blocks-engine-node-id' )! ].children ).toEqual( [] );
			expect( bindBoxTreeEvidence( saved, evidence ) ).toHaveProperty( 'tree' );
			expect( bindBoxTreeEvidence( saved.replace( '</h1>', '<b>new</b></h1>' ), evidence ) ).toMatchObject( { mismatch: { kind: 'unstamped' } } );
		}
		expect( existsSync( join( website, 'box-tree', 'index.json' ) ) ).toBe( true );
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
		// A scripted ARIA form becomes one form that submits nowhere else.
		const form = $( 'form' ).first();
		expect( form.attr( 'method' ) ).toBe( 'post' );
		expect( form.attr( 'action' ) ).toBeUndefined();
		expect( form.find( 'input[name="email"]' ).is( '[required]' ) ).toBe( true );
		expect( form.find( 'input[name="rating"]' ) ).toHaveLength( 2 );
		expect( form.find( 'label' ).toArray().every( label => form.find( `[id="${ $( label ).attr( 'for' ) }"]` ).length === 1 ) ).toBe( true );
		expect( html ).toContain( '/media/fixture.woff2' );
		expect( existsSync( join( website, 'media', 'fixture.woff2' ) ) ).toBe( true );
		const image = $( 'img[alt="Frame art"]' ).attr( 'src' )!;
		expect( image ).toMatch( /^\/media\// );
		expect( existsSync( join( website, image ) ) ).toBe( true );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 90_000 );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'waits for a cross-origin frame that renders after its document parsed', async ( { serve, newPage } ) => {
	const { origin } = await serve( ( request, response ) => {
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( request.url === '/widget'
			? '<!doctype html><div id="root"></div><script>setTimeout( () => { root.innerHTML = "<label>Email <input></label>"; }, 1500 )</script>'
			: `<!doctype html><iframe data-blocks-engine-node-id="n1" src="${ origin.replace( '127.0.0.1', 'localtest.me' ) }/widget"></iframe>` );
	} );
	const page = await newPage();
	await page.goto( origin, { waitUntil: 'domcontentloaded' } );
	const snapshots = await captureContentFrames( page, [ 'iframe' ], {} as CapturedResourceStore );
	expect( load( snapshots.get( 'n1' ) ?? '' )( 'label input' ) ).toHaveLength( 1 );
}, 30_000 );

const inline = ( host: string, ...frames: string[] ) => inlineContentFrames( host, new Map( frames.map( ( frame, index ) => [ `n${ index + 1 }`, frame ] ) ) );
const FRAME = '<iframe data-blocks-engine-node-id="n1"></iframe>';

it( 'keeps ids apart when two frames and their page use the same ones', () => {
	const frame = `<style>.scope #f1{color:red}.scope [id^="t"]{fill:url(#t1)}</style><div id="root"><a href="#root">Top</a><form aria-labelledby="t1"><h2 id="t1">Order</h2>
		<label for="f1">Email</label><input id="f1" name="email" list="l1"><datalist id="l1"></datalist></form></div>`;
	const $ = load( inline( `<a href="#root">Skip</a><div id="root">${ FRAME }${ FRAME.replace( 'n1', 'n2' ) }</div>`, frame, frame ) );
	const ids = $( '[id]' ).toArray().map( node => $( node ).attr( 'id' )! );
	expect( new Set( ids ).size ).toBe( 9 );
	expect( $( 'a' ).first().attr( 'href' ) ).toBe( '#root' );
	expect( $( 'body > #root' ) ).toHaveLength( 1 );
	for ( const form of $( 'form' ).toArray() ) {
		const input = $( form ).find( 'input' );
		expect( $( form ).find( 'label' ).attr( 'for' ) ).toBe( input.attr( 'id' ) );
		expect( $( form ).find( 'datalist' ).attr( 'id' ) ).toBe( input.attr( 'list' ) );
		expect( $( form ).attr( 'aria-labelledby' ) ).toBe( $( form ).find( 'h2' ).attr( 'id' ) );
		expect( $( form ).prev( 'a' ).attr( 'href' ) ).toBe( `#${ $( form ).parent().attr( 'id' ) }` );
		expect( input.attr( 'name' ) ).toBe( 'email' );
		const [ email, title ] = [ input.attr( 'id' ), $( form ).attr( 'aria-labelledby' ) ];
		expect( $( form ).parent().prev( 'style' ).text() ).toBe( `.scope #${ email }{color:red}.scope [id="${ title }"]{fill:url(#${ title })}` );
	}
} );

it( 'ships one document when a frame mints new field ids and names on every load', () => {
	const capture = ( first: number ) => {
		const id = ( offset: number ) => `_r_${ ( first + offset ).toString( 32 ) }_`;
		const radio = ( offset: number, caption: string ) => `<div><span><input type="radio" id="${ id( offset ) }" name="select-${ id( 4 ) }" value="${ caption }"></span><label for="${ id( offset ) }">${ caption }</label></div>`;
		return `<html><head></head><body><div id="root"><header id="top"><a href="/">Home</a></header><main id="page">${ inline( FRAME, `<div id="root"><form aria-labelledby="${ id( 0 ) }">
			<div><div><label for="${ id( 1 ) }">Email</label></div><div><input id="${ id( 1 ) }" name="email"></div></div>
			<fieldset>${ radio( 5, 'Red' ) }${ radio( 7, 'Blue' ) }</fieldset>
			<div><div><label for="${ id( 9 ) }">Note</label></div><div><textarea id="${ id( 9 ) }" name="note"></textarea></div></div><button>Send</button></form></div>` ).replace( /^[\s\S]*<body>|<\/body>[\s\S]*$/g, '' ) }</main></div></body></html>`;
	};
	// The phone's ids overlap the desktop's, but on other fields.
	const [ desktop, phone ] = [ capture( 42 ), capture( 37 ) ];
	const $ = load( assembleResponsiveCapture( { rawDesktopHtml: desktop, portableDesktopHtml: desktop, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767 } ).html );
	expect( [ $( 'header' ).length, $( 'form' ).length, $( 'input,textarea' ).length ] ).toEqual( [ 1, 1, 4 ] );
	expect( new Set( $( 'input[type="radio"]' ).toArray().map( node => $( node ).attr( 'name' ) ) ).size ).toBe( 1 );
	expect( $( 'label' ).toArray().every( label => $( `[id="${ $( label ).attr( 'for' ) }"]` ).length === 1 ) ).toBe( true );
	// The form names a heading the frame does not render, and that id changes too.
	for ( const [ selector, name ] of [ [ 'input[type="radio"]', 'name' ], [ 'form', 'aria-labelledby' ] ] as const ) {
		expect( load( desktop )( selector ).attr( name ) ).toBe( load( phone )( selector ).attr( name ) );
	}
} );
