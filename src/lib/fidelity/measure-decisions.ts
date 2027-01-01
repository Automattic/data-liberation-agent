// src/lib/fidelity/measure-decisions.ts
//
// Node-side decisions over the facts an observed page reported. The in-page
// collectors (page-facts.ts) only read the live document; every threshold,
// comparison, filter and aggregation that turns those facts into one
// observation's measurements lives here, so it is testable without a browser.
// Visible text reconciles innerText with painted control labels, inserts missing
// input labels as separate text runs, and ignores zero-width format characters.
//
import type { AnimationFact } from '../viewport-entrances.js';
import { srcsetReferences } from '../srcset.js';
import { materializableInlineImage } from '../portable-assets.js';
import { normalizeImageKey, type EmbedStandIn, type HashTarget, type RenderedImage, type RenderedSubject, type RenderedTextStyle, type SocialIcon, type VisibleEmbed } from './score.js';

export interface Box { x: number; y: number; width: number; height: number }

interface ImageBox extends Box {
	/** Zero opacity on this box or an ancestor at rest. */
	transparent?: boolean;
	/** Size of the viewport a fixed box is placed in; absent when it scrolls with the page. */
	fixedViewport?: { width: number; height: number };
}

/** One <img>: its painted content box and the identity it declared. */
export interface ImageFact extends ImageBox {
	src: string;
	role: string;
	decoded: boolean;
	/** Raw srcset/data-srcset values of the image and its <picture> sources. */
	srcsets: string[];
	/** Authored href of the enclosing link. */
	link?: string;
	/** How the file is fitted to its content box; the box above is the part of it left by clipping frames. */
	picture?: PictureFact;
	/** visibility:hidden, or clipped out of the horizontal viewport. */
	hidden: boolean;
}

/** The file's intrinsic size, the content box it is fitted to, and the computed fit. */
export interface PictureFact { width: number; height: number; content: Box; objectFit: string; objectPosition: string }

/** One outermost inline `<svg>`: drawn artwork a copy may save as an image file. */
export interface VectorFact extends ImageBox {
	hidden: boolean;
	/** Authored href when this is the icon of a WordPress Social Icons link. */
	socialLink?: string;
}

/** One element whose computed background-image is not `none`. */
export interface BackgroundFact extends ImageBox {
	backgroundImage: string;
	/** No url() layer could be loaded, so the box shows no picture. */
	failed?: boolean;
	hidden: boolean;
}

/** One assembled painted text run with its computed style and font checks. */
export interface TypographyFact {
	key: string;
	fontFamily: string;
	fontWeight: string;
	fontSize: string;
	lineHeight: string;
	letterSpacing: string;
	advance: number;
	/** FontFaceSet check of the full computed font. */
	fontLoaded: boolean;
	/** FontFaceSet check of the primary family alone. */
	primaryLoaded: boolean;
	top: number;
	left: number;
}

export interface FontFaceRuleFact { family: string; src: string }
export interface FontFaceFact { family: string; status: string }

/** One DOM text node or form control label in document order. */
export interface TextNodeFact {
	/** The span to match in innerText, or null for a label absent from innerText. */
	text: string | null;
	clipped: boolean;
	replacement?: string;
	caseless?: boolean;
}

/** One painted control, in document coordinates. `navigates` is a link to another place. */
export interface MenuButtonFact extends ImageBox {
	name: string;
	navigates: boolean;
	/** The core Navigation block's open button, whose name WordPress translates. */
	coreOpener: boolean;
	/** Shows no text and declares a closed panel that holds a navigation. */
	iconOpensNavigation: boolean;
}

/** A visible `<iframe>`, with the address it states. */
export interface EmbedFact extends ImageBox { src: string; fixed: boolean }
/** Something a capture puts where a platform's frame was: its own note or text, a player, a form. */
export interface EmbedStandInFact extends ImageBox { kind: string; fixed: boolean }

export interface LinkFact { href: string; rendered: boolean; tab?: boolean }
export interface AnchorFact { id: string; name: string | null }

