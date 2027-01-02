// src/lib/screenshot/scripted-links.ts
//
// Scripted links: href-less role=link targets that navigate, and plain buttons
// that open an HTTP(S) window, copy text or print. The copy loses the handler,
// so export lowers observed destinations to native `<a href>` elements (#1465)
// and records clipboard, print and playback actions on the original buttons. Two quiet,
// fully observed presses can also establish that a button is inert.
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
// Buttons in the shared footer are left out of that route probe. The one-time
// chrome probe presses the entrypoint's (`probeInertFooterButtons`), and routes
// mark their own copy of one that did nothing without pressing it.
//
// Probing is bounded per route profile; per-profile counts go to the manifest
// and the receipt's `scriptedLinks`. Lowering keeps the candidate's attributes
// and drops `role`; unresolved candidates stay as authored.
import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Page, Request } from 'playwright';
import { withEvaluateTimeout } from './page-helpers.js';
import { orElse } from '../failure-class.js';
import type { WindowOpenSeam } from './probe-guards.js';
import { PORTABLE_WIDGET_OWNERSHIP_SOURCE } from './portable-widget-ownership.js';
import { SETTLE_WINDOWS } from './settle-windows.js';
import { ACTION_MEDIA, COVERED_PLAYER_SOURCE, MEDIA_COVER, MEDIA_COVER_STAMP, MEDIA_COVERS_SOURCE, MEDIA_KEY, MEDIA_PLAYER_STAMP, MEDIA_STAMP, STAMP_MEDIA_SOURCE, type MediaPress } from './scripted-media.js';

/** Stamp naming a candidate in the captured document; on a lowered anchor, its original tag. */
export const SCRIPTED_LINK_ATTRIBUTE = 'data-blocks-engine-capture-scripted-link';
const SCRIPTED_ACTION_ATTRIBUTE = 'data-blocks-engine-capture-action';
const INERT_CONTROL_ATTRIBUTE = 'data-blocks-engine-capture-inert-control';
const RECORDED_ACTION_SELECTOR = [ 'data-clipboard-text', SCRIPTED_ACTION_ATTRIBUTE, 'data-blocks-engine-capture-dialog-trigger', 'data-blocks-engine-capture-disclosure', INERT_CONTROL_ATTRIBUTE ].map( attribute => `[${ attribute }]` ).join( ',' );
/** Candidates probed per route profile; the rest are reported unresolved. */
export const SCRIPTED_LINK_LIMIT = 48;
/** Upper bound on one profile's probe, before route-deadline scaling. */
export const SCRIPTED_LINK_BUDGET_MS = 30_000;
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

export type ScriptedButtonAction = { kind: 'copy-page-address' | 'print' } | { kind: 'copy-text'; text: string } | ( { kind: 'play-media' } & RecordedMediaPress );

/** `control` names the pressed button by its markup and the media under it, the same on every device. */
type RecordedMediaPress = MediaPress & { control?: string };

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
	/** Stamp index → a press that played its media while the page also sent another request (see `confirmMediaPresses`). */
	unconfirmedPlays?: Record< string, RecordedMediaPress >;
	/** Stamps of individually observed buttons, not a signature-wide verdict. */
	inertControls?: string[];
	/** Subset of links whose activation opened a separate window. */
	newWindows?: string[];
	/** Stamp index → resting button styles that a change of tag would lose. */
	buttonStyles?: Record< string, string >;
	reasons?: Partial< Record< ScriptedLinkUnresolvedReason, number > >;
}

/**
 * Browser-side candidate list, shared by stamping and probing so both name the
 * same elements: `[role=link]` without an `href`, in a position an anchor can
 * take, plus eligible plain buttons outside the site's shared header and footer,
 * whose controls are probed once for all routes. Exclude candidates nested in other
 * controls or containing interactive content. Of nested scripted links, the
 * outermost is the candidate.
 */
const SHARED_FOOTER = 'footer:not(main footer,article footer),[role="contentinfo"]';
/** Beside a field, a press that does nothing may be waiting for its value (a newsletter form). */
const FOOTER_SCOPE_SOURCE = `!element.closest('${ SHARED_FOOTER }') || element.closest('form,fieldset,section,footer,[role="contentinfo"]').querySelector('input:not([type="hidden"]),select,textarea,[contenteditable]')`;
const buttonEligibleSource = ( footer: boolean ) => `(element, runtimeOwned) => {
	if (runtimeOwned(element) || element.closest(${ JSON.stringify( RECORDED_ACTION_SELECTOR ) }) || element.form && element.type !== 'button') return false;
	if (element.matches(':disabled,[aria-disabled="true"],[aria-haspopup],[aria-expanded],[aria-controls],[aria-pressed],[aria-selected],[aria-checked],[popovertarget],[commandfor]')) return false;
	if (element.hasAttribute('role') && !element.matches('[role="button"],[role="link"]')) return false;
	if (${ footer ? FOOTER_SCOPE_SOURCE : `element.closest('${ SHARED_FOOTER }')` }) return false;
	if (element.closest('header,nav,[role="banner"],[role="navigation"],[role="tablist"],[role="menu"],[role="listbox"],dialog,[role="dialog"],[hidden],[inert]')) return false;
	const labelled = (element.getAttribute('aria-labelledby') || '').split(/\\s+/).map(id => document.getElementById(id)?.textContent).join(' ');
	const labels = [labelled, element.getAttribute('aria-label'), element.textContent, element.title];
	if (labels.some(label => /\\b(?:submit|delete|buy|send|log[ -]?in|sign[ -]?in|sign[ -]?up)\\b/i.test(label))) return false;
	return element.getClientRects().length > 0 && element.checkVisibility({visibilityProperty: true, opacityProperty: true}) && getComputedStyle(element).pointerEvents !== 'none';
}`;
const candidatesSource = ( footer: boolean ) => `(tags, runtimeOwned) => Array.from(document.querySelectorAll('${ footer ? 'button' : '[role="link"],button' }')).filter((element) => {
	if (element.localName === 'button' && !(${ buttonEligibleSource( footer ) })(element, runtimeOwned)) return false;
	if (!tags.includes(element.localName)) return false;
	if (element.hasAttribute('href')) return false;
	if (element.parentElement && element.parentElement.closest('a[href],area[href],button,label,summary,[role="link"],[role="button"]')) return false;
	return !element.querySelector('a[href],area[href],button,input,select,textarea,iframe,label,summary,[role="button"],[tabindex]');
})`;

