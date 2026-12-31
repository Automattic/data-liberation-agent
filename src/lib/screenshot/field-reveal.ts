import type { Page } from 'playwright';
import { orElse } from '../failure-class.js';

// A compact header keeps its search field in the page, clipped to an icon. Its
// button opens no panel: it adds a class to an element around both, which the
// stylesheet widens the field by, and focuses the field. The page takes the
// class back when the field loses focus, or when the page beside it is pressed.
// Both halves are observed; a page that keeps its class is not recorded.

/** How long the page may take to give its classes back, after either way of leaving the field. */
const RESTORE_MS = 700;
const REMEMBER_MS = 1_500;

/** A press that focuses a text field already in the page, and changes classes of elements around both. */
export interface FieldReveal {
	/** Elements above the trigger, nearest first: levels up, and the class tokens only the open or only the resting state has. */
	ancestors: Array< { depth: number; add: string[]; remove: string[] } >;
}

type Globals = typeof globalThis & { __dlaFieldRest?: { trigger: Element; active: Element | null; rows: Array< { node: Element; classes: string[] } > } };

/** Read only, right before the press. `body` and `html` classes belong to the page, not to a control. */
export async function rememberFieldRest( page: Page, triggerSelector: string ): Promise< void > {
	await page.locator( triggerSelector ).first().evaluate( trigger => {
		const rows: Array< { node: Element; classes: string[] } > = [];
		for ( let node = trigger.parentElement; node && node !== document.body; node = node.parentElement ) rows.push( { node, classes: [ ...node.classList ] } );
		( globalThis as Globals ).__dlaFieldRest = { trigger, active: document.activeElement, rows };
	}, undefined, { timeout: REMEMBER_MS } ).catch( orElse( undefined ) );
}

/** What the press did to a field, once the page has shown that it undoes it. Leaves the page at rest. */
export async function observeFieldReveal( page: Page ): Promise< FieldReveal | undefined > {
	return page.evaluate( async restoreMs => {
		const globals = globalThis as Globals;
		const rest = globals.__dlaFieldRest;
		delete globals.__dlaFieldRest;
		const field = document.activeElement;
		const isField = ( node: Element | null ): node is HTMLInputElement | HTMLTextAreaElement =>
			node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement && /^(?:text|search)$/.test( node.type );
		if ( ! rest?.trigger.isConnected || ! isField( field ) || field === rest.active ) return undefined;
		const ancestors = rest.rows.flatMap( ( { node, classes }, index ) => {
			const now = [ ...node.classList ];
			const add = now.filter( token => ! classes.includes( token ) );
			const remove = classes.filter( token => ! now.includes( token ) );
			return add.length || remove.length ? [ { node, depth: index + 1, add, remove } ] : [];
		} );
		const owner = ancestors[ 0 ]?.node;
		// Replay finds the field by its place: the first text field of the nearest changed element.
		if ( ! owner || Array.from( owner.querySelectorAll( 'input,textarea' ) ).find( isField ) !== field ) return undefined;
		const restored = async () => {
			for ( const until = performance.now() + restoreMs; performance.now() < until; await new Promise( resolve => setTimeout( resolve, 50 ) ) )
				if ( rest.rows.every( ( { node, classes } ) => node.classList.length === classes.length && classes.every( token => node.classList.contains( token ) ) ) ) return true;
			return false;
		};
		field.blur();
		if ( ! await restored() ) {
			// Press what lies behind the field, such as its overlay, but never a control.
			const beside = [ 0.5, 0.75, 0.95 ].flatMap( y => [ 0.5, 0.05, 0.95 ].map( x => document.elementFromPoint( innerWidth * x, innerHeight * y ) ) )
				.find( node => node && ! node.closest( 'a,button,input,select,textarea,label,summary,iframe,video,audio,[onclick],[role=button],[role=link],[role=tab],[role^=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch]' ) );
			for ( const type of [ 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click' ] )
				beside?.dispatchEvent( new ( type.startsWith( 'pointer' ) ? PointerEvent : MouseEvent )( type, { bubbles: true, cancelable: true } ) );
			if ( ! beside || ! await restored() ) return undefined;
		}
		return { ancestors: ancestors.map( ( { node: _node, ...change } ) => change ) };
	}, RESTORE_MS ).catch( orElse( undefined ) );
}