export interface PageFacts {
	innerHeight: number;
	images: ImageFact[];
	backgrounds: BackgroundFact[];
	vectors: VectorFact[];
	menuButtons: MenuButtonFact[];
	embeds: EmbedFact[];
	embedStandIns: EmbedStandInFact[];
	typography: TypographyFact[];
	fontFaceRules: FontFaceRuleFact[];
	fontFaces: FontFaceFact[];
	textNodes: TextNodeFact[];
	/** Text drawn with CSS `content`, which innerText leaves out. */
	drawnText: string;
	bodyText: string;
	title: string;
	/** Finite CSS animation names played or still present at measurement. */
	animations: string[];
	animationsBefore: AnimationFact[];
	/** Null when the scroll probe was skipped. */
	animationsAfter: AnimationFact[] | null;
	location: string;
	links: LinkFact[];
	anchors: AnchorFact[];
	/** Ids of the tab panels a tab on this page controls. */
	tabPanels: string[];
}

/** One file to fetch and digest, with the regions of it that images paint, as fractions of its size. */
/**
 * What a file shows inside a plain margin: 8x8 gray samples of the window
 * around it, and that window as fractions of the file's size. The window can
 * extend past the file, because the margin differs between renditions.
 */
export interface SubjectFact { grays: number[]; window: Box }
export interface ImageHashRequest { src: string; regions: Box[] }

/** Fetched bytes of one image: their digest, an 8x8 grayscale downscale, and one of each requested region. `unread` when time ran out. */
export type ImageHashFact = { assetHash: string | null; grays: number[] | null; regionGrays?: number[][]; subject?: SubjectFact; unread?: true } | null;

export interface EntranceAnimationFact { css: boolean; documentTimeline: boolean; state: string; currentTime: number | null; infinite: boolean }
export interface EntranceTargetFact { id: string; loss: string; animations: EntranceAnimationFact[] }

/** Facts read after any fragment probe clicks, as the document finally rests. */
export interface DocumentFacts {
	entranceTransitions: string[];
	/** Rendered viewport-entrance-loss targets. */
	entranceTargets: EntranceTargetFact[];
	docWidth: number;
	docHeight: number;
	quirks: boolean;
	innerWidth: number;
}

export interface MeasuredImage extends ImageBox {
	key: string;
	role: string;
	decoded: boolean;
	inViewport: boolean;
	srcsets: string[];
	link?: string;
	/** The part of the file this image paints, as fractions of its size. */
	region?: Box;
	contentHash: string | null;
	assetHash: string | null;
	/** Perceptual hash of `region`. */
	paintedHash?: string;
	/** How the whole file is drawn, to place its subject on the page. */
	picture?: PictureFact;
	subject?: RenderedSubject;
	/** Reading the file timed out. */
	unread?: true;
}

export interface PageDecisions {
	title: string;
	textChars: number;
	widestImage: number | null;
	/** Images kept for measurement, before their identity hashes are known. */
	images: Array< Omit< MeasuredImage, 'contentHash' | 'assetHash' > >;
	backgrounds: ImageBox[];
	typography: RenderedTextStyle[];
	animations: string[];
	responsiveAnimations: string[];
	hashTargets: HashTarget[];
	tabPanels: string[];
	internalPaths: string[];
}

export interface Measured extends Omit< PageDecisions, 'images' > {
	images: MeasuredImage[];
	entranceTransitions: string[];
	entranceLosses: string[];
	entranceUnrevealed: string[];
	docWidth: number;
	docHeight: number;
	quirks: boolean;
	overflow: boolean;
}

/** The image floor shared by images and backgrounds: tracking pixels add no signal. */
const MIN_IMAGE_SIDE = 50;
/** Fragment probe clicks per observation. */
export const MAX_FRAGMENT_CLICKS = 8;

/**
 * Images that occupy real layout space at this viewport: wider and taller than
 * 50px and not hidden. opacity:0 is deliberately kept — a carousel's parked
 * slides are transparent yet still hold the slideshow's layout box. Below-the-
 * fold images stay for whole-page geometry; cards parked outside the
 * horizontal viewport in lazy rails arrive as hidden.
 */
