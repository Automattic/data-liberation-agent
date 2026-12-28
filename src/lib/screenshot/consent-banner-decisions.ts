// src/lib/screenshot/consent-banner-decisions.ts
//
// Node-side decisions for reading a consent banner. consent-banner-facts.ts
// collects plain facts in the page; these functions classify its controls,
// choose its prose and painted surface, and build the portable ConsentBanner
// from the measured geometry. Pure: no page, no DOM.

import type { ConsentBanner } from '../consent-banner.js';
import type { ConsentElementFacts, ConsentGeometryFacts, ConsentGeometryRequest } from './consent-banner-facts.js';
import { CONSENT_BANNER_SCHEMA } from '../diagnostics/schemas.js';

/** The computed properties `collectConsentGeometry` reads from each chosen element. */
export const CONSENT_GEOMETRY_PROPERTIES: ConsentGeometryRequest['properties'] = {
	surface: [ 'padding', 'boxShadow', 'backgroundColor', 'position', 'top', 'bottom', 'borderRadius' ],
	button: [ 'borderRadius', 'padding', 'borderStyle', 'borderWidth', 'borderColor', 'fontSize', 'fontFamily', 'lineHeight', 'fontWeight', 'letterSpacing', 'minHeight', 'margin', 'backgroundColor', 'color' ],
	typography: [ 'fontFamily', 'fontSize', 'lineHeight', 'margin', 'color' ],
	content: [ 'rowGap', 'columnGap', 'alignItems', 'flexDirection', 'borderLeftWidth', 'paddingLeft', 'borderRightWidth', 'paddingRight' ],
	title: [ 'fontSize', 'lineHeight', 'fontWeight', 'margin', 'padding' ],
};

/** A control's visible label: its rendered text, else its aria-label, else its value. */
export function consentLabel( element: ConsentElementFacts ): string {
	return ( element.innerText || element.ariaLabel || element.value || '' ).trim();
}

/** Whether `ancestor` is `node` or one of its ancestors. */
export function consentContains( elements: readonly ConsentElementFacts[], ancestor: number, node: number ): boolean {
	for ( let current = node; current >= 0; current = elements[ current ]!.parent ) if ( current === ancestor ) return true;
	return false;
}

/** The banner's classified controls, by element index. */
export interface ConsentControls {
	links: number[];
	controls: number[];
	reject?: number;
	policy?: number;
	accept: number;
}

/**
 * Classify the banner's controls. Navigating anchors are links even when
 * styled or labelled as buttons: classify by structure first; language-specific
 * keywords only rank candidates. Returns undefined without a labelled accept.
 */
export function chooseConsentControls( elements: readonly ConsentElementFacts[], documentHref: string ): ConsentControls | undefined {
	const documentUrl = new URL( documentHref );
	documentUrl.hash = '';
	const label = ( index: number ) => consentLabel( elements[ index ]! );
	const indexes = elements.map( ( _, index ) => index ).slice( 1 );
	const links = indexes.filter( index => {
		const element = elements[ index ]!;
		if ( element.href === null || ! element.visible ) return false;
		try {
			const url = new URL( element.href );
			url.hash = '';
			return /^https?:$/.test( url.protocol ) && url.href !== documentUrl.href;
		} catch {
			return false;
		}
	} );
	const controls = indexes.filter( index => elements[ index ]!.control && elements[ index ]!.visible && ! links.includes( index ) );
	const reject = controls.find( index => /reject|decline|deny|refuse|disagree|weigeren|ablehnen/i.test( label( index ) ) );
	// A policy link reads as text; an icon-only link (a vendor logo) is branding.
	const textLinks = links.filter( index => elements[ index ]!.innerText.trim() );
	const policy = textLinks.find( index => /privacy|policy|cookie|datenschutz/i.test( `${ label( index ) } ${ elements[ index ]!.href }` ) ) ?? textLinks[ 0 ];
	// Several consent controls can match (`Allow selection`, `Accept all`): an
	// explicit accept outranks a softer allow/ok, and accepting all outranks a subset.
	const acceptRank = ( index: number ) => ( /accept|agree|akkoord|zustimm/i.test( label( index ) ) ? 2 : 0 ) + ( /\ball\b/i.test( label( index ) ) ? 1 : 0 );
	const unnamed = ( candidates: number[] ) => candidates.find( index => index !== reject && index !== policy
		&& ! /close|dismiss|settings|preferences|manage/i.test( label( index ) ) );
	const accept = controls.filter( index => index !== reject && index !== policy && /accept|agree|allow|\bok\b|akkoord|zustimm|verstanden/i.test( label( index ) ) )
		.sort( ( a, b ) => acceptRank( b ) - acceptRank( a ) )[ 0 ]
		?? unnamed( controls.filter( index => ! elements[ index ]!.anchor || elements[ index ]!.button ) )
		// A widget can draw its action as a bare element with a click listener;
		// it outranks a plain anchor, which may link to the page being read.
		?? unnamed( indexes.filter( index => elements[ index ]!.clickable && elements[ index ]!.visible && /\p{L}{2}/u.test( label( index ) ) ) )
		?? unnamed( controls )
		?? ( controls.length === 0 ? links.find( index => index !== policy ) : undefined );
	if ( accept === undefined || ! label( accept ) ) return undefined;
	return { links, controls, ...( reject === undefined ? {} : { reject } ), ...( policy === undefined ? {} : { policy } ), accept };
}

