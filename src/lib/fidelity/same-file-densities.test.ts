import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { observePage } from './check.js';
import { singleDensityPerFile } from './same-file-densities.js';

it.each( [
	[ '/a.webp, /a.webp 3x', 1, '/a.webp' ],
	[ '/a.webp, /a.webp 3x', 3, '/a.webp 3x' ],
	[ '/a.webp 1x, /a.webp 2x, /b.webp 3x', 4, '/a.webp 2x, /b.webp 3x' ],
	[ '/a.webp 1x, /b.webp 2x', 1, '/a.webp 1x, /b.webp 2x' ],
	[ '/a.webp 400w, /a.webp 800w', 1, '/a.webp 400w, /a.webp 800w' ],
] )( 'keeps one density per file in %s at %dx', ( srcset, screenDensity, expected ) => {
	expect( singleDensityPerFile( srcset, screenDensity ) ).toBe( expected );
} );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'measures one size for a file listed at two densities, however often it loads', async ( { serve, newPage } ) => {
	const file = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><rect width="600" height="300" fill="teal"/></svg>';
	const { origin } = await serve( ( request, response ) => {
		const isImage = request.url!.endsWith( '.svg' );
		response.setHeader( 'content-type', isImage ? 'image/svg+xml' : 'text/html' );
		response.end( isImage ? file : '<p>Gallery</p><picture><source srcset="/a.svg, /a.svg 3x"><img src="/b.svg" alt="photo"></picture>' );
	} );
	const page = await newPage( { viewport: { width: 1440, height: 900 } } );
	const widths: number[] = [];
	for ( let visit = 0; visit < 4; visit++ ) {
		const observation = await observePage( page, `${ origin }/`, 1440, 0, origin );
		widths.push( observation.images[ 0 ]!.width );
	}
	expect( widths ).toEqual( [ 600, 600, 600, 600 ] );
}, 60_000 );
