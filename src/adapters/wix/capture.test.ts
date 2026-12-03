import { existsSync, readFileSync } from 'node:fs';
import { load } from 'cheerio';
import { JSDOM } from 'jsdom';
import { chromium } from 'playwright';
import { afterEach, describe, expect, vi } from 'vitest';
import { it } from '../../../test/browser.js';
import {
	capture,
	collectWixSlideshowSlides,
	installWixGallerySlideshow,
	isWixTelemetryRequest,
	preserveWixSlideshowSlides,
	revealAndCollectWixSlideshows,
	settleScrollReactiveChrome,
	stripShowcaseMarkup,
	waitForWixSlideChange,
	wixMediaVariant,
	wixMemberPaths,
	wixStaticMediaUrl,
	WIX_CAPTURE_CHROME_SELECTOR,
	WIX_ANCHOR_SCROLL_MAX_MILLISECONDS,
} from './capture.js';
import { wixAdapter } from './index.js';

const variant =
	'https://static.wixstatic.com/media/8e80e7_e9cc2e6993d7493ca165d9fa3e8f503d~mv2.jpg/v1/fill/w_390,h_844,al_c/8e80e7_e9cc2e6993d7493ca165d9fa3e8f503d~mv2.jpg';

/**
 * A conformant fake of Page.waitForFunction: polls the in-page predicate
 * (executed against the stubbed globals) until it reports truthy or the
 * timeout, scaled down by `speed` so ten-second bounds stay unit-test bounds.
 */
function fakeWaitForFunction( speed = 1 ) {
	return async (
		fn: ( arg: never ) => unknown,
		arg: never,
		options?: { timeout?: number }
	): Promise< unknown > => {
		const budget = ( options?.timeout ?? 0 ) / speed;
		const start = Date.now();
		for ( ;; ) {
			if ( await fn( arg ) ) return {};
			if ( Date.now() - start >= budget ) throw new Error( `timed out after ${ options?.timeout }ms` );
			await new Promise( ( resolve ) => setTimeout( resolve, 5 ) );
		}
	};
}

/** Stub the globals the in-page functions reference, so they run against a jsdom document. */
function stubPageGlobals( dom: JSDOM ) {
	vi.stubGlobal( 'document', dom.window.document );
	vi.stubGlobal( 'window', dom.window );
	vi.stubGlobal( 'location', dom.window.location );
	vi.stubGlobal( 'scrollX', 0 );
	vi.stubGlobal( 'scrollY', 0 );
	// jsdom's CSS object omits escape; the walker only escapes fragment ids.
	const css = { escape: ( value: string ) => value.replace( /([^a-zA-Z0-9_\u00A0-\uFFFF-])/g, '\\$1' ) };
	Object.defineProperty( dom.window, 'CSS', { value: css } );
	vi.stubGlobal( 'CSS', css );
	vi.stubGlobal( 'getComputedStyle', dom.window.getComputedStyle.bind( dom.window ) );
}

function fakePreparePage( dom: JSDOM ) {
	const context = { addInitScript: async () => {} };
	return {
		context: () => context,
		evaluate: async ( fn: string | (( arg: never ) => unknown), arg: never ) => {
			if ( typeof fn === 'function' ) return fn( arg );
			return new Function( 'globalThis', fn )( dom.window );
		},
		waitForFunction: fakeWaitForFunction( 500 ),
		mouse: { move: async () => undefined },
		// Locator counts read the staged document: revealAndCollectWixSlideshows
		// gates its sweep on the mounted slideshow count.
		locator: ( selector: string ) => ( {
			count: async () => dom.window.document.querySelectorAll( selector ).length,
			nth: () => ( { locator: () => ( { count: async () => 0 } ) } ),
		} ),
	};
}

function recordingDom( body: string ): { dom: JSDOM; scrolls: string[] } {
	const dom = new JSDOM( `<!doctype html><html><head></head><body>${ body }</body></html>`, {
		url: 'https://www.ketatov.com/',
	} );
	const scrolls: string[] = [];
	dom.window.scrollTo = ( ( options: ScrollToOptions | number ) => {
		scrolls.push( `top:${ typeof options === 'number' ? options : options?.top }` );
	} ) as unknown as typeof window.scrollTo;
	return { dom, scrolls };
}

