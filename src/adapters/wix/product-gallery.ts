/**
 * Showing every product of a Wix Stores gallery before a page is read.
 */
import type { Page } from 'playwright';

/** The box around one product. Its class names are generated, so only its place is stable. */
const GALLERY_CARD_SELECTOR = '[data-hook="product-list-grid-item"] > :first-child';

/** Bound for the gallery to hydrate once the page around it has. */
const GALLERY_HYDRATION_TIMEOUT_MS = 8_000;

/** How long a hydrated gallery gets to hide the products its observer reports off screen. */
const GALLERY_OBSERVER_MS = 500;

/** Bound for showing the hidden products and for their fade (1.2 s live) to end. */
const GALLERY_REVEAL_TIMEOUT_MS = 10_000;

/**
 * Show the products a gallery's runtime hid, and wait for them to fade in.
 *
 * The server renders every product visible. On hydration the gallery hides each
 * one that is off screen, and shows it for good the first time it is on screen.
 * Capture scrolls through the page before it waits for hydration, so a gallery
 * that hydrates after that scroll stays hidden: waiting at the top of the page
 * never shows it, and the saved page loses the products' names and prices.
 *
 * The window's scroll position is the caller's to restore.
 * @returns `none` when nothing was hidden, `pending` when a bound ended the wait.
 */
export async function revealWixGalleryProducts( page: Page, hydrationMs = GALLERY_HYDRATION_TIMEOUT_MS, revealMs = GALLERY_REVEAL_TIMEOUT_MS ): Promise< 'none' | 'shown' | 'pending' > {
	return page.evaluate( async ( { selector, hydrationMs, observerMs, revealMs } ) => {
		const wait = ( ms: number ) => new Promise( resolve => setTimeout( resolve, ms ) );
		const owned = ( node: Element | null, key: string ) => !! node && Object.keys( node ).some( name => name.startsWith( key ) );
		const cards = () => [ ...document.querySelectorAll< HTMLElement >( selector ) ].filter( card => card.getClientRects().length > 0 );
		const opacity = ( card: Element ) => Number( getComputedStyle( card ).opacity );
		const hidden = () => cards().filter( card => opacity( card ) < 1 );
		if ( ! cards().length ) return 'none';

		// A page React does not run keeps its products as the server rendered them.
		if ( owned( document.querySelector( '#SITE_CONTAINER' ), '__reactContainer$' ) ) {
			const end = performance.now() + hydrationMs;
			while ( cards().some( card => ! owned( card, '__reactFiber$' ) ) ) {
				if ( performance.now() >= end ) return 'pending';
				await wait( 50 );
			}
		}
		const observed = performance.now() + observerMs;
		while ( ! hidden().length && performance.now() < observed ) await wait( 50 );
		if ( ! hidden().length ) return 'none';

		const end = performance.now() + revealMs;
		const last = new Map< Element, number >();
		while ( performance.now() < end ) {
			const left = hidden();
			if ( ! left.length ) return 'shown';
			// A product already fading in needs only time; bring the next one on screen.
			const waiting = left.find( card => ! ( opacity( card ) > ( last.get( card ) ?? 1 ) ) );
			for ( const card of left ) last.set( card, opacity( card ) );
			waiting?.scrollIntoView( { block: 'center', behavior: 'instant' } );
			await wait( 100 );
		}
		return 'pending';
	}, { selector: GALLERY_CARD_SELECTOR, hydrationMs, observerMs: GALLERY_OBSERVER_MS, revealMs } );
}
