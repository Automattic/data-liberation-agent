import { expect } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { it } from '../../../test/browser.js';
import { captureScreenshots } from './screenshotter.js';

/** The device check loads the page, then the capture does. */
const HEALTHY_LOADS = 2;

for ( const { name, delivers, usesName, loads, recorded } of [
	{ name: 'loads the page again when a script it needs was lost', delivers: ( load: number ) => load !== HEALTHY_LOADS, usesName: true, loads: HEALTHY_LOADS + 1, recorded: false },
	{ name: 'accepts and records a script that stays lost on a second load', delivers: () => false, usesName: true, loads: HEALTHY_LOADS + 1, recorded: true },
	{ name: 'does not load a page again for a lost script nothing needs', delivers: () => false, usesName: false, loads: HEALTHY_LOADS, recorded: false },
] ) it( name, async ( { serve } ) => {
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( process.cwd(), '.tmp-test/script-load-' ) );
	let documents = 0;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url === '/menu.js' ) {
			if ( ! delivers( documents ) ) { response.writeHead( 500 ); response.end(); return; }
			response.writeHead( 200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' } );
			response.end( `const Menu = { start() { document.getElementById( 'menu' ).textContent = 'Collapsed menu'; } };` );
			return;
		}
		documents++;
		response.writeHead( 200, { 'content-type': 'text/html', 'cache-control': 'no-store' } );
		response.end( `<!doctype html><title>Example</title><h1>Heading</h1><p id="menu">Every menu item</p><script src="/menu.js"></script>${ usesName ? '<script>Menu.start()</script>' : '' }` );
	} );
	try {
		await captureScreenshots( { urls: [ `${ origin }/` ], outputDir, settleMs: 0, viewports: [ { id: 'desktop', width: 1440, height: 900 } ] } );
		const read = ( path: string ) => existsSync( path ) ? readFileSync( path, 'utf8' ) : '';
		const html = readdirSync( join( outputDir, 'html' ) ).map( file => read( join( outputDir, 'html', file ) ) ).join( '' );
		expect( JSON.parse( read( join( outputDir, 'screenshots/failures.json' ) ) || '[]' ) ).toEqual( [] );
		expect( documents ).toBe( loads );
		expect( html.includes( '>Collapsed menu<' ) ).toBe( usesName && ! recorded );
		expect( read( join( outputDir, 'screenshots/manifest.json' ) ).includes( 'source_script_lost' ) ).toBe( recorded );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
