import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';

import { PNG } from 'pngjs';
import { observePage } from './check.js';
import { checkImageGeometry } from './rendered-contract-checks.js';
import {
	matchRenderedImages,
	missingOnlyUnread,
	normalizeImageKey,
	scoreReport,
	scoreViewport,
	type LayoutObservation,
	type RenderedImage,
} from './score.js';

const at = ( viewport: number, extra: Partial< LayoutObservation > = {} ): LayoutObservation => ( {
	viewport,
	title: 'Home',
	textChars: 336,
	widestImage: viewport,
	images: [],
	docWidth: viewport,
	overflow: false,
	externalHosts: [],
	hashTargets: [],
	internalRoutes: [],
	dialogs: [],
	...extra,
} );

const img = ( key: string, x: number, y: number, width: number, height: number ): RenderedImage => ( {
	key,
	x,
	y,
	width,
	height,
} );

describe( 'scoreViewport', () => {
	it( 'fails visible decode regressions but not equally undecoded source images', () => {
		const image = { ...img( 'card.png', 10, 10, 100, 100 ), decoded: false };
		const copy = at( 390, { images: [ image ] } );
		expect( scoreViewport( copy, copy ).pass ).toBe( true );
		for ( const decoded of [ true, undefined ] ) {
			expect( scoreViewport( at( 390, { images: [ { ...image, decoded } ] } ), copy ).failures )
				.toContain( 'images 1 visible image(s) pending or failed decoding' );
		}
		const belowFold = at( 390, { images: [ { ...image, y: 1200, inViewport: false } ] } );
		expect( scoreViewport( at( 390, { images: [ { ...image, decoded: true } ] } ), belowFold ).pass ).toBe( true );
	} );

	it( 'passes when the copy matches the source at an unsampled width', () => {
		const score = scoreViewport( at( 1600 ), at( 1600 ) );
		expect( score.pass ).toBe( true );
		expect( score.failures ).toEqual( [] );
	} );

	it( 'fails when the copy is frozen at the capture width', () => {
		// The Roeeby freeze: source is 1600, copy stuck at 1440.
		const score = scoreViewport( at( 1600 ), at( 1600, { widestImage: 1440 } ) );
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /widest image 1440px !== source 1600px/ );
	} );

	it( 'fails when the copy overflows and the source does not', () => {
		const score = scoreViewport(
			at( 900, { docWidth: 900 } ),
			at( 900, { docWidth: 980, overflow: true } )
		);
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /horizontal overflow/ );
	} );

	it( 'allows overflow only when the source also overflows', () => {
		const score = scoreViewport(
			at( 390, { docWidth: 980, overflow: true, widestImage: 980 } ),
			at( 390, { docWidth: 980, overflow: true, widestImage: 980 } )
		);
		expect( score.pass ).toBe( true );
	} );

	it.each( [
		{
			name: 'a fragment the source resolves is lost on the copy',
			source: [ { fragment: 'team', resolved: true, targets: 1, rendered: true } ],
			copy: [ { fragment: 'team', resolved: false, targets: 0, rendered: true } ],
			fails: true,
		},
		{
			name: 'the copy renders a dead link the source lacks',
			source: [],
			copy: [ { fragment: 'team', resolved: false, targets: 0, rendered: true } ],
			fails: true,
		},
		{
			name: 'an older observation without rendered counts as rendered',
			source: [],
			copy: [ { fragment: 'team', resolved: false, targets: 0 } ],
			fails: true,
		},
		{
			name: 'the source carries the same dead link',
			source: [ { fragment: 'team', resolved: false, targets: 0, rendered: true } ],
			copy: [ { fragment: 'team', resolved: false, targets: 0, rendered: true } ],
			fails: false,
		},
		{
			name: 'the dead copy link is not rendered',
			source: [],
			copy: [ { fragment: 'team', resolved: false, targets: 0, rendered: false } ],
			fails: false,
		},
	] )( 'scores unresolved same-page anchors against the source: $name', ( { source, copy, fails } ) => {
		const score = scoreViewport( at( 1440, { hashTargets: source } ), at( 1440, { hashTargets: copy } ) );
		expect( score.pass ).toBe( ! fails );
		if ( fails ) expect( score.failures[ 0 ] ).toMatch( /same-page anchor\(s\) missing: #team/ );
	} );

	it.each( [
		{ name: 'a tab for the same panel replaces a tab link', tab: true, tabPanels: [ 'team' ], fails: false },
		{ name: 'an older observation cannot tell a tab link from another link', tab: undefined, tabPanels: [ 'team' ], fails: false },
		{ name: 'the tab or its panel is gone', tab: true, tabPanels: [ 'other' ], fails: true },
		{ name: 'an ordinary link to a panel is lost while its tab remains', tab: false, tabPanels: [ 'team' ], fails: true },
	] )( 'scores a missing same-page link against the tabs of the copy: $name', ( { tab, tabPanels, fails } ) => {
		const score = scoreViewport(
			at( 1440, { hashTargets: [ { fragment: 'team', resolved: true, targets: 1, tab } ] } ),
			at( 1440, { tabPanels } )
		);
		expect( score.failures ).toEqual( fails ? [ 'nav 1 same-page anchor(s) missing: #team' ] : [] );
	} );

	it( 'fails when a hash resolves in the copy but to more places than the source', () => {
		const score = scoreViewport(
			at( 1440, { hashTargets: [ { fragment: 'about', resolved: true, targets: 1 } ] } ),
			at( 1440, { hashTargets: [ { fragment: 'about', resolved: true, targets: 2 } ] } )
		);
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /more than one target: #about/ );
	} );

	it( 'accepts a duplicate the source ships too', () => {
		const score = scoreViewport(
			at( 1440, { hashTargets: [ { fragment: 'about', resolved: true, targets: 2 } ] } ),
			at( 1440, { hashTargets: [ { fragment: 'about', resolved: true, targets: 2 } ] } )
		);
		expect( score.pass ).toBe( true );
	} );

	it( 'fails when the source hash worked and the copy dropped it', () => {
		const score = scoreViewport(
			at( 1440, { hashTargets: [ { fragment: 'features', resolved: true, targets: 1 } ] } ),
			at( 1440 )
		);
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /#features/ );
	} );

	it( 'fails when an internal path 404s in the copy', () => {
		const score = scoreViewport( at( 1440 ), at( 1440, { internalRoutes: [ { path: '/about/', status: 404, redirects: 0, outcome: 'http-error' } ] } ) );
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /\/about\// );
	} );

	it( 'treats overlapping dialog labels as the same trigger', () => {
		const score = scoreViewport(
			at( 390, { dialogs: [ { label: 'Open Menu', opened: true } ] } ),
			at( 390, { dialogs: [ { label: 'Open Menu Close Menu', opened: true } ] } )
		);
		expect( score.pass ).toBe( true );
	} );

	it( 'fails when a source dialog does not open in the copy', () => {
		const score = scoreViewport(
			at( 1440, { dialogs: [ { label: 'Menu', opened: true } ] } ),
			at( 1440, { dialogs: [ { label: 'Menu', opened: false } ] } )
		);
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /Menu/ );
	} );

	it( 'fails when the copy still talks to the source CDN', () => {
		const score = scoreViewport(
			at( 1440 ),
			at( 1440, { externalHosts: [ 'siteassets.parastorage.com' ] } )
		);
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /parastorage/ );
	} );

	it( 'fails on text or title drift', () => {
		expect( scoreViewport( at( 1440 ), at( 1440, { textChars: 300 } ) ).pass ).toBe( false );
		expect( scoreViewport( at( 1440 ), at( 1440, { title: 'Other' } ) ).pass ).toBe( false );
	} );

	it( 'reads text drawn with CSS like text in the page, unless older evidence never counted it', () => {
		const text = ( textChars: number, drawnTextChars?: number ) => at( 1440, { textChars, drawnTextChars } );
		expect( scoreViewport( text( 9, 0 ), text( 8, 1 ) ).pass ).toBe( true );
		expect( scoreViewport( text( 9, 0 ), text( 8, 0 ) ).pass ).toBe( false );
		expect( scoreViewport( text( 8 ), text( 8, 1 ) ).pass ).toBe( true );
	} );

	it.each( [
		{ name: 'empty source title, derived copy title', source: '', copy: 'About - Site', pass: true, note: true },
		{ name: 'whitespace-only source title', source: '  \n ', copy: 'About - Site', pass: true, note: true },
		{ name: 'both titles empty', source: '', copy: '', pass: true, note: false },
		{ name: 'non-empty titles that differ', source: 'A', copy: 'B', pass: false, note: false },
		{ name: 'non-empty source title, empty copy title', source: 'A', copy: '', pass: false, note: false },
	] )( 'title: $name', ( { source, copy, pass, note } ) => {
		const score = scoreViewport( at( 768, { title: source } ), at( 768, { title: copy } ) );
		expect( score.pass ).toBe( pass );
		expect( score.failures.some( failure => failure.startsWith( 'title ' ) ) ).toBe( ! pass );
		expect( score.notes.some( entry => entry.startsWith( 'title ' ) ) ).toBe( note );
	} );

	it( 'tolerates one pixel of image rounding', () => {
		expect( scoreViewport( at( 1440, { widestImage: 1440 } ), at( 1440, { widestImage: 1441 } ) ).pass ).toBe(
			true
		);
	} );

	it( 'passes when the copy renders the same images as the source', () => {
		const images = [ img( 'hero.jpg', 0, 96, 1600, 600 ), img( 'team.jpg', 32, 900, 400, 300 ) ];
		const score = scoreViewport( at( 1600, { images } ), at( 1600, { images } ) );
		expect( score.pass ).toBe( true );
		expect( score.failures ).toEqual( [] );
	} );

	it( 'fails when the copy ships an empty slideshow, naming how many slides and where they sit', () => {
		// The Ummels regression: the copy kept the header banner (so the
		// widest-image check passed) but rendered the homepage slideshow with
		// zero slides, and compare passed at 1600/1728/390 because nothing
		// counted rendered images.
		const header = img( 'header.jpg', 0, 0, 1600, 96 );
		const slides = [
			img( 'dakkapel-slide.jpg', 0, 96, 1600, 600 ),
			img( 'goot-slide.jpg', 0, 96, 1600, 600 ),
			img( 'bedrijfsbus-slide.jpg', 0, 96, 1600, 600 ),
		];
		const score = scoreViewport(
			at( 1600, { images: [ header, ...slides ] } ),
			at( 1600, { images: [ header ] } )
		);
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /^images 3 of 4 missing/ );
		expect( score.failures[ 0 ] ).toContain( 'dakkapel-slide.jpg 1600x600 at (0,96)' );
	} );

	it( 'does not fail when the copy renders extra images', () => {
		const source = [ img( 'hero.jpg', 0, 0, 1600, 600 ) ];
		const copy = [
			img( 'hero.jpg', 0, 0, 1600, 600 ),
			img( 'wordpress-badge.png', 700, 2400, 200, 80 ),
		];
		const score = scoreViewport( at( 1600, { images: source } ), at( 1600, { images: copy } ) );
		expect( score.pass ).toBe( true );
		expect( score.notes ).toContain( 'images 1 extra in copy (not a failure)' );
	} );

	it( 'calls images missing unless unread files could account for them', () => {
		const read = ( image: RenderedImage ) => ( { ...image, assetHash: image.key, contentHash: null } );
		const unread = ( image: RenderedImage ) => ( { ...image, assetHash: null, contentHash: null, unread: true as const } );
		const source = [ 'a.jpg', 'b.jpg', 'c.jpg' ].map( ( key, index ) => img( key, 0, index * 300, 300, 200 ) );
		const renamed = source.map( image => ( { ...image, key: `media-${ image.key }` } ) );
		const count = ( left: RenderedImage[], right: RenderedImage[] ) => missingOnlyUnread( at( 390, { images: left } ), at( 390, { images: right } ) );
		expect( count( source.map( read ), renamed.map( unread ) ) ).toBe( 3 );
		expect( count( source.map( unread ), renamed.map( read ) ) ).toBe( 3 );
		// Read files that differ are missing, and so are images nothing stands in for.
		expect( count( source.map( read ), renamed.map( read ) ) ).toBe( 0 );
		expect( count( source.map( read ), renamed.slice( 0, 1 ).map( unread ) ) ).toBe( 0 );
		expect( count( source.map( unread ), [] ) ).toBe( 0 );
	} );

	it( 'tolerates one missing image for lazy-load or carousel drift', () => {
		const source = [ img( 'hero.jpg', 0, 0, 1600, 600 ), img( 'footer-badge.png', 640, 2400, 320, 120 ) ];
		const score = scoreViewport(
			at( 1600, { images: source } ),
			at( 1600, { images: source.slice( 0, 1 ) } )
		);
		expect( score.pass ).toBe( true );
		expect( score.notes ).toContain( 'images 1 missing within tolerance' );
	} );

	it( 'matches a gallery image whose loaded rendition differs by viewport', () => {
		// The wide observation loaded the large file. The copy kept the file
		// loaded at capture width, and still declares the large file as a
		// srcset rendition of that same image. One copy cannot cover two.
		const source = [
			{ ...img( 'item-large', 16, 420, 507, 285 ), role: 'hero' },
			{ ...img( 'item-large', 540, 420, 507, 285 ), role: 'detail' },
		];
		const copy = [
			{ ...img( 'item-small', 16, 420, 507, 285 ), role: 'hero', renditions: [ 'item-large' ] },
			{ ...img( 'item-small', 540, 420, 507, 285 ), role: 'detail', renditions: [ 'item-large' ] },
		];
		expect( matchRenderedImages( source, copy ) ).toHaveLength( 2 );
		const score = scoreViewport( at( 1728, { images: source } ), at( 1728, { images: copy } ) );
		expect( score.failures.find( ( failure ) => failure.startsWith( 'images ' ) ) ).toBeUndefined();
	} );

	it( 'does not let one declared rendition satisfy every source image that shares it', () => {
		const source = [
			img( 'item-large', 0, 100, 200, 120 ),
			img( 'item-large', 0, 400, 200, 120 ),
			img( 'item-large', 0, 700, 200, 120 ),
		];
		const copy = [ { ...img( 'item-small', 0, 100, 200, 120 ), renditions: [ 'item-large' ] } ];
		expect( matchRenderedImages( source, copy ) ).toHaveLength( 1 );
		expect( scoreViewport( at( 1728, { images: source } ), at( 1728, { images: copy } ) ).failures[ 0 ] ).toMatch(
			/^images 2 of 3 missing/
		);
	} );

	it( 'counts surplus same-named occurrences as missing', () => {
		const gallery = [ img( 'divider.jpg', 0, 800, 1600, 60 ), img( 'divider.jpg', 0, 1600, 1600, 60 ), img( 'divider.jpg', 0, 2400, 1600, 60 ) ];
		const score = scoreViewport( at( 1600, { images: gallery } ), at( 1600, { images: gallery.slice( 0, 1 ) } ) );
		expect( score.pass ).toBe( false );
		expect( score.failures[ 0 ] ).toMatch( /^images 2 of 3 missing/ );
	} );

	it( 'matches a renamed rendition whose perceptual hash differs by a resampling bit', () => {
		// The destination serves the original under an alt-derived name while the
		// source loaded a smaller rendition: no bytes or key are shared, and
		// downscaling different resolutions to 8x8 flips a near-mean bit.
		const source = [
			{ ...img( 'abc_photo-mv2', 14, 992, 700, 933 ), contentHash: '84020f9fbf0f3f3d', assetHash: 'rendition-a' },
			{ ...img( 'abc_wide-mv2', 727, 1938, 700, 467 ), contentHash: '0f07275f0f0f4303', assetHash: 'rendition-b' },
		];
		const copy: RenderedImage[] = [
			{ ...img( 'look', 14, 992, 700, 933 ), contentHash: '84020d9fbf0f3f3d', assetHash: 'original-a' },
			{ ...img( 'look', 727, 1938, 700, 467 ), contentHash: '0f07275f0f4f4303', assetHash: 'original-b' },
		];
		expect( matchRenderedImages( source, copy ).map( pair => copy.indexOf( pair.candidate ) ) ).toEqual( [ 0, 1 ] );
		expect( scoreViewport( at( 1440, { images: source } ), at( 1440, { images: copy } ) ).failures ).toEqual( [] );
	} );

	it( 'does not pair perceptually near images that are far or ambiguous', () => {
		const source = [ { ...img( 'a', 0, 0, 100, 100 ), contentHash: 'ffff0000ffff0000', assetHash: 's' } ];
		const far = { ...img( 'b', 0, 0, 100, 100 ), contentHash: 'ffff0000ffff00ff', assetHash: 'c' };
		expect( matchRenderedImages( source, [ far ] ) ).toEqual( [] );
		// One bit and two bits away are different pictures too close to tell apart.
		const near = { ...img( 'c', 0, 0, 100, 100 ), contentHash: 'ffff0000ffff0001', assetHash: 'd' };
		const rival = { ...img( 'd', 0, 0, 100, 100 ), contentHash: 'ffff0000ffff0003', assetHash: 'e' };
		expect( matchRenderedImages( source, [ near, rival ] ) ).toEqual( [] );
		expect( matchRenderedImages( source, [ near ] ) ).toHaveLength( 1 );
		// Nor is a copy image that two source pictures are about equally near.
		const between = { ...img( 'e', 0, 0, 100, 100 ), contentHash: 'ffff0000ffff0003', assetHash: 'f' };
		const neighbour = { ...img( 'g', 0, 0, 100, 100 ), contentHash: 'ffff0000ffff0007', assetHash: 't' };
		expect( matchRenderedImages( [ ...source, neighbour ], [ between ] ) ).toEqual( [] );
	} );

	it( 'matches a rendition with another crop by the part of the file it paints', () => {
		// The server cropped the source's file to its box; the copy crops the original in CSS.
		const source = [ { ...img( 'abc-mv2', 0, 0, 289, 162 ), contentHash: 'ffff0000ffff0000', assetHash: 's', paintedHash: '00ff00ff00ff00ff' } ];
		const original = { ...img( 'post', 0, 0, 289, 162 ), contentHash: '0f0f0f0f0f0f0f0f', assetHash: 'c', paintedHash: '00ff00ff00ff00fe' };
		const other = { ...img( 'other', 300, 0, 289, 162 ), contentHash: 'f0f0f0f0f0f0f0f0', assetHash: 'd', paintedHash: 'ff00ff00ff00ff00' };
		expect( matchRenderedImages( source, [ other, original ] ).map( pair => pair.candidate ) ).toEqual( [ original ] );
		expect( matchRenderedImages( source, [ { ...original, paintedHash: source[ 0 ].paintedHash } ] ) ).toHaveLength( 1 );
		expect( matchRenderedImages( source, [ other ] ) ).toEqual( [] );
		// Two different pictures about equally near stay unpaired.
		expect( matchRenderedImages( source, [ original, { ...other, paintedHash: '00ff00ff00ff00fc' } ] ) ).toEqual( [] );
		// Older evidence has no painted hash.
		expect( matchRenderedImages( source, [ { ...original, paintedHash: undefined } ] ) ).toEqual( [] );
	} );

	it( 'matches a picture the export saved under another upload\'s name', () => {
		// Two uploads with equal bytes are one file in the copy. The source drew a narrow crop of each.
		const source = [ img( 'first-mv2', 0, 0, 320, 480 ), img( 'second-mv2', 0, 500, 320, 960 ), img( 'second-mv2', 0, 1500, 320, 750 ) ];
		const copy: ReturnType< typeof img >[] = source.map( image => ( { ...image, key: 'first-mv2', mergedNames: [ 'first-mv2', 'second-mv2' ] } ) );
		expect( matchRenderedImages( source, copy ).map( pair => copy.indexOf( pair.candidate ) ) ).toEqual( [ 0, 1, 2 ] );
		// Still one copy image each, and a file with no such record is another picture.
		expect( matchRenderedImages( source, copy.slice( 0, 2 ) ) ).toHaveLength( 2 );
		expect( matchRenderedImages( source, copy.map( ( { mergedNames: _merged, ...image } ) => image ) ) ).toHaveLength( 1 );
	} );

	it( 'uses exact resource bytes to distinguish same-named images with colliding perceptual hashes', () => {
		const source = [
			{ ...img( 'image', 0, 100, 100, 100 ), contentHash: 'uniform', assetHash: 'first' },
			{ ...img( 'image', 0, 300, 100, 100 ), contentHash: 'uniform', assetHash: 'second' },
		];
		const candidate = source.map( image => ( { ...image } ) );
		expect( matchRenderedImages( source, candidate ) ).toHaveLength( 2 );
		expect( matchRenderedImages( [ { ...source[ 0 ] }, { ...source[ 0 ] } ], [ { ...candidate[ 0 ] }, { ...candidate[ 0 ] } ] ) ).toHaveLength( 2 );
		const swapped = candidate.map( ( image, index ) => ( { ...image, y: candidate[ 1 - index ].y } ) );
		expect( checkImageGeometry( at( 768, { images: source } ), at( 768, { images: swapped } ) ).failures?.[ 0 ] ).toContain( 'geometry differs' );
	} );

	it( 'matches byte-identical animated resources despite differing perceptual observations', () => {
		const source = [
			{ ...img( 'image', 0, 100, 100, 100 ), contentHash: 'frame-one', assetHash: 'animation-one' },
			{ ...img( 'image', 0, 300, 100, 100 ), contentHash: 'frame-two', assetHash: 'animation-two' },
		];
		const candidate = source.map( image => ( { ...image, contentHash: 'other-frame' } ) );
		expect( matchRenderedImages( source, candidate ) ).toHaveLength( 2 );
	} );

	it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'observes stable resource digests and detects relocated colliding images in a browser', async ({ serve, newPage }) => {
		const black = new PNG( { width: 1, height: 1 } );
		black.data.set( [ 0, 0, 0, 255 ] );
		const white = new PNG( { width: 1, height: 1 } );
		white.data.set( [ 255, 255, 255, 255 ] );
		const images = [ PNG.sync.write( black ), PNG.sync.write( white ) ];
		const { server } = await serve(( request, response ) => {
			if ( request.url?.startsWith( '/image-' ) ) {
				response.writeHead( 200, { 'content-type': 'image/png' } );
				response.end( images[ request.url === '/image-1.png' ? 1 : 0 ] );
			} else {
				const order = request.url === '/swapped' ? [ 1, 0 ] : [ 0, 1 ];
				response.writeHead( 200, { 'content-type': 'text/html' } );
				response.end( `<style>img{display:block;width:100px;height:100px;margin-bottom:100px}</style>${ order.map( index => `<img src="/image-${ index }.png">` ).join( '' ) }` );
			}
		});

		const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;

		{
			const page = await newPage( { viewport: { width: 768, height: 900 } } );
			const source = await observePage( page, origin, 768, 0, null );
			expect( source.images[ 0 ].contentHash ).toBe( source.images[ 1 ].contentHash );
			expect( source.images[ 0 ].assetHash ).toMatch( /^[a-f0-9]{64}$/ );
			expect( source.images[ 0 ].assetHash ).not.toBe( source.images[ 1 ].assetHash );
			const candidate = await observePage( page, `${ origin }/swapped`, 768, 0, origin );
			expect( matchRenderedImages( source.images, candidate.images ) ).toHaveLength( 2 );
			expect( checkImageGeometry( source, candidate ).failures?.[ 0 ] ).toContain( 'geometry differs' );
		}
	}, 30_000 );

	it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'keeps the resource digest of an image the browser cannot bitmap-decode, so a renamed copy still pairs', async ({ serve, newPage }) => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="176" height="79"><rect width="176" height="79" fill="#2a6"/></svg>';
		const { server } = await serve(( request, response ) => {
			if ( request.url?.endsWith( '.svg' ) ) {
				response.writeHead( 200, { 'content-type': 'image/svg+xml' } );
				response.end( svg );
			} else {
				const name = request.url === '/copy' ? '/uploads/logo.svg' : '/media/brand-logo-horizontal.svg';
				response.writeHead( 200, { 'content-type': 'text/html' } );
				response.end( `<img src="${ name }" alt="Brand" style="display:block;width:176px;height:79px">` );
			}
		});
		const origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
		const page = await newPage( { viewport: { width: 768, height: 900 } } );
		const source = await observePage( page, origin, 768, 0, null );
		const copy = await observePage( page, `${ origin }/copy`, 768, 0, origin );
		expect( source.images ).toHaveLength( 1 );
		expect( source.images[ 0 ].assetHash ).toMatch( /^[a-f0-9]{64}$/ );
		expect( copy.images[ 0 ].assetHash ).toBe( source.images[ 0 ].assetHash );
		expect( matchRenderedImages( source.images, copy.images ) ).toHaveLength( 1 );
		expect( scoreViewport( source, copy ).failures.join( '\n' ) ).not.toContain( 'missing' );
	}, 30_000 );

	it( 'refuses to score mismatched viewports', () => {
		expect( () => scoreViewport( at( 1440 ), at( 1600 ) ) ).toThrow( /mismatched viewports/ );
	} );
} );