describe( 'wixMediaVariant', () => {
	it( 'recognises a runtime-swapped crop and keys it by stable media id', () => {
		expect( wixMediaVariant( variant ) ).toEqual( {
			id: '8e80e7_e9cc2e6993d7493ca165d9fa3e8f503d',
			url: variant,
		} );
	} );

	it( 'keys crops of the same asset identically, so viewports can be paired', () => {
		const desktop = variant.replace( 'w_390,h_844', 'w_1440,h_940' );
		expect( wixMediaVariant( desktop )?.id ).toBe( wixMediaVariant( variant )?.id );
	} );

	it( 'ignores a Wix URL that is not a fill variant', () => {
		expect(
			wixMediaVariant(
				'https://static.wixstatic.com/media/8e80e7_e9cc2e6993d7493ca165d9fa3e8f503d~mv2.jpg'
			)
		).toBeNull();
	} );

	it( 'ignores images from other hosts', () => {
		expect( wixMediaVariant( 'https://cdn.example.com/v1/fill/w_390,h_844/photo.jpg' ) ).toBeNull();
	} );

	it( 'ignores empty and local URLs', () => {
		expect( wixMediaVariant( '' ) ).toBeNull();
		expect( wixMediaVariant( '/media/local.avif' ) ).toBeNull();
	} );
} );

describe( 'wixMemberPaths', () => {
	it( 'finds the members area at the root of a connected domain', () => {
		expect( wixMemberPaths( 'https://www.dunbaroakshoa.com/bylaws' ) ).toEqual( [ '/account/' ] );
		expect( wixMemberPaths( 'https://www.example.com/' ) ).toEqual( [ '/account/' ] );
	} );

	it( 'finds it under the site path of a free wixsite.com site', () => {
		expect( wixMemberPaths( 'https://owner.wixsite.com/my-hoa/bylaws' ) ).toEqual( [ '/my-hoa/account/' ] );
		expect( wixMemberPaths( 'https://owner.wixsite.com/my-hoa' ) ).toEqual( [ '/my-hoa/account/' ] );
	} );
} );

describe( 'stripShowcaseMarkup', () => {
	it( 'builds an inner CSS slideshow that fills the captured TPA host box', () => {
		expect( wixStaticMediaUrl( '648e62_abc~mv2.jpg' ) ).toBe(
			'https://static.wixstatic.com/media/648e62_abc~mv2.jpg'
		);
		const { html, css } = stripShowcaseMarkup(
			[
				{ uri: '648e62_one.jpg', title: 'One' },
				{ uri: '648e62_two.jpg', alt: 'Two' },
			],
			{ width: 1340, height: 486 }
		);
		expect( html ).toContain(
			'<img src="https://static.wixstatic.com/media/648e62_one.jpg/v1/fill/w_1340,h_486'
		);
		expect( html ).toContain(
			'<img src="https://static.wixstatic.com/media/648e62_two.jpg/v1/fill/w_1340,h_486'
		);
		expect( html ).toContain( 'alt="One"' );
		expect( html ).toContain( 'alt="Two"' );
		expect( html ).toContain( 'class="data-blocks-engine-capture-slideshow"' );
		expect( html ).toMatch( /^<div class="data-blocks-engine-capture-slideshow">/ );
		expect( html ).not.toContain( '<iframe' );
		expect( html ).not.toMatch( /style="[^"]*(?:width|height):\d+px/ );
		expect( css ).toContain(
			'.data-blocks-engine-capture-slideshow{overflow:hidden;width:100%;height:100%;position:relative}'
		);
		expect( css ).toContain(
			'.data-blocks-engine-capture-slideshow-track{display:flex;height:100%;animation:data-blocks-engine-capture-slideshow'
		);
		expect( css ).toContain( '@keyframes data-blocks-engine-capture-slideshow' );
	} );

	it( 'keeps the original media URL behind each built Wix gallery rendition', () => {
		const source = load( readFileSync( new URL( '../../../test/fixtures/wix-pro-gallery.html', import.meta.url ), 'utf8' ) );
		const items = ( JSON.parse( source( '#wix-warmup-data' ).text() ).galleryItems as { mediaToken: string }[] )
			.map( item => ( { uri: item.mediaToken } ) );
		const { html } = stripShowcaseMarkup( items, { width: 1340, height: 486 } );
		const images = load( html )( 'img' ).toArray();
		expect( images ).toHaveLength( items.length );
		images.forEach( ( image, index ) => {
			const original = `https://static.wixstatic.com/media/${ items[ index ]!.uri }`;
			expect( image.attribs[ 'data-blocks-engine-capture-original-src' ] ).toBe( original );
			expect( image.attribs.src ).toMatch( `${ original }/v1/fill/w_1340,h_486` );
		} );
	} );
} );

