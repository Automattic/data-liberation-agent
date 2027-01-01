import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { mediaFamily } from './capture-export-collection.js';
import { cascadedValue, deviceStyles, restoredCascade, type ComparedElement, type DeviceStyles } from './device-cascade.js';
import { inDefaultOrder } from './device-item-order.js';
import { isElementNode } from './html-nodes.js';
import { positionalSelectorPath } from './positional-selector.js';
import type { LinkedStylesheetReader } from './responsive-stylesheets.js';
import { renditionDensity, srcsetCandidates } from './srcset.js';
import { NODE_ID_ATTRIBUTE } from './screenshot/box-tree.js';
import { inlineDeclarations } from './viewport-correspondence.js';
import { mergeViewportEntranceStates, VIEWPORT_ENTRANCE_ATTRIBUTE } from './viewport-entrances.js';

/**
 * One tree for a component whose devices render the same content in different
 * containers (a list a phone wraps in rows of its own, a shop page without its
 * sidebar). Splitting such a component ships every word of it once per device.
 *
 * The devices' content is matched in document order. An element that holds the
 * same content on two devices is one element with each device's classes and
 * inline style. A container only some devices have stays in the tree and has no
 * box on the others (`display:contents`); content only some devices render is
 * shown there alone. The boxes each device draws are then its own, and the
 * cascade comparison proves that its styles are too. A component that fails any
 * step keeps one copy per device.
 */

const ONLY = 'data-blocks-engine-capture-device-only';
const HIDE = 'data-blocks-engine-capture-device-hide';
const INLINE = 'data-blocks-engine-capture-device-inline';
const CLASS = 'data-blocks-engine-capture-device-class';
/** On a `<picture>` the merge writes: its sources hold the files of one device each. */
const SOURCES = 'data-blocks-engine-capture-device-sources';
const SEGMENT = 'data-blocks-engine-capture-fluid-segment';
const SOURCE_SELECTOR = 'data-blocks-engine-capture-source-selector';
const UNRENDERED = new Set( [ 'script', 'style', 'link', 'meta', 'noscript', 'template' ] );
/** Elements that are one piece of content, whatever they hold. */
const ATOMIC = new Set( [ 'img', 'svg', 'canvas', 'video', 'audio', 'iframe', 'embed', 'object', 'input', 'select', 'textarea', 'picture', 'hr' ] );
/** Containers without a box or meaning of their own. */
const PLAIN = new Set( [ 'div', 'span', 'section', 'article' ] );
const plain = ( node: Element ): boolean => PLAIN.has( node.tagName ) || node.tagName.includes( '-' );
/** Attributes that name a generated id or repeat what a wrapper states. */
const INCIDENTAL = /^(?:class|style|id|role|tabindex|data-.*|aria-(?:controls|labelledby|describedby|owns))$/;

export interface DeviceSource {
	$: cheerio.CheerioAPI;
	styles: DeviceStyles;
	/** The media condition only this device's document meets, when it has one. */
	media?: string;
}
export type DeviceSources = ( key: string ) => DeviceSource | undefined;

/** Parses each device document and its styles once, for all components of a page. */
export function deviceSources( documents: Record< string, string >, read: LinkedStylesheetReader | undefined ): DeviceSources {
	const sources = new Map< string, DeviceSource | undefined >();
	return key => {
		if ( ! sources.has( key ) ) {
			const $ = cheerio.load( documents[ key ]! );
			const styles = deviceStyles( $, read );
			const width = narrowViewport( $ );
			$( [ ...UNRENDERED ].join() ).remove();
			sources.set( key, styles && { $, styles, ...( width ? { media: `(max-width:${ width }px)` } : {} ) } );
		}
		return sources.get( key );
	};
}

/** Browsers do not make a desktop window narrower than this. */
const NARROWEST_WINDOW = 450;

/**
 * The fixed width a phone document lays itself out in (`width=320`), whatever
 * phone shows it. A document that takes the width of its screen has none, and
 * neither has one as wide as a window could be: another device's document
 * would meet its media condition too.
 */
function narrowViewport( $: cheerio.CheerioAPI ): number | undefined {
	const width = Number( /(?:^|[\s,;])width\s*=\s*(\d+)(?![\w.%-])/i.exec( $( 'meta[name="viewport" i]' ).last().attr( 'content' ) ?? '' )?.[ 1 ] );
	return width > 0 && width < NARROWEST_WINDOW ? width : undefined;
}

