// Fragment that qualifies a stylesheet url with the profile whose bytes it holds.
const PROFILE_STYLESHEET_FRAGMENT = 'blocks-engine-capture-profile=';

/** The stored-resource key for `url` holding `profile`'s bytes. */
export function profileStylesheetKey( url: string, profile: string ): string {
	return `${ url }#${ PROFILE_STYLESHEET_FRAGMENT }${ encodeURIComponent( profile ) }`;
}

/** The source url a stylesheet href names, without any profile qualification. */
export function stylesheetSourceUrl( href: string ): string {
	return href.replace( new RegExp( `#${ PROFILE_STYLESHEET_FRAGMENT }[^#]*$` ), '' );
}
