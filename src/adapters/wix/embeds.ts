// src/adapters/wix/embeds.ts
//
// Wix iframes that only work inside Wix's own viewer.
//
// Capture keeps every visible HTTPS iframe with its `src`, which is right for a
// YouTube video or a Wix HTML embed (`*.filesusr.com/html/...`): those are
// public documents that load anywhere. Two Wix iframe kinds are not:
//
// - The Google Maps element embeds Wix's own wrapper page
//   (`static.parastorage.com/.../googleMap.<hash>.html`). The wrapper's URL has
//   no location; the viewer posts the locations to it after load. Outside Wix
//   nothing posts them and the copy shows a blank box.
// - App Market widgets load from the app vendor with a signed `instance` token
//   and talk to the viewer through the Wix SDK. Outside Wix they answer with
//   Wix's "App Unavailable" page, and the token (which carries the owner's site
//   and account ids) would be published with the copy.
//
// The viewer mounts the wrapper only once the map's box nears the viewport, and
// the wrapper draws only after Google's script has loaded, so either can be
// missing when a device's document is frozen. Neither is needed to know the
// location: the page model every document links names it (see readWixMapModel).
//
// Some App Market map widgets (Wix Events' venue map) are app iframes too,
// but their URL already names the location (`lat`/`lng` query parameters), so
// they are pointed at a Google Maps embed rather than replaced by a note.
//
// While the live page still has its runtime, a map is pointed at an ordinary
// Google Maps embed of the location the wrapper drew, and an app widget is
// replaced by a visible note the same size, so the gap is honest, not white.

import type { ElementHandle, Frame, Page } from 'playwright';
import { portWixPlainTextFrame } from './plain-text-frames.js';
import { WIX_CHAT_LAUNCHER_LAYER } from './chat-controls.js';

/** Marks a Wix map that was pointed at a portable Google Maps embed. */
export const WIX_PORTED_MAP_ATTRIBUTE = 'data-blocks-engine-capture-ported-embed';
/** Marks the note left where a Wix-only widget could not be copied. */
export const WIX_UNPORTED_EMBED_ATTRIBUTE = 'data-blocks-engine-capture-unported-embed';

/** Wix mounts its site-wide chat widgets in viewport-pinned layers; source cleanup removes them. */
// The assistant opens itself a few seconds after load and can be minimized to
// a launcher; either state is the same provider service.
export const WIX_AI_ASSISTANT_LAYER = '#pinnedBottomLeft > [id$="-pinned-layer"]:has([data-hook="AiAssistantWidgetContainer"], [data-hook="minimizedChat"])';
const WIX_PINNED_CHAT_SELECTOR = `${ WIX_AI_ASSISTANT_LAYER }, ${ WIX_CHAT_LAUNCHER_LAYER }`;

const MAP_LOCATION_WAIT_MILLISECONDS = 5_000;
const MAP_EMBED_LOAD_MILLISECONDS = 5_000;
const EVENT_MAP_MOUNT_MILLISECONDS = 8_000;
const MAP_MOUNT_MILLISECONDS = 5_000;
const MAP_MODEL_ATTEMPTS = 3;
const MAP_MODEL_REQUEST_MILLISECONDS = 5_000;

/** The host of a Wix Google Maps element: an empty box until the viewer mounts the wrapper in it. */
const WIX_MAP_SELECTOR = '.wixui-google-map[id]';

/**
 * Wix Events' venue map on an event details page. Its widget renders the host
 * server-side but mounts the map itself in an effect after the widget's
 * deferred hydration (about five seconds after `load` in Chromium, whatever
 * the page does meanwhile): the desktop host `<div data-hook="map">` then
 * gains an app map iframe, and the phone `<img data-hook="map">` (inside a
 * Google Maps search link) gains a static-map `src` it fetches from the events
 * server. Until then the host is an empty box or a source-less image.
 */
export const WIX_EVENT_MAP_SELECTOR = '#event-details-page-map[data-hook="map"]';

export interface MapView {
	lat: number;
	lng: number;
	zoom?: number;
}

/** The note shown where a Wix-only widget was. */
export function wixEmbedNote( name?: string ): string {
	const label = ( name ?? '' ).replace( /\s+/g, ' ' ).trim().slice( 0, 80 );
	return label
		? `This widget (${ label }) was a Wix embed and couldn’t be copied.`
		: 'This widget was a Wix embed and couldn’t be copied.';
}

function parseUrl( value: string, base?: string ): URL | null {
	try {
		return new URL( value, base );
	} catch {
		return null;
	}
}

/** Wix's Google Maps wrapper page, which only draws a map when the Wix viewer posts it locations. */
export function isWixGoogleMapFrame( src: string, base?: string ): boolean {
	const url = parseUrl( src, base );
	return (
		url !== null &&
		url.protocol === 'https:' &&
		url.hostname === 'static.parastorage.com' &&
		/\/googleMap(?:\.[\w-]+)?\.html$/.test( url.pathname )
	);
}

/**
 * The App Market app a Wix widget iframe belongs to, recognised by the signed
 * `instance` token every app widget is loaded with: `<signature>.<base64 JSON>`
 * whose payload names the app (`appDefId`). Null for any other iframe.
 */
export function wixAppInstance( src: string, base?: string ): { appDefId: string } | null {
	const url = parseUrl( src, base );
	const instance = url?.searchParams.get( 'instance' ) ?? '';
	const match = /^[\w-]+\.([\w-]+)$/.exec( instance );
	if ( ! match ) return null;
	try {
		const payload: unknown = JSON.parse(
			Buffer.from( match[ 1 ].replace( /-/g, '+' ).replace( /_/g, '/' ), 'base64' ).toString( 'utf8' )
		);
		const appDefId = ( payload as { appDefId?: unknown } | null )?.appDefId;
		return typeof appDefId === 'string' && /^[\w-]{8,64}$/.test( appDefId ) ? { appDefId } : null;
	} catch {
		return null;
	}
}

/**
 * The location an App Market map widget names in its own URL: an app iframe
 * whose path is a map page and whose query carries `lat` and `lng`
 * (Wix Events: `events.wixapps.net/events-server/html/google-map-v2?lat=..&lng=..`).
 */
export function wixAppMapView( src: string, base?: string ): MapView | null {
	const url = parseUrl( src, base );
	if ( ! url || ! wixAppInstance( src, base ) || ! /map/i.test( url.pathname ) ) return null;
	const coordinate = ( name: string ) => {
		const value = url.searchParams.get( name ) ?? '';
		return /^-?\d+(?:\.\d+)?$/.test( value ) ? Number( value ) : Number.NaN;
	};
	const zoom = coordinate( 'zoom' );
	return validMapView( { lat: coordinate( 'lat' ), lng: coordinate( 'lng' ), ...( Number.isFinite( zoom ) ? { zoom } : {} ) } );
}

/** Read a map view from Google's own "Open this area in Google Maps" link (`maps?ll=<lat>,<lng>&z=<zoom>`). */
export function googleMapsViewFromLink( href: string ): MapView | null {
	const url = parseUrl( href );
	if ( ! url || ! /(^|\.)google\.[a-z.]+$/.test( url.hostname ) ) return null;
	const [ lat, lng ] = ( url.searchParams.get( 'll' ) ?? '' ).split( ',' ).map( Number );
	const zoom = Number( url.searchParams.get( 'z' ) ?? '' );
	return validMapView( { lat, lng, ...( Number.isFinite( zoom ) && zoom > 0 ? { zoom } : {} ) } );
}

function validMapView( view: Partial< MapView > | null | undefined ): MapView | null {
	const { lat, lng, zoom } = view ?? {};
	if ( typeof lat !== 'number' || typeof lng !== 'number' ) return null;
	if ( ! Number.isFinite( lat ) || ! Number.isFinite( lng ) || Math.abs( lat ) > 90 || Math.abs( lng ) > 180 ) return null;
	if ( lat === 0 && lng === 0 ) return null;
	const z = typeof zoom === 'number' && Number.isFinite( zoom ) ? Math.min( 21, Math.max( 1, Math.round( zoom ) ) ) : undefined;
	return { lat, lng, ...( z ? { zoom: z } : {} ) };
}

/** Read a location from a Google Maps search link (`maps/search/?api=1&query=<lat>,<lng>`). */
export function googleMapsViewFromSearchLink( href: string ): MapView | null {
	const url = parseUrl( href );
	if ( ! url || ! /(^|\.)google\.[a-z.]+$/.test( url.hostname ) || ! /^\/maps\/search\/?$/.test( url.pathname ) ) return null;
	const match = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec( url.searchParams.get( 'query' ) ?? '' );
	return match ? validMapView( { lat: Number( match[ 1 ] ), lng: Number( match[ 2 ] ) } ) : null;
}

/**
 * The venue of the one event a Wix page's warmup data describes: the
 * `location.coordinates` of an event record. Null unless every event record
 * in the payload names the same location, so a page listing several events
 * never borrows another event's venue.
 */
export function wixEventVenueView( warmupData: string ): MapView | null {
	let root: unknown;
	try {
		root = JSON.parse( warmupData );
	} catch {
		return null;
	}
	const found = new Map< string, MapView >();
	const seen = new Set< object >();
	const walk = ( node: unknown, depth: number ) => {
		if ( ! node || typeof node !== 'object' || depth > 40 || seen.has( node ) ) return;
		seen.add( node );
		if ( Array.isArray( node ) ) {
			for ( const item of node ) walk( item, depth + 1 );
			return;
		}
		const record = node as { id?: unknown; location?: { coordinates?: { lat?: unknown; lng?: unknown } } };
		const coordinates = record.location?.coordinates;
		if ( typeof record.id === 'string' && coordinates && typeof coordinates.lat === 'number' && typeof coordinates.lng === 'number' ) {
			const view = validMapView( { lat: coordinates.lat, lng: coordinates.lng } );
			if ( view ) found.set( `${ view.lat },${ view.lng }`, view );
		}
		for ( const value of Object.values( node ) ) walk( value, depth + 1 );
	};
	walk( root, 0 );
	return found.size === 1 ? [ ...found.values() ][ 0 ] : null;
}

/** A keyless Google Maps embed of one location, which loads in any page. */
export function googleMapsEmbedUrl( view: MapView, language?: string ): string | null {
	const valid = validMapView( view );
	if ( ! valid ) return null;
	const round = ( value: number ) => Number( value.toFixed( 6 ) );
	const url = new URL( 'https://maps.google.com/maps' );
	url.searchParams.set( 'q', `${ round( valid.lat ) },${ round( valid.lng ) }` );
	url.searchParams.set( 'z', String( valid.zoom ?? 15 ) );
	if ( language && /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test( language ) ) url.searchParams.set( 'hl', language );
	url.searchParams.set( 'output', 'embed' );
	return url.href;
}

/**
 * Runs inside Wix's map wrapper. The wrapper keeps the map and its markers on
 * `window`; the first marker is the owner's location, the zoom is the map's.
 * Without those, Google's own view link carries the centre and zoom.
 *
 * Known limit: a keyless Google Maps embed shows one pin, so a Wix map with
 * several locations keeps only its first marker. The others are not carried.
 */
function readWixMapView(): { lat?: number; lng?: number; zoom?: number; link?: string } | null {
	const scope = window as unknown as Record< string, unknown >;
	const value = ( input: unknown ): unknown => ( typeof input === 'function' ? ( input as () => unknown )() : input );
	const point = ( input: unknown ): { lat?: number; lng?: number } | null => {
		if ( ! input || typeof input !== 'object' ) return null;
		const candidate = input as { lat?: unknown; lng?: unknown };
		try {
			const lat = Number( typeof candidate.lat === 'function' ? candidate.lat.call( input ) : candidate.lat );
			const lng = Number( typeof candidate.lng === 'function' ? candidate.lng.call( input ) : candidate.lng );
			return { lat, lng };
		} catch {
			return null;
		}
	};
	const markers = scope.googleMapsMarkerInstances;
	const list = Array.isArray( markers ) ? markers : markers && typeof markers === 'object' ? Object.values( markers ) : [];
	const marker = list[ 0 ] as { getPosition?: () => unknown; position?: unknown } | undefined;
	const map = scope.googleMapsInstance as { getZoom?: () => unknown; getCenter?: () => unknown } | undefined;
	let position: unknown;
	let zoom: unknown;
	try {
		position = marker ? ( typeof marker.getPosition === 'function' ? marker.getPosition() : value( marker.position ) ) : undefined;
		if ( ! position && map && typeof map.getCenter === 'function' ) position = map.getCenter();
		zoom = map && typeof map.getZoom === 'function' ? map.getZoom() : undefined;
	} catch {
		position = undefined;
	}
	const located = point( position );
	if ( located && Number.isFinite( located.lat ) && Number.isFinite( located.lng ) ) {
		return { lat: located.lat, lng: located.lng, ...( typeof zoom === 'number' ? { zoom } : {} ) };
	}
	const link = [ ...document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) ]
		.map( ( anchor ) => anchor.href )
		.find( ( href ) => /[?&]ll=-?\d/.test( href ) );
	return link ? { link } : null;
}

async function wixMapView( frame: Frame ): Promise< MapView | null > {
	const deadline = Date.now() + MAP_LOCATION_WAIT_MILLISECONDS;
	for ( ;; ) {
		const read = await frame.evaluate( readWixMapView ).catch( () => null );
		const view = read?.link ? googleMapsViewFromLink( read.link ) : validMapView( read );
		if ( view ) return view;
		if ( Date.now() >= deadline ) return null;
		await new Promise( ( resolve ) => setTimeout( resolve, 250 ) );
	}
}

interface WixMapModel {
	mapData?: { locations?: unknown; defaultLocation?: unknown; zoom?: unknown };
	language?: unknown;
}

/** The location a Wix map element opens on, from its entry in the page model. */
function wixMapModelView( model: WixMapModel | undefined ): MapView | null {
	const locations = Array.isArray( model?.mapData?.locations ) ? model.mapData.locations : [];
	const opened = ( locations[ Number( model?.mapData?.defaultLocation ?? 0 ) ] ?? locations[ 0 ] ) as { latitude?: number; longitude?: number } | undefined;
	return validMapView( { lat: opened?.latitude, lng: opened?.longitude, zoom: model?.mapData?.zoom as number | undefined } );
}

/**
 * Runs in the page: the map elements the Wix page model describes, by element
 * id. The document links the model it was rendered from; the browser usually
 * still holds that response, and a request that fails is tried again.
 */
async function readWixMapModel( args: { attempts: number; timeout: number } ): Promise< Record< string, WixMapModel > > {
	const maps: Record< string, WixMapModel > = {};
	const urls = new Set( [
		...[ ...document.querySelectorAll< HTMLLinkElement >( 'link[href*="/pages/thunderbolt"]' ) ].map( ( link ) => link.href ),
		...performance.getEntriesByType( 'resource' ).map( ( entry ) => entry.name ).filter( ( name ) => name.includes( '/pages/thunderbolt' ) ),
	] );
	await Promise.all( [ ...urls ].map( async ( url ) => {
		for ( let attempt = 0; attempt < args.attempts; attempt++ ) {
			const model = await fetch( url, { signal: AbortSignal.timeout( args.timeout ) } )
				.then( ( response ) => response.ok ? response.json() as Promise< { props?: { render?: { compProps?: Record< string, WixMapModel | null > } } } > : null )
				.catch( () => null );
			if ( model ) {
				for ( const [ id, props ] of Object.entries( model.props?.render?.compProps ?? {} ) ) {
					if ( props?.mapData ) maps[ id ] = { mapData: props.mapData, language: props.language };
				}
				return;
			}
			await new Promise( ( resolve ) => setTimeout( resolve, 250 * ( attempt + 1 ) ) );
		}
	} ) );
	return maps;
}

/** Runs in the page: whether a map's host shows a box with nothing in it yet. */
function isUnmountedWixMap( host: Element ): boolean {
	const bounds = host.getBoundingClientRect();
	// A host with other content is not waiting: the source shows that instead,
	// such as the message for a map the visitor's cookie choice blocks.
	return bounds.width > 0 && bounds.height > 0 && ! host.querySelector( 'iframe' ) && ! host.textContent?.trim();
}

/** Bring every map the viewer has not mounted yet near the viewport, which is what mounts it. */
async function mountWixMaps( page: Page ): Promise< void > {
	const scroll = await page.evaluate( () => [ scrollX, scrollY ] );
	let scrolled = false;
	for ( const handle of await page.$$( WIX_MAP_SELECTOR ) ) {
		if ( ! ( await handle.evaluate( isUnmountedWixMap ).catch( () => false ) ) ) continue;
		scrolled = true;
		await handle.evaluate( ( host ) => host.scrollIntoView( { block: 'center', behavior: 'instant' } ) );
		await page.waitForFunction( ( host ) => host.querySelector( 'iframe[src]' ), handle, { timeout: MAP_MOUNT_MILLISECONDS, polling: 100 } ).catch( () => undefined );
	}
	if ( scrolled ) await page.evaluate( ( [ left, top ] ) => window.scrollTo( { left, top, behavior: 'instant' } ), scroll );
}

/** Runs in the page: put a frame where the viewer never mounted one, filling the map's box as its own would. */
function installWixMapFrame( host: Element ): void {
	const frame = document.createElement( 'iframe' );
	frame.setAttribute( 'title', 'Google Maps' );
	frame.setAttribute( 'width', '100%' );
	frame.setAttribute( 'height', '100%' );
	frame.setAttribute( 'frameborder', '0' );
	frame.setAttribute( 'allowfullscreen', '' );
	frame.style.display = 'block';
	host.replaceChildren( frame );
}

/** Runs in the page: swap an iframe for a visible note of the same size. */
function installWixEmbedNote( frame: Element, args: { note: string; attribute: string; sizedByHost?: boolean } ): void {
	// A custom element's Wix host owns its box; the element itself may be an
	// empty inline placeholder until the vendor script renders into it.
	const bounds = ( args.sizedByHost && frame.parentElement ? frame.parentElement : frame ).getBoundingClientRect();
	if ( bounds.width <= 0 || bounds.height <= 0 ) {
		// Invisible here (another viewport's copy, a collapsed panel): nothing
		// would show, and capture drops hidden iframes anyway. Do not keep the token.
		frame.remove();
		return;
	}
	const note = document.createElement( 'div' );
	note.setAttribute( args.attribute, 'wix' );
	note.setAttribute( 'role', 'note' );
	const font = getComputedStyle( frame.parentElement ?? document.body ).fontFamily;
	note.style.cssText = [
		'box-sizing:border-box',
		'width:100%',
		`max-width:${ Math.round( bounds.width ) }px`,
		`min-height:${ Math.round( bounds.height ) }px`,
		'display:flex',
		'align-items:center',
		'justify-content:center',
		'padding:12px',
		'border:1px dashed rgba(0,0,0,.35)',
		'background:rgba(0,0,0,.03)',
		'color:inherit',
		'text-align:center',
		'font-size:14px',
		'line-height:1.4',
	].join( ';' );
	if ( font ) note.style.fontFamily = font;
	note.textContent = args.note;
	frame.replaceWith( note );
}

async function pointAtGoogleMap( handle: ElementHandle< Element >, embed: string ): Promise< void > {
	const loaded = handle
		.contentFrame()
		.then( ( frame ) => frame?.waitForURL( ( url ) => url.href === embed, { waitUntil: 'load', timeout: MAP_EMBED_LOAD_MILLISECONDS } ) )
		.catch( () => undefined );
	await handle.evaluate(
		( frame, args ) => {
			frame.setAttribute( 'src', args.embed );
			frame.setAttribute( args.attribute, 'wix-google-map' );
			frame.removeAttribute( 'data-src' );
			// Wix sizes the frame to its box, which differs by device. The export
			// writes one device's pixels over this attribute, so say it in CSS too.
			if ( frame.getAttribute( 'height' ) === '100%' ) ( frame as HTMLElement ).style.height = '100%';
		},
		{ embed, attribute: WIX_PORTED_MAP_ATTRIBUTE }
	);
	// Let the reference screenshot show the map; the copy depends only on `src`.
	await loaded;
}

/** Runs in the page: whether every Wix Events venue map has mounted its map. */
function wixEventMapsMounted( selector: string ): boolean {
	return [ ...document.querySelectorAll( selector ) ].every( ( host ) =>
		host instanceof HTMLImageElement
			? Boolean( host.getAttribute( 'src' )?.trim() || host.getAttribute( 'srcset' )?.trim() ) && host.complete
			: Boolean( host.querySelector( 'iframe[src]' ) )
	);
}

/**
 * Runs in the page: put a Google Maps embed where a Wix Events venue map never
 * mounted. The phone's static image link is replaced by the embed (an iframe
 * cannot live inside a link); the desktop host receives the embed as the
 * frame its widget would have mounted.
 */
function installWixEventMapEmbed( host: Element, args: { embed: string; attribute: string } ): void {
	const bounds = host.getBoundingClientRect();
	const frame = document.createElement( 'iframe' );
	frame.setAttribute( 'src', args.embed );
	frame.setAttribute( 'title', 'Map' );
	frame.setAttribute( 'loading', 'lazy' );
	frame.setAttribute( 'allowfullscreen', '' );
	frame.setAttribute( args.attribute, 'wix-google-map' );
	if ( host instanceof HTMLImageElement ) {
		const height = Math.round( bounds.height ) || ( host.width > 0 && host.height > 0 ? Math.round( host.height * ( bounds.width || host.width ) / host.width ) : 0 );
		frame.id = host.id;
		if ( host.className ) frame.className = host.className;
		frame.setAttribute( 'data-hook', 'map' );
		frame.style.cssText = [ 'display:block', 'border:0', 'width:100%', ...( bounds.width > 0 ? [ `max-width:${ Math.round( bounds.width ) }px` ] : [] ), ...( height > 0 ? [ `height:${ height }px` ] : [] ) ].join( ';' );
		const link = host.parentElement;
		const onlyChild = link?.localName === 'a' && [ ...link.childNodes ].every( ( node ) => node === host || ( node.nodeType === Node.TEXT_NODE && ! node.textContent?.trim() ) );
		( onlyChild ? link! : host ).replaceWith( frame );
		return;
	}
	frame.style.cssText = 'display:block;border:0;width:100%;height:100%';
	host.replaceChildren( frame );
}

/**
 * Give every Wix Events venue map on the page its map. Wait (bounded) for the
 * widget's deferred mount, so the copy keeps the source's own map; a map
 * still unmounted at the bound is pointed at a Google Maps embed of the venue
 * the page names (the phone image's search link, else the event's warmup
 * data), or a visible note when it names none. The copy never depends on when
 * hydration landed relative to serialization, and never ships an empty map
 * box or a source-less map image.
 */
export async function portWixEventMaps( page: Page, mountMilliseconds = EVENT_MAP_MOUNT_MILLISECONDS ): Promise< void > {
	if ( ( await page.locator( WIX_EVENT_MAP_SELECTOR ).count().catch( () => 0 ) ) === 0 ) return;
	await page.waitForFunction( wixEventMapsMounted, WIX_EVENT_MAP_SELECTOR, { timeout: mountMilliseconds, polling: 100 } ).catch( () => undefined );
	const warmup = await page.evaluate( () => document.getElementById( 'wix-warmup-data' )?.textContent ?? '' ).catch( () => '' );
	for ( const handle of await page.$$( WIX_EVENT_MAP_SELECTOR ) ) {
		const pending = await handle.evaluate( ( host ) => host instanceof HTMLImageElement
			? ! ( host.getAttribute( 'src' )?.trim() || host.getAttribute( 'srcset' )?.trim() )
			: ! host.querySelector( 'iframe[src]' ) ).catch( () => false );
		if ( ! pending ) continue;
		const href = await handle.evaluate( ( host ) => host.closest( 'a[href]' )?.getAttribute( 'href' ) ?? '' ).catch( () => '' );
		const view = googleMapsViewFromSearchLink( href ) ?? ( warmup ? wixEventVenueView( warmup ) : null );
		const language = await page.evaluate( () => document.documentElement.lang ).catch( () => '' );
		const embed = view ? googleMapsEmbedUrl( view, language || undefined ) : null;
		if ( embed ) await handle.evaluate( installWixEventMapEmbed, { embed, attribute: WIX_PORTED_MAP_ATTRIBUTE } );
		else await handle.evaluate( installWixEmbedNote, { note: wixEmbedNote( 'Map' ), attribute: WIX_UNPORTED_EMBED_ATTRIBUTE } );
	}
}

/**
 * Port Wix map wrappers to Google Maps embeds, rebuild App Market widgets that
 * only show text, and replace the others with a visible note. Runs on the live DOM right before it is frozen.
 */
