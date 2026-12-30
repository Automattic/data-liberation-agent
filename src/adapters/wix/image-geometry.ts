// src/adapters/wix/image-geometry.ts
//
// Wix's `<wow-image>` runtime sizes its `<img>` in pixels to the image's
// container on every resize: `width:1440px;height:715px` at 1440, then
// `width:980px;height:715px` at 390, with `object-fit` already inline. The
// relationship it maintains is declared on the host's `data-image-info`, so
// the copy can carry it as container-relative CSS instead of the width sweep
// rediscovering it from pixels.
//
import type { Page } from 'playwright';
import { wixStaticMediaUrl } from './capture.js';
import { FALLBACK_SRC_ATTRIBUTE } from '../../lib/fallback-sources.js';
export const ORIGINAL_SRC_ATTRIBUTE = 'data-blocks-engine-capture-original-src';

type WixDeclaredImage = { src: string; originalSrc?: string; width?: number; height?: number };

const WIX_IMAGE_HOST = 'wow-image[data-image-info]';
/** The host's `<img>`: a direct child, or inside the `<picture>` some Wix sites wrap it in. */
const WIX_HOST_IMAGE = ':scope > img, :scope > picture > img';
/**
 * The low-quality placeholder Wix shows before the real image loads: a
 * `blur_N` transform, after an optional `crop/…` step for a cropped image.
 */