/** The banner's prose, its leading title, and how to read its text from a clone. */
export interface ConsentProse {
	heading?: number;
	prose?: number;
	proseCandidates: number[];
	title?: string;
	/** Clone elements dropped before reading text. */
	remove: number[];
	/** Clone elements padded with whitespace at rendered block boundaries. */
	pad: number[];
}

const BLOCK_DISPLAYS = new Set( [ 'block', 'flex', 'grid', 'list-item', 'table' ] );

/**
 * Choose the message body and title. The body is the element with the most
 * prose of its own; a short heading above it does not set the banner's
 * typography, and a heading that leads the prose is the banner's title.
 * Control labels and screen-reader-only text are not prose; inline links and
 * in-prose inline controls keep their labels so sentences remain whole.
 */
export function chooseConsentProse( elements: readonly ConsentElementFacts[], controls: ConsentControls ): ConsentProse {
	const indexes = elements.map( ( _, index ) => index ).slice( 1 );
	const shown = ( index: number ) => elements[ index ]!.visible && ! elements[ index ]!.visuallyHidden;
	const heading = indexes.find( index => elements[ index ]!.heading && shown( index ) && ! elements[ index ]!.inControl && !! elements[ index ]!.innerText.trim() );
	const proseCandidates = indexes.filter( index => shown( index ) && elements[ index ]!.ownText > 0
		&& ! ( heading !== undefined && consentContains( elements, heading, index ) ) && ! elements[ index ]!.proseExcluded )
		.sort( ( a, b ) => elements[ b ]!.ownText - elements[ a ]!.ownText );
	const prose = proseCandidates[ 0 ];
	// Document order is index order; the prose is never inside the heading.
	const title = heading !== undefined && prose !== undefined && heading < prose
		? elements[ heading ]!.innerText.replace( /\s+/g, ' ' ).trim() : undefined;
	const remove = indexes.filter( index => {
		const element = elements[ index ]!;
		// A `display: contents` wrapper draws no box of its own; its children are judged one by one.
		if ( element.display === 'contents' && ! element.control && ! element.nonProse ) return false;
		if ( ! shown( index ) || index === controls.accept || index === controls.reject || ( title && index === heading ) || element.nonProse ) return true;
		if ( element.button ) return ! element.display.startsWith( 'inline' ) || ! proseCandidates.some( parent => consentContains( elements, parent, index ) );
		return element.anchor && ! element.display.startsWith( 'inline' );
	} );
	const pad = indexes.filter( index => BLOCK_DISPLAYS.has( elements[ index ]!.display ) );
	return {
		...( heading === undefined ? {} : { heading } ), ...( prose === undefined ? {} : { prose } ), proseCandidates,
		...( title ? { title } : {} ), remove, pad,
	};
}

/** Whether a computed style paints a box: a visible background, a drawn border, or a shadow. */
export function paintsConsentBox( paint: ConsentElementFacts['paint'] ): boolean {
	const channels = paint.backgroundColor.match( /[\d.]+/g ) ?? [];
	const alpha = paint.backgroundColor.startsWith( 'rgb(' ) && channels.length === 3
		? 1 : parseFloat( channels[ channels.length - 1 ] ?? '1' );
	return alpha > 0
		|| ( paint.borderStyle !== 'none' && paint.borderWidth.split( /\s+/ ).some( width => parseFloat( width ) > 0 ) )
		|| paint.boxShadow !== 'none';
}

/**
 * Measure the nearest painted element containing both prose and accept
 * control; transparent viewport wrappers are positioning, not the surface.
 * Without prose, or with nothing painted, the root is the surface.
 */