const childNodes = ( node: AnyNode ): AnyNode[] => 'children' in node ? node.children : [];
const isText = ( node: AnyNode ): boolean => node.type === 'text' && ( node.data ?? '' ).trim() !== '';
const contentNodes = ( nodes: readonly AnyNode[] ): AnyNode[] => nodes.filter( node => isText( node ) || ( isElementNode( node ) && ! UNRENDERED.has( node.tagName ) && node.attribs[ ONLY ] === undefined ) );
/** What a container without a meaning of its own tells a reader. */
const TOLD = /^(?:title|lang|dir|hidden|inert|aria-(?!controls|labelledby|describedby|owns).*)$/;
const attributesOf = ( node: Element, ...except: string[] ): string => JSON.stringify( Object.entries( node.attribs ).filter( ( [ name ] ) => ! except.includes( name ) && ( plain( node ) ? TOLD.test( name ) : ! INCIDENTAL.test( name ) ) ).sort( ( [ a ], [ b ] ) => a < b ? -1 : 1 ) );
/** The direction an element's text runs in. */
function direction( node: Element ): string {
	for ( let current: AnyNode | null = node; current; current = current.parent ) if ( isElementNode( current ) && /^(?:ltr|rtl|auto)$/i.test( current.attribs.dir ?? '' ) ) return current.attribs.dir!.toLowerCase();
	return 'ltr';
}
/** What a node is, without the ids, classes and styles each device gives it. */
const outline = ( node: AnyNode ): string => ! isElementNode( node ) ? JSON.stringify( ( node.type === 'text' ? node.data : '' ).replace( /\s+/g, ' ' ).trim() )
	: `<${ node.tagName } ${ attributesOf( node ) }${ node.tagName === 'svg' || childNodes( node ).length === 0 ? '' : ' ' }>${ contentNodes( childNodes( node ) ).map( outline ).join( '' ) }`;

/** The pixel box an image's own style gives it. */
function pictureBox( node: Element ): { width: number; height: number; fit: string } | undefined {
	const style = new Map( inlineDeclarations( node.attribs.style ?? '' ).map( text => [ text.slice( 0, text.indexOf( ':' ) ).trim().toLowerCase(), text.slice( text.indexOf( ':' ) + 1 ).trim() ] ) );
	const px = ( name: string ) => Number( /^([\d.]+)px$/.exec( style.get( name ) ?? '' )?.[ 1 ] );
	return px( 'width' ) && px( 'height' ) ? { width: px( 'width' ), height: px( 'height' ), fit: `${ style.get( 'object-fit' ) } ${ style.get( 'object-position' ) }` } : undefined;
}

/**
 * Two devices' files of one picture for one box: one image serves both, with
 * the device's file as its denser candidate. A file requested for another box
 * is a rendition of its own, not a density: the browser would then choose it
 * by the pixel density of the screen, not by the device.
 */
function sharedPicture( mine: Element, theirs: Element ): string[] | undefined {
	if ( mine.tagName !== 'img' || theirs.tagName !== 'img' || mine.attribs.srcset || theirs.attribs.srcset || attributesOf( mine, 'src' ) !== attributesOf( theirs, 'src' ) ) return undefined;
	const left = pictureBox( mine ), right = pictureBox( theirs ), urls = [ mine.attribs.src ?? '', theirs.attribs.src ?? '' ] as const;
	if ( ! left || ! right || left.fit !== right.fit || left.width !== right.width || left.height !== right.height ) return undefined;
	const crop = ( url: string ) => /\/crop\/[^/]+/i.exec( url )?.[ 0 ];
	if ( ! urls.every( url => URL.canParse( url ) ) || mediaFamily( urls[ 0 ] ) !== mediaFamily( urls[ 1 ] ) || crop( urls[ 0 ] ) !== crop( urls[ 1 ] ) ) return undefined;
	const density = renditionDensity( ...urls );
	return density ? [ `${ urls[ 1 ] } ${ density }x` ] : undefined;
}

/**
 * Whether two devices' files are one rendition, compressed or sharpened
 * differently. Both then have the same size and show the same part of the
 * picture, so the default's file looks the same in the device's box. A device
 * without a media condition of its own cannot be offered its file.
 */
function recompressed( mine: Element, theirs: Element ): boolean {
	if ( mine.tagName !== 'img' || theirs.tagName !== 'img' || mine.attribs.srcset || theirs.attribs.srcset || attributesOf( mine, 'src' ) !== attributesOf( theirs, 'src' ) ) return false;
	const rendition = ( { attribs }: Element ) => /\/v1\/(?:fill|fit|crop)\//i.test( attribs.src ?? '' ) ? attribs.src!.replace( /,(?:q_\d+|usm_[\d._]+)(?=[,/])/gi, '' ) : undefined;
	return rendition( mine ) !== undefined && rendition( mine ) === rendition( theirs );
}

/** What chooses an image's file and when it loads; the rest of an image is what it shows. */
const FILE_ATTRIBUTES = [ 'src', 'srcset', 'sizes', 'width', 'height', 'loading', 'fetchpriority' ];

/**
 * The candidates `theirs` offers its device, for a `<source>` beside the other
 * device's file: the same picture, in a file or a crop of its own. The browser
 * then chooses among exactly the files the device's own image offered, at any
 * pixel density. Undefined when the images differ in more than their files.
 */
function pictureCandidates( mine: Element, theirs: Element ): Record< string, string > | undefined {
	const files = [ mine, theirs ].map( ( { attribs } ) => [ attribs.src ?? '', ...srcsetCandidates( attribs.srcset ?? '' ).map( ( { url } ) => url ) ] ) as [ string[], string[] ];
	if ( mine.tagName !== 'img' || theirs.tagName !== 'img' || attributesOf( mine, ...FILE_ATTRIBUTES ) !== attributesOf( theirs, ...FILE_ATTRIBUTES ) ) return undefined;
	if ( ! files.flat().every( url => URL.canParse( url ) && mediaFamily( url ) === mediaFamily( files[ 0 ][ 0 ]! ) ) ) return undefined;
	const candidates = srcsetCandidates( theirs.attribs.srcset ?? '' ), widths = candidates.some( ( { density } ) => ! density ) && /\s\d+w\s*(?:,|$)/.test( theirs.attribs.srcset! );
	// `src` is the 1x candidate of an image whose `srcset` names none.
	const srcset = [ ...( widths || candidates.some( ( { size } ) => size === 1 ) ? [] : [ theirs.attribs.src! ] ), ...( candidates.length ? [ theirs.attribs.srcset!.trim() ] : [] ) ].join( ', ' );
	return { srcset, ...( widths && theirs.attribs.sizes ? { sizes: theirs.attribs.sizes } : {} ) };
}

