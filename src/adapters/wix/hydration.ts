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
 * Only readiness is decided here. Nothing in the document is rewritten, so a
 * route whose chrome really differs keeps its difference.
 */
const WIX_PREHYDRATION_SELECTOR = '[data-prehydration]';

/** Upper bound for a page to hydrate; one that never does is captured as it is. */
const HYDRATION_TIMEOUT_MS = 12_000;

/** After the marker clears, component effects (menu overflow arrows) still update the DOM. */
const EFFECTS_QUIET_MS = 500;
const EFFECTS_TIMEOUT_MS = 3_000;

export type WixHydration = 'ready' | 'hydrated' | 'pending';

/**
 * Wait, bounded, for a server-rendered Wix page to hydrate. A page without the
 * marker is `ready` and does not wait; `pending` means the bound ended first.
 */
export async function waitForWixHydration( page: Page, timeoutMs = HYDRATION_TIMEOUT_MS ): Promise< WixHydration > {
	await ensurePageHelpers( page );
	return page.evaluate( ( { selector, timeoutMs, quietMs, effectsMs } ) => new Promise< WixHydration >( resolve => {
		if ( ! document.querySelector( selector ) ) {
			resolve( 'ready' );
			return;
		}
		const started = performance.now();
		let changed = started;
		let hydrated: number | undefined;
		const observer = new MutationObserver( () => { changed = performance.now(); } );
		observer.observe( document, { subtree: true, childList: true, attributes: true, characterData: true } );
		const timer = setInterval( () => {
			const now = performance.now();
			if ( document.querySelector( selector ) ) hydrated = undefined;
			else hydrated ??= now;
			const settled = hydrated !== undefined && ( now - Math.max( changed, hydrated ) >= quietMs || now - hydrated >= effectsMs );
			if ( ! settled && ( hydrated !== undefined || now - started < timeoutMs ) ) return;
			clearInterval( timer );
			observer.disconnect();
			resolve( settled ? 'hydrated' : 'pending' );
		}, 50 );
	} ), { selector: WIX_PREHYDRATION_SELECTOR, timeoutMs, quietMs: EFFECTS_QUIET_MS, effectsMs: EFFECTS_TIMEOUT_MS } );
}
