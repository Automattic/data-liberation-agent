/**
 * Players that swap a still for a `<video>` some time after load (#2792).
 *
 * Each device document is serialized as soon as its own page settles, so a
 * delayed swap can fall on either side of that moment: one document ships the
 * video, the other only its still. `observePlayerSwaps` (an init script)
 * records the swap itself: one DOM update that removes an image and adds a
 * video under the same parent. A framework re-rendering a whole section also
 * removes images and adds videos: a section that already held a video, or an
 * image that comes back with the new nodes, is not a swap. The still stays as the video's poster unless the
 * video names its own. A pass then reports the swaps its document
 * already holds and those the live page made after the document was taken. Only
 * a route where a swap was seen pays anything: route-capture.ts takes the
 * lagging profile again and waits here, bounded, for the video. A video that
 * still does not mount is reported as `player_video_unmounted`.
 *
 * The late reading is taken before interaction probing, so a click-to-play
 * still that a probe clicked never counts.
 *
 * A script can also replace a still with another site's player frame when it
 * scrolls into view. Whether capture's own scrolling sets that off is timing,
 * and what the frame paints is not the source's. `restoreFramedStills` puts the
 * still a visitor arrives at back before the document is taken, when it links to
 * the video, so nothing is lost without the script. A player mounted without
 * scrolling stays. A reference restores the stills the captured document holds.
 */
import type { Frame, Page } from 'playwright';
import { orElse } from '../failure-class.js';
import { NODE_ID_ATTRIBUTE } from './box-tree.js';
import { settleDocument } from './page-helpers.js';

const PLAYER_SWAPS_KEY = 'data-liberation.player-swaps';
/** Upper bound for a recaptured page to mount the video another page showed. */
const PLAYER_MOUNT_TIMEOUT_MS = 15_000;
/** Upper bound for a mounted video to have a frame, when players drop the still. */
const PLAYER_FRAME_TIMEOUT_MS = 3_000;

export interface PlayerSwaps {
	/** Swaps this profile's document holds. */
	swapped: number;
	/** Swaps its page made after the document was serialized. */
	late: number;
	/** Every `<video>` in the document, however it got there. */
	videos: number;
}

/** What a route's documents must hold for every player to be in one state. */
export type ExpectedPlayers = Pick<PlayerSwaps, 'swapped' | 'videos'>;

/** The furthest player state any profile showed; undefined when no page swapped a still. */
export function expectedPlayers( profiles: Iterable<PlayerSwaps> ): ExpectedPlayers | undefined {
	const swapping = [ ...profiles ].filter( profile => profile.swapped + profile.late > 0 );
	if ( ! swapping.length ) return undefined;
	return {
		swapped: Math.max( ...swapping.map( profile => profile.swapped + profile.late ) ),
		videos: Math.max( ...swapping.map( profile => profile.videos + profile.late ) ),
	};
}

/** A document lags when its own page went on to swap, or it lacks a video another profile showed. */
export function lacksPlayerVideo( profile: PlayerSwaps, expected: ExpectedPlayers ): boolean {
	return profile.late > 0 || ( profile.swapped < expected.swapped && profile.videos < expected.videos );
}

interface ObservedSwap { still: HTMLImageElement; video: HTMLVideoElement }

export function observePlayerSwaps(): void {
	const key = Symbol.for( 'data-liberation.player-swaps' );
	if ( key in window ) return;
	const swaps: ObservedSwap[] = [];
	Object.defineProperty( window, key, { value: swaps } );
	const within = ( nodes: Iterable<Node>, tag: 'img' | 'video' ): Element[] => [ ...nodes ].flatMap( node =>
		! ( node instanceof Element ) ? [] : node.matches( tag ) ? [ node ] : [ ...node.querySelectorAll( tag ) ] );
	const videos = document.getElementsByTagName( 'video' );
	new MutationObserver( records => {
		if ( ! videos.length ) return;
		for ( const target of new Set( records.map( record => record.target ) ) ) {
			const own = records.filter( record => record.target === target );
			const added = own.flatMap( record => [ ...record.addedNodes ] );
			const [ video ] = within( added, 'video' );
			if ( ! video ) continue;
			const removed = own.flatMap( record => [ ...record.removedNodes ] );
			if ( within( removed, 'video' ).length ) continue;
			const kept = new Set( within( added, 'img' ).map( image => image.getAttribute( 'src' ) ) );
			// A node moved within the page appears on both sides; it was not swapped.
			const still = within( removed, 'img' ).find( image => ! image.isConnected && ! kept.has( image.getAttribute( 'src' ) ) );
			if ( ! still ) continue;
			const swap = { still: still as HTMLImageElement, video: video as HTMLVideoElement };
			swaps.push( swap );
			// Set here, not before serialization: a swap can land in between.
			const source = swap.still.currentSrc || swap.still.src;
			if ( source && ! /^blob:/i.test( source ) && ! swap.video.getAttribute( 'poster' )?.trim() ) swap.video.poster = source;
		}
	} ).observe( document, { subtree: true, childList: true } );
}

/**
 * Swaps so far whose video is still on the page, split by whether the
 * serialized document holds the still that was removed.
 */
export async function readPlayerSwaps( page: Page, documentHtml: string ): Promise<PlayerSwaps> {
	const stills = await page.evaluate( ( { key, attribute } ) =>
		( ( window as unknown as Record<symbol, ObservedSwap[] | undefined> )[ Symbol.for( key ) ] ?? [] )
			.filter( swap => swap.video.isConnected ).map( swap => swap.still.getAttribute( attribute ) ),
	{ key: PLAYER_SWAPS_KEY, attribute: NODE_ID_ATTRIBUTE } );
	const images = documentHtml.match( /<img\b[^>]*>/gi ) ?? [];
	const late = stills.filter( id => id && images.some( image => image.includes( `${ NODE_ID_ATTRIBUTE }="${ id }"` ) ) ).length;
	return { swapped: stills.length - late, late, videos: ( documentHtml.match( /<video\b/gi ) ?? [] ).length };
}

