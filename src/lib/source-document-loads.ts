/**
 * Which step of a capture made each source document load.
 *
 * A load is a page document this capture requested from the source: a main-frame
 * navigation (every redirect hop and reload included) or a document-only fetch.
 * Embedded frames and subresources are not page documents. A reuse is a step
 * that needed the route's document and rendered the response an earlier step of
 * the same identity already received, so it cost the source nothing.
 *
 * Purposes: `capture-<profile>`, `reference-<width>`, `device-check-<device>`
 * (one route's desktop/phone comparison), `device-probe-<device>` (the
 * entrypoint's site-level decision), the other named probes and renders, `retry`
 * (a repeat of a load the same step already made), or the stage that fetched it.
 * `docs/source-request-attribution.md` lists them.
 */
export type SourceDocumentCounts = Record< string, number >;

export interface SourceDocumentLoadSummary {
	loads: number;
	reused: number;
	/** Loads of every document, including ones outside `routes` (discovery, aliases, probes of unknown paths). */
	byPurpose: SourceDocumentCounts;
	/** Loads and reuses of each requested route, by purpose. */
	routes: Record< string, { loads: SourceDocumentCounts; reused: SourceDocumentCounts } >;
}

/** Bounds memory on very large sites; totals by purpose stay exact. */
const MAX_ROUTES = 10_000;

/** One document address: fragments never reach the source. */
function documentKey( url: string ): string {
	try { const parsed = new URL( url ); parsed.hash = ''; return parsed.href; } catch { return url; }
}

const sum = ( counts: Iterable< number > ) => [ ...counts ].reduce( ( total, count ) => total + count, 0 );

export class SourceDocumentLoads {
	private readonly totals = { loads: new Map< string, number >(), reused: new Map< string, number >() };
	private readonly routes = new Map< string, { loads: Map< string, number >; reused: Map< string, number > } >();

	record( kind: 'loads' | 'reused', purpose: string, route?: string ): void {
		const total = this.totals[ kind ];
		total.set( purpose, ( total.get( purpose ) ?? 0 ) + 1 );
		if ( ! route ) return;
		const key = documentKey( route );
		let counts = this.routes.get( key );
		if ( ! counts ) {
			if ( this.routes.size >= MAX_ROUTES ) return;
			this.routes.set( key, counts = { loads: new Map(), reused: new Map() } );
		}
		counts[ kind ].set( purpose, ( counts[ kind ].get( purpose ) ?? 0 ) + 1 );
	}

	route( url: string ): { loads: SourceDocumentCounts; reused: SourceDocumentCounts } {
		const counts = this.routes.get( documentKey( url ) );
		return { loads: Object.fromEntries( counts?.loads ?? [] ), reused: Object.fromEntries( counts?.reused ?? [] ) };
	}

	summary( urls: Iterable< string > ): SourceDocumentLoadSummary {
		return {
			loads: sum( this.totals.loads.values() ), reused: sum( this.totals.reused.values() ),
			byPurpose: Object.fromEntries( this.totals.loads ),
			routes: Object.fromEntries( [ ...urls ].map( url => [ url, this.route( url ) ] ) ),
		};
	}
}
