import { load } from 'cheerio';
import { expect, it } from 'vitest';
import { capture } from './capture.js';
import { mergeViewportEntranceStates, VIEWPORT_ENTRANCE_ATTRIBUTE, withViewportEntrances } from '../../lib/viewport-entrances.js';

it( 'names only the source hooks to carry from a Wix interaction host, including empty hosts', () => {
	const $ = load( capture.canonicalizeHtml!( `<div id="ordinary" data-interact-hover="ordinary"><i data-motion-part="icon"></i></div>
		<wix-interact-element id="icon" data-hook="builder-only" data-interact-hover="x" data-interact-click="y"><svg data-motion-part="icon"></svg></wix-interact-element>
		<wix-interact-element id="empty"><div><span data-interact-enter="x"></span></div></wix-interact-element>
		<wix-interact-element id="unrelated" data-interact-hover="x"><span></span></wix-interact-element>` ), {}, false );
	const attribute = 'data-blocks-engine-capture-interaction-host';
	expect( $( '#icon' ).attr( attribute ) ).toBe( 'data-interact-click data-interact-hover' );
	expect( $( '#icon svg' ).attr( 'data-motion-part' ) ).toBe( 'icon' );
	expect( $( '#empty' ).attr( attribute ) ).toBe( '' );
	expect( $( '#ordinary, #unrelated' ).filter( `[${ attribute }]` ) ).toHaveLength( 0 );
} );

it( 'names the direction of a Wix menu\'s scroll controls whatever their captured visibility', () => {
	const $ = load( capture.canonicalizeHtml!( `<nav><ul><li><a href="/">Home</a></li></ul><div>
		<div id="left" data-menu-scroll-action="page" data-testid="scrollPageToTheLeft" data-hidden="true"></div>
		<div id="right" data-menu-scroll-action="page" data-testid="scrollPageToTheRight" data-hidden="false"></div></div></nav>
		<div id="ordinary" data-testid="scrollPageToTheRight"></div>` ), {}, false );
	const attribute = 'data-blocks-engine-capture-scroll-direction';
	expect( $( '#left' ).attr( attribute ) ).toBe( '-1' );
	expect( $( '#right' ).attr( attribute ) ).toBe( '1' );
	expect( $( '#ordinary' ).attr( attribute ) ).toBeUndefined();
} );

it( 'carries exact inline Wix motion property names from the settled markup and recorded entrance poses', () => {
	const state = { attributes: { 'data-interact-enter': { before: null, after: 'done' }, style: { before: '--motion-left:177.14px', after: '--motion-Left:0px' } }, threshold: [ 0.15 ], rootMargin: '0px', repeat: false };
	const html = `<div id="entrance" ${ VIEWPORT_ENTRANCE_ATTRIBUTE }='${ JSON.stringify( state ) }' style="--motion-delay:100ms; --color:red"></div><div id="ordinary" style="--motion-left:9px"></div>`;
	const $ = load( withViewportEntrances( capture.canonicalizeHtml!( html ) ) );
	const evidence = $( '#entrance' ).attr( VIEWPORT_ENTRANCE_ATTRIBUTE )!;
	const customProperties = [ '--motion-Left', '--motion-delay', '--motion-left' ];
	expect( JSON.parse( evidence ) ).toEqual( { ...state, customProperties } );
	expect( JSON.parse( mergeViewportEntranceStates( JSON.stringify( state ), evidence )! ) ).toEqual( { ...state, customProperties } );
	expect( $( '#ordinary' ).attr( VIEWPORT_ENTRANCE_ATTRIBUTE ) ).toBeUndefined();
} );
