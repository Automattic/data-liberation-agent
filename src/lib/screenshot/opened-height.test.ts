import { existsSync } from 'node:fs';
import { chromium, type BrowserContextOptions, type Page } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureControlledDisclosure, captureTriggeredDialogs, windowHeightRuns } from './interaction-capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );
const DESKTOP: BrowserContextOptions = { viewport: { width: 800, height: 600 } };
/** A 320 px wide document on a 390 px wide screen: the page scale is 1.21875, and the window 542 px high. */
const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 660 }, isMobile: true, hasTouch: true };

/**
 * A menu whose script runs `size( menu )` each time it opens. `opening` runs
 * before that and can refuse; `resize` runs when the window changes. The id is
 * the case's own, because what a panel does is remembered by id.
 */
const source = ( id: string, size: string, { opening = '', resize = '' } = {} ) => `<!doctype html><meta name="viewport" content="width=320"><style id="sizes"></style>
<style>body{margin:0}#${ id }{position:fixed;inset:0 auto auto 0;width:220px;background:#eee}#${ id }[hidden]{display:none}#box{height:var(--box);overflow:auto}main{height:2000px}</style>
<header><button id="toggle" aria-label="Open menu" aria-haspopup="dialog" aria-controls="${ id }" aria-expanded="false" style="margin-left:230px">Menu</button></header><main>Body</main>
<div id="${ id }" role="dialog" aria-modal="true" hidden><button id="close" aria-label="Close">Close</button><div id="box"><a href="#one">One</a><a href="#two">Two</a></div></div>
<script>
const toggle = document.getElementById( 'toggle' ), sizes = document.getElementById( 'sizes' ), menu = document.getElementById( '${ id }' );
let openings = 0;
const size = () => { ${ size } };
const close = () => { menu.hidden = true; toggle.setAttribute( 'aria-expanded', 'false' ); };
const open = () => { openings++; ${ opening } size(); menu.hidden = false; toggle.setAttribute( 'aria-expanded', 'true' ); };
toggle.onclick = () => menu.hidden ? open() : close();
document.getElementById( 'close' ).onclick = close;
addEventListener( 'keydown', event => { if ( event.key === 'Escape' ) close(); } );
addEventListener( 'resize', () => { ${ resize } } );
</script>`;

const inline = ( value: string ) => `menu.style.setProperty( '--box', ${ value } );`;
const rule = ( id: string, value: string ) => `sizes.textContent = '#${ id }{--box:calc(' + ${ value } + 'px/var(--zoom, 1))}';`;

/** The heights the page was given at its own width, up to the one it started with. */
function watchHeights( page: Page ): number[] {
	const { width, height } = page.viewportSize()!;
	const heights: number[] = [];
	const setViewportSize = page.setViewportSize.bind( page );
	page.setViewportSize = size => {
		if ( size.width === width && ( size.height !== height || heights.length && heights.at( -1 ) !== height ) ) heights.push( size.height );
		return setViewportSize( size );
	};
	return heights;
}

const pageState = async ( page: Page ) => ( { html: await page.content(), viewport: page.viewportSize(), window: await page.evaluate( () => [ innerWidth, innerHeight, scrollX, scrollY ] ) } );

