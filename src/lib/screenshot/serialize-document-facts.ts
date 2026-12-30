// src/lib/screenshot/serialize-document-facts.ts
//
// The in-page document serialization. `capturePageHtml` creates one probe with
// `page.evaluateHandle( createSerializeDocumentProbe, … )`, extends it with
// `probe.evaluate( installSerializeTrials, … )` and
// `probe.evaluate( installSerializeSnapshot, … )`, and then serializes with
// `probe.evaluate( serializeDocument, … )`. Each function is serialized into the
// page, so it stays self-contained: no imported values or outer bindings. The
// decisions (`serialize-document-decisions.ts`) and the document helpers reach
// the page as source text and are rehydrated on the probe. Creating and
// extending the probe only defines functions; it neither reads nor writes the
// document.
//
// `serializeDocument` is one required in-page task. The installed source
// cleanup sweeps first, because the settle and media waits before it give the
// source time to mount a widget, and no source script may run between that
// sweep and serialization. Entrance poses are stamped in the same task, under
// the motion hold, because an autoplaying slide can rotate out of a pose read
// any earlier. Runtime class additions are also read before these trial writes.
// The snapshot keeps the original classes of scroll-relocated chrome once
// the source has restored its parent; the live classes are left alone.
// The trial writes (dropped runtime hooks, loaded image sources,
// rendered ratios, lazy backgrounds, text boundaries, paragraph repair) are
// visible to the source only inside this task and are restored before it
// ends, so their decisions run in-page between a read and its write rather
// than in Node between evaluates.
//

import type { SerializeDocumentDecisions } from './serialize-document-decisions.js';
import type { assignNodeIds, BoxTreeObservation, observeBoxTree } from './box-tree.js';
import type { observeRuleMatches } from './rule-match-facts.js';
import type { selectorMatchPlan } from './rule-match-decisions.js';
import type { ProfileDiagnostic } from './manifest-queue.js';
import type { observeNativeControlState } from '../native-control-state.js';
import type { cleanPortableScaffolding } from './portable-scaffolding.js';
import type { portStaticShadowContent } from './shadow-content.js';
import type { isGoogleMapHost, portRenderedGoogleMaps } from './rendered-google-maps.js';
import type { normalizeRetainedDocument } from './retained-document.js';
import type { observeRuntimeStateClasses } from './initial-document.js';

/** Source text of the document helpers the snapshot pass runs. */
export interface SerializeDocumentSources {
	decisions: Record< keyof SerializeDocumentDecisions, string >;
	parseSrcset: string;
	isSrcsetShaped: string;
	assignNodeIds: string;
	observeNativeControlState: string;
	portRenderedGoogleMaps: string;
	isGoogleMapHost: string;
	cleanPortableScaffolding: string;
	portStaticShadowContent: string;
	normalizeRetainedDocument: string;
	observeRuntimeStateClasses: string;
	observeBoxTree: string;
	observeRuleMatches: string;
	selectorMatchPlan: string;
}

/** Attribute names and options the serialization pass writes or reads. */
export interface SerializeDocumentOptions {
	captureBoxes: boolean;
	boxTreeProperties: readonly string[];
	ruleMatchBudget: { rules: number; ms: number };
	nodeIdAttribute: string;
	controlAttribute: string;
	initialScrollClassAttribute: string;
	runtimeStateClassesAttribute: string;
	currentSourceAttribute: string;
	/** The durable URL of a `blob:` image's stored bytes (session-images.ts). */
	sessionImageAttribute: string;
	iframeEvidenceAttributes: { src: string; width: string; height: string };
	/** The server-delivered document, or '' when unavailable. */
	serverHtml: string;
}

/** A restore for one trial write, run before the serializing task ends. */
type Restore = () => void;