// An open popup takes the rest of the page out of the tab order, so that is no part of a button's identity.
const SIGNATURE_SOURCE = `(element) => {
	if (element.localName !== 'button') return element.localName + '|' + (element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
	const identity = (node) => node.nodeType === 1 ? [node.localName,
		Array.from(node.attributes).filter(({name}) => !name.startsWith('data-blocks-engine-') && !name.startsWith('data-lib-') && !name.includes('tabindex')).map(({name, value}) => [name, value]).sort(),
		Array.from(node.childNodes, identity)] : node.nodeValue;
	const player = Array.from(document.querySelectorAll('video[${ MEDIA_STAMP }]')).find(media => !media.autoplay && (${ MEDIA_COVERS_SOURCE })(element, media).length);
	const key = player?.getAttribute('${ MEDIA_STAMP }');
	return 'button|' + JSON.stringify(identity(element)) + (key ? '|' + key : '');
}`;

/**
 * Number every scripted-link candidate before a document is serialized and
 * return each stamp's signature, so the probe can re-identify them after a
 * runtime replaced the nodes. Stamping is additive: `previous` stamps that
 * still name an element with the same signature keep their number, and
 * candidates rendered since (scroll reveals, width changes) are appended.
 */
export async function stampScriptedLinkCandidates( page: Page, timeoutMs = 5_000, previous: readonly string[] = [], footer = false ): Promise< string[] > {
	try {
		return await withEvaluateTimeout( page.evaluate( ( { attribute, tags, candidatesSource, signatureSource, runtimeSource, limit, buttonLimit, previous, stampMediaSource, mediaStamp, coverStamp, playerStamp, coversSource, playerSource } ) => {
			const media = Array.from( document.querySelectorAll< HTMLMediaElement >( 'video,audio' ) );
			new Function( `return (${ stampMediaSource })` )()( media, mediaStamp );
			const covers = new Function( `return (${ coversSource })` )() as ( button: Element, media: HTMLMediaElement ) => Element[];
			const coveredPlayer = new Function( `return (${ playerSource })` )() as ( button: Element, media: HTMLMediaElement, covers: Element[] ) => Element;
			const runtimeOwned = new Function( `return (${ runtimeSource })` )();
			const candidates = ( new Function( `return (${ candidatesSource })` )() as ( tags: string[], owned: unknown ) => Element[] )( tags, runtimeOwned );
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
			const covering = new Map( plainButtons.map( button => [ button, [ ...new Set( media.filter( node => ! node.autoplay ).flatMap( node => covers( button, node ) ) ) ] ] ) );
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
				const priority = ( button: Element ) => covering.get( button )?.length ? 4 : shareButtons.has( button ) ? 3 : iconRowButtons.has( button ) ? 2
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
			for ( const stamp of [ coverStamp, playerStamp ] ) for ( const node of document.querySelectorAll( `[${ stamp }]` ) ) node.removeAttribute( stamp );
			let coverId = 0;
			for ( const [ button, nodes ] of covering ) {
				if ( ! button.hasAttribute( attribute ) ) continue;
				for ( const node of nodes ) if ( ! node.hasAttribute( coverStamp ) ) node.setAttribute( coverStamp, String( coverId++ ) );
				for ( const node of media ) {
					const over = node.autoplay ? [] : covers( button, node );
					if ( over.length ) coveredPlayer( button, node, over ).setAttribute( playerStamp, '' );
				}
			}
			return known;
		}, { attribute: SCRIPTED_LINK_ATTRIBUTE, tags: LOWERABLE_TAGS, candidatesSource: candidatesSource( footer ), signatureSource: SIGNATURE_SOURCE, runtimeSource: PORTABLE_WIDGET_OWNERSHIP_SOURCE, limit: SCRIPTED_LINK_LIMIT, buttonLimit: SCRIPTED_BUTTON_LIMIT, previous: [ ...previous ], stampMediaSource: STAMP_MEDIA_SOURCE, mediaStamp: MEDIA_STAMP, coverStamp: MEDIA_COVER_STAMP, playerStamp: MEDIA_PLAYER_STAMP, coversSource: MEDIA_COVERS_SOURCE, playerSource: COVERED_PLAYER_SOURCE } ), timeoutMs );
	} catch {
		return [ ...previous ];
	}
}

