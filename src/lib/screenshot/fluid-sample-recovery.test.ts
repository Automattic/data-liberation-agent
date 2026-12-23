import { describe, expect } from 'vitest';
import { it, type BrowserFixtures } from '../../../test/browser.js';
import type { Page } from 'playwright';
import { learnAndApplyFluidGeometry, type FluidSeriesMemo } from './fluid-capture.js';
import { agreedReading, spikeReadings } from './fluid-capture-decisions.js';

/**
 * A banner whose script writes its height inline from the viewport width, as a
 * script holding room for a fixed header does: 88 on a phone, 176 at exactly
 * 768, 72 between, 144 above. `quirk` runs inside the debounced resize handler
 * and may replace `height`.
 */
const banner = ( quirk = '' ) => `<style>body{margin:0}</style>
	<section id="banner" style="position:relative;height:144px"><header>Neutral banner</header></section><main>Text</main>
	<script>
	const visits = {};
	const place = () => {
		const width = innerWidth;
		visits[width] = (visits[width] || 0) + 1;
		let height = width < 414 ? 88 : width < 768 ? 72 : width === 768 ? 176 : 144;
		${ quirk }
		document.querySelector('#banner').style.height = height + 'px';
	};
	let timer;
	addEventListener('resize', () => { clearTimeout(timer); timer = setTimeout(place, 50); });
	</script>`;

const HEIGHTS = { 390: 88, 600: 72, 768: 176, 1024: 144, 1440: 144 };

/** Learn the page, then read the banner in a script-free copy at each width. */
const learnFrom = async ( newPage: BrowserFixtures['newPage'], page: Page ) => {
	const memo: FluidSeriesMemo = new Map();
	const result = await learnAndApplyFluidGeometry( page, { settleMs: 0, memo } );
	const copy = await newPage( { javaScriptEnabled: false } );
	await copy.setContent( await page.content() );
	const heights: Record< string, number > = {};
	for ( const width of Object.keys( HEIGHTS ) ) {
		await copy.setViewportSize( { width: Number( width ), height: 900 } );
		heights[ width ] = Math.round( ( await copy.locator( '#banner' ).boundingBox() )!.height );
	}
	return { result, heights, memo };
};

describe( 'fluid sample recovery', () => {
	/** Never answers the rest wait's first evaluate at `width`, `times` times, as a starved renderer does. */
	const loseAnswers = ( page: Page, width: number, times: number ) => {
		const evaluate = page.evaluate.bind( page ) as ( ...args: unknown[] ) => Promise< unknown >;
		let lost = 0;
		page.evaluate = ( ( ...args: unknown[] ) => {
			if ( args[ 1 ] === 'data-liberation.unreachable-lazy-image' && page.viewportSize()!.width === width && lost < times ) {
				lost++;
				return new Promise( () => {} );
			}
			return evaluate( ...args );
		} ) as typeof page.evaluate;
		return () => lost;
	};

	// One real 5s evaluate bound (~10s). The whole sweep used to be dropped
	// with the width, freezing the height the capture width had.
	it( 'repeats a width whose rest wait was lost once', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( banner() );
		const lost = loseAnswers( page, 768, 1 );
		const { result, heights } = await learnFrom( newPage, page );
		expect( lost() ).toBe( 1 );
		expect( heights ).toEqual( HEIGHTS );
		expect( result.sampledWidths ).toContain( 768 );
		expect( result.lostWidths ).toBeUndefined();
	}, 60_000 );

	// Two 5s bounds (~15s).
	it( 'keeps every other width when one is lost for good, and says which', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( banner() );
		loseAnswers( page, 768, Infinity );
		const { result, heights, memo } = await learnFrom( newPage, page );
		expect( result.lostWidths ).toEqual( [ 768 ] );
		expect( result.sampledWidths ).not.toContain( 768 );
		expect( heights ).toMatchObject( { 390: 88, 600: 72, 1024: 144, 1440: 144 } );
		// Unproven series are never offered to sibling routes.
		expect( memo.size ).toBe( 0 );
	}, 60_000 );

	const learn = async ( newPage: BrowserFixtures['newPage'], quirk: string ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( banner( quirk ) );
		return learnFrom( newPage, page );
	};

	// Two adaptive sweeps of a tiny page (~10s each).
	it( 'replaces a stale height the source left at one width only on its first visit', async ( { newPage } ) => {
		const { result, heights } = await learn( newPage, 'if (width === 390 && visits[width] === 1) height = 160;' );
		expect( heights ).toEqual( HEIGHTS );
		expect( result.unstableWidths ).toBeUndefined();
	}, 60_000 );

	it( 'reports a width that never answers the same way twice and fits the others without it', async ( { newPage } ) => {
		const { result, heights, memo } = await learn( newPage, 'if (width === 390) height = 160 + 40 * visits[width];' );
		expect( result.unstableWidths ).toEqual( [ 390 ] );
		// The neighbouring observations carry the band; no reading of 390 does.
		expect( heights[ 390 ] ).toBe( 88 );
		expect( heights ).toMatchObject( { 600: 72, 768: 176, 1440: 144 } );
		// Unproven series are never offered to sibling routes.
		expect( memo.size ).toBe( 0 );
	}, 60_000 );

	it( 'finds readings that stand apart from both neighbours', () => {
		const series = ( values: Record< number, number > ) => Object.entries( values ).map( ( [ viewport, value ] ) => ( { viewport: Number( viewport ), value } ) );
		const widths = [ 360, 390, 414, 768 ];
		const spikes = ( values: Record< number, number > ) => spikeReadings( [ [ 'a:height', series( values ) ] ], widths ).map( spike => spike.width );
		expect( spikes( { 360: 88, 390: 160, 414: 72, 768: 72 } ) ).toEqual( [ 390 ] );
		expect( spikes( { 360: 88, 390: 20, 414: 72, 768: 72 } ) ).toEqual( [ 390 ] );
		// A step, a slope, a small wobble and a missing neighbour are not spikes.
		expect( spikes( { 360: 88, 390: 88, 414: 72, 768: 72 } ) ).toEqual( [] );
		expect( spikes( { 360: 36, 390: 39, 414: 41, 768: 77 } ) ).toEqual( [] );
		expect( spikes( { 360: 88, 390: 95, 414: 88, 768: 88 } ) ).toEqual( [] );
		expect( spikes( { 390: 160, 414: 72, 768: 72 } ) ).toEqual( [] );
	} );

	it( 'keeps the reading two visits agree on', () => {
		const at = ( value: number ) => ( { viewport: 390, value } );
		expect( agreedReading( at( 160 ), at( 88 ), at( 88 ) )?.value ).toBe( 88 );
		expect( agreedReading( at( 160 ), at( 88 ), at( 160 ) )?.value ).toBe( 160 );
		expect( agreedReading( at( 160 ), at( 88 ), at( 120 ) ) ).toBeNull();
		expect( agreedReading( at( 160 ), at( 88 ), undefined )?.value ).toBe( 160 );
	} );
} );
