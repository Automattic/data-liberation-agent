import { expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { renderedHtml } from '../../lib/captured-page-html.js';
import { emptyEngagementStats, ENGAGEMENT_STATS_ATTRIBUTE } from '../../lib/engagement-stats.js';
import { capture } from './capture.js';

const share = '<button id="share">Share</button><button id="copy">Copy link</button>';
const fixture = ( postLike: string, cardLike: string ) => `<!doctype html><style>
	.row { display: flex; gap: 8px; align-items: center }
	.reaction { width: 50px; height: 32px; margin-inline: 4px }
	@media (max-width: 600px) { .reaction { width: 38px } }
</style><main><article><footer data-hook="post-footer"><div class="row" data-hook="post-main-actions__stats">
	<div data-hook="post-stats" style="width: 160px">21 views · 2 comments</div>${ postLike }${ share }
</div></footer></article><article><div class="row">${ cardLike }<a id="article" href="/another-article">Read more</a></div></article></main>`;
const withLikes = fixture(
	'<button class="reaction" aria-label="Like article"><span data-hook="like-button"></span><span class="like-button-with-count__like-count">7</span></button>',
	'<button class="reaction" data-hook="like-button" aria-label="Like card"></button>',
);
const withoutLikes = fixture( '', '' );

it( 'omits post and card likes from snapshots without rewriting a page with no likes', () => {
	const canonicalize = capture.canonicalizeHtml!;
	expect( canonicalize( withoutLikes ) ).toBe( withoutLikes );
	expect( canonicalize( withLikes ) ).toBe( withoutLikes );
} );

it( 'keeps the other actions in place when clearing likes from the live desktop and phone documents', async ( { newPage } ) => {
	const page = await newPage();
	const positions = () => page.evaluate( () => [ '#share', '#copy', '#article' ].map( selector => {
		const { x, y } = document.querySelector( selector )!.getBoundingClientRect();
		return { x, y };
	} ) );
	for ( const width of [ 1440, 390 ] ) {
		await page.setViewportSize( { width, height: 900 } );
		await page.setContent( withLikes );
		const before = await positions();
		expect( await emptyEngagementStats( page, capture.engagementStats! ) ).toBe( 1 );
		expect( await page.locator( '[aria-label^="Like"]' ).count() ).toBe( 0 );
		expect( await page.locator( `div[${ ENGAGEMENT_STATS_ATTRIBUTE }="wix"]` ).textContent() ).toBe( '' );
		expect( await positions() ).toEqual( before );
		await page.setContent( renderedHtml( capture.canonicalizeHtml!( await page.content() ) ) );
		expect( await positions() ).toEqual( before );
	}
} );