describe( 'normalizeImageKey', () => {
	it( 'keeps identity across re-localized URLs', () => {
		expect( normalizeImageKey( 'https://cdn.example.com/img/hero.jpg?v=3' ) ).toBe(
			normalizeImageKey( 'http://localhost:8871/wp-content/uploads/2026/08/hero.jpg' )
		);
	} );

	it( 'strips WordPress collision and generated-size suffixes', () => {
		expect( normalizeImageKey( '/wp-content/uploads/2026/08/hero-2.jpg' ) ).toBe( 'hero' );
		expect( normalizeImageKey( 'https://a.example.com/img/hero-1024x576.jpg' ) ).toBe( 'hero' );
		expect( normalizeImageKey( 'https://a.example.com/img/HERO-scaled.jpg' ) ).toBe( 'hero' );
	} );

	it( 'pairs a sized rendition with the original the copy saved', () => {
		// Without a picture hash the name is the only identity left.
		const source = [ 'plum-tart=w1400', 'fig-cake=w1400' ].map( ( name, index ) => img( normalizeImageKey( `https://images.example.com/${ name }` ), 15, 100 + index * 300, 360, 152 ) );
		const copy = [ 'plum-tart-s0.webp', 'fig-cake-s0.webp' ].map( ( name, index ) => img( normalizeImageKey( `/media/${ name }` ), 15, 100 + index * 300, 360, 152 ) );
		expect( scoreViewport( at( 390, { images: source } ), at( 390, { images: copy } ) ).failures ).toEqual( [] );
		expect( normalizeImageKey( '/media/galaxy-s9.jpg' ) ).toBe( 'galaxy-s9' );
	} );

	it( 'survives a re-encoded, tilde-folded Wix media id', () => {
		// Measured on a live liberation: the source serves `~mv2.png` from
		// wixstatic and the copy serves `-mv2-2.avif` from its own media
		// directory. Matching on the filename reported every image both
		// missing and extra at once.
		const source =
			'https://static.wixstatic.com/media/84770f_036df751d6ad458abdb34ad1da5a52fb~mv2.png/v1/fill/w_919,h_131/84770f_036df751d6ad458abdb34ad1da5a52fb~mv2.png';
		const copy = 'http://127.0.0.1:53001/media/84770f_036df751d6ad458abdb34ad1da5a52fb-mv2-2.avif';
		expect( normalizeImageKey( copy ) ).toBe( normalizeImageKey( source ) );
	} );

	it( 'uses the original image filename before a CDN transform suffix', () => {
		const source = 'https://cdn.example/media/team-a.png/:/crop=t:0%25,l:0%25/resize=w:109,h:100';
		const copy = 'http://localhost/external/media/team-a.png/%3A/crop%3Dt%3A0%25%2Cl%3A0%25/resize%3Dh%3A100.png';
		const other = 'https://cdn.example/media/team-b.png/:/crop=t:0%25,l:0%25/resize=w:109,h:100';
		expect( normalizeImageKey( source ) ).toBe( normalizeImageKey( copy ) );
		expect( normalizeImageKey( source ) ).not.toBe( normalizeImageKey( other ) );
		const sourceImages = [ img( normalizeImageKey( source ), 0, 180, 109, 100 ), img( normalizeImageKey( other ), 120, 180, 109, 100 ) ];
		const copyImages = [ img( normalizeImageKey( copy ), 0, 180, 109, 100 ) ];
		expect( scoreViewport( at( 1600, { images: sourceImages } ), at( 1600, { images: copyImages } ) ).notes ).toContain( 'images 1 missing within tolerance' );
	} );

	it( 'treats a re-encoded image as the same image', () => {
		expect( normalizeImageKey( 'https://a.example.com/img/hero.png' ) ).toBe(
			normalizeImageKey( 'http://127.0.0.1:53001/media/hero.avif' )
		);
	} );

	it( 'pairs a percent-encoded parenthesized source name with its slugified avif copy', () => {
		// The exporter writes `BG%20DESKTOP%20(2)_edited.jpg` as
		// `BG-DESKTOP-2-_edited.avif`. A re-encode does not share a content
		// hash, so the folded basename is the identity that has to meet.
		const sourceUrl = 'https://cdn.example.com/media/BG%20DESKTOP%20(2)_edited.jpg';
		const copyUrl = 'http://127.0.0.1:53001/media/BG-DESKTOP-2-_edited.avif';
		const source = {
			key: normalizeImageKey( sourceUrl ),
			x: -1,
			y: -32,
			width: 1732,
			height: 968,
			contentHash: 'jpeg-bytes',
		};
		const copy = {
			key: normalizeImageKey( copyUrl ),
			x: -1,
			y: -32,
			width: 1732,
			height: 968,
			contentHash: 'avif-bytes',
		};
		expect( source.key ).toBe( copy.key );
		expect( matchRenderedImages( [ source ], [ copy ] ) ).toEqual( [ { source, candidate: copy } ] );
	} );

	it( 'leaves meaningful name parts alone', () => {
		expect( normalizeImageKey( 'https://a.example.com/img/hero-card.jpg' ) ).toBe( 'hero-card' );
	} );

	it( 'collapses inline payloads to a stable token', () => {
		expect( normalizeImageKey( 'data:image/png;base64,AAAA' ) ).toBe( 'data:image/png' );
		expect( normalizeImageKey( 'data:image/png;base64,BBBB' ) ).toBe( 'data:image/png' );
	} );

	it( 'collapses runtime-minted blob URLs to a stable token', () => {
		expect( normalizeImageKey( 'blob:https://example.com/8b1a-uuid' ) ).toBe(
			normalizeImageKey( 'blob:http://localhost:8871/different-uuid' )
		);
	} );
} );

describe( 'scoreReport', () => {
	it( 'passes only when every viewport passes', () => {
		const ok = scoreViewport( at( 1600 ), at( 1600 ) );
		const bad = scoreViewport( at( 1728 ), at( 1728, { widestImage: 1440 } ) );
		expect( scoreReport( [ ok ] ) ).toEqual( { pass: true, failed: 0, passed: 1 } );
		expect( scoreReport( [ ok, bad ] ) ).toEqual( { pass: false, failed: 1, passed: 1 } );
	} );
} );