const WIX_BLUR_PLACEHOLDER = /^https:\/\/static\.wixstatic\.com\/media\/[^?#]+\/v1\/(?:crop\/[^/]+\/)?[^/]+\/[^/]*\bblur_\d+/;
export const isWixBlurPlaceholder = ( src: string ): boolean => WIX_BLUR_PLACEHOLDER.test( src );

/**
 * On phones Wix sizes a page background to the screen instead of its host,
 * which is as tall as the page: the viewport height plus a fixed 80px,
 * written in pixels at load.
 */
const WIX_VIEWPORT_BACKGROUND = {
	selector: '[data-media-height-override-type="viewport"]',
	height: 'calc(100vh + 80px)',
};

/** Display modes whose rendering is the image filling its container box. */
const OBJECT_FIT: Readonly< Record< string, string > > = { fill: 'cover', fit: 'contain' };

/** Wix `alignType` as the `object-position` the runtime writes for it. */
const OBJECT_POSITION: Readonly< Record< string, string > > = {
	center: '50% 50%',
	top: '50% 0%',
	bottom: '50% 100%',
	left: '0% 50%',
	right: '100% 50%',
	top_left: '0% 0%',
	top_right: '100% 0%',
	bottom_left: '0% 100%',
	bottom_right: '100% 100%',
};

export interface WixImageGeometry {
	objectFit: string;
	objectPosition: string;
}

/**
 * The CSS a `data-image-info` declaration stands for, or null when its display
 * mode or alignment is not one whose container-relative rendering is known.
 *
 * Pure, so the declaration shape this depends on is testable without a browser.
 */
export function wixImageGeometry( imageInfo: string | null ): WixImageGeometry | null {
	let info: unknown;
	try {
		info = JSON.parse( imageInfo ?? '' );
	} catch {
		return null;
	}
	if ( ! info || typeof info !== 'object' ) return null;
	const { displayMode, alignType, imageData } = info as { displayMode?: unknown; alignType?: unknown; imageData?: { displayMode?: unknown } };
	if ( typeof displayMode !== 'string' || typeof alignType !== 'string' ) return null;
	if ( imageData?.displayMode !== undefined && imageData.displayMode !== displayMode ) return null;
	const objectFit = Object.hasOwn( OBJECT_FIT, displayMode ) ? OBJECT_FIT[ displayMode ] : undefined;
	const objectPosition = Object.hasOwn( OBJECT_POSITION, alignType ) ? OBJECT_POSITION[ alignType ] : undefined;
	return objectFit && objectPosition ? { objectFit, objectPosition } : null;
}

/**
 * In-page: replace each declared image's pixel box with `100%` of its host (or
 * the viewport height a phone page background follows) and stop the host re-deriving pixels, now or from work it already queued. An image is left to the runtime
 * unless its inline pixels are that box, its inline fit and position are
 * what the declaration stands for, the rewrite renders the same box, and the
 * runtime can be told to stop observing resizes.
 */
function applyWixImageGeometry( { selector, viewportBackground, declared }: { selector: string; viewportBackground: { selector: string; height: string }; declared: Array< { info: string | null; geometry: WixImageGeometry | null } > } ): number {
	const hosts = [ ...document.querySelectorAll< HTMLElement & { unobserveResize?: () => void } >( selector ) ];
	const pixels = ( value: string ): number | null => /^\d+(?:\.\d+)?px$/.test( value ) ? parseFloat( value ) : null;
	const near = ( a: DOMRect, b: { x: number; y: number; width: number; height: number } ) =>
		Math.abs( a.x - b.x ) <= 1 && Math.abs( a.y - b.y ) <= 1 && Math.abs( a.width - b.width ) <= 1 && Math.abs( a.height - b.height ) <= 1;
	let applied = 0;
	hosts.forEach( ( host, index ) => {
		const { info, geometry } = declared[ index ] ?? { info: null, geometry: null };
		if ( host.getAttribute( 'data-image-info' ) !== info ) return;
		const image = host.querySelector< HTMLImageElement >( ':scope > img' );
		if ( ! geometry || ! image || typeof host.unobserveResize !== 'function' ) return;
		const { style } = image;
		const width = pixels( style.width );
		const height = pixels( style.height );
		if ( width === null || height === null || style.getPropertyPriority( 'width' ) || style.getPropertyPriority( 'height' ) ) return;
		if ( style.objectFit !== geometry.objectFit || style.objectPosition !== geometry.objectPosition ) return;
		const box = host.getBoundingClientRect();
		if ( Math.abs( box.width - width ) > 1 ) return;
		const fillsHost = Math.abs( box.height - height ) <= 1;
		if ( ! fillsHost && ! host.closest( viewportBackground.selector ) ) return;
		const relativeHeight = fillsHost ? '100%' : viewportBackground.height;
		const before = image.getBoundingClientRect();
		const previous = image.getAttribute( 'style' ) ?? '';
		style.width = '100%';
		style.height = relativeHeight;
		if ( ! near( image.getBoundingClientRect(), before ) ) {
			image.setAttribute( 'style', previous );
			return;
		}
		try {
			host.unobserveResize();
		} catch {
			image.setAttribute( 'style', previous );
			return;
		}
		// The runtime rewrites the pixels from a 250ms timer after its last
		// resize, and observes resizes again on first intersection. Neither
		// ends with `unobserveResize()`, so a late rewrite is undone as it lands.
		new MutationObserver( () => {
			if ( pixels( style.width ) === null || pixels( style.height ) === null ) return;
			if ( style.objectFit !== geometry.objectFit || style.objectPosition !== geometry.objectPosition ) return;
			style.width = '100%';
			style.height = relativeHeight;
		} ).observe( image, { attributes: true, attributeFilter: [ 'style' ] } );
		applied++;
	} );
	return applied;
}

function applyWixImageSources( { selector, imageSelector, sources, originalSrcAttribute }: {
	selector: string; imageSelector: string; sources: Array< ( WixDeclaredImage & { info: string; replaces: string | null } ) | null >;
	originalSrcAttribute: string;
} ): number {
	const hosts = [ ...document.querySelectorAll( selector ) ];
	let applied = 0;
	hosts.forEach( ( host, index ) => {
		const source = sources[ index ];
		if ( ! source || host.getAttribute( 'data-image-info' ) !== source.info ) return;
		const image = host.querySelector< HTMLImageElement >( imageSelector );
		if ( ! image || image.hasAttribute( 'srcset' ) || image.getAttribute( 'src' ) !== source.replaces ) return;
		image.setAttribute( 'src', source.src );
		if ( source.originalSrc ) image.setAttribute( originalSrcAttribute, source.originalSrc );
		else image.removeAttribute( originalSrcAttribute );
		if ( source.width && ! image.hasAttribute( 'width' ) ) image.setAttribute( 'width', String( source.width ) );
		if ( source.height && ! image.hasAttribute( 'height' ) ) image.setAttribute( 'height', String( source.height ) );
		applied++;
	} );
	return applied;
}

/**
 * Supply the declared source for Wix images whose runtime never hydrated them:
 * an `<img>` with no source, or one still on its blurred placeholder (a slide
 * the slideshow had not shown long enough to load its real image).
 */
export async function normalizeWixImageSources( page: Page ): Promise< number > {
	const infos = await page.evaluate( ( { selector, imageSelector } ) =>
		[ ...document.querySelectorAll( selector ) ].map( host => {
			const image = host.querySelector( imageSelector );
			return { info: host.getAttribute( 'data-image-info' ), image: !!image && !image.hasAttribute( 'srcset' ), src: image?.getAttribute( 'src' ) ?? null };
		} ), { selector: WIX_IMAGE_HOST, imageSelector: WIX_HOST_IMAGE } );
	const sources = infos.map( ( { info, image, src } ) => {
		if ( !info || !image || ( src !== null && !WIX_BLUR_PLACEHOLDER.test( src ) ) ) return null;
		const declared = wixDeclaredImageSource( info );
		return declared ? { info, replaces: src, ...declared } : null;
	} );
	return page.evaluate( applyWixImageSources, { selector: WIX_IMAGE_HOST, imageSelector: WIX_HOST_IMAGE, sources, originalSrcAttribute: ORIGINAL_SRC_ATTRIBUTE } );
}

/**
 * The real source a `data-image-info` declaration names, sized to its declared
 * target when it has one, or null when it names no image.
 */
export function wixDeclaredImageSource( imageInfo: string ): WixDeclaredImage | null {
	try {
		const value = JSON.parse( imageInfo ) as { imageData?: { uri?: unknown }; targetWidth?: unknown; targetHeight?: unknown };
		const uri = value?.imageData?.uri;
		if ( typeof uri !== 'string' || !uri ) return null;
		const width = value.targetWidth;
		const height = value.targetHeight;
		const sized = typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0;
		const size = sized ? { width: width as number, height: height as number } : undefined;
		const src = wixStaticMediaUrl( uri, size );
		const original = wixStaticMediaUrl( uri );
		return { src, ...( src !== original ? { originalSrc: original } : {} ), ...( size ? { width: size.width, height: size.height } : {} ) };
	} catch { return null; }
}

const WIX_SERIALIZED_IMAGE = /(<wow-image\b[^>]*?\sdata-image-info="([^"]*)"[^>]*>\s*(?:<picture\b[^>]*>\s*(?:<source\b[^>]*>\s*)*)?<img\b[^>]*?\ssrc=")([^"]*)(")/g;
const decodeAttribute = ( value: string ) => value.replace( /&(quot|amp|lt|gt|#39|apos);/g, ( _entity, name: string ) =>
	( { quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'", apos: "'" } as Record< string, string > )[ name ] );

/**
 * Serialized-document counterpart of `normalizeWixImageSources`.
 *
 * A Wix widget can unmount and remount after the live normalization ran (its
 * runtime re-renders on resize, and the capture's own width probes resize the
 * page), and a remounted `<wow-image>` starts again from its blurred
 * placeholder. Whatever the timing, a declared image still on that
 * placeholder in the stored document is pointed at its declared source.
 */
export function restoreWixBlurredImageSources( html: string ): string {
	if ( !html.includes( 'blur_' ) ) return html;
	return html.replace( WIX_SERIALIZED_IMAGE, ( match, head: string, info: string, src: string, tail: string ) => {
		const current = decodeAttribute( src );
		if ( !WIX_BLUR_PLACEHOLDER.test( current ) ) return match;
		const declared = wixDeclaredImageSource( decodeAttribute( info ) );
		if ( ! declared ) return match;
		const escape = ( url: string ) => url.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ).replace( /</g, '&lt;' );
		const evidence = declared.originalSrc ? ` ${ ORIGINAL_SRC_ATTRIBUTE }="${ escape( declared.originalSrc ) }"` : '';
		return `${ head }${ escape( declared.src ) }${ tail }${ evidence }`;
	} );
}

/** Bounds for {@link loadWixPlaceholderImages}: one image's wait, and all of them. */
const PLACEHOLDER_IMAGE_TIMEOUT_MS = 2_000;
const PLACEHOLDER_IMAGES_TIMEOUT_MS = 12_000;

/**
 * Show each image that still lacks its real file to Wix's runtime: one holding
 * the blurred placeholder, one without any source (a post list's covers), or one
 * still at the size the server guessed (its `1x, 2x` candidates) in a box of
 * another size, which the runtime replaces with the one file that fits the box.
 *
 * The runtime requests the real file once the image is on screen. A fast
 * scroll-through on a busy machine can pass an image before that happens. The
 * placeholder is a loaded image and an image without a source has nothing to
 * load, so no image wait notices either.
 *
 * Showing an image also scrolls the boxes around it, such as a slider's track.
 * Those are put back; the window's own position is the caller's.
 * @returns How many images were visited.
 */
export async function loadWixPlaceholderImages( page: Page ): Promise< number > {
	return page.evaluate( async ( { placeholder, imageMs, totalMs } ) => {
		const pattern = new RegExp( placeholder );
		const waiting = ( image: HTMLImageElement ) => image.isConnected && ( pattern.test( image.currentSrc || image.src ) || ! ( image.currentSrc || image.src || image.srcset ) );
		const serverSized = ( image: HTMLImageElement ) => image.isConnected && /\s2x\s*(?:,|$)/.test( image.srcset );
		// The inline width: a stylesheet can already hold the image to its box.
		const misfit = ( image: HTMLImageElement ) => serverSized( image ) && image.style.width.endsWith( 'px' ) && Math.abs( parseFloat( image.style.width ) - image.closest< HTMLElement >( 'wow-image' )!.offsetWidth ) > 1;
		const images = [ ...document.querySelectorAll< HTMLImageElement >( 'wow-image img' ) ].filter( ( image ) => ( waiting( image ) || misfit( image ) ) && image.checkVisibility() );
		const scrolled = new Map< Element, { left: number; top: number } >();
		const end = performance.now() + totalMs;
		for ( const image of images ) {
			if ( performance.now() >= end ) break;
			for ( let box = image.parentElement; box && box !== document.scrollingElement; box = box.parentElement ) {
				if ( ! scrolled.has( box ) ) scrolled.set( box, { left: box.scrollLeft, top: box.scrollTop } );
			}
			image.scrollIntoView( { block: 'center', behavior: 'instant' } );
			const deadline = Math.min( end, performance.now() + imageMs );
			const resizing = misfit( image );
			while ( ( waiting( image ) || ( resizing && serverSized( image ) ) || ( image.isConnected && ! image.complete ) ) && performance.now() < deadline ) await new Promise( ( resolve ) => setTimeout( resolve, 50 ) );
		}
		for ( const [ box, { left, top } ] of scrolled ) {
			if ( box.scrollLeft !== left || box.scrollTop !== top ) box.scrollTo( { left, top, behavior: 'instant' } );
		}
		return images.length;
	}, { placeholder: WIX_BLUR_PLACEHOLDER.source, imageMs: PLACEHOLDER_IMAGE_TIMEOUT_MS, totalMs: PLACEHOLDER_IMAGES_TIMEOUT_MS } );
}

const WIX_UNREVEALED_IMAGE = /(<wow-image\b[^>]*\sdata-animate-blur\b[^>]*>\s*(?:<picture\b[^>]*>\s*(?:<source\b[^>]*>\s*)*)?<img\b)([^>]*)(?=>)/g;

/**
 * Reveal the images whose fade-in had not finished when the page was stored.
 *
 * Wix blurs a `data-animate-blur` image in CSS until its runtime marks the
 * loaded file with `data-load-done`. The stored page has no runtime, so an
 * image without that mark would stay blurred with its real file in place.
 */
export function revealWixLoadedImages( html: string ): string {
	if ( ! html.includes( 'data-animate-blur' ) ) return html;
	return html.replace( WIX_UNREVEALED_IMAGE, ( match, head: string, attributes: string ) => {
		const src = /\ssrc="([^"]*)"/.exec( attributes )?.[ 1 ];
		if ( ! src || /\sdata-load-done\b/.test( attributes ) || WIX_BLUR_PLACEHOLDER.test( decodeAttribute( src ) ) ) return match;
		return `${ head } data-load-done=""${ attributes }`;
	} );
}

/**
 * An explicit box height for a background image: the host's (`100%`), a
 * length, or a viewport-relative expression such as Wix's strip backgrounds'
 * `max(455px, 50vw)`. None depends on the image file, so the box keeps its
 * per-width aspect whatever rendition fills it. `auto` and the intrinsic
 * keywords follow the file's own aspect and do not match.
 */
const WIX_FILL_BOX_HEIGHT = /^(?:\d+(?:\.\d+)?(?:%|px|r?em|s?vh|[ld]vh|vw|vmin|vmax)|(?:max|min|clamp|calc)\([^;]*\))$/;

/** Widest whole-frame rendition requested for a background `fill` image, and the least height it may have. */
const WIX_FILL_FRAME_MAX_EDGE = 1920;

const WIX_FILL_FRAME = /^(https:\/\/static\.wixstatic\.com\/media\/[^/?#]+\/v1\/)fill\/([^/?#]+)\/([^/?#]+)$/;
const WIX_FILL_RENDITION = /^https:\/\/static\.wixstatic\.com\/media\/([^/?#]+)\/v1\/fill\/w_(\d+),h_(\d+)[,/]/;

/**
 * The whole-frame source for a background media image whose captured `src`
 * is only the crop Wix served for the capture viewport, or null when the
 * image is not such a crop.
 *
 * A `<wow-image>` that declares `displayMode: fill` on the host itself is a
 * container background: Wix re-requests a cover crop of the original
 * sized to the box at every width, so the captured file holds only the part
 * of the original visible at the capture viewport (`w_738,h_658` of a
 * 1920x1280 original at 390). At a width whose box has another aspect the
 * source shows parts of the original that crop never contained, and neither
 * covering the crop again nor restoring the original's frame around it
 * reproduces them: the first zooms in, the second paints nothing where the
 * missing pixels were. A rendition with the original's own aspect covers
 * the box exactly as the source does at every width.
 *
 * A responsive image component (`data-is-responsive` on the host, `fill`
 * declared only on its image data) is the same rendering: its box comes from
 * the component's layout, not from the image, and Wix serves a centred cover
 * crop sized to that box at every width (`w_324,h_361` at 1440, `w_716,h_664`
 * at 390 for a square original). The crop captured at 1440 zooms into the
 * 390 and 768 boxes, so it gets the whole frame too (#2488). Its `<img>`
 * declares no height inline; the component's stylesheet stretches it.
 *
 * A strip background may size its `<img>` to the viewport instead of the
 * host (`height: max(455px, 50vw)`): its box changes aspect with the width
 * the same way, 701x793 served at 390 and 768x455 at 768, so it gets the
 * whole frame as well (#2526).
 *
 * An aligned background (`alignType: top`) is the same cover from another
 * edge: Wix crops from that edge and writes it as the image's
 * `object-position`, which places the whole frame just as it places the crop.
 *
 * Only that cover of the whole box is the rendering, so a declared crop, an
 * off-centre focal point, a position that is not the declared alignment, a
 * responsive candidate list or any other fit leaves the image as captured.
 */
export function wixFillFrameSource( imageInfo: string, image: { src: string; style: string; srcset?: string | null }, host: { responsive?: boolean } = {} ): string | null {
	if ( image.srcset ) return null;
	let info: { displayMode?: unknown; alignType?: unknown; imageData?: { uri?: unknown; width?: unknown; height?: unknown; displayMode?: unknown; crop?: unknown; focalPoint?: { x?: unknown; y?: unknown } | null } };
	try {
		info = JSON.parse( imageInfo );
	} catch {
		return null;
	}
	const data = info?.imageData;
	if ( ! data ) return null;
	// A container background declares the mode on the host; a responsive image
	// component declares it only on its image data.
	const background = info.displayMode === 'fill' && ( data.displayMode === undefined || data.displayMode === 'fill' );
	const component = host.responsive === true && info.displayMode === undefined && data.displayMode === 'fill';
	if ( ! background && ! component ) return null;
	const alignType = info.alignType ?? 'center';
	if ( typeof alignType !== 'string' || ! Object.hasOwn( OBJECT_POSITION, alignType ) ) return null;
	if ( data.crop !== undefined ) return null;
	const focus = data.focalPoint;
	if ( focus !== undefined && focus !== null && ( Number( focus.x ) !== 50 || Number( focus.y ) !== 50 ) ) return null;
	const { uri, width, height } = data;
	if ( typeof uri !== 'string' || ! uri || typeof width !== 'number' || typeof height !== 'number' || ! ( width > 0 ) || ! ( height > 0 ) ) return null;
	const declarations = new Map< string, string >();
	for ( const declaration of image.style.split( ';' ) ) {
		const colon = declaration.indexOf( ':' );
		if ( colon > 0 ) declarations.set( declaration.slice( 0, colon ).trim().toLowerCase(), declaration.slice( colon + 1 ).trim().toLowerCase() );
	}
	const boxHeight = declarations.get( 'height' );
	if ( declarations.get( 'object-fit' ) !== 'cover' || declarations.get( 'width' ) !== '100%' ) return null;
	if ( ! ( boxHeight !== undefined && WIX_FILL_BOX_HEIGHT.test( boxHeight ) ) && ! ( component && boxHeight === undefined ) ) return null;
	const position = declarations.get( 'object-position' );
	const centred = alignType === 'center' && [ undefined, 'center', 'center center' ].includes( position );
	if ( ! centred && position !== OBJECT_POSITION[ alignType ] ) return null;
	const rendition = WIX_FILL_RENDITION.exec( image.src );
	if ( ! rendition ) return null;
	let renditionUri: string;
	try {
		renditionUri = decodeURIComponent( rendition[ 1 ]! );
	} catch {
		return null;
	}
	if ( renditionUri !== uri ) return null;
	const aspect = width / height;
	const renditionAspect = Number( rendition[ 2 ] ) / Number( rendition[ 3 ] );
	// A rendition already of the original's aspect is the whole frame.
	if ( Math.abs( renditionAspect / aspect - 1 ) <= 0.01 ) return null;
	const frame = WIX_FILL_FRAME.exec( image.src );
	if ( ! frame ) return null;
	const frameWidth = WIX_FILL_FRAME_MAX_EDGE;
	// A `fit` scales the whole file into these bounds and never crops it. The
	// declared size cannot say what the whole file is: a photo swapped into a
	// template keeps the size of the picture it replaced (1100x702 declared for
	// a 679x291 file), and a `fill` of that size is one more crop. Bounds, not a
	// size: a portrait keeps its full width.
	const frameHeight = Math.max( WIX_FILL_FRAME_MAX_EDGE, Math.round( frameWidth / aspect ) );
	// The rendition's own parameters within those bounds. Wix
	// negotiates `enc_auto` with the request's Accept header, and media
	// acquisition asks for any type, which returns the original PNG at full
	// size; the file name's extension fixes the encoding instead.
	const params = frame[ 2 ]!.split( ',' )
		.filter( param => ! /^(?:w_|h_|enc_)/.test( param ) && param !== 'quality_auto' );
	const file = /\.[a-z0-9]+$/i.test( frame[ 3 ]! ) ? frame[ 3 ]!.replace( /\.[a-z0-9]+$/i, '.avif' ) : `${ frame[ 3 ] }.avif`;
	return `${ frame[ 1 ] }fit/${ [ `w_${ frameWidth }`, `h_${ frameHeight }`, ...params ].join( ',' ) }/${ file }`;
}

// The `<img>` directly inside the host, or inside a `<picture>` with no
// `<source>` candidates before it.
const WIX_SERIALIZED_HOST_IMAGE = /(<wow-image\b[^>]*?\sdata-image-info="([^"]*)"[^>]*>\s*(?:<picture\b[^>]*>\s*)?)(<img\b[^>]*>)/g;
const attributeOf = ( tag: string, name: string ): string | null => {
	const match = new RegExp( `\\s${ name }="([^"]*)"` ).exec( tag );
	return match ? decodeAttribute( match[ 1 ]! ) : null;
};

/**
 * Point each serialized background or responsive component `fill` image at its whole-frame rendition
 * ({@link wixFillFrameSource}). The serialized document is what export and
 * import read; the live page keeps the runtime's crop.
 */
export function frameWixFillRenditions( html: string ): string {
	if ( ! html.includes( 'wow-image' ) ) return html;
	return html.replace( WIX_SERIALIZED_HOST_IMAGE, ( match, head: string, info: string, image: string ) => {
		const src = attributeOf( image, 'src' );
		if ( src === null || image.includes( ` ${ FALLBACK_SRC_ATTRIBUTE }=` ) ) return match;
		const responsive = /^<wow-image\b[^>]*?\sdata-is-responsive="true"/.test( head );
		const framed = wixFillFrameSource( decodeAttribute( info ), { src, style: attributeOf( image, 'style' ) ?? '', srcset: attributeOf( image, 'srcset' ) }, { responsive } );
		if ( ! framed ) return match;
		const escape = ( url: string ) => url.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ).replace( /</g, '&lt;' );
		// The new source is the original's whole frame: no other original remains to name.
		// The captured crop stays as the fallback export ships when the frame
		// is not acquired (src/lib/fallback-sources.ts).
		const rewritten = image
			.replace( /(\ssrc=")[^"]*(")/, ( _whole, open: string, close: string ) => `${ open }${ escape( framed ) }${ close } ${ FALLBACK_SRC_ATTRIBUTE }="${ escape( src ) }"` )
			.replace( new RegExp( `\\s${ ORIGINAL_SRC_ATTRIBUTE }="[^"]*"` ), '' )
			.replace( /\s(?:width|height)="[^"]*"/g, '' );
		return `${ head }${ rewritten }`;
	} );
}

/** Normalize every declared Wix image on the page; returns how many were rewritten. */
export async function normalizeWixImageGeometry( page: Page ): Promise< number > {
	const infos = await page.evaluate( ( selector ) =>
		[ ...document.querySelectorAll( selector ) ].map( host => host.getAttribute( 'data-image-info' ) ), WIX_IMAGE_HOST );
	const declared = infos.map( info => ( { info, geometry: wixImageGeometry( info ) } ) );
	if ( ! declared.some( entry => entry.geometry ) ) return 0;
	return page.evaluate( applyWixImageGeometry, { selector: WIX_IMAGE_HOST, viewportBackground: WIX_VIEWPORT_BACKGROUND, declared } );
}
