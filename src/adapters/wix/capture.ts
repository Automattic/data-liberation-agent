import { ensurePageHelpers } from '../../lib/browser-kit/page-helpers.js';
// src/adapters/wix/capture.ts
//
// Wix-specific capture knowledge. None of this belongs in the shared capture
// path: recognising a platform's CDN is exactly what an adapter is for.
//
import type { LiberationHooks } from '../page-actions.js';
import { mountWixComments, wixBlogStatsLoaded } from './comments-mount.js';
import { annotateWixCommentForm } from './comment-form.js';
import { rewriteWixDerivedMedia } from './derived-media.js';
import { resolveEventFormRedirect } from './event-forms.js';
import { providerCreditRules } from '../../lib/source-cleanup.js';
import type { Locator, Page } from 'playwright';
import type { DroppedDialogRules } from '../../lib/screenshot/interaction-capture.js';
import { canonicalizeWixCapturedHtml } from './instance-ids.js';
import { wixDocumentSelection, wixAdditionalProfiles } from './document-selection.js';
import { withoutWixFalsePhoneLinks } from './detected-phone-links.js';
import { preserveWixCollections } from './collections.js';
import { markMemberLoginControls, MEMBER_LOGIN_ATTRIBUTE, MEMBER_LOGIN_CLASS_PREFIX } from '../../lib/member-login.js';
import { emptyEngagementStats } from '../../lib/engagement-stats.js';
import { portWixRuntimeEmbeds, WIX_AI_ASSISTANT_LAYER } from './embeds.js';
import { WIX_CHAT_LAUNCHER_LAYER, WIX_CHAT_QUICK_ACTIONS, withoutWixChatControls } from './chat-controls.js';
import { portWixVideoPlayers, portWixBackgroundVideos, portWixPlayableVideos } from './video.js';
import { frameWixFillRenditions, loadWixPlaceholderImages, normalizeWixImageGeometry, normalizeWixImageSources, ORIGINAL_SRC_ATTRIBUTE, restoreWixBlurredImageSources, revealWixLoadedImages } from './image-geometry.js';
import { normalizeWixGalleryStrips } from './gallery-strip-geometry.js';
import { staticWixRepeaters } from './repeater-grid.js';
import { annotateWixInteractionEvidence } from './interaction-evidence.js';
import { waitForWixHydration } from './hydration.js';
import { revealWixGalleryProducts } from './product-gallery.js';
import { mountWixVideoPlayers } from './video-mount.js';
import { WIX_LIKE_CONTROLS, withoutWixLikeControls } from './like-controls.js';
import { annotateWixAuthorProfiles, wixMemberProfileCandidate, wixMemberProfileOmission } from './member-profiles.js';

/**
 * The Wix Blog per-post counters (views, comments). The server document holds
 * only a skeleton there; the viewer fetches the numbers after load.
 */
export const WIX_ENGAGEMENT_STATS = {
	provider: 'wix',
	selector: '[data-hook="post-stats"]',
	omitControlSelector: WIX_LIKE_CONTROLS,
};

/**
 * Wix Members sign-in entry points: the login bar's button, which opens the
 * members dialog removed by `wix-members-dialog`, and links into the members
 * area, which a visitor only reaches through that login.
 */
export const WIX_MEMBER_LOGIN = {
	provider: 'wix',
	controls: '.wixui-login-social-bar [data-testid="handle-button"]',
};

/** The path a free `<user>.wixsite.com/<site>` serves its whole site under; undefined on a connected domain. */
export function wixFreeSitePath( url: string ): string | undefined {
	if ( ! URL.canParse( url ) ) return undefined;
	const { hostname, pathname } = new URL( url );
	const site = pathname.split( '/' ).filter( Boolean )[ 0 ];
	return site && /(?:^|\.)wixsite\.com$/i.test( hostname ) ? `/${ site }` : undefined;
}

/**
 * Where the Wix members area lives for a captured route. A connected domain
 * serves it at `/account/`; a free `<user>.wixsite.com/<site>/` serves the
 * whole site under its first path segment, members area included.
 */
export function wixMemberPaths( url: string ): string[] {
	return [ `${ wixFreeSitePath( url ) ?? '' }/account/` ];
}

/** Wix media ids look like `8e80e7_a1b2…`, stable across crops of one asset. */
const WIX_MEDIA_ID = /([a-z0-9]{4,12}_[a-z0-9]{24,48})/i;
/** Only `/fill/w_,h_` URLs are the runtime-swapped per-viewport crops. */
const WIX_FILL_VARIANT = /static\.wixstatic\.com\/.+\/fill\/w_\d+,h_\d+/;

/**
 * Recognise a Wix responsive image variant, returning its stable media id and
 * the variant URL.
 *
 * Pure, so the URL shape this depends on is testable without a browser.
 */
export function wixStaticMediaUrl(
	uri: string,
	size?: { width: number; height: number }
): string {
	if ( /^https?:/i.test( uri ) ) return uri;
	if ( ! size ) return `https://static.wixstatic.com/media/${ uri }`;
	const file = uri.split( '/' ).pop() || uri;
	return `https://static.wixstatic.com/media/${ uri }/v1/fill/w_${ Math.max( 1, Math.round( size.width ) ) },h_${ Math.max( 1, Math.round( size.height ) ) },al_c,q_85,enc_avif,quality_auto/${ file }`;
}

function escapeAttr( value: string ): string {
	return value.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ).replace( /</g, '&lt;' );
}

export function stripShowcaseMarkup(
	items: Array< { uri: string; alt?: string; title?: string } >,
	size: { width: number; height: number }
): { html: string; css: string } {
	const count = Math.max( items.length, 1 );
	const height = Math.max( 1, Math.round( size.height ) );
	const width = Math.max( 1, Math.round( size.width ) );
	const imgs = items
		.map( ( item ) => {
			const alt = escapeAttr( item.alt || item.title || '' );
			const src = wixStaticMediaUrl( item.uri, { width, height } );
			const original = wixStaticMediaUrl( item.uri );
			const evidence = src === original ? '' : ` ${ ORIGINAL_SRC_ATTRIBUTE }="${ escapeAttr( original ) }"`;
			return `<img src="${ escapeAttr( src ) }" alt="${ alt }"${ evidence }>`;
		} )
		.join( '' );
	const html = `<div class="data-blocks-engine-capture-slideshow"><div class="data-blocks-engine-capture-slideshow-track">${ imgs }</div></div>`;
	const step = 100 / count;
	const hold = step * 0.8;
	let frames = '';
	for ( let index = 0; index < count; index++ ) {
		const start = index * step;
		frames += `${ start }%{transform:translateX(-${ index * 100 }%)}`;
		frames += `${ start + hold }%{transform:translateX(-${ index * 100 }%)}`;
	}
	frames += '100%{transform:translateX(0)}';
	const css =
		'.data-blocks-engine-capture-slideshow{overflow:hidden;width:100%;height:100%;position:relative}' +
		`.data-blocks-engine-capture-slideshow-track{display:flex;height:100%;animation:data-blocks-engine-capture-slideshow ${ count * 2 }s infinite}` +
		'.data-blocks-engine-capture-slideshow-track img{flex:0 0 100%;width:100%;height:100%;object-fit:cover}' +
		`@keyframes data-blocks-engine-capture-slideshow{${ frames }}` +
		'@media (prefers-reduced-motion:reduce){.data-blocks-engine-capture-slideshow{overflow-x:auto;scroll-snap-type:x mandatory}.data-blocks-engine-capture-slideshow-track{animation:none}.data-blocks-engine-capture-slideshow-track img{scroll-snap-align:start}}';
	return { html, css };
}

export function wixMediaVariant( url: string ): { id: string; url: string } | null {
	if ( ! WIX_FILL_VARIANT.test( url ) ) return null;
	const match = WIX_MEDIA_ID.exec( url );
	return match ? { id: match[ 1 ]!.toLowerCase(), url } : null;
}

export const WIX_CAPTURE_CHROME_SELECTOR =
	'[id="WIX_ADS"], [id$="-hiddenA11ySubMenuIndication"]';

const WIX_SLIDESHOW_CLASS = 'wixui-slideshow';
const WIX_SLIDESHOW_SELECTOR = `.${ WIX_SLIDESHOW_CLASS }`;
const WIX_SLIDESHOW_LIMIT = 4;
const WIX_SLIDE_LIMIT = 6;
const WIX_SLIDE_SETTLE_MILLISECONDS = 10_000;
/** Bound on yielding to a slideshow transition before confirming a slide change. */
const WIX_SLIDE_TRANSITION_MILLISECONDS = 1_500;
/** Bound on a slideshow control becoming actionable: a control the viewport never lays out costs this, not Playwright's 30 s default. */
const WIX_SLIDE_CONTROL_MILLISECONDS = 3_000;
const WIX_SLIDESHOW_REVEAL_WAIT_MILLISECONDS = 2_000;
export const WIX_ANCHOR_SCROLL_MAX_MILLISECONDS = 3_000;
/** 2.5× the largest documented delayed navigation (600ms in anchor-capture.test): a landing that follows a trusted click moves within this beat of the click (#839). */
const WIX_ANCHOR_NO_MOVE_MILLISECONDS = 1_500;

/**
 * In-page scroll observation; exported for deterministic timer tests.
 *
 * `maxWait` bounds how long a landing may take to start. A smooth scroll to a
 * target far down a long page can run longer than that (4 s over 7,500px on a
 * busy machine), and a position read on the way matches no section. So a
 * document still moving gets up to three times as long to come to rest.
 *
 * A busy machine can draw no frame for longer than the rest asked for, in the
 * middle of a scroll. Only samples with a newly drawn frame count as rest.
 */
