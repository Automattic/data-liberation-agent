import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cssUrlTokens } from './css-url-escapes.js';
import { IntegrityError } from './failure-class.js';
import { sameMediaAspectRatio } from './media-aspect-ratio.js';
import { MAX_PORTABLE_MEDIA_BYTES, MAX_PORTABLE_MEDIA_DIMENSION, MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES, responsiveCoverageRendition } from './portable-media-limits.js';

/**
 * Portable media selection plan. One pass records which known reference strings
 * occur in retained pages, then each family resolves eligibility, homepage
 * priority, byte budget, and content-hash dedupe once. When the budget cannot
 * hold every selection, each crop that pages reference reserves one rendition
 * before any upgrade spends bytes. The media stage localizes
 * those decisions in original family order and does not reread staged HTML.
 *
 * The plan releases each page after its one reference pass, and owns the
 * existing rendition limits.
 */

export interface PortableMediaCandidate {
	imageAsset?: import('./image-assets.js').AssetRecord;
	sourceUrl: string;
	localPath: string;
	references: string[];
	exactReferences: string[];
	bytes: number;
	dimension: number;
	/** Largest observed rendered edge, when capture has geometry for this family. */
	renderedDimension?: number;
	/** Widest 1x responsive image box in which the source selected this URL. */
	drawnWidth?: number;
	/** Gallery frame assets may use the existing larger responsive-image byte bound. */
	galleryFrame?: boolean;
	/** Same-crop captured resize retained only for aggregate-budget fallback. */
	budgetFallback?: boolean;
}

export interface PortableMediaReferenceIndex {
	/** Probe strings searched by the reference pass. */
	indexed: Set< string >;
	/** Probe strings found in at least one scanned page. */
	matched: Set< string >;
}

export interface PortableMediaFamilyInput {
	family: string;
	candidates: PortableMediaCandidate[];
	/** Reserved before homepage and other families (a catalog row's primary image). */
	reserved?: boolean;
}

export type PortableMediaFamilyOutcome = 'limit-excluded' | 'budget-excluded' | 'selected';

export interface PortableMediaFamilyDecision {
	family: string;
	candidates: PortableMediaCandidate[];
	/** All bounded renditions, in preferred dimension order. Budget ties use the first entry. */
	eligible: PortableMediaCandidate[];
	/** Eligible candidates admitted by budget and content-hash dedupe, in eligible order. */
	admitted: Array< { candidate: PortableMediaCandidate; contentHash: string } >;
	homepagePriority: boolean;
	outcome: PortableMediaFamilyOutcome;
}

export interface PortableMediaPlan {
	/** Input family order, one decision per family. */
	families: PortableMediaFamilyDecision[];
	selectedBytes: number;
}

export function containsMediaReference( content: string, reference: string ): boolean {
	const candidates = [ reference ];
	if ( reference.includes( '&' ) ) candidates.push( reference.replace( /&/g, '&amp;' ) );
	for ( const candidate of candidates ) {
		let offset = content.indexOf( candidate );
		if ( offset === -1 ) continue;
		const hasQuery = Boolean( new URL( reference, 'https://example.com' ).search );
		while ( offset !== -1 ) {
			const end = offset + candidate.length;
			if (
				hasQuery ||
				( ! content.startsWith( '?', end ) && ! content.startsWith( '&amp;', end ) )
			) {
				return true;
			}
			offset = content.indexOf( candidate, offset + candidate.length );
		}
	}
	return false;
}

interface ReferenceSpelling {
	reference: string;
	length: number;
}

interface ReferencePrefix {
	next: Map<string, ReferencePrefix>;
	spellings: ReferenceSpelling[];
	fallback?: ReferencePrefix;
	output?: ReferencePrefix;
}

/** Aho–Corasick: report literal substrings, including overlapping prefixes,
 * without assuming a URL tokenizer agrees with the historical substring test. */
