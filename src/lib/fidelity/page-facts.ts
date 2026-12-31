// src/lib/fidelity/page-facts.ts
//
// In-page collectors for one observation. Each function is serialized into
// the observed page by page.evaluate, so it must stay self-contained: no
// imported values or outer bindings. They read only what has to be read
// from the live document — geometry, computed style, painted text ranges and
// control labels, font checks, fetched bytes, scroll and click responses — and
// return plain facts. Motion reads played and held CSS effects from the
// pre-navigation entrance observer, retaining effects removed by the scroll probe.
// Text paint checks use browser visibility as well as geometry: a closed details
// panel can have layout rects without painting.
// Text hidden by closed details is omitted from the innerText search stream,
// unlike text that is present in innerText but clipped by CSS.
// Text a scroll container can bring into view is painted when the container is.
// Image opacity is separate from layout visibility so parked slides remain countable.
// Every decision over these facts is in measure-decisions.ts.
//
import type { CssAnimationSnapshot } from '../viewport-entrances.js';
import type {
	BackgroundFact,
	DocumentFacts,
	EmbedFact,
	EmbedStandInFact,
	ImageFact,
	ImageHashFact,
	ImageHashRequest,
	MenuButtonFact,
	PageFacts,
	TextNodeFact,
	TypographyFact,
	VectorFact,
} from './measure-decisions.js';

type NameShim = typeof globalThis & { __name?: ( fn: unknown ) => unknown };

/**
 * Read the page's measurable facts at rest. Geometry and visible text have a
 * resting-layout precondition, not a wall-clock phase: empty keyframes expose authored styles
 * (including static transforms), while a finite fade-in is read at its terminal
 * keyframe because its authored style may be the entrance start pose.
 * Decorative infinite/view motion stays at authored rest, without changing
 * play state, timeline bindings or the motion evidence collected after.
 */
