import * as cheerio from 'cheerio';
import { ownDocument, readDocument } from './parsed-documents.js';
import type { Element } from 'domhandler';
import postcss, { type Container, type Rule } from 'postcss';
import selectorParser from 'postcss-selector-parser';
import { CssProjectionMemo, cssIdentifier, parseCss, parseSelectorList, projectStylesheet, scopeCss, type UnparseableStylesheetSink } from './css-scope.js';
import { reconcileDeviceDocuments, deviceIslandCss, RESPONSIVE_FRAGMENT, type DeviceReconciliationEvidence, type LinkedStylesheetReader } from './device-reconciliation.js';
import { IntegrityError } from './failure-class.js';
import { RESPONSIVE_FRAGMENT_RUNTIME } from './responsive-assembly.js';
import { stylesheetCommutation } from './stylesheet-commutation.js';

/** Platform-owned, ordered request-identity rules. No viewport/capability inference. */
export interface DeviceDocumentSelection {
	kind: 'device';
	id: string;
	rules: Array<{ userAgent: string; flags?: string; document: string }>;
	defaultDocument: string;
	/** All declared identities, including ones this run has not captured. */
	documents: string[];
	/** Public provenance and the bounded classifier coverage the adapter claims. */
	evidence: string;
}

export type DocumentSelection = DeviceDocumentSelection | {
	kind: 'width';
	/** An observed same-profile transition, not a geometry or stylesheet width. */
	switchWidth: number;
	evidence: string;
};

export function validateDeviceSelection( selection: DeviceDocumentSelection ): void {
	if ( ! selection.id || ! selection.evidence || new Set( selection.documents ).size !== selection.documents.length ||
		! selection.documents.length || selection.documents.some( key => ! /^[a-z][a-z0-9-]*$/.test( key ) ) ||
		! selection.documents.includes( selection.defaultDocument ) ) throw new IntegrityError( 'Invalid device document selection' );
	for ( const rule of selection.rules ) {
		if ( ! selection.documents.includes( rule.document ) || ! /^[im]*$/.test( rule.flags ?? '' ) ) throw new IntegrityError( 'Invalid device document rule' );
		new RegExp( rule.userAgent, rule.flags );
	}
}

/** Shares the portable evaluator's semantics with adapter verification. */
export function selectedDocument( selection: DeviceDocumentSelection, userAgent: string ): string {
	validateDeviceSelection( selection );
	return selection.rules.find( rule => new RegExp( rule.userAgent, rule.flags ).test( userAgent ) )?.document ?? selection.defaultDocument;
}

export interface DeviceAssembly {
	html: string;
	selection: DeviceDocumentSelection;
	viewports: Record<string, Record<string, string>>;
	roots: Record<string, { html: Record<string, string>; body: Record<string, string> }>;
	evidence?: DeviceReconciliationEvidence;
}

/** display:contents wrappers cannot carry the real body margin or viewport overflow.
 * Keep authored root-only rules on the real roots, under the same device gate.
 */
const rootCssMemo = new CssProjectionMemo();

function rootCss( css: string, bodyClasses: readonly string[] ): string {
	return rootCssMemo.run( css, bodyClasses, () => rootCssUncached( css, bodyClasses ) );
}

