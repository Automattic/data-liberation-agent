import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { learnAndApplyFluidGeometryMock } = vi.hoisted( () => ( {
	learnAndApplyFluidGeometryMock: vi.fn( async ( _page: unknown, _options: unknown ) => ( {
		applied: 0,
		unmodelled: 0,
		breakpoints: [],
		canvasFloor: null,
		byKind: {},
	} ) ),
} ) );

// Use a cwd-local tmp dir so validateOutputDir (which rejects paths outside
// cwd) accepts the test output directory.
const LOCAL_TMP = join(process.cwd(), '.tmp-test');
mkdirSync(LOCAL_TMP, { recursive: true });
const tmpdir = () => LOCAL_TMP;

// Mock url for slugify; connectBrowser lives in browser-kit.
vi.mock('../url/index.js', async (importOriginal) => {
  const actual = await importOriginal() as Record<string, unknown>;
  return {
    ...actual,
    slugify: (url: string) => new URL(url).pathname.replace(/^\//, '').replace(/\//g, '--') || 'homepage',
  };
});

// Mock browser-kit so tests don't require real Chromium.
// Mock contexts carry no wire identity; source-identity.test.ts owns that contract.
vi.mock( '../browser-kit/source-identity.js', async ( importOriginal ) => ( {
	...( await importOriginal< typeof import( '../browser-kit/source-identity.js' ) >() ),
	createSourceContext: ( browser: { newContext: ( options: unknown ) => unknown }, options: unknown ) => browser.newContext( options ),
} ) );
vi.mock('../browser-kit/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../browser-kit/index.js')>()),
  connectBrowser: vi.fn(),
}));

vi.mock('./fluid-capture.js', async (importOriginal) => ({
	...( await importOriginal() as Record<string, unknown> ),
	learnAndApplyFluidGeometry: learnAndApplyFluidGeometryMock,
}));

// Root-class readiness requires real frames and resize timers; its browser
// fixture owns that contract, not these orchestration-only page mocks.
vi.mock('./root-class-contracts.js', async (importOriginal) => ({
	...( await importOriginal<typeof import('./root-class-contracts.js')>() ),
	sampleRootClassLadder: vi.fn().mockResolvedValue(undefined),
}));

// Admission policy tests drive the runtime's available memory directly; the
// host's real cgroup accounting is runtime-memory.test.ts's concern.
vi.mock('./runtime-memory.js', () => ({
	availableRuntimeMemory: () => process.availableMemory(),
}));

// Collection ownership is covered with real DOMs in collection-capture.test.ts.
// The generic evaluate fallback below returns design tokens, not region arrays;
// it must not accidentally stand in for collection discovery.
vi.mock( './scroll-state-capture.js', () => ( { captureScrollStates: vi.fn().mockResolvedValue( undefined ) } ) );
vi.mock('./collection-capture.js', () => ({
	captureCollections: vi.fn().mockResolvedValue([]),
}));

import { captureScreenshots } from './screenshotter.js';
import { capturePageHtml } from './page-serialization.js';
import { geometryCandidateIsSafe } from './layout-geometry-decisions.js';
import { getHomepageUrl } from './route-inventory.js';
import { classifyUrl } from '../extraction/sitemap.js';
import { connectBrowser } from '../browser-kit/index.js';

interface MockContext { newPage: () => Promise<unknown>; addInitScript: (script: unknown) => Promise<void>; close: () => Promise<void> }
interface MockBrowser { newContext: (opts?: unknown) => Promise<MockContext>; close: () => Promise<void>; isConnected: () => boolean }

/** The serialization probe's handle: its collectors reach the fixture page's evaluate. */
function serializationProbe(page: { evaluate: (fn: unknown, arg?: unknown) => Promise<unknown> }) {
  return { evaluate: (fn: unknown, arg?: unknown): Promise<unknown> => page.evaluate(fn, arg), dispose: vi.fn().mockResolvedValue(undefined) };
}

