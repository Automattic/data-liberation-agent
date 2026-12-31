import { EventEmitter } from 'node:events';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { afterEach, describe, expect, vi } from 'vitest';
import { it, test } from '../../../test/browser.js';
import { BROWSER_IMAGE_ACCEPT, createSourceContext } from '../browser-kit/source-identity.js';
import { exportWebsiteCapture } from '../capture-export.js';
import {
	CAPTURED_RESOURCE_TIMEOUT_CEILING_MS,
	CAPTURED_RESOURCE_TIMEOUT_MS,
	CapturedResourceStore,
	MAX_CAPTURED_MEDIA_TOTAL_BYTES,
	MAX_CAPTURED_RENDER_CRITICAL_RESERVED_BYTES,
	MAX_CAPTURED_RESOURCE_TOTAL_BYTES,
	MAX_CAPTURED_VIDEO_RESOURCE_BYTES,
	resourceTimeoutMs,
	installResourceReplay,
	shareResourceReplay,
} from './resource-capture.js';

const dirs: string[] = [];

afterEach( () => {
	vi.useRealTimers();
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

describe( 'CapturedResourceStore', () => {
	it( 'writes identical manifest bytes for different response completion orders', async () => {
		const origin = 'https://example.com/';
		const capture = async ( completionOrder: number[] ) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-manifest-order-' ) );
			dirs.push( outputDir );
			const store = new CapturedResourceStore( outputDir, origin );
			const responses = [
				{ path: 'shared.css', type: 'stylesheet', contentType: 'text/css', text: 'p{}' },
				{ path: 'shared.js', type: 'script', contentType: 'application/javascript', text: 'void 0;' },
			].map( ( { path, type, contentType, text } ) => {
				const page = new EventEmitter();
				let complete!: ( body: Buffer ) => void;
				const body = new Promise< Buffer >( resolve => { complete = resolve; } );
				store.observe( page as never );
				page.emit( 'response', {
					url: () => origin + path, status: () => 200,
					headers: () => ( { 'content-type': contentType } ), body: () => body,
					request: () => ( { resourceType: () => type, method: () => 'GET', redirectedFrom: () => null } ),
				} );
				return async () => {
					complete( Buffer.from( text ) );
					await store.settle( page as never );
				};
			} );
			for ( const index of completionOrder ) await responses[ index ]!();
			await store.flush();
			return readFileSync( join( outputDir, 'resources', 'manifest.json' ) );
		};

		const cssFirst = await capture( [ 0, 1 ] );
		const jsFirst = await capture( [ 1, 0 ] );
		expect( jsFirst ).toEqual( cssFirst );
		expect( Object.keys( JSON.parse( cssFirst.toString( 'utf8' ) ).resources ) ).toEqual( [ `${ origin }shared.css`, `${ origin }shared.js` ] );
	} );
	it( 'keeps independently referenced srcset candidates, including references on later routes', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-srcset-explicit-' ) );
		dirs.push( outputDir );
		const origin = 'https://example.com/';
		const store = new CapturedResourceStore( outputDir, origin, async url => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/svg+xml' } ),
			body: Buffer.from( url ),
		} ) );
		const images = [ 'meta', 'css', 'plain', 'link', 'later' ];
		const html = images.map( name => `<img src="/${ name }.svg" srcset="/${ name }.svg 400w, /${ name }-large.svg 1600w">` ).join( '' );
		await store.captureDomDependencies( `${ html }
			<meta property="og:image" content="/meta.svg">
			<style>body{background:url(/css.svg)}</style>
			<img src="/plain.svg"><a href="/link.svg">Download</a>`, origin );
		await store.captureDomDependencies( '<img src="/later.svg">', `${ origin }next/` );
		await store.flush();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( manifest.failures ).toEqual( [] );
		expect( manifest.omissions ?? [] ).toEqual( [] );
		for ( const name of images ) {
			const resource = manifest.resources[ `${ origin }${ name }.svg` ];
			expect( resource.path ).not.toBe( manifest.resources[ `${ origin }${ name }-large.svg` ].path );
			expect( readFileSync( join( outputDir, resource.path ), 'utf8' ) ).toBe( `${ origin }${ name }.svg` );
		}
	});
	it( 'captures shared img fallbacks independently while retaining single-image rendition aliases', async () => {
		for ( const acrossDocuments of [ false, true ] ) {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-srcset-fallback-' ) );
			dirs.push( outputDir );
			const origin = 'https://example.com/';
			const store = new CapturedResourceStore( outputDir, origin, async url => ( {
				finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/svg+xml' } ),
				body: Buffer.from( url ),
			} ) );
			const first = '<img src="/placeholder.svg" srcset="/first.svg 1600w">';
			const second = '<img src="/placeholder.svg" srcset="/second.svg 1600w">';
			const single = '<img src="/small.svg" srcset="/large.svg 1600w">';
			const candidate = '<img src="/candidate.svg" srcset="/candidate.svg 400w, /candidate-large.svg 1600w">';
			await store.captureDomDependencies( first + single + candidate + ( acrossDocuments ? '' : second ), origin );
			if ( acrossDocuments ) {
				await store.flush();
				const initial = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
				expect( initial.resources[ `${ origin }placeholder.svg` ].path ).toBe( initial.resources[ `${ origin }first.svg` ].path );
				await store.captureDomDependencies( second, `${ origin }next/` );
			}
			await store.flush();
			const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
			expect( manifest.failures ).toEqual( [] );
			const placeholder = manifest.resources[ `${ origin }placeholder.svg` ];
			expect( readFileSync( join( outputDir, placeholder.path ), 'utf8' ) ).toBe( `${ origin }placeholder.svg` );
			for ( const name of [ 'first', 'second' ] )
				expect( placeholder.path ).not.toBe( manifest.resources[ `${ origin }${ name }.svg` ].path );
			expect( manifest.omissions ).not.toContainEqual( expect.objectContaining( { url: `${ origin }placeholder.svg` } ) );
			for ( const [ fallback, representative ] of [ [ 'small', 'large' ], [ 'candidate', 'candidate-large' ] ] ) {
				const resource = manifest.resources[ `${ origin }${ fallback }.svg` ];
				expect( resource.path ).toBe( manifest.resources[ `${ origin }${ representative }.svg` ].path );
				expect( readFileSync( join( outputDir, resource.path ), 'utf8' ) ).toBe( `${ origin }${ representative }.svg` );
				expect( manifest.omissions ).toContainEqual( { url: `${ origin }${ fallback }.svg`, representative: `${ origin }${ representative }.svg`, reason: 'redundant-srcset-rendition' } );
			}
		}
	} );
	it( 'queues inline-style images with other deferred media instead of fetching them (#1814)', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-deferred-style-' ) );
		dirs.push( outputDir );
		const origin = 'https://example.com/';
		const fetched: string[] = [];
		const store = new CapturedResourceStore( outputDir, origin, async url => {
			fetched.push( url );
			return { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/css' } ), body: Buffer.from( 'p{}' ) };
		} );
		const deferred: string[] = [];
		await store.captureDomDependencies( `<link rel="stylesheet" href="/site.css"><img src="/body.jpg">
			<div style="background-image: url(&quot;https://cdn.example/hero.jpg?format=1500w&quot;)"></div><div style="background:url(/thumb.jpg)"></div>`, origin, { deferMedia: url => deferred.push( url ) } );
		await store.flush();
		expect( deferred.sort() ).toEqual( [ 'https://cdn.example/hero.jpg?format=1500w', `${ origin }body.jpg`, `${ origin }thumb.jpg` ] );
		expect( fetched ).toEqual( [ `${ origin }site.css` ] );
	} );
	it( 'keeps a stored stylesheet when a later store on the same capture reaches it again', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-stored-sheet-' ) );
		dirs.push( outputDir );
		const origin = 'https://example.com/';
		const html = '<link rel="stylesheet" href="https://fonts.example/css?family=Probe">';
		const sheet = ( face: string ) => async ( url: string ) => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': url.endsWith( '.woff2' ) ? 'font/woff2' : 'text/css' } ),
			body: Buffer.from( url.endsWith( '.woff2' ) ? 'wOF2' : `@font-face{font-family:Probe;src:url(https://fonts.example/${ face }.woff2)}` ),
		} );
		const browser = new CapturedResourceStore( outputDir, origin, sheet( 'browser' ) );
		await browser.captureDomDependencies( html, origin );
		await browser.flush();
		const fetched: string[] = [];
		const fallback = new CapturedResourceStore( outputDir, origin, async url => { fetched.push( url ); return sheet( 'other-client' )( url ); } );
		await fallback.captureDomDependencies( html, `${ origin }member/` );
		await fallback.flush();
		expect( fallback.storedText( 'https://fonts.example/css?family=Probe' ) ).toContain( '/browser.woff2' );
		expect( fetched ).toEqual( [] );
	} );
	it( 'stores each rendition whose URL segment is longer than a filename may be', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-long-name-' ) );
		dirs.push( outputDir );
		const origin = 'https://example.com/';
		const urls = [ 'w400', 'w385-h184-p' ].map( size => `https://images.example/proxy/${ 'token'.repeat( 60 ) }=${ size }` );
		const store = new CapturedResourceStore( outputDir, origin, async url => (
			{ finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/jpeg' } ), body: Buffer.from( url ) } ) );
		await store.captureDomDependencies( urls.map( url => `<img src="${ url }">` ).join( '' ), origin );
		await store.flush();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( manifest.failures ).toEqual( [] );
		expect( urls.map( url => readFileSync( join( outputDir, manifest.resources[ url ].path ), 'utf8' ) ) ).toEqual( urls );
	} );
	it( 'retries a referenced image once when its first fetch is transiently unavailable', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-transient-' ) );
		dirs.push( outputDir );
		const origin = 'https://example.com/';
		const attempts = new Map< string, number >();
		const store = new CapturedResourceStore( outputDir, origin, async url => {
			const attempt = ( attempts.get( url ) ?? 0 ) + 1;
			attempts.set( url, attempt );
			if ( url.endsWith( 'missing.svg' ) ) return { finalUrl: url, status: 404, headers: new Headers(), body: Buffer.alloc( 0 ) };
			if ( attempt === 1 && url.endsWith( 'slow.svg' ) ) throw new DOMException( 'The operation was aborted due to timeout', 'TimeoutError' );
			if ( attempt === 1 && url.endsWith( 'busy.svg' ) ) return { finalUrl: url, status: 503, headers: new Headers(), body: Buffer.alloc( 0 ) };
			return { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/svg+xml' } ), body: Buffer.from( url ) };
		} );
		await store.captureDomDependencies( '<meta property="og:image" content="/slow.svg"><img src="/busy.svg"><img src="/missing.svg">', origin );
		await store.flush();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( Object.keys( manifest.resources ).sort() ).toEqual( [ `${ origin }busy.svg`, `${ origin }slow.svg` ] );
		// A permanent miss is reported once, without a retry.
		expect( manifest.failures ).toEqual( [ { url: `${ origin }missing.svg`, error: 'HTTP 404' } ] );
		expect( attempts.get( `${ origin }missing.svg` ) ).toBe( 1 );
	} );

	it( 'omits blocked mixed-content imports and their fonts from an HTTPS capture', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-mixed-content-' ) );
		dirs.push( outputDir );
		const sourceUrl = 'https://source.example/';
		const imported = 'http://assets.example/import.css';
		const font = 'http://assets.example/font.woff2';
		const background = 'http://assets.example/background.png';
		const html = '<!doctype html><link rel="stylesheet" href="/style.css"><span> Sculptures </span>';
		const stylesheet = `@import url(${ imported }); span{font:32px Mixed,serif;background:url(${ background })}`;
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url, status: 200,
			headers: new Headers( { 'content-type': url.endsWith( '.woff2' ) ? 'font/woff2' : 'text/css' } ),
			body: Buffer.from( url === imported ? `@font-face{font-family:Mixed;src:url(${ font })}` : url.endsWith( '.woff2' ) ? 'font' : stylesheet ),
		} ) );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		writeFileSync( join( outputDir, 'html/home.html' ), html );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		expect( fetchMedia.mock.calls.map( ( [ url ] ) => url ) ).toEqual( [ `${ sourceUrl }style.css` ] );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( manifest.resources[ imported ] ).toBeUndefined();
		expect( manifest.resources[ font ] ).toBeUndefined();
		for ( const url of [ imported, background ] )
			expect( manifest.failures ).toContainEqual( { url, error: expect.stringContaining( 'mixed-content' ) } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [] } );
		const css = readFileSync( join( outputDir, 'website/style.css' ), 'utf8' );
		expect( css ).not.toContain( imported );
		expect( css ).not.toContain( '@font-face' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.resourceFailures ).toContainEqual( { url: imported, error: expect.stringContaining( 'mixed-content' ) } );
	} );

	it( 'spends the run byte budget it is given instead of the default aggregate', async () => {
		const images = [ 'a', 'b', 'c' ].map( name => `https://source.example/${ name }.png` );
		const html = `<style>${ images.map( ( url, index ) => `.i${ index }{background:url(${ url })}` ).join( '' ) }</style>`;
		// 8000 bytes reserve 1000 for render-critical resources: two 3000-byte
		// images fit the media slice, the third does not. The default keeps all.
		for ( const [ limit, captured ] of [ [ 8000, 2 ], [ undefined, 3 ] ] as const ) {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-run-budget-' ) );
			dirs.push( outputDir );
			const fetchMedia = vi.fn( async ( url: string ) => ( {
				finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/png' } ), body: Buffer.alloc( 3000, url ),
			} ) );
			const store = new CapturedResourceStore( outputDir, 'https://source.example/', fetchMedia, limit );
			await store.captureDomDependencies( html, 'https://source.example/' );
			await store.flush();
			const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
			expect( images.filter( url => manifest.resources[ url ] ) ).toHaveLength( captured );
			expect( manifest.failures.filter( ( failure: { error: string } ) => failure.error.includes( 'exceed' ) ) ).toHaveLength( 3 - captured );
		}
	} );

	it( 'blocks direct HTTP fonts and styles even with an HTTP document base', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-mixed-direct-' ) );
		dirs.push( outputDir );
		const fetchMedia = vi.fn();
		const store = new CapturedResourceStore( outputDir, 'https://source.example/', fetchMedia );
		await store.captureDomDependencies( '<link rel="stylesheet" href="style.css"><style>@font-face{src:url(font.woff2)}</style>', 'http://assets.example/' );
		await store.flush();
		expect( fetchMedia ).not.toHaveBeenCalled();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( manifest.failures.map( ( failure: { url: string } ) => failure.url ).sort() ).toEqual( [ 'http://assets.example/style.css' ] );
	} );

	it( 'does not treat a stale manifest as browser evidence for an insecure stylesheet', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-mixed-stale-' ) );
		dirs.push( outputDir );
		const url = 'http://assets.example/style.css';
		mkdirSync( join( outputDir, 'resources' ) );
		writeFileSync( join( outputDir, 'resources/manifest.json' ), JSON.stringify( { version: 1, resources: { [ url ]: { path: 'resources/style.css', contentType: 'text/css' } }, failures: [] } ) );
		const fetchMedia = vi.fn();
		const store = new CapturedResourceStore( outputDir, 'https://source.example/', fetchMedia );
		await store.captureDomDependencies( `<link rel="stylesheet" href="${ url }">`, 'https://source.example/' );
		await store.flush();
		expect( fetchMedia ).not.toHaveBeenCalled();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( manifest.resources[ url ] ).toBeUndefined();
		expect( manifest.failures ).toContainEqual( { url, error: expect.stringContaining( 'mixed-content' ) } );
	} );

	it( 'keeps each profile document on the stylesheet bytes its own identity loaded', async () => {
		// A font service serves the phone identity other face binaries under the same url.
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-profile-stylesheet-' ) );
		dirs.push( outputDir );
		const sourceUrl = 'https://source.example/';
		const url = 'https://fonts.example/css2?family=Serif&display=swap';
		const bodies = { desktop: 'h1{letter-spacing:1px}', mobile: 'h1{letter-spacing:2px}' };
		const fetchMedia = vi.fn();
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		const html = `<html><head><link rel="stylesheet" href="${ url.replace( /&/g, '&amp;' ) }"></head><body><h1>Home</h1></body></html>`;
		const serialized: Record< string, string > = {};
		// The phone route loads first, so its response is the one stored under the url.
		for ( const profile of [ 'mobile', 'desktop' ] as const ) {
			const page = new EventEmitter();
			store.observe( page as never, { profile } );
			page.emit( 'response', {
				url: () => url, status: () => 200,
				headers: () => ( { 'content-type': 'text/css' } ),
				body: async () => Buffer.from( bodies[ profile ] ),
				request: () => ( { resourceType: () => 'stylesheet', method: () => 'GET', redirectedFrom: () => null } ),
			} );
			serialized[ profile ] = await store.withProfileStylesheets( page as never, html, sourceUrl );
			await store.settle( page as never );
			await store.captureDomDependencies( serialized[ profile ], sourceUrl );
		}
		await store.flush();
		expect( fetchMedia ).not.toHaveBeenCalled();
		for ( const folder of [ 'html', 'html-mobile', 'screenshots' ] ) mkdirSync( join( outputDir, folder ) );
		writeFileSync( join( outputDir, 'html/home.html' ), serialized.desktop );
		writeFileSync( join( outputDir, 'html-mobile/home.html' ), serialized.mobile );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { slug: 'home', html: 'html/home.html' } } } ) );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [] } );
		const website = join( outputDir, 'website' );
		const document = readFileSync( join( website, 'index.html' ), 'utf8' );
		const $ = cheerio.load( document );
		const read = ( path: string ) => readFileSync( join( website, decodeURIComponent( path ) ), 'utf8' );
		const linked = $( 'link[rel="stylesheet"]' ).toArray().map( link => $( link ).attr( 'href' )! );
		expect( linked.map( read ) ).toEqual( [ bodies.desktop ] );
		const imports = [ ...document.matchAll( /@import url\("?([^")]+)"?\) ([^;]+);/g ) ];
		expect( imports.map( ( [ , path, media ] ) => [ read( path ), media ] ) ).toEqual( [ [ bodies.mobile, '(max-width:767px)' ] ] );
		expect( document ).not.toContain( 'fonts.example' );
	} );

	it( 'keeps a phone document face set selected by width once its import gate is dropped', async () => {
		// Same family and descriptors, other binaries: a consumer hoisting every face
		// to one global set (a WordPress theme) must still pick by width, not order.
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-profile-faces-' ) );
		dirs.push( outputDir );
		const sourceUrl = 'https://source.example/';
		const url = 'https://fonts.example/css2?family=Serif&display=swap';
		const face = ( file: string ) => `@font-face {\n  font-family: 'Serif';\n  font-weight: 400;\n  src: url(https://fonts.example/${ file }.woff2) format("woff2");\n}\n`;
		const bodies = { desktop: face( 'desktop' ), mobile: face( 'phone' ) };
		const store = new CapturedResourceStore( outputDir, sourceUrl, vi.fn() );
		const html = `<html><head><link rel="stylesheet" href="${ url.replace( /&/g, '&amp;' ) }"></head><body><h1>Home</h1></body></html>`;
		const respond = ( page: EventEmitter, responseUrl: string, type: string, contentType: string, body: string ) => page.emit( 'response', {
			url: () => responseUrl, status: () => 200,
			headers: () => ( { 'content-type': contentType } ),
			body: async () => Buffer.from( body ),
			request: () => ( { resourceType: () => type, method: () => 'GET', redirectedFrom: () => null } ),
		} );
		const serialized: Record< string, string > = {};
		for ( const profile of [ 'mobile', 'desktop' ] as const ) {
			const page = new EventEmitter();
			store.observe( page as never, { profile } );
			respond( page, url, 'stylesheet', 'text/css', bodies[ profile ] );
			respond( page, `https://fonts.example/${ profile === 'mobile' ? 'phone' : 'desktop' }.woff2`, 'font', 'font/woff2', `wOF2${ profile }` );
			serialized[ profile ] = await store.withProfileStylesheets( page as never, html, sourceUrl );
			await store.settle( page as never );
			await store.captureDomDependencies( serialized[ profile ], sourceUrl );
		}
		await store.flush();
		for ( const folder of [ 'html', 'html-mobile', 'screenshots' ] ) mkdirSync( join( outputDir, folder ) );
		writeFileSync( join( outputDir, 'html/home.html' ), serialized.desktop );
		writeFileSync( join( outputDir, 'html-mobile/home.html' ), serialized.mobile );
		writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { slug: 'home', html: 'html/home.html' } } } ) );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [] } );
		const website = join( outputDir, 'website' );
		const document = readFileSync( join( website, 'index.html' ), 'utf8' );
		const read = ( path: string ) => readFileSync( join( website, decodeURIComponent( path ) ), 'utf8' );
		const fontsOf = ( css: string ) => [ ...css.matchAll( /src: url\(([^)]+)\)/g ) ].map( ( [ , src ] ) => src );
		// The default document's face stays the unconditional, unstretched one.
		const linked = cheerio.load( document )( 'link[rel="stylesheet"]' ).attr( 'href' )!;
		expect( read( linked ) ).not.toContain( 'font-stretch' );
		const [ desktopFont ] = fontsOf( read( linked ) );
		// The phone face is the exact match only for the stretch its own media requests.
		const [ , path, media ] = /@import url\("([^"]+)"\) ([^;]+);/.exec( document )!;
		expect( document ).toContain( `@media ${ media }{:root{font-stretch:101%}:where(button,input,select,textarea){font-stretch:inherit}}` );
		const phone = read( path );
		expect( phone ).toMatch( /font-stretch:\s*101%/ );
		const [ phoneFont ] = fontsOf( phone );
		// Its file is qualified, so a consumer registering faces by file keeps it gated.
		expect( phoneFont ).toMatch( /\?blocks-engine-capture-width-gated$/ );
		const phoneFile = phoneFont.replace( /\?.*$/, '' );
		expect( phoneFile ).not.toBe( desktopFont );
		expect( readFileSync( join( website, phoneFile ), 'utf8' ) ).toBe( 'wOF2mobile' );
	} );

	it( 'prefers a successful browser response to the mixed-content fallback rule', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-mixed-observed-' ) );
		dirs.push( outputDir );
		const fetchMedia = vi.fn();
		const store = new CapturedResourceStore( outputDir, 'https://source.example/', fetchMedia );
		const page = new EventEmitter();
		const url = 'http://assets.example/style.css';
		store.observe( page as never );
		page.emit( 'response', {
			url: () => url, status: () => 200,
			headers: () => ( { 'content-type': 'text/css' } ),
			body: async () => Buffer.from( 'body{color:red}' ),
			request: () => ( { resourceType: () => 'stylesheet', method: () => 'GET' } ),
		} );
		await store.settle( page as never );
		await store.captureDomDependencies( `<link rel="stylesheet" href="${ url }">`, 'https://source.example/' );
		await store.flush();
		expect( fetchMedia ).not.toHaveBeenCalled();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
		expect( manifest.resources[ url ] ).toBeDefined();
		expect( manifest.failures ).toEqual( [] );
	} );

	it.each( [ 'http://source.example/', 'https://source.example/' ] )( 'preserves trustworthy HTTP resources for %s', async sourceUrl => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-trustworthy-' ) );
		dirs.push( outputDir );
		const url = sourceUrl.startsWith( 'https:' ) ? 'http://localhost/style.css' : 'http://assets.example/style.css';
		const fetchMedia = vi.fn( async () => ( { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/css' } ), body: Buffer.from( 'body{color:red}' ) } ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( `<link rel="stylesheet" href="${ url }">`, sourceUrl );
		expect( fetchMedia ).toHaveBeenCalledOnce();
	} );
	it( 'captures and localizes metadata-only images while preserving failed references', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-metadata-images-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/shop/';
		const references = [ 'https://cdn.example/product.png', '../detail.png', '/content.png', '/social.png', '/twitter.png' ];
		const missing = 'https://cdn.example/missing.png';
		const unrelated = 'https://example.com/product';
		const png = Buffer.from( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64' );
		const html = `<html><head><script type="application/ld+json">${ JSON.stringify( {
			'@context': 'https://schema.org', '@graph': [
				{ '@type': 'Product', url: unrelated, image: references[ 0 ] },
				{ '@type': 'Product', image: [ { '@type': 'ImageObject', url: references[ 1 ] }, { contentUrl: references[ 2 ] }, missing ] },
			],
		} ) }</script><meta property="og:image" content="${ references[ 3 ] }"><meta name="twitter:image" content="${ references[ 4 ] }"></head><body><h1>Product</h1></body></html>`;
		writeFileSync( join( outputDir, 'html', 'home.html' ), html );
		writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url, status: url === missing ? 404 : 200,
			headers: new Headers( { 'content-type': 'image/png' } ), body: png,
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		expect( fetchMedia.mock.calls.map( ( [ url ] ) => url ).sort() ).toEqual( [ ...references.map( reference => new URL( reference, sourceUrl ).href ), missing ].sort() );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		expect( manifest.failures ).toContainEqual( expect.objectContaining( { url: missing } ) );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [] } );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readFileSync( join( website, 'index.html' ), 'utf8' ) );
		const products = JSON.parse( $( 'script[type="application/ld+json"]' ).text() )[ '@graph' ];
		expect( products[ 0 ].url ).toBe( unrelated );
		expect( products[ 1 ].image[ 2 ] ).toBe( missing );
		for ( const local of [ products[ 0 ].image, products[ 1 ].image[ 0 ].url, products[ 1 ].image[ 1 ].contentUrl, $( 'meta[property="og:image"]' ).attr( 'content' ), $( 'meta[name="twitter:image"]' ).attr( 'content' ) ] ) {
			expect( local ).toMatch( /^\// );
			expect( readFileSync( join( website, decodeURIComponent( local ) ) ) ).toEqual( png );
		}
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.resourceFailures ).toContainEqual( expect.objectContaining( { url: missing } ) );
		expect( diagnostics.unresolvedDependencies ).toContainEqual( expect.objectContaining( { url: missing } ) );
	} );

	it( 'captures metadata images before the DOM dependency cap on media-heavy pages', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-metadata-cap-' ) );
		dirs.push( outputDir );
		const sourceUrl = 'https://example.com/shop/item/';
		const primary = 'https://cdn.example/primary.png';
		const gallery = Array.from( { length: 300 }, ( _, index ) => `<img src="/gallery-${ index }.png" alt="">` ).join( '' );
		const html = `<html><head><script type="application/ld+json">${ JSON.stringify( { '@type': 'Product', name: 'Item', image: primary } ) }</script></head><body>${ gallery }</body></html>`;
		const png = Buffer.from( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64' );
		const fetchMedia = vi.fn( async ( url: string ) => ( { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/png' } ), body: png } ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		const fetched = fetchMedia.mock.calls.map( ( [ url ] ) => url );
		expect( fetched.length ).toBeLessThan( 300 );
		expect( fetched ).toContain( primary );
	} );

	it( 'localizes declared JSON-LD logos and relative manifest icons without visible images', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-native-branding-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/shop/';
		const logoUrl = 'https://cdn.example/brand.png';
		const manifestUrl = new URL( 'meta/app.webmanifest', sourceUrl ).href;
		const iconUrl = new URL( '../icons/icon.png', manifestUrl ).href;
		const png = Buffer.from( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64' );
		const html = `<html><head><link rel='manifest' href='meta/app.webmanifest'><script type='application/ld+json'>{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Acme"},{"@type":["Organization"],"logo":{"@type":"ImageObject","url":"${ logoUrl }"},"slogan":"Care & clarity"}]}</script></head><body><h1>Acme</h1></body></html>`;
		writeFileSync( join( outputDir, 'html', 'home.html' ), html );
		writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url, status: 200,
			headers: new Headers( { 'content-type': url === manifestUrl ? 'application/manifest+json' : 'image/png' } ),
			body: url === manifestUrl ? Buffer.from( JSON.stringify( { icons: [ { src: '../icons/icon.png', sizes: '512x512', type: 'image/png' } ] } ) ) : png,
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		expect( fetchMedia.mock.calls.map( ( [ url ] ) => url ).sort() ).toEqual( [ logoUrl, manifestUrl, iconUrl ].sort() );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [] } );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readFileSync( join( website, 'index.html' ), 'utf8' ) );
		const identity = JSON.parse( $( 'script[type="application/ld+json"]' ).text() )[ '@graph' ][ 1 ];
		expect( identity.slogan ).toBe( 'Care & clarity' );
		expect( identity.logo.url ).toMatch( /^\// );
		expect( readFileSync( join( website, decodeURIComponent( identity.logo.url ) ) ) ).toEqual( png );
		const manifestPath = $( 'link[rel=manifest]' ).attr( 'href' )!;
		expect( manifestPath ).toMatch( /^\// );
		const manifest = JSON.parse( readFileSync( join( website, decodeURIComponent( manifestPath ) ), 'utf8' ) );
		expect( manifest.icons[ 0 ].src ).toMatch( /^\// );
		expect( readFileSync( join( website, decodeURIComponent( manifest.icons[ 0 ].src ) ) ) ).toEqual( png );
		expect( manifest.icons[ 0 ].src ).toBe( identity.logo.url );
	} );

	it.each( [
		[ 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'PK\x03\x04word document fixture' ],
		[ 'PDF', 'application/pdf', '%PDF-1.7\npdf document fixture' ],
	] )( 'exports a linked %s as portable bytes beside a missing HTML route', async ( extension, contentType, content ) => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-linked-docx-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/';
		const download = `https://example.com/_files/ugd/flyer.${ extension }?dn=Fly%20fishing.${ extension }`;
		const missing = 'https://example.com/missing-page';
		const bytes = Buffer.from( content );
		const html = `<html><body><a id="flyer" href="${ download }">Flyer</a><a id="missing" href="/missing-page">Missing</a></body></html>`;
		writeFileSync( join( outputDir, 'html', 'home.html' ), html );
		writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( {
			version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' }, [ missing ]: {} },
		} ) );
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url, status: 200,
			headers: new Headers( { 'content-type': contentType } ),
			body: bytes,
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		expect( fetchMedia ).toHaveBeenCalledTimes( 1 );
		expect( fetchMedia ).toHaveBeenCalledWith( download, expect.anything(), expect.anything() );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {
			outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 },
			failures: [ { url: missing, error: 'HTTP 404' } ],
		} ), 'utf8' ) );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const href = $( '#flyer' ).attr( 'href' )!;
		expect( href ).toMatch( /^\// );
		expect( readFileSync( join( outputDir, 'website', decodeURIComponent( new URL( href, 'https://portable.test' ).pathname ) ) ) ).toEqual( bytes );
		expect( receipt.assets ).toContainEqual( expect.objectContaining( { sourceUrl: download } ) );
		expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'route_not_found', url: missing } ) );
		expect( receipt.routes ).toEqual( [ { url: sourceUrl, path: 'website/index.html' } ] );
		expect( $( '#missing' ).attr( 'href' ) ).toBe( missing );
	} );

	it( 'replays shared resources on a second route only when their Vary secondary keys match', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-vary-replay-' ) );
		dirs.push( outputDir );
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		const firstRoute = new EventEmitter();
		store.observe( firstRoute as never );
		const accept = 'image/avif,image/webp,image/*,*/*;q=0.8';
		for ( const [ path, resourceType, vary, requestHeaders ] of [
			[ '/image.jpg', 'image', 'Accept', { accept } ],
			[ '/script.js', 'script', 'Accept-Encoding, Available-Dictionary', { 'accept-encoding': 'gzip' } ],
			[ '/custom.css', 'stylesheet', 'X-Theme, X-Optional', { 'x-theme': 'dark' } ],
			[ '/wildcard.css', 'stylesheet', '*', {} ],
			[ '/cookie.css', 'stylesheet', 'Cookie', {} ],
		] as const ) {
			firstRoute.emit( 'response', {
				url: () => `https://example.com${ path }`,
				status: () => 200,
				headers: () => ( { 'cache-control': 'public, max-age=3600', vary } ),
				body: async () => Buffer.from( path ),
				request: () => ( { resourceType: () => resourceType, allHeaders: async () => requestHeaders } ),
			} );
		}
		await store.settle( firstRoute as never );

		// The next route's requests reuse the real store without another response.
		const image = store.getReplayableResponse( 'https://example.com/image.jpg', 'image', { accept } );
		const script = store.getReplayableResponse( 'https://example.com/script.js', 'script', {
			'accept-encoding': 'br', 'available-dictionary': ':dictionary:',
		} );
		expect( image ).toBeDefined();
		expect( script ).toBeDefined();
		expect( readFileSync( image!.path, 'utf8' ) ).toBe( '/image.jpg' );
		expect( readFileSync( script!.path, 'utf8' ) ).toBe( '/script.js' );
		const report = vi.fn();
		expect( store.getReplayableResponse( 'https://example.com/image.jpg', 'image', { accept: 'image/png' }, report ) ).toBeUndefined();
		expect(report).toHaveBeenCalledWith('miss:vary_mismatch');
		expect( store.getReplayableResponse( 'https://example.com/image.jpg', 'image' ) ).toBeUndefined();
		expect( store.getReplayableResponse( 'https://example.com/custom.css', 'stylesheet', { 'x-theme': 'dark' } ) ).toBeDefined();
		expect( store.getReplayableResponse( 'https://example.com/custom.css', 'stylesheet', { 'x-theme': 'light' } ) ).toBeUndefined();
		expect( store.getReplayableResponse( 'https://example.com/custom.css', 'stylesheet', { 'x-theme': 'dark', 'x-optional': '' } ) ).toBeUndefined();
		for ( const path of [ 'wildcard.css', 'cookie.css' ] ) {
			expect( store.getReplayableResponse( `https://example.com/${ path }`, 'stylesheet' ) ).toBeUndefined();
		}
	} );

	it( 'replays only fresh static responses with response semantics intact', async () => {
		vi.useFakeTimers();
		vi.setSystemTime( new Date( '2026-08-29T00:00:00Z' ) );
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		store.observe( page as never );

		const validatorOnly = {
			date: 'Sat, 29 Aug 2026 00:00:00 GMT',
			'last-modified': 'Thu, 30 Jul 2026 00:00:00 GMT',
			etag: '"bg"',
		};
		for ( const [ url, resourceType, cacheControl, vary, extra, status ] of [
			[ 'https://example.com/assets/app.js', 'script', 'public, max-age=3600', 'Accept-Encoding' ],
			[ 'https://example.com/api/data', 'fetch', 'public, max-age=3600', '' ],
			[ 'https://example.com/styles/private.css', 'stylesheet', 'no-store', '' ],
			[ 'https://example.com/styles/context.css', 'stylesheet', 'private, max-age=3600', '' ],
			[ 'https://example.com/images/variant.jpg', 'image', 'public, max-age=3600', 'Cookie' ],
			// RFC 9111 §4.2.2: 10% of 30 days since Last-Modified is a 3-day lifetime.
			[ 'https://example.com/images/background.png', 'image', '', '', validatorOnly ],
			[ 'https://example.com/styles/revalidate.css', 'stylesheet', 'no-cache, max-age=3600', '' ],
			[ 'https://example.com/fonts/shared.woff2', 'font', 's-maxage=86400, max-age=60', '' ],
			[ 'https://example.com/images/partial.jpg', 'image', 'public, max-age=3600', '', {}, 203 ],
		] as const ) {
			page.emit( 'response', {
				url: () => url,
				status: () => status ?? 200,
				headers: () => ( {
					'content-type': resourceType === 'stylesheet' ? 'text/css' : 'application/octet-stream',
					...( cacheControl ? { 'cache-control': cacheControl } : {} ),
					'access-control-allow-origin': 'https://example.com',
					vary,
					...extra,
				} ),
				body: vi.fn().mockResolvedValue( Buffer.from( url ) ),
				request: () => ( { resourceType: () => resourceType, allHeaders: async () => ( {} ) } ),
			} );
		}

		await store.settle( page as never );
		const replay = store.getReplayableResponse(
			'https://example.com/assets/app.js',
			'script'
		);
		expect( replay ).toEqual( {
			path: join( outputDir, 'resources', 'assets', 'app.js' ),
			contentType: 'application/octet-stream',
			headers: { 'access-control-allow-origin': 'https://example.com' },
		} );
		expect( readFileSync( replay!.path, 'utf8' ) ).toBe(
			'https://example.com/assets/app.js'
		);
		const outcomes: string[] = [];
		const report = (outcome: string) => outcomes.push(outcome);
		store.getReplayableResponse('https://example.com/assets/app.js', 'script', {}, report);
		store.getReplayableResponse('https://example.com/api/data', 'fetch', {}, report);
		store.getReplayableResponse('https://example.com/not-seen.css', 'stylesheet', {}, report);
		store.getReplayableResponse('https://example.com/styles/private.css', 'stylesheet', {}, report);
		expect(outcomes).toEqual(['hit', 'miss:type_not_replayable', 'miss:no_entry', 'miss:uncacheable']);
		vi.setSystemTime( new Date( '2026-08-29T01:00:01Z' ) );
		store.getReplayableResponse('https://example.com/assets/app.js', 'script', {}, report);
		expect(outcomes.at(-1)).toBe('miss:stale');
		expect(
			store.getReplayableResponse( 'https://example.com/assets/app.js', 'script' )
		).toBeUndefined();
		expect(
			store.getReplayableResponse( 'https://example.com/api/data', 'fetch' )
		).toBeUndefined();
		expect(
			store.getReplayableResponse( 'https://example.com/styles/private.css', 'stylesheet' )
		).toBeUndefined();
		expect(
			store.getReplayableResponse( 'https://example.com/styles/context.css', 'stylesheet' )
		).toBeUndefined();
		expect(
			store.getReplayableResponse( 'https://example.com/images/variant.jpg', 'image' )
		).toBeUndefined();
		expect(
			store.getReplayableResponse( 'https://example.com/styles/revalidate.css', 'stylesheet' )
		).toBeUndefined();
		expect(
			store.getReplayableResponse( 'https://example.com/images/partial.jpg', 'image' )
		).toBeUndefined();
		// s-maxage outranks the shorter max-age.
		expect(
			store.getReplayableResponse( 'https://example.com/fonts/shared.woff2', 'font' )
		).toBeDefined();
		vi.setSystemTime( new Date( '2026-08-31T23:59:59Z' ) );
		expect(
			store.getReplayableResponse( 'https://example.com/images/background.png', 'image' )
		).toEqual( {
			path: expect.any( String ),
			contentType: 'application/octet-stream',
			headers: { 'access-control-allow-origin': 'https://example.com' },
		} );
		vi.setSystemTime( new Date( '2026-09-01T00:00:00Z' ) );
		expect(
			store.getReplayableResponse( 'https://example.com/images/background.png', 'image' )
		).toBeUndefined();
	} );

	it( 'captures same-origin runtime dependencies and records failed responses', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: 200,
			headers: new Headers( { 'content-type': 'video/mp4', 'content-length': '5' } ),
			body: Buffer.from( 'video' ),
		} ) );
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', fetchMedia );
		store.observe( page as never );

		page.emit( 'response', {
			url: () => 'https://example.com/_runtimes/site.js',
			ok: () => true,
			status: () => 200,
			headers: () => ( { 'content-type': 'text/javascript' } ),
			body: vi.fn().mockResolvedValue( Buffer.from( 'export const site = true;' ) ),
			request: () => ( { resourceType: () => 'script', method: () => 'GET' } ),
		} );
		page.emit( 'response', {
			url: () => 'https://example.com/_json/site.json',
			ok: () => true,
			status: () => 200,
			headers: () => ( { 'content-type': 'application/json' } ),
			body: vi.fn().mockResolvedValue( Buffer.from( '{"site":true}' ) ),
			request: () => ( { resourceType: () => 'fetch' } ),
		} );
		page.emit( 'response', {
			url: () => 'https://example.com/_videos/hero',
			ok: () => true,
			status: () => 200,
			headers: () => ( { 'content-type': 'video/mp4', 'content-length': '5' } ),
			body: vi.fn().mockResolvedValue( Buffer.from( 'video' ) ),
			request: () => ( { resourceType: () => 'media' } ),
		} );
		page.emit( 'response', {
			url: () => 'https://example.com/styles/site.css',
			ok: () => false,
			status: () => 404,
			headers: () => ( {} ),
			body: vi.fn(),
			request: () => ( { resourceType: () => 'stylesheet' } ),
		} );
		page.emit( 'response', {
			url: () => 'https://cdn.example.com/external.js',
			ok: () => true,
			status: () => 200,
			headers: () => ( {} ),
			body: vi.fn(),
			request: () => ( { resourceType: () => 'script', method: () => 'GET' } ),
		} );

		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.resources ).toEqual( {
			'https://example.com/_runtimes/site.js': {
				path: 'resources/_runtimes/site.js',
				contentType: 'text/javascript',
			},
			'https://example.com/_json/site.json': {
				path: 'resources/_json/site.json',
				contentType: 'application/json',
			},
			'https://example.com/_videos/hero': {
				path: 'resources/_videos/hero.mp4',
				contentType: 'video/mp4',
			},
		} );
		expect( manifest.failures ).toEqual( [
			{ url: 'https://example.com/styles/site.css', error: 'HTTP 404' },
		] );
		expect( fetchMedia ).toHaveBeenCalledWith(
			'https://example.com/_videos/hero',
			expect.any( Number ),
			expect.any( Number )
		);
		expect( readFileSync( join( outputDir, 'resources', '_runtimes', 'site.js' ), 'utf8' ) ).toBe(
			'export const site = true;'
		);
		expect( readFileSync( join( outputDir, 'resources', '_json', 'site.json' ), 'utf8' ) ).toBe(
			'{"site":true}'
		);
		expect( readFileSync( join( outputDir, 'resources', '_videos', 'hero.mp4' ), 'utf8' ) ).toBe(
			'video'
		);
	} );

	it( 'derives the local path and manifest key from the originally-requested url when a same-origin response redirects to a variant path', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-redirect-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/';
		const imageUrl = 'https://example.com/img/a.jpg';
		const redirectedUrl = `${ imageUrl };variant`;
		const html = '<html><body><img src="/img/a.jpg"></body></html>';
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
		);

		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, sourceUrl );
		store.observe( page as never );

		// A redirected browser fetch fires TWO 'response' events: the redirect
		// hop itself (status 307, url() is the ORIGINAL requested url) and the
		// terminal response (status 200, url() is the REDIRECT TARGET) whose
		// Request is linked back to the original via redirectedFrom().
		const originalRequest = {
			resourceType: () => 'image',
			method: () => 'GET',
			redirectedFrom: () => null,
			url: () => imageUrl,
		};
		const redirectedRequest = {
			resourceType: () => 'image',
			method: () => 'GET',
			redirectedFrom: () => originalRequest,
			url: () => redirectedUrl,
		};
		page.emit( 'response', {
			url: () => imageUrl,
			status: () => 307,
			headers: () => ( { location: redirectedUrl } ),
			body: vi.fn(),
			request: () => originalRequest,
		} );
		page.emit( 'response', {
			url: () => redirectedUrl,
			status: () => 200,
			headers: () => ( { 'content-type': 'image/jpeg' } ),
			body: vi.fn().mockResolvedValue( Buffer.from( 'jpeg bytes' ) ),
			request: () => redirectedRequest,
		} );
		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		// Stored under the ORIGINALLY REQUESTED path, not the redirect target's
		// (which would otherwise double the extension: `a.jpg;variant.jpg`).
		expect( manifest.resources[ imageUrl ] ).toEqual( {
			path: 'resources/img/a.jpg',
			contentType: 'image/jpeg',
		} );
		expect( manifest.resources[ redirectedUrl ] ).toBeUndefined();
		// The redirect hop is a transport detail, not a failed capture.
		expect( manifest.failures ).toEqual( [] );
		expect( readFileSync( join( outputDir, 'resources', 'img', 'a.jpg' ), 'utf8' ) ).toBe(
			'jpeg bytes'
		);

		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const src = $( 'img' ).attr( 'src' )!;
		expect( src ).toBe( '/img/a.jpg' );
		expect( readFileSync( join( outputDir, 'website', src ), 'utf8' ) ).toBe( 'jpeg bytes' );
	} );

	it( 'captures an external SVG sprite referenced by <use> and keeps each fragment when localizing it', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-svg-use-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/';
		const spriteUrl = 'https://example.com/sprite.svg';
		const html = `<html><body>
			<svg><use href="/sprite.svg#icon"/></svg>
			<svg><use xlink:href="${ spriteUrl }#other"/></svg>
			<svg><use href="#inline"/></svg>
			<svg><use href="https://cdn.example.net/remote.svg#icon"/></svg>
		</body></html>`;
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
		);
		const sprite = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="icon"/><symbol id="other"/></svg>';
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: 200,
			headers: new Headers( { 'content-type': 'image/svg+xml' } ),
			body: Buffer.from( sprite ),
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );

		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();

		// One fetch for the sprite document, however many symbols it serves.
		// Browsers never render a cross-origin <use> target, so it is not a
		// render dependency of the copy.
		expect( fetchMedia.mock.calls.map( ( [ url ] ) => url ) ).toEqual( [ spriteUrl ] );
		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.resources[ spriteUrl ] ).toMatchObject( { contentType: 'image/svg+xml' } );
		expect( manifest.failures ).toEqual( [] );

		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const references = $( 'use' )
			.map( ( _, element ) => $( element ).attr( 'href' ) ?? $( element ).attr( 'xlink:href' ) )
			.get();
		const [ icon, other ] = references;
		expect( icon ).toMatch( /^\/.+\.svg#icon$/ );
		expect( other ).toBe( icon.replace( /#icon$/, '#other' ) );
		expect( references.slice( 2 ) ).toEqual( [ '#inline', 'https://cdn.example.net/remote.svg#icon' ] );
		expect( readFileSync( join( outputDir, 'website', icon.replace( /#.*$/, '' ) ), 'utf8' ) ).toBe(
			sprite
		);
	} );

	it( 'does not let a same-origin redirect response block the DOM-dependency capture that follows for the same url', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-redirect-poster-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/';
		const posterUrl = 'https://example.com/photos/day12/clip.jpg';
		const redirectedUrl = `${ posterUrl };variant`;
		const html = `<html><body><video poster="${ posterUrl }" preload="none"></video></body></html>`;
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
		);
		const page = new EventEmitter();
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: 200,
			headers: new Headers( { 'content-type': 'image/jpeg' } ),
			body: Buffer.from( 'poster bytes' ),
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		store.observe( page as never );

		// The browser's OWN (native) fetch of the poster attribute hits the
		// redirect first — the ordering a real page load produces before the
		// DOM-dependency scan below ever runs. Before the fix, capturing this
		// redirect hop under the poster's (correctly original) url claimed the
		// dedupe entry the scan below needs, permanently blocking it.
		const originalRequest = {
			resourceType: () => 'image',
			method: () => 'GET',
			redirectedFrom: () => null,
			url: () => posterUrl,
		};
		page.emit( 'response', {
			url: () => posterUrl,
			status: () => 307,
			headers: () => ( { location: redirectedUrl } ),
			body: vi.fn(),
			request: () => originalRequest,
		} );
		await store.settle( page as never );

		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.resources[ posterUrl ] ).toMatchObject( { contentType: 'image/jpeg' } );
		expect( manifest.failures ).toEqual( [] );
		expect( fetchMedia ).toHaveBeenCalledWith( posterUrl, expect.any( Number ), expect.any( Number ) );

		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const poster = $( 'video' ).attr( 'poster' )!;
		// A real localized image, not the transparent-gif stub a genuinely
		// unfetchable poster still degrades to (covered separately below).
		expect( poster ).not.toMatch( /^data:image\/gif;base64,/ );
		expect( poster ).toMatch( /^\// );
		expect( readFileSync( join( outputDir, 'website', poster ), 'utf8' ) ).toBe( 'poster bytes' );
	} );

	it( 'keeps fetching DOM dependencies while one slow resource holds a slot', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-pool-' ) );
		dirs.push( outputDir );
		const slow = 'https://example.com/slow.gif';
		const fast = Array.from( { length: 16 }, ( _, index ) => `https://example.com/fast-${ index }.png` );
		let release!: () => void;
		const released = new Promise< void >( ( resolve ) => { release = resolve; } );
		let active = 0;
		let peak = 0;
		const started: string[] = [];
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', async ( url: string ) => {
			started.push( url );
			peak = Math.max( peak, ++active );
			await ( url === slow ? released : new Promise( ( resolve ) => setTimeout( resolve, 5 ) ) );
			active--;
			return { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/png' } ), body: Buffer.from( url ) };
		} );
		const capture = store.captureDomDependencies( [ slow, ...fast ].map( ( src ) => `<img src="${ src }">` ).join( '' ), 'https://example.com/' );
		// Every fast resource is fetched while the slow one is still pending.
		await vi.waitFor( () => expect( started ).toHaveLength( 17 ), { timeout: 2_000 } );
		release();
		await capture;
		await store.flush();

		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		expect( Object.keys( manifest.resources ).sort() ).toEqual( [ slow, ...fast ].sort() );
		expect( peak ).toBe( 8 );
	} );

	it( 'records media fetches that exceed the capture bound', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', async () => {
			throw new Error( 'response body exceeds max 10485760 bytes' );
		} );
		store.observe( page as never );
		page.emit( 'response', {
			url: () => 'https://example.com/_videos/oversized',
			status: () => 200,
			request: () => ( { resourceType: () => 'media' } ),
		} );

		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.resources ).toEqual( {} );
		expect( manifest.failures ).toEqual( [
			{
				url: 'https://example.com/_videos/oversized',
				error: 'response body exceeds max 10485760 bytes',
			},
		] );
	} );

	it( 'records browser response bodies that do not settle', async () => {
		vi.useFakeTimers();
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		store.observe( page as never );
		page.emit( 'response', {
			url: () => 'https://example.com/styles/pending.css',
			status: () => 200,
			headers: () => ( { 'content-type': 'text/css' } ),
			body: vi.fn( () => new Promise< Buffer >( () => {} ) ),
			request: () => ( { resourceType: () => 'stylesheet' } ),
		} );

		const settled = store.settle( page as never );
		await vi.advanceTimersByTimeAsync( 10_000 );
		await settled;
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.resources ).toEqual( {} );
		expect( manifest.failures ).toEqual( [
			{
				url: 'https://example.com/styles/pending.css',
				error: 'resource body timed out after 10000ms',
			},
		] );
	} );

	it( 'captures external passive render resources but excludes provider runtime scripts', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		store.observe( page as never );
		for ( const [ url, resourceType, contentType, body ] of [
			[ 'https://cdn.example/styles/site.css', 'stylesheet', 'text/css', 'body{color:red}' ],
			[ 'https://cdn.example/fonts/site.woff2', 'font', 'font/woff2', 'font' ],
			[ 'https://cdn.example/runtime.js', 'script', 'text/javascript', 'runtime' ],
		] ) {
			page.emit( 'response', {
				url: () => url,
				status: () => 200,
				headers: () => ( {
					'content-type': contentType,
					'cache-control': 'public, max-age=3600',
				} ),
				body: vi.fn().mockResolvedValue( Buffer.from( body ) ),
				request: () => ( { resourceType: () => resourceType, method: () => 'GET' } ),
			} );
		}
		await store.settle( page as never );
		const scriptReplay = store.getReplayableResponse(
			'https://cdn.example/runtime.js',
			'script'
		);
		expect( scriptReplay?.contentType ).toBe( 'text/javascript' );
		expect( existsSync( scriptReplay!.path ) ).toBe( true );
		await store.flush();
		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( Object.keys( manifest.resources ) ).toEqual( [
			'https://cdn.example/fonts/site.woff2',
			'https://cdn.example/styles/site.css',
		] );
		expect( existsSync( scriptReplay!.path ) ).toBe( false );
		for ( const resource of Object.values( manifest.resources ) as Array< { path: string } > ) {
			expect( resource.path ).toMatch( /^resources\/external\/[a-f0-9]{16}\// );
		}
	} );

	it( 'keeps query-string variants in distinct deterministic files', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		store.observe( page as never );

		for ( const version of [ '1', '2' ] ) {
			page.emit( 'response', {
				url: () => `https://example.com/assets/app.js?v=${ version }`,
				status: () => 200,
				headers: () => ( { 'content-type': 'text/javascript' } ),
				body: vi.fn().mockResolvedValue( Buffer.from( `version ${ version }` ) ),
				request: () => ( { resourceType: () => 'script' } ),
			} );
		}

		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		const paths = Object.values( manifest.resources ).map(
			( resource ) => ( resource as { path: string } ).path
		);
		expect( new Set( paths ).size ).toBe( 2 );
		for ( const resourcePath of paths ) {
			expect( existsSync( join( outputDir, resourcePath ) ) ).toBe( true );
		}
	} );

	it.each( [ [ 'original first', [ 0, 1 ] ], [ 'rendition first', [ 1, 0 ] ] ] )( 'stores an image and the renditions served below its URL (%s)', async ( _name, order ) => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const origin = 'https://example.com/';
		const store = new CapturedResourceStore( outputDir, origin, async url => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/png' } ), body: Buffer.from( url ),
		} ) );
		const urls = [ 'https://cdn.example/media/photo.png', 'https://cdn.example/media/photo.png/v1/fill/photo.png' ];
		for ( const index of order ) await store.captureDomDependencies( `<img src="${ urls[ index ] }">`, origin );
		await store.flush();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		expect( manifest.failures ).toEqual( [] );
		for ( const url of urls )
			expect( readFileSync( join( outputDir, manifest.resources[ url ].path ), 'utf8' ) ).toBe( url );
	} );

	it( 'uses the response image format when a CDN transcodes a misleading URL extension', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		store.observe( page as never );
		page.emit( 'response', {
			url: () => 'https://cdn.example/icons/feature.png?resize=88%2C87',
			status: () => 200,
			headers: () => ( { 'content-type': 'image/webp' } ),
			body: vi.fn().mockResolvedValue( Buffer.from( 'webp' ) ),
			request: () => ( { resourceType: () => 'image', method: () => 'GET' } ),
		} );
		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		const resource = manifest.resources[ 'https://cdn.example/icons/feature.png?resize=88%2C87' ];
		expect( resource ).toMatchObject( {
			path: expect.stringMatching( /feature-[a-f0-9]{12}\.webp$/ ),
			contentType: 'image/webp',
		} );
		expect( readFileSync( join( outputDir, resource.path ) ) ).toEqual( Buffer.from( 'webp' ) );
	} );

	it( 'stores a text/css response under a .css name when its URL extension is not .css and rewrites every reference', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/';
		// A build pipeline that serves compiled CSS from its source file name. The
		// response is text/css, so the browser applied it on the live site; a plain
		// static host serves `.scss` with a non-CSS MIME type and standards-mode
		// browsers then ignore the stylesheet.
		const mainSheet = 'https://cdn.example/theme/2/scss/main.0123456789abcdef.scss';
		const partSheet = 'https://cdn.example/theme/2/scss/parts/base.scss';
		const bodies: Record< string, [ string, string ] > = {
			[ mainSheet ]: [ 'text/css; charset=utf-8', '@import "parts/base.scss";body{color:red}' ],
			[ partSheet ]: [ 'text/css', 'h1{color:blue}' ],
		};
		const html = `<html><head><link rel="stylesheet" href="${ mainSheet }"></head><body><h1>Home</h1></body></html>`;
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
		);
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: bodies[ url ] ? 200 : 404,
			headers: new Headers( { 'content-type': bodies[ url ]?.[ 0 ] ?? 'text/html' } ),
			body: Buffer.from( bodies[ url ]?.[ 1 ] ?? '' ),
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.resources[ mainSheet ].path ).toMatch( /\/main\.0123456789abcdef\.css$/ );
		expect( manifest.resources[ partSheet ].path ).toMatch( /\/parts\/base\.css$/ );

		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readFileSync( join( website, 'index.html' ), 'utf8' ) );
		const href = $( 'link[rel="stylesheet"]' ).attr( 'href' )!;
		expect( href ).toMatch( /^\/.*\/main\.0123456789abcdef\.css$/ );
		const mainCss = readFileSync( join( website, decodeURIComponent( href ) ), 'utf8' );
		expect( mainCss ).toContain( 'body{color:red}' );
		const imported = /@import\s*"([^"]+)"/.exec( mainCss )?.[ 1 ] ?? '';
		expect( imported ).toMatch( /^\/.*\/parts\/base\.css$/ );
		expect( readFileSync( join( website, decodeURIComponent( imported ) ), 'utf8' ) ).toBe( 'h1{color:blue}' );
		const portableFiles = readdirSync( website, { recursive: true } ).map( String );
		expect( portableFiles.filter( ( path ) => /\.scss$/i.test( path ) ) ).toEqual( [] );
	} );

	it( 'keeps distinct responses apart when the declared format gives them the same file name', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const page = new EventEmitter();
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		store.observe( page as never );
		const bodies: Record< string, string > = {
			'https://cdn.example/theme/main.scss': 'body{color:red}',
			'https://cdn.example/theme/main.css': 'body{color:blue}',
		};
		for ( const [ url, body ] of Object.entries( bodies ) ) {
			page.emit( 'response', {
				url: () => url,
				status: () => 200,
				headers: () => ( { 'content-type': 'text/css' } ),
				body: vi.fn().mockResolvedValue( Buffer.from( body ) ),
				request: () => ( { resourceType: () => 'stylesheet', method: () => 'GET' } ),
			} );
		}
		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		const paths = Object.keys( bodies ).map( ( url ) => manifest.resources[ url ].path as string );
		expect( new Set( paths ).size ).toBe( 2 );
		for ( const path of paths ) expect( path ).toMatch( /\/theme\/main(?:-[a-f0-9]{12})?\.css$/ );
		for ( const [ url, body ] of Object.entries( bodies ) ) {
			expect( readFileSync( join( outputDir, manifest.resources[ url ].path ), 'utf8' ) ).toBe( body );
		}
	} );

	it( 'fetches lazy dependencies and nested CSS without crawling unobserved font sources', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
		dirs.push( outputDir );
		const transformedImage =
			'https://cdn.example/image.jpg/v1/fill/w_567,h_740,al_b,q_90/image.jpg';
		const bodies: Record< string, [ string, string ] > = {
			'https://cdn.example/site.css': [
				'text/css',
				'@import"https://fonts.example.net/css/nested.css" screen and (min-width: 768px);.hero{background:url("background.jpg")}',
			],
			'https://fonts.example.net/css/nested.css': [ 'text/css', '@font-face{src:url("../fonts/font.woff2")}' ],
			'https://cdn.example/lazy.jpg': [ 'image/jpeg', 'lazy' ],
			'https://cdn.example/lazy-2.jpg': [ 'image/jpeg', 'lazy2' ],
			'https://cdn.example/background.jpg': [ 'image/jpeg', 'background' ],
			'https://fonts.example.net/fonts/font.woff2': [ 'font/woff2', 'font' ],
			[ transformedImage ]: [ 'image/jpeg', 'transformed' ],
		};
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', async ( url ) => {
			const result = bodies[ url ];
			return {
				finalUrl: url,
				status: result ? 200 : 404,
				headers: new Headers( { 'content-type': result?.[ 0 ] ?? 'text/html' } ),
				body: Buffer.from( result?.[ 1 ] ?? '' ),
			};
		} );
		await store.captureDomDependencies(
			`<link rel="stylesheet" href="https://cdn.example/site.css"><img loading="lazy" src="https://cdn.example/lazy.jpg" srcset="https://cdn.example/lazy-2.jpg 1x, ${ transformedImage } 2x">`,
			'https://example.com/'
		);
		await store.flush();
		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( Object.keys( manifest.resources ) ).toEqual(
			expect.arrayContaining( Object.keys( bodies ).filter( url => ! url.endsWith( '.woff2' ) ) )
		);
		expect( manifest.resources[ 'https://fonts.example.net/fonts/font.woff2' ] ).toBeUndefined();
	} );

	it( 'captures and localizes linked audio without fetching ordinary page links', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-linked-audio-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/album/';
		const mp3 = 'https://example.com/audio/Track%201.MP3?download=1&quality=high';
		const bodies: Record< string, [ string, string ] > = {
			[ mp3 ]: [ 'audio/mpeg', 'mp3 audio' ],
			'https://example.com/audio/second.ogg': [ 'audio/ogg', 'ogg audio' ],
			'https://cdn.example/third.wav': [ 'audio/wav', 'wav audio' ],
		};
		const html = `<html><body>
			<a id="mp3" href="../audio/Track 1.MP3?download=1&amp;quality=high">First track</a>
			<a id="duplicate" href="${ mp3.replace( /&/g, '&amp;' ) }">First track again</a>
			<a id="ogg" href="/audio/second.ogg">Second track</a>
			<map name="tracks"><area id="wav" href="https://cdn.example/third.wav" alt="Third track"></map>
			<a href="/about">About</a><a href="#tracks">Tracks</a><div id="tracks"></div>
			<a href="mailto:music@example.com">Email</a><a href="javascript:play('track.mp3')">Play</a>
		</body></html>`;
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
		);
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: bodies[ url ] ? 200 : 404,
			headers: new Headers( { 'content-type': bodies[ url ]?.[ 0 ] ?? 'text/html' } ),
			body: Buffer.from( bodies[ url ]?.[ 1 ] ?? '' ),
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		expect( fetchMedia.mock.calls.map( ( [ url ] ) => url ).sort() ).toEqual( Object.keys( bodies ).sort() );

		const receiptPath = exportWebsiteCapture( {
			outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [],
		} );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		for ( const [ id, source ] of [ [ 'mp3', mp3 ], [ 'ogg', 'https://example.com/audio/second.ogg' ], [ 'wav', 'https://cdn.example/third.wav' ] ] ) {
			const href = $( `#${ id }` ).attr( 'href' )!;
			expect( href ).toMatch( /^\// );
			const path = decodeURIComponent( new URL( href, 'https://portable.test/' ).pathname );
			expect( readFileSync( join( outputDir, 'website', path ), 'utf8' ) ).toBe( bodies[ source ][ 1 ] );
			expect( receipt.assets ).toContainEqual( { sourceUrl: source, source_url: source, path: `website${ path }` } );
		}
		expect( $( '#duplicate' ).attr( 'href' ) ).toBe( $( '#mp3' ).attr( 'href' ) );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
		expect( diagnostics.unresolvedAnchors ).toEqual( [ {
			sourceUrl, url: 'https://example.com/about', reason: 'target route was not captured',
		} ] );
	} );

	it.each( [ 'HTTP 404', 'response body exceeds max 10485760 bytes' ] )(
		'retains failed linked-audio evidence when capture reports %s',
		async ( error ) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-linked-audio-failure-' ) );
			dirs.push( outputDir );
			mkdirSync( join( outputDir, 'html' ) );
			mkdirSync( join( outputDir, 'screenshots' ) );
			const sourceUrl = 'https://example.com/';
			const audioUrl = 'https://example.com/track.mp3';
			const html = '<html><body><a href="/track.mp3">Listen to the track</a></body></html>';
			writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
			writeFileSync(
				join( outputDir, 'screenshots', 'manifest.json' ),
				JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
			);
			const store = new CapturedResourceStore( outputDir, sourceUrl, async () => {
				throw new Error( error );
			} );
			await store.captureDomDependencies( html, sourceUrl );
			await store.flush();
			const receiptPath = exportWebsiteCapture( {
				outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [],
			} );
			const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
			expect( diagnostics.resourceFailures ).toEqual( [ { url: audioUrl, error } ] );
			expect( diagnostics.unresolvedDependencies ).toEqual( [ {
				url: audioUrl, sourceUrl, error: 'referenced same-origin dependency was not captured',
			} ] );
			expect( diagnostics.unresolvedAnchors ).toEqual( [] );
			expect( JSON.parse( readFileSync( receiptPath, 'utf8' ) ).assets ).toEqual( [] );
			const evidence = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) );
			expect( evidence.assets ).toMatchObject( [ {
				sourceUrl: audioUrl, outcome: 'failed', retrieval: 'failed', portable: 'not-included', error,
			} ] );
			const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
			expect( $( 'a' ).attr( 'href' ) ).toBe( audioUrl );
			expect( $( 'a' ).text() ).toBe( 'Listen to the track' );
		}
	);

	it( 'captures and localizes a video src, a child source, and its poster', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-video-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ) );
		mkdirSync( join( outputDir, 'screenshots' ) );
		const sourceUrl = 'https://example.com/';
		const mp4 = 'https://example.com/photos/day12/clip.mp4';
		const poster = 'https://example.com/photos/day12/clip.jpg';
		const webm = 'https://example.com/photos/day12/clip.webm';
		const bodies: Record< string, [ string, string ] > = {
			[ mp4 ]: [ 'video/mp4', 'mp4 bytes' ],
			[ poster ]: [ 'image/jpeg', 'poster bytes' ],
			[ webm ]: [ 'video/webm', 'webm bytes' ],
		};
		const html = `<html><body>
			<video id="attr" src="photos/day12/clip.mp4" poster="photos/day12/clip.jpg" playsinline preload="none" width="1280" height="720"></video>
			<video id="child" poster="photos/day12/clip.jpg"><source src="photos/day12/clip.webm" type="video/webm"></video>
		</body></html>`;
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
		);
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: bodies[ url ] ? 200 : 404,
			headers: new Headers( { 'content-type': bodies[ url ]?.[ 0 ] ?? 'text/html' } ),
			body: Buffer.from( bodies[ url ]?.[ 1 ] ?? '' ),
		} ) );
		const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
		await store.captureDomDependencies( html, sourceUrl );
		await store.flush();
		expect( fetchMedia.mock.calls.map( ( [ url ] ) => url ).sort() ).toEqual( Object.keys( bodies ).sort() );

		const receiptPath = exportWebsiteCapture( {
			outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [],
		} );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );

		// The bare `<video src poster>` form localizes both attributes.
		const attrSrc = $( '#attr' ).attr( 'src' )!;
		expect( attrSrc ).toMatch( /^\// );
		expect( readFileSync( join( outputDir, 'website', attrSrc ), 'utf8' ) ).toBe( 'mp4 bytes' );
		const attrPoster = $( '#attr' ).attr( 'poster' )!;
		expect( attrPoster ).toMatch( /^\// );
		expect( readFileSync( join( outputDir, 'website', attrPoster ), 'utf8' ) ).toBe( 'poster bytes' );

		// The `<video><source></video>` form localizes the child's src too, and
		// shares the already-localized poster (same source url).
		expect( $( '#child' ).attr( 'poster' ) ).toBe( attrPoster );
		const childSrc = $( '#child source' ).attr( 'src' )!;
		expect( childSrc ).toMatch( /^\// );
		expect( readFileSync( join( outputDir, 'website', childSrc ), 'utf8' ) ).toBe( 'webm bytes' );

		for ( const [ source, path ] of [
			[ mp4, attrSrc ],
			[ poster, attrPoster ],
			[ webm, childSrc ],
		] ) {
			expect( receipt.assets ).toContainEqual( { sourceUrl: source, source_url: source, path: `website${ path }` } );
		}
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
		expect( diagnostics.resourceFailures ).toEqual( [] );
	} );

	it.each( [ 'HTTP 403', 'response body exceeds max 10485760 bytes' ] )(
		'retains a video src and a child source as their resolved url instead of stripping them when capture reports %s',
		async ( error ) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-video-failure-' ) );
			dirs.push( outputDir );
			mkdirSync( join( outputDir, 'html' ) );
			mkdirSync( join( outputDir, 'screenshots' ) );
			const sourceUrl = 'https://example.com/';
			const mp4 = 'https://example.com/clip.mp4';
			const poster = 'https://example.com/clip.jpg';
			const webm = 'https://example.com/clip.webm';
			const html = `<html><body>
				<video id="attr" src="clip.mp4" poster="clip.jpg" preload="none"></video>
				<video id="child"><source src="clip.webm" type="video/webm"></video>
				<img id="image" src="clip.jpg" alt="Failed image">
			</body></html>`;
			writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
			writeFileSync(
				join( outputDir, 'screenshots', 'manifest.json' ),
				JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
			);
			const store = new CapturedResourceStore( outputDir, sourceUrl, async () => {
				throw new Error( error );
			} );
			await store.captureDomDependencies( html, sourceUrl );
			await store.flush();
			exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );

			const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
			expect( diagnostics.resourceFailures ).toEqual( expect.arrayContaining( [
				{ url: mp4, error }, { url: poster, error }, { url: webm, error },
			] ) );
			expect( diagnostics.unresolvedDependencies ).toEqual( expect.arrayContaining( [
				{ url: mp4, sourceUrl, error: 'referenced same-origin dependency was not captured' },
				{ url: webm, sourceUrl, error: 'referenced same-origin dependency was not captured' },
			] ) );

			const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
			// The video (and its child source) never lose their src — an emptied
			// attribute would make the element unrecoverable downstream (a
			// WordPress import, say, drops it entirely) — so the resolved source
			// url survives as external evidence instead.
			expect( $( '#attr' ).attr( 'src' ) ).toBe( mp4 );
			expect( $( '#child source' ).attr( 'src' ) ).toBe( webm );
			// A square image stub would redefine the video's intrinsic geometry.
			// Keep its failed poster in diagnostics, and retain the ordinary image
			// fallback contract for the same missing resource.
			expect( $( '#attr' ).attr( 'poster' ) ).toBeUndefined();
			expect( $( '#image' ).attr( 'src' ) ).toMatch( /^data:image\/gif;base64,/ );
		}
	);

	it( 'keeps script expressions and bare woff2 responses out of capture diagnostics', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-diagnostics-' ) );
		dirs.push( outputDir );
		mkdirSync( join( outputDir, 'html' ), { recursive: true } );
		mkdirSync( join( outputDir, 'screenshots' ), { recursive: true } );
		const html =
			'<style>@font-face{src:url("https://cdn.example/site.woff2")}</style>' +
			'<script>function load(route) { return url(" + route + "); }</script>' +
			'<main>Captured page</main>';
		writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
		writeFileSync(
			join( outputDir, 'screenshots', 'manifest.json' ),
			JSON.stringify( {
				version: 1,
				entries: { 'https://example.com/': { html: 'html/homepage.html' } },
			} )
		);
		const fetchMedia = vi.fn( async ( url: string ) => ( {
			finalUrl: url,
			status: url === 'https://cdn.example/site.woff2' ? 200 : 404,
			// Typekit and other CDNs commonly use the legacy application/* MIME.
			headers: new Headers( { 'content-type': 'application/font-woff2' } ),
			body: Buffer.from( 'font' ),
		} ) );
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', fetchMedia );
		const page = new EventEmitter();
		store.observe( page as never );
		page.emit( 'response', {
			url: () => 'https://cdn.example/site.woff2', status: () => 200,
			headers: () => ( { 'content-type': 'application/font-woff2' } ),
			body: async () => Buffer.from( 'font' ),
			request: () => ( { resourceType: () => 'font', method: () => 'GET' } ),
		} );
		await store.settle( page as never );
		await store.captureDomDependencies( html, 'https://example.com/' );
		await store.flush();
		exportWebsiteCapture( {
			outputDir,
			sourceUrl: 'https://example.com/',
			platform: 'generic',
			summary: {},
			failures: [],
		} );

		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		const resourceManifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		const fontPath = resourceManifest.resources[ 'https://cdn.example/site.woff2' ].path.replace(
			/^resources\//,
			''
		);
		expect( fetchMedia ).not.toHaveBeenCalled();
		expect( diagnostics.resourceFailures ).toEqual( [] );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
		expect( resourceManifest.resources[ 'https://cdn.example/site.woff2' ].contentType ).toBe(
			'font/woff2'
		);
		expect( readFileSync( join( outputDir, 'website', fontPath ), 'utf8' ) ).toBe( 'font' );
	} );
	it( 'keeps a font over the common limit once a page renders with it', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-large-font-' ) ); dirs.push( outputDir );
		const body = Buffer.concat( [ Buffer.from( 'wOF2' ), Buffer.alloc( 10 * 1024 * 1024 ) ] );
		const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
		const page = new EventEmitter();
		store.observe( page as never );
		for ( const [ url, type, contentType ] of [ [ 'https://example.com/large.woff2', 'font', 'font/woff2' ], [ 'https://example.com/large.css', 'stylesheet', 'text/css' ] ] ) page.emit( 'response', {
			url: () => url, status: () => 200, headers: () => ( { 'content-type': contentType, 'content-length': String( body.length ) } ),
			body: async () => body, request: () => ( { resourceType: () => type, method: () => 'GET' } ),
		} );
		await store.settle( page as never );
		await store.flush();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		expect( Object.keys( manifest.resources ) ).toEqual( [ 'https://example.com/large.woff2' ] );
		// Every other resource kind keeps the common limit.
		expect( manifest.failures.map( ( failure: { url: string } ) => failure.url ) ).toEqual( [ 'https://example.com/large.css' ] );
	} );
	it( 'resolves escaped CSS URLs against their actual origin', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-css-escaped-resource-' ) ); dirs.push( outputDir );
		const fetchMedia = vi.fn( async ( url: string ) => ( { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'image/png' } ), body: Buffer.from( 'neutral-image' ) } ) );
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', fetchMedia );
		await store.captureDomDependencies( String.raw`<style>.hero{background:url(https\:\/\/cdn.example\/photo.png)}</style>`, 'https://example.com/article/' );
		await store.flush();
		expect( fetchMedia ).toHaveBeenCalledWith( 'https://cdn.example/photo.png', expect.any( Number ), expect.any( Number ) );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		expect( Object.keys( manifest.resources ) ).toEqual( [ 'https://cdn.example/photo.png' ] );
		expect( manifest.failures ).toEqual( [] );
	} );
	it( 'retains a zero-byte stylesheet as a valid source dependency', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-empty-css-' ) ); dirs.push( outputDir );
		const cssUrl = 'https://cdn.example/empty.css';
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', async url => ( { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/css' } ), body: Buffer.alloc( 0 ) } ) );
		await store.captureDomDependencies( `<link rel="stylesheet" href="${ cssUrl }">`, 'https://example.com/' ); await store.flush();
		const manifest = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
		expect( manifest.failures ).toEqual( [] );
		expect( readFileSync( join( outputDir, manifest.resources[ cssUrl ].path ) ).length ).toBe( 0 );
	} );
	it( 'records a zero-byte font response as a failed dependency', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-empty-font-' ) );
		dirs.push( outputDir );
		const fontUrl = 'https://fonts.example/font.woff2';
		const store = new CapturedResourceStore( outputDir, 'https://example.com/', async ( url ) => ( {
			finalUrl: url,
			status: 200,
			headers: new Headers( { 'content-type': 'font/woff2' } ),
			body: Buffer.alloc( 0 ),
		} ) );

		const page = new EventEmitter();
		store.observe( page as never );
		page.emit( 'response', {
			url: () => fontUrl, status: () => 200,
			headers: () => ( { 'content-type': 'font/woff2' } ),
			body: async () => Buffer.alloc( 0 ),
			request: () => ( { resourceType: () => 'font', method: () => 'GET' } ),
		} );
		await store.settle( page as never );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		// A 200 with no bytes must not be stored as a usable resource: that would
		// report a clean capture for a font that renders as nothing.
		expect( manifest.resources[ fontUrl ] ).toBeUndefined();
		expect( manifest.failures ).toContainEqual(
			expect.objectContaining( { url: fontUrl, error: expect.stringContaining( 'empty' ) } )
		);
	} );

	describe( 'video/audio resource limits', () => {
		it( 'captures video far larger than the old flat 10 MB per-resource cap, and shrinks the per-resource ceiling as the aggregate budget is consumed', async () => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-video-budget-' ) );
			dirs.push( outputDir );
			mkdirSync( join( outputDir, 'html' ) );
			mkdirSync( join( outputDir, 'screenshots' ) );
			const sourceUrl = 'https://example.com/';
			const videoA = 'https://example.com/media/a.mp4';
			const videoB = 'https://example.com/media/b.mp4';
			const videoC = 'https://example.com/media/c.mp4';
			const html = `<html><body>
				<video id="a" src="/media/a.mp4"></video>
				<video id="b" src="/media/b.mp4"></video>
				<video id="c" src="/media/c.mp4"></video>
			</body></html>`;
			writeFileSync( join( outputDir, 'html', 'homepage.html' ), html );
			writeFileSync(
				join( outputDir, 'screenshots', 'manifest.json' ),
				JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/homepage.html' } } } )
			);

			// A and B are each already bigger than the OLD flat 10 MB cap that used
			// to reject every video. C's DECLARED size (60 MB) fits comfortably
			// under the wide video ceiling (100 MB) on its own — it is only
			// rejected because, by the time it is captured, A and B have already
			// consumed 200 MB of the run's 256 MB aggregate budget, leaving 56 MB.
			const declaredSizes: Record< string, number > = {
				[ videoA ]: MAX_CAPTURED_VIDEO_RESOURCE_BYTES,
				[ videoB ]: MAX_CAPTURED_VIDEO_RESOURCE_BYTES,
				[ videoC ]: 60 * 1024 * 1024,
			};
			// Mirrors safeFetch's own contract (enforced for real in production —
			// see safe-fetch.ts's Content-Length precheck and streamed byte
			// counter): it never returns more bytes than the `maxBytes` it was
			// asked to enforce.
			const fetchMedia = vi.fn( async ( url: string, maxBytes: number ) => {
				const size = declaredSizes[ url ];
				if ( size === undefined ) {
					return { finalUrl: url, status: 404, headers: new Headers(), body: Buffer.alloc( 0 ) };
				}
				if ( size > maxBytes ) {
					throw new Error( `response body exceeds max ${ maxBytes } bytes (streamed)` );
				}
				return {
					finalUrl: url,
					status: 200,
					headers: new Headers( { 'content-type': 'video/mp4' } ),
					// Distinct bytes per video: identical bodies are stored and counted once.
					body: Buffer.alloc( size, url ),
				};
			} );
			const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );

			// Sequential, not concurrent — DOM_RESOURCE_CONCURRENCY would otherwise
			// let all three race for budget in the same batch, making which one(s)
			// get rejected nondeterministic.
			await store.captureDomDependencies( `<video src="${ videoA }"></video>`, sourceUrl );
			await store.captureDomDependencies( `<video src="${ videoB }"></video>`, sourceUrl );
			await store.captureDomDependencies( `<video src="${ videoC }"></video>`, sourceUrl );
			await store.flush();

			const maxBytesByUrl = new Map(
				fetchMedia.mock.calls.map( ( [ url, maxBytes ] ) => [ url, maxBytes ] )
			);
			// The run starts with the full 256 MB free, so A and B each get the
			// full 100 MB video ceiling — far above the old flat 10 MB cap.
			expect( maxBytesByUrl.get( videoA ) ).toBe( MAX_CAPTURED_VIDEO_RESOURCE_BYTES );
			expect( maxBytesByUrl.get( videoB ) ).toBe( MAX_CAPTURED_VIDEO_RESOURCE_BYTES );
			// C's ceiling is bounded by what's LEFT of the media share of the
			// aggregate budget (256 - 32 reserved - 100 - 100 = 24 MB), not the
			// flat 100 MB video ceiling — the per-resource limit cooperates with
			// the aggregate cap instead of racing past it.
			expect( maxBytesByUrl.get( videoC ) ).toBe(
				MAX_CAPTURED_MEDIA_TOTAL_BYTES - 2 * MAX_CAPTURED_VIDEO_RESOURCE_BYTES
			);

			const manifest = JSON.parse(
				readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
			);
			// A and B — each far bigger than the old flat 10 MB cap — are captured.
			expect( manifest.resources[ videoA ] ).toMatchObject( { contentType: 'video/mp4' } );
			expect( manifest.resources[ videoB ] ).toMatchObject( { contentType: 'video/mp4' } );
			expect( statSync( join( outputDir, manifest.resources[ videoA ].path ) ).size ).toBe(
				MAX_CAPTURED_VIDEO_RESOURCE_BYTES
			);
			// C genuinely exceeds what's left of the run's budget: the aggregate
			// cap still cannot be exceeded, and the rejection is recorded, not
			// silent.
			expect( manifest.resources[ videoC ] ).toBeUndefined();
			expect( manifest.failures ).toContainEqual( expect.objectContaining( { url: videoC } ) );

			// The rejected video degrades the way PR #320 established: its
			// resolved source url survives as external evidence rather than an
			// emptied/broken attribute.
			// An export limit that admits them localizes the captured videos.
			exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [], limits: { maxFileBytes: MAX_CAPTURED_VIDEO_RESOURCE_BYTES } } );
			let $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
			expect( $( '#a' ).attr( 'src' ) ).toMatch( /^\// );
			expect( $( '#b' ).attr( 'src' ) ).toMatch( /^\// );
			expect( $( '#c' ).attr( 'src' ) ).toBe( videoC );

			// The default limit is the importer's 50 MiB per-file intake limit: the
			// 100 MiB videos stay captured evidence, unresolved in the export like C.
			exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
			$ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
			expect( [ $( '#a' ).attr( 'src' ), $( '#b' ).attr( 'src' ), $( '#c' ).attr( 'src' ) ] ).toEqual( [ videoA, videoB, videoC ] );
			const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
			expect( receipt.discoveryDiagnostics.filter( ( row: { code: string } ) => row.code === 'asset_exceeds_file_limit' ).map( ( row: { url: string; metrics: unknown } ) => [ row.url, row.metrics ] ) ).toEqual( [
				[ videoA, { bytes: MAX_CAPTURED_VIDEO_RESOURCE_BYTES, limit: 50 * 1024 * 1024 } ],
				[ videoB, { bytes: MAX_CAPTURED_VIDEO_RESOURCE_BYTES, limit: 50 * 1024 * 1024 } ],
			] );
		} );

		it( 'keeps capturing stylesheets and fonts after media exhausts its share of the budget', async () => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-render-critical-reserve-' ) );
			dirs.push( outputDir );
			const sourceUrl = 'https://example.com/';
			const videos = [ 'a', 'b', 'c' ].map( ( name ) => `https://example.com/media/${ name }.mp4` );
			const stylesheet = 'https://example.com/styles/site.css';
			const font = 'https://example.com/fonts/body.woff2';
			const image = 'https://example.com/media/late.png';
			// Two full videos plus one that fills the rest of the media share.
			const sizes: Record< string, number > = {
				[ videos[ 0 ] ]: MAX_CAPTURED_VIDEO_RESOURCE_BYTES,
				[ videos[ 1 ] ]: MAX_CAPTURED_VIDEO_RESOURCE_BYTES,
				[ videos[ 2 ] ]: MAX_CAPTURED_MEDIA_TOTAL_BYTES - 2 * MAX_CAPTURED_VIDEO_RESOURCE_BYTES,
				[ font ]: 50_000,
				[ image ]: 1024,
			};
			const types: Record< string, string > = { [ font ]: 'font/woff2', [ image ]: 'image/png' };
			const fetchMedia = vi.fn( async ( url: string, maxBytes: number ) => {
				const size = sizes[ url ];
				if ( size > maxBytes ) throw new Error( `response body exceeds max ${ maxBytes } bytes` );
				return {
					finalUrl: url,
					status: 200,
					headers: new Headers( { 'content-type': types[ url ] ?? 'video/mp4' } ),
					body: Buffer.alloc( size, url ),
				};
			} );
			const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
			for ( const video of videos )
				await store.captureDomDependencies( `<video src="${ video }"></video>`, sourceUrl );

			const page = new EventEmitter();
			store.observe( page as never );
			const css = Buffer.alloc( 94_412, 'a' );
			page.emit( 'response', {
				url: () => stylesheet,
				status: () => 200,
				headers: () => ( { 'content-type': 'text/css', 'content-length': String( css.length ) } ),
				body: vi.fn().mockResolvedValue( css ),
				request: () => ( { resourceType: () => 'stylesheet', method: () => 'GET' } ),
			} );
			await store.settle( page as never );
			await store.captureDomDependencies( `<link rel="preload" as="font" href="${ font }">`, sourceUrl );
			await store.captureDomDependencies( `<img src="${ image }">`, sourceUrl );
			await store.flush();

			const manifest = JSON.parse(
				readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
			);
			for ( const video of videos ) expect( manifest.resources[ video ] ).toBeDefined();
			expect( manifest.resources[ stylesheet ] ).toMatchObject( { contentType: 'text/css' } );
			expect( manifest.resources[ font ] ).toMatchObject( { contentType: 'font/woff2' } );
			expect( manifest.resources[ image ] ).toBeUndefined();
			expect( manifest.failures ).toEqual( [
				{ url: image, error: expect.stringContaining( 'exceeds max' ) },
			] );
			expect( MAX_CAPTURED_MEDIA_TOTAL_BYTES ).toBe(
				MAX_CAPTURED_RESOURCE_TOTAL_BYTES - MAX_CAPTURED_RENDER_CRITICAL_RESERVED_BYTES
			);
		} );

		it( 'rejects a resource beyond the aggregate budget even if a misbehaving fetch ignores its assigned ceiling', async () => {
			// Defense in depth: `resourceByteCeiling` bounds what a resource is
			// ASKED for, but `reserveBytes` is the backstop that still catches an
			// aggregate overrun if a fetch (real or, here, a test double) ever
			// returns more than it was asked for.
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-video-overrun-' ) );
			dirs.push( outputDir );
			const url = 'https://example.com/media/big.mp4';
			const store = new CapturedResourceStore( outputDir, 'https://example.com/', async () => ( {
				finalUrl: url,
				status: 200,
				headers: new Headers( { 'content-type': 'video/mp4' } ),
				body: Buffer.alloc( MAX_CAPTURED_RESOURCE_TOTAL_BYTES + 1024 ),
			} ) );

			await store.captureDomDependencies( `<video src="${ url }"></video>`, 'https://example.com/' );
			await store.flush();

			const manifest = JSON.parse(
				readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
			);
			expect( manifest.resources[ url ] ).toBeUndefined();
			expect( manifest.failures ).toContainEqual( {
				url,
				error: `captured resource bytes exceed aggregate max ${ MAX_CAPTURED_RESOURCE_TOTAL_BYTES }`,
			} );
		} );

		it( 'scales the resource body read timeout with the declared size, and still terminates', async () => {
			vi.useFakeTimers();
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-' ) );
			dirs.push( outputDir );
			const page = new EventEmitter();
			const store = new CapturedResourceStore( outputDir, 'https://example.com/' );
			store.observe( page as never );
			// 30 MB at the assumed 2 MB/s floor throughput scales to a 15s
			// deadline — longer than the flat 10s a small resource keeps (covered
			// by the unrelated "does not settle" case above), shorter than the
			// 90s hard ceiling.
			const declaredBytes = 30 * 1024 * 1024;
			page.emit( 'response', {
				url: () => 'https://example.com/videos/pending.mp4',
				status: () => 200,
				headers: () => ( {
					'content-type': 'video/mp4',
					'content-length': String( declaredBytes ),
				} ),
				body: vi.fn( () => new Promise< Buffer >( () => {} ) ),
				// A JS video player streaming through fetch()/XHR rather than a
				// <video> element — resourceType 'fetch', not 'media' — is exactly
				// the case whose Content-Type (not resourceType) must decide the
				// scaled ceiling.
				request: () => ( { resourceType: () => 'fetch' } ),
			} );

			const settled = store.settle( page as never );
			await vi.advanceTimersByTimeAsync( 15_000 );
			await settled;
			await store.flush();

			const manifest = JSON.parse(
				readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
			);
			expect( manifest.resources ).toEqual( {} );
			expect( manifest.failures ).toEqual( [
				{
					url: 'https://example.com/videos/pending.mp4',
					error: 'resource body timed out after 15000ms',
				},
			] );
		} );
	} );

	describe( 'resourceTimeoutMs', () => {
		it( 'floors small/unknown sizes at the flat default', () => {
			expect( resourceTimeoutMs( Number.NaN ) ).toBe( CAPTURED_RESOURCE_TIMEOUT_MS );
			expect( resourceTimeoutMs( 0 ) ).toBe( CAPTURED_RESOURCE_TIMEOUT_MS );
			// The existing 10 MB image/font/script cap resolves to exactly the
			// previous flat 10s timeout at the assumed 2 MB/s floor throughput —
			// default behaviour for those types is unchanged by this scaling.
			expect( resourceTimeoutMs( 10 * 1024 * 1024 ) ).toBe( CAPTURED_RESOURCE_TIMEOUT_MS );
		} );

		it( 'scales up for a larger expected size', () => {
			expect( resourceTimeoutMs( 30 * 1024 * 1024 ) ).toBe( 15_000 );
			expect( resourceTimeoutMs( MAX_CAPTURED_VIDEO_RESOURCE_BYTES ) ).toBe( 50_000 );
		} );

		it( 'never exceeds the hard ceiling regardless of size', () => {
			expect( resourceTimeoutMs( 10 * 1024 * 1024 * 1024 ) ).toBe(
				CAPTURED_RESOURCE_TIMEOUT_CEILING_MS
			);
		} );
	} );

	it( 'stores and counts identical bytes once, whatever url they arrive under', async () => {
		const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resource-dedupe-' ) );
		dirs.push( outputDir );
		const sourceUrl = 'https://example.com/';
		// A CDN answering a size variant with the original's exact bytes.
		const original = 'https://cdn.example/media/clip.mp4';
		const variant = 'https://cdn.example/media/clip.mp4?format=2500w';
		const other = 'https://cdn.example/media/other.mp4';
		const sameBytes = Buffer.alloc( MAX_CAPTURED_VIDEO_RESOURCE_BYTES );
		const bodies: Record< string, Buffer > = {
			[ original ]: sameBytes,
			[ variant ]: sameBytes,
			// Fits in what is left only if the duplicate was not counted again.
			[ other ]: Buffer.alloc(
				MAX_CAPTURED_RESOURCE_TOTAL_BYTES - 2 * MAX_CAPTURED_VIDEO_RESOURCE_BYTES + 1,
				1
			),
		};
		const store = new CapturedResourceStore( outputDir, sourceUrl, async ( url, maxBytes ) => {
			if ( bodies[ url ].length > maxBytes )
				throw new Error( `response body exceeds max ${ maxBytes } bytes (streamed)` );
			return {
				finalUrl: url,
				status: 200,
				headers: new Headers( { 'content-type': 'video/mp4' } ),
				body: bodies[ url ],
			};
		} );

		for ( const url of [ original, variant, other ] )
			await store.captureDomDependencies( `<video src="${ url }"></video>`, sourceUrl );
		await store.flush();

		const manifest = JSON.parse(
			readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
		);
		expect( manifest.failures ).toEqual( [] );
		expect( manifest.resources[ variant ].path ).toBe( manifest.resources[ original ].path );
		expect( manifest.resources[ other ] ).toBeDefined();
		const storedMedia = readdirSync( join( outputDir, 'resources' ), { recursive: true } ).filter(
			( file ) => String( file ).endsWith( '.mp4' )
		);
		expect( storedMedia ).toHaveLength( 2 );
	} );
} );