/** The live serialization probe, the receiver of every installer and of `serializeDocument`. */
export interface SerializeDocumentProbe {
	decide: SerializeDocumentDecisions;
	/** Rehydrates one helper from its source text. */
	helper< T >( source: string ): T;
	sources: Omit< SerializeDocumentSources, 'decisions' >;
	box( node: Element | null ): string;
	durable( value: string | null | undefined ): string;
	srcsetShaped( value: string ): boolean;
	srcsetCandidates( value: string ): Array< { url: string } >;
	firstUrl( srcset: string ): string;
	detachRuntimeHooks?(): Restore;
	omitRuntimeOverlays?( serverHtml: string ): { omitted: string[]; restore: Restore };
	adoptRevealingClasses?( element: HTMLElement, peerClasses: string[] ): void;
	writeImageEvidence?( currentSourceAttribute: string ): { restoreSources: Restore; restoreRatios: Restore };
	revealLazyBackgrounds?(): Restore;
	insertTextBoundaries?(): Restore;
	repairParagraphDescendants?(): Restore;
	portSnapshot?( snapshot: HTMLElement, options: SerializeDocumentOptions, runtimeClasses: WeakMap<Element, string> ): ProfileDiagnostic[];
}

/** What one serialization returns to Node. */
export interface SerializedDocumentFacts {
	html: string;
	boxNodes: BoxTreeObservation | undefined;
	findings: ProfileDiagnostic[];
	omittedOverlays: string[];
	omittedStyles: Array< { bytes: number; rules: number } >;
}

/** Creates the probe: rehydrated decisions and the shared readers. Reads nothing. */
export function createSerializeDocumentProbe( { decisions, ...sources }: SerializeDocumentSources ): SerializeDocumentProbe {
	const helper = < T, >( source: string ): T => new Function( 'return (' + source + ')' )() as T;
	const decide = Object.fromEntries(
		Object.entries( decisions ).map( ( [ name, source ] ) => [ name, helper( source ) ] )
	) as unknown as SerializeDocumentDecisions;
	const srcsetShaped = helper< ( value: string ) => boolean >( sources.isSrcsetShaped );
	const srcsetCandidates = helper< ( value: string ) => Array< { url: string } > >( sources.parseSrcset );
	const durable = ( value: string | null | undefined ) => decide.durableImageUrl( value, document.baseURI, srcsetShaped );
	return {
		decide,
		helper,
		sources,
		box: ( node ) => {
			const bounds = node?.getBoundingClientRect();
			return bounds ? `${ bounds.x },${ bounds.y },${ bounds.width },${ bounds.height }` : '';
		},
		durable,
		srcsetShaped,
		srcsetCandidates,
		firstUrl: ( srcset ) => decide.firstDurableUrl( srcsetCandidates( srcset ).map( ( candidate ) => candidate.url ), durable ),
	};
}

/**
 * Installs the trial writes that make the serialized markup carry what this
 * viewport rendered. Each returns the restore that puts the live page back.
 */
