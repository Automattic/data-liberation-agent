import { load } from 'cheerio';

// Wix Profile Card's app definition, not an installation or member ID.
const PROFILE_CARD_APP = '14ce28f7-7eb0-3745-22f8-074b0e2401fb';
const AUTHOR_PROFILE = 'data-blocks-engine-capture-author-profile';

/** Only a probe hint: an authored page can have the same address shape. */
export function wixMemberProfileCandidate( url: URL ): boolean {
	return /\/profile\/[^/]+(?:\/|$)/.test( url.pathname );
}

/** The profile app resolves a viewed member on every tab of a generated profile. */
export function wixMemberProfileOmission( html: string, url: string ): { reason: string; relatedUrls: string[] } | undefined {
	if ( ! html.includes( PROFILE_CARD_APP ) ) return undefined;
	const $ = load( html );
	const warmup = $( 'script#wix-warmup-data[type="application/json"]' ).text();
	let member: { uid?: unknown; slug?: unknown } | undefined;
	try {
		member = JSON.parse( warmup ).appsWarmupData?.[ PROFILE_CARD_APP ]?.initialData?.viewedMember;
	} catch { return undefined; }
	if ( typeof member?.uid !== 'string' || ! member.uid ) return undefined;

	// The profile's tab links would otherwise disappear from discovery along
	// with the page. Offer its sibling views for independent confirmation.
	const source = new URL( url );
	const match = /^(.*\/profile\/([^/]+))(?:\/|$)/.exec( source.pathname );
	if ( ! match || typeof member.slug !== 'string' || decodeURIComponent( match[ 2 ]! ) !== member.slug ) return undefined;
	const namespace = `${ match[ 1 ] }/`;
	const relatedUrls = new Set< string >();
	for ( const element of $( 'a[href]' ).toArray() ) {
		const href = element.attribs.href;
		if ( ! href || ! URL.canParse( href, url ) ) continue;
		const target = new URL( href, url );
		if ( target.origin !== source.origin || ! target.pathname.startsWith( namespace ) ) continue;
		target.hash = '';
		relatedUrls.add( target.href );
	}
	return { reason: 'Wix Members generated profile', relatedUrls: [ ...relatedUrls ] };
}

/** Wix Blog renders the same profile-link hook on its name and avatar links. */
export function annotateWixAuthorProfiles( html: string ): string {
	if ( ! html.includes( 'profile-link' ) ) return html;
	const $ = load( html, {}, /^\s*(?:<!doctype\s|<html[\s>])/i.test( html ) );
	const links = $( 'a[data-hook="profile-link"][href]' ).filter( ( _, link ) => {
		const href = link.attribs.href?.trim();
		return Boolean( href && ! href.startsWith( '#' ) && $( link ).closest( '[data-hook="post-page-root"], [data-hook="post-list-item"]' ).length );
	} );
	if ( ! links.length ) return html;
	links.each( ( _, link ) => {
		const node = $( link );
		node.attr( AUTHOR_PROFILE, 'true' );
		if ( ! node.find( '[data-hook="user-name"]' ).text().trim() ) return;
		const rel = ( node.attr( 'rel' ) ?? '' ).split( /\s+/ ).filter( Boolean );
		if ( ! rel.some( token => token.toLowerCase() === 'author' ) ) node.attr( 'rel', [ ...rel, 'author' ].join( ' ' ) );
	} );
	return $.html();
}