describe( 'WIX_CAPTURE_CHROME_SELECTOR', () => {
	it( 'removes attribution and accessibility helpers while preserving runtime-owned overflow controls', () => {
		const $ = load( `
			<nav>
				<button id="authored-more">More</button>
				<li id="menu__more__" aria-hidden="true"><p id="menu__more__label">More</p></li>
				<span id="menu-hiddenA11ySubMenuIndication">Use tab to navigate</span>
			</nav>
			<div id="WIX_ADS">Built with Wix</div>
		` );

		$( WIX_CAPTURE_CHROME_SELECTOR ).remove();

		expect( $( '#menu__more__' ) ).toHaveLength( 1 );
		expect( $( '#menu-hiddenA11ySubMenuIndication' ) ).toHaveLength( 0 );
		expect( $( '#WIX_ADS' ) ).toHaveLength( 0 );
		expect( $( '#authored-more' ).text() ).toBe( 'More' );
	} );
} );

describe( 'installWixGallerySlideshow', () => {
	it.each( [
		[ 'is the wix-iframe wrapper', '<wix-iframe id="comp-x" class="comp-x" data-src=""><iframe src="https://example.test/gallery"></iframe></wix-iframe>' ],
		[ 'contains the wix-iframe', '<div id="comp-x" class="comp-x"><wix-iframe data-src=""><iframe src="https://example.test/gallery"></iframe></wix-iframe></div>' ],
	] )( 'leaves no iframe surface when the host %s', ( _case, host ) => {
		const dom = new JSDOM( `<!doctype html><html><head></head><body>${ host }</body></html>` );
		const originalDocument = globalThis.document;
		Object.defineProperty( globalThis, 'document', { configurable: true, value: dom.window.document } );
		try {
			installWixGallerySlideshow( { compId: 'comp-x', markup: '<div class="data-blocks-engine-capture-slideshow"><img src="a.jpg" alt=""></div>', stylesheet: '' } );
			const document = dom.window.document;
			expect( document.querySelector( 'wix-iframe, iframe' ) ).toBeNull();
			expect( document.querySelector( '#comp-x.comp-x .data-blocks-engine-capture-slideshow' ) ).not.toBeNull();
		} finally {
			Object.defineProperty( globalThis, 'document', { configurable: true, value: originalDocument } );
		}
	} );
} );

describe( 'preserveWixSlideshowSlides', () => {
	it( 'keeps distinct runtime states while preserving their source semantics', () => {
		const dom = new JSDOM( `<!doctype html><html><head></head><body>
			<div class="wixui-slideshow"><div data-testid="slidesWrapper"><article role="region"><h2>First review</h2><p>First complete testimonial.</p><img src="first.jpg" alt="First"></article></div></div>
		</body></html>` );
		const originalDocument = globalThis.document;
		Object.defineProperty( globalThis, 'document', { configurable: true, value: dom.window.document } );
		try {
			preserveWixSlideshowSlides( {
				slideshowIndex: 0,
				slides: [
					'<article role="region"><h2>First review</h2><p>First complete testimonial.</p><img src="first.jpg" alt="First"></article>',
					'<article role="region"><h2>Second review</h2><p>Second complete testimonial.</p><img src="second.jpg" alt="Second"></article>',
				],
			} );

			const slides = dom.window.document.querySelectorAll( '[data-blocks-engine-capture-captured-slide]' );
			expect( slides ).toHaveLength( 2 );
			expect( slides[ 0 ]?.textContent ).toContain( 'First complete testimonial.' );
			expect( slides[ 1 ]?.textContent ).toContain( 'Second complete testimonial.' );
			expect( slides[ 1 ]?.querySelector( 'img' )?.getAttribute( 'src' ) ).toBe( 'second.jpg' );
			expect( slides[ 0 ]?.getAttribute( 'role' ) ).toBe( 'region' );
			expect( dom.window.document.querySelector( '.wixui-slideshow' )?.getAttribute( 'data-blocks-engine-capture-captured-slideshow' ) ).toBe( 'true' );
			expect( dom.window.document.querySelector( '#data-blocks-engine-capture-wix-captured-slideshow-css' )?.textContent ).toContain( 'display:none!important' );
		} finally {
			Object.defineProperty( globalThis, 'document', { configurable: true, value: originalDocument } );
		}
	} );
} );

