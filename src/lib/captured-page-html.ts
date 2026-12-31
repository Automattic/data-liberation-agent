import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { ownDocument } from './parsed-documents.js';
import { MAX_SOURCE_EVIDENCE_SCRIPTS, renderSourceData, sourceEvidenceScript, type SourceDataScript } from './source-data.js';
import { isSourcePromotion } from './source-cleanup.js';
import { portableFormAction } from './url/form-action.js';
import { portableVisualIframeFrameborder, portableVisualIframeWidth } from './visual-iframe-geometry.js';
import { documentFetchKey, type EmbeddedDocumentLookup } from './embedded-document-assets.js';
import { EMBEDDED_DOCUMENT_ATTRIBUTE, EMBEDDED_DOCUMENT_SANDBOX } from './embedded-document-path.js';
import { NODE_ID_ATTRIBUTE } from './screenshot/box-tree.js';
import type { PaintedNodes } from './painted-box-evidence.js';
import type { AnyNode } from 'domhandler';
import { RUNTIME_OWNED_REGIONS_SCHEMA } from './diagnostics/schemas.js';
import type { DiagnosticCode } from './diagnostics/codes.js';
import { CANCELLED_LINK_ATTRIBUTE, cancelsNavigation } from './url/cancelled-navigation.js';

/** Captured page HTML preparation shared by route collection and export rendering. */
const MAX_DECLARATIVE_FORM_EMBEDS = 32;

const MAX_JSON_LD_SCRIPTS = 16;

const MAX_JSON_LD_SCRIPT_BYTES = 64 * 1024;

const MAX_JSON_LD_TOTAL_BYTES = 256 * 1024;

const VISUAL_IFRAME_EVIDENCE_ATTRIBUTES = {
	src: 'data-blocks-engine-capture-visual-iframe-src',
	width: 'data-blocks-engine-capture-visual-iframe-width',
	height: 'data-blocks-engine-capture-visual-iframe-height',
};

// The node id binds the frame's captured box, the evidence its geometry is rebuilt from.
// The device attributes say which device shows the frame, and how: without them
// every device's frame would show on all of them.
const VISUAL_IFRAME_ATTRIBUTES = new Set( [
	NODE_ID_ATTRIBUTE,
	'data-blocks-engine-capture-device-class',
	'data-blocks-engine-capture-device-hide',
	'data-blocks-engine-capture-device-inline',
	'data-blocks-engine-capture-device-only',
	'allow',
	'allowfullscreen',
	'class',
	'height',
	'loading',
	'referrerpolicy',
	'sandbox',
	'src',
	'style',
	'title',
	'width',
] );

/** Stable, inert marker on an in-flow region a cross-origin embed script rendered (#2038). */
export const RUNTIME_OWNER_ATTRIBUTE = 'data-blocks-engine-capture-runtime-owner';
/** Capture-time stamps the marker and its evidence are projected from. */
const RUNTIME_OWNER_SCRIPT_ATTRIBUTE = 'data-blocks-engine-capture-runtime-owner-script';
const RUNTIME_OWNER_DATA_ATTRIBUTE = 'data-blocks-engine-capture-runtime-owner-data';
export const RUNTIME_OWNED_REGIONS_EVIDENCE_KEY = 'runtime-owned-regions';
export const THIRD_PARTY_RUNTIME_REGION_MARKED = 'third_party_runtime_region_marked' as const satisfies DiagnosticCode;
const MAX_RUNTIME_OWNED_REGIONS = 32;
const MAX_RUNTIME_OWNER_DATA_ATTRIBUTES = 32;
const RUNTIME_STAMP_ATTRIBUTES = [ 'siq_id' ];
const INLINE_HIDDEN_STYLE = /(?:^|;)\s*visibility\s*:\s*hidden\s*(?:!important\s*)?(?:;|$)/i;
const RENDERED_CONTENT = 'img,svg,picture,video,audio,iframe,canvas,object,embed,input,select,textarea,button';
const MAX_RUNTIME_OWNER_DATA_VALUE = 1024;

