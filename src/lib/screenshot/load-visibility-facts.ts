import type { Page } from 'playwright';

export interface LoadVisibilityFact {
	path: string;
	id: string;
	classes: string[];
	hidden: boolean;
}

/** Read each content element's own display, not inherited concealment. */
export function readLoadVisibility( page: Page ): Promise<LoadVisibilityFact[]> {
	return page.evaluate( () => {
		const rows: LoadVisibilityFact[] = [];
		function visit( parent: Element, prefix: string ) {
			const counts = new Map<string, number>();
			for ( const child of parent.children ) {
				const tag = child.localName;
				const index = ( counts.get( tag ) ?? 0 ) + 1;
				counts.set( tag, index );
				if ( /^(script|style|template|noscript|svg|iframe)$/.test( tag ) || child.closest( 'header,nav,footer,dialog,[role="dialog"]' ) ) continue;
				const path = `${ prefix }>${ tag }:nth-of-type(${ index })`;
				if ( child instanceof HTMLElement && child.textContent?.trim() ) rows.push( { path, id: child.id, classes: [...child.classList].sort(), hidden: getComputedStyle( child ).display === 'none' } );
				visit( child, path );
			}
		}
		if ( document.body ) visit( document.body, 'body' );
		return rows;
	} );
}
