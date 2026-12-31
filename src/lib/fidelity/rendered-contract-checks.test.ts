import { describe, expect, it } from 'vitest';
import {
	checkImageGeometry,
	checkLayoutGeometry,
	checkMotion,
	checkTypography,
} from './rendered-contract-checks.js';
import { ambiguousRenderedImages, matchRenderedImages, scoreViewport } from './score.js';
import type { LayoutObservation, RenderedImage, RenderedTextStyle } from './score.js';

const observation = ( extra: Partial< LayoutObservation > = {} ): LayoutObservation => ( {
	viewport: 1600,
	title: 'Home',
	textChars: 10,
	widestImage: 1600,
	images: [],
	docWidth: 1600,
	overflow: false,
	externalHosts: [],
	hashTargets: [],
	internalRoutes: [],
	dialogs: [],
	...extra,
} );

const image = ( key: string, x: number, y: number, width = 400, height = 300 ): RenderedImage => ( {
	key,
	x,
	y,
	width,
	height,
} );

const text = ( extra: Partial< RenderedTextStyle > = {} ): RenderedTextStyle => ( {
	key: 'Nimbus Commute',
	fontFamily: 'aether, sans-serif',
	fontWeight: '400',
	fontSize: 64,
	lineHeight: 70,
	letterSpacing: 0,
	advance: 480,
	loaded: true,
	...extra,
} );

describe( 'checkLayoutGeometry', () => {
	const hero = { x: 0, y: 50, width: 1600, height: 585 };
	it.each( [
		[ 'matching layout', {}, undefined ],
		[ 'a shorter page', { docHeight: 1160 }, 'page height 1160px !== source 1385px' ],
		[ 'moved text', { typography: [ text( { top: 184, left: 429 } ) ] }, 'text position differs for 1' ],
		[ 'a background painted as a cover img', { backgrounds: [], images: [ image( 'hero.jpg', 0, 50, 1600, 585 ) ] }, undefined ],
		[ 'a shorter background', { backgrounds: [], images: [ image( 'hero.jpg', 0, 50, 1600, 360 ) ] }, 'background geometry differs for 1' ],
		[ 'older evidence without geometry', { docHeight: undefined, backgrounds: undefined, typography: [ text() ] }, undefined ],
		[ 'a quirks-mode source beside a standards copy', { docHeight: 1160, quirks: false }, undefined ],
	] as Array< [ string, Partial< LayoutObservation >, string | undefined ] > )( '%s', ( _label, copy, failure ) => {
		const source = observation( { docHeight: 1385, quirks: copy.quirks === false, backgrounds: [ hero ], typography: [ text( { top: 337, left: 417 } ) ] } );
		const result = checkLayoutGeometry( source, observation( { docHeight: 1385, backgrounds: [ hero ], typography: [ text( { top: 338, left: 420 } ) ], ...copy } ) );
		if ( failure ) expect( result.failures?.join( ' ' ) ).toContain( failure );
		else expect( result.failures ).toBeUndefined();
	} );
} );

