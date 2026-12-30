/**
 * Admitted-media materialization. Consumes the portable media plan and retained
 * family references, copies and deduplicates files in family order, allocates
 * names, and projects exclusion and failed-media fallbacks. Its stage-owned
 * indexes seed resource materialization (`portable-resources.ts`); the returned
 * media summary and diagnostics feed evidence projection.
 */
import { mkdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { copyExclusive } from './media-fetch/exclusive-file.js';
import { safeFilename } from './media-fetch/media.js';
import { canStandInFor, hasMeasuredCrop, type PortableMediaCandidate, type PortableMediaPlan } from './portable-media-plan.js';
import { portableAssetUrl, uniqueAssetPath, isImagePlaceholder, BROKEN_IMAGE_DATA_URL, TRANSPARENT_IMAGE_DATA_URL } from './portable-assets.js';

export interface FailedPortableMedia {
	nonImage?: boolean;
	/** Only a failed `download` keeps its source URL; every other failed image is blanked.
	 * `absent`: the source answered 404 or 410. `source-denied`: the browser received 403 for the named image URLs. */
	reason: 'download' | 'absent' | 'source-denied' | 'missing-file' | 'total-budget' | 'file-limit';
	family: string;
	sourceUrl: string;
	error: string;
	references: readonly string[];
}

export interface PortableMediaMaterializationInput {
	websiteDir: string;
	plan: PortableMediaPlan;
	maxBytes: number;
	retainedReferences: ReadonlyMap< string, readonly string[] >;
	failedMedia: readonly FailedPortableMedia[];
}

export interface PortableMediaMaterialization {
	mediaReplacements: Map< string, string >;
	portableUrlByFamily: Map< string, string >;
	assetPathsByHash: Map< string, string >;
	assetHashesByPath: Map< string, string >;
	portablePathsBySource: Map< string, string >;
	/** Captured image identities backed by a retained rendition of the same family. */
	metadataPathsBySource: Map< string, string >;
	assets: Array< { sourceUrl: string; source_url?: string; source_urls?: string[]; references?: import('./image-assets.js').AssetReference[]; original?: import('./image-assets.js').AssetRecord['original']; kind?: import('./image-assets.js').AssetRecord['kind']; destination_owner?: import('./image-assets.js').AssetRecord['destination_owner']; path: string } >;
	unresolvedMedia: Array< { url: string; error: string } >;
	/** Source URLs that failed downloads keep in the copy; self-containment leaves them in images. */
	retainedSourceUrls: Set< string >;
	portableMedia: {
		selected_count: number;
		selected_bytes: number;
		retained_external_count: number;
		blanked_count: number;
		max_bytes: number;
		reserved_bytes: number;
	};
}

function portableMediaBasename( candidate: PortableMediaCandidate ): string {
	const localName = basename( candidate.localPath );
	if (
		/^\.(?:avif|gif|jpe?g|png|svg|webp|mp4|webm|mp3|ogg|wav|woff2?|ttf|otf)$/i.test(
			extname( localName )
		)
	) {
		return localName;
	}

	const cleanedUrl = candidate.sourceUrl.replace( /&(?:quot|apos|amp);?$/i, '' );
	const sourceExtension = extname( basename( new URL( cleanedUrl ).pathname ) );
	if (
		! /^\.(?:avif|gif|jpe?g|png|svg|webp|mp4|webm|mp3|ogg|wav|woff2?|ttf|otf)$/i.test(
			sourceExtension
		)
	) {
		return localName;
	}
	return `${ localName.slice(
		0,
		localName.length - extname( localName ).length
	) }${ sourceExtension.toLowerCase() }`;
}

/** Why a download failed: the source says the image does not exist, or it may still answer a visitor. */
export function failedDownloadReason( error: string ): 'absent' | 'download' {
	return /\bHTTP (?:404|410)\b/.test( error ) ? 'absent' : 'download';
}

/** The absolute URL a failed download's reference keeps. A document-relative
 * spelling has no single base here, so it takes the URL the download used. */
function retainedSourceUrl( reference: string, sourceUrl: string ): string {
	if ( /^https?:\/\//i.test( reference ) ) return reference;
	return reference.startsWith( '/' ) && URL.canParse( reference, sourceUrl ) ? new URL( reference, sourceUrl ).href : sourceUrl;
}

/** Materialize admitted media in family order and return stage-owned resource seeds. */
export function materializePortableMedia( input: PortableMediaMaterializationInput ): PortableMediaMaterialization {
	const { websiteDir, plan, retainedReferences, failedMedia } = input;
	const mediaReplacements = new Map< string, string >();
	const unresolvedMedia: PortableMediaMaterialization[ 'unresolvedMedia' ] = [];
	const assets: PortableMediaMaterialization[ 'assets' ] = [];
	let retainedExternalMediaCount = 0;
	const blankedFamilies = new Set< string >();
	const retainedSourceUrls = new Set< string >();
	const localizedMediaFamilies = new Set< string >();
	const portableUrlByFamily = new Map< string, string >();
	const assetPathsByHash = new Map< string, string >();
	const assetHashesByPath = new Map< string, string >();
	const portablePathsBySource = new Map< string, string >();
	const metadataPathsBySource = new Map< string, string >();
	const assetsByPath = new Map< string, PortableMediaMaterialization[ 'assets' ][ number ] >();
	const assetReferences: import('./image-assets.js').AssetReference[] = [];
	const seenReferences = new Set< string >();
	for ( const decision of plan.families ) {
		const { family, candidates, admitted } = decision;
		if ( decision.outcome === 'limit-excluded' ) {
			if ( candidates.every( candidate => ! candidate.imageAsset?.kind || candidate.imageAsset.kind === 'image' ) ) for ( const reference of retainedReferences.get( family ) ?? [] )
				mediaReplacements.set( reference, TRANSPARENT_IMAGE_DATA_URL );
			for ( const candidate of candidates ) {
				if ( ! candidate.imageAsset?.kind || candidate.imageAsset.kind === 'image' ) for ( const reference of candidate.references ) {
					mediaReplacements.set( reference, candidate.sourceUrl );
				}
				unresolvedMedia.push( {
					url: candidate.sourceUrl,
					error: 'removed because media exceeds portable size or dimension limits',
				} );
				retainedExternalMediaCount++;
			}
			continue;
		}
		if ( decision.outcome === 'budget-excluded' ) {
			const isImage = candidates.every( candidate => ! candidate.imageAsset?.kind || candidate.imageAsset.kind === 'image' );
			if ( isImage ) {
				blankedFamilies.add( family );
				for ( const reference of retainedReferences.get( family ) ?? [] ) mediaReplacements.set( reference, TRANSPARENT_IMAGE_DATA_URL );
			}
			for ( const candidate of candidates ) {
				if ( ! candidate.imageAsset?.kind || candidate.imageAsset.kind === 'image' ) for ( const reference of candidate.references ) {
					mediaReplacements.set( reference, TRANSPARENT_IMAGE_DATA_URL );
				}
				unresolvedMedia.push( {
					url: candidate.sourceUrl,
					error: isImage ? 'blanked because the aggregate portable media limit was reached' : 'not localized because the aggregate portable media limit was reached',
				} );
			}
			if ( ! isImage ) retainedExternalMediaCount++;
			continue;
		}
		localizedMediaFamilies.add( family );
		// An admitted rendition owns its exact references: even a same-aspect
		// resize changes natural dimensions. Family fallback is only for references
		// whose own file was not admitted (for example after budget selection).
		const referenceOwners = new Map< string, PortableMediaCandidate[] >();
		for ( const candidate of candidates ) {
			for ( const reference of candidate.exactReferences ) {
				const owners = referenceOwners.get( reference ) ?? [];
				owners.push( candidate );
				referenceOwners.set( reference, owners );
			}
		}
		const canClaimReference = ( candidate: PortableMediaCandidate, reference: string ): boolean => {
			const owners = referenceOwners.get( reference );
			const admittedOwners = owners?.filter( owner => admitted.some( entry => entry.candidate === owner ) );
			if ( admittedOwners?.length ) return admittedOwners.includes( candidate );
			return ! owners || owners.some( owner => canStandInFor( candidate, owner ) );
		};
		let fallbackAssetPath = '';
		for ( const { candidate, contentHash } of admitted ) {
			let assetPath = assetPathsByHash.get( contentHash );
			if ( assetPath === undefined ) {
				assetPath = uniqueAssetPath(
					join( 'media', portableMediaBasename( candidate ) ),
					contentHash,
					assetHashesByPath
				);
				const destination = join( websiteDir, assetPath );
				mkdirSync( dirname( destination ), { recursive: true } );
				const names = new Map<string, number>();
				const allocated = copyExclusive( candidate.localPath, () => join( dirname( destination ), safeFilename( basename( destination ), names ) ) );
				assetPath = relative( websiteDir, allocated );
				assetPathsByHash.set( contentHash, assetPath );
				assetHashesByPath.set( assetPath, contentHash );
				const asset: PortableMediaMaterialization[ 'assets' ][ number ] = {
					sourceUrl: candidate.sourceUrl,
					source_url: candidate.sourceUrl,
					...( candidate.imageAsset ? { kind: candidate.imageAsset.kind, destination_owner: candidate.imageAsset.destination_owner, source_urls: [], references: [], original: candidate.imageAsset.original } : {} ),
					path: join( 'website', assetPath ).replace( /\\/g, '/' ),
				};
				assets.push( asset );
				assetsByPath.set( asset.path, asset );
			}
			portablePathsBySource.set(
				candidate.sourceUrl,
				`website/${ assetPath.replace( /\\/g, '/' ) }`
			);
			for ( const url of candidate.imageAsset?.source_urls ?? [] ) portablePathsBySource.set( url, `website/${ assetPath.replace( /\\/g, '/' ) }` );
			fallbackAssetPath ||= assetPath;
			for ( const reference of candidate.imageAsset || candidate.budgetFallback ? candidate.references : candidate.exactReferences ) {
				if ( canClaimReference( candidate, reference ) ) mediaReplacements.set( reference, portableAssetUrl( assetPath ) );
			}
		}
		// An unadmitted candidate's own references count too: a stylesheet can name
		// an over-limit original that no retained page reference covers.
		const familyReferences = [ ...( retainedReferences.get( family ) ?? [] ), ...candidates.flatMap( candidate => candidate.references ) ];
		for ( const reference of familyReferences ) {
			if ( mediaReplacements.has( reference ) ) continue;
			const standIn = admitted.find( ( { candidate } ) => canClaimReference( candidate, reference ) );
			if ( standIn ) mediaReplacements.set( reference, portableAssetUrl( assetPathsByHash.get( standIn.contentHash )! ) );
		}
		// A measured crop the budget dropped has no stand-in in the family: report
		// it like a budget-excluded family instead of leaving its references unmapped.
		for ( const candidate of candidates ) {
			if ( candidate.imageAsset?.kind && candidate.imageAsset.kind !== 'image' ) continue;
			if ( ! hasMeasuredCrop( candidate ) || ! decision.eligible.some( rendition => canStandInFor( rendition, candidate ) ) ) continue;
			const lost = candidate.exactReferences.filter( reference => ! mediaReplacements.has( reference ) );
			if ( lost.length === 0 ) continue;
			for ( const reference of lost ) mediaReplacements.set( reference, TRANSPARENT_IMAGE_DATA_URL );
			blankedFamilies.add( family );
			unresolvedMedia.push( { url: candidate.sourceUrl, error: 'blanked because the aggregate portable media limit was reached' } );
		}
		if ( fallbackAssetPath ) {
			// Ownership follows the final rewrite, not the candidate's inherited
			// family metadata. This also merges identities for hash-deduplicated files.
			const familySources = new Set< string >();
			for ( const candidate of candidates ) {
				if ( ! candidate.imageAsset ) continue;
				for ( const source of [ candidate.sourceUrl, ...candidate.imageAsset.source_urls ] ) familySources.add( source );
				for ( const reference of candidate.imageAsset.references ) {
					const key = JSON.stringify( reference );
					if ( seenReferences.has( key ) ) continue;
					seenReferences.add( key );
					assetReferences.push( reference );
				}
			}
			for ( const source of familySources ) {
				const replacement = mediaReplacements.get( source ) ?? portableAssetUrl( fallbackAssetPath );
				if ( isImagePlaceholder( replacement ) ) continue;
				const owner = admitted.find( entry => portableAssetUrl( assetPathsByHash.get( entry.contentHash )! ) === replacement );
				const path = assetPathsByHash.get( owner?.contentHash ?? admitted[ 0 ].contentHash )!;
				portablePathsBySource.set( source, `website/${ path.replace( /\\/g, '/' ) }` );
			}
			// An extra responsive file may serve no family reference. It still
			// identifies itself, but must not inherit the fallback's references.
			for ( const { candidate, contentHash } of admitted ) {
				if ( ! candidate.imageAsset ) continue;
				const path = `website/${ assetPathsByHash.get( contentHash )!.replace( /\\/g, '/' ) }`;
				if ( [ ...familySources ].some( source => portablePathsBySource.get( source ) === path ) ) continue;
				portablePathsBySource.set( candidate.sourceUrl, path );
			}
			portableUrlByFamily.set( family, portableAssetUrl( fallbackAssetPath ) );
			for ( const candidate of candidates ) {
				// Unadmitted renditions use the family's coverage fallback.
				if ( admitted.some( entry => entry.candidate === candidate ) ) continue;
				if ( candidate.imageAsset?.kind && candidate.imageAsset.kind !== 'image' ) continue;
				for ( const source of [ candidate.sourceUrl, ...( candidate.imageAsset?.source_urls ?? [] ) ] ) {
					metadataPathsBySource.set( source, `website/${ fallbackAssetPath.replace( /\\/g, '/' ) }` );
				}
			}
		}
	}
	for ( const [ source, path ] of portablePathsBySource ) {
		const asset = assetsByPath.get( path );
		if ( ! asset?.source_urls ) continue;
		asset.source_urls.push( source );
	}
	for ( const reference of assetReferences ) {
		const asset = assetsByPath.get( portablePathsBySource.get( reference.source_url ) ?? '' );
		const replacement = mediaReplacements.get( reference.source_url );
		if ( asset?.source_urls?.includes( reference.source_url ) &&
			( ! replacement || replacement === `/${ asset.path.replace( /^website\//, '' ) }` ) ) asset.references!.push( reference );
	}
	const portableMedia = {
		selected_count: assets.length,
		selected_bytes: plan.selectedBytes,
		retained_external_count: 0,
		blanked_count: 0,
		max_bytes: input.maxBytes,
		reserved_bytes: 0,
	};
	// Failed downloads go last: each keeps its own references even when another
	// failure blanked the rest of its family.
	const isDownload = ( { reason }: FailedPortableMedia ): boolean => reason === 'download';
	for ( const failed of [ ...failedMedia.filter( value => ! isDownload( value ) ), ...failedMedia.filter( isDownload ) ] ) {
		const { family, sourceUrl, error, references, nonImage } = failed;
		if ( localizedMediaFamilies.has( family ) ) continue;
		if ( nonImage ) { unresolvedMedia.push( { url: sourceUrl, error } ); continue; }
		if ( isDownload( failed ) ) {
			const familyReferences = ( retainedReferences.get( family ) ?? [] ).filter( reference => ! mediaReplacements.has( reference ) );
			for ( const reference of [ ...references, ...familyReferences ] ) {
				const url = retainedSourceUrl( reference, sourceUrl );
				mediaReplacements.set( reference, url );
				retainedSourceUrls.add( url );
			}
			unresolvedMedia.push( { url: sourceUrl, error } );
			retainedExternalMediaCount++;
			continue;
		}
		blankedFamilies.add( family );
		const sourceDenied = failed.reason === 'source-denied';
		const placeholder = failed.reason === 'absent' || sourceDenied ? BROKEN_IMAGE_DATA_URL : TRANSPARENT_IMAGE_DATA_URL;
		// A denial applies to the requested URLs, not other URLs in their family.
		for ( const reference of sourceDenied ? references : [ ...( retainedReferences.get( family ) ?? [] ), ...references ] )
			mediaReplacements.set( reference, placeholder );
		unresolvedMedia.push( { url: sourceUrl, error } );
	}
	portableMedia.retained_external_count = retainedExternalMediaCount;
	portableMedia.blanked_count = blankedFamilies.size;
	return { mediaReplacements, portableUrlByFamily, assetPathsByHash, assetHashesByPath, portablePathsBySource, metadataPathsBySource, assets, unresolvedMedia, retainedSourceUrls, portableMedia };
}
