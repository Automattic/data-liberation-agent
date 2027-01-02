import type { Page } from 'playwright';

/** Read the settled page, ignoring form state but not surrounding page content. */
export function staticContentFacts( page: Page ): Promise< unknown[] > {
	return page.evaluate( () => {
		const normalize = ( text: string ) => text.replace( /\s+/g, ' ' ).trim();
		const visible = ( element: Element ) => element.checkVisibility( { opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true } );
		const labelValue = ( control: HTMLElement | null | undefined ): string[] => {
			if ( control instanceof HTMLSelectElement ) return [ ...control.selectedOptions ].flatMap( option => [ option.value, option.label ] ).map( normalize ).filter( Boolean );
			if ( control instanceof HTMLTextAreaElement || control instanceof HTMLInputElement && ! /^(submit|reset|button|image|hidden)$/.test( control.type ) ) return [ normalize( control.value ) ].filter( Boolean );
			return [];
		};
		const absolute = ( value: string ) => {
			try { return new URL( value, document.baseURI ).href; } catch { return value; }
		};
		const facts: unknown[] = [ document.title ];
		const visit = ( node: Node ) => {
			if ( node instanceof Text ) {
				const parent = node.parentElement;
				if ( ! parent || ! visible( parent ) && getComputedStyle( parent ).display !== 'contents' ) return;
				const range = document.createRange();
				range.selectNodeContents( node );
				if ( ! Array.from( range.getClientRects() ).some( rect => rect.width && rect.height ) ) return;
				let text = normalize( node.data );
				const values = labelValue( parent.closest( 'label' )?.control );
				if ( values.includes( text ) ) return;
				// A label like “Room: East” can echo the control's value while its
				// caption remains page content. Do not strip values elsewhere.
				const caption = /^(.*:\s*)(.+)$/.exec( text );
				if ( caption && values.includes( caption[ 2 ] ) ) text = caption[ 1 ].trimEnd();
				if ( text ) facts.push( [ 'text', text ] );
				return;
			}
			if ( ! ( node instanceof Element ) || node.matches( 'script,style,noscript,template,textarea,select' ) ) return;
			if ( visible( node ) ) {
				if ( node.matches( 'h1,h2,h3,h4,h5,h6,[role="heading"]' ) ) facts.push( [ 'heading', node.tagName, node.getAttribute( 'aria-level' ) ] );
				if ( node instanceof HTMLAnchorElement && node.hasAttribute( 'href' ) ) {
					const address = node.getAttribute( 'href' )!;
					facts.push( [ 'link', ! address || address.startsWith( '#' ) ? address : node.href ] );
				}
				if ( node instanceof HTMLImageElement ) facts.push( [ 'image', node.currentSrc || node.src, node.alt ] );
				if ( node instanceof HTMLInputElement && /^(submit|reset|button|image)$/.test( node.type ) ) facts.push( [ 'button', node.type, node.value, node.src ] );
				const background = getComputedStyle( node ).backgroundImage;
				if ( background !== 'none' ) facts.push( [ 'background', background ] );
				for ( const pseudo of [ '::before', '::after' ] ) {
					const style = getComputedStyle( node, pseudo );
					if ( ! [ 'none', 'normal', '\"\"' ].includes( style.content ) && style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0' ) facts.push( [ pseudo, style.content ] );
				}
				if ( node instanceof SVGSVGElement ) {
					facts.push( [ 'svg', node.outerHTML, [ ...node.querySelectorAll( 'image,use' ) ].map( element => absolute( element.getAttribute( 'href' ) ?? element.getAttribute( 'xlink:href' ) ?? '' ) ) ] );
					return;
				}
			}
			( node.shadowRoot ?? node ).childNodes.forEach( visit );
		};
		if ( document.body ) visit( document.body );
		return facts;
	} );
}
