import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { exportWebsiteCapture } from './capture-export.js';
import { MIN_PARALLEL_ROUTES, precollectCapturedRoutes, routeWorkerScript } from './capture-export-parallel.js';

const roots: string[] = [];
afterEach( () => { for ( const root of roots.splice( 0 ) ) rmSync( root, { recursive: true, force: true } ); } );

const ROUTES = MIN_PARALLEL_ROUTES;

function capture(): string {
	const root = mkdtempSync( join( tmpdir(), 'liberation-parallel-export-' ) );
	roots.push( root );
	for ( const directory of [ 'screenshots', 'html', 'html-mobile', 'html-tablet', 'media' ] ) mkdirSync( join( root, directory ) );
	const entries: Record<string, unknown> = {};
	// A downloaded image named by the page and by its captured dialog, which export localizes in both.
	const image = 'https://neutral.test/photos/a.png';
	writeFileSync( join( root, 'media', 'a.png' ), 'a' );
	writeFileSync( join( root, 'media-stubs.json' ), JSON.stringify( { version: 1, stubs: { [ image ]: { status: 'success', attempts: 1, localPath: join( root, 'media', 'a.png' ), updatedAt: '2026-12-21T00:00:00.000Z' } } } ) );
	const panel = `<div id="panel" role="dialog"><img src="${ image }" alt="A"></div>`;
	const interactions = { schema: 'blocks-engine-capture/interaction-states/v2', sourceUrl: 'https://neutral.test/page-1', viewport: { width: 1440, height: 900 }, capturedAt: '2026-12-21T00:00:00.000Z', initialDialogs: [],
		states: [ { status: 'captured', trigger: { selector: '#open', tag: 'button', id: 'open', ariaHaspopup: 'dialog', dataBindings: {} }, dialog: { selector: '#panel', tag: 'div', id: 'panel', role: 'dialog', ariaModal: true, html: panel, htmlBytes: panel.length, htmlTruncated: false } } ] };
	for ( let route = 0; route < ROUTES; route++ ) {
		const url = `https://neutral.test/${ route ? `page-${ route }` : '' }`;
		// Like a browser capture, the entrypoint records its profiles, one with a third device document.
		entries[ url ] = { slug: String( route ), html: `html/${ route }.html`, ...( route ? {} : { profiles: { desktop: { viewport: { width: 1440, height: 900 } }, tablet: { html: 'html-tablet/0.html' } } } ), ...( route === 1 ? { interactions } : {} ) };
		for ( const [ directory, device ] of [ [ 'html', 'desktop' ], [ 'html-mobile', 'mobile' ] ] ) writeFileSync( join( root, directory, `${ route }.html` ),
			`<!doctype html><html><head><title>Route ${ route }</title><style>.${ device } h1{color:${ device === 'desktop' ? 'navy' : 'teal' }}</style></head><body class="${ device }"><nav><a href="/page-${ ( route + 1 ) % ROUTES || 1 }">Next</a></nav><main><h1>${ device } route ${ route }</h1>${ device === 'mobile' ? '<button>Menu</button>' : '<p>Desktop column</p>' }${ route === 1 ? `<img src="${ image }" alt=""><button id="open" aria-haspopup="dialog">Open</button>` : '' }</main><footer>Shared footer</footer></body></html>` );
	}
	writeFileSync( join( root, 'html-tablet', '0.html' ), '<!doctype html><html><head><title>Route 0</title></head><body class="tablet"><main><h1>tablet route 0</h1></main></body></html>' );
	// The third route cannot be exported: its page exceeds the file limit.
	writeFileSync( join( root, 'html', '2.html' ), `<!doctype html><html><head><title>Large</title></head><body><main><h1>Large</h1><p>${ 'x'.repeat( 40_000 ) }</p></main></body></html>` );
	writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
	return root;
}

function tree( root: string ): Record<string, string> {
	const files: Record<string, string> = {};
	const walk = ( directory: string ) => {
		for ( const entry of readdirSync( directory, { withFileTypes: true } ) ) {
			const path = join( directory, entry.name );
			if ( entry.isDirectory() ) walk( path );
			else files[ relative( root, path ) ] = readFileSync( path, 'utf8' );
		}
	};
	walk( join( root, 'website' ) );
	files[ 'interaction-states.json' ] = readFileSync( join( root, 'interaction-states.json' ), 'utf8' );
	const receipt = JSON.parse( readFileSync( join( root, 'capture-receipt.json' ), 'utf8' ) );
	files[ 'capture-receipt.json' ] = JSON.stringify( { routes: receipt.routes, diagnostics: receipt.discoveryDiagnostics ?? receipt.diagnostics } );
	return files;
}