/** Wait, bounded, for the page to reach `expected`. False when its player never mounted the video. */
export async function waitForPlayers( page: Page, expected: ExpectedPlayers ): Promise<boolean> {
	const reached = ( ready: boolean, timeout: number ) => page.waitForFunction( ( { key, swapped, videos, ready } ) => {
		const swaps = ( ( window as unknown as Record<symbol, ObservedSwap[] | undefined> )[ Symbol.for( key ) ] ?? [] ).filter( swap => swap.video.isConnected );
		const mounted = swaps.length >= swapped || document.getElementsByTagName( 'video' ).length >= videos;
		return mounted && ( ! ready || swaps.every( ( { video } ) => video.error || video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA ) );
	}, { key: PLAYER_SWAPS_KEY, ...expected, ready }, { timeout, polling: 100 } ).then( () => true, () => false );
	if ( ! await reached( false, PLAYER_MOUNT_TIMEOUT_MS ) ) return false;
	await reached( true, PLAYER_FRAME_TIMEOUT_MS );
	await settleDocument( page, 'stable', { quietMs: 500, timeoutMs: 5_000 } );
	return true;
}

const FRAMED_STILLS_KEY = 'data-liberation.framed-stills';

/** The nodes a script removed with a still, and what now stands in their place. */
interface FramedStill { parent: Node; removed: Node[]; replacement: Set<Node>; scrolled: boolean }

/** In-page init script: records stills removed in the DOM update that put something in their place. */
export function observeFramedStills(): void {
	const key = Symbol.for( 'data-liberation.framed-stills' );
	if ( key in window ) return;
	const swaps = new Set<FramedStill>();
	let scrolled = false;
	addEventListener( 'scroll', () => { scrolled ||= scrollY > 0; }, { capture: true, passive: true } );
	Object.defineProperty( window, key, { value: swaps } );
	const holdsImage = ( node: Node ) => node instanceof Element && ( node.matches( 'img' ) || node.querySelector( 'img' ) !== null );
	new MutationObserver( records => {
		for ( const parent of new Set( records.map( record => record.target ) ) ) {
			const own = records.filter( record => record.target === parent );
			const added = own.flatMap( record => [ ...record.addedNodes ] ).filter( node => node.parentNode === parent );
			const removed = own.flatMap( record => [ ...record.removedNodes ] ).filter( node => ! node.isConnected );
			if ( ! added.length || ! removed.length ) continue;
			// A player API replaces its placeholder with the frame in a later update.
			for ( const swap of swaps ) if ( removed.some( node => swap.replacement.has( node ) ) ) for ( const node of added ) swap.replacement.add( node );
			if ( removed.some( holdsImage ) && ! added.some( holdsImage ) ) swaps.add( { parent, removed, replacement: new Set( added ), scrolled } );
		}
	} ).observe( document, { subtree: true, childList: true } );
}

/** Addresses of the images in the document. */
export async function readStills( page: Page | Frame ): Promise<string[]> {
	return page.evaluate( () => [ ...new Set( [ ...document.images ].map( image => image.src ).filter( src => /^https?:/i.test( src ) ) ) ] ).catch( orElse( [] ) );
}

/**
 * Put back stills a script replaced with another site's frame: those among
 * `stills`, or without it, linked ones replaced after the page scrolled.
 * Returns how many.
 */
export async function restoreFramedStills( page: Page, stills?: readonly string[] ): Promise<number> {
	return page.evaluate( ( { key, stills } ) => {
		const swaps = ( window as unknown as Record<symbol, Set<FramedStill> | undefined> )[ Symbol.for( key ) ] ?? new Set();
		const elsewhere = ( link: Element ) => {
			const url = URL.parse( ( link as HTMLAnchorElement ).href );
			return url !== null && /^https?:$/.test( url.protocol ) && url.href.split( '#' )[ 0 ] !== location.href.split( '#' )[ 0 ];
		};
		const foreign = ( frame: HTMLIFrameElement ) => {
			const url = URL.parse( frame.src );
			return url !== null && /^https?:$/.test( url.protocol ) && url.origin !== location.origin;
		};
		let restored = 0;
		for ( const swap of swaps ) {
			const standing = [ ...swap.replacement ].filter( ( node ): node is ChildNode => node.parentNode === swap.parent );
			const elements = ( nodes: Node[], tag: string ) => nodes.flatMap( node => node instanceof Element ? [ ...node.matches( tag ) ? [ node ] : [], ...node.querySelectorAll( tag ) ] : [] );
			const images = elements( swap.removed, 'img' ) as HTMLImageElement[];
			const wanted = stills ? images.every( image => stills.includes( image.src ) )
				: swap.scrolled && images.every( image => { const link = image.closest( 'a[href]' ) ?? ( swap.parent as Element ).closest?.( 'a[href]' ); return link ? elsewhere( link ) : false; } );
			if ( ! wanted || ! ( elements( standing, 'iframe' ) as HTMLIFrameElement[] ).some( foreign ) ) continue;
			standing[ 0 ]!.before( ...swap.removed );
			for ( const node of standing ) node.remove();
			swaps.delete( swap );
			restored++;
		}
		return restored;
	}, { key: FRAMED_STILLS_KEY, stills } );
}
