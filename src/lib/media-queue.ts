/**
 * Media as its own stage (#1701).
 *
 * Capture records media references it does not download inline (derived
 * template members) in one persisted queue, `media-queue.json`, next to
 * `website/`. Each entry gets a deterministic portable path when it is
 * queued, so the export can reference the file before it exists. The media
 * job runs after the export: it downloads each original once into
 * `deferred-media/` (outside the export generation), links it into
 * `website/` within the export budget, and records every file that still
 * fails or does not fit in the capture receipt's loss ledger. A re-run
 * resumes from the queue.
 */
import { isEmbeddedDocumentPath } from './embedded-document-path.js';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { safeFetch } from './media-fetch/safe-fetch.js';
import { portableResourcePath } from './portable-assets.js';
import { resolvedImageOriginal } from './image-assets.js';
import { releaseReferenceArtifacts, repinReferenceArtifact } from './fidelity/reference.js';
import { SourceRequestGovernors, THROTTLE_STATUSES, parseRetryAfter } from './source-request-governor.js';
import { MEDIA_QUEUE_SCHEMA } from './diagnostics/schemas.js';
import type { DiagnosticCode } from './diagnostics/codes.js';
import { isExportTimeOmission } from './capture-usability.js';
import { ASSET_EXCEEDS_TOTAL_BUDGET, assetExceedsTotalBudget, finalWebsiteSize, isBoxTreeSidecar, measureWebsite, type ExportTotalBudget } from './export-total-budget.js';

export const MEDIA_QUEUE_FILE = 'media-queue.json';
/** Stable store for downloaded files, outside the replaceable export generation. */
export const DEFERRED_MEDIA_DIR = 'deferred-media';
export const MEDIA_DOWNLOAD_FAILED = 'media_download_failed' as const satisfies DiagnosticCode;

export interface MediaQueueEntry {
	/** The URL the document references. */
	url: string;
	/** The rendition downloaded: the platform's original when it resolves one. */
	originalUrl: string;
	/** Portable path, relative to `website/` and to the output directory's stable store. */
	path: string;
	status: 'pending' | 'done' | 'failed';
	attempts: number;
	lastError?: string;
	httpStatus?: number;
	contentType?: string;
	bytes?: number;
}

export interface MediaQueue {
	schema: typeof MEDIA_QUEUE_SCHEMA;
	entries: MediaQueueEntry[];
}

export interface MediaJobReport {
	queue: string;
	total: number;
	done: number;
	failed: number;
	pending: number;
	/** Stored, but left out of `website/` to keep it within the export budget (`asset_exceeds_total_budget`). */
	dropped: number;
	downloaded: number;
	failures: Array< { url: string; status?: number; reason: string } >;
}

export interface MediaJobOptions {
	/** Every request goes through these per-origin governors. Default: a fresh set. */
	governors?: SourceRequestGovernors;
	/** Downloads in flight per origin. Default 4. */
	concurrencyPerOrigin?: number;
	/** Requests per file before it is reported failed. Default 4. */
	maxAttempts?: number;
	/** First backoff after a 5xx or transport failure; doubles per attempt. Default 1000 ms. */
	backoffMs?: number;
	/** Longest wait between attempts, `Retry-After` included. Default 60 s. */
	maxWaitMs?: number;
	timeoutMs?: number;
	maxBytes?: number;
	/** Stops the job; the queue is flushed and resumes on the next run. */
	signal?: AbortSignal;
	sleep?: ( ms: number ) => Promise< void >;
	log?: ( message: string ) => void;
}

const queuePath = ( outputDir: string ) => join( outputDir, MEDIA_QUEUE_FILE );

export function readMediaQueue( outputDir: string ): MediaQueue {
	try {
		const queue = JSON.parse( readFileSync( queuePath( outputDir ), 'utf8' ) ) as MediaQueue;
		if ( queue.schema === MEDIA_QUEUE_SCHEMA && Array.isArray( queue.entries ) ) return queue;
	} catch { /* Absent or unreadable: an empty queue. */ }
	return { schema: MEDIA_QUEUE_SCHEMA, entries: [] };
}

function writeAtomic( path: string, content: string | Buffer ): void {
	mkdirSync( dirname( path ), { recursive: true } );
	const temporary = `${ path }.${ process.pid }.tmp`;
	writeFileSync( temporary, content );
	renameSync( temporary, path );
}

