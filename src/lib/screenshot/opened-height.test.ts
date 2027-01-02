import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureControlledDisclosure, captureTriggeredDialogs } from './interaction-capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );
const HEIGHT = 600;

/** A menu whose script runs `size( menu )` when it opens and again on every resize, unless `resize` replaces that. */
const source = ( size: string, resize = 'if ( menu.isConnected ) size( menu );' ) => `<!doctype html><style id="sizes"></style>
<style>body{margin:0}#menu{position:fixed;inset:0 auto auto 0;width:300px;background:#eee}#box{height:var(--box);overflow:auto}</style>
<header><button id="toggle" aria-label="Open menu" aria-haspopup="dialog" aria-controls="menu" aria-expanded="false" style="margin-left:320px">Menu</button></header><main>Body</main>
<script>
const toggle = document.getElementById( 'toggle' ), sizes = document.getElementById( 'sizes' );
const menu = document.createElement( 'div' );
menu.id = 'menu'; menu.setAttribute( 'role', 'dialog' ); menu.setAttribute( 'aria-modal', 'true' );
menu.innerHTML = '<button id="close" aria-label="Close">Close</button><div id="box"><a href="#one">One</a><a href="#two">Two</a></div>';
const size = menu => { ${ size } };
const close = () => { menu.remove(); toggle.setAttribute( 'aria-expanded', 'false' ); };
const open = () => { size( menu ); document.body.append( menu ); toggle.setAttribute( 'aria-expanded', 'true' ); };
toggle.onclick = () => menu.isConnected ? close() : open();
menu.firstChild.onclick = close;
addEventListener( 'keydown', event => { if ( event.key === 'Escape' ) close(); } );
addEventListener( 'resize', () => { ${ resize } } );
</script>`;

const inline = ( value: string ) => `menu.style.setProperty( '--box', ${ value } );`;
const rule = ( value: string ) => `sizes.textContent = '#menu { --box: ' + ${ value } + '; }';`;

for ( const { name, page: html, stored, heights } of [
	{ name: 'a custom property', page: source( inline( `innerHeight + 'px'` ) ), stored: '--box: 100dvh', heights: [ 463, 737, 600 ] },
	{ name: 'inside calc() with another var()', page: source( inline( `'calc(' + innerHeight + 'px/var(--zoom, 1))'` ) ), stored: '--box: calc(100dvh/var(--zoom, 1))', heights: [ 463, 737, 600 ] },
	{ name: 'a style rule written for the menu', page: source( rule( `'calc(' + innerHeight + 'px/var(--zoom, 1))'` ) ), stored: '--box: calc(100dvh/var(--zoom, 1))', heights: [ 463, 737, 600 ] },
	{ name: 'a fixed length of that size', page: source( inline( `'600px'` ) ), stored: '--box: 600px', heights: [ 463, 600 ] },
	{ name: 'a menu whose content the resize changes', page: source( inline( `innerHeight + 'px'` ), `size( menu ); menu.lastChild.append( 'more' );` ), stored: '--box: 600px', heights: [ 463, 737, 600 ] },
	{ name: 'a menu the resize closes', page: source( inline( `innerHeight + 'px'` ), 'close();' ), stored: '--box: 600px', heights: [ 463, 600 ] },
	{ name: 'no length of that size', page: source( inline( `( innerHeight - 1.5 ) + 'px'` ) ), stored: '--box: 598.5px', heights: [] },
] ) it.skipIf( skipBrowser )( `stores what follows the window height in an opened menu: ${ name }`, async ( { newContext } ) => {
	const context = await newContext( { viewport: { width: 800, height: HEIGHT } } );
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	await page.setContent( html );
	const resized: number[] = [];
	const setViewportSize = page.setViewportSize.bind( page );
	page.setViewportSize = size => {
		if ( size.width === 800 && ( size.height !== HEIGHT || resized.length && resized.at( -1 ) !== HEIGHT ) ) resized.push( size.height );
		return setViewportSize( size );
	};
	const state = ( await captureTriggeredDialogs( page, 'https://fixture.test/' ) ).states.find( state => state.trigger.id === 'toggle' );
	// How the menu is captured and closes does not depend on the probe.
	expect( state ).toMatchObject( { status: 'captured', dialog: { selector: '#menu', role: 'dialog', presentation: 'modal', closeControl: { label: 'Close', path: [ 0 ] } } } );
	expect( state!.dialog!.html ).not.toContain( 'more' );
	expect( `${ state!.dialog!.html }\n${ state!.dialog!.css ?? '' }` ).toContain( `${ stored };` );
	expect( resized ).toEqual( heights );
	expect( page.viewportSize() ).toEqual( { width: 800, height: HEIGHT } );
	expect( await page.locator( '#menu' ).count() ).toBe( 0 );
}, 60_000 );

it.skipIf( skipBrowser )( 'stores what follows the window height in a disclosure', async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 800, height: HEIGHT } } );
	await page.setContent( source( inline( `innerHeight + 'px'` ) ) );
	const captured = await captureControlledDisclosure( page, '#toggle' );
	expect( captured.restored ).toBe( true );
	expect( captured.evidence?.dialog?.html ).toContain( '--box: 100dvh;' );
}, 60_000 );
