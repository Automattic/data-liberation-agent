import type { Page } from 'playwright';
import { ensurePageHelpers } from '../../lib/browser-kit/page-helpers.js';

/**
 * Wix server-renders a page and hydrates it once its runtime has loaded. Until
 * then a menu root carries `data-prehydration`, which switches on the CSS-only
 * stand-in for the runtime menu; hydration removes the attribute.
 *
 * Slow runtime requests push hydration past the load, network and DOM settle
 * waits, and the unhydrated page is quiet, so those waits cannot see it. A
 * document serialized then differs from every other route's only by timing. If
 * the runtime then replaces the rendered tree, the live page no longer matches
 * the saved document either: capture drops the widths it cannot confirm, export
 * loses the route's phone evidence, and an importer converts the shared menu
 * differently on that one route.
 *
 * A phone document carries no `data-prehydration`, but its text can depend on
 * hydration just as much: a store's product page adds its "Back to …" link only
 * then. So a page that declares Wix's viewer also counts as pending until React
 * has taken over `#SITE_CONTAINER`. React hydrates the page's sections one by
 * one after that, each marked by a comment, without necessarily changing the
 * DOM; a section it takes over counts as a change like any other.
 *
 * Only readiness is decided here. Nothing in the document is rewritten, so a
 * route whose chrome really differs keeps its difference.
 */
const WIX_PREHYDRATION_SELECTOR = '[data-prehydration]';

/** What a server-rendered Wix viewer page holds: its model, and the container React hydrates. */
const WIX_VIEWER_MODEL_SELECTOR = '#wix-viewer-model';
const WIX_VIEWER_ROOT_SELECTOR = '#SITE_CONTAINER';

/** Upper bound for a page to hydrate; one that never does is captured as it is. */
const HYDRATION_TIMEOUT_MS = 12_000;

/** After the marker clears, component effects (menu overflow arrows) still update the DOM. */
const EFFECTS_QUIET_MS = 500;
const EFFECTS_TIMEOUT_MS = 3_000;

export type WixHydration = 'ready' | 'hydrated' | 'pending';

/**
 * Wait, bounded, for a server-rendered Wix page to hydrate. A page with nothing
 * left to hydrate is `ready` and does not wait; `pending` means the bound ended first.
 */
export async function waitForWixHydration( page: Page, timeoutMs = HYDRATION_TIMEOUT_MS ): Promise< WixHydration > {
	await ensurePageHelpers( page );
	return page.evaluate( ( { selector, model, rootSelector, timeoutMs, quietMs, effectsMs } ) => new Promise< WixHydration >( resolve => {
		// React keeps its own state on the nodes it owns, under a random suffix.
		const owns = ( node: Node, key: string ) => Object.keys( node ).some( name => name.startsWith( key ) );
		const pending = () => {
			if ( document.querySelector( selector ) ) return true;
			const root = document.querySelector( model ) && document.querySelector( rootSelector );
			return !! root?.childElementCount && ! owns( root, '__reactContainer$' );
		};
		const dehydratedSections = () => {
			const root = document.querySelector( rootSelector );
			if ( ! root ) return 0;
			let count = 0;
			const comments = document.createTreeWalker( root, NodeFilter.SHOW_COMMENT );
			while ( comments.nextNode() ) {
				const { data, nextSibling } = comments.currentNode as Comment;
				if ( /^\$[?!~]?$/.test( data ) && nextSibling instanceof Element && ! owns( nextSibling, '__reactFiber$' ) ) count++;
			}
			return count;
		};
		if ( ! pending() ) {
			resolve( 'ready' );
			return;
		}
		const started = performance.now();
		let changed = started;
		let hydrated: number | undefined;
		let sections: number | undefined;
		const observer = new MutationObserver( () => { changed = performance.now(); } );
		observer.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
		const timer = setInterval( () => {
			const now = performance.now();
			if ( pending() ) hydrated = undefined;
			else {
				hydrated ??= now;
				const left = dehydratedSections();
				if ( left !== sections ) changed = now;
				sections = left;
			}
			const settled = hydrated !== undefined && ( now - Math.max( changed, hydrated ) >= quietMs || now - hydrated >= effectsMs );
			if ( ! settled && ( hydrated !== undefined || now - started < timeoutMs ) ) return;
			clearInterval( timer );
			observer.disconnect();
			resolve( settled ? 'hydrated' : 'pending' );
		}, 50 );
	} ), { selector: WIX_PREHYDRATION_SELECTOR, model: WIX_VIEWER_MODEL_SELECTOR, rootSelector: WIX_VIEWER_ROOT_SELECTOR, timeoutMs, quietMs: EFFECTS_QUIET_MS, effectsMs: EFFECTS_TIMEOUT_MS } );
}
