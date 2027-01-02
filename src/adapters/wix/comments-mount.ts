/**
 * Mounting the Wix Blog comments widget before a post is captured.
 */
import type { Page } from 'playwright';

/** Bound for {@link mountWixComments}. The live widget takes 2 to 7 seconds. */
const COMMENTS_MOUNT_TIMEOUT_MS = 12_000;

/** How long the mounted widget must stay unchanged to count as rendered. */
const COMMENTS_QUIET_MS = 500;

/** Bound for {@link wixBlogStatsLoaded}. */
const BLOG_STATS_TIMEOUT_MS = 5_000;

/** Wait for the like counts and buttons that Wix Blog shows a grey bar for until they load. */
export async function wixBlogStatsLoaded( page: Page, timeoutMs = BLOG_STATS_TIMEOUT_MS ): Promise< boolean > {
	return page.evaluate( async ( timeoutMs ) => {
		const end = performance.now() + timeoutMs;
		const loading = () => document.querySelector( '[data-hook="skeleton-loader"]' ) !== null;
		while ( loading() && performance.now() < end ) await new Promise( ( resolve ) => setTimeout( resolve, 50 ) );
		return ! loading();
	}, timeoutMs );
}

/**
 * Show the comments slot to Wix's runtime and wait for the widget.
 *
 * The runtime mounts the widget only while its slot is on screen. A fast
 * scroll-through on a busy machine can pass the slot before that happens, and
 * the page would then be stored with an empty slot. The slot goes through two
 * states before the widget: the server's placeholder, then an empty provider.
 * The widget root can already be present and stable while its comment list
 * and composer are still loading. Keep waiting while the list loader is present.
 *
 * The window's scroll position is the caller's to restore.
 * @returns `none` without a waiting slot or list loader, `pending` if still loading at the bound.
 */
export async function mountWixComments( page: Page, timeoutMs = COMMENTS_MOUNT_TIMEOUT_MS ): Promise< 'none' | 'mounted' | 'pending' > {
	return page.evaluate( async ( { timeoutMs, quietMs } ) => {
		const widget = () => document.querySelector( '[data-hook="tpa-components-provider"] > [data-hook~="wc-root"]' );
		const listLoading = ( root: Element ) => root.querySelector( '[data-hook~="list-loading"]' ) !== null;
		const root = widget();
		const slot = root && listLoading( root ) ? root : document.querySelector( '[data-hook="comments-section-placeholder"], section > div > [data-hook="tpa-components-provider"]:empty' );
		if ( ! slot ) return 'none';
		slot.scrollIntoView( { block: 'center', behavior: 'instant' } );
		const end = performance.now() + timeoutMs;
		let markup = '';
		let since = performance.now();
		while ( performance.now() < end ) {
			const root = widget();
			const current = root && ! listLoading( root ) ? root.outerHTML : '';
			if ( current !== markup ) {
				markup = current;
				since = performance.now();
			} else if ( markup && performance.now() - since >= quietMs ) return 'mounted';
			await new Promise( ( resolve ) => setTimeout( resolve, 50 ) );
		}
		const finalRoot = widget();
		return finalRoot && ! listLoading( finalRoot ) ? 'mounted' : 'pending';
	}, { timeoutMs, quietMs: COMMENTS_QUIET_MS } );
}
