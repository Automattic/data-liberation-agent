/**
 * In-page collector for load-time inline geometry (see `load-geometry.ts`).
 * Serialized into the page, so it holds no outer bindings. It reads the live
 * document; `effect` briefly toggles a declaration's priority and restores it
 * in the same task, because only the cascade can tell whether an author
 * `!important` rule beats an inline value.
 */

export interface InlineGeometryValue {
	/** The declaration as written. */
	raw: string;
	/** An author `!important` rule beats the declaration (read with `effect`). */
	overridden?: boolean;
}

/** One element's inline geometry, keyed by where it stands in the document. */
export interface InlineGeometryElement {
	tag: string;
	id: string;
	classes: string[];
	/** Capture's initial-document mark, when the page carries one. */
	node?: string;
	/** The fluid segment the element already has, when learning gave it one. */
	segment?: string;
	/** Properties fluid learning owns on this element. */
	learned: string[];
	values: Record< string, InlineGeometryValue >;
}

export type InlineGeometryFacts = Record< string, InlineGeometryElement >;

export interface InlineGeometryArgs {
	properties: readonly string[];
	/** Also report these elements when they hold no inline geometry, so absence is told from no match. */
	wanted?: readonly string[];
	effect?: boolean;
	node: string;
	segment: string;
	learned: string;
}

/**
 * Every element holding inline geometry, plus the `wanted` ones. An element is
 * named by its nearest document-unique id and its place under it; a name two
 * elements share is dropped, since it identifies neither. Builders number ids
 * per page (`nav-169674`, `nav-156108`), so a long run of digits is read as `#`
 * and the same element has one name on every page.
 */
export function collectInlineGeometry( args: InlineGeometryArgs ): InlineGeometryFacts {
	const properties = new Set( args.properties );
	const wanted = new Set( args.wanted ?? [] );
	const skipped = new Set( [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK' ] );
	const stableId = ( element: Element ) => element.id.replace( /\d{4,}/g, '#' );
	const ids = new Map< string, number >();
	for ( const element of Array.from( document.querySelectorAll( '[id]' ) ) ) ids.set( stableId( element ), ( ids.get( stableId( element ) ) ?? 0 ) + 1 );
	const facts: InlineGeometryFacts = {};
	const names = new Set< string >();
	const read = ( element: Element, key: string ) => {
		if ( names.has( key ) ) { delete facts[ key ]; return; }
		names.add( key );
		const style = ( element as HTMLElement ).style;
		const values: Record< string, InlineGeometryValue > = {};
		for ( const property of style ? Array.from( style ) : [] ) {
			if ( ! properties.has( property ) ) continue;
			const raw = style.getPropertyValue( property );
			if ( ! raw ) continue;
			values[ property ] = { raw };
			if ( ! args.effect || style.getPropertyPriority( property ) ) continue;
			const before = getComputedStyle( element ).getPropertyValue( property );
			style.setProperty( property, raw, 'important' );
			if ( getComputedStyle( element ).getPropertyValue( property ) !== before ) values[ property ]!.overridden = true;
			style.setProperty( property, raw );
		}
		if ( ! Object.keys( values ).length && ! wanted.has( key ) ) return;
		facts[ key ] = {
			tag: element.tagName.toLowerCase(), id: stableId( element ), classes: Array.from( element.classList ), values,
			node: element.getAttribute( args.node ) ?? undefined, segment: element.getAttribute( args.segment ) ?? undefined,
			learned: ( element.getAttribute( args.learned ) ?? '' ).split( ' ' ).filter( Boolean ),
		};
	};
	const walk = ( parent: Element, prefix: string ) => {
		const seen = new Map< string, number >();
		for ( const child of Array.from( parent.children ) ) {
			if ( skipped.has( child.tagName ) ) continue;
			const tag = child.tagName.toLowerCase();
			// An empty container is often a mount point one load gains and another
			// does not, so it never shifts its siblings' places.
			const empty = ! child.hasChildNodes() && ( tag === 'div' || tag === 'span' );
			const place = empty ? 0 : ( seen.get( tag ) ?? 0 ) + 1;
			if ( ! empty ) seen.set( tag, place );
			const key = child.id && ids.get( stableId( child ) ) === 1 ? `#${ stableId( child ) }` : `${ prefix }>${ tag }[${ place || '' }]`;
			read( child, key );
			walk( child, key );
		}
	};
	if ( document.body ) {
		read( document.body, 'body' );
		walk( document.body, 'body' );
	}
	return facts;
}