interface Unit { node: AnyNode; key: string; within: string }
/**
 * The text and media of a component in order. Each is named with the meaningful
 * elements around it: a link, a list or a control cannot lose its box, so equal
 * words inside different ones are not one piece of content.
 */
function unitsOf( root: AnyNode, within = '', units: Unit[] = [] ): Unit[] {
	if ( isText( root ) || ( isElementNode( root ) && ATOMIC.has( root.tagName ) ) ) units.push( { node: root, key: `${ within } ${ outline( root ) }`, within } );
	else for ( const child of contentNodes( childNodes( root ) ) ) unitsOf( child, isElementNode( root ) && ! plain( root ) ? `${ within } ${ root.tagName }` : within, units );
	return units;
}

/** How alike the containers around two nodes are, from 0 to 1. */
function surroundings( root: AnyNode, other: AnyNode ): ( a: AnyNode, b: AnyNode ) => number {
	const memo = new Map< AnyNode, Set< string > >();
	const around = ( node: AnyNode, top: AnyNode ) => {
		let names = memo.get( node );
		if ( ! names ) {
			memo.set( node, names = new Set() );
			for ( let current = node.parent; current && current !== top; current = current.parent ) if ( isElementNode( current ) ) names.add( `${ current.tagName } ${ current.attribs.class ?? '' }` );
		}
		return names;
	};
	return ( a, b ) => {
		const left = around( a, root ), right = around( b, other );
		return [ ...left ].filter( name => right.has( name ) ).length / Math.max( left.size, right.size, 1 );
	};
}

/** The longest common subsequence of two lists, weighted by `score` (0: not a match). */
function align< T, U >( left: readonly T[], right: readonly U[], score: ( a: T, b: U ) => number ): Array< [ number, number ] > {
	const best = Array.from( { length: left.length + 1 }, () => new Array< number >( right.length + 1 ).fill( 0 ) );
	const scores = left.map( a => right.map( b => score( a, b ) ) );
	for ( let i = left.length - 1; i >= 0; i-- ) for ( let j = right.length - 1; j >= 0; j-- )
		best[ i ]![ j ] = Math.max( best[ i + 1 ]![ j ]!, best[ i ]![ j + 1 ]!, scores[ i ]![ j ]! ? scores[ i ]![ j ]! + best[ i + 1 ]![ j + 1 ]! : 0 );
	const pairs: Array< [ number, number ] > = [];
	for ( let i = 0, j = 0; i < left.length && j < right.length; ) {
		if ( scores[ i ]![ j ]! && best[ i ]![ j ] === scores[ i ]![ j ]! + best[ i + 1 ]![ j + 1 ]! ) pairs.push( [ i++, j++ ] );
		else if ( best[ i ]![ j ] === best[ i + 1 ]![ j ] ) i++;
		else j++;
	}
	return pairs;
}

const idsIn = ( root: Element ): Set< string > => new Set( [ root, ...cheerio.load( '' )( root ).find( '[id]' ).toArray() ].flatMap( node => node.attribs.id ?? [] ) );

class Unmergeable extends Error {
	/** The device whose rendering could not join. */
	device?: string;
}

/**
 * Off until an importer release has the fixes for blocks-engine#11045 (such an
 * image loses its crop) and blocks-engine#11046 (inside a link, every device
 * gets the default file). Each device keeps an image element of its own.
 */
const OWN_FILES_ENABLED: boolean = false;

/** One component's tree while its devices are merged into it. */
class ComponentUnion {
	readonly $: cheerio.CheerioAPI;
	readonly root: Element;
	/** The element of each device's own document that an element of the tree stands for. */
	private readonly own = new Map< Element, Map< string, Element > >();
	/** Elements one device adds, with the element of its document each copies. */
	private readonly islands = new Map< Element, Element >();
	/** Denser files of an image's picture that other devices requested. */
	private readonly files = new Map< Element, string[] >();
	/** Files of its own that a device shows an image from, by device. */
	private readonly candidates = new Map< Element, Map< string, Record< string, string > > >();
	private readonly segments = new Map< string, Map< string, string > >();
	private readonly devices: string[];
	private readonly positions = new Map< Element, string >();
	private restructured = false;
	private myIds: ReadonlySet< string > = new Set();
	private theirIds: ReadonlySet< string > = new Set();
	/** Ids another element of the device's component names: the panel a button opens. */
	private theirNamed: ReadonlySet< string > = new Set();