export async function collectPageFacts( { skipScrollProbe }: { skipScrollProbe: boolean } ): Promise< PageFacts > {
	if ( typeof ( globalThis as NameShim ).__name === 'undefined' ) ( globalThis as NameShim ).__name = fn => fn;
	// Candidates the element itself declared, not the one file the viewport
	// happened to load; parsed outside the page for img and picture sources.
	const renditionSrcsets = ( image: HTMLImageElement ): string[] => {
		const values = [ image.getAttribute( 'srcset' ) ?? '', image.getAttribute( 'data-srcset' ) ?? '' ];
		for ( const source of image.closest( 'picture' )?.querySelectorAll( 'source' ) ?? [] ) {
			values.push( source.getAttribute( 'srcset' ) ?? '', source.getAttribute( 'data-srcset' ) ?? '' );
		}
		return values;
	};
	// CSS never says whether a background file loaded, so ask the image loader.
	// One that gives no answer in time is not known to have failed.
	const backgroundUrls = ( value: string ) => [ ...value.matchAll( /url\("((?:[^"\\]|\\.)*)"\)/g ) ].map( match => match[ 1 ].replace( /\\(.)/g, '$1' ) );
	const failedBackgrounds = new Set< string >();
	await Promise.race( [
		new Promise( resolve => setTimeout( resolve, 3_000 ) ),
		Promise.all( [ ...new Set( [ ...document.querySelectorAll( '*' ) ].flatMap( element => backgroundUrls( getComputedStyle( element ).backgroundImage ) ) ) ].map( url => new Promise< void >( resolve => {
			const probe = new Image();
			probe.onload = () => resolve();
			probe.onerror = () => { failedBackgrounds.add( url ); resolve(); };
			probe.src = url;
		} ) ) ),
	] );
	const semanticRole = ( image: HTMLImageElement ): string => {
		const parts: string[] = [];
		for ( let element: Element | null = image; element; element = element.parentElement ) {
			if ( element !== image && ! element.matches( 'dialog,[role],nav,main,header,footer,figure,section[aria-label]' ) ) continue;
			parts.push( `${ element.getAttribute( 'role' ) || element.tagName.toLowerCase() }:${ element.getAttribute( 'aria-label' ) || element.getAttribute( 'alt' ) || '' }` );
		}
		return parts.join( '/' );
	};
	// A frame's padding box, taken inward from its painted edges: its layout size
	// says nothing about where a rotated or scaled frame ends.
	const paddingBox = ( frame: Element ) => {
		const rect = frame.getBoundingClientRect();
		const { offsetWidth = frame.clientWidth, offsetHeight = frame.clientHeight } = frame as Partial< HTMLElement >;
		return {
			left: rect.left + frame.clientLeft, right: rect.right - ( offsetWidth - frame.clientLeft - frame.clientWidth ),
			top: rect.top + frame.clientTop, bottom: rect.bottom - ( offsetHeight - frame.clientTop - frame.clientHeight ),
		};
	};
	const horizontallyVisible = ( element: Element ): boolean => {
		const rect = element.getBoundingClientRect();
		let left = Math.max( 0, rect.left ), right = Math.min( window.innerWidth, rect.right );
		for ( let parent = element.parentElement; parent && left < right; parent = parent.parentElement ) {
			// display:contents generates no box, so its computed overflow clips nothing.
			const style = getComputedStyle( parent );
			if ( style.display === 'contents' || ! /^(auto|scroll|hidden|clip)$/.test( style.overflowX ) ) continue;
			const frame = paddingBox( parent );
			left = Math.max( left, frame.left );
			right = Math.min( right, frame.right );
		}
		return left < right;
	};
	const box = ( rect: DOMRect ) => ( { x: rect.x, y: rect.y, width: rect.width, height: rect.height } );
	const containsFixed = ( style: CSSStyleDeclaration ) => style.transform !== 'none' || style.perspective !== 'none' || style.filter !== 'none' ||
		/\b(paint|layout|strict|content)\b/.test( style.contain ) || /\b(transform|perspective|filter)\b/.test( style.willChange );
	// The part of a box its cropping frames let paint: the intersection with the
	// padding box of every containing-block ancestor whose overflow hides or
	// clips on that axis (or that contains paint). A frame crops an oversized
	// element box to what renders. Scroll containers are not crops: their
	// content stays reachable, as scrolled text stays content.
	// The viewport a fixed box is placed in. On a phone it grows with a page wider
	// than the screen, so it is part of where the box is.
	const fixedViewport = ( element: Element ): { width: number; height: number } | undefined => {
		for ( let current: Element | null = element, fixed = false; current; current = current.parentElement ) {
			const style = getComputedStyle( current );
			if ( fixed && containsFixed( style ) ) return undefined;
			fixed ||= style.position === 'fixed';
			if ( ! current.parentElement && fixed ) return { width: window.innerWidth, height: window.innerHeight };
		}
		return undefined;
	};
	const croppedRect = ( element: Element, rect: DOMRect ): DOMRect => {
		let left = rect.left, top = rect.top, right = rect.right, bottom = rect.bottom;
		const root = document.documentElement;
		const rootStyle = getComputedStyle( root );
		// A visible root takes body's overflow for the viewport; body then crops nothing.
		const bodyPropagates = rootStyle.overflowX === 'visible' && rootStyle.overflowY === 'visible';
		let position = getComputedStyle( element ).position;
		for ( let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement ) {
			const style = getComputedStyle( parent );
			// Absolute and fixed boxes escape every frame outside their containing block.
			if ( position === 'fixed' && ! containsFixed( style ) ) continue;
			if ( position === 'absolute' && style.position === 'static' && ! containsFixed( style ) ) continue;
			position = style.position;
			if ( style.display === 'contents' || style.display === 'inline' || ( parent === document.body && bodyPropagates ) ) continue;
			const paint = /\b(paint|strict|content)\b/.test( style.contain );
			const cropX = paint || /^(hidden|clip)$/.test( style.overflowX );
			const cropY = paint || /^(hidden|clip)$/.test( style.overflowY );
			if ( ! cropX && ! cropY ) continue;
			const frame = paddingBox( parent );
			if ( cropX ) {
				left = Math.max( left, frame.left );
				right = Math.min( right, frame.right );
			}
			if ( cropY ) {
				top = Math.max( top, frame.top );
				bottom = Math.min( bottom, frame.bottom );
			}
		}
		return new DOMRect( left, top, Math.max( 0, right - left ), Math.max( 0, bottom - top ) );
	};
	// One paint check serves both text accounting and typography, using the
	// input's box when its native label has no DOM range.
	// Rectangular clips can remove every glyph without changing innerText or
	// its layout ranges. Unknown shapes stay conservative, and a partly
	// intersecting run remains content rather than being trimmed by label.
	const paintedText = () => {
		const typography: TypographyFact[] = [];
		const context = document.createElement( 'canvas' ).getContext( '2d' );
		const paintStyles = new WeakMap< Element, CSSStyleDeclaration >();
		const paintStyle = ( element: Element ) => {
			let style = paintStyles.get( element );
			if ( ! style ) { style = getComputedStyle( element ); paintStyles.set( element, style ); }
			return style;
		};
		const rectangularClip = ( element: Element, style: CSSStyleDeclaration, value: string, inset: boolean ) => {
			const match = value.match( inset ? /^inset\(([^()]*)\)$/ : /^rect\(([^()]*)\)$/ );
			if ( ! match ) return null;
			const parts = match[ 1 ].split( /\s+round\s+/ )[ 0 ].trim().split( /[\s,]+/ );
			if ( inset && ( parts.length < 1 || parts.length > 4 ) || ! inset && parts.length !== 4 ) return null;
			const rect = element.getBoundingClientRect();
			const dimension = ( axis: 'width' | 'height' ) => {
				const base = Number.parseFloat( style[ axis ] );
				const edges = axis === 'width' ? [ 'Left', 'Right' ] : [ 'Top', 'Bottom' ];
				return Number.isFinite( base ) ? base + ( style.boxSizing === 'border-box' ? 0 : edges.reduce( ( sum, edge ) => sum + Number.parseFloat( style.getPropertyValue( `padding-${ edge.toLowerCase() }` ) || '0' ) + Number.parseFloat( style.getPropertyValue( `border-${ edge.toLowerCase() }-width` ) || '0' ), 0 ) ) : rect[ axis ];
			};
			const width = dimension( 'width' ), height = dimension( 'height' );
			const length = ( token: string, size: number, auto: number ): number => {
				if ( token === 'auto' && ! inset ) return auto;
				if ( ! /^[-+]?(?:\d*\.)?\d+(?:px|%)?$/.test( token ) ) return NaN;
				return Number.parseFloat( token ) * ( token.endsWith( '%' ) ? size / 100 : 1 );
			};
			const expanded = inset ? [ parts[ 0 ], parts[ 1 ] ?? parts[ 0 ], parts[ 2 ] ?? parts[ 0 ], parts[ 3 ] ?? parts[ 1 ] ?? parts[ 0 ] ] : parts;
			const top = length( expanded[ 0 ], height, 0 ), right = length( expanded[ 1 ], width, width ), bottom = length( expanded[ 2 ], height, height ), left = length( expanded[ 3 ], width, 0 );
			if ( [ width, height, top, right, bottom, left ].some( number => ! Number.isFinite( number ) ) ) return null;
			const local = { left, right: inset ? width - right : right, top, bottom: inset ? height - bottom : bottom };
			if ( local.right <= local.left || local.bottom <= local.top ) return { left: 0, right: 0, top: 0, bottom: 0 };
			// A nonempty rotated/reflected clip needs polygon intersection. Keep
			// it as an unknown instead of rejecting potentially painted glyphs.
			for ( let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement ) {
				const ancestorStyle = paintStyle( ancestor );
				const matrix = new DOMMatrixReadOnly( ancestorStyle.transform === 'none' ? undefined : ancestorStyle.transform );
				if ( ! matrix.is2D || matrix.b || matrix.c || matrix.a <= 0 || matrix.d <= 0 || ! [ 'none', '0deg' ].includes( ancestorStyle.rotate ) || ancestorStyle.scale.includes( '-' ) ) return null;
			}
			return { left: rect.left + local.left * rect.width / ( width || 1 ), right: rect.left + local.right * rect.width / ( width || 1 ), top: rect.top + local.top * rect.height / ( height || 1 ), bottom: rect.top + local.bottom * rect.height / ( height || 1 ) };
		};
		const isDocumentRootBox = ( element: Element ) => element === document.body || element === document.documentElement
			|| element.hasAttribute( 'data-blocks-engine-capture-document-scope' );
		// A glyph filled with nothing paints only through its stroke, shadow or
		// decoration, or through a background an ancestor clips to its text.
		const colorless = ( color: string ) => color === 'transparent' || /^rgba\(.*, 0\)$/.test( color );
		const glyphsPaint = ( element: Element, style: CSSStyleDeclaration ) => {
			if ( ! colorless( style.webkitTextFillColor ) || style.textShadow !== 'none' ) return true;
			if ( Number.parseFloat( style.webkitTextStrokeWidth ) > 0 && ! colorless( style.webkitTextStrokeColor ) ) return true;
			if ( style.textDecorationLine !== 'none' && ! colorless( style.textDecorationColor ) ) return true;
			for ( let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement ) if ( paintStyle( ancestor ).backgroundClip.includes( 'text' ) ) return true;
			return false;
		};
		// Every position the user can scroll text to inside its scroll container,
		// per axis, cropped to the container's visible box. An outer clip then
		// cuts that box, not text that merely rests outside it: a menu item past
		// the edge of a sideways-scrolling menu is readable, while text before
		// the scroll origin, or in a container with no room to show it, is not.
		const scrolledExtent = ( scroller: Element, style: CSSStyleDeclaration, axis: 'x' | 'y', start: number, end: number ): [ number, number ] => {
			const frame = scroller.getBoundingClientRect();
			const [ edge, size, content, offset ] = axis === 'x'
				? [ frame.left + scroller.clientLeft, scroller.clientWidth, scroller.scrollWidth, scroller.scrollLeft ]
				: [ frame.top + scroller.clientTop, scroller.clientHeight, scroller.scrollHeight, scroller.scrollTop ];
			// Content that flows right-to-left or bottom-to-top scrolls through
			// negative offsets: its origin is the far edge.
			const flex = /flex$/.test( style.display ) ? style.flexDirection : '';
			const inlineAxis = style.writingMode.startsWith( 'horizontal' ) === ( axis === 'x' );
			const reversed = inlineAxis
				? ( ( style.direction === 'rtl' ) !== ( style.writingMode === 'sideways-lr' ) ) !== ( flex === 'row-reverse' )
				: /-rl$/.test( style.writingMode ) !== ( flex === 'column-reverse' );
			const range = Math.max( 0, content - size );
			const first = reversed ? -range : 0;
			return [ Math.max( edge, start + Math.min( 0, offset - first - range ) ), Math.min( edge + size, end + Math.max( 0, offset - first ) ) ];
		};
		const paintedTextRects = ( source: Range | Element, parent: Element, collapsedWhitespace = false ) => {
			if ( ! parent.checkVisibility() ) return [];
			const style = paintStyle( parent );
			if ( ! glyphsPaint( parent, style ) ) return [];
			if ( Number.parseFloat( style.fontSize ) === 0 || [ 'hidden', 'collapse' ].includes( style.visibility ) ) return [];
			const ranges = [ ...source.getClientRects() ];
			// Collapsed wrapping spaces can have no range box at all. Their
			// enclosing flow still separates words, subject to the same clips.
			if ( collapsedWhitespace && ranges.every( rect => rect.width === 0 && rect.height === 0 ) ) ranges.splice( 0, ranges.length, parent.getBoundingClientRect() );
			return ranges.filter( rect => {
				if ( rect.height <= 0 || rect.width < 0 || ! collapsedWhitespace && rect.width === 0 ) return false;
				let left = rect.left, right = rect.right, top = rect.top, bottom = rect.bottom;
				let position = 'static';
				for ( let ancestor: Element | null = parent; ancestor; ancestor = ancestor.parentElement ) {
					const ancestorStyle = paintStyle( ancestor );
					if ( ancestorStyle.display === 'none' ) return false;
					// A fully transparent ancestor (a closed fade-out drawer) paints
					// none of its text; reveal motion is settled before observation.
					if ( Number.parseFloat( ancestorStyle.opacity ) === 0 ) return false;
					if ( ancestorStyle.display === 'contents' ) continue;
					// Absolute and fixed boxes do not scroll with a container outside their containing block.
					const escapes = ( position === 'fixed' || position === 'absolute' && ancestorStyle.position === 'static' ) && ! containsFixed( ancestorStyle );
					if ( ! escapes ) position = ancestorStyle.position;
					const ancestorBox = ancestor.getBoundingClientRect();
					if ( ! isDocumentRootBox( ancestor ) ) {
						if ( ! escapes && ancestorStyle.display !== 'inline' ) {
							if ( [ 'auto', 'scroll' ].includes( ancestorStyle.overflowX ) ) [ left, right ] = scrolledExtent( ancestor, ancestorStyle, 'x', left, right );
							if ( [ 'auto', 'scroll' ].includes( ancestorStyle.overflowY ) ) [ top, bottom ] = scrolledExtent( ancestor, ancestorStyle, 'y', top, bottom );
						}
						if ( [ 'hidden', 'clip' ].includes( ancestorStyle.overflowX ) ) { left = Math.max( left, ancestorBox.left ); right = Math.min( right, ancestorBox.right ); }
						if ( [ 'hidden', 'clip' ].includes( ancestorStyle.overflowY ) ) { top = Math.max( top, ancestorBox.top ); bottom = Math.min( bottom, ancestorBox.bottom ); }
					}
					const clips = [ rectangularClip( ancestor, ancestorStyle, ancestorStyle.clipPath, true ) ];
					if ( [ 'absolute', 'fixed' ].includes( ancestorStyle.position ) ) clips.push( rectangularClip( ancestor, ancestorStyle, ancestorStyle.clip, false ) );
					for ( const clip of clips ) {
						if ( ! clip ) continue;
						if ( clip.right <= clip.left || clip.bottom <= clip.top ) return false;
						left = Math.max( left, clip.left ); right = Math.min( right, clip.right ); top = Math.max( top, clip.top ); bottom = Math.min( bottom, clip.bottom );
					}
					if ( bottom <= top || ( collapsedWhitespace ? right < left : right <= left ) ) return false;
				}
				// The viewport cannot scroll before the document's scroll origin,
				// so text wholly above it, or wholly before its inline start, is
				// never painted on screen: the classic `left:-999px` skip link.
				const rtl = getComputedStyle( document.scrollingElement ?? document.documentElement ).direction === 'rtl';
				if ( bottom + scrollY <= 0 ) return false;
				if ( rtl ? left + scrollX >= document.documentElement.clientWidth : right + scrollX <= 0 ) return false;
				return true;
			} );
		};
		// Canonicalize painted inline flow, not DOM serialization boundaries.
		// Keep raw whitespace until the complete run is assembled; comments and
		// equivalent inline wrappers add no glyphs, while blocks/replaced boxes,
		// positioning and style changes must remain separate observations.
		const styleProperties = [ 'fontFamily', 'fontStyle', 'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing',
			'fontStretch', 'fontVariant', 'fontFeatureSettings', 'fontVariationSettings', 'fontKerning',
			'whiteSpace', 'textTransform', 'wordSpacing', 'direction', 'writingMode', 'verticalAlign',
			'color', 'textDecorationLine', 'textDecorationStyle', 'textDecorationColor' ] as const;
		let run: { text: string; style: CSSStyleDeclaration; signature: string; first: DOMRect; last: DOMRect; width: number } | undefined;
		const flush = () => {
			if ( ! run ) return;
			const { style, width, first } = run;
			const text = run.text.replace( /\s+/g, ' ' ).trim();
			run = undefined;
			if ( ! text || typography.length >= 120 ) return;
			const font = `${ style.fontStyle } ${ style.fontWeight } ${ style.fontSize } ${ style.fontFamily }`;
			// Keep quoted commas inside a family name; query this document, not
			// the host's installed-font inventory or the entire fallback stack.
			const primary = style.fontFamily.match( /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,])+/ )?.[ 0 ].trim() ?? style.fontFamily;
			if ( context ) context.font = font;
			typography.push( {
				key: text.slice( 0, 120 ), fontFamily: style.fontFamily, fontWeight: style.fontWeight, fontSize: style.fontSize,
				lineHeight: style.lineHeight, letterSpacing: style.letterSpacing, advance: context?.measureText( text ).width ?? width,
				primaryLoaded: document.fonts.check( `${ style.fontStyle } ${ style.fontWeight } ${ style.fontSize } ${ primary }`, text ),
				fontLoaded: document.fonts.check( font, text ), top: first.top, left: first.left,
			} );
		};
		const visit = ( node: Node ) => {
			if ( typography.length >= 120 || node.nodeType === Node.COMMENT_NODE ) return;
			if ( node instanceof Element ) {
				const style = getComputedStyle( node );
				// No box: the text on either side of it is still one line.
				if ( node.matches( 'script,style,noscript,template' ) || style.display === 'none' ) return;
				const inline = ( style.display === 'inline' || style.display === 'contents' ) &&
					style.position === 'static' && style.cssFloat === 'none' && style.transform === 'none' &&
					style.translate === 'none' && style.rotate === 'none' && style.scale === 'none' &&
					[ style.marginLeft, style.marginRight, style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth ]
						.every( value => Number.parseFloat( value ) === 0 );
				const boundary = ! inline || ! node.childNodes.length;
				if ( boundary ) flush();
				for ( const child of node.childNodes ) visit( child );
				if ( boundary ) flush();
				return;
			}
			const parent = node.parentElement;
			if ( node.nodeType !== Node.TEXT_NODE || ! parent || ! node.textContent ) return;
			const range = document.createRange();
			range.selectNodeContents( node );
			const rect = range.getBoundingClientRect();
			const style = getComputedStyle( parent );
			const signature = JSON.stringify( styleProperties.map( property => style[ property ] ) );
			const painted = paintedTextRects( range, parent, /^\s+$/.test( node.textContent ) );
			// A collapsed inter-word space at a soft wrap has no painted width,
			// but still separates words in the canonical text of this flow.
			if ( rect.width === 0 && /^\s+$/.test( node.textContent ) && painted.length ) {
				if ( run?.signature === signature ) run.text += node.textContent;
				else flush();
				return;
			}
			if ( rect.width <= 0 || rect.height <= 0 || ! painted.length || style.display === 'none' || style.visibility === 'hidden' ) {
				flush();
				return;
			}
			const rects = [ ...range.getClientRects() ].filter( part => part.width > 0 && part.height > 0 );
			const first = rects[ 0 ] ?? rect;
			const last = rects.at( -1 ) ?? rect;
			const adjacent = ! run || ( style.writingMode === 'horizontal-tb' && style.direction === 'ltr' &&
				( Math.abs( first.y - run.last.y ) < 1 ? Math.abs( first.left - run.last.right ) <= 2 :
					first.y > run.last.y && first.y - run.last.y <= ( Number.parseFloat( style.lineHeight ) || rect.height * 1.2 ) + 2 ) );
			if ( run && ( run.signature !== signature || ! adjacent ) ) flush();
			if ( run ) { run.text += node.textContent; run.last = last; run.width += rect.width; }
			else run = { text: node.textContent, style, signature, first, last, width: rect.width };
		};
		visit( document.body );
		flush();
		// @font-face sources, so local()-only fallback faces can be told apart.
		const fontFaceRules: PageFacts[ 'fontFaceRules' ] = [];
		const collectFaces = ( rules: CSSRuleList ) => {
			for ( const rule of rules ) {
				if ( rule instanceof CSSFontFaceRule ) fontFaceRules.push( { family: rule.style.getPropertyValue( 'font-family' ), src: rule.style.getPropertyValue( 'src' ) } );
				else if ( 'cssRules' in rule ) collectFaces( ( rule as CSSGroupingRule ).cssRules );
			}
		};
		for ( const sheet of document.styleSheets ) {
			try { collectFaces( sheet.cssRules ); } catch { /* cross-origin sheet: its faces stay unproven */ }
		}
		const fontFaces = [ ...document.fonts ].map( face => ( { family: face.family, status: face.status } ) );
		// Painted text is read in the same rest pose as typography: a running
		// marquee would otherwise clip a different item on each side.
		const textNodes: TextNodeFact[] = [];
		const closedSelect = ( element: Element ): element is HTMLSelectElement =>
			element instanceof HTMLSelectElement && ! element.multiple && element.size <= 1;
		// Text a stylesheet draws reads the same as text in the page, but innerText
		// leaves it out. Pictures drawn with a character do not count, as a copy may
		// draw them another way: icon-font glyphs, symbols and list bullets.
		const generatedText = ( element: Element ): string => [ '::before', '::after' ].map( pseudo => {
			const style = getComputedStyle( element, pseudo );
			if ( ! style.content.includes( '"' ) || style.display === 'none' || style.visibility !== 'visible' || Number.parseFloat( style.opacity ) === 0 ||
				Number.parseFloat( style.fontSize ) === 0 || colorless( style.webkitTextFillColor ) || style.fontFamily !== paintStyle( element ).fontFamily ) return '';
			// Strings up to the slash that starts the alternative text.
			const drawn = style.content.replace( /url\("(?:[^"\\]|\\.)*"\)/g, '' ).match( /^(?:[^"/]|"(?:[^"\\]|\\.)*")*/ )?.[ 0 ] ?? '';
			const label = [ ...drawn.matchAll( /"((?:[^"\\]|\\.)*)"/g ) ].map( match => match[ 1 ].replace( /\\(.)/g, '$1' ) ).join( '' )
				.replace( /[^\p{L}\p{M}\p{N}\p{P}|\s]|\u2022/gu, '' );
			return label.trim() && paintedTextRects( element, element ).length ? label : '';
		} ).join( '' );
		let drawnText = '';
		const textWalker = document.createTreeWalker( document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT );
		let candidateText: Node | null;
		while ( ( candidateText = textWalker.nextNode() ) ) {
			// Chromium includes every option in innerText even though a closed
			// select paints at most its selected label: one stream entry, without
			// mutating the control or its live selection.
			if ( candidateText instanceof Element ) {
				if ( closedSelect( candidateText ) && candidateText.getClientRects().length && getComputedStyle( candidateText ).visibility !== 'hidden' ) {
					textNodes.push( { text: candidateText.innerText, clipped: false, replacement: paintedTextRects( candidateText, candidateText ).length ? candidateText.selectedOptions[ 0 ]?.label ?? '' : '' } );
				} else if ( candidateText instanceof HTMLInputElement && /^(button|submit|reset)$/.test( candidateText.type ) ) {
					// Native labels have no DOM range or innerText span. Use the control's
					// box as the paint proxy. Chromium uses English submit/reset defaults
					// for missing values, but not for explicitly empty ones.
					const defaultLabel = candidateText.type === 'submit' ? 'Submit' : candidateText.type === 'reset' ? 'Reset' : '';
					const label = candidateText.getAttribute( 'value' ) ?? defaultLabel;
					if ( label ) textNodes.push( { text: null, clipped: ! paintedTextRects( candidateText, candidateText ).length, replacement: label } );
				} else drawnText += generatedText( candidateText );
				continue;
			}
			const select = candidateText.parentElement?.closest( 'select' );
			if ( select && closedSelect( select ) ) continue;
			const value = candidateText.textContent ?? '';
			if ( ! value.trim() || candidateText.parentElement?.closest( 'script,style,noscript,template' ) ) continue;
			const parent = candidateText.parentElement;
			// Closed details text can have rects but no innerText entry. Don't
			// let it match a later visible occurrence in the ordered search.
			if ( ! parent || ! parent.checkVisibility() || getComputedStyle( parent ).visibility === 'hidden' ) continue;
			const range = document.createRange(); range.selectNodeContents( candidateText );
			if ( ! range.getClientRects().length ) continue;
			const painted = paintedTextRects( range, parent ).length > 0;
			// innerText reports the case text-transform renders, so a node must
			// be found in that case; capitalization follows the browser's own
			// word boundaries, so a capitalized node is found without regard to case.
			const transform = getComputedStyle( parent ).textTransform;
			const lang = parent.closest( '[lang]' )?.getAttribute( 'lang' ) || undefined;
			const rendered = transform === 'uppercase' ? value.toLocaleUpperCase( lang ) : transform === 'lowercase' ? value.toLocaleLowerCase( lang ) : value;
			textNodes.push( { text: rendered.length === value.length ? rendered : value, clipped: ! painted, caseless: transform === 'capitalize' } );
		}
		return { typography, fontFaceRules, fontFaces, textNodes, drawnText };
	};
	const effects = document.getAnimations().flatMap( animation =>
		animation.effect instanceof KeyframeEffect ? [ { animation, effect: animation.effect, frames: animation.effect.getKeyframes() } ] : [] );
	const atRest = ( () => {
		try {
			for ( const { animation, effect, frames } of effects ) {
				const first = frames[ 0 ], last = frames.at( -1 );
				const entrance = effect.getTiming().iterations !== Infinity && effect.getComputedTiming().endTime !== Infinity &&
					animation.timeline instanceof DocumentTimeline &&
					first?.opacity !== undefined && last?.opacity !== undefined && Number( first.opacity ) < Number( last.opacity ) && Number( last.opacity ) === 1;
				effect.setKeyframes( entrance ? [ { ...last, offset: 0 }, { ...last, offset: 1 } ] : [] );
			}
			// The painted image is the content box, cropped by its frames. Fully transparent
			// images and images inside transparent groups paint nothing. Padding
			// and borders are the element's frame, which a copy may legitimately
			// move to a wrapper; an element box larger than an overflow-hidden
			// frame paints only the frame's part.
			// Chromium includes display:contents ancestors in checkVisibility,
			// but they have no box on which opacity can act.
			const transparent = ( element: Element ): boolean => {
				if ( element.checkVisibility( { opacityProperty: true } ) ) return false;
				for ( let current: Element | null = element; current; current = current.parentElement ) {
					const style = getComputedStyle( current );
					if ( style.display !== 'contents' && Number( style.opacity ) === 0 ) return true;
				}
				return false;
			};
			const images: ImageFact[] = [ ...document.querySelectorAll< HTMLImageElement >( 'img' ) ].map( image => {
				const rect = image.getBoundingClientRect(), style = getComputedStyle( image );
				const left = parseFloat( style.paddingLeft ) + parseFloat( style.borderLeftWidth );
				const top = parseFloat( style.paddingTop ) + parseFloat( style.borderTopWidth );
				const right = parseFloat( style.paddingRight ) + parseFloat( style.borderRightWidth );
				const bottom = parseFloat( style.paddingBottom ) + parseFloat( style.borderBottomWidth );
				const content = new DOMRect( rect.x + left, rect.y + top, Math.max( 0, rect.width - left - right ), Math.max( 0, rect.height - top - bottom ) );
				return {
					...box( croppedRect( image, content ) ),
					src: image.currentSrc || image.getAttribute( 'src' ) || '',
					role: semanticRole( image ),
					decoded: image.complete && image.naturalWidth > 0,
					srcsets: renditionSrcsets( image ),
					link: image.closest( 'a[href]' )?.getAttribute( 'href' ) ?? undefined,
					picture: { width: image.naturalWidth, height: image.naturalHeight, content: box( content ), objectFit: style.objectFit, objectPosition: style.objectPosition },
					transparent: transparent( image ),
					fixedViewport: fixedViewport( image ),
					hidden: style.visibility === 'hidden' || ! horizontallyVisible( image ),
				};
			} );
			const backgrounds: BackgroundFact[] = [];
			for ( const element of document.querySelectorAll( '*' ) ) {
				const style = getComputedStyle( element );
				if ( style.backgroundImage === 'none' ) continue;
				const urls = backgroundUrls( style.backgroundImage );
				backgrounds.push( { ...box( element.getBoundingClientRect() ), backgroundImage: style.backgroundImage,
					failed: urls.length > 0 && urls.every( url => failedBackgrounds.has( url ) ),
					transparent: transparent( element ),
					hidden: style.visibility === 'hidden' || ! horizontallyVisible( element ) } );
			}
			// Outermost inline SVGs only: a nested <svg> draws inside its parent's box.
			const vectors: VectorFact[] = [ ...document.querySelectorAll( 'svg' ) ].filter( svg => ! svg.parentElement?.closest( 'svg' ) ).map( svg => ( {
				...box( croppedRect( svg, svg.getBoundingClientRect() ) ),
				transparent: transparent( svg ),
				hidden: getComputedStyle( svg ).visibility === 'hidden' || ! horizontallyVisible( svg ),
				socialLink: svg.closest( '.wp-social-link a[href]' )?.getAttribute( 'href' ) ?? undefined,
			} ) );
			// A closed panel holding the site navigation, named by a control outside it. A
			// control inside a navigation opens a submenu; one inside its panel closes it.
			const controlsNavigation = ( element: Element ): boolean =>
				element.getAttribute( 'aria-expanded' ) !== 'true' && ! element.closest( 'nav,[role="navigation"]' ) &&
				( element.getAttribute( 'aria-controls' ) ?? '' ).split( /\s+/ ).some( id => {
					const panel = id ? document.getElementById( id ) : null;
					return panel !== null && ! panel.contains( element ) && ( panel.matches( 'nav,[role="navigation"]' ) || panel.querySelector( 'nav,[role="navigation"]' ) !== null );
				} );
			// innerText is the stream textNodes are matched against, so it is read in
			// the same rest pose: a finite exit (an intro overlay filling to
			// visibility:hidden) must not count or drop text by wall-clock phase.
			const menuButtons: MenuButtonFact[] = [ ...document.querySelectorAll( 'button,summary,label,a,[role="button"],[aria-expanded],[aria-haspopup]' ) ].flatMap( element => {
				const rect = croppedRect( element, element.getBoundingClientRect() );
				if ( getComputedStyle( element ).visibility === 'hidden' || transparent( element ) || ! horizontallyVisible( element ) || rect.width <= 0 || rect.height <= 0 || rect.y + rect.height + scrollY <= 0 ) return [];
				const href = element.getAttribute( 'href' );
				return [ {
					x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height,
					name: ( element.getAttribute( 'aria-label' ) || element.textContent || element.getAttribute( 'title' ) || '' ).slice( 0, 80 ),
					navigates: element.tagName === 'A' && href !== null && ! /^(#|javascript:)/i.test( href.trim() ) && element.getAttribute( 'role' ) !== 'button',
					coreOpener: element.classList.contains( 'wp-block-navigation__responsive-container-open' ),
					iconOpensNavigation: ! element.textContent?.trim() && controlsNavigation( element ),
				} ];
			} );
			// Presence and box only: what a provider draws in its frame differs from
			// one load to the next, and from the page's own pixels.
			const visibleBoxes = ( selector: string ) => [ ...document.querySelectorAll( selector ) ].flatMap( element => {
				const box = element.getBoundingClientRect();
				const rect = croppedRect( element, box );
				if ( getComputedStyle( element ).visibility === 'hidden' || transparent( element ) || ! horizontallyVisible( element ) || rect.y + rect.height + scrollY <= 0 ) return [];
				if ( rect.width * rect.height < box.width * box.height / 2 ) return [];
				return [ { element, x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height, fixed: Boolean( fixedViewport( element ) ) } ];
			} );
			const embeds: EmbedFact[] = visibleBoxes( 'iframe' ).map( ( { element, ...box } ) => ( { ...box, src: ( element as HTMLIFrameElement ).src } ) );
			const embedStandIns: EmbedStandInFact[] = visibleBoxes( '[data-blocks-engine-capture-unported-embed],[data-blocks-engine-capture-ported-text],video,audio,form' )
				.map( ( { element, ...box } ) => ( { ...box, kind: element.hasAttribute( 'data-blocks-engine-capture-unported-embed' ) ? 'note' : element.hasAttribute( 'data-blocks-engine-capture-ported-text' ) ? 'text' : element.localName } ) );
			return { images, backgrounds, vectors, menuButtons, embeds, embedStandIns, ...paintedText(), bodyText: document.body?.innerText ?? '' };
		} finally {
			for ( const { effect, frames } of effects ) effect.setKeyframes( frames );
		}
	} )();


	const observer = ( window as typeof window & { __dlaEntrances?: { cssAnimationSnapshot( beforeProbe?: CssAnimationSnapshot ): CssAnimationSnapshot } } ).__dlaEntrances;
	const animationsBefore = observer?.cssAnimationSnapshot();
	let animationsAfter: CssAnimationSnapshot | undefined;
	if ( ! skipScrollProbe ) {
		const originalScroll = { x: scrollX, y: scrollY };
		const root = document.documentElement;
		const scrollBehavior = root.style.scrollBehavior;
		root.style.scrollBehavior = 'auto';
		window.scrollTo( 0, Math.min( document.documentElement.scrollHeight - innerHeight, innerHeight * 1.5 ) );
		await new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( resolve ) ) );
		await new Promise( resolve => setTimeout( resolve, 250 ) );
		animationsAfter = observer?.cssAnimationSnapshot( animationsBefore );
		window.scrollTo( originalScroll.x, originalScroll.y );
		root.style.scrollBehavior = scrollBehavior;
	}
	// A button inside the element its own fragment names operates that element
	// (a carousel's previous and next). It is a control, not a link to a place.
	const controlsOwnTarget = ( link: HTMLAnchorElement ) => {
		const fragment = ( link.getAttribute( 'href' ) ?? '' ).trim();
		if ( fragment.length < 2 || ! fragment.startsWith( '#' ) || link.getAttribute( 'role' )?.trim().toLowerCase() !== 'button' ) return false;
		let id = fragment.slice( 1 );
		try {
			id = decodeURIComponent( id );
		} catch {
			return false;
		}
		return document.getElementById( id )?.contains( link ) ?? false;
	};
	// A link a reader can see: it has a box and is not hidden.
	const links = [ ...document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) ].filter( link => ! controlsOwnTarget( link ) ).map( link => {
		const style = getComputedStyle( link );
		return {
			href: link.getAttribute( 'href' ) ?? '',
			rendered: link.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden',
			tab: link.getAttribute( 'role' ) === 'tab',
		};
	} );
	const tabPanels = [ ...document.querySelectorAll( '[role="tab"][aria-controls]' ) ]
		.map( tab => tab.getAttribute( 'aria-controls' )! )
		.filter( id => document.getElementById( id )?.getAttribute( 'role' ) === 'tabpanel' );
	const anchors = [ ...document.querySelectorAll( '[id],a[name]' ) ].map( element => ( { id: element.id, name: element.getAttribute( 'name' ) } ) );
	return {
		innerHeight: window.innerHeight,
		...atRest,
		// Read what describes this page before any probe click can change it.
		title: document.title,
		animations: Array.from( ( animationsAfter ?? animationsBefore )?.names.values() ?? [] )
			.flatMap( effects => Array.from( effects.values() ) ),
		animationsBefore: animationsBefore?.live ?? [],
		animationsAfter: animationsAfter?.live ?? null,
		location: location.href,
		links,
		anchors,
		tabPanels,
	};
}

