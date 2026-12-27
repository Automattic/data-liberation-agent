import type { Page } from 'playwright';

/**
 * Drop the focus a page's script set while it loaded, such as a heading focused
 * for screen readers after a client-side route change. The browser draws a ring
 * around it, and a captured document cannot carry focus, so the ring would be a
 * difference no copy can close. An `autofocus` element keeps its focus: that
 * attribute is captured, so the copy focuses it too.
 */
export async function releaseScriptedFocus( page: Page ): Promise<void> {
	await page.evaluate( () => {
		const focused = document.activeElement;
		if ( focused instanceof HTMLElement && focused.matches( ':focus-visible' ) && ! focused.hasAttribute( 'autofocus' ) ) focused.blur();
	} );
}