export function consentSurface( elements: readonly ConsentElementFacts[], prose: number | undefined, accept: number ): number {
	if ( prose === undefined ) return 0;
	// The elements holding both are the common ancestor's chain, root first.
	const chain: number[] = [];
	for ( let current = prose; current >= 0; current = elements[ current ]!.parent ) {
		if ( consentContains( elements, current, accept ) ) chain.unshift( current );
	}
	return chain.find( index => paintsConsentBox( elements[ index ]!.paint ) ) ?? 0;
}

/** The common content container: the accept control's nearest ancestor that also holds the prose. */
export function consentContent( elements: readonly ConsentElementFacts[], prose: number | undefined, accept: number ): number {
	let content = Math.max( 0, elements[ accept ]!.parent );
	while ( content !== 0 && prose !== undefined && ! consentContains( elements, content, prose ) ) content = Math.max( 0, elements[ content ]!.parent );
	return content;
}

/** What to measure once controls and prose are chosen. */
export function consentGeometryRequest( elements: readonly ConsentElementFacts[], controls: ConsentControls, prose: ConsentProse ): ConsentGeometryRequest {
	return {
		surface: consentSurface( elements, prose.prose, controls.accept ),
		accept: controls.accept,
		typography: prose.prose ?? 0,
		content: consentContent( elements, prose.prose, controls.accept ),
		prose: prose.prose ?? null,
		title: prose.title && prose.heading !== undefined ? prose.heading : null,
		policy: controls.policy ?? null,
		properties: CONSENT_GEOMETRY_PROPERTIES,
	};
}

const cssValues = ( values: Record< string, string > ) => Object.fromEntries(
	Object.entries( values ).filter( ( [ , value ] ) => value.trim() && value !== 'normal' ),
);
// Snap measured geometry to whole CSS pixels; stringifying -0 yields "0px".
const pixels = ( value: number ) => `${ Math.round( value ) }px`;
const roundedPadding = ( value: string ) => value.replace( /\d*\.?\d+px/g, length => pixels( parseFloat( length ) ) );
const drawsBorder = ( style: Record< string, string > ) =>
	style.borderStyle !== 'none' && style.borderWidth!.split( /\s+/ ).some( width => parseFloat( width ) > 0 );

/** Everything the banner's description is built from. */
export interface ConsentBannerInput {
	elements: readonly ConsentElementFacts[];
	controls: ConsentControls;
	prose: ConsentProse;
	/** Normalized prose text, non-empty. */
	text: string;
	geometry: ConsentGeometryFacts;
	viewportWidth: number | undefined;
	selector: string;
}

