import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { crc32, deflateSync } from 'node:zlib';
import * as cheerio from 'cheerio';
import { expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { TRANSPARENT_IMAGE_DATA_URL } from './portable-assets.js';

function png( size: number, seed: number ): Buffer {
	const chunk = ( type: string, data: Buffer ) => {
		const length = Buffer.alloc( 4 );
		length.writeUInt32BE( data.length );
		const body = Buffer.concat( [ Buffer.from( type ), data ] );
		const crc = Buffer.alloc( 4 );
		crc.writeUInt32BE( crc32( body ) );
		return Buffer.concat( [ length, body, crc ] );
	};
	const header = Buffer.alloc( 13 );
	header.writeUInt32BE( size, 0 );
	header.writeUInt32BE( size, 4 );
	header[ 8 ] = 8;
	header[ 9 ] = 2;
	const rows: Buffer[] = [];
	for ( let y = 0; y < size; y++ ) rows.push( Buffer.from( [ 0, ...Array.from( { length: size * 3 }, ( _, x ) => ( x * 31 + y * 17 + seed ) & 255 ) ] ) );
	return Buffer.concat( [ Buffer.from( '89504e470d0a1a0a', 'hex' ), chunk( 'IHDR', header ), chunk( 'IDAT', deflateSync( Buffer.concat( rows ), { level: 0 } ) ), chunk( 'IEND', Buffer.alloc( 0 ) ) ] );
}

it( 'writes each distinct inline data: image once as a content-addressed media file and rewrites every reference', () => {
	const directory = mkdtempSync( join( tmpdir(), 'inline-image-export-' ) );
	try {
		for ( const folder of [ 'html', 'screenshots', 'resources' ] ) mkdirSync( join( directory, folder ) );
		const source = 'https://example.test/';
		const photo = png( 48, 1 );
		const icon = png( 2, 2 );
		const photoUrl = `data:image/png;base64,${ photo.toString( 'base64' ) }`;
		const iconUrl = `data:image/png;base64,${ icon.toString( 'base64' ) }`;
		const sheet = 'https://example.test/site.css';
		writeFileSync( join( directory, 'resources/site.css' ), `.sheet{background:url("${ photoUrl }")}` );
		writeFileSync( join( directory, 'resources/manifest.json' ), JSON.stringify( { version: 1, failures: [], resources: { [ sheet ]: { path: 'resources/site.css', contentType: 'text/css' } } } ) );
		writeFileSync( join( directory, 'html/home.html' ), `<html><head><link rel="stylesheet" href="${ sheet }"><style>.hero{background-image:url(${ photoUrl })}</style></head><body><main>
			<img id="a" src="${ photoUrl }" alt="a"><img id="b" src="${ photoUrl }" alt="b">
			<picture><source srcset="${ photoUrl } 1x"><img id="c" src="${ photoUrl }" alt="c"></picture>
			<div class="hero" style="background-image: url('${ photoUrl }')">Hero</div>
			<img id="placeholder" src="${ TRANSPARENT_IMAGE_DATA_URL }" alt=""><img id="icon" src="${ iconUrl }" alt="">
		</main></body></html>` );
		writeFileSync( join( directory, 'screenshots/manifest.json' ), JSON.stringify( { version: 1, entries: { [ source ]: { slug: 'home', html: 'html/home.html' } } } ) );
		exportWebsiteCapture( { outputDir: directory, sourceUrl: source, platform: 'generic', summary: {}, failures: [] } );

		const website = join( directory, 'website' );
		const html = readFileSync( join( website, 'index.html' ), 'utf8' );
		const media = readdirSync( join( website, 'media' ) );
		expect( media ).toHaveLength( 1 );
		const [ file ] = media;
		expect( file ).toMatch( /^inline-[0-9a-f]{16}\.png$/ );
		expect( readFileSync( join( website, 'media', file ) ) ).toEqual( photo );
		const $ = cheerio.load( html );
		for ( const id of [ 'a', 'b', 'c' ] ) expect( $( `#${ id }` ).attr( 'src' ) ).toBe( `/media/${ file }` );
		expect( $( 'source' ).attr( 'srcset' ) ).toBe( `/media/${ file } 1x` );
		expect( $( '.hero' ).attr( 'style' ) ).toContain( `url('/media/${ file }')` );
		const stylesheets = [ html, ...readdirSync( website, { recursive: true, encoding: 'utf8' } ).filter( path => path.endsWith( '.css' ) ).map( path => readFileSync( join( website, path ), 'utf8' ) ) ].join( '\n' );
		expect( stylesheets ).toContain( `.hero{background-image:url(/media/${ file })}` );
		expect( stylesheets ).toContain( `.sheet{background:url("/media/${ file }")}` );
		expect( stylesheets ).not.toContain( photo.toString( 'base64' ).slice( 0, 64 ) );
		// The placeholder family and payloads under the inline floor stay inline.
		expect( $( '#placeholder' ).attr( 'src' ) ).toBe( TRANSPARENT_IMAGE_DATA_URL );
		expect( $( '#icon' ).attr( 'src' ) ).toBe( iconUrl );
		expect( Buffer.byteLength( html ) ).toBeLessThan( photo.length );
	} finally { rmSync( directory, { recursive: true, force: true } ); }
} );