describe.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )(
	'resources in a real browser',
	() => {
		it( 'replays deferred browser images without claiming portable media ownership', async ( { serve, newPage } ) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-deferred-replay-' ) );
			dirs.push( outputDir );
			let imageRequests = 0;
			const { server } = await serve( ( req, res ) => {
				if ( req.url === '/image.svg' ) {
					imageRequests++;
					res.setHeader( 'content-type', 'image/svg+xml' );
					res.setHeader( 'cache-control', 'public, max-age=3600' );
					return res.end( '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>' );
				}
				res.setHeader( 'content-type', 'text/html' );
				res.end( '<!doctype html><img src="/image.svg#icon">' );
			} );
			const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
			const store = new CapturedResourceStore( outputDir, origin );
			const page = await newPage();
			await installResourceReplay( page, store );
			store.observe( page );
			const observer = await newPage();
			await shareResourceReplay( page, observer );
			const lookup = vi.spyOn( store, 'getReplayableResponse' );
			try {
				await page.goto( origin );
				// Wait for scratch-cache writes without settling (which materializes media).
				await Promise.all( ( store as any ).pageCaptures.get( page ) );
				expect( imageRequests ).toBe( 1 );
				expect( store.has( `${ origin }/image.svg#icon` ) ).toBe( false );
				lookup.mockClear();
				await page.goto( `${ origin }/second` );
				await Promise.all( ( store as any ).pageCaptures.get( page ) );
				expect( imageRequests ).toBe( 1 );
				const imageLookup = lookup.mock.calls.findIndex( ( [ , type ] ) => type === 'image' );
				expect( imageLookup ).toBeGreaterThanOrEqual( 0 );
				expect( lookup.mock.results[ imageLookup ]?.value ).toBeDefined();
				const outcomes: string[] = [];
				store.getReplayableResponse( `${ origin }/image.svg#icon`, 'image', {}, outcome => outcomes.push( outcome ) );
				expect( outcomes ).toEqual( [ 'hit' ] );
				// A sharing page replays scripts, styles and fonts, but proves images itself.
				await observer.goto( origin );
				expect( imageRequests ).toBe( 2 );
			} finally {
				await store.settle( page );
				await store.flush();
			}
		} );

		it.for( [ 'text/html; charset=utf-8', 'application/json', 'font/woff2' ] )( 'stores the original bytes of a font served as %s', async ( type, { serve, newPage } ) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-font-bytes-' ) );
			dirs.push( outputDir );
			const font = readFileSync( new URL( '../../../test/fixtures/resource-assets/roboto-latin-400-normal.woff2', import.meta.url ) );
			const { server } = await serve( ( req, res ) => {
				res.setHeader( 'content-type', req.url === '/' ? 'text/html' : type );
				res.end( req.url === '/' ? '<style>@font-face{font-family:Served;src:url(/l/font?kit=1)}</style><h1 style="font-family:Served">Title</h1>' : font );
			} );
			const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
			const store = new CapturedResourceStore( outputDir, origin, async url => {
				const response = await fetch( url );
				return { status: response.status, headers: response.headers, body: Buffer.from( await response.arrayBuffer() ) } as never;
			} );
			const page = await newPage();
			store.observe( page );
			await page.goto( origin );
			await page.evaluate( () => document.fonts.ready );
			await store.settle( page );
			await store.flush();
			const { resources } = JSON.parse( readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' ) );
			expect( readFileSync( join( outputDir, resources[ `${ origin }/l/font?kit=1` ].path ) ).equals( font ) ).toBe( true );
		} );

		it( 'probes each responsive image once per capture and keeps every rendition', async ({ serve, newPage, browser }) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-srcset-probe-' ) );
			dirs.push( outputDir );
			const png = Buffer.from( 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64' );
			const imageHeaders: { userAgent?: string; accept?: string }[] = [];
			const { server } = await serve(( req, res ) => {
				if ( req.url?.endsWith( '.png' ) ) {
					imageHeaders.push( { userAgent: req.headers['user-agent'], accept: req.headers.accept } );
					res.setHeader( 'content-type', 'image/png' );
					res.setHeader( 'cache-control', 'max-age=3600' );
					return res.end( png );
				}
				// Route two repeats both images under other capture attributes. The
				// picture without a candidate list swaps its placeholder only once revealed.
				const second = req.url === '/second';
				res.setHeader( 'content-type', 'text/html' );
				res.end( `<!doctype html><meta name="viewport" content="width=device-width"><img style="width:400px" src="../small.png" srcset="../small.png 400w,../large.png 1200w" sizes="100vw" data-node="${ second ? 2 : 1 }"><div style="height:3000px"></div><picture><img style="width:200px" src="/blur.png" data-node="${ second ? 4 : 3 }"></picture><img style="width:10px" src="" srcset="" alt="unset"><script>new IntersectionObserver( entries => { for ( const entry of entries ) if ( entry.isIntersecting ) entry.target.src = '/full.png'; } ).observe( document.querySelector( 'picture img' ) );</script>` );
			});

			const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;

			const contextOptions = { userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 srcset-probe-test', viewport: { width: 1440, height: 900 } };
			const traffic = { sourceUrl: `${ origin }/` };
			const context = await createSourceContext( browser, contextOptions, traffic );
			const page = await context.newPage();
			const newContext = vi.spyOn( browser, 'newContext' );
			try {
				const store = new CapturedResourceStore( outputDir, `${ origin }/` );
				const probes = [];
				for ( const route of [ '/', '/second' ] ) {
					await page.goto( `${ origin }${ route }` );
					const before = newContext.mock.calls.length;
					await store.captureSelectedSrcsets( page, contextOptions, traffic );
					probes.push( newContext.mock.calls.length - before );
				}
				// The second route has no unseen image and opens no probe; an unset
				// source stays unset rather than naming its page.
				expect( probes[ 0 ] ).toBeGreaterThan( 0 );
				expect( probes[ 1 ] ).toBe( 0 );
				// The native image Accept can equal ours: the distinctive source UA
				// proves fresh width contexts did not bypass the source identity path.
				expect( imageHeaders.length ).toBeGreaterThan( 0 );
				expect( imageHeaders.every( headers => headers.userAgent === contextOptions.userAgent && headers.accept === BROWSER_IMAGE_ACCEPT ) ).toBe( true );
				for ( const [ options ] of newContext.mock.calls ) {
					expect( options ).toMatchObject( { userAgent: contextOptions.userAgent, deviceScaleFactor: 1, serviceWorkers: 'block', storageState: { cookies: [], origins: [] } } );
				}
				await store.settle( page );
				await store.flush();
				const manifest = JSON.parse( readFileSync( join( outputDir, 'resources/manifest.json' ), 'utf8' ) );
				expect( Object.keys( manifest.resources ).filter( url => /\/(?:small|large|full)\.png$/.test( url ) ).sort() )
					.toEqual( [ `${ origin }/full.png`, `${ origin }/large.png`, `${ origin }/small.png` ].sort() );
			} finally {
				newContext.mockRestore();
				await context.close();
			}
		}, 30_000 );

		it( 'keeps the live text advance when HTTPS CSS imports a blocked HTTP font stylesheet', async ({ newPage }) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-mixed-browser-' ) );
			dirs.push( outputDir );
			const sourceUrl = 'https://mixed-content.example/';
			const imported = 'http://insecure.example/font.css';
			const font = 'http://insecure.example/font.woff2';
			const html = '<!doctype html><link rel="stylesheet" href="/style.css"><span>Sculptures</span>';
			const css = `@import "${ imported }";span{font:32px Mixed,serif}`;
			const fetchMedia = vi.fn( async ( url: string ) => ( {
				finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/css' } ),
				body: Buffer.from( url === imported ? `@font-face{font-family:Mixed;src:url(${ font })}` : css ),
			} ) );

			{
				const page = await newPage();
				const store = new CapturedResourceStore( outputDir, sourceUrl, fetchMedia );
				store.observe( page );
				const insecureRequests: string[] = [];
				await page.route( '**/*', route => {
					const url = route.request().url();
					if ( url.startsWith( 'http:' ) ) insecureRequests.push( url );
					return route.fulfill( { contentType: url === sourceUrl ? 'text/html' : 'text/css', body: url === sourceUrl ? html : url === imported ? `@font-face{font-family:Mixed;src:url(${ font })}` : css } );
				} );
				await page.goto( sourceUrl, { waitUntil: 'networkidle' } );
				const advance = () => page.locator( 'span' ).evaluate( element => element.getBoundingClientRect().width );
				const liveAdvance = await advance();
				expect( await page.evaluate( () => document.fonts.size ) ).toBe( 0 );
				expect( insecureRequests ).toEqual( [] );
				await store.settle( page );
				await store.captureDomDependencies( html, sourceUrl );
				await store.flush();
				expect( fetchMedia ).not.toHaveBeenCalled();
				mkdirSync( join( outputDir, 'html' ) );
				mkdirSync( join( outputDir, 'screenshots' ) );
				writeFileSync( join( outputDir, 'html/home.html' ), html );
				writeFileSync( join( outputDir, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
				exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [] } );
				await page.unroute( '**/*' );
				await page.route( '**/*', route => {
					const path = new URL( route.request().url() ).pathname;
					return route.fulfill( { contentType: path === '/' ? 'text/html' : 'text/css', body: readFileSync( join( outputDir, 'website', path === '/' ? 'index.html' : path ) ) } );
				} );
				// HTTP preview would load an accidentally retained HTTP import.
				await page.goto( 'http://portable.example/', { waitUntil: 'networkidle' } );
				expect( await advance() ).toBe( liveAdvance );
				expect( await page.evaluate( () => document.fonts.size ) ).toBe( 0 );
			}
		}, 30_000 );
		it( 'does not save POST, sendBeacon or fetch-POST replies as resources but keeps GET data', async ({ serve, newPage }) => {
			const outputDir = mkdtempSync( join( tmpdir(), 'liberation-resources-beacon-' ) );
			dirs.push( outputDir );
			const { server } = await serve(( req, res ) => {
				if ( req.url === '/' ) {
					res.setHeader( 'content-type', 'text/html' );
					res.end(
						`<!doctype html><title>t</title><script>
						fetch('/data/items.json').then(r => r.json());
						fetch('/__beacon/trackevents', { method: 'POST', body: '{"e":1}' });
						navigator.sendBeacon('/analytics/collect', '{"e":2}');
						fetch('/analytics/ping', { method: 'PUT', body: 'x' });
						</script>`
					);
				} else if ( req.url === '/data/items.json' ) {
					res.setHeader( 'content-type', 'application/json' );
					res.end( '{"items":[1]}' );
				} else {
					res.setHeader( 'content-type', 'application/json' );
					res.end( '{"accepted":true}' );
				}
			});

			const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;

			{
				const page = await newPage();
				const store = new CapturedResourceStore( outputDir, `${ origin }/` );
				store.observe( page );
				await page.goto( `${ origin }/`, { waitUntil: 'networkidle' } );
				await page.waitForTimeout( 300 );
				await store.settle( page );
				await store.flush();
				const manifest = JSON.parse(
					readFileSync( join( outputDir, 'resources', 'manifest.json' ), 'utf8' )
				);
				expect( Object.keys( manifest.resources ) ).toEqual( [ `${ origin }/data/items.json` ] );
				expect( manifest.failures ).toEqual( [] );
				expect( existsSync( join( outputDir, 'resources', '__beacon' ) ) ).toBe( false );
				expect( existsSync( join( outputDir, 'resources', 'analytics' ) ) ).toBe( false );
			}
		}, 30_000 );
	}
);
