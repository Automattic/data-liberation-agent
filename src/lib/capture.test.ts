import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SectionSpec } from './replicate/section-extract.js';
import { SectionSpecsStore } from './replicate/section-specs-store.js';
import { MediaStubStore } from './resume-state/index.js';

const { captureScreenshotsMock } = vi.hoisted( () => ( {
	captureScreenshotsMock: vi.fn( async ( { urls }: { urls: string[] } ) => ( {
		urls,
		captured: 1,
		skipped: 0,
		failed: 0,
		durationMs: 1,
	} ) ),
} ) );

vi.mock( './media-fetch/safe-fetch.js', async ( importOriginal ) => ( {
	...await importOriginal< typeof import('./media-fetch/safe-fetch.js') >(),
	safeFetch: vi.fn( async ( url: string ) => ( { finalUrl: url, status: 200 } ) ),
} ) );

const { buildTemplateGroupsMock } = vi.hoisted( () => ( { buildTemplateGroupsMock: vi.fn() } ) );
vi.mock( './template-grouping/fingerprint.js', async ( importOriginal ) => {
	const actual = await importOriginal< typeof import('./template-grouping/fingerprint.js') >();
	buildTemplateGroupsMock.mockImplementation( actual.buildTemplateGroups );
	return { ...actual, buildTemplateGroups: buildTemplateGroupsMock };
} );

vi.mock( './detect-platform/index.js', () => ( {
	detect: vi.fn( async () => ( { platform: 'generic' } ) ),
} ) );

vi.mock( './screenshot/screenshotter.js', () => ( {
	captureScreenshots: captureScreenshotsMock,
} ) );

vi.mock( './entry-navigation.js', () => ( {
	renderedEntryNavigation: vi.fn( async () => [] as string[] ),
} ) );

vi.mock( './site-preview.js', () => ( {
	captureSitePreview: vi.fn( async () => ( { path: 'website/site-preview.png', width: 1200, height: 900, origin: 'portable_render' } ) ),
} ) );

vi.mock( './capture-export.js', () => ( {
	exportWebsiteCapture: vi.fn( ( { outputDir }: { outputDir: string } ) => {
		mkdirSync( outputDir, { recursive: true } );
		const path = join( outputDir, 'capture-receipt.json' );
		writeFileSync( path, JSON.stringify( { source: { url: 'https://example.com/' }, routes: [] } ) );
		return path;
	} ),
} ) );

vi.mock( './media-fetch/media.js', async ( importOriginal ) => ( {
	...( await importOriginal< typeof import( './media-fetch/media.js' ) >() ),
	downloadMedia: vi.fn( async ( url: string, outputDir: string ) => {
		if ( url.endsWith( 'failed.jpg' ) ) {
			return { localPath: null, error: 'download failed' };
		}
		mkdirSync( outputDir, { recursive: true } );
		const localPath = join( outputDir, `${ url.includes( 'mobile' ) ? 'mobile' : 'desktop' }.jpg` );
		writeFileSync( localPath, url );
		return { localPath, error: null };
	} ),
} ) );

import { existsSync } from 'node:fs';
import { safeFetch } from './media-fetch/safe-fetch.js';
import { renderedEntryNavigation } from './entry-navigation.js';
import { spreadSample } from './route-budget.js';
import { RouteTimeBudget } from './capture-time-budget.js';
import { captureWebsite, IncompleteCaptureError } from './capture.js';
import { DEFAULT_CAPTURE_TIME_BUDGET_MS } from './route-budget.js';
import { isUsableCapture } from './capture-usability.js';
import { DEFAULT_REFERENCE_SAMPLE } from './capture/config.js';
import { downloadCaptureSectionMedia } from './capture/section-media.js';
import type { CaptureProgress } from './capture.js';
import { exportWebsiteCapture } from './capture-export.js';
import { captureSitePreview } from './site-preview.js';
import * as reference from './fidelity/reference.js';
import type { ScreenshotOpts } from './screenshot/types.js';

const root = join( process.cwd(), '.tmp-test', 'capture-section-media' );
const sourceUrl = 'https://example.com/';

function section( images: Array< { url: string } > ): SectionSpec {
	return {
		sectionIndex: 0,
		images,
		cells: [],
	} as unknown as SectionSpec;
}

describe( 'downloadCaptureSectionMedia', () => {
	afterEach( () => rmSync( root, { recursive: true, force: true } ) );

	it( 'downloads deduplicated desktop and mobile section media and records failures', async () => {
		SectionSpecsStore.load( root ).set(
			sourceUrl,
			[
				section( [
					{ url: 'https://cdn.example.com/desktop.jpg' },
					{ url: 'https://cdn.example.com/failed.jpg' },
				] ),
			]
		);
		SectionSpecsStore.loadMobile( root ).set(
			sourceUrl,
			[
				section( [
					{ url: 'https://cdn.example.com/desktop.jpg' },
					{ url: 'https://cdn.example.com/mobile.jpg' },
				] ),
			]
		);

		expect( await downloadCaptureSectionMedia( root, [ sourceUrl ] ) ).toBe( 2 );
		expect( Object.fromEntries( MediaStubStore.load( root ).list() ) ).toMatchObject( {
			'https://cdn.example.com/desktop.jpg': { status: 'success' },
			'https://cdn.example.com/mobile.jpg': { status: 'success' },
			'https://cdn.example.com/failed.jpg': { status: 'error', error: 'download failed' },
		} );
	} );

	it( 'starts no downloads past the time budget deadline and records nothing for them', async () => {
		SectionSpecsStore.load( root ).set( sourceUrl, [ section( [ { url: 'https://cdn.example.com/desktop.jpg' } ] ) ] );
		expect( await downloadCaptureSectionMedia( root, [ sourceUrl ], Date.now() - 1 ) ).toBe( 0 );
		// Not marked failed, so a resumed capture still attempts it.
		expect( Object.fromEntries( MediaStubStore.load( root ).list() ) ).toEqual( {} );
	} );

	it( 'does not download empty or self-referential page URLs as section media', async () => {
		SectionSpecsStore.load( root ).set(
			sourceUrl,
			[
				section( [
					{ url: sourceUrl },
					{ url: 'https://example.com' },
					{ url: '   ' },
					{ url: 'https://cdn.example.com/desktop.jpg' },
				] ),
			]
		);
		SectionSpecsStore.loadMobile( root ).set(
			sourceUrl,
			[ section( [ { url: 'https://example.com/about' } ] ) ]
		);

		expect(
			await downloadCaptureSectionMedia( root, [ sourceUrl, 'https://example.com/about' ] )
		).toBe( 1 );
		expect( Object.fromEntries( MediaStubStore.load( root ).list() ) ).toEqual( {
			'https://cdn.example.com/desktop.jpg': expect.objectContaining( { status: 'success' } ),
		} );
	} );

	it( 'downloads media referenced only by captured gallery frame HTML', async () => {
		const manifestDir = join( root, 'screenshots' );
		mkdirSync( manifestDir, { recursive: true } );
		writeFileSync( join( manifestDir, 'manifest.json' ), JSON.stringify( {
			entries: { [ sourceUrl ]: { interactions: { states: [ { kind: 'gallery', gallery: { inline: { frames: [ { html: '<figure><img src="https://cdn.example.com/frame-only.jpg" srcset="https://cdn.example.com/frame,one.jpg 1x, https://cdn.example.com/frame-two.jpg 2x"></figure>' } ] } } } ] } } },
		} ) );

		expect( await downloadCaptureSectionMedia( root, [ sourceUrl ] ) ).toBe( 3 );
		expect( MediaStubStore.load( root ).get( 'https://cdn.example.com/frame-only.jpg' )?.status ).toBe( 'success' );
		expect( MediaStubStore.load( root ).get( 'https://cdn.example.com/frame,one.jpg' )?.status ).toBe( 'success' );
		expect( MediaStubStore.load( root ).get( 'https://cdn.example.com/frame-two.jpg' )?.status ).toBe( 'success' );
	} );

	it( 'downloads images shown only inside an opened or first-visit dialog', async () => {
		mkdirSync( join( root, 'screenshots' ), { recursive: true } );
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( {
			entries: { [ sourceUrl ]: { interactions: {
				states: [ { status: 'captured', dialog: { html: '<div role="dialog"><img src="//cdn.example.com/size-chart.jpg"></div>' } }, { status: 'click-failed' } ],
				initialDialogs: [ { status: 'captured', dialog: { html: '<div role="dialog"><img src="https://cdn.example.com/offer.jpg"></div>' } } ],
			} } },
		} ) );

		expect( await downloadCaptureSectionMedia( root, [ sourceUrl ] ) ).toBe( 2 );
		for ( const name of [ 'size-chart', 'offer' ] ) expect( MediaStubStore.load( root ).get( `https://cdn.example.com/${ name }.jpg` )?.status ).toBe( 'success' );
	} );
} );