function referencePrefixes( references: Iterable<string> ): ReferencePrefix {
	const prefix = (): ReferencePrefix => ( { next: new Map(), spellings: [] } );
	const root = prefix();
	for ( const reference of references ) {
		for ( const spelling of new Set( [ reference, reference.replace( /&/g, '&amp;' ) ] ) ) {
			let node = root;
			for ( let i = 0; i < spelling.length; i++ ) {
				const char = spelling[ i ]!;
				let child = node.next.get( char );
				if ( ! child ) node.next.set( char, child = prefix() );
				node = child;
			}
			node.spellings.push( { reference, length: spelling.length } );
		}
	}
	const queue = [ root ];
	for ( const node of queue ) for ( const [ char, child ] of node.next ) {
		let fallback = node.fallback;
		while ( fallback && ! fallback.next.has( char ) ) fallback = fallback.fallback;
		child.fallback = fallback?.next.get( char ) ?? root;
		child.output = child.fallback.spellings.length ? child.fallback : child.fallback.output;
		queue.push( child );
	}
	return root;
}

/**
 * Read each page, record which known references it contains, then drop the page.
 * Match results use `containsMediaReference`, including entity spelling and the
 * query / `&amp;` boundary check. CSS may escape a URL, so decoded `url()`
 * values match too.
 */
export function indexPortableMediaReferences(
	htmlPaths: readonly string[],
	references: readonly string[],
): PortableMediaReferenceIndex {
	const indexed = new Set( references );
	const matched = new Set<string>();
	if ( ! indexed.size ) return { matched, indexed };
	const order = new Map( [ ...indexed ].map( ( reference, index ) => [ reference, index ] ) );
	const root = referencePrefixes( indexed );
	const queries = new Map<string, boolean>();
	for ( const htmlPath of htmlPaths ) {
		if ( matched.size === indexed.size ) break;
		const html = readFileSync( htmlPath, 'utf8' );
		const found = new Set<string>();
		for ( const { url } of cssUrlTokens( html ) ) if ( indexed.has( url ) && ! matched.has( url ) ) found.add( url );
		// After a rejected boundary, indexOf resumes at the end of that spelling,
		// not at the next character. Keep the same rule for self-overlaps.
		const resume = new Map<ReferenceSpelling, number>();
		const record = ( spelling: ReferenceSpelling, end: number ) => {
			const { reference, length } = spelling;
			if ( matched.has( reference ) || found.has( reference ) || end - length < ( resume.get( spelling ) ?? 0 ) ) return;
			let hasQuery = queries.get( reference );
			if ( hasQuery === undefined ) queries.set( reference, hasQuery = Boolean( new URL( reference, 'https://example.com' ).search ) );
			if ( hasQuery || ( html[ end ] !== '?' && ! html.startsWith( '&amp;', end ) ) ) found.add( reference );
			else resume.set( spelling, end );
		};
		let node = root;
		for ( const spelling of root.spellings ) record( spelling, 0 );
		for ( let i = 0; i < html.length; i++ ) {
			const char = html[ i ]!;
			while ( node.fallback && ! node.next.has( char ) ) node = node.fallback;
			node = node.next.get( char ) ?? root;
			for ( let hit: ReferencePrefix | undefined = node; hit; hit = hit.output ) {
				for ( const spelling of hit.spellings ) record( spelling, i + 1 );
			}
		}
		for ( const reference of [ ...found ].sort( ( a, b ) => order.get( a )! - order.get( b )! ) ) matched.add( reference );
	}
	return { matched, indexed };
}

export function mediaReferenceMatched(
	index: PortableMediaReferenceIndex,
	reference: string,
): boolean {
	if ( ! index.indexed.has( reference ) )
		throw new Error( `portable media reference was not indexed: ${ reference }` );
	return index.matched.has( reference );
}

/**
 * Vector media has no decode cost proportional to its declared size: an SVG's
 * `width`/`height` is a layout hint, so the raster pixel ceiling does not
 * apply. Byte limits still do.
 */
export function isVectorMediaCandidate( candidate: PortableMediaCandidate ): boolean {
	const contentType = candidate.imageAsset?.original?.content_type;
	if ( contentType ) return contentType.split( ';' )[ 0 ].trim().toLowerCase() === 'image/svg+xml';
	return /\.svgz?$/i.test( candidate.localPath );
}

