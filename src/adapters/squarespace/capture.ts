import type { LiberationHooks } from '../page-actions.js';
import { preserveSquarespaceProductJsonLd } from './product-jsonld.js';

const VIDEO_MARKER = 'data-blocks-engine-capture-squarespace-video';

/**
 * The poster Squarespace publishes for one of its hosted videos.
 *
 * A native video block or video background carries its video record as JSON
 * in an attribute (`data-config-video`, `data-config-native-video`,
 * `data-current-context`). The record's `alexandriaUrl` is a rendition
 * template, `https://video.squarespace-cdn.com/content/v1/<library>/<asset>/{variant}`.
 * Its renditions are an HLS playlist of AES-128-encrypted MPEG-TS segments,
 * with no progressive MP4 to download, but the `thumbnail` variant is a
 * full-size JPEG still. Squarespace's own player uses it as `data-poster`.
 */
export function squarespaceVideoPoster( config: string ): string | undefined {
	const template = /"alexandriaUrl"\s*:\s*"([^"]+)"/.exec( config.replace( /&quot;|&#34;/g, '"' ) )?.[ 1 ];
	if ( ! template?.includes( '{variant}' ) ) return undefined;
	try {
		const url = new URL( template.replace( '{variant}', 'thumbnail' ) );
		return url.protocol === 'https:' && url.hostname === 'video.squarespace-cdn.com' ? url.href : undefined;
	} catch {
		return undefined;
	}
}

