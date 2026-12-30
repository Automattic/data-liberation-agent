import { load } from 'cheerio';

// Wix Blog uses these hooks on the control or its icon/count wrapper, on both
// posts and cards. Match the button, not siblings owned by the same toolbar.
const LIKE_HOOK = '[data-hook="like-button"], [data-hook="like-button-with-count__like-count"]';
export const WIX_LIKE_CONTROLS = `button:is(${ LIKE_HOOK }), button:has(${ LIKE_HOOK })`;

/** Fallback for server HTML and snapshots taken before the live cleanup. */
export function withoutWixLikeControls( html: string ): string {
	if ( ! html.includes( 'like-button' ) ) return html;
	const $ = load( html, { sourceCodeLocationInfo: true }, /^\s*(?:<!doctype\s|<html[\s>])/i.test( html ) );
	const matches = $( WIX_LIKE_CONTROLS ).toArray().reverse();
	for ( const { sourceCodeLocation: location } of matches ) {
		if ( location ) html = html.slice( 0, location.startOffset ) + html.slice( location.endOffset );
	}
	return html;
}
