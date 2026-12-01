// An element's opening tag: its name, then its attributes (quoted values may hold `>`).
const OPENING_TAG = /<([a-z][a-z0-9-]*)((?:\s+[^\s"'=<>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)(\s*\/?)>/gi;
const PAGE_FOOTER = /\sdata-component\s*=\s*(["']?)page-footer\1(?=[\s\/>]|$)/i;
const ROLE = /\srole\s*=/i;

/**
 * BrandCrowd marks its site footer only with `data-component="page-footer"`
 * on a `<div>` (one per responsive copy); its header copies are already
 * `<header>` elements. The component attribute does not survive conversion,
 * so the footer is named as a `contentinfo` landmark. The element, its
 * classes and its styles are unchanged. Idempotent.
 */
export function markBrandcrowdFooterLandmark( html: string ): string {
	if ( ! html.includes( 'page-footer' ) ) return html;
	return html.replace( OPENING_TAG, ( tag, name: string, attributes: string, end: string ) => {
		if ( name.toLowerCase() === 'footer' || ! PAGE_FOOTER.test( attributes ) || ROLE.test( attributes ) ) return tag;
		return `<${ name }${ attributes } role="contentinfo"${ end }>`;
	} );
}