export function measuredImages( images: ImageFact[], innerHeight: number, location?: string ): PageDecisions[ 'images' ] {
	return images
		.filter( ( { hidden, width, height } ) => ! hidden && width > MIN_IMAGE_SIDE && height > MIN_IMAGE_SIDE )
		.map( ( { src, role, decoded, srcsets, picture, link: href, ...box } ) => {
			const region = picture && paintedRegion( box, picture );
			const link = linkDestination( href, location );
			return {
				key: src,
				role,
				decoded,
				inViewport: box.y + box.height > 0 && box.y < innerHeight,
				srcsets,
				...( link && { link } ),
				...( region && { region } ),
				...( region && isWholeFile( region ) && { picture } ),
				...roundedImageBox( box ),
			};
		} );
}

/**
 * Where a link leads, comparable between two hosts of one page: absolute, except
 * that the page's own origin is dropped, and without a trailing slash. Undefined
 * when the href names no destination.
 */
export function linkDestination( href: string | undefined, location: string | undefined ): string | undefined {
	if ( ! href?.trim() || href.trim() === '#' || ! location || ! URL.canParse( href, location ) ) return undefined;
	const target = new URL( href, location );
	const path = `${ target.pathname.replace( /\/+$/, '' ) }${ target.search }${ target.hash }`;
	if ( target.host && target.origin === new URL( location ).origin ) return path || '/';
	return `${ target.protocol }${ target.host && `//${ target.host }` }${ path }`;
}

/**
 * Visible WordPress Social Icons. The image floor does not apply: an icon may
 * be drawn slightly smaller than the image it replaced.
 */
export function socialIcons( vectors: VectorFact[], location: string ): SocialIcon[] {
	return vectors.flatMap( ( { hidden, socialLink, ...box } ) => {
		const link = linkDestination( socialLink, location );
		return link && ! hidden && box.width > 0 && box.height > 0 ? [ { ...roundedImageBox( box ), link } ] : [];
	} );
}

/** One computed object-position component as the picture's offset in `space` spare pixels. */
function positionOffset( value: string | undefined, space: number ): number {
	const amount = parseFloat( value ?? '' );
	if ( ! Number.isFinite( amount ) ) return space / 2;
	return value!.endsWith( '%' ) ? space * amount / 100 : amount;
}

/**
 * The part of the file that shows in `visible`, as fractions of the file's
 * size: `object-fit: cover` and clipping frames both crop it. A site can serve
 * a file already cropped to its box where the copy crops the original in CSS,
 * so only this part is comparable. Null when the picture has no size or shows
 * nothing.
 */
export function paintedRegion( visible: Box, picture: PictureFact ): Box | null {
	const drawn = drawnFile( picture );
	if ( ! drawn ) return null;
	const { content } = picture;
	const x0 = Math.max( drawn.x, content.x, visible.x ), x1 = Math.min( drawn.x + drawn.width, content.x + content.width, visible.x + visible.width );
	const y0 = Math.max( drawn.y, content.y, visible.y ), y1 = Math.min( drawn.y + drawn.height, content.y + content.height, visible.y + visible.height );
	if ( x1 <= x0 || y1 <= y0 ) return null;
	const fraction = ( value: number ) => Math.round( value * 1e4 ) / 1e4;
	return { x: fraction( ( x0 - drawn.x ) / drawn.width ), y: fraction( ( y0 - drawn.y ) / drawn.height ),
		width: fraction( ( x1 - x0 ) / drawn.width ), height: fraction( ( y1 - y0 ) / drawn.height ) };
}

/** Where `object-fit` and `object-position` draw the whole file, before clipping. */
function drawnFile( { width, height, content, objectFit, objectPosition }: PictureFact ): Box | null {
	if ( ! ( width > 0 && height > 0 && content.width > 0 && content.height > 0 ) ) return null;
	const stretch = { x: content.width / width, y: content.height / height };
	const contain = Math.min( stretch.x, stretch.y );
	const uniform = objectFit === 'cover' ? Math.max( stretch.x, stretch.y )
		: objectFit === 'contain' ? contain
			: objectFit === 'none' ? 1
				: objectFit === 'scale-down' ? Math.min( 1, contain ) : null;
	const drawn = { width: width * ( uniform ?? stretch.x ), height: height * ( uniform ?? stretch.y ) };
	const [ positionX, positionY ] = objectPosition.split( ' ' );
	return { ...drawn, x: content.x + positionOffset( positionX, content.width - drawn.width ), y: content.y + positionOffset( positionY, content.height - drawn.height ) };
}

