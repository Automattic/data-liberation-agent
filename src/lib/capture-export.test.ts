import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-ignore TS6059: test helpers intentionally live outside the production rootDir.
import { exportFixture } from '../../test/export-fixture.js';
import { canonicalizeWixCapturedHtml } from '../adapters/wix/instance-ids.js';
import * as sharedChrome from './shared-chrome.js';
import { probeCanonicalRouteAliases } from './route-aliases.js';
import { includeReferences, readResolvedPage } from './site-includes.js';
import { exportWebsiteCapture } from './capture-export.js';
import { ASSET_EVIDENCE_SCHEMA, CAPTURED_INTERACTIONS_SCHEMA, CAPTURE_RECEIPT_SCHEMA, INDEXED_SEMANTIC_EVIDENCE_SCHEMA } from './diagnostics/schemas.js';
import { portableInlineStyle } from './shared-stylesheets.js';
import { canonicalizeUnreferencedRuntimeIds } from './capture-export-render.js';
import { canonicalizeGoogleSitesHtml } from '../adapters/google-sites/index.js';
import { SectionSpecsStore } from './replicate/section-specs-store.js';
import { MediaStubStore } from './resume-state/index.js';
import { deferredMediaPath, enqueueMedia } from './media-queue.js';
import { checkSelfConsistency } from './fidelity/self-consistency.js';
import { startStaticServer } from './static-server.js';
import { CURRENT_SOURCE_ATTRIBUTE } from './srcset.js';
import { cleanupPolicy } from './source-cleanup.js';
import { inspectSourceInteractivity } from './source-interactivity.js';
import { documentsDiffer } from './responsive-assembly.js';
import { collectAssetEvidenceReferences } from './capture-export-evidence.js';
import { IntegrityError } from './failure-class.js';
import { EXPORT_PUBLICATION_OWNED } from './export-publication.js';
import { sanitizeFrozenHtml } from './screenshot/freeze.js';
import { SITE_ANALYSIS_FILES } from './screenshot/aggregator.js';
import { missingRoutes } from './capture-usability.js';
import { captureAssets } from './image-assets.js';
import { imageSize } from 'image-size';
import { PNG } from 'pngjs';
import { MAX_PORTABLE_MEDIA_BYTES, MAX_PORTABLE_MEDIA_DIMENSION } from './portable-media-limits.js';
let sharedBrowser: Browser;
const contexts: BrowserContext[] = [];
beforeAll( async () => { sharedBrowser = await chromium.launch( { headless: true } ); } );
afterAll( async () => { await sharedBrowser.close(); } );
// Browser.newPage creates an isolated context; retain that contract for each test.
async function browserContext() {
	const context = await sharedBrowser.newContext();
	contexts.push( context );
	return context;
}
afterEach( async () => {
	for ( const context of contexts.splice( 0 ) ) await context.close();
} );
describe( 'exportWebsiteCapture', () => {

	it( 'audits runtime IDs without searching every other document for each ID', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const sourceUrl = 'https://example.test/';
		const entries = Object.fromEntries( Array.from( { length: 16 }, ( _, page ) => {
			const html = `html/${ page }.html`;
			capture.file( html, `<html><body><main><h1>Page ${ page }</h1>${ Array.from( { length: 16 }, ( _, item ) => `<p id="yui_${ page }_${ item }">Content</p>` ).join( '' ) }<img src="/missing.jpg" srcset="/small.jpg 320w, /large.jpg 1280w"></main></body></html>` );
			return [ page ? `${ sourceUrl }page-${ page }/` : sourceUrl, { html } ];
		} ) );
		capture.manifest( { version: 1, entries } );
		const includes = String.prototype.includes;
		let searchedBytes = 0;
		const search = vi.spyOn( String.prototype, 'includes' ).mockImplementation( function ( this: string, value: string, position?: number ) {
			if ( /^yui_\d+_\d+$/.test( value ) ) searchedBytes += this.length;
			return includes.call( this, value, position );
		} );
		let receipt;
		try {
			receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		} finally {
			search.mockRestore();
		}
		// No per-ID full-file substring search is allowed, regardless of CPU speed.
		expect( searchedBytes ).toBe( 0 );
		for ( const route of receipt.routes ) {
			const html = readResolvedPage( join( outputDir, 'website' ), join( outputDir, route.path ) );
			expect( html ).toContain( 'data-blocks-engine-capture-shared-' );
		}
	} );

	it( 'localizes relative and absolute sprite references in routes and shared chrome', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/captured' ] } );
		const outputDir = capture.build();
		const sourceUrl = 'https://example.test/';
		const sprite = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="a"/><symbol id="b"/></svg>';
		capture.resource( `${ sourceUrl }icons/sprite.svg`, sprite, 'image/svg+xml', 'resources/captured/sprite.svg' );
		const icons = '<svg><use href="/icons/sprite.svg#a"/><use href="https://example.test/icons/sprite.svg#b"/><use xlink:href="/icons/sprite.svg#b"/><use xlink:href="https://example.test/icons/sprite.svg#a"/></svg>';
		const header = `<header>${ icons }<p>${ 'Shared brand '.repeat( 100 ) }</p></header>`;
		const entries = Object.fromEntries( [ '', 'about/' ].map( ( route, i ) => {
			const html = `html/${ i }.html`;
			capture.file( html, `<html><body>${ header }<main><h1>Route ${ i }</h1>${ icons }</main></body></html>` );
			return [ sourceUrl + route, { html } ];
		} ) );
		capture.manifest( { version: 1, entries } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		for ( const route of receipt.routes ) {
			const path = join( outputDir, route.path );
			const compact = readFileSync( path, 'utf8' );
			const parts = includeReferences( compact );
			expect( parts ).toHaveLength( 1 );
			for ( const html of [ readResolvedPage( join( outputDir, 'website' ), path ), readFileSync( join( outputDir, 'website', parts[ 0 ].path ), 'utf8' ) ] ) {
				expect( html ).not.toContain( '/icons/sprite.svg' );
				const $ = cheerio.load( html );
				expect( $( 'use' ).length ).toBe( html.includes( '<main>' ) ? 8 : 4 );
				$( 'use' ).each( ( _, element ) => {
					const reference = $( element ).attr( 'href' ) ?? $( element ).attr( 'xlink:href' )!;
					expect( reference ).toMatch( /^\/captured\/sprite\.svg#[ab]$/ );
					expect( readFileSync( join( outputDir, 'website', reference.split( '#' )[ 0 ] ), 'utf8' ) ).toBe( sprite );
				} );
			}
		}
		// Exercise the same include-aware serving used by compare in Chromium.
		const server = await startStaticServer( join( outputDir, 'website' ) );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			const external: string[] = [];
			page.on( 'request', request => {
				if ( new URL( request.url() ).origin !== new URL( server.url ).origin ) external.push( request.url() );
			} );
			await page.goto( server.url, { waitUntil: 'networkidle' } );
			expect( external ).toEqual( [] );
		} finally {
			await browser.close();
			await server.close();
		}
	} );

	it( 'compacts both landmarks after evidence projection within the published website tree', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'layout-geometry' ] } );
		const outputDir = capture.build();
		const header = `<header id="brand"><nav><a href="https://external.test/">External</a></nav><div>${ 'Brand content '.repeat( 100 ) }</div></header>`;
		const footer = `<footer id="copyright">${ 'Copyright content '.repeat( 100 ) }</footer>`;
		const entries = Object.fromEntries( [ 'home', 'about' ].map( ( slug, i ) => {
			const html = `html/${ slug }.html`;
			capture.file( html, `<html><body><div>${ header }<main><div data-blocks-engine-capture-geometry-id="wrapper"><section data-blocks-engine-capture-geometry-id="target"><h1>Route ${ i }</h1><a href="#copyright">Copyright</a></section></div></main>${ footer }</div></body></html>` );
			capture.json( join( 'layout-geometry', `${ slug }.desktop.json` ), {  schema: 'blocks-engine-capture/layout-geometry-capture/v1', omissions: {}, observations: [ {  wrapperIdentity: 'wrapper', targetIdentity: 'target', viewport: 1440, state: 'default',  wrapper: { x: 0, y: 0, width: 100, height: 24 }, target: { x: 0, y: 0, width: 100, height: 24 }, simulated: { x: 0, y: 0, width: 100, height: 24 },  facts: { display: 'block', position: 'static', visibility: 'visible', childCount: 1 }, invariants: { selectors: true, runtime: true, semantics: true },  } ],  } );
			return [ i ? 'https://example.test/about' : 'https://example.test/', { html, slug } ];
		} ) );
		capture.manifest( { version: 1, entries } );
		const options = { outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures: [] };
		// Record the existing exporter bytes/evidence immediately before its new final step.
		const baseline = vi.spyOn( sharedChrome, 'extractSharedChrome' ).mockImplementation( () => {} );
		let receipt: { routes: Array< { path: string } > };
		let before: string[];
		let geometry: string;
		try {
			receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
			before = receipt.routes.map( route => readFileSync( join( outputDir, route.path ), 'utf8' ) );
			geometry = readFileSync( join( outputDir, 'layout-geometry-report.json' ), 'utf8' );
		} finally { baseline.mockRestore(); }
		const compactReceipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		const proof = JSON.parse( readFileSync( join( outputDir, 'layout-geometry-proof.json' ), 'utf8' ) );
		expect( proof.nodes.length ).toBeGreaterThan( 0 );
		expect( compactReceipt.routes ).toEqual( receipt!.routes );
		expect( compactReceipt.routes ).toHaveLength( 2 );
		expect( readFileSync( join( outputDir, 'layout-geometry-report.json' ), 'utf8' ) ).toBe( geometry! );
		for ( const [ i, route ] of receipt!.routes.entries() ) {
			const compact = readFileSync( join( outputDir, route.path ), 'utf8' );
			const includes = includeReferences( compact );
			expect( includes.map( item => item.path.split( '/' ).pop()!.split( '-' )[ 0 ] ) ).toEqual( [ 'header', 'footer' ] );
			const expanded = readResolvedPage( join( outputDir, 'website' ), join( outputDir, route.path ) );
			expect( expanded ).toBe( before![ i ] );
			expect( proof.nodes.filter( ( node: { source_path: string } ) => node.source_path === route.path ).map( ( node: { source_hash: string } ) => node.source_hash ) ).toEqual( expect.arrayContaining( [ createHash( 'sha256' ).update( expanded ).digest( 'hex' ) ] ) );
		}
		expect( checkSelfConsistency( join( outputDir, 'website' ), new Map( receipt!.routes.map( route => [ route.path, route.path.replace( /^website\//, '' ) ] ) ) ).pass ).toBe( true );
	} );

	it( 'preserves identical external href spelling across representative and derived template documents', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const representative = 'https://example.test/posts/representative/';
		const derived = 'https://example.test/posts/derived/';
		for ( const [ index, url ] of [ representative, derived ].entries() ) {
			capture.file( `html/page-${ index }.html`, '<aside><a href="https://example.org">Sidebar</a></aside>' );
		}
		capture.manifest( {  version: 1, entries: {  [ representative ]: { html: 'html/page-0.html' },  [ derived ]: { html: 'html/page-1.html', derived: true },  },  } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl: representative, platform: 'generic', summary: {}, failures: [],  } ), 'utf8' ) );
		const hrefs = receipt.routes.map( ( route: { path: string } ) => cheerio.load( readFileSync( join( outputDir, route.path ), 'utf8' ) )( 'a' ).attr( 'href' ) );
		expect( hrefs ).toEqual( [ 'https://example.org', 'https://example.org' ] );
	} );
	it( 'keeps uncaptured query-only navigation pointing at the source when no base route was captured', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const sourceUrl = 'https://example.test/?lang=en';
		capture.page( sourceUrl, '<h1>English</h1><a href="?lang=de">German</a>' , { entry: { html: 'html/home.html' } } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
		expect( $( 'a' ).attr( 'href' ) ).toBe( 'https://example.test/?lang=de' );
	} );

	it( 'rewrites URL-valued navigation options exactly like matching anchors and preserves other values', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const urls = [ 'https://example.test/fr/', 'https://example.test/fr/about/' ];
		const destinations = [ urls[ 0 ], urls[ 1 ], '/fr/about/#team' ];
		const unchanged = [ '', '#', 'en', '42', 'about/', 'https://external.test/fr/about/', '//external.test/fr/about/', '/uncaptured/', 'https://example.test/uncaptured/', '/fr/about/?unknown=1', 'mailto:hello@example.test' ];
		const navigation = `<nav>${ destinations.map( value => `<a href="${ value }">Page</a>` ).join( '' ) }</nav>`;
		const select = `<select>${ [ ...destinations, ...unchanged ].map( value => `<option value="${ value }">Page</option>` ).join( '' ) }</select>`;
		const entries = Object.fromEntries( urls.map( ( url, index ) => {
			const html = `html/page-${ index }.html`;
			capture.file( html, `${ navigation }${ select }<main id="team"><h1>Page ${ index }</h1></main>` );
			return [ url, { html } ];
		} ) );
		capture.manifest( { version: 1, entries } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: urls[ 0 ], platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		for ( const route of receipt.routes ) {
			const $ = cheerio.load( readFileSync( join( outputDir, route.path ), 'utf8' ) );
			const hrefs = $( 'nav a' ).map( ( _i, node ) => $( node ).attr( 'href' ) ).get();
			const values = $( 'option' ).map( ( _i, node ) => $( node ).attr( 'value' ) ).get();
			expect( hrefs ).toEqual( [ '/index.html', '/about/index.html', '/about/index.html#team' ] );
			expect( values.slice( 0, destinations.length ) ).toEqual( hrefs );
			expect( values.slice( destinations.length ) ).toEqual( unchanged );
		}
	} );
	it( 'reports unproven box trees from capture profiles in export diagnostics', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const sourceUrl = 'https://example.test/';
		const diagnostic = { code: 'box_tree_unproven', reason: 'Saved mobile document could not be bound: unstamped node at html[n0]>head' };
		capture.page( sourceUrl, '<h1>Home</h1>', { entry: { html: 'html/homepage.html', profiles: { mobile: { viewport: { width: 390, height: 844 }, diagnostics: [ diagnostic ] } } } } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.discoveryDiagnostics ).toContainEqual( { ...diagnostic, url: sourceUrl } );
	} );

	it( 'names the capture-stage cause when the homepage has no manifest entry', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/contact/", '<h1>Contact</h1>', { entry: { html: 'html/contact.html',  slug: 'contact' } } );
		const reason = 'route capture deadline 600000ms: abandoned during the "galleries" phase in the mobile profile';
		expect( () => exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],  discoveryDiagnostics: [ { code: 'route_capture_timeout', url: 'https://example.com/', reason } ],  } ) ).toThrow( `Source homepage https://example.com/ was not captured: ${ reason }` );
	} );

	it( 'exports query collections with their own content and correctly targeted portable links', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const urls = [ 'https://example.test/', 'https://example.test/catalog/', 'https://example.test/catalog/?tag=red', 'https://example.test/catalog/?tag=blue%26green' ];
		const nav = '<nav><a id="all" href="/catalog/">All</a><a id="red" href="/catalog/?tag=red#items">Red</a><a id="blue" href="https://example.test/catalog/?tag=blue%26green#items">Blue</a><a id="uncaptured" href="/catalog/?tag=unknown">Unknown</a></nav>';
		const entries = Object.fromEntries( urls.map( ( url, index ) => {
			const html = `html/page-${ index }.html`;
			capture.file( html, `${ nav }<main id="items"><h1>Collection ${ index }</h1></main>` );
			return [ url, { html } ];
		} ) );
		capture.manifest( { version: 1, entries } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: urls[ 0 ], platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		const paths = new Map<string, string>( receipt.routes.map( ( route: { url: string; path: string } ) => [ route.url, route.path ] ) );
		expect( new Set( paths.values() ).size ).toBe( 4 );
		for ( const [ index, url ] of urls.entries() ) {
			const $ = cheerio.load( readFileSync( join( outputDir, paths.get( url )! ), 'utf8' ) );
			expect( $( 'h1' ).text() ).toBe( `Collection ${ index }` );
			for ( const [ id, target ] of [ [ 'all', urls[ 1 ] ], [ 'red', urls[ 2 ] ], [ 'blue', urls[ 3 ] ] ] ) {
				expect( $( `#${ id }` ).attr( 'href' ) ).toBe( `/${ paths.get( target )!.replace( /^website\//, '' ) }${ id === 'all' ? '' : '#items' }` );
			}
			expect( $( '#uncaptured' ).attr( 'href' ) ).toBe( 'https://example.test/catalog/?tag=unknown' );
		}
		expect( receipt.duplicateRoutes ).toEqual( [] );
	} );

	it( 'distinguishes an addressable unlabelled canvas from passive third-party timing', () => {
		const resources = { version: 1 as const, resources: {}, failures: [] };
		const motion = inspectSourceInteractivity( '<canvas></canvas><script>const canvas=document.querySelector("canvas");canvas.getContext("2d");requestAnimationFrame(()=>{});</script>', 'https://example.test/', tmpdir(), resources );
		const passive = inspectSourceInteractivity( '<main>News</main><script>requestAnimationFrame(()=>{});</script>', 'https://example.test/', tmpdir(), resources );
		expect( motion.status ).toBe( 'unreproduced' );
		expect( passive.status ).toBe( 'not_detected' );
	} );

	it( 'reports captured first-party canvas motion whose executable script is intentionally removed', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources' ] } );
		const outputDir = capture.build();
		capture.file( 'resources/motion.js', 'const canvas = document.getElementById("stage"); const ctx = canvas.getContext("2d"); function draw(){requestAnimationFrame(draw)}; addEventListener("mousemove",draw); document.getElementById("status").addEventListener("click",()=>setTimeout(()=>{document.getElementById("status").textContent="Ready"},10)); draw();' );
		capture.json( 'resources/manifest.json', { version: 1, failures: [], resources: { 'https://example.test/motion.js': { path: 'resources/motion.js', contentType: 'application/javascript' } } } );
		capture.page( "https://example.test/", '<html><body><canvas id="stage"></canvas><p id="status">Waiting</p><script src="/motion.js"></script></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures: [] } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		const report = JSON.parse( readFileSync( join( outputDir, 'source-interactivity.json' ), 'utf8' ) );
		expect( receipt.sourceInteractivity ).toMatchObject( { schema: 'blocks-engine-capture/source-interactivity/v1', unreproduced_route_count: 1 } );
		expect( report.pages[ 0 ] ).toMatchObject( { status: 'unreproduced', signals: [ 'canvas-2d', 'pointer-input', 'animation-frame', 'timed-dom-update', 'click-input' ] } );
		expect( report.pages[ 0 ].scripts[ 0 ].sha256 ).toMatch( /^[a-f0-9]{64}$/ );
		expect( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) ).not.toContain( '<script src="/motion.js"' );
	} );
	it( 'declares exactly the published importer-facing sidecars as receipt reports', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources' ] } );
		const outputDir = capture.build();
		capture.file( 'resources/motion.js', 'const ctx = document.getElementById("stage").getContext("2d"); function draw(){requestAnimationFrame(draw)}; addEventListener("mousemove",draw); draw();' );
		capture.json( 'resources/manifest.json', { version: 1, failures: [], resources: { 'https://example.test/motion.js': { path: 'resources/motion.js', contentType: 'application/javascript' } } } );
		capture.page( "https://example.test/", '<html><body><canvas id="stage"></canvas><script src="/motion.js"></script></body></html>' , { entry: { html: 'html/homepage.html' } } );
		// Capture-time site analysis: two of the five aggregator outputs exist.
		capture.json( 'breakpoints.json', { minWidth: [], maxWidth: [] } );
		capture.json( 'palette.json', { version: 1, colors: [] } );
		// A capture-root file that is not an importer report.
		capture.file( 'template-groups.json', '{}' );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		const candidates = [
			...EXPORT_PUBLICATION_OWNED.filter( item => item.kind === 'file' ).map( item => item.path as string ),
			...SITE_ANALYSIS_FILES,
		];
		const published = candidates.filter( path => existsSync( join( outputDir, path ) ) && statSync( join( outputDir, path ) ).isFile() ).sort();
		expect( receipt.reports ).toEqual( published );
		expect( receipt.reports ).toEqual( expect.arrayContaining( [ 'capture-receipt.json', 'diagnostics.json', 'source-interactivity.json', 'breakpoints.json', 'palette.json' ] ) );
		for ( const absent of [ 'interaction-states.json', 'scroll-states.json', 'typography.json', 'template-groups.json', 'website', 'semantic-evidence' ] )
			expect( receipt.reports ).not.toContain( absent );
		for ( const path of receipt.reports ) expect( statSync( join( outputDir, path ) ).isFile() ).toBe( true );
	} );

	it( 'shares runtime ids across routes and renames their in-document references together', () => {
		// A popup outside the header, an id that is a prefix of another, and an
		// in-page reference: all follow the element's structural position.
		const page = ( token: string, route: string ) => `<html><body id="item-${ route }"><header><div id="yui_3_17_2_1_${ token }_3"><nav><a href="/">Home</a></nav></div></header><main><h1>${ route }</h1></main><div class="popup"><form id="yui_3_17_2_1_${ token }_35" aria-labelledby="yui_3_17_2_1_${ token }_351"><span id="yui_3_17_2_1_${ token }_351">Join</span></form></div></body></html>`;
		const home = canonicalizeUnreferencedRuntimeIds( page( '111', 'home' ) );
		const about = canonicalizeUnreferencedRuntimeIds( page( '222', 'about' ) );
		expect( home.html.replace( />home</, '><' ).replace( 'item-home', '' ) ).toBe( about.html.replace( />about</, '><' ).replace( 'item-about', '' ) );
		expect( home.html ).not.toContain( 'yui_' );
		expect( home.html ).toContain( `aria-labelledby="${ home.ids.get( 'yui_3_17_2_1_111_351' ) }"` );
		expect( home.ids.get( 'yui_3_17_2_1_111_35' ) ).not.toBe( home.ids.get( 'yui_3_17_2_1_111_351' ) );
		// A retained stylesheet that reads the id keeps it, and only it.
		const styled = canonicalizeUnreferencedRuntimeIds( page( '111', 'home' ), ( id ) => '#yui_3_17_2_1_111_35{display:block}'.includes( id ) );
		expect( styled.html ).toContain( 'id="yui_3_17_2_1_111_35"' );
		expect( styled.html ).not.toContain( 'id="yui_3_17_2_1_111_351"' );
	} );

	it( 'exports structurally shared header IDs without rewriting independent page content', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		for ( const [ slug, id ] of [ [ 'homepage', '111' ], [ 'about', '222' ] ] ) capture.file( join( 'html', `${ slug }.html` ), `<html><body><header><div id="yui_3_17_2_1_${ id }_3"><div id="yui_3_17_2_1_${ id }_4">Brand</div></div><nav><a href="/">Home</a></nav></header><main><h1>${ slug }</h1></main></body></html>` );
		capture.manifest( { version: 1, entries: { 'https://example.test/': { html: 'html/homepage.html' }, 'https://example.test/about': { html: 'html/about.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures: [] } );
		const first = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const second = cheerio.load( readFileSync( join( outputDir, 'website', 'about', 'index.html' ), 'utf8' ) );
		expect( first( 'header [id]' ).map( ( _index, element ) => first( element ).attr( 'id' ) ).get() ).toEqual( second( 'header [id]' ).map( ( _index, element ) => second( element ).attr( 'id' ) ).get() );
		expect( second( 'main h1' ).text() ).toBe( 'about' );
	} );

	it( 'preserves the 360 Chiropractic BlogPosting as standard document JSON-LD', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<main><article>Ordinary article page</article></main>' );
		capture.file( join( 'html', 'publication.html' ), readFileSync( fileURLToPath( new URL( '../../test/fixtures/360chiro-publication-metadata.html', import.meta.url ) ), 'utf8' ) +
				// The fixture is metadata-only; a real route also has article content.
				'<main><article>Can chiropractic help with back pain?</article></main>' );
		capture.manifest( {  version: 1,  entries: {  'https://www.360chiro.co.uk/': { slug: 'homepage', html: 'html/homepage.html' },  'https://www.360chiro.co.uk/post/can-chiropractic-help-with-back-pain-360-chiro-clinic-sheffield': { slug: 'publication', html: 'html/publication.html' },  },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://www.360chiro.co.uk/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load(
			readFileSync(
				join( outputDir, 'website', 'post', 'can-chiropractic-help-with-back-pain-360-chiro-clinic-sheffield', 'index.html' ),
				'utf8'
			)
		);
		const jsonLd = $( 'head script[type="application/ld+json"]' );
		expect( jsonLd ).toHaveLength( 1 );
		expect( JSON.parse( jsonLd.text() ) ).toMatchObject( {
			'@context': 'https://schema.org',
			'@type': 'BlogPosting',
			datePublished: '2026-08-24T12:49:28.000Z',
		} );
	} );

	it( 'preserves arbitrary Article JSON-LD without enabling source scripts', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<script>globalThis.executed = true</script><script type="application/ld+json">"source-only-primitive"</script><script type="application/ld+json; charset=utf-8">{"@context":"https://schema.org","@type":"Article","datePublished":"2025-01-02T03:04:05Z","description":"\\u003C/script>\\u003Cscript>globalThis.executed = true\\u003C/script>"}</script><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","mainEntity":{"@type":"Article","datePublished":"2024-05-06T07:08:09Z"}}</script><main>Article</main>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const page = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( page ).toContain( 'application/ld+json' );
		const $ = cheerio.load( page );
		const jsonLd = $( 'script[type="application/ld+json"]' );
		expect( jsonLd ).toHaveLength( 2 );
		expect( JSON.parse( jsonLd.first().text() ) ).toMatchObject( {
			'@type': 'Article', datePublished: '2025-01-02T03:04:05Z',
		} );
		expect( JSON.parse( jsonLd.last().text() ) ).toMatchObject( {
			'@type': 'WebPage', mainEntity: { '@type': 'Article', datePublished: '2024-05-06T07:08:09Z' },
		} );
		expect( page ).toContain( '<\\/script>' );
		expect( page ).not.toContain( '<script>globalThis.executed = true</script>' );
		expect( page ).not.toContain( 'source-only-primitive' );
	} );

	it( 'bounds inert JSON-LD before parsing and preserves only accepted objects', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const emptyDocument = JSON.stringify( { description: '' } );
		const atScriptLimit = JSON.stringify( {
			description: 'x'.repeat( 64 * 1024 - Buffer.byteLength( emptyDocument ) ),
		} );
		const oversized = JSON.stringify( { oversized: 'x'.repeat( 64 * 1024 ) } );
		capture.file( join( 'html', 'homepage.html' ), [
				`<script type="application/ld+json">${ oversized }</script>`,
				...Array.from(
					{ length: 4 },
					() => `<script type="application/ld+json">${ atScriptLimit }</script>`
				),
				'<script type="application/ld+json">{"overTotal":true}</script>',
			].join( '' ) );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const jsonLd = cheerio.load( html )( 'script[type="application/ld+json"]' );
		expect( jsonLd ).toHaveLength( 4 );
		expect( html ).not.toContain( 'oversized' );
		expect( html ).not.toContain( 'overTotal' );
		for ( const script of jsonLd.toArray() ) {
			expect( Buffer.byteLength( cheerio.load( script ).text() ) ).toBe( 64 * 1024 );
		}
	} );

	it( 'retains no more than sixteen inert JSON-LD scripts', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), Array.from(
				{ length: 17 },
				( _, index ) => `<script type="application/ld+json">{"index":${ index }}</script>`
			).join( '' ) );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const jsonLd = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) )(
			'script[type="application/ld+json"]'
		);
		expect( jsonLd ).toHaveLength( 16 );
		expect( JSON.parse( jsonLd.last().text() ) ).toEqual( { index: 15 } );
	} );

	it( 'writes responsive section evidence as a neutral sidecar', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<main><h1>Tianna Wolfson</h1><img src="portrait.jpg"></main>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		const spec = {
			selector: 'main > section',
			headings: [ 'Tianna Wolfson' ],
			images: [],
			layout: {},
		} as never;
		const specs = Array.from( { length: 5 }, () => spec );
		SectionSpecsStore.load( outputDir ).set( 'https://example.com/', specs );
		SectionSpecsStore.loadMobile( outputDir ).set( 'https://example.com/', specs );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const index = JSON.parse( readFileSync( join( outputDir, 'semantic-evidence.index.json' ), 'utf8' ) );
		const evidence = JSON.parse( readFileSync( join( outputDir, index.shards[ 0 ].path ), 'utf8' ) );
		expect( index ).toMatchObject( { schema: INDEXED_SEMANTIC_EVIDENCE_SCHEMA, page_count: 1 } );
		expect( evidence.pages[ 0 ].path ).toBe( 'website/index.html' );
		expect( evidence.pages[ 0 ].viewports.desktop ).toHaveLength( 5 );
		expect( evidence.pages[ 0 ].viewports.mobile ).toHaveLength( 5 );
		expect( evidence.pages[ 0 ].viewports.desktop[ 0 ] ).toMatchObject( {
			headings: [ 'Tianna Wolfson' ],
		} );
	} );

	it( 'retains the HTML-only fallback when section evidence is invalid', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<main><h1>Captured fallback</h1></main>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		SectionSpecsStore.load( outputDir ).set( 'https://example.com/', [ {} as never ] );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		expect( existsSync( join( outputDir, 'semantic-evidence.index.json' ) ) ).toBe( false );
	} );

	it( 'measures UTF-8 semantic evidence shards at the exact file limit', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<main>Home</main>' , { entry: { html: 'html/homepage.html' } } );
		const maxFileBytes = 10 * 1024 * 1024;
		const page = {
			path: 'website/index.html',
			url: 'https://example.com/',
			viewports: { desktop: [ { selector: 'main', heading: '🍜', content: '' } ] },
		};
		const emptyBytes = Buffer.byteLength(
			`${ JSON.stringify( { schema: INDEXED_SEMANTIC_EVIDENCE_SCHEMA, pages: [ page ] } ) }\n`
		);
		page.viewports.desktop[ 0 ].content = 'x'.repeat( maxFileBytes - emptyBytes );
		SectionSpecsStore.load( outputDir ).set(
			'https://example.com/',
			page.viewports.desktop as never
		);
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const index = JSON.parse( readFileSync( join( outputDir, 'semantic-evidence.index.json' ), 'utf8' ) );
		const shard = readFileSync( join( outputDir, index.shards[ 0 ].path ), 'utf8' );
		expect( Buffer.byteLength( shard ) ).toBe( maxFileBytes );
		expect( shard ).toContain( '🍜' );
	} );

	it( 'omits one route\'s oversized semantic evidence and still exports every route (#2244)', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( 'https://example.com/', '<main><h1>Home</h1></main>', { entry: { html: 'html/homepage.html', slug: 'homepage' } } );
		capture.page( 'https://example.com/product/planter/', '<main><h1>Planter</h1></main>', { entry: { html: 'html/planter.html', slug: 'planter' } } );
		SectionSpecsStore.load( outputDir ).set( 'https://example.com/', [ { selector: 'main', headings: [ 'Home' ] } as never ] );
		SectionSpecsStore.load( outputDir ).set( 'https://example.com/product/planter/', [ {
			selector: 'main',
			headings: [ 'Planter' ],
			samples: 'x'.repeat( 11 * 1024 * 1024 ),
		} as never ] );
		const receiptPath = exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		expect( existsSync( join( outputDir, 'website', 'index.html' ) ) ).toBe( true );
		expect( readFileSync( join( outputDir, 'website', 'product', 'planter', 'index.html' ), 'utf8' ) ).toContain( 'Planter' );
		const index = JSON.parse( readFileSync( join( outputDir, 'semantic-evidence.index.json' ), 'utf8' ) );
		expect( index ).toMatchObject( {
			page_count: 1,
			omitted_pages: [ { path: 'website/product/planter/index.html', url: 'https://example.com/product/planter/', reason: 'exceeds_file_limit' } ],
		} );
		const pages = index.shards.flatMap( ( shard: { path: string } ) => JSON.parse( readFileSync( join( outputDir, shard.path ), 'utf8' ) ).pages );
		expect( pages.map( ( page: { path: string } ) => page.path ) ).toEqual( [ 'website/index.html' ] );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( {
			code: 'semantic_evidence_omitted', url: 'https://example.com/product/planter/', path: 'website/product/planter/index.html', severity: 'warning',
		} ) );
		expect( receipt.routes.map( ( route: { path: string } ) => route.path ) ).toEqual( expect.arrayContaining( [ 'website/index.html', 'website/product/planter/index.html' ] ) );
	} );

	it( 'exports hash-bound geometry proof without runtime capture markers', () => {
		const capture = exportFixture( { directories: [ 'html', 'layout-geometry' ] } );
		const outputDir = capture.build();
		const observation = ( viewport: number ) => ( {
			wrapperIdentity: 'wrapper-0',
			targetIdentity: 'target-0',
			viewport,
			state: 'default',
			wrapper: { x: 0, y: 0, width: 100, height: 24 },
			target: { x: 0, y: 0, width: 100, height: 24 },
			simulated: { x: 0, y: 0, width: 100, height: 24 },
			facts: { display: 'block', position: 'static', visibility: 'visible', childCount: 1 },
			invariants: { selectors: true, runtime: true, semantics: true },
		} );
		for ( const [ viewport, width ] of [
			[ 'desktop', 1440 ],
			[ 'mobile', 390 ],
		] as const )
			capture.json( join( 'layout-geometry', `homepage.${ viewport }.json` ), {  schema: 'blocks-engine-capture/layout-geometry-capture/v1',  observations: [ observation( width ) ],  omissions: {},  } );
		capture.directory( 'screenshots' );
		capture.page( "https://example.com/", '<html><body><main><div data-blocks-engine-capture-geometry-id="wrapper-0"><section data-blocks-engine-capture-geometry-id="target-0">Copy</section></div></main></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const proof = JSON.parse( readFileSync( join( outputDir, 'layout-geometry-proof.json' ), 'utf8' ) );
		expect( proof ).toMatchObject( {
			schema: 'blocks-engine/layout-geometry-proof/v1',
			nodes: [
				{ selector: 'main:nth-of-type(1) > div:nth-of-type(1)' },
				{ selector: 'main:nth-of-type(1) > div:nth-of-type(1) > section:nth-of-type(1)' },
			],
			reductions: [
				{ invariants: { selectors: true, runtime: true, semantics: true, viewports: true } },
			],
		} );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).not.toContain(
			'data-blocks-engine-capture-geometry-id'
		);
	} );

	it( 'points a captured phone menu panel at the phone document section targets', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		// The phone header only has a menu button; its links live in the dialog
		// the capture recorded, which carries source-origin hrefs. Its banner text
		// has no stable identity, so the phone document keeps its own copy.
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><header><p>Phone-only banner</p><button id="menu" aria-haspopup="dialog" aria-label="Menu">Menu</button></header><section id="services-section">Phone services</section></body></html>' );
		const menuHtml = '<div role="dialog" aria-label="Site"><nav><a href="https://example.com/#services">Services</a><a href="https://example.com/#unknown">Unknown</a></nav></div>';
		capture.page( "https://example.com/", '<html><body><nav><a href="https://example.com/#services" data-blocks-engine-capture-anchor-fragment="services">Services</a></nav><span id="services" data-blocks-engine-capture-anchor-target="services" data-blocks-engine-capture-anchor-source-id="services-section"></span><section id="services-section">Desktop services</section></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage', interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: 'https://example.com/',  viewport: { width: 390, height: 844 },  capturedAt: '2026-09-26T00:00:00.000Z',  states: [  {  status: 'captured',  trigger: { selector: '#menu', tag: 'button', id: 'menu', ariaHaspopup: 'dialog', label: 'Menu', dataBindings: {} },  dialog: { selector: '[role="dialog"]', tag: 'div', role: 'dialog', ariaModal: true, html: menuHtml, htmlBytes: menuHtml.length, htmlTruncated: false },  },  ],  } } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'wix',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const panelLinks = $( '.data-blocks-engine-capture-mobile-document [data-blocks-engine-capture-dialog-panel] a' );
		expect( panelLinks ).toHaveLength( 2 );
		expect( $( '#services--data-blocks-engine-capture-mobile' ) ).toHaveLength( 1 );
		expect( panelLinks.eq( 0 ).attr( 'href' ) ).toBe( '/index.html#services' );
		// A fragment with no phone target is left as the route rebased it.
		expect( panelLinks.eq( 1 ).attr( 'href' ) ).toBe( '/index.html#unknown' );
		expect( $( '.data-blocks-engine-capture-desktop-document a' ).first().attr( 'href' ) ).toBe( '/index.html#services' );
	} );

	it( 'ships a font only a captured popup uses', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources' ] } );
		const outputDir = capture.build();
		const face = ( name: string ) => `@font-face{font-family:${ name };src:url("//fonts.example.net/${ name }.woff2") format("woff2")}`;
		capture.file( join( 'resources', 'thin.woff2' ), 'wOF2 thin' );
		capture.json( join( 'resources', 'manifest.json' ), { version: 1, failures: [], resources: { 'https://fonts.example.net/thin.woff2': { path: 'resources/thin.woff2', contentType: 'font/woff2' } } } );
		capture.file( join( 'html', 'homepage.html' ), '<html><head></head><body><button id="join">Join</button></body></html>' );
		const html = '<div role="dialog">Form</div>';
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html', interactions: {
			schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: 'https://example.com/', viewport: { width: 1440, height: 900 }, capturedAt: '',
			states: [ { status: 'captured', trigger: { id: 'join', selector: '#join', tag: 'button', label: 'Join', ariaHaspopup: 'dialog', dataBindings: {} },
				dialog: { selector: '[role=dialog]', tag: 'div', ariaModal: true, html, htmlBytes: html.length, htmlTruncated: false, css: face( 'thin' ) + face( 'unused' ) } } ],
		} } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'default', summary: {}, failures: [] } );
		const css = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) )( 'style[data-blocks-engine-capture-dialog-css]' ).text();
		const [ font ] = /\/[^"')]*thin\.woff2/.exec( css ) ?? [];
		expect( font && readFileSync( join( outputDir, 'website', font ), 'utf8' ) ).toBe( 'wOF2 thin' );
		// A face the browser never fetched still ships no address.
		expect( css ).not.toContain( 'example.net' );
	} );

	it( 'gives a scripted dropdown the choices of the same field\'s native select on a phone', () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		const field = ( id: string, caption: string, control: string ) => `<div><div id="caption-${ id }">${ caption }</div>${ control }</div>`;
		const dropdown = ( id: string, name = `caption-${ id }` ) => `<button type="button" id="drop-${ id }" role="combobox" aria-expanded="false" aria-controls="popup-${ id }" aria-label="${ id }" aria-labelledby="${ name }"><span>Choose</span></button>`;
		const select = ( id: string, options: string ) => `<select name="${ id }" aria-labelledby="caption-${ id }"><option value="" disabled selected></option>${ options }</select>`;
		const page = ( fields: string ) => `<html><head></head><body><main><form>${ fields }<button type="submit">Send</button></form></main></body></html>`;
		const colours = '<option value="r">Red</option><option value="b">Blue &amp; green</option>';
		const trigger = ( id: string ) => ( { id: `drop-${ id }`, selector: `#drop-${ id }`, tag: 'button', role: 'combobox', label: id, ariaHaspopup: '', dataBindings: {} } );
		const error = 'The probe budget ended before its popup was recorded.';
		const recorded = '<div role="listbox"><div role="option" aria-selected="false">Recorded</div></div>';
		const loss = ( id: string ) => ( { code: 'interaction_unreplayable', severity: 'warning', unit: 'block', profile: 'desktop', reason: `popup trigger "${ id }" (#drop-${ id }) has no recorded popup: ${ error }` } );
		capture.page( 'https://example.com/', page(
			field( 'colour', 'Colour', dropdown( 'colour' ) ) + field( 'size', 'Size', dropdown( 'size' ) ) + field( 'shape', 'Shape', dropdown( 'shape' ) ) +
			// Another field took this caption's id on the phone, and two controls share the last caption.
			field( 'moved', 'Finish', dropdown( 'moved' ) ) + field( 'shared', 'Shared', dropdown( 'shared' ) + dropdown( 'second', 'caption-shared' ) )
		), { entry: {
			mobileHtml: 'html-mobile/page-0.html', blockLosses: [ loss( 'colour' ), loss( 'moved' ) ],
			interactions: { schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: 'https://example.com/', viewport: { width: 1440, height: 900 }, capturedAt: '', states: [
				{ status: 'click-failed', trigger: trigger( 'colour' ), error },
				{ status: 'click-failed', trigger: trigger( 'moved' ), error },
				{ status: 'captured', trigger: trigger( 'shape' ), dialog: { selector: '[role=listbox]', tag: 'div', role: 'listbox', ariaModal: false, html: recorded, htmlBytes: recorded.length, htmlTruncated: false } },
			] },
		}, mobile: page(
			field( 'colour', 'Colour', select( 'colour', colours ) ) + field( 'size', 'Size', select( 'size', '<option>Small</option><option disabled>Large</option>' ) ) + field( 'shape', 'Shape', select( 'shape', colours ) ) +
			field( 'moved', 'Material', select( 'moved', colours ) ) + field( 'shared', 'Shared', select( 'shared', colours ) )
		) } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'default', summary: {}, failures: [] } ), 'utf8' ) );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const choices = ( id: string ) => {
			const key = $( `#drop-${ id }` ).attr( 'data-blocks-engine-capture-listbox-trigger' );
			return key === undefined ? undefined : $( `[data-blocks-engine-capture-listbox-panel="${ key }"][hidden] [role="option"]` ).toArray().map( option => $( option ).text() );
		};
		expect( Object.fromEntries( [ 'colour', 'size', 'shape', 'moved', 'shared', 'second' ].map( id => [ id, choices( id ) ] ) ) ).toEqual( {
			colour: [ 'Red', 'Blue & green' ], size: [ 'Small', 'Large' ], shape: [ 'Recorded' ], moved: undefined, shared: undefined, second: undefined,
		} );
		// The choices are no longer reported lost; a dropdown still without them is.
		const losses = JSON.stringify( receipt );
		expect( losses ).not.toContain( '(#drop-colour) has no recorded popup' );
		expect( losses ).toContain( '(#drop-moved) has no recorded popup' );

		// A route whose probes recorded nothing has no interaction report to add them to.
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/page-0.html', mobileHtml: 'html-mobile/page-0.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'default', summary: {}, failures: [] } );
		const unprobed = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( unprobed( '#drop-colour + [data-blocks-engine-capture-listbox-panel] [role="option"]' ).length ).toBe( 2 );
	} );

	it( 'resolves cross-page legacy anchor aliases to the visible responsive target', async () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const path of [ 'html', 'html-mobile', 'screenshots', 'resources' ] ) capture.directory( path );
		const css = '<style>body{margin:0}body:not(.phone){--desktop:1}</style><link rel="stylesheet" href="https://example.com/aliases.css">';
		capture.file( join( 'resources', 'aliases.css' ), '#comments{margin-top:1100px;height:500px;color:rgb(11,22,33)}a[name="comments"]{display:block;height:7px}' );
		capture.json( join( 'resources', 'manifest.json' ), { version: 1, failures: [], resources: {  'https://example.com/aliases.css': { path: 'resources/aliases.css', contentType: 'text/css' },  } } );
		const article = '<main><h1>Article</h1><section id="comments"><a name="comments"></a><h2>Comments</h2></section><footer style="height:900px">Footer</footer></main>';
		capture.file( join( 'html', 'homepage.html' ), '<html><body><a href="/article#comments">Comments</a></body></html>' );
		capture.file( join( 'html', 'article.html' ), `<html><head>${ css }</head><body>${ article }</body></html>` );
		capture.file( join( 'html-mobile', 'article.html' ), `<html><head>${ css }</head><body class="phone"><p>Mobile introduction</p>${ article }</body></html>` );
		capture.manifest( { version: 1, entries: {  'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' },  'https://example.com/article': { slug: 'article', html: 'html/article.html' },  } } );
		const receiptPath = exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'default', summary: {}, failures: [] } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		const routeFiles = new Map<string,string>( receipt.routes.map( ( route: { url: string; path: string } ) => [ new URL( route.url ).pathname, route.path.replace( /^website\//, '' ) ] ) );
		expect( checkSelfConsistency( join( outputDir, 'website' ), routeFiles ).findings ).toEqual( [] );
		const browser = await browserContext(); const server = await startStaticServer( join( outputDir, 'website' ) );
		try {
			for ( const width of [ 390, 768, 1440 ] ) {
				const page = await browser.newPage();
				await page.setViewportSize( { width, height: 900 } );
				await page.goto( server.url ); await page.getByRole( 'link', { name: 'Comments' } ).click();
				const expected = width < 768 ? '#comments--data-blocks-engine-capture-mobile' : '#comments';
				await page.waitForFunction( target => Math.abs( document.querySelector( target )!.getBoundingClientRect().top ) < 2, expected );
				expect( await page.locator( expected ).count() ).toBe( 1 );
				expect( await page.locator( `${ expected } a[data-blocks-engine-capture-anchor-alias]` ).evaluate( node => node.getBoundingClientRect().height ) ).toBe( 7 );
				await page.goto( page.url().split( '#' )[ 0 ] + '#comments' );
				await page.waitForFunction( target => Math.abs( document.querySelector( target )!.getBoundingClientRect().top ) < 2, expected );
				await page.close();
			}
		} finally { await server.close(); await browser.close(); }
	}, 30_000 );

	it( 'keeps ordinary responsive fragment targets unique with author CSS and ARIA associations', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '<style>body{margin:0}#main{padding-top:700px;color:rgb(11,22,33)}#main p{height:600px}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ css }</head><body><a href="#main" aria-controls="main">Skip</a><main id="main"><p>Desktop article</p></main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head>${ css }</head><body><a href="#main" aria-controls="main">Skip</a><main id="main"><section><p>Phone article</p></section></main></body></html>` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'default', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		// The captures correspond (the Skip link and <main> pair up), so the
		// fragment target exists once, under its source id — no mobile namespace.
		expect( $( '#main' ) ).toHaveLength( 1 );
		expect( $( '#main--data-blocks-engine-capture-mobile' ) ).toHaveLength( 0 );
		expect( $( 'a' ).attr( 'aria-controls' ) ).toBe( 'main' );
		expect( $( 'main > p' ).hasClass( 'data-blocks-engine-capture-desktop-only' ) ).toBe( true );
		expect( $( 'main > section' ).hasClass( 'data-blocks-engine-capture-mobile-only' ) ).toBe( true );
		expect( checkSelfConsistency( join( outputDir, 'website' ), new Map( [ [ '/', 'index.html' ] ] ) ).findings ).toEqual( [] );
		const browser = await browserContext();
		const server = await startStaticServer( join( outputDir, 'website' ) );
		try {
			for ( const width of [ 390, 768, 1440 ] ) {
				const page = await browser.newPage();
				await page.setViewportSize( { width, height: 900 } );
				await page.goto( server.url );
				await page.getByRole( 'link', { name: 'Skip' } ).click();
				const target = '#main';
				expect( await page.locator( target ).evaluate( el => getComputedStyle( el ).color ) ).toBe( 'rgb(11, 22, 33)' );
				expect( await page.locator( target ).evaluate( el => getComputedStyle( el ).paddingTop ) ).toBe( '700px' );
				expect( new URL( page.url() ).hash ).toBe( target );
				await page.close();
			}
		} finally {
			await server.close();
			await browser.close();
		}
	}, 30_000 );

	it( 'keeps responsive runtime anchor targets unique and diagnoses unresolved fragments', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><a href="https://example.com/#features" data-blocks-engine-capture-anchor-fragment="features">Features</a><a href="https://example.com/#testimonial" data-blocks-engine-capture-anchor-fragment="testimonial">Testimonial</a><article id="testimonial">Mobile testimonial</article><section id="feature-section">Mobile features</section></body></html>' );
		capture.page( "https://example.com/", '<html><body><a href="https://example.com/#features" data-blocks-engine-capture-anchor-fragment="features">Features</a><a href="https://example.com/#missing" data-blocks-engine-capture-anchor-fragment="missing" data-blocks-engine-capture-anchor-unresolved="runtime scroll did not resolve to a section boundary">Missing</a><span id="features" data-blocks-engine-capture-anchor-target="features" data-blocks-engine-capture-anchor-source-id="feature-section"></span><section id="feature-section">Desktop features</section></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'wix',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '#features' ) ).toHaveLength( 1 );
		expect( $( '#features--data-blocks-engine-capture-mobile' ) ).toHaveLength( 1 );
		expect( $( '.data-blocks-engine-capture-desktop-document a' ).first().attr( 'href' ) ).toBe(
			'/index.html#features'
		);
		expect( $( '.data-blocks-engine-capture-mobile-document a' ).first().attr( 'href' ) ).toBe(
			'/index.html#features'
		);
		expect( $( '#testimonial' ) ).toHaveLength( 1 );
		expect( $( '[data-blocks-engine-capture-responsive-fragment="features"]' ) ).toHaveLength( 2 );
		expect( $( '.data-blocks-engine-capture-mobile-document a' ).eq( 1 ).attr( 'href' ) ).toBe(
			'/index.html#testimonial'
		);
		expect(
			JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors
		).toEqual( [
			{
				sourceUrl: 'https://example.com/',
				fragment: 'missing',
				targetCount: 0,
				reason: 'runtime scroll did not resolve to a section boundary',
			},
		] );
	} );

	it( 'diagnoses an ordinary authored same-page anchor with no matching target', () => {
		// Regression for a truncated SPA capture: a nav link like
		// `<a href="#releases">` ships unmarked by any adapter (no
		// `data-blocks-engine-capture-anchor-fragment`) — this is what an entire dropped section
		// looks like when the deferred content never rendered before the
		// snapshot. The receipt must surface it instead of reporting a clean
		// capture.
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><body><nav><a href="#releases">Releases</a><a href="#listen">Listen</a></nav><section id="listen">Listen</section></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		expect(
			JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors
		).toEqual( [
			{
				sourceUrl: 'https://example.com/',
				fragment: 'releases',
				targetCount: 0,
				reason: 'captured fragment target is missing',
			},
		] );
	} );

	it( 'does not flag a resolvable same-page anchor or a captured cross-route fragment link', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><body><a href="#listen">Listen</a><a href="/about/#team">Team</a><section id="listen">Listen</section></body></html>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/about/", '<html><body><section id="team">Team</section></body></html>' , { entry: { html: 'html/about.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		expect(
			JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors
		).toEqual( [] );
	} );

	it( 'exports a Wix cross-page data-anchor as <target>#fragment and defers it to self-consistency', () => {
		// Regression for the Wix portfolio menu: from a project page the
		// "Expertise" link carried its target only in `data-anchor` and exported
		// as a bare `/index.html`, landing readers at the top of the home page.
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<html><body><main>Home</main><span id="dataItem-home-section" data-blocks-engine-capture-anchor-target="dataItem-home-section"></span></body></html>' );
		capture.file( join( 'html', 'project.html' ), '<html><body><nav>' +
				'<a href="https://example.com/#dataItem-home-section" data-blocks-engine-capture-anchor-fragment="dataItem-home-section">Expertise</a>' +
				'<a href="https://example.com/#dataItem-absent" data-blocks-engine-capture-anchor-fragment="dataItem-absent">Missing</a>' +
				'</nav></body></html>' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/home.html' },  'https://example.com/project': { html: 'html/project.html' },  },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'wix',  summary: {},  failures: [],  } );
		const $ = cheerio.load(
			readFileSync( join( outputDir, 'website', 'project', 'index.html' ), 'utf8' )
		);
		expect( $( 'nav a' ).eq( 0 ).attr( 'href' ) ).toBe( '/index.html#dataItem-home-section' );
		expect( $( 'nav a' ).eq( 1 ).attr( 'href' ) ).toBe( '/index.html#dataItem-absent' );
		// Cross-route marked links resolve against the TARGET document, so the
		// per-route diagnostic stays out of the way and self-consistency rules:
		// the section that exists passes, and the one the target page never had
		// surfaces as a finding instead of being silently kept.
		expect(
			JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors
		).toEqual( [] );
		const report = checkSelfConsistency(
			join( outputDir, 'website' ),
			new Map( [
				[ '/', 'index.html' ],
				[ '/project/', 'project/index.html' ],
			] )
		);
		expect( report.findings ).toEqual( [
			{ route: '/project/', kind: 'anchor-missing', detail: '/index.html#dataItem-absent' },
		] );
	} );

	it( 'names same-origin anchors whose target route was never captured', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><body><nav><a href="/blog">Blog</a><a href="/contact">Contact</a></nav><main><a href="/hyundai-i30n">Post</a><a href="/using-hyper-key-skhd-app-switching-mac">Another</a></main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: { routesDiscovered: 1, routesCaptured: 1, routesFailed: 0 },  failures: [],  } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedAnchors ).toEqual( [
			{
				sourceUrl: 'https://example.com/',
				url: 'https://example.com/blog',
				reason: 'target route was not captured',
			},
			{
				sourceUrl: 'https://example.com/',
				url: 'https://example.com/contact',
				reason: 'target route was not captured',
			},
			{
				sourceUrl: 'https://example.com/',
				url: 'https://example.com/hyundai-i30n',
				reason: 'target route was not captured',
			},
			{
				sourceUrl: 'https://example.com/',
				url: 'https://example.com/using-hyper-key-skhd-app-switching-mac',
				reason: 'target route was not captured',
			},
		] );
		expect( diagnostics.complete ).toBe( false );
		expect( JSON.parse( readFileSync( receiptPath, 'utf8' ) ).summary.complete ).toBe( false );
	} );

	it( 'declares responsive editing counterparts from stable source component slots', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><main><section id="hero"><div><h1>Mobile title</h1></div><div><a href="/quote">Quote mobile</a></div></section><div><p>Unproven equal copy</p></div><div id="duplicate"><p>First</p></div><div id="duplicate"><p>Second</p></div></main></body></html>' );
		capture.page( "https://example.com/", '<html><body><main><section id="hero"><h1>Desktop title</h1><a href="/quote">Quote</a></section><p>Unproven equal copy</p><div id="duplicate"><p>First</p></div><div id="duplicate"><p>Second</p></div></main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		for ( const selector of [ 'h1', 'a' ] ) {
			const desktop = $( `.data-blocks-engine-capture-desktop-document ${ selector }` );
			const mobile = $( `.data-blocks-engine-capture-mobile-document ${ selector }` );
			const desktopToken = ( desktop.attr( 'class' ) ?? '' )
				.split( /\s+/ )
				.find( ( name ) => name.startsWith( 'data-blocks-engine-capture-responsive-counterpart-' ) );
			expect( desktopToken ).toMatch( /^data-blocks-engine-capture-responsive-counterpart-[a-f0-9]{12}$/ );
			expect( mobile.hasClass( desktopToken! ) ).toBe( true );
			expect( mobile.attr( 'data-blocks-engine-capture-responsive-source' ) ).toBe(
				desktop.attr( 'data-blocks-engine-capture-responsive-source' )
			);
		}
		// Equal copy re-parented on the phone keeps both documents, and text
		// identity alone never mints an editing counterpart.
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 1 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 1 );
		expect( $( 'p[class*="responsive-counterpart"]' ) ).toHaveLength( 0 );
	} );

	it( 'persists live source-dead fragments with their exported route file', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( 'https://example.com/', '<html><body><a href="#nav">Menu</a></body></html>', {
			entry: { html: 'html/homepage.html', sourceDeadFragments: { desktop: [ 'nav' ], mobile: [ 'nav', 'phone' ] } },
		} );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const profile = JSON.parse( readFileSync( join( outputDir, 'source-profile.json' ), 'utf8' ) );
		expect( profile.sourceDeadFragments ).toEqual( [ { path: 'index.html', fragments: [ 'nav', 'phone' ] } ] );
	} );

	it( 'switches documents at the width the source stops adapting at, not a hardcoded one', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><head><style>.mobile{color:red}:root .device-mobile-responsive.responsive{display:revert!important}</style></head><body class="device-mobile-responsive responsive"><main>Mobile</main><nav>Menu</nav></body></html>' );
		capture.page( "https://example.com/", '<html><head><style>.desktop{color:blue}</style></head><body><main>Desktop</main></body></html>', { entry: { html: 'html/homepage.html',  fluid: {  applied: 12,  unmodelled: 3,  breakpoints: [ 1024 ],  canvasFloor: 980,  byKind: { floored: 12, breakpoint: 3 },  }, fluidMobile: {  applied: 4,  unmodelled: 1,  breakpoints: [ 600 ],  canvasFloor: 402,  byKind: { floored: 4, breakpoint: 1 },  } } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( '@media(max-width:980px)' );
		expect( html ).toContain( '<style media="(min-width:981px)">.desktop{color:blue}</style>' );
		const sourceVisibilityOverride = html.indexOf( 'display:revert!important' );
		const authoritativeSwitch = html.lastIndexOf(
			'.data-blocks-engine-capture-mobile-document{display:none!important}'
		);
		expect( sourceVisibilityOverride ).toBeGreaterThanOrEqual( 0 );
		expect( authoritativeSwitch ).toBeGreaterThan( sourceVisibilityOverride );
		expect( html ).not.toContain( '767px' );
		expect( html ).not.toContain( '768px' );
		const profile = JSON.parse( readFileSync( join( outputDir, 'source-profile.json' ), 'utf8' ) );
		expect( profile ).toMatchObject( {
			schema: 'blocks-engine-capture/source-profile/v1',
			variants: 'per-device',
			geometry: 'mixed',
			switchWidth: 980,
			switchWidthSource: 'detected',
			breakpoints: [ 600, 1024 ],
			learned: { applied: 16, frozen: 4, routes: 1, documents: 2 },
		} );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.routes[ 0 ].fluidGeometry ).toMatchObject( {
			desktop: { applied: 12, canvasFloor: 980 },
			mobile: { applied: 4, canvasFloor: 402 },
		} );
	} );

	it( 'falls back to the default switch width when nothing was detected', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><head><style>.mobile{color:red}</style></head><body><main>Mobile</main><nav>Menu</nav></body></html>' );
		capture.page( "https://example.com/", '<html><head><style>.desktop{color:blue}</style></head><body><main>Desktop</main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		// 768px is a tablet width. Per-device sources serve tablets their desktop
		// document, and it is the desktop document the fluid sweep observed at
		// 768px; the mobile document was only ever sampled at phone width.
		expect( html ).toContain( '@media(max-width:767px)' );
		expect( html ).toContain( '<style media="(min-width:768px)">.desktop{color:blue}</style>' );
		expect( html ).toContain( '<style media="(max-width:767px)">:where(.data-blocks-engine-capture-mobile-document) .mobile{color:red}</style>' );
		expect( html ).not.toContain( 'max-width:768px' );
		const profile = JSON.parse( readFileSync( join( outputDir, 'source-profile.json' ), 'utf8' ) );
		expect( profile ).toMatchObject( { switchWidth: null, switchWidthSource: 'default' } );
	} );

	it( 'binds viewport-scoped geometry identities to the exact marker-free responsive output', () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const path of [
			'html',
			'html-mobile',
			'layout-geometry',
			'resources/cdn',
			'screenshots',
		] )
			capture.directory( path );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><head><style>.mobile{display:block}</style></head><body class="responsive mobile-body" style="margin:5px;padding:6px"><main><div data-blocks-engine-capture-geometry-id="mobile-wrapper-0"><section data-blocks-engine-capture-geometry-id="mobile-target-0">Mobile</section></div></main></body></html>' );
		const observation = ( viewport: number, identity: string ) => ( {
			wrapperIdentity: `${ identity }-wrapper-0`,
			targetIdentity: `${ identity }-target-0`,
			viewport,
			state: 'default' as const,
			wrapper: { x: 0, y: 0, width: 100, height: 24 },
			target: { x: 0, y: 0, width: 100, height: 24 },
			simulated: { x: 0, y: 0, width: 100, height: 24 },
			facts: { display: 'block', position: 'static', visibility: 'visible', childCount: 1 },
			invariants: { selectors: true, runtime: true, semantics: true },
		} );
		capture.json( join( 'layout-geometry', 'homepage.desktop.json' ), {  schema: 'blocks-engine-capture/layout-geometry-capture/v1',  observations: [ observation( 1440, 'desktop' ) ],  omissions: {},  } );
		capture.json( join( 'layout-geometry', 'homepage.mobile.json' ), {  schema: 'blocks-engine-capture/layout-geometry-capture/v1',  observations: [ observation( 390, 'mobile' ) ],  omissions: {},  } );
		capture.page( "https://example.com/", '<html><head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/"><link rel="stylesheet" href="https://cdn.example/site.css"><style>.desktop{display:block}</style></head><body class="responsive desktop-body" style="margin:3px;padding:4px"><main><div data-blocks-engine-capture-geometry-id="desktop-wrapper-0" onclick="discard()"><section data-blocks-engine-capture-geometry-id="desktop-target-0">Desktop<a href="javascript:discard()">Unsafe</a><form action="https://evil.example/"><button formaction="javascript:discard()">Send</button></form><iframe src="https://evil.example/"></iframe></section></div><script>discard()</script></main></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		capture.file( join( 'resources', 'cdn', 'site.css' ), '.desktop{display:block}' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  'https://cdn.example/site.css': {  path: 'resources/cdn/site.css',  contentType: 'text/css',  },  },  failures: [],  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const proof = JSON.parse( readFileSync( join( outputDir, 'layout-geometry-proof.json' ), 'utf8' ) );
		expect( html ).not.toContain( 'data-blocks-engine-capture-geometry-id' );
		expect( html ).not.toContain( 'onclick=' );
		expect( html ).not.toContain( '<script' );
		expect( html ).not.toContain( '<iframe' );
		expect( html ).not.toContain( '<base' );
		expect( html ).not.toContain( 'http-equiv="refresh"' );
		expect( html ).not.toContain( 'javascript:' );
		// The form's third-party endpoint is a destination, not runtime; its
		// javascript: formaction is not.
		expect( html ).toContain( 'action="https://evil.example/"' );
		expect( html ).not.toContain( 'formaction' );
		expect( html ).toContain( '<body class="responsive">' );
		expect( html ).toContain(
			'class="data-blocks-engine-capture-desktop-document responsive desktop-body" style="margin:3px;padding:4px"'
		);
		expect( html ).toContain(
			'class="data-blocks-engine-capture-mobile-document responsive mobile-body" style="margin:5px;padding:6px"'
		);
		expect( html ).toContain( 'href="/cdn/site.css"' );
		expect( proof.reductions ).toHaveLength( 2 );
		expect( proof.nodes ).toEqual(
			expect.arrayContaining( [
				expect.objectContaining( {
					selector: 'div:nth-of-type(1) > main:nth-of-type(1) > div:nth-of-type(1)',
					source_hash: createHash( 'sha256' ).update( html ).digest( 'hex' ),
					boxes: [ expect.objectContaining( { viewport: 1440 } ) ],
				} ),
				expect.objectContaining( {
					selector: 'div:nth-of-type(2) > main:nth-of-type(1) > div:nth-of-type(1)',
					boxes: [ expect.objectContaining( { viewport: 390 } ) ],
				} ),
			] )
		);
	} );

	it.each( [
		{ name: 'treats capture correspondence attributes as equivalence, not difference', desktop: '<html><body><main><div data-blocks-engine-capture-geometry-id="desktop-wrapper-0" class="page" style="width:940px"><h1>Same heading</h1><img src="/a.jpg" alt="a"></div></main></body></html>', mobile: '<html><body><main><div data-blocks-engine-capture-geometry-id="mobile-wrapper-0" class="page mobile-page" style="width:100%"><h1>Same heading</h1><img src="/a.jpg" alt="a"></div></main></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( '<h1>Same heading</h1>', '<h1>Same heading</h1><p>Mobile extra</p>' ) ) ).toBe( true ); } },
		{ name: 'treats changing text as equivalence, not a second document', desktop: '<html><body><main><h1>Opening</h1><div><span>17</span><span>HEURES</span><span>52</span><span>SEC</span></div></main></body></html>', mobile: '<html><body><main><h1>Opening</h1><div><span>17</span><span>HEURES</span><span>38</span><span>SEC</span></div></main></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( 'Opening', 'Fermeture' ) ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( '</div></main>', '</div><aside>Menu</aside></main>' ) ) ).toBe( true ); } },
		{ name: 'treats capture geometry ids and runtime UUIDs as equivalence, not a second document', desktop: '<html><body><main><div id="desktop-target-0"><h1>About</h1><section id="AE7E84B0-6F1E-4160-B12C-99F8F4749F09"><p>Hello</p></section></div></main></body></html>', mobile: '<html><body><main><div id="mobile-target-0"><h1>About</h1><section id="C0834C17-B49B-4A41-88EB-72DE5F404700"><p>Hello</p></section></div></main></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( '</section>', '</section><aside id="mobile-menu">Menu</aside>' ) ) ).toBe( true ); } },
		{ name: 'treats a viewport-injected YUI widget as equivalence, not a second document', desktop: '<html><body><div id="siteWrapper"><header><nav><a href="/">Home</a></nav></header><main><h1>About</h1><p>Hello</p></main></div></body></html>', mobile: '<html><body><div id="yui_3_17_2_1_1789567315719_163" class="yui3-widget sqs-mobile-info-bar"><div id="yui_3_17_2_1_1789567315719_165"><a href="tel:1">Call</a></div></div><div id="siteWrapper"><header><nav><a href="/">Home</a></nav></header><main><h1>About</h1><p>Hello</p></main></div></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( '<p>Hello</p>', '<p>Hello</p><p>Mobile extra</p>' ) ) ).toBe( true ); } },
		{ name: 'treats Squarespace block-yui map chrome as equivalence, not a second document', desktop: '<html><body><main><h1>About</h1><div id="block-yui_3_17_2_1_1755739610085_5613"><button type="button"></button><table><tr><td><kbd>←</kbd></td><td>Move left</td></tr></table></div></main></body></html>', mobile: '<html><body><main><h1>About</h1><div id="block-yui_3_17_2_1_1755739610085_5613"><button type="button"></button><span>To navigate the map with touch gestures double-tap and hold your finger on the map, then drag the map.</span><table><tr><td><kbd>←</kbd></td><td>Move left</td></tr></table></div></main></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( '</main>', '<aside id="mobile-menu">Menu</aside></main>' ) ) ).toBe( true ); } },
		{ name: 'treats generated form field names as equivalence, not a second document', desktop: '<html><body><main><h1>Contact</h1><form action="/form"><input id="message-field" name="message-yui_5a971da7-2728-4c20-80a1-6b77a38b830d-field" type="text"></form></main></body></html>', mobile: '<html><body><main><h1>Contact</h1><form action="/form"><input id="message-field" name="message-yui_69609980-c587-4cc8-9d6e-c7268aedab8d-field" type="text"></form></main></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( 'type="text"', 'type="email"' ) ) ).toBe( true ); } },
		{ name: 'treats viewport hydration attributes as equivalence, not a second document', desktop: '<html><body><div id="siteWrapper"><a href="/cart" tabindex="0" data-test="continue-to-cart" data-current-styles="{&quot;layout&quot;:&quot;desktop&quot;}">Cart</a><header data-controller="Header"><nav><a href="/">Home</a></nav></header><main><h1>About</h1></main></div></body></html>', mobile: '<html><body><div id="siteWrapper"><a href="/cart" data-test="continue-to-cart" data-current-styles="{&quot;layout&quot;:&quot;mobile&quot;}">Cart</a><header data-controller="Header"><nav><a href="/">Home</a></nav></header><main><h1>About</h1></main></div></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( 'href="/"', 'href="/menu"' ) ) ).toBe( true ); } },
		{ name: 'treats viewport-only iframe embeds as equivalence, not a second document', desktop: '<html><body><main><h1>Contact</h1><form action="/form"><input name="email"></form>' +
			'<iframe name="form-1-target-1789528387446" id="form-1-target-1789528387446" style="display:none"></iframe>' +
			'<iframe src="//www.weebly.com/weebly/apps/generateMap.php?map=google"></iframe>' +
			'</main></body></html>', mobile: '<html><body><main><h1>Contact</h1><form action="/form"><input name="email"></form></main></body></html>', check: ( desktop: string, mobile: string ) => { expect( documentsDiffer( desktop, mobile ) ).toBe( false ); expect( documentsDiffer( desktop, mobile.replace( '</form>', '</form><aside id="mobile-only">Menu</aside>' ) ) ).toBe( true ); } },
	] )( '$name', ( { desktop, mobile, check } ) => { check( desktop, mobile ); } );


	it( 'keeps third-party form endpoints, never submits to the source site, and records what changed', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<html><body><main><h1>Give</h1>' +
				'<form id="donate" action="https://payments.example/cgi-bin/donate" method="post" target="_top"><input type="hidden" name="button_id" value="ABC123"><input type="image" src="https://payments.example/button.gif" alt="Donate"></form>' +
				'<form id="search" action="/search" method="get"><input name="q"><button formaction="javascript:alert(1)">Go</button></form>' +
				'<form id="contact" action="https://www.example.com/contact.php" method="post"><input name="email"></form>' +
				'<form id="scripted" action="data:text/html,<p>x</p>"><input name="x"></form>' +
				'<social-like id="widget" action="like"></social-like><div id="inert" action="javascript:alert(1)"></div>' +
				'</main></body></html>' );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '#donate' ).attr( 'action' ) ).toBe( 'https://payments.example/cgi-bin/donate' );
		expect( $( '#search' ).attr( 'action' ) ).toBe( '/search' );
		expect( $( '#contact' ).attr( 'action' ) ).toBe( '/contact.php' );
		expect( $( '#scripted' ).attr( 'action' ) ).toBeUndefined();
		expect( $( '#search button' ).attr( 'formaction' ) ).toBeUndefined();
		// Outside a form, `action` is not a submission URL: inert values stay, script schemes go.
		expect( $( '#widget' ).attr( 'action' ) ).toBe( 'like' );
		expect( $( '#inert' ).attr( 'action' ) ).toBeUndefined();
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).discoveryDiagnostics
			.filter( ( diagnostic: { code: string } ) => diagnostic.code.startsWith( 'form_action_' ) );
		expect( diagnostics ).toEqual( expect.arrayContaining( [
			expect.objectContaining( { code: 'form_action_source_handler', url: 'https://example.com/', reason: expect.stringContaining( 'https://example.com/search' ) } ),
			expect.objectContaining( { code: 'form_action_source_handler', reason: expect.stringContaining( 'https://www.example.com/contact.php' ) } ),
			expect.objectContaining( { code: 'form_action_removed', reason: 'formaction removed: javascript: is not a submission destination' } ),
			expect.objectContaining( { code: 'form_action_removed', reason: 'action removed: data: is not a submission destination' } ),
		] ) );
		expect( diagnostics ).toHaveLength( 4 );
	} );


	it( 'collapses a contact page whose only mobile gap is embed iframes, keeping the desktop map', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<html><body><main><h1>Contact</h1><form action="/form"><input name="email"></form>' +
				'<iframe class="map" src="https://source.example/wrong" data-blocks-engine-capture-visual-iframe-src="https://maps.example/embed" data-blocks-engine-capture-visual-iframe-width="1280" data-blocks-engine-capture-visual-iframe-height="350"></iframe>' +
				'</main></body></html>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><main><h1>Contact</h1><form action="/form"><input name="email"></form></main></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'form' ) ).toHaveLength( 1 );
		expect( $( 'iframe' ).attr( 'src' ) ).toBe( 'https://maps.example/embed' );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-equivalent',
		} );
	} );

	it( 'collapses before viewport peeling so hidden-chrome snapshots stay one document', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const inner =
			'<header><nav><a href="/">Home</a></nav></header><main><h1>About</h1><p>Hello</p></main>';
		capture.file( join( 'html', 'homepage.html' ), `<html><body>${ inner }</body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><body><div id="yui_3_17_2_1_1" class="yui3-widget sqs-mobile-info-bar" style="position:fixed;bottom:0"><a href="tel:1">Call</a></div>${ inner }</body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'squarespace',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-mobile-document' );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-equivalent',
		} );
	} );

	it( 'collapses structurally equivalent responsive variants into one document and records why', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const sharedStyles = '<style>.wrap{margin:0 auto}.wrap img{max-width:100%}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head><meta name="viewport" content="width=device-width, initial-scale=1">${ sharedStyles }</head><body class="page"><main><div data-blocks-engine-capture-geometry-id="desktop-wrapper-0" style="width:940px"><h1>About</h1><img src="/media/a.jpg" alt="a"></div></main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head><meta name="viewport" content="width=device-width, initial-scale=1">${ sharedStyles }</head><body class="page mobile"><main><div data-blocks-engine-capture-geometry-id="mobile-wrapper-0" style="width:100%"><h1>About</h1><img src="/media/a.jpg" alt="a"></div></main></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'h1' ) ).toHaveLength( 1 );
		expect( $( 'img' ) ).toHaveLength( 1 );
		// The source's own stylesheet keeps applying at every width.
		expect( html ).toContain( '.wrap{margin:0 auto}.wrap img{max-width:100%}' );
		// The per-viewport inline geometry the signature never compares is
		// projected, not frozen at the desktop value.
		const wrap = $( 'main > div' );
		expect( wrap.attr( 'style' ) ).toBe( 'width:940px' );
		const hook = ( wrap.attr( 'class' ) ?? '' )
			.split( /\s+/ )
			.find( ( token ) => token.startsWith( 'data-blocks-engine-capture-responsive-' ) );
		expect( hook ).toBeDefined();
		expect( html ).toContain( `.${ hook }{width:100%!important}` );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toEqual( {
			variants: 1,
			outcome: 'collapsed-equivalent',
			reason:
				'mobile document is structurally equivalent to desktop once capture-infrastructure attributes are normalized; shipped one document',
			css: 'shared',
			matchedNodes: 4,
			projectedInlineStyles: 1,
		} );
	} );

	it( 'collapses equivalent variants while preserving viewport-specific styles as CSS', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><head><style>.hero{color:blue}</style></head><body><main><div data-blocks-engine-capture-geometry-id="mobile-wrapper-0"><h1>About</h1></div></main></body></html>' );
		capture.page( "https://example.com/", '<html><head><style>.hero{color:red}</style></head><body><main><div data-blocks-engine-capture-geometry-id="desktop-wrapper-0"><h1>About</h1></div></main></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'h1' ) ).toHaveLength( 1 );
		// Each breakpoint keeps its own stylesheet through media scoping.
		expect( html ).toContain( 'media="(min-width:768px)"' );
		expect( html ).toContain( 'media="(max-width:767px)"' );
		const styles = [ ...html.matchAll( /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi ) ];
		expect( styles.some( ( s ) => s[ 1 ].includes( 'min-width' ) && s[ 2 ].includes( 'color:red' ) ) ).toBe(
			true
		);
		expect( styles.some( ( s ) => s[ 1 ].includes( 'max-width' ) && s[ 2 ].includes( 'color:blue' ) ) ).toBe(
			true
		);
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-equivalent',
			css: 'viewport-scoped',
		} );
	} );

	it( 'does not project equivalent variants whose inline styles already match', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const section =
			'<section class="page-section" style="padding:8px"><h1>About</h1><p>Hello</p></section>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head><style>body{margin:0}</style></head><body><main>${ section }</main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head><style>body{margin:0}</style></head><body><main>${ section }</main></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( 'section' ).attr( 'style' ) ).toBe( 'padding:8px' );
		// Matching inline presentation needs no projection hooks or extra rules.
		expect( html ).not.toContain( 'data-blocks-engine-capture-responsive-' );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toEqual( {
			variants: 1,
			outcome: 'collapsed-equivalent',
			reason:
				'mobile document is structurally equivalent to desktop once capture-infrastructure attributes are normalized; shipped one document',
			css: 'shared',
			matchedNodes: 4,
		} );
	} );

	it( 'renders projected equivalent geometry at both captured viewports', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		// A banner section whose runtime writes its phone padding inline at the
		// phone width and a feature box whose phone rules drop the desktop
		// centering: structurally equivalent id-less trees, different inline
		// presentation per viewport.
		const head =
			'<meta name="viewport" content="width=device-width, initial-scale=1">' +
			'<style>body{margin:0}.page-section{background:#eef}.feature p{color:#111}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ head }</head><body><main>` +
				'<section class="page-section" style="padding-top:189px"><h1>About</h1></section>' +
				'<div class="feature" style="margin:0 auto;width:980px"><p>Feature</p></div>' +
				'</main></body></html>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head>${ head }</head><body><main>` +
				'<section class="page-section" style="padding-top:145px"><h1>About</h1></section>' +
				'<div class="feature" style="width:320px"><p>Feature</p></div>' +
				'</main></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'section' ) ).toHaveLength( 1 );
		expect( $( 'h1' ) ).toHaveLength( 1 );
		// Author CSS keeps applying unscoped at every width.
		expect( html ).toContain( 'body{margin:0}.page-section{background:#eef}.feature p{color:#111}' );
		// The section restates padding at both widths, so its desktop inline
		// style stays put and the phone answer is scoped below the switch.
		const section = $( 'section' );
		expect( section.attr( 'style' ) ).toBe( 'padding-top:189px' );
		const sectionHook = ( section.attr( 'class' ) ?? '' )
			.split( /\s+/ )
			.find( ( token ) => token.startsWith( 'data-blocks-engine-capture-responsive-' ) );
		expect( sectionHook ).toBeDefined();
		expect( html ).toContain( `.${ sectionHook }{padding-top:145px!important}` );
		// The box drops its desktop centering on phones, so keeping the inline
		// style would leak `margin` onto phones: both sides move into rules.
		const feature = $( '.feature' );
		expect( feature.attr( 'style' ) ).toBeUndefined();
		const featureHook = ( feature.attr( 'class' ) ?? '' )
			.split( /\s+/ )
			.find( ( token ) => token.startsWith( 'data-blocks-engine-capture-responsive-' ) );
		expect( featureHook ).toBeDefined();
		expect( featureHook ).not.toBe( sectionHook );
		expect( html ).toContain( `.${ featureHook }{margin:0 auto!important;width:980px!important}` );
		expect( html ).toContain( `.${ featureHook }{width:320px!important}` );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toEqual( {
			variants: 1,
			outcome: 'collapsed-equivalent',
			reason:
				'mobile document is structurally equivalent to desktop once capture-infrastructure attributes are normalized; shipped one document',
			css: 'shared',
			matchedNodes: 5,
			projectedInlineStyles: 2,
		} );
		// Both captured viewports measure the geometry their capture observed.
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			const measure = async ( width: number ) => {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( html );
				return page.evaluate( () => {
					const box = ( element: Element | null ) => {
						const rect = element!.getBoundingClientRect();
						const computed = getComputedStyle( element! );
						return { height: Math.round( rect.height ), width: Math.round( rect.width ), marginLeft: computed.marginLeft, paddingTop: computed.paddingTop };
					};
					return { section: box( document.querySelector( 'section' ) ), feature: box( document.querySelector( '.feature' ) ) };
				} );
			};
			const phone = await measure( 390 );
			expect( phone.section.paddingTop ).toBe( '145px' );
			expect( phone.feature.width ).toBe( 320 );
			expect( phone.feature.marginLeft ).toBe( '0px' );
			const desktop = await measure( 1440 );
			expect( desktop.section.paddingTop ).toBe( '189px' );
			expect( desktop.feature.width ).toBe( 980 );
			// `margin:0 auto` survives only above the switch width.
			expect( Number.parseFloat( desktop.feature.marginLeft ) ).toBeGreaterThan( 0 );
		} finally {
			await browser.close();
		}
	} );

	it( 'ships both variants when the mobile document genuinely differs, and says so', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><main><div data-blocks-engine-capture-geometry-id="mobile-wrapper-0"><h1>About us</h1><section id="gallery"><img src="/media/b.jpg" alt="a"></section><aside id="mobile-menu">Mobile only</aside></div></main></body></html>' );
		capture.page( "https://example.com/", '<html><body><main><div data-blocks-engine-capture-geometry-id="desktop-wrapper-0"><h1>About</h1><section id="gallery"><img src="/media/a.jpg" alt="a"></section></div></main></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 1 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 1 );
		expect( $( '#mobile-menu' ) ).toHaveLength( 1 );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toEqual( {
			variants: 2,
			outcome: 'dual-structural',
			reason: 'mobile document differs structurally from desktop; both variants shipped',
		} );
	} );

	it( 'collapses a mobile document that reconciles with desktop by element identity', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<html><head><style>.hero{color:red}</style></head><body><main><div id="comp-root">' +
				'<div id="comp-hero"><h1>About</h1></div>' +
				'<div id="comp-desktop-map">Desktop only</div>' +
				'</div></main></body></html>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><head><style>.hero{color:blue}</style></head><body><main><div id="comp-root">' +
				'<div id="comp-hero"><h1>About</h1></div>' +
				'<div id="comp-mobile-menu">Mobile only</div>' +
				'</div></main></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( '#comp-hero' ) ).toHaveLength( 1 );
		expect( $( '#comp-desktop-map' ) ).toHaveLength( 1 );
		expect( $( '#comp-mobile-menu' ) ).toHaveLength( 1 );
		expect( $( '#comp-mobile-menu' ).hasClass( 'data-blocks-engine-capture-mobile-only' ) ).toBe( true );
		expect( $( '#comp-desktop-map' ).hasClass( 'data-blocks-engine-capture-desktop-only' ) ).toBe( true );
		// Width-scoped visibility: each side's unique elements render only where its capture did.
		expect( html ).toContain(
			'@media(min-width:768px){.data-blocks-engine-capture-mobile-only{display:none!important}}'
		);
		expect( html ).toContain(
			'@media(max-width:767px){.data-blocks-engine-capture-desktop-only{display:none!important}}'
		);
		// Per-width CSS survives as media-scoped stylesheets.
		const styles = [ ...html.matchAll( /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi ) ];
		expect(
			styles.some( ( s ) => s[ 1 ].includes( 'min-width' ) && s[ 2 ].includes( 'color:red' ) )
		).toBe( true );
		expect(
			styles.some( ( s ) => s[ 1 ].includes( 'max-width' ) && s[ 2 ].includes( 'color:blue' ) )
		).toBe( true );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toEqual( {
			variants: 1,
			outcome: 'collapsed-identity-subset',
			reason:
				'mobile document reconciles with desktop by element identity (2 matched nodes; 1 mobile-only, 1 desktop-only elements); shipped one document',
			css: 'viewport-scoped',
			matchedNodes: 2,
			desktopOnlyElements: 1,
			mobileOnlyElements: 1,
		} );
	} );

	it( 'keeps mobile-only layout classes viewport-scoped in a single identity-merged tree', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '@media(min-width:768px){.phone-layout{position:absolute;transform:translate(0,-500px)}}.article{width:900px;min-height:1100px;margin:0 auto}.phone-layout{width:100%;margin:0}';
		capture.file( join( 'html', 'homepage.html' ), `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${ css }</style></head><body><main><article id="comp-article" class="article" style="width:900px"><h1>One article title</h1><img src="/media/hero.jpg"><p>Article text</p></article></main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${ css }</style></head><body><main><article id="comp-article" class="article phone-layout" style="width:100%"><h1>One article title</h1><img src="/media/hero.jpg"><p>Article text</p><aside id="comp-mobile-note">Mobile note</aside></article></main></body></html>` );
		capture.manifest( {  version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'unknown', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '#comp-article' ) ).toHaveLength( 1 );
		expect( $( '#comp-article' ).hasClass( 'phone-layout' ) ).toBe( false );
		expect( html ).toContain( 'data-blocks-engine-capture-responsive-class-' );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( html );
				const result = await page.evaluate( () => {
					const article = document.querySelector( '#comp-article' )!;
					return {
						top: article.querySelector( 'h1' )!.getBoundingClientRect().top,
						height: document.documentElement.scrollHeight,
						position: getComputedStyle( article ).position,
						width: article.getBoundingClientRect().width,
						order: [ ...article.querySelectorAll( 'h1,img,p' ) ].map( ( child ) => child.tagName ).join( ',' ),
						titles: document.querySelectorAll( '#comp-article h1' ).length,
					};
				} );
				expect( result.top ).toBeGreaterThanOrEqual( 0 );
				expect( result.height ).toBeGreaterThan( 900 );
				expect( result.order ).toBe( 'H1,IMG,P' );
				expect( result.titles ).toBe( 1 );
				expect( result.position ).toBe( 'static' );
				if ( width === 390 ) expect( result.width ).toBeLessThan( 500 );
			}
		} finally {
			await browser.close();
		}
	} );

	it( 'scopes mobile CSS against body classes carried by the document wrapper', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><head><style>body{margin:0}.x .banner{height:0}.x .article-title{font-size:28px;line-height:31.5px;margin:0}</style></head><body class="x"><header class="banner"></header><main><h1 class="article-title">Article title</h1><p>Mobile article</p><aside>Mobile menu</aside></main></body></html>' );
		capture.page( "https://example.com/", '<html><head><style>body{margin:0}.x .banner{height:152px}.x .article-title{font-size:32px;line-height:36px;margin:0}</style></head><body class="x"><header class="banner"></header><main><h1 class="article-title">Article title</h1><p>Desktop article</p></main></body></html>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		capture.json( 'breakpoints.json', { minWidth: [ 768, 1024, 1280 ], maxWidth: [ 767, 1023, 1279 ] } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'unknown', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			for ( const width of [ 390, 768, 1440 ] ) {
				await page.setViewportSize( { width, height: 900 } );
				await page.setContent( html );
				const geometry = await page.evaluate( () => {
					const title = [ ...document.querySelectorAll( '.article-title' ) ].find(
						( element ) => element.getClientRects().length > 0
					)!;
					const banner = title.parentElement!.parentElement!.querySelector( '.banner' )!;
					return {
						titleTop: title.getBoundingClientRect().top,
						bannerTop: banner.getBoundingClientRect().top,
						bannerHeight: banner.getBoundingClientRect().height,
						fontSize: getComputedStyle( title ).fontSize,
						lineHeight: getComputedStyle( title ).lineHeight,
						menus: [ ...document.querySelectorAll( 'aside' ) ].filter( ( item ) => item.getClientRects().length > 0 ).length,
					};
				} );
				expect( geometry.bannerTop ).toBe( 0 );
				expect( geometry.titleTop ).toBe( geometry.bannerHeight );
				if ( width <= 1279 ) {
					expect( geometry.fontSize ).toBe( '28px' );
					expect( geometry.lineHeight ).toBe( '31.5px' );
					expect( geometry.menus ).toBe( 1 );
				} else {
					expect( geometry.fontSize ).toBe( '32px' );
					expect( geometry.lineHeight ).toBe( '36px' );
					expect( geometry.menus ).toBe( 0 );
				}
			}
		} finally {
			await browser.close();
		}
	} );

	it( 'guards projected desktop inline styles at the route check\'s probed switch width', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		// Script reveals nav items at >=768 and tags the phone body; a tablet-only
		// logo rule contributes the unrelated, largest 1279 boundary.
		const page = ( bodyClass: string, itemStyle: string ) => `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}.bar{display:flex;justify-content:space-between;padding:24px 48px}.logo{margin:0;font-size:20px}.menu{margin:0;padding:0;list-style:none;white-space:nowrap}.item{display:inline-block;padding-left:32px;visibility:hidden}.burger{display:none}@media (max-width:767px){.menu{display:none}.burger{display:block}}@media (min-width:1024px) and (max-width:1279px){.logo{font-size:18px}}</style></head><body${ bodyClass }><header class="bar"><p class="logo">Site Title</p><a class="burger" href="#menu">&#9776;</a><nav><ul class="menu">${ [ 'Home', 'Team', 'Partners', 'Store' ].map( label => `<li class="item"${ itemStyle }><a href="/${ label.toLowerCase() }/">${ label }</a></li>` ).join( '' ) }</ul></nav></header><main><p>Body text.</p></main></body></html>`;
		capture.file( join( 'html', 'homepage.html' ), page( '', ' style="visibility: visible;"' ) );
		capture.file( join( 'html-mobile', 'homepage.html' ), page( ' class="phone"', '' ) );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html',  deviceMode: { mode: 'dual', reason: 'the phone identity renders different body classes (+phone)', switchWidth: 767 } } } } );
		capture.json( 'breakpoints.json', { minWidth: [ 1024 ], maxWidth: [ 767, 1279 ] } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'unknown', summary: {}, failures: [] } );
		expect( JSON.parse( readFileSync( join( outputDir, 'source-profile.json' ), 'utf8' ) ) ).toMatchObject( { switchWidth: 767 } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( '@media(min-width:768px){.data-blocks-engine-capture-responsive-' );
		expect( html ).not.toContain( '(min-width:1280px)' );
	} );

	it( 'reconciles a nested mobile-only subtree and a desktop-only wrapper around shared components', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		// Desktop wraps the shared background in a transition layer mobile omits;
		// mobile adds a phone menu whose overlay is itself mobile-only.
		capture.file( join( 'html', 'homepage.html' ), '<html><body><div id="comp-root"><div id="comp-header"><h1>Site</h1></div>' +
				'<div id="comp-transition"><div id="comp-background">Background</div></div>' +
				'</div></body></html>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><div id="comp-root"><div id="comp-header"><h1>Site</h1>' +
				'<nav id="comp-phone-menu">Menu<div id="comp-phone-overlay"></div></nav></div>' +
				'<div id="comp-background">Background</div>' +
				'</div></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( '#comp-header #comp-phone-menu #comp-phone-overlay' ) ).toHaveLength( 1 );
		expect( $( '#comp-phone-menu' ).hasClass( 'data-blocks-engine-capture-mobile-only' ) ).toBe( true );
		// The wrapper stays visible on mobile so the shared background inside it renders.
		expect( $( '#comp-transition #comp-background' ) ).toHaveLength( 1 );
		expect( $( '#comp-transition' ).hasClass( 'data-blocks-engine-capture-desktop-only' ) ).toBe( false );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-identity-subset',
			mobileOnlyElements: 1,
			desktopOnlyElements: 0,
		} );
	} );

	it( 'projects per-viewport presentation of shared components into width-scoped rules', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		// Desktop and mobile render the same components with their own inline
		// presentation: text rescaled on an id-less descendant, a grid item
		// placed under an id-less grid container, an image sized per viewport,
		// and a sibling only desktop renders ahead of the shared one.
		capture.file( join( 'html', 'homepage.html' ), '<html><body class=""><div id="comp-root">' +
				'<div id="comp-text"><p style="font-size:30px"><span style="font-size:30px">Name</span></p></div>' +
				'<div id="comp-card"><div class="trigger"></div><img class="photo" style="width:122px;height:223px" sizes="626px" src="a.jpg"></div>' +
				'<div class="grid" data-mesh-id="root-grid"><div id="comp-first">First</div></div>' +
				'<div id="comp-box" style="margin:0 auto;width:980px">Box</div>' +
				'</div></body></html>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body class="device-mobile-optimized"><div id="comp-root">' +
				'<div id="comp-text"><p style="font-size:21px"><span style="font-size:21px">Name</span></p></div>' +
				'<div id="comp-card"><img class="photo" style="width:280px;height:501px" sizes="280px" src="a.jpg"></div>' +
				'<div class="grid" data-mesh-id="root-grid"><div id="comp-first">First</div><div id="comp-phone-only">Phone</div></div>' +
				'<div id="comp-box" style="width:320px">Box</div>' +
				'</div></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		// A mobile-only body flag is privately named so unscoped desktop rules
		// cannot match it; the mobile stylesheet uses that alias below the switch.
		expect( $( 'body' ).hasClass( 'device-mobile-optimized' ) ).toBe( false );
		expect( $( 'body' ).attr( 'class' ) ).toContain( 'data-blocks-engine-capture-responsive-class-' );
		// The mobile-only component lands inside the id-less grid container.
		expect( $( '[data-mesh-id="root-grid"] > #comp-phone-only' ) ).toHaveLength( 1 );
		// Desktop inline presentation stays for the reference viewport when mobile
		// restates every property, and mobile's answer applies below the switch.
		const span = $( '#comp-text span' );
		expect( span.attr( 'style' ) ).toBe( 'font-size:30px' );
		const hook = ( span.attr( 'class' ) ?? '' )
			.split( /\s+/ )
			.find( ( token ) => token.startsWith( 'data-blocks-engine-capture-responsive-' ) );
		expect( hook ).toBeDefined();
		expect( html ).toContain( `@media(max-width:767px){` );
		expect( html ).toContain( `.${ hook }{font-size:21px!important}` );
		// Positional pairing skips the desktop-only trigger to reach the image.
		const photo = $( '#comp-card img.photo' );
		expect( photo.attr( 'sizes' ) ).toBe( '(max-width:767px) 280px, 626px' );
		expect( html ).toMatch( /width:280px!important;height:501px!important/ );
		// A desktop property mobile never states must not leak onto phones, so
		// both sides move into width-scoped rules.
		expect( $( '#comp-box' ).attr( 'style' ) ).toBeUndefined();
		expect( html ).toContain( '@media(min-width:768px){' );
		expect( html ).toContain( '#comp-box{margin:0 auto!important;width:980px!important}' );
		expect( html ).toContain( '#comp-box{width:320px!important}' );
	} );

	it( 'keeps a responsive hero and split section wide when a phone-only body flag gates desktop layout', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '<style>body{margin:0}.hero img{width:100%}' +
			'body:not(.compact) .hero{width:100vw}' +
			'body:not(.compact) .split{display:flex;width:100vw}' +
			'body:not(.compact) .split img{width:40%}' +
			'@media(max-width:767px){.split img{width:100%}}' +
			'</style>';
		const image = '<img src="data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E" style="display:block;height:120px">';
		const body = ( phone: boolean ) => '<main id="layout">' +
			`<section id="hero" class="hero">${ image }</section>` +
			`<section id="split" class="split">${ image }<p>Story</p></section>` +
			( phone ? '<span id="phone-navigation">Menu</span>' : '' ) + '</main>';
		capture.file( 'html/homepage.html', `<html><head>${ css }</head><body>${ body( false ) }</body></html>` );
		capture.file( 'html-mobile/homepage.html', `<html><head>${ css }</head><body class="compact">${ body( true ) }</body></html>` );
		capture.manifest( {  version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			await page.setContent( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
			for ( const [ width, heroWidth, splitWidth ] of [
				[ 390, 390, 390 ], [ 768, 768, 307.2 ], [ 1440, 1440, 576 ],
				[ 1600, 1600, 640 ], [ 1728, 1728, 691.2 ],
			] ) {
				await page.setViewportSize( { width, height: 900 } );
				const hero = await page.locator( '.hero:visible img' ).boundingBox();
				const split = await page.locator( '.split:visible img' ).boundingBox();
				expect( Math.abs( hero!.width - heroWidth ), `hero width at ${ width }` ).toBeLessThan( 2 );
				expect( Math.abs( split!.width - splitWidth ), `split width at ${ width }` ).toBeLessThan( 2 );
				expect( split!.x, `split x at ${ width }` ).toBe( 0 );
			}
		} finally {
			await browser.close();
		}
	} );

	it( 'keeps the phone document when a body-class gate ships two documents that hidden-chrome pruning would delete', async () => {
		// Phone-only body classes must retain separate documents when they gate
		// desktop CSS. The hidden first child and duplicate navigation links
		// exercise the redundant-hidden-navigation cleanup heuristic.
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '<style>body{margin:0}body:not(.phone) .page{width:980px;margin:0 auto}</style>';
		const nav = '<header id="site-header"><nav><a href="/about">About</a><a href="/contact">Contact</a></nav></header>';
		const page = ( story: string ) => `<main id="page" class="page"><h1>Home</h1><p>${ story }</p></main>`;
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ css }</head><body>${ nav }${ page( 'Desktop story' ) }</body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head><meta name="viewport" content="width=device-width, initial-scale=1">${ css }</head><body class="phone">` +
				'<svg id="sprite" style="display:none" aria-hidden="true"><symbol id="i-menu" viewBox="0 0 24 24"></symbol></svg>' +
				`${ nav }${ page( 'Phone story' ) }<aside id="mobile-menu">Phone menu</aside></body></html>` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 1 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 1 );
		expect( $( '.data-blocks-engine-capture-mobile-document #sprite' ) ).toHaveLength( 1 );
		expect( $( '.data-blocks-engine-capture-mobile-document nav a' ).first().text() ).toBe( 'About' );
		expect( $( '.data-blocks-engine-capture-mobile-document #mobile-menu' ).text() ).toBe( 'Phone menu' );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 2,
			outcome: 'dual-structural',
		} );
		expect( receipt.routes[ 0 ].responsiveVariants.reason ).toContain( 'body:not(.phone)' );
		const profile = JSON.parse( readFileSync( join( outputDir, 'source-profile.json' ), 'utf8' ) );
		expect( profile ).toMatchObject( { variants: 'per-device', documentsPerRoute: 2 } );
		// What a reader gets: the phone document at phone width, the desktop
		// document above the switch — no blank phone page.
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			await page.setContent( html );
			await page.setViewportSize( { width: 390, height: 844 } );
			// The wrappers use display:contents, so test their rendered descendants.
			expect( await page.getByText( 'Phone menu' ).isVisible() ).toBe( true );
			expect( await page.getByText( 'Phone story' ).isVisible() ).toBe( true );
			expect( await page.getByText( 'Desktop story' ).isVisible() ).toBe( false );
			await page.setViewportSize( { width: 1440, height: 900 } );
			expect( await page.getByText( 'Desktop story' ).isVisible() ).toBe( true );
			expect( await page.getByText( 'Phone story' ).isVisible() ).toBe( false );
		} finally {
			await browser.close();
		}
	} );

	it( 'keeps receipt and assembly aligned when a phone-only body class gates structurally equivalent documents', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const document = ( bodyClass = '' ) =>
			`<html><head><style>body:not(.phone) main{width:980px}</style></head><body${ bodyClass }>\n` +
				'<main><h1>Shared page</h1></main></body></html>';
		capture.file( join( 'html', 'homepage.html' ), document() );
		capture.file( join( 'html-mobile', 'homepage.html' ), document( ' class="phone"' ) );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document main h1' ).text() ).toBe( 'Shared page' );
		expect( $( '.data-blocks-engine-capture-mobile-document main h1' ).text() ).toBe( 'Shared page' );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 2,
			outcome: 'dual-structural',
		} );
	} );

	it.each( [
		[
			'a repeated per-instance id and a body-level mobile-only anchor',
			'<div id="comp-root"><button id="comp-a"><i id="icon"></i>A</button><button id="comp-b"><i id="icon"></i>B</button></div>',
			'<span id="section-anchor"></span><div id="comp-root"><button id="comp-a"><i id="icon"></i>A</button><button id="comp-b"><i id="icon"></i>B</button></div>',
			'collapsed-identity-subset',
		],
		[
			'width-specific picture crops in two documents',
			'<main id="gallery"><h1>Wide gallery</h1><picture><source srcset="/crop.png?w=1440"><img alt="Crop" src="/crop.png?w=1440" data-blocks-engine-capture-current-src="/crop.png?w=1440"></picture></main>',
			'<main id="gallery"><nav>Compact navigation</nav><picture><source srcset="/crop.png?w=390"><img alt="Crop" src="/crop.png?w=390" data-blocks-engine-capture-current-src="/crop.png?w=390"></picture></main>',
			'dual-structural',
		],
	] )( 'reconciles %s as expected', ( _label, desktopBody, mobileBody, outcome ) => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const dual = outcome === 'dual-structural';
		const head = dual ? '<head><style>body:not(.compact) main{width:980px}</style></head>' : '';
		capture.file( join( 'html', 'homepage.html' ), `<html>${ head }<body>${ desktopBody }</body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html>${ head }<body${ dual ? ' class="compact"' : '' }>${ mobileBody }</body></html>` );
		const sourceUrl = 'https://gallery.test/';
		const crop = ( width: number ) => `${ sourceUrl }crop.png?w=${ width }`;
		const pngs = new Map( [ 240, 320, 350, 390, 700, 1440 ].map( width => [ width, PNG.sync.write( new PNG( { width, height: 2 } ) ) ] ) );
		const samples = ( pairs: number[][] ) => pairs.map( ( [ viewport, width ] ) => ( {
			viewport, images: [], pictures: [ { ancestorId: 'gallery', position: 0, alt: 'Crop', currentSrc: crop( width ) } ],
		} ) );
		const pictureEntry = dual ? {
			profiles: { desktop: { viewport: { width: 1440, height: 900 } }, mobile: { viewport: { width: 390, height: 844 } } },
			imageRenditions: { desktop: samples( [ [ 320, 320 ], [ 768, 320 ] ] ), mobile: samples( [ [ 320, 240 ], [ 350, 350 ], [ 768, 700 ] ] ) },
		} : {};
		if ( dual ) for ( const [ width, png ] of pngs ) capture.resource( crop( width ), png, 'image/png' );
		capture.manifest( { version: 1, entries: { [ sourceUrl ]: { slug: 'homepage', html: 'html/homepage.html', ...pictureEntry } } } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.routes[ 0 ].responsiveVariants.outcome ).toBe( outcome );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		if ( outcome === 'collapsed-identity-subset' ) {
			expect( $( 'body > #section-anchor.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
			expect( $( '#comp-a #icon, #comp-b #icon' ) ).toHaveLength( 2 );
		} else {
			const desktop = $( '#gallery picture' );
			const mobile = $( '#gallery--data-blocks-engine-capture-mobile picture' );
			expect( desktop ).toHaveLength( 1 );
			expect( mobile ).toHaveLength( 1 );
			for ( const [ picture, expected ] of [ [ desktop, [ [ 768, 320 ] ] ], [ mobile, [ [ 320, 240 ], [ 350, 350 ], [ 390, 390 ] ] ] ] as const ) {
				expect( picture.find( 'img' ).attr( CURRENT_SOURCE_ATTRIBUTE ) ).toBeUndefined();
				const sources = picture.find( 'source[media]' );
				const widest = picture.find( 'source:not([media])' ).first().attr( 'srcset' )!;
				expect( readFileSync( join( website, decodeURIComponent( widest ) ) ) ).toEqual( pngs.get( picture === desktop ? 1440 : 700 ) );
				expect( sources ).toHaveLength( expected.length );
				for ( const [ i, [ viewport, width ] ] of expected.entries() ) {
					const source = sources.eq( i );
					expect( source.attr( 'media' ) ).toBe( `(max-width: ${ viewport }px)` );
					const local = source.attr( 'srcset' )!;
					expect( readFileSync( join( website, decodeURIComponent( local ) ) ) ).toEqual( pngs.get( width ) );
				}
			}
		}
	} );
	const exportDualCapture = ( desktopBody: string, mobileBody: string ) => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), `<html><body>${ desktopBody }</body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><body>${ mobileBody }</body></html>` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'weebly', summary: {}, failures: [] } );
		return {
			receipt: JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ),
			$: cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ),
		};
	};

	it( 'ships only a re-parented component once per viewport and collapses the rest of the page', () => {
		// The phone layout moves one form field into a differently built wrapper.
		// Everything else, the header included, is the same component tree on
		// both sides.
		const header = '<header id="comp-header"><nav><a href="#about">About</a></nav></header>';
		const section = '<section id="about"><h2>About</h2></section>';
		const { receipt, $ } = exportDualCapture(
			header + section + '<form id="comp-form"><div class="grid"><div class="cell"><label for="field-a">A</label><input id="field-a"></div><div class="cell"><input id="field-b" aria-describedby="hint-b"><span id="hint-b">Hint</span></div></div></form>',
			header + section + '<form id="comp-form"><div class="grid"><div class="cell"><label for="field-a">A</label><input id="field-a"></div></div><div class="stack"><div class="cell"><input id="field-b" aria-describedby="hint-b"><span id="hint-b">Hint</span></div></div></form>'
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset', divergedComponents: 1 } );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'header#comp-header' ) ).toHaveLength( 1 );
		expect( $( 'a[href="#about"]' ) ).toHaveLength( 1 );
		expect( $( '#about' ) ).toHaveLength( 1 );
		// Each viewport renders its own form, and the phone copy's ids and the
		// references inside it move together.
		expect( $( '#comp-form.data-blocks-engine-capture-desktop-only .grid' ) ).toHaveLength( 1 );
		const phone = $( '#comp-form--data-blocks-engine-capture-mobile.data-blocks-engine-capture-mobile-only' );
		expect( phone ).toHaveLength( 1 );
		expect( phone.find( '.grid, .stack' ) ).toHaveLength( 2 );
		expect( phone.find( 'label' ).attr( 'for' ) ).toBe( 'field-a--data-blocks-engine-capture-mobile' );
		expect( phone.find( '#field-b--data-blocks-engine-capture-mobile' ).attr( 'aria-describedby' ) ).toBe( 'hint-b--data-blocks-engine-capture-mobile' );
		expect( $( '#comp-form' ).next().is( phone ) ).toBe( true );
		const ids = $( '[id]' ).toArray().map( ( node ) => $( node ).attr( 'id' ) );
		expect( new Set( ids ).size ).toBe( ids.length );
	} );

	it( 'keeps dual documents when a re-parented component holds a link target', () => {
		// Renaming the phone copy would move the target a link points at.
		const { receipt } = exportDualCapture(
			'<nav><a href="#field-b">Jump</a></nav><form id="comp-form"><div class="grid"><div class="cell"><input id="field-a"></div><div class="cell"><input id="field-b"></div></div></form>',
			'<nav><a href="#field-b">Jump</a></nav><form id="comp-form"><div class="grid"><div class="cell"><input id="field-a"></div></div><div class="stack"><div class="cell"><input id="field-b"></div></div></form>'
		);
		expect( receipt.routes[ 0 ].responsiveVariants.outcome ).toBe( 'dual-structural' );
	} );

	it( 'reconciles mobile-only content into the matched parent as one tree', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<html><body><main><div id="comp-root">' +
				'<div id="comp-hero"><h1>About</h1></div>' +
				'<div id="comp-desktop-map">Desktop only</div>' +
				'</div></main></body></html>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><main><div id="comp-root">' +
				'<div id="comp-hero"><h1>About</h1></div>' +
				'<div id="comp-mobile-menu">Mobile only</div>' +
				'</div><p>Stray mobile note</p></main></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'weebly',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		// The matched wrappers correspond, so the stray note joins its parent on
		// the one tree and each side's unique block is width-scoped in place.
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( '#comp-mobile-menu' ) ).toHaveLength( 1 );
		expect( $( '#comp-mobile-menu' ).hasClass( 'data-blocks-engine-capture-mobile-only' ) ).toBe( true );
		expect( $( '#comp-desktop-map' ).hasClass( 'data-blocks-engine-capture-desktop-only' ) ).toBe( true );
		expect( $( 'main > p' ).hasClass( 'data-blocks-engine-capture-mobile-only' ) ).toBe( true );
		const receipt = JSON.parse(
			readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' )
		);
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( {
			variants: 1,
			outcome: 'collapsed-identity-subset',
		} );
	} );

	it( 'exports Google Sites URL tiles with their declared URL and original sizing wrappers', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const declaredUrl = 'https://widget.example/contact-widget?site=garden&view=contact';
		const intermediateUrl = 'https://www.gstatic.com/atari/embeds/example/intermediate-frame-minified.html';
		const html = canonicalizeGoogleSitesHtml( '<html><body><main>' +
			'<div class="WIdY2d M1aSXe"><div style="padding-top:58.6080586081%"></div>' +
			`<div class="YMEQtf"><div class="w536ob" data-url="${ declaredUrl.replace( '&', '&amp;' ) }" aria-label="Whole page embed">` +
			`<iframe title="Contact widget" style="width:100%;height:100%" src="${ intermediateUrl }" data-blocks-engine-capture-visual-iframe-src="${ intermediateUrl }" data-blocks-engine-capture-visual-iframe-width="1155" data-blocks-engine-capture-visual-iframe-height="677"></iframe>` +
			'</div></div></div></main></body></html>' );
		capture.file( join( 'html', 'homepage.html' ), html );
		capture.manifest( { version: 1, entries: { 'https://garden.example/': { html: 'html/homepage.html' } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://garden.example/', platform: 'google-sites', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'iframe' ) ).toHaveLength( 1 );
		expect( $( 'div.w536ob > iframe' ).attr( 'src' ) ).toBe( declaredUrl );
		expect( $( '.WIdY2d.M1aSXe > div' ).first().attr( 'style' ) ).toBe( 'padding-top:58.6080586081%' );
		expect( $( '.WIdY2d.M1aSXe > .YMEQtf > .w536ob > iframe' ) ).toHaveLength( 1 );
		expect( $( 'iframe' ).attr( 'title' ) ).toBe( 'Contact widget' );
		expect( $( 'iframe' ).attr( 'height' ) ).toBe( '677' );
		expect( $.html() ).not.toContain( intermediateUrl );
	} );

	it( 'preserves only capture-attested bounded HTTPS iframe surfaces', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<html><body><main>' +
				'<iframe class="map" data-blocks-engine-node-id="n7" title="Map" style="width:100%;height:auto;aspect-ratio:16 / 9" src="https://source.example/wrong" width="100%" height="100%" allow="fullscreen" loading="lazy" sandbox="allow-scripts" referrerpolicy="no-referrer" allowfullscreen frameborder="0" onclick="steal()" srcdoc="<script>steal()</script>" data-blocks-engine-capture-visual-iframe-src="https://maps.example/embed" data-blocks-engine-capture-visual-iframe-width="1280" data-blocks-engine-capture-visual-iframe-height="350"></iframe>' +
				'<iframe src="https://hidden.example/embed" width="500" height="300"></iframe>' +
				'<iframe src="javascript:steal()" data-blocks-engine-capture-visual-iframe-src="javascript:steal()" data-blocks-engine-capture-visual-iframe-width="500" data-blocks-engine-capture-visual-iframe-height="300"></iframe>' +
				'<iframe src="https://zero.example/embed" data-blocks-engine-capture-visual-iframe-src="https://zero.example/embed" data-blocks-engine-capture-visual-iframe-width="0" data-blocks-engine-capture-visual-iframe-height="300"></iframe>' +
			'</main></body></html>' );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'iframe' ) ).toHaveLength( 1 );
		expect( $( 'iframe' ).attr( 'src' ) ).toBe( 'https://maps.example/embed' );
		expect( $( 'iframe' ).attr( 'width' ) ).toBe( '100%' );
		expect( $( 'iframe' ).attr( 'height' ) ).toBe( '350' );
		expect( $( 'iframe' ).attr( 'class' ) ).toBe( 'map' );
		// Its box-tree binding survives, so the frame keeps its captured geometry.
		expect( $( 'iframe' ).attr( 'data-blocks-engine-node-id' ) ).toBe( 'n7' );
		// The authored box wins over the one viewport's attested pixel size.
		expect( $( 'iframe' ).attr( 'style' ) ).toBe( 'width:100%;height:auto;aspect-ratio:16 / 9' );
		expect( $( 'iframe' ).attr( 'frameborder' ) ).toBe( '0' );
		expect( $( 'iframe' ).attr( 'onclick' ) ).toBeUndefined();
		expect( $( 'iframe' ).attr( 'srcdoc' ) ).toBeUndefined();
		expect( $.html() ).not.toContain( 'data-blocks-engine-capture-visual-iframe-' );
	} );

	it( 'keeps a visual iframe frameborder only when it is a plain 0 or 1', () => {
		const cases = [
			{ name: 'zero', authored: ' frameborder="0"', expected: '0' },
			{ name: 'one', authored: ' frameborder="1"', expected: '1' },
			{ name: 'absent', authored: '', expected: undefined },
			{ name: 'empty', authored: ' frameborder=""', expected: undefined },
			{ name: 'keyword', authored: ' frameborder="no"', expected: undefined },
			{ name: 'other number', authored: ' frameborder="10"', expected: undefined },
			{ name: 'unit', authored: ' frameborder="0px"', expected: undefined },
		];
		const frames = cases.map( ( { name, authored } ) =>
			`<iframe title="${ name }" src="https://video.example/embed"${ authored } data-blocks-engine-capture-visual-iframe-src="https://video.example/embed" data-blocks-engine-capture-visual-iframe-width="640" data-blocks-engine-capture-visual-iframe-height="360"></iframe>`
		).join( '' );
		const source = `<html><body><main>${ frames }<iframe title="unattested" src="https://hidden.example/embed" frameborder="0"></iframe></main></body></html>`;
		const expected = cases.map( ( { name, expected } ) => [ name, expected ] );
		// Phone documents are frozen before export, so both serializations must agree.
		for ( const html of [ source, sanitizeFrozenHtml( source ) ] ) {
			const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
			const outputDir = capture.build();
			capture.file( join( 'html', 'homepage.html' ), html );
			capture.manifest( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } } } );
			exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
			const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
			expect( $( 'iframe' ).toArray().map( frame => [ $( frame ).attr( 'title' ), $( frame ).attr( 'frameborder' ) ] ) ).toEqual( expected );
		}
	} );

	it( 'keeps a percentage-width embed fitting viewports narrower than the one it was measured in', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		// Measured by a ~402px phone profile: the authored 100% resolved to 401px.
		capture.file( join( 'html', 'homepage.html' ), sanitizeFrozenHtml(
				'<html><body style="margin:0"><main>' +
					'<iframe title="Map" style="border:0" src="https://maps.example/embed" width="100%" height="100%" data-blocks-engine-capture-visual-iframe-src="https://maps.example/embed" data-blocks-engine-capture-visual-iframe-width="401" data-blocks-engine-capture-visual-iframe-height="300"></iframe>' +
				'</main></body></html>'
			) );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const browser = await browserContext();
		const server = await startStaticServer( join( outputDir, 'website' ) );
		try {
			const page = await browser.newPage();
				await page.setViewportSize( { width: 390, height: 900 } );
			await page.route( 'https://maps.example/**', route => route.fulfill( { contentType: 'text/html', body: '' } ) );
			await page.goto( server.url );
			const box = await page.locator( 'iframe[title="Map"]' ).boundingBox();
			expect( await page.evaluate( () => document.documentElement.scrollWidth ) ).toBe( 390 );
			expect( box ).toMatchObject( { width: 390, height: 300 } );
		} finally {
			await browser.close();
			await server.close();
		}
	} );

	it( 'rejects unsafe shared-style media attributes', () => {
		expect( portableInlineStyle( ' media="screen & <style"', '.unsafe{}' ) ).toBeUndefined();
		expect( portableInlineStyle( ' media="screen and (min-width: 1px)"', '.safe{}' ) ).toEqual( {
			key: 'screen and (min-width: 1px)\n.safe{}',
			media: 'screen and (min-width: 1px)',
		} );
	} );

	it( 'preserves validated HubSpot form descriptors across raced desktop and mobile captures', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const descriptor =
			'class="hs-form-frame contact-form" data-portal-id="145288931" data-form-id="D320B12E-97D4-4FC0-91BE-27D99192F4E9" data-region="EU1"';
		const adversarial =
			'<div class="hs-form-frame" data-portal-id="145288931"><iframe src="https://js-eu1.hsforms.net/forms/embed/v2/?portalId=145288931"></iframe></div><iframe src="https://evil.example/form" srcdoc="<script>steal()</script>"></iframe><object data="https://evil.example/payload"></object><embed src="data:text/html,evil"><base href="https://evil.example/"><a href="java\nscript:steal()">unsafe</a><noscript>fallback</noscript>';
		capture.file( join( 'html', 'homepage.html' ), `<html><body><main><div ${ descriptor }><iframe src="https://js-eu1.hsforms.net/forms/embed/v2/?portalId=145288931&amp;formId=d320b12e-97d4-4fc0-91be-27d99192f4e9&amp;region=eu1" onload="steal()" srcdoc="<script>steal()</script>"></iframe></div>${ adversarial }<script src="https://js-eu1.hsforms.net/forms/embed/v2.js"></script></main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><body><main><div ${ descriptor }></div>${ adversarial }<script src="https://js-eu1.hsforms.net/forms/embed/v2.js"></script></main></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect(
			$( '.hs-form-frame[data-portal-id="145288931"][data-form-id][data-region="EU1"]' )
		).toHaveLength( 1 );
		expect( $( '.hs-form-frame iframe' ).attr( 'src' ) ).toBe(
			'https://js-eu1.hsforms.net/forms/embed/v2/?portalId=145288931&formId=d320b12e-97d4-4fc0-91be-27d99192f4e9&region=eu1'
		);
		expect( $( 'iframe' ) ).toHaveLength( 1 );
		expect( html ).not.toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html ).not.toMatch( /<(?:script|noscript|object|embed|base)\b/i );
		expect( html ).not.toMatch( /\s(?:onload|srcdoc)=/i );
		expect( html ).not.toContain( 'javascript:' );
		expect( html ).not.toContain( 'evil.example' );
	} );

	it( 'bounds declarative form synthesis deterministically on desktop and mobile', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const forms = Array.from(
			{ length: 40 },
			( _, index ) =>
				`<div class="hs-form-frame" data-portal-id="${
					index + 1
				}" data-form-id="d320b12e-97d4-4fc0-91be-27d99192f4e9" data-region="eu1"></div>`
		).join( '' );
		for ( const path of [ 'html/homepage.html', 'html-mobile/homepage.html' ] )
			capture.file( path, `<html><body>${ forms }</body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '.hs-form-frame' ) ).toHaveLength( 40 );
		expect( $( '.hs-form-frame iframe' ) ).toHaveLength( 32 );
		expect( $( '.hs-form-frame' ).eq( 31 ).find( 'iframe' ).attr( 'src' ) ).toContain(
			'portalId=32'
		);
		expect( $( '.hs-form-frame' ).eq( 32 ).find( 'iframe' ) ).toHaveLength( 0 );
	} );

	it( 'keeps retrieved LQIP and hydrated image URLs distinct during export', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const base = 'https://static.wixstatic.com/media/asset~mv2.jpg/v1/fill/';
		const lqip = `${ base }w_147,h_97,al_c,blur_2,enc_auto/asset.jpg`;
		const hydrated = `${ base }w_685,h_386,al_c,enc_auto/asset.jpg`;
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img id="lqip" src="${ lqip }"><img id="hydrated" src="${ hydrated }"></body></html>` );
		capture.manifest( {  version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		capture.directory( 'resources' );
		const resources: Record<string, { path: string; contentType: string }> = {};
		const media = MediaStubStore.load( outputDir );
		for ( const [ url, filename, bytes ] of [ [ lqip, 'lqip.jpg', 'blurred' ], [ hydrated, 'hydrated.jpg', 'sharp' ] ] ) {
			const path = join( outputDir, 'media', filename );
			writeFileSync( path, bytes );
			resources[ url ] = { path: `media/${ filename }`, contentType: 'image/jpeg' };
			// The backdrop also has an independent media fetch; the hydrated
			// image was retrieved by the browser resource capture.
			if ( url === lqip ) media.markSuccess( url, path );
		}
		media.flush();
		capture.json( join( 'resources', 'manifest.json' ), { version: 1, resources, failures: [] } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '#lqip' ).attr( 'src' ) ).toBe( '/media/lqip.jpg' );
		expect( $( '#hydrated' ).attr( 'src' ) ).toBe( '/media/hydrated.jpg' );
		expect( readFileSync( join( outputDir, 'website/media/lqip.jpg' ), 'utf8' ) ).toBe( 'blurred' );
		expect( readFileSync( join( outputDir, 'website/media/hydrated.jpg' ), 'utf8' ) ).toBe( 'sharp' );
	} );

	it( 'exports a loading region resolved at the other widths capture swept', () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		const sourceUrl = 'https://example.com/';
		const page = ( region: string ) => `<main><h1>Catalog</h1>${ region }<p>Contact us</p></main>`;
		const photo = 'https://example.com/product.png';
		const bytes = PNG.sync.write( new PNG( { width: 2, height: 2 } ) );
		capture.resource( photo, bytes, 'image/png' );
		const ready = page( `<div><h2>Products</h2><img src="${ photo }" onload="track()"></div>` );
		const imageRenditions = { desktop: [ 390, 1440 ].map( viewport => ( { viewport, images: [], loaders: ready } ) ) };
		capture.page( sourceUrl, page( '<div><span role="progressbar"></span></div>' ), { entry: { imageRenditions } } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		expect( $( 'main h2' ).text() ).toBe( 'Products' );
		expect( $( '[role="progressbar"]' ) ).toHaveLength( 0 );
		expect( $( 'main img' ).attr( 'onload' ) ).toBeUndefined();
		const local = $( 'main img' ).attr( 'src' )!;
		expect( local ).toMatch( /^\// );
		expect( readFileSync( join( website, local ) ) ).toEqual( bytes );
	} );

	it( 'exports phone and desktop cell renditions on a route whose phone document collapsed', () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		const sourceUrl = 'https://example.com/';
		const rendition = ( width: number ) => `https://cdn.example/dish.jpg?w=${ width }&h=2`;
		const markup = ( width: number ) => `<html><body><main><img alt="Dish" class="cover" src="${ rendition( width ) }" srcset="${ rendition( width ) } 1x, ${ rendition( width * 2 ) } 2x"></main></body></html>`;
		const bytes = new Map( [ 165, 330, 171, 342, 222, 444, 286, 572 ].map( width => [ width, PNG.sync.write( new PNG( { width, height: 2 } ) ) ] ) );
		for ( const [ width, png ] of bytes ) capture.resource( rendition( width ), png, 'image/png' );
		// The phone check kept the route dual, but its phone document is the
		// desktop structure, so assembly ships one document.
		const slot = ( width: number ) => ( { src: rendition( width ), srcset: `${ rendition( width ) } 1x, ${ rendition( width * 2 ) } 2x`, alt: 'Dish', class: 'cover' } );
		const imageRenditions = { mobile: [ { viewport: 390, images: [ slot( 165 ) ] } ], desktop: [ { viewport: 768, images: [ slot( 222 ) ] } ] };
		capture.page( sourceUrl, markup( 286 ), { mobile: markup( 171 ), entry: { imageRenditions } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( { variants: 1, outcome: 'collapsed-equivalent' } );
		const website = join( outputDir, 'website' );
		const $ = cheerio.load( readResolvedPage( website, join( website, 'index.html' ) ) );
		const image = $( 'img' );
		expect( image ).toHaveLength( 1 );
		expect( image.attr( 'sizes' ) ).toBe( '(width: 390px) 165px, (width: 768px) 222px, 286px' );
		const urls = new Map( image.attr( 'srcset' )!.split( ', ' ).map( candidate => candidate.split( ' ' ).reverse() as [ string, string ] ) );
		for ( const width of [ 165, 222, 286 ] ) expect( readFileSync( join( website, decodeURIComponent( urls.get( `${ width }w` )! ) ) ) ).toEqual( bytes.get( width ) );
	} );

	it( 'exports density renditions observed at other widths as selectable local files', async () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		const sourceUrl = 'https://example.com/';
		const rendition = ( width: number ) => `https://cdn.example/hero.jpg?w=${ width }&h=2`;
		const markup = ( width: number ) => `<main><img alt="Hero" src="${ rendition( width ) }" srcset="${ rendition( width ) } 1x, ${ rendition( width * 2 ) } 2x"></main>`;
		const bytes = new Map( [ 300, 600, 400, 800 ].map( width => [ width, PNG.sync.write( new PNG( { width, height: 2 } ) ) ] ) );
		for ( const [ width, png ] of bytes ) capture.resource( rendition( width ), png, 'image/png' );
		// Capture swept 390px and recorded the slot's rendition there; no reference document exists.
		const observed = { src: rendition( 300 ), srcset: `${ rendition( 300 ) } 1x, ${ rendition( 600 ) } 2x`, alt: 'Hero', class: '' };
		capture.page( sourceUrl, markup( 400 ), { entry: { imageRenditions: { desktop: [ { viewport: 390, images: [ observed ] } ] } } } );
		exportWebsiteCapture( { outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const html = readResolvedPage( website, join( website, 'index.html' ) );
		const image = cheerio.load( html )( 'img' );
		expect( image.attr( 'sizes' ) ).toBe( '(width: 390px) 300px, 400px' );
		const urls = new Map( image.attr( 'srcset' )!.split( ', ' ).map( candidate => {
			const [ url, width ] = candidate.split( ' ' );
			return [ width, url ];
		} ) );
		for ( const width of [ 300, 400, 800 ] ) {
			const url = urls.get( `${ width }w` );
			expect( url ).toMatch( /^\// );
			expect( readFileSync( join( website, decodeURIComponent( url! ) ) ) ).toEqual( bytes.get( width ) );
		}
		expect( image.attr( 'src' ) ).toBe( urls.get( '400w' ) );
		const server = await startStaticServer( website );
		try {
			const browser = await browserContext();
			for ( const [ viewport, renditionWidth ] of [ [ 390, 300 ], [ 1440, 400 ] ] ) {
				const page = await browser.newPage();
				await page.setViewportSize( { width: viewport, height: 800 } );
				await page.goto( server.url );
				const selected = await page.locator( 'img' ).evaluate( async img => {
					const image = img as HTMLImageElement;
					await image.decode();
					return new URL( image.currentSrc ).pathname;
				} );
				expect( selected ).toBe( urls.get( `${ renditionWidth }w` ) );
				await page.close();
			}
		} finally {
			await server.close();
		}
	} );

	it( 'localizes a same-origin srcset whose candidate URLs contain commas', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		// An image-service path carries its transform in the URL, commas and all.
		const variant = ( width: number, height: number ) =>
			`/media/asset~mv2.png/v1/fill/w_${ width },h_${ height },al_c,q_85,enc_avif,quality_auto/file.png`;
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img src="${ variant( 58, 57 ) }" srcset="${ variant( 58, 57 ) } 1x, ${ variant(
				116,
				114
			) } 2x"></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/media/asset~mv2.png', 'media/asset.png', 'asset' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( cheerio.load( html )( 'img' ).attr( 'srcset' ) ).toBe(
			'/media/asset.png?srcset=1x 1x, /media/asset.png?srcset=2x 2x'
		);
		expect( html ).not.toContain( '/v1/fill/' );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
	} );

	it( 'keeps a ?tab= link on the captured route when the value names one of that page\'s tabs', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const tab = ( id: string ) => ( {
			status: 'captured',
			kind: 'selectable-set',
			trigger: { selector: `#${ id }`, tag: 'button', id, role: 'tab', ariaHaspopup: '', dataBindings: {} },
			dialog: { selector: '#panel', tag: 'div', ariaModal: false, html: '<div>Panel</div>', htmlBytes: 12, htmlTruncated: false },
			set: { selector: 'body > div', size: 2, index: 0 },
		} );
		capture.page( "https://example.com/", '<html><body><a id="good" href="https://example.com/treatments?tab=oral-habits">Oral</a><a id="unknown" href="https://example.com/treatments?tab=bogus">Bogus</a><a id="other" href="https://example.com/treatments?page=2">Other</a></body></html>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/treatments", '<html><body><div role="tablist"><button role="tab" id="radix-:r0:-trigger-braces">Braces</button><button role="tab" id="radix-:r0:-trigger-oral-habits">Oral</button></div></body></html>', { entry: { html: 'html/treatments.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: 'https://example.com/treatments',  viewport: { width: 1440, height: 900 },  capturedAt: '2026-08-22T00:00:00.000Z',  states: [ tab( 'radix-:r0:-trigger-braces' ), tab( 'radix-:r0:-trigger-oral-habits' ) ],  initialDialogs: [],  } } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '#good' ).attr( 'href' ) ).toBe( '/treatments/index.html?tab=oral-habits' );
		expect( $( '#unknown' ).attr( 'href' ) ).toBe( 'https://example.com/treatments?tab=bogus' );
		expect( $( '#other' ).attr( 'href' ) ).toBe( 'https://example.com/treatments?page=2' );
		const states = JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) ).pages[ 0 ].components.flatMap( (component: { states: Array<{ evidence?: unknown }> }) => component.states.flatMap( state => state.evidence ? [state.evidence] : [] ) );
		expect( states.map( ( state: { trigger: { tabKey?: string } } ) => state.trigger.tabKey ) ).toEqual( [ 'braces', 'oral-habits' ] );
	} );

	it( 'resolves route links inside a retained panel\'s replay snapshot and interaction evidence as the live panel\'s own', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const panel = '<div id="panel" role="dialog"><a href="https://example.com/about">About</a><a href="https://example.com/about/?utm_source=menu&amp;x=1#team">Team</a><a href="https://example.com/about-us">Alias</a><a href="https://other.example/page">Elsewhere</a></div>';
		capture.file( join( 'html', 'homepage.html' ), `<html><body><button id="open" aria-haspopup="dialog">Menu</button>${ panel.replace( 'role="dialog"', 'role="dialog" hidden' ) }</body></html>` );
		capture.file( join( 'html', 'about.html' ), '<html><head><link rel="canonical" href="https://example.com/about"></head><body><h1>About</h1></body></html>' );
		// The alias ships no page of its own, but its interaction evidence ships.
		const interactions = ( sourceUrl: string ) => ( {  schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl, viewport: { width: 1440, height: 900 }, capturedAt: '2026-11-03T00:00:00.000Z', initialDialogs: [],  states: [ { status: 'captured',  trigger: { selector: '#open', tag: 'button', id: 'open', ariaHaspopup: 'dialog', label: 'Menu', dataBindings: {} },  dialog: { selector: '#panel', tag: 'div', id: 'panel', role: 'dialog', ariaModal: true, presentation: 'modal', html: panel, htmlBytes: panel.length, htmlTruncated: false } } ], } );
		capture.manifest( { version: 1, entries: {  'https://example.com/': { html: 'html/homepage.html', interactions: interactions( 'https://example.com/' ) },  'https://example.com/about': { html: 'html/about.html' },  'https://example.com/about-us': { html: 'html/about.html', interactions: interactions( 'https://example.com/about-us' ) },  } } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const live = $( '[data-blocks-engine-capture-dialog-panel] a' ).first().attr( 'href' );
		expect( live ).toBe( '/about/index.html' );
		const snapshot = JSON.parse( $( '[data-blocks-engine-capture-existing-panel]' ).attr( 'data-blocks-engine-capture-existing-panel' )! ) as Record< string, { html: string } >;
		for ( const phase of [ 'resting', 'opened' ] ) expect( cheerio.load( snapshot[ phase ]!.html )( 'a' ).attr( 'href' ), phase ).toBe( live );
		const liveLinks = $( '[data-blocks-engine-capture-dialog-panel] a' ).map( ( _index, link ) => $( link ).attr( 'href' ) ).get();
		expect( liveLinks[ 2 ] ).toBe( live );
		expect( liveLinks[ 3 ] ).toBe( 'https://other.example/page' );
		const { pages, sharedComponents } = JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) );
		expect( pages.map( ( page: { sourceUrl: string } ) => page.sourceUrl ) ).toEqual( [ 'https://example.com/', 'https://example.com/about-us' ] );
		for ( const page of pages ) {
			const component = sharedComponents[ page.components[ 0 ].ref ] ?? page.components[ 0 ];
			const state = component.states.find( ( candidate: { evidence?: unknown } ) => candidate.evidence );
			const { dialog, trigger } = state.evidence;
			for ( const html of [ state.html, dialog.html ] ) {
				const evidence = cheerio.load( html );
				expect( evidence( 'a' ).map( ( _index, link ) => evidence( link ).attr( 'href' ) ).get() ).toEqual( liveLinks );
			}
			expect( dialog.htmlBytes ).toBe( Buffer.byteLength( dialog.html ) );
			expect( trigger.selector ).toBe( '#open' );
		}
	} );

	it( 'localizes images named inside captured interaction states, including renditions that were never downloaded', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const rendition = ( width: number, height: number ) =>
			`https://cdn.example/images/portrait.png/v1/fill/w_${ width },h_${ height },al_c,q_90,enc_webp/portrait.webp`;
		const page = `<html><body><a href="https://cdn.example/images/portrait.png" download>Download</a><span data-image-src="https://cdn.example/images/portrait.png"><img src="${ rendition( 534, 713 ) }" alt="Portrait"></span><button id="open" aria-haspopup="dialog">Open</button></body></html>`;
		capture.file( join( 'html', 'homepage.html' ), page );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': {  html: 'html/homepage.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: 'https://example.com/',  viewport: { width: 1440, height: 900 },  capturedAt: '2026-08-22T00:00:00.000Z',  states: [  {  status: 'captured',  trigger: { selector: '#open', tag: 'button', id: 'open', ariaHaspopup: 'dialog', dataBindings: {} },  dialog: {  selector: '#panel',  tag: 'div',  id: 'panel',  role: 'dialog',  ariaModal: true,  /*  The 352px rendition is not the one that was downloaded. */  html: `<div id="panel" role="dialog"><img src="${ rendition( 352, 470 ) }" srcset="${ rendition( 352, 470 ) } 1x, ${ rendition( 704, 940 ) } 2x"></div>`,  htmlBytes: 100,  htmlTruncated: false,  },  },  ],  initialDialogs: [],  },  },  },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( rendition( 534, 713 ), 'media/portrait.webp', 'portrait' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const states = readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' );
		expect( states ).not.toContain( 'cdn.example' );
		expect( states ).toContain( '/media/portrait.webp' );
		const website = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( website ).not.toContain( 'cdn.example' );
		expect( website ).toContain( 'data-image-src="/media/portrait.webp"' );
	} );

	it( 'localizes protocol-relative images inside captured interaction states', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		// Authored markup names the chart protocol-relative; the downloader
		// resolved it against the https page.
		const authored = '//cdn.example/files/size-chart.jpg?w=1200';
		const downloaded = 'https://cdn.example/files/size-chart.jpg?w=640';
		const panel = `<div id="panel" role="dialog"><img src="${ authored }" alt="Size chart"></div>`;
		// The page names a different rendition of the chart, so the panel's
		// reference resolves only through its media family.
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img src="${ downloaded }" alt=""><button id="open" aria-haspopup="dialog">Size guide</button></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': {  html: 'html/homepage.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: 'https://example.com/',  viewport: { width: 1440, height: 900 },  capturedAt: '2026-10-22T00:00:00.000Z',  states: [  {  status: 'captured',  trigger: { selector: '#open', tag: 'button', id: 'open', ariaHaspopup: 'dialog', dataBindings: {} },  dialog: { selector: '#panel', tag: 'div', id: 'panel', role: 'dialog', ariaModal: true, html: panel, htmlBytes: panel.length, htmlTruncated: false },  },  ],  initialDialogs: [],  },  },  },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( downloaded, 'media/size-chart.jpg', 'chart' , media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const states = readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' );
		expect( states ).not.toContain( 'cdn.example' );
		expect( states ).toContain( '/media/size-chart.jpg' );
		const website = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( website ).not.toContain( 'R0lGODlhAQAB' );
		expect( website ).toContain( 'src="/media/size-chart.jpg"' );
	} );

	it( 'localizes root- and document-relative images inside captured interaction states', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const pageUrl = 'https://example.com/page/';
		// The route document names the images by resolved URL, while the
		// interaction-state HTML keeps the source's authored relative URLs.
		const panel = '<div id="panel" role="dialog"><img src="/photos/a.jpg" alt="A"><img src="photos/b.jpg" alt="B"></div>';
		capture.file( join( 'html', 'page.html' ), '<html><body><img src="https://example.com/photos/a.jpg" alt=""><img src="https://example.com/page/photos/b.jpg" alt=""><button id="open" aria-haspopup="dialog">Open</button></body></html>' );
		capture.manifest( {  version: 1,  entries: {  [ pageUrl ]: {  html: 'html/page.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: pageUrl,  viewport: { width: 1440, height: 900 },  capturedAt: '2026-10-22T00:00:00.000Z',  states: [  {  status: 'captured',  trigger: { selector: '#open', tag: 'button', id: 'open', ariaHaspopup: 'dialog', dataBindings: {} },  dialog: { selector: '#panel', tag: 'div', id: 'panel', role: 'dialog', ariaModal: true, html: panel, htmlBytes: panel.length, htmlTruncated: false },  },  ],  initialDialogs: [],  },  },  },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/photos/a.jpg', 'media/a.jpg', 'a', media );
		capture.media( 'https://example.com/page/photos/b.jpg', 'media/b.jpg', 'b', media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: pageUrl, platform: 'generic', summary: {}, failures: [] } );
		const states = readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' );
		expect( states ).not.toContain( '/photos/a.jpg' );
		expect( states ).not.toContain( 'photos/b.jpg' );
		expect( states ).toContain( 'src=\\"/media/a.jpg\\"' );
		expect( states ).toContain( 'src=\\"/media/b.jpg\\"' );
		const website = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( website ).toContain( 'src="/media/a.jpg"' );
		expect( website ).toContain( 'src="/media/b.jpg"' );
	} );

	it( 'localizes large media referenced only by gallery frames', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const frameUrl = 'https://example.com/photos/large-frame.jpg';
		const pageUrl = 'https://example.com/';
		const page = '<html><body><section id="carousel"><div id="stage"></div><button id="previous">Previous</button><button id="next">Next</button></section></body></html>';
		capture.file( join( 'html', 'homepage.html' ), page );
		const mediaPath = join( outputDir, 'media', 'large-frame.jpg' );
		writeFileSync( mediaPath, Buffer.alloc( 6 * 1024 * 1024, 1 ) );
		capture.manifest( {  version: 1,  entries: { [ pageUrl ]: {  html: 'html/homepage.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: pageUrl,  viewport: { width: 1440, height: 900 }, capturedAt: '2026-10-09T00:00:00.000Z',  states: [ { status: 'captured', kind: 'gallery', trigger: { selector: '#carousel', tag: 'section', ariaHaspopup: '', dataBindings: {} }, gallery: { inline: {  selector: '#carousel', stage: ':scope > div', next: '#next', previous: '#previous', viewport: { width: 1440, height: 900 }, order: [ frameUrl ], initial: 0,  frames: [ { key: frameUrl, html: `<div><img src="${frameUrl}"></div>`, text: [] } ], coverage: 'complete', restoration: 'verified', autoplay: 'unmeasured',  } } } ], initialDialogs: [],  },  } },  } );
		const media = MediaStubStore.load( outputDir );
		media.markSuccess( frameUrl, mediaPath );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: pageUrl, platform: 'generic', summary: {}, failures: [] } );
		const states = readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' );
		expect( states ).not.toContain( frameUrl );
		expect( states ).toContain( '/media/large-frame.jpg' );
		expect( existsSync( join( outputDir, 'website', 'media', 'large-frame.jpg' ) ) ).toBe( true );
	} );

	it( 'keeps htmlBytes equal to the html length after localizing interaction-state images', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const rendition = ( width: number ) =>
			`https://cdn.example/images/portrait.png/v1/fill/w_${ width },h_${ width },al_c/portrait.webp`;
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img src="${ rendition( 534 ) }"><button id="a" aria-haspopup="dialog">A</button><button id="b" aria-haspopup="dialog">B</button></body></html>` );
		const region = ( id: string, html: string, htmlBytes: number ) => ( {
			status: 'captured',
			trigger: { selector: `#${ id }`, tag: 'button', id, ariaHaspopup: 'dialog', dataBindings: {} },
			dialog: { selector: `#p-${ id }`, tag: 'div', id: `p-${ id }`, role: 'dialog', ariaModal: true, html, htmlBytes, htmlTruncated: false },
		} );
		const html = ( label: string ) => `<div>${ label } caf\u00e9 \u2603<img src="${ rendition( 352 ) }"></div>`;
		const exact = html( 'exact' );
		const stale = html( 'stale' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': {  html: 'html/homepage.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: 'https://example.com/',  viewport: { width: 1440, height: 900 },  capturedAt: '2026-08-22T00:00:00.000Z',  states: [ region( 'a', exact, Buffer.byteLength( exact ) ), region( 'b', stale, 12345 ) ],  initialDialogs: [],  },  },  },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( rendition( 534 ), 'media/portrait.webp', 'portrait' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const states = JSON.parse( readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ) ).pages[ 0 ].components.flatMap( (component: { states: Array<{ evidence?: unknown }> }) => component.states.flatMap( state => state.evidence ? [state.evidence] : [] ) );
		expect( states[ 0 ].dialog.html ).not.toContain( 'cdn.example' );
		expect( states[ 0 ].dialog.htmlBytes ).toBe( Buffer.byteLength( states[ 0 ].dialog.html ) );
		expect( states[ 1 ].dialog.html ).not.toContain( 'cdn.example' );
		expect( states[ 1 ].dialog.htmlBytes ).toBe( 12345 );
	} );

	it( 'keeps a lazy image whose bare original was never fetched on its localized srcset renditions', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		// A lazy loader names the full-size original in src/data-src/data-image and
		// lets srcset carry the width renditions. Only the renditions were fetched.
		const bare = 'https://images.cdn.example/content/portrait.jpg';
		const rendition = ( width: number ) => `${ bare }?format=${ width }w`;
		// An image with nothing localized still falls back to a blank, wherever
		// its URL is named, including entity-quoted JSON.
		const lost = 'https://images.cdn.example/content/lost.jpg';
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img data-src="${ bare }" data-image="${ bare }" src="${ bare }" srcset="${ rendition(
				300
			) } 300w, ${ rendition( 750 ) } 750w, ${ rendition( 2500 ) } 2500w" alt="Portrait">` +
				`<img id="lost" src="${ lost }" alt=""><div data-config="{&quot;assetUrl&quot;:&quot;${ lost }&quot;}"></div></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		for ( const width of [ 300, 750 ] ) {
			capture.file( join( 'media', `portrait-${ width }.jpg` ), `portrait ${ width }` );
			media.markSuccess( rendition( width ), join( outputDir, 'media', `portrait-${ width }.jpg` ) );
		}
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		const image = $( 'img[alt="Portrait"]' );
		expect( $.html( image ) ).not.toContain( 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' );
		expect( html ).not.toContain( lost );
		expect( $( '#lost' ).attr( 'src' ) ).toBe( 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' );
		expect( image.attr( 'srcset' ) ).toContain( '/media/portrait-300.jpg 300w' );
		expect( image.attr( 'srcset' ) ).toContain( '/media/portrait-750.jpg 750w' );
		expect( image.attr( 'src' ) ).toBe( '/media/portrait-750.jpg' );
		expect( image.attr( 'data-src' ) ).toBe( '/media/portrait-750.jpg' );
		expect( image.attr( 'data-image' ) ).toBe( '/media/portrait-750.jpg' );
	} );

	it( 'keeps a runtime-selected desktop rendition whose uncaptured sibling embeds the bare original as a prefix', () => {
		// An image runtime derives renditions by appending to the bare asset URL
		// (`…/IMG_2019.JPG/:/` + `rs=w:1160,h:720`), so the frozen srcset names
		// candidates the browser never fetched next to the one it painted — and
		// the unpainted ones embed a painted sibling's URL as a string prefix.
		// Blanking the uncaptured `rs=w:1160` used to splice every `rs=w:1160,…`
		// sibling too, so the painted desktop rendition was dropped and only the
		// mobile crop survived (#398: gray hero at desktop, fine at phone).
		const capture = exportFixture( { directories: [ 'html', 'resources', 'screenshots' ] } );
		const outputDir = capture.build();
		const cdn = 'https://images.cdn.example';
		const base = `${ cdn }/isteam/ip/abc123/IMG_2019.JPG/:/`;
		const rendition = ( dims: string ) => `${ base }rs=w:${ dims }`;
		const mobile = rendition( '390,h:242' );
		const desktop = rendition( '1160,h:720' );
		const truncated = rendition( '1160' );
		const oversized = rendition( '1160,h:893' );
		const srcset = [ `${ mobile } 390w`, `${ truncated } 1160w`, `${ oversized } 1440w`, `${ desktop } 1160w` ].join(
			', '
		);
		capture.file( join( 'html', 'homepage.html' ), `<html><body><section class="hero"><img id="hero" alt="Studio" sizes="100vw" src="${ base }" srcset="${ srcset }"></section></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		// The browser painted (and so captured) the bare original at mobile, the
		// mobile crop, and the desktop crop; the source never served the
		// truncated width-only and oversized candidates. Cross-origin resources
		// are stored under the CDN-origin hash, as CapturedResourceStore does.
		const captured: Array< [ string, string ] > = [
			[ base, 'base-bytes' ],
			[ mobile, 'mobile-bytes' ],
			[ desktop, 'desktop-bytes' ],
		];
		const resources: Record< string, { path: string; contentType: string } > = {};
		const externalHash = createHash( 'sha256' ).update( cdn ).digest( 'hex' ).slice( 0, 16 );
		for ( const [ url, bytes ] of captured ) {
			const suffix = url === base ? '' : `rs=w:${ url.split( 'rs=w:' )[ 1 ] }`;
			const path = `external/${ externalHash }/isteam/ip/abc123/IMG_2019.JPG/:/${ suffix }.jpg`;
			mkdirSync( dirname( join( outputDir, 'resources', path ) ), { recursive: true } );
			capture.file( join( 'resources', path ), bytes );
			resources[ url ] = { path: `resources/${ path }`, contentType: 'image/jpeg' };
		}
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources,  failures: [ truncated, oversized ].map( ( url ) => ( { url, error: 'HTTP 404' } ) ),  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		const image = $( '#hero' );
		const exportedSrcset = image.attr( 'srcset' ) ?? '';
		// The painted desktop rendition localizes instead of being corrupted away…
		expect( exportedSrcset ).toMatch( /external\/[0-9a-f]+\/isteam\/ip\/abc123\/IMG_2019\.JPG\/%3A\/rs%3Dw%3A1160%2Ch%3A720\.jpg 1160w/ );
		// …while the mobile rendition it must not sacrifice is still selectable.
		expect( exportedSrcset ).toMatch( /rs%3Dw%3A390%2Ch%3A242\.jpg 390w/ );
		// Uncaptured candidates name nothing in the artifact.
		expect( exportedSrcset ).not.toContain( 'rs%3Dw%3A1160 1160w' );
		expect( html ).not.toContain( '%2Ch%3A893' );
		// Nothing the copy can select is allowed to dangle: every local candidate
		// (and the localized src) resolves to a file that shipped.
		for ( const candidate of exportedSrcset.split( /,(?=\s)/ ).map( ( entry ) => entry.trim() ).filter( Boolean ) ) {
			const url = candidate.split( /\s+/ )[ 0 ] ?? '';
			if ( url.startsWith( 'data:' ) ) continue;
			expect( existsSync( join( outputDir, 'website', decodeURIComponent( url ) ) ) ).toBe( true );
		}
		expect( existsSync( join( outputDir, 'website', decodeURIComponent( image.attr( 'src' ) ?? '' ) ) ) ).toBe( true );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedDependencies ).toEqual(
			expect.arrayContaining( [
				expect.objectContaining( { url: truncated } ),
				expect.objectContaining( { url: oversized } ),
			] )
		);
	} );

	it( 'binds an image whose src is a density list to the localized file instead of the placeholder', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const thumb = 'https://cdn.example.test/item-1.jpg';
		const thumb2x = 'https://cdn.example.test/item-1-2x.jpg';
		const list = `${ thumb } 1x, ${ thumb2x } 2x`;
		const lost = 'https://cdn.example.test/lost.jpg';
		capture.file( join( 'html', 'homepage.html' ), `<html><body><picture><source media="(min-width: 0px)" srcset="${ list }">` +
				`<img alt="Item 1" src="${ list }"></picture>` +
				`<img id="lost" src="${ lost }" alt=""></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( thumb, 'media/item-1.jpg', 'item 1' , media );
		capture.media( thumb2x, 'media/item-1-2x.jpg', 'item 1 2x' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		const image = $( 'img[alt="Item 1"]' );
		expect( image.attr( 'src' ) ).toBe( '/media/item-1.jpg' );
		expect( $.html( image ) ).not.toContain( 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' );
		expect( $( 'source' ).attr( 'srcset' ) ).toContain( '/media/item-1.jpg 1x' );
		expect( $( 'source' ).attr( 'srcset' ) ).toContain( '/media/item-1-2x.jpg 2x' );
		expect( $( '#lost' ).attr( 'src' ) ).toBe( 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' );
	} );

	it( 'declares the type of the localized files on a picture source', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const first = 'https://cdn.example/a.webp';
		const second = 'https://cdn.example/b.webp';
		capture.file( join( 'html', 'homepage.html' ), `<html><body><picture><source type="image/webp" srcset="${ first } 1x, ${ second } 2x">` +
				`<img alt="Sample" src="${ first }"></picture></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( first, 'media/a.avif', 'sample a' , media );
		capture.media( second, 'media/b.avif', 'sample b' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'source' ).attr( 'srcset' ) ).toBe( '/media/a.avif 1x, /media/b.avif 2x' );
		expect( $( 'source' ).attr( 'type' ) ).toBe( 'image/avif' );
	} );

	it( 'does not read a lazy data-src as the src of an image that never loaded', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		// Two slides of the same image: the loader swapped a rendition into the
		// visible one, while the off-screen one still names only its data-src.
		const bare = 'https://images.cdn.example/content/slide.jpg';
		const rendition = `${ bare }?format=500w`;
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img id="loaded" data-src="${ bare }" src="${ rendition }" alt="">` +
				`<img id="unloaded" data-src="${ bare }" alt=""></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( rendition, 'media/slide-500.jpg', 'slide 500' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '#loaded' ).attr( 'src' ) ).toBe( '/media/slide-500.jpg' );
		expect( $( '#unloaded' ).attr( 'src' ) ).toBeUndefined();
	} );

	it( 'localizes deduplicated captured width renditions before returning early', () => {
		const capture = exportFixture( { directories: [ 'html', 'resources/media', 'screenshots' ] } );
		const outputDir = capture.build();
		const bare = 'https://example.com/media/plant.webp';
		const firstRendition = `${ bare }?format=300w`;
		const secondRendition = `${ bare }?format=600w`;
		capture.file( join( 'html', 'homepage.html' ), `<img data-src="${ bare }" src="${ firstRendition }"><img data-src="${ bare }" src="${ secondRendition }">` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		capture.file( join( 'resources', 'media', 'plant-300.webp' ), 'plant' );
		capture.file( join( 'resources', 'media', 'plant-600.webp' ), 'plant' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  [ firstRendition ]: {  path: 'resources/media/plant-300.webp',  contentType: 'image/webp',  },  [ secondRendition ]: {  path: 'resources/media/plant-600.webp',  contentType: 'image/webp',  },  },  failures: [],  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'img' ).eq( 0 ).attr( 'src' ) ).toBe( '/media/plant-300.webp' );
		expect( $( 'img' ).eq( 1 ).attr( 'src' ) ).toBe( '/media/plant-300.webp' );
		expect( readFileSync( join( outputDir, 'website', 'media', 'plant-300.webp' ), 'utf8' ) ).toBe( 'plant' );
	} );

	it( 'writes one successful asset outcome with every captured route reference', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const imageUrl = 'https://cdn.example/shared.png';
		capture.file( join( 'html', 'homepage.html' ), `<img src="${ imageUrl }"><img src="${ imageUrl }">` );
		capture.file( join( 'html', 'about.html' ), `<img src="${ imageUrl }">` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( imageUrl, 'media/shared.png', 'shared' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],  } );
		const evidence = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) );
		expect( evidence ).toMatchObject( { schema: ASSET_EVIDENCE_SCHEMA } );
		expect( evidence ).toMatchObject( {
			assetCount: 1,
			assetsTruncated: false,
			referenceLimit: 100,
		} );
		expect( evidence.assets ).toEqual( [ {
			id: imageUrl,
			sourceUrl: imageUrl,
			outcome: 'successful',
			retrieval: 'retrieved',
			portable: 'included',
			path: 'website/media/shared.png',
			portableAssetId: 'website/media/shared.png',
			referenceCount: 2,
			referencesTruncated: false,
			references: [
				{ route: 'https://example.com/', path: 'website/index.html', document: 'desktop', reference: imageUrl },
				{ route: 'https://example.com/about', path: 'website/about/index.html', document: 'desktop', reference: imageUrl },
			],
		} ] );
	} );

	it( 'writes failed asset outcomes with every captured route reference', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const imageUrl = 'https://cdn.example/missing.png';
		capture.file( join( 'html', 'homepage.html' ), `<img src="${ imageUrl }">` );
		capture.file( join( 'html', 'about.html' ), `<img src="${ imageUrl }">` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		MediaStubStore.load( outputDir ).markFailure( imageUrl, 'HTTP 404' );
		exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],  } );
		const evidence = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) );
		expect( evidence.assets ).toEqual( [ {
			id: imageUrl,
			sourceUrl: imageUrl,
			outcome: 'failed',
			retrieval: 'failed',
			portable: 'not-included',
			error: 'HTTP 404',
			referenceCount: 2,
			referencesTruncated: false,
			references: [
				{ route: 'https://example.com/', path: 'website/index.html', document: 'desktop', reference: imageUrl },
				{ route: 'https://example.com/about', path: 'website/about/index.html', document: 'desktop', reference: imageUrl },
			],
		} ] );
	} );

	it( 'traces retained mobile documents and reachable CSS dependencies back to each route', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'resources/css', 'resources/media', 'screenshots' ] } );
		const outputDir = capture.build();
		const cssUrl = 'https://example.com/css/site.css';
		const imageUrl = 'https://example.com/media/background.png';
		const mobileUrl = 'https://cdn.example/mobile-only.png';
		const missingFont = 'https://example.com/fonts/missing.woff2';
		capture.file( join( 'html', 'homepage.html' ), `<html><body><link rel="stylesheet" href="${ cssUrl }"><p>Home</p></body></html>` );
		capture.file( join( 'html', 'about.html' ), `<html><body><link rel="stylesheet" href="${ cssUrl }"><p>About</p></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><body><aside id="mobile-menu">Menu</aside><img src="${ mobileUrl }"></body></html>` );
		capture.file( 'resources/css/site.css', `body{background:url("${ imageUrl }")}@font-face{src:url("${ missingFont }")}` );
		capture.file( 'resources/media/background.png', 'image' );
		capture.manifest( { version: 1, entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  } } );
		capture.json( 'resources/manifest.json', { version: 1, resources: {  [ cssUrl ]: { path: 'resources/css/site.css', contentType: 'text/css' },  [ imageUrl ]: { path: 'resources/media/background.png', contentType: 'image/png' },  }, failures: [ { url: missingFont, error: 'HTTP 404' } ] } );
		const media = MediaStubStore.load( outputDir );
		capture.media( mobileUrl, 'mobile.png', 'mobile' , media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const evidence = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) );
		expect( evidence.coverage ).toMatchObject( { documentCount: 3, cssTraversal: 'reachable captured CSS resources only' } );
		expect( evidence.assets.find( ( asset: { sourceUrl: string } ) => asset.sourceUrl === mobileUrl ) ).toMatchObject( {
			outcome: 'successful', references: [ expect.objectContaining( { document: 'mobile' } ) ],
		} );
		for ( const sourceUrl of [ imageUrl, missingFont ] ) {
			const asset = evidence.assets.find( ( candidate: { sourceUrl: string } ) => candidate.sourceUrl === sourceUrl );
			expect( asset.references ).toHaveLength( 2 );
			expect( asset.references.every( ( reference: { document: string } ) => reference.document === 'css' ) ).toBe( true );
		}
		expect( evidence.assets.find( ( asset: { sourceUrl: string } ) => asset.sourceUrl === missingFont ) ).toMatchObject( {
			outcome: 'failed', retrieval: 'failed', portable: 'not-included',
		} );
	} );

	it( 'groups two deduplicated source URLs by one portable asset ID', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const first = 'https://cdn.example/one.png';
		const second = 'https://cdn.example/two.png';
		capture.file( 'html/homepage.html', `<img src="${ first }"><img src="${ second }">` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		const media = MediaStubStore.load( outputDir );
		capture.media( first, 'media/one.png', 'same bytes' , media );
		capture.media( second, 'media/two.png', 'same bytes' , media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const assets = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) ).assets;
		const firstAsset = assets.find( ( asset: { sourceUrl: string } ) => asset.sourceUrl === first );
		const secondAsset = assets.find( ( asset: { sourceUrl: string } ) => asset.sourceUrl === second );
		expect( firstAsset.portableAssetId ).toBe( secondAsset.portableAssetId );
		expect( assets.filter( ( asset: { portableAssetId?: string } ) => asset.portableAssetId === firstAsset.portableAssetId )
			.map( ( asset: { sourceUrl: string } ) => asset.sourceUrl ) ).toEqual( [ first, second ] );
	} );

	it( 'serializes many deduplicated source URLs without repeated alias arrays', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const sourceUrls = Array.from( { length: 200 }, ( _, index ) => `https://cdn.example/shared/${ index }.png` );
		capture.file( 'html/homepage.html', sourceUrls.map( ( url ) => `<img src="${ url }">` ).join( '' ) );
		capture.manifest( { version: 1, entries: {  'https://example.com/': { html: 'html/homepage.html' },  } } );
		const media = MediaStubStore.load( outputDir );
		for ( const [ index, sourceUrl ] of sourceUrls.entries() ) {
			const path = join( outputDir, 'media', `${ index }.png` );
			writeFileSync( path, 'same bytes' );
			media.markSuccess( sourceUrl, path );
		}
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const serialized = readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' );
		const evidence = JSON.parse( serialized );
		expect( evidence.assets ).toHaveLength( sourceUrls.length );
		expect( new Set( evidence.assets.map( ( asset: { portableAssetId: string } ) => asset.portableAssetId ) ) ).toHaveLength( 1 );
		expect( serialized ).not.toContain( 'portableAliases' );
		expect( serialized.length ).toBeLessThan( 150_000 );
	} );

	it( 'does not call a stale successful cache entry a successful portable transfer', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const imageUrl = 'https://cdn.example/missing-local.png';
		capture.file( 'html/homepage.html', `<img src="${ imageUrl }">` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		const media = MediaStubStore.load( outputDir );
		media.markSuccess( imageUrl, join( outputDir, 'gone.png' ) );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const asset = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) ).assets[ 0 ];
		expect( asset ).toMatchObject( { outcome: 'failed', retrieval: 'unknown', portable: 'not-included' } );
	} );

	it( 'counts every retained reference while bounding emitted reference locations', () => {
		const capture = exportFixture( { directories: [ 'html', 'media', 'screenshots' ] } );
		const outputDir = capture.build();
		const imageUrl = 'https://cdn.example/shared.png';
		const entries: Record< string, { html: string } > = {};
		for ( let index = 0; index < 101; index++ ) {
			const name = `${ index }.html`;
			capture.file( join( 'html', name ), `<img src="${ imageUrl }">` );
			entries[ `https://example.com/${ index }` ] = { html: `html/${ name}` };
		}
		capture.manifest( { version: 1, entries } );
		const media = MediaStubStore.load( outputDir );
		capture.media( imageUrl, 'media/shared.png', 'shared' , media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/0', platform: 'generic', summary: {}, failures: [] } );
		const evidence = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) );
		expect( evidence ).toMatchObject( { assetCount: 1, totalReferenceCount: 101, referenceLimit: 100 } );
		expect( evidence.assets[ 0 ] ).toMatchObject( { referenceCount: 101, referencesTruncated: true } );
		expect( evidence.assets[ 0 ].references ).toHaveLength( 100 );
	} );

	it( 'bounds retained asset evidence while reporting a non-exact asset lower bound', () => {
		// The cap and traversal-order invariant belongs to the pure collector, not a full export pipeline.
		const imageUrls = Array.from(
			{ length: 10_001 },
			( _, index ) => `https://cdn.example/${ String( index ).padStart( 5, '0' ) }.png`
		);
		const evidence = collectAssetEvidenceReferences( [ {
			url: 'https://example.com/',
			evidenceDocuments: [ { state: 'desktop', html: imageUrls.map( ( url ) => `<img src="${ url }">` ).join( '' ) } ],
		} ], () => 'index.html', { version: 1, resources: {}, failures: [] }, process.cwd() );
		expect( evidence.assetCount ).toBe( 10_001 );
		expect( evidence.assetCountExact ).toBe( false );
		expect( evidence.totalReferenceCount ).toBe( 10_001 );
		expect( evidence.locations.size ).toBe( 10_000 );
		expect( [ ...evidence.locations.keys() ] ).toEqual( imageUrls.slice( 0, 10_000 ) );
	} );

	it( 'exports captured routes and localized media as a website directory', async () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<!doctype html><html><head><style>.desktop{color:blue}</style></head><body><button id="contact" aria-haspopup="dialog">Contact</button><a href="https://example.com/shop/about?from=home#team">About</a><a href="https://example.com/shop/missing">Missing</a><a href="https://external.example/about">External</a><img src="https://cdn.example/logo.png"><img src="https://cdn.example/logo-copy.png"><img src="https://cdn.example/avatar.png&amp;quot;"><img src="/hero.png?w=128" srcset="/hero.png?w=128 128w, /hero.png?w=4096 4096w"><picture><source media="(min-width: 751px)" srcset="https://cdn.example/responsive.png?w=1200"><img src="https://cdn.example/responsive.png?w=320"></picture><img src="https://static.wixstatic.com/media/hash~mv2.jpg/v1/fill/w_1034,h_1349,al_b,q_90/hash~mv2.jpg" srcset="https://static.wixstatic.com/media/hash~mv2.jpg/v1/fill/w_567,h_740,al_b,q_90,enc_avif,quality_auto/hash~mv2.jpg 1x, https://static.wixstatic.com/media/hash~mv2.jpg/v1/fill/w_1034,h_1349,al_b,q_90,enc_avif,quality_auto/hash~mv2.jpg 2x"><h1>Home</h1><p>$100.00</p><noscript><main>This site requires JavaScript</main></noscript></body></html>' );
		capture.file( join( 'html', 'about.html' ), '<h1>About</h1>' );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<!doctype html><html><head><style>.mobile{color:red}body:not(.device-mobile-optimized) .desktop-only{display:flex}</style></head><body class="device-mobile-optimized"><main class="mobile"><h1>Mobile Home</h1><p>Mobile only</p><p>$100.00</p></main></body></html>' );
		capture.file( join( 'media', 'hero-3.png' ), Buffer.alloc( 6 * 1024 * 1024 ) );
		capture.file( join( 'media', 'responsive.png' ), Buffer.alloc( 6 * 1024 * 1024 ) );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/shop/': {  html: 'html/homepage.html',  interactions: {  schema: 'blocks-engine-capture/interaction-states/v2',  sourceUrl: 'https://example.com/shop/',  viewport: { width: 1440, height: 900 },  capturedAt: '2026-08-22T00:00:00.000Z',  states: [  {  status: 'captured',  trigger: {  selector: '#contact',  tag: 'button',  id: 'contact',  ariaHaspopup: 'dialog',  dataBindings: { 'data-modalid': 'contact' },  },  dialog: {  selector: '#contact-dialog',  tag: 'div',  id: 'contact-dialog',  role: 'dialog',  ariaModal: true,  html: '<div id="contact-dialog" role="dialog"><nav><a href="https://example.com/shop/about?from=menu#team">About</a><a href="https://external.example/contact">External</a></nav><form><input name="email"></form></div>',  htmlBytes: 193,  htmlTruncated: false,  },  },  ],  initialDialogs: [  {  status: 'captured',  initiallyVisible: true,  dialog: {  selector: '#automatic-dialog',  tag: 'div',  id: 'automatic-dialog',  role: 'dialog',  ariaModal: true,  ariaLabel: 'Automatic popup',  html: '<div id="automatic-dialog" role="dialog"><p>Automatic popup</p><button id="automatic-close" aria-label="Close automatic popup">Close</button></div>',  htmlBytes: 150,  htmlTruncated: false,  },  dismissal: {  control: { selector: '#automatic-close', tag: 'button', label: 'Close automatic popup' },  verified: true,  },  },  ],  },  },  'https://example.com/shop/about': { html: 'html/about.html' },  'https://example.com/': { html: 'html/corporate.html' },  },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://cdn.example/logo.png', 'media/logo.png', 'png' , media );
		media.markSuccess( 'https://cdn.example/logo-copy.png', join( outputDir, 'media', 'logo.png' ) );
		capture.media( 'https://cdn.example/avatar.png&quot;', 'media/avatar.pngquot', 'avatar' , media );
		capture.media( 'https://example.com/hero.png', 'media/hero.png', 'base' , media );
		capture.media( 'https://example.com/hero.png?w=128', 'media/hero-2.png', '128' , media );
		media.markSuccess( 'https://example.com/hero.png?w=4096', join( outputDir, 'media', 'hero-3.png' ) );
		const context = await browserContext();
		const page = await context.newPage();
		const encoded = await page.evaluate( () => {
			const canvas = document.createElement( 'canvas' );
			canvas.width = 2560;
			canvas.height = 1280;
			const ctx = canvas.getContext( '2d' )!;
			ctx.fillStyle = 'red';
			ctx.fillRect( 0, 0, canvas.width, canvas.height );
			return canvas.toDataURL( 'image/png' ).split( ',' )[ 1 ];
		} );
		// Trailing padding keeps a decodable picture over the byte cap without
		// committing a multi-megabyte fixture or generating random pixels.
		const huge = Buffer.concat( [ Buffer.from( encoded, 'base64' ), Buffer.alloc( MAX_PORTABLE_MEDIA_BYTES ) ] );
		capture.file( 'media/only-huge.png', huge );
		media.markSuccess( 'https://example.com/only-huge.png', join( outputDir, 'media', 'only-huge.png' ) );
		media.markSuccess( 'https://cdn.example/responsive.png?w=1200', join( outputDir, 'media', 'responsive.png' ) );
		capture.media( 'https://cdn.example/responsive.png?w=320', 'media/responsive-mobile.png', 'responsive-mobile' , media );
		capture.media( 'https://static.wixstatic.com/media/hash~mv2.jpg', 'media/wix.jpg', 'wix' , media );
		capture.media( 'https://cdn.example/images/asset.jpg/v1/fit/w_3939,h_3939/source.jpg/v1/fit/w_704,h_853/rendered.jpg', 'media/localized.jpg', 'localized' , media );
		media.markFailure( 'https://example.com/missing.png?w=1280', 'HTTP 404' );
		media.markFailure(
			'https://cdn.example/images/asset.jpg/v1/fit/w_3939,h_3939/source.jpg/v1/fit/w_554,h_597/rendered.jpg',
			'HTTP 404'
		);
		media.flush();
		capture.file( join( 'html', 'homepage.html' ), `${ readFileSync(
				join( outputDir, 'html', 'homepage.html' ),
				'utf8'
			) }<img src="/only-huge.png"><img src="https://cdn.example/images/asset.jpg/v1/fit/w_3939,h_3939/source.jpg/v1/fit/w_554,h_597/rendered.jpg"><script src="/uncaptured.js"></script   ><img src="images/blank.png"><div style="background-image:url(images/blank.png)"></div><div style="background-image:image-set(url('/missing.png?w=1280') 1x)"></div>` );
		await captureAssets( outputDir, [ { url: 'https://example.com/shop/', html: '<img src="/only-huge.png">' } ], Date.now() - 1 );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/shop/',  platform: 'fake',  title: 'Example',  summary: { pagesExtracted: 2 },  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect(
			JSON.parse( readFileSync( join( outputDir, 'layout-geometry-report.json' ), 'utf8' ) )
		).toMatchObject( {
			schema: 'blocks-engine/layout-geometry-proof/v1',
			capture_omissions: { capture_missing: 4 },
		} );
		expect( receipt ).toMatchObject( {
			schema: CAPTURE_RECEIPT_SCHEMA,
			websiteRoot: 'website',
			entrypoint: 'website/index.html',
			title: 'Example',
			routes: [
				{ url: 'https://example.com/shop/', path: 'website/index.html' },
				{ url: 'https://example.com/shop/about', path: 'website/about/index.html' },
			],
			assets: [
				{ sourceUrl: 'https://cdn.example/logo.png', path: 'website/media/logo.png' },
				{
					sourceUrl: 'https://cdn.example/avatar.png&quot;',
					path: 'website/media/avatar.png',
				},
				{ sourceUrl: 'https://example.com/hero.png?w=128', path: 'website/media/hero-2.png' },
				{ sourceUrl: 'https://example.com/only-huge.png', path: 'website/media/only-huge-portable.jpg' },
				{
					sourceUrl: 'https://cdn.example/responsive.png?w=1200',
					path: 'website/media/responsive.png',
				},
				{
					sourceUrl: 'https://cdn.example/responsive.png?w=320',
					path: 'website/media/responsive-mobile.png',
				},
				{
					sourceUrl: 'https://static.wixstatic.com/media/hash~mv2.jpg',
					path: 'website/media/wix.jpg',
				},
				{
					sourceUrl:
						'https://cdn.example/images/asset.jpg/v1/fit/w_3939,h_3939/source.jpg/v1/fit/w_704,h_853/rendered.jpg',
					path: 'website/media/localized.jpg',
				},
			],
			excludedRoutes: [],
		} );
		expect( receipt.interactions ).toEqual( {
			component_count: 2,
			component_captured_count: 2,
			component_unsupported_count: 0,
			component_partial_count: 0,
			ancestor_state_unverified_count: 0,
			candidate_count: 1,
			captured_count: 1,
			no_dialog_count: 0,
			click_failed_count: 0,
			truncated_count: 0,
			initial_dialog_count: 1,
			initial_captured_count: 1,
			initial_dismissal_verified_count: 1,
		} );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'/media/logo.png'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'/media/hero-2.png'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'srcset="/media/responsive.png"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'src="/media/responsive-mobile.png"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).not.toContain(
			'/media/hero.png?w=128'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'srcset="/media/wix.jpg?srcset=1x 1x, /media/wix.jpg?srcset=2x 2x"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'style="object-position:center bottom"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'/media/localized.jpg'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).not.toContain(
			'This site requires JavaScript'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).not.toContain(
			'uncaptured.js'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).not.toContain(
			'images/blank.png'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'class="data-blocks-engine-capture-desktop-document"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'class="data-blocks-engine-capture-mobile-document device-mobile-optimized"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'Mobile Home'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'@media(max-width:767px)'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			':where(.data-blocks-engine-capture-mobile-document) .mobile{color:red}'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			':where(.data-blocks-engine-capture-mobile-document):is(.data-blocks-engine-capture-desktop-document,.data-blocks-engine-capture-mobile-document):not(.device-mobile-optimized) .desktop-only{display:flex}'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'<style media="(min-width:768px)">.desktop{color:blue}</style>'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'<p>$100.00</p>'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'<details class="data-blocks-engine-capture-disclosure data-blocks-engine-capture-initial-dialog" open="">'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="https://example.com/shop/about?from=home#team"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="https://example.com/shop/missing"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="https://external.example/about"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="https://example.com/shop/about?from=menu#team"'
		);
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="https://external.example/contact"'
		);
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			await page.setContent( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
			const menu = page.locator( '[data-blocks-engine-capture-dialog-panel]' ).first();
			await page.locator( '#contact' ).evaluate( ( trigger ) => ( trigger as HTMLElement ).click() );
			expect( await menu.evaluate( ( panel ) => ( panel as HTMLElement ).hidden ) ).toBe( false );
			const menuLinks = menu.locator( 'a' );
			expect( await menuLinks.first().getAttribute( 'href' ) ).toBe(
				'https://example.com/shop/about?from=menu#team'
			);
			expect( await menuLinks.nth( 1 ).getAttribute( 'href' ) ).toBe(
				'https://external.example/contact'
			);
		} finally {
			await browser.close();
		}
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'data:image/gif;base64,'
		);
		expect( readFileSync( join( outputDir, 'website', 'about', 'index.html' ), 'utf8' ) ).toContain(
			'About'
		);
		expect( readFileSync( join( outputDir, 'website', 'media', 'logo.png' ), 'utf8' ) ).toBe(
			'png'
		);
		const interactionReport = JSON.parse(
			readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' )
		);
		expect( interactionReport ).toMatchObject( {
			schema: CAPTURED_INTERACTIONS_SCHEMA,
			totals: {
				candidate_count: 1,
				captured_count: 1,
				initial_dialog_count: 1,
				initial_dismissal_verified_count: 1,
			},
		} );
		expect( existsSync( join( outputDir, 'artifact.json' ) ) ).toBe( false );
		expect( existsSync( join( outputDir, 'diagnostics.json' ) ) ).toBe( true );
		expect(
			JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedMedia
		).toContainEqual( {
			url: 'https://example.com/missing.png?w=1280',
			error: 'HTTP 404',
		} );
		expect(
			JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedMedia
		).not.toContainEqual( expect.objectContaining( { url: 'https://example.com/only-huge.png' } ) );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
		const reference = $( 'img' ).filter( ( _i, node ) => ( $( node ).attr( 'src' ) ?? '' ).includes( 'only-huge' ) ).attr( 'src' )!;
		expect( reference ).toMatch( /^\/media\/only-huge-portable\.jpg$/ );
		const portable = readFileSync( join( outputDir, 'website', reference ) );
		expect( portable.length ).toBeLessThanOrEqual( MAX_PORTABLE_MEDIA_BYTES );
		const size = imageSize( portable );
		expect( Math.max( size.width, size.height ) ).toBe( MAX_PORTABLE_MEDIA_DIMENSION );
		await page.setContent( `<img src="data:image/jpeg;base64,${ portable.toString( 'base64' ) }">` );
		expect( await page.evaluate( async () => {
			const img = document.querySelector( 'img' )!;
			await img.decode();
			const canvas = document.createElement( 'canvas' );
			const ctx = canvas.getContext( '2d' )!;
			ctx.drawImage( img, 0, 0 );
			return [ ...ctx.getImageData( 0, 0, 1, 1 ).data ];
		} ) ).toEqual( [ 254, 0, 0, 255 ] );
		const inventory = JSON.parse( readFileSync( join( outputDir, 'image-assets.json' ), 'utf8' ) ).images[ 0 ];
		expect( inventory.original ).toMatchObject( { width: 2560, height: 1280, source_url: 'https://example.com/only-huge.png' } );
		expect( inventory.renditions[ 0 ].original ).toMatchObject( { width: 2048, height: 1024, source_url: 'https://example.com/only-huge.png' } );
	} );

	it( 'exports many large responsive routes within a constrained heap', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		// Every route also carries section evidence and an asset reference.
		// Export must release each route's documents and evidence once written:
		// held together, these routes exceed the heap below (#2040).
		const routeCount = 32;
		const content = 'x'.repeat( 256 * 1024 );
		const sections = SectionSpecsStore.load( outputDir );
		const entries: Record< string, { html: string } > = {};
		for ( let index = 0; index < routeCount; index++ ) {
			const name = index === 0 ? 'homepage' : `page-${ index }`;
			const route = index === 0 ? 'https://example.com/' : `https://example.com/page-${ index }`;
			const next = index + 1 < routeCount ? `<a href="/page-${ index + 1 }">Next</a>` : '';
			capture.file( join( 'html', `${ name }.html` ), `<main><h1>Desktop ${ index }</h1>${ next }<img src="/shared.png"><p>${ content }</p></main>` );
			capture.file( join( 'html-mobile', `${ name }.html` ), `<main><h1>Mobile ${ index }</h1>${ next }<img src="/shared.png"><p>${ content }</p></main>` );
			entries[ route ] = { html: `html/${ name }.html` };
			sections.set( route, [ { selector: 'main', text: `Section ${ index } `.repeat( 160 * 1024 ) } as never ] );
		}
		capture.manifest( { version: 1, entries } );
		const runnerPath = join( outputDir, 'export-under-limit.ts' );
		writeFileSync(
			runnerPath,
			`import { existsSync, readFileSync } from 'node:fs';
import { exportWebsiteCapture } from ${ JSON.stringify(
				new URL( './capture-export.ts', import.meta.url ).href
			) };
const outputDir = ${ JSON.stringify( outputDir ) };
const receiptPath = exportWebsiteCapture( {
	outputDir,
	sourceUrl: 'https://example.com/',
	platform: 'fake',
	summary: {},
	failures: [],
} );
const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
if ( receipt.routes.length !== ${ routeCount } ) throw new Error( 'route count mismatch' );
const semantic = JSON.parse( readFileSync( ${ JSON.stringify( join( outputDir, 'semantic-evidence.index.json' ) ) }, 'utf8' ) );
if ( semantic.page_count !== ${ routeCount } ) throw new Error( 'semantic evidence page count mismatch' );
if ( !existsSync( ${ JSON.stringify( join( outputDir, 'website', 'index.html' ) ) } ) )
	throw new Error( 'website was not completed' );
if ( existsSync( ${ JSON.stringify( join( outputDir, '.capture-export-html' ) ) } ) )
	throw new Error( 'staging was not removed' );
`
		);
		// This guards heap use, not throughput. Allow for CPU contention when
		// the full capture suite runs browser workers alongside this process.
		const result = spawnSync(
			process.execPath,
			[ '--max-old-space-size=144', '--max-semi-space-size=1', '--import', 'tsx', runnerPath ],
			{ cwd: process.cwd(), encoding: 'utf8', timeout: 180_000 }
		);
		expect( result.error ).toBeUndefined();
		expect( result.status, result.stderr ).toBe( 0 );
	}, 190_000 );

	it( 'indexes structured semantic evidence into two bounded shards', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<main><h1>Home</h1></main>', { entry: { html: 'html/homepage.html',  slug: 'homepage' } } );
		capture.page( "https://example.com/about", '<main><h1>About</h1></main>', { entry: { html: 'html/about.html',  slug: 'about' } } );
		const spec = {
			selector: 'main > section',
			headings: [ 'Caminos y sabores 🍜' ],
			layout: { samples: Array.from( { length: 600_000 }, () => 'evidence' ) },
		} as never;
		SectionSpecsStore.load( outputDir ).set( 'https://example.com/', [ spec ] );
		SectionSpecsStore.load( outputDir ).set( 'https://example.com/about', [ spec ] );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const index = JSON.parse( readFileSync( join( outputDir, 'semantic-evidence.index.json' ), 'utf8' ) );
		const shards = index.shards.map( ( shard: { path: string } ) =>
			JSON.parse( readFileSync( join( outputDir, shard.path ), 'utf8' ) )
		);
		expect( index.schema ).toBe( INDEXED_SEMANTIC_EVIDENCE_SCHEMA );
		expect( shards ).toHaveLength( 2 );
		const pages = shards.flatMap( ( shard: { pages: unknown[] } ) => shard.pages ) as Array< {
			path: string;
			viewports: { desktop: Array< { headings: string[] } > };
		}>;
		expect( pages.map( ( page ) => page.path ) ).toEqual( [
			'website/index.html',
			'website/about/index.html',
		] );
		expect( pages.map( ( page ) => page.viewports.desktop[ 0 ].headings ) ).toEqual( [
			[ 'Caminos y sabores 🍜' ],
			[ 'Caminos y sabores 🍜' ],
		] );
		expect( Buffer.byteLength( JSON.stringify( pages ) ) ).toBeGreaterThan( 10 * 1024 * 1024 );
		for ( const shard of shards )
			expect( Buffer.byteLength( JSON.stringify( shard ) ) ).toBeLessThanOrEqual( 10 * 1024 * 1024 );
		const first = [ index, ...shards ].map( ( value ) => JSON.stringify( value ) );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		const repeatedIndex = JSON.parse( readFileSync( join( outputDir, 'semantic-evidence.index.json' ), 'utf8' ) );
		const repeated = [
			repeatedIndex,
			...repeatedIndex.shards.map( ( shard: { path: string } ) =>
				JSON.parse( readFileSync( join( outputDir, shard.path ), 'utf8' ) )
			),
		].map( ( value ) => JSON.stringify( value ) );
		expect( repeated ).toEqual( first );
	} );

	it( 'preserves the rendered authoring tree when section reconstruction lacks visual proof', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'media', 'screenshots', 'sections' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<!doctype html><html><body><header><a href="/">Example Studio</a><button aria-haspopup="dialog" data-modalid="contact">Contact</button><button aria-label="Menu"></button></header><main><h1>Mobile duplicate</h1></main><footer><a href="/privacy">Privacy</a></footer></body></html>' );
		capture.json( join( 'sections', 'homepage.json' ), {  sourceUrl: 'https://example.com/',  sections: [  {  sectionIndex: 0,  interactionModel: 'columns',  top: 0,  height: 600,  headings: [ 'Built from evidence' ],  bodyText: [ 'One editable page tree.' ],  buttonLabels: [],  images: [  {  url: 'https://cdn.example/hero.jpg',  sourceUrl: 'https://cdn.example/hero.jpg',  alt: 'Project hero',  kind: 'img',  width: 1200,  height: 800,  },  ],  icons: [],  backgroundBrightness: 255,  backgroundColor: 'rgb(255, 255, 255)',  gradient: null,  gradientSource: null,  motionProfile: { motionClass: 'none', signals: [], animatedElements: 0 },  dividerAbove: null,  dividerBelow: null,  layout: {  containerWidth: 1200,  padding: '0',  childLayout: 'flex-row',  columnCount: 2,  gap: '24px',  },  cells: [  {  heading: 'Modeling',  body: [ 'Precisely reconstructed.' ],  image: null,  icon: {  kind: 'svg',  markup: '<svg viewBox="0 0 24 24"><path d="M3 3h18v18H3z"/></svg>',  width: 48,  height: 48,  },  button: null,  },  {  heading: 'Rendering',  body: [ 'Ready for WordPress.' ],  image: null,  icon: null,  button: null,  },  ],  },  ],  } );
		capture.page( "https://example.com/", '<!doctype html><html><head><title>Example Studio</title></head><body><header><a href="/">Desktop logo</a><a href="/work">Work</a></header><main><h1>Desktop duplicate</h1><img src="https://cdn.example/hero.jpg"></main><footer><a href="/privacy">Privacy</a></footer></body></html>', { entry: { html: 'html/homepage.html',  sections: 'sections/homepage.json' } } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://cdn.example/hero.jpg', 'media/hero.jpg', 'hero' , media );
		media.flush();
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		const $ = cheerio.load( html );
		expect( html ).toContain( '<title>Example Studio</title>' );
		// The captures' content survives on one reconciled tree; section
		// reconstruction without visual proof changes nothing about it.
		expect( html ).toContain( 'Desktop duplicate' );
		expect( html ).toContain( 'Mobile duplicate' );
		expect( html ).toContain( 'src="/media/hero.jpg"' );
		expect( html ).not.toContain( '<!-- wp:' );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'main h1.data-blocks-engine-capture-desktop-only' ) ).toHaveLength( 1 );
		expect( $( 'main h1.data-blocks-engine-capture-mobile-only' ) ).toHaveLength( 1 );
		expect( $( 'main img.data-blocks-engine-capture-desktop-only' ) ).toHaveLength( 1 );
		expect( receipt.assets ).not.toContainEqual(
			expect.objectContaining( { sourceUrl: expect.stringContaining( '#generated-icon-' ) } )
		);
	} );

	it( 'keeps captured responsive HTML when section evidence is invalid', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots', 'sections' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><main><h1>Mobile capture</h1></main><nav>Menu</nav></body></html>' );
		capture.file( join( 'sections', 'homepage.json' ), '{invalid' );
		capture.page( "https://example.com/", '<html><body><main><h1>Desktop capture</h1></main></body></html>', { entry: { html: 'html/homepage.html',  sections: 'sections/homepage.json' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( 'Desktop capture' );
		expect( html ).toContain( 'Mobile capture' );
		expect( html ).toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html ).toContain( 'data-blocks-engine-capture-mobile-document' );
	} );

	it( 'keeps one authoring body when responsive captures differ only in presentation', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<!doctype html><html><head></head><body><canvas id="canvas" width="390" height="844"></canvas><main class="mobile" style="width:390px"><img src="/hero-small.jpg"><h1>Home</h1><p id="runtime-status">Synchronizing...</p><div class="runtime-mount"></div></main></body></html>' );
		capture.page( "https://example.com/", '<!doctype html><html><head></head><body><!-- desktop note --><canvas id="canvas" width="1440" height="900"></canvas><main class="desktop" style="width:900px"><img src="/hero-large.jpg"><h1>Home</h1><p id="runtime-status">Ready</p></main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-mobile-document' );
		// One authoring body: the desktop class stays, the mobile one never
		// joins it, and the per-viewport width difference is projected into a
		// width-scoped rule under a private hook class.
		const mainClass = ( cheerio.load( html )( 'main' ).attr( 'class' ) ?? '' ).split( /\s+/ );
		expect( mainClass ).toContain( 'desktop' );
		expect( mainClass ).not.toContain( 'mobile' );
		const hook = mainClass.find( ( token ) => token.startsWith( 'data-blocks-engine-capture-responsive-' ) );
		expect( hook ).toBeDefined();
		expect( html ).toContain( `@media(max-width:767px){.${ hook }{width:390px!important}}` );
		expect( html ).toContain( '<canvas id="canvas" width="1440" height="900"></canvas>' );
	} );

	it( 'preserves mobile styles when matching responsive bodies style themselves differently', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>main{color:red}</style></head><body><main><h1>Home</h1></main></body></html>' );
		capture.page( "https://example.com/", '<!doctype html><html><head><style>main{color:blue}</style><style media="print">main{margin:0}</style></head><body><main><h1>Home</h1></main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-mobile-document' );
		expect( html ).toContain( '<style media="(min-width:768px)">main{color:blue}</style>' );
		expect( html ).toContain(
			'<style media="print and (min-width:768px)">main{margin:0}</style>'
		);
		expect( html ).toContain( '<style media="(max-width:767px)">main{color:red}</style>' );
		expect( html ).toContain( 'name="viewport"' );
	} );

	it( 'keeps shared styles unwrapped when matching responsive bodies style themselves identically', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const document =
			'<!doctype html><html><head><style>main{color:blue}</style></head><body><main><h1>Home</h1></main></body></html>';
		capture.file( join( 'html', 'homepage.html' ), document );
		capture.file( join( 'html-mobile', 'homepage.html' ), document );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-mobile-document' );
		expect( html ).toContain( '<style>main{color:blue}</style>' );
		expect( html ).not.toContain( '(min-width:768px)' );
		expect( html ).not.toContain( '(max-width:767px)' );
	} );

	it( 'keeps instance markup and linked capture selectors consistent across route-local canonicalization', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const first = 'comp-aaaa1111';
		const second = 'comp-bbbb2222';
		const document = ( raw: string, title: string, extra = '', deadRule = false ) =>
			`<!doctype html><html><head><style>#${ raw }_r_comp-header{height:102px}` +
			`.${ raw }_r_comp-nav{display:flex}#bgMedia_${ raw }_r_comp-header{background:red}</style>` +
			`${ deadRule ? `<style>.${ raw }_r_comp-dead{display:none}</style>` : '' }</head><body>` +
			`<header><section id="${ raw }_r_comp-header"><div id="bgMedia_${ raw }_r_comp-header"></div>` +
			`<nav class="${ raw }_r_comp-nav">Home</nav></section></header>` +
			`<main><h1>${ title }</h1>${ extra }</main></body></html>`;
		const collision = '<aside class="comp-cccc3333_r_comp-header comp-cccc3333_r_comp-nav">Other instance</aside>';
		const pages = [
			[ '', first, '', true ],
			[ 'post', second, '', false ],
			[ 'home-twin', first, '', false ],
			[ 'collision', second, collision, false ],
			[ 'collision-two', second, collision, false ],
		] as const;
		for ( const [ slug, raw, extra, dead ] of pages ) {
			capture.page( `https://example.com/${ slug }`, document( raw, slug || 'Home', extra, dead ), {
				entry: { html: `html/${ slug || 'home' }.html` },
			} );
		}
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [], canonicalizeHtml: canonicalizeWixCapturedHtml } );
		const tokens: string[] = [];
		for ( const [ slug, raw ] of pages ) {
			const html = readResolvedPage( join( outputDir, 'website' ), join( outputDir, 'website', slug ? `${ slug }/index.html` : 'index.html' ) );
			const $ = cheerio.load( html );
			const id = $( 'section' ).attr( 'id' )!;
			const token = id.split( '_r_' )[ 0 ]!;
			tokens.push( token );
			const linkedCss = $( 'link[rel="stylesheet"]' ).toArray().map( element =>
				readFileSync( join( outputDir, 'website', $( element ).attr( 'href' )!.replace( /^\//, '' ) ), 'utf8' )
			);
			expect( linkedCss.length ).toBeGreaterThan( 0 );
			expect( linkedCss.join( '\n' ) ).toContain( `#${ id }{height:102px}` );
			expect( linkedCss.join( '\n' ) ).toContain( `#bgMedia_${ id }{background:red}` );
			expect( $( '[id^="bgMedia_"]' ).attr( 'id' ) ).toBe( `bgMedia_${ id }` );
			if ( token !== raw ) {
				for ( const css of linkedCss ) expect( css ).not.toContain( raw );
			} else {
				expect( slug ).toMatch( /^collision/ );
			}
		}
		expect( tokens[ 0 ] ).toMatch( /^comp-dla/ );
		expect( tokens[ 1 ] ).toBe( tokens[ 0 ] );
		expect( tokens[ 2 ] ).toBe( tokens[ 0 ] );
		expect( tokens.slice( 3 ) ).toEqual( [ second, second ] );
	} );

	it( 'shares identical responsive styles when both authoring bodies are required', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const sharedStyle =
			'<style media="screen and (min-width: 1px)">.layout{display:grid}@media(max-width:600px){.layout{display:block}}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<!doctype html><html><head>${ sharedStyle }</head><body><main class="layout"><h1>Home</h1><a href="/about">About</a><aside>Desktop navigation</aside></main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<!doctype html><html><head>${ sharedStyle }</head><body><main class="layout"><button>Menu</button><h1>Home</h1><a href="/about">About</a></main></body></html>` );
		capture.file( join( 'html', 'about.html' ), `<!doctype html><html><head>${ sharedStyle }</head><body><main class="layout"><h1>About</h1><aside>Desktop navigation</aside></main></body></html>` );
		capture.file( join( 'html-mobile', 'about.html' ), `<!doctype html><html><head>${ sharedStyle }</head><body><main class="layout"><button>Menu</button><h1>About</h1></main></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		// The pairs reconcile (the heading and About link correspond), so one
		// tree carries both viewports' content and no authoring body is needed.
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		expect( $( 'button' ).hasClass( 'data-blocks-engine-capture-mobile-only' ) ).toBe( true );
		expect( $( 'aside' ).hasClass( 'data-blocks-engine-capture-desktop-only' ) ).toBe( true );
		expect( html.match( /capture-[a-f0-9]{64}\.css/g ) ).toHaveLength( 2 );
		expect( html ).toContain( 'media="screen and (min-width: 1px)"' );
		expect( html ).not.toContain( ':where(.data-blocks-engine-capture-mobile-document) .layout' );
		expect( html ).toContain( '/assets/css/capture-' );
	} );

	it( 'keeps a stylesheet the mobile capture also contains applying below the switch width', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const sharedStyle = '<style>.shared{color:green}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<!doctype html><html><head>${ sharedStyle }<style>.desktop-only{color:blue}</style></head><body><main><h1>Home</h1><aside>Desktop navigation</aside></main></body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<!doctype html><html><head>${ sharedStyle }<style>.mobile-only{color:red}</style></head><body><main><button>Menu</button><h1>Home</h1></main></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( html );
		expect( $( '.data-blocks-engine-capture-desktop-document' ) ).toHaveLength( 0 );
		expect( $( '.data-blocks-engine-capture-mobile-document' ) ).toHaveLength( 0 );
		// Present in both captures: must apply at every width, not be gated to desktop.
		expect( html ).toContain( '<style>.shared{color:green}</style>' );
		expect( html ).not.toContain( '<style media="(min-width:768px)">.shared{color:green}</style>' );
		// Unique to one capture: applies only in that capture's width regime.
		expect( html ).toContain( '<style media="(min-width:768px)">.desktop-only{color:blue}</style>' );
		expect( html ).toContain( '<style media="(max-width:767px)">.mobile-only{color:red}</style>' );
	} );

	it.each( [ false, true ] )( 'preserves mobile linked styles and their cascade when dual documents are %s', async ( dual ) => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots', 'resources/css' ] } );
		const outputDir = capture.build();
		const common = '<link rel="stylesheet" href="https://cdn.example/shared.css">';
		const body = '<main><div class="bar">Call Map Hours</div></main>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ common }</head><body>${ body }${ dual ? '<aside>Desktop navigation</aside>' : '' }</body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), `<html><head><link rel="stylesheet" href="https://cdn.example/widget.css">${ common }<link rel="stylesheet" media="screen and (min-width:300px), print" href="https://cdn.example/labels.css"><link rel="stylesheet" disabled href="https://cdn.example/disabled.css"></head><body>${ body }</body></html>` );
		const styles = { 'widget.css': '.bar{position:fixed;bottom:0;height:64px;background:red;color:green}', 'shared.css': '.bar{background:rgb(235,235,235);color:blue}', 'labels.css': '.bar{text-transform:uppercase;color:purple}', 'disabled.css': '.bar{display:none}', };
		const resources: Record< string, { path: string; contentType: string } > = {};
		for ( const [ name, css ] of Object.entries( styles ) ) {
			capture.file( join( 'resources/css', name ), css );
			resources[ `https://cdn.example/${ name }` ] = { path: `resources/css/${ name }`, contentType: 'text/css' };
		}
		capture.json( 'resources/manifest.json', { version: 1, resources, failures: [] } );
		capture.manifest( {  version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
				await page.setViewportSize( { width: 390, height: 844 } );
			await page.route( 'https://portable.test/**', route => {
				const pathname = new URL( route.request().url() ).pathname;
				return route.fulfill( { contentType: pathname.endsWith( '.css' ) ? 'text/css' : 'text/html',
					body: readFileSync( join( outputDir, 'website', pathname === '/' ? 'index.html' : pathname ) ) } );
			} );
			await page.goto( 'https://portable.test/' );
			const facts = () => page.locator( '.bar:visible' ).evaluate( element => {
				const style = getComputedStyle( element );
				return { position: style.position, top: element.getBoundingClientRect().top,
					background: style.backgroundColor, color: style.color, textTransform: style.textTransform };
			} );
			expect( await facts() ).toEqual( { position: 'fixed', top: 780,
				background: 'rgb(235, 235, 235)', color: 'rgb(128, 0, 128)', textTransform: 'uppercase' } );
			await page.setViewportSize( { width: 280, height: 844 } );
			expect( await facts() ).toMatchObject( { position: 'fixed', color: 'rgb(0, 0, 255)', textTransform: 'none' } );
			await page.setViewportSize( { width: 1440, height: 900 } );
			expect( await facts() ).toMatchObject( { position: 'static', color: 'rgb(0, 0, 255)', textTransform: 'none' } );
		} finally {
			await browser.close();
		}
	} );

	it( 'hoists byte-identical safe styles across 186 documents without deleting local occurrences', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const entries: Record< string, { html: string } > = {
			'https://example.com/': { html: 'html/page-0.html' },
		};
		const repeated = '<style type="text/css" media="screen">.card{color:rgb(1, 2, 3)}</style>';
		for ( let index = 0; index < 186; index++ ) {
			const slug = `page-${ index }`;
			capture.file( join( 'html', `${ slug }.html` ), `<!doctype html><html><head>${ repeated }${ repeated }</head><body><p class="card">${ index }</p></body></html>` );
			entries[ index === 0 ? 'https://example.com/' : `https://example.com/${ slug }` ] = {
				html: `html/${ slug }.html`,
			};
		}
		capture.manifest( { version: 1, entries } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html.match( /<link rel="stylesheet" href="\/assets\/css\/capture-[a-f0-9]{64}\.css" media="screen">/g ) ).toHaveLength( 2 );
		expect( html ).toContain( '/assets/css/capture-' );
	} );

	it( 'hoists shared styles whose only extra attributes are inert runtime identifiers', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		// The attribute shapes a Wix page puts on its component style tags.
		const styles =
			'<style id="css_masterPage" data-href="https://static.example/main.css" rel="stylesheet">.a{color:red}</style>' +
			'<style data-ricos-style-hash="h1" type="text/css" media="screen" class="ricos">.b{color:blue}</style>' +
			'<style data-blocks-engine-capture-disclosure="true">.marker{color:green}</style>';
		for ( const slug of [ 'homepage', 'about' ] )
			capture.file( join( 'html', `${ slug }.html` ), `<html><head>${ styles }</head><body><p class="a b">${ slug }</p></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html.match( /<link rel="stylesheet" href="\/assets\/css\/capture-[a-f0-9]{64}\.css">/g ) ).toHaveLength( 1 );
		expect( html.match( /<link rel="stylesheet" href="\/assets\/css\/capture-[a-f0-9]{64}\.css" media="screen">/g ) ).toHaveLength( 1 );
		expect( html ).not.toContain( 'css_masterPage' );
		expect( html ).toContain( '<style data-blocks-engine-capture-disclosure="true">.marker{' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.styleHoist.hoistedStylesheets ).toBe( 2 );
		expect( diagnostics.styleHoist.diagnosticCounts ).toEqual( { unsafe_attributes: 2 } );
	} );

	it.each( [ 'device-visibility', 'disclosure', 'disclosure-base', 'fluid-rules' ] )( 'hoists device styles but keeps %s styles inline', ( marker ) => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const devices = [
			[ 'desktop tablet', 'all' ],
			[ 'phone', 'screen' ],
		];
		const css = '.shared{color:red}';
		// Each dimension participates independently, even when CSS is identical.
		const keys = [
			[ 'not all', 'desktop', 'all' ],
			[ 'not all', 'phone', 'all' ],
			[ 'not all', 'desktop', 'screen' ],
			[ 'screen', 'desktop', 'all' ],
		].map( ( [ media, device, sourceMedia ] ) => portableInlineStyle(
			` media="${ media }" data-blocks-engine-capture-device-style="${ device }" data-blocks-engine-capture-source-media="${ sourceMedia }"`, css
		)?.key );
		expect( keys ).not.toContain( undefined );
		expect( new Set( keys ).size ).toBe( keys.length );
		expect( portableInlineStyle( ' data-blocks-engine-capture-device-style="tablet desktop"', css )?.key )
			.toBe( portableInlineStyle( ' data-blocks-engine-capture-device-style="desktop tablet"', css )?.key );
		const styles = devices.map( ( [ device, media ] ) =>
			`<style media="not all" data-blocks-engine-capture-device-style="${ device }" data-blocks-engine-capture-source-media="${ media }">${ css }</style>`
		).join( '' ) + `<style data-blocks-engine-capture-${ marker }="true">${ css }</style>`;
		for ( const slug of [ 'homepage', 'about' ] )
			capture.file( join( 'html', `${ slug }.html` ), `<html><head>${ styles }</head><body>${ slug }</body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.styleHoist.hoistedStylesheets ).toBe( 1 );
		expect( diagnostics.styleHoist.diagnosticCounts ).toEqual( { unsafe_attributes: 2 } );
		for ( const path of [ 'index.html', 'about/index.html' ] ) {
			const $ = cheerio.load( readFileSync( join( outputDir, 'website', path ), 'utf8' ) );
			const links = $( 'link[rel="stylesheet"]' );
			expect( links ).toHaveLength( 2 );
			devices.forEach( ( [ device, media ], index ) => {
				expect( links.eq( index ).attr( 'media' ) ).toBe( 'not all' );
				expect( links.eq( index ).attr( 'data-blocks-engine-capture-device-style' ) ).toBe( device );
				expect( links.eq( index ).attr( 'data-blocks-engine-capture-source-media' ) ).toBe( media );
			} );
			expect( links.eq( 0 ).next()[ 0 ] ).toBe( links[ 1 ] );
			expect( links.eq( 1 ).next().is( `style[data-blocks-engine-capture-${ marker }]` ) ).toBe( true );
			expect( $( `style[data-blocks-engine-capture-${ marker }]` ).text() ).toBe( css );
		}
	} );

	it( 'keeps unsafe and base-dependent styles inline with emitted diagnostics', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '<style>.hero{background:url("image.png")}</style><style nonce="runtime">.runtime{color:red}</style><style></style><style>.broken{background:url()}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ css }</head><body><p class="hero runtime">Home</p></body></html>` );
		capture.file( join( 'html', 'about.html' ), `<html><head>${ css }</head><body><p class="hero runtime">About</p></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about/': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( 'nonce="runtime"' );
		expect( html ).toContain( '<style>.hero{' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.styleHoist.diagnostics ).toEqual( expect.arrayContaining( [
			expect.objectContaining( { reason: 'unsafe_attributes' } ),
			expect.objectContaining( { reason: 'relative_css_url' } ),
			expect.objectContaining( { reason: 'empty_style' } ),
			expect.objectContaining( { reason: 'empty_css_url' } ),
		] ) );
		expect( existsSync( join( outputDir, 'diagnostics.json' ) ) ).toBe( true );
	} );

	it( 'bounds unhoistable style diagnostics while retaining aggregate reasons', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		// 1,200 diagnostics exceed the 31 KiB sample budget without making
		// this bounds check stress every other export pass with 24,000 nodes.
		const styles = Array.from(
			{ length: 600 },
			( _value, index ) => `<style nonce="runtime-${ index }">.x${ index }{color:red}</style>`
		).join( '' );
		for ( const slug of [ 'homepage', 'about' ] )
			capture.file( join( 'html', `${ slug }.html` ), `<html><head>${ styles }</head><body><p class="x0">${ slug }</p></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.styleHoist.diagnosticCounts.unsafe_attributes ).toBe( 1_200 );
		expect( diagnostics.styleHoist.diagnosticsTruncated ).toBe( true );
		expect( Buffer.byteLength( JSON.stringify( diagnostics.styleHoist ) ) ).toBeLessThanOrEqual( 32 * 1024 );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( 'nonce="runtime-0"' );
	} );

	it( 'retains base- and CSP-bearing document styles inline with their original attributes', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const baseDocument = '<html><head><base href="https://cdn.example/theme/"><style>.base{color:red}</style></head><body><p class="base">Base</p></body></html>';
		const cspDocument = '<html><head><meta http-equiv="Content-Security-Policy" content="style-src \'nonce-runtime\'"><style nonce="runtime">.csp{color:blue}</style></head><body><p class="csp">CSP</p></body></html>';
		capture.file( join( 'html', 'homepage.html' ), baseDocument );
		capture.file( join( 'html', 'about.html' ), baseDocument );
		capture.file( join( 'html', 'csp.html' ), cspDocument );
		capture.file( join( 'html', 'csp-two.html' ), cspDocument );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  'https://example.com/csp': { html: 'html/csp.html' },  'https://example.com/csp-two': { html: 'html/csp-two.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const homepage = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const csp = readFileSync( join( outputDir, 'website', 'csp', 'index.html' ), 'utf8' );
		expect( homepage ).toContain( '<style>.base{color:red}</style>' );
		expect( csp ).toContain( '<style nonce="runtime">.csp{color:blue}</style>' );
		expect( homepage ).not.toContain( 'capture-' );
		expect( csp ).not.toContain( 'capture-' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.styleHoist.diagnostics ).toEqual( expect.arrayContaining( [
			expect.objectContaining( { reason: 'document_base' } ),
			expect.objectContaining( { reason: 'content_security_policy' } ),
		] ) );
	} );

	it( 'hoists styles when base markup cannot change URL resolution', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const bases = [ '<base>', '<base target="_blank">', '<base href="">', '<base href="   ">', '<base href= >', '<base href=\'\t\'>', '<basefont href="https://example.com/">' ];
		const css = '<style>.shared{color:red}</style>';
		const entries: Record< string, { html: string } > = {};
		for ( const [ index, base ] of bases.entries() ) {
			const slug = `page-${ index }`;
			capture.file( join( 'html', `${ slug }.html` ), `<html><head>${ base }${ css }</head><body><p class="shared">${ index }</p></body></html>` );
			entries[ index === 0 ? 'https://example.com/' : `https://example.com/${ slug }` ] = { html: `html/${ slug }.html` };
		}
		capture.manifest( { version: 1, entries } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( html ).toContain( 'capture-' );
		expect( diagnostics.styleHoist.diagnosticCounts.document_base ?? 0 ).toBe( 0 );
	} );

	it( 'keeps styles inline for non-empty quoted and unquoted base href values', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const bases = [ '<base href=\'https://cdn.example/\'>', '<base href=https://cdn.example/>' ];
		const css = '<style>.shared{color:red}</style>';
		const entries: Record< string, { html: string } > = {};
		for ( const [ index, base ] of bases.entries() ) {
			const slug = `page-${ index }`;
			capture.file( join( 'html', `${ slug }.html` ), `<html><head>${ base }${ css }</head><body><p class="shared">${ index }</p></body></html>` );
			entries[ index === 0 ? 'https://example.com/' : `https://example.com/${ slug }` ] = { html: `html/${ slug }.html` };
		}
		capture.manifest( { version: 1, entries } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( html ).toContain( '<style>.shared{color:red}</style>' );
		expect( diagnostics.styleHoist.diagnosticCounts.document_base ).toBe( 2 );
	} );

	it( 'hoists only CSS URLs whose new stylesheet base preserves their semantics', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '<style>.safe{background:url("https://cdn.example/image.png"),url("/image.png"),url("data:image/gif;base64,AA==")}</style><style>.fragment{filter:url("#filter")}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ css }</head><body><p>Home</p></body></html>` );
		capture.file( join( 'html', 'about.html' ), `<html><head>${ css }</head><body><p>About</p></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( 'capture-' );
		expect( html ).toContain( '<style>.fragment{filter:url("#filter")}</style>' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.styleHoist.diagnostics ).toEqual( expect.arrayContaining( [
			expect.objectContaining( { reason: 'fragment_css_url' } ),
		] ) );
	} );

	it( 'still hoists styles whose only unavailable asset became the about:blank sentinel', () => {
		// The sentinel is base-independent like data: and absolute URLs. Classifying
		// it as an unknown scheme would silently disable hoisting for every document
		// that lost an asset.
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const css = '<style>.safe{background:url("https://cdn.example/missing.png")}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ css }</head><body><p>Home</p></body></html>` );
		capture.file( join( 'html', 'about.html' ), `<html><head>${ css }</head><body><p>About</p></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( 'capture-' );
		const href = /href="([^"]*capture-[^"]*)"/.exec( html )?.[ 1 ];
		expect( href ).toBeDefined();
		const hoisted = readFileSync( join( outputDir, 'website', href!.replace( /^\//, '' ) ), 'utf8' );
		expect( hoisted ).toContain( 'about:blank' );
	} );

	it( 'preserves computed cascade when shared styles are replaced in place', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const source = '<!doctype html><html><head><style>.target{color:red}</style><style>.target{color:blue}</style></head><body><p class="target">Text</p></body></html>';
		for ( const slug of [ 'one', 'two' ] ) capture.file( join( 'html', `${ slug }.html` ), source );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/one.html' },  'https://example.com/one': { html: 'html/one.html' },  'https://example.com/two': { html: 'html/two.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const browser = await browserContext();
		try {
			const original = await browser.newPage();
			await original.setContent( source );
			const expected = await original.locator( '.target' ).evaluate( ( element ) => getComputedStyle( element ).color );
			const exported = await browser.newPage();
			const exportedHtml = readFileSync( join( outputDir, 'website', 'one', 'index.html' ), 'utf8' );
			expect( exportedHtml.match( /href="\/assets\/css\/capture-[a-f0-9]{64}\.css"/g ) ).toHaveLength( 2 );
			await exported.route( 'https://portable.test/assets/css/**', ( route ) => {
				const pathname = new URL( route.request().url() ).pathname.slice( 1 );
				return route.fulfill( {
					contentType: 'text/css',
					body: readFileSync( join( outputDir, 'website', pathname ), 'utf8' ),
				} );
			} );
			await exported.setContent( `<base href="https://portable.test/">${ exportedHtml }` );
			expect( await exported.locator( '.target' ).evaluate( ( element ) => getComputedStyle( element ).color ) ).toBe( expected );
		} finally {
			await browser.close();
		}
	} );

	it( 'retains repeated relative CSS inline in the browser', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const source = '<!doctype html><html><head><style>.target{color:green;background-image:url("image.png")}</style></head><body><p class="target">Text</p></body></html>';
		for ( const slug of [ 'one', 'two' ] ) capture.file( join( 'html', `${ slug }.html` ), source );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/one.html' },  'https://example.com/one': { html: 'html/one.html' },  'https://example.com/two': { html: 'html/two.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const exportedHtml = readFileSync( join( outputDir, 'website', 'one', 'index.html' ), 'utf8' );
		expect( exportedHtml ).toContain( '<style>.target{color:green;' );
		expect( exportedHtml ).not.toContain( 'capture-' );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			await page.setContent( `<base href="https://portable.test/one/">${ exportedHtml }` );
			expect( await page.locator( '.target' ).evaluate( ( element ) => getComputedStyle( element ).color ) ).toBe( 'rgb(0, 128, 0)' );
		} finally {
			await browser.close();
		}
	} );

	it( 'localizes background images whose CSS url() escapes the source URL', () => {
		const capture = exportFixture( { directories: [ 'html', 'media' ] } );
		const outputDir = capture.build();
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://cdn.example/photo', 'media/photo.jpg', 'photo', media );
		capture.media( 'https://cdn.example/photo=w400', 'media/photo-w400.jpg', 'photo-w400', media );
		media.save();
		capture.page( 'https://example.com/', String.raw`<html><head><style>.hero{background-image:url(https\:\/\/cdn.example\/photo)}@media (max-width:400px){.hero{background-image:url(https\:\/\/cdn.example\/photo=w400)}}</style></head><body><main class="hero">Home</main></body></html>` );

		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );

		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html.match( /url\([^)]*\)/g ) ).toEqual( [ 'url(/media/photo.jpg)', 'url(/media/photo-w400.jpg)' ] );
	} );

	it( 'does not treat JavaScript url calls as CSS dependencies', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><head><script>function resolve(e){return url(e)}</script></head><body><main>Example</main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( html ).not.toContain( 'function resolve(e){return url(e)}' );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
	} );

	it( 'does not treat fragment-only CSS urls as dependencies', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><head><style>.icon{clip-path:url(#icon-clip)}</style></head><body><svg><clipPath id="icon-clip"></clipPath></svg></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
	} );

	it( 'preserves a self-contained data: image src instead of treating it as an unresolved dependency', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const dataUri =
			"data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' width='1em' height='1em' viewBox='0 0 256 256'%3e%3c/svg%3e";
		capture.file( join( 'html', 'homepage.html' ), `<html><body><img src="${ dataUri }" width="40" height="40" alt="Trello logo"></body></html>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( cheerio.load( html )( 'img' ).attr( 'src' ) ).toBe( dataUri );
		expect( html ).not.toContain( 'R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' );
		expect( diagnostics.unresolvedDependencies ).toEqual( [] );
	} );

	it( 'removes fixed provider acquisition chrome and its matching body reservation', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<!doctype html><html><head></head><body style="min-height:100%;padding-bottom:62px !important"><main><h1>Home</h1></main><div id="provider-promo" style="position:fixed !important;height:62px !important;bottom:0 !important"><a href="https://provider.example/signup">Powered by Provider. Create your own unique website. Get Started</a></div></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'provider-promo' );
		expect( html ).not.toContain( 'padding-bottom:62px' );
		expect( html ).toContain( '<h1>Home</h1>' );
	} );

	it( 'keeps headers after hidden runtime mounts with repeated legal-page navigation (#1949)', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const nav = '<a href="/meet">MEET THE THERAPIST</a>'.repeat( 3 );
		capture.page( 'https://example.com/privacy-policy', `<html><body><div><div style="display:none">Runtime mount</div><div><header id="site-header"><nav>${ nav }</nav></header><main><h1>Privacy Policy</h1></main></div></div></body></html>` );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/privacy-policy', platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'header nav a' ) ).toHaveLength( 3 );
		expect( $( 'main h1' ).text() ).toBe( 'Privacy Policy' );
	} );

	it( 'drops inert shell mounts and hidden detached navigation replicas', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<!doctype html><html><body><header><a href="/work">Work</a></header><main><h1>Home</h1><div class="layout-spacer"></div></main><div id="account-app"></div><footer style="bottom:-999px;position:fixed"></footer><div style="display:none;position:absolute"><a href="/work">Work</a></div></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( 'layout-spacer' );
		expect( html ).not.toContain( 'account-app' );
		expect( html ).not.toContain( 'bottom:-999px' );
		// `/work` was not captured, so the copy links it at the source.
		expect( html.match( /href="https:\/\/example\.com\/work"/g ) ).toHaveLength( 1 );
	} );

	it( 'keeps an in-flow empty footer landmark while dropping detached footer chrome', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<!doctype html><html><head><style>#SITE_FOOTER{height:152px;background:#eee}</style></head><body><main><h1>Home</h1></main><footer id="SITE_FOOTER" class="wixui-footer"><div class="footer-grid"><div class="footer-cell"></div></div></footer><div role="contentinfo" class="site-footer-band"></div><div id="footer-mount"></div><footer class="cookie-footer" style="position:fixed;bottom:0"></footer></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		// The band a site footer reserves is carried by CSS, so the empty
		// landmark has to survive or the page loses that height everywhere.
		expect( html ).toContain( 'SITE_FOOTER' );
		expect( html ).toContain( '<footer' );
		expect( html ).toContain( 'site-footer-band' );
		// Named scaffolding that is not a landmark, and detached footer chrome,
		// are still inert and still dropped.
		expect( html ).not.toContain( 'footer-mount' );
		expect( html ).not.toContain( 'cookie-footer' );
	} );

	it( 'keeps popup-behavior image sizing boxes while removing empty runtime roots', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", `<!doctype html><html><head><style>
			.size-box{position:absolute}.element-main-box{position:relative;height:100%}
			.element-background-image{position:absolute;inset:0;overflow:hidden}
			</style></head><body><div class="size-box"><div class="element-main-box has-popup">
			<div class="element-background-layer has-popup"><div class="element-background-image"><div class="image-box-image-wrapper" style="width:1275px;height:687px"><div class="image-box-background-image"></div></div></div></div>
			<div class="element-border-box has-popup"><div class="element-content-box has-popup"><div class="content-container has-popup" style="width:1275px;min-height:687px"></div></div></div>
			</div></div><div id="modal-root"></div><div class="ReactModalPortal"></div><div class="chakra-portal"></div><div class="portal"></div><div class="toast-root"></div><div id="mount"></div><div id="account-app"></div>
			<div id="fixed-box" style="position:fixed"></div><div id="absolute-box" style="position:absolute"></div><div id="bottom-box" style="bottom:0"></div></body></html>` );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '.element-border-box > .element-content-box > .content-container' ).attr( 'style' ) ).toBe( 'width:1275px;min-height:687px' );
		expect( $( '.element-background-layer .image-box-image-wrapper' ).attr( 'style' ) ).toBe( 'width:1275px;height:687px' );
		expect( $( '#modal-root,.ReactModalPortal,.chakra-portal,.portal,.toast-root,#mount,#account-app,#fixed-box,#absolute-box,#bottom-box' ) ).toHaveLength( 0 );
	} );

	it( 'collapses responsive forms whose only difference is a generated target id', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html-mobile', 'homepage.html' ), '<!doctype html><html><body><main><form target="form-target-1786654432586"><label>Email<input name="email"></label></form><iframe id="form-target-1786654432586" name="form-target-1786654432586"></iframe></main></body></html>' );
		capture.page( "https://example.com/", '<!doctype html><html><body><main><form target="form-target-1786654426341"><label>Email<input name="email"></label></form><iframe id="form-target-1786654426341" name="form-target-1786654426341"></iframe></main></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'data-blocks-engine-capture-desktop-document' );
		expect( html.match( /<form/g ) ).toHaveLength( 1 );
	} );

	it( 'exports referenced same-origin runtime dependencies and diagnoses missing ones', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		capture.directory( join( 'resources', '_runtimes' ) );
		capture.directory( join( 'resources', '_json' ) );
		capture.directory( join( 'resources', '_fonts' ) );
		capture.directory( join( 'resources', '_videos' ) );
		capture.directory( join( 'resources', '.netlify', 'scripts' ) );
		capture.directory( join( 'resources', 'assets', 'css' ) );
		capture.directory( join( 'resources', 'assets', 'images' ) );
		capture.file( join( 'resources', '_runtimes', 'site.js' ), 'export class Site {}' );
		capture.file( join( 'resources', '_json', 'site.json' ), '{"image":"https://example.com/hero.png"}' );
		capture.file( join( 'resources', '_fonts', 'site.woff2' ), 'font' );
		capture.file( join( 'resources', '_videos', 'hero.mp4' ), 'video' );
		capture.file( join( 'resources', '.netlify', 'scripts', 'rum' ), 'rum();' );
		capture.file( join( 'resources', 'assets', 'css', 'site.css' ), '.hero{background:url("../images/hero.webp")}.missing{background:url("../images/missing.webp")}.badge{background:url("../images/badge.png")}' );
		capture.file( join( 'resources', 'assets', 'images', 'hero.webp' ), 'webp' );
		capture.file( join( 'resources', 'assets', 'images', 'mobile-only.webp' ), 'mobile' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  'https://example.com/_runtimes/site.js': {  path: 'resources/_runtimes/site.js',  contentType: 'text/javascript',  },  'https://example.com/_json/site.json': {  path: 'resources/_json/site.json',  contentType: 'application/json',  },  'https://example.com/_fonts/site.woff2': {  path: 'resources/_fonts/site.woff2',  contentType: 'font/woff2',  },  'https://example.com/_videos/hero': {  path: 'resources/_videos/hero.mp4',  contentType: 'video/mp4',  },  'https://example.com/.netlify/scripts/rum': {  path: 'resources/.netlify/scripts/rum',  contentType: 'application/javascript; charset=UTF-8',  },  'https://example.com/assets/css/site.css': {  path: 'resources/assets/css/site.css',  contentType: 'text/css',  },  'https://example.com/assets/images/hero.webp': {  path: 'resources/assets/images/hero.webp',  contentType: 'image/webp',  },  'https://example.com/assets/images/mobile-only.webp': {  path: 'resources/assets/images/mobile-only.webp',  contentType: 'image/webp',  },  },  failures: [],  } );
		capture.page( "https://example.com/", '<img src="https://example.com/hero.png"><img src="/assets/images/mobile-only.webp" srcset="/assets/images/mobile-only.webp 390w"><link rel="stylesheet" href="/assets/css/site.css"><link rel="preload" href="/_runtimes/site.js" as="script"><link rel="preload" href="/_json/site.json" as="fetch"><link rel="preload" href="/_json/missing.json" as="fetch"><style>@font-face{src:url("/_fonts/site.woff2")}@font-face{src:url("/_fonts/missing.woff2")}.hero{background:url(&quot;/assets/images/missing-background.webp&quot;)}</style><video><source src="/_videos/hero"></video><video><source src="/_videos/missing"></video><script src="/_runtimes/site.js" defer></script><script src="/.netlify/scripts/rum" async></script><script src="/_runtimes/missing-script.js" defer></script><script type="module">import { Site } from "/_runtimes/site.js"; import "/_runtimes/missing.js";</script>' , { entry: { html: 'html/homepage.html' } } );
		// Image acquisition verified this stylesheet-only image as a media original.
		capture.json( 'image-assets.json', { version: 1, images: [ {  kind: 'image',  source_urls: [ 'https://example.com/assets/images/badge.png' ],  references: [ { kind: 'CSS', document_url: 'https://example.com/assets/css/site.css', location: 'declaration:1:background', source_url: 'https://example.com/assets/images/badge.png' } ],  resolved_original: 'https://example.com/assets/images/badge.png',  original: { source_url: 'https://example.com/assets/images/badge.png', content_type: 'image/png', width: 16, height: 136, sha256: '8805cdea2b197df5fd555dc359a7f5beed2e6d65de498ce3df3de94d78e1e262' },  local_path: join( outputDir, 'media', 'badge.png' ),  } ] } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/hero.png', 'media/hero.png', 'png' , media );
		capture.media( 'https://example.com/assets/images/badge.png', 'media/badge.png', 'badge' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( readFileSync( join( outputDir, 'website', '_fonts', 'site.woff2' ), 'utf8' ) ).toBe(
			'font'
		);
		expect(
			readFileSync( join( outputDir, 'website', 'assets', 'css', 'site.css' ), 'utf8' )
		).toBe(
			'.hero{background:url("/assets/images/hero.webp")}.missing{background:url("about:blank")}.badge{background:url("/media/badge.png")}'
		);
		expect( readFileSync( join( outputDir, 'website', 'media', 'badge.png' ), 'utf8' ) ).toBe( 'badge' );
		expect(
			readFileSync( join( outputDir, 'website', 'assets', 'images', 'hero.webp' ), 'utf8' )
		).toBe( 'webp' );
		expect(
			readFileSync( join( outputDir, 'website', 'assets', 'images', 'mobile-only.webp' ), 'utf8' )
		).toBe( 'mobile' );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'srcset="/assets/images/mobile-only.webp 390w"'
		);
		expect( diagnostics.unresolvedDependencies ).toEqual(
			expect.arrayContaining( [
				expect.objectContaining( { url: 'https://example.com/_videos/missing' } ),
				expect.objectContaining( { url: 'https://example.com/_fonts/missing.woff2' } ),
				expect.objectContaining( {
					url: 'https://example.com/assets/images/missing-background.webp',
				} ),
			] )
		);
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( '/_json/missing.json' );
		expect( cheerio.load( html )( 'img' ).first().attr( 'src' ) ).toBe( '/media/hero.png' );
		expect( html ).not.toContain( '/assets/images/missing-background.webp' );
		expect( html ).toContain( '<source src="/_videos/hero.mp4">' );
		expect( readFileSync( join( outputDir, 'website', '_videos', 'hero.mp4' ), 'utf8' ) ).toBe(
			'video'
		);
		// A `<source>` that could not be localized keeps its resolved source url
		// rather than losing `src` entirely — an emptied attribute would make
		// the element unrecoverable downstream (a WordPress import, say, drops
		// it), while the external reference at least survives as evidence.
		expect( html ).toContain( '<source src="https://example.com/_videos/missing">' );
		expect( html ).not.toContain( '/_fonts/missing.woff2' );
		expect( html ).toContain( 'about:blank' );
		expect( html ).not.toContain( '/_runtimes/site.js' );
		expect( html ).not.toContain( '/_runtimes/missing-script.js' );
		expect( existsSync( join( outputDir, 'diagnostics.json' ) ) ).toBe( true );
		expect( existsSync( join( outputDir, 'capture-receipt.json' ) ) ).toBe( true );
	} );

	it( 'preserves percent-encoded route segments in artifact paths and links', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<h1>Home</h1><a href="https://example.com/comms-%26-use-cases">Cases</a>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/comms-%26-use-cases", '<h1>Cases</h1>' , { entry: { html: 'html/cases.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toContainEqual( {
			url: 'https://example.com/comms-%26-use-cases',
			path: 'website/comms-%26-use-cases/index.html',
		} );
		expect(
			readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' )
		).toContain( 'href="/comms-%26-use-cases/index.html"' );
	} );

	it( 'rejects an entrypoint whose encoded path escapes the website directory', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<h1>Home</h1><a href="/%00escape">Escape</a>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/%00escape", '<h1>Escape</h1>' , { entry: { html: 'html/escape.html' } } );
		expect( () =>
			exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/%00escape',  platform: 'fake',  summary: {},  failures: [],  } )
		).toThrow( 'escapes the website directory' );
	} );

	it( 'uses a route whose canonical URL identifies it as the source homepage', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/shop/home", '<h1>Canonical home</h1><a href="/shop/about">About</a><a href="/downloads/guide.pdf">Guide</a>', { entry: { html: 'html/home.html',  metadata: { openGraph: { 'og:url': 'https://example.com/shop' } } } } );
		capture.page( "https://example.com/shop/about", '<h1>About</h1>' , { entry: { html: 'html/about.html' } } );
		capture.page( "https://example.com/shop/orphan", '<h1>Unlinked draft</h1>' , { entry: { html: 'html/orphan.html' } } );
		capture.page( "https://example.com/downloads/guide.pdf", '<h1>Download guide</h1>' , { entry: { html: 'html/guide.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/shop',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/shop/home', path: 'website/index.html' },
			{ url: 'https://example.com/shop/about', path: 'website/about/index.html' },
			{ url: 'https://example.com/shop/orphan', path: 'website/orphan/index.html' },
			{ url: 'https://example.com/downloads/guide.pdf', path: 'website/downloads/guide.pdf/index.html' },
		] );
		expect( receipt.excludedRoutes ).toEqual( [] );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'Canonical home'
		);
		expect(
			readFileSync( join( outputDir, 'website', 'orphan', 'index.html' ), 'utf8' )
		).toContain( 'Unlinked draft' );
		expect(
			readFileSync( join( outputDir, 'website', 'downloads', 'guide.pdf', 'index.html' ), 'utf8' )
		).toContain( 'Download guide' );
	} );

	it( 'names a route that never produced HTML instead of silently dropping it', () => {
		// Reproduces the anniefinneran.weebly.com nondeterminism: discovery finds
		// the same routes every run, but a route can still fail during the
		// browser capture stage (a `page.goto` timeout, here) and previously
		// vanished from the receipt with no trace — routesDiscovered stayed 29
		// while routes.length silently dropped, and nothing named which route
		// or why. The manifest reflects that outcome directly: the failed
		// route has no `html` key, exactly like a real timed-out capture.
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1>' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/home.html' },  /*  No `html` key: capturePerViewport's desktop goto attempts all */  /*  timed out, so entry.html was never set. */  'https://example.com/photos.html': {},  },  } );
		// Shaped like the real FailureEntry from screenshots/failures.json (url,
		// viewport, stage, error, ...), but the export function only depends on
		// the loose {url,error} contract it declares.
		const failures: Array< { url: string; viewport: string; stage: string; error: string } > = [
			{
				url: 'https://example.com/photos.html',
				viewport: 'desktop',
				stage: 'goto',
				error: 'page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating to "https://example.com/photos.html"',
			},
			{
				url: 'https://example.com/photos.html',
				viewport: 'mobile',
				stage: 'goto',
				error: 'page.goto: Timeout 30000ms exceeded.',
			},
		];
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures,  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/', path: 'website/index.html' },
		] );
		expect( receipt.discoveryDiagnostics ).toEqual( [
			{
				code: 'route_capture_failed',
				url: 'https://example.com/photos.html',
				reason:
					'desktop/goto: page.goto: Timeout 30000ms exceeded.; mobile/goto: page.goto: Timeout 30000ms exceeded.',
			},
		] );
		const diagnostics = JSON.parse(
			readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' )
		);
		expect( diagnostics.discoveryDiagnostics ).toEqual( receipt.discoveryDiagnostics );
	} );

	it( 'names a discovered HTTP 404 as route_not_found instead of a capture failure', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1>' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/home.html' },  'https://example.com/shop/p/the-echo-vase': {},  },  } );
		const failures: Array< { url: string; viewport: string; stage: string; error: string } > = [
			{
				url: 'https://example.com/shop/p/the-echo-vase',
				viewport: 'desktop',
				stage: 'goto',
				error: 'HTTP 404',
			},
			{
				url: 'https://example.com/shop/p/the-echo-vase',
				viewport: 'mobile',
				stage: 'goto',
				error: 'HTTP 404',
			},
		];
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: { routesFailed: 0, routesSkipped: 1 },  failures,  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/', path: 'website/index.html' },
		] );
		expect( receipt.excludedRoutes ).toEqual( [ 'https://example.com/shop/p/the-echo-vase' ] );
		expect( receipt.discoveryDiagnostics ).toEqual( [
			{
				code: 'route_not_found',
				url: 'https://example.com/shop/p/the-echo-vase',
				reason: 'desktop/goto: HTTP 404; mobile/goto: HTTP 404',
			},
		] );
		expect( receipt.summary.routesFailed ).toBe( 0 );
	} );

	it.each( [ 404, 410, '404 (render matches absent nonce sibling)', 'rendered 404' ] )( 'reports a source-absent %s link without failing capture or cleanup completeness', ( absence ) => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const dir of [ 'html', 'screenshots' ] ) capture.directory( dir );
		const sourceUrl = 'https://example.com/';
		const absentUrl = 'https://example.com/gone.html';
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1><a href="gone.html#details">Gone</a>' );
		capture.file( join( 'html', 'gone.html' ), '<h1>404</h1><p>Page not found</p>' );
		capture.manifest( {  version: 1, entries: {  [ sourceUrl ]: { html: 'html/home.html', cleanup: { policy: cleanupPolicy(), reports: [ { failures: [], residual: 0 } ] } },  [ absentUrl ]: absence === 'rendered 404' ? { html: 'html/gone.html' } : {},  },  } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 },  failures: absence === 'rendered 404' ? [] : [ { url: absentUrl, error: `HTTP ${ absence }` } ],
		} ), 'utf8' ) );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( receipt.cleanup.complete ).toBe( true );
		expect( receipt.summary.complete ).toBe( true );
		expect( diagnostics.complete ).toBe( true );
		expect( receipt.excludedRoutes ).toEqual( [ absentUrl ] );
		expect( receipt.discoveryDiagnostics ).toEqual( [ expect.objectContaining( { code: 'route_not_found', url: absentUrl } ) ] );
		expect( diagnostics.unresolvedAnchors ).toEqual( [ { sourceUrl, url: absentUrl, reason: 'target route is absent at source' } ] );
		expect( JSON.parse( readFileSync( join( outputDir, 'cleanup-evidence.json' ), 'utf8' ) ).pages.map( ( page: { url: string } ) => page.url ) ).toEqual( [ sourceUrl ] );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( 'href="https://example.com/gone.html#details"' );
	} );

	it.each( [ 'missing policy', 'missing reports', 'failure', 'residual', 'different policy' ] )( 'still fails cleanup for an exported page with %s', ( problem ) => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const dir of [ 'html', 'screenshots' ] ) capture.directory( dir );
		const policy = cleanupPolicy();
		const reports = [ { failures: [] as string[], residual: 0 } ];
		const cleanup = { ...( problem === 'missing policy' ? {} : { policy: problem === 'different policy' ? { ...policy, rules: [] } : policy } ), ...( problem === 'missing reports' ? {} : { reports: [ { failures: problem === 'failure' ? [ 'cleanup failed' ] : [], residual: problem === 'residual' ? 1 : 0, } ] } ), };
		capture.page( "https://example.com/", '<h1>Home</h1>', { entry: { html: 'html/homepage.html',  cleanup: { policy, reports } } } );
		capture.page( "https://example.com/other", '<h1>Other</h1>', { entry: { html: 'html/other.html',  cleanup } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],  } ), 'utf8' ) );
		expect( receipt.cleanup.complete ).toBe( false );
	} );

	it.each( [ 'https://example.com/sitemap-only', 'https://example.com/gone?view=current' ] )( 'keeps missing cleanup evidence blocking for unlinked route %s', ( missingUrl ) => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const dir of [ 'html', 'screenshots' ] ) capture.directory( dir );
		const sourceUrl = 'https://example.com/';
		const absentUrl = 'https://example.com/gone?view=removed';
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1>' );
		capture.manifest( {  version: 1, entries: {  [ sourceUrl ]: { html: 'html/home.html', cleanup: { policy: cleanupPolicy(), reports: [ { failures: [], residual: 0 } ] } },  [ missingUrl ]: { html: 'html/missing.html' },  [ absentUrl ]: {},  },  } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures: [ { url: absentUrl, error: 'HTTP 404' } ],  } ), 'utf8' ) );
		expect( receipt.cleanup.complete ).toBe( false );
		expect( receipt.excludedRoutes ).toEqual( [ absentUrl ] );
		expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'route_capture_failed', url: missingUrl } ) );
		expect( JSON.parse( readFileSync( join( outputDir, 'cleanup-evidence.json' ), 'utf8' ) ).pages.map( ( page: { url: string } ) => page.url ) ).toContain( missingUrl );
	} );

	it.each( [ 'HTTP 500', 'Timeout exceeded', 'mixed 404 and timeout', 'unattempted' ] )( 'does not call an uncaptured %s route absent at source', ( error ) => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const dir of [ 'html', 'screenshots' ] ) capture.directory( dir );
		const sourceUrl = 'https://example.com/';
		const url = 'https://example.com/other';
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1><a href="/other">Other</a>' );
		capture.manifest( {  version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' }, ...( error === 'unattempted' ? {} : { [ url ]: {} } ) },  } );
		const failures = error === 'unattempted' ? [] : error === 'mixed 404 and timeout'
			? [ { url, error: 'HTTP 404' }, { url, error: 'Timeout exceeded' } ] : [ { url, error } ];
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl, platform: 'generic', summary: { routesFailed: 0 }, failures,  } ), 'utf8' ) );
		expect( receipt.excludedRoutes ).toEqual( [] );
		expect( receipt.summary.complete ).toBe( false );
		expect( JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).unresolvedAnchors ).toEqual( [ {
			sourceUrl, url, reason: 'target route was not captured',
		} ] );
	} );

	it( 'excludes a client-routed SPA not-found screen served as HTTP 200, unlike a real thin route', () => {
		// Reproduces https://mint-brand-vote.base44.app/Home: every route answers
		// HTTP 200 (there is no failure for failuresAreAbsentDocument to see), and
		// /Favorites, /SellerProfile each render the app's own generic not-found
		// template -- <h1>404</h1> plus a couple of short lines -- parameterized
		// only by the route name the visitor asked for. A real thin route (here,
		// an "Access Denied" gate) must survive untouched.
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const notFoundHtml = ( routeName: string ) =>
			`<html><body><div class="text-center"><h1>404</h1><h2>Page Not Found</h2>` +
			`<p>The page "${ routeName }" could not be found in this application.</p>` +
			`<button>Go Home</button></div></body></html>`;
		capture.file( join( 'html', 'home.html' ), '<html><body><h1>Real Home</h1><p>Welcome to the real homepage, with real content on it.</p></body></html>' );
		capture.file( join( 'html', 'admin.html' ), '<html><body><h1>Access Denied</h1></body></html>' );
		capture.file( join( 'html', 'favorites.html' ), notFoundHtml( 'Favorites' ) );
		capture.file( join( 'html', 'sellerprofile.html' ), notFoundHtml( 'SellerProfile' ) );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/Home': { html: 'html/home.html' },  'https://example.com/AdminDashboard': { html: 'html/admin.html' },  'https://example.com/Favorites': { html: 'html/favorites.html' },  'https://example.com/SellerProfile': { html: 'html/sellerprofile.html' },  },  } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/Home',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes.map( ( r: { url: string } ) => r.url ) ).toEqual( [
			'https://example.com/Home',
			'https://example.com/AdminDashboard',
		] );
		expect( receipt.excludedRoutes ).toEqual( [
			'https://example.com/Favorites',
			'https://example.com/SellerProfile',
		] );
		expect( receipt.discoveryDiagnostics ).toEqual( [
			{
				code: 'route_not_found',
				url: 'https://example.com/Favorites',
				reason:
					'rendered document is the client-routed not-found screen: a heading of just "404"/"410" on an otherwise thin page',
			},
			{
				code: 'route_not_found',
				url: 'https://example.com/SellerProfile',
				reason:
					'rendered document is the client-routed not-found screen: a heading of just "404"/"410" on an otherwise thin page',
			},
		] );
		expect( existsSync( join( outputDir, 'website', 'Favorites', 'index.html' ) ) ).toBe( false );
		expect( existsSync( join( outputDir, 'website', 'SellerProfile', 'index.html' ) ) ).toBe( false );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'Real Home'
		);
		expect(
			readFileSync( join( outputDir, 'website', 'AdminDashboard', 'index.html' ), 'utf8' )
		).toContain( 'Access Denied' );
	} );


	it( 'names a route whose HTML file went missing on disk after capture claimed success', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1>' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/home.html' },  /*  Manifest claims success, but the file it points at never */  /*  landed on disk (or was since removed). */  'https://example.com/gone.html': { html: 'html/gone.html' },  },  } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/', path: 'website/index.html' },
		] );
		expect( receipt.discoveryDiagnostics ).toEqual( [
			{
				code: 'route_capture_failed',
				url: 'https://example.com/gone.html',
				reason: 'captured HTML file is missing or outside the output directory: html/gone.html',
			},
		] );
	} );

	it( 'passes through discovery-time diagnostics alongside capture-time route failures', () => {
		// Extends the existing sitemap-rejection diagnostics (fetchSitemapWithDiagnostics)
		// rather than adding a second, parallel reporting mechanism: both discovery-time
		// and capture-time route losses are reported through the same {code,url,reason}
		// list in the receipt and diagnostics.json.
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  discoveryDiagnostics: [  {  code: 'sitemap_url_rejected',  url: 'https://other-origin.example/page',  reason: 'origin differs from the entry URL',  },  ],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toEqual( [
			{
				code: 'sitemap_url_rejected',
				url: 'https://other-origin.example/page',
				reason: 'origin differs from the entry URL',
			},
		] );
	} );

	it( 'uses rendered Open Graph metadata when the manifest metadata is absent', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/home", '<html><head><meta property="og:url" content="https://example.com"></head><body><h1>Canonical home</h1><a href="/about">About</a></body></html>' , { entry: { html: 'html/home.html' } } );
		capture.page( "https://example.com/about", '<html><head><meta property="og:url" content="https://example.com/about"></head><body><h1>About</h1></body></html>' , { entry: { html: 'html/about.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com',  platform: 'fake',  summary: {},  failures: [],  } );
		expect( JSON.parse( readFileSync( receiptPath, 'utf8' ) ).routes ).toEqual( [
			{ url: 'https://example.com/home', path: 'website/index.html' },
			{ url: 'https://example.com/about', path: 'website/about/index.html' },
		] );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'Canonical home'
		);
	} );

	it( 'resolves relative manifest Open Graph canonical URLs and rewrites their aliases', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/home", '<h1>Home</h1><a href="https://example.com/docs/company">Company</a>', { entry: { html: 'html/home.html',  metadata: { openGraph: { 'og:url': '/' } } } } );
		capture.page( "https://example.com/docs/team", '<h1>Team</h1>', { entry: { html: 'html/team.html',  metadata: { openGraph: { 'og:url': './company' } } } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		expect( JSON.parse( readFileSync( receiptPath, 'utf8' ) ).routes ).toEqual( [
			{ url: 'https://example.com/home', path: 'website/index.html' },
			{ url: 'https://example.com/docs/team', path: 'website/docs/team/index.html' },
		] );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="/docs/team/index.html"'
		);
	} );

	it( 'roots the export at a discovered origin even when the entry is a deep link', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/social-kit", '<h1>Kit</h1><a href="/">Home</a><a href="./">Same dir</a>' , { entry: { html: 'html/kit.html' } } );
		capture.page( "https://example.com/", '<h1>Home</h1><a href="/social-kit">Kit</a>' , { entry: { html: 'html/home.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/social-kit',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.entrypoint ).toBe( 'website/index.html' );
		expect( receipt.websiteRoot ).toBe( 'website' );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/social-kit', path: 'website/social-kit/index.html' },
			{ url: 'https://example.com/', path: 'website/index.html' },
		] );
		expect( receipt.routes.some( ( route: { path: string } ) => route.path.includes( 'site-root' ) ) ).toBe(
			false
		);
		expect( existsSync( join( outputDir, 'website', 'site-root' ) ) ).toBe( false );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( '<h1>Home</h1>' );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="/social-kit/index.html"'
		);
		expect( readFileSync( join( outputDir, 'website', 'social-kit', 'index.html' ), 'utf8' ) ).toContain(
			'<h1>Kit</h1>'
		);
		expect( readFileSync( join( outputDir, 'website', 'social-kit', 'index.html' ), 'utf8' ) ).toContain(
			'href="/index.html"'
		);
	} );

	it( 'rebases relative links in documents captured under a subpath', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1>' );
		capture.file( join( 'html', 'css.html' ), '<h1 id="box">CSS</h1>' );
		capture.file( join( 'html', 'interactive.html' ), [
				'<h1 id="top">Interactive</h1>',
				'<a href="/bootcamp/">Root-relative home</a>',
				'<a href="/bootcamp/css">Root-relative route</a>',
				'<a href="./css?from=nav#box">Document-relative route</a>',
				'<a href="../bootcamp/css">Parent-relative route</a>',
				'<map><area href="css" alt="Area route"></map>',
				'<a href="./luna.zip">Uncaptured download</a>',
				'<a href="../elsewhere/page?x=1#y">Uncaptured outside the subpath</a>',
				'<a href="#top">Fragment</a>',
				'<a href="mailto:hi@example.com">Mail</a>',
				'<a href="tel:+15555550100">Call</a>',
				'<a href="https://external.example/bootcamp/css">External</a>',
				'<a href="/bootcamp/static/zoom.png"><img src="/bootcamp/static/zoom.png"></a>',
			].join( '' ) );
		capture.directory( 'media' );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/bootcamp/static/zoom.png', 'media/zoom.png', 'zoom' , media );
		media.flush();
		capture.manifest( {  version: 1,  entries: {  'https://example.com/bootcamp/': { html: 'html/home.html' },  'https://example.com/bootcamp/css': { html: 'html/css.html' },  'https://example.com/bootcamp/interactive': { html: 'html/interactive.html' },  },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/bootcamp/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'interactive', 'index.html' ), 'utf8' );
		expect( html ).toContain( '<a href="/index.html">Root-relative home</a>' );
		expect( html ).toContain( '<a href="/css/index.html">Root-relative route</a>' );
		expect( html ).toContain(
			'<a href="https://example.com/bootcamp/css?from=nav#box">Document-relative route</a>'
		);
		expect( html ).toContain( '<a href="/css/index.html">Parent-relative route</a>' );
		expect( html ).toContain( '<area href="/css/index.html" alt="Area route">' );
		expect( html ).toContain(
			'<a href="https://example.com/bootcamp/luna.zip">Uncaptured download</a>'
		);
		expect( html ).toContain(
			'<a href="https://example.com/elsewhere/page?x=1#y">Uncaptured outside the subpath</a>'
		);
		expect( html ).toContain( '<a href="#top">Fragment</a>' );
		expect( html ).toContain( '<a href="mailto:hi@example.com">Mail</a>' );
		expect( html ).toContain( '<a href="tel:+15555550100">Call</a>' );
		expect( html ).toContain( '<a href="https://external.example/bootcamp/css">External</a>' );
		// A link to media the export localized keeps pointing at the local copy.
		expect( html ).toContain( '<a href="/media/zoom.png"><img src="/media/zoom.png"></a>' );
		expect( html ).not.toContain( 'href="/bootcamp' );
	} );

	it( 'resolves relative rendered Open Graph canonical URLs and rewrites their aliases', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/home", '<meta property="og:url" content="/"><h1>Home</h1><a href="https://example.com/docs/company">Company</a>' , { entry: { html: 'html/home.html' } } );
		capture.page( "https://example.com/docs/team", '<meta property="og:url" content="./company"><h1>Team</h1>' , { entry: { html: 'html/team.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		expect( JSON.parse( readFileSync( receiptPath, 'utf8' ) ).routes ).toEqual( [
			{ url: 'https://example.com/home', path: 'website/index.html' },
			{ url: 'https://example.com/docs/team', path: 'website/docs/team/index.html' },
		] );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="/docs/team/index.html"'
		);
	} );

	it( 'ignores malformed and unsupported canonical metadata while retaining different documents', () => {
		for ( const canonicalUrl of [ '', 'mailto:hello@example.com', 'https://[invalid' ] ) {
			const capture = exportFixture();
			const outputDir = capture.build();
			capture.directory( 'html' );
			capture.directory( 'screenshots' );
			capture.page( "https://example.com/", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/about", '<h1>About</h1>' , { entry: { html: 'html/about.html' } } );
		capture.page( "https://example.com/about/", '<h1>About us</h1>', { entry: { html: 'html/about-slash.html',  metadata: { openGraph: { 'og:url': canonicalUrl } } } } );
			const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
			const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
			expect(receipt.routes).toEqual([
				{url: 'https://example.com/', path: 'website/index.html'},
				{url: 'https://example.com/about', path: 'website/about/index.html'},
				{url: 'https://example.com/about/', path: 'website/about/index-2.html'},
			]);
			expect(receipt.duplicateRoutes).toEqual([]);
			expect(readFileSync(join(outputDir, 'website/about/index.html'), 'utf8')).toContain('<h1>About</h1>');
			expect(readFileSync(join(outputDir, 'website/about/index-2.html'), 'utf8')).toContain('<h1>About us</h1>');
		}
	} );

	it( 'prefers the exact source route over stale canonical metadata on another route', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<a href="https://example.com/">Home</a><h1>Exact home</h1>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/projects", '<meta property="og:url" content="https://example.com"><h1>Projects</h1>' , { entry: { html: 'html/projects.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/', path: 'website/index.html' },
			{ url: 'https://example.com/projects', path: 'website/projects/index.html' },
		] );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain(
			'href="/index.html"'
		);
	} );

	it( 'rebases only the entrypoint-proven canonical host when collapsing query renditions', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const sourceUrl = 'https://site.example.net/';
		const fixtures = [
			[ '', 'https://www.example.test/' ],
			[ 'shop', 'https://www.example.test/shop' ],
			[ 'shop?order=a', 'https://www.example.test/shop' ],
			[ 'shop?order=b', 'https://www.example.test/shop' ],
			[ 'about', 'https://unrelated.example.org/about' ],
		];
		const entries = Object.fromEntries( fixtures.map( ( [ route, canonical ], index ) => {
			const html = `html/${ index }.html`;
			capture.file( html, `<link rel="canonical" href="${ canonical }"><meta property="og:url" content="${ canonical }"><h1>Route ${ index }</h1>` );
			return [ new URL( route, sourceUrl ).href, { html } ];
		} ) );
		capture.manifest( { version: 1, entries } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl, platform: 'fake', summary: {}, failures: [],  routeScope: { origin: 'https://site.example.net', pathPrefixes: [ '/' ] },  } ), 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: sourceUrl, path: 'website/index.html' },
			{ url: `${ sourceUrl }shop`, path: 'website/shop/index.html' },
			{ url: `${ sourceUrl }about`, path: 'website/about/index.html' },
		] );
		expect( receipt.duplicateRoutes ).toEqual( [ 'a', 'b' ].map( order => ( {
			url: `${ sourceUrl }shop?order=${ order }`, canonicalUrl: `${ sourceUrl }shop`, path: 'website/shop/index.html',
		} ) ) );
		expect( readdirSync( join( outputDir, 'website', 'shop' ) ) ).toEqual( [ 'index.html' ] );
		expect( existsSync( join( outputDir, 'website', 'about', 'index.html' ) ) ).toBe( true );
		const probe = await probeCanonicalRouteAliases( {
			sourceUrl, urls: Object.keys( entries ),
			routeScope: { origin: 'https://site.example.net', pathPrefixes: [ '/' ] },
		}, { fetch: async url => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ),
			body: readFileSync( join( outputDir, entries[ url ].html ) ),
		} ) } );
		expect( probe.aliases ).toEqual( [ 'a', 'b' ].map( order => ( {
			url: `${ sourceUrl }shop?order=${ order }`, canonicalUrl: `${ sourceUrl }shop`,
		} ) ) );
	} );

	it( 'treats a link to an alias of a budget-omitted canonical as omitted, not missing', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const alias = 'https://example.com/collections/x/products/p';
		capture.page( 'https://example.com/', `<h1>Home</h1><a href="${ alias }">P</a>`, { entry: { html: 'html/homepage.html' } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [],
			canonicalAliases: [ { url: alias, canonicalUrl: 'https://example.com/products/p' } ],
			discoveryDiagnostics: [ { code: 'route_omitted_by_budget', url: 'https://example.com/products/p', reason: 'Outside the route budget of 1 routes' } ] } ), 'utf8' ) );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedAnchors.filter( ( row: { url: string } ) => row.url === alias ).map( ( row: { reason: string } ) => row.reason ) ).not.toContain( 'target route was not captured' );
		expect( receipt.complete ).not.toBe( false );
	} );

	it( 'keeps one route when an alternate address declares the claimed route as canonical', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<meta property="og:url" content="https://example.com/"><script type="application/ld+json">{"@type":"WebSite"}</script><h1>Home</h1><a href="https://example.com/about">About</a>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/index.html", '<meta property="og:url" content="https://example.com/"><script type="application/ld+json">{"@type":"Organization"}</script><h1>Home</h1>' , { entry: { html: 'html/index.html.html' } } );
		capture.page( "https://example.com/about", '<h1>About</h1><a href="https://example.com/index.html">Home</a>' , { entry: { html: 'html/about.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/', path: 'website/index.html' },
			{ url: 'https://example.com/about', path: 'website/about/index.html' },
		] );
		expect( receipt.duplicateRoutes ).toEqual( [
			{
				url: 'https://example.com/index.html',
				canonicalUrl: 'https://example.com/',
				path: 'website/index.html',
			},
		] );
		expect( existsSync( join( outputDir, 'website', '_redirects' ) ) ).toBe( false );
		const homepage = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( homepage.html() ).toContain( '<h1>Home</h1>' );
		expect( homepage( 'script[type="application/ld+json"]' ) ).toHaveLength( 2 );
		expect( homepage( 'script[type="application/ld+json"]' ).map( ( _, script ) => JSON.parse( homepage( script ).text() )[ '@type' ] ).get() ).toEqual( [ 'WebSite', 'Organization' ] );
		expect( readFileSync( join( outputDir, 'website', 'about', 'index.html' ), 'utf8' ) ).toContain(
			'href="/index.html"'
		);
	} );

	it.each( [
		{ directory: '/', explicitSource: false, reversed: false, reservedDirectory: false },
		{ directory: '/', explicitSource: false, reversed: true, reservedDirectory: false },
		{ directory: '/', explicitSource: true, reversed: false, reservedDirectory: false },
		{ directory: '/', explicitSource: true, reversed: true, reservedDirectory: false },
		{ directory: '/docs/', explicitSource: false, reversed: true, reservedDirectory: false },
		{ directory: '/', explicitSource: false, reversed: true, reservedDirectory: true },
	] )( 'preserves distinct default-document captures: %j', ( { directory, explicitSource, reversed, reservedDirectory } ) => {
		const capture = exportFixture();
		const outputDir = capture.build();
		for ( const dir of [ 'html', 'screenshots' ] ) capture.directory( dir );
		const directoryUrl = `https://example.com${ directory }`;
		const documentUrl = `${ directoryUrl }index.html`;
		const reservedRoute = reservedDirectory ? 'index-2.html/child' : 'index-2.html';
		const reservedPath = reservedDirectory ? 'index-2.html/child/index.html' : 'index-2.html';
		const links = `<a href="${ directory }#directory">Directory</a><a href="${ documentUrl }?from=nav#document">Document</a><a href="${ directoryUrl }${ reservedRoute }#reserved">Reserved</a>`;
		const menu = '<button id="menu" aria-haspopup="dialog">Menu</button>';
		const dialogHtml = `<nav><a href="index.html?from=menu#document">Document</a><a href="${ directory }#directory">Directory</a></nav>`;
		const interactions = ( sourceUrl: string ) => ( {
			schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl,
			viewport: { width: 1440, height: 900 }, capturedAt: '2026-09-21T00:00:00Z',
			states: [ {
				status: 'captured',
				trigger: { selector: '#menu', tag: 'button', id: 'menu', ariaHaspopup: 'dialog', dataBindings: {} },
				dialog: { selector: '#menu-dialog', tag: 'nav', ariaModal: true, html: dialogHtml, htmlBytes: Buffer.byteLength( dialogHtml ), htmlTruncated: false },
			} ],
		} );
		capture.file( join( 'html', 'directory.html' ), `<h1 id="directory">Directory content</h1>${ links }${ menu }` );
		capture.file( join( 'html', 'document.html' ), `<h1 id="document">Different document content</h1>${ links }${ menu }<img src="https://example.com/missing.jpg">` );
		capture.file( join( 'html', 'reserved.html' ), `<h1 id="reserved">Reserved filename</h1>${ links }` );
		const entries = [
			[ directoryUrl, { html: 'html/directory.html', interactions: interactions( directoryUrl ) } ],
			[ documentUrl, { html: 'html/document.html', interactions: interactions( documentUrl ) } ],
			[ `${ directoryUrl }${ reservedRoute }`, { html: 'html/reserved.html' } ],
		];
		if ( reversed ) entries.reverse();
		capture.manifest( { version: 1, entries: Object.fromEntries( entries ) } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl: explicitSource ? documentUrl : directoryUrl, platform: 'generic', summary: {}, failures: [],  } ), 'utf8' ) );
		const directoryPath = explicitSource ? 'index-3.html' : 'index.html';
		const documentPath = explicitSource ? 'index.html' : 'index-3.html';
		expect( receipt.routes ).toHaveLength( 3 );
		expect( receipt.duplicateRoutes ).toEqual( [] );
		expect( Object.fromEntries( receipt.routes.map( ( route: { url: string; path: string } ) => [ route.url, route.path ] ) ) ).toEqual( {
			[ directoryUrl ]: `website/${ directoryPath }`,
			[ documentUrl ]: `website/${ documentPath }`,
			[ `${ directoryUrl }${ reservedRoute }` ]: `website/${ reservedPath }`,
		} );
		expect( receipt.entrypoint ).toBe( 'website/index.html' );
		for ( const file of [ 'index.html', reservedPath, 'index-3.html' ] ) {
			const $ = cheerio.load( readFileSync( join( outputDir, 'website', file ), 'utf8' ) );
			expect( $( 'a' ).not( '.data-blocks-engine-capture-dialog a' ).map( ( _, link ) => $( link ).attr( 'href' ) ).get() ).toEqual( [
				`/${ directoryPath }#directory`, `${ documentUrl }?from=nav#document`, `/${ reservedPath }#reserved`,
			] );
			if ( file !== reservedPath ) {
				expect( $( '.data-blocks-engine-capture-dialog a' ).map( ( _, link ) => $( link ).attr( 'href' ) ).get() ).toEqual( [
					`${ documentUrl }?from=menu#document`, `/${ directoryPath }#directory`,
				] );
			}
		}
		expect( readFileSync( join( outputDir, 'website', directoryPath ), 'utf8' ) ).toContain( 'Directory content' );
		expect( readFileSync( join( outputDir, 'website', documentPath ), 'utf8' ) ).toContain( 'Different document content' );
		const evidence = JSON.parse( readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ) );
		expect( evidence.assets[ 0 ].references[ 0 ].path ).toBe( `website/${ documentPath }` );
	} );

	it.each( [ 'https:', 'http:' ] )( 'resolves a server redirect to a captured %s target instead of failing it', ( protocol ) => {
		const target = `${ protocol }//example.com/new`;
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), `<h1>Home</h1><a href="/old">Old</a><a href="${ target }">New</a>` );
		capture.file( join( 'html', 'new.html' ), '<h1>New</h1>' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/old': { redirectedTo: target },  [ target ]: { html: 'html/new.html' },  'https://example.com/gone': { redirectedTo: 'https://example.com/missing' },  },  } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } ), 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [
			'https://example.com/',
			target,
		] );
		expect( receipt.duplicateRoutes ).toEqual( [ {
			url: 'https://example.com/old',
			canonicalUrl: target,
			path: 'website/new/index.html',
		} ] );
		expect( receipt.discoveryDiagnostics ).toEqual( [ {
			code: 'route_capture_failed',
			url: 'https://example.com/gone',
			reason: 'redirects to https://example.com/missing, which was not captured',
		} ] );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'a' ).map( ( _, link ) => $( link ).attr( 'href' ) ).get() ).toEqual( [
			'/new/index.html',
			'/new/index.html',
		] );
		expect( readFileSync( join( outputDir, 'website', '_redirects' ), 'utf8' ) ).toBe(
			'/old  /new/index.html  301\n'
		);
		expect( existsSync( join( outputDir, 'website', 'old' ) ) ).toBe( false );
	} );

	it( 'rewrites a scheme variant link to the page captured on the capture origin', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<h1>Home</h1><a href="http://example.com/about.html#team">About</a>' , { entry: { html: 'html/home.html' } } );
		capture.page( "https://example.com/about.html", '<h1>About</h1>' , { entry: { html: 'html/about.html' } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics ?? [] ).toEqual( [] );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'a' ).attr( 'href' ) ).toBe( `/${ receipt.routes.find( ( route: { url: string } ) => route.url === 'https://example.com/about.html' ).path.replace( /^website\//, '' ) }#team` );
	} );

	it( 'accepts a proven unscheduled external redirect but keeps genuinely missing HTML blocking', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1><a href="/unscheduled">External</a><a href="/absent">Absent</a><a href="/missing-html">Missing</a>' );
		capture.manifest( { version: 1, entries: {  'https://example.com/': { html: 'html/home.html' },  'https://example.com/unscheduled': { externalRedirect: true },  'https://example.com/absent': { sourceAbsentStatus: 404 },  } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],  } ), 'utf8' ) );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedAnchors ).toEqual( [
			{ sourceUrl: 'https://example.com/', url: 'https://example.com/absent', reason: 'target route is absent at source' },
			{ sourceUrl: 'https://example.com/', url: 'https://example.com/missing-html', reason: 'target route was not captured' },
		] );
		expect( receipt.summary.complete ).toBe( false );
		expect( receipt.discoveryDiagnostics ).toEqual( [
			{ code: 'route_external_redirect', url: 'https://example.com/unscheduled', reason: 'source initial-document redirect to an external origin (destination not fetched)' },
			{ code: 'route_not_found', url: 'https://example.com/absent', reason: 'HTTP 404' },
		] );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'a' ).first().attr( 'href' ) ).toBe( 'https://example.com/unscheduled' );
		expect( JSON.stringify( receipt ) ).not.toContain( 'destination.example' );
	} );

	it( 'keeps an address the page prints when its link points to the saved file', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const address = 'https://files.example.org/guides/report.pdf';
		capture.file( join( 'html', 'home.html' ), `<style>.a > .b{background:url(${ address })}</style><p>Read at 5 > 4: <a href="${ address }">${ address }</a> or ${ address }.</p>` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/home.html' } } } );
		const media = MediaStubStore.load( outputDir );
		capture.media( address, 'media/report.pdf', '%PDF-1.4', media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( 'a' ).attr( 'href' ) ).toBe( '/media/report.pdf' );
		expect( $( 'style' ).text() ).toContain( 'url(/media/report.pdf)' );
		expect( $( 'p' ).text() ).toBe( `Read at 5 > 4: ${ address } or ${ address }.` );
	} );

	it( 'does not count links to non-document resources as uncaptured routes (#2159)', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'home.html' ), '<h1>Home</h1><a href="/files/report.pdf">Report</a><a href="/files/scan.jpg">Scan</a><a href="/missing-html">Missing</a>' );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/home.html' } } } );
		// Downloaded as media, but too large to ship in the portable website.
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/files/report.pdf', 'media/report.pdf', `%PDF-1.4 ${ 'x'.repeat( 4096 ) }`, media );
		media.flush();
		// Discovery classified the image link as a non-document resource.
		capture.json( 'linked-page-coverage.json', { limits: { maxPages: 256, maxDepth: 8, timeoutMs: 1_800_000 }, requiredUrls: [ 'https://example.com/' ], scheduled: 1, diagnostics: [
			{ code: 'non_document_url', url: 'https://example.com/files/scan.jpg', reason: 'URL identifies a non-document resource' },
		] } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [], limits: { maxFileBytes: 2048 } } ), 'utf8' ) );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.unresolvedAnchors ).toEqual( [
			{ sourceUrl: 'https://example.com/', url: 'https://example.com/missing-html', reason: 'target route was not captured' },
		] );
		expect( receipt.summary.complete ).toBe( false );
	} );

	it( 'records an html alias of a directory route in website/_redirects', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), '<h1>Home</h1><a href="/blog.html">Blog</a>' );
		capture.file( join( 'html', 'blog.html' ), '<h1>Blog</h1>' );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/blog.html': { redirectedTo: 'https://example.com/blog' },  'https://example.com/blog': { html: 'html/blog.html' },  },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		expect( existsSync( join( outputDir, 'website', 'blog.html' ) ) ).toBe( false );
		expect( existsSync( join( outputDir, 'website', 'blog', 'index.html' ) ) ).toBe( true );
		expect( readFileSync( join( outputDir, 'website', '_redirects' ), 'utf8' ) ).toBe(
			'/blog.html  /blog/index.html  301\n'
		);
	} );

	it( 'pairs a query-bearing entry URL with its default-document capture by normalized URL, deduping identical content', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/?token=abc", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/index.html", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/?token=abc',  platform: 'generic',  summary: {},  failures: [],  } ), 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/?token=abc', path: 'website/index.html' },
		] );
		expect( receipt.duplicateRoutes ).toEqual( [ {
			url: 'https://example.com/index.html',
			canonicalUrl: 'https://example.com/?token=abc',
			path: 'website/index.html',
		} ] );
		expect( existsSync( join( outputDir, 'website', 'index-2.html' ) ) ).toBe( false );
	} );

	it( 'pairs a fragment-bearing entry URL with its default-document capture the same way', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/#top", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/index.html", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/#top',  platform: 'generic',  summary: {},  failures: [],  } ), 'utf8' ) );
		expect( receipt.routes ).toEqual( [
			{ url: 'https://example.com/#top', path: 'website/index.html' },
		] );
		expect( receipt.duplicateRoutes ).toEqual( [ {
			url: 'https://example.com/index.html',
			canonicalUrl: 'https://example.com/#top',
			path: 'website/index.html',
		} ] );
	} );

	it( 'keeps a query-bearing entry URL and its default-document capture distinct when their content differs', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/?token=abc", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/index.html", '<h1>A different default document</h1>' , { entry: { html: 'html/homepage-index.html' } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/?token=abc',  platform: 'generic',  summary: {},  failures: [],  } ), 'utf8' ) );
		expect( receipt.duplicateRoutes ).toEqual( [] );
		expect(
			Object.fromEntries( receipt.routes.map( ( route: { url: string; path: string } ) => [ route.url, route.path ] ) )
		).toEqual( {
			'https://example.com/?token=abc': 'website/index.html',
			'https://example.com/index.html': 'website/index-2.html',
		} );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( 'Home' );
		expect( readFileSync( join( outputDir, 'website', 'index-2.html' ), 'utf8' ) ).toContain(
			'A different default document'
		);
	} );

	it( 'rewrites a literal canonical link that names a captured route to its local path', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<link rel="canonical" href="https://example.com/"><h1>Home</h1><a href="https://example.com/about">About</a>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/about", '<link rel="canonical" href="https://example.com/about"><h1>About</h1>' , { entry: { html: 'html/about.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com',  platform: 'fake',  summary: {},  failures: [],  } );
		const homepage = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const about = readFileSync( join( outputDir, 'website', 'about', 'index.html' ), 'utf8' );
		expect( homepage ).toContain( 'rel="canonical" href="/index.html"' );
		expect( about ).toContain( 'rel="canonical" href="/about/index.html"' );
		expect( homepage ).not.toContain( 'example.com' );
		expect( about ).not.toContain( 'example.com' );
	} );

	it( 'drops a site builder default icon from the exported head but keeps an owner-uploaded icon', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources' ] } );
		const outputDir = capture.build();
		const custom = 'https://static.wixstatic.com/media/c168cb_c777%7Emv2.png/v1/fill/w_192%2Ch_192/c168cb_c777%7Emv2.png';
		capture.file( 'html/homepage.html', '<html><head><link rel="icon" sizes="192x192" href="https://www.wix.com/favicon.ico" type="image/x-icon"><link rel="shortcut icon" href="https://www.wix.com/favicon.ico" type="image/x-icon"><link rel="apple-touch-icon" href="https://www.wix.com/favicon.ico" type="image/x-icon"><!-- <link rel="mask-icon" href="https://www.wix.com/favicon.ico"> -->' +
			`<link rel="icon" href="https://static.parastorage.com/client/pfavico.ico"><link rel="apple-touch-icon" href="${ custom }"></head><body><h1>Home</h1></body></html>` );
		// The mobile document can lack an icon the desktop one has; neither may leak through assembly.
		capture.directory( 'html-mobile' );
		capture.file( 'html-mobile/homepage.html', `<html><head><link rel="icon" href="https://www.wix.com/favicon.ico"><link rel="apple-touch-icon" href="${ custom }"></head><body><h1>Home</h1></body></html>` );
		capture.file( 'resources/wix-favicon.ico', 'wix' );
		capture.file( 'resources/owner.png', 'owner' );
		capture.json( 'resources/manifest.json', {  version: 1,  resources: {  'https://www.wix.com/favicon.ico': { path: 'resources/wix-favicon.ico', contentType: 'image/x-icon' },  [ custom ]: { path: 'resources/owner.png', contentType: 'image/png' },  },  failures: [],  } );
		capture.manifest( {  version: 1,  entries: { 'https://ellenbauer37.wixsite.com/my-site-2': { html: 'html/homepage.html' } },  } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://ellenbauer37.wixsite.com/my-site-2',  platform: 'wix', summary: {}, failures: [],  } ), 'utf8' ) );
		const html = readFileSync( join( outputDir, receipt.entrypoint ), 'utf8' );
		const document = cheerio.load( html );
		expect( html ).not.toMatch( /wix\.com\/favicon\.ico|pfavico/ );
		expect( document( 'link[rel="icon"], link[rel="shortcut icon"]' ) ).toHaveLength( 0 );
		expect( existsSync( join( outputDir, 'website', 'external' ) ) ).toBe( false );
		const owner = document( 'link[rel="apple-touch-icon"]' );
		expect( owner ).toHaveLength( 1 );
		expect( owner.attr( 'href' ) ).toMatch( /^\// );
		expect( readFileSync( join( outputDir, 'website', owner.attr( 'href' )!.slice( 1 ) ), 'utf8' ) ).toBe( 'owner' );
	} );

	it( 'preserves captured and uncaptured document relations when their documents move', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources' ] } );
		const outputDir = capture.build();
		capture.file( 'resources/theme.css', 'body{color:navy}' );
		capture.file( 'resources/favicon.ico', 'icon' );
		capture.json( 'resources/manifest.json', {  version: 1,  resources: {  'https://example.com/archive/gallery/theme.css': { path: 'resources/theme.css', contentType: 'text/css' },  'https://example.com/archive/gallery/favicon.ico': { path: 'resources/favicon.ico', contentType: 'image/x-icon' },  },  failures: [],  } );
		capture.page( "https://example.com/archive/gallery/index.html", '<html><head><link rel="NEXT" href="page-2.html#photos"><link rel="prev" href="../older/index.html"><link rel="alternate search" href="feed.xml"><link rel="canonical" href="index.html"><link rel="alternate stylesheet" href="theme.css"><link rel="icon" href="favicon.ico"></head><body><h1>Gallery</h1></body></html>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/archive/gallery/page-2.html", '<h1 id="photos">More photos</h1>' , { entry: { html: 'html/next.html' } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/archive/gallery/index.html',  platform: 'generic', summary: {}, failures: [],  } ), 'utf8' ) );
		const document = cheerio.load( readFileSync( join( outputDir, receipt.entrypoint ), 'utf8' ) );
		const nextRoute = receipt.routes.find( ( route: { url: string } ) => route.url.endsWith( '/page-2.html' ) );
		expect( document( 'link[rel="NEXT"]' ).attr( 'href' ) ).toBe( `/${ nextRoute.path.replace( /^website\//, '' ) }#photos` );
		expect( document( 'link[rel="prev"]' ).attr( 'href' ) ).toBe( 'https://example.com/archive/older/index.html' );
		expect( document( 'link[rel="alternate search"]' ).attr( 'href' ) ).toBe( 'https://example.com/archive/gallery/feed.xml' );
		expect( document( 'link[rel="canonical"]' ).attr( 'href' ) ).toBe( `/${ receipt.entrypoint.replace( /^website\//, '' ) }` );
		for ( const relation of [ 'alternate stylesheet', 'icon' ] ) {
			const href = document( `link[rel="${ relation }"]` ).attr( 'href' )!;
			expect( href ).toMatch( /^\// );
			expect( existsSync( join( outputDir, 'website', href.slice( 1 ) ) ) ).toBe( true );
		}
	} );

	it( 'retains independent slash documents without inferring a canonical alias', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<h1>Home</h1>' , { entry: { html: 'html/homepage.html' } } );
		capture.page( "https://example.com/about", '<h1>About</h1>' , { entry: { html: 'html/about.html' } } );
		capture.page( "https://example.com/about/", '<h1>About us</h1>' , { entry: { html: 'html/about-slash.html' } } );
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
		expect(receipt.routes).toEqual([
			{url: 'https://example.com/', path: 'website/index.html'},
			{url: 'https://example.com/about', path: 'website/about/index.html'},
			{url: 'https://example.com/about/', path: 'website/about/index-2.html'},
		]);
		expect(receipt.duplicateRoutes).toEqual([]);
		expect(readFileSync(join(outputDir, 'website/about/index.html'), 'utf8')).toContain('<h1>About</h1>');
		expect(readFileSync(join(outputDir, 'website/about/index-2.html'), 'utf8')).toContain('<h1>About us</h1>');
	} );

	it( 'localizes external lazy, responsive, preload, icon, and recursive CSS render dependencies', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/cdn/css', 'resources/cdn/media' ] } );
		const outputDir = capture.build();
		const resources: Record< string, { path: string; contentType: string } > = {};
		const add = ( url: string, path: string, contentType: string, content: string ) => {
			capture.file( join( 'resources', path ), content );
			resources[ url ] = { path: `resources/${ path }`, contentType };
		};
		add(
			'https://cdn.example/site.css',
			'cdn/css/site.css',
			'@text/css'.slice( 1 ),
			'@import "nested.css";.hero{background:url("../media/background.jpg")}'
		);
		add(
			'https://cdn.example/nested.css',
			'cdn/css/nested.css',
			'text/css',
			'@font-face{src:url("../media/font.woff2")}'
		);
		for ( const [ name, type ] of [
			[ 'lazy.jpg', 'image/jpeg' ],
			[ 'lazy-1.jpg', 'image/jpeg' ],
			[ 'lazy-2.jpg', 'image/jpeg' ],
			[ 'picture.jpg', 'image/jpeg' ],
			[ 'fallback.jpg', 'image/jpeg' ],
			[ 'background.jpg', 'image/jpeg' ],
			[ 'favicon.ico', 'image/x-icon' ],
			[ 'font.woff2', 'font/woff2' ],
			[ 'preload.jpg', 'image/jpeg' ],
		] as const )
			add( `https://cdn.example/${ name }`, `cdn/media/${ name }`, type, name );
		capture.json( join( 'resources', 'manifest.json' ), { version: 1, resources, failures: [] } );
		capture.page( "https://example.com/", '<html><head><link rel="canonical" href="https://example.com/canonical"><meta property="og:image" content="https://cdn.example/social.jpg"><link rel="icon" href="https://cdn.example/favicon.ico"><link rel="preload" as="font" href="https://cdn.example/font.woff2"><link rel="preload" as="image" href="https://cdn.example/preload.jpg"><link rel="stylesheet" href="https://cdn.example/site.css"><style>.missing{background:url("https://cdn.example/missing.jpg")}</style></head><body><img loading="lazy" src="https://cdn.example/lazy.jpg" srcset="https://cdn.example/lazy-1.jpg 1x, https://cdn.example/lazy-2.jpg 2x"><picture><source srcset="https://cdn.example/picture.jpg 1x"><img src="https://cdn.example/fallback.jpg"></picture></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const css = readFileSync( join( outputDir, 'website', 'cdn', 'css', 'site.css' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( html ).toContain( 'href="https://example.com/canonical"' );
		expect( html ).toContain( 'content="https://cdn.example/social.jpg"' );
		expect( html ).not.toMatch(
			/https:\/\/cdn\.example\/(?:lazy|picture|fallback|favicon|font|preload|site|missing)/
		);
		expect( html ).toContain( 'about:blank' );
		expect( css ).not.toContain( 'https://cdn.example' );
		expect( diagnostics.unresolvedDependencies ).toContainEqual(
			expect.objectContaining( { url: 'https://cdn.example/missing.jpg' } )
		);
	} );

	it( 'localizes compact cross-origin CSS imports and nested font faces with their media and stylesheet bases', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/css', 'resources/fonts' ] } );
		const outputDir = capture.build();
		const sourceCss = 'https://example.com/assets/site.css';
		const importedCss = 'https://styles.example.net/css/theme.css';
		const nestedCss = 'https://styles.example.net/css/nested/face.css';
		const font = 'https://styles.example.net/css/fonts/serif.woff2';
		capture.file( 'html/homepage.html', `<html><head><link rel="stylesheet" href="${ sourceCss }"></head><body><main>Typography</main></body></html>` );
		capture.file( 'resources/css/site.css', `@import"${ importedCss }" screen;main{font-family:"Portable Serif",serif}` );
		capture.file( 'resources/css/theme.css', '@import url("nested/face.css") screen and (min-width: 768px);' );
		capture.file( 'resources/css/face.css', '@font-face{font-family:"Portable Serif";src:url("../fonts/serif.woff2") format("woff2");font-weight:400}main{font-family:"Portable Serif",serif}' );
		capture.file( 'resources/fonts/serif.woff2', 'font-bytes' );
		capture.json( 'resources/manifest.json', {  version: 1, resources: {  [ sourceCss ]: { path: 'resources/css/site.css', contentType: 'text/css' },  [ importedCss ]: { path: 'resources/css/theme.css', contentType: 'text/css' },  [ nestedCss ]: { path: 'resources/css/face.css', contentType: 'text/css' },  [ font ]: { path: 'resources/fonts/serif.woff2', contentType: 'font/woff2' },  }, failures: [],  } );
		capture.manifest( {  version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		expect( readFileSync( join( website, 'css/site.css' ), 'utf8' ) )
			.toContain( '@import"/css/theme.css" screen;' );
		const theme = readFileSync( join( website, 'css/theme.css' ), 'utf8' );
		expect( theme ).toContain( '@import url("/css/face.css")' );
		expect( theme ).toContain( 'screen and (min-width: 768px)' );
		const face = readFileSync( join( website, 'css/face.css' ), 'utf8' );
		expect( face ).toContain( 'font-family:"Portable Serif"' );
		expect( face ).toContain( 'url("/fonts/serif.woff2")' );
		expect( readFileSync( join( website, 'fonts/serif.woff2' ), 'utf8' ) ).toBe( 'font-bytes' );
		expect( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) ).not.toContain( 'referenced same-origin dependency was not captured' );
		const server = await startStaticServer( website );
		let browser: BrowserContext | undefined;
		try {
			browser = await browserContext();
			for ( const width of [ 390, 768, 1440 ] ) {
				const page = await browser.newPage();
				await page.setViewportSize( { width, height: 800 } );
				const external: string[] = [];
				const localFonts: string[] = [];
				page.on( 'request', ( request ) => {
					if ( new URL( request.url() ).origin !== new URL( server.url ).origin ) external.push( request.url() );
					if ( request.url().endsWith( '/fonts/serif.woff2' ) ) localFonts.push( request.url() );
				} );
				await page.goto( server.url );
				await page.evaluate( () => document.fonts.ready );
				expect( await page.locator( 'main' ).evaluate( ( element ) => getComputedStyle( element ).fontFamily ) )
					.toContain( 'Portable Serif' );
				expect( external ).toEqual( [] );
				if ( width >= 768 ) expect( localFonts ).toContain( `${ server.url }/fonts/serif.woff2` );
				else expect( localFonts ).toEqual( [] );
				await page.close();
			}
		} finally {
			await browser?.close();
			await server.close();
		}
	} );

	it( 'omits failed @font-face src sentinels so captured woff and ttf can load', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/css', 'resources/fonts' ] } );
		const outputDir = capture.build();
		const cssUrl = 'https://cdn.example/css/site.css';
		const eotUrl = 'https://cdn.example/fonts/icon.eot';
		const woffUrl = 'https://cdn.example/fonts/icon.woff';
		const ttfUrl = 'https://cdn.example/fonts/icon.ttf';
		const missingBackground = 'https://cdn.example/images/missing.jpg';
		capture.file( join( 'html', 'homepage.html' ), `<html><head><link rel="stylesheet" href="${ cssUrl }"></head><body><span class="icon"></span></body></html>` );
		capture.file( join( 'resources', 'css', 'site.css' ), `@font-face{font-family:"icon";src:url("${ eotUrl }");src:url("${ eotUrl }?#iefix") format("embedded-opentype"),url("${ woffUrl }") format("woff"),url("${ ttfUrl }") format("truetype")}.hero{background:url("${ missingBackground }")}` );
		capture.file( join( 'resources', 'fonts', 'icon.woff' ), 'woff' );
		capture.file( join( 'resources', 'fonts', 'icon.ttf' ), 'ttf' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  [ cssUrl ]: { path: 'resources/css/site.css', contentType: 'text/css' },  [ woffUrl ]: { path: 'resources/fonts/icon.woff', contentType: 'font/woff' },  [ ttfUrl ]: { path: 'resources/fonts/icon.ttf', contentType: 'font/ttf' },  },  failures: [  {  url: eotUrl,  error: 'render dependency has unsupported content type application/vnd.ms-fontobject',  },  ],  } );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const css = readFileSync( join( outputDir, 'website', 'css', 'site.css' ), 'utf8' );
		expect( css ).not.toMatch( /@font-face\{[^}]*data:application\/octet-stream;base64,/ );
		expect( css ).toContain( 'url("/fonts/icon.woff") format("woff")' );
		expect( css ).toContain( 'url("/fonts/icon.ttf") format("truetype")' );
		expect( css ).not.toContain( 'embedded-opentype' );
		expect( css ).not.toContain( '.eot' );
		expect( css ).toContain( '.hero{background:url("about:blank")}' );
		expect( readFileSync( join( outputDir, 'website', 'fonts', 'icon.woff' ), 'utf8' ) ).toBe( 'woff' );
		expect( readFileSync( join( outputDir, 'website', 'fonts', 'icon.ttf' ), 'utf8' ) ).toBe( 'ttf' );
	} );

	it( 'exports query-based WOFF2 bytes served as text/html as an exact font file', () => {
		const capture = exportFixture();
		const outputDir = capture.build();
		const fontDir = 'resources/external/0123456789abcdef/l';
		for ( const path of [ 'html', 'screenshots', 'resources/css', fontDir ] )
			capture.directory( path );
		const cssUrl = 'https://example.com/assets/site.css';
		const fontUrl = 'https://fonts.example.net/l/font?kit=abc123&skey=def456&v=v1';
		// WOFF2 signature followed by bytes that are not valid UTF-8, so any text
		// decoding or HTML serialization changes the file.
		const fontBytes = Buffer.concat( [ Buffer.from( 'wOF2' ), Buffer.from( [ 0, 1, 0, 0, 0x80, 0xff, 0xfe, 0xc3, 0x28 ] ) ] );
		const sha256 = ( bytes: Buffer ) => createHash( 'sha256' ).update( bytes ).digest( 'hex' );
		capture.file( 'html/homepage.html', `<html><head><link rel="stylesheet" href="${ cssUrl }"></head><body><main>Typography</main></body></html>` );
		capture.file( 'resources/css/site.css', `@font-face{font-family:"Kit Sans";src:url("${ fontUrl }") format("woff2")}main{font-family:"Kit Sans",sans-serif}` );
		capture.file( join( fontDir, 'font-0123456789ab' ), fontBytes );
		capture.json( 'resources/manifest.json', {  version: 1, resources: {  [ cssUrl ]: { path: 'resources/css/site.css', contentType: 'text/css' },  [ fontUrl ]: { path: `${ fontDir }/font-0123456789ab`, contentType: 'text/html; charset=utf-8' },
			}, failures: [],
		} );
		capture.manifest( {  version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const website = join( outputDir, 'website' );
		const fontPath = 'external/0123456789abcdef/l/font-0123456789ab';
		expect( existsSync( join( website, `${ fontPath }.html` ) ) ).toBe( false );
		const exported = readFileSync( join( website, `${ fontPath }.woff2` ) );
		expect( exported ).toEqual( fontBytes );
		expect( sha256( exported ) ).toBe( sha256( fontBytes ) );
		expect( readFileSync( join( website, 'css/site.css' ), 'utf8' ) )
			.toContain( `url("/${ fontPath }.woff2") format("woff2")` );
	} );

	it( 'sizes a chained crop and fill rendition by the image it delivers', () => {
		const capture = exportFixture( { directories: [ 'html', 'media' ] } );
		const outputDir = capture.build();
		const image = 'https://static.wixstatic.com/media/card~mv2.jpg/v1/crop/x_0,y_438,w_2250,h_2240/fill/w_392,h_472,q_80/card.jpg';
		capture.page( 'https://example.com/', `<main><img src="${ image }" alt="Card"></main>` );
		capture.media( image, 'media/card.jpg', Buffer.from( 'card bytes' ) );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'wix', summary: {}, failures: [] } );
		expect( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) ).toContain( '<img src="/media/card.jpg"' );
	} );

	it( 'preserves downloaded backgrounds with HTML-escaped CDN queries in the portable page', () => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const sourceUrl = 'https://images.builderservices.io/s/cdn/v1.0/i/m?url=https%3A%2F%2Fstorage.googleapis.com%2Fproduction-ipower-v1-0-7%2F477%2F530477%2F36o4dN0U%2F7476a6728a1b4e788fcaf0dd3f1610a8&methods=resize%2C2000%2C5000';
		const mobileUrl = 'https://cdn.example/image?url=https%3A%2F%2Fimages.example%2Fphoto%2520one.jpg%3Fa%3D1%26b%3D2&width=600&format=webp';
		capture.file( join( 'html', 'homepage.html' ), `<html><body>${ readFileSync( fileURLToPath( new URL( '../../test/fixtures/clearlake-css-background.html', import.meta.url ) ), 'utf8' ) }</body></html>` );
		capture.file( join( 'html-mobile', 'homepage.html' ), '<html><body><main><div class="mobile-background" style="background-image:url(&quot;https://cdn.example/image?url=https%3A%2F%2Fimages.example%2Fphoto%2520one.jpg%3Fa%3D1%26b%3D2&amp;width=600&amp;format=webp&quot;)">Mobile</div><div class="missing-background" style="background:url(https://cdn.example/missing.jpg?width=600&amp;format=webp)">Missing</div></main></body></html>' );
		const media = MediaStubStore.load( outputDir );
		capture.media( sourceUrl, 'media/background.jpg', 'desktop-image' , media );
		capture.media( mobileUrl, 'media/background-mobile.webp', 'mobile-image' , media );
		media.save();
		capture.manifest( { version: 1, entries: { 'https://example.com/': { slug: 'homepage', html: 'html/homepage.html' } } } );
		const receiptPath = exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [],  } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		expect( $( '.kv-background-inner' ).attr( 'style' ) ).toContain( "background-image: url('/media/background.jpg')" );
		expect( $( '.kv-background-inner' ).attr( 'style' ) ).not.toContain( 'data:' );
		expect( $( '.mobile-background' ).attr( 'style' ) ).toBe( 'background-image:url("/media/background-mobile.webp")' );
		expect( $( '.missing-background' ).attr( 'style' ) ).toBe( 'background:url(about:blank)' );
		expect( readFileSync( join( outputDir, 'website', 'media', 'background.jpg' ), 'utf8' ) ).toBe( 'desktop-image' );
		expect( readFileSync( join( outputDir, 'website', 'media', 'background-mobile.webp' ), 'utf8' ) ).toBe( 'mobile-image' );
		expect( JSON.parse( readFileSync( receiptPath, 'utf8' ) ).assets ).toEqual( expect.arrayContaining( [
			{ sourceUrl, source_url: sourceUrl, path: 'website/media/background.jpg' },
			{ sourceUrl: mobileUrl, source_url: mobileUrl, path: 'website/media/background-mobile.webp' },
		] ) );
	} );

	it( 'localizes downloaded media and browser resources before hoisting shared CSS', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media', 'resources/cdn' ] } );
		const outputDir = capture.build();
		const style = '<style>.hero{background:url("https://cdn.example/photo.jpg?width=600&format=webp")}.icon{background:url("https://cdn.example/icon.svg")}</style>';
		capture.file( join( 'html', 'homepage.html' ), `<html><head>${ style }</head><body><main class="hero">Home</main></body></html>` );
		capture.file( join( 'html', 'about.html' ), `<html><head>${ style }</head><body><main class="hero">About</main></body></html>` );
		capture.file( join( 'resources', 'cdn', 'icon.svg' ), '<svg></svg>' );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://cdn.example/photo.jpg?width=600&format=webp', 'media/photo.webp', 'photo' , media );
		media.save();
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1, resources: { 'https://cdn.example/icon.svg': { path: 'resources/cdn/icon.svg', contentType: 'image/svg+xml' } }, failures: [],  } );
		capture.manifest( {  version: 1, entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const homepage = cheerio.load( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) );
		const about = cheerio.load( readFileSync( join( outputDir, 'website', 'about', 'index.html' ), 'utf8' ) );
		const stylesheet = homepage( 'link[rel="stylesheet"]' ).attr( 'href' )!;
		expect( stylesheet ).toMatch( /^\/assets\/css\/capture-.*\.css$/ );
		expect( about( 'link[rel="stylesheet"]' ).attr( 'href' ) ).toBe( stylesheet );
		expect( readFileSync( join( outputDir, 'website', stylesheet ), 'utf8' ) ).toBe(
			'.hero{background:url("/media/photo.webp")}.icon{background:url("/cdn/icon.svg")}'
		);
	} );

	it.each( [
		{
			name: 'preserves a localized media URL inside a captured stylesheet',
			mediaStatus: 'success' as const,
			browserResource: true,
			expectedUrl: '/media/background.jpg',
		},
		{
			name: 'uses a captured browser image in CSS when the media download failed',
			mediaStatus: 'failure' as const,
			browserResource: true,
			expectedUrl: '/images/background.jpg',
		},
		{
			name: 'blanks CSS media when both download and browser capture failed',
			mediaStatus: 'failure' as const,
			browserResource: false,
			expectedUrl: 'about:blank',
		},
	] )( '$name', ( { mediaStatus, browserResource, expectedUrl } ) => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media', 'resources/css', 'resources/images' ] } );
		const outputDir = capture.build();
		const imageUrl = 'https://example.com/images/background.jpg';
		capture.file( join( 'html', 'homepage.html' ), `<html><head><link rel="stylesheet" href="https://example.com/css/site.css"></head><body><img src="${ imageUrl }"><main class="hero">Home</main></body></html>` );
		capture.file( join( 'resources', 'css', 'site.css' ), `.hero{background-image:url("${ imageUrl }")}` );
		if ( browserResource )
			capture.file( join( 'resources', 'images', 'background.jpg' ), 'captured-image' );
		capture.file( join( 'media', 'background.jpg' ), 'downloaded-image' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  'https://example.com/css/site.css': {  path: 'resources/css/site.css',  contentType: 'text/css',  },  ...( browserResource  ? {  [ imageUrl ]: {  path: 'resources/images/background.jpg',  contentType: 'image/jpeg',  },  }  : {} ),  },  failures: [],  } );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		if ( mediaStatus === 'success' )
			media.markSuccess( imageUrl, join( outputDir, 'media', 'background.jpg' ) );
		else media.markFailure( imageUrl, 'HTTP 403' );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'generic',  summary: {},  failures: [],  } );
		expect( readFileSync( join( outputDir, 'website', 'css', 'site.css' ), 'utf8' ) ).toBe(
			`.hero{background-image:url("${ expectedUrl }")}`
		);
		if ( mediaStatus === 'success' ) {
			expect( readFileSync( join( outputDir, 'website', 'media', 'background.jpg' ), 'utf8' ) ).toBe(
				'downloaded-image'
			);
		}
	} );

	it.each( [ true, false ] )( 'preserves social image identities across HTTP/HTTPS (captured: %s)', captured => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/media' ] } );
		const outputDir = capture.build();
		const pageUrl = 'https://example.com/item';
		const imageUrl = 'https://example.com/cdn/files/item.jpg?v=1';
		const fields = [ 'og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src' ];
		const authoredUrl = ( field: string ) => field === 'og:image' ? imageUrl.replace( 'https:', 'http:' ) : imageUrl;
		capture.file( 'html/page.html', `<html><head>${ fields.map( field => `<meta ${ field.startsWith( 'twitter' ) ? 'name' : 'property' }="${ field }" content="${ authoredUrl( field ) }">` ).join( '' ) }</head><body><img src="/cdn/files/item.jpg?v=1"><h1>Item</h1></body></html>` );
		capture.file( 'resources/media/item.jpg', 'image-bytes' );
		capture.json( 'resources/manifest.json', {  version: 1, resources: captured ? { [ imageUrl ]: { path: 'resources/media/item.jpg', contentType: 'image/jpeg' } } : {}, failures: [],  } );
		capture.manifest( { version: 1, entries: {  [ pageUrl ]: { html: 'html/page.html', documents: { desktop: { url: pageUrl, baseUrl: pageUrl } } },  } } );
		exportWebsiteCapture( { outputDir, sourceUrl: pageUrl, platform: 'generic', summary: {}, failures: [] } );
		const $ = cheerio.load( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
		fields.forEach( field => {
			expect( $( `meta[property="${ field }"],meta[name="${ field }"]` ).attr( 'content' ) ).toBe(
				captured ? '/media/item.jpg' : authoredUrl( field )
			);
		} );
	} );

	it( 'keeps a CSS background that is also the og:image and an img', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media', 'resources/media' ] } );
		const outputDir = capture.build();
		const imageUrl = 'https://example.com/media/photo.jpg';
		capture.file( join( 'resources', 'media', 'photo.jpg' ), 'image-bytes' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: { [ imageUrl ]: { path: 'resources/media/photo.jpg', contentType: 'image/jpeg' } },  failures: [],  } );
		capture.page( "https://example.com/", '<html><head><meta property="og:image" content="media/photo.jpg"><style>.hero .bg{background:url("media/photo.jpg") center/cover}</style></head><body><section class="hero"><div class="bg"></div><h1>Hero</h1></section><p><img src="media/photo.jpg" alt="Photo"></p></body></html>', { entry: { html: 'html/homepage.html',  documents: { desktop: { url: 'https://example.com/', baseUrl: 'https://example.com/' } } } } );
		const media = MediaStubStore.load( outputDir );
		capture.media( imageUrl, 'media/photo.jpg', 'image-bytes' , media );
		media.flush();
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'generic', summary: {}, failures: [] } );
		const homepage = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const $ = cheerio.load( homepage );
		expect( $( 'style' ).text() ).toContain( 'url("/media/photo.jpg")' );
		expect( homepage ).not.toContain( 'about:blank' );
		expect( homepage ).not.toContain( '//media/photo.jpg' );
		expect( $( 'img' ).attr( 'src' ) ).toBe( '/media/photo.jpg' );
		expect( $( 'meta[property="og:image"]' ).attr( 'content' ) ).toBe( '/media/photo.jpg' );
	} );

	it( 'drops leftover remote asset requests while keeping editorial links', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><head><link rel="canonical" href="https://example.com/"><link rel="preconnect" href="https://siteassets.example.com"><link rel="dns-prefetch" href="//cdn.example"><link rel="stylesheet" href="https://runtime.example/theme.css"><style>.x{background:url("https://runtime.example/bg.jpg")}</style></head><body><a href="https://external.example/about">About</a></body></html>' , { entry: { html: 'html/homepage.html' } } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).not.toContain( 'siteassets.example.com' );
		expect( html ).not.toContain( 'runtime.example' );
		expect( html ).not.toContain( 'cdn.example' );
		expect( html ).not.toContain( 'example.com' );
		expect( html ).toContain( 'rel="canonical" href="/index.html"' );
		expect( html ).toContain( 'href="https://external.example/about"' );
	} );

	it( 'does not treat the source root as a global media replacement', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media', 'resources/cdn' ] } );
		const outputDir = capture.build();
		const sourceHtml = '<html><head><link rel="stylesheet" href="https://cdn.example/site.css"></head><body><img src="/"><p data-kind="image/x-icon">Icon</p><a href="/about/">About</a></body></html>';
		capture.file( join( 'html', 'homepage.html' ), sourceHtml );
		capture.file( join( 'resources', 'cdn', 'site.css' ), '.icon{background-image:url("data:image/svg+xml;base64,PHN2Zz4=")}' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  'https://cdn.example/site.css': {  path: 'resources/cdn/site.css',  contentType: 'text/css',  },  },  failures: [],  } );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/', 'media/homepage.jpg', 'not-an-image' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const css = readFileSync( join( outputDir, 'website', 'cdn', 'site.css' ), 'utf8' );
		expect( html ).toContain( 'data-kind="image/x-icon"' );
		expect( html ).toContain( 'href="https://example.com/about/"' );
		expect( html ).not.toContain( 'https:https://' );
		expect( css ).toContain( 'data:image/svg+xml;base64,PHN2Zz4=' );
	} );

	it( 'uses a captured browser image when the primary media download failed', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/external' ] } );
		const outputDir = capture.build();
		const source = 'https://cdn.example/icons/feature.png?resize=88%2C87';
		capture.file( join( 'html', 'homepage.html' ), `<main><img src="${ source }" width="41" height="87"></main>` );
		capture.file( join( 'resources', 'external', 'feature.webp' ), 'webp' );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: {  [ source ]: {  path: 'resources/external/feature.webp',  contentType: 'image/webp',  },  },  failures: [],  } );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		media.markFailure( source, 'HTTP 403' );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( 'src="/external/feature.webp"' );
		expect( html ).not.toContain( 'data:image/gif;base64,' );
		expect( readFileSync( join( outputDir, 'website', 'external', 'feature.webp' ), 'utf8' ) ).toBe(
			'webp'
		);
	} );

	it( 'serves a captured browser image whose on-disk transform path contains literal percent signs', async () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'resources/external/crop' ] } );
		const outputDir = capture.build();
		const source = 'https://cdn.example/crop/rs=h:100%25,cg:true';
		const file = 'resources/external/crop/rs=h:100%,cg:true.png';
		capture.file( file, Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64'
		) );
		capture.file( join( 'html', 'homepage.html' ), `<main><img src="${ source }" alt="Logo"></main>` );
		capture.json( join( 'resources', 'manifest.json' ), {  version: 1,  resources: { [ source ]: { path: file, contentType: 'image/png' } },  failures: [],  } );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		MediaStubStore.load( outputDir ).markFailure( source, 'HTTP 403' );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const websiteDir = join( outputDir, 'website' );
		const server = await startStaticServer( websiteDir );
		const browser = await browserContext();
		try {
			const page = await browser.newPage();
			await page.goto( server.url );
			const image = await page.locator( 'img' ).evaluate( ( element: HTMLImageElement ) => ( {
				src: element.getAttribute( 'src' ),
				width: element.naturalWidth,
			} ) );
			expect( image.src ).toContain( '100%25%2Ccg%3Atrue.png' );
			expect( image.width ).toBe( 1 );
			await page.close();
		} finally {
			await browser.close();
			await server.close();
		}
	} );

	it( 'keeps portable media within the artifact capacity left after routes and resources', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const filler = 'x'.repeat( 300 * 1024 );
		capture.file( join( 'html', 'homepage.html' ), `<main><h1>Home</h1><p>${ filler }</p><img src="https://cdn.example/first.png"><img src="https://cdn.example/second.png"></main>` );
		capture.file( join( 'media', 'first.png' ), Buffer.alloc( 120 * 1024, 1 ) );
		capture.file( join( 'media', 'second.png' ), Buffer.alloc( 120 * 1024, 2 ) );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		media.markSuccess( 'https://cdn.example/first.png', join( outputDir, 'media', 'first.png' ) );
		media.markSuccess( 'https://cdn.example/second.png', join( outputDir, 'media', 'second.png' ) );
		media.flush();
		const artifactTotalBytes = 500 * 1024;
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: artifactTotalBytes },  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.portableMedia ).toMatchObject( {
			selected_count: 2,
			retained_external_count: 0,
			max_bytes: artifactTotalBytes,
		} );
	} );

	it( 'keeps generated reports beside the portable website', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		capture.file( join( 'html', 'homepage.html' ), `<main>${ 'x'.repeat( 300 * 1024 ) }<img src="https://cdn.example/image.png"></main>` );
		capture.file( join( 'media', 'image.png' ), Buffer.alloc( 170 * 1024, 1 ) );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		media.markSuccess( 'https://cdn.example/image.png', join( outputDir, 'media', 'image.png' ) );
		media.flush();
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: 480 * 1024 },  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.portableMedia.selected_count ).toBe( 1 );
		expect( existsSync( join( outputDir, 'diagnostics.json' ) ) ).toBe( true );
		expect( existsSync( join( outputDir, 'source-profile.json' ) ) ).toBe( true );
		expect( existsSync( join( outputDir, 'artifact.json' ) ) ).toBe( false );
	} );
	// This writes and exports 4,097 route files; allow for filesystem contention
	// when the full gate runs alongside the browser suites.

	it( 'retains every route beyond a former compiler file boundary', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const entries: Record< string, { html: string } > = {};
		// The former compiler boundary is 4,096 routes; one route past it is the
		// smallest fixture that proves the exporter does not truncate at that cap.
		for ( let index = 0; index < 4_097; index++ ) {
			const slug = `page-${ index }`;
			capture.file( join( 'html', `${ slug }.html` ), '<main>Page</main>' );
			entries[ index === 0 ? 'https://example.com/' : `https://example.com/${ slug }` ] = {
				html: `html/${ slug }.html`,
			};
		}
		capture.manifest( { version: 1, entries } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const receipt = JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.routes ).toHaveLength( 4_097 );
		expect( existsSync( join( outputDir, 'website', 'page-4096', 'index.html' ) ) ).toBe( true );
	}, 360_000 );

	it( 'reserves repeated hoisted stylesheets before allocating constrained artifact media', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const sharedCss = `.shared{content:"${ 'x'.repeat( 80 * 1024 ) }"}`;
		for ( const slug of [ 'homepage', 'about' ] )
			capture.file( join( 'html', `${ slug }.html` ), `<html><head><style>${ sharedCss }</style></head><body><p>${ 'x'.repeat( 50 * 1024 ) }</p><img src="https://cdn.example/image.png"></body></html>` );
		capture.file( join( 'media', 'image.png' ), Buffer.alloc( 100 * 1024, 1 ) );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		const media = MediaStubStore.load( outputDir );
		media.markSuccess( 'https://cdn.example/image.png', join( outputDir, 'media', 'image.png' ) );
		media.flush();
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: 400 * 1024 },  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.portableMedia.selected_count ).toBe( 1 );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( '/assets/css/capture-' );
	} );

	it( 'hoists repeated 80 KiB safe styles without an artifact budget', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const sharedCss = `.shared{content:"${ 'x'.repeat( 80 * 1024 ) }"}`;
		for ( const slug of [ 'homepage', 'about' ] )
			capture.file( join( 'html', `${ slug }.html` ), `<html><head><style>${ sharedCss }</style></head><body><p>Page</p></body></html>` );
		capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/about': { html: 'html/about.html' },  },  } );
		const limit = 170 * 1024;
		const oldInflatedBytes =
			Buffer.byteLength( readFileSync( join( outputDir, 'html', 'homepage.html' ), 'utf8' ) ) * 2 +
			Buffer.byteLength( sharedCss );
		expect( oldInflatedBytes ).toBeGreaterThan( limit );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: limit },  } );
		expect( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ).toContain( '/assets/css/capture-' );
	} );

	it( 'retains routes when capture reports exceed a former compiler cap', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		const entries: Record< string, { html: string } > = {};
		for ( let index = 0; index < 100; index++ ) {
			const slug = `page-${ index }`;
			capture.file( join( 'html', `${ slug }.html` ), '<main>Page</main>' );
			entries[ index === 0 ? 'https://example.com/' : `https://example.com/${ slug }` ] = {
				html: `html/${ slug }.html`,
			};
		}
		capture.manifest( { version: 1, entries } );
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: 3 * 1024 },  } );
		expect( existsSync( join( outputDir, 'website', 'page-99', 'index.html' ) ) ).toBe( true );
		expect( existsSync( join( outputDir, 'artifact.json' ) ) ).toBe( false );
	} );

	it( 'does not treat empty img src as page-URL media or rewrite every slash', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		capture.file( join( 'media', 'image-1788009152544.jpg' ), Buffer.alloc( 6 * 1024 * 1024, 1 ) );
		capture.page( "https://example.com/", '<!doctype html><html><body><div class="hero"><p>Home</p><img alt="Wix placeholder" src=""><img src="https://cdn.example/logo.png"></div></body></html>' , { entry: { html: 'html/homepage.html' } } );
		const media = MediaStubStore.load( outputDir );
		media.markSuccess( 'https://example.com/', join( outputDir, 'media', 'image-1788009152544.jpg' ) );
		capture.media( 'https://cdn.example/logo.png', 'media/logo.png', 'png' , media );
		media.flush();
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		expect( html ).toContain( '</div>' );
		expect( html ).toContain( '</p>' );
		expect( html ).not.toContain( '<https://example.com/div>' );
		expect( html ).not.toContain( '<https://example.com/p>' );
		expect( html ).toContain( '/media/logo.png' );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.assets.map( ( asset: { sourceUrl: string } ) => asset.sourceUrl ) ).toEqual( [
			'https://cdn.example/logo.png',
		] );
		expect( existsSync( join( outputDir, 'website', 'media', 'image-1788009152544.jpg' ) ) ).toBe(
			false
		);
	} );

	it( 'preserves document syntax when a replacement map includes a bare slash', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		capture.page( "https://example.com/", '<html><body><div class="hero-wrap"><div class="hero-inner"><img src="/hero.png"><img src="https://cdn.example/logo.png"></div></div><style>.hero-inner{background-image:url(/)}</style></body></html>' , { entry: { html: 'html/homepage.html' } } );
		const media = MediaStubStore.load( outputDir );
		capture.media( 'https://example.com/', 'media/root.png', 'root' , media );
		capture.media( 'https://example.com/hero.png', 'media/hero.png', 'hero' , media );
		capture.media( 'https://cdn.example/logo.png', 'media/logo.png', 'logo' , media );
		media.flush();
		exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( html ).toContain( '</div>' );
		expect( html ).not.toMatch( /<\/(?:https?:|media\/)/ );
		expect( html ).not.toContain( '<https://' );
		expect( html ).toContain( '/media/hero.png' );
		expect( html ).toContain( '/media/logo.png' );
		expect( diagnostics.unresolvedMedia ).toContainEqual( {
			url: '/',
			error: 'skipped degenerate replacement key',
		} );
	} );

	it( 'selects raw punctuation, comma, entity, and percent references that are not DOM src values', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const quoted = "https://static.wixstatic.com/media/Happy%20Women's%20Day.jpg";
		const comma = 'https://cdn.example/media/asset~mv2.png/v1/fill/w_58,h_57,al_c/file.png';
		const entity = 'https://cdn.example/q.png?w=1&h=2';
		const percent = 'https://cdn.example/crop/rs=h:100%25,cg:true';
		const prefix = 'https://cdn.example/hero.png';
		capture.file( join( 'html', 'homepage.html' ), `<main>` +
				`<img data-src="${ quoted }">` +
				`<img data-src="${ comma }">` +
				`<img data-src="${ entity.replace( /&/g, '&amp;' ) }">` +
				`<img data-src="${ percent }">` +
				`<img data-src="${ prefix }?w=128">` +
				`</main>` );
		capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
		const media = MediaStubStore.load( outputDir );
		const selected = [
			[ quoted, 'quoted.jpg' ],
			[ comma, 'comma.png' ],
			[ entity, 'entity.png' ],
			[ percent, 'percent.png' ],
		] as const;
		for ( const [ url, name ] of selected ) {
			capture.file( join( 'media', name ), name );
			media.markSuccess( url, join( outputDir, 'media', name ) );
		}
		capture.media( prefix, 'media/prefix.png', 'prefix' , media );
		media.flush();
		const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.assets.map( ( asset: { sourceUrl: string } ) => asset.sourceUrl ) ).toEqual( [
			quoted,
			comma,
			entity,
			percent,
		] );
		expect( existsSync( join( outputDir, 'website', 'media', 'prefix.png' ) ) ).toBe( false );
	} );

	it( 'reports only retained image failures and names missing verified files', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const retained = 'https://media.base44.com/images/public/app/retained.jpg';
		const discarded = 'https://media.base44.com/images/public/app/discarded.jpg';
		capture.file( 'html/homepage.html', `<main><img src="${ retained }"></main>` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		const stubs = MediaStubStore.load( outputDir );
		const images = [ retained, discarded ].map( ( url, index ) => {
			const localPath = join( outputDir, 'media', `${ index }.jpg` );
			stubs.markSuccess( url, localPath );
			return { kind: 'image', source_urls: [ url ], references: [], resolved_original: url, local_path: localPath,
				original: { source_url: url, content_type: 'image/jpeg', width: 20, height: 10, sha256: 'missing' } };
		} );
		stubs.flush();
		capture.json( 'image-assets.json', { version: 1, images } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.discoveryDiagnostics.filter( ( item: { code: string } ) => item.code === 'image_resource_unresolved' ) ).toEqual( [ expect.objectContaining( { url: retained, reason: 'verified resource file is missing from disk' } ) ] );
	} );

	it( 'ships a small SVG whose declared size exceeds the raster dimension ceiling', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const logo = 'https://example.com/assets/img/logos/microsoft.svg';
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2500" height="534" viewBox="0 0 2500 534">' +
			Array.from( { length: 40 }, ( _, index ) => `<rect x="${ index * 60 }" y="0" width="50" height="534" fill="#0${ index % 10 }0"/>` ).join( '' ) +
			'</svg>';
		capture.file( 'html/homepage.html', `<main><img src="${ logo }" alt="Microsoft"></main>` );
		capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
		const localPath = join( outputDir, 'media', 'microsoft.svg' );
		capture.file( join( 'media', 'microsoft.svg' ), svg );
		const stubs = MediaStubStore.load( outputDir );
		stubs.markSuccess( logo, localPath );
		stubs.flush();
		capture.json( 'image-assets.json', { version: 1, images: [ {
			kind: 'image', source_urls: [ logo ], references: [], resolved_original: logo, local_path: localPath,
			original: { source_url: logo, content_type: 'image/svg+xml', width: 2500, height: 534,
				sha256: createHash( 'sha256' ).update( svg ).digest( 'hex' ) },
		} ] } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		const html = readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' );
		const src = cheerio.load( html )( 'img' ).attr( 'src' )!;
		expect( src ).toBe( '/media/microsoft.svg' );
		expect( readFileSync( join( outputDir, 'website', src ), 'utf8' ) ).toBe( svg );
		const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
		expect( diagnostics.discoveryDiagnostics.filter( ( item: { code: string } ) => item.code === 'image_resource_unresolved' ) ).toEqual( [] );
	} );

	it( 'keeps original and hard-crop references with their own pictures in one media family', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
		const outputDir = capture.build();
		const images = [
			{ name: 'photo.jpg', width: 1140, page: 'homepage', route: '' },
			{ name: 'photo-750x350.jpg', width: 750, page: 'crop', route: 'crop/' },
		];
		const stubs = MediaStubStore.load( outputDir );
		const records = images.map( ( { name, width, page }, index ) => {
			const url = `https://example.com/uploads/${ name }`;
			const localPath = join( outputDir, 'media', name );
			const bytes = Buffer.alloc( 1000 - index, index + 1 );
			writeFileSync( localPath, bytes );
			capture.file( join( 'html', `${ page }.html` ), `<main><img width="${ width }" height="350" src="${ url }"></main>` );
			stubs.markSuccess( url, localPath );
			return { kind: 'image', source_urls: [ url ], references: [], resolved_original: url, local_path: localPath,
				original: { source_url: url, content_type: 'image/jpeg', width, height: 350, sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) } };
		} );
		stubs.flush();
		capture.json( 'image-assets.json', { version: 1, images: records } );
		capture.manifest( { version: 1,  entries: Object.fromEntries( images.map( ( { page, route } ) => [ `https://example.com/${ route }`, { html: `html/${ page }.html` } ] ) ) } );
		exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
		for ( const { name, route } of images ) {
			const html = readFileSync( join( outputDir, 'website', route, 'index.html' ), 'utf8' );
			expect( html ).toContain( `src="/media/${ name }"` );
			expect( readFileSync( join( outputDir, 'website/media', name ) ) ).toEqual( readFileSync( join( outputDir, 'media', name ) ) );
		}
	} );

	describe( 'queued media with a captured rendition of the same picture', () => {
		const uploads = 'https://example.com/uploads/';
		const small = `${ uploads }photo-300x200.jpg`;
		const wanted = `${ uploads }photo-894x392.jpg`;
		const png = ( width: number, height: number ) => PNG.sync.write( new PNG( { width, height } ) );
		/** Export a card page and a post page; returns the post's document. */
		const exportPost = ( { captured, queued, image = wanted, body = `<a href="${ image }" data-full="${ image }"><img src="${ image }"></a>`, as }: { captured?: { url: string; bytes: Buffer }; queued?: string; image?: string; body?: string; as?: 'media' | 'resource' } ) => {
			const capture = exportFixture();
			const outputDir = capture.build();
			capture.page( '/', `<main><h1>Home</h1>${ captured ? `<img src="${ captured.url }">` : '' }</main>` );
			capture.page( '/post/', `<main><h1>Post</h1>${ body }</main>` );
			if ( captured && as === 'resource' ) capture.resource( captured.url, captured.bytes, 'image/jpeg', `resources/captured/${ captured.url.split( '/' ).at( -1 ) }` );
			else if ( captured ) capture.media( captured.url, `media/${ captured.url.split( '/' ).at( -1 ) }`, captured.bytes );
			if ( queued ) enqueueMedia( outputDir, [ queued ] );
			exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [] } );
			const home = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
			const post = readFileSync( join( outputDir, 'website/post/index.html' ), 'utf8' );
			const $ = cheerio.load( post );
			return { home, post, src: $( 'main img' ).attr( 'src' ), link: $( 'main a' ).attr( 'href' ), full: $( 'main a' ).attr( 'data-full' ) };
		};

		it.each( [ 'media', 'resource' ] as const )( 'keeps the larger queued file over a smaller one captured as %s', as => {
			const alone = exportPost( { queued: wanted } );
			expect( alone.src ).toBe( `/${ deferredMediaPath( wanted ) }` );
			const beside = exportPost( { captured: { url: small, bytes: png( 300, 200 ) }, queued: wanted, as } );
			expect( beside.home ).toContain( 'photo-300x200.jpg' );
			expect( beside.post ).not.toContain( '300x200' );
			expect( beside.post ).toBe( alone.post );
			// A root-relative spelling names the same queued file.
			const relative = exportPost( { captured: { url: small, bytes: png( 300, 200 ) }, queued: wanted, image: new URL( wanted ).pathname, as } );
			expect( relative.src ).toBe( alone.src );
			// The queued original has no size in its name; a sized rendition cannot stand in for it.
			const original = exportPost( { captured: { url: small, bytes: png( 300, 200 ) }, queued: `${ uploads }photo.jpg`, image: `${ uploads }photo.jpg`, as } );
			expect( original.post ).not.toContain( '300x200' );
		} );

		it.each( [ 'media', 'resource' ] as const )( 'leaves a queued URL named only by data as it is without a captured %s', as => {
			const body = `<a href="${ wanted }" data-full="${ wanted }">Photo</a>`;
			const alone = exportPost( { queued: wanted, body } );
			const beside = exportPost( { captured: { url: small, bytes: png( 300, 200 ) }, queued: wanted, body, as } );
			expect( beside.post ).toBe( alone.post );
			expect( exportPost( { captured: { url: small, bytes: png( 300, 200 ) }, body, as } ).full ).toBe( `/${ as === 'media' ? 'media' : 'captured' }/photo-300x200.jpg` );
		} );

		it( 'lets a captured larger file stand in for a queued smaller size', () => {
			const { src } = exportPost( { captured: { url: `${ uploads }photo-1200x800.jpg`, bytes: png( 1200, 800 ) }, queued: wanted } );
			expect( src ).toBe( '/media/photo-1200x800.jpg' );
		} );

		it( 'keeps the family fallback for a size that is not queued', () => {
			const { src, link, full } = exportPost( { captured: { url: small, bytes: png( 300, 200 ) } } );
			expect( [ src, link, full ] ).toEqual( Array( 3 ).fill( '/media/photo-300x200.jpg' ) );
		} );
	} );

	describe( 'captured URLs the page spells with another percent-encoding', () => {
		const origin = 'https://example.com';
		const png = ( width: number, height: number ) => PNG.sync.write( new PNG( { width, height } ) );
		const encoded = ( name: string ) => new URL( `/uploads/${ name }`, origin ).href;
		const lower = ( url: string ) => url.replace( /%[\dA-F]{2}/g, escape => escape.toLowerCase() );
		/** Export one page with a crop and its original captured; `files` maps each captured URL to its local name. */
		const exportPage = ( files: Record< string, [ name: string, width: number, height: number ] >, body: string, as: 'media' | 'resource' | 'record' = 'media' ) => {
			const capture = exportFixture();
			const outputDir = capture.build();
			capture.page( '/', `<main><h1>Home</h1><p>Text</p>${ body }</main>` );
			for ( const [ url, [ name, width, height ] ] of Object.entries( files ) ) {
				if ( as === 'resource' ) capture.resource( url, png( width, height ), 'image/png', `resources/media/${ name }` );
				else capture.media( url, `media/${ name }`, png( width, height ) );
			}
			if ( as === 'record' ) capture.json( 'image-assets.json', { version: 1, images: [ Object.entries( files ).map( ( [ url, [ name, width, height ] ] ) => ( {
				kind: 'image', source_urls: [ url ], references: [], resolved_original: url, local_path: join( outputDir, 'media', name ),
				original: { source_url: url, content_type: 'image/png', width, height, sha256: createHash( 'sha256' ).update( png( width, height ) ).digest( 'hex' ) },
			} ) ) ].map( ( [ first, ...renditions ] ) => ( { ...first, source_urls: Object.keys( files ), renditions } ) ) } );
			exportWebsiteCapture( { outputDir, sourceUrl: `${ origin }/`, platform: 'fake', summary: {}, failures: [] } );
			return cheerio.load( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) );
		};
		const crop = encoded( 'تصميم-300x200.png' );
		const original = encoded( 'تصميم.png' );
		const files: Parameters< typeof exportPage >[ 0 ] = { [ original ]: [ 'full.png', 600, 338 ], [ crop ]: [ 'crop.png', 300, 200 ] };

		it.each( [ 'media', 'resource', 'record' ] as const )( 'keeps the crop captured as %s on every surface', as => {
			const raw = decodeURI( crop );
			for ( const url of [ raw, lower( crop ), new URL( raw ).pathname.toLowerCase(), raw.slice( origin.length ) ] ) {
				const $ = exportPage( files, `<img id="src" src="${ url }"><img id="set" src="${ decodeURI( original ) }" srcset="${ url } 300w, ${ decodeURI( original ) } 600w"><div style="background-image:url('${ url }')" data-full="${ url }"></div><p id="text">${ url }</p>`, as );
				const local = '/media/crop.png';
				expect( $( '#src' ).attr( 'src' ) ).toBe( local );
				expect( $( '#set' ).attr( 'src' ) ).toBe( '/media/full.png' );
				expect( $( '#set' ).attr( 'srcset' ) ).toBe( `${ local } 300w, /media/full.png 600w` );
				expect( $( 'main div' ).attr( 'style' ) ).toContain( local );
				expect( $( 'main div' ).attr( 'data-full' ) ).toBe( local );
				// An address the visitor reads is content, not a reference.
				expect( $( '#text' ).text() ).toBe( url );
			}
		} );

		it( 'finds a file captured under lower-case escapes from a raw or upper-case reference', () => {
			const captured = Object.fromEntries( Object.entries( files ).map( ( [ url, file ] ) => [ lower( url ), file ] ) );
			const $ = exportPage( captured, `<img src="${ decodeURI( crop ) }"><img src="${ crop }">` );
			expect( $( 'main img' ).map( ( _, image ) => $( image ).attr( 'src' ) ).get() ).toEqual( [ '/media/crop.png', '/media/crop.png' ] );
		} );

		it( 'keeps a literal or invalid percent sign apart from an escaped one', () => {
			const $ = exportPage( {
				[ encoded( 'ت-50%-300x200.png' ) ]: [ 'literal.png', 300, 200 ],
				[ encoded( 'ت-50%.png' ) ]: [ 'literal-full.png', 600, 338 ],
				[ encoded( 'ت-50%25-300x200.png' ) ]: [ 'escaped.png', 300, 210 ],
				[ encoded( 'ت-%zz-300x200.png' ) ]: [ 'invalid.png', 300, 220 ],
			}, [ 'ت-50%-300x200.png', 'ت-50%25-300x200.png', 'ت-%zz-300x200.png' ].map( name => `<img src="/uploads/${ name }">` ).join( '' ) );
			expect( $( 'main img' ).map( ( _, image ) => $( image ).attr( 'src' ) ).get() ).toEqual( [ '/media/literal.png', '/media/escaped.png', '/media/invalid.png' ] );
		} );

		it( 'keeps the family fallback for a size without a captured file', () => {
			const $ = exportPage( { [ original ]: files[ original ] }, `<img src="${ decodeURI( crop ) }">` );
			expect( $( 'main img' ).attr( 'src' ) ).toBe( '/media/full.png' );
		} );
	} );

	it( 'localizes independently verified responsive bytes before budget blanking, or counts a blank when unavailable', () => {
		for ( const budget of [ 600, 3000 ] ) for ( const available of [ true, false ] ) {
			const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
			const outputDir = capture.build();
			const originalUrl = 'https://cdn.example/photo.png';
			const smallUrl = `${ originalUrl }?width=300`;
			capture.file( 'html/homepage.html', `<main><img style="width:250px" src="${ originalUrl }" srcset="${ smallUrl } 300w, ${ originalUrl } 1800w"></main>` );
			capture.manifest( { version: 1, entries: { 'https://example.com/': { html: 'html/homepage.html' } } } );
			const original = Buffer.alloc( 2000, 1 ), small = Buffer.alloc( 500, 2 );
			const originalPath = join( outputDir, 'media/original.png' ), smallPath = join( outputDir, 'media/small.png' );
			writeFileSync( originalPath, original );
			writeFileSync( smallPath, small );
			const stubs = MediaStubStore.load( outputDir );
			// Reproduce the bug: every URL is aliased to the full-size file.
			for ( const url of [ originalUrl, smallUrl ] ) stubs.markSuccess( url, originalPath );
			stubs.flush();
			const metadata = ( url: string, bytes: Buffer, width: number ) => ( { source_url: url, content_type: 'image/png', width, height: width, sha256: createHash( 'sha256' ).update( bytes ).digest( 'hex' ) } );
			capture.json( 'image-assets.json', { version: 1, images: [ {  kind: 'image', source_urls: [ originalUrl, smallUrl ], references: [], resolved_original: originalUrl,  local_path: originalPath, original: metadata( originalUrl, original, 1800 ),  renditions: available ? [ { kind: 'image', source_urls: [ smallUrl ], references: [], resolved_original: smallUrl, local_path: smallPath, original: metadata( smallUrl, small, 300 ) } ] : [],  } ] } );
			const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.com/', platform: 'fake', summary: {}, failures: [], limits: { portableMediaTotalBytes: budget } } ), 'utf8' ) );
			const urls = receipt.assets.flatMap( ( asset: { source_urls?: string[] } ) => asset.source_urls ?? [] );
			expect( new Set( urls ).size ).toBe( urls.length );
			for ( const asset of receipt.assets ) for ( const reference of asset.references ?? [] ) expect( asset.source_urls ).toContain( reference.source_url );
			expect( receipt.portableMedia ).toMatchObject( { selected_count: budget === 3000 ? available ? 2 : 1 : available ? 1 : 0, blanked_count: available || budget === 3000 ? 0 : 1, retained_external_count: 0 } );
			const html = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
			if ( available ) {
				expect( html ).toContain( '/media/small.png' );
				const asset = receipt.assets.find( ( asset: { sourceUrl: string } ) => asset.sourceUrl === smallUrl );
				expect( [ ...asset.source_urls ].sort() ).toEqual( ( budget === 3000 ? [ smallUrl ] : [ originalUrl, smallUrl ] ).sort() );
				expect( asset.original ).toEqual( metadata( smallUrl, small, 300 ) );
				expect( createHash( 'sha256' ).update( readFileSync( join( outputDir, asset.path ) ) ).digest( 'hex' ) ).toBe( asset.original.sha256 );
			} else if ( budget === 600 ) expect( html ).toContain( 'data:image/gif;base64' );
		}
	} );

	it( 'keeps the smaller eligible family when homepage priority ties, independent of stub order', () => {
		for ( const order of [ 'large-first', 'small-first' ] as const ) {
			const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
			const outputDir = capture.build();
			const largeUrl = 'https://cdn.example/a-large.png';
			const smallUrl = 'https://cdn.example/z-small.png';
			capture.file( join( 'html', 'homepage.html' ), `<main><img src="${ largeUrl }"><img src="${ smallUrl }"></main>` );
			capture.manifest( {  version: 1,  entries: { 'https://example.com/': { html: 'html/homepage.html' } },  } );
			capture.file( join( 'media', 'a-large.png' ), Buffer.alloc( 2000, 1 ) );
			capture.file( join( 'media', 'z-small.png' ), Buffer.alloc( 1000, 2 ) );
			const media = MediaStubStore.load( outputDir );
			const stubs = order === 'large-first'
				? [ [ largeUrl, 'a-large.png' ], [ smallUrl, 'z-small.png' ] ]
				: [ [ smallUrl, 'z-small.png' ], [ largeUrl, 'a-large.png' ] ];
			for ( const [ url, name ] of stubs )
				media.markSuccess( url, join( outputDir, 'media', name ) );
			media.flush();
			const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: 1000 },  } );
			const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
			const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
			expect( receipt.assets.map( ( asset: { sourceUrl: string } ) => asset.sourceUrl ) ).toEqual( [ smallUrl ] );
			expect( receipt.portableMedia ).toMatchObject( { selected_count: 1, selected_bytes: 1000 } );
			expect( diagnostics.unresolvedMedia ).toContainEqual( {
				url: largeUrl,
				error: 'blanked because the aggregate portable media limit was reached',
			} );
		}
	} );

	it( 'keeps the homepage family over a smaller other-page family, independent of stub order', () => {
		for ( const order of [ 'other-first', 'home-first' ] as const ) {
			const capture = exportFixture( { directories: [ 'html', 'screenshots', 'media' ] } );
			const outputDir = capture.build();
			const homeUrl = 'https://cdn.example/z-home.png';
			const otherUrl = 'https://cdn.example/a-other.png';
			capture.file( join( 'html', 'homepage.html' ), `<main><img src="${ homeUrl }"></main>` );
			capture.file( join( 'html', 'other.html' ), `<main><img src="${ otherUrl }"></main>` );
			capture.manifest( {  version: 1,  entries: {  'https://example.com/': { html: 'html/homepage.html' },  'https://example.com/other': { html: 'html/other.html' },  },  } );
			capture.file( join( 'media', 'z-home.png' ), Buffer.alloc( 1500, 1 ) );
			capture.file( join( 'media', 'a-other.png' ), Buffer.alloc( 1000, 2 ) );
			const media = MediaStubStore.load( outputDir );
			const stubs = order === 'other-first'
				? [ [ otherUrl, 'a-other.png' ], [ homeUrl, 'z-home.png' ] ]
				: [ [ homeUrl, 'z-home.png' ], [ otherUrl, 'a-other.png' ] ];
			for ( const [ url, name ] of stubs )
				media.markSuccess( url, join( outputDir, 'media', name ) );
			media.flush();
			const receiptPath = exportWebsiteCapture( {  outputDir,  sourceUrl: 'https://example.com/',  platform: 'fake',  summary: {},  failures: [],  limits: { portableMediaTotalBytes: 1500 },  } );
			const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
			const diagnostics = JSON.parse( readFileSync( join( outputDir, 'diagnostics.json' ), 'utf8' ) );
			expect( receipt.assets.map( ( asset: { sourceUrl: string } ) => asset.sourceUrl ) ).toEqual( [ homeUrl ] );
			expect( receipt.portableMedia.selected_bytes ).toBe( 1500 );
			expect( diagnostics.unresolvedMedia ).toContainEqual( {
				url: otherUrl,
				error: 'blanked because the aggregate portable media limit was reached',
			} );
		}
	} );
} );
describe( 'exportWebsiteCapture entrypoint failures', () => {

	it( 'reports why the source URL produced no page instead of a missing homepage', () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( 'html/about.html', '<html><body><main><h1>About</h1></main></body></html>' );
		capture.manifest( { version: 1, entries: {  'https://example.test/': { slug: 'homepage' },  'https://example.test/about/': { html: 'html/about.html', slug: 'about' },  } } );
		const failures = [
			{ url: 'https://example.test/', viewport: 'desktop', stage: 'goto', error: 'HTTP 403' },
			{ url: 'https://example.test/', viewport: 'mobile', stage: 'goto', error: 'HTTP 403' },
		];
		expect( () => exportWebsiteCapture( { outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures } ) )
			.toThrow( 'Source homepage https://example.test/ was not captured: desktop/goto: HTTP 403; mobile/goto: HTTP 403' );
	} );
	// One pass saved the page and another was redirected. Capture fails such a
	// route and never schedules the redirect target, so export must report the
	// recorded failure, not "redirects to <target>, which was not captured".
	const disagreeingRedirect = () => {
		const capture = exportFixture( { directories: [ 'html', 'screenshots' ] } );
		const outputDir = capture.build();
		capture.file( 'html/homepage.html', '<html><body><main><h1>Home</h1><a href="/club">Club</a></main></body></html>' );
		capture.file( 'html/club.html', '<html><body><main><h1>Club</h1></main></body></html>' );
		capture.file( 'html/about.html', '<html><body><main><h1>About</h1></main></body></html>' );
		return capture;
	};
	const disagreement = ( url: string ) => ( { url, viewport: 'mobile', stage: 'goto', error: 'Source redirect aliases disagree across viewports' } );

	it( 'reports a homepage whose passes disagreed about a redirect as not captured, with the recorded reason', () => {
		const capture = disagreeingRedirect();
		const outputDir = capture.build();
		capture.manifest( { version: 1, entries: {  'https://example.test/': { slug: 'homepage', html: 'html/homepage.html', redirectedTo: 'https://example.test/home?lang=fr' },  'https://example.test/about/': { html: 'html/about.html', slug: 'about' },  } } );
		expect( () => exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures: [ disagreement( 'https://example.test/' ) ],  } ) ).toThrow( 'Source homepage https://example.test/ was not captured: mobile/goto: Source redirect aliases disagree across viewports' );
	} );

	it( 'reports any route whose passes disagreed about a redirect as a failed capture, not a redirect alias', () => {
		const capture = disagreeingRedirect();
		const outputDir = capture.build();
		capture.manifest( { version: 1, entries: {  'https://example.test/': { slug: 'homepage', html: 'html/homepage.html' },  'https://example.test/club': { slug: 'club', html: 'html/club.html', redirectedTo: 'https://example.test/club?lang=fr' },  } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( {  outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary: {}, failures: [ disagreement( 'https://example.test/club' ) ],  } ), 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ 'https://example.test/' ] );
		expect( receipt.discoveryDiagnostics ).toEqual( [ {
			code: 'route_capture_failed',
			url: 'https://example.test/club',
			reason: 'mobile/goto: Source redirect aliases disagree across viewports',
		} ] );
		expect( receipt.duplicateRoutes ?? [] ).toEqual( [] );
		expect( existsSync( join( outputDir, 'website', '_redirects' ) ) ).toBe( false );
	} );
} );
describe( 'exportWebsiteCapture per-route containment', () => {
	const fixture = ( pages: Record< string, { desktop: string; mobile?: string; failures?: string[]; url?: string; blockLosses?: unknown[] } > ) => {
		const capture = exportFixture( { directories: [ 'html', 'html-mobile', 'screenshots' ] } );
		const outputDir = capture.build();
		const entries: Record< string, unknown > = {};
		const failures: Array< { url: string; viewport: string; stage: string; error: string } > = [];
		for ( const [ slug, page ] of Object.entries( pages ) ) {
			capture.file( `html/${ slug }.html`, page.desktop );
			if ( page.mobile ) capture.file( `html-mobile/${ slug }.html`, page.mobile );
			const url = page.url ?? ( slug === 'home' ? 'https://example.test/' : `https://example.test/${ slug }/` );
			entries[ url ] = { html: `html/${ slug }.html`, slug, ...( page.blockLosses ? { blockLosses: page.blockLosses } : {} ) };
			for ( const error of page.failures ?? [] ) failures.push( { url, viewport: 'mobile', stage: 'screenshot-scrolled', error } );
		}
		capture.manifest( { version: 1, entries } );
		const summary = { routesDiscovered: Object.keys( pages ).length, routesCaptured: Object.keys( pages ).length, routesSkipped: 0, routesFailed: 0 };
		return { outputDir, options: { outputDir, sourceUrl: 'https://example.test/', platform: 'generic', summary, failures } };
	};
	const page = ( title: string ) => `<html><body><main><h1>${ title }</h1></main></body></html>`;
	const fail = ( title: string ) => ( documents: Record< string, string > ) => {
		if ( documents.desktop?.includes( title ) ) throw new Error( `cannot export ${ title }` );
		return undefined;
	};

	it( 'drops a route whose export throws a non-integrity error and exports the rest', () => {
		const { outputDir, options } = fixture( { home: { desktop: page( 'Home' ) }, about: { desktop: page( 'About' ) } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( { ...options, resolveDocumentSelection: fail( 'About' ) } ), 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ 'https://example.test/' ] );
		expect( receipt.discoveryDiagnostics ).toContainEqual( {
			code: 'route_export_failed', url: 'https://example.test/about/', reason: 'cannot export About', unit: 'route', severity: 'error',
		} );
		expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( [ { url: 'https://example.test/about/', code: 'route_export_failed', reason: 'cannot export About' } ] );
		// The dropped route moves from captured to failed; the invariant holds.
		expect( receipt.summary ).toMatchObject( { routesDiscovered: 2, routesCaptured: 1, routesFailed: 1, complete: false } );
		expect( existsSync( join( outputDir, 'website/index.html' ) ) ).toBe( true );
	} );

	it( 'exports a route whose segment encodes a slash at a hyphenated path, with links following it', () => {
		const url = 'https://example.test/store/Filet_4%2F3.html';
		const { outputDir, options } = fixture( {
			home: { desktop: '<html><body><main><h1>Home</h1><a href="/store/Filet_4%2F3.html">Filet</a></main></body></html>' },
			filet: { desktop: page( 'Filet' ), url },
		} );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.routes ).toContainEqual( expect.objectContaining( { url, path: 'website/store/Filet_4-3.html' } ) );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 2, routesFailed: 0, complete: true } );
		expect( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) ).toContain( 'href="/store/Filet_4-3.html"' );
	} );

	it( 'drops an unsafe captured route path and exports the linked homepage', () => {
		const url = 'https://example.test/tag/a%00b';
		const { outputDir, options } = fixture( {
			home: { desktop: '<html><body><main><h1>Home</h1><a href="/tag/a%00b">Tag</a></main></body></html>' },
			tag: { desktop: page( 'Tag' ), url },
		} );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ options.sourceUrl ] );
		expect( receipt.discoveryDiagnostics ).toContainEqual( {
			code: 'route_path_unsafe', url, reason: 'Captured route path escapes the website directory: /tag/a%00b', unit: 'route', severity: 'error',
		} );
		expect( receipt.summary ).toMatchObject( { routesDiscovered: 2, routesCaptured: 1, routesFailed: 1, complete: false } );
		expect( readFileSync( join( outputDir, 'website/index.html' ), 'utf8' ) ).toContain( '<h1>Home</h1>' );
		const htmlFiles = readdirSync( outputDir, { recursive: true } ).map( String ).filter( path => path.endsWith( '.html' ) ).sort();
		// Only the two input captures and the retained homepage exist, inside the run.
		expect( htmlFiles ).toEqual( [ 'html/home.html', 'html/tag.html', 'website/index.html' ] );
	} );

	it( 'drops a route whose website path collides with an earlier claimant and counts it as failed', () => {
		const { outputDir, options } = fixture( {
			home: { desktop: page( 'Home' ) },
			docs: { desktop: page( 'Docs' ), url: 'https://example.test/docs.html' },
			guide: { desktop: page( 'Guide' ), url: 'https://example.test/docs.html/guide/', failures: [ 'scrolled screenshot timed out' ] },
		} );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.routes.map( ( route: { url: string } ) => route.url ) ).toEqual( [ 'https://example.test/', 'https://example.test/docs.html' ] );
		const reason = 'website/docs.html/guide/index.html needs website/docs.html as a directory, which is the page of https://example.test/docs.html';
		// The dropped route keeps only its collision row, like a route_export_failed route.
		expect( receipt.discoveryDiagnostics.filter( ( row: { url: string } ) => row.url === 'https://example.test/docs.html/guide/' ) ).toEqual( [ {
			code: 'route_path_collision', url: 'https://example.test/docs.html/guide/', reason, unit: 'route', severity: 'error', path: 'website/docs.html/guide/index.html',
		} ] );
		expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( [ { url: 'https://example.test/docs.html/guide/', code: 'route_path_collision', reason } ] );
		expect( receipt.summary ).toMatchObject( { routesDiscovered: 3, routesCaptured: 2, routesFailed: 1, complete: false } );
		expect( readFileSync( join( outputDir, 'website/docs.html' ), 'utf8' ) ).toContain( 'Docs' );
	} );

	it( 'reports evidence blocks capture lost on a saved page as block findings and keeps the page', () => {
		const loss = { code: 'disclosure_unrestored', reason: 'Disclosure baseline restoration unproven: no unique panel', unit: 'block', severity: 'error', profile: 'desktop' };
		const { outputDir, options } = fixture( { home: { desktop: page( 'Home' ), blockLosses: [ loss ] } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toEqual( [ { ...loss, url: 'https://example.test/' } ] );
		expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( [] );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 1, routesFailed: 0 } );
		expect( existsSync( join( outputDir, 'website/index.html' ) ) ).toBe( true );
	} );

	it( 'fails closed on an integrity error', () => {
		const { options } = fixture( { home: { desktop: page( 'Home' ) }, about: { desktop: page( 'About' ) } } );
		const resolveDocumentSelection = () => { throw new IntegrityError( 'identity mismatch' ); };
		expect( () => exportWebsiteCapture( { ...options, resolveDocumentSelection } ) ).toThrow( 'identity mismatch' );
		const programmerError = () => { throw new TypeError( 'undefined is not a function' ); };
		expect( () => exportWebsiteCapture( { ...options, resolveDocumentSelection: programmerError } ) ).toThrow( TypeError );
	} );

	it( 'still fails the capture when the entrypoint route cannot be exported', () => {
		const { options } = fixture( { home: { desktop: page( 'Home' ) }, about: { desktop: page( 'About' ) } } );
		expect( () => exportWebsiteCapture( { ...options, resolveDocumentSelection: fail( 'Home' ) } ) )
			.toThrow( 'Source homepage https://example.test/ was not captured: cannot export Home' );
	} );

	it( 'records stage failures on a route with saved HTML as route_capture_degraded and keeps the page', () => {
		const { outputDir, options } = fixture( { home: { desktop: page( 'Home' ), mobile: page( 'Home phone' ), failures: [ 'scrolled screenshot timed out' ] } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.routes ).toHaveLength( 1 );
		expect( receipt.discoveryDiagnostics ).toContainEqual( {
			code: 'route_capture_degraded', url: 'https://example.test/', reason: 'mobile/screenshot-scrolled: scrolled screenshot timed out',
			unit: 'route', severity: 'warning', metrics: { failedStages: 1 },
		} );
		expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( [] );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 1, routesFailed: 0, complete: true } );
		expect( existsSync( join( outputDir, 'website/index.html' ) ) ).toBe( true );
	} );

	it( 'keeps a declared profile without its document as an incomplete profile finding, not a failed route', () => {
		const { outputDir, options } = fixture( { home: { desktop: page( 'Home' ), failures: [ 'HTTP 403' ] } } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toEqual( [ {
			code: 'route_profile_uncaptured', url: 'https://example.test/', reason: 'mobile/screenshot-scrolled: HTTP 403', unit: 'profile', severity: 'error', profile: 'mobile',
		} ] );
		expect( missingRoutes( receipt.discoveryDiagnostics ) ).toEqual( [] );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 1, routesFailed: 0, complete: false } );
		expect( existsSync( join( outputDir, 'website/index.html' ) ) ).toBe( true );
	} );

	it( 'ships the desktop document alone when the phone identity was sent to a separate mobile site', () => {
		// A stale phone document from an earlier run is at the conventional path.
		const { outputDir, options } = fixture( { home: { desktop: page( 'Desktop route' ), mobile: page( 'Stale phone document' ) } } );
		const manifestPath = join( outputDir, 'screenshots/manifest.json' );
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) );
		manifest.entries[ 'https://example.test/' ].phoneSentTo = 'https://example.test/m/';
		writeFileSync( manifestPath, JSON.stringify( manifest ) );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( {
			code: 'phone_redirect_desktop_only', url: 'https://example.test/', unit: 'profile', severity: 'warning',
		} ) );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 1, routesFailed: 0 } );
		const html = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
		expect( html ).toContain( 'Desktop route' );
		expect( html ).not.toContain( 'Stale phone document' );
	} );

	it( 'exports a dual-document page whose stylesheet has a browser-dropped invalid selector list', () => {
		const invalid = '.form input:not:[type="submit"],.form textarea{color:red}';
		const { outputDir, options } = fixture( { home: {
			desktop: '<html><head><style>.shell{margin:0}</style></head><body><nav id="nav">Menu</nav><main><h1>Desktop</h1></main></body></html>',
			mobile: `<html><head><style>.shell{margin:0}</style><style>#nav{color:blue}${ invalid }</style></head><body><header><p>Phone header</p></header><main><h1>Phone</h1></main></body></html>`,
		} } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics.some( ( row: { code: string } ) => [ 'route_export_failed', 'stylesheet_unparseable' ].includes( row.code ) ) ).toBe( false );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 1, routesFailed: 0 } );
		const html = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
		expect( html ).toContain( 'Phone header' );
		expect( html ).toContain( invalid );
	} );

	it( 'keeps the rest of a device stylesheet that holds an invalid declaration', () => {
		const sheet = ( color: string ) => `<style id="site">#nav{--tone -hover:1;--tone:${ color };color:var(--tone)}.shell{margin:0}</style>`;
		const { outputDir, options } = fixture( { home: {
			desktop: `<html><head>${ sheet( 'red' ) }</head><body><nav id="nav">Menu</nav><main><h1>Desktop</h1></main></body></html>`,
			mobile: `<html><head>${ sheet( 'blue' ) }</head><body><header id="nav">Phone menu</header><main><h1>Phone</h1></main></body></html>`,
		} } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics.some( ( row: { code: string } ) => row.code === 'stylesheet_unparseable' ) ).toBe( false );
		const html = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
		expect( html ).toContain( '--tone:red' );
		expect( html ).toContain( '--tone:blue' );
	} );

	it( 'leaves an unparseable author stylesheet unprojected and still exports the page', () => {
		const broken = '#nav{color:red}}';
		const { outputDir, options } = fixture( { home: {
			desktop: '<html><head><style>.shell{margin:0}</style></head><body><nav id="nav">Menu</nav><main><h1>Desktop</h1></main></body></html>',
			mobile: `<html><head><style>.shell{margin:0}</style><style>${ broken }</style></head><body><header><p>Phone header</p></header><main><h1>Phone</h1></main></body></html>`,
		} } );
		const receipt = JSON.parse( readFileSync( exportWebsiteCapture( options ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( {
			code: 'stylesheet_unparseable', url: 'https://example.test/', unit: 'stylesheet', severity: 'warning',
		} ) );
		expect( receipt.discoveryDiagnostics.some( ( row: { code: string } ) => row.code === 'route_export_failed' ) ).toBe( false );
		const html = readFileSync( join( outputDir, 'website/index.html' ), 'utf8' );
		expect( html ).toContain( 'Phone' );
		expect( html ).not.toContain( broken );
		expect( receipt.summary ).toMatchObject( { routesCaptured: 1, routesFailed: 0 } );
	} );
} );
