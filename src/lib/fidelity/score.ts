// src/lib/fidelity/score.ts
//
// Score a source observation against the liberated copy at one viewport.
//
// The gate that would have caught the frozen-layout bug: measuring only at the
// capture width certifies the exact failure mode. This compares at a width the
// caller chose, and the check runner picks widths the sweep never sampled.
//
import { sanitizeMediaFilename } from '../media-fetch/media.js';
import type { DismissedOverlay } from '../screenshot/page-helpers.js';
import type { InternalRouteOutcome } from './internal-route.js';
import { pairEmbeds } from './embeds.js';

/**
 * One image the page actually renders at this viewport: where it sits (the
 * rounded box, in CSS pixels) plus a normalized source identity. The pair is
 * the stable key — the copy hosts media under its own URLs, so the basename
 * is the only identity that survives localization, and the box is what makes
 * a loss nameable ("the slideshow at the top is gone", not "an image went
 * missing somewhere").
 */
export interface RenderedImage {
	transparent?: boolean;
	key: string;
	/** Semantic ancestor role/label and image label; never a sibling index or geometry. */
	role?: string;
	/** False when the visible image has not decoded; an occupied box is not proof of real media. */
	decoded?: boolean;
	/** Intersects the observation viewport; absent in older evidence. */
	inViewport?: boolean;
	/** Size of the viewport a fixed image is placed in; absent when it scrolls with the page. */
	fixedViewport?: { width: number; height: number };
	x: number;
	y: number;
	width: number;
	height: number;
	/**
	 * Perceptual hash of the rendered pixels (8x8 mean-threshold), when the
	 * bytes could be fetched and decoded. URLs are not always identity: a CDN
	 * can serve one asset under several basenames across pages and device
	 * variants, and localization preserves whichever name it saw, so the key
	 * can drift while the picture stays the same.
	 */
	contentHash?: string | null;
	/** SHA-256 of the fetched resource bytes; stable across animation frames. */
	assetHash?: string | null;
	/** Reading the file timed out, so its identity is unknown rather than different. */
	unread?: true;
	/**
	 * Perceptual hash of only the part of the file this image paints. A copy
	 * that crops an original in CSS paints what the source painted from a file
	 * the server had already cropped, though the two files hash far apart.
	 * Absent in older evidence.
	 */
	paintedHash?: string;
	/**
	 * What the image shows inside the file's plain margin, and where that is
	 * painted relative to this image's box. A server pads or trims the margin
	 * per rendition, so the file and painted hashes of one product shot can
	 * differ while the page looks the same. Absent for a picture that fills its
	 * file, and in older evidence.
	 */
	subject?: RenderedSubject;
	/**
	 * Other normalized filenames this element declared as renditions of the
	 * same asset (its srcset candidates). The file that loaded can change with
	 * viewport width while the asset does not; the loaded basename is the
	 * rendition, not the identity.
	 */
	renditions?: string[];
	/**
	 * Normalized source filenames the export saved as this one file, because
	 * their bytes were equal. Only the copy can have them.
	 */
	mergedNames?: string[];
	/** Destination of the enclosing link. Absent when unlinked and in older evidence. */
	link?: string;
}

/** The inline SVG of one WordPress Social Icons link. */
export interface SocialIcon {
	link: string;
	x: number;
	y: number;
	width: number;
	height: number;
	transparent?: boolean;
}

