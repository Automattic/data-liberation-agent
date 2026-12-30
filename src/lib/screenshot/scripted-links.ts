// src/lib/screenshot/scripted-links.ts
//
// Scripted links: href-less role=link targets that navigate, and plain buttons
// that open an HTTP(S) window, copy text or print. The copy loses the handler,
// so export lowers observed destinations to native `<a href>` elements (#1465)
// and records clipboard and print actions on the original buttons.
//
// A button that did nothing is pressed again, after every candidate had its first
// press, before export marks it inert: with the page scrolled away from both ends
// (a "back to top" button does nothing at the top), settled, and with the whole
// pointer sequence. Whatever the probe cannot judge stays unmarked: a button that
// sent a request, one beside form fields (it may wait for an answer) and one
// beside a button that works ("previous" on a first slide).
//
// Footer buttons repeat on every route, so the one-time chrome probe presses them
// (`probeInertFooterButtons`) and routes mark those with the same markup. Without
// that probe a route presses its own. Header and navigation buttons are left out.
//
// Two steps, split around the baseline serialization:
//
//   1. `stampScriptedLinkCandidates` numbers bounded candidates
//      before the initial document is serialized, so the stamp travels in the
//      captured HTML.
//   2. `probeScriptedLinks` runs after every baseline artifact, like the other
//      interaction probes, because clicking a client-routed link re-renders the
//      document. It clicks each stamped candidate, reads the destination from
//      the Navigation API's `navigate` event and cancels it, so the page never
//      leaves the captured document. The same click intercepts window.open and
//      observes whether it also acted on the source page. A runtime that re-rendered anyway is asked
//      to render the captured route again (`popstate`), and the candidates are
//      re-identified by their recorded signatures.
//
// `lowerScriptedLinks` applies one profile's observations to that profile's
// captured document; the export's ordinary route-link rewriting then maps the
// destination to its portable path.
//
// Probing is bounded per route profile; per-profile counts go to the manifest
// and the receipt's `scriptedLinks`. Lowering keeps the candidate's attributes
// and drops `role`; unresolved candidates stay as authored.
import * as cheerio from 'cheerio';
import type { Page } from 'playwright';
import { withEvaluateTimeout } from './page-helpers.js';
import { orElse } from '../failure-class.js';
import type { WindowOpenSeam } from './probe-guards.js';
import { SETTLE_WINDOWS } from './settle-windows.js';
import { PORTABLE_WIDGET_OWNERSHIP_SOURCE } from './portable-widget-ownership.js';