/**
 * Fetch each image's bytes (cache-warm — the page just rendered them), digest
 * them, then decode locally and downscale to 8x8 grayscale. Fetching keeps
 * this cross-origin safe where canvas reads of the element would taint. The
 * digest does not depend on decoding: createImageBitmap rejects formats such
 * as SVG, and that must not discard byte identity. Each requested region is
 * averaged from a larger downscale: sampling a big original straight to 8x8
 * aliases, and flips bits against a rendition the server already resized.
 *
 * A file with a plain margin also reports its subject. Servers pad and trim
 * that margin per rendition, which moves the subject across the 8x8 grid. The
 * window is two standard deviations either side of the subject's centre of
 * mass: a bounding box would jump with the faint edge of a soft shadow.
 *
 * A read that ran out of time is `unread`: it says nothing about the image.
 */
export function hashImageSources( requests: ImageHashRequest[] ): Promise< ImageHashFact[] > {
	const pictureSubject = ( bitmap: ImageBitmap ) => {
		const side = 256, margin = side, small = 64;
		const surface = ( size: number ) => {
			const context = new OffscreenCanvas( size, size ).getContext( '2d', { willReadFrequently: true } )!;
			context.imageSmoothingQuality = 'high';
			context.fillStyle = '#fff';
			context.fillRect( 0, 0, size, size );
			return context;
		};
		const whole = surface( side );
		whole.drawImage( bitmap, 0, 0, side, side );
		const { data } = whole.getImageData( 0, 0, side, side );
		const contrast = ( index: number ) => Math.max( Math.abs( data[ index * 4 ] - data[ 0 ] ), Math.abs( data[ index * 4 + 1 ] - data[ 1 ] ), Math.abs( data[ index * 4 + 2 ] - data[ 2 ] ) );
		let edge = 0, mass = 0, sumX = 0, sumY = 0, squareX = 0, squareY = 0;
		for ( let index = 0; index < side * side; index++ ) {
			const ink = contrast( index ), x = index % side, y = Math.floor( index / side );
			if ( ink < 8 ) continue;
			if ( ink > 16 && ( x === 0 || y === 0 || x === side - 1 || y === side - 1 ) ) edge++;
			mass += ink;
			sumX += ink * ( x + 0.5 );
			sumY += ink * ( y + 0.5 );
			squareX += ink * ( x + 0.5 ) ** 2;
			squareY += ink * ( y + 0.5 ) ** 2;
		}
		// A photo that fills its file has no margin to disregard. A subject may
		// touch an edge where its rendition was trimmed.
		if ( ! mass || edge > side * 2 ) return null;
		const centreX = sumX / mass, centreY = sumY / mass;
		const reachX = 2 * Math.sqrt( Math.max( 0, squareX / mass - centreX ** 2 ) ), reachY = 2 * Math.sqrt( Math.max( 0, squareY / mass - centreY ** 2 ) );
		if ( reachX < 1 || reachY < 1 ) return null;
		const padded = surface( side + margin * 2 );
		padded.fillStyle = `rgb(${ data[ 0 ] } ${ data[ 1 ] } ${ data[ 2 ] })`;
		padded.fillRect( 0, 0, side + margin * 2, side + margin * 2 );
		padded.drawImage( whole.canvas, margin, margin );
		const scaled = surface( small );
		scaled.drawImage( padded.canvas, margin + centreX - reachX, margin + centreY - reachY, reachX * 2, reachY * 2, 0, 0, small, small );
		const pixels = scaled.getImageData( 0, 0, small, small ).data;
		const grays: number[] = Array( 64 ).fill( 0 );
		for ( let index = 0; index < small * small; index++ ) {
			const cell = Math.floor( index / small / 8 ) * 8 + Math.floor( ( index % small ) / 8 );
			grays[ cell ] += ( 0.299 * pixels[ index * 4 ] + 0.587 * pixels[ index * 4 + 1 ] + 0.114 * pixels[ index * 4 + 2 ] ) / 64;
		}
		return { grays, window: { x: ( centreX - reachX ) / side, y: ( centreY - reachY ) / side, width: reachX * 2 / side, height: reachY * 2 / side } };
	};
	return Promise.all( requests.map( async ( { src, regions } ): Promise< ImageHashFact > => {
		let blob: Blob, assetHash: string | null;
		const signal = AbortSignal.timeout( 5000 );
		try {
			const response = await fetch( src, { mode: 'cors', credentials: 'omit', signal } );
			if ( ! response.ok ) return null;
			blob = await response.blob();
			const digest = await globalThis.crypto?.subtle?.digest( 'SHA-256', await blob.arrayBuffer() );
			assetHash = digest ? Array.from( new Uint8Array( digest ), byte => byte.toString( 16 ).padStart( 2, '0' ) ).join( '' ) : null;
		} catch {
			return signal.aborted ? { assetHash: null, grays: null, unread: true } : null;
		}
		try {
			const bitmap = await createImageBitmap( blob );
			const canvas = new OffscreenCanvas( 8, 8 );
			const context = canvas.getContext( '2d', { willReadFrequently: true } )!;
			context.drawImage( bitmap, 0, 0, 8, 8 );
			const { data } = context.getImageData( 0, 0, 8, 8 );
			const grays: number[] = [];
			for ( let offset = 0; offset < data.length; offset += 4 ) grays.push( 0.299 * data[ offset ] + 0.587 * data[ offset + 1 ] + 0.114 * data[ offset + 2 ] );
			const regionGrays = regions.map( region => {
				const side = 64, scaled = new OffscreenCanvas( side, side ).getContext( '2d', { willReadFrequently: true } )!;
				scaled.imageSmoothingQuality = 'high';
				scaled.drawImage( bitmap, region.x * bitmap.width, region.y * bitmap.height, region.width * bitmap.width, region.height * bitmap.height, 0, 0, side, side );
				const pixels = scaled.getImageData( 0, 0, side, side ).data;
				const cells: number[] = Array( 64 ).fill( 0 );
				for ( let index = 0; index < side * side; index++ ) {
					const cell = Math.floor( index / side / 8 ) * 8 + Math.floor( ( index % side ) / 8 );
					cells[ cell ] += ( 0.299 * pixels[ index * 4 ] + 0.587 * pixels[ index * 4 + 1 ] + 0.114 * pixels[ index * 4 + 2 ] ) / 64;
				}
				return cells;
			} );
			const subject = pictureSubject( bitmap );
			bitmap.close();
			return { assetHash, grays, regionGrays, ...( subject && { subject } ) };
		} catch {
			return { assetHash, grays: null };
		}
	} ) );
}

