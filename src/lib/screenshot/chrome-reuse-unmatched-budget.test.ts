import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { captureScreenshots } from './screenshotter.js';
import type { ManifestEntry } from './manifest-queue.js';

/**
 * The home page is a splash: it carries the site footer but never shows it,
 * so the entrypoint chrome probe records nothing and no route's visible footer
 * matches it. `/a` and `/b` show the footer, whose Bag control opens a side
 * panel, after a main column of popup controls that open nothing: each spends
 * the probe's wait window, together more than the route's dialog budget.
 */
function page( path: string ): string {
	const controls = Array.from( { length: 6 }, ( _, index ) => `<button type="button" aria-haspopup="dialog">Detail ${ index + 1 }</button>` ).join( '' );
	return `<!doctype html><html><head><meta charset="utf-8"><title>${ path || 'home' }</title><style>
body{margin:0;font:16px Arial}main{min-height:900px}.splash footer{display:none}
footer{display:flex;gap:16px;align-items:center;height:60px;background:#eee}
.bag-panel{position:fixed;top:0;right:0;bottom:0;width:320px;background:#fff;color:#123}[hidden]{display:none!important}
</style></head><body${ path === '' ? ' class="splash"' : '' }><main><h1>${ path || 'home' }</h1>${ path ? controls : '' }</main>
<footer><a href="/">Brand</a><button type="button" class="bag" aria-haspopup="dialog" aria-label="Bag with 0 items">Bag</button>
<div class="bag-panel" role="dialog" aria-modal="true" aria-label="Side bag" hidden><p>Your bag is empty.</p><button type="button" class="close" aria-label="Close bag">×</button></div></footer><script>
const bag = document.querySelector('.bag'), panel = document.querySelector('.bag-panel');
bag.addEventListener('click', () => { panel.hidden = false; });
panel.querySelector('.close').addEventListener('click', () => { panel.hidden = true; });
</script></body></html>`;
}

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'shared chrome no evidence covers', () => {
	const parent = join( process.cwd(), '.tmp-test' );
	let server: Server;
	let origin: string;
	let outputDir: string;
	let entries: Record< string, ManifestEntry >;
	const url = ( path: string ) => `${ origin }/${ path }`;

	beforeAll( async () => {
		server = createServer( ( request, response ) => {
			const path = new URL( request.url ?? '/', 'http://fixture' ).pathname.slice( 1 );
			if ( ! [ '', 'a', 'b' ].includes( path ) ) {
				response.statusCode = 404;
				response.end( 'not found' );
				return;
			}
			response.setHeader( 'content-type', 'text/html; charset=utf-8' );
			response.end( page( path ) );
		} );
		await new Promise< void >( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		origin = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }`;
		mkdirSync( parent, { recursive: true } );
		outputDir = mkdtempSync( join( parent, 'unmatched-chrome-' ) );
		const urls = [ url( '' ), url( 'a' ), url( 'b' ) ];
		// A 60s route deadline gives each probe phase 6s of a 15s window.
		await captureScreenshots( {
			urls, primaryUrl: urls[ 0 ], outputDir, concurrency: 1, settleMs: 0, learnFluid: false, force: true, linkedPages: {},
			routeDeadlineMs: 60_000, viewports: [ { id: 'desktop', width: 1440, height: 900 } ], sharedChrome: true,
		} );
		entries = ( JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > } ).entries;
	}, 180_000 );

	afterAll( async () => {
		await new Promise< void >( resolve => server.close( () => resolve() ) );
		rmSync( outputDir, { recursive: true, force: true } );
	} );

	it( 'records the footer panel on every route that shows it, though the route\'s own controls exhaust their budget', () => {
		for ( const path of [ 'a', 'b' ] ) {
			const interactions = entries[ url( path ) ]!.interactions!;
			expect( interactions.coverage ).toBe( 'partial' );
			const bag = interactions.states.find( state => state.trigger.label === 'Bag with 0 items' );
			expect( bag, path ).toMatchObject( { status: 'captured' } );
			expect( bag!.dialog!.html ).toContain( 'Your bag is empty.' );
		}
	} );

	it( 'keeps the route\'s own outcomes completed before the budget expired', () => {
		const states = entries[ url( 'a' ) ]!.interactions!.states;
		expect( states.some( state => state.trigger.label?.startsWith( 'Detail' ) ) ).toBe( true );
	} );
} );
