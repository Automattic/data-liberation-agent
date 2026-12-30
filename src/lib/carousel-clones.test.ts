import * as cheerio from 'cheerio';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { CAROUSEL_VIEWS_ATTRIBUTE, withoutCarouselClones } from './carousel-clones.js';
import { assembleResponsiveCapture } from './responsive-assembly.js';

const NAMES = [ 'Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo' ];

/** One infinite carousel as its script leaves it: `before` and `after` repeats around the authored slides. */
function carousel( { before, after, start, views, names = NAMES, mark = 'is-copy' }: { before: number; after: number; start: number; views: number; names?: string[]; mark?: string } ): string {
	const width = 100 / views;
	const slides = Array.from( { length: before + names.length + after }, ( _, position ) => {
		const index = position - before;
		const name = names[ ( index + names.length ) % names.length ];
		const copy = index < 0 || index >= names.length;
		const shown = index >= start && index < start + views;
		return `<div class="slide${ copy ? ` ${ mark }` : '' }" aria-hidden="${ ! shown }"><a href="/${ name }"><img src="/${ name }.png" alt="${ name }"><p>${ name }</p></a></div>`;
	} ).join( '' );
	return `<html><head><style>.list{overflow:hidden}.track{display:flex}.slide{flex:0 0 100%;min-width:0}@media(min-width:768px){.slide{flex-basis:50%}}@media(min-width:992px){.slide{flex-basis:33.3333%}}</style></head>`
		+ `<body><main><h1>Press</h1><div class="list"><div class="track" style="transform:translateX(-${ ( before + start ) * width }%)">${ slides }</div></div><p>After</p></main></body></html>`;
}

const wide = carousel( { before: 4, after: 5, start: -1, views: 3 } );
const middle = carousel( { before: 3, after: 5, start: 0, views: 2 } );
const phone = carousel( { before: 2, after: 5, start: 0, views: 1 } );
const documents = [ { html: wide, minWidth: 992 }, { html: middle, minWidth: 768 }, { html: phone, minWidth: 0 } ];
const slideNames = ( html: string ) => cheerio.load( html )( '.slide p' ).toArray().map( node => cheerio.load( node ).text() );

