/**
 * A row that scrolls sideways may not rest at its origin: a source script can
 * open a menu on the current page's item. Frozen HTML holds no scroll offset, so
 * its offline replay shows such a row at the origin, where no visitor saw it.
 *
 * Runs in the replayed page. The frozen observation proves the offset: when every
 * text of a row it recorded on the same line sits the same distance further
 * along, the row was scrolled by that distance. A row whose texts disagree, or
 * that cannot scroll that far, stays put.
 */
export function restoreObservedScrollOffsets( observed: ReadonlyArray<{ key: string; left?: number; top?: number }> | undefined ): void {
	const observedAt = new Map<string, Array<{ left: number; top: number }>>();
	for ( const { key, left, top } of observed ?? [] ) if ( left !== undefined && top !== undefined ) observedAt.set( key, [ ...observedAt.get( key ) ?? [], { left, top } ] );
	for ( const scroller of document.querySelectorAll( 'body *' ) ) {
		if ( scroller.scrollWidth <= scroller.clientWidth + 1 || ! /^(auto|scroll|hidden)$/.test( getComputedStyle( scroller ).overflowX ) ) continue;
		const distances: number[] = [];
		const texts = document.createTreeWalker( scroller, NodeFilter.SHOW_TEXT );
		for ( let node = texts.nextNode(); node; node = texts.nextNode() ) {
			const key = node.textContent!.replace( /\s+/g, ' ' ).trim();
			if ( ! key ) continue;
			const range = document.createRange();
			range.selectNodeContents( node );
			const box = range.getBoundingClientRect();
			const matches = ( observedAt.get( key ) ?? [] ).filter( text => Math.abs( text.top - box.top ) <= 2 );
			if ( box.width && matches.length === 1 ) distances.push( box.left - matches[ 0 ]!.left );
		}
		const distance = distances[ 0 ];
		if ( distances.length < 2 || distance === undefined || Math.abs( distance ) <= 1 || distances.some( other => Math.abs( other - distance ) > 1 ) ) continue;
		const before = scroller.scrollLeft;
		scroller.scrollTo( { left: before + distance, behavior: 'instant' } );
		if ( Math.abs( scroller.scrollLeft - before - distance ) > 1 ) scroller.scrollTo( { left: before, behavior: 'instant' } );
	}
}