describe( 'captureWebsite fluid learning', () => {
	it( 'detects Blogger and enumerates structured content after a throttled entry retries', async () => {
		const { createServer } = await import( 'node:http' );
		const actualFetch = await vi.importActual< typeof import('./media-fetch/safe-fetch.js') >( './media-fetch/safe-fetch.js' );
		const actualDetection = await vi.importActual< typeof import('./detect-platform/index.js') >( './detect-platform/index.js' );
		const { detect } = await import( './detect-platform/index.js' );
		const { bloggerAdapter } = await import( '../adapters/blogger/index.js' );
		let requests = 0;
		const server = createServer( ( _request, response ) => {
			requests++;
			if ( requests === 1 ) {
				response.writeHead( 429, { 'Retry-After': '1' } );
				response.end( 'Throttled' );
			} else {
				response.writeHead( 200, { 'Content-Type': 'text/html' } );
				response.end( '<html><head><meta name="generator" content="Blogger"></head><body>Blog</body></html>' );
			}
		} );
		await new Promise<void>( resolve => server.listen( 0, '127.0.0.1', resolve ) );
		const url = `http://127.0.0.1:${ ( server.address() as import('node:net').AddressInfo ).port }/`;
		const outputDir = join( process.cwd(), '.tmp-test', 'capture-throttled-entry' );
		const enumerate = vi.fn( async () => ( { entries: [], diagnostics: [] } ) );
		vi.mocked( safeFetch ).mockImplementationOnce( actualFetch.safeFetch );
		vi.mocked( detect ).mockImplementationOnce( actualDetection.detect );
		try {
			const result = await captureWebsite( { url, outputDir, trustedOrigins: [ url ], templateClusters: true }, {
				findAdapter: platform => platform === 'blogger' ? {
					...bloggerAdapter,
					discover: async () => ( { urls: [] } ),
					structuredContent: { ...bloggerAdapter.structuredContent!, enumerate },
				} : null,
			} );
			expect( requests ).toBe( 2 );
			expect( enumerate ).toHaveBeenCalledOnce();
			expect( result.provenance.platform ).toBe( 'blogger' );
			expect( JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ).source.detection ).toMatchObject( {
				platform: 'blogger', signals: expect.arrayContaining( [ expect.stringMatching( /Blogger/i ) ] ),
			} );
		} finally {
			await new Promise<void>( ( resolve, reject ) => server.close( error => error ? reject( error ) : resolve() ) );
			rmSync( outputDir, { recursive: true, force: true } );
			buildTemplateGroupsMock.mockClear();
		}
	} );
	it( 'admits client-rendered entry navigation before deep inventory routes under the time budget', async () => {
		const root = join( process.cwd(), '.tmp-test', 'capture-rendered-navigation' );
		const menu = [ 'https://example.com/about-us', 'https://example.com/contact' ];
		const inventory = [ ...Array.from( { length: 30 }, ( _, i ) => `https://example.com/blog/article-${ i }` ), ...menu ];
		vi.mocked( safeFetch ).mockResolvedValueOnce( { finalUrl: sourceUrl, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( '<div id="app"></div>' ) } );
		const createCollector = reference.createReferenceCollector;
		const collectorSpy = vi.spyOn( reference, 'createReferenceCollector' ).mockImplementationOnce( ( ...args ) => ( { ...createCollector( ...args ), observe: vi.fn() } ) );
		const admitted: string[] = [];
		captureScreenshotsMock.mockImplementationOnce( async input => {
			const opts = input as ScreenshotOpts;
			const timeBudget = opts.timeBudget!;
			let now = timeBudget.abandonAt - timeBudget.timeBudgetMs;
			const budget = new RouteTimeBudget( timeBudget, sourceUrl, () => now );
			const pending = [ ...opts.urls ];
			while ( pending.length ) {
				const url = pending.shift()!;
				if ( ! budget.admits( url, 1 ) ) break;
				budget.start( url ); admitted.push( url );
				if ( url === sourceUrl ) {
					const page = { content: async () => `<nav>${ menu.map( href => `<a href="${ href }">Menu</a>` ).join( '' ) }</nav>` };
					await opts.observeSource?.( page as any, url, 'desktop', [] );
				}
				now += 10_000; budget.finish( url );
				pending.splice( 0, pending.length, ...( opts.prioritizePendingRoutes?.( pending ) ?? pending ) );
			}
			return { urls: admitted, captured: admitted.length, skipped: 0, failed: 0, durationMs: 1 };
		} );
		try {
			await captureWebsite( { url: sourceUrl, outputDir: root, timeBudgetMs: 240_000 }, {
				findAdapter: () => ( { id: 'generic', discover: async () => ( { urls: inventory.map( url => ( { url } ) ) } ) } as any ),
			} );
			expect( admitted.slice( 0, 3 ) ).toEqual( [ sourceUrl, ...menu ] );
			expect( admitted.length ).toBeLessThan( inventory.length );
		} finally {
			collectorSpy.mockRestore();
			rmSync( root, { recursive: true, force: true } );
		}
	} );
	it( 'admits entry navigation destinations ahead of a truncated listing inventory', async () => {
		const root = join( process.cwd(), '.tmp-test', 'capture-entry-navigation' );
		const source = 'https://example.com/';
		const menu = [ '/about/work/', '/support/overview/', '/contact/children/', '/information/materials/', '/information/library/' ].map( path => new URL( path, source ).href );
		const inventory = [ '/news/', ...Array.from( { length: 24 }, ( _, i ) => `/news/article-${ i + 1 }/` ), ...menu.map( url => new URL( url ).pathname ) ];
		const html = `<header><a href="${ menu[ 3 ] }">Materials</a></header><nav><a href="${ menu[ 2 ] }">Contact</a></nav><main><a href="/news/">News</a></main><footer><a href="${ menu[ 1 ] }">Support</a><a href="${ menu[ 0 ] }">About</a></footer><div role="navigation"><a href="${ menu[ 4 ] }">Library</a></div>`;
		vi.mocked( safeFetch ).mockResolvedValueOnce( { finalUrl: source, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( html ) } );
		captureScreenshotsMock.mockImplementationOnce( async input => {
			const { urls, timeBudget } = input as { urls: string[]; timeBudget: ConstructorParameters<typeof RouteTimeBudget>[ 0 ] };
			let now = timeBudget.abandonAt - timeBudget.timeBudgetMs;
			const budget = new RouteTimeBudget( timeBudget, source, () => now );
			const admitted: string[] = [];
			for ( const url of urls ) {
				if ( ! budget.admits( url, 1 ) ) break;
				budget.start( url ); admitted.push( url ); now += 10_000; budget.finish( url );
			}
			return { urls: admitted, captured: admitted.length, skipped: 0, failed: 0, durationMs: 1 };
		} );
		try {
			await captureWebsite( { url: source, outputDir: root, timeBudgetMs: 240_000 }, {
				findAdapter: () => ( { id: 'generic', discover: async () => ( { urls: inventory.map( url => ( { url: new URL( url, source ).href, type: 'page' } ) ) } ) } as any ),
			} );
			const admitted = ( captureScreenshotsMock.mock.results.at( -1 )!.value as Promise<{ urls: string[] }> );
			const result = await admitted;
			expect( result.urls ).toContain( source );
			expect( result.urls.filter( url => menu.includes( url ) ) ).toEqual( menu );
			expect( result.urls.length ).toBeLessThan( inventory.length + 1 );
			expect( inventory.filter( url => url.startsWith( '/news/article-' ) ).some( url => !result.urls.includes( new URL( url, source ).href ) ) ).toBe( true );
		} finally { rmSync( root, { recursive: true, force: true } ); }
	} );
	afterEach( () => {
		captureScreenshotsMock.mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );
	it( 'carries adapter document ownership into seeds, capture and export without inferring a generic subpath scope', async () => {
		const scopedSource = 'https://example.com/tenant';
		const routeScope = { origin: 'https://example.com', pathPrefixes: ['/tenant'], ignoredQueryParams: ['max-results'] };
		await captureWebsite( { url: `${scopedSource}?max-results=7`, outputDir: root }, {
			findAdapter: () => ( { id: 'neutral', routeScope: () => routeScope,
				discover: async () => ( { urls: [ {url: `${scopedSource}/about?view=one&max-results=7`}, {url: `${scopedSource}/about?view=one`}, {url: 'https://example.com/'}, {url: 'https://example.com/tenant-two'} ] } ),
			} ),
		} );
		expect( captureScreenshotsMock ).toHaveBeenLastCalledWith( expect.objectContaining( { routeScope, urls: [ scopedSource, `${scopedSource}/about?view=one` ] } ) );
		expect( exportWebsiteCapture ).toHaveBeenLastCalledWith( expect.objectContaining( { sourceUrl: scopedSource, routeScope } ) );
	} );

	it( 'reports adapter-excluded application routes without capturing them', async () => {
		const { odooAdapter } = await import( '../adapters/odoo/index.js' );
		const excluded = [ '/web/login', '/web/signup', '/web/reset_password' ].map( path => `https://example.com${path}` );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, {
			findAdapter: () => ( { ...odooAdapter, discover: async () => ( { urls: [ ...excluded, 'https://example.com/shop' ].map( url => ( { url } ) ) } ) } ),
		} );
		expect( captureScreenshotsMock ).toHaveBeenLastCalledWith( expect.objectContaining( { urls: [ sourceUrl, 'https://example.com/shop' ] } ) );
		expect( result.discoveryDiagnostics.filter( row => row.code === 'route_outside_adapter_scope' ).map( row => row.url ) ).toEqual( excluded );
	} );

	it.each( [
		{ option: undefined, expected: true, label: 'defaults to enabled' },
		{ option: false, expected: false, label: 'supports explicit opt-out' },
	] )( '$label', async ( { option, expected } ) => {
		await captureWebsite(
			{
				url: sourceUrl,
				outputDir: root,
				...( option === undefined ? {} : { learnFluid: option } ),
			},
			{
				findAdapter: () => ( {
					id: 'generic',
					platform: 'generic',
					discover: async () => ( { urls: [] } ),
					extract: async () => ( { title: '', content: '' } ),
				} ),
			}
		);

		expect( captureScreenshotsMock ).toHaveBeenCalledWith(
			expect.objectContaining( { learnFluid: expected } )
		);
	} );

	it.each( [
		{ option: 1, expected: 1, label: 'freezes an explicit reference sample inline' },
		{ option: 3, expected: 3, label: 'honors an explicit reference sample' },
		{ option: 'all' as const, expected: undefined, label: "freezes every route with referenceSample 'all'" },
	] )( '$label', async ( { option, expected } ) => {
		await captureWebsite(
			{ url: sourceUrl, outputDir: root, ...( option === undefined ? {} : { referenceSample: option } ) },
			{
				findAdapter: () => ( {
					id: 'generic',
					platform: 'generic',
					discover: async () => ( { urls: Array.from( { length: 9 }, ( _, i ) => ( { url: `${ sourceUrl }page-${ i }` } ) ) } ),
					extract: async () => ( { title: '', content: '' } ),
				} ),
			}
		);
		const call = captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as { referenceSampleUrls?: readonly string[] };
		if ( expected === undefined ) expect( call.referenceSampleUrls ).toBeUndefined();
		else {
			expect( call.referenceSampleUrls ).toHaveLength( expected );
			expect( call.referenceSampleUrls ).toContain( sourceUrl );
		}
	} );

	it( 'defers the reference by default: no route admits as a reference route', async () => {
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, {
			findAdapter: () => ( {
				id: 'generic',
				platform: 'generic',
				discover: async () => ( { urls: Array.from( { length: 3 }, ( _, i ) => ( { url: `${ sourceUrl }page-${ i }` } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		const call = captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as { referenceSampleUrls?: readonly string[] };
		// An empty sample is what memory admission and the collector read as "no reference pages".
		expect( call.referenceSampleUrls ).toEqual( [] );
		expect( result.reference ).toEqual( { status: 'pending' } );
	} );

	it.each( [ 0, -1, 1.5 ] )( 'rejects referenceSample %s before any browser starts', async ( referenceSample ) => {
		await expect(
			captureWebsite(
				{ url: sourceUrl, outputDir: root, referenceSample },
				{
					findAdapter: () => ( {
						id: 'generic',
						platform: 'generic',
						discover: async () => ( { urls: [] } ),
						extract: async () => ( { title: '', content: '' } ),
					} ),
				}
			)
		).rejects.toThrow( 'referenceSample must be a positive integer' );
		expect( captureScreenshotsMock ).not.toHaveBeenCalled();
	} );
} );

describe( 'captureWebsite completeness', () => {
	afterEach( () => {
		vi.mocked( exportWebsiteCapture ).mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );

	it( 'records preview failure without failing an otherwise complete capture', async () => {
		vi.mocked( captureSitePreview ).mockRejectedValueOnce( new Error( 'Preview browser failed' ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, {
			findAdapter: () => ( { id: 'generic', platform: 'generic', discover: async () => ( { urls: [] } ), extract: async () => ( { title: '', content: '' } ) } ),
		} );
		expect( result.complete ).toBe( true );
		expect( JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ).preview ).toEqual( { status: 'failed', reason: 'Preview browser failed' } );
	} );

	it( 'says the capture is incomplete when exported output links to uncaptured routes', async () => {
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( ( { outputDir } ) => {
			mkdirSync( outputDir, { recursive: true } );
			writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( { source: { url: sourceUrl }, routes: [] } ) );
			writeFileSync(
				join( outputDir, 'diagnostics.json' ),
				JSON.stringify( {
					unresolvedAnchors: [
						{
							sourceUrl,
							url: 'https://example.com/hyundai-i30n',
							reason: 'target route was not captured',
						},
					],
				} )
			);
			return join( outputDir, 'capture-receipt.json' );
		} );

		const result = await captureWebsite(
			{ url: sourceUrl, outputDir: root },
			{
				findAdapter: () => ( {
					id: 'generic',
					platform: 'generic',
					discover: async () => ( { urls: [] } ),
					extract: async () => ( { title: '', content: '' } ),
				} ),
			}
		);

		expect( result.complete ).toBe( false );
		expect( result.summary.complete ).toBe( false );
		expect( result.unresolvedAnchors ).toEqual( [
			{
				sourceUrl,
				url: 'https://example.com/hyundai-i30n',
				reason: 'target route was not captured',
			},
		] );
	} );

	it( 'preserves source-absent link diagnostics in a complete strict capture', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl ], captured: 1, skipped: 1, failed: 0, durationMs: 1 } );
		mkdirSync( join( root, 'html' ), { recursive: true } );
		mkdirSync( join( root, 'screenshots' ), { recursive: true } );
		writeFileSync( join( root, 'html', 'home.html' ), '<h1>Home</h1><a href="/gone">Gone</a>' );
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( {
			version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' }, 'https://example.com/gone': {} },
		} ) );
		writeFileSync( join( root, 'screenshots', 'failures.json' ), JSON.stringify( [ { url: 'https://example.com/gone', error: 'HTTP 404' } ] ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, strict: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ { url: 'https://example.com/gone', type: 'page' } ] } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		expect( result.complete ).toBe( true );
		expect( result.summary.complete ).toBe( true );
		expect( result.unresolvedAnchors ).toEqual( [ { sourceUrl, url: 'https://example.com/gone', reason: 'target route is absent at source' } ] );
	} );

	it( 'reports a captured entrypoint and a structured missing route when one of twelve routes fails', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const others = Array.from( { length: 11 }, ( _, index ) => `https://example.com/p${ index }` );
		const failed = others[ 3 ]!;
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl, ...others ], captured: 11, skipped: 0, failed: 1, durationMs: 1 } );
		mkdirSync( join( root, 'html' ), { recursive: true } );
		mkdirSync( join( root, 'screenshots' ), { recursive: true } );
		const entries: Record< string, { html?: string } > = {};
		for ( const [ index, url ] of [ sourceUrl, ...others ].entries() ) {
			if ( url === failed ) { entries[ url ] = {}; continue; }
			writeFileSync( join( root, 'html', `page-${ index }.html` ), `<h1>Page ${ index }</h1>` );
			entries[ url ] = { html: `html/page-${ index }.html` };
		}
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		writeFileSync( join( root, 'screenshots', 'failures.json' ), JSON.stringify( [
			{ url: failed, viewport: 'desktop', stage: 'goto', error: 'Navigation timeout of 30000 ms exceeded', attempt: 4 },
		] ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, {
			findAdapter: () => ( { id: 'generic', platform: 'generic', discover: async () => ( { urls: others.map( url => ( { url, type: 'page' } ) ) } ), extract: async () => ( { title: '', content: '' } ) } ),
		} );
		expect( result.complete ).toBe( false );
		expect( result.entrypointCaptured ).toBe( true );
		expect( result.summary.entrypointCaptured ).toBe( true );
		expect( result.missingRoutes ).toEqual( [ { url: failed, code: 'route_capture_failed', reason: 'desktop/goto: Navigation timeout of 30000 ms exceeded' } ] );
		expect( isUsableCapture( result ) ).toBe( true );
	} );

	it( 'ships a capture the source refused after its entrypoint as a partial site with the refusal evidence', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		const { SourceBlockedClientError } = await import( './source-request-governor.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const blocked = new SourceBlockedClientError( { origin: 'https://example.com', requestsBeforeFirstRefusal: 10, firstRefusalAt: '2026-11-04T00:00:00.000Z' } );
		captureScreenshotsMock.mockImplementationOnce( async options => {
			( options as import('./screenshot/types.js').ScreenshotOpts ).governors!.forOrigin( sourceUrl ).blockedClient = blocked;
			return { urls: [ sourceUrl ], captured: 1, skipped: 0, failed: 0, durationMs: 1, routeDiagnostics: [ { code: blocked.code, url: sourceUrl, reason: blocked.message, ...blocked.evidence } ] };
		} );
		mkdirSync( join( root, 'html' ), { recursive: true } );
		mkdirSync( join( root, 'screenshots' ), { recursive: true } );
		writeFileSync( join( root, 'html', 'home.html' ), '<main><h1>Fixture</h1></main>' );
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, {
			findAdapter: () => ( { id: 'generic', discover: async () => ( { urls: [] } ) } ),
		} );
		expect( result ).toMatchObject( { complete: false, entrypointCaptured: true, resumable: true } );
		const receipt = JSON.parse( readFileSync( join( root, 'capture-receipt.json' ), 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toContainEqual( expect.objectContaining( { code: 'source_blocked_client', requestsBeforeFirstRefusal: 10, firstRefusalAt: blocked.evidence.firstRefusalAt } ) );
		expect(receipt.summary).toMatchObject({ complete: false, resumable: true, stopReason: 'source_blocked_client', sourceRequests: [expect.objectContaining({ stopReason: 'source_blocked_client' })] });
	} );

	it( 'counts a route saved with a failed stage as captured and a route export dropped as failed', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const degraded = 'https://example.com/degraded';
		const dropped = 'https://example.com/dropped';
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl, degraded, dropped ], captured: 3, skipped: 0, failed: 0, durationMs: 1 } );
		for ( const directory of [ 'html', 'html-mobile', 'screenshots' ] ) mkdirSync( join( root, directory ), { recursive: true } );
		const entries: Record< string, { html: string } > = {};
		for ( const [ index, url ] of [ sourceUrl, degraded, dropped ].entries() ) {
			writeFileSync( join( root, 'html', `page-${ index }.html` ), `<h1>${ url === dropped ? 'Dropped' : 'Page' } ${ index }</h1>` );
			// Every declared profile produced its document; only a later stage failed.
			writeFileSync( join( root, 'html-mobile', `page-${ index }.html` ), `<h1>Phone ${ index }</h1>` );
			entries[ url ] = { html: `html/page-${ index }.html` };
		}
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		writeFileSync( join( root, 'screenshots', 'failures.json' ), JSON.stringify( [
			{ url: degraded, viewport: 'mobile', stage: 'screenshot-scrolled', error: 'screenshot timeout', attempt: 1 },
		] ) );
		const documentSelection = ( documents: Record< string, string > ) => {
			if ( documents.desktop?.includes( 'Dropped' ) ) throw new Error( 'cannot export page' );
			return undefined;
		};
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, referenceSample: 1 }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic', liberation: { documentSelection },
				discover: async () => ( { urls: [ degraded, dropped ].map( url => ( { url, type: 'page' } ) ) } ), extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		const { routesDiscovered, routesCaptured, routesSkipped, routesFailed } = result.summary;
		expect( { routesDiscovered, routesCaptured, routesSkipped, routesFailed } ).toEqual( { routesDiscovered: 3, routesCaptured: 2, routesSkipped: 0, routesFailed: 1 } );
		expect( routesCaptured + routesSkipped + routesFailed ).toBeLessThanOrEqual( routesDiscovered );
		expect( result.missingRoutes ).toEqual( [ { url: dropped, code: 'route_export_failed', reason: 'cannot export page' } ] );
		expect( result.complete ).toBe( false );
		expect( isUsableCapture( result ) ).toBe( true );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		expect( receipt.discoveryDiagnostics.map( ( row: { code: string; url: string } ) => [ row.code, row.url ] ) ).toEqual( [
			[ 'route_capture_degraded', degraded ], [ 'route_export_failed', dropped ],
		] );
		// The findings travel inside the website artifact an importer receives.
		const sourceFindings = JSON.parse( readFileSync( join( root, 'website', 'source-findings.json' ), 'utf8' ) );
		expect( sourceFindings ).toEqual( {
			schema: 'static-site-importer/source-findings/v1',
			entrypoint: 'index.html',
			complete: false,
			usable: true,
			summary: { routes_discovered: 3, routes_captured: 2, routes_failed: 1, routes_omitted: 0, unresolved_anchors: 0, omitted_findings: 0 },
			findings: [
				{ code: 'route_capture_degraded', severity: 'warning', unit: 'route', loss_class: 'degraded_unit', location: { url: degraded }, message: expect.stringContaining( 'screenshot timeout' ), metrics: { failedStages: 1 }, owning_layer: 'data-liberation-agent' },
				{ code: 'route_export_failed', severity: 'error', unit: 'route', loss_class: 'omitted_unit', location: { url: dropped }, message: 'cannot export page', owning_layer: 'data-liberation-agent' },
			],
		} );
		const reference = JSON.parse( readFileSync( join( root, 'fidelity-reference.json' ), 'utf8' ) );
		expect( reference.capture.map( ( file: { path: string } ) => file.path ) ).toContain( 'website/source-findings.json' );
		expect( existsSync( join( root, 'website', 'capture-findings.json' ) ) ).toBe( false );
	} );

	it( 'records off-origin inventory URLs the browser capture dropped without counting them as missing', async () => {
		const offOrigin = 'https://cdn.other.test/landing';
		captureScreenshotsMock.mockImplementationOnce( async ( { urls } ) => ( {
			urls: urls.filter( url => url !== offOrigin ), captured: 1, skipped: 0, failed: 0, durationMs: 1,
			routeDiagnostics: [ { code: 'route_off_origin', url: offOrigin, reason: 'discovered URL is outside the entry origin https://example.com', unit: 'route', severity: 'warning' } ],
		} ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ { url: offOrigin, type: 'page' } ] } ), extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		const offOriginRow = { code: 'route_off_origin', url: offOrigin, reason: 'discovered URL is outside the entry origin https://example.com', unit: 'route', severity: 'warning' };
		expect( result.discoveryDiagnostics ).toEqual( [ offOriginRow ] );
		expect( vi.mocked( exportWebsiteCapture ).mock.calls.at( -1 )?.[ 0 ].discoveryDiagnostics ).toEqual( [ offOriginRow ] );
		expect( result.summary ).toMatchObject( { routesDiscovered: 1, routesCaptured: 1, routesFailed: 0 } );
		expect( result.missingRoutes ).toEqual( [] );
		expect( result.complete ).toBe( true );
	} );

	it( 'rejects a capture whose entrypoint failed, whatever happened to other routes', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const other = 'https://example.com/other';
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl, other ], captured: 1, skipped: 0, failed: 1, durationMs: 1 } );
		mkdirSync( join( root, 'html' ), { recursive: true } );
		mkdirSync( join( root, 'screenshots' ), { recursive: true } );
		writeFileSync( join( root, 'html', 'other.html' ), '<h1>Other</h1>' );
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( {
			version: 1, entries: { [ sourceUrl ]: {}, [ other ]: { html: 'html/other.html' } },
		} ) );
		writeFileSync( join( root, 'screenshots', 'failures.json' ), JSON.stringify( [ { url: sourceUrl, viewport: 'desktop', stage: 'goto', error: 'HTTP 403', attempt: 1 } ] ) );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false }, {
			findAdapter: () => ( { id: 'generic', platform: 'generic', discover: async () => ( { urls: [ { url: other, type: 'page' } ] } ), extract: async () => ( { title: '', content: '' } ) } ),
		} ) ).rejects.toThrow( `Source homepage ${ sourceUrl } was not captured: desktop/goto: HTTP 403` );
	} );

	it( 'counts discovered routes over the same route set as captured, skipped and failed', async () => {
		const other = 'https://example.com/other';
		const unscheduled = [ 'https://example.com/a', 'https://example.com/b', 'https://example.com/c' ];
		captureScreenshotsMock.mockResolvedValueOnce( {
			urls: [ sourceUrl, other ], captured: 1, skipped: 0, failed: 1, durationMs: 1,
			linkedPageCoverage: {
				limits: { maxPages: 2, maxDepth: 8, timeoutMs: 1_800_000 },
				requiredUrls: [ sourceUrl, other, ...unscheduled ],
				scheduled: 2,
				diagnostics: unscheduled.map( url => ( { code: 'linked_page_budget_exhausted', url, reason: 'maxPages=2 exhausted; 2 addresses scheduled' } ) ),
			},
		} as Awaited< ReturnType< typeof captureScreenshotsMock > > );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false }, {
			findAdapter: () => ( { id: 'generic', platform: 'generic', discover: async () => ( { urls: [] } ), extract: async () => ( { title: '', content: '' } ) } ),
		} );
		const { routesDiscovered, routesCaptured, routesSkipped, routesFailed } = result.summary;
		expect( { routesDiscovered, routesCaptured, routesSkipped, routesFailed } ).toEqual( { routesDiscovered: 2, routesCaptured: 1, routesSkipped: 0, routesFailed: 1 } );
		expect( routesCaptured + routesSkipped + routesFailed ).toBeLessThanOrEqual( routesDiscovered );
		// Unscheduled routes stay visible as diagnostics and keep the capture incomplete.
		expect( result.discoveryDiagnostics.map( row => row.url ) ).toEqual( unscheduled );
		expect( result.complete ).toBe( false );
	} );

	it( 'rejects in strict mode so programmatic callers fail closed', async () => {
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( ( { outputDir } ) => {
			mkdirSync( outputDir, { recursive: true } );
			writeFileSync( join( outputDir, 'capture-receipt.json' ), JSON.stringify( { source: { url: sourceUrl }, routes: [] } ) );
			writeFileSync(
				join( outputDir, 'diagnostics.json' ),
				JSON.stringify( {
					unresolvedAnchors: [
						{
							sourceUrl,
							url: 'https://example.com/missing',
							reason: 'target route was not captured',
						},
					],
				} )
			);
			return join( outputDir, 'capture-receipt.json' );
		} );

		await expect(
			captureWebsite(
				{ url: sourceUrl, outputDir: root, strict: true },
				{
					findAdapter: () => ( {
						id: 'generic',
						platform: 'generic',
						discover: async () => ( { urls: [] } ),
						extract: async () => ( { title: '', content: '' } ),
					} ),
				}
			)
		).rejects.toBeInstanceOf( IncompleteCaptureError );
	} );
} );