function writeMediaQueue( outputDir: string, queue: MediaQueue ): void {
	writeAtomic( queuePath( outputDir ), `${ JSON.stringify( queue, null, 2 ) }\n` );
}

/** A deterministic portable path for an original URL; the extension comes from the URL, or from the response when the URL has none. */
export function deferredMediaPath( originalUrl: string ): string {
	const url = new URL( originalUrl );
	const hash = createHash( 'sha256' ).update( originalUrl ).digest( 'hex' ).slice( 0, 16 );
	let segment = url.pathname.split( '/' ).filter( Boolean ).at( -1 ) ?? '';
	try { segment = decodeURIComponent( segment ); } catch { /* Keep the raw segment. */ }
	const extension = /\.[a-z0-9]{2,5}$/i.exec( segment )?.[ 0 ] ?? '';
	const stem = segment.slice( 0, segment.length - extension.length ).replace( /[^A-Za-z0-9_-]+/g, '-' ).replace( /^-+|-+$/g, '' ).slice( 0, 80 ) || 'media';
	return `${ DEFERRED_MEDIA_DIR }/${ hash }/${ stem }${ extension.toLowerCase() }`;
}

/** Queue media references; returns how many were new. */
export function enqueueMedia( outputDir: string, urls: Iterable< string >, resolveOriginal?: ( url: string ) => string | undefined ): number {
	const queue = readMediaQueue( outputDir );
	const known = new Set( queue.entries.map( entry => entry.url ) );
	let added = 0;
	for ( const url of urls ) {
		if ( known.has( url ) || ! /^https?:/i.test( url ) ) continue;
		known.add( url );
		const originalUrl = resolvedImageOriginal( url, resolveOriginal );
		// A rendition of an original already queued shares its file.
		const sibling = queue.entries.find( entry => entry.originalUrl === originalUrl );
		queue.entries.push( { url, originalUrl, path: sibling?.path ?? deferredMediaPath( originalUrl ), status: sibling?.status === 'done' ? 'done' : 'pending', attempts: 0 } );
		added++;
	}
	if ( added ) writeMediaQueue( outputDir, queue );
	return added;
}

/** Take references out of the queue: another stage acquires them. */
export function dequeueMedia( outputDir: string, urls: ReadonlySet< string > ): void {
	const queue = readMediaQueue( outputDir );
	const entries = queue.entries.filter( entry => ! urls.has( entry.url ) );
	if ( entries.length < queue.entries.length ) writeMediaQueue( outputDir, { ...queue, entries } );
}

/** Referenced URL → portable URL, for the export. */
export function deferredMediaReferences( outputDir: string ): Map< string, string > {
	return new Map( readMediaQueue( outputDir ).entries.map( entry => [ entry.url, `/${ entry.path }` ] ) );
}

function linkIntoWebsite( outputDir: string, path: string ): void {
	const websiteDir = join( outputDir, 'website' );
	const source = join( outputDir, path );
	const target = join( websiteDir, path );
	if ( ! existsSync( websiteDir ) || ! existsSync( source ) || existsSync( target ) ) return;
	mkdirSync( dirname( target ), { recursive: true } );
	try { linkSync( source, target ); } catch { copyFileSync( source, target ); }
}

/** The export budget the capture receipt recorded, if any. */
function recordedExportBudget( outputDir: string ): ExportTotalBudget | undefined {
	try {
		return ( JSON.parse( readFileSync( join( outputDir, 'capture-receipt.json' ), 'utf8' ) ) as { exportBudget?: ExportTotalBudget } ).exportBudget;
	} catch {
		return undefined;
	}
}

