// Snapshot only adapter-declared frames, in their existing browser contexts.
// Splice the saved markup, not the live iframe: replacing it in the browser
// would destroy its runtime and change the source observed by later probes.
import { load, type CheerioAPI } from 'cheerio';
import type { Frame, Page } from 'playwright';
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

/** Where a frame's linked stylesheets are read from. */
type StylesheetReader = Pick<CapturedResourceStore, 'readPageStylesheet'>;

export async function captureContentFrames( page: Page, selectors: readonly string[], resources: StylesheetReader, diagnostics?: ProfileDiagnostic[] ): Promise<Map<string, string>> {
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
				if ( !await hasRenderedContent( frame ) ) return undefined;
				const html = await capturePageHtml( frame, diagnostics );
				const height = await handle.evaluate( element => element.clientHeight );
				const rootFontSize = () => parseFloat( getComputedStyle( document.documentElement ).fontSize );
				const rem = { frame: await frame.evaluate( rootFontSize ), page: await page.evaluate( rootFontSize ) };
				return await projectFrame( id, html, base, height, rem, url => resources.readPageStylesheet( page, url ), diagnostics );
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

/**
 * A scripted frame parses as an empty shell first. Splicing that shell in would
 * drop the content without a trace, so wait for something a visitor can see.
 * Timed polling: an offscreen cross-origin frame gets no animation frames.
 */
async function hasRenderedContent( frame: Frame ): Promise<boolean> {
	return frame.waitForFunction( () => Boolean( document.body?.innerText.trim() )
		|| Array.from( document.querySelectorAll( 'img,svg,canvas,video,input,select,textarea,button' ) ).some( element => element.getClientRects().length > 0 ),
	undefined, { polling: 100, timeout: 5_000 } ).then( () => true, orElse( false ) );
}

/** Lengths in `rem` as pixels of the given root size; quoted text and urls stay. */
function remToPixels( value: string, root: number ): string {
	return value.replace( /"[^"]*"|'[^']*'|url\([^)]*\)|(?<![\w.#-])([+-]?(?:\d+\.?\d*|\.\d+))rem\b/gi, ( match, size?: string ) =>
		size === undefined ? match : `${ Number( ( parseFloat( size ) * root ).toFixed( 4 ) ) }px` );
}

const LABELABLE = 'input,select,textarea,button';
const ID_REFERENCES = [ 'for', 'form', 'list', 'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-errormessage' ];

/**
 * A frame's script can submit an ARIA form that has no `<form>` element. The
 * script stays behind, so a copy needs the element for its controls to be one
 * form. It names no action: the frame's own endpoint is not a destination. It
 * posts, so entered values never land in the URL.
 */
function restoreFormElements( $: CheerioAPI ): void {
	$( '[role="form" i]:not(form)' ).each( ( _, node ) => {
		const region = $( node );
		if ( region.closest( 'form' ).length || region.find( 'form' ).length ) return;
		if ( !region.find( 'button:not([type]),button[type="submit" i],input[type="submit" i]' ).length ) return;
		if ( !region.find( 'input:not([type="submit" i]),select,textarea' ).length ) return;
		node.tagName = 'form';
		region.removeAttr( 'role' ).attr( 'method', 'post' );
	} );
}

/**
 * Ids are unique per document, not across the documents a page embeds: two
 * copies of one form widget number their fields alike, and a label would then
 * select the other form's field. Rename a control, or an element a control or
 * label refers to, whose id is taken.
 */
function separateControlIds( content: string, taken: Set<string>, suffix: string ): string {
	const $ = load( content, null, false );
	const renamed = new Map<string, string>();
	const used = new Set( $( LABELABLE ).filter( '[id]' ).toArray().map( node => $( node ).attr( 'id' )! ) );
	for ( const name of ID_REFERENCES ) for ( const node of $( `[${ name }]` ).toArray() ) {
		for ( const id of $( node ).attr( name )!.split( /\s+/ ) ) used.add( id );
	}
	for ( const id of used ) if ( taken.has( id ) ) renamed.set( id, `${ id }--${ suffix }` );
	if ( renamed.size ) {
		for ( const node of $( '[id]' ).toArray() ) {
			const id = renamed.get( $( node ).attr( 'id' )! );
			if ( id ) $( node ).attr( 'id', id );
		}
		for ( const name of ID_REFERENCES ) for ( const node of $( `[${ name }]` ).toArray() ) {
			$( node ).attr( name, $( node ).attr( name )!.replace( /\S+/g, token => renamed.get( token ) ?? token ) );
		}
		for ( const node of $( 'style' ).toArray() ) {
			const css = parseCss( $( node ).text() );
			css.walkRules( rule => {
				rule.selector = rule.selector.replace( /#((?:[\w-]|[^\x00-\x7F]|\\.)+)/g, ( match, name: string ) => {
					const id = renamed.get( name.replace( /\\(.)/g, '$1' ) );
					return id ? `${ match }--${ suffix }` : match;
				} );
			} );
			$( node ).text( css.toString() );
		}
	}
	const result = renamed.size ? $.html() : content;
	for ( const node of $( '[id]' ).toArray() ) taken.add( $( node ).attr( 'id' )! );
	return result;
}