/**
 * Click the visible link to each fragment no element resolves, at most
 * `maxClicks` of them, and report those that scrolled the document: a
 * runtime can own same-page navigation that has no authored target.
 */
export async function followFragments( { fragments, maxClicks }: { fragments: string[]; maxClicks: number } ): Promise< string[] > {
	if ( typeof ( globalThis as NameShim ).__name === 'undefined' ) ( globalThis as NameShim ).__name = fn => fn;
	const original = { x: scrollX, y: scrollY };
	const resolved: string[] = [];
	let clicks = 0;
	for ( const fragment of fragments ) {
		if ( clicks >= maxClicks ) continue;
		const trigger = [ ...document.querySelectorAll< HTMLAnchorElement >( 'a[href]' ) ].find( link => {
			try {
				return decodeURIComponent( new URL( link.href, location.href ).hash.slice( 1 ) ) === fragment;
			} catch {
				return false;
			}
		} );
		if ( ! trigger || trigger.getClientRects().length === 0 ) continue;
		clicks++;
		trigger.click();
		let previous = scrollY;
		let stable = 0;
		for ( let attempt = 0; attempt < 40 && stable < 4; attempt++ ) {
			await new Promise( resolve => setTimeout( resolve, 50 ) );
			if ( Math.abs( scrollY - previous ) < 1 ) stable++;
			else stable = 0;
			previous = scrollY;
		}
		if ( Math.abs( scrollY - original.y ) > 4 ) resolved.push( fragment );
		const root = document.documentElement;
		const behavior = root.style.scrollBehavior;
		root.style.scrollBehavior = 'auto';
		window.scrollTo( original.x, original.y );
		root.style.scrollBehavior = behavior;
	}
	return resolved;
}

