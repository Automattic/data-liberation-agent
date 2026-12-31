import type { Page } from 'playwright';
import { withTimeout } from '../concurrency.js';

const FRAME_FOCUS_TIMEOUT_MS = 1_000;

/**
 * Drop the focus a page's script set while it loaded, such as a heading focused
 * for screen readers after a client-side route change. The browser draws a ring
 * around it, and a captured document cannot carry focus, so the ring would be a
 * difference no copy can close. An `autofocus` element keeps its focus: that
 * attribute is captured, so the copy focuses it too. An embedded page can focus
 * its own heading: this page then only sees the frame focused, so every frame is
 * asked. One that is navigating or gone paints no ring worth waiting for.
 */
export async function releaseScriptedFocus( page: Page ): Promise<void> {
	const release = () => {
		const focused = document.activeElement;
		if ( focused instanceof HTMLElement && focused.matches( ':focus-visible' ) && ! focused.hasAttribute( 'autofocus' ) ) focused.blur();
	};
	await Promise.all( [
		// Through the page, whose probes survive a site that replaces built-ins.
		page.evaluate( release ),
		...page.frames().filter( frame => frame !== page.mainFrame() )
			.map( frame => withTimeout( frame.evaluate( release ), FRAME_FOCUS_TIMEOUT_MS, 'frame focus' ).catch( () => {} ) ),
	] );
}
