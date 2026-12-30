import { load } from 'cheerio';

// A quick action without a destination is wired by Wix's viewer. Remove its
// list item, not just the control: the other actions should reflow around it.
const CHAT_ACTION = '[data-quick-action="action"][data-aid="chat"]:not([href])';
export const WIX_CHAT_QUICK_ACTIONS = `li:has(> ${ CHAT_ACTION }), ${ CHAT_ACTION }:not(li > *)`;

// The floating Chat app is mounted in the pinned layer, separate from the
// quick-action bar. Its frame is known by the app's server; the viewer's own
// title for it covers a frame that has no address yet.
const CHAT_FRAMES = [
	'iframe[src^="https://engage.wixapps.net/chat-widget-server/"]',
	'iframe[src^="https://www.wix.com/_partials/wix-chat-widget/"]',
	'iframe[title="Wix Chat"]',
].join( ', ' );
export const WIX_CHAT_LAUNCHER_LAYER = `#pinnedBottomRight > [id$="-pinned-layer"]:has(${ CHAT_FRAMES })`;

/** Fallback for server HTML and snapshots taken before live source cleanup. */
export function withoutWixChatControls( html: string ): string {
	if ( ! html.includes( 'data-quick-action' ) && ! html.includes( 'pinnedBottomRight' ) ) return html;
	const $ = load( html, { sourceCodeLocationInfo: true }, /^\s*(?:<!doctype\s|<html[\s>])/i.test( html ) );
	const selector = `${ WIX_CHAT_QUICK_ACTIONS }, ${ WIX_CHAT_LAUNCHER_LAYER }`;
	for ( const element of $( selector ).toArray().reverse() ) {
		// When one removal contains another, only splice the outer range.
		if ( $( element ).parents( selector ).length ) continue;
		const location = element.sourceCodeLocation;
		if ( location ) html = html.slice( 0, location.startOffset ) + html.slice( location.endOffset );
	}
	return html;
}