export interface RenderedSubject {
	/** Perceptual hash of the subject alone. */
	hash: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Computed typography for one visible text run. The text key survives DOM
 * wrapper changes while the measured values describe what the browser drew. */
export interface RenderedTextStyle {
	key: string;
	fontFamily: string;
	fontWeight: string;
	fontSize: number;
	lineHeight: number;
	letterSpacing: number;
	/** Canvas advance in CSS pixels using the computed font. Detects fallback
	 * rendering when CSS still names a face that did not load. */
	advance: number;
	loaded: boolean;
	/** This document's FontFaceSet check of the primary family for this run.
	 * Absent in older frozen evidence; never infer it from the full stack. */
	primaryLoaded?: boolean;
	/** Document coordinates of the run's first painted line box. Absent in
	 * older frozen evidence. */
	top?: number;
	left?: number;
}

export interface LayoutObservation {
	/** Viewport width the observation was taken at. */
	viewport: number;
	title: string;
	/** Visible text length after collapsing whitespace. */
	textChars: number;
	/** Visible text drawn with CSS `content`. Absent in older evidence. */
	drawnTextChars?: number;
	/** Widest visible image, in CSS pixels. Null when none. */
	widestImage: number | null;
	/** Width including parked artwork. Absent before opacity was recorded. */
	layoutWidestImage?: number | null;
	/** Images rendering with real layout space at this viewport. Tracking
	 *  pixels and hidden decorations are excluded by the observer. */
	images: RenderedImage[];
	/** WordPress Social Icons drawn on this page. Absent in older evidence. */
	socialIcons?: SocialIcon[];
	/** Visible buttons that open the site menu. Absent in older evidence. */
	menuButtons?: Array< { x: number; y: number; width: number; height: number } >;
	/** Visible frames in the page's flow, e.g. a map or a video player. Absent in older evidence. */
	embeds?: VisibleEmbed[];
	/** Visible content a capture can put in place of a platform's frame. Absent in older evidence. */
	embedStandIns?: EmbedStandIn[];
	/** Painted boxes of elements with CSS background images. Absent in older
	 *  frozen evidence. */
	backgrounds?: Array< { x: number; y: number; width: number; height: number; transparent?: boolean } >;
	/** Representative visible text runs and their computed rendering. */
	typography?: RenderedTextStyle[];
	/** Finite CSS animation names played or still held by elements on the measured page. */
	animations?: string[];
	/** Finite CSS animations that appeared, advanced, or changed play state
	 * during a controlled scroll probe. */
	responsiveAnimations?: string[];
	/** Source-observed viewport entrances: target text, property, timing and keyframes. */
	entranceTransitions?: string[];
	/** Visible portable lifecycle bindings whose source/replay proof is unavailable. */
	entranceLosses?: string[];
	/** Lost bindings still paused in their pending pose: the entrance never played. */
	entranceUnrevealed?: string[];
	/** documentElement.scrollWidth. */
	docWidth: number;
	/** documentElement.scrollHeight. Absent in older frozen evidence. */
	docHeight?: number;
	/** True when the document rendered in quirks mode (no doctype). */
	quirks?: boolean;
	/** True when the document is wider than the viewport. */
	overflow: boolean;
	/** Hosts the page requested that are not the local copy. */
	externalHosts: string[];
	/** Hosts of cross-origin <iframe> documents the page embeds. Absent in older evidence. */
	embeddedFrames?: string[];
	/** Same-page hash targets found on this document. */
	hashTargets: HashTarget[];
	/** Ids of the tab panels a tab on this document controls. Absent in older evidence. */
	tabPanels?: string[];
	/** Bounded candidate-local HTTP outcomes. Empty on the source. */
	internalRoutes: InternalRouteOutcome[];
	/** Click-to-open dialogs/menus observed on this document. */
	dialogs: DialogProbe[];
	/**
	 * Takeover modals and consent banners dismissed before this page was
	 * measured, the same way capture dismisses them before it serializes. Pure
	 * evidence: nothing here is scored, it is what lets a reader tell a banner
	 * the two sides disagree about from content the copy lost.
	 */
	dismissedOverlays?: DismissedOverlay[];
}

/** A visible `<iframe>`. `host` is absent when the page itself serves the frame's document. */
export interface VisibleEmbed { x: number; y: number; width: number; height: number; host?: string }
export interface EmbedStandIn { x: number; y: number; width: number; height: number; kind: string }

export interface DialogProbe {
	label: string;
	opened: boolean;
}

export interface HashTarget {
	fragment: string;
	resolved: boolean;
	/** Elements this fragment matches. More than one and the browser silently
	 *  picks the first, which is how a per-device copy sends a mobile anchor to
	 *  the hidden desktop section. */
	targets: number;
	/** Whether any link to this fragment is rendered (has a box, not hidden).
	 *  Missing on older stored observations, which count as rendered. */
	rendered?: boolean;
	/** Whether every link to this fragment is a tab (`role="tab"`). Missing on
	 *  older stored observations, which cannot tell. */
	tab?: boolean;
}

export interface ViewportScore {
	viewport: number;
	pass: boolean;
	failures: string[];
	notes: string[];
	source: LayoutObservation;
	liberated: LayoutObservation;
}

/** Image width may drift by a pixel of rounding; more than this is a freeze. */
export const IMAGE_TOLERANCE_PX = 2;
export const IMAGE_SIZE_TOLERANCE_PX = 4;

/**
 * The copy may render this many fewer images than the source at a single
 * viewport without failing. One is the largest drift still explained by
 * known-benign causes: a carousel parked on a different slide between the two
 * observations, or a single below-the-fold image only the live source
 * hydrated with an intrinsic size inside the settle window. Real losses
 * arrive in sets — the empty-slideshow regression dropped every slide (three
 * or more) at once at every width — so more than one missing image at the
 * same viewport is treated as content loss, not noise.
 */
export const MISSING_IMAGE_TOLERANCE = 1;

/**
 * Stable identity for one rendered image, built to survive localization.
 *
 * The identity has to hold across three renamings, because the source URL and
 * the copy's URL are never the same string:
 *
 * - **Directory.** The copy re-hosts media under its own path, so only the
 *   basename can contribute.
 * - **Extension.** Capture negotiates image formats, so a source `.png` is
 *   commonly served from the copy as `.avif`. Format is not identity.
 * - **Separators and suffixes.** The copy's filename is the exporter's
 *   `sanitizeMediaFilename` of the source basename: percent-decoded, with
 *   spaces and punctuation (`~`, parentheses) folded to hyphens. WordPress
 *   and our own collision handling also append numeric and generated-size
 *   suffixes. An image service can name the size in the last segment
 *   (`photo=w1400`), and capture downloads the original (`photo=s0`).
 *
 * So `…~mv2.png` on wixstatic and `…-mv2-2.avif` in the copy are one image,
 * as are `hero.jpg`, `hero-2.jpg`, `hero-1024x576.jpg` and `hero-scaled.jpg`.
 * Inline and runtime-minted payloads collapse to a stable token because their
 * URLs are not a comparable identity.
 */
export function normalizeImageKey( src: string ): string {
	if ( ! src ) return '';
	if ( src.startsWith( 'data:' ) ) return `data:${ src.slice( 5 ).split( ';' )[ 0 ] ?? '' }`;
	if ( src.startsWith( 'blob:' ) ) return 'blob:';
	const path = src.split( /[?#]/ )[ 0 ] ?? '';
	const segments = path.split( '/' );
	let name = segments.at( -1 ) ?? '';
	// Some image services append crop/resize path segments after the original
	// filename. Those transform parameters can change across renditions and
	// after localization; the earlier image filename still names the picture.
	for ( let index = segments.length - 2; index >= 0; index-- ) {
		const segment = segments[ index ];
		if ( ! segment || ! /\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test( segment ) ) continue;
		if ( segments.slice( index + 1 ).some( ( suffix ) => /[:=]|%3[ad]/i.test( suffix ) ) ) {
			name = segment;
			break;
		}
	}
	const slugged = sanitizeMediaFilename( name ).toLowerCase();
	const stem = slugged.replace( /\.[a-z0-9]+$/, '' );
	const stripped = stem.replace( /-(?:\d+x\d+|scaled|\d+|[swh](?:0|\d{2,4}))$/, '' );
	return stripped || stem || slugged;
}

interface ImagePair {
	source: RenderedImage;
	candidate: RenderedImage;
}

/**
 * Filenames that name this rendered asset: the file that loaded, plus any
 * other rendition the element declared. A shared placeholder is not an
 * identity — indexing every image under one data URL would pair unrelated
 * pictures.
 */
function identityKeys( image: RenderedImage ): string[] {
	const keys: string[] = [];
	const add = ( key: string | undefined, declared: boolean ) => {
		if ( key === undefined || keys.includes( key ) ) return;
		// A shared placeholder is not an asset. The loaded key, even when empty,
		// stays so keyless images still group the way they did before.
		if ( declared && ( ! key || key.startsWith( 'data:' ) || key.startsWith( 'blob:' ) ) ) return;
		keys.push( key );
	};
	add( image.key, false );
	for ( const key of image.renditions ?? [] ) add( key, true );
	return keys;
}

/**
 * Pair each source image with the copy image that renders the same picture.
 *
 * Resource, perceptual, and URL identities cover different evidence:
 *
 * - **Bytes.** The exact resource digest survives renaming and animation phase.
 * - **Content.** The perceptual hash survives re-encoding, but it is only
 *   present when both sides' bytes could be fetched and decoded.
 * - **URL key.** `normalizeImageKey` folds basenames, but a CDN can serve one
 *   asset under several names across pages and device variants, so the key
 *   can drift while the picture stays the same.
 *
 * Exact bytes precede perceptual content. Next, a picture with a plain margin
 * pairs by its subject. The URL key covers
 * whatever the hashes missed. Last, a perceptual hash a few bits away pairs
 * a renamed rendition at another resolution, only when each side is the
 * other's clearly nearest picture; the hash of the painted part then does the
 * same for a rendition with another crop. A srcset candidate is the same asset under
 * another filename: the loaded file can change with viewport width while the
 * element still declares both renditions. Within a tier, unique structural
 * roles take precedence. Remaining occurrences pair in document order, except
 * when the URL key has surplus copy occurrences: then a unique size match is
 * required to choose among candidates. Position never chooses a partner.
 * A copy image is consumed by at most one pair; surplus source images are missing.
 */
export function matchRenderedImages( source: RenderedImage[], copy: RenderedImage[] ): ImagePair[] {
	const pairs: ImagePair[] = [];
	const paired = new Set< RenderedImage >();

	const correspondingIn = ( group: RenderedImage[], image: RenderedImage, identity: 'assetHash' | 'contentHash' | 'key' = 'key' ): RenderedImage | null => {
		if ( group.length === 0 ) return null;
		const sameIdentity = ( other: RenderedImage ) => identity !== 'key'
			? image[ identity ] === other[ identity ]
			: identityKeys( image ).some( key => identityKeys( other ).includes( key ) );
		const sourceOccurrences = source.filter( sameIdentity );
		const copyOccurrences = copy.filter( sameIdentity );
		if ( sourceOccurrences.length > 1 || copyOccurrences.length > 1 ) {
			const uniqueRole = ( role: string | undefined ) => !! role &&
				sourceOccurrences.filter( other => other.role === role ).length === 1 &&
				copyOccurrences.filter( other => other.role === role ).length === 1;
			const hasUniqueRole = uniqueRole( image.role );
			// Reserve unique-role partners so an earlier unlabelled occurrence
			// cannot consume a later role's match.
			if ( identity === 'key' && ! hasUniqueRole && copyOccurrences.length > sourceOccurrences.length ) {
				const eligible = group.filter( candidate => ! uniqueRole( candidate.role ) );
				if ( eligible.length <= 1 ) return eligible[0] ?? null;
				// Agreement on both dimensions also checks shape within rounding.
				// Leave ties and unrelated sizes for ambiguousRenderedImages to report.
				const matchingSize = eligible.filter( candidate =>
					Math.abs( candidate.width - image.width ) <= IMAGE_SIZE_TOLERANCE_PX &&
					Math.abs( candidate.height - image.height ) <= IMAGE_SIZE_TOLERANCE_PX );
				return matchingSize.length === 1 ? matchingSize[0]! : null;
			}
			const index = hasUniqueRole
				? group.findIndex( candidate => candidate.role === image.role )
				: group.findIndex( candidate => ! uniqueRole( candidate.role ) );
			return index < 0 ? null : group.splice( index, 1 )[0]!;
		}
		return group.shift()!;
	};

	const pairNearest = ( identity: PerceptualIdentity ) => {
		const unpairedSource = () => source.filter( image => ! pairs.some( pair => pair.source === image ) );
		const unpairedCopy = () => copy.filter( image => ! paired.has( image ) );
		for ( const image of unpairedSource() ) {
			const candidate = nearestPicture( image, unpairedCopy(), identity );
			const back = candidate && nearestPicture( candidate, unpairedSource(), identity );
			if ( ! back || perceptualIdentity( back, identity ) !== perceptualIdentity( image, identity ) ) continue;
			if ( subjectsDiffer( image, candidate ) ) continue;
			paired.add( candidate );
			pairs.push( { source: image, candidate } );
		}
	};

	// One photo shown large and as a thumbnail can ship as two renditions, so
	// equal bytes may belong to the other occurrence. A role that names one
	// occurrence on each side outranks them.
	const samePicture = ( group: RenderedImage[], image: RenderedImage ) => group.filter( other => other.role === image.role && identityKeys( image ).some( key => key && identityKeys( other ).includes( key ) ) );
	const partnerByRole = ( image: RenderedImage ): RenderedImage | undefined => {
		const partners = image.role ? samePicture( copy, image ) : [];
		return partners.length === 1 && samePicture( source, image ).length === 1 ? partners[ 0 ] : undefined;
	};

	// Exact bytes precede perceptual identity, which can collide or vary with a
	// decoded animation frame. Repeated resources use roles, then document order.
	for ( const identity of [ 'assetHash', 'contentHash' ] as const ) {
		// Subjects precede whole-file hashes, which plain margins make collide, and
		// names: a store can show a file named after one product on another's card,
		// and a copy that names files by product reuses that very name.
		if ( identity === 'contentHash' ) pairNearest( 'subject' );
		const byHash = new Map< string, RenderedImage[] >();
		for ( const image of copy ) {
			const hash = image[ identity ];
			if ( ! hash || paired.has( image ) ) continue;
			const group = byHash.get( hash ) ?? [];
			group.push( image );
			byHash.set( hash, group );
		}
		for ( const image of source ) {
			const hash = image[ identity ];
			if ( ! hash || pairs.some( pair => pair.source === image ) ) continue;
			const partner = partnerByRole( image );
			if ( partner && partner[ identity ] !== hash ) continue;
			const group = ( byHash.get( hash ) ?? [] ).filter( other => ! paired.has( other ) && ( identity === 'assetHash' || ! subjectsDiffer( image, other ) ) );
			const candidate = correspondingIn( group, image, identity );
			if ( ! candidate ) continue;
			paired.add( candidate );
			pairs.push( { source: image, candidate } );
		}
	}

	// Tier 2: same folded basename, or another rendition this element declared,
	// for images whose bytes could not be read or whose renditions hashed apart.
	const available = new Map< string, RenderedImage[] >();
	for ( const image of copy ) {
		if ( paired.has( image ) ) continue;
		for ( const key of identityKeys( image ) ) {
			const group = available.get( key ) ?? [];
			group.push( image );
			available.set( key, group );
		}
	}
	for ( const image of source ) {
		if ( pairs.some( ( pair ) => pair.source === image ) ) continue;
		const seen = new Set< RenderedImage >();
		const candidates: RenderedImage[] = [];
		for ( const key of identityKeys( image ) ) {
			for ( const candidate of available.get( key ) ?? [] ) {
				if ( seen.has( candidate ) ) continue;
				seen.add( candidate );
				candidates.push( candidate );
			}
		}
		// Rendition-key traversal order is not document order.
		candidates.sort( ( left, right ) => copy.indexOf( left ) - copy.indexOf( right ) );
		const candidate = correspondingIn( candidates, image );
		if ( ! candidate ) continue;
		paired.add( candidate );
		for ( const group of available.values() ) {
			const index = group.indexOf( candidate );
			if ( index >= 0 ) group.splice( index, 1 );
		}
		pairs.push( { source: image, candidate } );
	}

	// The export keeps one file for uploads with equal bytes, under one of their
	// names. The capture receipt records the others. Only images no name of their
	// own paired get here, so a merged name never outranks a real one.
	for ( const image of source ) {
		if ( ! image.key || pairs.some( pair => pair.source === image ) ) continue;
		const candidates = copy.filter( other => ! paired.has( other ) && other.mergedNames?.includes( image.key ) );
		const candidate = candidates.find( other =>
			Math.abs( other.width - image.width ) <= IMAGE_SIZE_TOLERANCE_PX &&
			Math.abs( other.height - image.height ) <= IMAGE_SIZE_TOLERANCE_PX ) ?? candidates[ 0 ];
		if ( ! candidate ) continue;
		paired.add( candidate );
		pairs.push( { source: image, candidate } );
	}

	// Tier 3: perceptual proximity. A renamed file at another resolution (the
	// original where the source loaded a rendition) shares neither bytes nor a
	// key, and resampling it to 8x8 can flip a near-mean bit. Pair it only when
	// the picture on each side is the other's clearly nearest one.
	pairNearest( 'contentHash' );
	pairNearest( 'paintedHash' );

	return pairs;
}

type PerceptualIdentity = 'contentHash' | 'paintedHash' | 'subject';

function perceptualIdentity( image: RenderedImage, identity: PerceptualIdentity ): string | null | undefined {
	return identity === 'subject' ? image.subject?.hash : image[ identity ];
}

/** Whether both images have a subject and it is another picture. Margins make unlike files hash alike. */
function subjectsDiffer( source: RenderedImage, copy: RenderedImage ): boolean {
	return !! source.subject && !! copy.subject && contentHashDistance( source.subject.hash, copy.subject.hash ) > NEAR_CONTENT_HASH_BITS;
}

/** Share of the image box the subject's edges may differ by between renditions. */
const SUBJECT_PLACEMENT_TOLERANCE = 0.05;

/**
 * Whether one picture is drawn larger, smaller or elsewhere in its box: a file
 * with another margin does that while both boxes agree. Compared as shares of
 * each box; the boxes themselves are compared separately.
 */
export function subjectDrawnElsewhere( source: RenderedImage, copy: RenderedImage ): boolean {
	const left = source.subject, right = copy.subject;
	if ( ! left || ! right || subjectsDiffer( source, copy ) ) return false;
	const far = ( a: number, size: number, b: number, otherSize: number ) =>
		Math.abs( a / size - b / otherSize ) > Math.max( SUBJECT_PLACEMENT_TOLERANCE, IMAGE_SIZE_TOLERANCE_PX / size );
	return far( left.x, source.width, right.x, copy.width ) || far( left.x + left.width, source.width, right.x + right.width, copy.width ) ||
		far( left.y, source.height, right.y, copy.height ) || far( left.y + left.height, source.height, right.y + right.height, copy.height );
}

/**
 * Image pairs, then the linked source images an importer redrew as WordPress
 * Social Icons, then the source images with no counterpart at all. Images match
 * as a multiset: a page using one file twice must render it twice, and extra
 * copy images are not reported.
 *
 * A redrawn icon shares no file or pixels with its image, so it is identified by
 * link destination, box size and visibility. Each icon stands for one image, the
 * nearest one taken first, and icons the source already drew are spoken for.
 */
export function matchImagesAndIcons( source: LayoutObservation, copy: LayoutObservation ) {
	const pairs = matchRenderedImages( source.images, copy.images );
	const paired = new Set( pairs.map( pair => pair.source ) );
	const unused = [ ...copy.socialIcons ?? [] ];
	const takeIcon = ( image: Omit< SocialIcon, 'link' > & { link?: string } ): SocialIcon | undefined => {
		const distance = ( icon: SocialIcon ) => Math.hypot( icon.x - image.x, icon.y - image.y );
		const [ nearest ] = unused.filter( icon => icon.link === image.link && ! icon.transparent === ! image.transparent &&
			Math.abs( icon.width - image.width ) <= IMAGE_SIZE_TOLERANCE_PX &&
			Math.abs( icon.height - image.height ) <= IMAGE_SIZE_TOLERANCE_PX )
			.sort( ( left, right ) => distance( left ) - distance( right ) );
		if ( nearest ) unused.splice( unused.indexOf( nearest ), 1 );
		return nearest;
	};
	for ( const icon of source.socialIcons ?? [] ) takeIcon( icon );
	const iconPairs: Array< { source: RenderedImage; candidate: SocialIcon } > = [];
	const missing: RenderedImage[] = [];
	for ( const image of source.images ) {
		if ( paired.has( image ) ) continue;
		const candidate = takeIcon( image );
		if ( candidate ) iconPairs.push( { source: image, candidate } );
		else missing.push( image );
	}
	return { pairs, iconPairs, missing };
}

/** Bits a perceptual hash may differ by and still name the same picture. */
const NEAR_CONTENT_HASH_BITS = 4;
/** How much farther the next other picture must be than the nearest one. */
const NEAR_CONTENT_HASH_SEPARATION = 3;

function contentHashDistance( left: string | null | undefined, right: string | null | undefined ): number {
	if ( ! left || ! right || left.length !== right.length || ! /^[0-9a-f]+$/i.test( left + right ) ) return Infinity;
	let bits = 0;
	for ( let index = 0; index < left.length; index++ ) {
		let difference = parseInt( left[ index ]!, 16 ) ^ parseInt( right[ index ]!, 16 );
		for ( ; difference; difference &= difference - 1 ) bits++;
	}
	return bits;
}

/**
 * The first image (document order) of the picture perceptually nearest to
 * `image`, when it is within NEAR_CONTENT_HASH_BITS and every other picture is
 * at least NEAR_CONTENT_HASH_SEPARATION times as far. Images with one hash are
 * one picture. An exact content hash is left to the exact tier's decision; a
 * painted hash has no exact tier.
 */
function nearestPicture( image: RenderedImage, group: RenderedImage[], identity: PerceptualIdentity ): RenderedImage | null {
	const distances = group.map( other => contentHashDistance( perceptualIdentity( image, identity ), perceptualIdentity( other, identity ) ) );
	const nearest = Math.min( ...distances );
	if ( ( nearest === 0 && identity === 'contentHash' ) || nearest > NEAR_CONTENT_HASH_BITS ) return null;
	const match = group[ distances.indexOf( nearest ) ]!;
	const rival = Math.min( ...group.map( ( other, index ) => perceptualIdentity( other, identity ) === perceptualIdentity( match, identity ) ? Infinity : distances[ index ]! ) );
	return rival >= Math.max( 1, nearest ) * NEAR_CONTENT_HASH_SEPARATION ? match : null;
}

export function ambiguousRenderedImages( source: RenderedImage[], copy: RenderedImage[] ): RenderedImage[] {
	const pairs = matchRenderedImages( source, copy );
	const paired = new Set( pairs.map( pair => pair.source ) );
	const consumed = new Set( pairs.map( pair => pair.candidate ) );
	// Exhausted identities are missing occurrences, not ambiguous correspondence.
	return source.filter( image => ! paired.has( image ) && copy.some( candidate => ! consumed.has( candidate ) && (
		( !! image.assetHash && image.assetHash === candidate.assetHash ) ||
		( !! image.contentHash && image.contentHash === candidate.contentHash ) || identityKeys( image ).some( key => identityKeys( candidate ).includes( key ) ) ) ) );
}

/**
 * Older references cannot distinguish parked artwork from painted boxes.
 * Compare like with like, keeping the full inventory for content loss.
 */
export function imageGeometry( observation: LayoutObservation, other: LayoutObservation ) {
	if ( observation.layoutWidestImage === undefined || other.layoutWidestImage === undefined ) {
		return { widestImage: observation.layoutWidestImage ?? observation.widestImage, images: observation.images, backgrounds: observation.backgrounds };
	}
	return {
		widestImage: observation.widestImage,
		images: observation.images.filter( image => ! image.transparent ),
		backgrounds: observation.backgrounds?.filter( box => ! box.transparent ),
	};
}

/**
 * How many image files went unread, when those alone could account for the
 * images reported missing; otherwise 0. An unread copy image may be any missing
 * one, and an unread source image may be any copy image left over. Losses beyond
 * what these can pair are real, so they still fail.
 */
export function missingOnlyUnread( source: LayoutObservation, copy: LayoutObservation ): number {
	const { pairs, iconPairs, missing } = matchImagesAndIcons( source, copy );
	const tolerance = iconPairs.length ? 0 : MISSING_IMAGE_TOLERANCE;
	if ( missing.length <= tolerance ) return 0;
	const paired = new Set( pairs.map( pair => pair.candidate ) );
	const extra = copy.images.filter( image => ! paired.has( image ) );
	const unreadMissing = missing.filter( image => image.unread ).length;
	const unreadExtra = extra.filter( image => image.unread ).length;
	const pairedWithRead = Math.min( unreadMissing, extra.length - unreadExtra );
	const explained = pairedWithRead + Math.min( missing.length - pairedWithRead, unreadExtra );
	return missing.length - explained <= tolerance ? unreadMissing + unreadExtra : 0;
}

export function scoreViewport(
	source: LayoutObservation,
	liberated: LayoutObservation
): ViewportScore {
	if ( source.viewport !== liberated.viewport ) {
		throw new Error(
			`Cannot score mismatched viewports: source ${ source.viewport } vs liberated ${ liberated.viewport }`
		);
	}

	const failures: string[] = [];
	const notes: string[] = [];

	// A source document without a title gives the copy nothing to match: the
	// destination may derive one (WordPress shows "About - Site"), and that is
	// a note, not drift. A non-empty source title is still compared strictly.
	if ( source.title.trim() === '' ) {
		if ( liberated.title.trim() !== '' ) {
			notes.push( `title "${ liberated.title }" present where source has none (not a failure)` );
		}
	} else if ( source.title !== liberated.title ) {
		failures.push( `title "${ liberated.title }" !== source "${ source.title }"` );
	}
	// Text reads the same whether the page holds it or a stylesheet draws it.
	const drawn = source.drawnTextChars !== undefined && liberated.drawnTextChars !== undefined;
	const [ sourceChars, liberatedChars ] = [ source, liberated ].map( side => side.textChars + ( drawn ? side.drawnTextChars! : 0 ) );
	if ( sourceChars !== liberatedChars ) {
		failures.push( `text ${ liberatedChars } chars !== source ${ sourceChars }` );
	}

	const sourceWidth = imageGeometry( source, liberated ).widestImage;
	const { pairs, iconPairs, missing: missingImages } = matchImagesAndIcons( source, liberated );
	// A paired icon is its image within the size tolerance, so it counts at that image's width.
	const iconWidths = iconPairs.filter( pair => ! pair.source.transparent ).map( pair => pair.source.width );
	const paintedWidth = imageGeometry( liberated, source ).widestImage;
	const copyWidth = iconWidths.length ? Math.max( paintedWidth ?? 0, ...iconWidths ) : paintedWidth;
	if ( sourceWidth === null && copyWidth === null ) {
		notes.push( 'no images' );
	} else if ( sourceWidth === null || copyWidth === null ) {
		failures.push(
			`widest image ${ copyWidth ?? 'none' } !== source ${ sourceWidth ?? 'none' }`
		);
	} else if ( Math.abs( copyWidth - sourceWidth ) > IMAGE_TOLERANCE_PX ) {
		failures.push(
			`widest image ${ copyWidth }px !== source ${ sourceWidth }px (Δ${
				copyWidth - sourceWidth
			})`
		);
	}

	// The empty-slideshow gate: the widest image can survive (a header banner
	// covers it) while an entire slideshow below it renders nothing. Counting
	// what each side actually renders is the only way that regression fails.
	// Icon pairs clear this check only by accounting for every loss: one icon of a
	// redrawn set that is gone is not the carousel drift the tolerance is for.
	if ( missingImages.length > ( iconPairs.length ? 0 : MISSING_IMAGE_TOLERANCE ) ) {
		failures.push(
			`images ${ missingImages.length } of ${ source.images.length } missing: ${ missingImages
				.slice( 0, 3 )
				.map(
					( image ) =>
						`${ image.key } ${ image.width }x${ image.height } at (${ image.x },${ image.y })`
				)
				.join( '; ' ) }`
		);
	} else if ( missingImages.length > 0 ) {
		notes.push( `images ${ missingImages.length } missing within tolerance` );
	}
	if ( liberated.images.length > pairs.length ) {
		notes.push( `images ${ liberated.images.length - pairs.length } extra in copy (not a failure)` );
	}
	// Readiness is relative to source evidence, not a demand that the copy
	// repair an equally undecoded source image. Unknown legacy decode state
	// is not evidence for an exemption.
	const equallyUndecoded = new Set( pairs
		.filter( pair => pair.source.decoded === false && pair.candidate.decoded === false )
		.map( pair => pair.candidate ) );
	const undecoded = liberated.images.filter( image => image.decoded === false && image.inViewport !== false && ! equallyUndecoded.has( image ) );
	if ( undecoded.length ) failures.push( `images ${ undecoded.length } visible image(s) pending or failed decoding` );

	if ( liberated.overflow && ! source.overflow ) {
		failures.push( `horizontal overflow at ${ liberated.docWidth }px in a ${ liberated.viewport }px viewport` );
	}

	// An embed the source carries too (the same map or video provider) is
	// faithful, not an unlocalized dependency of the copy.
	const sourceFrames = new Set( source.embeddedFrames ?? [] );
	// So is a frame the copy shows in place of the source's own: a capture can
	// point a map that only works on its platform at the map provider itself.
	const standsFor = new Set( pairEmbeds( source, liberated ).pairs.map( ( [ , copy ] ) => copy.host ) );
	const externalHosts = liberated.externalHosts.filter( host => ! ( ( sourceFrames.has( host ) || standsFor.has( host ) ) && liberated.embeddedFrames?.includes( host ) ) );
	if ( externalHosts.length > 0 ) {
		failures.push(
			`copy requested ${ externalHosts.length } external host(s): ${ externalHosts
				.slice( 0, 3 )
				.join( ', ' ) }`
		);
	}

	// An unresolved copy anchor fails only when the copy does worse than the
	// source: a fragment the source resolves is lost, or the copy renders a
	// dead link the source does not also carry unresolved.
	const copyResolved = new Set(
		liberated.hashTargets.filter( ( target ) => target.resolved ).map( ( target ) => target.fragment )
	);
	// A tab selects its panel; it need not be a link. A source tab link is kept
	// when the copy has any tab for the same panel.
	const copyTabPanels = new Set( liberated.tabPanels ?? [] );
	const sourceUnresolved = new Set(
		source.hashTargets.filter( ( target ) => ! target.resolved ).map( ( target ) => target.fragment )
	);
	const lost = source.hashTargets
		.filter( ( target ) => target.resolved && ! copyResolved.has( target.fragment ) )
		.filter( ( target ) => target.tab === false || ! copyTabPanels.has( target.fragment ) )
		.map( ( target ) => target.fragment );
	const introduced = liberated.hashTargets
		.filter(
			( target ) =>
				! target.resolved &&
				target.rendered !== false &&
				! sourceUnresolved.has( target.fragment ) &&
				! lost.includes( target.fragment )
		)
		.map( ( target ) => target.fragment );
	const missing = [ ...lost, ...introduced ];
	if ( missing.length > 0 ) {
		failures.push(
			`nav ${ missing.length } same-page anchor(s) missing: #${ missing.slice( 0, 3 ).join( ' #' ) }`
		);
	}

	// Resolving is not the same as resolving correctly. A fragment that matches
	// more elements in the copy than in the source lands somewhere the source
	// never sent it, and `getElementById` reports that as a success.
	const sourceTargets = new Map(
		source.hashTargets.map( ( target ) => [ target.fragment, target.targets ] )
	);
	const ambiguous = liberated.hashTargets
		.filter( ( target ) => target.targets > Math.max( 1, sourceTargets.get( target.fragment ) ?? 1 ) )
		.map( ( target ) => target.fragment );
	if ( ambiguous.length > 0 ) {
		failures.push(
			`nav ${ ambiguous.length } same-page anchor(s) match more than one target: #${ ambiguous
				.slice( 0, 3 )
				.join( ' #' ) }`
		);
	}

	const failedRoutes = liberated.internalRoutes.filter( route => route.outcome !== 'reachable' );
	if ( failedRoutes.length > 0 ) {
		failures.push(
			`nav ${ failedRoutes.length } internal link(s) unsuccessful: ${ failedRoutes
				.slice( 0, 3 )
				.map( route => `${ route.path } (${ route.status === null ? 'no HTTP response' : `HTTP ${ route.status }` }; ${ route.outcome })` )
				.join( ', ' ) }`
		);
	}

	const copyOpened = ( liberated.dialogs ?? [] )
		.filter( ( dialog ) => dialog.opened )
		.map( ( dialog ) => dialog.label.toLowerCase() );
	const dead = ( source.dialogs ?? [] )
		.filter( ( dialog ) => {
			if ( ! dialog.opened ) return false;
			const label = dialog.label.toLowerCase();
			return ! copyOpened.some( ( opened ) => opened === label || opened.includes( label ) || label.includes( opened ) );
		} )
		.map( ( dialog ) => dialog.label );
	if ( dead.length > 0 ) {
		failures.push( `interactivity ${ dead.length } dialog(s) dead: ${ dead.slice( 0, 3 ).join( ', ' ) }` );
	}

	return {
		viewport: source.viewport,
		pass: failures.length === 0,
		failures,
		notes,
		source,
		liberated,
	};
}

export function scoreReport( scores: ViewportScore[] ): { pass: boolean; failed: number; passed: number } {
	const failed = scores.filter( ( score ) => ! score.pass ).length;
	return { pass: failed === 0, failed, passed: scores.length - failed };
}
