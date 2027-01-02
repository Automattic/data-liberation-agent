// src/adapters/wix/video.ts
//
// Wix's video player component renders a `<wow-video>` element whose
// `data-video-info` attribute holds the video record as JSON: the poster
// still and one progressive MP4 per quality (`sources[].types[]`, 360p up to
// 1080p). The runtime picks a rendition for the viewport, points an empty,
// invisible `<video>` at it, lays the poster `<wow-image>` over it, and draws
// its own play button above both. None of that works once the runtime is
// gone: the copy keeps a hidden `<video>` naming whichever rendition the
// runtime chose (often a 1080p file larger than a portable media file may
// be), a custom element no importer can map, and a play button wired to
// nothing.
//
// At serialization the player becomes one standard element:
// `<video controls poster>` with the rendition that fits the rendered box
// and the portable byte limit, and the rendition's intrinsic size.
//
// At rest the source shows the poster with the runtime's play button over
// it and no control bar. Imported sites carry no script, so the native
// `<video controls>` stays the control: a click on the video plays it. The
// play button the source painted stays as decorative markup that lets clicks
// through, and a capture stylesheet hides the native control panel while the
// player is neither hovered nor focused, swapping it for the overlay
// otherwise.
//
// A background video is a different contract: `<wix-video class="… bgVideo …">`
// keeps its `<video muted loop autoplay playsinline>` and publishes the same
// renditions as a flat quality list (`qualities[]`, CDN-relative URLs) with no
// per-entry dimensions. The runtime pointed the element at whichever rendition
// it chose — often a 1080p file larger than a portable media file may be. At
// serialization that `src` is re-pointed at a portable rendition; the
// background semantics, classes and poster are left as authored. The
// component's stylesheet keeps the video transparent, over its still, until
// the runtime sees it play and writes `opacity:1`. A page saved before that
// would show the still for good, so the video is revealed as the runtime does.
//
// An older player component runs the Playable library: a plain `<video>` under
// `wixui-video-player`, with no record of its renditions on the page. The one
// URL it names carries the quality in its path, and the CDN answers for the
// other published qualities at the same path. Only a file too large to export
// is re-pointed, at the largest quality that is not.

import type { Page } from 'playwright';
import { DEFAULT_MAX_FILE_BYTES } from '../../lib/export-file-limit.js';
import { MAX_PORTABLE_MEDIA_BYTES } from '../../lib/portable-media-limits.js';

const VIDEO_MARKER = 'data-blocks-engine-capture-wix-video';
/** Class on a player root whose source play affordance was kept. */
const PLAYER_CLASS = 'data-blocks-engine-capture-wix-video-player';
/** Class on a kept, decorative overlay (the source's play button). */
const OVERLAY_CLASS = 'data-blocks-engine-capture-wix-video-overlay';
const PLAYER_CSS_ID = 'data-blocks-engine-capture-wix-video-css';
/**
 * At rest the player shows the source's overlay and no native control panel;
 * on hover or focus the native controls replace the overlay. A focused video
 * (it takes focus when clicked) keeps the overlay hidden while it plays.
 * The overlay rule matches at rest, which serialization requires to keep a
 * stylesheet the page added (see page-serialization.ts).
 */
const PLAYER_CSS =
	`.${ PLAYER_CLASS } .${ OVERLAY_CLASS }{pointer-events:none}` +
	`.${ PLAYER_CLASS }:not(:hover):not(:focus-within) video::-webkit-media-controls-panel{display:none}` +
	`.${ PLAYER_CLASS }:hover .${ OVERLAY_CLASS },.${ PLAYER_CLASS }:focus-within .${ OVERLAY_CLASS }{visibility:hidden}`;
const HEAD_TIMEOUT_MS = 10_000;
/** A background video's `qualities[].url` is relative to Wix's video CDN. */
const WIX_VIDEO_CDN = 'https://video.wixstatic.com/';

/** The Playable player's own `<video>`, which names one progressive file. */
const PLAYABLE_VIDEO = '[class*="wixui-video-player"] [data-playable-hook] video[src]';
/** A progressive file's path: `/video/<id>/<quality>p/mp4/file.mp4`. */
const QUALITY_PATH = /^(\/video\/[^/]+\/)(\d{3,4})p(\/mp4\/file\.mp4)$/;
const WIX_VIDEO_QUALITIES = [ 1080, 720, 480, 360 ];

