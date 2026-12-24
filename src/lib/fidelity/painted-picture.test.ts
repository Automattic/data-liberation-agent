// src/lib/fidelity/painted-picture.test.ts
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { hashImageSources } from './page-facts.js';
import { paintedRegion, perceptualHash } from './measure-decisions.js';

describe( 'painted picture identity', () => {
	it( 'hashes a CSS-cropped original like the rendition a server cropped', async ( { newPage } ) => {
		const page = await newPage();
		const { original, rendition } = await page.evaluate( () => {
			const canvas = Object.assign( document.createElement( 'canvas' ), { width: 1500, height: 1000 } ), context = canvas.getContext( '2d' )!;
			// A smooth, uneven scene, with detail near the edges that a crop removes.
			for ( let y = 0; y < 1000; y += 10 ) for ( let x = 0; x < 1500; x += 10 ) {
				context.fillStyle = `hsl(${ x / 5 } 60% ${ 50 + 35 * Math.sin( x / 170 ) * Math.cos( y / 90 ) + ( ( x + y ) % 20 ? 5 : -5 ) }%)`;
				context.fillRect( x, y, 10, 10 );
			}
			const small = Object.assign( document.createElement( 'canvas' ), { width: 300, height: 100 } ), scaled = small.getContext( '2d' )!;
			scaled.imageSmoothingQuality = 'high';
			scaled.drawImage( canvas, 0, 250, 1500, 500, 0, 0, 300, 100 );
			return { original: canvas.toDataURL( 'image/png' ), rendition: small.toDataURL( 'image/jpeg', 0.8 ) };
		} );
		const content = { x: 0, y: 0, width: 300, height: 100 }, fit = { content, objectFit: 'cover', objectPosition: '50% 50%' };
		const facts = await page.evaluate( hashImageSources, [
			{ src: original, regions: [ paintedRegion( content, { width: 1500, height: 1000, ...fit } )! ] },
			{ src: rendition, regions: [ paintedRegion( content, { width: 300, height: 100, ...fit } )! ] },
		] );
		const bits = ( left: string, right: string ) => [ ...left ].reduce( ( sum, digit, index ) => sum + ( parseInt( digit, 16 ) ^ parseInt( right[ index ], 16 ) ).toString( 2 ).replace( /0/g, '' ).length, 0 );
		const [ painted, file ] = [ facts.map( fact => perceptualHash( fact!.regionGrays![ 0 ] ) ), facts.map( fact => perceptualHash( fact!.grays! ) ) ];
		expect( bits( painted[ 0 ], painted[ 1 ] ) ).toBeLessThanOrEqual( 2 );
		expect( bits( file[ 0 ], file[ 1 ] ) ).toBeGreaterThan( 8 );
	} );
} );