for ( const { name, html, stored, heights, options = DESKTOP } of [
	{ name: 'a style rule written only when it opens', html: source( 'rule', rule( 'rule', 'document.documentElement.clientHeight' ) ), stored: '--box: calc(100dvh/var(--zoom, 1))', heights: [ 463, 737, 600 ] },
	{ name: 'the same on a phone whose page is scaled', html: source( 'phone', rule( 'phone', 'document.documentElement.clientHeight' ) ), stored: '--box: calc(100dvh/var(--zoom, 1))', heights: [ 523, 797, 660 ], options: PHONE },
	{ name: 'a custom property set only when it opens', html: source( 'inline', inline( `innerHeight + 'px'` ) ), stored: '--box: 100dvh', heights: [ 463, 737, 600 ] },
	{ name: 'a length that also follows while it is open', html: source( 'live', inline( `innerHeight + 'px'` ), { resize: 'if ( ! menu.hidden ) size();' } ), stored: '--box: 100dvh', heights: [ 463, 737, 600 ] },
	{ name: 'a fixed length of that size', html: source( 'fixed', inline( `'600px'` ) ), stored: '--box: 600px', heights: [ 463, 600 ] },
	{ name: 'a length that follows one change only', html: source( 'clamped', inline( `Math.min( innerHeight, 600 ) + 'px'` ) ), stored: '--box: 600px', heights: [ 463, 737, 600 ] },
	{ name: 'other content when opened again', html: source( 'other', inline( `innerHeight + 'px'` ), { opening: `menu.lastChild.firstChild.textContent = openings > 1 ? 'Seen' : 'One';` } ), stored: '--box: 600px', heights: [ 463, 600 ] },
	{ name: 'a trigger that opens it only once', html: source( 'once', inline( `innerHeight + 'px'` ), { opening: 'if ( openings > 1 ) return;' } ), stored: '--box: 600px', heights: [ 463, 600 ] },
	{ name: 'no length of that size', html: source( 'none', inline( `( innerHeight - 1.5 ) + 'px'` ) ), stored: '--box: 598.5px', heights: [] },
	{ name: 'a viewport unit', html: source( 'unit', inline( `'100vh'` ) ), stored: '--box: 100vh', heights: [] },
] ) it.skipIf( skipBrowser )( `stores what follows the window height in an opened menu: ${ name }`, async ( { newContext } ) => {
	const context = await newContext( options );
	await installProbeIntrinsics( context );
	const capture = async ( remainingMs?: () => number ) => {
		const page = await context.newPage();
		await page.setContent( html );
		const resized = watchHeights( page );
		const state = ( await captureTriggeredDialogs( page, 'https://fixture.test/', { remainingMs } ) ).states.find( state => state.trigger.id === 'toggle' )!;
		return { resized, state, after: await pageState( page ) };
	};
	const without = await capture( () => 0 );
	expect( without.state ).toMatchObject( { status: 'captured', dialog: { role: 'dialog', presentation: 'modal', closeControl: { label: 'Close', path: [ 0 ] } } } );

	const { resized, state, after } = await capture();
	expect( `${ state.dialog!.html }\n${ state.dialog!.css ?? '' }`.replace( /--box:\s*/g, '--box: ' ) ).toMatch( new RegExp( `${ stored.replace( /[()]/g, '\\$&' ) }[;"]` ) );
	expect( resized ).toEqual( heights );
	// The probe changes those lengths and nothing else, in the record or in the page.
	expect( without.resized ).toEqual( [] );
	const recorded = ( { dialog, ...rest }: typeof state ) => ( { ...rest, dialog: { ...dialog, htmlBytes: 0, html: dialog!.html.replaceAll( '100dvh', '600px' ), css: dialog!.css?.replace( '100dvh', `${ options === PHONE ? 541 : 600 }px` ) } } );
	expect( recorded( state ) ).toEqual( recorded( without.state ) );
	const settled = ( html: string ) => name.startsWith( 'other content' ) ? html.replace( 'Seen', 'One' ) : html;
	expect( { ...after, html: settled( after.html ) } ).toEqual( without.after );
}, 90_000 );

it.skipIf( skipBrowser )( 'does not open a menu again on a later page that shows the same one', async ( { newContext } ) => {
	const context = await newContext( DESKTOP );
	await installProbeIntrinsics( context );
	const heights: number[][] = [];
	for ( const title of [ 'Home', 'About' ] ) {
		const page = await context.newPage();
		await page.setContent( source( 'shared', inline( `innerHeight + 'px'` ) ).replace( 'Body', title ).replace( `href="#${ title === 'Home' ? 'one' : 'two' }"`, '$& aria-current="page"' ) );
		heights.push( watchHeights( page ) );
		const { states } = await captureTriggeredDialogs( page, 'https://fixture.test/' );
		expect( states.find( state => state.trigger.id === 'toggle' )!.dialog!.html ).toContain( '--box: 100dvh;' );
	}
	expect( heights ).toEqual( [ [ 463, 737, 600 ], [] ] );
}, 90_000 );

it.skipIf( skipBrowser )( 'opens a menu again on one of two pages captured at once, and not near the end of the time budget', async ( { newContext } ) => {
	const context = await newContext( DESKTOP );
	await installProbeIntrinsics( context );
	const capture = async ( id: string ) => {
		const page = await context.newPage();
		await page.setContent( source( id, inline( `innerHeight + 'px'` ) ) );
		const heights = watchHeights( page );
		const { states } = await captureTriggeredDialogs( page, 'https://fixture.test/' );
		return { heights, box: /--box: ([^;]+);/.exec( states.find( state => state.trigger.id === 'toggle' )!.dialog!.html )![ 1 ] };
	};
	const both = await Promise.all( [ capture( 'atonce' ), capture( 'atonce' ) ] );
	expect( both.map( ( { box } ) => box ) ).toEqual( [ '100dvh', '100dvh' ] );
	expect( both.flatMap( ( { heights } ) => heights ) ).toEqual( [ 463, 737, 600 ] );

	const browser = context.browser()!;
	const run = windowHeightRuns.get( browser );
	try {
		windowHeightRuns.set( browser, { known: new Map(), abandonAt: Date.now() + 20_000 } );
		expect( await capture( 'late' ) ).toEqual( { heights: [], box: '600px' } );
	} finally {
		windowHeightRuns.set( browser, run! );
	}
}, 90_000 );

it.skipIf( skipBrowser )( 'stores what follows the window height in a disclosure', async ( { newPage } ) => {
	const capture = async ( heights?: { remainingMs: () => number } ) => {
		const page = await newPage( DESKTOP );
		await page.setContent( source( 'disclosed', inline( `innerHeight + 'px'` ) ) );
		const captured = await captureControlledDisclosure( page, '#toggle', heights );
		return { captured, after: await pageState( page ) };
	};
	const without = await capture( { remainingMs: () => 0 } );
	const { captured, after } = await capture();
	expect( captured.evidence?.dialog?.html ).toContain( '--box: 100dvh;' );
	expect( { ...captured, evidence: undefined } ).toEqual( { ...without.captured, evidence: undefined } );
	expect( captured.restored ).toBe( true );
	expect( after ).toEqual( without.after );
}, 90_000 );
