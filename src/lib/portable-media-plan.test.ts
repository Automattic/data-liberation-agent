import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { materializePortableMedia } from './portable-media.js';
import { TRANSPARENT_IMAGE_DATA_URL } from './portable-assets.js';
import {
	containsMediaReference,
	indexPortableMediaReferences,
	mediaReferenceMatched,
	planPortableMediaFamilies,
	type PortableMediaCandidate,
} from './portable-media-plan.js';

const dirs: string[] = [];
afterEach( () => {
	for ( const dir of dirs.splice( 0 ) ) rmSync( dir, { recursive: true, force: true } );
} );

function tempDir( name: string ): string {
	mkdirSync( '.tmp-test', { recursive: true } );
	const dir = mkdtempSync( join( '.tmp-test', name ) );
	dirs.push( dir );
	return dir;
}

function candidate(
	dir: string,
	name: string,
	url: string,
	bytes: number,
	dimension: number,
	fill = name.charCodeAt( 0 ),
): PortableMediaCandidate {
	const localPath = join( dir, name );
	writeFileSync( localPath, Buffer.alloc( bytes, fill ) );
	return {
		sourceUrl: url,
		localPath,
		references: [ url ],
		exactReferences: [ url ],
		bytes,
		dimension,
	};
}

describe( 'containsMediaReference', () => {
	it( 'matches quoted punctuation, comma, HTML-entity, and percent spellings on raw HTML', () => {
		const quoted = "https://static.wixstatic.com/media/Happy%20Women's%20Day.jpg";
		const comma = 'https://cdn.example/media/asset~mv2.png/v1/fill/w_58,h_57,al_c/file.png';
		const entity = 'https://cdn.example/q.png?w=1&h=2';
		const percent = 'https://cdn.example/crop/rs=h:100%25,cg:true';
		const html =
			`<img srcset="${ quoted } 1x, ${ comma } 2x">` +
			`<img src="${ entity.replace( /&/g, '&amp;' ) }">` +
			`<div data-src="${ percent }"></div>` +
			`<div data-config="{&quot;assetUrl&quot;:&quot;${ entity.replace( /&/g, '&amp;' ) }&quot;}"></div>`;

		expect( containsMediaReference( html, quoted ) ).toBe( true );
		expect( containsMediaReference( html, comma ) ).toBe( true );
		expect( containsMediaReference( html, entity ) ).toBe( true );
		expect( containsMediaReference( html, percent ) ).toBe( true );
		expect( containsMediaReference( html, percent.replace( '%25', '%' ) ) ).toBe( false );
	} );

	it( 'keeps the query and amp-entity boundary instead of a raw prefix match', () => {
		expect(
			containsMediaReference( 'https://cdn.example/hero.png?w=128', 'https://cdn.example/hero.png' )
		).toBe( false );
		expect(
			containsMediaReference( 'https://cdn.example/avatar.png&amp;quot;', 'https://cdn.example/avatar.png' )
		).toBe( false );
		expect(
			containsMediaReference( 'https://example.com/hero.png?w=1280', 'https://example.com/hero.png?w=128' )
		).toBe( true );
	} );
} );