function rootCssUncached( css: string, bodyClasses: readonly string[] ): string {
	const root = parseCss( css );
	root.walkAtRules( rule => { if ( ! [ 'media', 'supports', 'layer', 'container' ].includes( rule.name ) ) rule.remove(); } );
	root.walkRules( rule => {
		// Every kept selector names a root element or, unescaped, a source body class.
		const text = rule.selector;
		if ( ! /html|body|:root|\\/.test( text ) && ! bodyClasses.some( name => text.includes( name ) ) ) { rule.remove(); return; }
		let invalid = false;
		const selectors = rule.selectors.flatMap( selector => {
			if ( /^(?:html|body|:root)(?![\w-])/.test( selector ) && ! /[>+~\s]/.test( selector ) ) return [ selector ];
			// Class-only body rules already match the scoped display:contents
			// wrapper, but its box cannot carry margins, padding or viewport paint.
			// Copy only the compound onto the real body, retaining specificity and
			// conditional/cascade order without making descendants into roots.
			// Only a class-only compound can qualify; skip parsing anything else.
			if ( ! bodyClasses.length || ! selector.startsWith( '.' ) ) return [];
			const parsed = parseSelectorList( selector );
			// Browsers drop a rule whose selector list is invalid.
			if ( ! parsed ) { invalid = true; return []; }
			const compound = parsed.first;
			return compound?.nodes.length && compound.nodes.every( node => node.type === 'class' ) &&
				compound.nodes.some( node => node.type === 'class' && bodyClasses.includes( node.value ) )
				? [ `:where(body)${ selector }` ] : [];
		} );
		if ( selectors.length && ! invalid ) rule.selectors = selectors; else rule.remove();
	} );
	// A condition left without rules says nothing; an empty layer still sets layer order.
	const dropEmpty = ( parent: Container ): void => void parent.each( node => {
		if ( node.type !== 'atrule' || ! node.nodes ) return;
		dropEmpty( node );
		if ( ! node.nodes.length && node.name !== 'layer' ) node.remove();
	} );
	dropEmpty( root );
	return root.toString();
}

/**
 * Learned geometry is written as one conditional block per element, property
 * and width range, so a page of fluid boxes repeats a few conditions thousands
 * of times. State each condition once and each element once inside it. The
 * ranges of one element's property never overlap, so their order is free.
 */
function joinWidthRules( css: string ): string {
	const conditions = new Map< string, Map< string, string[] > >();
	for ( const node of parseCss( css ).nodes ) {
		const rules = node.type === 'atrule' && node.name === 'media' ? node.nodes ?? [] : [ node ];
		if ( ! rules.every( ( rule ): rule is Rule => rule.type === 'rule' ) ) return css;
		const condition = node.type === 'atrule' ? node.params : '';
		const selectors = conditions.get( condition ) ?? new Map< string, string[] >();
		conditions.set( condition, selectors );
		for ( const rule of rules ) selectors.set( rule.selector, [ ...selectors.get( rule.selector ) ?? [], ...rule.nodes.map( String ) ] );
	}
	return [ ...conditions ].map( ( [ condition, selectors ] ) => {
		const rules = [ ...selectors ].map( ( [ selector, declarations ] ) => `${ selector }{${ declarations.join( ';' ) }}` ).join( '\n' );
		return condition ? `@media ${ condition }{${ rules }}` : rules;
	} ).join( '\n' );
}

