import * as cheerio from 'cheerio';
import postcss from 'postcss';
import { VIEWPORT_ENTRANCE_ATTRIBUTE } from '../../lib/viewport-entrances.js';

/** Wix's horizontal menu scrolls from these; its runtime shows each while the menu has more on that side. */
const MENU_SCROLL_CONTROLS = [ [ 'scrollPageToTheLeft', '-1' ], [ 'scrollPageToTheRight', '1' ] ] as const;
const SCROLL_DIRECTION = 'data-blocks-engine-capture-scroll-direction';
const INTERACTION_HOST = 'data-blocks-engine-capture-interaction-host';
const interactionAttribute = ( name: string ) => /^data-interact-[a-z0-9_.:-]+$/.test( name );
const motionProperty = /--motion-/i;

function motionProperties( styles: unknown[] ): string[] {
	const names = new Set<string>();
	for ( const style of styles ) {
		if ( typeof style !== 'string' || ! motionProperty.test( style ) ) continue;
		try {
			postcss.parse( `x{${ style }}` ).walkDecls( declaration => {
				if ( /^--motion-.+/i.test( declaration.prop ) ) names.add( declaration.prop );
			} );
		} catch { /* A malformed style pose cannot prove a property name. */ }
	}
	return [ ...names ].sort();
}

/** Describe Wix runtime hooks on the frozen markup, after entrances have been observed. */
export function annotateWixInteractionEvidence( html: string ): string {
	const hasParts = /\bdata-(?:motion-part|interact-[\w:-]+)/.test( html );
	const hasMotionEntrance = html.includes( VIEWPORT_ENTRANCE_ATTRIBUTE ) && motionProperty.test( html );
	const hasScrollControls = html.includes( 'data-menu-scroll-action' );
	if ( ! hasParts && ! hasMotionEntrance && ! hasScrollControls ) return html;
	// This hook also receives captured fragments; do not wrap them in a document.
	const $ = cheerio.load( html, {}, /^\s*(?:<!doctype\s|<html[\s>])/i.test( html ) );
	let changed = false;
	if ( hasScrollControls ) {
		for ( const [ control, direction ] of MENU_SCROLL_CONTROLS ) {
			const controls = $( `[data-menu-scroll-action][data-testid="${ control }"]` ).not( `[${ SCROLL_DIRECTION }="${ direction }"]` );
			if ( ! controls.length ) continue;
			controls.attr( SCROLL_DIRECTION, direction );
			changed = true;
		}
	}
	if ( hasParts ) {
		$( '*' ).each( ( _, part ) => {
			const attributes = $( part ).attr() ?? {};
			if ( ! Object.hasOwn( attributes, 'data-motion-part' ) && ! Object.keys( attributes ).some( interactionAttribute ) ) return;
			for ( const host of $( part ).parents().toArray() ) {
				if ( ! /^[a-z][\w.-]*-[\w.-]*$/.test( host.name ) ) continue;
				const carry = Object.keys( host.attribs ).filter( interactionAttribute ).sort().join( ' ' );
				if ( host.attribs[ INTERACTION_HOST ] !== carry ) {
					$( host ).attr( INTERACTION_HOST, carry );
					changed = true;
				}
			}
		} );
	}
	if ( hasMotionEntrance ) {
		$( `[${ VIEWPORT_ENTRANCE_ATTRIBUTE }]` ).each( ( _, element ) => {
			const node = $( element );
			try {
				const state = JSON.parse( node.attr( VIEWPORT_ENTRANCE_ATTRIBUTE )! );
				const names = motionProperties( [ node.attr( 'style' ), state.attributes?.style?.before, state.attributes?.style?.after ] );
				if ( ! names.length ) return;
				state.customProperties = [ ...new Set( [ ...( state.customProperties ?? [] ), ...names ] ) ].sort();
				node.attr( VIEWPORT_ENTRANCE_ATTRIBUTE, JSON.stringify( state ) );
				changed = true;
			} catch { /* The entrance reader handles malformed evidence. */ }
		} );
	}
	return changed ? $.html() : html;
}