/** Keep the acquisition queue for resume, but publish only uses that survived a timed export. */
function websiteQueue( outputDir: string, queue: MediaQueue ): MediaQueue {
	if ( ! queue.entries.length ) return queue;
	const receiptPath = join( outputDir, 'capture-receipt.json' );
	if ( ! existsSync( receiptPath ) ) return queue;
	const receipt = JSON.parse( readFileSync( receiptPath, 'utf8' ) ) as { discoveryDiagnostics?: Array< { code?: unknown; metrics?: Record< string, number > } > };
	if ( ! receipt.discoveryDiagnostics?.some( isExportTimeOmission ) ) return queue;
	const paths = new Set< string >();
	const scan = ( file: string ) => {
		if ( ! existsSync( file ) ) return;
		for ( const [ path ] of readFileSync( file, 'utf8' ).matchAll( /deferred-media\/[0-9a-f]{16}\/[\w.-]+/g ) ) paths.add( path );
	};
	const website = join( outputDir, 'website' );
	for ( const { path } of measureWebsite( website ).files ) {
		if ( ! path.startsWith( `${ DEFERRED_MEDIA_DIR }/` ) && /\.(?:html|css|json)$/.test( path ) ) scan( join( website, path ) );
	}
	for ( const report of [ 'interaction-states.json', 'scroll-states.json' ] ) scan( join( outputDir, report ) );
	return { ...queue, entries: queue.entries.filter( entry => paths.has( entry.path ) ) };
}

/**
 * Link completed files into the current `website/` generation (after each
 * export and after the media job). Files fill only the room the export left
 * under its budget, post-export reserve included, smallest first. Page media
 * (images, video, audio) goes first: when a file does not fit, box-tree
 * sidecars are removed, largest first, as export drops them. Linked documents
 * (PDFs and other downloads) go last and only into the room left, so they
 * never push out page media or sidecars. Within each group the largest files
 * are the ones left out, as export drops assets. A file left out stays stored
 * and is reported by `recordMediaLedger`.
 */
export function linkDeferredMedia( outputDir: string ): void {
	const websiteDir = join( outputDir, 'website' );
	if ( ! existsSync( websiteDir ) ) return;
	const contentTypes = new Map( websiteQueue( outputDir, readMediaQueue( outputDir ) ).entries.filter( entry => entry.status === 'done' ).map( entry => [ entry.path, entry.contentType ?? '' ] ) );
	const files = [ ...contentTypes ]
		.filter( ( [ path ] ) => existsSync( join( outputDir, path ) ) && ! existsSync( join( websiteDir, path ) ) )
		.map( ( [ path, contentType ] ) => ( { path, bytes: statSync( join( outputDir, path ) ).size, document: isLinkedDocument( path, contentType ) } ) )
		.sort( ( a, b ) => Number( a.document ) - Number( b.document ) || a.bytes - b.bytes || ( a.path < b.path ? -1 : a.path > b.path ? 1 : 0 ) );
	if ( ! files.length ) return;
	const budget = recordedExportBudget( outputDir );
	const website = budget && measureWebsite( websiteDir );
	let roomBytes = budget ? budget.maxTotalBytes - ( budget.reservedBytes ?? 0 ) - website!.totalBytes : Infinity;
	let roomFiles = budget ? budget.maxFiles - ( budget.reservedFiles ?? 0 ) - website!.files.length : Infinity;
	const sidecars = ( website?.files ?? [] ).filter( file => isBoxTreeSidecar( file.path ) )
		.sort( ( a, b ) => b.bytes - a.bytes || ( a.path < b.path ? -1 : a.path > b.path ? 1 : 0 ) );
	let sidecarBytes = sidecars.reduce( ( sum, file ) => sum + file.bytes, 0 );
	const evicted: string[] = [];
	for ( const { path, bytes, document } of files ) {
		const evictable = document ? { bytes: 0, files: 0 } : { bytes: sidecarBytes, files: sidecars.length };
		if ( bytes > roomBytes + evictable.bytes || roomFiles + evictable.files < 1 ) continue;
		while ( bytes > roomBytes || roomFiles < 1 ) {
			const sidecar = sidecars.shift()!;
			evicted.push( sidecar.path );
			roomBytes += sidecar.bytes;
			roomFiles += 1;
			sidecarBytes -= sidecar.bytes;
		}
		linkIntoWebsite( outputDir, path );
		roomBytes -= bytes;
		roomFiles -= 1;
	}
	evictFromWebsite( outputDir, evicted );
	if ( evicted.length ) recordDroppedBoxTrees( outputDir, evicted.length );
}

/** Remove `website/` files (paths relative to it) left out by the export budget, and the frozen reference's pins on them. */
function evictFromWebsite( outputDir: string, paths: readonly string[] ): void {
	releaseReferenceArtifacts( outputDir, paths.map( path => `website/${ path }` ) );
	for ( const path of paths ) rmSync( join( outputDir, 'website', path ) );
}