/** Build the portable consent banner from its chosen elements and measured geometry. */
export function consentBannerFromFacts( input: ConsentBannerInput ): ConsentBanner {
	const { elements, controls, prose, text, geometry, viewportWidth, selector } = input;
	const { surface, button, content, viewport, innerHeight } = geometry;
	const bounds = surface.box;
	const style = surface.style;
	const typography = geometry.typography;
	const label = ( index: number ) => consentLabel( elements[ index ]! );
	// A panel resting wholly in view is measured; a partly hidden one keeps
	// its computed inset, since a pending transform still displaces it.
	const settled = bounds.top >= -1 && bounds.bottom <= innerHeight + 1;
	const reachesBottom = bounds.bottom >= innerHeight * .9;
	// A panel taller than the viewport reaches both edges; the edge it overflows is not the one it is anchored to.
	const overflowsTop = reachesBottom && style.position === 'fixed' && parseFloat( style.top! ) < -1 && parseFloat( style.bottom! ) >= -1;
	const position = bounds.top <= innerHeight * .1 && ! overflowsTop ? 'top' as const : reachesBottom ? 'bottom' as const : 'center' as const;
	// Computed insets ignore slide-in transforms; geometry is only a fallback for auto.
	const buttonStyle = button.style;
	const buttonPresentation = cssValues( {
		border_radius: buttonStyle.borderRadius!, padding: roundedPadding( buttonStyle.padding! ),
		...( drawsBorder( buttonStyle )
			? { border_width: buttonStyle.borderWidth!, border_style: buttonStyle.borderStyle!, border_color: buttonStyle.borderColor! } : {} ),
		font_size: buttonStyle.fontSize!, font_family: buttonStyle.fontFamily!, line_height: buttonStyle.lineHeight!,
		font_weight: buttonStyle.fontWeight!, letter_spacing: buttonStyle.letterSpacing!,
		...( parseFloat( buttonStyle.minHeight! ) > 0 ? { min_height: pixels( parseFloat( buttonStyle.minHeight! ) ) } : {} ),
		...( /[1-9]/.test( buttonStyle.margin! ) ? { margin: roundedPadding( buttonStyle.margin! ) } : {} ),
	} );
	const contentStyle = content.style;
	const rowGap = contentStyle.rowGap === 'normal' ? '0px' : contentStyle.rowGap!;
	const columnGap = contentStyle.columnGap === 'normal' ? '0px' : contentStyle.columnGap!;
	const contentBounds = content.box;
	const controlBounds = button.box;
	const start = contentBounds.left + parseFloat( contentStyle.borderLeftWidth! ) + parseFloat( contentStyle.paddingLeft! );
	const end = contentBounds.right - parseFloat( contentStyle.borderRightWidth! ) - parseFloat( contentStyle.paddingRight! );
	const fromStart = Math.abs( controlBounds.left - start ) <= 2;
	const toEnd = Math.abs( controlBounds.right - end ) <= 2;
	const buttonAlign = fromStart && toEnd ? 'stretch' as const : fromStart ? 'start' as const : toEnd ? 'end' as const : undefined;
	const full = Math.abs( bounds.width - viewport ) <= 1;
	const startGap = bounds.left;
	const endGap = viewport - bounds.right;
	const inline = Math.abs( startGap - endGap ) <= 2 ? 'center' as const : startGap < endGap ? 'start' as const : 'end' as const;
	const titleStyle = geometry.title;
	// Only a fixed surface's computed inset is a viewport offset; measure others.
	const edgeOffset = position === 'center' ? {} : { edge_offset: pixels( position === 'bottom'
		? ( settled || style.position !== 'fixed' || style.bottom === 'auto' ? innerHeight - bounds.bottom : parseFloat( style.bottom! ) )
		: ( settled || style.position !== 'fixed' || style.top === 'auto' ? bounds.top : parseFloat( style.top! ) ) ) };
	const proseBounds = geometry.prose;
	const proseStacked = !! proseBounds && controlBounds.top >= proseBounds.bottom - 2;
	const direction = contentStyle.flexDirection === 'column' || proseStacked ? 'column' as const : 'row' as const;
	const policy = controls.policy;
	return {
		schema: CONSENT_BANNER_SCHEMA,
		text, ...( prose.title ? { title: prose.title } : {} ), accept_label: label( controls.accept ),
		...( controls.reject !== undefined ? { reject_label: label( controls.reject ) } : {} ),
		...( policy !== undefined ? { policy_link: { label: label( policy ), href: elements[ policy ]!.href! } } : {} ),
		position,
		presentation: {
			span: full ? 'full' : 'inset',
			gap: rowGap === columnGap ? rowGap : `${ rowGap } ${ columnGap }`,
			...edgeOffset,
			...cssValues( { padding: roundedPadding( style.padding! ), font_family: typography.fontFamily!, font_size: typography.fontSize!, line_height: typography.lineHeight!, text_margin: typography.margin! } ),
			...( style.boxShadow !== 'none' ? { box_shadow: style.boxShadow } : {} ),
			...( titleStyle ? { title: cssValues( { font_size: titleStyle.fontSize!, line_height: titleStyle.lineHeight!, font_weight: titleStyle.fontWeight!, margin: roundedPadding( titleStyle.margin! ), padding: roundedPadding( titleStyle.padding! ) } ) } : {} ),
			layout: [ { min_width: viewportWidth, max_width: viewportWidth, direction,
				...cssValues( { align_items: contentStyle.alignItems!, text_margin: typography.margin! } ),
				...( buttonAlign ? { button_align: buttonAlign } : {} ),
				...edgeOffset,
				...( /[1-9]/.test( style.borderRadius! ) ? { border_radius: roundedPadding( style.borderRadius! ) } : {} ),
				...( full ? { span: 'full' as const } : { span: 'inset' as const, inline, width: Math.round( bounds.width ),
					// A centred panel records its (equal) side gap: a fluid panel keeps it once the merge drops its width.
					inline_offset: Math.max( 0, Math.round( inline === 'center' ? ( startGap + endGap ) / 2 : inline === 'start' ? startGap : endGap ) ) } ),
			} ],
			...( Object.keys( buttonPresentation ).length ? { button: buttonPresentation } : {} ),
		},
		colors: { background: style.backgroundColor!, text: typography.color!, button_background: buttonStyle.backgroundColor!, button_text: buttonStyle.color!,
			...( geometry.link !== null ? { link: geometry.link } : {} ),
		},
		source_selector: selector,
	};
}