function withinDimensionLimit( candidate: PortableMediaCandidate ): boolean {
	return candidate.dimension <= MAX_PORTABLE_MEDIA_DIMENSION || isVectorMediaCandidate( candidate );
}

/**
 * Verified non-image resources (video, fonts, documents) have no raster decode
 * cost, so the per-file raster byte ceilings do not apply to them. They stay
 * bounded by the per-file export limit (`maxFileBytes`, applied when candidates
 * are collected) and by the aggregate portable media budget. Excluding one here
 * would leave its reference pointing at the source host.
 */
function isVerifiedNonImageCandidate( candidate: PortableMediaCandidate ): boolean {
	const kind = candidate.imageAsset?.kind;
	return !! kind && kind !== 'image' && !! candidate.imageAsset?.original;
}

function selectMediaCandidate(
	candidates: PortableMediaCandidate[],
	maxBytes: number,
): PortableMediaCandidate | undefined {
	const bounded = candidates.filter(
		( candidate ) =>
			( candidate.bytes <= maxBytes || isVerifiedNonImageCandidate( candidate ) ) &&
			withinDimensionLimit( candidate )
	);
	return [ ...bounded ].sort(
		( a, b ) =>
			b.dimension - a.dimension || a.bytes - b.bytes || a.sourceUrl.localeCompare( b.sourceUrl )
	)[ 0 ];
}

function selectMediaCandidates( candidates: PortableMediaCandidate[], allEligible = false, coverage: PortableMediaCandidate[] = [] ): PortableMediaCandidate[] {
	const dimensionBounded = candidates.filter( withinDimensionLimit );
	const responsiveFamily =
		dimensionBounded.filter( ( candidate ) => candidate.exactReferences.length > 0 ).length > 1;
	const familyByteCap = ( candidate: PortableMediaCandidate ): number =>
		isVerifiedNonImageCandidate( candidate )
			? Number.POSITIVE_INFINITY
			: candidate.galleryFrame || responsiveFamily ? MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES : MAX_PORTABLE_MEDIA_BYTES;
	const bounded = dimensionBounded.filter(
		( candidate ) => candidate.bytes <= familyByteCap( candidate )
	);
	const exact = bounded.filter( ( candidate ) => candidate.exactReferences.length > 0 );
	const fallback = selectMediaCandidate( bounded, MAX_PORTABLE_RESPONSIVE_MEDIA_BYTES );
	// Head-only raster images have no rendered geometry to constrain. If no
	// portable rendition exists, keep the verified original within the byte cap.
	// SVGs are never dimension-excluded, so they are already bounded here.
	const headOriginal = ! fallback ? candidates.find( candidate =>
		candidate.bytes <= MAX_PORTABLE_MEDIA_BYTES &&
		candidate.exactReferences.length > 0 &&
		candidate.imageAsset?.original?.content_type.startsWith( 'image/' ) &&
		candidate.imageAsset.original.content_type !== 'image/svg+xml' &&
		candidate.imageAsset.references.length > 0 &&
		candidate.imageAsset.references.every( reference => reference.kind === 'head' )
	) : undefined;
	// A raster original above the dimension ceiling stays a real image when the
	// family has no bounded rendition and its verified bytes fit the byte cap:
	// a placeholder would erase a picture the source shows, and WordPress scales
	// oversized originals on upload. Non-images keep the dimension limit; SVGs
	// are exempt from it and are already bounded.
	// Each referenced original stays: profiles can serialize different crops of
	// one family, and a crop cannot stand in for another aspect ratio.
	const keepsOriginal = ( candidate: PortableMediaCandidate ): boolean =>
		candidate.bytes <= familyByteCap( candidate ) &&
		!! candidate.imageAsset?.original?.content_type.startsWith( 'image/' ) &&
		candidate.imageAsset.original.content_type !== 'image/svg+xml';
	const oversizedOriginals = ! bounded.length && ! headOriginal
		? candidates.filter( keepsOriginal ).sort(
			( a, b ) => b.dimension - a.dimension || a.bytes - b.bytes || a.sourceUrl.localeCompare( b.sourceUrl )
		)
		: [];
	const referencedOversized = oversizedOriginals.filter( candidate => candidate.exactReferences.length > 0 );
	const unboundedOriginals = headOriginal ? [ headOriginal ] : referencedOversized.length > 0 ? referencedOversized : oversizedOriginals.slice( 0, 1 );
	const selected = allEligible && bounded.length > 0 ? bounded : exact.length > 0 ? exact : fallback ? [ fallback ] : unboundedOriginals;
	// A bounded rendition only stands in for references of its own crop. A
	// referenced oversized crop with no same-aspect selection would otherwise
	// be blanked, so it ships as its original like an all-oversized family.
	const uncoveredCrops = bounded.length > 0
		? candidates.filter( candidate =>
			! withinDimensionLimit( candidate ) &&
			candidate.exactReferences.length > 0 &&
			keepsOriginal( candidate ) &&
			! selected.some( chosen =>
				!! chosen.imageAsset?.original &&
				sameMediaAspectRatio( chosen.imageAsset.original, candidate.imageAsset!.original! ) )
		)
		: [];
	const kept = [ ...selected, ...uncoveredCrops, ...coverage ];
	if ( allEligible ) {
		// Budget-only files cannot cover an ordinary export's measured boxes.
		const coverageKept = kept.filter( candidate => !candidate.budgetFallback );
		for ( const owner of [ ...candidates ].sort( ( a, b ) => ( b.drawnWidth ?? 0 ) - ( a.drawnWidth ?? 0 ) ) ) {
			if ( !owner.drawnWidth || withinDimensionLimit( owner ) || !hasMeasuredCrop( owner ) ) continue;
			const available = candidates.filter( candidate => !candidate.budgetFallback &&
				candidate.exactReferences.length > 0 && keepsOriginal( candidate ) && canStandInFor( candidate, owner ) );
			const choice = responsiveCoverageRendition( owner.drawnWidth,
				coverageKept.filter( candidate => canStandInFor( candidate, owner ) ), available,
				candidate => candidate.imageAsset?.original?.width ?? 0 );
			if ( choice ) {
				coverageKept.push( choice );
				coverage.push( choice );
				kept.push( choice );
			}
		}
	}
	return [ ...new Set( kept ) ].sort(
		( a, b ) =>
			b.dimension - a.dimension || a.bytes - b.bytes || a.sourceUrl.localeCompare( b.sourceUrl )
	);
}

