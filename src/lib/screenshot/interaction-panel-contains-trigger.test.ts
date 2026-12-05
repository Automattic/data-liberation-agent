import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureTriggeredDialogs } from './interaction-capture.js';

const skipBrowser = Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() );

// A fixed site header that slides away while the page is scrolled down holds
// a cart control. Activating the cart brings the header back into view (its
// own class change) and mounts a side cart elsewhere a moment later. The
// header slid into view, but it contains the trigger and was rendered at rest:
// it is not the panel the cart opens.
const fixture = `<!doctype html><style>
body{margin:0}main{height:3000px}
#site-header{position:fixed;top:0;left:0;right:0;height:120px;background:#123;transition:none}
#site-header.away{transform:translateY(-200px)}
#side-cart{position:fixed;top:0;right:0;width:320px;height:100vh;background:#fff}
</style>
<header id="site-header" class="away"><nav><a href="/about">About</a><a href="/shop">Shop</a></nav>
<div><a id="cart" role="button" href="#" aria-label="Cart with 0 items">Cart</a></div></header>
<main><p>Body</p></main>
<script>
scrollTo(0, 1500);
document.getElementById('cart').addEventListener('click', event => {
  event.preventDefault();
  document.getElementById('site-header').classList.remove('away');
  setTimeout(() => {
    if (document.getElementById('side-cart')) return;
    const cart = document.createElement('aside');
    cart.id = 'side-cart'; cart.setAttribute('role', 'dialog'); cart.setAttribute('aria-label', 'Cart');
    cart.innerHTML = '<button type="button">Close</button><a href="/checkout">Checkout</a>';
    document.body.appendChild(cart);
  }, 300);
});
addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  document.getElementById('side-cart')?.remove();
  document.getElementById('site-header').classList.add('away');
});
</script>`;

it.skipIf( skipBrowser )( 'never resolves an ancestor of the trigger as the panel it opened', async ( { newPage } ) => {
	const page = await newPage( { viewport: { width: 1024, height: 768 } } );
	await page.setContent( fixture );
	const report = await captureTriggeredDialogs( page, 'https://fixture.test/' );
	const cart = report.states.find( state => state.trigger.id === 'cart' );
	expect( cart?.dialog?.selector ).not.toBe( '#site-header' );
	expect( cart ).toMatchObject( { status: 'captured', dialog: { selector: '#side-cart', role: 'dialog' } } );
}, 30_000 );