describe( 'collectWixSlideshowSlides', () => {
	it( 'uses distinct authored dot destinations as the complete state count', async () => {
		const dom = new JSDOM( `<!doctype html><html><head></head><body>
			<div class="wixui-slideshow"><div data-testid="slidesWrapper"><article id="first">First review</article></div><nav aria-label="Reviews"><a href="#first"></a><a href="#second"></a></nav></div>
		</body></html>` );
		const originalDocument = globalThis.document;
		Object.defineProperty( globalThis, 'document', { configurable: true, value: dom.window.document } );
		try {
			const next = {
				count: async () => 1,
				click: async () => {
					dom.window.document.querySelector( '[data-testid="slidesWrapper"]' )!.innerHTML =
						'<article id="second">Second review</article>';
				},
			};
			const absent = { count: async () => 0, nth: () => absent };
			const dots = { count: async () => 2, nth: () => absent };
			const root = {
				count: async () => 1,
				nth: () => ( {
					locator: ( selector: string ) =>
						selector.includes( 'nextButton' ) ? next : selector.includes( 'nav[' ) ? dots : absent,
				} ),
			};
			const page = {
				locator: () => root,
				evaluate: async ( fn: ( arg: never ) => unknown, arg: never ) => fn( arg ),
				waitForFunction: fakeWaitForFunction(),
			};

			await collectWixSlideshowSlides( page as never );

			const slideshow = dom.window.document.querySelector( '.wixui-slideshow' )!;
			expect( slideshow.getAttribute( 'data-blocks-engine-capture-captured-slideshow' ) ).toBe( 'true' );
			expect( slideshow.querySelectorAll( '[data-blocks-engine-capture-captured-slide]' ) ).toHaveLength( 2 );
		} finally {
			Object.defineProperty( globalThis, 'document', { configurable: true, value: originalDocument } );
		}
	} );

	it( 'keeps distinct authored states when navigation declares extra destinations', async () => {
		const states = [ '<article id="shared">First review</article>', '<article id="shared">Second review</article>' ];
		let index = 0;
		const dom = new JSDOM( `<!doctype html><html><head></head><body>
			<div class="wixui-slideshow"><div data-testid="slidesWrapper">${ states[ 0 ] }</div><nav aria-label="Reviews"><a href="#one"></a><a href="#two"></a><a href="#three"></a></nav></div>
		</body></html>` );
		const originalDocument = globalThis.document;
		Object.defineProperty( globalThis, 'document', { configurable: true, value: dom.window.document } );
		try {
			const next = {
				count: async () => 1,
				click: async () => {
					index = ( index + 1 ) % states.length;
					dom.window.document.querySelector( '[data-testid="slidesWrapper"]' )!.innerHTML = states[ index ]!;
				},
			};
			const absent = { count: async () => 0, nth: () => absent };
			const dots = { count: async () => 3, nth: () => absent };
			const root = {
				count: async () => 1,
				nth: () => ( {
					locator: ( selector: string ) =>
						selector.includes( 'nextButton' ) ? next : selector.includes( 'nav[' ) ? dots : absent,
				} ),
			};
			const page = {
				locator: () => root,
				evaluate: async ( fn: ( arg: never ) => unknown, arg: never ) => fn( arg ),
				waitForFunction: fakeWaitForFunction(),
			};

			await collectWixSlideshowSlides( page as never );

			const slideshow = dom.window.document.querySelector( '.wixui-slideshow' )!;
			expect( slideshow.getAttribute( 'data-blocks-engine-capture-captured-slideshow' ) ).toBe( 'true' );
			expect( slideshow.querySelectorAll( '[data-blocks-engine-capture-captured-slide]' ) ).toHaveLength( 2 );
			expect( slideshow.textContent ).toContain( 'First review' );
			expect( slideshow.textContent ).toContain( 'Second review' );
		} finally {
			Object.defineProperty( globalThis, 'document', { configurable: true, value: originalDocument } );
		}
	} );

	it( 'stops at a repeated runtime state and installs the distinct snapshots', async () => {
		let clicks = 0;
		const next = { count: async () => 1, click: async () => void ( clicks++ ) };
		const absent = { count: async () => 0, nth: () => absent };
		const root = {
			count: async () => 1,
			nth: () => ( {
				locator: ( selector: string ) =>
					selector.includes( 'nextButton' ) ? next : absent,
			} ),
		};
		const evaluations = [
			{ html: '<article>First</article>', key: 'First' },
			null,
			{ html: '<article>Second</article>', key: 'Second' },
			undefined,
		];
		const calls: unknown[][] = [];
		const page = {
			locator: () => root,
			evaluate: async ( fn: unknown, arg: unknown ) => {
				calls.push( [ fn, arg ] );
				return evaluations[ calls.length - 1 ];
			},
			waitForFunction: async () => true,
		};

		await collectWixSlideshowSlides( page as never );

		expect( calls ).toHaveLength( 4 );
		expect( calls[ 3 ]?.[ 1 ] ).toEqual( {
			slideshowIndex: 0,
			slides: [ '<article>First</article>', '<article>Second</article>' ],
		} );
		expect( clicks ).toBe( 1 );
	} );

	it( 'records the slideshow as failed when no slide change is observed within the settle bound', async () => {
		const dom = new JSDOM( `<!doctype html><html><head></head><body>
			<div class="wixui-slideshow"><div data-testid="slidesWrapper"><article>Only review</article></div></div>
		</body></html>` );
		const originalDocument = globalThis.document;
		Object.defineProperty( globalThis, 'document', { configurable: true, value: dom.window.document } );
		try {
			const next = { count: async () => 1, click: async () => undefined };
			const absent = { count: async () => 0, nth: () => absent };
			const root = {
				count: async () => 1,
				nth: () => ( {
					locator: ( selector: string ) =>
						selector.includes( 'nextButton' ) ? next : absent,
				} ),
			};
			// The slide never changes, so the wait must exhaust its bound: scaled
			// down here (ten seconds -> twenty milliseconds), never polled around.
			const page = {
				locator: () => root,
				evaluate: async ( fn: ( arg: never ) => unknown, arg: never ) => fn( arg ),
				waitForFunction: fakeWaitForFunction( 500 ),
			};

			await collectWixSlideshowSlides( page as never );

			const slideshow = dom.window.document.querySelector( '.wixui-slideshow' )!;
			expect( slideshow.getAttribute( 'data-blocks-engine-capture-captured-slideshow' ) ).toBe( 'false' );
			expect( slideshow.getAttribute( 'data-blocks-engine-capture-capture-error' ) )
				.toContain( 'fewer than two distinct slideshow states observed' );
		} finally {
			Object.defineProperty( globalThis, 'document', { configurable: true, value: originalDocument } );
		}
	} );
} );