describe( 'checkImageGeometry', () => {
	it( 'fails when a matched image moves outside tolerance', () => {
		const result = checkImageGeometry(
			observation( { images: [ image( 'hero', 0, 96, 1600, 600 ) ] } ),
			observation( { images: [ image( 'hero', 32, 140, 1600, 600 ) ] } )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'hero source 1600x600 at (0,96)' );
		expect( result.failures?.[ 0 ] ).toContain( 'copy 1600x600 at (32,140)' );
	} );

	it( 'pairs a main photo and its thumbnail by role when the copy serves them as different renditions', () => {
		const photo = { ...image( 'lip', 100, 48, 600, 600 ), assetHash: 'original', role: 'img:Front lip/main:' };
		const thumbnail = { ...image( 'lip', 101, 661, 139, 139 ), assetHash: 'original', role: 'img:/main:' };
		const copy = [ { ...photo, assetHash: 'rendition-600' }, { ...thumbnail, role: 'img:/figure:/main:' } ];
		expect( matchRenderedImages( [ photo, thumbnail ], copy ).map( pair => pair.candidate ) ).toEqual( expect.arrayContaining( copy ) );
		expect( ambiguousRenderedImages( [ photo, thumbnail ], copy ) ).toEqual( [] );
		expect( checkImageGeometry( observation( { images: [ photo, thumbnail ] } ), observation( { images: copy } ) ).failures ).toBeUndefined();
	} );

	it.each( [ 'assetHash', 'contentHash', 'key' ] as const )( 'pairs repeated %s identities by document order without surplus copies', identity => {
		const source = [ 249, 256, 256 ].map( ( size, index ) => ( {
			...image( identity === 'key' ? 'tile' : `source-${ index }`, 0, index * 400, size, size ),
			[ identity ]: 'tile',
		} ) );
		const same = source.map( ( img, index ) => ( { ...img, key: identity === 'key' ? 'tile' : `copy-${ index }` } ) );
		const cases = [
			{ name: 'same-size', source: same.map( img => ( { ...img, width: 256, height: 256 } ) ), copy: same.map( img => ( { ...img, width: 256, height: 256 } ) ), failure: undefined },
			{ name: 'mixed sizes', source, copy: same.map( img => ( { ...img, width: 256, height: 256 } ) ), failure: 'source 249x249 at (0,0), copy 256x256 at (0,0)' },
			{ name: 'fewer copies', source, copy: same.slice( 0, 1 ), failure: 'images 2 of 3 missing' },
			{ name: 'swapped positions', source, copy: same.map( ( img, index ) => ( { ...img, y: same[ 2 - index ].y } ) ), failure: 'image geometry differs' },
		];
		for ( const test of cases ) {
			expect( ambiguousRenderedImages( test.source, test.copy ), test.name ).toEqual( [] );
			const pairs = matchRenderedImages( test.source, test.copy );
			expect( pairs.map( pair => pair.candidate ), test.name ).toEqual( test.copy );
			const left = observation( { images: test.source } );
			const right = observation( { images: test.copy } );
			const geometry = checkImageGeometry( left, right );
			const score = scoreViewport( left, right );
			if ( test.failure ) {
				expect( [ ...score.failures, ...geometry.failures ?? [] ].join( '; ' ), test.name ).toContain( test.failure );
			} else {
				expect( geometry, test.name ).toEqual( {} );
				expect( score.pass, test.name ).toBe( true );
			}
		}
	} );

	const thumbnail = image( 'image', 457, 2755, 128, 128 );
	it.each( [
		{ name: 'prefers the matching thumbnail over a hero', copy: [ image( 'image', 0, 0, 1440, 420 ), { ...thumbnail } ], failure: undefined },
		{ name: 'leaves equally sized candidates unproven', copy: [ { ...thumbnail, y: 100 }, { ...thumbnail } ], failure: 'image correspondence unproven' },
		{ name: 'leaves unrelated sizes unproven', copy: [ image( 'image', 0, 0, 1440, 420 ), image( 'image', 0, 420, 256, 256 ) ], failure: 'image correspondence unproven' },
	] )( '$name when a folded basename has surplus copy images', ( { copy, failure } ) => {
		const result = checkImageGeometry( observation( { images: [ thumbnail ] } ), observation( { images: copy } ) );
		if ( failure ) expect( result.failures?.[ 0 ] ).toContain( failure );
		else expect( result ).toEqual( {} );
	} );

	it( 'allows small browser rounding drift', () => {
		expect(
			checkImageGeometry(
				observation( { images: [ image( 'hero', 0, 100, 400, 300 ) ] } ),
				observation( { images: [ image( 'hero', 8, 108, 404, 296 ) ] } )
			)
		).toEqual( {} );
	} );
} );