function makeGoodPage(gotoStatus: number | ((url: string) => number) = 200) {
  let currentUrl = '';
  // Unknown nonce routes are absent in this transport fixture, rather than
  // reusing every real route's identical placeholder HTML as a soft-404.
  const statusOf = (url: string) => url.includes('liberation-absent-') ? 404 : typeof gotoStatus === 'function' ? gotoStatus(url) : gotoStatus;
  const page = {
    close: vi.fn().mockResolvedValue(undefined),
    route: vi.fn().mockResolvedValue(undefined),
    unroute: vi.fn().mockResolvedValue(undefined),
    mainFrame: vi.fn().mockReturnValue({ childFrames: () => [] }),
    frames: vi.fn().mockReturnValue([]),
    context: vi.fn().mockReturnValue({ addInitScript: vi.fn().mockResolvedValue(undefined), newCDPSession: vi.fn().mockResolvedValue({
      on: vi.fn(),
      send: vi.fn().mockResolvedValue({ frameTree: { frame: { id: 'main' } } }),
      detach: vi.fn().mockResolvedValue(undefined),
    }) }),
    once: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    goto: vi.fn().mockImplementation(async (url: string) => {
      currentUrl = url;
      return { status: () => statusOf(currentUrl), text: async () => '<html><body>hello</body></html>' };
    }),
    url: vi.fn().mockImplementation(() => currentUrl),
    addStyleTag: vi.fn().mockResolvedValue({ evaluate: vi.fn().mockResolvedValue(undefined), dispose: vi.fn().mockResolvedValue(undefined) }),
    locator: vi.fn().mockReturnValue({ count: vi.fn().mockResolvedValue(0), evaluateAll: vi.fn().mockResolvedValue([]) }),
    viewportSize: vi.fn().mockReturnValue({ width: 1440, height: 900 }),
    setViewportSize: vi.fn().mockResolvedValue(undefined),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    content: vi.fn().mockResolvedValue('<html><body>hello</body></html>'),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('fakepng')),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    // extractFull's section probe: a DOM-free page has no section candidates,
    // so the desktop pass writes an empty sections/<slug>.json.
    // Other handle-based probes are unavailable in this fixture.
    evaluateHandle: vi.fn().mockImplementation(async (fn: unknown) => {
      // Layout-geometry probe: a DOM-free page has no wrapper candidates.
      if (String(fn).includes('div,section,article,main')) return {
        evaluate: vi.fn().mockResolvedValue({ wrapperCount: 0, runtimeSources: [], atomicMove: true }),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
      // The serialization probe answers through the page's current evaluate.
      if (String(fn).includes('durableImageUrl')) return serializationProbe(page);
      if (!String(fn).includes('isExcludedBodyCandidate')) throw new TypeError('evaluateHandle unavailable in fixture');
      return {
        evaluate: vi.fn().mockResolvedValue({
          minimumSectionWidth: 600, elements: [], semantic: [], band: [], tiles: [], bodyScrollHeight: 3000, documentScrollHeight: 3000,
          dividers: [], gradientLayers: [], innerWidth: 1440, innerHeight: 900, location: { href: currentUrl, origin: new URL(currentUrl).origin }, landmarks: [],
        }),
        dispose: vi.fn().mockResolvedValue(undefined),
      };
    }),
    evaluate: vi.fn().mockImplementation(async (fn: unknown) => {
      const s = String(fn);
      // DOM-free fixture: no runtime viewport writes.
      if (s.includes('viewportReactive')) return false;
      if (s.includes('baseUrl: document.baseURI')) return { url: page.url(), baseUrl: page.url() };
      // DOM-free fixture: there are no icon glyphs.
      if (s.includes('glyphs.push')) return [];
      if (s.includes('swap.still')) return [];
      if (s.includes('document.documentElement.classList')) return { width: 1440, html: [], body: [] };
      // This transport fixture has no native animations; browser behavior is
      // exercised by native-view-timelines.test.ts with real Chromium.
      if (typeof fn === 'string' && s.includes('document.getAnimations')) return [];
      // capturePageHtml serializes in-renderer rather than via page.content().
      if (s.includes('DOCTYPE')) return { html: '<html><body>hello</body></html>', findings: [] };
      if (s.includes('__dlaCleanup')) return { url: currentUrl, viewport: 1440, removed: 0, records: [], truncated: false, failures: [], residual: 0 };
      // Post-baseline gallery discovery sees no roots in this DOM-free fixture.
      if (s.includes('data-blocks-engine-capture-gallery-capture-width') || s.includes('runtimeOwned') || s.includes('popupTypes') || s.includes('maxStyleTargets')) return [];
      if (s.includes('scrollHeight')) return 3000;
      if (s.includes('scrollTo')) return undefined;
      const isHomepage = new URL(currentUrl).pathname === '/';
      // site-analysis facts collector
      if (s.includes('tokenRules')) return { backgrounds: Array(10).fill(isHomepage ? 'rgb(17, 17, 17)' : 'rgb(34, 34, 34)'), typography: {}, components: {}, document: { title: '', metaDescription: '', openGraph: {}, jsonLd: [], htmlBytes: 0 }, media: [], tokenRules: [] };
      return {
        palette: [{ hex: isHomepage ? '#111111' : '#222222', count: 10 }],
        typography: {},
        metadata: { title: '', metaDescription: '', openGraph: {}, jsonLdTypes: [], htmlBytes: 0 },
        breakpoints: { minWidth: [], maxWidth: [] },
      };
    }),
  };
  return page;
}

function makeMockBrowser(pageFactory = () => makeGoodPage()): MockBrowser {
  return {
    newContext: vi.fn().mockImplementation(() => Promise.resolve({
      newPage: vi.fn().mockImplementation(async () => pageFactory()),
      addInitScript: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    } as MockContext)),
    close: vi.fn().mockResolvedValue(undefined),
    isConnected: () => true,
  };
}

const CLOSED = 'Target page, context or browser has been closed';

// A browser that serves routes normally until navigating to `crashAt`, then
// dies the way Chromium does: the in-flight page and every later context fail.
function makeCrashingBrowser(crashAt: string): MockBrowser {
  let connected = true;
  const healthy = makeMockBrowser(() => {
    const page = makeGoodPage();
    const goto = page.goto.getMockImplementation()!;
    page.goto.mockImplementation(async (url: string) => {
      if (url === crashAt) connected = false;
      if (!connected) throw new Error(`page.goto: ${CLOSED}`);
      return goto(url);
    });
    return page;
  });
  return {
    ...healthy,
    newContext: vi.fn().mockImplementation((opts?: unknown) =>
      connected ? healthy.newContext(opts) : Promise.reject(new Error(`browser.newContext: ${CLOSED}`))),
    isConnected: () => connected,
  };
}

