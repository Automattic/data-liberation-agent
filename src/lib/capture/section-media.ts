/**
 * Section-media phase: every image the captured documents, their section
 * specs, gallery frames and captured stylesheets reference, verified as
 * capture assets, plus section media downloaded into `media/`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ImageAcquisition, Platform } from '../../platform/types.js';
import { catalogImageHtml } from '../asset-acquisition-queue.js';
import { logCaptureMemory } from '../capture-memory.js';
import { captureAssets } from '../image-assets.js';
import { downloadSectionMedia } from '../media-fetch/download-section-media.js';
import { downloadMedia, existingMediaNames } from '../media-fetch/media.js';
import { pathWithin } from '../portable-assets.js';
import { SectionSpecsStore } from '../replicate/section-specs-store.js';
import { MediaStubStore } from '../resume-state/index.js';
import { interactionMediaUrls } from '../screenshot/gallery-capture.js';
import type { ManifestEntry } from '../screenshot/manifest-queue.js';
import type { SourceRequestGovernors } from '../source-request-governor.js';
import { normalizedUrl } from '../url/route-key.js';
import { capturedPagesDeadline } from './captured-routes.js';
import type { SectionMediaConfig } from './config.js';
import type { BrowserPass } from './browser-pass.js';
import type { EntrySource } from './entry-source.js';
import type { RoutePlan } from './route-plan.js';
import type { CaptureProgressClock } from './progress.js';

/** Runs the section-media phase and returns when it started, for later phase timing. */
export async function collectSectionMedia( config: SectionMediaConfig, source: EntrySource, plan: RoutePlan, pass: BrowserPass, governors: SourceRequestGovernors, progress: CaptureProgressClock ): Promise< number > {
	const { screenshotResult } = pass;
	progress.emit( { phase: 'media', current: screenshotResult.captured, total: screenshotResult.urls.length } );
	const mediaStartedAt = Date.now();
	logCaptureMemory( 'media-start' );
	const resolveOriginal = pass.imageAcquisition?.resolveOriginal ?? source.adapter.resolveImageOriginal?.bind( source.adapter );
	const deadline = capturedPagesDeadline( config );
	const downloadedSectionMedia = governors.forOrigin( source.sourceUrl ).blockedClient ? 0 : await downloadCaptureSectionMedia( config.outputDir, screenshotResult.urls, deadline, resolveOriginal, pass.catalogImages, source.adapter.liberation?.canonicalizeHtml?.bind( source.adapter.liberation ), pass.catalogImagesOmitted, pass.imageAcquisition?.preferredUrl, plan.imageViews?.linkImages.bind( plan.imageViews ), Boolean( config.timeBudget?.routeReserveMs ) );
	process.stderr.write(
		`[timing] section-media ${ Date.now() - mediaStartedAt }ms (${ downloadedSectionMedia } downloaded)\n`
	);
	logCaptureMemory( 'media-complete' );
	return mediaStartedAt;
}