export function installSerializeTrials( probe: SerializeDocumentProbe ): void {
	const { decide } = probe;
	// An empty custom element whose defining script the portable copy never
	// runs is kept only if it paints, or taking it out moves its parent or next
	// sibling. Otherwise it is an empty runtime hook and stays out.
	probe.detachRuntimeHooks = () => {
		const detached: Array< { element: Element; parent: Node; next: Node | null } > = [];
		for ( const element of Array.from( document.body?.querySelectorAll( '*' ) ?? [] ) ) {
			const facts = { namespaceURI: element.namespaceURI, localName: element.localName, hasShadowRoot: Boolean( element.shadowRoot ), childElementCount: element.childElementCount, text: element.textContent ?? '', hasParent: Boolean( element.parentElement ) };
			if ( ! decide.isRuntimeHookCandidate( facts ) ) continue;
			// Paint is read only for a candidate; one that paints is never removed.
			if ( decide.paintsBox( getComputedStyle( element ) ) ) continue;
			const parent = element.parentElement!;
			const next = element.nextSibling;
			const sibling = element.nextElementSibling;
			const before = probe.box( parent ) + probe.box( sibling );
			element.remove();
			if ( decide.dropsRuntimeHook( { paints: false, before, after: probe.box( parent ) + probe.box( sibling ) } ) ) detached.push( { element, parent, next } );
			else parent.insertBefore( element, next );
		}
		return () => { for ( const { element, parent, next } of detached.reverse() ) parent.insertBefore( element, next ); };
	};
	// A script can append a closed overlay shell (a lightbox or modal
	// container) to <body> at startup. One the server document never
	// declared, and that CSS hides entirely now, is runtime chrome rather than
	// page content: leave it out of the copy, then restore it so later
	// probes still see the live page. Without the server document, keep it.
	// A node a script moved here from elsewhere in the page is content too: keep it.
	// Only a container is an overlay shell: a childless hidden node (a stats
	// pixel, an inert placeholder) is left to source cleanup's own policy.
	probe.omitRuntimeOverlays = ( serverHtml ) => {
		const omitted: string[] = [];
		const detached: Array< { element: Element; next: Node | null } > = [];
		if ( serverHtml && document.body ) {
			const key = ( element: Element ) => `${ element.localName }#${ element.id }`;
			const declared = new Set( Array.from( new DOMParser().parseFromString( serverHtml, 'text/html' ).body.children, key ) );
			const strayed = ( window as typeof window & { __dlaEntrances?: { strayed?: Element[] } } ).__dlaEntrances?.strayed ?? [];
			const shown = ( element: Element ) => element.checkVisibility( { checkOpacity: true, checkVisibilityCSS: true } );
			for ( const element of Array.from( document.body.children ) ) {
				if ( element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || /^(?:script|style|link|meta|template|noscript)$/.test( element.localName ) ) continue;
				if ( !element.firstElementChild || declared.has( key( element ) ) || strayed.includes( element ) || shown( element ) || Array.from( element.querySelectorAll( '*' ) ).some( shown ) ) continue;
				detached.push( { element, next: element.nextSibling } );
				omitted.push( key( element ) );
				element.remove();
			}
		}
		return { omitted, restore: () => { for ( const { element, next } of detached.reverse() ) document.body.insertBefore( element, next ); } };
	};
	// Adopt only those loaded-peer tokens that measurably reveal this element
	// without changing its box, whichever stylesheet holds the reveal rule.
	probe.adoptRevealingClasses = ( element, peerClasses ) => {
		const before = decide.revealBoxSignature( getComputedStyle( element ) );
		// Measure end states: a reveal transition would still read its start value.
		const inline = element.style.cssText;
		element.style.setProperty( 'transition', 'none', 'important' );
		for ( const token of peerClasses.filter( ( candidate ) => ! element.classList.contains( candidate ) ) ) {
			element.classList.add( token );
			const style = getComputedStyle( element );
			if ( decide.isHiddenStyle( style ) || decide.revealBoxSignature( style ) !== before ) element.classList.remove( token );
		}
		element.style.cssText = inline;
	};
	// A lazy loader leaves the 1x1 GIF, or a density list, in the src attribute
	// while the loaded file is currentSrc (or a data-* / source srcset). An
	// art-directed <picture> records which candidate this viewport rendered, in
	// its authored spelling. An authored auto ratio is frozen to the rendered
	// box so a localized image with different intrinsic dimensions won't resize it.
	probe.writeImageEvidence = ( currentSourceAttribute ) => {
		const restoredImages: Array< { image: HTMLImageElement; previous: string | null; classes: string | null; style: string | null } > = [];
		const currentSourceImages: Array< { image: HTMLImageElement; previous: string | null } > = [];
		const restoredAspectRatios: Array< { image: HTMLImageElement; previous: string; priority: string } > = [];
		// Read before any source is rewritten: a loader that only writes srcset
		// leaves its placeholder in src, so a loaded image can be rewritten too.
		const loaded = Array.from( document.querySelectorAll( 'img' ) )
			.filter( ( image ) => image.classList.length > 0 && image.complete && image.naturalWidth > 1 && ! decide.isHiddenStyle( getComputedStyle( image ) ) )
			.map( ( image ) => Array.from( image.classList ) );
		for ( const image of document.querySelectorAll( 'img' ) ) {
			const picture = image.closest( 'picture' );
			const renderedSource = picture?.querySelector( 'source' ) ? probe.durable( image.currentSrc ) : '';
			if ( renderedSource || image.hasAttribute( currentSourceAttribute ) ) {
				currentSourceImages.push( { image, previous: image.getAttribute( currentSourceAttribute ) } );
				image.removeAttribute( currentSourceAttribute );
			}
			if ( renderedSource ) {
				const authored = [
					image.getAttribute( 'src' ) ?? '',
					...probe.srcsetCandidates( image.getAttribute( 'srcset' ) ?? '' ).map( ( candidate ) => candidate.url ),
					...Array.from( picture!.querySelectorAll( 'source[srcset]' ) ).flatMap( ( source ) =>
						probe.srcsetCandidates( source.getAttribute( 'srcset' ) ?? '' ).map( ( candidate ) => candidate.url ) ),
				];
				image.setAttribute( currentSourceAttribute, decide.renderedSourceSpelling( authored, renderedSource, probe.durable ) );
			}
			const rendered = image.getBoundingClientRect();
			const ratio = decide.imageAspectRatio( { aspectRatio: getComputedStyle( image ).aspectRatio, widthAttribute: image.getAttribute( 'width' ), heightAttribute: image.getAttribute( 'height' ), renderedWidth: rendered.width, renderedHeight: rendered.height } );
			if ( ratio !== null ) {
				restoredAspectRatios.push( { image, previous: image.style.getPropertyValue( 'aspect-ratio' ), priority: image.style.getPropertyPriority( 'aspect-ratio' ) } );
				image.style.setProperty( 'aspect-ratio', ratio );
			}
			const attribute = image.getAttribute( 'src' ) ?? '';
			const shaped = probe.srcsetShaped( attribute );
			if ( ! decide.isLazySrcAttribute( attribute, shaped ) ) continue;
			const next = decide.lazyImageSource( {
				attribute, shaped, currentSrc: image.currentSrc,
				dataSources: [ 'data-src', 'data-lazy-src', 'data-original', 'data-image' ].map( ( name ) => image.getAttribute( name ) ),
				srcset: image.getAttribute( 'srcset' ), dataSrcset: image.getAttribute( 'data-srcset' ),
				pictureSrcset: image.closest( 'picture' )?.querySelector( 'source[srcset]' )?.getAttribute( 'srcset' ) ?? null,
			}, probe.durable, probe.firstUrl );
			if ( ! next ) continue;
			restoredImages.push( { image, previous: image.getAttribute( 'src' ), classes: image.getAttribute( 'class' ), style: image.getAttribute( 'style' ) } );
			image.setAttribute( 'src', next );
		}
		// The loader also fades an image in once its file arrives. The copy already
		// holds the file, so a waiting image takes the class of a loaded peer that
		// carries every class it has.
		for ( const { image } of restoredImages ) {
			if ( image.classList.length === 0 || ! decide.isHiddenStyle( getComputedStyle( image ) ) ) continue;
			const peer = loaded.find( ( classes ) => Array.from( image.classList ).every( ( token ) => classes.includes( token ) ) );
			if ( peer ) probe.adoptRevealingClasses!( image, peer );
		}
		return {
			restoreSources: () => {
				for ( const { image, previous } of currentSourceImages ) {
					if ( previous === null ) image.removeAttribute( currentSourceAttribute );
					else image.setAttribute( currentSourceAttribute, previous );
				}
				for ( const { image, previous, classes, style } of restoredImages.reverse() ) {
					for ( const [ name, value ] of [ [ 'src', previous ], [ 'class', classes ], [ 'style', style ] ] as const ) {
						if ( value === null ) image.removeAttribute( name );
						else if ( image.getAttribute( name ) !== value ) image.setAttribute( name, value );
					}
				}
			},
			restoreRatios: () => {
				for ( const { image, previous, priority } of restoredAspectRatios.reverse() ) {
					if ( previous === '' ) image.style.removeProperty( 'aspect-ratio' );
					else image.style.setProperty( 'aspect-ratio', previous, priority );
				}
			},
		};
	};
}

