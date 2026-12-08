import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { markInitialScrollClasses } from './initial-document.js';
import { captureTriggeredDialogs } from './interaction-capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

// #2517. A sticky site header is in view at load. It slides away while the
// page scrolls down and slides back a moment after scrolling up stops. A
// product image holds an icon-only control. Probing it scrolls the page up to
// the control, so the header slides back in around the click. The header is
// persistent chrome: it is never the panel an unrelated control opened.
const page = ( { lightbox }: { lightbox: boolean } ) => `<!doctype html><style>
body{margin:0}main{height:3200px;padding-top:1200px;box-sizing:border-box}
#site-header{position:sticky;top:0;height:96px;background:#123;z-index:2}
#site-header.away{transform:translateY(-100%)}#site-header.back{transform:translateY(0)}
.product-image{position:relative;width:300px;height:300px;background:#ccc}
.expand{position:absolute;right:8px;bottom:8px;width:32px;height:32px;cursor:pointer}
#viewer{position:fixed;inset:0;background:rgba(0,0,0,.9);z-index:3}
</style>
<header id="site-header"><nav><a href="#about">About</a> <a href="#shop">Shop</a></nav></header>
<main><div class="product-image"><div class="expand" role="button" tabindex="0" aria-label="Enlarge" aria-haspopup="dialog"><svg viewBox="0 0 24 24" width="24" height="24"><path d="M4 4h6v2H6v4H4z"/></svg></div></div></main>
<script>
const header = document.getElementById('site-header');
let last = scrollY, settle;
addEventListener('scroll', () => {
  const down = scrollY > last;
  last = scrollY;
  if (down && scrollY > 96) { header.classList.remove('back'); header.classList.add('away'); return; }
  clearTimeout(settle);
  settle = setTimeout(() => header.classList.replace('away', 'back'), 300);
}, { passive: true });
const lightbox = ${ lightbox };
document.querySelector('.expand').addEventListener('click', () => {
  if (!lightbox) return;
  setTimeout(() => {
    if (document.getElementById('viewer')) return;
    const viewer = document.createElement('div');
    viewer.id = 'viewer'; viewer.setAttribute('role', 'dialog'); viewer.setAttribute('aria-modal', 'true'); viewer.setAttribute('aria-label', 'Image viewer');
    viewer.innerHTML = '<button type="button" aria-label="Close">x</button><img alt="Product" width="600" height="600">';
    document.body.appendChild(viewer);
  }, 900);
});
addEventListener('keydown', event => { if (event.key === 'Escape') document.getElementById('viewer')?.remove(); });
</script>`;

// One browser, two pages; about eight seconds.
it.skipIf( skipBrowser )( 'never records persistent chrome that slides back on scroll as the panel an icon-only control opened', async ( { newPage } ) => {
	const enlarge = async ( lightbox: boolean ) => {
		const browserPage = await newPage( { viewport: { width: 402, height: 681 } } );
		await browserPage.setContent( page( { lightbox } ) );
		// Load-time evidence is recorded at rest, before any capture scroll.
		await markInitialScrollClasses( browserPage );
		await browserPage.evaluate( () => scrollTo( 0, 2400 ) );
		await expect.poll( () => browserPage.locator( '#site-header' ).getAttribute( 'class' ) ).toBe( 'away' );
		const report = await captureTriggeredDialogs( browserPage, 'https://fixture.test/' );
		return report.states.find( state => state.trigger.label === 'Enlarge' );
	};
	const opened = await enlarge( true );
	expect( opened?.dialog?.selector ).not.toBe( '#site-header' );
	expect( opened ).toMatchObject( { status: 'captured', dialog: { selector: '#viewer', role: 'dialog' } } );
	const inert = await enlarge( false );
	expect( inert?.status ).toBe( 'no-dialog' );
	expect( inert?.dialog ).toBeUndefined();
}, 60_000 );