/** `deadline` (epoch ms) stops new downloads; media not started stays unlocalized. */
export async function downloadCaptureSectionMedia(
	outputDir: string,
	urls: string[],
	deadline?: number,
	resolveImageOriginal?: Platform['resolveImageOriginal'],
	catalogImages: string[] = [],
	/**
	 * The adapter's serialized-document canonicalization. Export applies it to
	 * every stored route again, so a route reused from an earlier run is read
	 * here as export will ship it and the sources it names are acquired.
	 */
	canonicalizeHtml?: ( html: string ) => string,
	catalogImagesOmitted?: ReadonlySet< string >,
	preferredUrl?: ImageAcquisition['preferredUrl'],
	/** `ImageViews.linkImages`: the images linked in place of viewer pages are acquired as export will name them. */
	linkImages: ( html: string, documentUrl: string ) => string = html => html,
	cancelAtDeadline = false,
): Promise< number > {
	const pageRoutes = new Set(
		urls.flatMap( ( url ) => {
			try {
				return [ normalizedUrl( url ) ];
			} catch {
				return [];
			}
		} )
	);
	// Apply the queue's decision only to catalog references, not to pages,
	// styles, or section and interaction media that may name the same file.
	const admittedCatalog = catalogImages.filter( url => ! catalogImagesOmitted?.has( url ) );
	const sectionUrls = cancelAtDeadline ? [] : [ ...admittedCatalog ];
	for ( const store of [
		SectionSpecsStore.load( outputDir ),
		SectionSpecsStore.loadMobile( outputDir ),
	] ) {
		for ( const url of urls ) {
			for ( const section of store.get( url ) ?? [] ) {
				for ( const image of [
					...( section.images ?? [] ),
					...( section.cells ?? [] ).flatMap( ( cell ) => ( cell.image ? [ cell.image ] : [] ) ),
				] ) {
					const mediaUrl = ( image.sourceUrl || image.url || '' ).trim();
					if ( ! mediaUrl ) continue;
					try {
						if ( pageRoutes.has( normalizedUrl( mediaUrl ) ) ) continue;
					} catch {
						// Invalid media URLs are dropped by downloadSectionMedia.
					}
					sectionUrls.push( mediaUrl );
				}
			}
		}
	}
	const manifestPath = join( outputDir, 'screenshots', 'manifest.json' );
	if ( existsSync( manifestPath ) ) {
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as { entries?: Record< string, ManifestEntry > };
		for ( const [ pageUrl, entry ] of Object.entries( manifest.entries ?? {} ) ) {
			sectionUrls.push( ...interactionMediaUrls( entry.interactions, pageUrl ) );
		}
	}

	// Serialized documents retain every srcset candidate, not just currentSrc.
	const documents: Array<{ path: string; url: string; css?: boolean }> = [];
	if ( existsSync( manifestPath ) ) {
		const manifest = JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as { entries?: Record<string, ManifestEntry> };
		for ( const [ url, entry ] of Object.entries( manifest.entries ?? {} ) ) {
			for ( const path of new Set( [ entry.html, entry.mobileHtml, ...Object.values( entry.profiles ?? {} ).map( profile => profile.html ) ] ) ) {
				if ( path && existsSync( join( outputDir, path ) ) ) documents.push( { path: join( outputDir, path ), url } );
			}
		}
	}
	const resourceManifestPath = join( outputDir, 'resources', 'manifest.json' );
	if ( existsSync( resourceManifestPath ) ) {
		const resources = JSON.parse( readFileSync( resourceManifestPath, 'utf8' ) ).resources ?? {};
		for ( const [ url, resource ] of Object.entries( resources ) as Array<[string, { path: string; contentType: string }]> ) {
			if ( /^text\/css/.test( resource.contentType ) && pathWithin( outputDir, resolve( outputDir, resource.path ) ) && existsSync( join( outputDir, resource.path ) ) ) {
				documents.push( { url, path: join( outputDir, resource.path ), css: true } );
			}
		}
	}
	if ( cancelAtDeadline ) sectionUrls.push( ...admittedCatalog );
	function* imageDocuments() {
		// When acquisition time is reserved, verify the documents' own assets first.
		const catalog = admittedCatalog.length ? { url: urls[0]!, html: catalogImageHtml( admittedCatalog ) } : undefined;
		if ( catalog && ! cancelAtDeadline ) yield catalog;
		for ( const document of documents ) {
			const text = readFileSync( document.path, 'utf8' );
			yield { url: document.url, html: document.css ? `<style>${ text }</style>` : linkImages( canonicalizeHtml ? canonicalizeHtml( text ) : text, document.url ) };
		}
		if ( catalog && cancelAtDeadline ) yield catalog;
	}
	// Most of this phase is verifying every captured asset, not section downloads.
	const verificationStartedAt = Date.now();
	logCaptureMemory( 'asset-verification-start' );
	const imageAssets = await captureAssets( outputDir, imageDocuments(), deadline, resolveImageOriginal, preferredUrl );
	logCaptureMemory( 'asset-verification-complete' );
	process.stderr.write(
		`[timing] asset-verification ${ Date.now() - verificationStartedAt }ms (${ imageAssets.filter( record => record.original ).length } of ${ imageAssets.length } verified)\n`
	);
	const recordedImageUrls = new Set( imageAssets.flatMap( record => record.source_urls ) );
	const stubs = MediaStubStore.load( outputDir );
	const mediaDir = join( outputDir, 'media' );
	const seenNames = existingMediaNames( mediaDir );
	const { downloaded } = await downloadSectionMedia( {
		srcUrls: sectionUrls,
		isAlreadyDone: ( url ) => recordedImageUrls.has( url ) || ! stubs.shouldAttempt( url ),
		download: async ( url ) => {
			if ( deadline !== undefined && Date.now() >= deadline ) return null;
			const result = await downloadMedia( url, mediaDir, seenNames, undefined, { deadline: cancelAtDeadline ? deadline : undefined } );
			if ( result.error ) stubs.markFailure( url, result.error );
			return result.localPath;
		},
		onSuccess: ( url, localPath ) => stubs.markSuccess( url, localPath ),
	} );
	stubs.flush();
	return downloaded;
}