/**
 * Observe same-origin route changes, popup-only activations, and standalone
 * clipboard and print actions without performing them. Buttons are never lowered for an in-page
 * navigation. Bounded by `budgetMs`; unvisited candidates report `budget`.
 */
export async function probeScriptedLinks( page: Page, signatures: readonly string[], budgetMs = SCRIPTED_LINK_BUDGET_MS, skip?: string, footer = false ): Promise< ScriptedLinkEvidence > {
	const empty = ( reason?: ScriptedLinkUnresolvedReason ): ScriptedLinkEvidence => ( {
		candidates: signatures.length, resolved: 0, unresolved: signatures.length, links: {},
		...( reason && signatures.length ? { reasons: { [ reason ]: signatures.length } } : {} ),
	} );
	if ( signatures.length === 0 ) return empty();
	// A page request event covers browser-initiated and guarded/aborted requests,
	// including ones that never produce a Resource Timing entry.
	const navigationWaitMs = SETTLE_WINDOWS.scriptedPressMs;
	let requests = 0;
	let otherRequests = 0;
	const onRequest = ( request: Request ) => {
		requests++;
		// Fetching something to show is not a second action. The cover put back after
		// one press can load its poster again during the next one.
		if ( /^(media|image|font|stylesheet)$/.test( request.resourceType() ) && /^(GET|HEAD)$/.test( request.method() ) ) return;
		// An embedded player or widget keeps sending requests of its own whatever is
		// pressed. Loading a frame can still be the button's doing.
		if ( ! request.isNavigationRequest() && request.frame() !== page.mainFrame() ) return;
		otherRequests++;
	};
	const requestBinding = '__dlaScriptedLinkRequests';
	const binding = signatures.some( value => value.startsWith( 'button|' ) )
		? await page.exposeBinding( requestBinding, () => ( { requests, otherRequests } ) ).catch( orElse( undefined ) ) : undefined;
	if ( binding ) page.on( 'request', onRequest );
	const observed = await withEvaluateTimeout( page.evaluate( async ( { attribute, tags, candidatesSource, buttonSource, signatureSource, runtimeSource, signatures, budgetMs, navigationWaitMs, restoreWaitMs, skip, requestBinding, mediaStamp, coverStamp, coversSource } ) => {
		// tsx instruments nested functions with __name(); the built bundle does not.
		const globalWithName = globalThis as typeof globalThis & { __name?: ( fn: unknown ) => unknown };
		if ( typeof globalWithName.__name === 'undefined' ) globalWithName.__name = ( fn ) => fn;
		type NavigateEvent = Event & { navigationType?: string; destination?: { url: string; sameDocument?: boolean } };
		const navigation = ( window as unknown as { navigation?: EventTarget } ).navigation;
		const links: Record< string, string > = {};
		const buttonActions: Record< string, { copied: string } | { print: true } | MediaPress > = {};
		const unconfirmedPlays: Record< string, MediaPress > = {};
		const reasons: Record< string, number > = {};
		const newWindows: string[] = [];
		const inertControls: string[] = [];
		const buttonStyles: Record< string, string > = {};
		const count = ( reason: string, by = 1 ) => { reasons[ reason ] = ( reasons[ reason ] ?? 0 ) + by; };
		if ( ! navigation ) return { links, reasons: { unsupported: signatures.length } };
		const candidates = new Function( `return (${ candidatesSource })` )() as ( tags: string[], owned: unknown ) => Element[];
		const runtimeOwned = new Function( `return (${ runtimeSource })` )() as ( element: Element ) => boolean;
		const signature = new Function( `return (${ signatureSource })` )() as ( element: Element ) => string;
		const eligible = new Function( `return (${ buttonSource })` )() as ( element: Element, owned: ( element: Element ) => boolean ) => boolean;
		const covers = new Function( `return (${ coversSource })` )() as ( button: Element, media: HTMLMediaElement ) => Element[];
		const requestCount = requestBinding ? ( window as unknown as Record< string, () => Promise< { requests: number; otherRequests: number } > > )[ requestBinding ] : undefined;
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
		let mediaBefore = new Map< HTMLMediaElement, { paused: boolean; autoplay: boolean; time: number; muted: boolean; volume: number; source: HTMLMediaElement['srcObject']; cover: Element[] } >();
		let plays = new Map< HTMLMediaElement, { rejected: boolean; eligible: boolean } >();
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
			if ( navigate.navigationType === 'replace' && navigate.destination?.sameDocument && navigate.destination.url === location.href ) { markEffect(); return; }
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
				trap( HTMLMediaElement.prototype, 'play', function ( this: HTMLMediaElement ) {
					if ( ! armed ) return play.call( this );
					markEffect();
					const before = mediaBefore.get( this );
					const eligible = Boolean( before?.paused && ! before.autoplay && this.paused && ! this.autoplay );
					const call = plays.get( this ) ?? { rejected: false, eligible };
					plays.set( this, call );
					try {
						const result = play.call( this );
						// Keep the source's promise intact. A pending load is evidence
						// of intent, but a rejection observed during the press is not.
						void result?.catch( () => { call.rejected = true; } );
						return result;
					} catch ( error ) {
						call.rejected = true;
						throw error; // failure-class: operational
					}
				} ),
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
					trap( navigator.clipboard, 'read', async () => { blockAction(); return []; } ),
					trap( navigator.clipboard, 'readText', async () => { blockAction(); return ''; } ),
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
		const play = HTMLMediaElement.prototype.play;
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
		const quiet = ( until: number ) => new Promise< boolean >( resolve => {
			let timer = setTimeout( () => done( true ), 150 );
			const observer = new MutationObserver( () => { clearTimeout( timer ); timer = setTimeout( () => done( true ), 150 ); } );
			const cap = setTimeout( () => done( false ), Math.max( 0, until - performance.now() ) );
			observer.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
			function done( settled: boolean ) { observer.disconnect(); clearTimeout( timer ); clearTimeout( cap ); resolve( settled ); }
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
		const stateEvents = [ 'scroll', 'focusin', 'focusout', 'input', 'change', 'play', 'pause', 'playing', 'beforetoggle', 'toggle', 'error', 'unhandledrejection' ];
		const formState = () => JSON.stringify( Array.from( document.querySelectorAll( 'input,textarea,select,option' ), field => {
			if ( field instanceof HTMLInputElement ) return [ field.value, field.checked, field.indeterminate ];
			if ( field instanceof HTMLOptionElement ) return field.selected;
			return ( field as HTMLTextAreaElement | HTMLSelectElement ).value;
		} ) );
		// Only two clean samples count. Allow one extra sample for a known
		// entrance that finished during a press; never discard an unknown effect.
		const click = async ( index: number, button: boolean ) => {
			let cleanPresses = 0;
			let retriedPopup = false;
			const original = find( index );
			for ( let attempt = 0; attempt < 3; attempt++ ) {
				const settled = ! button || await quiet( Math.min( deadline, performance.now() + 1_000 ) );
				const element = find( index );
				if ( ! element || button && ( element !== original || ! eligible( element, runtimeOwned ) || skip && element.closest( skip ) ) ) return { element: null, seen: undefined };
				if ( performance.now() + navigationWaitMs > deadline ) return { element, seen: undefined, expired: true };
				destination = undefined;
				activation++;
				windows = 0;
				popupUrl = undefined;
				pageEffect = false;
				blockedAction = false;
				prints = 0;
				writes = [];
				plays = new Map();
				mediaBefore = new Map();
				let ownEffect = false;
				let ambientMutation = false;
				const dialogs = new Set( button ? shownDialogs() : [] );
				const styles = button ? buttonStyle( element ) : undefined;
				const beforeRequests = button ? await requestCount?.() : undefined;
				if ( performance.now() + navigationWaitMs > deadline ) return { element, seen: undefined, expired: true };
				if ( button && ( ! element.isConnected || ! eligible( element, runtimeOwned ) ) ) return { element: null, seen: undefined };
				const animated = button ? document.getAnimations().filter( animation => animation.playState === 'running' ) : [];
				for ( const node of document.querySelectorAll< HTMLMediaElement >( 'video,audio' ) ) {
					mediaBefore.set( node, { paused: node.paused, autoplay: node.autoplay, time: node.currentTime, muted: node.muted, volume: node.volume, source: node.srcObject,
						cover: button ? covers( element, node ).filter( cover => cover.hasAttribute( coverStamp ) ) : [] } );
				}
				const changes: MutationRecord[] = [];
				const checkMutations = ( records: MutationRecord[], synchronous = false ) => {
					changes.push( ...records );
					for ( const record of records ) {
						// An already-running animation elsewhere can finish during a
						// press. It contaminates the sample, but isn't a clean press.
						if ( ! synchronous && record.type === 'attributes' && /^(class|style|data-)/.test( record.attributeName ?? '' ) &&
							! element.contains( record.target ) && ! record.target.contains( element ) && animated.some( animation => animation.playState === 'finished' && ( animation.effect as KeyframeEffect | null )?.target === record.target ) ) ambientMutation = true;
						else markEffect();
					}
					if ( button && shownDialogs().some( dialog => ! dialogs.has( dialog ) ) ) blockAction();
				};
				const mutations = new MutationObserver( records => checkMutations( records ) );
				const focus = document.activeElement;
				const state = history.state;
				const scroll = [ scrollX, scrollY ];
				const fields = button ? formState() : '';
				let clickEvent: Event | undefined;
				const delivered = ( event: Event ) => { if ( event.target === element ) clickEvent = event; };
				const started = new Set< HTMLMediaElement >();
				const onPlay = ( event: Event ) => {
					if ( ! armed || ! ( event.target instanceof HTMLMediaElement ) ) return;
					const before = mediaBefore.get( event.target );
					if ( ! before || before.paused && ! before.autoplay ) started.add( event.target );
				};
				element.addEventListener( 'click', delivered, true );
				window.addEventListener( 'play', onPlay, true );
				if ( button ) for ( const event of stateEvents ) window.addEventListener( event, markEffect, true );
				mutations.observe( document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true } );
				armed = true;
				let otherRequest = false;
				try {
					const until = performance.now() + navigationWaitMs;
					try { ( element as HTMLElement ).click(); } catch { blockAction(); }
					checkMutations( mutations.takeRecords(), true );
					ownEffect = pageEffect;
					// Confirmation can precede an asynchronous clipboard write, and a
					// navigation can follow one. Keep observing across DOM mutations.
					while ( ! destination && performance.now() < until ) {
						if ( button && ! pageEffect && fields !== formState() ) markEffect();
						await sleep( 25 );
					}
					const afterRequests = button ? await requestCount?.() : undefined;
					otherRequest = beforeRequests?.otherRequests !== afterRequests?.otherRequests;
					if ( beforeRequests?.requests !== afterRequests?.requests ) markEffect();
					checkMutations( mutations.takeRecords() );
					if ( focus !== document.activeElement || history.state !== state || scroll[ 0 ] !== scrollX || scroll[ 1 ] !== scrollY || location.href !== route || button && fields !== formState() ) markEffect();
				} finally {
					armed = false;
					mutations.disconnect();
					element.removeEventListener( 'click', delivered, true );
					window.removeEventListener( 'play', onPlay, true );
					if ( button ) for ( const event of stateEvents ) window.removeEventListener( event, markEffect, true );
				}
				const seen = destination as { url: string; type: string; sameDocument: boolean } | undefined;
				const vanished = ( cover: Element ) => ! cover.isConnected || ! cover.checkVisibility( { visibilityProperty: true, opacityProperty: true } );
				const touched = new Set( [ ...plays.keys(), ...started ] );
				const removedCovers: Element[] = [];
				let media: MediaPress | undefined;
				for ( const [ node, before ] of mediaBefore ) {
					const call = plays.get( node );
					if ( ! touched.has( node ) ) continue;
					const gone = before.cover.filter( vanished );
					removedCovers.push( ...gone );
					const outer = gone.filter( cover => cover !== element && ! gone.some( other => other !== cover && other.contains( cover ) ) );
					const key = node.getAttribute( mediaStamp );
					if ( key && node.isConnected && call?.eligible && ! call.rejected ) {
						const cover = outer.length === 1 ? outer[ 0 ].getAttribute( coverStamp ) : null;
						media = { key, ...( cover === null ? {} : { cover } ) };
					}
				}
				// Roll back mutations that removed or hid the cover. Reinsert the
				// original nodes, not clones, so their handlers and stamps survive.
				if ( touched.size ) {
					for ( const record of changes.reverse() ) {
						if ( record.type === 'attributes' && record.target instanceof Element &&
							( touched.has( record.target as HTMLMediaElement ) || removedCovers.some( cover => record.target.contains( cover ) ) ) ) {
							if ( record.oldValue === null ) record.target.removeAttribute( record.attributeName! );
							else record.target.setAttribute( record.attributeName!, record.oldValue );
						} else if ( record.type === 'childList' && Array.from( record.removedNodes ).some( node => removedCovers.some( cover => node.contains( cover ) ) ) ) {
							for ( const node of record.addedNodes ) if ( node.parentNode === record.target ) record.target.removeChild( node );
							const next = record.nextSibling?.parentNode === record.target ? record.nextSibling : null;
							for ( const node of record.removedNodes ) record.target.insertBefore( node, next );
						}
					}
					for ( const node of touched ) {
						const before = mediaBefore.get( node );
						if ( ! before || before.paused ) node.pause();
						if ( before ) {
							if ( node.srcObject !== before.source ) node.srcObject = before.source;
							if ( before.paused && node.currentTime !== before.time ) node.currentTime = before.time;
							node.muted = before.muted;
							node.volume = before.volume;
						}
					}
				}
				if ( button && media && touched.size === 1 && clickEvent && ! seen && ! windows && ! blockedAction && ! writes.length && ! prints && location.href === route ) {
					return { element, seen, styles, media, otherRequest };
				}
				// What an earlier press started can still end during this one. A button
				// that opened an address and changed nothing as it was pressed gets a
				// second press once the page is quiet.
				if ( button && windows && ( pageEffect || ambientMutation ) && ! ownEffect && ! touched.size && ! blockedAction && cleanPresses === 0 && ! writes.length && ! prints && attempt === 0 && performance.now() + navigationWaitMs + 1_000 < deadline ) {
					retriedPopup = true;
					continue;
				}
				if ( button ) {
					if ( ! retriedPopup && ! seen && ! windows && ! pageEffect && clickEvent && ! clickEvent.defaultPrevented && beforeRequests !== undefined &&
						performance.now() < deadline && find( index ) === element && eligible( element, runtimeOwned ) ) {
						if ( settled && ! ambientMutation ) cleanPresses++;
						if ( cleanPresses === 2 ) return { element, seen, styles, inert: true };
						if ( attempt < 2 && ( ambientMutation || settled ) ) continue;
					}
					return { element, seen, styles, ambientPopupEffect: ambientMutation };
				}
				if ( seen || windows || attempt > 0 || performance.now() + navigationWaitMs + 300 > deadline ) return { element, seen, styles };
				await quiet( performance.now() + 300 );
			}
			return { element: null, seen: undefined };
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
			for ( let index = 0; index < signatures.length; index++ ) {
				if ( performance.now() + navigationWaitMs > deadline ) { count( 'budget', signatures.length - index ); break; }
				const button = signatures[ index ].startsWith( 'button|' );
				const candidate = find( index );
				if ( candidate && button && ( runtimeOwned( candidate ) || skip && candidate.closest( skip ) ) ) { count( 'owned' ); continue; }
				const { element, seen, styles, expired, inert, ambientPopupEffect, media, otherRequest } = await click( index, button );
				if ( expired ) { count( 'budget', signatures.length - index ); break; }
				if ( inert ) inertControls.push( String( index ) );
				if ( ! element ) { count( 'missing' ); continue; }
				if ( windows ) {
					if ( seen || pageEffect || ambientPopupEffect ) count( 'page-effect' );
					else if ( windows !== 1 || ! popupUrl ) count( 'new-window' );
					else {
						const key = String( index );
						links[ key ] = popupUrl;
						newWindows.push( key );
						if ( styles ) buttonStyles[ key ] = styles;
					}
				} else if ( media && otherRequest ) {
					unconfirmedPlays[ String( index ) ] = media;
					count( 'page-effect' );
				} else if ( media ) {
					buttonActions[ String( index ) ] = media;
				} else if ( button && ! plays.size && ! seen && ! blockedAction && location.href === route && writes.length === 1 && writes[ 0 ].text && ! prints ) {
					buttonActions[ String( index ) ] = { copied: writes[ 0 ].text };
				} else if ( button && ! plays.size && ! seen && ! blockedAction && location.href === route && prints === 1 && ! writes.length ) {
					buttonActions[ String( index ) ] = { print: true };
				} else if ( button && ( seen || pageEffect ) ) count( 'page-effect' );
				else if ( ! seen ) count( 'no-navigation' );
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
		} finally {
			navigation.removeEventListener( 'navigate', onNavigate );
			window.removeEventListener( 'submit', stopSubmit, true );
			for ( const restoreMethod of undo.reverse() ) restoreMethod();
		}
		return { links, reasons, newWindows, buttonStyles, buttonActions, unconfirmedPlays, inertControls, route };
	}, {
		attribute: SCRIPTED_LINK_ATTRIBUTE, tags: LOWERABLE_TAGS, candidatesSource: candidatesSource( footer ), buttonSource: buttonEligibleSource( footer ), signatureSource: SIGNATURE_SOURCE,
		requestBinding: binding ? requestBinding : undefined, mediaStamp: MEDIA_STAMP, coverStamp: MEDIA_COVER_STAMP, coversSource: MEDIA_COVERS_SOURCE,
		runtimeSource: PORTABLE_WIDGET_OWNERSHIP_SOURCE, skip, signatures: [ ...signatures ], budgetMs, navigationWaitMs, restoreWaitMs: RESTORE_WAIT_MS,
	} ), budgetMs + navigationWaitMs + RESTORE_WAIT_MS + 5_000 ).catch( orElse( undefined ) ).finally( async () => {
		if ( ! binding ) return;
		page.off( 'request', onRequest );
		await binding.dispose().catch( orElse( undefined ) );
	} );
	if ( ! observed ) return empty( 'budget' );
	const here = observed.route && normalizedAddress( observed.route );
	const recordedPress = ( index: string, press: MediaPress ): RecordedMediaPress => ( { ...press, control: createHash( 'sha256' ).update( signatures[ Number( index ) ] ).digest( 'hex' ).slice( 0, 16 ) } );
	const unconfirmedPlays = Object.entries( observed.unconfirmedPlays ?? {} ).map( ( [ index, press ] ) => [ index, recordedPress( index, press ) ] as const );
	const actions: Record< string, ScriptedButtonAction > = {};
	for ( const [ index, action ] of Object.entries( observed.buttonActions ?? {} ) ) {
		actions[ index ] = 'key' in action ? { kind: 'play-media', ...recordedPress( index, action ) }
			: 'print' in action ? { kind: 'print' }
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
		...( unconfirmedPlays.length ? { unconfirmedPlays: Object.fromEntries( unconfirmedPlays ) } : {} ),
		...( observed.inertControls?.length ? { inertControls: observed.inertControls } : {} ),
		...( observed.newWindows?.length ? { newWindows: observed.newWindows } : {} ),
		...( observed.buttonStyles && Object.keys( observed.buttonStyles ).length ? { buttonStyles: observed.buttonStyles } : {} ),
		...( Object.keys( observed.reasons ).length ? { reasons: observed.reasons as ScriptedLinkEvidence[ 'reasons' ] } : {} ),
	};
}

/**
 * A press that played its media while the page also sent another request may have
 * done two things, or the request may have been the page's own. Another device
 * settles it: the same button, over the same media, played it with no other
 * request. The device keeps its own observation, including its own cover.
 */
export function confirmMediaPresses( profiles: Record< string, ScriptedLinkEvidence > ): Record< string, ScriptedLinkEvidence > {
	const proven = Object.values( profiles ).flatMap( ( { actions } ) => Object.values( actions ?? {} ) );
	return Object.fromEntries( Object.entries( profiles ).map( ( [ id, evidence ] ) => {
		const presses = Object.entries( evidence.unconfirmedPlays ?? {} );
		const confirmed = presses.filter( ( [ , press ] ) => press.control && proven.some( action => action.kind === 'play-media' && action.key === press.key && action.control === press.control ) );
		if ( ! confirmed.length ) return [ id, evidence ];
		const { unconfirmedPlays: _plays, reasons, ...rest } = evidence;
		const remaining = presses.filter( press => ! confirmed.includes( press ) );
		const { 'page-effect': effects = 0, ...otherReasons } = reasons ?? {};
		const left = { ...otherReasons, ...( effects > confirmed.length ? { 'page-effect': effects - confirmed.length } : {} ) };
		return [ id, {
			...rest,
			resolved: evidence.resolved + confirmed.length,
			unresolved: evidence.unresolved - confirmed.length,
			actions: { ...evidence.actions, ...Object.fromEntries( confirmed.map( ( [ index, press ] ) => [ index, { kind: 'play-media' as const, ...press } ] ) ) },
			...( remaining.length ? { unconfirmedPlays: Object.fromEntries( remaining ) } : {} ),
			...( Object.keys( left ).length ? { reasons: left } : {} ),
		} ];
	} ) );
}

/**
 * Press the shared footer's plain buttons on the chrome probe's page and return
 * the signatures of those that do nothing. Each is pressed away from both ends
 * of the page, where "back to top" would do nothing; a page too short for that
 * proves nothing.
 */
export async function probeInertFooterButtons( page: Page, budgetMs: number, skip?: string ): Promise< string[] > {
	const deadline = Date.now() + budgetMs;
	const signatures = await stampScriptedLinkCandidates( page, undefined, [], true );
	const inert: string[] = [];
	for ( const [ index, signature ] of signatures.entries() ) {
		const scroll = await page.evaluate( () => {
			const from = scrollY;
			const end = document.documentElement.scrollHeight - innerHeight;
			window.scrollTo( { top: end / 2, behavior: 'instant' } );
			return { moved: scrollY !== from, between: scrollY > 0 && scrollY < end };
		} );
		if ( ! scroll.between ) break;
		if ( scroll.moved ) await page.waitForTimeout( SETTLE_WINDOWS.footerScrollMs );
		const others = `[${ SCRIPTED_LINK_ATTRIBUTE }]:not([${ SCRIPTED_LINK_ATTRIBUTE }="${ index }"])`;
		const evidence = await probeScriptedLinks( page, signatures, deadline - Date.now(), skip ? `${ skip },${ others }` : others, true );
		if ( evidence.inertControls?.includes( String( index ) ) ) inert.push( signature );
	}
	return inert;
}

/**
 * Mark this document's copies of the entrypoint's inert footer buttons, before
 * it is serialized. Indistinguishable buttons may have different listeners, so
 * a signature the document holds twice marks neither.
 */
export async function markInertFooterButtons( page: Page, signatures: readonly string[], timeoutMs = 5_000 ): Promise< void > {
	await withEvaluateTimeout( page.evaluate( ( { signatures, signatureSource, footer, recorded, attribute } ) => {
		const signature = new Function( `return (${ signatureSource })` )() as ( element: Element ) => string;
		const buttons = Array.from( document.querySelectorAll( 'button' ), element => ( { element, value: signature( element ) } ) );
		for ( const wanted of signatures ) {
			const same = buttons.filter( button => button.value === wanted );
			if ( same.length === 1 && same[ 0 ].element.closest( footer ) && ! same[ 0 ].element.closest( recorded ) ) same[ 0 ].element.setAttribute( attribute, 'true' );
		}
	}, { signatures: [ ...signatures ], signatureSource: SIGNATURE_SOURCE, footer: SHARED_FOOTER, recorded: RECORDED_ACTION_SELECTOR, attribute: INERT_CONTROL_ATTRIBUTE } ), timeoutMs );
}

/** What names a stamped element in any device's document: its markup without the capture's own attributes. */
function stampedElements( html: string ): Map< string, string | undefined > {
	const $ = cheerio.load( html );
	const indexes = new Map< string, string | undefined >();
	$( `[${ SCRIPTED_LINK_ATTRIBUTE }]` ).each( ( _, node ) => {
		const index = node.attribs[ SCRIPTED_LINK_ATTRIBUTE ]!, copy = $( node ).clone();
		for ( const element of [ copy, ...copy.find( '*' ).toArray().map( child => $( child ) ) ] )
			for ( const name of Object.keys( element.attr() ?? {} ) ) if ( /^data-(?:blocks-engine|lib)-|tabindex/.test( name ) ) element.removeAttr( name );
		const identity = $.html( copy );
		indexes.set( identity, indexes.has( identity ) ? undefined : index );
	} );
	return indexes;
}

/**
 * The evidence of every device, with the destinations a device's own probe did
 * not get to (a route out of time on a busy host) taken from the others. The
 * same button leads to the same place on each of them: its markup has to be the
 * same and single in both documents, and everyone who saw it open has to agree.
 */
export function shareScriptedLinks( profiles: Record< string, ScriptedLinkEvidence > | undefined, documents: Readonly< Record< string, string | undefined > > ): Record< string, ScriptedLinkEvidence > | undefined {
	if ( ! profiles ) return profiles;
	const unanswered = ( evidence?: ScriptedLinkEvidence ) => ! evidence || Object.keys( evidence.reasons ?? {} ).some( reason => reason !== 'owned' && reason !== 'missing' );
	const asking = Object.entries( documents ).filter( ( [ key, html ] ) => html?.includes( SCRIPTED_LINK_ATTRIBUTE ) && unanswered( profiles[ key ] ) );
	const donors = Object.entries( profiles ).filter( ( [ key, { links } ] ) => documents[ key ] && Object.keys( links ).length );
	if ( ! asking.length || ! donors.length ) return profiles;
	const elements = new Map< string, Map< string, string | undefined > >();
	const elementsOf = ( key: string ) => elements.get( key ) ?? elements.set( key, stampedElements( documents[ key ]! ) ).get( key )!;
	const shared = { ...profiles };
	for ( const [ key ] of asking ) {
		const own = profiles[ key ] ?? { candidates: elementsOf( key ).size, resolved: 0, unresolved: elementsOf( key ).size, links: {} };
		const links = { ...own.links }, newWindows = new Set( own.newWindows ), buttonStyles = { ...own.buttonStyles };
		for ( const [ identity, index ] of elementsOf( key ) ) {
			if ( index === undefined || links[ index ] || own.actions?.[ index ] || own.inertControls?.includes( index ) ) continue;
			const seen = donors.flatMap( ( [ donor, evidence ] ) => {
				const theirs = donor === key ? undefined : elementsOf( donor ).get( identity );
				return theirs !== undefined && evidence.links[ theirs ] ? [ { evidence, theirs } ] : [];
			} );
			const places = new Set( seen.map( ( { evidence, theirs } ) => `${ evidence.newWindows?.includes( theirs ) ?? false } ${ evidence.links[ theirs ] }` ) );
			if ( places.size !== 1 ) continue;
			const { evidence, theirs } = seen[ 0 ]!;
			links[ index ] = evidence.links[ theirs ]!;
			if ( evidence.newWindows?.includes( theirs ) ) newWindows.add( index );
			if ( evidence.buttonStyles?.[ theirs ] ) buttonStyles[ index ] = evidence.buttonStyles[ theirs ]!;
		}
		const found = Object.keys( links ).length - Object.keys( own.links ).length;
		if ( found ) shared[ key ] = {
			...own, resolved: own.resolved + found, unresolved: Math.max( 0, own.unresolved - found ), links,
			...( newWindows.size ? { newWindows: [ ...newWindows ] } : {} ), ...( Object.keys( buttonStyles ).length ? { buttonStyles } : {} ),
		};
	}
	return shared;
}

/**
 * Lower one profile's destinations to native anchors, apply observed button
 * actions in place, and drop stamps not used for anchor styling. The anchor keeps the element's attributes, classes and children
 * except `role`; its original tag stays in the stamp attribute so a
 * zero-specificity rule restores the UA display, colour and decoration the
 * element had, without outranking author CSS.
 */
export function lowerScriptedLinks( html: string, evidence?: Pick< ScriptedLinkEvidence, 'links' | 'newWindows' | 'buttonStyles' | 'actions' | 'inertControls' >, route?: Record< string, Pick< ScriptedLinkEvidence, 'actions' > > ): string {
	if ( ! html.includes( SCRIPTED_LINK_ATTRIBUTE ) && ! html.includes( MEDIA_STAMP ) ) return html;
	const $ = cheerio.load( html );
	const lowered = new Set< string >();
	// A press recorded on one device names media that every device document holds
	// under the same key. Mark it in each of them, or a document that merges the
	// devices can keep the button's target and lose the media it names.
	for ( const action of Object.values( route ?? {} ).flatMap( ( { actions } ) => Object.values( actions ?? {} ) ) ) {
		if ( action.kind !== 'play-media' ) continue;
		const media = $( 'video,audio' ).filter( ( _, node ) => $( node ).attr( MEDIA_STAMP ) === action.key );
		if ( media.length === 1 ) media.attr( MEDIA_KEY, action.key );
	}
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
			else if ( action.kind === 'play-media' ) {
				const media = $( 'video,audio' ).filter( ( _, node ) => $( node ).attr( MEDIA_STAMP ) === action.key );
				if ( media.length !== 1 ) return;
				element.attr( SCRIPTED_ACTION_ATTRIBUTE, action.kind ).attr( ACTION_MEDIA, action.key );
				media.attr( MEDIA_KEY, action.key );
				if ( action.cover !== undefined ) $( `[${ MEDIA_COVER_STAMP }]` ).filter( ( _, node ) => $( node ).attr( MEDIA_COVER_STAMP ) === action.cover ).attr( MEDIA_COVER, action.key );
			} else element.attr( SCRIPTED_ACTION_ATTRIBUTE, action.kind );
			return;
		}
		if ( ! href || ( tag === 'button' && ! newWindow ) || ! LOWERABLE_TAGS.includes( tag ) || element.parents( 'a[href]' ).length || element.find( 'a[href]' ).length ) {
			element.removeAttr( SCRIPTED_LINK_ATTRIBUTE );
			if ( tag === 'button' && ! action && ! href && evidence?.inertControls?.includes( index ) && ! element.closest( RECORDED_ACTION_SELECTOR ).length ) element.attr( INERT_CONTROL_ATTRIBUTE, 'true' );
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
	$( `[${ MEDIA_STAMP }],[${ MEDIA_COVER_STAMP }],[${ MEDIA_PLAYER_STAMP }]` ).removeAttr( MEDIA_STAMP ).removeAttr( MEDIA_COVER_STAMP ).removeAttr( MEDIA_PLAYER_STAMP );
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