/**
 * Installs the lazy-background reveal and the parser-stability writes the
 * snapshot needs, and the snapshot port itself.
 */
export function installSerializeSnapshot( probe: SerializeDocumentProbe ): void {
	const { decide } = probe;
	// Lazy background loaders (vanilla-lazyload, lazysizes) keep the real image
	// in data-bg and paint it only once the element enters the viewport.
	probe.revealLazyBackgrounds = () => {
		const restored: Array< { element: HTMLElement; previous: string | null; classes: string | null; status: string | null } > = [];
		const backgrounds = Array.from( document.body?.querySelectorAll< HTMLElement >( '[data-bg]' ) ?? [] );
		// Snapshot loaded peers before restoring anything: a synthesized state must
		// never become evidence for another element's loader contract.
		const loaded = backgrounds.filter( ( element ) => decide.isLoadedBackground( element.getAttribute( 'data-ll-status' ), getComputedStyle( element ).backgroundImage ) )
			.map( ( element ) => ( { classes: Array.from( element.classList ), status: element.getAttribute( 'data-ll-status' )! } ) );
		for ( const element of backgrounds ) {
			const next = decide.lazyBackgroundUrl( element.getAttribute( 'data-bg' ), getComputedStyle( element ).backgroundImage, probe.durable );
			if ( ! next ) continue;
			restored.push( { element, previous: element.getAttribute( 'style' ), classes: element.getAttribute( 'class' ), status: element.getAttribute( 'data-ll-status' ) } );
			element.style.setProperty( 'background-image', `url("${ next.replace( /"/g, '%22' ) }")` );
			if ( ! decide.isHiddenStyle( getComputedStyle( element ) ) ) continue;
			const peer = loaded.find( ( candidate ) => candidate.classes.some( ( token ) => element.classList.contains( token ) ) );
			if ( ! peer ) continue;
			probe.adoptRevealingClasses!( element, peer.classes );
			if ( element.getAttribute( 'class' ) !== restored[ restored.length - 1 ].classes ) element.setAttribute( 'data-ll-status', peer.status );
		}
		return () => {
			for ( const { element, previous, classes, status } of restored.reverse() ) {
				for ( const [ name, value ] of [ [ 'style', previous ], [ 'class', classes ], [ 'data-ll-status', status ] ] as const ) {
					if ( value === null ) element.removeAttribute( name );
					else element.setAttribute( name, value );
				}
			}
		};
	};
	// outerHTML concatenates adjacent Text nodes; re-parsing coalesces shaping
	// runs. Empty comments preserve those parser boundaries.
	probe.insertTextBoundaries = () => {
		const boundaries: Comment[] = [];
		for ( const element of document.querySelectorAll( '*' ) ) {
			if ( decide.isRawTextElement( element.localName ) ) continue;
			for ( const node of Array.from( element.childNodes ) ) {
				if ( node.nodeType !== Node.TEXT_NODE || node.nextSibling?.nodeType !== Node.TEXT_NODE ) continue;
				const boundary = document.createComment( '' );
				element.insertBefore( boundary, node.nextSibling );
				boundaries.push( boundary );
			}
		}
		return () => { for ( const boundary of boundaries ) boundary.remove(); };
	};
	// Scripts can build flow content inside <p>, but the HTML parser closes the
	// paragraph at these tags. Use parser-stable spans, keeping attributes,
	// child identities and the observed display.
	probe.repairParagraphDescendants = () => {
		const candidates = Array.from( document.querySelectorAll( 'p *' ) )
			.filter( ( element ) => decide.closesParagraph( element.namespaceURI, element.localName ) )
			.map( ( element ) => ( { element, display: getComputedStyle( element ).display } ) );
		const replacements: Array< { element: Element; span: HTMLSpanElement } > = [];
		for ( const { element, display } of candidates ) {
			const span = document.createElement( 'span' );
			for ( const attribute of Array.from( element.attributes ) ) span.setAttribute( attribute.name, attribute.value );
			span.append( ...Array.from( element.childNodes ) );
			element.replaceWith( span );
			if ( getComputedStyle( span ).display !== display ) span.style.setProperty( 'display', display, 'important' );
			replacements.push( { element, span } );
		}
		return () => {
			for ( const { element, span } of replacements.reverse() ) {
				element.append( ...Array.from( span.childNodes ) );
				span.replaceWith( element );
			}
		};
	};
	probe.portSnapshot = ( snapshot, options, runtimeClasses ) => {
		const { sources } = probe;
		const root = document.documentElement;
		const rootClasses = runtimeClasses.get( root );
		if ( rootClasses ) snapshot.setAttribute( options.runtimeStateClassesAttribute, rootClasses );
		const entrances = ( window as typeof window & { __dlaEntrances?: { restoredScrollClasses?( element: Element ): string | null | undefined } } ).__dlaEntrances;
		const saved = snapshot.querySelectorAll( '*' );
		root.querySelectorAll( '*' ).forEach( ( node, index ) => {
			const copy = saved[ index ]!;
			const classes = runtimeClasses.get( node );
			if ( classes ) copy.setAttribute( options.runtimeStateClassesAttribute, classes );
			const restored = entrances?.restoredScrollClasses?.( node );
			if ( restored !== undefined && ! copy.hasAttribute( options.initialScrollClassAttribute ) ) {
				copy.setAttribute( options.initialScrollClassAttribute, JSON.stringify( restored ) );
			}
		} );
		// A paged slider's pixel offset holds only at the capture width.
		const paged = new Map< Element, Array< { copy: HTMLElement; transform: string; width: number } > >();
		root.querySelectorAll( '*' ).forEach( ( node, index ) => {
			if ( ! ( node instanceof HTMLElement ) || ! node.parentElement || ! /^translate/i.test( node.style.transform ) ) return;
			const width = node.getBoundingClientRect().width;
			const slides = paged.get( node.parentElement ) ?? [];
			// A scaled or rotated box no longer measures the slide's own width.
			slides.push( { copy: saved[ index ] as HTMLElement, transform: node.style.transform, width: Math.abs( width - node.offsetWidth ) < 1 ? width : 0 } );
			paged.set( node.parentElement, slides );
		} );
		for ( const slides of paged.values() ) {
			decide.slidePageOffsets( slides ).forEach( ( offset, index ) => {
				const { style } = slides[ index ]!.copy;
				if ( offset ) style.setProperty( 'transform', offset, style.getPropertyPriority( 'transform' ) );
			} );
		}
		// Keep authored reset defaults in markup and observed properties in a
		// typed inert contract. Neither fact may be substituted for the other.
		const observeControl = probe.helper< typeof observeNativeControlState >( sources.observeNativeControlState );
		const copies = snapshot.querySelectorAll( 'input, textarea, select' );
		document.documentElement.querySelectorAll( 'input, textarea, select' ).forEach( ( control, index ) => {
			const state = observeControl( control );
			if ( state ) copies[ index ]!.setAttribute( options.controlAttribute, JSON.stringify( state ) );
			else copies[ index ]!.removeAttribute( options.controlAttribute );
		} );
		const flattenShadow = probe.helper< typeof portStaticShadowContent >( sources.portStaticShadowContent )( document, snapshot );
		const findings = probe.helper< typeof cleanPortableScaffolding >( sources.cleanPortableScaffolding )( document, snapshot );
		probe.helper< typeof portRenderedGoogleMaps >( sources.portRenderedGoogleMaps )(
			document, snapshot, options.iframeEvidenceAttributes, probe.helper< typeof isGoogleMapHost >( sources.isGoogleMapHost ) );
		flattenShadow();
		for ( const node of snapshot.querySelectorAll( `[${ options.initialScrollClassAttribute }]` ) ) {
			const classes = JSON.parse( node.getAttribute( options.initialScrollClassAttribute )! ) as string | null;
			if ( classes === null ) node.removeAttribute( 'class' );
			else node.setAttribute( 'class', classes );
			node.removeAttribute( options.initialScrollClassAttribute );
			// Scroll-state tokens the restore removed are no runtime state of this copy.
			const kept = ( node.getAttribute( options.runtimeStateClassesAttribute ) ?? '' ).split( ' ' ).filter( token => token && node.classList.contains( token ) );
			if ( kept.length ) node.setAttribute( options.runtimeStateClassesAttribute, kept.join( ' ' ) );
			else node.removeAttribute( options.runtimeStateClassesAttribute );
		}
		// A `blob:` image's bytes were stored before serialization; the copy
		// references that file, never the session-only object URL.
		for ( const image of snapshot.querySelectorAll( `img[${ options.sessionImageAttribute }]` ) ) {
			image.setAttribute( 'src', image.getAttribute( options.sessionImageAttribute )! );
			image.removeAttribute( options.sessionImageAttribute );
		}
		// WordPress renders in standards mode; Blocks Engine restates the quirks of a source marked here.
		if ( document.compatMode === 'BackCompat' ) snapshot.setAttribute( 'data-blocks-engine-capture-compat-mode', 'BackCompat' );
		// Source cleanup hides a match the runtime re-rendered after its removal.
		// Leave it out. This runs last: the walks above pair nodes by position.
		for ( const hidden of snapshot.querySelectorAll( '[data-blocks-engine-capture-cleanup-hidden]' ) ) hidden.remove();
		// DOM insertion permits flow elements in <head>; the parser does not.
		probe.helper< typeof normalizeRetainedDocument >( sources.normalizeRetainedDocument )( snapshot );
		return findings;
	};
}

