import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { readResolvedPage } from '../site-includes.js';
import type { CapturedComponent } from './component-states.js';

/** `finder` gives its classes back when the page beside it is pressed; `stuck` never does, so its resting state is unproven. */
const box = ( id: string ) => `<div class="find" id="${ id }"><button type="button" aria-label="Open ${ id }">+</button>
<div class="clip"><form action="/results"><input name="q" placeholder="Look in ${ id }" aria-label="Look in ${ id }"></form></div></div>`;
const source = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
body{margin:0}.bar{display:flex;justify-content:space-between;padding:12px}.find{position:relative;width:250px;height:40px}.find button{display:none;width:40px;height:40px}
.clip{position:absolute;right:0;top:0;width:250px;height:40px;overflow:hidden}.clip input{width:250px;height:40px;box-sizing:border-box}
@media(max-width:700px){.find{width:40px}.find button{display:block;position:relative;z-index:2}.clip{width:8px;z-index:1}.find.wide .clip{width:250px;z-index:3}.bar.busy .name{opacity:0}}
</style></head><body><header><div class="bar"><strong class="name">Sample</strong>${ box( 'finder' ) }</div></header>
<main><h1>Sample page</h1><p>Some text.</p>${ box( 'stuck' ) }</main><script>
for (const find of document.querySelectorAll('.find')) {
	const field = find.querySelector('input'), bar = find.closest('.bar');
	find.querySelector('button').addEventListener('click', () => { find.classList.add('wide'); if (bar) bar.classList.add('busy'); field.focus(); });
	if (find.id === 'finder') document.addEventListener('click', event => { if (find.contains(event.target)) return; find.classList.remove('wide'); bar.classList.remove('busy'); });
}
</script></body></html>`;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports a button that widens and focuses a field already in the page', async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'field-reveal-' ) );
	let body = source;
	const { server } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( body );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }/`;
	try {
		await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'field-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const { components } = ( JSON.parse( readFileSync( join( root, 'interaction-states.json' ), 'utf8' ) ) as { pages: Array< { components: CapturedComponent[] } > } ).pages[ 0 ]!;
		expect( components.flatMap( component => component.fieldReveal ?? [] ) ).toEqual( [
			{ ancestors: [ { depth: 1, add: [ 'wide' ], remove: [] }, { depth: 2, add: [ 'busy' ], remove: [] } ] },
		] );
		body = readResolvedPage( join( root, 'website' ), join( root, 'website/index.html' ) );
		const page = await newPage( { viewport: { width: 390, height: 900 } } );
		await page.goto( url );
		const width = ( id: string ) => page.locator( `#${ id } .clip` ).evaluate( node => node.getBoundingClientRect().width );
		const button = page.getByRole( 'button', { name: 'Open finder' } );
		const field = page.locator( '#finder input' );
		expect( await width( 'finder' ) ).toBe( 8 );
		await button.click();
		expect( await width( 'finder' ) ).toBe( 250 );
		expect( await page.locator( '.name' ).evaluate( node => getComputedStyle( node ).opacity ) ).toBe( '0' );
		await page.keyboard.type( 'plum' );
		expect( await field.inputValue() ).toBe( 'plum' );
		await page.locator( 'h1' ).click();
		expect( await width( 'finder' ) ).toBe( 8 );
		await button.press( 'Enter' );
		expect( await width( 'finder' ) ).toBe( 250 );
		await page.getByRole( 'button', { name: 'Open stuck' } ).focus();
		expect( await width( 'finder' ) ).toBe( 8 );
		await page.getByRole( 'button', { name: 'Open stuck' } ).click();
		expect( await width( 'stuck' ) ).toBe( 8 );
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 240_000 );