const isWholeFile = ( { x, y, width, height }: Box ) => x === 0 && y === 0 && width === 1 && height === 1;

/** The subject's identity, and where in the image's own box it is painted. */
function renderedSubject( image: { x: number; y: number; picture?: PictureFact }, subject: SubjectFact | undefined ): RenderedSubject | null {
	const drawn = image.picture && drawnFile( image.picture );
	if ( ! drawn || ! subject || Math.max( ...subject.grays ) - Math.min( ...subject.grays ) < MIN_PAINTED_CONTRAST ) return null;
	const { window } = subject;
	return {
		hash: perceptualHash( subject.grays ),
		x: Math.round( drawn.x + window.x * drawn.width - image.x ), y: Math.round( drawn.y + window.y * drawn.height - image.y ),
		width: Math.round( window.width * drawn.width ), height: Math.round( window.height * drawn.height ),
	};
}

/**
 * Sources whose bytes can identify an image. Blob URLs and inline placeholders
 * cannot; an inline image export writes as a media file can, so the source's
 * payload and the copy's file pair by their identical bytes.
 */
export function hashableSource( src: string ): boolean {
	if ( src.startsWith( 'data:' ) ) return Boolean( materializableInlineImage( src ) );
	return !! src && ! src.startsWith( 'blob:' );
}

/** Distinct sources the page should fetch and digest, in first-seen order. */
export function imageHashSources( images: Array< { key: string } > ): string[] {
	return [ ...new Set( images.map( image => image.key ).filter( hashableSource ) ) ];
}

/** Each source to fetch, with the distinct regions of it that images paint. */
export function imageHashRequests( images: PageDecisions[ 'images' ] ): ImageHashRequest[] {
	return imageHashSources( images ).map( src => ( { src, regions: paintedRegions( images, src ) } ) );
}

function paintedRegions( images: Array< { key: string; region?: Box } >, src: string ): Box[] {
	const regions = new Map< string, Box >();
	for ( const { key, region } of images ) if ( key === src && region ) regions.set( JSON.stringify( region ), region );
	return [ ...regions.values() ];
}

/** Gray levels a region must span to name a picture; a flat one matches any other flat one. */
const MIN_PAINTED_CONTRAST = 16;

/** 8x8 mean-threshold perceptual hash over 64 grayscale samples, as 16 hex nibbles. */
export function perceptualHash( grays: number[] ): string {
	const mean = grays.reduce( ( sum, value ) => sum + value, 0 ) / grays.length;
	let value = '';
	for ( let nibble = 0; nibble < grays.length; nibble += 4 ) {
		let bits = 0;
		for ( let bit = 0; bit < 4; bit++ ) bits = ( bits << 1 ) | ( grays[ nibble + bit ] >= mean ? 1 : 0 );
		value += bits.toString( 16 );
	}
	return value;
}

/**
 * Resource and perceptual identity. A failed fetch leaves both null and the
 * key-only matcher covers it; an undecodable format (SVG) keeps byte identity.
 */
export function imageIdentity( fact: ImageHashFact | undefined ): { contentHash: string | null; assetHash: string | null } {
	if ( ! fact ) return { contentHash: null, assetHash: null };
	if ( fact.grays ) return { contentHash: perceptualHash( fact.grays ), assetHash: fact.assetHash };
	return fact.assetHash ? { contentHash: null, assetHash: fact.assetHash } : { contentHash: null, assetHash: null };
}

/** Attach the fetched identity to each kept image, by source. */
export function identifiedImages( images: PageDecisions[ 'images' ], sources: string[], hashes: ImageHashFact[] ): MeasuredImage[] {
	const bySource = new Map( sources.map( ( source, index ) => [ source, hashes[ index ] ] ) );
	return images.map( image => {
		const fact = hashableSource( image.key ) ? bySource.get( image.key ) : null;
		const region = JSON.stringify( image.region );
		const grays = image.region && fact?.regionGrays?.[ paintedRegions( images, image.key ).findIndex( other => JSON.stringify( other ) === region ) ];
		const paintedHash = grays && Math.max( ...grays ) - Math.min( ...grays ) >= MIN_PAINTED_CONTRAST ? perceptualHash( grays ) : null;
		const subject = renderedSubject( image, fact?.subject );
		return { ...image, ...imageIdentity( fact ), ...( paintedHash && { paintedHash } ), ...( subject && { subject } ), ...( fact?.unread && { unread: true as const } ) };
	} );
}

