import type { Page } from 'playwright';
import { PNG } from 'pngjs';
import { holdVideoFrames } from './video-hold.js';

/** Bound on a pinned responsive image's reload before the full-page raster. */
const PIN_RELOAD_TIMEOUT_MS = 5_000;

/**
 * Full-page baseline after the caller's cleanup, lazy-load sweep and readiness.
 * `mobile` is whether the page's context emulates a phone (`isMobile`), which
 * Playwright does not expose on the page.
 */
export async function captureFullPageScreenshot( page: Page, excludedMotion: string[] = [], mobile = false ): Promise<Buffer> {
	await holdVideoFrames( page );
	// Use the same authored-rest/terminal-entrance pose as geometry measurement.
	const hidden = await page.evaluateHandle( selectors => selectors.flatMap( selector => [ ...document.querySelectorAll<HTMLElement>( selector ) ] ).map( element => {
		const visibility = element.style.visibility;
		element.style.visibility = 'hidden';
		return { element, visibility };
	} ), excludedMotion );
	const effects = await page.evaluateHandle( () => {
		const effects = document.getAnimations().flatMap( animation => animation.effect instanceof KeyframeEffect
			? [ { effect: animation.effect, frames: animation.effect.getKeyframes(), animation } ] : [] );
		for ( const { effect, frames, animation } of effects ) {
			const first = frames[ 0 ], last = frames.at( -1 );
			const entrance = effect.getTiming().iterations !== Infinity && effect.getComputedTiming().endTime !== Infinity &&
				animation.timeline instanceof DocumentTimeline && first?.opacity !== undefined && last?.opacity !== undefined &&
				Number( first.opacity ) < Number( last.opacity ) && Number( last.opacity ) === 1;
			effect.setKeyframes( entrance ? [ { ...last, offset: 0 }, { ...last, offset: 1 } ] : [] );
		}
		return effects;
	} );
	// The full-page raster re-paints the whole document at once. An image whose
	// compositor decode was evicted (a lazy-load sweep decodes every image on a
	// long page) and that is marked decoding=async may be left out of that frame
	// and painted only in the next one, so the capture records the background
	// where a visitor sees the image. Paint every image synchronously for this
	// frame only; authored attributes are restored below.
	const decoding = await page.evaluateHandle( () => [ ...document.images ].map( image => {
		const attribute = image.getAttribute( 'decoding' );
		image.decoding = 'sync';
		return { image, attribute };
	} ) );
	// captureBeyondViewport lays the document out beyond the visitor's viewport,
	// so width media conditions in sizes/<source media> can briefly change and
	// reselect a different responsive candidate. Whether that candidate loads
	// before the raster is a race. Pin every image to the candidate and density
	// the visitor sees; authored srcset/sizes/src are restored below.
	//
	// The density comes from the image already loaded in the page, never from a
	// second request: once any route intercepts requests Chromium bypasses its
	// HTTP cache, so a probe `new Image()` re-fetches the candidate through
	// source routing, where it can be throttled, aborted or time out. A bitmap of
	// the loaded image has the file's resource size; naturalWidth is that size
	// divided by the selected density. When the density is unprovable (no
	// decoded bitmap, an SVG without intrinsic size, a zero size) the image is
	// left unpinned rather than pinned at 1x, which would resize it.
	//
	// Rewriting srcset reloads the candidate for the same reason, so the raster
	// waits (bounded) for each pinned image to decode again. A pin whose reload
	// fails is undone, so the authored selection paints instead of a broken image.
	const responsive = await page.evaluateHandle( pinWaitMs => Promise.all( [ ...document.images ]
		.filter( image => image.currentSrc && ( image.hasAttribute( 'srcset' ) || image.parentElement instanceof HTMLPictureElement ) )
		.map( async image => {
			if ( ! image.complete || ! image.naturalWidth ) return [];
			const bitmap = await createImageBitmap( image ).catch( () => undefined );
			const resourceWidth = bitmap?.width ?? 0;
			bitmap?.close();
			const density = resourceWidth / image.naturalWidth;
			if ( ! Number.isFinite( density ) || density <= 0 ) return [];
			const sources = image.parentElement instanceof HTMLPictureElement ? [ ...image.parentElement.querySelectorAll( 'source' ) ] : [];
			// Beside a density descriptor src is an implicit 1x candidate that could
			// outrank the pin; beside a width descriptor it is no candidate at all.
			// So pin the same density as a width over a fixed size and leave src in
			// place: sites hide images without one (`img:not([src])`).
			const entries = [ image, ...sources ].map( node => ( { node, attributes: [ 'srcset', 'sizes' ].map( name => [ name, node.getAttribute( name ) ] as const ) } ) );
			const pinned = entries.map( ( { node } ) => ( { node, attributes: [ [ 'srcset', `${ image.currentSrc } ${ resourceWidth }w` ], [ 'sizes', `${ image.naturalWidth }px` ] ] as const } ) );
			// Pin, then undo the pin if its reload does not decode in time.
			for ( const attempt of [ pinned, entries ] ) {
				for ( const { node, attributes } of attempt ) for ( const [ name, value ] of attributes ) {
					if ( value === null ) node.removeAttribute( name );
					else node.setAttribute( name, value );
				}
				const decoded = await Promise.race( [
					image.decode().then( () => image.naturalWidth > 0, () => false ),
					new Promise<boolean>( resolve => setTimeout( () => resolve( image.complete && image.naturalWidth > 0 ), pinWaitMs ) ),
				] );
				if ( attempt === pinned && decoded ) return entries;
			}
			return [];
		} ) ).then( groups => groups.flat() ), PIN_RELOAD_TIMEOUT_MS );
	// The same transient layout can flip a width media query and back, which
	// starts every transition the flipped rules declare: the raster would catch
	// a header partway between its two sizes. Hold transitions off for this frame.
	//
	// It also begins with a page of 1x1px. A carousel whose slides are sized by
	// the page then has next to nothing to scroll, and Chromium moves it back to
	// its start and leaves it there. At that size only, keep the content of every
	// scrolled element larger than its offset; the layout that paints is untouched.
	const held = await page.evaluateHandle( () => {
		const sheet = new CSSStyleSheet();
		const mark = 'data-lib-raster-scrolled';
		sheet.replaceSync( `*,*::before,*::after,*::backdrop{transition:none!important}
			[${ mark }]{scroll-snap-type:none!important;overflow-anchor:none!important}
			@media (max-width:1px){
				[${ mark }] *{min-width:100000px!important;min-height:100000px!important}
				[${ mark }][${ mark }]{min-width:0!important;min-height:0!important;max-width:1px!important;max-height:1px!important}
			}` );
		const roots: ( Document | ShadowRoot )[] = [ document ];
		const scrolled: Element[] = [];
		for ( const root of roots ) {
			for ( const element of root.querySelectorAll( '*' ) ) {
				if ( element.shadowRoot ) roots.push( element.shadowRoot );
				if ( element !== document.scrollingElement && ( element.scrollLeft || element.scrollTop ) ) scrolled.push( element );
			}
			root.adoptedStyleSheets = [ ...root.adoptedStyleSheets, sheet ];
		}
		for ( const element of scrolled ) element.setAttribute( mark, '' );
		return { roots, sheet, scrolled, mark };
	} );
	const unrenderedNoscript = await page.evaluateHandle( () => [ ...document.querySelectorAll<HTMLElement>( 'noscript' ) ]
		.filter( element => ! element.getClientRects().length )
		.map( element => ( { element, display: element.style.getPropertyValue( 'display' ), priority: element.style.getPropertyPriority( 'display' ) } ) ) );
	try {
		const session = await page.context().newCDPSession( page );
		try {
			// A phone page can be left zoomed in: Wix, for one, briefly declares an
			// initial-scale taken from the screen, and the zoom outlives it. A page
			// that declares none loads zoomed out to its whole width (Chromium clamps
			// the scale to that), so return there. A declared scale is the page's own.
			if ( mobile && await page.evaluate( () => ! [ ...document.querySelectorAll<HTMLMetaElement>( 'meta[name="viewport" i]' ) ].some( meta => /initial-scale/i.test( meta.content ) ) ) ) {
				await session.send( 'Emulation.setPageScaleFactor', { pageScaleFactor: 0.01 } );
			}
			const metrics = await session.send( 'Page.getLayoutMetrics' );
			const viewport = page.viewportSize()!;
			const scale = viewport.width / metrics.cssVisualViewport.clientWidth;
			// Emulation belongs to the CDP session that set it. A beyond-viewport
			// capture in this one would lay a phone page out as a desktop page of
			// the clip's width: no viewport meta, a classic scrollbar. Declare the
			// phone here too, so the raster keeps the visitor's layout.
			if ( mobile ) {
				const screen = await page.evaluate( () => ( { width: window.screen.width, height: window.screen.height, density: devicePixelRatio } ) );
				const portrait = screen.height >= screen.width;
				await session.send( 'Emulation.setDeviceMetricsOverride', {
					...viewport, deviceScaleFactor: screen.density, mobile: true, screenWidth: screen.width, screenHeight: screen.height,
					screenOrientation: portrait ? { type: 'portraitPrimary', angle: 0 } : { type: 'landscapePrimary', angle: 90 },
				} );
			}
			// Disabling scripting also makes Chromium lay out <noscript>, so a
			// fallback the visitor never sees would paint in this raster only.
			// Keep every <noscript> that rendered nothing before the toggle unrendered.
			await unrenderedNoscript.evaluate( entries => { for ( const { element } of entries ) element.style.setProperty( 'display', 'none', 'important' ); } );
			const clip = { x: 0, y: 0, width: metrics.cssVisualViewport.clientWidth, height: Math.max( metrics.cssContentSize.height, metrics.cssVisualViewport.clientHeight ), scale };
			// The frame is stored at one pixel per viewport pixel; a phone's density
			// is dropped below. On a very tall page that density alone can take the
			// raster past what Chromium will capture, so give up only as much of it
			// as the page needs.
			const density = await page.evaluate( () => devicePixelRatio );
			const pixels = clip.width * clip.height * ( scale * density ) ** 2;
			const mostReduction = Math.max( 1, Math.floor( density ) );
			let reduction = Math.max( 1, Math.min( mostReduction, Math.ceil( Math.sqrt( pixels / MAX_RASTER_PIXELS ) ) ) );
			// Chromium temporarily changes the viewport to paint beyond it. Keep
			// responsive callbacks from committing that transient layout to the DOM.
			await session.send( 'Emulation.setScriptExecutionDisabled', { value: true } );
			// On a heavy page under load that relayout can also leave some tiles
			// painted at the transient size although the document never changed. Such
			// a raster does not reproduce; the settled one does. Accept the first
			// raster a consecutive capture agrees with, otherwise the most frequent.
			const attempts: string[] = [];
			let refusals = 0;
			try {
				while ( attempts.length < FULL_PAGE_CAPTURE_ATTEMPTS ) {
					// Frame callbacks do not run while scripting is off, so wait here.
					if ( attempts.length ) await new Promise( resolve => setTimeout( resolve, 50 ) );
					try {
						attempts.push( ( await session.send( 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true, clip: { ...clip, scale: scale / reduction } } ) ).data );
					} catch ( error ) {
						// A host short of memory refuses rasters below Chromium's own
						// limit. Give up more density before giving up the page;
						// rasters of another density cannot agree with these. With
						// none left to give, wait for the host to free memory.
						if ( ! /capture screenshot|too large/i.test( String( error ) ) ) throw error;
						if ( reduction < mostReduction ) reduction++;
						else if ( refusals++ < REFUSED_RASTER_RETRIES ) await new Promise( resolve => setTimeout( resolve, REFUSED_RASTER_WAIT_MS ) );
						else throw error;
						attempts.length = 0;
						continue;
					}
					if ( attempts.at( -1 ) === attempts.at( -2 ) ) break;
				}
			} finally {
				await session.send( 'Emulation.setScriptExecutionDisabled', { value: false } );
			}
			const settled = attempts.at( -1 ) === attempts.at( -2 ) ? attempts.at( -1 )! : mostFrequent( attempts );
			const raster = PNG.sync.read( Buffer.from( settled, 'base64' ) );
			// CDP rounds fractional emulated screen clips to device pixels.
			const height = Math.round( raster.height * viewport.width / raster.width );
			const normalized = new PNG( { width: viewport.width, height } );
			for ( let y = 0; y < height; y++ ) for ( let x = 0; x < viewport.width; x++ ) {
				const source = ( Math.min( raster.height - 1, Math.floor( y * raster.height / height ) ) * raster.width + Math.min( raster.width - 1, Math.floor( x * raster.width / viewport.width ) ) ) * 4;
				raster.data.copy( normalized.data, ( y * viewport.width + x ) * 4, source, source + 4 );
			}
			return PNG.sync.write( normalized );
		} finally {
			// Detaching drops the phone emulation from the page itself; that
			// session closes with the page instead.
			if ( ! mobile ) await session.detach();
		}
	} finally {
		await unrenderedNoscript.evaluate( entries => {
			for ( const { element, display, priority } of entries ) element.style.setProperty( 'display', display, priority );
		} );
		await unrenderedNoscript.dispose();
		await held.evaluate( ( { roots, sheet, scrolled, mark } ) => {
			for ( const element of scrolled ) element.removeAttribute( mark );
			for ( const root of roots ) root.adoptedStyleSheets = root.adoptedStyleSheets.filter( adopted => adopted !== sheet );
		} );
		await held.dispose();
		await decoding.evaluate( entries => {
			for ( const { image, attribute } of entries ) {
				if ( attribute === null ) image.removeAttribute( 'decoding' );
				else image.setAttribute( 'decoding', attribute );
			}
		} );
		await decoding.dispose();
		await responsive.evaluate( entries => {
			for ( const { node, attributes } of entries ) for ( const [ name, value ] of attributes ) {
				if ( value === null ) node.removeAttribute( name );
				else node.setAttribute( name, value );
			}
		} );
		await responsive.dispose();
		await effects.evaluate( effects => { for ( const { effect, frames } of effects ) effect.setKeyframes( frames ); } );
		await effects.dispose();
		await hidden.evaluate( entries => { for ( const { element, visibility } of entries ) element.style.visibility = visibility; } );
		await hidden.dispose();
	}
}

