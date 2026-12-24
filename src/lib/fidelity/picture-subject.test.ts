// src/lib/fidelity/picture-subject.test.ts
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { hashImageSources } from './page-facts.js';
import { identifiedImages, observedImages, type Box, type MeasuredImage } from './measure-decisions.js';
import { matchRenderedImages, scoreViewport, type RenderedImage, type LayoutObservation } from './score.js';
import { checkImageGeometry } from './rendered-contract-checks.js';

const SIDE = 200;

describe( 'picture subject identity', () => {
	it( 'pairs product shots whose renditions pad the product differently, and nothing else', async ( { newPage } ) => {
		const page = await newPage();
		// Each product is drawn once on a transparent 500x500 file, as a store
		// serves it, and once on a wider file with less margin above and below.
		const files = await page.evaluate( () => {
			const draw = ( width: number, height: number, scale: number, product: number, type: string ) => {
				const canvas = Object.assign( document.createElement( 'canvas' ), { width, height } ), context = canvas.getContext( '2d' )!;
				context.translate( width / 2, height / 2 );
				context.scale( scale, scale );
				const rect = ( color: string, x: number, y: number, w: number, h: number ) => { context.fillStyle = color; context.fillRect( x, y, w, h ); };
				if ( product === 0 ) { rect( '#c33', -90, -110, 180, 220 ); rect( '#fd6', -60, -80, 120, 60 ); rect( '#222', -60, 40, 60, 40 ); }
				if ( product === 1 ) { rect( '#268', -150, -60, 300, 120 ); rect( '#111', -150, -60, 90, 120 ); rect( '#cde', 40, -30, 80, 60 ); }
				if ( product === 2 ) { rect( '#484', -70, -120, 140, 240 ); rect( '#dfd', -70, 20, 140, 60 ); rect( '#020', -20, -120, 90, 60 ); }
				return canvas.toDataURL( type );
			};
			const all = ( width: number, height: number, scale: number, type: string ) => [ 0, 1, 2 ].map( product => draw( width, height, scale, product, type ) );
			return { source: all( 500, 500, 1, 'image/webp' ), copy: all( 300, 250, 0.6, 'image/png' ), small: all( 300, 250, 0.4, 'image/png' ) };
		} );
		const facts = async ( urls: string[] ) => page.evaluate( hashImageSources, urls.map( src => ( { src, regions: [] as Box[] } ) ) );
		const observed = async ( urls: string[], size: [ number, number ], names: string[] ): Promise< RenderedImage[] > => {
			const hashes = await facts( urls );
			const images = urls.map( ( _, index ) => {
				const box = { x: index * 250, y: 0, width: SIDE, height: SIDE };
				return { ...box, key: `https://example.com/${ names[ index ] }.png`, role: '', decoded: true, inViewport: true, srcsets: [],
					region: { x: 0, y: 0, width: 1, height: 1 }, picture: { width: size[ 0 ], height: size[ 1 ], content: box, objectFit: 'contain', objectPosition: '50% 50%' } };
			} );
			return observedImages( identifiedImages( images, images.map( image => image.key ), hashes ) as MeasuredImage[] );
		};
		// The second product's source file is named after the third, and the copy names files by product.
		const source = await observed( files.source, [ 500, 500 ], [ 'camera-1', 'tall-box', 'camera-3' ] );
		const names = [ 'red-box', 'wide-box', 'tall-box' ];
		const copy = await observed( files.copy, [ 300, 250 ], names );
		const at = ( images: RenderedImage[] ): LayoutObservation => ( { viewport: 1440, title: '', textChars: 0, widestImage: SIDE, images, docWidth: 1440,
			overflow: false, externalHosts: [], hashTargets: [], internalRoutes: [], dialogs: [] } );
		const order = ( images: RenderedImage[] ) => matchRenderedImages( source, images ).map( pair => [ source.indexOf( pair.source ), images.indexOf( pair.candidate ) ] ).sort();

		expect( source.map( image => image.contentHash ) ).not.toEqual( copy.map( image => image.contentHash ) );
		expect( order( copy ) ).toEqual( [ [ 0, 0 ], [ 1, 1 ], [ 2, 2 ] ] );
		expect( checkImageGeometry( at( source ), at( copy ) ) ).toEqual( {} );

		// Swapped cards: the pictures still pair, in the wrong places.
		const swapped = await observed( [ files.copy[ 1 ], files.copy[ 0 ], files.copy[ 2 ] ], [ 300, 250 ], [ names[ 1 ], names[ 0 ], names[ 2 ] ] );
		expect( checkImageGeometry( at( source ), at( swapped ) ).failures?.[ 0 ] ).toContain( 'geometry differs' );

		// Another product's picture on the first two cards.
		const wrong = await observed( [ files.copy[ 2 ], files.copy[ 2 ], files.copy[ 2 ] ], [ 300, 250 ], [ 'red-box', 'wide-box', 'third' ] );
		expect( scoreViewport( at( source ), at( wrong ) ).failures.join() ).toContain( 'images 2 of 3 missing' );

		// The right products drawn a third smaller in the same boxes.
		const shrunk = await observed( files.small, [ 300, 250 ], [ 'red-box', 'wide-box', 'third' ] );
		expect( checkImageGeometry( at( source ), at( shrunk ) ).failures?.join() ).toContain( 'picture drawn at another size or place inside 3 matched' );

		// The right products in boxes of the wrong size are reported as such, not as missing.
		const narrow = copy.map( image => ( { ...image, width: SIDE / 2, height: SIDE / 2, subject: image.subject && { ...image.subject,
			x: image.subject.x / 2, y: image.subject.y / 2, width: image.subject.width / 2, height: image.subject.height / 2 } } ) );
		expect( checkImageGeometry( at( source ), at( narrow ) ).failures?.[ 0 ] ).toContain( 'image geometry differs for 3 matched' );

		// Images that are not there.
		expect( scoreViewport( at( source ), at( copy.slice( 0, 1 ) ) ).failures.join() ).toContain( 'images 2 of 3 missing' );
	} );
} );
