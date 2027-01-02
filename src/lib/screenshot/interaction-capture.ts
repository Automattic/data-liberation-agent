/**
 * Triggered-dialog capture. `firstNewVisibleDialog` finds the panel a trigger
 * activation revealed, split into page facts and Node decisions.
 * `dialog-surface-facts.ts` builds one in-page probe
 * (`createDialogSurfaceProbe`) holding visibility, the revealed-wrapper climb
 * and an element registry; `collectDialogSurfaceFacts` reads the trigger, its
 * controlled elements, popup candidates and the revealed and offscreen
 * elements, and `captureDialogSurface` marks and serializes the element Node
 * chose. `dialog-surface-decisions.ts` chooses the surface (controlled panel,
 * new popup surface, revealed interactive element, slid-in drawer) and owns its
 * area and motion thresholds, role and presentation, covered by a browser-free
 * table test; `dialog-surface-realm.test.ts` runs every path through the probe
 * realm. A controlled menu may contribute one explicit button menu item
 * within the existing probe limit. Only follow it after observing its menu.
 * A landmark constrains the launcher, not the controlled menu's placement.
 * Menu launchers lead the popup probe within the existing trigger limits.
 * Lengths of an opened panel that follow the window height are found last, by
 * `followWindowHeights`, once every panel is recorded and closed again.
 */
import { withTimeout } from '../concurrency.js';
import { ensurePageHelpers } from '../browser-kit/page-helpers.js';
import type { FileChooser, Page, Request, Response } from 'playwright';
import { randomUUID } from 'node:crypto';
import { PORTABLE_WIDGET_OWNERSHIP_SOURCE } from './portable-widget-ownership.js';
import type { CapturedGallery } from './gallery-capture.js';
import type { ProfileDiagnostic } from './manifest-queue.js';
import { isTelemetryRequest, settleDocument } from './page-helpers.js';
import { SETTLE_WINDOWS } from './settle-windows.js';
import { inPlaceViewProbe, MAIN_REGION_SELECTOR } from './in-place-views.js';
import { DIALOG_CONTENT_MOUNT_MS, waitForDialogContent } from './chrome-hydration.js';
import { sweepSourceCleanup } from '../source-cleanup.js';
import { rootClasses, rootClassDelta, rootClassesRestored, type CapturedRootClassState } from './root-class-state.js';
import { observeFieldReveal, rememberFieldRest, type FieldReveal } from './field-reveal.js';
import { rememberDropdownAncestors, observeDropdownAncestors, verifyDropdownRestoration, type CapturedDropdownAncestorState } from './dropdown-ancestor-state.js';
import { orElse } from '../failure-class.js';
import { parseCss, projectStylesheet } from '../css-scope.js';
import { repairShorthandVarCollapse } from './css-shorthand-repair.js';
import { declaresDialog, declaresOptions, MAX_TRIGGERS_PER_PANEL, sharesPopupBinding, type AnnouncedTrigger } from '../static-dialogs.js';
import { declaresPopup } from './chrome-reuse-decisions.js';
import { captureDialogSurface, collectDialogSurfaceFacts, createDialogSurfaceProbe } from './dialog-surface-facts.js';
import { chooseDialogSurface, dialogDescriptor, slidIntoView } from './dialog-surface-decisions.js';
import { followedLengths, holdsWindowHeight, readLengths, withLengths, type OpenedReading } from './opened-height-decisions.js';
import { VIEWPORT_HEIGHT_PROBE_PX } from './fluid-capture.js';
import { BOX_TREE_STYLES, NODE_ID_ATTRIBUTE, observeBoxTree } from './box-tree.js';
import { MAX_PANEL_BOX_NODES, panelBoxTree, type PanelBoxTree } from './panel-box-trees.js';
import { INTERACTION_STATES_SCHEMA, LEGACY_INTERACTION_STATES_SCHEMA } from '../diagnostics/schemas.js';

const MAX_TRIGGERS = 8;
/** Triggers probed when those past `MAX_TRIGGERS` are form dropdowns, or each name a panel of their own already in the page, as the share menus of a post listing do. With the initially open dialogs, this is what Blocks Engine projects per page. */
const MAX_PANEL_TRIGGERS = 40;
/** Plain buttons with no popup semantics that may still open a dialog; probed last. */
const MAX_PLAIN_BUTTON_PROBES = 4;
/** Labelled header/nav buttons that may reveal a link panel on activation; probed after declared popups. */
const MAX_NAV_DROPDOWN_PROBES = 6;
/** Buttons inside `<details>` to probe, at most `MAX_PLAIN_BUTTON_PROBES` different labels among them. */
const MAX_DISCLOSED_PROBES = 24;
/** How long a repeated button may take to open the dialog its label already opened; a slower one is probed in full. */
const REPEATED_DIALOG_WAIT_MS = 500;
/** Largest side of an unlabelled icon control considered as a menu opener. */
const MAX_ICON_OPENER_PX = 96;
const MAX_INITIAL_DIALOGS = 8;
const MAX_DIALOG_HTML_BYTES = 512 * 1024;
const DIALOG_WAIT_MS = 2_000;
/** Most time one probe of a page's controls spends on lengths that follow the window height. */
const WINDOW_HEIGHT_PROBE_MS = 15_000;
/** Left of the whole capture's time budget, below which no panel is opened again: a page that no longer fits loses far more than a menu height. */
const WINDOW_HEIGHT_RESERVE_MS = 20_000;
/** Retries that opened nothing before declared dialogs on this page stop earning one: inert controls must not spend the phase budget. */
const MAX_FRUITLESS_RETRIES = 2;
// Scroll-reveal transitions on real sites run well under a second.
const SCROLL_REVEAL_SETTLE_MS = 1_500;
const POPUP_HASPOPUP = [ 'dialog', 'listbox', 'menu', 'tree', 'grid' ];
const MAX_ROUTE_CONTROLS = 12;
/** Distinct target-less fragment hrefs probed as router controls, apart from the nav budget. */
const MAX_FRAGMENT_ROUTE_ANCHORS = 12;

export interface CapturedRouteNavigation {
	selector: string;
	id?: string;
	label: string;
	siblings: string[];
	/**
	 * The raw fragment href (`#page-abc`) of a router-driven anchor whose
	 * fragment names no element. Its identity is the href, not a label group:
	 * every anchor carrying it is pointed at `url`, on every page.
	 */
	href?: string;
	/**
	 * `href` as the browser resolved it (against an authored `<base>`, if any).
	 * Export resolves references against the base before removing it, so a
	 * copy of the anchor may carry this absolute spelling instead.
	 */
	resolvedHref?: string;
	url: string;
}

/**
 * Observe the result of clicking visible navigation controls, never infer a route from a label.
 * Header/nav buttons are probed first; header/nav anchors whose href names no
 * other document (missing, empty, or the current document without a fragment)
 * are router-driven controls too (#2673) and fill the remaining budget under
 * the same exclusions. A button's sibling group is the button labels in its
 * parent; an anchor's is every anchor label in its nearest list or navigation
 * container (`ROUTE_ANCHOR_GROUP`), since menu anchors sit in separate `<li>`s.
 * An anchor click's default action can only reload this document, so it is
 * prevented after the page's own handlers ran (`clickRouteControl`).
 *
 * Anywhere in the document, an anchor whose href is a fragment naming no
 * element (no `id`, no `a[name]`, not the `#top` keyword) cannot scroll
 * anywhere, so it is a router control candidate too (#2679): routers write
 * page links as `#page-<id>` and push the page's route on click. Skip links
 * and in-page jumps name an element and are never probed. Copies of one href
 * (desktop and mobile documents) are probed once, by the first rendered copy,
 * under their own budget (`MAX_FRAGMENT_ROUTE_ANCHORS`). When every copy sits
 * in a closed menu (a `visibility:hidden`, `[hidden]` or `[inert]` panel), the
 * first copy's own click handlers are activated in place (`HTMLElement.click()`),
 * as `selectInPlaceView` activates a recorded control hidden at its width. A
 * click that does not change the document path records nothing. The recorded
 * `href` is the identity export rewires on every page.
 *
 * A router may change the URL late (a busy page, a chunk to load). A control
 * that opened no surface gets `SETTLE_WINDOWS.lateNavigationMs` more, until
 * controls that never navigate have used `lateNavigationTotalMs`, and whatever
 * URL the page shows right before the next click belongs to the control clicked
 * last. The page is then taken back to `sourceUrl`; when it cannot be,
 * probing stops and `onIncomplete` receives what was left unprobed.
 */
export async function captureRouteNavigation( page: Page, sourceUrl: string, options: { skip?: string; onIncomplete?: ( diagnostic: ProfileDiagnostic ) => void } = {} ): Promise< CapturedRouteNavigation[] > {
	await ensurePageHelpers(page);
	const candidates = await page.evaluate( ( { limit, fragmentLimit, skip, runtimeRoots, mainSelector, group }: { limit: number; fragmentLimit: number; skip?: string; runtimeRoots: string; mainSelector: string; group: string } ) => {
		const runtimeOwned = new Function( 'return (' + runtimeRoots + ')' )() as (element: Element) => boolean;
		const name = ( element: Element ) => ( element.getAttribute( 'aria-label' ) || element.textContent || '' ).replace( /\s+/g, ' ' ).trim();
		const probeable = ( control: HTMLElement ) => {
			if ( runtimeOwned( control ) || skip && control.matches( skip ) ) return false;
			const rect = control.getBoundingClientRect();
			const style = getComputedStyle( control );
			return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
				style.display !== 'none' && style.visibility !== 'hidden' &&
				! control.matches( '[aria-haspopup],[aria-expanded],[aria-controls],[role="tab"],[aria-pressed]' );
		};
		const buttons = Array.from( document.querySelectorAll< HTMLButtonElement >( 'header button,[role="banner"] button,nav button,[role="navigation"] button' ) )
			.filter( button => probeable( button ) && ! button.disabled && ! button.closest( 'form,a,[hidden],[inert]' ) && ! button.querySelector( 'a' ) )
			.slice( 0, limit ).map( button => {
				return {
					selector: window.__dlaPage.selectorPath(button, { stop: document.body, prefix: 'body > ' }),
					inMain: Boolean( button.closest( mainSelector ) ),
					...( button.id ? { id: button.id } : {} ),
					label: name( button ),
					siblings: Array.from( button.parentElement?.children ?? [] ).filter( child => child.tagName === 'BUTTON' ).map( name ),
				};
			} );
		const current = location.href.replace( /#.*$/, '' );
		const namesNoOtherDocument = ( href: string | null ) => {
			if ( href === null || ! href.trim() ) return true;
			try {
				const target = new URL( href, document.baseURI );
				return ! target.hash && ! href.includes( '#' ) && target.href === current;
			} catch {
				return false;
			}
		};
		const anchors = Array.from( document.querySelectorAll< HTMLAnchorElement >( 'header a,[role="banner"] a,nav a,[role="navigation"] a' ) )
			.filter( anchor => namesNoOtherDocument( anchor.getAttribute( 'href' ) ) && probeable( anchor ) && name( anchor ) &&
				! anchor.closest( '[hidden],[inert]' ) && ! anchor.parentElement?.closest( 'form,a' ) && ! anchor.querySelector( 'a,button' ) )
			.slice( 0, Math.max( 0, limit - buttons.length ) ).map( anchor => ( {
				selector: window.__dlaPage.selectorPath(anchor, { stop: document.body, prefix: 'body > ' }),
				inMain: Boolean( anchor.closest( mainSelector ) ),
				...( anchor.id ? { id: anchor.id } : {} ),
				label: name( anchor ),
				siblings: Array.from( anchor.parentElement?.closest( group )?.querySelectorAll( 'a' ) ?? [] ).map( name ),
				anchor: true as const,
			} ) );
		const targetlessFragment = ( href: string | null ) => {
			if ( ! href || href[ 0 ] !== '#' || href.length < 2 ) return undefined;
			const raw = href.slice( 1 );
			let decoded = raw;
			try {
				decoded = decodeURIComponent( raw );
			} catch { /* The raw fragment is still looked up. */ }
			if ( decoded.toLowerCase() === 'top' ) return undefined;
			for ( const fragment of new Set( [ raw, decoded ] ) )
				if ( document.getElementById( fragment ) || document.querySelector( `a[name="${ CSS.escape( fragment ) }"]` ) ) return undefined;
			return href;
		};
		// One copy per href: the first rendered one, else the first in a closed menu.
		const fragmentCopies = new Map< string, { anchor: HTMLAnchorElement; rendered: boolean } >();
		for ( const anchor of Array.from( document.querySelectorAll< HTMLAnchorElement >( 'a[href^="#"]' ) ) ) {
			const href = targetlessFragment( anchor.getAttribute( 'href' ) );
			if ( ! href || fragmentCopies.get( href )?.rendered || runtimeOwned( anchor ) || skip && anchor.matches( skip ) ) continue;
			if ( anchor.matches( '[aria-haspopup],[aria-expanded],[aria-controls],[role="tab"],[aria-pressed],[role="button"]' ) ) continue;
			if ( anchor.parentElement?.closest( 'form,a' ) || anchor.querySelector( 'a,button' ) ) continue;
			const rect = anchor.getBoundingClientRect();
			const style = getComputedStyle( anchor );
			const rendered = rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && ! anchor.closest( '[hidden],[inert]' );
			if ( rendered || ! fragmentCopies.has( href ) ) fragmentCopies.set( href, { anchor, rendered } );
		}
		const fragments = [ ...fragmentCopies ].slice( 0, fragmentLimit ).map( ( [ href, { anchor, rendered } ] ) => ( {
			selector: window.__dlaPage.selectorPath(anchor, { stop: document.body, prefix: 'body > ' }),
			inMain: Boolean( anchor.closest( mainSelector ) ),
			...( anchor.id ? { id: anchor.id } : {} ),
			label: name( anchor ),
			siblings: [] as string[],
			href,
			resolvedHref: anchor.href,
			anchor: true as const,
			...( rendered ? {} : { dispatch: true as const } ),
		} ) );
		return [ ...buttons, ...anchors, ...fragments ] as Array< typeof buttons[ number ] & { anchor?: true; href?: string; resolvedHref?: string; dispatch?: true } >;
	}, { limit: MAX_ROUTE_CONTROLS, fragmentLimit: MAX_FRAGMENT_ROUTE_ANCHORS, skip: options.skip, runtimeRoots: PORTABLE_WIDGET_OWNERSHIP_SOURCE, mainSelector: MAIN_REGION_SELECTOR, group: ROUTE_ANCHOR_GROUP } );
	const original = new URL( sourceUrl );
	const routes: CapturedRouteNavigation[] = [];
	// Same-URL clicks that replace the main region reach in-place views.
	// A target-less fragment anchor is only recorded when it changes the path.
	const views = candidates.some( candidate => ! candidate.inMain && ! candidate.href ) ? await inPlaceViewProbe( page, sourceUrl ) : undefined;
	// Clicking a body anchor scrolls it into view; the page is returned where it rested.
	const scroll = candidates.some( candidate => candidate.href ) ? await page.evaluate( () => [ scrollX, scrollY ] ).catch( orElse( undefined ) ) : undefined;
	const unmoved: typeof candidates = [];
	const observed = ( { inMain: _inMain, anchor: _anchor, dispatch: _dispatch, ...candidate }: typeof candidates[ number ], url: string ) => routes.push( { ...candidate, url } );
	const urlChanged = ( timeout: number ) => page.waitForFunction( ( before: string ) => location.href !== before, sourceUrl, { timeout } ).catch( orElse( undefined ) );
	const reachedRoute = (): string | undefined => {
		const after = new URL( page.url() );
		return after.origin === original.origin && ( after.pathname !== original.pathname || after.search !== original.search ) ? after.href : undefined;
	};
	/** The control clicked last, until its outcome is recorded. */
	let clicked: typeof candidates[ number ] | undefined;
	/** A menu may be rendered again until then; set by each click and return, so a menu that is gone is waited for once. */
	let menuDeadline = 0;
	/** Record the route the last click reached, however late, and return to the source; false when the page stays away. */
	const settleClick = async (): Promise< boolean > => {
		if ( page.url() === sourceUrl ) return true;
		const route = reachedRoute();
		if ( clicked && route ) observed( clicked, route );
		clicked = undefined;
		if ( ! await returnToSource( page, sourceUrl ) ) return false;
		menuDeadline = Date.now() + 1_000;
		// A router may replace its navigation nodes on back; do not apply stale selectors.
		await page.waitForTimeout( 200 );
		await views?.mark();
		return true;
	};
	/** Ready the page for a click: false when the control is gone, undefined when the page stays away from its source. */
	const prepare = async ( candidate: typeof candidates[ number ] ): Promise< boolean | undefined > => {
		// The last click's URL can still change while this waits and marks.
		for ( let attempt = 0; attempt < 2; attempt++ ) {
			if ( ! await settleClick() ) return undefined;
			const named = await namesControl( page, candidate, menuDeadline );
			if ( named ) {
				await markRestingSurfaces( page );
				await views?.mark();
			}
			if ( page.url() === sourceUrl ) return named;
		}
		return undefined;
	};
	let lateMs = SETTLE_WINDOWS.lateNavigationTotalMs;
	const unprobed: string[] = [];
	// A control with neither a label nor an href could not be wired at export.
	const probes = candidates.filter( candidate => candidate.label || candidate.href );
	let stopped = page.url() === sourceUrl ? undefined : 'the page was not at its source URL';
	for ( const [ index, candidate ] of probes.entries() ) {
		const ready = stopped ? undefined : await prepare( candidate );
		if ( ready === undefined ) stopped ??= 'the page did not return to its source URL';
		if ( stopped ) {
			unprobed.push( ...probes.slice( index ).map( control => control.label || control.href! ) );
			break;
		}
		if ( ! ready ) {
			unprobed.push( candidate.label || candidate.href! );
			continue;
		}
		try {
			clicked = candidate;
			if ( ! candidate.anchor ) await rememberFieldRest( page, candidate.selector );
			await clickRouteControl( page, candidate.selector, candidate.anchor, candidate.dispatch );
			await urlChanged( 500 );
			if ( reachedRoute() ) continue;
			// A click that opened a surface instead of navigating must not leave
			// it for the next candidate (or for initial-dialog capture); stop
			// probing a page it cannot restore. A field it widened is closed too.
			if ( ! candidate.anchor ) await observeFieldReveal( page );
			if ( ! await closeOpenedSurfaces( page, candidate.selector ) ) {
				if ( ! reachedRoute() ) stopped = `"${ candidate.label }" opened a surface that did not close`;
				continue;
			}
			if ( await closeOpenedDrawer( page, candidate.selector ) ) continue;
			if ( lateMs > 0 ) {
				const started = Date.now();
				await urlChanged( Math.min( lateMs, SETTLE_WINDOWS.lateNavigationMs ) );
				if ( reachedRoute() ) continue;
				lateMs -= Date.now() - started;
			}
			if ( candidate.href ) continue;
			if ( ! views || candidate.inMain ) {
				await closeOpenedMenu( page, candidate.selector );
				continue;
			}
			await settleDocument( page, 'in-place-view', { quietMs: 200, timeoutMs: 1_000 } ).catch( orElse( undefined ) );
			const view = await views.observe( candidate.label, candidate.selector );
			if ( view ) {
				observed( candidate, view );
				clicked = undefined;
			} else if ( ! await closeOpenedMenu( page, candidate.selector ) ) unmoved.push( candidate );
		} catch { /* A URL the failed click still reached is settled before the next one. */
		} finally {
			menuDeadline = Date.now() + 1_000;
		}
	}
	if ( ! stopped ) await settleClick();
	if ( unprobed.length ) options.onIncomplete?.( {
		code: 'route_probe_incomplete',
		reason: `${ unprobed.length } of ${ probes.length } navigation controls were not probed for routes: ${ stopped ?? 'they left the page after an earlier click' } (${ unprobed.join( ', ' ).slice( 0, 300 ) })`,
	} );
	if ( views && ! views.resting() ) {
		// A button that did nothing from the resting view may lead back to it.
		for ( const candidate of unmoved ) {
			await views.mark();
			await clickRouteControl( page, candidate.selector, candidate.anchor ).catch( orElse( undefined ) );
			await settleDocument( page, 'in-place-view', { quietMs: 200, timeoutMs: 1_000 } ).catch( orElse( undefined ) );
			const view = await views.observe( candidate.label, candidate.selector );
			if ( view ) observed( candidate, view );
			if ( views.resting() ) break;
		}
		if ( ! views.resting() ) await views.restoreMarkup();
	}
	if ( scroll && page.url() === sourceUrl ) await page.evaluate( ( [ x, y ] ) => scrollTo( x, y ), scroll ).catch( orElse( undefined ) );
	return routes;
}

/** The container whose anchor labels identify a route anchor's sibling group, at capture and at export. */
export const ROUTE_ANCHOR_GROUP = 'ul,ol,[role="menu"],[role="menubar"],nav,[role="navigation"],header,[role="banner"]';

/** Whether the selector still names this control; a router has until `deadline` to put its menu back. */
async function namesControl( page: Page, { selector, label, href }: { selector: string; label: string; href?: string }, deadline: number ): Promise< boolean > {
	for ( ;; ) {
		const named = await page.evaluate( ( { selector, label, href } ) => {
			const element = document.querySelector( selector );
			return element !== null && ( href === undefined || element.getAttribute( 'href' ) === href ) &&
				( element.getAttribute( 'aria-label' ) || element.textContent || '' ).replace( /\s+/g, ' ' ).trim() === label;
		}, { selector, label, href } ).catch( orElse( false ) );
		if ( named || Date.now() >= deadline ) return named;
		await page.waitForTimeout( 50 );
	}
}

/** Go back to `sourceUrl`; a click may have pushed more than one history entry. */
async function returnToSource( page: Page, sourceUrl: string ): Promise< boolean > {
	for ( let step = 0; step < 3 && page.url() !== sourceUrl; step++ ) {
		const from = page.url();
		const left = await page.evaluate( () => history.back() )
			.then( () => page.waitForURL( url => url.href !== from, { timeout: 3_000 } ) ).then( () => true, orElse( false ) );
		if ( ! left ) break;
	}
	return page.url() === sourceUrl;
}

/**
 * Click a route candidate. For an anchor, a window bubble-phase click listener
 * prevents the default action meanwhile: by then the router's own handlers have
 * run, and the default could only reload the current document and discard the
 * prepared page. A `dispatch` candidate (no copy is rendered at this width) is
 * activated through `HTMLElement.click()`, which runs the same handlers.
 */
async function clickRouteControl( page: Page, selector: string, anchor: true | undefined, dispatch?: true ): Promise< void > {
	if ( ! anchor ) return page.locator( selector ).click( { timeout: 1_000 } );
	const guard = ( on: boolean ) => page.evaluate( install => {
		const holder = globalThis as typeof globalThis & { __dlaRouteProbeGuard?: ( event: Event ) => void };
		if ( holder.__dlaRouteProbeGuard ) removeEventListener( 'click', holder.__dlaRouteProbeGuard );
		holder.__dlaRouteProbeGuard = undefined;
		if ( ! install ) return;
		holder.__dlaRouteProbeGuard = event => event.preventDefault();
		addEventListener( 'click', holder.__dlaRouteProbeGuard );
	}, on ).catch( orElse( undefined ) );
	await guard( true );
	try {
		if ( dispatch ) await page.locator( selector ).first().evaluate( element => ( element as HTMLElement ).click(), undefined, { timeout: 1_000 } );
		else await page.locator( selector ).click( { timeout: 1_000 } );
	} finally {
		await guard( false );
	}
}

const OPENED_SURFACE_SELECTOR = 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]';