describe( 'captureWebsite route budget', () => {
	const store = Array.from( { length: 3_000 }, ( _, index ) => `https://example.com/product/item-${ index }/` );
	const storeAdapter = () => ( {
		findAdapter: () => ( {
			id: 'generic', platform: 'generic',
			discover: async () => ( { urls: store.map( url => ( { url, type: 'product' } ) ) } ),
			extract: async () => ( { title: '', content: '' } ),
		} ),
	} );
	const capturedUrls = () => ( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as { urls: string[] } ).urls;
	afterEach( () => {
		captureScreenshotsMock.mockClear();
		vi.mocked( exportWebsiteCapture ).mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );

	it( 'sends the whole inventory to deadline admission without a default count cap', async () => {
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, storeAdapter() );
		const call = captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as { urls: string[]; limit?: number; timeBudget: { timeBudgetMs: number; projectAdmission: boolean } };
		expect( DEFAULT_CAPTURE_TIME_BUDGET_MS ).toBe( 17 * 60_000 );
		expect( call.urls ).toHaveLength( store.length + 1 );
		expect( call.urls[ 0 ] ).toBe( sourceUrl );
		expect( call.limit ).toBeUndefined();
		expect( call.timeBudget ).toMatchObject( { timeBudgetMs: DEFAULT_CAPTURE_TIME_BUDGET_MS, projectAdmission: true } );
		expect( result.summary ).toMatchObject( { routesOmitted: 0, routesFailed: 0 } );
		expect( result.complete ).toBe( true );
	} );

	it( 'selects the same routes, entrypoint first, for the same inventory', async () => {
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 7 }, storeAdapter() );
		const first = capturedUrls();
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 7 }, storeAdapter() );
		expect( capturedUrls() ).toEqual( first );
		expect( first ).toHaveLength( 7 );
		expect( first[ 0 ] ).toBe( sourceUrl );
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 1 }, storeAdapter() );
		expect( capturedUrls() ).toEqual( [ sourceUrl ] );
	} );

	it.each( [ 'client-rendered', 'aria' ] )( 'keeps three %s navigation destinations ahead of 270 product routes under a budget of 20', async ( landmarks ) => {
		const navigation = [ 'sell', 'contact-us', 'consignment' ].map( path => `${ sourceUrl }${ path }/` );
		const products = store.slice( 0, 270 );
		const inventory = [ ...products, ...navigation ];
		const header = 'div role="banner"';
		const footer = 'div role="contentinfo"';
		const close = ( tag: string ) => tag.split( ' ' )[ 0 ];
		const html = `<${ header }><a href="/sell">Sell</a><a href="/contact-us/">Contact</a></${ close( header ) }>` +
			`<${ footer }><a href="/consignment/">Consignment</a><a href="/sell/">Sell</a></${ close( footer ) }>` +
			'<main><a href="/product/item-1/">Featured product</a></main>';
		const adapter = {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: inventory.map( url => ( { url, type: 'page' } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		};
		let first: string[] | undefined;
		for ( let run = 0; run < 2; run++ ) {
			vi.mocked( safeFetch ).mockResolvedValueOnce( { finalUrl: sourceUrl, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( landmarks === 'client-rendered' ? '<html><body><div id="app"></div><script src="/app.js"></script></body></html>' : html ) } );
			vi.mocked( renderedEntryNavigation ).mockClear();
			vi.mocked( renderedEntryNavigation ).mockResolvedValueOnce( navigation );
			const result = await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 20 }, adapter );
			expect( renderedEntryNavigation ).toHaveBeenCalledTimes( landmarks === 'client-rendered' ? 1 : 0 );
			vi.mocked( renderedEntryNavigation ).mockReset().mockResolvedValue( [] );
			const selected = capturedUrls();
			expect( selected ).toHaveLength( 20 );
			expect( selected.slice( 0, 4 ) ).toEqual( [ sourceUrl, ...navigation ] );
			expect( result.summary.routesOmitted ).toBe( 254 );
			if ( first ) expect( selected ).toEqual( first );
			first = selected;
		}
	} );

	it( "captures the whole inventory with routeLimit 'all'", async () => {
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 'all' }, storeAdapter() );
		const call = captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as { urls: string[]; limit?: number };
		expect( call.urls ).toHaveLength( store.length + 1 );
		expect( call.limit ).toBeUndefined();
		expect( result.summary.routesOmitted ).toBe( 0 );
		expect( result.discoveryDiagnostics.filter( row => row.code === 'route_omitted_by_budget' ) ).toEqual( [] );
	} );

	it.each( [ 0, -1, 1.5, 'some' ] )( 'rejects routeLimit %s before any fetch or browser', async ( routeLimit ) => {
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: routeLimit as number }, storeAdapter() ) )
			.rejects.toThrow( "routeLimit must be a positive integer or 'all'" );
		expect( captureScreenshotsMock ).not.toHaveBeenCalled();
	} );

	it( 'probes frontier aliases even when grouping never samples them and the route budget is full', async () => {
		const linked = `${ sourceUrl }?sort_by=best-selling`;
		captureScreenshotsMock.mockImplementationOnce( async ( options ) => {
			const opts = options as ScreenshotOpts;
			expect( opts.groupLinkedRoutes ).toBeUndefined();
			vi.mocked( safeFetch ).mockResolvedValueOnce( {
				finalUrl: linked, status: 200, headers: new Headers( { 'content-type': 'text/html' } ),
				body: Buffer.from( `<link rel="canonical" href="${ sourceUrl }">` ),
			} );
			const aliases = await opts.probeLinkedRouteAliases!( [ linked ] );
			expect( aliases ).toEqual( [ { url: linked, canonicalUrl: sourceUrl } ] );
			expect( vi.mocked( safeFetch ).mock.calls.at( -1 )?.[ 1 ]?.governors ).toBeDefined();
			const { LinkedFrontier } = await import( './screenshot/linked-frontier.js' );
			const frontier = new LinkedFrontier( { capturePageLimit: 1 } );
			frontier.admit( sourceUrl, 0, Date.now(), 'inventory' );
			frontier.registerAliases( aliases );
			expect( frontier.admit( linked, 1 ) ).toBe( false );
			// A later stage that rediscovers the link must not turn it back into an omission.
			return { urls: options.urls, captured: 1, skipped: 0, failed: 0, durationMs: 1, linkedPageCoverage: frontier.coverage(),
				routeDiagnostics: [ { code: 'route_omitted_by_budget', url: linked, reason: 'browser window spent' } ] };
		} );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 1 }, storeAdapter() );
		expect( result.discoveryDiagnostics.filter( row => row.url === linked ).map( row => row.code ) ).toEqual( [ 'route_alias_canonical' ] );
	} );

	it( 'counts frontier budget omissions once and keeps them out of failure and completeness', async () => {
		const linked = 'https://example.com/linked-only/';
		captureScreenshotsMock.mockImplementationOnce( async ( { urls }: { urls: string[] } ) => ( {
			urls, captured: urls.length, skipped: 0, failed: 0, durationMs: 1,
			linkedPageCoverage: {
				limits: { maxPages: 256, maxDepth: 8, timeoutMs: 1_800_000 },
				requiredUrls: [ ...urls, linked, store[ 1 ]! ],
				scheduled: urls.length,
				// One linked route is new; the other is an inventory route the
				// initial selection already omitted.
				diagnostics: [ linked, store[ 1 ]! ].map( url => ( { code: 'route_omitted_by_budget', url, reason: 'Outside the route budget of 3 routes' } ) ),
			},
		} ) as Awaited< ReturnType< typeof captureScreenshotsMock > > );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 3 }, storeAdapter() );
		expect( capturedUrls() ).toHaveLength( 3 );
		expect( result.summary ).toMatchObject( { routesDiscovered: 3, routesCaptured: 3, routesFailed: 0, routesOmitted: store.length + 1 - 3 + 1 } );
		expect( result.discoveryDiagnostics.filter( row => row.url === store[ 1 ] ) ).toHaveLength( 1 );
		expect( result.discoveryDiagnostics.filter( row => row.url === linked ) ).toHaveLength( 1 );
		expect( result.complete ).toBe( true );
	} );

	it( 'keeps inventory action URLs out of the budget, failure and omission counts with one diagnostic each', async () => {
		const pages = [ 'https://example.com/shop/', 'https://example.com/?page=2', 'https://example.com/?s=query' ];
		const actions = [ 'https://example.com/?add-to-cart=12', 'https://example.com/post/?replytocom=5#respond', 'https://example.com/wp-login.php?action=logout' ];
		captureScreenshotsMock.mockImplementationOnce( async ( { urls }: { urls: string[] } ) => ( {
			urls, captured: urls.length, skipped: 0, failed: 0, durationMs: 1,
			linkedPageCoverage: {
				limits: { maxPages: 256, maxDepth: 8, timeoutMs: 1_800_000 },
				requiredUrls: urls, scheduled: urls.length,
				// The frontier refuses the same action link again when a page links it.
				diagnostics: [ { code: 'route_excluded_action_url', url: 'https://example.com/?add-to-cart=12', reason: 'State-changing action URL (query add-to-cart)' } ],
			},
		} ) as Awaited< ReturnType< typeof captureScreenshotsMock > > );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 4, strict: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ ...actions, ...pages, actions[ 0 ]! ].map( url => ( { url, type: 'page' } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		// Every budgeted slot goes to a page.
		expect( capturedUrls() ).toEqual( [ sourceUrl, ...pages ] );
		expect( result.discoveryDiagnostics.filter( row => row.code === 'route_excluded_action_url' ) ).toEqual( [
			{ code: 'route_excluded_action_url', url: 'https://example.com/?add-to-cart=12', reason: 'State-changing action URL (query add-to-cart)' },
			{ code: 'route_excluded_action_url', url: 'https://example.com/post/?replytocom=5', reason: 'State-changing action URL (query replytocom)' },
			{ code: 'route_excluded_action_url', url: 'https://example.com/wp-login.php?action=logout', reason: 'State-changing action URL (query action=logout)' },
		] );
		expect( result.summary ).toMatchObject( { routesDiscovered: 4, routesFailed: 0, routesOmitted: 0, complete: true } );
		expect( result.missingRoutes ).toEqual( [] );
	} );

	it( 'reports links to action URLs with their own reason and stays complete under strict', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const action = 'https://example.com/?add-to-cart=12';
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl ], captured: 1, skipped: 0, failed: 0, durationMs: 1 } );
		for ( const directory of [ 'html', 'screenshots' ] ) mkdirSync( join( root, directory ), { recursive: true } );
		writeFileSync( join( root, 'html', 'home.html' ), '<h1>Home</h1><a href="/?add-to-cart=12">Add to cart</a>' );
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' } } } ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, strict: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ { url: action, type: 'page' } ] } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		expect( capturedUrls() ).toEqual( [ sourceUrl ] );
		expect( result.unresolvedAnchors ).toEqual( [ { sourceUrl, url: action, reason: 'target is a state-changing action URL' } ] );
		expect( result.summary ).toMatchObject( { routesOmitted: 0, routesFailed: 0, complete: true } );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		expect( receipt.discoveryDiagnostics ).toEqual( [ { code: 'route_excluded_action_url', url: action, reason: 'State-changing action URL (query add-to-cart)' } ] );
	} );

	it( 'reports links to omitted routes with their own reason and stays complete under strict', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const kept = 'https://example.com/kept';
		const omitted = 'https://example.com/omitted';
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl, kept ], captured: 2, skipped: 0, failed: 0, durationMs: 1 } );
		for ( const directory of [ 'html', 'screenshots' ] ) mkdirSync( join( root, directory ), { recursive: true } );
		writeFileSync( join( root, 'html', 'home.html' ), '<h1>Home</h1><a href="/omitted">Omitted</a><a href="/kept">Kept</a>' );
		writeFileSync( join( root, 'html', 'kept.html' ), '<h1>Kept</h1>' );
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( {
			version: 1, entries: { [ sourceUrl ]: { html: 'html/home.html' }, [ kept ]: { html: 'html/kept.html' } },
		} ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 2, strict: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ omitted, kept ].map( url => ( { url, type: 'page' } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		expect( capturedUrls() ).toEqual( [ sourceUrl, kept ] );
		expect( result.unresolvedAnchors ).toEqual( [ { sourceUrl, url: omitted, reason: 'target route was omitted by the route budget' } ] );
		expect( result.summary ).toMatchObject( { routesOmitted: 1, routesFailed: 0, complete: true } );
		const receipt = JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) );
		expect( receipt.summary ).toMatchObject( { routesOmitted: 1, complete: true } );
		expect( receipt.discoveryDiagnostics ).toEqual( [ { code: 'route_omitted_by_budget', url: omitted, reason: 'Outside the route budget of 2 routes' } ] );
	} );
} );

