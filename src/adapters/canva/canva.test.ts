import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import { expect, it } from 'vitest';
import { captureWebsite } from '../../index.js';
import { detectFromDocument } from '../../lib/detect-platform/detect-platform.js';
import { readResolvedPage } from '../../lib/site-includes.js';
import { canvaAdapter } from './index.js';

it( 'detects Canva website exports on hosted and custom domains', () => {
	const detect = ( url: string, html = '' ) => detectFromDocument( url, new Headers(), html ).platform;
	expect( detect( 'https://owner.my.canva.site/story' ) ).toBe( 'canva' );
	expect( detect( 'https://example.com/story', `<meta content='export_website' name="app-name">` ) ).toBe( 'canva' );
	expect( detect( 'https://example.com/story', '<meta name="app-name" content="other">' ) ).not.toBe( 'canva' );
} );

it( 'declares only Canva Code codelets and Canva page elements as owner-content frames', () => {
	const $ = cheerio.load( `<iframe title="Code content" src="https://owner.my.canva.site/story/_assets/remote/embed/codelet/abc/index.html"></iframe>
		<iframe title="Embedded content" src="_website-element-widget?version=v2&amp;pageIndex=2&amp;elementIndex=13"></iframe>
		<iframe title="Contenu" src="https://owner.my.canva.site/story/_website-element-widget?version=v2&amp;pageIndex=2&amp;elementIndex=14"></iframe>
		<iframe title="Embedded content" src="https://www.youtube.com/embed/abc"></iframe>` );
	const declared = $( canvaAdapter.liberation!.contentFrameSelectors!.join( ',' ) );
	expect( declared.map( ( _, frame ) => $( frame ).attr( 'title' ) ).get() ).toEqual( [ 'Code content', 'Embedded content', 'Contenu' ] );
} );

// Reduced from a Canva website export: the viewer runtime appends its footer
// bar (pills, report and privacy dialogs, and their stylesheet) inside the
// owner's <main> after load. Owner content deliberately reuses a footer, a
// button and an external link so only viewer markers can tell them apart.
const viewerChrome = `<style>.footer-overflow-container{display:flex;background:#000}.footer-pill{border-radius:1000px;color:#fff;font-family:-apple-system,sans-serif}.report-form-modal{position:absolute;opacity:0;visibility:hidden}.modal-backdrop{position:fixed;inset:0;opacity:0;visibility:hidden}</style>
<div class="footer-overflow-container" lang="en"><div class="footer-container">
<button id="report_button" class="footer-pill footer-pill-secondary" type="button">Terms &amp; Support</button>
<button id="privacy_policy_button" class="footer-pill footer-pill-secondary" type="button">Privacy Policy</button>
<a class="footer-pill footer-pill-primary footer-pill-link footer-pill-end" target="_blank" href="https://www.canva.com" aria-label="Designed with Canva">Designed with <span class="inline-icon-logo">Canva</span></a></div>
<div id="modal_backdrop" class="modal-backdrop"></div>
<div id="modal" class="report-form-modal" role="dialog"><div class="form-content"><h2 id="termsTitle" class="form-title">Terms &amp; Support</h2><p class="form-body">Subject to our <a class="a-link" href="https://www.canva.com/policies/terms-of-use/" target="_blank">Terms of Use</a>.</p><div class="form-buttons"><button id="form_close_initial" type="button" class="tertiary-button">Close</button><button id="form_report" type="button" class="button">Report</button></div></div></div>
<div id="privacy_policy_modal" class="report-form-modal" role="dialog"><div class="form-content"><p class="form-body">See our <a class="a-link" href="https://www.canva.com/policies/privacy-policy/" target="_blank">Privacy Policy</a>.</p><div class="form-buttons"><button id="form_close_privacy_policy" type="button" class="tertiary-button">Close</button></div></div></div></div>`;

const source = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="app-name" content="export_website"/>
<title>Neutral studio</title><style>section{padding:24px}.site-footer{padding:16px}</style></head><body>
<div id="root"><main class="page"><section><h1>Studio home</h1><p>Paintings and murals from the studio.</p>
<a href="https://example.org/portfolio">Portfolio</a><button type="button" aria-label="Open menu">Menu</button></section>
<footer class="site-footer"><p>Studio footer, designed in-house</p></footer><div id="viewer"></div></main></div>
<script>addEventListener('load',function(){var host=document.createElement('div');host.innerHTML=${ JSON.stringify( viewerChrome ) };document.getElementById('viewer').replaceWith(host);});</script>
</body></html>`;

const chromeMarkers = /footer-overflow-container|footer-pill|report-form-modal|modal_backdrop|privacy_policy_modal|Designed with|canva\.com/;

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) )( 'removes Canva viewer chrome and keeps owner content through the public API', async () => {
	const parent = join( process.cwd(), '.tmp-test' );
	mkdirSync( parent, { recursive: true } );
	const root = mkdtempSync( join( parent, 'canva-' ) );
	const server = createServer( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ); response.end(); return; }
		response.setHeader( 'Content-Type', 'text/html' );
		response.end( source );
	} );
	await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
	const url = `http://127.0.0.1:${ ( server.address() as { port: number } ).port }/`;
	try {
		const result = await captureWebsite( { url, outputDir: root, trustedOrigins: [ url ], captureImages: false, learnFluid: false } );
		expect( result.summary.routesFailed ).toBe( 0 );
		const website = join( root, 'website' );
		const html = readResolvedPage( website, join( website, 'index.html' ) );
		expect( html ).not.toMatch( chromeMarkers );
		const $ = cheerio.load( html );
		expect( $( 'h1' ).text() ).toBe( 'Studio home' );
		expect( $( 'main p' ).first().text() ).toBe( 'Paintings and murals from the studio.' );
		expect( $( 'a[href="https://example.org/portfolio"]' ).text() ).toBe( 'Portfolio' );
		expect( $( 'button[aria-label="Open menu"]' ).length ).toBe( 1 );
		expect( $( 'footer.site-footer' ).text() ).toContain( 'Studio footer, designed in-house' );
		// Every device document the capture serialized is clean, not just desktop.
		const documents = [ 'html', 'html-mobile' ].filter( dir => existsSync( join( root, dir ) ) )
			.flatMap( dir => readdirSync( join( root, dir ) ).filter( name => name.endsWith( '.html' ) ).map( name => join( root, dir, name ) ) );
		expect( documents.length ).toBeGreaterThan( 0 );
		for ( const document of documents ) {
			// The fixture's own runtime script carries the chrome as a string.
			const dom = cheerio.load( readFileSync( document, 'utf8' ) );
			dom( 'script' ).remove();
			const captured = dom.html();
			expect( captured ).not.toMatch( chromeMarkers );
			expect( captured ).toContain( 'Studio home' );
		}
		const evidence = JSON.parse( readFileSync( join( root, 'cleanup-evidence.json' ), 'utf8' ) ) as {
			pages: Array<{ reports: Array<{ viewport: number; records: Array<{ rule: string }> }> }>;
		};
		const reports = evidence.pages.flatMap( page => page.reports );
		expect( reports.length ).toBeGreaterThan( 0 );
		for ( const report of reports ) {
			const records = report.records.filter( record => record.rule === 'canva-viewer-chrome' );
			// One record: the wrapper left with its stylesheet, bar and dialogs.
			expect( records, `viewport ${ report.viewport }` ).toHaveLength( 1 );
		}
	} finally {
		await new Promise<void>( resolve => server.close( () => resolve() ) );
		rmSync( root, { recursive: true, force: true } );
	}
}, 180_000 );
