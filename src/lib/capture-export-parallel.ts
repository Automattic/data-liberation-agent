import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { findAdapter } from '../adapters/index.js';
import type { CollectedRoute, FailedRouteCollection, ScreenshotManifest } from './capture-export-collection.js';
import { exportEntrypointRoutes, hasExportableDocument } from './capture-export-time-budget.js';
import { platformOmittedRoutes } from './capture-usability.js';
import { routeInScope, scopedRouteKey } from './url/route-scope.js';
import { sameHttpSite } from './screenshot/same-origin.js';
import type { ExportCaptureOptions } from './capture-export.js';
import { runtimeMemoryLimit } from './screenshot/route-admission.js';

/** A route collection holds a few parsed copies of a large builder page; workers use at most a quarter of memory. */
const WORKER_MEMORY_BYTES = 1.5 * 1024 ** 3;
const MAX_WORKERS = 8;
/** Below this, starting workers (each loads the export modules) costs more than collecting inline. */
export const MIN_PARALLEL_ROUTES = 8;

export interface PrecollectedRoutes {
	routes: Map< string, CollectedRoute | FailedRouteCollection >;
	/** Remove the collected pages once the export has staged its own copies. */
	release(): void;
}

/**
 * Find the route worker. `moduleUrl` is this module's `import.meta.url` and
 * `runningFile` is the file Node runs. They differ only in the capture-engine
 * bundle: its build points `import.meta.url` at this module's source file under
 * src/, but tsc writes the built worker under dist/.
 */
export function routeWorkerScript( moduleUrl: string, runningFile: string ): { url: URL; tsx: boolean } | undefined {
	// Running from source (tests, `npm run liberate`), the worker is loaded through tsx.
	if ( runningFile.endsWith( '.ts' ) ) return { url: new URL( './capture-export-route-worker.ts', moduleUrl ), tsx: true };
	const url = new URL( moduleUrl.endsWith( '.ts' ) ? '../../dist/lib/capture-export-route-worker.js' : './capture-export-route-worker.js', moduleUrl );
	// Without a built worker (a bundle copied on its own), the export collects inline.
	return existsSync( fileURLToPath( url ) ) ? { url, tsx: false } : undefined;
}

/**
 * Collect a browser capture's routes in worker threads before export. Each
 * route is independent (see `collectCapturedRoute`), and collection is most of
 * an export's CPU, so this is where export uses the machine's cores. The
 * export itself stays synchronous and consumes the results; a route a worker
 * did not return is collected inline by the export as before.
 */