/** Whether a candidate's file can serve a reference that names the owner's file: only another size of the same crop can. */
export function canStandInFor( candidate: PortableMediaCandidate, owner: PortableMediaCandidate ): boolean {
	return owner === candidate ||
		( !! candidate.budgetFallback && owner.references === candidate.references ) ||
		( !! owner.imageAsset?.original && !! candidate.imageAsset?.original &&
			sameMediaAspectRatio( owner.imageAsset.original, candidate.imageAsset.original ) );
}

/** Whether measured dimensions tell which crop the file shows. */
export const hasMeasuredCrop = ( { imageAsset }: PortableMediaCandidate ): boolean =>
	!! imageAsset?.original?.width && !! imageAsset.original.height;

const smallestFirst = ( candidates: readonly PortableMediaCandidate[] ): PortableMediaCandidate[] =>
	[ ...candidates ].sort( ( a, b ) =>
		a.dimension - b.dimension || a.bytes - b.bytes || a.sourceUrl.localeCompare( b.sourceUrl )
	);

/** The smallest rendition that covers the rendered size, otherwise the largest. */
function baselineRendition( candidates: readonly PortableMediaCandidate[] ): PortableMediaCandidate | undefined {
	const smallest = smallestFirst( candidates );
	const rendered = Math.max( 0, ...smallest.map( candidate => candidate.renderedDimension ?? 0 ) );
	return smallest.find( candidate => candidate.dimension >= rendered ) ?? smallest[ smallest.length - 1 ];
}

/** One reserved rendition and the referenced candidates it stands in for. */
interface CropReservation {
	baseline: PortableMediaCandidate;
	owners: PortableMediaCandidate[];
	upgraded?: boolean;
}

