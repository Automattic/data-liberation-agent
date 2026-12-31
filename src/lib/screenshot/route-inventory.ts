/**
 * Route inventory: the first capture phase.
 *
 * Turns the caller's URL list into the queue the pool starts from: same-origin
 * enforcement, route-scope filtering, type filtering and sampling, linked
 * frontier admission, and the time budget's entrypoint-first ordering.
 */
import { classifyUrl, type UrlType } from '../extraction/sitemap.js';
import type { RouteDiagnostic } from '../capture-export-routes.js';
import { RouteTimeBudget } from '../capture-time-budget.js';
import { RouteSpellings, routeInScope, validateRouteScope } from '../url/route-scope.js';
import { documentRequestUrl } from '../url/route-key.js';
import { isSourceCaptureUrl } from './absent-document.js';
import { LinkedFrontier } from './linked-frontier.js';
import { enforceSameOrigin, offOriginUrls } from './same-origin.js';
import type { RouteInventoryConfig, SourceAccessConfig } from './types.js';

/** Routes sampled for the site-analysis aggregate. */
export const ANALYSIS_SAMPLE_LIMIT = 1;

/** The queue the capture starts from, and the identities derived from it. */
export interface RouteInventory {
	/** The route queue; the pool appends admitted links and aliases to it. */
	urls: string[];
	/** `primaryUrl` with a protocol, or null when none was given. */
	primaryRef: string | null;
	/** The entry route: the source capture URL, else the first route. */
	entrypoint: string | undefined;
	/** The URL a source session is harvested from. */
	entryUrl: string;
	/** Origin the captured resource store resolves relative URLs against. */
	baseUrl: string;
	representativeAnalysisUrl: string | null;
	frontier?: LinkedFrontier;
	routeBudget?: RouteTimeBudget;
	/** The published address each route is requested at. */
	spellings: RouteSpellings;
	/** Route findings for the capture result; later phases append to it. */
	routeDiagnostics: RouteDiagnostic[];
}