export async function precollectCapturedRoutes( options: ExportCaptureOptions ): Promise< PrecollectedRoutes | undefined > {
	// HTTP input and embedded documents carry state the worker does not rebuild.
	if ( options.input || options.embeddedDocuments || options.embeddedDocumentAssets ) return undefined;
	const hooks = findAdapter( options.platform )?.liberation;
	if ( options.resolveDocumentSelection && options.resolveDocumentSelection !== hooks?.documentSelection ) return undefined;
	if ( options.normalizeExportDocument && options.normalizeExportDocument !== hooks?.normalizeExportDocument ) return undefined;
	const manifestPath = join( options.outputDir, 'screenshots', 'manifest.json' );
	if ( ! existsSync( manifestPath ) ) return undefined;
	const entries = Object.entries( ( JSON.parse( readFileSync( manifestPath, 'utf8' ) ) as ScreenshotManifest ).entries );
	const timeBudget = options.exportTimeBudget;
	const platformOmissions = new Set( timeBudget ? platformOmittedRoutes( options.discoveryDiagnostics ).map( url => scopedRouteKey( url, options.routeScope ) ) : [] );
	const entrypoints = timeBudget && exportEntrypointRoutes( entries, options.sourceUrl );
	const pending = entries.flatMap( ( [ url, entry ], ordinal ) => entry.html && ( ! timeBudget ||
		( hasExportableDocument( entry ) && sameHttpSite( url, options.sourceUrl ) && routeInScope( url, options.routeScope ) && ! platformOmissions.has( scopedRouteKey( url, options.routeScope ) ) ) ) ? [ { url, ordinal } ] : [] );
	if ( entrypoints ) pending.sort( ( a, b ) => Number( entrypoints.has( b.url ) ) - Number( entrypoints.has( a.url ) ) );
	if ( pending.length < MIN_PARALLEL_ROUTES ) return undefined;
	const workers = Math.min( pending.length, MAX_WORKERS, availableParallelism() - 1, Math.floor( runtimeMemoryLimit() / 4 / WORKER_MEMORY_BYTES ) );
	if ( workers < 2 ) return undefined;
	const script = routeWorkerScript( import.meta.url, import.meta.filename );
	if ( ! script ) return undefined;
	const dir = mkdtempSync( join( tmpdir(), 'export-routes-' ) );
	const release = () => rmSync( dir, { recursive: true, force: true } );
	const routes = new Map< string, CollectedRoute | FailedRouteCollection >();
	const startedAt = Date.now();
	const { structuredContent, routeScope, failures, deviceMode, limits, outputDir, sourceUrl } = options;
	const workerData = { options: { structuredContent, routeScope, failures, deviceMode, limits, outputDir, sourceUrl }, platform: options.platform, dir, normalize: Boolean( options.normalizeExportDocument ) };
	try {
		structuredClone( workerData );
	} catch {
		// Options carrying functions cannot reach a worker; the export collects inline.
		release();
		return undefined;
	}
	let next = 0;
	// A route whose worker died before returning it, handed once to a surviving worker.
	const orphaned: number[] = [];
	const retried = new Set< number >();
	const waiting = new Set< () => void >();
	let active = 0;
	let activeEntrypoints = 0;
	const resumeWaiting = () => {
		for ( const send of [ ...waiting ] ) send();
	};
	const run = () => new Promise< void >( done => {
		let worker: Worker;
		try {
			worker = new Worker( script.url, { workerData, ...( script.tsx ? { execArgv: [ '--import', 'tsx' ] } : {} ) } );
		} catch ( error ) {
			process.stderr.write( `[export] route worker failed to start: ${ ( error as Error ).message }\n` );
			done();
			return;
		}
		let inFlight: number | undefined;
		const send = () => {
			waiting.delete( send );
			while ( orphaned.length || next < pending.length ) {
				const index = orphaned[ 0 ] ?? next;
				const { url, ordinal } = pending[ index ];
				const entrypoint = entrypoints?.has( url ) ?? false;
				// Measure the entry page before admitting other work. Keep idle workers
				// ready so startup can overlap entry collection.
				if ( ! entrypoint && activeEntrypoints ) { waiting.add( send ); return; }
				if ( orphaned.length ) orphaned.shift();
				else next++;
				if ( timeBudget && ! timeBudget.fits( entrypoint, active ) ) { timeBudget.omit( url ); continue; }
				inFlight = index;
				active++;
				if ( entrypoint ) activeEntrypoints++;
				worker.postMessage( { url, ordinal } );
				return;
			}
			void worker.terminate();
		};
		const finish = () => {
			if ( inFlight === undefined ) return;
			active--;
			if ( entrypoints?.has( pending[ inFlight ].url ) ) activeEntrypoints--;
			inFlight = undefined;
		};
		worker.on( 'message', ( { url, route, ms }: { url: string; route: CollectedRoute | FailedRouteCollection; ms: number } ) => {
			const { ordinal } = pending[ inFlight! ]!;
			process.stderr.write( `[export] route ${ ordinal + 1 }/${ entries.length } ${ ms }ms ${ url }\n` );
			routes.set( url, route );
			timeBudget?.collected( ms );
			finish();
			send();
			resumeWaiting();
		} );
		// A worker that dies hands its in-flight route to a surviving worker once
		// (a route that kills two workers is left to the export's inline collection).
		worker.on( 'error', ( error: Error ) => {
			process.stderr.write( `[export] route worker stopped: ${ error.message }\n` );
			if ( inFlight !== undefined && ! retried.has( inFlight ) ) { retried.add( inFlight ); orphaned.push( inFlight ); }
		} );
		worker.on( 'exit', () => {
			waiting.delete( send );
			finish();
			resumeWaiting();
			done();
		} );
		send();
	} );
	try {
		await Promise.all( Array.from( { length: workers }, run ) );
	} catch ( error ) {
		release();
		throw error; // failure-class: programmer
	}
	process.stderr.write( `[timing] route-collection ${ Date.now() - startedAt }ms (${ routes.size } of ${ pending.length } routes, ${ workers } workers)\n` );
	return { routes, release };
}
