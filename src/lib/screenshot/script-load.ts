import type { Page, Request } from 'playwright';

export const SCRIPT_LOAD_FAILURE = 'script-load failed';
/** Outcomes every load of this source repeats: its own missing file, or this session's client policy. */
const SOURCE_MISSING = new Set( [ 404, 410 ] );
const CLIENT_REFUSAL = /net::ERR_(?:ABORTED|FAILED|BLOCKED_BY_\w+)\b/;
const MISSING_NAME = /(?:^|: )(\S+ is not defined)$/m;

interface ScriptLoads { pending: Set<Request>; failures: Map<string, string>; undefinedNames: Set<string> }
const loads = new WeakMap<Page, ScriptLoads>();

/** Observe the current document's external scripts and the names its code missed. */
export function trackScriptLoads( page: Page ): void {
	const tracked: ScriptLoads = { pending: new Set(), failures: new Map(), undefinedNames: new Set() };
	loads.set( page, tracked );
	const isMainScript = ( request: Request ) => request.resourceType() === 'script' && request.frame() === page.mainFrame();
	page.on( 'request', request => {
		if ( request.isNavigationRequest() && request.frame() === page.mainFrame() ) {
			tracked.pending.clear();
			tracked.failures.clear();
			tracked.undefinedNames.clear();
		} else if ( isMainScript( request ) ) tracked.pending.add( request );
	} );
	page.on( 'requestfinished', request => { tracked.pending.delete( request ); } );
	page.on( 'requestfailed', request => {
		// A request of the document before this one is no longer pending.
		if ( ! tracked.pending.delete( request ) ) return;
		const reason = request.failure()?.errorText ?? 'request failed';
		if ( ! CLIENT_REFUSAL.test( reason ) ) tracked.failures.set( request.url(), reason );
	} );
	page.on( 'response', response => {
		const request = response.request();
		if ( tracked.pending.has( request ) && response.status() >= 400 && ! SOURCE_MISSING.has( response.status() ) ) tracked.failures.set( request.url(), `HTTP ${ response.status() }` );
	} );
	page.on( 'pageerror', error => {
		const name = MISSING_NAME.exec( error.message )?.[ 1 ];
		if ( name ) tracked.undefinedNames.add( name );
	} );
}

/**
 * Why this document rendered without a script its own code needs: an external
 * script failed or never arrived, and the page then used a name nothing
 * defined. Either alone is common on a healthy page (a refused tracker, a
 * source bug), so neither counts without the other.
 */
export function scriptLoadFailure( page: Page ): string | undefined {
	const tracked = loads.get( page );
	if ( ! tracked?.undefinedNames.size ) return undefined;
	const lost = [ ...tracked.failures ].map( ( [ url, reason ] ) => `${ url }: ${ reason }` );
	for ( const request of tracked.pending ) lost.push( `${ request.url() }: still pending` );
	return lost.length ? `${ SCRIPT_LOAD_FAILURE }: ${ lost.join( '; ' ) } (${ [ ...tracked.undefinedNames ].join( ', ' ) })` : undefined;
}
