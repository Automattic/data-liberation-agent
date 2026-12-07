/**
 * Captured image sources kept behind an adapter's better replacement.
 *
 * An adapter can name a source for an image that capture still has to
 * acquire, because the one the page served is not enough to reproduce it at
 * every width (Wix's whole-frame `fill` rendition, `frameWixFillRenditions`).
 * That replacement is a separate request, so it can fail, be throttled, come
 * back empty or arrive after the deadline. The serialized `<img>` keeps the
 * source it was captured with in {@link FALLBACK_SRC_ATTRIBUTE}:
 *
 * - asset acquisition (`collectAssets`) fetches and verifies it like any other
 *   image source, as an asset of its own;
 * - export ({@link resolveFallbackSources}) ships the replacement when its
 *   bytes were verified and the captured source otherwise, and always drops
 *   the attribute, so the portable copy names exactly one source.
 *
 * Without the fallback an unacquired replacement left the image to whatever
 * other rendition of the same media family export found, a crop of another
 * aspect at another place on the site (#2488).
 */
export const FALLBACK_SRC_ATTRIBUTE = 'data-blocks-engine-capture-fallback-src';

const IMAGE_WITH_FALLBACK = new RegExp( `<img\\b[^>]*\\s${ FALLBACK_SRC_ATTRIBUTE }="[^"]*"[^>]*>`, 'gi' );

const decodeAttribute = ( value: string ) => value.replace( /&(quot|amp|lt|gt|#39|apos);/g, ( _entity, name: string ) =>
	( { quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'", apos: "'" } as Record< string, string > )[ name ]! );

const encodeAttribute = ( value: string ) => value.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' ).replace( /</g, '&lt;' );

const attributeOf = ( tag: string, name: string ): string | null => {
	const match = new RegExp( `\\s${ name }="([^"]*)"` ).exec( tag );
	return match ? decodeAttribute( match[ 1 ]! ) : null;
};

/**
 * Settle every image carrying {@link FALLBACK_SRC_ATTRIBUTE} in a serialized
 * document: keep `src` when `acquired` holds for its absolute URL, otherwise
 * restore the captured source. The attribute is removed either way.
 */
export function resolveFallbackSources( html: string, pageUrl: string, acquired: ( url: string ) => boolean ): string {
	if ( ! html.includes( FALLBACK_SRC_ATTRIBUTE ) ) return html;
	return html.replace( IMAGE_WITH_FALLBACK, tag => {
		const fallback = attributeOf( tag, FALLBACK_SRC_ATTRIBUTE );
		const withoutFallback = tag.replace( new RegExp( `\\s${ FALLBACK_SRC_ATTRIBUTE }="[^"]*"` ), '' );
		const src = attributeOf( tag, 'src' );
		let absolute: string | undefined;
		try { absolute = src ? new URL( src, pageUrl ).href : undefined; } catch { absolute = undefined; }
		if ( ! fallback || ( absolute && acquired( absolute ) ) ) return withoutFallback;
		return /\ssrc="[^"]*"/.test( withoutFallback )
			? withoutFallback.replace( /(\ssrc=")[^"]*(")/, ( _whole, open: string, close: string ) => `${ open }${ encodeAttribute( fallback ) }${ close }` )
			: withoutFallback.replace( /^<img\b/i, match => `${ match } src="${ encodeAttribute( fallback ) }"` );
	} );
}
