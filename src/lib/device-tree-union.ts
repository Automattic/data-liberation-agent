import * as cheerio from 'cheerio';
import { cloneNode, type AnyNode, type Element } from 'domhandler';
import { alignDeviceChildren } from './device-child-alignment.js';
import { deviceStyles, structuralRuleChanges } from './device-structural-selectors.js';
import { ID_REFERENCE_ATTRIBUTES, isElementNode } from './html-nodes.js';
import { mergeViewportEntranceStates, VIEWPORT_ENTRANCE_ATTRIBUTE as ENTRANCE, usableViewportEntrance } from './viewport-entrances.js';
import { stylesheetsReferenceIds, type LinkedStylesheetReader } from './responsive-stylesheets.js';
import { CAPTURE_EVIDENCE_PREFIX as P } from './capture-vocabulary.js';
import { adoptRegeneratedFieldIds } from './responsive-assembly.js';
import { compatibleEmbeddedDocumentFrames } from './embedded-document-assets.js';
import { EMBEDDED_DOCUMENT_ATTRIBUTE } from './embedded-document-path.js';

const ONLY = `${ P }device-only`, HIDE = `${ P }device-hide`, INLINE = `${ P }device-inline`, CLASS = `${ P }device-class`;
const GEOMETRY = `${ P }geometry-id`, SEGMENT = `${ P }fluid-segment`, BOX = `${ P }device-box-node`;
const NODE_ID = 'data-blocks-engine-node-id', STATE = `${ P }runtime-state-classes`;
const LANDMARK = /^(?:section|main|nav|header|footer|article|aside|div)$/;
const SINGLE_EVIDENCE = /^(?:glyph-color|text-lines|ported-embed|visual-iframe-.+|fallback-src)$/;

interface Slot {
	sources: Map<string, AnyNode>;
	children?: Slot[];
	entrance?: string;
	wrapper?: { representative: Element; inners: Map<string, Element> };
}

const first = ( slot: Slot ) => slot.sources.values().next().value!;
const childrenOf = ( node: Element ) => node.tagName !== 'body' ? node.children : node.children.filter( child => child.type !== 'comment' && !( child.type === 'text' && /^\s*$/.test( child.data ) ) );

/** Each device's class or style. A device without a style entry keeps the element's own. */
const deviceRecord = ( node: Element, name: string, devices: string[], values: Record<string, string>[] ) => JSON.stringify( Object.fromEntries(
	devices.map( ( id, i ) => [ id, values[ i ]![ name ] ?? '' ] ).filter( ( [ , value ] ) => name === 'class' || value !== ( node.attribs[ name ] ?? '' ) )
) );

function appendChild( parent: Element, child: AnyNode ): void {
	const previous = parent.children.at( -1 ) ?? null;
	child.parent = parent;
	child.prev = previous;
	if ( previous ) previous.next = child;
	parent.children.push( child );
}