function roundedImageBox( { x, y, width, height, transparent, fixedViewport }: ImageBox ): ImageBox {
	return { x: Math.round( x ), y: Math.round( y ), width: Math.round( width ), height: Math.round( height ), ...( transparent && { transparent } ), ...( fixedViewport && { fixedViewport } ) };
}

/**
 * Layout boxes of elements with a CSS url() background. Gradients alone are
 * decoration, not image candidates, and a file that cannot be loaded paints none.
 */
export function paintedBackgrounds( backgrounds: BackgroundFact[] ): ImageBox[] {
	return backgrounds
		.filter( fact => fact.width > MIN_IMAGE_SIDE && fact.height > MIN_IMAGE_SIDE && ! fact.hidden && ! fact.failed && /url\(\s*["']?[^\s"')]/i.test( fact.backgroundImage ) )
		.map( roundedImageBox );
}

/**
 * Inline SVG artwork above the image floor. An importer can save an inline
 * SVG as an image file, so the widest-image check counts both forms; a page
 * whose only picture is an inline SVG would otherwise read as having none.
 */
export function paintedVectors( vectors: VectorFact[] ): ImageBox[] {
	return vectors
		.filter( ( { hidden, width, height } ) => ! hidden && width > MIN_IMAGE_SIDE && height > MIN_IMAGE_SIDE )
		.map( roundedImageBox );
}

/** Widest image, url() background or inline SVG, or null when the page shows none. */
export function widestImage( images: Array< { width: number } >, backgrounds: Array< { width: number } >, vectors: Array< { width: number } > = [] ): number | null {
	let widest: number | null = images.length ? Math.max( ...images.map( image => image.width ) ) : null;
	for ( const other of [ ...backgrounds, ...vectors ] ) widest = Math.max( widest ?? 0, other.width );
	return widest;
}

export function unquoteFamily( family: string ): string {
	return family.trim().replace( /^(["'])(.*)\1$/s, '$2' ).replace( /\\(.)/g, '$1' );
}

/**
 * Families every one of whose @font-face sources is local(): they name a host
 * font, not a source asset (Framer's `src: local("Arial")` placeholder).
 */
export function localOnlyFamilies( rules: FontFaceRuleFact[] ): Map< string, boolean > {
	const families = new Map< string, boolean >();
	for ( const rule of rules ) {
		const family = unquoteFamily( rule.family );
		families.set( family, ( families.get( family ) ?? true ) && /\blocal\(/i.test( rule.src ) && ! /\burl\(/i.test( rule.src ) );
	}
	return families;
}

/**
 * Whether every fallback family's faces have settled. A local-only fallback
 * face that errored cannot leave the run unready; a failed url() face does.
 */
export function fallbackFacesSettled( fontFamily: string, faces: FontFaceFact[], localOnly: Map< string, boolean > ): boolean {
	const families = ( fontFamily.match( /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,])+/g ) ?? [] ).slice( 1 ).map( unquoteFamily );
	return faces.every( face => ! families.includes( unquoteFamily( face.family ) ) || face.status === 'loaded' ||
		face.status === 'error' && localOnly.get( unquoteFamily( face.family ) ) === true );
}

export function typographyStyles( runs: TypographyFact[], rules: FontFaceRuleFact[], faces: FontFaceFact[] ): RenderedTextStyle[] {
	const localOnly = localOnlyFamilies( rules );
	return runs.map( run => {
		const fontSize = Number.parseFloat( run.fontSize ) || 0;
		return {
			key: run.key,
			fontFamily: run.fontFamily,
			fontWeight: run.fontWeight,
			fontSize,
			lineHeight: Number.parseFloat( run.lineHeight ) || fontSize * 1.2,
			letterSpacing: Number.parseFloat( run.letterSpacing ) || 0,
			advance: Math.round( run.advance * 100 ) / 100,
			loaded: run.fontLoaded || run.primaryLoaded && fallbackFacesSettled( run.fontFamily, faces, localOnly ),
			primaryLoaded: run.primaryLoaded,
			// The run's first painted line box, in the same frame as image boxes.
			top: Math.round( run.top ),
			left: Math.round( run.left ),
		};
	} );
}

function normalizeVisibleText( text: string ): string {
	return text.replace( /[\u200B-\u200D\u2060\uFEFF]/g, '' ).replace( /\s+/g, ' ' ).trim();
}

/**
 * Visible text length. innerText reports unpainted zero-font and clipped
 * content: map each text node in document order onto the normalized stream,
 * delete a node none of whose boxes paints, replace a closed select's options
 * with its selected label, and insert painted button-input labels at the
 * current cursor without matching any innerText. Advancing past visible nodes
 * keeps identical later text from being mistaken for an earlier occurrence.
 */
export function visibleTextChars( innerText: string, textNodes: TextNodeFact[] ): number {
	let bodyText = normalizeVisibleText( innerText );
	let textSearchFrom = 0;
	for ( const { text, clipped, replacement, caseless } of textNodes ) {
		if ( text === null ) {
			if ( ! clipped && replacement !== undefined ) {
				const label = normalizeVisibleText( replacement );
				if ( ! label ) continue;
				bodyText = bodyText.slice( 0, textSearchFrom ) + label + bodyText.slice( textSearchFrom );
				textSearchFrom += label.length;
			}
			continue;
		}
		const normalizedText = normalizeVisibleText( text );
		if ( ! normalizedText ) continue;
		const lowered = caseless ? bodyText.toLowerCase() : '';
		const at = caseless && lowered.length === bodyText.length
			? lowered.indexOf( normalizedText.toLowerCase(), textSearchFrom )
			: bodyText.indexOf( normalizedText, textSearchFrom );
		if ( at < 0 ) continue;
		if ( replacement !== undefined ) {
			const label = normalizeVisibleText( replacement );
			bodyText = bodyText.slice( 0, at ) + label + bodyText.slice( at + normalizedText.length );
			textSearchFrom = at + label.length;
		} else if ( clipped ) {
			// The stream shrinks on deletion; later identical visible occurrences keep their position.
			bodyText = bodyText.slice( 0, at ) + bodyText.slice( at + normalizedText.length );
			textSearchFrom = at;
		} else textSearchFrom = at + normalizedText.length;
	}
	// innerText also writes a separator wherever one box ends and the next begins,
	// which depends on how the boxes are displayed and paints nothing. Text that
	// moved or ran together is reported by position and pixels instead.
	return bodyText.replace( /\s+/g, '' ).length;
}

/**
 * Finite animations that appeared, advanced, or changed play state during the
 * scroll probe. A document-timeline effect already in flight advances with the
 * clock, not the scroll: its progress or completion is not a response.
 */
export function responsiveAnimations( before: AnimationFact[], after: AnimationFact[] | null ): string[] {
	if ( ! after ) return [];
	const previous = new Map( before.map( animation => [ animation.key, animation ] ) );
	return after
		.filter( animation => {
			const prior = previous.get( animation.key );
			if ( ! prior ) return true;
			if ( animation.clock && prior.state === 'running' && ( animation.state === 'running' || animation.state === 'finished' ) &&
				Number( animation.time ) >= Number( prior.time ) ) return false;
			return prior.time !== animation.time || prior.state !== animation.state;
		} )
		.map( animation => animation.name )
		.sort();
}

/** `/`, `/index.html` and a trailing slash all name the same document. */
function documentPath( pathname: string ): string {
	return pathname.replace( /\/index\.html?$/i, '/' ).replace( /\/+$/, '' ) || '/';
}

/**
 * Same-page fragment targets and other same-origin paths the page links to.
 * Only a fragment on this document is an in-page anchor: following a fragment
 * on another page navigates away. Several links to one fragment are rendered
 * when any of them is.
 */
export function linkTargets( location: string, links: LinkFact[], anchors: AnchorFact[] ): { hashTargets: HashTarget[]; internalPaths: string[] } {
	const page = new URL( location );
	const hashTargets: HashTarget[] = [];
	const internalPaths: string[] = [];
	const seen = new Set< string >();
	for ( const link of links ) {
		if ( ! link.href || link.href === '#' ) continue;
		let target: URL;
		try {
			target = new URL( link.href, page.href );
		} catch {
			continue;
		}
		if ( target.origin !== page.origin ) continue;
		if ( target.hash && documentPath( target.pathname ) === documentPath( page.pathname ) && target.search === page.search ) {
			let fragment: string;
			try {
				fragment = decodeURIComponent( target.hash.slice( 1 ) );
			} catch {
				continue;
			}
			if ( ! fragment ) continue;
			if ( seen.has( `#${ fragment }` ) ) {
				const existing = hashTargets.find( entry => entry.fragment === fragment );
				if ( existing && ! existing.rendered ) existing.rendered = link.rendered;
				if ( existing?.tab ) existing.tab = link.tab;
				continue;
			}
			seen.add( `#${ fragment }` );
			const targets = anchors.filter( anchor => anchor.id === fragment || anchor.name === fragment ).length;
			hashTargets.push( { fragment, resolved: targets > 0, targets, rendered: link.rendered, tab: link.tab } );
		}
		if ( target.pathname && target.pathname !== page.pathname && ! seen.has( target.pathname ) ) {
			seen.add( target.pathname );
			internalPaths.push( target.pathname );
		}
	}
	return { hashTargets, internalPaths };
}

/** Fragments worth a probe click: those no element resolves. */
export function unresolvedFragments( hashTargets: HashTarget[] ): string[] {
	return hashTargets.filter( target => ! target.resolved ).map( target => target.fragment );
}

/** A control that says it opens the site menu, and nothing else: not a submenu, a close button or a page called Menu. */
const MENU_BUTTON_NAME = /^(?:(?:open|toggle|show|the|site|main|primary|mobile|navigation|nav|hamburger)\s+)*(?:menu|navigation|nav|hamburger)(?:\s+(?:button|toggle|icon))?$/i;

/** Names are in the site's language, so what a control is or opens identifies it too. */
export function menuButtons( controls: MenuButtonFact[] ): ImageBox[] {
	return controls
		.filter( control => ! control.navigates && ( control.coreOpener || control.iconOpensNavigation || MENU_BUTTON_NAME.test( control.name.replace( /\s+/g, ' ' ).trim() ) ) )
		.map( ( { x, y, width, height } ) => ( { x: Math.round( x ), y: Math.round( y ), width: Math.round( width ), height: Math.round( height ) } ) );
}

/** A frame smaller than this either way is a tracker or a helper, not something to look at. */
const MIN_EMBED_SIDE_PX = 50;

const roundedBox = ( { x, y, width, height }: ImageBox ) => ( { x: Math.round( x ), y: Math.round( y ), width: Math.round( width ), height: Math.round( height ) } );

/**
 * The frames a visitor sees in the page's flow. A fixed one floats over the
 * page (a chat bubble) and comes and goes; a tiny one is a tracker.
 */
export function visibleEmbeds( embeds: EmbedFact[], location: string ): VisibleEmbed[] {
	const page = new URL( location );
	return embeds.filter( embed => ! embed.fixed && embed.width >= MIN_EMBED_SIDE_PX && embed.height >= MIN_EMBED_SIDE_PX ).flatMap( embed => {
		let url: URL;
		try { url = new URL( embed.src, page ); } catch { return []; }
		if ( ! /^https?:$/.test( url.protocol ) ) return [];
		return [ { ...roundedBox( embed ), ...( url.origin === page.origin ? {} : { host: url.host } ) } ];
	} );
}

export function decidePageFacts( facts: PageFacts ): PageDecisions & { embeds: VisibleEmbed[]; embedStandIns: EmbedStandIn[];  layoutWidestImage: number | null; socialIcons: SocialIcon[]; menuButtons: ImageBox[]; drawnTextChars: number } {
	const images = measuredImages( facts.images, facts.innerHeight, facts.location );
	const backgrounds = paintedBackgrounds( facts.backgrounds );
	const vectors = paintedVectors( facts.vectors );
	const painted = ( box: ImageBox ) => ! box.transparent;
	return {
		title: facts.title,
		textChars: visibleTextChars( facts.bodyText, facts.textNodes ),
		drawnTextChars: visibleTextChars( facts.drawnText, [] ),
		widestImage: widestImage( images.filter( painted ), backgrounds.filter( painted ), vectors.filter( painted ) ),
		layoutWidestImage: widestImage( images, backgrounds, vectors ),
		socialIcons: socialIcons( facts.vectors, facts.location ),
		menuButtons: menuButtons( facts.menuButtons ),
		embeds: visibleEmbeds( facts.embeds, facts.location ),
		embedStandIns: facts.embedStandIns.filter( standIn => ! standIn.fixed ).map( standIn => ( { ...roundedBox( standIn ), kind: standIn.kind } ) ),
		images,
		backgrounds,
		typography: typographyStyles( facts.typography, facts.fontFaceRules, facts.fontFaces ),
		animations: [ ...facts.animations ].sort(),
		responsiveAnimations: responsiveAnimations( facts.animationsBefore, facts.animationsAfter ),
		...linkTargets( facts.location, facts.links, facts.anchors ),
		tabPanels: facts.tabPanels,
	};
}

const entranceLabel = ( target: EntranceTargetFact ) => `${ target.id || 'anonymous target' }: ${ target.loss }`;

/**
 * A lost binding whose authored entrance never started still paints its
 * pending pose: what is measured is not what a visitor sees after entry.
 */
function entranceNeverStarted( target: EntranceTargetFact ): boolean {
	return target.animations.some( animation => animation.css && animation.documentTimeline && animation.state === 'paused' &&
		animation.currentTime === 0 && ! animation.infinite );
}

export function completeMeasurement(
	decisions: PageDecisions,
	identity: { sources: string[]; hashes: ImageHashFact[] },
	clickedFragments: string[],
	document: DocumentFacts
): Measured {
	const clicked = new Set( clickedFragments );
	const hashTargets = decisions.hashTargets.map( target => clicked.has( target.fragment ) ? { ...target, resolved: true } : target );
	return {
		title: decisions.title,
		textChars: decisions.textChars,
		widestImage: decisions.widestImage,
		images: identifiedImages( decisions.images, identity.sources, identity.hashes ),
		backgrounds: decisions.backgrounds,
		typography: decisions.typography,
		animations: decisions.animations,
		responsiveAnimations: decisions.responsiveAnimations,
		entranceTransitions: document.entranceTransitions,
		entranceLosses: document.entranceTargets.map( entranceLabel ),
		entranceUnrevealed: document.entranceTargets.filter( entranceNeverStarted ).map( entranceLabel ),
		docWidth: document.docWidth,
		docHeight: document.docHeight,
		quirks: document.quirks,
		overflow: document.docWidth > document.innerWidth,
		hashTargets,
		tabPanels: decisions.tabPanels,
		internalPaths: decisions.internalPaths,
	};
}

/**
 * Portable image identity: the normalized loaded key plus the other
 * renditions the element declared. The file a viewport loaded is the
 * rendition, not the identity. `mergedNames` lists, by the path a copy serves
 * a file at, the source names the export saved as that file.
 */
export function observedImages( images: MeasuredImage[], mergedNames?: ReadonlyMap< string, readonly string[] > ): RenderedImage[] {
	return images.map( image => {
		const { srcsets, region, picture, ...observed } = image;
		const key = normalizeImageKey( image.key );
		const renditions: string[] = [];
		for ( const url of srcsets.flatMap( srcsetReferences ) ) {
			const rendition = normalizeImageKey( url );
			if ( ! rendition || rendition === key || renditions.includes( rendition ) || rendition.startsWith( 'data:' ) || rendition.startsWith( 'blob:' ) ) continue;
			renditions.push( rendition );
		}
		const merged = mergedNames?.size && URL.canParse( image.key ) ? mergedNames.get( new URL( image.key ).pathname ) : undefined;
		return { ...observed, key, renditions, ...( merged ? { mergedNames: [ ...merged ] } : {} ) };
	} );
}
