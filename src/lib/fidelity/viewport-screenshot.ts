import type { CDPSession, Page } from 'playwright';
import { PNG } from 'pngjs';
import { BROKEN_IMAGE_DATA_URL } from '../portable-assets.js';
import { holdVideoFrames } from './video-hold.js';

/** Bound on a pinned responsive image's reload before the full-page raster. */
const PIN_RELOAD_TIMEOUT_MS = 5_000;

/** A full-page frame and the whole number its raster's density was divided by. */
/** Sessions left open by full-page rasters, which still hold that raster's emulation. */
const rasterSessions = new WeakMap<Page, CDPSession[]>();

/**
 * Resize a page that may already have been rastered. After a navigation the
 * emulation of the session attached last wins, so a raster session left open
 * would return the page to the size it was rastered at (#3137).
 */
export async function setObservationViewport( page: Page, viewport: { width: number; height: number } ): Promise<void> {
	const sessions = rasterSessions.get( page ) ?? [];
	rasterSessions.delete( page );
	for ( const session of sessions ) await session.detach();
	await page.setViewportSize( viewport );
}

/**
 * `lateVideos` names the media of videos whose first frame did not arrive in time,
 * `lostImages` the loaded pictures that pinning them for this raster left unloaded.
 */
export interface FullPageRaster { png: Buffer; reduction: number; lateVideos: string[]; lostImages: string[] }

export async function captureFullPageScreenshot( page: Page, excludedMotion: string[] = [], mobile = false ): Promise<Buffer> {
	return ( await captureFullPageRaster( page, excludedMotion, mobile ) ).png;
}

/**
 * Full-page baseline after the caller's cleanup, lazy-load sweep and readiness.
 * `mobile` is whether the page's context emulates a phone (`isMobile`), which
 * Playwright does not expose on the page. `requested` is the reduction of the
 * frame this one will be compared with: two pages of slightly different height
 * must not end up at different densities. A returned `reduction` other than the
 * requested one means the host or the page's size did not allow it.
 */
