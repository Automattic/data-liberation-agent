import { expect } from 'vitest';
import { it, test, type BrowserFixtures } from '../../../test/browser.js';
import { devices } from 'playwright';
import { checkRouteDeviceMode } from './device-mode-probe.js';
import { retryRouteDeviceCheck, RouteDeviceEvidence } from './device-mode.js';
import { documentsDiffer } from '../responsive-assembly.js';

it( 'inherits only rendered script proofs, preserves identity differences, and retries failed requests', async ({ serve, browser }) => {
	let failed = false;
	let scriptLoads = 0;
	const { server } = await serve(( req, res ) => {
		if ( req.url === '/retry' && ! failed ) { failed = true; req.socket.destroy(); return; }
		if ( req.url?.endsWith( '.js' ) ) {
			scriptLoads++;
			res.setHeader( 'content-type', 'application/javascript' );
			res.end( req.url === '/new.js' ? "if(/iPhone/.test(navigator.userAgent))document.body.classList.add('phone')" : '' );
			return;
		}
		res.setHeader( 'content-type', 'text/html' );
		if ( req.url === '/fit' ) {
			res.end( `<!doctype html><head><meta name="viewport" content="width=device-width, initial-scale=1"><script>addEventListener('DOMContentLoaded',()=>{const fit=()=>{let s=document.getElementById('t-style');if(!s){s=document.createElement('style');s.id='t-style';document.head.append(s)}s.textContent='#t{font-size:'+ (innerWidth<768?32:56) +'px!important}'};fit();addEventListener('resize',fit)})</script></head><body><h1 id="t">Strategy and Communication</h1><p>Body text.</p></body>` );
			return;
		}
		res.end( `<body><script nonce="${ req.headers[ 'user-agent' ] === 'Desktop' ? 'a' : 'b' }"></script><p>${ req.url === '/server' && /iPhone/.test( req.headers[ 'user-agent' ] ?? '' ) ? 'phone' : 'same' }</p><script src="${ req.url === '/client' ? '/new.js' : '/known.js' }"></script></body>` );
	});

	const port = ( server.address() as { port: number } ).port;

	{
		const base = `http://127.0.0.1:${ port }`;
		const args = {
			browser, desktop: { userAgent: 'Desktop' }, phone: devices[ 'iPhone 13' ]!, publicUrlsOnly: false,
			deviceEvidence: new RouteDeviceEvidence(),
			identityHeaders: { desktop: { 'user-agent': 'Desktop' }, mobile: { 'user-agent': devices[ 'iPhone 13' ]!.userAgent } },
		};
		const fit = await checkRouteDeviceMode( { ...args, url: `${ base }/fit` } );
		expect( fit ).toMatchObject( { mode: 'dual', reason: 'the phone profile has different runtime-injected style rules' } );
		const first = await checkRouteDeviceMode( { ...args, url: `${ base }/first` } );
		expect( first.mode ).toBe( 'reflow-only' );
		expect( first.inheritedFrom ).toBeUndefined();
		const loaded = scriptLoads;
		const known = await checkRouteDeviceMode( { ...args, url: `${ base }/known` } );
		expect( known.inheritedFrom ).toBe( `${ base }/first` );
		expect( known.serverHtml ).toBe( 'identical-after-normalization' );
		expect( scriptLoads ).toBe( loaded );
		// A confirmed identity difference is final: no second pair of source loads.
		expect( await checkRouteDeviceMode( { ...args, url: `${ base }/client` } ) ).toMatchObject( { mode: 'dual', attempts: 1, identityConfirmed: true } );
		expect( ( await checkRouteDeviceMode( { ...args, url: `${ base }/server` } ) ).mode ).toBe( 'dual' );
		const retry = await checkRouteDeviceMode( { ...args, url: `${ base }/retry` } );
		expect( retry.mode ).toBe( 'reflow-only' );
		expect( retry.attempts ).toBe( 2 );
	}
}, 60_000 );

