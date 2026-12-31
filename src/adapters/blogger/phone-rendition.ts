import type * as cheerio from 'cheerio';
import type { Page } from 'playwright';

/**
 * Blogger serves phones the `?m=1` rendition of a route: the same template,
 * whose every link back into the blog carries `m=1` so a reader stays in the
 * phone rendition. A copy selects the phone layout by width instead, so the
 * marker names no page of its own; left in place, every shared link differs
 * from its desktop counterpart and the pair never reconciles into one tree.
 */
const PHONE_RENDITION = 'm=1';
/** Blogger writes its own-blog URLs into navigation and share targets. */
const LINK_ATTRIBUTES = [ 'href', 'data-url' ] as const;

/** `value` without the phone-rendition marker when it names a page of `origin`, else unchanged. */
export function withoutPhoneRendition( value: string, origin: string ): string {
	const sameOrigin = value.startsWith( `${ origin }/` ) || value.startsWith( `${ origin }?` ) || ( value.startsWith( '/' ) && ! value.startsWith( '//' ) );
	if ( ! sameOrigin ) return value;
	const hash = value.indexOf( '#' );
	const head = hash < 0 ? value : value.slice( 0, hash );
	const query = head.indexOf( '?' );
	if ( query < 0 ) return value;
	// Textual removal keeps every other parameter exactly as the desktop document spells it.
	const params = head.slice( query + 1 ).split( '&' );
	const kept = params.filter( param => param !== PHONE_RENDITION );
	if ( kept.length === params.length ) return value;
	return `${ head.slice( 0, query ) }${ kept.length ? `?${ kept.join( '&' ) }` : '' }${ hash < 0 ? '' : value.slice( hash ) }`;
}

function isPhoneRendition( url: string ): boolean {
	try {
		return new URL( url ).searchParams.get( 'm' ) === '1';
	} catch {
		return false;
	}
}

/** Remove the marker from a phone-rendition document acquired over HTTP. */
export function dropPhoneRenditionLinks( $: cheerio.CheerioAPI, documentUrl: string ): void {
	if ( ! isPhoneRendition( documentUrl ) ) return;
	const origin = new URL( documentUrl ).origin;
	for ( const attribute of LINK_ATTRIBUTES ) {
		$( `[${ attribute }]` ).each( ( _index, element ) => {
			const value = $( element ).attr( attribute )!;
			const stripped = withoutPhoneRendition( value, origin );
			if ( stripped !== value ) $( element ).attr( attribute, stripped );
		} );
	}
}

/** Remove the marker from the live phone-rendition document before it is serialized. */
export async function dropLivePhoneRenditionLinks( page: Page ): Promise<void> {
	if ( ! isPhoneRendition( page.url() ) ) return;
	const origin = new URL( page.url() ).origin;
	const values = await page.evaluate( attributes => Array.from( new Set( attributes.flatMap( attribute =>
		Array.from( document.querySelectorAll( `[${ attribute }]` ), element => element.getAttribute( attribute )! ) ) ) ), [ ...LINK_ATTRIBUTES ] );
	const replacements = values.flatMap( value => {
		const stripped = withoutPhoneRendition( value, origin );
		return stripped === value ? [] : [ [ value, stripped ] as [ string, string ] ];
	} );
	if ( ! replacements.length ) return;
	await page.evaluate( ( { attributes, replacements } ) => {
		const strippedOf = new Map( replacements );
		for ( const attribute of attributes ) {
			for ( const element of Array.from( document.querySelectorAll( `[${ attribute }]` ) ) ) {
				const stripped = strippedOf.get( element.getAttribute( attribute )! );
				if ( stripped !== undefined ) element.setAttribute( attribute, stripped );
			}
		}
	}, { attributes: [ ...LINK_ATTRIBUTES ], replacements } );
}