describe( 'indexPortableMediaReferences', () => {
	it( 'matches the raw boundary check one page at a time', () => {
		const dir = tempDir( 'data-blocks-engine-capture-media-index-' );
		const quoted = "https://static.wixstatic.com/media/Happy%20Women's%20Day.jpg";
		const comma = 'https://cdn.example/media/asset~mv2.png/v1/fill/w_58,h_57,al_c/file.png';
		const entity = 'https://cdn.example/q.png?w=1&h=2';
		const percent = 'https://cdn.example/crop/rs=h:100%25,cg:true';
		const prefix = 'https://cdn.example/hero.png';
		const pages = [
			join( dir, 'home.html' ),
			join( dir, 'other.html' ),
		];
		writeFileSync(
			pages[ 0 ],
			`<img srcset="${ quoted } 1x, ${ comma } 2x"><img src="${ entity.replace( /&/g, '&amp;' ) }">`
		);
		writeFileSync( pages[ 1 ], `<div data-src="${ percent }"></div><div data-src="${ prefix }?w=128"></div>` );
		const references = [ quoted, comma, entity, percent, prefix ];
		const index = indexPortableMediaReferences( pages, references );

		expect( index.indexed ).toEqual( new Set( references ) );
		expect( [ ...index.matched ] ).toEqual( [ quoted, comma, entity, percent ] );
		for ( const reference of references ) {
			const direct = pages.some( ( page ) =>
				containsMediaReference( readFileSync( page, 'utf8' ), reference )
			);
			expect( mediaReferenceMatched( index, reference ) ).toBe( direct );
		}
		expect( () => mediaReferenceMatched( index, 'https://cdn.example/missing.png' ) ).toThrow(
			/was not indexed/
		);
	} );

	it( 'drops each page before reading the next under a constrained heap', () => {
		const dir = tempDir( 'data-blocks-engine-capture-media-index-heap-' );
		const pageBytes = 8 * 1024 * 1024;
		const pageCount = 4;
		const home = 'https://cdn.example/home.png';
		const needle = 'https://cdn.example/needle.png';
		const pages = Array.from( { length: pageCount }, ( _, index ) => join( dir, `page-${ index }.html` ) );
		for ( const [ index, page ] of pages.entries() ) {
			const marker = index === 0 ? home : index === pageCount - 1 ? needle : '';
			writeFileSync( page, `${ 'x'.repeat( pageBytes ) }\n${ marker }\n` );
		}
		const runnerPath = join( dir, 'index-under-limit.ts' );
		writeFileSync(
			runnerPath,
			`import { indexPortableMediaReferences } from ${ JSON.stringify(
				new URL( './portable-media-plan.ts', import.meta.url ).href
			) };
const pages = ${ JSON.stringify( pages ) };
global.gc();
const before = process.memoryUsage().heapUsed;
const index = indexPortableMediaReferences( pages, [ ${ JSON.stringify( home ) }, ${ JSON.stringify( needle ) } ] );
if ( ! index.matched.has( ${ JSON.stringify( home ) } ) ) throw new Error( 'missed first-page reference' );
if ( ! index.matched.has( ${ JSON.stringify( needle ) } ) ) throw new Error( 'missed last-page reference' );
global.gc();
const retained = process.memoryUsage().heapUsed - before;
if ( retained > 6 * 1024 * 1024 ) throw new Error( 'reference index retained ' + retained + ' bytes' );
`
		);
		const result = spawnSync(
			process.execPath,
			[ '--expose-gc', '--max-old-space-size=128', '--import', 'tsx', runnerPath ],
			{ cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 }
		);
		expect( result.error ).toBeUndefined();
		expect( result.status, result.stderr ).toBe( 0 );
	}, 70_000 );
} );

