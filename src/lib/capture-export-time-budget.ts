import type { CaptureManifestEntry } from './capture-export-collection.js';
import type { RouteDiagnostic } from './capture-export-routes.js';
import { ROUTE_CAPTURE_SKIPPED_BUDGET } from './capture-usability.js';
import { normalizedUrl } from './url/route-key.js';

export function hasExportableDocument( entry: CaptureManifestEntry ): boolean {
	return Boolean( entry.html && ! entry.redirectedTo && ! entry.externalRedirect && ! entry.sourceAbsentStatus );
}

/** Include the source's redirect target or declared canonical homepage when applicable. */
export function exportEntrypointRoutes( entries: [ string, CaptureManifestEntry ][], sourceUrl: string ): Set< string > {
	const sourceKey = normalizedUrl( sourceUrl );
	const source = entries.filter( ( [ url ] ) => normalizedUrl( url ) === sourceKey );
	const targets = new Set( source.flatMap( ( [ , entry ] ) => entry.redirectedTo ? [ normalizedUrl( entry.redirectedTo ) ] : [] ) );
	const needCanonical = ! source.some( ( [ , entry ] ) => hasExportableDocument( entry ) ) && ! targets.size;
	return new Set( entries.flatMap( ( [ url, entry ] ) => {
		const key = normalizedUrl( url );
		const canonical = entry.metadata?.openGraph?.[ 'og:url' ];
		return key === sourceKey || targets.has( key ) ||
			( needCanonical && canonical && URL.canParse( canonical, url ) && normalizedUrl( new URL( canonical, url ).href ) === sourceKey ) ? [ url ] : [];
	} ) );
}

// A 64-route builder export spent 130s collecting and 120s on subsequent
// stages. Reserve more than that measured ratio to allow for variation.
const FINISH_TO_COLLECTION_RATIO = 1.25;

export interface ExportTimeWindow {
	deadline: number;
	startedAt: number;
	now?: () => number;
}

/** Admission cutoff, not an interrupt: admitted pages must finish and publish together. */
export class ExportTimeBudget {
	readonly now: () => number;
	readonly #skipped = new Map< string, RouteDiagnostic >();
	#elapsed = 0;
	#completed = 0;
	#sealed = false;
	#cutoffAt?: number;

	constructor( private readonly window: ExportTimeWindow ) {
		this.now = window.now ?? Date.now;
	}

	fits( entrypoint: boolean, inFlight = 0 ): boolean {
		if ( entrypoint || this.#sealed ) return true;
		if ( this.#cutoffAt !== undefined ) return false;
		const now = this.now();
		const average = this.#completed ? this.#elapsed / this.#completed : 0;
		// Leave room to finish every admitted page, including the proposed one.
		const finish = FINISH_TO_COLLECTION_RATIO * ( this.#elapsed + average * ( inFlight + 1 ) );
		if ( now < this.window.deadline && now + average + finish <= this.window.deadline ) return true;
		this.#cutoffAt = now;
		return false;
	}

	collected( ms: number ): void {
		this.#elapsed += ms;
		this.#completed++;
	}

	omit( url: string ): void {
		this.#skipped.set( url, {
			code: ROUTE_CAPTURE_SKIPPED_BUDGET, url, reason: 'export time budget: not enough time to collect and publish this route',
			unit: 'route', severity: 'error', metrics: { exportTimeBudget: 1 },
		} );
	}

	finding( url: string ): RouteDiagnostic | undefined {
		return this.#skipped.get( url );
	}

	seal( routeCount: number ): void {
		if ( this.#sealed ) return;
		this.#sealed = true;
		if ( this.#skipped.size ) process.stderr.write( `[budget] export: ${ this.#skipped.size } of ${ routeCount } routes left out after ${ this.#cutoffAt! - this.window.startedAt }ms\n` );
	}
}