export async function waitForWixAnchorScroll( { initialScroll, maxWait, noMoveMs }: {
	initialScroll: number;
	maxWait: number;
	noMoveMs: number;
} ): Promise< boolean > {
	let previous = scrollY;
	const startHeight = document.documentElement.scrollHeight;
	let moved = false;
	let stableFrames = 0;
	let drawn = 0;
	let sampled = 0;
	let watching = typeof requestAnimationFrame === 'function';
	const everyFrame = watching;
	const countFrame = (): void => {
		drawn++;
		if ( watching ) requestAnimationFrame( countFrame );
	};
	if ( watching ) requestAnimationFrame( countFrame );
	// Measured time keeps throttled timers from stretching the bound.
	const waitStarted = performance.now();
	while ( performance.now() - waitStarted < ( moved ? 3 * maxWait : maxWait ) && ( ! moved || stableFrames < 4 ) ) {
		await new Promise( ( resolve ) => setTimeout( resolve, 50 ) );
		if ( Math.abs( scrollY - initialScroll ) >= 1 ) moved = true;
		if ( Math.abs( scrollY - previous ) >= 1 ) stableFrames = 0;
		else if ( ! everyFrame || drawn > sampled ) stableFrames++;
		sampled = drawn;
		previous = scrollY;
		// A stable document whose landing never starts need not pay the full bound.
		if ( ! moved && performance.now() - waitStarted >= noMoveMs && document.documentElement.scrollHeight === startHeight ) break;
	}
	watching = false;
	return moved;
}

/**
 * In-page: visit the whole scroll-reactive layout so Wix's runtime wires
 * section navigation and mounts late widgets. Only worth running when runtime
 * anchor resolution or a late widget actually needs the visit: one 80 ms beat
 * per 600 px of document height establishes nothing for a document whose
 * anchors already resolve to authored targets, and the visit itself was
 * already made by the capture's lazy-load sweep.
 */
async function wixScrollSweep( settleTail: boolean ): Promise< void > {
	const step = 600;
	const max = Math.min( document.documentElement.scrollHeight, 12_000 );
	for ( let top = 0; top <= max; top += step ) {
		window.scrollTo( { top, left: 0, behavior: 'instant' } );
		await new Promise( ( resolve ) => setTimeout( resolve, 80 ) );
	}
	window.scrollTo( { top: 0, left: 0, behavior: 'instant' } );
	if ( settleTail ) await new Promise( ( resolve ) => setTimeout( resolve, 500 ) );
}

/**
 * In-page: classic Wix's keyboard-focusable More control declares a popup but
 * omits its button role and uses the legacy "true" menu alias. Expose that
 * platform contract to the generic interaction observer without opening the
 * panel or inventing an expanded/readiness state.
 */
function exposeWixMoreControl(): void {
	for ( const trigger of document.querySelectorAll( 'li[id$="__more__"] [data-testid="linkElement"][aria-haspopup="true"][tabindex]' ) ) {
		if ( ! trigger.hasAttribute( 'role' ) ) trigger.setAttribute( 'role', 'button' );
		trigger.setAttribute( 'aria-haspopup', 'menu' );
	}
}

/**
 * In-page: remove platform chrome, mark every same-page anchor link with its
 * fragment, rewrite cross-route anchors to their target path, and report the
 * same-page fragments plus whether any of them lacks an authored target —
 * the only anchors the scroll sweep can still help resolve.
 */
function collectWixAnchorFragments( chromeSelector: string ): { fragments: string[]; needsRuntimeResolution: boolean } {
	for ( const chrome of document.querySelectorAll( chromeSelector ) ) chrome.remove();

	const fragments = new Set< string >();
	for ( const link of document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) ) {
		let target: URL;
		try {
			target = new URL( link.href, location.href );
		} catch {
			continue;
		}
		if ( target.origin !== location.origin ) continue;

		const declaredIntent = link.getAttribute( 'data-anchor' ) ?? '';
		const encodedFragment = target.hash ? target.hash.slice( 1 ) : declaredIntent;
		if ( ! encodedFragment ) continue;
		let fragment: string;
		try {
			fragment = decodeURIComponent( encodedFragment );
		} catch {
			continue;
		}
		// eslint-disable-next-line no-control-regex -- fragment IDs must not carry controls.
		if ( ! fragment || fragment.length > 128 || /[\u0000-\u001f\u007f]/.test( fragment ) )
			continue;
		link.dataset.blocksEngineCaptureAnchorFragment = fragment;
		if ( target.pathname !== location.pathname ) {
			// The declared section lives on another captured route, where
			// this page's runtime cannot resolve it. Keep the intent in
			// the href — `<target page>#<fragment>` — and let cross-route
			// self-consistency verify the target document. Never resolve
			// it here: clicking would navigate away from this page.
			link.href = `${ target.pathname }#${ encodeURIComponent( fragment ) }`;
			continue;
		}
		// A menu can replace links after an earlier fragment was resolved.
		if ( document.getElementById( fragment )?.getAttribute( 'data-blocks-engine-capture-anchor-target' ) === fragment ) {
			link.href = `${ target.pathname }#${ encodeURIComponent( fragment ) }`;
		}
		fragments.add( fragment );
	}
	const needsRuntimeResolution = [ ...fragments ].some( ( fragment ) =>
		! [ ...document.querySelectorAll< HTMLElement >( '[id],a[name]' ) ].some(
			( element ) => element.id === fragment || element.getAttribute( 'name' ) === fragment
		)
	);
	return { fragments: [ ...fragments ], needsRuntimeResolution };
}

/** A runtime fragment target `prepare` observed: the section it landed on and the landing offset it replays. */
export interface WixAnchorTarget {
	fragment: string;
	sourceId: string;
	margin: number;
}

/**
 * In-page: the runtime fragment targets `prepare` left in this document. Only
 * targets placed inside an identified section are reusable: which section a
 * fragment lands on belongs to the document, while whether a trigger is
 * clickable (and so every unresolved verdict) depends on the viewport.
 */
function readWixAnchorTargets(): WixAnchorTarget[] {
	return [ ...document.querySelectorAll< HTMLElement >( 'span[data-blocks-engine-capture-anchor-target][data-blocks-engine-capture-anchor-source-id]' ) ].flatMap( ( marker ) => {
		const fragment = marker.dataset.blocksEngineCaptureAnchorTarget ?? '';
		const sourceId = marker.dataset.blocksEngineCaptureAnchorSourceId ?? '';
		if ( ! fragment || marker.id !== fragment || ! sourceId || marker.parentElement?.id !== sourceId ) return [];
		return [ { fragment, sourceId, margin: Number.parseFloat( marker.style.scrollMarginTop ) || 0 } ];
	} );
}

/**
 * In-page: place the fragment targets an already-prepared load of this
 * document observed, where this load renders the same section and nothing
 * else claims the fragment. Returns the fragments placed; the rest are left
 * to runtime observation.
 */
function placeWixAnchorTargets( targets: WixAnchorTarget[] ): string[] {
	const placed: string[] = [];
	for ( const { fragment, sourceId, margin } of targets ) {
		const claimed = [ ...document.querySelectorAll< HTMLElement >( '[id],a[name]' ) ].some(
			( element ) => element.id === fragment || element.getAttribute( 'name' ) === fragment
		);
		const sections = [ ...document.querySelectorAll< HTMLElement >( '[id]' ) ].filter( ( element ) => element.id === sourceId );
		if ( claimed || sections.length !== 1 || sections[ 0 ]!.getClientRects().length === 0 ) continue;
		// The same marker runtime observation leaves (see `prepare`).
		const marker = document.createElement( 'span' );
		marker.id = fragment;
		marker.dataset.blocksEngineCaptureAnchorTarget = fragment;
		marker.dataset.blocksEngineCaptureAnchorSourceId = sourceId;
		marker.setAttribute( 'aria-hidden', 'true' );
		marker.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
		if ( margin > 0 ) marker.style.scrollMarginTop = `${ margin }px`;
		sections[ 0 ]!.prepend( marker );
		placed.push( fragment );
	}
	return placed;
}

function wixAnchorTargets( value: unknown ): WixAnchorTarget[] {
	const targets = ( value as { anchorTargets?: unknown } | undefined )?.anchorTargets;
	if ( ! Array.isArray( targets ) ) return [];
	return targets.filter( ( target ): target is WixAnchorTarget => typeof target?.fragment === 'string' &&
		typeof target.sourceId === 'string' && typeof target.margin === 'number' && Number.isFinite( target.margin ) );
}

/**
 * Wix mounts only the active slide. Replace that transient state with the
 * distinct states observed through its authored next control before serializing.
 */
export function preserveWixSlideshowSlides(
	{ slideshowIndex, slides }: { slideshowIndex: number; slides: string[] }
): void {
	const slideshow = document.querySelectorAll< HTMLElement >( '.wixui-slideshow' )[ slideshowIndex ];
	const wrapper = slideshow?.querySelector< HTMLElement >( '[data-testid="slidesWrapper"]' );
	if ( ! slideshow || ! wrapper || slides.length < 2 ) return;

	const fragment = document.createDocumentFragment();
	// Runs inside the page: index the array rather than rely on
	// Array.prototype.entries, which a page library may have replaced.
	for ( let index = 0; index < slides.length; index++ ) {
		const html = slides[ index ]!;
		const template = document.createElement( 'template' );
		template.innerHTML = html;
		const slide = template.content.firstElementChild;
		if ( ! slide ) continue;
		slide.setAttribute( 'data-blocks-engine-capture-captured-slide', String( index ) );
		fragment.append( slide );
	}
	if ( fragment.childElementCount < 2 ) return;

	wrapper.replaceChildren( fragment );
	slideshow.dataset.blocksEngineCaptureCapturedSlideshow = 'true';
	if ( ! document.getElementById( 'data-blocks-engine-capture-wix-captured-slideshow-css' ) ) {
		const style = document.createElement( 'style' );
		style.id = 'data-blocks-engine-capture-wix-captured-slideshow-css';
		style.textContent =
			'.wixui-slideshow[data-blocks-engine-capture-captured-slideshow="true"] [data-testid="slidesWrapper"]>[data-blocks-engine-capture-captured-slide]{display:none!important}' +
			'.wixui-slideshow[data-blocks-engine-capture-captured-slideshow="true"] [data-testid="slidesWrapper"]>[data-blocks-engine-capture-captured-slide="0"]{display:block!important}';
		document.head.append( style );
	}
}