/** Stamp naming a candidate in the captured document; on a lowered anchor, its original tag. */
export const SCRIPTED_LINK_ATTRIBUTE = 'data-blocks-engine-capture-scripted-link';
const SCRIPTED_ACTION_ATTRIBUTE = 'data-blocks-engine-capture-action';
const INERT_CONTROL_ATTRIBUTE = 'data-blocks-engine-capture-inert-control';
/** Candidates probed per route profile; the rest are reported unresolved. */
export const SCRIPTED_LINK_LIMIT = 48;
/** Upper bound on one profile's probe, before route-deadline scaling. */
export const SCRIPTED_LINK_BUDGET_MS = 30_000;
/** How long a click may take to start its navigation (page transitions delay it). */
const NAVIGATION_WAIT_MS = 1_200;
/** How late the browser may report a request a press sent. */
const REQUEST_REPORT_MS = 250;
/** Upper bound on the footer buttons of the one-time chrome probe. */
const FOOTER_BUTTON_BUDGET_MS = 20_000;
/** Separate cap so speculative button clicks cannot crowd out role=link. */
const SCRIPTED_BUTTON_LIMIT = 8;
/** How long a re-rendered document may take to show the captured route again. */
const RESTORE_WAIT_MS = 3_000;
/** Elements that may become an `<a>` in place: transparent-content positions only. */
const LOWERABLE_TAGS = [ 'button', 'a', 'div', 'span', 'section', 'article', 'figure', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6' ];
/** Original tags whose UA `display` differs from an anchor's. */
const BLOCK_TAGS = new Set( [ 'div', 'section', 'article', 'figure', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6' ] );

export type ScriptedLinkUnresolvedReason =
	| 'no-navigation'
	| 'inert'
	| 'off-origin'
	| 'fragment'
	| 'reload-or-traverse'
	| 'new-window'
	| 'page-effect'
	| 'owned'
	| 'missing'
	| 'restore-failed'
	| 'budget'
	| 'unsupported';

type ScriptedButtonAction = { kind: 'copy-page-address' | 'print' } | { kind: 'copy-text'; text: string };

function normalizedAddress( value: string ): string | undefined {
	const url = URL.parse( value );
	if ( ! url || ! /^https?:$/.test( url.protocol ) ) return undefined;
	url.hash = '';
	url.pathname = url.pathname.replace( /\/$/, '' );
	return url.href.replace( /%[a-f\d]{2}/gi, token => token.toUpperCase() );
}

/** One profile's observations, recorded on the manifest entry under its profile id. */
export interface ScriptedLinkEvidence {
	candidates: number;
	resolved: number;
	unresolved: number;
	/** Stamp index → absolute destination observed for that element. */
	links: Record< string, string >;
	/** Stamp index → observed action on a button. */
	actions?: Record< string, ScriptedButtonAction >;
	/** Stamps of buttons that did nothing on either press. */
	inert?: string[];
	/** Subset of links whose activation opened a separate window. */
	newWindows?: string[];
	/** Stamp index → resting button styles that a change of tag would lose. */
	buttonStyles?: Record< string, string >;
	reasons?: Partial< Record< ScriptedLinkUnresolvedReason, number > >;
}

/**
 * Browser-side candidate list, shared by stamping and probing so both name the
 * same elements: `[role=link]` without an `href`, in a position an anchor can
 * take, plus eligible plain buttons outside the site's shared header, whose
 * controls are probed once for all routes. Exclude candidates nested in other
 * controls or containing interactive content. Of nested scripted links, the
 * outermost is the candidate.
 */
const CANDIDATES_SOURCE = `(tags, runtimeOwned) => Array.from(document.querySelectorAll('[role="link"],button')).filter((element) => {
	if (element.localName === 'button') {
		if (runtimeOwned(element) || element.form && element.type !== 'button') return false;
		if (element.matches(':disabled,[aria-disabled="true"],[aria-haspopup],[aria-expanded],[aria-controls],[aria-pressed],[aria-selected],[aria-checked],[popovertarget],[commandfor]')) return false;
		if (element.hasAttribute('role') && !element.matches('[role="button"],[role="link"]')) return false;
		if (element.closest('header,nav,[role="banner"],[role="navigation"],[role="tablist"],[role="menu"],[role="listbox"],dialog,[role="dialog"],[hidden],[inert]')) return false;
		const labelled = (element.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent || '').join(' ').trim();
		const label = labelled || element.getAttribute('aria-label') || element.textContent.trim() || element.title;
		if (/\\b(?:log[ -]?in|sign[ -]?in|sign[ -]?up)\\b/i.test(label)) return false;
		if (!element.getClientRects().length || getComputedStyle(element).visibility !== 'visible') return false;
	}
	if (!tags.includes(element.localName)) return false;
	if (element.hasAttribute('href')) return false;
	if (element.parentElement && element.parentElement.closest('a[href],area[href],button,label,summary,[role="link"],[role="button"]')) return false;
	return !element.querySelector('a[href],area[href],button,input,select,textarea,iframe,label,summary,[role="button"],[tabindex]');
})`;

const FOOTER = 'footer:not(main footer,article footer),[role="contentinfo"]';

// An open popup takes the rest of the page out of the tab order, so that is no part of a button's identity.
const SIGNATURE_SOURCE = `(element) => {
	if (element.localName !== 'button') return element.localName + '|' + (element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
	const identity = (node) => node.nodeType === 1 ? [node.localName,
		Array.from(node.attributes).filter(({name}) => !name.startsWith('data-blocks-engine-') && !name.startsWith('data-lib-') && !name.includes('tabindex')).map(({name, value}) => [name, value]).sort(),
		Array.from(node.childNodes, identity)] : node.nodeValue;
	return 'button|' + JSON.stringify(identity(element));
}`;

/**
 * Number every scripted-link candidate before a document is serialized and
 * return each stamp's signature, so the probe can re-identify them after a
 * runtime replaced the nodes. Stamping is additive: `previous` stamps that
 * still name an element with the same signature keep their number, and
 * candidates rendered since (scroll reveals, width changes) are appended.
 */
export async function stampScriptedLinkCandidates( page: Page, timeoutMs = 5_000, previous: readonly string[] = [], within?: string ): Promise< string[] > {
	try {
		return await withEvaluateTimeout( page.evaluate( ( { attribute, tags, candidatesSource, signatureSource, runtimeSource, limit, buttonLimit, footer, within, previous } ) => {
			const runtimeOwned = new Function( `return (${ runtimeSource })` )();
			const candidates = ( new Function( `return (${ candidatesSource })` )() as ( tags: string[], owned: unknown ) => Element[] )( tags, runtimeOwned ).filter( element => ! within || element.closest( within ) );
			const signature = new Function( `return (${ signatureSource })` )() as ( element: Element ) => string;
			const known = previous.slice();
			const kept = new Set< Element >();
			const used = new Set< string >();
			for ( const element of candidates ) {
				const index = element.getAttribute( attribute );
				if ( index !== null && /^\d+$/.test( index ) && Number( index ) < known.length && ! used.has( index ) && known[ Number( index ) ] === signature( element ) ) {
					used.add( index );
					kept.add( element );
				}
			}
			for ( const stamped of Array.from( document.querySelectorAll( `[${ attribute }]` ) ) ) {
				if ( ! kept.has( stamped ) ) stamped.removeAttribute( attribute );
			}
			const buttons = new Set( known.filter( value => value.startsWith( 'button|' ) ) );
			const plainButtons = candidates.filter( element => element.localName === 'button' );
			if ( plainButtons.length > buttonLimit ) {
				const identity = ( element: Element ) => [ element.id, element.className, element.getAttribute( 'aria-label' ), element.getAttribute( 'title' ),
					...( element.getAttribute( 'aria-labelledby' ) ?? '' ).split( /\s+/ ).map( id => document.getElementById( id )?.textContent ),
				].join( ' ' );
				const share = /(?:^|[^a-z])shar(?:es?|ing)(?:[^a-z]|$)/i;
				const groups = new Map< Element, Element[] >();
				for ( const button of plainButtons ) {
					for ( let group = button.parentElement; group && group !== document.body; group = group.parentElement ) {
						const members = groups.get( group ) ?? [];
						members.push( button );
						groups.set( group, members );
					}
				}
				const shareButtons = new Set< Element >();
				const iconRowButtons = new Set< Element >();
				for ( const [ group, members ] of groups ) {
					if ( members.length < 2 || members.length > buttonLimit ) continue;
					if ( share.test( identity( group ) ) || members.some( button => share.test( `${ identity( button ) } ${ button.textContent }` ) ) ) {
						for ( const button of members ) shareButtons.add( button );
					} else if ( members.length >= 3 && members.every( button => ! button.textContent?.trim() && button.querySelector( 'svg,img' ) ) ) {
						// Icon rows can have localized labels or no group name.
						for ( const button of members ) iconRowButtons.add( button );
					}
				}
				// Rank within the button slots; keep role=link slots unchanged.
				const priority = ( button: Element ) => button.closest( footer ) ? -1 : shareButtons.has( button ) ? 3 : iconRowButtons.has( button ) ? 2
					: Number( /(?:^|[^a-z])(?:copy|print|shares?|sharing)(?:[^a-z]|$)/i.test( `${ identity( button ) } ${ button.textContent }` ) );
				plainButtons.sort( ( a, b ) => priority( b ) - priority( a ) );
				let next = 0;
				for ( let i = 0; i < candidates.length; i++ ) if ( candidates[ i ].localName === 'button' ) candidates[ i ] = plainButtons[ next++ ];
			}
			for ( const element of candidates ) {
				if ( kept.has( element ) ) continue;
				const value = signature( element );
				if ( element.localName === 'button' ) {
					// Do not guess a destination for indistinguishable copies: their
					// listeners (or delegated context) may still differ.
					if ( buttons.size >= buttonLimit || buttons.has( value ) ) continue;
					buttons.add( value );
				} else if ( known.length - buttons.size >= limit ) continue;
				element.setAttribute( attribute, String( known.length ) );
				known.push( value );
			}
			return known;
		}, { attribute: SCRIPTED_LINK_ATTRIBUTE, tags: LOWERABLE_TAGS, candidatesSource: CANDIDATES_SOURCE, signatureSource: SIGNATURE_SOURCE, runtimeSource: PORTABLE_WIDGET_OWNERSHIP_SOURCE, limit: SCRIPTED_LINK_LIMIT, buttonLimit: SCRIPTED_BUTTON_LIMIT, footer: FOOTER, within, previous: [ ...previous ] } ), timeoutMs );
	} catch {
		return [ ...previous ];
	}
}

/**
 * Observe same-origin route changes, popup-only activations, and standalone
 * clipboard and print actions without performing them. Buttons are never lowered for an in-page
 * navigation. Bounded by `budgetMs`; unvisited candidates report `budget`.
 * With `inertFooterButtons`, the chrome probe's result, footer buttons are not pressed.
 */
export async function probeScriptedLinks( page: Page, signatures: readonly string[], budgetMs = SCRIPTED_LINK_BUDGET_MS, skip?: string, inertFooterButtons?: readonly string[] ): Promise< ScriptedLinkEvidence > {
	const empty = ( reason?: ScriptedLinkUnresolvedReason ): ScriptedLinkEvidence => ( {
		candidates: signatures.length, resolved: 0, unresolved: signatures.length, links: {},
		...( reason && signatures.length ? { reasons: { [ reason ]: signatures.length } } : {} ),
	} );
	if ( signatures.length === 0 ) return empty();
	const requests: number[] = [];
	const onRequest = () => { requests.push( Date.now() ); };
	page.on( 'request', onRequest );
	const observed = await withEvaluateTimeout( page.evaluate( async ( { attribute, tags, candidatesSource, signatureSource, runtimeSource, signatures, budgetMs, navigationWaitMs, inertWaitMs, scrollSettleMs, requestReportMs, restoreWaitMs, skip, footer, inertFooterButtons } ) => {
		// tsx instruments nested functions with __name(); the built bundle does not.
		const globalWithName = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
		if ( typeof globalWithName.__name === 'undefined' ) globalWithName.__name = ( fn ) => fn;
		type NavigateEvent = Event & { navigationType?: string; destination?: { url: string; sameDocument?: boolean } };
		const navigation = ( window as unknown as { navigation?: EventTarget } ).navigation;
		const links: Record< string, string > = {};
		const buttonActions: Record< string, { copied: string } | { print: true } > = {};
		const reasons: Record< string, number > = {};
		const newWindows: string[] = [];
		const inert: string[] = [];
		let unmoved: Array< { index: number; pressed: Array< [ number, number ] >; beside: number[] } > = [];
		const buttonStyles: Record< string, string > = {};
		const count = ( reason: string, by = 1 ) => { reasons[ reason ] = ( reasons[ reason ] ?? 0 ) + by; };
		if ( ! navigation ) return { links, reasons: { unsupported: signatures.length } };
		const candidates = new Function( `return (${ candidatesSource })` )() as ( tags: string[], owned: unknown ) => Element[];
		const runtimeOwned = new Function( `return (${ runtimeSource })` )() as ( element: Element ) => boolean;
		const signature = new Function( `return (${ signatureSource })` )() as ( element: Element ) => string;
		const sleep = ( ms: number ) => new Promise( resolve => setTimeout( resolve, ms ) );
		const frames = () => new Promise( resolve => requestAnimationFrame( () => requestAnimationFrame( resolve ) ) );
		// The captured route renders the same candidates in the same order.
		const restamp = (): boolean => {
			const list = candidates( tags, runtimeOwned ).slice( 0, signatures.length );
			if ( list.length !== signatures.length || list.some( ( element, index ) => signature( element ) !== signatures[ index ] ) ) return false;
			list.forEach( ( element, index ) => element.setAttribute( attribute, String( index ) ) );
			return true;
		};
		// Otherwise (another surface added or hid candidates) the nth element
		// with this signature is the nth recorded one, when the counts agree.
		const occurrence = ( index: number ): Element | null => {
			const wanted = signatures[ index ];
			const recorded = signatures.filter( value => value === wanted ).length;
			const current = candidates( tags, runtimeOwned ).filter( element => signature( element ) === wanted );
			if ( current.length !== recorded ) return null;
			const element = current[ signatures.slice( 0, index ).filter( value => value === wanted ).length ] ?? null;
			element?.setAttribute( attribute, String( index ) );
			return element;
		};
		const find = ( index: number ): Element | null => {
			const stamped = document.querySelector( `[${ attribute }="${ index }"]` );
			if ( stamped && stamped.isConnected && signature( stamped ) === signatures[ index ] ) return stamped;
			return restamp() ? document.querySelector( `[${ attribute }="${ index }"]` ) : occurrence( index );
		};

		let armed = false;
		let destination: { url: string; type: string; sameDocument: boolean } | undefined;
		let windows = 0;
		let popupUrl: string | undefined;
		let pageEffect = false;
		let activation = 0;
		let blockedAction = false;
		let prints = 0;
		let writes: Array< { text?: string } > = [];
		const markEffect = () => { if ( armed ) pageEffect = true; };
		const blockAction = () => { if ( armed ) blockedAction = pageEffect = true; };
		const recordWrite = ( text?: string ) => {
			const write = { text };
			if ( armed ) { writes.push( write ); markEffect(); }
			return write;
		};
		const onNavigate = ( event: Event ) => {
			const navigate = event as NavigateEvent;
			// A router saving state on the current entry (scroll restoration)
			// before it pushes is not a navigation; let it through.
			if ( navigate.navigationType === 'replace' && navigate.destination?.sameDocument && navigate.destination.url === location.href ) return;
			if ( armed && ! destination && navigate.destination ) {
				destination = { url: navigate.destination.url, type: navigate.navigationType ?? 'push', sameDocument: navigate.destination.sameDocument === true };
			}
			// Keep the captured document; a same-document push is cancelled too,
			// so the address bar never moves.
			if ( event.cancelable ) event.preventDefault();
		};
		const undo: Array< () => void > = [];
		const trap = ( object: object, name: string, value: unknown ) => {
			const descriptor = Object.getOwnPropertyDescriptor( object, name );
			try {
				Object.defineProperty( object, name, descriptor && ! descriptor.configurable ? { value } : { configurable: true, writable: true, value } );
				undo.push( () => { if ( descriptor ) Object.defineProperty( object, name, descriptor ); else Reflect.deleteProperty( object, name ); } );
				return true;
			} catch { return false; }
		};
		const open = ( url?: unknown, target?: string, features?: string ) => {
			if ( ! armed ) return null;
			windows++;
			const openedAt = activation;
			const setLocation = ( value: unknown ) => {
				if ( ! armed || activation !== openedAt ) return;
				popupUrl = undefined;
				if ( value == null || String( value ).trim() === '' ) return;
				try {
					const parsed = new URL( String( value ), document.baseURI );
					if ( parsed.protocol === 'http:' || parsed.protocol === 'https:' ) popupUrl = parsed.href;
				} catch { /* Not a navigable URL. */ }
			};
			setLocation( url );
			if ( target && ( /^_(?:self|parent|top|unfencedtop)$/i.test( target ) || Array.from( document.querySelectorAll( 'iframe[name]' ) ).some( frame => frame.getAttribute( 'name' ) === target ) ) ) markEffect();
			if ( /(?:^|,)\s*(?:noopener|noreferrer)\s*(?:=\s*(?:yes|true|1)\s*)?(?:,|$)/i.test( features ?? '' ) ) return null;
			const location = { assign: setLocation, replace: setLocation, set href( value: string ) { setLocation( value ); } };
			return { get location() { return location; }, set location( value: unknown ) { setLocation( value ); },
				focus() {}, close: markEffect, closed: false, opener: null,
				document: { open: markEffect, write: markEffect, writeln: markEffect, close: markEffect } };
		};
		const stopSubmit = ( event: Event ) => { blockAction(); event.preventDefault(); };
		const shownDialogs = () => Array.from( document.querySelectorAll( 'dialog[open],[role="dialog"],[role="alertdialog"]' ) ).filter( element => element.checkVisibility( { visibilityProperty: true } ) );
		const selectedText = () => {
			const field = document.activeElement;
			if ( field instanceof HTMLInputElement && field.type === 'password' ) return undefined;
			if ( field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ) {
				const { selectionStart, selectionEnd, value } = field;
				return selectionStart !== null && selectionEnd !== null && selectionStart !== selectionEnd ? value.slice( selectionStart, selectionEnd ) : value;
			}
			return document.getSelection()?.toString();
		};
		const trapEffects = () => {
			const traps = [
				trap( window, 'alert', blockAction ), trap( window, 'confirm', () => { blockAction(); return false; } ),
				trap( window, 'prompt', () => { blockAction(); return null; } ),
				trap( window, 'print', () => { if ( armed ) prints++; markEffect(); } ),
				trap( HTMLFormElement.prototype, 'submit', blockAction ),
				...( [ 'show', 'showModal' ] as const ).map( name => {
					const show = HTMLDialogElement.prototype[ name ];
					return trap( HTMLDialogElement.prototype, name, function ( this: HTMLDialogElement ) { blockAction(); show.call( this ); } );
				} ),
				trap( document, 'execCommand', ( ...args: Parameters< Document['execCommand'] > ) => {
					if ( ! /^(copy|cut|paste)$/i.test( args[ 0 ] ) ) return execCommand.apply( document, args );
					if ( armed && /^copy$/i.test( args[ 0 ] ) ) { recordWrite( selectedText() ); return true; }
					blockAction();
					return false;
				} ),
			];
			if ( navigator.clipboard ) {
				traps.push(
					trap( navigator.clipboard, 'writeText', async ( text: string ) => { recordWrite( String( text ) ); } ),
					trap( navigator.clipboard, 'write', async ( items: ClipboardItem[] ) => {
						const write = recordWrite();
						const textItems = items.filter( item => item.types.includes( 'text/plain' ) );
						if ( textItems.length === 1 ) {
							try { write.text = await ( await textItems[ 0 ].getType( 'text/plain' ) ).text(); } catch { /* No readable plain text. */ }
						}
					} ),
				);
			}
			return traps.every( Boolean );
		};
		const execCommand = document.execCommand;
		const deadline = performance.now() + budgetMs;
		const route = location.href;
		// Ask a client router to render the captured route again and wait until
		// candidate `index` can be found.
		const restore = async ( index: number ): Promise< boolean > => {
			if ( location.href !== route ) {
				try { history.replaceState( history.state, '', route ); } catch { /* cancelled */ }
			}
			window.dispatchEvent( new PopStateEvent( 'popstate', { state: history.state } ) );
			const restoring = performance.now();
			while ( performance.now() - restoring < restoreWaitMs ) {
				await frames();
				if ( find( index ) ) return quiet( restoring + restoreWaitMs ).then( () => true );
				await sleep( 25 );
			}
			return false;
		};
		// A re-render finishes before its handlers answer clicks: wait until
		// the body stops mutating (bounded).
		const quiet = ( until: number ) => new Promise< void >( resolve => {
			let timer = setTimeout( done, 150 );
			const observer = new MutationObserver( () => { clearTimeout( timer ); timer = setTimeout( done, 150 ); } );
			const cap = setTimeout( done, Math.max( 0, until - performance.now() ) );
			observer.observe( document.body, { subtree: true, childList: true, attributes: true } );
			function done() { observer.disconnect(); clearTimeout( timer ); clearTimeout( cap ); resolve(); }
		} );
		const restingStyle = ( element: Element ) => {
			const style = getComputedStyle( element );
			// Capture resting styles, not a fixed rectangle: auto dimensions and
			// flex/grid participation should still follow the surrounding layout.
			const box = [ 'display', 'box-sizing', 'appearance', 'padding', 'margin', 'border-width', 'border-style', 'border-color', 'border-radius', 'background', 'box-shadow', 'color', 'font-family', 'font-size', 'font-style', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-decoration', 'text-transform', 'white-space', 'vertical-align', 'cursor', 'align-items', 'justify-content', 'gap' ];
			const sizing = [ 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'flex', 'align-self' ];
			const typed = element.computedStyleMap();
			return [ ...box.map( name => [ name, style.getPropertyValue( name ) ] ), ...sizing.map( name => [ name, typed.get( name )?.toString() ] ) ];
		};
		// Only what the button would lose as a link in its place: rules that name
		// the tag, and the browser's own button styles.
		const buttonStyle = ( element: Element ) => {
			const link = document.createElement( 'a' );
			for ( const { name, value } of Array.from( element.attributes ) ) link.setAttribute( name, value );
			link.href = location.href;
			link.append( ...Array.from( element.childNodes, node => node.cloneNode( true ) ) );
			const own = restingStyle( element );
			element.after( link );
			const lowered = new Map( restingStyle( link ) as Array< [ string, string | undefined ] > );
			link.remove();
			return own.filter( ( [ name, value ] ) => value && lowered.get( name! ) !== value ).map( ( [ name, value ] ) => `${ name }:${ value };` ).join( '' );
		};
		// A quiet route link may be retried after the document settles. Do not
		// retry speculative button clicks, which may be real page controls.
		const click = async ( index: number, button: boolean ) => {
			for ( let attempt = 0; attempt < 2; attempt++ ) {
				const element = find( index );
				if ( ! element ) return { element, seen: undefined };
				destination = undefined;
				activation++;
				windows = 0;
				popupUrl = undefined;
				pageEffect = false;
				blockedAction = false;
				prints = 0;
				writes = [];
				let ownEffect = false;
				const dialogs = new Set( button ? shownDialogs() : [] );
				const checkMutations = () => {
					markEffect();
					if ( button && shownDialogs().some( dialog => ! dialogs.has( dialog ) ) ) blockAction();
				};
				const mutations = new MutationObserver( checkMutations );
				const focus = document.activeElement;
				const state = history.state;
				const scroll = [ scrollX, scrollY ];
				const styles = button ? buttonStyle( element ) : undefined;
				mutations.observe( document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true } );
				armed = true;
				try {
					const until = Math.min( deadline, performance.now() + navigationWaitMs );
					try { ( element as HTMLElement ).click(); } catch { blockAction(); }
					if ( mutations.takeRecords().length ) checkMutations();
					ownEffect = pageEffect;
					// Confirmation can precede an asynchronous clipboard write, and a
					// navigation can follow one. Keep observing across DOM mutations.
					while ( ! destination && performance.now() < until ) await sleep( 25 );
					if ( mutations.takeRecords().length ) checkMutations();
					if ( focus !== document.activeElement || history.state !== state || scroll[ 0 ] !== scrollX || scroll[ 1 ] !== scrollY ) markEffect();
				} finally {
					armed = false;
					mutations.disconnect();
				}
				const seen = destination as { url: string; type: string; sameDocument: boolean } | undefined;
				// What an earlier press started can still end during this one. A button
				// that opened an address and changed nothing as it was pressed gets a
				// second press once the page is quiet.
				if ( button && windows && pageEffect && ! ownEffect && ! blockedAction && ! writes.length && ! prints && attempt === 0 && performance.now() + navigationWaitMs + 1_000 < deadline ) {
					await quiet( performance.now() + 1_000 );
					continue;
				}
				if ( button || seen || windows || attempt > 0 || performance.now() + navigationWaitMs + 300 > deadline ) return { element, seen, styles };
				await quiet( performance.now() + 300 );
			}
			return { element: null, seen: undefined };
		};
		// A press can wait for an answer, or for the button beside it.
		const regionOf = ( element: Element ) => element.closest( 'form,fieldset,[role="form"],[role="search"],section,article,main,footer' ) ?? document.body;
		const alone = ( element: Element ) => {
			const region = regionOf( element );
			return ! region.matches( 'form,fieldset,[role="form"],[role="search"]' ) && ! region.querySelector( 'input:not([type="hidden"]),select,textarea,[contenteditable]:not([contenteditable="false"])' );
		};
		const beside = ( element: Element ) => {
			const region = regionOf( element );
			const group = element.parentElement?.parentElement;
			return Array.from( ( group && region.contains( group ) ? group : region ).querySelectorAll( 'button,[role="button"]' ) ).filter( other => other !== element );
		};
		// Whether nothing at all happens while `press` is awaited. Unlike `click`,
		// this also counts what leaves no trace in the document, except requests: a
		// page can freeze or replace `fetch`, so the caller sees those in the browser.
		const nothingHappens = async ( press: () => void, unscrolled: Map< Node, Map< string, string | null > > ) => {
			let acted = false;
			const act = () => { acted = true; };
			const calls = undo.length;
			const passOn = ( object: object, name: string ) => {
				const native = ( object as Record< string, unknown > )[ name ];
				return typeof native !== 'function' || trap( object, name, function ( this: unknown, ...args: unknown[] ) { act(); return native.apply( this, args ); } );
			};
			// What scrolling started can still end now: an attribute back at its value before the scroll.
			const judge = ( records: MutationRecord[] ) => {
				if ( records.some( ( { target, attributeName: name } ) => {
					const before = name ? unscrolled.get( target )?.get( name ) : undefined;
					const now = name ? ( target as Element ).getAttribute( name ) : undefined;
					// Removing the last class leaves `class=""`.
					return ! name || before === undefined || before !== now && ! ( [ 'class', 'style' ].includes( name ) && ! before && ! now );
				} ) ) act();
			};
			const observer = new MutationObserver( judge );
			const events = [ 'toggle', 'input', 'change', 'play', 'pause', 'volumechange', 'fullscreenchange', 'scroll' ];
			const focus = document.activeElement;
			const state = history.state;
			destination = undefined;
			activation++;
			windows = prints = 0;
			writes = [];
			pageEffect = blockedAction = false;
			try {
				const observable = [
					passOn( WebSocket.prototype, 'send' ),
					passOn( HTMLInputElement.prototype, 'click' ), passOn( HTMLInputElement.prototype, 'showPicker' ), passOn( HTMLMediaElement.prototype, 'play' ), passOn( Element.prototype, 'requestFullscreen' ), passOn( Navigator.prototype, 'share' ),
					...[ window, Element.prototype ].flatMap( object => [ 'scroll', 'scrollTo', 'scrollBy' ].map( name => passOn( object, name ) ) ), passOn( Element.prototype, 'scrollIntoView' ),
				].every( Boolean );
				if ( ! observable ) return false;
				for ( const root of [ document, ...Array.from( document.querySelectorAll( '*' ), element => element.shadowRoot ) ] ) if ( root ) observer.observe( root, { subtree: true, childList: true, attributes: true, characterData: true } );
				for ( const type of events ) window.addEventListener( type, act, true );
				armed = true;
				try { press(); } catch { act(); }
				for ( const until = performance.now() + inertWaitMs; ! acted && performance.now() < until; ) await sleep( 25 );
				judge( observer.takeRecords() );
				return ! acted && ! destination && ! windows && ! prints && ! writes.length && ! blockedAction
					&& focus === document.activeElement && state === history.state && location.href === route;
			} finally {
				armed = false;
				observer.disconnect();
				for ( const type of events ) window.removeEventListener( type, act, true );
				for ( const restoreMethod of undo.splice( calls ).reverse() ) restoreMethod();
			}
		};
		const pressLikeVisitor = ( element: Element ) => {
			const { left, top, width, height } = element.getBoundingClientRect();
			const touch = matchMedia( '(pointer: coarse)' ).matches;
			const at = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: left + width / 2, clientY: top + height / 2 };
			const pointer = ( type: string, buttons: number ) => element.dispatchEvent( new PointerEvent( type, { ...at, buttons, isPrimary: true, pointerId: 1, pointerType: touch ? 'touch' : 'mouse' } ) );
			const finger = ( type: string, touches: Touch[], changedTouches: Touch[] ) => element.dispatchEvent( new TouchEvent( type, { bubbles: true, cancelable: true, composed: true, touches, targetTouches: touches, changedTouches } ) );
			const contact = touch && typeof Touch === 'function' ? [ new Touch( { identifier: 1, target: element, clientX: at.clientX, clientY: at.clientY } ) ] : undefined;
			pointer( 'pointerover', 0 );
			element.dispatchEvent( new MouseEvent( 'mouseover', at ) );
			pointer( 'pointerdown', 1 );
			if ( contact ) finger( 'touchstart', contact, contact );
			element.dispatchEvent( new MouseEvent( 'mousedown', { ...at, buttons: 1 } ) );
			pointer( 'pointerup', 0 );
			if ( contact ) finger( 'touchend', [], contact );
			element.dispatchEvent( new MouseEvent( 'mouseup', at ) );
			( element as HTMLElement ).click();
		};
		// Press buttons that seemed to do nothing once more. Returns those that still
		// do nothing, when each was pressed, and the buttons beside it.
		const stayInert = async ( candidates: Array< { index: number; pressed: Array< [ number, number ] > } > ) => {
			const dead = new Map< Element, typeof candidates[ number ] >();
			const result = () => Array.from( dead, ( [ element, { index, pressed } ] ) => ( { index, pressed, beside: beside( element ).map( other => dead.get( other )?.index ?? -1 ) } ) );
			if ( ! candidates.length || performance.now() + requestReportMs + scrollSettleMs + inertWaitMs > deadline ) return result();
			// Images the scroll loads must not count as requests of the last press.
			await sleep( requestReportMs );
			const from = [ scrollX, scrollY ];
			const unscrolled = new Map< Node, Map< string, string | null > >();
			const remember = ( records: MutationRecord[] ) => {
				for ( const { target, attributeName, oldValue } of records ) {
					if ( ! attributeName ) continue;
					const values = unscrolled.get( target ) ?? new Map< string, string | null >();
					if ( ! values.has( attributeName ) ) values.set( attributeName, oldValue );
					unscrolled.set( target, values );
				}
			};
			const scrolling = new MutationObserver( remember );
			scrolling.observe( document, { subtree: true, attributes: true, attributeOldValue: true } );
			window.scrollTo( { left: from[ 0 ], top: ( document.documentElement.scrollHeight - innerHeight ) / 2, behavior: 'instant' } );
			await sleep( scrollSettleMs );
			await quiet( performance.now() + 1_000 );
			remember( scrolling.takeRecords() );
			scrolling.disconnect();
			for ( const { index, pressed } of candidates ) {
				const element = find( index );
				const since = Date.now();
				if ( performance.now() + inertWaitMs > deadline ) break;
				if ( element && alone( element ) && await nothingHappens( () => pressLikeVisitor( element ), unscrolled ) ) dead.set( element, { index, pressed: [ ...pressed, [ since, Date.now() ] ] } );
			}
			window.scrollTo( { left: from[ 0 ], top: from[ 1 ], behavior: 'instant' } );
			return result();
		};
		try {
			// A runtime may have frozen `window.open`; the seam installed before it started still answers.
			const seam = ( window as unknown as { __dlaWindowOpen?: WindowOpenSeam } ).__dlaWindowOpen;
			if ( seam ) {
				const previous = seam.handler;
				seam.handler = open as WindowOpenSeam[ 'handler' ];
				undo.push( () => { seam.handler = previous; } );
			}
			if ( ! trap( window, 'open', open ) && ! seam || ! trapEffects() ) return { links, reasons: { unsupported: signatures.length } };
			navigation.addEventListener( 'navigate', onNavigate );
			window.addEventListener( 'submit', stopSubmit, true );
			// An earlier probe may have left the router showing another route
			// under the captured address.
			if ( ! signatures.some( ( _value, index ) => find( index ) ) && ! ( await restore( 0 ) ) ) return { links, reasons: { 'restore-failed': signatures.length } };
			const quietButtons: Parameters< typeof stayInert >[ 0 ] = [];
			for ( let index = 0; index < signatures.length; index++ ) {
				if ( performance.now() + navigationWaitMs > deadline ) { count( 'budget', signatures.length - index ); break; }
				const button = signatures[ index ].startsWith( 'button|' );
				const candidate = find( index );
				if ( candidate && button && ( runtimeOwned( candidate ) || skip && candidate.closest( skip ) ) ) { count( 'owned' ); continue; }
				if ( inertFooterButtons && candidate && button && candidate.closest( footer ) ) {
					const dead = inertFooterButtons.includes( signatures[ index ] );
					if ( dead ) inert.push( String( index ) );
					count( dead ? 'inert' : 'owned' );
					continue;
				}
				if ( button ) await quiet( Math.min( deadline, performance.now() + 1_000 ) );
				const since = Date.now();
				const { element, seen, styles } = await click( index, button );
				if ( ! element ) { count( 'missing' ); continue; }
				if ( windows ) {
					if ( seen || pageEffect ) count( 'page-effect' );
					else if ( windows !== 1 || ! popupUrl ) count( 'new-window' );
					else {
						const key = String( index );
						links[ key ] = popupUrl;
						newWindows.push( key );
						if ( styles ) buttonStyles[ key ] = styles;
					}
				} else if ( button && ! seen && ! blockedAction && location.href === route && writes.length === 1 && writes[ 0 ].text && ! prints ) {
					buttonActions[ String( index ) ] = { copied: writes[ 0 ].text };
				} else if ( button && ! seen && ! blockedAction && location.href === route && prints === 1 && ! writes.length ) {
					buttonActions[ String( index ) ] = { print: true };
				} else if ( button && ( seen || pageEffect ) ) count( 'page-effect' );
				else if ( ! seen ) {
					if ( button ) quietButtons.push( { index, pressed: [ [ since, Date.now() ] ] } );
					else count( 'no-navigation' );
				}
				else if ( seen.type === 'reload' || seen.type === 'traverse' ) count( 'reload-or-traverse' );
				else {
					let target: URL | undefined;
					try { target = new URL( seen.url ); } catch { /* not a URL */ }
					const here = new URL( route );
					if ( ! target || target.origin !== here.origin ) count( 'off-origin' );
					else if ( target.hash && target.pathname === here.pathname && target.search === here.search ) count( 'fragment' );
					else links[ String( index ) ] = target.href;
				}
				// A runtime may have rendered the destination despite the cancel.
				// Ask it to render the captured route again before the next click.
				if ( ( seen || ! element.isConnected || location.href !== route ) && index + 1 < signatures.length && ! ( await restore( index + 1 ) ) ) {
					count( 'restore-failed', signatures.length - index - 1 );
					break;
				}
			}
			unmoved = await stayInert( quietButtons );
			if ( quietButtons.length ) count( 'no-navigation', quietButtons.length );
		} finally {
			navigation.removeEventListener( 'navigate', onNavigate );
			window.removeEventListener( 'submit', stopSubmit, true );
			for ( const restoreMethod of undo.reverse() ) restoreMethod();
		}
		return { links, reasons, newWindows, buttonStyles, buttonActions, inert, unmoved, route };
	}, {
		attribute: SCRIPTED_LINK_ATTRIBUTE, tags: LOWERABLE_TAGS, candidatesSource: CANDIDATES_SOURCE, signatureSource: SIGNATURE_SOURCE,
		runtimeSource: PORTABLE_WIDGET_OWNERSHIP_SOURCE, skip, signatures: [ ...signatures ], budgetMs, navigationWaitMs: NAVIGATION_WAIT_MS, inertWaitMs: SETTLE_WINDOWS.inertButtonMs, scrollSettleMs: SETTLE_WINDOWS.inertScrollMs, requestReportMs: REQUEST_REPORT_MS, footer: FOOTER, inertFooterButtons: inertFooterButtons && [ ...inertFooterButtons ], restoreWaitMs: RESTORE_WAIT_MS,
	} ), budgetMs + NAVIGATION_WAIT_MS + RESTORE_WAIT_MS + 5_000 ).catch( orElse( undefined ) );
	page.off( 'request', onRequest );
	if ( ! observed ) return empty( 'budget' );
	const inert = [ ...observed.inert ?? [] ];
	const silent = ( observed.unmoved ?? [] ).filter( ( { pressed } ) => ! pressed.some( ( [ since, until ] ) => requests.some( at => at >= since && at <= until + REQUEST_REPORT_MS ) ) );
	const dead = new Set( silent.map( ( { index } ) => index ) );
	const reasons = observed.reasons as Record< string, number >;
	for ( const { index, beside } of silent ) {
		// A button next to one that is not known to be dead may depend on it.
		if ( ! beside.every( other => dead.has( other ) ) ) continue;
		inert.push( String( index ) );
		reasons.inert = ( reasons.inert ?? 0 ) + 1;
		if ( ! --reasons[ 'no-navigation' ] ) delete reasons[ 'no-navigation' ];
	}
	const here = observed.route && normalizedAddress( observed.route );
	const actions: Record< string, ScriptedButtonAction > = {};
	for ( const [ index, action ] of Object.entries( observed.buttonActions ?? {} ) ) {
		actions[ index ] = 'print' in action ? { kind: 'print' }
			: here && normalizedAddress( action.copied ) === here ? { kind: 'copy-page-address' }
				: { kind: 'copy-text', text: action.copied };
	}
	const resolved = Object.keys( observed.links ).length + Object.keys( actions ).length;
	return {
		candidates: signatures.length,
		resolved,
		unresolved: signatures.length - resolved,
		links: observed.links,
		...( Object.keys( actions ).length ? { actions } : {} ),
		...( inert.length ? { inert } : {} ),
		...( observed.newWindows?.length ? { newWindows: observed.newWindows } : {} ),
		...( observed.buttonStyles && Object.keys( observed.buttonStyles ).length ? { buttonStyles: observed.buttonStyles } : {} ),
		...( Object.keys( observed.reasons ).length ? { reasons: observed.reasons as ScriptedLinkEvidence[ 'reasons' ] } : {} ),
	};
}

/** Press the footer's plain buttons on the chrome probe's page; returns the signatures of those that do nothing. */
export async function probeInertFooterButtons( page: Page, skip?: string ): Promise< string[] > {
	const signatures = await stampScriptedLinkCandidates( page, undefined, [], FOOTER );
	const { inert } = await probeScriptedLinks( page, signatures, FOOTER_BUTTON_BUDGET_MS, skip );
	await page.evaluate( attribute => document.querySelectorAll( `[${ attribute }]` ).forEach( element => element.removeAttribute( attribute ) ), SCRIPTED_LINK_ATTRIBUTE );
	return ( inert ?? [] ).map( index => signatures[ Number( index ) ] );
}

/**
 * Lower one profile's destinations to native anchors, apply observed button
 * actions in place, mark buttons that did nothing, and drop stamps not used for
 * anchor styling. The anchor keeps the element's attributes, classes and children
 * except `role`; its original tag stays in the stamp attribute so a
 * zero-specificity rule restores the UA display, colour and decoration the
 * element had, without outranking author CSS.
 */
export function lowerScriptedLinks( html: string, evidence?: Pick< ScriptedLinkEvidence, 'links' | 'newWindows' | 'buttonStyles' | 'actions' | 'inert' > ): string {
	if ( ! html.includes( SCRIPTED_LINK_ATTRIBUTE ) ) return html;
	const $ = cheerio.load( html );
	const lowered = new Set< string >();
	$( `[${ SCRIPTED_LINK_ATTRIBUTE }]` ).each( ( _index, node ) => {
		const element = $( node );
		const index = element.attr( SCRIPTED_LINK_ATTRIBUTE ) ?? '';
		const href = evidence?.links[ index ];
		const newWindow = evidence?.newWindows?.includes( index );
		const tag = node.tagName.toLowerCase();
		const action = evidence?.actions?.[ index ];
		if ( tag === 'button' && action ) {
			element.removeAttr( SCRIPTED_LINK_ATTRIBUTE );
			if ( action.kind === 'copy-text' ) element.attr( 'data-clipboard-text', action.text );
			else element.attr( SCRIPTED_ACTION_ATTRIBUTE, action.kind );
			return;
		}
		if ( tag === 'button' && evidence?.inert?.includes( index ) ) element.attr( INERT_CONTROL_ATTRIBUTE, 'true' );
		if ( ! href || ( tag === 'button' && ! newWindow ) || ! LOWERABLE_TAGS.includes( tag ) || element.parents( 'a[href]' ).length || element.find( 'a[href]' ).length ) {
			element.removeAttr( SCRIPTED_LINK_ATTRIBUTE );
			return;
		}
		const link = tag === 'a' ? element : $( '<a></a>' );
		if ( tag !== 'a' ) {
			for ( const [ name, value ] of Object.entries( element.attr() ?? {} ) ) {
				if ( tag === 'button' && /^(type|name|value|form|formaction|formenctype|formmethod|formnovalidate|formtarget)$/.test( name ) ) continue;
				link.attr( name, value );
			}
			link.append( element.contents() );
			element.replaceWith( link );
		}
		link.attr( 'href', href ).removeAttr( 'role' ).attr( SCRIPTED_LINK_ATTRIBUTE, tag );
		if ( newWindow ) link.attr( 'target', '_blank' ).attr( 'rel', 'noopener' );
		const styles = evidence?.buttonStyles?.[ index ];
		if ( tag === 'button' && styles ) link.attr( 'style', `${ styles }${ link.attr( 'style' ) ?? '' }` );
		lowered.add( tag );
	} );
	if ( lowered.size ) {
		const selector = `a[${ SCRIPTED_LINK_ATTRIBUTE }]`;
		const block = [ ...lowered ].filter( tag => BLOCK_TAGS.has( tag ) ).map( tag => `a[${ SCRIPTED_LINK_ATTRIBUTE }="${ tag }"]` );
		const rules = [
			`:where(${ selector }){color:inherit;text-decoration:inherit}`,
			...( block.length ? [ `:where(${ block.join( ',' ) }){display:block}` ] : [] ),
		];
		const head = $( 'head' );
		const style = `<style data-blocks-engine-capture-scripted-link-style="">${ rules.join( '' ) }</style>`;
		// First in <head>, so any author rule of equal (zero) specificity wins.
		if ( head.length ) head.prepend( style );
		else $.root().prepend( style );
	}
	return $.html();
}