describe( 'waitForWixSlideChange', () => {
	// The slide key is <slide id>\n<text>\n<media>\n<drawings>; with no id,
	// media or drawings the separators remain.
	const keyOf = ( text: string ) => `\n${ text }\n\n`;

	it( 'waits on the observed slide key and reports the change through one wait', async () => {
		const dom = new JSDOM( `<!doctype html><html><head></head><body>
			<div class="wixui-slideshow"><div data-testid="slidesWrapper"><article>First review</article></div></div>
		</body></html>` );
		stubPageGlobals( dom );
		const page = {
			evaluate: async ( fn: ( arg: never ) => unknown, arg: never ) => fn( arg ),
			waitForFunction: fakeWaitForFunction( 500 ),
		};

		// The slide has not changed: the wait runs to its bound (scaled to
		// twenty milliseconds) and reports no change.
		await expect( waitForWixSlideChange( page as never, 0, keyOf( 'First review' ) ) )
			.resolves.toBeNull();

		dom.window.document.querySelector( '[data-testid="slidesWrapper"]' )!.innerHTML =
			'<article>Second review</article>';
		const snapshot = await waitForWixSlideChange( page as never, 0, keyOf( 'First review' ) );
		expect( snapshot?.html ).toContain( 'Second review' );
		expect( snapshot?.key ).toBe( keyOf( 'Second review' ) );
	} );
} );

