// src/lib/screenshot/serialize-document-decisions.ts
//
// Pure decisions the document serialization pass makes about live facts.
// They hold every keep/drop verdict, threshold and classification of that pass,
// so a browser-free table test covers them.
//
// The serialization runs in one in-page task (see `serialize-document-facts.ts`),
// so these decisions cannot run in Node between evaluates: each one gates a
// trial write in that same task. They are passed into the page by source text
// (`SERIALIZE_DOCUMENT_DECISION_SOURCES`), so every function stays
// self-contained: no imported values or outer bindings, and any helper it needs
// is a parameter.

/** The computed-style facts that decide whether an element paints anything. */
export interface PaintFacts {
	backgroundImage: string;
	backgroundColor: string;
	borderTopWidth: string;
	borderRightWidth: string;
	borderBottomWidth: string;
	borderLeftWidth: string;
	outlineStyle: string;
	outlineWidth: string;
	boxShadow: string;
}

/** An element's own paint: a background, a border, an outline or a shadow. */
export function paintsBox( style: PaintFacts ): boolean {
	return (
		style.backgroundImage !== 'none' ||
		! /^(?:transparent|rgba\([^)]*,\s*0\))$/.test( style.backgroundColor ) ||
		[ style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth ].some(
			( width ) => parseFloat( width ) > 0
		) ||
		( style.outlineStyle !== 'none' && parseFloat( style.outlineWidth ) > 0 ) ||
		style.boxShadow !== 'none'
	);
}

/** Facts about one custom element before its removal is tried. */
export interface RuntimeHookFacts {
	namespaceURI: string | null;
	localName: string;
	hasShadowRoot: boolean;
	childElementCount: number;
	text: string;
	hasParent: boolean;
}

/**
 * An empty custom element whose defining script the portable copy never runs
 * is a removal candidate only if it holds nothing: no shadow root, children or
 * text. Whether it paints (`paintsBox`) is read only for a candidate.
 */
export function isRuntimeHookCandidate( facts: RuntimeHookFacts ): boolean {
	if ( facts.namespaceURI !== 'http://www.w3.org/1999/xhtml' || ! facts.localName.includes( '-' ) ) return false;
	if ( facts.hasShadowRoot || facts.childElementCount > 0 || facts.text.trim() !== '' ) return false;
	return facts.hasParent;
}

/**
 * A candidate that paints is kept without a trial. One that does not stays out
 * of the serialized document only when taking it out moves neither its parent
 * nor its next sibling (boxes as `x,y,w,h` strings).
 */
export function dropsRuntimeHook( facts: { paints: boolean; before: string; after: string } ): boolean {
	return ! facts.paints && facts.before === facts.after;
}

/** A loaded image URL the copy can localize: http(s), not a blob, placeholder or srcset. */
export function durableImageUrl( value: string | null | undefined, baseUri: string, srcsetShaped: ( value: string ) => boolean ): string {
	const url = ( value ?? '' ).trim();
	if ( ! url || /^blob:/i.test( url ) || /^data:image\/gif;base64,R0lGODlhAQAB/i.test( url ) || srcsetShaped( url ) ) return '';
	try {
		const parsed = new URL( url, baseUri );
		return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
	} catch {
		return '';
	}
}

/** The first candidate that is a durable URL, or ''. */
export function firstDurableUrl( candidates: string[], durable: ( value: string ) => string ): string {
	for ( const candidate of candidates ) {
		const url = durable( candidate );
		if ( url ) return url;
	}
	return '';
}

/** The authored spelling of the rendered `<picture>` candidate, else the rendered URL. */
export function renderedSourceSpelling( authored: string[], rendered: string, durable: ( value: string ) => string ): string {
	return authored.find( ( candidate ) => durable( candidate ) === rendered )?.trim() || rendered;
}

