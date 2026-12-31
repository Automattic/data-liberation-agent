/**
 * In-page collectors for the image renditions a source serves at each width
 * the capture already visits (the viewport-class and fluid sweeps). Export's
 * rendition recovery (`observed-image-renditions.ts`, `loading-region-recovery.ts`)
 * reads only these facts, so capture keeps them instead of whole documents:
 *
 * - every `<img src srcset>` outside `<picture>` and without `sizes`, as its
 *   raw `src`, `srcset`, `alt` and `class` attributes;
 * - each `<picture>`'s identity, loaded image URL and source-selection inputs.
 *   Image facts are capped at 500 entries total and 4096 characters per entry;
 * - for each loader slot the baseline document held (given as child-index paths
 *   from `<body>`), a skeleton of the live body: elements on the path keep their
 *   children as tag/id/class shells, the slot's neighbours keep their text and
 *   the slot itself keeps its markup without capture markers. That is
 *   everything `recoverLoadingRegions` compares or copies.
 *
 * Collectors are self-contained: they run through `page.evaluate` and read the
 * live document without changing it. Decisions stay in Node.
 */

export interface ImageSlotFact {
	src: string;
	srcset: string;
	alt: string;
	class: string;
}

export interface PictureRenditionFact {
	ancestorId: string;
	position: number;
	alt: string;
	currentSrc: string;
	/** Unchanged inputs across widths mean the browser already selects the right files. */
	selection?: string;
	ambiguous?: boolean;
}

export interface ImageRenditionFacts {
	images: ImageSlotFact[];
	pictures?: PictureRenditionFact[];
	/** Skeleton body for the baseline's loader slots; absent when it had none. */
	loaders?: string;
}

/** Collect the image slots, and loader skeletons for `slotPaths`, at the current width. */
export function collectImageRenditionFacts( { slotPaths, maxImages = 500 }: { slotPaths: number[][]; maxImages?: number } ): ImageRenditionFacts {
	const images = [ ...document.querySelectorAll( 'img[src][srcset]' ) ]
		.filter( image => ! image.closest( 'picture' ) && ! image.getAttribute( 'sizes' ) )
		.slice( 0, maxImages )
		.map( image => ( { src: image.getAttribute( 'src' )!, srcset: image.getAttribute( 'srcset' )!, alt: image.getAttribute( 'alt' ) ?? '', class: image.getAttribute( 'class' ) ?? '' } ) )
		.filter( image => image.src.length + image.srcset.length + image.alt.length + image.class.length <= 4096 );
	const pictures: PictureRenditionFact[] = [];
	const nodes = Array.from( document.querySelectorAll( 'picture' ) );
	if ( nodes.length ) {
		const ids = new Map< string, number >();
		for ( const node of document.querySelectorAll( '[id]:not([id=""])' ) ) ids.set( node.id, ( ids.get( node.id ) ?? 0 ) + 1 );
		const positions = new Map< Element, Map< Element, number > >();
		for ( const [ index, picture ] of nodes.slice( 0, Math.max( 0, maxImages - images.length ) ).entries() ) {
			const children = Array.from( picture.children );
			const images = children.filter( node => node.localName === 'img' );
			const image = images[ 0 ] as HTMLImageElement | undefined;
			if ( ! image ) continue;
			const ancestor = picture.parentElement?.closest( '[id]:not([id=""])' );
			if ( ancestor && ! positions.has( ancestor ) ) positions.set( ancestor, new Map( Array.from( ancestor.querySelectorAll( 'picture' ), ( node, i ) => [ node, i ] ) ) );
			const ancestorId = ancestor?.id ?? '';
			const position = ancestor ? positions.get( ancestor )!.get( picture )! : index;
			const { currentSrc, alt } = image;
			if ( ancestorId.length + currentSrc.length + alt.length > 4096 ) continue;
			const inputs = ( node: Element, names: string[] ) => names.map( name => node.getAttribute( name ) );
			const selection = JSON.stringify( [ document.baseURI, inputs( image, [ 'src', 'srcset', 'sizes', 'width', 'height' ] ),
				children.slice( 0, children.indexOf( image ) ).filter( node => node.localName === 'source' )
					.map( node => inputs( node, [ 'media', 'type', 'srcset', 'sizes', 'width', 'height' ] ) ) ] );
			pictures.push( { ancestorId, position, alt, currentSrc,
				...( ancestorId.length + currentSrc.length + alt.length + selection.length <= 4096 ? { selection } : {} ),
				...( ( ids.get( ancestorId ) ?? 0 ) > 1 || images.length !== 1 ? { ambiguous: true } : {} ),
			} );
		}
	}
	const facts = { images, ...( pictures.length ? { pictures } : {} ) };
	if ( ! slotPaths.length || ! document.body ) return facts;
	const onPath = new Set< Element >();
	const slots = new Set< Element >();
	for ( const path of slotPaths ) {
		let node: Element | undefined = document.body;
		for ( const index of path ) {
			onPath.add( node );
			node = node.children[ index ];
			if ( ! node ) break;
		}
		if ( node ) slots.add( node );
	}
	// Recovery compares the text of a slot's neighbours; other shells need only their identity.
	const neighbours = new Set( [ ...slots ].flatMap( slot => [ slot.previousElementSibling, slot.nextElementSibling ].filter( ( node ): node is Element => Boolean( node ) ) ) );
	const escape = ( text: string ) => text.replace( /&/g, '&amp;' ).replace( /</g, '&lt;' ).replace( />/g, '&gt;' );
	const attribute = ( text: string ) => escape( text ).replace( /"/g, '&quot;' );
	const voids = new Set( [ 'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr' ] );
	const open = ( element: Element ) => {
		const tag = element.tagName.toLowerCase();
		const id = element.getAttribute( 'id' );
		const name = element.getAttribute( 'class' );
		return `<${ tag }${ id === null ? '' : ` id="${ attribute( id ) }"` }${ name === null ? '' : ` class="${ attribute( name ) }"` }>`;
	};
	const serialize = ( element: Element ): string => {
		if ( slots.has( element ) ) {
			// The slot's markup as the source rendered it, without capture-time markers.
			const copy = element.cloneNode( true ) as Element;
			for ( const node of [ copy, ...copy.querySelectorAll( '*' ) ] ) {
				for ( const name of node.getAttributeNames() ) if ( name.startsWith( 'data-blocks-engine' ) ) node.removeAttribute( name );
			}
			return copy.outerHTML;
		}
		const tag = element.tagName.toLowerCase();
		if ( voids.has( tag ) ) return open( element );
		const inner = onPath.has( element ) ? [ ...element.children ].map( serialize ).join( '' ) : neighbours.has( element ) ? escape( element.textContent ?? '' ) : '';
		return `${ open( element ) }${ inner }</${ tag }>`;
	};
	const loaders = `<!doctype html><html><head></head>${ serialize( document.body ) }</html>`;
	return loaders.length <= 64 * 1024 ? { ...facts, loaders } : facts;
}
