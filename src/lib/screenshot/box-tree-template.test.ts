import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { load } from 'cheerio';
import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { captureWebsite } from '../capture.js';
import { bindBoxTreeEvidence, NODE_ID_ATTRIBUTE } from './box-tree.js';

// Shopify Horizon ships inert <template> content on every route: a cart drawer's
// empty-cart markup and deferred product videos. The browser stamps and observes
// only the rendered tree, so template content carries no node IDs and no boxes.
// The saved-bytes walk must not demand evidence for it.
const fixture = `<!doctype html><html><head><meta charset="utf-8"><title>Product</title>
<style>main{display:grid;gap:8px}deferred-media{display:block;width:320px;height:180px}</style></head><body>
<header><a href="/">Store</a></header>
<main><h1>Product</h1>
<deferred-media><button type="button">Play</button><template><video playsinline muted preload="metadata"><source src="/clip.mp4" type="video/mp4"><img src="/poster.jpg" alt=""></video></template></deferred-media>
<p>Copy</p></main>
<cart-drawer-component><template id="empty-cart-template"><div class="cart-drawer__content" aria-label="Cart"><p>Your cart is empty</p></div></template></cart-drawer-component>
</body></html>`;

it.skipIf( process.env.SKIP_BROWSER_TESTS )( 'binds the box tree of a route whose saved document keeps inert template content', async ( { serve } ) => {
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ); response.end( 'Not found' ); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( fixture );
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( resolve( '.tmp-test/box-tree-template-' ) );
	try {
		await captureWebsite( { url: origin, outputDir, trustedOrigins: [ origin ], routeLimit: 1, learnFluid: false, captureImages: false } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( ( receipt.discoveryDiagnostics ?? [] ).filter( ( row: { code: string } ) => row.code === 'box_tree_unproven' ) ).toEqual( [] );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots/manifest.json' ), 'utf8' ) );
		const [ entry ] = Object.values( manifest.entries ) as Array< { html: string } >;
		const html = readFileSync( join( outputDir, entry.html ), 'utf8' );
		// The saved bytes keep the templates and their inert content, unstamped.
		expect( html ).toMatch( /<template id="empty-cart-template" data-blocks-engine-node-id="n\d+"><div class="cart-drawer__content" aria-label="Cart"><p>/ );
		expect( html ).toMatch( /<template data-blocks-engine-node-id="n\d+"><video playsinline="" muted="" preload="metadata"><source src="[^"]*clip\.mp4"/ );
		const sidecar = join( outputDir, entry.html.replace( /^html\//, 'box-tree/' ).replace( /\.html$/, '.json' ) );
		expect( existsSync( sidecar ) ).toBe( true );
		const tree = JSON.parse( readFileSync( sidecar, 'utf8' ) );
		const $ = load( html );
		// Each template is an observed leaf: its inert content is not a child.
		for ( const template of $( 'template' ).toArray() ) {
			expect( tree.nodes[ $( template ).attr( NODE_ID_ATTRIBUTE )! ].children ).toEqual( [] );
		}
		expect( bindBoxTreeEvidence( html, tree ) ).toHaveProperty( 'tree' );
		// Rendered content still binds strictly: an unstamped rendered node fails.
		expect( bindBoxTreeEvidence( html.replace( /(<p [^>]*>Copy)<\/p>/, '$1<b>new</b></p>' ), tree ) ).toMatchObject( { mismatch: { kind: 'unstamped' } } );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 120_000 );