/** Add box-tree sidecars removed after export to the export's `droppedBoxTrees`. */
function recordDroppedBoxTrees( outputDir: string, count: number, why = 'to keep queued media within' ): void {
	const receiptPath = join( outputDir, 'capture-receipt.json' );
	const before = readFileSync( receiptPath, 'utf8' );
	const receipt = JSON.parse( before ) as { exportBudget: ExportTotalBudget & { droppedBoxTrees?: number } };
	receipt.exportBudget.droppedBoxTrees = ( receipt.exportBudget.droppedBoxTrees ?? 0 ) + count;
	const after = `${ JSON.stringify( receipt, null, 2 ) }\n`;
	writeAtomic( receiptPath, after );
	repinReferenceArtifact( outputDir, 'capture-receipt.json', before, after );
	process.stderr.write( `[budget] dropped ${ count } box-tree sidecars after export ${ why } the ${ receipt.exportBudget.maxTotalBytes }-byte export budget\n` );
}

/**
 * The last guard on the documented invariant: the `website/` the importer
 * stages stays within the export budget (`maxTotalBytes`, `maxFiles`).
 *
 * Export budgets what it writes and keeps `POST_EXPORT_RESERVE` free; the
 * media stage fills only the room left. Files written after export (homepage
 * preview, source findings, motion scripts, queued media) are not re-planned,
 * so call this after the last writer. It measures the real `website/` against
 * the full budget (the reserve is spent by then) and, when it is over, removes
 * the units that can leave without rewriting a page, in the export's order:
 *
 * 1. Box-tree sidecars (optional geometry evidence), largest first, counted
 *    in `exportBudget.droppedBoxTrees`.
 * 2. Linked queued media (`deferred-media/`): linked documents before page
 *    media, largest first within each. The stored copy stays outside
 *    `website/`, and each file is reported as `asset_exceeds_total_budget`;
 *    the importer resolves its references to the source URL.
 *
 * Pages and export assets cannot leave without a new export; an overshoot in
 * them is recorded (`exportBudget.final.withinBudget: false`) and logged.
 * Returns the receipt's `exportBudget.final`, or undefined without a budget.
 */
export function enforceWebsiteBudget( outputDir: string, captureReceiptPath = join( outputDir, 'capture-receipt.json' ) ): { totalBytes: number; files: number; withinBudget: boolean } | undefined {
	const websiteDir = join( outputDir, 'website' );
	let budget: ExportTotalBudget | undefined;
	try {
		budget = ( JSON.parse( readFileSync( captureReceiptPath, 'utf8' ) ) as { exportBudget?: ExportTotalBudget } ).exportBudget;
	} catch {
		return undefined;
	}
	if ( ! budget || ! existsSync( websiteDir ) ) return undefined;
	const website = measureWebsite( websiteDir );
	let excessBytes = website.totalBytes - budget.maxTotalBytes;
	let excessFiles = website.files.length - budget.maxFiles;
	let droppedBoxTrees = 0;
	let droppedMedia = 0;
	const evicted: string[] = [];
	if ( excessBytes > 0 || excessFiles > 0 ) {
		const compare = ( a: { path: string; bytes: number }, b: { path: string; bytes: number } ) => b.bytes - a.bytes || ( a.path < b.path ? -1 : a.path > b.path ? 1 : 0 );
		const contentTypes = new Map( readMediaQueue( outputDir ).entries.filter( entry => entry.status === 'done' ).map( entry => [ entry.path, entry.contentType ?? '' ] ) );
		const sidecars = website.files.filter( file => isBoxTreeSidecar( file.path ) ).sort( compare );
		const media = website.files.filter( file => contentTypes.has( file.path ) && existsSync( join( outputDir, file.path ) ) )
			.map( file => ( { ...file, document: isLinkedDocument( file.path, contentTypes.get( file.path )! ) } ) )
			.sort( ( a, b ) => Number( b.document ) - Number( a.document ) || compare( a, b ) );
		for ( const [ kind, file ] of [ ...sidecars.map( file => [ 'sidecar', file ] as const ), ...media.map( file => [ 'media', file ] as const ) ] ) {
			if ( excessBytes <= 0 && excessFiles <= 0 ) break;
			evicted.push( file.path );
			excessBytes -= file.bytes;
			excessFiles -= 1;
			if ( kind === 'sidecar' ) droppedBoxTrees++;
			else droppedMedia++;
		}
	}
	evictFromWebsite( outputDir, evicted );
	if ( droppedBoxTrees ) recordDroppedBoxTrees( outputDir, droppedBoxTrees, 'to keep website/ within' );
	if ( droppedMedia ) {
		process.stderr.write( `[budget] left ${ droppedMedia } queued media files out of website/ after export to keep it within the ${ budget.maxTotalBytes }-byte export budget\n` );
		recordMediaLedger( outputDir );
	}
	const before = readFileSync( captureReceiptPath, 'utf8' );
	const receipt = JSON.parse( before ) as { exportBudget: ExportTotalBudget & { final?: unknown } };
	const final = finalWebsiteSize( websiteDir, receipt.exportBudget );
	receipt.exportBudget.final = final;
	const after = `${ JSON.stringify( receipt, null, 2 ) }\n`;
	writeAtomic( captureReceiptPath, after );
	repinReferenceArtifact( outputDir, relative( outputDir, captureReceiptPath ).split( '\\' ).join( '/' ), before, after );
	if ( ! final.withinBudget ) process.stderr.write( `[budget] website is ${ final.totalBytes } bytes in ${ final.files } files, over the ${ budget.maxTotalBytes }-byte, ${ budget.maxFiles }-file export budget, after dropping every sidecar and queued media file\n` );
	return final;
}

