import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { imageSize } from 'image-size';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { exportFixture } from '../../../test/export-fixture.js';
import { exportWebsiteCapture } from '../../lib/capture-export.js';
import { MediaStubStore } from '../../lib/resume-state/index.js';
import { capture as wix } from './capture.js';

// A Wix container background is served as a crop sized to the capture box;
// canonicalization names the original's whole frame instead (#2488). The
// frame is one more request, and when it fails, is throttled or comes back
// empty, export used to hand every such image whatever other rendition of the
// media family it had: here both backgrounds got one crop, the desktop
// banner's at the phone box or the reverse. Each keeps its own crop instead.
describe( 'Wix background fill frames', () => {
	const uri = 'c837a6_0123456789abcdef0123456789abcdef~mv2.png';
	const crop = ( width: number, height: number ) => `https://static.wixstatic.com/media/${ uri }/v1/fill/w_${ width },h_${ height },fp_0.50_0.50,q_90,enc_auto/hero.png`;
	const frame = `https://static.wixstatic.com/media/${ uri }/v1/fill/w_1920,h_1280,fp_0.50_0.50,q_90/hero.avif`;
	const info = ( container: string ) => JSON.stringify( { containerId: container, displayMode: 'fill', isSEOBot: false, imageData: { width: 1920, height: 1280, uri, name: 'hero.png', displayMode: 'fill', quality: {}, focalPoint: { x: 50, y: 50 } } } ).replace( /"/g, '&quot;' );
	const background = ( container: string, src: string ) =>
		`<wow-image id="bgImg_${ container }" data-image-info="${ info( container ) }"><img alt="hero" style="object-fit: cover;width: 100%;height: 100%" src="${ src }"></wow-image>`;
	const png = ( width: number, height: number, shade: number ) => {
		const image = new PNG( { width, height } );
		image.data.fill( shade );
		return PNG.sync.write( image );
	};

	function exportAbout( frameAcquired: boolean ) {
		const fixture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = fixture.build();
		const stubs = MediaStubStore.load( outputDir );
		const images: unknown[] = [];
		const acquired = ( url: string, name: string, width: number, height: number, shade: number ) => {
			const bytes = png( width, height, shade );
			const localPath = join( outputDir, 'media', name );
			fixture.file( join( 'media', name ), bytes );
			stubs.markSuccess( url, localPath );
			images.push( { kind: 'image', source_urls: [ url ], references: [], resolved_original: url, local_path: localPath,
				original: { source_url: url, content_type: 'image/png', width, height, sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) } } );
		};
		acquired( crop( 1395, 517 ), 'hero-banner.png', 1395, 517, 40 );
		acquired( crop( 738, 658 ), 'hero-phone.png', 738, 658, 80 );
		if ( frameAcquired ) acquired( frame, 'hero-frame.png', 1920, 1280, 120 );
		else {
			stubs.markFailure( frame, 'HTTP 503' );
			images.push( { kind: 'image', source_urls: [ frame ], references: [], resolved_original: frame, original: null, error: 'HTTP 503' } );
		}
		stubs.flush();
		fixture.json( 'image-assets.json', { version: 1, images } );
		// As capture serialized the page: each background holds the crop served for its box.
		fixture.page( '/', `<!doctype html><html><head><title>About</title></head><body><main><h1>About</h1>${ background( 'comp-banner', crop( 1395, 517 ) ) }${ background( 'comp-phone', crop( 738, 658 ) ) }</main></body></html>` );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'wix', summary: {}, failures: [], canonicalizeHtml: html => wix.canonicalizeHtml!( html ) } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		const shipped = ( container: string ) => {
			const src = $( `#bgImg_${ container } img` ).attr( 'src' ) ?? '';
			const path = join( outputDir, 'website', src.replace( /^\//, '' ) );
			return src.startsWith( '/media/' ) ? imageSize( readFileSync( path ) ) : { src };
		};
		return { html, banner: shipped( 'comp-banner' ), phone: shipped( 'comp-phone' ) };
	}

	it( 'keeps each captured crop when the whole frame is not acquired', () => {
		const { html, banner, phone } = exportAbout( false );
		expect( banner ).toMatchObject( { width: 1395, height: 517 } );
		expect( phone ).toMatchObject( { width: 738, height: 658 } );
		expect( html ).not.toContain( 'data-blocks-engine-capture-fallback-src' );
	} );

	it( 'ships the whole frame once its bytes are verified', () => {
		const { html, banner, phone } = exportAbout( true );
		expect( banner ).toMatchObject( { width: 1920, height: 1280 } );
		expect( phone ).toMatchObject( { width: 1920, height: 1280 } );
		expect( html ).not.toContain( 'data-blocks-engine-capture-fallback-src' );
	} );
} );