	constructor( base: cheerio.CheerioAPI, component: Element, private readonly defaultKey: string, defaultOwn: Element, private readonly sources: DeviceSources, private readonly joining: readonly string[] ) {
		this.devices = [ defaultKey ];
		const body = base( 'body' ).get( 0 ) as Element;
		const copy = cheerio.load( base.html( component ), null, false );
		this.$ = copy;
		this.root = copy.root().children().get( 0 ) as Element;
		// Captured interactions address elements by position, which wrappers change.
		const originals = [ component, ...base( component ).find( '*' ).toArray() ];
		const defaults = [ defaultOwn, ...cheerio.load( '' )( defaultOwn ).find( '*' ).toArray() ];
		const rendered = ( nodes: Element[] ) => nodes.filter( node => ! UNRENDERED.has( node.tagName ) && ! this.inside( node, UNRENDERED ) );
		const own = rendered( defaults ), captured = rendered( originals );
		rendered( [ this.root, ...copy( this.root ).find( '*' ).toArray() ] ).forEach( ( node, index ) => {
			this.own.set( node, new Map( [ [ defaultKey, own[ index ]! ] ] ) );
			if ( ! node.attribs.id && node.attribs[ SOURCE_SELECTOR ] === undefined ) this.positions.set( node, positionalSelectorPath( captured[ index ]!, { stop: body, prefix: 'body > ', index: 'if-repeated' } ) );
		} );
		this.myIds = idsIn( component );
	}

	private inside( node: Element, tags: ReadonlySet< string > ): boolean {
		for ( let parent = node.parent; parent; parent = parent.parent ) if ( isElementNode( parent ) && tags.has( parent.tagName ) ) return true;
		return false;
	}

	/** Adds one device's rendering of the component. */
	add( key: string, component: Element ): void {
		const mine = unitsOf( this.root ), theirs = unitsOf( component );
		const spans = new Map< AnyNode, [ number, number ] >();
		// Equal text can stand twice (a page's title and the link to it).
		const alike = surroundings( this.root, component );
		align( mine, theirs, ( a, b ) => a.key === b.key || ( a.within === b.within && ( this.picture( a.node, b.node ) || this.ownFiles( a.node, b.node, key ) || this.recompressed( a.node, b.node ) ) ) ? 1 + a.key.length / 1000 + alike( a.node, b.node ) / 2 : 0 ).forEach( ( [ i, j ], index ) => {
			for ( const node of [ mine[ i ]!.node, theirs[ j ]!.node ] ) for ( let current: AnyNode | null = node; current; current = current.parent ) {
				const span = spans.get( current );
				if ( span ) span[ 1 ] = index; else spans.set( current, [ index, index ] );
			}
		} );
		if ( ! spans.has( this.root ) || ! spans.has( component ) ) throw new Unmergeable( 'no shared content' ); // failure-class: representability:block
		this.devices.push( key );
		this.theirIds = idsIn( component );
		this.theirNamed = new Set( cheerio.load( '' )( component ).find( '*' ).toArray().flatMap( node => ( node.attribs[ 'aria-controls' ] ?? '' ).split( /\s+/ ) ) );
		this.pair( this.root, component, key, spans );
	}

	/** The files a device adds to an image of the tree, when it shows the same picture. */
	private picture( mine: AnyNode, theirs: AnyNode ): string[] | undefined {
		const own = isElementNode( mine ) ? this.own.get( mine )?.get( this.defaultKey ) : undefined;
		return own && isElementNode( theirs ) && own.attribs.src !== theirs.attribs.src ? sharedPicture( own, theirs ) : undefined;
	}

	/** Whether the default's file of an image of the tree serves a device too. */
	private recompressed( mine: AnyNode, theirs: AnyNode ): boolean {
		const own = isElementNode( mine ) ? this.own.get( mine )?.get( this.defaultKey ) : undefined;
		return !! own && isElementNode( theirs ) && recompressed( own, theirs );
	}

	/** The files `key` shows an image of the tree from, when a media condition can offer them to it alone. */
	private ownFiles( mine: AnyNode, theirs: AnyNode, key: string ): Record< string, string > | undefined {
		const own = isElementNode( mine ) ? this.own.get( mine )?.get( this.defaultKey ) : undefined;
		if ( ! OWN_FILES_ENABLED || ! own || ! isElementNode( theirs ) || own.tagName !== 'img' || own.parent && isElementNode( own.parent ) && own.parent.tagName === 'picture' ) return undefined;
		const candidates = pictureCandidates( own, theirs ), device = this.sources( key ), other = this.sources( this.defaultKey );
		if ( ! candidates || ! device?.media || ! other || other.media ) return undefined;
		// Another phone's document can meet the same condition.
		if ( this.joining.some( name => name !== key && this.sources( name )?.media ) ) return undefined;
		// The size of a file, and the size an image states for it, may not reach the page.
		const boxed = ( { $, styles }: DeviceSource, node: Element ) => [ 'width', 'height' ].every( property => ! [ undefined, null, 'auto' ].includes( cascadedValue( styles, $, node, property ) ) );
		return boxed( other, own ) && boxed( device, theirs ) ? candidates : undefined;
	}

	/**
	 * Gives a shared container what only one device states about it, where that
	 * is as true on the others: a name for the same content, or the direction
	 * its text runs in anyway. False when the containers differ in anything
	 * else. The cascade comparison proves that no style reads the attribute.
	 */
	private adopt( mine: Element, theirs: Element ): boolean {
		if ( ! plain( mine ) || ! plain( theirs ) ) return false;
		const names = [ ...new Set( [ ...Object.keys( mine.attribs ), ...Object.keys( theirs.attribs ) ] ) ].filter( name => TOLD.test( name ) && mine.attribs[ name ] !== theirs.attribs[ name ] );
		// The tree is out of its page; each device's own element still has the direction around it.
		const directions = new Set( [ theirs, ...this.own.get( mine )!.values() ].map( direction ) );
		if ( ! names.every( name => ( mine.attribs[ name ] === undefined || theirs.attribs[ name ] === undefined ) && ( name === 'aria-label' || ( name === 'dir' && directions.size === 1 ) ) ) ) return false;
		for ( const name of names ) mine.attribs[ name ] ??= theirs.attribs[ name ]!;
		return true;
	}