/** Document extent and viewport-entrance evidence, read as the page finally rests. */
export function collectDocumentFacts(): DocumentFacts {
	if ( typeof ( globalThis as NameShim ).__name === 'undefined' ) ( globalThis as NameShim ).__name = fn => fn;
	return {
		entranceTransitions: ( window as typeof window & { __dlaEntrances?: { transitions: string[] } } ).__dlaEntrances?.transitions ?? [],
		entranceTargets: Array.from( document.querySelectorAll( '[data-blocks-engine-capture-viewport-entrance-loss]' ) )
			.filter( element => element.getClientRects().length )
			.map( element => ( {
				id: element.id,
				loss: element.getAttribute( 'data-blocks-engine-capture-viewport-entrance-loss' ) ?? '',
				animations: element.getAnimations().map( animation => ( {
					css: animation instanceof CSSAnimation,
					documentTimeline: animation.timeline === document.timeline,
					state: animation.playState,
					currentTime: typeof animation.currentTime === 'number' ? animation.currentTime : null,
					infinite: animation.effect?.getComputedTiming().iterations === Infinity,
				} ) ),
			} ) ),
		docWidth: document.documentElement.scrollWidth,
		docHeight: document.documentElement.scrollHeight,
		quirks: document.compatMode === 'BackCompat',
		innerWidth: window.innerWidth,
	};
}