/** Plan ordered child lists, then prove them with hidden islands still present. */
export function deviceTreeUnion( documents: Record<string, string>, baseKey: string, read?: LinkedStylesheetReader ) {
	const keys = [ baseKey, ...Object.keys( documents ).filter( key => key !== baseKey ) ];
	if ( keys.slice( 1 ).some( key => !compatibleEmbeddedDocumentFrames( documents[ baseKey ], documents[ key ] ) ) ) return;
	const originals = new Map( keys.map( key => [ key, cheerio.load( documents[ key ] ) ] ) );
	if ( [ ...originals.values() ].some( $ => $( `[${ ENTRANCE }]` ).toArray().some( node => !usableViewportEntrance( node.attribs[ ENTRANCE ] ) ) ) ) return;
	// A form runtime names its fields anew on every load. Pair them by label and place.
	const fields = ( key: string ) => {
		const $ = originals.get( key )!, ids = new Map<string, Element>(), repeated = new Set<string>();
		for ( const node of $( '[id]' ).toArray() ) { if ( ids.has( node.attribs.id! ) ) repeated.add( node.attribs.id! ); ids.set( node.attribs.id!, node ); }
		return { $, ids, repeated };
	};
	if ( originals.get( baseKey )!( 'form' ).length ) for ( const key of keys.slice( 1 ) ) {
		const own = fields( baseKey ), other = fields( key );
		adoptRegeneratedFieldIds( own, other, { desktop: documents[ baseKey ]!, mobile: documents[ key ]! }, new Set( [ ...own.repeated, ...other.repeated ] ), read, true );
	}
	const dangling = ( value: string | undefined ) => value !== undefined && [ ...originals.values() ].every( $ => !value.split( /\s+/ ).some( id => id && $( `[id=${ JSON.stringify( id ) }]` ).length ) );
	const styles = new Map( [ ...originals ].map( ( [ key, $ ] ) => [ key, deviceStyles( $, read ) ] ) );
	const named = new Set( [ ...styles.values() ].flatMap( sheet => sheet ? [ ...sheet.attributes ] : [] ) );
	const complete = [ ...styles.values() ].every( Boolean );
	const reasons = new Set<string>();
	const alternate = ( name: string ) => [ 'class', 'style', GEOMETRY, NODE_ID, ENTRANCE, SEGMENT ].includes( name );
	const compatible = ( a: Element, b: Element ) => {
		if ( a.tagName !== b.tagName || a.namespace !== b.namespace ) return false;
		for ( const name of new Set( [ ...Object.keys( a.attribs ), ...Object.keys( b.attribs ) ] ) ) {
			if ( a.attribs[ name ] === b.attribs[ name ] ) continue;
			// Replay can set an empty string, but cannot remove an attribute.
			if ( ( name === 'class' || name === 'style' ) && ( a.attribs[ name ] === undefined || b.attribs[ name ] === undefined ) ) return false;
			if ( alternate( name ) ) continue;
			// The export copies a marked frame's document and drops its attested box.
			if ( name.startsWith( `${ P }visual-iframe-` ) && a.attribs[ EMBEDDED_DOCUMENT_ATTRIBUTE ] !== undefined && b.attribs[ EMBEDDED_DOCUMENT_ATTRIBUTE ] !== undefined ) continue;
			// Script-toggled classes are recorded only where the capture saw them, a
			// percentage width is exported as authored, and a landmark's label given
			// on one device names the same content on the others.
			if ( name === STATE ) continue;
			// A popup that is not on the page yet has a new id on every load.
			if ( name === 'aria-controls' && complete && !named.has( name ) && dangling( a.attribs[ name ] ) && dangling( b.attribs[ name ] ) ) continue;
			if ( name === `${ P }visual-iframe-width` && /^\d+(?:\.\d+)?%$/.test( a.attribs.width ?? '' ) && a.attribs.width === b.attribs.width ) continue;
			if ( name === 'aria-label' && LANDMARK.test( a.tagName ) && ( a.attribs[ name ] === undefined || b.attribs[ name ] === undefined ) && complete && !named.has( name ) ) continue;
			if ( complete && !named.has( name ) && ( /^(?:fetchpriority|loading|decoding)$/.test( name ) || name.startsWith( 'data-' ) && !name.startsWith( P ) ) ) continue;
			reasons.add( name.startsWith( P ) && SINGLE_EVIDENCE.test( name.slice( P.length ) ) ? `Device-specific ${ name.slice( P.length ) } evidence cannot be stored on one element` : 'Device-specific element attributes' );
			return false;
		}
		return true;
	};
	// A wrapper that styles its own box is neutral on a device that lacks it once
	// that device drops its classes and gives it no box. Rules that still reach
	// it, by id or as a structural neighbour, are checked on the rendered probe.
	const neutral = ( node: Element ): Element => {
		if ( node.attribs.class !== undefined ) node.attribs.class = '';
		if ( node.attribs.class !== undefined || node.attribs.style !== undefined ) node.attribs.style = 'display:contents';
		return node;
	};
	const plainChild = ( outer: Element ): Element | undefined => {
		if ( !complete || outer.tagName !== 'div' || Object.keys( outer.attribs ).some( name => ![ 'id', 'class', 'style', NODE_ID, GEOMETRY ].includes( name ) ) ) return;
		const [ child, ...rest ] = childrenOf( outer );
		if ( !rest.length && child && isElementNode( child ) && child.attribs.id ) return child;
	};
	// A device can list the components of a grid in another order. Each keeps the
	// cell its own rule names, so the list may take the default's order when
	// every component that moves is placed that way on both devices.
	const inDefaultOrder = ( baseNodes: AnyNode[], base: string, nodes: AnyNode[], key: string ): AnyNode[] => {
		const id = ( node: AnyNode ) => isElementNode( node ) ? node.attribs.id : undefined;
		const ranks = new Map( baseNodes.flatMap( ( node, i ) => id( node ) ? [ [ id( node )!, i ] as const ] : [] ) );
		const slots = nodes.flatMap( ( node, i ) => ranks.has( id( node ) ?? '' ) ? [ i ] : [] );
		const shared = slots.map( i => nodes[ i ] as Element );
		const sorted = [ ...shared ].sort( ( a, b ) => ranks.get( a.attribs.id! )! - ranks.get( b.attribs.id! )! );
		if ( new Set( shared.map( id ) ).size !== shared.length || sorted.every( ( node, i ) => node === shared[ i ] ) ) return nodes;
		const moved = sorted.filter( ( node, i ) => node !== shared[ i ] );
		const placed = ( device: string, node: Element ) => styles.get( device )?.placed( originals.get( device )!, node );
		if ( !moved.every( node => placed( key, node ) && placed( base, baseNodes[ ranks.get( node.attribs.id! )! ] as Element ) ) ) return nodes;
		const result = [ ...nodes ];
		slots.forEach( ( at, i ) => { result[ at ] = sorted[ i ]!; } );
		return result;
	};
	const sourcesFor = ( sources: Slot['sources'] ) => [ ...sources ] as [string, Element][];
	function plan( slot: Slot, root = false ): void {
		if ( slot.sources.size === 1 || !isElementNode( first( slot ) ) ) return;
		const sources = sourcesFor( slot.sources );
		let nodes = sources;
		const representative = sources[ 0 ]![ 1 ];
		if ( !root && sources.some( ( [ , node ] ) => !compatible( representative, node ) ) ) {
			const ids = new Set( sources.map( ( [ , node ] ) => node.attribs.id ) );
			const inners = sources.map( ( [ key, node ] ) => { const child = plainChild( node ); return [ key, child && ids.has( child.attribs.id ) ? child : node ] as [string, Element]; } );
			const inner = inners[ 0 ]![ 1 ];
			const wrappers = sources.filter( ( [ , node ], i ) => node !== inners[ i ]![ 1 ] );
			if ( !inner.attribs.id || !wrappers.length || !inners.every( ( [ , node ] ) => node.attribs.id === inner.attribs.id && compatible( inner, node ) ) ||
				wrappers.some( ( [ key, node ] ) => node.attribs.class === undefined && node.attribs.style === undefined && !styles.get( key )?.plainWrapper( originals.get( key )!, node ) ) ||
				wrappers.some( ( [ , node ] ) => node.attribs.id !== wrappers[ 0 ]![ 1 ].attribs.id ) ) return;
			slot.wrapper = { representative: wrappers[ 0 ]![ 1 ], inners: new Map( inners ) };
			nodes = inners;
		}
		let entrance: string | undefined = nodes[ 0 ]![ 1 ].attribs[ ENTRANCE ];
		const seen = [ nodes[ 0 ]![ 0 ] ];
		for ( const [ key, node ] of nodes.slice( 1 ) ) {
			const next = node.attribs[ ENTRANCE ];
			if ( !root && ( entrance !== undefined || next !== undefined ) ) {
				entrance = mergeViewportEntranceStates( entrance, next, { left: seen, right: [ key ], all: keys }, { preferDefaultObserver: true } );
				if ( entrance === undefined ) { slot.wrapper = undefined; reasons.add( 'Incompatible viewport entrance evidence' ); return; }
			}
			seen.push( key );
		}
		slot.entrance = entrance;
		const list: Slot[] = childrenOf( nodes[ 0 ]![ 1 ] ).map( node => ( { sources: new Map( [ [ nodes[ 0 ]![ 0 ], node ] ] ) } ) );
		for ( const [ key, node ] of nodes.slice( 1 ) ) {
			const pairs = alignDeviceChildren( list.map( first ), inDefaultOrder( childrenOf( nodes[ 0 ]![ 1 ] ), nodes[ 0 ]![ 0 ], childrenOf( node ), key ) );
			let i = 0;
			const pending: Slot[] = [];
			let start = 0;
			const insert = ( end: number ) => {
				if ( !pending.length ) return;
				// A gap between matched children may have several valid insertion
				// points. Keep existing edge children at the edges where possible.
				const at = start === 0 && end > 0 && isElementNode( first( list[ 0 ]! ) ) ? 1 : start;
				list.splice( at, 0, ...pending );
				i += pending.length;
				pending.length = 0;
			};
			for ( const [ l, r ] of pairs ) {
				if ( l && r ) { insert( i ); list[ i ]!.sources.set( key, r ); start = ++i; }
				else if ( l ) i++;
				else pending.push( { sources: new Map( [ [ key, r! ] ] ) } );
			}
			insert( i );
		}
		if ( list.some( child => !isElementNode( first( child ) ) && child.sources.size !== slot.sources.size ) ) {
			slot.wrapper = undefined;
			reasons.add( 'Device-specific text nodes require separate parent elements' );
			return;
		}
		slot.children = list.flatMap( child => {
			plan( child );
			if ( child.children || child.sources.size < 3 || !isElementNode( first( child ) ) ) return [ child ];
			// A divergent phone branch must not prevent the default and tablet
			// from sharing their copy of this same logical position.
			const groups: Slot[] = [];
			const textSlots = ( node: Element ) => JSON.stringify( node.children.flatMap( item => item.type === 'text' || item.type === 'comment' ? [ [ item.type, item.data ] ] : [] ) );
			for ( const [ key, node ] of sourcesFor( child.sources ) ) {
				const group = groups.find( other => {
					const sample = first( other ) as Element;
					return compatible( sample, node ) && textSlots( sample ) === textSlots( node );
				} );
				if ( group ) group.sources.set( key, node );
				else groups.push( { sources: new Map( [ [ key, node ] ] ) } );
			}
			if ( groups.length === 1 ) return [ child ];
			for ( const group of groups ) plan( group );
			return groups;
		} );
	}
	const root: Slot = { sources: new Map( [ ...originals ].map( ( [ key, $ ] ) => [ key, $( 'body' )[ 0 ]! ] ) ) };
	plan( root, true );
	if ( !root.children ) return;

	const segments = new Map( keys.slice( 1 ).map( key => [ key, new Map<string, string>() ] ) );
	type Counts = { matchedNodes: number; projectedElements: number; divergedComponents: number; desktopOnlyElements: number; mobileOnlyElements: number };
	const counts = new Map<string, Counts>();
	const render = ( key: string, output = false ) => {
		const original = originals.get( key )!;
		const $ = cheerio.load( original.html() );
		const body = $( 'body' ).empty()[ 0 ]!;
		const active = new Map<Element, { node: Element; parents: Slot[] }>();
		const insertedWrappers: { node: Element; slot: Slot }[] = [];
		const copies: { node: Element; keys: string[]; slot: Slot }[] = [];
		const record = ( node: Element, visible: string[], slot: Slot ) => { copies.push( { node, keys: visible, slot } ); };
		const mark = ( copy: Element, visible: string[], available: string[] ) => {
			if ( !output || visible.length === available.length ) return;
			if ( visible.length === 1 && visible[ 0 ] !== baseKey ) copy.attribs[ ONLY ] = visible[ 0 ]!;
			else copy.attribs[ HIDE ] = available.filter( id => !visible.includes( id ) ).join( ' ' );
		};
		const place = ( slot: Slot, parent: Element, parents: Slot[], available: string[] ) => {
			const source = first( slot );
			if ( !isElementNode( source ) ) { appendChild( parent, cloneNode( source, true ) ); return; }
			const visible = [ ...slot.sources.keys() ];
			const branches = slot.children ? [ visible ] : visible.map( id => [ id ] );
			for ( const branch of branches ) {
				const activeKey = branch.includes( key ) ? key : branch[ 0 ]!;
				const outer = slot.sources.get( activeKey ) as Element;
				const own = slot.wrapper?.inners.get( activeKey ) ?? outer;
				let container = parent;
				if ( slot.children && slot.wrapper ) {
					container = cloneNode( own === outer ? slot.wrapper.representative : outer, false );
					if ( own === outer ) neutral( container );
					appendChild( parent, container );
					mark( container, branch, available );
					record( container, branch, slot );
					if ( branch.includes( key ) ) {
						if ( own !== outer ) active.set( outer, { node: container, parents: [ ...parents, slot ] } );
						else insertedWrappers.push( { node: container, slot } );
					}
				}
				const copy = cloneNode( own, !slot.children );
				appendChild( container, copy );
				if ( container === parent ) mark( copy, branch, available );
				record( copy, branch, slot );
				const descendants = slot.children ? [] : $( copy ).find( '*' ).toArray();
				for ( const node of descendants ) record( node, branch, slot );
				const chain = slot.children ? [ ...parents, slot ] : parents;
				if ( branch.includes( key ) ) [ own, ...( slot.children ? [] : original( own ).find( '*' ).toArray() ) ].forEach( ( node, i ) => active.set( node, { node: i ? descendants[ i - 1 ]! : copy, parents: chain } ) );
				if ( output ) {
					if ( !branch.includes( baseKey ) ) for ( const node of [ copy, ...descendants, ...( container !== parent ? [ container ] : [] ) ] ) if ( node.attribs[ NODE_ID ] ) node.attribs[ NODE_ID ] = `${ branch[ 0 ] }:${ node.attribs[ NODE_ID ] }`;
					if ( slot.children ) {
						const attrs = branch.map( id => {
							const node = slot.wrapper?.inners.get( id ) ?? slot.sources.get( id ) as Element;
							const extra = restated.get( id )!.get( node );
							return extra ? { ...node.attribs, style: [ node.attribs.style?.replace( /;\s*$/, '' ), extra ].filter( Boolean ).join( ';' ) } : node.attribs;
						} );
						for ( const [ name, marker ] of [ [ 'class', CLASS ], [ 'style', INLINE ] ] ) if ( attrs.some( attr => attr[ name ] !== attrs[ 0 ]![ name ] ) ) {
							copy.attribs[ marker ] = deviceRecord( copy, name, branch, attrs );
							for ( const id of branch ) if ( id !== baseKey ) counts.get( id )!.projectedElements++;
						}
						if ( container !== parent ) {
							const boxes = branch.map( id => {
								const wrapper = slot.sources.get( id ) as Element;
								return wrapper === slot.wrapper!.inners.get( id ) ? neutral( cloneNode( slot.wrapper!.representative, false ) ).attribs : wrapper.attribs;
							} );
							for ( const [ name, marker ] of [ [ 'class', CLASS ], [ 'style', INLINE ] ] as const ) if ( boxes.some( box => box[ name ] !== boxes[ 0 ]![ name ] ) ) {
								container.attribs[ marker ] = deviceRecord( container, name, branch, boxes );
							}
						}
						const states = [ ...new Set( attrs.flatMap( attr => attr[ STATE ]?.split( /\s+/ ).filter( Boolean ) ?? [] ) ) ];
						if ( states.length ) copy.attribs[ STATE ] = states.join( ' ' );
						const label = attrs.find( attr => attr[ 'aria-label' ] !== undefined )?.[ 'aria-label' ];
						if ( label !== undefined ) copy.attribs[ 'aria-label' ] = label;
						if ( slot.entrance !== undefined ) copy.attribs[ ENTRANCE ] = slot.entrance;
						const geometry = [ ...new Set( attrs.flatMap( attr => attr[ GEOMETRY ]?.split( /\s+/ ) ?? [] ) ) ];
						if ( geometry.length ) copy.attribs[ GEOMETRY ] = geometry.join( ' ' );
						const segment = attrs.find( attr => attr[ SEGMENT ] )?.[ SEGMENT ];
						if ( segment ) copy.attribs[ SEGMENT ] = segment;
						const box: Record<string, string> = {};
						branch.forEach( ( id, i ) => {
							if ( id === baseKey ) return;
							const attr = attrs[ i ]!;
							if ( attr[ SEGMENT ] && segment ) segments.get( id )!.set( attr[ SEGMENT ], segment );
							if ( attr[ NODE_ID ] && attrs[ 0 ]![ NODE_ID ] ) box[ id ] = attr[ NODE_ID ];
							if ( branch.includes( baseKey ) ) counts.get( id )!.matchedNodes++;
						} );
						if ( Object.keys( box ).length ) copy.attribs[ BOX ] = JSON.stringify( box );
					}
					for ( const [ id, count ] of counts ) if ( branch.includes( id ) !== branch.includes( baseKey ) ) {
						count.divergedComponents++;
						if ( branch.includes( id ) ) count.mobileOnlyElements += 1 + descendants.length;
						else count.desktopOnlyElements += 1 + descendants.length;
					}
				}
				for ( const child of slot.children ?? [] ) place( child, copy, chain, branch );
			}
		};
		for ( const child of root.children! ) place( child, body, [ root ], keys );
		return { $, active, copies, insertedWrappers };
	};

	const restated = new Map( keys.map( key => [ key, new Map<Element, string>() ] ) );
	const localChange = ( slot: Slot ) => slot.children?.some( child => child.wrapper || child.sources.size !== slot.sources.size || !child.children && child.sources.size > 1 && isElementNode( first( child ) ) );
	const separate = ( slots: Set<Slot> ) => {
		if ( slots.has( root ) ) return false;
		for ( const slot of slots ) { slot.children = undefined; slot.wrapper = undefined; }
		return true;
	};
	// A form is one thing to fill in: when any of its fields needs a copy per
	// device, the whole form does, so no copy holds another device's fields.
	const holdsControl = ( node: AnyNode ): boolean => isElementNode( node ) && ( /^(?:input|select|textarea)$/.test( node.tagName ) && node.attribs.type !== 'hidden' || node.children.some( holdsControl ) );
	const splitsControl = ( slot: Slot ): boolean => slot.children!.some( child => child.children && child.sources.size === slot.sources.size ? splitsControl( child ) : isElementNode( first( child ) ) && [ ...child.sources.values() ].some( holdsControl ) );
	const keepForms = ( slot: Slot ): void => {
		const node = first( slot );
		if ( !slot.children ) return;
		if ( isElementNode( node ) && node.tagName === 'form' && slot.sources.size > 1 && splitsControl( slot ) ) { separate( new Set( [ slot ] ) ); reasons.add( 'Form fields differ per device' ); }
		else slot.children.forEach( keepForms );
	};
	for ( ;; ) {
		keepForms( root );
		const split = new Set<Slot>();
		for ( const map of restated.values() ) map.clear();
		for ( const [ key, original ] of originals ) {
			const { $, active, copies, insertedWrappers } = render( key );
			for ( const { node, slot } of insertedWrappers ) if ( !styles.get( key )?.plainWrapper( $, node ) ) split.add( slot );
			structuralRuleChanges( styles.get( key ), original, $, active, ( source, selector ) => {
				const parents = active.get( source )?.parents ?? [];
				const nearest = [ ...parents ].reverse().find( localChange );
				if ( nearest ) split.add( nearest );
				if ( !nearest || selector.includes( ':has(' ) ) for ( const child of original( source ).find( '*' ).toArray() ) {
					const changed = [ ...( active.get( child )?.parents ?? [] ) ].reverse().find( localChange );
					if ( changed ) split.add( changed );
				}
			}, copies.some( copy => copy.slot.wrapper ), ( source, declarations ) => {
				// Only a shared element has a style of its own per device.
				const slot = active.get( source )?.parents.at( -1 );
				if ( !slot || ( slot.wrapper?.inners.get( key ) ?? slot.sources.get( key ) ) !== source || slot.sources.size < 2 ) return false;
				if ( [ ...slot.sources ].some( ( [ id, node ] ) => ( slot.wrapper?.inners.get( id ) ?? node as Element ).attribs.style === undefined ) !== [ ...slot.sources ].every( ( [ id, node ] ) => ( slot.wrapper?.inners.get( id ) ?? node as Element ).attribs.style === undefined ) ) return false;
				restated.get( key )!.set( source, [ ...new Set( [ ...( restated.get( key )!.get( source )?.split( ';' ) ?? [] ), ...declarations.split( ';' ) ] ) ].join( ';' ) );
				return true;
			} );
		}
		if ( split.size ) {
			if ( !separate( split ) ) return;
			reasons.add( 'Structural selectors require separate child lists' );
			continue;
		}
		for ( const key of keys.slice( 1 ) ) {
			counts.set( key, { matchedNodes: 0, projectedElements: 0, divergedComponents: 0, desktopOnlyElements: 0, mobileOnlyElements: 0 } );
			segments.get( key )!.clear();
		}
		const { $, copies } = render( baseKey, true );
		const aliases = new Map( keys.map( key => [ key, new Map<string, string>() ] ) );
		const taken = new Set( $( '[id]' ).toArray().map( node => node.attribs.id ) );
		const seen = new Set( $( 'html[id], head [id], body[id]' ).toArray().map( node => node.attribs.id ) );
		// Prefer the base spelling even when its copy appears later in the list.
		for ( const { node, keys: visible } of [ ...copies ].sort( ( a, b ) => Number( b.keys.includes( baseKey ) ) - Number( a.keys.includes( baseKey ) ) ) ) {
			const id = node.attribs.id;
			if ( !id ) continue;
			if ( seen.has( id ) ) {
				let alias = `${ id }--data-blocks-engine-capture-${ visible[ 0 ] }`;
				for ( let n = 2; taken.has( alias ); n++ ) alias = `${ id }--data-blocks-engine-capture-${ visible[ 0 ] }-${ n }`;
				for ( const key of visible ) if ( !aliases.get( key )!.has( id ) ) aliases.get( key )!.set( id, alias );
				node.attribs.id = alias;
				taken.add( alias );
			}
			seen.add( id );
		}
		const renamed = new Set( [ ...aliases.values() ].flatMap( map => [ ...map.keys() ] ) );
		if ( renamed.size && stylesheetsReferenceIds( Object.values( documents ), renamed, read, 'linked' ) ) return;
		for ( const { node, keys: visible, slot } of copies ) {
			for ( const name of [ ...ID_REFERENCE_ATTRIBUTES, 'href' ] ) {
				const value = node.attribs[ name ];
				if ( !value || name === 'href' && !value.startsWith( '#' ) ) continue;
				const variants = visible.map( id => {
					const map = aliases.get( id )!;
					return name === 'href' ? `#${ map.get( value.slice( 1 ) ) ?? value.slice( 1 ) }` : value.replace( /\S+/g, token => map.get( token ) ?? token );
				} );
				if ( variants.every( variant => variant === variants[ 0 ] ) ) node.attribs[ name ] = variants[ 0 ]!;
				else split.add( slot );
			}
		}
		if ( !split.size ) return { body: $( 'body' ).html() ?? '', counts, segments, aliases, reasons: [ ...reasons ] };
		if ( !separate( split ) ) return;
		reasons.add( 'Device-specific ID references require separate elements' );
	}
}
