// Snapshot only adapter-declared frames, in their existing browser contexts.
// Splice the saved markup, not the live iframe: replacing it in the browser
// would destroy its runtime and change the source observed by later probes.
import { load } from 'cheerio';
import type { Page } from 'playwright';
import { parseCss, projectStylesheet, scopeCss } from '../css-scope.js';
import { rewriteCssUrlReferences } from '../css-url-escapes.js';
import { rewriteMediaReferences } from '../srcset.js';
import { orElse } from '../failure-class.js';
import { NODE_ID_ATTRIBUTE } from './box-tree.js';
import { sanitizeFrozenHtml } from './freeze.js';
import type { ProfileDiagnostic } from './manifest-queue.js';
import { withEvaluateTimeout } from './page-helpers.js';
import { capturePageHtml } from './page-serialization.js';
import type { CapturedResourceStore } from './resource-capture.js';

// Scope hooks are classes, like the responsive document scopes: destinations
// such as Blocks Engine carry `class` into block `className` but drop data
// attributes, and CSS scoped to a dropped hook applies to nothing.
const FRAME_SCOPE_CLASS_PREFIX = 'data-blocks-engine-capture-content-frame-';
const FRAME_HTML_CLASS = 'data-blocks-engine-capture-frame-html';
const FRAME_BODY_CLASS = 'data-blocks-engine-capture-frame-body';

/** The class that scopes a declared frame's projected styles. */
export function contentFrameScopeClass( id: string ): string {
	return `${ FRAME_SCOPE_CLASS_PREFIX }${ id.replace( /[^A-Za-z0-9_-]/g, '_' ) }`;
}

export async function captureContentFrames( page: Page, selectors: readonly string[], resources: CapturedResourceStore, diagnostics?: ProfileDiagnostic[] ): Promise<Map<string, string>> {
	const snapshots = new Map<string, string>();
	const handles = await page.$$( selectors.join( ',' ) );
	for ( const handle of handles ) {
		try {
			const id = await handle.getAttribute( NODE_ID_ATTRIBUTE );
			if ( !id ) continue;
			const frame = await handle.contentFrame();
			if ( !frame ) {
				diagnostics?.push( { code: 'content_frame_unproven', reason: `Declared content frame ${ id } is unavailable` } );
				continue;
			}
			const snapshot = await withEvaluateTimeout( ( async () => {
				await frame.waitForLoadState( 'domcontentloaded', { timeout: 5_000 } );
				const base = await frame.evaluate( () => document.baseURI );
				if ( !/^https?:/i.test( base ) || frame.url() === 'about:blank' ) return undefined;
				const html = await capturePageHtml( frame, diagnostics );
				const height = await handle.evaluate( element => element.clientHeight );
				return await projectFrame( id, html, base, height, url => resources.readPageStylesheet( page, url ), diagnostics );
			} )(), 12_000 );
			if ( snapshot ) snapshots.set( id, snapshot );
			else diagnostics?.push( { code: 'content_frame_unproven', reason: `Declared content frame ${ id } has no rendered document` } );
		} catch ( error ) {
			orElse( undefined )( error );
			diagnostics?.push( { code: 'content_frame_unproven', reason: `Could not capture declared content frame: ${ String( error ) }` } );
		} finally {
			await handle.dispose().catch( orElse( undefined ) );
		}
	}
	return snapshots;
}