describe('captureScreenshots', () => {
	it.each( [ 0, 2 ** 64 ] )( 'bounds default capture by machine memory when the runtime constraint is unlimited (%s)', async ( limit ) => {
		// A microVM sized to the capture has no cgroup limit; its memory is the machine's.
		const constrained = vi.spyOn( process, 'constrainedMemory' ).mockReturnValue( limit );
		const available = vi.spyOn( process, 'availableMemory' ).mockReturnValue( 0 );
		const browser = makeMockBrowser();
		vi.mocked( connectBrowser ).mockResolvedValue( browser as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'memory-unconstrained-' ) );
		try {
			await expect( captureScreenshots( { urls: [ 'https://example.com/a', 'https://example.com/b' ], outputDir, settleMs: 0 } ) ).rejects.toThrow( 'no available memory at the one-route floor' );
			expect( available ).toHaveBeenCalled();
			expect( browser.close ).toHaveBeenCalled();
		} finally {
			constrained.mockRestore(); available.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it( 'logs each route\'s phase breakdown, summing to the route total', async () => {
		vi.mocked( connectBrowser ).mockResolvedValue( makeMockBrowser() as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'route-phases-' ) );
		let stderr = '';
		const write = vi.spyOn( process.stderr, 'write' ).mockImplementation( ( chunk ) => { stderr += String( chunk ); return true; } );
		try {
			const result = await captureScreenshots( { urls: [ 'https://example.com/a', 'https://example.com/b' ], outputDir, concurrency: 2, settleMs: 0 } );
			expect( result.captured ).toBe( 2 );
			const lines = stderr.split( '\n' );
			const breakdowns = lines.filter( line => line.startsWith( '[timing] route-phases ' ) );
			expect( breakdowns ).toHaveLength( 2 );
			for ( const line of breakdowns ) {
				const { url, documents, ...phases } = JSON.parse( line.slice( '[timing] route-phases '.length ) );
				expect( url ).toMatch( /^https:\/\/example\.com\/[ab]$/ );
				expect( documents ).toEqual( { loads: {}, reused: {} } );
				expect( phases ).toHaveProperty( 'other' );
				const total = Object.values( phases ).reduce( ( sum: number, ms ) => sum + Number( ms ), 0 );
				const routeLine = lines.find( item => item.startsWith( '[timing] route ' ) && item.endsWith( url ) );
				expect( total ).toBe( Number( routeLine?.match( /route (\d+)ms/ )?.[ 1 ] ) );
			}
		} finally {
			write.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it( 'splits the observe pass and serialization steps out of their neighbours in the route\'s phase breakdown (#817)', async () => {
		vi.mocked( connectBrowser ).mockResolvedValue( makeMockBrowser() as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'phase-evidence-' ) );
		let stderr = '';
		const write = vi.spyOn( process.stderr, 'write' ).mockImplementation( ( chunk ) => { stderr += String( chunk ); return true; } );
		try {
			await captureScreenshots( { urls: [ 'https://example.com/a' ], outputDir, settleMs: 0, observeSource: async () => {} } );
			const line = stderr.split( '\n' ).find( item => item.startsWith( '[timing] route-phases ' ) );
			const { url, ...breakdown } = JSON.parse( line!.slice( '[timing] route-phases '.length ) );
			expect( url ).toBe( 'https://example.com/a' );
			expect( stderr ).not.toContain( '[timing] phase ' );
			// Keys keep the order each phase was first entered.
			const phases = Object.keys( breakdown );
			expect( phases ).toEqual( expect.arrayContaining( [ 'observe-source', 'before-serialize', 'serialize', 'dialogs' ] ) );
			expect( phases.indexOf( 'before-serialize' ) ).toBeLessThan( phases.indexOf( 'serialize' ) );
			expect( phases.indexOf( 'serialize' ) ).toBeLessThan( phases.indexOf( 'dialogs' ) );
		} finally {
			write.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it( 'rejects an exhausted runtime budget at the one-route floor and closes its browser', async () => {
		const constrained = vi.spyOn( process, 'constrainedMemory' ).mockReturnValue( 2 * 1024 ** 3 );
		const available = vi.spyOn( process, 'availableMemory' ).mockReturnValue( 0 );
		const browser = makeMockBrowser();
		vi.mocked( connectBrowser ).mockResolvedValue( browser as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'memory-exhausted-' ) );
		try {
			await expect( captureScreenshots( { urls: [ 'https://example.com/a' ], outputDir, settleMs: 0 } ) ).rejects.toThrow( 'no available memory at the one-route floor' );
			expect( browser.close ).toHaveBeenCalled();
		} finally {
			constrained.mockRestore(); available.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it.each( [ 1, 1.5, NaN ] )( 'preserves explicit caller admission with concurrency %s under an exhausted runtime budget', async ( concurrency ) => {
		const constrained = vi.spyOn( process, 'constrainedMemory' ).mockReturnValue( 2 * 1024 ** 3 );
		const available = vi.spyOn( process, 'availableMemory' ).mockReturnValue( 0 );
		const browser = makeMockBrowser();
		const newContext = browser.newContext;
		let active = 0, peak = 0;
		browser.newContext = vi.fn( async ( options ) => {
			const context = await newContext( options );
			peak = Math.max( peak, ++active );
			const close = context.close;
			context.close = async () => { try { await close(); } finally { active--; } };
			return context;
		} );
		vi.mocked( connectBrowser ).mockResolvedValue( browser as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'memory-caller-owned-' ) );
		try {
			const result = await captureScreenshots( { urls: [ 'https://example.com/a', 'https://example.com/b' ], outputDir, concurrency, settleMs: 0 } );
			expect( result.captured ).toBe( 2 );
			expect( peak ).toBe( 2 );
			expect( constrained ).not.toHaveBeenCalled();
			expect( available ).not.toHaveBeenCalled();
		} finally {
			constrained.mockRestore(); available.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it( 'admits routes outside the reference sample against their own smaller working set (#862)', async () => {
		// Modelled runtime: an idle floor, a fixed cost per open route context,
		// and reference pages that only sampled routes open while observed.
		const GiB = 1024 ** 3;
		const limit = 3 * GiB, idle = GiB / 4, perRoute = GiB / 4, referencePages = 2.25 * GiB;
		const sampled = [ 'https://example.com/a', 'https://example.com/e' ];
		const urls = [ 'https://example.com/a', 'https://example.com/b', 'https://example.com/c', 'https://example.com/d', 'https://example.com/e' ];
		let open = 0, observing = 0, peakOpen = 0, peakUsed = 0;
		const used = () => idle + open * perRoute + observing * referencePages;
		const constrained = vi.spyOn( process, 'constrainedMemory' ).mockReturnValue( limit );
		const available = vi.spyOn( process, 'availableMemory' ).mockImplementation( () => Math.max( 0, limit - used() ) );
		const browser = makeMockBrowser();
		const newContext = browser.newContext;
		browser.newContext = vi.fn( async ( options ) => {
			const context = await newContext( options );
			open++;
			peakOpen = Math.max( peakOpen, open );
			peakUsed = Math.max( peakUsed, used() );
			const close = context.close;
			context.close = async () => { try { await close(); } finally { open--; } };
			return context;
		} );
		vi.mocked( connectBrowser ).mockResolvedValue( browser as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'memory-reference-sample-' ) );
		const write = vi.spyOn( process.stderr, 'write' ).mockImplementation( () => true );
		try {
			const result = await captureScreenshots( {
				urls, outputDir, settleMs: 0, learnFluid: false, referenceSampleUrls: sampled,
				viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
				observeSource: async ( _page, url ) => {
					const reference = sampled.includes( url );
					if ( reference ) observing++;
					peakUsed = Math.max( peakUsed, used() );
					try { await new Promise( resolve => setTimeout( resolve, 300 ) ); } finally { if ( reference ) observing--; }
				},
			} );
			expect( result.captured ).toBe( urls.length );
			// The entrypoint's reference pages set a 2.5 GiB estimate; reserving that
			// for every route would serialize the capture. Routes without reference
			// pages overlap, and no admission takes the runtime past its limit.
			expect( peakOpen ).toBeGreaterThanOrEqual( 2 );
			expect( peakUsed ).toBeLessThanOrEqual( limit );
		} finally {
			write.mockRestore(); constrained.mockRestore(); available.mockRestore();
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it.each( [ 'server', 'client', 'late-control' ] )( 'validates %s protocol navigation against the observed server document', async ( navigation ) => {
		const requested = 'https://example.com/author';
		const landed = 'http://example.com/author/';
		let late = false;
		const browser = makeMockBrowser( () => {
			const page = makeGoodPage();
			const goto = page.goto.getMockImplementation()!;
			page.goto.mockImplementation( async ( url: string ) => {
				await goto( url );
				return {
					status: () => 200,
					text: async () => '<html><body>hello</body></html>',
					url: () => navigation === 'client' ? requested : landed,
					request: () => ( { redirectedFrom: () => navigation === 'client' ? null : {} } ),
				};
			} );
			page.url.mockImplementation( () => late ? 'http://example.com/other' : landed );
			return page;
		} );
		vi.mocked( connectBrowser ).mockResolvedValue( browser as never );
		const outputDir = mkdtempSync( join( tmpdir(), 'protocol-redirect-' ) );
		try {
			await captureScreenshots( {
				urls: [ requested ], outputDir, concurrency: 1, settleMs: 0,
				viewports: [ { id: 'desktop', width: 1440, height: 900 } ],
				beforeSerialize: async () => { late = navigation === 'late-control'; },
			} );
			const manifest = JSON.parse( readFileSync( join( outputDir, 'screenshots', 'manifest.json' ), 'utf8' ) );
			const failurePath = join( outputDir, 'screenshots', 'failures.json' );
			const failures = existsSync( failurePath ) ? JSON.parse( readFileSync( failurePath, 'utf8' ) ) : [];
			if ( navigation === 'server' ) {
				expect( manifest.entries[ requested ].html ).toBe( 'html/author.html' );
				expect( failures ).toEqual( [] );
			} else {
				expect( manifest.entries[ requested ].html ).toBeUndefined();
				expect( failures ).toEqual( expect.arrayContaining( [ expect.objectContaining( { error: expect.stringContaining( 'route drift' ) } ) ] ) );
			}
		} finally {
			rmSync( outputDir, { recursive: true, force: true } );
		}
	} );
	it( 'rejects wrappers that the proof consumer cannot coalesce', () => {
		expect( geometryCandidateIsSafe( {
			tag: 'div',
			attributes: { class: 'provider-shell', 'data-hook': 'shell', id: 'shell-1' },
			runtimeSources: [ "document.querySelector('.provider-shell')" ],
		} ) ).toBe( false );
		expect( geometryCandidateIsSafe( {
			tag: 'div',
			attributes: { class: 'StylableButton__root', 'data-idx': '3' },
			runtimeSources: [],
		} ) ).toBe( true );
		expect( geometryCandidateIsSafe( {
			tag: 'div',
			attributes: { id: 'generated-3' },
			runtimeSources: [],
		} ) ).toBe( false );
		expect( geometryCandidateIsSafe( {
			tag: 'div',
			attributes: { class: 'carousel-track' },
			runtimeSources: [],
		} ) ).toBe( false );
		expect( geometryCandidateIsSafe( {
			tag: 'nav',
			attributes: { 'aria-label': 'Primary' },
			runtimeSources: [],
		} ) ).toBe( false );
	} );

	it('reflects property-only media state before serializing HTML', async () => {
		const page = {
			evaluate: vi.fn().mockImplementation(async (fn: unknown) =>
				String(fn).includes('DOCTYPE') ? { html: '<html><video autoplay muted></video></html>', findings: [] } : false),
			waitForTimeout: vi.fn(),
			evaluateHandle: async (): Promise<unknown> => serializationProbe(page),
		};

		await expect(capturePageHtml(page as never)).resolves.toContain('<video autoplay muted>');
		const mediaCalls = page.evaluate.mock.calls.filter(([fn]) =>
			/source\.setAttribute\(property|adoptedStyleSheets|snapshot\.outerHTML|frame\.removeAttribute\(attribute\)/.test(String(fn)));
		expect(String(mediaCalls[0][0])).toContain('source.setAttribute(property');
		expect(String(mediaCalls[0][0])).toContain('source.currentSrc || source.src');
		expect(String(mediaCalls[0][0])).toContain('frame.getBoundingClientRect()');
		expect(String(mediaCalls[1][0])).toContain('adoptedStyleSheets');
		expect(String(mediaCalls[2][0])).toContain('document.documentElement.cloneNode');
		expect(String(mediaCalls[2][0])).toContain('snapshot.outerHTML');
		expect(String(mediaCalls[3][0])).toContain('frame.removeAttribute(attribute)');
	});

	it('synchronizes stylesheets once, after media settling rather than per retry', async () => {
		const page = {
			evaluate: vi.fn().mockImplementation(async (fn: unknown) => {
				const s = String(fn);
				if (s.includes('DOCTYPE')) return { html: '<html></html>', findings: [] };
				// Keep the media-settling loop running to its bound.
				return s.includes('source.setAttribute(property') ? true : undefined;
			}),
			waitForTimeout: vi.fn().mockResolvedValue(undefined),
			evaluateHandle: async (): Promise<unknown> => serializationProbe(page),
		};

		await capturePageHtml(page as never);
		const cssomCalls = page.evaluate.mock.calls.filter(([fn]) => String(fn).includes('adoptedStyleSheets'));
		expect(cssomCalls).toHaveLength(1);
	});

	it('waits only while source-less video elements are pending runtime hydration', async () => {
		let pending = true;
		const page = {
			evaluate: vi.fn().mockImplementation(async (fn: unknown) => {
				const s = String(fn);
				if (s.includes('DOCTYPE')) return { html: '<html><video src="https://cdn.example.test/video.mp4"></video></html>', findings: [] };
				if (s.includes('source.setAttribute(property')) {
					const result = pending;
					pending = false;
					return result;
				}
				return false;
			}),
			waitForTimeout: vi.fn().mockResolvedValue(undefined),
			evaluateHandle: async (): Promise<unknown> => serializationProbe(page),
		};

		await capturePageHtml(page as never);
		expect(page.waitForTimeout).toHaveBeenCalledTimes(1);
		expect(page.waitForTimeout).toHaveBeenCalledWith(200);
	});

  it('captures two viewports and one HTML per URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      const result = await captureScreenshots({
        urls: ['https://example.com/a', 'https://example.com/b'],
        outputDir: dir,
        concurrency: 2,
        settleMs: 0,
        captureImages: true,
      });
      expect(result.captured).toBe(2);
      expect(result.failed).toBe(0);
      expect(existsSync(join(dir, 'screenshots', 'desktop', 'a.png'))).toBe(true);
      expect(existsSync(join(dir, 'screenshots', 'mobile', 'a.png'))).toBe(true);
      expect(existsSync(join(dir, 'screenshots', 'desktop', 'a.scrolled.png'))).toBe(true);
      expect(existsSync(join(dir, 'html', 'a.html'))).toBe(true);
      expect(existsSync(join(dir, 'screenshots', 'manifest.json'))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(dir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(manifest.version).toBe(1);
      expect(Object.keys(manifest.entries)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('overlaps desktop/mobile contexts and deterministically merges like sequential capture', async () => {
    const url = 'https://example.com/overlap';
    const viewports = [{ id: 'desktop', width: 1440, height: 900 }, { id: 'mobile', width: 390, height: 844 }] as const;
    const concurrentDir = mkdtempSync(join(tmpdir(), 'viewport-overlap-'));
    const sequentialDir = mkdtempSync(join(tmpdir(), 'viewport-sequential-'));
    let active = 0;
    let peak = 0;
    let opened = 0;
    let release!: () => void;
    const bothContexts = new Promise<void>(resolve => { release = resolve; });
    const concurrentBrowser = makeMockBrowser();
    const originalNewContext = concurrentBrowser.newContext;
    concurrentBrowser.newContext = vi.fn(async options => {
      const context = await originalNewContext(options);
      opened++;
      peak = Math.max(peak, ++active);
      if (opened === 2) release();
      await bothContexts;
      await new Promise(resolve => setTimeout(resolve, 40));
      const close = context.close;
      context.close = async () => { try { await close(); } finally { active--; } };
      return context;
    });
    const run = async (outputDir: string, browser: MockBrowser, constrained = false) => {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(browser);
      const result = await captureScreenshots({ urls: [url], outputDir, ...(constrained ? {} : { concurrency: 1 }), settleMs: 0, viewports: [...viewports] });
      return { entry: JSON.parse(readFileSync(join(outputDir, 'screenshots', 'manifest.json'), 'utf8')).entries[url], durationMs: result.durationMs };
    };
    const stable = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stable);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
        .filter(([key]) => key !== 'capturedAt')
        .map(([key, child]) => [key, key === 'ms' ? 0 : stable(child)]));
      return value;
    };
    let constrainedMemory: ReturnType<typeof vi.spyOn> | undefined;
    let availableMemory: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const concurrent = await run(concurrentDir, concurrentBrowser);
      expect(peak).toBe(2);
      const phaseMs = Object.values(concurrent.entry.profiles).flatMap((profile: any) => profile.phases).reduce((total: number, phase: any) => total + phase.ms, 0);
      expect(concurrent.durationMs).toBeLessThan(phaseMs);

      constrainedMemory = vi.spyOn(process, 'constrainedMemory').mockReturnValue(1024 ** 3);
      availableMemory = vi.spyOn(process, 'availableMemory').mockReturnValue(900 * 1024 ** 2);
      const sequentialBrowser = makeMockBrowser();
      const sequentialNewContext = sequentialBrowser.newContext;
      let sequentialActive = 0;
      let sequentialPeak = 0;
      sequentialBrowser.newContext = vi.fn(async options => {
        const context = await sequentialNewContext(options);
        sequentialPeak = Math.max(sequentialPeak, ++sequentialActive);
        const close = context.close;
        context.close = async () => { try { await close(); } finally { sequentialActive--; } };
        return context;
      });
      const sequential = await run(sequentialDir, sequentialBrowser, true);
      expect(sequentialPeak).toBe(1);
      expect(JSON.stringify(stable(concurrent.entry))).toBe(JSON.stringify(stable(sequential.entry)));
    } finally {
      constrainedMemory?.mockRestore();
      availableMemory?.mockRestore();
      rmSync(concurrentDir, { recursive: true, force: true });
      rmSync(sequentialDir, { recursive: true, force: true });
    }
  });

  it('relaunches a browser that disconnects mid-segment and captures the remaining routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const connect = connectBrowser as ReturnType<typeof vi.fn>;
      connect.mockReset();
      connect
        .mockResolvedValueOnce(makeCrashingBrowser('https://example.com/b'))
        .mockResolvedValue(makeMockBrowser());
      const urls = ['a', 'b', 'c', 'd'].map((p) => `https://example.com/${p}`);
      const result = await captureScreenshots({ urls, outputDir: dir, concurrency: 1, settleMs: 0 });
      expect(result.failed).toBe(0);
      expect(result.captured).toBe(4);
      expect(result.browserRestarts).toBe(1);
      expect(log).toHaveBeenCalledWith('[restart] browser disconnected mid-segment; relaunching');
      expect(connect).toHaveBeenCalledTimes(2);
      for (const p of ['a', 'b', 'c', 'd']) expect(existsSync(join(dir, 'html', `${p}.html`))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(dir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(JSON.stringify(manifest)).not.toContain(CLOSED);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('snapshots the initial document before learning and projects the learned evidence before the full-page raster', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    const pages: ReturnType<typeof makeGoodPage>[] = [];
    try {
		learnAndApplyFluidGeometryMock.mockClear();
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser(() => {
        const page = makeGoodPage();
        pages.push(page);
        return page;
      }));
      await captureScreenshots({
        urls: ['https://example.com/a'],
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
        captureImages: true,
		learnFluid: true,
      });
      expect(pages).toHaveLength(2);
	  expect(learnAndApplyFluidGeometryMock).toHaveBeenCalledTimes(2);
	  expect(learnAndApplyFluidGeometryMock.mock.calls[0]?.[1]).toMatchObject({ document: 'desktop' });
	  expect(learnAndApplyFluidGeometryMock.mock.calls[1]?.[1]).toMatchObject({ document: 'mobile' });
	  expect(learnAndApplyFluidGeometryMock.mock.invocationCallOrder[0]).toBeLessThan(
		pages[0].screenshot.mock.invocationCallOrder[0],
	  );
	  const serializationOrder = pages[0].evaluate.mock.invocationCallOrder.find(
		(_: number, index: number) => String(pages[0].evaluate.mock.calls[index][0]).includes('DOCTYPE'),
	  );
      expect(serializationOrder!).toBeLessThan(learnAndApplyFluidGeometryMock.mock.invocationCallOrder[0]);
      const finalSerialization = pages[0].evaluate.mock.invocationCallOrder.filter(
        (_: number, index: number) => String(pages[0].evaluate.mock.calls[index][0]).includes('DOCTYPE'),
      ).at(-1);
      expect(finalSerialization!).toBeLessThan(pages[0].screenshot.mock.invocationCallOrder[0]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes palette.json, typography.json, and breakpoints.json from one representative URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      const result = await captureScreenshots({
        urls: ['https://example.com/a', 'https://example.com/b'],
        outputDir: dir,
        concurrency: 2,
        settleMs: 0,
      });
      expect(result.captured).toBe(2);
      expect(existsSync(join(dir, 'palette.json'))).toBe(true);
      expect(existsSync(join(dir, 'typography.json'))).toBe(true);
      expect(existsSync(join(dir, 'breakpoints.json'))).toBe(true);
      const palette = JSON.parse(readFileSync(join(dir, 'palette.json'), 'utf8'));
      const typo = JSON.parse(readFileSync(join(dir, 'typography.json'), 'utf8'));
      const bp = JSON.parse(readFileSync(join(dir, 'breakpoints.json'), 'utf8'));
      expect(palette.version).toBe(1);
      expect(palette.sampledUrls).toBe(1);
      expect(typo.version).toBe(1);
      expect(typo.sampledUrls).toBe(1);
      expect(bp.version).toBe(1);
      expect(bp.sampledUrls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers the homepage as the single representative analysis URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      await captureScreenshots({
        urls: ['https://example.com/about', 'https://example.com'],
        outputDir: dir,
        concurrency: 2,
        settleMs: 0,
      });
      const palette = JSON.parse(readFileSync(join(dir, 'palette.json'), 'utf8'));
      expect(palette.sampledUrls).toBe(1);
      expect(palette.colors.map((c: { hex: string }) => c.hex)).toEqual(['#111111']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips existing files when force=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      await captureScreenshots({ urls: ['https://example.com/a'], outputDir: dir, concurrency: 1, settleMs: 0 });
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      const result = await captureScreenshots({ urls: ['https://example.com/a'], outputDir: dir, concurrency: 1, settleMs: 0 });
      expect(result.captured).toBe(0);
      expect(result.skipped).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('recaptures orphaned artifacts with partial manifest=%s', async (partial) => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    const url = 'https://example.com/';
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      await captureScreenshots({ urls: [url], outputDir: dir, settleMs: 0 });
      writeFileSync(join(dir, 'screenshots', 'manifest.json'), JSON.stringify({
        version: 1,
        entries: partial ? { [url]: { slug: 'homepage', capturedAt: new Date().toISOString() } } : {},
      }));
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      const result = await captureScreenshots({ urls: [url], outputDir: dir, settleMs: 0 });
      expect(result.captured).toBe(1);
      const manifest = JSON.parse(readFileSync(join(dir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(manifest.entries[url].html).toBe('html/homepage.html');
      expect(readFileSync(join(dir, manifest.entries[url].html), 'utf8')).toContain('hello');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops off-origin URLs after the entry route and rejects an off-origin entry route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      const result = await captureScreenshots({
        urls: ['https://a.com/x', 'https://b.com/y'],
        outputDir: dir,
      });
      expect(result.urls).toEqual(['https://a.com/x']);
      expect(result.routeDiagnostics).toEqual([
        { code: 'route_off_origin', url: 'https://b.com/y', reason: 'discovered URL is outside the entry origin https://a.com', unit: 'route', severity: 'warning' },
      ]);
      await expect(
        captureScreenshots({
          urls: ['https://b.com/y', 'https://a.com/x'],
          primaryUrl: 'https://a.com/',
          outputDir: dir,
        }),
      ).rejects.toThrow(/same-origin|violation/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects outputDir path traversal', async () => {
    await expect(
      captureScreenshots({
        urls: ['https://a.com/x'],
        // relative path — normalize keeps the leading '..' (join would collapse it)
        outputDir: '../escape',
      }),
    ).rejects.toThrow(/traversal|outside/i);
  });

  it('restarts the browser every N URLs at batch boundaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      let connects = 0;
      (connectBrowser as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        connects++;
        return makeMockBrowser();
      });
      const urls = Array.from({ length: 6 }, (_, i) => `https://example.com/p${i}`);
      const result = await captureScreenshots({
        urls,
        outputDir: dir,
        concurrency: 2,
        browserRestartEvery: 3,
        settleMs: 0,
      });
      expect(result.captured).toBe(6);
      expect(result.browserRestarts).toBeGreaterThan(0);
      expect(connects).toBeGreaterThan(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips scrolled capture on pages too short for the scroll offset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      // Mock: scrollHeight is 500 (less than desktop viewport 900 * 1.5 = 1350, plus 900 for the clip)
      const shortPage = () => {
        const p = makeGoodPage();
        p.evaluate = vi.fn().mockImplementation(async (fn: unknown) => {
          const s = String(fn);
          if (s.includes('glyphs.push')) return [];
          if (s.includes('swap.still')) return [];
          if (s.includes('DOCTYPE')) return { html: '<html><body>hello</body></html>', findings: [] };
          if (s.includes('__dlaCleanup')) return { url: 'https://example.com/short', viewport: 1440, removed: 0, records: [], truncated: false, failures: [], residual: 0 };
          if (s.includes('document.documentElement.classList')) return { width: 1440, html: [], body: [] };
          if (s.includes('baseUrl: document.baseURI')) return { url: p.url(), baseUrl: p.url() };
          if (s.includes('scrollHeight')) return 500;
          // site-analysis evaluate
          if (s.includes('tokenRules')) return { backgrounds: [], typography: {}, components: {}, document: { title: '', metaDescription: '', openGraph: {}, jsonLd: [], htmlBytes: 0 }, media: [], tokenRules: [] };
          return { palette: [], typography: {}, metadata: { title: '', metaDescription: '', openGraph: {}, jsonLdTypes: [], htmlBytes: 0 }, breakpoints: { minWidth: [], maxWidth: [] } };
        });
        return p;
      };
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser(shortPage));
      const result = await captureScreenshots({
        urls: ['https://example.com/short'],
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
        captureImages: true,
      });
      // Capture should succeed overall — fullpage captured, scrolled skipped silently.
      expect(result.captured).toBe(1);
      expect(result.failed).toBe(0);
      expect(existsSync(join(dir, 'screenshots', 'desktop', 'short.png'))).toBe(true);
      // Scrolled file should NOT exist
      expect(existsSync(join(dir, 'screenshots', 'desktop', 'short.scrolled.png'))).toBe(false);
      // Manifest entry should have desktop but not desktopScrolled
      const manifest = JSON.parse(readFileSync(join(dir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(manifest.entries['https://example.com/short'].desktop).toBeDefined();
      expect(manifest.entries['https://example.com/short'].desktopScrolled).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips discovered routes that return HTTP 404 instead of failing capture', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeMockBrowser(() => makeGoodPage((url) => url.includes('/ghost') ? 404 : 200))
      );
      const result = await captureScreenshots({
        urls: ['https://example.com/', 'https://example.com/ghost'],
        primaryUrl: 'https://example.com/',
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
      });
      expect(result.failed).toBe(0);
      expect(result.skipped).toBeGreaterThan(0);
      const failures = JSON.parse(readFileSync(join(dir, 'screenshots', 'failures.json'), 'utf8'));
      expect(failures.some((f: { url: string; error: string }) => f.url === 'https://example.com/ghost' && f.error === 'HTTP 404')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still fails when the source URL itself returns HTTP 404', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser(() => makeGoodPage(404)));
      const result = await captureScreenshots({
        urls: ['https://example.com/'],
        primaryUrl: 'https://example.com/',
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
      });
      expect(result.failed).toBeGreaterThan(0);
      expect(result.skipped).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a failure entry when goto returns a non-absent 4xx', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser(() => makeGoodPage(403)));
      const result = await captureScreenshots({
        urls: ['https://example.com/a'],
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
      });
      expect(result.failed).toBeGreaterThan(0);
      const failures = JSON.parse(readFileSync(join(dir, 'screenshots', 'failures.json'), 'utf8'));
      expect(failures.some((f: { stage: string; error: string }) => f.stage === 'goto' && f.error === 'HTTP 403')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never reloads or rewrites baseline artifacts after a failed disclosure exploration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    const page = Object.assign(makeGoodPage(), { setViewportSize: vi.fn().mockResolvedValue(undefined) });
    const evaluate = page.evaluate.getMockImplementation()!;
    let probed = false;
    let reloads = 0;
    page.evaluate.mockImplementation(async (fn: unknown) => {
      if (String(fn).includes('no unique locally mounted panel')) {
        probed = true;
        throw new Error('unrestored disclosure');
      }
      return evaluate(fn);
    });
    const goto = page.goto.getMockImplementation()!;
    page.goto.mockImplementation(async (url: string) => {
      await goto(url);
      if (probed) reloads++;
      return { status: () => probed ? 403 : 200, text: async () => '<html><body>hello</body></html>' };
    });
    (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser(() => page));
    try {
      const result = await captureScreenshots({
        urls: ['https://example.com/home'], outputDir: dir, concurrency: 1, settleMs: 0,
        viewports: [{ id: 'desktop', width: 1440, height: 900 }], learnFluid: false, captureImages: true,
      });
      expect(result).toMatchObject({ captured: 1, failed: 0 });
      expect(reloads).toBe(0);
      expect(page.screenshot).toHaveBeenCalled();
      expect(existsSync(join(dir, 'html', 'home.html'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to persist HTML when the live page drifted to a different route mid-capture, and records the drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeMockBrowser(() => {
          const page = makeGoodPage();
          // Simulate a control clicked during a DOM-mutating capture step (lazy
          // load, disclosure hydration…) turning out to navigate a client-routed
          // SPA: by the time HTML is serialized, page.url() names a different
          // route than the one this pass was asked to capture.
          page.url = vi.fn(() => drifted ? 'https://example.com/browse' : 'https://example.com/home');
          return page;
        }),
      );
      let drifted = false;
      const result = await captureScreenshots({
        urls: ['https://example.com/home'],
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
        beforeSerialize: async () => { drifted = true; },
      });
      expect(result.failed).toBeGreaterThan(0);
      expect(existsSync(join(dir, 'html', 'home.html'))).toBe(false);
      const failures = JSON.parse(readFileSync(join(dir, 'screenshots', 'failures.json'), 'utf8'));
      expect(
        failures.some(
          (f: { stage: string; error: string }) =>
            f.stage === 'content' &&
            /route drift/.test(f.error) &&
            f.error.includes('example.com/browse') &&
            f.error.includes('example.com/home'),
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not treat a benign URL difference (trailing slash + SPA replaceState hash) as route drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(
        makeMockBrowser(() => {
          const page = makeGoodPage();
          // A trailing slash, a query string, and a hash the SPA's own
          // initial replaceState left behind (still naming the same path) —
          // none of these are drift.
          page.url = vi.fn().mockReturnValue('https://example.com/home/?ref=abc#/home');
          return page;
        }),
      );
      const result = await captureScreenshots({
        urls: ['https://example.com/home'],
        outputDir: dir,
        concurrency: 1,
        settleMs: 0,
      });
      expect(result.failed).toBe(0);
      expect(existsSync(join(dir, 'html', 'home.html'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('samples evenly across types under a tight limit and always includes the homepage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      // 20 posts FIRST (sitemap-order leads with one kind), then 5 pages, then a
      // /home homepage last. First-N would capture only posts and miss home.
      const posts = Array.from({ length: 20 }, (_, i) => `https://example.com/blog/post-${i}`);
      const pages = Array.from({ length: 5 }, (_, i) => `https://example.com/info-${i}`);
      const urls = [...posts, ...pages, 'https://example.com/home'];
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      const result = await captureScreenshots({
        urls,
        outputDir: dir,
        concurrency: 3,
        limit: 6,
        settleMs: 0,
      });
      expect(result.captured + result.skipped).toBe(6);
      const manifest = JSON.parse(readFileSync(join(dir, 'screenshots', 'manifest.json'), 'utf8'));
      const capturedUrls = Object.keys(manifest.entries);
      expect(capturedUrls).toHaveLength(6);
      // Homepage (/home) must be present even though it was last in sitemap order.
      expect(capturedUrls).toContain('https://example.com/home');
      const types = capturedUrls.map((u) => classifyUrl(u));
      // The sample must span BOTH posts and pages — not all one kind.
      expect(types).toContain('post');
      expect(types).toContain('page');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('captures all URLs when limit >= count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ss-'));
    try {
      const urls = [
        'https://example.com/blog/post-0',
        'https://example.com/info-0',
        'https://example.com/home',
      ];
      (connectBrowser as ReturnType<typeof vi.fn>).mockResolvedValue(makeMockBrowser());
      const result = await captureScreenshots({
        urls,
        outputDir: dir,
        concurrency: 3,
        limit: 10,
        settleMs: 0,
      });
      expect(result.captured + result.skipped).toBe(3);
      const manifest = JSON.parse(readFileSync(join(dir, 'screenshots', 'manifest.json'), 'utf8'));
      expect(Object.keys(manifest.entries)).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('getHomepageUrl', () => {
  it('returns the real bare-root URL when one exists', () => {
    expect(
      getHomepageUrl(['https://example.com/about', 'https://example.com/', 'https://example.com/contact']),
    ).toBe('https://example.com/');
  });

  it('falls back to a /home slug URL when no bare-root URL exists', () => {
    expect(
      getHomepageUrl(['https://example.com/blog/post-1', 'https://example.com/home', 'https://example.com/contact']),
    ).toBe('https://example.com/home');
  });

  it('prefers the bare root over a /home slug when both are present', () => {
    expect(
      getHomepageUrl(['https://example.com/home', 'https://example.com/']),
    ).toBe('https://example.com/');
  });

  it('recognizes the common homepage slugs case-insensitively (trailing slash tolerated)', () => {
    expect(getHomepageUrl(['https://example.com/p', 'https://example.com/Index'])).toBe('https://example.com/Index');
    expect(getHomepageUrl(['https://example.com/p', 'https://example.com/home-page/'])).toBe('https://example.com/home-page/');
    expect(getHomepageUrl(['https://example.com/p', 'https://example.com/Homepage'])).toBe('https://example.com/Homepage');
  });

  it('falls back to urls[0] when nothing matches', () => {
    expect(
      getHomepageUrl(['https://example.com/about', 'https://example.com/contact']),
    ).toBe('https://example.com/about');
  });

  it('returns null for an empty list', () => {
    expect(getHomepageUrl([])).toBeNull();
  });
});