describe( 'captureWebsite route selection', () => {
	// Ten listing pages, then a hundred posts, then three one-off templates at the end.
	const listings = Array.from( { length: 10 }, ( _, index ) => `https://example.com/page/${ index + 2 }/` );
	const posts = Array.from( { length: 100 }, ( _, index ) => `https://example.com/post-${ index }/` );
	const oneOffs = [ 'https://example.com/contact/', 'https://example.com/tabs/', 'https://example.com/landing/' ];
	const inventory = [ ...listings, ...posts, ...oneOffs ];
	const html = ( url: string ): string => {
		const main = url === sourceUrl ? '<section class="hero"><h1>Home</h1></section>'
			: url.includes( '/page/' ) ? '<ul class="cards"><li class="card">Card</li></ul>'
			: url.endsWith( '/contact/' ) ? '<form><input name="email"></form>'
			: url.endsWith( '/tabs/' ) ? '<div role="tablist"><button role="tab">One</button></div>'
			: url.endsWith( '/landing/' ) ? '<article class="post"><p>Landing</p></article>'
			: `<article class="post"><p>${ url }</p></article>`;
		const head = url.endsWith( '/landing/' ) ? '<style>.post{columns:2}</style>' : '';
		return `<html><head>${ head }</head><body><main>${ main }</main></body></html>`;
	};
	const serveHtml = () => vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( {
		finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( html( url ) ),
	} ) );
	const adapter = () => ( {
		findAdapter: () => ( {
			id: 'generic', platform: 'generic',
			discover: async () => ( { urls: inventory.map( url => ( { url, type: 'page' } ) ) } ),
			extract: async () => ( { title: '', content: '' } ),
		} ),
	} );
	const capturedUrls = () => ( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as { urls: string[] } ).urls;
	beforeEach( () => { vi.mocked( safeFetch ).mockClear(); buildTemplateGroupsMock.mockClear(); } );
	afterEach( () => {
		captureScreenshotsMock.mockClear();
		vi.mocked( safeFetch ).mockReset();
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( { finalUrl: url, status: 200 } ) as Awaited< ReturnType< typeof safeFetch > > );
		buildTemplateGroupsMock.mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );

	it.each( [ true, false ] )( 'explicit false disables clusters with structured content=%s', async ( structured ) => {
		serveHtml();
		const enumerate = vi.fn( async () => ( { entries: [], diagnostics: [] } ) );
		const platform = adapter().findAdapter();
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 6, templateClusters: false }, {
			findAdapter: () => ( { ...platform, ...( structured ? { structuredContent: {
				enumerate, bodyEquivalent: () => false, memberDocument: () => undefined,
				termArchiveUrl: () => sourceUrl, termName: () => undefined,
			} } : {} ) } ),
		} );
		expect( enumerate ).toHaveBeenCalledTimes( structured ? 1 : 0 );
		expect( buildTemplateGroupsMock ).not.toHaveBeenCalled();
		expect( capturedUrls() ).toEqual( spreadSample( [ sourceUrl, ...inventory ], 6 ) );
		expect( JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ).templateClustersDecision ).toEqual( { enabled: false, source: 'explicit' } );
	} );

	it( 'exports the same structured content index with and without template clusters', async () => {
		serveHtml();
		const permalink = posts[ 0 ]!;
		const archive = `${ sourceUrl }label/news/`;
		const entry = {
			permalink, slug: 'first-post', kind: 'post' as const, title: 'First post', contentHtml: '<p>First post body</p>',
			published: '2024-01-01', updated: '2024-01-01', author: 'Author', terms: [ 'News' ],
		};
		const platform = {
			...adapter().findAdapter(),
			discover: async () => ( { urls: [] } ),
			structuredContent: {
				enumerate: async () => ( { entries: [ entry ], diagnostics: [] } ),
				bodyEquivalent: () => false, memberDocument: () => undefined,
				termArchiveUrl: () => archive, termName: ( url: string ) => url === archive ? 'News' : undefined,
			},
		};
		const actualExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		const captureIndex = async ( templateClusters: boolean ) => {
			const outputDir = join( root, String( templateClusters ) );
			captureScreenshotsMock.mockImplementationOnce( async ( { urls } ) => {
				mkdirSync( join( outputDir, 'screenshots', 'html' ), { recursive: true } );
				const entries = Object.fromEntries( urls.map( ( url, index ) => {
					const path = `screenshots/html/${ index }.html`;
					writeFileSync( join( outputDir, path ), html( url ) );
					return [ url, { slug: `route-${ index }`, html: path } ];
				} ) );
				writeFileSync( join( outputDir, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
				return { urls, captured: urls.length, skipped: 0, failed: 0, durationMs: 1 };
			} );
			vi.mocked( exportWebsiteCapture ).mockImplementationOnce( actualExport.exportWebsiteCapture );
			await captureWebsite( { url: sourceUrl, outputDir, routeLimit: 'all', templateClusters }, { findAdapter: () => platform } );
			return JSON.parse( readFileSync( join( outputDir, 'website', 'content-index.json' ), 'utf8' ) );
		};
		const clustered = await captureIndex( true );
		expect( clustered.posts ).toEqual( [ expect.objectContaining( { permalink, title: entry.title, terms: entry.terms } ) ] );
		expect( clustered.terms ).toEqual( [ expect.objectContaining( { name: 'News', sourceUrl: archive } ) ] );
		expect( await captureIndex( false ) ).toEqual( clustered );
	} );

	it( 'uses BigCommerce template declarations for a small default route budget', async () => {
		const { bigcommerceAdapter } = await import( '../adapters/bigcommerce/index.js' );
		const fixture = JSON.parse( readFileSync( new URL( '../adapters/bigcommerce/fixture.json', import.meta.url ), 'utf8' ) );
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ),
			body: Buffer.from( fixture.documents[ new URL( url ).pathname ] ?? '' ),
		} ) );
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 4 }, {
			findAdapter: () => ( { ...bigcommerceAdapter, discover: async () => ( {
				urls: [ '/sample/', '/another/', '/catalog/', '/more/', '/about/', '/cart.php', '/login.php?action=login' ].map( path => ( { url: new URL( path, sourceUrl ).href } ) ),
			} ) } ),
		} );
		// Template clusters are on by default: after the entry's navigation target,
		// the declared product template's representative and verifier seed the
		// budget, so its members derive.
		expect( capturedUrls() ).toEqual( [ sourceUrl, `${ sourceUrl }about/`, `${ sourceUrl }sample/`, `${ sourceUrl }another/` ] );
	} );

	it( 'spends the budget on one route per template first with template-coverage', async () => {
		serveHtml();
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 6, routeSelection: 'template-coverage' }, adapter() );
		// Entrypoint, then representatives by group size (posts, listings, then one-offs in inventory order).
		expect( capturedUrls() ).toEqual( [ sourceUrl, posts[ 0 ], listings[ 0 ], ...oneOffs ] );
		const report = JSON.parse( readFileSync( join( root, 'template-groups.json' ), 'utf8' ) );
		expect( report ).toMatchObject( {
			schema: 'data-liberation-agent/template-groups/v1',
			coverage: { routes: inventory.length + 1, fingerprinted: inventory.length + 1, unfingerprinted: 0, groups: 6, singletons: 4 },
			selection: { mode: 'template-coverage', limit: 6, selected: 6, groupsRepresented: 6, groupsOmitted: [] },
		} );
		expect( JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ).templateGroups ).toEqual( {
			schema: 'data-liberation-agent/template-groups/v1', report: 'template-groups.json',
			routes: inventory.length + 1, fingerprinted: inventory.length + 1, unfingerprinted: 0, groups: 6, singletons: 4,
			selection: { mode: 'template-coverage', groupsRepresented: 6, groupsOmitted: 0 },
		} );
		expect( result.summary ).toMatchObject( { routesDiscovered: 6, routesOmitted: inventory.length + 1 - 6, routesFailed: 0 } );
		expect( result.complete ).toBe( true );
	} );

	it( 'groups the whole inventory when the route limit is all', async () => {
		serveHtml();
		await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 'all', routeSelection: 'template-coverage' }, adapter() );
		expect( buildTemplateGroupsMock.mock.calls.at( -1 )![ 0 ] ).toMatchObject( { limits: { maxRoutes: 'all' } } );
		const report = JSON.parse( readFileSync( join( root, 'template-groups.json' ), 'utf8' ) );
		expect( report ).toMatchObject( { limits: { maxRoutes: 'all' }, throttle: { events: 0 }, coverage: { routes: inventory.length + 1, fingerprinted: inventory.length + 1 } } );
	} );

	it( 'never fails the capture when grouping fails: one finding, discovery-order selection', async () => {
		serveHtml();
		buildTemplateGroupsMock.mockRejectedValueOnce( new Error( 'grouping exploded' ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 6, routeSelection: 'template-coverage', strict: true }, adapter() );
		expect( capturedUrls() ).toEqual( spreadSample( [ sourceUrl, ...inventory ], 6 ) );
		expect( result.discoveryDiagnostics.filter( row => row.code === 'template_grouping_unavailable' ) ).toEqual( [ {
			code: 'template_grouping_unavailable', url: sourceUrl,
			reason: 'Template grouping unavailable; routes were selected in discovery order: grouping exploded',
		} ] );
		expect( result.complete ).toBe( true );
		expect( isUsableCapture( result ) ).toBe( true );
		expect( existsSync( join( root, 'template-groups.json' ) ) ).toBe( false );
	} );

	it( 'falls back to discovery order for routes it could not fetch, without failing them', async () => {
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => {
			if ( url !== sourceUrl ) throw new Error( 'network down' );
			return { finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( html( url ) ) };
		} );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: false, routeLimit: 6, routeSelection: 'template-coverage' }, adapter() );
		expect( capturedUrls() ).toEqual( spreadSample( [ sourceUrl, ...inventory ], 6 ) );
		expect( JSON.parse( readFileSync( join( root, 'template-groups.json' ), 'utf8' ) ).coverage ).toEqual( { routes: inventory.length + 1, fingerprinted: 1, unfingerprinted: inventory.length, groups: 1, singletons: 1 } );
		expect( result.summary.routesFailed ).toBe( 0 );
		expect( result.complete ).toBe( true );
	} );

	it.each( [ true, undefined ] )( 'persists cluster verification with templateClusters=%s on a structured-content adapter', async ( templateClusters ) => {
		const posts = [ 'https://example.com/post-a/', 'https://example.com/post-b/', 'https://example.com/post-c/' ];
		const postHtml = ( url: string ): string => url === sourceUrl
			? '<html><head></head><body><main><section class="hero"><h1>Home</h1></section></main></body></html>'
			: `<html><head></head><body><main><article class="post"><h1>${ url }</h1><p>Body of ${ url }</p></article></main></body></html>`;
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( postHtml( url ) ),
		} ) );
		// The browser capture writes the captured documents and their manifest,
		// as the real capture does, so derivation runs over files on disk.
		captureScreenshotsMock.mockImplementationOnce( async ( { urls }: { urls: string[] } ) => {
			mkdirSync( join( root, 'screenshots', 'html' ), { recursive: true } );
			const entries: Record< string, { slug: string; html: string } > = {};
			urls.forEach( ( url, index ) => {
				writeFileSync( join( root, 'screenshots', 'html', `${ index }.html` ), postHtml( url ) );
				entries[ url ] = { slug: `route-${ index }`, html: `screenshots/html/${ index }.html` };
			} );
			writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			return { urls, captured: urls.length, skipped: 0, failed: 0, durationMs: 1 };
		} );
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 3, templateClusters }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				structuredContent: {
					enumerate: async () => ( { entries: [], diagnostics: [] } ),
					bodyEquivalent: () => false,
					memberDocument: () => undefined,
					termArchiveUrl: ( term: string ) => `${ sourceUrl }category/${ term }/`,
					termName: () => undefined,
				},
				discover: async () => ( { urls: posts.map( url => ( { url, type: 'page' } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		expect( JSON.parse( readFileSync( join( root, 'capture-receipt.json' ), 'utf8' ) ).templateClustersDecision ).toEqual( {
			enabled: true, source: templateClusters === true ? 'explicit' : 'default',
		} );
		// Entrypoint, the posts representative and its verification member.
		expect( capturedUrls() ).toEqual( [ sourceUrl, posts[ 0 ], posts[ 1 ] ] );
		const receipt = JSON.parse( readFileSync( join( root, 'template-clusters.json' ), 'utf8' ) );
		expect( receipt.clusters ).toHaveLength( 1 );
		expect( receipt.clusters[ 0 ] ).toMatchObject( { representative: posts[ 0 ], derived: [ { url: posts[ 2 ] } ] } );
		expect( receipt.clusters[ 0 ].verification ).toEqual( {
			url: posts[ 1 ], captured: true, equal: true,
			checks: { text: true, links: true, images: true, skeleton: true, headStyles: true, fluidRules: true },
		} );
	} );

	it( 'admits template seeds within the browser budget before navigation targets', async () => {
		// Four three-member templates offer eight seeds (representative and verifier)
		// against a budget of four. Each seed stands for its whole template, so the
		// seeds take the budget ahead of the two navigation singletons.
		const templates = [ 'article', 'section', 'aside', 'figure' ];
		const clusters = templates.flatMap( tag => [ 1, 2, 3 ].map( index => `${ sourceUrl }${ tag }-${ index }/` ) );
		const navigation = [ `${ sourceUrl }about/`, `${ sourceUrl }contact/` ];
		const page = ( url: string ): string => {
			const path = new URL( url ).pathname;
			const tag = templates.find( name => path.startsWith( `/${ name }-` ) );
			const main = url === sourceUrl ? '<section class="hero"><h1>Home</h1></section>'
				: tag ? `<${ tag } class="${ tag }-template"><h1>${ path }</h1><p>${ path }</p></${ tag }>`
				: path === '/about/' ? '<div class="team"><ul><li>Person</li></ul></div>'
				: '<form><input name="email"><textarea></textarea></form>';
			return `<html><head></head><body><header><nav><a href="/about/">About</a><a href="/contact/">Contact</a></nav></header><main>${ main }</main></body></html>`;
		};
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( page( url ) ),
		} ) );
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 4, templateClusters: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ ...clusters, ...navigation ].map( url => ( { url, type: 'page' } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		const report = JSON.parse( readFileSync( join( root, 'template-groups.json' ), 'utf8' ) );
		expect( report.groups.filter( ( group: { size: number } ) => group.size > 2 ) ).toHaveLength( templates.length );
		const selected = capturedUrls();
		expect( selected ).toHaveLength( 4 );
		expect( selected[ 0 ] ).toBe( sourceUrl );
		expect( selected.slice( 1 ).every( url => clusters.includes( url ) ) ).toBe( true );
	} );

	it( 'ranks the redirect target of a navigation link with the navigation it replaces', async () => {
		// The menu links /why-us/, which the source redirects to /our-core-values/.
		// The target is the page the menu shows, so it ranks as navigation: after
		// the template seeds, ahead of a singleton the menu does not link.
		const templates = [ 'article', 'section' ];
		const clusters = templates.flatMap( tag => [ 1, 2, 3 ].map( index => `${ sourceUrl }${ tag }-${ index }/` ) );
		const menu = `${ sourceUrl }why-us/`;
		const target = `${ sourceUrl }our-core-values/`;
		const other = `${ sourceUrl }other/`;
		const page = ( url: string ): string => {
			const path = new URL( url ).pathname;
			const tag = templates.find( name => path.startsWith( `/${ name }-` ) );
			const main = tag ? `<${ tag } class="${ tag }-template"><h1>${ path }</h1></${ tag }>`
				: url === other ? '<form><input name="email"></form>' : '<section class="hero"><h1>Home</h1></section>';
			return `<html><head></head><body><header><nav><a href="/why-us/">Why us</a></nav></header><main>${ main }</main></body></html>`;
		};
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( page( url ) ),
		} ) );
		let ranked: string[] = [];
		captureScreenshotsMock.mockImplementationOnce( async ( opts ) => {
			const { urls, onRouteAlias, prioritizePendingRoutes } = opts as unknown as ScreenshotOpts & { urls: string[] };
			onRouteAlias?.( menu, target );
			ranked = prioritizePendingRoutes!( [ ...clusters, other, target ] );
			return { urls, captured: 1, skipped: 0, failed: 0, durationMs: 1 };
		} );
		await captureWebsite( { url: sourceUrl, outputDir: root, templateClusters: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [ ...clusters, other, menu ].map( url => ( { url, type: 'page' } ) ) } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		const seeds = templates.length * 2;
		expect( ranked.slice( 0, seeds ).every( url => clusters.includes( url ) ) ).toBe( true );
		expect( ranked.slice( seeds, seeds + 2 ) ).toEqual( [ target, other ] );
	} );

	// #2464: a linked route grouped during capture forms a new group after
	// admission. Selection describes the routes the capture holds when the
	// report and receipt are written; the entry is held through its client
	// redirect to a route no group lists.
	it.each( [
		{ name: 'captured', captured: true, groupsOmitted: [] as string[] },
		{ name: 'not captured', captured: false, groupsOmitted: [ 't2' ] },
	] )( 'records template selection from the final held routes when a late group is $name', async ( { captured, groupsOmitted } ) => {
		const about = `${ sourceUrl }about`;
		const products = `${ sourceUrl }products`;
		const page = ( url: string ) => `<html><head></head><body><main>${ url === about ? '<div class="team"><ul><li>Person</li></ul></div>' : '<section class="hero"><h1>Home</h1></section>' }</main></body></html>`;
		vi.mocked( safeFetch ).mockImplementation( async ( url: string ) => ( {
			finalUrl: url, status: 200, headers: new Headers( { 'content-type': 'text/html' } ), body: Buffer.from( page( url ) ),
		} ) );
		captureScreenshotsMock.mockImplementationOnce( async ( opts ) => {
			const { urls, groupLinkedRoutes } = opts as unknown as ScreenshotOpts & { urls: string[] };
			await groupLinkedRoutes!( [ about ] );
			mkdirSync( join( root, 'screenshots', 'html' ), { recursive: true } );
			const entries: Record< string, { slug: string; html?: string; redirectedTo?: string } > = { [ sourceUrl ]: { slug: 'home', redirectedTo: products } };
			for ( const url of [ products, ...( captured ? [ about ] : [] ) ] ) {
				const slug = new URL( url ).pathname.slice( 1 );
				writeFileSync( join( root, 'screenshots', 'html', `${ slug }.html` ), page( url ) );
				entries[ url ] = { slug, html: `screenshots/html/${ slug }.html` };
			}
			writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
			return { urls: [ ...urls, products, ...( captured ? [ about ] : [] ) ], captured: captured ? 2 : 1, skipped: 0, failed: 0, durationMs: 1 };
		} );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit: 'all', routeSelection: 'template-coverage', templateClusters: true }, {
			findAdapter: () => ( {
				id: 'generic', platform: 'generic',
				discover: async () => ( { urls: [] } ),
				extract: async () => ( { title: '', content: '' } ),
			} ),
		} );
		const report = JSON.parse( readFileSync( join( root, 'template-groups.json' ), 'utf8' ) );
		expect( report.groups.map( ( group: { id: string; members: string[] } ) => [ group.id, group.members ] ) ).toEqual( [ [ 't1', [ sourceUrl ] ], [ 't2', [ about ] ] ] );
		expect( report.selection ).toMatchObject( { mode: 'template-coverage', groupsRepresented: 2 - groupsOmitted.length, groupsOmitted } );
		expect( JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ).templateGroups.selection )
			.toEqual( { mode: 'template-coverage', groupsRepresented: 2 - groupsOmitted.length, groupsOmitted: groupsOmitted.length } );
	} );

	it( 'rejects an unknown route selection before any fetch', async () => {
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, routeSelection: 'clusters' as never }, adapter() ) )
			.rejects.toThrow( 'routeSelection must be one of discovery-order, template-coverage' );
		expect( vi.mocked( safeFetch ) ).not.toHaveBeenCalled();
	} );
} );