export function planRouteInventory( inventory: RouteInventoryConfig, source: Pick< SourceAccessConfig, 'routeScope' | 'routeSpellings' >, startTime: number ): RouteInventory {
	// Normalize `primaryUrl` to include a protocol — callers sometimes pass
	// the bare hostname the user typed (e.g. `maus.com`), matching the
	// forgiving convention in fetchSitemap.
	const primaryRef = inventory.primaryUrl
		? inventory.primaryUrl.includes( '://' )
			? inventory.primaryUrl
			: `https://${ inventory.primaryUrl }`
		: null;
	// The first route is the entry route: off its origin the capture is not of
	// this site, so it fails closed (SameOriginViolation is an IntegrityError).
	// Any other discovered URL off that origin is dropped before it can take a
	// route budget slot, as a `route_off_origin` finding.
	enforceSameOrigin( primaryRef, inventory.urls.slice( 0, 1 ) );
	const offOrigin = offOriginUrls( primaryRef, inventory.urls );
	const routeDiagnostics: RouteDiagnostic[] = offOrigin.violations.map( url => ( {
		code: 'route_off_origin', url, reason: `discovered URL is outside the entry origin ${ offOrigin.expected }`, unit: 'route', severity: 'warning',
	} ) );

	const routeScope = source.routeScope;
	if (routeScope) validateRouteScope(routeScope);
	// failure-class: integrity
	if (inventory.primaryUrl && !routeInScope(inventory.primaryUrl, routeScope)) throw new Error('Source URL is outside its adapter route scope');
	const spellings = source.routeSpellings ?? new RouteSpellings( routeScope );
	const offOriginRoutes = new Set( offOrigin.violations );
	let urls = [...new Set(inventory.urls.filter(url => ! offOriginRoutes.has( url ) && routeInScope(url, routeScope))
		.map(url => spellings.of(url)))];
	if ( inventory.types && inventory.types.length > 0 ) {
		const allowed = new Set( inventory.types );
		urls = urls.filter( ( u ) => allowed.has( classifyUrl( u ) ) );
	}
	if ( typeof inventory.limit === 'number' && inventory.limit >= 0 ) {
		urls = sampleUrlsByType( urls, inventory.limit );
	}
	let routeBudget: RouteTimeBudget | undefined;
	const frontier = createLinkedFrontier( { ...inventory, routeScope, routeSpellings: spellings }, startTime,
		inventory.acquireFrontierOmissions ? url => routeBudget?.holdDerived( url ) : undefined );
	if (frontier) urls = [...new Set(urls.map(documentRequestUrl))].filter(url => frontier.admit(url, 0, startTime, 'inventory'));
	// Under a time budget the entrypoint starts first, so the budget never skips it.
	const budgetEntrypoint = inventory.timeBudget ? urls.find( url => isSourceCaptureUrl( url, inventory.primaryUrl ) ) ?? urls[ 0 ] : undefined;
	if ( budgetEntrypoint !== undefined ) urls = [ budgetEntrypoint, ...urls.filter( url => url !== budgetEntrypoint ) ];
	routeBudget = inventory.timeBudget && budgetEntrypoint !== undefined ? new RouteTimeBudget( inventory.timeBudget, budgetEntrypoint ) : undefined;
	if ( routeBudget ) {
		inventory.onRouteBudget?.( routeBudget );
		if ( inventory.acquireFrontierOmissions ) for ( const row of frontier?.diagnostics ?? [] ) {
			if ( row.code === 'route_omitted_by_budget' || row.code === 'linked_page_budget_exhausted' || row.code === 'route_omitted_by_template_sampling' ) routeBudget.holdDerived( row.url );
		}
	}
	return {
		urls, primaryRef, frontier, routeBudget, spellings, routeDiagnostics,
		entrypoint: urls.find( url => isSourceCaptureUrl( url, inventory.primaryUrl ) ) ?? urls[ 0 ],
		representativeAnalysisUrl: selectRepresentativeAnalysisUrl( urls ),
		// The URL a session (if any) is harvested from — see sourceContextOptions.
		// Falls back to the first route when no primaryUrl was given (e.g. a
		// direct captureScreenshots() call), which just reproduces the prior
		// no-session behavior for that origin.
		entryUrl: primaryRef ?? urls[ 0 ] ?? '',
		baseUrl: primaryRef ?? ( () => {
			try {
				const u = new URL( urls[ 0 ] ?? 'https://localhost' );
				return `${ u.protocol }//${ u.host }`;
			} catch {
				return 'https://localhost';
			}
		} )(),
	};
}

/** Alias request identity → its canonical route's identity, for link counting. */
function linkedAliasMap( aliases?: readonly import('../route-aliases.js').CanonicalRouteAlias[] ): Map< string, string > {
	const map = new Map< string, string >();
	for ( const { url, canonicalUrl } of aliases ?? [] ) {
		try { map.set( documentRequestUrl( url ), documentRequestUrl( canonicalUrl ) ); } catch { /* An unparseable record cannot satisfy any link. */ }
	}
	return map;
}

/** Build linked admission alongside route admission from the same capture window. */
export function createLinkedFrontier( opts: Pick< RouteInventoryConfig & SourceAccessConfig, 'linkedPages' | 'limit' | 'templateSample' | 'nonPage' | 'routeScope' | 'routeSpellings' | 'linkedCanonicalAliases' | 'primaryUrl' | 'runtimePaths' | 'timeBudget' >, startTime: number, onBudgetOmission?: ( url: string ) => void ): LinkedFrontier | undefined {
	return opts.linkedPages ? new LinkedFrontier( {
		...opts.linkedPages,
		onBudgetOmission,
		timeoutMs: opts.linkedPages.timeoutMs ?? ( opts.timeBudget ? Math.max( 0, opts.timeBudget.admitUntil - startTime ) : undefined ),
		capturePageLimit: opts.limit !== undefined && opts.limit >= 0 ? opts.limit : undefined,
		...( opts.templateSample ? { templateSample: opts.templateSample } : {} ),
		...( opts.nonPage ? { nonPage: opts.nonPage } : {} ),
	}, startTime, opts.routeScope, linkedAliasMap( opts.linkedCanonicalAliases ), opts.linkedCanonicalAliases ?? [],
		opts.primaryUrl ? { sourceUrl: opts.primaryUrl, runtimePaths: opts.runtimePaths } : undefined, opts.routeSpellings ) : undefined;
}

