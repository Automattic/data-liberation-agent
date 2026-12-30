import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve as resolvePath } from 'node:path';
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
 * instead of after the time budget is spent. Fetches go through the source
 * origin's governor and land in the MediaStubStore under media/, where
 * `captureAssets()` reuses URL-owned local bytes. At most `concurrency`
 * fetches run at once, below the governor's limit, so route navigation keeps
 * priority on the source. Once stored catalog bytes reach the media allowance,
 * the queue drops only the remaining catalog references. Verification, decoding
 * and portability stay with `captureAssets()`; this queue only fetches.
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
	private catalogPending = false;
	private readonly pending = new Map< string, Promise< void > >();
	private fetched = 0;
	private failed = 0;
	private bytes = 0;
	private routes = 0;
	private queued = 0;
	private attempts = 0;
	private attemptMs = 0;

	constructor(
		private readonly outputDir: string,
		private readonly deadline?: number,
		private readonly resolve?: Parameters< typeof collectAssets >[ 1 ],
		private readonly concurrency = 2,
		/** Epoch ms after which no route starts: downloads then take the origin's full concurrency. */
		private readonly admissionClosesAt?: number,
		private readonly catalogByteLimit = resolvePortableMediaTotalBytes()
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
		this.pump();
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
		// Routes keep priority on the source only while new ones can start.
		const limit = this.admissionClosesAt !== undefined && Date.now() >= this.admissionClosesAt
			? Math.max( this.concurrency, SOURCE_REQUEST_GOVERNOR_DEFAULTS.concurrency )
			: this.concurrency;
		while ( this.pending.size < limit && this.waiting.length ) {
			this.start( this.waiting.shift()! );
		}
		// Don't speculate about sizes: one catalog fetch can cross the limit,
		// but no next catalog fetch starts until its stored size is known.
		if ( this.catalogPending || this.pending.size >= limit ) return;
		for ( const [ source, aliases ] of this.catalog ) {
			// A route fetch of this same original may already be in flight.
			if ( this.catalogBytes < this.catalogByteLimit && this.pending.has( source ) ) return;
			this.catalog.delete( source );
			if ( this.catalogBytes >= this.catalogByteLimit ) {
				for ( const alias of aliases ) this.catalogOmitted.add( alias );
				continue;
			}
			if ( this.seen.has( source ) || this.stubs.get( source )?.status === 'success' ) {
				this.countStoredCatalogBytes( source );
				continue;
			}
			this.seen.add( source );
			this.catalogPending = true;
			this.start( source, true );
			break;
		}
	}

	private start( source: string, catalog = false ): void {
		const task = this.fetch( source ).then( () => {
			if ( catalog ) this.countStoredCatalogBytes( source );
		} ).finally( () => {
			if ( catalog ) this.catalogPending = false;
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
		if ( this.deadline !== undefined && Date.now() >= this.deadline ) return;
		const startedAt = Date.now();
		const result = await downloadMedia( source, this.mediaDir, this.names, undefined, { preserveOriginal: true, deadline: this.deadline } );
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
		this.stubs.flush();
		process.stderr.write(
			`[timing] asset-queue ${ JSON.stringify( { enqueued: this.seen.size, fetched: this.fetched, failed: this.failed, bytes: this.bytes, catalogOmitted: this.catalogOmitted.size, drainMs: Date.now() - startedAt } ) }\n`
		);
		return this.catalogOmitted;
	}
}
