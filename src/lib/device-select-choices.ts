import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import { nodePageHelpers } from './browser-kit/page-helpers.js';
import { readDocument } from './parsed-documents.js';
import type { CapturedDialogInteraction } from './screenshot/interaction-capture.js';

const DROPDOWN = '[role="combobox" i][aria-labelledby]:not(input,select,textarea)';

interface Choices { html: string; device: string }

/**
 * A site can draw a dropdown as a scripted button on some devices and as a
 * native select on others. The button's document names no choices until its
 * popup is opened, while the select states them all, so a dropdown whose popup
 * was not recorded takes them from the select of the same field: both name one
 * caption by `aria-labelledby`, and it reads the same in both documents.
 *
 * Returns the states with those popups recorded, and the triggers recorded this way.
 */
export function withDeviceSelectChoices(
	documents: Readonly< Record< string, string > >,
	defaultDocument: string,
	states: readonly CapturedDialogInteraction[]
): { states: CapturedDialogInteraction[]; triggers: CapturedDialogInteraction[ 'trigger' ][] } {
	const unchanged = { states: [ ...states ], triggers: [] };
	const source = documents[ defaultDocument ];
	if ( ! source || ! /role="combobox"/i.test( source ) || ! Object.values( documents ).some( html => /<select/i.test( html ) ) ) return unchanged;
	const $ = readDocument( source );
	const recorded: CapturedDialogInteraction[] = [];
	const replaced = new Set< CapturedDialogInteraction >();
	for ( const node of $( DROPDOWN ).toArray() ) {
		if ( ownsOptions( $, node ) ) continue;
		const field = node.attribs[ 'aria-labelledby' ]!;
		const own = states.filter( state => ( state.kind ?? 'dialog' ) === 'dialog' &&
			[ state.trigger, ...state.sharedTriggers ?? [] ].some( trigger => opens( $, trigger, node ) ) );
		if ( own.some( state => state.status === 'captured' ) ) continue;
		const choices = deviceChoices( documents, defaultDocument, field, node );
		if ( ! choices ) continue;
		const id = node.attribs.id;
		const everywhere = `[role="combobox"][aria-labelledby=${ JSON.stringify( field ) }]`;
		const label = ( node.attribs[ 'aria-label' ] ?? $( node ).text() ).replace( /\s+/g, ' ' ).trim().slice( 0, 40 );
		const trigger = own[ 0 ]?.trigger ?? {
			selector: id ? `#${ nodePageHelpers.cssEscape( id, 'punctuation' ) }` : everywhere, tag: node.tagName, ...( id ? { id } : {} ),
			role: 'combobox', ariaHaspopup: node.attribs[ 'aria-haspopup' ] ?? '', label, dataBindings: {},
		};
		own.forEach( state => replaced.add( state ) );
		recorded.push( {
			status: 'captured', trigger,
			// A device that ships its own document draws the same dropdown under another id.
			sharedTriggers: [ { selector: everywhere, tag: node.tagName, role: 'combobox', ariaHaspopup: trigger.ariaHaspopup, label, dataBindings: {} } ],
			dialog: {
				selector: '', tag: 'div', role: 'listbox', ariaModal: false, device: choices.device,
				html: choices.html, htmlBytes: Buffer.byteLength( choices.html ), htmlTruncated: false,
			},
		} );
	}
	return { states: [ ...states.filter( state => ! replaced.has( state ) ), ...recorded ], triggers: recorded.map( state => state.trigger ) };
}

/**
 * The default document's scripted dropdown is the only control a merged page
 * ships for a field this device draws as a native select: the same caption
 * names both, and the select is not in the merged tree. Hiding the dropdown on
 * this device would leave the field without a control there.
 */
export function standsInForSelect( $default: cheerio.CheerioAPI, node: Element, $device: cheerio.CheerioAPI, $merged: cheerio.CheerioAPI ): boolean {
	if ( ! $default( node ).is( DROPDOWN ) ) return false;
	const field = node.attribs[ 'aria-labelledby' ]!;
	const selects = ( $: cheerio.CheerioAPI ) => $( 'select' ).filter( ( _i, select ) => select.attribs[ 'aria-labelledby' ] === field );
	const own = selects( $device );
	if ( ! own.length || selects( $merged ).length ) return false;
	const caption = fieldCaption( $default, field, node );
	return caption !== undefined && caption === fieldCaption( $device, field, own.get( 0 )! );
}

/** The choices every other document's select of the field states, when they agree. */
function deviceChoices( documents: Readonly< Record< string, string > >, defaultDocument: string, field: string, node: Element ): Choices | undefined {
	const caption = fieldCaption( readDocument( documents[ defaultDocument ]! ), field, node );
	if ( ! caption ) return undefined;
	const found: Choices[] = [];
	for ( const [ device, html ] of Object.entries( documents ) ) {
		if ( device === defaultDocument || ! html ) continue;
		const $ = readDocument( html );
		const selects = $( 'select' ).filter( ( _i, select ) => select.attribs[ 'aria-labelledby' ] === field && select.attribs.multiple === undefined );
		if ( ! selects.length ) continue;
		if ( fieldCaption( $, field, selects.get( 0 )! ) !== caption ) return undefined;
		const choices = listbox( $, selects.first() );
		if ( choices ) found.push( { html: choices, device } );
	}
	return new Set( found.map( choices => choices.html ) ).size === 1 ? found[ 0 ] : undefined;
}

/** What the page shows as the field's caption, when only this control in the document takes its name from it. */
function fieldCaption( $: cheerio.CheerioAPI, field: string, control: Element ): string | undefined {
	const named = $( '[aria-labelledby]' ).filter( ( _i, node ) => node.attribs[ 'aria-labelledby' ] === field );
	if ( named.length !== 1 || named.get( 0 ) !== control ) return undefined;
	const captions = field.trim().split( /\s+/ ).map( id => $( '[id]' ).filter( ( _i, node ) => node.attribs.id === id ) );
	if ( captions.some( caption => caption.length !== 1 ) ) return undefined;
	return captions.map( caption => caption.text() ).join( ' ' ).replace( /\s+/g, ' ' ).trim() || undefined;
}

/** A select's choices as a listbox. An option with an empty value is its prompt, which the dropdown shows itself. */
function listbox( $: cheerio.CheerioAPI, select: cheerio.Cheerio< Element > ): string | undefined {
	const list = $( '<div role="listbox"></div>' );
	for ( const node of select.find( 'option' ).toArray() ) {
		const label = ( $( node ).text().replace( /\s+/g, ' ' ).trim() || node.attribs.label ) ?? '';
		const value = node.attribs.value ?? label;
		if ( ! label || ! value ) continue;
		const option = $( '<div role="option" aria-selected="false"></div>' ).attr( 'data-value', value ).text( label );
		if ( node.attribs.disabled !== undefined ) option.attr( 'aria-disabled', 'true' );
		list.append( option );
	}
	return list.children().length ? $.html( list ) : undefined;
}

/** The document already holds the dropdown's options. */
function ownsOptions( $: cheerio.CheerioAPI, node: Element ): boolean {
	const ids = ( node.attribs[ 'aria-controls' ] ?? '' ).split( /\s+/ );
	return $( '[id]' ).filter( ( _i, panel ) => ids.includes( panel.attribs.id! ) ).find( '[role="option"],option' ).length > 0;
}

function opens( $: cheerio.CheerioAPI, trigger: CapturedDialogInteraction[ 'trigger' ], node: Element ): boolean {
	if ( trigger.id ) return trigger.id === node.attribs.id;
	try {
		return $( node ).is( trigger.selector );
	} catch {
		return false;
	}
}