/**
 * Common homepage path slugs used by builders that DON'T serve the home page at
 * the bare root (e.g. a sitemap whose only "home" entry is `/home`). Matched
 * case-insensitively against the exact pathname (trailing slash tolerated).
 */
const HOMEPAGE_SLUGS = new Set( [ '/home', '/index', '/home-page', '/homepage' ] );

/**
 * Pick the URL that represents the site's home page. Prefers a URL that
 * `classifyUrl` recognizes as 'homepage' (path `/` or empty). When none exists
 * — some sites have no bare-root entry and serve home at `/home` — fall back to
 * the first URL whose path is a well-known homepage slug, and only then to
 * `urls[0]`. Returns null for an empty list.
 */
export function getHomepageUrl( urls: string[] ): string | null {
	if ( urls.length === 0 ) return null;
	const classified = urls.find( ( url ) => classifyUrl( url ) === 'homepage' );
	if ( classified ) return classified;
	const slugMatch = urls.find( ( url ) => {
		let path: string;
		try {
			path = new URL( url ).pathname.toLowerCase();
		} catch {
			path = url.toLowerCase();
		}
		return HOMEPAGE_SLUGS.has( path.replace( /\/$/, '' ) || '/' );
	} );
	return slugMatch ?? urls[ 0 ];
}

/**
 * Reduce `urls` to at most `limit` entries. When the truncation would drop
 * pages AND the filtered set spans more than one `UrlType`, sample EVENLY
 * across the present types (round-robin in stable first-seen order) instead of
 * taking the first N — a small sample of a sitemap that happens to lead with
 * dozens of one kind (e.g. news posts) would otherwise miss the design-defining
 * info pages entirely. The homepage URL is always included even if the
 * round-robin would have dropped it. When `limit >= count` or only one type is
 * present, the original order is preserved (still guaranteeing homepage
 * inclusion).
 */
function sampleUrlsByType( urls: string[], limit: number ): string[] {
	if ( urls.length <= limit ) return urls;

	const homepage = getHomepageUrl( urls );

	// Group URLs by type, preserving first-seen type order and per-type order.
	const buckets = new Map< UrlType, string[] >();
	for ( const url of urls ) {
		const type = classifyUrl( url );
		const bucket = buckets.get( type );
		if ( bucket ) bucket.push( url );
		else buckets.set( type, [ url ] );
	}

	let selected: string[];
	if ( buckets.size <= 1 ) {
		// Single type — first-N is already representative.
		selected = urls.slice( 0, limit );
	} else {
		// Round-robin across the type buckets until we hit the limit.
		const order = [ ...buckets.keys() ];
		const out: string[] = [];
		let added = true;
		while ( out.length < limit && added ) {
			added = false;
			for ( const type of order ) {
				if ( out.length >= limit ) break;
				const bucket = buckets.get( type )!;
				if ( bucket.length > 0 ) {
					out.push( bucket.shift()! );
					added = true;
				}
			}
		}
		selected = out;
	}

	// Guarantee the homepage is present even if the sample dropped it. Swap it in
	// for the last slot rather than overflow `limit`.
	if ( homepage && ! selected.includes( homepage ) ) {
		if ( selected.length < limit ) selected.push( homepage );
		else selected[ selected.length - 1 ] = homepage;
	}
	return selected;
}

function selectRepresentativeAnalysisUrl( urls: string[] ): string | null {
	if ( urls.length === 0 || ANALYSIS_SAMPLE_LIMIT <= 0 ) return null;
	return getHomepageUrl( urls );
}
