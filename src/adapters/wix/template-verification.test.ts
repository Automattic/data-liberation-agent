import { describe, expect, it } from 'vitest';
import { compareDerivedWithCapture, deriveMemberDocument } from '../../lib/template-grouping/transplant.js';
import { capture } from './capture.js';
import { wixAdapter } from './index.js';

// Reduced from two eddlaplace.com blog-post captures of one template (#2355).
const MENU_HINT = '<div id="comp-j9dykypfnavContainer-hiddenA11ySubMenuIndication" style="display: none">Use tab to navigate through the menu items.</div>';
const PLACEHOLDER = '<div data-hook="comments-section-placeholder"></div>';
const HYDRATED_COMMENTS = '<div><section class="prZ8Wc"><div class="bJvaPf"><div data-hook="tpa-components-provider">' +
	'<section data-hook="wc-root" class="wc-comments-root"><h2>Commentaires</h2><button>Rédigez un commentaire...</button></section>' +
	'</div></div></section></div>';
const page = ( { title, body, likes = '', comments = PLACEHOLDER, hint = MENU_HINT, bodyClass = '' }: { title: string; body: string; likes?: string; comments?: string; hint?: string; bodyClass?: string } ) =>
	`<html><head><title>${ title }</title></head><body class="${ bodyClass }"><header id="SITE_HEADER"><nav><ul><li>` +
	'<a data-testid="linkElement" data-anchor="dataItem-jhhgm33n" href="/je-veux-soutenir#dataItem-jhhgm33n">Mensuel</a>' +
	`</li></ul>${ hint }</nav></header><main id="content-wrapper"><div data-hook="post-page"><div class="HcBlwg">` +
	`<div class="zp8IQu"><h1>${ title }</h1><p>${ body }</p></div>` +
	`<div class="zp8IQu zp8s_J"><footer data-hook="post-footer"><div data-hook="post-main-actions__stats">${ likes }</div></footer></div>` +
	`${ comments }</div></div></main></body></html>`;

const representative = { title: 'Le carnaval du Nord', body: 'Les enfants ont défilé.' };
const member = { title: 'Philanthropie : tous solidaires', body: 'Une journée de partage.' };
const baseUrl = 'https://www.eddlaplace.com/post/le-carnaval-du-nord';
// Capture applies the adapter canonicalization to every serialized document.
const captured = ( html: string ) => capture.canonicalizeHtml!( html );

describe( 'Wix blog-post template verification', () => {
	it.each( [
		[ 'the comments widget hydrated in one capture only', { comments: HYDRATED_COMMENTS }, {}, true ],
		[ 'the menu screen-reader hint rendered again in one capture only', { hint: '' }, {}, true ],
		[ 'per-post like counts in the engagement island', { likes: '1 j’aime.' }, { likes: '3 j’aime.' }, true ],
		[ 'the focus manager\'s body class', { bodyClass: 'no-outline' }, {}, true ],
		[ 'all runtime states at once', { comments: HYDRATED_COMMENTS, hint: '', likes: '1 j’aime.', bodyClass: 'no-outline' }, { likes: '3 j’aime.' }, true ],
		[ 'member content its capture does not carry', {}, { body: 'Une journée de partage, modifiée.' }, false ],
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
