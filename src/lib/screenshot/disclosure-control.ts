import type { CheerioAPI } from 'cheerio';
import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';
import { FLUID_RELEASE_ATTRIBUTE } from './fluid-baseline.js';
import { activateTrigger } from './interaction-capture.js';

// A collapse library given a custom button leaves its own trigger in the page,
// empty and undisplayed. That stand-in still names the panel (`aria-controls`);
// the button a visitor sees names nothing. The relation is therefore proven by
// operating a candidate and watching the named panel, never inferred from
// position or wording. The search takes the nearest container of the panel that
// holds candidates, and only buttons that announce a collapsed state, so links,
// form submission and ordinary action buttons are never clicked.

const MAX_CONTROL_PROBES = 4;
const PANEL_TOGGLE_MS = 1_500;

export interface DisclosureControl {
	/** Address in the captured document. */
	selector: string;
	/** Id of the panel the stand-in names. */
	panel: string;
	/** Address that survives document assembly: levels up from the panel, then the path down to the control. */
	depth: number;
	path: string;
}

/** Read only: the buttons worth operating for an undisplayed trigger's panel, in document order. */
export async function disclosureControlCandidates( page: Page, standIn: string, skip?: string ): Promise< DisclosureControl[] > {
	return page.evaluate( ( { standIn, skip, limit } ) => {
		// tsx instruments nested functions with __name(); the built bundle does not.
		const scope = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
		if ( typeof scope.__name === 'undefined' ) scope.__name = fn => fn;
		const declared = document.querySelector( standIn );
		const id = declared?.getAttribute( 'aria-controls' );
		const panel = id ? document.getElementById( id ) : null;
		// A section hidden as a whole has no visible control to find.
		if ( ! declared || ! id || ! panel?.parentElement?.checkVisibility() ) return [];
		const visible = ( element: Element ) => window.__dlaPage.visible( element, { visibility: 'include-collapse' } );
		const eligible = ( control: Element ) => visible( control ) && ! panel.contains( control ) &&
			! control.matches( '[aria-controls],[aria-haspopup],[role="tab"],:disabled,[aria-disabled="true"]' ) &&
			! control.closest( 'a[href]' ) && ! ( skip && control.matches( skip ) ) &&
			! ( control instanceof HTMLButtonElement && control.form && control.type !== 'button' );
		let depth = 1;
		for ( let container: Element | null = panel.parentElement; container && container !== document.body; container = container.parentElement, depth++ ) {
			// Past another stand-in's panel, a button may belong to that one.
			if ( Array.from( container.querySelectorAll( '[aria-expanded][aria-controls]' ) ).some( other =>
				other.getAttribute( 'aria-controls' ) !== id && ! panel.contains( other ) && ! visible( other ) ) ) return [];
			const controls = Array.from( container.querySelectorAll( 'button[aria-expanded="false"],[role="button"][aria-expanded="false"]' ) ).filter( eligible );
			if ( controls.length ) return controls.slice( 0, limit ).map( control => ( {
				selector: window.__dlaPage.selectorPath( control, { stop: document.body, prefix: 'body > ', id: 'unique-target' } ),
				panel: id, depth, path: window.__dlaPage.selectorPath( control, { stop: container! } ),
			} ) );
			if ( container.matches( 'main,header,footer,nav,aside,form,dialog,[role="dialog"]' ) ) return [];
		}
		return [];
	}, { standIn, skip, limit: MAX_CONTROL_PROBES } );
}

async function panelReaches( page: Page, id: string, shown: boolean ): Promise< boolean > {
	return page.waitForFunction( ( { id, shown } ) => {
		const panel = document.getElementById( id );
		const rect = panel?.getBoundingClientRect();
		return shown === Boolean( panel && rect && rect.width >= 8 && rect.height >= 8 &&
			panel.checkVisibility( { opacityProperty: true, visibilityProperty: true } ) );
	}, { id, shown }, { timeout: PANEL_TOGGLE_MS } ).then( () => true, orElse( false ) );
}

/**
 * Learned geometry holds an element at its captured inline height until its own
 * class or ARIA state changes. A panel its library opens by height alone would
 * be put back at zero, so give up that height for the proof and the capture
 * after it. The authority consumes the mark on the activation's first mutation.
 */
async function releasePanelHeight( page: Page, id: string, release: boolean ): Promise< void > {
	await page.evaluate( ( { id, release, attribute } ) => {
		const panel = document.getElementById( id );
		if ( release ) panel?.setAttribute( attribute, 'height min-height' ); else panel?.removeAttribute( attribute );
	}, { id, release, attribute: FLUID_RELEASE_ATTRIBUTE } );
}

/** The control's markup in its current state, naming the panel it was proven to toggle. */
async function controlMarkup( page: Page, control: DisclosureControl, open: boolean ): Promise< string > {
	return page.evaluate( ( { selector, panel, open } ) => {
		const clone = document.querySelector( selector )!.cloneNode( true ) as Element;
		for ( const node of [ clone, ...clone.querySelectorAll( '*' ) ] ) for ( const name of node.getAttributeNames() ) {
			if ( name === 'data-blocks-engine-node-id' || name.startsWith( 'data-lib-' ) ) node.removeAttribute( name );
		}
		clone.setAttribute( 'aria-controls', panel );
		clone.setAttribute( 'aria-expanded', String( open ) );
		return clone.outerHTML;
	}, { selector: control.selector, panel: control.panel, open } );
}

/**
 * Operate each candidate before anything in the page relates it to the panel.
 * The proof is the named panel appearing on one activation and disappearing on
 * the next. A candidate that opened something else is toggled back.
 */
export async function proveDisclosureControl( page: Page, candidates: readonly DisclosureControl[], deadline: number ): Promise< { control: DisclosureControl; closed: string; open: string } | undefined > {
	for ( const control of candidates ) {
		if ( Date.now() > deadline || ! await panelReaches( page, control.panel, false ) ) return undefined;
		const closed = await controlMarkup( page, control, false );
		await releasePanelHeight( page, control.panel, true );
		await activateTrigger( page, control.selector );
		const opened = await panelReaches( page, control.panel, true );
		await releasePanelHeight( page, control.panel, false );
		if ( opened ) {
			const open = await controlMarkup( page, control, true );
			await activateTrigger( page, control.selector );
			if ( await panelReaches( page, control.panel, false ) ) return { control, closed, open };
			return undefined;
		}
		if ( await page.locator( control.selector ).first().getAttribute( 'aria-expanded', { timeout: 500 } ).catch( orElse( null ) ) === 'true' ) {
			await activateTrigger( page, control.selector );
		}
	}
	return undefined;
}

/** The proven control in a parsed export document, addressed from its panel. */
export function resolveDisclosureControl( $: CheerioAPI, control: DisclosureControl ) {
	let container = $( '[id]' ).filter( ( _, node ) => $( node ).attr( 'id' ) === control.panel ).first();
	for ( let level = 0; level < control.depth; level++ ) container = container.parent();
	return container.find( `:scope > ${ control.path }` ).filter( '[aria-expanded]:not([aria-controls])' ).first();
}