	private pair( mine: AnyNode, theirs: AnyNode, key: string, spans: Map< AnyNode, [ number, number ] > ): void {
		if ( ! isElementNode( mine ) || ! isElementNode( theirs ) ) return;
		const picture = this.picture( mine, theirs ), files = picture ? undefined : attributesOf( mine ) === attributesOf( theirs ) ? undefined : this.ownFiles( mine, theirs, key );
		if ( files ) this.candidates.set( mine, ( this.candidates.get( mine ) ?? new Map() ).set( key, files ) );
		else if ( picture ) this.files.set( mine, [ ...new Set( [ ...this.files.get( mine ) ?? [], ...picture ] ) ] );
		else if ( attributesOf( mine ) !== attributesOf( theirs ) && ! this.recompressed( mine, theirs ) && ! this.adopt( mine, theirs ) ) throw new Unmergeable( `<${ mine.tagName }> attributes differ: ${ attributesOf( mine ) } ${ attributesOf( theirs ) }` ); // failure-class: representability:block
		if ( mine.attribs.id !== theirs.attribs.id && /^(?:input|select|textarea|label|form)$/.test( mine.tagName ) ) throw new Unmergeable( 'field ids differ' ); // failure-class: representability:block
		if ( mine.attribs[ VIEWPORT_ENTRANCE_ATTRIBUTE ] !== theirs.attribs[ VIEWPORT_ENTRANCE_ATTRIBUTE ] ) {
			const entrance = mergeViewportEntranceStates( mine.attribs[ VIEWPORT_ENTRANCE_ATTRIBUTE ], theirs.attribs[ VIEWPORT_ENTRANCE_ATTRIBUTE ], { left: this.devices.filter( device => device !== key ), right: [ key ], all: this.devices } );
			if ( entrance !== undefined ) mine.attribs[ VIEWPORT_ENTRANCE_ATTRIBUTE ] = entrance;
			else throw new Unmergeable( 'entrances differ' ); // failure-class: representability:block
		}
		this.own.get( mine )!.set( key, theirs );
		const segment = theirs.attribs[ SEGMENT ];
		if ( segment ) {
			mine.attribs[ SEGMENT ] ??= segment;
			this.segments.set( key, ( this.segments.get( key ) ?? new Map() ).set( segment, mine.attribs[ SEGMENT ]! ) );
		}
		if ( ATOMIC.has( mine.tagName ) ) {
			const left = this.$( mine ).find( '*' ).toArray(), right = cheerio.load( '' )( theirs ).find( '*' ).toArray();
			left.forEach( ( node, index ) => { if ( right[ index ] ) this.own.get( node )?.set( key, right[ index ]! ); } );
			return;
		}
		this.lists( mine, contentNodes( childNodes( mine ) ), contentNodes( childNodes( theirs ) ), key, spans );
	}

	/** Merges two runs of siblings that hold the same matched content. */
	private lists( parent: Element, mine: AnyNode[], theirs: AnyNode[], key: string, spans: Map< AnyNode, [ number, number ] > ): void {
		let i = 0, j = 0;
		for ( ;; ) {
			const startI = i, startJ = j;
			while ( i < mine.length && ! spans.has( mine[ i ]! ) ) i++;
			while ( j < theirs.length && ! spans.has( theirs[ j ]! ) ) j++;
			this.unmatched( parent, mine.slice( startI, i ), theirs.slice( startJ, j ), mine[ i ], key );
			if ( i >= mine.length && j >= theirs.length ) return;
			const left = mine[ i ], right = theirs[ j ];
			const a = left && spans.get( left ), b = right && spans.get( right );
			if ( ! a || ! b || a[ 0 ] !== b[ 0 ] ) throw new Unmergeable( 'content order crosses a container' ); // failure-class: representability:block
			if ( a[ 1 ] === b[ 1 ] ) {
				i++; j++;
				this.chain( parent, left, right, key, spans );
				continue;
			}
			// The wider node is a container only its own device has.
			const wide = a[ 1 ] > b[ 1 ], end = Math.max( a[ 1 ], b[ 1 ] );
			const list = wide ? theirs : mine;
			let next = wide ? j : i;
			const run: AnyNode[] = [];
			for ( let reached = -1; reached < end; next++ ) {
				const node = list[ next ];
				if ( ! node ) throw new Unmergeable( 'content order crosses a container' ); // failure-class: representability:block
				run.push( node );
				const span = spans.get( node );
				if ( span ) reached = span[ 1 ];
				if ( reached > end ) throw new Unmergeable( 'content order crosses a container' ); // failure-class: representability:block
			}
			if ( wide ) { i++; j = next; this.boxless( left, this.theirIds ); this.lists( left as Element, contentNodes( childNodes( left ) ), run, key, spans ); }
			else { j++; i = next; this.lists( this.wrap( run, right as Element, key ), run, contentNodes( childNodes( right ) ), key, spans ); }
		}
	}