type WixSlide = { id: string; html: string; key: string };

function snapshotWixSlide(
	page: Page,
	slideshowIndex: number
): Promise< WixSlide | null > {
	return page.evaluate( ( index ) => {
		const slideshow = document.querySelectorAll< HTMLElement >( '.wixui-slideshow' )[ index ];
		const slide = slideshow?.querySelector< HTMLElement >( '[data-testid="slidesWrapper"] > *' );
		if ( ! slide ) return null;
		const media = [ ...slide.querySelectorAll< HTMLImageElement >( 'img' ) ].map(
			( image ) => image.currentSrc || image.src
		);
		const drawings = [ ...slide.querySelectorAll( 'svg' ) ].map( ( node ) => node.innerHTML );
		const text = slide.textContent?.replace( /\s+/g, ' ' ).trim() ?? '';
		return {
			id: slide.id,
			html: slide.outerHTML,
			key: `${ slide.id }\n${ text }\n${ media.join( '\n' ) }\n${ drawings.join( '\n' ) }`,
		};
	}, slideshowIndex );
}

/** Each navigation dot's destination, in order: Wix dots link to their slide's component, `./#<slide id>`. */
function slideshowDotDestinations( page: Page, slideshowIndex: number ): Promise< string[] | null > {
	return page.evaluate( ( index ) => {
		const slideshow = document.querySelectorAll< HTMLElement >( '.wixui-slideshow' )[ index ];
		return [ ...( slideshow?.querySelectorAll( 'nav[aria-label] a[href]' ) ?? [] ) ].map( ( control ) => control.getAttribute( 'href' ) ?? '' );
	}, slideshowIndex );
}

/**
 * In-page predicate: true once the mounted slide's identity key differs from
 * the previous one. The key leads with the slide's own component id: template
 * slides can share text and carry no `<img>`, differing only in background
 * layers, and must still read as distinct states. Wix swaps the slide element at the START of its
 * transition, so after the key changes, yield to the slideshow's remaining
 * movement (bounded, and never held by an ambient infinite animation) before
 * confirming: a control clicked mid-transition is queued by the runtime and
 * lands seconds late.
 */
function wixSlideKeyChanged( {
	index, previousKey, transitionBound,
}: { index: number; previousKey: string; transitionBound: number } ): boolean | Promise< boolean > {
	const slideshow = document.querySelectorAll< HTMLElement >( '.wixui-slideshow' )[ index ];
	const slide = slideshow?.querySelector< HTMLElement >( '[data-testid="slidesWrapper"] > *' );
	if ( ! slide ) return false;
	const media = [ ...slide.querySelectorAll< HTMLImageElement >( 'img' ) ].map(
		( image ) => image.currentSrc || image.src
	);
	const drawings = [ ...slide.querySelectorAll( 'svg' ) ].map( ( node ) => node.innerHTML );
	const text = slide.textContent?.replace( /\s+/g, ' ' ).trim() ?? '';
	if ( `${ slide.id }\n${ text }\n${ media.join( '\n' ) }\n${ drawings.join( '\n' ) }` === previousKey ) return false;
	const movement = slideshow && typeof slideshow.getAnimations === 'function'
		? slideshow.getAnimations( { subtree: true } ).filter( ( animation ) => {
				try {
					if ( animation.playState !== 'running' ) return false;
					return ( animation.effect?.getTiming?.().iterations ?? 1 ) !== Infinity;
				} catch {
					return false;
				}
			} ).map( ( animation ) => animation.finished.catch( () => undefined ) )
		: [];
	if ( movement.length === 0 ) return true;
	return Promise.race( [
		Promise.all( movement ).then( () => true ),
		new Promise< boolean >( ( resolve ) => setTimeout( () => resolve( true ), transitionBound ) ),
	] );
}

/**
 * Wait on the observed condition — the slide key changing — instead of
 * polling from Node: one wait under the same settle bound, no per-poll round
 * trip and no fixed interval.
 */
export async function waitForWixSlideChange(
	page: Page,
	slideshowIndex: number,
	previousKey: string
): Promise< WixSlide | null > {
	const changed = await page
		.waitForFunction(
			wixSlideKeyChanged,
			{ index: slideshowIndex, previousKey, transitionBound: WIX_SLIDE_TRANSITION_MILLISECONDS },
			{ timeout: WIX_SLIDE_SETTLE_MILLISECONDS }
		)
		.catch( () => null );
	if ( ! changed ) return null;
	return snapshotWixSlide( page, slideshowIndex );
}

export async function collectWixSlideshowSlides( page: Page ): Promise< void > {
	const count = await page.locator( WIX_SLIDESHOW_SELECTOR ).count();
	for ( let slideshowIndex = 0; slideshowIndex < Math.min( count, WIX_SLIDESHOW_LIMIT ); slideshowIndex++ ) {
		const slideshow = page.locator( WIX_SLIDESHOW_SELECTOR ).nth( slideshowIndex );
		const next = slideshow.locator( 'button[data-testid="nextButton"]' );
		if ( await next.count() !== 1 ) continue;
		await slideshow.scrollIntoViewIfNeeded?.();

		const initial = await snapshotWixSlide( page, slideshowIndex );
		if ( ! initial ) continue;
		const destinations = await slideshowDotDestinations( page, slideshowIndex ) ?? [];
		const expected = new Set( destinations.filter( Boolean ) ).size || null;
		const slides = [ initial ];
		const seen = new Set( [ initial.key ] );
		let failure = '';
		const controls: Array< { control: Locator; slide?: string } > = [ { control: next } ];
		const previous = slideshow.locator( 'button[data-testid="prevButton"]' );
		if ( await previous.count() === 1 ) controls.push( { control: previous } );
		const dots = slideshow.locator( 'nav[aria-label] a[href]' );
		for ( let index = 0; index < Math.min( await dots.count(), WIX_SLIDE_LIMIT - 1 ); index++ ) {
			controls.push( { control: dots.nth( index ), slide: destinations[ index ]?.split( '#' )[ 1 ] } );
		}
		// Each wait is for a change away from the slide mounted now; a dot to
		// that slide changes nothing and would only spend the settle bound.
		let current = initial;
		for ( const { control, slide } of controls ) {
			if ( slide && slide === current.id ) continue;
			try {
				await control.click( { timeout: WIX_SLIDE_CONTROL_MILLISECONDS } );
			} catch ( error ) {
				failure ||= `slideshow control could not be activated: ${ error instanceof Error ? error.message : String( error ) }`;
				continue;
			}
			const snapshot = await waitForWixSlideChange( page, slideshowIndex, current.key );
			if ( ! snapshot ) {
				continue;
			}
			current = snapshot;
			if ( seen.has( snapshot.key ) ) continue;
			seen.add( snapshot.key );
			slides.push( snapshot );
			if ( expected !== null && slides.length >= expected ) break;
		}

		if ( expected !== null && slides.length !== expected ) {
			failure ||= `observed ${ slides.length } of ${ expected } states declared by slideshow navigation`;
		}
		if ( slides.length > 1 ) {
			await page.evaluate( preserveWixSlideshowSlides, {
				slideshowIndex,
				slides: slides.map( ( slide ) => slide.html ),
			} );
			continue;
		}
		await page.evaluate( ( { index, message, observed, expectedStates } ) => {
			const slideshow = document.querySelectorAll< HTMLElement >( '.wixui-slideshow' )[ index ];
			if ( ! slideshow ) return;
			slideshow.dataset.blocksEngineCaptureCapturedSlideshow = 'false';
			slideshow.dataset.blocksEngineCaptureCapturedSlideCount = String( observed );
			if ( expectedStates !== null ) slideshow.dataset.blocksEngineCaptureExpectedSlideCount = String( expectedStates );
			slideshow.dataset.blocksEngineCaptureCaptureError = message || 'fewer than two distinct slideshow states observed';
		}, { index: slideshowIndex, message: failure, observed: slides.length, expectedStates: expected } );
	}
}

/**
 * Open a collapsed menu through its visible disclosure with trusted input,
 * and wait until one of its links renders. Returns whether it opened.
 *
 * The links may render inside the navigation that holds the hidden link, or
 * in a dialog the opener pops up with its own copy of the menu (Wix's phone
 * hamburger: `aria-haspopup="dialog"`, no `aria-controls`, while the hidden
 * desktop navbar stays collapsed). A dialog that only becomes visible after
 * the click is that popup, so it is marked as the menu region too; waiting
 * on the navigation alone would pay the whole bound for a menu that opened.
 */
