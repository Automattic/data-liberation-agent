/**
 * In-place views: header or navigation buttons (or route-probe anchors that
 * name no other document) that replace the page's main content without
 * changing the URL (`navigateTo('about')` rewriting `<main>`).
 *
 * The route-navigation probe observes such a click and names the view it
 * reached with a stable same-origin path under the page it was reached from
 * (`/about-us/` from the button label, `-2` on collision). The view is then a
 * route like any other: link expansion queues it, the source document loader
 * serves the page it lives on at the view's path, and `selectInPlaceView`
 * replays the recorded clicks after the page is prepared, so capture, device
 * checks and reference evidence all see the view. Nothing is inferred from a
 * label: a view exists only after its click was observed to replace the main
 * region, and its recorded content is checked again on every load.
 *
 * Views belong to one capture run (`withInPlaceViews`); outside a run nothing
 * is recorded. A real route at a view's path wins: a queued route or a link on
 * the page reserves its path, and the view takes a suffixed slug instead.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';

/** Words shared with the resting state below this share mark a replaced main region. */
const REPLACED_SIMILARITY = 0.5;
/** At or above this share two main regions show the same view (animated counters, rotating quotes). */
const SAME_SIMILARITY = 0.8;
/** A view replaces a real content region, not a one-line heading. */
const MIN_VIEW_WORDS = 8;
const MAX_IN_PLACE_VIEWS = 8;
const VIEW_SELECT_MS = 3_000;
export const MAIN_REGION_SELECTOR = 'main,[role="main"]';

interface InPlaceView {
	/** The document the view is rendered in. */
	documentUrl: string;
	/** Clicks, from that document's resting state, that reach the view. */
	path: string[];
	text: string;
}

interface InPlaceViewSite {
	text: string;
	views: Map< string, InPlaceView >;
	slugs: Set< string >;
}

interface InPlaceViewRegistry {
	/** Keyed by the document URL a view lives in. */
	sites: Map< string, InPlaceViewSite >;
	/** Keyed by the view's synthetic URL. */
	views: Map< string, InPlaceView >;
	/** The run's queued routes; read live, since the queue grows during capture. */
	routes: readonly string[];
}

const registry = new AsyncLocalStorage< InPlaceViewRegistry >();

/** Run `fn` as one capture run with its own set of in-place views. */
export function withInPlaceViews< T >( fn: () => Promise< T > ): Promise< T > {
	return registry.run( { sites: new Map(), views: new Map(), routes: [] }, fn );
}

/** Name the run's queued routes, so a view never takes the path of a real route. */
export function reserveInPlaceViewRoutes( routes: readonly string[] ): void {
	const store = registry.getStore();
	if ( store ) store.routes = routes;
}

export function inPlaceView( url: string ): InPlaceView | undefined {
	return registry.getStore()?.views.get( viewKey( url ) );
}

function viewKey( url: string ): string {
	const parsed = new URL( url );
	parsed.hash = '';
	if ( ! parsed.pathname.endsWith( '/' ) ) parsed.pathname += '/';
	return parsed.href;
}

/** Visible text of the main region, or undefined when the page has none. */
export async function mainRegionText( page: Page ): Promise< string | undefined > {
	return page.evaluate( selector => {
		const main = Array.from( document.querySelectorAll< HTMLElement >( selector ) ).find( element => element.getClientRects().length > 0 );
		return main ? main.innerText.replace( /\d+/g, '' ).replace( /\s+/g, ' ' ).trim() : undefined;
	}, MAIN_REGION_SELECTOR ).catch( orElse( undefined ) );
}

function words( text: string ): Set< string > {
	return new Set( text.toLowerCase().split( /[^\p{L}\p{N}]+/u ).filter( Boolean ) );
}

/** Jaccard similarity of the two texts' word sets. */
function similarity( a: string, b: string ): number {
	const left = words( a ), right = words( b );
	if ( ! left.size && ! right.size ) return 1;
	let shared = 0;
	for ( const word of left ) if ( right.has( word ) ) shared++;
	return shared / ( left.size + right.size - shared );
}

function labelSlug( label: string ): string {
	return label.normalize( 'NFKD' ).replace( /[̀-ͯ]/g, '' ).toLowerCase()
		.replace( /[^a-z0-9]+/g, '-' ).replace( /^-+|-+$/g, '' ).slice( 0, 60 ).replace( /-+$/, '' ) || 'view';
}

export interface InPlaceViewProbe {
	/** Read the main region just before a probe click: other probes may have changed it. */
	mark(): Promise< void >;
	/**
	 * Classify the main region after a same-URL click: the URL of the view it
	 * now shows, or undefined when it did not move to another view.
	 */
	observe( label: string, selector: string ): Promise< string | undefined >;
	/** True while the page shows its resting view. */
	resting(): boolean;
	/** Put the resting main region back when no observed click could. */
	restoreMarkup(): Promise< void >;
}

/**
 * Track main-region states during the route-navigation probe of `sourceUrl`.
 * Undefined when the page has no main region to compare.
 */