describe( 'checkTypography', () => {
	it( 'fails on computed family, weight, and metric drift', () => {
		const result = checkTypography(
			observation( { typography: [ text() ] } ),
			observation( {
				typography: [
					text( {
						fontFamily: 'Arial, sans-serif',
						fontWeight: '700',
						fontSize: 60,
						advance: 430,
					} ),
				],
			} )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'family Arial, sans-serif !== aether, sans-serif' );
		expect( result.failures?.[ 0 ] ).toContain( 'weight 700 !== 400' );
		expect( result.failures?.[ 0 ] ).toContain( 'advance 430px !== 480px' );
	} );

	it( 'detects a named face that failed to load through its rendered advance', () => {
		const result = checkTypography(
			observation( { typography: [ text() ] } ),
			observation( { typography: [ text( { advance: 455, loaded: false } ) ] } )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'font face is not loaded' );
		expect( result.failures?.[ 0 ] ).toContain( 'advance 455px !== 480px' );
	} );

	it.each( [
		{ name: 'tail fallback', source: '"Example Display", Georgia, "Times New Roman", serif', candidate: '"Example Display", Georgia, serif', left: true, right: true, pass: true },
		{ name: 'middle fallback', source: 'A, B, sans-serif', candidate: 'A, sans-serif', left: true, right: true, pass: true },
		{ name: 'case and quotes', source: '"Example Display", B, serif', candidate: "'example display', serif", left: true, right: true, pass: true },
		{ name: 'quoted comma', source: '"Example, Display", B, serif', candidate: '"example, display", serif', left: true, right: true, pass: true },
		{ name: 'different primary', source: 'A, B, sans-serif', candidate: 'B, sans-serif', left: true, right: true, pass: false },
		{ name: 'candidate primary unavailable', source: 'A, B, sans-serif', candidate: 'A, sans-serif', left: true, right: false, pass: false },
		{ name: 'both primaries unavailable', source: 'A, B, sans-serif', candidate: 'A, sans-serif', left: false, right: false, pass: false },
		{ name: 'legacy evidence', source: 'A, B, sans-serif', candidate: 'A, sans-serif', left: undefined, right: undefined, pass: false },
	] )( '$name', ( { source, candidate, left, right, pass } ) => {
		const result = checkTypography(
			observation( { typography: [ text( { fontFamily: source, primaryLoaded: left } ) ] } ),
			observation( { typography: [ text( { fontFamily: candidate, primaryLoaded: right } ) ] } )
		);
		if ( pass ) expect( result ).toEqual( {} );
		else expect( result.failures?.[ 0 ] ).toContain( 'family' );
		if ( left && right === false ) expect( result.failures?.[ 0 ] ).toContain( 'font face is not loaded' );
	} );

	it( 'keeps metric and weight checks when loaded primaries match', () => {
		const result = checkTypography(
			observation( { typography: [ text( { primaryLoaded: true } ) ] } ),
			observation( { typography: [ text( { primaryLoaded: true, fontFamily: 'aether, Georgia, sans-serif', fontWeight: '700', advance: 430 } ) ] } )
		);
		expect( result.failures?.[ 0 ] ).not.toContain( 'family' );
		expect( result.failures?.[ 0 ] ).toContain( 'weight 700 !== 400' );
		expect( result.failures?.[ 0 ] ).toContain( 'advance 430px !== 480px' );
	} );

	it( 'fails a missing primary even when the declared stacks are identical', () => {
		const result = checkTypography(
			observation( { typography: [ text( { primaryLoaded: true } ) ] } ),
			observation( { typography: [ text( { primaryLoaded: false } ) ] } )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'font face is not loaded' );
	} );

	it( 'uses primary-family equivalence when pairing duplicate runs', () => {
		const source = [ text( { primaryLoaded: true } ), text( { primaryLoaded: true, fontFamily: 'other, serif' } ) ];
		const candidate = [
			text( { primaryLoaded: true, fontFamily: 'other, sans-serif' } ),
			text( { primaryLoaded: true, fontFamily: 'aether, Georgia, sans-serif' } ),
		];
		expect( checkTypography( observation( { typography: source } ), observation( { typography: candidate } ) ) ).toEqual( {} );
	} );

	it( 'matches duplicate text runs by nearest style', () => {
		const source = [ text(), text( { fontSize: 24, lineHeight: 30, advance: 180 } ) ];
		const candidate = [ source[ 1 ], source[ 0 ] ];
		expect(
			checkTypography(
				observation( { typography: source } ),
				observation( { typography: candidate } )
			)
		).toEqual( {} );
	} );

	describe( 'a label and its asterisk that are one run in the copy', () => {
		const label = text( { key: 'Amount', fontSize: 14, lineHeight: 20, advance: 53.69, top: 599, left: 40 } );
		const source = [ label, text( { ...label, key: '*', advance: 6.22, left: 98 } ) ];
		const whole = text( { ...label, key: 'Amount *', advance: 63.55 } );
		it.each( [
			[ 'the same text', whole, undefined ],
			[ 'another size', { ...whole, fontSize: 18 }, 'size 18px !== 14px' ],
			[ 'a wide gap', { ...whole, advance: 90 }, 'advance' ],
			[ 'other text', { ...whole, key: 'Amount (required)' }, 'typography coverage 0 of 2' ],
			[ 'the asterisk lost', { ...label }, 'typography coverage 1 of 2' ],
		] as Array< [ string, RenderedTextStyle, string | undefined ] > )( '%s', ( _label, copy, failure ) => {
			const result = checkTypography( observation( { typography: source } ), observation( { typography: [ copy ] } ) );
			if ( failure ) expect( result.failures?.join( ' ' ) ).toContain( failure );
			else expect( result ).toEqual( {} );
		} );

		it( 'does not join runs of two lines', () => {
			const lines = [ label, { ...source[ 1 ], top: 640 } ];
			expect( checkTypography( observation( { typography: lines } ), observation( { typography: [ whole ] } ) ).failures?.[ 0 ] ).toContain( 'coverage 0 of 2' );
		} );
	} );

	it( 'fails when too few source text runs can be matched', () => {
		const source = Array.from( { length: 10 }, ( _, index ) => text( { key: `run-${ index }` } ) );
		const result = checkTypography(
			observation( { typography: source } ),
			observation( { typography: source.slice( 0, 3 ) } )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'typography coverage 3 of 10 (30%)' );
	} );
} );

