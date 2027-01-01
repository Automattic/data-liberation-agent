/**
 * Entry phase: the source as the rest of the run sees it.
 *
 * Fetches the entry document (harvesting its session for browser capture and
 * retrying a certificate failure over HTTP), refuses a still-throttled entry,
 * detects the platform from the entry response, resolves its adapter, and
 * scopes the source URL to the adapter's (or GitHub Pages', or a robots-closed
 * entry folder's) route scope.
 */
import type { CaptureDependencies } from '../capture.js';
import { resolveEntryUrl } from '../../platform/registry.js';
import type { SiteRouteScope } from '../../platform/types.js';
import type { PlatformAdapter } from '../../types.js';
import { githubPagesRouteScope } from '../../hosts/github-pages.js';
import { folderEntryRouteScope } from './folder-entry-scope.js';
import { establishSourceSession, sourceSessionCookieHeader } from '../browser-kit/browser-kit.js';
import { refuseRedirectedLogin } from '../access-gate.js';
import { orElse } from '../failure-class.js';
import { decodeHtml } from '../decode-html.js';
import { detect, type DetectionResult } from '../detect-platform/index.js';
import type { DiagnosticCode } from '../diagnostics/codes.js';
import { safeFetch } from '../media-fetch/safe-fetch.js';
import { isNavigationTimeout, maxSourceNavigationBudgetMs, SOURCE_NAVIGATION_LIMITS, SOURCE_NAVIGATION_SLOW } from '../source-navigation.js';
import { THROTTLE_STATUSES, type SourceRequestGovernors } from '../source-request-governor.js';
import { completeSourceTlsChain } from '../tls-aia.js';
import { documentRequestUrl } from '../url/route-key.js';
import { RouteSpellings, routeInScope, validateRouteScope } from '../url/route-scope.js';
import type { EntrySourceConfig } from './config.js';

export class UnsupportedCapturePlatformError extends Error {}

export interface EntrySource {
	/** The entry URL after redirects, normalized to the route scope. */
	sourceUrl: string;
	entryHtml: string;
	/** Original request when the HTTP entry fetch adopted a redirect target. */
	redirectedFrom?: string;
	detection: DetectionResult;
	adapter: PlatformAdapter;
	routeScope?: SiteRouteScope;
	/** Findings from the entry fetch and route scope, reported as discovery diagnostics. */
	scopeDiagnostics: Array< { code: DiagnosticCode; url: string; reason: string } >;
}

export async function resolveEntrySource( config: EntrySourceConfig, dependencies: CaptureDependencies, governors: SourceRequestGovernors ): Promise< EntrySource > {
	const browser = config.acquisition !== 'http';
	const scopeDiagnostics: EntrySource['scopeDiagnostics'] = [];
	const entryUrl = await resolveEntryUrl( config.url );
	const response = await fetchEntryDocument( entryUrl, governors, { session: browser, diagnostics: scopeDiagnostics } );
	const redirectedFrom = documentRequestUrl( entryUrl ) !== documentRequestUrl( response.finalUrl ) ? entryUrl : undefined;
	// The governor already waited out Retry-After; a still-throttled entry would
	// detect from a throttle page. Other statuses keep their browser capture.
	if ( THROTTLE_STATUSES.has( response.status ) ) {
		throw new Error( `entry_document_throttled: Entry document ${ response.finalUrl } is still throttled (HTTP ${ response.status }) after Retry-After` ); // failure-class: operational
	}
	let sourceUrl = response.finalUrl;
	const entryHtml = entryDocumentHtml( response );
	const detection = await detect( sourceUrl, { headers: response.headers, html: entryHtml } );
	process.stderr.write( `[capture] platform detection ${ JSON.stringify( { status: response.status, ...detection } ) }\n` );
	const adapter = dependencies.findAdapter( detection.platform );
	// failure-class: programmer
	if ( ! adapter ) throw new UnsupportedCapturePlatformError( `No adapter available for platform: ${ detection.platform }` );
	if ( config.templateClustersRequested === true && ! browser ) throw new Error( 'templateClusters applies to browser acquisition only' ); // failure-class: programmer
	const routeScope = await githubPagesRouteScope( sourceUrl, scopeDiagnostics ) ?? adapter.routeScope?.( sourceUrl )
		?? await folderEntryRouteScope( sourceUrl, governors, scopeDiagnostics );
	if ( routeScope ) {
		validateRouteScope( routeScope );
		if ( !routeInScope( sourceUrl, routeScope ) ) throw new Error( 'Source URL is outside its adapter route scope' ); // failure-class: programmer
		sourceUrl = new RouteSpellings( routeScope ).of( sourceUrl );
	}
	// failure-class: programmer
	if ( ! browser && ! adapter.acquisition ) throw new UnsupportedCapturePlatformError( `Platform ${ adapter.id } has no HTTP acquisition profile` );
	return { sourceUrl, entryHtml, redirectedFrom, detection, adapter, routeScope, scopeDiagnostics };
}