/**
 * The serializing task: sweep, stamp entrances, run the trial writes, clone
 * and port the snapshot, observe its box tree, and restore the live page.
 */
export async function serializeDocument( probe: SerializeDocumentProbe, options: SerializeDocumentOptions ): Promise< SerializedDocumentFacts > {
	( window as unknown as { __dlaCleanup?: { sweep: () => void } } ).__dlaCleanup?.sweep();
	// Entrance poses are read in the serializing task, under the motion hold:
	// read any earlier, an autoplaying slide can rotate out of the pose it
	// is stamped with before the document is serialized.
	const entrances = ( window as typeof window & { __dlaEntrances?: { stamp(): void; withoutCutShortMarks?(): () => void } } ).__dlaEntrances;
	entrances?.stamp();
	// Independent computed-style sentinels from the styled baseline, before
	// any serialization-only DOM trials. Never validate evidence against itself.
	const sentinelProperties = [ 'position', 'display', 'font-family', 'margin-top' ];
	const sentinels = options.captureBoxes ? [ document.body, document.querySelector( 'header,[role="banner"]' ) ].filter( ( node ): node is HTMLElement => node instanceof HTMLElement ).map( element => ( {
		element, styles: sentinelProperties.map( property => getComputedStyle( element ).getPropertyValue( property ) ),
	} ) ) : [];
	const runtimeClasses = probe.helper< typeof observeRuntimeStateClasses >( probe.sources.observeRuntimeStateClasses )();
	const restoreHooks = probe.detachRuntimeHooks!();
	const overlays = probe.omitRuntimeOverlays!( options.serverHtml );
	const images = probe.writeImageEvidence!( options.currentSourceAttribute );
	const restoreBackgrounds = probe.revealLazyBackgrounds!();
	const restoreBoundaries = probe.insertTextBoundaries!();
	// The settle and media waits before this task let the source runtime insert
	// or clone nodes after the caller's stamp. Identity is completed here, in the
	// same task as the snapshot, so the saved bytes and the box-tree observation
	// describe one fully stamped tree (#1924).
	if ( options.captureBoxes ) probe.helper< typeof assignNodeIds >( probe.sources.assignNodeIds )( document, options.nodeIdAttribute );
	const restoreParagraphs = probe.repairParagraphDescendants!();
	const restoreCutShortMarks = entrances?.withoutCutShortMarks?.();
	try {
		const snapshot = document.documentElement.cloneNode( true ) as HTMLElement;
		const findings = probe.portSnapshot!( snapshot, options, runtimeClasses );
		const observe = probe.helper< typeof observeBoxTree >( probe.sources.observeBoxTree );
		const matchRules = probe.helper< typeof observeRuleMatches >( probe.sources.observeRuleMatches );
		const plan = probe.helper< typeof selectorMatchPlan >( probe.sources.selectorMatchPlan );
		const checkedObservation = (): BoxTreeObservation => {
			const observed = observe( snapshot, options.boxTreeProperties, options.nodeIdAttribute,
				ids => matchRules( options.nodeIdAttribute, ids, plan, options.ruleMatchBudget ) );
			if ( 'mismatch' in observed ) return observed;
			for ( const { element, styles } of sentinels ) {
				const id = element.getAttribute( options.nodeIdAttribute )!;
				const changed = probe.decide.sentinelMismatch( sentinelProperties, styles, observed.nodes[ id ]?.viewports.capture.used_styles );
				if ( changed ) return { mismatch: { kind: 'stylesheet', id, path: element.localName, detail: `computed-style sentinel mismatch: ${ changed }` } };
			}
			return observed;
		};
		let boxNodes = options.captureBoxes ? checkedObservation() : undefined;
		if ( boxNodes && 'mismatch' in boxNodes && boxNodes.mismatch.kind === 'stylesheet' ) {
			// One bounded re-observation lets a reinserted link finish applying,
			// without enabling alternate sets or changing authored sheet state.
			await new Promise( resolve => setTimeout( resolve, 250 ) );
			boxNodes = checkedObservation();
		}
		// Carry only the line geometry responsive text assembly needs. The
		// box-tree already observed these metrics at this capture width.
		if ( boxNodes && 'nodes' in boxNodes ) {
			for ( const saved of snapshot.querySelectorAll( `[${ options.nodeIdAttribute }]` ) ) {
				if ( saved.children.length || ! /(?:…|\.{3})\s*$/.test( saved.textContent ?? '' ) ) continue;
				const observed = boxNodes.nodes[ saved.getAttribute( options.nodeIdAttribute )! ]?.viewports.capture;
				if ( ! observed ) continue;
				const styles = observed.used_styles;
				const inset = [ 'padding-top', 'padding-bottom', 'border-top', 'border-bottom' ]
					.reduce( ( sum, name ) => sum + ( parseFloat( styles[ name ] ) || 0 ), 0 );
				const height = observed.border_box.height - inset;
				const lineHeight = parseFloat( styles[ 'line-height' ] );
				if ( height > 0 && lineHeight > 0 ) saved.setAttribute( 'data-blocks-engine-capture-text-lines', JSON.stringify( [ height, lineHeight ] ) );
			}
		}
		// A quirks-mode source keeps its layout rules only in a document without a doctype.
		const doctype = document.compatMode === 'BackCompat' ? '' : '<!DOCTYPE html>';
		return { html: `${ doctype }${ snapshot.outerHTML }`, boxNodes, findings, omittedOverlays: overlays.omitted, omittedStyles: ( window as typeof window & { __dlaOmittedRuntimeStyles?: Array<{ bytes: number; rules: number }> } ).__dlaOmittedRuntimeStyles ?? [] };
	} finally {
		restoreCutShortMarks?.();
		restoreParagraphs();
		restoreBoundaries();
		images.restoreSources();
		restoreBackgrounds();
		images.restoreRatios();
		overlays.restore();
		restoreHooks();
	}
}