it( 'exports the same site from routes collected in worker threads as from inline collection', async () => {
	const options = { sourceUrl: 'https://neutral.test/', platform: 'neutral', summary: { routesCaptured: ROUTES, routesFailed: 0 }, failures: [], limits: { maxFileBytes: 20_000 } };
	const serial = capture();
	exportWebsiteCapture( { ...options, outputDir: serial } );
	const parallel = capture();
	const precollected = await precollectCapturedRoutes( { ...options, outputDir: parallel } );
	expect( precollected?.routes.size ).toBe( ROUTES );
	try {
		exportWebsiteCapture( { ...options, outputDir: parallel, precollectedRoutes: precollected!.routes } );
	} finally {
		precollected!.release();
	}
	const expected = tree( serial );
	expect( Object.keys( expected ) ).toEqual( expect.arrayContaining( [ 'website/index.html', 'website/page-3/index.html' ] ) );
	expect( expected[ 'capture-receipt.json' ] ).toContain( 'route_export_failed' );
	expect( expected[ 'interaction-states.json' ] ).toContain( 'src=\\"/media/a.png\\"' );
	expect( tree( parallel ) ).toEqual( expected );
}, 120_000 );

it( 'reuses source slideshow media when a second export stages the same worker routes', async () => {
	const outputDir = capture();
	const manifestPath = join( outputDir, 'screenshots', 'manifest.json' );
	const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) );
	const image = 'https://neutral.test/photos/a.png';
	manifest.entries[ 'https://neutral.test/page-1' ].interactions.components = [ {
		kind: 'carousel', selector: '#slides', status: 'captured', initial: 'slide-0', states: [], transitions: [],
		slideshow: { initial: 0, active: 0, slots: [ '#slide' ], navigation: [], views: [],
			frames: [ { id: 'slide-0', html: `<img src="${ image }">`, media: [ { asset: image } ] } ] },
	} ];
	writeFileSync( manifestPath, JSON.stringify( manifest ) );
	const options = { outputDir, sourceUrl: 'https://neutral.test/', platform: 'neutral', summary: { routesCaptured: ROUTES, routesFailed: 0 }, failures: [] };
	const precollected = await precollectCapturedRoutes( options );
	try {
		const build = () => {
			exportWebsiteCapture( { ...options, precollectedRoutes: precollected!.routes } );
			return {
				interactions: readFileSync( join( outputDir, 'interaction-states.json' ), 'utf8' ),
				assets: readFileSync( join( outputDir, 'asset-evidence.json' ), 'utf8' ),
			};
		};
		const first = build();
		expect( build() ).toEqual( first );
	} finally {
		precollected!.release();
	}
}, 120_000 );

it( 'finds the built route worker from the bundle, the tsc build and the source', () => {
	const root = mkdtempSync( join( tmpdir(), 'liberation-route-worker-' ) );
	roots.push( root );
	mkdirSync( join( root, 'src', 'lib' ), { recursive: true } );
	mkdirSync( join( root, 'dist', 'lib' ), { recursive: true } );
	const built = join( root, 'dist', 'lib', 'capture-export-route-worker.js' );
	writeFileSync( built, '' );
	const source = pathToFileURL( join( root, 'src', 'lib', 'capture-export-parallel.ts' ) ).href;
	const bundle = join( root, 'dist', 'capture-engine.bundle.mjs' );
	// The bundle build points import.meta.url at the source file.
	expect( routeWorkerScript( source, bundle ) ).toEqual( { url: pathToFileURL( built ), tsx: false } );
	const tsc = join( root, 'dist', 'lib', 'capture-export-parallel.js' );
	expect( routeWorkerScript( pathToFileURL( tsc ).href, tsc ) ).toEqual( { url: pathToFileURL( built ), tsx: false } );
	expect( routeWorkerScript( source, join( root, 'src', 'lib', 'capture-export-parallel.ts' ) ) ).toEqual( { url: new URL( './capture-export-route-worker.ts', source ), tsx: true } );
	// A bundle without the built worker collects inline instead of starting workers that cannot load.
	rmSync( built );
	expect( routeWorkerScript( source, bundle ) ).toBeUndefined();
} );
