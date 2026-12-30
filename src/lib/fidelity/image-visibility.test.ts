import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { observePage } from './check.js';
import { checkImageGeometry, checkLayoutGeometry } from './rendered-contract-checks.js';
import { scoreViewport } from './score.js';

const skipped = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );
describe.skipIf( skipped )( 'image visibility', () => {
	// About 10 s: two expired image reads.
	it( 'reads an image file again when time ran out, and says when it never could', async ({ serve, newPage }) => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100"/></svg>';
		const reads: Record< string, number > = {};
		const { origin } = await serve( ( request, response ) => {
			const path = request.url!;
			if ( request.headers[ 'sec-fetch-dest' ] === 'empty' ) {
				reads[ path ] = ( reads[ path ] ?? 0 ) + 1;
				if ( path === '/never.svg' || ( path === '/late.svg' && reads[ path ] === 1 ) ) return;
			}
			if ( path === '/gone.svg' ) { response.writeHead( 404 ); response.end(); return; }
			response.writeHead( 200, { 'content-type': path.endsWith( '.svg' ) ? 'image/svg+xml' : 'text/html', 'cache-control': 'no-store' } );
			response.end( path.endsWith( '.svg' ) ? svg : [ 'ready', 'late', 'never', 'gone' ].map( name => `<img src="/${ name }.svg" width="200" height="100" style="display:block">` ).join( '' ) );
		} );
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		await page.goto( origin );
		const { images } = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		expect( images.map( image => [ image.key, Boolean( image.assetHash ), image.unread ] ) ).toEqual( [
			[ 'ready', true, undefined ], [ 'late', true, undefined ], [ 'never', false, true ], [ 'gone', false, undefined ],
		] );
		expect( reads ).toEqual( { '/ready.svg': 1, '/late.svg': 2, '/never.svg': 2, '/gone.svg': 1 } );
	}, 45_000 );
	it( 'ignores transparent copies but still reports a changed crop on the painted image', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		const asset = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='274' height='212'%3E%3Crect width='274' height='212'/%3E%3C/svg%3E";
		const observe = () => observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		await page.setContent( `<div style="height:198px;overflow:hidden"><img src="${ asset }"></div>` );
		const source = await observe();
		await page.setContent( `<img src="${ asset }" width="288" height="212" style="position:absolute;opacity:0">
			<div style="display:contents;opacity:0"><img src="${ asset }" style="opacity:.5"></div>
			<div style="opacity:0"><img src="${ asset }" width="300"></div>` );
		const copy = await observe();
		expect( copy.images.map( image => image.width ) ).toEqual( [ 288, 274, 300 ] );
		expect( copy.widestImage ).toBe( 274 );
		expect( checkImageGeometry( source, copy ).failures?.[ 0 ] ).toContain( 'source 274x198 at (8,8), copy 274x212 at (8,8)' );
	} );
	it( 'keeps a fixed image in place when only the page behind it stops overflowing the phone', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 }, isMobile: true, hasTouch: true } );
		const asset = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='60'%3E%3Crect width='60' height='60'/%3E%3C/svg%3E";
		const observe = async ( overflow: string, place: string ) => {
			await page.setContent( `<!doctype html><meta name="viewport" content="width=device-width"><style>body{margin:0}</style>
				<div style="overflow-x:${ overflow }"><div style="width:460px;height:1200px"></div></div><img src="${ asset }" style="position:fixed;${ place }">` );
			return observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		};
		const source = await observe( 'visible', 'left:10px;bottom:20px' );
		const copy = await observe( 'auto', 'left:10px;bottom:20px' );
		expect( source.images[ 0 ].y ).toBeGreaterThan( copy.images[ 0 ].y + 100 );
		expect( checkImageGeometry( source, copy ) ).toEqual( {} );
		for ( const moved of [ 'left:10px;bottom:60px', 'left:60px;bottom:20px', 'left:10px;top:20px' ] ) {
			expect( checkImageGeometry( source, await observe( 'auto', moved ) ).failures?.[ 0 ], moved ).toContain( 'image geometry differs' );
		}
		expect( checkImageGeometry( source, await observe( 'auto', 'position:absolute;left:10px;top:820px' ) ).failures?.[ 0 ] ).toContain( 'image geometry differs' );
	} );
	it( 'crops an image by its frame where the frame is painted, rotated or not', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		const asset = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='380' height='430'%3E%3Crect width='380' height='430'/%3E%3C/svg%3E";
		const observe = async ( transform: string, figure: string ) => {
			await page.setContent( `<div style="width:400px;height:480px;margin:80px;overflow:hidden;transform:${ transform }"><figure style="margin:10px;width:380px;${ figure }"><img style="display:block" src="${ asset }"></figure></div>` );
			return observePage( page, page.url(), 1440, 0, null, undefined, undefined, true, true );
		};
		for ( const transform of [ 'none', 'rotate(-3deg)', 'scale(1.1)' ] ) {
			const source = await observe( transform, 'height:430px' );
			expect( checkImageGeometry( source, await observe( transform, 'height:430px;overflow:hidden' ) ).failures ?? [], transform ).toEqual( [] );
			expect( checkImageGeometry( source, await observe( transform, 'height:300px;overflow:hidden' ) ).failures ?? [], transform ).toHaveLength( 1 );
		}
	} );
	it( 'counts parked slides as missing even when the visible slide survives', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		const slide = ( color: string ) => `<img width="240" height="120" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Crect width='240' height='120' fill='${ color }'/%3E%3C/svg%3E">`;
		const observe = () => observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		await page.setContent( `${ slide( 'red' ) }<div style="opacity:0">${ slide( 'blue' ) }${ slide( 'green' ) }</div>` );
		const source = await observe();
		await page.setContent( slide( 'red' ) );
		expect( scoreViewport( source, await observe() ).failures[ 0 ] ).toContain( 'images 2 of 3 missing' );
	} );
	it( 'accepts linked image icons redrawn as Social Icons, one for one and by destination', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		const [ first, second ] = [ 'https://social.test/one/', 'https://social.test/two/' ];
		const at = ( index: number, style = '' ) => `style="position:absolute;top:20px;left:${ 20 + index * 60 }px;${ style }"`;
		const image = ( href: string, index: number ) => `<a href="${ href }" ${ at( index ) }><img width="51" height="51" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Ccircle r='${ 20 + index }'/%3E%3C/svg%3E"></a>`;
		// 48px, under the 50px image floor, as the largest Social Icons size draws it.
		const icon = ( href: string, index: number, { style = '', size = 48, item = 'wp-social-link' } = {} ) =>
			`<div class="${ item }" ${ at( index, style ) }><a href="${ href }"><svg width="${ size }" height="${ size }"><circle r="20"/></svg></a></div>`;
		const observe = async ( content: string[] ) => {
			await page.setContent( content.join( '' ) );
			return observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		};
		const linked = [ image( first, 0 ), image( second, 1 ) ];
		const oneMissing = [ 'images 1 of 2 missing' ];
		const cases: Array< [ name: string, source: string[], copy: string[], failures: string[] ] > = [
			[ 'both redrawn', linked, [ icon( first, 0 ), icon( second.slice( 0, -1 ), 1 ) ], [] ],
			[ 'one icon gone', linked, [ icon( first, 0 ) ], oneMissing ],
			[ 'another destination', linked, [ icon( first, 0 ), icon( 'https://social.test/other/', 1 ) ], oneMissing ],
			[ 'two images against one icon', [ image( first, 0 ), image( first, 1 ) ], [ icon( first, 0 ) ], oneMissing ],
			[ 'an icon the source already drew', [ icon( first, 1 ), ...linked ], [ icon( first, 1 ), icon( second, 1 ) ], oneMissing ],
			[ 'invisible icon', linked, [ icon( first, 0 ), icon( second, 1, { style: 'opacity:0' } ) ], oneMissing ],
			[ 'another size', linked, [ icon( first, 0 ), icon( second, 1, { size: 40 } ) ], oneMissing ],
			[ 'moved icon', linked, [ icon( first, 0 ), icon( second, 3 ) ], [ 'image geometry differs for 1 matched' ] ],
			[ 'other linked SVGs', linked, [ icon( first, 0, { item: '' } ), icon( second, 1, { item: '' } ) ], [ 'widest image none', 'images 2 of 2 missing' ] ],
		];
		for ( const [ name, before, after, expected ] of cases ) {
			const source = await observe( before ), copy = await observe( after );
			const failures = [ ...scoreViewport( source, copy ).failures, ...checkImageGeometry( source, copy ).failures ?? [] ];
			expect( failures, name ).toEqual( expected.map( failure => expect.stringContaining( failure ) ) );
		}
	}, 30_000 );
	it( 'compares an older frozen width against the same layout including transparent artwork', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		await page.setContent( `<svg width="160" height="90"><rect width="160" height="90"/></svg>
			<svg width="320" height="90" style="opacity:0"><rect width="320" height="90"/></svg>
			<div style="width:280px;height:90px;opacity:0;background:url(data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=)"></div>` );
		const copy = await observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		const legacy = { ...copy, widestImage: 320, layoutWidestImage: undefined,
			backgrounds: copy.backgrounds?.map( ( { x, y, width, height } ) => ( { x, y, width, height } ) ) };
		expect( copy.widestImage ).toBe( 160 );
		expect( scoreViewport( legacy, copy ).failures ).toEqual( [] );
		expect( checkLayoutGeometry( legacy, copy ).failures ?? [] ).toEqual( [] );
	} );
	it( 'expects a CSS background only where its file loads', async ({ newPage }) => {
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		const loads = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', dead = 'data:image/gif;base64,AA==';
		const observe = async ( ...urls: string[] ) => {
			await page.setContent( `<div style="width:300px;height:180px;background-image:${ urls.map( url => `url(${ url })` ).join() || 'none' }"></div>` );
			return observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
		};
		const without = await observe();
		expect( checkLayoutGeometry( await observe( dead ), without ).failures ?? [] ).toEqual( [] );
		for ( const source of [ await observe( loads ), await observe( dead, loads ) ] )
			for ( const copy of [ without, await observe( dead ) ] )
				expect( checkLayoutGeometry( source, copy ).failures ).toEqual( [ expect.stringContaining( 'background geometry differs for 1' ) ] );
	} );
	it( 'compares CSS hero backgrounds with native cover images and detects a dropped or shrunken hero', async ({ newPage }) => {

		const page = await newPage();
		{
			const asset = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1440' height='300'%3E%3Crect width='1440' height='300' fill='blue'/%3E%3C/svg%3E";
			const fixture = ( hero: string ) => `<style>body{margin:0}.hero{height:300px;width:100%}.hero img{width:100%;height:100%;object-fit:cover}.logo{width:min(440px,calc(100% - 48px));height:80px}</style>${ hero }<img class="logo" src="${ asset }">`;
			const observe = ( width: number ) => observePage( page, page.url(), width, 0, null, undefined, undefined, true, true );
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( fixture( `<div class="hero" style="background:linear-gradient(transparent,transparent),url(&quot;${ asset }&quot;) center/cover"></div>` ) );
				const source = await observe( width );
				await page.setContent( fixture( `<div class="hero"><img class="wp-block-cover__image-background" src="${ asset }"></div>` ) );
				const candidate = await observe( width );
				const widestFailures = ( observation: typeof candidate ) => scoreViewport( source, observation ).failures.filter( failure => failure.startsWith( 'widest image' ) );
				expect( widestFailures( candidate ) ).toEqual( [] );
				expect( source.widestImage ).toBe( width );
				await page.locator( '.hero' ).evaluate( element => { ( element as HTMLElement ).style.width = '200px'; } );
				expect( widestFailures( await observe( width ) ) ).not.toEqual( [] );
				await page.locator( '.hero' ).evaluate( element => element.remove() );
				expect( widestFailures( await observe( width ) ) ).not.toEqual( [] );
			}
		}
	}, 30_000 );
	it( 'measures an image whose overflow-hidden ancestor is display:contents, which generates no clipping box', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		{
			const asset = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1440' height='600'%3E%3Crect width='1440' height='600' fill='blue'/%3E%3C/svg%3E";
			const fixture = ( display: string ) => `<style>body{margin:0}.slide{position:relative;height:600px;overflow:hidden}
				.frame{display:${ display };overflow:hidden;margin:0}.slide img{width:100%;height:600px}</style>
				<div class="slide"><figure class="frame"><a style="display:block"><img src="${ asset }"></a></figure></div>`;
			const observe = () => observePage( page, page.url(), 1440, 0, null, undefined, undefined, true, true );
			await page.setContent( fixture( 'block' ) );
			const source = await observe();
			expect( source.widestImage ).toBe( 1440 );
			await page.setContent( fixture( 'contents' ) );
			const copy = await observe();
			expect( copy.widestImage ).toBe( 1440 );
			expect( scoreViewport( source, copy ).failures.filter( failure => failure.startsWith( 'widest image' ) ) ).toEqual( [] );
			// A real zero-width clip still hides the image.
			await page.setContent( fixture( 'block;width:0' ) );
			expect( ( await observe() ).widestImage ).toBeNull();
		}
	}, 30_000 );
	it( 'ignores parked cards, including cards clipped inside the viewport, but detects a visible decode regression', async ({ newPage }) => {

		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		{
			await page.route( 'https://fixture.test/**', route => route.fulfill( { status: 404, body: '' } ) );
			const card = ( name: string, sized: boolean ) => `<img loading="lazy" src="https://fixture.test/${ name }.png" ${ sized ? 'width="100" height="100"' : '' }>`;
			await page.setContent( `<style>
				body{margin:0} .rail{width:180px;display:flex;overflow-x:auto}
				.spacer{flex:0 0 300px} img{flex:none} .far{margin-left:552px}
			</style><img id="hero" width="100" height="100" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100' height='100'%3E%3C/svg%3E">
			<div class="rail"><div class="spacer"></div>${ card( 'clipped', true ) }</div>
			<div class="rail"><div class="spacer far"></div>${ card( 'far', true ) }${ card( 'intrinsic', false ) }</div>` );
			const observe = () => observePage( page, page.url(), 390, 0, null, undefined, undefined, true, true );
			const source = await observe();
			expect( source.images ).toHaveLength( 1 );
			expect( source.images[ 0 ].decoded ).toBe( true );
			expect( await page.locator( '.far + img' ).evaluate( ( image: HTMLImageElement ) => image.naturalWidth ) ).toBe( 0 );
			// Materialization can leave lazy cards without intrinsic boxes. They
			// must not become missing images when neither side paints the rail.
			await page.locator( '.rail img' ).evaluateAll( images => images.forEach( image => {
				image.removeAttribute( 'width' ); image.removeAttribute( 'height' );
			} ) );
			const copy = await observe();
			expect( scoreViewport( source, copy ).pass ).toBe( true );
			await page.locator( '#hero' ).evaluate( ( image: HTMLImageElement ) => { image.src = 'https://fixture.test/broken.png'; } );
			const broken = await observe();
			expect( broken.images ).toHaveLength( 1 );
			expect( scoreViewport( source, broken ).failures ).toContain( 'images 1 visible image(s) pending or failed decoding' );
			expect( scoreViewport( broken, broken ).pass ).toBe( true );
		}
	}, 30_000 );
} );