/** Remember which elements and semantic dialog surfaces are visible, and which drawers rest off screen, before a route-probe click. */
async function markRestingSurfaces( page: Page ): Promise< void > {
	await page.evaluate( ( { surfaceSelector, mainSelector } ) => {
		const resting = new WeakSet< Element >( Array.from( document.querySelectorAll( surfaceSelector ) )
			.filter( element => window.__dlaPage.visible( element, { opacity: 'own' } ) ) );
		( globalThis as typeof globalThis & { __dlaRouteProbeResting?: WeakSet< Element > } ).__dlaRouteProbeResting = resting;
		( globalThis as typeof globalThis & { __dlaRouteProbeVisible?: WeakSet< Element > } ).__dlaRouteProbeVisible =
			new WeakSet( Array.from( document.body.querySelectorAll( '*' ) ).filter( element => window.__dlaPage.visible( element ) ) );
		const drawers = new Map< Element, string >();
		for ( const element of Array.from( document.body.querySelectorAll( '*' ) ) ) {
			const style = getComputedStyle( element );
			if ( style.position !== 'fixed' && style.position !== 'absolute' ) continue;
			const rect = element.getBoundingClientRect();
			if ( rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth ) continue;
			// Views and slides move inside the main region; a drawer is page chrome.
			if ( element.closest( mainSelector ) || element.querySelector( mainSelector ) || ! window.__dlaPage.visible( element, { opacity: 'own' }, { rect, style } ) ) continue;
			drawers.set( element, `${ Math.round( rect.left + scrollX ) },${ Math.round( rect.top + scrollY ) }` );
		}
		( globalThis as typeof globalThis & { __dlaRouteProbeDrawers?: Map< Element, string > } ).__dlaRouteProbeDrawers = drawers;
	}, { surfaceSelector: OPENED_SURFACE_SELECTOR, mainSelector: MAIN_REGION_SELECTOR } ).catch( orElse( undefined ) );
}

/**
 * Close a drawer a route-probe click slid into view; true when one was found.
 * An off-canvas menu is often a plain positioned element with no dialog
 * semantics. Left open it covers its own trigger, so the popup probe that
 * follows could neither open nor record it.
 */
async function closeOpenedDrawer( page: Page, triggerSelector: string ): Promise< boolean > {
	const facts = await page.evaluate( triggerSelector => {
		const drawers = [ ...( globalThis as typeof globalThis & { __dlaRouteProbeDrawers?: Map< Element, string > } ).__dlaRouteProbeDrawers ?? [] ];
		const trigger = document.querySelector( triggerSelector );
		return drawers.map( ( [ element, pos ], ref ) => {
			const rect = element.getBoundingClientRect();
			const style = getComputedStyle( element );
			const width = Math.min( rect.right, innerWidth ) - Math.max( rect.left, 0 );
			const height = Math.min( rect.bottom, innerHeight ) - Math.max( rect.top, 0 );
			element.setAttribute( 'data-lib-route-probe-drawer', String( ref ) );
			return {
				ref, parent: -1, controlled: false, semantic: false, pos, inTrigger: trigger?.contains( element ) ?? false,
				visible: window.__dlaPage.visible( element, { opacity: 'ancestors' }, { rect } ), viewportArea: Math.max( 0, width ) * Math.max( 0, height ),
				position: style.position, transformed: style.transform !== 'none', left: rect.left + scrollX, top: rect.top + scrollY,
				interactive: element.querySelector( 'a[href],button,[role="button"]' ) !== null,
				spontaneous: false, slideSet: false, restingChrome: false, containsTrigger: trigger !== null && element.contains( trigger ),
			};
		} );
	}, triggerSelector ).catch( orElse( [] ) );
	try {
		const drawer = facts.find( fact => ! fact.containsTrigger && slidIntoView( fact ) );
		if ( ! drawer ) return false;
		await closeCapturedDialog( page, `[data-lib-route-probe-drawer="${ drawer.ref }"]`, triggerSelector );
		return true;
	} finally {
		await page.evaluate( () => {
			for ( const element of document.querySelectorAll( '[data-lib-route-probe-drawer]' ) ) element.removeAttribute( 'data-lib-route-probe-drawer' );
			delete ( globalThis as typeof globalThis & { __dlaRouteProbeDrawers?: Map< Element, string > } ).__dlaRouteProbeDrawers;
		} ).catch( orElse( undefined ) );
	}
}

/**
 * Close a menu a route-probe click showed in the page flow; true when it closed.
 * A phone menu is often a plain element mounted beside its button, with no
 * dialog semantics and no resting position. Left open, the popup probe's own
 * click closes it, so the menu is never recorded.
 */
async function closeOpenedMenu( page: Page, triggerSelector: string ): Promise< boolean > {
	const opened = await page.evaluate( ( { triggerSelector, mainSelector } ) => {
		const resting = ( globalThis as typeof globalThis & { __dlaRouteProbeVisible?: WeakSet< Element > } ).__dlaRouteProbeVisible;
		const trigger = document.querySelector( triggerSelector );
		const chrome = trigger?.closest( 'header,[role="banner"]' ) ?? trigger?.closest( 'nav,[role="navigation"]' )?.parentElement;
		if ( ! resting || ! trigger || ! chrome ) return false;
		const menu = Array.from( chrome.querySelectorAll( '*' ) ).find( element =>
			! resting.has( element ) && element.parentElement !== null && resting.has( element.parentElement ) &&
			! element.contains( trigger ) && ! trigger.contains( element ) && ! element.closest( mainSelector ) &&
			element.querySelector( 'a[href],button' ) !== null && window.__dlaPage.visible( element ) );
		menu?.setAttribute( 'data-lib-route-probe-menu', '' );
		return menu !== undefined;
	}, { triggerSelector, mainSelector: MAIN_REGION_SELECTOR } ).catch( orElse( false ) );
	if ( ! opened ) return false;
	const menu = '[data-lib-route-probe-menu]';
	try {
		await page.locator( triggerSelector ).click( { timeout: 1_000 } );
		await page.locator( menu ).waitFor( { state: 'hidden', timeout: DIALOG_WAIT_MS } );
		return true;
	} catch {
		return false;
	} finally {
		await page.evaluate( menu => document.querySelector( menu )?.removeAttribute( 'data-lib-route-probe-menu' ), menu ).catch( orElse( undefined ) );
	}
}

/** Close semantic dialog surfaces a route-probe click revealed; false when one stays open. */
async function closeOpenedSurfaces( page: Page, triggerSelector: string ): Promise< boolean > {
	const opened = await page.evaluate( surfaceSelector => {
		const resting = ( globalThis as typeof globalThis & { __dlaRouteProbeResting?: WeakSet< Element > } ).__dlaRouteProbeResting;
		for ( const element of document.querySelectorAll( '[data-lib-route-probe-surface]' ) ) element.removeAttribute( 'data-lib-route-probe-surface' );
		return Array.from( document.querySelectorAll( surfaceSelector ) )
			.filter( element => ! resting?.has( element ) && ! element.parentElement?.closest( surfaceSelector ) && window.__dlaPage.visible( element, { opacity: 'own' } ) )
			.map( ( element, index ) => {
				element.setAttribute( 'data-lib-route-probe-surface', String( index ) );
				return `[data-lib-route-probe-surface="${ index }"]`;
			} );
	}, OPENED_SURFACE_SELECTOR ).catch( orElse( [] as string[] ) );
	try {
		for ( const selector of opened ) {
			if ( ! await closeCapturedDialog( page, selector, triggerSelector ) ) return false;
		}
		return true;
	} finally {
		await page.evaluate( () => {
			for ( const element of document.querySelectorAll( '[data-lib-route-probe-surface]' ) ) element.removeAttribute( 'data-lib-route-probe-surface' );
		} ).catch( orElse( undefined ) );
	}
}

const POPUP_SURFACE_SELECTOR =
	'dialog,[role="dialog"],[aria-modal="true"],[role="listbox"],[role="menu"],[role="tree"],[role="grid"],nav,[class*="header-menu"]';
const SEMANTIC_POPUP_SELECTOR =
	'dialog,[role="dialog"],[aria-modal="true"],[role="listbox"],[role="menu"],[role="tree"],[role="grid"]';

/**
 * An element outside a choice group whose state follows the selection:
 * entry `i` is its `hidden` attribute, or its text, after choice `i`.
 */
export interface ChoiceEffect {
	selector: string;
	tag: string;
	hidden?: boolean[];
	text?: string[];
}

export interface CapturedDialogInteraction {
	/** An opened surface whose bounded interaction proof is incomplete is not an absent dialog. */
	status: 'captured' | 'observed-incomplete' | 'no-dialog' | 'click-failed' | 'unsupported';
	/**
	 * Distinguishes an in-page disclosure/accordion panel (content restored in
	 * place, before HTML serialization — see `hydrateDisclosureContent`) from a
	 * runtime-created popup/menu dialog (wired post-hoc by `wireCapturedDialogs`
	 * onto the authored trigger), from a selectable set whose
	 * members drive one shared region (`selectable-set`), and from a choice group
	 * whose members change their own attributes or styles (`choice-group`), and
	 * a finite image cycle with an observed image-opened lightbox (`gallery`). Omitted/`'dialog'`
	 * preserves the pre-existing shape for callers that predate this field.
	 */
	kind?: 'dialog' | 'disclosure' | 'selectable-set' | 'choice-group' | 'typed-search' | 'gallery';
	/** Directional replay requires a complete cycle, inverse edges and source restoration. */
	gallery?: { inline: CapturedGallery; lightbox?: CapturedGallery; closed?: boolean; selection?: number[]; viewportRestoration?: 'verified' | 'unverified' };
	collectionFilter?: import('./typed-search-capture.js').CapturedCollectionFilter;
	trigger: {
		menuTriggerSelector?: string;
		selector: string;
		tag: string;
		id?: string;
		role?: string;
		ariaHaspopup: string;
		ariaControls?: string;
		label?: string;
		dataBindings: Record< string, string >;
	};
	/** The press opened no dialog, but showed and focused a field already in the page. */
	fieldReveal?: FieldReveal;
	/** Further controls observed to open this same dialog with the same markup. */
	sharedTriggers?: CapturedDialogInteraction[ 'trigger' ][];
	dialog?: {
		selector: string;
		tag: string;
		id?: string;
		/** Semantic surface role resolved through aria-controls, independent of the serialized outer box. */
		role?: string;
		ariaModal: boolean;
		ariaLabel?: string;
		presentation?: 'modal' | 'dropdown' | 'overlay' | 'in-place';
		/** Source panel rests in normal flow at a width where its trigger is concealed. */
		restingInline?: boolean;
		/** Menu and launcher were both hidden at a sampled width, with no inline observation. */
		restingConcealed?: boolean;
		html: string;
		htmlBytes: number;
		htmlTruncated: boolean;
		/**
		 * Stylesheet rules the page added while this panel opened (for example a
		 * runtime utility-CSS engine compiling the panel's classes). The page's
		 * serialized styles predate the panel, so without these it renders unstyled.
		 */
		css?: string;
		/** The profile this was captured on: a site can style one popup differently per device. */
		device?: string;
		/**
		 * Rules the page already held before the panel opened that style the open
		 * panel. They are not part of `css` - they are already in this page's
		 * styles - but another route the panel is reused on may lack them (see
		 * `chrome-reuse.ts`).
		 */
		baselineRules?: string[];
		/**
		 * Offset of the panel's top-left corner from its trigger's, in CSS pixels,
		 * when source script placed the panel against the trigger. The panel's own
		 * inline position holds only for the layout it was captured in.
		 */
		anchor?: { x: number; y: number };
		/** Observed local ancestor transitions and panel placement, verified by source restoration. */
		ancestorState?: CapturedDropdownAncestorState;
		rootClassState?: CapturedRootClassState[];
		/**
		 * The panel's own control that closed it when clicked: its tag, label and
		 * element-child path from the serialized panel root.
		 */
		closeControl?: { tag: string; label: string; path: number[] };
		/** Box-tree evidence of the open panel per captured viewport; export binds it to the exported markup (`panel-box-trees.ts`). */
		boxTree?: PanelBoxTree;
	};
	/**
	 * Present on `kind: 'selectable-set'` states. `size` is how many members
	 * were recognised; `index` is this member's document order. Driving may
	 * stop before `size` when a cap is hit.
	 */
	set?: {
		selector: string;
		size: number;
		index: number;
	};
	/**
	 * Present on captured `kind: 'choice-group'` states. This is observed
	 * evidence, not a guessed form-value model: absent source values and
	 * selection semantics are represented as `null`.
	 */
	choiceGroup?: {
		group: {
			selector: string;
			tag: string;
			id?: string;
			label?: string;
			labelSelector?: string;
			formSelector?: string;
		};
		choices: Array< {
			index: number;
			selector: string;
			tag: string;
			id?: string;
			role?: string;
			label?: string;
			value: string | null;
		} >;
		transition: {
			selectedIndex: number;
			selected: Array< boolean | null >;
			html: string;
			htmlBytes: number;
			htmlTruncated: boolean;
		};
		/** Replay is emitted only when bounded histories show activation-determined transitions. */
		replay: 'activation-determined' | 'unsupported';
		replayReason?: string;
		/** Whether source actions restored the live group without replacing its nodes. */
		restoration: 'verified' | 'unverified';
		/** Partial drives are evidence only and cannot be replayed as complete groups. */
		coverage: 'complete' | 'partial';
		/**
		 * The scroll container the choices move, when they do: `children[i]` is the
		 * element child choice `i` scrolls it to. Its content does not change.
		 */
		scroller?: { selector: string; tag: string; children: number[] };
		/** Elements outside the group that the choices hide, show or relabel. */
		effects?: ChoiceEffect[];
	};
	/** Why the outcome is not whole. On a `captured` dialog: its recorded panel was still loading or empty at the bound. */
	error?: string;
	/**
	 * The entrypoint whose shared-chrome probe recorded this state; its selectors
	 * were rebased onto this route and verified here (see `chrome-reuse.ts`).
	 */
	reusedFrom?: string;
}

export interface CapturedInitialDialog {
	status: 'captured' | 'no-close-control' | 'dismissal-unverified';
	/** This evidence is intentionally separate from trigger-opened dialog states. */
	initiallyVisible: true;
	dialog: NonNullable< CapturedDialogInteraction[ 'dialog' ] >;
	dismissal?: {
		control: { selector: string; tag: string; label?: string };
		verified: boolean;
	};
	error?: string;
}

export interface CapturedUpload {
	trigger: string;
	triggerId?: string;
	label: string;
	selector: string;
	id: string;
	name: string;
	accept: string;
	multiple: boolean;
}

export interface InteractionStatesReport {
	uploads?: CapturedUpload[];
	schema: typeof INTERACTION_STATES_SCHEMA | typeof LEGACY_INTERACTION_STATES_SCHEMA;
	sourceUrl: string;
	viewport: { width: number; height: number };
	capturedAt: string;
	states: CapturedDialogInteraction[];
	/** A phase budget expired; completed evidence remains usable, not exhaustive. */
	coverage?: 'partial';
	components?: import('./component-states.js').CapturedComponent[];
	routeNavigation?: CapturedRouteNavigation[];
	/** Dialogs already visible after the page's normal runtime settling. */
	initialDialogs?: CapturedInitialDialog[];
}

interface TriggerDescriptor {
	/** Rests inside `<details>`; `toggle` is the control that renders those details, when they are hidden too. */
	disclosed?: { toggle?: string };
	uploadTriggerPath?: string;
	menuTriggerSelector?: string;
	index: number;
	selector: string;
	probeSelector: string;
	tag: string;
	id?: string;
	role?: string;
	ariaHaspopup: string;
	ariaControls?: string;
	label?: string;
	dataBindings: Record< string, string >;
}

interface DialogDescriptor {
	selector: string;
	tag: string;
	id?: string;
	role?: string;
	ariaModal: boolean;
	ariaLabel?: string;
	/** `dropdown` when the panel opens in page flow or anchored, not as a viewport-covering overlay. */
	presentation?: 'modal' | 'dropdown';
	html: string;
	boxTree?: PanelBoxTree;
}

interface CloseControlDescriptor {
	selector: string;
	tag: string;
	label?: string;
}

/**
 * The trigger as it is now, marked expanded for a source that never says so.
 * With `controls`, only while the selector still names that panel's trigger.
 */
async function openTriggerMarkup( page: Page, selector: string, controls?: string ): Promise< string | undefined > {
	return page.evaluate( ( { selector, controls } ) => {
		const trigger = document.querySelector( selector );
		if ( ! trigger || controls !== undefined && trigger.getAttribute( 'aria-controls' ) !== controls ) return undefined;
		const clone = trigger.cloneNode( true ) as Element;
		clone.setAttribute( 'aria-expanded', 'true' );
		return clone.outerHTML;
	}, { selector, controls } );
}

