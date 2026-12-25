// src/adapters/wix/plain-text-frames.ts
//
// App Market frames that only show text.
//
// Some Wix apps render nothing but headings and sentences: the blog's member
// comments page says "no comments yet". The frame itself cannot be copied (its
// URL carries a signed token and it only answers inside Wix), but its text can.
//
// The frame returns a plain tree of allowlisted elements, computed styles and
// text; the page rebuilds it with `createElement`. The result is kept only when
// every box and line lands where the frame drew it. A frame showing anything
// else (a control, link, picture, nested frame) is refused as a whole.

import type { ElementHandle, Frame } from 'playwright';

/** Marks text that was rebuilt from a Wix app frame. */
export const WIX_PORTED_TEXT_ATTRIBUTE = 'data-blocks-engine-capture-ported-text';

const TAGS = [
	'div', 'section', 'article', 'header', 'footer', 'main', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote',
	'ul', 'ol', 'li', 'hr', 'br', 'span', 'strong', 'b', 'em', 'i', 'u', 'small', 'time',
];
const SIDES = [ 'top', 'right', 'bottom', 'left' ];
const STYLES = [
	'display', 'box-sizing', 'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'row-gap', 'column-gap',
	'font-family', 'font-size', 'font-style', 'font-weight', 'line-height', 'letter-spacing', 'color', 'background-color',
	'text-align', 'text-transform', 'text-decoration-line', 'white-space', 'overflow-wrap', 'word-break', 'direction',
	'list-style-type', 'opacity', 'max-width',
	...SIDES.flatMap( ( side ) => [ `margin-${ side }`, `padding-${ side }`, `border-${ side }-width`, `border-${ side }-style`, `border-${ side }-color` ] ),
];
const MAX_NODES = 400;
const MAX_TEXT = 10_000;
const TEXT_WAIT_MILLISECONDS = 5_000;

type Box = [ x: number, y: number, width: number, height: number ];
type PlainNode = { text: string; box: Box } | { tag: string; styles: string[]; box: Box; children: PlainNode[] };

/** Runs in the frame. Null when it shows anything but plain text. */
function readPlainText( limits: { tags: string[]; styles: string[]; maxNodes: number; maxText: number } ): PlainNode | null {
	const refused = new Error( 'not plain text' );
	let nodes = 0;
	let characters = 0;
	const box = ( rect: DOMRect ): Box => [ rect.x, rect.y, rect.width, rect.height ];
	const read = ( element: Element ): PlainNode | null => {
		const style = getComputedStyle( element );
		if ( style.display === 'none' || [ 'script', 'style', 'link', 'noscript', 'template' ].includes( element.localName ) ) return null;
		const tag = element === document.body ? 'div' : element.localName;
		const rect = element.getBoundingClientRect();
		const drawn = [ '::before', '::after' ].some( ( pseudo ) => ! [ 'none', 'normal', '""', '" "' ].includes( getComputedStyle( element, pseudo ).content ) );
		if (
			! limits.tags.includes( tag ) || element.shadowRoot || drawn || ++nodes > limits.maxNodes ||
			style.backgroundImage !== 'none' || style.transform !== 'none' || style.visibility !== 'visible' || style.float !== 'none' ||
			! [ 'static', 'relative' ].includes( style.position ) || element.hasAttribute( 'contenteditable' ) ||
			[ 'button', 'link', 'textbox', 'progressbar' ].includes( element.getAttribute( 'role' ) ?? '' ) || element.getAttribute( 'aria-busy' ) === 'true'
		) throw refused;
		const children: PlainNode[] = [];
		for ( const child of element.childNodes ) {
			if ( child instanceof Element ) {
				const inner = read( child );
				if ( inner ) children.push( inner );
			} else if ( child.nodeType === Node.TEXT_NODE && child.textContent ) {
				const range = document.createRange();
				range.selectNodeContents( child );
				const drawnText = range.getBoundingClientRect();
				if ( ! child.textContent.trim() && ! drawnText.width ) continue;
				characters += child.textContent.length;
				if ( characters > limits.maxText ) throw refused;
				children.push( { text: child.textContent, box: box( drawnText ) } );
			}
		}
		// An empty wrapper that takes no room adds nothing.
		if ( ! children.length && ! rect.height && tag !== 'br' ) return null;
		// A wrapper that paints nothing around one child of its own size adds only depth.
		const only = children.length === 1 && children[ 0 ];
		if (
			only && 'tag' in only && tag === 'div' && element !== document.body && style.opacity === '1' &&
			style.backgroundColor === 'rgba(0, 0, 0, 0)' && box( rect ).every( ( value, index ) => Math.abs( value - only.box[ index ] ) < 0.5 )
		) return only;
		// Automatic side margins compute to pixels. Restated, those leave a centred
		// box a fraction less room than its text needs.
		const parent = element.parentElement && getComputedStyle( element.parentElement );
		const centred = parent && parseFloat( style.marginLeft ) > 0 && style.marginLeft === style.marginRight &&
			( style.maxWidth !== 'none' || /flex|grid/.test( parent.display ) ) &&
			Math.abs( rect.width + 2 * parseFloat( style.marginLeft ) + parseFloat( parent.paddingLeft ) + parseFloat( parent.paddingRight ) - element.parentElement!.clientWidth ) < 1;
		const value = ( name: string ) => centred && /^margin-(left|right)$/.test( name ) ? 'auto' : style.getPropertyValue( name );
		return { tag, styles: limits.styles.map( value ), box: box( rect ), children };
	};
	try {
		const root = document.body && read( document.body );
		// Text below the fold of a scrolling frame would change the page's height.
		return root && characters && document.documentElement.scrollHeight <= innerHeight + 1 ? root : null;
	} catch ( error ) {
		if ( error === refused ) return null;
		throw error;
	}
}

