import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { nodePageHelpers } from './browser-kit/page-helpers.js';

/**
 * Capture's positional address (`tag:nth-of-type(n) > …`, or the compact form
 * that indexes only repeated tags) for an element of a parsed (domhandler)
 * document. It is the in-page `selectorPath`, run in Node: parsed elements
 * provide the DOM members that walk reads. Tags keep their parsed spelling, and
 * an element without a parent element is the first of its type.
 */
export function positionalSelectorPath(
	element: Element,
	options: { stop?: Element | null; prefix?: string; index?: 'always' | 'if-repeated'; unindexedTags?: readonly string[] } = {}
): string {
	return nodePageHelpers.selectorPath( element as unknown as globalThis.Element, {
		...options,
		stop: options.stop as unknown as globalThis.Element | null | undefined,
		tag: 'tagName',
		detachedIndex: 1,
	} );
}

const isElementNode = ( node: AnyNode ): node is Element => node.type === 'tag' || node.type === 'script' || node.type === 'style';

/**
 * The first element in document order matching a `name:nth-of-type(n) > …`
 * chain, as `querySelector` resolves it, from a per-document position index
 * rather than a whole-document selector scan per lookup. Any other selector
 * falls back to `$( selector )`.
 */
export function positionalChainResolver( $: CheerioAPI ): ( selector: string ) => AnyNode | undefined {
	const byStep = new Map< string, Element[] >();
	const position = new Map< Element, number >();
	const keyOf = ( name: string, nth: number ) => `${ name }\0${ nth }`;
	const visit = ( parent: AnyNode ) => {
		if ( ! ( 'children' in parent ) ) return;
		const counts = new Map< string, number >();
		for ( const child of parent.children ) {
			if ( ! isElementNode( child ) ) continue;
			const nth = ( counts.get( child.name ) ?? 0 ) + 1;
			counts.set( child.name, nth );
			position.set( child, nth );
			const key = keyOf( child.name, nth );
			const list = byStep.get( key ) ?? [];
			list.push( child );
			byStep.set( key, list );
			visit( child );
		}
	};
	visit( $.root()[ 0 ] as AnyNode );
	return selector => {
		const steps = selector.split( ' > ' ).map( part => /^([^:\s>]+):nth-of-type\((\d+)\)$/.exec( part ) );
		if ( ! steps.length || steps.some( step => ! step ) ) return $( selector )[ 0 ];
		const chain = ( steps as RegExpExecArray[] ).map( step => ( { name: step[ 1 ]!.toLowerCase(), nth: Number( step[ 2 ] ) } ) );
		const last = chain[ chain.length - 1 ]!;
		candidates: for ( const candidate of byStep.get( keyOf( last.name, last.nth ) ) ?? [] ) {
			let current: Element = candidate;
			for ( let i = chain.length - 2; i >= 0; i-- ) {
				const parent = current.parent;
				if ( ! parent || ! isElementNode( parent ) || parent.name !== chain[ i ]!.name || position.get( parent ) !== chain[ i ]!.nth ) continue candidates;
				current = parent;
			}
			return candidate;
		}
		return undefined;
	};
}