describe( 'wix prepare anchor sweep', () => {
	it( 'skips the scroll sweep when every same-page fragment resolves to an authored target', async () => {
		const { dom, scrolls } = recordingDom(
			'<nav><a href="#tryforfree">Try</a></nav><section id="tryforfree"></section>'
		);
		stubPageGlobals( dom );
		const page = fakePreparePage( dom );

		await capture.prepare!( page as never, { url: 'https://www.ketatov.com/', viewport: 'desktop' } );

		// The sweep would beat down the document in 600px steps; only the
		// walker's own restores (per fragment, then final) touched the scroll.
		expect( scrolls ).toEqual( [ 'top:0', 'top:0' ] );
		const link = dom.window.document.querySelector( 'a' )!;
		expect( link.getAttribute( 'data-blocks-engine-capture-anchor-fragment' ) ).toBe( 'tryforfree' );
		expect( dom.window.document.getElementById( 'tryforfree' )?.getAttribute( 'data-blocks-engine-capture-anchor-target' ) )
			.toBe( 'tryforfree' );
		expect( link.getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) ).toBeNull();
	} );

	it( 'runs the scroll sweep when a fragment has no authored target, and records why it stays unresolved', async () => {
		const { dom, scrolls } = recordingDom( '<nav><a href="#later">Go</a></nav>' );
		stubPageGlobals( dom );
		const page = fakePreparePage( dom );

		await capture.prepare!( page as never, { url: 'https://www.ketatov.com/', viewport: 'desktop' } );

		// The sweep visits the document (scrollHeight is 0 in jsdom, so one beat
		// down and the return to top) because the runtime is this fragment's
		// only resolver.
		expect( scrolls ).toContain( 'top:0' );
		const link = dom.window.document.querySelector( 'a' )!;
		expect( link.getAttribute( 'data-blocks-engine-capture-anchor-fragment' ) ).toBe( 'later' );
		expect( link.getAttribute( 'data-blocks-engine-capture-anchor-unresolved' ) )
			.toBe( 'no rendered fragment trigger' );
	} );
} );

