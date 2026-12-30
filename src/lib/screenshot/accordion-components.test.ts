import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../../index.js';
import { readResolvedPage } from '../site-includes.js';
import type { CapturedComponent } from './component-states.js';

const names = [ 'alpha', 'beta', 'gamma', 'delta' ];
/** `rest`: the item open at rest. `after`: the answers shown once every other item was clicked in turn. */
const accordions = [
	{ id: 'one-open', rest: 0, mode: 'single', exclusive: true, after: [ 'delta' ] },
	{ id: 'all-closed', rest: -1, mode: 'single', exclusive: true, after: [ 'delta' ] },
	{ id: 'independent', rest: 1, mode: 'many', exclusive: false, after: names },
	// Opened items never close, so the resting state cannot be restored.
	{ id: 'one-way', rest: -1, mode: 'stuck', exclusive: undefined, after: [] },
];

const source = `<!doctype html><html><head><style>body{padding:20px}button{padding:10px}</style></head><body><main><h1>Help</h1>
${ accordions.map( ( { id, rest, mode } ) => `<section id="${ id }" data-rest="${ rest }" data-mode="${ mode }"></section>` ).join( '\n' ) }</main><script>
for (const group of document.querySelectorAll('section')) {
	const { rest, mode } = group.dataset, open = new Set([Number(rest)]);
	const items = ${ JSON.stringify( names ) }.map((name, index) => {
		const item = document.createElement('div');
		item.innerHTML = '<button type="button"><span>' + name + ' question</span></button>';
		item.firstChild.onclick = () => {
			const was = open.has(index);
			if (mode === 'single') open.clear();
			if (was && mode !== 'stuck') open.delete(index); else open.add(index);
			draw();
		};
		group.append(item);
		return item;
	});
	const draw = () => items.forEach((item, index) => {
		item.firstChild.setAttribute('aria-expanded', String(open.has(index)));
		const answer = item.querySelector('p');
		if (!open.has(index)) answer?.remove();
		else if (!answer) item.insertAdjacentHTML('beforeend', '<p>' + group.id + ' ' + ${ JSON.stringify( names ) }[index] + '</p>');
	});
	draw();
}
</script></body></html>`;

// One pipeline pass for every accordion (~15 seconds).
it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'exports every answer an accordion mounts on click, open and closed as at rest', async ( { serve, newPage } ) => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'accordion-components-' ) );
	let body = source;
	const { server } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.statusCode = 404; response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( body );
	} );
	const url = `http://127.0.0.1:${ ( server.address() as AddressInfo ).port }/`;
	try {
		await captureWebsite( { url, outputDir: root, captureImages: false, trustedOrigins: [ url ], learnFluid: false }, {
			findAdapter: () => ( { id: 'accordion-fixture', detect: () => true, discover: async () => ( { urls: [ { url } ] } ) } ),
		} );
		const { components } = ( JSON.parse( readFileSync( join( root, 'interaction-states.json' ), 'utf8' ) ) as { pages: Array< { components: CapturedComponent[] } > } ).pages[ 0 ]!;
		body = readResolvedPage( join( root, 'website' ), join( root, 'website/index.html' ) );
		const page = await newPage();
		await page.goto( url );
		for ( const { id, rest, exclusive, after } of accordions ) {
			const kept = exclusive !== undefined;
			const texts = ( answers: string[] ) => answers.map( name => `${ id } ${ name }` );
			const group = page.locator( `#${ id }` );
			expect( await group.locator( 'p' ).allTextContents(), id ).toEqual( kept ? texts( names ) : [] );
			expect( await group.locator( 'p:visible' ).allTextContents(), id ).toEqual( texts( names.filter( ( _name, index ) => index === rest ) ) );
			expect( await group.locator( 'button' ).evaluateAll( buttons => buttons.map( button => button.getAttribute( 'aria-expanded' ) ) ), id ).toEqual( names.map( ( _name, index ) => String( index === rest ) ) );
			for ( const index of names.keys() ) if ( index !== rest ) await group.locator( 'button' ).nth( index ).click();
			expect( await group.locator( 'p:visible' ).allTextContents(), id ).toEqual( texts( after ) );
			const component = components.find( node => node.selector === `#${ id }` );
			expect( { kind: component?.kind, status: component?.status, exclusive: component?.accordion?.exclusive }, id ).toEqual( { kind: 'disclosure', status: kept ? 'captured' : 'partial', exclusive } );
		}
	} finally {
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );
