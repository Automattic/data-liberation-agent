import * as cheerio from 'cheerio';
import { ownDocument, readDocument, releaseDocument } from './parsed-documents.js';
import { shareContactLinks } from './shared-contact-links.js';
import type { Element } from 'domhandler';
import { mergeViewportEntranceStates, VIEWPORT_ENTRANCE_ATTRIBUTE } from './viewport-entrances.js';
import { isElementNode } from './html-nodes.js';
import { identitySubsetMerge, RECONCILE_NODE_ATTRIBUTE as NODE, RECONCILE_SEGMENT_ATTRIBUTE as DEVICE_SEGMENT } from './responsive-assembly.js';
import { stylesheetsReferenceIds, type LinkedStylesheetReader } from './responsive-stylesheets.js';
import { standsInForSelect } from './device-select-choices.js';
import type { DeviceDocumentSelection } from './document-selection.js';
import { deviceSources, mergeDeviceCopies } from './device-copy-merge.js';
import { placeMovedComponent, type DeviceBoxes } from './device-moved-component.js';
import { parseSrcset } from './srcset.js';
import { RESPONSIVE_DESKTOP_ONLY_CLASS, RESPONSIVE_MOBILE_ONLY_CLASS } from './viewport-correspondence.js';

export type { LinkedStylesheetReader } from './responsive-stylesheets.js';

const ONLY = 'data-blocks-engine-capture-device-only';
const HIDE = 'data-blocks-engine-capture-device-hide';
const INLINE = 'data-blocks-engine-capture-device-inline';
const CLASS = 'data-blocks-engine-capture-device-class';
const SEGMENT = 'data-blocks-engine-capture-fluid-segment';
const SOURCE_SELECTOR = 'data-blocks-engine-capture-source-selector';

export interface DeviceReconciliationEvidence {
	outcome: 'collapsed-identity-subset' | 'dual-structural';
	reason: string;
	devices: Record<string, { outcome: 'collapsed-identity-subset' | 'dual-structural'; reason?: string; matchedNodes?: number; desktopOnlyElements?: number; mobileOnlyElements?: number; projectedElements?: number; divergedComponents?: number; unpairedElements?: number }>;
}

/** The id a device's own copy of a shared component takes. */
const copyId = ( id: string, key: string ): string => `${ id }--data-blocks-engine-capture-${ key }`;

const ANCHOR_MARKER = '[data-blocks-engine-capture-anchor-target][data-blocks-engine-capture-anchor-source-id]';
export const RESPONSIVE_FRAGMENT = 'data-blocks-engine-capture-responsive-fragment';

/**
 * Anchor markers the capture inserted where a device's runtime scroll landed,
 * keyed by fragment. They are capture evidence, not source components: each
 * device can land a fragment in a different section.
 */
function anchorMarkers( $: cheerio.CheerioAPI ): Map<string, { node: Element; section: string }> {
	const markers = new Map<string, { node: Element; section: string }>();
	$( ANCHOR_MARKER ).each( ( _i, node ) => {
		const fragment = $( node ).attr( 'data-blocks-engine-capture-anchor-target' )!;
		if ( $( node ).attr( 'id' ) === fragment ) markers.set( fragment, { node, section: $( node ).attr( 'data-blocks-engine-capture-anchor-source-id' )! } );
	} );
	return markers;
}

/**
 * Whether `key` shows nothing between a component and its own copy of it. The
 * merge proves what a component looks like, not where it stands: merged into
 * the component's place, a copy on the far side of a shared sibling (a picture
 * a phone shows below the text) would move on that device. Anything the device
 * is sent counts, also an element without a box or out of the flow: what it
 * draws, and over what, is not known here.
 */
function adjoins( component: Element, copy: Element, key: string ): boolean {
	const siblings = component.parent!.children;
	const [ first, last ] = [ siblings.indexOf( component ), siblings.indexOf( copy ) ].sort( ( a, b ) => a - b ) as [ number, number ];
	return siblings.slice( first + 1, last ).every( node => isElementNode( node )
		? ( node.attribs[ HIDE ] ?? '' ).split( ' ' ).includes( key ) || ( node.attribs[ ONLY ] ?? key ) !== key
		: node.type !== 'text' || node.data.trim() === '' );
}

const CAPTURED_FRAME = 'data-blocks-engine-capture-visual-iframe-src=';
/** What YouTube's player script adds to its frame's address on each load: a counter, the page's address, flags. */
const PLAYER_LOAD_PARAMETERS = /(?:&amp;|&|(?<=\?))(?:widgetid|forigin|aoriginsup|vf)=[^&"]*/g;

/**
 * Drop what a player script wrote on a captured frame for one load. The frame
 * ships without its id, and the script numbers it on some devices only: paired
 * by that id, one device's frame reads as a component the other lacks, and the
 * other's own frame is lost. Its load parameters make one video look like
 * another on each device.
 */
function withoutPlayerLoadState( html: string ): string {
	if ( ! html.includes( CAPTURED_FRAME ) ) return html;
	return html.replace( /<iframe\b(?:"[^"]*"|[^">])*>/gi, tag => {
		if ( ! tag.includes( CAPTURED_FRAME ) ) return tag;
		const frame = tag.replace( /\sid="[^"]*"/i, '' );
		return /"https:\/\/www\.youtube(?:-nocookie)?\.com\/embed\//.test( frame ) ? frame.replace( PLAYER_LOAD_PARAMETERS, '' ) : frame;
	} );
}

/** How many texts of a component are stored for one device beside the same text for another. */
function repeatedTexts( $: cheerio.CheerioAPI, component: cheerio.Cheerio< Element > = $( 'body' ) as cheerio.Cheerio< Element > ): number {
	const stored = new Map< string, number >();
	component.find( `[${ ONLY }],[${ HIDE }]` ).filter( ( _i, node ) => ! $( node ).parentsUntil( component ).is( `[${ ONLY }],[${ HIDE }]` ) ).find( '*' ).addBack()
		.not( 'script,style,template,noscript' ).contents().each( ( _i, node ) => {
			const text = node.type === 'text' ? node.data.replace( /\s+/g, ' ' ).trim() : '';
			if ( text ) stored.set( text, ( stored.get( text ) ?? 0 ) + 1 );
		} );
	return [ ...stored.values() ].reduce( ( sum, count ) => sum + count - 1, 0 );
}

const ANCHOR_UNRESOLVED = 'data-blocks-engine-capture-anchor-unresolved';

/**
 * Finding where a jump link lands can fail on one device and succeed on
 * another. A device that renders the section another device landed in gets that
 * device's marker and link target, so one marker serves them all. Where a
 * device saw its own landing, or names another element like the fragment,
 * nothing changes.
 */
function shareAnchorMarkers( documents: Record<string, string>, selection: DeviceDocumentSelection ): Record<string, string> {
	const keys = [ selection.defaultDocument, ...selection.documents.filter( key => key !== selection.defaultDocument ) ].filter( key => documents[ key ] );
	const seen = new Map( keys.map( key => [ key, anchorMarkers( readDocument( documents[ key ]! ) ) ] ) );
	const known = new Map<string, { key: string; node: Element; section: string }>();
	for ( const key of keys ) for ( const [ fragment, marker ] of seen.get( key )! ) if ( ! known.has( fragment ) ) known.set( fragment, { key, ...marker } );
	const shared = { ...documents };
	for ( const key of keys ) {
		const missing = [ ...known ].filter( ( [ fragment ] ) => ! seen.get( key )!.has( fragment ) );
		if ( ! missing.length ) continue;
		const $ = ownDocument( documents[ key ]! );
		const named = new Map<string, Element[]>();
		$( '[id],a[name]' ).each( ( _i, node ) => { for ( const name of new Set( [ node.attribs.id, node.tagName === 'a' ? node.attribs.name : undefined ] ) ) if ( name ) named.set( name, [ ...named.get( name ) ?? [], node ] ); } );
		let changed = false;
		for ( const [ fragment, marker ] of missing ) {
			const sections = named.get( marker.section ) ?? [];
			if ( named.has( fragment ) || sections.length !== 1 ) continue;
			const source = readDocument( documents[ marker.key ]! );
			const node = source( marker.node ).clone();
			node.removeAttr( 'data-blocks-engine-node-id' );
			$( sections[ 0 ]! ).prepend( source.html( node ) );
			const links = ( $of: cheerio.CheerioAPI ) => $of( 'a[data-blocks-engine-capture-anchor-fragment]' ).filter( ( _i, link ) => $of( link ).attr( 'data-blocks-engine-capture-anchor-fragment' ) === fragment );
			const href = links( source ).filter( ( _i, link ) => source( link ).attr( ANCHOR_UNRESOLVED ) === undefined ).first().attr( 'href' );
			if ( href !== undefined ) links( $ ).filter( ( _i, link ) => $( link ).attr( ANCHOR_UNRESOLVED ) !== undefined ).attr( 'href', href ).removeAttr( ANCHOR_UNRESOLVED );
			changed = true;
		}
		if ( changed ) shared[ key ] = $.html();
	}
	return shared;
}

/** Every pairing starts from the unmodified default, never from another
 * device's union. Absence in one pair must not erase another device's nodes.
 */
export function reconcileDeviceDocuments( documents: Record<string, string>, selection: DeviceDocumentSelection, readLinkedStylesheet?: LinkedStylesheetReader, boxes?: DeviceBoxes ): ReturnType< typeof reconcileDevices > {
	// A device whose copies name ids a linked stylesheet selects ships its own
	// document, unless merging the copies leaves none of those ids renamed.
	const separate = new Map<string, string>();
	for ( ;; ) {
		const known = separate.size;
		const result = reconcileDevices( documents, selection, readLinkedStylesheet, separate, boxes );
		if ( separate.size === known ) return result;
	}
}

function reconcileDevices( documents: Record<string, string>, selection: DeviceDocumentSelection, readLinkedStylesheet: LinkedStylesheetReader | undefined, separate: Map<string, string>, boxes: DeviceBoxes | undefined ) {
	documents = Object.fromEntries( Object.entries( shareContactLinks( documents ) ).map( ( [ key, html ] ) => [ key, withoutPlayerLoadState( html ) ] ) );
	documents = shareAnchorMarkers( documents, selection );
	const base = ownDocument( documents[ selection.defaultDocument ] );
	base( 'body *' ).each( ( index, node ) => { base( node ).attr( NODE, String( index ) ); } );
	const original = base.html();
	const merged = cheerio.load( original );
	const reconciled = new Set<string>();
	const sharedSegments = new Map<string, Map<string, string>>();
	const devices: DeviceReconciliationEvidence['devices'] = {};
	const apart = new Set<string>();
	for ( const key of selection.documents ) {
		if ( key === selection.defaultDocument || ! documents[ key ] ) continue;
		if ( separate.has( key ) ) {
			devices[ key ] = { outcome: 'dual-structural', reason: separate.get( key ) };
			continue;
		}
		let reason = 'Device body is unavailable';
		// A marker the device landed in another section would read as a
		// re-nested component. Pair without it and place it per device below.
		const device = readDocument( documents[ key ] );
		const defaultMarkers = anchorMarkers( base );
		const relocated = [ ...anchorMarkers( device ) ].filter( ( [ fragment, marker ] ) => {
			const section = defaultMarkers.get( fragment )?.section;
			return section !== undefined && section !== marker.section;
		} );
		if ( relocated.length ) releaseDocument( documents[ key ], device );
		for ( const [ , marker ] of relocated ) device( marker.node ).remove();
		const relocatedMarkers = new Set( relocated.map( ( [ fragment ] ) => base( defaultMarkers.get( fragment )!.node ).attr( NODE )! ) );
		const pair = identitySubsetMerge( original, relocated.length ? device.html() : documents[ key ], undefined, key, failure => { reason = failure; }, selection.defaultDocument, readLinkedStylesheet, relocatedMarkers );
		if ( ! pair ) {
			devices[ key ] = { outcome: 'dual-structural', reason };
			continue;
		}
		const $ = cheerio.load( `<body>${ pair.body }</body>` );
		const entrances = new Map<string, string>();
		let incompatibleEntrance = false;
		$( `[${ NODE }]` ).filter( ( _i, node ) => $( node ).closest( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length === 0 ).each( ( _i, node ) => {
			const source = $( node );
			const id = source.attr( NODE )!;
			const target = merged( `[${ NODE }="${ id }"]` );
			const left = target.attr( VIEWPORT_ENTRANCE_ATTRIBUTE ), right = source.attr( VIEWPORT_ENTRANCE_ATTRIBUTE );
			if ( left === undefined && right === undefined ) return;
			const scope = { left: [ selection.defaultDocument, ...reconciled ], right: [ selection.defaultDocument, key ], all: selection.documents };
			const state = mergeViewportEntranceStates( left, right, scope );
			if ( state === undefined ) incompatibleEntrance = true;
			else entrances.set( id, state );
		} );
		if ( incompatibleEntrance ) {
			devices[ key ] = { outcome: 'dual-structural', reason: 'Viewport entrance evidence conflicts with an already reconciled device' };
			continue;
		}
		const landing = ( section: string ) => merged( `[${ NODE }]` ).filter( ( _i, node ) => merged( node ).attr( 'id' ) === section );
		if ( relocated.some( ( [ , marker ] ) => {
			const target = landing( marker.section );
			if ( target.length !== 1 ) return true;
			const paired = $( `[${ NODE }="${ target.attr( NODE ) }"]` );
			return paired.length !== 1 || paired.closest( `.${ RESPONSIVE_DESKTOP_ONLY_CLASS }, .${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length > 0;
		} ) ) {
			devices[ key ] = { outcome: 'dual-structural', reason: 'Device anchor landing section is not a shared component' };
			continue;
		}
		// Rows the device groups differently (two fields per default row, one per
		// phone row) nest: each row shell the pair added holds the default's
		// cells and keeps its box only where its device-inline evidence gives
		// one. Shells move nodes, so they apply only while those nodes are still
		// siblings under their default parent.
		const shells = $( 'body *' ).toArray().filter( node => node.attribs[ NODE ] === undefined && node.attribs[ INLINE ] !== undefined &&
			$( node ).closest( `[${ ONLY }], .${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length === 0 && $( node ).children( `[${ NODE }]` ).length > 0 );
		const regroups = shells.map( shell => {
			const parentId = $( shell ).parent().attr( NODE );
			const parent = parentId === undefined ? merged( 'body' ) : merged( `[${ NODE }="${ parentId }"]` );
			const cells = $( shell ).children().toArray().map( child => parent.children( `[${ NODE }="${ child.attribs[ NODE ] ?? '' }"]` ) );
			const movable = parent.length === 1 && cells.length === $( shell ).children().length && cells.every( cell => cell.length === 1 );
			return { shell, cells, movable };
		} );
		if ( regroups.some( regroup => ! regroup.movable ) ) {
			devices[ key ] = { outcome: 'dual-structural', reason: 'Device row regrouping conflicts with an already reconciled device' };
			continue;
		}
		for ( const { shell, cells } of regroups ) {
			const copy = merged( `<${ shell.tagName }>` ).attr( shell.attribs );
			cells[ 0 ]!.before( copy );
			for ( const cell of cells ) copy.append( cell );
		}
		// Only commit landings after every pair check succeeds. The default
		// marker is hidden on this device, either alone or with its component.
		for ( const [ fragment, marker ] of relocated ) {
			const defaultNode = base( defaultMarkers.get( fragment )!.node ).attr( NODE )!;
			merged( `[${ NODE }="${ defaultNode }"]` ).attr( RESPONSIVE_FRAGMENT, fragment );
			const copy = device( marker.node ).clone().attr( 'id', `${ fragment }--data-blocks-engine-capture-${ key }` ).attr( ONLY, key ).attr( RESPONSIVE_FRAGMENT, fragment );
			landing( marker.section ).prepend( device.html( copy ) );
		}
		reconciled.add( key );
		pair.keptApart?.forEach( id => apart.add( id ) );
		devices[ key ] = { outcome: 'collapsed-identity-subset', matchedNodes: pair.matchedNodes, desktopOnlyElements: pair.desktopOnlyElements, mobileOnlyElements: pair.mobileOnlyElements, projectedElements: pair.projectedElements, divergedComponents: pair.divergedComponents, ...( pair.unpairedElements ? { unpairedElements: pair.unpairedElements } : {} ) };
		// Variant clones inherit source markers; only their default-side copies
		// may update the shared tree. New islands are inserted at their pair's
		// actual parent and order, including re-parented components.
		$( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).each( ( _i, node ) => {
			$( node ).attr( ONLY, key ).removeAttr( NODE ).find( `[${ NODE }]` ).removeAttr( NODE );
		} );
		$( `[${ NODE }]` ).each( ( _i, node ) => {
			const source = $( node );
			const target = merged( `[${ NODE }="${ source.attr( NODE ) }"]` );
			if ( source.hasClass( RESPONSIVE_DESKTOP_ONLY_CLASS ) && ! standsInForSelect( base, base( `[${ NODE }="${ source.attr( NODE ) }"]` ).get( 0 )!, device, $ ) ) {
				target.attr( HIDE, [ target.attr( HIDE ), key ].filter( Boolean ).join( ' ' ) );
			}
			// Density candidates the pair added serve every device from one image;
			// each device adds its own to the candidates already merged, less the
			// default's that the pair replaced.
			const srcset = source.attr( 'srcset' );
			const own = base( `[${ NODE }="${ source.attr( NODE ) }"]` ).attr( 'srcset' );
			if ( srcset && srcset !== own ) {
				const candidates = ( value = '' ) => parseSrcset( value ).map( candidate => [ candidate.url, ...candidate.descriptors ].join( ' ' ) );
				const paired = candidates( srcset );
				const replaced = new Set( candidates( own ).filter( candidate => ! paired.includes( candidate ) ) );
				target.attr( 'srcset', [ ...new Set( [ ...candidates( target.attr( 'srcset' ) ).filter( candidate => ! replaced.has( candidate ) ), ...paired ] ) ].join( ', ' ) );
			}
			// Learned geometry is addressed by segment, which each capture numbers
			// itself. The shared element keeps one name; the device's rules follow it.
			const deviceSegment = source.attr( DEVICE_SEGMENT );
			if ( deviceSegment ) {
				if ( ! target.attr( SEGMENT ) ) target.attr( SEGMENT, deviceSegment );
				sharedSegments.set( key, ( sharedSegments.get( key ) ?? new Map() ).set( deviceSegment, target.attr( SEGMENT )! ) );
			}
			const entrance = entrances.get( source.attr( NODE )! );
			if ( entrance !== undefined ) target.attr( VIEWPORT_ENTRANCE_ATTRIBUTE, entrance );
			// A node a row regroup moved keeps the capture address interactions resolve.
			if ( source.attr( SOURCE_SELECTOR ) && target.attr( SOURCE_SELECTOR ) === undefined ) target.attr( SOURCE_SELECTOR, source.attr( SOURCE_SELECTOR )! );
			for ( const attribute of [ INLINE, CLASS ] ) if ( source.attr( attribute ) ) {
				target.attr( attribute, JSON.stringify( { ...JSON.parse( target.attr( attribute ) ?? '{}' ), ...JSON.parse( source.attr( attribute )! ) } ) );
			}
		} );
		$( `[${ ONLY }]` ).filter( ( _i, node ) => $( node ).parents( `[${ ONLY }]` ).length === 0 ).each( ( _i, node ) => {
			const island = $( node );
			island.removeClass( RESPONSIVE_MOBILE_ONLY_CLASS ).find( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).removeClass( RESPONSIVE_MOBILE_ONLY_CLASS );
			const parentId = island.parent().attr( NODE );
			const parent = parentId === undefined ? merged( 'body' ) : merged( `[${ NODE }="${ parentId }"]` );
			const next = island.nextAll( `[${ NODE }]` ).first().attr( NODE );
			if ( next !== undefined ) parent.children( `[${ NODE }="${ next }"]` ).before( $.html( island ) );
			else parent.append( $.html( island ) );
		} );
	}
	const sources = deviceSources( documents, readLinkedStylesheet );
	for ( const node of merged( `[${ HIDE }][id]` ).toArray() ) {
		const component = merged( node ), id = node.attribs.id!;
		// Merging the component around it replaced this one, with its copies.
		if ( ! component.closest( 'body' ).length ) continue;
		// A header or footer has to take the same shape on every route. An image does.
		if ( apart.has( id ) || component.closest( node.tagName === 'img' ? `[${ ONLY }]` : `[${ ONLY }],header,footer` ).length ) continue;
		const copies = new Map( [ ...reconciled ].flatMap( key => {
			const copy = component.siblings( `[${ ONLY }="${ key }"]` ).filter( ( _i, other ) => other.attribs.id === copyId( id, key ) );
			return copy.length === 1 ? [ [ key, copy ] as const ] : [];
		} ) );
		const hidden = ( node.attribs[ HIDE ] ?? '' ).split( ' ' );
		if ( ! copies.size || hidden.some( key => ! copies.has( key ) ) ) continue;
		const inPlace = [ ...reconciled ].filter( key => ! copies.has( key ) || adjoins( node, copies.get( key )!.get( 0 )!, key ) );
		const union = mergeDeviceCopies( base, id, selection.defaultDocument, inPlace, new Set( [ ...reconciled ].filter( key => ! copies.has( key ) ) ), sources );
		if ( ! union ) continue;
		component.replaceWith( union.html );
		const left = hidden.filter( key => ! union.devices.includes( key ) );
		if ( left.length ) merged( `[id="${ id }"]` ).attr( HIDE, left.join( ' ' ) );
		for ( const key of union.devices ) {
			copies.get( key )?.remove();
			if ( copies.has( key ) ) devices[ key ]!.divergedComponents = ( devices[ key ]!.divergedComponents ?? 1 ) - 1;
			for ( const [ from, to ] of union.segments.get( key ) ?? [] ) sharedSegments.set( key, ( sharedSegments.get( key ) ?? new Map() ).set( from, to ) );
		}
	}
	// Copies without an id of their own differ inside the component around them.
	for ( const id of new Set( merged( `[${ HIDE }]:not([id])` ).toArray().flatMap( node => merged( node ).closest( '[id]' ).attr( 'id' ) ?? [] ) ) ) {
		const component = merged( '[id]' ).filter( ( _i, node ) => node.attribs.id === id );
		if ( component.length !== 1 || component.attr( NODE ) === undefined || component.closest( `[${ ONLY }],[${ HIDE }],header,footer` ).length ||
			component.find( `[${ RESPONSIVE_FRAGMENT }]` ).length || component.find( '[id]' ).toArray().some( node => apart.has( node.attribs.id! ) ) ) continue;
		const stored = repeatedTexts( merged, component );
		const union = stored && mergeDeviceCopies( base, id, selection.defaultDocument, [ ...reconciled ], reconciled, sources );
		if ( ! union || repeatedTexts( cheerio.load( union.html ) ) >= stored ) continue;
		const copies = ( key: string ) => merged( `[${ ONLY }="${ key }"][id$="${ copyId( '', key ) }"]` ).length;
		const before = new Map( [ ...reconciled ].map( key => [ key, copies( key ) ] ) );
		component.replaceWith( union.html );
		for ( const key of reconciled ) {
			if ( devices[ key ]!.divergedComponents ) devices[ key ]!.divergedComponents! -= before.get( key )! - copies( key );
			for ( const [ from, to ] of union.segments.get( key ) ?? [] ) sharedSegments.set( key, ( sharedSegments.get( key ) ?? new Map() ).set( from, to ) );
		}
	}
	for ( const node of merged( `[${ HIDE }][id]` ).toArray() ) {
		const component = merged( node ), id = node.attribs.id!, hidden = ( node.attribs[ HIDE ] ?? '' ).split( ' ' );
		if ( apart.has( id ) || component.closest( `[${ ONLY }],header,footer` ).length ) continue;
		const copies = hidden.map( key => merged( `[${ ONLY }="${ key }"]` ).filter( ( _i, other ) => other.attribs.id === copyId( id, key ) ) );
		if ( copies.some( copy => copy.length !== 1 || copy.parent().get( 0 ) === component.parent().get( 0 ) ) ) continue;
		const placed = hidden.map( key => placeMovedComponent( base, id, key, sources, boxes ) );
		if ( placed.some( styles => ! styles ) ) continue;
		const union = mergeDeviceCopies( base, id, selection.defaultDocument, [ ...reconciled ], reconciled, sources );
		if ( ! union ) continue;
		component.replaceWith( union.html );
		copies.forEach( copy => copy.remove() );
		hidden.forEach( ( key, index ) => {
			devices[ key ]!.divergedComponents = ( devices[ key ]!.divergedComponents ?? 1 ) - 1;
			for ( const [ element, style ] of placed[ index ]! ) {
				const target = merged( `[${ NODE }="${ element.attribs[ NODE ] }"]` );
				const inline: Record<string, string> = JSON.parse( target.attr( INLINE ) ?? '{}' );
				inline[ key ] = [ ( inline[ key ] ?? target.attr( 'style' ) ?? '' ).trim().replace( /;+$/, '' ), style ].filter( Boolean ).join( ';' );
				target.attr( INLINE, JSON.stringify( inline ) );
			}
		} );
	}
	for ( const key of reconciled ) {
		const suffix = copyId( '', key );
		const renamed = new Set( merged( `[id$="${ suffix }"]` ).not( `[${ RESPONSIVE_FRAGMENT }]` ).toArray().map( node => node.attribs.id!.slice( 0, -suffix.length ) ) );
		if ( renamed.size && stylesheetsReferenceIds( [ documents[ selection.defaultDocument ]!, documents[ key ]! ], renamed, readLinkedStylesheet, 'linked' ) )
			separate.set( key, 'Divergent component ids require rewriting a linked stylesheet; native selector cascade retained as a separate document' );
	}
	merged( `[${ NODE }]` ).removeAttr( NODE );
	const evidence: DeviceReconciliationEvidence = {
		outcome: reconciled.size ? 'collapsed-identity-subset' : 'dual-structural',
		reason: reconciled.size ? 'Stable identities reconciled under source-owned device selection' : Object.values( devices )[ 0 ]?.reason ?? 'No non-default device document captured',
		devices,
	};
	return { body: merged( 'body' ).html() ?? '', reconciled, sharedSegments, evidence };
}

/** Same selected-document predicate as wrapper visibility, including editor fallback. */
export function deviceGate( key: string, defaultDocument: string ): string {
	return `html[data-blocks-engine-capture-selected-document="${ key }"]${ key === defaultDocument ? ',html:not([data-blocks-engine-capture-selected-document])' : '' }`;
}

/** The gate of one device in a page assembled from device documents, if it is one. */
export function assembledDeviceGate( $: cheerio.CheerioAPI, key: string ): string | undefined {
	const css = $( 'style[data-blocks-engine-capture-device-visibility]' ).text();
	if ( ! css.includes( `html[data-blocks-engine-capture-selected-document="${ key }"]` ) ) return undefined;
	return deviceGate( key, /html:not\([^)]*\) \[data-blocks-engine-capture-device-document="([^"]+)"\]/.exec( css )?.[ 1 ] ?? '' );
}

/** Every device an assembled page selects, by the document that page shows it. */
export function assembledDeviceDocuments( $: cheerio.CheerioAPI ): Map< string, string > {
	const css = $( 'style[data-blocks-engine-capture-device-visibility]' ).text();
	return new Map( [ ...css.matchAll( /html\[data-blocks-engine-capture-selected-document="([^"]+)"\] \[data-blocks-engine-capture-device-document="([^"]+)"\]\{display:contents/g ) ].map( ( [ , device, document ] ) => [ device, document ] ) );
}

export function deviceIslandCss( keys: string[], defaultDocument: string ): string {
	return keys.map( key => deviceGate( key, defaultDocument ).split( ',' ).map( gate =>
		`${ gate } [${ ONLY }]:not([${ ONLY }="${ key }"]),${ gate } [${ HIDE }~="${ key }"]{display:none!important}`
	).join( '' ) ).join( '' );
}