describe( 'checkMotion', () => {
	it( 'fails when the copy loses most finite CSS animations', () => {
		const source = Array.from( { length: 20 }, ( _, index ) => `reveal-${ index }` );
		const result = checkMotion(
			observation( { animations: source } ),
			observation( { animations: source.slice( 0, 2 ) } )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'animation coverage 2 of 20 (10%)' );
	} );

	it( 'passes when the copy preserves at least eighty percent by name', () => {
		const source = Array.from( { length: 10 }, ( _, index ) => `reveal-${ index }` );
		expect(
			checkMotion(
				observation( { animations: source } ),
				observation( { animations: source.slice( 0, 8 ) } )
			)
		).toEqual( {} );
	} );

	it( 'fails when preserved animations do not respond to controlled scroll', () => {
		const animations = Array.from( { length: 10 }, ( _, index ) => `reveal-${ index }` );
		const result = checkMotion(
			observation( { animations, responsiveAnimations: animations } ),
			observation( { animations, responsiveAnimations: animations.slice( 0, 2 ) } )
		);
		expect( result.failures?.[ 0 ] ).toContain( 'responsive animation coverage 2 of 10 (20%)' );
	} );

	it( 'does not require motion from a source that has none', () => {
		expect(
			checkMotion( observation( { animations: [] } ), observation( { animations: [] } ) )
		).toEqual( {} );
	} );
} );

describe( 'checkImageGeometry with content identity', () => {
	// A CDN can serve one asset under several basenames across pages and
	// device variants, and localization preserves whichever name it saw. The
	// copy below renders every picture in its true position, but three
	// equal-size thumbnails carry drifted keys — exactly what a blog-masonry
	// row looks like after localization.
	const driftedSource = [
		image( 'image-asset', 71, 4233, 234, 158 ),
		image( '05', 561, 4233, 234, 158 ),
		image( 'image-asset', 1296, 4233, 234, 158 ),
	];
	const driftedCopy = [
		image( '04', 72, 4229, 234, 158 ),
		image( 'image-asset', 561, 4229, 234, 158 ),
		image( 'image-asset', 1295, 4229, 234, 158 ),
	];

	it( 'pairs drifted keys by pixel content instead of nearest equal-size guess', () => {
		const source = driftedSource.map( ( img, index ) => ( { ...img, contentHash: `hash${ index }` } ) );
		const copy = driftedCopy.map( ( img, index ) => ( { ...img, contentHash: `hash${ index }` } ) );
		expect(
			checkImageGeometry( observation( { images: source } ), observation( { images: copy } ) )
		).toEqual( {} );
	} );

	it( 'still fails a genuinely moved image when the content matches', () => {
		const source = driftedSource.map( ( img, index ) => ( { ...img, contentHash: `hash${ index }` } ) );
		// The first thumbnail really did move to the second column.
		const copy = driftedCopy.map( ( img, index ) => ( { ...img, contentHash: `hash${ ( index + 1 ) % 3 }` } ) );
		const result = checkImageGeometry( observation( { images: source } ), observation( { images: copy } ) );
		expect( result.failures?.length ).toBeGreaterThan( 0 );
	} );

	it( 'keeps the key-only failure when hashes are unavailable', () => {
		// Without content identity the drifted keys are unresolvable: the
		// nearest equal-key guess reports the phantom move. That is the
		// honest outcome when bytes could not be read — the hash tier is
		// what disambiguates.
		expect(
			checkImageGeometry( observation( { images: driftedSource } ), observation( { images: driftedCopy } ) ).failures?.length
		).toBeGreaterThan( 0 );
	} );

	it( 'keeps repeated same-content images matched by structural role', () => {
		const source = [
			image( 'tile', 0, 100, 400, 300 ),
			image( 'tile', 0, 900, 400, 300 ),
		].map( ( img, index ) => ( { ...img, contentHash: 'same', role: [ 'hero', 'detail' ][index] } ) );
		const copy = [
			image( 'renamed', 2, 902, 400, 300 ),
			image( 'renamed', 2, 102, 400, 300 ),
		].map( ( img, index ) => ( { ...img, contentHash: 'same', role: [ 'detail', 'hero' ][index] } ) );
		expect(
			checkImageGeometry( observation( { images: source } ), observation( { images: copy } ) )
		).toEqual( {} );
	} );
} );
