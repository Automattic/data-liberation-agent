import type { ImageAcquisition } from '../platform/types.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve as resolvePath } from 'node:path';
import { captureEnrichmentDeadline, type CaptureTimeBudgetWindow } from './capture-time-budget.js';
import { resolvePortableMediaTotalBytes } from './export-total-budget.js';
import { collectAssets, resolvedImageOriginal } from './image-assets.js';
import { downloadMedia, existingMediaNames } from './media-fetch/media.js';
import { pathWithin } from './portable-assets.js';
import { MediaStubStore } from './resume-state/index.js';
import { SOURCE_REQUEST_GOVERNOR_DEFAULTS } from './source-request-governor.js';

/** The synthetic document `captureAssets()` also reads catalog image sources from. */
export function catalogImageHtml( sources: readonly string[] ): string {
	return sources.map( src => `<img src="${ src.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ) }">` ).join( '' );
}

/**
 * Capture-wide asset byte acquisition (#1049).
 *
 * Each captured route enqueues its asset originals as soon as its documents
 * are saved, so bytes arrive while later routes are still in the browser
 * instead of after the time budget is spent. Fetches use each request URL's
 * origin governor and land under media/ with stubs keyed by image identity,
 * so `captureAssets()` reuses the URL-owned bytes. Concurrency stays below
 * the governor's limit until route admission closes, so navigation keeps priority.
 * With a route reserve, each completed route moves the cutoff for queued and
 * in-flight downloads earlier.
 * Once stored catalog bytes reach the media allowance, only catalog downloads
 * already in flight may finish; route acquisition is unaffected. Verification,
 * decoding and portability stay with `captureAssets()`; this queue only fetches.
 */
export class AssetAcquisitionQueue {
	private readonly mediaDir: string;
	private readonly names: Map< string, number >;
	private readonly stubs: MediaStubStore;
	private readonly seen = new Set< string >();
	private readonly waiting: string[] = [];
	/** Catalog originals in priority order, with the row source URLs that named them. */
	private readonly catalog = new Map< string, Set< string > >();
	private readonly catalogOmitted = new Set< string >();
	private readonly countedCatalogPaths = new Set< string >();
	private catalogBytes = 0;
	private readonly pending = new Map< string, Promise< void > >();
	private fetched = 0;
	private failed = 0;
	private bytes = 0;
	private routes = 0;
	private queued = 0;
	private attempts = 0;
	private attemptMs = 0;
	private readonly capturedRoutes = new Set< string >();
	private cancellation = new AbortController();
	private cutoffTimer?: NodeJS.Timeout;
	private entryImagesUntil?: number;

	constructor(
		private readonly outputDir: string,
		private readonly budget?: number | CaptureTimeBudgetWindow,
		private readonly resolve?: Parameters< typeof collectAssets >[ 1 ],
		private readonly concurrency = 2,
		/** Epoch ms after which no route starts: downloads then take the origin's full concurrency. */
		private readonly admissionClosesAt?: number,
		private readonly catalogByteLimit = resolvePortableMediaTotalBytes(),
		private readonly preferredUrl?: ImageAcquisition['preferredUrl'],
		private readonly entrypoint?: string
	) {
		this.mediaDir = join( outputDir, 'media' );
		this.names = existingMediaNames( this.mediaDir );
		this.stubs = MediaStubStore.load( outputDir );
	}

	/** Enqueue the asset originals referenced by one captured route's documents (paths relative to outputDir). */
	enqueueRoute( url: string, documentPaths: string[], stored: ( resourceUrl: string ) => boolean = () => false ): void {
		this.enqueue( documentPaths
			.map( path => join( this.outputDir, path ) )
			.filter( path => existsSync( path ) )
			.map( path => ( { url, html: readFileSync( path, 'utf8' ) } ) ), stored );
		this.routes++;
		this.capturedRoutes.add( url );
		// A late entrypoint is still worth localizing, even if its own reserve
		// would consume the entire tail. This exception is for its images only.
		if ( url === this.entrypoint && this.capturedRoutes.size === 1 && this.reserving && Date.now() >= this.deadline! ) {
			if ( this.entryImagesUntil === undefined ) {
				this.cancellation.abort(); // End any catalog fetches before the entrypoint exception.
				this.cancellation = new AbortController();
				this.entryImagesUntil = Date.now() + 1_000;
			}
		}
		this.pump();
	}

	/** Include saved routes that did not need a new browser capture. */
	includeCapturedRoutes( urls: Iterable< string > ): void {
		for ( const url of urls ) this.capturedRoutes.add( url );
		this.pump();
	}

	private get reserving(): boolean {
		return typeof this.budget === 'object' && ( this.budget.routeReserveMs ?? 0 ) > 0;
	}

	private get deadline(): number | undefined {
		return typeof this.budget === 'object' ? captureEnrichmentDeadline( this.budget, this.capturedRoutes.size ) : this.budget;
	}

	private get entryGraceActive(): boolean {
		return this.entryImagesUntil !== undefined && this.capturedRoutes.size === 1;
	}

	private scheduleCutoff( deadline: number ): void {
		clearTimeout( this.cutoffTimer );
		const remaining = deadline - Date.now();
		if ( remaining <= 0 ) {
			if ( this.pending.size ) this.cancellation.abort();
		} else if ( this.pending.size ) {
			this.cutoffTimer = setTimeout( () => this.pump(), Math.min( remaining, 2 ** 31 - 1 ) ).unref();
		}
	}