	/** Two nested runs of containers around the same content: which of them are one. */
	private chain( parent: Element, left: AnyNode, right: AnyNode, key: string, spans: Map< AnyNode, [ number, number ] > ): void {
		const run = ( node: AnyNode ): AnyNode[] => {
			const nodes = [ node ];
			for ( let current = node; isElementNode( current ) && ! ATOMIC.has( current.tagName ); ) {
				const held = contentNodes( childNodes( current ) ).filter( child => spans.has( child ) );
				if ( held.length !== 1 ) break;
				nodes.push( current = held[ 0 ]! );
			}
			return nodes;
		};
		const tokens = ( node: Element ) => ( node.attribs.class ?? '' ).split( /\s+/ ).filter( Boolean );
		const likeness = ( a: AnyNode, b: AnyNode ): number => {
			if ( ! isElementNode( a ) || ! isElementNode( b ) ) return a.type === b.type ? 10_000 : 0;
			if ( a.tagName !== b.tagName && ! ( plain( a ) && plain( b ) ) ) return 0;
			if ( ATOMIC.has( a.tagName ) ) return 10_000;
			const known = this.own.get( a ), base = known?.get( this.defaultKey );
			if ( a.attribs.id && a.attribs.id === b.attribs.id ) return 1_000;
			if ( a.attribs.id && b.attribs.id && ! ( base && /\d{6}|[0-9a-f]{12}/.test( a.attribs.id ) ) ) return 0;
			const shared = tokens( a ).filter( token => tokens( b ).includes( token ) ).length;
			return ( a.tagName === b.tagName ? 3 : 1 ) + ( tokens( a ).join() === tokens( b ).join() ? 50 : 10 * Math.min( shared, 4 ) );
		};
		const lefts = run( left ), rights = run( right );
		const pairs = align( lefts, rights, likeness );
		const first = pairs[ 0 ];
		if ( ! first ) throw new Unmergeable( 'containers have no counterpart' ); // failure-class: representability:block
		if ( first[ 0 ] > 0 ) { this.boxless( left, this.theirIds ); this.lists( left as Element, contentNodes( childNodes( left ) ), [ right ], key, spans ); }
		else if ( first[ 1 ] > 0 ) this.lists( this.wrap( [ left ], right as Element, key ), [ left ], contentNodes( childNodes( right ) ), key, spans );
		else this.pair( left, right, key, spans );
	}

	/** Leaves a container only one side has without a box on the other. */
	private boxless( node: AnyNode, other: ReadonlySet< string > ): void {
		if ( ! isElementNode( node ) || ! plain( node ) ) throw new Unmergeable( `<${ isElementNode( node ) ? node.tagName : 'text' }> cannot lose its box` ); // failure-class: representability:block
		if ( node.attribs.id && other.has( node.attribs.id ) ) throw new Unmergeable( `#${ node.attribs.id } holds other content` ); // failure-class: representability:block
	}

	/** A container only `key` has, around nodes the tree already holds. */
	private wrap( run: AnyNode[], source: Element, key: string ): Element {
		this.boxless( source, this.myIds );
		this.restructured = true;
		const attributes = Object.fromEntries( Object.entries( source.attribs ).filter( ( [ name, value ] ) => ! [ NODE_ID_ATTRIBUTE, 'role', 'tabindex' ].includes( name ) && ( name !== 'id' || this.theirNamed.has( value ) ) ) );
		const shell = this.$( `<${ source.tagName }>` ).attr( attributes ).get( 0 ) as Element;
		this.$( run[ 0 ]! as Element ).before( shell );
		this.$( shell ).append( run as Element[] );
		this.own.set( shell, new Map( [ [ key, source ] ] ) );
		return shell;
	}

	/** Nodes without matched content: a device's own controls, layers and spacers. */
	private unmatched( parent: Element, mine: AnyNode[], theirs: AnyNode[], before: AnyNode | undefined, key: string ): void {
		const name = ( node: AnyNode ) => isElementNode( node ) ? [ node.attribs.id, node.attribs[ 'data-hook' ], node.attribs.class ].map( value => value ?? '' ) : [];
		const pairs = align( mine, theirs, ( a, b ) => {
			if ( ! isElementNode( a ) || ! isElementNode( b ) || outline( a ) !== outline( b ) || ( a.attribs.id ?? '' ) !== ( b.attribs.id ?? '' ) ) return 0;
			return 1 + name( a ).filter( ( value, index ) => value !== '' && value === name( b )[ index ] ).length;
		} );
		const pairAll = ( a: AnyNode, b: AnyNode ): void => {
			if ( ! isElementNode( a ) || ! isElementNode( b ) ) return;
			this.pair( a, b, key, new Map() );
		};
		let next = 0;
		for ( const [ i, j ] of [ ...pairs, [ mine.length, theirs.length ] as [ number, number ] ] ) {
			for ( ; next < j; next++ ) this.insert( parent, theirs[ next ]!, mine[ i ] ?? before, key );
			if ( i < mine.length ) pairAll( mine[ i ]!, theirs[ j ]! );
			next = j + 1;
		}
		const paired = new Set( pairs.map( ( [ i ] ) => i ) );
		mine.forEach( ( node, index ) => {
			if ( paired.has( index ) ) return;
			if ( ! isElementNode( node ) ) throw new Unmergeable( 'text only one device renders' ); // failure-class: representability:block
			node.attribs[ HIDE ] = [ node.attribs[ HIDE ], key ].filter( Boolean ).join( ' ' );
		} );
	}