/** Completed entries whose file is not in `website/`: the export budget left them out. */
function droppedEntries( outputDir: string, queue: MediaQueue ): MediaQueueEntry[] {
	const websiteDir = join( outputDir, 'website' );
	if ( ! existsSync( websiteDir ) ) return [];
	return queue.entries.filter( entry => entry.status === 'done' && existsSync( join( outputDir, entry.path ) ) && ! existsSync( join( websiteDir, entry.path ) ) );
}

/** Rewrite exported HTML references from provisional extensionless paths to their final names. */
function renameWebsiteReferences( outputDir: string, renames: ReadonlyMap< string, string > ): void {
	if ( ! renames.size ) return;
	const visit = ( directory: string ): void => {
		if ( ! existsSync( directory ) ) return;
		for ( const entry of readdirSync( directory, { withFileTypes: true } ) ) {
			const path = join( directory, entry.name );
			if ( entry.isDirectory() ) { if ( entry.name !== DEFERRED_MEDIA_DIR ) visit( path ); continue; }
			if ( ! entry.name.endsWith( '.html' ) || isEmbeddedDocumentPath( relative( join( outputDir, 'website' ), path ).replace( /\\/g, '/' ) ) ) continue;
			const html = readFileSync( path, 'utf8' );
			const next = html.replace( new RegExp( `/${ DEFERRED_MEDIA_DIR }/[0-9a-f]{16}/[A-Za-z0-9_-]+(?![A-Za-z0-9._-])`, 'g' ), reference => renames.get( reference ) ?? reference );
			if ( next === html ) continue;
			writeFileSync( path, next );
			repinReferenceArtifact( outputDir, relative( outputDir, path ), html, next );
		}
	};
	visit( join( outputDir, 'website' ) );
}