	/**
	 * Enqueue catalog image sources before any route is captured. A catalog
	 * names far more images than the captured routes render, and its sources
	 * are known once structured content is read, so they download during route
	 * capture rather than in the asset-verification tail of the budget.
	 */
	enqueueCatalog( pageUrl: string, sources: readonly string[] ): void {
		// Keep the caller's primary-first order even when several URLs name one original.
		for ( const source of sources ) {
			let original: string;
			try {
				const url = new URL( source, pageUrl );
				if ( ! /^https?:$/.test( url.protocol ) ) continue;
				original = resolvedImageOriginal( url.href, this.resolve );
			} catch { continue; }
			const aliases = this.catalog.get( original ) ?? new Set< string >();
			aliases.add( source );
			this.catalog.set( original, aliases );
		}
		this.pump();
	}

	private enqueue( documents: Array< { url: string; html: string } >, stored: ( resourceUrl: string ) => boolean ): void {
		for ( const record of collectAssets( documents, this.resolve, stored ) ) {
			const source = record.resolved_original;
			if ( this.seen.has( source ) ) continue;
			this.seen.add( source );
			if ( stored( source ) || this.stubs.get( source )?.status === 'success' ) continue;
			this.waiting.push( source );
			this.queued++;
		}
	}

	private pump(): void {
		const deadline = this.entryGraceActive ? this.entryImagesUntil : this.deadline;
		if ( this.reserving && ( this.cancellation.signal.aborted || Date.now() >= deadline! ) ) {
			this.scheduleCutoff( deadline! );
			return;
		}
		// Routes keep priority on the source only while new ones can start.
		const limit = this.admissionClosesAt !== undefined && Date.now() >= this.admissionClosesAt
			? Math.max( this.concurrency, SOURCE_REQUEST_GOVERNOR_DEFAULTS.concurrency )
			: this.concurrency;
		while ( this.pending.size < limit && this.waiting.length ) {
			this.start( this.waiting.shift()! );
		}
		if ( this.entryGraceActive ) {
			this.scheduleCutoff( deadline! );
			return;
		}
		// Use free slots in catalog order. Only downloads already in flight
		// can add more bytes once stored catalog media reaches the limit.
		for ( const [ source, aliases ] of this.catalog ) {
			// Leave in-flight originals (including shared route fetches) to count on completion.
			if ( this.pending.has( source ) ) continue;
			if ( this.catalogBytes >= this.catalogByteLimit ) {
				this.catalog.delete( source );
				for ( const alias of aliases ) this.catalogOmitted.add( alias );
				continue;
			}
			if ( this.pending.size >= limit ) break;
			if ( this.seen.has( source ) || this.stubs.get( source )?.status === 'success' ) {
				this.catalog.delete( source );
				this.countStoredCatalogBytes( source );
				continue;
			}
			this.seen.add( source );
			this.start( source );
		}
		if ( this.reserving ) this.scheduleCutoff( deadline! );
	}

	private start( source: string ): void {
		const task = this.fetch( source ).then( () => {
			if ( this.catalog.delete( source ) ) this.countStoredCatalogBytes( source );
		} ).finally( () => {
			this.pending.delete( source );
			this.pump();
		} );
		this.pending.set( source, task );
	}

	private countStoredCatalogBytes( source: string ): void {
		const stub = this.stubs.get( source );
		if ( stub?.status !== 'success' || ! stub.localPath ) return;
		const path = resolvePath( this.outputDir, stub.localPath );
		if ( ! pathWithin( this.outputDir, path ) || this.countedCatalogPaths.has( path ) ) return;
		const stat = statSync( path, { throwIfNoEntry: false } );
		if ( ! stat?.isFile() ) return;
		this.countedCatalogPaths.add( path );
		this.catalogBytes += stat.size;
	}

	private async fetch( source: string ): Promise< void > {
		const deadline = this.entryGraceActive ? this.entryImagesUntil : this.deadline;
		if ( deadline !== undefined && Date.now() >= deadline ) return;
		const startedAt = Date.now();
		const result = await downloadMedia( source, this.mediaDir, this.names, undefined, { preserveOriginal: true, deadline, signal: this.reserving ? this.cancellation.signal : undefined, preferredUrl: this.preferredUrl?.( source ) } );
		this.attempts++;
		this.attemptMs += Date.now() - startedAt;
		if ( ! result.localPath ) {
			this.failed++;
			return;
		}
		this.fetched++;
		this.bytes += result.bytes;
		this.stubs.markSuccess( source, relative( this.outputDir, result.localPath ) );
	}

	/**
	 * Fetch time still owed, at the observed cost per fetch and this queue's
	 * concurrency: `queuedMs` for what is waiting or in flight now, `perRouteMs`
	 * for what one more captured route adds on average. Zero until a fetch has
	 * finished, so admission is not held back on no evidence.
	 */
	backlog(): { queuedMs: number; perRouteMs: number } {
		if ( ! this.attempts ) return { queuedMs: 0, perRouteMs: 0 };
		const slotMs = this.attemptMs / this.attempts / this.concurrency;
		return { queuedMs: ( this.waiting.length + this.pending.size ) * slotMs, perRouteMs: this.routes ? ( this.queued / this.routes ) * slotMs : 0 };
	}

	/** Persist the fetched files' stubs and return the catalog references skipped for budget. */
	async drain(): Promise< ReadonlySet< string > > {
		const startedAt = Date.now();
		while ( this.pending.size ) await Promise.all( this.pending.values() );
		clearTimeout( this.cutoffTimer );
		this.stubs.flush();
		process.stderr.write(
			`[timing] asset-queue ${ JSON.stringify( { enqueued: this.seen.size, fetched: this.fetched, failed: this.failed, bytes: this.bytes, catalogOmitted: this.catalogOmitted.size, drainMs: Date.now() - startedAt } ) }\n`
		);
		return this.catalogOmitted;
	}
}
