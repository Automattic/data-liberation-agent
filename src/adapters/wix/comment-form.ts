import * as cheerio from 'cheerio';

const COMMENT_FORM = 'data-blocks-engine-capture-comment-form';
const BLOG_COMMENTS = '[data-hook~="post-page"] [data-hook~="wc-root"]';
const BOX = '[data-hook~="comment-box"]';
const PLACEHOLDER = '[data-hook~="comment-box-placeholder"]';
const UNAVAILABLE = '[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"],:disabled';
const ENTRY = 'button,[role="button"],[role="textbox"],textarea,input[type="text"],input:not([type]),[contenteditable="true"]';

/** Name the resting top-level composer, not the surrounding comments widget or a reply box. */
export function annotateWixCommentForm( html: string ): string {
	if ( ! html.includes( 'comment-box-placeholder' ) || ! html.includes( 'wc-root' ) ) return html;
	const $ = cheerio.load( html, {}, /^\s*(?:<!doctype\s|<html[\s>])/i.test( html ) );
	let changed = false;
	$( `${ BLOG_COMMENTS } ${ PLACEHOLDER }` ).each( ( _, element ) => {
		const placeholder = $( element );
		if ( placeholder.closest( '[data-hook~="top-level-comment-list"]' ).length ) return;
		if ( ! placeholder.find( ENTRY ).addBack( ENTRY ).toArray().some( control => ! $( control ).closest( UNAVAILABLE ).length ) ) return;
		const wrappers = placeholder.parentsUntil( '[data-hook~="wc-root"]', BOX );
		const composer = wrappers.length ? wrappers.last() : placeholder;
		if ( composer.attr( COMMENT_FORM ) === 'true' ) return;
		composer.attr( COMMENT_FORM, 'true' );
		changed = true;
	} );
	return changed ? $.html() : html;
}