function fileHash( path: string ): string {
	return createHash( 'sha256' ).update( readFileSync( path ) ).digest( 'hex' );
}

function familyHomepagePriority(
	families: readonly PortableMediaFamilyInput[],
	homepageHtmlPath: string,
): boolean[] {
	if (
		families.every( ( family ) =>
			family.candidates.every( ( candidate ) => candidate.references.length === 0 )
		)
	) {
		return families.map( () => false );
	}
	const homepageHtml = readFileSync( homepageHtmlPath, 'utf8' );
	return families.map( ( family ) =>
		family.candidates.some( ( candidate ) =>
			candidate.references.some( ( reference ) => containsMediaReference( homepageHtml, reference ) )
		)
	);
}

export function planPortableMediaFamilies(
	families: readonly PortableMediaFamilyInput[],
	budget: number,
	homepageHtmlPath: string,
): PortableMediaPlan {
	const homepagePriority = familyHomepagePriority( families, homepageHtmlPath );
	const ranked = families.map( ( family, index ) => {
		const coverage: PortableMediaCandidate[] = [];
		const eligible = selectMediaCandidates( family.candidates, true, coverage );
		return {
			index,
			eligible,
			// Decide limits with the whole family present. Removing budget fallbacks
			// first can resurrect an oversized original that materialization omits.
			preferred: selectMediaCandidates( eligible.filter( candidate => ! candidate.budgetFallback ), false, coverage ),
			homepagePriority: homepagePriority[ index ],
			reserved: family.reserved === true,
		};
	} );
	const admissionOrder = [ ...ranked ].sort(
		( left, right ) =>
			Number( right.reserved ) - Number( left.reserved ) ||
			Number( right.homepagePriority ) - Number( left.homepagePriority ) ||
			( left.eligible[ 0 ]?.bytes ?? 0 ) - ( right.eligible[ 0 ]?.bytes ?? 0 ) ||
			( left.eligible[ 0 ]?.sourceUrl ?? '' ).localeCompare( right.eligible[ 0 ]?.sourceUrl ?? '' )
	);
	const admitted = new Map< PortableMediaCandidate, PortableMediaFamilyDecision[ 'admitted' ][ number ] >();
	const hashes = new Map< string, { count: number; bytes: number } >();
	const verified = new Map< PortableMediaCandidate, string >();
	let selectedBytes = 0;
	const hashOf = ( candidate: PortableMediaCandidate ): string => {
		let hash = verified.get( candidate );
		if ( hash === undefined ) {
			hash = fileHash( candidate.localPath );
			if ( candidate.imageAsset?.original && hash !== candidate.imageAsset.original.sha256 )
				throw new IntegrityError( `Image original changed after verification: ${ candidate.sourceUrl }` );
			verified.set( candidate, hash );
		}
		return hash;
	};
	const admit = ( candidate: PortableMediaCandidate, replace?: PortableMediaCandidate, heldBytes = 0 ): boolean => {
		if ( admitted.has( candidate ) ) return true;
		const contentHash = hashOf( candidate );
		const previous = replace && admitted.get( replace );
		const previousFile = previous && hashes.get( previous.contentHash );
		const releasedBytes = previousFile?.count === 1 ? previousFile.bytes : 0;
		const extraBytes = hashes.has( contentHash ) && ! ( previous?.contentHash === contentHash && previousFile?.count === 1 ) ? 0 : candidate.bytes;
		if ( selectedBytes - releasedBytes + extraBytes + heldBytes > budget ) return false;
		if ( previous && replace ) {
			admitted.delete( replace );
			if ( --previousFile!.count === 0 ) {
				hashes.delete( previous.contentHash );
				selectedBytes -= previousFile!.bytes;
			}
		}
		const existing = hashes.get( contentHash );
		if ( existing ) existing.count++;
		else {
			hashes.set( contentHash, { count: 1, bytes: candidate.bytes } );
			selectedBytes += candidate.bytes;
		}
		admitted.set( candidate, { candidate, contentHash } );
		return true;
	};
	// Admit everything the families select when it fits: reservations only
	// decide what an insufficient budget drops.
	const selections = admissionOrder.flatMap( ( { eligible, preferred } ) => {
		const baseline = baselineRendition( eligible );
		return baseline && ! preferred.some( candidate => candidate.dimension >= baseline.dimension )
			? [ ...preferred, baseline ]
			: preferred;
	} );
	const selectionBytes = new Map( selections.map( candidate => [ hashOf( candidate ), candidate.bytes ] ) );
	const everythingFits = [ ...selectionBytes.values() ].reduce( ( total, bytes ) => total + bytes, 0 ) <= budget;
	if ( everythingFits ) for ( const candidate of selections ) admit( candidate );

	// Bytes the families still to be reserved need for their smallest file. A
	// family takes its rendered size only from what is left: a gallery's large
	// photos would otherwise spend the budget its last thumbnails need.
	const smallestBytes = ( { eligible }: ( typeof ranked )[ number ] ): number => eligible.length ? Math.min( ...eligible.map( candidate => candidate.bytes ) ) : 0;
	let heldBytes = admissionOrder.reduce( ( total, family ) => total + smallestBytes( family ), 0 );
	const reserve = ( candidates: readonly PortableMediaCandidate[] ): PortableMediaCandidate | undefined => {
		const baseline = baselineRendition( candidates );
		return baseline && admit( baseline, undefined, heldBytes ) ? baseline : smallestFirst( candidates ).find( candidate => admit( candidate ) );
	};
	const reserveCrops = ( family: ( typeof ranked )[ number ] ): CropReservation[] => {
		const crops: CropReservation[] = [];
		const referenced = smallestFirst( families[ family.index ].candidates.filter( candidate => candidate.exactReferences.length > 0 ) );
		let hasCrop = false;
		for ( const owner of referenced.filter( hasMeasuredCrop ) ) {
			const covering = crops.find( crop => canStandInFor( crop.baseline, owner ) );
			if ( covering ) {
				covering.owners.push( owner );
				continue;
			}
			const renditions = family.eligible.filter( candidate => canStandInFor( candidate, owner ) );
			hasCrop ||= renditions.length > 0;
			const baseline = reserve( renditions );
			if ( baseline ) crops.push( { baseline, owners: [ owner ] } );
		}
		// Files without measured dimensions cannot be split into crops, so they
		// share one reservation. A family with no usable crop reserves one file.
		const baseline = reserve( hasCrop
			? family.eligible.filter( candidate => referenced.includes( candidate ) && ! hasMeasuredCrop( candidate ) )
			: family.eligible );
		if ( baseline ) crops.push( { baseline, owners: hasCrop ? [ baseline ] : [] } );
		return crops;
	};
	// Reserve every referenced crop before spending anything on resolution.
	const reservations = everythingFits ? [] : admissionOrder.map( family => {
		heldBytes -= smallestBytes( family );
		return { family, crops: reserveCrops( family ) };
	} );
	// Upgrades replace the reservation of their own crop and pay only the
	// incremental, hash-deduplicated cost. Additional responsive renditions use
	// spare bytes.
	for ( const { family, crops } of reservations ) {
		if ( crops.length === 0 ) continue;
		for ( const candidate of family.preferred ) {
			const crop = crops.find( ( { baseline, owners, upgraded } ) =>
				! upgraded && candidate.dimension >= baseline.dimension && owners.every( owner => canStandInFor( candidate, owner ) )
			);
			if ( admit( candidate, crop?.baseline ) && crop ) crop.upgraded = true;
		}
	}
	return {
		families: families.map( ( family, index ) => {
			const eligible = ranked[ index ].eligible;
			const admittedCandidates = eligible.flatMap( ( candidate ) => {
				const admission = admitted.get( candidate );
				return admission ? [ admission ] : [];
			} );
			const outcome: PortableMediaFamilyOutcome =
				eligible.length === 0
					? 'limit-excluded'
					: admittedCandidates.length === 0
						? 'budget-excluded'
						: 'selected';
			return {
				family: family.family,
				candidates: family.candidates,
				eligible,
				admitted: admittedCandidates,
				homepagePriority: homepagePriority[ index ],
				outcome,
			};
		} ),
		selectedBytes,
	};
}