/** Runs in the page. Replaces the frame with the text, or puts it back when anything lands elsewhere. */
function installPlainText( frame: Element, args: { root: PlainNode; names: string[]; attribute: string; fonts: string[] } ): boolean {
	const bounds = frame.getBoundingClientRect();
	const placed: Array< [ Node, Box ] > = [];
	// The frame names web fonts it never declares and draws the next family. The
	// page may declare them, so leave those out to get the same letters.
	const family = ( name: string ) => name.trim().replace( /^["']|["']$/g, '' ).toLowerCase();
	const foreign = new Set( [ ...document.fonts ].map( ( font ) => family( font.family ) ).filter( ( name ) => ! args.fonts.includes( name ) ) );
	const drawn = ( name: string, value: string ) => name === 'font-family'
		? value.split( ',' ).filter( ( font ) => ! foreign.has( family( font ) ) ).join( ',' ).trim() || value
		: value;
	const build = ( node: PlainNode, parent: Node ): void => {
		if ( 'text' in node ) {
			const text = document.createTextNode( node.text );
			parent.appendChild( text );
			placed.push( [ text, node.box ] );
			return;
		}
		const element = document.createElement( node.tag );
		parent.appendChild( element );
		if ( node.tag === 'br' ) return;
		// Parents are styled first, so a child only states what it does not inherit.
		const own = getComputedStyle( element );
		args.names.forEach( ( name, index ) => {
			const value = drawn( name, node.styles[ index ] );
			if ( own.getPropertyValue( name ) !== value ) element.style.setProperty( name, value );
		} );
		placed.push( [ element, node.box ] );
		for ( const child of node.children ) build( child, element );
	};
	const host = document.createElement( 'div' );
	host.setAttribute( args.attribute, 'wix' );
	host.style.cssText = `box-sizing:border-box;width:100%;max-width:${ Math.round( bounds.width ) }px;min-height:${ Math.round( bounds.height ) }px;display:flow-root`;
	frame.replaceWith( host );
	build( args.root, host );
	// Boxes stretched over the frame take their height from it, not from their text.
	for ( const [ node, box ] of placed ) {
		if ( node instanceof HTMLElement && box[ 3 ] - node.getBoundingClientRect().height > 1 ) node.style.minHeight = `${ box[ 3 ] }px`;
	}
	const origin = host.getBoundingClientRect();
	const same = Math.abs( origin.width - bounds.width ) <= 1 && Math.abs( origin.height - bounds.height ) <= 1 && placed.every( ( [ node, box ] ) => {
		const range = document.createRange();
		range.selectNodeContents( node );
		const rect = node instanceof Element ? node.getBoundingClientRect() : range.getBoundingClientRect();
		return [ rect.x - origin.x, rect.y - origin.y, rect.width, rect.height ].every( ( value, index ) => Math.abs( value - box[ index ] ) <= 1.5 );
	} );
	if ( ! same ) host.replaceWith( frame );
	return same;
}

const isPlainNode = ( node: PlainNode ): boolean =>
	'text' in node ? typeof node.text === 'string' : TAGS.includes( node.tag ) && node.children.every( isPlainNode );

async function frameText( frame: Frame ): Promise< PlainNode | null > {
	const limits = { tags: TAGS, styles: STYLES, maxNodes: MAX_NODES, maxText: MAX_TEXT };
	// An app frame fills in after its own load; an empty one has not answered yet.
	await frame.waitForFunction( () => Boolean( document.body?.innerText.trim() ), undefined, { timeout: TEXT_WAIT_MILLISECONDS } );
	return frame.evaluate( readPlainText, limits );
}

/** Rebuild an app frame's text in the page. False when it shows more than text, leaving the frame as it was. */
export async function portWixPlainTextFrame( handle: ElementHandle< Element > ): Promise< boolean > {
	try {
		if ( ! await handle.evaluate( ( frame ) => frame.getBoundingClientRect().width > 0 && frame.getBoundingClientRect().height > 0 ) ) return false;
		const frame = await handle.contentFrame();
		if ( ! frame ) return false;
		await frame.evaluate( () => {
			const scope = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
			if ( typeof scope.__name === 'undefined' ) scope.__name = ( fn ) => fn;
		} );
		const root = await frameText( frame );
		if ( ! root || ! isPlainNode( root ) ) return false;
		const fonts = await frame.evaluate( () => [ ...document.fonts ].map( ( font ) => font.family.replace( /^["']|["']$/g, '' ).toLowerCase() ) );
		return await handle.evaluate( installPlainText, { root, fonts, names: STYLES, attribute: WIX_PORTED_TEXT_ATTRIBUTE } );
	} catch {
		return false;
	}
}
