/**
 * A gated route's placeholder is built inside the shell of the site's root
 * (access-gate.ts), whose menu marks the root as the current page. Capture
 * clears the markers it can recognize by name, but a builder can also paint the
 * item with a class or data value that names nothing (`x7Kq2`,
 * `data-state="menu selected link"`). Left there, the placeholder claims the
 * root is being served and its header differs from every other route's.
 *
 * One document cannot tell that state from the item's identity. The other
 * captured routes can: a value the shell has on an item, and every other route
 * agrees is different at rest, is the shell's own route state. The state is
 * learned from whole documents and also cleared from markup recorded on its
 * own, such as an opened menu drawer.
 */
import type { Cheerio, CheerioAPI } from 'cheerio';
import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';

export interface ShellRoute { url: string; html: string }

/** One element of the shell's own menu item: how it is marked, and the values it rests at. */
interface ItemState {
	tag: string;
	classes: string[];
	stateClasses: string[];
	data: Array< { name: string; marked: string; rest: string | undefined } >;
}

const NAVIGATION = 'nav a[href],[role="navigation"] a[href],header a[href]';

const routeKey = ( href: string, base: string ): string | undefined => {
	try {
		const url = new URL( href, base );
		return `${ url.origin }${ url.pathname.replace( /\/+$/, '' ) }${ url.search }${ url.hash }`;
	} catch {
		return undefined;
	}
};

const classesOf = ( element: Cheerio< Element > ): string[] => ( element.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );

/** The menu items linking to `target`, in order: each link and the wrappers it alone fills. */
function itemsFor( $: CheerioAPI, url: string, target: string ): Array< Array< Cheerio< Element > > > {
	const links = $( NAVIGATION ).toArray() as Element[];
	const filled = new Map< Element, number >();
	for ( const link of links ) for ( const parent of $( link ).parents().toArray() as Element[] ) filled.set( parent, ( filled.get( parent ) ?? 0 ) + 1 );
	return links.filter( link => routeKey( $( link ).attr( 'href' )!, url ) === target ).map( link => {
		const item = [ $( link ) ];
		for ( const parent of $( link ).parents().toArray() as Element[] ) {
			if ( filled.get( parent ) !== 1 || [ 'nav', 'header', 'body' ].includes( parent.tagName ) ) break;
			item.push( $( parent ) );
		}
		return item;
	} );
}

/** Clears the shell's current-page state from the placeholder's document and any markup recorded from it. */
export function shellStateCleaner( placeholder: ShellRoute, shell: ShellRoute, others: readonly ShellRoute[] ): ( html: string ) => string {
	const target = routeKey( shell.url, shell.url )!;
	const itemsIn = ( route: ShellRoute ) => itemsFor( cheerio.load( route.html ), route.url, target );
	const shape = ( item: Array< Cheerio< Element > > ) => item.map( element => element[ 0 ].tagName ).join( '>' );
	const shellItems = itemsIn( shell );
	const peers = others.map( itemsIn );
	const states: ItemState[][] = [];
	itemsIn( placeholder ).forEach( ( item, occurrence ) => {
		const marked = shellItems[ occurrence ];
		const resting = peers.flatMap( items => items[ occurrence ] ? [ items[ occurrence ] ] : [] );
		// The same item everywhere: same elements, from the link outwards.
		if ( ! marked || ! resting.length || [ marked, ...resting ].some( other => shape( other ) !== shape( item ) ) ) return;
		const state = item.map( ( element, depth ): ItemState => {
			const classes = classesOf( element );
			return {
				tag: element[ 0 ].tagName,
				classes,
				stateClasses: classes.filter( name => classesOf( marked[ depth ] ).includes( name ) && resting.every( peer => ! classesOf( peer[ depth ] ).includes( name ) ) ),
				data: Object.entries( element.attr() ?? {} ).flatMap( ( [ name, value ] ) => {
					if ( ! name.startsWith( 'data-' ) || name.startsWith( 'data-blocks-engine-' ) || marked[ depth ].attr( name ) !== value ) return [];
					const values = [ ...new Set( resting.map( peer => peer[ depth ].attr( name ) ) ) ];
					return values.length === 1 && values[ 0 ] !== value ? [ { name, marked: value, rest: values[ 0 ] } ] : [];
				} ),
			};
		} );
		if ( state.some( ( { stateClasses, data } ) => stateClasses.length || data.length ) ) states.push( state );
	} );
	if ( ! states.length ) return html => html;
	return html => {
		const $ = cheerio.load( html, null, /<html[\s>]/i.test( html ) );
		let changed = false;
		for ( const item of itemsFor( $, placeholder.url, target ) ) {
			const state = states.find( candidate => candidate.length === item.length && candidate.every( ( { tag, classes, data }, depth ) =>
				item[ depth ][ 0 ].tagName === tag && classesOf( item[ depth ] ).join( ' ' ) === classes.join( ' ' ) && data.every( ( { name, marked } ) => item[ depth ].attr( name ) === marked ) ) );
			state?.forEach( ( { classes, stateClasses, data }, depth ) => {
				const element = item[ depth ];
				if ( stateClasses.length ) {
					const kept = classes.filter( name => ! stateClasses.includes( name ) );
					if ( kept.length ) element.attr( 'class', kept.join( ' ' ) );
					else element.removeAttr( 'class' );
				}
				for ( const { name, rest } of data ) {
					if ( rest === undefined ) element.removeAttr( name );
					else element.attr( name, rest );
				}
				changed ||= stateClasses.length > 0 || data.length > 0;
			} );
		}
		return changed ? $.html() : html;
	};
}

/** `value` with every recorded `html` string passed through `clean`; the captured evidence itself is not changed. */
export function withCleanedMarkup< T >( value: T, clean: ( html: string ) => string ): T {
	if ( Array.isArray( value ) ) return value.map( item => withCleanedMarkup( item, clean ) ) as T;
	if ( ! value || typeof value !== 'object' ) return value;
	const record = Object.fromEntries( Object.entries( value ).map( ( [ key, item ] ) => [ key, key === 'html' && typeof item === 'string' ? clean( item ) : withCleanedMarkup( item, clean ) ] ) );
	const { html, htmlBytes } = value as { html?: unknown; htmlBytes?: unknown };
	if ( typeof html === 'string' && htmlBytes === Buffer.byteLength( html ) ) record.htmlBytes = Buffer.byteLength( record.html as string );
	return record as T;
}