/** Explore an authored aria-controls disclosure using the popup evidence contract. */
export async function captureControlledDisclosure( page: Page, selector: string, heights?: WindowHeightBudget ): Promise< {
	evidence?: CapturedDialogInteraction;
	restored: boolean;
	dismissal?: { selector: string; action: 'click' | 'keyboard' };
	/** The trigger's markup while the panel was open; present with `evidence`. */
	openTrigger?: string;
	closedHtml?: string;
	panel?: string;
	clipped?: true;
} > {
	await ensurePageHelpers(page);
	await rememberBaselinePanels( page );
	await rememberDropdownAncestors( page, selector );
	const closedRoots = await rootClasses( page );
	const trigger = await page.locator( selector ).evaluate( element => ( {
		selector: '', tag: element.tagName.toLowerCase(),
		...( element.id ? { id: element.id } : {} ),
		ariaHaspopup: element.getAttribute( 'aria-haspopup' ) ?? '',
		ariaControls: element.getAttribute( 'aria-controls' ) ?? undefined,
		label: element.getAttribute( 'aria-label' ) ?? element.textContent?.trim(),
		dataBindings: Object.fromEntries( Array.from( element.attributes ).filter( attr => attr.name.startsWith( 'data-' ) && !attr.name.startsWith( 'data-lib-' ) ).map( attr => [ attr.name, attr.value ] ) ),
	} ) );
	trigger.selector = selector;
	const baseline = await page.locator( selector ).evaluate( element => {
		const panel = window.__dlaPage.controlledPanel( element, element.getAttribute( 'aria-controls' ) ?? '' );
		if ( ! panel ) return null;
		const path = window.__dlaPage.selectorPath( panel, { stop: document.body, prefix: 'body > ', id: 'unique-target' } );
		return { selector: path, repeatedId: ! path.startsWith( '#' ), html: ( element.outerHTML + panel.outerHTML )
			.replace( / data-lib-(?:visible-before|offscreen-pos|interaction-dialog)="[^"]*"/g, '' ).slice( 0, 512 * 1024 ) };
	} );
	const baselinePanel = baseline?.selector;
	const resting: { panel?: Awaited< ReturnType< typeof readDisclosurePanel > > } = {};
	const remember = async () => {
		await markVisibleBeforeActivation( page );
		if ( baselinePanel ) {
			await panelFootprintRestored( page, baselinePanel, true );
			resting.panel = await readDisclosurePanel( page, baselinePanel );
		}
	};
	await activateTrigger( page, selector, remember );
	await page.waitForTimeout( 150 );
	const before = resting.panel;
	const clipped = before?.visible && before.clipped ? before : undefined;
	const revealed = clipped && baselinePanel ? { selector: baselinePanel, role: undefined } : await firstNewVisibleDialog( page, [], selector, true );
	if ( ! revealed ) return { restored: false };
	await waitForDialogContentStable( page, revealed.selector );
	const closedClipping = async () => {
		const current = await readDisclosurePanel( page, revealed.selector );
		return Boolean( clipped && current?.visible && current.clipped && current.height === clipped.height &&
			current.pose === clipped.pose && current.content === clipped.content && await page.locator( selector ).getAttribute( 'aria-expanded' ) === 'false' );
	};
	if ( clipped ) {
		const opened = await readDisclosurePanel( page, revealed.selector );
		if ( ! opened?.visible || opened.height <= clipped.height || opened.content !== clipped.content || opened.pose === clipped.pose || await page.locator( selector ).getAttribute( 'aria-expanded' ) !== 'true' ) {
			if ( ! await closedClipping() ) await closeCapturedDialog( page, revealed.selector, selector, closedClipping );
			return { restored: false };
		}
	}
	const snapshot = await snapshotDialog( page, revealed.selector, undefined, Boolean( clipped ) );
	if ( ! snapshot ) return { restored: false };
	const openMarkup = await openTriggerMarkup( page, selector, trigger.ariaControls );
	const panelSelector = await page.locator( revealed.selector ).evaluate( element =>
		( globalThis as unknown as { __dlaPanelSelectors?: WeakMap< Element, string > } ).__dlaPanelSelectors?.get( element ) ?? null );
	const ancestors = await observeDropdownAncestors( page, revealed.selector, true );
	const rootClassState = rootClassDelta( closedRoots, await rootClasses( page ) );
	const css = await rulesAddedSinceActivation( page );
	const baselineRules = await baselineRulesStyling( page, revealed.selector );
	const bounded = boundHtml( snapshot.html );
	// The controlled form can be an in-flow wrapper around a fixed lightbox.
	const presentation = await page.locator( revealed.selector ).evaluate( panel => {
		const overlay = [ panel, ...panel.querySelectorAll( '*' ) ].some( element => {
			const rect = element.getBoundingClientRect();
			return getComputedStyle( element ).position === 'fixed' && rect.width * rect.height >= 0.6 * innerWidth * innerHeight;
		} );
		return overlay ? 'overlay' as const : getComputedStyle( panel ).position === 'static' ? 'in-place' as const : 'dropdown' as const;
	} );
	// A panel that opened below the fold changes nothing inside the viewport, so
	// that footprint would call it closed at once. Watch its rendered boxes then.
	const offscreen = ! clipped && baselinePanel !== undefined && await panelFootprintRestored( page, baselinePanel );
	const closed = clipped ? closedClipping : () => baselinePanel
		? panelFootprintRestored( page, baselinePanel, false, offscreen )
		: panelIntersectsViewport( page, revealed.selector ).then( visible => ! visible );
	const dismissal = await closeCapturedDialog( page, revealed.selector, selector, closed );
	const restored = await page.locator( selector ).getAttribute( 'aria-expanded' ) === 'false' && await closed();
	const ancestorState = await verifyDropdownRestoration( page, ancestors, revealed.selector );
	const rootsRestored = await rootClassesRestored( page, rootClassState, DIALOG_WAIT_MS );
	// A page can take the trigger away while its panel is open; it is back by now.
	const openTrigger = openMarkup ?? await openTriggerMarkup( page, selector );
	if ( openTrigger === undefined ) return { restored: false };
	const panel = snapshot.id === trigger.ariaControls ? baselinePanel : undefined;
	const dialog: CapturedPanel = {
		...snapshot, ...( revealed.role ? { role: revealed.role } : {} ),
		selector: panel ?? panelSelector ?? revealed.selector, presentation,
		html: bounded.html, htmlBytes: bounded.bytes, htmlTruncated: bounded.truncated,
		ancestorState, ...( rootsRestored ? { rootClassState } : {} ), ...( css ? { css } : {} ), ...( baselineRules.length ? { baselineRules } : {} ),
	};
	// A clipped panel is the page's own content, sized by what it holds.
	if ( restored && ! clipped ) await followWindowHeights( page, [ { dialog, activate: selector, disclosure: { remember, closed } } ], heights );
	return { restored, dismissal, openTrigger, ...( panel && baseline && ( clipped || baseline.repeatedId ) ? { panel, closedHtml: baseline.html } : {} ), ...( clipped ? { clipped: true as const } : {} ), evidence: {
		status: 'captured', kind: 'disclosure', trigger, dialog,
	} };
}

async function readDisclosurePanel( page: Page, selector: string ) {
	return page.evaluate( selector => {
		const panel = document.querySelector( selector );
		if ( ! panel ) return null;
		const style = getComputedStyle( panel );
		return {
			visible: window.__dlaPage.visible( panel, { opacity: 'ancestors' } ),
			clipped: /^(hidden|clip|auto|scroll)$/.test( style.overflowY ) && panel.scrollHeight > panel.clientHeight + 1,
			height: panel.getBoundingClientRect().height,
			pose: JSON.stringify( [ panel.getAttribute( 'class' ), panel.getAttribute( 'style' ) ] ),
			content: panel.innerHTML.replace( / data-lib-(?:visible-before|offscreen-pos)="[^"]*"/g, '' ),
		};
	}, selector );
}

// Keep node identities in the probe realm. Only a file click nested in this
// trigger's click can corroborate a page-wide Playwright chooser event.
async function watchUpload( page: Page, trigger: TriggerDescriptor ) {
	return page.evaluateHandle( ( { probeSelector, selector, uploadTriggerPath } ) => {
		const originals = ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers;
		const button = originals?.get( probeSelector );
		const form = button?.closest( 'form' );
		if ( ! uploadTriggerPath || ! button || ! form || button.closest( '[role=menu]' ) ) return;
		const matches = ( node: Element, path: string ) => node.isConnected && document.querySelectorAll( path ).length === 1 && node.matches( path );
		const describe = ( input: HTMLInputElement ) => ( {
			trigger: uploadTriggerPath,
			triggerId: button.id, label: ( button.getAttribute( 'aria-label' ) || button.textContent || '' ).trim(),
			selector: window.__dlaPage.selectorPath( input, { stop: document.body, prefix: 'body > ' } ),
			id: input.id, name: input.name, accept: input.accept, multiple: input.multiple,
		} );
		const eligible = ( input: HTMLInputElement ) => originals?.get( 'file:' + describe( input ).selector ) === input && input.form === form && input.matches( 'input[type=file]:enabled:not([form])' ) &&
			( ! input.id || Array.from( document.querySelectorAll( '[id]' ) ).filter( node => node.id === input.id ).length === 1 );
		const fields = new Map( Array.from( form.querySelectorAll< HTMLInputElement >( 'input[type=file]' ) ).filter( eligible ).map( input => [ input, describe( input ) ] ) );
		if ( ! fields.size || ! matches( button, selector ) ) return;
		let activation: Event | undefined;
		const clicked: HTMLInputElement[] = [];
		const observe = ( event: Event ) => {
			if ( activation?.eventPhase && event.target instanceof HTMLInputElement && fields.has( event.target ) ) clicked.push( event.target );
			if ( event.composedPath().includes( button ) ) activation = event;
		};
		document.addEventListener( 'click', observe, true );
		return () => {
			document.removeEventListener( 'click', observe, true );
			const input = clicked[ 0 ];
			if ( clicked.length !== 1 || ! input || ! eligible( input ) || ! matches( button, selector ) || button.closest( 'form' ) !== form ) return;
			const field = fields.get( input )!;
			if ( matches( input, field.selector ) && JSON.stringify( describe( input ) ) === JSON.stringify( field ) ) return field;
		};
	}, trigger );
}

/**
 * Probe the page's popup triggers. Each completed outcome is appended to
 * `options.states` as soon as it is recorded, so a caller whose probe budget
 * expires mid-probe keeps the outcomes already observed. With `retryUnopened`,
 * a control that declares a popup but opened nothing is activated once more: on
 * a busy page the first click can outrun the source's handlers or the wait. So
 * is one that declares none but that `opensElsewhere` says another page opened.
 * `disclosedSkip` replaces `skip` for buttons inside `<details>`: the
 * component explorer owns a disclosure, but not the dialogs its buttons open.
 * `remainingMs` tells the time left to the caller's own budget.
 */
export async function captureTriggeredDialogs(
	page: Page,
	sourceUrl: string,
	options: { skip?: string; disclosedSkip?: string; launcherSkip?: string; navigationSkip?: string; onRoutesIncomplete?: ( diagnostic: ProfileDiagnostic ) => void; states?: CapturedDialogInteraction[]; popupTriggers?: AnnouncedTrigger[]; retryUnopened?: boolean; opensElsewhere?: ( trigger: CapturedDialogInteraction[ 'trigger' ] ) => Promise< boolean >; remainingMs?: () => number } = {}
): Promise< InteractionStatesReport > {
	await ensurePageHelpers(page);
	const viewport = page.viewportSize() ?? { width: 0, height: 0 };
	// The page's resting root classes, before any probe clicks a control.
	const pageRoots = await rootClasses( page ).catch( orElse( undefined ) );
	let restingRoots = pageRoots;
	// Initially visible dialogs describe the resting page: capture (and
	// dismiss) them before any probe clicks a control that could open one.
	const initialDialogs = await captureInitiallyVisibleDialogs( page );
	const uploads: CapturedUpload[] = [];
	// Route transitions and popup transitions share controls. Observe routes
	// first, restore them, then exclude proven destinations from popup clicks.
	const launcherSkip = [ options.launcherSkip, options.skip ].filter( Boolean ).join( ',' ) || undefined;
	const routeNavigation = await captureRouteNavigation( page, sourceUrl, { skip: options.navigationSkip ?? launcherSkip, onIncomplete: options.onRoutesIncomplete } ).catch( orElse( [] ) );
	const skip = [ options.skip, ...routeNavigation.map( route => route.selector ) ].filter( Boolean ).join( ',' ) || undefined;
	const disclosedSkip = options.disclosedSkip === undefined ? skip : [ options.disclosedSkip, ...routeNavigation.map( route => route.selector ) ].filter( Boolean ).join( ',' ) || undefined;
	await rememberBaselinePanels( page );
	const triggers = ( await page.evaluate( ( { limit, panelLimit, popupTypes, plainLimit, navLimit, disclosedLimit, iconMax, skip, disclosedSkip, launcherSkip, runtimeRoots }: { limit: number; panelLimit: number; popupTypes: string[]; plainLimit: number; navLimit: number; disclosedLimit: number; iconMax: number; skip?: string; disclosedSkip?: string; launcherSkip?: string; runtimeRoots: string } ) => {
		const runtimeOwned = new Function( 'return (' + runtimeRoots + ')' )() as (element: Element) => boolean;
		const excluded = ( element: Element ): boolean => runtimeOwned( element ) || skip !== undefined && element.matches( skip );
		const owned = ( element: Element ): boolean => excluded( element ) || launcherSkip !== undefined && element.matches( launcherSkip );
		const ownedDisclosed = ( element: Element ): boolean => runtimeOwned( element ) || disclosedSkip !== undefined && element.matches( disclosedSkip ) || launcherSkip !== undefined && element.matches( launcherSkip );
		const visible = (element: Element) => window.__dlaPage.visible(element, { opacity: 'own' });
		const sourceSelector = (element: Element) => window.__dlaPage.selectorPath(element, { stop: document.body, prefix: 'body > ', id: 'unique-target', index: 'if-repeated', escape: 'punctuation' });
		const probeTriggers = new Map< string, Element >();
		( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers = probeTriggers;
		for ( const input of document.querySelectorAll( 'form input[type=file]:enabled:not([form])' ) ) {
			probeTriggers.set( 'file:' + window.__dlaPage.selectorPath( input, { stop: document.body, prefix: 'body > ' } ), input );
		}
		const probeSelector = ( element: Element, index: number ): string => {
			const byId = element.id ? `#${ window.__dlaPage.cssEscape(element.id, 'punctuation') }` : '';
			const named = byId !== '' && document.querySelectorAll( byId ).length === 1;
			if ( ! named ) element.setAttribute( 'data-lib-interaction-trigger', String( index ) );
			const selector = named ? byId : `[data-lib-interaction-trigger="${ index }"]`;
			probeTriggers.set( selector, element );
			return selector;
		};
		const isActionButton = ( element: Element ): boolean => {
			if ( element.tagName !== 'BUTTON' && element.getAttribute( 'role' ) !== 'button' ) return false;
			if ( element.hasAttribute( 'disabled' ) || element.getAttribute( 'aria-disabled' ) === 'true' ) return false;
			// Controls that declare any state or relationship are probed (or captured) elsewhere.
			if ( element.matches( '[aria-haspopup],[aria-expanded],[aria-controls],[aria-pressed],[aria-selected],[aria-checked]' ) ) return false;
			const type = ( element.getAttribute( 'type' ) ?? '' ).toLowerCase();
			if ( type === 'submit' || type === 'reset' ) return false;
			if ( element.closest( 'form,nav,li,[role="navigation"],[role="tablist"],[role="menu"],[role="listbox"],[role="dialog"],dialog,header' ) ) return false;
			// A list item or a row of sibling buttons is a selectable set, not a single opener.
			const siblingButtons = Array.from( element.parentElement?.children ?? [] ).filter(
				( sibling ) => sibling.tagName === 'BUTTON' || sibling.getAttribute( 'role' ) === 'button'
			);
			if ( siblingButtons.length > 1 ) return false;
			return ( element.textContent ?? '' ).replace( /\s+/g, '' ).length > 0;
		};
		// Scroll-reveal sections start at opacity 0 until scrolled into view; the probe
		// click scrolls them in, so only layout presence is required here. Closed
		// `<details>` content keeps its layout boxes; it is probed with them open.
		const isPlainActionButton = ( element: Element ): boolean => isActionButton( element ) && window.__dlaPage.visible( element ) &&
			( ! element.matches( 'details:not([open]) *' ) || element.closest( 'summary' ) !== null );
		// A navigation item that is a button rather than a link opens a panel of
		// links (React-state dropdowns). It declares no popup semantics, so it is
		// recognized by where it sits and by being a short text label. A chevron
		// icon only orders the likelier openers first.
		const isNavDropdownButton = ( element: Element ): boolean => {
			if ( element.tagName !== 'BUTTON' && element.getAttribute( 'role' ) !== 'button' ) return false;
			if ( element.hasAttribute( 'disabled' ) || element.getAttribute( 'aria-disabled' ) === 'true' ) return false;
			if ( ! element.closest( 'header,nav,[role="navigation"]' ) ) return false;
			if ( element.closest( 'form,[role="dialog"],dialog,[role="menu"]' ) ) return false;
			const type = ( element.getAttribute( 'type' ) ?? '' ).toLowerCase();
			if ( type === 'submit' || type === 'reset' ) return false;
			const text = ( element.textContent ?? '' ).replace( /\s+/g, ' ' ).trim();
			if ( text.length === 0 || text.length > 30 ) return false;
			return visible( element );
		};
		const navDropdowns = Array.from( document.querySelectorAll( 'button,[role="button"]' ) )
			.filter( element => ! owned( element ) && isNavDropdownButton( element ) )
			.sort( ( a, b ) => Number( b.querySelector( 'svg' ) !== null ) - Number( a.querySelector( 'svg' ) !== null ) )
			.slice( 0, navLimit );
		const plain = Array.from( document.querySelectorAll( 'button,[role="button"]' ) )
			.filter( element => ! owned( element ) && isPlainActionButton( element ) )
			.slice( 0, plainLimit );
		const dialogMenuItem = ( candidate: Element ) => {
			const menu = document.getElementById( candidate.getAttribute( 'aria-controls' ) ?? '' );
			if ( ! candidate.id || ! menu?.matches( '[role="menu"][aria-hidden="true"]' ) || candidate.getAttribute( 'aria-expanded' ) !== 'false' ) return;
			const items = menu.querySelectorAll( 'button[role="menuitem"]' );
			const item = items[ 0 ];
			if ( items.length !== 1 || ! item?.id || ! item.matches( 'button[type="button"][id]:enabled' ) ||
				item.closest( 'form,a,[aria-disabled="true"]' ) || item.hasAttribute( 'form' ) || excluded( item ) ||
				( ! item.matches( '[aria-haspopup="dialog"]' ) && ! /(?:^|[-_])open(?:[-_]|$)/i.test( item.id ) ) ) return;
			return item;
		};
		const candidates = Array.from(
			document.querySelectorAll(
				'button[aria-haspopup],a[aria-haspopup],[role="button"][aria-haspopup],[role="combobox"],button,[role="button"]'
			)
		).filter( ( element ) => {
			if ( owned( element ) ) return false;
			if ( element.getAttribute( 'aria-disabled' ) === 'true' ) return false;
			if ( ! visible( element ) ) return false;
			const name = (
				element.getAttribute( 'aria-label' ) ||
				element.textContent ||
				''
			).replace( /\s+/g, ' ' );
			const popup = ( element.getAttribute( 'aria-haspopup' ) ?? '' ).toLowerCase();
			// `aria-haspopup="true"` is an ambiguous legacy alias for a menu.
			// Probe it only when the control also declares a collapsed/expanded
			// state; a visible newly revealed panel is still required to capture.
			if ( popupTypes.includes( popup ) || ( popup === 'true' && element.hasAttribute( 'aria-expanded' ) ) ) {
				const hasBinding =
					Boolean( element.getAttribute( 'aria-controls' ) ) ||
					Array.from( element.attributes ).some(
						( attribute ) =>
							/^data-(?:popup|modal|dialog)(?:id|target)?$/i.test( attribute.name ) &&
							Boolean( attribute.value )
					);
				const href = element.tagName === 'A' ? ( element.getAttribute( 'href' ) ?? '' ).trim() : '';
				if ( href && href !== '#' && ! href.startsWith( '#' ) && ! hasBinding ) return false;
				return true;
			}
			const controlsSurface = ( element.getAttribute( 'aria-controls' ) ?? '' ).split( /\s+/ ).some( id => {
				const target = document.getElementById( id );
				return target?.matches( '[role="listbox"],[role="dialog"]' ) || target?.querySelector( '[role="listbox"],[role="dialog"]' );
			} );
			if ( controlsSurface || dialogMenuItem( element ) ) return true;
			// A menu control is a menu control whether authored as <button> or as
			// role="button" (site builders often render the latter).
			const isButton = element.tagName === 'BUTTON' || element.getAttribute( 'role' ) === 'button';
			return element.getAttribute( 'role' ) === 'combobox' ||
				( isButton && ( element.getAttribute( 'role' ) === 'listbox' || /\bmenu\b/i.test( name ) ) );
		} );

		// An icon-only opener has no label to read. It counts when it draws one
		// small icon in site chrome while a group of links there is concealed.
		const chromeSelector = 'header,nav,[role="banner"],[role="navigation"]';
		const isIconOnlyMenuOpener = ( element: Element ): boolean => {
			const rect = element.getBoundingClientRect();
			if ( rect.width > iconMax || rect.height > iconMax ) return false;
			if ( ! element.matches( 'img,svg' ) && ! element.querySelector( 'i,span,img,svg,div' ) ) return false;
			for ( let chrome = element.closest( chromeSelector ); chrome; chrome = chrome.parentElement?.closest( chromeSelector ) ?? null ) {
				const links = Array.from( chrome.querySelectorAll( 'a[href]' ) );
				if ( links.filter( link => ! window.__dlaPage.visible( link, { opacity: 'ancestors' } ) ).length > 1 ) return true;
			}
			return false;
		};
		// Site builders also render a menu control as a plain element their
		// runtime binds a click to. Its pointer cursor and menu label are the
		// authored affordance; the observed revealed panel still decides capture.
		// Landmarks and script-only focus targets (a skip link's page shell)
		// contain a control; they do not own its click.
		const landmarks = [ 'banner', 'navigation', 'main', 'region', 'complementary', 'contentinfo', 'presentation', 'none' ];
		const interactiveOwner = 'a,button,label,form,dialog,select,summary,[tabindex]:not([tabindex="-1"]),' +
			`[role]${ landmarks.map( role => `:not([role="${ role }"])` ).join( '' ) }`;
		const pointerMenus = Array.from( document.querySelectorAll( 'div,span,p,li,img,svg' ) ).filter( element => {
			if ( owned( element ) || ! visible( element ) ) return false;
			if ( element.closest( interactiveOwner ) ) return false;
			if ( element.querySelector( 'a,button,input,select,textarea,[role="button"]' ) ) return false;
			if ( getComputedStyle( element ).cursor !== 'pointer' ) return false;
			const parent = element.parentElement;
			if ( parent && getComputedStyle( parent ).cursor === 'pointer' ) return false;
			const name = ( element.getAttribute( 'aria-label' ) || element.textContent || '' ).replace( /\s+/g, ' ' ).trim();
			if ( name.length === 0 ) return isIconOnlyMenuOpener( element );
			return name.length <= 30 && /\bmenu\b/i.test( name );
		} );
		// Prioritize site menus before applying the existing probe limits.
		const siteMenu = ( element: Element ) => /\bmenu\b/i.test( element.getAttribute( 'aria-label' ) || element.textContent || '' ) ||
			( element.closest( chromeSelector ) !== null && element.getAttribute( 'aria-haspopup' )?.toLowerCase() === 'menu' );
		const priorityMenus = new Set( [ ...candidates.filter( siteMenu ), ...pointerMenus ] );
		const ordered: Element[] = [];
		const menuTriggers = new Map< Element, Element >();
		for ( const candidate of [ ...priorityMenus, ...candidates.filter( element => ! priorityMenus.has( element ) ) ] ) {
			ordered.push( candidate );
			const item = dialogMenuItem( candidate );
			if ( ! item || menuTriggers.has( item ) || candidates.includes( item ) ) continue;
			menuTriggers.set( item, candidate );
			ordered.push( item );
		}
		for ( const element of [ ...navDropdowns, ...plain ] ) {
			if ( ! ordered.includes( element ) ) ordered.push( element );
		}
		const panels = new Set< Element >();
		const isFormDropdown = ( element: Element ) => element.matches( 'form [role="combobox"],form [aria-haspopup="listbox"]' );
		const probed = ordered.filter( ( element, index ) => {
			const panel = document.getElementById( element.getAttribute( 'aria-controls' ) ?? '' );
			const own = panel?.matches( '[role="menu"],[role="listbox"],[role="dialog"],dialog' ) && element.hasAttribute( 'aria-haspopup' ) && ! panels.has( panel );
			if ( panel ) panels.add( panel );
			return index < limit || own || isFormDropdown( element );
		} ).slice( 0, panelLimit );
		// A form cannot be answered without a dropdown's options, so when the
		// time budget is short those come before every popup but the site menus.
		const dropdowns = probed.filter( isFormDropdown );
		const others = probed.filter( element => ! dropdowns.includes( element ) );
		const chrome = others.findIndex( element => ! priorityMenus.has( element ) && ! element.closest( chromeSelector ) );
		others.splice( chrome < 0 ? others.length : chrome, 0, ...dropdowns );
		// Buttons inside `<details>` are probed last, each with its disclosure open,
		// first those that need no toggle pressed.
		const disclosed = new Map< Element, { toggle?: Element } >();
		const labels = new Set< string >();
		const toggles = Array.from( document.querySelectorAll( 'button[aria-controls][aria-expanded="false"]' ) )
			.filter( element => ! ownedDisclosed( element ) && ! element.closest( `form,details,[role="dialog"],dialog,${ chromeSelector }` ) && visible( element ) );
		for ( const element of document.querySelectorAll( 'details button,details [role="button"]' ) ) {
			if ( ownedDisclosed( element ) || others.includes( element ) || element.closest( 'summary,[aria-roledescription="carousel"]' ) ) continue;
			if ( ! element.matches( ':enabled[aria-haspopup="dialog"]' ) && ! isActionButton( element ) ) continue;
			let details = element.closest( 'details' )!;
			for ( let outer: Element | null | undefined = details; outer; outer = outer.parentElement?.closest( 'details' ) ) details = outer as HTMLDetailsElement;
			const toggle = visible( details ) ? undefined : toggles.find( control =>
				control.getAttribute( 'aria-controls' )!.split( /\s+/ ).some( id => document.getElementById( id )?.contains( details ) ) );
			if ( ! toggle && ! visible( details ) ) continue;
			const label = ( element.textContent ?? '' ).replace( /\s+/g, ' ' ).trim();
			if ( ! labels.has( label ) && labels.size >= plainLimit ) continue;
			labels.add( label );
			disclosed.set( element, { toggle } );
			if ( disclosed.size >= disclosedLimit ) break;
		}
		others.push( ...[ ...disclosed.keys() ].sort( ( a, b ) => Number( Boolean( disclosed.get( a )!.toggle ) ) - Number( Boolean( disclosed.get( b )!.toggle ) ) ) );
		const toggleSelector = ( element: Element ): string => {
			const selector = window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ' } );
			probeTriggers.set( selector, element );
			return selector;
		};
		return others.map( ( element, index ) => {
			const dataBindings: Record< string, string > = {};
			for ( const attribute of Array.from( element.attributes ) ) {
				if (
					/^data-(?:popup|modal|dialog)(?:id|target)?$/i.test( attribute.name ) &&
					attribute.value
				) {
					dataBindings[ attribute.name.toLowerCase() ] = attribute.value;
				}
			}
			const toggle = disclosed.get( element )?.toggle;
			return {
				index,
				...( disclosed.has( element ) ? { disclosed: toggle ? { toggle: toggleSelector( toggle ) } : {} } : {} ),
				uploadTriggerPath: element.matches( 'form span[role=button]' ) && ! menuTriggers.has( element )
					? window.__dlaPage.selectorPath( element, { stop: document.body, prefix: 'body > ' } ) : undefined,
				...( menuTriggers.has( element ) ? { menuTriggerSelector: sourceSelector( menuTriggers.get( element )! ) } : {} ),
				selector: sourceSelector( element ),
				probeSelector: probeSelector( element, index ),
				tag: element.tagName.toLowerCase(),
				...( element.id ? { id: element.id } : {} ),
				...( element.getAttribute( 'role' ) ? { role: element.getAttribute( 'role' )! } : {} ),
				ariaHaspopup: element.getAttribute( 'aria-haspopup' ) ?? '',
				label: (
					element.getAttribute( 'aria-label' ) ||
					element.textContent ||
					''
				)
					.replace( /\s+/g, ' ' )
					.trim()
					.slice( 0, 40 ),
				...( element.getAttribute( 'aria-controls' )
					? { ariaControls: element.getAttribute( 'aria-controls' )! }
					: {} ),
				dataBindings,
			};
		} );
	}, { limit: MAX_TRIGGERS, panelLimit: MAX_PANEL_TRIGGERS, popupTypes: POPUP_HASPOPUP, plainLimit: MAX_PLAIN_BUTTON_PROBES, navLimit: MAX_NAV_DROPDOWN_PROBES, disclosedLimit: MAX_DISCLOSED_PROBES, iconMax: MAX_ICON_OPENER_PX, skip, disclosedSkip, launcherSkip: options.launcherSkip, runtimeRoots: PORTABLE_WIDGET_OWNERSHIP_SOURCE } ) ) as TriggerDescriptor[];

	// Observe one equivalent wait window without activation, not once per button.
	// Autoplay and other independent changes are not evidence of a popup opening.
	if ( triggers.length ) await observeSpontaneousPanelChanges( page );
	const states: CapturedDialogInteraction[] = options.states ?? [];
	// Announced up front, so a caller whose budget ends early knows which popups it never reached.
	if ( options.popupTriggers ) {
		const menus = await closedMenus( page, triggers );
		options.popupTriggers.push( ...triggers.filter( trigger => declaresDialog( trigger ) || declaresOptions( trigger ) || Object.keys( trigger.dataBindings ).length || menus[ trigger.probeSelector ] )
			.map( trigger => ( { ...triggerRecord( trigger ), ...( menus[ trigger.probeSelector ] ? { closedMenu: menus[ trigger.probeSelector ] } : {} ) } ) ) );
	}
	const restingPanels: Array< { candidate: number; dialog: CapturedPanel } > = [];
	const openedPanels: OpenedPanel[] = [];
	// Keep navigation defaults suppressed for the complete popup probe transaction,
	// including Escape/close-trigger restoration clicks. Source click handlers
	// still run; ordinary navigation probes happen outside this scope.
	await page.evaluate( () => {
		const preventNavigation = ( event: Event ) => {
			if ( event.composedPath().some( target => target instanceof Element && target.matches( 'a[href]' ) ) ) {
				event.preventDefault();
			}
		};
		document.addEventListener( 'click', preventNavigation, true );
		( document as Document & { __dlaPreventPopupNavigation?: EventListener } ).__dlaPreventPopupNavigation = preventNavigation;
	} );
	try {
		const probeTrigger = async ( trigger: TriggerDescriptor ) => {
			// Earlier source handlers can remove or replace a later control. A matching
			// selector alone cannot prove it is still the source node we observed.
			const sameTrigger = await page.evaluate( selector => {
				const original = ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers?.get( selector );
				return original?.isConnected === true && document.querySelector( selector ) === original;
			}, trigger.probeSelector );
			if ( ! sameTrigger ) {
				states.push( { status: 'click-failed', trigger: triggerRecord( trigger ), error: 'Source trigger was removed or replaced by an earlier interaction.' } );
				return;
			}
			// Probe an opening transition even when the source rests expanded. Restore
			// that resting state afterwards; closing a tall in-flow menu reveals body
			// content by displacement, which is not popup evidence.
			const initiallyExpanded = await page.locator( trigger.probeSelector ).first().getAttribute( 'aria-expanded', { timeout: DIALOG_WAIT_MS } ).catch( orElse( null ) ) === 'true';
			if ( initiallyExpanded ) {
				await activateTrigger( page, trigger.probeSelector ).catch( orElse( undefined ) );
				await page.waitForTimeout( 100 );
				if ( await page.locator( trigger.probeSelector ).first().getAttribute( 'aria-expanded', { timeout: DIALOG_WAIT_MS } ).catch( orElse( null ) ) === 'true' ) {
					states.push( { status: 'no-dialog', trigger: triggerRecord( trigger ) } );
					return;
				}
			}
			const pageBefore = await pageStateFingerprint( page );
			let closedRoots = await rootClasses( page );
			let before: string[] = [];
			const loads = watchActivationLoads( page );
			let watcher: Awaited< ReturnType< typeof watchUpload > > | undefined;
			const pickers: FileChooser[] = [];
			const observe = ( picker: FileChooser ) => { pickers.push( picker ); };
			let upload: CapturedUpload | undefined;
			try {
				await centreTrigger( page, trigger.probeSelector );
				await activateTrigger( page, trigger.probeSelector, async () => {
					before = await visibleDialogSelectors( page );
					await markVisibleBeforeActivation( page );
					await rememberDropdownAncestors( page, trigger.probeSelector );
					await rememberFieldRest( page, trigger.probeSelector );
					// A control an earlier probe activated can open its surface late
					// (a lazily loaded sign-in modal after a non-navigating route
					// click) and lock the page roots. Opening this trigger is measured
					// from the resting page, so that leaked state is dismissed first.
					if ( restingRoots ) restingRoots = await restoreRestingRoots( page, restingRoots );
					closedRoots = await rootClasses( page );
					loads.arm();
					if ( trigger.uploadTriggerPath ) {
						watcher = await watchUpload( page, trigger ).catch( orElse( undefined ) );
						if ( watcher ) page.on( 'filechooser', observe );
					}
				} );
			} catch ( error ) {
				loads.dispose();
				const intercepting = await describeInterceptingElement( page, trigger.probeSelector );
				states.push( {
					status: 'click-failed',
					trigger: triggerRecord( trigger ),
					error: formatClickFailure( error, intercepting ),
				} );
				if ( initiallyExpanded ) await restoreExpandedTrigger( page, trigger.probeSelector );
				return;
			} finally {
				if ( watcher ) {
					page.off( 'filechooser', observe );
					upload = await watcher.evaluate( finish => finish?.() ).catch( orElse( undefined ) );
					await watcher.dispose().catch( orElse( undefined ) );
				}
			}

			let dialog: DialogDescriptor | undefined;
			const deadline = Date.now() + DIALOG_WAIT_MS;
			// A runtime can fetch a panel's code on its first activation and mount
			// it only once that code arrives. While code the activation requested
			// is still loading, the panel is pending, not absent: the window
			// extends, bounded by the content mount budget. A trigger that declares
			// a dialog also waits for data (the panel's definition); any other
			// button may only be polling.
			const awaitsData = declaresDialog( trigger );
			const loadingDeadline = Date.now() + DIALOG_CONTENT_MOUNT_MS;
			do {
				// Source cleanup removes provider dialogs as they open, but its
				// observer has a budget a busy page can spend before the probes run.
				// Sweep explicitly so a policy-removed dialog is never recorded.
				await sweepSourceCleanup( page ).catch( orElse( undefined ) );
				dialog = await firstNewVisibleDialog( page, before, trigger.probeSelector );
				if ( dialog ) break;
				await page.waitForTimeout( 100 );
			} while ( Date.now() < deadline || Date.now() < loadingDeadline && loads.loading( awaitsData ) );
			const incomplete = dialog && await waitForDialogContentStable( page, dialog.selector, () => loads.pending() );
			loads.dispose();
			// A provider dialog can mount, or be identified by its content, after the
			// sweep that preceded its detection. Settled, it can be recognized.
			if ( dialog ) {
				await sweepSourceCleanup( page ).catch( orElse( undefined ) );
				// Cleanup hides, rather than removes, an element its runtime renders again.
				if ( await page.evaluate( ( { selector, hidden } ) => {
					const element = document.querySelector( selector );
					return ! element || element.closest( hidden ) !== null;
				}, { selector: dialog.selector, hidden: '[data-blocks-engine-capture-cleanup-hidden]' } ).catch( orElse( false ) ) ) dialog = undefined;
			}

			if ( ! dialog ) {
				if ( upload && pickers.length === 1 && await pickers[ 0 ]!.element().evaluate( ( input, path ) =>
					window === window.top && input instanceof HTMLInputElement && input.matches( 'input[type=file]:enabled' ) && input.isConnected && input.matches( path ) && document.querySelectorAll( path ).length === 1,
				upload.selector ).catch( orElse( false ) ) ) uploads.push( upload );
				const fieldReveal = await observeFieldReveal( page );
				states.push( { status: 'no-dialog', trigger: triggerRecord( trigger ), ...( fieldReveal ? { fieldReveal } : {} ) } );
				await page.keyboard.press( 'Escape' ).catch( orElse( undefined ) );
				await restoreToggledPageState( page, trigger.probeSelector, pageBefore );
				if ( initiallyExpanded ) await restoreExpandedTrigger( page, trigger.probeSelector );
				return;
			}
			const presentation = dialog.presentation;
			// The source can unmount what the probe picked before it settles, such
			// as a menu item still animating out of a panel an earlier probe closed.
			// Content that removed itself is not a dialog this trigger opened, and an
			// unbounded wait for it would discard every state this page captured.
			// Both reads are bounded; either one finding the panel gone means it was.
			const snapshot = await snapshotDialog( page, dialog.selector, trigger.probeSelector );
			const baselineSelector = snapshot && await page.locator( dialog.selector ).first().evaluate( element =>
				( globalThis as unknown as { __dlaPanelSelectors?: WeakMap< Element, string > } ).__dlaPanelSelectors?.get( element ) ?? null,
			undefined, { timeout: DIALOG_WAIT_MS } ).catch( orElse( undefined ) );
			if ( ! snapshot || baselineSelector === undefined ) {
				states.push( { status: 'no-dialog', trigger: triggerRecord( trigger ) } );
				await page.keyboard.press( 'Escape' ).catch( orElse( undefined ) );
				if ( initiallyExpanded ) await restoreExpandedTrigger( page, trigger.probeSelector );
				return;
			}
			// Re-snapshotting the serialization box must not erase the role
			// resolved through the trigger's ownership relationship.
			dialog = { ...snapshot, ...( dialog.role ? { role: dialog.role } : {} ) };
			if ( presentation && ! dialog.presentation ) dialog = { ...dialog, presentation };
			const resolvedRole = dialog.role === 'navigation' ? 'menu' : dialog.role ?? ( [ 'dialog', 'listbox', 'menu' ].includes( trigger.ariaHaspopup ) ? trigger.ariaHaspopup : undefined );
			const classified = dialog.tag === 'dialog' || [ 'dialog', 'listbox', 'menu' ].includes( resolvedRole ?? '' );
			const bounded = boundHtml( dialog.html );
			const surface = {
				selector: baselineSelector ?? dialog.selector,
				tag: dialog.tag,
				...( dialog.id ? { id: dialog.id } : {} ),
				...( resolvedRole ? { role: resolvedRole } : {} ),
				ariaModal: dialog.ariaModal,
				...( dialog.ariaLabel ? { ariaLabel: dialog.ariaLabel } : {} ),
				...( dialog.presentation ? { presentation: dialog.presentation } : {} ),
				html: bounded.html,
				htmlBytes: bounded.bytes,
				htmlTruncated: bounded.truncated,
				...( dialog.boxTree ? { boxTree: dialog.boxTree } : {} ),
			};
			// An unclassified surface is reported, never replayed: none of the
			// replay evidence below is observed for it. It is still closed so
			// later probes start from the resting page.
			if ( ! classified ) {
				states.push( { status: 'unsupported', error: 'Surface has no supported semantic role', trigger: triggerRecord( trigger ), dialog: surface } );
				await closeCapturedDialog( page, dialog.selector, trigger.probeSelector );
				if ( initiallyExpanded ) await restoreExpandedTrigger( page, trigger.probeSelector );
				return;
			}
			// A page often repeats one button in every disclosure. A further button
			// that opened a dialog already recorded, with the same markup, joins
			// that record instead of adding a copy of the dialog.
			const recorded = trigger.disclosed && ! incomplete && await stateToShare( page, states, surface );
			if ( recorded ) {
				( recorded.sharedTriggers ??= [] ).push( triggerRecord( trigger ) );
				await closeCapturedDialog( page, dialog.selector, trigger.probeSelector );
				return;
			}
			const addedCss = await rulesAddedSinceActivation( page );
			const baselineRules = await baselineRulesStyling( page, dialog.selector );
			// A modal can be shown by a class its runtime adds to an ancestor, such
			// as an open-menu class on the body. Record that only when opening it
			// changed an ancestor; a dropdown always reports its evidence.
			const dropdown = dialog.presentation === 'dropdown';
			const anchor = dropdown ? await observeDropdownAnchor( page, dialog.selector, trigger.probeSelector ) : undefined;
			const observedAncestors = await observeDropdownAncestors( page, dialog.selector, dropdown );
			const ancestorState = dropdown || observedAncestors.ancestors.length > 0 || observedAncestors.trigger?.length || observedAncestors.triggerLabel ? observedAncestors : undefined;
			const openRoots = await rootClasses( page );
			let rootClassState = rootClassDelta( closedRoots, openRoots );
			// Classes the page took before this opening (a surface that never
			// mounted still holds its lock) and still holds while it is open.
			const held = pageRoots ? rootClassDelta( pageRoots, closedRoots ).flatMap( row => {
				const added = row.added.filter( token => openRoots[row.root].includes( token ) );
				return added.length ? [ { root: row.root, removed: [], added } ] : [];
			} ) : [];
			const closeControl = await clickAuthoredCloseControl( page, dialog.selector );
			await closeCapturedDialog( page, dialog.selector, trigger.probeSelector );
			const rootsRestored = await rootClassesRestored( page, rootClassState, DIALOG_WAIT_MS );
			// A held class that this dialog's closing releases is its own open
			// state too: the page held it only because a lock was already taken.
			if ( rootsRestored && held.length && await rootClassesRestored( page, held, DIALOG_WAIT_MS ) ) {
				rootClassState = mergeRootClassStates( rootClassState, held );
				restingRoots = await rootClasses( page ).catch( orElse( restingRoots ) );
			}
			const restoredAncestorState = ancestorState ? await verifyDropdownRestoration( page, ancestorState, dialog.selector ) : undefined;
			const restingCandidate = await rememberRestingPanel( page, trigger.probeSelector, dialog.selector );
			const capturedDialog: CapturedPanel = {
				...surface,
				...( addedCss ? { css: addedCss } : {} ),
				...( baselineRules.length ? { baselineRules } : {} ),
				...( closeControl ? { closeControl } : {} ),
				...( anchor ? { anchor } : {} ),
				...( restoredAncestorState ? { ancestorState: restoredAncestorState } : {} ),
				...( rootsRestored && rootClassState.length ? { rootClassState } : {} ),
			};
			states.push( { status: 'captured', trigger: triggerRecord( trigger ), dialog: capturedDialog, ...( incomplete ? { error: incomplete } : {} ) } );
			if ( restingCandidate !== undefined ) restingPanels.push( { candidate: restingCandidate, dialog: capturedDialog } );
			openedPanels.push( { dialog: capturedDialog, activate: trigger.probeSelector } );
			if ( initiallyExpanded ) await restoreExpandedTrigger( page, trigger.probeSelector );
		};
		let fruitlessRetries = 0;
		// A click before the handler is attached is lost, and so is one whose
		// panel outlasts the wait; the second activation finds both ready.
		const earnsRetry = async ( trigger: TriggerDescriptor ): Promise< boolean | undefined > => {
			if ( declaresPopup( trigger ) && options.retryUnopened ) return true;
			if ( fruitlessRetries < MAX_FRUITLESS_RETRIES && ( declaresDialog( trigger ) ||
				states.some( state => state.status === 'captured' && sharesPopupBinding( state.trigger, trigger ) ) ) ) return true;
			return ! declaresPopup( trigger ) && options.opensElsewhere?.( triggerRecord( trigger ) ).catch( orElse( false ) );
		};
		for ( const trigger of triggers ) {
			if ( trigger.disclosed ) continue;
			if ( ! trigger.menuTriggerSelector ) {
				const recorded = states.length;
				await probeTrigger( trigger );
				if ( states.length > recorded && states.at( -1 )!.status === 'no-dialog' && ! states.at( -1 )!.fieldReveal && await earnsRetry( trigger ) ) {
					states.pop();
					await probeTrigger( trigger );
					if ( states.at( -1 )?.status === 'no-dialog' ) fruitlessRetries++;
				}
				continue;
			}
			const parent = states.at( -1 );
			if ( parent?.status !== 'captured' || parent.trigger.selector !== trigger.menuTriggerSelector || parent.dialog?.role !== 'menu' ) continue;
			const menu = parent.dialog.selector;
			let activated = false;
			try {
				if ( ! await page.evaluate( selector => {
					const original = ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers?.get( selector );
					return original && original === document.querySelector( selector ) && original.getAttribute( 'aria-expanded' ) === 'false';
				}, trigger.menuTriggerSelector ) ) continue;
				await activateTrigger( page, trigger.menuTriggerSelector );
				activated = true;
				await waitForDialogContentStable( page, menu );
				if ( await page.evaluate( ( { menu, item } ) => {
					const button = document.querySelector( item );
					return button && document.querySelector( menu )?.contains( button ) &&
						window.__dlaPage.visible( button, { opacity: 'ancestors' } );
				}, { menu, item: trigger.probeSelector } ) ) await probeTrigger( trigger );
			} catch ( error ) {
				states.push( { status: 'click-failed', trigger: triggerRecord( trigger ), error: String( error ) } );
			} finally {
				if ( activated && await panelIntersectsViewport( page, menu ) ) await closeCapturedDialog( page, menu, trigger.menuTriggerSelector );
			}
		}
		await probeDisclosedTriggers( page, triggers.filter( trigger => trigger.disclosed ), states, probeTrigger );
		// One width sweep observes every captured panel's closed resting CSS.
		const resting = await observeInlineRestingPanels( page, restingPanels.map( panel => panel.candidate ) );
		for ( const panel of restingPanels ) {
			if ( resting.inline.has( panel.candidate ) ) panel.dialog.restingInline = true;
			else if ( resting.hidden.has( panel.candidate ) ) panel.dialog.restingConcealed = true;
		}
		await followWindowHeights( page, openedPanels, { remainingMs: options.remainingMs } );
	} finally {
		await page.evaluate( () => { delete ( globalThis as unknown as { __dlaRestingPanels?: unknown } ).__dlaRestingPanels; } ).catch( orElse( undefined ) );
		await page.evaluate( () => {
			const documentWithListener = document as Document & { __dlaPreventPopupNavigation?: EventListener };
			if ( documentWithListener.__dlaPreventPopupNavigation ) {
				document.removeEventListener( 'click', documentWithListener.__dlaPreventPopupNavigation, true );
				delete documentWithListener.__dlaPreventPopupNavigation;
			}
			delete ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers;
		} );
	}

	await page.evaluate( () => {
		delete ( globalThis as unknown as { __dlaPanelSelectors?: WeakMap< Element, string > } ).__dlaPanelSelectors;
		delete ( globalThis as unknown as { __dlaDropdownAncestors?: unknown } ).__dlaDropdownAncestors;
		for ( const element of document.querySelectorAll( '[data-lib-interaction-trigger]' ) ) {
			element.removeAttribute( 'data-lib-interaction-trigger' );
		}
		for ( const element of document.querySelectorAll( '[data-lib-interaction-dialog]' ) ) {
			element.removeAttribute( 'data-lib-interaction-dialog' );
		}
		for ( const element of document.querySelectorAll( '[data-lib-visible-before],[data-lib-offscreen-pos],[data-lib-motion-reveal]' ) ) {
			element.removeAttribute( 'data-lib-visible-before' );
			element.removeAttribute( 'data-lib-offscreen-pos' );
			element.removeAttribute( 'data-lib-motion-reveal' );
		}
		for ( const element of document.querySelectorAll( '[data-lib-initial-dialog],[data-lib-initial-close]' ) ) {
			element.removeAttribute( 'data-lib-initial-dialog' );
			element.removeAttribute( 'data-lib-initial-close' );
		}
	} );

	return {
		schema: INTERACTION_STATES_SCHEMA,
		sourceUrl,
		routeNavigation,
		viewport,
		capturedAt: new Date().toISOString(),
		states,
		...( uploads.length ? { uploads } : {} ),
		...( initialDialogs.length > 0 ? { initialDialogs } : {} ),
	};
}

/**
 * Probe controls that rest inside `<details>`, each with its disclosure
 * open, and put every disclosure back. A label that opened nothing once is not
 * probed again: repeated buttons act alike, and each miss costs a full wait.
 * One that opened a recorded dialog is only checked to open it again.
 */
async function probeDisclosedTriggers(
	page: Page,
	triggers: readonly TriggerDescriptor[],
	states: readonly CapturedDialogInteraction[],
	probe: ( trigger: TriggerDescriptor ) => Promise< void >
): Promise< void > {
	if ( ! triggers.length ) return;
	const inert = new Set< string | undefined >();
	const opened = new Map< string | undefined, CapturedDialogInteraction >();
	const resting = await page.evaluateHandle( () => Array.from( document.querySelectorAll( 'details' ), details => ( { details, open: details.open } ) ) );
	const restore = () => resting.evaluate( rows => { for ( const { details, open } of rows ) if ( details.open !== open ) details.open = open; } );
	const expanded = ( toggle: string ) => page.locator( toggle ).first().getAttribute( 'aria-expanded', { timeout: DIALOG_WAIT_MS } );
	let pressed: string | undefined;
	const release = async () => {
		const toggle = pressed;
		pressed = undefined;
		if ( toggle && await expanded( toggle ) === 'true' ) await activateTrigger( page, toggle );
	};
	try {
		for ( const trigger of triggers ) {
			if ( inert.has( trigger.label ) ) continue;
			const recorded = states.length;
			try {
				const toggle = trigger.disclosed!.toggle;
				if ( toggle !== pressed ) {
					await release().catch( orElse( undefined ) );
					if ( toggle ) {
						pressed = toggle;
						// One that cannot be pressed reveals nothing, and its buttons are skipped below.
						await activateTrigger( page, toggle ).catch( orElse( undefined ) );
					}
				}
				const revealed = await page.evaluate( selector => {
					const control = ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers?.get( selector );
					for ( let details = control?.closest( 'details' ); details; details = details.parentElement?.closest( 'details' ) ) details.open = true;
					return control?.isConnected === true && window.__dlaPage.visible( control );
				}, trigger.probeSelector );
				if ( revealed ) {
					const known = opened.get( trigger.label );
					const shared = known && await stateToShare( page, states, known.dialog! );
					if ( shared && await opensRecordedDialog( page, trigger.probeSelector, shared.dialog! ) ) ( shared.sharedTriggers ??= [] ).push( triggerRecord( trigger ) );
					else await probe( trigger );
				}
			} finally {
				await restore();
			}
			if ( states.length > recorded && states.at( -1 )!.status === 'no-dialog' ) inert.add( trigger.label );
			const record = states.find( state => [ state.trigger, ...state.sharedTriggers ?? [] ].some( known => known.selector === trigger.selector ) );
			if ( record?.status === 'captured' ) opened.set( trigger.label, record );
		}
	} finally {
		await release().catch( orElse( undefined ) );
		await resting.dispose().catch( orElse( undefined ) );
	}
}

/** Activate a control and tell whether it opens this recorded modal with the recorded text; the modal is closed again. */
async function opensRecordedDialog( page: Page, probeSelector: string, { selector, html }: NonNullable< CapturedDialogInteraction[ 'dialog' ] > ): Promise< boolean > {
	const { opened, same } = await page.evaluate( async ( { probeSelector, selector, html, waitMs } ) => {
		const control = ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers?.get( probeSelector );
		const visible = () => window.__dlaPage.visible( document.querySelector( selector ), { opacity: 'own' } );
		if ( ! ( control instanceof HTMLElement ) || visible() ) return { opened: false, same: false };
		const template = document.createElement( 'template' );
		template.innerHTML = html;
		const text = ( node: Node | null ) => ( node?.textContent ?? '' ).replace( /\s+/g, ' ' ).trim();
		const recorded = text( template.content );
		const same = () => visible() && text( document.querySelector( selector ) ) === recorded;
		control.click();
		for ( const deadline = performance.now() + waitMs; ! same() && performance.now() < deadline; ) await new Promise( resolve => setTimeout( resolve, 20 ) );
		return { opened: visible(), same: same() };
	}, { probeSelector, selector, html, waitMs: REPEATED_DIALOG_WAIT_MS } );
	if ( opened ) await closeCapturedDialog( page, selector, probeSelector );
	return same;
}

/**
 * The recorded modal a newly opened one repeats. Site chrome is reused on other
 * routes, so its records never take on this page's controls.
 */
async function stateToShare( page: Page, states: readonly CapturedDialogInteraction[], opened: NonNullable< CapturedDialogInteraction[ 'dialog' ] > ): Promise< CapturedDialogInteraction | undefined > {
	const same = states.filter( ( { status, error, dialog, sharedTriggers } ) => status === 'captured' && ! error && dialog && ! dialog.htmlTruncated &&
		dialog.presentation === 'modal' && opened.presentation === 'modal' && dialog.selector === opened.selector && dialog.html === opened.html &&
		( sharedTriggers?.length ?? 0 ) < MAX_TRIGGERS_PER_PANEL - 1 );
	for ( const state of same ) {
		if ( await page.evaluate( selector => {
			const control = document.querySelector( selector );
			return control !== null && ! control.closest( 'header,nav,footer,[role="banner"],[role="navigation"],[role="contentinfo"]' );
		}, state.trigger.selector ).catch( orElse( false ) ) ) return state;
	}
	return undefined;
}

/**
 * Text and language of the rendered page. A probe that opens no dialog but
 * changes this has flipped a page-wide preference (a language or unit toggle).
 */
async function pageStateFingerprint( page: Page ): Promise< string > {
	return page
		.evaluate( () => `${ document.documentElement.lang }\n${ document.body.innerText.replace( /\s+/g, ' ' ).trim() }` )
		.catch( orElse( '' ) );
}

/**
 * A probe click can flip a persistent page preference, such as an EN/ES
 * language toggle. Later probes and tab/panel capture would then record the
 * wrong variant. When a no-dialog probe changed the page, click the sibling
 * controls of the same group until the original page state is back.
 */
async function restoreToggledPageState( page: Page, probeSelector: string, before: string ): Promise< void > {
	if ( ! before ) return;
	await page.waitForTimeout( 150 );
	if ( ( await pageStateFingerprint( page ) ) === before ) return;
	const count = await page.evaluate( selector => {
		const trigger = ( globalThis as typeof globalThis & { __dlaProbeTriggers?: Map< string, Element > } ).__dlaProbeTriggers?.get( selector ) ?? document.querySelector( selector );
		for ( const element of document.querySelectorAll( '[data-lib-restore-sibling]' ) ) element.removeAttribute( 'data-lib-restore-sibling' );
		const siblings = Array.from( trigger?.parentElement?.children ?? [] ).filter(
			sibling => sibling !== trigger && ( sibling.tagName === 'BUTTON' || sibling.getAttribute( 'role' ) === 'button' )
		);
		siblings.forEach( ( sibling, index ) => sibling.setAttribute( 'data-lib-restore-sibling', String( index ) ) );
		return siblings.length;
	}, probeSelector ).catch( orElse( 0 ) );
	try {
		for ( let index = 0; index < count; index++ ) {
			await page.locator( `[data-lib-restore-sibling="${ index }"]` ).first().click( { timeout: 1_000 } ).catch( orElse( undefined ) );
			await page.waitForTimeout( 150 );
			if ( ( await pageStateFingerprint( page ) ) === before ) return;
		}
	} finally {
		await page.evaluate( () => {
			for ( const element of document.querySelectorAll( '[data-lib-restore-sibling]' ) ) element.removeAttribute( 'data-lib-restore-sibling' );
		} ).catch( orElse( undefined ) );
	}
}

async function restoreExpandedTrigger( page: Page, selector: string ): Promise< void > {
	if ( await page.locator( selector ).first().getAttribute( 'aria-expanded' ).catch( orElse( null ) ) !== 'true' ) {
		await activateTrigger( page, selector ).catch( orElse( undefined ) );
	}
}

async function captureInitiallyVisibleDialogs( page: Page ): Promise< CapturedInitialDialog[] > {
	await sweepSourceCleanup( page ).catch( orElse( undefined ) );
	const dialogs = await visibleSemanticDialogs( page );
	const states: CapturedInitialDialog[] = [];
	for ( const dialog of dialogs.slice( 0, MAX_INITIAL_DIALOGS ) ) {
		await waitForDialogContentStable( page, dialog.selector );
		const snapshot = ( await snapshotDialog( page, dialog.selector ) ) ?? dialog;
		const bounded = boundHtml( snapshot.html );
		const capturedDialog = {
			selector: snapshot.selector,
			tag: snapshot.tag,
			...( snapshot.id ? { id: snapshot.id } : {} ),
			...( snapshot.role ? { role: snapshot.role } : {} ),
			ariaModal: snapshot.ariaModal,
			...( snapshot.ariaLabel ? { ariaLabel: snapshot.ariaLabel } : {} ),
			html: bounded.html,
			htmlBytes: bounded.bytes,
			htmlTruncated: bounded.truncated,
			...( snapshot.boxTree ? { boxTree: snapshot.boxTree } : {} ),
		};
		const close = await findCloseControl( page, dialog.selector );
		if ( ! close ) {
			states.push( { status: 'no-close-control', initiallyVisible: true, dialog: capturedDialog } );
			continue;
		}
		try {
			await page.locator( close.selector ).first().click( { timeout: 1_000 } );
			await page.waitForTimeout( 100 );
			const verified = !( await page.locator( dialog.selector ).first().isVisible().catch( orElse( false ) ) );
			states.push( {
				status: verified ? 'captured' : 'dismissal-unverified',
				initiallyVisible: true,
				dialog: capturedDialog,
				dismissal: { control: close, verified },
			} );
		} catch ( error ) {
			states.push( {
				status: 'dismissal-unverified',
				initiallyVisible: true,
				dialog: capturedDialog,
				dismissal: { control: close, verified: false },
				error: boundedError( error ),
			} );
		}
	}
	return states;
}

function triggerRecord( trigger: TriggerDescriptor ): CapturedDialogInteraction[ 'trigger' ] {
	return {
		...( trigger.menuTriggerSelector ? { menuTriggerSelector: trigger.menuTriggerSelector } : {} ),
		selector: trigger.selector,
		tag: trigger.tag,
		...( trigger.id ? { id: trigger.id } : {} ),
		...( trigger.role ? { role: trigger.role } : {} ),
		ariaHaspopup: trigger.ariaHaspopup,
		...( trigger.ariaControls ? { ariaControls: trigger.ariaControls } : {} ),
		...( trigger.label ? { label: trigger.label } : {} ),
		dataBindings: trigger.dataBindings,
	};
}

async function visibleDialogSelectors( page: Page ): Promise< string[] > {
	return page.evaluate(
		( { surfaceSelector, semanticSelector }: { surfaceSelector: string; semanticSelector: string } ) => {
			const visible = (element: Element) => window.__dlaPage.visible(element, { opacity: 'ancestors' });
			const selector = ( element: Element, index: number ): string => {
				if ( element.id ) {
					const id = window.__dlaPage.cssEscape(element.id, 'punctuation');
					return `#${ id }`;
				}
				return `dialog-candidate:${ index }`;
			};
			return Array.from( document.querySelectorAll( surfaceSelector ) )
				.filter( visible )
				.filter( ( element ) => {
					const rect = element.getBoundingClientRect();
					return element.matches( semanticSelector ) || rect.width * rect.height > 40_000;
				} )
				.map( selector );
		},
		{ surfaceSelector: POPUP_SURFACE_SELECTOR, semanticSelector: SEMANTIC_POPUP_SELECTOR }
	);
}

async function visibleSemanticDialogs( page: Page ): Promise< DialogDescriptor[] > {
	return page.evaluate( ( { limit, runtimeRoots }: { limit: number; runtimeRoots: string } ) => {
		const runtimeOwned = new Function( 'return (' + runtimeRoots + ')' )() as (element: Element) => boolean;
		const visible = (element: Element) => window.__dlaPage.visible(element, { opacity: 'own' });
		return Array.from( document.querySelectorAll( 'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]' ) )
			.filter( element => !runtimeOwned( element ) )
			.filter( visible )
			.slice( 0, limit )
			.map( ( dialog, index ) => {
				const selector = dialog.id
					? `#${ window.__dlaPage.cssEscape(dialog.id, 'punctuation') }`
					: `[data-lib-initial-dialog="${ index }"]`;
				if ( !dialog.id ) dialog.setAttribute( 'data-lib-initial-dialog', String( index ) );
				const clone = dialog.cloneNode( true ) as Element;
				clone.removeAttribute( 'data-lib-initial-dialog' );
				for ( const unsafe of Array.from( clone.querySelectorAll( 'script,style,noscript,iframe' ) ) ) unsafe.remove();
				for ( const element of [ clone, ...Array.from( clone.querySelectorAll( '*' ) ) ] ) {
					for ( const attribute of Array.from( element.attributes ) ) {
						if ( /^on/i.test( attribute.name ) ) element.removeAttribute( attribute.name );
					}
				}
				return {
					selector,
					tag: dialog.tagName.toLowerCase(),
					...( dialog.id ? { id: dialog.id } : {} ),
					...( dialog.getAttribute( 'role' ) ? { role: dialog.getAttribute( 'role' )! } : {} ),
					ariaModal: dialog.getAttribute( 'aria-modal' ) === 'true',
					...( dialog.getAttribute( 'aria-label' ) ? { ariaLabel: dialog.getAttribute( 'aria-label' )! } : {} ),
					html: clone.outerHTML,
				};
			} );
	}, { limit: MAX_INITIAL_DIALOGS, runtimeRoots: PORTABLE_WIDGET_OWNERSHIP_SOURCE } ) as Promise< DialogDescriptor[]>;
}

/**
 * Click the opened panel's own close control, a dismissal-named element or a
 * pointer-cursor control labelled as closing it, and report it when the click
 * closed the panel. Its path counts the element children the snapshot keeps.
 */
async function clickAuthoredCloseControl( page: Page, dialogSelector: string ): Promise< NonNullable< NonNullable< CapturedDialogInteraction[ 'dialog' ] >[ 'closeControl' ] > | undefined > {
	const found = await page.evaluate( dialogSelector => {
		const dialog = document.querySelector( dialogSelector );
		if ( ! dialog ) return undefined;
		const named = '[aria-label*="close" i],[title*="close" i],button[class*="close" i],[data-dismiss],[data-close],[data-testid*="close" i]';
		const label = ( element: Element ) => ( element.getAttribute( 'aria-label' ) || element.getAttribute( 'title' ) || element.textContent || '' ).replace( /\s+/g, ' ' ).trim();
		const shown = ( element: Element ) => window.__dlaPage.visible( element );
		const pointer = ( element: Element ) => getComputedStyle( element ).cursor === 'pointer';
		const control = Array.from( dialog.querySelectorAll( '*' ) ).find( element => shown( element ) && (
			element.matches( named ) ||
			pointer( element ) && ! ( element.parentElement && pointer( element.parentElement ) ) && /^(close|[×✕✖x])$/i.test( label( element ) )
		) );
		if ( ! control ) return undefined;
		const kept = ( element: Element ) => ! [ 'SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME' ].includes( element.tagName );
		const path: number[] = [];
		for ( let node: Element = control; node !== dialog; node = node.parentElement! ) path.unshift( Array.from( node.parentElement!.children ).filter( kept ).indexOf( node ) );
		control.setAttribute( 'data-lib-authored-close', '' );
		return { tag: control.tagName.toLowerCase(), label: label( control ).slice( 0, 80 ), path };
	}, dialogSelector ).catch( orElse( undefined ) );
	if ( ! found ) return undefined;
	const control = page.locator( '[data-lib-authored-close]' ).first();
	try {
		await control.click( { timeout: 1_000 } );
		for ( let attempt = 0; attempt < 10; attempt++ ) {
			if ( ! await panelIntersectsViewport( page, dialogSelector ) ) return found;
			await page.waitForTimeout( 100 );
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		await page.evaluate( () => document.querySelector( '[data-lib-authored-close]' )?.removeAttribute( 'data-lib-authored-close' ) ).catch( orElse( undefined ) );
	}
}

async function findCloseControl(
	page: Page,
	dialogSelector: string
): Promise< CloseControlDescriptor | undefined > {
	return page.locator( dialogSelector ).first().evaluate( ( dialog ) => {
		const control = Array.from( dialog.querySelectorAll(
			'[aria-label*="close" i],[title*="close" i],button[class*="close" i],[data-dismiss],[data-testid*="close" i]'
		) ).find( ( element ) => {
			return window.__dlaPage.visible( element );
		} );
		if ( !control ) return undefined;
		if ( control.id ) return {
			selector: `#${ window.__dlaPage.cssEscape(control.id, 'raw') }`,
			tag: control.tagName.toLowerCase(),
			...( ( control.getAttribute( 'aria-label' ) || control.textContent?.trim() )
				? { label: ( control.getAttribute( 'aria-label' ) || control.textContent!.trim() ).slice( 0, 80 ) }
				: {} ),
		};
		const index = document.querySelectorAll( '[data-lib-initial-close]' ).length;
		control.setAttribute( 'data-lib-initial-close', String( index ) );
		return {
			selector: `[data-lib-initial-close="${ index }"]`,
			tag: control.tagName.toLowerCase(),
			...( ( control.getAttribute( 'aria-label' ) || control.textContent?.trim() )
				? { label: ( control.getAttribute( 'aria-label' ) || control.textContent!.trim() ).slice( 0, 80 ) }
				: {} ),
		};
	} ).catch( orElse( undefined ) );
}

/** Rules an earlier opening of a dialog left in a style element, taken out so the page was serialized at rest. */
export interface DroppedDialogRules { style: HTMLStyleElement; resting: string; opened: string; rules: string[] }

/** Rules present now that were not present when the trigger was activated. */
async function rulesAddedSinceActivation( page: Page ): Promise< string > {
	const sheets = await page.evaluate( async () => {
		const before = new Set( ( globalThis as unknown as { __dlaRulesBefore?: string[] } ).__dlaRulesBefore ?? [] );
		// A rule an earlier opening left belongs to the dialog it styles, not to whichever opens first.
		const elsewhere = new Set( ( ( globalThis as unknown as { __dlaDroppedDialogRules?: DroppedDialogRules[] } ).__dlaDroppedDialogRules ?? [] ).flatMap( dropped => {
			const shown = dropped.rules.filter( rule => Array.from( dropped.style.sheet?.cssRules ?? [] ).some( present => present.cssText === rule && present instanceof CSSStyleRule &&
				Array.from( document.querySelectorAll( present.selectorText ) ).some( element => window.__dlaPage.visible( element ) ) ) );
			dropped.rules = dropped.rules.filter( rule => ! shown.includes( rule ) );
			return dropped.rules;
		} ) );
		return Promise.all( Array.from( document.styleSheets ).map( async sheet => {
			let rules: string[];
			let text = '';
			try {
				rules = Array.from( sheet.cssRules, rule => rule.cssText );
			} catch {
				// A cross-origin sheet hides its rules. One the trigger loaded is not in the page's own capture, so it is read again.
				const href = sheet.href;
				if ( ! href || before.has( href ) ) return { rules: [], added: [], source: '' };
				text = ( await fetch( href, { signal: AbortSignal.timeout( 3_000 ) } ).then( response => response.ok ? response.text() : '' ).catch( () => '' ) )
					.replace( /url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/gi, ( url, _quote, path ) => URL.canParse( path, href ) ? `url("${ new URL( path, href ).href }")` : url );
				const readable = new CSSStyleSheet( { media: sheet.media.mediaText } );
				readable.replaceSync( text );
				rules = Array.from( readable.cssRules, rule => rule.cssText );
				if ( sheet.media.mediaText && rules.length ) rules = [ `@media ${ sheet.media.mediaText }{${ rules.join( '\n' ) }}` ];
			}
			const added = rules.flatMap( ( rule, index ) => before.has( rule ) || elsewhere.has( rule ) ? [] : [ index ] );
			// The CSSOM blanks a shorthand holding var() once a longhand overrides it; only the authored text still has it.
			const blanked = added.some( index => /[{;]\s*[a-z-]+:\s*;/i.test( rules[ index ] ) );
			const source = ! blanked ? '' : text ? text : sheet.href
				? await fetch( sheet.href, { signal: AbortSignal.timeout( 3_000 ) } ).then( response => response.ok ? response.text() : '' ).catch( () => '' )
				: sheet.ownerNode?.textContent ?? '';
			return { rules, added, source };
		} ) );
	} ).catch( orElse( [] as Array< { rules: string[]; added: number[]; source: string } > ) );
	const css = sheets.flatMap( ( { rules, added, source } ) => {
		// Repeated selectors are paired by position, so the whole sheet is repaired before the added rules are picked.
		const repaired = source ? projectStylesheet( () => parseCss( repairShorthandVarCollapse( rules.join( '\n' ), source ) ).nodes.map( String ), () => undefined ) : undefined;
		return added.map( index => ( repaired?.length === rules.length ? repaired : rules )[ index ] );
	} ).join( '\n' );
	return Buffer.byteLength( css ) <= MAX_DIALOG_HTML_BYTES ? css : '';
}

/**
 * The rules present before activation that style the open panel: a top-level
 * rule is kept when it (or a rule nested in its group) selects the panel or a
 * descendant, ignoring interaction pseudo-classes and pseudo-elements, and a
 * keyframes rule when a kept rule names it.
 */
async function baselineRulesStyling( page: Page, panelSelector: string ): Promise< string[] > {
	const rules = await page.evaluate( selector => {
		const panel = document.querySelector( selector );
		const before = new Set( ( globalThis as unknown as { __dlaRulesBefore?: string[] } ).__dlaRulesBefore ?? [] );
		if ( ! panel || ! before.size ) return [];
		const dynamic = /::?(?:hover|focus-visible|focus-within|focus|active|visited|before|after|placeholder|selection|marker|first-line|first-letter|backdrop|-webkit-[\w-]+|-moz-[\w-]+)\b/g;
		const styles = ( rule: CSSRule ): boolean => {
			if ( rule instanceof CSSStyleRule ) {
				return rule.selectorText.split( ',' ).some( part => {
					const plain = part.replace( dynamic, '' ).trim() || '*';
					try {
						return panel.matches( plain ) || panel.querySelector( plain ) !== null;
					} catch {
						return false;
					}
				} );
			}
			const nested = ( rule as CSSRule & { cssRules?: CSSRuleList } ).cssRules;
			return rule instanceof CSSKeyframesRule || ! nested ? false : Array.from( nested ).some( styles );
		};
		const kept: string[] = [];
		const keyframes: CSSKeyframesRule[] = [];
		for ( const sheet of Array.from( document.styleSheets ) ) {
			try {
				for ( const rule of Array.from( sheet.cssRules ) ) {
					if ( ! before.has( rule.cssText ) ) continue;
					if ( rule instanceof CSSKeyframesRule ) keyframes.push( rule );
					else if ( styles( rule ) ) kept.push( rule.cssText );
				}
			} catch {
				// Cross-origin sheets are captured with the page.
			}
		}
		const text = kept.join( '\n' );
		for ( const rule of keyframes ) if ( new RegExp( `(?<![\\w-])${ rule.name.replace( /[.*+?^${}()|[\]\\]/g, '\\$&' ) }(?![\\w-])` ).test( text ) ) kept.push( rule.cssText );
		return [ ...new Set( kept ) ];
	}, panelSelector ).catch( orElse( [] as string[] ) );
	return Buffer.byteLength( rules.join( '\n' ) ) <= MAX_DIALOG_HTML_BYTES ? rules : [];
}

/** The closed menu each trigger names as its own, as it stands before any probe. */
async function closedMenus( page: Page, triggers: readonly TriggerDescriptor[] ): Promise< Record< string, NonNullable< AnnouncedTrigger[ 'closedMenu' ] > > > {
	const menus = await page.evaluate( triggers => triggers.flatMap( ( { probeSelector, ariaControls } ) => {
		const trigger = document.querySelector( probeSelector ), menu = document.getElementById( ariaControls ?? '' );
		if ( ! menu?.matches( '[role="menu"]' ) || trigger?.getAttribute( 'aria-expanded' ) !== 'false' || ! trigger.hasAttribute( 'aria-haspopup' ) ) return [];
		const selectorOf = ( node: Element | null ) => node && ( ( globalThis as unknown as { __dlaPanelSelectors?: WeakMap< Element, string > } ).__dlaPanelSelectors?.get( node ) ?? null );
		const selector = selectorOf( menu ), parentSelector = selectorOf( menu.parentElement );
		if ( ! selector || ! parentSelector ) return [];
		let parentDepth = 0;
		if ( menu.parentElement!.contains( trigger ) ) for ( let node: Element | null = trigger; node !== menu.parentElement; node = node!.parentElement ) parentDepth++;
		// The same content a press records, so that the two can be compared.
		const copy = menu.cloneNode( true ) as Element;
		window.__dlaPage.replayContent( copy );
		return [ { probeSelector, menu: { selector, html: copy.outerHTML, slot: { parentSelector, parentDepth, beforeSelector: selectorOf( menu.nextElementSibling ) } } } ];
	} ), triggers.map( ( { probeSelector, ariaControls } ) => ( { probeSelector, ariaControls } ) ) ).catch( orElse( [] ) );
	if ( ! Array.isArray( menus ) ) return {};
	return Object.fromEntries( menus.filter( ( { menu } ) => ! boundHtml( menu.html ).truncated ).map( ( { probeSelector, menu } ) => [ probeSelector, menu ] ) );
}

async function rememberBaselinePanels( page: Page ): Promise< void > {
	await page.evaluate( () => {
		// Record authored identities before activation can mount or reorder nodes.
		// Temporary probe attributes are absent from the serialized baseline.
		const selectors = new WeakMap< Element, string >();
		selectors.set( document.body, 'body' );
		const seen = new Set< string >(), repeated = new Set< string >();
		for ( const { id } of document.querySelectorAll( '[id]' ) ) ( seen.has( id ) ? repeated : seen ).add( id );
		for ( const element of document.body.querySelectorAll( '*' ) ) {
			selectors.set( element, element.id && ! repeated.has( element.id ) ? `#${ window.__dlaPage.cssEscape( element.id ) }` :
				`${ selectors.get( element.parentElement! ) } > ${ window.__dlaPage.selectorStep(element) }` );
		}
		( globalThis as unknown as { __dlaPanelSelectors?: WeakMap< Element, string > } ).__dlaPanelSelectors = selectors;
	} );
}

/**
 * Mark visibility and offscreen document positions before activation. Newly
 * shown content and positioned drawers are distinct from flow displacement.
 */
async function markVisibleBeforeActivation( page: Page ): Promise< void > {
	await page.evaluate( () => {
		const rules: string[] = [];
		for ( const sheet of Array.from( document.styleSheets ) ) {
			try {
				for ( const rule of Array.from( sheet.cssRules ) ) rules.push( rule.cssText );
			} catch {
				// Cross-origin sheets are captured with the page; the address tells them from one the trigger loads.
				if ( sheet.href ) rules.push( sheet.href );
			}
		}
		// The runtime that wrote a dropped rule does not write it again: it goes back in for the opening, as one that opening added.
		const dropped = ( globalThis as unknown as { __dlaDroppedDialogRules?: DroppedDialogRules[] } ).__dlaDroppedDialogRules ?? [];
		for ( const { style, resting, opened } of dropped ) if ( style.textContent === resting ) style.textContent = opened;
		const pending = new Set( dropped.flatMap( entry => entry.rules ) );
		( globalThis as unknown as { __dlaRulesBefore?: string[] } ).__dlaRulesBefore = rules.filter( rule => ! pending.has( rule ) );
		for ( const element of document.querySelectorAll( '[data-lib-visible-before],[data-lib-offscreen-pos]' ) ) {
			element.removeAttribute( 'data-lib-visible-before' );
			element.removeAttribute( 'data-lib-offscreen-pos' );
		}
		// Same rule as the post-activation check, including an ancestor's
		// opacity: a menu faded in by its wrapper was not visible before.
		const opacityOf = new Map< Element, number >();
		const inViewport = ( rect: DOMRect ): boolean =>
			rect.bottom > 0 &&
			rect.right > 0 &&
			rect.top < window.innerHeight &&
			rect.left < window.innerWidth;
		for ( const element of Array.from( document.body?.querySelectorAll( '*' ) ?? [] ) ) {
			const rect = element.getBoundingClientRect();
			if ( window.__dlaPage.visible( element, {}, { rect, opacityCache: opacityOf } ) ) {
				element.setAttribute( 'data-lib-visible-before', '' );
				if ( ! inViewport( rect ) ) {
					element.setAttribute(
						'data-lib-offscreen-pos',
						`${ Math.round( rect.left + window.scrollX ) },${ Math.round( rect.top + window.scrollY ) }`
					);
				}
			}
		}
	} ).catch( orElse( undefined ) );
}

/**
 * Dismiss a surface still holding the page roots away from their resting
 * classes, and return the resting classes to measure the next trigger from.
 * A runtime can lock page scrolling before its surface mounts, when there is
 * nothing yet to dismiss, so dismissal of a scroll-blocking leak repeats until
 * the roots rest, bounded by the content mount budget. A leak that blocks
 * nothing (a focus-style class) is page state, not a surface: it is adopted.
 */
async function restoreRestingRoots( page: Page, resting: RootClasses ): Promise< RootClasses > {
	const current = await rootClasses( page ).catch( orElse( undefined ) );
	if ( ! current ) return resting;
	const leaked = rootClassDelta( resting, current );
	if ( ! leaked.length ) return resting;
	const deadline = Date.now() + DIALOG_CONTENT_MOUNT_MS;
	do {
		await page.keyboard.press( 'Escape' ).catch( orElse( undefined ) );
		if ( await rootClassesRestored( page, leaked, Math.min( 500, deadline - Date.now() ) ) ) return resting;
	} while ( Date.now() < deadline && await pageScrollBlocked( page ) );
	return await rootClasses( page ).catch( orElse( current ) );
}

type RootClasses = Awaited< ReturnType< typeof rootClasses > >;

function mergeRootClassStates( state: readonly CapturedRootClassState[], more: readonly CapturedRootClassState[] ): CapturedRootClassState[] {
	return ( [ 'html', 'body' ] as const ).flatMap( root => {
		const rows = [ ...state, ...more ].filter( row => row.root === root );
		if ( ! rows.length ) return [];
		return [ { root, removed: [ ...new Set( rows.flatMap( row => row.removed ) ) ], added: [ ...new Set( rows.flatMap( row => row.added ) ) ] } ];
	} );
}

/** Whether the document roots prevent page scrolling (a modal surface's lock). */
async function pageScrollBlocked( page: Page ): Promise< boolean > {
	return page.evaluate( () => [ document.documentElement, document.body ].some( root => {
		if ( ! root ) return false;
		const style = getComputedStyle( root );
		return [ 'hidden', 'clip' ].includes( style.overflowY ) || style.position === 'fixed';
	} ) ).catch( orElse( false ) );
}

/**
 * What an activation requested and is not yet settled: code (scripts,
 * stylesheets) and, on request, data (fetch/xhr reads). Declared telemetry
 * and writes, which the probe guard blocks, never hold a panel.
 */
const LOAD_SETTLE_MS = 500;
function watchActivationLoads( page: Page ): { arm(): void; loading( data: boolean ): boolean; pending(): boolean; dispose(): void } {
	const code = { pending: new Set< Request >(), settledAt: 0 };
	const data = { pending: new Set< Request >(), settledAt: 0 };
	let armed = false;
	const isCode = ( request: Request ) => [ 'script', 'stylesheet' ].includes( request.resourceType() ) ||
		/\.(?:m?js|css)$/i.test( URL.canParse( request.url() ) ? new URL( request.url() ).pathname : '' );
	const started = ( request: Request ) => {
		if ( ! armed || isTelemetryRequest( page, request ) ) return;
		if ( isCode( request ) ) code.pending.add( request );
		else if ( request.method() === 'GET' && [ 'fetch', 'xhr' ].includes( request.resourceType() ) ) data.pending.add( request );
	};
	const ended = ( request: Request ) => {
		for ( const loads of [ code, data ] ) if ( loads.pending.delete( request ) ) loads.settledAt = Date.now();
	};
	// A script that never reads its response's body leaves the request without
	// a finished event, so an answered fetch lands on its own shortly after.
	const answered = ( response: Response ) => {
		const request = response.request();
		if ( [ 'fetch', 'xhr' ].includes( request.resourceType() ) ) setTimeout( () => ended( request ), LOAD_SETTLE_MS );
	};
	page.on( 'request', started );
	page.on( 'response', answered );
	page.on( 'requestfinished', ended );
	page.on( 'requestfailed', ended );
	return {
		arm: () => { armed = true; },
		pending: () => code.pending.size + data.pending.size > 0,
		// What arrived still has to run (and may request more) before it mounts.
		loading: withData => ( withData ? [ code, data ] : [ code ] ).some( loads => loads.pending.size > 0 || Date.now() - loads.settledAt < LOAD_SETTLE_MS ),
		dispose: () => {
			page.off( 'request', started );
			page.off( 'response', answered );
			page.off( 'requestfinished', ended );
			page.off( 'requestfailed', ended );
		},
	};
}

/** Keep idle evidence out of the DOM and bound the added wait to one probe window. */
async function observeSpontaneousPanelChanges( page: Page ): Promise< void > {
	await page.evaluate( async ( waitMs ) => {
		const changed = new WeakSet< Element >();
		( globalThis as typeof globalThis & { __dlaSpontaneousPanels?: WeakSet< Element > } ).__dlaSpontaneousPanels = changed;
		const previous = new Map< Element, { visible: boolean; left: number; top: number } >();
		const sample = ( baseline = false ) => {
			for ( const element of Array.from( document.body.querySelectorAll( '*' ) ) ) {
				const rect = element.getBoundingClientRect();
				const state = {
					visible: window.__dlaPage.visible(element, { opacity: 'ancestors' }, { rect }),
					left: rect.left + window.scrollX,
					top: rect.top + window.scrollY,
				};
				const before = previous.get( element );
				if ( ! baseline && ( before ? before.visible !== state.visible || before.visible && state.visible &&
					( Math.abs( before.left - state.left ) > 48 || Math.abs( before.top - state.top ) > 48 ) : state.visible ) ) {
					changed.add( element );
				}
				previous.set( element, state );
			}
		};
		sample( true );
		const deadline = Date.now() + waitMs;
		do {
			await new Promise< void >( resolve => setTimeout( resolve, 100 ) );
			sample();
		} while ( Date.now() < deadline );
	}, DIALOG_WAIT_MS );
}

async function firstNewVisibleDialog(
	page: Page,
	before: string[],
	triggerSelector: string,
	controlledDisclosure = false
): Promise< DialogDescriptor | undefined > {
	const probe = await page.evaluateHandle( createDialogSurfaceProbe, {
		runtimeRoots: PORTABLE_WIDGET_OWNERSHIP_SOURCE,
		triggerSelector,
		controlledDisclosure,
		surfaceSelector: POPUP_SURFACE_SELECTOR,
		semanticSelector: SEMANTIC_POPUP_SELECTOR,
	} );
	try {
		const choice = chooseDialogSurface( await probe.evaluate( collectDialogSurfaceFacts ), { existing: before, controlledDisclosure } );
		if ( ! choice ) return undefined;
		return dialogDescriptor( await probe.evaluate( captureDialogSurface, choice ) );
	} finally {
		await probe.dispose().catch( orElse( undefined ) );
	}
}

// Selectable probes run inside evaluate; bridge back to the same real-keyboard
// dismissal path used by the dialog probe. Keep one binding per page.
const dialogDismissalBindings = new WeakMap< Page, Promise< string > >();
export function dialogDismissalBinding( page: Page ): Promise< string > {
	let binding = dialogDismissalBindings.get( page );
	if ( ! binding ) {
		binding = ( async () => {
			const name = `__dialogDismiss_${ randomUUID().replaceAll( '-', '' ) }`;
			await page.exposeBinding( name, ( _source, selector: string, triggerSelector: string ) =>
				closeCapturedDialog( page, selector, triggerSelector ) );
			return name;
		} )();
		dialogDismissalBindings.set( page, binding );
	}
	return binding;
}

async function closeCapturedDialog( page: Page, selector: string, triggerSelector?: string, closed = () => panelIntersectsViewport( page, selector ).then( visible => ! visible ) ): Promise< { selector: string; action: 'click' | 'keyboard' } | undefined > {
	await page.keyboard.press( 'Escape' ).catch( orElse( undefined ) );
	await page.waitForTimeout( 100 );
	// Escape can start a closing transition (a fading overlay stays visible for
	// its duration). Clicking a toggle trigger during it would reopen the panel.
	// A panel Escape unmounted is closed; return without waiting on a locator.
	const present = await page.evaluate( async ( { selector, limitMs } ) => {
		const panel = document.querySelector( selector );
		if ( ! panel ) return false;
		await Promise.all( panel.getAnimations( { subtree: true } )
			.filter( animation => animation.playState === 'running' && animation.effect?.getComputedTiming().iterations !== Infinity )
			.map( animation => Promise.race( [ animation.finished.catch( () => undefined ), new Promise( resolve => setTimeout( resolve, limitMs ) ) ] ) ) );
		return true;
	}, { selector, limitMs: DIALOG_WAIT_MS } ).catch( orElse( true ) );
	if ( ! present || await closed() ) return { selector, action: 'keyboard' };
	const close = page
		.locator( selector )
		.first()
		.locator(
			'[aria-label*="close" i],[title*="close" i],button[class*="close" i],[class*="-close" i],[data-dismiss],[data-close],[data-testid*="close" i]'
		)
		.first();
	if ( await close.isVisible().catch( orElse( false ) ) ) {
		const closeSelector = await close.evaluate( element => {
			return window.__dlaPage.selectorPath(element, { stop: document.body, id: 'ancestor' });
		} );
		await close.click( { timeout: 1_000 } ).catch( orElse( undefined ) );
		// Let the authored closing animation restore the baseline before toggling.
		for ( let attempt = 0; attempt < 10 && ! await closed(); attempt++ ) await page.waitForTimeout( 100 );
		if ( await closed() ) return { selector: closeSelector, action: 'click' };
	}
	if ( triggerSelector && ! await closed() ) {
		const clicked = await page.locator( triggerSelector ).first().click( { timeout: 1_000 } ).then( () => true, () => false );
		if ( ! clicked ) await clickCoveredTrigger( page, triggerSelector );
		await page.waitForTimeout( 350 );
		// The panel's own closing transition can outlast that wait.
		for ( let attempt = 0; attempt < 10 && ! await closed(); attempt++ ) await page.waitForTimeout( 100 );
		if ( await closed() ) return { selector: triggerSelector, action: 'click' };
	}
}

/**
 * Toggle a trigger its own open panel covers. The click goes to the node a
 * pointer would hit without the cover, because a source script may listen on an
 * element inside the button; the click's default action is not wanted.
 */
async function clickCoveredTrigger( page: Page, triggerSelector: string ): Promise< void > {
	await page.locator( triggerSelector ).first().evaluate( trigger => {
		const rect = trigger.getBoundingClientRect();
		const target = document.elementsFromPoint( rect.left + rect.width / 2, rect.top + rect.height / 2 ).find( node => trigger.contains( node ) ) ?? trigger;
		const preventDefault = ( event: Event ) => event.preventDefault();
		addEventListener( 'click', preventDefault );
		target.dispatchEvent( new MouseEvent( 'click', { bubbles: true, cancelable: true, composed: true } ) );
		removeEventListener( 'click', preventDefault );
	}, undefined, { timeout: 1_000 } ).catch( orElse( undefined ) );
}

/** Compare rendered node identities, not the absolute visibility of an in-flow wrapper. */
async function panelFootprintRestored( page: Page, selector: string, remember = false, offscreen = false ): Promise< boolean > {
	return page.evaluate( ( { selector, remember, offscreen } ) => {
		const state = globalThis as unknown as { __dlaPanelFootprints?: Map<string, { viewport: Set<Element>; rendered: Set<Element> }> };
		const baselines = state.__dlaPanelFootprints ??= new Map();
		const panel = document.querySelector( selector );
		const footprint = ( geometry: 'viewport-overlap' | undefined ) => new Set( panel ? [ panel, ...panel.querySelectorAll( '*' ) ].filter( node => window.__dlaPage.visible(node, { geometry, minSize: 8 }) ) : [] );
		if ( remember ) baselines.set( selector, { viewport: footprint( 'viewport-overlap' ), rendered: footprint( undefined ) } );
		const baseline = baselines.get( selector )?.[ offscreen ? 'rendered' : 'viewport' ];
		const visible = footprint( offscreen ? undefined : 'viewport-overlap' );
		return !! baseline && baseline.size === visible.size && [ ...visible ].every( node => baseline.has( node ) );
	}, { selector, remember, offscreen } );
}

async function panelIntersectsViewport( page: Page, selector: string ): Promise< boolean > {
	return page
		.locator( selector )
		.first()
		.evaluate( ( element ) => {
			if ( element.getAttribute( 'aria-hidden' ) === 'true' && getComputedStyle( element ).opacity === '0' ) return false;
			return [ element, ...element.querySelectorAll( '*' ) ].some( node => {
				const style = getComputedStyle( node );
				return ( node === element || style.position === 'fixed' ) &&
					window.__dlaPage.visible( node, { geometry: 'viewport-overlap', minSize: 8 }, { style } );
			} );
		}, undefined, { timeout: 1_000 } )
		.catch( orElse( false ) );
}

/**
 * Remember a closed panel and its trigger for the resting-CSS sweep. The panel
 * is held by node, because the shared captured-dialog marker moves on to the
 * next probe's dialog. Undefined when the selector does not name exactly one.
 */
async function rememberRestingPanel( page: Page, trigger: string, panel: string ): Promise< number | undefined > {
	return page.evaluate( ( { trigger, panel } ) => {
		const surfaces = document.querySelectorAll( panel );
		if ( surfaces.length !== 1 ) return undefined;
		const store = globalThis as unknown as { __dlaRestingPanels?: Array< { trigger: string; selector: string; panel: Element } > };
		return ( store.__dlaRestingPanels ??= [] ).push( { trigger, selector: panel, panel: surfaces[ 0 ]! } ) - 1;
	}, { trigger, panel } ).catch( orElse( undefined ) );
}

/**
 * Observe closed source CSS at the fidelity widths, before discarding its
 * runtime: which remembered panels rest inline (visible while their trigger is
 * concealed) at some width. One sweep serves every panel the probe captured,
 * stopping once each is found inline. Distinguish an observed hidden menu
 * from a launcher that stayed visible throughout the sweep.
 */
async function observeInlineRestingPanels( page: Page, candidates: readonly number[] ) {
	const inline = new Set< number >(), hidden = new Set< number >();
	const viewport = page.viewportSize();
	if ( ! viewport || ! candidates.length ) return { inline, hidden };
	try {
		// Widest first: a sidebar pinned at desktop is the common resting panel.
		for ( const width of new Set( [ viewport.width, 1440, 768, 390 ] ) ) {
			const pending = candidates.filter( candidate => ! inline.has( candidate ) );
			if ( ! pending.length ) break;
			if ( page.viewportSize()?.width !== width ) {
				await page.setViewportSize( { ...viewport, width } );
				// Runtimes often pin a sidebar from a debounced resize handler.
				await settleDocument( page, 'inline-resting-panel', { quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
			}
			const found = await page.evaluate( pending => {
				const store = globalThis as unknown as { __dlaRestingPanels?: Array< { trigger: string; selector: string; panel: Element } > };
				const hidden: number[] = [];
				const inline = pending.filter( candidate => {
					const remembered = store.__dlaRestingPanels?.[ candidate ];
					if ( !remembered ) return false;
					// An authored id still names a panel its runtime re-rendered; the
					// shared captured marker may name a later probe's dialog by now.
					const surface = remembered.panel.isConnected || !remembered.selector.startsWith( '#' ) ? remembered.panel : document.querySelector( remembered.selector );
					const control = document.querySelector( remembered.trigger );
					if ( !control || !surface?.isConnected ) return false;
					const buttonStyle = getComputedStyle( control ), buttonRect = control.getBoundingClientRect();
					const concealed = buttonStyle.display === 'none' || buttonStyle.visibility === 'hidden' || buttonRect.width === 0 || buttonRect.height === 0;
					const style = getComputedStyle( surface ), rect = surface.getBoundingClientRect();
					// A pinned sidebar or fixed bar is resting chrome; a visible surface
					// covering the viewport is an open overlay, not an inline panel.
					const positioned = style.position === 'fixed' || style.position === 'absolute';
					const overlay = positioned && ( rect.right <= 0 || rect.left >= innerWidth ||
						rect.width >= innerWidth * 0.9 && rect.height >= innerHeight * 0.9 );
					// A closed menu can retain a full layout box behind opacity:0.
					if ( concealed && surface.getAttribute( 'role' ) === 'menu' &&
						!surface.checkVisibility( { checkOpacity: true, checkVisibilityCSS: true } ) ) {
						hidden.push( candidate );
						return false;
					}
					return concealed && style.display !== 'none' && style.visibility !== 'hidden' &&
						!overlay && rect.width > 0 && rect.height > 0;
				} );
				return { inline, hidden };
			}, pending );
			for ( const candidate of found.inline ) inline.add( candidate );
			for ( const candidate of found.hidden ) hidden.add( candidate );
		}
		return { inline, hidden };
	} finally {
		if ( page.viewportSize()?.width !== viewport.width ) {
			await page.setViewportSize( viewport );
			await settleDocument( page, 'inline-resting-panel', { quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
		}
	}
}

/** Returns why the panel is incomplete when the bound ended before its content arrived. */
async function waitForDialogContentStable( page: Page, selector: string, pending: () => boolean = () => false ): Promise< string | undefined > {
	const deadline = Date.now() + DIALOG_CONTENT_MOUNT_MS;
	// Content is stable once the dialog subtree has not changed for two
	// 150 ms intervals, the window the previous sampled-size poll required, and
	// its entrance animations have finished: runtimes mark the open state
	// (`data-animation-state="enterDone"`) only once they end.
	await settleDocument( page, 'dialog-content', { selector, quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
	// A panel whose content mounts on first open is still an empty shell after a
	// quiet window; capturing it then ships an empty panel on that route only
	// (#1261). Wait, bounded, for content, then let it settle again.
	const content = await page.evaluate( waitForDialogContent, { selector, timeoutMs: DIALOG_CONTENT_MOUNT_MS } ).catch( orElse( 'present' as const ) );
	if ( content === 'mounted' ) await settleDocument( page, 'dialog-content', { selector, quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
	// A panel can paint the parts whose code is present and mount the rest when
	// theirs arrives; its markup is quiet in between. It is whole once it is
	// quiet with nothing the activation requested still on its way.
	while ( pending() ) {
		while ( pending() && Date.now() < deadline ) await page.waitForTimeout( 50 );
		if ( pending() ) return 'Panel recorded while its content was still loading.';
		await settleDocument( page, 'dialog-content', { selector, quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
	}
	return content === 'empty' ? 'Panel recorded without any content.' : undefined;
}

/** Farthest a panel placed against its trigger sits from it: a popover's gap or arrow. */
const ANCHOR_GAP_PX = 24;

/**
 * The offset between an open dropdown and its trigger, when script placed the
 * panel there: the panel is out of flow at inline pixel offsets and sits
 * against the trigger. A panel spanning the page follows the page instead.
 */
async function observeDropdownAnchor( page: Page, selector: string, triggerSelector: string ): Promise< { x: number; y: number } | undefined > {
	return page.evaluate( ( { selector, triggerSelector, gap } ) => {
		const panel = document.querySelector< HTMLElement >( selector ), trigger = document.querySelector( triggerSelector );
		if ( ! panel || ! trigger || ! /^(?:absolute|fixed)$/.test( getComputedStyle( panel ).position ) ) return undefined;
		const vertical = [ panel.style.top, panel.style.bottom ], horizontal = [ panel.style.left, panel.style.right ];
		const placed = ( values: string[] ) => values.some( value => /^-?[\d.]+px$/.test( value ) );
		if ( ! ( placed( vertical ) && placed( horizontal ) ) && ! /translate(?:3d)?\(\s*-?[\d.]+px\s*,\s*-?[\d.]+px/.test( panel.style.transform ) ) return undefined;
		const box = panel.getBoundingClientRect(), origin = trigger.getBoundingClientRect();
		if ( ! box.width || ! box.height || ! origin.width || ! origin.height || box.width >= window.innerWidth * 0.9 || box.height >= window.innerHeight * 0.9 ) return undefined;
		const x = Math.max( box.left - origin.right, origin.left - box.right ), y = Math.max( box.top - origin.bottom, origin.top - box.bottom );
		if ( x > gap || y > gap ) return undefined;
		return { x: Math.round( box.left - origin.left ), y: Math.round( box.top - origin.top ) };
	}, { selector, triggerSelector, gap: ANCHOR_GAP_PX } ).catch( orElse( undefined ) );
}

async function snapshotDialog(
	page: Page,
	selector: string,
	triggerSelector?: string,
	inPlace = false
): Promise< DialogDescriptor | undefined > {
	const snapshot = await page
		.locator( selector )
		.first()
		.evaluate( ( dialog, { capturedSelector, triggerSelector, attribute, properties, observerSource, maxNodes, inPlace } ) => {
			const clone = dialog.cloneNode( true ) as HTMLElement;
			// A fresh clone pairs with its source by position until nodes are removed below.
			const sources = [ dialog, ...Array.from( dialog.querySelectorAll( '*' ) ) ];
			const sourceOf = new Map< Element, Element | undefined >( [ clone, ...Array.from( clone.querySelectorAll( '*' ) ) ].map( ( element, index ) => [ element, sources[ index ] ] ) );
			clone.removeAttribute( 'data-lib-interaction-dialog' );
			clone.removeAttribute( 'data-lib-motion-reveal' );
			clone.removeAttribute( 'data-lib-offscreen-pos' );
			clone.removeAttribute( 'data-lib-visible-before' );
			if ( dialog.hasAttribute( 'data-lib-motion-reveal' ) ) {
				const position = getComputedStyle( dialog ).position;
				clone.style.removeProperty( 'transform' );
				clone.style.setProperty( 'transform', 'translateX(0)', 'important' );
				clone.style.setProperty( 'visibility', 'visible', 'important' );
				clone.style.setProperty( 'opacity', '1', 'important' );
				if ( position === 'fixed' || position === 'absolute' ) {
					clone.style.setProperty( 'position', 'relative', 'important' );
					clone.style.setProperty( 'inset', 'auto', 'important' );
					clone.style.setProperty( 'left', 'auto', 'important' );
					clone.style.setProperty( 'right', 'auto', 'important' );
					clone.style.setProperty( 'top', 'auto', 'important' );
					clone.style.setProperty( 'bottom', 'auto', 'important' );
				}
			}
			for ( const marked of Array.from( clone.querySelectorAll( '[data-lib-visible-before],[data-lib-offscreen-pos],[data-lib-motion-reveal]' ) ) ) {
				marked.removeAttribute( 'data-lib-visible-before' );
				marked.removeAttribute( 'data-lib-offscreen-pos' );
				marked.removeAttribute( 'data-lib-motion-reveal' );
			}
			// The portable disclosure's block fallback must not collapse flex/grid
			// layouts whose descendants rely on the opened root's layout mode.
			if ( ! inPlace ) clone.style.setProperty( 'display', getComputedStyle( dialog ).display, 'important' );
			// A runtime-owned ancestor can gate the root's visibility in CSS.
			// Preserve the observed opened root, just as we preserve its display;
			// portable hidden/resting state still owns closing the captured panel.
			if ( ! inPlace ) clone.style.setProperty( 'visibility', getComputedStyle( dialog ).visibility, 'important' );
			// The copy sits beside its trigger, outside the wrappers it opened in.
			// Keep the values its styles read from custom properties they declare.
			const wrapper = dialog.parentElement;
			const destination = ( triggerSelector && document.querySelector( triggerSelector )?.parentElement ) || document.body;
			if ( ! inPlace && wrapper && ! wrapper.contains( destination ) ) {
				const read = new Set< string >();
				const readFrom = ( css: string ) => { for ( const [ , name ] of css.matchAll( /var\(\s*(--[\w-]+)/g ) ) read.add( name! ); };
				const readRules = ( rules: CSSRuleList ): void => {
					for ( const rule of Array.from( rules ) ) {
						if ( rule instanceof CSSStyleRule ) {
							if ( ! rule.cssText.includes( 'var(' ) ) continue;
							const plain = rule.selectorText.replace( /::?(?:before|after|hover|focus-visible|focus-within|focus|active)\b/g, '' );
							try {
								if ( dialog.matches( plain ) || dialog.querySelector( plain ) ) readFrom( rule.cssText );
							} catch {
								// A bare pseudo-element leaves no selector to match.
							}
						} else if ( 'cssRules' in rule ) readRules( rule.cssRules as CSSRuleList );
					}
				};
				for ( const sheet of Array.from( document.styleSheets ) ) {
					try {
						readRules( sheet.cssRules );
					} catch {
						// A cross-origin sheet cannot be read.
					}
				}
				for ( const element of sources ) readFrom( element.getAttribute( 'style' ) ?? '' );
				const opened = getComputedStyle( wrapper );
				const moved = getComputedStyle( destination );
				const own = getComputedStyle( dialog );
				for ( const name of read ) {
					const value = opened.getPropertyValue( name );
					// A value the panel sets for itself moves with it.
					if ( value && value !== moved.getPropertyValue( name ) && value === own.getPropertyValue( name ) ) clone.style.setProperty( name, value );
				}
			}
			const retained = window.__dlaPage.replayContent( clone );
			const html = clone.outerHTML;
			// Only the detached clone is numbered, after its markup is taken, so
			// neither the page nor the recorded markup changes.
			const tags = retained.map( element => element.localName );
			const observeBoxes = (): { tags: string[]; nodes: ReturnType< typeof observeBoxTree > } | { error: string } => {
				if ( retained.length > maxNodes ) return { error: `${ retained.length } elements exceed the ${ maxNodes }-element panel limit` };
				try {
					const live = new Map< string | null, Element >();
					retained.forEach( ( element, index ) => {
						element.setAttribute( attribute, `n${ index }` );
						const source = sourceOf.get( element );
						if ( source ) live.set( `n${ index }`, source );
					} );
					const observe = new Function( `return (${ observerSource })` )() as typeof observeBoxTree;
					return { tags, nodes: observe( clone, properties, attribute, undefined, live ) };
				} catch ( error ) {
					return { error: String( error ) };
				}
			};
			return {
				boxes: observeBoxes(),
				selector: capturedSelector,
				tag: dialog.tagName.toLowerCase(),
				...( dialog.id ? { id: dialog.id } : {} ),
				...( dialog.getAttribute( 'role' ) ? { role: dialog.getAttribute( 'role' )! } : {} ),
				ariaModal: dialog.getAttribute( 'aria-modal' ) === 'true',
				...( dialog.getAttribute( 'aria-label' )
					? { ariaLabel: dialog.getAttribute( 'aria-label' )! }
					: {} ),
				html,
			};
		}, { capturedSelector: selector, triggerSelector, attribute: NODE_ID_ATTRIBUTE, properties: BOX_TREE_STYLES, observerSource: observeBoxTree.toString(), maxNodes: MAX_PANEL_BOX_NODES, inPlace }, { timeout: DIALOG_WAIT_MS } )
		.catch( orElse( undefined ) );
	if ( ! snapshot ) return undefined;
	const { boxes, ...dialog } = snapshot;
	return { ...dialog, boxTree: panelBoxTree( boxes, page.viewportSize() ) };
}

type CapturedPanel = NonNullable< CapturedDialogInteraction[ 'dialog' ] >;

/** A recorded panel, closed again, and how to open it once more. */
interface OpenedPanel {
	dialog: CapturedPanel;
	activate: string;
	/** A disclosure's own reading of its resting page, and of its panel being closed. */
	disclosure?: { remember(): Promise< void >; closed(): Promise< boolean > };
}

/** The time the caller's budget has left, and what following the window height took of it. */
export interface WindowHeightBudget { remainingMs?: () => number; spentMs?: number }

/**
 * What one capture run knows about lengths that follow the window height, by
 * the panel and lengths asked about: the same menu opens on all of its pages,
 * also on several at once. An answer is undefined when it could not be found
 * out there. Routes still running at `abandonAt` are given up.
 */
export interface WindowHeightRun { known: Map< string, Promise< Map< string, string > | undefined > >; abandonAt?: number }
/** The run each browser belongs to. */
export const windowHeightRuns = new WeakMap< object, WindowHeightRun >();

/**
 * Store the lengths of recorded panels that follow the window height as
 * following it. A script can size a panel only while opening it, so a panel
 * holding such a length is opened again in a shorter and in a taller window.
 *
 * It runs after everything else about the panels is recorded, so it changes
 * nothing but those lengths: a panel that does not open again, or opens with
 * other content, stays as captured. A panel the other windows sized is opened
 * once more at the recorded height, because what it was given stays in the
 * page after it closes. At most a quarter of the caller's remaining time is
 * spent, so the probes after this one keep theirs.
 */
async function followWindowHeights( page: Page, panels: readonly OpenedPanel[], budget: WindowHeightBudget = {} ): Promise< void > {
	if ( ! panels.length ) return;
	const startedAt = Date.now();
	const browser = page.context().browser() ?? page;
	const run: WindowHeightRun = windowHeightRuns.get( browser ) ?? { known: new Map() };
	windowHeightRuns.set( browser, run );
	const deadline = Math.min( startedAt + Math.min( WINDOW_HEIGHT_PROBE_MS, ( budget.remainingMs?.() ?? Infinity ) / 4 ), ( run.abandonAt ?? Infinity ) - WINDOW_HEIGHT_RESERVE_MS );
	for ( const panel of panels ) await followPanelHeight( page, panel, run.known, deadline ).catch( orElse( undefined ) );
	budget.spentMs = ( budget.spentMs ?? 0 ) + Date.now() - startedAt;
}

async function followPanelHeight( page: Page, panel: OpenedPanel, known: WindowHeightRun[ 'known' ], deadline: number ): Promise< void > {
	const { dialog } = panel;
	const viewport = page.viewportSize();
	const lengths = readLengths( dialog );
	if ( ! viewport || ! lengths.size || dialog.htmlTruncated ) return;
	const rest = await page.evaluate( () => ( { height: innerHeight, left: scrollX, top: scrollY } ) );
	const candidates = [ ...lengths ].filter( ( [ , value ] ) => holdsWindowHeight( value, rest.height ) );
	if ( ! candidates.length ) return;
	// An id names the same panel on every page; its content can differ, as the current page's link does.
	const key = JSON.stringify( [ dialog.selector.startsWith( '#' ) ? dialog.selector : dialog.html, viewport, rest.height, candidates ] );
	let followed: Map< string, string > | undefined;
	for ( let asked = known.get( key ); asked && ! followed; asked = known.get( key ) ) {
		// Another page is finding it out, or has; one that could not leaves it to the next.
		followed = await withTimeout( asked, Math.max( 1, deadline - Date.now() ), 'window height of the same panel' ).catch( orElse( undefined ) );
		if ( ! followed && Date.now() >= deadline ) return;
	}
	if ( ! followed ) {
		const asked = followedAtOtherHeights( page, panel, candidates, viewport, rest, deadline ).catch( orElse( undefined ) ).then( found => {
			if ( ! found ) known.delete( key );
			return found;
		} );
		known.set( key, asked );
		followed = await asked;
	}
	if ( ! followed?.size ) return;
	const { html, css, baselineRules } = withLengths( dialog, followed );
	const bounded = boundHtml( html );
	Object.assign( dialog, { html: bounded.html, htmlBytes: bounded.bytes, htmlTruncated: bounded.truncated, ...( css ? { css } : {} ), ...( baselineRules ? { baselineRules } : {} ) } );
}

/** The candidate lengths that follow the window height, or undefined when the panel could not be asked. */
async function followedAtOtherHeights( page: Page, panel: OpenedPanel, candidates: ReadonlyArray< [ string, string ] >, viewport: { width: number; height: number }, rest: { height: number; left: number; top: number }, deadline: number ): Promise< Map< string, string > | undefined > {
	const { dialog, activate } = panel;
	let followed: Map< string, string > | undefined;
	// Its trigger is concealed with the menu or details holding it, or toggles a panel that rests open.
	if ( ! await page.locator( activate ).first().isVisible() || await page.locator( dialog.selector ).count() && await panelIntersectsViewport( page, dialog.selector ) ) return undefined;
	const readings: OpenedReading[] = [ { height: rest.height, panel: dialog } ];
	let slowest = DIALOG_WAIT_MS;
	const reopenAt = async ( height: number ) => {
		const started = Date.now();
		await page.setViewportSize( { width: viewport.width, height } );
		await settleDocument( page, 'window-height', { quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
		const reading = await reopenPanel( page, panel );
		slowest = Math.max( slowest, Date.now() - started );
		return reading;
	};
	try {
		for ( const change of [ -VIEWPORT_HEIGHT_PROBE_PX, VIEWPORT_HEIGHT_PROBE_PX ] ) {
			// Opening it at the recorded height again must fit too.
			if ( Date.now() + 2 * slowest > deadline ) return undefined;
			const reading = await reopenAt( viewport.height + change );
			if ( reading ) readings.push( reading );
			followed = reading ? followedLengths( readings ) : new Map();
			if ( ! followed.size ) break;
		}
	} finally {
		const last = readings.length > 1 ? readLengths( readings.at( -1 )!.panel ) : undefined;
		if ( last && candidates.some( ( [ at, value ] ) => last.get( at ) !== value ) ) await reopenAt( viewport.height );
		else if ( page.viewportSize()?.height !== viewport.height ) {
			await page.setViewportSize( viewport );
			await settleDocument( page, 'window-height', { quietMs: 300, timeoutMs: DIALOG_WAIT_MS, animations: true } );
		}
		await page.evaluate( ( { left, top } ) => scrollTo( { left, top, behavior: 'instant' } ), rest );
	}
	return followed;
}

/** Open a recorded panel once more, read it as it was recorded, and close it. Undefined when nothing opened. */
async function reopenPanel( page: Page, { dialog, activate, disclosure }: OpenedPanel ): Promise< OpenedReading | undefined > {
	if ( ! await page.locator( activate ).first().isVisible() ) return undefined;
	const height = await page.evaluate( () => innerHeight );
	let before: string[] = [];
	await activateTrigger( page, activate, async () => {
		if ( disclosure ) return disclosure.remember();
		before = await visibleDialogSelectors( page );
		await markVisibleBeforeActivation( page );
	} );
	let opened: DialogDescriptor | undefined;
	for ( const deadline = Date.now() + DIALOG_WAIT_MS; ! opened && Date.now() < deadline; ) {
		opened = await firstNewVisibleDialog( page, before, activate, Boolean( disclosure ) );
		if ( ! opened ) await page.waitForTimeout( 100 );
	}
	if ( ! opened ) {
		await page.keyboard.press( 'Escape' );
		return undefined;
	}
	await waitForDialogContentStable( page, opened.selector );
	const snapshot = await snapshotDialog( page, opened.selector, disclosure ? undefined : activate );
	const panel = snapshot && { html: snapshot.html, css: await rulesAddedSinceActivation( page ), baselineRules: await baselineRulesStyling( page, opened.selector ) };
	if ( ! await closeCapturedDialog( page, opened.selector, activate, disclosure?.closed ) && dialog.closeControl ) await clickAuthoredCloseControl( page, opened.selector );
	return panel && { height, panel };
}

function boundHtml( html: string ): { html: string; bytes: number; truncated: boolean } {
	const bytes = Buffer.byteLength( html );
	if ( bytes <= MAX_DIALOG_HTML_BYTES ) return { html, bytes, truncated: false };
	const bounded = Buffer.from( html ).subarray( 0, MAX_DIALOG_HTML_BYTES ).toString();
	return { html: bounded, bytes, truncated: true };
}

function boundedError( error: unknown ): string {
	return ( error instanceof Error ? error.message : String( error ) ).slice( 0, 500 );
}

function formatClickFailure( error: unknown, intercepting: string | undefined ): string {
	const base = boundedError( error );
	if ( ! intercepting ) return base;
	return `Click intercepted by ${ intercepting }. ${ base }`.slice( 0, 500 );
}

async function describeInterceptingElement(
	page: Page,
	probeSelector: string
): Promise< string | undefined > {
	return page
		.locator( probeSelector )
		.first()
		.evaluate( ( element ) => {
			const rect = element.getBoundingClientRect();
			const hit = document.elementFromPoint(
				rect.left + rect.width / 2,
				rect.top + rect.height / 2
			);
			if ( ! hit || hit === element || element.contains( hit ) ) return undefined;
			const className =
				typeof ( hit as HTMLElement ).className === 'string'
					? ( hit as HTMLElement ).className.trim().replace( /\s+/g, ' ' )
					: '';
			const parts = [
				hit.id ? `id="${ hit.id }"` : '',
				className ? `class="${ className.slice( 0, 80 ) }"` : '',
			].filter( Boolean );
			return `<${ hit.tagName.toLowerCase() }${ parts.length ? ` ${ parts.join( ' ' ) }` : '' }>`;
		}, undefined, { timeout: DIALOG_WAIT_MS } )
		.catch( orElse( undefined ) );
}

/**
 * Wait for the page to finish reacting to a scroll: intersection observer
 * callbacks have run, then any finite animation or transition they started runs
 * to completion. Infinite animations never settle and are ignored.
 *
 * Frame counting alone is not enough under load: observer notifications are a
 * separate task. All observers of a document are notified in one task, in
 * creation order, so the first callback of an observer created now arrives only
 * after the page's earlier observers have seen the scrolled position.
 */
async function settleScrollReveals( page: Page ): Promise< void > {
	await page.evaluate( async ( budget: number ) => {
		const frame = () => new Promise< void >( resolve => requestAnimationFrame( () => resolve() ) );
		const deadline = performance.now() + budget;
		await new Promise< void >( resolve => {
			const timer = setTimeout( resolve, Math.max( 0, deadline - performance.now() ) );
			const observer = new IntersectionObserver( () => {
				observer.disconnect();
				clearTimeout( timer );
				resolve();
			} );
			observer.observe( document.documentElement );
		} );
		await frame();
		await frame();
		while ( performance.now() < deadline ) {
			const running = document.getAnimations().filter( animation =>
				animation.playState === 'running' &&
				Number.isFinite( Number( animation.effect?.getComputedTiming().endTime ) )
			);
			if ( running.length === 0 ) return;
			await Promise.race( [
				Promise.all( running.map( animation => animation.finished.catch( () => undefined ) ) ),
				new Promise( resolve => setTimeout( resolve, Math.max( 0, deadline - performance.now() ) ) ),
			] );
			await frame();
		}
	}, SCROLL_REVEAL_SETTLE_MS ).catch( orElse( undefined ) );
}

/** Wait out a page too busy to run anything, so the waits that follow measure the source's response instead. */
async function pageAnswers( page: Page ): Promise< void > {
	let timer: NodeJS.Timeout | undefined;
	await Promise.race( [
		page.evaluate( () => undefined ).catch( orElse( undefined ) ),
		new Promise< void >( resolve => { timer = setTimeout( resolve, DIALOG_CONTENT_MOUNT_MS ); } ),
	] );
	clearTimeout( timer );
}

/** The press under way. Kept on the page: a click can replace the trigger's own element. */
type PressHolder = typeof globalThis & { __dlaPress?: { trigger: Element; top?: number; left?: number; clicked: boolean; stop: () => void } };

/** Note where the trigger is when the pointer goes down on it, and whether it then gets the click. */
async function watchPress( page: Page, probeSelector: string ): Promise< void > {
	await page.locator( probeSelector ).first().evaluate( element => {
		const trigger = element as HTMLElement;
		const holder = globalThis as PressHolder;
		holder.__dlaPress?.stop();
		const down = () => { const { top, left } = trigger.getBoundingClientRect(); Object.assign( press, { top, left } ); };
		const click = () => { press.clicked = true; };
		const press: NonNullable< PressHolder[ '__dlaPress' ] > = { trigger, clicked: false, stop: () => {
			trigger.removeEventListener( 'pointerdown', down, true );
			trigger.removeEventListener( 'click', click, true );
			delete holder.__dlaPress;
		} };
		trigger.addEventListener( 'pointerdown', down, true );
		trigger.addEventListener( 'click', click, true );
		holder.__dlaPress = press;
	}, undefined, { timeout: DIALOG_WAIT_MS } );
}

/**
 * Pressing a trigger takes focus from the field before it. A form that then
 * shows that field's error message moves the trigger from under the pointer,
 * and the browser gives the click to their common ancestor. Click the trigger
 * itself then, unless the press alone already opened it.
 */
async function completeMovedPress( page: Page, probeSelector: string ): Promise< void > {
	await page.locator( probeSelector ).first().evaluate( element => {
		const trigger = element as HTMLElement;
		const press = ( globalThis as PressHolder ).__dlaPress;
		press?.stop();
		if ( press?.trigger !== trigger || press.clicked || press.top === undefined ) return;
		const { top, left } = trigger.getBoundingClientRect();
		if ( ( top !== press.top || left !== press.left ) && trigger.getAttribute( 'aria-expanded' ) !== 'true' ) trigger.click();
	}, undefined, { timeout: DIALOG_WAIT_MS } ).catch( orElse( undefined ) );
}

/**
 * Scroll the page so a trigger sits in the middle of the window, where the
 * browser puts one it has to scroll into view. A menu script opens to the side
 * that has room, so the side recorded for a trigger that was already in view
 * would otherwise depend on where the previous probe left the page. Chrome that
 * stays in place while the page scrolls is left alone.
 */
async function centreTrigger( page: Page, probeSelector: string ): Promise< void > {
	await page.locator( probeSelector ).first().evaluate( element => {
		for ( let node: Element | null = element; node; node = node.parentElement ) if ( /^(?:fixed|sticky)$/.test( getComputedStyle( node ).position ) ) return;
		const { top, height } = element.getBoundingClientRect();
		window.scrollBy( { top: top + ( height - window.innerHeight ) / 2, behavior: 'instant' } );
	}, undefined, { timeout: DIALOG_WAIT_MS } ).catch( orElse( undefined ) );
}

export async function activateTrigger( page: Page, probeSelector: string, baseline?: () => Promise< void | boolean > ): Promise< void > {
	const locator = page.locator( probeSelector ).first();
	await locator.scrollIntoViewIfNeeded( { timeout: DIALOG_WAIT_MS } ).catch( orElse( undefined ) );
	// Native activation scrolls nested containers as well as the window. Those
	// layout movements precede the action; they are not revealed popup evidence.
	// Neither is content the scroll reveals: let intersection-driven reveals
	// finish before the baseline so only the activation's own changes remain.
	if ( baseline ) {
		await settleScrollReveals( page );
		if ( await baseline() === false ) return;
	}
	await page.evaluate( () => {
		const preventSubmit = ( event: Event ) => event.preventDefault();
		document.addEventListener( 'submit', preventSubmit, true );
		( document as Document & { __dlaPreventSubmit?: EventListener } ).__dlaPreventSubmit = preventSubmit;
	} );
	try {
		if ( ! ( await describeInterceptingElement( page, probeSelector ) ) ) {
			try {
				await watchPress( page, probeSelector );
				if ( await page.evaluate( () => navigator.maxTouchPoints > 0 ) ) await locator.tap( { timeout: DIALOG_WAIT_MS } );
				else await locator.click( { timeout: DIALOG_WAIT_MS } );
				await pageAnswers( page );
				await completeMovedPress( page, probeSelector );
				return;
			} catch {
				/* Coordinate click failed; fall through to a node-targeted click. */
			}
		}
		// A busy page can take the press and still outlast its timeout. A second
		// click would close the menu the first one opened.
		await pageAnswers( page );
		await locator.evaluate( element => {
			const holder = globalThis as PressHolder;
			const pressed = holder.__dlaPress?.clicked === true;
			holder.__dlaPress?.stop();
			if ( ! pressed ) ( element as HTMLElement ).click();
		}, undefined, { timeout: DIALOG_WAIT_MS } );
	} finally {
		await page.evaluate( () => {
			const documentWithListener = document as Document & { __dlaPreventSubmit?: EventListener };
			if ( documentWithListener.__dlaPreventSubmit ) {
				document.removeEventListener( 'submit', documentWithListener.__dlaPreventSubmit, true );
				delete documentWithListener.__dlaPreventSubmit;
			}
		} );
	}
}