describe( 'planPortableMediaFamilies', () => {
	it( 'admits a gallery frame beyond the ordinary image byte bound within the responsive cap', () => {
		const dir = tempDir( 'data-blocks-engine-capture-media-plan-gallery-frame-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '<main></main>' );
		const gallery = { ...candidate( dir, 'gallery.jpg', 'https://cdn.example/gallery.jpg', 6 * 1024 * 1024, 0 ), galleryFrame: true };
		const ordinary = candidate( dir, 'ordinary.jpg', 'https://cdn.example/ordinary.jpg', 6 * 1024 * 1024, 0 );
		const plan = planPortableMediaFamilies(
			[ { family: gallery.sourceUrl, candidates: [ gallery ] }, { family: ordinary.sourceUrl, candidates: [ ordinary ] } ],
			16 * 1024 * 1024,
			homepage,
		);
		expect( plan.families.map( decision => decision.outcome ) ).toEqual( [ 'selected', 'limit-excluded' ] );
	} );

	it( 'admits by homepage priority, then eligible first bytes, then source URL, independent of insertion order', () => {
		const dir = tempDir( 'data-blocks-engine-capture-media-plan-order-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '<main><img src="https://cdn.example/z-home.png"></main>' );
		const home = candidate( dir, 'z-home.png', 'https://cdn.example/z-home.png', 1500, 0 );
		const other = candidate( dir, 'a-other.png', 'https://cdn.example/a-other.png', 1000, 0 );
		const large = candidate( dir, 'a-large.png', 'https://cdn.example/a-large.png', 3000, 100 );
		const smallRendition = candidate( dir, 'a-small.png', 'https://cdn.example/a-small.png', 100, 10 );
		const modest = candidate( dir, 'b-modest.png', 'https://cdn.example/b-modest.png', 200, 0 );
		const tiedLater = candidate( dir, 'z-tied.png', 'https://cdn.example/z-tied.png', 1000, 0, 9 );
		const tiedEarlier = candidate( dir, 'a-tied.png', 'https://cdn.example/a-tied.png', 1000, 0, 8 );
		const emptyHomepage = join( dir, 'empty.html' );
		writeFileSync( emptyHomepage, '<main></main>' );

		const admitted = ( families: Array< { family: string; candidates: PortableMediaCandidate[] } >, budget: number ) =>
			planPortableMediaFamilies( families, budget, homepage ).families.map( ( decision ) => ( {
				family: decision.family,
				outcome: decision.outcome,
				admitted: decision.admitted.map( ( { candidate } ) => candidate.sourceUrl ),
			} ) );

		const homepageFirst = admitted(
			[
				{ family: other.sourceUrl, candidates: [ other ] },
				{ family: home.sourceUrl, candidates: [ home ] },
			],
			1500,
		);
		const homepageSecond = admitted(
			[
				{ family: home.sourceUrl, candidates: [ home ] },
				{ family: other.sourceUrl, candidates: [ other ] },
			],
			1500,
		);
		expect( homepageFirst.map( ( decision ) => decision.family ) ).toEqual( [
			other.sourceUrl,
			home.sourceUrl,
		] );
		expect( homepageFirst.find( ( decision ) => decision.family === home.sourceUrl ) ).toMatchObject( {
			outcome: 'selected',
			admitted: [ home.sourceUrl ],
		} );
		expect( homepageFirst.find( ( decision ) => decision.family === other.sourceUrl ) ).toMatchObject( {
			outcome: 'budget-excluded',
			admitted: [],
		} );
		expect( homepageSecond.find( ( decision ) => decision.outcome === 'selected' )?.admitted ).toEqual( [
			home.sourceUrl,
		] );

		const byteOrders = [
			[
				{ family: large.sourceUrl, candidates: [ large, smallRendition ] },
				{ family: modest.sourceUrl, candidates: [ modest ] },
			],
			[
				{ family: modest.sourceUrl, candidates: [ modest ] },
				{ family: large.sourceUrl, candidates: [ smallRendition, large ] },
			],
		];
		for ( const families of byteOrders ) {
			const plan = planPortableMediaFamilies( families, 250, emptyHomepage );
			const decided = plan.families;
			expect( decided.map( ( decision ) => decision.family ) ).toEqual( families.map( ( family ) => family.family ) );
			expect( decided.find( ( decision ) => decision.family === modest.sourceUrl )?.admitted.map( ( { candidate } ) => candidate.sourceUrl ) ).toEqual( [
				modest.sourceUrl,
			] );
			expect( decided.find( ( decision ) => decision.family === large.sourceUrl ) ).toMatchObject( {
				outcome: 'budget-excluded',
				admitted: [],
			} );
			expect( plan.selectedBytes ).toBe( modest.bytes );
		}

		const urlPlan = planPortableMediaFamilies(
			[
				{ family: tiedLater.sourceUrl, candidates: [ tiedLater ] },
				{ family: tiedEarlier.sourceUrl, candidates: [ tiedEarlier ] },
			],
			1000,
			emptyHomepage,
		);
		expect( urlPlan.families.find( ( decision ) => decision.outcome === 'selected' )?.family ).toBe(
			tiedEarlier.sourceUrl
		);
		expect( urlPlan.families.find( ( decision ) => decision.outcome === 'budget-excluded' )?.family ).toBe(
			tiedLater.sourceUrl
		);
	} );

	it( 'reserves coverage before upgrading preferred renditions, including unreferenced siblings', () => {
		const dir = tempDir( 'media-coverage-' );
		const homepage = join( dir, 'home.html' );
		const families = [ 'a', 'b', 'c' ].map( name => {
			const small = candidate( dir, `${ name }-small`, `https://cdn.example/${ name }?w=100`, 100, 100 );
			small.exactReferences = [];
			const large = candidate( dir, `${ name }-large`, `https://cdn.example/${ name }?w=1000`, 400, 1000 );
			return { family: name, candidates: [ large, small ] };
		} );
		writeFileSync( homepage, families[ 2 ].candidates[ 0 ].sourceUrl );
		for ( const inputs of [ families, [ ...families ].reverse() ] ) {
			const plan = planPortableMediaFamilies( inputs, 600, homepage );
			expect( plan.families.every( family => family.outcome === 'selected' ) ).toBe( true );
			expect( plan.selectedBytes ).toBe( 600 );
			expect( plan.families.find( family => family.family === 'c' )?.admitted.map( entry => entry.candidate.dimension ) ).toEqual( [ 1000 ] );
			const tiny = planPortableMediaFamilies( inputs, 200, homepage );
			const materialized = materializePortableMedia( { websiteDir: join( dir, 'website' ), plan: tiny, maxBytes: 200, retainedReferences: new Map( inputs.map( family => [ family.family, family.candidates.map( candidate => candidate.sourceUrl ) ] ) ), failedMedia: [] } );
			expect( materialized.portableMedia ).toMatchObject( { blanked_count: 1, retained_external_count: 0 } );
			expect( materialized.mediaReplacements.get( families[ 1 ].candidates[ 0 ].sourceUrl ) ).toBe( TRANSPARENT_IMAGE_DATA_URL );
			expect( materialized.unresolvedMedia[ 0 ].error ).toMatch( /^blanked because/ );
			expect( tiny.families.filter( family => family.outcome === 'selected' ).map( family => family.family ).sort() ).toEqual( [ 'a', 'c' ] );
		}
		families[ 0 ].candidates.forEach( candidate => candidate.renderedDimension = 300 );
		const adequate = planPortableMediaFamilies( [ families[ 0 ] ], 400, homepage );
		expect( adequate.families[ 0 ].admitted[ 0 ].candidate.dimension ).toBe( 1000 );
	} );

	it( 'keeps every thumbnail when the photos behind them do not all fit', () => {
		const dir = tempDir( 'media-plan-thumbnails-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '<p>Home</p>' );
		// Each photo is shown large as well, so its large file is the family's rendered size.
		const families = [ 'a', 'b', 'c', 'd' ].map( ( name, index ) => ( { family: name, candidates: [
			candidate( dir, `${ name }-thumb.jpg`, `https://example.com/${ name }-thumb.jpg`, 20, 360, index ),
			{ ...candidate( dir, `${ name }.jpg`, `https://example.com/${ name }.jpg`, 100, 1280, 10 + index ), renderedDimension: 700 },
		] } ) );
		const plan = planPortableMediaFamilies( families, 215, homepage );
		expect( plan.families.map( family => family.admitted.map( ( { candidate: file } ) => file.dimension ) ) ).toEqual( [ [ 1280, 360 ], [ 360 ], [ 360 ], [ 360 ] ] );
	} );

	it( 'ships a verified raster original above the dimension ceiling within the byte cap', () => {
		const dir = tempDir( 'media-dimension-ceiling-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '<main><img src="https://cdn.example/tall.jpg"></main>' );
		const tall = candidate( dir, 'tall.jpg', 'https://cdn.example/tall.jpg', 360_000, 2880 );
		tall.imageAsset = {
			source_urls: [ tall.sourceUrl ], references: [], resolved_original: tall.sourceUrl,
			original: {
				source_url: tall.sourceUrl, content_type: 'image/jpeg', width: 1920, height: 2880,
				sha256: createHash( 'sha256' ).update( Buffer.alloc( 360_000, 116 ) ).digest( 'hex' ),
			},
		};
		// Vector media is exempt from the raster dimension ceiling; its declared
		// size is a layout hint. A non-image over the ceiling stays excluded.
		const poster = candidate( dir, 'poster.svg', 'https://cdn.example/poster.svg', 4137, 3000 );
		poster.imageAsset = {
			source_urls: [ poster.sourceUrl ], references: [], resolved_original: poster.sourceUrl,
			original: {
				source_url: poster.sourceUrl, content_type: 'image/svg+xml', width: 3000, height: 534,
				sha256: createHash( 'sha256' ).update( Buffer.alloc( 4137, 112 ) ).digest( 'hex' ),
			},
		};
		const video = candidate( dir, 'clip.mp4', 'https://cdn.example/clip.mp4', 1000, 3000 );
		const budget = 1024 * 1024;
		const plan = planPortableMediaFamilies(
			[
				{ family: tall.sourceUrl, candidates: [ tall ] },
				{ family: poster.sourceUrl, candidates: [ poster ] },
				{ family: video.sourceUrl, candidates: [ video ] },
			],
			budget,
			homepage,
		);
		expect( plan.families.map( decision => decision.outcome ) ).toEqual( [ 'selected', 'selected', 'limit-excluded' ] );
		expect( plan.families[ 0 ].admitted.map( entry => entry.candidate.sourceUrl ) ).toEqual( [ tall.sourceUrl ] );
		const materialized = materializePortableMedia( {
			websiteDir: join( dir, 'website' ), plan, maxBytes: budget,
			retainedReferences: new Map( [
				[ tall.sourceUrl, [ '/tall.jpg' ] ], [ poster.sourceUrl, [ '/poster.svg' ] ], [ video.sourceUrl, [ '/clip.mp4' ] ],
			] ),
			failedMedia: [],
		} );
		expect( materialized.mediaReplacements.get( '/tall.jpg' ) ).toBe( '/media/tall.jpg' );
		expect( materialized.mediaReplacements.get( '/poster.svg' ) ).toBe( '/media/poster.svg' );
		expect( materialized.mediaReplacements.get( '/clip.mp4' ) ).not.toBe( '/media/clip.mp4' );
	} );

	it( 'keeps the per-file byte limit for SVGs exempt from the dimension ceiling', () => {
		const dir = tempDir( 'media-svg-bytes-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '<main><img src="https://cdn.example/huge.svg"></main>' );
		const huge = candidate( dir, 'huge.svg', 'https://cdn.example/huge.svg', 5 * 1024 * 1024 + 1, 100 );
		const plan = planPortableMediaFamilies( [ { family: huge.sourceUrl, candidates: [ huge ] } ], 64 * 1024 * 1024, homepage );
		expect( plan.families[ 0 ].outcome ).toBe( 'limit-excluded' );
	} );

	it( 'ships every referenced crop of one family above the dimension ceiling', () => {
		const dir = tempDir( 'media-dimension-ceiling-crops-' );
		const homepage = join( dir, 'home.html' );
		const narrow = candidate( dir, 'narrow.avif', 'https://cdn.example/bg/w_800,h_5400/bg.png', 300_000, 5400 );
		const wide = candidate( dir, 'wide.avif', 'https://cdn.example/bg/w_1440,h_2600/bg.png', 400_000, 2600 );
		writeFileSync( homepage, `<main><img src="${ narrow.sourceUrl }"><img src="${ wide.sourceUrl }"></main>` );
		// Each profile serialized its own crop: different aspect ratios, both
		// above the portable dimension ceiling, with no bounded rendition.
		for ( const [ crop, width, height, fill ] of [ [ narrow, 800, 5400, 110 ], [ wide, 1440, 2600, 119 ] ] as const ) {
			crop.imageAsset = {
				source_urls: [ crop.sourceUrl ], references: [], resolved_original: crop.sourceUrl,
				original: {
					source_url: crop.sourceUrl, content_type: 'image/avif', width, height,
					sha256: createHash( 'sha256' ).update( Buffer.alloc( crop.bytes, fill ) ).digest( 'hex' ),
				},
			};
		}
		const budget = 1024 * 1024;
		const plan = planPortableMediaFamilies( [ { family: 'bg', candidates: [ narrow, wide ] } ], budget, homepage );
		expect( plan.families[ 0 ].admitted.map( entry => entry.candidate.sourceUrl ).sort() ).toEqual( [ wide.sourceUrl, narrow.sourceUrl ].sort() );
		const materialized = materializePortableMedia( {
			websiteDir: join( dir, 'website' ), plan, maxBytes: budget,
			retainedReferences: new Map( [ [ 'bg', [ narrow.sourceUrl, wide.sourceUrl ] ] ] ),
			failedMedia: [],
		} );
		expect( materialized.mediaReplacements.get( narrow.sourceUrl ) ).toBe( '/media/narrow.avif' );
		expect( materialized.mediaReplacements.get( wide.sourceUrl ) ).toBe( '/media/wide.avif' );
	} );

	it( 'ships a referenced oversized crop beside a bounded crop of another aspect ratio', () => {
		const dir = tempDir( 'media-mixed-ceiling-crops-' );
		const homepage = join( dir, 'home.html' );
		const narrow = candidate( dir, 'narrow.avif', 'https://cdn.example/bg/w_800,h_1960/bg.png', 300_000, 1960 );
		const wide = candidate( dir, 'wide.avif', 'https://cdn.example/bg/w_1440,h_2440/bg.png', 400_000, 2440 );
		writeFileSync( homepage, `<main><img src="${ narrow.sourceUrl }"><img src="${ wide.sourceUrl }"></main>` );
		// Each profile serialized its own crop: only the narrow one fits the
		// portable dimension ceiling, and it cannot stand in for the wide one.
		for ( const [ crop, width, height, fill ] of [ [ narrow, 800, 1960, 110 ], [ wide, 1440, 2440, 119 ] ] as const ) {
			crop.imageAsset = {
				source_urls: [ crop.sourceUrl ], references: [], resolved_original: crop.sourceUrl,
				original: {
					source_url: crop.sourceUrl, content_type: 'image/avif', width, height,
					sha256: createHash( 'sha256' ).update( Buffer.alloc( crop.bytes, fill ) ).digest( 'hex' ),
				},
			};
		}
		const budget = 1024 * 1024;
		const plan = planPortableMediaFamilies( [ { family: 'bg', candidates: [ narrow, wide ] } ], budget, homepage );
		expect( plan.families[ 0 ].admitted.map( entry => entry.candidate.sourceUrl ).sort() ).toEqual( [ wide.sourceUrl, narrow.sourceUrl ].sort() );
		const materialized = materializePortableMedia( {
			websiteDir: join( dir, 'website' ), plan, maxBytes: budget,
			retainedReferences: new Map( [ [ 'bg', [ narrow.sourceUrl, wide.sourceUrl ] ] ] ),
			failedMedia: [],
		} );
		expect( materialized.mediaReplacements.get( narrow.sourceUrl ) ).toBe( '/media/narrow.avif' );
		expect( materialized.mediaReplacements.get( wide.sourceUrl ) ).toBe( '/media/wide.avif' );
	} );

	it( 'keeps a bounded rendition in place of an oversized original of the same crop', () => {
		const dir = tempDir( 'media-same-crop-ceiling-' );
		const homepage = join( dir, 'home.html' );
		const small = candidate( dir, 'small.avif', 'https://cdn.example/bg/w_1000,h_1700/bg.png', 300_000, 1700 );
		const large = candidate( dir, 'large.avif', 'https://cdn.example/bg/w_1440,h_2448/bg.png', 400_000, 2448 );
		writeFileSync( homepage, `<main><img src="${ small.sourceUrl }"><img src="${ large.sourceUrl }"></main>` );
		for ( const [ crop, width, height, fill ] of [ [ small, 1000, 1700, 115 ], [ large, 1440, 2448, 108 ] ] as const ) {
			crop.imageAsset = {
				source_urls: [ crop.sourceUrl ], references: [], resolved_original: crop.sourceUrl,
				original: {
					source_url: crop.sourceUrl, content_type: 'image/avif', width, height,
					sha256: createHash( 'sha256' ).update( Buffer.alloc( crop.bytes, fill ) ).digest( 'hex' ),
				},
			};
		}
		const plan = planPortableMediaFamilies( [ { family: 'bg', candidates: [ small, large ] } ], 1024 * 1024, homepage );
		expect( plan.families[ 0 ].admitted.map( entry => entry.candidate.sourceUrl ) ).toEqual( [ small.sourceUrl ] );
	} );

	describe( 'crops of one family', () => {
		const rendition = ( dir: string, width: number, height: number, bytes: number, referenced = true ): PortableMediaCandidate => {
			const name = `photo-${ width }x${ height }.jpg`;
			const value = candidate( dir, name, `https://cdn.example/${ name }`, bytes, Math.max( width, height ), width % 251 );
			if ( ! referenced ) value.exactReferences = [];
			value.imageAsset = {
				source_urls: [ value.sourceUrl ], references: [], resolved_original: value.sourceUrl,
				original: { source_url: value.sourceUrl, content_type: 'image/jpeg', width, height,
					sha256: createHash( 'sha256' ).update( readFileSync( value.localPath ) ).digest( 'hex' ) },
			};
			return value;
		};
		const run = ( name: string, budget: number, build: ( dir: string ) => PortableMediaCandidate[][] ) => {
			const dir = tempDir( name );
			const homepage = join( dir, 'home.html' );
			writeFileSync( homepage, '<main></main>' );
			const families = build( dir ).map( ( candidates, index ) => ( { family: `family-${ index }`, candidates } ) );
			const plan = planPortableMediaFamilies( families, budget, homepage );
			expect( plan.selectedBytes ).toBeLessThanOrEqual( budget );
			const media = materializePortableMedia( {
				websiteDir: join( dir, 'website' ), plan, maxBytes: budget, failedMedia: [],
				retainedReferences: new Map( families.map( ( { family, candidates } ) => [ family, candidates.flatMap( value => value.exactReferences ) ] ) ),
			} );
			return {
				media,
				admitted: plan.families.map( decision => decision.admitted.map( entry => entry.candidate.dimension ) ),
				replacement: ( size: string ) => media.mediaReplacements.get( `https://cdn.example/photo-${ size }.jpg` ),
			};
		};

		it( 'reserves every referenced crop before upgrading any family', () => {
			const { admitted, media, replacement } = run( 'media-crops-', 1000, dir => [
				// Rendered near the wide crop's size, so one reservation would pick it.
				[ rendition( dir, 894, 392, 500 ), rendition( dir, 300, 200, 100 ) ].map( value => ( { ...value, renderedDimension: 800 } ) ),
				[ rendition( dir, 2000, 2000, 480 ), rendition( dir, 200, 200, 50 ) ],
			] );
			expect( admitted ).toEqual( [ [ 894, 300 ], [ 200 ] ] );
			expect( replacement( '894x392' ) ).toBe( '/media/photo-894x392.jpg' );
			expect( replacement( '300x200' ) ).toBe( '/media/photo-300x200.jpg' );
			expect( replacement( '2000x2000' ) ).toBe( '/media/photo-200x200.jpg' );
			expect( media.unresolvedMedia ).toEqual( [] );
			expect( media.portableMedia.blanked_count ).toBe( 0 );
		} );

		it( 'reserves one rendition for same-aspect references and serves both from it beside a wider crop', () => {
			const { admitted, replacement } = run( 'media-crop-sizes-', 450, dir => [
				[ rendition( dir, 894, 392, 300 ), rendition( dir, 600, 400, 200 ), rendition( dir, 300, 200, 100 ) ],
			] );
			expect( admitted ).toEqual( [ [ 894, 300 ] ] );
			expect( replacement( '600x400' ) ).toBe( '/media/photo-300x200.jpg' );
		} );

		it( 'upgrades a crop by replacing only its own reservation', () => {
			const { admitted, replacement } = run( 'media-crop-upgrade-', 520, dir => [
				[ rendition( dir, 894, 392, 300 ), rendition( dir, 600, 400, 200 ), rendition( dir, 300, 200, 100 ) ],
			] );
			expect( admitted ).toEqual( [ [ 894, 600 ] ] );
			expect( replacement( '300x200' ) ).toBe( '/media/photo-600x400.jpg' );
		} );

		it( 'reserves nothing for a crop no page references', () => {
			const { admitted } = run( 'media-crop-unreferenced-', 500, dir => [
				[ rendition( dir, 894, 392, 300 ), rendition( dir, 300, 200, 100, false ) ],
				[ rendition( dir, 2000, 2000, 900 ), rendition( dir, 200, 200, 50 ) ],
			] );
			expect( admitted ).toEqual( [ [ 894 ], [ 200 ] ] );
		} );

		it( 'blanks, reports and counts a referenced crop that does not fit', () => {
			const { admitted, media, replacement } = run( 'media-crop-lost-', 150, dir => [
				[ rendition( dir, 894, 392, 300 ), rendition( dir, 300, 200, 100 ) ],
			] );
			expect( admitted ).toEqual( [ [ 300 ] ] );
			expect( replacement( '300x200' ) ).toBe( '/media/photo-300x200.jpg' );
			expect( replacement( '894x392' ) ).toBe( TRANSPARENT_IMAGE_DATA_URL );
			expect( media.unresolvedMedia ).toEqual( [ {
				url: 'https://cdn.example/photo-894x392.jpg', error: 'blanked because the aggregate portable media limit was reached',
			} ] );
			expect( media.portableMedia.blanked_count ).toBe( 1 );
			expect( media.portablePathsBySource.has( 'https://cdn.example/photo-894x392.jpg' ) ).toBe( false );
		} );

		it( 'admits exactly the selected files when they all fit, without room for an extra reservation', () => {
			const { admitted, media } = run( 'media-crop-fits-', 400, dir => {
				const wide = rendition( dir, 894, 392, 300 );
				const card = rendition( dir, 300, 200, 100 );
				const unreferenced = rendition( dir, 600, 400, 200, false );
				for ( const value of [ card, unreferenced ] ) value.renderedDimension = 500;
				return [ [ wide, unreferenced, card ] ];
			} );
			expect( admitted ).toEqual( [ [ 894, 300 ] ] );
			expect( media.unresolvedMedia ).toEqual( [] );
		} );

		it( 'keeps one shared reservation for files without measured dimensions', () => {
			const { admitted } = run( 'media-crop-unknown-', 250, dir => [
				[ rendition( dir, 894, 392, 200 ), rendition( dir, 300, 200, 100 ) ].map( ( { imageAsset: _, ...value } ) => value ),
				[ rendition( dir, 200, 200, 150 ) ],
			] );
			expect( admitted ).toEqual( [ [ 300 ], [ 200 ] ] );
		} );
	} );

	it( 'rejects changed verified bytes even during baseline admission', () => {
		const dir = tempDir( 'media-integrity-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '' );
		const value = candidate( dir, 'image', 'https://cdn.example/image', 10, 100 );
		value.imageAsset = { source_urls: [ value.sourceUrl ], references: [], resolved_original: value.sourceUrl, original: { source_url: value.sourceUrl, content_type: 'image/png', sha256: 'changed' } };
		expect( () => planPortableMediaFamilies( [ { family: 'image', candidates: [ value ] } ], 10, homepage ) ).toThrow( /changed after verification/ );
	} );

	it( 'reuses one content hash without charging the budget twice', () => {
		const dir = tempDir( 'data-blocks-engine-capture-media-plan-dedupe-' );
		const homepage = join( dir, 'home.html' );
		writeFileSync( homepage, '<main></main>' );
		const first = candidate( dir, 'first.png', 'https://cdn.example/first.png', 400, 0, 7 );
		const second = candidate( dir, 'second.png', 'https://cdn.example/second.png', 400, 0, 7 );
		const plan = planPortableMediaFamilies(
			[
				{ family: second.sourceUrl, candidates: [ second ] },
				{ family: first.sourceUrl, candidates: [ first ] },
			],
			400,
			homepage,
		);
		expect( plan.families.every( ( decision ) => decision.outcome === 'selected' ) ).toBe( true );
		expect( plan.selectedBytes ).toBe( 400 );
		const contentHash = createHash( 'sha256' ).update( Buffer.alloc( 400, 7 ) ).digest( 'hex' );
		expect( plan.families.map( ( decision ) => decision.admitted ) ).toEqual( [
			[ { candidate: second, contentHash } ],
			[ { candidate: first, contentHash } ],
		] );
	} );
} );
