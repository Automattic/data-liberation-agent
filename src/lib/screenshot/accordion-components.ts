import type { Page } from 'playwright';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import { orElse } from '../failure-class.js';
import type { CapturedComponent } from './component-states.js';

// Some accordions mount an answer only while its item is open, and name no
// panel (`aria-controls`) for it. The markup at rest then holds the questions
// alone. The relation is proven by operating each item: one new element with
// content appears inside that item and goes away again. Exploration runs after
// the route's HTML is serialized, and still has to bring the group back to its
// resting state, because later probes read the same page.

const MAX_ACCORDIONS = 16;
const MAX_ITEMS = 24;
const SETTLE_MS = 1_500;

/** Presentation of one of the trigger's icons that differs between the two states. */
export interface AccordionIcon { index: number; name: 'class' | 'style'; open: string; closed: string }

export interface AccordionItem {
	open: boolean;
	/** Child-element indexes from the item down to the panel's slot. */
	path: number[];
	/** The slot is an authored element that stays in the page, empty, while closed. */
	slot: boolean;
	icons: AccordionIcon[];
}

/** An accordion whose panels mount on activation. Item `n`'s panel, when closed at rest, is the state `item-n`. */
export interface AccordionEvidence {
	/** Opening an item was observed to close the one already open. */
	exclusive: boolean;
	items: AccordionItem[];
}

type Exploration =
	| { status: 'captured'; accordion: AccordionEvidence; panels: Array< string | null >; triggers: string[]; group: string }
	| { status: 'unproven' | 'unrestored' | 'expired' };

/** Read only: groups of sibling items, each owning exactly one trigger that names no panel. */
async function accordionGroups( page: Page, skip: string | undefined ): Promise< string[] > {
	return page.evaluate( ( { skip, limit, maxItems } ) => {
		// tsx instruments nested functions with __name(); the built bundle does not.
		const scope = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
		if ( typeof scope.__name === 'undefined' ) scope.__name = fn => fn;
		const eligible = ( trigger: Element ) => trigger.matches( 'button,[role="button"]' ) &&
			! trigger.matches( '[aria-controls],[aria-haspopup],:disabled,[aria-disabled="true"]' ) &&
			! trigger.closest( 'a[href]' ) && ! ( trigger instanceof HTMLButtonElement && trigger.form && trigger.type !== 'button' ) &&
			window.__dlaPage.visible( trigger );
		const groups = new Set< Element >();
		for ( const trigger of document.querySelectorAll( '[aria-expanded]' ) ) {
			let item = trigger;
			while ( item.parentElement && item.parentElement.querySelectorAll( '[aria-expanded]' ).length === 1 ) item = item.parentElement;
			// A trigger that is its own item leaves no element to own the panel.
			if ( item !== trigger && item.parentElement && item.parentElement !== document.body ) groups.add( item.parentElement );
		}
		return [ ...groups ].filter( group => {
			const triggers = [ ...group.querySelectorAll( '[aria-expanded]' ) ];
			if ( triggers.length < 2 || triggers.length > maxItems || ! triggers.every( eligible ) ) return false;
			if ( group.closest( 'nav,header,dialog,[role="navigation"],[role="banner"],[role="dialog"],[role="menu"],[role="menubar"],[role="tablist"],[role="toolbar"]' ) ) return false;
			if ( skip && group.matches( skip ) ) return false;
			// Every trigger sits in its own child of the group.
			return new Set( triggers.map( trigger => [ ...group.children ].find( child => child.contains( trigger ) ) ) ).size === triggers.length;
		} ).slice( 0, limit ).map( group => window.__dlaPage.selectorPath( group, { stop: document.body, prefix: 'body > ', id: 'unique-target' } ) );
	}, { skip, limit: MAX_ACCORDIONS, maxItems: MAX_ITEMS } );
}