export interface RuntimeOwnedRegion {
	/** Marker value; `selector` matches every copy (desktop, phone, middle documents). */
	id: string;
	selector: string;
	script: { origin: string; path: string; data: Record< string, string > };
	/** Rendered root elements carrying the marker, in document order. */
	/** `nodeId` is the capture-time node id; export namespaces phone and middle copies (`mobile:`, `middle:`). */
	roots: Array< { tag: string; nodeId?: string; controls: number } >;
}

const HUBSPOT_FORM_HOSTS = new Map( [
	[ 'na1', 'js.hsforms.net' ],
	[ 'eu1', 'js-eu1.hsforms.net' ],
] );

/**
 * `painted` answers, by capture node id, whether the box tree measured a
 * visible painted box (painted-box-evidence.ts). Measured paint outranks the
 * empty-scaffolding guess below; without it the guess decides alone.
 */
export function renderedHtml( html: string, painted?: PaintedNodes ): string {
	const $ = ownDocument( html.replace( /<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, '' ) );
	$( 'img[src],img[srcset]' ).each( ( _index, element ) => {
		const node = $( element );
		const source = `${ node.attr( 'src' ) ?? '' },${ node.attr( 'srcset' ) ?? '' }`;
		const alignment = /(?:^|[,/])al_(tl|tc|tr|bl|bc|br|t|b|l|c|r)(?=[,/]|$)/i
			.exec( source )?.[ 1 ]
			?.toLowerCase();
		if ( ! alignment ) return;
		const positions: Record< string, string > = {
			tl: 'left top',
			tc: 'center top',
			tr: 'right top',
			bl: 'left bottom',
			bc: 'center bottom',
			br: 'right bottom',
			t: 'center top',
			b: 'center bottom',
			l: 'left center',
			c: 'center center',
			r: 'right center',
		};
		const style = node.attr( 'style' ) ?? '';
		if ( /(?:^|;)\s*object-position\s*:/i.test( style ) ) return;
		const prefix = style.trim() ? style.trim().replace( /;?$/, ';' ) : '';
		node.attr( 'style', `${ prefix }object-position:${ positions[ alignment ] }` );
	} );
	$( '*' ).each( ( _index, element ) => {
		const node = $( element );
		const style = node.attr( 'style' ) ?? '';
		if ( ! /(?:^|;)\s*position\s*:\s*fixed\s*!important/i.test( style ) ) return;
		const text = node.text().replace( /\s+/g, ' ' ).trim();
		const links = node
			.find( 'a[href]' )
			.map( ( _i, link ) => $( link ).attr( 'href' ) ?? '' )
			.get()
			.join( ' ' );
		if (!isSourcePromotion(`${text} ${links}`))
			return;
		const height = /(?:^|;)\s*height\s*:\s*(\d+(?:\.\d+)?)px\s*!important/i.exec( style )?.[ 1 ];
		const bodyStyle = $( 'body' ).attr( 'style' ) ?? '';
		if (
			height &&
			new RegExp( `(?:^|;)\\s*padding-bottom\\s*:\\s*${ height }px\\s*!important`, 'i' ).test(
				bodyStyle
			)
		) {
			$( 'body' ).attr(
				'style',
				bodyStyle
					.replace(
						new RegExp( `(?:^|;)\\s*padding-bottom\\s*:\\s*${ height }px\\s*!important`, 'i' ),
						''
					)
					.replace( /^\s*;|;\s*$/g, '' )
					.trim()
			);
		}
		node.remove();
	} );
	const measuredLayers = new Set< AnyNode >();
	$( 'div,section,aside,footer' ).each( ( _index, element ) => {
		const node = $( element );
		const rendered = node.clone();
		rendered.find( 'script,style,noscript' ).remove();
		// Inline SVG is drawn content: icon rows (payment marks, badges) carry
		// no text yet render in the source.
		if (
			rendered.find( 'img,svg,video,audio,iframe,form,input,button,a[href]' ).length > 0 ||
			rendered.text().trim() !== ''
		)
			return;
		if ( node.parents( 'main,article' ).length > 0 ) return;
		if ( measuredLayers.size && node.parents().toArray().some( ( parent ) => measuredLayers.has( parent ) ) ) return;
		const style = node.attr( 'style' ) ?? '';
		const idAndClass = `${ node.attr( 'id' ) ?? '' } ${ node.attr( 'class' ) ?? '' }`;
		// A site footer is authored page structure, not runtime scaffolding, and
		// it is routinely built from empty boxes that carry their band's height
		// and background in CSS. Matching the name `footer` alone deleted that
		// landmark and collapsed the band it reserved. Judge a landmark by where
		// it sits instead: a detached overlay still matches the style test below.
		const isContentInfoLandmark =
			node.is( 'footer' ) ||
			/(?:^|\s)contentinfo(?:\s|$)/i.test( node.attr( 'role' ) ?? '' );
		// A token names an overlay role (`ReactModalPortal`, `site-footer`);
		// a state or behavior token (`has-popup`, `is-modal-open`) does not.
		// Inside a content-info landmark, `footer` names the landmark the box
		// belongs to (`footer-outer`), so only the other roles count there.
		const inContentInfoLandmark = node.closest( 'footer,[role~="contentinfo" i]' ).length > 0;
		const scaffoldingRole = inContentInfoLandmark
			? /(?:account.*app|app.*account|modal|mount|portal|popup|toast)/i
			: /(?:account.*app|app.*account|footer|modal|mount|portal|popup|toast)/i;
		const namesScaffoldingRole = idAndClass
			.split( /\s+/ )
			.some(
				( token ) =>
					! /^(?:has|is)-/i.test( token ) &&
					scaffoldingRole.test( token )
			);
		const detached = /(?:^|;)\s*(?:position\s*:\s*(?:fixed|absolute)|bottom\s*:)/i.test( style );
		if ( ! detached && ( isContentInfoLandmark || ! namesScaffoldingRole ) ) return;
		// An empty box the capture measured painting, or holding a box that
		// does (a builder's background layer named for the footer it colours),
		// was on screen: keep it and everything inside it, whatever its name
		// or inline style suggests.
		if ( painted && [ element, ...node.find( `[${ NODE_ID_ATTRIBUTE }]` ).toArray() ].some( ( candidate ) => {
			const id = $( candidate ).attr( NODE_ID_ATTRIBUTE );
			return id !== undefined && painted( id );
		} ) ) {
			measuredLayers.add( element );
			return;
		}
		node.remove();
	} );
	const allLinks = $( 'body a[href]' )
		.map( ( _index, link ) => $( link ).attr( 'href' ) ?? '' )
		.get();
	$( 'body > div,body > nav' ).each( ( _index, element ) => {
		const node = $( element );
		// A hidden first child (e.g. a sprite or runtime mount) does not
		// make its siblings, including the site's header, hidden replicas.
		const style = node.attr( 'style' ) ?? '';
		const links = node
			.find( 'a[href]' )
			.map( ( _i, link ) => $( link ).attr( 'href' ) ?? '' )
			.get();
		if ( links.length === 0 || ! /(?:^|;)\s*display\s*:\s*none/i.test( style ) ) return;
		if (
			links.every( ( href ) => allLinks.filter( ( candidate ) => candidate === href ).length > 1 )
		)
			node.remove();
	} );
	return $.html();
}