describe( 'revealAndCollectWixSlideshows', () => {
	it( 'does not sweep when a slideshow is already mounted', async () => {
		const { dom, scrolls } = recordingDom(
			'<div class="wixui-slideshow"><div data-testid="slidesWrapper"><article>One</article></div></div>'
		);
		stubPageGlobals( dom );
		const page = fakePreparePage( dom );

		await revealAndCollectWixSlideshows( page as never );

		// A mounted slideshow proves the runtime hydrated this document; the
		// scroll-reactive visit already happened and must not be redone.
		expect( scrolls ).toEqual( [] );
	} );

	it( 'sweeps on the observed condition when no slideshow mounts, then stops after two empty passes', async () => {
		const { dom, scrolls } = recordingDom( '<main>No widgets here</main>' );
		stubPageGlobals( dom );
		const page = fakePreparePage( dom );

		await revealAndCollectWixSlideshows( page as never );

		// Two sweeps (each beats down and returns to top), one hydration window
		// between them, and no wait after the confirming pass.
		expect( scrolls.filter( ( top ) => top === 'top:0' ) ).toHaveLength( 4 );
	} );

	// Shapes from real server documents: a homepage whose slideshow Wix
	// unmounts until it is in view, and a route that has none.
	const serverWithSlideshow =
		'<html><body><div id="comp-x" class="wixui-slideshow"><div data-testid="slidesWrapper"></div></div></body></html>';
	const serverWithoutSlideshow = '<html><body><section id="comp-y" class="wixui-section"></section></body></html>';

	it( 'skips the sweep when the server document has no slideshow', async () => {
		const { dom, scrolls } = recordingDom( '<main>No widgets here</main>' );
		stubPageGlobals( dom );
		const page = fakePreparePage( dom );

		await revealAndCollectWixSlideshows( page as never, serverWithoutSlideshow );

		expect( scrolls ).toEqual( [] );
	} );

	it( 'sweeps for a server-rendered slideshow the runtime has not mounted', async () => {
		const { dom, scrolls } = recordingDom( '<main>No widgets here</main>' );
		stubPageGlobals( dom );
		const page = fakePreparePage( dom );

		await revealAndCollectWixSlideshows( page as never, serverWithSlideshow );

		expect( scrolls.filter( ( top ) => top === 'top:0' ) ).toHaveLength( 4 );
	} );
} );

describe( 'wix capture', () => {
	it( 'bounds waiting for a delayed anchor scroll to move and settle', () => {
		expect( WIX_ANCHOR_SCROLL_MAX_MILLISECONDS ).toBe( 3000 );
} );

	it( 'declares platform chrome removal selectors', () => {
		expect( capture.removeSelectors ).toEqual( [
			'[id="WIX_ADS"]',
			'[id$="-hiddenA11ySubMenuIndication"]',
		] );
	} );

	it( 'is attached to the adapter', () => {
		expect( wixAdapter.liberation ).toBe( capture );
	} );
} );

describe( 'settleScrollReactiveChrome', () => {
	it( 'returns to the top and tells the scroll handler before the freeze', async () => {
		const calls: string[] = [];
		const dom = new JSDOM( '<header id="SITE_HEADER"></header>' );
		dom.window.scrollTo = ( () => calls.push( 'scrollTo' ) ) as unknown as typeof window.scrollTo;
		dom.window.dispatchEvent = ( ( event: Event ) => {
			calls.push( `dispatch:${ event.type }` );
			return true;
		} ) as unknown as typeof window.dispatchEvent;
		dom.window.document.getAnimations = () => [];
		const page = {
			evaluate: async ( fn: () => unknown ) => {
				vi.stubGlobal( 'window', dom.window );
				vi.stubGlobal( 'document', dom.window.document );
				return fn();
			},
			waitForTimeout: async ( ms: number ) => {
				calls.push( `wait:${ ms }` );
			},
		};

		await settleScrollReactiveChrome( page as never );

		// The order is the contract: a handler that only recomputes on an event
		// needs the event, and its transition needs time before serialization.
		expect( calls ).toEqual( [ 'scrollTo', 'dispatch:scroll', 'wait:400' ] );
	} );
} );

describe( 'Wix telemetry declaration', () => {
	it( 'declares only Wix logging endpoints, never site data or runtime assets', () => {
		expect( capture.telemetryRequest ).toBe( isWixTelemetryRequest );
		expect( isWixTelemetryRequest( 'https://frog.wix.com/bolt-performance' ) ).toBe( true );
		expect( isWixTelemetryRequest( 'https://panorama.wixapps.net/api/v1/bulklog' ) ).toBe( true );
		for ( const url of [
			'https://www.ketatov.com/_api/communities-blog-node-api/v3/categories',
			'https://static.parastorage.com/services/wixstores-client-gallery/1.6050.0/assets/locale/gallery/gallery_en.json',
			'https://siteassets.parastorage.com/pages/pages/thunderbolt',
			'https://frog.wix.com.example/bolt-performance',
			'not a url',
		] ) expect( isWixTelemetryRequest( url ) ).toBe( false );
	} );
} );