async function openCollapsedMenu( page: Page, linkIndex: number ): Promise< boolean > {
	const buttonIndex = await page.evaluate( ( linkIndex ) => {
		const link = document.querySelectorAll( 'a[data-blocks-engine-capture-anchor-fragment]' )[ linkIndex ];
		const navigation = link?.closest( 'nav,[role="navigation"],[data-hook="menu-root"]' );
		if ( ! navigation ) return -1;
		// Wix's phone menu toggle is a `div[role="button"]`, not a `<button>`.
		const buttons = [ ...document.querySelectorAll< HTMLElement >( 'button,[role="button"]' ) ];
		const visible = buttons.filter( button => window.__dlaPage.visible( button, { display: false, opacity: 'not-zero-string' } ) );
		const disclosure = visible.find( ( button ) => {
			if ( ! [ 'false', 'true' ].includes( button.getAttribute( 'aria-expanded' ) ?? '' ) ) return false;
			const controls = ( button.getAttribute( 'aria-controls' ) ?? '' ).split( /\s+/ )
				.map( ( id ) => document.getElementById( id ) ).filter( ( target ) => target !== null );
			const popup = button.getAttribute( 'aria-haspopup' );
			return ( ( popup !== null && popup !== 'false' ) || controls.length > 0 ) && (
				navigation.contains( button ) || controls.some( ( target ) => target.contains( link ) )
			);
		} );
		// Older menus declare neither expanded state nor a controlled region:
		// only a label ("Menu", "Open navigation menu") names the opener. Other
		// widgets label their own controls "menu" too (a video player's
		// options), so the labelled control nearest the navigation wins.
		const depth = ( node: Node | null ) => {
			let count = 0;
			for ( ; node; node = node.parentNode ) count++;
			return count;
		};
		const ancestors = new Set< Node >();
		for ( let node: Node | null = navigation; node; node = node.parentNode ) ancestors.add( node );
		// Depth of the deepest ancestor the control shares with the navigation.
		const shared = ( button: HTMLElement ) => {
			let node: Node | null = button;
			while ( node && ! ancestors.has( node ) ) node = node.parentNode;
			return depth( node );
		};
		const legacy = visible
			.filter( ( button ) => /\b(?:menu|navigation)\b/i.test( button.getAttribute( 'aria-label' ) ?? '' ) )
			.map( ( button ) => ( { button, depth: shared( button ) } ) )
			.reduce< { button: HTMLElement; depth: number } | undefined >( ( best, candidate ) => ( ! best || candidate.depth > best.depth ? candidate : best ), undefined )
			?.button;
		const button = disclosure ?? legacy;
		if ( ! button ) return -1;
		button.setAttribute( 'data-blocks-engine-capture-anchor-opener', '' );
		const controls = ( button.getAttribute( 'aria-controls' ) ?? '' ).split( /\s+/ )
			.map( ( id ) => document.getElementById( id ) );
		const region = controls.find( ( target ) => target?.contains( link ) ) ?? navigation;
		region.setAttribute( 'data-blocks-engine-capture-anchor-menu', '' );
		// Dialogs already open before the click are not the opener's popup.
		( window as unknown as { __dlaOpenDialogs?: Set< Element > } ).__dlaOpenDialogs = new Set(
			[ ...document.querySelectorAll< HTMLElement >( '[role="dialog"]' ) ]
				.filter( ( dialog ) => window.__dlaPage.visible( dialog, { display: false, opacity: 'not-zero-string' } ) )
		);
		return buttons.indexOf( button );
	}, linkIndex );
	if ( buttonIndex >= 0 ) {
		const candidate = page.locator( '[data-blocks-engine-capture-anchor-opener]' ).first();
		try {
			if ( await candidate.getAttribute( 'aria-expanded' ) !== 'true' ) {
				await candidate.click( { timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS } );
			}
			await page.waitForFunction(
				() => {
					const shown = ( element: Element ) => window.__dlaPage.visible( element, { display: false, opacity: 'not-zero-string' } );
					const before = ( window as unknown as { __dlaOpenDialogs?: Set< Element > } ).__dlaOpenDialogs;
					for ( const dialog of document.querySelectorAll( '[role="dialog"]' ) ) {
						if ( before?.has( dialog ) || ! shown( dialog ) || ! [ ...dialog.querySelectorAll( 'a' ) ].some( shown ) ) continue;
						dialog.setAttribute( 'data-blocks-engine-capture-anchor-menu', '' );
					}
					return [ ...document.querySelectorAll( '[data-blocks-engine-capture-anchor-menu] a' ) ].some( shown );
				},
				undefined,
				{ timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS }
			);
			await page.evaluate( () => delete ( window as unknown as { __dlaOpenDialogs?: unknown } ).__dlaOpenDialogs );
			return true;
		} catch {
			await page.evaluate( () => delete ( window as unknown as { __dlaOpenDialogs?: unknown } ).__dlaOpenDialogs ).catch( () => undefined );
			await closeOpenedMenu( page );
			return false;
		}
	}
	return false;
}

/** Record each element's interaction state attributes (and dialog layers' inline styles) before the capture interacts with the page. */
export function snapshotInteractionAttributes(): void {
	const names = [ 'data-animation-name', 'data-animation-state', 'data-open', 'data-hovered', 'data-focused' ];
	const store = new Map< Element, Record< string, string | null > >();
	for ( const element of document.querySelectorAll( '[data-part="menu-item"], [data-animation-name], [data-animation-state]' ) ) {
		const values: Record< string, string | null > = {};
		for ( const name of names ) values[ name ] = element.getAttribute( name );
		store.set( element, values );
	}
	// Opening a collapsed menu to follow its links runs the drawer's open and
	// close animations, which leave inline styles (`opacity: 1; visibility:
	// inherit`) on its layers. Only the route whose links are same-page opens
	// it, so the residue would set that route's header apart.
	for ( const element of document.querySelectorAll( '[role="dialog"], [role="dialog"] *' ) ) {
		const values = store.get( element ) ?? {};
		values.style = element.getAttribute( 'style' );
		store.set( element, values );
	}
	const state = window as unknown as { __dlaInteractionAttributes?: typeof store; __dlaInteractionStyles?: Map< Element, string > };
	state.__dlaInteractionAttributes = store;
	state.__dlaInteractionStyles = new Map( [ ...document.querySelectorAll( 'style' ) ].map( ( style ) => [ style, style.textContent ?? '' ] ) );
}

/**
 * Put back the interaction state attributes the capture's own clicks changed,
 * and drop the ones they added, so the page is captured at rest. A rule the
 * page wrote meanwhile for its dialogs alone (the opened menu's height) is
 * dropped as well. Runtimes write it once, so it is handed to the interaction
 * capture, which records it with the opened panel, as it does on a route whose
 * menu stayed closed. Any other new rule stays: a
 * component or dialog that loaded late brings its own.
 */
export function restoreInteractionAttributes(): void {
	const store = ( window as unknown as { __dlaInteractionAttributes?: Map< Element, Record< string, string | null > > } ).__dlaInteractionAttributes;
	if ( ! store ) return;
	for ( const [ element, values ] of store ) {
		if ( ! element.isConnected ) continue;
		for ( const name of Object.keys( values ) ) {
			const value = values[ name ];
			// Chromium serializes a script-written inline style lazily: reading it
			// first keeps that pending write from returning as `style=""`.
			if ( name === 'style' ) element.getAttribute( name );
			if ( value === null || value === undefined ) element.removeAttribute( name );
			else element.setAttribute( name, value );
		}
	}
	const state = window as unknown as { __dlaInteractionAttributes?: unknown; __dlaInteractionStyles?: Map< Element, string > };
	const dialogOnly = ( rule: CSSRule ) => {
		if ( ! ( rule instanceof CSSStyleRule ) ) return false;
		const matched = [ ...document.querySelectorAll( rule.selectorText ) ];
		return matched.length > 0 && matched.every( ( element ) => store.has( element.closest( '[role="dialog"]' ) as Element ) );
	};
	const dropped: DroppedDialogRules[] = [];
	for ( const style of document.querySelectorAll( 'style' ) ) {
		const before = state.__dlaInteractionStyles?.get( style );
		const text = style.textContent ?? '';
		if ( text === before || text.trim() === '' || ! style.sheet ) continue;
		const parsed = new CSSStyleSheet();
		parsed.replaceSync( before ?? '' );
		const known = new Set( [ ...parsed.cssRules ].map( ( rule ) => rule.cssText ) );
		const rules = [ ...style.sheet.cssRules ];
		const kept = rules.filter( ( rule ) => known.has( rule.cssText ) || ! dialogOnly( rule ) );
		if ( kept.length === rules.length ) continue;
		// The runtime may keep its style element, so it stays in the page, emptied.
		style.textContent = before !== undefined && kept.length === known.size && kept.every( ( rule ) => known.has( rule.cssText ) )
			? before
			: kept.map( ( rule ) => rule.cssText ).join( '\n' );
		dropped.push( { style, resting: style.textContent, opened: text, rules: rules.filter( ( rule ) => ! kept.includes( rule ) ).map( ( rule ) => rule.cssText ) } );
	}
	if ( dropped.length ) ( window as unknown as { __dlaDroppedDialogRules?: DroppedDialogRules[] } ).__dlaDroppedDialogRules = dropped;
	delete state.__dlaInteractionAttributes;
	delete state.__dlaInteractionStyles;
}

/** Close a menu opened for anchor observation, so the capture records the closed page. */
async function closeOpenedMenu( page: Page ): Promise< void > {
	const opener = page.locator( '[data-blocks-engine-capture-anchor-opener]' );
	if ( await opener.count() && await opener.getAttribute( 'aria-expanded' ) === 'true' ) {
		await opener.click( { timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS } ).catch( () => undefined );
		if ( await opener.getAttribute( 'aria-expanded' ).catch( () => null ) === 'true' ) {
			await page.keyboard.press( 'Escape' );
		}
		await page.waitForFunction(
			() => document.querySelector( '[data-blocks-engine-capture-anchor-opener]' )?.getAttribute( 'aria-expanded' ) !== 'true',
			undefined,
			{ timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS }
		).catch( () => undefined );
	}
	await page.evaluate( () => {
		for ( const element of document.querySelectorAll( '[data-blocks-engine-capture-anchor-opener],[data-blocks-engine-capture-anchor-menu]' ) ) {
			element.removeAttribute( 'data-blocks-engine-capture-anchor-opener' );
			element.removeAttribute( 'data-blocks-engine-capture-anchor-menu' );
		}
	} );
	const opened = () =>
		page.evaluate( () =>
			[ ...document.querySelectorAll< HTMLElement >( '[role="dialog"]' ) ].some(
				( dialog ) => dialog.getBoundingClientRect().width > 0 && getComputedStyle( dialog ).visibility !== 'hidden'
			)
		);
	if ( ! ( await opened() ) ) return;
	await page.keyboard.press( 'Escape' );
	await page.waitForFunction(
		() => ! [ ...document.querySelectorAll< HTMLElement >( '[role="dialog"]' ) ].some(
			( dialog ) => dialog.getBoundingClientRect().width > 0 && getComputedStyle( dialog ).visibility !== 'hidden'
		),
		undefined,
		{ timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS }
	).catch( () => undefined );
}