/**
 * Inspect the HTTP entry before opening Chromium. If it does not prove a
 * login gate, harvest the original URL's session: a tokenized link may set
 * it on a redirect that drops the token.
 *
 * The read gets the browser navigation's budget and its single slow-source
 * retry: a slow origin serving a large document still arrives, and a dead one
 * fails after two bounded requests.
 */
export async function fetchEntryDocument( url: string, governors: SourceRequestGovernors, options: { session: boolean; diagnostics?: EntrySource['scopeDiagnostics'] } ): ReturnType< typeof safeFetch > {
	const entryFetchOptions = {
		governors,
		headersForOrigin: async ( origin: string ) => {
			const cookie = await sourceSessionCookieHeader( origin );
			return cookie ? { Cookie: cookie } : undefined;
		},
	};
	const budgetMs = SOURCE_NAVIGATION_LIMITS.timeoutMs;
	const fetchWithinBudget = ( entryUrl: string ) => safeFetch( entryUrl, { ...entryFetchOptions, timeoutMs: budgetMs } ).catch( async error => {
		if ( ! isNavigationTimeout( error ) ) throw error; // failure-class: operational
		const started = Date.now();
		const response = await safeFetch( entryUrl, { ...entryFetchOptions, timeoutMs: maxSourceNavigationBudgetMs() } );
		options.diagnostics?.push( { code: SOURCE_NAVIGATION_SLOW, url: entryUrl, reason: `entry document did not arrive within the ${ budgetMs }ms navigation budget; the single slow-source retry used a ${ maxSourceNavigationBudgetMs() }ms budget and delivered it in ${ Date.now() - started }ms` } );
		return response;
	} );
	const fetchEntry = ( entryUrl: string ) => fetchWithinBudget( entryUrl ).catch( async error => {
		if ( await completeSourceTlsChain( entryUrl, error ) ) return fetchWithinBudget( entryUrl );
		throw error; // failure-class: operational
	} );
	const fetchWithFallback = () => fetchEntry( url ).catch( async error => {
		const insecure = httpFallbackUrl( url, error );
		if ( ! insecure ) throw error; // failure-class: operational
		// Capture continues from the HTTP address, as if it had been entered.
		// HTTP that redirects back to the broken HTTPS reports the original failure.
		return fetchEntry( insecure ).catch( () => { throw error; } ); // failure-class: operational
	} );
	const checkLogin = ( response: Awaited< ReturnType< typeof safeFetch > > ) => {
		refuseRedirectedLogin( url, response, entryDocumentHtml( response ) );
		return response;
	};
	if ( ! options.session ) return checkLogin( await fetchWithFallback() );
	const inspected = await fetchWithFallback().catch( orElse( undefined ) );
	if ( inspected ) checkLogin( inspected );
	await ( await import( '../browser-kit/ensure-capture-browser.js' ) ).ensureCaptureBrowser();
	await establishSourceSession( url, { publicUrlsOnly: true, governors } );
	// Harvest can change an apparent gate into public content, especially
	// when a tokenized entry set a cookie during its redirect.
	if ( ! inspected || inspected.redirectSetCookie || inspected.status >= 400 ||
		await sourceSessionCookieHeader( new URL( url ).origin ) || await sourceSessionCookieHeader( new URL( inspected.finalUrl ).origin ) ) {
		return checkLogin( await fetchWithFallback() );
	}
	return inspected;
}

function entryDocumentHtml( response: Awaited< ReturnType< typeof safeFetch > > ): string {
	return response.body && response.headers
		? decodeHtml( response.body, response.headers.get( 'content-type' ) ?? '', { fatal: false } )
		: '';
}

/**
 * Node error codes for an HTTPS certificate that fails verification. A bare
 * domain is entered as HTTPS, and many shared hosts serve the host's own
 * certificate for a customer domain whose site works over HTTP.
 */
const CERTIFICATE_FAILURES = new Set( [
	'ERR_TLS_CERT_ALTNAME_INVALID',
	'CERT_HAS_EXPIRED',
	'CERT_NOT_YET_VALID',
	'DEPTH_ZERO_SELF_SIGNED_CERT',
	'SELF_SIGNED_CERT_IN_CHAIN',
	'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
	'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
] );

/** The `http:` form of an HTTPS entry URL whose certificate failed verification. */
function httpFallbackUrl( url: string, failure: unknown ): string | undefined {
	const parsed = new URL( url );
	if ( parsed.protocol !== 'https:' ) return undefined;
	let cause = failure;
	for ( let i = 0; i < 5 && cause && typeof cause === 'object'; i++ ) {
		if ( CERTIFICATE_FAILURES.has( String( ( cause as NodeJS.ErrnoException ).code ) ) ) {
			parsed.protocol = 'http:';
			return parsed.href;
		}
		cause = ( cause as Error ).cause;
	}
	return undefined;
}