afterEach( () => vi.unstubAllGlobals() );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'Wix slideshow capture in a browser', () => {
	it( 'captures template slides that differ only by component and bounds a control the viewport never lays out', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			// Wix template slides share their placeholder text and carry no <img>;
			// each is its own component, swapped in by the arrows and dots. The
			// previous arrow is hidden, as at phone widths.
			const slide = ( id: string, color: string ) => `<div id="${ id }" style="height:200px;background:${ color }"><h2>Slide Title</h2><p>This is a Paragraph.</p></div>`;
			await page.setContent( `<!doctype html><html><body>
				<div class="wixui-slideshow"><div data-testid="slidesWrapper">${ slide( 'comp-a', 'red' ) }</div>
				<button data-testid="prevButton" style="display:none">Previous</button><button data-testid="nextButton">Next</button>
				<nav aria-label="Slides"><a href="./#comp-a">1</a><a href="./#comp-b">2</a><a href="./#comp-c">3</a></nav></div>
				<script>
					const slides = { 'comp-a': 'red', 'comp-b': 'green', 'comp-c': 'blue' };
					const ids = Object.keys( slides );
					const show = ( id ) => { document.querySelector( '[data-testid="slidesWrapper"]' ).innerHTML = ${ JSON.stringify( slide( '__ID__', '__COLOR__' ) ) }.replace( '__ID__', id ).replace( '__COLOR__', slides[ id ] ); };
					const current = () => document.querySelector( '[data-testid="slidesWrapper"] > *' ).id;
					document.querySelector( '[data-testid="nextButton"]' ).onclick = () => show( ids[ ( ids.indexOf( current() ) + 1 ) % ids.length ] );
					for ( const dot of document.querySelectorAll( 'nav a' ) ) dot.onclick = ( event ) => { event.preventDefault(); show( dot.getAttribute( 'href' ).slice( 3 ) ); };
				</script>
			</body></html>` );

			const started = Date.now();
			await collectWixSlideshowSlides( page );
			const elapsed = Date.now() - started;

			expect( await page.getAttribute( '.wixui-slideshow', 'data-blocks-engine-capture-captured-slideshow' ) ).toBe( 'true' );
			expect( await page.locator( '[data-blocks-engine-capture-captured-slide]' ).evaluateAll(
				( slides ) => slides.map( ( slide ) => slide.id )
			) ).toEqual( [ 'comp-a', 'comp-b', 'comp-c' ] );
			// Three observed changes and one bounded unactionable control, not a
			// ten-second settle bound per control or a thirty-second click wait.
			expect( elapsed ).toBeLessThan( 8_000 );
		}
	}, 60_000 );
} );

describe.skipIf( ! existsSync( chromium.executablePath() ) )( 'scroll-reactive Wix header', () => {
	it( 'freezes the load-time header class after capture-time scrolling', async ({ newPage }) => {

		{
			const page = await newPage( { viewport: { width: 1440, height: 900 } } );
			// Wix's handler hides the header on scroll down and leaves "returning"
			// classes on scroll back up instead of restoring the resting state.
			await page.route( 'https://wix.test/**', ( route ) => route.fulfill( { contentType: 'text/html', body: `<!doctype html><html><body style="margin:0">
				<header id="SITE_HEADER" class="MLzr0a SITE_HEADER wixui-header">Header</header><main style="height:5000px"></main>
				<script>addEventListener( 'scroll', () => { document.getElementById( 'SITE_HEADER' ).className = scrollY > 0 ? 'MLzr0a K5KBGW qTsNsd SITE_HEADER wixui-header' : 'MLzr0a chRHgk qTsNsd SITE_HEADER wixui-header'; } );</script>
			</body></html>` } ) );
			await capture.initScript?.( page );
			await page.goto( 'https://wix.test/' );
			// The lazy-load sweep and slideshow reveal scroll before serialization.
			await page.evaluate( () => scrollTo( 0, 3000 ) );
			await page.waitForFunction( () => document.getElementById( 'SITE_HEADER' )?.classList.contains( 'K5KBGW' ) );
			await settleScrollReactiveChrome( page );
			expect( await page.getAttribute( '#SITE_HEADER', 'class' ) ).toBe( 'MLzr0a SITE_HEADER wixui-header' );
		}
	}, 30_000 );
} );