const FULL_PAGE_CAPTURE_ATTEMPTS = 4;

/** Retries of a raster refused at the lowest density, and the pause before each. */
const REFUSED_RASTER_RETRIES = 3;
const REFUSED_RASTER_WAIT_MS = 1_000;

/** Chromium refuses a raster of 2 GiB (four bytes a pixel); stay at half of that. */
const MAX_RASTER_PIXELS = 2 ** 28;

/** The most frequent value; ties go to the latest. */
function mostFrequent( values: string[] ): string {
	const counts = new Map<string, number>();
	for ( const value of values ) counts.set( value, ( counts.get( value ) ?? 0 ) + 1 );
	return values.reduce( ( best, value ) => counts.get( value )! >= counts.get( best )! ? value : best );
}

/** Resolve after the page renders two frames, bounded so a page that never paints cannot hang capture. */
async function renderedFrame( page: Page, timeoutMs = 1_000 ): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race( [
			page.evaluate( () => new Promise<void>( resolve => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) ) ).catch( () => undefined ),
			new Promise<void>( resolve => { timer = setTimeout( resolve, timeoutMs ); } ),
		] );
	} finally { clearTimeout( timer ); }
}

/** Capture the compositor viewport without Playwright's fractional CSS clip. */
export async function captureViewportScreenshot( page: Page ): Promise<Buffer> {
	await holdVideoFrames( page );
	const viewport = page.viewportSize();
	if ( ! viewport ) throw new Error( 'Screenshot viewport is undeclared' );
	const session = await page.context().newCDPSession( page );
	try {
		const result = await session.send( 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false } );
		const png = Buffer.from( result.data, 'base64' );
		const raster = PNG.sync.read( png );
		if ( raster.width !== viewport.width || raster.height !== viewport.height ) {
			throw new Error( `Screenshot viewport mismatch: ${ raster.width }x${ raster.height } !== ${ viewport.width }x${ viewport.height }` );
		}
		return png;
	} finally {
		await session.detach();
	}
}