	private insert( parent: Element, source: AnyNode, before: AnyNode | undefined, key: string ): void {
		if ( ! isElementNode( source ) ) throw new Unmergeable( 'text only one device renders' ); // failure-class: representability:block
		const copy = this.$( cheerio.load( '' ).html( source ) ).get( 0 ) as Element;
		copy.attribs[ ONLY ] = key;
		this.restructured = true;
		const sources = [ source, ...cheerio.load( '' )( source ).find( '*' ).toArray() ];
		[ copy, ...this.$( copy ).find( '*' ).toArray() ].forEach( ( node, index ) => this.islands.set( node, sources[ index ]! ) );
		if ( before ) this.$( before as Element ).before( copy ); else this.$( parent ).append( copy );
	}

	/** The style a device's own element, or a wrapper it lacks, has on `key`. */
	private presentation( node: Element, key: string ): { class: string; style: string } {
		const own = this.own.get( node )!.get( key );
		if ( ! own ) return { class: '', style: 'display:contents' };
		return { class: own.attribs.class ?? '', style: own.attribs.style ?? '' };
	}

	/** Puts an image that devices show from files of their own in a `<picture>` without a box. */
	private offerFiles(): Element {
		let root = this.root;
		for ( const [ image, devices ] of this.candidates ) {
			this.restructured = true;
			const picture = this.$( '<picture>' ).attr( SOURCES, '' ).get( 0 ) as Element;
			this.$( image ).before( picture );
			this.$( picture ).append( ...[ ...devices ].map( ( [ key, candidates ] ) => this.$( '<source>' ).attr( { media: this.sources( key )!.media!, ...candidates } ) ), image );
			this.own.set( picture, new Map() );
			if ( image === root ) root = picture;
		}
		return root;
	}

	/** Records every device's classes and styles, once its cascade is proven. */
	finish( taken: ( id: string ) => boolean ): { html: string; segments: Map< string, Map< string, string > > } {
		const { sources } = this, root = this.offerFiles();
		// Only a device's own shell can repeat an id the page has outside the component.
		for ( const [ node, devices ] of this.own ) if ( node.attribs.id && ! devices.has( this.defaultKey ) && taken( node.attribs.id ) ) delete node.attribs.id;
		const shared = [ ...this.own.keys() ], nodes = [ ...shared, ...this.islands.keys() ];
		const inline = new Map< Element, Map< string, string > >( shared.map( node => [ node, new Map() ] ) );
		const trimmed = ( style: string ) => style.trim().replace( /;+$/, '' );
		for ( const key of this.devices ) {
			const source = sources( key )!;
			const ownRoot = this.own.get( this.root )!.get( key )!;
			ownRoot.attribs[ 'data-union-place' ] = '';
			const view = cheerio.load( source.$.html() );
			delete ownRoot.attribs[ 'data-union-place' ];
			// The device's view of the tree, in the device's own document.
			nodes.forEach( ( node, index ) => { node.attribs[ 'data-union-node' ] = String( index ); } );
			const component = view( this.$.html( root ) );
			nodes.forEach( node => { delete node.attribs[ 'data-union-node' ]; } );
			view( '[data-union-place]' ).replaceWith( component );
			const compared: ComparedElement[] = [], positions: Element[] = [];
			for ( const merged of [ component.get( 0 ) as Element, ...component.find( '*' ).toArray() ] as Element[] ) {
				const index = merged.attribs[ 'data-union-node' ];
				if ( index === undefined ) continue;
				delete merged.attribs[ 'data-union-node' ];
				const node = nodes[ Number( index ) ]!, island = this.islands.get( node );
				if ( this.hiddenOn( node, key ) ) continue;
				if ( island ) { compared.push( { own: island, merged, style: island.attribs.style ?? '' } ); positions.push( node ); continue; }
				const own = this.own.get( node )!.get( key ), shown = this.presentation( node, key );
				merged.attribs.class = shown.class;
				merged.attribs.style = shown.style;
				if ( own?.attribs[ SEGMENT ] ) merged.attribs[ SEGMENT ] = own.attribs[ SEGMENT ]!; else delete merged.attribs[ SEGMENT ];
				compared.push( { own, merged, style: shown.style } );
				positions.push( node );
			}
			const restored = restoredCascade( source.styles, source.$, view, compared );
			if ( typeof restored === 'string' ) throw Object.assign( new Unmergeable( restored ), { device: key } ); // failure-class: representability:block
			positions.forEach( ( node, index ) => {
				const style = [ trimmed( compared[ index ]!.style ), restored.get( index ) ].filter( Boolean ).join( ';' );
				if ( this.own.has( node ) ) inline.get( node )!.set( key, style );
				else if ( restored.has( index ) ) node.attribs.style = style;
			} );
		}
		const squeeze = ( value: string ) => value.split( /\s+/ ).filter( Boolean ).join( ' ' );
		for ( const node of shared ) {
			const shown = this.devices.filter( key => ! this.hiddenOn( node, key ) );
			const classes = Object.fromEntries( shown.map( key => [ key, squeeze( this.presentation( node, key ).class ) ] ) );
			const styles = Object.fromEntries( shown.map( key => [ key, inline.get( node )!.get( key ) ?? '' ] ) );
			const own = ( values: Record< string, string > ) => values[ this.defaultKey ] ?? '';
			const set = ( name: string, value: string ) => { if ( value ) node.attribs[ name ] = value; else delete node.attribs[ name ]; };
			if ( this.own.get( node )!.has( this.defaultKey ) ? Object.values( classes ).some( value => value !== own( classes ) ) : this.own.get( node )!.size ) {
				node.attribs[ CLASS ] = JSON.stringify( { [ this.defaultKey ]: own( classes ), ...Object.fromEntries( Object.entries( classes ).filter( ( [ , value ] ) => value !== own( classes ) ) ) } );
				set( 'class', own( classes ) );
			}
			if ( own( styles ) !== trimmed( node.attribs.style ?? '' ) ) set( 'style', own( styles ) );
			const others = Object.fromEntries( Object.entries( styles ).filter( ( [ key, value ] ) => key !== this.defaultKey && value !== own( styles ) ) );
			if ( Object.keys( others ).length ) node.attribs[ INLINE ] = JSON.stringify( others );
		}
		for ( const [ image, files ] of this.files ) if ( files.length ) image.attribs.srcset = [ `${ image.attribs.src } 1x`, ...files ].join( ', ' );
		if ( this.restructured ) for ( const [ node, selector ] of this.positions ) node.attribs[ SOURCE_SELECTOR ] = selector;
		// A device's own element beside the shared ones cannot repeat an id.
		this.$( `[${ ONLY }]` ).each( ( _i, island ) => {
			const suffix = `--data-blocks-engine-capture-${ island.attribs[ ONLY ] }`;
			for ( const node of [ island, ...this.$( island ).find( '[id]' ).toArray() ] ) if ( node.attribs.id && taken( node.attribs.id ) ) node.attribs.id += suffix;
		} );
		return { html: this.$.html( root ), segments: this.segments };
	}