export async function inPlaceViewProbe( page: Page, sourceUrl: string ): Promise< InPlaceViewProbe | undefined > {
	const store = registry.getStore();
	if ( ! store ) return undefined;
	const { sites, views } = store;
	const self = inPlaceView( sourceUrl );
	// Earlier probes on a view route may have clicked its header to another
	// view; probe from the view the route captured.
	const live = await mainRegionText( page );
	if ( self && ( live === undefined || similarity( live, self.text ) < SAME_SIMILARITY ) ) {
		const selected = await selectInPlaceView( page, sourceUrl ).then( () => true, orElse( false ) );
		if ( ! selected ) return undefined;
	}
	const restingText = self ? self.text : live;
	if ( ! restingText ) return undefined;
	const restingMarkup = await page.evaluate( selector => Array.from( document.querySelectorAll( selector ) ).find( element => element.getClientRects().length > 0 )?.innerHTML, MAIN_REGION_SELECTOR ).catch( orElse( undefined ) );
	const siteUrl = self ? self.documentUrl : viewKey( sourceUrl );
	const site = sites.get( siteUrl ) ?? { text: restingText, views: new Map(), slugs: new Set() };
	if ( ! self ) sites.set( siteUrl, site );
	// Same-origin links on the page are real routes, discovered or not yet.
	const links = await page.evaluate( () => Array.from( document.links, link => link.href ) ).catch( orElse( [] as string[] ) );
	const origin = new URL( siteUrl ).origin;
	const realRoute = ( url: string ): boolean => [ ...store.routes, ...links ].some( route => {
		try { return new URL( route ).origin === origin && viewKey( route ) === url; } catch { return false; }
	} );
	const states = (): Array< [ string, string ] > => [ [ siteUrl, site.text ], ...[ ...site.views ].map( ( [ url, view ] ): [ string, string ] => [ url, view.text ] ) ];
	let current = restingText;
	// Only a probe that reached another view puts the resting view back.
	let moved = false;
	return {
		async mark() {
			current = await mainRegionText( page ) ?? current;
		},
		async observe( label, selector ) {
			const text = await mainRegionText( page );
			if ( text === undefined || similarity( text, current ) >= SAME_SIMILARITY ) return undefined;
			const previous = current;
			current = text;
			// Back at the resting view: the page itself, as its URL was observed
			// (`/about`, not the `/about/` registry key), so the destination
			// agrees with a router click to the same page from elsewhere.
			if ( similarity( text, restingText ) >= SAME_SIMILARITY ) return sourceUrl;
			const known = states().find( ( [ , state ] ) => similarity( text, state ) >= SAME_SIMILARITY );
			if ( known ) {
				moved = true;
				return known[ 0 ];
			}
			// Partial changes (a disclosure, a carousel) are not views.
			if ( words( text ).size < MIN_VIEW_WORDS || words( restingText ).size < MIN_VIEW_WORDS ) return undefined;
			if ( similarity( text, restingText ) >= REPLACED_SIMILARITY || similarity( text, previous ) >= REPLACED_SIMILARITY ) return undefined;
			if ( site.views.size >= MAX_IN_PLACE_VIEWS ) return undefined;
			const base = labelSlug( label );
			const slugUrl = ( slug: string ): string => new URL( `${ slug }/`, siteUrl ).href;
			let slug = base;
			for ( let index = 2; site.slugs.has( slug ) || realRoute( slugUrl( slug ) ); index++ ) slug = `${ base }-${ index }`;
			site.slugs.add( slug );
			const url = slugUrl( slug );
			// Navigation buttons switch views from any view, so the path is the
			// click from the view the probe started on.
			const view = { documentUrl: siteUrl, path: [ ...self?.path ?? [], selector ], text };
			site.views.set( url, view );
			views.set( url, view );
			moved = true;
			return url;
		},
		resting: () => ! moved || similarity( current, restingText ) >= SAME_SIMILARITY,
		async restoreMarkup() {
			if ( restingMarkup === undefined ) return;
			await page.evaluate( ( { selector, html } ) => {
				const main = Array.from( document.querySelectorAll( selector ) ).find( element => element.getClientRects().length > 0 );
				if ( main ) main.innerHTML = html;
			}, { selector: MAIN_REGION_SELECTOR, html: restingMarkup } ).catch( orElse( undefined ) );
			current = restingText;
		},
	};
}

/**
 * On a view route, replay the clicks that reach the view after the page is
 * prepared. Throws when the main region does not show the recorded view, so
 * the route fails instead of capturing the resting view under its name.
 */
export async function selectInPlaceView( page: Page, url: string ): Promise< void > {
	const view = inPlaceView( url );
	if ( ! view ) return;
	// The recorded button may be hidden at this width (a desktop-only nav at
	// phone width); its click handler still switches the view. A recorded nav
	// anchor names no other document, so its default action (a reload) is
	// prevented after the page's handlers ran, as the route probe does.
	for ( const selector of view.path ) await page.locator( selector ).first().evaluate( element => {
		const guard = ( event: Event ) => event.preventDefault();
		if ( element.tagName === 'A' ) addEventListener( 'click', guard );
		try {
			( element as HTMLElement ).click();
		} finally {
			removeEventListener( 'click', guard );
		}
	}, undefined, { timeout: VIEW_SELECT_MS } );
	const deadline = Date.now() + VIEW_SELECT_MS;
	for ( ;; ) {
		const text = await mainRegionText( page );
		if ( text !== undefined && similarity( text, view.text ) >= SAME_SIMILARITY ) break;
		if ( Date.now() > deadline ) throw new Error( `In-place view ${ url } did not appear after its recorded clicks` ); // failure-class: operational
		await page.waitForTimeout( 100 );
	}
	await page.evaluate( () => scrollTo( 0, 0 ) ).catch( orElse( undefined ) );
}

/** The document a view is served from, with its base kept at that document. */
export function inPlaceViewDocument( html: string, documentUrl: string ): string {
	if ( /<base\b/i.test( html ) ) return html;
	const base = `<base href="${ documentUrl.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ) }">`;
	return /<head\b[^>]*>/i.test( html ) ? html.replace( /<head\b[^>]*>/i, match => match + base ) : base + html;
}