export async function portWixRuntimeEmbeds( page: Page ): Promise< void > {
	// tsx instruments nested functions with __name(); the built bundle does not.
	await page.evaluate( () => {
		const scope = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
		if ( typeof scope.__name === 'undefined' ) scope.__name = ( fn ) => fn;
	} );
	// Mounted venue maps become ordinary app map iframes, ported below.
	await portWixEventMaps( page );
	// App Market custom elements are registered by vendor scripts rather than
	// loaded in Wix app iframes. Require the identifying appId/appName URL pair.
	const appName = await page.evaluate( () => {
		for ( const script of document.scripts ) {
			try {
				const url = new URL( script.src, location.href );
				if ( url.searchParams.has( 'appId' ) && url.searchParams.has( 'appName' ) ) return url.searchParams.get( 'appName' );
			} catch { /* Ignore malformed script URLs. */ }
		}
		return null;
	} );
	for ( const handle of await page.$$( '[data-testid="custom-element"] > *' ) ) {
		const tagName = await handle.evaluate( ( element ) => element.localName ).catch( () => '' );
		if ( tagName.includes( '-' ) ) {
			const label = appName || tagName.split( '-' ).filter( Boolean ).map( ( part ) => part.charAt( 0 ).toUpperCase() + part.slice( 1 ) ).join( ' ' );
			await handle.evaluate( installWixEmbedNote, { note: wixEmbedNote( label ), attribute: WIX_UNPORTED_EMBED_ATTRIBUTE, sizedByHost: true } );
		}
	}
	await mountWixMaps( page ).catch( () => undefined );
	const hasMap = await page.evaluate( ( selector ) => Boolean( document.querySelector( `${ selector }, iframe[src*="/googleMap"]` ) ), WIX_MAP_SELECTOR );
	const mapModel = hasMap
		? await page.evaluate( readWixMapModel, { attempts: MAP_MODEL_ATTEMPTS, timeout: MAP_MODEL_REQUEST_MILLISECONDS } ).catch( () => ( {} as Record< string, WixMapModel > ) )
		: {};
	const modelEmbed = ( id: string ): string | null => {
		const model = Object.hasOwn( mapModel, id ) ? mapModel[ id ] : undefined;
		const view = wixMapModelView( model );
		return view ? googleMapsEmbedUrl( view, typeof model?.language === 'string' ? model.language : undefined ) : null;
	};
	for ( const handle of await page.$$( WIX_MAP_SELECTOR ) ) {
		if ( ! ( await handle.evaluate( isUnmountedWixMap ).catch( () => false ) ) ) continue;
		const embed = modelEmbed( ( await handle.getAttribute( 'id' ) ) ?? '' );
		await handle.evaluate( installWixMapFrame );
		const frame = await handle.$( 'iframe' );
		if ( ! frame ) continue;
		if ( embed ) await pointAtGoogleMap( frame, embed );
		else await frame.evaluate( installWixEmbedNote, { note: wixEmbedNote( 'Google Maps' ), attribute: WIX_UNPORTED_EMBED_ATTRIBUTE } );
	}
	for ( const handle of await page.$$( 'iframe[src]' ) ) {
		const src = ( await handle.getAttribute( 'src' ).catch( () => null ) ) ?? '';
		const title = ( await handle.getAttribute( 'title' ).catch( () => null ) ) ?? '';
		if ( isWixGoogleMapFrame( src, page.url() ) ) {
			const known = modelEmbed( await handle.evaluate( ( element, selector ) => element.closest( selector )?.id ?? '', WIX_MAP_SELECTOR ).catch( () => '' ) );
			if ( known ) {
				await pointAtGoogleMap( handle, known );
				continue;
			}
			const frame = await handle.contentFrame().catch( () => null );
			if ( frame ) {
				await frame.evaluate( () => {
					const scope = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
					if ( typeof scope.__name === 'undefined' ) scope.__name = ( fn ) => fn;
				} ).catch( () => undefined );
			}
			const view = frame ? await wixMapView( frame ) : null;
			const language = parseUrl( src, page.url() )?.searchParams.get( 'language' ) ?? undefined;
			const embed = view ? googleMapsEmbedUrl( view, language ) : null;
			if ( embed ) await pointAtGoogleMap( handle, embed );
			else await handle.evaluate( installWixEmbedNote, { note: wixEmbedNote( title || 'Google Maps' ), attribute: WIX_UNPORTED_EMBED_ATTRIBUTE } );
		} else if ( wixAppMapView( src, page.url() ) ) {
			const url = parseUrl( src, page.url() );
			const language = ( url?.searchParams.get( 'locale' ) || url?.searchParams.get( 'language' ) ) ?? undefined;
			const embed = googleMapsEmbedUrl( wixAppMapView( src, page.url() )!, language );
			if ( embed ) await pointAtGoogleMap( handle, embed );
		} else if ( wixAppInstance( src, page.url() ) ) {
			if ( await handle.evaluate( ( frame, selector ) => Boolean( frame.closest( selector ) ), WIX_PINNED_CHAT_SELECTOR ).catch( () => false ) ) continue;
			if ( await portWixPlainTextFrame( handle ) ) continue;
			await handle.evaluate( installWixEmbedNote, { note: wixEmbedNote( title ), attribute: WIX_UNPORTED_EMBED_ATTRIBUTE } );
		}
	}
}