describe( 'carousel clones', () => {
	it( 'keeps each authored slide once and records the slides per view at every width', () => {
		const result = withoutCarouselClones( documents )!;
		for ( const [ index, html ] of result.entries() ) {
			expect( slideNames( html ) ).toEqual( [ 'Echo', 'Alpha', 'Bravo', 'Charlie', 'Delta' ] );
			const $ = cheerio.load( html );
			expect( JSON.parse( $( '.track' ).attr( CAROUSEL_VIEWS_ATTRIBUTE )! ) ).toEqual( [
				{ width: 992, framesPerView: 3, start: 0 }, { width: 768, framesPerView: 2, start: 1 }, { width: 1, framesPerView: 1, start: 1 },
			] );
			expect( $( '.slide[aria-hidden="false"] p' ).text() ).toBe( [ 'EchoAlphaBravo', 'AlphaBravo', 'Alpha' ][ index ] );
		}
	} );

	it( 'leaves a carousel alone when its repeats cannot be told from authored slides', () => {
		const unmarked = documents.map( document => ( { ...document, html: document.html.replaceAll( ' is-copy', '' ) } ) );
		expect( withoutCarouselClones( unmarked ) ).toBeUndefined();
		const authored = documents.map( document => ( { ...document, html: document.html.replace( '<p>Echo</p>', '<p>Something else</p>' ) } ) );
		expect( withoutCarouselClones( authored ) ).toBeUndefined();
	} );

	it( 'leaves carousels alone when no clone count differs or the slides differ', () => {
		expect( withoutCarouselClones( documents.map( document => ( { ...document, html: wide } ) ) ) ).toBeUndefined();
		const other = carousel( { before: 2, after: 5, start: 0, views: 1, names: [ 'Alpha', 'Bravo', 'Charlie', 'Delta', 'Foxtrot' ] } );
		expect( withoutCarouselClones( [ documents[ 0 ], documents[ 1 ], { html: other, minWidth: 0 } ] ) ).toBeUndefined();
	} );

	it( 'ships one document that rests on the source window at every width', async () => {
		const result = assembleResponsiveCapture( {
			rawDesktopHtml: wide, portableDesktopHtml: wide, rawMobileHtml: phone, portableMobileHtml: phone, switchWidth: 767,
			portableMiddleHtml: [ { html: middle, minWidth: 768, maxWidth: 991 } ],
		} );
		expect( result.evidence ).toMatchObject( { variants: 1 } );
		expect( slideNames( result.html ) ).toHaveLength( NAMES.length );
		const browser = await chromium.launch();
		try {
			for ( const [ width, source, expected ] of [ [ 390, phone, [ 'Alpha' ] ], [ 768, middle, [ 'Alpha', 'Bravo' ] ], [ 1440, wide, [ 'Echo', 'Alpha', 'Bravo' ] ] ] as const ) {
				const page = await browser.newPage( { viewport: { width, height: 600 } } );
				for ( const html of [ source, result.html ] ) {
					await page.setContent( html );
					expect( await page.evaluate( () => {
						const list = document.querySelector( '.list' )!.getBoundingClientRect();
						return [ ...document.querySelectorAll( '.slide' ) ].filter( slide => {
							const box = slide.getBoundingClientRect();
							const center = ( box.left + box.right ) / 2;
							return center > list.left && center < list.right;
						} ).map( slide => slide.textContent );
					} ) ).toEqual( expected );
				}
				await page.close();
			}
		} finally {
			await browser.close();
		}
	}, 60_000 );

	describe( 'when the script marks the centred slide from 992px up only', () => {
		const css = '.slide p{transform:scale(.75)}.slide.is-center p{transform:scale(1.2)}.slide:not(.is-center) img{opacity:.5}';
		// The script marks the middle of its window, here the first authored slide, and the matching far clones.
		const centred = wide.replace( /(<div class="slide)("[^>]*><a href="\/Alpha")/, '$1 is-center$2' );
		const input = ( desktop: string, style: string ) => ( {
			rawDesktopHtml: desktop, portableDesktopHtml: desktop.replace( '</head>', `${ style }</head>` ),
			rawMobileHtml: phone, portableMobileHtml: phone.replace( '</head>', `${ style }</head>` ), switchWidth: 767,
			portableMiddleHtml: [ { html: middle.replace( '</head>', `${ style }</head>` ), minWidth: 768, maxWidth: 991 } ],
		} );

		it( 'gives every document the same slide classes and records the ones in effect per view', () => {
			const result = withoutCarouselClones( [ { html: centred, minWidth: 992 }, ...documents.slice( 1 ) ] )!;
			const classes = result.map( html => cheerio.load( html )( '.slide' ).toArray().map( slide => slide.attribs.class ) );
			expect( classes[ 1 ] ).toEqual( classes[ 0 ] );
			expect( classes[ 2 ] ).toEqual( classes[ 0 ] );
			const alias = classes[ 0 ][ 1 ].split( ' ' )[ 1 ];
			expect( classes[ 0 ] ).toEqual( [ 'slide', `slide ${ alias }`, 'slide', 'slide', 'slide' ] );
			expect( alias ).toMatch( /^data-blocks-engine-capture-width-class-[a-f0-9]{12}-is-center$/ );
			expect( JSON.parse( cheerio.load( result[ 0 ] )( '.track' ).attr( CAROUSEL_VIEWS_ATTRIBUTE )! ) ).toEqual( [
				{ width: 992, framesPerView: 3, start: 0, states: [ alias ] }, { width: 768, framesPerView: 2, start: 1, states: [] }, { width: 1, framesPerView: 1, start: 1, states: [] },
			] );
		} );

		it.each( [ 'inline', 'linked' ] )( 'ships one document whose centred slide looks as the source does at every width (%s styles)', async kind => {
			const result = assembleResponsiveCapture( {
				...input( centred, kind === 'inline' ? `<style>${ css }</style>` : '<link rel="stylesheet" href="https://example.test/theme.css">' ),
				documentUrl: 'https://example.test/press/',
				readLinkedStylesheet: href => href === 'https://example.test/theme.css' ? css : undefined,
			} );
			expect( result.evidence ).toMatchObject( { variants: 1 } );
			expect( result.html ).not.toContain( 'width-class-contracts' );
			const browser = await chromium.launch();
			try {
				for ( const [ width, scale, opacity ] of [ [ 390, 0.75, '0.5' ], [ 768, 0.75, '0.5' ], [ 991, 0.75, '0.5' ], [ 992, 1.2, '1' ], [ 1440, 1.2, '1' ] ] as const ) {
					const page = await browser.newPage( { viewport: { width, height: 600 } } );
					await page.route( 'https://example.test/theme.css', route => route.fulfill( { contentType: 'text/css', body: css } ) );
					await page.setContent( result.html );
					expect( await page.evaluate( () => {
						const slide = [ ...document.querySelectorAll( '.slide' ) ].find( node => node.textContent === 'Alpha' )!;
						return [ new DOMMatrix( getComputedStyle( slide.querySelector( 'p' )! ).transform ).a, getComputedStyle( slide.querySelector( 'img' )! ).opacity ];
					} ), `${ width }px` ).toEqual( [ scale, opacity ] );
					await page.close();
				}
			} finally {
				await browser.close();
			}
		}, 60_000 );
	} );
} );