	private hiddenOn( node: Element, key: string ): boolean {
		for ( let current: AnyNode | null = node; current; current = current.parent ) if ( isElementNode( current ) ) {
			if ( ( current.attribs[ HIDE ] ?? '' ).split( ' ' ).includes( key ) ) return true;
			if ( current.attribs[ ONLY ] !== undefined && current.attribs[ ONLY ] !== key ) return true;
		}
		return false;
	}
}

export interface MergedCopies {
	html: string;
	/** The devices whose rendering the tree holds. */
	devices: string[];
	segments: Map< string, Map< string, string > >;
}

/**
 * Merges the renderings `devices` have of the component `id` into the default
 * one, leaving out devices that cannot join. Undefined when none can, or when
 * one of `required` cannot.
 */
export function mergeDeviceCopies( base: cheerio.CheerioAPI, id: string, defaultKey: string, devices: readonly string[], required: ReadonlySet< string >, sources: DeviceSources ): MergedCopies | undefined {
	const find = ( $: cheerio.CheerioAPI ) => { const found = $( '[id]' ).toArray().filter( node => node.attribs.id === id ); return found.length === 1 ? found[ 0 ]! : undefined; };
	const component = find( base );
	const own = sources( defaultKey ) && find( sources( defaultKey )!.$ );
	if ( ! component || ! own || ( ATOMIC.has( component.tagName ) && component.tagName !== 'img' ) ) return undefined;
	const used = new Set( base( '[id]' ).toArray().map( node => node.attribs.id ) );
	const available = devices.filter( key => sources( key ) && find( sources( key )!.$ ) );
	const merge = ( read: DeviceSources ): MergedCopies | undefined => {
		let joining = available;
		while ( joining.length && [ ...required ].every( key => joining.includes( key ) ) ) {
			let current: string | undefined;
			try {
				const union = new ComponentUnion( base, component, defaultKey, own, read, joining );
				for ( current of joining ) union.add( current, find( read( current )!.$ )! );
				current = undefined;
				return { ...union.finish( value => used.has( value ) ), devices: joining };
			} catch ( error ) {
				if ( ! ( error instanceof Unmergeable ) ) throw error; // failure-class: programmer
				const device = current ?? error.device!;
				if ( device === defaultKey ) return undefined;
				joining = joining.filter( key => key !== device );
			}
		}
		return undefined;
	};
	const merged = merge( sources );
	const ordered = new Map( available.flatMap( key => {
		const source = inDefaultOrder( own, sources( key )!, find( sources( key )!.$ )! );
		return source ? [ [ key, source ] as const ] : [];
	} ) );
	if ( ! ordered.size ) return merged;
	const reordered = merge( key => ordered.get( key ) ?? sources( key ) );
	if ( ! merged || ! reordered ) return reordered ?? merged;
	// Items in another order can also be other content; one order then stores nothing less. A device left out keeps a copy of its own.
	const stored = ( { html, devices: joined }: MergedCopies ) => [ cheerio.load( html, null, false )( '*' ), ...available.filter( key => ! joined.includes( key ) ).map( key => sources( key )!.$( find( sources( key )!.$ )! ).find( '*' ).addBack() ) ]
		.reduce( ( sum, nodes ) => sum + nodes.length, 0 );
	return stored( reordered ) < stored( merged ) ? reordered : merged;
}
