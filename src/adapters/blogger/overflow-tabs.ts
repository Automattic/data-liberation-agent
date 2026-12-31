import type { Page } from 'playwright';

/** Blogger's sticky header can rerun its tab overflow handler during lazy-load scrolling.
 * Remember the real tab rows before the first scroll handler can change them. */
export function rememberLoadedTabs(): void {
	addEventListener( 'scroll', function remember() {
		const tabs = Array.from( document.querySelectorAll( '.overflowable-contents ul.tabs, .overflow-popup ul.tabs' ), row => ( {
			row,
			children: Array.from( row.children ).filter( ( node ): node is HTMLElement => node instanceof HTMLElement ).map( node => ( {
				node, display: node.style.display, hidden: node.getAttribute( 'aria-hidden' ),
			} ) ),
		} ) );
		if ( !tabs.length ) return;
		removeEventListener( 'scroll', remember, true );
		const { innerWidth: width, innerHeight: height } = window;
		( window as Window & { __dlaRestoreBloggerTabs?: () => void } ).__dlaRestoreBloggerTabs = () => {
			if ( innerWidth !== width || innerHeight !== height ) return;
			for ( const { row, children } of tabs ) {
				if ( !row.isConnected || children.some( ( { node } ) => node.parentElement !== row ) ) continue;
				for ( const [ index, { node, display, hidden } ] of children.entries() ) {
					if ( node !== row.children[ index ] ) row.insertBefore( node, row.children[ index ] ?? null );
					if ( node.style.display !== display ) node.style.display = display;
					if ( hidden === null ) node.removeAttribute( 'aria-hidden' );
					else node.setAttribute( 'aria-hidden', hidden );
				}
			}
		};
	}, true );
}

export async function restoreLoadedTabs( page: Page ): Promise<void> {
	await page.evaluate( () => ( window as Window & { __dlaRestoreBloggerTabs?: () => void } ).__dlaRestoreBloggerTabs?.() );
}