describe( 'captureWebsite phase progress', () => {
	afterEach( () => {
		captureScreenshotsMock.mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );

	it( 'reports media acquisition separately from browser capture and export', async () => {
		const phases: string[] = [];
		await captureWebsite(
			{ url: sourceUrl, outputDir: root, onProgress: ( event ) => phases.push( event.phase ) },
			{
				findAdapter: () => ( {
					id: 'generic',
					platform: 'generic',
					discover: async () => ( { urls: [] } ),
					extract: async () => ( { title: '', content: '' } ),
				} ),
			}
		);

		expect( phases ).toEqual( [ 'discovering', 'capturing', 'media', 'finalizing', 'complete' ] );
	} );

	it( 'lists the routes selected for capture on the first capturing event', async () => {
		const events: CaptureProgress[] = [];
		await captureWebsite(
			{ url: sourceUrl, outputDir: root, onProgress: ( event ) => events.push( event ) },
			{
				findAdapter: () => ( {
					id: 'generic',
					platform: 'generic',
					discover: async () => ( { urls: [] } ),
					extract: async () => ( { title: '', content: '' } ),
				} ),
			}
		);

		const capturing = events.filter( ( event ) => event.phase === 'capturing' );
		expect( capturing[ 0 ] ).toMatchObject( { current: 0, total: capturing[ 0 ].urls?.length } );
		expect( capturing[ 0 ].urls ).toContain( sourceUrl );
		expect( capturing.slice( 1 ).every( ( event ) => event.urls === undefined ) ).toBe( true );
	} );
} );

describe( 'isUsableCapture policy', () => {
	it.each( [
		{ name: 'complete', complete: true, entrypointCaptured: true, failed: 0, usable: true },
		{ name: 'entrypoint captured with most routes failed', complete: false, entrypointCaptured: true, failed: 490, usable: true },
		{ name: 'entrypoint missing', complete: true, entrypointCaptured: false, failed: 0, usable: false },
	] )( '$name → $usable', ( { complete, entrypointCaptured, failed, usable } ) => {
		expect( isUsableCapture( {
			complete, entrypointCaptured,
			missingRoutes: Array.from( { length: failed }, () => ( { code: 'route_capture_failed' } ) ),
			summary: { routesDiscovered: 506 },
		} ) ).toBe( usable );
	} );
} );

describe( 'captureWebsite time budget', () => {
	const adapter = ( urls: string[] ) => ( {
		findAdapter: () => ( {
			id: 'generic', platform: 'generic',
			discover: async () => ( { urls: urls.map( url => ( { url, type: 'page' } ) ) } ),
			extract: async () => ( { title: '', content: '' } ),
		} ),
	} );
	afterEach( () => {
		captureScreenshotsMock.mockClear();
		vi.mocked( exportWebsiteCapture ).mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );

	it( 'passes the default time window and export limits when none is set', async () => {
		await captureWebsite( { url: sourceUrl, outputDir: root }, adapter( [] ) );
		expect( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] ).toHaveProperty( 'timeBudget.timeBudgetMs', DEFAULT_CAPTURE_TIME_BUDGET_MS );
		// Default byte limits, with room kept for what capture writes into website/ after export.
		expect( vi.mocked( exportWebsiteCapture ).mock.calls.at( -1 )![ 0 ].limits ).toEqual( { reservePostExport: true } );
	} );

	it.each( [ 7, 'all' ] as const )( 'lets explicit routeLimit %s override default time admission', async routeLimit => {
		await captureWebsite( { url: sourceUrl, outputDir: root, routeLimit }, adapter( [] ) );
		expect( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] ).not.toHaveProperty( 'timeBudget' );
	} );

	it( 'counts time-admission omissions as scope rather than failures', async () => {
		const omitted = 'https://example.com/omitted';
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl, omitted ], captured: 1, skipped: 0, failed: 0, durationMs: 1, routeDiagnostics: [ { code: 'route_omitted_by_budget', url: omitted, reason: 'projected cost exceeds remaining window' } ] } as never );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, adapter( [ omitted ] ) );
		expect( result.summary ).toMatchObject( { routesDiscovered: 1, routesCaptured: 1, routesOmitted: 1, routesFailed: 0 } );
		expect( result.complete ).toBe( true );
		expect( result.missingRoutes ).toEqual( [] );
	} );

	it( 'HTTP-acquires browser omissions even after the browser abandon deadline', async () => {
		const omitted = `${ sourceUrl }contact`;
		vi.mocked( safeFetch ).mockImplementation( async url => ( { finalUrl: url, status: 200,
			body: Buffer.from( '<html><body><article>Contact</article></body></html>' ), headers: new Headers( { 'content-type': 'text/html' } ) } ) as Awaited< ReturnType< typeof safeFetch > > );
		captureScreenshotsMock.mockImplementationOnce( async () => {
			await new Promise( resolve => setTimeout( resolve, 10 ) );
			return { urls: [ sourceUrl, omitted ], captured: 1, skipped: 0, failed: 0, durationMs: 10,
				routeDiagnostics: [ { code: 'route_omitted_by_budget', url: omitted, reason: 'browser window spent' } ] } as never;
		} );
		const dependencies = adapter( [ omitted ] );
		const base = dependencies.findAdapter();
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, timeBudgetMs: 1 }, {
			findAdapter: () => ( { ...base, acquisition: { id: 'neutral-server', variants: [ { id: 'desktop' } ], prepare: ( html: string ) => ( { html } ) } } ),
		} );
		expect( result.summary ).toMatchObject( { routesCaptured: 2, routesOmitted: 0 } );
		const manifest = JSON.parse( readFileSync( join( root, 'screenshots/manifest.json' ), 'utf8' ) );
		expect( manifest.entries[ omitted ].html ).toMatch( /^screenshots\/http\// );
		vi.mocked( safeFetch ).mockImplementation( async url => ( { finalUrl: url, status: 200 } ) as Awaited< ReturnType< typeof safeFetch > > );
	} );

	it( 'passes the budget window to capture and maxFileBytes to export', async () => {
		const before = Date.now();
		await captureWebsite( { url: sourceUrl, outputDir: root, timeBudgetMs: 600_000, maxFileBytes: 1024, maxTotalBytes: 4096, maxFiles: 7 }, adapter( [] ) );
		const { timeBudget } = captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] as unknown as { timeBudget: { timeBudgetMs: number; admitUntil: number; abandonAt: number } };
		expect( timeBudget.timeBudgetMs ).toBe( 600_000 );
		expect( timeBudget.abandonAt - timeBudget.admitUntil ).toBe( 60_000 );
		expect( timeBudget.abandonAt ).toBeGreaterThanOrEqual( before + 600_000 );
		expect( vi.mocked( exportWebsiteCapture ).mock.calls.at( -1 )![ 0 ].limits ).toEqual( { maxFileBytes: 1024, maxTotalBytes: 4096, maxFiles: 7, reservePostExport: true } );
	} );

	it( 'carries a per-route downstream reserve in the budget window', async () => {
		await captureWebsite( { url: sourceUrl, outputDir: root, timeBudgetMs: 600_000, routeReserveMs: 8_000 }, adapter( [] ) );
		expect( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] ).toHaveProperty( 'timeBudget.routeReserveMs', 8_000 );
	} );

	it( 'rejects invalid budgets and HTTP acquisition before any capture starts', async () => {
		for ( const timeBudgetMs of [ 0, 1.5 ] )
			await expect( captureWebsite( { url: sourceUrl, outputDir: root, timeBudgetMs }, adapter( [] ) ) ).rejects.toThrow( 'timeBudgetMs must be a positive integer' );
		for ( const routeReserveMs of [ -5, 1.5 ] )
			await expect( captureWebsite( { url: sourceUrl, outputDir: root, routeReserveMs }, adapter( [] ) ) ).rejects.toThrow( 'routeReserveMs must be a non-negative integer' );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, maxFileBytes: 0 }, adapter( [] ) ) ).rejects.toThrow( 'maxFileBytes must be a positive integer' );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, maxTotalBytes: 0 }, adapter( [] ) ) ).rejects.toThrow( 'maxTotalBytes must be a positive integer' );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, maxFiles: 1.5 }, adapter( [] ) ) ).rejects.toThrow( 'maxFiles must be a positive integer' );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, acquisition: 'http', timeBudgetMs: 1_000 }, adapter( [] ) ) ).rejects.toThrow( 'timeBudgetMs applies to browser acquisition only' );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, acquisition: 'http', routeReserveMs: 1_000 }, adapter( [] ) ) ).rejects.toThrow( 'routeReserveMs applies to browser acquisition only' );
		expect( captureScreenshotsMock ).not.toHaveBeenCalled();
	} );

	it( 'exports what was captured and reports budget-skipped routes as missing in the result and source-findings.json', async () => {
		const realExport = await vi.importActual< typeof import('./capture-export.js') >( './capture-export.js' );
		vi.mocked( exportWebsiteCapture ).mockImplementationOnce( realExport.exportWebsiteCapture );
		const others = Array.from( { length: 10 }, ( _, index ) => `https://example.com/p${ index }` );
		const skipped = others[ 9 ]!;
		const skippedRow = { code: 'route_capture_skipped_budget', url: skipped, reason: 'capture time budget 1ms: route admission closed 1ms into the capture, before this route started', unit: 'route' as const, severity: 'error' as const, metrics: { timeBudgetMs: 1 } };
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl, ...others ], captured: 10, skipped: 0, failed: 1, durationMs: 1, routeDiagnostics: [ skippedRow ] } as never );
		mkdirSync( join( root, 'html' ), { recursive: true } );
		mkdirSync( join( root, 'screenshots' ), { recursive: true } );
		const entries: Record< string, { html: string } > = {};
		for ( const [ index, url ] of [ sourceUrl, ...others ].entries() ) {
			if ( url === skipped ) continue;
			writeFileSync( join( root, 'html', `page-${ index }.html` ), `<h1>Page ${ index }</h1>` );
			entries[ url ] = { html: `html/page-${ index }.html` };
		}
		writeFileSync( join( root, 'screenshots', 'manifest.json' ), JSON.stringify( { version: 1, entries } ) );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root, timeBudgetMs: 1 }, adapter( others ) );
		expect( result.complete ).toBe( false );
		expect( result.entrypointCaptured ).toBe( true );
		expect( result.summary ).toMatchObject( { routesDiscovered: 11, routesCaptured: 10, routesFailed: 1 } );
		expect( result.missingRoutes ).toEqual( [ { url: skipped, code: 'route_capture_skipped_budget', reason: skippedRow.reason } ] );
		expect( isUsableCapture( result ) ).toBe( true );
		const findings = JSON.parse( readFileSync( join( root, 'website', 'source-findings.json' ), 'utf8' ) );
		expect( findings ).toMatchObject( {
			complete: false, usable: true,
			summary: { routes_discovered: 11, routes_captured: 10, routes_failed: 1 },
			findings: [ { code: 'route_capture_skipped_budget', severity: 'error', unit: 'route', loss_class: 'omitted_unit', location: { url: skipped }, message: skippedRow.reason, metrics: skippedRow.metrics } ],
		} );
	} );
} );