/**
 * Reveal slideshows whose hydration waits for the scroll-reactive layout to
 * visit the page, then collect their slides.
 *
 * A mounted slideshow proves the runtime has already hydrated this document,
 * so the sweep is skipped: re-visiting the layout would redo work whose
 * result is established. Otherwise sweep and wait on the widget appearing —
 * the observed condition — instead of a fixed beat, never waiting after the
 * last pass; a sweep that reveals nothing after the previous sweep and its
 * hydration window also revealed nothing has confirmed the document's
 * answer, so the loop stops before its third pass.
 *
 * Wix server-renders every slideshow, including one it later unmounts until
 * it is in view, so a route whose server document has none has nothing to
 * reveal and skips the sweep. Without the server document, sweep as before.
 */
export async function revealAndCollectWixSlideshows( page: Page, serverHtml?: string ): Promise< void > {
	const mounted = () => page.locator( WIX_SLIDESHOW_SELECTOR ).count().catch( () => 0 );
	const declared = serverHtml === undefined || serverHtml.includes( WIX_SLIDESHOW_CLASS );
	let emptyPasses = 0;
	for ( let pass = 0; declared && pass < 3 && emptyPasses < 2 && ( await mounted() ) === 0; pass++ ) {
		await page.evaluate( wixScrollSweep, false ).catch( () => undefined );
		if ( ( await mounted() ) > 0 ) break;
		emptyPasses++;
		if ( emptyPasses < 2 ) {
			await page
				.waitForFunction(
					() => document.querySelector( '.wixui-slideshow' ) !== null,
					undefined,
					{ timeout: WIX_SLIDESHOW_REVEAL_WAIT_MILLISECONDS }
				)
				.catch( () => undefined );
		}
	}
	await collectWixSlideshowSlides( page );
}

/**
 * Return the document to its at-top state after capture-time scrolling.
 *
 * A builder hides or compresses a sticky header while the reader scrolls, and
 * it recomputes that state on a scroll EVENT rather than on position alone. A
 * bare restore therefore leaves the hidden-state class on the header, and the
 * freeze records a page whose header is translated out of view. Scroll to the
 * top, tell the handler, then let its transition run back.
 */
export async function settleScrollReactiveChrome( page: Page ): Promise< void > {
	await page
		.evaluate( () => {
			const root = document.documentElement;
			const behavior = root.style.scrollBehavior;
			root.style.scrollBehavior = 'auto';
			window.scrollTo( { top: 0, left: 0, behavior: 'instant' } );
			root.style.scrollBehavior = behavior;
			const scrolled = document.createEvent( 'Event' );
			scrolled.initEvent( 'scroll', false, false );
			window.dispatchEvent( scrolled );
		} )
		.catch( () => undefined );
	// The handler is throttled, so its transition starts a beat after the event.
	await page.waitForTimeout( 400 );
	await page.evaluate( () => {
		const frozen = ( window as Window & { __wixHeaderLoadClass?: string } ).__wixHeaderLoadClass;
		const header = document.querySelector( '#SITE_HEADER' );
		if ( frozen !== undefined && header ) header.className = frozen;
	} ).catch( () => undefined );
	await page
		.evaluate( async () => {
			// Ambient motion such as a spinner never finishes, so each wait is
			// bounded and the restore transition is the only thing worth awaiting.
			const settled = document.getAnimations().map( ( animation ) =>
				Promise.race( [
					animation.finished.catch( () => undefined ),
					new Promise( ( resolve ) => setTimeout( resolve, 600 ) ),
				] )
			);
			await Promise.all( settled );
		} )
		.catch( () => undefined );
}

/**
 * Wix's own logging endpoints: BI events and performance marks
 * (`frog.wix.com`) and runtime monitoring batches
 * (`panorama.wixapps.net`). The runtime streams POSTs to them for the life of
 * the page, and on ketatov.com every one observed ended `net::ERR_ABORTED` —
 * no response ever reached the document — while one was almost always
 * pending, holding network quiet to its bound.
 */
const WIX_TELEMETRY_HOSTS = new Set( [ 'frog.wix.com', 'panorama.wixapps.net' ] );

export function isWixTelemetryRequest( url: string ): boolean {
	try {
		const parsed = new URL( url );
		return parsed.protocol === 'https:' && WIX_TELEMETRY_HOSTS.has( parsed.hostname );
	} catch {
		return false;
	}
}

/**
 * The Wix Blog comments widget (`wc-root`: sort dropdown, comment box, rating
 * stars, reply, like and "More actions" controls, plus the post header's
 * rating summary that jumps into it) and the post engagement actions ("Like
 * post" on the post and on recent-post cards). Their states are served by
 * Wix's runtime and member accounts, so a copy cannot carry them; probing them
 * cost about a minute per post route (#997). Wix tags them with `data-hook`s.
 */
export const WIX_PROBE_EXCLUSIONS = [
	{
		id: 'wix-blog-comments',
		selector: '[data-hook~="wc-root"], button:has(> [data-hook~="ratings-display"])',
		reason: 'Wix Blog comments widget is platform runtime',
	},
	{
		id: 'wix-blog-engagement',
		selector: `[data-hook="post-main-actions__stats"], ${ WIX_LIKE_CONTROLS }`,
		reason: 'Wix Blog post engagement actions are platform runtime',
	},
] as const;

/**
 * The hydrated Blog comments widget, at the slot where the server document
 * carries `[data-hook="comments-section-placeholder"]`: the runtime replaces
 * the placeholder with this wrapper when it mounts the widget.
 */
const WIX_COMMENTS_MOUNT = 'div:has(> section > div > [data-hook="tpa-components-provider"] > [data-hook~="wc-root"])';

/**
 * The menu's screen-reader hint ("Use tab to navigate through the menu
 * items.") is removed before capture, but the menu runtime renders it again
 * whenever it rerenders, so only some serializations carry it.
 */
const WIX_MENU_A11Y_INDICATION = /<([a-z]+)\b[^>]*\sid="[^"]*-hiddenA11ySubMenuIndication"[^>]*>[^<]*<\/\1>/gi;

function withoutWixMenuA11yIndication( html: string ): string {
	return html.includes( '-hiddenA11ySubMenuIndication' ) ? html.replace( WIX_MENU_A11Y_INDICATION, '' ) : html;
}

/**
 * Wix takes the controls of an off-screen slide out of the tab order and keeps
 * their own `tabindex` in `data-restore-tabindex` ("null" when they had none)
 * until the slide returns. Which slide rests on screen is live-session state,
 * and a copy has no script to put the value back, so every control rests with
 * its own.
 */