/** Facts about one image's rendered ratio contract. */
export interface ImageRatioFacts {
	aspectRatio: string;
	widthAttribute: string | null;
	heightAttribute: string | null;
	renderedWidth: number;
	renderedHeight: number;
}

/**
 * The `aspect-ratio` to write on an image for serialization, or null to leave
 * it. An `auto W / H` hint mapped from width/height attributes already
 * survives. An authored `auto <ratio>` keeps the rendered box ratio even if
 * localization changes the image's intrinsic size. Fixed ratios are left to
 * the captured CSS so its media queries can still apply.
 */
export function imageAspectRatio( facts: ImageRatioFacts ): string | null {
	const autoRatio = /^auto\s+([\d.e+-]+)(?:\s*\/\s*([\d.e+-]+))?$/i.exec( facts.aspectRatio );
	if ( ! autoRatio ) return null;
	const attributeWidth = Number( facts.widthAttribute );
	const attributeHeight = Number( facts.heightAttribute );
	const computedRatio = Number( autoRatio[ 1 ] ) / Number( autoRatio[ 2 ] ?? 1 );
	const attributeRatio = attributeWidth / attributeHeight;
	const attributeMappedRatio = attributeWidth > 0 && attributeHeight > 0 &&
		Number.isFinite( attributeRatio ) && Number.isFinite( computedRatio ) &&
		// Computed CSS numbers may be rounded during serialization.
		Math.abs( computedRatio - attributeRatio ) <= attributeRatio * 1e-5;
	if ( attributeMappedRatio || ! ( facts.renderedWidth > 0 && facts.renderedHeight > 0 ) ) return null;
	return `${ facts.renderedWidth } / ${ facts.renderedHeight }`;
}

/** A `src` attribute a lazy loader still holds: empty, the 1x1 GIF, a density list or a blob. */
export function isLazySrcAttribute( attribute: string, shaped: boolean ): boolean {
	return ! ( attribute.trim() && ! /^data:image\/gif;base64,R0lGODlhAQAB/i.test( attribute ) && ! shaped && ! /^blob:/i.test( attribute ) );
}

/** Facts about where a lazy image's loaded file can be read from. */
export interface LazyImageFacts {
	attribute: string;
	shaped: boolean;
	currentSrc: string;
	/** `data-src`, `data-lazy-src`, `data-original`, `data-image`, in that order. */
	dataSources: Array< string | null >;
	srcset: string | null;
	dataSrcset: string | null;
	pictureSrcset: string | null;
}

/** The loaded URL to write into a lazy image's `src` for serialization, or ''. */
export function lazyImageSource(
	facts: LazyImageFacts,
	durable: ( value: string | null | undefined ) => string,
	firstUrl: ( srcset: string ) => string
): string {
	let next = durable( facts.currentSrc );
	if ( ! next ) {
		for ( const value of facts.dataSources ) {
			next = durable( value );
			if ( next ) break;
		}
	}
	if ( ! next ) {
		next = firstUrl( facts.srcset || facts.dataSrcset || ( facts.shaped ? facts.attribute : '' ) || facts.pictureSrcset || '' );
	}
	return ! next || next === facts.attribute ? '' : next;
}

/** A lazy background a loader has already painted with its real image. */
export function isLoadedBackground( status: string | null, painted: string ): boolean {
	return status === 'loaded' && painted !== 'none' && ! painted.includes( 'data:image/gif' );
}