export async function captureFullPageRaster( page: Page, excludedMotion: string[] = [], mobile = false, requested?: number ): Promise<FullPageRaster> {
	const lateVideos = await holdVideoFrames( page );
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
	// Undoing it asks the host once more; the picture is lost when that fails too.
	const loaded = await page.evaluateHandle( () => [ ...document.images ].filter( image => image.complete && image.naturalWidth > 0 && image.checkVisibility() ).map( image => ( { image, url: image.currentSrc } ) ) );
	//
	// An image whose request failed is pinned to a broken one: reselecting asks the
	// host again, and while that is pending the image takes its full size.
	const responsive = await page.evaluateHandle( ( { pinWaitMs, broken } ) => Promise.all( [ ...document.images ]
		.filter( image => image.currentSrc && ( image.hasAttribute( 'srcset' ) || image.parentElement instanceof HTMLPictureElement ) )
		.map( async image => {
			if ( ! image.complete ) return [];
			const sources = image.parentElement instanceof HTMLPictureElement ? [ ...image.parentElement.querySelectorAll( 'source' ) ] : [];
			const entries = [ image, ...sources ].map( node => ( { node, attributes: [ 'srcset', 'sizes' ].map( name => [ name, node.getAttribute( name ) ] as const ) } ) );
			if ( ! image.naturalWidth ) {
				for ( const { node } of entries ) node.setAttribute( 'srcset', `${ broken } 1w` );
				await image.decode().catch( () => {} );
				return entries;
			}
			const bitmap = await createImageBitmap( image ).catch( () => undefined );
			const resourceWidth = bitmap?.width ?? 0;
			bitmap?.close();
			const density = resourceWidth / image.naturalWidth;
			if ( ! Number.isFinite( density ) || density <= 0 ) return [];
			// Beside a density descriptor src is an implicit 1x candidate that could
			// outrank the pin; beside a width descriptor it is no candidate at all.
			// So pin the same density as a width over a fixed size and leave src in
			// place: sites hide images without one (`img:not([src])`).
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
		} ) ).then( groups => groups.flat() ), { pinWaitMs: PIN_RELOAD_TIMEOUT_MS, broken: BROKEN_IMAGE_DATA_URL } );
	const lostImages = await loaded.evaluate( entries => entries.filter( ( { image } ) => image.isConnected && ! ( image.complete && image.naturalWidth > 0 ) ).map( ( { url } ) => url ) );
	await loaded.dispose();
	// The same transient layout can flip a width media query and back, which
	// starts every transition the flipped rules declare: the raster would catch
	// a header partway between its two sizes. Hold transitions off for this frame.
	//
	// It can also hide an element and show it again (a phone copy beside a desktop
	// copy), which starts its CSS animations over: a header that faded in at load
	// would be caught invisible. An animation that has already ended is held at
	// its end by a delay in the past; one still running is left to the page.
	//
	// It also begins with a page of 1x1px. A carousel whose slides are sized by
	// the page then has next to nothing to scroll, and Chromium moves it back to
	// its start and leaves it there. At that size only, keep the content of every
	// scrolled element larger than its offset; the layout that paints is untouched.
	//
	// Chromium does not render another site's frame while it lies outside the
	// viewport, and at 1x1px nearly every frame does: the raster then shows the
	// page's background where a visitor sees the frame, and a second raster can
	// agree with it. At that size only, keep each shown frame at the viewport's
	// origin, out of any ancestor that would move or clip it. A frame nested in
	// one of these frames is not covered.
	const held = await page.evaluateHandle( () => {
		const sheet = new CSSStyleSheet();
		const mark = 'data-lib-raster-scrolled';
		const frameMark = 'data-lib-raster-frame', aroundFrame = 'data-lib-raster-around-frame';
		const ended = { '': 'data-lib-raster-ended', '::before': 'data-lib-raster-ended-before', '::after': 'data-lib-raster-ended-after' };
		sheet.replaceSync( `*,*::before,*::after,*::backdrop{transition:none!important}
			${ Object.entries( ended ).map( ( [ pseudo, name ] ) => `[${ name }]${ pseudo }{animation-delay:-1e6s!important}` ).join( '' ) }
			[${ mark }]{scroll-snap-type:none!important;overflow-anchor:none!important}
			@media (max-width:1px){
				[${ mark }] *{min-width:100000px!important;min-height:100000px!important}
				[${ mark }][${ mark }]{min-width:0!important;min-height:0!important;max-width:1px!important;max-height:1px!important}
				[${ frameMark }]{position:fixed!important;left:0!important;top:0!important;margin:0!important}
				[${ frameMark }],[${ aroundFrame }]{transform:none!important;translate:none!important;rotate:none!important;scale:none!important;perspective:none!important;filter:none!important;backdrop-filter:none!important;contain:none!important;container-type:normal!important;content-visibility:visible!important;will-change:auto!important}
			}` );
		const roots: ( Document | ShadowRoot )[] = [ document ];
		const scrolled: Element[] = [];
		const finished: { element: Element; name: string }[] = [];
		const framed: { element: Element; name: string }[] = [];
		for ( const root of roots ) {
			for ( const element of root.querySelectorAll( '*' ) ) {
				if ( element.shadowRoot ) roots.push( element.shadowRoot );
				for ( const [ pseudo, name ] of Object.entries( ended ) ) {
					const style = getComputedStyle( element, pseudo || null );
					if ( ! style.animationName || style.animationName === 'none' || style.animationIterationCount.includes( 'infinite' ) || ( style.getPropertyValue( 'animation-timeline' ) || 'auto' ).split( ',' ).some( timeline => timeline.trim() !== 'auto' ) ) continue;
					// An animation that ended without a fill is no longer listed at all.
					const active = element.getAnimations( { subtree: true } ).some( animation => animation instanceof CSSAnimation && animation.playState !== 'finished' &&
						( animation.effect as KeyframeEffect ).target === element && ( ( animation.effect as KeyframeEffect ).pseudoElement ?? '' ) === pseudo );
					if ( ! active ) finished.push( { element, name } );
				}
				if ( element !== document.scrollingElement && ( element.scrollLeft || element.scrollTop ) ) scrolled.push( element );
				if ( element instanceof HTMLIFrameElement && element.checkVisibility() ) {
					framed.push( { element, name: frameMark } );
					for ( let node: Element | null = element; ( node = node.parentElement ?? ( node.getRootNode() as ShadowRoot ).host ?? null ); ) framed.push( { element: node, name: aroundFrame } );
				}
			}
			root.adoptedStyleSheets = [ ...root.adoptedStyleSheets, sheet ];
		}
		for ( const element of scrolled ) element.setAttribute( mark, '' );
		for ( const { element, name } of [ ...finished, ...framed ] ) element.setAttribute( name, '' );
		return { roots, sheet, scrolled, mark, named: [ ...finished, ...framed ] };
	} );
	const unrenderedNoscript = await page.evaluateHandle( () => [ ...document.querySelectorAll<HTMLElement>( 'noscript' ) ]
		.filter( element => ! element.getClientRects().length )
		.map( element => ( { element, display: element.style.getPropertyValue( 'display' ), priority: element.style.getPropertyPriority( 'display' ) } ) ) );
	try {
		await repaintCurrentLayout( page );
		// Never detached: that would drop the emulation declared below from the page
		// itself. The session closes with the page, or when the page is resized.
		const session = await page.context().newCDPSession( page );
		rasterSessions.set( page, [ ...rasterSessions.get( page ) ?? [], session ] );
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
		// the clip's width (no viewport meta, a classic scrollbar), and any page
		// on headless Chromium's own 800x600 screen, so device-size conditions
		// would match that no visitor of this profile meets. Declare the profile
		// here too, so the raster keeps the visitor's layout.
		const screen = await page.evaluate( () => ( { width: window.screen.width, height: window.screen.height, density: devicePixelRatio } ) );
		const portrait = screen.height >= screen.width;
		await session.send( 'Emulation.setDeviceMetricsOverride', {
			...viewport, deviceScaleFactor: screen.density, mobile, screenWidth: screen.width, screenHeight: screen.height,
			...( mobile ? { screenOrientation: portrait ? { type: 'portraitPrimary' as const, angle: 0 } : { type: 'landscapePrimary' as const, angle: 90 } } : {} ),
		} );
		// Disabling scripting also makes Chromium lay out <noscript>, so a
		// fallback the visitor never sees would paint in this raster only.
		// Keep every <noscript> that rendered nothing before the toggle unrendered.
		await unrenderedNoscript.evaluate( entries => { for ( const { element } of entries ) element.style.setProperty( 'display', 'none', 'important' ); } );
		const clip = { x: 0, y: 0, width: metrics.cssVisualViewport.clientWidth, height: Math.max( metrics.cssContentSize.height, metrics.cssVisualViewport.clientHeight ), scale };
		// The frame is stored at one pixel per viewport pixel; a phone's density
		// is dropped below. On a tall page that density alone can take the raster
		// past what Chromium paints, so give up only as much of it as needed.
		const { density } = screen;
		const pixels = clip.width * clip.height * ( scale * density ) ** 2;
		const mostReduction = Math.max( 1, Math.floor( density ) );
		const reductionFor = ( limit: number ) => Math.max( 1, Math.min( mostReduction, Math.ceil( Math.sqrt( pixels / limit ) ) ) );
		let reduction = Math.max( Math.min( mostReduction, requested ?? reductionFor( MAX_RASTER_PIXELS ) ), reductionFor( MAX_FRAME_PIXELS ) );
		// failure-class: operational
		if ( pixels / reduction ** 2 >= MAX_FRAME_PIXELS ) throw new Error( `Page is too large to capture: ${ Math.round( clip.width ) }x${ Math.round( clip.height ) }` );
		const parts = verticalParts( clip.height, scale * density / reduction, viewport.width * density / reduction );
		// Chromium temporarily changes the viewport to paint beyond it. Keep
		// responsive callbacks from committing that transient layout to the DOM.
		await session.send( 'Emulation.setScriptExecutionDisabled', { value: true } );
		// On a heavy page under load that relayout can also leave some tiles
		// painted at the transient size although the document never changed. Such
		// a raster does not reproduce; the settled one does. Accept the first
		// raster a consecutive capture agrees with, otherwise the most frequent.
		const rasters: PNG[] = [];
		try {
			for ( const part of parts ) {
				const attempts: string[] = [];
				let refusals = 0;
				while ( attempts.length < FULL_PAGE_CAPTURE_ATTEMPTS ) {
					// Frame callbacks do not run while scripting is off, so wait here.
					if ( attempts.length ) await new Promise( resolve => setTimeout( resolve, 50 ) );
					try {
						attempts.push( ( await session.send( 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true, clip: { ...clip, ...part, scale: scale / reduction } } ) ).data );
					} catch ( error ) {
						// A host short of memory refuses rasters below Chromium's own
						// limit. Give up more density before giving up the page;
						// rasters of another density cannot agree with these. With
						// none left to give, or parts already cut for this density,
						// wait for the host to free memory.
						if ( ! /capture screenshot|too large/i.test( String( error ) ) ) throw error;
						if ( parts.length === 1 && reduction < mostReduction ) reduction++;
						else if ( refusals++ < REFUSED_RASTER_RETRIES ) await new Promise( resolve => setTimeout( resolve, REFUSED_RASTER_WAIT_MS ) );
						else throw error;
						attempts.length = 0;
						continue;
					}
					if ( attempts.at( -1 ) === attempts.at( -2 ) ) break;
				}
				const settled = attempts.at( -1 ) === attempts.at( -2 ) ? attempts.at( -1 )! : mostFrequent( attempts );
				rasters.push( PNG.sync.read( Buffer.from( settled, 'base64' ) ) );
			}
		} finally {
			await session.send( 'Emulation.setScriptExecutionDisabled', { value: false } );
		}
		const rasterWidth = rasters[ 0 ]!.width;
		const rasterHeight = rasters.reduce( ( total, raster ) => total + raster.height, 0 );
		// CDP rounds fractional emulated screen clips to device pixels.
		const height = Math.round( rasterHeight * viewport.width / rasterWidth );
		const normalized = new PNG( { width: viewport.width, height } );
		for ( let y = 0, index = 0, top = 0; y < height; y++ ) {
			const row = Math.min( rasterHeight - 1, Math.floor( y * rasterHeight / height ) );
			while ( row - top >= rasters[ index ]!.height ) top += rasters[ index++ ]!.height;
			const raster = rasters[ index ]!;
			for ( let x = 0; x < viewport.width; x++ ) {
				const source = ( ( row - top ) * rasterWidth + Math.min( rasterWidth - 1, Math.floor( x * rasterWidth / viewport.width ) ) ) * 4;
				raster.data.copy( normalized.data, ( y * viewport.width + x ) * 4, source, source + 4 );
			}
		}
		return { png: PNG.sync.write( normalized ), reduction, lateVideos, lostImages };
	} finally {
		await unrenderedNoscript.evaluate( entries => {
			for ( const { element, display, priority } of entries ) element.style.setProperty( 'display', display, priority );
		} );
		await unrenderedNoscript.dispose();
		await held.evaluate( ( { roots, sheet, scrolled, mark, named } ) => {
			for ( const element of scrolled ) element.removeAttribute( mark );
			for ( const { element, name } of named ) element.removeAttribute( name );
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

/**
 * The largest raster Chromium is asked for at once. It keeps 512 MiB of tiles
 * per page (2 ** 27 pixels, 256px tiles, so widths round up); past that it leaves
 * the remaining tiles as page background and reports no error.
 *
 * Measured in Chromium 149 headless on a page whose every 64px cell has its own
 * colour and text, checking each cell. Largest rasters that painted completely:
 * 1170x99000 at density 3 and 1440x85000 at density 1, both about 2 ** 26.8;
 * 1440x93000, 1536x80000 (density 2) and 2304x58200 (density 3) lost cells.
 * Every composited layer needs tiles of its own: with one more page-sized layer
 * 2 ** 26 lost cells too, while 2 ** 25 painted with three more at density 1 and
 * two more at density 3. Hence a quarter of the tile budget.
 */
const MAX_RASTER_PIXELS = 2 ** 25;

/** Chromium refuses a raster of 2 GiB (four bytes a pixel); a frame joined from parts keeps that bound on memory. */
const MAX_FRAME_PIXELS = 2 ** 29;

/**
 * Whether a full-page frame from a client that did not record its reduction may
 * be partly blank: those clients rastered the page at once up to 2 ** 28 pixels.
 */
export function mayBePartlyUnpainted( fullPage: Buffer, density: number ): boolean {
	return fullPage.readUInt32BE( 16 ) * fullPage.readUInt32BE( 20 ) * density ** 2 > MAX_RASTER_PIXELS;
}

/**
 * Clips of the page's height, top to bottom, that each stay within what Chromium
 * paints. A beyond-viewport clip keeps the visitor's viewport for `vh` and fixed
 * boxes, both anchored to the top of the document wherever the clip starts, so
 * the parts join into the frame one capture would give. `ratio` is raster pixels
 * per CSS pixel. CDP drops the fraction of a clip's CSS height, so parts have a
 * whole CSS height, and one that also ends on a whole raster pixel.
 */
function verticalParts( height: number, ratio: number, rasterWidth: number ): { y: number; height: number }[] {
	const most = Math.floor( MAX_RASTER_PIXELS / rasterWidth / ratio );
	if ( height * ratio * rasterWidth <= MAX_RASTER_PIXELS || most < 1 ) return [ { y: 0, height } ];
	const misfit = ( css: number ) => Math.abs( css * ratio - Math.round( css * ratio ) );
	let step = most;
	// Half of the largest part is enough choice, and keeps the parts few.
	for ( let css = most; css > most / 2 && misfit( step ) > 1e-6; css-- ) if ( misfit( css ) < misfit( step ) ) step = css;
	return Array.from( { length: Math.ceil( height / step ) }, ( _, index ) => ( { y: index * step, height: Math.min( step, height - index * step ) } ) );
}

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

/**
 * Repaint the page from the layout it has now. Chromium keeps the painted text
 * and lines of a composited element when only the fraction of its position
 * changes, so they stay rounded for an earlier layout: a section that moved from
 * 50.9px to 50.56px while the page loaded paints up to one CSS pixel off one that
 * loaded at 50.56px, with identical geometry. Which of the two a load ends with is
 * a race. Another `paint-order` for one frame discards that paint without changing
 * layout, stacking or compositing; `isolation` or `visibility` would regroup the
 * layers and leave some text rounded differently than an untouched load.
 */
async function repaintCurrentLayout( page: Page ): Promise<void> {
	const repainted = await page.evaluateHandle( () => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync( '*{paint-order:markers stroke fill!important}' );
		const roots: ( Document | ShadowRoot )[] = [ document ];
		for ( const root of roots ) {
			for ( const element of root.querySelectorAll( '*' ) ) if ( element.shadowRoot ) roots.push( element.shadowRoot );
			root.adoptedStyleSheets = [ ...root.adoptedStyleSheets, sheet ];
		}
		return { roots, sheet };
	} );
	try {
		await renderedFrame( page );
	} finally {
		await repainted.evaluate( ( { roots, sheet } ) => {
			for ( const root of roots ) root.adoptedStyleSheets = root.adoptedStyleSheets.filter( adopted => adopted !== sheet );
		} );
		await repainted.dispose();
	}
	await renderedFrame( page );
}

/** Capture the compositor viewport without Playwright's fractional CSS clip. */
export async function captureViewportScreenshot( page: Page ): Promise<Buffer> {
	await holdVideoFrames( page );
	const viewport = page.viewportSize();
	if ( ! viewport ) throw new Error( 'Screenshot viewport is undeclared' );
	await repaintCurrentLayout( page );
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
