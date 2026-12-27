/**
 * Mounting the Wix Blog comments widget before a post is captured.
 */
import type { Page } from 'playwright';

/** Bound for {@link mountWixComments}. The live widget takes 2 to 7 seconds. */
const COMMENTS_MOUNT_TIMEOUT_MS = 12_000;

/** How long the mounted widget must stay unchanged to count as rendered. */
const COMMENTS_QUIET_MS = 500;

/**
 * Show the comments slot to Wix's runtime and wait for the widget.
 *
 * The runtime mounts the widget only while its slot is on screen. A fast
 * scroll-through on a busy machine can pass the slot before that happens, and
 * the page would then be stored with an empty slot. The slot goes through two
 * states before the widget: the server's placeholder, then an empty provider.
 *
 * The window's scroll position is the caller's to restore.
 * @returns `none` without a waiting slot, `pending` when the bound ended the wait.
 */
export async function mountWixComments( page: Page, timeoutMs = COMMENTS_MOUNT_TIMEOUT_MS ): Promise< 'none' | 'mounted' | 'pending' > {
	return page.evaluate( async ( { timeoutMs, quietMs } ) => {
		const waiting = () => document.querySelector( '[data-hook="comments-section-placeholder"], section > div > [data-hook="tpa-components-provider"]:empty' );
		const slot = waiting();
		if ( ! slot ) return 'none';
		slot.scrollIntoView( { block: 'center', behavior: 'instant' } );
		const end = performance.now() + timeoutMs;
		let markup = '';
		let since = performance.now();
		while ( performance.now() < end ) {
			const current = document.querySelector( '[data-hook="tpa-components-provider"] > [data-hook~="wc-root"]' )?.outerHTML ?? '';
			if ( current !== markup ) {
				markup = current;
				since = performance.now();
			} else if ( markup && performance.now() - since >= quietMs ) return 'mounted';
			await new Promise( ( resolve ) => setTimeout( resolve, 50 ) );
		}
		return markup ? 'mounted' : 'pending';
	}, { timeoutMs, quietMs: COMMENTS_QUIET_MS } );
}