/** Page-side: open every item of one group, then prove the group is back at rest. */
const operateAccordion = async ( { selector, settleMs, budgetMs }: { selector: string; settleMs: number; budgetMs: number } ): Promise< Exploration > => {
	const scope = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
	if ( typeof scope.__name === 'undefined' ) scope.__name = fn => fn;
	const deadline = Date.now() + budgetMs;
	const group = document.querySelector( selector );
	if ( ! group ) return { status: 'unproven' };
	const wait = ( ms: number ) => new Promise( resolve => setTimeout( resolve, ms ) );
	const triggers = () => [ ...group.querySelectorAll< HTMLElement >( '[aria-expanded]' ) ];
	const expanded = ( index: number ) => triggers()[ index ]?.getAttribute( 'aria-expanded' ) === 'true';
	const itemOf = ( index: number ) => [ ...group.children ].find( child => child.contains( triggers()[ index ]! ) )!;
	const hasContent = ( element: Element ) => Boolean( element.textContent?.trim() || element.matches( 'img,video,audio,picture,svg,canvas' ) || element.querySelector( 'img,video,audio,picture,svg,canvas' ) );
	const route = location.href;
	// The resting state: what the group says, how it is laid out, and where the page is.
	const signature = () => {
		const origin = group.getBoundingClientRect();
		return JSON.stringify( [
			location.href, ( group as HTMLElement ).innerText, triggers().map( trigger => trigger.getAttribute( 'aria-expanded' ) ),
			[ group, ...group.children, ...triggers() ].map( element => {
				const rect = element.getBoundingClientRect();
				return [ rect.x - origin.x, rect.y - origin.y, rect.width, rect.height ].map( Math.round );
			} ),
		] );
	};
	const settled = async ( done: () => boolean ) => {
		const until = Date.now() + settleMs;
		let previous = '';
		let still = 0;
		while ( Date.now() < until ) {
			const markup = group.outerHTML + signature();
			still = markup === previous ? still + 1 : 0;
			previous = markup;
			// Two unchanged samples: an entrance or exit animation has finished.
			if ( still >= 2 && done() ) return true;
			await wait( 50 );
		}
		return done();
	};
	const resting = signature();
	const rest = triggers().map( trigger => trigger.getAttribute( 'aria-expanded' ) === 'true' );
	const restore = async () => {
		if ( location.href !== route ) return false;
		// Reopen before closing: in a single-open group the first closes the others.
		for ( const want of [ true, false ] ) for ( const [ index, open ] of rest.entries() ) {
			if ( open !== want || expanded( index ) === want ) continue;
			triggers()[ index ]?.click();
			await settled( () => expanded( index ) === want );
		}
		return settled( () => signature() === resting );
	};
	/** Elements of an item beside its trigger, and whether each holds content. */
	const contents = ( index: number ) => {
		const trigger = triggers()[ index ]!;
		return new Map( [ ...itemOf( index ).querySelectorAll( '*' ) ].filter( node => ! trigger.contains( node ) && ! node.contains( trigger ) ).map( node => [ node, hasContent( node ) ] ) );
	};
	const outermost = ( nodes: Element[] ) => nodes.filter( node => ! nodes.some( other => other !== node && other.contains( node ) ) );
	const pathOf = ( node: Element, item: Element ) => {
		const path: number[] = [];
		for ( let current = node; current !== item; current = current.parentElement! ) path.unshift( [ ...current.parentElement!.children ].indexOf( current ) );
		return path;
	};
	const icons = ( index: number ) => [ ...triggers()[ index ]!.querySelectorAll( 'svg' ) ].map( icon => ( { class: icon.getAttribute( 'class' ) ?? '', style: icon.getAttribute( 'style' ) ?? '' } ) );
	const iconChanges = ( open: ReturnType< typeof icons >, closed: ReturnType< typeof icons > ) => open.length !== closed.length ? [] :
		open.flatMap( ( icon, index ) => ( [ 'class', 'style' ] as const ).flatMap( name => icon[ name ] === closed[ index ]![ name ] ? [] : [ { index, name, open: icon[ name ], closed: closed[ index ]![ name ] } ] ) );
	const popup = '[role="menu"],[role="listbox"],[role="dialog"],[role="alertdialog"],[popover]';

	const items: AccordionItem[] = [];
	const panels: Array< string | null > = [];
	let proven = true;
	for ( const [ index, open ] of rest.entries() ) {
		if ( Date.now() > deadline ) return { status: 'expired' };
		const before = contents( index );
		const iconsBefore = icons( index );
		const item = itemOf( index );
		const paths = new Map( [ ...before.keys() ].map( node => [ node, pathOf( node, item ) ] ) );
		triggers()[ index ]!.click();
		await settled( () => expanded( index ) !== open );
		if ( open && expanded( index ) ) {
			// A group that always keeps one item open closes this one through another.
			const other = rest.findIndex( value => ! value );
			triggers()[ other ]?.click();
			await settled( () => ! expanded( index ) );
		}
		if ( location.href !== route || triggers().length !== rest.length || expanded( index ) === open || ! item.isConnected ) { proven = false; break; }
		const after = contents( index );
		// The panel is what holds content in the open state and nothing in the closed one.
		const [ shown, other ] = open ? [ before, after ] : [ after, before ];
		const found = outermost( [ ...shown ].filter( ( [ node, content ] ) => content && ! other.get( node ) ).map( ( [ node ] ) => node ) );
		const panel = found[ 0 ];
		if ( found.length !== 1 || ! panel || panel.matches( popup ) || ( ! open && ! window.__dlaPage.visible( panel ) ) ) { proven = false; break; }
		items.push( {
			open, path: open ? paths.get( panel )! : pathOf( panel, item ), slot: other.has( panel ),
			icons: open ? iconChanges( iconsBefore, icons( index ) ) : iconChanges( icons( index ), iconsBefore ),
		} );
		panels.push( open ? null : panel.outerHTML );
		if ( ! await restore() ) return { status: 'unrestored' };
	}
	let exclusive = false;
	if ( proven ) {
		// Whether items share one open slot is a second fact: open one while another is open.
		const second = rest.lastIndexOf( false );
		const first = rest.includes( true ) ? rest.indexOf( true ) : 0;
		if ( second >= 0 && second !== first ) {
			if ( ! expanded( first ) ) { triggers()[ first ]!.click(); await settled( () => expanded( first ) ); }
			const opened = expanded( first );
			triggers()[ second ]!.click();
			await settled( () => expanded( second ) );
			exclusive = opened && expanded( second ) && ! expanded( first );
		}
	}
	if ( ! await restore() ) return { status: 'unrestored' };
	if ( ! proven ) return { status: 'unproven' };
	return {
		status: 'captured', accordion: { exclusive, items }, panels, group: group.outerHTML,
		triggers: triggers().map( trigger => window.__dlaPage.selectorPath( trigger, { stop: document.body, prefix: 'body > ', id: 'unique-target' } ) ),
	};
};