export const capture: LiberationHooks = {
	/** The captured default state leaves Squarespace's overlay navigation closed;
	 * its runtime-written top padding belongs to the menu, not page geometry. */
	prepare: async ( page ) => {
		await page.evaluate( () => {
			// Squarespace's header scroll-back controller can leave its fixed header
			// translated above the viewport during the geometry sweep. Normalize its
			// observed top-of-page state here, before measuring dependent clearances.
			const header = document.querySelector< HTMLElement >( 'header[data-test="header"]' );
			if ( header ) {
				// The lazy-load sweep scrolls through the page. Squarespace leaves
				// its scroll-derived `shrink` state latched after returning to scrollY=0;
				// the page a visitor freshly opens at the declared top pose has the
				// expanded header, whose height also determines the hero geometry.
				header.classList.remove( 'shrink' );
				let style = document.querySelector< HTMLStyleElement >( 'style[data-blocks-engine-capture-squarespace-header-style]' );
				if ( ! style ) {
					style = document.createElement( 'style' );
					style.setAttribute( 'data-blocks-engine-capture-squarespace-header-style', '' );
				}
				style.textContent = ':is(#data-blocks-engine-capture-squarespace-header-visible,header[data-test="header"]){transition:none!important;transform:none!important}';
				( document.body ?? document.head ?? document.documentElement ).append( style );
			}
			for ( const menu of document.querySelectorAll< HTMLElement >( '[data-test="header-menu"]' ) ) {
				if ( menu.style.getPropertyValue( 'padding-top' ) ) {
					menu.setAttribute( 'data-blocks-engine-capture-fluid-ignore-padding', '' );
				}
			}
		} );
		// Autoplaying galleries keep advancing while capture runs, so the frozen
		// slide (and the thumbnail strip scrolled to follow it) depends on elapsed
		// time. Both the reference and the capture run this hook: stop autoplay
		// through the gallery's own attribute and return to the slide a visitor
		// sees on load. The runtime rejects index changes while a slide is moving.
		await page.evaluate( async () => {
			type Gallery = { get( name: string ): unknown; set( name: string, value: unknown ): void };
			const galleries = ( window as unknown as { Y?: { Squarespace?: { GalleryManager?: { _galleries?: Gallery[] } } } } ).Y?.Squarespace?.GalleryManager?._galleries ?? [];
			if ( ! galleries.some( gallery => gallery.get( 'autoplay' ) ) ) return;
			const settled = async () => {
				for ( let wait = 0; wait < 40 && galleries.some( gallery => gallery.get( 'inMotion' ) ); wait++ ) await new Promise( resolve => setTimeout( resolve, 100 ) );
			};
			for ( const gallery of galleries ) gallery.set( 'autoplay', false );
			await settled();
			for ( const gallery of galleries ) if ( gallery.get( 'currentIndex' ) !== 0 ) gallery.set( 'currentIndex', 0 );
			await settled();
		} );
	},
	/**
	 * A Squarespace-hosted video plays through an HLS player whose `blob:`
	 * source dies with the page session. The generic capture falls back to a
	 * still of the current frame. Give it the platform's own poster instead,
	 * when the video does not already declare one.
	 */
	beforeSerialize: async ( page, context ) => {
		await preserveSquarespaceProductJsonLd( page, context );
		await page.evaluate( () => {
			// The map block draws one pin at the location its own settings hold. The
			// view link only gives the map's centre, which can be somewhere else.
			for ( const block of document.querySelectorAll( '.sqs-block-map' ) ) {
				const maps = block.querySelectorAll( '.gm-style' );
				if ( maps.length !== 1 || ! maps[ 0 ]!.querySelector( 'img[src*="map-marker-pin"]' ) ) continue;
				try {
					const { markerLat, markerLng } = JSON.parse( block.querySelector( '[data-context]' )?.getAttribute( 'data-context' ) ?? '{}' ).location ?? {};
					if ( ! Number.isFinite( markerLat ) || ! Number.isFinite( markerLng ) ) continue;
					maps[ 0 ]!.setAttribute( 'data-blocks-engine-capture-google-map-marker', JSON.stringify( { lat: String( markerLat ), lng: String( markerLng ) } ) );
				} catch { /* Unreadable settings leave the map without a pin. */ }
			}
		} );
		await page.evaluate( () => {
			// Squarespace sizes slideshow contents and video posters from script,
			// once per activation and never on resize, so serialized inline px would
			// freeze one width. Restate the runtime's rules relative to their box.
			// Captions: width is the slide width, and a caption taller than 90% of
			// the slide gets `.overflow` and 40% of the slide height.
			// Images: the loader cover-fits each slide image and video poster into
			// its clipping fill and centres its focal point. A slide can keep its
			// height while it narrows, so which axis is covered can change with the
			// width; container units state the arithmetic at every width. The offset is
			// stated in `left`/`top` alone, as the loader writes it: the responsive
			// sweep learns those too, and would otherwise add to a transform. A fill is
			// sized by its insets alone, so making it a container cannot change its box.
			const gallery = '.sqs-gallery-design-stacked .slide';
			const image = `:is(${ gallery } :is(.content-fill,.sqs-video-overlay),.embed-block-wrapper .sqs-video-overlay) > img`;
			if ( ! document.querySelector( `${ gallery },${ image }` ) ) return;
			// The runtime replaces whole style attributes as slides cycle, so each
			// image's fit lives in the stylesheet, keyed by an attribute it keeps.
			const fill = 'data-blocks-engine-capture-squarespace-fill';
			const fits = new Map< string, string >();
			for ( const img of document.querySelectorAll< HTMLImageElement >( `${ image }[data-image-dimensions]` ) ) {
				const [ width, height ] = ( img.dataset.imageDimensions ?? '' ).split( 'x' ).map( Number );
				const box = img.parentElement!.getBoundingClientRect();
				if ( ! width || ! height || ! box.width || ! box.height || getComputedStyle( img.parentElement! ).position !== 'absolute' ) continue;
				const [ x = 0.5, y = 0.5 ] = ( img.dataset.imageFocalPoint?.split( ',' ) ?? [] ).map( Number ).filter( Number.isFinite );
				const key = `${ width }x${ height } ${ x } ${ y }`;
				img.setAttribute( fill, key );
				img.setAttribute( 'data-blocks-engine-capture-fluid-stated', '' );
				img.parentElement!.setAttribute( fill, '' );
				const w = `max(100cqw,100cqh*${ width }/${ height })`;
				const h = `max(100cqh,100cqw*${ height }/${ width })`;
				fits.set( key, `transform:none!important;width:${ w }!important;height:${ h }!important;`
					+ `left:clamp(100cqw - ${ w },50cqw - ${ x }*${ w },0px)!important;top:clamp(100cqh - ${ h },50cqh - ${ y }*${ h },0px)!important` );
			}
			let style = document.querySelector< HTMLStyleElement >( 'style[data-blocks-engine-capture-squarespace-fill-style]' );
			if ( ! style ) {
				style = document.createElement( 'style' );
				style.setAttribute( 'data-blocks-engine-capture-squarespace-fill-style', '' );
				( document.body ?? document.head ?? document.documentElement ).append( style );
			}
			style.textContent = `${ gallery } > .meta{width:100%!important}${ gallery } > .meta.overflow{height:40%!important}`
				+ `:is(${ gallery } .content-fill,.sqs-video-overlay)[${ fill }=""]{container-type:size}`
				+ `${ image }[${ fill }]{position:relative!important;max-width:none!important}`
				+ [ ...fits ].map( ( [ key, css ] ) => `${ image }[${ fill }="${ key }"]{${ css }}` ).join( '' );
		} );
		await page.evaluate( () => {
			// The loader fits a banner image the same way, but a banner's aspect ratio
			// changes with its width, so which axis is covered does too, and so does
			// the clamp that keeps the focal point's crop inside the image. Container
			// units state the loader's own arithmetic at every width. A fill is sized
			// by its insets alone, so making it a container cannot change its box.
			const crop = 'data-blocks-engine-capture-squarespace-crop';
			const rules = new Map< string, string >();
			for ( const img of document.querySelectorAll< HTMLImageElement >( '.content-fill > img[data-image-dimensions]:not([data-blocks-engine-capture-squarespace-fill])' ) ) {
				const parent = img.parentElement!;
				const [ width, height ] = ( img.dataset.imageDimensions ?? '' ).split( 'x' ).map( Number );
				const box = parent.getBoundingClientRect();
				const style = getComputedStyle( parent );
				const plain = [ 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth' ] as const;
				if ( ! width || ! height || ! box.width || ! box.height || style.position !== 'absolute' || plain.some( side => parseFloat( style[ side ] ) ) ) continue;
				if ( img.style.position !== 'relative' || ! /px$/.test( img.style.width ) || ! /px$/.test( img.style.height ) ) continue;
				const [ x = 0.5, y = 0.5 ] = ( img.dataset.imageFocalPoint?.split( ',' ) ?? [] ).map( Number ).filter( Number.isFinite );
				const fit = { width: Math.max( box.width, box.height * width / height ), height: Math.max( box.height, box.width * height / width ) };
				const offset = ( frame: number, size: number, focus: number ) => Math.min( 0, Math.max( frame - size, frame / 2 - focus * size ) );
				// Only what the loader wrote here proves the arithmetic is this image's.
				const written = [ img.style.width, img.style.height, img.style.left, img.style.top ].map( value => parseFloat( value ) || 0 );
				const expected = [ fit.width, fit.height, offset( box.width, fit.width, x ), offset( box.height, fit.height, y ) ];
				if ( expected.some( ( value, index ) => Math.abs( value - written[ index ]! ) > 1 ) ) continue;
				const key = `${ width }x${ height } ${ x } ${ y }`;
				img.setAttribute( crop, key );
				img.setAttribute( 'data-blocks-engine-capture-fluid-stated', '' );
				parent.setAttribute( crop, '' );
				const w = `max(100cqw,100cqh*${ width }/${ height })`;
				const h = `max(100cqh,100cqw*${ height }/${ width })`;
				rules.set( key, `width:${ w }!important;height:${ h }!important;`
					+ `left:clamp(100cqw - ${ w },50cqw - ${ x }*${ w },0px)!important;top:clamp(100cqh - ${ h },50cqh - ${ y }*${ h },0px)!important` );
			}
			if ( ! rules.size ) return;
			let style = document.querySelector< HTMLStyleElement >( 'style[data-blocks-engine-capture-squarespace-crop-style]' );
			if ( ! style ) {
				style = document.createElement( 'style' );
				style.setAttribute( 'data-blocks-engine-capture-squarespace-crop-style', '' );
				( document.body ?? document.head ?? document.documentElement ).append( style );
			}
			style.textContent = `.content-fill[${ crop }=""]{container-type:size}.content-fill > img[${ crop }]{max-width:none!important}`
				+ [ ...rules ].map( ( [ key, css ] ) => `.content-fill > img[${ crop }="${ key }"]{${ css }}` ).join( '' );
		} );
		await page.evaluate( () => {
			// The image block's script sizes its text from the text's own width: it
			// writes that width as a share of the viewport on the parent, whose font
			// size is a share of the viewport too. The font is therefore a fixed share
			// of the parent's width, which container units state at every width.
			const text = 'data-blocks-engine-capture-squarespace-text-size';
			const property = '--sqs-dynamic-text-size';
			const sizes = new Set< string >();
			for ( const element of document.querySelectorAll< HTMLElement >( '.sqs-cdk-dynamic-text' ) ) {
				const parent = element.parentElement!;
				const written = parent.style.getPropertyValue( property ).trim();
				const box = getComputedStyle( parent );
				const width = parent.clientWidth - parseFloat( box.paddingLeft ) - parseFloat( box.paddingRight );
				// Only what the script wrote here proves the arithmetic is this text's.
				if ( ! /^[\d.]+%$/.test( written ) || box.display !== 'block' || ! ( width > 0 )
					|| Math.abs( element.offsetWidth / innerWidth * 100 - parseFloat( written ) ) > 0.2 ) continue;
				// A container that took its width from its text would lose it.
				const before = parent.style.containerType;
				const drawn = parent.offsetWidth;
				parent.style.containerType = 'inline-size';
				const kept = parent.offsetWidth === drawn;
				parent.style.containerType = before;
				if ( ! kept ) continue;
				const share = ( element.offsetWidth / width * parseFloat( box.fontSize ) / innerWidth * 100 ).toFixed( 2 );
				parent.setAttribute( text, share );
				sizes.add( share );
			}
			if ( ! sizes.size ) return;
			let style = document.querySelector< HTMLStyleElement >( 'style[data-blocks-engine-capture-squarespace-text-size-style]' );
			if ( ! style ) {
				style = document.createElement( 'style' );
				style.setAttribute( 'data-blocks-engine-capture-squarespace-text-size-style', '' );
				( document.body ?? document.head ?? document.documentElement ).append( style );
			}
			style.textContent = `[${ text }]{container-type:inline-size}`
				+ [ ...sizes ].map( share => `[${ text }="${ share }"]{${ property }:${ share }cqw!important}` ).join( '' );
		} );
		const configs = await page.evaluate( ( marker ) => {
			const configs: string[] = [];
			for ( const video of document.querySelectorAll( 'video' ) ) {
				video.removeAttribute( marker );
				if ( ! /^blob:/i.test( video.currentSrc || video.getAttribute( 'src' ) || '' ) ) continue;
				if ( video.getAttribute( 'poster' )?.trim() || video.getAttribute( 'data-poster' )?.trim() ) continue;
				for ( let node = video.parentElement; node; node = node.parentElement ) {
					const config = [ ...node.attributes ].find( ( attribute ) =>
						attribute.value.includes( 'alexandriaUrl' )
					)?.value;
					if ( ! config ) continue;
					video.setAttribute( marker, String( configs.length ) );
					configs.push( config );
					break;
				}
			}
			return configs;
		}, VIDEO_MARKER );
		const posters = configs.map( ( config ) => squarespaceVideoPoster( config ) ?? '' );
		await page.evaluate(
			( { marker, posters } ) => {
				for ( const video of document.querySelectorAll( `video[${ marker }]` ) ) {
					const poster = posters[ Number( video.getAttribute( marker ) ) ];
					if ( poster ) video.setAttribute( 'poster', poster );
					video.removeAttribute( marker );
				}
			},
			{ marker: VIDEO_MARKER, posters }
		);
	},
};
