import { afterEach, describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { detectFromHttp, detectPlatform } from '../../index.js';
import { applySourceCleanup, cleanupPolicy, sweepSourceCleanup } from '../../lib/source-cleanup.js';
import { tildaAdapter } from './index.js';
import { sitemapPageIds, tildaDocumentIds } from './links.js';

// Reduced from a free-plan *.tilda.ws project: the menu keeps absolute links to
// a retired project alias, and Tilda appends its free-plan label after #allrecords.
const tildaPage = ( pageId: string ) => `<!doctype html><html><head><meta charset="utf-8"><title>Studio</title>
<link rel="shortcut icon" href="https://static.tildacdn.pub/img/tildafavicon.ico" type="image/x-icon">
<style>body{margin:0}.t-tildalabel{padding:20px;text-align:center}</style></head><body class="t-body">
<!--allrecords--><div id="allrecords" class="t-records" data-tilda-project-id="100" data-tilda-page-id="${ pageId }" data-tilda-root-zone="com">
<header id="t-header" class="t-records" data-tilda-project-id="100" data-tilda-page-id="9000"><nav>
<a id="home" href="https://retired-alias.tilda.ws/page1000.html">Home</a>
<a id="services" href="https://retired-alias.tilda.ws/page2000.html#prices">Services</a>
<a id="team" href="https://retired-alias.tilda.ws/page3000.html">Team</a>
<a id="unknown" href="https://retired-alias.tilda.ws/page7777.html">Other project</a>
<a id="foreign" href="https://elsewhere.example/page2000.html">Elsewhere</a>
<a id="tool" href="https://retired-alias.tilda.ws/about">Not a page id</a>
</nav></header>
<main><h1>Studio services</h1><p>Owner content.</p></main>
</div><!--/allrecords-->
<!-- Tilda copyright. Don't remove this line --><div class="t-tildalabel t-tildalabel-free" id="tildacopy" data-tilda-sign="100#${ pageId }">
<div class="t-tildalabel-free__main"><a href="https://tilda.cc/" target="_blank"><img alt="" style="width:40px" src="https://static.tildacdn.pub/img/tildacopy.png"></a>
<div>This site was made on <a href="https://tilda.cc/" target="_blank">Tilda &mdash; a website builder</a> that helps to create a website without any code</div>
<a href="https://tilda.cc/registration/" target="_blank">Create a website</a></div>
<div class="t-tildalabel-free__links-wr"><a href="https://help.tilda.cc/white-label">How to remove this block?</a><a href="https://tilda.cc/">About platform</a><a href="https://tilda.cc/abuse/">Submit a complaint</a></div>
</div></body></html>`;

describe( 'tilda platform', () => {
	afterEach( () => vi.unstubAllGlobals() );

	it( 'detects a free tilda.ws project from its URL', async () => {
		expect( ( await detectPlatform( 'https://example-studio.tilda.ws/' ) ).platform ).toBe( 'tilda' );
	} );

	it( 'detects a custom-domain Tilda project from its page source', async () => {
		vi.stubGlobal( 'fetch', vi.fn().mockResolvedValue( {
			ok: true,
			headers: new Map(),
			text: () => Promise.resolve( tildaPage( '1000' ) ),
		} ) );
		const result = await detectFromHttp( 'https://www.custom-domain-studio.com' );
		expect( result.platform ).toBe( 'tilda' );
		expect( result.signals ).toContain( 'data-tilda-project-id attribute in page source' );
	} );

	it( 'reads project page ids from the home document and the origin sitemap', () => {
		expect( tildaDocumentIds( tildaPage( '1000' ) ) ).toEqual( { projectId: '100', pageId: '1000' } );
		expect( sitemapPageIds( `<urlset><url><loc>https://studio.tilda.ws/</loc></url>
			<url><loc>https://studio.tilda.ws/page2000.html</loc></url>
			<url><loc>https://other.tilda.ws/page5000.html</loc></url>
			<url><loc>https://studio.tilda.ws/about</loc></url></urlset>`, 'https://studio.tilda.ws' ) ).toEqual( [ '2000' ] );
	} );

	it( 'removes the free-plan Tilda label without touching owner content', async ( { newPage } ) => {
		const page = await newPage( { viewport: { width: 1440, height: 900 } } );
		await page.setContent( tildaPage( '1000' ) );
		const report = await applySourceCleanup( page, cleanupPolicy( tildaAdapter.liberation?.cleanupRules ) );
		expect( await page.locator( '#tildacopy, .t-tildalabel' ).count() ).toBe( 0 );
		expect( await page.locator( 'body' ).innerHTML() ).not.toMatch( /made on|tilda\.cc/i );
		expect( report.records ).toContainEqual( expect.objectContaining( { rule: 'tilda-label', category: 'source-attribution' } ) );
		expect( await page.locator( 'main h1' ).innerText() ).toBe( 'Studio services' );
		expect( await page.locator( 'nav a' ).count() ).toBe( 6 );
		// tilda-scripts re-inserts an id-less label once it sees the label gone
		// while its copyright comment remains; the pre-serialization sweep removes it.
		await page.evaluate( () => document.getElementById( 'allrecords' )!.insertAdjacentHTML( 'afterend',
			'<div class="t-tildalabel t-tildalabel-free" style="display: block !important"><div class="t-tildalabel-free__main">This site was made on <a href="https://tilda.cc">Tilda</a></div></div>' ) );
		await sweepSourceCleanup( page );
		expect( await page.locator( '.t-tildalabel' ).count() ).toBe( 0 );
	} );

	it( 'repairs menu links to a retired project alias for this project\'s page ids only', async ( { newPage, serve } ) => {
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/sitemap.xml' ) {
				response.setHeader( 'Content-Type', 'application/xml' );
				response.end( `<urlset><url><loc>http://${ request.headers.host }/</loc></url><url><loc>http://${ request.headers.host }/page2000.html</loc></url></urlset>` );
				return;
			}
			const pageId = { '/': '1000', '/page2000.html': '2000', '/page3000.html': '3000' }[ request.url ?? '' ];
			if ( ! pageId ) { response.writeHead( 404 ); response.end(); return; }
			response.setHeader( 'Content-Type', 'text/html' );
			response.end( tildaPage( pageId ) );
		} );
		const page = await newPage();
		// page3000 is not in the sitemap: only the document's own id proves it.
		const url = `${ origin }/page3000.html`;
		await page.goto( url );
		await tildaAdapter.liberation!.prepare!( page, { url, viewport: 'desktop' } );
		const href = ( id: string ) => page.locator( `#${ id }` ).getAttribute( 'href' );
		expect( await href( 'home' ) ).toBe( `${ origin }/` );
		expect( await href( 'services' ) ).toBe( `${ origin }/page2000.html#prices` );
		expect( await href( 'team' ) ).toBe( `${ origin }/page3000.html` );
		expect( await href( 'unknown' ) ).toBe( 'https://retired-alias.tilda.ws/page7777.html' );
		expect( await href( 'foreign' ) ).toBe( 'https://elsewhere.example/page2000.html' );
		expect( await href( 'tool' ) ).toBe( 'https://retired-alias.tilda.ws/about' );
	} );
} );
