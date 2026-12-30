import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { readResolvedPage } from './site-includes.js';

it( 'preserves broken image rendering without retrying renditions denied to the source browser', () => {
	const outputDir = mkdtempSync( join( tmpdir(), 'source-denied-export-' ) );
	try {
		const sourceUrl = 'https://example-bakery.test/';
		const rendition = ( size: string ) => `https://static.wixstatic.com/media/sample.png/v1/crop/x_4,y_8,w_600,h_400/fill/${ size },q_80/sample.png`;
		const small = rendition( 'w_150,h_100' );
		const large = rendition( 'w_300,h_200' );
		const downloadOnly = 'https://cdn.example/other.png';
		const record = ( path: string, data: unknown ) => writeFileSync( join( outputDir, path ), JSON.stringify( data ) );
		for ( const dir of [ 'html', 'screenshots', 'resources' ] ) mkdirSync( join( outputDir, dir ) );
		writeFileSync( join( outputDir, 'html/home.html' ), `<main><h1>Our menu</h1><img src="${ small }" srcset="${ small } 1x, ${ large } 2x" width="150" height="100" alt="Pastry selection"><img src="${ downloadOnly }" alt="Bread"></main>` );
		record( 'screenshots/manifest.json', { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } );
		record( 'resources/manifest.json', { version: 1, resources: {}, failures: [ small, large ].map( url => ( { url, error: 'HTTP 403' } ) ) } );
		record( 'media-stubs.json', { version: 1, stubs: Object.fromEntries( [ small, large, downloadOnly ].map( url => [ url, { status: 'error', attempts: 1, error: 'Error: HTTP 403' } ] ) ) } );
		record( 'image-assets.json', { version: 1, images: [ { kind: 'image', destination_owner: 'media-library', source_urls: [ small, large ], references: [], resolved_original: large, original: null, error: 'Error: HTTP 403' } ] } );

		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'wix', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const html = readResolvedPage( website, join( website, 'index.html' ) );
		const $ = load( html );
		const image = $( 'img[alt="Pastry selection"]' );
		expect( image.attr( 'src' ) ).toBe( 'data:image/gif;base64,AA==' );
		expect( image.attr( 'width' ) ).toBe( '150' );
		expect( image.attr( 'height' ) ).toBe( '100' );
		expect( html ).not.toContain( small );
		expect( html ).not.toContain( large );
		expect( $( 'img[alt="Bread"]' ).attr( 'src' ) ).toBe( downloadOnly );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedMedia ).toContainEqual( { url: small, error: 'Error: HTTP 403' } );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
} );