describe( 'captureWebsite device mode', () => {
	const adapter = ( liberation?: object ) => ( {
		findAdapter: () => ( {
			id: 'generic', platform: 'generic', ...( liberation ? { liberation } : {} ),
			discover: async () => ( { urls: [] } ),
			extract: async () => ( { title: '', content: '' } ),
		} ),
	} );
	afterEach( () => {
		captureScreenshotsMock.mockClear();
		vi.mocked( exportWebsiteCapture ).mockClear();
		rmSync( root, { recursive: true, force: true } );
	} );

	it( 'decides automatically by default and keeps both captures for adapter device documents', async () => {
		await captureWebsite( { url: sourceUrl, outputDir: root }, adapter() );
		expect( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] ).toMatchObject( { deviceMode: 'auto', deviceDocumentSelection: false } );
		await captureWebsite( { url: sourceUrl, outputDir: root, deviceMode: 'dual' }, adapter( { documentSelection: () => undefined } ) );
		expect( captureScreenshotsMock.mock.calls.at( -1 )![ 0 ] ).toMatchObject( { deviceMode: 'dual', deviceDocumentSelection: true } );
	} );

	it( 'carries the decision to export, the summary and the receipt', async () => {
		const decision = { mode: 'reflow-only' as const, requested: 'auto' as const, reason: 'the phone profile receives the same HTML and renders the same 12-element DOM, so its layout is CSS reflow', serverHtml: 'identical' as const, structure: { desktopElements: 12, phoneElements: 12, differingPaths: 0 } };
		captureScreenshotsMock.mockResolvedValueOnce( { urls: [ sourceUrl ], captured: 1, skipped: 0, failed: 0, durationMs: 1, deviceMode: decision } as never );
		const result = await captureWebsite( { url: sourceUrl, outputDir: root }, adapter() );
		expect( vi.mocked( exportWebsiteCapture ).mock.calls.at( -1 )![ 0 ] ).toMatchObject( { deviceMode: 'reflow-only', summary: { deviceMode: 'reflow-only' } } );
		expect( result.summary.deviceMode ).toBe( 'reflow-only' );
		expect( result.deviceMode ).toEqual( decision );
		expect( JSON.parse( readFileSync( result.captureReceiptPath, 'utf8' ) ).deviceMode ).toEqual( decision );
	} );

	it( 'rejects an unknown mode and HTTP acquisition before any capture starts', async () => {
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, deviceMode: 'phone' as never }, adapter() ) ).rejects.toThrow( 'deviceMode must be one of auto, dual, reflow-only' );
		await expect( captureWebsite( { url: sourceUrl, outputDir: root, acquisition: 'http', deviceMode: 'dual' }, adapter() ) ).rejects.toThrow( 'deviceMode applies to browser acquisition only' );
		expect( captureScreenshotsMock ).not.toHaveBeenCalled();
	} );
} );
