import { describe, expect, it } from 'vitest';
import { compareDerivedWithCapture, deriveMemberDocument } from '../../lib/template-grouping/transplant.js';
import { capture } from './capture.js';
import { wixAdapter } from './index.js';

const MENU_HINT = '<div id="menu-hiddenA11ySubMenuIndication" style="display: none">Use tab to navigate through the menu items.</div>';
const PLACEHOLDER = '<div data-hook="comments-section-placeholder"></div>';
const HYDRATED_COMMENTS = '<div><section class="prZ8Wc"><div class="bJvaPf"><div data-hook="tpa-components-provider">' +
	'<section data-hook="wc-root" class="wc-comments-root"><h2>Comments</h2><button>Write a comment</button></section>' +
	'</div></div></section></div>';
const page = ( { title, body, likes = '', comments = PLACEHOLDER, hint = MENU_HINT, bodyClass = '' }: { title: string; body: string; likes?: string; comments?: string; hint?: string; bodyClass?: string } ) =>
	`<html><head><title>${ title }</title></head><body class="${ bodyClass }"><header id="SITE_HEADER"><nav><ul><li>` +
	'<a data-testid="linkElement" data-anchor="dataItem-sample" href="/archive#dataItem-sample">Archive</a>' +
	`</li></ul>${ hint }</nav></header><main id="content-wrapper"><div data-hook="post-page"><div class="HcBlwg">` +
	`<div class="zp8IQu"><h1>${ title }</h1><p>${ body }</p></div>` +
	`<div class="zp8IQu zp8s_J"><footer data-hook="post-footer"><div data-hook="post-main-actions__stats">${ likes }</div></footer></div>` +
	`${ comments }</div></div></main></body></html>`;

const representative = { title: 'Growing basil', body: 'Choose a sunny spot.' };
const member = { title: 'Growing mint', body: 'Start with a small pot.' };
const baseUrl = 'https://example.test/post/basil';
// Capture applies the adapter canonicalization to every serialized document.
const captured = ( html: string ) => capture.canonicalizeHtml!( html );

describe( 'Wix blog-post template verification', () => {
	it.each( [
		[ 'the comments widget hydrated in one capture only', { comments: HYDRATED_COMMENTS }, {}, true ],
		[ 'the menu screen-reader hint rendered again in one capture only', { hint: '' }, {}, true ],
		[ 'per-post counters in the engagement island', { likes: '1 view' }, { likes: '3 views' }, true ],
		[ 'the focus manager\'s body class', { bodyClass: 'no-outline' }, {}, true ],
		[ 'all runtime states at once', { comments: HYDRATED_COMMENTS, hint: '', likes: '1 view', bodyClass: 'no-outline' }, { likes: '3 views' }, true ],
		[ 'member content its capture does not carry', {}, { body: 'Start with a large pot.' }, false ],
	] as const )( 'compares a derived member with its capture when they differ by %s', ( _case, repCapture, memberCapture, equal ) => {
		const repServerHtml = page( { ...representative, hint: MENU_HINT } );
		const memberServerHtml = page( { ...member, hint: MENU_HINT } );
		const derivation = deriveMemberDocument( {
			repServerHtml, memberServerHtml, baseUrl,
			repProcessedHtml: captured( page( { ...representative, ...repCapture } ) ),
			runtimeWidgetSelectors: capture.runtimeWidgetSelectors,
			canonicalizeHtml: html => capture.canonicalizeHtml!( html ),
		} );
		expect( derivation.ok ).toBe( true );
		if ( ! derivation.ok ) return;
		expect( compareDerivedWithCapture( {
			derivedHtml: derivation.html,
			realHtml: captured( page( { ...member, ...memberCapture } ) ),
			repServerHtml, memberServerHtml, baseUrl,
			runtimeWidgetSelectors: capture.runtimeWidgetSelectors,
			runtimeStateClasses: wixAdapter.runtimeStateClasses,
		} ).equal ).toBe( equal );
	} );
} );

const likeButton = '<button aria-label="Like" aria-describedby="reaction-like-button-example">' +
	'<span id="reaction-like-button-example" aria-live="polite">13 reactions</span>' +
	'<span data-hook="like-button-with-count__like-count"><span class="like-button-with-count__like-count">13</span>' +
	'<span data-hook="like-button"></span></span></button>';
const share = '<button data-hook="share">Share</button>';
const stats = `<div data-hook="post-stats"></div>${ likeButton }${ share }`;

describe( 'Wix blog like controls', () => {
	it( 'drops platform likes from captured and derived posts without losing share or post content', () => {
		const repServerHtml = page( representative );
		const memberServerHtml = page( member );
		const repCaptured = captured( page( { ...representative, likes: stats } ) );
		const derivation = deriveMemberDocument( {
			repServerHtml, memberServerHtml, baseUrl, repProcessedHtml: repCaptured,
			runtimeWidgetSelectors: capture.runtimeWidgetSelectors,
			canonicalizeHtml: html => capture.canonicalizeHtml!( html ),
		} );
		expect( derivation.ok ).toBe( true );
		if ( ! derivation.ok ) return;
		for ( const [ html, post ] of [ [ repCaptured, representative ], [ captured( page( { ...member, likes: stats } ) ), member ], [ derivation.html, member ] ] as const ) {
			expect( html ).not.toContain( 'like-button' );
			expect( html ).not.toContain( '13 reactions' );
			expect( html ).toContain( share );
			expect( html ).toContain( `<h1>${ post.title }</h1><p>${ post.body }</p>` );
		}
	} );
} );