export interface WixVideoRendition {
	url: string;
	width: number;
	height: number;
}

export interface WixVideoRecord {
	renditions: WixVideoRendition[];
	poster?: string;
	hasAudio: boolean;
	loop: boolean;
	focalPoint?: { x: number; y: number };
}

function finitePositive( value: unknown ): number | undefined {
	return typeof value === 'number' && Number.isFinite( value ) && value > 0 ? value : undefined;
}

function httpsUrl( value: unknown, base?: string ): string | undefined {
	if ( typeof value !== 'string' || ! value.trim() ) return undefined;
	try {
		const url = new URL( value, base );
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Read the progressive MP4 renditions and poster from a `data-video-info`
 * record — the player's `sources[].types[]`, or a background video's flat
 * `qualities[]`. Adaptive (HLS) sources are skipped: they need a player runtime.
 */
export function wixVideoRecord( info: string, base?: string ): WixVideoRecord | null {
	let record: Record< string, unknown >;
	try {
		const parsed: unknown = JSON.parse( info );
		if ( ! parsed || typeof parsed !== 'object' ) return null;
		record = parsed as Record< string, unknown >;
	} catch {
		return null;
	}
	const renditions: WixVideoRendition[] = [];
	for ( const source of Array.isArray( record.sources ) ? record.sources : [] ) {
		if ( ! source || typeof source !== 'object' ) continue;
		const { width, height, types } = source as { width?: unknown; height?: unknown; types?: unknown };
		const w = finitePositive( width );
		const h = finitePositive( height );
		if ( ! w || ! h || ! Array.isArray( types ) ) continue;
		for ( const type of types ) {
			if ( ! type || typeof type !== 'object' ) continue;
			const { format, url } = type as { format?: unknown; url?: unknown };
			const resolved = format === 'mp4' ? httpsUrl( url, base ) : undefined;
			if ( resolved ) renditions.push( { url: resolved, width: w, height: h } );
		}
	}
	if ( renditions.length === 0 ) {
		// A background video's record: one quality entry per progressive MP4,
		// with a CDN-relative `url` and no dimensions — each is derived from its
		// `720p` label and the record's intrinsic size.
		const w = finitePositive( record.videoWidth );
		const h = finitePositive( record.videoHeight );
		if ( w && h ) {
			for ( const quality of Array.isArray( record.qualities ) ? record.qualities : [] ) {
				if ( ! quality || typeof quality !== 'object' ) continue;
				const { quality: label, url } = quality as { quality?: unknown; url?: unknown };
				const height = typeof label === 'string' ? /^\s*(\d{2,4})p\s*$/i.exec( label )?.[ 1 ] : undefined;
				const resolved = height ? httpsUrl( url, WIX_VIDEO_CDN ) : undefined;
				if ( resolved && height ) {
					renditions.push( {
						url: resolved,
						width: Math.round( ( Number( height ) * w ) / h ),
						height: Number( height ),
					} );
				}
			}
		}
	}
	if ( renditions.length === 0 ) return null;
	renditions.sort( ( a, b ) => a.width - b.width || a.height - b.height );
	const poster = record.poster && typeof record.poster === 'object'
		? httpsUrl( ( record.poster as { url?: unknown } ).url, base )
		: undefined;
	const focal = record.focalPoint && typeof record.focalPoint === 'object'
		? record.focalPoint as { x?: unknown; y?: unknown }
		: undefined;
	const focalPoint = focal && typeof focal.x === 'number' && typeof focal.y === 'number'
		&& Number.isFinite( focal.x ) && Number.isFinite( focal.y )
		? { x: Math.min( 100, Math.max( 0, focal.x ) ), y: Math.min( 100, Math.max( 0, focal.y ) ) }
		: undefined;
	return {
		renditions,
		...( poster ? { poster } : {} ),
		hasAudio: record.hasAudio !== false,
		loop: record.loop === true,
		...( focalPoint ? { focalPoint } : {} ),
	};
}

/**
 * The rendition a static copy should play: the smallest one at least as wide
 * as the rendered player, among those a portable website can carry. When none
 * of the wide-enough renditions fit, the widest one that does. A rendition
 * whose size could not be read stays eligible unless a smaller one is already
 * too large; the export applies its own limits to the file it downloads.
 */
export function selectWixVideoRendition(
	renditions: readonly WixVideoRendition[],
	renderedWidth: number,
	bytes: ReadonlyMap< string, number | undefined >,
	maxBytes: number = MAX_PORTABLE_MEDIA_BYTES,
): WixVideoRendition | undefined {
	const ordered = [ ...renditions ].sort( ( a, b ) => a.width - b.width || a.height - b.height );
	const tooLarge = ordered.findIndex( ( { url } ) => ( bytes.get( url ) ?? 0 ) > maxBytes );
	const portable = ordered.filter( ( rendition, index ) => {
		const size = bytes.get( rendition.url );
		return size === undefined ? tooLarge < 0 || index < tooLarge : size <= maxBytes;
	} );
	return portable.find( ( rendition ) => rendition.width >= renderedWidth ) ?? portable[ portable.length - 1 ];
}

async function renditionBytes( page: Page, url: string ): Promise< number | undefined > {
	// Each device document asks separately. One lost answer would give them
	// different renditions of the same video, so ask a second time.
	for ( let attempt = 0; attempt < 2; attempt++ ) {
		try {
			const response = await page.request.head( url, { timeout: HEAD_TIMEOUT_MS, maxRetries: 0 } );
			if ( ! response.ok() ) continue;
			const length = Number( response.headers()[ 'content-length' ] );
			return Number.isFinite( length ) && length > 0 ? length : undefined;
		} catch {
			// Ask again, then leave the size unread.
		}
	}
	return undefined;
}

interface CollectedWixVideo {
	info: string;
	width: number;
	poster: string;
}

/**
 * Replace each Wix video player with a static `<video controls poster>`,
 * keeping the play button the source painted over it as a decorative overlay.
 * Returns how many players were replaced.
 */
export async function portWixVideoPlayers( page: Page ): Promise< number > {
	const collected = await page.evaluate( ( marker ) => {
		const players: Array< { info: string; width: number; poster: string } > = [];
		for ( const element of document.querySelectorAll( 'wow-video[data-video-info]' ) ) {
			element.removeAttribute( marker );
			// Only the player component: its root carries the `wixui-video…`
			// semantic class. A background video is a different contract.
			if ( ! element.closest( '[class*="wixui-video"]' ) ) continue;
			const image = element.querySelector( 'img' );
			element.setAttribute( marker, String( players.length ) );
			players.push( {
				info: element.getAttribute( 'data-video-info' ) ?? '',
				width: element.getBoundingClientRect().width,
				poster: image ? image.currentSrc || image.getAttribute( 'src' ) || '' : '',
			} );
		}
		return players;
	}, VIDEO_MARKER ) as CollectedWixVideo[];
	if ( collected.length === 0 ) return 0;

	const base = page.url();
	const records = collected.map( ( player ) => wixVideoRecord( player.info, base ) );
	const bytes = new Map< string, number | undefined >();
	for ( const record of records ) {
		for ( const { url } of record?.renditions ?? [] ) {
			if ( ! bytes.has( url ) ) bytes.set( url, await renditionBytes( page, url ) );
		}
	}
	const replacements = collected.map( ( player, index ) => {
		const record = records[ index ];
		const rendition = record && selectWixVideoRendition( record.renditions, player.width, bytes );
		if ( ! record || ! rendition ) return null;
		const poster = httpsUrl( player.poster, base ) ?? record.poster ?? '';
		return {
			src: rendition.url,
			width: rendition.width,
			height: rendition.height,
			poster,
			muted: ! record.hasAudio,
			loop: record.loop,
			focal: record.focalPoint ?? { x: 50, y: 50 },
		};
	} );

	return page.evaluate( ( { marker, replacements, playerClass, overlayClass, cssId, css } ) => {
		// Painted at capture: a leaf (graphic, image or text) with a box that
		// is neither transparent nor hidden, itself or through an ancestor.
		const painted = ( root: Element ) => [ root, ...root.querySelectorAll( '*' ) ].some( ( node ) => {
			const leaf = node instanceof SVGSVGElement || node instanceof HTMLImageElement
				|| [ ...node.childNodes ].some( ( child ) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim() );
			if ( ! leaf ) return false;
			const box = node.getBoundingClientRect();
			return box.width > 0 && box.height > 0
				&& node.checkVisibility( { opacityProperty: true, visibilityProperty: true } );
		} );
		let replaced = 0;
		for ( const element of document.querySelectorAll( `[${ marker }]` ) ) {
			const replacement = replacements[ Number( element.getAttribute( marker ) ) ];
			element.removeAttribute( marker );
			if ( ! replacement ) continue;
			const video = document.createElement( 'video' );
			video.setAttribute( 'src', replacement.src );
			if ( replacement.poster ) video.setAttribute( 'poster', replacement.poster );
			video.setAttribute( 'controls', '' );
			video.setAttribute( 'playsinline', '' );
			video.setAttribute( 'preload', 'metadata' );
			if ( replacement.muted ) video.setAttribute( 'muted', '' );
			if ( replacement.loop ) video.setAttribute( 'loop', '' );
			video.setAttribute( 'width', String( replacement.width ) );
			video.setAttribute( 'height', String( replacement.height ) );
			// The player filled its box with the video cropped about its focal
			// point; the static element keeps that box and crop.
			video.style.cssText = `display:block;width:100%;height:100%;object-fit:cover;object-position:${ replacement.focal.x }% ${ replacement.focal.y }%`;
			// The runtime's play button, spinner and control bar sit over the
			// video and answer to nothing once it is gone; the native controls
			// replace them. Keep the path from the player root to the video, and
			// what the source painted over it (the play button at rest) as a
			// decorative overlay that lets clicks through to the video.
			const root = element.closest( '[class*="wixui-video"]' );
			let overlays = 0;
			for ( let node: Element | null = element; node && node !== root; node = node.parentElement ) {
				for ( const sibling of [ ...( node.parentElement?.children ?? [] ) ] ) {
					if ( sibling === node ) continue;
					if ( ! painted( sibling ) ) {
						sibling.remove();
						continue;
					}
					// The button played the runtime's video; in the copy the
					// video itself is the control, so the button is a picture.
					let overlay = sibling;
					for ( const button of [ ...sibling.querySelectorAll( 'button' ), ...( sibling.matches( 'button' ) ? [ sibling ] : [] ) ] ) {
						const span = document.createElement( 'span' );
						const className = button.getAttribute( 'class' );
						if ( className ) span.setAttribute( 'class', className );
						span.append( ...button.childNodes );
						button.replaceWith( span );
						if ( button === sibling ) overlay = span;
					}
					overlay.classList.add( overlayClass );
					overlay.setAttribute( 'aria-hidden', 'true' );
					( overlay as HTMLElement ).style.setProperty( 'pointer-events', 'none' );
					overlays++;
				}
			}
			element.replaceWith( video );
			if ( overlays > 0 && root ) {
				root.classList.add( playerClass );
				if ( ! document.getElementById( cssId ) ) {
					const style = document.createElement( 'style' );
					style.id = cssId;
					style.textContent = css;
					document.head.append( style );
				}
			}
			replaced++;
		}
		return replaced;
	}, { marker: VIDEO_MARKER, replacements, playerClass: PLAYER_CLASS, overlayClass: OVERLAY_CLASS, cssId: PLAYER_CSS_ID, css: PLAYER_CSS } );
}

interface CollectedBackgroundVideo {
	info: string;
	width: number;
}

/**
 * Re-point each background `<wix-video>`'s `<video>` at the rendition a
 * portable website can carry, and reveal one the runtime has yet to. The
 * element itself stays — classes, poster and the
 * muted/loop/autoplay/playsinline semantics are exactly as authored — so this
 * is not the player conversion above.
 * Returns how many background videos were updated.
 */
export async function portWixBackgroundVideos( page: Page ): Promise< number > {
	const collected = await page.evaluate( ( marker ) => {
		for ( const video of document.querySelectorAll< HTMLVideoElement >( 'wix-video video[autoplay][src]' ) ) {
			if ( video.style.opacity === '' && getComputedStyle( video ).opacity === '0' ) video.style.opacity = '1';
		}
		const backgrounds: CollectedBackgroundVideo[] = [];
		for ( const container of document.querySelectorAll( 'wix-video[data-video-info]' ) ) {
			if ( ! container.querySelector( 'video' ) ) continue;
			container.setAttribute( marker, String( backgrounds.length ) );
			backgrounds.push( {
				info: container.getAttribute( 'data-video-info' ) ?? '',
				width: container.getBoundingClientRect().width,
			} );
		}
		return backgrounds;
	}, VIDEO_MARKER ) as CollectedBackgroundVideo[];
	if ( collected.length === 0 ) return 0;

	const records = collected.map( ( background ) => wixVideoRecord( background.info ) );
	const bytes = new Map< string, number | undefined >();
	for ( const record of records ) {
		for ( const { url } of record?.renditions ?? [] ) {
			if ( ! bytes.has( url ) ) bytes.set( url, await renditionBytes( page, url ) );
		}
	}
	const updates = collected.map( ( background, index ) => {
		const record = records[ index ];
		const rendition = record && selectWixVideoRendition( record.renditions, background.width, bytes );
		return rendition?.url ?? null;
	} );

	return page.evaluate( ( { marker, updates } ) => {
		let updated = 0;
		for ( const element of document.querySelectorAll( `[${ marker }]` ) ) {
			const src = updates[ Number( element.getAttribute( marker ) ) ];
			element.removeAttribute( marker );
			if ( ! src ) continue;
			// Every `<video>` the runtime left inside (the capture may add a
			// second one for the mobile document) carries the same rendition.
			for ( const video of element.querySelectorAll( 'video' ) ) video.setAttribute( 'src', src );
			updated++;
		}
		return updated;
	}, { marker: VIDEO_MARKER, updates } );
}

/** The same video's URLs at each lower quality, largest first. */
function lowerQualityUrls( src: string ): string[] {
	const url = new URL( src );
	const match = QUALITY_PATH.exec( url.pathname );
	if ( ! match ) return [];
	const [ , before, quality, after ] = match;
	return WIX_VIDEO_QUALITIES.filter( ( lower ) => lower < Number( quality ) ).map( ( lower ) => {
		const candidate = new URL( url );
		candidate.pathname = `${ before }${ lower }p${ after }`;
		return candidate.href;
	} );
}

/**
 * Re-point each Playable player whose file is over the per-file export limit
 * at the largest lower quality within it. A quality is used only when the CDN
 * confirms its size. Returns how many videos were updated.
 */
export async function portWixPlayableVideos( page: Page ): Promise< number > {
	const sources = await page.evaluate( ( selector ) => [ ...new Set(
		[ ...document.querySelectorAll< HTMLVideoElement >( selector ) ].map( ( video ) => video.src )
	) ], PLAYABLE_VIDEO );
	const replacements: Record< string, string > = {};
	for ( const src of sources ) {
		const lower = httpsUrl( src ) ? lowerQualityUrls( src ) : [];
		if ( lower.length === 0 || ( await renditionBytes( page, src ) ?? 0 ) <= DEFAULT_MAX_FILE_BYTES ) continue;
		for ( const url of lower ) {
			const bytes = await renditionBytes( page, url );
			if ( bytes === undefined || bytes > DEFAULT_MAX_FILE_BYTES ) continue;
			replacements[ src ] = url;
			break;
		}
	}
	if ( Object.keys( replacements ).length === 0 ) return 0;

	return page.evaluate( ( { selector, replacements } ) => {
		let updated = 0;
		for ( const video of document.querySelectorAll< HTMLVideoElement >( selector ) ) {
			const src = replacements[ video.src ];
			if ( ! src ) continue;
			video.setAttribute( 'src', src );
			updated++;
		}
		return updated;
	}, { selector: PLAYABLE_VIDEO, replacements } );
}