export function normalizedDeclarativeFormEmbeds( html: string ): string {
	// Most documents have no frame marker. Check that necessary condition
	// before scanning and backtracking through every div's attributes.
	if ( ! /hs-form-frame/i.test( html ) || ! /<div\b[^>]*\bhs-form-frame\b/i.test( html ) ) return html;
	const $ = cheerio.load( html );
	let retained = 0;
	$( 'div.hs-form-frame' ).each( ( _index, element ) => {
		const frame = $( element );
		frame.find( 'iframe' ).remove();
		if ( retained >= MAX_DECLARATIVE_FORM_EMBEDS ) return;

		const portalId = frame.attr( 'data-portal-id' ) ?? '';
		const formId = ( frame.attr( 'data-form-id' ) ?? '' ).toLowerCase();
		const region = ( frame.attr( 'data-region' ) ?? '' ).toLowerCase();
		const host = HUBSPOT_FORM_HOSTS.get( region );
		if (
			! host ||
			! /^\d{1,20}$/.test( portalId ) ||
			! /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test( formId )
		)
			return;

		frame.append(
			`<iframe src="https://${ host }/forms/embed/v2/?portalId=${ portalId }&amp;formId=${ formId }&amp;region=${ region }" title="HubSpot form" loading="lazy"></iframe>`
		);
		retained++;
	} );
	return $.html();
}