it( 'retries a degraded rendered result before keeping dual', async () => {
	let attempts = 0;
	const result = await retryRouteDeviceCheck( async () => ++attempts === 1
		? { mode: 'dual', reason: 'degraded DOM', serverHtml: 'identical' }
		: { mode: 'reflow-only', reason: 'same settled DOM', serverHtml: 'identical' } );
	expect( result ).toMatchObject( { mode: 'reflow-only', attempts: 2 } );
} );

// #1366: a consent manager that orders its buttons by viewport width is not a second document.
const consentFixture = ( content: string ) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Consent device check</title>
<style>body{margin:0}#consent{position:fixed;inset:auto 0 0 0;background:#fff;padding:1rem}#consent .actions{display:flex}</style></head>
<body><div id="consent" role="dialog" aria-label="Cookie consent"><p>This website uses cookies.</p><div class="actions"></div></div>
<main><h1>Welcome</h1><p>A short paragraph of page content.</p></main>
<script>
const labels = innerWidth < 600 ? ['Accept all', 'Decline'] : ['Decline', 'Accept all'];
const actions = document.querySelector('#consent .actions');
for (const label of labels) {
  const button = document.createElement('button');
  button.id = 'consent-' + label.replace(' ', '-').toLowerCase(); button.textContent = label;
  if (label === 'Decline') button.append(document.createElement('div'));
  actions.append(button);
}
${ content }
</script></body></html>`;

it.for( [
	{ name: 'consent dialog reordered by width', route: '/consent', mode: 'reflow-only', differ: false },
	{ name: 'main content differs by width', route: '/content', mode: 'dual', differ: true },
] )( 'compares structure without consent overlays: $name', { timeout: 60_000 }, async ( { route, mode, differ }, { serve, browser, newContext } ) => {
	const { server } = await serve(( req, res ) => {
		res.setHeader( 'content-type', 'text/html' );
		res.end( consentFixture( req.url === '/content' ? "if (innerWidth < 600) document.querySelector('main').append(document.createElement('aside'), document.createElement('nav'));" : '' ) );
	});

	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }${ route }`;

	{
		const phone = devices[ 'iPhone 13' ]!;
		const decision = await checkRouteDeviceMode( { browser, url, desktop: { userAgent: 'Desktop' }, phone, publicUrlsOnly: false, deviceEvidence: new RouteDeviceEvidence() } );
		expect( decision.mode, decision.reason ).toBe( mode );
		const render = async ( { newContext }: Pick<BrowserFixtures, 'newContext'>, options: typeof phone | { userAgent: string } ) => {
			const context = await newContext( options );
			const page = await context.newPage();
			await page.goto( url );
			const html = await page.content();
			await context.close();
			return html;
		};
		expect( documentsDiffer( await render({ newContext },  { userAgent: 'Desktop' } ), await render({ newContext },  phone ) ) ).toBe( differ );
	}
} );

it( 'finds the switch past many narrower breakpoints and a popup that opens in between', { timeout: 60_000 }, async ( { serve, browser } ) => {
	const boundaries = [ 399, 420, 479, 529, 600, 767, 1023, 1299 ].map( width => `@media(max-width:${ width }px){.w${ width }{margin:0}}` ).join( '' );
	const { server } = await serve( ( _req, res ) => {
		res.setHeader( 'content-type', 'text/html' );
		res.end( `<!doctype html><meta name="viewport" content="width=device-width"><style>.popup{position:fixed;inset:0;visibility:hidden}${ boundaries }</style>
<main><h1>Shop</h1></main><div class="popup"><p>Ten percent off</p></div><script>
if (innerWidth < 768) document.querySelector('main').append(document.createElement('aside'), document.createElement('nav'));
if (innerWidth > 480 && innerWidth < 700) document.querySelector('.popup').classList.add('popup-open');
</script>` );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	const decision = await checkRouteDeviceMode( { browser, url, desktop: { userAgent: 'Desktop', viewport: { width: 1440, height: 900 } }, phone: devices[ 'iPhone 13' ]!, publicUrlsOnly: false } );
	expect( decision ).toMatchObject( { mode: 'dual', switchWidth: 767 } );
	expect( decision ).not.toHaveProperty( 'middleLayout' );
} );