/**
 * Capture every accordion whose panels mount on activation. A group whose items
 * mount nothing of their own is left out, for the later probes to classify. One
 * that could not be returned to its resting state is partial and never replayed.
 */
export async function exploreAccordions( page: Page, options: { skip?: string; deadline: number; components?: CapturedComponent[] } ): Promise< CapturedComponent[] > {
	await ensurePageHelpers( page );
	const recorded = options.components ?? [];
	const captured: CapturedComponent[] = [];
	const record = ( component: CapturedComponent ) => { captured.push( component ); recorded.push( component ); };
	const partial = ( selector: string, reason: string ) => record( { selector, kind: 'disclosure', initial: 'initial', states: [ { id: 'initial', html: '' } ], transitions: [], status: 'partial', reason } );
	const groups = await accordionGroups( page, options.skip ).catch( orElse( [] ) );
	for ( const selector of Array.isArray( groups ) ? groups : [] ) {
		const budgetMs = options.deadline - Date.now();
		if ( budgetMs <= 0 ) { partial( selector, 'component exploration limit' ); continue; }
		const observed = await page.evaluate( operateAccordion, { selector, settleMs: SETTLE_MS, budgetMs } ).catch( orElse< Exploration >( { status: 'unrestored' } ) );
		if ( observed.status !== 'captured' ) {
			if ( observed.status !== 'unproven' ) partial( selector, observed.status === 'expired' ? 'component exploration limit' : 'accordion exploration did not restore its resting state' );
			continue;
		}
		const { accordion, panels, triggers, group } = observed;
		const states = panels.flatMap( ( html, index ) => html === null ? [] : [ { id: `item-${ index }`, html } ] );
		record( {
			selector, kind: 'disclosure', initial: 'initial', accordion, status: 'captured',
			states: [ { id: 'initial', html: group }, ...states ],
			transitions: states.map( ( { id } ) => ( { from: 'initial', to: id, trigger: { selector: triggers[ Number( id.slice( 5 ) ) ]!, action: 'click' as const } } ) ),
		} );
	}
	return captured;
}
