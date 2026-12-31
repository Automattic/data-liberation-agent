/**
 * Building the video players of a Wix page before it is read.
 */
import type { Page } from 'playwright';

/** A player's box. The number in its class names is generated. */
const PLAYER_SELECTOR = '[class*="VideoPlayer"][class*="__root"]';

/** Bound for a page to build its next player. The live runtime takes 1 to 3 seconds. */
const PLAYER_MOUNT_TIMEOUT_MS = 12_000;

/** How long each visit leaves a box on screen for the runtime to notice it. */
const PLAYER_VISIT_MS = 500;

/**
 * Bring each video player that is not built yet on screen, and wait for it.
 *
 * The server renders a player as an empty box. After hydration its runtime
 * builds the player the first time that box is on screen, and keeps it from
 * then on. Capture scrolls through the page before it waits for hydration, so
 * on a page that hydrates after that scroll the boxes stay empty: the saved
 * page has no poster, no play button and no video, and the video file is never
 * downloaded.
 *
 * A player is built when it holds a `<video>` or the frame of a video service,
 * and the images of its cover have loaded or failed. Boxes are visited in turn,
 * so one that never builds holds up no other. A box that scrolling the window
 * does not bring on screen is left as it is: a visitor does not see it either.
 *
 * The window's scroll position is the caller's to restore.
 * @returns `none` when no player was waiting, `pending` when the bound ended the wait.
 */
export async function mountWixVideoPlayers( page: Page, timeoutMs = PLAYER_MOUNT_TIMEOUT_MS ): Promise< 'none' | 'visited' | 'pending' > {
	return page.evaluate( async ( { selector, timeoutMs, visitMs } ) => {
		const wait = ( ms: number ) => new Promise( resolve => setTimeout( resolve, ms ) );
		// The runtime may replace a box when it builds the player, but keeps its id.
		const current = ( box: Element ) => box.id ? document.getElementById( box.id ) : box.isConnected ? box : null;
		const built = ( box: Element ) => {
			const root = current( box );
			if ( ! root ) return true;
			// Before its file or frame a player holds a stand-in, and a cover image has no address yet.
			return root.querySelector( 'video, iframe' ) !== null && [ ...root.querySelectorAll( 'img' ) ].every( image => image.currentSrc !== '' && image.complete );
		};
		const onScreen = ( box: Element ) => new Promise< boolean >( resolve => {
			const observer = new IntersectionObserver( ( [ entry ] ) => {
				observer.disconnect();
				resolve( entry!.isIntersecting );
			} );
			observer.observe( box );
		} );
		let waiting = [ ...document.querySelectorAll( selector ) ].filter( box =>
			( ! box.childElementCount || box.querySelector( '[data-player-name]' ) ) && box.getClientRects().length > 0 && ! built( box ) );
		if ( ! waiting.length ) return 'none';

		let end = performance.now() + timeoutMs;
		while ( waiting.length ) {
			for ( const box of waiting ) {
				const root = current( box );
				if ( ! root || built( box ) ) continue;
				// The window only: `scrollIntoView` would also move a slideshow the box is parked in.
				const { top, height } = root.getBoundingClientRect();
				window.scrollTo( { left: scrollX, top: scrollY + top - ( innerHeight - height ) / 2, behavior: 'instant' } );
				if ( ! root.childElementCount && ! await onScreen( root ) && root.isConnected ) {
					waiting = waiting.filter( other => other !== box );
					continue;
				}
				const left = performance.now() + visitMs;
				while ( ! built( box ) && performance.now() < Math.min( left, end ) ) await wait( 50 );
			}
			const left = waiting.filter( box => ! built( box ) );
			if ( left.length < waiting.length ) end = performance.now() + timeoutMs;
			else if ( left.length && performance.now() >= end ) return 'pending';
			waiting = left;
		}
		return 'visited';
	}, { selector: PLAYER_SELECTOR, timeoutMs, visitMs: PLAYER_VISIT_MS } );
}
