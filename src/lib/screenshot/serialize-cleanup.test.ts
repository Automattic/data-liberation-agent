
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { capturePageHtml } from './page-serialization.js';
import { applySourceCleanup, cleanupPolicy, sweepSourceCleanup } from '../source-cleanup.js';

it( 'keeps head metadata in the head when a script inserted flow content there', async ({ newPage }) => {
	const page = await newPage();
	await page.setContent( '<html><head><base href="https://fixture.example/"><meta name="description" content="Member"><title>Member title</title></head><body><main>Content</main></body></html>' );
	await page.evaluate( () => {
		const frame = document.createElement( 'iframe' );
		frame.id = 'runtime-frame';
		document.head.prepend( frame );
	} );
	const html = await capturePageHtml( page );
	// Repair is serialization-only: do not reparent the source runtime's nodes.
	expect( await page.locator( 'head > iframe' ).count() ).toBe( 1 );
	const copy = await newPage();
	await copy.setContent( html );
	expect( await copy.locator( 'head > title' ).textContent() ).toBe( 'Member title' );
	expect( await copy.locator( 'head > meta[name="description"]' ).getAttribute( 'content' ) ).toBe( 'Member' );
	expect( await copy.locator( 'head > base' ).getAttribute( 'href' ) ).toBe( 'https://fixture.example/' );
	expect( await copy.locator( 'body > iframe#runtime-frame' ).count() ).toBe( 1 );
	expect( await copy.locator( 'body > main' ).textContent() ).toBe( 'Content' );
}, 30_000 );

// A source widget can mount after the pre-serialization sweep, while capture
// still waits on the document (here a pending video source). Once the cleanup
// observer has spent its budget, only a sweep inside the serializing task
// keeps the widget out of the saved document.
it( 'serializes without a cleanup match that mounted after the last sweep', async ({ newPage }) => {

	{
		const page = await newPage();
		await page.setContent( '<main><p>Content</p><video></video></main>' );
		await applySourceCleanup( page, cleanupPolicy( [ { id: 'chat', category: 'provider-service', selector: '.chat-widget' } ] ) );
		await page.evaluate( () => ( window as unknown as { __dlaCleanup: { observer: MutationObserver } } ).__dlaCleanup.observer.disconnect() );
		await sweepSourceCleanup( page );
		await page.evaluate( () => setTimeout( () => document.body.insertAdjacentHTML( 'beforeend', '<div class="chat-widget"><textarea></textarea></div>' ), 100 ) );
		const html = await capturePageHtml( page );
		expect( html ).toContain( 'Content' );
		expect( html ).not.toContain( 'chat-widget' );
	}
}, 30_000 );

// A framework component re-mounts its banner when cleanup removes it. Removing
// the re-mounted copy again fights the runtime (a free Wix site's React locked
// up this way and every route stopped responding). Cleanup removes each match
// once, hides what the runtime puts back, and serialization still omits it.
it( 'hides a match the source runtime re-renders instead of removing it again', async ({ newPage }) => {

	{
		const page = await newPage();
		await page.setContent( `<main><p>Owner content</p></main>
			<aside class="promo-bar">Static promo one</aside><aside class="promo-bar">Static promo two</aside>
			<div id="banner-host"></div>
			<script>
				window.mounts = 0;
				const host = document.getElementById( 'banner-host' );
				const mount = () => {
					const bar = document.createElement( 'div' );
					bar.className = 'promo-bar';
					bar.textContent = 'Runtime promo';
					host.append( bar );
					window.mounts++;
				};
				mount();
				new MutationObserver( () => { if ( ! host.querySelector( '.promo-bar' ) ) mount(); } ).observe( host, { childList: true } );
			</script>` );
		await applySourceCleanup( page, cleanupPolicy( [ { id: 'promo', category: 'source-attribution', selector: '.promo-bar' } ] ) );
		await page.waitForTimeout( 300 );
		const live = await page.evaluate( () => ( {
			mounts: ( window as unknown as { mounts: number } ).mounts,
			staticLeft: document.querySelectorAll( 'aside.promo-bar' ).length,
			hidden: Array.from( document.querySelectorAll( '#banner-host .promo-bar' ), ( bar ) => getComputedStyle( bar ).display ),
		} ) );
		// Mounted once by the page, re-mounted once after the only removal.
		expect( live.mounts ).toBe( 2 );
		expect( live.staticLeft ).toBe( 0 );
		expect( live.hidden ).toEqual( [ 'none' ] );
		const html = await capturePageHtml( page );
		expect( html ).toContain( 'Owner content' );
		expect( html ).not.toContain( 'class="promo-bar"' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-cleanup-hidden' );
	}
}, 30_000 );
