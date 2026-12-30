import { describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { captureScreenshots } from './screenshotter.js';
import { comparisonFailedAlike, probeDeviceMode } from './device-mode-probe.js';
import { SourceNavigationError } from '../source-navigation.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { compareBodyClasses, compareServerHtml, compareStructure, decideRouteMode, decideSiteMode, normalizeServerHtml, observeSwitchWidth, switchProbeIdentity, type SwitchRendering, withoutEmptyBodyMounts, replayableRequestHeaders, resampleSiteServerHtml, servedWidthRange, summarizeRouteDecisions } from './device-mode.js';
import type { ManifestEntry } from './manifest-queue.js';

describe( 'device-mode evidence', () => {
	it( 'never treats a timeout in both identities as the route having no phone document', () => {
		const timeout = () => Object.assign( new Error( 'route.fetch: Timeout 29990ms exceeded.' ), { name: 'TimeoutError' } );
		expect( comparisonFailedAlike( timeout(), timeout() ) ).toBe( false );
		expect( comparisonFailedAlike( new SourceNavigationError( 'Source navigation time budget exhausted' ), new SourceNavigationError( 'Source navigation time budget exhausted' ) ) ).toBe( false );
		expect( comparisonFailedAlike( new Error( 'the desktop document answered HTTP 404' ), new Error( 'the mobile document answered HTTP 404' ) ) ).toBe( true );
		expect( comparisonFailedAlike( new Error( 'the desktop document answered HTTP 404' ), new Error( 'the mobile document answered HTTP 500' ) ) ).toBe( false );
	} );

	it( 'bounds each dual document to the widths export always serves it at', () => {
		const decision = { switchWidth: 479, middleLayout: { minWidth: 480, maxWidth: 529 } };
		expect( servedWidthRange( decision, 'mobile' ) ).toEqual( { max: 479 } );
		expect( servedWidthRange( decision, 'middle' ) ).toEqual( { min: 480, max: 529 } );
		// An export collapse ships the desktop document at every width.
		expect( servedWidthRange( decision, 'desktop' ) ).toBeUndefined();
		expect( servedWidthRange( { switchWidth: 479, middleLayout: { minWidth: 480 } }, 'middle' ) ).toBeUndefined();
		expect( servedWidthRange( {}, 'mobile' ) ).toBeUndefined();
	} );

	it( 'switches at the first boundary where the phone identity stops rendering the phone document', async () => {
		const probed: number[] = [];
		type Layout = [ number, 'phone' | 'desktop' | 'other', string? ];
		// Each layout renders a named document; by default the name is its classification.
		const renders = ( layouts: Layout[] ) => async ( width: number ) => {
			probed.push( width );
			const [ , rendered, rendering = rendered ] = [ ...layouts ].reverse().find( ( [ from ] ) => width >= from ) ?? [ 0, 'phone' ];
			return { rendered, rendering };
		};
		const same = ( a: string, b: string ) => a === b;
		expect( await observeSwitchWidth( [ 1279, 767 ], { phone: 402, desktop: 1440 }, renders( [ [ 768, 'desktop' ] ] ), same ) ).toEqual( { switchWidth: 767 } );
		expect( probed ).toEqual( [ 768 ] );
		probed.length = 0;
		// A boundary the phone document still renders above is not the switch.
		expect( await observeSwitchWidth( [ 320, 767, 1279, 1440 ], { phone: 402, desktop: 1440 }, renders( [ [ 1280, 'desktop' ] ] ), same ) ).toEqual( { switchWidth: 1279 } );
		expect( probed ).toEqual( [ 768, 1280 ] );
		probed.length = 0;
		// A middle layout keeps the source's first boundary and reports its range.
		expect( await observeSwitchWidth( [ 799, 1279 ], { phone: 390, desktop: 1440 }, renders( [ [ 800, 'other' ], [ 1280, 'desktop' ] ] ), same ) )
			.toEqual( { switchWidth: 799, middleLayout: { minWidth: 800, maxWidth: 1279 } } );
		expect( probed ).toEqual( [ 800, 1280 ] );
		expect( await observeSwitchWidth( [ 799 ], { phone: 390, desktop: 1440 }, renders( [ [ 800, 'other' ] ] ), same ) )
			.toEqual( { switchWidth: 799, middleLayout: { minWidth: 800 } } );
		// The switch is found among many narrower boundaries, in a few loads.
		probed.length = 0;
		const many = [ 399, 400, 420, 479, 500, 529, 600, 749, 766, 767, 768, 799, 899, 958, 959, 999, 1023, 1099, 1199, 1299 ];
		expect( await observeSwitchWidth( many, { phone: 390, desktop: 1440 }, renders( [ [ 768, 'desktop' ] ] ), same ) ).toEqual( { switchWidth: 767 } );
		expect( probed.length ).toBeLessThanOrEqual( 5 );
		// An identity that renders the phone document at every width observes no switch.
		expect( await observeSwitchWidth( [ 767, 1279 ], { phone: 402, desktop: 1440 }, async () => ( { rendered: 'phone' as const, rendering: 'phone' } ), same ) ).toBeUndefined();
	} );

	it( 'ends a middle layout where the rendering changes, even when the wider one is not the desktop identity', async () => {
		const probed: number[] = [];
		const layouts: Array< [ number, 'phone' | 'desktop' | 'other', string ] > = [ [ 0, 'phone', 'phone' ], [ 800, 'other', 'tablet frame' ], [ 1280, 'other', 'desktop frame, phone runtime styles' ] ];
		const probe = async ( width: number ) => {
			probed.push( width );
			const [ , rendered, rendering ] = [ ...layouts ].reverse().find( ( [ from ] ) => width >= from )!;
			return { rendered, rendering };
		};
		const same = ( a: string, b: string ) => a === b;
		expect( await observeSwitchWidth( [ 799, 1279 ], { phone: 375, desktop: 1440 }, probe, same ) )
			.toEqual( { switchWidth: 799, middleLayout: { minWidth: 800, maxWidth: 1279 } } );
		expect( probed ).toEqual( [ 800, 1280 ] );
		// A later boundary that keeps the middle rendering does not end it.
		probed.length = 0;
		expect( await observeSwitchWidth( [ 799, 999, 1279 ], { phone: 375, desktop: 1440 }, probe, same ) )
			.toEqual( { switchWidth: 799, middleLayout: { minWidth: 800, maxWidth: 1279 } } );
		expect( [ ...probed ].sort( ( a, b ) => a - b ) ).toEqual( [ 800, 1000, 1280 ] );
		// No later boundary changes it: the range stays unbounded.
		expect( await observeSwitchWidth( [ 799, 999 ], { phone: 375, desktop: 1440 }, probe, same ) )
			.toEqual( { switchWidth: 799, middleLayout: { minWidth: 800 } } );
	} );

	// #1379: a frame-per-breakpoint source whose 800 and 1280 frames share one tag tree.
	it( 'classifies a probe with the desktop tag tree but different classes as a middle layout', async () => {
		const tree = [ 'html', 'html>body[1]', 'html>body[1]>div[1]', 'html>body[1]>div[1]>section[1]', 'html>body[1]>div[1]>section[1]>p[1]' ];
		const frame = ( classTokens: string[], paths = tree ): SwitchRendering => ( { paths, bodyClasses: [], classTokens } );
		const desktop = frame( [ 'frame', 'w-1280', 'title-xl' ] );
		const phone = frame( [ 'frame', 'w-375', 'title-s' ], tree.slice( 0, 4 ) );
		// The phone identity's runtime marks every element it renders `touch`.
		const probes: Record< number, SwitchRendering > = {
			800: frame( [ 'frame', 'w-800', 'title-m', 'touch' ] ),
			1280: frame( [ 'frame', 'w-1280', 'title-xl', 'touch' ] ),
		};
		const identity = switchProbeIdentity( { desktop, phone: frame( [ ...phone.classTokens, 'touch' ], phone.paths ) }, 'identical' );
		expect( identity.classify( probes[ 800 ]! ) ).toBe( 'other' );
		expect( identity.classify( probes[ 1280 ]! ) ).toBe( 'desktop' );
		const probe = async ( width: number ) => {
			const rendering = probes[ width ]!;
			return { rendered: identity.classify( rendering ), rendering };
		};
		expect( await observeSwitchWidth( [ 799, 1279 ], { phone: 390, desktop: 1440 }, probe, identity.same ) )
			.toEqual( { switchWidth: 799, middleLayout: { minWidth: 800, maxWidth: 1279 } } );
		// Tag paths alone call the 800 frame the desktop document.
		const tagsOnly = switchProbeIdentity( { desktop: frame( [] ), phone: frame( [], phone.paths ) }, 'identical' );
		expect( tagsOnly.classify( frame( [] ) ) ).toBe( 'desktop' );
	} );

	it( 'leaves only empty body-level mounts out of the switch probe comparison', () => {
		const desktop = [ 'html>body[1]', 'html>body[1]>div[1]', 'html>body[1]>div[1]>div[]', 'html>body[1]>div[]' ];
		const phone = [ 'html>body[1]', 'html>body[1]>div[1]', 'html>body[1]>div[1]>div[]' ];
		expect( compareStructure( desktop, phone ).differingPaths ).toBe( 1 );
		// A nested empty container is still structure; a body-level empty mount is not.
		expect( withoutEmptyBodyMounts( desktop ) ).toEqual( phone );
		expect( compareStructure( withoutEmptyBodyMounts( desktop ), withoutEmptyBodyMounts( phone ) ).differingPaths ).toBe( 0 );
	} );

	it( 'ignores per-request tokens and timestamps, and nothing else', () => {
		const page = ( token: string, time: string, text = 'Hello' ) => `<html><head><meta name="csrf-token" content="${ token }"><script nonce="${ token }">window.cfg={"nonce":"${ token }","builtAt":"${ time }"}</script></head><body><form><input type="hidden" name="_csrf" value="${ token }"></form><time datetime="${ time }">${ text }</time></body></html>`;
		expect( compareServerHtml( page( 'a1', '2026-10-09T10:00:00Z' ), page( 'a1', '2026-10-09T10:00:00Z' ) ) ).toBe( 'identical' );
		expect( compareServerHtml( page( 'a1', '2026-10-09T10:00:00Z' ), page( 'b2', '2026-10-09T10:00:01.250+02:00' ) ) ).toBe( 'identical-after-normalization' );
		expect( compareServerHtml( page( 'a1', '2026-10-09T10:00:00Z' ), page( 'a1', '2026-10-09T10:00:00Z', 'Hello phone' ) ) ).toBe( 'different' );
		const signedPage = ( token: string, text = 'Hello' ) => `<script data-context-token="${ token }"></script><p>${ text }</p>`;
		for ( const [ candidate, expected ] of [
			[ signedPage( 'v1.eyJleHAiOjE3OTQzNDg1NTZ9.signature2' ), 'identical-after-normalization' ],
			[ signedPage( 'v1.eyJleHAiOjE3OTQzNDg1NTZ9.signature2', 'Hello phone' ), 'different' ],
		] as const ) {
			expect( compareServerHtml( signedPage( 'v1.eyJleHAiOjE3OTQzNDg1NTV9.signature1' ), candidate ) ).toBe( expected );
		}
		// An ordinary attribute or hidden input is content, not noise.
		expect( normalizeServerHtml( '<input type="hidden" name="plan" value="pro">' ) ).toBe( '<input type="hidden" name="plan" value="pro">' );
	} );

	it( 'ignores only Cloudflare per-request challenge parameters', () => {
		const page = ( ray: string, timestamp: string, text = 'Hello', extra = '' ) => `<html><body><p>${ text }</p><script>(function(){var d=document.createElement('script');d.innerHTML="window.__CF$cv$params={r:'${ ray }',t:'${ timestamp }'};";var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=${ ray }';${ extra }})();</script></body></html>`;
		const original = page( 'a588614b4c78baf2', 'MTc5NDM0ODU1MA==' );
		for ( const [ candidate, expected ] of [
			[ page( 'b699725c5d89caf3', 'MTc5NDM0ODU1MQ==' ), 'identical-after-normalization' ],
			[ page( 'b699725c5d89caf3', 'MTc5NDM0ODU1MQ==', 'Hello phone' ), 'different' ],
			[ page( 'b699725c5d89caf3', 'MTc5NDM0ODU1MQ==', 'Hello', 'doSomething();' ), 'different' ],
		] as const ) {
			expect( compareServerHtml( original, candidate ) ).toBe( expected );
		}
		for ( const template of [
			'<script>window.__CF$cv$params={r:"VALUE",t:"time"};</script>',
			'<script>window.__CF$cv$params = { "t": "VALUE", "r": "ray" };</script>',
			'<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=VALUE"></script>',
		] ) {
			expect( compareServerHtml( template.replace( 'VALUE', 'one' ), template.replace( 'VALUE', 'two' ) ) ).toBe( 'identical-after-normalization' );
		}
		for ( const template of [
			'<script>window.cfg={r:"VALUE",t:"time"};</script>',
			'<script>window.__CF$cv$params={r:"ray",t:"time",other:"VALUE"};</script>',
			'<script>var u="/app/main.js?ray=VALUE";</script>',
			'<script>var u="/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=ray&mode=VALUE";</script>',
		] ) {
			expect( compareServerHtml( template.replace( 'VALUE', 'one' ), template.replace( 'VALUE', 'two' ) ) ).toBe( 'different' );
		}
	} );

	it.each( [
		[ '<p>same</p>', '<p>same</p>', 'identical', 'reflow-only' ],
		[ '<script nonce="a"></script>', '<script nonce="b"></script>', 'identical-after-normalization', 'reflow-only' ],
		[ '<p>desktop</p>', '<p>phone</p>', 'different', 'dual' ],
	] as const )( 'confirms a first HTML difference with one paired re-sample (%s / %s)', async ( desktop, phone, serverHtml, mode ) => {
		let release!: ( html: string ) => void;
		const fetchDesktop = vi.fn( () => new Promise< string >( resolve => { release = resolve; } ) );
		const fetchPhone = vi.fn( async () => { release( desktop ); return phone; } );
		const sample = await resampleSiteServerHtml( 'different', fetchDesktop, fetchPhone );
		expect( sample ).toEqual( { serverHtml, serverHtmlFirstSample: 'different', serverHtmlResampled: true } );
		expect( fetchDesktop ).toHaveBeenCalledTimes( 1 );
		expect( fetchPhone ).toHaveBeenCalledTimes( 1 );
		expect( decideSiteMode( { requested: 'auto', ...sample } ).mode ).toBe( mode );
	} );

	it.each( [ 'identical', 'identical-after-normalization', 'unavailable' ] as const )( 'does not re-sample %s HTML', async first => {
		const fetch = vi.fn();
		expect( await resampleSiteServerHtml( first, fetch, fetch ) ).toEqual( { serverHtml: first } );
		expect( fetch ).not.toHaveBeenCalled();
	} );

	it( 'replays a navigation identity without HTTP/2 pseudo-headers, cookies or encodings', () => {
		expect( replayableRequestHeaders( {
			':authority': 'example.test', ':method': 'GET', ':path': '/', ':scheme': 'https',
			accept: 'text/html', 'accept-encoding': 'gzip, br, zstd', cookie: 'a=1',
			'sec-ch-ua-mobile': '?1', 'user-agent': 'Phone',
		} ) ).toEqual( { accept: 'text/html', 'sec-ch-ua-mobile': '?1', 'user-agent': 'Phone' } );
	} );

	it( 'keeps the first difference when a re-sample fails', async () => {
		const sample = await resampleSiteServerHtml( 'different', async () => { throw new Error( 'timeout' ); }, async () => '<p>phone</p>' );
		expect( sample ).toEqual( { serverHtml: 'different', serverHtmlFirstSample: 'different', serverHtmlResampled: true } );
		expect( decideSiteMode( { requested: 'auto', ...sample } ).mode ).toBe( 'dual' );
	} );

	it( 'counts differing element paths as a multiset and names the first divergence', () => {
		expect( compareStructure( [ 'html', 'html>body[1]' ], [ 'html', 'html>body[1]' ] ) ).toEqual( { desktopElements: 2, phoneElements: 2, differingPaths: 0 } );
		expect( compareStructure( [ 'html', 'html>body[1]' ], [ 'html', 'html>body[1]', 'html>body[1]>aside[1]' ] ) ).toEqual( {
			desktopElements: 2, phoneElements: 3, differingPaths: 1, firstDifference: 'desktop (end) / phone html>body[1]>aside[1]',
		} );
	} );

	it( 'decides on the rendered body: a head-only difference is a diagnostic, a body difference stays dual', () => {
		const body = [ 'html>body[1]', 'html>body[1]>main[1]', 'html>body[1]>main[1]>h1[1]' ];
		// Same HTML; the phone document carries one <meta> fewer before <title> (#1331).
		const desktopPaths = [ 'html', 'html>head[1]', 'html>head[1]>meta[1]', 'html>head[1]>meta[2]', 'html>head[1]>title[1]', ...body ];
		const phonePaths = [ 'html', 'html>head[1]', 'html>head[1]>meta[1]', 'html>head[1]>title[1]', ...body ];
		const structure = compareStructure( desktopPaths, phonePaths );
		expect( structure ).toEqual( {
			desktopElements: 8, phoneElements: 7, differingPaths: 0,
			headDifferingPaths: 1, firstHeadDifference: 'desktop html>head[1]>meta[2] / phone html>head[1]>title[1]',
		} );
		expect( decideRouteMode( { serverHtml: 'identical', structure } ).mode ).toBe( 'reflow-only' );
		// Head child order alone (a <meta> moved after <title>) is reported and decides nothing.
		const reordered = compareStructure( desktopPaths, [ ...phonePaths.slice( 0, 4 ), 'html>head[1]>meta[2]', ...body ] );
		expect( reordered ).toMatchObject( { differingPaths: 0, headDifferingPaths: 0, firstHeadDifference: 'desktop html>head[1]>meta[2] / phone html>head[1]>title[1]' } );
		expect( decideRouteMode( { serverHtml: 'identical', structure: reordered } ).mode ).toBe( 'reflow-only' );
		// Control: the same head difference plus a phone-only body element is dual.
		const bodyDiffers = compareStructure( desktopPaths, [ ...phonePaths, 'html>body[1]>aside[1]' ] );
		expect( bodyDiffers ).toMatchObject( { differingPaths: 1, firstDifference: 'desktop (end) / phone html>body[1]>aside[1]' } );
		expect( decideRouteMode( { serverHtml: 'identical', structure: bodyDiffers } ).mode ).toBe( 'dual' );
	} );

	it( 'uses export equivalence for runtime-injected phone nodes, but keeps real phone content dual', () => {
		const desktop = '<html><head><title>Example</title></head><body><div><h1>Welcome</h1><button>Menu</button></div></body></html>';
		const phone = desktop.replace( '</head>', '<link id="yui_3_17_2_1_123_46" rel="stylesheet" href="/widget.css"></head>' ).replace( '<body>', '<body><div id="yui_3_17_2_1_123_45"><span>Phone widget</span></div>' );
		const desktopPaths = [ 'html', 'html>head[1]', 'html>head[1]>title[1]', 'html>body[1]', 'html>body[1]>div[1]', 'html>body[1]>div[1]>h1[1]', 'html>body[1]>div[1]>button[1]' ];
		const phonePaths = [ 'html', 'html>head[1]', 'html>head[1]>title[1]', 'html>head[1]>link[1]', 'html>body[1]', 'html>body[1]>div[1]', 'html>body[1]>div[1]>span[1]', 'html>body[1]>div[2]', 'html>body[1]>div[2]>h1[1]', 'html>body[1]>div[2]>button[1]' ];
		const input = { serverHtml: 'identical' as const, structure: compareStructure( desktopPaths, phonePaths ), renderedDocuments: { desktop, phone } };
		expect( input.structure.differingPaths ).toBeGreaterThan( 0 );
		expect( decideRouteMode( input ) ).toEqual( {
			mode: 'reflow-only',
			reason: 'the phone DOM differs only in runtime-injected nodes or other differences that export treats as equivalent',
		} );
		// The same insertion without a runtime id is real content, not noise.
		expect( decideRouteMode( { ...input, renderedDocuments: { desktop, phone: phone.replace( ' id="yui_3_17_2_1_123_45"', '' ) } } ).mode ).toBe( 'dual' );
		expect( decideRouteMode( { ...input, serverHtml: 'different' } ).mode ).toBe( 'dual' );
		expect( decideRouteMode( { ...input, bodyClasses: compareBodyClasses( [], [ 'phone' ] ) } ).mode ).toBe( 'dual' );
	} );

	it( 'gates the site on adapter documents and server HTML, and each route on its own structure', () => {
		expect( decideSiteMode( { requested: 'auto', serverHtml: 'identical' } ).mode ).toBe( 'reflow-only' );
		expect( decideSiteMode( { requested: 'auto', serverHtml: 'identical-after-normalization' } ).mode ).toBe( 'reflow-only' );
		expect( decideSiteMode( { requested: 'auto', deviceDocuments: 'documentSelection', serverHtml: 'identical' } ).mode ).toBe( 'dual' );
		expect( decideSiteMode( { requested: 'auto', serverHtml: 'different' } ).mode ).toBe( 'dual' );
		expect( decideSiteMode( { requested: 'auto', serverHtml: 'unavailable' } ).mode ).toBe( 'dual' );
		expect( decideSiteMode( { requested: 'auto', probeError: 'timeout' } ).mode ).toBe( 'dual' );
		expect( decideSiteMode( { requested: 'dual', serverHtml: 'identical' } ).mode ).toBe( 'dual' );
		expect( decideSiteMode( { requested: 'reflow-only', serverHtml: 'different' } ).mode ).toBe( 'reflow-only' );
		const same = { desktopElements: 3, phoneElements: 3, differingPaths: 0 };
		expect( decideRouteMode( { serverHtml: 'identical', structure: same } ).mode ).toBe( 'reflow-only' );
		expect( decideRouteMode( { serverHtml: 'identical', structure: same, runtimeStyles: { desktop: [ [ 'fit', '#x{font-size:56px!important}' ] ], phone: [ [ 'fit', '#x{font-size:32px!important}' ] ] } } ).mode ).toBe( 'dual' );
		expect( decideRouteMode( { serverHtml: 'identical', structure: same, runtimeStyles: { desktop: [ [ 'fit', '#x{font-size:32px}' ] ], phone: [ [ 'fit', '#x{font-size:32px}' ] ] } } ).mode ).toBe( 'reflow-only' );
		expect( decideRouteMode( { serverHtml: 'identical', structure: { ...same, phoneElements: 4, differingPaths: 1 } } ).mode ).toBe( 'dual' );
		expect( decideRouteMode( { serverHtml: 'different', structure: same } ).mode ).toBe( 'dual' );
		expect( decideRouteMode( { error: 'HTTP 401' } ) ).toEqual( { mode: 'dual', reason: 'the phone check failed: HTTP 401' } );
		// A phone-only body flag can gate the source's whole layout, as the responsive assembly treats it.
		expect( decideRouteMode( { serverHtml: 'identical', structure: same, bodyClasses: compareBodyClasses( [ 'home' ], [ 'home', 'phone' ] ) } ) ).toEqual( { mode: 'dual', reason: 'the phone identity renders different body classes (+phone)' } );
		expect( summarizeRouteDecisions( [
			{ url: 'a', mode: 'reflow-only', reason: 'same', checkMs: 30 },
			{ url: 'b', mode: 'dual', reason: 'differs', checkMs: 10 },
			{ url: 'c', mode: 'reflow-only', reason: 'same', checkMs: 20 },
		] ) ).toEqual( { checked: 3, reflowOnly: 2, dual: [ { url: 'b', reason: 'differs' } ], checkMs: { total: 60, median: 20, max: 30 } } );
	} );
} );
describe.skipIf( !!process.env.SKIP_BROWSER_TESTS || !existsSync( chromium.executablePath() ) )( 'device-mode redirect probe', () => {
	it( 'compares and re-samples the delivered phone document after a query-only redirect', async ( { serve, browser } ) => {
		let phoneDocuments = 0;
		const html = '<!doctype html><title>Home</title><h1>Welcome</h1>';
		const { origin } = await serve( ( request, response ) => {
			if ( request.url === '/' && request.headers[ 'user-agent' ]?.includes( 'Phone' ) ) {
				response.writeHead( 302, { location: '/?m=1' } ).end();
				return;
			}
			response.setHeader( 'content-type', 'text/html' );
			// A transient first difference must be checked at the delivered URL,
			// not at the entrypoint that answers this UA with another 302.
			response.end( request.url === '/?m=1' && ++phoneDocuments === 1 ? html.replace( 'Welcome', 'First phone sample' ) : html );
		} );
		const url = `${ origin }/`;
		const result = await probeDeviceMode( {
			browser, url, publicUrlsOnly: false, requested: 'auto', deviceDocuments: [],
			desktop: { viewport: { width: 1440, height: 900 } },
			phone: { userAgent: 'Test Phone', isMobile: true, viewport: { width: 390, height: 844 } },
			routeScope: { origin, pathPrefixes: [ '/' ] },
		} );
		expect( result.url ).toBe( url );
		expect( result.decision ).toMatchObject( { mode: 'reflow-only', serverHtml: 'identical', serverHtmlFirstSample: 'different', serverHtmlResampled: true } );
	}, 30_000 );
} );

it.skipIf( Boolean( process.env.SKIP_BROWSER_TESTS ) || ! existsSync( chromium.executablePath() ) )( 'ships one document when the server rotates identity-matched siblings between device requests', async ( { serve } ) => {
	const items = [ 'Amber', 'Birch', 'Cedar', 'Dogwood' ];
	let requests = 0;
	const { origin } = await serve( ( request, response ) => {
		if ( request.url !== '/' ) { response.writeHead( 404 ).end(); return; }
		const offset = requests++ % items.length;
		const list = [ ...items.slice( offset ), ...items.slice( 0, offset ) ];
		response.writeHead( 200, { 'content-type': 'text/html; charset=utf-8' } ).end( `<!doctype html><html><head><title>Field notes</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main><h1>Field notes</h1><ul>${ list.map( item => `<li id="note-${ item.toLowerCase() }"><h2>${ item }</h2></li>` ).join( '' ) }</ul></main></body></html>` );
	} );
	mkdirSync( '.tmp-test', { recursive: true } );
	const outputDir = mkdtempSync( join( '.tmp-test', 'device-list-order-' ) );
	const url = `${ origin }/`;
	try {
		await captureScreenshots( { urls: [ url ], primaryUrl: url, outputDir, concurrency: 1, settleMs: 50, learnFluid: false, deviceMode: 'dual', captureImages: false } );
		const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) ) as { entries: Record< string, ManifestEntry > };
		const entry = manifest.entries[ url ]!;
		const itemOrder = ( html: string ) => [ ...html.matchAll( /<h2\b[^>]*>([^<]+)<\/h2>/g ) ].map( match => match[ 1 ] );
		const desktop = itemOrder( readFileSync( join( outputDir, entry.html! ), 'utf8' ) );
		const phone = itemOrder( readFileSync( join( outputDir, entry.mobileHtml! ), 'utf8' ) );
		expect( desktop ).not.toEqual( phone );
		expect( [ ...desktop ].sort() ).toEqual( items );
		expect( [ ...phone ].sort() ).toEqual( items );
		const receiptPath = exportWebsiteCapture( { outputDir, sourceUrl: url, platform: 'generic', summary: {}, failures: [] } );
		const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) );
		expect( receipt.routes[ 0 ].responsiveVariants ).toMatchObject( { variants: 1, outcome: 'collapsed-identity-subset' } );
		expect( itemOrder( readFileSync( join( outputDir, 'website', 'index.html' ), 'utf8' ) ) ).toEqual( desktop );
	} finally {
		rmSync( outputDir, { recursive: true, force: true } );
	}
}, 60_000 );