async function projectFrame( id: string, html: string, base: string, height: number, readSheet: ( url: string ) => Promise<string | undefined>, diagnostics?: ProfileDiagnostic[] ): Promise<string | undefined> {
	const $ = load( sanitizeFrozenHtml( html ) );
	const htmlRoot = $( 'html' );
	const body = $( 'body' );
	if ( !body.children().length && !body.text().trim() ) return undefined;
	const scope = `.${ contentFrameScopeClass( id ) }`;
	const documentRoots = { html: `.${ FRAME_HTML_CLASS }`, body: `.${ FRAME_BODY_CLASS }` };
	const absolute = ( value: string, from: string ) => {
		if ( !value || value.startsWith( '#' ) ) return value;
		try { return new URL( value.replace( /&amp;/g, '&' ), from ).href; } catch { return value; }
	};
	const sheets: string[] = [];
	const style = ( css: string, media?: string ) => {
		const tag = $( '<style>' ).text( css.replace( /<\/style/gi, '<\\/style' ) );
		if ( media ) tag.attr( 'media', media );
		sheets.push( tag.toString() );
	};
	// No fixed width: the parent's own layout (and its responsive projection)
	// sizes the wrapper, so a desktop pixel width cannot overflow narrower views.
	style( `:where(${ scope }){display:block;contain:layout;max-width:100%;min-height:${ height }px}` );
	for ( const node of $( 'style,link' ).toArray() ) {
		const sheet = $( node );
		if ( sheet.is( 'style,link[rel~="stylesheet" i]:not([rel~="alternate" i]):not([disabled])' ) ) {
			const linked = sheet.is( 'link' );
			const from = linked ? absolute( sheet.attr( 'href' ) ?? '', base ) : base;
			const css = linked ? await readSheet( from ) : sheet.text();
			if ( css === undefined ) diagnostics?.push( { code: 'content_frame_unproven', reason: `Could not read a stylesheet for declared content frame ${ id }` } );
			else {
				const scoped = projectStylesheet( () => {
					const parsed = parseCss( css );
					// Unexpanded imports would apply outside the frame's scope.
					parsed.walkAtRules( /^import$/i, rule => {
						diagnostics?.push( { code: 'content_frame_unproven', reason: `Omitted an unexpanded stylesheet import in declared content frame ${ id }` } );
						rule.remove();
					} );
					return rewriteCssUrlReferences( scopeCss( parsed.toString(), { scope, documentRoots, scopeId: id } ), url => absolute( url, from ) );
				}, reason => diagnostics?.push( { code: 'content_frame_unproven', reason: `Could not scope a stylesheet for declared content frame ${ id }: ${ reason }` } ) );
				if ( scoped ) style( scoped, sheet.attr( 'media' ) );
			}
		}
		sheet.remove();
	}
	$( `[${ NODE_ID_ATTRIBUTE }]` ).removeAttr( NODE_ID_ATTRIBUTE );
	$( 'base,meta' ).remove();
	const wrapper = ( root: typeof body, className: string, content: string ) => {
		const div = $( '<div>' ).attr( root.attr() ?? {} ).addClass( className ).html( content );
		return div.toString();
	};
	const content = wrapper( htmlRoot, FRAME_HTML_CLASS, wrapper( body, FRAME_BODY_CLASS, body.html() ?? '' ) );
	return sheets.join( '\n' ) + rewriteMediaReferences( content, url => {
		const resolved = absolute( url, base );
		return resolved === url ? url : resolved.replace( /&/g, '&amp;' ).replace( /["']/g, quote => quote === '"' ? '%22' : '%27' );
	}, text => text );
}

export function inlineContentFrames( html: string, snapshots: ReadonlyMap<string, string> ): string {
	if ( !snapshots.size ) return html;
	const $ = load( html );
	$( 'iframe' ).each( ( _, element ) => {
		const iframe = $( element );
		const id = iframe.attr( NODE_ID_ATTRIBUTE );
		const content = id && snapshots.get( id );
		if ( !content ) return;
		const wrapper = $( '<div>' ).html( content );
		// Preserve the parent's layout hooks, not iframe navigation or embed evidence.
		for ( const name of [ 'id', 'class', 'style', NODE_ID_ATTRIBUTE ] ) {
			const value = iframe.attr( name );
			if ( value !== undefined ) wrapper.attr( name, value );
		}
		wrapper.addClass( contentFrameScopeClass( id ) );
		iframe.replaceWith( wrapper );
	} );
	return $.html();
}
