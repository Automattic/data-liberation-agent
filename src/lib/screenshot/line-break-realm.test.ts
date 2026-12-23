import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { releasableBreakRuns } from './line-break-decisions.js';
import { collectLineBreakRuns, verifyReleasedBreaks } from './line-break-facts.js';

// Sized in characters, so the text wraps alike in every monospace font.
const line = 'width:16ch;font:20px/1.5 monospace;white-space:nowrap;margin:0';
const body = ( wide: boolean ) => `
	<p id="wraps" style="${ line }"><b>alpha bravo</b><b>${ wide ? ' ' : '<br>' }</b><b>charlie delta</b></p>
	<p id="shrinks" style="${ line };width:max-content">golf hotel${ wide ? ' ' : '<br>' }india juliet</p>
	<p id="authored" style="${ line }">kilo<br>lima</p>`;

// The collectors read and try the page through the capture's probe realm, and
// leave the source's own nodes where they were.
it( 'verifies released breaks by layout and restores the page', async ( { newContext } ) => {
	const context = await newContext();
	await installProbeIntrinsics( context );
	const page = await context.newPage();
	await page.setContent( body( true ).replaceAll( 'width:16ch', 'width:40ch' ) );
	const wide = await page.evaluate( collectLineBreakRuns, {} );
	await page.setContent( body( false ) );
	const narrow = await page.evaluate( collectLineBreakRuns, {} );
	const runs = releasableBreakRuns( [ wide, narrow ] );
	// The self-sized run looks wrapped from its lines alone.
	expect( runs.map( run => run.key ) ).toEqual( [ 'alphabravocharliedelta', 'golfhotelindiajuliet' ] );
	const breaks = await page.evaluateHandle( () => [ ...document.querySelectorAll( 'br' ) ] );
	const before = await page.content();
	expect( ( await page.evaluate( verifyReleasedBreaks, runs ) ).map( run => [ run.key, run.whiteSpace ] ) ).toEqual( [ [ 'alphabravocharliedelta', 'normal' ] ] );
	expect( await page.content() ).toBe( before );
	expect( await breaks.evaluate( nodes => nodes.every( node => node.isConnected ) ) ).toBe( true );
} );
