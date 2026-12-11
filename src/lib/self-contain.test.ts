import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect } from 'vitest';
import { it } from '../../test/browser.js';
import {
	isRemoteAssetUrl,
	selfContainWebsite,
	stripRemoteAssetRequests,
	stripRemoteCssUrls,
} from './self-contain.js';

describe( 'self-contain', () => {
	it( 'removes an uncaptured compact import instead of leaving a remote font host', () => {
		expect( stripRemoteCssUrls( '@import"https://fonts.example.net/css?family=Serif" screen and (min-width: 768px);' ) )
			.toBe( '@import "about:blank";' );
	} );
	it( 'treats absolute and protocol-relative hosts as remote, local paths as not', () => {
		expect( isRemoteAssetUrl( 'https://siteassets.example.com/app.js' ) ).toBe( true );
		expect( isRemoteAssetUrl( '//cdn.example/font.woff2' ) ).toBe( true );
		expect( isRemoteAssetUrl( '/media/hero.png' ) ).toBe( false );
		expect( isRemoteAssetUrl( 'assets/site.css' ) ).toBe( false );
		expect( isRemoteAssetUrl( 'data:image/gif;base64,xx' ) ).toBe( false );
	} );

	it( 'drops leftover remote asset requests and keeps editorial links', () => {
		const html = stripRemoteAssetRequests(
			[
				'<html><head>',
				'<link rel="canonical" href="https://example.com/">',
				'<link rel="preconnect" href="https://siteassets.example.com">',
				'<link rel="dns-prefetch" href="//cdn.example">',
				'<link rel="compression-dictionary" href="https://ads.example/pagead/managed/dict/gpt">',
				'<link rel="preload" as="script" href="https://cdn.example/app.js">',
				'<link rel="stylesheet" href="https://uncaptured.example/theme.css">',
				'<link rel="stylesheet" href="/assets/css/site.css">',
				'<style>.x{background:url("//cdn.example/bg.jpg")}</style>',
				'</head><body>',
				'<a href="https://external.example/about">About</a>',
				'<img src="https://cdn.example/hero.jpg">',
				'<img src="/media/kept.png" srcset="https://cdn.example/wide.jpg 1600w, /media/kept.png 800w">',
				'</body></html>',
			].join( '' )
		);
		expect( html ).not.toContain( 'siteassets.example.com' );
		expect( html ).not.toContain( 'uncaptured.example' );
		expect( html ).not.toContain( 'cdn.example' );
		expect( html ).not.toContain( 'ads.example' );
		expect( html ).toContain( 'href="https://example.com/"' );
		expect( html ).toContain( 'href="https://external.example/about"' );
		expect( html ).toContain( 'href="/assets/css/site.css"' );
		expect( html ).toContain( 'src="/media/kept.png"' );
		expect( html ).toContain( 'srcset="/media/kept.png 800w"' );
		expect( html ).toContain( 'data:image/gif;base64,' );
		expect( html ).toContain( 'about:blank' );
	} );

	it( 'keeps a remote video/source/audio src instead of stripping it', () => {
		const html = stripRemoteAssetRequests(
			[
				'<video src="https://cdn.example/clip.mp4" poster="https://cdn.example/clip.jpg" preload="none"></video>',
				'<video><source src="https://cdn.example/clip.webm" type="video/webm"></video>',
				'<audio src="https://cdn.example/track.mp3"></audio>',
			].join( '' )
		);
		expect( html ).toContain( 'src="https://cdn.example/clip.mp4"' );
		expect( html ).toContain( 'src="https://cdn.example/clip.webm"' );
		expect( html ).toContain( 'src="https://cdn.example/track.mp3"' );
		// A leftover remote `poster` reaching this pass is the capture-export
		// fallback stub having been bypassed (an edge case, not the normal
		// path) — self-contain's existing "drop it" behavior for a stray
		// remote poster is unchanged; only `src` on media elements is exempt.
		expect( html ).not.toContain( 'https://cdn.example/clip.jpg' );
	} );

	it( 'drops 1x1 gif placeholders from srcset so the browser cannot pick them', () => {
		const html = stripRemoteAssetRequests(
			'<img width="2660" src="/files/hero.png" srcset="/media/hero-2660.png 2660w, data:image/gif;base64, R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs= 1536w, /media/hero-2048.png 2048w"><source srcset="R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=">'
		);
		expect( html ).not.toMatch( /srcset="[^"]*data:image\/gif/ );
		expect( html ).not.toContain( 'srcset="R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="' );
		expect( html ).toContain( 'srcset="/media/hero-2660.png 2660w, /media/hero-2048.png 2048w"' );
		expect( html ).toContain( 'src="/files/hero.png"' );
	} );

	it( 'preserves local srcset URLs with transform commas, escaped spaces, and apostrophes', () => {
		const url = "/external/v1/crop/x_59,y_0,w_3152,h_3152/fill/w_200,h_200/Happy%20Women's%20Day.jpg";
		const html = stripRemoteAssetRequests( `<img srcset="${ url } 1x">` );
		expect( html ).toContain( `srcset="${ url } 1x"` );
		// Literal whitespace starts descriptors in HTML; it is not part of a URL.
		expect( stripRemoteAssetRequests( `<img srcset="${ url.replaceAll( '%20', ' ' ) } 1x">` ) ).not.toContain( 'srcset=' );
	} );

	it( 'filters remote srcset candidates without corrupting local comma paths', () => {
		const url = "/external/v1/crop/x_59,y_0,w_3152,h_3152/fill/w_200,h_200/Happy%20Women's%20Day.jpg";
		const html = stripRemoteAssetRequests(
			`<img srcset="https://cdn.example/remote.jpg 2x, ${ url } 1x">`
		);
		expect( html ).not.toContain( 'cdn.example' );
		expect( html ).toContain( `srcset="${ url.replaceAll( ' ', '%20' ) } 1x"` );
	} );

	it( 'keeps a descriptorless picture rendition with commas loadable at every breakpoint', async ({ newPage }) => {

		{
			const gif = Buffer.from( 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', 'base64' );
			const renditions = [ 390, 768, 1440 ].map( ( width ) => `/media/photo/:/rs=w:${ width },h:240.gif` );
			const html = stripRemoteAssetRequests(
				`<picture><source media="(min-width: 1200px)" srcset="${ renditions[ 2 ] }"><source media="(min-width: 600px)" srcset="${ renditions[ 1 ] }"><img src="${ renditions[ 0 ] }"></picture>`
			);
			for ( const [ width, expected ] of [ [ 390, renditions[ 0 ] ], [ 768, renditions[ 1 ] ], [ 1440, renditions[ 2 ] ] ] as const ) {
				const page = await newPage( { viewport: { width, height: 900 } } );
				await page.route( 'http://portable.test/**', ( route ) => {
					const pathname = new URL( route.request().url() ).pathname;
					if ( pathname === '/' ) return route.fulfill( { contentType: 'text/html', body: html } );
					if ( renditions.includes( pathname ) ) return route.fulfill( { contentType: 'image/gif', body: gif } );
					return route.fulfill( { status: 404, body: 'missing rendition' } );
				} );
				await page.goto( 'http://portable.test/' );
				await page.locator( 'picture img' ).evaluate( ( image: HTMLImageElement ) => image.decode().catch( () => undefined ) );
				const image = await page.locator( 'picture img' ).evaluate( ( node: HTMLImageElement ) => ( { pathname: new URL( node.currentSrc ).pathname, width: node.naturalWidth } ) );
				expect( image ).toEqual( { pathname: expected, width: 1 } );
				await page.close();
			}
		}
	} );

	it( 'drops a sourceMappingURL comment pointing at a non-local origin, keeping a local one', () => {
		expect(
			stripRemoteCssUrls(
				'.a{color:red}/*# sourceMappingURL=https://static.parastorage.com/main.css.map */'
			)
		).toBe( '.a{color:red}' );
		expect(
			stripRemoteCssUrls( '.a{color:red}/*# sourceMappingURL=/external/main.css.map */' )
		).toBe( '.a{color:red}/*# sourceMappingURL=/external/main.css.map */' );
	} );

	it( 'strips remote sourceMappingURL comments out of inlined style blocks', () => {
		const html = stripRemoteAssetRequests(
			'<style>.a{color:red}/*# sourceMappingURL=https://static.parastorage.com/main.css.map */</style>'
		);
		expect( html ).not.toContain( 'sourceMappingURL' );
		expect( html ).not.toContain( 'static.parastorage.com' );
	} );

	it( 'drops data-url and data-href provenance attributes that name a remote origin', () => {
		const html = stripRemoteAssetRequests(
			'<style data-href="https://static.parastorage.com/dist/main.css" data-url="https://static.parastorage.com/dist/main.css">.a{color:red}</style><div data-href="/local/path">kept</div>'
		);
		expect( html ).not.toContain( 'static.parastorage.com' );
		expect( html ).toContain( 'data-href="/local/path"' );
	} );

	it( 'neutralizes leftover remote CSS urls without touching local ones', () => {
		expect(
			stripRemoteCssUrls(
				'.a{background:url("https://cdn.example/a.jpg")}.b{background:url("/media/b.jpg")}'
			)
		).toBe(
			'.a{background:url("about:blank")}.b{background:url("/media/b.jpg")}'
		);
	} );

	it.each( [ [ 'woff2', 'woff2' ], [ 'woff', 'woff' ], [ 'ttf', 'truetype' ], [ 'otf', 'opentype' ] ] )(
		'aligns local font format hints with the verified .%s extension', ( extension, format ) => {
			expect( stripRemoteCssUrls( `@font-face{src:url("/media/brand.${ extension }") format('stale')}` ) )
				.toBe( `@font-face{src:url("/media/brand.${ extension }") format("${ format }")}` );
		}
	);

	it( 'omits empty @font-face src sentinels so later woff/ttf sources remain usable', () => {
		expect(
			stripRemoteCssUrls(
				'@font-face{font-family:"icon";src:url("https://cdn.example/icon.eot");src:url("https://cdn.example/icon.eot?#iefix") format("embedded-opentype"),url("/fonts/icon.woff") format("woff"),url("/fonts/icon.ttf") format("truetype")}.hero{background:url("https://cdn.example/missing.jpg")}'
			)
		).toBe(
			'@font-face{font-family:"icon";src:url("/fonts/icon.woff") format("woff"),url("/fonts/icon.ttf") format("truetype")}.hero{background:url("about:blank")}'
		);
	} );

	it( 'still recognizes the legacy empty data URL sentinel emitted by earlier captures', () => {
		// Emission moved to about:blank, but the legacy sentinel still arrives inside
		// source stylesheets, so recognition must keep matching both forms.
		expect(
			stripRemoteCssUrls(
				'@font-face{font-family:"icon";src:url("about:blank");src:url("about:blank#iefix") format("embedded-opentype"),url("/fonts/icon.woff") format("woff")}'
			)
		).toBe( '@font-face{font-family:"icon";src:url("/fonts/icon.woff") format("woff")}' );
	} );

	it( 'keeps a face whose source failed on the source declared and failing', () => {
		// Without src the browser drops the face and paints Brand 400 synthesized
		// bold for weight 600; the source's failed 600 face paints Arial.
		expect(
			stripRemoteCssUrls(
				'@font-face{font-family:Brand;font-weight:400;src:url("/media/brand-400.woff2") format("woff2")}@font-face{font-family:Brand;font-weight:600;src:url(about:blank#source-failed) format("woff2")}'
			)
		).toBe(
			'@font-face{font-family:Brand;font-weight:400;src:url("/media/brand-400.woff2") format("woff2")}@font-face{font-family:Brand;font-weight:600;src:url("about:blank")}'
		);
	} );

	it( 'fails a face whose effective last src failed even when an overridden src survives', () => {
		expect(
			stripRemoteCssUrls( '@font-face{font-family:Brand;src:url("/media/brand.woff");src:url("about:blank#source-failed") format("woff2")}' )
		).toBe( '@font-face{font-family:Brand;src:url("/media/brand.woff");src:url("about:blank")}' );
	} );

	it( 'still drops the src of a face capture never fetched', () => {
		// An unused weight or family is not part of the copy (#1370).
		expect( stripRemoteCssUrls( '@font-face{font-family:Unused;src:url("about:blank") format("woff2")}' ) )
			.toBe( '@font-face{font-family:Unused}' );
		expect( stripRemoteCssUrls( '@font-face{font-family:Brand;src:url("about:blank#source-failed");src:url("/media/brand.woff2")}' ) )
			.toBe( '@font-face{font-family:Brand;src:url("/media/brand.woff2")}' );
	} );

	it( 'drops injected empty @font-face src sentinels including #iefix fragments', () => {
		expect(
			stripRemoteCssUrls(
				'@font-face{font-family:"icon";src:url(data:application/octet-stream;base64,);src:url(data:application/octet-stream;base64,#iefix) format("embedded-opentype"),url("/fonts/icon.woff") format("woff"),url("/fonts/icon.ttf") format("truetype")}'
			)
		).toBe(
			'@font-face{font-family:"icon";src:url("/fonts/icon.woff") format("woff"),url("/fonts/icon.ttf") format("truetype")}'
		);
	} );

	it( 'rewrites leftover remotes already written into a website tree', () => {
		const websiteDir = mkdtempSync( join( tmpdir(), 'liberation-self-contain-' ) );
		mkdirSync( join( websiteDir, 'assets', 'css' ), { recursive: true } );
		writeFileSync(
			join( websiteDir, 'index.html' ),
			'<link rel="preconnect" href="https://runtime.example"><a href="https://other.example/x">x</a>'
		);
		writeFileSync(
			join( websiteDir, 'assets', 'css', 'site.css' ),
			'.x{background:url("https://runtime.example/x.png")}'
		);
		selfContainWebsite( websiteDir );
		const html = readFileSync( join( websiteDir, 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'runtime.example' );
		expect( html ).toContain( 'href="https://other.example/x"' );
		expect( readFileSync( join( websiteDir, 'assets', 'css', 'site.css' ), 'utf8' ) ).not.toContain(
			'runtime.example'
		);
	} );
} );
