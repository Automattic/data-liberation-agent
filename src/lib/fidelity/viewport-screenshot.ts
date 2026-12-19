import type { Page } from 'playwright';
import { PNG } from 'pngjs';
import { holdVideoFrames } from './video-hold.js';

/** Full-page baseline after the caller's cleanup, lazy-load sweep and readiness. */
export async function captureFullPageScreenshot( page: Page, excludedMotion: string[] = [] ): Promise<Buffer> {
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
	// the visitor sees (an unchanged selection is a no-op); authored srcset/sizes
	// are restored below.
	const responsive = await page.evaluateHandle( () => Promise.all( [ ...document.images ]
		.filter( image => image.currentSrc && ( image.hasAttribute( 'srcset' ) || image.parentElement instanceof HTMLPictureElement ) )
		.map( async image => {
			const raw = new Image();
			raw.src = image.currentSrc;
			await raw.decode().catch( () => undefined );
			const density = raw.naturalWidth && image.naturalWidth ? raw.naturalWidth / image.naturalWidth : 1;
			const sources = image.parentElement instanceof HTMLPictureElement ? [ ...image.parentElement.querySelectorAll( 'source' ) ] : [];
			const entries = [ image, ...sources ].map( node => ( { node, srcset: node.getAttribute( 'srcset' ), sizes: node.getAttribute( 'sizes' ) } ) );
			for ( const { node } of entries ) {
				node.setAttribute( 'srcset', `${ image.currentSrc } ${ density }x` );
				node.removeAttribute( 'sizes' );
			}
			return entries;
		} ) ).then( groups => groups.flat() ) );
	try {
		const session = await page.context().newCDPSession( page );
		try {
			const metrics = await session.send( 'Page.getLayoutMetrics' );
			const viewport = page.viewportSize()!;
			const scale = viewport.width / metrics.cssVisualViewport.clientWidth;
			const clip = { x: 0, y: 0, width: metrics.cssVisualViewport.clientWidth, height: Math.max( metrics.cssContentSize.height, metrics.cssVisualViewport.clientHeight ), scale };
			// captureBeyondViewport relayouts and repaints the whole document inside the
			// command. On a heavy page under load Chromium can return a raster in which
			// some tiles still carry that transient layout (viewport-relative text at a
			// different size) although the document itself never changed. Such a raster
			// does not reproduce; the settled one does. Accept the first raster that a
			// consecutive capture agrees with, otherwise the most frequent one.
			const attempts: string[] = [];
			for ( let attempt = 0; attempt < FULL_PAGE_CAPTURE_ATTEMPTS; attempt++ ) {
				if ( attempt ) await renderedFrame( page );
				const result = await session.send( 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true, clip } );
				attempts.push( result.data );
				if ( attempt && result.data === attempts[ attempt - 1 ] ) break;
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
		} finally { await session.detach(); }
	} finally {
		await decoding.evaluate( entries => {
			for ( const { image, attribute } of entries ) {
				if ( attribute === null ) image.removeAttribute( 'decoding' );
				else image.setAttribute( 'decoding', attribute );
			}
		} );
		await decoding.dispose();
		await responsive.evaluate( entries => {
			for ( const { node, srcset, sizes } of entries ) {
				if ( srcset === null ) node.removeAttribute( 'srcset' );
				else node.setAttribute( 'srcset', srcset );
				if ( sizes === null ) node.removeAttribute( 'sizes' );
				else node.setAttribute( 'sizes', sizes );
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