async function projectFrame( id: string, html: string, base: string, height: number, rem: { frame: number; page: number }, readSheet: ( url: string ) => Promise<string | undefined>, diagnostics?: ProfileDiagnostic[] ): Promise<string | undefined> {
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
	style( `:where(${ scope }){display:block;contain:layout;max-width:100%;min-height:${ height }px}`
		// A document starts from initial text styles, not from its embedder's.
		+ `:where(${ scope }) :where(${ documentRoots.html }){font:initial;color:initial;letter-spacing:initial;text-align:initial;text-transform:initial;white-space:initial}`
		// A body's background paints below negative layers in a document; in a
		// plain box it would cover them.
		+ `:where(${ scope }) :where(${ documentRoots.body }){isolation:isolate}` );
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
					// `rem` would now read the page's root instead of the frame's.
					if ( rem.frame !== rem.page ) parsed.walkDecls( declaration => { declaration.value = remToPixels( declaration.value, rem.frame ); } );
					return rewriteCssUrlReferences( scopeCss( parsed.toString(), { scope, documentRoots, scopeId: id } ), url => absolute( url, from ) );
				}, reason => diagnostics?.push( { code: 'content_frame_unproven', reason: `Could not scope a stylesheet for declared content frame ${ id }: ${ reason }` } ) );
				if ( scoped ) style( scoped, sheet.attr( 'media' ) );
			}
		}
		sheet.remove();
	}
	style( `:where(${ scope }) :where(${ documentRoots.html }){font-size:${ rem.frame }px}` );
	if ( rem.frame !== rem.page ) {
		for ( const node of $( '[style]' ).toArray() ) $( node ).attr( 'style', remToPixels( $( node ).attr( 'style' )!, rem.frame ) );
	}
	$( `[${ NODE_ID_ATTRIBUTE }]` ).removeAttr( NODE_ID_ATTRIBUTE );
	$( 'base,meta' ).remove();
	restoreFormElements( $ );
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

/**
 * The live page's markup with its declared frames spliced in, for a document
 * capture has not marked. A frame that cannot be read stays an iframe.
 */
export async function readPageWithContentFrames( page: Page, selectors: readonly string[], resources: StylesheetReader, diagnostics?: ProfileDiagnostic[] ): Promise<string> {
	if ( !selectors.length ) return page.content();
	// Frames are matched by node id. A page capture already marked keeps its own.
	const mark = { selector: selectors.join( ',' ), name: NODE_ID_ATTRIBUTE, prefix: 'reference-frame-' };
	await page.evaluate( ( { selector, name, prefix } ) => {
		for ( const [ index, frame ] of document.querySelectorAll( selector ).entries() ) if ( !frame.hasAttribute( name ) ) frame.setAttribute( name, `${ prefix }${ index }` );
	}, mark );
	try {
		const snapshots = await captureContentFrames( page, selectors, resources, diagnostics );
		const html = inlineContentFrames( await page.content(), snapshots );
		return html.replace( new RegExp( ` ${ mark.name }="${ mark.prefix }\\d+"`, 'g' ), '' );
	} finally {
		await page.evaluate( ( { name, prefix } ) => {
			for ( const frame of document.querySelectorAll( `[${ name }^="${ prefix }"]` ) ) frame.removeAttribute( name );
		}, mark ).catch( orElse( undefined ) );
	}
}

export function inlineContentFrames( html: string, snapshots: ReadonlyMap<string, string> ): string {
	if ( !snapshots.size ) return html;
	const $ = load( html );
	const taken = new Set( $( '[id]' ).toArray().map( node => $( node ).attr( 'id' )! ) );
	$( 'iframe' ).each( ( _, element ) => {
		const iframe = $( element );
		const id = iframe.attr( NODE_ID_ATTRIBUTE );
		const content = id && snapshots.get( id );
		if ( !content ) return;
		const wrapper = $( '<div>' ).html( separateControlIds( content, taken, id.replace( /[^A-Za-z0-9_-]/g, '_' ) ) );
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
