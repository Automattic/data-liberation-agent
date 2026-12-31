import * as cheerio from 'cheerio';
import { expect, it } from 'vitest';
import { reconcileDeviceDocuments } from './device-reconciliation.js';
import type { DeviceDocumentSelection } from './document-selection.js';

it( 'keeps differently sized image crops scoped to their captured device, not their pixel density', () => {
	const selection: DeviceDocumentSelection = {
		kind: 'device', id: 'fixture', defaultDocument: 'desktop', documents: [ 'desktop', 'phone', 'tablet' ],
		rules: [ { userAgent: 'Phone', document: 'phone' }, { userAgent: 'Tablet', document: 'tablet' } ], evidence: 'Observed request identities',
	};
	const crop = ( name: string, width: number, height: number ) => `https://example-bakery.test/${ name }/v1/fill/w_${ width },h_${ height },q_85/${ name }.jpg`;
	const image = ( name: string, width: number, height: number, file: string ) =>
		`<img alt="${ name }" style="width:${ width }px;height:${ height }px;object-fit:cover" src="${ file }">`;
	const page = ( width: number, height: number, density: number ) => `<!doctype html><html><head></head><body><main id="main"><section id="recipes"><h2>Seasonal recipes</h2><a href="/recipes/rolls/"><baking-image class="recipe-cover" data-image-info="{}">${ image( 'rolls', width, height, crop( 'rolls', 300 * density, 168 * density ) ) }</baking-image></a></section><section id="daily"><h2>Daily recipes</h2>${ image( 'loaf', 300, 200, crop( 'loaf', 300 * Math.min( density, 2 ), 200 * Math.min( density, 2 ) ) ) }</section></main></body></html>`;
	const { body, reconciled } = reconcileDeviceDocuments( { desktop: page( 300, 168, 1 ), phone: page( 240, 135, 2 ), tablet: page( 300, 168, 3 ) }, selection );
	expect( [ ...reconciled ] ).toEqual( [ 'phone', 'tablet' ] );
	const $ = cheerio.load( body );
	// A host with two image children no longer describes one editable image.
	const links = $( '#recipes > a[href="/recipes/rolls/"]' );
	const hosts = links.children( 'baking-image.recipe-cover' );
	expect( links ).toHaveLength( 2 );
	for ( const link of links.toArray() ) {
		const host = $( link ).children( 'baking-image.recipe-cover' );
		expect( host ).toHaveLength( 1 );
		expect( host.children( 'img' ) ).toHaveLength( 1 );
	}
	const visibleRolls = ( device: string ) => hosts.children( 'img' ).filter( ( _, node ) =>
		! $( node ).closest( `[data-blocks-engine-capture-device-only]:not([data-blocks-engine-capture-device-only="${ device }"]), [data-blocks-engine-capture-device-hide~="${ device }"]` ).length );
	const phone = visibleRolls( 'phone' );
	expect( phone ).toHaveLength( 1 );
	expect( phone.attr( 'src' ) ).toBe( crop( 'rolls', 600, 336 ) );
	expect( phone.attr( 'style' ) ).toContain( 'width:240px;height:135px' );
	expect( phone.attr( 'srcset' ) ).toBeUndefined();
	for ( const device of [ 'desktop', 'tablet' ] ) {
		const image = visibleRolls( device );
		expect( image ).toHaveLength( 1 );
		expect( image.attr( 'srcset' ) ).toBe( `${ crop( 'rolls', 300, 168 ) } 1x, ${ crop( 'rolls', 900, 504 ) } 3x` );
	}
	const loaf = $( 'img[alt="loaf"]' );
	expect( loaf ).toHaveLength( 1 );
	expect( loaf.attr( 'srcset' ) ).toBe( `${ crop( 'loaf', 300, 200 ) } 1x, ${ crop( 'loaf', 600, 400 ) } 2x` );
} );