export function safeCapturedPageHtml( html: string, embeddedSources: ReadonlySet<string> = new Set(), pageUrl?: string, documents?: Pick< EmbeddedDocumentLookup, 'get' | 'size' > ): { html: string; sourceData: SourceDataScript[]; diagnostics: Array<{ code: DiagnosticCode; reason: string }> } {
	const $ = cheerio.load( html );
	// Relative form actions resolve against the document base, which is removed below.
	const baseUrl = documentBaseUrl( $( 'base[href]' ).first().attr( 'href' ), pageUrl );
	const sourceData: SourceDataScript[] = [];
	const diagnostics: Array<{ code: DiagnosticCode; reason: string }> = [];
	let sourceEvidenceScriptCount = 0;
	let jsonLdScriptCount = 0;
	const runtimeOwned = projectRuntimeOwnedRegions( $ );
	let jsonLdSourceBytes = 0;
	// Preserve rendered structure and author CSS, but never ship executable provider runtime.
	$( 'script,noscript,object,embed,base' ).each( ( _index, element ) => {
		const node = $( element );
		if ( element.name === 'script' && /^application\/ld\+json(?:\s*;|\s*$)/i.test( node.attr( 'type' ) ?? '' ) ) {
			const source = node.text();
			const bytes = Buffer.byteLength( source );
			if (
				jsonLdScriptCount < MAX_JSON_LD_SCRIPTS &&
				bytes <= MAX_JSON_LD_SCRIPT_BYTES &&
				jsonLdSourceBytes + bytes <= MAX_JSON_LD_TOTAL_BYTES
			) {
				jsonLdSourceBytes += bytes;
				try {
					const value: unknown = JSON.parse( source );
					if ( value !== null && typeof value === 'object' ) {
						// Keep JSON-LD inert even when a source string contains an escaped end tag.
						sourceData.push( { type: 'application/ld+json', json: JSON.stringify( value ).replace( /<\/script(?=[\t\n\f\r />])/gi, '<\\/script' ) } );
					}
				} catch {
					// Invalid JSON-LD is discarded with the source script.
				}
			}
			jsonLdScriptCount++;
		}
		if ( element.name === 'script' && /^application\/json(?:\s*;|\s*$)/i.test( node.attr( 'type' ) ?? '' ) && node.attr( 'data-blocks-engine-capture-source-evidence' ) !== undefined ) {
			const evidence = sourceEvidenceScript( node.text(), node.attr( 'data-blocks-engine-capture-source-evidence' ) ?? '' );
			if ( evidence && sourceEvidenceScriptCount < MAX_SOURCE_EVIDENCE_SCRIPTS ) sourceData.push( evidence );
			else diagnostics.push( { code: 'source_evidence_unproven', reason: 'An inert source evidence script was invalid or exceeded its bounded retention contract.' } );
			sourceEvidenceScriptCount++;
		}
		node.remove();
	} );
	if ( runtimeOwned.regions.length > 0 ) {
		const evidence = sourceEvidenceScript(
			JSON.stringify( { schema: RUNTIME_OWNED_REGIONS_SCHEMA, regions: runtimeOwned.regions } ),
			RUNTIME_OWNED_REGIONS_EVIDENCE_KEY
		);
		if ( evidence ) sourceData.push( evidence );
		else diagnostics.push( { code: 'source_evidence_unproven', reason: 'Runtime-owned region evidence exceeded its bounded retention contract.' } );
	}
	diagnostics.push( ...runtimeOwned.diagnostics );
	if ( sourceData.length > 0 ) {
		$( 'head' ).append( renderSourceData( sourceData ) );
	}
	$( 'iframe' ).each( ( _index, element ) => {
		const node = $( element );
		const embeddedSource = node.attr( EMBEDDED_DOCUMENT_ATTRIBUTE );
		const frameSource = node.attr( 'src' );
		let sourceUrl: URL | undefined;
		try { if ( frameSource && documents?.size ) sourceUrl = new URL( frameSource, pageUrl ); } catch { /* Invalid frame URL. */ }
		const document = sourceUrl && embeddedSource === '' && node.attr( 'srcdoc' ) === undefined && documents?.get( documentFetchKey( sourceUrl ) );
		if ( document && sourceUrl ) {
			for ( const attribute of Object.keys( element.attribs ) ) {
				if ( /^on/i.test( attribute ) || attribute === 'srcdoc' || Object.values( VISUAL_IFRAME_EVIDENCE_ATTRIBUTES ).includes( attribute ) ) node.removeAttr( attribute );
			}
			if ( 'path' in document ) {
				node.attr( 'src', `/${ document.path }` ).attr( 'sandbox', EMBEDDED_DOCUMENT_SANDBOX );
			} else {
				node.removeAttr( EMBEDDED_DOCUMENT_ATTRIBUTE );
				const reason = `${ sourceUrl.origin }${ sourceUrl.pathname }: ${ document.reason }`;
				if ( ! diagnostics.some( row => row.code === 'embedded_document_unavailable' && row.reason === reason ) ) diagnostics.push( { code: 'embedded_document_unavailable', reason } );
			}
			node.empty();
			return;
		}
		node.removeAttr( EMBEDDED_DOCUMENT_ATTRIBUTE );
		if ( embeddedSource && embeddedSources.has( embeddedSource ) ) {
			const height = Number( node.attr( 'height' ) );
			if ( ! Number.isFinite( height ) || height <= 0 ) { node.remove(); return; }
			for ( const attribute of Object.keys( 'attribs' in element ? element.attribs : {} ) ) {
				if ( ! VISUAL_IFRAME_ATTRIBUTES.has( attribute.toLowerCase() ) && ! [ 'id', 'aria-label', 'frameborder', 'scrolling', 'allowtransparency' ].includes( attribute.toLowerCase() ) ) node.removeAttr( attribute );
			}
			node.attr( 'src', embeddedSource );
			node.attr( 'sandbox', 'allow-same-origin' );
			node.empty();
			return;
		}
		const source = node.attr( VISUAL_IFRAME_EVIDENCE_ATTRIBUTES.src ) ?? '';
		const width = node.attr( VISUAL_IFRAME_EVIDENCE_ATTRIBUTES.width ) ?? '';
		const height = node.attr( VISUAL_IFRAME_EVIDENCE_ATTRIBUTES.height ) ?? '';
		let safeSource = false;
		try {
			const url = new URL( source );
			safeSource = url.protocol === 'https:' && url.hostname !== '';
		} catch {
			// Unattested and malformed iframe sources are not portable.
		}
		if ( ! safeSource || ! /^[1-9]\d*$/.test( width ) || ! /^[1-9]\d*$/.test( height ) ) {
			node.remove();
			return;
		}

		const frameborder = portableVisualIframeFrameborder( node.attr( 'frameborder' ) );
		for ( const attribute of Object.keys( 'attribs' in element ? element.attribs : {} ) ) {
			if ( ! VISUAL_IFRAME_ATTRIBUTES.has( attribute.toLowerCase() ) ) {
				node.removeAttr( attribute );
			}
		}
		if ( frameborder !== undefined ) node.attr( 'frameborder', frameborder );
		node.attr( 'src', source );
		node.attr( 'width', portableVisualIframeWidth( node.attr( 'width' ), width ) );
		node.attr( 'height', height );
		node.empty();
	} );
	$( 'meta[http-equiv]' ).each( ( _index, element ) => {
		if ( ( $( element ).attr( 'http-equiv' ) ?? '' ).toLowerCase() === 'refresh' ) {
			$( element ).remove();
		}
	} );
	const formActionDiagnostics = new Map< string, { code: DiagnosticCode; reason: string } >();
	// Runtime residue that renders nothing: a third-party runtime's random
	// per-load stamp (Zoho SalesIQ's `siq_id="autopick_…"` on every form) and a
	// style attribute a script emptied. Left in place, either makes one page's
	// copy of shared chrome differ from the next.
	$( `[${ RUNTIME_STAMP_ATTRIBUTES.join( '],[' ) }]` ).each( ( _index, element ) => {
		for ( const attribute of RUNTIME_STAMP_ATTRIBUTES ) $( element ).removeAttr( attribute );
	} );
	$( '[style]' ).each( ( _index, element ) => {
		if ( ( $( element ).attr( 'style' ) ?? '' ).trim() === '' ) $( element ).removeAttr( 'style' );
	} );
	// A runtime's empty, inline-hidden container (a challenge or tooltip host
	// parked off screen until a script fills it) renders nothing, yet appears
	// only on the routes that loaded that runtime. Without an id a script
	// could mount into, it is residue and goes.
	$( '[style]' ).each( ( _index, element ) => {
		const node = $( element );
		if ( ! INLINE_HIDDEN_STYLE.test( node.attr( 'style' ) ?? '' ) || node.is( '[id]' ) || node.find( `[id],${ RENDERED_CONTENT }` ).length > 0 || node.text().trim() !== '' ) return;
		node.remove();
	} );
	// Handlers go below; the missing-route check still has to know which links never navigated.
	if ( pageUrl ) $( 'a[href][onclick],area[href][onclick]' ).each( ( _index, element ) => {
		if ( cancelsNavigation( $( element ).attr( 'onclick' ) ) ) $( element ).attr( CANCELLED_LINK_ATTRIBUTE, '' );
	} );
	$( '*' ).each( ( _index, element ) => {
		const node = $( element );
		for ( const [ attribute, rawValue ] of Object.entries(
			'attribs' in element ? element.attribs : {}
		) ) {
			const value = [ ...rawValue ]
				.filter( ( character ) => character.charCodeAt( 0 ) > 0x20 )
				.join( '' )
				.toLowerCase();
			if ( 'name' in element && submissionUrlAttribute( element.name, attribute ) ) {
				const portable = portableFormAction( attribute.toLowerCase(), rawValue, baseUrl, pageUrl );
				if ( portable.value === undefined ) node.removeAttr( attribute );
				else node.attr( attribute, portable.value );
				if ( portable.diagnostic ) formActionDiagnostics.set( `${ portable.diagnostic.code }\0${ portable.diagnostic.reason }`, portable.diagnostic );
				continue;
			}
			if (
				/^on/i.test( attribute ) ||
				attribute.toLowerCase() === 'srcdoc' ||
				( [ 'href', 'src', 'xlink:href', 'action', 'formaction' ].includes( attribute.toLowerCase() ) &&
					/^(?:javascript|vbscript|data:text\/html)/.test( value ) ) ||
				( attribute.toLowerCase() === 'style' &&
					/(?:expression\s*\(|-moz-binding|url\s*\(\s*["']?\s*(?:javascript|vbscript|data:text\/html))/i.test(
						rawValue
					) )
			) {
				node.removeAttr( attribute );
			}
		}
	} );
	$( 'link' ).each( ( _index, element ) => {
		const node = $( element );
		const rel = ( node.attr( 'rel' ) ?? '' ).toLowerCase().split( /\s+/ );
		const as = ( node.attr( 'as' ) ?? '' ).toLowerCase();
		if (
			rel.includes( 'modulepreload' ) ||
			( rel.includes( 'preload' ) && [ 'script', 'fetch' ].includes( as ) )
		)
			node.remove();
	} );
	diagnostics.push( ...formActionDiagnostics.values() );
	return { html: normalizedDeclarativeFormEmbeds( $.html() ), sourceData, diagnostics };
}

/**
 * Project capture's runtime-owner stamps onto one stable marker per region and
 * inert evidence. The rendered DOM stays as visual reference; the embed script
 * itself is removed with every other script, so provenance is data only.
 * Malformed stamps are dropped without a marker.
 */
function projectRuntimeOwnedRegions( $: cheerio.CheerioAPI ): { regions: RuntimeOwnedRegion[]; diagnostics: Array< { code: DiagnosticCode; reason: string } > } {
	const regions = new Map< string, RuntimeOwnedRegion >();
	$( `[${ RUNTIME_OWNER_SCRIPT_ATTRIBUTE }]` ).each( ( _index, element ) => {
		const node = $( element );
		const script = runtimeOwnerScript( node.attr( RUNTIME_OWNER_SCRIPT_ATTRIBUTE ) ?? '' );
		const data = runtimeOwnerData( node.attr( RUNTIME_OWNER_DATA_ATTRIBUTE ) ?? '' );
		node.removeAttr( RUNTIME_OWNER_SCRIPT_ATTRIBUTE ).removeAttr( RUNTIME_OWNER_DATA_ATTRIBUTE );
		if ( ! script || ! data ) return;
		const id = `runtime-${ createHash( 'sha256' ).update( JSON.stringify( [ script.origin, script.path, data ] ) ).digest( 'hex' ).slice( 0, 16 ) }`;
		let region = regions.get( id );
		if ( ! region ) {
			if ( regions.size >= MAX_RUNTIME_OWNED_REGIONS ) return;
			region = { id, selector: `[${ RUNTIME_OWNER_ATTRIBUTE }="${ id }"]`, script: { ...script, data }, roots: [] };
			regions.set( id, region );
		}
		node.attr( RUNTIME_OWNER_ATTRIBUTE, id );
		const nodeId = node.attr( 'data-blocks-engine-node-id' );
		region.roots.push( {
			tag: 'name' in element ? element.name : 'unknown',
			...( nodeId ? { nodeId } : {} ),
			controls: node.find( 'input,select,textarea,button' ).addBack( 'input,select,textarea,button' ).length,
		} );
	} );
	const diagnostics = [ ...regions.values() ].map( ( region ) => ( {
		code: THIRD_PARTY_RUNTIME_REGION_MARKED,
		reason: `${ region.roots.map( ( root ) => root.tag ).join( ', ' ) } rendered by runtime script ${ region.script.origin }${ region.script.path }` +
			`${ Object.keys( region.script.data ).length ? ` (${ Object.keys( region.script.data ).join( ', ' ) })` : '' }` +
			` kept as visual reference and marked ${ region.selector }; the script is not shipped`,
	} ) );
	return { regions: [ ...regions.values() ], diagnostics };
}

function runtimeOwnerScript( value: string ): { origin: string; path: string } | undefined {
	try {
		const url = new URL( value );
		if ( ( url.protocol !== 'https:' && url.protocol !== 'http:' ) || url.username || url.password ) return undefined;
		return { origin: url.origin, path: url.pathname };
	} catch {
		return undefined;
	}
}

function runtimeOwnerData( value: string ): Record< string, string > | undefined {
	try {
		const parsed: unknown = JSON.parse( value );
		if ( parsed === null || typeof parsed !== 'object' || Array.isArray( parsed ) ) return undefined;
		const entries = Object.entries( parsed as Record< string, unknown > )
			.filter( ( entry ): entry is [ string, string ] => /^data-[a-z0-9_.:-]{1,64}$/.test( entry[ 0 ] ) && ! entry[ 0 ].startsWith( 'data-blocks-engine-' ) && typeof entry[ 1 ] === 'string' )
			.slice( 0, MAX_RUNTIME_OWNER_DATA_ATTRIBUTES )
			.map( ( [ name, raw ] ) => [ name, raw.slice( 0, MAX_RUNTIME_OWNER_DATA_VALUE ) ] as const );
		return Object.fromEntries( entries );
	} catch {
		return undefined;
	}
}

/** `action` on a form and `formaction` on a submitter; elsewhere they are inert, like a widget's `action="like"`. */
function submissionUrlAttribute( element: string, attribute: string ): boolean {
	const name = attribute.toLowerCase();
	return ( name === 'action' && element.toLowerCase() === 'form' ) || ( name === 'formaction' && [ 'button', 'input' ].includes( element.toLowerCase() ) );
}

function documentBaseUrl( href: string | undefined, pageUrl: string | undefined ): string | undefined {
	if ( href === undefined ) return pageUrl;
	try {
		return new URL( href.trim(), pageUrl ).href;
	} catch {
		return pageUrl;
	}
}