/** Write the queue outcome into the capture receipt: a `media` summary, one loss row per failed file and one per file the export budget left out. */
export function recordMediaLedger( outputDir: string, job?: MediaJobReport ): void {
	const receiptPath = join( outputDir, 'capture-receipt.json' );
	if ( ! existsSync( receiptPath ) ) return;
	const queue = readMediaQueue( outputDir );
	const published = websiteQueue( outputDir, queue );
	const report = published === queue && job ? job : summarize( outputDir, published, 0 );
	if ( ! report.total ) return;
	const before = readFileSync( receiptPath, 'utf8' );
	const receipt = JSON.parse( before ) as { media?: unknown; exportBudget?: ExportTotalBudget & { final?: unknown }; discoveryDiagnostics?: Array< { code: string; url?: string } > };
	const { downloaded: _downloaded, ...media } = report;
	receipt.media = media;
	const queued = new Set( queue.entries.map( entry => entry.url ) );
	const budget = receipt.exportBudget;
	// The media stage ran after the final size was recorded.
	if ( budget?.final ) budget.final = finalWebsiteSize( join( outputDir, 'website' ), budget );
	receipt.discoveryDiagnostics = [
		...( receipt.discoveryDiagnostics ?? [] ).filter( row => row.code !== MEDIA_DOWNLOAD_FAILED && ! ( row.code === ASSET_EXCEEDS_TOTAL_BUDGET && queued.has( row.url! ) ) ),
		...( budget ? droppedEntries( outputDir, published ).map( entry => assetExceedsTotalBudget( entry.url, statSync( join( outputDir, entry.path ) ).size, budget ) ) : [] ),
		...report.failures.map( failure => ( {
			code: MEDIA_DOWNLOAD_FAILED, url: failure.url, reason: failure.reason, unit: 'asset', severity: 'error',
			...( failure.status ? { metrics: { status: failure.status } } : {} ),
		} ) ),
	];
	const after = `${ JSON.stringify( receipt, null, 2 ) }\n`;
	writeAtomic( receiptPath, after );
	// The reference stage pinned the receipt before this stage ran.
	repinReferenceArtifact( outputDir, 'capture-receipt.json', before, after );
}

function summarize( outputDir: string, queue: MediaQueue, downloaded: number ): MediaJobReport {
	const count = ( status: MediaQueueEntry[ 'status' ] ) => queue.entries.filter( entry => entry.status === status ).length;
	return {
		queue: MEDIA_QUEUE_FILE, total: queue.entries.length, done: count( 'done' ), failed: count( 'failed' ), pending: count( 'pending' ), dropped: droppedEntries( outputDir, queue ).length, downloaded,
		failures: queue.entries.filter( entry => entry.status === 'failed' ).map( entry => ( {
			url: entry.url, ...( entry.httpStatus ? { status: entry.httpStatus } : {} ), reason: entry.lastError ?? 'download failed',
		} ) ),
	};
}

/** A stored file no page renders (PDFs and other downloads), by its content type, or its extension when the response had none. */
function isLinkedDocument( path: string, contentType: string ): boolean {
	return contentType ? ! /^(?:image|video|audio)\//i.test( contentType ) : /\.(?:pdf|docx?)$/i.test( path );
}

// Capture defers linked document downloads (`isDocumentDownloadLink`) with media.
const MEDIA_CONTENT_TYPE = /^(?:image|video|audio)\/|^application\/(?:octet-stream|pdf|msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document)$|^$/i;

/**
 * Download every pending or failed queue entry. Requests go through the
 * source request governors; 429/503 wait for `Retry-After`, other 5xx and
 * transport failures back off exponentially, both bounded by `maxAttempts`.
 */