/** The `data-bg` URL to paint for serialization, or '' when the element already paints one. */
export function lazyBackgroundUrl( declared: string | null, painted: string, durable: ( value: string ) => string ): string {
	const next = durable( ( declared ?? '' ).trim().replace( /^url\(\s*(["']?)(.*?)\1\s*\)$/i, '$2' ) );
	if ( ! next ) return '';
	if ( painted !== 'none' && ! /^url\(\s*["']?data:image\/gif;(?:[^,]*;)?base64,R0lGODlhAQAB/i.test( painted ) ) return '';
	return next;
}

/** A loader's hidden pre-load state. */
export function isHiddenStyle( style: { visibility: string; opacity: string } ): boolean {
	return style.visibility === 'hidden' || Number.parseFloat( style.opacity ) === 0;
}

/** The box-shaping signature a revealing class token must not change. */
export function revealBoxSignature( style: { display: string; position: string; width: string; height: string; top: string; left: string; transform: string } ): string {
	return [ style.display, style.position, style.width, style.height, style.top, style.left, style.transform ].join( '|' );
}

/** Raw-text and RCDATA elements, whose children cannot hold comment boundaries. */
export function isRawTextElement( localName: string ): boolean {
	return /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes|noscript|plaintext)$/i.test( localName );
}

/** Flow elements at which the HTML parser closes an open `<p>`. */
export function closesParagraph( namespaceURI: string | null, localName: string ): boolean {
	return namespaceURI === 'http://www.w3.org/1999/xhtml' &&
		'address article aside blockquote details dialog div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr main menu nav ol p pre section table ul'.split( ' ' ).includes( localName );
}

/**
 * The inline transforms a slider wrote on sibling slides, in the slides' own
 * widths. A slider that pages by moving its slides leaves the same pixel offset
 * on them: the current slide times the slide width at the capture viewport.
 * Slides are fluid and the offset is not, so any other width shows parts of two
 * slides. An offset that is a whole number of the slide's widths becomes that
 * percentage, which rests on the same whole slide at every width. Siblings that
 * share no such offset are placed, not paged, and stay as they are.
 */
export function slidePageOffsets( slides: Array< { transform: string; width: number } > ): Array< string | null > {
	const pages = slides.map( ( { transform, width } ) => {
		const offset = /^translate(?:x|3d)?\(\s*(-?\d+(?:\.\d+)?)px(?:\s*,\s*-?0(?:\.0+)?(?:px)?){0,2}\s*\)$/i.exec( transform.trim() );
		if ( ! offset || ! ( width >= 1 ) ) return null;
		const page = Math.round( Number( offset[ 1 ] ) / width );
		return page !== 0 && Math.abs( Number( offset[ 1 ] ) - page * width ) <= 1 ? page : null;
	} );
	const paged = pages.some( ( page, index ) => page !== null && pages.indexOf( page ) !== index );
	return pages.map( ( page ) => paged && page !== null ? `translateX(${ page * 100 }%)` : null );
}

/** The first sentinel property whose box-tree evidence disagrees with the styled baseline. */
export function sentinelMismatch( properties: string[], styles: string[], evidence: Record< string, string > | undefined ): string | undefined {
	return properties.find( ( property, index ) => evidence && evidence[ property ] !== styles[ index ] );
}

/** The decisions the serialization probe rehydrates in-page, by name. */
export const SERIALIZE_DOCUMENT_DECISIONS = {
	paintsBox,
	isRuntimeHookCandidate,
	dropsRuntimeHook,
	durableImageUrl,
	firstDurableUrl,
	renderedSourceSpelling,
	imageAspectRatio,
	isLazySrcAttribute,
	lazyImageSource,
	isLoadedBackground,
	lazyBackgroundUrl,
	isHiddenStyle,
	revealBoxSignature,
	isRawTextElement,
	closesParagraph,
	slidePageOffsets,
	sentinelMismatch,
};

export type SerializeDocumentDecisions = typeof SERIALIZE_DOCUMENT_DECISIONS;

/** Source text of each decision, for the serialization probe to rehydrate. */
export const SERIALIZE_DOCUMENT_DECISION_SOURCES: Record< keyof SerializeDocumentDecisions, string > = Object.fromEntries(
	Object.entries( SERIALIZE_DOCUMENT_DECISIONS ).map( ( [ name, decision ] ) => [ name, decision.toString() ] )
) as Record< keyof SerializeDocumentDecisions, string >;