/** Preserve each document's cascade and body flags, sharing only proven identities. */
export function assembleDeviceDocuments( documents: Record<string, string>, selection: DeviceDocumentSelection, onUnparseable?: UnparseableStylesheetSink, readLinkedStylesheet?: LinkedStylesheetReader ): DeviceAssembly {
	validateDeviceSelection( selection );
	const base = documents[ selection.defaultDocument ];
	if ( ! base ) throw new Error( 'Default device document was not captured' );
	const reconciliation = reconcileDeviceDocuments( documents, selection, readLinkedStylesheet );
	const wrapperKey = ( key: string ) => reconciliation.reconciled.has( key ) ? selection.defaultDocument : key;
	const $ = ownDocument( base );
	$( 'style,link[rel~="stylesheet"],meta[name="viewport"],script:not([type="application/ld+json"])' ).remove();
	$( 'html' ).removeAttr( 'style' ).removeAttr( 'class' );
	$( 'body' ).empty().removeAttr( 'class' ).removeAttr( 'style' );
	const head = $( 'head' );
	const viewports: DeviceAssembly['viewports'] = {};
	const roots: DeviceAssembly['roots'] = {};
	const sentinelScope = '[data-blocks-engine-capture-device-document="projection-sentinel"]';
	const commute = stylesheetCommutation();
	const sheets: Array<{ identity?: string; keys: string[]; copy: ReturnType<typeof $>; css?: string; rootClasses: string[]; rootProjection?: string }> = [];
	for ( const key of selection.documents ) {
		if ( documents[ key ] === undefined ) continue;
		const source = readDocument( documents[ key ] );
		// This is a page-level runtime dependency, not a selected-device flag.
		// Keep it when any captured document declares an emoji runtime; the
		// adapter that restored the emoji owns the declared value.
		const runtimeEmoji = source( 'html' ).attr( 'data-blocks-engine-capture-runtime-emoji' );
		if ( runtimeEmoji ) $( 'html' ).attr( 'data-blocks-engine-capture-runtime-emoji', runtimeEmoji );
		const viewport = source( 'meta[name="viewport"]' );
		if ( viewport.length !== 1 || ! viewport.attr( 'content' ) ) throw new Error( `Device document ${ key } has no unique viewport metadata` );
		viewports[ key ] = { name: 'viewport', content: viewport.attr( 'content' )!, ...( viewport.attr( 'id' ) ? { id: viewport.attr( 'id' )! } : {} ) };
		const rootAttributes = ( selector: string ): Record<string, string> => Object.fromEntries(
			Object.entries( ( source( selector )[ 0 ] as Element | undefined )?.attribs ?? {} ).filter( ( [ name ] ) => [ 'class', 'style', 'lang', 'dir' ].includes( name ) )
		);
		roots[ key ] = { html: rootAttributes( 'html' ), body: rootAttributes( 'body' ) };
		const wrapper = $( '<div>' );
		// Retain the existing scope boundary contract for fragments and consumers.
		const body = source( 'body' );
		for ( const [ name, value ] of Object.entries( body[ 0 ]?.attribs ?? {} ) ) wrapper.attr( name, value );
		wrapper.attr( 'data-blocks-engine-capture-device-document', key ).attr( 'data-blocks-engine-capture-document-scope', '' );
		wrapper.addClass( `data-blocks-engine-capture-${ key }-document` );
		wrapper.html( key === selection.defaultDocument ? reconciliation.body : body.html() ?? '' ).find( 'script,style' ).remove();
		if ( ! reconciliation.reconciled.has( key ) ) $( 'body' ).append( wrapper );
		let previous: ( typeof sheets )[number] | undefined;
		const rootClasses = ( body.attr( 'class' ) ?? '' ).split( /\s+/ ).filter( Boolean );
		for ( const node of source( 'style,link[rel~="stylesheet"]' ).toArray() ) {
			const original = source( node );
			const text = original.is( 'style' ) ? original.text() : undefined;
			const css = text !== undefined && original.is( '[data-blocks-engine-capture-fluid-rules]' ) ? joinWidthRules( text ) : text;
			const media = original.attr( 'media' ) ?? 'all';
			const projection = css === undefined ? undefined : projectStylesheet( () => ( {
				scoped: scopeCss( css, { scope: sentinelScope, rootClasses } ),
				roots: rootCss( css, rootClasses ),
			} ), onUnparseable );
			if ( css !== undefined && projection === undefined ) continue;
			// A linked sheet is not projected into a device scope, so the same link
			// in two device documents is one sheet that serves both. Emitting a copy
			// per device made consumers see every rule twice. Node ids are capture
			// bookkeeping, not part of what the link loads.
			const identity = projection !== undefined ? JSON.stringify( [ projection.scoped + projection.roots, media ] ) :
				css === undefined ? JSON.stringify( [ 'link', Object.entries( ( node as Element ).attribs ).filter( ( [ name ] ) => name !== 'data-blocks-engine-node-id' ).sort( ( [ a ], [ b ] ) => a < b ? -1 : a > b ? 1 : 0 ), media ] ) : undefined;
			const after = previous ? sheets.indexOf( previous ) + 1 : 0;
			// Prefer forward reuse. Backward reuse swaps this sheet across every
			// intervening entry and needs cascade proof in this captured DOM.
			const eligible = ( sheet: ( typeof sheets )[number] ) => sheet.identity === identity && ! sheet.keys.includes( key );
			const existing = identity === undefined ? undefined : sheets.slice( after ).find( eligible ) ??
				sheets.slice( 0, after ).find( ( sheet, index ) => eligible( sheet ) &&
					sheets.slice( index + 1, after ).every( crossed => commute( css, crossed.css, source ) ) );
			if ( existing ) {
				existing.keys.push( key );
				// A backwards reuse must not pull subsequent sheets behind an
				// already established predecessor of this document.
				if ( sheets.indexOf( existing ) >= after ) previous = existing;
				continue;
			}
			const copy = css === undefined ? $( source.html( node ) ) : $( '<style>' );
			if ( css !== undefined ) for ( const [ name, value ] of Object.entries( ( node as Element ).attribs ) ) copy.attr( name, value );
			copy.attr( 'data-blocks-engine-capture-device-style', key ).attr( 'data-blocks-engine-capture-source-media', media ).attr( 'media', 'not all' );
			previous = { identity, keys: [ key ], copy, css, rootClasses, rootProjection: projection?.roots };
			sheets.splice( after, 0, previous );
		}
	}
	const emittedIds = new Set( $( '[id]' ).toArray().map( node => $( node ).attr( 'id' ) ) );
	for ( const sheet of sheets ) {
		if ( sheet.css !== undefined ) {
			const scope = [ ...new Set( sheet.keys.map( key => `[data-blocks-engine-capture-device-document="${ wrapperKey( key ) }"]` ) ) ].join( ',' );
			// Re-project once per emitted entry rather than replacing sentinel text
			// that could also occur in authored CSS. Root projection is scope-independent.
			const css = projectStylesheet( () => {
				const scoped = scopeCss( sheet.css!, { scope, rootClasses: sheet.rootClasses } ) + sheet.rootProjection!;
				if ( ! sheet.keys.some( key => reconciliation.reconciled.has( key ) ) ) return scoped;
				const projected = postcss.parse( scoped );
				// Divergent islands have unique ids; source selectors must address
				// those ids too, in both the `#id` and exact `[id="…"]` forms,
				// without changing source selector specificity.
				const islandIds = ( id: string ): string[] => [ ...new Set( sheet.keys.flatMap( key => {
					const alias = reconciliation.idAliases ? reconciliation.idAliases.get( key )?.get( id ) :
						reconciliation.reconciled.has( key ) ? `${ id }--data-blocks-engine-capture-${ key }` : undefined;
					return alias && emittedIds.has( alias ) ? [ alias ] : [];
				} ) ) ];
				projected.walkRules( rule => {
					if ( ! parseSelectorList( rule.selector ) ) { rule.remove(); return; }
					rule.selector = selectorParser( selectors => {
						selectors.walkIds( node => {
							const alternatives = islandIds( node.value );
							if ( alternatives.length ) node.replaceWith( selectorParser().astSync( `:is(${ [ node.toString(), ...alternatives.map( id => `#${ cssIdentifier( id ) }` ) ].join( ',' ) })` ).first.first! );
						} );
						selectors.walkAttributes( node => {
							if ( node.attribute === 'data-blocks-engine-capture-fluid-segment' && node.value ) {
								const shared = new Set( sheet.keys.map( key => reconciliation.sharedSegments.get( key )?.get( node.value! ) ).filter( segment => segment && segment !== node.value ) );
								if ( shared.size ) node.replaceWith( selectorParser().astSync( `:is(${ [ node.toString(), ...[ ...shared ].map( segment => `[${ node.attribute }=${ JSON.stringify( segment ) }]` ) ].join( ',' ) })` ).first.first! );
								return;
							}
							if ( node.attribute !== 'id' || node.operator !== '=' || node.insensitive || ! node.value ) return;
							const alternatives = islandIds( node.value );
							if ( alternatives.length ) node.replaceWith( selectorParser().astSync( `:is(${ [ node.toString(), ...alternatives.map( id => `[id=${ JSON.stringify( id ) }]` ) ].join( ',' ) })` ).first.first! );
						} );
					} ).processSync( rule.selector );
				} );
				return projected.toString();
			}, onUnparseable );
			if ( css === undefined ) continue;
			sheet.copy.text( css );
		}
		head.append( sheet.copy.attr( 'data-blocks-engine-capture-device-style', sheet.keys.join( ' ' ) ) );
	}
	// Kept inline by the export's existing data-blocks-engine-capture-* style handling.
	// The selection runtime is what sets data-blocks-engine-capture-selected-document, and it only
	// runs where scripts do. A consumer that renders this markup without it — the
	// block editor canvas is the one that matters — would otherwise keep every
	// device document at display:none and show nothing at all, so the default
	// document stands in until the runtime names one.
	const visibility = '[data-blocks-engine-capture-device-document]{display:none!important}' +
		`html:not([data-blocks-engine-capture-selected-document]) [data-blocks-engine-capture-device-document="${ selection.defaultDocument }"]{display:contents!important}` +
		Object.keys( viewports ).map( key => `html[data-blocks-engine-capture-selected-document="${ key }"] [data-blocks-engine-capture-device-document="${ wrapperKey( key ) }"]{display:contents!important}` ).join( '' );
	head.prepend( $( '<style data-blocks-engine-capture-device-visibility>' ).text( visibility + deviceIslandCss( Object.keys( viewports ), selection.defaultDocument ) ) );
	// Per-device anchor landings share one fragment; resolve to the rendered copy.
	if ( $( `[${ RESPONSIVE_FRAGMENT }]` ).length ) $( 'body' ).append( `<script data-blocks-engine-capture-responsive-fragments>${ RESPONSIVE_FRAGMENT_RUNTIME }</script>` );
	return { html: $.html(), selection, viewports, roots, evidence: reconciliation.evidence };
}

/** Shared by the parser-time html/body overlays, without a host-specific contract.
 * CSSOM parsing preserves priorities, custom-property case and shorthand semantics.
 * Only names owned by some captured source root can be removed/replaced.
 */
const ROOT_OVERLAY_RUNTIME = `function overlayRoot(node,roots,kind,key){
var selected=roots[key]&&roots[key][kind];if(!selected)return;
var parser=document.createElement('div');
Object.keys(roots).forEach(function(id){var attrs=roots[id][kind];
(attrs.class||'').split(/\\s+/).filter(Boolean).forEach(function(token){node.classList.remove(token);});
parser.style.cssText=attrs.style||'';
for(var i=0;i<parser.style.length;i++)node.style.removeProperty(parser.style.item(i));
['lang','dir'].forEach(function(name){if(Object.prototype.hasOwnProperty.call(attrs,name))node.removeAttribute(name);});
});
(selected.class||'').split(/\\s+/).filter(Boolean).forEach(function(token){node.classList.add(token);});
parser.style.cssText=selected.style||'';
for(var i=0;i<parser.style.length;i++){var property=parser.style.item(i);node.style.setProperty(property,parser.style.getPropertyValue(property),parser.style.getPropertyPriority(property));}
['lang','dir'].forEach(function(name){if(Object.prototype.hasOwnProperty.call(selected,name))node.setAttribute(name,selected[name]);});
}`;

/** Inject AFTER source-script sanitization. Synchronous head execution precedes body parsing. */
export function installDeviceSelection( html: string, assembly: Omit<DeviceAssembly, 'html'> ): string {
	const $ = cheerio.load( html );
	const config = JSON.stringify( { selection: assembly.selection, viewports: assembly.viewports, roots: assembly.roots } ).replace( /</g, '\\u003c' );
	const bootstrap = `(function(){${ ROOT_OVERLAY_RUNTIME }var c=${ config },s=c.selection,ua=navigator.userAgent,key=s.defaultDocument;for(var i=0;i<s.rules.length;i++){var r=s.rules[i];if(new RegExp(r.userAgent,r.flags||'').test(ua)){key=r.document;break;}}var root=document.documentElement;root.setAttribute('data-blocks-engine-capture-selected-document',key);var vp=c.viewports[key],meta=document.querySelector('meta[name="viewport"]');meta.removeAttribute('content');meta.removeAttribute('id');if(vp){overlayRoot(root,c.roots,'html',key);Object.keys(vp).forEach(function(k){meta.setAttribute(k,vp[k]);});root.removeAttribute('data-blocks-engine-capture-document-unavailable');}else{root.setAttribute('data-blocks-engine-capture-document-unavailable',key);}var styles=document.querySelectorAll('[data-blocks-engine-capture-device-style]');for(var j=0;j<styles.length;j++){var node=styles[j];if(node.getAttribute('data-blocks-engine-capture-device-style').split(/\\s+/).indexOf(key)===-1)continue;var copy=node.cloneNode(true);copy.setAttribute('media',node.getAttribute('data-blocks-engine-capture-source-media'));copy.removeAttribute('data-blocks-engine-capture-device-style');copy.setAttribute('blocking','render');node.parentNode.replaceChild(copy,node);}})();`;
	// The generated bytes are UTF-8; keep the encoding declaration within the
	// first 1024 bytes rather than putting a large predicate/config in front of it.
	$( 'meta[charset]' ).remove();
	$( 'meta[name="viewport"]' ).remove();
	$( 'head' ).prepend( '<meta charset="utf-8"><meta name="viewport">' );
	// One runtime per document, parsed after every declared device style and
	// before <body>. It activates the selected identity's styles in document
	// order beside their inert declarations, which keep their localized URLs.
	// Changing media on a pending link is not render blocking; a clone inserted
	// with blocking=render while the body is still null is.
	const runtime = `<script data-blocks-engine-capture-device-selection>${ bootstrap }</script>`;
	const declared = $( 'head [data-blocks-engine-capture-device-style]' ).last();
	if ( declared.length ) declared.after( runtime ); else $( 'head' ).append( runtime );
	const roots = JSON.stringify( assembly.roots ).replace( /</g, '\\u003c' );
	$( 'body' ).prepend( `<script data-blocks-engine-capture-device-body>(function(){${ ROOT_OVERLAY_RUNTIME }var roots=${ roots },key=document.documentElement.getAttribute('data-blocks-engine-capture-selected-document');overlayRoot(document.body,roots,'body',key);document.addEventListener('DOMContentLoaded',function(){var wrapper=document.querySelector('[data-blocks-engine-capture-device-document="'+key+'"]')||document.querySelector('[data-blocks-engine-capture-device-document="'+${ JSON.stringify( assembly.selection.defaultDocument ) }+'"]');if(wrapper)overlayRoot(wrapper,roots,'body',key);document.querySelectorAll('[data-blocks-engine-capture-device-inline]').forEach(function(node){var styles=JSON.parse(node.getAttribute('data-blocks-engine-capture-device-inline'));if(Object.prototype.hasOwnProperty.call(styles,key))node.setAttribute('style',styles[key]);});document.querySelectorAll('[data-blocks-engine-capture-device-class]').forEach(function(node){var classes=JSON.parse(node.getAttribute('data-blocks-engine-capture-device-class')),tokens=function(value){return value.split(/\\s+/).filter(Boolean);};if(!Object.prototype.hasOwnProperty.call(classes,key))return;Object.keys(classes).forEach(function(id){tokens(classes[id]).forEach(function(token){node.classList.remove(token);});});tokens(classes[key]).forEach(function(token){node.classList.add(token);});});});})();</script>` );
	return $.html();
}