export async function runMediaQueue( outputDir: string, options: MediaJobOptions = {} ): Promise< MediaJobReport > {
	const queue = readMediaQueue( outputDir );
	const governors = options.governors ?? new SourceRequestGovernors();
	const maxAttempts = options.maxAttempts ?? 4;
	const backoffMs = options.backoffMs ?? 1000;
	const maxWaitMs = options.maxWaitMs ?? 60_000;
	const sleep = options.sleep ?? ( ( ms: number ) => new Promise< void >( resolve => setTimeout( resolve, ms ) ) );
	const signal = options.signal;
	const renames = new Map< string, string >();
	let downloaded = 0;
	let flushedAt = Date.now();
	const flush = ( force = false ) => {
		if ( ! force && Date.now() - flushedAt < 2000 ) return;
		writeMediaQueue( outputDir, queue );
		flushedAt = Date.now();
	};

	// One download per file: renditions sharing an original share its entries.
	const groups = new Map< string, MediaQueueEntry[] >();
	for ( const entry of queue.entries ) groups.set( entry.path, [ ...( groups.get( entry.path ) ?? [] ), entry ] );
	const work: MediaQueueEntry[][] = [];
	for ( const entries of groups.values() ) {
		// Stored files are complete (written atomically), including one stored just before an interruption.
		if ( existsSync( join( outputDir, entries[ 0 ]!.path ) ) ) { for ( const entry of entries ) entry.status = 'done'; continue; }
		work.push( entries );
	}

	const download = async ( entries: MediaQueueEntry[] ): Promise< void > => {
		const first = entries[ 0 ]!;
		const update = ( patch: Partial< MediaQueueEntry > ) => { for ( const entry of entries ) Object.assign( entry, patch ); };
		const candidates = [ ...new Set( [ first.originalUrl, first.url ] ) ];
		let lastError = 'download failed';
		let lastStatus: number | undefined;
		for ( const candidate of candidates ) {
			let retryable = false;
			for ( let attempt = 1; attempt <= maxAttempts; attempt++ ) {
				if ( signal?.aborted ) return;
				update( { attempts: first.attempts + 1 } );
				let wait = Math.min( maxWaitMs, backoffMs * 2 ** ( attempt - 1 ) );
				try {
					const response = await safeFetch( candidate, { governors, category: 'asset-original', timeoutMs: options.timeoutMs ?? 60_000, maxBytes: options.maxBytes ?? 100 * 1024 * 1024, ...( signal ? { signal } : {} ) } );
					lastStatus = response.status;
					const contentType = ( response.headers.get( 'content-type' ) ?? '' ).split( ';', 1 )[ 0 ]!.trim().toLowerCase();
					if ( response.status >= 200 && response.status < 300 && response.body.length > 0 && MEDIA_CONTENT_TYPE.test( contentType ) ) {
						const path = /\.[a-z0-9]{2,5}$/i.test( first.path ) ? first.path : portableResourcePath( first.path, contentType ) ?? first.path;
						if ( path !== first.path ) renames.set( `/${ first.path }`, `/${ path }` );
						writeAtomic( join( outputDir, path ), response.body );
						update( { path, status: 'done', contentType, bytes: response.body.length, httpStatus: response.status, lastError: undefined } );
						downloaded++;
						return;
					}
					if ( response.status >= 200 && response.status < 300 ) {
						lastError = response.body.length ? `unsupported content type ${ contentType || 'unknown' }` : 'empty response body';
						retryable = false;
					} else {
						lastError = `HTTP ${ response.status }`;
						retryable = response.status === 408 || THROTTLE_STATUSES.has( response.status ) || response.status >= 500;
						const retryAfter = response.headers.get( 'retry-after' );
						if ( retryAfter !== null || THROTTLE_STATUSES.has( response.status ) ) wait = parseRetryAfter( retryAfter, { fallbackMs: wait, maxMs: maxWaitMs } );
					}
				} catch ( error ) {
					if ( signal?.aborted ) return;
					lastError = error instanceof Error ? error.message : String( error );
					lastStatus = undefined;
					retryable = ! /ssrf|exceeds max|blocked/i.test( `${ error instanceof Error ? error.name : '' } ${ lastError }` );
				}
				if ( ! retryable || attempt === maxAttempts ) break;
				await sleep( wait );
			}
			// Exhausted retries are final; a refused original (4xx) falls back to the referenced rendition.
			if ( retryable ) break;
		}
		update( { status: 'failed', lastError, httpStatus: lastStatus } );
		flush();
	};

	const byOrigin = new Map< string, MediaQueueEntry[][] >();
	for ( const entries of work ) {
		const origin = new URL( entries[ 0 ]!.originalUrl ).origin;
		byOrigin.set( origin, [ ...( byOrigin.get( origin ) ?? [] ), entries ] );
	}
	const concurrency = Math.max( 1, options.concurrencyPerOrigin ?? 4 );
	try {
		await Promise.all( [ ...byOrigin.values() ].map( pending => Promise.all( Array.from( { length: Math.min( concurrency, pending.length ) }, async () => {
			for ( let next = pending.shift(); next && ! signal?.aborted; next = pending.shift() ) {
				await download( next );
				flush();
			}
		} ) ) ) );
	} finally {
		flush( true );
		renameWebsiteReferences( outputDir, renames );
		linkDeferredMedia( outputDir );
	}
	enforceWebsiteBudget( outputDir );
	const report = summarize( outputDir, queue, downloaded );
	recordMediaLedger( outputDir, report );
	options.log?.( `[media] ${ report.done }/${ report.total } stored (${ downloaded } downloaded), ${ report.dropped } over the export budget, ${ report.failed } failed, ${ report.pending } pending` );
	return report;
}
