import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { mountWixComments, wixBlogStatsLoaded } from './comments-mount.js';

// The runtime swaps the slot when it is on screen: placeholder, empty provider, widget.
const post = ( slot: string ) => `<main><div style="height:4000px"></div><div id="slot">${ slot }</div></main>`;
const runtime = `<script>new IntersectionObserver(([entry],observer)=>{
	if(!entry.isIntersecting)return;observer.disconnect();const slot=document.getElementById('slot');
	setTimeout(()=>{slot.innerHTML='<div><section><div><div data-hook="tpa-components-provider"></div></div></section></div>';
	setTimeout(()=>{slot.querySelector('[data-hook]').innerHTML='<section data-hook="wc-root 6a54"><h2>Comments</h2></section>'},300)},200)
}).observe(document.getElementById('slot'))</script>`;
const placeholder = '<div data-hook="comments-section-placeholder"></div>';

it( 'mounts the comments widget the scroll-through passed too quickly', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( post( placeholder ) + runtime );
	expect( await mountWixComments( page ) ).toBe( 'mounted' );
	expect( await page.locator( '#slot h2' ).textContent() ).toBe( 'Comments' );
	expect( await mountWixComments( page ) ).toBe( 'none' );
} );

it( 'stops at the bound when the widget never mounts', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( post( placeholder ) );
	const started = Date.now();
	expect( await mountWixComments( page, 300 ) ).toBe( 'pending' );
	expect( Date.now() - started ).toBeLessThan( 3_000 );
} );

it( 'waits for the reactions a post shows a grey bar for', async ( { newPage } ) => {
	const page = await newPage();
	await page.setContent( '<div data-hook="skeleton-loader">&nbsp;</div><script>setTimeout(()=>document.querySelector("[data-hook]").remove(),200)</script>' );
	expect( await wixBlogStatsLoaded( page ) ).toBe( true );
	await page.setContent( '<div data-hook="skeleton-loader">&nbsp;</div>' );
	expect( await wixBlogStatsLoaded( page, 200 ) ).toBe( false );
} );