const START_TAG = /<[a-z][\w-]*(?:\s+[^\s"'<>=]+(?:="[^"]*")?)+\s*\/?>/gi;

export function withRestoredTabindex( html: string ): string {
	if ( ! html.includes( 'data-restore-tabindex' ) ) return html;
	return html.replace( START_TAG, ( tag ) => {
		const own = /\sdata-restore-tabindex="([^"]*)"/i.exec( tag )?.[ 1 ];
		if ( own === undefined ) return tag;
		const rest = tag.replace( /\sdata-restore-tabindex="[^"]*"/i, '' );
		return /^-?\d+$/.test( own )
			? rest.replace( /(\stabindex=")[^"]*"/i, `$1${ own }"` )
			: rest.replace( /\stabindex="[^"]*"/i, '' );
	} );
}

/**
 * Install a ported gallery slideshow in its Wix component host (in-page).
 * The host may itself be the `<wix-iframe>` platform wrapper; it is then
 * replaced by a plain element keeping its id/class, so the component's sizing
 * CSS still applies and no iframe surface survives around the slideshow.
 */
export function installWixGallerySlideshow( { compId, markup, stylesheet }: { compId: string; markup: string; stylesheet: string } ): void {
	const host = document.getElementById( compId );
	if ( ! host ) return;
	if ( ! document.getElementById( 'data-blocks-engine-capture-slideshow-css' ) ) {
		const style = document.createElement( 'style' );
		style.id = 'data-blocks-engine-capture-slideshow-css';
		style.textContent = stylesheet;
		document.head.append( style );
	}
	const wrap = document.createElement( 'div' );
	wrap.innerHTML = markup;
	const slideshow = wrap.firstElementChild;
	if ( ! slideshow ) return;
	if ( host.localName === 'wix-iframe' ) {
		const replacement = document.createElement( 'div' );
		if ( host.id ) replacement.id = host.id;
		if ( host.className ) replacement.className = host.className;
		replacement.append( slideshow );
		host.replaceWith( replacement );
		return;
	}
	const frame = host.querySelector( 'iframe, wix-iframe' );
	if ( frame ) frame.replaceWith( slideshow );
	else host.replaceChildren( slideshow );
}

export const capture: LiberationHooks = {
	routeOmission: { candidate: wixMemberProfileCandidate, inspect: wixMemberProfileOmission },
	isEmbeddedDocument: url => /^https?:$/.test( url.protocol ) && url.hostname.endsWith( '.filesusr.com' ) && url.pathname.startsWith( '/html/' ),
	initScript: async ( page ) => {
		await page.addInitScript( () => {
			document.addEventListener( 'DOMContentLoaded', () => {
				const header = document.querySelector( '#SITE_HEADER' );
				if ( header ) ( window as Window & { __wixHeaderLoadClass?: string } ).__wixHeaderLoadClass = header.className;
			}, { once: true } );
		} );
	},
	probeExclusions: WIX_PROBE_EXCLUSIONS,
	// Hydrated blog engagement controls; authored tags and share links stay strict.
	// The comments widget mounts in the server's placeholder slot, or not yet:
	// either form is the same island at that position.
	runtimeWidgetSelectors: [
		'[data-hook="post-main-actions__stats"]', '[data-hook="post-stats"]', '[data-hook="post-footer"] > .wChIrD',
		'[data-hook="comments-section-placeholder"]', WIX_COMMENTS_MOUNT,
	],
	documentSelection: wixDocumentSelection,
	normalizeExportDocument: withoutWixFalsePhoneLinks,
	additionalProfiles: wixAdditionalProfiles,
	// A desktop window can be any width. No phone shows its document at 1440px,
	// and no tablet shows its own at 390px.
	referenceWidths: { desktop: [ 390, 768, 1440 ], tablet: [ 768, 1440 ], mobile: [ 390, 768 ] },
  resolveClientRedirect: resolveEventFormRedirect,
  rewriteDerivedMedia: rewriteWixDerivedMedia,
  canonicalizeHtml: ( html, document ) => {
		const controlsOmitted = withoutWixChatControls( withoutWixLikeControls( withoutWixMenuA11yIndication( html ) ) );
		const cleaned = withRestoredTabindex( controlsOmitted );
		// Background crops become the original's whole frame (see image-geometry.ts).
		const restored = frameWixFillRenditions( revealWixLoadedImages( restoreWixBlurredImageSources( preserveWixCollections( cleaned ) ) ) );
		const canonical = annotateWixInteractionEvidence( canonicalizeWixCapturedHtml( restored, document ) );
		return annotateWixAuthorProfiles( annotateWixCommentForm( canonical ) );
	},
  cleanupRules: [
    // Wix publishes the measured height of its own banner into these, and its
    // layout reads them from the sticky header, the page root and the pinned
    // menu layer. The value is live-session state, not the owner's design.
    { id: 'wix-free-banner', category: 'source-attribution', selector: '#WIX_ADS',
      reclaimVariables: ['--wix-ads-height', '--wix-ads-top-height', '--sticky-offset'] },
    ...providerCreditRules('wix', ['wix.com'], 'Wix'),
    // Wix's own invitation to open the site in its mobile app: a fixed bar over
    // the header on phones, or a drawer inside a full-screen click catcher. The
    // script inserts it after load and hides the bar again 18 seconds later, so
    // whether a view shows it depends on when the view is recorded.
    { id: 'wix-app-banner', category: 'advertisement',
      selector: '#drawerBackdrop:has(> [data-hook="wix-app-banner"]), [data-hook="wix-app-banner"]' },
    // Wix Members login. It only works against Wix's own member accounts, so a
    // copy can only ship it as a dead form. On a members-only page the runtime
    // replaces the whole site container with it behind a blocking layer: that
    // route is gated, not empty. Elsewhere the same dialog opens as a pop-up
    // from the "Sign In" control. The gate is listed first so a blocking gate
    // is recorded as the gate rather than as the dialog inside it.
    { id: 'wix-members-gate', category: 'provider-service',
      selector: '[data-testid="siteMembersDialogBlockingLayer"], #SM_ROOT_COMP:has(input[type="password"])', accessGate: { provider: 'Wix' } },
    { id: 'wix-members-dialog', category: 'provider-service', selector: '[data-testid="siteMembersDialogLayout"]' },
    // Wix mounts the reCAPTCHA response and its own proxy checkbox under this
    // component instead of the standard reCAPTCHA widget root.
    { id: 'wix-captcha', category: 'provider-service', selector: '.wixui-captcha' },
    { id: 'wix-ai-assistant', category: 'provider-service', selector: WIX_AI_ASSISTANT_LAYER },
    { id: 'wix-chat-launcher', category: 'provider-service', selector: WIX_CHAT_LAUNCHER_LAYER },
    // Unlike likes, these rows leave no spacer. Source cleanup also catches
    // rows the viewer mounts only when the quick-action menu opens.
    { id: 'wix-chat-quick-action', category: 'provider-service', selector: WIX_CHAT_QUICK_ACTIONS },
    // Wix mirrors its response headers into <meta http-equiv="X-Wix-…">: the
    // owner's metaSiteId, the app instance id and the published revision. They
    // are Wix account identifiers, not page metadata, and a copy would publish
    // them on every page (and in the importer's report).
    { id: 'wix-site-identifiers', category: 'source-attribution', selector: 'meta[http-equiv^="X-Wix-" i]' },
  ],
	telemetryRequest: isWixTelemetryRequest,
	removeSelectors: [ '[id="WIX_ADS"]', '[id$="-hiddenA11ySubMenuIndication"]' ],
	/**
	 * Wix resolves same-page anchors in its click runtime rather than with
	 * authored `id` targets, so a captured copy has nowhere to scroll to once
	 * that runtime is stripped. Observe where the live page settles for each
	 * fragment and leave a real target behind.
	 */
	engagementStats: WIX_ENGAGEMENT_STATS,

	prepare: async ( page, ctx ) => {
		await ensurePageHelpers(page);
		// Everything below reads or marks elements hydration may replace.
		if ( await waitForWixHydration( page ) === 'pending' ) {
			process.stderr.write( `[wix] ${ ctx.url } (${ ctx.viewport }): not hydrated within the wait\n` );
			// Text and links the runtime adds are missing until then.
			ctx.unfinished?.( 'Wix page' );
		}
		// Keep the runtime-owned overflow control and resting link visibility.
		// Generic interaction capture observes its panel after baseline artifacts
		// are complete and portable dialog wiring replays that observed state.
		await page.evaluate( exposeWixMoreControl );
		let collected = await page.evaluate( collectWixAnchorFragments, WIX_CAPTURE_CHROME_SELECTOR );
		if ( collected.needsRuntimeResolution ) {
			// Wix only wires some section navigation after its scroll-reactive
			// layout has visited the page. This bounded sweep makes anchor
			// readiness explicit instead of relying on whichever lazy-load phase
			// happened to run first. A document whose same-page anchors all
			// resolve to authored targets skips it: the sweep would only redo
			// the visit the capture's lazy-load already made.
			await page.evaluate( wixScrollSweep, true ).catch( () => undefined );
			// The sweep also plays the scroll-triggered entrances, so the
			// document observation reads has visited its layout whether or not
			// fragment targets below are reused.
			// Another load of this document already observed where its runtime
			// lands each fragment: place those targets where this load renders
			// the same section, so only fragments it cannot confirm pay a
			// runtime click and a landing wait.
			const reusable = wixAnchorTargets( ctx.preparation );
			if ( reusable.length ) await page.evaluate( placeWixAnchorTargets, reusable );
			// The sweep can lazy-load sections that carry more anchor links.
			collected = await page.evaluate( collectWixAnchorFragments, WIX_CAPTURE_CHROME_SELECTOR );
		}
		const fragments = collected.fragments;

		const originalScroll = await page.evaluate( () => ( { x: scrollX, y: scrollY } ) );
		// Observing an anchor hovers and clicks its link, and Wix records that
		// interaction on the menu item (`data-animation-name`/`-state`). The
		// capture must keep the resting page, so remember those attributes now.
		await page.evaluate( snapshotInteractionAttributes );
		const restoreScroll = () => page.evaluate( ( originalScroll ) => {
			const root = document.documentElement;
			const scrollBehavior = root.style.scrollBehavior;
			root.style.scrollBehavior = 'auto';
			window.scrollTo( originalScroll.x, originalScroll.y );
			root.style.scrollBehavior = scrollBehavior;
		}, originalScroll );
		const images = await loadWixPlaceholderImages( page );
		const comments = await mountWixComments( page );
		if ( comments === 'pending' ) {
			process.stderr.write( `[wix] ${ ctx.url } (${ ctx.viewport }): comments widget not mounted within the wait\n` );
			ctx.unfinished?.( 'Wix Blog comments' );
		}
		if ( ! await wixBlogStatsLoaded( page ) ) ctx.unfinished?.( 'Wix Blog reactions' );
		const products = await revealWixGalleryProducts( page );
		if ( products === 'pending' ) {
			process.stderr.write( `[wix] ${ ctx.url } (${ ctx.viewport }): store gallery not shown within the wait\n` );
			ctx.unfinished?.( 'Wix Stores gallery' );
		}
		const players = await mountWixVideoPlayers( page );
		if ( players === 'pending' ) {
			process.stderr.write( `[wix] ${ ctx.url } (${ ctx.viewport }): video player not built within the wait\n` );
			ctx.unfinished?.( 'Wix video player' );
		}
		if ( images || comments !== 'none' || products !== 'none' || players !== 'none' ) await restoreScroll();
		for ( const [ index, fragment ] of fragments.entries() ) {
			// Opening a runtime menu may have replaced every previously marked link.
			await page.evaluate( collectWixAnchorFragments, WIX_CAPTURE_CHROME_SELECTOR );
			// Each observation starts from where the page was: the previous
			// runtime scroll can leave its trigger somewhere unclickable (a header
			// that hides once the page has scrolled).
			await restoreScroll();
			const trigger = await page.evaluate( ( { fragment, index } ) => {
				// Cross-page links share the marker but not this page's runtime:
				// their href already names the target route, and clicking one
				// here would navigate away mid-capture.
				const samePage = ( link: HTMLAnchorElement ) => {
					try {
						return new URL( link.href, location.href ).pathname === location.pathname;
					} catch {
						return false;
					}
				};
				const links = [ ...document.querySelectorAll< HTMLAnchorElement >(
					`a[data-blocks-engine-capture-anchor-fragment="${ window.__dlaPage.cssEscape( fragment ) }"]`
				) ].filter( samePage );
				const markUnresolved = ( reason: string ) => {
					for ( const link of links ) link.dataset.blocksEngineCaptureAnchorUnresolved = reason;
				};
				if ( index >= 32 ) {
					markUnresolved( 'runtime fragment target limit reached' );
					return null;
				}
				const authoredTargets = [
					...document.querySelectorAll< HTMLElement >( '[id],a[name]' ),
				].filter(
					( element ) => element.id === fragment || element.getAttribute( 'name' ) === fragment
				);
				if ( authoredTargets.length === 1 ) {
					authoredTargets[ 0 ]!.dataset.blocksEngineCaptureAnchorTarget = fragment;
					for ( const link of links ) link.href = `${ location.pathname }#${ encodeURIComponent( fragment ) }`;
					return null;
				}
				if ( authoredTargets.length > 1 ) {
					markUnresolved( 'multiple authored fragment targets' );
					return null;
				}

				const trigger = links.find( ( link ) => {
					const rect = link.getBoundingClientRect();
					const style = getComputedStyle( link );
					return (
						rect.width > 0 &&
						rect.height > 0 &&
						style.display !== 'none' &&
						style.visibility !== 'hidden' &&
						style.opacity !== '0'
					);
				} );
				if ( ! trigger ) {
					// A link inside a collapsed menu becomes clickable once the
					// visitor opens that menu; anything else has no trigger.
					const menuLink = links.find( ( link ) => link.closest( 'nav,[role="navigation"],[data-hook="menu-root"]' ) );
					if ( ! menuLink ) {
						markUnresolved( 'no rendered fragment trigger' );
						return null;
					}
					return {
						index: [ ...document.querySelectorAll( 'a[data-blocks-engine-capture-anchor-fragment]' ) ].indexOf( menuLink ),
						menu: true,
					};
				}
				const navigation = trigger.closest( 'nav,[role="navigation"],[data-hook="menu-root"]' );
				const expanded = navigation && [ ...document.querySelectorAll( 'button[aria-expanded="true"]' ) ].some( ( button ) =>
					navigation.contains( button ) || ( button.getAttribute( 'aria-controls' ) ?? '' ).split( /\s+/ )
						.some( ( id ) => document.getElementById( id )?.contains( trigger ) )
				);
				return {
					index: [ ...document.querySelectorAll( 'a[data-blocks-engine-capture-anchor-fragment]' ) ].indexOf( trigger ),
					menu: !! expanded,
				};
			}, { fragment, index } );
			if ( ! trigger ) continue;

			// Use Playwright's trusted input: Wix ignores synthetic `.click()` for
			// this navigation on some desktop pages.
			let link = page.locator( 'a[data-blocks-engine-capture-anchor-fragment]' ).nth( trigger.index );
			// On a phone layout the menu's links render only once its collapsed
			// menu opens, exactly as a visitor sees them: tap the menu button and
			// follow the same destination from the opened menu, which renders its
			// own copy of the link.
			if ( trigger.menu && ( await openCollapsedMenu( page, trigger.index ) ) ) {
				// Re-read intent from fresh nodes: Wix may use a page href plus data-anchor.
				await page.evaluate( collectWixAnchorFragments, WIX_CAPTURE_CHROME_SELECTOR );
				const escaped = await page.evaluate( ( fragment ) => window.__dlaPage.cssEscape( fragment ), fragment );
				link = page.locator( `[data-blocks-engine-capture-anchor-menu] a[data-blocks-engine-capture-anchor-fragment="${ escaped }"]` ).filter( { visible: true } ).first();
				// The opened menu has rendered its links: one without this
				// destination has no trigger, and waiting on it would only pay
				// the click bound.
				if ( ! ( await link.count() ) ) {
					await closeOpenedMenu( page );
					await page.evaluate( ( fragment ) => {
						for ( const anchor of document.querySelectorAll< HTMLAnchorElement >(
							`a[data-blocks-engine-capture-anchor-fragment="${ window.__dlaPage.cssEscape( fragment ) }"]`
						) ) {
							anchor.dataset.blocksEngineCaptureAnchorUnresolved = 'no rendered fragment trigger';
						}
					}, fragment );
					continue;
				}
			} else if ( trigger.menu ) {
				await page.evaluate( ( fragment ) => {
					for ( const anchor of document.querySelectorAll< HTMLAnchorElement >(
						`a[data-blocks-engine-capture-anchor-fragment="${ window.__dlaPage.cssEscape( fragment ) }"]`
					) ) {
						anchor.dataset.blocksEngineCaptureAnchorUnresolved = 'no rendered fragment trigger';
					}
				}, fragment );
				continue;
			}
			let initialScroll: number;
			try {
				await link.scrollIntoViewIfNeeded( { timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS } );
				// Record before the trusted click: an instant handler can finish scrolling
				// before Playwright returns. Its own visibility scroll is already complete.
				initialScroll = await page.evaluate( () => scrollY );
				await link.click( { timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS } );
			} catch {
				// One unclickable trigger must not abandon the remaining links, or
				// the rest of this hook: record why this fragment has no target.
				if ( trigger.menu ) await closeOpenedMenu( page );
				await page.evaluate( ( fragment ) => {
					for ( const anchor of document.querySelectorAll< HTMLAnchorElement >(
						`a[data-blocks-engine-capture-anchor-fragment="${ window.__dlaPage.cssEscape( fragment ) }"]`
					) ) {
						anchor.dataset.blocksEngineCaptureAnchorUnresolved = 'runtime trigger click failed';
					}
				}, fragment );
				continue;
			}
			// A drawer keeps the body's scroll locked while it is open, so the
			// link's own navigation cannot move the document until the drawer is
			// gone. Close it before waiting for the landing (when the click itself
			// closed the menu, as the collapsed-menu runtime usually does on
			// layouts where the drawer is not scroll-locking, this is a no-op).
			if ( trigger.menu ) await closeOpenedMenu( page );
			// Keep the full first-probe budget for runtimes that start scrolling late.
			// Only a fixed/sticky trigger can retry from a displaced start.
			const resolveLanding = async ( initialScroll: number, noMoveMs = WIX_ANCHOR_NO_MOVE_MILLISECONDS ) => {
				const moved = await page.evaluate( waitForWixAnchorScroll, {
					initialScroll, maxWait: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS, noMoveMs,
				} );
				return page.evaluate( ( { fragment, initialScroll, moved } ) => {
				const links = [ ...document.querySelectorAll< HTMLAnchorElement >(
					`a[data-blocks-engine-capture-anchor-fragment="${ window.__dlaPage.cssEscape( fragment ) }"]`
				) ].filter( ( link ) => {
					try {
						return new URL( link.href, location.href ).pathname === location.pathname;
					} catch {
						return false;
					}
				} );
				const markUnresolved = ( reason: string ) => {
					for ( const link of links ) link.dataset.blocksEngineCaptureAnchorUnresolved ??= reason;
				};
				if ( ! moved ) {
					markUnresolved( 'runtime scroll did not move before timeout' );
					return 'no-movement' as const;
				}

				// A section in pinned chrome is wherever the page is scrolled to, so it
				// would match every landing exactly. A sticky section of the page itself
				// can still be one.
				const isPinned = ( element: HTMLElement ) => {
					const inHeader = element.closest( 'header,[role="banner"]' ) !== null;
					for ( let node: Element | null = element; node; node = node.parentElement ) {
						const position = getComputedStyle( node ).position;
						if ( position === 'fixed' || ( inHeader && position === 'sticky' ) ) return true;
					}
					return false;
				};
				const targetTop = scrollY;
				const candidates = [
					...document.querySelectorAll< HTMLElement >(
						'section,article,main,footer,[role="region"],[role="contentinfo"],[data-testid="section-container"]'
					),
				]
					.filter( ( element ) => element.getClientRects().length > 0 && ! isPinned( element ) )
					.map( ( element ) => ( {
						element,
						top: element.getBoundingClientRect().top + scrollY,
					} ) )
					.sort(
						( left, right ) => Math.abs( left.top - targetTop ) - Math.abs( right.top - targetTop )
					);
				const clamped = Math.abs( targetTop - Math.max( 0, document.documentElement.scrollHeight - innerHeight ) ) < 1;
				// A short final section cannot reach the viewport's top. At the
				// scroll limit, use the nearest section start in the final viewport,
				// preferring one beyond the click's starting position.
				const clampedCandidates = clamped
					? candidates.filter( ( candidate ) => candidate.top >= targetTop && candidate.top < targetTop + innerHeight )
					: [];
				const resolved = clamped
					? clampedCandidates.find( ( candidate ) => candidate.top > initialScroll ) ?? clampedCandidates[ 0 ]
					: candidates[ 0 ];
				const headerOffset = document.querySelector< HTMLElement >( 'header' )?.getBoundingClientRect().height ?? 0;
				if ( ! resolved || ( ! clamped && Math.abs( resolved.top - targetTop ) > Math.max( 4, Math.ceil( headerOffset ) + 8 ) ) ) {
					markUnresolved( 'runtime scroll did not resolve to a section boundary' );
					return false;
				}

				// The target lives inside the section it resolved to, not at a page
				// coordinate: content above it can still change height (late media,
				// removed platform banners), and the section moves with it. The
				// runtime's landing offset from the section edge (it keeps the
				// section clear of pinned chrome) is replayed as scroll-margin.
				const marker = document.createElement( 'span' );
				marker.id = fragment;
				marker.dataset.blocksEngineCaptureAnchorTarget = fragment;
				if ( resolved.element.id ) marker.dataset.blocksEngineCaptureAnchorSourceId = resolved.element.id;
				marker.setAttribute( 'aria-hidden', 'true' );
				// Absolutely positioned without offsets, the marker sits at its
				// static position, the section's start, and stays out of the
				// section's own (often grid) layout.
				marker.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
				resolved.element.prepend( marker );
				const margin = Math.round( resolved.top - targetTop );
				if ( margin > 0 ) marker.style.scrollMarginTop = `${ margin }px`;
				for ( const link of links ) {
					link.href = `${ location.pathname }#${ encodeURIComponent( fragment ) }`;
					delete link.dataset.blocksEngineCaptureAnchorUnresolved;
				}
				return true;
			}, { fragment, initialScroll, moved } );
			};
			if ( await resolveLanding( initialScroll ) === 'no-movement' && await link.evaluate( ( element ) => {
				for ( let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement ) {
					const position = getComputedStyle( ancestor ).position;
					if ( position === 'fixed' || position === 'sticky' ) return true;
				}
				return false;
			} ) ) {
				// A fixed trigger can already be at its runtime's landing (notably
				// the first section at y=0). Displace once to distinguish that from
				// a dead handler, without scrolling an in-flow trigger back into view.
				const displaced = await page.evaluate( async ( initialScroll ) => {
					if ( Math.abs( scrollY - initialScroll ) > 1 ) return false;
					const end = document.documentElement.scrollHeight - innerHeight;
					window.scrollTo( { top: initialScroll < end / 2 ? end : 0, behavior: 'instant' } );
					// Chrome that hides on scroll does so from the scroll event, which
					// the next drawn frame delivers. Look at the trigger after that.
					await new Promise< void >( ( resolve ) => requestAnimationFrame( () => requestAnimationFrame( () => resolve() ) ) );
					return Math.abs( scrollY - initialScroll ) > 1;
				}, initialScroll );
				if ( displaced ) {
					try {
						const isVisible = () => link.evaluate( ( element ) => {
							const rect = element.getBoundingClientRect();
							return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth &&
								window.__dlaPage.visible( element, { display: false, opacity: 'not-zero-string' }, { rect } );
						} );
						let visible = await isVisible();
						if ( ! visible ) {
							// Scroll-down can hide fixed chrome. One real upward wheel
							// reveals direction-aware headers without returning to the landing.
							await page.mouse.wheel( 0, -300 );
							await page.waitForTimeout( 400 );
							visible = await isVisible();
						}
						if ( visible ) {
							const displacedScroll = await page.evaluate( () => scrollY );
							await link.click( { timeout: WIX_ANCHOR_SCROLL_MAX_MILLISECONDS } );
							if ( trigger.menu ) await closeOpenedMenu( page );
							await resolveLanding( displacedScroll, WIX_ANCHOR_NO_MOVE_MILLISECONDS / 2 );
						}
					} catch {
						// Keep the original unresolved reason when the retry cannot click.
					}
				}
			}
		}

		await restoreScroll();
		await page.mouse.move( 0, 0 );
		await page.evaluate( restoreInteractionAttributes );

		const galleries = await page.evaluate( async () => {
			const urls = [
				...new Set(
					performance
						.getEntriesByType( 'resource' )
						.map( ( entry ) => entry.name )
						.filter( ( name ) => name.includes( '/pages/thunderbolt' ) )
				),
			];
			const itemsByComp: Record< string, Array< { uri: string; alt?: string; title?: string } > > =
				{};
			for ( const url of urls ) {
				try {
					const data = ( await ( await fetch( url ) ).json() ) as {
						props?: { tpa?: { tpaGalleriesImageItems?: Record< string, unknown > } };
					};
					const items = data.props?.tpa?.tpaGalleriesImageItems;
					if ( ! items ) continue;
					for ( const [ id, value ] of Object.entries( items ) ) {
						if ( ! Array.isArray( value ) ) continue;
						itemsByComp[ id ] = value.flatMap( ( entry ) => {
							if ( ! entry || typeof entry !== 'object' ) return [];
							const uri = ( entry as { uri?: unknown } ).uri;
							if ( typeof uri !== 'string' || ! uri ) return [];
							const alt = ( entry as { alt?: unknown } ).alt;
							const title = ( entry as { title?: unknown } ).title;
							return [
								{
									uri,
									...( typeof alt === 'string' ? { alt } : {} ),
									...( typeof title === 'string' ? { title } : {} ),
								},
							];
						} );
					}
				} catch {
					/* thunderbolt payloads that are not gallery JSON are ignored */
				}
			}
			return itemsByComp;
		} );

		for ( const [ id, items ] of Object.entries( galleries ) ) {
			if ( items.length === 0 ) continue;
			const size = await page.evaluate( ( compId: string ) => {
				const host = document.getElementById( compId );
				if ( ! host ) return { width: 1340, height: 486 };
				const box = host.getBoundingClientRect();
				return {
					width: Math.max( 1, Math.round( box.width ) ),
					height: Math.max( 1, Math.round( box.height ) ),
				};
			}, id );
			const { html, css } = stripShowcaseMarkup( items, size );
			await page.evaluate( installWixGallerySlideshow, { compId: id, markup: html, stylesheet: css } );
		}
	},

	/** The runtime fragment targets `prepare` observed, for the next load of this document to confirm instead of re-observing. */
	readPreparation: async ( page ) => ( { anchorTargets: await page.evaluate( readWixAnchorTargets ) } ),

	/**
	 * Image boxes the runtime sizes to their container are declared on the
	 * host, so the copy carries that relationship and the sweep skips them
	 * (see image-geometry.ts).
	 */
	beforeFluid: async ( page ) => {
		await normalizeWixImageSources( page );
		await normalizeWixImageGeometry( page );
	},

	/**
	 * Collect hydrated slideshows on the settled DOM before responsive probes.
	 */
	beforeSerialize: async ( page, ctx ) => {
		// Card lists placed by a resize script become a static grid before the
		// width sweep, so it has no offsets to learn (see repeater-grid.ts).
		await staticWixRepeaters( page ).catch( () => 0 );
		await revealAndCollectWixSlideshows( page, ctx.serverHtml );
		// A slide is snapshotted as soon as it mounts, often still on its
		// blurred placeholder, so its declared source is supplied again here.
		await normalizeWixImageSources( page ).catch( () => 0 );
		await normalizeWixImageGeometry( page ).catch( () => 0 );
		// Maps and App Market widgets only work inside Wix's viewer (see embeds.ts).
		await portWixRuntimeEmbeds( page ).catch( () => undefined );
		// The video player is a runtime widget too: it becomes a standard
		// `<video controls poster>` with a portable rendition (see video.ts).
		await portWixVideoPlayers( page ).catch( () => 0 );
		// A background video keeps its element and semantics; only its
		// `<video>`'s rendition is re-pointed at one a portable website can
		// carry (see video.ts).
		await portWixBackgroundVideos( page ).catch( () => 0 );
		// The Playable player publishes no rendition list; a file too large to
		// export steps down to a quality that is not (see video.ts).
		await portWixPlayableVideos( page ).catch( () => 0 );
		// Revealing a slideshow scrolls, so the chrome is settled after it.
		await settleScrollReactiveChrome( page );
		// Horizontal gallery strips re-lay out too late for the sweep to learn
		// their width; carried as host-relative CSS on the frozen DOM, after
		// the scroll above (see gallery-strip-geometry.ts).
		await normalizeWixGalleryStrips( page ).catch( () => 0 );
		// The members dialog is gone, so the controls that opened it are marked
		// for the destination to point at its own login (see member-login.ts).
		// Last of all, so a scroll-driven rerender cannot drop the marker
		// before the freeze.
		// Clear post counters and omit source-account like buttons after any
		// scroll-driven rerender. The frozen reference does the same cleanup.
		await emptyEngagementStats( page, WIX_ENGAGEMENT_STATS );
		await page.evaluate( markMemberLoginControls, {
			...WIX_MEMBER_LOGIN, memberPaths: wixMemberPaths( ctx.url ),
			attribute: MEMBER_LOGIN_ATTRIBUTE, classPrefix: MEMBER_LOGIN_CLASS_PREFIX,
		} ).catch( () => 0 );
		// A scroll-driven rerender replaces the menu `prepare` marked: its More
		// control role, cross-route anchor intent and removed screen-reader
		// chrome revert in some captures only. Mark the menu about to be frozen.
		await page.evaluate( exposeWixMoreControl ).catch( () => undefined );
		await page.evaluate( collectWixAnchorFragments, WIX_CAPTURE_CHROME_SELECTOR ).catch( () => undefined );
	},

	/**
	 * At narrow viewports Wix's `<wow-image>` runtime swaps each image for a
	 * mobile-cropped CDN variant. Recording {media id → variant URL} lets the
	 * export serve that crop via `<picture>` with no JavaScript.
	 */
	async responsiveImages( page ) {
		// The browser step stays generic — read the URLs the runtime settled on.
		// Deciding which are Wix variants happens here, where it can be tested.
		const urls = await page.evaluate( () =>
			[ ...document.querySelectorAll( 'img' ) ].map(
				( image ) => ( image as HTMLImageElement ).currentSrc || ( image as HTMLImageElement ).src || ''
			)
		);
		const variants: Record< string, string > = {};
		for ( const url of urls ) {
			const variant = wixMediaVariant( url );
			if ( variant ) variants[ variant.id ] = variant.url;
		}
		return variants;
	},
};
